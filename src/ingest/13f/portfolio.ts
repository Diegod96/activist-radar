/**
 * Deterministic Form 13F portfolio analytics: the six-condition eligibility gate, conviction
 * scores, two-quarter split-adjusted deltas and pairwise manager overlap. All arithmetic happens
 * here in TypeScript; nothing is inferred by an LLM.
 *
 * Inputs are the per-manager-quarter rows produced by the 13F ingestion gates (raw CUSIPs are
 * already resolved to `securityId`). Every output object is validated against the published
 * Zod schemas, which carry no `cusip` field.
 *
 * Pipeline per manager-quarter: keep non-option share rows → aggregate per positionKey → pin the
 * denominator and N across ALL of them (before any Common Stock Only view) → gate → score and
 * rank. Then deltas compare `q-1 → q` when both quarters are verified, and overlap edges join
 * verified managers on mapped, currently held securities.
 */
import { COPIES_DISAGREE } from '../copies.ts';
import {
  Form13fFilingAuditSchema,
  Form13fManagerSummarySchema,
  Form13fOverlapEdgeSummarySchema,
  Form13fPositionSchema,
  type Form13fCoverageStatus,
  type Form13fDenominatorStatus,
  type Form13fFilingAudit,
  type Form13fManagerSummary,
  type Form13fOverlapEdgeSummary,
  type Form13fPortfolioStatus,
  type Form13fPosition,
  type Form13fQuarterLabel,
  type Form13fSecurityMappingSource,
  type Form13fSecurityType,
  type Form13fSequenceStatus,
  type Form13fSharedHolding,
  type Form13fSplitEventInput,
  type Form13fUnitStatus,
} from '../../shared/contracts.ts';

/**
 * One INFOTABLE row of a contributing filing after security resolution and unit normalization.
 * Produced by `evaluate13fBundle` (gates.ts) and consumed here. Non-option share rows
 * (`putCall === null && sshPrnamtType === 'SH'`) carry `positionKey === securityId`, so the same
 * security matches across `q-1 → q`; other rows use `securityId|sshPrnamtType|putCall`.
 */
export interface EvaluatedHoldingRow {
  positionKey: string;
  securityId: string;
  mapped: boolean;
  issuerCik: string | null;
  ticker: string | null;
  issuerName: string;
  securityType: Form13fSecurityType;
  /** Resolver tier that produced `securityId` (set by the gates; optional for hand-built rows). */
  source?: Form13fSecurityMappingSource;
  sshPrnamt: number;
  sshPrnamtType: string;
  putCall: 'Put' | 'Call' | null;
  /** Exact integer micro-USD (`value * unitMultiplier * 1e6`) for IEEE-754-safe tie-breaking. */
  normalizedValueExact: bigint;
  normalizedValueUsd: number;
  /** Filing the row came from (set by the gates; optional for hand-built rows). */
  accessionNumber?: string;
  sourceUrl: string;
}

export interface EvaluatedManagerQuarter {
  managerCik: string;
  managerName: string;
  periodOfReport: string;
  quarterLabel: Form13fQuarterLabel;
  coverageStatus: Form13fCoverageStatus;
  sequenceStatus: Form13fSequenceStatus;
  /** Why the amendment chain was withheld. */
  violation?: string | null;
  /** Chain-ordered (`0..m`) filing audits with both gate statuses. */
  filings: Form13fFilingAudit[];
  /**
   * Rows of contributing filings whose unit scale verified (rows with an invalid value are
   * skipped; the filing's `denominatorStatus` records that).
   */
  contributingHoldings: EvaluatedHoldingRow[];
}

/** Canonical `positionKey` for a resolved row (see {@link EvaluatedHoldingRow}). */
export function holdingPositionKey(securityId: string, sshPrnamtType: string, putCall: 'Put' | 'Call' | null): string {
  return putCall === null && sshPrnamtType === 'SH' ? securityId : `${securityId}|${sshPrnamtType}|${putCall ?? 'NONE'}`;
}

