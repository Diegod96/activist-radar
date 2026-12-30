/**
 * Cloudflare R2 sync for refresh inputs, over R2's S3-compatible API with no SDK dependency.
 *
 * Publication order is "objects first, pointer last": upload every new input before the Postgres
 * transaction that moves the release pointer commits, so a published manifest never names an
 * object R2 does not hold. A failed publish leaves only unreferenced objects behind.
 *
 * Bucket layout, under the configured prefix:
 *   inputs/sha256/<hex>              release inputs, manifests and checkpoints, keyed by their own bytes
 *   retry-cache/extractions/<hex>.json  validated LLM sidecars that no release has published yet
 *   candidate.json                   the release a protected refresh prepared last: see publication-store.ts
 *   journal/<generation>.json        signed publication journal, never overwritten: see publication-store.ts
 *   journal-receipt.json             last acknowledged journal entry, possibly in another bucket
 */
import { createHmac, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { isSyntheticDemoExtraction } from '../ai/sample-provenance.ts';
import { CampaignExtractionSidecarSchema, type ManifestInput, type ReleaseManifest } from '../shared/contracts.ts';
import { canonicalJson, sha256Buffer, sha256File, sha256String } from '../shared/hash.ts';
import { CorruptReleaseError, type StoredRelease } from '../shared/publication.ts';

const DEFAULT_PREFIX = 'activist-radar';
const DEFAULT_CONCURRENCY = 4;
const EXTRACTIONS_DIR = 'cache/extractions';
/** The same roots the refresh accepts in a retained manifest. */
const INPUT_ROOT = /^(raw|cache\/(parsed-exhibits|extractions)|config)\//;
const SIDECAR_NAME = /^[a-f0-9]{64}\.json$/;

export interface R2SyncConfig {
  /** Origin only, e.g. `https://<accountId>.r2.cloudflarestorage.com`. */
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Key prefix without leading or trailing slashes. */
  prefix: string;
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/**
 * Null when no R2 variable is set (local/offline mode).
 * @throws on partial or malformed configuration. Messages name variables, never their values.
 */
export function r2ConfigFromEnv(env: NodeJS.ProcessEnv = process.env): R2SyncConfig | null {
  const read = (name: string) => env[name]?.trim() || undefined;
  const bucket = read('R2_BUCKET');
  const accessKeyId = read('R2_ACCESS_KEY_ID');
  const secretAccessKey = read('R2_SECRET_ACCESS_KEY');
  const endpoint = read('R2_ENDPOINT');
  const accountId = read('R2_ACCOUNT_ID');
  const prefix = read('R2_PREFIX');
  if (![bucket, accessKeyId, secretAccessKey, endpoint, accountId, prefix].some(Boolean)) return null;

  if (!bucket || !accessKeyId || !secretAccessKey || !(endpoint || accountId)) {
    const missing = [
      !bucket && 'R2_BUCKET',
      !accessKeyId && 'R2_ACCESS_KEY_ID',
      !secretAccessKey && 'R2_SECRET_ACCESS_KEY',
      !(endpoint || accountId) && 'R2_ENDPOINT or R2_ACCOUNT_ID',
    ].filter(Boolean);
    throw new Error(`Incomplete R2 configuration. Missing: ${missing.join(', ')}. Set every R2 variable or none.`);
  }
  if (!/^[a-z0-9][a-z0-9-]*$/.test(bucket)) throw new Error('R2_BUCKET is not a valid bucket name.');
  if (!endpoint && !/^[A-Za-z0-9]+$/.test(accountId!)) throw new Error('R2_ACCOUNT_ID is not a valid account ID.');

  const normalizedPrefix = (prefix ?? DEFAULT_PREFIX).replace(/^\/+|\/+$/g, '');
  if (!isSafeRelativePath(normalizedPrefix)) throw new Error('R2_PREFIX is not a valid key prefix.');
  return {
    endpoint: endpoint ? endpointOrigin(endpoint) : `https://${accountId}.r2.cloudflarestorage.com`,
    bucket,
    accessKeyId,
    secretAccessKey,
    prefix: normalizedPrefix,
  };
}

function endpointOrigin(raw: string): string {
  const url = URL.canParse(raw) ? new URL(raw) : null;
  // The Cloudflare dashboard shows the endpoint with the bucket appended, which would double the bucket.
  // Plain http never leaves this machine, as with a local stand-in for the bucket.
  const loopback = url?.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (!url || (url.protocol !== 'https:' && !loopback) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('R2_ENDPOINT must be an https origin with no bucket path, credentials or query.');
  }
  return url.origin;
}

// ---------------------------------------------------------------------------
// AWS Signature Version 4
// ---------------------------------------------------------------------------

/** RFC 3986 encoding as SigV4 requires; encodeURIComponent leaves `!'()*` bare. */
function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function encodeQuery(query: Record<string, string>): string {
  return Object.entries(query)
    .map(([name, value]) => [encodeRfc3986(name), encodeRfc3986(value)] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, value]) => `${name}=${value}`)
    .join('&');
}

