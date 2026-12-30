import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, readFile, rename, rm } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { buildRelease, CURRENT_POINTER_FILE, DatabaseCapacityError, isCampaign13dInput, isForm13fInput, isForm4Input, isValidReleaseId, readCurrentPointer, readReleaseManifest, releasesDirFor, type BuildReleaseOptions } from '../db/builder.ts';
import { acquireBuildLock, BuildLockHeldError, BuildLockLostError, type BuildLockHandle } from '../db/lock.ts';
import { openDatabase, RefreshDatabaseConfigError, resolveRefreshDatabaseUrl, type SqlExecutor } from '../db/pg-client.ts';
import { PublicationError, releaseRef } from '../db/publication.ts';
import { buildSeedActivistMap, FORM4_FORMS, FORM13F_FORMS, FORM13F_POST_2023_CUTOFF, form13fArchiveWindow, parseMasterIdx, SCHEDULE_13D_FORMS, type MasterIdxEntry } from '../sec/edgar-index.ts';
import { SecHttpError, type SecFetcherOptions } from '../sec/fetcher.ts';
import { SeedActivistsConfigSchema, type CurrentReleasePointer, type SeedActivistsConfig } from '../shared/contracts.ts';
import { canonicalJson, sha256Buffer, sha256String } from '../shared/hash.ts';
import { hydrateExtractionRetryCache, hydrateManifestInputs, R2ObjectStore, r2ConfigFromEnv, uploadExtractionRetryCache, uploadImmutableInputs, uploadReleaseDocuments, type R2SyncConfig } from '../storage/r2-sync.ts';
import { writeCandidate } from '../storage/publication-store.ts';
import { disableLangSmithUnlessEnabled } from './env.ts';
import { extractCampaigns, type ExtractCampaignsOptions } from './extract.ts';
import { acquireSendingLock, DEFAULT_SEED_FILE, ingest13dFilings, ingest13fFilings, ingestForm4Filings, resolveIncludeNonSeed, type FilingFailure, type Ingest13dOptions } from './ingest.ts';
import {
  archiveWindow, clearPoisonFilings, contiguousThroughQuarter, dateWindow, DEFAULT_RETAINED_13F_QUARTERS, isoDay,
  pruneCheckpointArchives, quarterNumber, quarterParts, readCheckpoint, readPoisonFilings, recordPoisonFailure,
  writeCheckpoint, writeCheckpointToDb, type ArchiveIngestMode, type Checkpoint, type DailySource, type PoisonFiling,
} from './refresh-state.ts';
import { runRefreshSchedule } from './refresh-schedule.ts';
import { assertUnreservedWorkAllowed, checkStatusPath, cleanAttempt, collectFiles, freezeParsedExhibits, linkFiles, markPublicationIntent, optional, promoteAttempt, writeStatus } from './refresh-files.ts';
import { IncompleteSecResponseError, RefreshFetcher } from './refresh-index.ts';
import { archiveBundlePrefix, archiveCutoff, checkArchiveCoverage, DEFAULT_RETAINED_FORM4_DAYS, selectRefreshInputs, verifyRetainedManifest } from './refresh-inputs.ts';

export { REFRESH_STATUS_FILE } from './refresh-files.ts';
type Stage = 'config' | 'lock' | '13d' | 'form4' | '13f' | 'extract' | 'build' | 'status' | 'complete';
export interface RefreshResult {
  status: 'success' | 'failed' | 'skipped';
  stage: Stage;
  completedAt: string;
  /** The committed release, which a protected refresh does not change. */
  releaseId: string | null;
  error: string | null;
  warnings?: string[];
  /** Finished and stored, but not published: once protection is on, only `pnpm publication publish` does that. */
  prepared?: string;
}

const STAGE_ERRORS: Record<Stage, string> = {
  config: 'Invalid refresh configuration or unreadable checkpoint.',
  lock: 'Could not acquire the refresh lock.',
  '13d': 'Schedule 13D index or filing ingest failed.',
  form4: 'Form 4 filing ingest failed.',
  '13f': 'Form 13F archive ingest failed.',
  extract: 'Schedule 13D extraction failed.',
  build: 'Snapshot publication failed.',
  status: 'Could not persist refresh status.',
  complete: 'Could not finish refresh.',
};

/** Each transfer holds a whole file in memory, and 13F bundles are large. */
const R2_TRANSFERS = { concurrency: 2 };

class RefreshFailure extends Error {}
class FatalArchiveCleanupError extends Error {}

