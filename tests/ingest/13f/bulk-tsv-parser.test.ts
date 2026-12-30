import { describe, expect, it } from 'vitest';
import { Form13fFilingRawInputSchema } from '../../../src/shared/contracts.ts';
import {
  enrichAcceptanceTimesFromSubmissions,
  inferSecurityType,
  parseCompanyTickersJson,
  parseForm13fZip,
  type Form13fParseOptions,
} from '../../../src/ingest/13f/bulk-tsv-parser.ts';
import { parseTsv } from '../../../src/ingest/form4/bulk-tsv-parser.ts';
import { mergeForm13fBundles } from '../../../src/db/builder.ts';
import { buildZip } from '../form4/helpers.ts';

const tsv = (rows: string[][]) => `${rows.map((row) => row.join('\t')).join('\n')}\n`;

const SEED = '0001791786';

interface Form13fTsvTables {
  submissionTsv: string;
  coverPageTsv: string;
  summaryPageTsv: string;
  infoTableTsv: string;
}

const TABLES: Form13fTsvTables = {
  submissionTsv: tsv([
    ['ACCESSION_NUMBER', 'FILING_DATE', 'SUBMISSIONTYPE', 'CIK', 'PERIODOFREPORT'],
    ['0001791786-26-000010', '14-NOV-2026', '13F-HR', '1791786', '30-SEP-2026'],
    ['0001791786-26-000011', '20-NOV-2026', '13F-HR/A', '1791786', '30-SEP-2026'],
    ['0001900099-26-000001', '13-NOV-2026', '13F-NT', '1900099', '30-SEP-2026'],
    ['0001900099-26-000002', '13-NOV-2026', '10-K', '1900099', '30-SEP-2026'],
  ]),
  coverPageTsv: tsv([
    ['ACCESSION_NUMBER', 'REPORTCALENDARORQUARTER', 'ISAMENDMENT', 'AMENDMENTNO', 'AMENDMENTTYPE', 'FILINGMANAGER_NAME', 'REPORTTYPE'],
    ['0001791786-26-000010', '30-SEP-2026', '', '', '', 'Elliott Investment Management L.P.', '13F HOLDINGS REPORT'],
    ['0001791786-26-000011', '30-SEP-2026', 'Y', '1', 'NEW HOLDINGS', 'Elliott Investment Management L.P.', '13F HOLDINGS REPORT'],
    ['0001900099-26-000001', '30-SEP-2026', '', '', '', 'Peer Capital LLC', '13F NOTICE'],
  ]),
  summaryPageTsv: tsv([
    ['ACCESSION_NUMBER', 'TABLEENTRYTOTAL', 'TABLEVALUETOTAL', 'ISCONFIDENTIALOMITTED'],
    ['0001791786-26-000010', '3', '1,250,000', 'N'],
    ['0001791786-26-000011', '1', '5000', ''],
  ]),
  infoTableTsv: tsv([
    [
      'ACCESSION_NUMBER',
      'INFOTABLE_SK',
      'NAMEOFISSUER',
      'TITLEOFCLASS',
      'CUSIP',
      'FIGI',
      'VALUE',
      'SSHPRNAMT',
      'SSHPRNAMTTYPE',
      'PUTCALL',
      'INVESTMENTDISCRETION',
    ],
    ['0001791786-26-000010', '12', 'ACME CORP', 'PUT', '000111222', '', '50000', '1000', 'SH', 'Put', 'SOLE'],
    ['0001791786-26-000010', '10', 'ACME CORP', 'COM', '000111222', 'BBG000ACME01', '1000000', '20000', 'SH', '', 'SOLE'],
    ['0001791786-26-000010', '11', 'GLOBAL ADR CO', 'SPONSORED ADR', '000333444', '', '200000', '4000', 'SH', '', 'DFND'],
    ['0001791786-26-000011', '20', 'NEW CO', 'CL A', '000555666', '', '5000', '100', 'SH', '', 'SOLE'],
  ]),
};

