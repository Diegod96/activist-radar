/**
 * Read side of the release pipeline. Follows `releases/current.json`, opens each immutable
 * release READ_ONLY, keeps current + 1 prior handle for `?releaseId=` drill-downs, and closes
 * evicted handles only after their in-flight queries drain.
 *
 * It watches the releases *directory* (a watch on current.json itself would follow the old
 * inode after the builder's rename on macOS) and also polls current.json as a fallback.
 */
import { DuckDBInstance, type DuckDBConnection, type DuckDBValue } from '@duckdb/node-api';
import { watch, type FSWatcher } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AmendmentTransitionSchema,
  CampaignDetailSchema,
  CampaignExtractionSchema,
  CampaignParagraphSchema,
  CampaignSummarySchema,
  CampaignsListDataSchema,
  ClusterOfficerSummarySchema,
  ClustersListDataSchema,
  FilingExhibitSchema,
  Form4AttributedTradeSchema,
  Form4ClusterDetailSchema,
  Form4ClusterSummarySchema,
  Form4ReconciliationRecordSchema,
  Form13fFilingAuditSchema,
  Form13fManagerSummarySchema,
  Form13fOverlapEdgeSummarySchema,
  Form13fPositionSchema,
  ManagerHoldingsDetailSchema,
  NoReleasePublishedError,
  OverlapEdgeDetailSchema,
  OverlapListDataSchema,
  OverviewItemSchema,
  ReportingPersonSchema,
  ReleaseEvictedError,
  ReleaseManifestSchema,
  TickerPivot13fHolderSchema,
  TickerPivotDataSchema,
  type AmendmentTransition,
  type ApiEnvelope,
  type CampaignDetail,
  type CampaignExtraction,
  type CampaignFiling,
  type CampaignParagraph,
  type CampaignSummary,
  type CampaignDetailQueryOptions,
  type CampaignsListData,
  type CampaignsQueryOptions,
  type ClusterDetailQueryOptions,
  type ClustersListData,
  type ClusterOfficerSummary,
  type ClustersQueryOptions,
  type FilingExhibit,
  type Form4AttributedTrade,
  type Form4ClusterDetail,
  type Form4ClusterSummary,
  type Form4ReconciliationRecord,
  type Form13fFilingAudit,
  type Form13fManagerSummary,
  type Form13fOverlapEdgeSummary,
  type Form13fPosition,
  type ManagerHoldingsDetail,
  type ManagerHoldingsQueryOptions,
  type OverlapEdgeDetail,
  type OverlapEdgeDetailQueryOptions,
  type OverlapListData,
  type OverlapQueryOptions,
  type OverviewData,
  type OverviewItem,
  type OverviewQueryOptions,
  type ReleaseManifest,
  type ReportingPerson,
  type SnapshotHandleInfo,
  type SnapshotReaderInterface,
  type TickerPivot13fHolder,
  type TickerPivotData,
  type TickerPivotQueryOptions,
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

  getReleaseInfo(releaseId: string): SnapshotHandleInfo | null {
    const handle = this.handles.find((candidate) => candidate.releaseId === releaseId);
    return handle ? { releaseId: handle.releaseId, builtAt: handle.builtAt, manifest: handle.manifest } : null;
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

  async getCampaigns(options?: CampaignsQueryOptions): Promise<ApiEnvelope<CampaignsListData>> {
    return this.withHandle(options?.releaseId, async (handle) => ({
      releaseId: handle.releaseId,
      builtAt: handle.builtAt,
      data: await queryCampaigns(handle, options),
    }));
  }

  async getCampaignDetail(
    campaignKey: string,
    options?: CampaignDetailQueryOptions,
  ): Promise<ApiEnvelope<CampaignDetail> | null> {
    return this.withHandle(options?.releaseId, async (handle) => {
      const data = await queryCampaignDetail(handle, campaignKey);
      return data ? { releaseId: handle.releaseId, builtAt: handle.builtAt, data } : null;
    });
  }

  async getClusters(options?: ClustersQueryOptions): Promise<ApiEnvelope<ClustersListData>> {
    return this.withHandle(options?.releaseId, async (handle) => ({
      releaseId: handle.releaseId,
      builtAt: handle.builtAt,
      data: await queryClusters(handle, options),
    }));
  }

  async getClusterDetail(
    clusterId: string,
    options?: ClusterDetailQueryOptions,
  ): Promise<ApiEnvelope<Form4ClusterDetail> | null> {
    return this.withHandle(options?.releaseId, async (handle) => {
      const data = await queryClusterDetail(handle, clusterId);
      return data ? { releaseId: handle.releaseId, builtAt: handle.builtAt, data } : null;
    });
  }

  async getOverlap(options?: OverlapQueryOptions): Promise<ApiEnvelope<OverlapListData>> {
    return this.withHandle(options?.releaseId, async (handle) => ({
      releaseId: handle.releaseId,
      builtAt: handle.builtAt,
      data: await queryOverlap(handle, options),
    }));
  }

  async getOverlapEdgeDetail(
    edgeId: string,
    options?: OverlapEdgeDetailQueryOptions,
  ): Promise<ApiEnvelope<OverlapEdgeDetail> | null> {
    return this.withHandle(options?.releaseId, async (handle) => {
      const data = await queryOverlapEdgeDetail(handle, edgeId, Boolean(options?.commonStockOnly));
      return data ? { releaseId: handle.releaseId, builtAt: handle.builtAt, data } : null;
    });
  }

  async getManagerHoldings(
    managerCik: string,
    options?: ManagerHoldingsQueryOptions,
  ): Promise<ApiEnvelope<ManagerHoldingsDetail> | null> {
    return this.withHandle(options?.releaseId, async (handle) => {
      const data = await queryManagerHoldings(handle, managerCik, options);
      return data ? { releaseId: handle.releaseId, builtAt: handle.builtAt, data } : null;
    });
  }

  async getTickerPivot(issuerCik: string, options?: TickerPivotQueryOptions): Promise<ApiEnvelope<TickerPivotData> | null> {
    return this.withHandle(options?.releaseId, async (handle) => {
      const data = await queryTickerPivot(handle, issuerCik, options);
      return data ? { releaseId: handle.releaseId, builtAt: handle.builtAt, data } : null;
    });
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

  private selectHandle(releaseId: string | undefined): ReleaseHandle {
    if (this.closed) throw new Error('SnapshotManager is closed');
    const current = this.handles[0];
    if (!current) throw new NoReleasePublishedError();
    const handle = releaseId ? this.handles.find((h) => h.releaseId === releaseId) : current;
    if (!handle) throw new ReleaseEvictedError(releaseId!, current.releaseId);
    return handle;
  }

  /** Selects a handle and holds a ref-count on it for the whole query, closing it if it drained. */
  private async withHandle<T>(releaseId: string | undefined, run: (handle: ReleaseHandle) => Promise<T>): Promise<T> {
    const handle = this.selectHandle(releaseId);
    handle.inFlight++; // synchronously after selection, so eviction cannot close it under us
    try {
      await this.onBeforeQuery?.(handle.releaseId);
      return await run(handle);
    } finally {
      handle.inFlight--;
      if (handle.draining && handle.inFlight === 0) this.closeHandle(handle);
    }
  }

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

// ---------------------------------------------------------------------------
// Phase 1: Schedule 13D campaigns
// ---------------------------------------------------------------------------

const HAS_EXHIBIT_WARNING_SQL = `(exhibit_warnings_json <> '[]')`;

const CAMPAIGNS_SUMMARY_SQL = `
  SELECT
    CAST(COUNT(*) AS INTEGER) AS total_campaigns,
    CAST(COUNT(*) FILTER (WHERE uncertainty_state = 'certain') AS INTEGER) AS certain_count,
    CAST(COUNT(*) FILTER (WHERE uncertainty_state = 'uncertain_amendment_target') AS INTEGER) AS uncertain_count,
    CAST(COUNT(*) FILTER (WHERE pre_xml_legacy_base) AS INTEGER) AS pre_xml_legacy_count,
    CAST(COUNT(*) FILTER (WHERE ${HAS_EXHIBIT_WARNING_SQL}) AS INTEGER) AS with_exhibit_warnings_count,
    CAST(COUNT(*) FILTER (WHERE has_13g_switch) AS INTEGER) AS switch_from_13g_count
  FROM campaigns_13d`;

const CAMPAIGN_COLUMNS = `campaign_key, issuer_cik, ticker, issuer_name, lead_reporting_group_key, lead_activist_name,
  latest_form_type, latest_amendment_no, latest_filing_date, latest_acceptance_time, filing_count, exhibit_count,
  has_13g_switch, pre_xml_legacy_base, uncertainty_state, extraction_scope, exhibit_warnings_json,
  resolved_exhibits_digest, latest_edgar_url, extraction_status, catalyst_count`;

type Row = Record<string, unknown>;

async function withConnection<T>(handle: ReleaseHandle, run: (conn: DuckDBConnection) => Promise<T>): Promise<T> {
  const conn = await handle.instance.connect();
  try {
    return await run(conn);
  } finally {
    conn.closeSync();
  }
}

async function readRows(conn: DuckDBConnection, sql: string, params: DuckDBValue[] = []): Promise<Row[]> {
  return (await conn.runAndReadAll(sql, params)).getRowObjectsJson() as Row[];
}

function jsonArray(value: unknown): unknown[] {
  const parsed: unknown = JSON.parse(String(value ?? '[]'));
  return Array.isArray(parsed) ? parsed : [];
}

function nullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

async function queryCampaigns(handle: ReleaseHandle, options: CampaignsQueryOptions | undefined): Promise<CampaignsListData> {
  const where: string[] = [];
  const params: DuckDBValue[] = [];
  const q = options?.q?.trim().toLowerCase();
  if (q) {
    where.push(
      `(contains(lower(coalesce(ticker, '')), ?) OR contains(lower(issuer_name), ?) OR contains(lower(issuer_cik), ?)` +
        ` OR contains(lower(lead_activist_name), ?) OR contains(lower(campaign_key), ?))`,
    );
    params.push(q, q, q, q, q);
  }
  if (options?.uncertaintyState) {
    where.push('uncertainty_state = ?');
    params.push(options.uncertaintyState);
  }
  if (options?.hasExhibitWarning === 'true') where.push(HAS_EXHIBIT_WARNING_SQL);
  if (options?.hasExhibitWarning === 'false') where.push(`NOT ${HAS_EXHIBIT_WARNING_SQL}`);
  if (options?.extractionStatus) {
    where.push('extraction_status = ?');
    params.push(options.extractionStatus);
  }
  if (options?.issuer) {
    where.push('issuer_cik = ?');
    params.push(options.issuer);
  }
  const listSql = `SELECT ${CAMPAIGN_COLUMNS} FROM campaigns_13d${
    where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''
  } ORDER BY CAST(latest_acceptance_time AS TIMESTAMPTZ) DESC, campaign_key ASC`;

  return withConnection(handle, async (conn) => {
    // Summary always reflects the whole release so KPIs stay stable when filters match nothing.
    const s = (await readRows(conn, CAMPAIGNS_SUMMARY_SQL))[0] ?? {};
    const rows = await readRows(conn, listSql, params);
    return CampaignsListDataSchema.parse({
      summary: {
        totalCampaigns: Number(s.total_campaigns ?? 0),
        certainCount: Number(s.certain_count ?? 0),
        uncertainCount: Number(s.uncertain_count ?? 0),
        preXmlLegacyCount: Number(s.pre_xml_legacy_count ?? 0),
        withExhibitWarningsCount: Number(s.with_exhibit_warnings_count ?? 0),
        switchFrom13gCount: Number(s.switch_from_13g_count ?? 0),
      },
      campaigns: rows.map(rowToCampaignSummary),
    });
  });
}

async function queryCampaignDetail(handle: ReleaseHandle, campaignKey: string): Promise<CampaignDetail | null> {
  return withConnection(handle, async (conn) => {
    const campaignRow = (
      await readRows(conn, `SELECT ${CAMPAIGN_COLUMNS} FROM campaigns_13d WHERE campaign_key = ?`, [campaignKey])
    )[0];
    if (!campaignRow) return null;
    const campaign = rowToCampaignSummary(campaignRow);

    const filingRows = await readRows(
      conn,
      'SELECT * FROM campaign_filings_13d WHERE campaign_key = ? ORDER BY filing_order ASC',
      [campaignKey],
    );
    const personRows = await readRows(
      conn,
      'SELECT * FROM campaign_reporting_persons_13d WHERE campaign_key = ? ORDER BY accession ASC, row_index ASC',
      [campaignKey],
    );
    const exhibitRows = await readRows(
      conn,
      'SELECT * FROM campaign_exhibits_13d WHERE campaign_key = ? ORDER BY accession ASC, exhibit_index ASC',
      [campaignKey],
    );
    const paragraphRows = await readRows(
      conn,
      'SELECT * FROM campaign_paragraphs_13d WHERE campaign_key = ? ORDER BY history_order ASC',
      [campaignKey],
    );
    const transitionRows = await readRows(
      conn,
      'SELECT * FROM campaign_transitions_13d WHERE campaign_key = ? ORDER BY transition_order ASC',
      [campaignKey],
    );
    const extractionRow = (
      await readRows(conn, 'SELECT * FROM campaign_extractions_13d WHERE campaign_key = ?', [campaignKey])
    )[0];

    const personsByAccession = groupBy(personRows.map((r) => [String(r.accession), rowToReportingPerson(r)] as const));
    const exhibitsByAccession = groupBy(exhibitRows.map((r) => [String(r.accession), rowToExhibit(r)] as const));
    const filings = filingRows.map((r) =>
      rowToFiling(r, personsByAccession.get(String(r.accession)) ?? [], exhibitsByAccession.get(String(r.accession)) ?? []),
    );
    const historyParagraphs = paragraphRows.map(rowToParagraph);
    const currentState = campaign.uncertaintyState === 'certain' ? 'active' : 'verified_incremental';

    return CampaignDetailSchema.parse({
      campaign,
      resolvedExhibitsDigest: campaignRow.resolved_exhibits_digest,
      filings,
      currentActiveEvidence: historyParagraphs.filter((p) => p.state === currentState),
      historyParagraphs,
      transitions: transitionRows.map(rowToTransition),
      ...(extractionRow && { extraction: rowToExtraction(extractionRow) }),
    });
  });
}

function rowToExtraction(row: Row): CampaignExtraction {
  return CampaignExtractionSchema.parse({
    status: row.status,
    cacheKey: row.cache_key,
    aiProfile: row.ai_profile,
    provider: row.provider,
    modelId: row.model_id,
    extractedAt: row.extracted_at,
    catalysts: jsonArray(row.catalysts_json),
    withheldReason: row.withheld_reason,
  });
}

function groupBy<T>(entries: ReadonlyArray<readonly [string, T]>): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const [key, value] of entries) {
    const list = out.get(key);
    if (list) list.push(value);
    else out.set(key, [value]);
  }
  return out;
}

