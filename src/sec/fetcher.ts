/**
 * Centralized SEC EDGAR HTTP client. Every SEC request in the project goes through a
 * `SecFetcher` so the fair-access rules hold for the whole process:
 * - a configured `User-Agent` (never a default or fake contact) on every request,
 * - `Accept-Encoding: gzip, deflate`,
 * - request starts spaced `>= 125 ms` apart (<= 8 req/s), retries included, via a serialized
 *   slot queue that all fetchers share, so concurrent callers can never burst. Between processes
 *   `acquireSendingLock` does this.
 */
import { randomBytes } from 'node:crypto';
import { mkdir, open, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { sha256Buffer, sha256File } from '../shared/hash.ts';

export const SEC_MIN_SPACING_MS = 125;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_BACKOFF_MS = 1_000;
const MAX_RETRY_AFTER_MS = 120_000;
const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export interface SecFetcherOptions {
  userAgent: string;
  /** Minimum gap between request starts. Must be >= 125 (8 req/s). */
  minSpacingMs?: number;
  /** Extra attempts after the first for 429, 5xx and network errors. Default 2. */
  maxRetries?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export class MissingUserAgentError extends Error {
  override readonly name = 'MissingUserAgentError';

  constructor() {
    super(
      'SEC_USER_AGENT is not set. SEC EDGAR requires a descriptive User-Agent with a contact email, ' +
        'e.g. SEC_USER_AGENT="ActivistRadar/0.1 you@yourdomain.com" in .env.',
    );
  }
}

export class SecHttpError extends Error {
  override readonly name = 'SecHttpError';
  readonly url: string;
  readonly status: number;

  constructor(url: string, status: number, attempts: number) {
    super(`SEC request failed with HTTP ${status} after ${attempts} attempt(s): ${url}`);
    this.url = url;
    this.status = status;
  }
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

/** Parses `Retry-After` (delta-seconds or HTTP-date) into milliseconds, or null. */
export function parseRetryAfterMs(header: string | null, nowMs: number): number | null {
  if (header === null) return null;
  const trimmed = header.trim();
  if (trimmed === '') return null;
  if (/^\d+$/.test(trimmed)) return Math.min(Number(trimmed) * 1000, MAX_RETRY_AFTER_MS);
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return null;
  return Math.min(Math.max(0, date - nowMs), MAX_RETRY_AFTER_MS);
}

interface StartSlot { lastStartMs: number; queue: Promise<void> }
const newSlot = (): StartSlot => ({ lastStartMs: Number.NEGATIVE_INFINITY, queue: Promise.resolve() });
const processSlot = newSlot();

export class SecFetcher {
  readonly userAgent: string;
  readonly minSpacingMs: number;
  readonly maxRetries: number;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly monotonicNow: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly slot: StartSlot;

  /** Builds a fetcher from `SEC_USER_AGENT`; throws `MissingUserAgentError` if unset or blank. */
  static fromEnv(env: NodeJS.ProcessEnv = process.env, options: Omit<SecFetcherOptions, 'userAgent'> = {}): SecFetcher {
    return new SecFetcher({ ...options, userAgent: env.SEC_USER_AGENT ?? '' });
  }

  constructor(options: SecFetcherOptions) {
    const userAgent = typeof options.userAgent === 'string' ? options.userAgent.trim() : '';
    if (userAgent === '') throw new MissingUserAgentError();
    const minSpacingMs = options.minSpacingMs ?? SEC_MIN_SPACING_MS;
    if (!Number.isFinite(minSpacingMs) || minSpacingMs < SEC_MIN_SPACING_MS) {
      throw new RangeError(`minSpacingMs must be >= ${SEC_MIN_SPACING_MS} (SEC limit is 8 req/s); got ${minSpacingMs}`);
    }
    const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    if (!Number.isInteger(maxRetries) || maxRetries < 0) {
      throw new RangeError(`maxRetries must be a non-negative integer; got ${maxRetries}`);
    }
    this.userAgent = userAgent;
    this.minSpacingMs = minSpacingMs;
    this.maxRetries = maxRetries;
    this.fetchImpl = options.fetchImpl ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? defaultSleep;
    // Only a simulation, with a clock and a transport of its own, stays out of the shared slot and its clock.
    const simulated = options.now !== undefined && options.fetchImpl !== undefined;
    this.monotonicNow = simulated ? options.now! : () => performance.now();
    this.slot = simulated ? newSlot() : processSlot;
  }

  /**
   * Dispatches `fetchImpl` inside the serialized FIFO slot and records the monotonic start
   * timestamp immediately after invocation (without waiting for the HTTP response to finish),
   * so queued microtasks cannot compress two request starts below `minSpacingMs`.
   */
  private async dispatchInSlot(url: string, init: RequestInit): Promise<Response> {
    type SlotOutcome = { promise: Promise<Response> } | { syncError: unknown };
    const dispatched = this.slot.queue.then(async (): Promise<SlotOutcome> => {
      const deadline = this.slot.lastStartMs + this.minSpacingMs;
      for (
        let remaining = deadline - this.monotonicNow();
        remaining > 0;
        remaining = deadline - this.monotonicNow()
      ) {
        await this.sleep(Math.ceil(remaining));
      }
      try {
        const promise = Promise.resolve(this.fetchImpl(url, init));
        this.slot.lastStartMs = this.monotonicNow();
        return { promise };
      } catch (syncError) {
        this.slot.lastStartMs = this.monotonicNow();
        return { syncError };
      }
    });
    this.slot.queue = dispatched.then(
      () => undefined,
      () => undefined,
    );
    const outcome = await dispatched;
    if ('syncError' in outcome) throw outcome.syncError;
    return outcome.promise;
  }

  private buildHeaders(init?: RequestInit): Headers {
    const headers = new Headers(init?.headers);
    headers.set('User-Agent', this.userAgent);
    headers.set('Accept-Encoding', 'gzip, deflate');
    return headers;
  }

  /**
   * Rate-limited GET (or `init.method`) with retries for 429, 5xx and network errors.
   * Resolves with the successful `Response`; throws `SecHttpError` for other non-2xx statuses
   * or once retries are exhausted.
   */
  async fetch(url: string, init?: RequestInit): Promise<Response> {
    const headers = this.buildHeaders(init);
    const totalAttempts = this.maxRetries + 1;
    const redirectMode = init?.redirect ?? 'follow';
    let currentUrl = url;
    let currentInit = init;
    let redirects = 0;

    for (let attempt = 1; ; attempt++) {
      let response: Response;
      try {
        response = await this.dispatchInSlot(currentUrl, { ...currentInit, headers, redirect: 'manual' });
      } catch (error) {
        if ((error as Error)?.name === 'AbortError' || attempt >= totalAttempts) throw error;
        await this.sleep(DEFAULT_BACKOFF_MS * 2 ** (attempt - 1));
        continue;
      }
      if (REDIRECT_STATUSES.has(response.status)) {
        const location = response.headers.get('location');
        if (redirectMode === 'manual') return response;
        if (redirectMode === 'error' || !location) {
          await response.body?.cancel().catch(() => undefined);
          throw new SecHttpError(currentUrl, response.status, attempt);
        }
        if (redirects >= MAX_REDIRECTS) {
          await response.body?.cancel().catch(() => undefined);
          throw new SecHttpError(currentUrl, response.status, attempt);
        }
        await response.body?.cancel().catch(() => undefined);
        currentUrl = new URL(location, currentUrl).href;
        if (response.status === 303) {
          currentInit = { ...currentInit, method: 'GET', body: undefined };
        }
        redirects++;
        attempt = 0;
        continue;
      }
      if (response.ok) return response;
      if (!isRetryableStatus(response.status) || attempt >= totalAttempts) {
        await response.body?.cancel().catch(() => undefined);
        throw new SecHttpError(currentUrl, response.status, attempt);
      }
      const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'), this.now());
      await response.body?.cancel().catch(() => undefined);
      await this.sleep(retryAfterMs ?? DEFAULT_BACKOFF_MS * 2 ** (attempt - 1));
    }
  }

  async fetchBuffer(url: string, init?: RequestInit): Promise<Buffer> {
    const response = await this.fetch(url, init);
    return Buffer.from(await response.arrayBuffer());
  }
}

interface ContentAddressedSnapshot {
  filePath: string;
  sha256: string;
  bytes: number;
}

/**
 * Writes `content` to `<dir>/<baseName>-<sha256>.<ext>` atomically (dot-prefixed temp file in
 * the same directory, fsync, rename). Reuse an identical file only when it has no other links.
 */
export async function writeContentAddressedSnapshot(
  dir: string,
  baseName: string,
  content: Buffer | string,
  ext = 'json',
  commit: (renameFile: () => Promise<void>) => Promise<void> = (renameFile) => renameFile(),
): Promise<ContentAddressedSnapshot> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(baseName)) {
    throw new Error(`Invalid snapshot baseName ${JSON.stringify(baseName)}: use letters, digits, '.', '_' or '-'`);
  }
  if (!/^[A-Za-z0-9]+$/.test(ext)) throw new Error(`Invalid snapshot extension ${JSON.stringify(ext)}`);
  const data = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
  const sha256 = sha256Buffer(data);
  const fileName = `${baseName}-${sha256}.${ext}`;
  const filePath = join(dir, fileName);
  await mkdir(dir, { recursive: true });
  try {
    const existing = await stat(filePath);
    // A hard link may belong to an interrupted refresh. A fresh rename gives this
    // import its own inode so staging cleanup cannot remove the accepted snapshot.
    if (existing.isFile() && existing.nlink === 1 && existing.size === data.length && (await sha256File(filePath)) === sha256) {
      return { filePath, sha256, bytes: data.length };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const tmpPath = join(dir, `.${fileName}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
  try {
    const handle = await open(tmpPath, 'w');
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await commit(() => rename(tmpPath, filePath));
  } catch (error) {
    await rm(tmpPath, { force: true });
    throw error;
  }
  return { filePath, sha256, bytes: data.length };
}
