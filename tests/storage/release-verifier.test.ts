import * as disk from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Checkpoint } from '../../src/cli/refresh-state.ts';
import type { ReleaseManifest } from '../../src/shared/contracts.ts';
import { canonicalJson, sha256String } from '../../src/shared/hash.ts';
import { CorruptReleaseError, type ReleaseRef, type StoredRelease } from '../../src/shared/publication.ts';
import { inputObjectKey, R2ObjectStore, uploadReleaseDocuments } from '../../src/storage/r2-sync.ts';
import * as verifierModule from '../../src/storage/release-verifier.ts';
import { EXPECTED_FILE, fixture, fixtureFiles, type FixtureName } from '../restore/fixture.ts';
import { CONFIG, FakeR2, hang } from './fake-r2.ts';

vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return { ...original, mkdir: vi.fn(original.mkdir), mkdtemp: vi.fn(original.mkdtemp), open: vi.fn(original.open), writeFile: vi.fn(original.writeFile) };
});

const expected = JSON.parse(await disk.readFile(EXPECTED_FILE, 'utf8')) as Record<FixtureName, { ref: ReleaseRef; manifest: ReleaseManifest }>;
const contents = new Map((['p', 'a', 'b'] as const).flatMap((name) => [...fixtureFiles(name)]));

let r2: FakeR2;
let store: R2ObjectStore;

beforeEach(() => {
  vi.clearAllMocks();
  r2 = new FakeR2();
  documents.clear();
  const fetchImpl: typeof fetch = async (input, init) => {
    const document = init?.method === 'GET' ? documents.get(decodeURIComponent(new URL(String(input)).pathname)) : undefined;
    return document === undefined ? r2.fetch(input, init) : new Response(document);
  };
  store = new R2ObjectStore(CONFIG, { fetchImpl, retryBaseMs: 1 });
});
/** What is downloaded is only hashed, so a release may be larger than the disk of its runner. */
afterEach(() => {
  for (const write of [disk.mkdir, disk.mkdtemp, disk.open, disk.writeFile]) expect(write).not.toHaveBeenCalled();
});

/**
 * The manifest and checkpoint of whatever release a test verifies, as its publisher backs them up. They are kept beside the
 * bucket, so that a test about inputs counts and disturbs inputs only. The last tests here are about these two.
 */
const documents = new Map<string, string>();
const createFreshReleaseVerifier: typeof verifierModule.createFreshReleaseVerifier = (...args) => {
  const verifyFresh = verifierModule.createFreshReleaseVerifier(...args);
  return (release, downloaded) => {
    for (const value of [release.manifest, release.checkpoint]) {
      if (value === null || value === undefined) continue;
      const text = canonicalJson(value);
      documents.set(`/${CONFIG.bucket}/${inputObjectKey(store, sha256String(text))}`, text);
    }
    return verifyFresh(release, downloaded);
  };
};

const keysOf = (manifest: ReleaseManifest) => manifest.inputs.map(({ sha256 }) => inputObjectKey(store, sha256));
const verify = (release: StoredRelease) => createFreshReleaseVerifier(store)(release);

/** A private copy of the release, with exactly its own objects in the bucket. */
function stored(name: FixtureName): { manifest: ReleaseManifest; checkpoint: Checkpoint } {
  const { manifest } = expected[name];
  for (const { path, sha256 } of manifest.inputs) r2.objects.set(inputObjectKey(store, sha256), Buffer.from(contents.get(path)!));
  return structuredClone({ manifest, checkpoint: fixture.releases[name].checkpoint });
}

async function expectCorrupt(release: unknown, message: RegExp): Promise<void> {
  const error = await verify(release as StoredRelease).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(CorruptReleaseError);
  expect((error as Error).message).toMatch(message);
}

