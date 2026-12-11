import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { buildRelease, CURRENT_POINTER_FILE, isCampaign13dInput, isValidReleaseId, readCurrentPointer, releasesDirFor } from '../db/builder.ts';
import { acquireBuildLock, BuildLockHeldError } from '../db/lock.ts';
import { buildForm13fBulkZipUrl, buildQuarterlyMasterIdxUrl, buildSeedActivistMap, FORM4_FORMS, parseMasterIdx, SCHEDULE_13D_FORMS, type MasterIdxEntry } from '../sec/edgar-index.ts';
import { SecFetcher, SecHttpError, type SecFetcherOptions } from '../sec/fetcher.ts';
import { SeedActivistsConfigSchema, type CurrentReleasePointer, type SeedActivistsConfig } from '../shared/contracts.ts';
import { canonicalJson, sha256Buffer, sha256String } from '../shared/hash.ts';
import { disableLangSmithUnlessEnabled } from './env.ts';
import { extractCampaigns, type ExtractCampaignsOptions } from './extract.ts';
import { DEFAULT_SEED_FILE, ingest13dFilings, ingest13fFilings, ingestForm4Filings } from './ingest.ts';
import { archiveWindow, dateWindow, isoDay, quarterNumber, quarterParts, readCheckpoint, writeCheckpoint, type Checkpoint, type DailySource } from './refresh-state.ts';
import { runRefreshSchedule } from './refresh-schedule.ts';
import { checkStatusPath, cleanAttempt, collectFiles, linkFiles, optional, promoteAttempt, writeStatus } from './refresh-files.ts';

export { REFRESH_STATUS_FILE } from './refresh-files.ts';
type Stage = 'config' | 'lock' | '13d' | 'form4' | '13f' | 'extract' | 'build' | 'status' | 'complete';
export interface RefreshResult {
  status: 'success' | 'failed' | 'skipped';
  stage: Stage;
  completedAt: string;
  releaseId: string | null;
  error: string | null;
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
} as const;

function readArguments(args: string[]) {
  return parseArgs({ args, options: CLI_OPTIONS, allowPositionals: false }).values;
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
}

const INDEX_HEADER = 'CIK|Company Name|Form Type|Date Filed|Filename';
const FILTERED_INDEX = 'refresh:master.idx';

/** The ingest APIs consume an in-memory selection through the same fetcher that handles every SEC request. */
class RefreshFetcher extends SecFetcher {
  private readonly indexCache = new Map<string, string>();
  private selectedIndex = INDEX_HEADER;
  archive: { url: string; data: Buffer } | undefined;

  async index(url: string): Promise<string> {
    const cached = this.indexCache.get(url);
    if (cached !== undefined) return cached;
    const text = await (await super.fetch(url)).text();
    if (!text.split(/\r?\n/).some((line) => line.trim() === INDEX_HEADER) || !/^[-]{5,}\s*$/m.test(text)) {
      throw new RefreshFailure('SEC returned an invalid master index.');
    }
    this.indexCache.set(url, text);
    return text;
  }

  select(rows: MasterIdxEntry[]): string[] {
    this.selectedIndex = [INDEX_HEADER, '-----', ...rows.map((e) =>
      [e.cik, e.companyName, e.formType, e.dateFiled, e.filename].join('|'))].join('\n');
    return [FILTERED_INDEX];
  }

  override async fetch(url: string, init?: RequestInit): Promise<Response> {
    if (url === FILTERED_INDEX) return new Response(this.selectedIndex);
    if (this.indexCache.has(url)) return new Response(this.indexCache.get(url));
    return super.fetch(url, init);
  }

