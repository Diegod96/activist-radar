/**
 * Read side of the release pipeline. Follows `releases/current.json`, opens each immutable
 * release READ_ONLY, keeps current + 1 prior handle for `?releaseId=` drill-downs, and closes
 * evicted handles only after their in-flight queries drain.
 *
 * It watches the releases *directory* (a watch on current.json itself would follow the old
 * inode after the builder's rename on macOS) and also polls current.json as a fallback.
 */
import { DuckDBInstance, type DuckDBValue } from '@duckdb/node-api';
import { watch, type FSWatcher } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  NoReleasePublishedError,
  OverviewItemSchema,
  ReleaseEvictedError,
  ReleaseManifestSchema,
  type ApiEnvelope,
  type OverviewData,
  type OverviewItem,
  type OverviewQueryOptions,
  type ReleaseManifest,
  type SnapshotHandleInfo,
  type SnapshotReaderInterface,
} from '../shared/contracts.ts';
import { MANIFEST_FILE, RELEASE_DB_FILE, isValidReleaseId, readCurrentPointer } from './builder.ts';

export interface SnapshotManagerOptions {
  releasesDir: string;
  pollIntervalMs?: number; // default 5000
  onBeforeQuery?: (releaseId: string) => Promise<void> | void; // optional test hook for ref-count drain test
}

const DEFAULT_POLL_INTERVAL_MS = 5_000;

interface ReleaseHandle {
  releaseId: string;
  builtAt: string;
  manifest: ReleaseManifest;
  instance: DuckDBInstance;
  inFlight: number;
  draining: boolean;
  closed: boolean;
}

const SUMMARY_SQL = `
  SELECT
    CAST(COUNT(*) AS INTEGER) AS total_items,
    CAST(COUNT(*) FILTER (WHERE status = 'verified') AS INTEGER) AS verified_count,
    CAST(COUNT(*) FILTER (WHERE status = 'withheld') AS INTEGER) AS withheld_count,
    CAST(COUNT(*) FILTER (WHERE pillar = '13d') AS INTEGER) AS d13,
    CAST(COUNT(*) FILTER (WHERE pillar = 'form4') AS INTEGER) AS form4,
    CAST(COUNT(*) FILTER (WHERE pillar = '13f') AS INTEGER) AS f13
  FROM overview_items`;

const ITEM_COLUMNS =
  'id, issuer_cik, ticker, issuer_name, pillar, headline, filed_at, status, withheld_reason, edgar_url';

export class SnapshotManager implements SnapshotReaderInterface {
  private readonly releasesDir: string;
  private readonly pollIntervalMs: number;
  private readonly onBeforeQuery: SnapshotManagerOptions['onBeforeQuery'];
  /** Retained handles, current first. */
  private handles: ReleaseHandle[] = [];
  /** Every handle not yet closed (retained + draining). */
  private readonly openHandles = new Set<ReleaseHandle>();
  private watcher: FSWatcher | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private refreshChain: Promise<void> = Promise.resolve();
  private queuedRefresh: Promise<void> | null = null;
  private closed = false;

  constructor(options: SnapshotManagerOptions) {
    this.releasesDir = options.releasesDir;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.onBeforeQuery = options.onBeforeQuery;
  }

  async start(): Promise<void> {
    if (this.closed) throw new Error('SnapshotManager is closed');
    await mkdir(this.releasesDir, { recursive: true });
    await this.refresh();
    if (this.closed) return;
    try {
      this.watcher = watch(this.releasesDir, { persistent: false }, () => this.backgroundRefresh());
      this.watcher.on('error', () => {
        this.watcher?.close();
        this.watcher = null; // the poll timer keeps us current
      });
    } catch {
      this.watcher = null;
    }
    this.pollTimer = setInterval(() => this.backgroundRefresh(), this.pollIntervalMs);
    this.pollTimer.unref();
  }

  /**
   * Re-reads current.json and switches to the release it names. Calls are serialized; a call
   * made while another refresh is still queued shares that queued run.
   */
  refresh(): Promise<void> {
    if (this.queuedRefresh) return this.queuedRefresh;
    const run = this.refreshChain.then(() => {
      this.queuedRefresh = null;
      return this.doRefresh();
    });
    this.queuedRefresh = run;
    this.refreshChain = run.catch(() => undefined);
    return run;
  }

  getCurrentInfo(): SnapshotHandleInfo | null {
    const current = this.handles[0];
    return current ? { releaseId: current.releaseId, builtAt: current.builtAt, manifest: current.manifest } : null;
  }

  async getOverview(options?: OverviewQueryOptions): Promise<ApiEnvelope<OverviewData>> {
    if (this.closed) throw new Error('SnapshotManager is closed');
    const current = this.handles[0];
    if (!current) throw new NoReleasePublishedError();
    const handle = options?.releaseId ? this.handles.find((h) => h.releaseId === options.releaseId) : current;
    if (!handle) throw new ReleaseEvictedError(options!.releaseId!, current.releaseId);

    handle.inFlight++; // synchronously after selection, so eviction cannot close it under us
    try {
      await this.onBeforeQuery?.(handle.releaseId);
      const data = await queryOverview(handle, options);
      return { releaseId: handle.releaseId, builtAt: handle.builtAt, data };
    } finally {
      handle.inFlight--;
      if (handle.draining && handle.inFlight === 0) this.closeHandle(handle);
    }
  }

  getRetainedReleaseIds(): string[] {
    return this.handles.map((h) => h.releaseId);
  }

  isHandleClosed(releaseId: string): boolean {
    for (const handle of this.openHandles) if (handle.releaseId === releaseId) return false;
    return true;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.watcher?.close();
    this.watcher = null;
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    await this.refreshChain;
    const retained = this.handles;
    this.handles = [];
    for (const handle of retained) this.retire(handle);
  }

