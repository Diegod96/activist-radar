import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ingestForm4BulkZip, ingestForm4Filings } from '../../../src/cli/ingest.ts';
import { SecFetcher } from '../../../src/sec/fetcher.ts';
import { buildDailyMasterIdxUrl } from '../../../src/sec/edgar-index.ts';
import { Form4FilingInputSchema } from '../../../src/shared/contracts.ts';
import { buildZip } from './helpers.ts';

let dir: string | null = null;
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = null;
});

const SUBMISSION = `<SEC-HEADER>
<ACCEPTANCE-DATETIME>20261112161500
</SEC-HEADER>
<XML>
<ownershipDocument>
  <documentType>4</documentType>
  <aff10b5One>0</aff10b5One>
  <issuer><issuerCik>0001900001</issuerCik><issuerName>Acme Industrial Corp</issuerName><issuerTradingSymbol>ACMI</issuerTradingSymbol></issuer>
  <reportingOwner>
    <reportingOwnerId><rptOwnerCik>0001910001</rptOwnerCik><rptOwnerName>RIVERA MARIA</rptOwnerName></reportingOwnerId>
    <reportingOwnerRelationship><isOfficer>1</isOfficer><officerTitle>CEO</officerTitle></reportingOwnerRelationship>
  </reportingOwner>
  <nonDerivativeTable>
    <nonDerivativeTransaction>
      <securityTitle><value>Common Stock</value></securityTitle>
      <transactionDate><value>2026-11-10</value></transactionDate>
      <transactionCoding><transactionCode>P</transactionCode></transactionCoding>
      <transactionAmounts>
        <transactionShares><value>2400</value></transactionShares>
        <transactionPricePerShare><value>50</value></transactionPricePerShare>
        <transactionAcquiredDisposedCode><value>A</value></transactionAcquiredDisposedCode>
      </transactionAmounts>
      <ownershipNature><directOrIndirectOwnership><value>D</value></directOrIndirectOwnership></ownershipNature>
    </nonDerivativeTransaction>
  </nonDerivativeTable>
</ownershipDocument>
</XML>`;

describe('ingestForm4Filings (daily XML)', () => {
  it('discovers, de-duplicates, downloads through SecFetcher and writes a content-addressed bundle', async () => {
    dir = await mkdtemp(join(tmpdir(), 'form4-ingest-'));
    const idxUrl = buildDailyMasterIdxUrl('2026-11-12');
    const goodTxt = 'https://www.sec.gov/Archives/edgar/data/1900001/0001910001-26-000101.txt';
    const responses: Record<string, string> = {
      [idxUrl]: `CIK|Company Name|Form Type|Date Filed|Filename
-----------------------------------------
1900001|Acme Industrial Corp|4|2026-11-12|edgar/data/1900001/0001910001-26-000101.txt
1910001|RIVERA MARIA|4|2026-11-12|edgar/data/1910001/0001910001-26-000101.txt
1900001|Acme Industrial Corp|4|2026-11-12|edgar/data/1900001/0001910001-26-000102.txt
`,
      [goodTxt]: SUBMISSION,
    };
    const requested: string[] = [];
    let now = 0;
    const fetcher = new SecFetcher({
      userAgent: 'ActivistRadarTest/0.1 test@example.org',
      maxRetries: 0,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
      fetchImpl: (async (input: string | URL | Request) => {
        const url = String(input);
        requested.push(url);
        return url in responses ? new Response(responses[url]) : new Response('missing', { status: 404 });
      }) as typeof fetch,
    });

    const result = await ingestForm4Filings({ fetcher, dataDir: dir, indexUrls: [idxUrl] });
    expect(result.discovered).toBe(2);
    expect(result.ingested).toBe(1);
    expect(result.failures.map((f) => f.accession)).toEqual(['0001910001-26-000102']);
    expect(requested).toEqual([idxUrl, goodTxt, 'https://www.sec.gov/Archives/edgar/data/1900001/0001910001-26-000102.txt']);
    expect(result.bundle?.path).toMatch(/raw\/form4\/form4-daily-[0-9a-f]{64}\.json$/);
    const bundle = JSON.parse(await readFile(result.bundle!.path, 'utf8'));
    expect(bundle).toHaveLength(1);
    const filing = Form4FilingInputSchema.parse(bundle[0]);
    expect(filing).toMatchObject({
      accession: '0001910001-26-000101',
      edgarAcceptanceTime: '2026-11-12T21:15:00.000Z',
      edgarUrl: 'https://www.sec.gov/Archives/edgar/data/1900001/000191000126000101/0001910001-26-000101-index.htm',
    });
  });
});

describe('ingestForm4BulkZip (local form345.zip)', () => {
  it('parses a local zip without network access and writes a bundle', async () => {
    dir = await mkdtemp(join(tmpdir(), 'form4-bulk-'));
    const t = (rows: string[][]) => Buffer.from(`${rows.map((r) => r.join('\t')).join('\n')}\n`);
    const zip = buildZip([
      {
        name: 'SUBMISSION.tsv',
        method: 8,
        data: t([
          ['ACCESSION_NUMBER', 'FILING_DATE', 'DOCUMENT_TYPE', 'ISSUERCIK', 'ISSUERNAME', 'ISSUERTRADINGSYMBOL', 'AFF10B5ONE'],
          ['0001910002-26-000102', '10-NOV-2026', '4', '1900001', 'Acme Industrial Corp', 'ACMI', '0'],
        ]),
      },
      {
        name: 'REPORTINGOWNER.tsv',
        method: 8,
        data: t([
          ['ACCESSION_NUMBER', 'RPTOWNERCIK', 'RPTOWNERNAME', 'RPTOWNER_RELATIONSHIP', 'RPTOWNER_TITLE'],
          ['0001910002-26-000102', '1910002', 'CHEN DAVID', 'Officer', 'CFO'],
        ]),
      },
      {
        name: 'NONDERIV_TRANS.tsv',
        method: 8,
        data: t([
          ['ACCESSION_NUMBER', 'NONDERIV_TRANS_SK', 'TRANS_DATE', 'TRANS_CODE', 'TRANS_SHARES', 'TRANS_PRICEPERSHARE'],
          ['0001910002-26-000102', '1', '09-NOV-2026', 'P', '1000', '49'],
        ]),
      },
      { name: 'FOOTNOTES.tsv', method: 0, data: t([['ACCESSION_NUMBER', 'FOOTNOTE_ID', 'FOOTNOTE_TXT']]) },
    ]);
    const zipPath = join(dir, '2026q4_form345.zip');
    await writeFile(zipPath, zip);
    const written = await ingestForm4BulkZip(zipPath, dir);
    expect(written.filingCount).toBe(1);
    expect(written.path).toMatch(/raw\/form4\/form4-bulk-2026q4_form345-[0-9a-f]{64}\.json$/);
    const [filing] = JSON.parse(await readFile(written.path, 'utf8'));
    expect(filing).toMatchObject({ sourceKind: 'bulk_tsv', edgarAcceptanceTime: '2026-11-10T23:59:59.000Z' });
  });
});
