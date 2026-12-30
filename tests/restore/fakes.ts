/**
 * Test-only stand-ins for the private journal, its receipts and object storage. All keep plain files in a temp directory, so a test
 * can discard one "runner" and start another. Nothing in src/ may import this file.
 */
import { createPrivateKey, createPublicKey, randomUUID, sign } from 'node:crypto';
import { link, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { LOCAL_FIXTURE_ENVIRONMENT, releaseRef } from '../../src/db/publication.ts';
import { sha256Buffer } from '../../src/shared/hash.ts';
import { R2ObjectStore } from '../../src/storage/r2-sync.ts';
import {
  CorruptReleaseError, type FreshReleaseVerifier, type JournalEntry, type JournalReceipt, type JournalReceiptStore, type PublicationJournal,
} from '../../src/shared/publication.ts';

/** A public constant, so it can never protect anything real. */
const FIXTURE_KEY = createPrivateKey({
  key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, 'local-fixture')]),
  format: 'der',
  type: 'pkcs8',
});
export const FIXTURE_PUBLIC_KEY = createPublicKey(FIXTURE_KEY).export({ type: 'spki', format: 'pem' }).toString();
export const signFixture = (text: string) => sign(null, Buffer.from(text, 'utf8'), FIXTURE_KEY).toString('base64');

async function tempRoot(path: string): Promise<string> {
  const refuse = () => { throw new Error('Fixture storage must be inside the temp directory'); };
  if (!resolve(path).startsWith(`${resolve(tmpdir())}${sep}`)) refuse();
  await mkdir(path, { recursive: true });
  // Again without symlinks.
  const root = await realpath(path);
  if (!root.startsWith(`${await realpath(tmpdir())}${sep}`)) refuse();
  return root;
}

export interface FakeJournal extends PublicationJournal {
  /** Where each generation lives, for tests that tamper with one. */
  path(generation: number): string;
  /** Fails the next append before or after its bytes are durable. */
  failNextAppend(when: 'before' | 'after'): void;
}

export async function createFakeJournal(directory: string): Promise<FakeJournal> {
  const root = await tempRoot(directory);
  const path = (generation: number) => join(root, `${generation}.json`);
  let failure: 'before' | 'after' | null = null;
  return {
    environment: LOCAL_FIXTURE_ENVIRONMENT,
    path,
    failNextAppend: (when) => { failure = when; },
    async append(generation, { markerText, controlExport }) {
      const when = failure;
      failure = null;
      if (when === 'before') throw new Error('Simulated journal outage');
      const entry: JournalEntry = { markerText, controlExport, signature: signFixture(markerText) };
      // Written in full first, then published under its final name in one step that fails if the name is taken.
      const temporary = join(root, `${generation}.${randomUUID()}.tmp`);
      try {
        await writeFile(temporary, JSON.stringify(entry), { flag: 'wx' });
        await link(temporary, path(generation));
      } finally {
        await rm(temporary, { force: true });
      }
      if (when === 'after') throw new Error('Simulated lost acknowledgement');
    },
    async read(generation) {
      try {
        return JSON.parse(await readFile(path(generation), 'utf8')) as JournalEntry;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
    },
    async headGeneration() {
      return Math.max(0, ...(await readdir(root)).filter((name) => /^\d+\.json$/.test(name)).map((name) => Number.parseInt(name, 10)));
    },
  };
}

export interface FakeReceipts extends JournalReceiptStore {
  /** Fails the next `record` before it stores anything. */
  failNextRecord(): void;
  /** Loses everything it held. */
  lose(): Promise<void>;
}

export async function createFakeReceipts(directory: string): Promise<FakeReceipts> {
  const path = join(await tempRoot(directory), 'receipt.json');
  let failing = false;
  const read = async () => JSON.parse(await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return 'null';
    throw error;
  })) as JournalReceipt | null;
  return {
    failNextRecord: () => { failing = true; },
    lose: () => rm(path, { force: true }),
    read,
    async record(receipt) {
      if (failing) {
        failing = false;
        throw new Error('Simulated receipt outage');
      }
      const held = await read();
      if (held && (held.generation > receipt.generation || (held.generation === receipt.generation && held.markerSha256 !== receipt.markerSha256))) {
        throw new Error('A receipt cannot go back or change');
      }
      await writeFile(`${path}.tmp`, JSON.stringify(receipt));
      await rename(`${path}.tmp`, path);
    },
  };
}

export interface FakeObjects {
  /** Object keys match `inputObjectKey` in src/storage/r2-sync.ts, without its prefix. */
  path(sha256: string): string;
  upload(content: string): Promise<void>;
  /** The real client, on these files instead of a network. It holds only what is named by its own digest. */
  store: R2ObjectStore;
  /** While true, every download answers 503, as in an outage. Only an object that is really missing answers 404. */
  outage: boolean;
  /**
   * Reads and hashes every input again on each call. It does not look for the manifest and checkpoint, so a test can change them
   * in the database alone. The storage lane's verifier replaces it in the drill.
   */
  verifyRelease: FreshReleaseVerifier;
}

export async function createFakeObjects(directory: string): Promise<FakeObjects> {
  const root = await tempRoot(join(directory, 'inputs', 'sha256'));
  const path = (sha256: string) => join(root, sha256);
  const fetchImpl: typeof fetch = async (input, init) => {
    const key = new URL(String(input)).pathname;
    if (key !== `/fixture/fixture/inputs/sha256/${basename(key)}`) throw new Error('The fixture store only holds inputs and documents');
    if (objects.outage) return new Response('<Error><Code>ServiceUnavailable</Code></Error>', { status: 503 });
    if (init?.method === 'PUT') {
      await objects.upload(Buffer.from(init.body as Uint8Array).toString());
      return new Response(null);
    }
    const bytes = await readFile(path(basename(key))).catch(() => null);
    if (init?.method === 'HEAD') {
      return new Response(null, bytes ? { headers: { 'content-length': String(bytes.length), 'x-amz-meta-sha256': sha256Buffer(bytes) } } : { status: 404 });
    }
    return new Response(bytes && new Uint8Array(bytes), { status: bytes ? 200 : 404 });
  };
  const objects: FakeObjects = {
    path,
    outage: false,
    store: new R2ObjectStore({
      endpoint: 'https://fixture.invalid', bucket: 'fixture', prefix: 'fixture', accessKeyId: 'fixture', secretAccessKey: 'fixture',
    }, { fetchImpl, maxAttempts: 1 }),
    upload: (content) => writeFile(path(sha256Buffer(Buffer.from(content))), content),
    async verifyRelease(release) {
      const inputs = await Promise.all(release.manifest.inputs.map(async (input) => {
        const bytes = await readFile(path(input.sha256));
        const sha256 = sha256Buffer(bytes);
        if (sha256 !== input.sha256) throw new CorruptReleaseError(`${input.path} does not match its manifest`);
        return { ...input, bytes: bytes.length, sha256 };
      }));
      return { ...releaseRef(release), inputs };
    },
  };
  return objects;
}
