import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  MissingUserAgentError,
  SecFetcher,
  SecHttpError,
  parseRetryAfterMs,
  writeContentAddressedSnapshot,
} from '../../src/sec/fetcher.ts';
import { sha256String } from '../../src/shared/hash.ts';

const UA = 'ActivistRadarTest/0.1 test@example.org';

/** Deterministic clock: `sleep` advances virtual time instead of waiting. */
function fakeClock() {
  let now = 1_000_000;
  const sleeps: number[] = [];
  return {
    now: () => now,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      now += ms;
      await Promise.resolve();
    },
    sleeps,
  };
}

interface Call {
  url: string;
  at: number;
  headers: Headers;
}

/** Fake fetch that serves a scripted list of statuses per URL and records start times. */
function scriptedFetch(clock: { now: () => number }, script: Record<string, Array<number | { status: number; retryAfter?: string }>>) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, at: clock.now(), headers: new Headers(init?.headers) });
    // Yield so concurrent callers interleave like real network I/O.
    await new Promise((resolve) => setImmediate(resolve));
    const next = script[url]?.shift() ?? 200;
    const { status, retryAfter } = typeof next === 'number' ? { status: next, retryAfter: undefined } : next;
    const headers = new Headers(retryAfter === undefined ? {} : { 'Retry-After': retryAfter });
    return new Response(status === 200 ? `{"url":${JSON.stringify(url)}}` : 'err', { status, headers });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

