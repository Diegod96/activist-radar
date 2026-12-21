import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  INGEST_SOURCES,
  ingest13fBulkZip,
  ingest13fFilings,
  ingestNeedsNetwork,
  resolve13fQuarter,
} from '../../../src/cli/ingest.ts';
import {
  buildCompanyTickersUrl,
  buildForm13fBulkZipUrl,
  buildQuarterlyMasterIdxUrl,
  buildSubmissionsUrl,
} from '../../../src/sec/edgar-index.ts';
import { SecFetcher } from '../../../src/sec/fetcher.ts';
import { Form13fBundleInputSchema } from '../../../src/shared/contracts.ts';
import { evaluate13fBundle } from '../../../src/ingest/13f/gates.ts';
import { buildZip } from '../form4/helpers.ts';

let dir: string | null = null;
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = null;
});

const SEED = '0001791786';
const t = (rows: string[][]) => Buffer.from(`${rows.map((r) => r.join('\t')).join('\n')}\n`);

const ZIP = buildZip([
  {
    name: 'SUBMISSION.tsv',
    method: 8,
    data: t([
      ['ACCESSION_NUMBER', 'FILING_DATE', 'SUBMISSIONTYPE', 'CIK', 'PERIODOFREPORT'],
      ['0001900099-26-000001', '13-NOV-2026', '13F-HR', '1900099', '30-SEP-2026'],
      ['0001791786-26-000010', '14-NOV-2026', '13F-HR', '1791786', '30-SEP-2026'],
    ]),
  },
  {
    name: 'COVERPAGE.tsv',
    method: 8,
    data: t([
      ['ACCESSION_NUMBER', 'AMENDMENTNO', 'AMENDMENTTYPE', 'FILINGMANAGER_NAME', 'REPORTTYPE'],
      ['0001900099-26-000001', '', '', 'Peer Capital LLC', '13F HOLDINGS REPORT'],
      ['0001791786-26-000010', '', '', 'Elliott Investment Management L.P.', '13F HOLDINGS REPORT'],
    ]),
  },
  {
    name: 'SUMMARYPAGE.tsv',
    method: 0,
    data: t([
      ['ACCESSION_NUMBER', 'TABLEENTRYTOTAL', 'TABLEVALUETOTAL', 'ISCONFIDENTIALOMITTED'],
      ['0001900099-26-000001', '1', '1000', 'N'],
      ['0001791786-26-000010', '1', '2500', 'N'],
    ]),
  },
  {
    name: 'INFOTABLE.tsv',
    method: 8,
    data: t([
      ['ACCESSION_NUMBER', 'INFOTABLE_SK', 'NAMEOFISSUER', 'TITLEOFCLASS', 'CUSIP', 'VALUE', 'SSHPRNAMT', 'SSHPRNAMTTYPE', 'PUTCALL'],
      ['0001900099-26-000001', '1', 'ACME CORP', 'COM', '000111222', '1000', '100', 'SH', ''],
      ['0001791786-26-000010', '2', 'ACME CORP', 'COM', '000111222', '2500', '250', 'SH', ''],
    ]),
  },
]);

describe('ingest CLI wiring for 13F', () => {
  it('adds 13f as a source and runs `--source 13f --form13f-zip` offline', () => {
    expect(INGEST_SOURCES).toEqual(['13d', 'form4', '13f', 'all']);
    expect(ingestNeedsNetwork('13f', { form13fZip: 'q.zip' })).toBe(false);
    expect(ingestNeedsNetwork('13f', {})).toBe(true);
    expect(ingestNeedsNetwork('form4', { form345Zip: 'q.zip' })).toBe(false);
    expect(ingestNeedsNetwork('form4', { form13fZip: 'q.zip' })).toBe(true);
    expect(ingestNeedsNetwork('all', { form345Zip: 'a.zip', form13fZip: 'b.zip' })).toBe(true);
    expect(ingestNeedsNetwork('13d', {})).toBe(true);
  });

  it('resolves the 13F data set quarter', () => {
    expect(resolve13fQuarter('2026-q3')).toEqual({ year: 2026, quarter: 3 });
    expect(resolve13fQuarter(undefined, new Date('2026-12-07T00:00:00Z'))).toEqual({ year: 2026, quarter: 4 });
    expect(() => resolve13fQuarter('2026Q3')).toThrow(/--quarter/);
  });
});