interface SignS3RequestOptions {
  method: string;
  /** Path and query must already be RFC 3986 encoded, with the query sorted by name. */
  url: URL;
  payloadSha256: string;
  accessKeyId: string;
  secretAccessKey: string;
  now: Date;
  /** Extra headers to sign, with lowercase names. */
  headers?: Record<string, string>;
  /** R2 always uses `auto`. */
  region?: string;
}

/** Returns the headers to send. `host` is signed but omitted, because fetch derives it from the URL. */
export function signS3Request(options: SignS3RequestOptions): Record<string, string> {
  const { method, url, payloadSha256, accessKeyId, secretAccessKey, region = 'auto' } = options;
  const amzDate = options.now.toISOString().replace(/[-:]|\.\d{3}/g, '');
  const day = amzDate.slice(0, 8);
  const headers: Record<string, string> = {
    ...options.headers,
    'x-amz-content-sha256': payloadSha256,
    'x-amz-date': amzDate,
  };
  const canonical = Object.entries({ ...headers, host: url.host }).sort(([a], [b]) => (a < b ? -1 : 1));
  const signedHeaders = canonical.map(([name]) => name).join(';');
  const canonicalRequest = [
    method,
    url.pathname,
    url.search.slice(1),
    ...canonical.map(([name, value]) => `${name}:${value.trim().replace(/ +/g, ' ')}`),
    '',
    signedHeaders,
    payloadSha256,
  ].join('\n');
  const scope = `${day}/${region}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256String(canonicalRequest)].join('\n');
  const hmac = (key: string | Buffer, data: string) => createHmac('sha256', key).update(data, 'utf8').digest();
  const signingKey = [day, region, 's3', 'aws4_request'].reduce<string | Buffer>(hmac, `AWS4${secretAccessKey}`);
  const signature = hmac(signingKey, stringToSign).toString('hex');
  return {
    ...headers,
    authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

// ---------------------------------------------------------------------------
// Object store
// ---------------------------------------------------------------------------

export class R2RequestError extends Error {
  override readonly name = 'R2RequestError';
  /** Null when no HTTP response arrived. */
  readonly status: number | null;

  constructor(message: string, status: number | null) {
    super(message);
    this.status = status;
  }
}

interface R2ObjectStoreOptions {
  fetchImpl?: typeof fetch;
  now?: () => Date;
  /** Total tries per request, including the first. */
  maxAttempts?: number;
  /** Delay before the first retry; doubles on each further retry. */
  retryBaseMs?: number;
  /** Per-attempt limit, covering the response body. */
  timeoutMs?: number;
}

interface R2Response<T> {
  status: number;
  headers: Headers;
  body: T;
}

interface R2RequestOptions {
  query?: Record<string, string>;
  body?: Buffer;
  headers?: Record<string, string>;
  allow404?: boolean;
  signal?: AbortSignal;
}

const EMPTY_BODY = Buffer.alloc(0);
/** S3 errors are well under 1 KB. */
const MAX_ERROR_BYTES = 8 * 1024;

async function readAll(chunks: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const parts: Uint8Array[] = [];
  for await (const chunk of chunks) parts.push(chunk);
  return Buffer.concat(parts);
}

/** Only the S3 error code is safe to surface: signature errors echo the access key ID. The status stands even if the body fails. */
async function readErrorCode(body: Response['body']): Promise<string | undefined> {
  if (body === null) return undefined;
  const reader = body.getReader();
  let text = '';
  let code: string | undefined;
  try {
    while (code === undefined && text.length < MAX_ERROR_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      text += Buffer.from(value.subarray(0, MAX_ERROR_BYTES - text.length)).toString('latin1');
      code = /<Code>([A-Za-z0-9]+)<\/Code>/.exec(text)?.[1];
    }
  } catch {
    // The code is only a detail of the message.
  } finally {
    reader.releaseLock();
  }
  return code;
}

/** Methods take full bucket keys. Build prefixed ones with `key()`. */
export class R2ObjectStore {
  readonly #config: R2SyncConfig;
  readonly #fetch: typeof fetch;
  readonly #now: () => Date;
  readonly #maxAttempts: number;
  readonly #retryBaseMs: number;
  readonly #timeoutMs: number;

  constructor(config: R2SyncConfig, options: R2ObjectStoreOptions = {}) {
    this.#config = config;
    this.#fetch = options.fetchImpl ?? fetch;
    this.#now = options.now ?? (() => new Date());
    this.#maxAttempts = options.maxAttempts ?? 4;
    this.#retryBaseMs = options.retryBaseMs ?? 500;
    this.#timeoutMs = options.timeoutMs ?? 10 * 60_000;
  }

  /** Bucket key for a path under the configured prefix. */
  key(path: string): string {
    return `${this.#config.prefix}/${path}`;
  }

  /** `sha256` is the hash `putObject` recorded, absent on objects written by other tools. */
  async headObject(key: string): Promise<{ exists: boolean; contentLength?: number; etag?: string; sha256?: string }> {
    const { status, headers } = await this.#request('HEAD', key, readAll, { allow404: true });
    if (status === 404) return { exists: false };
    const length = headers.get('content-length');
    const etag = headers.get('etag');
    const sha256 = headers.get('x-amz-meta-sha256');
    return {
      exists: true,
      ...(length !== null ? { contentLength: Number(length) } : {}),
      ...(etag !== null ? { etag } : {}),
      ...(sha256 !== null ? { sha256 } : {}),
    };
  }

  getObject(key: string, signal?: AbortSignal): Promise<Buffer> {
    return this.streamObject(key, readAll, signal);
  }

  /**
   * Passes the object's bytes to `consume` as they arrive. A dropped connection calls it again from the first byte.
   * An error of its own is rethrown without a retry.
   */
  async streamObject<T>(key: string, consume: (chunks: AsyncIterable<Uint8Array>) => Promise<T>, signal?: AbortSignal): Promise<T> {
    return (await this.#request('GET', key, consume, { signal })).body;
  }

  /**
   * With `replaces`, the store writes only if the key still holds that ETag, or nothing at all for null, and decides that in the
   * same step as the write. Otherwise this throws `R2RequestError` with status 412. A retry after a lost answer can get that for
   * its own write, so read the object back before calling it lost.
   */
  async putObject(key: string, body: Buffer, contentType = 'application/octet-stream', replaces?: string | null): Promise<void> {
    await this.#request('PUT', key, readAll, {
      body,
      headers: {
        'content-type': contentType,
        'x-amz-meta-sha256': sha256Buffer(body),
        ...(replaces === null ? { 'if-none-match': '*' } : replaces !== undefined ? { 'if-match': replaces } : {}),
      },
    });
  }

  async listObjects(prefix: string): Promise<string[]> {
    const keys: string[] = [];
    const seenTokens = new Set<string>();
    let token: string | undefined;
    do {
      const { body } = await this.#request('GET', '', readAll, {
        query: { 'list-type': '2', prefix, ...(token ? { 'continuation-token': token } : {}) },
      });
      const page = parseListPage(body.toString('utf8'));
      keys.push(...page.keys);
      token = page.nextToken;
      if (token !== undefined && seenTokens.has(token)) throw new R2RequestError('R2 list repeated a continuation token.', 200);
      if (token !== undefined) seenTokens.add(token);
    } while (token !== undefined);
    return keys;
  }

  async #request<T>(
    method: 'GET' | 'HEAD' | 'PUT',
    key: string,
    consume: (chunks: AsyncIterable<Uint8Array>) => Promise<T>,
    options: R2RequestOptions = {},
  ): Promise<R2Response<T>> {
    // URL parsing would collapse dot segments and so send the request to a different key.
    if (key.split('/').some((part) => part === '.' || part === '..')) throw new Error('R2 keys must not contain dot segments.');
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.#attempt(method, key, consume, options);
      } catch (error) {
        options.signal?.throwIfAborted();
        if (!(error instanceof R2RequestError) || attempt >= this.#maxAttempts) throw error;
        if (error.status !== null && error.status !== 429 && error.status < 500) throw error;
      }
      await delay(this.#retryBaseMs * 2 ** (attempt - 1), undefined, { signal: options.signal });
    }
  }

  /** Throws `R2RequestError` for every failure of the request itself, and passes on what `consume` throws. */
  async #attempt<T>(
    method: 'GET' | 'HEAD' | 'PUT',
    key: string,
    consume: (chunks: AsyncIterable<Uint8Array>) => Promise<T>,
    options: R2RequestOptions,
  ): Promise<R2Response<T>> {
    const { endpoint, bucket, accessKeyId, secretAccessKey } = this.#config;
    const path = [bucket, ...(key ? key.split('/') : [])].map(encodeRfc3986).join('/');
    const query = options.query ? `?${encodeQuery(options.query)}` : '';
    const url = new URL(`${endpoint}/${path}${query}`);
    const payloadSha256 = sha256Buffer(options.body ?? EMPTY_BODY);
    const label = `R2 ${method} ${key || `list ${options.query?.prefix ?? ''}`}`;
    const timeout = AbortSignal.timeout(this.#timeoutMs);
    const interrupted = (error: unknown) => {
      const { name, cause } = error as Error & { cause?: { code?: string } };
      return new R2RequestError(`${label} failed before a complete response arrived (${cause?.code ?? name}).`, null);
    };

    let unread: Response['body'] = null;
    try {
      const response = await this.#fetch(url, {
        method,
        headers: {
          ...signS3Request({ method, url, payloadSha256, accessKeyId, secretAccessKey, now: this.#now(), headers: options.headers }),
          // Compressed responses omit the stored Content-Length.
          'accept-encoding': 'identity',
        },
        ...(options.body ? { body: options.body as Uint8Array<ArrayBuffer> } : {}),
        redirect: 'manual',
        signal: options.signal ? AbortSignal.any([timeout, options.signal]) : timeout,
      }).catch((error: unknown) => { throw interrupted(error); });
      unread = response.body;
      const { status, headers } = response;
      // Any other success, such as 206, does not carry the whole object.
      if (method === 'GET' ? status === 200 : response.ok || (status === 404 && options.allow404)) {
        return { status, headers, body: await consume(readChunks(response.body, interrupted)) };
      }
      if (response.ok) throw new R2RequestError(`${label} returned unexpected HTTP ${status}.`, status);
      const code = await readErrorCode(response.body);
      throw new R2RequestError(`${label} failed with HTTP ${status}${code ? ` (${code})` : ''}.`, status);
    } finally {
      // Frees the connection when the body was not read to its end. Not awaited, so a stalled body cannot delay or replace the result.
      void unread?.cancel().catch(() => undefined);
      // Node holds the sources of `AbortSignal.any` weakly, so an unreferenced timeout can be collected and never fire.
      keepAlive(timeout);
    }
  }
}