function rowToCampaignSummary(row: Row): CampaignSummary {
  return CampaignSummarySchema.parse({
    campaignKey: row.campaign_key,
    issuerCik: row.issuer_cik,
    ticker: row.ticker,
    issuerName: row.issuer_name,
    leadReportingGroupKey: row.lead_reporting_group_key,
    leadActivistName: row.lead_activist_name,
    latestFormType: row.latest_form_type,
    latestAmendmentNo: Number(row.latest_amendment_no),
    latestFilingDate: row.latest_filing_date,
    latestAcceptanceTime: row.latest_acceptance_time,
    filingCount: Number(row.filing_count),
    exhibitCount: Number(row.exhibit_count),
    has13gSwitch: row.has_13g_switch,
    preXmlLegacyBase: row.pre_xml_legacy_base,
    uncertaintyState: row.uncertainty_state,
    extractionScope: row.extraction_scope,
    exhibitWarnings: jsonArray(row.exhibit_warnings_json),
    latestEdgarUrl: row.latest_edgar_url,
    extractionStatus: row.extraction_status,
    catalystCount: Number(row.catalyst_count),
  });
}

function rowToReportingPerson(row: Row): ReportingPerson {
  return ReportingPersonSchema.parse({
    name: row.name,
    cik: row.cik,
    aggregateAmountBeneficiallyOwned: nullableNumber(row.aggregate_amount_beneficially_owned),
    percentOfClass: nullableNumber(row.percent_of_class),
    soleVotingPower: nullableNumber(row.sole_voting_power),
    sharedVotingPower: nullableNumber(row.shared_voting_power),
    soleDispositivePower: nullableNumber(row.sole_dispositive_power),
    sharedDispositivePower: nullableNumber(row.shared_dispositive_power),
    typeOfReportingPerson: jsonArray(row.type_of_reporting_person_json),
  });
}

