import { mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CampaignExtractionSidecar, ManifestInput } from '../../src/shared/contracts.ts';
import { sha256String } from '../../src/shared/hash.ts';
import {
  hydrateExtractionRetryCache,
  hydrateManifestInputs,
  inputObjectKey,
  r2ConfigFromEnv,
  R2ObjectStore,
  signS3Request,
  uploadExtractionRetryCache,
  uploadImmutableInputs,
} from '../../src/storage/r2-sync.ts';
import { CONFIG, FakeR2, hang } from './fake-r2.ts';

const NOW = new Date('2026-12-22T10:11:12.345Z');
const EMPTY_SHA256 = sha256String('');

let dir: string;
let r2: FakeR2;
let store: R2ObjectStore;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'r2-sync-'));
  r2 = new FakeR2();
  store = new R2ObjectStore(CONFIG, { fetchImpl: r2.fetch, now: () => NOW, retryBaseMs: 1 });
});
afterEach(() => rm(dir, { recursive: true, force: true }));

async function put(path: string, content: string): Promise<void> {
  await mkdir(dirname(join(dir, path)), { recursive: true });
  await writeFile(join(dir, path), content);
}

function manifestInput(path: string, content: string): ManifestInput {
  return { path, kind: 'raw', sha256: sha256String(content), bytes: Buffer.byteLength(content) };
}

/** Every file under the test directory, including hidden temp files. */
async function filesOnDisk(): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries.filter((entry) => !entry.isDirectory()).map((entry) => entry.name).sort();
}

describe('r2ConfigFromEnv', () => {
  const base = { R2_BUCKET: 'radar-bucket', R2_ACCESS_KEY_ID: 'AKIDVALUE', R2_SECRET_ACCESS_KEY: 'very-secret-value' };

  it('returns null when nothing is configured', () => {
    expect(r2ConfigFromEnv({})).toBeNull();
    expect(r2ConfigFromEnv({ R2_BUCKET: '', R2_SECRET_ACCESS_KEY: '  ' })).toBeNull();
  });

  it('derives the endpoint from the account ID and defaults the prefix', () => {
    expect(r2ConfigFromEnv({ ...base, R2_ACCOUNT_ID: 'acct123' })).toEqual({
      endpoint: 'https://acct123.r2.cloudflarestorage.com', bucket: 'radar-bucket', accessKeyId: 'AKIDVALUE',
      secretAccessKey: 'very-secret-value', prefix: 'activist-radar',
    });
  });

  it('prefers R2_ENDPOINT and normalizes slashes', () => {
    const config = r2ConfigFromEnv({
      ...base, R2_ACCOUNT_ID: 'acct123', R2_ENDPOINT: 'https://acct123.eu.r2.cloudflarestorage.com/', R2_PREFIX: '/staging/radar/',
    });
    expect(config).toMatchObject({ endpoint: 'https://acct123.eu.r2.cloudflarestorage.com', prefix: 'staging/radar' });
  });

  it('takes plain http only on this machine', () => {
    expect(r2ConfigFromEnv({ ...base, R2_ENDPOINT: 'http://127.0.0.1:9000' })).toMatchObject({ endpoint: 'http://127.0.0.1:9000' });
    expect(() => r2ConfigFromEnv({ ...base, R2_ENDPOINT: 'http://127.0.0.1.example.com' })).toThrow(/R2_ENDPOINT must be an https origin/);
  });

  it('names missing variables without leaking configured values', () => {
    const attempt = () => r2ConfigFromEnv({ R2_ACCESS_KEY_ID: 'AKIDVALUE', R2_SECRET_ACCESS_KEY: 'very-secret-value' });
    expect(attempt).toThrow(/R2_BUCKET, R2_ENDPOINT or R2_ACCOUNT_ID/);
    expect(attempt).not.toThrow(/very-secret-value|AKIDVALUE/);
    expect(() => r2ConfigFromEnv({ R2_PREFIX: 'only-prefix' })).toThrow(/Incomplete R2 configuration/);
  });

  it.each([
    'http://acct123.r2.cloudflarestorage.com',
    'https://acct123.r2.cloudflarestorage.com/radar-bucket',
    'https://user:hunter2@acct123.r2.cloudflarestorage.com',
    'not a url',
  ])('rejects endpoint %s without echoing it', (endpoint) => {
    const attempt = () => r2ConfigFromEnv({ ...base, R2_ENDPOINT: endpoint });
    expect(attempt).toThrow(/R2_ENDPOINT must be an https origin/);
    expect(attempt).not.toThrow(/hunter2/);
  });

  it('rejects an unsafe prefix', () => {
    expect(() => r2ConfigFromEnv({ ...base, R2_ACCOUNT_ID: 'acct123', R2_PREFIX: 'a/../b' })).toThrow(/R2_PREFIX/);
  });
});