describe('SecFetcher', () => {
  it('rejects a missing or blank SEC_USER_AGENT and never defaults one', () => {
    expect(() => SecFetcher.fromEnv({})).toThrow(MissingUserAgentError);
    expect(() => SecFetcher.fromEnv({ SEC_USER_AGENT: '   ' })).toThrow(MissingUserAgentError);
    expect(() => new SecFetcher({ userAgent: '' })).toThrow(/SEC_USER_AGENT is not set/);
    expect(SecFetcher.fromEnv({ SEC_USER_AGENT: UA }).userAgent).toBe(UA);
  });

  it('refuses spacing faster than 8 req/s', () => {
    expect(() => new SecFetcher({ userAgent: UA, minSpacingMs: 100 })).toThrow(RangeError);
    expect(new SecFetcher({ userAgent: UA }).minSpacingMs).toBe(125);
  });

  it('sends the exact User-Agent and Accept-Encoding headers, overriding caller headers', async () => {
    const clock = fakeClock();
    const { fetchImpl, calls } = scriptedFetch(clock, {});
    const fetcher = new SecFetcher({ userAgent: UA, fetchImpl, now: clock.now, sleep: clock.sleep });
    const res = await fetcher.fetch('https://data.sec.gov/submissions/CIK0001746473.json', {
      headers: { 'User-Agent': 'spoofed', Accept: 'application/json' },
    });
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.headers.get('user-agent')).toBe(UA);
    expect(calls[0]!.headers.get('accept-encoding')).toBe('gzip, deflate');
    expect(calls[0]!.headers.get('accept')).toBe('application/json');
  });

  it('keeps every request start, retries included, >= 125 ms apart under concurrency', async () => {
    const clock = fakeClock();
    const base = 'https://www.sec.gov/Archives/edgar/data/';
    const { fetchImpl, calls } = scriptedFetch(clock, {
      [`${base}a`]: [503, 200],
      [`${base}b`]: [{ status: 429, retryAfter: '0' }, 200],
      [`${base}c`]: [500, 502, 200],
    });
    const fetcher = new SecFetcher({ userAgent: UA, fetchImpl, now: clock.now, sleep: clock.sleep });
    const urls = ['a', 'b', 'c', 'd', 'e', 'f'].map((s) => `${base}${s}`);
    const responses = await Promise.all(urls.map((url) => fetcher.fetch(url)));

    expect(responses.every((r) => r.status === 200)).toBe(true);
    expect(calls).toHaveLength(6 + 1 + 1 + 2);
    const starts = calls.map((c) => c.at);
    for (let i = 1; i < starts.length; i++) {
      expect(starts[i]! - starts[i - 1]!).toBeGreaterThanOrEqual(125);
    }
  });

  it('retries 429 and 503, honoring Retry-After before taking a new rate-limit slot', async () => {
    const clock = fakeClock();
    const url = 'https://www.sec.gov/cgi-bin/browse-edgar';
    const { fetchImpl, calls } = scriptedFetch(clock, { [url]: [{ status: 429, retryAfter: '2' }, 503, 200] });
    const fetcher = new SecFetcher({ userAgent: UA, fetchImpl, now: clock.now, sleep: clock.sleep });
    const res = await fetcher.fetch(url);
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(3);
    expect(clock.sleeps).toContain(2_000);
    expect(calls[1]!.at - calls[0]!.at).toBeGreaterThanOrEqual(2_000);
  });

  it('retries transient network errors, then gives up after maxRetries', async () => {
    const clock = fakeClock();
    let attempts = 0;
    const flaky = (async () => {
      attempts++;
      if (attempts === 1) throw new TypeError('fetch failed');
      return new Response('ok');
    }) as typeof fetch;
    const fetcher = new SecFetcher({ userAgent: UA, fetchImpl: flaky, now: clock.now, sleep: clock.sleep });
    expect(await (await fetcher.fetch('https://www.sec.gov/x')).text()).toBe('ok');

    const { fetchImpl, calls } = scriptedFetch(clock, { 'https://www.sec.gov/down': [503, 503, 503, 503] });
    const failing = new SecFetcher({ userAgent: UA, fetchImpl, maxRetries: 2, now: clock.now, sleep: clock.sleep });
    await expect(failing.fetch('https://www.sec.gov/down')).rejects.toBeInstanceOf(SecHttpError);
    expect(calls).toHaveLength(3);
  });

  it('does not retry non-transient 4xx responses', async () => {
    const clock = fakeClock();
    const { fetchImpl, calls } = scriptedFetch(clock, { 'https://www.sec.gov/missing': [404] });
    const fetcher = new SecFetcher({ userAgent: UA, fetchImpl, now: clock.now, sleep: clock.sleep });
    await expect(fetcher.fetch('https://www.sec.gov/missing')).rejects.toMatchObject({ status: 404 });
    expect(calls).toHaveLength(1);
  });

  it('parses Retry-After seconds and HTTP dates', () => {
    expect(parseRetryAfterMs('3', 0)).toBe(3_000);
    expect(parseRetryAfterMs(null, 0)).toBeNull();
    expect(parseRetryAfterMs('Thu, 01 Jan 1970 00:00:05 GMT', 1_000)).toBe(4_000);
    expect(parseRetryAfterMs('soon', 0)).toBeNull();
  });

  it('routes redirect hops through the >= 125 ms rate limiter', async () => {
    let clock = 10_000;
    const starts: number[] = [];
    const seenUrls: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      starts.push(clock);
      seenUrls.push(String(input));
      expect(init?.redirect).toBe('manual');
      if (starts.length === 1) {
        return new Response(null, { status: 302, headers: { Location: '/Archives/edgar/final.json' } });
      }
      return new Response('{"ok":true}', { status: 200 });
    };
    const fetcher = new SecFetcher({
      userAgent: UA,
      fetchImpl,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });

    const res = await fetcher.fetch('https://www.sec.gov/start');
    expect(await res.text()).toBe('{"ok":true}');
    expect(seenUrls).toEqual(['https://www.sec.gov/start', 'https://www.sec.gov/Archives/edgar/final.json']);
    expect(starts).toHaveLength(2);
    expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(125);
  });

  it('enforces >= 125 ms monotonic spacing even with real timers on redirects', async () => {
    const starts: number[] = [];
    const fetchImpl: typeof fetch = async () => {
      starts.push(performance.now());
      if (starts.length === 1) {
        return new Response(null, { status: 302, headers: { Location: 'https://www.sec.gov/final' } });
      }
      return new Response('ok', { status: 200 });
    };
    const fetcher = new SecFetcher({ userAgent: UA, fetchImpl });

    const res = await fetcher.fetch('https://www.sec.gov/start');
    expect(await res.text()).toBe('ok');
    expect(starts).toHaveLength(2);
    expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(125);
  });

  it('dispatches inside the serialized slot so microtask delays never compress concurrent starts below 125 ms', async () => {
    const starts: number[] = [];
    const fetchImpl: typeof fetch = async () => {
      starts.push(performance.now());
      return new Response('ok', { status: 200 });
    };
    const fetcher = new SecFetcher({ userAgent: UA, fetchImpl });

    await Promise.all([
      fetcher.fetch('https://www.sec.gov/one'),
      fetcher.fetch('https://www.sec.gov/two'),
    ]);
    expect(starts).toHaveLength(2);
    expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(125);
  });

  it('spaces the starts of every fetcher in the process, but not of one with a clock of its own', async () => {
    const starts: number[] = [];
    const fetchImpl: typeof fetch = async () => {
      starts.push(performance.now());
      return new Response('ok', { status: 200 });
    };
    const fetchers = Array.from({ length: 3 }, () => new SecFetcher({ userAgent: UA, fetchImpl }));
    const clock = fakeClock();
    const simulated = scriptedFetch(clock, {});
    const apart = new SecFetcher({ userAgent: UA, fetchImpl: simulated.fetchImpl, now: clock.now, sleep: clock.sleep });
    await Promise.all([...fetchers.map((fetcher, i) => fetcher.fetch(`https://www.sec.gov/${i}`)), apart.fetch('https://www.sec.gov/apart')]);
    expect(starts).toHaveLength(3);
    for (const i of [1, 2]) expect(starts[i]! - starts[i - 1]!).toBeGreaterThanOrEqual(125);
    expect(simulated.calls).toHaveLength(1);
    expect(clock.sleeps).toEqual([]);
  });

  it('spaces fetchers that were given a clock but use the real transport', async () => {
    const starts: number[] = [];
    vi.stubGlobal('fetch', async () => { starts.push(performance.now()); return new Response('ok'); });
    try {
      const clocks = [Date.now, Date.now, () => 0];
      await Promise.all(clocks.map((now, i) => new SecFetcher({ userAgent: UA, now }).fetch(`https://www.sec.gov/${i}`)));
    } finally {
      vi.unstubAllGlobals();
    }
    expect(starts).toHaveLength(3);
    for (const i of [1, 2]) expect(starts[i]! - starts[i - 1]!).toBeGreaterThanOrEqual(125);
  });
});

