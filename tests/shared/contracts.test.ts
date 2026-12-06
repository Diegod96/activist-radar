import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  ApiEnvelopeSchema,
  CurrentReleasePointerSchema,
  NoReleasePublishedError,
  OverviewDataSchema,
  ReleaseConflictResponseSchema,
  ReleaseEvictedError,
  ReleaseManifestSchema,
} from '../../src/shared/contracts.ts';
import { canonicalJson, sha256Buffer, sha256File, sha256String } from '../../src/shared/hash.ts';

const EMPTY_SHA = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const ABC_SHA = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';

describe('hash', () => {
  it('canonicalJson sorts keys recursively and is order-independent', () => {
    const a = { b: 1, a: { d: [3, { z: true, y: null }], c: 'x' } };
    const b = { a: { c: 'x', d: [3, { y: null, z: true }] }, b: 1 };
    expect(canonicalJson(a)).toBe('{"a":{"c":"x","d":[3,{"y":null,"z":true}]},"b":1}');
    expect(canonicalJson(a)).toBe(canonicalJson(b));
  });

  it('canonicalJson follows JSON.stringify semantics for edge values', () => {
    expect(canonicalJson({ u: undefined, n: Number.NaN, arr: [undefined] })).toBe('{"arr":[null],"n":null}');
    expect(canonicalJson(new Date('2026-01-02T03:04:05.000Z'))).toBe('"2026-01-02T03:04:05.000Z"');
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => canonicalJson(cyclic)).toThrow(/circular/);
  });

  it('sha256 helpers agree on known vectors', async () => {
    expect(sha256String('')).toBe(EMPTY_SHA);
    expect(sha256String('abc')).toBe(ABC_SHA);
    expect(sha256Buffer(new TextEncoder().encode('abc'))).toBe(ABC_SHA);

    const dir = await mkdtemp(join(tmpdir(), 'activist-radar-hash-'));
    try {
      const file = join(dir, 'abc.txt');
      await writeFile(file, 'abc');
      expect(await sha256File(file)).toBe(ABC_SHA);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('contracts', () => {
  const manifest = {
    releaseId: '20261206T120000Z-abc123',
    builtAt: '2026-12-06T12:00:00.000Z',
    schemaVersion: '0',
    activeAiProfile: null,
    inputs: [{ path: 'raw/company_tickers-abc.json', kind: 'raw', sha256: ABC_SHA, bytes: 3 }],
    stats: { watchlistCount: 1, withheldCount: 0, filingCount: 2 },
  };

  it('parses a valid release manifest and pointer', () => {
    expect(ReleaseManifestSchema.parse(manifest)).toEqual(manifest);
    expect(CurrentReleasePointerSchema.parse({ releaseId: manifest.releaseId, builtAt: manifest.builtAt })).toBeTruthy();
  });

  it('rejects malformed manifest inputs', () => {
    const bad = { ...manifest, inputs: [{ ...manifest.inputs[0], sha256: 'ABC', kind: 'other' }] };
    const result = ReleaseManifestSchema.safeParse(bad);
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.path.join('.'))).toEqual(
      expect.arrayContaining(['inputs.0.kind', 'inputs.0.sha256']),
    );
  });

  it('parses an overview envelope with withheld evidence', () => {
    const envelope = {
      releaseId: manifest.releaseId,
      builtAt: manifest.builtAt,
      data: {
        summary: { totalItems: 1, verifiedCount: 0, withheldCount: 1, pillars: { d13: 1, form4: 0, f13: 0 } },
        items: [
          {
            id: '13d:0000000000-26-000001',
            issuerCik: '0000320193',
            ticker: null,
            issuerName: 'Example Corp',
            pillar: '13d',
            headline: 'Initial Schedule 13D',
            filedAt: '2026-12-01',
            status: 'withheld',
            withheldReason: 'Item 4 citation could not be verified',
            edgarUrl: null,
          },
        ],
      },
    };
    expect(ApiEnvelopeSchema(OverviewDataSchema).parse(envelope)).toEqual(envelope);
    expect(
      ReleaseConflictResponseSchema.parse({
        error: 'release_evicted',
        requestedReleaseId: 'old',
        currentReleaseId: null,
        message: 'Release old is no longer available.',
      }).currentReleaseId,
    ).toBeNull();
  });

  it('exposes typed snapshot errors', () => {
    const evicted = new ReleaseEvictedError('old', 'new');
    expect(evicted).toBeInstanceOf(Error);
    expect(evicted.name).toBe('ReleaseEvictedError');
    expect([evicted.requestedReleaseId, evicted.currentReleaseId]).toEqual(['old', 'new']);
    expect(new NoReleasePublishedError().name).toBe('NoReleasePublishedError');
  });
});

describe('tests/setup.ts offline guard', () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/redirect-external') {
      res.writeHead(302, { Location: 'https://example.com/' });
      res.end();
      return;
    }
    res.end('ok');
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it('strips provider API keys and disables tracing', () => {
    for (const key of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GOOGLE_API_KEY', 'LLAMA_CLOUD_API_KEY', 'LANGSMITH_API_KEY', 'OPENFIGI_API_KEY', 'ACTIVIST_ENABLE_LANGSMITH']) {
      expect(process.env[key]).toBeUndefined();
    }
    expect(process.env.LANGSMITH_TRACING).toBe('false');
    expect(process.env.LANGCHAIN_TRACING_V2).toBe('false');
  });

  it('blocks outbound fetch and node:http(s) requests', async () => {
    await expect(fetch('https://example.com')).rejects.toThrow(/Outbound network blocked/);
    expect(() => https.get('https://example.com')).toThrow(/Outbound network blocked/);
    expect(() => http.request({ hostname: 'example.com', path: '/' })).toThrow(/Outbound network blocked/);
  });

  it('allows loopback fetch for local server tests and blocks external redirects', async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as { port: number };
    const res = await fetch(`http://127.0.0.1:${port}/`);
    expect(await res.text()).toBe('ok');
    await expect(fetch(`http://127.0.0.1:${port}/redirect-external`)).rejects.toThrow(/Outbound network blocked/);
  });

  it('lets tests stub fetch explicitly', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('stubbed')));
    const res = await fetch('https://www.sec.gov/');
    expect(await res.text()).toBe('stubbed');
  });
});
