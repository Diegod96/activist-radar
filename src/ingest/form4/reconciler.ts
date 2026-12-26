/**
 * Order-independent, two-phase Form 4/A reconciliation (SEC Form 4 General Instruction 9).
 *
 * An amendment links to its original only by `dateOfOrigSub` within the same
 * `(issuerCik, exact sorted reporting-owner CIK set)` chain. Each included line of a 4/A is
 * classified from explicit line-bound wording alone (`add` / `correct`); no wording, conflicting
 * wording, or an ambiguous target fails closed to `withheld_ambiguous_amendment`. Economic
 * equality (same date, shares, price) is never treated as evidence.
 *
 * Phase A resolves every `correct` line against the frozen pre-amendment snapshot `S_pre`
 * (never against the amendment's own lines) and rejects non-injective matches. Phase B applies
 * `S_post = (S_pre \ matched) ∪ corrections ∪ additions` atomically, so the result does not
 * depend on the order of the amendment's transaction lines.
 */
import type {
  Form4FilingInput,
  Form4ReconciliationAction,
  Form4ReconciliationRecord,
  Form4TransactionInput,
} from '../../shared/contracts.ts';
import { lineFootnotes } from './attribution.ts';

interface LineReconciliation {
  action: Form4ReconciliationAction;
  targetLineId: string | null;
  note: string | null;
  supersededByAccession: string | null;
}

export interface ReconcileResult {
  /** Keyed by `lineId`; covers the selected trade lines of every filing. */
  lines: Map<string, LineReconciliation>;
  records: Form4ReconciliationRecord[];
}

export function isPurchaseLine(tx: Form4TransactionInput): boolean {
  return tx.transCode.trim().toUpperCase() === 'P';
}

export function ownerSetKey(filing: Form4FilingInput): string {
  return [...new Set(filing.reportingOwners.map((owner) => owner.cik))].sort().join(',');
}

/** `(edgarAcceptanceTime ASC, accession ASC)`, comparing instants across offsets. */
export function compareFilingChronology(a: Form4FilingInput, b: Form4FilingInput): number {
  const ta = Date.parse(a.edgarAcceptanceTime);
  const tb = Date.parse(b.edgarAcceptanceTime);
  if (ta !== tb) return ta < tb ? -1 : 1;
  return a.accession < b.accession ? -1 : a.accession > b.accession ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Explicit wording
// ---------------------------------------------------------------------------

const ADD_RE =
  /\binadvertently\s+omitted\b|\bomitted\s+from\s+the\s+original\b|\bpreviously\s+unreported\b|\badds?\s+(?:a\s+|an\s+|the\s+)?(?:purchase|transaction)s?\b|\badding\s+(?:a\s+|an\s+|the\s+)?(?:purchase|transaction)s?\b|\blate[\s-]reported\b/i;
const CORRECT_RE =
  /\bamends\s+and\s+restates\b|\bcorrects?\b|\bcorrected\b|\breplaces\b|\bamending\b|\boriginally\s+reported\b|\bpreviously\s+reported\b|\berroneously\s+reported\b|\brevised\s+from\b|\bin\s+lieu\s+of\b/i;

const MONTH_NAMES = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

/** ISO dates mentioned as `YYYY-MM-DD`, `M/D/YYYY` or `Month D, YYYY`. */
function mentionedDates(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)) out.add(`${m[1]}-${m[2]}-${m[3]}`);
  for (const m of text.matchAll(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/g)) {
    out.add(`${m[3]}-${m[1]!.padStart(2, '0')}-${m[2]!.padStart(2, '0')}`);
  }
  for (const m of text.matchAll(/\b([A-Za-z]+)\.?\s+(\d{1,2}),\s*(\d{4})\b/g)) {
    const month = MONTH_NAMES.findIndex((name) => name.startsWith(m[1]!.toLowerCase()) && m[1]!.length >= 3);
    if (month >= 0) out.add(`${m[3]}-${String(month + 1).padStart(2, '0')}-${m[2]!.padStart(2, '0')}`);
  }
  return out;
}

function mentionedShareCounts(text: string): Set<number> {
  const out = new Set<number>();
  for (const m of text.matchAll(/(\d[\d,]*(?:\.\d+)?)\s+shares\b/gi)) out.add(Number(m[1]!.replace(/,/g, '')));
  return out;
}

function mentionedPrices(text: string): Set<number> {
  const out = new Set<number>();
  for (const m of text.matchAll(/\$\s?(\d[\d,]*(?:\.\d+)?)/g)) out.add(Number(m[1]!.replace(/,/g, '')));
  return out;
}

