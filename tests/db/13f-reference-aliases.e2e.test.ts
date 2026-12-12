import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildRelease, MANIFEST_FILE, mergeForm13fBundles, releasesDirFor } from '../../src/db/builder.ts';
import { SnapshotManager } from '../../src/db/snapshot-manager.ts';
import { hashCusip, managerQuarterKey, run13fPipeline, SecurityResolver } from '../../src/ingest/13f/index.ts';
import type { Form4PriceTrade } from '../../src/ingest/13f/form4-price-anchors.ts';
import {
  Form13fFilingRawInputSchema,
  type Form13fBundleInput,
  type Form13fForm4PriceAnchorInput,
  type Form13fSecurityMappingInput,
  type Form13fSplitEventInput,
  type Form4FilingInput,
} from '../../src/shared/contracts.ts';
import { CEO, makeFiling as makeForm4Filing } from '../ingest/form4/helpers.ts';

const CUSIP = '037833100';
const FIGI = 'BBG000B9XRY4';
const OTHER_FIGI = 'BBG000BPH459';
const CANONICAL = `cusip:${hashCusip(CUSIP)}`;
const LEGACY = `figi:${FIGI}`;
const OTHER_CUSIP = '594918104';
const OTHER_MANAGER = '0001991083';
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
const curated: Form13fSecurityMappingInput = {
  cusip: CUSIP,
  figi: FIGI,
  issuerCik: ISSUER,
  issuerName: 'Example Software Inc.',
  securityId: 'sec:curated',
  securityType: 'common_stock',
  source: '13d_xml',
  effectiveDate: '2026-01-01',
};
const otherOwner: Form13fSecurityMappingInput = {
  ...curated,
  cusip: OTHER_CUSIP,
  issuerCik: '0001991090',
  issuerName: 'Other Issuer',
  securityId: LEGACY,
};

