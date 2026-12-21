import { describe, expect, it } from 'vitest';
import {
  Form13fFilingAuditSchema,
  Form13fFilingRawInputSchema,
  type Form13fFilingRawInput,
  type Form13fForm4PriceAnchorInput,
  type Form13fHoldingRawInput,
} from '../../../src/shared/contracts.ts';
import {
  computePeerReferencePrices,
  computePrimaryReferencePrices,
  computeQuantiles,
  evaluate13fBundle,
  evaluateDenominatorGate,
  evaluateUnitScaleGate,
  referencePriceKey,
  type ReferencePrice,
} from '../../../src/ingest/13f/gates.ts';

const PERIOD = '2026-09-30';
const Q = '2026Q3';
let accessionSeq = 0;

function row(securityId: string, value: number | null, shares: number, overrides: Partial<Form13fHoldingRawInput> = {}): Form13fHoldingRawInput {
  return {
    figi: securityId,
    nameOfIssuer: `ISSUER ${securityId}`,
    titleOfClass: 'COM',
    value,
    sshPrnamt: shares,
    sshPrnamtType: 'SH',
    putCall: null,
    securityType: 'common_stock',
    ...overrides,
  };
}

function filing(holdings: Form13fHoldingRawInput[], overrides: Partial<Form13fFilingRawInput> = {}): Form13fFilingRawInput {
  accessionSeq += 1;
  const cik = overrides.managerCik ?? `00019${String(accessionSeq).padStart(5, '0')}`;
  const accessionNumber = `${cik}-26-${String(accessionSeq).padStart(6, '0')}`;
  const total = holdings.reduce((acc, h) => acc + (h.value ?? 0), 0);
  return Form13fFilingRawInputSchema.parse({
    accessionNumber,
    managerCik: cik,
    managerName: `Manager ${cik}`,
    formType: '13F-HR',
    reportType: '13F HOLDINGS REPORT',
    periodOfReport: PERIOD,
    filingDate: '2026-11-14',
    edgarAcceptanceTime: '2026-11-14T21:00:00.000Z',
    timestampPrecision: 'acceptance_datetime',
    amendmentNo: null,
    amendmentType: null,
    isConfidentialOmitted: 'N',
    tableEntryTotal: holdings.length,
    tableValueTotal: total,
    sourceUrl: `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${accessionNumber.replace(/-/g, '')}/${accessionNumber}-index.htm`,
    holdings,
    ...overrides,
  });
}

const PRICE = 10;
/** One security per ratio, 100 shares at `ratio * PRICE`, all priced at `PRICE`. */
function ratioFixture(ratios: number[]) {
  const holdings = ratios.map((r, i) => row(`S${i}`, r * PRICE * 100, 100));
  const prices = new Map<string, ReferencePrice>(
    ratios.map((_, i) => [
      referencePriceKey(`S${i}`, Q),
      { securityId: `S${i}`, quarterLabel: Q, price: PRICE, source: 'form4_primary', observationCount: 3, dispersion: 0 },
    ]),
  );
  const f = filing(holdings);
  return { filing: f, resolved: holdings.map((h) => ({ securityId: h.figi! })), prices };
}

function gateA(ratios: number[], denominator: Parameters<typeof evaluateUnitScaleGate>[3] = 'reconciled') {
  const fx = ratioFixture(ratios);
  return evaluateUnitScaleGate(fx.filing, fx.resolved, fx.prices, denominator);
}

describe('computeQuantiles (R-7)', () => {
  it('interpolates linearly', () => {
    expect(computeQuantiles([1, 2, 3, 4])).toEqual({ q1: 1.75, median: 2.5, q3: 3.25, iqr: 1.5 });
    expect(computeQuantiles([1, 1, 1, 1, 1, 10])).toEqual({ q1: 1, median: 1, q3: 1, iqr: 0 });
    expect(computeQuantiles([7])).toEqual({ q1: 7, median: 7, q3: 7, iqr: 0 });
    expect(() => computeQuantiles([])).toThrow();
  });
});

