import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { SeedActivistsConfigSchema } from '../../src/shared/contracts.ts';
import { sha256String } from '../../src/shared/hash.ts';
import { SecFetcher } from '../../src/sec/fetcher.ts';
import {
  AFF10B5ONE_MANDATE_DATE,
  EftsTruncatedResultError,
  FORM13F_FORMS,
  FORM13F_POST_2023_CUTOFF,
  FORM4_FORMS,
  SCHEDULE_13D_FORMS,
  XML_13D_MANDATE_DATE,
  accessionNoHyphens,
  buildDailyMasterIdxUrl,
  buildEfts13dSearchUrl,
  buildFilingDocumentUrl,
  buildFilingIndexUrl,
  buildCompanyTickersUrl,
  buildForm13fBulkZipUrl,
  buildForm345BulkZipUrl,
  buildQuarterlyMasterIdxUrl,
  buildSeedActivistMap,
  buildSubmissionsUrl,
  cikNumericPath,
  compareFilingOrder,
  computeCampaignKey,
  discover13dFromMasterIdx,
  discover13fFromMasterIdx,
  discoverForm4FromMasterIdx,
  form13fArchiveStemToQuarterKey,
  form13fArchiveWindow,
  form13fArchiveWindowForDate,
  normalizeCik,
  parseMasterIdx,
  resolveLeadReportingGroupKey,
  searchEfts13d,
} from '../../src/sec/edgar-index.ts';

const seedConfig = SeedActivistsConfigSchema.parse(
  JSON.parse(await readFile(new URL('../../config/seed-activists.json', import.meta.url), 'utf8')),
);
const seedMap = buildSeedActivistMap(seedConfig.activists);
const seedCiks: ReadonlySet<string> = new Set(seedMap.keys());

/** Offline SecFetcher: canned responses keyed by URL, virtual clock, records requests. */
function fakeFetcher(responses: Record<string, { body: string; contentType?: string }>) {
  const requests: Array<{ url: string; headers: Headers }> = [];
  let now = 0;
  const fetcher = new SecFetcher({
    userAgent: 'ActivistRadarTest/0.1 test@example.org',
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      requests.push({ url, headers: new Headers(init?.headers) });
      const canned = responses[url];
      if (!canned) return new Response('not found', { status: 404 });
      return new Response(canned.body, { status: 200, headers: { 'content-type': canned.contentType ?? 'text/plain' } });
    }) as typeof fetch,
  });
  return { fetcher, requests };
}

const MASTER_IDX = `Description:           Master Index of EDGAR Dissemination Feed
Last Data Received:    March 31, 2025
Comments:              webmaster@sec.gov
Anonymous FTP:         ftp://ftp.sec.gov/edgar/




CIK|Company Name|Form Type|Date Filed|Filename
--------------------------------------------------------------------------------
1517137|Starboard Value LP|SCHEDULE 13D|2025-01-15|edgar/data/1517137/0000921895-25-000123.txt
1517137|Starboard Value LP|SCHEDULE 13D/A|2025-02-14|edgar/data/1517137/0000921895-25-000456.txt
1517137|Starboard Value LP|SC 13D|2024-11-01|edgar/data/1517137/0000921895-24-002001.txt
1517137|Starboard Value LP|SCHEDULE 13D|2024-12-17|edgar/data/1517137/0000921895-24-002100.txt
1791786|Elliott Investment Management L.P.|SCHEDULE 13D|2024-12-18|edgar/data/1791786/0001193125-24-280001.txt
1791786|Elliott Investment Management L.P.|10-K|2025-01-20|edgar/data/1791786/0001193125-25-000777.txt
1234567|Some Random Fund LP|SCHEDULE 13D|2025-01-20|edgar/data/1234567/0001234567-25-000001.txt
320193|Apple Inc.|SCHEDULE 13D/A |2025-03-03|edgar/data/320193/0000921895-25-000999.txt
not-a-row
`;

