import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildRelease, MANIFEST_FILE, releasesDirFor } from '../../src/db/builder.ts';
import { SnapshotManager } from '../../src/db/snapshot-manager.ts';
import { hashCusip, managerQuarterKey, run13fPipeline } from '../../src/ingest/13f/index.ts';
import type { Form4PriceTrade } from '../../src/ingest/13f/form4-price-anchors.ts';
import {
  Form13fFilingRawInputSchema,
  type Form13fForm4PriceAnchorInput,
  type Form13fSecurityMappingInput,
  type Form13fSplitEventInput,
} from '../../src/shared/contracts.ts';

const CUSIP = '037833100';
const FIGI = 'BBG000B9XRY4';
const OTHER_FIGI = 'BBG000BPH459';
const CANONICAL = `cusip:${hashCusip(CUSIP)}`;
const LEGACY = `figi:${FIGI}`;
const ISSUER = '0001991080';
const MANAGERS = ['0001991081', '0001991082'];
const companyTickers = [{ cik: ISSUER, ticker: 'TEST', title: 'Example Software Inc.', observedOn: '2026-05-01' }];
const split: Form13fSplitEventInput = {
  securityId: LEGACY, fromQuarter: '2026Q2', toQuarter: '2026Q3', splitFactor: 2, status: 'verified',
};

function filing(managerCik: string, quarter: 2 | 3, cusip = CUSIP, figi: string | null = FIGI) {
  const filingDate = quarter === 2 ? '2026-08-12' : '2026-11-13';
  return Form13fFilingRawInputSchema.parse({
    accessionNumber: `${managerCik}-26-00000${quarter}`,
    managerCik,
    managerName: `Manager ${managerCik}`,
    formType: '13F-HR',
    reportType: '13F HOLDINGS REPORT',
    periodOfReport: quarter === 2 ? '2026-06-30' : '2026-09-30',
    filingDate,
    edgarAcceptanceTime: `${filingDate}T23:59:59Z`,
    timestampPrecision: 'filing_date',
    amendmentNo: null,
    amendmentType: null,
    isConfidentialOmitted: 'N',
    tableEntryTotal: 1,
    tableValueTotal: 1000,
    sourceUrl: 'https://example.test/filing',
    holdings: [{
      cusip,
      figi,
      nameOfIssuer: 'EXAMPLE SOFTWARE INC',
      titleOfClass: 'COM',
      value: 1000,
      sshPrnamt: quarter === 2 ? 50 : 100,
      sshPrnamtType: 'SH',
      putCall: null,
      securityType: 'common_stock',
    }],
  });
}

function prices(securityId: string, quarter: 2 | 3, count = 3): Form13fForm4PriceAnchorInput[] {
  return Array.from({ length: count }, () => ({
    securityId,
    transDate: quarter === 2 ? '2026-06-29' : '2026-09-29',
    transCode: 'P',
    pricePerShare: quarter === 2 ? 20 : 10,
  }));
}

function nativePrices(count: number): Form4PriceTrade[] {
  return prices(CANONICAL, 3, count).map((price, i) => ({
    tradeId: `trade-${i}`,
    issuerCik: ISSUER,
    transDate: price.transDate,
    transCode: price.transCode,
    pricePerShare: price.pricePerShare,
    securityTitle: 'Common Stock',
  }));
}

const twoQuarters = MANAGERS.flatMap((cik) => [filing(cik, 2), filing(cik, 3)]);
const currentKey = managerQuarterKey(MANAGERS[0]!, '2026Q3');

