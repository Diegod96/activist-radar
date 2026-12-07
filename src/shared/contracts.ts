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
// Phase 1: seed activist cohort (config/seed-activists.json, reused by Phase 4)
// ---------------------------------------------------------------------------

const CikSchema = z
  .string()
  .regex(/^\d{10}$/, 'expected a zero-padded 10-digit CIK')
  .refine((cik) => cik !== '0000000000', 'CIK must not be all zeros');
const IsoDateSchema = z.iso.date();
const NonNegativeIntSchema = z.number().int().nonnegative();

export const SeedActivistSchema = z.object({
  cik: CikSchema,
  name: z.string().min(1),
  aliases: z.array(z.string().min(1)).optional(),
});
export type SeedActivist = z.infer<typeof SeedActivistSchema>;

export const SeedActivistsConfigSchema = z
  .object({
    schemaVersion: z.literal('1'),
    updatedAt: IsoDateSchema,
    activists: z.array(SeedActivistSchema).min(1),
  })
  .superRefine((config, ctx) => {
    const seen = new Set<string>();
    config.activists.forEach((activist, index) => {
      if (seen.has(activist.cik)) {
        ctx.addIssue({ code: 'custom', message: `duplicate CIK ${activist.cik}`, path: ['activists', index, 'cik'] });
      }
      seen.add(activist.cik);
    });
  });
export type SeedActivistsConfig = z.infer<typeof SeedActivistsConfigSchema>;

// ---------------------------------------------------------------------------
// Phase 1: Schedule 13D filings, exhibits and amendment-aware campaigns
// ---------------------------------------------------------------------------

export const Schedule13dFormTypeSchema = z.enum(['SCHEDULE 13D', 'SCHEDULE 13D/A']);
export type Schedule13dFormType = z.infer<typeof Schedule13dFormTypeSchema>;

export const ReportingPersonSchema = z.object({
  name: z.string().min(1),
  cik: CikSchema.nullable(),
  aggregateAmountBeneficiallyOwned: z.number().nonnegative().nullable(),
  percentOfClass: z.number().min(0).max(100).nullable(),
  soleVotingPower: z.number().nonnegative().nullable(),
  sharedVotingPower: z.number().nonnegative().nullable(),
  soleDispositivePower: z.number().nonnegative().nullable(),
  sharedDispositivePower: z.number().nonnegative().nullable(),
  typeOfReportingPerson: z.array(z.string().min(1)),
});
export type ReportingPerson = z.infer<typeof ReportingPersonSchema>;

export const ExhibitParseQualitySchema = z.enum([
  'local_clean',
  'cloud_clean',
  'local_complex_layout_fallback',
  'unresolved_scanned_page',
  'unresolved_image_only_exhibit',
  'withheld_exhibit_too_large',
  'withheld_exhibit_too_many_pages',
  'withheld_exhibit_parse_failed',
  'rejected_cloud_4xx',
]);
export type ExhibitParseQuality = z.infer<typeof ExhibitParseQualitySchema>;

export const ExhibitParseStateSchema = z.enum(['clean', 'degraded_cloud_failed', 'rejected_4xx', 'withheld']);
export type ExhibitParseState = z.infer<typeof ExhibitParseStateSchema>;

export const ExhibitPageResultSchema = z.object({
  pageNum: NonNegativeIntSchema,
  needsOcr: z.boolean(),
  isComplexLayout: z.boolean(),
  parseQuality: ExhibitParseQualitySchema,
  blockCount: NonNegativeIntSchema,
});
export type ExhibitPageResult = z.infer<typeof ExhibitPageResultSchema>;

export const ExhibitBlockSchema = z.object({
  id: z.string().min(1),
  filingAccession: z.string().min(1),
  exhibitSeq: z.string().min(1),
  pageNum: NonNegativeIntSchema,
  blockIndex: NonNegativeIntSchema,
  text: z.string(),
  sha256: Sha256Schema,
  parseQuality: ExhibitParseQualitySchema,
});
export type ExhibitBlock = z.infer<typeof ExhibitBlockSchema>;

