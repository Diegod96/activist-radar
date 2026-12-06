/**
 * `pnpm build`: deterministic, offline release builder.
 *
 * Under the OS-held build lock it freezes the input inventory (or verifies a prior
 * manifest's inventory byte-for-byte), writes an immutable `releases/<releaseId>/radar.duckdb`
 * plus `manifest.json`, atomically swaps `releases/current.json`, then prunes to the current
 * release + 1 prior. Nothing before the swap touches `current.json` or older releases.
 * No LLM calls happen here: extraction sidecars are read as data.
 */
import { DuckDBInstance } from '@duckdb/node-api';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, open, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  CurrentReleasePointerSchema,
  EvidenceStatusSchema,
  OverviewItemSchema,
  ReleaseManifestSchema,
  type CurrentReleasePointer,
  type ManifestInput,
  type ManifestInputKind,
  type OverviewItem,
  type ReleaseManifest,
} from '../shared/contracts.ts';
import { canonicalJson, sha256Buffer, sha256File } from '../shared/hash.ts';
import { acquireBuildLock } from './lock.ts';

export const SCHEMA_VERSION = 'phase0.1';
export const RELEASES_DIR_NAME = 'releases';
export const CURRENT_POINTER_FILE = 'current.json';
export const RELEASE_DB_FILE = 'radar.duckdb';
export const MANIFEST_FILE = 'manifest.json';
const RELEASE_HISTORY_FILE = '.release-history.json';
/** Releases kept on disk after a publish: current + 1 prior. */
export const RETAINED_RELEASE_COUNT = 2;

const RELEASE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const INIT_SQL_URL = new URL('../../sql/00_staging/01_init.sql', import.meta.url);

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

export interface BuildReleaseOptions {
  dataDir: string;
  releaseId?: string;
  builtAt?: string;
  activeAiProfile?: string | null;
  fromManifestPath?: string;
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
  const releasesDir = releasesDirFor(dataDir);
  if (options.releaseId !== undefined && !isValidReleaseId(options.releaseId)) {
    throw new Error(`Invalid releaseId ${JSON.stringify(options.releaseId)}: use letters, digits, '.', '_' or '-'`);
  }
  const builtAt = options.builtAt ?? new Date().toISOString();

  const lock = await acquireBuildLock(releasesDir);
  try {
    await options.onLockAcquired?.();

    const selection = options.fromManifestPath
      ? await verifyManifestSelection(dataDir, options.fromManifestPath)
      : await scanInputs(dataDir, options.activeAiProfile ?? null);
    const items = deriveOverviewItems(selection);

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
      });
      manifest = ReleaseManifestSchema.parse({
        releaseId,
        builtAt,
        schemaVersion: SCHEMA_VERSION,
        activeAiProfile: selection.activeAiProfile,
        inputs: selection.inputs,
        stats,
      });
      await writeFileDurable(join(releaseDir, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);

      await options.onBeforeCommit?.();

      previous = await readCurrentPointer(releasesDir);
      const pointer = CurrentReleasePointerSchema.parse({
        releaseId,
        builtAt,
        previousReleaseId: previous?.releaseId ?? null,
      });
      await writeFileAtomic(join(releasesDir, CURRENT_POINTER_FILE), `${JSON.stringify(pointer, null, 2)}\n`);
      committed = true;
    } finally {
      if (!committed) await rm(releaseDir, { recursive: true, force: true }).catch(() => undefined);
    }

    await pruneReleases(releasesDir, [releaseId, previous?.releaseId]).catch((error: unknown) => {
      console.warn(`[build] pruning old releases failed: ${(error as Error).message}`);
    });
    return manifest;
  } finally {
    await lock.release();
  }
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

async function scanInputs(dataDir: string, activeAiProfile: string | null): Promise<InputSelection> {
  const candidates: Array<{ path: string; kind: ManifestInputKind }> = [];
  for (const root of INPUT_ROOTS) {
    for (const path of await listFiles(join(dataDir, ...root.dir.split('/')), root.dir)) {
      candidates.push({ path, kind: root.kind });
    }
  }
  candidates.sort((a, b) => comparePaths(a.path, b.path));

  const inputs: ManifestInput[] = [];
  const contents = new Map<string, Buffer>();
  for (const candidate of candidates) {
    const absPath = join(dataDir, ...candidate.path.split('/'));
    if (candidate.kind === 'extraction') {
      if (activeAiProfile === null) continue;
      const data = await readFile(absPath);
      if (!sidecarMatchesProfile(candidate.path, data, activeAiProfile)) continue;
      contents.set(candidate.path, data);
      inputs.push({ ...candidate, sha256: sha256Buffer(data), bytes: data.length });
    } else if (isOverviewItemsInput(candidate)) {
      const data = await readFile(absPath);
      contents.set(candidate.path, data);
      inputs.push({ ...candidate, sha256: sha256Buffer(data), bytes: data.length });
    } else {
      const [sha256, info] = await Promise.all([sha256File(absPath), stat(absPath)]);
      inputs.push({ ...candidate, sha256, bytes: info.size });
    }
  }
  return { activeAiProfile, inputs, contents };
}

function isSafeRelativePath(path: string): boolean {
  if (path.startsWith('/') || path.includes('\\') || /^[A-Za-z]:/.test(path)) return false;
  return path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

/** Verifies every manifest input (existence, size, SHA-256) before any SQL runs. */
async function verifyManifestSelection(dataDir: string, manifestPath: string): Promise<InputSelection> {
  let manifest: ReleaseManifest;
  try {
    manifest = ReleaseManifestSchema.parse(JSON.parse(await readFile(manifestPath, 'utf8')));
  } catch (error) {
    throw new ManifestVerificationError(manifestPath, [`cannot read manifest: ${(error as Error).message}`]);
  }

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
    if (input.kind !== 'extraction' && !isOverviewItemsInput(input)) continue;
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

function deriveOverviewItems(selection: InputSelection): OverviewItem[] {
  const byId = new Map<string, OverviewItem>();
  // Inputs are path-sorted, so a later file deterministically overrides an earlier one.
  for (const input of selection.inputs) {
    if (!isOverviewItemsInput(input)) continue;
    const data = selection.contents.get(input.path);
    if (!data) throw new Error(`Build input ${input.path} was not loaded`);
    for (const item of parseJsonInput(input.path, data, z.array(OverviewItemSchema))) byId.set(item.id, item);
  }
  for (const input of selection.inputs) {
    if (input.kind !== 'extraction') continue;
    const data = selection.contents.get(input.path);
    if (!data) throw new Error(`Build input ${input.path} was not loaded`);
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
}

async function writeReleaseDatabase(dbPath: string, content: ReleaseDbContent): Promise<ReleaseManifest['stats']> {
  const initSql = await readFile(fileURLToPath(INIT_SQL_URL), 'utf8');
  const instance = await DuckDBInstance.create(dbPath);
  let stats: ReleaseManifest['stats'];
  try {
    const conn = await instance.connect();
    try {
      await conn.run(initSql);
      await conn.run('BEGIN TRANSACTION');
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

/**
 * Permanently reserves `releaseId` under the writer lock so pruned release IDs can never be
 * reused and silently alias an older cached snapshot in readers.
 */
async function reserveReleaseId(releasesDir: string, releaseId: string): Promise<void> {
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
  if (reserved.has(releaseId)) {
    throw new Error(`Release ID ${JSON.stringify(releaseId)} has already been used and cannot be reused`);
  }
  reserved.add(releaseId);
  await writeFileAtomic(historyPath, `${JSON.stringify([...reserved].sort(), null, 2)}\n`);
}
