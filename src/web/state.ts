import { createContext, useContext } from 'react';
import {
  CampaignExtractionStatusSchema,
  CampaignUncertaintyStateSchema,
  ClusterWindowSchema,
  PillarSchema,
  type CampaignExtractionStatus,
  type CampaignUncertaintyState,
  type ClusterWindow,
  type Pillar,
} from '../shared/contracts.ts';

// ---------------------------------------------------------------------------
// URL search state shared by every workspace route
// ---------------------------------------------------------------------------

export type StatusFilter = 'verified' | 'withheld';
export type ExhibitWarningFilter = 'true' | 'false';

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
  /** /clusters only: purchase window (the API defaults to 14d). */
  window?: ClusterWindow;
  /** /clusters only: officer title filter. */
  title?: string;
  /** /clusters only: the selected cluster id. */
  cluster?: string;
}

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

export function validateWorkspaceSearch(raw: Record<string, unknown>): WorkspaceSearch {
  const pillar = PillarSchema.safeParse(raw.pillar);
  const status = raw.status === 'verified' || raw.status === 'withheld' ? raw.status : undefined;
  const uncertainty = CampaignUncertaintyStateSchema.safeParse(raw.uncertainty);
  const thesis = CampaignExtractionStatusSchema.safeParse(raw.thesis);
  const clusterWindow = ClusterWindowSchema.safeParse(raw.window);
  const title = asText(raw.title)?.trim();
  return {
    q: asText(raw.q),
    pillar: pillar.success ? pillar.data : undefined,
    status,
    releaseId: asText(raw.releaseId),
    selected: asText(raw.selected),
    uncertainty: uncertainty.success ? uncertainty.data : undefined,
    exhibitWarning: asExhibitWarning(raw.exhibitWarning),
    thesis: thesis.success ? thesis.data : undefined,
    campaign: asText(raw.campaign),
    window: clusterWindow.success ? clusterWindow.data : undefined,
    title: title || undefined,
    cluster: asText(raw.cluster),
  };
}

// ---------------------------------------------------------------------------
// Pinned snapshot: the release captured on first load, shared across tabs
// ---------------------------------------------------------------------------

export interface PinnedRelease {
  capturedReleaseId: string | null;
  setCapturedReleaseId: (releaseId: string | null) => void;
}

export const PinnedReleaseContext = createContext<PinnedRelease | null>(null);

export function usePinnedRelease(): PinnedRelease {
  const value = useContext(PinnedReleaseContext);
  if (!value) throw new Error('usePinnedRelease must be used inside the workspace layout');
  return value;
}
