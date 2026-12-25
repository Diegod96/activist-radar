import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import {
  MAX_UNMAPPED_WEIGHT_PCT,
  compute13fCohortAnalytics,
  computeOverlapEdges,
  convictionScore,
  managerQuarterKey,
  prevQuarter,
  round1,
  type EvaluatedHoldingRow,
  type EvaluatedManagerQuarter,
} from '../../../src/ingest/13f/portfolio.ts';
import {
  Form13fBundleInputSchema,
  Form13fManagerSummarySchema,
  Form13fOverlapEdgeSummarySchema,
  Form13fPositionSchema,
  type Form13fBundleInput,
  type Form13fFilingAudit,
  type Form13fPosition,
  type Form13fSecurityType,
  type Form13fSplitEventInput,
} from '../../../src/shared/contracts.ts';

// ---------------------------------------------------------------------------
// Builders
// ---------------------------------------------------------------------------

const A = '0001000001';
const B = '0001000002';
const C = '0001000003';

function url(cik: string, quarter: string): string {
  return `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${quarter}/index.htm`;
}

function audit(cik: string, quarter: string, over: Partial<Form13fFilingAudit> = {}): Form13fFilingAudit {
  return {
    accessionNumber: `${cik}-26-00000${quarter.endsWith('Q2') ? 2 : 3}`,
    formType: '13F-HR',
    reportType: '13F HOLDINGS REPORT',
    amendmentNo: null,
    amendmentType: null,
    isConfidentialOmitted: 'N',
    edgarAcceptanceTime: quarter.endsWith('Q2') ? '2026-08-13T16:00:00-04:00' : '2026-11-13T16:00:00-05:00',
    timestampPrecision: 'acceptance_datetime',
    unitStatus: 'verified_anchored_1x',
    unitMultiplier: 1,
    denominatorStatus: 'reconciled',
    tableEntryTotal: 0,
    tableValueTotal: 0,
    rowCount: 0,
    contributing: true,
    sourceUrl: url(cik, quarter),
    ...over,
  };
}

interface RowSpec {
  id: string;
  usd: number;
  shares?: number;
  mapped?: boolean;
  type?: Form13fSecurityType;
  putCall?: 'Put' | 'Call' | null;
  sshPrnamtType?: string;
  exact?: bigint;
}

function holding(cik: string, quarter: string, spec: RowSpec): EvaluatedHoldingRow {
  const mapped = spec.mapped ?? true;
  return {
    positionKey: `${cik}:${quarter}:${spec.id}`,
    securityId: spec.id,
    mapped,
    issuerCik: mapped ? String(9_000_000 + [...spec.id].reduce((sum, ch) => sum * 31 + ch.charCodeAt(0), 0) % 999_999).padStart(10, '0') : null,
    ticker: mapped ? spec.id.toUpperCase() : null,
    issuerName: `${spec.id} Holdings`,
    securityType: spec.type ?? 'common_stock',
    sshPrnamt: spec.shares ?? 100,
    sshPrnamtType: spec.sshPrnamtType ?? 'SH',
    putCall: spec.putCall ?? null,
    normalizedValueExact: spec.exact ?? BigInt(Math.round(spec.usd * 1_000_000)),
    normalizedValueUsd: spec.usd,
    sourceUrl: url(cik, quarter),
  };
}

function mq(
  cik: string,
  quarter: string,
  rows: RowSpec[],
  over: Partial<Omit<EvaluatedManagerQuarter, 'contributingHoldings'>> = {},
): EvaluatedManagerQuarter {
  return {
    managerCik: cik,
    managerName: `Manager ${cik.slice(-1)}`,
    periodOfReport: quarter.endsWith('Q2') ? '2026-06-30' : '2026-09-30',
    quarterLabel: quarter,
    coverageStatus: 'full_eligible',
    sequenceStatus: 'verified',
    filings: [audit(cik, quarter)],
    contributingHoldings: rows.map((r) => holding(cik, quarter, r)),
    ...over,
  };
}

function positionsOf(result: ReturnType<typeof compute13fCohortAnalytics>, cik: string, quarter: string): Form13fPosition[] {
  return result.positionsByManagerQuarter.get(managerQuarterKey(cik, quarter)) ?? [];
}