describe('normalizeCik / URL builders', () => {
  it('zero-pads CIKs and rejects empty or all-zero input', () => {
    expect(normalizeCik('1517137')).toBe('0001517137');
    expect(normalizeCik(1517137)).toBe('0001517137');
    expect(normalizeCik('0001517137')).toBe('0001517137');
    expect(() => normalizeCik('')).toThrow();
    expect(() => normalizeCik('0000000000')).toThrow();
    expect(() => normalizeCik('12345678901')).toThrow();
    expect(cikNumericPath('0001517137')).toBe('1517137');
    expect(accessionNoHyphens('0000921895-25-000123')).toBe('000092189525000123');
  });

  it('builds exact outbound EDGAR URLs', () => {
    expect(buildFilingIndexUrl('0001517137', '0000921895-25-000123')).toBe(
      'https://www.sec.gov/Archives/edgar/data/1517137/000092189525000123/0000921895-25-000123-index.htm',
    );
    expect(buildFilingDocumentUrl('0001517137', '0000921895-25-000123', 'primary_doc.xml')).toBe(
      'https://www.sec.gov/Archives/edgar/data/1517137/000092189525000123/primary_doc.xml',
    );
    expect(buildQuarterlyMasterIdxUrl(2025, 1)).toBe('https://www.sec.gov/Archives/edgar/full-index/2025/QTR1/master.idx');
    expect(buildDailyMasterIdxUrl('2025-02-14')).toBe(
      'https://www.sec.gov/Archives/edgar/daily-index/2025/QTR1/master.20250214.idx',
    );
    expect(buildDailyMasterIdxUrl('2024-12-18')).toBe(
      'https://www.sec.gov/Archives/edgar/daily-index/2024/QTR4/master.20241218.idx',
    );
    expect(() => buildDailyMasterIdxUrl('2025-13-01')).toThrow();
  });
});

describe('parseMasterIdx', () => {
  it('keeps only XML-era SCHEDULE 13D / 13D/A filed on or after the mandate date', () => {
    const entries = parseMasterIdx(MASTER_IDX);
    expect(XML_13D_MANDATE_DATE).toBe('2024-12-18');
    expect(entries.map((e) => e.accession)).toEqual([
      '0000921895-25-000123',
      '0000921895-25-000456',
      '0001193125-24-280001',
      '0001234567-25-000001',
      '0000921895-25-000999',
    ]);
    expect(entries.every((e) => SCHEDULE_13D_FORMS.has(e.formType))).toBe(true);
    expect(entries.some((e) => e.formType === 'SC 13D' || e.formType === '10-K')).toBe(false);
    expect(entries.find((e) => e.accession === '0000921895-25-000999')?.formType).toBe('SCHEDULE 13D/A');
  });

  it('filters to seed activist CIKs and builds exact filing URLs', () => {
    const entries = parseMasterIdx(MASTER_IDX, { allowedCiks: seedCiks });
    expect(entries.map((e) => e.cik)).toEqual(['0001517137', '0001517137', '0001791786']);
    expect(entries[0]).toEqual({
      cik: '0001517137',
      companyName: 'Starboard Value LP',
      formType: 'SCHEDULE 13D',
      dateFiled: '2025-01-15',
      filename: 'edgar/data/1517137/0000921895-25-000123.txt',
      accession: '0000921895-25-000123',
      filingIndexUrl:
        'https://www.sec.gov/Archives/edgar/data/1517137/000092189525000123/0000921895-25-000123-index.htm',
      submissionTxtUrl: 'https://www.sec.gov/Archives/edgar/data/1517137/0000921895-25-000123.txt',
    });
  });

  it('honours minDateFiled and formsOnly13d overrides and daily YYYYMMDD dates', () => {
    const all = parseMasterIdx(MASTER_IDX, { minDateFiled: '2000-01-01', formsOnly13d: false });
    expect(all).toHaveLength(8);
    const daily = parseMasterIdx(
      'CIK|Company Name|Form Type|Date Filed|File Name\n-----\n1517137|Starboard Value LP|SCHEDULE 13D|20250214|edgar/data/1517137/0000921895-25-000456.txt\n',
    );
    expect(daily[0]?.dateFiled).toBe('2025-02-14');
  });

  it('fetches an index through SecFetcher with the configured User-Agent', async () => {
    const url = buildQuarterlyMasterIdxUrl(2025, 1);
    const { fetcher, requests } = fakeFetcher({ [url]: { body: MASTER_IDX } });
    const entries = await discover13dFromMasterIdx(fetcher, url, { allowedCiks: seedCiks });
    expect(entries).toHaveLength(3);
    expect(requests[0]?.url).toBe(url);
    expect(requests[0]?.headers.get('user-agent')).toBe('ActivistRadarTest/0.1 test@example.org');
  });
});

