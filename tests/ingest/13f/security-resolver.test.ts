import { describe, expect, it } from 'vitest';
import type { Form13fHoldingRawInput, Form13fSecurityMappingInput } from '../../../src/shared/contracts.ts';
import {
  hashCusip,
  normalizeCusip,
  periodToQuarterLabel,
  priorQuarterLabel,
  resolveHoldingSecurity,
  SecurityResolver,
  validCusipHash,
} from '../../../src/ingest/13f/security-resolver.ts';
import { sha256String } from '../../../src/shared/hash.ts';

const CUSIP = '037833100';
const PERIOD = '2026-09-30';

function holding(overrides: Partial<Form13fHoldingRawInput> = {}): Form13fHoldingRawInput {
  return {
    cusip: CUSIP,
    figi: null,
    nameOfIssuer: 'APPLE INC',
    titleOfClass: 'COM',
    value: 1_000_000,
    sshPrnamt: 5_000,
    sshPrnamtType: 'SH',
    putCall: null,
    securityType: 'common_stock',
    ...overrides,
  };
}

function mapping(overrides: Partial<Form13fSecurityMappingInput> & Pick<Form13fSecurityMappingInput, 'source'>): Form13fSecurityMappingInput {
  return {
    cusip: CUSIP,
    securityId: `sec:${overrides.source}`,
    issuerCik: '0000320193',
    ticker: 'AAPL',
    issuerName: `Apple via ${overrides.source}`,
    securityType: 'common_stock',
    effectiveDate: '2026-01-01',
    ...overrides,
  };
}

const ALL_TIERS: Form13fSecurityMappingInput[] = [
  mapping({ source: 'openfigi', shareClassFigi: 'BBG001S5N8V8', compositeFigi: 'BBG000B9XRY4', figi: 'BBG000B9Y5X2' }),
  mapping({ source: 'infotable_figi' }),
  mapping({ source: 'company_tickers' }),
  mapping({ source: '13d_xml' }),
];

describe('CUSIP helpers and quarter labels', () => {
  it('normalizes and hashes CUSIPs', () => {
    expect(normalizeCusip(' 0378-33 10a ')).toBe('03783310A');
    expect(hashCusip(' 037833100 ')).toBe(sha256String('037833100').slice(0, 16));
    expect(hashCusip('037833100')).toHaveLength(16);
  });

  it.each([
    ['2026-03-31', '2026Q1'],
    ['2026-06-30', '2026Q2'],
    ['2026-09-30', '2026Q3'],
    ['2026-12-31', '2026Q4'],
  ])('periodToQuarterLabel(%s) = %s', (period, label) => {
    expect(periodToQuarterLabel(period)).toBe(label);
  });

  it('steps back one quarter across the year boundary', () => {
    expect(priorQuarterLabel('2026Q1')).toBe('2025Q4');
    expect(priorQuarterLabel('2026Q3')).toBe('2026Q2');
    expect(() => priorQuarterLabel('2026Q5')).toThrow();
    expect(() => periodToQuarterLabel('2026-13-01')).toThrow();
  });
});

