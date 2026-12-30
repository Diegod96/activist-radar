/**
 * Runtime-agnostic Hono app. Keep this file free of Node-only imports (`node:*`,
 * `@hono/node-server`, SnapshotManager): tsconfig.web.json includes it so the browser bundle
 * can `import type { AppType }` for the `hc<AppType>` RPC client.
 */
import { Hono } from 'hono';
import { validator } from 'hono/validator';
import { z } from 'zod';
import {
  CampaignDetailQueryOptionsSchema,
  CampaignsQueryOptionsSchema,
  ClusterDetailQueryOptionsSchema,
  ClustersQueryOptionsSchema,
  CikSchema,
  ManagerHoldingsQueryOptionsSchema,
  NoReleasePublishedError,
  OverlapEdgeDetailQueryOptionsSchema,
  OverlapQueryOptionsSchema,
  OverviewQueryOptionsSchema,
  ReleaseEvictedError,
  TickerPivotQueryOptionsSchema,
  type ApiEnvelope,
  type CampaignDetail,
  type CampaignNotFoundResponse,
  type CampaignsListData,
  type ClusterNotFoundResponse,
  type ClustersListData,
  type Form4ClusterDetail,
  type ManagerHoldingsDetail,
  type ManagerNotFoundResponse,
  type NoReleaseResponse,
  type OverlapEdgeDetail,
  type OverlapListData,
  type OverlapNotFoundResponse,
  type OverviewData,
  type ReleaseConflictResponse,
  type SnapshotReaderInterface,
  type SnapshotMetadata,
  type TickerNotFoundResponse,
  type TickerPivotData,
} from '../shared/contracts.ts';
import { GuestReleaseSchema, type GuestRelease } from '../shared/publication.ts';

interface InvalidQueryResponse {
  error: 'invalid_query';
  message: string;
  issues: { path: string; message: string }[];
}

/** Also what the UI polls for the current release: it answers 200 even when no release may be read. */
export interface HealthResponse {
  ok: true;
  releaseId: string | null;
  builtAt: string | null;
  sourceMode: SnapshotMetadata['sourceMode'] | null;
  filingCoverage: SnapshotMetadata['filingCoverage'];
  /** Always sent. Optional because the UI does not read it. */
  servedSequence?: number | null;
  /** What the lookup by ID says about the snapshot named in the request: null if it may not be read. Left out for the current one. */
  shown?: GuestRelease | null;
}

const NO_RELEASE_MESSAGE = 'No filing snapshot has been published yet. Run `pnpm build` to publish one.';

function noRelease(message = NO_RELEASE_MESSAGE): NoReleaseResponse {
  return { error: 'no_release_published', message };
}

function releaseEvicted(err: ReleaseEvictedError): ReleaseConflictResponse {
  return {
    error: 'release_evicted',
    currentReleaseId: err.currentReleaseId,
    message: 'This snapshot is no longer available.',
  };
}

function invalidQuery(issues: z.core.$ZodIssue[]): InvalidQueryResponse {
  return {
    error: 'invalid_query',
    message: 'One or more query parameters are invalid.',
    issues: issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
  };
}

const ManagerCikParamSchema = z.object({ managerCik: CikSchema });
const IssuerCikParamSchema = z.object({ issuerCik: CikSchema });