  // -------------------------------------------------------------------------

  private backgroundRefresh(): void {
    if (this.closed) return;
    this.refresh().catch((error: unknown) => {
      console.warn(`[snapshot] refresh failed, still serving ${this.handles[0]?.releaseId ?? 'nothing'}: ${(error as Error).message}`);
    });
  }

  private async doRefresh(): Promise<void> {
    if (this.closed) return;
    const pointer = await readCurrentPointer(this.releasesDir);
    if (!pointer) return;

    const desiredIds = [pointer.releaseId];
    if (pointer.previousReleaseId && pointer.previousReleaseId !== pointer.releaseId) {
      desiredIds.push(pointer.previousReleaseId);
    }
    if (
      this.handles.length === desiredIds.length &&
      this.handles.every((handle, index) => handle.releaseId === desiredIds[index])
    ) {
      return;
    }

    const existingById = new Map(this.handles.map((handle) => [handle.releaseId, handle]));
    const opened: ReleaseHandle[] = [];
    try {
      let currentHandle = existingById.get(pointer.releaseId);
      if (!currentHandle) {
        currentHandle = await this.openHandle(pointer.releaseId);
        opened.push(currentHandle);
      }

      const nextHandles: ReleaseHandle[] = [currentHandle];
      const previousId = desiredIds[1];
      if (previousId) {
        let previousHandle = existingById.get(previousId);
        if (!previousHandle) {
          try {
            previousHandle = await this.openHandle(previousId);
            opened.push(previousHandle);
          } catch {
            // The prior release may have been removed externally; keep serving current.
          }
        }
        if (previousHandle) nextHandles.push(previousHandle);
      }

      if (this.closed) {
        for (const handle of opened) this.retire(handle);
        return;
      }

      const retainedSet = new Set(nextHandles);
      const evicted = this.handles.filter((handle) => !retainedSet.has(handle));
      this.handles = nextHandles;
      for (const handle of evicted) this.retire(handle);
    } catch (error) {
      for (const handle of opened) this.retire(handle);
      throw error;
    }
  }

  private async openHandle(releaseId: string): Promise<ReleaseHandle> {
    if (!isValidReleaseId(releaseId)) throw new Error(`current.json names an invalid releaseId ${JSON.stringify(releaseId)}`);
    const releaseDir = join(this.releasesDir, releaseId);
    const manifest = ReleaseManifestSchema.parse(JSON.parse(await readFile(join(releaseDir, MANIFEST_FILE), 'utf8')));
    if (manifest.releaseId !== releaseId) {
      throw new Error(`Manifest in ${releaseDir} is for release ${manifest.releaseId}, expected ${releaseId}`);
    }
    const instance = await DuckDBInstance.create(join(releaseDir, RELEASE_DB_FILE), { access_mode: 'READ_ONLY' });
    const handle: ReleaseHandle = {
      releaseId,
      builtAt: manifest.builtAt,
      manifest,
      instance,
      inFlight: 0,
      draining: false,
      closed: false,
    };
    this.openHandles.add(handle);
    return handle;
  }

  private retire(handle: ReleaseHandle): void {
    handle.draining = true;
    if (handle.inFlight === 0) this.closeHandle(handle);
  }

  private closeHandle(handle: ReleaseHandle): void {
    if (handle.closed) return;
    handle.closed = true;
    this.openHandles.delete(handle);
    handle.instance.closeSync();
  }
}

async function queryOverview(handle: ReleaseHandle, options: OverviewQueryOptions | undefined): Promise<OverviewData> {
  const where: string[] = [];
  const params: DuckDBValue[] = [];
  const q = options?.q?.trim().toLowerCase();
  if (q) {
    where.push(
      `(contains(lower(coalesce(ticker, '')), ?) OR contains(lower(issuer_name), ?) OR contains(lower(issuer_cik), ?) OR contains(lower(headline), ?))`,
    );
    params.push(q, q, q, q);
  }
  if (options?.pillar) {
    where.push('pillar = ?');
    params.push(options.pillar);
  }
  if (options?.status) {
    where.push('status = ?');
    params.push(options.status);
  }
  const itemsSql = `SELECT ${ITEM_COLUMNS} FROM overview_items${
    where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''
  } ORDER BY filed_at DESC, id ASC`;

  // A connection per query keeps concurrent requests independent; the handle's instance
  // stays open until every in-flight query has finished.
  const conn = await handle.instance.connect();
  try {
    const summaryRow = (await conn.runAndReadAll(SUMMARY_SQL)).getRowObjectsJson()[0] ?? {};
    const itemRows = (await conn.runAndReadAll(itemsSql, params)).getRowObjectsJson();
    // Summary always reflects the whole release so KPIs stay stable when filters match nothing.
    return {
      summary: {
        totalItems: Number(summaryRow.total_items ?? 0),
        verifiedCount: Number(summaryRow.verified_count ?? 0),
        withheldCount: Number(summaryRow.withheld_count ?? 0),
        pillars: {
          d13: Number(summaryRow.d13 ?? 0),
          form4: Number(summaryRow.form4 ?? 0),
          f13: Number(summaryRow.f13 ?? 0),
        },
      },
      items: itemRows.map(rowToItem),
    };
  } finally {
    conn.closeSync();
  }
}

function rowToItem(row: Record<string, unknown>): OverviewItem {
  return OverviewItemSchema.parse({
    id: row.id,
    issuerCik: row.issuer_cik,
    ticker: row.ticker,
    issuerName: row.issuer_name,
    pillar: row.pillar,
    headline: row.headline,
    filedAt: row.filed_at,
    status: row.status,
    withheldReason: row.withheld_reason,
    edgarUrl: row.edgar_url,
  });
}
