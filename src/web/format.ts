import type {
  ActionStance,
  AmendmentClassificationBranch,
  CampaignExtractionStatus,
  CampaignParagraph,
  CatalystType,
  CampaignUncertaintyState,
  ClusterWindow,
  EvidenceStatus,
  ExhibitParseQuality,
  Form4PlanStatus,
  Form4ReconciliationAction,
  Form4TradeStatus,
  Form4WithheldReason,
  Form13fAmendmentType,
  Form13fDeltaStatus,
  Form13fDenominatorStatus,
  Form13fFormType,
  Form13fPortfolioStatus,
  Form13fSecurityType,
  Form13fUnitStatus,
  ParagraphEvidenceState,
  ParagraphSourceKind,
  Pillar,
  Schedule13dFormType,
} from '../shared/contracts.ts';
import { isCampaignAmendment } from '../ingest/13d/amendment.ts';

const numberFormat = new Intl.NumberFormat('en-US');
const dateTimeFormat = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short' });
const dateFormat = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'UTC' });

export function formatCount(value: number): string {
  return numberFormat.format(value);
}

export function plural(count: number, one: string, many: string): string {
  return `${formatCount(count)} ${count === 1 ? one : many}`;
}

export function formatDateTime(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : dateTimeFormat.format(date);
}