const zipOf = (tables: Form13fTsvTables) =>
  buildZip([
    { name: 'SUBMISSION.tsv', method: 8, data: Buffer.from(tables.submissionTsv) },
    { name: 'COVERPAGE.tsv', method: 8, data: Buffer.from(tables.coverPageTsv) },
    { name: 'SUMMARYPAGE.tsv', method: 8, data: Buffer.from(tables.summaryPageTsv) },
    { name: 'INFOTABLE.tsv', method: 8, data: Buffer.from(tables.infoTableTsv) },
  ]);
const parseTables = (tables: Form13fTsvTables, options?: Form13fParseOptions) => parseForm13fZip(zipOf(tables), options);

describe('inferSecurityType', () => {
  it.each([
    ['SPDR S&P 500 ETF TR', 'etf'],
    ['EXCHANGE TRADED FD', 'etf'],
    ['SPONSORED ADR', 'adr'],
    ['ADS', 'adr'],
    ['TERM TRUST', 'closed_end_fund'],
    ['CLOSED-END FUND', 'closed_end_fund'],
    ['PFD SER A', 'preferred'],
    ['PREFERRED', 'preferred'],
    ['COM', 'common_stock'],
    ['COM NEW', 'common_stock'],
    ['CL A', 'common_stock'],
    ['CL B', 'common_stock'],
    ['ORD SHS', 'common_stock'],
    ['COMMON STOCK', 'common_stock'],
    ['NOTE 2.000% 6/1', 'other'],
    ['', 'other'],
  ])('%s -> %s', (title, expected) => {
    expect(inferSecurityType(title)).toBe(expected);
  });
});

describe('parseForm13fZip', () => {
  it('maps SUBMISSION / COVERPAGE / SUMMARYPAGE / INFOTABLE rows into validated raw filings', () => {
    const filings = parseTables(TABLES, { seedCiks: new Set([SEED]) });
    expect(filings.map((f) => f.accessionNumber)).toEqual([
      '0001791786-26-000010',
      '0001791786-26-000011',
      '0001900099-26-000001',
    ]);
    for (const f of filings) Form13fFilingRawInputSchema.parse(f);

    const [initial, amendment, notice] = filings;
    expect(initial).toMatchObject({
      managerCik: SEED,
      managerName: 'Elliott Investment Management L.P.',
      formType: '13F-HR',
      reportType: '13F HOLDINGS REPORT',
      periodOfReport: '2026-09-30',
      filingDate: '2026-11-14',
      edgarAcceptanceTime: '2026-11-14T23:59:59.000Z',
      timestampPrecision: 'filing_date',
      amendmentNo: null,
      amendmentType: null,
      isConfidentialOmitted: 'N',
      tableEntryTotal: 3,
      tableValueTotal: 1_250_000,
      sourceUrl: 'https://www.sec.gov/Archives/edgar/data/1791786/000179178626000010/0001791786-26-000010-index.htm',
      isSeedCohort: true,
    });
    // Rows are ordered by INFOTABLE_SK; options and FIGI are kept; type inferred from title.
    expect(initial!.holdings.map((h) => [h.infotableSk, h.securityType, h.putCall, h.figi, h.value])).toEqual([
      ['10', 'common_stock', null, 'BBG000ACME01', 1_000_000],
      ['11', 'adr', null, null, 200_000],
      ['12', 'other', 'Put', null, 50_000],
    ]);
    expect(initial!.holdings[0]).toMatchObject({ cusip: '000111222', sshPrnamt: 20_000, sshPrnamtType: 'SH', investmentDiscretion: 'SOLE' });

    expect(amendment).toMatchObject({
      formType: '13F-HR/A',
      amendmentNo: 1,
      amendmentType: 'NEW HOLDINGS',
      isConfidentialOmitted: null,
      tableEntryTotal: 1,
    });
    expect(notice).toMatchObject({
      formType: '13F-NT',
      reportType: '13F NOTICE',
      isSeedCohort: false,
      tableEntryTotal: null,
      tableValueTotal: null,
      holdings: [],
    });
  });

  it('marks every manager as seed without seedCiks, and drops peers with includeNonSeed: false', () => {
    expect(parseTables(TABLES).map((f) => [f.accessionNumber, f.isSeedCohort])).toEqual([
      ['0001791786-26-000010', true],
      ['0001791786-26-000011', true],
      ['0001900099-26-000001', true],
    ]);
    const seedOnly = parseTables(TABLES, { seedCiks: new Set([SEED]), includeNonSeed: false });
    expect(seedOnly.map((f) => f.managerCik)).toEqual([SEED, SEED]);
  });

  it('throws on an unknown report type for a holdings filing', () => {
    const bad = { ...TABLES, coverPageTsv: TABLES.coverPageTsv.replace('13F HOLDINGS REPORT\n', 'SOMETHING\n') };
    expect(() => parseTables(bad)).toThrow(/REPORTTYPE/);
  });

  it('keeps the complete base and amendment for the selected manager and report period', () => {
    const tables = {
      ...TABLES,
      submissionTsv: TABLES.submissionTsv + '0001791786-26-000012\t21-NOV-2026\t13F-HR/A\t1791786\t30-JUN-2026\n',
      infoTableTsv: TABLES.infoTableTsv + '0001900099-26-000001\t30\tPEER SECURITY\tCOM\n',
    };
    const sample = { reportPeriod: '2026-09-30', maxFilings: 2, maxHoldings: 4, maxUncompressedBytes: 4096 };
    const options = { seedCiks: new Set([SEED]), includeNonSeed: false, sample };
    const selected = parseTables(tables, options);
    expect(selected.map((row) => [row.formType, row.holdings.length])).toEqual([['13F-HR', 3], ['13F-HR/A', 1]]);
    expect(() => parseTables(tables, { ...options, sample: { ...sample, maxFilings: 1 } })).toThrow('limit of 1');
    expect(() => parseTables(tables, { ...options, sample: { ...sample, maxHoldings: 3 } })).toThrow('limit of 3 rows');
  });
});

