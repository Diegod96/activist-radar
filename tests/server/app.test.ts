import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/server/app.ts';
import { readFile } from 'node:fs/promises';
import { reconstructCampaign, type ReconstructCampaignInput } from '../../src/ingest/13d/state-machine.ts';
import { managerQuarterKey, run13fPipeline } from '../../src/ingest/13f/index.ts';
import {
  NoReleasePublishedError,
  ReleaseEvictedError,
  toOverlapPairs,
  type ApiEnvelope,
  type CampaignDetail,
  type CampaignsListData,
  type ClustersListData,
  type Form4ClusterDetail,
  type Form4ClusterSummary,
  type ManagerHoldingsDetail,
  type OverlapEdgeDetail,
  type OverlapListData,
  type OverviewData,
  type SnapshotReaderInterface,
  type TickerPivotData,
} from '../../src/shared/contracts.ts';
import type { GuestRelease } from '../../src/shared/publication.ts';

const INFO: GuestRelease = {
  releaseId: 'rel-2026-12-06-a',
  builtAt: '2026-12-06T14:05:00.000Z',
  sourceMode: 'unknown',
  filingCoverage: null,
  servedSequence: 3,
};

const ENVELOPE: ApiEnvelope<OverviewData> = {
  releaseId: INFO.releaseId,
  builtAt: INFO.builtAt,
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
    getReleaseInfo: vi.fn<SnapshotReaderInterface['getReleaseInfo']>((id) => id === INFO.releaseId ? INFO : null),
    getOverview: vi.fn<SnapshotReaderInterface['getOverview']>(async () => ENVELOPE),
    getCampaigns: vi.fn<SnapshotReaderInterface['getCampaigns']>(async () => ({
      releaseId: INFO.releaseId,
      builtAt: INFO.builtAt,
      data: {
        summary: {
          totalCampaigns: 0,
          certainCount: 0,
          uncertainCount: 0,
          preXmlLegacyCount: 0,
          withExhibitWarningsCount: 0,
          switchFrom13gCount: 0,
        },
        campaigns: [],
      },
    })),
    getCampaignDetail: vi.fn<SnapshotReaderInterface['getCampaignDetail']>(async () => null),
    getClusters: vi.fn<SnapshotReaderInterface['getClusters']>(async () => ({
      releaseId: INFO.releaseId,
      builtAt: INFO.builtAt,
      data: {
        window: '14d',
        summary: {
          totalClusters: 0,
          verifiedClusters: 0,
          withheldClusters: 0,
          totalOfficers: 0,
          totalUsd: 0,
          openMarketVerifiedClusters: 0,
        },
        availableTitles: [],
        clusters: [],
      },
    })),
    getClusterDetail: vi.fn<SnapshotReaderInterface['getClusterDetail']>(async () => null),
    getOverlap: vi.fn<SnapshotReaderInterface['getOverlap']>(async () => {
      throw new Error('not stubbed');
    }),
    getOverlapEdgeDetail: vi.fn<SnapshotReaderInterface['getOverlapEdgeDetail']>(async () => null),
    getManagerHoldings: vi.fn<SnapshotReaderInterface['getManagerHoldings']>(async () => null),
    getTickerPivot: vi.fn<SnapshotReaderInterface['getTickerPivot']>(async () => null),
    close: vi.fn<SnapshotReaderInterface['close']>(async () => {}),
    ...overrides,
  };
  return reader;
}

