import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { Form4FilingInputSchema } from '../../../src/shared/contracts.ts';
import {
  extractForm345Zip,
  extractZipEntries,
  loadForm345SubmissionsWithUnionByName,
  parseForm345TsvTables,
  parseForm345Zip,
  parseRelationshipTokens,
  parseSecDate,
  type Form345TsvTables,
} from '../../../src/ingest/form4/bulk-tsv-parser.ts';
import { buildZip } from './helpers.ts';

const tsv = (rows: string[][]) => `${rows.map((row) => row.join('\t')).join('\n')}\n`;

const SUBMISSION_HEADER = [
  'ACCESSION_NUMBER',
  'FILING_DATE',
  'PERIOD_OF_REPORT',
  'DATE_OF_ORIG_SUB',
  'DOCUMENT_TYPE',
  'ISSUERCIK',
  'ISSUERNAME',
  'ISSUERTRADINGSYMBOL',
  'REMARKS',
  'AFF10B5ONE',
];

const TABLES: Form345TsvTables = {
  submissionTsv: tsv([
    SUBMISSION_HEADER,
    ['0001910002-26-000102', '10-NOV-2026', '09-NOV-2026', '', '4', '1900001', 'Acme Industrial Corp', 'ACMI', '', '0'],
    ['0001910003-26-000105', '16-NOV-2026', '12-NOV-2026', '13-NOV-2026', '4/A', '1900001', 'Acme Industrial Corp', 'acmi', 'See  F1', 'false'],
    ['0009999999-26-000001', '16-NOV-2026', '12-NOV-2026', '', '3', '1900001', 'Acme Industrial Corp', 'ACMI', '', ''],
    ['0001940001-26-000401', '2026-11-23', '2026-11-20', '', '4', '1900004', 'JointCo Holdings', 'NONE', '', '1'],
  ]),
  reportingOwnerTsv: tsv([
    ['ACCESSION_NUMBER', 'RPTOWNERCIK', 'RPTOWNERNAME', 'RPTOWNER_RELATIONSHIP', 'RPTOWNER_TITLE'],
    ['0001910002-26-000102', '1910002', 'CHEN DAVID', 'Officer', 'Chief Financial Officer'],
    ['0001910003-26-000105', '1910003', 'PATEL ANIL', 'Director,Officer', 'Chief Operating Officer'],
    ['0001940001-26-000401', '1940001', 'DOE JANE', 'Director, Officer', 'CEO'],
    ['0001940001-26-000401', '1940002', 'DOE FAMILY TRUST', '10% Owner', 'Chief Executive Officer'],
  ]),
  nonDerivTransTsv: tsv([
    [
      'ACCESSION_NUMBER',
      'NONDERIV_TRANS_SK',
      'SECURITY_TITLE',
      'TRANS_DATE',
      'TRANS_CODE',
      'TRANS_SHARES',
      'TRANS_PRICEPERSHARE',
      'TRANS_PRICEPERSHARE_FN',
      'TRANS_ACQUIRED_DISP_CD',
      'DIRECT_INDIRECT_OWNERSHIP',
      'NATURE_OF_OWNERSHIP',
      'NATURE_OF_OWNERSHIP_FN',
    ],
    ['0001910003-26-000105', '502', 'Common Stock', '12-NOV-2026', 'S', '50', '52', '', 'D', 'D', '', ''],
    ['0001910003-26-000105', '501', 'Common Stock', '12-NOV-2026', 'P', '2000', '51.00', 'F1', 'A', 'D', '', ''],
    ['0001910002-26-000102', '400', 'Common Stock', '09-NOV-2026', 'P', '1,000', '49', '', 'A', 'D', '', ''],
    ['0001940001-26-000401', '900', 'Common Stock', '20-NOV-2026', 'P', '4000', '50', '', 'A', 'I', 'By trust', 'F1,F2'],
  ]),
  footnotesTsv: tsv([
    ['ACCESSION_NUMBER', 'FOOTNOTE_ID', 'FOOTNOTE_TXT'],
    ['0001910003-26-000105', 'F1', 'This amendment corrects the  share count.'],
    ['0001940001-26-000401', 'F1', 'Held jointly.'],
  ]),
};

