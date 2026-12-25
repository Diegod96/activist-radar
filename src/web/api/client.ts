import { hc } from 'hono/client';
import type { AppType, HealthResponse } from '../../server/app.ts';
import type {
  ApiEnvelope,
  CampaignDetail,
  CampaignDetailQueryOptions,
  CampaignsListData,
  CampaignsQueryOptions,
  ClusterDetailQueryOptions,
  ClustersListData,
  ClustersQueryOptions,
  Form4ClusterDetail,
  ManagerHoldingsDetail,
  ManagerHoldingsQueryOptions,
  OverlapEdgeDetail,
  OverlapEdgeDetailQueryOptions,
  OverlapListData,
  OverlapQueryOptions,
  OverviewData,
  OverviewQueryOptions,
  ReleaseConflictResponse,
  SnapshotMetadata,
  TickerPivotData,
  TickerPivotQueryOptions,
} from '../../shared/contracts.ts';

let customApiFetch: typeof fetch | undefined;

/** Routes API calls through a custom fetch (the in-browser demo app); `undefined` restores global fetch. */
export function setApiFetch(fn: typeof fetch | undefined): void {
  customApiFetch = fn;
}

/** Same-origin RPC client: Vite proxies /api in dev, the Node server serves both in prod. */
const api = hc<AppType>('/', {
  fetch: (input: RequestInfo | URL, init?: RequestInit) => (customApiFetch ?? globalThis.fetch)(input, init),
});

export type OverviewResult =
  /** `hasMore`: the requested `limit` left out some matches. */
  | { kind: 'ok'; envelope: ApiEnvelope<OverviewData>; hasMore: boolean; total: number | null }
  | { kind: 'no_release'; message: string }
  | { kind: 'evicted'; conflict: ReleaseConflictResponse };

export type CampaignsResult =
  | { kind: 'ok'; envelope: ApiEnvelope<CampaignsListData> }
  | { kind: 'no_release'; message: string }
  | { kind: 'evicted'; conflict: ReleaseConflictResponse };

type CampaignDetailResult =
  | { kind: 'ok'; envelope: ApiEnvelope<CampaignDetail> }
  | { kind: 'not_found'; message: string }
  | { kind: 'no_release'; message: string }
  | { kind: 'evicted'; conflict: ReleaseConflictResponse };

export type ClustersResult =
  | { kind: 'ok'; envelope: ApiEnvelope<ClustersListData> }
  | { kind: 'no_release'; message: string }
  | { kind: 'evicted'; conflict: ReleaseConflictResponse };

type ClusterDetailResult =
  | { kind: 'ok'; envelope: ApiEnvelope<Form4ClusterDetail> }
  | { kind: 'not_found'; message: string }
  | { kind: 'no_release'; message: string }
  | { kind: 'evicted'; conflict: ReleaseConflictResponse };

export type OverlapResult =
  | { kind: 'ok'; envelope: ApiEnvelope<OverlapListData> }
  | { kind: 'no_release'; message: string }
  | { kind: 'evicted'; conflict: ReleaseConflictResponse };

type OverlapEdgeDetailResult =
  | { kind: 'ok'; envelope: ApiEnvelope<OverlapEdgeDetail> }
  | { kind: 'not_found'; message: string }
  | { kind: 'no_release'; message: string }
  | { kind: 'evicted'; conflict: ReleaseConflictResponse };

type ManagerHoldingsResult =
  | { kind: 'ok'; envelope: ApiEnvelope<ManagerHoldingsDetail> }
  | { kind: 'not_found'; message: string }
  | { kind: 'no_release'; message: string }
  | { kind: 'evicted'; conflict: ReleaseConflictResponse };

export type TickerPivotResult =
  | { kind: 'ok'; envelope: ApiEnvelope<TickerPivotData> }
  | { kind: 'not_found'; message: string }
  | { kind: 'no_release'; message: string }
  | { kind: 'evicted'; conflict: ReleaseConflictResponse };

/** Release facts the UI shows. */
export type ReleaseStatus = SnapshotMetadata & { releaseId: string; builtAt: string };

type CurrentReleaseResult = { kind: 'ok'; release: ReleaseStatus } | { kind: 'no_release' };

class ApiRequestError extends Error {
  override readonly name = 'ApiRequestError';
}