describe('restoring a release', () => {
  it.each(['p', 'a', 'b'] as const)('reproduces the frozen digests and inputs of %s from its objects alone', async (name) => {
    const release = stored(name);
    expect(await verify(release)).toEqual({ ...expected[name].ref, inputs: expected[name].manifest.inputs });
    expect(r2.requests.map(({ method, key }) => `${method} ${key}`).sort())
      .toEqual(keysOf(release.manifest).map((key) => `GET ${key}`).sort());
  });

  it('accepts a release without a checkpoint', async () => {
    const { manifest } = stored('a');
    expect(await verify({ manifest, checkpoint: null })).toEqual({ ...expected.a.ref, checkpointSha256: null, inputs: manifest.inputs });
  });

  it('keeps manifest order when downloads finish out of order', async () => {
    const release = stored('b');
    const [first] = keysOf(release.manifest);
    r2.intercept = async ({ key }) => {
      if (key === first) await new Promise((resolve) => setTimeout(resolve, 30));
      return undefined;
    };
    expect((await verify(release)).inputs).toEqual(release.manifest.inputs);
  });

  it('downloads everything again on each call', async () => {
    const release = stored('a');
    const verifier = createFreshReleaseVerifier(store);
    await verifier(release);
    await verifier(release);
    expect(r2.methods()).toEqual(Array(release.manifest.inputs.length * 2).fill('GET'));
  });

  it('downloads an object shared by two paths once, and reports both', async () => {
    const release = stored('a');
    release.manifest.inputs.push({ ...release.manifest.inputs[0]!, path: 'raw/copy/same-bytes.json' });
    expect((await verify(release)).inputs).toEqual(release.manifest.inputs);
    expect(r2.requests).toHaveLength(release.manifest.inputs.length - 1);
  });

  it('skips what the same step already downloaded for another release, but still checks its size', async () => {
    const [b, a] = [stored('b'), stored('a')];
    const verifier = createFreshReleaseVerifier(store);
    const downloaded = new Map<string, number>();
    await verifier(b, downloaded);
    const shared = new Set(keysOf(b.manifest));
    const own = keysOf(a.manifest).filter((key) => !shared.has(key));
    expect(own.length).toBeLessThan(a.manifest.inputs.length);
    r2.requests.length = 0;
    expect(await verifier(a, downloaded)).toEqual({ ...expected.a.ref, inputs: a.manifest.inputs });
    expect(r2.requests.map(({ key }) => key).sort()).toEqual(own.sort());

    a.manifest.inputs.find(({ sha256 }) => shared.has(inputObjectKey(store, sha256)))!.bytes += 1;
    await expect(verifier(a, downloaded)).rejects
      .toMatchObject({ name: 'CorruptReleaseError', storage: true, message: expect.stringMatching(/does not match the manifest/) });
  });

  it('accepts a checkpoint with an archive gap that later quarters are waiting behind', async () => {
    const release = stored('a');
    release.checkpoint.firstQuarter = '2026-Q2';
    release.checkpoint.throughQuarter = null;
    release.checkpoint.pendingArchiveRetries = ['2026-Q2'];
    expect((await verify(release)).inputs).toEqual(release.manifest.inputs);
  });

  it.each([0, 1.5])('refuses concurrency %d when it is created', (concurrency) => {
    expect(() => createFreshReleaseVerifier(store, { concurrency })).toThrow(/positive integer/);
  });

  it('ignores metadata that claims the right hash', async () => {
    const release = stored('a');
    const [input] = release.manifest.inputs;
    const [key] = keysOf(release.manifest);
    r2.objects.set(key!, Buffer.alloc(input!.bytes, 'x'));
    r2.hashes.set(key!, input!.sha256);
    expect(await store.headObject(key!)).toMatchObject({ contentLength: input!.bytes, sha256: input!.sha256 });
    r2.requests.length = 0;

    await expectCorrupt(release, /does not match the manifest/);
    expect(new Set(r2.methods())).toEqual(new Set(['GET']));
  });
});

