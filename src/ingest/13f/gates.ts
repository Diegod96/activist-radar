/**
 * Form 13F value gates, all deterministic (no LLM math):
 *
 * - Gate B (denominator): INFOTABLE rows must be valid and reconcile with the summary page totals.
 * - Reference prices `P_ref(securityId, quarter)`: Form 4 open-market `P`/`S` trades within ±30
 *   days of the period end (primary), else a full-universe peer price implied by filings that
 *   Gate A anchored on primary prices.
 * - Gate A (unit scale): per-security `(value / shares) / P_ref` ratios decide whether `VALUE` is
 *   in dollars (`1x`) or thousands (`1000x`), with a cross-band veto.
 *
 * Gates A and B are decoupled: each filing carries both statuses independently.
 */
import type { z } from 'zod';
import {
  Form13fBundleInputSchema,
  type Form13fBundleInput,
  type Form13fDenominatorStatus,
  type Form13fFilingAudit,
  type Form13fFilingRawInput,
  type Form13fForm4PriceAnchorInput,
  type Form13fReferencePriceSource,
  type Form13fSplitEventInput,
  type Form13fUnitStatus,
} from '../../shared/contracts.ts';
import type { CompanyTickerEntry } from './bulk-tsv-parser.ts';
import type { IssuerEvidenceInputs } from './issuer-evidence.ts';
import { scope13fFilings } from './coverage-chain.ts';
import { holdingPositionKey, type EvaluatedHoldingRow, type EvaluatedManagerQuarter } from './portfolio.ts';
import { periodToQuarterLabel, SecurityResolver, type ResolvedSecurity } from './security-resolver.ts';
import { harvestForm4PriceAnchors, type Form4PriceTrade } from './form4-price-anchors.ts';
import { PriceAnchorObservations, SecurityReferenceIndex } from './reference-inputs.ts';

export { daysBetween, PRIMARY_MAX_DAYS } from './pricing-window.ts';

// ---------------------------------------------------------------------------
// Quantiles
// ---------------------------------------------------------------------------

export interface Quantiles {
  q1: number;
  median: number;
  q3: number;
  iqr: number;
}

function quantileR7(sorted: ReadonlyArray<number>, p: number): number {
  const h = (sorted.length - 1) * p;
  const lo = Math.floor(h);
  const hi = Math.min(lo + 1, sorted.length - 1);
  return sorted[lo]! + (h - lo) * (sorted[hi]! - sorted[lo]!);
}

/** R-7 (linear interpolation) quartiles of an ascending array; throws on an empty array. */
export function computeQuantiles(sortedValues: ReadonlyArray<number>): Quantiles {
  if (sortedValues.length === 0) throw new Error('computeQuantiles: empty input');
  const q1 = quantileR7(sortedValues, 0.25);
  const median = quantileR7(sortedValues, 0.5);
  const q3 = quantileR7(sortedValues, 0.75);
  return { q1, median, q3, iqr: q3 - q1 };
}

const ascending = (values: Iterable<number>) => [...values].sort((a, b) => a - b);

// ---------------------------------------------------------------------------
// Gate B: denominator
// ---------------------------------------------------------------------------

/** Reconciles INFOTABLE rows against `TABLEENTRYTOTAL` / `TABLEVALUETOTAL` (0.5% or $1 tolerance). */
export function evaluateDenominatorGate(
  filing: Pick<Form13fFilingRawInput, 'holdings' | 'tableEntryTotal' | 'tableValueTotal'>,
): Form13fDenominatorStatus {
  if (filing.holdings.some((h) => h.value === null || !Number.isFinite(h.value) || h.value < 0)) {
    return 'withheld_invalid_row_value';
  }
  const { tableEntryTotal, tableValueTotal } = filing;
  if (tableEntryTotal === null || tableValueTotal === null || !Number.isFinite(tableValueTotal) || tableValueTotal < 0) {
    return 'withheld_missing_summary';
  }
  if (tableEntryTotal !== filing.holdings.length) return 'withheld_summary_mismatch';
  const sumRowValues = filing.holdings.reduce((acc, h) => acc + h.value!, 0);
  if (filing.holdings.length === 0 && tableEntryTotal === 0 && tableValueTotal === 0) return 'reconciled_empty';
  if (filing.holdings.length > 0 && sumRowValues === 0 && tableValueTotal === 0) return 'reconciled_zero_value_nonempty';
  return Math.abs(sumRowValues - tableValueTotal) <= Math.max(1, tableValueTotal * 0.005)
    ? 'reconciled'
    : 'withheld_summary_mismatch';
}