const CLI_OPTIONS = {
  'data-dir': { type: 'string' },
  'seed-file': { type: 'string' },
  'from-date': { type: 'string' },
  'from-quarter': { type: 'string' },
  'max-days': { type: 'string' },
  'max-quarters': { type: 'string' },
  'lookback-days': { type: 'string' },
  limit: { type: 'string' },
  extract: { type: 'boolean' },
  'ai-profile': { type: 'string' },
  'max-campaigns': { type: 'string' },
  'max-input-tokens': { type: 'string' },
  '13f-mode': { type: 'string' },
  'replace-sample': { type: 'boolean' },
  'retain-13f-quarters': { type: 'string' },
  'retain-form4-days': { type: 'string' },
} as const;

function readArguments(args: string[]) {
  const values = parseArgs({ args, options: CLI_OPTIONS, allowPositionals: false }).values;
  if (values['data-dir'] === '') throw new Error('Data directory is empty');
  resolveIncludeNonSeed(values['13f-mode']);
  return values;
}

function integer(value: string | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < min || n > max) throw new Error('Invalid integer');
  return n;
}

interface RefreshRuntime {
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  sec?: Omit<SecFetcherOptions, 'userAgent'>;
  modelInvoker?: ExtractCampaignsOptions['modelInvoker'];
  liteParse?: Ingest13dOptions['liteParse'];
  /** Replaces the store built from the `R2_*` variables. */
  r2Store?: R2ObjectStore;
}

/** Runs one R2 step. Its error detail names keys and statuses, never credentials, and goes to stderr only. */
async function r2Step<T>(failure: string, step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (error) {
    console.warn(`[refresh] ${failure} ${(error as Error).message}`);
    throw new RefreshFailure(failure);
  }
}

function selectDailyRows(entries: MasterIdxEntry[], seen: Set<string>, limit: number): MasterIdxEntry[] {
  const rows = new Map<string, MasterIdxEntry>();
  const dailyCounts = new Map<string, number>();
  for (const entry of entries) {
    if (seen.has(entry.accession) || rows.has(entry.accession)) continue;
    rows.set(entry.accession, entry);
    const count = (dailyCounts.get(entry.dateFiled) ?? 0) + 1;
    if (count > limit) throw new RefreshFailure('A filing date exceeded --limit. Increase the limit and retry.');
    dailyCounts.set(entry.dateFiled, count);
  }
  return [...rows.values()];
}

interface DailyIngestResult {
  ingested: number;
  failures: FilingFailure[];
}

function failureReason({ message, httpStatus }: FilingFailure): string {
  return httpStatus ? `SEC returned HTTP ${httpStatus}.` : message.split('\n', 1)[0]!.slice(0, 200);
}

function poisonWarning(accession: string, { source, failureCount, lastError }: PoisonFiling): string {
  return `Skipped poison ${source} filing ${accession} after ${failureCount} failures: ${lastError}`;
}

/** Updates per-filing failure counts. The window still fails unless every failed filing is now skipped. */
async function settleDailyResult(
  withDb: <T>(run: (conn: SqlExecutor) => Promise<T>) => Promise<T>,
  poison: Map<string, PoisonFiling>, source: DailySource, rows: MasterIdxEntry[], result: DailyIngestResult, now: string,
): Promise<void> {
  const failed = new Set(result.failures.map(({ accession }) => accession));
  const recovered = rows.map(({ accession }) => accession).filter((a) => poison.has(a) && !failed.has(a));
  // An outage or throttling says nothing about the filing, so it is retried for as long as it lasts.
  const counted = result.failures.filter(({ retryable }) => retryable === false);
  if (recovered.length > 0 || counted.length > 0) {
    await withDb(async (conn) => {
      if (recovered.length > 0) await clearPoisonFilings(conn, recovered);
      for (const failure of counted) {
        poison.set(failure.accession, await recordPoisonFailure(conn, source, failure.accession, failureReason(failure), now));
      }
    });
    for (const accession of recovered) poison.delete(accession);
  }
  if (result.ingested + failed.size !== rows.length || [...failed].some((accession) => !poison.get(accession)?.skipped)) {
    throw new RefreshFailure('Filing ingest was incomplete. The date window will be retried.');
  }
}

async function rejectLegacySample(dataDir: string, env: NodeJS.ProcessEnv, pointer: CurrentReleasePointer | null): Promise<void> {
  const fixtures = ['raw/13d/phase1-campaigns.json', 'raw/form4/phase3-form4.json', 'raw/13f/phase4-13f.json'];
  if (env.ACTIVIST_BOOTSTRAP_SAMPLE === 'true' || pointer?.releaseId === 'demo-sample') {
    throw new RefreshFailure('Refresh requires a sample-free volume and sample bootstrap disabled.');
  }
  for (const fixture of fixtures) {
    if (await optional(lstat(join(dataDir, fixture)))) throw new RefreshFailure('Refresh requires a sample-free volume and sample bootstrap disabled.');
  }
}