describe('proven damage', () => {
  it.each([
    ['same size', (body: Buffer) => Buffer.concat([Buffer.from([body[0]! ^ 1]), body.subarray(1)])],
    ['truncated', (body: Buffer) => body.subarray(1)],
    ['empty', () => Buffer.alloc(0)],
  ])('rejects corrupt bytes: %s', async (_, damage) => {
    const release = stored('b');
    const key = keysOf(release.manifest)[3]!;
    r2.objects.set(key, damage(r2.objects.get(key)!));
    await expectCorrupt(release, /does not match the manifest/);
  });

  it('rejects a manifest that records the wrong size', async () => {
    const release = stored('a');
    release.manifest.inputs[0]!.bytes += 1;
    await expectCorrupt(release, /does not match the manifest/);
  });

  it('stops reading an object at the manifest size', async () => {
    const release = stored('a');
    const { bytes } = release.manifest.inputs[0]!;
    let sent = 0;
    let cancelled = false;
    r2.intercept = () => new Response(new ReadableStream({
      pull(controller) { sent += 100; controller.enqueue(Buffer.alloc(100)); },
      // Never settles, which must not hide the damage.
      cancel() { cancelled = true; return new Promise(() => {}); },
    }), { headers: { 'content-length': String(bytes) } });
    const error = await createFreshReleaseVerifier(store, { concurrency: 1 })(release).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CorruptReleaseError);
    expect((error as Error).message).toMatch(/larger than the manifest size/);
    expect(cancelled).toBe(true);
    expect(sent).toBeLessThan(bytes + 500);
    expect(r2.requests).toHaveLength(1);
  });

  it('rejects two sizes for one object before any request', async () => {
    const release = stored('a');
    const [input] = release.manifest.inputs;
    release.manifest.inputs.push({ ...input!, path: 'raw/copy.json', bytes: input!.bytes + 1 });
    await expectCorrupt(release, /two sizes for the object of raw\/copy\.json/);
    expect(r2.requests).toEqual([]);
  });

  it('cancels the other downloads after the first failure', async () => {
    const release = stored('a');
    const [hanging, damaged] = keysOf(release.manifest);
    r2.objects.set(damaged!, Buffer.from('x'));
    r2.intercept = (request) => (request.key === hanging ? hang(request) : undefined);
    await expectCorrupt(release, /does not match the manifest/);
    expect(r2.requests).toHaveLength(2);
  });

  it.each([['raw/a', 'raw/a/b.json'], ['raw/a/b.json', 'raw/a']])('rejects %s with %s before any request', async (...paths) => {
    const release = stored('a');
    paths.forEach((path, index) => { release.manifest.inputs[index]!.path = path; });
    await expectCorrupt(release, /"raw\/a" is also a directory/);
    expect(r2.requests).toEqual([]);
  });

  it.each([
    ['two names that differ only in case', ['raw/Alias.json', 'raw/alias.json'], /Duplicate input path: "raw\/alias.json"/],
    ['two spellings of one letter', ['raw/\u00e9.json', 'raw/e\u0301.json'], /Duplicate input path/],
    ['a file and a directory that differ only in case', ['raw/Alias', 'raw/alias/b.json'], /"raw\/alias" is also a directory/],
    ['a name that is too long', [`raw/${'a'.repeat(256)}`], /too long/],
  ])('refuses %s before any request, because some disks could not restore them', async (_, paths, message) => {
    const release = stored('a');
    paths.forEach((path, index) => { release.manifest.inputs[index]!.path = path; });
    const error = await verify(release).catch((e: unknown) => e);
    // Not damage in storage, so nothing is withdrawn.
    expect(error).toMatchObject({ name: 'CorruptReleaseError', storage: false, message: expect.stringMatching(message) });
    expect(r2.requests).toEqual([]);
  });

  it.each(['../a', '.hidden', 'a b', 'a'.repeat(129)])('rejects release ID %j', async (releaseId) => {
    const release = stored('a');
    release.manifest.releaseId = releaseId;
    await expectCorrupt(release, /release ID is invalid/);
    expect(r2.requests).toEqual([]);
  });

  it.each(['../a.json', 'raw/../../a.json', '/etc/a.json', 'raw\\a.json', 'raw/.hidden', 'releases/current.json'])(
    'rejects input path %j before any request', async (path) => {
      const release = stored('a');
      release.manifest.inputs[0]!.path = path;
      await expectCorrupt(release, /Unsafe input path/);
      expect(r2.requests).toEqual([]);
    });

  it('rejects a duplicate path before any request', async () => {
    const release = stored('a');
    release.manifest.inputs.push(release.manifest.inputs[0]!);
    await expectCorrupt(release, /Duplicate input path/);
    expect(r2.requests).toEqual([]);
  });

  it.each([
    ['null', () => null],
    ['no inputs', ({ inputs: _, ...rest }: ReleaseManifest) => rest],
    ['a malformed digest', (manifest: ReleaseManifest) => ({ ...manifest, inputs: [{ ...manifest.inputs[0]!, sha256: '../secret' }] })],
  ])('rejects a malformed manifest: %s', async (_, damage) => {
    const { manifest, checkpoint } = stored('a');
    await expectCorrupt({ manifest: damage(manifest), checkpoint }, /manifest is invalid/);
    expect(r2.requests).toEqual([]);
  });

  it.each([
    ['a string', () => 'checkpoint'],
    ['an empty object', () => ({})],
    ['an unknown version', (checkpoint: object) => ({ ...checkpoint, version: 2 })],
  ])('rejects a malformed checkpoint: %s', async (_, damage) => {
    const { manifest, checkpoint } = stored('a');
    await expectCorrupt({ manifest, checkpoint: damage(checkpoint) }, /checkpoint is invalid/);
    expect(r2.requests).toEqual([]);
  });

  it('rejects the checkpoint of a later release, whose archive the manifest lacks', async () => {
    await expectCorrupt({ manifest: stored('p').manifest, checkpoint: stored('a').checkpoint }, /archive is absent/);
  });

  it('rejects the checkpoint of a later release that shares every archive', async () => {
    await expectCorrupt({ manifest: stored('a').manifest, checkpoint: stored('b').checkpoint }, /not over when the release was built/);
    expect(r2.requests).toEqual([]);
  });

  it('compares the build day in UTC', async () => {
    const release = stored('a');
    // 2026-12-22T01:00Z, the day after coverage ended.
    release.manifest.builtAt = '2026-12-21T20:00:00-05:00';
    expect((await verify(release)).inputs).toEqual(release.manifest.inputs);
    release.manifest.builtAt = '2026-12-22T01:00:00+05:00';
    await expectCorrupt(release, /not over when the release was built/);
  });

  it('rejects an archive recorded under the wrong quarter', async () => {
    const release = stored('a');
    release.checkpoint.archives['2026-Q4']!.bundlePath = release.checkpoint.archives['2026-Q3']!.bundlePath;
    await expectCorrupt(release, /archive is absent/);
  });

  it.each([
    ['behind its archives', { throughQuarter: '2026-Q3' }, /quarter does not match/],
    ['null despite its archives', { throughQuarter: null }, /quarter does not match/],
    ['past a gap', { firstQuarter: '2026-Q2' }, /quarter does not match/],
    ['of the day it was built', { throughDate: '2026-12-22' }, /not over when the release was built/],
    ['with a filing before it starts', { seen: { '2026-12-15': { '13d': [], form4: [] } } }, /outside the days it covers/],
    ['with a filing after it ends', { seen: { '2026-12-22': { '13d': [], form4: [] } } }, /outside the days it covers/],
    ['ending before it starts', { throughDate: '2026-12-15' }, /ends before it starts/],
    ['from before refresh can read filings', { firstDate: '2020-01-01' }, /Invalid refresh date range/],
    ['from before refresh can read archives', { firstQuarter: '2022-Q4', throughQuarter: null }, /Invalid refresh archive range/],
  ])('rejects checkpoint coverage %s', async (_, change, message) => {
    const { manifest, checkpoint } = stored('a');
    await expectCorrupt({ manifest, checkpoint: { ...checkpoint, ...change } }, message);
    expect(r2.requests).toEqual([]);
  });

  it('rejects an archive that was not published yet when the release was built', async () => {
    const release = stored('a');
    release.manifest.builtAt = '2026-12-20T12:00:00.000Z';
    release.checkpoint.throughDate = '2026-12-19';
    release.checkpoint.seen = {};
    await expectCorrupt(release, /Invalid refresh archive range/);
    expect(r2.requests).toEqual([]);
  });

  it('rejects a checkpoint for another AI profile', async () => {
    const release = stored('a');
    release.checkpoint.activeAiProfile = null;
    await expectCorrupt(release, /different AI profiles/);
  });
});