function remarksBindToLine(amendment: Form4FilingInput, tx: Form4TransactionInput): boolean {
  if (amendment.remarks === null) return false;
  if (amendment.transactions.length === 1) return true;
  const dates = mentionedDates(amendment.remarks);
  if (!dates.has(tx.transDate)) return false;
  // The remark's date must point at this line alone.
  return amendment.transactions.filter((other) => other.transDate === tx.transDate).length === 1;
}

/** Line-bound evidence: the line's footnotes, plus remarks only when they bind to this line. */
function lineEvidenceText(amendment: Form4FilingInput, tx: Form4TransactionInput): string | null {
  const parts = lineFootnotes(amendment, tx).map((note) => `${note.id}: ${note.text}`);
  if (remarksBindToLine(amendment, tx)) parts.push(`Remarks: ${amendment.remarks}`);
  return parts.length === 0 ? null : parts.join(' | ');
}

export type AmendmentCue = 'add' | 'correct' | 'conflict' | 'none';

export function classifyAmendmentWording(evidence: string | null): AmendmentCue {
  if (evidence === null) return 'none';
  const add = ADD_RE.test(evidence);
  const correct = CORRECT_RE.test(evidence);
  if (add && correct) return 'conflict';
  return add ? 'add' : correct ? 'correct' : 'none';
}

// ---------------------------------------------------------------------------
// Target matching (Phase A)
// ---------------------------------------------------------------------------

/** Items whose picked value was mentioned; null (no narrowing) when nothing mentioned matches. */
function narrow<T, V>(items: T[], values: ReadonlySet<V>, pick: (item: T) => V | null): T[] | null {
  const hit = items.filter((item) => {
    const value = pick(item);
    return value !== null && values.has(value);
  });
  return hit.length > 0 ? hit : null;
}

/** Candidate prior lines for a `correct` line, narrowed by explicit evidence then by line fields. */
function correctionCandidates(
  line: Form4TransactionInput,
  evidence: string,
  sPre: ReadonlyArray<Form4TransactionInput>,
  dateOfOrigSub: string | null,
): Form4TransactionInput[] {
  let candidates = sPre.filter((prior) => prior.transCode.toUpperCase() === line.transCode.toUpperCase());
  const allMentionedDates = mentionedDates(evidence);
  const nonOrigSubDates = new Set(allMentionedDates);
  if (dateOfOrigSub !== null) nonOrigSubDates.delete(dateOfOrigSub);
  const byNonOrigDate = narrow(candidates, nonOrigSubDates, (c) => c.transDate);
  if (byNonOrigDate) {
    candidates = byNonOrigDate;
  } else {
    const byLineDate = candidates.filter((c) => c.transDate === line.transDate);
    candidates = byLineDate.length > 0 ? byLineDate : (narrow(candidates, allMentionedDates, (c) => c.transDate) ?? []);
  }
  candidates = narrow(candidates, mentionedShareCounts(evidence), (c) => c.shares) ?? candidates;
  candidates = narrow(candidates, mentionedPrices(evidence), (c) => c.pricePerShare) ?? candidates;
  if (candidates.length > 1) candidates = candidates.filter((c) => c.directOrIndirect === line.directOrIndirect);
  if (candidates.length > 1) candidates = candidates.filter((c) => c.securityTitle === line.securityTitle);
  return candidates;
}

// ---------------------------------------------------------------------------
// Chain state and reconciliation
// ---------------------------------------------------------------------------

interface ActiveLine {
  tx: Form4TransactionInput;
  /** Original submission date this line belongs to (`filingDate` of a 4, `dateOfOrigSub` of a 4/A). */
  origDate: string | null;
  originalAccession: string | null;
}

