import { spawnSync } from 'node:child_process';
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
  resolveIncludeNonSeed,
} from '../../../src/cli/ingest.ts';
import {
  buildCompanyTickersUrl,
  buildQuarterlyMasterIdxUrl,
  buildSubmissionsUrl,
  form13fArchiveWindow,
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

  it('resolves the 13F data set quarter from --quarter or --date', () => {
    expect(resolve13fQuarter('2026-q3')).toEqual({ year: 2026, quarter: 3 });
    expect(resolve13fQuarter(undefined, new Date('2026-12-07T00:00:00Z'))).toEqual({ year: 2026, quarter: 4 });
    expect(resolve13fQuarter(undefined, new Date('2026-12-07T00:00:00Z'), '2026-08-14')).toEqual({ year: 2026, quarter: 3 });
    expect(resolve13fQuarter(undefined, new Date('2026-12-07T00:00:00Z'), '2025-12-15')).toEqual({ year: 2026, quarter: 1 });
    expect(() => resolve13fQuarter('2026Q3')).toThrow(/--quarter/);
  });

  it('maps --13f-mode to includeNonSeed', () => {
    expect(resolveIncludeNonSeed(undefined)).toBeUndefined();
    expect(resolveIncludeNonSeed('seed_only')).toBe(false);
    expect(resolveIncludeNonSeed('full_universe')).toBe(true);
    expect(() => resolveIncludeNonSeed('everything')).toThrow(/--13f-mode must be one of seed_only, full_universe/);
  });

  it.each([
    [['--source', '13f', '--13f-mode', 'bogus'], '--13f-mode must be one of'],
    [['--source', '13d', '--13f-mode', 'seed_only'], '--13f-mode requires --source 13f or all'],
  ])('reports a bad --13f-mode before a missing SEC_USER_AGENT: %j', (args, message) => {
    const result = spawnSync('node_modules/.bin/tsx', ['src/cli/ingest.ts', ...args], {
      encoding: 'utf8',
      timeout: 10_000,
      env: { ...process.env, SEC_USER_AGENT: '' },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
    expect(result.stderr).not.toContain('SEC_USER_AGENT');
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

  it('drops peers with includeNonSeed: false and keeps them with true', async () => {
    dir = await mkdtemp(join(tmpdir(), 'form13f-bulk-mode-'));
    const zipPath = join(dir, '2026q3_form13f.zip');
    await writeFile(zipPath, ZIP);
    const seedCiks = new Set([SEED]);
    const read = async (path: string) => Form13fBundleInputSchema.parse(JSON.parse(await readFile(path, 'utf8'))).filings;

    const byDefault = await ingest13fBulkZip(zipPath, dir, { seedCiks });
    const full = await ingest13fBulkZip(zipPath, dir, { seedCiks, includeNonSeed: true });
    const seedOnly = await ingest13fBulkZip(zipPath, dir, { seedCiks, includeNonSeed: false });
    expect(full).toEqual(byDefault);
    expect(seedOnly).toMatchObject({ filingCount: 1, seedFilingCount: 1 });
    expect(await read(seedOnly.path)).toEqual((await read(full.path)).filter((f) => f.isSeedCohort));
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
      [form13fArchiveWindow(2026, 4).url]: ZIP,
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

    expect(requested).toEqual([idxUrl, form13fArchiveWindow(2026, 4).url, buildSubmissionsUrl(SEED), buildCompanyTickersUrl()]);
    expect(result).toMatchObject({ discoveredSeedFilings: 1, filingCount: 2, seedFilingCount: 1, failures: [] });
    expect(result.path).toMatch(/raw\/13f\/form13f-2026q4-[0-9a-f]{64}\.json$/);
    expect(result.submissionsSnapshots[0]).toMatch(/raw\/13f\/submissions\/CIK0001791786-[0-9a-f]{64}\.json$/);
    expect(result.companyTickersSnapshot).toMatch(/raw\/13f\/company_tickers-\d{4}-\d{2}-\d{2}-[0-9a-f]{64}\.json$/);

    const bundle = Form13fBundleInputSchema.parse(JSON.parse(await readFile(result.path, 'utf8')));
    expect(bundle.filings.map((f) => [f.managerCik, f.edgarAcceptanceTime, f.timestampPrecision])).toEqual([
      [SEED, '2026-11-14T21:05:44.000Z', 'acceptance_datetime'],
      ['0001900099', '2026-11-13T23:59:59.000Z', 'filing_date'],
    ]);

    const online = (includeNonSeed: boolean) =>
      ingest13fFilings({
        fetcher,
        dataDir: dir!,
        seedConfig: { schemaVersion: '1', updatedAt: '2026-12-06', activists: [{ cik: SEED, name: 'Elliott' }] },
        year: 2026,
        quarter: 4,
        indexUrls: [idxUrl],
        includeNonSeed,
      });
    expect((await online(true)).path).toBe(result.path);
    const seedOnly = await online(false);
    expect(seedOnly).toMatchObject({ discoveredSeedFilings: 1, filingCount: 1, seedFilingCount: 1, failures: [] });
    expect(Form13fBundleInputSchema.parse(JSON.parse(await readFile(seedOnly.path, 'utf8'))).filings).toEqual([bundle.filings[0]]);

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

  it('filters rolling-window master indexes to inclusive dates and flags missing in-window seed accessions', async () => {
    dir = await mkdtemp(join(tmpdir(), 'form13f-window-reconcile-'));
    const idxQ3 = buildQuarterlyMasterIdxUrl(2026, 3);
    const idxQ4 = buildQuarterlyMasterIdxUrl(2026, 4);
    const OTHER_SEED = '0001517137';
    const responses: Record<string, string | Buffer> = {
      [idxQ3]: `CIK|Company Name|Form Type|Date Filed|Filename
-----------------------------------------
1517137|Starboard Value LP|13F-HR|2026-08-14|edgar/data/1517137/0001517137-26-000001.txt
1791786|Elliott Investment Management L.P.|13F-HR/A|2026-09-15|edgar/data/1791786/0001791786-26-000099.txt
`,
      [idxQ4]: `CIK|Company Name|Form Type|Date Filed|Filename
-----------------------------------------
1791786|Elliott Investment Management L.P.|13F-HR|2026-11-14|edgar/data/1791786/0001791786-26-000010.txt
1517137|Starboard Value LP|13F-HR|2026-12-05|edgar/data/1517137/0001517137-26-000002.txt
`,
      [form13fArchiveWindow(2026, 4).url]: ZIP,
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
      seedConfig: {
        schemaVersion: '1',
        updatedAt: '2026-12-06',
        activists: [
          { cik: SEED, name: 'Elliott' },
          { cik: OTHER_SEED, name: 'Starboard' },
        ],
      },
      year: 2026,
      quarter: 4,
      indexUrls: [idxQ3, idxQ4],
    });

    // Out-of-window Aug (Q3) and Dec (Q4) rows are excluded, so Starboard submissions are never fetched.
    expect(requested).not.toContain(buildSubmissionsUrl(OTHER_SEED));
    expect(result.discoveredSeedFilings).toBe(2);
    // Missing Sep 15 in-window seed accession is reported in failures.
    expect(result.failures).toEqual([
      expect.objectContaining({
        cik: SEED,
        message: expect.stringContaining('0001791786-26-000099'),
      }),
    ]);
  });

  it('rejects a wrong-window 13F archive before writing any snapshots or bundles', async () => {
    dir = await mkdtemp(join(tmpdir(), 'form13f-wrong-window-'));
    const idxQ2 = buildQuarterlyMasterIdxUrl(2026, 2);
    // ZIP contains Nov 2026 filings, which do not belong to 2026-Q2 (2026-03-01..2026-05-31).
    const responses: Record<string, string | Buffer> = {
      [idxQ2]: 'CIK|Company Name|Form Type|Date Filed|Filename\n-----\n',
      [form13fArchiveWindow(2026, 2).url]: ZIP,
    };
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
        return url in responses ? new Response(responses[url]) : new Response('missing', { status: 404 });
      }) as typeof fetch,
    });

    await expect(
      ingest13fFilings({
        fetcher,
        dataDir: dir,
        seedConfig: { schemaVersion: '1', updatedAt: '2026-12-06', activists: [{ cik: SEED, name: 'Elliott' }] },
        year: 2026,
        quarter: 2,
        indexUrls: [idxQ2],
      }),
    ).rejects.toThrow(/outside 2026-03-01\.\.2026-05-31/);
    await expect(readdir(join(dir, 'raw'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