/** SEC filing dates are calendar dates; format them in UTC so they never shift a day. */
export function formatFiledDate(value: string): string {
  const date = new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00Z` : value);
  return Number.isNaN(date.getTime()) ? value : dateFormat.format(date);
}

export function shortReleaseId(releaseId: string): string {
  return releaseId.length > 14 ? `${releaseId.slice(0, 14)}…` : releaseId;
}

export const PILLAR_LABEL: Record<Pillar, string> = { '13d': '13D', form4: 'Form 4', '13f': '13F' };

export const STATUS_LABEL: Record<EvidenceStatus, string> = {
  verified: 'Verified',
  withheld: 'Withheld',
  pending_extraction: 'Pending review',
};

// ---------------------------------------------------------------------------
// Schedule 13D campaigns
// ---------------------------------------------------------------------------

const shareFormat = new Intl.NumberFormat('en-US', { maximumFractionDigits: 4 });
const percentFormat = new Intl.NumberFormat('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 2 });

/** Share counts as reported, also a part of a share; null means the filer left the row blank. */
export function formatShares(value: number | null): string {
  return value === null ? 'Not reported' : shareFormat.format(value);
}

/** Percent of class as reported (already 0–100, never recomputed). */
export function formatPercent(value: number | null): string {
  return value === null ? 'Not reported' : `${percentFormat.format(value)}%`;
}

/** `SCHEDULE 13D` → `13D`; `SCHEDULE 13D/A` #2 → `13D/A #2`, or `13D/A` when the filing gives no number. */
export function formatFormLabel(formType: Schedule13dFormType, amendmentNo: number): string {
  if (!isCampaignAmendment({ formType, amendmentNo })) return '13D';
  return amendmentNo > 0 ? `13D/A #${amendmentNo}` : '13D/A';
}

/** Exact page numbers, e.g. `Pages 2` or `Pages 2, 3`. */
export function formatPages(pages: readonly number[]): string {
  return `${pages.length === 1 ? 'Page' : 'Pages'} ${[...pages].sort((a, b) => a - b).join(', ')}`;
}

export const AMENDMENT_BRANCH_LABEL: Record<AmendmentClassificationBranch, string> = {
  initial: 'Initial Schedule 13D',
  full_restatement: 'Full restatement',
  partial_restatement: 'Partial amendment',
  additive_supplement: 'Additive supplement',
  indeterminate: 'Unclassified amendment',
};

export const UNCERTAINTY_LABEL: Record<CampaignUncertaintyState, string> = {
  certain: 'Complete state',
  uncertain_amendment_target: 'Incremental only',
};

export const PRE_XML_LEGACY_LABEL = 'Original filing not available as data';

export const EXHIBIT_QUALITY_LABEL: Record<ExhibitParseQuality, string> = {
  local_clean: 'Parsed cleanly',
  cloud_clean: 'Parsed cleanly',
  local_complex_layout_fallback: 'Complex layout (local text)',
  unresolved_scanned_page: 'Scanned page: view PDF on SEC EDGAR',
  unresolved_image_only_exhibit: 'Image-only exhibit: view on SEC EDGAR',
  withheld_exhibit_too_large: 'Withheld (exceeds size limit)',
  withheld_exhibit_too_many_pages: 'Withheld (exceeds 150-page limit)',
  withheld_exhibit_parse_failed: 'Withheld (could not parse PDF)',
  rejected_cloud_4xx: 'Withheld (document rejected)',
};

type ExhibitQualityTone = 'clean' | 'caution' | 'unresolved' | 'withheld';

export const EXHIBIT_QUALITY_TONE: Record<ExhibitParseQuality, ExhibitQualityTone> = {
  local_clean: 'clean',
  cloud_clean: 'clean',
  local_complex_layout_fallback: 'caution',
  unresolved_scanned_page: 'unresolved',
  unresolved_image_only_exhibit: 'unresolved',
  withheld_exhibit_too_large: 'withheld',
  withheld_exhibit_too_many_pages: 'withheld',
  withheld_exhibit_parse_failed: 'withheld',
  rejected_cloud_4xx: 'withheld',
};

export function isCleanExhibitQuality(quality: ExhibitParseQuality): boolean {
  return EXHIBIT_QUALITY_TONE[quality] === 'clean';
}

export const PARAGRAPH_SOURCE_LABEL: Record<ParagraphSourceKind, string> = {
  item4: 'Item 4',
  exhibit_html: 'Exhibit',
  exhibit_pdf: 'Exhibit (PDF)',
};

export function paragraphStateLabel(state: ParagraphEvidenceState, supersededByAccession: string | null): string {
  switch (state) {
    case 'active':
      return 'Active';
    case 'verified_incremental':
      return 'Verified incremental';
    case 'uncertain_current_state':
      return 'Unverified prior state';
    case 'superseded':
      return supersededByAccession ? `Superseded by ${supersededByAccession}` : 'Superseded';
  }
}

// ---------------------------------------------------------------------------
// Extracted Schedule 13D theses
// ---------------------------------------------------------------------------

export const EXTRACTION_STATUS_LABEL: Record<CampaignExtractionStatus, string> = {
  citations_valid: 'Verified thesis',
  pending_extraction: 'Pending review',
  withheld_extraction_failed: 'Withheld',
  withheld_input_too_large: 'Withheld',
  skipped_empty_scope: 'No text in scope',
};

type ExtractionStatusTone = 'verified' | 'pending' | 'withheld' | 'neutral';

export const EXTRACTION_STATUS_TONE: Record<CampaignExtractionStatus, ExtractionStatusTone> = {
  citations_valid: 'verified',
  pending_extraction: 'pending',
  withheld_extraction_failed: 'withheld',
  withheld_input_too_large: 'withheld',
  skipped_empty_scope: 'neutral',
};

/** Plain-English fallback when a withheld thesis carries no stored reason. */
export const EXTRACTION_WITHHELD_FALLBACK: Record<'withheld_extraction_failed' | 'withheld_input_too_large', string> = {
  withheld_extraction_failed:
    'The automated summary could not be matched to the filing text with confidence, so it has been withheld. Review Item 4 changes and filing evidence below.',
  withheld_input_too_large:
    'The filing text in scope is too long to summarize reliably, so no thesis is shown. Review Item 4 changes and filing evidence below.',
};

export const CATALYST_TYPE_LABEL: Record<CatalystType, string> = {
  board_representation: 'Board representation',
  strategic_alternatives: 'Strategic alternatives',
  capital_allocation: 'Capital allocation',
  operational_improvement: 'Operational improvement',
  governance_change: 'Governance change',
  management_change: 'Management change',
  m_and_a_opposition: 'M&A opposition',
  passive_monitoring: 'Passive monitoring',
  other_stated_plan: 'Other stated plan',
};

export const ACTION_STANCE_LABEL: Record<ActionStance, string> = {
  demanding: 'Demanding',
  proposing: 'Proposing',
  exploring: 'Exploring',
  supporting: 'Supporting',
  opposing: 'Opposing',
  monitoring: 'Monitoring',
};

/** `EX99.1.seq3` → `Exhibit 99.1`: the sequence suffix only disambiguates colliding docTypes. */
function exhibitLabel(exhibitSeq: string): string {
  return `Exhibit ${exhibitSeq.replace(/\.seq\d+$/, '').replace(/^EX-?/i, '')}`;
}

function citationLabel(sourceIsItem4: boolean, exhibitSeq: string, pageNum: number, blockIndex: number): string {
  if (sourceIsItem4) return `Item 4, paragraph ${blockIndex + 1}`;
  const page = pageNum > 0 ? `, page ${pageNum}` : '';
  return `${exhibitLabel(exhibitSeq)}${page}, paragraph ${blockIndex + 1}`;
}

/**
 * Human-readable source of a cited paragraph, e.g. `Item 4, paragraph 2` or `Exhibit 99.1, page 3, paragraph 1`.
 * When the paragraph is not in the loaded evidence, the label is read off the citation ID itself.
 */
export function formatParagraphCitation(paragraph: CampaignParagraph | undefined, fallbackId: string): string {
  if (paragraph) {
    return citationLabel(paragraph.sourceKind === 'item4', paragraph.exhibitSeq, paragraph.pageNum, paragraph.blockIndex);
  }
  const item4 = /:item4:(\d+)$/.exec(fallbackId);
  if (item4) return citationLabel(true, '', 0, Number(item4[1]));
  const block = /-([A-Za-z0-9.]+)-p(\d+)-b(\d+)$/.exec(fallbackId);
  if (block) return citationLabel(block[1] === 'ITEM4', block[1]!, Number(block[2]), Number(block[3]));
  return 'Cited paragraph';
}

// ---------------------------------------------------------------------------
// Form 4 officer purchase clusters
// ---------------------------------------------------------------------------

const usdFormat = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
const priceFormat = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 2,
  maximumFractionDigits: 4,
});