/** Sidecar JSON for one parsed exhibit (data/cache/, keyed by pdfSha256 + parserConfigDigest). */
export const ParsedExhibitArtifactSchema = z.object({
  schemaVersion: z.string().min(1),
  pdfSha256: Sha256Schema,
  parserConfigDigest: z.string().min(1),
  parseState: ExhibitParseStateSchema,
  totalPages: NonNegativeIntSchema.nullable(),
  parseQuality: ExhibitParseQualitySchema,
  errorMessage: z.string().nullable(),
  pages: z.array(ExhibitPageResultSchema),
  blocks: z.array(ExhibitBlockSchema),
  createdAt: IsoDateTimeSchema,
});
export type ParsedExhibitArtifact = z.infer<typeof ParsedExhibitArtifactSchema>;

export const FilingExhibitSchema = z.object({
  accession: z.string().min(1),
  sequence: z.string().min(1),
  docType: z.string().min(1),
  filename: z.string().min(1),
  description: z.string().nullable(),
  edgarUrl: z.url(),
  kind: z.enum(['pdf', 'html', 'other']),
  parseQuality: ExhibitParseQualitySchema,
  parseState: ExhibitParseStateSchema,
  totalPages: NonNegativeIntSchema.nullable(),
  unresolvedScannedPages: z.array(NonNegativeIntSchema),
  complexFallbackPages: z.array(NonNegativeIntSchema),
  blockCount: NonNegativeIntSchema,
  errorMessage: z.string().nullable(),
});
export type FilingExhibit = z.infer<typeof FilingExhibitSchema>;

export const AmendmentClassificationBranchSchema = z.enum([
  'initial',
  'full_restatement',
  'partial_restatement',
  'additive_supplement',
  'indeterminate',
]);
export type AmendmentClassificationBranch = z.infer<typeof AmendmentClassificationBranchSchema>;

export const CampaignUncertaintyStateSchema = z.enum(['certain', 'uncertain_amendment_target']);
export type CampaignUncertaintyState = z.infer<typeof CampaignUncertaintyStateSchema>;

export const ExtractionScopeSchema = z.enum(['full_current_state', 'incremental_amendment_only']);
export type ExtractionScope = z.infer<typeof ExtractionScopeSchema>;

export const ParagraphEvidenceStateSchema = z.enum([
  'active',
  'verified_incremental',
  'uncertain_current_state',
  'superseded',
]);
export type ParagraphEvidenceState = z.infer<typeof ParagraphEvidenceStateSchema>;

export const ParagraphSourceKindSchema = z.enum(['item4', 'exhibit_html', 'exhibit_pdf']);
export type ParagraphSourceKind = z.infer<typeof ParagraphSourceKindSchema>;

export const CampaignParagraphSchema = z.object({
  id: z.string().min(1),
  campaignKey: z.string().min(1),
  filingAccession: z.string().min(1),
  exhibitSeq: z.string().min(1),
  pageNum: NonNegativeIntSchema,
  blockIndex: NonNegativeIntSchema,
  sourceKind: ParagraphSourceKindSchema,
  text: z.string(),
  textSha256: Sha256Schema,
  state: ParagraphEvidenceStateSchema,
  supersededByAccession: z.string().min(1).nullable(),
  parseQuality: ExhibitParseQualitySchema,
  edgarUrl: z.url().nullable(),
});
export type CampaignParagraph = z.infer<typeof CampaignParagraphSchema>;

export const AmendmentTransitionSchema = z.object({
  accession: z.string().min(1),
  formType: Schedule13dFormTypeSchema,
  amendmentNo: NonNegativeIntSchema,
  filingDate: IsoDateSchema,
  edgarAcceptanceTime: IsoDateTimeSchema,
  classificationBranch: AmendmentClassificationBranchSchema,
  classificationReason: z.string(),
  resolvedTargetParagraphId: z.string().min(1).nullable(),
  uncertaintyStateBefore: CampaignUncertaintyStateSchema,
  uncertaintyStateAfter: CampaignUncertaintyStateSchema,
  extractionScopeAfter: ExtractionScopeSchema,
  addedParagraphIds: z.array(z.string().min(1)),
  supersededParagraphIds: z.array(z.string().min(1)),
});
export type AmendmentTransition = z.infer<typeof AmendmentTransitionSchema>;

