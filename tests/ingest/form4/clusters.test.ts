import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import {
  CLUSTER_WINDOWS,
  DEFAULT_MIN_BUYER_USD,
  DEFAULT_MIN_CLUSTER_USD,
  DEFAULT_MIN_DISTINCT_OFFICERS,
  buildForm4Clusters,
  roundUsd,
} from '../../../src/ingest/form4/clusters.ts';
import {
  Form4ClusterDetailSchema,
  Form4FilingInputSchema,
  type Form4ClusterDetail,
  type Form4FilingInput,
} from '../../../src/shared/contracts.ts';
import { CEO, CFO, COO, TEN_PCT_CEO_TITLE, makeFiling } from './helpers.ts';

const fixture: Form4FilingInput[] = JSON.parse(
  await readFile(new URL('../../fixtures/phase3-form4.json', import.meta.url), 'utf8'),
);

const ISSUER = { ACMI: '0001900001', VRTX: '0001900002', BLDR: '0001900003', JNTF: '0001900004', AMND: '0001900005' };

function find(details: Form4ClusterDetail[], issuerCik: string) {
  return details.find((d) => d.cluster.issuerCik === issuerCik);
}

let seq = 0;
function buy(who: typeof CEO, date: string, shares: number, price: number, extra: Partial<Parameters<typeof makeFiling>[0]> = {}) {
  seq += 1;
  return makeFiling({
    accession: `0001999999-26-${String(seq).padStart(6, '0')}`,
    filingDate: date,
    owners: [who],
    lines: [{ date, shares, price }],
    ...extra,
  });
}

describe('constants', () => {
  it('exposes the default thresholds and windows', () => {
    expect(DEFAULT_MIN_BUYER_USD).toBe(25_000);
    expect(DEFAULT_MIN_CLUSTER_USD).toBe(100_000);
    expect(DEFAULT_MIN_DISTINCT_OFFICERS).toBe(2);
    expect(CLUSTER_WINDOWS).toEqual(['7d', '14d', '30d']);
    expect(roundUsd(333 * 10.333)).toBe(3440.89);
  });
});