/** Whole-dollar amounts, e.g. `$125,000`. */
export function formatUsd(value: number): string {
  // Cents matter only for a value that would otherwise say $0.
  return (value > 0 && value < 1 ? priceFormat : usdFormat).format(value);
}

/** Per-share price as reported, e.g. `$42.50`; null means no price was reported. */
export function formatPrice(value: number | null): string {
  return value === null ? 'Not reported' : priceFormat.format(value);
}

export const CLUSTER_WINDOW_LABEL: Record<ClusterWindow, string> = {
  '7d': '7 days',
  '14d': '14 days',
  '30d': '30 days',
};

export const clusterWindowName = (window: ClusterWindow) => `${window.slice(0, -1)}-day window`;

export const FORM4_PLAN_STATUS_LABEL: Record<Form4PlanStatus, string> = {
  no_plan_indicated: 'No plan indicated',
  plan_indicated_or_mixed: '10b5-1 plan indicated',
  pre_mandate_unknown: 'Pre-mandate (plan unknown)',
};

export const FORM4_TRADE_STATUS_LABEL: Record<Form4TradeStatus, string> = {
  attributed: 'Counted',
  unattributed_joint_filing: 'Withheld: joint filing',
  withheld_ambiguous_amendment: 'Withheld: unclear filing',
  excluded_non_officer: 'Excluded: non-officer',
  excluded_plan_indicated: 'Excluded: 10b5-1 plan',
  excluded_pre_mandate: 'Excluded: pre-mandate',
  superseded: 'Superseded by 4/A',
};

export const FORM4_WITHHELD_REASON_LABEL: Record<Form4WithheldReason, string> = {
  unattributed_joint_filing: 'Joint filing: buyer not clear',
  withheld_ambiguous_amendment: 'Form 4: amendment or copies unclear',
};

export const FORM4_RECONCILIATION_LABEL: Record<Form4ReconciliationAction, string> = {
  initial: 'Initial Form 4',
  add: 'Added by 4/A',
  correct: 'Corrected by 4/A',
  withheld_ambiguous_amendment: 'Withheld (amendment or copies unclear)',
};

const RELATIONSHIP_LABEL: Record<string, string> = {
  DIRECTOR: 'Director',
  OFFICER: 'Officer',
  TENPERCENTOWNER: '10% owner',
  TEN_PERCENT_OWNER: '10% owner',
  OTHER: 'Other',
};

/** SEC reporting-owner relationships, e.g. `['DIRECTOR', 'OFFICER']` → `Director, Officer`. */
export function formatRelationships(relationships: readonly string[]): string {
  const labels = relationships.map((relationship) => {
    const key = relationship.replace(/[\s%-]/g, '').toUpperCase();
    if (RELATIONSHIP_LABEL[key]) return RELATIONSHIP_LABEL[key];
    const words = relationship.replace(/_/g, ' ').trim().toLowerCase();
    return words.charAt(0).toUpperCase() + words.slice(1);
  });
  return [...new Set(labels)].join(', ');
}

const monthDayFormat = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