describe('SecurityResolver priority', () => {
  it('walks 13d_xml > company_tickers > infotable_figi > openfigi > unresolved', () => {
    const order: string[] = [];
    let remaining = [...ALL_TIERS];
    for (let i = 0; i < 4; i++) {
      const resolved = resolveHoldingSecurity(holding(), PERIOD, remaining);
      order.push(resolved.source);
      remaining = remaining.filter((m) => m.source !== resolved.source);
    }
    expect(order).toEqual(['13d_xml', 'company_tickers', 'infotable_figi', 'openfigi']);
    expect(resolveHoldingSecurity(holding(), PERIOD, [])).toEqual({
      securityId: `cusip:${hashCusip(CUSIP)}`,
      mapped: false,
      issuerCik: null,
      ticker: null,
      issuerName: 'APPLE INC',
      securityType: 'common_stock',
      source: 'unresolved',
    });
  });

  it('builds the OpenFIGI securityId from shareClassFigi, then compositeFigi, then figi', () => {
    const base = { source: 'openfigi' as const };
    expect(
      resolveHoldingSecurity(holding(), PERIOD, [mapping({ ...base, shareClassFigi: 'SC1', compositeFigi: 'CO1', figi: 'F1' })]).securityId,
    ).toBe('figi:SC1');
    expect(resolveHoldingSecurity(holding(), PERIOD, [mapping({ ...base, compositeFigi: 'CO1', figi: 'F1' })]).securityId).toBe('figi:CO1');
    expect(resolveHoldingSecurity(holding(), PERIOD, [mapping({ ...base, figi: 'F1' })]).securityId).toBe('figi:F1');
  });

  it('uses the row FIGI (directly or via an infotable_figi mapping) before OpenFIGI', () => {
    const openfigi = mapping({ source: 'openfigi', figi: 'BBGOPEN' });
    const direct = resolveHoldingSecurity(holding({ figi: 'bbg000b9xry4' }), PERIOD, [openfigi]);
    expect(direct).toMatchObject({ securityId: `cusip:${hashCusip(CUSIP)}`, mapped: true, source: 'infotable_figi' });

    const byFigi = mapping({ source: 'infotable_figi', cusip: undefined, figi: 'BBG000B9XRY4', securityId: 'sec:figi-map' });
    expect(resolveHoldingSecurity(holding({ figi: 'BBG000B9XRY4' }), PERIOD, [byFigi, openfigi])).toMatchObject({
      securityId: 'sec:figi-map',
      source: 'infotable_figi',
    });
  });

  it('keeps the latest eligible declaration for a FIGI with no CUSIP evidence', () => {
    const figi = 'BBG000B9XRY4';
    const previous = mapping({ source: 'infotable_figi', cusip: undefined, figi, securityId: 'sec:previous' });
    const current = { ...previous, effectiveDate: '2026-08-01', issuerCik: '0000320194', securityId: 'sec:current' };
    const resolver = new SecurityResolver([current, previous]);
    const figiOnly = holding({ cusip: undefined, figi });
    expect(resolver.resolve(figiOnly, '2026-06-30')).toMatchObject({ securityId: 'sec:previous', issuerCik: '0000320193' });
    expect(resolver.resolve(figiOnly, PERIOD)).toMatchObject({ securityId: 'sec:current', issuerCik: '0000320194' });
  });

  it('honors effectiveDate: ignores future mappings and picks the latest effective one', () => {
    const mappings = [
      mapping({ source: '13d_xml', securityId: 'old', effectiveDate: '2025-01-01' }),
      mapping({ source: '13d_xml', securityId: 'mid', effectiveDate: '2026-06-30' }),
      mapping({ source: '13d_xml', securityId: 'future', effectiveDate: '2026-10-01' }),
    ];
    expect(resolveHoldingSecurity(holding(), PERIOD, mappings).securityId).toBe('mid');
    expect(resolveHoldingSecurity(holding(), '2025-12-31', mappings).securityId).toBe('old');
    // A future-dated top-tier mapping does not block a lower tier that is already effective.
    const tiers = [mapping({ source: '13d_xml', effectiveDate: '2027-01-01' }), mapping({ source: 'company_tickers' })];
    expect(resolveHoldingSecurity(holding(), PERIOD, tiers).source).toBe('company_tickers');
  });

  it('matches mappings that carry only a cusipHash, and holdings that carry only a cusipHash', () => {
    const hashed = mapping({ source: '13d_xml', cusip: undefined, cusipHash: hashCusip(CUSIP), securityId: 'hashed' });
    expect(resolveHoldingSecurity(holding(), PERIOD, [hashed]).securityId).toBe('hashed');
    const hashOnlyHolding = holding({ cusip: undefined, cusipHash: hashCusip(CUSIP) });
    expect(resolveHoldingSecurity(hashOnlyHolding, PERIOD, [mapping({ source: '13d_xml', securityId: 'raw' })]).securityId).toBe('raw');
  });

  it('fills a missing ticker or issuer CIK from company_tickers', () => {
    const tickers = [{ cik: '0000320193', ticker: 'AAPL', title: 'Apple Inc.' }];
    const resolver = new SecurityResolver(
      [mapping({ source: '13d_xml', ticker: null }), mapping({ source: 'openfigi', cusip: '594918104', issuerCik: null, ticker: 'AAPL' })],
      tickers,
    );
    expect(resolver.resolve(holding(), PERIOD)).toMatchObject({ issuerCik: '0000320193', ticker: 'AAPL' });
    expect(resolver.resolve(holding({ cusip: '594918104' }), PERIOD)).toMatchObject({ issuerCik: '0000320193', ticker: 'AAPL' });
  });

  it('never returns the raw CUSIP', () => {
    for (const mappings of [ALL_TIERS, []]) {
      const resolved = resolveHoldingSecurity(holding(), PERIOD, mappings);
      expect(Object.keys(resolved)).not.toContain('cusip');
      expect(JSON.stringify(resolved)).not.toContain(CUSIP);
    }
  });
});

