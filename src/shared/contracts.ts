/**
 * Shared Phase 0 contracts between the data pipeline (SEC/DB/CLI), the Hono API and the
 * React UI. Runtime-agnostic: no Node or DOM imports, so both tsconfig projects can use it.
 */
import { z } from 'zod';
import type { GuestRelease } from './publication.ts';

const Sha256Schema = z.string().regex(/^[0-9a-f]{64}$/, 'expected lowercase hex SHA-256');
const IsoDateTimeSchema = z.iso.datetime({ offset: true });

// ---------------------------------------------------------------------------
// Release manifest & current-release pointer (data/releases/)
// ---------------------------------------------------------------------------

const ManifestInputKindSchema = z.enum(['raw', 'parsed_exhibit', 'extraction', 'config']);
export type ManifestInputKind = z.infer<typeof ManifestInputKindSchema>;

const ManifestInputSchema = z.object({
  /** Path relative to the data directory, POSIX separators. */
  path: z.string().min(1),
  kind: ManifestInputKindSchema,
  sha256: Sha256Schema,
  bytes: z.number().int().nonnegative(),
});
export type ManifestInput = z.infer<typeof ManifestInputSchema>;

export const SnapshotSourceModeSchema = z.enum(['sample_fixtures', 'edgar_release', 'unknown']);
export type SnapshotSourceMode = z.infer<typeof SnapshotSourceModeSchema>;

const FilingDateRangeSchema = z.object({ earliest: z.iso.date(), latest: z.iso.date() }).refine(
  ({ earliest, latest }) => earliest <= latest,
  { message: 'Latest filing date must be on or after the earliest filing date' },
);
export const FilingCoverageSchema = z.object({
  schedule13d: FilingDateRangeSchema.nullable(),
  form4: FilingDateRangeSchema.nullable(),
  form13f: FilingDateRangeSchema.nullable(),
});
export type FilingCoverage = z.infer<typeof FilingCoverageSchema>;

export const ReleaseManifestSchema = z.object({
  releaseId: z.string().min(1),
  builtAt: IsoDateTimeSchema,
  schemaVersion: z.string().min(1),
  /** Missing on older manifests whose origin and filing dates were not recorded. */
  sourceMode: SnapshotSourceModeSchema.optional(),
  filingCoverage: FilingCoverageSchema.optional(),
  /** Pinned model profile used to select extraction sidecars, or null when none is active. */
  activeAiProfile: z.string().min(1).nullable(),
  inputs: z.array(ManifestInputSchema),
  /** Older releases counted every distinct stored CIK, including 13F manager placeholders. */
  watchlistCountMode: z.literal('issuers').optional(),
  stats: z.object({
    watchlistCount: z.number().int().nonnegative(),
    withheldCount: z.number().int().nonnegative(),
    /** Legacy name for the number of overview results across all pillars. */
    filingCount: z.number().int().nonnegative(),
  }),
});
export type ReleaseManifest = z.infer<typeof ReleaseManifestSchema>;

export interface SnapshotMetadata {
  sourceMode: SnapshotSourceMode;
  filingCoverage: FilingCoverage | null;
}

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

const PillarSchema = z.enum(['13d', 'form4', '13f']);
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

/** Legacy 13F rows store a manager CIK in the required identity field when there is no issuer. */
export function overviewIssuerCik(item: OverviewItem): string | null {
  if (item.pillar !== '13f') return item.issuerCik;
  if (item.id.startsWith('13f:manager:')) return null;
  if (item.id.startsWith('13f:edge:') && item.id.split(':').includes(item.issuerCik)) return null;
  return item.issuerCik;
}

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

/** HTTP 409 body: `?releaseId=` asked for a release that guests may not read. It names only the one they may. */
export const ReleaseConflictResponseSchema = z.object({
  error: z.literal('release_evicted'),
  currentReleaseId: z.string().min(1).nullable(),
  message: z.string(),
});
export type ReleaseConflictResponse = z.infer<typeof ReleaseConflictResponseSchema>;

/** HTTP 503 body: no `pnpm build` has published a release yet. */
const NoReleaseResponseSchema = z.object({
  error: z.literal('no_release_published'),
  message: z.string(),
});
export type NoReleaseResponse = z.infer<typeof NoReleaseResponseSchema>;

export const OverviewQueryOptionsSchema = z.object({
  releaseId: z.string().min(1).optional(),
  q: z.string().optional(),
  pillar: PillarSchema.optional(),
  status: EvidenceStatusSchema.optional(),
  /** Returns only the newest N matches. The summary always covers the whole release. */
  limit: z.string().regex(/^[1-9]\d{0,8}$/).transform(Number).optional(),
});
export type OverviewQueryOptions = z.infer<typeof OverviewQueryOptionsSchema>;

// ---------------------------------------------------------------------------
// Phase 1: seed activist cohort (config/seed-activists.json, reused by Phase 4)
// ---------------------------------------------------------------------------

export const CikSchema = z
  .string()
  .regex(/^\d{10}$/, 'expected a zero-padded 10-digit CIK')
  .refine((cik) => cik !== '0000000000', 'CIK must not be all zeros');
const IsoDateSchema = z.iso.date();
const NonNegativeIntSchema = z.number().int().nonnegative();

const SeedActivistSchema = z.object({
  cik: CikSchema,
  name: z.string().min(1),
  aliases: z.array(z.string().min(1)).optional(),
  /** CIK of a parent filer, when this entry is a subsidiary/affiliate manager. */
  parentCik: CikSchema.optional(),
  /** Manager family label; at most one entry per family so 13F overlap never pairs a firm with itself. */
  affiliateGroup: z.string().min(1).optional(),
});