describe('GET /api/health', () => {
  it('reports the current release', async () => {
    const res = await createApp(mockReader()).request('/api/health');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, ...INFO });
  });

  it('stays healthy with nulls when nothing is published', async () => {
    const res = await createApp(mockReader({ getCurrentInfo: () => null })).request('/api/health');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, releaseId: null, builtAt: null, sourceMode: null, filingCoverage: null, servedSequence: null });
  });

  describe('also asked about the snapshot on screen', () => {
    const OLD = { ...INFO, releaseId: 'rel-old' };
    const ask = async (shown: string, overrides: Partial<SnapshotReaderInterface> = {}) => {
      const reader = mockReader({ getReleaseInfo: vi.fn(async (id: string) => (id === 'rel-old' ? OLD : null)), ...overrides });
      const app = createApp(reader);
      const res = await app.request(`/api/health?shown=${shown}`);
      return { reader, status: res.status, body: await res.json(), byId: await app.request(`/api/releases/by-id/${shown}`) };
    };

    it('says what the lookup by ID says, read after the current one', async () => {
      const order: string[] = [];
      const { status, body, byId } = await ask('rel-old', {
        getCurrentInfo: async () => (order.push('current'), INFO),
        getReleaseInfo: async () => (order.push('shown'), OLD),
      });
      expect(status).toBe(200);
      expect(body).toEqual({ ok: true, ...INFO, shown: await byId.json() });
      expect(order.slice(0, 2)).toEqual(['current', 'shown']);
    });

    it.each(['never-existed', '..%2F..%2Fetc', '%27%20OR%201', 'x'.repeat(500)])('says only that %s is not readable', async (shown) => {
      const { status, body, byId } = await ask(shown);
      expect([status, byId.status]).toEqual([200, 404]);
      expect(body).toEqual({ ok: true, ...INFO, shown: null });
    });

    it('says nothing more about the current one, or without an ID', async () => {
      for (const shown of [INFO.releaseId, '']) {
        const { reader, body } = await ask(shown);
        expect(body).toEqual({ ok: true, ...INFO });
        // The one call is the lookup by ID of this test itself.
        expect(vi.mocked(reader.getReleaseInfo).mock.calls.length).toBeLessThanOrEqual(1);
      }
    });

    it('says that it is not readable when nothing is published', async () => {
      const { status, body } = await ask('rel-old', { getCurrentInfo: () => null, getReleaseInfo: () => null });
      expect(status).toBe(200);
      expect(body).toMatchObject({ releaseId: null, shown: null });
    });

    it('fails as a whole when the second read fails, or would send a private field', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      expect((await ask('rel-old', { getReleaseInfo: throwing(new Error('broken')) })).status).toBe(500);
      expect((await ask('rel-old', { getReleaseInfo: async () => ({ ...OLD, activeAiProfile: 'private' }) as typeof OLD })).status).toBe(500);
    });
  });
});

it('forbids storing any answer, errors and unknown paths included, also when an entrypoint mounts the app', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const statuses = new Set<number>();
  const reader = mockReader({
    getCampaigns: throwing(new NoReleasePublishedError()), getClusters: throwing(new ReleaseEvictedError('rel-old', 'rel-new')), getOverlap: throwing(new Error('broken')),
  });
  const root = new Hono();
  root.route('/', createApp(reader));
  root.all('/api/*', (c) => c.json({ error: 'not_found' }, 404));
  for (const app of [createApp(reader), root]) {
    for (const path of ['health', 'releases/current', 'releases/by-id/nope', 'overview', 'overview?status=nope', 'campaigns', 'clusters', 'overlap', 'releases/history']) {
      const res = await app.request(`/api/${path}`);
      statuses.add(res.status);
      expect([path, res.headers.get('cache-control')]).toEqual([path, 'no-store']);
    }
  }
  expect([...statuses].sort()).toEqual([200, 400, 404, 409, 500, 503]);
});

it.each([
  '/api/overview?q=%00', '/api/campaigns?q=a%00b', '/api/campaigns/%00', '/api/clusters?q=%00', '/api/clusters/%00', '/api/overlap?q=%00',
  '/api/overview?releaseId=%00', '/api/releases/by-id/%00',
])('refuses a zero byte, which no database text can hold: %s', async (path) => {
  const res = await createApp(mockReader()).request(path);
  expect(res.status).toBe(400);
  expect(await res.json()).toMatchObject({ error: 'invalid_query', issues: [] });
  expect(res.headers.get('Cache-Control')).toBe('no-store');
});

