import { existsSync } from 'node:fs';
import { link, lstat, mkdir, open, readFile, readdir, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { canOpenDb, CURRENT_POINTER_FILE, isValidReleaseId, MANIFEST_FILE, readCurrentPointer, readReleaseManifest, releaseReservationFingerprint, releasesDirFor } from '../db/builder.ts';
import { acquireBuildLock, commitLiveInput } from '../db/lock.ts';
import { openDatabase, PGLITE_DIR_NAME } from '../db/pg-client.ts';
import { PublicationError } from '../db/publication.ts';
import { writeRefreshStatus, type RefreshStatusRecord } from '../db/refresh-operations.ts';
import { CurrentReleasePointerSchema } from '../shared/contracts.ts';
import { canonicalJson, sha256File } from '../shared/hash.ts';

export const REFRESH_STATUS_FILE = 'refresh-status.json';
const JOURNAL_FILE = '.promotion.json';
const PromotionSchema = z.object({
  version: z.literal(1),
  phase: z.enum(['promoting', 'publication_intent']),
  releaseId: z.string().regex(/^refresh-[0-9a-f-]{36}$/),
  paths: z.array(z.string().refine((value) => /^(raw|cache)\//.test(value)
    && value.split('/').every((part) => part && !part.startsWith('.') && !part.includes('\\')))),
  baseline: z.object({
    pointer: CurrentReleasePointerSchema.nullable(),
    reservations: z.string().regex(/^[a-f0-9]{64}$/),
  }),
});
type PromotionJournal = z.infer<typeof PromotionSchema>;

export async function optional<T>(operation: Promise<T>): Promise<T | null> {
  try {
    return await operation;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * Refuses work that has no publication reservation when the database would refuse its commit anyway. Call it before changing
 * anything, under the refresh or build lock: every publication step holds both, so the answer stays true.
 * `prepare` means that the caller may finish a release but not commit it. Only a caller that can do that gets this answer.
 */
export async function assertUnreservedWorkAllowed(
  releasesDir: string, databaseUrl?: string, { canPrepare = false } = {},
): Promise<'commit' | 'prepare'> {
  const blocked = (reason: string) => new PublicationError('blocked', reason);
  if (!canOpenDb(releasesDir, { databaseUrl })) return 'commit';
  const localDir = join(releasesDir, PGLITE_DIR_NAME);
  // Opening it would put a blank, unprotected database in its place.
  if (!databaseUrl?.trim() && !existsSync(join(localDir, 'PG_VERSION'))) {
    throw blocked(`The local database in ${localDir} is incomplete. Restore it, or remove the directory if it never held a release.`);
  }
  const db = await openDatabase({ databaseUrl, releasesDir });
  try {
    const [state] = await db.withConnection((conn) => conn.query<{
      mode: string; frozen_reason: string | null; restore_id: string | null; pending: string | null; denied: string | null;
    }>(`
      SELECT c.mode, c.frozen_reason, c.restore_id, (SELECT state FROM activist_radar.publication_slot) AS pending,
        (SELECT d.release_id FROM activist_radar.release_denials d
          JOIN activist_radar.served_pointer s ON s.current_release_id = d.release_id) AS denied
      FROM activist_radar.publication_control c`));
    if (!state) throw blocked('The publication control state is missing, or this login may not read it once protection is on. See docs/permissions.md.');
    if (state.frozen_reason !== null) throw blocked(`Publication writes are frozen: ${state.frozen_reason}`);
    // Never admitted, so the unprotected flow still applies.
    if (state.mode === 'legacy') return 'commit';
    if (state.restore_id === null) throw blocked('Protected reads are closed until a verified restore opens them.');
    if (state.pending !== null) throw blocked(`Another publication is pending (${state.pending}). Settle it first.`);
    // Also past a withdrawn release: a new one is how the site comes back.
    if (canPrepare) return 'prepare';
    if (state.denied !== null) throw blocked(`The served release ${state.denied} was denied.`);
    throw blocked('This database only accepts reserved publications. A refresh can prepare one when DIRECT_URL and the R2 settings are set.');
  } finally {
    await db.close();
  }
}

export async function collectFiles(dataDir: string, prefix: string): Promise<string[]> {
  const entries = await optional(readdir(join(dataDir, prefix), { withFileTypes: true }));
  const paths: string[] = [];
  for (const entry of entries ?? []) {
    if (entry.name.startsWith('.')) continue;
    const path = `${prefix}/${entry.name}`;
    if (entry.isDirectory()) paths.push(...await collectFiles(dataDir, path));
    else if (entry.isFile()) paths.push(path);
  }
  return paths;
}

export async function linkFiles(source: string, dest: string, paths: string[]): Promise<void> {
  for (const relativePath of paths) {
    const target = join(dest, relativePath);
    await mkdir(dirname(target), { recursive: true });
    try {
      await link(join(source, relativePath), target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
}

/** Parse-cache keys identify parser inputs, but a published artifact also freezes volatile metadata. */
export async function freezeParsedExhibits(stageDir: string): Promise<void> {
  for (const path of await collectFiles(stageDir, 'cache/parsed-exhibits')) {
    const artifact = join(stageDir, path);
    const sha256 = await sha256File(artifact);
    await rename(artifact, `${artifact.slice(0, -'.json'.length)}-${sha256}.json`);
  }
}

export async function syncDirectory(path: string): Promise<void> {
  const dir = await open(path, 'r');
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}

async function writeAtomic(path: string, data: string): Promise<void> {
  const tmpPath = join(dirname(path), `.refresh-${randomUUID()}.tmp`);
  try {
    const file = await open(tmpPath, 'wx');
    try {
      await file.writeFile(data);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(tmpPath, path);
  } finally {
    await rm(tmpPath, { force: true }).catch(() => undefined);
  }
}

async function publicationState(
  releasesDir: string,
  releaseId: string,
  databaseUrl?: string,
): Promise<PromotionJournal['baseline']> {
  const pointer = await readCurrentPointer(releasesDir, { databaseUrl });
  if (!pointer && await optional(lstat(join(releasesDir, CURRENT_POINTER_FILE)))) {
    throw new Error('Invalid release pointer');
  }
  if (pointer && (!isValidReleaseId(pointer.releaseId) || (pointer.previousReleaseId != null && !isValidReleaseId(pointer.previousReleaseId)))) {
    throw new Error('Invalid release pointer');
  }
  return { pointer, reservations: await releaseReservationFingerprint(releasesDir, releaseId, { databaseUrl }) };
}

async function writeJournal(stageDir: string, journal: PromotionJournal): Promise<void> {
  await writeAtomic(join(stageDir, JOURNAL_FILE), JSON.stringify(journal));
  await syncDirectory(stageDir);
}

async function readJournal(stageDir: string): Promise<PromotionJournal | null> {
  const raw = await optional(readFile(join(stageDir, JOURNAL_FILE), 'utf8'));
  if (raw === null) return null;
  try {
    return PromotionSchema.parse(JSON.parse(raw));
  } catch {
    // A legacy or invalid journal cannot prove that its live input links are disposable.
    return null;
  }
}

/** Called under the publication lock, before any newly promoted paths become visible. */
export async function promoteAttempt(
  stageDir: string,
  dataDir: string,
  releaseId: string,
  inputs: string[],
  databaseUrl?: string,
): Promise<void> {
  const missing: string[] = [];
  for (const path of inputs) {
    if (await optional(lstat(join(dataDir, path))) === null) missing.push(path);
  }
  const baseline = await publicationState(releasesDirFor(dataDir), releaseId, databaseUrl);
  const journal = PromotionSchema.parse({ version: 1, phase: 'promoting', releaseId, paths: missing, baseline });
  await writeJournal(stageDir, journal);
  await linkFiles(stageDir, dataDir, journal.paths);
  const dirs = new Set<string>();
  for (const path of journal.paths) {
    for (let dir = dirname(path); dir !== '.'; dir = dirname(dir)) dirs.add(join(dataDir, dir));
  }
  if (dirs.size > 0) dirs.add(dataDir);
  for (const dir of dirs) await syncDirectory(dir);
}

/** Durable even if the release directory is later pruned after a rollback. */
export async function markPublicationIntent(stageDir: string, releaseId: string): Promise<void> {
  const journal = await readJournal(stageDir);
  if (journal?.releaseId !== releaseId || journal.phase !== 'promoting') throw new Error('Missing promotion journal');
  await writeJournal(stageDir, { ...journal, phase: 'publication_intent' });
}

async function removablePaths(releasesDir: string, journal: PromotionJournal, databaseUrl?: string): Promise<string[]> {
  try {
    // Another publisher may have adopted our inputs and then been rolled back or pruned.
    const state = await publicationState(releasesDir, journal.releaseId, databaseUrl);
    if (canonicalJson(state) !== canonicalJson(journal.baseline)) return [];
    if (await optional(lstat(join(releasesDir, journal.releaseId, MANIFEST_FILE)))) return [];
    if (await readReleaseManifest(releasesDir, journal.releaseId, { databaseUrl })) return [];
    const protectedPaths = new Set<string>();
    for (const releaseId of new Set([state.pointer?.releaseId, state.pointer?.previousReleaseId])) {
      if (releaseId == null) continue;
      const manifest = await readReleaseManifest(releasesDir, releaseId, { databaseUrl });
      if (manifest?.releaseId !== releaseId) return [];
      for (const input of manifest.inputs) protectedPaths.add(input.path);
    }
    return journal.paths.filter((path) => !protectedPaths.has(path));
  } catch {
    // Missing or unreadable publication evidence leaves the live links in place.
    return [];
  }
}

/** The caller holds the outer refresh lock. Only proven unpublished links are removed. */
export async function cleanAttempt(stageDir: string, dataDir: string, databaseUrl?: string): Promise<void> {
  const journal = await readJournal(stageDir);
  if (journal?.phase === 'promoting' && journal.paths.length > 0) {
    const releasesDir = releasesDirFor(dataDir);
    const lock = await acquireBuildLock(releasesDir, { databaseUrl });
    try {
      const paths = await removablePaths(releasesDir, journal, databaseUrl);
      // An ingest rename must not replace a link between the inode check and unlink.
      if (paths.length) await commitLiveInput(releasesDir, async () => {
        for (const path of paths) {
          const dest = join(dataDir, path);
          const destStat = await optional(lstat(dest, { bigint: true }));
          const stagedStat = await optional(lstat(join(stageDir, path), { bigint: true }));
          if (destStat?.isFile() && stagedStat && destStat.dev === stagedStat.dev && destStat.ino === stagedStat.ino) await rm(dest);
        }
      });
    } finally {
      await lock.release();
    }
  }
  await rm(stageDir, { recursive: true, force: true });
}

export async function checkStatusPath(releasesDir: string): Promise<void> {
  const existing = await optional(lstat(join(releasesDir, REFRESH_STATUS_FILE)));
  if (existing && !existing.isFile()) throw new Error('Invalid refresh status file');
  // Fail before ingestion/publication if the volume cannot persist an attempt result.
  const path = join(releasesDir, `.refresh-${randomUUID()}.tmp`);
  const file = await open(path, 'wx');
  try {
    await file.close();
  } finally {
    await rm(path, { force: true });
  }
}

export async function writeStatus(
  releasesDir: string,
  result: RefreshStatusRecord | object,
  options?: { dataDir?: string; databaseUrl?: string },
): Promise<void> {
  await writeAtomic(join(releasesDir, REFRESH_STATUS_FILE), `${JSON.stringify(result)}\n`);
  await syncDirectory(releasesDir).catch(() => undefined);
  const candidate = result as Partial<RefreshStatusRecord>;
  if (
    (candidate.status === 'success' || candidate.status === 'failed') &&
    typeof candidate.stage === 'string' &&
    typeof candidate.completedAt === 'string'
  ) {
    await writeRefreshStatus(
      { dataDir: options?.dataDir ?? dirname(releasesDir), databaseUrl: options?.databaseUrl },
      candidate as RefreshStatusRecord,
    );
  }
}