function rowToExhibit(row: Row): FilingExhibit {
  return FilingExhibitSchema.parse({
    accession: row.accession,
    sequence: row.sequence,
    docType: row.doc_type,
    filename: row.filename,
    description: row.description,
    edgarUrl: row.edgar_url,
    kind: row.kind,
    parseQuality: row.parse_quality,
    parseState: row.parse_state,
    totalPages: nullableNumber(row.total_pages),
    unresolvedScannedPages: jsonArray(row.unresolved_scanned_pages_json),
    complexFallbackPages: jsonArray(row.complex_fallback_pages_json),
    blockCount: Number(row.block_count),
    errorMessage: row.error_message,
  });
}

function rowToFiling(row: Row, reportingPersons: ReportingPerson[], exhibits: FilingExhibit[]): CampaignFiling {
  return {
    accession: String(row.accession),
    formType: row.form_type as CampaignFiling['formType'],
    amendmentNo: Number(row.amendment_no),
    filingDate: String(row.filing_date),
    edgarAcceptanceTime: String(row.edgar_acceptance_time),
    previouslyFiledFlag: Boolean(row.previously_filed_flag),
    item4Text: String(row.item4_text),
    classificationBranch: row.classification_branch as CampaignFiling['classificationBranch'],
    classificationReason: String(row.classification_reason),
    resolvedTargetParagraphId: (row.resolved_target_paragraph_id as string | null) ?? null,
    uncertaintyStateAfter: row.uncertainty_state_after as CampaignFiling['uncertaintyStateAfter'],
    extractionScopeAfter: row.extraction_scope_after as CampaignFiling['extractionScopeAfter'],
    reportingPersons,
    exhibits,
    edgarUrl: String(row.edgar_url),
  }; // validated by CampaignDetailSchema.parse in the caller
}

