import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, readFile, rename, rm } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { buildRelease, CURRENT_POINTER_FILE, isCampaign13dInput, isValidReleaseId, readCurrentPointer, releasesDirFor, type BuildReleaseOptions } from '../db/builder.ts';
import { acquireBuildLock, BuildLockHeldError } from '../db/lock.ts';
import { buildSeedActivistMap, FORM4_FORMS, FORM13F_FORMS, FORM13F_POST_2023_CUTOFF, form13fArchiveWindow, parseMasterIdx, SCHEDULE_13D_FORMS, type MasterIdxEntry } from '../sec/edgar-index.ts';
import { SecHttpError, type SecFetcherOptions } from '../sec/fetcher.ts';
import { SeedActivistsConfigSchema, type CurrentReleasePointer, type SeedActivistsConfig } from '../shared/contracts.ts';
import { canonicalJson, sha256Buffer, sha256String } from '../shared/hash.ts';
import { disableLangSmithUnlessEnabled } from './env.ts';
import { extractCampaigns, type ExtractCampaignsOptions } from './extract.ts';
import { DEFAULT_SEED_FILE, ingest13dFilings, ingest13fFilings, ingestForm4Filings, resolveIncludeNonSeed, type Ingest13dOptions } from './ingest.ts';
import { archiveWindow, contiguousThroughQuarter, dateWindow, isoDay, quarterNumber, quarterParts, readCheckpoint, writeCheckpoint, type ArchiveIngestMode, type Checkpoint, type DailySource } from './refresh-state.ts';
import { runRefreshSchedule } from './refresh-schedule.ts';
import { checkStatusPath, cleanAttempt, collectFiles, freezeParsedExhibits, linkFiles, markPublicationIntent, optional, promoteAttempt, writeStatus } from './refresh-files.ts';
import { IncompleteSecResponseError, RefreshFetcher } from './refresh-index.ts';
import { archiveBundlePrefix, checkArchiveCoverage, selectRefreshInputs, verifyRetainedManifest } from './refresh-inputs.ts';