const FORM4_IDX = `CIK|Company Name|Form Type|Date Filed|Filename
--------------------------------------------------------------------------------
1900001|Acme Industrial Corp|4|2026-11-12|edgar/data/1900001/0001910001-26-000101.txt
1910001|RIVERA MARIA|4|2026-11-12|edgar/data/1910001/0001910001-26-000101.txt
1900001|Acme Industrial Corp|4/A|20261116|edgar/data/1900001/0001910003-26-000105.txt
1900001|Acme Industrial Corp|4|2023-03-31|edgar/data/1900001/0001910001-23-000001.txt
1900001|Acme Industrial Corp|5|2026-11-12|edgar/data/1900001/0001910001-26-000999.txt
1900001|Acme Industrial Corp|SCHEDULE 13D|2026-11-12|edgar/data/1900001/0001910001-26-000998.txt
1900001|Acme Industrial Corp|40-F|2026-11-12|edgar/data/1900001/0001910001-26-000997.txt
`;

describe('Form 4 discovery', () => {
  it('exposes Form 4 constants and the quarterly Form 3/4/5 bulk data set URL', () => {
    expect([...FORM4_FORMS]).toEqual(['4', '4/A']);
    expect(AFF10B5ONE_MANDATE_DATE).toBe('2023-04-01');
    expect(buildForm345BulkZipUrl(2026, 4)).toBe(
      'https://www.sec.gov/files/structureddata/data/insider-transactions-data-sets/2026q4_form345.zip',
    );
    expect(() => buildForm345BulkZipUrl(2026, 5 as 4)).toThrow();
    expect(() => buildForm345BulkZipUrl(1999, 1)).toThrow();
  });

  it('filters strictly by `forms` and ignores formsOnly13d when forms is given', () => {
    const entries = parseMasterIdx(FORM4_IDX, { forms: FORM4_FORMS, formsOnly13d: true, minDateFiled: '2020-01-01' });
    expect(entries.map((e) => `${e.formType}|${e.accession}|${e.cik}`)).toEqual([
      '4|0001910001-26-000101|0001900001',
      '4|0001910001-26-000101|0001910001',
      '4/A|0001910003-26-000105|0001900001',
      '4|0001910001-23-000001|0001900001',
    ]);
    // Default behavior (13D only) is unchanged.
    expect(parseMasterIdx(FORM4_IDX, { minDateFiled: '2020-01-01' }).map((e) => e.formType)).toEqual(['SCHEDULE 13D']);
    expect(parseMasterIdx(FORM4_IDX, { minDateFiled: '2020-01-01', formsOnly13d: false })).toHaveLength(7);
  });

  it('discoverForm4FromMasterIdx fetches through SecFetcher and defaults to the AFF10B5ONE mandate date', async () => {
    const url = buildDailyMasterIdxUrl('2026-11-16');
    const { fetcher, requests } = fakeFetcher({ [url]: { body: FORM4_IDX } });
    const entries = await discoverForm4FromMasterIdx(fetcher, url);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.headers.get('user-agent')).toBe('ActivistRadarTest/0.1 test@example.org');
    expect(entries.map((e) => e.accession)).toEqual([
      '0001910001-26-000101',
      '0001910001-26-000101',
      '0001910003-26-000105',
    ]);
    expect(entries[2]).toMatchObject({
      dateFiled: '2026-11-16',
      submissionTxtUrl: 'https://www.sec.gov/Archives/edgar/data/1900001/0001910003-26-000105.txt',
    });

    const scoped = await discoverForm4FromMasterIdx(fetcher, url, {
      minDateFiled: '2023-01-01',
      allowedCiks: new Set(['0001900001']),
    });
    expect(scoped.map((e) => e.accession)).toEqual([
      '0001910001-26-000101',
      '0001910003-26-000105',
      '0001910001-23-000001',
    ]);
  });
});