function rowToParagraph(row: Row): CampaignParagraph {
  return CampaignParagraphSchema.parse({
    id: row.id,
    campaignKey: row.campaign_key,
    filingAccession: row.filing_accession,
    exhibitSeq: row.exhibit_seq,
    pageNum: Number(row.page_num),
    blockIndex: Number(row.block_index),
    sourceKind: row.source_kind,
    text: row.text,
    textSha256: row.text_sha256,
    state: row.state,
    supersededByAccession: row.superseded_by_accession,
    parseQuality: row.parse_quality,
    edgarUrl: row.edgar_url,
  });
}

function rowToTransition(row: Row): AmendmentTransition {
  return AmendmentTransitionSchema.parse({
    accession: row.accession,
    formType: row.form_type,
    amendmentNo: Number(row.amendment_no),
    filingDate: row.filing_date,
    edgarAcceptanceTime: row.edgar_acceptance_time,
    classificationBranch: row.classification_branch,
    classificationReason: row.classification_reason,
    resolvedTargetParagraphId: row.resolved_target_paragraph_id,
    uncertaintyStateBefore: row.uncertainty_state_before,
    uncertaintyStateAfter: row.uncertainty_state_after,
    extractionScopeAfter: row.extraction_scope_after,
    addedParagraphIds: jsonArray(row.added_paragraph_ids_json),
    supersededParagraphIds: jsonArray(row.superseded_paragraph_ids_json),
  });
}

// ---------------------------------------------------------------------------
// Phase 3: Form 4 officer purchase clusters
// ---------------------------------------------------------------------------

const CLUSTER_COLUMNS = `cluster_id, issuer_cik, ticker, issuer_name, window_key, window_start_date, window_end_date,
  as_of_acceptance_time, status, distinct_officer_count, total_purchase_count, total_shares, total_usd,
  officer_titles_json, footnote_verified_open_market, open_market_verified_count, withheld_trade_count,
  withheld_reasons_json, amendment_reconciled_count, latest_filing_date, latest_acceptance_time, latest_edgar_url`;

const CLUSTERS_SUMMARY_SQL = `
  SELECT
    CAST(COUNT(*) AS INTEGER) AS total_clusters,
    CAST(COUNT(*) FILTER (WHERE status = 'verified') AS INTEGER) AS verified_clusters,
    CAST(COUNT(*) FILTER (WHERE status = 'withheld') AS INTEGER) AS withheld_clusters,
    CAST(COALESCE(SUM(distinct_officer_count) FILTER (WHERE status = 'verified'), 0) AS INTEGER) AS total_officers,
    CAST(ROUND(COALESCE(SUM(total_usd) FILTER (WHERE status = 'verified'), 0), 2) AS DOUBLE) AS total_usd,
    CAST(COUNT(*) FILTER (WHERE status = 'verified' AND footnote_verified_open_market) AS INTEGER) AS open_market_verified_clusters
  FROM form4_clusters
  WHERE window_key = ?`;

const AVAILABLE_TITLES_SQL = `
  SELECT DISTINCT trim(CAST(title AS VARCHAR)) AS title
  FROM (SELECT unnest(CAST(officer_titles_json AS VARCHAR[])) AS title FROM form4_clusters WHERE window_key = ?)
  WHERE trim(CAST(title AS VARCHAR)) <> ''
  ORDER BY title ASC`;

async function queryClusters(handle: ReleaseHandle, options: ClustersQueryOptions | undefined): Promise<ClustersListData> {
  const window = options?.window ?? '14d';
  const where: string[] = ['window_key = ?'];
  const params: DuckDBValue[] = [window];
  const q = options?.q?.trim().toLowerCase();
  if (q) {
    where.push(
      `(contains(lower(coalesce(ticker, '')), ?) OR contains(lower(issuer_name), ?) OR contains(lower(issuer_cik), ?)` +
        ` OR contains(lower(officer_titles_json), ?) OR contains(lower(cluster_id), ?))`,
    );
    params.push(q, q, q, q, q);
  }
  if (options?.status) {
    where.push('status = ?');
    params.push(options.status);
  }
  if (options?.issuer) {
    where.push('issuer_cik = ?');
    params.push(options.issuer);
  }
  const title = options?.title?.trim().toLowerCase();
  if (title) {
    where.push(`list_contains(list_transform(CAST(officer_titles_json AS VARCHAR[]), t -> lower(trim(t))), ?)`);
    params.push(title);
  }
  const listSql = `SELECT ${CLUSTER_COLUMNS} FROM form4_clusters WHERE ${where.join(' AND ')}
    ORDER BY CASE WHEN status = 'verified' THEN 0 ELSE 1 END ASC, total_usd DESC,
      CAST(latest_acceptance_time AS TIMESTAMPTZ) DESC, cluster_id ASC`;

  return withConnection(handle, async (conn) => {
    // Summary and titles reflect the whole selected window so KPIs stay stable when filters match nothing.
    const s = (await readRows(conn, CLUSTERS_SUMMARY_SQL, [window]))[0] ?? {};
    const titles = await readRows(conn, AVAILABLE_TITLES_SQL, [window]);
    const rows = await readRows(conn, listSql, params);
    return ClustersListDataSchema.parse({
      window,
      summary: {
        totalClusters: Number(s.total_clusters ?? 0),
        verifiedClusters: Number(s.verified_clusters ?? 0),
        withheldClusters: Number(s.withheld_clusters ?? 0),
        totalOfficers: Number(s.total_officers ?? 0),
        totalUsd: Number(s.total_usd ?? 0),
        openMarketVerifiedClusters: Number(s.open_market_verified_clusters ?? 0),
      },
      availableTitles: titles.map((r) => String(r.title)),
      clusters: rows.map(rowToClusterSummary),
    });
  });
}

