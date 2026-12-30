/**
 * What publication keeps outside the database, in the same kind of bucket as the release inputs: the signed journal, the receipt
 * of its last entry, and the release that a refresh prepared last. Contracts: `PublicationJournal` and `JournalReceiptStore` in
 * src/shared/publication.ts. Every key is under the prefix of the store it is given.
 *
 * The journal and the receipt depend on conditional writes. R2 and S3 decide those in the same step as the write. A store that
 * ignores the condition would let two operators both win one generation, so do not use one.
 */
import { randomUUID, sign, type KeyObject } from 'node:crypto';
import { ReleaseManifestSchema } from '../shared/contracts.ts';
import { canonicalJson, sha256Buffer } from '../shared/hash.ts';
import {
  CorruptReleaseError, JournalReceiptSchema, ReleaseRefSchema,
  type JournalEntry, type JournalReceiptStore, type PublicationJournal, type ReleaseRef, type StoredRelease,
} from '../shared/publication.ts';
import { inputObjectKey, R2RequestError, type R2ObjectStore } from './r2-sync.ts';

const json = (value: unknown) => Buffer.from(JSON.stringify(value));
const parse = (bytes: Buffer): unknown => JSON.parse(bytes.toString('utf8'));
const hasStatus = (error: unknown, status: number) => error instanceof R2RequestError && error.status === status;

/** Null only when the store says that the object does not exist. */
async function readOptional(store: R2ObjectStore, key: string): Promise<Buffer | null> {
  try {
    return await store.getObject(key);
  } catch (error) {
    if (hasStatus(error, 404)) return null;
    throw error;
  }
}

/** Another writer took this journal generation first, on this database or on a copy of it. */
export class JournalGenerationTakenError extends Error {
  override readonly name = 'JournalGenerationTakenError';
}

export function createPublicationJournal(
  store: R2ObjectStore, { environment, signingKey }: { environment: string; signingKey: KeyObject },
): PublicationJournal {
  const prefix = store.key('journal/');
  const key = (generation: number) => `${prefix}${String(generation).padStart(8, '0')}.json`;
  return {
    environment,
    async append(generation, { markerText, controlExport }) {
      const signature = sign(null, Buffer.from(markerText, 'utf8'), signingKey).toString('base64');
      // `writer` tells our own entry from an equal one: two copies could otherwise sign the same handoff in the same millisecond.
      const body = json({ markerText, controlExport, signature, writer: randomUUID() });
      try {
        await store.putObject(key(generation), body, 'application/json', null);
      } catch (error) {
        if (!hasStatus(error, 412)) throw error;
        // A retry after a lost answer is refused too, by the entry that it wrote itself.
        if (!(await readOptional(store, key(generation)))?.equals(body)) {
          throw new JournalGenerationTakenError(`Journal generation ${generation} was written by someone else`);
        }
      }
    },
    async read(generation) {
      const bytes = await readOptional(store, key(generation));
      if (bytes === null) return null;
      const stored = parse(bytes);
      if (stored === null || typeof stored !== 'object') return stored as unknown as JournalEntry; // The caller refuses it.
      const { writer: _, ...entry } = stored as JournalEntry & { writer?: string };
      return entry;
    },
    async headGeneration() {
      const generations = (await store.listObjects(prefix)).map((name) => /^(\d+)\.json$/.exec(name.slice(prefix.length))?.[1]);
      return Math.max(0, ...generations.map((digits) => Number(digits ?? 0)));
    },
  };
}

export function createReceiptStore(store: R2ObjectStore): JournalReceiptStore {
  const key = store.key('journal-receipt.json');
  const read = async () => {
    const bytes = await readOptional(store, key);
    return bytes && JournalReceiptSchema.parse(parse(bytes));
  };
  return {
    read,
    async record(receipt) {
      for (let attempt = 1; ; attempt++) {
        // The ETag first: if the receipt changes before it is read, the write is refused and this looks again.
        const { etag, exists } = await store.headObject(key);
        const held = await read();
        if (held && (held.generation > receipt.generation || (held.generation === receipt.generation && held.markerSha256 !== receipt.markerSha256))) {
          throw new Error(`The journal receipt is already at generation ${held.generation} and cannot go back or change`);
        }
        if (held?.generation === receipt.generation) return;
        if (exists && etag === undefined) throw new Error('The bucket returned no ETag for the journal receipt, so it cannot be replaced safely');
        try {
          return await store.putObject(key, json(receipt), 'application/json', exists ? etag! : null);
        } catch (error) {
          if (!hasStatus(error, 412) || attempt >= 3) throw error;
        }
      }
    },
  };
}

const candidateKey = (store: R2ObjectStore) => store.key('candidate.json');

/** Names the prepared release. Call it last, once its inputs and documents are stored: from then on it can be published. */
export async function writeCandidate(store: R2ObjectStore, ref: ReleaseRef): Promise<void> {
  await store.putObject(candidateKey(store), json(ref), 'application/json');
}

/** The release that was prepared last, whether or not it was published since. */
export async function readCandidate(store: R2ObjectStore): Promise<ReleaseRef | null> {
  const bytes = await readOptional(store, candidateKey(store));
  return bytes && ReleaseRefSchema.parse(parse(bytes));
}

/** The manifest and checkpoint that `uploadReleaseDocuments` stored, proven by their digests. */
export async function readReleaseDocuments(store: R2ObjectStore, ref: ReleaseRef): Promise<StoredRelease> {
  const document = async (sha256: string) => {
    const bytes = await store.getObject(inputObjectKey(store, sha256));
    if (sha256Buffer(bytes) !== sha256) throw new CorruptReleaseError(`R2 object ${sha256} of release ${ref.releaseId} is damaged.`);
    return parse(bytes);
  };
  const manifest = await document(ref.manifestSha256) as StoredRelease['manifest'];
  // A manifest that this version would change on reading is not the one that was prepared.
  if (canonicalJson(ReleaseManifestSchema.safeParse(manifest).data ?? null) !== canonicalJson(manifest)) throw new CorruptReleaseError(`Release ${ref.releaseId} was prepared by another version of the app.`, { storage: false });
  return { manifest, checkpoint: ref.checkpointSha256 === null ? null : await document(ref.checkpointSha256) };
}
