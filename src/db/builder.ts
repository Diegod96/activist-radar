/**
 * `pnpm build`: deterministic, offline release builder.
 *
 * Under the build lock (Postgres advisory lock or local OS lockfile) it freezes the input
 * inventory (or verifies a prior manifest's inventory byte-for-byte), writes a new release
 * into `activist_radar.*` inside one Postgres transaction, atomically swaps
 * `activist_radar.release_pointer`, then prunes old releases to current + 1 prior.
 * Once a baseline is admitted, it swaps `committed_pointer` instead, which only commits a private candidate under the caller's reservation, and
 * nothing is pruned until `pruneUnprotectedReleases` runs after that publication is settled.
 * A local `manifest.json` is also written under `releases/<releaseId>/` for `--from-manifest`
 * replay. No LLM calls happen here: extraction sidecars are read as data.
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { z } from 'zod';
import {
  CampaignExtractionSidecarSchema,
  CurrentReleasePointerSchema,
  Form13fBundleInputSchema,
  Form4FilingInputSchema,
  ExhibitBlockSchema,
  FilingExhibitSchema,
  OverviewItemSchema,
  overviewIssuerCik,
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
import type { PendingPublication, PublicationIntent, ReleaseRef } from '../shared/publication.ts';
import { isCampaignAmendment } from '../ingest/13d/amendment.ts';
import { computeCampaignKey } from '../sec/edgar-index.ts';
import { alike, COPIES_DISAGREE, groupBy, mergeCopies, mergeTimedCopies, readingsByPlace } from '../ingest/copies.ts';
import { campaignAcceptedAt, deriveParserConfigDigest, exhibitsBelong, reconstructCampaignAndCacheKey, type ReconstructCampaignInput } from '../ingest/13d/state-machine.ts';
import { CLUSTER_WINDOWS, buildForm4Clusters, type Form4ClusterBuild } from '../ingest/form4/clusters.ts';
import { verifyThesisExtraction } from '../ai/schemas.ts';
import {
  RECONSTRUCTION_VERSION,
  THESIS_13D_PROMPT_VERSION,
  THESIS_13D_SCHEMA_VERSION,
  VERIFIER_VERSION,
  tryParsePinnedAiProfile,
} from '../shared/ai-profile.ts';
import { mergeForm4Copies } from '../ingest/form4/reconciler.ts';
import { parseForm13fBundle } from '../ingest/13f/bundle-codec.ts';
import { managerQuarterKey, run13fPipeline, type Computed13fCohort, type Evaluate13fBundleOptions } from '../ingest/13f/index.ts';
import { parseCompanyTickersJson, type CompanyTickerEntry } from '../ingest/13f/bulk-tsv-parser.ts';
import { form4PriceTrades } from '../ingest/13f/form4-price-anchors.ts';
import { acquireBuildLock, acquireInputCommitLock, BuildLockHeldError, type BuildLockHandle } from './lock.ts';
import { getDatabaseSizeBytes, isHostedSupabaseUrl, openDatabase, PGLITE_DIR_NAME, type SqlExecutor } from './pg-client.ts';
import { claimReservation, PublicationError, withPublicationLocks, type PublicationTarget } from './publication.ts';
import { assertNoSampleInputs, assertNotSampleForm4Filing, filingDateRange, SAMPLE_INPUTS_DIR } from './snapshot-provenance.ts';

export const SCHEMA_VERSION = 'phase4.0';
const RELEASES_DIR_NAME = 'releases';
export const CURRENT_POINTER_FILE = 'current.json';
export const MANIFEST_FILE = 'manifest.json';
const MB = 1024 * 1024;
/**
 * Leaves room under Supabase Free's 500 MB cap for the third release held until pruning. A protected build does not prune,
 * so run `pruneUnprotectedReleases` before each proposal, or releases add up until this limit refuses the build.
 */
const DEFAULT_MAX_DATABASE_SIZE_BYTES = 420 * MB;
const DATABASE_SIZE_WARN_BYTES = 350 * MB;

const RELEASE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Input roots scanned under the data directory, in manifest order. */
const INPUT_ROOTS: ReadonlyArray<{ dir: string; kind: ManifestInputKind }> = [
  { dir: 'raw', kind: 'raw' },
  { dir: 'cache/parsed-exhibits', kind: 'parsed_exhibit' },
  { dir: 'cache/extractions', kind: 'extraction' },
  { dir: 'config', kind: 'config' },
];

const IsoDateSchema = z.iso.date();
const IsoDateTimeSchema = z.iso.datetime({ offset: true });

/** One filing of a raw 13D campaign bundle; mirrors `ReconstructFilingInput`. */
const RawCampaignFilingSchema = z.object({
  accession: z.string().min(1),
  formType: Schedule13dFormTypeSchema,
  amendmentNo: z.number().int().nonnegative(),
  filingDate: IsoDateSchema,
  issuerCusipHash: z.string().regex(/^[a-f0-9]{16}$/).optional(),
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
  filings: z.array(RawCampaignFilingSchema).min(1),
});

/** A raw 13D campaign bundle file (`raw/13d/*.json` or `raw/campaigns-13d*.json`) written by `pnpm ingest`. */
export const RawCampaignBundleSchema = z.array(RawCampaignInputSchema);

export interface BuildReleaseOptions {
  dataDir: string;
  databaseUrl?: string;
  releaseId?: string;
  builtAt?: string;
  activeAiProfile?: string | null;
  sourceMode?: SnapshotSourceMode;
  fromManifestPath?: string;
  /** Optional allowlist of data-root-relative paths and their expected SHA-256 for a fresh build. */
  inputHashes?: ReadonlyMap<string, string>;
  onLockAcquired?: () => Promise<void> | void;
  /** Runs inside the publish transaction; writes through `conn` commit atomically with the pointer. */
  onBeforeCommit?: (conn: SqlExecutor) => Promise<void> | void;
  /** Stops before the database: hands over the finished manifest and commits nothing, so it needs no reservation. */
  onPrepared?: (manifest: ReleaseManifest) => Promise<void> | void;
  /** The reservation this build commits, exactly as the caller reserved it. Required once a baseline is admitted, refused before. */
  reservation?: Pick<PendingPublication, 'intentSha256' | 'sequence'>;
  /** For `rebuildFromJournal`: writes the rows and moves no pointer, so nobody can read them. Refused once there is a pointer. */
  rowsOnly?: boolean;
  /** The refresh lock, when the caller already holds it. The caller releases it. Without it, a reserved build takes its own. */
  refreshLock?: BuildLockHandle;
  /** Refuse to publish when the database is already larger than this. Default: 420 MB on hosted Supabase, else no limit. */
  maxDatabaseSizeBytes?: number;
}

/** The database is too large to hold another release safely. */
export class DatabaseCapacityError extends Error {
  override readonly name = 'DatabaseCapacityError';
}