async function queryClusterDetail(handle: ReleaseHandle, clusterId: string): Promise<Form4ClusterDetail | null> {
  return withConnection(handle, async (conn) => {
    const clusterRow = (await readRows(conn, `SELECT ${CLUSTER_COLUMNS} FROM form4_clusters WHERE cluster_id = ?`, [clusterId]))[0];
    if (!clusterRow) return null;
    const officerRows = await readRows(
      conn,
      'SELECT * FROM form4_cluster_officers WHERE cluster_id = ? ORDER BY officer_order ASC',
      [clusterId],
    );
    const tradeRows = await readRows(
      conn,
      `SELECT t.* FROM form4_cluster_trades ct JOIN form4_trades t ON t.trade_id = ct.trade_id
       WHERE ct.cluster_id = ? ORDER BY ct.trade_order ASC`,
      [clusterId],
    );
    const recRows = await readRows(
      conn,
      `SELECT r.* FROM form4_cluster_reconciliations cr JOIN form4_reconciliations r ON r.id = cr.reconciliation_id
       WHERE cr.cluster_id = ? ORDER BY cr.rec_order ASC`,
      [clusterId],
    );
    return Form4ClusterDetailSchema.parse({
      cluster: rowToClusterSummary(clusterRow),
      officers: officerRows.map(rowToClusterOfficer),
      trades: tradeRows.map(rowToForm4Trade),
      reconciliations: recRows.map(rowToReconciliation),
    });
  });
}

function rowToClusterSummary(row: Row): Form4ClusterSummary {
  return Form4ClusterSummarySchema.parse({
    clusterId: row.cluster_id,
    issuerCik: row.issuer_cik,
    ticker: row.ticker,
    issuerName: row.issuer_name,
    window: row.window_key,
    windowStartDate: row.window_start_date,
    windowEndDate: row.window_end_date,
    asOfAcceptanceTime: row.as_of_acceptance_time,
    status: row.status,
    distinctOfficerCount: Number(row.distinct_officer_count),
    totalPurchaseCount: Number(row.total_purchase_count),
    totalShares: Number(row.total_shares),
    totalUsd: Number(row.total_usd),
    officerTitles: jsonArray(row.officer_titles_json),
    footnoteVerifiedOpenMarket: row.footnote_verified_open_market,
    openMarketVerifiedCount: Number(row.open_market_verified_count),
    withheldTradeCount: Number(row.withheld_trade_count),
    withheldReasons: jsonArray(row.withheld_reasons_json),
    amendmentReconciledCount: Number(row.amendment_reconciled_count),
    latestFilingDate: row.latest_filing_date,
    latestAcceptanceTime: row.latest_acceptance_time,
    latestEdgarUrl: row.latest_edgar_url,
  });
}

function rowToClusterOfficer(row: Row): ClusterOfficerSummary {
  return ClusterOfficerSummarySchema.parse({
    officerCik: row.officer_cik,
    officerName: row.officer_name,
    officerRelationships: jsonArray(row.officer_relationships_json),
    officerTitle: row.officer_title,
    tradeCount: Number(row.trade_count),
    totalShares: Number(row.total_shares),
    totalUsd: Number(row.total_usd),
    avgPricePerShare: nullableNumber(row.avg_price_per_share),
    firstTransDate: row.first_trans_date,
    lastTransDate: row.last_trans_date,
    meetsBuyerThreshold: row.meets_buyer_threshold,
    footnoteVerifiedOpenMarket: row.footnote_verified_open_market,
    latestEdgarUrl: row.latest_edgar_url,
  });
}

function rowToForm4Trade(row: Row): Form4AttributedTrade {
  return Form4AttributedTradeSchema.parse({
    tradeId: row.trade_id,
    accession: row.accession,
    formType: row.form_type,
    issuerCik: row.issuer_cik,
    issuerName: row.issuer_name,
    ticker: row.ticker,
    filingDate: row.filing_date,
    edgarAcceptanceTime: row.edgar_acceptance_time,
    timestampPrecision: row.timestamp_precision,
    transDate: row.trans_date,
    transCode: row.trans_code,
    shares: Number(row.shares),
    pricePerShare: nullableNumber(row.price_per_share),
    totalUsd: Number(row.total_usd),
    planStatus: row.plan_status,
    tradeStatus: row.trade_status,
    statusReason: row.status_reason,
    officerCik: row.officer_cik,
    officerName: row.officer_name,
    officerRelationships: jsonArray(row.officer_relationships_json),
    officerTitle: row.officer_title,
    isJointFiling: row.is_joint_filing,
    directOrIndirect: row.direct_or_indirect,
    natureOfOwnership: row.nature_of_ownership,
    footnoteVerifiedOpenMarket: row.footnote_verified_open_market,
    openMarketEvidence: row.open_market_evidence,
    reconciliationAction: row.reconciliation_action,
    reconciliationNote: row.reconciliation_note,
    supersededByAccession: row.superseded_by_accession,
    edgarUrl: row.edgar_url,
  });
}