/** Reconciles purchase lines by default. Other callers can supply the line codes they consume. */
export function reconcileForm4Amendments(
  filings: ReadonlyArray<Form4FilingInput>,
  includesLine: (line: Form4TransactionInput) => boolean = isPurchaseLine,
): ReconcileResult {
  const ordered = [...filings].sort(compareFilingChronology);
  const chains = new Map<string, { active: Map<string, ActiveLine>; originals: Form4FilingInput[] }>();
  const lines = new Map<string, LineReconciliation>();
  const records: Form4ReconciliationRecord[] = [];

  for (const filing of ordered) {
    const key = `${filing.issuerCik}|${ownerSetKey(filing)}`;
    const chain = chains.get(key) ?? { active: new Map<string, ActiveLine>(), originals: [] };
    chains.set(key, chain);
    const includedLines = filing.transactions.filter(includesLine);

    if (filing.formType === '4') {
      chain.originals.push(filing);
      for (const tx of includedLines) {
        chain.active.set(tx.lineId, { tx, origDate: filing.filingDate, originalAccession: filing.accession });
        lines.set(tx.lineId, { action: 'initial', targetLineId: null, note: null, supersededByAccession: null });
      }
      continue;
    }

    // ---- 4/A: frozen S_pre ------------------------------------------------
    const origDate = filing.dateOfOrigSub;
    const sPre =
      origDate === null ? [] : [...chain.active.values()].filter((line) => line.origDate === origDate).map((line) => line.tx);
    const originals = chain.originals.filter((o) => o.filingDate === origDate);
    const uniqueOriginal = originals.length === 1 ? originals[0]!.accession : null;
    const base = {
      amendmentAccession: filing.accession,
      issuerCik: filing.issuerCik,
      dateOfOrigSub: origDate,
      ownerSetKey: ownerSetKey(filing),
    };

    type Outcome = { tx: Form4TransactionInput; action: Form4ReconciliationAction; target: string | null; evidence: string | null; reason: string };
    const outcomes: Outcome[] = [];
    const corrections: Outcome[] = [];

    for (const tx of includedLines) {
      const evidence = lineEvidenceText(filing, tx);
      const cue = classifyAmendmentWording(evidence);
      if (cue === 'add') {
        outcomes.push({ tx, action: 'add', target: null, evidence, reason: 'Explicit omission/addition wording: line added to the original report.' });
      } else if (cue === 'correct') {
        const candidates = correctionCandidates(tx, evidence!, sPre, origDate);
        if (sPre.length === 0) {
          outcomes.push({ tx, action: 'withheld_ambiguous_amendment', target: null, evidence, reason: 'Correction wording, but no linked original line exists for this dateOfOrigSub and owner set.' });
        } else if (candidates.length !== 1) {
          outcomes.push({ tx, action: 'withheld_ambiguous_amendment', target: null, evidence, reason: `Correction wording matches ${candidates.length} prior lines; exactly one is required.` });
        } else {
          const outcome: Outcome = { tx, action: 'correct', target: candidates[0]!.lineId, evidence, reason: `Explicit correction wording replaces ${candidates[0]!.lineId}.` };
          corrections.push(outcome);
          outcomes.push(outcome);
        }
      } else {
        outcomes.push({
          tx,
          action: 'withheld_ambiguous_amendment',
          target: null,
          evidence,
          reason:
            cue === 'conflict'
              ? 'Line evidence has both addition and correction wording.'
              : 'No explicit addition or correction wording bound to this line; economic equality is not evidence.',
        });
      }
    }

    // ---- Phase A injectivity ---------------------------------------------
    const targetCounts = new Map<string, number>();
    for (const c of corrections) targetCounts.set(c.target!, (targetCounts.get(c.target!) ?? 0) + 1);
    for (const c of corrections) {
      if (targetCounts.get(c.target!)! > 1) {
        c.reason = `Non-injective correction: ${targetCounts.get(c.target!)} lines of this amendment target ${c.target}; none applied.`;
        c.action = 'withheld_ambiguous_amendment';
        c.target = null;
      }
    }

    // Capture each target's root before removing it. An addition can itself have unknown provenance.
    const resolved = outcomes.map((o) => ({
      ...o,
      originalAccession: o.target === null ? uniqueOriginal : chain.active.get(o.target)!.originalAccession,
    }));

    // ---- Phase B: atomic S_post ------------------------------------------
    for (const o of resolved) {
      if (o.action === 'correct') {
        chain.active.delete(o.target!);
        const prior = lines.get(o.target!);
        if (prior) lines.set(o.target!, { ...prior, supersededByAccession: filing.accession });
      }
    }
    for (const o of resolved) {
      if (o.action === 'correct' || o.action === 'add') {
        chain.active.set(o.tx.lineId, { tx: o.tx, origDate, originalAccession: o.originalAccession });
      }
      lines.set(o.tx.lineId, { action: o.action, targetLineId: o.target, note: o.reason, supersededByAccession: null });
      records.push({
        ...base,
        originalAccession: o.originalAccession,
        id: `${o.tx.lineId}:${o.action}`,
        amendmentLineId: o.tx.lineId,
        targetLineId: o.target,
        action: o.action,
        evidenceText: o.evidence,
        reason: o.reason,
      });
    }
  }

  records.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { lines, records };
}