describe('seed-only filtering', () => {
  const seedCiks = new Set([SEED]);
  /** `TABLES` plus a peer filing that has rows in every table. */
  const mixed: Form13fTsvTables = {
    submissionTsv: `${TABLES.submissionTsv}0001900099-26-000003\t14-NOV-2026\t13F-HR\t1900099\t30-SEP-2026\n`,
    coverPageTsv: `${TABLES.coverPageTsv}0001900099-26-000003\t30-SEP-2026\t\t\t\tPeer Capital LLC\t13F HOLDINGS REPORT\n`,
    summaryPageTsv: `${TABLES.summaryPageTsv}0001900099-26-000003\t1\t700\tN\n`,
    infoTableTsv: `${TABLES.infoTableTsv}0001900099-26-000003\t30\tPEER CO\tCOM\t000777888\t\t700\t7\tSH\t\tSOLE\n`,
  };
  const moveFirstColumn = (table: string, to: number) =>
    tsv(table.trimEnd().split('\n').map((line) => {
      const [first, ...rest] = line.split('\t');
      return [...rest.slice(0, to), first!, ...rest.slice(to)];
    }));
  const mapTables = (map: (table: string) => string) =>
    Object.fromEntries(Object.entries(mixed).map(([key, table]) => [key, map(table)])) as unknown as Form13fTsvTables;

  it.each([
    ['ACCESSION_NUMBER in column 0', mixed],
    ['ACCESSION_NUMBER in a middle column', mapTables((table) => moveFirstColumn(table, 2))],
    ['ACCESSION_NUMBER in the last column', mapTables((table) => moveFirstColumn(table, Infinity))],
    ['CRLF line endings and blank lines', mapTables((table) => table.replaceAll('\n', '\r\n\r\n'))],
  ])('returns the same seed filings as filtering after a full parse: %s', (_name, tables) => {
    const full = parseTables(tables, { seedCiks });
    expect(full.map((f) => [f.accessionNumber, f.isSeedCohort, f.holdings.length])).toEqual([
      ['0001791786-26-000010', true, 3],
      ['0001791786-26-000011', true, 1],
      ['0001900099-26-000001', false, 0],
      ['0001900099-26-000003', false, 1],
    ]);
    const expected = full.filter((f) => f.isSeedCohort);
    expect(parseTables(tables, { seedCiks, includeNonSeed: false })).toEqual(expected);
  });

  it('gives the same filings from two archives that number their rows differently, and in either mode', () => {
    const renumbered = { ...mixed, infoTableTsv: mixed.infoTableTsv.replace(/^([\d-]+\t)(\d+)/gm, (_, accession: string, row: string) => `${accession}${900 - Number(row)}`) };
    const all = { seedCiks };
    const seedOnly = { seedCiks, includeNonSeed: false };
    const merged = (...reads: Array<ReturnType<typeof parseTables>>) => {
      const paths = reads.map((_, i) => `raw/13f/bundle-${i}.json`);
      return mergeForm13fBundles(
        paths.map((path) => ({ path, kind: 'raw' as const, sha256: '0'.repeat(64), bytes: 1 })),
        new Map(paths.map((path, i) => [path, Buffer.from(JSON.stringify({ schemaVersion: '1', filings: reads[i] }))])),
      ).filings.map(({ accessionNumber, holdings }) => [accessionNumber, holdings.length]);
    };
    const once = parseTables(mixed, all).map(({ accessionNumber, holdings }) => [accessionNumber, holdings.length]);
    for (const other of [parseTables(renumbered, all), parseTables(renumbered, seedOnly), parseTables(renumbered), parseTables(mixed, seedOnly)]) {
      expect(merged(parseTables(mixed, all), other)).toEqual(once);
      expect(merged(other, parseTables(mixed, all))).toEqual(once);
    }
  });

  it('filters on the same duplicate ACCESSION_NUMBER column that row objects keep', () => {
    const table = 'ACCESSION_NUMBER\tX\taccession_number \na\t1\tb\nb\t2\ta\n';
    const full = parseTsv(table);
    expect(full.map((row) => row.ACCESSION_NUMBER)).toEqual(['b', 'a']);
    for (const content of [table, Buffer.from(table)]) {
      expect(parseTsv(content, new Set(['a']))).toEqual(full.filter((row) => row.ACCESSION_NUMBER === 'a'));
    }
  });

  it('skips unselected COVERPAGE, SUMMARYPAGE and INFOTABLE rows before building row objects', () => {
    const accessions = new Set(['0001791786-26-000010', '0001791786-26-000011']);
    for (const table of [mixed.coverPageTsv, mixed.summaryPageTsv, mixed.infoTableTsv]) {
      const expected = parseTsv(table).filter((row) => accessions.has(row.ACCESSION_NUMBER!));
      expect(expected.length).toBeGreaterThan(0);
      expect(parseTsv(table, accessions)).toEqual(expected);
      expect(parseTsv(Buffer.from(table), accessions)).toEqual(expected);
    }
    // The row limit counts only selected rows, so it proves the filter reaches INFOTABLE.
    expect(parseTsv(mixed.infoTableTsv, accessions, 4)).toHaveLength(4);
  });

  it('reads strings and buffers alike: BOM, multi-byte text, lone CR, short rows, no trailing newline', () => {
    const table = '\uFEFFName\tACCESSION_NUMBER\tX\r\nSociété 日本\ta-1\t1\rshort\n \t \nZoë\ta-2';
    const rows = [
      { NAME: 'Société 日本', ACCESSION_NUMBER: 'a-1', X: '1' },
      { NAME: 'short', ACCESSION_NUMBER: null, X: null },
      { NAME: 'Zoë', ACCESSION_NUMBER: 'a-2', X: null },
    ];
    for (const content of [table, Buffer.from(table)]) {
      expect(parseTsv(content)).toEqual(rows);
      expect(parseTsv(content, new Set(['a-2']))).toEqual([rows[2]]);
      expect(parseTsv(content, new Set())).toEqual([]);
    }
    expect(parseTsv('')).toEqual([]);
  });

  it('keeps only the seed holdings out of a 50k-row peer INFOTABLE, quickly', () => {
    const peerRows = '0001900099-26-000003\t31\tPEER CO\tCOM\t000777888\t\t700\t7\tSH\t\tSOLE\n'.repeat(50_000);
    const zip = zipOf({ ...mixed, infoTableTsv: mixed.infoTableTsv + peerRows });
    const started = performance.now();
    const filings = parseForm13fZip(zip, { seedCiks, includeNonSeed: false });
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(filings.map((f) => [f.managerCik, f.holdings.length])).toEqual([[SEED, 3], [SEED, 1]]);
  });
});