function rowToReconciliation(row: Row): Form4ReconciliationRecord {
  return Form4ReconciliationRecordSchema.parse({
    id: row.id,
    amendmentAccession: row.amendment_accession,
    originalAccession: row.original_accession,
    issuerCik: row.issuer_cik,
    dateOfOrigSub: row.date_of_orig_sub,
    ownerSetKey: row.owner_set_key,
    amendmentLineId: row.amendment_line_id,
    targetLineId: row.target_line_id,
    action: row.action,
    evidenceText: row.evidence_text,
    reason: row.reason,
  });
}

// ---------------------------------------------------------------------------
// Phase 4: Form 13F holdings, conviction and manager overlap
// ---------------------------------------------------------------------------

/** Releases built before Phase 4 have no 13F tables; they read as "no 13F data". */
async function hasForm13fTables(conn: DuckDBConnection): Promise<boolean> {
  const rows = await readRows(
    conn,
    `SELECT CAST(COUNT(*) AS INTEGER) AS n FROM duckdb_tables() WHERE table_name = 'form13f_managers'`,
  );
  return Number(rows[0]?.n ?? 0) > 0;
}

function rowToManagerSummary(row: Row): Form13fManagerSummary {
  return Form13fManagerSummarySchema.parse({
    managerCik: row.manager_cik,
    managerName: row.manager_name,
    periodOfReport: row.period_of_report,
    quarterLabel: row.quarter_label,
    status: row.status,
    coverageStatus: row.coverage_status,
    sequenceStatus: row.sequence_status,
    reportedNonOptionShareValue: nullableNumber(row.reported_non_option_share_value),
    positionCountN: nullableNumber(row.position_count_n),
    mappedPositionCount: Number(row.mapped_position_count),
    unmappedWeightPct: nullableNumber(row.unmapped_weight_pct),
    latestAcceptanceTime: row.latest_acceptance_time,
    latestSourceUrl: row.latest_source_url,
    priorQuarterLabel: row.prior_quarter_label,
    priorStatus: row.prior_status,
    withheldReason: row.withheld_reason,
  });
}

function rowToFilingAudit(row: Row): Form13fFilingAudit {
  return Form13fFilingAuditSchema.parse({
    accessionNumber: row.accession_number,
    formType: row.form_type,
    reportType: row.report_type,
    amendmentNo: nullableNumber(row.amendment_no),
    amendmentType: row.amendment_type,
    isConfidentialOmitted: row.is_confidential_omitted,
    edgarAcceptanceTime: row.edgar_acceptance_time,
    timestampPrecision: row.timestamp_precision,
    unitStatus: row.unit_status,
    unitMultiplier: nullableNumber(row.unit_multiplier),
    denominatorStatus: row.denominator_status,
    tableEntryTotal: nullableNumber(row.table_entry_total),
    tableValueTotal: nullableNumber(row.table_value_total),
    rowCount: Number(row.row_count),
    contributing: row.contributing,
    sourceUrl: row.source_url,
  });
}

function rowToPosition(row: Row): Form13fPosition {
  return Form13fPositionSchema.parse({
    positionKey: row.position_key,
    securityId: row.security_id,
    mapped: row.mapped,
    issuerCik: row.issuer_cik,
    ticker: row.ticker,
    issuerName: row.issuer_name,
    securityType: row.security_type,
    shares: nullableNumber(row.shares),
    normalizedValueUsd: nullableNumber(row.normalized_value_usd),
    weightPct: nullableNumber(row.weight_pct),
    pinnedDenominatorUsd: nullableNumber(row.pinned_denominator_usd),
    pinnedPositionCountN: nullableNumber(row.pinned_position_count_n),
    convictionScoreRaw: nullableNumber(row.conviction_score_raw),
    convictionRank: nullableNumber(row.conviction_rank),
    deltaStatus: row.delta_status,
    shareDeltaPct: nullableNumber(row.share_delta_pct),
    weightDeltaBps: nullableNumber(row.weight_delta_bps),
    splitFactorApplied: nullableNumber(row.split_factor_applied),
    comparisonPriorQuarter: row.comparison_prior_quarter,
    latestSourceUrl: row.latest_source_url,
  });
}

function rowToOverlapEdge(row: Row): Form13fOverlapEdgeSummary {
  return Form13fOverlapEdgeSummarySchema.parse({
    edgeId: row.edge_id,
    periodOfReport: row.period_of_report,
    quarterLabel: row.quarter_label,
    managerACik: row.manager_a_cik,
    managerAName: row.manager_a_name,
    managerBCik: row.manager_b_cik,
    managerBName: row.manager_b_name,
    overlapPct: Number(row.overlap_pct),
    sharedHoldingCount: Number(row.shared_holding_count),
    sharedHoldings: jsonArray(row.shared_holdings_json),
    managerADenominatorUsd: Number(row.manager_a_denominator_usd),
    managerBDenominatorUsd: Number(row.manager_b_denominator_usd),
    managerAPositionCountN: Number(row.manager_a_position_count_n),
    managerBPositionCountN: Number(row.manager_b_position_count_n),
    managerASourceUrl: row.manager_a_source_url,
    managerBSourceUrl: row.manager_b_source_url,
  });
}

const MANAGER_ORDER_SQL = `ORDER BY CASE WHEN status = 'verified' THEN 0 ELSE 1 END ASC, manager_name ASC, manager_cik ASC`;

