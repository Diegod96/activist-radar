/**
 * Static demo snapshot (`demo-snapshot.json`): every API response a static demo build needs,
 * precomputed from one real Postgres/PGlite release by `src/cli/export-demo.ts`. Browser-safe: no Node imports.
 */
import { z } from 'zod';
import {
  CampaignDetailSchema,
  CampaignExtractionSchema,
  CampaignsListDataSchema,
  ClusterWindowSchema,
  ClustersListDataSchema,
  Form4ClusterDetailSchema,
  ManagerHoldingsDetailSchema,
  OverlapEdgeDetailSchema,
  OverlapListDataSchema,
  OverviewDataSchema,
  TickerPivotDataSchema,
} from './contracts.ts';
import { GuestReleaseSchema } from './publication.ts';

const DemoTourTargetsSchema = z.object({
  overlap: z.object({ quarter: z.string(), edgeId: z.string(), label: z.string() }),
  campaign: z.object({ campaignKey: z.string(), label: z.string() }),
  cluster: z.object({ window: ClusterWindowSchema, clusterId: z.string(), label: z.string() }),
}).partial();
export type DemoTourTargets = z.infer<typeof DemoTourTargetsSchema>;

/** The shared schema also describes stored extractions, which name the model and its private cached input. */
const DemoCampaignDetailSchema = CampaignDetailSchema.extend({
  extraction: CampaignExtractionSchema.extend({ cacheKey: z.null(), aiProfile: z.null(), provider: z.null(), modelId: z.null() }),
});

/** Published as a static file, so it is strict: a private field cannot slip through. */
export const DemoSnapshotPayloadSchema = z.strictObject({
  /** Version 1 files could hold the release manifest and extraction metadata. They are refused, not converted. */
  formatVersion: z.literal(2),
  ...GuestReleaseSchema.shape,
  tour: DemoTourTargetsSchema,
  /** Unfiltered overview (summary always covers the whole release). */
  overview: OverviewDataSchema,
  /** Unfiltered campaigns list. */
  campaigns: CampaignsListDataSchema,
  campaignDetails: z.record(z.string(), DemoCampaignDetailSchema),
  /** Unfiltered list per window, for all three windows. */
  clustersByWindow: z.record(ClusterWindowSchema, ClustersListDataSchema),
  clusterDetails: z.record(z.string(), Form4ClusterDetailSchema),
  /** Keyed by `overlapVariantKey(quarter, commonStockOnly)`. */
  overlapByVariant: z.record(z.string(), OverlapListDataSchema),
  /** Keyed by `overlapEdgeKey(edgeId, commonStockOnly)`: (edge_id, common_stock_only) is the PK. */
  overlapEdgeDetails: z.record(z.string(), OverlapEdgeDetailSchema),
  /** Keyed by `managerHoldingsKey(managerCik, quarter, commonStockOnly)`. */
  managerHoldings: z.record(z.string(), ManagerHoldingsDetailSchema),
  /** Keyed by `tickerPivotKey(issuerCik, quarter)`; `quarter` undefined is the default-quarter view. */
  tickerPivots: z.record(z.string(), TickerPivotDataSchema),
  /** Newest first, as returned by the snapshot reader. */
  availableQuarters: z.array(z.string()),
});
export type DemoSnapshotPayload = z.infer<typeof DemoSnapshotPayloadSchema>;

const flag = (commonStockOnly: boolean | undefined) => (commonStockOnly ? '1' : '0');

export const overlapVariantKey = (quarter: string, commonStockOnly?: boolean) => `${quarter}|${flag(commonStockOnly)}`;
export const overlapEdgeKey = (edgeId: string, commonStockOnly?: boolean) => `${edgeId}|${flag(commonStockOnly)}`;
export const managerHoldingsKey = (managerCik: string, quarter: string, commonStockOnly?: boolean) =>
  `${managerCik}|${quarter}|${flag(commonStockOnly)}`;
export const tickerPivotKey = (issuerCik: string, quarter?: string) => `${issuerCik}|${quarter ?? 'default'}`;