export { REFRESH_STATUS_FILE } from './refresh-files.ts';
type Stage = 'config' | 'lock' | '13d' | 'form4' | '13f' | 'extract' | 'build' | 'status' | 'complete';
export interface RefreshResult {
  status: 'success' | 'failed' | 'skipped';
  stage: Stage;
  completedAt: string;
  releaseId: string | null;
  error: string | null;
  warnings?: string[];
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

function checkDailyResult(result: { ingested: number; failures: unknown[] }, expected: number): void {
  if (result.failures.length > 0 || result.ingested !== expected) {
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
): Promise<void> {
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
    return;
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
  } finally {
    fetcher.archive = undefined;
    await rm(archiveStageDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function runRefresh(args: string[], runtime: RefreshRuntime = {}): Promise<RefreshResult> {
  const env = runtime.env ?? process.env;
  const databaseUrl = env.DIRECT_URL || env.DATABASE_URL || undefined;
  const now = runtime.now ?? (() => new Date());
  const values = (() => { try { return readArguments(args); } catch { return null; } })();
  if (!values) {
    return { status: 'failed', stage: 'config', completedAt: now().toISOString(), releaseId: null, error: 'Invalid refresh command arguments.' };
  }
  const dataDir = resolve(values['data-dir'] || env.ACTIVIST_DATA_DIR || 'data');
  const releasesDir = releasesDirFor(dataDir);
  const refreshDir = join(releasesDir, '.refresh');
  const stageDir = join(refreshDir, 'attempt');
  let releaseId: string | null = null;
  let stage: Stage = 'lock';
  const warnings: string[] = [];
  const result = (status: RefreshResult['status'], error: string | null): RefreshResult => ({
    status,
    stage,
    completedAt: now().toISOString(),
    releaseId,
    error,
    ...(warnings.length > 0 ? { warnings: [...warnings] } : {}),
  });

  let lock;
  try {
    lock = await acquireBuildLock(refreshDir, { databaseUrl, lockName: 'activist_radar:refresh' });
  } catch (error) {
    releaseId = (await readPointer(releasesDir, databaseUrl).catch(() => null))?.releaseId ?? null;
    return error instanceof BuildLockHeldError
      ? result('skipped', 'The refresh lock is already held.')
      : result('failed', STAGE_ERRORS.lock);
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
    const previous = releaseId ? await readCheckpoint(join(releasesDir, releaseId)) : null;
    const activeManifest = releaseId ? await verifyRetainedManifest(dataDir, releasesDir, releaseId).catch(() => {
      throw new RefreshFailure('The current release manifest or a retained input is missing or changed.');
    }) : null;
    if (previous && activeManifest) {
      try {
        checkArchiveCoverage(previous, activeManifest);
      } catch {
        throw new RefreshFailure('The checkpoint archives do not match the active release manifest.');
      }
    }
    if (pointer && !previous && (!values['from-date'] || !values['from-quarter'])) {
      throw new RefreshFailure('The current release has no checkpoint. Set --from-date and --from-quarter to establish coverage.');
    }
    if (previous && ((values['from-date'] && values['from-date'] !== previous.firstDate)
      || (values['from-quarter'] && values['from-quarter'] !== previous.firstQuarter))) {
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
    const maxCampaigns = integer(values['max-campaigns'], 25, 0, Number.MAX_SAFE_INTEGER);
    const maxInputTokens = integer(values['max-input-tokens'], 500_000, 0, Number.MAX_SAFE_INTEGER);
    const seedConfig = SeedActivistsConfigSchema.parse(JSON.parse(await readFile(values['seed-file'] ?? DEFAULT_SEED_FILE, 'utf8')));
    const seedHash = sha256String(canonicalJson(seedConfig.activists));
    if (previous && previous.seedHash !== seedHash) throw new RefreshFailure('The seed config differs from the current checkpoint. Establish fresh coverage before refresh.');
    const checkpoint: Checkpoint = {
      version: 1, seedHash, activeAiProfile: null, firstDate: days.first, throughDate: days.end,
      seen: structuredClone(previous?.seen ?? {}), firstQuarter: quarters.first,
      throughQuarter: previous?.throughQuarter ?? null,
      archives: structuredClone(previous?.archives ?? {}),
    };
    await mkdir(stageDir);
    const fetcher = new RefreshFetcher({ userAgent: env.SEC_USER_AGENT, ...runtime.sec,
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
    const recent = (source: DailySource) => new Set(Object.values(checkpoint.seen).flatMap((seen) => seen[source]));
    const schedule13d = selectDailyRows(indexEntries.filter((e) => SCHEDULE_13D_FORMS.has(e.formType) && seedCiks.has(e.cik)), recent('13d'), limit);
    stage = 'form4';
    const ownership = selectDailyRows(indexEntries.filter((e) => FORM4_FORMS.has(e.formType)), recent('form4'), limit);
    stage = '13d';
    checkDailyResult(await ingest13dFilings({ fetcher, dataDir: stageDir, seedConfig,
      indexUrls: fetcher.select(schedule13d), limit: schedule13d.length, cloudClient: null, liteParse: runtime.liteParse }), schedule13d.length);
    stage = 'form4';
    checkDailyResult(await ingestForm4Filings({ fetcher, dataDir: stageDir,
      indexUrls: fetcher.select(ownership), limit: ownership.length }), ownership.length);
    for (const [source, rows] of [['13d', schedule13d], ['form4', ownership]] as const) {
      for (const entry of rows) (checkpoint.seen[entry.dateFiled] ??= { '13d': [], form4: [] })[source].push(entry.accession);
    }
    for (const day of Object.keys(checkpoint.seen)) if (day < days.retainFrom) delete checkpoint.seen[day];

    stage = '13f';
    const pendingRetries = new Set<string>(previous?.pendingArchiveRetries ?? []);
    for (const q of quarters.due) {
      const { id } = quarterParts(q);
      try {
        await importArchive(fetcher, dataDir, stageDir, seedConfig, seedCiks, checkpoint, q, today, includeNonSeed);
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
    checkpoint.throughQuarter = contiguousThroughQuarter(quarters.first, checkpoint.archives);
    if (pendingRetries.size > 0) checkpoint.pendingArchiveRetries = [...pendingRetries].sort();
    else delete checkpoint.pendingArchiveRetries;

    stage = 'extract';
    let activeAiProfile = values['ai-profile'] ?? (env.ACTIVIST_AI_PROFILE || null);
    let newExtractions = false;
    if (extract) {
      const retained = (activeManifest?.inputs ?? []).filter((input) => isCampaign13dInput(input) || input.kind === 'extraction');
      await linkFiles(dataDir, stageDir, retained.map(({ path }) => path));
      await linkFiles(refreshDir, stageDir, await collectFiles(refreshDir, 'cache/extractions'));
      const summary = await extractCampaigns({ dataDir: stageDir, aiProfile: activeAiProfile ?? undefined, maxCampaigns,
        maxInputTokens, env, now, modelInvoker: runtime.modelInvoker });
      const sidecars = summary.results.flatMap((r) => r.sidecarPath ? [relative(stageDir, r.sidecarPath)] : []);
      await linkFiles(stageDir, refreshDir, sidecars);
      if (summary.erroredCampaigns.length > 0) throw new RefreshFailure('Extraction reported campaign errors.');
      if (summary.stoppedReason) throw new RefreshFailure('Extraction reached its budget. Validated results are saved for retry.');
      activeAiProfile = summary.aiProfile;
      const publishedExtractions = new Set(activeManifest?.inputs.filter((i) => i.kind === 'extraction').map((i) => i.path));
      newExtractions = sidecars.some((path) => !publishedExtractions.has(path));
    }
    checkpoint.activeAiProfile = activeAiProfile;

    stage = 'build';
    await freezeParsedExhibits(stageDir);
    const inputs = [...await collectFiles(stageDir, 'raw'), ...await collectFiles(stageDir, 'cache')];
    const changed = schedule13d.length > 0 || ownership.length > 0 || canonicalJson(checkpoint) !== canonicalJson(previous);
    if (changed || newExtractions) {
      const nextId = `refresh-${randomUUID()}`;
      const inputHashes = await selectRefreshInputs(stageDir, inputs, activeManifest, checkpoint);
      const sourceMode = activeManifest && activeManifest.sourceMode !== 'edgar_release' ? 'unknown' : 'edgar_release';
      const options: BuildReleaseOptions = { dataDir, databaseUrl, activeAiProfile, releaseId: nextId, inputHashes, sourceMode,
        onLockAcquired: async () => {
          if ((await readPointer(releasesDir, databaseUrl))?.releaseId !== pointer?.releaseId) {
            throw new RefreshFailure('The current release changed during refresh. Retry the attempt.');
          }
          await promoteAttempt(stageDir, dataDir, nextId, inputs, databaseUrl);
        },
        onBeforeCommit: async () => {
          await mkdir(join(releasesDir, nextId), { recursive: true });
          await writeCheckpoint(join(releasesDir, nextId), checkpoint);
          await markPublicationIntent(stageDir, nextId);
        },
      };
      releaseId = (await buildRelease(options)).releaseId;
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
    if (error instanceof RefreshFailure || error instanceof IncompleteSecResponseError) summary = error.message;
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