/** `history` is the offline drill in history.ts. Without it, its path is unknown like any other. */
export function createApp(snapshotReader: SnapshotReaderInterface, history?: Hono) {
  const app = new Hono()
    .onError((_err, c) => {
      // Not the error: the database driver attaches the statement and its parameters to it.
      console.error('[api] unhandled error');
      return c.json({ error: 'internal_error', message: 'Unexpected server error.' }, 500);
    })
    // Access can be withdrawn at any time, so no answer may be reused, errors included.
    .use('/api/*', async (c, next) => {
      await next();
      c.header('Cache-Control', 'no-store');
    })
    .use('/api/*', async (c, next) => (c.req.url.includes('%00') ? c.json(invalidQuery([]), 400) : next()))
    .get('/api/health', validator('query', ({ shown }) => ({ shown: typeof shown === 'string' ? shown : undefined })), async (c) => {
      const { shown } = c.req.valid('query');
      const info = await snapshotReader.getCurrentInfo();
      const body: HealthResponse = {
        ok: true,
        releaseId: info?.releaseId ?? null,
        builtAt: info?.builtAt ?? null,
        sourceMode: info?.sourceMode ?? null,
        filingCoverage: info?.filingCoverage ?? null,
        servedSequence: info?.servedSequence ?? null,
      };
      // After the current one, so that it is never the older of the two.
      if (shown && shown !== info?.releaseId) body.shown = GuestReleaseSchema.nullable().parse(await snapshotReader.getReleaseInfo(shown));
      return c.json(body, 200);
    })
    .get('/api/releases/current', async (c) => {
      const info = await snapshotReader.getCurrentInfo();
      if (!info) return c.json(noRelease(), 503);
      const body: GuestRelease = GuestReleaseSchema.parse(info);
      return c.json(body, 200);
    })
    .get('/api/releases/by-id/:releaseId', async (c) => {
      const info = await snapshotReader.getReleaseInfo(c.req.param('releaseId'));
      if (!info) return c.json({ error: 'release_not_found', message: 'This snapshot is no longer available.' }, 404);
      const body: GuestRelease = GuestReleaseSchema.parse(info);
      return c.json(body, 200);
    })
    .get(
      '/api/overview',
      validator('query', (value, c) => {
        const parsed = OverviewQueryOptionsSchema.safeParse(value);
        if (!parsed.success) return c.json(invalidQuery(parsed.error.issues), 400);
        return parsed.data;
      }),
      async (c) => {
        const query = c.req.valid('query');
        try {
          const envelope: ApiEnvelope<OverviewData> = await snapshotReader.getOverview(query);
          return c.json(envelope, 200);
        } catch (err) {
          if (err instanceof NoReleasePublishedError) return c.json(noRelease(err.message), 503);
          if (err instanceof ReleaseEvictedError) return c.json(releaseEvicted(err), 409);
          throw err;
        }
      },
    )
    .get(
      '/api/campaigns',
      validator('query', (value, c) => {
        const parsed = CampaignsQueryOptionsSchema.safeParse(value);
        if (!parsed.success) return c.json(invalidQuery(parsed.error.issues), 400);
        return parsed.data;
      }),
      async (c) => {
        const query = c.req.valid('query');
        try {
          const envelope: ApiEnvelope<CampaignsListData> = await snapshotReader.getCampaigns(query);
          return c.json(envelope, 200);
        } catch (err) {
          if (err instanceof NoReleasePublishedError) return c.json(noRelease(err.message), 503);
          if (err instanceof ReleaseEvictedError) return c.json(releaseEvicted(err), 409);
          throw err;
        }
      },
    )
    .get(
      '/api/campaigns/:campaignKey',
      validator('query', (value, c) => {
        const parsed = CampaignDetailQueryOptionsSchema.safeParse(value);
        if (!parsed.success) return c.json(invalidQuery(parsed.error.issues), 400);
        return parsed.data;
      }),
      async (c) => {
        const campaignKey = c.req.param('campaignKey');
        const query = c.req.valid('query');
        try {
          const envelope: ApiEnvelope<CampaignDetail> | null = await snapshotReader.getCampaignDetail(
            campaignKey,
            query,
          );
          if (!envelope) {
            const body: CampaignNotFoundResponse = {
              error: 'campaign_not_found',
              campaignKey,
              message: `Campaign ${campaignKey} was not found in this snapshot.`,
            };
            return c.json(body, 404);
          }
          return c.json(envelope, 200);
        } catch (err) {
          if (err instanceof NoReleasePublishedError) return c.json(noRelease(err.message), 503);
          if (err instanceof ReleaseEvictedError) return c.json(releaseEvicted(err), 409);
          throw err;
        }
      },
    )
    .get(
      '/api/clusters',
      validator('query', (value, c) => {
        const parsed = ClustersQueryOptionsSchema.safeParse(value);
        if (!parsed.success) return c.json(invalidQuery(parsed.error.issues), 400);
        return parsed.data;
      }),
      async (c) => {
        const query = c.req.valid('query');
        try {
          const envelope: ApiEnvelope<ClustersListData> = await snapshotReader.getClusters(query);
          return c.json(envelope, 200);
        } catch (err) {
          if (err instanceof NoReleasePublishedError) return c.json(noRelease(err.message), 503);
          if (err instanceof ReleaseEvictedError) return c.json(releaseEvicted(err), 409);
          throw err;
        }
      },
    )
    .get(
      '/api/clusters/:clusterId',
      validator('query', (value, c) => {
        const parsed = ClusterDetailQueryOptionsSchema.safeParse(value);
        if (!parsed.success) return c.json(invalidQuery(parsed.error.issues), 400);
        return parsed.data;
      }),
      async (c) => {
        const clusterId = c.req.param('clusterId');
        const query = c.req.valid('query');
        try {
          const envelope: ApiEnvelope<Form4ClusterDetail> | null = await snapshotReader.getClusterDetail(
            clusterId,
            query,
          );
          if (!envelope) {
            const body: ClusterNotFoundResponse = {
              error: 'cluster_not_found',
              clusterId,
              message: `Cluster ${clusterId} was not found in this snapshot.`,
            };
            return c.json(body, 404);
          }
          return c.json(envelope, 200);
        } catch (err) {
          if (err instanceof NoReleasePublishedError) return c.json(noRelease(err.message), 503);
          if (err instanceof ReleaseEvictedError) return c.json(releaseEvicted(err), 409);
          throw err;
        }
      },
    )
    .get(
      '/api/overlap',
      validator('query', (value, c) => {
        const parsed = OverlapQueryOptionsSchema.safeParse(value);
        if (!parsed.success) return c.json(invalidQuery(parsed.error.issues), 400);
        return parsed.data;
      }),
      async (c) => {
        const query = c.req.valid('query');
        try {
          const envelope: ApiEnvelope<OverlapListData> = await snapshotReader.getOverlap(query);
          return c.json(envelope, 200);
        } catch (err) {
          if (err instanceof NoReleasePublishedError) return c.json(noRelease(err.message), 503);
          if (err instanceof ReleaseEvictedError) return c.json(releaseEvicted(err), 409);
          throw err;
        }
      },
    )
    .get(
      '/api/overlap/edges/:edgeId',
      validator('query', (value, c) => {
        const parsed = OverlapEdgeDetailQueryOptionsSchema.safeParse(value);
        if (!parsed.success) return c.json(invalidQuery(parsed.error.issues), 400);
        return parsed.data;
      }),
      async (c) => {
        const edgeId = c.req.param('edgeId');
        const query = c.req.valid('query');
        try {
          const envelope: ApiEnvelope<OverlapEdgeDetail> | null = await snapshotReader.getOverlapEdgeDetail(edgeId, query);
          if (!envelope) {
            const body: OverlapNotFoundResponse = {
              error: 'overlap_edge_not_found',
              edgeId,
              message: `Overlap edge ${edgeId} was not found in this snapshot.`,
            };
            return c.json(body, 404);
          }
          return c.json(envelope, 200);
        } catch (err) {
          if (err instanceof NoReleasePublishedError) return c.json(noRelease(err.message), 503);
          if (err instanceof ReleaseEvictedError) return c.json(releaseEvicted(err), 409);
          throw err;
        }
      },
    )
    .get(
      '/api/overlap/managers/:managerCik',
      validator('param', (value, c) => {
        const parsed = ManagerCikParamSchema.safeParse(value);
        if (!parsed.success) return c.json(invalidQuery(parsed.error.issues), 400);
        return parsed.data;
      }),
      validator('query', (value, c) => {
        const parsed = ManagerHoldingsQueryOptionsSchema.safeParse(value);
        if (!parsed.success) return c.json(invalidQuery(parsed.error.issues), 400);
        return parsed.data;
      }),
      async (c) => {
        const { managerCik } = c.req.valid('param');
        const query = c.req.valid('query');
        try {
          const envelope: ApiEnvelope<ManagerHoldingsDetail> | null = await snapshotReader.getManagerHoldings(
            managerCik,
            query,
          );
          if (!envelope) {
            const body: ManagerNotFoundResponse = {
              error: 'manager_not_found',
              managerCik,
              message: `13F manager ${managerCik} was not found in this snapshot.`,
            };
            return c.json(body, 404);
          }
          return c.json(envelope, 200);
        } catch (err) {
          if (err instanceof NoReleasePublishedError) return c.json(noRelease(err.message), 503);
          if (err instanceof ReleaseEvictedError) return c.json(releaseEvicted(err), 409);
          throw err;
        }
      },
    )
    .get(
      '/api/tickers/:issuerCik/pivot',
      validator('param', (value, c) => {
        const parsed = IssuerCikParamSchema.safeParse(value);
        if (!parsed.success) return c.json(invalidQuery(parsed.error.issues), 400);
        return parsed.data;
      }),
      validator('query', (value, c) => {
        const parsed = TickerPivotQueryOptionsSchema.safeParse(value);
        if (!parsed.success) return c.json(invalidQuery(parsed.error.issues), 400);
        return parsed.data;
      }),
      async (c) => {
        const { issuerCik } = c.req.valid('param');
        const query = c.req.valid('query');
        try {
          const envelope: ApiEnvelope<TickerPivotData> | null = await snapshotReader.getTickerPivot(issuerCik, query);
          if (!envelope) {
            const body: TickerNotFoundResponse = {
              error: 'ticker_not_found',
              issuerCik,
              message: `Issuer ${issuerCik} has no 13F, Form 4 or 13D evidence in this snapshot.`,
            };
            return c.json(body, 404);
          }
          return c.json(envelope, 200);
        } catch (err) {
          if (err instanceof NoReleasePublishedError) return c.json(noRelease(err.message), 503);
          if (err instanceof ReleaseEvictedError) return c.json(releaseEvicted(err), 409);
          throw err;
        }
      },
    );
  if (history) app.route('/', history);
  return app;
}

export type AppType = ReturnType<typeof createApp>;