// ---------------------------------------------------------------------------
// Reference prices
// ---------------------------------------------------------------------------

export interface ReferencePrice {
  securityId: string;
  quarterLabel: string;
  /** Median observed price in USD per share. */
  price: number;
  source: Form13fReferencePriceSource;
  observationCount: number;
  /** `iqr / median` of the observations. */
  dispersion: number;
}

export type ReferencePriceMap = Map<string, ReferencePrice>;

export const PRIMARY_MIN_TRADES = 3;
export const PRIMARY_MAX_DISPERSION = 0.35;
export const PEER_MIN_FILINGS = 5;
export const PEER_MAX_DISPERSION = 0.15;

export function referencePriceKey(securityId: string, quarterLabel: string): string {
  return `${securityId}|${quarterLabel}`;
}


function consensusPrice(
  securityId: string,
  quarterLabel: string,
  observations: number[],
  source: Form13fReferencePriceSource,
  minCount: number,
  maxDispersion: number,
): ReferencePrice | null {
  if (observations.length < minCount) return null;
  const { median, iqr } = computeQuantiles(ascending(observations));
  if (!(median > 0)) return null;
  const dispersion = iqr / median;
  if (dispersion > maxDispersion) return null;
  return { securityId, quarterLabel, price: median, source, observationCount: observations.length, dispersion };
}

/**
 * Primary `P_ref` from Form 4 open-market trades: per `(securityId, periodOfReport)` target, the
 * `P`/`S` trades with a positive price within ±30 days of the period end; needs >= 3 trades and
 * `iqr / median <= 0.35`. Keyed by `referencePriceKey(securityId, quarterLabel)`.
 */
export function computePrimaryReferencePrices(
  anchors: ReadonlyArray<Form13fForm4PriceAnchorInput>,
  targets: ReadonlyArray<{ securityId: string; periodOfReport: string }>,
  references?: SecurityReferenceIndex,
  nativeAnchors: ReadonlyArray<Form13fForm4PriceAnchorInput> = [],
): ReferencePriceMap {
  const bySecurity = new PriceAnchorObservations(anchors, nativeAnchors);
  const prices: ReferencePriceMap = new Map();
  const sortedTargets = [...targets].sort((a, b) =>
    a.securityId !== b.securityId ? (a.securityId < b.securityId ? -1 : 1) : a.periodOfReport < b.periodOfReport ? -1 : 1,
  );
  for (const { securityId, periodOfReport } of sortedTargets) {
    const quarterLabel = periodToQuarterLabel(periodOfReport);
    const key = referencePriceKey(securityId, quarterLabel);
    if (prices.has(key)) continue;
    const observations = bySecurity.pricesFor(securityId, periodOfReport, references);
    const price = consensusPrice(securityId, quarterLabel, observations, 'form4_primary', PRIMARY_MIN_TRADES, PRIMARY_MAX_DISPERSION);
    if (price) prices.set(key, price);
  }
  return prices;
}

/** A filing plus its row-aligned resolved securities. */
export interface ResolvedFiling {
  filing: Form13fFilingRawInput;
  resolved: ReadonlyArray<Pick<ResolvedSecurity, 'securityId'>>;
}

/** Non-option share rows with positive shares and value, summed per `securityId`. */
function shareAggregates(entry: ResolvedFiling): Map<string, { value: number; shares: number }> {
  const sums = new Map<string, { value: number; shares: number }>();
  entry.filing.holdings.forEach((h, i) => {
    if (h.putCall !== null || h.sshPrnamtType !== 'SH' || !(h.sshPrnamt > 0)) return;
    if (h.value === null || !Number.isFinite(h.value) || !(h.value > 0)) return;
    const securityId = entry.resolved[i]?.securityId;
    if (!securityId) return;
    const sum = sums.get(securityId) ?? { value: 0, shares: 0 };
    sum.value += h.value;
    sum.shares += h.sshPrnamt;
    sums.set(securityId, sum);
  });
  return sums;
}

