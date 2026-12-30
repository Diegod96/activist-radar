import { existsSync } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { CurrentReleasePointerSchema, ReleaseManifestSchema, type CurrentReleasePointer, type ReleaseManifest } from '../shared/contracts.ts';
import { canonicalJson } from '../shared/hash.ts';
import { CorruptReleaseError, type FreshReleaseVerifier, type PendingPublication, type ReleaseRef, type StoredRelease } from '../shared/publication.ts';
import { SCHEMA_VERSION, checkReservation, isUnprotected, isValidReleaseId, readCommittedPointer, releasesDirFor } from './builder.ts';
import { acquireBuildLock, BuildLockHeldError, type BuildLockHandle } from './lock.ts';
import { getDatabaseSizeBytes, openDatabase, PGLITE_DIR_NAME, type DatabaseHandle, type SqlExecutor } from './pg-client.ts';
import { claimReservation, readGuestReleases, releaseRef } from './publication.ts';

const RELEASE_ID = z.string().refine(isValidReleaseId);
const HOURS_MS = 60 * 60 * 1000;
const MB = 1024 * 1024;
const DB_SIZE_WARN_BYTES = 350 * MB;
const DB_SIZE_FAIL_BYTES = 480 * MB;
const DEFAULT_MAX_AGE_HOURS = 26;
const REFRESH_STATUS_FILE = 'refresh-status.json';

const RefreshResultSchema = z.object({
  status: z.enum(['success', 'failed']),
  stage: z.string().min(1),
  completedAt: z.iso.datetime(),
  releaseId: RELEASE_ID.nullable(),
  error: z.string().nullable(),
  warnings: z.array(z.string()).optional(),
}).refine((run) => run.status !== 'success' || (run.stage === 'complete' && run.error === null));

export type RefreshStatusRecord = z.infer<typeof RefreshResultSchema>;

// Report known operational stages, while keeping arbitrary text from the source record out of alerts.
const REFRESH_STAGES = new Set(['config', 'lock', '13d', 'form4', '13f', 'extract', 'build', 'status', 'checkpoint']);

const REQUIRED_SNAPSHOT_COLUMNS: ReadonlyArray<readonly [table: string, column: string]> = [
  ['overview_items', 'release_id'],
  ['overview_items', 'id'],
  ['overview_items', 'issuer_cik'],
  ['overview_items', 'pillar'],
  ['overview_items', 'headline'],
  ['overview_items', 'status'],
  ['campaigns_13d', 'release_id'],
  ['campaigns_13d', 'campaign_key'],
  ['campaign_filings_13d', 'release_id'],
  ['campaign_reporting_persons_13d', 'release_id'],
  ['campaign_exhibits_13d', 'release_id'],
  ['campaign_paragraphs_13d', 'release_id'],
  ['campaign_transitions_13d', 'release_id'],
  ['campaign_extractions_13d', 'release_id'],
  ['form4_trades', 'release_id'],
  ['form4_reconciliations', 'release_id'],
  ['form4_clusters', 'release_id'],
  ['form4_clusters', 'cluster_id'],
  ['form4_cluster_officers', 'release_id'],
  ['form4_cluster_trades', 'release_id'],
  ['form4_cluster_reconciliations', 'release_id'],
  ['form13f_managers', 'release_id'],
  ['form13f_managers', 'manager_cik'],
  ['form13f_filings', 'release_id'],
  ['form13f_positions', 'release_id'],
  ['form13f_overlap_edges', 'release_id'],
  ['form13f_overlap_edges', 'edge_id'],
];

export interface OperationsResult {
  status: 'healthy' | 'missing' | 'stale' | 'failed' | 'invalid' | 'blocked' | 'rolled_back';
  stage: string;
  completedAt: string | null;
  releaseId: string | null;
  errorSummary: string | null;
  warnings?: string[];
  databaseSizeBytes?: number;
  databaseSizeWarning?: string;
}

type OperationErrorStatus = Exclude<OperationsResult['status'], 'healthy' | 'rolled_back'>;