describe('ingest13fBulkZip (local form13f.zip)', () => {
  it('parses a local zip without network access and writes a content-addressed, schema-valid bundle', async () => {
    dir = await mkdtemp(join(tmpdir(), 'form13f-bulk-'));
    const zipPath = join(dir, '2026q3_form13f.zip');
    await writeFile(zipPath, ZIP);
    const written = await ingest13fBulkZip(zipPath, dir, { seedCiks: new Set([SEED]) });
    expect(written).toMatchObject({ filingCount: 2, seedFilingCount: 1 });
    expect(written.path).toMatch(/raw\/13f\/form13f-bulk-2026q3_form13f-[0-9a-f]{64}\.json$/);

    const bundle = Form13fBundleInputSchema.parse(JSON.parse(await readFile(written.path, 'utf8')));
    expect(bundle.schemaVersion).toBe('1');
    expect(bundle.filings.map((f) => [f.managerCik, f.isSeedCohort, f.timestampPrecision])).toEqual([
      [SEED, true, 'filing_date'],
      ['0001900099', false, 'filing_date'],
    ]);

    // Re-running writes the identical file (content-addressed, idempotent).
    expect((await ingest13fBulkZip(zipPath, dir, { seedCiks: new Set([SEED]) })).path).toBe(written.path);
    expect(await readdir(join(dir, 'raw', '13f'))).toHaveLength(1);

    // The bundle feeds the gates directly; only the seed manager comes back.
    const evaluation = evaluate13fBundle(bundle);
    expect(evaluation.managerQuarters.map((mq) => [mq.managerCik, mq.sequenceStatus, mq.coverageStatus])).toEqual([
      [SEED, 'verified', 'full_eligible'],
    ]);
  });
});

describe('ingest13fFilings (online through SecFetcher)', () => {
  it('downloads the data set, snapshots submissions and company_tickers, and enriches acceptance times', async () => {
    dir = await mkdtemp(join(tmpdir(), 'form13f-online-'));
    const idxUrl = buildQuarterlyMasterIdxUrl(2026, 4);
    const responses: Record<string, string | Buffer> = {
      [idxUrl]: `CIK|Company Name|Form Type|Date Filed|Filename
-----------------------------------------
1791786|Elliott Investment Management L.P.|13F-HR|2026-11-14|edgar/data/1791786/0001791786-26-000010.txt
1900099|Peer Capital LLC|13F-HR|2026-11-13|edgar/data/1900099/0001900099-26-000001.txt
`,
      [buildForm13fBulkZipUrl(2026, 4)]: ZIP,
      [buildSubmissionsUrl(SEED)]: JSON.stringify({
        filings: { recent: { accessionNumber: ['0001791786-26-000010'], acceptanceDateTime: ['2026-11-14T21:05:44.000Z'] } },
      }),
      [buildCompanyTickersUrl()]: JSON.stringify({ '0': { cik_str: 320193, ticker: 'AAPL', title: 'Apple Inc.' } }),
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

    const result = await ingest13fFilings({
      fetcher,
      dataDir: dir,
      seedConfig: { schemaVersion: '1', updatedAt: '2026-12-06', activists: [{ cik: SEED, name: 'Elliott' }] },
      year: 2026,
      quarter: 4,
      indexUrls: [idxUrl],
    });

    expect(requested).toEqual([idxUrl, buildForm13fBulkZipUrl(2026, 4), buildSubmissionsUrl(SEED), buildCompanyTickersUrl()]);
    expect(result).toMatchObject({ discoveredSeedFilings: 1, filingCount: 2, seedFilingCount: 1, failures: [] });
    expect(result.path).toMatch(/raw\/13f\/form13f-2026q4-[0-9a-f]{64}\.json$/);
    expect(result.submissionsSnapshots[0]).toMatch(/raw\/13f\/submissions\/CIK0001791786-[0-9a-f]{64}\.json$/);
    expect(result.companyTickersSnapshot).toMatch(/raw\/13f\/company_tickers-\d{4}-\d{2}-\d{2}-[0-9a-f]{64}\.json$/);

    const bundle = Form13fBundleInputSchema.parse(JSON.parse(await readFile(result.path, 'utf8')));
    expect(bundle.filings.map((f) => [f.managerCik, f.edgarAcceptanceTime, f.timestampPrecision])).toEqual([
      [SEED, '2026-11-14T21:05:44.000Z', 'acceptance_datetime'],
      ['0001900099', '2026-11-13T23:59:59.000Z', 'filing_date'],
    ]);

    const sampled = await ingest13fFilings({
      fetcher,
      dataDir: dir,
      seedConfig: { schemaVersion: '1', updatedAt: '2026-12-06', activists: [{ cik: SEED, name: 'Elliott' }] },
      year: 2026,
      quarter: 4,
      indexUrls: [idxUrl],
      sample: { reportPeriod: '2026-09-30', maxFilings: 1, maxHoldings: 1, maxUncompressedBytes: 4096 },
    });
    const sampledBundle = Form13fBundleInputSchema.parse(JSON.parse(await readFile(sampled.path, 'utf8')));
    expect(sampledBundle.filings).toEqual([bundle.filings[0]]);
    expect(sampledBundle.securityMappings).toBeUndefined();
    expect(sampledBundle.form4PriceAnchors).toBeUndefined();
  });
});