describe('writeContentAddressedSnapshot', () => {
  const dirs: string[] = [];
  afterAll(async () => {
    await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it('writes <name>-<sha256>.json atomically, is idempotent, and heals same-size corruption', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ar-snapshot-'));
    dirs.push(dir);
    const target = join(dir, 'submissions');
    const content = '{"cik":"0001746473","name":"Pliant Therapeutics, Inc."}';
    const sha = sha256String(content);

    const first = await writeContentAddressedSnapshot(target, 'CIK0001746473', content);
    expect(first).toEqual({ filePath: join(target, `CIK0001746473-${sha}.json`), sha256: sha, bytes: Buffer.byteLength(content) });
    expect(await readFile(first.filePath, 'utf8')).toBe(content);
    const mtime = (await stat(first.filePath)).mtimeMs;

    const second = await writeContentAddressedSnapshot(target, 'CIK0001746473', Buffer.from(content));
    expect(second).toEqual(first);
    expect((await stat(first.filePath)).mtimeMs).toBe(mtime);
    expect(await readdir(target)).toEqual([`CIK0001746473-${sha}.json`]); // no temp files left

    // Overwrite with same byte length but corrupt bytes; writer must detect mismatch and heal it.
    await writeFile(first.filePath, 'X'.repeat(Buffer.byteLength(content)), 'utf8');
    const healed = await writeContentAddressedSnapshot(target, 'CIK0001746473', content);
    expect(healed).toEqual(first);
    expect(await readFile(first.filePath, 'utf8')).toBe(content);

    const zip = await writeContentAddressedSnapshot(target, 'company_tickers', 'x', 'txt');
    expect(zip.filePath.endsWith(`company_tickers-${sha256String('x')}.txt`)).toBe(true);
    await expect(writeContentAddressedSnapshot(target, '../escape', 'x')).rejects.toThrow(/Invalid snapshot baseName/);
  });
});
