/** Proves that object storage alone can restore a release. Contract: `FreshReleaseVerifier` in src/shared/publication.ts. */
import { createHash } from 'node:crypto';
import { checkArchiveCoverage } from '../cli/refresh-inputs.ts';
import { archiveWindow, CheckpointSchema, contiguousThroughQuarter, dateWindow, isoDay, type Checkpoint } from '../cli/refresh-state.ts';
import { isValidReleaseId } from '../db/builder.ts';
import { releaseRef } from '../db/publication.ts';
import { ReleaseManifestSchema, type ManifestInput, type ReleaseManifest } from '../shared/contracts.ts';
import { canonicalJson, sha256Buffer } from '../shared/hash.ts';
import { CorruptReleaseError, type FreshReleaseVerifier, type StoredRelease } from '../shared/publication.ts';
import { assertConcurrency, assertInputPaths, forEachBounded, inputObjectKey, type R2ObjectStore } from './r2-sync.ts';

export interface ReleaseVerifierOptions {
  /** Parallel downloads. Default 2. */
  concurrency?: number;
}

export function createFreshReleaseVerifier(store: R2ObjectStore, { concurrency = 2 }: ReleaseVerifierOptions = {}): FreshReleaseVerifier {
  assertConcurrency(concurrency);
  return async (release, downloaded = new Map()) => {
    const manifest = checkManifest(release.manifest);
    checkCheckpoint(release.checkpoint ?? null, manifest);
    // Before any request.
    const objects = distinctObjects(manifest.inputs);
    const prove = async (input: StoredObject, signal?: AbortSignal) => {
      const bytes = downloaded.get(input.sha256) ?? await download(store, input, signal);
      if (bytes !== input.bytes) throw mismatch(input);
      downloaded.set(input.sha256, bytes);
    };
    for (const document of documentsOf(release)) await prove(document);
    await forEachBounded(objects, concurrency, prove);
    return { ...releaseRef(release), inputs: manifest.inputs.map((input) => ({ ...input, bytes: downloaded.get(input.sha256)! })) };
  };
}

/** This code does not accept the manifest or checkpoint, whatever storage holds. */
const refused = (message: string, cause?: unknown) => new CorruptReleaseError(message, { cause, storage: false });

function checkManifest(manifest: unknown): ReleaseManifest {
  const parsed = ReleaseManifestSchema.safeParse(manifest);
  if (!parsed.success) throw refused('The release manifest is invalid.', parsed.error);
  if (!isValidReleaseId(parsed.data.releaseId)) throw refused('The release ID is invalid.');
  const paths = parsed.data.inputs.map(({ path }) => path);
  try {
    assertInputPaths(paths);
    // Whoever restores the release may have a disk on which such names are the same, and one input would replace another.
    assertInputPaths(paths.map((path) => path.normalize('NFC').toLowerCase()));
  } catch (error) {
    throw refused((error as Error).message, error);
  }
  // The limit of common disks.
  if (paths.some((path) => path.split('/').some((name) => Buffer.byteLength(name) > 255))) throw refused('An input name is too long to restore.');
  return parsed.data;
}

function checkCheckpoint(stored: unknown, manifest: ReleaseManifest): void {
  if (stored === null) return;
  const checkpoint = stored as Checkpoint;
  const parsed = CheckpointSchema.safeParse(stored);
  if (!parsed.success) throw refused('The release checkpoint is invalid.', parsed.error);
  try {
    checkArchiveCoverage(checkpoint, manifest);
  } catch (error) {
    throw refused((error as Error).message, error);
  }
  // Every refresh writes these consistently, so a contradiction is damage.
  if (checkpoint.activeAiProfile !== manifest.activeAiProfile) {
    throw refused('The checkpoint and the manifest name different AI profiles.');
  }
  if (checkpoint.throughDate < checkpoint.firstDate) throw refused('The checkpoint ends before it starts.');
  // Refresh covers completed UTC days only, and builds after it has picked them.
  const builtOn = isoDay(new Date(manifest.builtAt));
  if (checkpoint.throughDate >= builtOn) {
    throw refused('The checkpoint covers days that were not over when the release was built.');
  }
  if (Object.keys(checkpoint.seen).some((day) => day < checkpoint.firstDate || day > checkpoint.throughDate)) {
    throw refused('The checkpoint lists filings outside the days it covers.');
  }
  if (checkpoint.throughQuarter !== contiguousThroughQuarter(checkpoint.firstQuarter, checkpoint.archives)) {
    throw refused('The checkpoint quarter does not match its archives.');
  }
  try {
    // The next refresh plans its work with these two, so it can continue from whatever they accept.
    dateWindow(checkpoint, builtOn, undefined, 1, 0);
    archiveWindow(checkpoint, builtOn, undefined, 1);
  } catch (error) {
    throw refused((error as Error).message, error);
  }
}

/** The manifest and checkpoint as `uploadReleaseDocuments` puts them in storage, byte for byte. */
function documentsOf({ manifest, checkpoint }: StoredRelease): StoredObject[] {
  return Object.entries({ manifest, checkpoint }).filter(([, value]) => value !== null && value !== undefined).map(([name, value]) => {
    const body = Buffer.from(canonicalJson(value));
    return { path: `stored-${name}.json`, bytes: body.length, sha256: sha256Buffer(body) };
  });
}

/** The first input of each distinct object. */
function distinctObjects(inputs: ManifestInput[]): StoredObject[] {
  const byDigest = new Map<string, StoredObject>();
  for (const input of inputs) {
    const first = byDigest.get(input.sha256);
    if (first && first.bytes !== input.bytes) throw refused(`The manifest gives two sizes for the object of ${input.path}.`);
    if (!first) byDigest.set(input.sha256, input);
  }
  return [...byDigest.values()];
}

type StoredObject = Pick<ManifestInput, 'path' | 'bytes' | 'sha256'>;
const mismatch = ({ path, sha256 }: StoredObject) => new CorruptReleaseError(`R2 object ${sha256} for ${path} does not match the manifest size and SHA-256.`);

/** Hashes the object as it arrives, keeps none of it, and returns its size. Stops at the first byte past the expected size. */
function download(store: R2ObjectStore, input: StoredObject, signal?: AbortSignal): Promise<number> {
  return store.streamObject(inputObjectKey(store, input.sha256), async (chunks) => {
    const hash = createHash('sha256');
    let bytes = 0;
    for await (const chunk of chunks) {
      bytes += chunk.byteLength;
      if (bytes > input.bytes) throw new CorruptReleaseError(`R2 object ${input.sha256} for ${input.path} is larger than the manifest size.`);
      hash.update(chunk);
    }
    if (hash.digest('hex') !== input.sha256) throw mismatch(input);
    return bytes;
  }, signal);
}
