import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/server/app.ts';
import {
  NoReleasePublishedError,
  ReleaseEvictedError,
  type ApiEnvelope,
  type OverviewData,
  type ReleaseManifest,
  type SnapshotHandleInfo,
  type SnapshotReaderInterface,
} from '../../src/shared/contracts.ts';

const MANIFEST: ReleaseManifest = {
  releaseId: 'rel-2026-12-06-a',
  builtAt: '2026-12-06T14:05:00.000Z',
  schemaVersion: '0',
  activeAiProfile: null,
  inputs: [],
  stats: { watchlistCount: 0, withheldCount: 1, filingCount: 2 },
};
const INFO: SnapshotHandleInfo = { releaseId: MANIFEST.releaseId, builtAt: MANIFEST.builtAt, manifest: MANIFEST };

const ENVELOPE: ApiEnvelope<OverviewData> = {
  releaseId: MANIFEST.releaseId,
  builtAt: MANIFEST.builtAt,
  data: {
    summary: { totalItems: 1, verifiedCount: 1, withheldCount: 0, pillars: { d13: 1, form4: 0, f13: 0 } },
    items: [
      {
        id: '0000921669-26-000123',
        issuerCik: '0000320193',
        ticker: 'ACME',
        issuerName: 'Acme Corp',
        pillar: '13d',
        headline: 'Elm Partners discloses a 6.1% stake',
        filedAt: '2026-11-30',
        status: 'verified',
        withheldReason: null,
        edgarUrl: 'https://www.sec.gov/Archives/edgar/data/320193/000092166926000123/',
      },
    ],
  },
};

function mockReader(overrides: Partial<SnapshotReaderInterface> = {}) {
  const reader = {
    getCurrentInfo: vi.fn<SnapshotReaderInterface['getCurrentInfo']>(() => INFO),
    getOverview: vi.fn<SnapshotReaderInterface['getOverview']>(async () => ENVELOPE),
    close: vi.fn<SnapshotReaderInterface['close']>(async () => {}),
    ...overrides,
  };
  return reader;
}

describe('GET /api/health', () => {
  it('reports the current release', async () => {
    const res = await createApp(mockReader()).request('/api/health');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, releaseId: INFO.releaseId, builtAt: INFO.builtAt });
  });

  it('stays healthy with nulls when nothing is published', async () => {
    const res = await createApp(mockReader({ getCurrentInfo: () => null })).request('/api/health');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, releaseId: null, builtAt: null });
  });
});

describe('GET /api/releases/current', () => {
  it('returns the current release and its manifest', async () => {
    const res = await createApp(mockReader()).request('/api/releases/current');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ releaseId: INFO.releaseId, builtAt: INFO.builtAt, manifest: MANIFEST });
  });

  it('returns 503 no_release_published when nothing is published', async () => {
    const res = await createApp(mockReader({ getCurrentInfo: () => null })).request('/api/releases/current');
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: 'no_release_published', message: expect.any(String) });
  });
});

describe('GET /api/overview', () => {
  it('returns the release envelope', async () => {
    const reader = mockReader();
    const res = await createApp(reader).request('/api/overview');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(ENVELOPE);
    expect(reader.getOverview).toHaveBeenCalledWith({});
  });

  it('forwards validated filter params to the snapshot reader', async () => {
    const reader = mockReader();
    const res = await createApp(reader).request(
      '/api/overview?releaseId=rel-a&q=acme&pillar=form4&status=withheld',
    );
    expect(res.status).toBe(200);
    expect(reader.getOverview).toHaveBeenCalledWith({ releaseId: 'rel-a', q: 'acme', pillar: 'form4', status: 'withheld' });
  });

  it.each([
    ['pillar', 'pillar=sc13d'],
    ['status', 'status=maybe'],
    ['repeated pillar', 'pillar=13d&pillar=13f'],
    ['empty releaseId', 'releaseId='],
  ])('rejects an invalid %s with 400', async (_label, qs) => {
    const reader = mockReader();
    const res = await createApp(reader).request(`/api/overview?${qs}`);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'invalid_query', issues: expect.any(Array) });
    expect(reader.getOverview).not.toHaveBeenCalled();
  });

  it('maps NoReleasePublishedError to 503 no_release_published', async () => {
    const reader = mockReader({
      getOverview: async () => {
        throw new NoReleasePublishedError();
      },
    });
    const res = await createApp(reader).request('/api/overview');
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'no_release_published', message: new NoReleasePublishedError().message });
  });

  it('maps ReleaseEvictedError to 409 release_evicted with both release ids', async () => {
    const reader = mockReader({
      getOverview: async () => {
        throw new ReleaseEvictedError('rel-old', 'rel-new');
      },
    });
    const res = await createApp(reader).request('/api/overview?releaseId=rel-old');
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'release_evicted',
      requestedReleaseId: 'rel-old',
      currentReleaseId: 'rel-new',
      message: 'Release rel-old is no longer available.',
    });
  });

  it('returns a generic 500 for unexpected reader failures', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const reader = mockReader({
      getOverview: async () => {
        throw new Error('disk on fire');
      },
    });
    const res = await createApp(reader).request('/api/overview');
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'internal_error', message: 'Unexpected server error.' });
    expect(error).toHaveBeenCalled();
  });
});