describe('SigV4 signing', () => {
  it('matches the published AWS S3 example signature', () => {
    // "GET Bucket (List Objects)" in the AWS "Signature Calculations for the Authorization Header" guide.
    const headers = signS3Request({
      method: 'GET',
      url: new URL('https://examplebucket.s3.amazonaws.com/?max-keys=2&prefix=J'),
      payloadSha256: EMPTY_SHA256,
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      now: new Date('2013-05-24T00:00:00.000Z'),
      region: 'us-east-1',
    });
    expect(headers.authorization).toBe('AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, '
      + 'SignedHeaders=host;x-amz-content-sha256;x-amz-date, '
      + 'Signature=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7');
  });

  it('signs R2 requests deterministically with the auto region', async () => {
    await store.putObject('activist-radar/a.json', Buffer.from('{}'), 'application/json');
    await store.putObject('activist-radar/a.json', Buffer.from('{}'), 'application/json');
    const [first, second] = r2.requests;
    expect(first!.headers.get('authorization')).toMatch(
      /^AWS4-HMAC-SHA256 Credential=test-access-key\/20261222\/auto\/s3\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date;x-amz-meta-sha256, Signature=[a-f0-9]{64}$/,
    );
    expect(second!.headers.get('authorization')).toBe(first!.headers.get('authorization'));
    expect(first!.headers.get('x-amz-date')).toBe('20261222T101112Z');
    expect(first!.headers.get('x-amz-content-sha256')).toBe(sha256String('{}'));
  });

  it('percent-encodes special characters in keys and keeps slashes', async () => {
    const key = "p/a b+c&d=e?f#g!'()*~é.json";
    await store.putObject(key, Buffer.from('x'));
    expect(r2.requests[0]!.url).toBe(
      'https://acct123.r2.cloudflarestorage.com/radar-bucket/p/a%20b%2Bc%26d%3De%3Ff%23g%21%27%28%29%2A~%C3%A9.json',
    );
    expect((await store.getObject(key)).toString()).toBe('x');
  });

  it('refuses keys that URL parsing would rewrite', async () => {
    await expect(store.getObject('p/../other')).rejects.toThrow(/dot segments/);
    expect(r2.requests).toHaveLength(0);
  });
});