/** Calendar date range in UTC, e.g. `Nov 1 – Nov 14, 2026` (or `Dec 28, 2026 – Jan 3, 2027`). */
export function formatDateRange(start: string, end: string): string {
  const parse = (value: string) => new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00Z` : value);
  const a = parse(start);
  const b = parse(end);
  if (Number.isNaN(a.getTime()) || Number.isNaN(b.getTime())) return `${start} – ${end}`;
  if (start === end) return dateFormat.format(a);
  if (a.getUTCFullYear() === b.getUTCFullYear()) {
    return `${monthDayFormat.format(a)} – ${dateFormat.format(b)}`;
  }
  return `${dateFormat.format(a)} – ${dateFormat.format(b)}`;
}

// ---------------------------------------------------------------------------
// Form 13F holdings and manager overlap
// ---------------------------------------------------------------------------

const EM_DASH = '—';
const signedOneDecimal = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
  signDisplay: 'exceptZero',
});
const twoDecimals = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
/** A true minus sign, so falls read the same everywhere. */
const signed = (value: number) => signedOneDecimal.format(value).replace('-', '−');

/** Portfolio and overlap percentages. Percent of class is as reported: use `formatPercent`. */
export function formatWeight(value: number): string {
  return `${twoDecimals.format(value)}%`;
}

/** `2026Q3` → `2026 Q3`; null → `—`. */
export function formatQuarterLabel(quarter: string | null): string {
  if (quarter === null) return EM_DASH;
  const match = /^(\d{4})Q([1-4])$/.exec(quarter);
  return match ? `${match[1]} Q${match[2]}` : quarter;
}

/** Signed percent change as stored, e.g. `+20.0%` or `-100.0%`; null → `—`. */
export function formatSignedPercent(value: number | null): string {
  return value === null ? EM_DASH : `${signed(value)}%`;
}

/** Signed basis-point change as stored, e.g. `+1,000.0 bps`; null → `—`. */
export function formatBps(value: number | null): string {
  return value === null ? EM_DASH : `${signed(value)} bps`;
}

/** Stored conviction score, e.g. `50.34`; null means the manager's portfolio is withheld. */
export function formatConviction(value: number | null): string {
  return value === null ? 'Withheld' : twoDecimals.format(value);
}

const SECURITY_TYPE_LABEL: Record<Form13fSecurityType, string> = {
  common_stock: 'Common stock',
  etf: 'ETF',
  adr: 'ADR',
  closed_end_fund: 'Closed-end fund',
  preferred: 'Preferred',
  other: 'Other',
};

export function formatSecurityType(type: Form13fSecurityType): string {
  return SECURITY_TYPE_LABEL[type];
}

const PORTFOLIO_STATUS_LABEL: Record<Form13fPortfolioStatus, string> = {
  verified: 'Verified',
  withheld_coverage: 'Withheld: incomplete filing coverage',
  withheld_missing_or_ambiguous_amendment_chain: 'Withheld: unclear amendment history',
  withheld_unit_scale: 'Withheld: reported value units unclear',
  withheld_denominator: 'Withheld: totals do not reconcile',
  withheld_zero_denominator: 'Withheld: no reportable share value',
  withheld_high_unmapped_weight: 'Withheld: too many unidentified holdings',
};

export function formatPortfolioStatusLabel(status: Form13fPortfolioStatus): string {
  return PORTFOLIO_STATUS_LABEL[status];
}

const DELTA_STATUS_LABEL: Record<Form13fDeltaStatus, string> = {
  held: 'Held',
  new_position: 'New position',
  exited: 'Exited',
  withheld_missing_or_partial_prior: 'Withheld (prior quarter)',
  withheld_weak_split_consensus: 'Withheld (split consensus)',
};

export function formatDeltaStatusLabel(status: Form13fDeltaStatus): string {
  return DELTA_STATUS_LABEL[status];
}

export const UNIT_STATUS_LABEL: Record<Form13fUnitStatus, string> = {
  verified_anchored_1x: 'Verified in whole dollars',
  verified_anchored_1000x: 'Verified in thousands',
  verified_low_anchor_1x: 'Verified in whole dollars (few price checks)',
  withheld_mixed_unit_conflict: 'Withheld: mixed units',
  withheld_scale_conflict_or_unanchored: 'Withheld: scale unclear',
};

export const DENOMINATOR_STATUS_LABEL: Record<Form13fDenominatorStatus, string> = {
  reconciled: 'Reconciled',
  reconciled_empty: 'Reconciled, no holdings',
  reconciled_zero_value_nonempty: 'Reconciled, zero value',
  withheld_invalid_row_value: 'Withheld: invalid row value',
  withheld_missing_summary: 'Withheld: summary page missing',
  withheld_summary_mismatch: 'Withheld: summary does not match',
};

export const AMENDMENT_TYPE_LABEL: Record<Form13fAmendmentType, string> = {
  RESTATEMENT: 'Restatement',
  'NEW HOLDINGS': 'New holdings',
};

/** `13F-HR` or `13F-HR/A #2`. */
export function formatForm13fLabel(formType: Form13fFormType, amendmentNo: number | null): string {
  return formType.endsWith('/A') && amendmentNo !== null ? `${formType} #${amendmentNo}` : formType;
}

const LEGAL_SUFFIX = /[,\s]+(?:L\.?\s?P\.?|L\.?L\.?C\.?|Inc\.?|Ltd\.?|Corp\.?|Co\.?)$/i;
const MANAGER_SUFFIX = /\s+(?:Investment Management|Capital Management|Asset Management|Management)$/i;

/** Short display name for graph labels and links, e.g. `Elliott Investment Management L.P.` → `Elliott`. */
export function shortManagerName(name: string): string {
  const short = name.trim().replace(LEGAL_SUFFIX, '').replace(MANAGER_SUFFIX, '').trim();
  return short === '' ? name : short;
}