describe('outages', () => {
  const expectOutage = async (release: StoredRelease, status: number | null) => {
    const error = await verify(release).catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(CorruptReleaseError);
    expect(error).toMatchObject({ name: 'R2RequestError', status });
  };

  it('does not call a missing object damage', async () => {
    const release = stored('a');
    r2.objects.delete(inputObjectKey(store, sha256String(contents.get(release.manifest.inputs[2]!.path)!)));
    await expectOutage(release, 404);
  });

  it.each([204, 206, 403, 500, 503])('does not call HTTP %i damage', async (status) => {
    const release = stored('a');
    const failing = keysOf(release.manifest)[2];
    r2.intercept = ({ key }) => (key === failing ? new Response(status === 204 ? null : '<Error><Code>Simulated</Code></Error>', { status }) : undefined);
    await expectOutage(release, status);
  });

  it('does not call a timeout damage', async () => {
    const release = stored('a');
    r2.intercept = () => { throw new DOMException('timed out', 'TimeoutError'); };
    await expectOutage(release, null);
  });

  it('recovers from a transient 500', async () => {
    const release = stored('a');
    r2.intercept = () => (r2.requests.length === 1 ? new Response('', { status: 500 }) : undefined);
    expect(await verify(release)).toMatchObject(expected.a.ref);
  });

  it('forgets the partial bytes of a dropped download when it retries', async () => {
    const release = stored('a');
    const [input] = release.manifest.inputs;
    r2.intercept = async () => {
      if (r2.requests.length > 1) return undefined;
      let sent = false;
      return new Response(new ReadableStream({
        pull(controller) {
          if (sent) controller.error(new TypeError('terminated'));
          else controller.enqueue(Buffer.alloc(input!.bytes, 'x'));
          sent = true;
        },
      }));
    };
    const verified = await createFreshReleaseVerifier(store, { concurrency: 1 })(release);
    expect(verified.inputs).toEqual(release.manifest.inputs);
    expect(r2.requests).toHaveLength(release.manifest.inputs.length + 1);
  });
});