const FORM13F_IDX = `CIK|Company Name|Form Type|Date Filed|Filename
--------------------------------------------------------------------------------
1517137|Starboard Value LP|13F-HR|2026-11-14|edgar/data/1517137/0001517137-26-000010.txt
1517137|Starboard Value LP|13F-HR/A|2026-11-20|edgar/data/1517137/0001517137-26-000011.txt
1791786|Elliott Investment Management L.P.|13F-HR|2026-11-14|edgar/data/1791786/0001791786-26-000020.txt
1336528|Pershing Square Capital Management, L.P.|13F-NT|2026-11-14|edgar/data/1336528/0001336528-26-000030.txt
1336528|Pershing Square Capital Management, L.P.|13F-NT/A|2026-11-15|edgar/data/1336528/0001336528-26-000031.txt
1517137|Starboard Value LP|13F-HR|2023-01-02|edgar/data/1517137/0001517137-23-000001.txt
1517137|Starboard Value LP|13F-HR|2023-01-03|edgar/data/1517137/0001517137-23-000002.txt
1517137|Starboard Value LP|SCHEDULE 13D|2026-11-14|edgar/data/1517137/0000921895-26-000123.txt
1900001|Example Corp|4|2026-11-14|edgar/data/1900001/0001910001-26-000101.txt
1234567|Some Random Fund LP|13F-HR|2026-11-14|edgar/data/1234567/0001234567-26-000001.txt
`;

describe('Form 13F discovery and snapshot URLs', () => {
  it('exposes 13F constants', () => {
    expect([...FORM13F_FORMS]).toEqual(['13F-HR', '13F-HR/A', '13F-NT', '13F-NT/A']);
    expect(FORM13F_POST_2023_CUTOFF).toBe('2023-01-03');
  });

  it('builds submissions and company tickers URLs', () => {
    expect(buildSubmissionsUrl('1517137')).toBe('https://data.sec.gov/submissions/CIK0001517137.json');
    expect(buildSubmissionsUrl('0001791786')).toBe('https://data.sec.gov/submissions/CIK0001791786.json');
    expect(() => buildSubmissionsUrl('0000000000')).toThrow();
    expect(buildCompanyTickersUrl()).toBe('https://www.sec.gov/files/company_tickers.json');
  });

  it('builds Form 13F bulk data set URLs across 2023 calendar quarters and 2024+ rolling windows', () => {
    expect(buildForm13fBulkZipUrl(2023, 1)).toBe(
      'https://www.sec.gov/files/structureddata/data/form-13f-data-sets/2023q1_form13f.zip',
    );
    expect(buildForm13fBulkZipUrl(2023, 4)).toBe(
      'https://www.sec.gov/files/structureddata/data/form-13f-data-sets/2023q4_form13f.zip',
    );
    expect(buildForm13fBulkZipUrl(2024, 1)).toBe(
      'https://www.sec.gov/files/structureddata/data/form-13f-data-sets/01jan2024-29feb2024_form13f.zip',
    );
    expect(buildForm13fBulkZipUrl(2024, 2)).toBe(
      'https://www.sec.gov/files/structureddata/data/form-13f-data-sets/01mar2024-31may2024_form13f.zip',
    );
    expect(buildForm13fBulkZipUrl(2025, 1)).toBe(
      'https://www.sec.gov/files/structureddata/data/form-13f-data-sets/01dec2024-28feb2025_form13f.zip',
    );
    expect(buildForm13fBulkZipUrl(2026, 3)).toBe(
      'https://www.sec.gov/files/structureddata/data/form-13f-data-sets/01jun2026-31aug2026_form13f.zip',
    );
    expect(buildForm13fBulkZipUrl(2026, 4)).toBe(
      'https://www.sec.gov/files/structureddata/data/form-13f-data-sets/01sep2026-30nov2026_form13f.zip',
    );
    expect(buildForm13fBulkZipUrl(2028, 1)).toBe(
      'https://www.sec.gov/files/structureddata/data/form-13f-data-sets/01dec2027-29feb2028_form13f.zip',
    );

    expect(form13fArchiveWindow(2023, 3)).toMatchObject({
      startDate: '2023-07-01',
      endDate: '2023-09-30',
      masterIndexQuarters: [{ year: 2023, quarter: 3 }],
    });
    expect(form13fArchiveWindow(2024, 1)).toMatchObject({
      startDate: '2024-01-01',
      endDate: '2024-02-29',
      masterIndexQuarters: [{ year: 2024, quarter: 1 }],
    });
    expect(form13fArchiveWindow(2026, 1)).toMatchObject({
      startDate: '2025-12-01',
      endDate: '2026-02-28',
      masterIndexQuarters: [{ year: 2025, quarter: 4 }, { year: 2026, quarter: 1 }],
    });
    expect(form13fArchiveWindow(2026, 4)).toMatchObject({
      startDate: '2026-09-01',
      endDate: '2026-11-30',
      masterIndexQuarters: [{ year: 2026, quarter: 3 }, { year: 2026, quarter: 4 }],
    });

    expect(form13fArchiveWindowForDate('2023-08-14').filename).toBe('2023q3_form13f.zip');
    expect(form13fArchiveWindowForDate('2024-02-14').filename).toBe('01jan2024-29feb2024_form13f.zip');
    expect(form13fArchiveWindowForDate('2025-12-15').filename).toBe('01dec2025-28feb2026_form13f.zip');
    expect(form13fArchiveWindowForDate('2026-08-14').filename).toBe('01jun2026-31aug2026_form13f.zip');
    expect(() => form13fArchiveWindowForDate('2022-12-31')).toThrow(/>= 2023-01-01/);
    expect(() => form13fArchiveWindowForDate('2026-02-30')).toThrow(/Invalid date/);

    expect(form13fArchiveStemToQuarterKey('2023q3')).toBe('2023q3');
    expect(form13fArchiveStemToQuarterKey('01jan2024-29feb2024')).toBe('2024q1');
    expect(form13fArchiveStemToQuarterKey('01dec2025-28feb2026')).toBe('2026q1');
    expect(form13fArchiveStemToQuarterKey('01jun2026-31aug2026')).toBe('2026q3');
    expect(form13fArchiveStemToQuarterKey('01dec2025-29feb2026')).toBeNull();
    expect(form13fArchiveStemToQuarterKey('01jun2026-30aug2026')).toBeNull();

    expect(() => buildForm13fBulkZipUrl(2022, 4)).toThrow(/>= 2023/);
    expect(() => buildForm13fBulkZipUrl(2013, 1)).toThrow();
    expect(() => buildForm13fBulkZipUrl(2024.5, 1)).toThrow();
    expect(() => buildForm13fBulkZipUrl(2026, 5 as 4)).toThrow();
    expect(() => buildForm13fBulkZipUrl(2026, 0 as 1)).toThrow();
  });

  it('discover13fFromMasterIdx keeps 13F forms on or after the 2023 cutoff through SecFetcher', async () => {
    const url = buildQuarterlyMasterIdxUrl(2026, 4);
    const { fetcher, requests } = fakeFetcher({ [url]: { body: FORM13F_IDX } });
    const entries = await discover13fFromMasterIdx(fetcher, url);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.headers.get('user-agent')).toBe('ActivistRadarTest/0.1 test@example.org');
    expect(entries.map((e) => `${e.formType}|${e.accession}`)).toEqual([
      '13F-HR|0001517137-26-000010',
      '13F-HR/A|0001517137-26-000011',
      '13F-HR|0001791786-26-000020',
      '13F-NT|0001336528-26-000030',
      '13F-NT/A|0001336528-26-000031',
      '13F-HR|0001517137-23-000002',
      '13F-HR|0001234567-26-000001',
    ]);
    expect(entries[0]).toMatchObject({
      cik: '0001517137',
      dateFiled: '2026-11-14',
      filingIndexUrl:
        'https://www.sec.gov/Archives/edgar/data/1517137/000151713726000010/0001517137-26-000010-index.htm',
    });

    const scoped = await discover13fFromMasterIdx(fetcher, url, { allowedCiks: seedCiks, minDateFiled: '2026-11-15' });
    expect(scoped.map((e) => `${e.formType}|${e.cik}`)).toEqual(['13F-HR/A|0001517137', '13F-NT/A|0001336528']);
  });
});