  override async fetchBuffer(url: string, init?: RequestInit): Promise<Buffer> {
    return this.archive?.url === url ? this.archive.data : super.fetchBuffer(url, init);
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

async function readPointer(releasesDir: string): Promise<CurrentReleasePointer | null> {
  const pointer = await readCurrentPointer(releasesDir);
  if (pointer ? !isValidReleaseId(pointer.releaseId) : await optional(lstat(join(releasesDir, CURRENT_POINTER_FILE)))) {
    throw new RefreshFailure('The current release pointer is invalid.');
  }
  return pointer;
}

async function importArchive(fetcher: RefreshFetcher, stageDir: string, seedConfig: SeedActivistsConfig,
  checkpoint: Checkpoint, q: number, today: string, edition: string): Promise<void> {
  const { id, year, quarter } = quarterParts(q);
  const url = buildForm13fBulkZipUrl(year, quarter);
  const data = await fetcher.fetchBuffer(url);
  const sha256 = sha256Buffer(data);
  if (checkpoint.archives[id]?.sha256 !== sha256) {
    const indexUrl = buildQuarterlyMasterIdxUrl(year, quarter);
    await fetcher.index(indexUrl);
    fetcher.archive = { url, data };
    try {
      const result = await ingest13fFilings({ fetcher, dataDir: stageDir, seedConfig, year, quarter, indexUrls: [indexUrl] });
      if (result.failures.length > 0 || result.filingCount === 0) {
        throw new RefreshFailure('Form 13F archive ingest was incomplete. The archive will be retried.');
      }
      // The builder resolves repeated accessions in path order. Later refresh editions must sort last.
      await rename(result.path, join(dirname(result.path), `zz-refresh-${edition}-${basename(result.path)}`));
    } finally {
      fetcher.archive = undefined;
    }
  }
  checkpoint.archives[id] = { sha256, checkedOn: today };
}

async function archiveEdition(dataDir: string, now: Date): Promise<string> {
  let edition = now.getTime();
  for (const path of await collectFiles(dataDir, 'raw/13f')) {
    const existing = /^zz-refresh-(\d{15})-/.exec(basename(path));
    if (existing) edition = Math.max(edition, Number(existing[1]) + 1);
  }
  return String(edition).padStart(15, '0');
}

export async function runRefresh(args: string[], runtime: RefreshRuntime = {}): Promise<RefreshResult> {
  const env = runtime.env ?? process.env;
  const now = runtime.now ?? (() => new Date());
  const values = (() => { try { return readArguments(args); } catch { return null; } })();
  const dataDir = resolve(values?.['data-dir'] || env.ACTIVIST_DATA_DIR || 'data');
  const releasesDir = releasesDirFor(dataDir);
  const refreshDir = join(releasesDir, '.refresh');
  const stageDir = join(refreshDir, 'attempt');
  let releaseId: string | null = null;
  let stage: Stage = 'lock';
  const result = (status: RefreshResult['status'], error: string | null): RefreshResult =>
    ({ status, stage, completedAt: now().toISOString(), releaseId, error });

  let lock;
  try {
    lock = await acquireBuildLock(refreshDir);
  } catch (error) {
    releaseId = (await readPointer(releasesDir).catch(() => null))?.releaseId ?? null;
    return error instanceof BuildLockHeldError
      ? result('skipped', 'The refresh lock is already held.')
      : result('failed', STAGE_ERRORS.lock);
  }

  let outcome: RefreshResult;
  try {
    stage = 'config';
    const pointer = await readPointer(releasesDir);
    releaseId = pointer?.releaseId ?? null;
    stage = 'build';
    await cleanAttempt(stageDir, dataDir, pointer);
    stage = 'status';
    await checkStatusPath(releasesDir);
    stage = 'config';
    if (!values || values['data-dir'] === '') throw new RefreshFailure('Invalid refresh command arguments.');
    await rejectLegacySample(dataDir, env, pointer);
    if (!env.SEC_USER_AGENT?.trim()) throw new RefreshFailure('Set SEC_USER_AGENT to run refresh.');
    disableLangSmithUnlessEnabled(env);
    const previous = releaseId ? await readCheckpoint(join(releasesDir, releaseId)) : null;
    if (pointer && !previous && (!values['from-date'] || !values['from-quarter'])) {
      throw new RefreshFailure('The current release has no checkpoint. Set --from-date and --from-quarter to establish coverage.');
    }
    if (previous && ((values['from-date'] && values['from-date'] !== previous.firstDate)
      || (values['from-quarter'] && values['from-quarter'] !== previous.firstQuarter))) {
      throw new RefreshFailure('Starting dates must match the current release checkpoint.');
    }
    const startedAt = now();
    const today = isoDay(startedAt);
    const overlapDays = integer(values['lookback-days'], 7, 1, 31);
    const days = dateWindow(previous, today, values['from-date'], integer(values['max-days'], 7, 1, 31), overlapDays);
    const quarters = archiveWindow(previous, today, values['from-quarter'], integer(values['max-quarters'], 2, 1, 4));
    const limit = integer(values.limit, 2_000, 1, 20_000);
    const extract = values.extract === true || env.ACTIVIST_REFRESH_EXTRACT === 'true';
    const maxCampaigns = integer(values['max-campaigns'], 25, 0, Number.MAX_SAFE_INTEGER);
    const maxInputTokens = integer(values['max-input-tokens'], 500_000, 0, Number.MAX_SAFE_INTEGER);
    const seedConfig = SeedActivistsConfigSchema.parse(JSON.parse(await readFile(values['seed-file'] ?? DEFAULT_SEED_FILE, 'utf8')));
    const seedHash = sha256String(canonicalJson(seedConfig.activists));
    if (previous && previous.seedHash !== seedHash) throw new RefreshFailure('The seed config differs from the current checkpoint. Establish fresh coverage before refresh.');
    const checkpoint: Checkpoint = {
      version: 1, seedHash, activeAiProfile: null, firstDate: days.first, throughDate: days.end,
      seen: structuredClone(previous?.seen ?? {}), firstQuarter: quarters.first, throughQuarter: quarters.through,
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
      const index = await fetcher.index(buildQuarterlyMasterIdxUrl(year, quarter));
      indexEntries.push(...parseMasterIdx(index, { minDateFiled: days.start, forms: new Set([...SCHEDULE_13D_FORMS, ...FORM4_FORMS]) })
        .filter((entry) => entry.dateFiled <= days.end));
    }
    const recent = (source: DailySource) => new Set(Object.values(checkpoint.seen).flatMap((seen) => seen[source]));
    const schedule13d = selectDailyRows(indexEntries.filter((e) => SCHEDULE_13D_FORMS.has(e.formType) && seedCiks.has(e.cik)), recent('13d'), limit);
    stage = 'form4';
    const ownership = selectDailyRows(indexEntries.filter((e) => FORM4_FORMS.has(e.formType)), recent('form4'), limit);
    stage = '13d';
    checkDailyResult(await ingest13dFilings({ fetcher, dataDir: stageDir, seedConfig,
      indexUrls: fetcher.select(schedule13d), limit: schedule13d.length, cloudClient: null }), schedule13d.length);
    stage = 'form4';
    checkDailyResult(await ingestForm4Filings({ fetcher, dataDir: stageDir,
      indexUrls: fetcher.select(ownership), limit: ownership.length }), ownership.length);
    for (const [source, rows] of [['13d', schedule13d], ['form4', ownership]] as const) {
      for (const entry of rows) (checkpoint.seen[entry.dateFiled] ??= { '13d': [], form4: [] })[source].push(entry.accession);
    }
    for (const day of Object.keys(checkpoint.seen)) if (day < days.retainFrom) delete checkpoint.seen[day];

    stage = '13f';
    if (quarters.due.length > 0) {
      const edition = await archiveEdition(dataDir, startedAt);
      for (const q of quarters.due) await importArchive(fetcher, stageDir, seedConfig, checkpoint, q, today, edition);
    }

    stage = 'extract';
    let activeAiProfile = values['ai-profile'] ?? (env.ACTIVIST_AI_PROFILE || null);
    let newExtractions = false;
    if (extract) {
      const raw = (await collectFiles(dataDir, 'raw')).filter((path) => isCampaign13dInput({ path, kind: 'raw' }));
      await linkFiles(dataDir, stageDir, [...raw, ...await collectFiles(dataDir, 'cache/extractions')]);
      const summary = await extractCampaigns({ dataDir: stageDir, aiProfile: activeAiProfile ?? undefined, maxCampaigns,
        maxInputTokens, env, now, modelInvoker: runtime.modelInvoker });
      if (summary.erroredCampaigns.length > 0) throw new RefreshFailure('Extraction reported campaign errors.');
      if (summary.stoppedReason) throw new RefreshFailure('Extraction exceeded its configured budget. Increase the budget and retry.');
      activeAiProfile = summary.aiProfile;
      newExtractions = summary.results.some((r) => r.sidecarPath !== null && !r.fromCache);
    }
    checkpoint.activeAiProfile = activeAiProfile;

    stage = 'build';
    const inputs = [...await collectFiles(stageDir, 'raw'), ...await collectFiles(stageDir, 'cache')];
    const changed = schedule13d.length > 0 || ownership.length > 0 || canonicalJson(checkpoint) !== canonicalJson(previous);
    if (changed || newExtractions) {
      const nextId = `refresh-${randomUUID()}`;
      const manifest = await buildRelease({ dataDir, activeAiProfile, releaseId: nextId,
        onLockAcquired: async () => {
          if ((await readPointer(releasesDir))?.releaseId !== pointer?.releaseId) {
            throw new RefreshFailure('The current release changed during refresh. Retry the attempt.');
          }
          await promoteAttempt(stageDir, dataDir, nextId, inputs);
        },
        onBeforeCommit: () => writeCheckpoint(join(releasesDir, nextId), checkpoint),
      });
      releaseId = manifest.releaseId;
    }
    await readPointer(releasesDir).then((current) => cleanAttempt(stageDir, dataDir, current)).catch(() => undefined);
    stage = 'complete';
    outcome = result('success', null);
  } catch (error) {
    await readPointer(releasesDir).then(async (current) => {
      releaseId = current?.releaseId ?? null;
      await cleanAttempt(stageDir, dataDir, current);
    }).catch(() => undefined);
    let summary = STAGE_ERRORS[stage];
    if (error instanceof RefreshFailure) summary = error.message;
    if (error instanceof SecHttpError) summary = `SEC returned HTTP ${error.status}.`;
    outcome = result('failed', summary);
  }

  try {
    await writeStatus(releasesDir, outcome);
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