export interface Computed13fCohort {
  /** Sorted by quarterLabel ASC, managerCik ASC. */
  managers: Form13fManagerSummary[];
  /** Keyed by {@link managerQuarterKey}; current positions in conviction-rank order, then exited rows. */
  positionsByManagerQuarter: Map<string, Form13fPosition[]>;
  /** Every quarter's edges over all mapped shared holdings (quarter ASC, then edge order). */
  edgesAll: Form13fOverlapEdgeSummary[];
  /** Same, restricted to `common_stock` shared holdings with pinned weights and scores. */
  edgesCommonStock: Form13fOverlapEdgeSummary[];
  filingsByManagerQuarter: Map<string, Form13fFilingAudit[]>;
}

const VERIFIED_UNIT_STATUSES: ReadonlySet<Form13fUnitStatus> = new Set([
  'verified_anchored_1x',
  'verified_anchored_1000x',
  'verified_low_anchor_1x',
]);

const RECONCILED_DENOM_STATUSES: ReadonlySet<Form13fDenominatorStatus> = new Set([
  'reconciled',
  'reconciled_empty',
  'reconciled_zero_value_nonempty',
]);

/** A portfolio whose unmapped non-option share value exceeds this percentage is withheld. */
export const MAX_UNMAPPED_WEIGHT_PCT = 5.0;

const WITHHELD_REASONS: Record<Exclude<Form13fPortfolioStatus, 'verified'>, string> = {
  withheld_coverage:
    'Coverage is incomplete (confidential treatment omitted holdings, notice-only, combination report or missing omission flag).',
  withheld_missing_or_ambiguous_amendment_chain: 'The 13F-HR/A amendment chain for this quarter is missing or ambiguous.',
  withheld_unit_scale: 'Reported values could not be anchored to a verified dollar scale (1x vs 1000x).',
  withheld_denominator: 'Reported rows do not reconcile with the summary page entry count or value total.',
  withheld_zero_denominator: 'The reported non-option share value is zero, so portfolio weights are undefined.',
  withheld_high_unmapped_weight: `More than ${MAX_UNMAPPED_WEIGHT_PCT.toFixed(1)}% of the reported non-option share value could not be mapped to an issuer.`,
};

export function managerQuarterKey(managerCik: string, quarterLabel: string): string {
  return `${managerCik}:${quarterLabel}`;
}

/** `2026Q3 → 2026Q2`, `2026Q1 → 2025Q4`. */
export function prevQuarter(quarterLabel: Form13fQuarterLabel): Form13fQuarterLabel {
  const match = /^(\d{4})Q([1-4])$/.exec(quarterLabel);
  if (!match) throw new Error(`invalid quarter label: ${quarterLabel}`);
  const year = Number(match[1]);
  const q = Number(match[2]);
  return q === 1 ? `${year - 1}Q4` : `${year}Q${q - 1}`;
}

/** Round to one decimal place (basis points), normalizing `-0` to `0`. */
export function round1(x: number): number {
  const r = Math.round(x * 10) / 10;
  return r === 0 ? 0 : r;
}

/** `100 · (0.65·√w + 0.35·clamp((w·N − 1)/4, 0, 1))`, with the overweight leg pinned to 1 when N = 1. */
export function convictionScore(w: number, positionCountN: number): number {
  const overweightLeg = positionCountN === 1 ? 1.0 : Math.min(1.0, Math.max(0.0, (w * positionCountN - 1.0) / 4.0));
  return 100.0 * (0.65 * Math.sqrt(w) + 0.35 * overweightLeg);
}

// ---------------------------------------------------------------------------
// Internal per-manager-quarter state
// ---------------------------------------------------------------------------

interface AggregatedPosition {
  positionKey: string;
  securityId: string;
  mapped: boolean;
  issuerCik: string | null;
  ticker: string | null;
  issuerName: string;
  securityType: Form13fSecurityType;
  shares: number;
  normalizedValueExact: bigint;
  normalizedValueUsd: number;
  latestSourceUrl: string;
  /** Set for verified portfolios only. */
  w: number | null;
  convictionScoreRaw: number | null;
  convictionRank: number | null;
}