describe('EFTS ad-hoc search', () => {
  const eftsBody = (relation: 'eq' | 'gte', value: number) =>
    JSON.stringify({
      hits: {
        total: { value, relation },
        hits: [
          {
            _id: '0000921895-25-000123:primary_doc.xml',
            _source: {
              adsh: '0000921895-25-000123',
              form: 'SCHEDULE 13D',
              file_date: '2025-01-15',
              ciks: ['0001517137', '0000320193'],
              display_names: ['Starboard Value LP (CIK 0001517137)', 'Example Corp (CIK 0000320193)'],
            },
          },
        ],
      },
    });

  it('always queries forms=SCHEDULE%2013D,SCHEDULE%2013D%2FA (never legacy SC 13D)', () => {
    const url = buildEfts13dSearchUrl({ q: '"board seats"', startdt: '2025-01-01', enddt: '2025-03-31' });
    expect(url).toContain('forms=SCHEDULE%2013D,SCHEDULE%2013D%2FA');
    expect(url).not.toMatch(/forms=SC%2013D|SC\+13D/);
    expect(url).toBe(
      'https://efts.sec.gov/LATEST/search-index?q=%22board%20seats%22&forms=SCHEDULE%2013D,SCHEDULE%2013D%2FA&dateRange=custom&startdt=2025-01-01&enddt=2025-03-31',
    );
    expect(buildEfts13dSearchUrl({})).toBe('https://efts.sec.gov/LATEST/search-index?forms=SCHEDULE%2013D,SCHEDULE%2013D%2FA');
  });

  it('returns normalized hits when relation is eq', async () => {
    const params = { q: 'proxy', startdt: '2025-01-01', enddt: '2025-01-31' };
    const url = buildEfts13dSearchUrl(params);
    const { fetcher, requests } = fakeFetcher({ [url]: { body: eftsBody('eq', 1), contentType: 'application/json' } });
    const result = await searchEfts13d(fetcher, params);
    expect(requests[0]?.url).toContain('forms=SCHEDULE%2013D,SCHEDULE%2013D%2FA');
    expect(result.total).toBe(1);
    expect(result.relation).toBe('eq');
    expect(result.hits).toEqual([
      {
        id: '0000921895-25-000123:primary_doc.xml',
        accession: '0000921895-25-000123',
        filename: 'primary_doc.xml',
        formType: 'SCHEDULE 13D',
        fileDate: '2025-01-15',
        ciks: ['0001517137', '0000320193'],
        displayNames: ['Starboard Value LP (CIK 0001517137)', 'Example Corp (CIK 0000320193)'],
      },
    ]);
  });

  it('throws EftsTruncatedResultError when relation is gte', async () => {
    const params = { q: 'activist' };
    const url = buildEfts13dSearchUrl(params);
    const { fetcher } = fakeFetcher({ [url]: { body: eftsBody('gte', 10000), contentType: 'application/json' } });
    const error = await searchEfts13d(fetcher, params).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EftsTruncatedResultError);
    expect((error as EftsTruncatedResultError).totalLowerBound).toBe(10000);
  });
});

