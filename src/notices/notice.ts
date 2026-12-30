/**
 * Release notices: the contract between the dispatcher, the public receiver and a reader's tab. Runtime-agnostic.
 *
 * A notice only says "look again". It is an untrusted hint until the API confirms it, so losing, repeating or reordering
 * one can delay a prompt but never show a release that guests may not read.
 */
import { z } from 'zod';
import { GuestReleaseSchema } from '../shared/publication.ts';

/** How often a tab checks the API anyway while hints arrive, and how often it polls while they cannot. */
export const CONNECTED_CHECK_MS = 5 * 60_000;
export const DISCONNECTED_POLL_MS = 30_000;

/** Sequence 0 is the baseline, which is never announced. */
export const NoticeSchema = z.strictObject({
  sequence: GuestReleaseSchema.shape.servedSequence.unwrap().min(1),
  releaseId: GuestReleaseSchema.shape.releaseId,
});
export type Notice = z.infer<typeof NoticeSchema>;

export const NoticeReceiptSchema = NoticeSchema.extend({
  /** `older`: the receiver already has a later sequence. `conflict`: it has another release at this sequence. */
  outcome: z.enum(['advanced', 'duplicate', 'older', 'conflict']),
});
export type NoticeReceipt = z.infer<typeof NoticeReceiptSchema>;

// ---------------------------------------------------------------------------
// Reader's tab
// ---------------------------------------------------------------------------

export interface ReaderState {
  /** Never goes down. */
  processed: number;
  /** The one release to offer. It is keyed by sequence, so returning to a familiar release prompts again. */
  prompt: Notice | null;
}

/** `served` must come from an uncached API response. A tab pinned to another release is prompted at once. */
export function startReader(served: Notice, displayedReleaseId: string): ReaderState {
  return { processed: served.sequence, prompt: served.releaseId === displayedReleaseId ? null : served };
}

/** Whether a pushed hint is worth an API check. It must not change anything by itself. */
export function isNews(state: ReaderState, hint: unknown): boolean {
  const { success, data } = NoticeSchema.safeParse(hint);
  return success && data.sequence > state.processed;
}

/**
 * `served` as the API just returned it. A late or repeated response changes nothing. If it came with a page of history that has
 * more after it, `through` is the last sequence on that page: the tab moves only that far, and prompts once it has the rest.
 */
export function applyServed(state: ReaderState, served: Notice, through = served.sequence): ReaderState {
  if (through <= state.processed) return state;
  return { processed: through, prompt: through < served.sequence ? state.prompt : served };
}

/** After the reader dismissed or loaded this prompt. A newer prompt that replaced it meanwhile stays. */
export function clearPrompt(state: ReaderState, sequence: number): ReaderState {
  return state.prompt?.sequence === sequence ? { ...state, prompt: null } : state;
}
