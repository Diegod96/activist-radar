/**
 * Form 13F manager-quarter reconciliation: the post-2023 scope filter, the single-precedence
 * 5-rule coverage transition, and the contiguous `0..m` amendment chain validator that walks the
 * chain and tracks which accessions contribute holdings.
 */
import type {
  Form13fCoverageStatus,
  Form13fFilingRawInput,
  Form13fSequenceStatus,
} from '../../shared/contracts.ts';
import { FORM13F_POST_2023_CUTOFF } from '../../sec/edgar-index.ts';
import { alike, copiesDisagree, readingsByPlace } from '../copies.ts';
import { periodToQuarterLabel } from './security-resolver.ts';

// ---------------------------------------------------------------------------
// Post-2023 scope
// ---------------------------------------------------------------------------

/** Out of v1 scope is what reports on, or was filed on, a day before the cutoff. */
const inScope = ({ periodOfReport, filingDate }: Form13fFilingRawInput): boolean =>
  periodOfReport >= FORM13F_POST_2023_CUTOFF && filingDate >= FORM13F_POST_2023_CUTOFF;

// ---------------------------------------------------------------------------
// Coverage transition
// ---------------------------------------------------------------------------

/**
 * Total, single-precedence coverage transition, applied filing by filing in chain order:
 * 1. confidential omission (`'Y'`, irreversible) → `partial_confidential_omitted`
 * 2. `13F NOTICE` → `notice_no_holdings`
 * 3. `13F COMBINATION REPORT` → `partial_combination_report` (before the null omission flag)
 * 4. holdings report with a null omission flag → `partial_omission_flag_null`
 * 5. holdings report with `'N'`: a full replacement (initial or `RESTATEMENT`) → `full_eligible`;
 *    `NEW HOLDINGS` appends and keeps the prior state.
 */
export function transitionCoverageStatus(
  prevState: Form13fCoverageStatus | null,
  filing: Pick<Form13fFilingRawInput, 'reportType' | 'amendmentType' | 'isConfidentialOmitted'>,
): Form13fCoverageStatus {
  if (prevState === 'partial_confidential_omitted' || filing.isConfidentialOmitted === 'Y') {
    return 'partial_confidential_omitted';
  }
  if (filing.reportType === '13F NOTICE') return 'notice_no_holdings';
  if (filing.reportType === '13F COMBINATION REPORT') return 'partial_combination_report';
  if (filing.isConfidentialOmitted === null) return 'partial_omission_flag_null';
  if (filing.amendmentType === null || filing.amendmentType === 'RESTATEMENT') return 'full_eligible';
  return prevState ?? 'full_eligible';
}

// ---------------------------------------------------------------------------
// Contiguous 0..m chain
// ---------------------------------------------------------------------------

interface ChainStep {
  filing: Form13fFilingRawInput;
  /** Normalized amendment number (null `amendmentNo` on an initial filing reads as 0); null when invalid. */
  amendmentNo: number | null;
  coverageAfter: Form13fCoverageStatus;
  /** Whether this filing's holdings are in the final contributing set. */
  contributing: boolean;
}

export interface ManagerQuarterChain {
  managerCik: string;
  managerName: string;
  periodOfReport: string;
  quarterLabel: string;
  sequenceStatus: Form13fSequenceStatus;
  /** Final coverage state; computed on a best-effort order when the chain is withheld. */
  coverageStatus: Form13fCoverageStatus;
  /** Ordered `0..m` (best-effort order when withheld). */
  steps: ChainStep[];
  /** Accessions whose holdings make up the quarter; empty when the chain is withheld. */
  contributingAccessions: string[];
  /** Why the chain was withheld, or null. */
  violation: string | null;
}

function isInitialForm(filing: Form13fFilingRawInput): boolean {
  return filing.formType === '13F-HR' || filing.formType === '13F-NT';
}

function normalizedAmendmentNo(filing: Form13fFilingRawInput): number | null {
  if (isInitialForm(filing)) return filing.amendmentNo ?? 0;
  return filing.amendmentNo !== null && Number.isInteger(filing.amendmentNo) && filing.amendmentNo >= 1
    ? filing.amendmentNo
    : null;
}

function acceptanceMs(filing: Form13fFilingRawInput): number {
  return Date.parse(filing.edgarAcceptanceTime);
}

/** Best-effort order: amendment number (invalid last), acceptance time, accession. */
function compareSteps(a: { filing: Form13fFilingRawInput; amendmentNo: number | null }, b: typeof a): number {
  const na = a.amendmentNo ?? Number.POSITIVE_INFINITY;
  const nb = b.amendmentNo ?? Number.POSITIVE_INFINITY;
  if (na !== nb) return na < nb ? -1 : 1;
  const ta = acceptanceMs(a.filing);
  const tb = acceptanceMs(b.filing);
  if (ta !== tb) return ta - tb;
  return a.filing.accessionNumber < b.filing.accessionNumber ? -1 : a.filing.accessionNumber > b.filing.accessionNumber ? 1 : 0;
}