function keepAlive(_: AbortSignal): void {}

/** Leaves cancelling to the request, which does not wait for it. */
async function* readChunks(body: Response['body'], interrupted: (error: unknown) => Error): AsyncGenerator<Uint8Array> {
  if (body === null) return;
  try {
    yield* body.values({ preventCancel: true });
  } catch (error) {
    throw interrupted(error);
  }
}

// Entities are decoded by decodeXml: the parser caps expansions, and a full page of quoted ETags can exceed the cap.
const listParser = new XMLParser({
  ignoreAttributes: true,
  parseTagValue: false,
  processEntities: false,
  removeNSPrefix: true,
  trimValues: false,
  isArray: (name) => name === 'Contents',
});

/** Rejects anything short of a complete page, because a partial listing looks like missing objects. */
function parseListPage(xml: string): { keys: string[]; nextToken?: string } {
  const invalid = (reason: string) => new R2RequestError(`R2 list returned an invalid response: ${reason}.`, 200);
  if (XMLValidator.validate(xml) !== true) throw invalid('malformed XML');
  const { ListBucketResult: result } = listParser.parse(xml) as { ListBucketResult?: Record<string, unknown> | string };
  if (typeof result !== 'object') throw invalid('no ListBucketResult');
  const { Contents: contents = [], IsTruncated: truncated, KeyCount: keyCount, NextContinuationToken: next } = result;
  if (truncated !== 'true' && truncated !== 'false') throw invalid('no IsTruncated flag');
  const keys = (contents as Array<{ Key?: unknown }>).map(({ Key: key }) => {
    if (typeof key !== 'string' || key === '') throw invalid('an entry has no Key');
    return decodeXml(key);
  });
  // Without a delimiter there are no CommonPrefixes, so KeyCount counts exactly these entries.
  if (keyCount !== undefined && (typeof keyCount !== 'string' || !/^\d+$/.test(keyCount) || Number(keyCount) !== keys.length)) {
    throw invalid('KeyCount does not match the entries');
  }
  if (truncated === 'false') return { keys };
  if (typeof next !== 'string' || next === '') throw invalid('truncated without a continuation token');
  return { keys, nextToken: decodeXml(next) };
}

