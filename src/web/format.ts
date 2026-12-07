import type {
  AmendmentClassificationBranch,
  CampaignUncertaintyState,
  EvidenceStatus,
  ExhibitParseQuality,
  ParagraphEvidenceState,
  ParagraphSourceKind,
  Pillar,
  Schedule13dFormType,
} from '../shared/contracts.ts';

const numberFormat = new Intl.NumberFormat('en-US');
const dateTimeFormat = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short' });
const dateFormat = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'UTC' });

export function formatCount(value: number): string {
  return numberFormat.format(value);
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
// Phase 1: Schedule 13D campaigns
// ---------------------------------------------------------------------------

const shareFormat = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
const percentFormat = new Intl.NumberFormat('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 2 });

/** Share counts as reported on the cover page; null means the filer left the row blank. */
export function formatShares(value: number | null): string {
  return value === null ? 'Not reported' : shareFormat.format(value);
}

/** Percent of class as reported (already 0–100, never recomputed). */
export function formatPercent(value: number | null): string {
  return value === null ? 'Not reported' : `${percentFormat.format(value)}%`;
}

/** `SCHEDULE 13D` → `13D`; `SCHEDULE 13D/A` #2 → `13D/A #2`. */
export function formatFormLabel(formType: Schedule13dFormType, amendmentNo: number): string {
  return formType === 'SCHEDULE 13D/A' ? `13D/A #${amendmentNo}` : '13D';
}

/** Exact page numbers, e.g. `Pages 2` or `Pages 2, 3`. */
export function formatPages(pages: readonly number[]): string {
  return `Pages ${[...pages].sort((a, b) => a - b).join(', ')}`;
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

export const PRE_XML_LEGACY_LABEL = 'Pre-XML Legacy Base — Incremental Only';

export const EXHIBIT_QUALITY_LABEL: Record<ExhibitParseQuality, string> = {
  local_clean: 'Parsed cleanly',
  cloud_clean: 'Parsed cleanly',
  local_complex_layout_fallback: 'Complex layout (local text)',
  unresolved_scanned_page: 'Scanned page — view PDF on SEC EDGAR',
  unresolved_image_only_exhibit: 'Image-only exhibit — view on SEC EDGAR',
  withheld_exhibit_too_large: 'Withheld (exceeds size limit)',
  withheld_exhibit_too_many_pages: 'Withheld (exceeds 150-page limit)',
  withheld_exhibit_parse_failed: 'Withheld (could not parse PDF)',
  rejected_cloud_4xx: 'Withheld (document rejected)',
};

export type ExhibitQualityTone = 'clean' | 'caution' | 'unresolved' | 'withheld';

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
