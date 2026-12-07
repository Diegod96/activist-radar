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
  type ReleaseManifest,
  type SnapshotReaderInterface,
  type TickerNotFoundResponse,
  type TickerPivotData,
} from '../shared/contracts.ts';

export interface InvalidQueryResponse {
  error: 'invalid_query';
  message: string;
  issues: { path: string; message: string }[];
}

export interface HealthResponse {
  ok: true;
  releaseId: string | null;
  builtAt: string | null;
}

export interface CurrentReleaseResponse {
  releaseId: string;
  builtAt: string;
  manifest: ReleaseManifest;
}

const NO_RELEASE_MESSAGE = 'No filing snapshot has been published yet. Run `pnpm build` to publish one.';

function noRelease(message = NO_RELEASE_MESSAGE): NoReleaseResponse {
  return { error: 'no_release_published', message };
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

export function createApp(snapshotReader: SnapshotReaderInterface) {
  return new Hono()
    .onError((err, c) => {
      console.error('[api] unhandled error', err);
      return c.json({ error: 'internal_error', message: 'Unexpected server error.' }, 500);
    })
    .get('/api/health', (c) => {
      const info = snapshotReader.getCurrentInfo();
      const body: HealthResponse = { ok: true, releaseId: info?.releaseId ?? null, builtAt: info?.builtAt ?? null };
      return c.json(body, 200);
    })
    .get('/api/releases/current', (c) => {
      const info = snapshotReader.getCurrentInfo();
      if (!info) return c.json(noRelease(), 503);
      const body: CurrentReleaseResponse = { releaseId: info.releaseId, builtAt: info.builtAt, manifest: info.manifest };
      return c.json(body, 200);
    })
    .get(
      '/api/overview',
      validator('query', (value, c) => {
        const parsed = OverviewQueryOptionsSchema.safeParse(value);
        if (!parsed.success) {
          const body: InvalidQueryResponse = {
            error: 'invalid_query',
            message: 'One or more query parameters are invalid.',
            issues: parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
          };
          return c.json(body, 400);
        }
        return parsed.data;
      }),
      async (c) => {
        const query = c.req.valid('query');
        try {
          const envelope: ApiEnvelope<OverviewData> = await snapshotReader.getOverview(query);
          return c.json(envelope, 200);
        } catch (err) {
          if (err instanceof NoReleasePublishedError) return c.json(noRelease(err.message), 503);
          if (err instanceof ReleaseEvictedError) {
            const body: ReleaseConflictResponse = {
              error: 'release_evicted',
              requestedReleaseId: err.requestedReleaseId,
              currentReleaseId: err.currentReleaseId,
              message: err.message,
            };
            return c.json(body, 409);
          }
          throw err;
        }
      },
    )
    .get(
      '/api/campaigns',
      validator('query', (value, c) => {
        const parsed = CampaignsQueryOptionsSchema.safeParse(value);
        if (!parsed.success) {
          const body: InvalidQueryResponse = {
            error: 'invalid_query',
            message: 'One or more query parameters are invalid.',
            issues: parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
          };
          return c.json(body, 400);
        }
        return parsed.data;
      }),
      async (c) => {
        const query = c.req.valid('query');
        try {
          const envelope: ApiEnvelope<CampaignsListData> = await snapshotReader.getCampaigns(query);
          return c.json(envelope, 200);
        } catch (err) {
          if (err instanceof NoReleasePublishedError) return c.json(noRelease(err.message), 503);
          if (err instanceof ReleaseEvictedError) {
            const body: ReleaseConflictResponse = {
              error: 'release_evicted',
              requestedReleaseId: err.requestedReleaseId,
              currentReleaseId: err.currentReleaseId,
              message: err.message,
            };
            return c.json(body, 409);
          }
          throw err;
        }
      },
    )
    .get(
      '/api/campaigns/:campaignKey',
      validator('query', (value, c) => {
        const parsed = CampaignDetailQueryOptionsSchema.safeParse(value);
        if (!parsed.success) {
          const body: InvalidQueryResponse = {
            error: 'invalid_query',
            message: 'One or more query parameters are invalid.',
            issues: parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
          };
          return c.json(body, 400);
        }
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
          if (err instanceof ReleaseEvictedError) {
            const body: ReleaseConflictResponse = {
              error: 'release_evicted',
              requestedReleaseId: err.requestedReleaseId,
              currentReleaseId: err.currentReleaseId,
              message: err.message,
            };
            return c.json(body, 409);
          }
          throw err;
        }
      },
    )
    .get(
      '/api/clusters',
      validator('query', (value, c) => {
        const parsed = ClustersQueryOptionsSchema.safeParse(value);
        if (!parsed.success) {
          const body: InvalidQueryResponse = {
            error: 'invalid_query',
            message: 'One or more query parameters are invalid.',
            issues: parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
          };
          return c.json(body, 400);
        }
        return parsed.data;
      }),
      async (c) => {
        const query = c.req.valid('query');
        try {
          const envelope: ApiEnvelope<ClustersListData> = await snapshotReader.getClusters(query);
          return c.json(envelope, 200);
        } catch (err) {
          if (err instanceof NoReleasePublishedError) return c.json(noRelease(err.message), 503);
          if (err instanceof ReleaseEvictedError) {
            const body: ReleaseConflictResponse = {
              error: 'release_evicted',
              requestedReleaseId: err.requestedReleaseId,
              currentReleaseId: err.currentReleaseId,
              message: err.message,
            };
            return c.json(body, 409);
          }
          throw err;
        }
      },
    )
    .get(
      '/api/clusters/:clusterId',
      validator('query', (value, c) => {
        const parsed = ClusterDetailQueryOptionsSchema.safeParse(value);
        if (!parsed.success) {
          const body: InvalidQueryResponse = {
            error: 'invalid_query',
            message: 'One or more query parameters are invalid.',
            issues: parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
          };
          return c.json(body, 400);
        }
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
          if (err instanceof ReleaseEvictedError) {
            const body: ReleaseConflictResponse = {
              error: 'release_evicted',
              requestedReleaseId: err.requestedReleaseId,
              currentReleaseId: err.currentReleaseId,
              message: err.message,
            };
            return c.json(body, 409);
          }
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
          if (err instanceof ReleaseEvictedError) {
            const body: ReleaseConflictResponse = {
              error: 'release_evicted',
              requestedReleaseId: err.requestedReleaseId,
              currentReleaseId: err.currentReleaseId,
              message: err.message,
            };
            return c.json(body, 409);
          }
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
          if (err instanceof ReleaseEvictedError) {
            const body: ReleaseConflictResponse = {
              error: 'release_evicted',
              requestedReleaseId: err.requestedReleaseId,
              currentReleaseId: err.currentReleaseId,
              message: err.message,
            };
            return c.json(body, 409);
          }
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
          if (err instanceof ReleaseEvictedError) {
            const body: ReleaseConflictResponse = {
              error: 'release_evicted',
              requestedReleaseId: err.requestedReleaseId,
              currentReleaseId: err.currentReleaseId,
              message: err.message,
            };
            return c.json(body, 409);
          }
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
          if (err instanceof ReleaseEvictedError) {
            const body: ReleaseConflictResponse = {
              error: 'release_evicted',
              requestedReleaseId: err.requestedReleaseId,
              currentReleaseId: err.currentReleaseId,
              message: err.message,
            };
            return c.json(body, 409);
          }
          throw err;
        }
      },
    );
}

export type AppType = ReturnType<typeof createApp>;