describe('R2ObjectStore', () => {
  it('reports object metadata and absence', async () => {
    r2.objects.set('k', Buffer.from('hello'));
    expect(await store.headObject('k')).toEqual({ exists: true, contentLength: 5, etag: '"abc"' });
    expect(await store.headObject('missing')).toEqual({ exists: false });
    await store.putObject('k', Buffer.from('hello'));
    expect(await store.headObject('k')).toMatchObject({ exists: true, sha256: sha256String('hello') });
  });

  it.each([429, 500, 503])('retries HTTP %i', async (status) => {
    r2.objects.set('k', Buffer.from('hello'));
    r2.intercept = () => (r2.requests.length < 3 ? new Response('', { status }) : undefined);
    expect((await store.getObject('k')).toString()).toBe('hello');
    expect(r2.requests).toHaveLength(3);
  });

  it('retries dropped connections and gives up after the attempt limit', async () => {
    r2.intercept = () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }); };
    await expect(store.putObject('k', Buffer.from('x'))).rejects.toMatchObject({ status: null, message: expect.stringContaining('ECONNRESET') });
    expect(r2.requests).toHaveLength(4);
  });

  it('does not retry 4xx, and surfaces only the error code', async () => {
    r2.intercept = () => new Response('<Error><Code>SignatureDoesNotMatch</Code><AWSAccessKeyId>test-access-key</AWSAccessKeyId></Error>', { status: 403 });
    const error = await store.getObject('k').catch((e: Error) => e);
    expect(error).toMatchObject({ status: 403, message: 'R2 GET k failed with HTTP 403 (SignatureDoesNotMatch).' });
    await expect(store.headObject('k')).rejects.toMatchObject({ status: 403 });
    expect(r2.requests).toHaveLength(2);
    r2.intercept = () => undefined;
    await expect(store.getObject('k')).rejects.toMatchObject({ status: 404 });
  });

  it.each([204, 206])('does not accept HTTP %i as a whole object', async (status) => {
    r2.intercept = () => new Response(status === 204 ? null : 'par', { status });
    await expect(store.getObject('k')).rejects.toMatchObject({ name: 'R2RequestError', status });
    expect(r2.requests).toHaveLength(1);
  });

  it('reads only the start of an error body, and keeps the status', async () => {
    let sent = 0;
    let cancelled = 0;
    r2.intercept = () => new Response(new ReadableStream({
      pull(controller) { sent += 1024; controller.enqueue(Buffer.from('<Code>SlowDown</Code>'.padEnd(1024))); },
      cancel() { cancelled++; },
    }), { status: 503 });
    await expect(store.getObject('k')).rejects.toMatchObject({ status: 503, message: 'R2 GET k failed with HTTP 503 (SlowDown).' });
    expect(cancelled).toBe(4);
    expect(sent).toBeLessThan(4 * 16 * 1024);
  });

  it('stops at a complete error code, even split across chunks of a body that then stalls', async () => {
    let cancelled = 0;
    r2.intercept = () => {
      const chunks = ['<Error><Code>Slow', 'Down</Co', 'de>'];
      return new Response(new ReadableStream({
        pull(controller) {
          const chunk = chunks.shift();
          if (chunk === undefined) return new Promise(() => {});
          controller.enqueue(Buffer.from(chunk));
        },
        cancel() { cancelled++; return new Promise(() => {}); },
      }), { status: 503 });
    };
    await expect(store.getObject('k')).rejects.toMatchObject({ status: 503, message: 'R2 GET k failed with HTTP 503 (SlowDown).' });
    expect(r2.requests).toHaveLength(4);
    expect(cancelled).toBe(4);
  }, 2_000);

  it.each([['ends at', 0, ' (AccessDenied)'], ['crosses', 1, '']])('reads an error code that %s the 8 KiB limit accordingly', async (_, past, code) => {
    const element = '<Code>AccessDenied</Code>';
    const split = 8 * 1024 - 100;
    const body = Buffer.from(element.padStart(8 * 1024 + past));
    r2.intercept = () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(body.subarray(0, split)); controller.enqueue(body.subarray(split)); controller.close(); },
    }), { status: 403 });
    await expect(store.getObject('k')).rejects.toMatchObject({ status: 403, message: `R2 GET k failed with HTTP 403${code}.` });
  });

  it('cancels a body its consumer never read, and keeps the consumer error', async () => {
    let cancelled = 0;
    r2.intercept = () => new Response(new ReadableStream({ cancel() { cancelled++; return new Promise(() => {}); } }));
    const error = new Error('disk full');
    await expect(store.streamObject('k', async () => { throw error; })).rejects.toBe(error);
    expect(cancelled).toBe(1);
    expect(r2.requests).toHaveLength(1);
  }, 2_000);

  it('simulates a request whose signal was already aborted', async () => {
    await expect(hang({ signal: AbortSignal.abort() })).rejects.toMatchObject({ name: 'AbortError' });
  }, 2_000);

  it('keeps the status when the error body is cut off', async () => {
    r2.intercept = () => new Response(new ReadableStream({ pull(controller) { controller.error(new TypeError('terminated')); } }), { status: 403 });
    await expect(store.getObject('k')).rejects.toMatchObject({ status: 403 });
    expect(r2.requests).toHaveLength(1);
  });

  it('times out and retries a response that stalls after its headers', async () => {
    let hits = 0;
    const server = createServer((_, response) => {
      response.writeHead(200, { 'content-length': 5 });
      if (++hits === 1) response.write('hel');
      else response.end('hello');
    });
    try {
      await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
      const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const impatient = new R2ObjectStore({ ...CONFIG, endpoint }, { timeoutMs: 200, maxAttempts: 2, retryBaseMs: 1 });
      expect((await impatient.getObject('k')).toString()).toBe('hello');
      expect(hits).toBe(2);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it('starts a stream again from the first byte when the connection drops', async () => {
    r2.objects.set('k', Buffer.from('hello'));
    let sent = false;
    r2.intercept = () => (r2.requests.length > 1 ? undefined : new Response(new ReadableStream({
      pull(controller) {
        if (sent) controller.error(new TypeError('terminated'));
        else controller.enqueue(Buffer.from('hel'));
        sent = true;
      },
    })));
    const attempts: string[] = [];
    await store.streamObject('k', async (chunks) => {
      const attempt = attempts.push('') - 1;
      for await (const chunk of chunks) attempts[attempt] += Buffer.from(chunk).toString();
    });
    expect(attempts.at(-1)).toBe('hello');
    expect(r2.requests).toHaveLength(2);
  });

  it('does not retry an error from the consumer', async () => {
    r2.objects.set('k', Buffer.from('hello'));
    const error = new Error('disk full');
    await expect(store.streamObject('k', async () => { throw error; })).rejects.toBe(error);
    expect(r2.requests).toHaveLength(1);
  });

  it('stops waiting for a retry when aborted', async () => {
    const slow = new R2ObjectStore(CONFIG, { fetchImpl: r2.fetch, retryBaseMs: 60_000 });
    const stop = new AbortController();
    r2.intercept = () => { setTimeout(() => stop.abort(), 5); return new Response('', { status: 503 }); };
    await expect(slow.getObject('k', stop.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(r2.requests).toHaveLength(1);
  });

  it('still times out after garbage collection when the caller passes a signal', async () => {
    setFlagsFromString('--expose-gc');
    const collect = setInterval(runInNewContext('gc') as () => void, 10);
    // Real fetch, because a fake one that listens to the signal would keep it alive.
    const silent = createServer(() => undefined);
    try {
      await new Promise<void>((resolve) => { silent.listen(0, '127.0.0.1', resolve); });
      const endpoint = `http://127.0.0.1:${(silent.address() as AddressInfo).port}`;
      const impatient = new R2ObjectStore({ ...CONFIG, endpoint }, { timeoutMs: 200, maxAttempts: 1 });
      await expect(impatient.getObject('k', new AbortController().signal)).rejects.toMatchObject({ name: 'R2RequestError', status: null });
    } finally {
      clearInterval(collect);
      silent.closeAllConnections();
      silent.close();
    }
  }, 2_000);

  it('lists every page and decodes XML entities', async () => {
    r2.pageSize = 2;
    const keys = ['p/a&b', 'p/c<d', 'p/e', 'p/f', 'p/g'];
    for (const key of [...keys, 'other/x']) r2.objects.set(key, Buffer.from(''));
    expect(await store.listObjects('p/')).toEqual(keys);
    expect(r2.requests).toHaveLength(3);
    expect(r2.requests[1]!.url).toContain('?continuation-token=page%2B%2F%3D2&list-type=2&prefix=p%2F');
  });

  it('lists a full page with more entities than the XML parser would expand', async () => {
    const contents = Array.from({ length: 1000 }, (_, i) => `<Contents><Key>p/${i}</Key><ETag>&quot;e&quot;</ETag></Contents>`).join('');
    r2.intercept = () => new Response(`<ListBucketResult><IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`);
    expect(await store.listObjects('p/')).toHaveLength(1000);
  });

  it.each([
    ['cut off mid-document', '<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>p/a</Key>', /malformed XML/],
    ['not XML', 'service unavailable', /invalid response/],
    ['a different document', '<Error><Code>Oops</Code></Error>', /no ListBucketResult/],
    ['an empty result', '<ListBucketResult/>', /invalid response/],
    ['no IsTruncated', '<ListBucketResult><Contents><Key>p/a</Key></Contents></ListBucketResult>', /no IsTruncated/],
    ['a non-boolean IsTruncated', '<ListBucketResult><IsTruncated>maybe</IsTruncated></ListBucketResult>', /no IsTruncated/],
    ['an entry without a key', '<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Size>1</Size></Contents></ListBucketResult>', /no Key/],
    ['truncated without a token', '<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>', /without a continuation token/],
  ])('rejects a listing that is %s', async (_, xml, message) => {
    r2.intercept = () => new Response(xml);
    await expect(store.listObjects('p/')).rejects.toThrow(message);
  });

  it.each(['0', '2', '-1', '1.0', 'one', ''])('rejects KeyCount %j for a one-entry page', async (count) => {
    r2.intercept = () => new Response(`<ListBucketResult><KeyCount>${count}</KeyCount><IsTruncated>false</IsTruncated><Contents><Key>p/a</Key></Contents></ListBucketResult>`);
    await expect(store.listObjects('p/')).rejects.toThrow(/KeyCount does not match/);
  });

  it('accepts a matching KeyCount, including zero', async () => {
    r2.intercept = () => new Response('<ListBucketResult><KeyCount>1</KeyCount><IsTruncated>false</IsTruncated><Contents><Key>p/a</Key></Contents></ListBucketResult>');
    expect(await store.listObjects('p/')).toEqual(['p/a']);
    r2.intercept = () => new Response('<ListBucketResult><KeyCount>0</KeyCount><IsTruncated>false</IsTruncated></ListBucketResult>');
    expect(await store.listObjects('p/')).toEqual([]);
  });

  it('rejects a continuation-token cycle', async () => {
    r2.intercept = () => new Response('<ListBucketResult><IsTruncated>true</IsTruncated>'
      + `<NextContinuationToken>${r2.requests.length % 2 ? 'a' : 'b'}</NextContinuationToken></ListBucketResult>`);
    await expect(store.listObjects('p/')).rejects.toThrow(/repeated a continuation token/);
    expect(r2.requests).toHaveLength(3);
  });
});

describe('hydrateManifestInputs', () => {
  const seed = (content: string) => r2.objects.set(inputObjectKey(store, sha256String(content)), Buffer.from(content));

  it('downloads missing and changed inputs', async () => {
    seed('one');
    seed('two');
    await put('raw/13d/b.json', 'old');
    const inputs = [manifestInput('raw/13d/a.json', 'one'), manifestInput('raw/13d/b.json', 'two')];
    expect(await hydrateManifestInputs(store, dir, { inputs })).toEqual({ downloaded: ['raw/13d/a.json', 'raw/13d/b.json'], skipped: [] });
    expect(await readFile(join(dir, 'raw/13d/a.json'), 'utf8')).toBe('one');
    expect(await readFile(join(dir, 'raw/13d/b.json'), 'utf8')).toBe('two');
    expect(await filesOnDisk()).toEqual(['a.json', 'b.json']);
  });

  it('makes no request for valid local files', async () => {
    await put('raw/a.json', 'one');
    expect(await hydrateManifestInputs(store, dir, { inputs: [manifestInput('raw/a.json', 'one')] }))
      .toEqual({ downloaded: [], skipped: ['raw/a.json'] });
    expect(r2.requests).toHaveLength(0);
  });

  it('refuses a symlinked parent directory, target file or directory in place of a file', async () => {
    seed('one');
    await mkdir(join(dir, 'outside'));
    await mkdir(join(dir, 'raw/folder.json'), { recursive: true });
    await symlink(join(dir, 'outside'), join(dir, 'raw/13d'));
    await symlink(join(dir, 'outside/a.json'), join(dir, 'raw/link.json'));
    for (const path of ['raw/13d/a.json', 'raw/13d/deep/a.json', 'raw/link.json', 'raw/folder.json']) {
      await expect(hydrateManifestInputs(store, dir, { inputs: [manifestInput(path, 'one')] })).rejects.toThrow(/is not a regular/);
    }
    expect(r2.requests).toHaveLength(0);
    expect(await readdir(join(dir, 'outside'))).toEqual([]);
  });

  it('refuses a parent directory swapped for a symlink during the download', async () => {
    seed('one');
    await mkdir(join(dir, 'outside'));
    await mkdir(join(dir, 'raw'));
    r2.intercept = async () => { await symlink(join(dir, 'outside'), join(dir, 'raw/13d')); return undefined; };
    await expect(hydrateManifestInputs(store, dir, { inputs: [manifestInput('raw/13d/a.json', 'one')] })).rejects.toThrow(/is not a regular directory/);
    expect(await readdir(join(dir, 'outside'))).toEqual([]);
  });

  it.each([['same size', 'eno'], ['different size', 'corrupted']])('rejects corrupt bytes (%s) and leaves nothing behind', async (_, corrupt) => {
    const input = manifestInput('raw/a.json', 'one');
    r2.objects.set(inputObjectKey(store, input.sha256), Buffer.from(corrupt));
    await expect(hydrateManifestInputs(store, dir, { inputs: [input] })).rejects.toThrow(/raw\/a\.json does not match/);
    expect(await filesOnDisk()).toEqual([]);
  });

  it('fails when R2 does not hold an input', async () => {
    await expect(hydrateManifestInputs(store, dir, { inputs: [manifestInput('raw/a.json', 'one')] })).rejects.toMatchObject({ status: 404 });
  });

  it.each(['../a', 'raw/../../a', '/etc/a', 'raw\\a', 'raw//a', './a', 'raw/.hidden', '', 'releases/current.json', 'cache/other/a.json', 'raw'])('rejects path %j before any request', async (path) => {
    seed('one');
    const inputs = [manifestInput('raw/ok.json', 'one'), manifestInput(path, 'one')];
    await expect(hydrateManifestInputs(store, dir, { inputs })).rejects.toThrow(/Unsafe input path/);
    expect(r2.requests).toHaveLength(0);
  });

  it.each([[['raw/a', 'raw/a/b.json']], [['raw/a/b.json', 'raw/a']]])('rejects a file that is also a directory: %j', async (paths) => {
    await expect(hydrateManifestInputs(store, dir, { inputs: paths.map((path) => manifestInput(path, 'one')) }))
      .rejects.toThrow('Unsafe input path: "raw/a" is also a directory');
    expect(r2.requests).toHaveLength(0);
  });

  it('retries 5xx', async () => {
    seed('one');
    r2.intercept = () => (r2.requests.length === 1 ? new Response('', { status: 502 }) : undefined);
    expect((await hydrateManifestInputs(store, dir, { inputs: [manifestInput('raw/a.json', 'one')] })).downloaded).toEqual(['raw/a.json']);
  });
});

describe('uploadImmutableInputs', () => {
  it('uploads missing objects with their exact hash and skips existing ones', async () => {
    await put('raw/a.json', 'one');
    await put('raw/b.json', 'two');
    await store.putObject(inputObjectKey(store, sha256String('one')), Buffer.from('one'));
    r2.requests.length = 0;
    expect(await uploadImmutableInputs(store, dir, ['raw/a.json', 'raw/b.json', 'raw/b.json'])).toEqual({ uploaded: ['raw/b.json'], skipped: ['raw/a.json'] });
    const puts = r2.requests.filter(({ method }) => method === 'PUT');
    expect(puts).toHaveLength(1);
    expect(puts[0]!.key).toBe(`activist-radar/inputs/sha256/${sha256String('two')}`);
    expect(puts[0]!.headers.get('x-amz-content-sha256')).toBe(sha256String('two'));
  });

  it('keeps both versions when a retried run writes different bytes to one path', async () => {
    const path = 'cache/extractions/x.json';
    await put(path, 'first attempt');
    await uploadImmutableInputs(store, dir, [path]);
    await put(path, 'second attempt');
    expect((await uploadImmutableInputs(store, dir, [path])).uploaded).toEqual([path]);
    await rm(join(dir, path));
    await hydrateManifestInputs(store, dir, { inputs: [manifestInput(path, 'second attempt')] });
    expect(await readFile(join(dir, path), 'utf8')).toBe('second attempt');
  });

  it.each([
    ['its size is wrong', 'truncated?', sha256String('one')],
    ['its recorded hash is wrong', 'eno', sha256String('eno')],
    ['it has no recorded hash', 'eno', undefined],
  ])('overwrites an existing object when %s', async (_, body, hash) => {
    await put('raw/a.json', 'one');
    const key = inputObjectKey(store, sha256String('one'));
    r2.objects.set(key, Buffer.from(body));
    if (hash) r2.hashes.set(key, hash);
    expect((await uploadImmutableInputs(store, dir, ['raw/a.json'])).uploaded).toEqual(['raw/a.json']);
    expect(r2.objects.get(key)!.toString()).toBe('one');
    expect((await uploadImmutableInputs(store, dir, ['raw/a.json'])).skipped).toEqual(['raw/a.json']);
  });

  it('overwrites an existing object when R2 reports no length', async () => {
    await put('raw/a.json', 'one');
    r2.intercept = ({ method }) => (method === 'HEAD' ? new Response(null, { headers: { 'x-amz-meta-sha256': sha256String('one') } }) : undefined);
    expect((await uploadImmutableInputs(store, dir, ['raw/a.json'])).uploaded).toEqual(['raw/a.json']);
  });

  it('uploads the verified bytes when a parent becomes a symlink during HEAD', async () => {
    await put('raw/a.json', 'one');
    await put('outside/a.json', 'secret');
    r2.intercept = async ({ method }) => {
      if (method === 'HEAD') {
        await rename(join(dir, 'raw'), join(dir, 'moved'));
        await symlink(join(dir, 'outside'), join(dir, 'raw'));
      }
      return undefined;
    };
    expect((await uploadImmutableInputs(store, dir, ['raw/a.json'])).uploaded).toEqual(['raw/a.json']);
    expect([...r2.objects].map(([key, body]) => [key, body.toString()])).toEqual([[inputObjectKey(store, sha256String('one')), 'one']]);
  });

  it('refuses symlinked or non-regular sources', async () => {
    await put('outside/secret.json', 'secret');
    await mkdir(join(dir, 'raw/folder.json'), { recursive: true });
    await symlink(join(dir, 'outside'), join(dir, 'raw/13d'));
    await symlink(join(dir, 'outside/secret.json'), join(dir, 'raw/link.json'));
    for (const path of ['raw/13d/secret.json', 'raw/link.json', 'raw/folder.json']) {
      await expect(uploadImmutableInputs(store, dir, [path])).rejects.toThrow(/is not a regular/);
    }
    expect(r2.requests).toHaveLength(0);
  });

  it('rejects on failure and stops starting uploads', async () => {
    for (const name of ['a', 'b', 'c']) await put(`raw/${name}.json`, name);
    r2.intercept = ({ method }) => (method === 'PUT' ? new Response('', { status: 403 }) : undefined);
    await expect(uploadImmutableInputs(store, dir, ['raw/a.json', 'raw/b.json', 'raw/c.json'], { concurrency: 1 })).rejects.toMatchObject({ status: 403 });
    expect(r2.methods()).toEqual(['HEAD', 'PUT']);
    expect(r2.objects.size).toBe(0);
  });

  it('stays within the concurrency limit', async () => {
    const paths = Array.from({ length: 10 }, (_, i) => `raw/${i}.json`);
    for (const path of paths) await put(path, path);
    let active = 0;
    let peak = 0;
    r2.intercept = async () => {
      peak = Math.max(peak, ++active);
      await new Promise((resolve) => setTimeout(resolve, 2));
      active--;
      return undefined;
    };
    await uploadImmutableInputs(store, dir, paths, { concurrency: 3 });
    expect(peak).toBe(3);
    expect(r2.objects.size).toBe(10);
  });

  it('rejects unsafe paths and missing files', async () => {
    await expect(uploadImmutableInputs(store, dir, ['../secret'])).rejects.toThrow(/Unsafe input path/);
    await expect(uploadImmutableInputs(store, dir, ['raw/none.json'])).rejects.toThrow(/raw\/none\.json is missing/);
    expect(r2.requests).toHaveLength(0);
  });
});

describe('extraction retry cache', () => {
  const KEY_A = 'a'.repeat(64);
  const KEY_B = 'b'.repeat(64);
  const PREFIX = 'activist-radar/retry-cache/extractions/';
  const local = (cacheKey: string) => `cache/extractions/${cacheKey}.json`;

  function sidecar(cacheKey: string, extra: object = {}): string {
    const value: CampaignExtractionSidecar = {
      schemaVersion: '1', promptVersion: '1', verifierVersion: '1', reconstructionVersion: '1', parserConfigDigest: 'digest', cacheKey,
      campaignKey: '0000320193:0001336528', aiProfile: 'test:model', provider: 'test', configuredPinnedModelId: 'model',
      structuredOutputMethod: 'json', generationParams: {}, extractionScope: 'full_current_state', status: 'withheld_extraction_failed',
      catalysts: [], verifierErrors: [], refusalReason: null, attemptCount: 1, extractedAt: '2026-12-05T10:00:00.000Z',
    };
    return JSON.stringify({ ...value, ...extra });
  }

  it('round-trips sidecars into a fresh runner', async () => {
    await put(local(KEY_A), sidecar(KEY_A));
    expect(await uploadExtractionRetryCache(store, dir, [local(KEY_A)])).toEqual({ uploaded: [local(KEY_A)], rejected: [] });
    expect([...r2.objects.keys()]).toEqual([`${PREFIX}${KEY_A}.json`]);
    await rm(join(dir, 'cache'), { recursive: true });
    expect(await hydrateExtractionRetryCache(store, dir)).toEqual({ downloaded: [local(KEY_A)], skipped: [], rejected: [] });
    expect(await readFile(join(dir, local(KEY_A)), 'utf8')).toBe(sidecar(KEY_A));
  });

  it('keeps an existing local sidecar without downloading it', async () => {
    await put(local(KEY_A), sidecar(KEY_A));
    r2.objects.set(`${PREFIX}${KEY_A}.json`, Buffer.from('ignored'));
    expect((await hydrateExtractionRetryCache(store, dir)).skipped).toEqual([local(KEY_A)]);
    expect(r2.requests).toHaveLength(1);
  });

  it('replaces an invalid local sidecar with the valid remote copy', async () => {
    r2.objects.set(`${PREFIX}${KEY_A}.json`, Buffer.from(sidecar(KEY_A)));
    for (const invalid of ['{truncated', sidecar(KEY_B), sidecar(KEY_A, { syntheticDemo: true })]) {
      await put(local(KEY_A), invalid);
      expect((await hydrateExtractionRetryCache(store, dir)).downloaded).toEqual([local(KEY_A)]);
      expect(await readFile(join(dir, local(KEY_A)), 'utf8')).toBe(sidecar(KEY_A));
    }
  });

  it('rejects synthetic demo sidecars in both directions', async () => {
    const demo = sidecar(KEY_A, { syntheticDemo: true });
    r2.objects.set(`${PREFIX}${KEY_A}.json`, Buffer.from(demo));
    expect(await hydrateExtractionRetryCache(store, dir)).toEqual({ downloaded: [], skipped: [], rejected: [`${PREFIX}${KEY_A}.json`] });
    expect(await filesOnDisk()).toEqual([]);
    await put(local(KEY_A), demo);
    expect(await uploadExtractionRetryCache(store, dir, [local(KEY_A)])).toEqual({ uploaded: [], rejected: [local(KEY_A)] });
    expect(r2.methods()).not.toContain('PUT');
  });

  it('refuses a symlinked cache directory in both directions', async () => {
    await put(`outside/${KEY_A}.json`, sidecar(KEY_A));
    await mkdir(join(dir, 'cache'));
    await symlink(join(dir, 'outside'), join(dir, 'cache/extractions'));
    r2.objects.set(`${PREFIX}${KEY_B}.json`, Buffer.from(sidecar(KEY_B)));
    await expect(hydrateExtractionRetryCache(store, dir)).rejects.toThrow(/is not a regular directory/);
    await expect(uploadExtractionRetryCache(store, dir, [local(KEY_A)])).rejects.toThrow(/is not a regular directory/);
    expect(await readdir(join(dir, 'outside'))).toEqual([`${KEY_A}.json`]);
    expect(r2.methods()).not.toContain('PUT');
  });

  it('rejects malformed names, invalid JSON and mismatched sidecars from R2', async () => {
    const bad = {
      [`${PREFIX}${KEY_A}.json`]: '{not json',
      [`${PREFIX}${KEY_B}.json`]: sidecar(KEY_A),
      [`${PREFIX}${'c'.repeat(64)}.json`]: '{}',
      [`${PREFIX}${'A'.repeat(64)}.json`]: sidecar(KEY_A),
      [`${PREFIX}nested/${KEY_A}.json`]: sidecar(KEY_A),
      [`${PREFIX}../${KEY_A}.json`]: sidecar(KEY_A),
      [`${PREFIX}notes.json`]: '{}',
    };
    for (const [key, body] of Object.entries(bad)) r2.objects.set(key, Buffer.from(body));
    const result = await hydrateExtractionRetryCache(store, dir);
    expect(result).toEqual({ downloaded: [], skipped: [], rejected: Object.keys(bad).sort() });
    expect(await filesOnDisk()).toEqual([]);
  });

  it('does not upload malformed paths or invalid sidecars', async () => {
    await put(local(KEY_B), '{truncated');
    const paths = [local(KEY_B), 'cache/extractions/../../secret.json', 'cache/extractions/short.json', `raw/${KEY_A}.json`];
    expect(await uploadExtractionRetryCache(store, dir, paths)).toEqual({ uploaded: [], rejected: [...paths].sort() });
    expect(r2.requests).toHaveLength(0);
  });
});
