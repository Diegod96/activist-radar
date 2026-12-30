import { createContext, useContext, type RefObject } from 'react';
// Types only: a value import would put zod and every schema in the initial bundle.
import type {
  CampaignExtractionStatus,
  CampaignUncertaintyState,
  ClusterWindow,
  FilingCoverage,
  Pillar,
  SnapshotSourceMode,
} from '../shared/contracts.ts';

// ---------------------------------------------------------------------------
// URL search state shared by every workspace route
// ---------------------------------------------------------------------------

export type StatusFilter = 'verified' | 'withheld';
export type ExhibitWarningFilter = 'true' | 'false';

export type DetailTab = 'diff' | 'evidence' | 'filings' | 'exhibits';
export type DiffMode = 'words' | 'lines';
export type SortColumn =
  | 'pair' | 'overlapPct' | 'sharedHoldingCount'
  | 'issuerName' | 'distinctOfficerCount' | 'totalUsd' | 'totalShares' | 'status' | 'windowEndDate';

export interface WorkspaceSearch {
  q?: string;
  pillar?: Pillar;
  status?: StatusFilter;
  releaseId?: string;
  selected?: string;
  /** /campaigns only: evidence scope filter. */
  uncertainty?: CampaignUncertaintyState;
  /** /campaigns only: 'true' = campaigns with exhibit warnings, 'false' = clean exhibits. */
  exhibitWarning?: ExhibitWarningFilter;
  /** /campaigns only: extracted thesis status filter. */
  thesis?: CampaignExtractionStatus;
  /** /campaigns only: the selected campaign key. */
  campaign?: string;
  /** Drawer state belongs to the selected campaign only. */
  tab?: DetailTab;
  citation?: string;
  base?: string;
  compare?: string;
  mode?: DiffMode;
  /** /clusters only: purchase window (the API defaults to 14d). */
  window?: ClusterWindow;
  /** /clusters only: officer title filter. */
  title?: string;
  /** /clusters only: the selected cluster id. */
  cluster?: string;
  /** /overlap only: 13F calendar quarter, e.g. `2026Q3` (the API defaults to the latest). */
  quarter?: string;
  /** /overlap only: restrict shared holdings and overlap to common stock. */
  commonStockOnly?: boolean;
  /** /overlap only: the selected overlap edge id. */
  edge?: string;
  /** /overlap only: the selected 13F manager CIK. */
  manager?: string;
  /** /overlap, /clusters and /campaigns: cross-pillar issuer filter (10-digit CIK). */
  issuer?: string;
  /** /overlap and /clusters: sorted column and direction; absent means the page's own order. */
  sort?: SortColumn;
  dir?: 'asc' | 'desc';
  /** /overlap only: the graph is hidden. */
  hideGraph?: true;
  /** Internal path to return to after a cross-pillar pivot, e.g. `/overlap?quarter=2026Q3`. */
  returnTo?: string;
}

/** Checks a value against every member of `T`; the type check fails if a member is missing. */
const oneOf = <T extends string>(members: Record<T, true>) => (value: unknown): T | undefined =>
  typeof value === 'string' && Object.hasOwn(members, value) ? (value as T) : undefined;

const asTab = oneOf<DetailTab>({ diff: true, evidence: true, filings: true, exhibits: true });
const asMode = oneOf<DiffMode>({ words: true, lines: true });
const asPillar = oneOf<Pillar>({ '13d': true, form4: true, '13f': true });
const asUncertainty = oneOf<CampaignUncertaintyState>({ certain: true, uncertain_amendment_target: true });
const asClusterWindow = oneOf<ClusterWindow>({ '7d': true, '14d': true, '30d': true });
const asThesis = oneOf<CampaignExtractionStatus>({
  pending_extraction: true,
  citations_valid: true,
  withheld_extraction_failed: true,
  withheld_input_too_large: true,
  skipped_empty_scope: true,
});

const asSort = oneOf<SortColumn>({
  pair: true, overlapPct: true, sharedHoldingCount: true,
  issuerName: true, distinctOfficerCount: true, totalUsd: true, totalShares: true, status: true, windowEndDate: true,
});