function decodeXml(text: string): string {
  const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  return text.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|(amp|lt|gt|quot|apos));/g, (_, hex?: string, dec?: string, name?: string) =>
    name ? named[name]! : String.fromCodePoint(hex ? parseInt(hex, 16) : Number(dec)));
}

// ---------------------------------------------------------------------------
// Release inputs
// ---------------------------------------------------------------------------

interface SyncOptions {
  /** Parallel file transfers. Each holds one whole file in memory. Default 4. */
  concurrency?: number;
}

/**
 * Release inputs are keyed by content, not path. Some paths are not content-addressed: an
 * extraction sidecar is named for its prompt inputs, so a retried run can write different bytes
 * to the same path. A path key would then keep the first bytes and break the later manifest's hash.
 */
export function inputObjectKey(store: R2ObjectStore, sha256: string): string {
  return store.key(`inputs/sha256/${sha256}`);
}

/**
 * Downloads every manifest input that is missing or changed locally.
 * @throws if an object is missing or its bytes do not match the manifest; nothing unverified is
 * ever placed at an input path.
 */
export async function hydrateManifestInputs(
  store: R2ObjectStore,
  dataDir: string,
  manifest: Pick<ReleaseManifest, 'inputs'>,
  options: SyncOptions = {},
): Promise<{ downloaded: string[]; skipped: string[] }> {
  assertInputPaths(manifest.inputs.map(({ path }) => path));
  const downloaded: string[] = [];
  const skipped: string[] = [];
  await forEachBounded(manifest.inputs, options.concurrency, async (input, signal) => {
    if (await matchesInput(dataDir, input)) {
      skipped.push(input.path);
      return;
    }
    const body = await store.getObject(inputObjectKey(store, input.sha256), signal);
    if (body.length !== input.bytes || sha256Buffer(body) !== input.sha256) {
      throw new CorruptReleaseError(`R2 object ${input.sha256} for ${input.path} does not match the manifest size and SHA-256.`);
    }
    await writeAtomic(dataDir, input.path, body);
    downloaded.push(input.path);
  });
  return { downloaded: downloaded.sort(), skipped: skipped.sort() };
}

