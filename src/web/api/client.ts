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
  OverlapPair,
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

/** The server names only the release it serves, so the pin that failed comes from the request. */
type EvictedResult = { kind: 'evicted'; conflict: ReleaseConflictResponse & { requestedReleaseId: string } };

export type OverviewResult =
  /** `hasMore`: the requested `limit` left out some matches. */
  | { kind: 'ok'; envelope: ApiEnvelope<OverviewData>; hasMore: boolean; total: number | null }
  | { kind: 'no_release'; message: string }
  | EvictedResult;

export type CampaignsResult =
  | { kind: 'ok'; envelope: ApiEnvelope<CampaignsListData> }
  | { kind: 'no_release'; message: string }
  | EvictedResult;

type CampaignDetailResult =
  | { kind: 'ok'; envelope: ApiEnvelope<CampaignDetail> }
  | { kind: 'not_found'; message: string }
  | { kind: 'no_release'; message: string }
  | EvictedResult;

export type ClustersResult =
  | { kind: 'ok'; envelope: ApiEnvelope<ClustersListData> }
  | { kind: 'no_release'; message: string }
  | EvictedResult;

type ClusterDetailResult =
  | { kind: 'ok'; envelope: ApiEnvelope<Form4ClusterDetail> }
  | { kind: 'not_found'; message: string }
  | { kind: 'no_release'; message: string }
  | EvictedResult;

/** A pair of the list, with the facts of its two managers put back in. */
export type OverlapRow = OverlapPair & {
  managerAName: string;
  managerBName: string;
  managerADenominatorUsd: number;
  managerBDenominatorUsd: number;
  managerAPositionCountN: number;
  managerBPositionCountN: number;
  managerASourceUrl: string;
  managerBSourceUrl: string;
};

export type OverlapRows = Omit<OverlapListData, 'edges' | 'pairManagers'> & { edges: OverlapRow[] };

export type OverlapResult =
  | { kind: 'ok'; envelope: ApiEnvelope<OverlapRows> }
  | { kind: 'no_release'; message: string }
  | EvictedResult;

type OverlapEdgeDetailResult =
  | { kind: 'ok'; envelope: ApiEnvelope<OverlapEdgeDetail> }
  | { kind: 'not_found'; message: string }
  | { kind: 'no_release'; message: string }
  | EvictedResult;

type ManagerHoldingsResult =
  | { kind: 'ok'; envelope: ApiEnvelope<ManagerHoldingsDetail> }
  | { kind: 'not_found'; message: string }
  | { kind: 'no_release'; message: string }
  | EvictedResult;

export type TickerPivotResult =
  | { kind: 'ok'; envelope: ApiEnvelope<TickerPivotData> }
  | { kind: 'not_found'; message: string }
  | { kind: 'no_release'; message: string }
  | EvictedResult;

/** Release facts the UI shows. */
export type ReleaseStatus = SnapshotMetadata & {
  releaseId: string;
  builtAt: string;
  /** Sequence of the pair being served, also on its previous release. Null on the unprotected path. */
  servedSequence: number | null;
};

type CurrentReleaseResult = { kind: 'ok'; release: ReleaseStatus } | { kind: 'no_release' };
export type ReleaseResult = CurrentReleaseResult | { kind: 'not_found' };
/** `about` is what the status says about the snapshot on screen, like a lookup of it by ID. */
export type StatusResult = CurrentReleaseResult & { about?: { releaseId: string; answer: ReleaseResult } };

class ApiRequestError extends Error {
  override readonly name = 'ApiRequestError';
}

/** An integer the server can publish as a sequence. */
export const isSequence = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 2_147_483_647;

/** Null, or no field at all, means the server is not protected. Any other wrong value makes the whole answer a failed check. */
function checkedSequence(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (!isSequence(value)) throw new ApiRequestError('The snapshot status is not valid.');
  return value;
}

/** Only a pinned request can answer 409. */
async function evicted(res: { json(): Promise<ReleaseConflictResponse> }, { releaseId }: { releaseId?: string }): Promise<EvictedResult> {
  return { kind: 'evicted', conflict: { ...(await res.json()), requestedReleaseId: releaseId! } };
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
  if (res.status === 409) return evicted(res, query);
  throw new ApiRequestError(`The filing overview could not be loaded (HTTP ${res.status}).`);
}

/** Never from a cache, and never stalled for long: later checks wait for the one that is running. */
const statusInit = (signal: AbortSignal): RequestInit => ({
  cache: 'no-store',
  signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
});

