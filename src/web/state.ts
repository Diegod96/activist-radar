import { createContext, useContext } from 'react';
import { PillarSchema, type Pillar } from '../shared/contracts.ts';

// ---------------------------------------------------------------------------
// URL search state shared by every workspace route
// ---------------------------------------------------------------------------

export type StatusFilter = 'verified' | 'withheld';

export interface WorkspaceSearch {
  q?: string;
  pillar?: Pillar;
  status?: StatusFilter;
  releaseId?: string;
  selected?: string;
}

function asText(value: unknown): string | undefined {
  if (typeof value === 'number') return String(value);
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

export function validateWorkspaceSearch(raw: Record<string, unknown>): WorkspaceSearch {
  const pillar = PillarSchema.safeParse(raw.pillar);
  const status = raw.status === 'verified' || raw.status === 'withheld' ? raw.status : undefined;
  return {
    q: asText(raw.q),
    pillar: pillar.success ? pillar.data : undefined,
    status,
    releaseId: asText(raw.releaseId),
    selected: asText(raw.selected),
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