export const CampaignFilingSchema = z.object({
  accession: z.string().min(1),
  formType: Schedule13dFormTypeSchema,
  amendmentNo: NonNegativeIntSchema,
  filingDate: IsoDateSchema,
  edgarAcceptanceTime: IsoDateTimeSchema,
  previouslyFiledFlag: z.boolean(),
  item4Text: z.string(),
  classificationBranch: AmendmentClassificationBranchSchema,
  classificationReason: z.string(),
  resolvedTargetParagraphId: z.string().min(1).nullable(),
  uncertaintyStateAfter: CampaignUncertaintyStateSchema,
  extractionScopeAfter: ExtractionScopeSchema,
  reportingPersons: z.array(ReportingPersonSchema),
  exhibits: z.array(FilingExhibitSchema),
  edgarUrl: z.url(),
});
export type CampaignFiling = z.infer<typeof CampaignFilingSchema>;

// ---------------------------------------------------------------------------
// Phase 2: Schedule 13D thesis extraction (LLM output contract + persisted extraction state)
// ---------------------------------------------------------------------------

/** `<campaign>:item4:<n>` or `<accession>-<exhibitSeq>-p<page>-b<block>` paragraph citation IDs. */
export const PARAGRAPH_ID_REGEX = /^(?:[A-Za-z0-9-]+:item4:\d+|[A-Za-z0-9-]+-[A-Za-z0-9.]+-p\d+-b\d+)$/;

export const CatalystTypeSchema = z.enum([
  'board_representation',
  'strategic_alternatives',
  'capital_allocation',
  'operational_improvement',
  'governance_change',
  'management_change',
  'm_and_a_opposition',
  'passive_monitoring',
  'other_stated_plan',
]);
export type CatalystType = z.infer<typeof CatalystTypeSchema>;

export const ActionStanceSchema = z.enum(['demanding', 'proposing', 'exploring', 'supporting', 'opposing', 'monitoring']);
export type ActionStance = z.infer<typeof ActionStanceSchema>;

/** One LLM-extracted catalyst. Text and citations only: no numeric or calculated fields. */
export const ThesisCatalystStrictSchema = z
  .object({
    catalystType: CatalystTypeSchema,
    actionStance: ActionStanceSchema,
    summary: z.string().trim().min(1).max(600),
    paragraphIds: z
      .array(z.string().regex(PARAGRAPH_ID_REGEX, 'expected a valid paragraph citation ID'))
      .min(1)
      .max(5),
  })
  .strict();
export type ThesisCatalyst = z.infer<typeof ThesisCatalystStrictSchema>;

/** Structured-output schema the extraction model must satisfy. */
export const Thesis13DStrictSchema = z
  .object({
    catalysts: z.array(ThesisCatalystStrictSchema).max(20),
  })
  .strict();
export type Thesis13D = z.infer<typeof Thesis13DStrictSchema>;

export const CampaignExtractionStatusSchema = z.enum([
  'pending_extraction',
  'citations_valid',
  'withheld_extraction_failed',
  'withheld_input_too_large',
  'skipped_empty_scope',
]);
export type CampaignExtractionStatus = z.infer<typeof CampaignExtractionStatusSchema>;

export const CampaignExtractionSchema = z.object({
  status: CampaignExtractionStatusSchema,
  cacheKey: Sha256Schema.nullable(),
  aiProfile: z.string().min(1).nullable(),
  provider: z.string().min(1).nullable(),
  modelId: z.string().min(1).nullable(),
  extractedAt: IsoDateTimeSchema.nullable(),
  catalysts: z.array(ThesisCatalystStrictSchema),
  withheldReason: z.string().nullable(),
});
export type CampaignExtraction = z.infer<typeof CampaignExtractionSchema>;

export const PENDING_CAMPAIGN_EXTRACTION = {
  status: 'pending_extraction',
  cacheKey: null,
  aiProfile: null,
  provider: null,
  modelId: null,
  extractedAt: null,
  catalysts: [],
  withheldReason: null,
} as const;

/** Disk sidecar for one extraction run: data/cache/extractions/<cacheKey>.json. */
export const CampaignExtractionSidecarSchema = z.object({
  schemaVersion: z.string().min(1),
  promptVersion: z.string().min(1),
  verifierVersion: z.string().min(1),
  reconstructionVersion: z.string().min(1),
  parserConfigDigest: z.string().min(1),
  cacheKey: Sha256Schema,
  campaignKey: z.string().min(1),
  aiProfile: z.string().min(1),
  provider: z.string().min(1),
  configuredPinnedModelId: z.string().min(1),
  structuredOutputMethod: z.string().min(1),
  generationParams: z.record(z.string(), z.unknown()),
  extractionScope: ExtractionScopeSchema,
  status: z.enum(['citations_valid', 'withheld_extraction_failed', 'withheld_input_too_large']),
  catalysts: z.array(ThesisCatalystStrictSchema),
  verifierErrors: z.array(z.string()),
  refusalReason: z.string().nullable(),
  attemptCount: NonNegativeIntSchema,
  extractedAt: IsoDateTimeSchema,
});
export type CampaignExtractionSidecar = z.infer<typeof CampaignExtractionSidecarSchema>;