async function queryOverlap(handle: ReleaseHandle, options: OverlapQueryOptions | undefined): Promise<OverlapListData> {
  const commonStockOnly = Boolean(options?.commonStockOnly);
  return withConnection(handle, async (conn) => {
    const empty = (quarter: string | null, availableQuarters: string[]) =>
      OverlapListDataSchema.parse({
        quarter,
        availableQuarters,
        commonStockOnly,
        summary: { verifiedManagers: 0, withheldManagers: 0, overlapPairs: 0, maxOverlapPct: null, uniqueSharedSecurities: 0 },
        edges: [],
        managers: [],
      });
    if (!(await hasForm13fTables(conn))) return empty(options?.quarter ?? null, []);

    const availableQuarters = (
      await readRows(conn, 'SELECT DISTINCT quarter_label FROM form13f_managers ORDER BY quarter_label DESC')
    ).map((r) => String(r.quarter_label));
    const quarter = options?.quarter ?? availableQuarters[0] ?? null;
    if (quarter === null) return empty(null, availableQuarters);

    let edges = (
      await readRows(
        conn,
        'SELECT * FROM form13f_overlap_edges WHERE quarter_label = ? AND common_stock_only = ? ORDER BY edge_order ASC',
        [quarter, commonStockOnly],
      )
    ).map(rowToOverlapEdge);
    let managers = (
      await readRows(conn, `SELECT * FROM form13f_managers WHERE quarter_label = ? ${MANAGER_ORDER_SQL}`, [quarter])
    ).map(rowToManagerSummary);

    // Managers whose current (non-exited) positions match a security filter, in this view.
    const holdersMatching = async (predicate: string, params: DuckDBValue[]) =>
      new Set(
        (
          await readRows(
            conn,
            `SELECT DISTINCT manager_cik FROM form13f_positions
             WHERE quarter_label = ? AND delta_status <> 'exited'${commonStockOnly ? ` AND security_type = 'common_stock'` : ''}
               AND ${predicate}`,
            [quarter, ...params],
          )
        ).map((r) => String(r.manager_cik)),
      );

    const q = options?.q?.trim().toLowerCase();
    if (q) {
      const has = (value: string | null) => value !== null && value.toLowerCase().includes(q);
      const holders = await holdersMatching(
        `(contains(lower(coalesce(ticker, '')), ?) OR contains(lower(issuer_name), ?) OR contains(lower(coalesce(issuer_cik, '')), ?))`,
        [q, q, q],
      );
      edges = edges.filter(
        (e) =>
          has(e.managerAName) ||
          has(e.managerACik) ||
          has(e.managerBName) ||
          has(e.managerBCik) ||
          e.sharedHoldings.some((h) => has(h.ticker) || has(h.issuerName) || has(h.issuerCik)),
      );
      managers = managers.filter((m) => has(m.managerName) || has(m.managerCik) || holders.has(m.managerCik));
    }
    const issuer = options?.issuer;
    if (issuer) {
      const holders = await holdersMatching('issuer_cik = ?', [issuer]);
      edges = edges.filter((e) => e.sharedHoldings.some((h) => h.issuerCik === issuer));
      managers = managers.filter((m) => holders.has(m.managerCik));
    }

    const verifiedManagers = managers.filter((m) => m.status === 'verified').length;
    return OverlapListDataSchema.parse({
      quarter,
      availableQuarters,
      commonStockOnly,
      summary: {
        verifiedManagers,
        withheldManagers: managers.length - verifiedManagers,
        overlapPairs: edges.length,
        maxOverlapPct: edges.length > 0 ? Math.max(...edges.map((e) => e.overlapPct)) : null,
        uniqueSharedSecurities: new Set(edges.flatMap((e) => e.sharedHoldings.map((h) => h.securityId))).size,
      },
      edges,
      managers,
    });
  });
}

async function readManager(conn: DuckDBConnection, managerCik: string, quarter: string): Promise<Form13fManagerSummary | null> {
  const row = (
    await readRows(conn, 'SELECT * FROM form13f_managers WHERE manager_cik = ? AND quarter_label = ?', [managerCik, quarter])
  )[0];
  return row ? rowToManagerSummary(row) : null;
}

async function readFilingAudits(conn: DuckDBConnection, managerCik: string, quarter: string): Promise<Form13fFilingAudit[]> {
  return (
    await readRows(
      conn,
      'SELECT * FROM form13f_filings WHERE manager_cik = ? AND quarter_label = ? ORDER BY filing_order ASC',
      [managerCik, quarter],
    )
  ).map(rowToFilingAudit);
}

async function queryOverlapEdgeDetail(
  handle: ReleaseHandle,
  edgeId: string,
  commonStockOnly: boolean,
): Promise<OverlapEdgeDetail | null> {
  return withConnection(handle, async (conn) => {
    if (!(await hasForm13fTables(conn))) return null;
    const row = (
      await readRows(conn, 'SELECT * FROM form13f_overlap_edges WHERE edge_id = ? AND common_stock_only = ?', [
        edgeId,
        commonStockOnly,
      ])
    )[0];
    if (!row) return null;
    const edge = rowToOverlapEdge(row);
    const managerA = await readManager(conn, edge.managerACik, edge.quarterLabel);
    const managerB = await readManager(conn, edge.managerBCik, edge.quarterLabel);
    if (!managerA || !managerB) throw new Error(`13F edge ${edgeId} references a manager-quarter missing from the release`);
    // Deltas compare against a prior quarter only when both managers' prior portfolios verified.
    const comparisonPriorQuarter =
      managerA.priorStatus === 'verified' && managerB.priorStatus === 'verified' ? managerA.priorQuarterLabel : null;
    return OverlapEdgeDetailSchema.parse({
      edge,
      managerA,
      managerB,
      managerAFilings: await readFilingAudits(conn, edge.managerACik, edge.quarterLabel),
      managerBFilings: await readFilingAudits(conn, edge.managerBCik, edge.quarterLabel),
      comparisonPriorQuarter,
    });
  });
}

