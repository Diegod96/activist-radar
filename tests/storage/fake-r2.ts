import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect } from 'vitest';
import { sha256Buffer } from '../../src/shared/hash.ts';
import type { R2SyncConfig } from '../../src/storage/r2-sync.ts';

export const CONFIG: R2SyncConfig = {
  endpoint: 'https://acct123.r2.cloudflarestorage.com',
  bucket: 'radar-bucket',
  accessKeyId: 'test-access-key',
  secretAccessKey: 'test-secret-value',
  prefix: 'activist-radar',
};

interface RecordedRequest {
  method: string;
  url: string;
  key: string;
  headers: Headers;
  body: Buffer;
  signal: AbortSignal;
}

/** In-memory R2 behind `fetch`, conditional writes included. `intercept` may answer a request first to simulate failures. */
export class FakeR2 {
  constructor(readonly bucket = CONFIG.bucket) {}
  readonly objects = new Map<string, Buffer>();
  /** Recorded `x-amz-meta-sha256` values. Objects set directly in a test have none. */
  readonly hashes = new Map<string, string>();
  /** How often each key was written. It makes the ETag, so a replaced object has another one. */
  readonly writes = new Map<string, number>();
  readonly requests: RecordedRequest[] = [];
  intercept: (request: RecordedRequest) => Response | undefined | Promise<Response | undefined> = () => undefined;
  pageSize = 1000;

  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const [, bucket, ...rest] = url.pathname.split('/');
    expect(bucket).toBe(this.bucket);
    const request: RecordedRequest = {
      method: init?.method ?? 'GET',
      url: url.href,
      key: rest.map(decodeURIComponent).join('/'),
      headers: new Headers(init?.headers),
      body: Buffer.from((init?.body as Uint8Array | undefined) ?? []),
      signal: init!.signal!,
    };
    this.requests.push(request);
    expect(request.headers.get('x-amz-content-sha256')).toBe(sha256Buffer(request.body));
    const intercepted = await this.intercept(request);
    if (intercepted) return intercepted;

    if (request.method === 'PUT') {
      const [ifMatch, ifNoneMatch] = ['if-match', 'if-none-match'].map((name) => request.headers.get(name));
      const held = this.objects.has(request.key) ? this.#etag(request.key) : null;
      if ((ifNoneMatch === '*' && held !== null) || (ifMatch != null && ifMatch !== held)) {
        return new Response('<Error><Code>PreconditionFailed</Code></Error>', { status: 412 });
      }
      this.writes.set(request.key, (this.writes.get(request.key) ?? 0) + 1);
      this.objects.set(request.key, request.body);
      this.hashes.set(request.key, request.headers.get('x-amz-meta-sha256')!);
      return new Response(null, { status: 200 });
    }
    if (request.key === '') return this.#list(url.searchParams);
    const object = this.objects.get(request.key);
    if (!object) {
      return new Response(request.method === 'HEAD' ? null : '<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
    }
    return new Response(request.method === 'HEAD' ? null : new Uint8Array(object), {
      headers: {
        'content-length': String(object.length),
        etag: this.#etag(request.key),
        ...(this.hashes.has(request.key) ? { 'x-amz-meta-sha256': this.hashes.get(request.key)! } : {}),
      },
    });
  };

  #etag(key: string): string {
    const writes = this.writes.get(key) ?? 1;
    return `"abc${writes > 1 ? writes : ''}"`;
  }

  #list(params: URLSearchParams): Response {
    expect(params.get('list-type')).toBe('2');
    const keys = [...this.objects.keys()].filter((key) => key.startsWith(params.get('prefix')!)).sort();
    const start = Number(params.get('continuation-token')?.replace('page+/=', '') ?? 0);
    const end = start + this.pageSize;
    const contents = keys.slice(start, end)
      .map((key) => `<Contents><Key>${key.replaceAll('&', '&amp;').replaceAll('<', '&lt;')}</Key></Contents>`).join('');
    const more = end < keys.length;
    return new Response(`<?xml version="1.0"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${contents}`
      + `<IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>page+/=${end}</NextContinuationToken>` : ''}</ListBucketResult>`);
  }

  methods(): string[] {
    return this.requests.map(({ method }) => method);
  }
}

/** The same buckets as a real HTTP server on this machine, for commands that run as their own process. Close it at the end. */
export async function serveBuckets(...buckets: FakeR2[]): Promise<{ endpoint: string; close: () => Promise<void> }> {
  const server = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const bucket = buckets.find((candidate) => candidate.bucket === request.url!.split(/[/?]/)[1]);
      if (!bucket) throw new Error('No such bucket');
      const answer = await bucket.fetch(`http://${request.headers.host}${request.url}`, {
        method: request.method, headers: request.headers as Record<string, string>, body: Buffer.concat(chunks), signal: new AbortController().signal,
      });
      response.writeHead(answer.status, Object.fromEntries(answer.headers));
      response.end(Buffer.from(await answer.arrayBuffer()));
    } catch (error) {
      response.writeHead(400).end(String(error));
    }
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return {
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => { server.close(resolve); });
    },
  };
}

/** Never answers, and rejects like fetch once the request is aborted. */
export function hang({ signal }: Pick<RecordedRequest, 'signal'>): Promise<never> {
  return new Promise((_, reject) => {
    signal.throwIfAborted();
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}