/**
 * Uploads new inputs. Await this after `promoteAttempt` and before the publish transaction commits.
 * It rejects if any upload fails, so the caller must let that rejection abort the publish.
 */
export async function uploadImmutableInputs(
  store: R2ObjectStore,
  dataDir: string,
  relativePaths: readonly string[],
  options: SyncOptions = {},
): Promise<{ uploaded: string[]; skipped: string[] }> {
  const paths = [...new Set(relativePaths)];
  assertInputPaths(paths);
  const uploaded: string[] = [];
  const skipped: string[] = [];
  await forEachBounded(paths, options.concurrency, async (path) => {
    // Read once, so the bytes hashed for the key are the bytes uploaded even if the file changes meanwhile.
    const body = await readRegularFile(dataDir, path);
    if (body === null) throw new Error(`Input ${path} is missing.`);
    (await putByContent(store, body, contentTypeFor(path)) ? uploaded : skipped).push(path);
  });
  return { uploaded: uploaded.sort(), skipped: skipped.sort() };
}

/**
 * Uploads the manifest and checkpoint of a prepared release under their digests, as canonical JSON. Await this before the
 * release is reserved: `createFreshReleaseVerifier` reads both back, so without them nothing is reserved, admitted or
 * confirmed. The control journal names both digests, so the journal and the bucket alone are then enough to find them.
 */