/** How many filings match, when the snapshot summary already says so; null for a search or combined filters. */
function matchingTotal(summary: OverviewData['summary'], { q, pillar, status }: OverviewQueryOptions): number | null {
  if (q || (pillar && status)) return null;
  if (pillar) return summary.pillars[({ '13d': 'd13', form4: 'form4', '13f': 'f13' } as const)[pillar]];
  if (status === 'verified') return summary.verifiedCount;
  if (status === 'withheld') return summary.withheldCount;
  if (status) return null;
  return summary.totalItems;
}

export async function fetchOverview(query: OverviewQueryOptions, signal?: AbortSignal): Promise<OverviewResult> {
  const { limit } = query;
  // One row past the limit tells whether anything was left out.
  const res = await api.api.overview.$get({ query: { ...query, limit: limit && limit + 1 } }, { init: { signal } });
  if (res.status === 200) {
    const envelope: ApiEnvelope<OverviewData> = await res.json();
    const { items } = envelope.data;
    const hasMore = limit !== undefined && items.length > limit;
    return {
      kind: 'ok',
      hasMore,
      total: matchingTotal(envelope.data.summary, query),
      envelope: hasMore ? { ...envelope, data: { ...envelope.data, items: items.slice(0, limit) } } : envelope,
    };
  }
  if (res.status === 503) return { kind: 'no_release', message: (await res.json()).message };
  if (res.status === 409) return { kind: 'evicted', conflict: await res.json() };
  throw new ApiRequestError(`The filing overview could not be loaded (HTTP ${res.status}).`);
}

export async function fetchCurrentRelease(signal?: AbortSignal): Promise<CurrentReleaseResult> {
  const res = await api.api.health.$get(undefined, { init: { signal } });
  // The Vercel entry answers 503 on every route when it cannot start; the typed client doesn't know that.
  if ((res.status as number) === 503) return { kind: 'no_release' };
  if (!res.ok) throw new ApiRequestError(`Snapshot status is unavailable (HTTP ${res.status}).`);
  const { releaseId, builtAt, sourceMode, filingCoverage }: HealthResponse = await res.json();
  if (releaseId === null || builtAt === null) return { kind: 'no_release' };
  return { kind: 'ok', release: { releaseId, builtAt, sourceMode: sourceMode ?? 'unknown', filingCoverage } };
}

export async function fetchRelease(releaseId: string, signal?: AbortSignal): Promise<ReleaseStatus | null> {
  const res = await api.api.releases['by-id'][':releaseId'].$get(
    { param: { releaseId: encodeURIComponent(releaseId) } },
    { init: { signal } },
  );
  if (res.status === 200) return await res.json();
  if (res.status === 404) return null;
  throw new ApiRequestError('Snapshot status is unavailable.');
}

export async function fetchCampaigns(query: CampaignsQueryOptions, signal?: AbortSignal): Promise<CampaignsResult> {
  const res = await api.api.campaigns.$get({ query }, { init: { signal } });
  if (res.status === 200) return { kind: 'ok', envelope: await res.json() };
  if (res.status === 503) return { kind: 'no_release', message: (await res.json()).message };
  if (res.status === 409) return { kind: 'evicted', conflict: await res.json() };
  throw new ApiRequestError(`13D campaigns could not be loaded (HTTP ${res.status}).`);
}

export async function fetchCampaignDetail(
  campaignKey: string,
  query: CampaignDetailQueryOptions,
  signal?: AbortSignal,
): Promise<CampaignDetailResult> {
  // Hono's client does not encode path params; campaign keys may contain reserved characters.
  const res = await api.api.campaigns[':campaignKey'].$get(
    { param: { campaignKey: encodeURIComponent(campaignKey) }, query },
    { init: { signal } },
  );
  if (res.status === 200) return { kind: 'ok', envelope: await res.json() };
  if (res.status === 404) return { kind: 'not_found', message: (await res.json()).message };
  if (res.status === 503) return { kind: 'no_release', message: (await res.json()).message };
  if (res.status === 409) return { kind: 'evicted', conflict: await res.json() };
  throw new ApiRequestError(`This campaign could not be loaded (HTTP ${res.status}).`);
}