describe('automatic issuer mappings', () => {
  const apple = { cik: '0000320193', ticker: 'AAPL', title: 'Apple Inc.' };
  const xml = {
    cusipHash: hashCusip(CUSIP),
    issuerCik: apple.cik,
    issuerName: apple.title,
    effectiveDate: '2026-08-14',
  };

  it('uses a full XML identifier only after the filing date and keeps the issuer ID across tiers', () => {
    const resolver = new SecurityResolver([], [{ ...apple, observedOn: '2026-06-01' }], { issuerCusips: [xml] });
    const before = resolver.resolve(holding(), '2026-06-30');
    const after = resolver.resolve(holding({ nameOfIssuer: 'APPLE' }), PERIOD);
    expect(before).toMatchObject({ source: 'company_tickers', issuerCik: apple.cik, ticker: 'AAPL' });
    expect(after).toMatchObject({ source: '13d_xml', issuerCik: apple.cik, ticker: 'AAPL', securityId: before.securityId });
    expect(resolver.resolve(holding(), '2026-05-31')).toMatchObject({ mapped: false, source: 'unresolved' });
  });

  it('keeps exact names with conflicting effective CIKs and same-day conflicting XML unresolved', () => {
    const other = { ...apple, cik: '0000320194', ticker: 'OTHER', observedOn: '2026-07-01' };
    const names = new SecurityResolver([], [{ ...apple, observedOn: '2026-06-01' }, other]);
    expect(names.resolve(holding(), '2026-06-30').issuerCik).toBe(apple.cik);
    expect(names.resolve(holding(), PERIOD)).toMatchObject({ mapped: false, issuerCik: null });
    const xmlConflict = new SecurityResolver([], [{ ...apple, observedOn: '2026-06-01' }], {
      issuerCusips: [xml, { ...xml, issuerCik: other.cik }],
    });
    expect(xmlConflict.resolve(holding(), PERIOD)).toMatchObject({ mapped: false, issuerCik: null });
  });

  it('dates exact historical matches by a corroborated Form 4 filing and leaves incomplete matches unresolved', () => {
    const form4 = { issuerCik: apple.cik, issuerName: 'APPLE INC', ticker: 'aapl', filingDate: '2026-09-28' };
    const resolver = new SecurityResolver([], [{ ...apple, observedOn: '2026-12-01' }], { form4Issuers: [form4] });
    expect(resolver.resolve(holding(), '2026-09-27').issuerCik).toBeNull();
    expect(resolver.resolve(holding(), PERIOD)).toMatchObject({ source: 'company_tickers', issuerCik: apple.cik });
    for (const overrides of [
      { cusip: undefined },
      { cusip: '0378331' },
      { nameOfIssuer: 'APPLE' },
      { securityType: 'preferred' as const },
    ]) {
      expect(resolver.resolve(holding(overrides), PERIOD)).toMatchObject({ mapped: false, issuerCik: null });
    }
    const undated = new SecurityResolver([], [apple]);
    expect(undated.resolve(holding(), PERIOD)).toMatchObject({ mapped: false, issuerCik: null });
  });

  it('keeps independently reported share classes distinct', () => {
    const resolver = new SecurityResolver([], [{ ...apple, observedOn: '2026-06-01' }]);
    const common = resolver.resolve(holding(), PERIOD);
    const classB = resolver.resolve(holding({ cusip: '037833209', titleOfClass: 'CLASS B' }), PERIOD);
    expect(classB.issuerCik).toBe(common.issuerCik);
    expect(classB.securityId).not.toBe(common.securityId);
  });

  it('treats uncorroborated Form 4 names as dated vetoes even without a ticker', () => {
    const resolver = new SecurityResolver([], [{ ...apple, observedOn: '2026-05-01' }], {
      form4Issuers: [{
        issuerCik: '0000320194', issuerName: 'Apple, Inc.', ticker: null, filingDate: '2026-08-01',
      }],
    });
    expect(resolver.resolve(holding(), '2026-06-30')).toMatchObject({ issuerCik: apple.cik, ticker: 'AAPL' });
    expect(resolver.resolve(holding(), PERIOD)).toMatchObject({ issuerCik: null, mapped: false });
  });

  it('requires reciprocal ticker uniqueness and leaves a reused ticker unassigned after the conflict', () => {
    const symbolOnly = mapping({ source: 'openfigi', issuerCik: null, ticker: 'AAPL' });
    const directory = [{ ...apple, observedOn: '2026-05-01' }];
    const resolver = new SecurityResolver([symbolOnly], directory, {
      issuerCusips: [xml],
      form4Issuers: [{
        issuerCik: '0000320194', issuerName: 'A Different Company', ticker: 'AAPL', filingDate: '2026-08-01',
      }],
    });
    expect(resolver.resolve(holding(), '2026-06-30')).toMatchObject({ issuerCik: apple.cik, ticker: 'AAPL' });
    expect(resolver.resolve(holding(), PERIOD)).toMatchObject({ source: '13d_xml', issuerCik: apple.cik, ticker: null });
    const nameUnmatched = holding({ nameOfIssuer: 'UNLISTED ALIAS' });
    const tickerOnly = new SecurityResolver([symbolOnly], directory, {
      form4Issuers: [{ issuerCik: '0000320194', issuerName: 'Other', ticker: 'AAPL', filingDate: '2026-08-01' }],
    });
    expect(tickerOnly.resolve(nameUnmatched, '2026-06-30').issuerCik).toBe(apple.cik);
    expect(tickerOnly.resolve(nameUnmatched, PERIOD).issuerCik).toBeNull();
    const multipleSymbols = new SecurityResolver([], [...directory, { ...apple, ticker: 'AAPL.B', observedOn: '2026-08-01' }]);
    expect(multipleSymbols.resolve(holding(), PERIOD)).toMatchObject({ mapped: false, issuerCik: null });
  });

  it.each(['000000000', 'NOTACUSIP', '037833101', 'AAAAAAAA6', '03783310', '03783310*'])(
    'rejects %s for automatic evidence without changing explicit mapping fixtures',
    (cusip) => {
      const dated = [{ ...apple, observedOn: '2026-01-01' }];
      const resolver = new SecurityResolver([], dated);
      expect(validCusipHash(cusip)).toBeNull();
      expect(resolver.resolve(holding({ cusip }), PERIOD)).toMatchObject({ mapped: false, issuerCik: null });
      expect(new SecurityResolver([mapping({ source: '13d_xml', cusip })], dated).resolve(holding({ cusip }), PERIOD).issuerCik)
        .toBe(apple.cik);
    },
  );

  it('accepts a valid alphanumeric CUSIP and preserves leading zeroes', () => {
    expect(validCusipHash('0378-33 100')).toBe(hashCusip('037833100'));
    expect(validCusipHash('02079K305')).toBe(hashCusip('02079K305'));
  });
});