export async function uploadReleaseDocuments(store: R2ObjectStore, { manifest, checkpoint }: StoredRelease): Promise<void> {
  for (const document of [manifest, checkpoint ?? null]) {
    if (document !== null) await putByContent(store, Buffer.from(canonicalJson(document)), 'application/json');
  }
}

/** Returns false when the object was already there. */
async function putByContent(store: R2ObjectStore, body: Buffer, contentType: string): Promise<boolean> {
  const sha256 = sha256Buffer(body);
  const key = inputObjectKey(store, sha256);
  const head = await store.headObject(key);
  if (head.exists && head.contentLength === body.length && head.sha256 === sha256) return false;
  await store.putObject(key, body, contentType);
  return true;
}

// ---------------------------------------------------------------------------
// Extraction retry cache
// ---------------------------------------------------------------------------

/**
 * Restores sidecars from earlier failed or budget-capped runs into `<refreshDir>/cache/extractions`.
 * Anything that is not a valid sidecar for its own file name is rejected rather than written,
 * because the extraction cache reader aborts the run on a corrupt file. An invalid local sidecar is
 * replaced when R2 holds a valid one.
 */
export async function hydrateExtractionRetryCache(
  store: R2ObjectStore,
  refreshDir: string,
  options: SyncOptions = {},
): Promise<{ downloaded: string[]; skipped: string[]; rejected: string[] }> {
  const prefix = retryCacheKey(store, '');
  const downloaded: string[] = [];
  const skipped: string[] = [];
  const rejected: string[] = [];
  await forEachBounded(await store.listObjects(prefix), options.concurrency, async (key, signal) => {
    const name = key.slice(prefix.length);
    if (!key.startsWith(prefix) || !SIDECAR_NAME.test(name)) {
      rejected.push(key);
      return;
    }
    const path = `${EXTRACTIONS_DIR}/${name}`;
    const existing = await readRegularFile(refreshDir, path);
    if (existing && isSidecarFor(name, existing)) {
      skipped.push(path);
      return;
    }
    const body = await store.getObject(key, signal);
    if (!isSidecarFor(name, body)) {
      rejected.push(key);
      return;
    }
    await writeAtomic(refreshDir, path, body);
    downloaded.push(path);
  });
  return { downloaded: downloaded.sort(), skipped: skipped.sort(), rejected: rejected.sort() };
}

/**
 * Saves sidecars for later runs. Existing objects are overwritten, so a bad one gets replaced.
 * Paths other than `cache/extractions/<64-hex>.json`, and invalid sidecars, are returned as rejected.
 */
export async function uploadExtractionRetryCache(
  store: R2ObjectStore,
  refreshDir: string,
  relativePaths: readonly string[],
  options: SyncOptions = {},
): Promise<{ uploaded: string[]; rejected: string[] }> {
  const uploaded: string[] = [];
  const rejected: string[] = [];
  await forEachBounded([...new Set(relativePaths)], options.concurrency, async (path) => {
    const name = path.startsWith(`${EXTRACTIONS_DIR}/`) ? path.slice(EXTRACTIONS_DIR.length + 1) : '';
    if (!SIDECAR_NAME.test(name)) {
      rejected.push(path);
      return;
    }
    const body = await readRegularFile(refreshDir, path);
    if (body === null) throw new Error(`Sidecar ${path} is missing.`);
    if (!isSidecarFor(name, body)) {
      rejected.push(path);
      return;
    }
    await store.putObject(retryCacheKey(store, name), body, 'application/json');
    uploaded.push(path);
  });
  return { uploaded: uploaded.sort(), rejected: rejected.sort() };
}

function retryCacheKey(store: R2ObjectStore, name: string): string {
  return store.key(`retry-cache/extractions/${name}`);
}

