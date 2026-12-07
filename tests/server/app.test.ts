import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/server/app.ts';
import { readFile } from 'node:fs/promises';
import { reconstructCampaign, type ReconstructCampaignInput } from '../../src/ingest/13d/state-machine.ts';
import {
  NoReleasePublishedError,
  ReleaseEvictedError,
  type ApiEnvelope,
  type CampaignDetail,
  type CampaignsListData,
  type ClustersListData,
  type Form4ClusterDetail,
  type Form4ClusterSummary,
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
    getCampaigns: vi.fn<SnapshotReaderInterface['getCampaigns']>(async () => ({
      releaseId: MANIFEST.releaseId,
      builtAt: MANIFEST.builtAt,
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
      releaseId: MANIFEST.releaseId,
      builtAt: MANIFEST.builtAt,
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

const CAMPAIGN_FIXTURE: ReconstructCampaignInput[] = JSON.parse(
  await readFile(new URL('../fixtures/phase1-campaigns.json', import.meta.url), 'utf8'),
);
const STARBOARD_DETAIL: CampaignDetail = reconstructCampaign(CAMPAIGN_FIXTURE[0]!);
const STARBOARD_KEY = STARBOARD_DETAIL.campaign.campaignKey; // '0001944048:0001517137'
const CAMPAIGNS_ENVELOPE: ApiEnvelope<CampaignsListData> = {
  releaseId: MANIFEST.releaseId,
  builtAt: MANIFEST.builtAt,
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
  releaseId: MANIFEST.releaseId,
  builtAt: MANIFEST.builtAt,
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
      requestedReleaseId: 'rel-old',
      currentReleaseId: 'rel-new',
      message: 'Release rel-old is no longer available.',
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
      cacheKey: 'a'.repeat(64),
      aiProfile: 'anthropic:claude-sonnet-5-5-20260929',
      provider: 'anthropic',
      modelId: 'claude-sonnet-5-5-20260929',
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
    expect(await res.json()).toMatchObject({ error: 'release_evicted', requestedReleaseId: 'rel-old', currentReleaseId: 'rel-new' });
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
  releaseId: MANIFEST.releaseId,
  builtAt: MANIFEST.builtAt,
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
  releaseId: MANIFEST.releaseId,
  builtAt: MANIFEST.builtAt,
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
      requestedReleaseId: 'rel-old',
      currentReleaseId: 'rel-new',
      message: 'Release rel-old is no longer available.',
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
    expect(await res.json()).toMatchObject({ error: 'release_evicted', requestedReleaseId: 'rel-old', currentReleaseId: 'rel-new' });
  });
});