/** The current release, and what the server says about `asked`, the snapshot on screen. */
export async function fetchStatus(asked: string | undefined, signal: AbortSignal): Promise<StatusResult> {
  // The server refuses any address with a null character, and a broken link must not stop the status.
  const query = { shown: asked?.includes('\0') ? undefined : asked };
  const res = await api.api.health.$get({ query }, { init: statusInit(signal) });
  // The Vercel entry answers 503 on every route when it cannot start; the typed client doesn't know that.
  if ((res.status as number) === 503) return { kind: 'no_release' };
  if (!res.ok) throw new ApiRequestError(`Snapshot status is unavailable (HTTP ${res.status}).`);
  const { releaseId, builtAt, sourceMode, filingCoverage, servedSequence, shown }: HealthResponse = await res.json();
  if (releaseId === null || builtAt === null) return { kind: 'no_release' };
  const release = { releaseId, builtAt, sourceMode: sourceMode ?? 'unknown', filingCoverage, servedSequence: checkedSequence(servedSequence) };
  const about = releaseId === asked ? release : shown;
  const sequence = about?.servedSequence ?? null;
  // An answer that can't be right counts as none, and the page asks for the snapshot by its ID.
  const usable = about?.releaseId === asked && (sequence === null ? release.servedSequence === null : isSequence(sequence) && sequence >= (release.servedSequence ?? 0));
  const answer: ReleaseResult | undefined = about === null ? { kind: 'not_found' } : about && usable ? { kind: 'ok', release: { ...about, servedSequence: sequence } } : undefined;
  return { kind: 'ok', release, about: asked !== undefined && answer ? { releaseId: asked, answer } : undefined };
}

/** 503 means no release may be read now. Any other failure says nothing about the release, so it throws. */
export async function fetchRelease(releaseId: string, signal: AbortSignal): Promise<ReleaseResult> {
  const res = await api.api.releases['by-id'][':releaseId'].$get(
    { param: { releaseId: encodeURIComponent(releaseId) } },
    { init: statusInit(signal) },
  );
  // Only the Vercel entry sends this, which the typed client doesn't know.
  if ((res.status as number) === 503) return { kind: 'no_release' };
  if (res.status === 200) {
    const release: ReleaseStatus = await res.json();
    if (release.releaseId !== releaseId) throw new ApiRequestError('The server answered for a different snapshot.');
    return { kind: 'ok', release: { ...release, servedSequence: checkedSequence(release.servedSequence) } };
  }
  if (res.status === 404) return { kind: 'not_found' };
  throw new ApiRequestError('Snapshot status is unavailable.');
}

export async function fetchCampaigns(query: CampaignsQueryOptions, signal?: AbortSignal): Promise<CampaignsResult> {
  const res = await api.api.campaigns.$get({ query }, { init: { signal } });
  if (res.status === 200) return { kind: 'ok', envelope: await res.json() };
  if (res.status === 503) return { kind: 'no_release', message: (await res.json()).message };
  if (res.status === 409) return evicted(res, query);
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
  if (res.status === 409) return evicted(res, query);
  throw new ApiRequestError(`This campaign could not be loaded (HTTP ${res.status}).`);
}

export async function fetchClusters(query: ClustersQueryOptions, signal?: AbortSignal): Promise<ClustersResult> {
  const res = await api.api.clusters.$get({ query }, { init: { signal } });
  if (res.status === 200) return { kind: 'ok', envelope: await res.json() };
  if (res.status === 503) return { kind: 'no_release', message: (await res.json()).message };
  if (res.status === 409) return evicted(res, query);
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
  if (res.status === 409) return evicted(res, query);
  throw new ApiRequestError(`This purchase cluster could not be loaded (HTTP ${res.status}).`);
}

function withManagers({ pairManagers, edges, ...data }: OverlapListData): OverlapRows {
  const managers = new Map(pairManagers.map((manager) => [manager.managerCik, manager]));
  return {
    ...data,
    edges: edges.map((edge) => {
      const a = managers.get(edge.managerACik)!;
      const b = managers.get(edge.managerBCik)!;
      return {
        ...edge,
        managerAName: a.managerName, managerADenominatorUsd: a.denominatorUsd, managerAPositionCountN: a.positionCountN, managerASourceUrl: a.sourceUrl,
        managerBName: b.managerName, managerBDenominatorUsd: b.denominatorUsd, managerBPositionCountN: b.positionCountN, managerBSourceUrl: b.sourceUrl,
      };
    }),
  };
}

export async function fetchOverlap(options: OverlapQueryOptions, signal?: AbortSignal): Promise<OverlapResult> {
  const res = await api.api.overlap.$get({ query: options }, { init: { signal } });
  if (res.status === 200) {
    const envelope: ApiEnvelope<OverlapListData> = await res.json();
    return { kind: 'ok', envelope: { ...envelope, data: withManagers(envelope.data) } };
  }
  if (res.status === 503) return { kind: 'no_release', message: (await res.json()).message };
  if (res.status === 409) return evicted(res, options);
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
  if (res.status === 409) return evicted(res, options);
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
  if (res.status === 409) return evicted(res, options);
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
  if (res.status === 409) return evicted(res, options);
  throw new ApiRequestError(`The cross-pillar view for this issuer could not be loaded (HTTP ${res.status}).`);
}