describe('campaign identity and order', () => {
  it('computeCampaignKey normalizes the issuer CIK', () => {
    expect(computeCampaignKey('320193', '0001517137')).toBe('0000320193:0001517137');
  });

  it('resolveLeadReportingGroupKey prefers a seed activist CIK, then any CIK, then a name hash', () => {
    const persons = [
      { name: 'Starboard Value and Opportunity Master Fund Ltd', cik: '0001517138' },
      { name: 'Jeffrey C. Smith', cik: null },
      { name: 'Starboard Value LP', cik: '1517137' },
    ];
    expect(resolveLeadReportingGroupKey(persons, seedMap)).toEqual({ key: '0001517137', displayName: 'Starboard Value LP' });
    expect(resolveLeadReportingGroupKey(persons.slice(0, 2), seedMap)).toEqual({
      key: '0001517138',
      displayName: 'Starboard Value and Opportunity Master Fund Ltd',
    });
    const byName = resolveLeadReportingGroupKey([{ name: '  Jeffrey  C. Smith ', cik: null }], seedMap);
    expect(byName.key).toBe(`name:${sha256String('jeffrey c smith').slice(0, 12)}`);
    expect(resolveLeadReportingGroupKey([{ name: 'JEFFREY C SMITH', cik: null }], seedMap).key).toBe(byName.key);
    expect(() => resolveLeadReportingGroupKey([], seedMap)).toThrow();
  });

  it('compareFilingOrder sorts by acceptance time, then amendmentNo, then accession', () => {
    const filings = [
      { accession: 'C', edgarAcceptanceTime: '2025-02-14T16:30:12-05:00', amendmentNo: 1 },
      { accession: 'B', edgarAcceptanceTime: '2025-01-15T17:00:00-05:00', amendmentNo: 0 },
      { accession: 'E', edgarAcceptanceTime: '2025-02-14T21:30:12Z', amendmentNo: 2 },
      { accession: 'D', edgarAcceptanceTime: '2025-02-14T16:30:12-05:00', amendmentNo: 2 },
      { accession: 'A', edgarAcceptanceTime: '2025-01-15T16:00:00-05:00', amendmentNo: 0 },
    ];
    expect([...filings].sort(compareFilingOrder).map((f) => f.accession)).toEqual(['A', 'B', 'C', 'D', 'E']);
  });
});