describe('Gate B: evaluateDenominatorGate', () => {
  const base = { tableEntryTotal: 2, tableValueTotal: 1_000 };
  it.each<[string, Parameters<typeof evaluateDenominatorGate>[0], string]>([
    ['null row value (rule 0)', { ...base, holdings: [row('A', null, 1), row('B', 1_000, 1)] }, 'withheld_invalid_row_value'],
    ['negative row value (rule 0)', { ...base, holdings: [row('A', -5, 1), row('B', 1_005, 1)] }, 'withheld_invalid_row_value'],
    ['rule 0 beats a missing summary', { tableEntryTotal: null, tableValueTotal: null, holdings: [row('A', Number.NaN, 1)] }, 'withheld_invalid_row_value'],
    ['missing entry total', { ...base, tableEntryTotal: null, holdings: [row('A', 500, 1), row('B', 500, 1)] }, 'withheld_missing_summary'],
    ['missing value total', { ...base, tableValueTotal: null, holdings: [row('A', 500, 1), row('B', 500, 1)] }, 'withheld_missing_summary'],
    ['negative value total', { ...base, tableValueTotal: -1, holdings: [row('A', 500, 1), row('B', 500, 1)] }, 'withheld_missing_summary'],
    ['entry count mismatch', { ...base, holdings: [row('A', 1_000, 1)] }, 'withheld_summary_mismatch'],
    ['empty', { tableEntryTotal: 0, tableValueTotal: 0, holdings: [] }, 'reconciled_empty'],
    ['zero-value non-empty', { tableEntryTotal: 2, tableValueTotal: 0, holdings: [row('A', 0, 1), row('B', 0, 1)] }, 'reconciled_zero_value_nonempty'],
    ['within 0.5%', { ...base, holdings: [row('A', 500, 1), row('B', 504, 1)] }, 'reconciled'],
    ['within the $1 floor', { tableEntryTotal: 1, tableValueTotal: 10, holdings: [row('A', 11, 1)] }, 'reconciled'],
    ['beyond 0.5% (thousands vs dollars)', { tableEntryTotal: 1, tableValueTotal: 1_200, holdings: [row('A', 120, 1)] }, 'withheld_summary_mismatch'],
  ])('%s', (_label, input, expected) => {
    expect(evaluateDenominatorGate(input)).toBe(expected);
  });
});