describe('committed fixture (tests/fixtures/phase3-form4.json)', () => {
  it('is valid against Form4FilingInputSchema', () => {
    for (const filing of fixture) expect(Form4FilingInputSchema.safeParse(filing).success).toBe(true);
  });

  const result = buildForm4Clusters(fixture);

  it('validates every cluster detail and lists the expected issuers per window', () => {
    for (const window of CLUSTER_WINDOWS) {
      for (const detail of result.clustersByWindow[window]) expect(Form4ClusterDetailSchema.safeParse(detail).success).toBe(true);
    }
    const summary = (window: (typeof CLUSTER_WINDOWS)[number]) =>
      result.clustersByWindow[window].map((d) => `${d.cluster.ticker}:${d.cluster.status}`).sort();
    expect(summary('7d')).toEqual(['ACMI:verified', 'AMND:withheld', 'JNTF:withheld']);
    expect(summary('14d')).toEqual(['ACMI:verified', 'AMND:withheld', 'BLDR:verified', 'JNTF:withheld']);
    expect(summary('30d')).toEqual(['ACMI:verified', 'AMND:withheld', 'BLDR:verified', 'JNTF:withheld', 'VRTX:verified']);
  });

  it('ACMI: 3 officers in 7 days, CFO repeat buys collapsed, 4/A correction applied, exclusions audited', () => {
    const detail = find(result.clustersByWindow['7d'], ISSUER.ACMI)!;
    expect(detail.cluster).toMatchObject({
      clusterId: '0001900001:7d:2026-11-12',
      status: 'verified',
      windowStartDate: '2026-11-06',
      windowEndDate: '2026-11-12',
      distinctOfficerCount: 3,
      totalPurchaseCount: 4,
      totalShares: 6000,
      totalUsd: 301_300,
      officerTitles: ['Chief Executive Officer', 'Chief Financial Officer', 'Chief Operating Officer'],
      footnoteVerifiedOpenMarket: true,
      openMarketVerifiedCount: 1,
      withheldTradeCount: 0,
      withheldReasons: [],
      amendmentReconciledCount: 1,
      asOfAcceptanceTime: '2026-11-16T20:45:00.000Z',
      latestFilingDate: '2026-11-16',
    });
    expect(detail.cluster.totalUsd).toBeGreaterThan(300_000);

    const cfo = detail.officers.find((o) => o.officerName === 'CHEN DAVID')!;
    expect(cfo).toMatchObject({
      tradeCount: 2,
      totalShares: 1600,
      totalUsd: 79_300,
      avgPricePerShare: 49.5625,
      firstTransDate: '2026-11-09',
      lastTransDate: '2026-11-11',
      meetsBuyerThreshold: true,
    });
    const coo = detail.officers.find((o) => o.officerName === 'PATEL ANIL')!;
    expect(coo.totalUsd).toBe(102_000);
    expect(detail.officers.map((o) => o.officerName)).toEqual(['RIVERA MARIA', 'PATEL ANIL', 'CHEN DAVID']);

    const status = (name: string) => detail.trades.filter((t) => t.officerName === name).map((t) => t.tradeStatus);
    expect(status('STONE ROBERT')).toEqual(['excluded_non_officer']);
    expect(status('KIM LAURA')).toEqual(['excluded_plan_indicated']);
    expect(status('PATEL ANIL').sort()).toEqual(['attributed', 'superseded']);
    const superseded = detail.trades.find((t) => t.tradeStatus === 'superseded')!;
    expect(superseded).toMatchObject({ shares: 1500, totalUsd: 76_500, supersededByAccession: '0001910003-26-000105' });
    expect(detail.reconciliations).toHaveLength(1);
    expect(detail.reconciliations[0]).toMatchObject({ action: 'correct', targetLineId: superseded.tradeId });
    const ceoTrade = detail.trades.find((t) => t.officerName === 'RIVERA MARIA')!;
    expect(ceoTrade.footnoteVerifiedOpenMarket).toBe(true);
    expect(ceoTrade.openMarketEvidence).toMatch(/^F1: .*open market/);
  });

  it('VRTX: officers 18 days apart qualify only in the 30d window', () => {
    expect(find(result.clustersByWindow['7d'], ISSUER.VRTX)).toBeUndefined();
    expect(find(result.clustersByWindow['14d'], ISSUER.VRTX)).toBeUndefined();
    expect(find(result.clustersByWindow['30d'], ISSUER.VRTX)?.cluster).toMatchObject({
      clusterId: '0001900002:30d:2026-11-19',
      windowStartDate: '2026-10-21',
      status: 'verified',
      distinctOfficerCount: 2,
      totalUsd: 135_000,
    });
  });

  it('BLDR: officers 10 days apart qualify in 14d and 30d but not 7d', () => {
    expect(find(result.clustersByWindow['7d'], ISSUER.BLDR)).toBeUndefined();
    for (const window of ['14d', '30d'] as const) {
      expect(find(result.clustersByWindow[window], ISSUER.BLDR)?.cluster).toMatchObject({
        status: 'verified',
        windowEndDate: '2026-11-15',
        distinctOfficerCount: 2,
        totalUsd: 120_000,
      });
    }
  });

  it('JNTF: ambiguous joint filing surfaces as a withheld cluster', () => {
    const detail = find(result.clustersByWindow['7d'], ISSUER.JNTF)!;
    expect(detail.cluster).toMatchObject({
      status: 'withheld',
      windowEndDate: '2026-11-20',
      distinctOfficerCount: 1,
      totalUsd: 40_000,
      withheldTradeCount: 1,
      withheldReasons: ['unattributed_joint_filing'],
    });
    const joint = detail.trades.find((t) => t.isJointFiling)!;
    expect(joint).toMatchObject({ tradeStatus: 'unattributed_joint_filing', officerCik: null, totalUsd: 200_000 });
  });

  it('AMND: identical 4/A fill with only a broker footnote is withheld, never merged', () => {
    const detail = find(result.clustersByWindow['30d'], ISSUER.AMND)!;
    expect(detail.cluster).toMatchObject({
      status: 'withheld',
      distinctOfficerCount: 1,
      totalUsd: 30_000,
      withheldReasons: ['withheld_ambiguous_amendment'],
    });
    expect(detail.trades.map((t) => t.tradeStatus).sort()).toEqual(['attributed', 'withheld_ambiguous_amendment']);
    expect(detail.reconciliations.map((r) => r.action)).toEqual(['withheld_ambiguous_amendment']);
  });

  it('is deterministic regardless of input order', () => {
    const reversed = buildForm4Clusters([...fixture].reverse());
    expect(reversed).toEqual(result);
  });
});