function pos(positions: Form13fPosition[], securityId: string): Form13fPosition {
  const p = positions.find((x) => x.securityId === securityId);
  if (!p) throw new Error(`missing position ${securityId}`);
  return p;
}

function manager(result: ReturnType<typeof compute13fCohortAnalytics>, cik: string, quarter: string) {
  const m = result.managers.find((x) => x.managerCik === cik && x.quarterLabel === quarter);
  if (!m) throw new Error(`missing manager ${cik} ${quarter}`);
  return m;
}

// Worked reference portfolios.
const MANAGER_A_Q3: RowSpec[] = [
  { id: 'Sec1', usd: 300 },
  { id: 'Sec1', usd: 200 },
  { id: 'Sec2', usd: 460 },
  { id: 'Unmapped1', usd: 40, mapped: false },
];
const MANAGER_B_Q2: RowSpec[] = [
  { id: 'Sec1', usd: 200, shares: 100 },
  { id: 'SecOld', usd: 200, shares: 50 },
];
const MANAGER_B_Q3: RowSpec[] = [
  { id: 'Sec1', usd: 300, shares: 240 },
  { id: 'Sec3', usd: 200, shares: 100 },
];
const SEC1_SPLIT: Form13fSplitEventInput = {
  securityId: 'Sec1',
  fromQuarter: '2026Q2',
  toQuarter: '2026Q3',
  splitFactor: 2,
  status: 'verified',
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

describe('helpers', () => {
  it('steps quarters back across year boundaries', () => {
    expect(prevQuarter('2026Q3')).toBe('2026Q2');
    expect(prevQuarter('2026Q1')).toBe('2025Q4');
    expect(() => prevQuarter('2026-09-30')).toThrow();
    expect(() => prevQuarter('2026Q5')).toThrow();
  });

  it('rounds basis points to one decimal and normalizes -0', () => {
    expect(round1(999.99999)).toBe(1000);
    expect(Object.is(round1(-0.01), 0)).toBe(true);
    expect(round1(-4999.96)).toBe(-5000);
  });

  it('pins the overweight leg to 1 for single-position portfolios', () => {
    expect(convictionScore(1, 1)).toBeCloseTo(100, 10);
  });
});

// ---------------------------------------------------------------------------
// Worked Reference Fixture 1: single-quarter overlap
// ---------------------------------------------------------------------------

describe('worked reference fixture 1: single-quarter overlap (2026Q3)', () => {
  const result = compute13fCohortAnalytics([mq(A, '2026Q3', MANAGER_A_Q3), mq(B, '2026Q3', MANAGER_B_Q3)]);

  it('pins denominator, N and unmapped weight before scoring', () => {
    const a = manager(result, A, '2026Q3');
    expect(a.status).toBe('verified');
    expect(a.reportedNonOptionShareValue).toBe(1000);
    expect(a.positionCountN).toBe(3);
    expect(a.mappedPositionCount).toBe(2);
    expect(a.unmappedWeightPct).toBeCloseTo(4.0, 10);
    expect(a.withheldReason).toBeNull();
    const b = manager(result, B, '2026Q3');
    expect(b.reportedNonOptionShareValue).toBe(500);
    expect(b.positionCountN).toBe(2);
  });

  it('scores Manager A: Sec1 50.33694 (#1), Sec2 47.41015 (#2)', () => {
    const positions = positionsOf(result, A, '2026Q3');
    const sec1 = pos(positions, 'Sec1');
    const sec2 = pos(positions, 'Sec2');
    expect(sec1.shares).toBe(200);
    expect(sec1.normalizedValueUsd).toBe(500);
    expect(sec1.weightPct).toBeCloseTo(50, 10);
    expect(Math.abs((sec1.convictionScoreRaw as number) - 50.33694)).toBeLessThan(1e-5);
    expect(sec1.convictionRank).toBe(1);
    expect(Math.abs((sec2.convictionScoreRaw as number) - 47.41015)).toBeLessThan(1e-5);
    expect(sec2.convictionRank).toBe(2);
    expect(pos(positions, 'Unmapped1').convictionRank).toBe(3);
    for (const p of positions) {
      expect(p.pinnedDenominatorUsd).toBe(1000);
      expect(p.pinnedPositionCountN).toBe(3);
    }
  });

  it('scores Manager B: Sec1 52.09878 (#1), Sec3 41.10961 (#2)', () => {
    const positions = positionsOf(result, B, '2026Q3');
    expect(Math.abs((pos(positions, 'Sec1').convictionScoreRaw as number) - 52.09878)).toBeLessThan(1e-5);
    expect(pos(positions, 'Sec1').convictionRank).toBe(1);
    expect(Math.abs((pos(positions, 'Sec3').convictionScoreRaw as number) - 41.10961)).toBeLessThan(1e-5);
    expect(pos(positions, 'Sec3').convictionRank).toBe(2);
  });

  it('computes Overlap(A, B) = 50.0% over the mapped shared holding', () => {
    expect(result.edgesAll).toHaveLength(1);
    const edge = result.edgesAll[0];
    expect(edge?.edgeId).toBe(`2026Q3:${A}:${B}`);
    expect(Math.abs((edge?.overlapPct as number) - 50)).toBeLessThan(1e-5);
    expect(edge?.sharedHoldingCount).toBe(1);
    expect(edge?.sharedHoldings[0]?.securityId).toBe('Sec1');
    expect(edge?.managerADenominatorUsd).toBe(1000);
    expect(edge?.managerBPositionCountN).toBe(2);
    expect(Form13fOverlapEdgeSummarySchema.safeParse(edge).success).toBe(true);
  });

  it('withholds deltas when no prior quarter exists', () => {
    for (const p of positionsOf(result, A, '2026Q3')) {
      expect(p.deltaStatus).toBe('withheld_missing_or_partial_prior');
      expect(p.weightDeltaBps).toBeNull();
      expect(p.comparisonPriorQuarter).toBe('2026Q2');
    }
    expect(manager(result, A, '2026Q3').priorStatus).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Worked Reference Fixture 2: two-quarter delta
// ---------------------------------------------------------------------------

describe('worked reference fixture 2: two-quarter delta (Manager B, 2026Q2 -> 2026Q3)', () => {
  const result = compute13fCohortAnalytics([mq(B, '2026Q2', MANAGER_B_Q2), mq(B, '2026Q3', MANAGER_B_Q3)], [SEC1_SPLIT]);
  const positions = positionsOf(result, B, '2026Q3');

  it('applies the verified 2-for-1 split to held Sec1', () => {
    const sec1 = pos(positions, 'Sec1');
    expect(sec1.deltaStatus).toBe('held');
    expect(Math.abs((sec1.shareDeltaPct as number) - 20)).toBeLessThan(1e-5);
    expect(sec1.weightDeltaBps).toBe(1000.0);
    expect(sec1.splitFactorApplied).toBe(2);
    expect(sec1.comparisonPriorQuarter).toBe('2026Q2');
  });

  it('marks Sec3 as a new position', () => {
    const sec3 = pos(positions, 'Sec3');
    expect(sec3.deltaStatus).toBe('new_position');
    expect(sec3.shareDeltaPct).toBeNull();
    expect(sec3.weightDeltaBps).toBe(4000.0);
  });

  it('emits an exited row for SecOld with pinned current denominator', () => {
    const old = pos(positions, 'SecOld');
    expect(old.deltaStatus).toBe('exited');
    expect(old.shareDeltaPct).toBe(-100.0);
    expect(old.weightDeltaBps).toBe(-5000.0);
    expect(old.shares).toBe(0);
    expect(old.weightPct).toBe(0);
    expect(old.convictionScoreRaw).toBeNull();
    expect(old.convictionRank).toBeNull();
    expect(old.pinnedDenominatorUsd).toBe(500);
    expect(old.pinnedPositionCountN).toBe(2);
    expect(old.positionKey).toBe(`${B}:2026Q3:SecOld`);
    expect(positions.at(-1)?.securityId).toBe('SecOld');
    const summary = manager(result, B, '2026Q3');
    expect(summary.positionCountN).toBe(2);
    expect(summary.priorStatus).toBe('verified');
  });

  it('withholds deltas when q-1 is partial (withheld_coverage)', () => {
    const partial = compute13fCohortAnalytics(
      [mq(B, '2026Q2', MANAGER_B_Q2, { coverageStatus: 'partial_confidential_omitted' }), mq(B, '2026Q3', MANAGER_B_Q3)],
      [SEC1_SPLIT],
    );
    expect(manager(partial, B, '2026Q2').status).toBe('withheld_coverage');
    expect(manager(partial, B, '2026Q3').priorStatus).toBe('withheld_coverage');
    const current = positionsOf(partial, B, '2026Q3');
    expect(current).toHaveLength(2);
    for (const p of current) {
      expect(p.deltaStatus).toBe('withheld_missing_or_partial_prior');
      expect(p.shareDeltaPct).toBeNull();
      expect(p.weightDeltaBps).toBeNull();
      expect(p.splitFactorApplied).toBeNull();
      expect(p.comparisonPriorQuarter).toBe('2026Q2');
      // The current quarter itself still verifies.
      expect(p.convictionScoreRaw).not.toBeNull();
    }
  });

  it('withholds a $0 denominator as withheld_zero_denominator without 0/0 or fake zeros', () => {
    const zero = compute13fCohortAnalytics([
      mq(B, '2026Q3', [
        { id: 'Sec1', usd: 0, shares: 10 },
        { id: 'Sec3', usd: 0, shares: 5 },
      ]),
    ]);
    const summary = manager(zero, B, '2026Q3');
    expect(summary.status).toBe('withheld_zero_denominator');
    expect(summary.withheldReason).toMatch(/zero/);
    expect(summary.reportedNonOptionShareValue).toBeNull();
    expect(summary.positionCountN).toBeNull();
    for (const p of positionsOf(zero, B, '2026Q3')) {
      expect(p.weightPct).toBeNull();
      expect(p.convictionScoreRaw).toBeNull();
      expect(p.convictionRank).toBeNull();
      expect(p.normalizedValueUsd).toBeNull();
      expect(p.pinnedDenominatorUsd).toBeNull();
      expect(p.deltaStatus).toBe('withheld_missing_or_partial_prior');
    }
  });
});

// ---------------------------------------------------------------------------
// Gate, filters and tie-breaking
// ---------------------------------------------------------------------------

describe('portfolio eligibility gate', () => {
  const rows: RowSpec[] = [{ id: 'Sec1', usd: 100 }];
  const cases: [string, Partial<Omit<EvaluatedManagerQuarter, 'contributingHoldings'>>][] = [
    ['withheld_coverage', { coverageStatus: 'notice_no_holdings', sequenceStatus: 'withheld_missing_or_ambiguous_amendment_chain' }],
    ['withheld_missing_or_ambiguous_amendment_chain', { sequenceStatus: 'withheld_missing_or_ambiguous_amendment_chain' }],
    ['withheld_unit_scale', { filings: [audit(C, '2026Q3', { unitStatus: 'withheld_scale_conflict_or_unanchored' })] }],
    ['withheld_unit_scale', { filings: [audit(C, '2026Q3', { contributing: false })] }],
    ['withheld_denominator', { filings: [audit(C, '2026Q3', { denominatorStatus: 'withheld_summary_mismatch' })] }],
  ];
  it.each(cases)('evaluates %s in deterministic order', (expected, over) => {
    const result = compute13fCohortAnalytics([mq(C, '2026Q3', rows, over)]);
    const summary = manager(result, C, '2026Q3');
    expect(summary.status).toBe(expected);
    expect(summary.withheldReason).toBeTruthy();
    expect(summary.reportedNonOptionShareValue).toBeNull();
    expect(summary.unmappedWeightPct).toBeNull();
    expect(pos(positionsOf(result, C, '2026Q3'), 'Sec1').weightPct).toBeNull();
  });

  it('excludes options and non-SH rows from the denominator and N', () => {
    const result = compute13fCohortAnalytics([
      mq(C, '2026Q3', [
        { id: 'Sec1', usd: 100 },
        { id: 'Sec1', usd: 900, putCall: 'Call' },
        { id: 'Bond', usd: 500, sshPrnamtType: 'PRN' },
      ]),
    ]);
    const summary = manager(result, C, '2026Q3');
    expect(summary.reportedNonOptionShareValue).toBe(100);
    expect(summary.positionCountN).toBe(1);
    expect(positionsOf(result, C, '2026Q3').map((p) => p.securityId)).toEqual(['Sec1']);
  });

  it(`withholds portfolios above ${MAX_UNMAPPED_WEIGHT_PCT}% unmapped weight and drops them from overlap`, () => {
    const result = compute13fCohortAnalytics([
      mq(A, '2026Q3', MANAGER_A_Q3),
      mq(C, '2026Q3', [
        { id: 'Sec1', usd: 940 },
        { id: 'Unmapped9', usd: 60, mapped: false },
      ]),
    ]);
    const summary = manager(result, C, '2026Q3');
    expect(summary.status).toBe('withheld_high_unmapped_weight');
    expect(summary.unmappedWeightPct).toBeCloseTo(6, 10);
    expect(summary.positionCountN).toBeNull();
    expect(pos(positionsOf(result, C, '2026Q3'), 'Sec1').weightPct).toBeNull();
    expect(result.edgesAll).toEqual([]);
    expect(result.edgesCommonStock).toEqual([]);
  });
});

describe('Common Stock Only overlap', () => {
  const withEtf = [...MANAGER_A_Q3, { id: 'ETF1', usd: 250, type: 'etf' as const }];
  const managerB = [...MANAGER_B_Q3, { id: 'ETF1', usd: 100, type: 'etf' as const }];
  const result = compute13fCohortAnalytics([mq(A, '2026Q3', withEtf), mq(B, '2026Q3', managerB)]);

  it('filters the ETF out of edgesCommonStock but not edgesAll', () => {
    const all = result.edgesAll[0];
    const common = result.edgesCommonStock[0];
    expect(all?.sharedHoldings.map((s) => s.securityId)).toEqual(['Sec1', 'ETF1']);
    expect(common?.sharedHoldings.map((s) => s.securityId)).toEqual(['Sec1']);
    // A: denom 1250, Sec1 40%, ETF1 20%. B: denom 600, Sec1 50%, ETF1 16.67%.
    expect(all?.overlapPct).toBeCloseTo(40 + 100 / 6, 10);
    expect(common?.overlapPct).toBeCloseTo(40, 10);
    expect(common?.sharedHoldingCount).toBe(1);
  });

  it('keeps every pinned weight, denominator, N and conviction score unchanged', () => {
    const positions = positionsOf(result, A, '2026Q3');
    for (const p of positions) {
      expect(p.pinnedDenominatorUsd).toBe(1250);
      expect(p.pinnedPositionCountN).toBe(4);
    }
    const sec1 = pos(positions, 'Sec1');
    const fromAll = result.edgesAll[0]?.sharedHoldings.find((s) => s.securityId === 'Sec1');
    const fromCommon = result.edgesCommonStock[0]?.sharedHoldings.find((s) => s.securityId === 'Sec1');
    expect(fromCommon?.managerAWeightPct).toBe(sec1.weightPct);
    expect(fromCommon?.managerAConvictionScore).toBe(sec1.convictionScoreRaw);
    expect(fromCommon).toEqual(fromAll);
    expect(result.edgesCommonStock[0]?.managerADenominatorUsd).toBe(1250);
    expect(result.edgesCommonStock[0]?.managerAPositionCountN).toBe(4);
    // Calling the helper directly gives the same answer.
    expect(computeOverlapEdges(result.managers, result.positionsByManagerQuarter, '2026Q3', true)).toEqual(result.edgesCommonStock);
  });
});

describe('split consensus', () => {
  it('withholds the share delta on weak_consensus while keeping weightDeltaBps', () => {
    const result = compute13fCohortAnalytics(
      [mq(B, '2026Q2', MANAGER_B_Q2), mq(B, '2026Q3', MANAGER_B_Q3)],
      [{ ...SEC1_SPLIT, status: 'weak_consensus' }],
    );
    const sec1 = pos(positionsOf(result, B, '2026Q3'), 'Sec1');
    expect(sec1.deltaStatus).toBe('withheld_weak_split_consensus');
    expect(sec1.shareDeltaPct).toBeNull();
    expect(sec1.splitFactorApplied).toBeNull();
    expect(sec1.weightDeltaBps).toBe(1000.0);
  });

  it('assumes a 1.0 split factor without an event', () => {
    const result = compute13fCohortAnalytics([mq(B, '2026Q2', MANAGER_B_Q2), mq(B, '2026Q3', MANAGER_B_Q3)]);
    const sec1 = pos(positionsOf(result, B, '2026Q3'), 'Sec1');
    expect(sec1.shareDeltaPct).toBeCloseTo(140, 10);
    expect(sec1.splitFactorApplied).toBe(1);
  });
});

describe('IEEE-754 exact-value tie-breaking', () => {
  // N = 6; TieA/TieB sit at w ≈ 0.25 with identical floats but a 1 micro-USD exact difference,
  // TieC/TieD are fully identical and fall back to securityId ASC.
  const rows: RowSpec[] = [
    { id: 'TieB', usd: 250, exact: 250_000_000n },
    { id: 'TieA', usd: 250, exact: 249_999_999n },
    { id: 'TieD', usd: 150 },
    { id: 'TieC', usd: 150 },
    { id: 'Small1', usd: 100 },
    { id: 'Small2', usd: 100 },
  ];

  it('orders by score DESC, normalizedValueExact DESC, securityId ASC', () => {
    const forward = compute13fCohortAnalytics([mq(C, '2026Q3', rows)]);
    const reversed = compute13fCohortAnalytics([mq(C, '2026Q3', [...rows].reverse())]);
    const order = positionsOf(forward, C, '2026Q3');
    expect(order.map((p) => p.securityId)).toEqual(['TieB', 'TieA', 'TieC', 'TieD', 'Small1', 'Small2']);
    expect(order.map((p) => p.convictionRank)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(positionsOf(reversed, C, '2026Q3')).toEqual(order);
    expect(order[0]?.weightPct).toBeCloseTo(25, 10);
    for (let i = 1; i < order.length; i += 1) {
      expect(order[i - 1]?.convictionScoreRaw as number).toBeGreaterThanOrEqual(order[i]?.convictionScoreRaw as number);
    }
  });

  it('breaks a 1-ULP float tie (equal scores) by the exact micro-USD value', () => {
    const ulp = Number.EPSILON * 128; // one ULP at 250
    expect(250 + ulp).not.toBe(250);
    const result = compute13fCohortAnalytics([
      mq(C, '2026Q3', [
        { id: 'AFloatHigh', usd: 250 + ulp, exact: 250_000_000n },
        { id: 'ZExactHigh', usd: 250, exact: 250_000_001n },
        { id: 'Rest', usd: 500 },
      ]),
    ]);
    const positions = positionsOf(result, C, '2026Q3');
    expect(pos(positions, 'AFloatHigh').convictionScoreRaw).toBe(pos(positions, 'ZExactHigh').convictionScoreRaw);
    expect(positions.map((p) => p.securityId).slice(1)).toEqual(['ZExactHigh', 'AFloatHigh']);
  });
});

// ---------------------------------------------------------------------------
// Committed Phase 4 fixture (tests/fixtures/phase4-13f.json)
// ---------------------------------------------------------------------------

const bundleRaw: unknown = JSON.parse(await readFile(new URL('../../fixtures/phase4-13f.json', import.meta.url), 'utf8'));

const QUARTER_BY_PERIOD: Record<string, string> = { '2026-06-30': '2026Q2', '2026-09-30': '2026Q3' };
const ELLIOTT = '0001791786';
const STARBOARD = '0001517137';
const SABA = '0001510281';
const ICAHN = '0000921669';
const sid = (cik: string) => `issuer:${cik}:common`;
const KVUE = sid('0001944048');
const LUV = sid('0000092380');
const ACMI = sid('0001900001');
const VRTX = sid('0001900002');
const BLDR = sid('0001900003');
const SPY = sid('0000884394');
const ECAT = sid('0001864843');

function median(sorted: number[]): number {
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? (sorted[mid] as number) : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

function quantile(sorted: number[], q: number): number {
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return (sorted[lo] as number) + ((sorted[hi] as number) - (sorted[lo] as number)) * (pos - lo);
}

function daysBetween(a: string, b: string): number {
  return Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000;
}

/** Test-local stand-in for the ingestion gates: maps CUSIPs and fills audit statuses from the fixture. */
function evaluateBundle(bundle: Form13fBundleInput): EvaluatedManagerQuarter[] {
  const mappingByCusip = new Map((bundle.securityMappings ?? []).map((m) => [m.cusip as string, m]));
  return bundle.filings.map((f) => {
    const quarter = QUARTER_BY_PERIOD[f.periodOfReport] as string;
    const rowSum = f.holdings.reduce((sum, h) => sum + (h.value ?? 0), 0);
    return {
      managerCik: f.managerCik,
      managerName: f.managerName,
      periodOfReport: f.periodOfReport,
      quarterLabel: quarter,
      coverageStatus: f.isConfidentialOmitted === 'Y' ? 'partial_confidential_omitted' : 'full_eligible',
      sequenceStatus: 'verified',
      filings: [
        {
          accessionNumber: f.accessionNumber,
          formType: f.formType,
          reportType: f.reportType,
          amendmentNo: f.amendmentNo,
          amendmentType: f.amendmentType,
          isConfidentialOmitted: f.isConfidentialOmitted,
          edgarAcceptanceTime: f.edgarAcceptanceTime,
          timestampPrecision: f.timestampPrecision,
          unitStatus: 'verified_anchored_1x',
          unitMultiplier: 1,
          denominatorStatus:
            f.tableEntryTotal === f.holdings.length && f.tableValueTotal === rowSum ? 'reconciled' : 'withheld_summary_mismatch',
          tableEntryTotal: f.tableEntryTotal,
          tableValueTotal: f.tableValueTotal,
          rowCount: f.holdings.length,
          contributing: true,
          sourceUrl: f.sourceUrl,
        },
      ],
      contributingHoldings: f.holdings.map((h) => {
        const m = mappingByCusip.get(h.cusip as string);
        const securityId = m?.securityId ?? `unresolved:${createHash('sha256').update(h.cusip as string).digest('hex').slice(0, 16)}`;
        return {
          positionKey: `${f.managerCik}:${quarter}:${securityId}`,
          securityId,
          mapped: m !== undefined,
          issuerCik: m?.issuerCik ?? null,
          ticker: m?.ticker ?? null,
          issuerName: m?.issuerName ?? h.nameOfIssuer,
          securityType: m?.securityType ?? h.securityType ?? 'other',
          sshPrnamt: h.sshPrnamt,
          sshPrnamtType: h.sshPrnamtType,
          putCall: h.putCall,
          normalizedValueExact: BigInt(Math.round((h.value ?? 0) * 1_000_000)),
          normalizedValueUsd: h.value ?? 0,
          sourceUrl: f.sourceUrl,
        };
      }),
    };
  });
}

describe('committed fixture (tests/fixtures/phase4-13f.json)', () => {
  const bundle = Form13fBundleInputSchema.parse(bundleRaw);

  it('parses against Form13fBundleInputSchema and uses seed activist CIKs', () => {
    expect(Form13fBundleInputSchema.safeParse(bundleRaw).success).toBe(true);
    expect(new Set(bundle.filings.map((f) => f.managerCik))).toEqual(new Set([ELLIOTT, STARBOARD, SABA, ICAHN]));
    expect(bundle.splitEvents).toEqual([expect.objectContaining({ securityId: VRTX, splitFactor: 2, status: 'verified' })]);
  });

  it('reconciles every summary page with its rows (Gate B)', () => {
    for (const f of bundle.filings) {
      expect(f.tableEntryTotal).toBe(f.holdings.length);
      expect(f.tableValueTotal).toBe(f.holdings.reduce((sum, h) => sum + (h.value ?? 0), 0));
    }
  });

  it('anchors every mapped row to >= 3 tight Form 4 prices within ±30 days at 1x scale (Gate A)', () => {
    const mappingByCusip = new Map((bundle.securityMappings ?? []).map((m) => [m.cusip as string, m]));
    for (const f of bundle.filings) {
      for (const h of f.holdings) {
        const m = mappingByCusip.get(h.cusip as string);
        if (!m) continue;
        const prices = (bundle.form4PriceAnchors ?? [])
          .filter((a) => a.securityId === m.securityId && daysBetween(a.transDate, f.periodOfReport) <= 30)
          .map((a) => a.pricePerShare)
          .sort((x, y) => x - y);
        expect(prices.length).toBeGreaterThanOrEqual(3);
        const med = median(prices);
        expect((quantile(prices, 0.75) - quantile(prices, 0.25)) / med).toBeLessThanOrEqual(0.35);
        expect(Math.abs((h.value as number) / h.sshPrnamt / med - 1)).toBeLessThan(0.05);
      }
    }
  });

  const result = compute13fCohortAnalytics(evaluateBundle(bundle), bundle.splitEvents);

  it('validates every computed object and leaks no raw CUSIP', () => {
    for (const m of result.managers) expect(Form13fManagerSummarySchema.safeParse(m).success).toBe(true);
    for (const positions of result.positionsByManagerQuarter.values()) {
      for (const p of positions) expect(Form13fPositionSchema.safeParse(p).success).toBe(true);
    }
    for (const e of [...result.edgesAll, ...result.edgesCommonStock]) {
      expect(Form13fOverlapEdgeSummarySchema.safeParse(e).success).toBe(true);
    }
    const serialized = JSON.stringify(
      {
        managers: result.managers,
        positions: [...result.positionsByManagerQuarter.entries()],
        edgesAll: result.edgesAll,
        edgesCommonStock: result.edgesCommonStock,
        filings: [...result.filingsByManagerQuarter.entries()],
      },
      (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value),
    );
    expect(serialized).not.toMatch(/cusip/i);
    for (const f of bundle.filings) for (const h of f.holdings) expect(serialized).not.toContain(h.cusip as string);
  });

  it('verifies Elliott and Starboard in both quarters, Saba in 2026Q3 only, and withholds Icahn', () => {
    expect(result.managers.map((m) => [m.managerCik, m.quarterLabel, m.status])).toEqual([
      [STARBOARD, '2026Q2', 'verified'],
      [ELLIOTT, '2026Q2', 'verified'],
      [ICAHN, '2026Q3', 'withheld_coverage'],
      [SABA, '2026Q3', 'verified'],
      [STARBOARD, '2026Q3', 'verified'],
      [ELLIOTT, '2026Q3', 'verified'],
    ]);
    const elliott = manager(result, ELLIOTT, '2026Q3');
    // The LUV call option is excluded from the denominator; KVUE's two rows aggregate.
    expect(elliott.reportedNonOptionShareValue).toBe(2_207_800_000);
    expect(elliott.positionCountN).toBe(6);
    expect(elliott.mappedPositionCount).toBe(5);
    expect(elliott.unmappedWeightPct as number).toBeLessThan(3);
    expect(pos(positionsOf(result, ELLIOTT, '2026Q3'), KVUE).shares).toBe(42_000_000);
    expect(manager(result, ICAHN, '2026Q3').reportedNonOptionShareValue).toBeNull();
  });

  it('computes Elliott VRTX split delta and Starboard exit/new deltas', () => {
    const vrtx = pos(positionsOf(result, ELLIOTT, '2026Q3'), VRTX);
    expect(vrtx.deltaStatus).toBe('held');
    expect(vrtx.splitFactorApplied).toBe(2);
    expect(vrtx.shareDeltaPct).toBeCloseTo(10, 10);
    const starboard = positionsOf(result, STARBOARD, '2026Q3');
    expect(pos(starboard, BLDR)).toMatchObject({ deltaStatus: 'exited', shareDeltaPct: -100, shares: 0 });
    expect(pos(starboard, VRTX)).toMatchObject({ deltaStatus: 'new_position', shareDeltaPct: null });
    for (const p of positionsOf(result, SABA, '2026Q3')) expect(p.deltaStatus).toBe('withheld_missing_or_partial_prior');
  });

  it('builds the Elliott/Starboard/Saba triangle, excluding withheld Icahn', () => {
    const q3 = result.edgesAll.filter((e) => e.quarterLabel === '2026Q3');
    expect(q3.map((e) => e.edgeId)).toEqual([
      `2026Q3:${STARBOARD}:${ELLIOTT}`,
      `2026Q3:${SABA}:${STARBOARD}`,
      `2026Q3:${SABA}:${ELLIOTT}`,
    ]);
    for (const e of result.edgesAll) {
      expect(e.managerACik).not.toBe(ICAHN);
      expect(e.managerBCik).not.toBe(ICAHN);
    }
    const es = q3[0];
    expect(es?.sharedHoldings.map((s) => s.securityId).sort()).toEqual([ACMI, KVUE, LUV, SPY, VRTX].sort());
    const esCommon = result.edgesCommonStock.find((e) => e.edgeId === es?.edgeId);
    expect(esCommon?.sharedHoldings.map((s) => s.securityId)).not.toContain(SPY);
    expect(esCommon?.sharedHoldingCount).toBe(4);
    expect(esCommon?.managerADenominatorUsd).toBe(es?.managerADenominatorUsd);
    // Saba's ECAT is a closed-end fund held only by Saba, so it never appears as a shared holding.
    expect(q3.flatMap((e) => e.sharedHoldings.map((s) => s.securityId))).not.toContain(ECAT);
  });
});