describe('dated aliases for supplied 13F valuation references', () => {
  it.each([LEGACY, CANONICAL])('applies the same anchors and split under %s', (key) => {
    const { cohort, evaluated } = run13fPipeline({
      filings: twoQuarters,
      form4PriceAnchors: [...prices(key, 2), ...prices(key, 3)],
      splitEvents: [{ ...split, securityId: key }],
    }, { companyTickers });
    expect(cohort.managers.map((manager) => manager.status)).toEqual(Array(4).fill('verified'));
    expect(evaluated.referencePrices.map(({ securityId, observationCount }) => [securityId, observationCount]))
      .toEqual([[CANONICAL, 3], [CANONICAL, 3]]);
    expect(cohort.positionsByManagerQuarter.get(currentKey)).toMatchObject([
      { securityId: CANONICAL, shares: 100, deltaStatus: 'held', shareDeltaPct: 0, splitFactorApplied: 2 },
    ]);
  });

  it('does not apply an alias to an earlier price period before the FIGI was reported', () => {
    const filings = MANAGERS.flatMap((cik) => [filing(cik, 2, CUSIP, null), filing(cik, 3)]);
    const laterOnly = run13fPipeline({
      filings,
      form4PriceAnchors: [...prices(LEGACY, 2), ...prices(LEGACY, 3)],
    }, { companyTickers });
    expect(laterOnly.evaluated.referencePrices.map((price) => price.quarterLabel)).toEqual(['2026Q3']);
    expect(laterOnly.cohort.managers.map((m) => m.status)).toEqual([
      'withheld_unit_scale', 'withheld_unit_scale', 'verified', 'verified',
    ]);

    const { cohort } = run13fPipeline({
      filings,
      form4PriceAnchors: [...prices(CANONICAL, 2), ...prices(LEGACY, 3)],
      splitEvents: [split],
    }, { companyTickers });
    expect(cohort.positionsByManagerQuarter.get(currentKey)).toMatchObject([
      { securityId: CANONICAL, deltaStatus: 'held', shareDeltaPct: 0, splitFactorApplied: 2 },
    ]);
  });

  it.each([
    { scenario: 'two FIGIs for one CUSIP', cusip: CUSIP, figi: OTHER_FIGI },
    { scenario: 'the same FIGI for two CUSIPs', cusip: '594918104', figi: FIGI },
  ])('leaves anchors and splits untranslated for $scenario', ({ cusip, figi }) => {
    const filings = [filing(MANAGERS[0]!, 2), filing(MANAGERS[0]!, 3), filing(MANAGERS[1]!, 3, cusip, figi)];
    const { evaluated } = run13fPipeline({
      filings,
      form4PriceAnchors: [...prices(LEGACY, 2), ...prices(LEGACY, 3), ...prices(`figi:${OTHER_FIGI}`, 3)],
      splitEvents: [split],
    }, { companyTickers });
    expect(evaluated.referencePrices.map((p) => p.quarterLabel)).toEqual(['2026Q2']);
    expect(evaluated.splitEvents).toEqual([split]);
  });

  it('honors the winning dated explicit ID and its FIGI once the mapping becomes effective', () => {
    const curated: Form13fSecurityMappingInput = {
      cusip: CUSIP,
      figi: FIGI,
      issuerCik: ISSUER,
      issuerName: 'Example Software Inc.',
      securityId: 'sec:curated',
      securityType: 'common_stock',
      source: '13d_xml',
      effectiveDate: '2026-07-01',
    };
    const filings = twoQuarters.map((entry) => ({
      ...entry,
      holdings: entry.holdings.map((holding) => ({ ...holding, figi: null })),
    }));
    const { evaluated } = run13fPipeline({
      filings,
      securityMappings: [curated],
      form4PriceAnchors: [...prices(LEGACY, 2), ...prices(LEGACY, 3), ...prices(curated.securityId, 3, 2)],
    }, { companyTickers });
    expect(evaluated.referencePrices).toMatchObject([
      { securityId: curated.securityId, quarterLabel: '2026Q3', observationCount: 3 },
    ]);
  });

  it.each([
    { supplied: 2, canonical: 2, native: 2, counted: 0 },
    { supplied: 3, canonical: 2, native: 1, counted: 3 },
    { supplied: 2, canonical: 3, native: 5, counted: 5 },
  ])('counts the maximum equivalent multiplicity of $supplied / $canonical / $native', ({ supplied, canonical, native, counted }) => {
    const { evaluated } = run13fPipeline({
      filings: MANAGERS.map((cik) => filing(cik, 3)),
      form4PriceAnchors: [...prices(LEGACY, 3, supplied), ...prices(CANONICAL, 3, canonical)],
    }, { companyTickers, form4PriceTrades: nativePrices(native) });
    expect(evaluated.referencePrices.map((p) => p.observationCount)).toEqual(counted === 0 ? [] : [counted]);
  });

  it('counts a repeated native trade ID only once', () => {
    const native = nativePrices(2);
    const { evaluated } = run13fPipeline({ filings: MANAGERS.map((cik) => filing(cik, 3)) }, {
      companyTickers,
      form4PriceTrades: [...native, native[0]!],
    });
    expect(evaluated.referencePrices).toEqual([]);
  });

  it('treats conflicting split factors on equivalent keys as weak consensus', () => {
    const { cohort } = run13fPipeline({
      filings: twoQuarters,
      form4PriceAnchors: [...prices(LEGACY, 2), ...prices(CANONICAL, 3)],
      splitEvents: [split, { ...split, securityId: CANONICAL, splitFactor: 3 }],
    }, { companyTickers });
    expect(cohort.positionsByManagerQuarter.get(currentKey)).toMatchObject([
      { deltaStatus: 'withheld_weak_split_consensus', shareDeltaPct: null },
    ]);
  });

  it('publishes and replays legacy anchors and duplicated split keys through the bounded reader', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ar-13f-reference-aliases-'));
    const manager = new SnapshotManager({ releasesDir: releasesDirFor(dataDir), pollIntervalMs: 60_000 });
    try {
      const rawDir = join(dataDir, 'raw', '13f');
      await mkdir(rawDir, { recursive: true });
      const bundle = {
        filings: twoQuarters,
        form4PriceAnchors: [...prices(LEGACY, 2), ...prices(LEGACY, 3), ...prices(CANONICAL, 3, 2)],
        splitEvents: [split, { ...split, securityId: CANONICAL }],
      };
      await Promise.all([
        writeFile(join(rawDir, 'reference-aliases.json'), JSON.stringify(bundle)),
        writeFile(join(rawDir, 'company_tickers-2026-05-01.json'), JSON.stringify(
          companyTickers.map((entry) => ({ cik_str: entry.cik, ticker: entry.ticker, title: entry.title })),
        )),
      ]);
      const original = await buildRelease({ dataDir, releaseId: 'reference-aliases' });
      await manager.start();
      const holdings = (await manager.getManagerHoldings(MANAGERS[0]!, { quarter: '2026Q3' }))!.data;
      expect(holdings.manager.status).toBe('verified');
      expect(holdings.positions).toMatchObject([{ securityId: CANONICAL, shareDeltaPct: 0, splitFactorApplied: 2 }]);
      expect((await manager.getOverlap()).data.edges).toMatchObject([{ overlapPct: 100 }]);

      const replay = await buildRelease({
        dataDir,
        releaseId: 'reference-replay',
        fromManifestPath: join(releasesDirFor(dataDir), original.releaseId, MANIFEST_FILE),
      });
      expect(replay.inputs).toEqual(original.inputs);
      await manager.refresh();
      expect((await manager.getManagerHoldings(MANAGERS[0]!, { quarter: '2026Q3' }))!.data).toEqual(holdings);
    } finally {
      await manager.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