/**
 * Full-universe peer `P_ref` for securities without a primary price: one implied dollar price
 * `SUM(value * multiplier) / SUM(shares)` per anchored filing (Gate A `verified_anchored_1x` /
 * `verified_anchored_1000x` on primary prices); needs >= 5 filings and `iqr / median <= 0.15`.
 */
export function computePeerReferencePrices(
  anchoredFilings: ReadonlyArray<ResolvedFiling & { unitMultiplier: number }>,
  primary: ReadonlyMap<string, ReferencePrice>,
): ReferencePriceMap {
  const observations = new Map<string, { securityId: string; quarterLabel: string; prices: number[] }>();
  for (const entry of anchoredFilings) {
    const quarterLabel = periodToQuarterLabel(entry.filing.periodOfReport);
    for (const [securityId, sum] of shareAggregates(entry)) {
      const key = referencePriceKey(securityId, quarterLabel);
      if (primary.has(key)) continue;
      const obs = observations.get(key) ?? { securityId, quarterLabel, prices: [] };
      obs.prices.push((sum.value * entry.unitMultiplier) / sum.shares);
      observations.set(key, obs);
    }
  }
  const prices: ReferencePriceMap = new Map();
  for (const key of [...observations.keys()].sort()) {
    const obs = observations.get(key)!;
    const price = consensusPrice(obs.securityId, obs.quarterLabel, obs.prices, 'peer_13f_anchored', PEER_MIN_FILINGS, PEER_MAX_DISPERSION);
    if (price) prices.set(key, price);
  }
  return prices;
}

// ---------------------------------------------------------------------------
// Gate A: unit scale
// ---------------------------------------------------------------------------

export const BAND_1X: readonly [number, number] = [0.5, 2.0];
export const BAND_1000X: readonly [number, number] = [0.0005, 0.002];
const ACCEPT_1X: readonly [number, number] = [0.25, 4.0];
const ACCEPT_1000X: readonly [number, number] = [0.00025, 0.004];
const MAX_RATIO_DISPERSION = 0.25;
const MIN_WITHIN_SHARE = 0.9;

export interface UnitScaleResult {
  unitStatus: Form13fUnitStatus;
  unitMultiplier: 1 | 1000 | null;
  /** Ascending per-security ratios used as anchors. */
  ratios: number[];
  countIn1x: number;
  countIn1000x: number;
}

const within = (x: number, [lo, hi]: readonly [number, number]) => x >= lo && x <= hi;
const countWithin = (ratios: number[], band: readonly [number, number]) => ratios.filter((r) => within(r, band)).length;

/** Computes the anchor ratios `(sumValue / sumShares) / P_ref` per resolved security. */
export function computeUnitRatios(entry: ResolvedFiling, refPrices: ReadonlyMap<string, ReferencePrice>): number[] {
  const quarterLabel = periodToQuarterLabel(entry.filing.periodOfReport);
  const ratios: number[] = [];
  for (const [securityId, sum] of shareAggregates(entry)) {
    const ref = refPrices.get(referencePriceKey(securityId, quarterLabel));
    if (!ref || !(ref.price > 0)) continue;
    ratios.push(sum.value / sum.shares / ref.price);
  }
  return ascending(ratios);
}

/**
 * Gate A. Cross-band veto first; with >= 3 anchors, a tight median in the 1x or 1000x band (and
 * >= 90% of ratios within a 4x envelope) verifies; with 1-2 anchors, only a `1x` result backed by
 * a reconciled denominator verifies; anything else is withheld.
 */
