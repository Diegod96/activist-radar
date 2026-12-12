/**
 * `pnpm build`: deterministic, offline release builder.
 *
 * Under the OS-held build lock it freezes the input inventory (or verifies a prior
 * manifest's inventory byte-for-byte), writes an immutable `releases/<releaseId>/radar.duckdb`
 * plus `manifest.json`, atomically swaps `releases/current.json`, then prunes to the current
 * release + 1 prior. Nothing before the swap touches `current.json` or older releases.
 * No LLM calls happen here: extraction sidecars are read as data.
 */
import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  CampaignExtractionSidecarSchema,
  CurrentReleasePointerSchema,
  Form13fBundleInputSchema,
  Form4FilingInputSchema,
  EvidenceStatusSchema,
  ExhibitBlockSchema,
  FilingExhibitSchema,
  OverviewItemSchema,
  ReleaseManifestSchema,
  ReportingPersonSchema,
  Schedule13dFormTypeSchema,
  type CampaignDetail,
  type CampaignExtraction,
  type CampaignExtractionSidecar,
  type CurrentReleasePointer,
  type ExhibitParseQuality,
  type Form13fBundleInput,
  type Form13fFilingRawInput,
  type Form13fForm4PriceAnchorInput,
  type Form13fManagerSummary,
  type Form13fOverlapEdgeSummary,
  type Form13fSecurityMappingInput,
  type Form13fSplitEventInput,
  type Form4AttributedTrade,
  type Form4ClusterDetail,
  type Form4FilingInput,
  type Form4WithheldReason,
  type ManifestInput,
  type ManifestInputKind,
  type OverviewItem,
  type ReleaseManifest,
  type SnapshotSourceMode,
} from '../shared/contracts.ts';
import { canonicalJson, sha256Buffer, sha256File } from '../shared/hash.ts';
import { reconstructCampaignAndCacheKey, type ReconstructCampaignInput } from '../ingest/13d/state-machine.ts';
import { CLUSTER_WINDOWS, buildForm4Clusters, type Form4ClusterBuild } from '../ingest/form4/clusters.ts';
import { tryParsePinnedAiProfile } from '../shared/ai-profile.ts';
import { managerQuarterKey, run13fPipeline, type Computed13fCohort } from '../ingest/13f/index.ts';
import { parseForm13fBundle } from '../ingest/13f/bundle-codec.ts';
import { parseCompanyTickersJson, type CompanyTickerEntry } from '../ingest/13f/bulk-tsv-parser.ts';
import { acquireBuildLock, acquireInputCommitLock, BuildLockHeldError } from './lock.ts';
import { assertNoSampleInputs, assertNotSampleForm4Filing, filingDateRange, SAMPLE_INPUTS_DIR } from './snapshot-provenance.ts';

export const SCHEMA_VERSION = 'phase4.0';
export const RELEASES_DIR_NAME = 'releases';
export const CURRENT_POINTER_FILE = 'current.json';
export const RELEASE_DB_FILE = 'radar.duckdb';
export const MANIFEST_FILE = 'manifest.json';
const RELEASE_HISTORY_FILE = '.release-history.json';
/** Releases kept on disk after a publish: current + 1 prior. */
export const RETAINED_RELEASE_COUNT = 2;

const RELEASE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const INIT_SQL_URL = new URL('../../sql/00_staging/01_init.sql', import.meta.url);
const CAMPAIGNS_SQL_URL = new URL('../../sql/10_13d/01_campaigns.sql', import.meta.url);
const FORM4_SQL_URL = new URL('../../sql/20_form4/01_clusters.sql', import.meta.url);
const FORM13F_SQL_URL = new URL('../../sql/30_13f/01_overlap.sql', import.meta.url);

/** Input roots scanned under the data directory, in manifest order. */
const INPUT_ROOTS: ReadonlyArray<{ dir: string; kind: ManifestInputKind }> = [
  { dir: 'raw', kind: 'raw' },
  { dir: 'cache/parsed-exhibits', kind: 'parsed_exhibit' },
  { dir: 'cache/extractions', kind: 'extraction' },
  { dir: 'config', kind: 'config' },
];

/**
 * Phase 0 extraction sidecar (`cache/extractions/*.json`). Written by `pnpm extract` for one
 * AI profile; the build applies its fields to the matching overview item as plain data.
 */
export const ExtractionSidecarSchema = z.object({
  itemId: z.string().min(1),
  aiProfile: z.string().min(1),
  status: EvidenceStatusSchema.optional(),
  headline: z.string().optional(),
  withheldReason: z.string().nullable().optional(),
});
export type ExtractionSidecar = z.infer<typeof ExtractionSidecarSchema>;

const IsoDateSchema = z.iso.date();
const IsoDateTimeSchema = z.iso.datetime({ offset: true });

/** One filing of a raw 13D campaign bundle; mirrors `ReconstructFilingInput`. */
export const RawCampaignFilingSchema = z.object({
  accession: z.string().min(1),
  formType: Schedule13dFormTypeSchema,
  amendmentNo: z.number().int().nonnegative(),
  filingDate: IsoDateSchema,
  edgarAcceptanceTime: IsoDateTimeSchema,
  previouslyFiledFlag: z.boolean(),
  item4Text: z.string(),
  item4Blocks: z.array(z.string()),
  reportingPersons: z.array(ReportingPersonSchema),
  exhibits: z.array(FilingExhibitSchema),
  exhibitBlocks: z.array(ExhibitBlockSchema),
  edgarUrl: z.url(),
});

/** One campaign of a raw 13D campaign bundle; mirrors `ReconstructCampaignInput`. */
export const RawCampaignInputSchema = z.object({
  campaignKey: z.string().min(1),
  issuerCik: z.string().regex(/^\d{10}$/),
  ticker: z.string().min(1).nullable(),
  issuerName: z.string().min(1),
  leadReportingGroupKey: z.string().min(1),
  leadActivistName: z.string().min(1),
  has13gSwitch: z.boolean().optional(),
  filings: z.array(RawCampaignFilingSchema).min(1),
});

/** A raw 13D campaign bundle file (`raw/13d/*.json` or `raw/campaigns-13d*.json`) written by `pnpm ingest`. */
export const RawCampaignBundleSchema = z.array(RawCampaignInputSchema);

export interface BuildReleaseOptions {
  dataDir: string;
  releaseId?: string;
  builtAt?: string;
  activeAiProfile?: string | null;
  sourceMode?: SnapshotSourceMode;
  fromManifestPath?: string;
  /** Optional allowlist of data-root-relative paths and their expected SHA-256 for a fresh build. */
  inputHashes?: ReadonlyMap<string, string>;
  onLockAcquired?: () => Promise<void> | void;
  onBeforeCommit?: () => Promise<void> | void;
}

/** A `--from-manifest` input is missing, mutated, or the manifest itself is unreadable. */
export class ManifestVerificationError extends Error {
  override readonly name = 'ManifestVerificationError';
  readonly problems: string[];

  constructor(manifestPath: string, problems: string[]) {
    const shown = problems.slice(0, 5).join('; ');
    const more = problems.length > 5 ? ` (+${problems.length - 5} more)` : '';
    super(`Manifest verification failed for ${manifestPath}: ${shown}${more}`);
    this.problems = problems;
  }
}

export function releasesDirFor(dataDir: string): string {
  return join(dataDir, RELEASES_DIR_NAME);
}