export const CampaignSummarySchema = z.object({
  campaignKey: z.string().min(1),
  issuerCik: CikSchema,
  ticker: z.string().min(1).nullable(),
  issuerName: z.string().min(1),
  leadReportingGroupKey: z.string().min(1),
  leadActivistName: z.string().min(1),
  latestFormType: Schedule13dFormTypeSchema,
  latestAmendmentNo: NonNegativeIntSchema,
  latestFilingDate: IsoDateSchema,
  latestAcceptanceTime: IsoDateTimeSchema,
  filingCount: NonNegativeIntSchema,
  exhibitCount: NonNegativeIntSchema,
  has13gSwitch: z.boolean(),
  preXmlLegacyBase: z.boolean(),
  uncertaintyState: CampaignUncertaintyStateSchema,
  extractionScope: ExtractionScopeSchema,
  exhibitWarnings: z.array(ExhibitParseQualitySchema),
  latestEdgarUrl: z.url(),
  extractionStatus: CampaignExtractionStatusSchema.default('pending_extraction'),
  catalystCount: NonNegativeIntSchema.default(0),
});
export type CampaignSummary = z.infer<typeof CampaignSummarySchema>;

export const CampaignsListDataSchema = z.object({
  summary: z.object({
    totalCampaigns: NonNegativeIntSchema,
    certainCount: NonNegativeIntSchema,
    uncertainCount: NonNegativeIntSchema,
    preXmlLegacyCount: NonNegativeIntSchema,
    withExhibitWarningsCount: NonNegativeIntSchema,
    switchFrom13gCount: NonNegativeIntSchema,
  }),
  campaigns: z.array(CampaignSummarySchema),
});
export type CampaignsListData = z.infer<typeof CampaignsListDataSchema>;

export const CampaignDetailSchema = z.object({
  campaign: CampaignSummarySchema,
  resolvedExhibitsDigest: z.string().min(1),
  filings: z.array(CampaignFilingSchema),
  currentActiveEvidence: z.array(CampaignParagraphSchema),
  historyParagraphs: z.array(CampaignParagraphSchema),
  transitions: z.array(AmendmentTransitionSchema),
  extraction: CampaignExtractionSchema.default(() => ({ ...PENDING_CAMPAIGN_EXTRACTION, catalysts: [] })),
});
export type CampaignDetail = z.infer<typeof CampaignDetailSchema>;

export const CampaignsQueryOptionsSchema = z.object({
  releaseId: z.string().min(1).optional(),
  q: z.string().optional(),
  uncertaintyState: CampaignUncertaintyStateSchema.optional(),
  hasExhibitWarning: z.enum(['true', 'false']).optional(),
  extractionStatus: CampaignExtractionStatusSchema.optional(),
});
export type CampaignsQueryOptions = z.infer<typeof CampaignsQueryOptionsSchema>;

export const CampaignDetailQueryOptionsSchema = z.object({
  releaseId: z.string().min(1).optional(),
});
export type CampaignDetailQueryOptions = z.infer<typeof CampaignDetailQueryOptionsSchema>;

/** HTTP 404 body: the campaign key is not present in the selected release. */
export const CampaignNotFoundResponseSchema = z.object({
  error: z.literal('campaign_not_found'),
  campaignKey: z.string().min(1),
  message: z.string(),
});
export type CampaignNotFoundResponse = z.infer<typeof CampaignNotFoundResponseSchema>;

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
  /** Lists 13D campaigns; same release selection and errors as `getOverview`. */
  getCampaigns(options?: CampaignsQueryOptions): Promise<ApiEnvelope<CampaignsListData>>;
  /**
   * One campaign's filings, evidence and amendment transitions, or null when `campaignKey`
   * is not in the selected release. Same release selection and errors as `getOverview`.
   */
  getCampaignDetail(
    campaignKey: string,
    options?: CampaignDetailQueryOptions,
  ): Promise<ApiEnvelope<CampaignDetail> | null>;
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