export async function fetchClusters(query: ClustersQueryOptions, signal?: AbortSignal): Promise<ClustersResult> {
  const res = await api.api.clusters.$get({ query }, { init: { signal } });
  if (res.status === 200) return { kind: 'ok', envelope: await res.json() };
  if (res.status === 503) return { kind: 'no_release', message: (await res.json()).message };
  if (res.status === 409) return { kind: 'evicted', conflict: await res.json() };
  throw new ApiRequestError(`Form 4 purchase clusters could not be loaded (HTTP ${res.status}).`);
}

export async function fetchClusterDetail(
  clusterId: string,
  query: ClusterDetailQueryOptions,
  signal?: AbortSignal,
): Promise<ClusterDetailResult> {
  // Cluster ids contain `:` separators; Hono's client does not encode path params.
  const res = await api.api.clusters[':clusterId'].$get(
    { param: { clusterId: encodeURIComponent(clusterId) }, query },
    { init: { signal } },
  );
  if (res.status === 200) return { kind: 'ok', envelope: await res.json() };
  if (res.status === 404) return { kind: 'not_found', message: (await res.json()).message };
  if (res.status === 503) return { kind: 'no_release', message: (await res.json()).message };
  if (res.status === 409) return { kind: 'evicted', conflict: await res.json() };
  throw new ApiRequestError(`This purchase cluster could not be loaded (HTTP ${res.status}).`);
}

export async function fetchOverlap(options: OverlapQueryOptions, signal?: AbortSignal): Promise<OverlapResult> {
  const res = await api.api.overlap.$get({ query: options }, { init: { signal } });
  if (res.status === 200) return { kind: 'ok', envelope: await res.json() };
  if (res.status === 503) return { kind: 'no_release', message: (await res.json()).message };
  if (res.status === 409) return { kind: 'evicted', conflict: await res.json() };
  throw new ApiRequestError(`13F manager overlap could not be loaded (HTTP ${res.status}).`);
}

export async function fetchOverlapEdgeDetail(
  edgeId: string,
  options: OverlapEdgeDetailQueryOptions,
  signal?: AbortSignal,
): Promise<OverlapEdgeDetailResult> {
  // Edge ids contain `:` separators; Hono's client does not encode path params.
  const res = await api.api.overlap.edges[':edgeId'].$get(
    { param: { edgeId: encodeURIComponent(edgeId) }, query: options },
    { init: { signal } },
  );
  if (res.status === 200) return { kind: 'ok', envelope: await res.json() };
  if (res.status === 404) return { kind: 'not_found', message: (await res.json()).message };
  if (res.status === 503) return { kind: 'no_release', message: (await res.json()).message };
  if (res.status === 409) return { kind: 'evicted', conflict: await res.json() };
  throw new ApiRequestError(`This manager pair could not be loaded (HTTP ${res.status}).`);
}

export async function fetchManagerHoldings(
  managerCik: string,
  options: ManagerHoldingsQueryOptions,
  signal?: AbortSignal,
): Promise<ManagerHoldingsResult> {
  const res = await api.api.overlap.managers[':managerCik'].$get(
    { param: { managerCik: encodeURIComponent(managerCik) }, query: options },
    { init: { signal } },
  );
  if (res.status === 200) return { kind: 'ok', envelope: await res.json() };
  if (res.status === 404) return { kind: 'not_found', message: (await res.json()).message };
  if (res.status === 503) return { kind: 'no_release', message: (await res.json()).message };
  if (res.status === 409) return { kind: 'evicted', conflict: await res.json() };
  throw new ApiRequestError(`This manager's 13F holdings could not be loaded (HTTP ${res.status}).`);
}

export async function fetchTickerPivot(
  issuerCik: string,
  options: TickerPivotQueryOptions,
  signal?: AbortSignal,
): Promise<TickerPivotResult> {
  const res = await api.api.tickers[':issuerCik'].pivot.$get(
    { param: { issuerCik: encodeURIComponent(issuerCik) }, query: options },
    { init: { signal } },
  );
  if (res.status === 200) return { kind: 'ok', envelope: await res.json() };
  if (res.status === 404) return { kind: 'not_found', message: (await res.json()).message };
  if (res.status === 503) return { kind: 'no_release', message: (await res.json()).message };
  if (res.status === 409) return { kind: 'evicted', conflict: await res.json() };
  throw new ApiRequestError(`The cross-pillar view for this issuer could not be loaded (HTTP ${res.status}).`);
}