/** Reads `current.json`; null when absent or unreadable. */
export async function readCurrentPointer(releasesDir: string): Promise<CurrentReleasePointer | null> {
  let text: string;
  try {
    text = await readFile(join(releasesDir, CURRENT_POINTER_FILE), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    return CurrentReleasePointerSchema.parse(JSON.parse(text));
  } catch {
    return null;
  }
}

export function isValidReleaseId(releaseId: string): boolean {
  return RELEASE_ID_PATTERN.test(releaseId);
}

export async function buildRelease(options: BuildReleaseOptions): Promise<ReleaseManifest> {
  const { dataDir } = options;
  if (options.releaseId !== undefined && !isValidReleaseId(options.releaseId)) {
    throw new Error(`Invalid releaseId ${JSON.stringify(options.releaseId)}: use letters, digits, '.', '_' or '-'`);
  }
  if (options.fromManifestPath && options.inputHashes) throw new Error('Cannot combine manifest replay and input hashes');
  const releasesDir = releasesDirFor(dataDir);
  const lock = await acquireBuildLock(releasesDir);
  try {
    await options.onLockAcquired?.();
    let sourceMode: SnapshotSourceMode;
    let selection: InputSelection;
    if (options.fromManifestPath) {
      const manifest = await readManifestForReplay(options.fromManifestPath);
      sourceMode = manifest.sourceMode ?? 'unknown';
      const inputDir = sourceMode === 'sample_fixtures' ? join(dataDir, SAMPLE_INPUTS_DIR) : dataDir;
      selection = await verifyManifestSelection(inputDir, options.fromManifestPath, manifest);
    } else {
      sourceMode = options.sourceMode ?? 'unknown';
      const inputDir = sourceMode === 'sample_fixtures' ? join(dataDir, SAMPLE_INPUTS_DIR) : dataDir;
      selection = await scanInputs(inputDir, options.activeAiProfile ?? null, options.inputHashes);
    }
    assertNoSampleInputs(selection.inputs, selection.contents, sourceMode);
    return await publishRelease(releasesDir, options, selection, sourceMode);
  } finally {
    await lock.release();
  }
}

class BootstrapSupersededError extends Error {}

/** Publishes only to an empty target, with separately stored, replayable fixture inputs. */
export async function bootstrapSampleRelease(
  dataDir: string,
  activeAiProfile: string,
  seedInputs: (inputDir: string) => Promise<void>,
): Promise<boolean> {
  const releasesDir = releasesDirFor(dataDir);
  let lock;
  try {
    lock = await acquireBuildLock(releasesDir);
  } catch (error) {
    if (error instanceof BuildLockHeldError) return false;
    throw error;
  }
  try {
    // Also leave malformed pointers alone so startup cannot replace an existing publication.
    if (await pathExists(join(releasesDir, CURRENT_POINTER_FILE))) return false;
    const releaseEntries = await readdir(releasesDir, { withFileTypes: true });
    if (releaseEntries.some((entry) => entry.isDirectory() && isValidReleaseId(entry.name))) return false;
    if ((await discoverInputs(dataDir)).length > 0) return false;

    const sampleDir = join(dataDir, SAMPLE_INPUTS_DIR);
    const stagingDir = await mkdtemp(join(dataDir, '.sample-inputs-'));
    try {
      await seedInputs(stagingDir);
      const selection = await scanInputs(stagingDir, activeAiProfile);
      const sampleInputsInstalled = await pathExists(sampleDir);
      if (sampleInputsInstalled) {
        // A prior interrupted bootstrap may already have installed exactly these inputs.
        const installed = await scanInputs(sampleDir, activeAiProfile);
        if (canonicalJson(installed.inputs) !== canonicalJson(selection.inputs)) {
          throw new Error(`Existing sample inputs in ${sampleDir} differ from the fixture seed. See docs/snapshot-provenance.md.`);
        }
      }
      const releaseId = `sample-${randomBytes(12).toString('hex')}`;
      await publishRelease(releasesDir, { releaseId }, selection, 'sample_fixtures', async (publish) => {
        const commitLock = await acquireInputCommitLock(releasesDir).catch((error: unknown) => {
          if (error instanceof BuildLockHeldError) throw new BootstrapSupersededError();
          throw error;
        });
        try {
          if (await pathExists(join(releasesDir, CURRENT_POINTER_FILE)) || (await discoverInputs(dataDir)).length > 0) {
            throw new BootstrapSupersededError();
          }
          if (!sampleInputsInstalled) await rename(stagingDir, sampleDir);
          await publish();
        } finally {
          await commitLock.release();
        }
      });
      return true;
    } catch (error) {
      if (error instanceof BootstrapSupersededError) return false;
      throw error;
    } finally {
      await rm(stagingDir, { recursive: true, force: true });
    }
  } finally {
    await lock.release();
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function publishRelease(
  releasesDir: string,
  options: Pick<BuildReleaseOptions, 'builtAt' | 'releaseId' | 'onBeforeCommit'>,
  selection: InputSelection,
  sourceMode: SnapshotSourceMode,
  commitPointer: (publish: () => Promise<void>) => Promise<void> = (publish) => publish(),
): Promise<ReleaseManifest> {
  const builtAt = options.builtAt ?? new Date().toISOString();
  const campaigns = deriveCampaigns(selection);
  const form4Filings = mergeForm4Filings(selection, sourceMode);
  const form4 = buildForm4Clusters(form4Filings);
  const companyTickers = mergeCompanyTickers(selection.inputs, selection.contents);
  const form13fInput = mergeForm13fBundles(selection.inputs, selection.contents, form4.trades);
  const form13f = run13fPipeline(form13fInput, { companyTickers }).cohort;
  const items = deriveOverviewItems(selection, campaigns, form4, form13f);
  const filingCoverage = {
    schedule13d: filingDateRange(campaigns.flatMap(({ filings }) => filings)) ?? overviewFilingDateRange(items, '13d'),
    form4: filingDateRange(form4Filings) ?? overviewFilingDateRange(items, 'form4'),
    form13f: filingDateRange(form13fInput.filings) ?? overviewFilingDateRange(items, '13f'),
  };

  const releaseId = options.releaseId ?? defaultReleaseId(builtAt, selection);
  await reserveReleaseId(releasesDir, releaseId);
  const releaseDir = join(releasesDir, releaseId);
  await mkdir(releaseDir); // fails if the release already exists: releases are immutable

  let committed = false;
  let previous: CurrentReleasePointer | null = null;
  let manifest: ReleaseManifest;
  try {
    const stats = await writeReleaseDatabase(join(releaseDir, RELEASE_DB_FILE), {
      releaseId,
      builtAt,
      activeAiProfile: selection.activeAiProfile,
      items,
      campaigns,
      form4,
      form13f,
    });
    manifest = ReleaseManifestSchema.parse({
      releaseId,
      builtAt,
      schemaVersion: SCHEMA_VERSION,
      sourceMode,
      filingCoverage,
      activeAiProfile: selection.activeAiProfile,
      inputs: selection.inputs,
      stats,
    });
    await writeFileAtomic(join(releaseDir, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);

    await options.onBeforeCommit?.();

    previous = await readCurrentPointer(releasesDir);
    const pointer = CurrentReleasePointerSchema.parse({
      releaseId,
      builtAt,
      previousReleaseId: previous?.releaseId ?? null,
    });
    await commitPointer(async () => {
      await writeFileAtomic(join(releasesDir, CURRENT_POINTER_FILE), `${JSON.stringify(pointer, null, 2)}\n`);
      committed = true;
    });
  } finally {
    if (!committed) await rm(releaseDir, { recursive: true, force: true }).catch(() => undefined);
  }

  await pruneReleases(releasesDir, [releaseId, previous?.releaseId]).catch((error: unknown) => {
    console.warn(`[build] pruning old releases failed: ${(error as Error).message}`);
  });
  return manifest;
}

// ---------------------------------------------------------------------------
// Frozen input selection
// ---------------------------------------------------------------------------

interface InputSelection {
  activeAiProfile: string | null;
  inputs: ManifestInput[];
  /** Bytes of the inputs the build parses, keyed by manifest path, hashed from these exact bytes. */
  contents: Map<string, Buffer>;
}

function isOverviewItemsInput(input: Pick<ManifestInput, 'path' | 'kind'>): boolean {
  return (input.kind === 'raw' || input.kind === 'config') && /^overview-items.*\.json$/.test(basename(input.path));
}

/** Raw Schedule 13D campaign bundles parsed (and replay-verified) by the build. */
export function isCampaign13dInput(input: Pick<ManifestInput, 'path' | 'kind'>): boolean {
  return (
    input.kind === 'raw' &&
    input.path.endsWith('.json') &&
    (input.path.startsWith('raw/13d/') || /^campaigns-13d.*\.json$/.test(basename(input.path)))
  );
}

/** Raw Form 4 / 4/A filing bundles (`raw/form4/*.json` or `raw/form4*.json`) parsed (and replay-verified) by the build. */
export function isForm4Input(input: Pick<ManifestInput, 'path' | 'kind'>): boolean {
  return (
    input.kind === 'raw' &&
    input.path.endsWith('.json') &&
    (input.path.startsWith('raw/form4/') || /^form4.*\.json$/.test(basename(input.path)))
  );
}

/** SEC `company_tickers[-<sha256>].json` snapshots parsed (and replay-verified) for 13F resolution. */
export function isCompanyTickersInput(input: Pick<ManifestInput, 'path' | 'kind'>): boolean {
  return (
    input.kind === 'raw' &&
    input.path.endsWith('.json') &&
    /^company_tickers(?:-[0-9a-f]{64})?\.json$/.test(basename(input.path))
  );
}

/**
 * Raw Form 13F bundles (`raw/13f/*.json` excluding `submissions/` & `company_tickers*.json`,
 * or `raw/form13f*.json` / `raw/phase4-13f*.json`) parsed (and replay-verified) by the build.
 */
export function isForm13fInput(input: Pick<ManifestInput, 'path' | 'kind'>): boolean {
  if (input.kind !== 'raw' || !input.path.endsWith('.json')) return false;
  if (input.path.startsWith('raw/13f/submissions/') || isCompanyTickersInput(input)) return false;
  return input.path.startsWith('raw/13f/') || /^(form13f|phase4-13f).*\.json$/.test(basename(input.path));
}

/** Inputs whose bytes the build parses (not just inventories). */
function isParsedInput(input: Pick<ManifestInput, 'path' | 'kind'>): boolean {
  return (
    input.kind === 'extraction' ||
    isOverviewItemsInput(input) ||
    isCampaign13dInput(input) ||
    isForm4Input(input) ||
    isForm13fInput(input) ||
    isCompanyTickersInput(input)
  );
}

function comparePaths(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

async function listFiles(root: string, relPrefix: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const out: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue; // temp files, lock files, OS metadata
    const rel = `${relPrefix}/${entry.name}`;
    if (entry.isDirectory()) out.push(...(await listFiles(join(root, entry.name), rel)));
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

function profileFileToken(profile: string): string {
  return profile.replace(/[^A-Za-z0-9._-]/g, '_');
}

/** True when the sidecar belongs to `profile`: its JSON says so, or (if unparseable) its filename does. */
function sidecarMatchesProfile(path: string, data: Buffer, profile: string): boolean {
  try {
    const parsed: unknown = JSON.parse(data.toString('utf8'));
    if (parsed && typeof parsed === 'object' && typeof (parsed as { aiProfile?: unknown }).aiProfile === 'string') {
      return (parsed as { aiProfile: string }).aiProfile === profile;
    }
  } catch {
    // fall through to the filename check
  }
  const name = basename(path);
  return name.includes(profile) || name.includes(profileFileToken(profile));
}

/** `cache/extractions/<64-hex cacheKey>.json`: a Phase 2 content-addressed campaign extraction sidecar. */
const CAMPAIGN_SIDECAR_PATH_RE = /^cache\/extractions\/([0-9a-f]{64})\.json$/;

export function campaignSidecarPath(cacheKey: string): string {
  return `cache/extractions/${cacheKey}.json`;
}

function isCampaignSidecarPath(path: string): boolean {
  return CAMPAIGN_SIDECAR_PATH_RE.test(path);
}

async function discoverInputs(dataDir: string): Promise<Array<{ path: string; kind: ManifestInputKind }>> {
  const candidates: Array<{ path: string; kind: ManifestInputKind }> = [];
  for (const root of INPUT_ROOTS) {
    for (const path of await listFiles(join(dataDir, ...root.dir.split('/')), root.dir)) {
      candidates.push({ path, kind: root.kind });
    }
  }
  return candidates.sort((a, b) => comparePaths(a.path, b.path));
}

async function scanInputs(dataDir: string, activeAiProfile: string | null, inputHashes?: ReadonlyMap<string, string>): Promise<InputSelection> {
  const discovered = await discoverInputs(dataDir);
  const candidates = inputHashes ? discovered.filter(({ path }) => inputHashes.has(path)) : discovered;
  if (inputHashes && candidates.length !== inputHashes.size) throw new Error('A selected build input is missing');
  const scanned = new Map<string, ManifestInput>();
  const addInput = (candidate: Pick<ManifestInput, 'path' | 'kind'>, sha256: string, bytes: number) => {
    if (inputHashes && inputHashes.get(candidate.path) !== sha256) throw new Error('A selected build input changed');
    scanned.set(candidate.path, { ...candidate, sha256, bytes });
  };
  const contents = new Map<string, Buffer>();
  const extractionCandidates: Array<{ path: string; kind: ManifestInputKind }> = [];
  for (const candidate of candidates) {
    const absPath = join(dataDir, ...candidate.path.split('/'));
    if (candidate.kind === 'extraction') {
      if (activeAiProfile !== null) extractionCandidates.push(candidate);
    } else if (
      isOverviewItemsInput(candidate) ||
      isCampaign13dInput(candidate) ||
      isForm4Input(candidate) ||
      isForm13fInput(candidate) ||
      isCompanyTickersInput(candidate)
    ) {
      const data = await readFile(absPath);
      contents.set(candidate.path, data);
      addInput(candidate, sha256Buffer(data), data.length);
    } else {
      const [sha256, info] = await Promise.all([sha256File(absPath), stat(absPath)]);
      addInput(candidate, sha256, info.size);
    }
  }

  if (activeAiProfile !== null && extractionCandidates.length > 0) {
    // Only the exact content-addressed sidecars of this release's campaigns under the active
    // profile are frozen into the manifest; stale or other-model sidecars never are.
    const rawSelection: InputSelection = { activeAiProfile, inputs: [...scanned.values()], contents };
    const expectedSidecars = new Set(
      mergeCampaignInputs(rawSelection)
        .map((input) => reconstructCampaignAndCacheKey(input, activeAiProfile))
        .filter(({ detail }) => detail.currentActiveEvidence.length > 0)
        .map(({ extractionCacheKey }) => campaignSidecarPath(extractionCacheKey)),
    );
    for (const candidate of extractionCandidates) {
      const isCampaignSidecar = isCampaignSidecarPath(candidate.path);
      if (isCampaignSidecar && !expectedSidecars.has(candidate.path)) continue;
      const data = await readFile(join(dataDir, ...candidate.path.split('/')));
      if (!isCampaignSidecar && !sidecarMatchesProfile(candidate.path, data, activeAiProfile)) continue;
      contents.set(candidate.path, data);
      addInput(candidate, sha256Buffer(data), data.length);
    }
  }

  const inputs = candidates.flatMap((candidate) => scanned.get(candidate.path) ?? []);
  return { activeAiProfile, inputs, contents };
}

function isSafeRelativePath(path: string): boolean {
  if (path.startsWith('/') || path.includes('\\') || /^[A-Za-z]:/.test(path)) return false;
  return path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

async function readManifestForReplay(manifestPath: string): Promise<ReleaseManifest> {
  try {
    return ReleaseManifestSchema.parse(JSON.parse(await readFile(manifestPath, 'utf8')));
  } catch (error) {
    throw new ManifestVerificationError(manifestPath, [`cannot read manifest: ${(error as Error).message}`]);
  }
}

/** Verifies every manifest input (existence, size, SHA-256) before any SQL runs. */
async function verifyManifestSelection(dataDir: string, manifestPath: string, manifest: ReleaseManifest): Promise<InputSelection> {
  const problems: string[] = [];
  for (const input of manifest.inputs) {
    if (!isSafeRelativePath(input.path)) {
      problems.push(`${input.path}: unsafe path`);
      continue;
    }
    const absPath = join(dataDir, ...input.path.split('/'));
    let size: number;
    try {
      const info = await stat(absPath);
      if (!info.isFile()) {
        problems.push(`${input.path}: not a regular file`);
        continue;
      }
      size = info.size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        problems.push(`${input.path}: missing`);
        continue;
      }
      throw error;
    }
    if (size !== input.bytes) {
      problems.push(`${input.path}: size ${size} != manifest ${input.bytes}`);
      continue;
    }
    const sha256 = await sha256File(absPath);
    if (sha256 !== input.sha256) problems.push(`${input.path}: sha256 ${sha256} != manifest ${input.sha256}`);
  }
  if (problems.length > 0) throw new ManifestVerificationError(manifestPath, problems);

  const contents = new Map<string, Buffer>();
  for (const input of manifest.inputs) {
    if (!isParsedInput(input)) continue;
    const data = await readFile(join(dataDir, ...input.path.split('/')));
    if (sha256Buffer(data) !== input.sha256) {
      throw new ManifestVerificationError(manifestPath, [`${input.path}: changed during verification`]);
    }
    contents.set(input.path, data);
  }
  return { activeAiProfile: manifest.activeAiProfile, inputs: manifest.inputs.map((input) => ({ ...input })), contents };
}

function defaultReleaseId(builtAt: string, selection: InputSelection): string {
  const stamp = builtAt.replace(/[-:]/g, '').replace(/\.\d+/, '').replace(/[^A-Za-z0-9]/g, '');
  const digest = sha256Buffer(
    Buffer.from(canonicalJson({ activeAiProfile: selection.activeAiProfile, inputs: selection.inputs }), 'utf8'),
  );
  return `${stamp}-${digest.slice(0, 8)}`;
}

// ---------------------------------------------------------------------------
// Deterministic overview derivation (no LLM calls)
// ---------------------------------------------------------------------------

function parseJsonInput<T>(path: string, data: Buffer, schema: z.ZodType<T>): T {
  let raw: unknown;
  try {
    raw = JSON.parse(data.toString('utf8'));
  } catch (error) {
    throw new Error(`Invalid JSON in build input ${path}: ${(error as Error).message}`);
  }
  const result = schema.safeParse(raw);
  if (!result.success) throw new Error(`Build input ${path} failed validation: ${result.error.message}`);
  return result.data;
}

function compareItems(a: OverviewItem, b: OverviewItem): number {
  if (a.filedAt !== b.filedAt) return a.filedAt > b.filedAt ? -1 : 1;
  return comparePaths(a.id, b.id);
}

function overviewFilingDateRange(items: OverviewItem[], pillar: OverviewItem['pillar']) {
  return filingDateRange(items.flatMap((item) => {
    if (item.pillar !== pillar) return [];
    if (IsoDateSchema.safeParse(item.filedAt).success) return [{ filingDate: item.filedAt }];
    if (IsoDateTimeSchema.safeParse(item.filedAt).success) return [{ filingDate: item.filedAt.slice(0, 10) }];
    return [];
  }));
}

/** Exhibit qualities that keep a campaign's overview row withheld (nothing citable from them). */
const BLOCKING_EXHIBIT_QUALITIES: ReadonlySet<ExhibitParseQuality> = new Set<ExhibitParseQuality>([
  'unresolved_scanned_page',
  'unresolved_image_only_exhibit',
  'withheld_exhibit_too_large',
  'withheld_exhibit_too_many_pages',
  'withheld_exhibit_parse_failed',
  'rejected_cloud_4xx',
]);

function compareCampaigns(a: CampaignDetail, b: CampaignDetail): number {
  const ta = Date.parse(a.campaign.latestAcceptanceTime);
  const tb = Date.parse(b.campaign.latestAcceptanceTime);
  if (ta !== tb) return tb - ta;
  return comparePaths(a.campaign.campaignKey, b.campaign.campaignKey);
}

function compareFilingHealth(
  existing: ReconstructCampaignInput['filings'][number],
  candidate: ReconstructCampaignInput['filings'][number],
): number {
  const degradedCount = (f: ReconstructCampaignInput['filings'][number]) =>
    f.exhibits.filter((e) => e.parseState === 'degraded_cloud_failed').length;
  const cleanCount = (f: ReconstructCampaignInput['filings'][number]) =>
    f.exhibits.filter((e) => e.parseState === 'clean').length;
  // Prefer fewer degraded exhibits, then more clean exhibits, then more extracted exhibit blocks.
  return (
    degradedCount(existing) - degradedCount(candidate) ||
    cleanCount(candidate) - cleanCount(existing) ||
    candidate.exhibitBlocks.length - existing.exhibitBlocks.length
  );
}

/**
 * Unions every raw 13D campaign bundle into one input per campaign. Several bundles may carry
 * the same campaign (one per ingest run): their filings are unioned by accession. For a
 * repeated accession, cleaner exhibit parses beat degraded ones regardless of content-addressed
 * filename order, with later path order breaking ties; non-null descriptive fields (like
 * `ticker`) are never wiped by `null`.
 */
function mergeCampaignInputs(selection: InputSelection): ReconstructCampaignInput[] {
  const byKey = new Map<string, { campaign: ReconstructCampaignInput; filings: Map<string, ReconstructCampaignInput['filings'][number]> }>();
  for (const input of selection.inputs) {
    if (!isCampaign13dInput(input)) continue;
    const data = selection.contents.get(input.path);
    if (!data) throw new Error(`Build input ${input.path} was not loaded`);
    for (const campaign of parseJsonInput(input.path, data, RawCampaignBundleSchema)) {
      const entry = byKey.get(campaign.campaignKey);
      const filings = entry?.filings ?? new Map();
      for (const filing of campaign.filings) {
        const prev = filings.get(filing.accession);
        if (!prev || compareFilingHealth(prev, filing) >= 0) filings.set(filing.accession, filing);
      }
      const has13gSwitch = (entry?.campaign.has13gSwitch ?? false) || (campaign.has13gSwitch ?? false);
      const ticker = campaign.ticker ?? entry?.campaign.ticker ?? null;
      byKey.set(campaign.campaignKey, { campaign: { ...campaign, ticker, has13gSwitch }, filings });
    }
  }
  return [...byKey.values()].map(({ campaign, filings }) => ({ ...campaign, filings: [...filings.values()] }));
}

/**
 * Unions every raw Form 4 bundle into one filing per accession, in path order. A daily XML copy
 * (exact acceptance time) beats a bulk TSV copy of the same accession; otherwise the later bundle
 * wins. A non-null `ticker` is never wiped by `null`.
 */
function mergeForm4Filings(selection: InputSelection, sourceMode: SnapshotSourceMode): Form4FilingInput[] {
  const byAccession = new Map<string, Form4FilingInput>();
  for (const input of selection.inputs) {
    if (!isForm4Input(input)) continue;
    const data = selection.contents.get(input.path);
    if (!data) throw new Error(`Build input ${input.path} was not loaded`);
    for (const filing of parseJsonInput(input.path, data, z.array(Form4FilingInputSchema))) {
      if (sourceMode !== 'sample_fixtures') assertNotSampleForm4Filing(input.path, filing.accession);
      const prev = byAccession.get(filing.accession);
      if (prev && prev.sourceKind === 'daily_xml' && filing.sourceKind === 'bulk_tsv') {
        if (prev.ticker === null && filing.ticker !== null) byAccession.set(filing.accession, { ...prev, ticker: filing.ticker });
        continue;
      }
      byAccession.set(filing.accession, { ...filing, ticker: filing.ticker ?? prev?.ticker ?? null });
    }
  }
  return [...byAccession.values()].sort((a, b) => comparePaths(a.accession, b.accession));
}

/** Stable identity of a price anchor (bundle copies of the same anchor collapse to one). */
function anchorKey(anchor: Form13fForm4PriceAnchorInput): string {
  return canonicalJson({
    securityId: anchor.securityId,
    issuerCik: anchor.issuerCik ?? null,
    transDate: anchor.transDate,
    transCode: anchor.transCode,
    pricePerShare: anchor.pricePerShare,
  });
}

/** Merges any SEC `company_tickers*.json` snapshots in path order for 13F security resolution. */
function mergeCompanyTickers(
  inputs: ReadonlyArray<ManifestInput>,
  contents: ReadonlyMap<string, Buffer>,
): CompanyTickerEntry[] {
  const byKey = new Map<string, CompanyTickerEntry>();
  for (const input of inputs) {
    if (!isCompanyTickersInput(input)) continue;
    const data = contents.get(input.path);
    if (!data) throw new Error(`Build input ${input.path} was not loaded`);
    let parsed: unknown;
    try {
      parsed = JSON.parse(data.toString('utf8'));
    } catch (error) {
      throw new Error(`Invalid JSON in ${input.path}: ${(error as Error).message}`);
    }
    for (const entry of parseCompanyTickersJson(parsed)) {
      byKey.set(`${entry.cik}|${entry.ticker}`, entry);
    }
  }
  return [...byKey.keys()].sort(comparePaths).map((k) => byKey.get(k)!);
}

/**
 * Unions every raw 13F bundle (path order) into one deterministic `Form13fBundleInput`:
 * filings by `accessionNumber` (later bundle wins), security mappings by
 * `(cusip|cusipHash, securityId, source, effectiveDate)`, split events by
 * `(securityId, fromQuarter, toQuarter)` and price anchors preserving distinct same-day/same-price
 * observations within a bundle while deduplicating identical bundle copies. Open-market `P`/`S`
 * trades from this release's Form 4 filings (not superseded, positive price) are added as
 * extra anchors when their issuer maps to exactly one common-stock `securityId`.
 */
export function mergeForm13fBundles(
  inputs: ReadonlyArray<ManifestInput>,
  contents: ReadonlyMap<string, Buffer>,
  form4AttributedTrades: ReadonlyArray<Form4AttributedTrade> = [],
): Form13fBundleInput {
  const filings = new Map<string, Form13fFilingRawInput>();
  const mappings = new Map<string, Form13fSecurityMappingInput>();
  const splits = new Map<string, Form13fSplitEventInput>();
  const anchors = new Map<string, Form13fForm4PriceAnchorInput>();
  for (const input of inputs) {
    if (!isForm13fInput(input)) continue;
    const data = contents.get(input.path);
    if (!data) throw new Error(`Build input ${input.path} was not loaded`);
    const bundle = parseForm13fBundle(input.path, data);
    for (const filing of bundle.filings) filings.set(filing.accessionNumber, filing);
    for (const m of bundle.securityMappings ?? []) {
      mappings.set(canonicalJson([m.cusip ?? null, m.cusipHash ?? null, m.securityId, m.source, m.effectiveDate]), m);
    }
    for (const e of bundle.splitEvents ?? []) splits.set(`${e.securityId}|${e.fromQuarter}|${e.toQuarter}`, e);
    const seenInBundle = new Map<string, number>();
    for (const a of bundle.form4PriceAnchors ?? []) {
      const base = anchorKey(a);
      const count = seenInBundle.get(base) ?? 0;
      seenInBundle.set(base, count + 1);
      anchors.set(`${base}#${count}`, a);
    }
  }

  if (filings.size > 0 && form4AttributedTrades.length > 0) {
    const commonByIssuer = new Map<string, Set<string>>();
    for (const m of mappings.values()) {
      if (!m.issuerCik || m.securityType !== 'common_stock') continue;
      const set = commonByIssuer.get(m.issuerCik) ?? new Set<string>();
      set.add(m.securityId);
      commonByIssuer.set(m.issuerCik, set);
    }
    const harvested = [...form4AttributedTrades].sort((a, b) => comparePaths(a.tradeId, b.tradeId));
    for (const t of harvested) {
      if ((t.transCode !== 'P' && t.transCode !== 'S') || t.supersededByAccession !== null) continue;
      if (t.pricePerShare === null || !(t.pricePerShare > 0)) continue;
      const ids = commonByIssuer.get(t.issuerCik);
      if (!ids || ids.size !== 1) continue;
      const anchor: Form13fForm4PriceAnchorInput = {
        securityId: [...ids][0]!,
        issuerCik: t.issuerCik,
        transDate: t.transDate,
        transCode: t.transCode,
        pricePerShare: t.pricePerShare,
      };
      const key = anchorKey(anchor);
      // A bundle anchor with identical content already represents this trade.
      if (!anchors.has(`${key}#0`)) anchors.set(`form4:${t.tradeId}`, anchor);
    }
  }

  const sortedValues = <T>(map: Map<string, T>) => [...map.keys()].sort(comparePaths).map((key) => map.get(key)!);
  return Form13fBundleInputSchema.parse({
    schemaVersion: '1',
    filings: sortedValues(filings),
    securityMappings: sortedValues(mappings),
    splitEvents: sortedValues(splits),
    form4PriceAnchors: sortedValues(anchors),
  });
}

/**
 * Replays every campaign through the deterministic amendment state machine (no LLM, no
 * network) and joins the active profile's extraction sidecar, if the selection holds one, by
 * the same cache key `pnpm extract` writes it under.
 */
function deriveCampaigns(selection: InputSelection): CampaignDetail[] {
  return mergeCampaignInputs(selection)
    .map((input) => {
      const { detail, extractionCacheKey } = reconstructCampaignAndCacheKey(input, selection.activeAiProfile);
      const extraction = resolveCampaignExtraction(selection, detail, extractionCacheKey);
      return {
        ...detail,
        campaign: { ...detail.campaign, extractionStatus: extraction.status, catalystCount: extraction.catalysts.length },
        extraction,
      };
    })
    .sort(compareCampaigns);
}

const WITHHELD_EXTRACTION_REASONS: Readonly<Record<CampaignExtractionSidecar['status'], string | null>> = {
  citations_valid: null,
  withheld_input_too_large:
    'Filing evidence exceeds the extraction length limit; review the source paragraphs directly.',
  withheld_extraction_failed:
    'Automated catalyst summary withheld because its citations could not be verified against the filing; review the source paragraphs directly.',
};

function stripProviderPrefix(configuredPinnedModelId: string): string {
  const colon = configuredPinnedModelId.indexOf(':');
  return colon === -1 ? configuredPinnedModelId : configuredPinnedModelId.slice(colon + 1);
}

/** Maps the active profile's sidecar (or its absence) onto `CampaignDetail.extraction`. */
function resolveCampaignExtraction(
  selection: InputSelection,
  detail: CampaignDetail,
  expectedCacheKey: string,
): CampaignExtraction {
  const profile = selection.activeAiProfile;
  const pinned = tryParsePinnedAiProfile(profile);
  const noSidecar = (status: 'pending_extraction' | 'skipped_empty_scope'): CampaignExtraction => ({
    status,
    cacheKey: profile === null ? null : expectedCacheKey,
    aiProfile: profile,
    provider: pinned?.provider ?? null,
    modelId: pinned?.modelId ?? null,
    extractedAt: null,
    catalysts: [],
    withheldReason: null,
  });
  if (profile === null) return noSidecar('pending_extraction');
  if (detail.currentActiveEvidence.length === 0) return noSidecar('skipped_empty_scope');

  const path = campaignSidecarPath(expectedCacheKey);
  const data = selection.contents.get(path);
  if (!data) return noSidecar('pending_extraction');

  const campaignKey = detail.campaign.campaignKey;
  const sidecar = parseJsonInput(path, data, CampaignExtractionSidecarSchema);
  if (sidecar.cacheKey !== expectedCacheKey) {
    throw new Error(`Extraction sidecar ${path} declares cacheKey ${sidecar.cacheKey}, expected ${expectedCacheKey}`);
  }
  if (sidecar.campaignKey !== campaignKey) {
    throw new Error(`Extraction sidecar ${path} is for campaign ${sidecar.campaignKey}, expected ${campaignKey}`);
  }
  if (sidecar.status === 'citations_valid') {
    const allowed = new Set(detail.currentActiveEvidence.map((p) => p.id));
    for (const [index, catalyst] of sidecar.catalysts.entries()) {
      const unknown = catalyst.paragraphIds.filter((id) => !allowed.has(id));
      if (unknown.length > 0) {
        throw new Error(
          `Extraction sidecar ${path} (campaign ${campaignKey}) catalyst ${index} cites paragraph(s) outside current evidence: ${unknown.join(', ')}`,
        );
      }
    }
  }
  return {
    status: sidecar.status,
    cacheKey: sidecar.cacheKey,
    aiProfile: sidecar.aiProfile,
    provider: sidecar.provider,
    modelId: stripProviderPrefix(sidecar.configuredPinnedModelId),
    extractedAt: sidecar.extractedAt,
    catalysts: sidecar.status === 'citations_valid' ? sidecar.catalysts : [],
    withheldReason: WITHHELD_EXTRACTION_REASONS[sidecar.status],
  };
}

/** The overview row a built 13D campaign contributes to `/`. */
export function campaignOverviewItem(detail: CampaignDetail): OverviewItem {
  const c = detail.campaign;
  const form = c.latestAmendmentNo > 0 ? `Schedule 13D/A Amendment No. ${c.latestAmendmentNo}` : 'an initial Schedule 13D';
  const blockedExhibits = detail.filings
    .flatMap((f) => f.exhibits)
    .filter((e) => BLOCKING_EXHIBIT_QUALITIES.has(e.parseQuality)).length;
  const reasons: string[] = [];
  if (c.uncertaintyState !== 'certain') {
    reasons.push(
      c.preXmlLegacyBase
        ? 'No XML-era initial Schedule 13D or full restatement establishes the base Item 4, so only incremental amendment text is shown.'
        : 'An amendment replaced Item 4 text without a resolvable target paragraph, so the current Item 4 state is uncertain and only verified incremental text is shown.',
    );
  }
  if (blockedExhibits > 0) {
    reasons.push(
      `${blockedExhibits} exhibit${blockedExhibits === 1 ? '' : 's'} could not be fully read (scanned, image-only, oversized or failed to parse); open ${blockedExhibits === 1 ? 'it' : 'them'} on EDGAR.`,
    );
  }
  return OverviewItemSchema.parse({
    id: `campaign-${c.campaignKey}`,
    issuerCik: c.issuerCik,
    ticker: c.ticker,
    issuerName: c.issuerName,
    pillar: '13d',
    headline: `${c.leadActivistName} filed ${form} on ${c.issuerName}`,
    filedAt: c.latestFilingDate,
    status: reasons.length === 0 ? 'verified' : 'withheld',
    withheldReason: reasons.length === 0 ? null : reasons.join(' '),
    edgarUrl: c.latestEdgarUrl,
  });
}

/** True when a legacy extraction input is an overview-item sidecar (has `itemId`). Invalid JSON is left to the schema parse. */
function hasItemId(data: Buffer): boolean {
  let raw: unknown;
  try {
    raw = JSON.parse(data.toString('utf8'));
  } catch {
    return true;
  }
  return raw !== null && typeof raw === 'object' && 'itemId' in raw;
}

const FORM4_WITHHELD_REASON_TEXT: Readonly<Record<Form4WithheldReason, string>> = {
  unattributed_joint_filing:
    'A joint Form 4 filing reports a purchase that its ownership columns and footnotes do not tie to a single officer, so it is not counted.',
  withheld_ambiguous_amendment:
    'A Form 4/A amendment line has no explicit add or correct wording tying it to the original filing, so it is not merged.',
};

/** The overview row a built 14d Form 4 cluster contributes to `/`. */
export function form4ClusterOverviewItem(detail: Form4ClusterDetail): OverviewItem {
  const c = detail.cluster;
  const verified = c.status === 'verified';
  const officers = `${c.distinctOfficerCount} officer${c.distinctOfficerCount === 1 ? '' : 's'}`;
  const usd = `$${Math.round(c.totalUsd).toLocaleString('en-US')}`;
  const reasons = c.withheldReasons.map((reason) => FORM4_WITHHELD_REASON_TEXT[reason]);
  return OverviewItemSchema.parse({
    id: `cluster-${c.clusterId}`,
    issuerCik: c.issuerCik,
    ticker: c.ticker,
    issuerName: c.issuerName,
    pillar: 'form4',
    headline: verified
      ? `Reported officer purchases (no plan indicated): ${officers} (${usd}) at ${c.issuerName}`
      : `Officer purchase cluster withheld for review at ${c.issuerName}: ${c.withheldTradeCount} trade${c.withheldTradeCount === 1 ? '' : 's'} could not be verified`,
    filedAt: c.latestFilingDate,
    status: verified ? 'verified' : 'withheld',
    withheldReason: verified ? null : `${reasons.join(' ')} Review the filing on EDGAR.`,
    edgarUrl: c.latestEdgarUrl,
  });
}

function shortManagerName(name: string): string {
  return name.replace(/,?\s+(L\.?P\.?|LLC|Inc\.?|Ltd\.?|Management|Investment|Capital|Value|Co\.?)\b.*$/i, '').trim() || name;
}

function pct1(x: number): string {
  return `${(Math.round(x * 10) / 10).toFixed(1)}%`;
}

/**
 * The 13F rows a release contributes to `/`: one per verified overlap edge and one per withheld
 * manager in the latest quarter. An edge row is filed under its largest shared holding's issuer.
 */
export function form13fOverviewItems(cohort: Computed13fCohort): OverviewItem[] {
  const quarters = [...new Set(cohort.managers.map((m) => m.quarterLabel))].sort(comparePaths);
  const latest = quarters[quarters.length - 1];
  if (latest === undefined) return [];
  const managersByCik = new Map<string, Form13fManagerSummary>(
    cohort.managers.filter((m) => m.quarterLabel === latest).map((m) => [m.managerCik, m]),
  );
  const filedDate = (...ciks: string[]) =>
    ciks
      .map((cik) => managersByCik.get(cik)?.latestAcceptanceTime.slice(0, 10) ?? '')
      .sort(comparePaths)
      .at(-1)!;

  const items: OverviewItem[] = [];
  for (const edge of cohort.edgesAll.filter((e: Form13fOverlapEdgeSummary) => e.quarterLabel === latest)) {
    const top = edge.sharedHoldings[0]!;
    items.push(
      OverviewItemSchema.parse({
        id: `13f:edge:${edge.edgeId}`,
        issuerCik: top.issuerCik ?? edge.managerACik,
        ticker: top.ticker,
        issuerName: top.issuerName,
        pillar: '13f',
        headline: `${shortManagerName(edge.managerAName)} and ${shortManagerName(edge.managerBName)} overlap ${pct1(edge.overlapPct)} across ${edge.sharedHoldingCount} shared holding${edge.sharedHoldingCount === 1 ? '' : 's'} (${latest} 13F)`,
        filedAt: filedDate(edge.managerACik, edge.managerBCik),
        status: 'verified',
        withheldReason: null,
        edgarUrl: edge.managerASourceUrl,
      }),
    );
  }
  for (const m of managersByCik.values()) {
    if (m.status === 'verified') continue;
    items.push(
      OverviewItemSchema.parse({
        id: `13f:manager:${m.managerCik}:${m.quarterLabel}`,
        issuerCik: m.managerCik,
        ticker: null,
        issuerName: m.managerName,
        pillar: '13f',
        headline: `${m.managerName} ${m.quarterLabel} 13F portfolio withheld from overlap`,
        filedAt: filedDate(m.managerCik),
        status: 'withheld',
        withheldReason: m.withheldReason,
        edgarUrl: m.latestSourceUrl,
      }),
    );
  }
  return items;
}

function deriveOverviewItems(
  selection: InputSelection,
  campaigns: ReadonlyArray<CampaignDetail>,
  form4: Form4ClusterBuild,
  form13f: Computed13fCohort,
): OverviewItem[] {
  const byId = new Map<string, OverviewItem>();
  // Inputs are path-sorted, so a later file deterministically overrides an earlier one.
  for (const input of selection.inputs) {
    if (!isOverviewItemsInput(input)) continue;
    const data = selection.contents.get(input.path);
    if (!data) throw new Error(`Build input ${input.path} was not loaded`);
    for (const item of parseJsonInput(input.path, data, z.array(OverviewItemSchema))) byId.set(item.id, item);
  }
  // Built campaigns surface on the Overview unless an overview-items file already curates that id.
  for (const detail of campaigns) {
    const item = campaignOverviewItem(detail);
    if (!byId.has(item.id)) byId.set(item.id, item);
  }
  // The default 14d Form 4 clusters surface the same way.
  for (const detail of form4.clustersByWindow['14d']) {
    const item = form4ClusterOverviewItem(detail);
    if (!byId.has(item.id)) byId.set(item.id, item);
  }
  // Latest-quarter 13F overlap edges and withheld managers surface the same way.
  for (const item of form13fOverviewItems(form13f)) {
    if (!byId.has(item.id)) byId.set(item.id, item);
  }
  for (const input of selection.inputs) {
    // Phase 2 campaign sidecars are joined in deriveCampaigns; only Phase 0 item sidecars apply here.
    if (input.kind !== 'extraction' || isCampaignSidecarPath(input.path)) continue;
    const data = selection.contents.get(input.path);
    if (!data) throw new Error(`Build input ${input.path} was not loaded`);
    if (!hasItemId(data)) continue;
    const sidecar = parseJsonInput(input.path, data, ExtractionSidecarSchema);
    const item = byId.get(sidecar.itemId);
    if (!item) continue;
    const merged = OverviewItemSchema.safeParse({
      ...item,
      ...(sidecar.status !== undefined && { status: sidecar.status }),
      ...(sidecar.headline !== undefined && { headline: sidecar.headline }),
      ...(sidecar.withheldReason !== undefined && { withheldReason: sidecar.withheldReason }),
    });
    if (!merged.success) throw new Error(`Extraction sidecar ${input.path} produced an invalid item: ${merged.error.message}`);
    byId.set(item.id, merged.data);
  }
  return [...byId.values()].sort(compareItems);
}

// ---------------------------------------------------------------------------
// DuckDB release file
// ---------------------------------------------------------------------------

interface ReleaseDbContent {
  releaseId: string;
  builtAt: string;
  activeAiProfile: string | null;
  items: OverviewItem[];
  campaigns: CampaignDetail[];
  form4: Form4ClusterBuild;
  form13f: Computed13fCohort;
}

async function insertRow(conn: DuckDBConnection, table: string, values: Array<string | number | boolean | null>): Promise<void> {
  await conn.run(`INSERT INTO ${table} VALUES (${values.map(() => '?').join(', ')})`, values);
}

async function insertCampaign(conn: DuckDBConnection, detail: CampaignDetail): Promise<void> {
  const c = detail.campaign;
  const key = c.campaignKey;
  await insertRow(conn, 'campaigns_13d', [
    key,
    c.issuerCik,
    c.ticker,
    c.issuerName,
    c.leadReportingGroupKey,
    c.leadActivistName,
    c.latestFormType,
    c.latestAmendmentNo,
    c.latestFilingDate,
    c.latestAcceptanceTime,
    c.filingCount,
    c.exhibitCount,
    c.has13gSwitch,
    c.preXmlLegacyBase,
    c.uncertaintyState,
    c.extractionScope,
    JSON.stringify(c.exhibitWarnings),
    detail.resolvedExhibitsDigest,
    c.latestEdgarUrl,
    c.extractionStatus,
    c.catalystCount,
  ]);
  const x = detail.extraction;
  await insertRow(conn, 'campaign_extractions_13d', [
    key,
    x.status,
    x.cacheKey,
    x.aiProfile,
    x.provider,
    x.modelId,
    x.extractedAt,
    JSON.stringify(x.catalysts),
    x.withheldReason,
  ]);
  for (const [filingOrder, f] of detail.filings.entries()) {
    await insertRow(conn, 'campaign_filings_13d', [
      key,
      f.accession,
      filingOrder,
      f.formType,
      f.amendmentNo,
      f.filingDate,
      f.edgarAcceptanceTime,
      f.previouslyFiledFlag,
      f.item4Text,
      f.classificationBranch,
      f.classificationReason,
      f.resolvedTargetParagraphId,
      f.uncertaintyStateAfter,
      f.extractionScopeAfter,
      f.edgarUrl,
    ]);
    for (const [rowIndex, p] of f.reportingPersons.entries()) {
      await insertRow(conn, 'campaign_reporting_persons_13d', [
        key,
        f.accession,
        rowIndex,
        p.name,
        p.cik,
        p.aggregateAmountBeneficiallyOwned,
        p.percentOfClass,
        p.soleVotingPower,
        p.sharedVotingPower,
        p.soleDispositivePower,
        p.sharedDispositivePower,
        JSON.stringify(p.typeOfReportingPerson),
      ]);
    }
    for (const [exhibitIndex, e] of f.exhibits.entries()) {
      await insertRow(conn, 'campaign_exhibits_13d', [
        key,
        f.accession,
        exhibitIndex,
        e.sequence,
        e.docType,
        e.filename,
        e.description,
        e.edgarUrl,
        e.kind,
        e.parseQuality,
        e.parseState,
        e.totalPages,
        JSON.stringify(e.unresolvedScannedPages),
        JSON.stringify(e.complexFallbackPages),
        e.blockCount,
        e.errorMessage,
      ]);
    }
  }
  for (const [historyOrder, p] of detail.historyParagraphs.entries()) {
    await insertRow(conn, 'campaign_paragraphs_13d', [
      p.id,
      key,
      p.filingAccession,
      historyOrder,
      p.exhibitSeq,
      p.pageNum,
      p.blockIndex,
      p.sourceKind,
      p.text,
      p.textSha256,
      p.state,
      p.supersededByAccession,
      p.parseQuality,
      p.edgarUrl,
    ]);
  }
  for (const [transitionOrder, t] of detail.transitions.entries()) {
    await insertRow(conn, 'campaign_transitions_13d', [
      key,
      transitionOrder,
      t.accession,
      t.formType,
      t.amendmentNo,
      t.filingDate,
      t.edgarAcceptanceTime,
      t.classificationBranch,
      t.classificationReason,
      t.resolvedTargetParagraphId,
      t.uncertaintyStateBefore,
      t.uncertaintyStateAfter,
      t.extractionScopeAfter,
      JSON.stringify(t.addedParagraphIds),
      JSON.stringify(t.supersededParagraphIds),
    ]);
  }
}

async function insertForm4(conn: DuckDBConnection, form4: Form4ClusterBuild): Promise<void> {
  for (const t of form4.trades) {
    await insertRow(conn, 'form4_trades', [
      t.tradeId,
      t.accession,
      t.formType,
      t.issuerCik,
      t.issuerName,
      t.ticker,
      t.filingDate,
      t.edgarAcceptanceTime,
      t.timestampPrecision,
      t.transDate,
      t.transCode,
      t.shares,
      t.pricePerShare,
      t.totalUsd,
      t.planStatus,
      t.tradeStatus,
      t.statusReason,
      t.officerCik,
      t.officerName,
      JSON.stringify(t.officerRelationships),
      t.officerTitle,
      t.isJointFiling,
      t.directOrIndirect,
      t.natureOfOwnership,
      t.footnoteVerifiedOpenMarket,
      t.openMarketEvidence,
      t.reconciliationAction,
      t.reconciliationNote,
      t.supersededByAccession,
      t.edgarUrl,
    ]);
  }
  for (const r of form4.reconciliations) {
    await insertRow(conn, 'form4_reconciliations', [
      r.id,
      r.amendmentAccession,
      r.originalAccession,
      r.issuerCik,
      r.dateOfOrigSub,
      r.ownerSetKey,
      r.amendmentLineId,
      r.targetLineId,
      r.action,
      r.evidenceText,
      r.reason,
    ]);
  }
  for (const window of CLUSTER_WINDOWS) {
    for (const detail of form4.clustersByWindow[window]) {
      const c = detail.cluster;
      await insertRow(conn, 'form4_clusters', [
        c.clusterId,
        c.issuerCik,
        c.ticker,
        c.issuerName,
        c.window,
        c.windowStartDate,
        c.windowEndDate,
        c.asOfAcceptanceTime,
        c.status,
        c.distinctOfficerCount,
        c.totalPurchaseCount,
        c.totalShares,
        c.totalUsd,
        JSON.stringify(c.officerTitles),
        c.footnoteVerifiedOpenMarket,
        c.openMarketVerifiedCount,
        c.withheldTradeCount,
        JSON.stringify(c.withheldReasons),
        c.amendmentReconciledCount,
        c.latestFilingDate,
        c.latestAcceptanceTime,
        c.latestEdgarUrl,
      ]);
      for (const [officerOrder, o] of detail.officers.entries()) {
        await insertRow(conn, 'form4_cluster_officers', [
          c.clusterId,
          officerOrder,
          o.officerCik,
          o.officerName,
          JSON.stringify(o.officerRelationships),
          o.officerTitle,
          o.tradeCount,
          o.totalShares,
          o.totalUsd,
          o.avgPricePerShare,
          o.firstTransDate,
          o.lastTransDate,
          o.meetsBuyerThreshold,
          o.footnoteVerifiedOpenMarket,
          o.latestEdgarUrl,
        ]);
      }
      for (const [tradeOrder, t] of detail.trades.entries()) {
        await insertRow(conn, 'form4_cluster_trades', [c.clusterId, tradeOrder, t.tradeId]);
      }
      for (const [recOrder, r] of detail.reconciliations.entries()) {
        await insertRow(conn, 'form4_cluster_reconciliations', [c.clusterId, recOrder, r.id]);
      }
    }
  }
}

async function insertForm13f(conn: DuckDBConnection, cohort: Computed13fCohort): Promise<void> {
  for (const m of cohort.managers) {
    const key = managerQuarterKey(m.managerCik, m.quarterLabel);
    await insertRow(conn, 'form13f_managers', [
      m.managerCik,
      m.quarterLabel,
      m.managerName,
      m.periodOfReport,
      m.status,
      m.coverageStatus,
      m.sequenceStatus,
      m.reportedNonOptionShareValue,
      m.positionCountN,
      m.mappedPositionCount,
      m.unmappedWeightPct,
      m.latestAcceptanceTime,
      m.latestSourceUrl,
      m.priorQuarterLabel,
      m.priorStatus,
      m.withheldReason,
    ]);
    for (const [filingOrder, f] of (cohort.filingsByManagerQuarter.get(key) ?? []).entries()) {
      await insertRow(conn, 'form13f_filings', [
        m.managerCik,
        m.quarterLabel,
        f.accessionNumber,
        filingOrder,
        f.formType,
        f.reportType,
        f.amendmentNo,
        f.amendmentType,
        f.isConfidentialOmitted,
        f.edgarAcceptanceTime,
        f.timestampPrecision,
        f.unitStatus,
        f.unitMultiplier,
        f.denominatorStatus,
        f.tableEntryTotal,
        f.tableValueTotal,
        f.rowCount,
        f.contributing,
        f.sourceUrl,
      ]);
    }
    for (const [positionOrder, p] of (cohort.positionsByManagerQuarter.get(key) ?? []).entries()) {
      await insertRow(conn, 'form13f_positions', [
        m.managerCik,
        m.quarterLabel,
        p.positionKey,
        positionOrder,
        p.securityId,
        p.mapped,
        p.issuerCik,
        p.ticker,
        p.issuerName,
        p.securityType,
        p.shares,
        p.normalizedValueUsd,
        p.weightPct,
        p.pinnedDenominatorUsd,
        p.pinnedPositionCountN,
        p.convictionScoreRaw,
        p.convictionRank,
        p.deltaStatus,
        p.shareDeltaPct,
        p.weightDeltaBps,
        p.splitFactorApplied,
        p.comparisonPriorQuarter,
        p.latestSourceUrl,
      ]);
    }
  }
  for (const [commonStockOnly, edges] of [
    [false, cohort.edgesAll],
    [true, cohort.edgesCommonStock],
  ] as const) {
    for (const [edgeOrder, e] of edges.entries()) {
      await insertRow(conn, 'form13f_overlap_edges', [
        e.edgeId,
        commonStockOnly,
        edgeOrder,
        e.periodOfReport,
        e.quarterLabel,
        e.managerACik,
        e.managerAName,
        e.managerBCik,
        e.managerBName,
        e.overlapPct,
        e.sharedHoldingCount,
        JSON.stringify(e.sharedHoldings),
        e.managerADenominatorUsd,
        e.managerBDenominatorUsd,
        e.managerAPositionCountN,
        e.managerBPositionCountN,
        e.managerASourceUrl,
        e.managerBSourceUrl,
      ]);
    }
  }
}

async function writeReleaseDatabase(dbPath: string, content: ReleaseDbContent): Promise<ReleaseManifest['stats']> {
  const initSql = await readFile(fileURLToPath(INIT_SQL_URL), 'utf8');
  const campaignsSql = await readFile(fileURLToPath(CAMPAIGNS_SQL_URL), 'utf8');
  const form4Sql = await readFile(fileURLToPath(FORM4_SQL_URL), 'utf8');
  const form13fSql = await readFile(fileURLToPath(FORM13F_SQL_URL), 'utf8');
  const instance = await DuckDBInstance.create(dbPath);
  let stats: ReleaseManifest['stats'];
  try {
    const conn = await instance.connect();
    try {
      await conn.run(initSql);
      await conn.run(campaignsSql);
      await conn.run(form4Sql);
      await conn.run(form13fSql);
      await conn.run('BEGIN TRANSACTION');
      for (const detail of content.campaigns) await insertCampaign(conn, detail);
      await insertForm4(conn, content.form4);
      await insertForm13f(conn, content.form13f);
      for (const item of content.items) {
        await conn.run('INSERT INTO overview_items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [
          item.id,
          item.issuerCik,
          item.ticker,
          item.issuerName,
          item.pillar,
          item.headline,
          item.filedAt,
          item.status,
          item.withheldReason,
          item.edgarUrl,
        ]);
      }
      await conn.run('INSERT INTO release_meta VALUES (?, ?, ?, ?)', [
        content.releaseId,
        content.builtAt,
        SCHEMA_VERSION,
        content.activeAiProfile,
      ]);
      await conn.run('COMMIT');
      const reader = await conn.runAndReadAll(`
        SELECT
          CAST(COUNT(DISTINCT issuer_cik) AS INTEGER) AS watchlist_count,
          CAST(COUNT(*) FILTER (WHERE status = 'withheld') AS INTEGER) AS withheld_count,
          CAST(COUNT(*) AS INTEGER) AS filing_count
        FROM overview_items`);
      const row = reader.getRowObjectsJson()[0];
      stats = {
        watchlistCount: Number(row?.watchlist_count ?? 0),
        withheldCount: Number(row?.withheld_count ?? 0),
        filingCount: Number(row?.filing_count ?? 0),
      };
      await conn.run('CHECKPOINT');
    } finally {
      conn.closeSync();
    }
  } finally {
    instance.closeSync();
  }
  if (existsSync(`${dbPath}.wal`)) throw new Error(`Release database left a WAL file behind: ${dbPath}.wal`);
  return stats;
}

// ---------------------------------------------------------------------------
// Durable file writes & pruning
// ---------------------------------------------------------------------------

async function writeFileDurable(path: string, data: string): Promise<void> {
  const handle = await open(path, 'w');
  try {
    await handle.writeFile(data, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function fsyncDir(dir: string): Promise<void> {
  try {
    const handle = await open(dir, 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // Directory fsync is best-effort (unsupported on some platforms/filesystems).
  }
}

/** write tmp -> fsync -> rename -> fsync dir. */
async function writeFileAtomic(path: string, data: string): Promise<void> {
  const dir = dirname(path);
  const tmpPath = join(dir, `.${basename(path)}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
  try {
    await writeFileDurable(tmpPath, data);
    await rename(tmpPath, path);
  } catch (error) {
    await rm(tmpPath, { force: true });
    throw error;
  }
  await fsyncDir(dir);
}

/** Removes every release directory except `keep` (current + previous current). */
async function pruneReleases(releasesDir: string, keep: Array<string | undefined>): Promise<void> {
  const keepSet = new Set(keep.filter((id): id is string => id !== undefined).slice(0, RETAINED_RELEASE_COUNT));
  const entries = await readdir(releasesDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || keepSet.has(entry.name)) continue;
    if (!isValidReleaseId(entry.name)) continue;
    await rm(join(releasesDir, entry.name), { recursive: true, force: true });
  }
}

async function readReservedReleaseIds(releasesDir: string): Promise<Set<string>> {
  const historyPath = join(releasesDir, RELEASE_HISTORY_FILE);
  const reserved = new Set<string>();
  try {
    const raw = await readFile(historyPath, 'utf8');
    const parsed = z.array(z.string()).parse(JSON.parse(raw));
    for (const id of parsed) reserved.add(id);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const entries = await readdir(releasesDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory() && !entry.name.startsWith('.') && isValidReleaseId(entry.name)) {
      reserved.add(entry.name);
    }
  }
  return reserved;
}

/** A change indicates possible intervening publication. Reservations do not establish a commit. */
export async function releaseReservationFingerprint(releasesDir: string, attemptId: string): Promise<string> {
  const reserved = await readReservedReleaseIds(releasesDir);
  reserved.delete(attemptId);
  return sha256Buffer(Buffer.from(JSON.stringify([...reserved].sort())));
}

/**
 * Permanently reserves `releaseId` under the writer lock so pruned release IDs can never be
 * reused and silently alias an older cached snapshot in readers.
 */
async function reserveReleaseId(releasesDir: string, releaseId: string): Promise<void> {
  const reserved = await readReservedReleaseIds(releasesDir);
  if (reserved.has(releaseId)) {
    throw new Error(`Release ID ${JSON.stringify(releaseId)} has already been used and cannot be reused`);
  }
  reserved.add(releaseId);
  await writeFileAtomic(join(releasesDir, RELEASE_HISTORY_FILE), `${JSON.stringify([...reserved].sort(), null, 2)}\n`);
}