export function operationsError(
  status: OperationErrorStatus,
  stage: string,
  errorSummary: string,
  run?: Pick<OperationsResult, 'completedAt' | 'releaseId' | 'warnings' | 'databaseSizeBytes' | 'databaseSizeWarning'>,
): OperationsResult {
  return {
    status,
    stage,
    completedAt: run?.completedAt ?? null,
    releaseId: run?.releaseId ?? null,
    errorSummary,
    ...(run?.warnings && run.warnings.length > 0 ? { warnings: run.warnings } : {}),
    ...(run?.databaseSizeBytes !== undefined ? { databaseSizeBytes: run.databaseSizeBytes } : {}),
    ...(run?.databaseSizeWarning !== undefined ? { databaseSizeWarning: run.databaseSizeWarning } : {}),
  };
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

async function readJson(path: string): Promise<unknown> {
  if (!(await lstat(path)).isFile()) throw new Error('Expected a regular file');
  return JSON.parse(await readFile(path, 'utf8'));
}

function canOpenDb(releasesDir: string, databaseUrl?: string): boolean {
  return Boolean(databaseUrl?.trim()) || existsSync(join(releasesDir, PGLITE_DIR_NAME));
}

async function readPointer(conn: SqlExecutor): Promise<CurrentReleasePointer | null> {
  const pointer = await readCommittedPointer(conn);
  if (!pointer) return null;
  RELEASE_ID.parse(pointer.releaseId);
  if (pointer.previousReleaseId != null) RELEASE_ID.parse(pointer.previousReleaseId);
  return pointer;
}

async function readRefreshStatusFromDb(conn: SqlExecutor): Promise<RefreshStatusRecord | null> {
  const rows = await conn.query<{
    status: string;
    stage: string;
    completed_at: string;
    release_id: string | null;
    error: string | null;
    warnings_json?: unknown;
  }>(`
    SELECT status, stage, completed_at, release_id, error, warnings_json
    FROM activist_radar.refresh_status
    WHERE id = TRUE
  `);
  const row = rows[0];
  if (!row) return null;
  const rawWarnings = typeof row.warnings_json === 'string' ? JSON.parse(row.warnings_json) : row.warnings_json;
  const warnings = Array.isArray(rawWarnings) && rawWarnings.length > 0 ? rawWarnings : undefined;
  return RefreshResultSchema.parse({
    status: row.status,
    stage: row.stage,
    completedAt: row.completed_at,
    releaseId: row.release_id,
    error: row.error,
    ...(warnings !== undefined ? { warnings } : {}),
  });
}

export async function writeRefreshStatus(
  options: { dataDir?: string; databaseUrl?: string },
  record: RefreshStatusRecord,
): Promise<void> {
  const parsed = RefreshResultSchema.parse(record);
  const warningsJson = parsed.warnings && parsed.warnings.length > 0 ? JSON.stringify(parsed.warnings) : null;
  const releasesDir = options.dataDir ? releasesDirFor(options.dataDir) : undefined;
  const db = await openDatabase({ databaseUrl: options.databaseUrl, releasesDir });
  try {
    await db.withConnection(async (conn) => {
      await conn.query(
        `INSERT INTO activist_radar.refresh_status (id, status, stage, completed_at, release_id, error, warnings_json, updated_at)
         VALUES (TRUE, $1, $2, $3, $4, $5, $6, now())
         ON CONFLICT (id) DO UPDATE SET
           status = EXCLUDED.status,
           stage = EXCLUDED.stage,
           completed_at = EXCLUDED.completed_at,
           release_id = EXCLUDED.release_id,
           error = EXCLUDED.error,
           warnings_json = EXCLUDED.warnings_json,
           updated_at = now()`,
        [parsed.status, parsed.stage, parsed.completedAt, parsed.releaseId, parsed.error, warningsJson],
      );
    });
  } finally {
    await db.close();
  }
}

async function verifyReaderSchema(conn: SqlExecutor): Promise<void> {
  const rows = await conn.query<{ table_name: string; column_name: string }>(
    `SELECT table_name, column_name
     FROM information_schema.columns
     WHERE table_schema = 'activist_radar'`,
  );
  const actual = new Set(rows.map((r) => `${r.table_name}.${r.column_name}`));
  for (const [table, column] of REQUIRED_SNAPSHOT_COLUMNS) {
    if (!actual.has(`${table}.${column}`)) {
      throw new Error(`Database is missing required column activist_radar.${table}.${column}`);
    }
  }
}

/** The release is consistent, but another version of this code wrote it. That is not damage. */
class UnsupportedReleaseError extends Error {}

async function verifyRelease(
  conn: SqlExecutor,
  releaseId: string,
  { expectedBuiltAt, verifyContents, withCheckpoint }: { expectedBuiltAt?: string; verifyContents?: boolean; withCheckpoint?: boolean },
): Promise<StoredRelease> {
  const rows = await conn.query<{
    release_id: string;
    built_at: string;
    schema_version: string;
    source_mode: string;
    active_ai_profile: string | null;
    manifest_json: unknown;
    checkpoint_json: unknown;
  }>(
    `SELECT release_id, built_at, schema_version, source_mode, active_ai_profile, manifest_json,
       ${withCheckpoint ? '(SELECT checkpoint_json FROM activist_radar.release_checkpoints WHERE release_id = $1)' : 'NULL'} AS checkpoint_json
     FROM activist_radar.releases
     WHERE release_id = $1`,
    [releaseId],
  );
  const row = rows[0];
  if (!row) throw new Error(`Release ${releaseId} is missing from activist_radar.releases`);
  const stored = (typeof row.manifest_json === 'string' ? JSON.parse(row.manifest_json) : row.manifest_json) as ReleaseManifest;
  const manifest = ReleaseManifestSchema.parse(stored);
  if (
    manifest.releaseId !== releaseId ||
    row.release_id !== manifest.releaseId ||
    row.built_at !== manifest.builtAt ||
    row.schema_version !== manifest.schemaVersion ||
    // Older manifests do not declare a source mode.
    (manifest.sourceMode !== undefined && row.source_mode !== manifest.sourceMode) ||
    row.active_ai_profile !== manifest.activeAiProfile
  ) {
    throw new CorruptReleaseError('Database metadata does not match the release manifest');
  }
  if (manifest.schemaVersion !== SCHEMA_VERSION) throw new UnsupportedReleaseError();
  if (expectedBuiltAt !== undefined && manifest.builtAt !== expectedBuiltAt) {
    throw new Error('Snapshot timestamp differs from pointer');
  }

  await verifyReaderSchema(conn);
  const checkpoint = typeof row.checkpoint_json === 'string' ? JSON.parse(row.checkpoint_json) : row.checkpoint_json;
  if (!verifyContents) return { manifest: stored, checkpoint };

  const [stats] = await conn.query<{
    watchlist_count: number;
    withheld_count: number;
    filing_count: number;
  }>(
    `SELECT
      -- Match overviewIssuerCik for new manifests. Older releases counted manager placeholders.
      (COUNT(DISTINCT issuer_cik) FILTER (WHERE NOT $2::boolean OR pillar <> '13f' OR NOT (
        id LIKE '13f:manager:%' OR (id LIKE '13f:edge:%' AND issuer_cik = ANY(string_to_array(id, ':')))
      )))::INTEGER AS watchlist_count,
      (COUNT(*) FILTER (WHERE status = 'withheld'))::INTEGER AS withheld_count,
      COUNT(*)::INTEGER AS filing_count
     FROM activist_radar.overview_items
     WHERE release_id = $1`,
    [releaseId, manifest.watchlistCountMode === 'issuers'],
  );
  if (
    !stats ||
    Number(stats.watchlist_count) !== manifest.stats.watchlistCount ||
    Number(stats.withheld_count) !== manifest.stats.withheldCount ||
    Number(stats.filing_count) !== manifest.stats.filingCount
  ) {
    throw new CorruptReleaseError('Database counts do not match the release manifest');
  }
  await conn.query(
    `SELECT
      (SELECT campaign_key FROM activist_radar.campaigns_13d WHERE release_id = $1 LIMIT 1),
      (SELECT cluster_id FROM activist_radar.form4_clusters WHERE release_id = $1 LIMIT 1),
      (SELECT manager_cik FROM activist_radar.form13f_managers WHERE release_id = $1 LIMIT 1),
      (SELECT edge_id FROM activist_radar.form13f_overlap_edges WHERE release_id = $1 LIMIT 1)`,
    [releaseId],
  );
  return { manifest: stored, checkpoint };
}

export interface RefreshCheckOptions {
  dataDir: string;
  databaseUrl?: string;
  maxAgeHours?: number;
  now?: Date;
  /** `ACTIVIST_RESTORE_ID` as the site has it. Without it nothing is healthy once a baseline is admitted. */
  restoreId?: string;
}

export async function checkRefresh({
  dataDir,
  databaseUrl,
  maxAgeHours = DEFAULT_MAX_AGE_HOURS,
  now,
  restoreId,
}: RefreshCheckOptions): Promise<OperationsResult> {
  const maxAgeMs = maxAgeHours * HOURS_MS;
  if (!Number.isSafeInteger(maxAgeMs) || maxAgeMs <= 0) {
    return operationsError('invalid', 'arguments', 'Set --max-age-hours to a positive number of hours.');
  }

  const releasesDir = releasesDirFor(dataDir);
  if (!canOpenDb(releasesDir, databaseUrl)) {
    // Smooth transition: check local fallback file if no DB exists yet.
    let run: RefreshStatusRecord;
    try {
      run = RefreshResultSchema.parse(await readJson(join(releasesDir, REFRESH_STATUS_FILE)));
    } catch (error) {
      return isMissing(error)
        ? operationsError('missing', 'record', 'No completed refresh is recorded. Check the refresh schedule and database.')
        : operationsError('invalid', 'record', 'The latest refresh result is unreadable or invalid. Check refresh logs and status.');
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
    return operationsError('missing', 'publication', 'The database has not been initialized yet. Check the database connection and migrations.', run);
  }

  const db = await openDatabase({ databaseUrl, releasesDir });
  try {
    return await db.withReadTransaction(async (conn) => {
      let run: RefreshStatusRecord | null;
      try {
        run = await readRefreshStatusFromDb(conn);
        if (!run) {
          const fallbackPath = join(releasesDir, REFRESH_STATUS_FILE);
          if (existsSync(fallbackPath)) {
            run = RefreshResultSchema.parse(await readJson(fallbackPath));
          }
        }
      } catch {
        return operationsError('invalid', 'record', 'The latest refresh result is unreadable or invalid. Check refresh logs and status.');
      }
      if (!run) {
        return operationsError('missing', 'record', 'No completed refresh is recorded. Check the refresh schedule and database.');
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

      let databaseSizeBytes: number | undefined;
      let databaseSizeWarning: string | undefined;
      try {
        databaseSizeBytes = await getDatabaseSizeBytes(conn);
        if (databaseSizeBytes > DB_SIZE_FAIL_BYTES) {
          return operationsError(
            'invalid',
            'capacity',
            `Database size (${Math.round(databaseSizeBytes / MB)} MB) exceeds the 480 MB limit.`,
            { ...run, databaseSizeBytes },
          );
        }
        if (databaseSizeBytes > DB_SIZE_WARN_BYTES) {
          databaseSizeWarning = `Database size (${Math.round(databaseSizeBytes / MB)} MB) exceeds 350 MB warning threshold.`;
        }
      } catch {
        // Ignore size probe errors on restricted backends.
      }

      try {
        const pointer = await readPointer(conn);
        if (!pointer) {
          return operationsError('missing', 'publication', 'The current snapshot pointer is missing. Check the database and refresh logs.', {
            ...run,
            databaseSizeBytes,
            databaseSizeWarning,
          });
        }
        if (pointer.releaseId !== run.releaseId) {
          return operationsError(
            'invalid',
            'publication',
            `Active snapshot ${pointer.releaseId} differs from recorded release ${run.releaseId}. Check for an in-progress refresh, status write failure, manual build, or rollback.`,
            { ...run, databaseSizeBytes, databaseSizeWarning },
          );
        }
        await verifyRelease(conn, pointer.releaseId, { expectedBuiltAt: pointer.builtAt });
      } catch {
        return operationsError('invalid', 'publication', 'The current snapshot metadata or schema is invalid. Inspect the release or recover a verified prior snapshot.', {
          ...run,
          databaseSizeBytes,
          databaseSizeWarning,
        });
      }

      // The committed release can be fine while guests see nothing: withdrawn, not opened after a restore, or another restore ID.
      try {
        const visible = restoreId ? (await readGuestReleases(conn, restoreId))?.current
          // What guests read without a restore ID. The pointer itself still names a release after it was withdrawn.
          : (await conn.query("SELECT 1 FROM activist_radar.unprotected_legacy_releases WHERE slot = 'current'"))[0];
        if (!visible) {
          return operationsError('missing', 'guests', restoreId
            ? 'Guests cannot read any release. Check for a withdrawn release or closed reads, and that ACTIVIST_RESTORE_ID is the one the site uses.'
            : 'Without an ACTIVIST_RESTORE_ID, guests cannot read any release. The current one was withdrawn, writes are frozen, or reads are protected and this monitor needs the ID that the site uses.', {
            ...run,
            databaseSizeBytes,
            databaseSizeWarning,
          });
        }
      } catch {
        return operationsError('invalid', 'guests', 'The monitor could not ask what guests can read. Check that every migration is applied and that its login has the grants in docs/refresh.md.', {
          ...run,
          databaseSizeBytes,
          databaseSizeWarning,
        });
      }

      if (ageMs > maxAgeMs) {
        return operationsError('stale', 'refresh', 'The last completed refresh exceeds --max-age-hours. Check the scheduler and run a refresh.', {
          ...run,
          databaseSizeBytes,
          databaseSizeWarning,
        });
      }

      return {
        status: 'healthy',
        stage: 'complete',
        completedAt: run.completedAt,
        releaseId: run.releaseId,
        errorSummary: null,
        ...(run.warnings && run.warnings.length > 0 ? { warnings: run.warnings } : {}),
        ...(databaseSizeBytes !== undefined ? { databaseSizeBytes } : {}),
        ...(databaseSizeWarning !== undefined ? { databaseSizeWarning } : {}),
      };
    });
  } finally {
    await db.close();
  }
}

export interface RollbackOptions {
  dataDir: string;
  databaseUrl?: string;
  expectedCurrent: string;
  targetReleaseId: string;
  /** The reservation this rollback commits. Required once a baseline is admitted, refused before. */
  reservation?: Pick<PendingPublication, 'intentSha256' | 'sequence'>;
  /**
   * Restores the target from object storage before the pointer moves, with no transaction open. Required once a baseline is
   * admitted. Proven damage to a served target then withdraws it and freezes writes. An outage alone changes nothing.
   */
  verifyTarget?: FreshReleaseVerifier;
}

/**
 * Makes the prior release current. Once a baseline is admitted this only commits a private candidate: guests keep the
 * served pair until the rollback is confirmed. It never prunes a release.
 */
export async function rollbackSnapshot(options: RollbackOptions): Promise<OperationsResult> {
  const { dataDir, databaseUrl, expectedCurrent, targetReleaseId } = options;
  if (!isValidReleaseId(expectedCurrent) || !isValidReleaseId(targetReleaseId) || expectedCurrent === targetReleaseId) {
    return operationsError('invalid', 'arguments', 'Supply distinct release IDs for --expected-current and --to.');
  }
  const releasesDir = releasesDirFor(dataDir);
  let refreshLock;
  try {
    refreshLock = await acquireBuildLock(join(releasesDir, '.refresh'), {
      databaseUrl,
      lockName: 'activist_radar:refresh',
    });
  } catch (error) {
    return error instanceof BuildLockHeldError
      ? operationsError('blocked', 'lock', 'A refresh or rollback holds the refresh lock. Retry after it finishes.')
      : operationsError('failed', 'lock', 'The refresh lock is unavailable. Check the data directory and database access.');
  }

  try {
    return await rollbackWithPublicationLock(refreshLock, releasesDir, options);
  } finally {
    await refreshLock.release();
  }
}

/** The stored target when the pointer pair and its rows allow the rollback. Proven damage throws `CorruptReleaseError`. */
async function checkRollback(
  conn: SqlExecutor, { expectedCurrent, targetReleaseId, verifyTarget }: RollbackOptions,
): Promise<OperationsResult | StoredRelease> {
  let pointer: CurrentReleasePointer | null;
  try {
    pointer = await readPointer(conn);
  } catch {
    return operationsError('invalid', 'publication', 'The current snapshot pointer is unreadable or invalid. Recover from a known-good backup.');
  }
  if (!pointer) {
    return operationsError('missing', 'publication', 'The current snapshot pointer is missing. Check the database.');
  }
  if (pointer.releaseId !== expectedCurrent || pointer.previousReleaseId !== targetReleaseId) {
    return operationsError('blocked', 'publication', 'The current and prior releases do not match the requested rollback. Recheck the active pointer.');
  }
  try {
    return await verifyRelease(conn, targetReleaseId, { verifyContents: true, withCheckpoint: verifyTarget !== undefined });
  } catch (error) {
    if (error instanceof CorruptReleaseError) throw error;
    if (error instanceof UnsupportedReleaseError) {
      return operationsError('invalid', 'verification', 'The prior snapshot has a schema version that this code does not support. Roll back with the code that published it.');
    }
    return unverified();
  }
}

const unverified = () => operationsError('invalid', 'verification', 'The prior snapshot could not be verified. Check its manifest and database rows.');

/** Its rows are what guests read, and those are compared for themselves. */
const damagedBackup = (problem: string) => operationsError('invalid', 'verification', `${problem} That is only the backup of the prior snapshot, so nothing changed. Put the right object back and retry.`);

type Fence = (conn: SqlExecutor) => Promise<void>;

/**
 * Changes nothing unless it returns `rolled_back`. Proven damage throws `CorruptReleaseError`. `recheck` is any refusal once the
 * download began: a lost lock, an outage, a wrong object or an ended reservation says nothing about the rows, which may have changed too.
 */
async function commitRollback(db: DatabaseHandle, fence: Fence, options: RollbackOptions): Promise<OperationsResult | { recheck: OperationsResult }> {
  const { targetReleaseId, reservation, verifyTarget } = options;
  /** The digests this job reserved, which the stored rows still have, or null in the legacy flow, which has no reservation. */
  const preflight = async (conn: SqlExecutor): Promise<OperationsResult | { reserved: ReleaseRef | null }> => {
    let state;
    try {
      state = await checkReservation(conn, 'rollback', targetReleaseId, reservation);
    } catch {
      return operationsError('failed', 'publication', 'The publication state could not be read. Check database access and migrations.');
    }
    if (state.legacy) return { reserved: null };
    if (!state.target || !verifyTarget) {
      return operationsError('failed', 'publication', 'A protected rollback needs its own pending reservation and a check of the target in object storage. An unprotected one takes no reservation.');
    }
    if (!state.intact) throw new CorruptReleaseError('The stored release does not match its reservation');
    return { reserved: state.target };
  };

  let verifiedRef: string | undefined;
  if (verifyTarget) {
    // Before the download, which can be large and holds both locks.
    const checked = await db.withReadTransaction(async (conn) => {
      const allowed = await preflight(conn);
      if ('status' in allowed) return allowed;
      const stored = await checkRollback(conn, options);
      return 'status' in stored ? stored : { ...allowed, stored };
    });
    if ('status' in checked) return checked;
    const { reserved, stored } = checked;
    const ref = reserved ?? releaseRef(stored);
    verifiedRef = canonicalJson(ref);
    let verified;
    try {
      verified = await verifyTarget(stored);
    } catch (error) {
      if (error instanceof CorruptReleaseError) {
        if (error.storage) return { recheck: damagedBackup(error.message) };
        return { recheck: operationsError('invalid', 'verification', 'This version of the app does not accept the manifest or checkpoint of the prior snapshot, so nothing changed. Roll back with the code that published it.') };
      }
      return { recheck: operationsError('failed', 'verification', 'The prior snapshot could not be read back from object storage, so nothing changed. Check storage access and retry.') };
    }
    if (canonicalJson(verified) !== canonicalJson({ ...ref, inputs: ReleaseManifestSchema.parse(stored.manifest).inputs })) {
      return { recheck: damagedBackup('Object storage does not hold the stored release.') };
    }
  }

  const result = await db.withWriteTransaction<OperationsResult>(async (conn) => {
    if (!verifyTarget) {
      const allowed = await preflight(conn);
      if ('status' in allowed) return allowed;
    }
    const stored = await checkRollback(conn, options);
    if ('status' in stored) return stored;
    if (verifiedRef !== undefined && canonicalJson(releaseRef(stored)) !== verifiedRef) {
      throw new CorruptReleaseError('The stored release changed while it was being verified');
    }

    try {
      await fence(conn);
    } catch {
      return operationsError('blocked', 'lock', 'The refresh or snapshot lock was lost, so nothing changed. Recheck the active pointer and retry.');
    }
    if (verifyTarget) {
      // Again under the fence: the rows or the reservation may have changed during the download.
      const allowed = await preflight(conn);
      if ('status' in allowed) return allowed;
    }

    try {
      if (reservation) await claimReservation(conn, reservation);
      await conn.query(
        `UPDATE activist_radar.${reservation ? 'committed_pointer' : 'release_pointer'}
         SET current_release_id = $1, previous_release_id = NULL, updated_at = now()
         WHERE id = TRUE`,
        [targetReleaseId],
      );
    } catch {
      return operationsError('failed', 'publication', 'The verified prior snapshot could not be activated. Check database write access.');
    }
    return {
      status: 'rolled_back',
      stage: 'complete',
      completedAt: new Date().toISOString(),
      releaseId: targetReleaseId,
      errorSummary: null,
    };
  });
  return verifyTarget && result.status !== 'rolled_back' ? { recheck: result } : result;
}

/**
 * After a rollback that did not verify: denies a target that guests can read and freezes writes, like every writer step does,
 * if it is damaged (no `refusal`) or its rows no longer match what was confirmed. Neither pointer moves, so guests keep the
 * current release.
 */
async function withdrawDamaged(db: DatabaseHandle, fence: Fence, releaseId: string, refusal: OperationsResult | null): Promise<OperationsResult> {
  const damaged = refusal === null;
  let proven = damaged;
  try {
    return await db.withWriteTransaction(async (conn) => {
      // A lost lock stops the withdrawal, but not the report that it was needed.
      const lost = await fence(conn).then(() => null, (error: unknown) => ({ error }));
      if (await isUnprotected(conn)) return refusal ?? unverified();
      const [unsafe] = await conn.query(
        `SELECT 1 FROM activist_radar.publication_control c
         JOIN activist_radar.served_pointer s ON $1::TEXT IN (s.current_release_id, s.previous_release_id)
         WHERE c.mode = 'served' AND EXISTS (SELECT 1 FROM activist_radar.release_allows WHERE release_id = $1)
           AND ($2::BOOLEAN OR NOT activist_radar.release_intact($1))`,
        [releaseId, damaged],
      );
      if (!unsafe) return refusal ?? unverified();
      proven = true;
      if (lost) throw lost.error;
      const reason = `Release ${releaseId} did not verify for a rollback`;
      await conn.query('SELECT activist_radar.publication_deny($1, $2)', [releaseId, reason]);
      await conn.query('SELECT activist_radar.publication_freeze($1)', [reason]);
      return operationsError('invalid', 'verification', 'The prior snapshot is damaged. It was withdrawn and publication writes are frozen. The current snapshot stays live.');
    });
  } catch {
    if (!proven) return refusal ?? unverified();
    return operationsError('failed', 'withdrawal', `The prior snapshot ${releaseId} is damaged but could not be withdrawn, so guests may still read it. Deny it now or retry.`);
  }
}

async function rollbackWithPublicationLock(
  refreshLock: BuildLockHandle,
  releasesDir: string,
  options: RollbackOptions,
): Promise<OperationsResult> {
  const { databaseUrl, targetReleaseId } = options;
  let lock: BuildLockHandle;
  try {
    lock = await acquireBuildLock(releasesDir, { databaseUrl });
  } catch (error) {
    return error instanceof BuildLockHeldError
      ? operationsError('blocked', 'lock', 'A publisher holds the snapshot lock. Retry after it finishes.')
      : operationsError('failed', 'lock', 'The snapshot lock is unavailable. Check the data directory and database access.');
  }
  try {
    if (!canOpenDb(releasesDir, databaseUrl)) {
      return operationsError('missing', 'publication', 'The current snapshot pointer is missing. Check the database.');
    }
    const db = await openDatabase({ databaseUrl, releasesDir });
    try {
      const fence: Fence = async (conn) => {
        await refreshLock.fence(conn);
        await lock.fence(conn);
      };
      const result = await commitRollback(db, fence, options).catch((error: unknown) => {
        if (error instanceof CorruptReleaseError) return null;
        throw error;
      });
      if (result && 'recheck' in result) return await withdrawDamaged(db, fence, targetReleaseId, result.recheck);
      if (result && (result.status !== 'invalid' || result.stage !== 'verification')) return result;
      return await withdrawDamaged(db, fence, targetReleaseId, result);
    } finally {
      await db.close();
    }
  } finally {
    await lock.release();
  }
}
