/**
 * Runtime-agnostic Hono app. Keep this file free of Node-only imports (`node:*`,
 * `@hono/node-server`, SnapshotManager): tsconfig.web.json includes it so the browser bundle
 * can `import type { AppType }` for the `hc<AppType>` RPC client.
 */
import { Hono } from 'hono';
import { validator } from 'hono/validator';
import {
  CampaignDetailQueryOptionsSchema,
  CampaignsQueryOptionsSchema,
  ClusterDetailQueryOptionsSchema,
  ClustersQueryOptionsSchema,
  NoReleasePublishedError,
  OverviewQueryOptionsSchema,
  ReleaseEvictedError,
  type ApiEnvelope,
  type CampaignDetail,
  type CampaignNotFoundResponse,
  type CampaignsListData,
  type ClusterNotFoundResponse,
  type ClustersListData,
  type Form4ClusterDetail,
  type NoReleaseResponse,
  type OverviewData,
  type ReleaseConflictResponse,
  type ReleaseManifest,
  type SnapshotReaderInterface,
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
    );
}

export type AppType = ReturnType<typeof createApp>;
