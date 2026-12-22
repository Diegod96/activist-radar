/**
 * Cloudflare R2 sync for refresh inputs, over R2's S3-compatible API with no SDK dependency.
 *
 * Publication order is "objects first, pointer last": upload every new input before the Postgres
 * transaction that moves the release pointer commits, so a published manifest never names an
 * object R2 does not hold. A failed publish leaves only unreferenced objects behind.
 *
 * Bucket layout, under the configured prefix:
 *   inputs/sha256/<hex>              release inputs, keyed by their own bytes
 *   retry-cache/extractions/<hex>.json  validated LLM sidecars that no release has published yet
 */
import { createHmac, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { isSyntheticDemoExtraction } from '../ai/sample-provenance.ts';
import { CampaignExtractionSidecarSchema, type ManifestInput, type ReleaseManifest } from '../shared/contracts.ts';
import { sha256Buffer, sha256File, sha256String } from '../shared/hash.ts';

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
  if (url?.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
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

export interface SignS3RequestOptions {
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

export interface R2ObjectStoreOptions {
  fetchImpl?: typeof fetch;
  now?: () => Date;
  /** Total tries per request, including the first. */
  maxAttempts?: number;
  /** Delay before the first retry; doubles on each further retry. */
  retryBaseMs?: number;
  /** Per-attempt limit, covering the response body. */
  timeoutMs?: number;
}

interface R2Response {
  status: number;
  headers: Headers;
  body: Buffer;
}

const EMPTY_BODY = Buffer.alloc(0);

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
    const { status, headers } = await this.#request('HEAD', key, { allow404: true });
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

  async getObject(key: string): Promise<Buffer> {
    return (await this.#request('GET', key)).body;
  }

  async putObject(key: string, body: Buffer, contentType = 'application/octet-stream'): Promise<void> {
    await this.#request('PUT', key, {
      body,
      headers: { 'content-type': contentType, 'x-amz-meta-sha256': sha256Buffer(body) },
    });
  }

  async listObjects(prefix: string): Promise<string[]> {
    const keys: string[] = [];
    const seenTokens = new Set<string>();
    let token: string | undefined;
    do {
      const { body } = await this.#request('GET', '', {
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

  async #request(
    method: 'GET' | 'HEAD' | 'PUT',
    key: string,
    options: { query?: Record<string, string>; body?: Buffer; headers?: Record<string, string>; allow404?: boolean } = {},
  ): Promise<R2Response> {
    // URL parsing would collapse dot segments and so send the request to a different key.
    if (key.split('/').some((part) => part === '.' || part === '..')) throw new Error('R2 keys must not contain dot segments.');
    const { endpoint, bucket, accessKeyId, secretAccessKey } = this.#config;
    const path = [bucket, ...(key ? key.split('/') : [])].map(encodeRfc3986).join('/');
    const query = options.query ? `?${encodeQuery(options.query)}` : '';
    const url = new URL(`${endpoint}/${path}${query}`);
    const payloadSha256 = sha256Buffer(options.body ?? EMPTY_BODY);
    const label = `R2 ${method} ${key || `list ${options.query?.prefix ?? ''}`}`;

    for (let attempt = 1; ; attempt++) {
      let failure: R2RequestError;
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
          signal: AbortSignal.timeout(this.#timeoutMs),
        });
        // Reading the body inside the try also retries connections dropped mid-download.
        const body = Buffer.from(await response.arrayBuffer());
        if (response.ok || (response.status === 404 && options.allow404)) {
          return { status: response.status, headers: response.headers, body };
        }
        // Only the S3 error code is safe to surface: signature errors echo the access key ID.
        const code = /<Code>([A-Za-z0-9]+)<\/Code>/.exec(body.toString('utf8'))?.[1];
        failure = new R2RequestError(`${label} failed with HTTP ${response.status}${code ? ` (${code})` : ''}.`, response.status);
        if (response.status !== 429 && response.status < 500) throw failure;
      } catch (error) {
        if (error instanceof R2RequestError) throw error;
        const { name, cause } = error as Error & { cause?: { code?: string } };
        failure = new R2RequestError(`${label} failed before a complete response arrived (${cause?.code ?? name}).`, null);
      }
      if (attempt >= this.#maxAttempts) throw failure;
      await delay(this.#retryBaseMs * 2 ** (attempt - 1));
    }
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

export interface SyncOptions {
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
  await forEachBounded(manifest.inputs, options.concurrency, async (input) => {
    if (await matchesInput(dataDir, input)) {
      skipped.push(input.path);
      return;
    }
    const body = await store.getObject(inputObjectKey(store, input.sha256));
    if (body.length !== input.bytes || sha256Buffer(body) !== input.sha256) {
      throw new Error(`R2 object for ${input.path} does not match the manifest size and SHA-256.`);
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
    const sha256 = sha256Buffer(body);
    const key = inputObjectKey(store, sha256);
    const head = await store.headObject(key);
    if (head.exists && head.contentLength === body.length && head.sha256 === sha256) {
      skipped.push(path);
      return;
    }
    await store.putObject(key, body, contentTypeFor(path));
    uploaded.push(path);
  });
  return { uploaded: uploaded.sort(), skipped: skipped.sort() };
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
  await forEachBounded(await store.listObjects(prefix), options.concurrency, async (key) => {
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
    const body = await store.getObject(key);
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

function assertInputPaths(paths: readonly string[]): void {
  const seen = new Set<string>();
  for (const path of paths) {
    if (!INPUT_ROOT.test(path) || !isSafeRelativePath(path)) throw new Error(`Unsafe input path: ${JSON.stringify(path)}`);
    if (seen.has(path)) throw new Error(`Duplicate input path: ${JSON.stringify(path)}`);
    seen.add(path);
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
  try {
    const file = await open(tmpPath, 'wx');
    try {
      await file.writeFile(body);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(tmpPath, target);
  } finally {
    await rm(tmpPath, { force: true }).catch(() => undefined);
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

/** Stops starting work after the first failure, and lets running transfers settle before rejecting. */
async function forEachBounded<T>(
  items: readonly T[],
  concurrency: number = DEFAULT_CONCURRENCY,
  run: (item: T) => Promise<void>,
): Promise<void> {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new Error('Concurrency must be a positive integer.');
  const errors: unknown[] = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length && errors.length === 0) {
      try {
        await run(items[next++]!);
      } catch (error) {
        errors.push(error);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  if (errors.length > 0) throw errors[0];
}