async function queryManagerHoldings(
  handle: ReleaseHandle,
  managerCik: string,
  options: ManagerHoldingsQueryOptions | undefined,
): Promise<ManagerHoldingsDetail | null> {
  const commonStockOnly = Boolean(options?.commonStockOnly);
  return withConnection(handle, async (conn) => {
    if (!(await hasForm13fTables(conn))) return null;
    const quarter =
      options?.quarter ??
      ((
        await readRows(conn, 'SELECT max(quarter_label) AS quarter_label FROM form13f_managers WHERE manager_cik = ?', [
          managerCik,
        ])
      )[0]?.quarter_label as string | null | undefined);
    if (!quarter) return null;
    const manager = await readManager(conn, managerCik, quarter);
    if (!manager) return null;
    // The Common Stock Only view filters rows; pinned weights, scores, N and ranks are untouched.
    const positions = (
      await readRows(
        conn,
        `SELECT * FROM form13f_positions
         WHERE manager_cik = ? AND quarter_label = ?${commonStockOnly ? ` AND security_type = 'common_stock'` : ''}
         ORDER BY CASE WHEN delta_status = 'exited' THEN 1 ELSE 0 END ASC,
           CASE WHEN delta_status = 'exited' THEN NULL ELSE conviction_rank END ASC NULLS LAST,
           CASE WHEN delta_status = 'exited' THEN NULL ELSE normalized_value_usd END DESC NULLS LAST,
           CASE WHEN delta_status = 'exited' THEN weight_delta_bps ELSE NULL END ASC NULLS LAST,
           security_id ASC`,
        [managerCik, quarter],
      )
    ).map(rowToPosition);
    return ManagerHoldingsDetailSchema.parse({
      manager,
      commonStockOnly,
      positions,
      filings: await readFilingAudits(conn, managerCik, quarter),
    });
  });
}

async function queryTickerPivot(
  handle: ReleaseHandle,
  issuerCik: string,
  options: TickerPivotQueryOptions | undefined,
): Promise<TickerPivotData | null> {
  return withConnection(handle, async (conn) => {
    let f13Holders: TickerPivot13fHolder[] = [];
    let f13Issuer: { issuerName: string | null; ticker: string | null } = { issuerName: null, ticker: null };
    if (await hasForm13fTables(conn)) {
      // Latest quarter in which a manager still holds the issuer, else the latest with any row (e.g. only exits).
      const quarter =
        options?.quarter ??
        ((
          await readRows(
            conn,
            `SELECT coalesce(max(quarter_label) FILTER (WHERE delta_status <> 'exited'), max(quarter_label)) AS quarter_label
             FROM form13f_positions WHERE issuer_cik = ?`,
            [issuerCik],
          )
        )[0]?.quarter_label as string | null | undefined);
      if (quarter) {
        const rows = await readRows(
          conn,
          `SELECT p.*, m.manager_name, m.period_of_report, m.status
           FROM form13f_positions p
           JOIN form13f_managers m ON m.manager_cik = p.manager_cik AND m.quarter_label = p.quarter_label
           WHERE p.issuer_cik = ? AND p.quarter_label = ?
           ORDER BY CASE WHEN p.delta_status = 'exited' THEN 1 ELSE 0 END ASC, p.weight_pct DESC NULLS LAST,
             m.manager_name ASC, p.manager_cik ASC, p.security_id ASC`,
          [issuerCik, quarter],
        );
        f13Holders = rows.map((r) =>
          TickerPivot13fHolderSchema.parse({
            managerCik: r.manager_cik,
            managerName: r.manager_name,
            periodOfReport: r.period_of_report,
            quarterLabel: r.quarter_label,
            status: r.status,
            weightPct: nullableNumber(r.weight_pct),
            convictionScoreRaw: nullableNumber(r.conviction_score_raw),
            deltaStatus: r.delta_status,
            shareDeltaPct: nullableNumber(r.share_delta_pct),
            weightDeltaBps: nullableNumber(r.weight_delta_bps),
            comparisonPriorQuarter: r.comparison_prior_quarter,
            latestSourceUrl: r.latest_source_url,
          }),
        );
        const first = rows[0];
        if (first) {
          f13Issuer = {
            issuerName: (first.issuer_name as string | null) ?? null,
            ticker: (rows.find((r) => r.ticker !== null)?.ticker as string | undefined) ?? null,
          };
        }
      }
    }

    const form4Clusters = (
      await readRows(
        conn,
        `SELECT ${CLUSTER_COLUMNS} FROM form4_clusters WHERE issuer_cik = ?
         ORDER BY CASE WHEN status = 'verified' THEN 0 ELSE 1 END ASC, total_usd DESC, window_key ASC, cluster_id ASC`,
        [issuerCik],
      )
    ).map(rowToClusterSummary);
    const campaigns13d = (
      await readRows(
        conn,
        `SELECT ${CAMPAIGN_COLUMNS} FROM campaigns_13d WHERE issuer_cik = ?
         ORDER BY CAST(latest_acceptance_time AS TIMESTAMPTZ) DESC, campaign_key ASC`,
        [issuerCik],
      )
    ).map(rowToCampaignSummary);

    if (f13Holders.length === 0 && form4Clusters.length === 0 && campaigns13d.length === 0) return null;
    const pick = (...values: Array<string | null | undefined>) => values.find((v): v is string => typeof v === 'string') ?? null;
    return TickerPivotDataSchema.parse({
      issuerCik,
      issuerName: pick(campaigns13d[0]?.issuerName, form4Clusters[0]?.issuerName, f13Issuer.issuerName),
      ticker: pick(
        ...campaigns13d.map((c) => c.ticker),
        ...form4Clusters.map((c) => c.ticker),
        f13Issuer.ticker,
      ),
      f13Holders,
      form4Clusters,
      campaigns13d,
    });
  });
}