async function readPointer(releasesDir: string, databaseUrl?: string): Promise<CurrentReleasePointer | null> {
  const pointer = await readCurrentPointer(releasesDir, { databaseUrl });
  if (pointer ? !isValidReleaseId(pointer.releaseId) : await optional(lstat(join(releasesDir, CURRENT_POINTER_FILE)))) {
    throw new RefreshFailure('The current release pointer is invalid.');
  }
  return pointer;
}

/** Ingest writes one JSON object per filing line, so reconciliation need not load the entire archive again. */
async function checkSeedAccessions(path: string, expected: Set<string>): Promise<void> {
  const remaining = new Set(expected);
  if (remaining.size === 0) return;
  const stream = createReadStream(path);
  try {
    for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
      const row = line.trim().replace(/^,|,$/g, '');
      if (!row.startsWith('{') || row.startsWith('{"schemaVersion"')) continue;
      const filing = JSON.parse(row) as { isSeedCohort?: boolean; accessionNumber: string };
      if (filing.isSeedCohort && remaining.delete(filing.accessionNumber) && remaining.size === 0) break;
    }
  } finally {
    stream.destroy();
  }
  if (remaining.size > 0) throw new RefreshFailure('The Form 13F archive is missing seed accessions listed in the master index.');
}

async function moveStagedFileIfAbsent(source: string, dest: string): Promise<boolean> {
  await mkdir(dirname(dest), { recursive: true });
  const existing = await optional(lstat(dest));
  if (existing?.isFile()) {
    await rm(source, { force: true });
    return false;
  }
  await rename(source, dest);
  return true;
}