async function publishAndReplay(
  bundle: Form13fBundleInput, withDirectory: boolean, form4Filings: ReadonlyArray<Form4FilingInput> = [],
) {
  const dataDir = await mkdtemp(join(tmpdir(), 'ar-13f-resolution-'));
  const manager = new SnapshotManager({ releasesDir: releasesDirFor(dataDir), pollIntervalMs: 60_000 });
  try {
    const rawDir = join(dataDir, 'raw', '13f');
    await mkdir(rawDir, { recursive: true });
    await writeFile(join(rawDir, 'resolution.json'), JSON.stringify(bundle));
    if (form4Filings.length > 0) {
      const form4Dir = join(dataDir, 'raw', 'form4');
      await mkdir(form4Dir, { recursive: true });
      await writeFile(join(form4Dir, 'foreign-trades.json'), JSON.stringify(form4Filings));
    }
    if (withDirectory) {
      await writeFile(join(rawDir, 'company_tickers-2026-05-01.json'), JSON.stringify(
        companyTickers.map((entry) => ({ cik_str: entry.cik, ticker: entry.ticker, title: entry.title })),
      ));
    }
    const original = await buildRelease({ dataDir, releaseId: 'resolution' });
    await manager.start();
    const snapshot = async () => ({
      holdings: (await manager.getManagerHoldings(MANAGERS[0]!, { quarter: '2026Q3' }))!.data,
      edges: (await manager.getOverlap({ quarter: '2026Q3' })).data.edges,
    });
    const result = await snapshot();
    const replay = await buildRelease({
      dataDir,
      releaseId: 'resolution-replay',
      fromManifestPath: join(releasesDirFor(dataDir), original.releaseId, MANIFEST_FILE),
    });
    expect(replay.inputs).toEqual(original.inputs);
    await manager.refresh();
    expect(await snapshot()).toEqual(result);
    return result;
  } finally {
    await manager.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}

describe('dated aliases for supplied 13F valuation references', () => {
  it.each([
    { anchorId: LEGACY, splitId: LEGACY, expected: 'withheld_unit_scale', factor: null },
    { anchorId: CANONICAL, splitId: LEGACY, expected: 'verified', factor: 1 },
    { anchorId: CANONICAL, splitId: CANONICAL, expected: 'verified', factor: 2 },
  ])('keeps a supplied hash stable without any raw A, using $anchorId prices and a $splitId split',
    async ({ anchorId, splitId, expected, factor }) => {
      const { holdings, edges } = await publishAndReplay({
        filings: twoQuarters.map((entry) => ({
          ...entry,
          holdings: entry.holdings.map((holding) => ({ ...holding, cusip: undefined, cusipHash: hashCusip(CUSIP) })),
        })),
        securityMappings: [{ ...otherOwner, source: 'infotable_figi' }],
        form4PriceAnchors: [...prices(anchorId, 2), ...prices(anchorId, 3)].map((anchor) => ({
          ...anchor,
          issuerCik: anchorId === LEGACY ? otherOwner.issuerCik : ISSUER,
        })),
        splitEvents: [{ ...split, securityId: splitId }],
      }, true);
      expect(holdings.manager.status).toBe(expected);
      expect(edges).toHaveLength(factor === null ? 0 : 1);
      if (factor !== null) {
        expect(holdings.positions).toMatchObject([{
          securityId: CANONICAL, issuerCik: null, splitFactorApplied: factor, shareDeltaPct: factor === 2 ? 0 : 100,
        }]);
      }
    },
  );

  it.each([false, true])('reconciles a hashless declaration with its CUSIP binding in release and replay, reverse=%s',
    async (reverse) => {
      const january: Form13fSecurityMappingInput = {
        ...otherOwner, cusip: undefined, securityId: 'sec:bound-owner', source: 'infotable_figi',
      };
      const may = { ...january, cusip: OTHER_CUSIP, effectiveDate: '2026-05-01' };
      for (const newest of [may, { ...may, figi: OTHER_FIGI }]) {
        const securityMappings = reverse ? [newest, january] : [january, newest];
        const tagged = await publishAndReplay({
          filings: twoQuarters,
          securityMappings,
          form4PriceAnchors: [...prices(LEGACY, 2), ...prices(LEGACY, 3)]
            .map((anchor) => ({ ...anchor, issuerCik: otherOwner.issuerCik })),
          splitEvents: [split],
        }, false);
        expect(tagged.holdings.manager.status).toBe('withheld_unit_scale');
        expect(tagged.edges).toEqual([]);

        const exact = await publishAndReplay({
          filings: twoQuarters,
          securityMappings,
          form4PriceAnchors: [...prices(CANONICAL, 2), ...prices(CANONICAL, 3)],
          splitEvents: [{ ...split, securityId: CANONICAL }],
        }, false);
        expect(exact.holdings.manager.status).toBe('verified');
        expect(exact.holdings.positions).toMatchObject([{
          securityId: CANONICAL, issuerCik: null, shareDeltaPct: 0, splitFactorApplied: 2,
        }]);
      }
    },
    15_000,
  );

  it.each([false, true])('applies a bound declaration on its effective day across all holding inputs, reverse=%s', (reverse) => {
    const january: Form13fSecurityMappingInput = {
      ...otherOwner, cusip: undefined, securityId: 'sec:bound-owner', source: 'infotable_figi',
    };
    const may = { ...january, cusip: OTHER_CUSIP, effectiveDate: '2026-05-01' };
    const holding = twoQuarters[0]!.holdings[0]!;
    const variants = [holding, { ...holding, cusip: undefined, cusipHash: hashCusip(CUSIP) }];
    const figiOnly = { ...holding, cusip: undefined };
    for (const newest of [may, { ...may, figi: OTHER_FIGI }]) {
      const resolver = new SecurityResolver(reverse ? [newest, january] : [january, newest]);
      for (const candidate of [...variants, figiOnly]) {
        expect(resolver.resolve(candidate, '2026-04-30')).toMatchObject({
          securityId: january.securityId, issuerCik: january.issuerCik,
        });
      }
      for (const date of ['2026-05-01', '2026-05-02']) {
        for (const candidate of variants) {
          expect(resolver.resolve(candidate, date)).toMatchObject({ securityId: CANONICAL, issuerCik: null });
        }
        expect(resolver.resolve(figiOnly, date)).toMatchObject(newest.figi === FIGI
          ? { securityId: newest.securityId, issuerCik: newest.issuerCik }
          : { securityId: LEGACY, issuerCik: null });
        expect(resolver.resolve({ ...figiOnly, figi: newest.figi, cusipHash: hashCusip(OTHER_CUSIP) }, date))
          .toMatchObject({ securityId: newest.securityId, issuerCik: newest.issuerCik });
      }
    }
  });

  it('prefers corroborated raw FIGI evidence over a conflicting supplied hash and rejects mixed raw/hash claims', () => {
    const hold = twoQuarters[0]!.holdings[0]!;
    const honest = filing(OTHER_MANAGER, 2, OTHER_CUSIP, FIGI);
    const disputed = { ...hold, cusip: undefined, cusipHash: hashCusip(CUSIP) };
    const corroboration = [
      honest,
      { ...twoQuarters[0]!, holdings: [disputed] },
    ];
    const resolver = new SecurityResolver([curated, otherOwner], companyTickers, {}, corroboration);
    const period = '2026-06-30';
    expect(resolver.resolve(disputed, period)).toMatchObject({
      securityId: CANONICAL, mapped: false, issuerCik: null,
    });
    expect(resolver.resolve({ ...hold, cusipHash: hashCusip(OTHER_CUSIP) }, period)).toMatchObject({
      securityId: CANONICAL, mapped: false, issuerCik: null,
    });
    expect(resolver.resolve(honest.holdings[0]!, period)).toMatchObject({
      securityId: LEGACY, mapped: true, issuerCik: otherOwner.issuerCik,
    });
  });

  it('keeps an exact manual hash mapping while a bare supplied hash cannot authorize issuer inference', () => {
    const holding = { ...twoQuarters[0]!.holdings[0]!, cusip: undefined, cusipHash: hashCusip(CUSIP) };
    const evidence = { issuerCusips: [{
      cusipHash: hashCusip(CUSIP), effectiveDate: '2026-05-01', issuerCik: ISSUER, issuerName: curated.issuerName,
    }] };
    expect(new SecurityResolver([], companyTickers, evidence).resolve(holding, '2026-06-30')).toMatchObject({
      securityId: CANONICAL, issuerCik: null, source: 'infotable_figi',
    });
    expect(new SecurityResolver([{ ...curated, cusip: undefined, cusipHash: hashCusip(CUSIP) }], companyTickers, evidence)
      .resolve(holding, '2026-06-30')).toMatchObject({ securityId: curated.securityId, issuerCik: ISSUER, source: '13d_xml' });
  });

  it.each([false, true])('keeps an active FIGI-only claim ahead of a vendor mapping, reverse=%s', (reverse) => {
    const january = { ...curated, source: 'infotable_figi' as const, cusip: undefined };
    const march = { ...filing(OTHER_MANAGER, 2), periodOfReport: '2026-03-31', isSeedCohort: false };
    const may = {
      ...curated, source: 'openfigi' as const, securityId: 'sec:vendor', figi: OTHER_FIGI, effectiveDate: '2026-05-01',
    };
    const { cohort, evaluated } = run13fPipeline({
      filings: [march, ...twoQuarters.map((entry) => ({
        ...entry, holdings: entry.holdings.map((h) => ({ ...h, cusip: undefined })),
      }))],
      securityMappings: reverse ? [may, january] : [january, may],
      form4PriceAnchors: [...prices(LEGACY, 2), ...prices(LEGACY, 3)].map((p) => ({ ...p, issuerCik: ISSUER })),
      splitEvents: [split],
    });
    expect(evaluated.referencePrices.map((p) => p.securityId)).toEqual([january.securityId, january.securityId]);
    expect(cohort.managers.map((m) => m.status)).toEqual(Array(4).fill('verified'));
    expect(cohort.positionsByManagerQuarter.get(currentKey)).toMatchObject([{
      securityId: january.securityId, issuerCik: ISSUER, splitFactorApplied: 2, shareDeltaPct: 0,
    }]);
  });

  it('does not resurrect a FIGI retired by a newer declaration through an older observed CUSIP pair', () => {
    const earlier = filing(OTHER_MANAGER, 2, OTHER_CUSIP, FIGI);
    const previous = { ...otherOwner, source: 'infotable_figi' as const, securityId: 'sec:updated' };
    const changed = { ...previous, figi: OTHER_FIGI, effectiveDate: '2026-07-01' };
    const resolver = new SecurityResolver([previous, changed], [], {}, [earlier]);
    const holding = { ...earlier.holdings[0]!, cusip: undefined };
    expect(resolver.resolve(holding, '2026-06-30'))
      .toMatchObject({ issuerCik: otherOwner.issuerCik, securityId: previous.securityId });
    expect(resolver.resolve(holding, '2026-09-30')).toMatchObject({ issuerCik: null, mapped: false, source: 'unresolved' });
    expect(resolver.resolve(earlier.holdings[0]!, '2026-09-30'))
      .toMatchObject({ issuerCik: otherOwner.issuerCik, securityId: changed.securityId });
  });

  it.each([
    { source: '13d_xml', reverse: false }, { source: '13d_xml', reverse: true },
    { source: 'company_tickers', reverse: false }, { source: 'company_tickers', reverse: true },
  ])('rejects retired FIGI links before $source inference, reverse=$reverse', ({ source, reverse }) => {
    const january = { ...curated, source: 'infotable_figi' as const, cusip: undefined };
    const may = { ...january, cusip: CUSIP, figi: OTHER_FIGI, effectiveDate: '2026-05-01' };
    const securityMappings = reverse ? [may, january] : [january, may];
    const march = {
      ...filing(OTHER_MANAGER, 2), periodOfReport: '2026-03-31', isSeedCohort: false,
    };
    const filings = [march, ...twoQuarters.map((entry) => ({
      ...entry,
      holdings: entry.holdings.map((h) => ({ ...h, cusip: undefined, nameOfIssuer: 'Different issuer' })),
    }))];
    const directory = source === 'company_tickers' ? companyTickers : [];
    const issuerCusips = source === '13d_xml' ? [{
      cusipHash: hashCusip(CUSIP), issuerCik: ISSUER, issuerName: curated.issuerName, effectiveDate: may.effectiveDate,
    }] : [];
    const resolver = new SecurityResolver(securityMappings, directory, { issuerCusips }, filings);
    const figiOnly = filings[1]!.holdings[0]!;
    expect(resolver.resolve(figiOnly, '2026-04-30').issuerCik).toBe(ISSUER);
    expect(resolver.resolve(figiOnly, may.effectiveDate)).toMatchObject({ issuerCik: null, mapped: false });
    const exact = resolver.resolve({ ...figiOnly, cusip: CUSIP, figi: null }, '2026-06-30');
    expect(exact).toMatchObject({ securityId: CANONICAL, issuerCik: ISSUER, source });
    expect(exact.referenceFigi).not.toBe(LEGACY);
    const { cohort, evaluated } = run13fPipeline({
      filings, securityMappings, splitEvents: [split],
      form4PriceAnchors: [...prices(LEGACY, 2), ...prices(LEGACY, 3)].map((p) => ({ ...p, issuerCik: ISSUER })),
    }, { companyTickers: directory, issuerCusips });
    expect(evaluated.referencePrices).toEqual([]);
    expect(evaluated.splitEvents).toEqual([split]);
    expect(cohort.managers.map((m) => m.status)).toEqual(Array(4).fill('withheld_unit_scale'));
  });

  it.each([
    { scenario: 'active foreign declaration with only FIGI prices', superseded: false, anchorId: LEGACY, verified: false, factor: null },
    { scenario: 'active foreign declaration with exact CUSIP prices', superseded: false, anchorId: CANONICAL, verified: true, factor: 1 },
    { scenario: 'superseded foreign declaration', superseded: true, anchorId: LEGACY, verified: true, factor: 2 },
  ])('keeps a known CUSIP out of the foreign FIGI fallback in release replay: $scenario',
    async ({ anchorId, superseded, verified, factor }) => {
      const foreign: Form13fSecurityMappingInput = { ...otherOwner, source: 'infotable_figi' };
      const { holdings, edges } = await publishAndReplay({
        filings: twoQuarters,
        securityMappings: superseded ? [
          foreign, { ...foreign, figi: OTHER_FIGI, securityId: `figi:${OTHER_FIGI}`, effectiveDate: '2026-05-01' },
        ] : [foreign],
        form4PriceAnchors: [...prices(anchorId, 2), ...prices(anchorId, 3)],
        splitEvents: [split],
      }, false);
      expect(holdings.manager.status).toBe(verified ? 'verified' : 'withheld_unit_scale');
      expect(edges).toHaveLength(verified ? 1 : 0);
      if (verified) {
        expect(holdings.positions).toMatchObject([{
          securityId: CANONICAL, issuerCik: null, splitFactorApplied: factor, shareDeltaPct: superseded ? 0 : 100,
        }]);
      }
    },
  );

  it('withholds foreign native Form 4 prices after rejecting an incompatible FIGI declaration', async () => {
    const form4Filings = [2, 3].flatMap((quarter) => [1, 2, 3].map((line) => {
      const date = quarter === 2 ? '2026-06-29' : '2026-09-29';
      return makeForm4Filing({
        accession: `0001991090-26-0000${quarter}${line}`,
        filingDate: date,
        issuerCik: otherOwner.issuerCik!,
        owners: [CEO],
        lines: [{ date, shares: 500, price: quarter === 2 ? 20 : 10, title: 'Common Stock' }],
      });
    }));
    const { holdings, edges } = await publishAndReplay({
      filings: twoQuarters,
      securityMappings: [{ ...otherOwner, source: 'infotable_figi' }],
      splitEvents: [split],
    }, false, form4Filings);
    expect(holdings.manager.status).toBe('withheld_unit_scale');
    expect(edges).toEqual([]);
  });

  it.each(['openfigi', 'infotable_figi'] as const)('keeps automatic directory ownership ahead of %s in release replay', async (source) => {
    const { holdings, edges } = await publishAndReplay({
      filings: twoQuarters,
      securityMappings: [{ ...curated, source, issuerCik: otherOwner.issuerCik }],
      form4PriceAnchors: [...prices(CANONICAL, 2), ...prices(LEGACY, 3)],
      splitEvents: [split],
    }, true);
    expect(holdings.manager.status).toBe('verified');
    expect(holdings.positions).toMatchObject([{
      securityId: CANONICAL, issuerCik: ISSUER, splitFactorApplied: 2, shareDeltaPct: 0,
    }]);
    expect(edges).toMatchObject([{ overlapPct: 100 }]);
  });

  it.each(['openfigi', 'infotable_figi', 'company_tickers', '13d_xml'] as const)(
    'keeps an authoritative dated 13D issuer and native aliases ahead of a superseded %s declaration',
    (source) => {
      const { cohort, evaluated } = run13fPipeline({
        filings: twoQuarters,
        securityMappings: [{ ...curated, source, issuerCik: otherOwner.issuerCik }],
        form4PriceAnchors: [...prices(LEGACY, 2), ...prices(LEGACY, 3)],
        splitEvents: [split],
      }, {
        companyTickers: [{ ...companyTickers[0]!, cik: '0001991091' }],
        issuerCusips: [{
          cusipHash: hashCusip(CUSIP), effectiveDate: '2026-05-01', issuerCik: ISSUER, issuerName: curated.issuerName,
        }],
      });
      expect(evaluated.referencePrices.map((p) => p.securityId)).toEqual([CANONICAL, CANONICAL]);
      expect(cohort.positionsByManagerQuarter.get(currentKey)).toMatchObject([
        { securityId: CANONICAL, issuerCik: ISSUER, splitFactorApplied: 2, shareDeltaPct: 0 },
      ]);
    },
  );

  it.each(['hashless declaration', 'unheld CUSIP declaration', 'superseded CUSIP declaration'] as const)(
    'honors only genuinely active fallback mappings for FIGI-only holdings: %s',
    (scenario) => {
      const foreign: Form13fSecurityMappingInput = {
        ...otherOwner,
        source: 'infotable_figi',
        cusip: scenario === 'hashless declaration' ? undefined : OTHER_CUSIP,
      };
      const superseded = scenario === 'superseded CUSIP declaration';
      const { cohort } = run13fPipeline({
        filings: twoQuarters.map((entry) => ({
          ...entry,
          holdings: entry.holdings.map((holding) => ({ ...holding, cusip: undefined })),
        })),
        securityMappings: superseded ? [
          foreign, { ...foreign, figi: OTHER_FIGI, securityId: `figi:${OTHER_FIGI}`, effectiveDate: '2026-05-01' },
        ] : [foreign],
        form4PriceAnchors: [...prices(LEGACY, 2), ...prices(LEGACY, 3)],
        splitEvents: [split],
      });
      expect(cohort.managers.every((manager) => manager.status === 'verified')).toBe(true);
      expect(cohort.positionsByManagerQuarter.get(currentKey)).toMatchObject([{
        securityId: LEGACY, issuerCik: superseded ? null : otherOwner.issuerCik, splitFactorApplied: 2, shareDeltaPct: 0,
      }]);
    },
  );

  it('treats a reported CUSIP hash and an effective FIGI-to-CUSIP observation as known identities', () => {
    const { cohort } = run13fPipeline({
      filings: [
        ...twoQuarters.filter((filing) => filing.managerCik === MANAGERS[0]),
        ...twoQuarters.filter((filing) => filing.managerCik === MANAGERS[1]).map((filing) => ({
          ...filing,
          holdings: filing.holdings.map((holding) => ({
            ...holding,
            cusip: undefined,
            ...(filing.periodOfReport === '2026-06-30' ? { cusipHash: hashCusip(CUSIP) } : {}),
          })),
        })),
      ],
      securityMappings: [{ ...otherOwner, source: 'infotable_figi' }],
      form4PriceAnchors: [...prices(CANONICAL, 2), ...prices(CANONICAL, 3)],
      splitEvents: [split],
    });
    expect(cohort.positionsByManagerQuarter.get(managerQuarterKey(MANAGERS[1]!, '2026Q3'))).toMatchObject([
      { securityId: CANONICAL, issuerCik: null, splitFactorApplied: 1, shareDeltaPct: 100 },
    ]);
  });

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
    const filings = twoQuarters.map((entry) => ({
      ...entry,
      holdings: entry.holdings.map((holding) => ({ ...holding, figi: null })),
    }));
    const { evaluated } = run13fPipeline({
      filings,
      securityMappings: [{ ...curated, effectiveDate: '2026-07-01' }],
      form4PriceAnchors: [...prices(LEGACY, 2), ...prices(LEGACY, 3), ...prices(curated.securityId, 3, 2)],
    }, { companyTickers });
    expect(evaluated.referencePrices).toMatchObject([
      { securityId: curated.securityId, quarterLabel: '2026Q3', observationCount: 3 },
    ]);
  });

  it.each(['figi', 'shareClassFigi', 'compositeFigi'] as const)('preserves distinct %s declarations and coalesces exact copies', (field) => {
    const declared = { ...curated, [field]: FIGI };
    const alternative = { ...curated, [field]: OTHER_FIGI };
    const path = 'raw/13f/distinct-declarations.json';
    const bytes = Buffer.from(JSON.stringify({ filings: [], securityMappings: [declared, alternative, declared] }));
    const merged = mergeForm13fBundles(
      [{ path, bytes: bytes.length, sha256: 'a'.repeat(64), kind: 'raw' }],
      new Map([[path, bytes]]),
    );
    expect(merged.securityMappings).toHaveLength(2);
    expect(merged.securityMappings).toEqual(expect.arrayContaining([declared, alternative]));
    const { evaluated } = run13fPipeline({
      filings: twoQuarters,
      securityMappings: merged.securityMappings,
      form4PriceAnchors: [...prices(LEGACY, 2), ...prices(LEGACY, 3)],
      splitEvents: [split],
    }, { companyTickers });
    expect(evaluated.referencePrices).toEqual([]);
    expect(evaluated.splitEvents).toEqual([split]);
  });

  it('does not activate a conflicting CUSIP declaration indirectly through a FIGI-only holding', () => {
    const { evaluated } = run13fPipeline({
      filings: twoQuarters.map((entry) => ({
        ...entry,
        holdings: entry.holdings.map((holding) => ({ ...holding, cusip: undefined })),
      })),
      securityMappings: [
        { ...curated, source: 'infotable_figi' },
        { ...curated, source: 'infotable_figi', figi: OTHER_FIGI },
      ],
      form4PriceAnchors: [...prices(LEGACY, 2), ...prices(LEGACY, 3)],
      splitEvents: [split],
    }, { companyTickers });
    expect(evaluated.referencePrices).toEqual([]);
    expect(evaluated.splitEvents).toEqual([split]);
  });

  it.each([
    { layout: 'same file', reverse: false },
    { layout: 'same file', reverse: true },
    { layout: 'separate files', reverse: false },
    { layout: 'separate files', reverse: true },
  ])('keeps ambiguous aliases withheld in $layout, reverse=$reverse, and replays exact keys', async ({ layout, reverse }) => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ar-13f-reference-conflicts-'));
    const manager = new SnapshotManager({ releasesDir: releasesDirFor(dataDir), pollIntervalMs: 60_000 });
    try {
      const rawDir = join(dataDir, 'raw', '13f');
      await mkdir(rawDir, { recursive: true });
      const mappings = [curated, { ...curated, figi: OTHER_FIGI }];
      if (reverse) mappings.reverse();
      const groups = layout === 'same file' ? [mappings] : mappings.map((mapping) => [mapping]);
      await Promise.all(groups.map((securityMappings, i) =>
        writeFile(join(rawDir, `mappings-${i}.json`), JSON.stringify({ filings: [], securityMappings })),
      ));
      const path = join(rawDir, 'holdings.json');
      const writeHoldings = (key: string) => writeFile(path, JSON.stringify({
        filings: twoQuarters,
        form4PriceAnchors: [...prices(key, 2), ...prices(key, 3)],
        splitEvents: [split],
      }));
      await writeHoldings(LEGACY);
      await buildRelease({ dataDir, releaseId: 'ambiguous-aliases' });
      await manager.start();
      const rejected = (await manager.getManagerHoldings(MANAGERS[0]!, { quarter: '2026Q3' }))!.data;
      expect(rejected.manager.status).toBe('withheld_unit_scale');

      await writeHoldings(curated.securityId);
      const exact = await buildRelease({ dataDir, releaseId: 'exact-references' });
      await manager.refresh();
      const holdings = (await manager.getManagerHoldings(MANAGERS[0]!, { quarter: '2026Q3' }))!.data;
      expect(holdings.manager.status).toBe('verified');
      expect(holdings.positions).toMatchObject([{ securityId: curated.securityId, shareDeltaPct: 100, splitFactorApplied: 1 }]);
      const replay = await buildRelease({
        dataDir,
        releaseId: 'reference-replay',
        fromManifestPath: join(releasesDirFor(dataDir), exact.releaseId, MANIFEST_FILE),
      });
      expect(replay.inputs).toEqual(exact.inputs);
      await manager.refresh();
      expect((await manager.getManagerHoldings(MANAGERS[0]!, { quarter: '2026Q3' }))!.data).toEqual(holdings);
    } finally {
      await manager.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it.each([
    { scenario: 'effective exact owner', mappings: [otherOwner], quarters: [], factor: 1 },
    { scenario: 'effective alias claimant', mappings: [{ ...otherOwner, securityId: 'sec:other' }], quarters: [], factor: 1 },
    { scenario: 'owner effective in Q3', mappings: [{ ...otherOwner, effectiveDate: '2026-07-01' }], quarters: ['2026Q2'], factor: 1 },
    {
      scenario: 'future-only owner', mappings: [{ ...otherOwner, effectiveDate: '2026-10-01' }],
      quarters: ['2026Q2', '2026Q3'], factor: 2,
    },
    {
      scenario: 'superseded owner', mappings: [otherOwner, { ...otherOwner, securityId: 'sec:other', figi: OTHER_FIGI, effectiveDate: '2026-05-01' }],
      quarters: ['2026Q2', '2026Q3'], factor: 2,
    },
    {
      scenario: 'lower tier owner', mappings: [
        { ...otherOwner, source: 'company_tickers' as const, effectiveDate: '2026-05-01' },
        { ...otherOwner, securityId: 'sec:other', figi: OTHER_FIGI },
      ],
      quarters: ['2026Q2', '2026Q3'], factor: 2,
    },
  ])('checks unheld explicit ownership for $scenario', ({ mappings, quarters, factor }) => {
    const supplied = run13fPipeline({
      filings: twoQuarters,
      securityMappings: mappings,
      form4PriceAnchors: [...prices(LEGACY, 2), ...prices(LEGACY, 3)],
    }, { companyTickers });
    expect(supplied.evaluated.referencePrices.map((p) => p.quarterLabel)).toEqual(quarters);

    const exact = run13fPipeline({
      filings: twoQuarters,
      securityMappings: mappings,
      form4PriceAnchors: [...prices(CANONICAL, 2), ...prices(CANONICAL, 3)],
      splitEvents: [split],
    }, { companyTickers });
    expect(exact.cohort.positionsByManagerQuarter.get(currentKey)).toMatchObject([{
      securityId: CANONICAL, shareDeltaPct: factor === 2 ? 0 : 100, splitFactorApplied: factor,
    }]);
  });

  it('keeps the held exact owner eligible for FIGI prices and splits', () => {
    const { cohort, evaluated } = run13fPipeline({
      filings: [...twoQuarters, filing(OTHER_MANAGER, 2, OTHER_CUSIP, null), filing(OTHER_MANAGER, 3, OTHER_CUSIP, null)],
      securityMappings: [otherOwner],
      form4PriceAnchors: [...prices(LEGACY, 2), ...prices(LEGACY, 3)],
      splitEvents: [split],
    }, { companyTickers });
    expect(evaluated.referencePrices.map((p) => p.securityId)).toEqual([LEGACY, LEGACY]);
    expect(cohort.managers.filter((m) => m.managerCik !== OTHER_MANAGER).every((m) => m.status === 'withheld_unit_scale')).toBe(true);
    expect(cohort.positionsByManagerQuarter.get(managerQuarterKey(OTHER_MANAGER, '2026Q3'))).toMatchObject([
      { securityId: LEGACY, splitFactorApplied: 2, shareDeltaPct: 0 },
    ]);
  });

  it('excludes observed peer FIGIs from pre-cutoff and superseded holdings', () => {
    const original = { ...filing(OTHER_MANAGER, 3, OTHER_CUSIP, FIGI), isSeedCohort: false };
    const early = {
      ...original,
      accessionNumber: `${OTHER_MANAGER}-23-000001`,
      periodOfReport: '2022-12-31',
      filingDate: '2023-02-13',
      edgarAcceptanceTime: '2023-02-13T23:59:59Z',
    };
    const restatement = {
      ...original,
      accessionNumber: `${OTHER_MANAGER}-26-000005`,
      formType: '13F-HR/A' as const,
      amendmentNo: 1,
      amendmentType: 'RESTATEMENT' as const,
      filingDate: '2026-11-14',
      edgarAcceptanceTime: '2026-11-14T23:59:59Z',
      holdings: [{ ...original.holdings[0]!, figi: OTHER_FIGI }],
    };
    const { cohort } = run13fPipeline({
      filings: [...twoQuarters, early, original, restatement],
      form4PriceAnchors: [...prices(LEGACY, 2), ...prices(LEGACY, 3)],
      splitEvents: [split],
    }, { companyTickers });
    expect(cohort.managers.map((m) => m.status)).toEqual(Array(4).fill('verified'));
    expect(cohort.positionsByManagerQuarter.get(currentKey)).toMatchObject([
      { securityId: CANONICAL, splitFactorApplied: 2, shareDeltaPct: 0 },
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