function normalizeAffiliateGroup(group: string): string {
  return group.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

export const SeedActivistsConfigSchema = z
  .object({
    schemaVersion: z.literal('1'),
    updatedAt: IsoDateSchema,
    activists: z.array(SeedActivistSchema).min(1),
  })
  .superRefine((config, ctx) => {
    const seen = new Set<string>();
    const ciks = new Set(config.activists.map((a) => a.cik));
    const parentOwners = new Map<string, string>();
    const groupOwners = new Map<string, string>();
    config.activists.forEach((activist, index) => {
      if (seen.has(activist.cik)) {
        ctx.addIssue({ code: 'custom', message: `duplicate CIK ${activist.cik}`, path: ['activists', index, 'cik'] });
      }
      seen.add(activist.cik);

      const { parentCik, affiliateGroup } = activist;
      if (parentCik !== undefined) {
        const path = ['activists', index, 'parentCik'];
        if (parentCik === activist.cik) {
          ctx.addIssue({ code: 'custom', message: `parentCik ${parentCik} equals its own CIK`, path });
        } else if (ciks.has(parentCik)) {
          ctx.addIssue({
            code: 'custom',
            message: `parent/subsidiary overlap: ${activist.cik} has parentCik ${parentCik}, which is also a seed entry`,
            path,
          });
        }
        const sibling = parentOwners.get(parentCik);
        if (sibling !== undefined) {
          ctx.addIssue({
            code: 'custom',
            message: `parent/subsidiary overlap: ${activist.cik} and ${sibling} share parentCik ${parentCik}`,
            path,
          });
        } else {
          parentOwners.set(parentCik, activist.cik);
        }
      }
      if (affiliateGroup !== undefined) {
        const key = normalizeAffiliateGroup(affiliateGroup);
        const owner = groupOwners.get(key);
        if (owner !== undefined) {
          ctx.addIssue({
            code: 'custom',
            message: `duplicate affiliateGroup "${affiliateGroup}" (${activist.cik} and ${owner})`,
            path: ['activists', index, 'affiliateGroup'],
          });
        } else {
          groupOwners.set(key, activist.cik);
        }
      }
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

const ExhibitParseStateSchema = z.enum(['clean', 'degraded_cloud_failed', 'rejected_4xx', 'withheld']);
export type ExhibitParseState = z.infer<typeof ExhibitParseStateSchema>;

const ExhibitPageResultSchema = z.object({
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

const AmendmentClassificationBranchSchema = z.enum([
  'initial',
  'full_restatement',
  'partial_restatement',
  'additive_supplement',
  'indeterminate',
]);
export type AmendmentClassificationBranch = z.infer<typeof AmendmentClassificationBranchSchema>;

const CampaignUncertaintyStateSchema = z.enum(['certain', 'uncertain_amendment_target']);
export type CampaignUncertaintyState = z.infer<typeof CampaignUncertaintyStateSchema>;

export const ExtractionScopeSchema = z.enum(['full_current_state', 'incremental_amendment_only']);
export type ExtractionScope = z.infer<typeof ExtractionScopeSchema>;

const ParagraphEvidenceStateSchema = z.enum([
  'active',
  'verified_incremental',
  'uncertain_current_state',
  'superseded',
]);
export type ParagraphEvidenceState = z.infer<typeof ParagraphEvidenceStateSchema>;

const ParagraphSourceKindSchema = z.enum(['item4', 'exhibit_html', 'exhibit_pdf']);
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

const CampaignFilingSchema = z.object({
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
const ThesisCatalystStrictSchema = z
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
  issuer: CikSchema.optional(),
});
export type CampaignsQueryOptions = z.infer<typeof CampaignsQueryOptionsSchema>;

export const CampaignDetailQueryOptionsSchema = z.object({
  releaseId: z.string().min(1).optional(),
});
export type CampaignDetailQueryOptions = z.infer<typeof CampaignDetailQueryOptionsSchema>;

/** HTTP 404 body: the campaign key is not present in the selected release. */
const CampaignNotFoundResponseSchema = z.object({
  error: z.literal('campaign_not_found'),
  campaignKey: z.string().min(1),
  message: z.string(),
});
export type CampaignNotFoundResponse = z.infer<typeof CampaignNotFoundResponseSchema>;

// ---------------------------------------------------------------------------
// Phase 3: Form 4 reported officer purchases (no plan indicated) and clusters
// ---------------------------------------------------------------------------

export const ClusterWindowSchema = z.enum(['7d', '14d', '30d']);
export type ClusterWindow = z.infer<typeof ClusterWindowSchema>;

const Form4FormTypeSchema = z.enum(['4', '4/A']);
export type Form4FormType = z.infer<typeof Form4FormTypeSchema>;

const Form4SourceKindSchema = z.enum(['bulk_tsv', 'daily_xml']);

const Form4TimestampPrecisionSchema = z.enum(['filing_date', 'acceptance_datetime']);

const Form4PlanStatusSchema = z.enum(['no_plan_indicated', 'plan_indicated_or_mixed', 'pre_mandate_unknown']);
export type Form4PlanStatus = z.infer<typeof Form4PlanStatusSchema>;

const Form4ReconciliationActionSchema = z.enum(['initial', 'add', 'correct', 'withheld_ambiguous_amendment']);
export type Form4ReconciliationAction = z.infer<typeof Form4ReconciliationActionSchema>;

const Form4TradeStatusSchema = z.enum([
  'attributed',
  'unattributed_joint_filing',
  'withheld_ambiguous_amendment',
  'excluded_non_officer',
  'excluded_plan_indicated',
  'excluded_pre_mandate',
  'superseded',
]);
export type Form4TradeStatus = z.infer<typeof Form4TradeStatusSchema>;

const Form4WithheldReasonSchema = z.enum(['unattributed_joint_filing', 'withheld_ambiguous_amendment']);
export type Form4WithheldReason = z.infer<typeof Form4WithheldReasonSchema>;

const ClusterStatusSchema = z.enum(['verified', 'withheld']);
export type ClusterStatus = z.infer<typeof ClusterStatusSchema>;

const Form4ReportingOwnerSchema = z.object({
  cik: CikSchema,
  name: z.string().min(1),
  relationships: z.array(z.string().min(1)),
  isOfficer: z.boolean(),
  isDirector: z.boolean(),
  isTenPercentOwner: z.boolean(),
  officerTitle: z.string().nullable(),
});
export type Form4ReportingOwner = z.infer<typeof Form4ReportingOwnerSchema>;

const Form4FootnoteSchema = z.object({
  id: z.string().min(1),
  text: z.string(),
});
export type Form4Footnote = z.infer<typeof Form4FootnoteSchema>;

const Form4TransactionInputSchema = z.object({
  lineId: z.string().min(1),
  accession: z.string().min(1),
  securityTitle: z.string().nullable(),
  transDate: IsoDateSchema,
  transCode: z.string().min(1),
  acquiredDisposedCode: z.enum(['A', 'D']).nullable(),
  shares: z.number().nonnegative(),
  pricePerShare: z.number().nonnegative().nullable(),
  directOrIndirect: z.enum(['D', 'I']).nullable(),
  natureOfOwnership: z.string().nullable(),
  footnoteIds: z.array(z.string().min(1)),
});
export type Form4TransactionInput = z.infer<typeof Form4TransactionInputSchema>;

export const Form4FilingInputSchema = z.object({
  accession: z.string().min(1),
  formType: Form4FormTypeSchema,
  sourceKind: Form4SourceKindSchema,
  timestampPrecision: Form4TimestampPrecisionSchema,
  issuerCik: CikSchema,
  issuerName: z.string().min(1),
  ticker: z.string().min(1).nullable(),
  filingDate: IsoDateSchema,
  edgarAcceptanceTime: IsoDateTimeSchema,
  dateOfOrigSub: IsoDateSchema.nullable(),
  aff10b5One: z.enum(['0', '1']).nullable(),
  remarks: z.string().nullable(),
  reportingOwners: z.array(Form4ReportingOwnerSchema).min(1),
  footnotes: z.array(Form4FootnoteSchema),
  transactions: z.array(Form4TransactionInputSchema),
  edgarUrl: z.url(),
});
export type Form4FilingInput = z.infer<typeof Form4FilingInputSchema>;

export const Form4ReconciliationRecordSchema = z.object({
  id: z.string().min(1),
  amendmentAccession: z.string().min(1),
  originalAccession: z.string().min(1).nullable(),
  issuerCik: CikSchema,
  dateOfOrigSub: IsoDateSchema.nullable(),
  ownerSetKey: z.string().min(1),
  amendmentLineId: z.string().min(1),
  targetLineId: z.string().min(1).nullable(),
  action: Form4ReconciliationActionSchema,
  evidenceText: z.string().nullable(),
  reason: z.string().min(1),
});
export type Form4ReconciliationRecord = z.infer<typeof Form4ReconciliationRecordSchema>;

export const Form4AttributedTradeSchema = z.object({
  tradeId: z.string().min(1),
  accession: z.string().min(1),
  formType: Form4FormTypeSchema,
  issuerCik: CikSchema,
  issuerName: z.string().min(1),
  ticker: z.string().min(1).nullable(),
  filingDate: IsoDateSchema,
  edgarAcceptanceTime: IsoDateTimeSchema,
  timestampPrecision: Form4TimestampPrecisionSchema,
  transDate: IsoDateSchema,
  transCode: z.string().min(1),
  shares: z.number().nonnegative(),
  pricePerShare: z.number().nonnegative().nullable(),
  totalUsd: z.number().nonnegative(),
  planStatus: Form4PlanStatusSchema,
  tradeStatus: Form4TradeStatusSchema,
  statusReason: z.string().min(1),
  officerCik: CikSchema.nullable(),
  officerName: z.string().nullable(),
  officerRelationships: z.array(z.string().min(1)),
  officerTitle: z.string().nullable(),
  isJointFiling: z.boolean(),
  directOrIndirect: z.enum(['D', 'I']).nullable(),
  natureOfOwnership: z.string().nullable(),
  footnoteVerifiedOpenMarket: z.boolean(),
  openMarketEvidence: z.string().nullable(),
  reconciliationAction: Form4ReconciliationActionSchema,
  reconciliationNote: z.string().nullable(),
  supersededByAccession: z.string().min(1).nullable(),
  edgarUrl: z.url(),
});
export type Form4AttributedTrade = z.infer<typeof Form4AttributedTradeSchema>;

export const ClusterOfficerSummarySchema = z.object({
  officerCik: CikSchema,
  officerName: z.string().min(1),
  officerRelationships: z.array(z.string().min(1)),
  officerTitle: z.string().nullable(),
  tradeCount: NonNegativeIntSchema,
  totalShares: z.number().nonnegative(),
  totalUsd: z.number().nonnegative(),
  avgPricePerShare: z.number().nonnegative().nullable(),
  firstTransDate: IsoDateSchema,
  lastTransDate: IsoDateSchema,
  meetsBuyerThreshold: z.boolean(),
  footnoteVerifiedOpenMarket: z.boolean(),
  latestEdgarUrl: z.url(),
});
export type ClusterOfficerSummary = z.infer<typeof ClusterOfficerSummarySchema>;

export const Form4ClusterSummarySchema = z.object({
  clusterId: z.string().min(1),
  issuerCik: CikSchema,
  ticker: z.string().min(1).nullable(),
  issuerName: z.string().min(1),
  window: ClusterWindowSchema,
  windowStartDate: IsoDateSchema,
  windowEndDate: IsoDateSchema,
  asOfAcceptanceTime: IsoDateTimeSchema,
  status: ClusterStatusSchema,
  distinctOfficerCount: NonNegativeIntSchema,
  totalPurchaseCount: NonNegativeIntSchema,
  totalShares: z.number().nonnegative(),
  totalUsd: z.number().nonnegative(),
  officerTitles: z.array(z.string().min(1)),
  footnoteVerifiedOpenMarket: z.boolean(),
  openMarketVerifiedCount: NonNegativeIntSchema,
  withheldTradeCount: NonNegativeIntSchema,
  withheldReasons: z.array(Form4WithheldReasonSchema),
  amendmentReconciledCount: NonNegativeIntSchema,
  latestFilingDate: IsoDateSchema,
  latestAcceptanceTime: IsoDateTimeSchema,
  latestEdgarUrl: z.url(),
});
export type Form4ClusterSummary = z.infer<typeof Form4ClusterSummarySchema>;

export const ClustersListDataSchema = z.object({
  window: ClusterWindowSchema,
  summary: z.object({
    totalClusters: NonNegativeIntSchema,
    verifiedClusters: NonNegativeIntSchema,
    withheldClusters: NonNegativeIntSchema,
    totalOfficers: NonNegativeIntSchema,
    totalUsd: z.number().nonnegative(),
    openMarketVerifiedClusters: NonNegativeIntSchema,
  }),
  availableTitles: z.array(z.string().min(1)),
  clusters: z.array(Form4ClusterSummarySchema),
});
export type ClustersListData = z.infer<typeof ClustersListDataSchema>;

export const Form4ClusterDetailSchema = z.object({
  cluster: Form4ClusterSummarySchema,
  officers: z.array(ClusterOfficerSummarySchema),
  trades: z.array(Form4AttributedTradeSchema),
  reconciliations: z.array(Form4ReconciliationRecordSchema),
});
export type Form4ClusterDetail = z.infer<typeof Form4ClusterDetailSchema>;

export const ClustersQueryOptionsSchema = z.object({
  releaseId: z.string().min(1).optional(),
  window: ClusterWindowSchema.optional(),
  q: z.string().optional(),
  title: z.string().optional(),
  status: ClusterStatusSchema.optional(),
  issuer: CikSchema.optional(),
});
export type ClustersQueryOptions = z.infer<typeof ClustersQueryOptionsSchema>;

export const ClusterDetailQueryOptionsSchema = z.object({
  releaseId: z.string().min(1).optional(),
});
export type ClusterDetailQueryOptions = z.infer<typeof ClusterDetailQueryOptionsSchema>;

/** HTTP 404 body: the cluster id is not present in the selected release. */
export const ClusterNotFoundResponseSchema = z.object({
  error: z.literal('cluster_not_found'),
  clusterId: z.string().min(1),
  message: z.string(),
});
export type ClusterNotFoundResponse = z.infer<typeof ClusterNotFoundResponseSchema>;

// ---------------------------------------------------------------------------
// Phase 4: Form 13F holdings, conviction and manager overlap
//
// Hygiene rule: only the ETL raw input schemas below may carry a raw `cusip`, so ingestion
// can resolve it to a `securityId` (or `unresolved:<hash>`). Every published/API schema
// exposes `securityId` and never `cusip`.
// ---------------------------------------------------------------------------

/** Calendar-quarter label, e.g. `2025Q3`. */
export const Form13fQuarterLabelSchema = z.string().regex(/^\d{4}Q[1-4]$/, 'expected a YYYYQn quarter label');
export type Form13fQuarterLabel = z.infer<typeof Form13fQuarterLabelSchema>;

const AccessionSchema = z.string().regex(/^\d{10}-\d{2}-\d{6}$/, 'expected a 0000000000-00-000000 accession');
const PercentSchema = z.number().min(0).max(100);
const NonNegativeNumberSchema = z.number().nonnegative();
/** Query-string boolean: accepts `true`/`false` booleans or the strings `'true'`/`'false'`. */
const QueryBooleanSchema = z.preprocess((v) => (v === 'true' ? true : v === 'false' ? false : v), z.boolean());

export const Form13fFormTypeSchema = z.enum(['13F-HR', '13F-HR/A', '13F-NT', '13F-NT/A']);
export type Form13fFormType = z.infer<typeof Form13fFormTypeSchema>;

const Form13fReportTypeSchema = z.enum(['13F HOLDINGS REPORT', '13F NOTICE', '13F COMBINATION REPORT']);
export type Form13fReportType = z.infer<typeof Form13fReportTypeSchema>;

/** Null on an initial (non-amendment) filing. */
const Form13fAmendmentTypeSchema = z.enum(['RESTATEMENT', 'NEW HOLDINGS']);
export type Form13fAmendmentType = z.infer<typeof Form13fAmendmentTypeSchema>;

const Form13fConfidentialOmittedSchema = z.enum(['Y', 'N']);
export type Form13fConfidentialOmitted = z.infer<typeof Form13fConfidentialOmittedSchema>;

const Form13fSecurityTypeSchema = z.enum([
  'common_stock',
  'etf',
  'adr',
  'closed_end_fund',
  'preferred',
  'other',
]);
export type Form13fSecurityType = z.infer<typeof Form13fSecurityTypeSchema>;

export const Form13fCoverageStatusSchema = z.enum([
  'full_eligible',
  'partial_confidential_omitted',
  'notice_no_holdings',
  'partial_combination_report',
  'partial_omission_flag_null',
]);
export type Form13fCoverageStatus = z.infer<typeof Form13fCoverageStatusSchema>;

const Form13fSequenceStatusSchema = z.enum(['verified', 'withheld_missing_or_ambiguous_amendment_chain']);
export type Form13fSequenceStatus = z.infer<typeof Form13fSequenceStatusSchema>;

export const Form13fUnitStatusSchema = z.enum([
  'verified_anchored_1x',
  'verified_anchored_1000x',
  'verified_low_anchor_1x',
  'withheld_mixed_unit_conflict',
  'withheld_scale_conflict_or_unanchored',
]);
export type Form13fUnitStatus = z.infer<typeof Form13fUnitStatusSchema>;

const Form13fDenominatorStatusSchema = z.enum([
  'reconciled',
  'reconciled_empty',
  'reconciled_zero_value_nonempty',
  'withheld_invalid_row_value',
  'withheld_missing_summary',
  'withheld_summary_mismatch',
]);
export type Form13fDenominatorStatus = z.infer<typeof Form13fDenominatorStatusSchema>;

export const Form13fPortfolioStatusSchema = z.enum([
  'verified',
  'withheld_coverage',
  'withheld_missing_or_ambiguous_amendment_chain',
  'withheld_unit_scale',
  'withheld_denominator',
  'withheld_zero_denominator',
  'withheld_high_unmapped_weight',
]);
export type Form13fPortfolioStatus = z.infer<typeof Form13fPortfolioStatusSchema>;

export const Form13fDeltaStatusSchema = z.enum([
  'held',
  'new_position',
  'exited',
  'withheld_missing_or_partial_prior',
  'withheld_weak_split_consensus',
]);
export type Form13fDeltaStatus = z.infer<typeof Form13fDeltaStatusSchema>;

const Form13fReferencePriceSourceSchema = z.enum(['form4_primary', 'peer_13f_anchored']);
export type Form13fReferencePriceSource = z.infer<typeof Form13fReferencePriceSourceSchema>;

const Form13fTimestampPrecisionSchema = z.enum(['acceptance_datetime', 'filing_date']);

// --- ETL raw bundle inputs (data/raw/13f/*.json and offline fixtures); the only place `cusip` may appear.

export const Form13fHoldingRawInputSchema = z.object({
  infotableSk: z.string().min(1).optional(),
  cusip: z.string().min(1).optional(),
  cusipHash: z.string().min(1).optional(),
  figi: z.string().min(1).nullable().optional(),
  nameOfIssuer: z.string().min(1),
  titleOfClass: z.string(),
  /** As reported (pre-unit-normalization); may be invalid, which the denominator check withholds. */
  value: z.number().nullable(),
  sshPrnamt: z.number(),
  sshPrnamtType: z.string().min(1),
  putCall: z.enum(['Put', 'Call']).nullable(),
  investmentDiscretion: z.string().nullable().optional(),
  securityType: Form13fSecurityTypeSchema.optional(),
});
export type Form13fHoldingRawInput = z.infer<typeof Form13fHoldingRawInputSchema>;

export const Form13fFilingRawInputSchema = z.object({
  accessionNumber: AccessionSchema,
  managerCik: CikSchema,
  managerName: z.string().min(1),
  formType: Form13fFormTypeSchema,
  reportType: Form13fReportTypeSchema,
  periodOfReport: IsoDateSchema,
  filingDate: IsoDateSchema,
  edgarAcceptanceTime: IsoDateTimeSchema,
  timestampPrecision: Form13fTimestampPrecisionSchema,
  amendmentNo: NonNegativeIntSchema.nullable(),
  amendmentType: Form13fAmendmentTypeSchema.nullable(),
  isConfidentialOmitted: Form13fConfidentialOmittedSchema.nullable(),
  tableEntryTotal: NonNegativeIntSchema.nullable(),
  tableValueTotal: z.number().nullable(),
  sourceUrl: z.url(),
  isSeedCohort: z.boolean().default(true),
  holdings: z.array(Form13fHoldingRawInputSchema),
});
export type Form13fFilingRawInput = z.infer<typeof Form13fFilingRawInputSchema>;

const Form13fSecurityMappingSourceSchema = z.enum([
  '13d_xml',
  'company_tickers',
  'infotable_figi',
  'openfigi',
  'unresolved',
]);
export type Form13fSecurityMappingSource = z.infer<typeof Form13fSecurityMappingSourceSchema>;

export const Form13fSecurityMappingInputSchema = z.object({
  cusip: z.string().min(1).optional(),
  cusipHash: z.string().min(1).optional(),
  securityId: z.string().min(1),
  issuerCik: CikSchema.nullable().optional(),
  ticker: z.string().min(1).nullable().optional(),
  issuerName: z.string().min(1),
  securityType: Form13fSecurityTypeSchema,
  shareClassFigi: z.string().min(1).nullable().optional(),
  compositeFigi: z.string().min(1).nullable().optional(),
  figi: z.string().min(1).nullable().optional(),
  source: Form13fSecurityMappingSourceSchema,
  effectiveDate: IsoDateSchema,
});
export type Form13fSecurityMappingInput = z.infer<typeof Form13fSecurityMappingInputSchema>;

const Form13fSplitEventInputSchema = z.object({
  securityId: z.string().min(1),
  fromQuarter: Form13fQuarterLabelSchema,
  toQuarter: Form13fQuarterLabelSchema,
  splitFactor: z.number().positive(),
  confirmedByManagers: NonNegativeIntSchema.optional(),
  status: z.enum(['verified', 'weak_consensus']),
});
export type Form13fSplitEventInput = z.infer<typeof Form13fSplitEventInputSchema>;

const Form13fForm4PriceAnchorInputSchema = z.object({
  securityId: z.string().min(1),
  issuerCik: CikSchema.nullable().optional(),
  transDate: IsoDateSchema,
  transCode: z.enum(['P', 'S']),
  pricePerShare: z.number().positive(),
});
export type Form13fForm4PriceAnchorInput = z.infer<typeof Form13fForm4PriceAnchorInputSchema>;

export const Form13fBundleInputSchema = z.object({
  schemaVersion: z.string().min(1).optional(),
  filings: z.array(Form13fFilingRawInputSchema),
  securityMappings: z.array(Form13fSecurityMappingInputSchema).optional(),
  splitEvents: z.array(Form13fSplitEventInputSchema).optional(),
  form4PriceAnchors: z.array(Form13fForm4PriceAnchorInputSchema).optional(),
});
export type Form13fBundleInput = z.infer<typeof Form13fBundleInputSchema>;

// --- Published / API responses (no raw CUSIPs).

export const Form13fFilingAuditSchema = z.object({
  accessionNumber: AccessionSchema,
  formType: Form13fFormTypeSchema,
  reportType: Form13fReportTypeSchema,
  amendmentNo: NonNegativeIntSchema.nullable(),
  amendmentType: Form13fAmendmentTypeSchema.nullable(),
  isConfidentialOmitted: Form13fConfidentialOmittedSchema.nullable(),
  edgarAcceptanceTime: IsoDateTimeSchema,
  timestampPrecision: Form13fTimestampPrecisionSchema,
  unitStatus: Form13fUnitStatusSchema,
  unitMultiplier: z.number().positive().nullable(),
  denominatorStatus: Form13fDenominatorStatusSchema,
  tableEntryTotal: NonNegativeIntSchema.nullable(),
  tableValueTotal: z.number().nullable(),
  rowCount: NonNegativeIntSchema,
  contributing: z.boolean(),
  sourceUrl: z.url(),
});
export type Form13fFilingAudit = z.infer<typeof Form13fFilingAuditSchema>;

export const Form13fManagerSummarySchema = z.object({
  managerCik: CikSchema,
  managerName: z.string().min(1),
  periodOfReport: IsoDateSchema,
  quarterLabel: Form13fQuarterLabelSchema,
  status: Form13fPortfolioStatusSchema,
  coverageStatus: Form13fCoverageStatusSchema,
  sequenceStatus: Form13fSequenceStatusSchema,
  reportedNonOptionShareValue: NonNegativeNumberSchema.nullable(),
  positionCountN: NonNegativeIntSchema.nullable(),
  mappedPositionCount: NonNegativeIntSchema,
  unmappedWeightPct: PercentSchema.nullable(),
  latestAcceptanceTime: IsoDateTimeSchema,
  latestSourceUrl: z.url(),
  priorQuarterLabel: Form13fQuarterLabelSchema.nullable(),
  priorStatus: Form13fPortfolioStatusSchema.nullable(),
  withheldReason: z.string().nullable(),
});
export type Form13fManagerSummary = z.infer<typeof Form13fManagerSummarySchema>;

export const Form13fPositionSchema = z.object({
  positionKey: z.string().min(1),
  securityId: z.string().min(1),
  mapped: z.boolean(),
  issuerCik: CikSchema.nullable(),
  ticker: z.string().min(1).nullable(),
  issuerName: z.string().min(1),
  securityType: Form13fSecurityTypeSchema,
  shares: NonNegativeNumberSchema.nullable(),
  normalizedValueUsd: NonNegativeNumberSchema.nullable(),
  weightPct: PercentSchema.nullable(),
  pinnedDenominatorUsd: NonNegativeNumberSchema.nullable(),
  pinnedPositionCountN: NonNegativeIntSchema.nullable(),
  convictionScoreRaw: z.number().nullable(),
  convictionRank: z.number().int().positive().nullable(),
  deltaStatus: Form13fDeltaStatusSchema,
  shareDeltaPct: z.number().nullable(),
  weightDeltaBps: z.number().nullable(),
  splitFactorApplied: z.number().positive().nullable(),
  comparisonPriorQuarter: Form13fQuarterLabelSchema.nullable(),
  latestSourceUrl: z.url(),
});
export type Form13fPosition = z.infer<typeof Form13fPositionSchema>;

export const Form13fSharedHoldingSchema = z.object({
  securityId: z.string().min(1),
  issuerCik: CikSchema.nullable(),
  ticker: z.string().min(1).nullable(),
  issuerName: z.string().min(1),
  securityType: Form13fSecurityTypeSchema,
  managerAWeightPct: PercentSchema,
  managerBWeightPct: PercentSchema,
  minWeightPct: PercentSchema,
  managerAConvictionScore: z.number(),
  managerBConvictionScore: z.number(),
  managerADeltaStatus: Form13fDeltaStatusSchema,
  managerAShareDeltaPct: z.number().nullable(),
  managerAWeightDeltaBps: z.number().nullable(),
  managerBDeltaStatus: Form13fDeltaStatusSchema,
  managerBShareDeltaPct: z.number().nullable(),
  managerBWeightDeltaBps: z.number().nullable(),
});
export type Form13fSharedHolding = z.infer<typeof Form13fSharedHoldingSchema>;

export const Form13fOverlapEdgeSummarySchema = z.object({
  edgeId: z.string().min(1),
  periodOfReport: IsoDateSchema,
  quarterLabel: Form13fQuarterLabelSchema,
  managerACik: CikSchema,
  managerAName: z.string().min(1),
  managerBCik: CikSchema,
  managerBName: z.string().min(1),
  overlapPct: PercentSchema,
  sharedHoldingCount: NonNegativeIntSchema,
  sharedHoldings: z.array(Form13fSharedHoldingSchema),
  managerADenominatorUsd: NonNegativeNumberSchema,
  managerBDenominatorUsd: NonNegativeNumberSchema,
  managerAPositionCountN: NonNegativeIntSchema,
  managerBPositionCountN: NonNegativeIntSchema,
  managerASourceUrl: z.url(),
  managerBSourceUrl: z.url(),
});
export type Form13fOverlapEdgeSummary = z.infer<typeof Form13fOverlapEdgeSummarySchema>;

/**
 * One pair in the overlap list. The list grows with the square of the managers, so it holds only what a row shows:
 * the pair's own request has every shared holding, and `pairManagers` has what the pairs of one manager have in common.
 */
export const OverlapPairSchema = Form13fOverlapEdgeSummarySchema.pick({
  edgeId: true, managerACik: true, managerBCik: true, overlapPct: true, sharedHoldingCount: true,
}).extend({
  /** The holdings that count most toward the overlap. */
  topHoldings: z.array(Form13fSharedHoldingSchema.pick({ issuerCik: true, ticker: true, issuerName: true, minWeightPct: true })).max(2),
});
export type OverlapPair = z.infer<typeof OverlapPairSchema>;

export const OverlapPairManagerSchema = z.object({
  managerCik: CikSchema,
  managerName: z.string().min(1),
  denominatorUsd: NonNegativeNumberSchema,
  positionCountN: NonNegativeIntSchema,
  sourceUrl: z.url(),
});
export type OverlapPairManager = z.infer<typeof OverlapPairManagerSchema>;

export const OverlapListDataSchema = z.object({
  quarter: Form13fQuarterLabelSchema.nullable(),
  availableQuarters: z.array(Form13fQuarterLabelSchema),
  commonStockOnly: z.boolean(),
  summary: z.object({
    verifiedManagers: NonNegativeIntSchema,
    withheldManagers: NonNegativeIntSchema,
    overlapPairs: NonNegativeIntSchema,
    maxOverlapPct: PercentSchema.nullable(),
    uniqueSharedSecurities: NonNegativeIntSchema,
  }),
  edges: z.array(OverlapPairSchema),
  /** Every manager named by `edges`, by CIK. `managers` cannot serve for this: a search or an issuer narrows it on its own. */
  pairManagers: z.array(OverlapPairManagerSchema),
  managers: z.array(Form13fManagerSummarySchema),
});
export type OverlapListData = z.infer<typeof OverlapListDataSchema>;

/** Shortens full pairs, in their order, to what the overlap list carries. */
export function toOverlapPairs(edges: readonly Form13fOverlapEdgeSummary[]): Pick<OverlapListData, 'edges' | 'pairManagers'> {
  const managers = new Map<string, OverlapPairManager>();
  for (const e of edges) {
    managers.set(e.managerACik, {
      managerCik: e.managerACik, managerName: e.managerAName, denominatorUsd: e.managerADenominatorUsd,
      positionCountN: e.managerAPositionCountN, sourceUrl: e.managerASourceUrl,
    });
    managers.set(e.managerBCik, {
      managerCik: e.managerBCik, managerName: e.managerBName, denominatorUsd: e.managerBDenominatorUsd,
      positionCountN: e.managerBPositionCountN, sourceUrl: e.managerBSourceUrl,
    });
  }
  return {
    edges: edges.map((e) => ({
      edgeId: e.edgeId, managerACik: e.managerACik, managerBCik: e.managerBCik, overlapPct: e.overlapPct, sharedHoldingCount: e.sharedHoldingCount,
      topHoldings: e.sharedHoldings.slice(0, 2).map(({ issuerCik, ticker, issuerName, minWeightPct }) => ({ issuerCik, ticker, issuerName, minWeightPct })),
    })),
    pairManagers: [...managers.values()].sort((a, b) => (a.managerCik < b.managerCik ? -1 : 1)),
  };
}

export const OverlapEdgeDetailSchema = z.object({
  edge: Form13fOverlapEdgeSummarySchema,
  managerA: Form13fManagerSummarySchema,
  managerB: Form13fManagerSummarySchema,
  managerAFilings: z.array(Form13fFilingAuditSchema),
  managerBFilings: z.array(Form13fFilingAuditSchema),
  comparisonPriorQuarter: Form13fQuarterLabelSchema.nullable(),
});
export type OverlapEdgeDetail = z.infer<typeof OverlapEdgeDetailSchema>;

export const ManagerHoldingsDetailSchema = z.object({
  manager: Form13fManagerSummarySchema,
  commonStockOnly: z.boolean(),
  positions: z.array(Form13fPositionSchema),
  filings: z.array(Form13fFilingAuditSchema),
});
export type ManagerHoldingsDetail = z.infer<typeof ManagerHoldingsDetailSchema>;

export const TickerPivot13fHolderSchema = z.object({
  managerCik: CikSchema,
  managerName: z.string().min(1),
  periodOfReport: IsoDateSchema,
  quarterLabel: Form13fQuarterLabelSchema,
  status: Form13fPortfolioStatusSchema,
  weightPct: PercentSchema.nullable(),
  convictionScoreRaw: z.number().nullable(),
  deltaStatus: Form13fDeltaStatusSchema,
  shareDeltaPct: z.number().nullable(),
  weightDeltaBps: z.number().nullable(),
  comparisonPriorQuarter: Form13fQuarterLabelSchema.nullable(),
  latestSourceUrl: z.url(),
});
export type TickerPivot13fHolder = z.infer<typeof TickerPivot13fHolderSchema>;

export const TickerPivotDataSchema = z.object({
  issuerCik: CikSchema,
  issuerName: z.string().min(1).nullable(),
  ticker: z.string().min(1).nullable(),
  f13Holders: z.array(TickerPivot13fHolderSchema),
  form4Clusters: z.array(Form4ClusterSummarySchema),
  campaigns13d: z.array(CampaignSummarySchema),
});
export type TickerPivotData = z.infer<typeof TickerPivotDataSchema>;

export const OverlapQueryOptionsSchema = z.object({
  releaseId: z.string().min(1).optional(),
  quarter: Form13fQuarterLabelSchema.optional(),
  commonStockOnly: QueryBooleanSchema.optional(),
  q: z.string().optional(),
  issuer: CikSchema.optional(),
});
export type OverlapQueryOptions = z.infer<typeof OverlapQueryOptionsSchema>;

export const OverlapEdgeDetailQueryOptionsSchema = z.object({
  releaseId: z.string().min(1).optional(),
  commonStockOnly: QueryBooleanSchema.optional(),
});
export type OverlapEdgeDetailQueryOptions = z.infer<typeof OverlapEdgeDetailQueryOptionsSchema>;

export const ManagerHoldingsQueryOptionsSchema = z.object({
  releaseId: z.string().min(1).optional(),
  quarter: Form13fQuarterLabelSchema.optional(),
  commonStockOnly: QueryBooleanSchema.optional(),
});
export type ManagerHoldingsQueryOptions = z.infer<typeof ManagerHoldingsQueryOptionsSchema>;

export const TickerPivotQueryOptionsSchema = z.object({
  releaseId: z.string().min(1).optional(),
  quarter: Form13fQuarterLabelSchema.optional(),
});
export type TickerPivotQueryOptions = z.infer<typeof TickerPivotQueryOptionsSchema>;

/** HTTP 404 body: the overlap edge is not present in the selected release. */
export const OverlapNotFoundResponseSchema = z.object({
  error: z.literal('overlap_edge_not_found'),
  edgeId: z.string().min(1),
  message: z.string(),
});
export type OverlapNotFoundResponse = z.infer<typeof OverlapNotFoundResponseSchema>;

/** HTTP 404 body: the 13F manager CIK is not present in the selected release. */
export const ManagerNotFoundResponseSchema = z.object({
  error: z.literal('manager_not_found'),
  managerCik: z.string().min(1),
  message: z.string(),
});
export type ManagerNotFoundResponse = z.infer<typeof ManagerNotFoundResponseSchema>;

/** HTTP 404 body: the issuer CIK has no 13F, Form 4 or 13D evidence in the selected release. */
export const TickerNotFoundResponseSchema = z.object({
  error: z.literal('ticker_not_found'),
  issuerCik: z.string().min(1),
  message: z.string(),
});
export type TickerNotFoundResponse = z.infer<typeof TickerNotFoundResponseSchema>;

// ---------------------------------------------------------------------------
// Snapshot reader (implemented by the server's SnapshotManager, consumed by createApp)
// ---------------------------------------------------------------------------

export interface SnapshotReaderInterface {
  /** The current release, or null when none may be read. Only guest-safe fields: the manifest never leaves the server. */
  getCurrentInfo(): Promise<GuestRelease | null> | GuestRelease | null;
  /** The same fields for a release the reader still serves. */
  getReleaseInfo(releaseId: string): Promise<GuestRelease | null> | GuestRelease | null;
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
  /** Lists Form 4 officer-purchase clusters; same release selection and errors as `getOverview`. */
  getClusters(options?: ClustersQueryOptions): Promise<ApiEnvelope<ClustersListData>>;
  /**
   * One cluster's officers, trades and amendment reconciliations, or null when `clusterId`
   * is not in the selected release. Same release selection and errors as `getOverview`.
   */
  getClusterDetail(
    clusterId: string,
    options?: ClusterDetailQueryOptions,
  ): Promise<ApiEnvelope<Form4ClusterDetail> | null>;
  /** Lists 13F manager overlap edges for one quarter; same release selection and errors as `getOverview`. */
  getOverlap(options?: OverlapQueryOptions): Promise<ApiEnvelope<OverlapListData>>;
  /** One overlap edge with both managers' filing audits, or null when `edgeId` is not in the release. */
  getOverlapEdgeDetail(
    edgeId: string,
    options?: OverlapEdgeDetailQueryOptions,
  ): Promise<ApiEnvelope<OverlapEdgeDetail> | null>;
  /** One manager's 13F positions and filing audits, or null when `managerCik` is not in the release. */
  getManagerHoldings(
    managerCik: string,
    options?: ManagerHoldingsQueryOptions,
  ): Promise<ApiEnvelope<ManagerHoldingsDetail> | null>;
  /** 13F holders, Form 4 clusters and 13D campaigns for one issuer, or null when none exist. */
  getTickerPivot(issuerCik: string, options?: TickerPivotQueryOptions): Promise<ApiEnvelope<TickerPivotData> | null>;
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