async function importArchive(
  fetcher: RefreshFetcher, dataDir: string, stageDir: string, seedConfig: SeedActivistsConfig,
  seedCiks: ReadonlySet<string>, checkpoint: Checkpoint, q: number, today: string, includeNonSeed: boolean,
): Promise<string | null> {
  const { id, year, quarter } = quarterParts(q);
  const win = form13fArchiveWindow(year, quarter);
  const minDateFiled = win.startDate < FORM13F_POST_2023_CUTOFF ? FORM13F_POST_2023_CUTOFF : win.startDate;
  const windowEntries = new Map<string, MasterIdxEntry>();
  for (const idx of win.masterIndexQuarters) {
    const idxQuarterNum = idx.year * 4 + idx.quarter - 1;
    const index = await fetcher.index(idx.year, idx.quarter);
    for (const entry of parseMasterIdx(index, { forms: FORM13F_FORMS, allowedCiks: seedCiks, minDateFiled })) {
      if (entry.dateFiled < win.startDate || entry.dateFiled > win.endDate) continue;
      if (quarterNumber(new Date(entry.dateFiled)) !== idxQuarterNum) continue;
      if (!windowEntries.has(entry.accession)) windowEntries.set(entry.accession, entry);
    }
  }
  const expected = new Set(windowEntries.keys());
  const url = win.url;
  const data = await fetcher.fetchBuffer(url);
  const sha256 = sha256Buffer(data);
  const current = checkpoint.archives[id];
  const mode: ArchiveIngestMode = includeNonSeed ? 'full_universe' : 'seed_only';
  if (current?.sha256 === sha256 && (current.mode ?? 'full_universe') === mode) {
    await checkSeedAccessions(join(dataDir, current.bundlePath), expected);
    current.checkedOn = today;
    return null;
  }
  const archiveStageDir = join(stageDir, '.13f-attempt', id);
  await mkdir(archiveStageDir, { recursive: true });
  fetcher.archive = { url, data };
  const movedToStage: string[] = [];
  try {
    const result = await ingest13fFilings({
      fetcher,
      dataDir: archiveStageDir,
      seedConfig,
      year,
      quarter,
      indexUrls: fetcher.select([...windowEntries.values()]),
      includeNonSeed,
    });
    if (result.filingCount === 0 && (includeNonSeed || expected.size > 0)) {
      throw new RefreshFailure('Form 13F archive ingest was incomplete. The archive will be retried.');
    }
    await checkSeedAccessions(result.path, expected);
    if (result.failures.length > 0) {
      throw new RefreshFailure('Form 13F archive ingest was incomplete. The archive will be retried.');
    }
    const bundlePath = `${archiveBundlePrefix(year, quarter)}${basename(result.path)}`;
    try {
      for (const snapshot of [...result.submissionsSnapshots, result.companyTickersSnapshot]) {
        const dest = join(stageDir, relative(archiveStageDir, snapshot));
        if (await moveStagedFileIfAbsent(snapshot, dest)) movedToStage.push(dest);
      }
      const bundleDest = join(stageDir, bundlePath);
      if (await moveStagedFileIfAbsent(result.path, bundleDest)) movedToStage.push(bundleDest);
    } catch (moveError) {
      for (const dest of movedToStage) {
        try {
          await rm(dest, { force: true });
        } catch {
          throw new FatalArchiveCleanupError('Could not roll back partially staged Form 13F files.');
        }
      }
      throw moveError;
    }
    checkpoint.archives[id] = { sha256, checkedOn: today, bundlePath, mode };
    return result.filingCount > 0 ? bundlePath : null;
  } finally {
    fetcher.archive = undefined;
    await rm(archiveStageDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function runRefresh(args: string[], runtime: RefreshRuntime = {}): Promise<RefreshResult> {
  const env = runtime.env ?? process.env;
  const now = runtime.now ?? (() => new Date());
  const values = (() => { try { return readArguments(args); } catch { return null; } })();
  if (!values) {
    return { status: 'failed', stage: 'config', completedAt: now().toISOString(), releaseId: null, error: 'Invalid refresh command arguments.' };
  }
  let databaseUrl: string | undefined;
  try {
    databaseUrl = resolveRefreshDatabaseUrl(env);
  } catch (error) {
    const summary = error instanceof RefreshDatabaseConfigError ? error.message : STAGE_ERRORS.config;
    return { status: 'failed', stage: 'config', completedAt: now().toISOString(), releaseId: null, error: summary };
  }
  let r2Config: R2SyncConfig | null;
  try {
    r2Config = r2ConfigFromEnv(env);
  } catch (error) {
    // These messages name variables, never their values.
    return { status: 'failed', stage: 'config', completedAt: now().toISOString(), releaseId: null, error: (error as Error).message };
  }
  const r2Store = runtime.r2Store ?? (r2Config && new R2ObjectStore(r2Config));
  const dataDir = resolve(values['data-dir'] || env.ACTIVIST_DATA_DIR || 'data');
  const releasesDir = releasesDirFor(dataDir);
  const refreshDir = join(releasesDir, '.refresh');
  const stageDir = join(refreshDir, 'attempt');
  let releaseId: string | null = null;
  let prepared: string | null = null;
  let stage: Stage = 'lock';
  const warnings: string[] = [];
  const result = (status: RefreshResult['status'], error: string | null): RefreshResult => ({
    status,
    stage,
    completedAt: now().toISOString(),
    releaseId,
    error,
    ...(warnings.length > 0 ? { warnings: [...warnings] } : {}),
    ...(prepared !== null ? { prepared } : {}),
  });

  let lock: BuildLockHandle;
  try {
    // An ephemeral runner starts with an empty disk, and the remote advisory lock needs no directory.
    await mkdir(refreshDir, { recursive: true });
    // A refresh with a transport of its own sends nothing to the SEC.
    lock = runtime.sec?.fetchImpl ? await acquireBuildLock(refreshDir, { databaseUrl, lockName: 'activist_radar:refresh' })
      : await acquireSendingLock(dataDir, databaseUrl);
  } catch (error) {
    releaseId = (await readPointer(releasesDir, databaseUrl).catch(() => null))?.releaseId ?? null;
    return error instanceof BuildLockHeldError
      ? result('skipped', 'The refresh lock is already held.')
      : result('failed', STAGE_ERRORS.lock);
  }

  // Before cleanup, and without recording a status: a refused run changes nothing.
  let work: 'commit' | 'prepare';
  try {
    work = await assertUnreservedWorkAllowed(releasesDir, databaseUrl, { canPrepare: Boolean(databaseUrl && r2Store) });
  } catch (error) {
    await lock.release().catch(() => undefined);
    return result('failed', error instanceof PublicationError ? error.message
      : 'Could not check whether the database accepts a refresh. Check the connection and apply every migration.');
  }

  let outcome: RefreshResult;
  try {
    stage = 'build';
    await cleanAttempt(stageDir, dataDir, databaseUrl);
    stage = 'config';
    const pointer = await readPointer(releasesDir, databaseUrl);
    releaseId = pointer?.releaseId ?? null;
    stage = 'status';
    await checkStatusPath(releasesDir);
    stage = 'config';
    await rejectLegacySample(dataDir, env, pointer);
    if (!env.SEC_USER_AGENT?.trim()) throw new RefreshFailure('Set SEC_USER_AGENT to run refresh.');
    disableLangSmithUnlessEnabled(env);
    const invalidManifest = () => {
      throw new RefreshFailure('The current release manifest or a retained input is missing or changed.');
    };
    const replaceSample = values['replace-sample'] === true || env.ACTIVIST_REPLACE_SAMPLE === 'true';
    const currentManifest = releaseId !== null
      ? await readReleaseManifest(releasesDir, releaseId, { databaseUrl }).catch(invalidManifest)
      : null;
    const activeIsSample = currentManifest?.sourceMode === 'sample_fixtures';
    if (activeIsSample && !replaceSample) {
      throw new RefreshFailure('The current release is a sample. Pass --replace-sample to replace it with EDGAR data.');
    }
    // A sample contributes nothing to the EDGAR release that replaces it, so coverage starts fresh.
    const baseId = activeIsSample ? null : releaseId;
    const previous = baseId ? await readCheckpoint(join(releasesDir, baseId), { databaseUrl }) : null;
    // Retained inputs that were already on this disk, so R2 is not yet known to hold them.
    let unconfirmedInputs: string[] = [];
    if (r2Store && baseId && currentManifest) {
      unconfirmedInputs = (await r2Step('Could not hydrate retained release inputs from R2.',
        () => hydrateManifestInputs(r2Store, dataDir, currentManifest, R2_TRANSFERS))).skipped;
    }
    const activeManifest = baseId
      ? await verifyRetainedManifest(dataDir, releasesDir, baseId, { databaseUrl }).catch(invalidManifest)
      : null;
    if (previous && activeManifest) {
      try {
        checkArchiveCoverage(previous, activeManifest);
      } catch {
        throw new RefreshFailure('The checkpoint archives do not match the active release manifest.');
      }
    }
    if (baseId && !previous && (!values['from-date'] || !values['from-quarter'])) {
      throw new RefreshFailure('The current release has no checkpoint. Set --from-date and --from-quarter to establish coverage.');
    }
    if (previous && ((values['from-date'] && values['from-date'] !== previous.firstDate)
      || (values['from-quarter'] && ![previous.firstQuarter, previous.initialQuarter].includes(values['from-quarter'])))) {
      throw new RefreshFailure('Starting dates must match the current release checkpoint.');
    }
    const startedAt = now();
    const today = isoDay(startedAt);
    const raw13fMode = values['13f-mode'] ?? (env.ACTIVIST_13F_MODE || undefined);
    let includeNonSeed = false;
    try {
      includeNonSeed = resolveIncludeNonSeed(raw13fMode) ?? false;
    } catch {
      throw new RefreshFailure('Invalid --13f-mode or ACTIVIST_13F_MODE. Use seed_only or full_universe.');
    }
    const archiveMode: ArchiveIngestMode = includeNonSeed ? 'full_universe' : 'seed_only';
    const overlapDays = integer(values['lookback-days'], 7, 1, 31);
    const days = dateWindow(previous, today, values['from-date'], integer(values['max-days'], 7, 1, 31), overlapDays);
    const quarters = archiveWindow(previous, today, values['from-quarter'], integer(values['max-quarters'], 2, 1, 4), archiveMode);
    const limit = integer(values.limit, 2_000, 1, 20_000);
    const extract = values.extract === true || env.ACTIVIST_REFRESH_EXTRACT === 'true';
    const retain13fQuarters = integer(values['retain-13f-quarters'], DEFAULT_RETAINED_13F_QUARTERS, 1, 100);
    // Never below the longest lookback: filings still marked as seen must keep their bundles.
    const retainForm4Days = integer(values['retain-form4-days'], DEFAULT_RETAINED_FORM4_DAYS, 31, 36_500);
    const maxCampaigns = integer(values['max-campaigns'], 25, 0, Number.MAX_SAFE_INTEGER);
    const maxInputTokens = integer(values['max-input-tokens'], 500_000, 0, Number.MAX_SAFE_INTEGER);
    const seedConfig = SeedActivistsConfigSchema.parse(JSON.parse(await readFile(values['seed-file'] ?? DEFAULT_SEED_FILE, 'utf8')));
    const seedHash = sha256String(canonicalJson(seedConfig.activists));
    if (previous && previous.seedHash !== seedHash) throw new RefreshFailure('The seed config differs from the current checkpoint. Establish fresh coverage before refresh.');
    const checkpoint: Checkpoint = {
      version: 1, seedHash, activeAiProfile: null, firstDate: days.first, throughDate: days.end,
      seen: structuredClone(previous?.seen ?? {}), firstQuarter: quarters.first,
      ...(previous?.initialQuarter ? { initialQuarter: previous.initialQuarter } : {}),
      throughQuarter: previous?.throughQuarter ?? null,
      archives: structuredClone(previous?.archives ?? {}),
    };
    const withDb = async <T>(run: (conn: SqlExecutor) => Promise<T>): Promise<T> => {
      const db = await openDatabase({ databaseUrl, releasesDir });
      try {
        return await db.withConnection(run);
      } finally {
        await db.close();
      }
    };
    const poison = await withDb(readPoisonFilings);
    await mkdir(stageDir);
    const fetcher = new RefreshFetcher({ userAgent: env.SEC_USER_AGENT, ...runtime.sec,
      // A clock of its own says nothing about requests that really go out.
      now: runtime.sec?.fetchImpl && runtime.sec.now,
      fetchImpl: runtime.sec?.fetchImpl ?? ((input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(180_000) })),
    });

    stage = '13d';
    const seedCiks = new Set(buildSeedActivistMap(seedConfig.activists).keys());
    const indexEntries: MasterIdxEntry[] = [];
    const firstIndex = quarterNumber(new Date(days.start));
    const lastIndex = quarterNumber(new Date(days.end));
    for (let q = firstIndex; q <= lastIndex; q++) {
      const { year, quarter } = quarterParts(q);
      const index = await fetcher.index(year, quarter);
      indexEntries.push(...parseMasterIdx(index, { minDateFiled: days.start, forms: new Set([...SCHEDULE_13D_FORMS, ...FORM4_FORMS]) })
        .filter(({ dateFiled }) => dateFiled <= days.end && quarterNumber(new Date(dateFiled)) === q));
    }
    const skipped = new Set([...poison].filter(([, filing]) => filing.skipped).map(([accession]) => accession));
    const recent = (source: DailySource) => new Set([
      ...Object.values(checkpoint.seen).flatMap((seen) => seen[source]), ...skipped,
    ]);
    const schedule13d = selectDailyRows(indexEntries.filter((e) => SCHEDULE_13D_FORMS.has(e.formType) && seedCiks.has(e.cik)), recent('13d'), limit);
    stage = 'form4';
    const ownership = selectDailyRows(indexEntries.filter((e) => FORM4_FORMS.has(e.formType)), recent('form4'), limit);
    stage = '13d';
    await settleDailyResult(withDb, poison, '13d', schedule13d, await ingest13dFilings({ fetcher, dataDir: stageDir, seedConfig,
      indexUrls: fetcher.select(schedule13d), limit: schedule13d.length, cloudClient: null, liteParse: runtime.liteParse }), now().toISOString());
    stage = 'form4';
    await settleDailyResult(withDb, poison, 'form4', ownership, await ingestForm4Filings({ fetcher, dataDir: stageDir,
      indexUrls: fetcher.select(ownership), limit: ownership.length }), now().toISOString());
    // Repeated for as long as the filing is in the lookback window, so a later run cannot hide the gap.
    const listed = new Set(indexEntries.map(({ accession }) => accession));
    for (const [accession, filing] of poison) {
      if (!filing.skipped || !listed.has(accession)) continue;
      const warning = poisonWarning(accession, filing);
      warnings.push(warning);
      console.warn(`[refresh] ${warning}`);
    }
    for (const [source, rows] of [['13d', schedule13d], ['form4', ownership]] as const) {
      for (const entry of rows) if (!poison.get(entry.accession)?.skipped) (checkpoint.seen[entry.dateFiled] ??= { '13d': [], form4: [] })[source].push(entry.accession);
    }
    for (const day of Object.keys(checkpoint.seen)) if (day < days.retainFrom) delete checkpoint.seen[day];

    stage = '13f';
    const pendingRetries = new Set<string>(previous?.pendingArchiveRetries ?? []);
    const nonEmpty13fBundles = new Set<string>();
    for (const q of quarters.due) {
      const { id } = quarterParts(q);
      try {
        const stagedBundle = await importArchive(fetcher, dataDir, stageDir, seedConfig, seedCiks, checkpoint, q, today, includeNonSeed);
        if (stagedBundle) nonEmpty13fBundles.add(stagedBundle);
        pendingRetries.delete(id);
      } catch (error) {
        if (error instanceof FatalArchiveCleanupError) throw error;
        pendingRetries.add(id);
        let detail = STAGE_ERRORS['13f'];
        if (error instanceof RefreshFailure || error instanceof IncompleteSecResponseError) detail = error.message;
        else if (error instanceof SecHttpError) detail = `SEC returned HTTP ${error.status}.`;
        const warning = `Form 13F archive ${id} skipped: ${detail}`;
        warnings.push(warning);
        console.warn(`[refresh] ${warning}`);
      }
    }
    if (pendingRetries.size > 0) checkpoint.pendingArchiveRetries = [...pendingRetries].sort();
    else delete checkpoint.pendingArchiveRetries;
    pruneCheckpointArchives(checkpoint, archiveCutoff(activeManifest?.inputs.map(({ path }) => path) ?? [], checkpoint, retain13fQuarters));
    checkpoint.throughQuarter = contiguousThroughQuarter(checkpoint.firstQuarter, checkpoint.archives);

    stage = 'extract';
    let activeAiProfile = values['ai-profile'] ?? (env.ACTIVIST_AI_PROFILE || null);
    let newExtractions = false;
    if (extract) {
      const retained = (activeManifest?.inputs ?? []).filter((input) => isCampaign13dInput(input) || input.kind === 'extraction');
      await linkFiles(dataDir, stageDir, retained.map(({ path }) => path));
      if (r2Store) {
        await r2Step('Could not restore saved extractions from R2.', () => hydrateExtractionRetryCache(r2Store, refreshDir));
      }
      await linkFiles(refreshDir, stageDir, await collectFiles(refreshDir, 'cache/extractions'));
      const summary = await extractCampaigns({ dataDir: stageDir, aiProfile: activeAiProfile ?? undefined, maxCampaigns,
        maxInputTokens, env, now, modelInvoker: runtime.modelInvoker });
      const sidecars = summary.results.flatMap((r) => r.sidecarPath ? [relative(stageDir, r.sidecarPath)] : []);
      const publishedExtractions = new Set(activeManifest?.inputs.filter((i) => i.kind === 'extraction').map((i) => i.path));
      const unpublishedSidecars = sidecars.filter((path) => !publishedExtractions.has(path));
      await linkFiles(stageDir, refreshDir, unpublishedSidecars);
      // Saved before the checks below, so a failed attempt on an ephemeral runner keeps its paid results.
      if (r2Store && unpublishedSidecars.length > 0) {
        await r2Step('Could not save validated extractions to R2.', () => uploadExtractionRetryCache(r2Store, refreshDir, unpublishedSidecars));
      }
      if (summary.erroredCampaigns.length > 0) throw new RefreshFailure('Extraction reported campaign errors.');
      if (summary.stoppedReason) throw new RefreshFailure('Extraction reached its budget. Validated results are saved for retry.');
      activeAiProfile = summary.aiProfile;
      newExtractions = unpublishedSidecars.length > 0;
    }
    checkpoint.activeAiProfile = activeAiProfile;

    stage = 'build';
    await freezeParsedExhibits(stageDir);
    const inputs = [...await collectFiles(stageDir, 'raw'), ...await collectFiles(stageDir, 'cache')];
    const inputHashes = await selectRefreshInputs(stageDir, inputs, activeManifest, checkpoint, {
      dataDir, maxRetained13fQuarters: retain13fQuarters, maxRetainedForm4Days: retainForm4Days,
    });
    // Checked after retention, which can drop the only archive that was ingested, and rejects empty seed-only 13F bundles.
    const hasLiveFilingBundle = (path: string) =>
      isCampaign13dInput({ path, kind: 'raw' })
      || isForm4Input({ path, kind: 'raw' })
      || (isForm13fInput({ path, kind: 'raw' }) && nonEmpty13fBundles.has(path));
    if (activeIsSample && ![...inputHashes.keys()].some(hasLiveFilingBundle)) {
      throw new RefreshFailure('No EDGAR filings were ingested, so the sample release was kept.');
    }
    // The build drops extractions for other AI profiles, so those are compared through `newExtractions`.
    const isExtraction = (path: string) => path.startsWith('cache/extractions/');
    const activeHashes = new Map((activeManifest?.inputs ?? []).filter(({ path }) => !isExtraction(path)).map(({ path, sha256 }) => [path, sha256]));
    const selectedHashes = [...inputHashes].filter(([path]) => !isExtraction(path));
    const inputsChanged = selectedHashes.length !== activeHashes.size
      || selectedHashes.some(([path, sha256]) => activeHashes.get(path) !== sha256);
    if (inputsChanged || newExtractions || schedule13d.length > 0 || ownership.length > 0 || canonicalJson(checkpoint) !== canonicalJson(previous)) {
      const nextId = `refresh-${randomUUID()}`;
      const sourceMode = activeManifest && activeManifest.sourceMode !== 'edgar_release' ? 'unknown' : 'edgar_release';
      const options: BuildReleaseOptions = { dataDir, databaseUrl, activeAiProfile, releaseId: nextId, inputHashes, sourceMode, refreshLock: lock,
        onLockAcquired: async () => {
          if ((await readPointer(releasesDir, databaseUrl))?.releaseId !== pointer?.releaseId) {
            throw new RefreshFailure('The current release changed during refresh. Retry the attempt.');
          }
          const promotedPaths = inputs.filter((path) => inputHashes.has(path));
          await promoteAttempt(stageDir, dataDir, nextId, promotedPaths, databaseUrl);
          // Objects first, pointer last: a failed upload aborts the build before its transaction starts.
          // Include all unconfirmed local inputs (even displaced ones) so rollback targets stay hydratable on empty runners.
          if (r2Store) {
            const paths = [...new Set([...promotedPaths, ...unconfirmedInputs])];
            await r2Step('Could not upload release inputs to R2. The current release was kept.',
              () => uploadImmutableInputs(r2Store, dataDir, paths, R2_TRANSFERS));
          }
        },
        onBeforeCommit: async (conn) => {
          await writeCheckpointToDb(conn, nextId, checkpoint);
          // The committed row is authoritative. This copy only helps local inspection.
          try {
            await mkdir(join(releasesDir, nextId), { recursive: true });
            await writeCheckpoint(join(releasesDir, nextId), checkpoint);
          } catch (error) {
            console.warn(`[refresh] writing the local checkpoint copy failed: ${(error as Error).message}`);
          }
          await markPublicationIntent(stageDir, nextId);
        },
      };
      if (work === 'prepare' && r2Store) {
        // Its inputs are uploaded by then. The candidate comes last, so it never names a release that is not all there.
        options.onPrepared = async (manifest) => {
          const store = (step: () => Promise<unknown>) => r2Step('Could not store the prepared release in R2.', step);
          await store(() => uploadReleaseDocuments(r2Store, { manifest, checkpoint }));
          // Inside the fenced transaction: no other refresh can start before the object is written, also if the lock is lost meanwhile.
          const db = await openDatabase({ databaseUrl, releasesDir });
          try {
            await db.withWriteTransaction(async (conn) => {
              await lock.fence(conn);
              await store(() => writeCandidate(r2Store, releaseRef({ manifest, checkpoint })));
            });
          } finally {
            await db.close();
          }
        };
        prepared = (await buildRelease(options)).releaseId;
        console.warn(`[refresh] Release ${prepared} is prepared, not published. To show it to guests, run: pnpm publication publish --release ${prepared}`);
      } else {
        releaseId = (await buildRelease(options)).releaseId;
      }
    }
    await cleanAttempt(stageDir, dataDir, databaseUrl).catch(() => undefined);
    stage = 'complete';
    outcome = result('success', null);
  } catch (error) {
    await cleanAttempt(stageDir, dataDir, databaseUrl).catch(() => undefined);
    await readPointer(releasesDir, databaseUrl).then((current) => {
      releaseId = current?.releaseId ?? null;
    }).catch(() => undefined);
    let summary = STAGE_ERRORS[stage];
    if (error instanceof RefreshFailure || error instanceof IncompleteSecResponseError || error instanceof DatabaseCapacityError
      || error instanceof BuildLockLostError) summary = error.message;
    if (error instanceof SecHttpError) summary = `SEC returned HTTP ${error.status}.`;
    outcome = result('failed', summary);
  }

  try {
    await writeStatus(releasesDir, outcome, { dataDir, databaseUrl });
  } catch {
    stage = 'status';
    outcome = result('failed', STAGE_ERRORS.status);
  } finally {
    await lock.release().catch(() => undefined);
  }
  return outcome;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = process.argv.slice(2);
  if (args.includes('--schedule')) {
    const refreshArgs = args.filter((arg) => arg !== '--schedule');
    try {
      const dataDir = readArguments(refreshArgs)['data-dir'];
      process.exitCode = await runRefreshSchedule(refreshArgs, dataDir);
    } catch {
      process.stderr.write('[refresh schedule] Invalid scheduling arguments.\n');
      process.exitCode = 1;
    }
  } else {
    const result = await runRefresh(args);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exitCode = result.status === 'success' ? 0 : 1;
  }
}