describe('SEC bulk helpers', () => {
  it('parses YYYY-MM-DD and DD-MON-YYYY dates', () => {
    expect(parseSecDate('15-NOV-2026')).toBe('2026-11-15');
    expect(parseSecDate('5-jan-2024')).toBe('2024-01-05');
    expect(parseSecDate('2026-11-15')).toBe('2026-11-15');
    expect(parseSecDate('31-FEB-2026')).toBeNull();
    expect(parseSecDate('')).toBeNull();
    expect(parseSecDate(null)).toBeNull();
  });

  it('tokenizes RPTOWNER_RELATIONSHIP', () => {
    expect(parseRelationshipTokens('Officer')).toEqual(['OFFICER']);
    expect(parseRelationshipTokens('Director, Officer')).toEqual(['DIRECTOR', 'OFFICER']);
    expect(parseRelationshipTokens('10% Owner')).toEqual(['TENPERCENTOWNER']);
    expect(parseRelationshipTokens('TenPercentOwner|Other')).toEqual(['TENPERCENTOWNER', 'OTHER']);
    expect(parseRelationshipTokens('ten-percent_owner;director')).toEqual(['TENPERCENTOWNER', 'DIRECTOR']);
    expect(parseRelationshipTokens(null)).toEqual([]);
  });
});

describe('parseForm345TsvTables', () => {
  const filings = parseForm345TsvTables(TABLES);

  it('keeps only Form 4 / 4/A submissions, schema-valid, sorted by accession', () => {
    expect(filings.map((f) => f.accession)).toEqual([
      '0001910002-26-000102',
      '0001910003-26-000105',
      '0001940001-26-000401',
    ]);
    for (const filing of filings) expect(Form4FilingInputSchema.safeParse(filing).success).toBe(true);
  });

  it('uses the filing-date baseline timestamp and bulk source metadata', () => {
    const amendment = filings[1]!;
    expect(amendment).toMatchObject({
      formType: '4/A',
      sourceKind: 'bulk_tsv',
      timestampPrecision: 'filing_date',
      filingDate: '2026-11-16',
      edgarAcceptanceTime: '2026-11-16T23:59:59.000Z',
      dateOfOrigSub: '2026-11-13',
      aff10b5One: '0',
      issuerCik: '0001900001',
      ticker: 'ACMI',
      remarks: 'See F1',
      edgarUrl: 'https://www.sec.gov/Archives/edgar/data/1900001/000191000326000105/0001910003-26-000105-index.htm',
    });
    expect(filings[2]!.ticker).toBeNull();
    expect(filings[2]!.aff10b5One).toBe('1');
  });

  it('orders lines by NONDERIV_TRANS_SK and collects *_FN footnote ids', () => {
    const amendment = filings[1]!;
    expect(amendment.transactions.map((t) => [t.lineId, t.transCode, t.shares, t.pricePerShare, t.footnoteIds])).toEqual([
      ['0001910003-26-000105:ND:1', 'P', 2000, 51, ['F1']],
      ['0001910003-26-000105:ND:2', 'S', 50, 52, []],
    ]);
    expect(amendment.footnotes).toEqual([{ id: 'F1', text: 'This amendment corrects the share count.' }]);
    expect(filings[0]!.transactions[0]!.shares).toBe(1000);
    expect(filings[2]!.transactions[0]).toMatchObject({ directOrIndirect: 'I', natureOfOwnership: 'By trust', footnoteIds: ['F1', 'F2'] });
  });

  it('qualifies officers only from RPTOWNER_RELATIONSHIP, never RPTOWNER_TITLE', () => {
    const [doe, trust] = filings[2]!.reportingOwners;
    expect(doe).toMatchObject({ cik: '0001940001', isOfficer: true, isDirector: true, relationships: ['DIRECTOR', 'OFFICER'] });
    expect(trust).toMatchObject({
      cik: '0001940002',
      isOfficer: false,
      isTenPercentOwner: true,
      relationships: ['TENPERCENTOWNER'],
      officerTitle: 'Chief Executive Officer',
    });
  });
});