describe('form13f.zip', () => {
  const entries = [
    { name: '2026q3_form13f/SUBMISSION.tsv', method: 8, data: Buffer.from(TABLES.submissionTsv) },
    { name: '2026q3_form13f/COVERPAGE.tsv', method: 8, data: Buffer.from(TABLES.coverPageTsv) },
    { name: '2026q3_form13f/SUMMARYPAGE.tsv', method: 0, data: Buffer.from(TABLES.summaryPageTsv) },
    { name: '2026q3_form13f/INFOTABLE.tsv', method: 8, data: Buffer.from(TABLES.infoTableTsv) },
  ] satisfies Parameters<typeof buildZip>[0];
  const zip = buildZip(entries);

  it('rejects a second copy of a required table under another path or case', () => {
    for (const name of ['../infotable.tsv', 'other/INFOTABLE.tsv']) {
      const shadowed = buildZip([...entries, { name, method: 0, data: Buffer.from('ACCESSION_NUMBER\n') }]);
      expect(() => parseForm13fZip(shadowed)).toThrow('more than one INFOTABLE.TSV');
    }
    const readmes = ['a/README.txt', 'b/readme.txt'].map((name) => ({ name, method: 0 as const, data: Buffer.from('x') }));
    expect(parseForm13fZip(buildZip([...entries, ...readmes]))).toEqual(parseTables(TABLES));
  });

  it('ignores a corrupt auxiliary entry but not a corrupt required table', () => {
    const corruptFirst = (name: string, files: typeof entries) => {
      const bytes = buildZip(files);
      bytes[30 + name.length]! ^= 0xff;
      return bytes;
    };
    const readme = { name: 'README.txt', method: 0 as const, data: Buffer.from('readme') };
    expect(parseForm13fZip(corruptFirst(readme.name, [readme, ...entries]))).toEqual(parseTables(TABLES));
    const [submission, cover, summary, info] = entries;
    expect(() => parseForm13fZip(corruptFirst(summary!.name, [summary!, submission!, cover!, info!]))).toThrow(/size\/CRC/);
  });

  it('counts auxiliary entries toward the declared expansion limit', () => {
    const sample = { reportPeriod: '2026-09-30', maxFilings: 3, maxHoldings: 4, maxUncompressedBytes: 4096 };
    expect(parseForm13fZip(zip, { sample })).toHaveLength(3);
    const oversized = buildZip([...entries, { name: 'README.txt', method: 8, data: Buffer.alloc(5000) }]);
    expect(() => parseForm13fZip(oversized, { sample })).toThrow('4096 byte expansion limit');
  });

  it('finds the four tables by basename and parses them', () => {
    expect(parseForm13fZip(zip, { seedCiks: new Set([SEED]) })).toEqual(parseTables(TABLES, { seedCiks: new Set([SEED]) }));
  });

  it('reports a missing table', () => {
    const partial = buildZip([{ name: 'SUBMISSION.tsv', method: 0, data: Buffer.from(TABLES.submissionTsv) }]);
    expect(() => parseForm13fZip(partial)).toThrow(/missing COVERPAGE\.TSV/);
  });

  it('rejects an archive that declares more expanded bytes than the sample permits', () => {
    expect(() => parseForm13fZip(zip, {
      sample: { reportPeriod: '2026-09-30', maxFilings: 2, maxHoldings: 4, maxUncompressedBytes: 100 },
    })).toThrow('100 byte expansion limit');
  });
});