describe('Gate A: evaluateUnitScaleGate', () => {
  it('verifies a tight 1x median with >= 3 anchors', () => {
    expect(gateA([1, 1.05, 0.98, 1.02])).toMatchObject({ unitStatus: 'verified_anchored_1x', unitMultiplier: 1, countIn1x: 4 });
  });

  it('verifies 1000x scaling (VALUE reported in thousands)', () => {
    expect(gateA([0.001, 0.00105, 0.00098])).toMatchObject({
      unitStatus: 'verified_anchored_1000x',
      unitMultiplier: 1000,
      countIn1000x: 3,
    });
  });

  it('vetoes a filing with anchors in both bands', () => {
    expect(gateA([0.001, 1, 1, 1, 1])).toMatchObject({ unitStatus: 'withheld_mixed_unit_conflict', unitMultiplier: null });
  });

  it('withholds a 10x outlier against five agreeing anchors (< 90% inside the 4x envelope)', () => {
    expect(gateA([10, 1, 1, 1, 1, 1])).toMatchObject({ unitStatus: 'withheld_scale_conflict_or_unanchored', unitMultiplier: null });
  });

  it('withholds a dispersed 1x median', () => {
    expect(gateA([0.6, 1, 1.9])).toMatchObject({ unitStatus: 'withheld_scale_conflict_or_unanchored' });
  });

  it('accepts 1-2 anchors only as low-anchor 1x with a reconciled denominator', () => {
    expect(gateA([1])).toMatchObject({ unitStatus: 'verified_low_anchor_1x', unitMultiplier: 1 });
    expect(gateA([0.8, 1.5])).toMatchObject({ unitStatus: 'verified_low_anchor_1x', unitMultiplier: 1 });
    expect(gateA([0.8, 1.5], 'withheld_summary_mismatch').unitStatus).toBe('withheld_scale_conflict_or_unanchored');
    expect(gateA([0.6, 1.9]).unitStatus).toBe('withheld_scale_conflict_or_unanchored');
    expect(gateA([0.001]).unitStatus).toBe('withheld_scale_conflict_or_unanchored');
    expect(gateA([]).unitStatus).toBe('withheld_scale_conflict_or_unanchored');
  });

  it('ignores option, principal-amount and unpriced rows, and aggregates rows per security', () => {
    const holdings = [
      row('S0', 400, 40),
      row('S0', 600, 60), // same security: one anchor at (1000 / 100) / 10 = 1
      row('S1', 999_999, 100, { putCall: 'Call' }),
      row('S2', 999_999, 100, { sshPrnamtType: 'PRN' }),
      row('UNPRICED', 999_999, 100),
    ];
    const prices = new Map<string, ReferencePrice>(
      ['S0', 'S1', 'S2'].map((id) => [
        referencePriceKey(id, Q),
        { securityId: id, quarterLabel: Q, price: PRICE, source: 'form4_primary', observationCount: 3, dispersion: 0 },
      ]),
    );
    const result = evaluateUnitScaleGate(filing(holdings), holdings.map((h) => ({ securityId: h.figi! })), prices, 'reconciled');
    expect(result.ratios).toEqual([1]);
    expect(result.unitStatus).toBe('verified_low_anchor_1x');
  });
});

describe('reference prices', () => {
  const anchor = (securityId: string, transDate: string, price: number, transCode: 'P' | 'S' = 'P'): Form13fForm4PriceAnchorInput => ({
    securityId,
    transDate,
    transCode,
    pricePerShare: price,
  });

  it('primary: >= 3 P/S trades within ±30 days and IQR/median <= 0.35', () => {
    const prices = computePrimaryReferencePrices(
      [
        anchor('A', '2026-09-01', 10),
        anchor('A', '2026-09-30', 10.5, 'S'),
        anchor('A', '2026-10-30', 9.8),
        anchor('A', '2026-08-30', 500), // 31 days before the period: excluded
        anchor('B', '2026-09-29', 10),
        anchor('B', '2026-09-28', 11), // only 2 trades
        anchor('C', '2026-09-29', 5),
        anchor('C', '2026-09-28', 10),
        anchor('C', '2026-09-27', 20), // IQR/median = 0.75
      ],
      ['A', 'B', 'C'].map((securityId) => ({ securityId, periodOfReport: PERIOD })),
    );
    expect([...prices.keys()]).toEqual([referencePriceKey('A', Q)]);
    expect(prices.get(referencePriceKey('A', Q))).toMatchObject({ price: 10, source: 'form4_primary', observationCount: 3 });
  });

  it('peer: >= 5 anchored filings, one aggregated observation each, IQR/median <= 0.15', () => {
    const anchoredFilings = [20, 20.2, 19.8, 20.1, 19.9].map((p) => {
      const holdings = [row('X', p * 40, 40), row('X', p * 60, 60)];
      return { filing: filing(holdings), resolved: holdings.map(() => ({ securityId: 'X' })), unitMultiplier: 1 };
    });
    const peer = computePeerReferencePrices(anchoredFilings, new Map());
    expect(peer.get(referencePriceKey('X', Q))).toMatchObject({ price: 20, source: 'peer_13f_anchored', observationCount: 5 });
    expect(computePeerReferencePrices(anchoredFilings.slice(0, 4), new Map()).size).toBe(0);

    const dispersed = [10, 20, 30, 40, 50].map((p) => {
      const holdings = [row('X', p * 100, 100)];
      return { filing: filing(holdings), resolved: [{ securityId: 'X' }], unitMultiplier: 1 };
    });
    expect(computePeerReferencePrices(dispersed, new Map()).size).toBe(0);
  });
});

