import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { collectForm4Coverage, priceFilingWindow, reportEnd } from '../../src/cli/verify-sec-coverage.ts';
import { buildQuarterlyMasterIdxUrl } from '../../src/sec/edgar-index.ts';
import { SEC_MIN_SPACING_MS, SecFetcher } from '../../src/sec/fetcher.ts';
import { Form4FilingInputSchema } from '../../src/shared/contracts.ts';

let dataDir: string | undefined;
afterEach(async () => {
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
  dataDir = undefined;
});

const FIRST = '0001900001';
const SECOND = '0001900002';
const HEADER = 'CIK|Company Name|Form Type|Date Filed|Filename\n--------------------\n';

function submission(cik: string, filed: string, dates: string[], tickerless: boolean): string {
  const transactions = dates.map((date) => `<nonDerivativeTransaction>
    <securityTitle><value>Common Stock</value></securityTitle>
    <transactionDate><value>${date}</value></transactionDate>
    <transactionCoding><transactionCode>P</transactionCode></transactionCoding>
    <transactionAmounts><transactionShares><value>1000</value></transactionShares>
    <transactionPricePerShare><value>47</value></transactionPricePerShare></transactionAmounts>
  </nonDerivativeTransaction>`).join('');
  return `<ACCEPTANCE-DATETIME>${filed.replaceAll('-', '')}170000
  <ownershipDocument><documentType>4</documentType><aff10b5One>0</aff10b5One>
    <issuer><issuerCik>${cik}</issuerCik><issuerName>Example ${cik}</issuerName>${tickerless ? '' : '<issuerTradingSymbol>TEST</issuerTradingSymbol>'}</issuer>
    <reportingOwner><reportingOwnerId><rptOwnerCik>0001910001</rptOwnerCik><rptOwnerName>Example Owner</rptOwnerName>
    </reportingOwnerId><reportingOwnerRelationship><isOfficer>1</isOfficer></reportingOwnerRelationship></reportingOwner>
    <nonDerivativeTable>${transactions}</nonDerivativeTable>
  </ownershipDocument>`;
}

function mockCoverage({ onlyAfterReportEnd = false, tickerless = false } = {}) {
  const index = (quarter: 2 | 3 | 4) => buildQuarterlyMasterIdxUrl(2025, quarter);
  const filings = [
    { cik: FIRST, date: '2025-05-01', quarter: 2, number: '000001', dates: [] },
    { cik: FIRST, date: '2025-06-27', quarter: 2, number: '000002', dates: ['2025-06-25'] },
    { cik: FIRST, date: '2025-07-03', quarter: 3, number: '000003', dates: ['2025-06-30', '2025-07-01', '2025-04-01'] },
    { cik: SECOND, date: '2025-09-29', quarter: 3, number: '000004', dates: ['2025-09-24', '2025-09-25', '2025-09-26'] },
    { cik: SECOND, date: '2025-11-25', quarter: 4, number: '000005', dates: [] },
  ];
  const records: Record<string, string> = { [index(2)]: HEADER, [index(3)]: HEADER, [index(4)]: HEADER };
  for (const { cik, date, quarter, number, dates } of filings) {
    if (onlyAfterReportEnd && date === '2025-06-27') continue;
    const path = `edgar/data/${Number(cik)}/${cik}-25-${number}.txt`;
    records[index(quarter as 2 | 3 | 4)] += `${Number(cik)}|Example|4|${date}|${path}\n`;
    const tradeDates = onlyAfterReportEnd && date === '2025-07-03' ? [...dates, '2025-07-02'] : dates;
    records[`https://www.sec.gov/Archives/${path}`] = submission(cik, date, tradeDates, tickerless);
  }

  let clock = 0;
  const calls: { url: string; start: number }[] = [];
  return {
    fetcher: new SecFetcher({
      userAgent: 'OfflineFixture test@example.org', maxRetries: 0,
      now: () => clock, sleep: async (ms) => { clock += ms; },
      fetchImpl: async (input) => {
        const url = String(input);
        calls.push({ url, start: clock });
        return url in records ? new Response(records[url]) : new Response(null, { status: 404 });
      },
    }),
    calls,
  };
}

it('covers both sides of each report end through scoped XML ingest at SEC spacing', async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'verify-sec-prices-'));
  const { fetcher, calls } = mockCoverage();
  const prior = await collectForm4Coverage(fetcher, dataDir, reportEnd('2025Q2'), [FIRST, SECOND]);
  const latest = await collectForm4Coverage(fetcher, dataDir, reportEnd('2025Q3'), [FIRST, SECOND]);
  expect(prior.candidates).toEqual([FIRST]);
  expect(latest.candidates).toEqual([SECOND]);
  expect(prior.detail).toContain('3 price candidates');
  expect(calls.filter(({ url }) => url.endsWith('.txt')).map(({ url }) => url.slice(-10))).toEqual([
    '000002.txt', '000003.txt', '000004.txt',
  ]);
  for (const [index, call] of calls.entries()) {
    if (index > 0) expect(call.start - calls[index - 1]!.start).toBeGreaterThanOrEqual(SEC_MIN_SPACING_MS);
  }
  for (const path of [...prior.paths, ...latest.paths]) {
    expect(path).toMatch(/raw\/form4\/form4-daily-.*\.json$/);
    expect(Form4FilingInputSchema.array().parse(JSON.parse(await readFile(path, 'utf8'))).length).toBeGreaterThan(0);
  }
  expect(priceFilingWindow(reportEnd('2025Q4'))).toMatchObject({ from: '2025-12-01', through: '2026-02-06' });
});

it('rejects observations without a dated issuer filing on or before the report end', async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'verify-sec-prices-'));
  const { fetcher } = mockCoverage({ onlyAfterReportEnd: true });
  await expect(collectForm4Coverage(fetcher, dataDir, '2025-06-30', [FIRST])).rejects.toThrow('3 price candidates, dated issuer no');
});

it('keeps tickerless dated filings as issuer evidence for the production resolver', async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'verify-sec-prices-'));
  const { fetcher } = mockCoverage({ tickerless: true });
  const result = await collectForm4Coverage(fetcher, dataDir, '2025-06-30', [FIRST]);
  expect(result.candidates).toEqual([FIRST]);
  expect(result.detail).toContain('3 price candidates, dated issuer yes');
  const filings = Form4FilingInputSchema.array().parse(JSON.parse(await readFile(result.paths[0]!, 'utf8')));
  expect(filings).toHaveLength(2);
  expect(filings.every((filing) => filing.issuerCik === FIRST && filing.ticker === null)).toBe(true);
});