export interface DbLocationOptions {
  databaseUrl?: string;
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

function hasLocalPglite(releasesDir: string): boolean {
  return existsSync(join(releasesDir, PGLITE_DIR_NAME));
}

export function canOpenDb(releasesDir: string, options?: DbLocationOptions): boolean {
  return Boolean(options?.databaseUrl?.trim()) || hasLocalPglite(releasesDir);
}

/**
 * The committed pair. `committed_pointer` has it once a baseline is admitted, and `release_pointer` until then. One statement
 * each, so that a role with access to only the older table can still read it there.
 */
export async function readCommittedPointer(conn: SqlExecutor): Promise<CurrentReleasePointer | null> {
  const read = async (table: 'release_pointer' | 'committed_pointer') => (await conn.query<{
    current_release_id: string;
    previous_release_id: string | null;
    built_at: string;
  }>(`
    SELECT p.current_release_id, p.previous_release_id, r.built_at
    FROM activist_radar.${table} p
    JOIN activist_radar.releases r ON r.release_id = p.current_release_id
    WHERE p.id = TRUE
  `))[0];
  const row = await read('release_pointer') ?? await read('committed_pointer');
  if (!row) return null;
  return CurrentReleasePointerSchema.parse({
    releaseId: row.current_release_id,
    builtAt: row.built_at,
    previousReleaseId: row.previous_release_id,
  });
}

/** Reads the active release pointer from Postgres/PGlite; null when absent or uninitialized. */
export async function readCurrentPointer(
  releasesDir: string,
  options?: DbLocationOptions,
): Promise<CurrentReleasePointer | null> {
  if (!canOpenDb(releasesDir, options)) return null;
  const db = await openDatabase({ databaseUrl: options?.databaseUrl, releasesDir });
  try {
    return await db.withConnection((conn) => readCommittedPointer(conn));
  } finally {
    await db.close();
  }
}

/** Reads a release manifest from Postgres/PGlite, else its local copy; null when neither exists. */
export async function readReleaseManifest(
  releasesDir: string,
  releaseId: string,
  options?: DbLocationOptions,
): Promise<ReleaseManifest | null> {
  if (!isValidReleaseId(releaseId)) throw new Error(`Invalid releaseId ${JSON.stringify(releaseId)}`);
  if (canOpenDb(releasesDir, options)) {
    const db = await openDatabase({ databaseUrl: options?.databaseUrl, releasesDir });
    try {
      const rows = await db.withConnection((conn) => conn.query<{ manifest_json: unknown }>(
        'SELECT manifest_json FROM activist_radar.releases WHERE release_id = $1',
        [releaseId],
      ));
      const raw = rows[0]?.manifest_json;
      if (raw !== undefined) return ReleaseManifestSchema.parse(typeof raw === 'string' ? JSON.parse(raw) : raw);
    } finally {
      await db.close();
    }
  }
  try {
    return ReleaseManifestSchema.parse(JSON.parse(await readFile(join(releasesDir, releaseId, MANIFEST_FILE), 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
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
  // Always refresh, then build. The database refuses a protected build without a reservation, so none runs on one lock.
  if (options.reservation && !options.refreshLock) {
    const refreshLock = await acquireBuildLock(join(releasesDir, '.refresh'), { databaseUrl: options.databaseUrl, lockName: 'activist_radar:refresh' });
    try {
      return await buildRelease({ ...options, refreshLock });
    } finally {
      await refreshLock.release();
    }
  }
  const lock = await acquireBuildLock(releasesDir, { databaseUrl: options.databaseUrl });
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
    return await publishRelease(releasesDir, lock, options, selection, sourceMode);
  } finally {
    await lock.release();
  }
}

function deriveFilingAnalytics(selection: InputSelection, sourceMode: SnapshotSourceMode) {
  const campaignInputs = mergeCampaignInputs(selection);
  const campaigns = deriveCampaigns(selection, campaignInputs);
  const form4Filings = mergeForm4Filings(selection, sourceMode);
  const form4 = buildForm4Clusters(form4Filings);
  const mappingInputs: Evaluate13fBundleOptions = {
    companyTickers: mergeCompanyTickers(selection.inputs, selection.contents),
    form4Issuers: [...groupBy(form4Filings, ({ accession }) => accession).values()].flatMap((copies) => {
      const named = copies.map(({ issuerCik, issuerName, ticker, filingDate }) => ({ issuerCik, issuerName, ticker, filingDate }));
      return named.map((issuer) => ({ ...issuer, disputed: !alike(named) }));
    }),
    form4PriceTrades: form4PriceTrades(form4Filings),
    issuerCusips: campaignInputs.flatMap((campaign) => campaign.filings.flatMap((filing) =>
      filing.issuerCusipHash === undefined || !(campaign.copies?.readings ?? []).every((reading) => reading.some((copy) =>
        copy.accession === filing.accession && copy.issuerCusipHash === filing.issuerCusipHash && copy.filingDate === filing.filingDate)) ? [] : [{
        cusipHash: filing.issuerCusipHash,
        issuerCik: campaign.issuerCik,
        issuerName: campaign.issuerName,
        effectiveDate: filing.filingDate,
      }],
    )),
  };
  const form13fInput = mergeForm13fBundles(selection.inputs, selection.contents);
  const form13f = run13fPipeline(form13fInput, mappingInputs).cohort;
  return { campaigns, form4, form13f, form4Filings, form13fInput };
}

class BootstrapSupersededError extends Error {}

async function hasExistingReleases(releasesDir: string, options?: DbLocationOptions): Promise<boolean> {
  if (!canOpenDb(releasesDir, options)) return false;
  const db = await openDatabase({ databaseUrl: options?.databaseUrl, releasesDir });
  try {
    return await db.withConnection(async (conn) => {
      const pointer = await readCommittedPointer(conn);
      if (pointer) return true;
      const rows = await conn.query<{ release_id: string }>('SELECT release_id FROM activist_radar.releases LIMIT 1');
      return rows.length > 0;
    });
  } finally {
    await db.close();
  }
}

/** Publishes only to an empty target, with separately stored, replayable fixture inputs. */
export async function bootstrapSampleRelease(
  dataDir: string,
  activeAiProfile: string,
  seedInputs: (inputDir: string) => Promise<void>,
  options?: DbLocationOptions,
): Promise<boolean> {
  const releasesDir = releasesDirFor(dataDir);
  let lock;
  try {
    lock = await acquireBuildLock(releasesDir, { databaseUrl: options?.databaseUrl });
  } catch (error) {
    if (error instanceof BuildLockHeldError) return false;
    throw error;
  }
  try {
    // Also leave malformed local pointers or orphan release directories alone.
    if (await pathExists(join(releasesDir, CURRENT_POINTER_FILE))) return false;
    const releaseEntries = await readdir(releasesDir, { withFileTypes: true }).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    });
    if (releaseEntries.some((entry) => entry.isDirectory() && entry.name !== PGLITE_DIR_NAME && isValidReleaseId(entry.name))) {
      return false;
    }
    if ((await discoverInputs(dataDir)).length > 0) return false;
    if (await hasExistingReleases(releasesDir, options)) return false;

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
      await publishRelease(
        releasesDir,
        lock,
        { releaseId, databaseUrl: options?.databaseUrl },
        selection,
        'sample_fixtures',
        async (publish) => {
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
        },
      );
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

function computeOverviewStats(items: ReadonlyArray<OverviewItem>): ReleaseManifest['stats'] {
  return {
    watchlistCount: new Set(items.flatMap((item) => overviewIssuerCik(item) ?? [])).size,
    withheldCount: items.filter((item) => item.status === 'withheld').length,
    filingCount: items.length,
  };
}

async function assertDatabaseCapacity(conn: SqlExecutor, maxBytes: number): Promise<void> {
  const bytes = await getDatabaseSizeBytes(conn);
  if (bytes > maxBytes) {
    throw new DatabaseCapacityError(
      `Database size (${Math.round(bytes / MB)} MB) exceeds the ${Math.round(maxBytes / MB)} MB pre-publish limit. `
      + 'Nothing was published. Free space or raise the limit, then retry.',
    );
  }
  if (bytes > DATABASE_SIZE_WARN_BYTES) {
    console.warn(`[build] database size (${Math.round(bytes / MB)} MB) exceeds the 350 MB warning threshold`);
  }
}

/**
 * No baseline is admitted and writes are not frozen, so the unprotected flow applies. Calls no protocol function: a role that
 * could write before the protocol existed may read this row, but not those.
 */
export async function isUnprotected(conn: SqlExecutor): Promise<boolean> {
  return (await conn.query("SELECT 1 FROM activist_radar.publication_control WHERE id AND mode = 'legacy' AND frozen_reason IS NULL")).length === 1;
}

/**
 * Reads whether a job may commit, before it writes a row or downloads an object. The pointer trigger still decides at commit.
 * - `legacy`: no baseline is admitted and the job names no reservation, so the unprotected flow applies.
 * - `target`: what the job reserved, or null when that reservation is missing, altered, replaced, expired, overtaken by policy, frozen,
 *   or not in the ledger as it is in the slot.
 * - `intact`: the stored rows still have the reserved digests. SQL hashes the raw JSON, so keys that Zod would drop count too.
 * - `used`: the release ID was published before.
 */
export async function checkReservation(
  conn: SqlExecutor, operation: PublicationIntent['operation'], releaseId: string, reservation: BuildReleaseOptions['reservation'],
): Promise<{ legacy: boolean; target: ReleaseRef | null; intact: boolean; used: boolean }> {
  if (!reservation) {
    const [row] = await conn.query('SELECT 1 FROM activist_radar.release_reservations WHERE release_id = $1', [releaseId]);
    return { legacy: await isUnprotected(conn), target: null, intact: false, used: row !== undefined };
  }
  const [row] = await conn.query<{ target: ReleaseRef | null; intact: boolean | null; used: boolean }>(`
    SELECT r.target, r.intact,
      EXISTS (SELECT 1 FROM activist_radar.release_reservations WHERE release_id = $4) AS used
    FROM activist_radar.publication_control c LEFT JOIN LATERAL (
      SELECT s.intent_text::JSONB -> 'target' AS target, s.intent_text::JSONB -> 'target' = activist_radar.release_ref($4) AS intact
      FROM activist_radar.publication_slot s
      WHERE c.mode = 'served' AND c.frozen_reason IS NULL AND s.state = 'reserved' AND NOT s.abandoning
        AND s.intent_sha256 = $1 AND s.sequence = $2::INTEGER AND activist_radar.sha256_text(s.intent_text) = s.intent_sha256
        AND s.intent_text::JSONB ->> 'operation' = $3 AND s.intent_text::JSONB #>> '{target,releaseId}' = $4
        AND (s.intent_text::JSONB ->> 'expiresAt')::TIMESTAMPTZ > clock_timestamp()
        AND (s.intent_text::JSONB ->> 'policyRevision')::INTEGER = activist_radar.policy_revision()
        AND EXISTS (SELECT 1 FROM activist_radar.publication_reservations l WHERE l.sequence = s.sequence AND l.state = 'reserved'
          AND l.intent_text = s.intent_text AND l.intent_sha256 = s.intent_sha256)
    ) r ON TRUE WHERE c.id`,
    [reservation.intentSha256, reservation.sequence, operation, releaseId]);
  return { legacy: false, target: row?.target ?? null, intact: row?.intact === true, used: row?.used === true };
}

/**
 * A lost lock rolls the transaction back and keeps the current release. Once the transaction has
 * committed the release is published, so losing the lock after that does not fail the build.
 */
async function publishRelease(
  releasesDir: string,
  lock: BuildLockHandle,
  options: Pick<BuildReleaseOptions, 'builtAt' | 'releaseId' | 'onBeforeCommit' | 'onPrepared' | 'reservation' | 'rowsOnly' | 'refreshLock' | 'databaseUrl' | 'maxDatabaseSizeBytes'>,
  selection: InputSelection,
  sourceMode: SnapshotSourceMode,
  commitPointer: (publish: () => Promise<void>) => Promise<void> = (publish) => publish(),
): Promise<ReleaseManifest> {
  const builtAt = options.builtAt ?? new Date().toISOString();
  const { campaigns, form4, form13f, form4Filings, form13fInput } = deriveFilingAnalytics(selection, sourceMode);
  const items = deriveOverviewItems(campaigns, form4, form13f);
  const filingCoverage = {
    schedule13d: filingDateRange(campaigns.flatMap(({ filings }) => filings)),
    form4: filingDateRange(form4Filings),
    form13f: filingDateRange(form13fInput.filings),
  };

  const releaseId = options.releaseId ?? defaultReleaseId(builtAt, selection);
  const stats = computeOverviewStats(items);
  const manifest = ReleaseManifestSchema.parse({
    releaseId,
    builtAt,
    schemaVersion: SCHEMA_VERSION,
    sourceMode,
    filingCoverage,
    activeAiProfile: selection.activeAiProfile,
    inputs: selection.inputs,
    watchlistCountMode: 'issuers',
    stats,
  });
  if (options.onPrepared) {
    await options.onPrepared(manifest);
    return manifest;
  }

  const maxDatabaseSizeBytes = options.maxDatabaseSizeBytes
    ?? (isHostedSupabaseUrl(options.databaseUrl) ? DEFAULT_MAX_DATABASE_SIZE_BYTES : undefined);
  const db = await openDatabase({ databaseUrl: options.databaseUrl, releasesDir });
  let previousReleaseId: string | null = null;
  let protectedMode = false;
  let staleDirs: string[] = [];
  try {
    await db.withWriteTransaction(async (conn) => {
      if (maxDatabaseSizeBytes !== undefined) await assertDatabaseCapacity(conn, maxDatabaseSizeBytes);
      // Before the rows are written: a rolled back release still takes up space until the next vacuum.
      const { legacy, target, used } = await checkReservation(conn, 'publish', releaseId, options.reservation);
      if (!legacy && !target) throw new PublicationError('blocked', `The reservation for ${releaseId} is missing, is not the one pending, or can no longer commit`);
      protectedMode = !legacy;
      if (used) {
        throw new Error(`Release ID ${JSON.stringify(releaseId)} has already been used and cannot be reused`);
      }

      await conn.query('INSERT INTO activist_radar.release_reservations (release_id) VALUES ($1)', [releaseId]);
      await conn.query(
        `INSERT INTO activist_radar.releases
          (release_id, built_at, schema_version, source_mode, active_ai_profile, manifest_json)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          releaseId,
          builtAt,
          SCHEMA_VERSION,
          sourceMode,
          selection.activeAiProfile,
          JSON.stringify(manifest),
        ],
      );

      await writeReleaseRows(conn, {
        releaseId,
        items,
        campaigns,
        form4,
        form13f,
      });

      await options.refreshLock?.fence(conn);
      await options.onBeforeCommit?.(conn);
      await lock.fence(conn);
      if (options.rowsOnly) {
        if (await readCommittedPointer(conn)) throw new PublicationError('blocked', 'This database has a release already, so nothing is rebuilt in it');
        return;
      }
      if (options.reservation) await claimReservation(conn, options.reservation);

      const table = legacy ? 'release_pointer' : 'committed_pointer';
      const [pointer] = await conn.query<{ current_release_id: string }>(
        `SELECT current_release_id FROM activist_radar.${table} WHERE id = TRUE FOR UPDATE`,
      );
      previousReleaseId = pointer?.current_release_id ?? null;

      await commitPointer(async () => {
        await conn.query(
          `INSERT INTO activist_radar.${table} (id, current_release_id, previous_release_id, updated_at)
           VALUES (TRUE, $1, $2, now())
           ON CONFLICT (id) DO UPDATE SET
             current_release_id = EXCLUDED.current_release_id,
             previous_release_id = EXCLUDED.previous_release_id,
             updated_at = now()`,
          [releaseId, previousReleaseId],
        );
      });
    });

    if (!protectedMode && !options.rowsOnly) {
      const keep = [releaseId, previousReleaseId ?? releaseId];
      await db.withWriteTransaction(async (conn) => {
        await lock.fence(conn);
        if (await isUnprotected(conn)) staleDirs = (await deleteReleases(conn, releasesDir, keep)).dirs;
      }).catch((error: unknown) => {
        staleDirs = [];
        console.warn(`[build] pruning old releases failed: ${(error as Error).message}`);
      });
    }
  } finally {
    await db.close();
  }

  // Local manifest copy for `--from-manifest` replay. The release is already committed with its
  // manifest in the database, so a disk failure here must not report the publication as failed.
  const releaseDir = join(releasesDir, releaseId);
  try {
    await mkdir(releaseDir, { recursive: true });
    await writeFileAtomic(join(releaseDir, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);
  } catch (error) {
    console.warn(`[build] writing the local manifest copy failed: ${(error as Error).message}`);
  }

  await removeReleaseDirs(releasesDir, staleDirs);
  return manifest;
}

/**
 * Deletes every release that no pointer needs, from the database and then from disk. Run it after each publication is
 * settled and before the next is proposed. It throws a `blocked` PublicationError, deleting nothing, while one is pending
 * or writes are frozen. Publication history and denials stay. A directory that cannot be removed only warns, and the next
 * call tries it again.
 */
export async function pruneUnprotectedReleases(target: PublicationTarget): Promise<{ removedDb: string[]; removedDisk: string[] }> {
  const { releasesDir } = target;
  const blocked = (reason: string) => new PublicationError('blocked', `${reason}, so nothing was pruned`);
  // Opening an absent, empty or half-copied directory would create a blank database there.
  if (!target.databaseUrl?.trim() && !existsSync(join(releasesDir, PGLITE_DIR_NAME, 'PG_VERSION'))) throw blocked('There is no complete local database');
  return withPublicationLocks(target, async (transact) => {
    const { ids, dirs } = await transact(async (conn) => {
      // Locks no row, so an emergency denial never waits for this. Only a holder of the fenced locks changes what is read here.
      const [state] = await conn.query<{ frozen_reason: string | null; pending: boolean; keep: string[] }>(`
        SELECT frozen_reason, EXISTS (SELECT 1 FROM activist_radar.publication_slot) AS pending,
          ARRAY(SELECT release_id FROM activist_radar.protected_releases) AS keep
        FROM activist_radar.publication_control WHERE id`);
      if (!state || state.frozen_reason !== null) throw blocked('Publication writes are frozen');
      if (state.pending) throw blocked('A publication is pending');
      if (state.keep.length === 0) throw blocked('No release is committed');
      return deleteReleases(conn, releasesDir, state.keep);
    });
    return { removedDb: ids, removedDisk: await removeReleaseDirs(releasesDir, dirs) };
  });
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

const COMPANY_TICKERS_FILE_RE = /^company_tickers(?:-(\d{4}-\d{2}-\d{2}))?(?:-[0-9a-f]{64})?\.json$/;

/** SEC ticker snapshots parsed and replay-verified for 13F resolution. */
export function isCompanyTickersInput(input: Pick<ManifestInput, 'path' | 'kind'>): boolean {
  return input.kind === 'raw' && COMPANY_TICKERS_FILE_RE.test(basename(input.path));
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
    isCampaign13dInput(input) ||
    isForm4Input(input) ||
    isForm13fInput(input) ||
    isCompanyTickersInput(input)
  );
}

export function comparePaths(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export async function listFiles(root: string, relPrefix: string): Promise<string[]> {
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

/** `cache/extractions/<64-hex cacheKey>.json`: a Phase 2 content-addressed campaign extraction sidecar. */
const CAMPAIGN_SIDECAR_PATH_RE = /^cache\/extractions\/([0-9a-f]{64})\.json$/;

export function campaignSidecarPath(cacheKey: string): string {
  return `cache/extractions/${cacheKey}.json`;
}

export function isCampaignSidecarPath(path: string): boolean {
  return CAMPAIGN_SIDECAR_PATH_RE.test(path);
}

/**
 * The first versions read entries of the overview, and changes to them, from files of their own. The overview comes from
 * the filings now, so a build stops at such a file instead of leaving it out unseen.
 */
function savedOverviewProblems(inputs: ReadonlyArray<Pick<ManifestInput, 'path' | 'kind'>>): string[] {
  return inputs
    .filter(({ path, kind }) => (kind === 'extraction' ? !isCampaignSidecarPath(path) : /(^|\/)overview-items[^/]*\.json$/.test(path)))
    .map(({ path }) => `${path}: saved overview entries are no longer read. See docs/snapshot-provenance.md.`);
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
  const problems = savedOverviewProblems(candidates);
  if (problems.length > 0) throw new Error(problems.join('\n'));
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
    } else if (isParsedInput(candidate)) {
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
      if (!expectedSidecars.has(candidate.path)) continue;
      const data = await readFile(join(dataDir, ...candidate.path.split('/')));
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
  const problems = savedOverviewProblems(manifest.inputs);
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
  // Prefer exhibits that fit their filing, then fewer degraded exhibits, then more clean exhibits, then more extracted exhibit blocks.
  return (
    Number(exhibitsBelong(candidate)) - Number(exhibitsBelong(existing)) ||
    degradedCount(existing) - degradedCount(candidate) ||
    cleanCount(candidate) - cleanCount(existing) ||
    candidate.exhibitBlocks.length - existing.exhibitBlocks.length
  );
}

/** A filing whose stored blocks do not fit its exhibits, as if none of those could be read. */
function withFittingExhibits(filing: ReconstructCampaignInput['filings'][number]): ReconstructCampaignInput['filings'][number] {
  if (exhibitsBelong(filing)) return filing;
  const unread = { parseQuality: 'withheld_exhibit_parse_failed' } as const;
  return {
    ...filing, exhibitBlocks: filing.exhibitBlocks.map((block) => ({ ...block, ...unread })),
    exhibits: filing.exhibits.map((exhibit) => ({ ...exhibit, ...unread, parseState: 'withheld', errorMessage: 'The stored text does not fit the exhibits of this filing' })),
  };
}

type CampaignFilingCopy = ReconstructCampaignInput['filings'][number] & { campaignKey: string };

/** The best parsed exhibits, and everything else from every copy. Midnight and number 0 stand for a time and a number that are not known. */
function mergeCampaignFiling(copies: ReadonlyArray<CampaignFilingCopy>): CampaignFilingCopy[] {
  if (copies.length === 1) return [...copies];
  const best = [...groupBy(copies, canonicalJson)].sort(([a], [b]) => comparePaths(a, b)).map(([, [copy]]) => copy!).reduce((prev, copy) => (compareFilingHealth(prev, copy) > 0 ? copy : prev));
  return mergeCopies(copies.map((copy) => ({
    ...copy, edgarAcceptanceTime: campaignAcceptedAt(copy), amendmentNo: (isCampaignAmendment(copy) && copy.amendmentNo) || null,
    ...(compareFilingHealth(best, copy) !== 0 && { exhibits: best.exhibits, exhibitBlocks: best.exhibitBlocks }),
  }) as CampaignFilingCopy)).map((copy) => ({ ...copy, edgarAcceptanceTime: copy.edgarAcceptanceTime ?? `${copy.filingDate}T00:00:00Z`, amendmentNo: copy.amendmentNo ?? 0 }));
}

/** What the runs that start latest say, or null if they differ. A run takes its names from its own first filing. */
function latestName(runs: ReadonlyArray<ReconstructCampaignInput>, field: 'ticker' | 'issuerName' | 'leadActivistName'): string | null {
  const given = groupBy(runs.filter((run) => run[field] !== null), ({ filings }) => filings.map(({ filingDate }) => filingDate).sort(comparePaths)[0]!);
  const latest = given.get([...given.keys()].sort(comparePaths).at(-1)!) ?? [];
  return alike(latest.map((run) => run[field])) ? latest[0]?.[field] ?? null : null;
}

/**
 * One input per campaign from the campaigns of every bundle, whose filings are united by accession. A filing whose copies
 * disagree is listed once, in the first campaign that they name, and is in `copies` of each. Where equally recent runs
 * give different names, the CIK stands for the name. A group without a CIK is known by its name, so there they differ only in its spelling.
 */
export function mergeCampaigns(rows: ReadonlyArray<ReconstructCampaignInput>): ReconstructCampaignInput[] {
  const campaigns = new Map([...groupBy(rows, ({ issuerCik, leadReportingGroupKey }) => computeCampaignKey(issuerCik, leadReportingGroupKey))].map(([campaignKey, runs]) => {
    const { issuerCik, leadReportingGroupKey } = runs[0]!;
    return [campaignKey, {
      campaignKey, issuerCik, leadReportingGroupKey, ticker: latestName(runs, 'ticker'), issuerName: latestName(runs, 'issuerName') ?? `CIK ${issuerCik}`,
      leadActivistName: latestName(runs, 'leadActivistName') ?? (/^\d+$/.test(leadReportingGroupKey) ? `CIK ${leadReportingGroupKey}` : runs.map((run) => run.leadActivistName).sort(comparePaths)[0]!),
    }];
  }));
  const all: CampaignFilingCopy[] = rows.flatMap(({ filings, issuerCik, leadReportingGroupKey }) => filings.map((filing) => ({ ...withFittingExhibits(filing), campaignKey: computeCampaignKey(issuerCik, leadReportingGroupKey) })));
  const merged = [...groupBy(all, ({ accession }) => accession).values()].map(mergeCampaignFiling);
  const listed = groupBy(merged.map((copies) => copies.toSorted((a, b) => comparePaths(a.campaignKey, b.campaignKey))[0]!), ({ campaignKey }) => campaignKey);
  const places = readingsByPlace(merged.flat(), ({ accession }) => accession, ({ campaignKey }) => campaignKey);
  return [...listed].map(([campaignKey, filings]) => {
    const copies = places.get(campaignKey)!;
    return { ...campaigns.get(campaignKey)!, filings, ...(copies.disputed.length > 0 && { copies }) };
  });
}

function mergeCampaignInputs(selection: InputSelection): ReconstructCampaignInput[] {
  return mergeCampaigns(selection.inputs.filter(isCampaign13dInput).flatMap((input) => {
    const data = selection.contents.get(input.path);
    if (!data) throw new Error(`Build input ${input.path} was not loaded`);
    return parseJsonInput(input.path, data, RawCampaignBundleSchema);
  }));
}

/** Every raw Form 4 bundle in path order, merged by accession. */
function mergeForm4Filings(selection: InputSelection, sourceMode: SnapshotSourceMode): Form4FilingInput[] {
  return mergeForm4Copies(selection.inputs.filter(isForm4Input).flatMap((input) => {
    const data = selection.contents.get(input.path);
    if (!data) throw new Error(`Build input ${input.path} was not loaded`);
    const filings = parseJsonInput(input.path, data, z.array(Form4FilingInputSchema));
    if (sourceMode !== 'sample_fixtures') for (const { accession } of filings) assertNotSampleForm4Filing(input.path, accession);
    return filings;
  }));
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
    const date = COMPANY_TICKERS_FILE_RE.exec(basename(input.path))?.[1];
    if (date !== undefined && !IsoDateSchema.safeParse(date).success) throw new Error(`Invalid ticker snapshot date in ${input.path}`);
    for (const entry of parseCompanyTickersJson(parsed, date)) {
      byKey.set(canonicalJson([entry.cik, entry.ticker, entry.title, entry.observedOn ?? null]), entry);
    }
  }
  return [...byKey.keys()].sort(comparePaths).map((k) => byKey.get(k)!);
}

/** A bundle lists holdings by the archive's row numbers, which another archive may give differently. */
const sortHoldings = (filing: Form13fFilingRawInput): Form13fFilingRawInput => ({
  ...filing, holdings: [...groupBy(filing.holdings, (holding) => canonicalJson({ ...holding, infotableSk: null }))].sort(([a], [b]) => comparePaths(a, b)).flatMap(([, same]) => same),
});

/**
 * Unions every raw 13F bundle (path order) into one deterministic `Form13fBundleInput`:
 * filings by `accessionNumber` (see `mergeTimedCopies`), security mappings and split events by
 * exact declaration so conflicts survive until security aliases resolve, and price anchors
 * preserving distinct same-day/same-price observations within a bundle while deduplicating
 * identical bundle copies. The valuation
 * pipeline compares this source with the reconciled Form 4 prices under period-specific IDs.
 */
export function mergeForm13fBundles(
  inputs: ReadonlyArray<ManifestInput>,
  contents: ReadonlyMap<string, Buffer>,
): Form13fBundleInput {
  const filings = new Map<string, Form13fFilingRawInput[]>();
  const mappings = new Map<string, Form13fSecurityMappingInput>();
  const splits = new Map<string, Form13fSplitEventInput>();
  const anchors = new Map<string, Form13fForm4PriceAnchorInput>();
  for (const input of inputs) {
    if (!isForm13fInput(input)) continue;
    const data = contents.get(input.path);
    if (!data) throw new Error(`Build input ${input.path} was not loaded`);
    const bundle = parseForm13fBundle(input.path, data);
    for (const filing of bundle.filings) filings.set(filing.accessionNumber, [...(filings.get(filing.accessionNumber) ?? []), filing]);
    for (const m of bundle.securityMappings ?? []) {
      mappings.set(canonicalJson(m), m);
    }
    for (const e of bundle.splitEvents ?? []) splits.set(canonicalJson(e), e);
    const seenInBundle = new Map<string, number>();
    for (const a of bundle.form4PriceAnchors ?? []) {
      const base = anchorKey(a);
      const count = seenInBundle.get(base) ?? 0;
      seenInBundle.set(base, count + 1);
      anchors.set(`${base}#${count}`, a);
    }
  }

  const sortedValues = <T>(map: Map<string, T>) => [...map.keys()].sort(comparePaths).map((key) => map.get(key)!);
  return Form13fBundleInputSchema.parse({
    schemaVersion: '1',
    filings: sortedValues(filings).flatMap((copies) => mergeTimedCopies(copies.length === 1 ? copies : copies.map(sortHoldings))),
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
function deriveCampaigns(selection: InputSelection, campaignInputs: ReadonlyArray<ReconstructCampaignInput>): CampaignDetail[] {
  return campaignInputs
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
  const expected = {
    aiProfile: profile,
    extractionScope: detail.campaign.extractionScope,
    schemaVersion: THESIS_13D_SCHEMA_VERSION,
    promptVersion: THESIS_13D_PROMPT_VERSION,
    verifierVersion: VERIFIER_VERSION,
    reconstructionVersion: RECONSTRUCTION_VERSION,
    parserConfigDigest: deriveParserConfigDigest(detail),
    ...(pinned && {
      provider: pinned.provider,
      configuredPinnedModelId: pinned.configuredPinnedModelId,
      structuredOutputMethod: pinned.structuredOutputMethod,
      generationParams: pinned.generationParams,
    }),
  };
  const context = `Extraction sidecar ${path} (campaign ${campaignKey})`;
  for (const key of Object.keys(expected) as (keyof typeof expected)[]) {
    if (canonicalJson(sidecar[key]) !== canonicalJson(expected[key])) {
      throw new Error(`${context} has inconsistent ${key}`);
    }
  }
  if (sidecar.status === 'citations_valid') {
    const allowed = new Set(detail.currentActiveEvidence.map((p) => p.id));
    const result = verifyThesisExtraction({ catalysts: sidecar.catalysts }, sidecar.refusalReason, allowed);
    if (!result.ok) {
      throw new Error(`${context} failed citation verification: ${result.errors.join('; ')}`);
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
function campaignOverviewItem(detail: CampaignDetail): OverviewItem {
  const c = detail.campaign;
  const form = !isCampaignAmendment({ formType: c.latestFormType, amendmentNo: c.latestAmendmentNo }) ? 'an initial Schedule 13D'
    : c.latestAmendmentNo > 0 ? `Schedule 13D/A Amendment No. ${c.latestAmendmentNo}` : 'Schedule 13D/A';
  const blockedExhibits = detail.filings
    .flatMap((f) => f.exhibits)
    // A block may name an exhibit that its filing does not list.
    .filter((e) => BLOCKING_EXHIBIT_QUALITIES.has(e.parseQuality)).length || Number(c.exhibitWarnings.some((quality) => BLOCKING_EXHIBIT_QUALITIES.has(quality)));
  const reasons: string[] = [];
  if (c.uncertaintyState !== 'certain') {
    reasons.push(
      c.preXmlLegacyBase
        ? 'No XML-era initial Schedule 13D or full restatement establishes the base Item 4, so only incremental amendment text is shown.'
        : 'It is not certain which Item 4 text still applies, because of what an amendment says, the order of the filings, or copies of a filing that disagree, so only verified incremental text is shown.',
      ...(COPIES_DISAGREE.exec(detail.filings.at(-1)!.classificationReason) ?? []),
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

const FORM4_WITHHELD_REASON_TEXT: Readonly<Record<Form4WithheldReason, string>> = {
  unattributed_joint_filing:
    'A joint Form 4 filing reports a purchase that its ownership columns and footnotes do not tie to a single officer, so it is not counted.',
  withheld_ambiguous_amendment:
    'It is unclear what was purchased, or by whom. Either a Form 4/A amendment leaves open what it changes, because of its wording, the order of the filings, or an original that is missing or not the only one, or copies of a filing disagree. What this affects is not counted.',
};

/** The overview row a built 14d Form 4 cluster contributes to `/`. */
function form4ClusterOverviewItem(detail: Form4ClusterDetail, doubt: string | undefined): OverviewItem {
  const c = detail.cluster;
  const verified = c.status === 'verified';
  const officers = `${c.distinctOfficerCount} officer${c.distinctOfficerCount === 1 ? '' : 's'}`;
  const usd = `$${Math.round(c.totalUsd).toLocaleString('en-US')}`;
  const disagree = new Set(detail.trades.flatMap(({ statusReason }) => COPIES_DISAGREE.exec(statusReason) ?? []));
  const reasons = [...c.withheldReasons.map((reason) => FORM4_WITHHELD_REASON_TEXT[reason]), ...(doubt ? [doubt] : disagree)];
  return OverviewItemSchema.parse({
    id: `cluster-${c.clusterId}`,
    issuerCik: c.issuerCik,
    ticker: c.ticker,
    issuerName: c.issuerName,
    pillar: 'form4',
    headline: verified
      ? `Reported officer purchases (no plan indicated): ${officers} (${usd}) at ${c.issuerName}`
      : `Officer purchase cluster withheld for review at ${c.issuerName}${c.withheldTradeCount === 0 ? '' : `: ${c.withheldTradeCount} trade${c.withheldTradeCount === 1 ? '' : 's'} could not be verified`}`,
    filedAt: c.latestFilingDate,
    status: verified ? 'verified' : 'withheld',
    withheldReason: verified ? null : `${reasons.join(' ')} Review the filing on EDGAR.`,
    edgarUrl: c.latestEdgarUrl.startsWith('urn:activist-radar:sample:') ? null : c.latestEdgarUrl,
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
function form13fOverviewItems(cohort: Computed13fCohort): OverviewItem[] {
  const quarters = [...new Set(cohort.managers.map((m) => m.quarterLabel))].sort(comparePaths);
  const latest = quarters[quarters.length - 1];
  if (latest === undefined) return [];
  const managersByCik = new Map<string, Form13fManagerSummary>(
    cohort.managers.filter((m) => m.quarterLabel === latest).map((m) => [m.managerCik, m]),
  );
  function hasExactAcceptance(manager: Form13fManagerSummary): boolean {
    const filings = cohort.filingsByManagerQuarter.get(managerQuarterKey(manager.managerCik, manager.quarterLabel));
    return filings?.find((f) =>
      f.sourceUrl === manager.latestSourceUrl && f.edgarAcceptanceTime === manager.latestAcceptanceTime
    )?.timestampPrecision === 'acceptance_datetime';
  }

  function pairSource(a: Form13fManagerSummary, b: Form13fManagerSummary): Form13fManagerSummary {
    const exactA = hasExactAcceptance(a);
    const exactB = hasExactAcceptance(b);
    if (exactA && exactB) return Date.parse(b.latestAcceptanceTime) > Date.parse(a.latestAcceptanceTime) ? b : a;
    const dayA = a.latestAcceptanceTime.slice(0, 10);
    const dayB = b.latestAcceptanceTime.slice(0, 10);
    if (dayA !== dayB) return dayB > dayA ? b : a;
    // A synthetic clock cannot establish same-day order. Cite the exact observation when available.
    return exactB ? b : a;
  }

  const items: OverviewItem[] = [];
  for (const edge of cohort.edgesAll.filter((e: Form13fOverlapEdgeSummary) => e.quarterLabel === latest)) {
    const top = edge.sharedHoldings[0]!;
    const a = managersByCik.get(edge.managerACik)!;
    const b = managersByCik.get(edge.managerBCik)!;
    const source = pairSource(a, b);
    items.push(
      OverviewItemSchema.parse({
        id: `13f:edge:${edge.edgeId}`,
        issuerCik: top.issuerCik ?? edge.managerACik,
        ticker: top.ticker,
        issuerName: top.issuerName,
        pillar: '13f',
        headline: `${shortManagerName(edge.managerAName)} and ${shortManagerName(edge.managerBName)} overlap ${pct1(edge.overlapPct)} across ${edge.sharedHoldingCount} shared holding${edge.sharedHoldingCount === 1 ? '' : 's'} (${latest} 13F)`,
        filedAt: source.latestAcceptanceTime.slice(0, 10),
        status: 'verified',
        withheldReason: null,
        edgarUrl: source.latestSourceUrl,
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
        filedAt: m.latestAcceptanceTime.slice(0, 10),
        status: 'withheld',
        withheldReason: m.withheldReason,
        edgarUrl: m.latestSourceUrl,
      }),
    );
  }
  return items;
}

/** Built campaigns, the default 14d Form 4 clusters, latest-quarter 13F overlap edges and withheld managers. */
const deriveOverviewItems = (campaigns: ReadonlyArray<CampaignDetail>, form4: Form4ClusterBuild, form13f: Computed13fCohort): OverviewItem[] =>
  [...campaigns.map(campaignOverviewItem), ...form4.clustersByWindow['14d'].map((detail) => form4ClusterOverviewItem(detail, form4.doubts.get(detail.cluster.clusterId))), ...form13fOverviewItems(form13f)].sort(compareItems);

// ---------------------------------------------------------------------------
// Postgres / PGlite batched release writer
// ---------------------------------------------------------------------------

type SqlRowValue = string | number | boolean | null;

interface ReleaseRowsContent {
  releaseId: string;
  items: OverviewItem[];
  campaigns: CampaignDetail[];
  form4: Form4ClusterBuild;
  form13f: Computed13fCohort;
}

const INSERT_CHUNK_SIZE = 200;

async function insertBatch(
  conn: SqlExecutor,
  table: string,
  columns: ReadonlyArray<string>,
  rows: ReadonlyArray<ReadonlyArray<SqlRowValue>>,
): Promise<void> {
  if (rows.length === 0) return;
  const colCount = columns.length;
  const maxRows = Math.max(1, Math.min(INSERT_CHUNK_SIZE, Math.floor(60_000 / colCount)));
  const colList = columns.join(', ');
  for (let offset = 0; offset < rows.length; offset += maxRows) {
    const chunk = rows.slice(offset, offset + maxRows);
    const params: SqlRowValue[] = [];
    const valueTuples: string[] = [];
    let paramIndex = 1;
    for (const row of chunk) {
      const placeholders: string[] = [];
      for (const value of row) {
        placeholders.push(`$${paramIndex++}`);
        params.push(value);
      }
      valueTuples.push(`(${placeholders.join(', ')})`);
    }
    await conn.query(
      `INSERT INTO activist_radar.${table} (${colList}) VALUES ${valueTuples.join(', ')}`,
      params,
    );
  }
}

async function writeReleaseRows(conn: SqlExecutor, content: ReleaseRowsContent): Promise<void> {
  const { releaseId } = content;

  const campaignRows: SqlRowValue[][] = [];
  const extractionRows: SqlRowValue[][] = [];
  const filingRows: SqlRowValue[][] = [];
  const personRows: SqlRowValue[][] = [];
  const exhibitRows: SqlRowValue[][] = [];
  const paragraphRows: SqlRowValue[][] = [];
  const transitionRows: SqlRowValue[][] = [];

  for (const detail of content.campaigns) {
    const c = detail.campaign;
    const key = c.campaignKey;
    campaignRows.push([
      releaseId,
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
    extractionRows.push([
      releaseId,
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
      filingRows.push([
        releaseId,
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
        personRows.push([
          releaseId,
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
        exhibitRows.push([
          releaseId,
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
      paragraphRows.push([
        releaseId,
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
      transitionRows.push([
        releaseId,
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

  await insertBatch(
    conn,
    'campaigns_13d',
    [
      'release_id', 'campaign_key', 'issuer_cik', 'ticker', 'issuer_name', 'lead_reporting_group_key',
      'lead_activist_name', 'latest_form_type', 'latest_amendment_no', 'latest_filing_date',
      'latest_acceptance_time', 'filing_count', 'exhibit_count', 'has_13g_switch', 'pre_xml_legacy_base',
      'uncertainty_state', 'extraction_scope', 'exhibit_warnings_json', 'resolved_exhibits_digest',
      'latest_edgar_url', 'extraction_status', 'catalyst_count',
    ],
    campaignRows,
  );
  await insertBatch(
    conn,
    'campaign_extractions_13d',
    [
      'release_id', 'campaign_key', 'status', 'cache_key', 'ai_profile', 'provider', 'model_id',
      'extracted_at', 'catalysts_json', 'withheld_reason',
    ],
    extractionRows,
  );
  await insertBatch(
    conn,
    'campaign_filings_13d',
    [
      'release_id', 'campaign_key', 'accession', 'filing_order', 'form_type', 'amendment_no',
      'filing_date', 'edgar_acceptance_time', 'previously_filed_flag', 'item4_text',
      'classification_branch', 'classification_reason', 'resolved_target_paragraph_id',
      'uncertainty_state_after', 'extraction_scope_after', 'edgar_url',
    ],
    filingRows,
  );
  await insertBatch(
    conn,
    'campaign_reporting_persons_13d',
    [
      'release_id', 'campaign_key', 'accession', 'row_index', 'name', 'cik',
      'aggregate_amount_beneficially_owned', 'percent_of_class', 'sole_voting_power',
      'shared_voting_power', 'sole_dispositive_power', 'shared_dispositive_power',
      'type_of_reporting_person_json',
    ],
    personRows,
  );
  await insertBatch(
    conn,
    'campaign_exhibits_13d',
    [
      'release_id', 'campaign_key', 'accession', 'exhibit_index', 'sequence', 'doc_type', 'filename',
      'description', 'edgar_url', 'kind', 'parse_quality', 'parse_state', 'total_pages',
      'unresolved_scanned_pages_json', 'complex_fallback_pages_json', 'block_count', 'error_message',
    ],
    exhibitRows,
  );
  await insertBatch(
    conn,
    'campaign_paragraphs_13d',
    [
      'release_id', 'id', 'campaign_key', 'filing_accession', 'history_order', 'exhibit_seq',
      'page_num', 'block_index', 'source_kind', 'text', 'text_sha256', 'state',
      'superseded_by_accession', 'parse_quality', 'edgar_url',
    ],
    paragraphRows,
  );
  await insertBatch(
    conn,
    'campaign_transitions_13d',
    [
      'release_id', 'campaign_key', 'transition_order', 'accession', 'form_type', 'amendment_no',
      'filing_date', 'edgar_acceptance_time', 'classification_branch', 'classification_reason',
      'resolved_target_paragraph_id', 'uncertainty_state_before', 'uncertainty_state_after',
      'extraction_scope_after', 'added_paragraph_ids_json', 'superseded_paragraph_ids_json',
    ],
    transitionRows,
  );

  // Form 4
  const form4TradeRows: SqlRowValue[][] = content.form4.trades.map((t) => [
    releaseId,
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
  const form4RecRows: SqlRowValue[][] = content.form4.reconciliations.map((r) => [
    releaseId,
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
  const clusterRows: SqlRowValue[][] = [];
  const clusterOfficerRows: SqlRowValue[][] = [];
  const clusterTradeRows: SqlRowValue[][] = [];
  const clusterRecRows: SqlRowValue[][] = [];
  for (const window of CLUSTER_WINDOWS) {
    for (const detail of content.form4.clustersByWindow[window]) {
      const c = detail.cluster;
      clusterRows.push([
        releaseId,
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
        clusterOfficerRows.push([
          releaseId,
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
        clusterTradeRows.push([releaseId, c.clusterId, tradeOrder, t.tradeId]);
      }
      for (const [recOrder, r] of detail.reconciliations.entries()) {
        clusterRecRows.push([releaseId, c.clusterId, recOrder, r.id]);
      }
    }
  }

  await insertBatch(
    conn,
    'form4_trades',
    [
      'release_id', 'trade_id', 'accession', 'form_type', 'issuer_cik', 'issuer_name', 'ticker',
      'filing_date', 'edgar_acceptance_time', 'timestamp_precision', 'trans_date', 'trans_code',
      'shares', 'price_per_share', 'total_usd', 'plan_status', 'trade_status', 'status_reason',
      'officer_cik', 'officer_name', 'officer_relationships_json', 'officer_title', 'is_joint_filing',
      'direct_or_indirect', 'nature_of_ownership', 'footnote_verified_open_market',
      'open_market_evidence', 'reconciliation_action', 'reconciliation_note',
      'superseded_by_accession', 'edgar_url',
    ],
    form4TradeRows,
  );
  await insertBatch(
    conn,
    'form4_reconciliations',
    [
      'release_id', 'id', 'amendment_accession', 'original_accession', 'issuer_cik',
      'date_of_orig_sub', 'owner_set_key', 'amendment_line_id', 'target_line_id', 'action',
      'evidence_text', 'reason',
    ],
    form4RecRows,
  );
  await insertBatch(
    conn,
    'form4_clusters',
    [
      'release_id', 'cluster_id', 'issuer_cik', 'ticker', 'issuer_name', 'window_key',
      'window_start_date', 'window_end_date', 'as_of_acceptance_time', 'status',
      'distinct_officer_count', 'total_purchase_count', 'total_shares', 'total_usd',
      'officer_titles_json', 'footnote_verified_open_market', 'open_market_verified_count',
      'withheld_trade_count', 'withheld_reasons_json', 'amendment_reconciled_count',
      'latest_filing_date', 'latest_acceptance_time', 'latest_edgar_url',
    ],
    clusterRows,
  );
  await insertBatch(
    conn,
    'form4_cluster_officers',
    [
      'release_id', 'cluster_id', 'officer_order', 'officer_cik', 'officer_name',
      'officer_relationships_json', 'officer_title', 'trade_count', 'total_shares', 'total_usd',
      'avg_price_per_share', 'first_trans_date', 'last_trans_date', 'meets_buyer_threshold',
      'footnote_verified_open_market', 'latest_edgar_url',
    ],
    clusterOfficerRows,
  );
  await insertBatch(
    conn,
    'form4_cluster_trades',
    ['release_id', 'cluster_id', 'trade_order', 'trade_id'],
    clusterTradeRows,
  );
  await insertBatch(
    conn,
    'form4_cluster_reconciliations',
    ['release_id', 'cluster_id', 'rec_order', 'reconciliation_id'],
    clusterRecRows,
  );

  // Form 13F
  const managerRows: SqlRowValue[][] = [];
  const f13FilingRows: SqlRowValue[][] = [];
  const positionRows: SqlRowValue[][] = [];
  for (const m of content.form13f.managers) {
    const key = managerQuarterKey(m.managerCik, m.quarterLabel);
    managerRows.push([
      releaseId,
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
    for (const [filingOrder, f] of (content.form13f.filingsByManagerQuarter.get(key) ?? []).entries()) {
      f13FilingRows.push([
        releaseId,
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
    for (const [positionOrder, p] of (content.form13f.positionsByManagerQuarter.get(key) ?? []).entries()) {
      positionRows.push([
        releaseId,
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
  const edgeRows: SqlRowValue[][] = [];
  for (const [commonStockOnly, edges] of [
    [false, content.form13f.edgesAll],
    [true, content.form13f.edgesCommonStock],
  ] as const) {
    for (const [edgeOrder, e] of edges.entries()) {
      edgeRows.push([
        releaseId,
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

  await insertBatch(
    conn,
    'form13f_managers',
    [
      'release_id', 'manager_cik', 'quarter_label', 'manager_name', 'period_of_report', 'status',
      'coverage_status', 'sequence_status', 'reported_non_option_share_value', 'position_count_n',
      'mapped_position_count', 'unmapped_weight_pct', 'latest_acceptance_time', 'latest_source_url',
      'prior_quarter_label', 'prior_status', 'withheld_reason',
    ],
    managerRows,
  );
  await insertBatch(
    conn,
    'form13f_filings',
    [
      'release_id', 'manager_cik', 'quarter_label', 'accession_number', 'filing_order', 'form_type',
      'report_type', 'amendment_no', 'amendment_type', 'is_confidential_omitted',
      'edgar_acceptance_time', 'timestamp_precision', 'unit_status', 'unit_multiplier',
      'denominator_status', 'table_entry_total', 'table_value_total', 'row_count', 'contributing',
      'source_url',
    ],
    f13FilingRows,
  );
  await insertBatch(
    conn,
    'form13f_positions',
    [
      'release_id', 'manager_cik', 'quarter_label', 'position_key', 'position_order', 'security_id',
      'mapped', 'issuer_cik', 'ticker', 'issuer_name', 'security_type', 'shares',
      'normalized_value_usd', 'weight_pct', 'pinned_denominator_usd', 'pinned_position_count_n',
      'conviction_score_raw', 'conviction_rank', 'delta_status', 'share_delta_pct',
      'weight_delta_bps', 'split_factor_applied', 'comparison_prior_quarter', 'latest_source_url',
    ],
    positionRows,
  );
  await insertBatch(
    conn,
    'form13f_overlap_edges',
    [
      'release_id', 'edge_id', 'common_stock_only', 'edge_order', 'period_of_report',
      'quarter_label', 'manager_a_cik', 'manager_a_name', 'manager_b_cik', 'manager_b_name',
      'overlap_pct', 'shared_holding_count', 'shared_holdings_json', 'manager_a_denominator_usd',
      'manager_b_denominator_usd', 'manager_a_position_count_n', 'manager_b_position_count_n',
      'manager_a_source_url', 'manager_b_source_url',
    ],
    edgeRows,
  );

  // Overview
  const overviewRows: SqlRowValue[][] = content.items.map((item) => [
    releaseId,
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
  await insertBatch(
    conn,
    'overview_items',
    [
      'release_id', 'id', 'issuer_cik', 'ticker', 'issuer_name', 'pillar', 'headline', 'filed_at',
      'status', 'withheld_reason', 'edgar_url',
    ],
    overviewRows,
  );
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

/**
 * Deletes every release row except `keep`, and lists the directories to remove once that has committed. Call it in a fenced
 * transaction, so a release that another process publishes later is never listed. A directory counts only when its name was
 * once reserved as a release ID, so other directories stay.
 */
async function deleteReleases(conn: SqlExecutor, releasesDir: string, keep: string[]): Promise<{ ids: string[]; dirs: string[] }> {
  const deleted = await conn.query<{ release_id: string }>(
    'DELETE FROM activist_radar.releases WHERE release_id <> ALL($1::TEXT[]) RETURNING release_id', [keep]);
  // The local copies are optional, so an unreadable directory must not undo the delete.
  const entries = await readdir(releasesDir, { withFileTypes: true }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn(`[build] listing old release directories failed: ${(error as Error).message}`);
    return [];
  });
  const names = entries.filter((entry) => entry.isDirectory() && entry.name !== PGLITE_DIR_NAME && !keep.includes(entry.name)).map((entry) => entry.name);
  const known = names.length === 0 ? [] : await conn.query<{ release_id: string }>(
    'SELECT release_id FROM activist_radar.release_reservations WHERE release_id = ANY($1::TEXT[])', [names]);
  const sorted = (rows: Array<{ release_id: string }>) => rows.map((row) => row.release_id).sort();
  return { ids: sorted(deleted), dirs: sorted(known).filter(isValidReleaseId) };
}

/** Returns the directories it removed, and warns about the rest. */
async function removeReleaseDirs(releasesDir: string, releaseIds: string[]): Promise<string[]> {
  const removed: string[] = [];
  for (const releaseId of releaseIds) {
    try {
      await rm(join(releasesDir, releaseId), { recursive: true, force: true });
      removed.push(releaseId);
    } catch (error) {
      console.warn(`[build] removing the old release directory ${releaseId} failed: ${(error as Error).message}`);
    }
  }
  return removed;
}

async function readReservedReleaseIds(releasesDir: string, options?: DbLocationOptions): Promise<Set<string>> {
  const reserved = new Set<string>();
  if (canOpenDb(releasesDir, options)) {
    const db = await openDatabase({ databaseUrl: options?.databaseUrl, releasesDir });
    try {
      const rows = await db.withConnection((conn) =>
        conn.query<{ release_id: string }>('SELECT release_id FROM activist_radar.release_reservations'),
      );
      for (const row of rows) reserved.add(row.release_id);
    } finally {
      await db.close();
    }
  }
  const entries = await readdir(releasesDir, { withFileTypes: true }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  });
  for (const entry of entries) {
    if (entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== PGLITE_DIR_NAME && isValidReleaseId(entry.name)) {
      reserved.add(entry.name);
    }
  }
  return reserved;
}

/** A change indicates possible intervening publication. Reservations do not establish a commit. */
export async function releaseReservationFingerprint(
  releasesDir: string,
  attemptId: string,
  options?: DbLocationOptions,
): Promise<string> {
  const reserved = await readReservedReleaseIds(releasesDir, options);
  reserved.delete(attemptId);
  return sha256Buffer(Buffer.from(JSON.stringify([...reserved].sort())));
}