function chainViolation(ordered: Array<{ filing: Form13fFilingRawInput; amendmentNo: number | null }>): string | null {
  const initials = ordered.filter((s) => isInitialForm(s.filing));
  if (initials.length !== 1) return `expected exactly 1 initial filing, found ${initials.length}`;
  const initial = initials[0]!;
  if (initial.filing.amendmentType !== null) return `initial ${initial.filing.accessionNumber} has an amendmentType`;
  if (initial.amendmentNo !== 0) return `initial ${initial.filing.accessionNumber} has amendmentNo ${initial.amendmentNo}`;
  for (const step of ordered) {
    if (step.amendmentNo === null) return `amendment ${step.filing.accessionNumber} lacks an integer amendmentNo >= 1`;
    if (
      !isInitialForm(step.filing) &&
      (step.filing.formType === '13F-HR/A' || isHoldingsReport(step.filing)) &&
      step.filing.amendmentType === null
    ) {
      return `holdings amendment ${step.filing.accessionNumber} lacks an amendmentType`;
    }
  }
  for (let k = 0; k < ordered.length; k++) {
    if (ordered[k]!.amendmentNo !== k) {
      return `amendment numbers are not a contiguous 0..${ordered.length - 1} chain (position ${k} has ${ordered[k]!.amendmentNo})`;
    }
  }
  for (let k = 1; k < ordered.length; k++) {
    const prev = acceptanceMs(ordered[k - 1]!.filing);
    const cur = acceptanceMs(ordered[k]!.filing);
    if (!Number.isFinite(prev) || !Number.isFinite(cur) || cur < prev) {
      return `amendment ${ordered[k]!.filing.accessionNumber} was accepted before amendment ${k - 1}`;
    }
  }
  return null;
}

function isHoldingsReport(filing: Form13fFilingRawInput): boolean {
  return filing.reportType === '13F HOLDINGS REPORT';
}

/**
 * Groups filings by `(managerCik, periodOfReport)`, validates each group as an unbroken
 * `0..m` amendment chain (exactly one initial with `amendmentNo` 0, distinct integers, acceptance
 * times non-decreasing in amendment order) and walks it applying `transitionCoverageStatus`.
 *
 * Contributing set: an initial holdings report starts `[#0]` (a notice or combination report
 * starts `[]`); `RESTATEMENT` (or a null type) resets it to `[k]`; `NEW HOLDINGS` appends `k`.
 * Notices and combination reports never add holdings. When copies of a filing disagree, the quarter is verified only if
 * every choice of them verifies the same. Output is sorted by manager, then period.
 */
export function reconcileManagerQuarterChain(filings: ReadonlyArray<Form13fFilingRawInput>): ManagerQuarterChain[] {
  const quarters = readingsByPlace(filings, ({ accessionNumber }) => accessionNumber, (filing) => (inScope(filing) ? `${filing.managerCik}|${filing.periodOfReport}` : null));
  return [...quarters.keys()].sort().map((key) => {
    const { readings, disputed, complete } = quarters.get(key)!;
    const chains = readings.map((reading) => (reading.length === 0 ? null : readChain(reading)));
    const shown = chains.find((chain) => chain !== null)!;
    if (disputed.length === 0 || (complete && alike(chains.map((chain) => chain && verifiedClaims(chain))))) return shown;
    return {
      ...shown, sequenceStatus: 'withheld_missing_or_ambiguous_amendment_chain', contributingAccessions: [], violation: copiesDisagree(disputed),
      steps: shown.steps.map((step) => ({ ...step, contributing: false })),
    };
  });
}

/** Everything that a verified quarter is worked out from. Nothing reads who decides about a holding. */
const verifiedClaims = ({ sequenceStatus, coverageStatus, managerName, steps }: ManagerQuarterChain) => (sequenceStatus !== 'verified' ? null
  : [coverageStatus, managerName, steps.at(-1)!.filing.edgarAcceptanceTime, steps.flatMap(({ contributing, filing }) => (contributing
    ? [{ ...filing, holdings: filing.holdings.map(({ investmentDiscretion: _, ...holding }) => holding) }] : []))]);

/** The chain of one quarter from one copy of each filing. */
function readChain(group: ReadonlyArray<Form13fFilingRawInput>): ManagerQuarterChain {
  const ordered = group.map((filing) => ({ filing, amendmentNo: normalizedAmendmentNo(filing) })).sort(compareSteps);
  const violation = chainViolation(ordered);

  let coverage: Form13fCoverageStatus | null = null;
  let contributing: string[] = [];
  const coverageAfter: Form13fCoverageStatus[] = [];
  for (const { filing } of ordered) {
    coverage = transitionCoverageStatus(coverage, filing);
    coverageAfter.push(coverage);
    const holdings = isHoldingsReport(filing);
    if (isInitialForm(filing) || filing.amendmentType === null || filing.amendmentType === 'RESTATEMENT') {
      contributing = holdings ? [filing.accessionNumber] : [];
    } else if (holdings) {
      contributing = [...contributing, filing.accessionNumber];
    }
  }
  if (violation !== null) contributing = [];
  const contributingSet = new Set(contributing);
  const latest = ordered[ordered.length - 1]!.filing;

  return {
    managerCik: latest.managerCik,
    managerName: latest.managerName,
    periodOfReport: latest.periodOfReport,
    quarterLabel: periodToQuarterLabel(latest.periodOfReport),
    sequenceStatus: violation === null ? 'verified' : 'withheld_missing_or_ambiguous_amendment_chain',
    coverageStatus: coverage!,
    steps: ordered.map((step, i) => ({
      filing: step.filing,
      amendmentNo: step.amendmentNo,
      coverageAfter: coverageAfter[i]!,
      contributing: contributingSet.has(step.filing.accessionNumber),
    })),
    contributingAccessions: contributing,
    violation,
  };
}

/** Uses the same filing scope for seed holdings and full-universe issuer and pricing evidence. */
export function scope13fFilings(filings: ReadonlyArray<Form13fFilingRawInput>) {
  const chains = reconcileManagerQuarterChain(filings);
  const shown = new Set(chains.flatMap(({ steps }) => steps.map(({ filing }) => filing)));
  const contributing = chains.flatMap((chain) => chain.steps.flatMap((step) => step.contributing ? [step.filing] : []));
  return { included: filings.filter((filing) => shown.has(filing)), excluded: filings.filter((filing) => !inScope(filing)), chains, contributing };
}