describe('enrichAcceptanceTimesFromSubmissions', () => {
  it('upgrades filings found in submissions JSON to acceptance_datetime and leaves the rest at filing_date', () => {
    const filings = parseTables(TABLES, { seedCiks: new Set([SEED]) });
    const enriched = enrichAcceptanceTimesFromSubmissions(filings, {
      '1791786': {
        cik: '1791786',
        filings: {
          recent: {
            accessionNumber: ['0001791786-26-000011', '0001791786-26-000010', 'garbage'],
            acceptanceDateTime: ['2026-11-20T16:31:02.000Z', '2026-11-14T21:05:44.000Z', '2026-01-01T00:00:00.000Z'],
          },
        },
      },
    });
    expect(enriched.map((f) => [f.accessionNumber, f.edgarAcceptanceTime, f.timestampPrecision])).toEqual([
      ['0001791786-26-000010', '2026-11-14T21:05:44.000Z', 'acceptance_datetime'],
      ['0001791786-26-000011', '2026-11-20T16:31:02.000Z', 'acceptance_datetime'],
      ['0001900099-26-000001', '2026-11-13T23:59:59.000Z', 'filing_date'],
    ]);
    // Input is not mutated.
    expect(filings[0]!.timestampPrecision).toBe('filing_date');
    for (const f of enriched) Form13fFilingRawInputSchema.parse(f);
  });

  it.each(['2026-11-14', '2026-11-14T12:00:00', '2026-02-30T12:00:00Z', null])(
    'keeps the filing date and any previously known instant for incomplete or invalid acceptance %s',
    (time) => {
      const filings = parseTables(TABLES);
      const recent = { accessionNumber: [filings[0]!.accessionNumber], acceptanceDateTime: [time] };
      const source = { [SEED]: { filings: { recent } } };
      expect(enrichAcceptanceTimesFromSubmissions(filings, source)).toEqual(filings);
      const exact = enrichAcceptanceTimesFromSubmissions(filings, {
        [SEED]: { filings: { recent: { ...recent, acceptanceDateTime: ['2026-11-14T00:00:00-05:00'] } } },
      });
      expect(exact[0]).toMatchObject({ timestampPrecision: 'acceptance_datetime', edgarAcceptanceTime: '2026-11-14T05:00:00.000Z' });
      expect(enrichAcceptanceTimesFromSubmissions(exact, source)).toEqual(exact);
    },
  );

  it('accepts a Map and ignores malformed submissions JSON', () => {
    const filings = parseTables(TABLES);
    const enriched = enrichAcceptanceTimesFromSubmissions(filings, new Map([[SEED, { filings: {} }]]));
    expect(filings).toHaveLength(3);
    expect(enriched).toEqual(filings);
  });
});

describe('parseCompanyTickersJson', () => {
  it('parses SEC company_tickers.json into normalized { cik, ticker, title } rows', () => {
    expect(
      parseCompanyTickersJson({
        '0': { cik_str: 320193, ticker: 'AAPL', title: 'Apple Inc.' },
        '1': { cik_str: '789019', ticker: 'msft', title: 'MICROSOFT CORP' },
        '2': { cik_str: 0, ticker: 'BAD', title: 'zero cik' },
        '3': { ticker: 'NOCIK' },
      }),
    ).toEqual([
      { cik: '0000320193', ticker: 'AAPL', title: 'Apple Inc.' },
      { cik: '0000789019', ticker: 'MSFT', title: 'MICROSOFT CORP' },
    ]);
    expect(parseCompanyTickersJson(null)).toEqual([]);
  });
});