describe('buildForm4Clusters thresholds and windows', () => {
  it('requires $25k per buyer and $100k per cluster (inclusive)', () => {
    const atThreshold = buildForm4Clusters([buy(CEO, '2026-11-02', 500, 50), buy(CFO, '2026-11-03', 1500, 50)]);
    expect(atThreshold.clustersByWindow['7d'][0]?.cluster).toMatchObject({ status: 'verified', totalUsd: 100_000 });

    const belowBuyer = buildForm4Clusters([
      buy(CEO, '2026-11-02', 499.9998, 50),
      buy(CFO, '2026-11-03', 3000, 50),
      buy(COO, '2026-11-03', 100, 50),
    ]);
    expect(belowBuyer.clustersByWindow['7d']).toEqual([]);

    const belowCluster = buildForm4Clusters([buy(CEO, '2026-11-02', 600, 50), buy(CFO, '2026-11-03', 600, 50)]);
    expect(belowCluster.clustersByWindow['30d']).toEqual([]);
    const relaxed = buildForm4Clusters([buy(CEO, '2026-11-02', 600, 50), buy(CFO, '2026-11-03', 600, 50)], { minClusterUsd: 60_000 });
    expect(relaxed.clustersByWindow['30d'][0]?.cluster.status).toBe('verified');
  });

  it('collapses repeat buys so one officer never counts twice', () => {
    const result = buildForm4Clusters([buy(CEO, '2026-11-02', 1000, 50), buy(CEO, '2026-11-03', 1000, 50), buy(CEO, '2026-11-04', 1000, 50)]);
    expect(result.clustersByWindow['7d']).toEqual([]);
  });

  it('uses inclusive calendar windows: 6 days apart is 7d, 7 days apart is not', () => {
    const inside = buildForm4Clusters([buy(CEO, '2026-11-01', 1000, 60), buy(CFO, '2026-11-07', 1000, 60)]);
    expect(inside.clustersByWindow['7d'][0]?.cluster.windowStartDate).toBe('2026-11-01');
    const outside = buildForm4Clusters([buy(CEO, '2026-11-01', 1000, 60), buy(CFO, '2026-11-08', 1000, 60)]);
    expect(outside.clustersByWindow['7d']).toEqual([]);
    expect(outside.clustersByWindow['14d'][0]?.cluster.status).toBe('verified');
  });

  it('picks the latest verified window per issuer', () => {
    const result = buildForm4Clusters([
      buy(CEO, '2026-09-01', 1000, 60),
      buy(CFO, '2026-09-02', 1000, 60),
      buy(CEO, '2026-11-01', 1000, 70),
      buy(COO, '2026-11-03', 1000, 70),
    ]);
    expect(result.clustersByWindow['7d']).toHaveLength(1);
    expect(result.clustersByWindow['7d'][0]?.cluster).toMatchObject({ windowEndDate: '2026-11-03', totalUsd: 140_000 });
  });

  it('excluded trades never count and never create a cluster on their own', () => {
    const result = buildForm4Clusters([
      buy(TEN_PCT_CEO_TITLE, '2026-11-02', 10_000, 50),
      buy(CEO, '2026-11-02', 10_000, 50, { aff10b5One: '1' }),
      buy(CFO, '2026-11-02', 10_000, 50, { aff10b5One: null }),
      buy(COO, '2022-11-02', 10_000, 50),
      buy(COO, '2026-11-03', 2_000, 50),
    ]);
    expect(CLUSTER_WINDOWS.flatMap((w) => result.clustersByWindow[w])).toEqual([]);
    expect(result.trades.map((t) => t.tradeStatus).sort()).toEqual([
      'attributed',
      'excluded_non_officer',
      'excluded_plan_indicated',
      'excluded_pre_mandate',
      'excluded_pre_mandate',
    ]);
  });

  it('ignores non-Code P lines', () => {
    const sale = makeFiling({
      accession: '0001999999-26-900001',
      filingDate: '2026-11-03',
      owners: [CFO],
      lines: [{ date: '2026-11-03', shares: 5000, price: 50, code: 'S' }],
    });
    const result = buildForm4Clusters([buy(CEO, '2026-11-02', 5000, 50), sale]);
    expect(result.trades).toHaveLength(1);
    expect(result.clustersByWindow['7d']).toEqual([]);
  });

  it('prefers the daily XML copy when the same accession also arrives from bulk TSV', () => {
    const daily = buy(CEO, '2026-11-02', 1000, 50);
    const bulk = { ...daily, sourceKind: 'bulk_tsv' as const, timestampPrecision: 'filing_date' as const, edgarAcceptanceTime: '2026-11-02T23:59:59.000Z' };
    const result = buildForm4Clusters([bulk, daily]);
    expect(result.trades).toHaveLength(1);
    expect(result.trades[0]?.timestampPrecision).toBe('acceptance_datetime');
  });
});

/**
 * Every set of up to four filings of one officer over two days: originals, and corrections and additions that name the first day, each
 * with no time or one of two. The later time is in the evening, so in UTC it falls on the next day.
 */