describe('evaluate13fBundle', () => {
  const SEED_CIK = '0001791786';
  const anchors: Form13fForm4PriceAnchorInput[] = ['A', 'B', 'C'].flatMap((id, i) =>
    ['2026-09-20', '2026-09-25', '2026-10-05'].map((transDate) => ({
      securityId: `figi:${id}`,
      transDate,
      transCode: 'P' as const,
      pricePerShare: 10 * (i + 1),
    })),
  );
  const primaryPrice = { A: 10, B: 20, C: 30 } as const;
  const peerPrice = { X: 50, Y: 60, Z: 70 } as const;

  /** Non-seed peers anchored on A/B/C (one reports in thousands) that also hold X/Y/Z. */
  function peers(count: number): Form13fFilingRawInput[] {
    return Array.from({ length: count }, (_, k) => {
      const scale = k === count - 1 ? 1 / 1000 : 1;
      const jitter = 1 + (k - 2) * 0.002;
      const holdings = [
        ...Object.entries(primaryPrice).map(([id, p]) => row(id, p * 100 * scale, 100)),
        ...Object.entries(peerPrice).map(([id, p]) => row(id, p * jitter * 100 * scale, 100)),
      ];
      return filing(holdings, { isSeedCohort: false });
    });
  }

  function seedFiling(overrides: Partial<Form13fFilingRawInput> = {}) {
    const holdings = [
      row('X', peerPrice.X * 1_000, 1_000, { cusip: '000XXX111' }),
      row('Y', peerPrice.Y * 1_000, 1_000),
      row('Z', peerPrice.Z * 1_000, 1_000),
      row('Z', 5_000, 100, { putCall: 'Call' }),
    ];
    return filing(holdings, { managerCik: SEED_CIK, ...overrides });
  }

  it('prices seed-only securities from full-universe anchored peers (Pass 2) and returns only seed managers', () => {
    const seed = seedFiling();
    const result = evaluate13fBundle({ filings: [...peers(5), seed], form4PriceAnchors: anchors });
    expect(result.managerQuarters).toHaveLength(1);
    const [mq] = result.managerQuarters;
    expect(mq).toMatchObject({
      managerCik: SEED_CIK,
      quarterLabel: Q,
      coverageStatus: 'full_eligible',
      sequenceStatus: 'verified',
    });
    expect(mq!.filings).toHaveLength(1);
    expect(Form13fFilingAuditSchema.parse(mq!.filings[0])).toMatchObject({
      unitStatus: 'verified_anchored_1x',
      unitMultiplier: 1,
      denominatorStatus: 'reconciled',
      contributing: true,
      rowCount: 4,
      amendmentNo: 0,
    });
    const peerRefs = result.referencePrices.filter((p) => p.source === 'peer_13f_anchored');
    expect(peerRefs.map((p) => [p.securityId, p.observationCount])).toEqual([
      ['figi:X', 5],
      ['figi:Y', 5],
      ['figi:Z', 5],
    ]);
    expect(peerRefs[0]!.price).toBeCloseTo(50, 6);
    expect(result.referencePrices.filter((p) => p.source === 'form4_primary').map((p) => p.securityId)).toEqual([
      'figi:A',
      'figi:B',
      'figi:C',
    ]);

    expect(mq!.contributingHoldings.map((h) => [h.securityId, h.positionKey, h.normalizedValueExact, h.normalizedValueUsd])).toEqual([
      ['figi:X', 'figi:X', 50_000_000_000n, 50_000],
      ['figi:Y', 'figi:Y', 60_000_000_000n, 60_000],
      ['figi:Z', 'figi:Z', 70_000_000_000n, 70_000],
      ['figi:Z', 'figi:Z|SH|Call', 5_000_000_000n, 5_000],
    ]);
    // Raw CUSIPs never leave the resolver.
    const json = JSON.stringify(result, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
    expect(json).not.toContain('"cusip"');
    expect(json).not.toContain('000XXX111');
  });

  it('withholds the seed filing when fewer than 5 peers are anchored', () => {
    const result = evaluate13fBundle({ filings: [...peers(4), seedFiling()], form4PriceAnchors: anchors });
    expect(result.managerQuarters[0]!.filings[0]!.unitStatus).toBe('withheld_scale_conflict_or_unanchored');
    expect(result.managerQuarters[0]!.contributingHoldings).toEqual([]);
  });

  it('does not use anchored prices from holdings that peer restatements superseded', () => {
    const originals = peers(5);
    const restatements = originals.map((peer) => filing(peer.holdings.slice(0, 3), {
      managerCik: peer.managerCik,
      isSeedCohort: false,
      formType: '13F-HR/A',
      amendmentNo: 1,
      amendmentType: 'RESTATEMENT',
      edgarAcceptanceTime: '2026-11-20T21:00:00.000Z',
    }));
    const result = evaluate13fBundle({
      filings: [...originals, ...restatements, seedFiling()],
      form4PriceAnchors: anchors,
    });
    expect(result.referencePrices.filter((p) => p.source === 'peer_13f_anchored')).toEqual([]);
    expect(result.managerQuarters[0]!.filings[0]!.unitStatus).toBe('withheld_scale_conflict_or_unanchored');
  });

  it('keeps Gates A and B decoupled ($120 of rows vs a $1,200 summary)', () => {
    const holdings = [row('A', 40, 4), row('B', 40, 2), row('C', 40, 4 / 3)];
    const f = filing(holdings, { managerCik: SEED_CIK, tableValueTotal: 1_200 });
    const [mq] = evaluate13fBundle({ filings: [f], form4PriceAnchors: anchors }).managerQuarters;
    expect(mq!.filings[0]).toMatchObject({ unitStatus: 'verified_anchored_1x', denominatorStatus: 'withheld_summary_mismatch' });
  });

  it('scales a 1000x filing to exact micro-USD and gates each NEW HOLDINGS amendment on its own', () => {
    const initial = filing(
      [row('A', 1, 100), row('B', 2, 100), row('C', 3, 100)],
      { managerCik: SEED_CIK, accessionNumber: '0001791786-26-000001' },
    );
    const amendment = filing([row('A', 0.5, 50)], {
      managerCik: SEED_CIK,
      accessionNumber: '0001791786-26-000002',
      formType: '13F-HR/A',
      amendmentNo: 1,
      amendmentType: 'NEW HOLDINGS',
      edgarAcceptanceTime: '2026-11-20T21:00:00.000Z',
    });
    const [mq] = evaluate13fBundle({ filings: [amendment, initial], form4PriceAnchors: anchors }).managerQuarters;
    expect(mq!.filings.map((f) => [f.accessionNumber, f.unitStatus, f.unitMultiplier, f.contributing])).toEqual([
      ['0001791786-26-000001', 'verified_anchored_1000x', 1000, true],
      ['0001791786-26-000002', 'withheld_scale_conflict_or_unanchored', null, true],
    ]);
    // The amendment's only anchor sits in the 1000x band, which a 1-2 anchor filing cannot verify,
    // so only the initial's rows are normalized.
    expect(mq!.contributingHoldings.map((h) => h.normalizedValueExact)).toEqual([1_000_000_000n, 2_000_000_000n, 3_000_000_000n]);
  });

  it('reports pre-2023 filings separately and leaves them out of every manager-quarter', () => {
    const old = filing([], { managerCik: SEED_CIK, periodOfReport: '2022-12-31', filingDate: '2023-02-14' });
    const result = evaluate13fBundle({ filings: [old] });
    expect(result.managerQuarters).toEqual([]);
    expect(result.excludedPre2023).toEqual({ count: 1, accessions: [old.accessionNumber] });
  });
});