describe('GET /api/releases/current', () => {
  it('returns only the guest fields of the current release', async () => {
    const res = await createApp(mockReader()).request('/api/releases/current');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(INFO);
  });

  it.each(['/api/releases/current', `/api/releases/by-id/${INFO.releaseId}`])('fails instead of sending a private field a reader adds, on %s', async (path) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const leaky = () => ({ ...INFO, manifest: { inputs: ['private'] } });
    const res = await createApp(mockReader({ getCurrentInfo: leaky, getReleaseInfo: leaky })).request(path);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'internal_error', message: 'Unexpected server error.' });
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
      '/api/overview?releaseId=rel-a&q=acme&pillar=form4&status=withheld&limit=101',
    );
    expect(res.status).toBe(200);
    expect(reader.getOverview).toHaveBeenCalledWith({ releaseId: 'rel-a', q: 'acme', pillar: 'form4', status: 'withheld', limit: 101 });
  });

  it.each([
    ['pillar', 'pillar=sc13d'],
    ['status', 'status=maybe'],
    ['repeated pillar', 'pillar=13d&pillar=13f'],
    ['zero limit', 'limit=0'],
    ['text limit', 'limit=abc'],
    ['fractional limit', 'limit=1.5'],
    ['negative limit', 'limit=-1'],
    ['hex limit', 'limit=0x10'],
    ['oversized limit', 'limit=99999999999999999999'],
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

  it('maps ReleaseEvictedError to 409 release_evicted, naming only the current release', async () => {
    const reader = mockReader({
      getOverview: async () => {
        throw new ReleaseEvictedError('rel-old', 'rel-new');
      },
    });
    const res = await createApp(reader).request('/api/overview?releaseId=rel-old');
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'release_evicted',
      currentReleaseId: 'rel-new',
      message: 'This snapshot is no longer available.',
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

const CAMPAIGN_FIXTURE: ReconstructCampaignInput[] = JSON.parse(
  await readFile(new URL('../fixtures/phase1-campaigns.json', import.meta.url), 'utf8'),
);
const STARBOARD_DETAIL: CampaignDetail = reconstructCampaign(CAMPAIGN_FIXTURE[0]!);
const STARBOARD_KEY = STARBOARD_DETAIL.campaign.campaignKey; // '0001944048:0001517137'
const CAMPAIGNS_ENVELOPE: ApiEnvelope<CampaignsListData> = {
  releaseId: INFO.releaseId,
  builtAt: INFO.builtAt,
  data: {
    summary: {
      totalCampaigns: 1,
      certainCount: 1,
      uncertainCount: 0,
      preXmlLegacyCount: 0,
      withExhibitWarningsCount: 1,
      switchFrom13gCount: 1,
    },
    campaigns: [STARBOARD_DETAIL.campaign],
  },
};
const DETAIL_ENVELOPE: ApiEnvelope<CampaignDetail> = {
  releaseId: INFO.releaseId,
  builtAt: INFO.builtAt,
  data: STARBOARD_DETAIL,
};

const throwing = (error: Error) => async () => {
  throw error;
};

describe('GET /api/campaigns', () => {
  it('returns the release envelope', async () => {
    const reader = mockReader({ getCampaigns: vi.fn(async () => CAMPAIGNS_ENVELOPE) });
    const res = await createApp(reader).request('/api/campaigns');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(CAMPAIGNS_ENVELOPE);
    expect(reader.getCampaigns).toHaveBeenCalledWith({});
  });

  it('forwards validated filter params to the snapshot reader', async () => {
    const reader = mockReader();
    const res = await createApp(reader).request(
      '/api/campaigns?releaseId=rel-a&q=kvue&uncertaintyState=uncertain_amendment_target&hasExhibitWarning=false',
    );
    expect(res.status).toBe(200);
    expect(reader.getCampaigns).toHaveBeenCalledWith({
      releaseId: 'rel-a',
      q: 'kvue',
      uncertaintyState: 'uncertain_amendment_target',
      hasExhibitWarning: 'false',
    });
  });

  it('forwards extractionStatus to the snapshot reader', async () => {
    const reader = mockReader({ getCampaigns: vi.fn(async () => CAMPAIGNS_ENVELOPE) });
    const res = await createApp(reader).request('/api/campaigns?extractionStatus=citations_valid');
    expect(res.status).toBe(200);
    expect(reader.getCampaigns).toHaveBeenCalledWith({ extractionStatus: 'citations_valid' });
  });

  it.each([
    ['extractionStatus', 'extractionStatus=verified'],
    ['uncertaintyState', 'uncertaintyState=maybe'],
    ['hasExhibitWarning', 'hasExhibitWarning=yes'],
    ['repeated uncertaintyState', 'uncertaintyState=certain&uncertaintyState=certain'],
    ['empty releaseId', 'releaseId='],
  ])('rejects an invalid %s with 400', async (_label, qs) => {
    const reader = mockReader();
    const res = await createApp(reader).request(`/api/campaigns?${qs}`);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'invalid_query', issues: expect.any(Array) });
    expect(reader.getCampaigns).not.toHaveBeenCalled();
  });

  it('maps NoReleasePublishedError to 503 no_release_published', async () => {
    const res = await createApp(mockReader({ getCampaigns: throwing(new NoReleasePublishedError()) })).request('/api/campaigns');
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'no_release_published', message: new NoReleasePublishedError().message });
  });

  it('maps ReleaseEvictedError to 409 release_evicted', async () => {
    const reader = mockReader({ getCampaigns: throwing(new ReleaseEvictedError('rel-old', 'rel-new')) });
    const res = await createApp(reader).request('/api/campaigns?releaseId=rel-old');
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'release_evicted',
      currentReleaseId: 'rel-new',
      message: 'This snapshot is no longer available.',
    });
  });
});