describe('form345.zip extraction', () => {
  const files = [
    { name: '2026q4_form345/SUBMISSION.tsv', data: Buffer.from(TABLES.submissionTsv), method: 8 as const },
    { name: '2026q4_form345/reportingowner.TSV', data: Buffer.from(TABLES.reportingOwnerTsv), method: 0 as const },
    { name: 'NONDERIV_TRANS.tsv', data: Buffer.from(TABLES.nonDerivTransTsv), method: 8 as const },
    { name: 'Footnotes.tsv', data: Buffer.from(TABLES.footnotesTsv), method: 0 as const },
    { name: 'DERIV_TRANS.tsv', data: Buffer.from('ACCESSION_NUMBER\n'), method: 8 as const },
  ];

  it('extracts stored and deflated entries and finds the four tables case-insensitively', () => {
    const zip = buildZip(files);
    expect([...extractZipEntries(zip).keys()]).toHaveLength(5);
    expect(extractForm345Zip(zip)).toEqual(TABLES);
    expect(parseForm345Zip(zip)).toEqual(parseForm345TsvTables(TABLES));
  });

  it('fails loudly on a missing table, a corrupt entry or a non-zip buffer', () => {
    expect(() => extractForm345Zip(buildZip(files.filter((f) => !/footnotes/i.test(f.name))))).toThrow(/FOOTNOTES\.TSV/);
    const corrupt = buildZip([{ name: 'SUBMISSION.tsv', data: Buffer.from('abc'), method: 0 }]);
    corrupt[30 + 'SUBMISSION.tsv'.length] = 'x'.charCodeAt(0);
    expect(() => extractZipEntries(corrupt)).toThrow(/CRC/);
    expect(() => extractZipEntries(Buffer.from('not a zip at all, just some bytes'))).toThrow(/Not a ZIP/);
  });

  it('rejects duplicate entry paths', () => {
    const entry = { name: 'SUBMISSION.tsv', data: Buffer.from('abc'), method: 0 as const };
    expect(() => extractZipEntries(buildZip([entry, entry]))).toThrow('duplicate entry SUBMISSION.tsv');
  });

  it('reads empty entries and counts directory entries toward the expansion limit', () => {
    const empty = { name: 'EMPTY.tsv', data: Buffer.alloc(0), method: 8 as const };
    const zip = buildZip([{ name: 'dir/', data: Buffer.alloc(5000), method: 8 }, empty]);
    expect([...extractZipEntries(zip, 5000)]).toEqual([['EMPTY.tsv', Buffer.alloc(0)]]);
    expect(() => extractZipEntries(zip, 4999)).toThrow('4999 byte expansion limit');
  });

  it.each([0, 8] as const)('rejects a method %i entry larger than its declared size, with or without a limit', (method) => {
    const zip = buildZip([{ name: 'SUBMISSION.tsv', data: Buffer.alloc(100_000, 'a'), method }]);
    const central = zip.readUInt32LE(zip.length - 22 + 16);
    zip.writeUInt32LE(10, central + 24);
    // Stored: refused before copying. Deflate: zlib stops at the declared size instead of inflating it all.
    const expected = method === 0 ? /size\/CRC/ : /larger than 10 bytes/;
    expect(() => extractZipEntries(zip)).toThrow(expected);
    expect(() => extractZipEntries(zip, 1_000_000)).toThrow(expected);
  });
});

describe('loadForm345SubmissionsWithUnionByName', () => {
  let dir: string | null = null;
  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('unions pre- and post-2023-04-01 SUBMISSION.tsv schemas by column name', async () => {
    dir = await mkdtemp(join(tmpdir(), 'form345-'));
    const pre = join(dir, '2022q4_SUBMISSION.tsv');
    const post = join(dir, '2026q4_SUBMISSION.tsv');
    await writeFile(
      pre,
      tsv([
        ['ACCESSION_NUMBER', 'FILING_DATE', 'DOCUMENT_TYPE', 'ISSUERCIK', 'REMARKS'],
        ['0000000001-22-000001', '15-NOV-2022', '4', '0000320193', 'He said "hi" (1)'],
      ]),
    );
    await writeFile(
      post,
      tsv([
        ['ACCESSION_NUMBER', 'FILING_DATE', 'DOCUMENT_TYPE', 'AFF10B5ONE', 'ISSUERCIK', 'REMARKS'],
        ['0000000002-26-000001', '15-NOV-2026', '4', '1', '0001900001', ''],
        ['0000000003-26-000001', '16-NOV-2026', '4/A', '0', '0001900001', ''],
      ]),
    );
    const rows = await loadForm345SubmissionsWithUnionByName([post, pre]);
    expect(rows).toEqual([
      {
        ACCESSION_NUMBER: '0000000001-22-000001',
        FILING_DATE: '15-NOV-2022',
        DOCUMENT_TYPE: '4',
        AFF10B5ONE: null,
        ISSUERCIK: '0000320193',
        REMARKS: 'He said "hi" (1)',
      },
      {
        ACCESSION_NUMBER: '0000000002-26-000001',
        FILING_DATE: '15-NOV-2026',
        DOCUMENT_TYPE: '4',
        AFF10B5ONE: '1',
        ISSUERCIK: '0001900001',
        REMARKS: null,
      },
      {
        ACCESSION_NUMBER: '0000000003-26-000001',
        FILING_DATE: '16-NOV-2026',
        DOCUMENT_TYPE: '4/A',
        AFF10B5ONE: '0',
        ISSUERCIK: '0001900001',
        REMARKS: null,
      },
    ]);
    expect(await loadForm345SubmissionsWithUnionByName([])).toEqual([]);
  });
});
