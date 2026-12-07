import { hc } from 'hono/client';
import type { AppType, CurrentReleaseResponse } from '../../server/app.ts';
import type {
  ApiEnvelope,
  CampaignDetail,
  CampaignDetailQueryOptions,
  CampaignsListData,
  CampaignsQueryOptions,
  OverviewData,
  OverviewQueryOptions,
  ReleaseConflictResponse,
} from '../../shared/contracts.ts';

/** Same-origin RPC client: Vite proxies /api in dev, the Node server serves both in prod. */
export const api = hc<AppType>('/');

export type OverviewResult =
  | { kind: 'ok'; envelope: ApiEnvelope<OverviewData> }
  | { kind: 'no_release'; message: string }
  | { kind: 'evicted'; conflict: ReleaseConflictResponse };

export type CampaignsResult =
  | { kind: 'ok'; envelope: ApiEnvelope<CampaignsListData> }
  | { kind: 'no_release'; message: string }
  | { kind: 'evicted'; conflict: ReleaseConflictResponse };

export type CampaignDetailResult =
  | { kind: 'ok'; envelope: ApiEnvelope<CampaignDetail> }
  | { kind: 'not_found'; message: string }
  | { kind: 'no_release'; message: string }
  | { kind: 'evicted'; conflict: ReleaseConflictResponse };

export type CurrentReleaseResult = { kind: 'ok'; release: CurrentReleaseResponse } | { kind: 'no_release'; message: string };

export class ApiRequestError extends Error {
  override readonly name = 'ApiRequestError';
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function fetchOverview(query: OverviewQueryOptions, signal?: AbortSignal): Promise<OverviewResult> {
  const res = await api.api.overview.$get({ query }, { init: { signal } });
  if (res.status === 200) return { kind: 'ok', envelope: await res.json() };
  if (res.status === 503) return { kind: 'no_release', message: (await res.json()).message };
  if (res.status === 409) return { kind: 'evicted', conflict: await res.json() };
  throw new ApiRequestError(res.status, `The filing overview could not be loaded (HTTP ${res.status}).`);
}

export async function fetchCurrentRelease(signal?: AbortSignal): Promise<CurrentReleaseResult> {
  const res = await api.api.releases.current.$get(undefined, { init: { signal } });
  if (res.status === 200) return { kind: 'ok', release: await res.json() };
  if (res.status === 503) return { kind: 'no_release', message: (await res.json()).message };
  const status: number = (res as Response).status;
  throw new ApiRequestError(status, `Snapshot status is unavailable (HTTP ${status}).`);
}

export async function fetchCampaigns(query: CampaignsQueryOptions, signal?: AbortSignal): Promise<CampaignsResult> {
  const res = await api.api.campaigns.$get({ query }, { init: { signal } });
  if (res.status === 200) return { kind: 'ok', envelope: await res.json() };
  if (res.status === 503) return { kind: 'no_release', message: (await res.json()).message };
  if (res.status === 409) return { kind: 'evicted', conflict: await res.json() };
  throw new ApiRequestError(res.status, `13D campaigns could not be loaded (HTTP ${res.status}).`);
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
  throw new ApiRequestError(res.status, `This campaign could not be loaded (HTTP ${res.status}).`);
}