export function evaluateUnitScaleGate(
  filing: Form13fFilingRawInput,
  resolvedHoldings: ReadonlyArray<Pick<ResolvedSecurity, 'securityId'>>,
  refPrices: ReadonlyMap<string, ReferencePrice>,
  denominatorStatus: Form13fDenominatorStatus,
): UnitScaleResult {
  const ratios = computeUnitRatios({ filing, resolved: resolvedHoldings }, refPrices);
  const countIn1x = countWithin(ratios, BAND_1X);
  const countIn1000x = countWithin(ratios, BAND_1000X);
  const base = { ratios, countIn1x, countIn1000x };

  if (countIn1x > 0 && countIn1000x > 0) return { ...base, unitStatus: 'withheld_mixed_unit_conflict', unitMultiplier: null };

  if (ratios.length >= 3) {
    const { median, iqr } = computeQuantiles(ratios);
    const tight = median > 0 && iqr / median <= MAX_RATIO_DISPERSION;
    if (
      tight &&
      within(median, BAND_1X) &&
      countIn1000x === 0 &&
      countWithin(ratios, ACCEPT_1X) / ratios.length >= MIN_WITHIN_SHARE
    ) {
      return { ...base, unitStatus: 'verified_anchored_1x', unitMultiplier: 1 };
    }
    if (
      tight &&
      within(median, BAND_1000X) &&
      countIn1x === 0 &&
      countWithin(ratios, ACCEPT_1000X) / ratios.length >= MIN_WITHIN_SHARE
    ) {
      return { ...base, unitStatus: 'verified_anchored_1000x', unitMultiplier: 1000 };
    }
  } else if (ratios.length >= 1) {
    if (
      ratios.every((r) => within(r, BAND_1X)) &&
      ratios[ratios.length - 1]! / ratios[0]! <= 2.0 &&
      denominatorStatus === 'reconciled'
    ) {
      return { ...base, unitStatus: 'verified_low_anchor_1x', unitMultiplier: 1 };
    }
  }
  return { ...base, unitStatus: 'withheld_scale_conflict_or_unanchored', unitMultiplier: null };
}

const ANCHORED: ReadonlySet<Form13fUnitStatus> = new Set(['verified_anchored_1x', 'verified_anchored_1000x']);

// ---------------------------------------------------------------------------
// Bundle evaluation
// ---------------------------------------------------------------------------

export type { EvaluatedHoldingRow, EvaluatedManagerQuarter };

export interface Form13fBundleEvaluation {
  managerQuarters: EvaluatedManagerQuarter[];
  excludedPre2023: { count: number; accessions: string[] };
  referencePrices: ReferencePrice[];
  splitEvents: Form13fSplitEventInput[];
}

export interface Evaluate13fBundleOptions extends IssuerEvidenceInputs {
  companyTickers?: ReadonlyArray<CompanyTickerEntry>;
  form4PriceTrades?: ReadonlyArray<Form4PriceTrade>;
}

function normalizedMicros(value: number, multiplier: number): bigint {
  return Number.isInteger(value)
    ? BigInt(value) * BigInt(multiplier) * 1_000_000n
    : BigInt(Math.round(value * multiplier * 1_000_000));
}

/**
 * Evaluates a raw 13F bundle: post-2023 filter, security resolution, Gate B, Pass 1 (Gate A on
 * primary Form 4 prices for every filing), full-universe peer prices from contributing filings
 * anchored in Pass 1, and Pass 2 (Gate A again for seed filings not anchored in Pass 1).
 * Only seed-cohort managers (`isSeedCohort !== false`) are returned.
 */
