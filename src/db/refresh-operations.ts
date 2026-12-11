import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api';
import { randomUUID } from 'node:crypto';
import { lstat, open, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { CurrentReleasePointerSchema, ReleaseManifestSchema, type CurrentReleasePointer } from '../shared/contracts.ts';
import {
  CURRENT_POINTER_FILE,
  MANIFEST_FILE,
  RELEASE_DB_FILE,
  SCHEMA_VERSION,
  isValidReleaseId,
  releasesDirFor,
} from './builder.ts';
import { acquireBuildLock, BuildLockHeldError } from './lock.ts';

const RELEASE_ID = z.string().refine(isValidReleaseId);
const HOURS_MS = 60 * 60 * 1000;
export const DEFAULT_MAX_AGE_HOURS = 26;
export const REFRESH_STATUS_FILE = 'refresh-status.json';

const RefreshResultSchema = z.object({
  status: z.enum(['success', 'failed']),
  stage: z.string().min(1),
  completedAt: z.iso.datetime(),
  releaseId: RELEASE_ID.nullable(),
  error: z.string().nullable(),
}).refine((run) => run.status !== 'success' || (run.stage === 'complete' && run.error === null));

// Report known operational stages, while keeping arbitrary text from the source record out of alerts.
const REFRESH_STAGES = new Set(['config', 'lock', '13d', 'form4', '13f', 'extract', 'build', 'status', 'checkpoint']);

const SNAPSHOT_SCHEMA_FILES = [
  '../../sql/00_staging/01_init.sql',
  '../../sql/10_13d/01_campaigns.sql',
  '../../sql/20_form4/01_clusters.sql',
  '../../sql/30_13f/01_overlap.sql',
];

export interface OperationsResult {
  status: 'healthy' | 'missing' | 'stale' | 'failed' | 'invalid' | 'blocked' | 'rolled_back';
  stage: string;
  completedAt: string | null;
  releaseId: string | null;
  errorSummary: string | null;
}

type OperationErrorStatus = Exclude<OperationsResult['status'], 'healthy' | 'rolled_back'>;

export function operationsError(
  status: OperationErrorStatus,
  stage: string,
  errorSummary: string,
  run?: Pick<OperationsResult, 'completedAt' | 'releaseId'>,
): OperationsResult {
  return {
    status,
    stage,
    completedAt: run?.completedAt ?? null,
    releaseId: run?.releaseId ?? null,
    errorSummary,
  };
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

async function pathInfo(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

async function readJson(path: string): Promise<unknown> {
  if (!(await lstat(path)).isFile()) throw new Error('Expected a regular file');
  return JSON.parse(await readFile(path, 'utf8'));
}

async function readPointer(releasesDir: string): Promise<CurrentReleasePointer | null> {
  try {
    const pointer = CurrentReleasePointerSchema.parse(await readJson(join(releasesDir, CURRENT_POINTER_FILE)));
    RELEASE_ID.parse(pointer.releaseId);
    if (pointer.previousReleaseId != null) RELEASE_ID.parse(pointer.previousReleaseId);
    return pointer;
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

async function readSnapshot(releasesDir: string, releaseId: string) {
  const releaseDir = join(releasesDir, releaseId);
  if (!(await lstat(releaseDir)).isDirectory()) throw new Error('Expected a release directory');
  const manifest = ReleaseManifestSchema.parse(await readJson(join(releaseDir, MANIFEST_FILE)));
  if (manifest.releaseId !== releaseId || manifest.schemaVersion !== SCHEMA_VERSION) {
    throw new Error('Release manifest does not match the release or supported schema');
  }
  const dbPath = join(releaseDir, RELEASE_DB_FILE);
  const dbInfo = await lstat(dbPath);
  if (!dbInfo.isFile() || dbInfo.size === 0 || await pathInfo(`${dbPath}.wal`)) {
    throw new Error('Expected a checkpointed release database file');
  }
  return { manifest, dbPath };
}

export interface RefreshCheckOptions {
  dataDir: string;
  maxAgeHours?: number;
  now?: Date;
}

export async function checkRefresh({
  dataDir,
  maxAgeHours = DEFAULT_MAX_AGE_HOURS,
  now,
}: RefreshCheckOptions): Promise<OperationsResult> {
  const maxAgeMs = maxAgeHours * HOURS_MS;
  if (!Number.isSafeInteger(maxAgeMs) || maxAgeMs <= 0) {
    return operationsError('invalid', 'arguments', 'Set --max-age-hours to a positive number of hours.');
  }

  const releasesDir = releasesDirFor(dataDir);
  let run;
  try {
    run = RefreshResultSchema.parse(await readJson(join(releasesDir, REFRESH_STATUS_FILE)));
  } catch (error) {
    return isMissing(error)
      ? operationsError('missing', 'record', 'No completed refresh is recorded. Check the refresh schedule and data directory.')
      : operationsError('invalid', 'record', 'The latest refresh result is unreadable or invalid. Check refresh logs and the status file.');
  }

  const ageMs = (now ?? new Date()).getTime() - Date.parse(run.completedAt);
  if (!Number.isFinite(ageMs) || ageMs < 0) {
    return operationsError('invalid', 'record', 'The refresh completedAt is in the future. Check the scheduler and monitor clocks.', run);
  }
  if (run.status === 'failed') {
    const stage = REFRESH_STAGES.has(run.stage) ? run.stage : 'refresh';
    return operationsError('failed', stage, 'The latest refresh failed. Inspect the refresh job logs and retry after resolving the cause.', run);
  }
  if (!run.releaseId) {
    return operationsError('invalid', 'record', 'The successful refresh recorded no release ID. Check the refresh job logs.', run);
  }

  try {
    const pointer = await readPointer(releasesDir);
    if (!pointer) {
      return operationsError('missing', 'publication', 'The current snapshot pointer is missing. Check the data directory and refresh logs.', run);
    }
    if (pointer.releaseId !== run.releaseId) {
      return operationsError('invalid', 'publication',
        `Active snapshot ${pointer.releaseId} differs from recorded release ${run.releaseId}. Check for an in-progress refresh, status write failure, manual build, or rollback.`, run);
    }
    await verifySnapshot(releasesDir, pointer.releaseId, { expectedBuiltAt: pointer.builtAt });
  } catch {
    return operationsError('invalid', 'publication', 'The current snapshot files or pointer are invalid. Inspect the release or recover a verified prior snapshot.', run);
  }
  if (ageMs > maxAgeMs) {
    return operationsError('stale', 'refresh', 'The last completed refresh exceeds --max-age-hours. Check the scheduler and run a refresh.', run);
  }

  return { status: 'healthy', stage: 'complete', completedAt: run.completedAt, releaseId: run.releaseId, errorSummary: null };
}

async function inspectDatabase<T>(
  instance: DuckDBInstance,
  inspect: (conn: DuckDBConnection) => Promise<T>,
): Promise<T> {
  try {
    const conn = await instance.connect();
    try {
      return await inspect(conn);
    } finally {
      conn.closeSync();
    }
  } finally {
    instance.closeSync();
  }
}

async function tableColumns(conn: DuckDBConnection): Promise<string[]> {
  const columns = await conn.runAndReadAll(`
    SELECT table_name, column_name, data_type
    FROM information_schema.columns
    JOIN information_schema.tables USING (table_catalog, table_schema, table_name)
    WHERE table_catalog = current_database() AND table_schema = 'main' AND table_type = 'BASE TABLE'`);
  return columns.getRowObjectsJson().map(({ table_name, column_name, data_type }) =>
    JSON.stringify([table_name, column_name, data_type]),
  );
}

async function verifyReaderSchema(conn: DuckDBConnection): Promise<void> {
  // Use the publisher's DDL so empty snapshots and detail tables get the same checks as populated ones.
  const ddl = await Promise.all(SNAPSHOT_SCHEMA_FILES.map((path) => readFile(new URL(path, import.meta.url), 'utf8')));
  const expected = await inspectDatabase(await DuckDBInstance.create(':memory:'), async (schema) => {
    for (const sql of ddl) await schema.run(sql);
    return tableColumns(schema);
  });
  const actual = new Set(await tableColumns(conn));
  if (expected.length === 0 || expected.some((column) => !actual.has(column))) {
    throw new Error('Database is missing required tables or columns or has incompatible column types');
  }
}

async function verifySnapshot(
  releasesDir: string,
  releaseId: string,
  { expectedBuiltAt, verifyContents }: { expectedBuiltAt?: string; verifyContents?: boolean },
): Promise<string> {
  const { manifest, dbPath } = await readSnapshot(releasesDir, releaseId);
  if (expectedBuiltAt !== undefined && manifest.builtAt !== expectedBuiltAt) {
    throw new Error('Snapshot timestamp differs from pointer');
  }
  const instance = await DuckDBInstance.create(dbPath, { access_mode: 'READ_ONLY' });
  await inspectDatabase(instance, async (conn) => {
    const metadata = (await conn.runAndReadAll(`
      SELECT release_id, built_at, schema_version, active_ai_profile FROM release_meta LIMIT 2`)).getRowObjectsJson();
    const row = metadata[0];
    if (!row || metadata.length !== 1 || row.release_id !== manifest.releaseId || row.built_at !== manifest.builtAt ||
      row.schema_version !== manifest.schemaVersion || row.active_ai_profile !== manifest.activeAiProfile) {
      throw new Error('Database metadata does not match the release manifest');
    }
    if (!verifyContents) return;

    await verifyReaderSchema(conn);
    const [stats] = (await conn.runAndReadAll(`SELECT
      CAST(COUNT(DISTINCT issuer_cik) AS INTEGER) AS watchlist_count,
      CAST(COUNT(*) FILTER (WHERE status = 'withheld') AS INTEGER) AS withheld_count,
      CAST(COUNT(*) AS INTEGER) AS filing_count
      FROM overview_items`)).getRowObjectsJson();
    if (!stats || stats.watchlist_count !== manifest.stats.watchlistCount || stats.withheld_count !== manifest.stats.withheldCount ||
      stats.filing_count !== manifest.stats.filingCount) {
      throw new Error('Database counts do not match the release manifest');
    }
    await conn.run(`SELECT
      (SELECT campaign_key FROM campaigns_13d LIMIT 1),
      (SELECT cluster_id FROM form4_clusters LIMIT 1),
      (SELECT manager_cik FROM form13f_managers LIMIT 1),
      (SELECT edge_id FROM form13f_overlap_edges LIMIT 1)`);
  });
  return manifest.builtAt;
}

// The builder's atomic writer is private. Keep its durable write and same-directory rename protocol.
async function replacePointer(releasesDir: string, pointer: CurrentReleasePointer): Promise<void> {
  const tempPath = join(releasesDir, `.${CURRENT_POINTER_FILE}.tmp-${randomUUID()}`);
  const temp = await open(tempPath, 'wx');
  try {
    try {
      await temp.writeFile(`${JSON.stringify(pointer, null, 2)}\n`, 'utf8');
      await temp.sync();
    } finally {
      await temp.close();
    }
    await rename(tempPath, join(releasesDir, CURRENT_POINTER_FILE));
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }

  // Directory fsync is best-effort, as in the publisher. The pointer has already been replaced.
  try {
    const dir = await open(releasesDir, 'r');
    try {
      await dir.sync();
    } finally {
      await dir.close();
    }
  } catch {
    // Some filesystems do not support directory fsync.
  }
}

export interface RollbackOptions {
  dataDir: string;
  expectedCurrent: string;
  targetReleaseId: string;
}

export async function rollbackSnapshot({ dataDir, expectedCurrent, targetReleaseId }: RollbackOptions): Promise<OperationsResult> {
  if (!isValidReleaseId(expectedCurrent) || !isValidReleaseId(targetReleaseId) || expectedCurrent === targetReleaseId) {
    return operationsError('invalid', 'arguments', 'Supply distinct release IDs for --expected-current and --to.');
  }
  const releasesDir = releasesDirFor(dataDir);
  let refreshLock;
  try {
    // Use the refresh command's lock order. A run may be updating its checkpoint before or after publication.
    refreshLock = await acquireBuildLock(join(releasesDir, '.refresh'));
  } catch (error) {
    return error instanceof BuildLockHeldError
      ? operationsError('blocked', 'lock', 'A refresh or rollback holds the refresh lock. Retry after it finishes.')
      : operationsError('failed', 'lock', 'The refresh lock is unavailable. Check the data directory and write access.');
  }

  try {
    return await rollbackWithPublicationLock(releasesDir, expectedCurrent, targetReleaseId);
  } finally {
    await refreshLock.release();
  }
}

async function rollbackWithPublicationLock(releasesDir: string, expectedCurrent: string, targetReleaseId: string): Promise<OperationsResult> {
  let lock;
  try {
    lock = await acquireBuildLock(releasesDir);
  } catch (error) {
    return error instanceof BuildLockHeldError
      ? operationsError('blocked', 'lock', 'A publisher holds the snapshot lock. Retry after it finishes.')
      : operationsError('failed', 'lock', 'The snapshot lock is unavailable. Check the data directory and write access.');
  }
  try {
    let pointer;
    try {
      pointer = await readPointer(releasesDir);
    } catch {
      return operationsError('invalid', 'publication', 'The current snapshot pointer is unreadable or invalid. Recover from a known-good backup.');
    }
    if (!pointer) {
      return operationsError('missing', 'publication', 'The current snapshot pointer is missing. Check the data directory.');
    }
    if (pointer.releaseId !== expectedCurrent || pointer.previousReleaseId !== targetReleaseId) {
      return operationsError('blocked', 'publication', 'The current and prior releases do not match the requested rollback. Recheck current.json.');
    }

    let builtAt;
    try {
      builtAt = await verifySnapshot(releasesDir, targetReleaseId, { verifyContents: true });
    } catch {
      return operationsError('invalid', 'verification', 'The prior snapshot could not be verified. Check its manifest and DuckDB database.');
    }

    try {
      // Retire the displaced release from normal and pinned reads while keeping its files for investigation.
      await replacePointer(releasesDir, { releaseId: targetReleaseId, builtAt, previousReleaseId: null });
    } catch {
      return operationsError('failed', 'publication', 'The verified prior snapshot could not be activated. Check write access and free space.');
    }
    return {
      status: 'rolled_back',
      stage: 'complete',
      completedAt: new Date().toISOString(),
      releaseId: targetReleaseId,
      errorSummary: null,
    };
  } finally {
    await lock.release();
  }
}
