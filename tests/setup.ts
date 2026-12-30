/**
 * Global Vitest setup: keeps every test offline and free of real credentials.
 * - Disables LangSmith/LangChain tracing and strips provider API keys.
 * - Strips database, R2 and publication settings. Tests spawn real CLIs that inherit this environment, and the
 *   network guard below does not reach child processes.
 * - Blocks outbound network via `fetch` and node:http/https `request`/`get`, except loopback
 *   hosts so local Hono server tests still work. Tests may replace `fetch` with
 *   `vi.stubGlobal('fetch', ...)`; it is restored to this guard after each test.
 */
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';

process.env.LANGSMITH_TRACING = 'false';
process.env.LANGCHAIN_TRACING_V2 = 'false';
for (const key of [
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GOOGLE_API_KEY',
  'LLAMA_CLOUD_API_KEY',
  'LANGSMITH_API_KEY',
  'OPENFIGI_API_KEY',
  'ACTIVIST_ENABLE_LANGSMITH',
  'DIRECT_URL',
  'DATABASE_URL',
  'R2_ACCOUNT_ID',
  'R2_ENDPOINT',
  'R2_BUCKET',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
  'R2_PREFIX',
  'R2_RECEIPT_BUCKET',
  'ACTIVIST_RESTORE_ID',
  'ACTIVIST_PUBLICATION_ENVIRONMENT',
  'ACTIVIST_JOURNAL_PRIVATE_KEY',
]) {
  delete process.env[key];
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function isLoopback(hostname: string | null | undefined): boolean {
  if (!hostname) return true; // node:http defaults to localhost
  const host = hostname.toLowerCase();
  return LOOPBACK_HOSTS.has(host) || host.endsWith('.localhost') || /^127(\.\d{1,3}){3}$/.test(host);
}

function blocked(target: string): Error {
  return new Error(`Outbound network blocked in tests: ${target}. Stub it with vi.stubGlobal('fetch', ...) or a fixture.`);
}

// --- fetch ------------------------------------------------------------------
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_TEST_REDIRECTS = 10;

const realFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = async (...[input, init]: Parameters<typeof fetch>): Promise<Response> => {
  let currentUrl = new URL(input instanceof Request ? input.url : String(input));
  if (!isLoopback(currentUrl.hostname)) throw blocked(currentUrl.href);

  const requestedRedirect = init?.redirect ?? (input instanceof Request ? input.redirect : 'follow');
  if (requestedRedirect === 'manual' || requestedRedirect === 'error') {
    return realFetch(input, init);
  }

  let currentInput: Parameters<typeof fetch>[0] = input;
  let currentInit: RequestInit | undefined = init;
  for (let hop = 0; ; hop++) {
    const response = await realFetch(currentInput, { ...currentInit, redirect: 'manual' });
    if (!REDIRECT_STATUSES.has(response.status)) return response;
    const location = response.headers.get('location');
    if (!location) return response;
    const nextUrl = new URL(location, currentUrl);
    if (!isLoopback(nextUrl.hostname)) {
      await response.body?.cancel().catch(() => undefined);
      throw blocked(nextUrl.href);
    }
    if (hop >= MAX_TEST_REDIRECTS) {
      await response.body?.cancel().catch(() => undefined);
      throw new TypeError(`Too many redirects in test fetch: ${nextUrl.href}`);
    }
    await response.body?.cancel().catch(() => undefined);
    currentUrl = nextUrl;
    currentInput = nextUrl.href;
    currentInit = response.status === 303 ? { ...currentInit, method: 'GET', body: undefined } : currentInit;
  }
};

// --- node:http / node:https ---------------------------------------------------
type RequestArgs = [url: string | URL | http.RequestOptions, ...rest: unknown[]];

function requestHost(args: RequestArgs): string | null | undefined {
  const [first, second] = args;
  if (typeof first === 'string' || first instanceof URL) {
    const url = new URL(String(first));
    const options = second as http.RequestOptions | undefined;
    if (options && typeof options === 'object') return options.hostname ?? options.host ?? url.hostname;
    return url.hostname;
  }
  return first.hostname ?? first.host;
}

function guard<T extends typeof http.request>(original: T, protocol: string): T {
  const call = original as unknown as (...args: RequestArgs) => http.ClientRequest;
  return ((...args: RequestArgs) => {
    const host = requestHost(args);
    if (!isLoopback(host)) throw blocked(`${protocol}//${host}`);
    return call(...args);
  }) as unknown as T;
}

http.request = guard(http.request, 'http:');
http.get = guard(http.get, 'http:');
https.request = guard(https.request, 'https:');
https.get = guard(https.get, 'https:');
// Make `import { request } from 'node:http'` see the patched functions too.
syncBuiltinESMExports();