export function evaluate13fBundle(
  bundle: Form13fBundleInput | z.input<typeof Form13fBundleInputSchema>,
  options: Evaluate13fBundleOptions = {},
): Form13fBundleEvaluation {
  const parsed = Form13fBundleInputSchema.parse(bundle);
  const { included, excluded, chains, contributing } = scope13fFilings(parsed.filings);
  const contributingAccessions = new Set(contributing.map((filing) => filing.accessionNumber));
  const resolver = new SecurityResolver(parsed.securityMappings ?? [], options.companyTickers ?? [], options, contributing);

  const entries = included.map((filing) => {
    const resolved = filing.holdings.map((h) => resolver.resolve(h, filing.periodOfReport));
    return { filing, resolved, denominatorStatus: evaluateDenominatorGate(filing) };
  });

  const targets = new Map<string, { securityId: string; periodOfReport: string }>();
  const references = new SecurityReferenceIndex((period) => resolver.explicitOwnershipAsOf(period));
  for (const { filing, resolved } of entries) {
    const period = filing.periodOfReport;
    resolved.forEach((r, i) => {
      targets.set(`${r.securityId}|${period}`, { securityId: r.securityId, periodOfReport: period });
      const holding = filing.holdings[i]!;
      if (contributingAccessions.has(filing.accessionNumber) && holding.putCall === null && holding.sshPrnamtType === 'SH') {
        references.add(period, r);
      }
    });
  }
  const nativeAnchors = harvestForm4PriceAnchors(contributing, options.form4PriceTrades ?? [], resolver, parsed.securityMappings);
  const primary = computePrimaryReferencePrices(parsed.form4PriceAnchors ?? [], [...targets.values()], references, nativeAnchors);

  // Audit every filing, but use only contributing rows for peer observations.
  const pass1 = entries.map((e) => evaluateUnitScaleGate(e.filing, e.resolved, primary, e.denominatorStatus));
  const anchored = entries
    .map((e, i) => ({ ...e, unitMultiplier: pass1[i]!.unitMultiplier }))
    .filter((e, i): e is typeof e & { unitMultiplier: 1 | 1000 } =>
      contributingAccessions.has(e.filing.accessionNumber) && ANCHORED.has(pass1[i]!.unitStatus) && e.unitMultiplier !== null);
  const peer = computePeerReferencePrices(anchored, primary);
  const merged: ReferencePriceMap = new Map([...primary, ...peer]);

  // Pass 2: seed filings not anchored in Pass 1, with peer prices added.
  const unitByAccession = new Map<string, UnitScaleResult>();
  entries.forEach((e, i) => {
    const first = pass1[i]!;
    const final =
      e.filing.isSeedCohort !== false && !ANCHORED.has(first.unitStatus)
        ? evaluateUnitScaleGate(e.filing, e.resolved, merged, e.denominatorStatus)
        : first;
    unitByAccession.set(e.filing.accessionNumber, final);
  });
  const entryByAccession = new Map(entries.map((e) => [e.filing.accessionNumber, e]));

  const managerQuarters: EvaluatedManagerQuarter[] = [];
  for (const chain of chains) {
    if (!chain.steps.some(({ filing }) => filing.isSeedCohort !== false)) continue;
    const filings: Form13fFilingAudit[] = [];
    const contributingHoldings: EvaluatedHoldingRow[] = [];
    for (const step of chain.steps) {
      const { filing } = step;
      const unit = unitByAccession.get(filing.accessionNumber)!;
      const entry = entryByAccession.get(filing.accessionNumber)!;
      filings.push({
        accessionNumber: filing.accessionNumber,
        formType: filing.formType,
        reportType: filing.reportType,
        amendmentNo: step.amendmentNo,
        amendmentType: filing.amendmentType,
        isConfidentialOmitted: filing.isConfidentialOmitted,
        edgarAcceptanceTime: filing.edgarAcceptanceTime,
        timestampPrecision: filing.timestampPrecision,
        unitStatus: unit.unitStatus,
        unitMultiplier: unit.unitMultiplier,
        denominatorStatus: entry.denominatorStatus,
        tableEntryTotal: filing.tableEntryTotal,
        tableValueTotal: filing.tableValueTotal,
        rowCount: filing.holdings.length,
        contributing: step.contributing,
        sourceUrl: filing.sourceUrl,
      });
      if (!step.contributing || unit.unitMultiplier === null) continue;
      const multiplier = unit.unitMultiplier;
      filing.holdings.forEach((h, i) => {
        if (h.value === null || !Number.isFinite(h.value) || h.value < 0) return;
        const r = entry.resolved[i]!;
        const normalizedValueExact = normalizedMicros(h.value, multiplier);
        contributingHoldings.push({
          positionKey: holdingPositionKey(r.securityId, h.sshPrnamtType, h.putCall),
          securityId: r.securityId,
          mapped: r.mapped,
          issuerCik: r.issuerCik,
          ticker: r.ticker,
          issuerName: r.issuerName,
          securityType: r.securityType,
          source: r.source,
          sshPrnamt: h.sshPrnamt,
          sshPrnamtType: h.sshPrnamtType,
          putCall: h.putCall,
          normalizedValueExact,
          normalizedValueUsd: Number(normalizedValueExact) / 1_000_000,
          accessionNumber: filing.accessionNumber,
          sourceUrl: filing.sourceUrl,
        });
      });
    }
    managerQuarters.push({
      managerCik: chain.managerCik,
      managerName: chain.managerName,
      periodOfReport: chain.periodOfReport,
      quarterLabel: chain.quarterLabel,
      coverageStatus: chain.coverageStatus,
      sequenceStatus: chain.sequenceStatus,
      filings,
      contributingHoldings,
    });
  }

  return {
    managerQuarters,
    excludedPre2023: { count: excluded.length, accessions: excluded.map((f) => f.accessionNumber).sort() },
    referencePrices: [...merged.keys()].sort().map((key) => merged.get(key)!),
    splitEvents: references.splitEvents(parsed.splitEvents ?? []),
  };
}