describe('the manifest and checkpoint of the release', () => {
  // Straight from the bucket.
  const verifyFresh = (release: StoredRelease) => verifierModule.createFreshReleaseVerifier(store)(release);
  const keyOf = (value: unknown) => inputObjectKey(store, sha256String(canonicalJson(value)));

  it('are uploaded once under their digests, and read back before any input', async () => {
    const release = stored('a');
    await uploadReleaseDocuments(store, release);
    const keys = [keyOf(release.manifest), keyOf(release.checkpoint)];
    expect(keys.map((key) => r2.objects.get(key)!.toString())).toEqual([canonicalJson(release.manifest), canonicalJson(release.checkpoint)]);
    r2.requests.length = 0;
    await uploadReleaseDocuments(store, release);
    expect(r2.methods()).toEqual(['HEAD', 'HEAD']);
    r2.requests.length = 0;
    expect(await verifyFresh(release)).toEqual({ ...expected.a.ref, inputs: release.manifest.inputs });
    expect(r2.requests.slice(0, 2).map(({ method, key }) => `${method} ${key}`)).toEqual(keys.map((key) => `GET ${key}`));
  });

  it.each(['manifest', 'checkpoint'] as const)('stop the verification while the %s is not in storage, which is no proof of damage', async (part) => {
    const release = stored('a');
    await uploadReleaseDocuments(store, release);
    r2.objects.delete(keyOf(release[part]));
    const error = await verifyFresh(release).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'R2RequestError', status: 404 });
  });

  it.each([['changed', (bytes: Buffer) => Buffer.from(bytes.toString().replace('2026', '2025'))], ['longer', (bytes: Buffer) => Buffer.concat([bytes, bytes])]] as const)(
    'are damaged in storage when their bytes are %s', async (_label, change) => {
      const release = stored('a');
      await uploadReleaseDocuments(store, release);
      const key = keyOf(release.checkpoint);
      r2.objects.set(key, change(r2.objects.get(key)!));
      const error = await verifyFresh(release).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(CorruptReleaseError);
      expect(error).toMatchObject({ storage: true });
    });

  it('need no checkpoint when the release has none', async () => {
    const release = { ...stored('a'), checkpoint: null };
    await uploadReleaseDocuments(store, release);
    expect(await verifyFresh(release)).toMatchObject({ checkpointSha256: null });
  });
});