interface EvaluatedPortfolio {
  input: EvaluatedManagerQuarter;
  status: Form13fPortfolioStatus;
  reportedNonOptionShareValue: number;
  positionCountN: number;
  unmappedWeightPct: number;
  latestAcceptanceTime: string;
  latestSourceUrl: string;
  /** Verified: conviction-rank order. Withheld: normalizedValueExact DESC, securityId ASC. */
  positions: AggregatedPosition[];
  bySecurityId: Map<string, AggregatedPosition>;
}

function compareBigintDesc(a: bigint, b: bigint): number {
  return a > b ? -1 : a < b ? 1 : 0;
}

function compareStringAsc(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isNonOptionShareRow(row: EvaluatedHoldingRow): boolean {
  return row.putCall === null && row.sshPrnamtType === 'SH';
}

/** Latest filing by acceptance time (ties: later accession), preferring contributing filings. */
function latestFiling(filings: Form13fFilingAudit[]): Form13fFilingAudit | null {
  const pool = filings.some((f) => f.contributing) ? filings.filter((f) => f.contributing) : filings;
  let best: Form13fFilingAudit | null = null;
  for (const f of pool) {
    if (!best) {
      best = f;
      continue;
    }
    const diff = Date.parse(f.edgarAcceptanceTime) - Date.parse(best.edgarAcceptanceTime);
    if (diff > 0 || (diff === 0 && f.accessionNumber > best.accessionNumber)) best = f;
  }
  return best;
}

function aggregatePositions(mq: EvaluatedManagerQuarter): AggregatedPosition[] {
  const acceptanceByUrl = new Map<string, number>();
  for (const f of mq.filings) {
    if (!f.contributing) continue;
    const t = Date.parse(f.edgarAcceptanceTime);
    acceptanceByUrl.set(f.sourceUrl, Math.max(t, acceptanceByUrl.get(f.sourceUrl) ?? Number.NEGATIVE_INFINITY));
  }

  const byKey = new Map<string, AggregatedPosition & { latestAcceptance: number }>();
  const keyBySecurityId = new Map<string, string>();
  for (const row of mq.contributingHoldings) {
    if (!isNonOptionShareRow(row)) continue;
    const rowAcceptance = acceptanceByUrl.get(row.sourceUrl) ?? Number.NEGATIVE_INFINITY;
    const existing = byKey.get(row.positionKey);
    if (!existing) {
      const otherKey = keyBySecurityId.get(row.securityId);
      if (otherKey !== undefined && otherKey !== row.positionKey) {
        throw new Error(
          `13F ${managerQuarterKey(mq.managerCik, mq.quarterLabel)}: securityId ${row.securityId} appears under two position keys`,
        );
      }
      keyBySecurityId.set(row.securityId, row.positionKey);
      byKey.set(row.positionKey, {
        positionKey: row.positionKey,
        securityId: row.securityId,
        mapped: row.mapped,
        issuerCik: row.issuerCik,
        ticker: row.ticker,
        issuerName: row.issuerName,
        securityType: row.securityType,
        shares: row.sshPrnamt,
        normalizedValueExact: row.normalizedValueExact,
        normalizedValueUsd: row.normalizedValueUsd,
        latestSourceUrl: row.sourceUrl,
        latestAcceptance: rowAcceptance,
        w: null,
        convictionScoreRaw: null,
        convictionRank: null,
      });
      continue;
    }
    if (existing.securityId !== row.securityId) {
      throw new Error(
        `13F ${managerQuarterKey(mq.managerCik, mq.quarterLabel)}: position key ${row.positionKey} maps to two securityIds`,
      );
    }
    existing.shares += row.sshPrnamt;
    existing.normalizedValueExact += row.normalizedValueExact;
    existing.normalizedValueUsd += row.normalizedValueUsd;
    if (rowAcceptance > existing.latestAcceptance) {
      existing.latestAcceptance = rowAcceptance;
      existing.latestSourceUrl = row.sourceUrl;
    }
  }

  // Deterministic summation order regardless of input row order.
  return [...byKey.values()]
    .sort((a, b) => compareStringAsc(a.positionKey, b.positionKey))
    .map(({ latestAcceptance: _ignored, ...position }) => position);
}

function gatePortfolio(
  mq: EvaluatedManagerQuarter,
  reportedNonOptionShareValue: number,
  unmappedWeightPct: number,
): Form13fPortfolioStatus {
  const contributingFilings = mq.filings.filter((f) => f.contributing);
  if (mq.coverageStatus !== 'full_eligible') return 'withheld_coverage';
  if (mq.sequenceStatus !== 'verified') return 'withheld_missing_or_ambiguous_amendment_chain';
  if (contributingFilings.length === 0 || contributingFilings.some((f) => !VERIFIED_UNIT_STATUSES.has(f.unitStatus))) {
    return 'withheld_unit_scale';
  }
  if (contributingFilings.some((f) => !RECONCILED_DENOM_STATUSES.has(f.denominatorStatus))) return 'withheld_denominator';
  if (reportedNonOptionShareValue <= 0) return 'withheld_zero_denominator';
  if (unmappedWeightPct > MAX_UNMAPPED_WEIGHT_PCT) return 'withheld_high_unmapped_weight';
  return 'verified';
}

function evaluatePortfolio(mq: EvaluatedManagerQuarter): EvaluatedPortfolio {
  const positions = aggregatePositions(mq);

  // Step B: pin the denominator and N across ALL non-option share positions.
  let reportedNonOptionShareValue = 0;
  let unmappedValueUsd = 0;
  for (const p of positions) {
    reportedNonOptionShareValue += p.normalizedValueUsd;
    if (!p.mapped) unmappedValueUsd += p.normalizedValueUsd;
  }
  const positionCountN = positions.length;
  const unmappedWeightPct =
    reportedNonOptionShareValue > 0 ? Math.min(100, (unmappedValueUsd / reportedNonOptionShareValue) * 100) : 0;

  // Step C: six-condition gate.
  const status = gatePortfolio(mq, reportedNonOptionShareValue, unmappedWeightPct);

  if (status === 'verified') {
    // Step D: conviction score and exact-value tie-breaking.
    for (const p of positions) {
      p.w = p.normalizedValueUsd / reportedNonOptionShareValue;
      p.convictionScoreRaw = convictionScore(p.w, positionCountN);
    }
    positions.sort(
      (a, b) =>
        (b.convictionScoreRaw as number) - (a.convictionScoreRaw as number) ||
        compareBigintDesc(a.normalizedValueExact, b.normalizedValueExact) ||
        compareStringAsc(a.securityId, b.securityId),
    );
    positions.forEach((p, i) => {
      p.convictionRank = i + 1;
    });
  } else {
    positions.sort(
      (a, b) => compareBigintDesc(a.normalizedValueExact, b.normalizedValueExact) || compareStringAsc(a.securityId, b.securityId),
    );
  }

  const latest = latestFiling(mq.filings);
  const latestSourceUrl = latest?.sourceUrl ?? mq.contributingHoldings[0]?.sourceUrl;
  if (!latest || !latestSourceUrl) {
    throw new Error(`13F ${managerQuarterKey(mq.managerCik, mq.quarterLabel)}: no filings to source the manager-quarter`);
  }

  return {
    input: mq,
    status,
    reportedNonOptionShareValue,
    positionCountN,
    unmappedWeightPct,
    latestAcceptanceTime: latest.edgarAcceptanceTime,
    latestSourceUrl,
    positions,
    bySecurityId: new Map(positions.map((p) => [p.securityId, p])),
  };
}

// ---------------------------------------------------------------------------
// Steps E (deltas) and output assembly
// ---------------------------------------------------------------------------

function buildPositions(
  current: EvaluatedPortfolio,
  prior: EvaluatedPortfolio | undefined,
  priorQuarter: Form13fQuarterLabel,
  splitIndex: Map<string, Form13fSplitEventInput>,
): Form13fPosition[] {
  const mq = current.input;
  const verified = current.status === 'verified';
  const comparisonPriorQuarter = prior ? prior.input.quarterLabel : priorQuarter;
  const deltasComputable = verified && prior !== undefined && prior.status === 'verified';

  const out: Form13fPosition[] = current.positions.map((p) => {
    const base = {
      positionKey: p.positionKey,
      securityId: p.securityId,
      mapped: p.mapped,
      issuerCik: p.issuerCik,
      ticker: p.ticker,
      issuerName: p.issuerName,
      securityType: p.securityType,
      // Reported share counts are scale-independent; dollar figures are withheld with the portfolio.
      shares: p.shares,
      normalizedValueUsd: verified ? p.normalizedValueUsd : null,
      weightPct: verified ? Math.min(100, (p.w as number) * 100) : null,
      pinnedDenominatorUsd: verified ? current.reportedNonOptionShareValue : null,
      pinnedPositionCountN: verified ? current.positionCountN : null,
      convictionScoreRaw: p.convictionScoreRaw,
      convictionRank: p.convictionRank,
      comparisonPriorQuarter,
      latestSourceUrl: p.latestSourceUrl,
    };

    if (!deltasComputable) {
      return {
        ...base,
        deltaStatus: 'withheld_missing_or_partial_prior',
        shareDeltaPct: null,
        weightDeltaBps: null,
        splitFactorApplied: null,
      };
    }

    const wq = p.w as number;
    const prev = prior.bySecurityId.get(p.securityId);
    if (!prev) {
      return { ...base, deltaStatus: 'new_position', shareDeltaPct: null, weightDeltaBps: round1(wq * 10000), splitFactorApplied: null };
    }

    const weightDeltaBps = round1((wq - (prev.w as number)) * 10000);
    const event = splitIndex.get(splitKey(p.securityId, priorQuarter, mq.quarterLabel));
    if (event?.status === 'weak_consensus') {
      return { ...base, deltaStatus: 'withheld_weak_split_consensus', shareDeltaPct: null, weightDeltaBps, splitFactorApplied: null };
    }
    const splitFactor = event?.splitFactor ?? 1.0;
    const shareDeltaPct = prev.shares > 0 ? (100.0 * (p.shares / splitFactor - prev.shares)) / prev.shares : null;
    return { ...base, deltaStatus: 'held', shareDeltaPct, weightDeltaBps, splitFactorApplied: splitFactor };
  });

  if (deltasComputable) {
    const exited = prior.positions
      .filter((prev) => !current.bySecurityId.has(prev.securityId))
      .sort((a, b) => (b.w as number) - (a.w as number) || compareStringAsc(a.securityId, b.securityId));
    for (const prev of exited) {
      out.push({
        positionKey: `${mq.managerCik}:${mq.quarterLabel}:${prev.securityId}`,
        securityId: prev.securityId,
        mapped: prev.mapped,
        issuerCik: prev.issuerCik,
        ticker: prev.ticker,
        issuerName: prev.issuerName,
        securityType: prev.securityType,
        shares: 0,
        normalizedValueUsd: 0,
        weightPct: 0,
        pinnedDenominatorUsd: current.reportedNonOptionShareValue,
        pinnedPositionCountN: current.positionCountN,
        convictionScoreRaw: null,
        convictionRank: null,
        deltaStatus: 'exited',
        shareDeltaPct: -100.0,
        weightDeltaBps: round1(-(prev.w as number) * 10000),
        splitFactorApplied: null,
        comparisonPriorQuarter: priorQuarter,
        latestSourceUrl: prev.latestSourceUrl,
      });
    }
  }

  return out.map((p) => Form13fPositionSchema.parse(p));
}

function buildManagerSummary(current: EvaluatedPortfolio, prior: EvaluatedPortfolio | undefined, priorQuarter: string): Form13fManagerSummary {
  const mq = current.input;
  const verified = current.status === 'verified';
  const showUnmapped = verified || current.status === 'withheld_high_unmapped_weight';
  return Form13fManagerSummarySchema.parse({
    managerCik: mq.managerCik,
    managerName: mq.managerName,
    periodOfReport: mq.periodOfReport,
    quarterLabel: mq.quarterLabel,
    status: current.status,
    coverageStatus: mq.coverageStatus,
    sequenceStatus: mq.sequenceStatus,
    reportedNonOptionShareValue: verified ? current.reportedNonOptionShareValue : null,
    positionCountN: verified ? current.positionCountN : null,
    mappedPositionCount: current.positions.filter((p) => p.mapped).length,
    unmappedWeightPct: showUnmapped ? current.unmappedWeightPct : null,
    latestAcceptanceTime: current.latestAcceptanceTime,
    latestSourceUrl: current.latestSourceUrl,
    priorQuarterLabel: prior ? prior.input.quarterLabel : priorQuarter,
    priorStatus: prior ? prior.status : null,
    withheldReason: current.status === 'verified' ? null : [WITHHELD_REASONS[current.status], ...(COPIES_DISAGREE.exec(mq.violation ?? '') ?? [])].join(' '),
  });
}

function splitKey(securityId: string, fromQuarter: string, toQuarter: string): string {
  return `${securityId}|${fromQuarter}|${toQuarter}`;
}

// ---------------------------------------------------------------------------
// Step F: pairwise overlap
// ---------------------------------------------------------------------------

function isCurrentlyHeld(p: Form13fPosition): boolean {
  return p.mapped && p.deltaStatus !== 'exited' && p.weightPct !== null && p.weightPct > 0;
}

/**
 * Pairwise overlap edges among verified managers in `quarterLabel`. `overlapPct` is the sum of
 * `min(wA, wB)` over mapped, currently held securities both managers hold. With
 * `commonStockOnly`, only `common_stock` holdings count, but every weight and conviction score
 * stays pinned to the full-portfolio denominator and N.
 */
export function computeOverlapEdges(
  managers: Form13fManagerSummary[],
  positionsByManagerQuarter: Map<string, Form13fPosition[]>,
  quarterLabel: Form13fQuarterLabel,
  commonStockOnly: boolean,
): Form13fOverlapEdgeSummary[] {
  const eligible = managers
    .filter((m) => m.quarterLabel === quarterLabel && m.status === 'verified')
    .sort((a, b) => compareStringAsc(a.managerCik, b.managerCik));

  const heldByManager = new Map<string, Map<string, Form13fPosition>>();
  for (const m of eligible) {
    const held = new Map<string, Form13fPosition>();
    for (const p of positionsByManagerQuarter.get(managerQuarterKey(m.managerCik, quarterLabel)) ?? []) {
      if (!isCurrentlyHeld(p)) continue;
      if (commonStockOnly && p.securityType !== 'common_stock') continue;
      held.set(p.securityId, p);
    }
    heldByManager.set(m.managerCik, held);
  }

  const edges: Form13fOverlapEdgeSummary[] = [];
  for (let i = 0; i < eligible.length; i += 1) {
    for (let j = i + 1; j < eligible.length; j += 1) {
      const a = eligible[i] as Form13fManagerSummary;
      const b = eligible[j] as Form13fManagerSummary;
      if (a.managerCik === b.managerCik) continue;
      const heldA = heldByManager.get(a.managerCik) as Map<string, Form13fPosition>;
      const heldB = heldByManager.get(b.managerCik) as Map<string, Form13fPosition>;

      const shared: Form13fSharedHolding[] = [];
      for (const [securityId, pa] of heldA) {
        const pb = heldB.get(securityId);
        if (!pb) continue;
        const wa = pa.weightPct as number;
        const wb = pb.weightPct as number;
        shared.push({
          securityId,
          issuerCik: pa.issuerCik,
          ticker: pa.ticker,
          issuerName: pa.issuerName,
          securityType: pa.securityType,
          managerAWeightPct: wa,
          managerBWeightPct: wb,
          minWeightPct: Math.min(wa, wb),
          managerAConvictionScore: pa.convictionScoreRaw as number,
          managerBConvictionScore: pb.convictionScoreRaw as number,
          managerADeltaStatus: pa.deltaStatus,
          managerAShareDeltaPct: pa.shareDeltaPct,
          managerAWeightDeltaBps: pa.weightDeltaBps,
          managerBDeltaStatus: pb.deltaStatus,
          managerBShareDeltaPct: pb.shareDeltaPct,
          managerBWeightDeltaBps: pb.weightDeltaBps,
        });
      }
      shared.sort((x, y) => y.minWeightPct - x.minWeightPct || compareStringAsc(x.securityId, y.securityId));

      let overlapPct = 0;
      for (const s of shared) overlapPct += s.minWeightPct;
      overlapPct = Math.min(100, overlapPct);
      if (shared.length === 0 || overlapPct <= 0) continue;

      edges.push(
        Form13fOverlapEdgeSummarySchema.parse({
          edgeId: `${quarterLabel}:${a.managerCik}:${b.managerCik}`,
          periodOfReport: a.periodOfReport,
          quarterLabel,
          managerACik: a.managerCik,
          managerAName: a.managerName,
          managerBCik: b.managerCik,
          managerBName: b.managerName,
          overlapPct,
          sharedHoldingCount: shared.length,
          sharedHoldings: shared,
          managerADenominatorUsd: a.reportedNonOptionShareValue,
          managerBDenominatorUsd: b.reportedNonOptionShareValue,
          managerAPositionCountN: a.positionCountN,
          managerBPositionCountN: b.positionCountN,
          managerASourceUrl: a.latestSourceUrl,
          managerBSourceUrl: b.latestSourceUrl,
        }),
      );
    }
  }

  return edges.sort(
    (x, y) =>
      y.overlapPct - x.overlapPct || y.sharedHoldingCount - x.sharedHoldingCount || compareStringAsc(x.edgeId, y.edgeId),
  );
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export function compute13fCohortAnalytics(
  managerQuarters: EvaluatedManagerQuarter[],
  splitEvents: Form13fSplitEventInput[] = [],
): Computed13fCohort {
  const portfolios = new Map<string, EvaluatedPortfolio>();
  for (const mq of managerQuarters) {
    const key = managerQuarterKey(mq.managerCik, mq.quarterLabel);
    if (portfolios.has(key)) throw new Error(`13F ${key}: duplicate manager-quarter input`);
    portfolios.set(key, evaluatePortfolio(mq));
  }

  const splitIndex = new Map<string, Form13fSplitEventInput>();
  for (const event of splitEvents) {
    const key = splitKey(event.securityId, event.fromQuarter, event.toQuarter);
    const existing = splitIndex.get(key);
    // Conflicting duplicate events degrade to weak consensus rather than picking one silently.
    if (existing && (existing.status !== event.status || existing.splitFactor !== event.splitFactor)) {
      splitIndex.set(key, { ...existing, status: 'weak_consensus' });
    } else if (!existing) {
      splitIndex.set(key, event);
    }
  }

  const orderedKeys = [...portfolios.keys()].sort((ka, kb) => {
    const a = (portfolios.get(ka) as EvaluatedPortfolio).input;
    const b = (portfolios.get(kb) as EvaluatedPortfolio).input;
    return compareStringAsc(a.quarterLabel, b.quarterLabel) || compareStringAsc(a.managerCik, b.managerCik);
  });

  const managers: Form13fManagerSummary[] = [];
  const positionsByManagerQuarter = new Map<string, Form13fPosition[]>();
  const filingsByManagerQuarter = new Map<string, Form13fFilingAudit[]>();
  const quarters = new Set<Form13fQuarterLabel>();

  for (const key of orderedKeys) {
    const current = portfolios.get(key) as EvaluatedPortfolio;
    const mq = current.input;
    const priorQuarter = prevQuarter(mq.quarterLabel);
    const prior = portfolios.get(managerQuarterKey(mq.managerCik, priorQuarter));
    managers.push(buildManagerSummary(current, prior, priorQuarter));
    positionsByManagerQuarter.set(key, buildPositions(current, prior, priorQuarter, splitIndex));
    filingsByManagerQuarter.set(
      key,
      mq.filings.map((f) => Form13fFilingAuditSchema.parse(f)),
    );
    quarters.add(mq.quarterLabel);
  }

  const edgesAll: Form13fOverlapEdgeSummary[] = [];
  const edgesCommonStock: Form13fOverlapEdgeSummary[] = [];
  for (const quarter of [...quarters].sort(compareStringAsc)) {
    edgesAll.push(...computeOverlapEdges(managers, positionsByManagerQuarter, quarter, false));
    edgesCommonStock.push(...computeOverlapEdges(managers, positionsByManagerQuarter, quarter, true));
  }

  return { managers, positionsByManagerQuarter, edgesAll, edgesCommonStock, filingsByManagerQuarter };
}