it('counts what dates, exact times and "an original comes first" prove, and nothing that they leave open', () => {
  const kinds = ['original', 'correct', 'add'] as const;
  const DAYS = ['2026-11-13', '2026-11-14'] as const;
  interface Shape { kind: (typeof kinds)[number]; day: 0 | 1; time: null | 0 | 1 }
  const shapes: Shape[] = kinds.flatMap((kind) => ([0, 1] as const).flatMap((day) => ([null, 0, 1] as const).map((time) => ({ kind, day, time }))));
  const REMARKS = { original: null, correct: 'This amendment corrects the share count originally reported.', add: 'This purchase was inadvertently omitted from the original Form 4.' };
  const accession = (i: number) => `0001910001-26-00010${i}`;
  const make = ({ kind }: Shape, i: number, filingDate: string, edgarAcceptanceTime: string | null): Form4FilingInput => ({
    ...makeFiling({
      accession: accession(i), filingDate, owners: [CEO], formType: kind === 'original' ? '4' : '4/A', dateOfOrigSub: kind === 'original' ? null : DAYS[0], remarks: REMARKS[kind],
      lines: [{ date: '2026-11-12', shares: 1500 + i, price: 51 }],
    }),
    timestampPrecision: edgarAcceptanceTime === null ? 'filing_date' : 'acceptance_datetime', edgarAcceptanceTime: edgarAcceptanceTime ?? `${filingDate}T23:59:59.000Z`,
  });
  const other = buy(CFO, '2026-11-10', 2000, 51);
  const read = (filings: Form4FilingInput[]) => {
    const { trades, clustersByWindow } = buildForm4Clusters([other, ...filings]);
    const status = new Map(trades.map((trade) => [trade.accession, trade.tradeStatus]));
    return { statuses: filings.map((filing) => status.get(filing.accession)!), latest: clustersByWindow['30d'][0]?.cluster.latestEdgarUrl };
  };
  const permutations = (items: number[]): number[][] => (items.length === 0 ? [[]] : items.flatMap((item) => permutations(items.filter((each) => each !== item)).map((rest) => [item, ...rest])));
  /** Whether it is known that the first of these came before the second. */
  const before = (a: Shape, b: Shape) => a.day < b.day || (a.day === b.day && a.time !== null && b.time !== null && a.time < b.time);
  const wrong: string[] = [];
  const seen = { sets: 0, proven: 0, open: 0 };
  const visit = (set: Shape[], from: number) => {
    if (set.length > 0) {
      seen.sets++;
      const say = (rule: string) => wrong.push(`${rule}: ${JSON.stringify(set)}`);
      const filings = set.map((shape, i) => make(shape, i, DAYS[shape.day], shape.time === null ? null : `2026-11-${13 + shape.day + shape.time}T${shape.time === 0 ? '15:00' : '00:15'}:00.000Z`));
      const { statuses, latest } = read(filings);
      if (JSON.stringify(read([...filings].reverse())) !== JSON.stringify({ statuses: [...statuses].reverse(), latest })) say('the input order counts');
      // The amendments and what they may amend. An original from the second day is not among it.
      const group = set.flatMap(({ kind, day }, i) => (kind !== 'original' || day === 0 ? [i] : []));
      const amendments = group.filter((i) => set[i]!.kind !== 'original');
      const possible = amendments.length > 0 && group.length - amendments.length !== 1 ? [] : permutations(group).filter((order) =>
        order.every((i, at) => order.slice(at + 1).every((j) => !before(set[j]!, set[i]!) && !(set[j]!.kind === 'original' && set[i]!.kind !== 'original'))));
      const got = group.map((i) => statuses[i]);
      // Each filing on a day of its own.
      const replays = possible.map((order) => {
        const replayed = read(order.map((i, at) => make(set[i]!, i, amendments.length === 0 ? DAYS[0] : `2026-11-${13 + at}`, null))).statuses;
        return JSON.stringify(group.map((i) => replayed[order.indexOf(i)]));
      });
      const withheld = got.every((status) => status === 'withheld_ambiguous_amendment');
      if (!withheld && group.length > 0 && !(replays.length > 0 && replays.every((replay) => replay === JSON.stringify(got)))) say(`counted ${got.join()}, could be ${replays.join(' or ')}`);
      // One order, or nothing that an order could change.
      if ((replays.length === 1 || amendments.length === 0) && replays[0] !== JSON.stringify(got)) say(`proven ${replays[0]}, but ${got.join()}`);
      if (group.length > 1) seen[replays.length === 1 ? 'proven' : 'open']++;
      // Nothing that is known to be later than the linked filing.
      const linked = set[filings.findIndex(({ edgarUrl }) => edgarUrl === latest)]!;
      if (possible.length > 0 && set.some((shape) => before(linked, shape) || (linked.kind === 'original' && linked.day === 0 && shape.kind !== 'original' && shape.day === 0))) say(`links to number ${set.indexOf(linked) + 1}`);
    }
    if (set.length < 4) for (let i = from; i < shapes.length; i++) visit([...set, shapes[i]!], i);
  };
  visit([], 0);
  expect({ wrong: wrong.length, first: wrong.slice(0, 5) }).toEqual({ wrong: 0, first: [] });
  expect([seen.sets, seen.proven > 100, seen.open > 100]).toEqual([7314, true, true]);
}, 60_000);
