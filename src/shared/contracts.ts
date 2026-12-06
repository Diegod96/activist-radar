/**
 * Shared Phase 0 contracts between the data pipeline (SEC/DB/CLI), the Hono API and the
 * React UI. Runtime-agnostic: no Node or DOM imports, so both tsconfig projects can use it.
 */
import { z } from 'zod';

const Sha256Schema = z.string().regex(/^[0-9a-f]{64}$/, 'expected lowercase hex SHA-256');
const IsoDateTimeSchema = z.iso.datetime({ offset: true });

// ---------------------------------------------------------------------------
// Release manifest & current-release pointer (data/releases/)
// ---------------------------------------------------------------------------

export const ManifestInputKindSchema = z.enum(['raw', 'parsed_exhibit', 'extraction', 'config']);
export type ManifestInputKind = z.infer<typeof ManifestInputKindSchema>;

export const ManifestInputSchema = z.object({
  /** Path relative to the data directory, POSIX separators. */
  path: z.string().min(1),
  kind: ManifestInputKindSchema,
  sha256: Sha256Schema,
  bytes: z.number().int().nonnegative(),
});
export type ManifestInput = z.infer<typeof ManifestInputSchema>;

export const ReleaseManifestSchema = z.object({
  releaseId: z.string().min(1),
  builtAt: IsoDateTimeSchema,
  schemaVersion: z.string().min(1),
  /** Pinned model profile used to select extraction sidecars, or null when none is active. */
  activeAiProfile: z.string().min(1).nullable(),
  inputs: z.array(ManifestInputSchema),
  stats: z.object({
    watchlistCount: z.number().int().nonnegative(),
    withheldCount: z.number().int().nonnegative(),
    filingCount: z.number().int().nonnegative(),
  }),
});
export type ReleaseManifest = z.infer<typeof ReleaseManifestSchema>;

/** Contents of data/releases/current.json. */
export const CurrentReleasePointerSchema = z.object({
  releaseId: z.string().min(1),
  builtAt: IsoDateTimeSchema,
  previousReleaseId: z.string().min(1).nullable().optional(),
});
export type CurrentReleasePointer = z.infer<typeof CurrentReleasePointerSchema>;

// ---------------------------------------------------------------------------
// Overview API payloads
// ---------------------------------------------------------------------------

export const EvidenceStatusSchema = z.enum(['verified', 'withheld', 'pending_extraction']);
export type EvidenceStatus = z.infer<typeof EvidenceStatusSchema>;

export const PillarSchema = z.enum(['13d', 'form4', '13f']);
export type Pillar = z.infer<typeof PillarSchema>;

export const OverviewItemSchema = z.object({
  id: z.string().min(1),
  issuerCik: z.string().min(1),
  ticker: z.string().min(1).nullable(),
  issuerName: z.string().min(1),
  pillar: PillarSchema,
  headline: z.string(),
  filedAt: z.string().min(1),
  status: EvidenceStatusSchema,
  withheldReason: z.string().nullable(),
  edgarUrl: z.url().nullable(),
});
export type OverviewItem = z.infer<typeof OverviewItemSchema>;

export const OverviewDataSchema = z.object({
  summary: z.object({
    totalItems: z.number().int().nonnegative(),
    verifiedCount: z.number().int().nonnegative(),
    withheldCount: z.number().int().nonnegative(),
    pillars: z.object({
      d13: z.number().int().nonnegative(),
      form4: z.number().int().nonnegative(),
      f13: z.number().int().nonnegative(),
    }),
  }),
  items: z.array(OverviewItemSchema),
});
export type OverviewData = z.infer<typeof OverviewDataSchema>;

/** Every ranked endpoint returns its data tagged with the release it was read from. */
export const ApiEnvelopeSchema = <T extends z.ZodType>(data: T) =>
  z.object({
    releaseId: z.string().min(1),
    builtAt: IsoDateTimeSchema,
    data,
  });
export interface ApiEnvelope<T> {
  releaseId: string;
  builtAt: string;
  data: T;
}

/** HTTP 409 body: a `?releaseId=` drill-down asked for a release that was pruned. */
export const ReleaseConflictResponseSchema = z.object({
  error: z.literal('release_evicted'),
  requestedReleaseId: z.string().min(1),
  currentReleaseId: z.string().min(1).nullable(),
  message: z.string(),
});
export type ReleaseConflictResponse = z.infer<typeof ReleaseConflictResponseSchema>;

/** HTTP 503 body: no `pnpm build` has published a release yet. */
export const NoReleaseResponseSchema = z.object({
  error: z.literal('no_release_published'),
  message: z.string(),
});
export type NoReleaseResponse = z.infer<typeof NoReleaseResponseSchema>;

export const OverviewQueryOptionsSchema = z.object({
  releaseId: z.string().min(1).optional(),
  q: z.string().optional(),
  pillar: PillarSchema.optional(),
  status: EvidenceStatusSchema.optional(),
});
export type OverviewQueryOptions = z.infer<typeof OverviewQueryOptionsSchema>;

// ---------------------------------------------------------------------------
// Snapshot reader (implemented by the server's SnapshotManager, consumed by createApp)
// ---------------------------------------------------------------------------

export interface SnapshotHandleInfo {
  releaseId: string;
  builtAt: string;
  manifest: ReleaseManifest;
}

export interface SnapshotReaderInterface {
  /** The current release, or null when nothing has been published. */
  getCurrentInfo(): SnapshotHandleInfo | null;
  /**
   * Reads the overview from the current release, or from `options.releaseId` while retained.
   * @throws NoReleasePublishedError when no release exists.
   * @throws ReleaseEvictedError when `options.releaseId` is no longer retained.
   */
  getOverview(options?: OverviewQueryOptions): Promise<ApiEnvelope<OverviewData>>;
  close(): Promise<void>;
}

export class NoReleasePublishedError extends Error {
  override readonly name = 'NoReleasePublishedError';

  constructor(message = 'No release has been published yet. Run `pnpm build` first.') {
    super(message);
  }
}

export class ReleaseEvictedError extends Error {
  override readonly name = 'ReleaseEvictedError';
  readonly requestedReleaseId: string;
  readonly currentReleaseId: string | null;

  constructor(requestedReleaseId: string, currentReleaseId: string | null, message?: string) {
    super(message ?? `Release ${requestedReleaseId} is no longer available.`);
    this.requestedReleaseId = requestedReleaseId;
    this.currentReleaseId = currentReleaseId;
  }
}