function asText(value: unknown): string | undefined {
  if (typeof value === 'number') return String(value);
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

function asExhibitWarning(value: unknown): ExhibitWarningFilter | undefined {
  // The router may parse `?exhibitWarning=true` into a boolean.
  if (value === 'true' || value === true) return 'true';
  if (value === 'false' || value === false) return 'false';
  return undefined;
}

const QUARTER_PATTERN = /^\d{4}Q[1-4]$/;
const CIK_PATTERN = /^\d{10}$/;

function asBoolean(value: unknown): boolean | undefined {
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  return undefined;
}

function asCik(value: unknown): string | undefined {
  // A bare number would lose its zero padding; only the zero-padded string form is a CIK.
  return typeof value === 'string' && CIK_PATTERN.test(value) && value !== '0000000000' ? value : undefined;
}

/**
 * Accepts only same-origin relative paths such as `/overlap?quarter=2026Q3`. Rejects absolute and
 * protocol-relative URLs (`https://…`, `//host`, `/\\host`) so `returnTo` can never become an open redirect.
 */
export function asInternalPath(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 2048) return undefined;
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return undefined;
  if (/[\u0000-\u001f\u007f\s]/.test(value)) return undefined;
  try {
    const base = 'http://internal.invalid';
    const url = new URL(value, base);
    return url.origin === base ? value : undefined;
  } catch {
    return undefined;
  }
}

export function validateWorkspaceSearch(raw: Record<string, unknown>): WorkspaceSearch {
  const status = raw.status === 'verified' || raw.status === 'withheld' ? raw.status : undefined;
  const title = asText(raw.title)?.trim();
  const campaign = asText(raw.campaign);
  const drawerId = (value: unknown) =>
    campaign && typeof value === 'string' && /^\S{1,512}$/.test(value) ? value : undefined;
  return {
    q: asText(raw.q),
    pillar: asPillar(raw.pillar),
    status,
    releaseId: asText(raw.releaseId),
    selected: asText(raw.selected),
    uncertainty: asUncertainty(raw.uncertainty),
    exhibitWarning: asExhibitWarning(raw.exhibitWarning),
    thesis: asThesis(raw.thesis),
    campaign,
    tab: campaign ? asTab(raw.tab) : undefined,
    citation: drawerId(raw.citation),
    base: drawerId(raw.base),
    compare: drawerId(raw.compare),
    mode: campaign ? asMode(raw.mode) : undefined,
    window: asClusterWindow(raw.window),
    title,
    cluster: asText(raw.cluster),
    quarter: typeof raw.quarter === 'string' && QUARTER_PATTERN.test(raw.quarter) ? raw.quarter : undefined,
    commonStockOnly: asBoolean(raw.commonStockOnly),
    edge: asText(raw.edge),
    manager: asCik(raw.manager),
    issuer: asCik(raw.issuer),
    sort: asSort(raw.sort),
    dir: raw.dir === 'asc' || raw.dir === 'desc' ? raw.dir : undefined,
    hideGraph: asBoolean(raw.hideGraph) || undefined,
    returnTo: asInternalPath(raw.returnTo),
  };
}

// ---------------------------------------------------------------------------
// Pinned snapshot: the release captured on first load, shared across tabs
// ---------------------------------------------------------------------------

/** The snapshot on screen against the one the server serves. */
export interface LatestSnapshot {
  shown: string | undefined;
  current: string | undefined;
  /**
   * The verified latest snapshot is not the one on screen, or is the same one served again at a later
   * sequence, and the user has not dismissed that yet.
   */
  changed: boolean;
  loading: boolean;
  loadFailed: boolean;
  /** Times the snapshot on screen was loaded again under the same ID. */
  reloads: number;
  /** Moves the whole screen to the latest snapshot at once, or leaves it as it is. */
  load: () => void;
  dismiss: () => void;
}

interface PinnedRelease {
  latest: LatestSnapshot;
  /** The server says that nothing may be read, and no snapshot is on screen yet. Views show no answer, not even a good one. */
  withheld: boolean;
  sourceMode: SnapshotSourceMode | undefined;
  filingCoverage: FilingCoverage | null;
  setCapturedReleaseId: (releaseId: string | null) => void;
  /** The latest 13F quarter the reader last saw on /overlap. The address does not name it, so a pair of it looks like a link. */
  latestQuarter: RefObject<string | undefined>;
}

export const PinnedReleaseContext = createContext<PinnedRelease | null>(null);

export function usePinnedRelease(): PinnedRelease {
  const value = useContext(PinnedReleaseContext);
  if (!value) throw new Error('usePinnedRelease must be used inside the workspace layout');
  return value;
}

/** Source for the release that actually supplied the visible rows. */
export const SnapshotSourceContext = createContext('Checking snapshot…');