/** Mirrors the checks in `readExtractionSidecar`, which throws where this returns false. */
function isSidecarFor(name: string, body: Buffer): boolean {
  try {
    const json: unknown = JSON.parse(body.toString('utf8'));
    if (isSyntheticDemoExtraction(json)) return false;
    const sidecar = CampaignExtractionSidecarSchema.safeParse(json);
    return sidecar.success && `${sidecar.data.cacheKey}.json` === name;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Files and concurrency
// ---------------------------------------------------------------------------

/** Dot-prefixed parts cover `.` and `..`, and match the hidden names the refresh pipeline rejects. */
function isSafeRelativePath(path: string): boolean {
  return !/[\\\0]/.test(path) && path.split('/').every((part) => part !== '' && !part.startsWith('.'));
}

export function assertInputPaths(paths: readonly string[]): void {
  const seen = new Set<string>();
  for (const path of paths) {
    if (!INPUT_ROOT.test(path) || !isSafeRelativePath(path)) throw new Error(`Unsafe input path: ${JSON.stringify(path)}`);
    if (seen.has(path)) throw new Error(`Duplicate input path: ${JSON.stringify(path)}`);
    seen.add(path);
  }
  for (const path of paths) {
    for (let end = path.indexOf('/'); end !== -1; end = path.indexOf('/', end + 1)) {
      const parent = path.slice(0, end);
      if (seen.has(parent)) throw new Error(`Unsafe input path: ${JSON.stringify(parent)} is also a directory`);
    }
  }
}

/**
 * Size of the regular file at `root/path`, or null when it does not exist.
 * @throws if anything below `root` is a symlink or the wrong type, so a transfer cannot leave `root`.
 */
async function regularFileSize(root: string, path: string): Promise<number | null> {
  const parts = path.split('/');
  let current = root;
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    let info;
    try {
      info = await lstat(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    const isLeaf = index === parts.length - 1;
    if (isLeaf && info.isFile()) return info.size;
    if (isLeaf || !info.isDirectory()) {
      throw new Error(`Refusing ${path}: ${parts.slice(0, index + 1).join('/')} is not a regular ${isLeaf ? 'file' : 'directory'}.`);
    }
  }
  return null;
}

/** Reads through one handle, and only after confirming it is the file the checked path names. */
async function readRegularFile(root: string, path: string): Promise<Buffer | null> {
  if (await regularFileSize(root, path) === null) return null;
  const file = await open(join(root, path), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = await file.stat({ bigint: true });
    // A parent swapped for a symlink before the open is caught here; a later swap cannot affect the handle.
    await regularFileSize(root, path);
    const named = await lstat(join(root, path), { bigint: true });
    if (!opened.isFile() || opened.dev !== named.dev || opened.ino !== named.ino) throw new Error(`Refusing ${path}: it changed while being opened.`);
    return await file.readFile();
  } finally {
    await file.close();
  }
}

async function matchesInput(dataDir: string, input: ManifestInput): Promise<boolean> {
  return await regularFileSize(dataDir, input.path) === input.bytes && await sha256File(join(dataDir, input.path)) === input.sha256;
}

/** The dot-prefixed temp name keeps an interrupted write out of input scans. */
async function writeAtomic(root: string, path: string, body: Buffer): Promise<void> {
  // Checked again here because the download may have taken minutes.
  await regularFileSize(root, path);
  const target = join(root, path);
  const parent = dirname(target);
  await mkdir(parent, { recursive: true });
  const tmpPath = join(parent, `.r2-${randomUUID()}.tmp`);
  let renamed = false;
  try {
    const file = await open(tmpPath, 'wx');
    try {
      await file.writeFile(body);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(tmpPath, target);
    renamed = true;
  } finally {
    if (!renamed) await rm(tmpPath, { force: true }).catch(() => undefined);
  }
  await syncDirectory(parent).catch(() => undefined);
}

/** Best effort: some filesystems cannot fsync a directory. */
async function syncDirectory(path: string): Promise<void> {
  const directory = await open(path, 'r');
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

function contentTypeFor(path: string): string {
  return path.endsWith('.json') ? 'application/json' : 'application/octet-stream';
}

export function assertConcurrency(concurrency: number): void {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new Error('Concurrency must be a positive integer.');
}

/** The first failure stops new work and aborts `signal`. Rejects with it once running work has settled. */
export async function forEachBounded<T>(
  items: readonly T[],
  concurrency: number = DEFAULT_CONCURRENCY,
  run: (item: T, signal: AbortSignal) => Promise<void>,
): Promise<void> {
  assertConcurrency(concurrency);
  const errors: unknown[] = [];
  const stop = new AbortController();
  let next = 0;
  const worker = async () => {
    while (next < items.length && errors.length === 0) {
      try {
        await run(items[next++]!, stop.signal);
      } catch (error) {
        errors.push(error);
        stop.abort();
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  if (errors.length > 0) throw errors[0];
}