describe('GET /api/campaigns/:campaignKey', () => {
  it('returns the campaign detail for a URL-encoded key with a colon', async () => {
    const reader = mockReader({ getCampaignDetail: vi.fn(async () => DETAIL_ENVELOPE) });
    const res = await createApp(reader).request(`/api/campaigns/${encodeURIComponent(STARBOARD_KEY)}?releaseId=rel-a`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(DETAIL_ENVELOPE);
    expect(reader.getCampaignDetail).toHaveBeenCalledWith(STARBOARD_KEY, { releaseId: 'rel-a' });
  });

  it('returns the joined extraction with its catalysts and citations', async () => {
    const extraction: CampaignDetail['extraction'] = {
      status: 'citations_valid',
      cacheKey: null,
      aiProfile: null,
      provider: null,
      modelId: null,
      extractedAt: '2026-12-05T10:00:00.000Z',
      catalysts: [
        {
          catalystType: 'board_representation',
          actionStance: 'demanding',
          summary: 'Starboard seeks board seats.',
          paragraphIds: [STARBOARD_DETAIL.currentActiveEvidence[0]!.id],
        },
      ],
      withheldReason: null,
    };
    const envelope: ApiEnvelope<CampaignDetail> = {
      ...DETAIL_ENVELOPE,
      data: {
        ...STARBOARD_DETAIL,
        campaign: { ...STARBOARD_DETAIL.campaign, extractionStatus: 'citations_valid', catalystCount: 1 },
        extraction,
      },
    };
    const reader = mockReader({ getCampaignDetail: vi.fn(async () => envelope) });
    const res = await createApp(reader).request(`/api/campaigns/${encodeURIComponent(STARBOARD_KEY)}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as ApiEnvelope<CampaignDetail>;
    expect(body.data.extraction).toEqual(extraction);
    expect(body.data.campaign).toMatchObject({ extractionStatus: 'citations_valid', catalystCount: 1 });
  });

  it('accepts %3A explicitly and a raw colon', async () => {
    const reader = mockReader({ getCampaignDetail: vi.fn(async () => DETAIL_ENVELOPE) });
    expect((await createApp(reader).request('/api/campaigns/0001944048%3A0001517137')).status).toBe(200);
    expect((await createApp(reader).request('/api/campaigns/0001944048:0001517137')).status).toBe(200);
    expect(reader.getCampaignDetail).toHaveBeenNthCalledWith(1, STARBOARD_KEY, {});
    expect(reader.getCampaignDetail).toHaveBeenNthCalledWith(2, STARBOARD_KEY, {});
  });

  it('returns 404 campaign_not_found when the reader has no such campaign', async () => {
    const res = await createApp(mockReader()).request('/api/campaigns/0000000001%3Anope');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error: 'campaign_not_found',
      campaignKey: '0000000001:nope',
      message: 'Campaign 0000000001:nope was not found in this snapshot.',
    });
  });

  it('rejects an invalid query with 400', async () => {
    const reader = mockReader();
    const res = await createApp(reader).request(`/api/campaigns/${encodeURIComponent(STARBOARD_KEY)}?releaseId=`);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'invalid_query', issues: expect.any(Array) });
    expect(reader.getCampaignDetail).not.toHaveBeenCalled();
  });

  it('maps NoReleasePublishedError to 503', async () => {
    const reader = mockReader({ getCampaignDetail: throwing(new NoReleasePublishedError()) });
    const res = await createApp(reader).request(`/api/campaigns/${encodeURIComponent(STARBOARD_KEY)}`);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: 'no_release_published' });
  });

  it('maps ReleaseEvictedError to 409', async () => {
    const reader = mockReader({ getCampaignDetail: throwing(new ReleaseEvictedError('rel-old', 'rel-new')) });
    const res = await createApp(reader).request(`/api/campaigns/${encodeURIComponent(STARBOARD_KEY)}?releaseId=rel-old`);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: 'release_evicted', currentReleaseId: 'rel-new' });
  });
});

const CLUSTER_EDGAR = 'https://www.sec.gov/Archives/edgar/data/320193/000032019326000101/';
const CLUSTER: Form4ClusterSummary = {
  clusterId: '0000320193:14d:2026-11-20',
  issuerCik: '0000320193',
  ticker: 'ACME',
  issuerName: 'Acme Corp',
  window: '14d',
  windowStartDate: '2026-11-07',
  windowEndDate: '2026-11-20',
  asOfAcceptanceTime: '2026-11-20T16:31:02-05:00',
  status: 'verified',
  distinctOfficerCount: 2,
  totalPurchaseCount: 2,
  totalShares: 9000,
  totalUsd: 90900,
  officerTitles: ['Chief Executive Officer', 'Chief Financial Officer'],
  footnoteVerifiedOpenMarket: true,
  openMarketVerifiedCount: 1,
  withheldTradeCount: 0,
  withheldReasons: [],
  amendmentReconciledCount: 0,
  latestFilingDate: '2026-11-20',
  latestAcceptanceTime: '2026-11-20T16:31:02-05:00',
  latestEdgarUrl: CLUSTER_EDGAR,
};
const CLUSTERS_ENVELOPE: ApiEnvelope<ClustersListData> = {
  releaseId: INFO.releaseId,
  builtAt: INFO.builtAt,
  data: {
    window: '14d',
    summary: {
      totalClusters: 1,
      verifiedClusters: 1,
      withheldClusters: 0,
      totalOfficers: 2,
      totalUsd: 90900,
      openMarketVerifiedClusters: 1,
    },
    availableTitles: CLUSTER.officerTitles,
    clusters: [CLUSTER],
  },
};
const CLUSTER_DETAIL_ENVELOPE: ApiEnvelope<Form4ClusterDetail> = {
  releaseId: INFO.releaseId,
  builtAt: INFO.builtAt,
  data: {
    cluster: CLUSTER,
    officers: [
      {
        officerCik: '0001234567',
        officerName: 'Jane Doe',
        officerRelationships: ['officer'],
        officerTitle: 'Chief Financial Officer',
        tradeCount: 1,
        totalShares: 5000,
        totalUsd: 50500,
        avgPricePerShare: 10.1,
        firstTransDate: '2026-11-18',
        lastTransDate: '2026-11-18',
        meetsBuyerThreshold: true,
        footnoteVerifiedOpenMarket: true,
        latestEdgarUrl: CLUSTER_EDGAR,
      },
    ],
    trades: [],
    reconciliations: [],
  },
};

describe('GET /api/clusters', () => {
  it('returns the release envelope', async () => {
    const reader = mockReader({ getClusters: vi.fn(async () => CLUSTERS_ENVELOPE) });
    const res = await createApp(reader).request('/api/clusters');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(CLUSTERS_ENVELOPE);
    expect(reader.getClusters).toHaveBeenCalledWith({});
  });

  it('forwards validated filter params to the snapshot reader', async () => {
    const reader = mockReader();
    const res = await createApp(reader).request(
      `/api/clusters?releaseId=rel-a&window=30d&q=acme&title=${encodeURIComponent('Chief Financial Officer')}&status=withheld`,
    );
    expect(res.status).toBe(200);
    expect(reader.getClusters).toHaveBeenCalledWith({
      releaseId: 'rel-a',
      window: '30d',
      q: 'acme',
      title: 'Chief Financial Officer',
      status: 'withheld',
    });
  });

  it.each([
    ['window', 'window=90d'],
    ['status', 'status=pending'],
    ['repeated window', 'window=7d&window=14d'],
    ['empty releaseId', 'releaseId='],
  ])('rejects an invalid %s with 400', async (_label, qs) => {
    const reader = mockReader();
    const res = await createApp(reader).request(`/api/clusters?${qs}`);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'invalid_query', issues: expect.any(Array) });
    expect(reader.getClusters).not.toHaveBeenCalled();
  });

  it('maps NoReleasePublishedError to 503 no_release_published', async () => {
    const res = await createApp(mockReader({ getClusters: throwing(new NoReleasePublishedError()) })).request('/api/clusters');
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'no_release_published', message: new NoReleasePublishedError().message });
  });

  it('maps ReleaseEvictedError to 409 release_evicted', async () => {
    const reader = mockReader({ getClusters: throwing(new ReleaseEvictedError('rel-old', 'rel-new')) });
    const res = await createApp(reader).request('/api/clusters?releaseId=rel-old');
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'release_evicted',
      currentReleaseId: 'rel-new',
      message: 'This snapshot is no longer available.',
    });
  });
});

describe('GET /api/clusters/:clusterId', () => {
  it('returns the cluster detail for a URL-encoded id with colons', async () => {
    const reader = mockReader({ getClusterDetail: vi.fn(async () => CLUSTER_DETAIL_ENVELOPE) });
    const res = await createApp(reader).request(`/api/clusters/${encodeURIComponent(CLUSTER.clusterId)}?releaseId=rel-a`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(CLUSTER_DETAIL_ENVELOPE);
    expect(reader.getClusterDetail).toHaveBeenCalledWith(CLUSTER.clusterId, { releaseId: 'rel-a' });
  });

  it('returns 404 cluster_not_found when the reader has no such cluster', async () => {
    const reader = mockReader();
    const res = await createApp(reader).request('/api/clusters/0000000001%3A7d%3Anope');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error: 'cluster_not_found',
      clusterId: '0000000001:7d:nope',
      message: 'Cluster 0000000001:7d:nope was not found in this snapshot.',
    });
    expect(reader.getClusterDetail).toHaveBeenCalledWith('0000000001:7d:nope', {});
  });

  it('rejects an invalid query with 400', async () => {
    const reader = mockReader();
    const res = await createApp(reader).request(`/api/clusters/${encodeURIComponent(CLUSTER.clusterId)}?releaseId=`);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'invalid_query', issues: expect.any(Array) });
    expect(reader.getClusterDetail).not.toHaveBeenCalled();
  });

  it('maps NoReleasePublishedError to 503', async () => {
    const reader = mockReader({ getClusterDetail: throwing(new NoReleasePublishedError()) });
    const res = await createApp(reader).request(`/api/clusters/${encodeURIComponent(CLUSTER.clusterId)}`);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: 'no_release_published' });
  });

  it('maps ReleaseEvictedError to 409', async () => {
    const reader = mockReader({ getClusterDetail: throwing(new ReleaseEvictedError('rel-old', 'rel-new')) });
    const res = await createApp(reader).request(`/api/clusters/${encodeURIComponent(CLUSTER.clusterId)}?releaseId=rel-old`);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: 'release_evicted', currentReleaseId: 'rel-new' });
  });
});

describe('issuer filter on /api/campaigns and /api/clusters', () => {
  it('forwards a valid issuer CIK to getCampaigns and getClusters', async () => {
    const reader = mockReader();
    const app = createApp(reader);
    expect((await app.request('/api/campaigns?issuer=0001944048')).status).toBe(200);
    expect(reader.getCampaigns).toHaveBeenCalledWith({ issuer: '0001944048' });
    expect((await app.request('/api/clusters?issuer=0001900001&window=7d')).status).toBe(200);
    expect(reader.getClusters).toHaveBeenCalledWith({ issuer: '0001900001', window: '7d' });
  });

  it.each(['/api/campaigns?issuer=1944048', '/api/clusters?issuer=0000000000', '/api/clusters?issuer=KVUE'])(
    'rejects %s with 400 invalid_query',
    async (path) => {
      const reader = mockReader();
      const res = await createApp(reader).request(path);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'invalid_query', issues: [expect.objectContaining({ path: 'issuer' })] });
      expect(reader.getCampaigns).not.toHaveBeenCalled();
      expect(reader.getClusters).not.toHaveBeenCalled();
    },
  );
});

// --- Phase 4: 13F overlap ---------------------------------------------------------------

const F13_COHORT = run13fPipeline(
  JSON.parse(await readFile(new URL('../fixtures/phase4-13f.json', import.meta.url), 'utf8')),
).cohort;
const ELLIOTT = '0001791786';
const STARBOARD = '0001517137';
const EDGE = F13_COHORT.edgesAll.find((e) => e.edgeId === `2026Q3:${STARBOARD}:${ELLIOTT}`)!;
const managerOf = (cik: string) => F13_COHORT.managers.find((m) => m.managerCik === cik && m.quarterLabel === '2026Q3')!;
const filingsOf = (cik: string) => F13_COHORT.filingsByManagerQuarter.get(managerQuarterKey(cik, '2026Q3'))!;
const envelope = <T>(data: T): ApiEnvelope<T> => ({ releaseId: INFO.releaseId, builtAt: INFO.builtAt, data });

const OVERLAP_ENVELOPE = envelope<OverlapListData>({
  quarter: '2026Q3',
  availableQuarters: ['2026Q3', '2026Q2'],
  commonStockOnly: false,
  summary: { verifiedManagers: 3, withheldManagers: 1, overlapPairs: 1, maxOverlapPct: EDGE.overlapPct, uniqueSharedSecurities: 5 },
  ...toOverlapPairs([EDGE]),
  managers: F13_COHORT.managers.filter((m) => m.quarterLabel === '2026Q3'),
});
const EDGE_DETAIL_ENVELOPE = envelope<OverlapEdgeDetail>({
  edge: EDGE,
  managerA: managerOf(STARBOARD),
  managerB: managerOf(ELLIOTT),
  managerAFilings: filingsOf(STARBOARD),
  managerBFilings: filingsOf(ELLIOTT),
  comparisonPriorQuarter: '2026Q2',
});
const HOLDINGS_ENVELOPE = envelope<ManagerHoldingsDetail>({
  manager: managerOf(ELLIOTT),
  commonStockOnly: false,
  positions: F13_COHORT.positionsByManagerQuarter.get(managerQuarterKey(ELLIOTT, '2026Q3'))!,
  filings: filingsOf(ELLIOTT),
});
const PIVOT_ENVELOPE = envelope<TickerPivotData>({
  issuerCik: '0001944048',
  issuerName: 'Kenvue Inc.',
  ticker: 'KVUE',
  f13Holders: [],
  form4Clusters: [],
  campaigns13d: [STARBOARD_DETAIL.campaign],
});

describe('GET /api/overlap', () => {
  it('returns the release envelope and forwards validated params (commonStockOnly coerced to boolean)', async () => {
    const reader = mockReader({ getOverlap: vi.fn(async () => OVERLAP_ENVELOPE) });
    const res = await createApp(reader).request(
      '/api/overlap?releaseId=rel-a&quarter=2026Q2&commonStockOnly=true&q=kvue&issuer=0001944048',
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(JSON.parse(JSON.stringify(OVERLAP_ENVELOPE)));
    expect(reader.getOverlap).toHaveBeenCalledWith({
      releaseId: 'rel-a',
      quarter: '2026Q2',
      commonStockOnly: true,
      q: 'kvue',
      issuer: '0001944048',
    });
  });

  it.each([
    ['quarter', 'quarter=2026Q5'],
    ['commonStockOnly', 'commonStockOnly=yes'],
    ['issuer', 'issuer=123'],
    ['empty releaseId', 'releaseId='],
  ])('rejects an invalid %s with 400', async (_label, qs) => {
    const reader = mockReader();
    const res = await createApp(reader).request(`/api/overlap?${qs}`);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'invalid_query', issues: expect.any(Array) });
    expect(reader.getOverlap).not.toHaveBeenCalled();
  });

  it('maps NoReleasePublishedError to 503 and ReleaseEvictedError to 409', async () => {
    const none = await createApp(mockReader({ getOverlap: throwing(new NoReleasePublishedError()) })).request('/api/overlap');
    expect(none.status).toBe(503);
    expect(await none.json()).toMatchObject({ error: 'no_release_published' });
    const evicted = await createApp(mockReader({ getOverlap: throwing(new ReleaseEvictedError('rel-old', 'rel-new')) })).request(
      '/api/overlap?releaseId=rel-old',
    );
    expect(evicted.status).toBe(409);
    expect(await evicted.json()).toMatchObject({ error: 'release_evicted', currentReleaseId: 'rel-new' });
  });
});

describe('GET /api/overlap/edges/:edgeId', () => {
  it('returns the edge detail for a URL-encoded id with colons', async () => {
    const reader = mockReader({ getOverlapEdgeDetail: vi.fn(async () => EDGE_DETAIL_ENVELOPE) });
    const res = await createApp(reader).request(`/api/overlap/edges/${encodeURIComponent(EDGE.edgeId)}?commonStockOnly=false`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(JSON.parse(JSON.stringify(EDGE_DETAIL_ENVELOPE)));
    expect(reader.getOverlapEdgeDetail).toHaveBeenCalledWith(EDGE.edgeId, { commonStockOnly: false });
  });

  it('returns 404 overlap_edge_not_found', async () => {
    const reader = mockReader();
    const res = await createApp(reader).request('/api/overlap/edges/2026Q3%3A0000000001%3A0000000002');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error: 'overlap_edge_not_found',
      edgeId: '2026Q3:0000000001:0000000002',
      message: 'Overlap edge 2026Q3:0000000001:0000000002 was not found in this snapshot.',
    });
  });

  it('rejects an invalid query with 400 and maps 503/409', async () => {
    const reader = mockReader();
    const bad = await createApp(reader).request(`/api/overlap/edges/x?commonStockOnly=1`);
    expect(bad.status).toBe(400);
    expect(reader.getOverlapEdgeDetail).not.toHaveBeenCalled();
    const none = await createApp(mockReader({ getOverlapEdgeDetail: throwing(new NoReleasePublishedError()) })).request(
      '/api/overlap/edges/x',
    );
    expect(none.status).toBe(503);
    const evicted = await createApp(
      mockReader({ getOverlapEdgeDetail: throwing(new ReleaseEvictedError('rel-old', 'rel-new')) }),
    ).request('/api/overlap/edges/x?releaseId=rel-old');
    expect(evicted.status).toBe(409);
  });
});

describe('GET /api/overlap/managers/:managerCik', () => {
  it('returns the manager holdings and forwards validated params', async () => {
    const reader = mockReader({ getManagerHoldings: vi.fn(async () => HOLDINGS_ENVELOPE) });
    const res = await createApp(reader).request(`/api/overlap/managers/${ELLIOTT}?quarter=2026Q3&commonStockOnly=true`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(JSON.parse(JSON.stringify(HOLDINGS_ENVELOPE)));
    expect(reader.getManagerHoldings).toHaveBeenCalledWith(ELLIOTT, { quarter: '2026Q3', commonStockOnly: true });
  });

  it('returns 404 manager_not_found', async () => {
    const res = await createApp(mockReader()).request('/api/overlap/managers/0000000001');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error: 'manager_not_found',
      managerCik: '0000000001',
      message: '13F manager 0000000001 was not found in this snapshot.',
    });
  });

  it.each(['/api/overlap/managers/1791786', '/api/overlap/managers/0000000000', `/api/overlap/managers/${ELLIOTT}?quarter=Q3`])(
    'rejects %s with 400 invalid_query',
    async (path) => {
      const reader = mockReader();
      const res = await createApp(reader).request(path);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'invalid_query', issues: expect.any(Array) });
      expect(reader.getManagerHoldings).not.toHaveBeenCalled();
    },
  );

  it('maps NoReleasePublishedError to 503 and ReleaseEvictedError to 409', async () => {
    const none = await createApp(mockReader({ getManagerHoldings: throwing(new NoReleasePublishedError()) })).request(
      `/api/overlap/managers/${ELLIOTT}`,
    );
    expect(none.status).toBe(503);
    const evicted = await createApp(
      mockReader({ getManagerHoldings: throwing(new ReleaseEvictedError('rel-old', 'rel-new')) }),
    ).request(`/api/overlap/managers/${ELLIOTT}?releaseId=rel-old`);
    expect(evicted.status).toBe(409);
    expect(await evicted.json()).toMatchObject({ error: 'release_evicted' });
  });
});

describe('GET /api/tickers/:issuerCik/pivot', () => {
  it('returns the pivot and forwards validated params', async () => {
    const reader = mockReader({ getTickerPivot: vi.fn(async () => PIVOT_ENVELOPE) });
    const res = await createApp(reader).request('/api/tickers/0001944048/pivot?quarter=2026Q3&releaseId=rel-a');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(JSON.parse(JSON.stringify(PIVOT_ENVELOPE)));
    expect(reader.getTickerPivot).toHaveBeenCalledWith('0001944048', { quarter: '2026Q3', releaseId: 'rel-a' });
  });

  it('returns 404 ticker_not_found', async () => {
    const res = await createApp(mockReader()).request('/api/tickers/0009999999/pivot');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error: 'ticker_not_found',
      issuerCik: '0009999999',
      message: 'Issuer 0009999999 has no 13F, Form 4 or 13D evidence in this snapshot.',
    });
  });

  it.each(['/api/tickers/KVUE/pivot', '/api/tickers/0000000000/pivot', '/api/tickers/0001944048/pivot?quarter=2026-09'])(
    'rejects %s with 400 invalid_query',
    async (path) => {
      const reader = mockReader();
      const res = await createApp(reader).request(path);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'invalid_query', issues: expect.any(Array) });
      expect(reader.getTickerPivot).not.toHaveBeenCalled();
    },
  );

  it('maps NoReleasePublishedError to 503 and ReleaseEvictedError to 409', async () => {
    const none = await createApp(mockReader({ getTickerPivot: throwing(new NoReleasePublishedError()) })).request(
      '/api/tickers/0001944048/pivot',
    );
    expect(none.status).toBe(503);
    const evicted = await createApp(mockReader({ getTickerPivot: throwing(new ReleaseEvictedError('rel-old', 'rel-new')) })).request(
      '/api/tickers/0001944048/pivot?releaseId=rel-old',
    );
    expect(evicted.status).toBe(409);
  });
});
