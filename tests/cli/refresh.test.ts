import { execFile } from 'node:child_process';
import { cp, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { REFRESH_STATUS_FILE, runRefresh } from '../../src/cli/refresh.ts';
import { buildSampleDemoRelease } from '../../src/cli/export-demo.ts';
import { ingestForm4Filings } from '../../src/cli/ingest.ts';
import { SecFetcher, SecHttpError } from '../../src/sec/fetcher.ts';
import { IncompleteSecResponseError } from '../../src/cli/refresh-index.ts';
import { reconcileForm4Amendments } from '../../src/ingest/form4/reconciler.ts';
import { cleanAttempt, linkFiles, markPublicationIntent, promoteAttempt } from '../../src/cli/refresh-files.ts';
import { scheduleInterval } from '../../src/cli/refresh-schedule.ts';
import { archiveCutoff, selectRefreshInputs, verifyRetainedManifest } from '../../src/cli/refresh-inputs.ts';
import { archiveWindow, contiguousThroughQuarter, pruneCheckpointArchives, readCheckpoint, REFRESH_CHECKPOINT_FILE } from '../../src/cli/refresh-state.ts';
import { buildRelease, isCompanyTickersInput, isForm13fInput, MANIFEST_FILE, mergeForm13fBundles, readCurrentPointer, readReleaseManifest, releasesDirFor } from '../../src/db/builder.ts';
import { sha256String } from '../../src/shared/hash.ts';
import { R2ObjectStore } from '../../src/storage/r2-sync.ts';
import { ReleaseManifestSchema, type Form4FilingInput } from '../../src/shared/contracts.ts';
import { acquireBuildLock } from '../../src/db/lock.ts';
import { openDatabase } from '../../src/db/pg-client.ts';
import { rollbackSnapshot } from '../../src/db/refresh-operations.ts';
import { SnapshotManager } from '../../src/db/snapshot-manager.ts';
import {
  buildCompanyTickersUrl, buildFilingDocumentUrl, buildFilingIndexUrl, buildForm13fBulkZipUrl,
  buildQuarterlyMasterIdxUrl, buildSubmissionsUrl,
} from '../../src/sec/edgar-index.ts';
import { buildZip, CEO, CFO, makeFiling } from '../ingest/form4/helpers.ts';

/** `databaseUrl` runs use one in-memory PGlite behind the `pg` API, so remote mode stays offline. */
const remote = vi.hoisted(() => ({ db: null as null | import('@electric-sql/pglite').PGlite }));
vi.mock('pg', () => {
  const query = async (sql: string, params?: unknown[]) => {
    if (params?.length) return remote.db!.query(sql, params);
    return (await remote.db!.exec(sql)).at(-1) ?? { rows: [] };
  };
  class Client {
    on() { return this; }
    async connect() {}
    async end() {}
    query = query;
  }
  class Pool {
    on() { return this; }
    async connect() { return { query, release() {} }; }
    async end() {}
  }
  return { Client, Pool };
});
const REMOTE_URL = 'postgres://user:secret@pooler.example.test:5432/postgres';

const INDEX_Q2 = buildQuarterlyMasterIdxUrl(2026, 2);
const INDEX_Q3 = buildQuarterlyMasterIdxUrl(2026, 3);
const INDEX_Q4 = buildQuarterlyMasterIdxUrl(2026, 4);
const ARCHIVE = buildForm13fBulkZipUrl(2026, 3);
const INTERRUPTED_ID = 'refresh-00000000-0000-0000-0000-000000000000';
const SEED = '0001517137';
const ACCESSION_13D = '0001517137-26-000001';
const ACCESSION_13F = '0001517137-26-000002';
const ACCESSION_13F_Q2 = '0001517137-26-000009';
const INDEX_13D = buildFilingIndexUrl(SEED, ACCESSION_13D);
const XML_13D = buildFilingDocumentUrl(SEED, ACCESSION_13D, 'primary_doc.xml');
const FORM4_A = '0001900001-26-000001';
const FORM4_B = '0001900001-26-000002';
const form4Path = (accession: string) => `edgar/data/1900001/${accession}.txt`;
const form4Url = (accession: string) => `https://www.sec.gov/Archives/${form4Path(accession)}`;
const form4Row = (accession: string) => `1900001|Example Corp|4|2026-11-13|${form4Path(accession)}`;
const index = (...rows: string[]) => ['CIK|Company Name|Form Type|Date Filed|Filename', '-----', ...rows].join('\n') + '\n';
const initial13fQ2Row = `1517137|Seed|10-K|2026-06-10|edgar/data/1517137/0001517137-26-000099.txt`;
const initial13fRow = `1517137|Seed|13F-HR|2026-08-14|edgar/data/1517137/${ACCESSION_13F}.txt`;
const initial13dRow = `1517137|Seed|SCHEDULE 13D|2026-11-13|edgar/data/1517137/${ACCESSION_13D}.txt`;
const schedule13dXml = `<edgarSubmission>
  <headerData><submissionType>SCHEDULE 13D</submissionType></headerData>
  <formData><coverPageHeader><issuerInfo><issuerCIK>320193</issuerCIK><issuerName>Example Corp</issuerName></issuerInfo></coverPageHeader>
  <reportingPersons><reportingPersonInfo><reportingPersonCIK>${SEED}</reportingPersonCIK><reportingPersonName>Starboard Value LP</reportingPersonName></reportingPersonInfo></reportingPersons>
  <items1To7><item4><transactionPurpose>The reporting person intends to discuss strategic alternatives with the board.</transactionPurpose></item4></items1To7></formData>
</edgarSubmission>`;
const form4Xml = `<SEC-HEADER><ACCEPTANCE-DATETIME>20261113161500</SEC-HEADER>
<XML><ownershipDocument><documentType>4</documentType><aff10b5One>0</aff10b5One>
<issuer><issuerCik>0001900001</issuerCik><issuerName>Example Corp</issuerName><issuerTradingSymbol>EXM</issuerTradingSymbol></issuer>
<reportingOwner><reportingOwnerId><rptOwnerCik>0001910001</rptOwnerCik><rptOwnerName>TEST OFFICER</rptOwnerName></reportingOwnerId>
<reportingOwnerRelationship><isOfficer>1</isOfficer><officerTitle>CEO</officerTitle></reportingOwnerRelationship></reportingOwner>
</ownershipDocument></XML>`;

function archive(managerName = 'Seed Capital', filingDate = '14-AUG-2026', periodOfReport = '30-JUN-2026') {
  const table = (header: string, cells: string) => Buffer.from(`${header.replaceAll('|', '\t')}\n${cells.replaceAll('|', '\t')}\n`);
  return buildZip([
    { name: 'SUBMISSION.tsv', method: 8, data: table('ACCESSION_NUMBER|FILING_DATE|SUBMISSIONTYPE|CIK|PERIODOFREPORT', `${ACCESSION_13F}|${filingDate}|13F-HR|${SEED}|${periodOfReport}`) },
    { name: 'COVERPAGE.tsv', method: 8, data: table('ACCESSION_NUMBER|FILINGMANAGER_NAME|REPORTTYPE', `${ACCESSION_13F}|${managerName}|13F HOLDINGS REPORT`) },
    { name: 'SUMMARYPAGE.tsv', method: 0, data: table('ACCESSION_NUMBER|TABLEENTRYTOTAL|TABLEVALUETOTAL', `${ACCESSION_13F}|1|1000`) },
    { name: 'INFOTABLE.tsv', method: 8, data: table('ACCESSION_NUMBER|INFOTABLE_SK|NAMEOFISSUER|TITLEOFCLASS|CUSIP|VALUE|SSHPRNAMT|SSHPRNAMTTYPE', `${ACCESSION_13F}|1|Example Corp|COM|000111222|1000|100|SH`) },
  ]);
}

const cleanup: string[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'activist-refresh-'));
  cleanup.push(dir);
  const releases = releasesDirFor(dir);
  const statusPath = join(releases, REFRESH_STATUS_FILE);
  const args = ['--data-dir', dir, '--from-date', '2026-11-10', '--from-quarter', '2026-Q3'];
  let today = '2026-11-16';
  let elapsed = 0;
  const statuses = new Map<string, number>();
  const headers = new Map<string, Record<string, string>>();
  const requested: Array<{ url: string; at: number }> = [];
  let inFlight = 0;
  let peak = 0;
  const routes = new Map<string, string | Buffer>([
    [INDEX_Q4, index(initial13dRow, form4Row(FORM4_A), form4Row(FORM4_A))],
    [INDEX_Q2, index(initial13fQ2Row)],
    [INDEX_Q3, index(initial13fRow)],
    [INDEX_13D, 'Accepted</div><div class="info">2026-11-13 16:30:00'],
    [XML_13D, schedule13dXml],
    [form4Url(FORM4_A), form4Xml],
    [form4Url(FORM4_B), form4Xml],
    [ARCHIVE, archive()],
    [buildSubmissionsUrl(SEED), JSON.stringify({ filings: { recent: { accessionNumber: [], acceptanceDateTime: [] } } })],
    [buildCompanyTickersUrl(), JSON.stringify({ '0': { cik_str: 1900001, ticker: 'EXM', title: 'Example Corp' } })],
  ]);
  const env = { SEC_USER_AGENT: 'offline-fixture' };
  const fakeFetch: typeof fetch = async (input, init) => {
    expect(new Headers(init?.headers).get('User-Agent')).toBe(env.SEC_USER_AGENT);
    const url = String(input);
    requested.push({ url, at: elapsed });
    peak = Math.max(peak, ++inFlight);
    await Promise.resolve();
    inFlight--;
    const status = statuses.get(url);
    if (status) return new Response('test error body should never be logged', { status });
    const contents = routes.get(url);
    if (contents === undefined) throw new Error(`Unexpected offline route ${url}`);
    return new Response(typeof contents === 'string' ? contents : Uint8Array.from(contents), { headers: headers.get(url) });
  };
  const runtime = {
    env,
    now: () => new Date(`${today}T12:00:00.000Z`),
    sec: { now: () => elapsed, sleep: async (ms: number) => { elapsed += ms; }, fetchImpl: fakeFetch, maxRetries: 0 },
  };
  return {
    args, dir, releases, statusPath, routes, statuses, headers, runtime, requested,
    peak: () => peak,
    setToday: (day: string) => { today = day; },
    checkpoint: async (release: string) => readCheckpoint(join(releases, release)),
    run: (...flags: string[]) => runRefresh([...args, ...flags], runtime),
  };
}

async function sql<T extends Record<string, unknown>>(releasesDir: string, text: string): Promise<T[]> {
  const db = await openDatabase({ releasesDir });
  try {
    return await db.withConnection((conn) => conn.query<T>(text));
  } finally {
    await db.close();
  }
}

const poisonRows = (releasesDir: string) => sql<{ accession: string; failure_count: number; skipped_at: string | null }>(
  releasesDir, 'SELECT accession, failure_count, skipped_at FROM activist_radar.refresh_poison_filings ORDER BY accession',
);

async function manifestOf(releasesDir: string, releaseId: string) {
  return (await readReleaseManifest(releasesDir, releaseId))!;
}

async function stageInput(dataDir: string, path: string, contents: string): Promise<string> {
  const releases = releasesDirFor(dataDir);
  const stageDir = join(releases, '.refresh', 'attempt');
  await mkdir(dirname(join(stageDir, path)), { recursive: true });
  await writeFile(join(stageDir, path), contents);
  const lock = await acquireBuildLock(releases);
  try {
    await promoteAttempt(stageDir, dataDir, INTERRUPTED_ID, [path]);
  } finally {
    await lock.release();
  }
  return stageDir;
}

describe('incremental refresh', () => {
  it('publishes a checkpoint and single status, replays late arrivals and skips repeated work', async () => {
    const f = await fixture();
    const first = await f.run();
    expect(first).toEqual({ status: 'success', stage: 'complete', completedAt: '2026-11-16T12:00:00.000Z', releaseId: expect.any(String), error: null });
    expect(JSON.parse(await readFile(f.statusPath, 'utf8'))).toEqual(first);
    expect(await f.checkpoint(first.releaseId!)).toMatchObject({ throughDate: '2026-11-15', throughQuarter: '2026-Q3' });
    const manifest = JSON.parse(await readFile(join(f.releases, first.releaseId!, MANIFEST_FILE), 'utf8'));
    expect(manifest.inputs.map(({ path }: { path: string }) => path)).toEqual(expect.arrayContaining([
      expect.stringMatching(/^raw\/13d\/campaign-/), expect.stringMatching(/^raw\/form4\/form4-daily-/),
      expect.stringMatching(/^raw\/13f\/form13f-refresh-/),
    ]));
    expect(f.requested.filter(({ url }) => url === form4Url(FORM4_A))).toHaveLength(1);
    expect(f.requested.filter(({ url }) => url === ARCHIVE)).toHaveLength(1);
    expect(f.peak()).toBe(1);
    for (let i = 1; i < f.requested.length; i++) expect(f.requested[i]!.at - f.requested[i - 1]!.at).toBeGreaterThanOrEqual(125);

    f.requested.length = 0;
    expect(await f.run()).toEqual(first);
    expect(f.requested.map(({ url }) => url)).toEqual([INDEX_Q4]);

    f.routes.set(INDEX_Q4, index(initial13dRow, form4Row(FORM4_A), form4Row(FORM4_B)));
    f.setToday('2026-11-17');
    f.requested.length = 0;
    const late = await f.run('--limit', '1');
    expect(late.status).toBe('success');
    expect(late.releaseId).not.toBe(first.releaseId);
    expect(f.requested.map(({ url }) => url)).toEqual([INDEX_Q4, form4Url(FORM4_B)]);
    expect(await f.checkpoint(late.releaseId!)).toMatchObject({
      throughDate: '2026-11-16', seen: { '2026-11-13': { '13d': [ACCESSION_13D], form4: [FORM4_A, FORM4_B] } },
    });
  });

  it('rejects a filing cap before downloading anything and leaves a failed filing window available for retry', async () => {
    const f = await fixture();
    f.routes.set(INDEX_Q4, index(initial13dRow, form4Row(FORM4_A), form4Row(FORM4_B)));
    expect(await f.run('--limit', '1')).toMatchObject({ status: 'failed', stage: 'form4', releaseId: null, error: expect.stringContaining('--limit') });
    expect(f.requested.map(({ url }) => url)).toEqual([INDEX_Q4]);
    f.statuses.set(form4Url(FORM4_B), 500);
    const failed = await f.run('--limit', '2');
    expect(failed).toMatchObject({ status: 'failed', stage: 'form4', releaseId: null });
    expect(JSON.parse(await readFile(f.statusPath, 'utf8'))).toEqual(failed);
    await expect(readdir(join(f.dir, 'raw'))).rejects.toMatchObject({ code: 'ENOENT' });
    f.statuses.clear();
    expect((await f.run('--limit', '2')).status).toBe('success');
  });

  it('publishes 13D and Form 4 with a warning when 13F enrichment fails, and keeps the last good release when snapshot publication fails', async () => {
    const f = await fixture();
    const first = await f.run();
    expect(first.status).toBe('success');
    const checkpoint = await f.checkpoint(first.releaseId!);
    f.setToday('2026-11-23');
    f.routes.set(ARCHIVE, archive('Updated Seed Capital'));
    f.statuses.set(buildSubmissionsUrl(SEED), 403);
    f.routes.set(INDEX_Q4, index(initial13dRow, form4Row(FORM4_A), form4Row(FORM4_B)));
    const degraded = await f.run();
    expect(degraded).toMatchObject({
      status: 'success',
      stage: 'complete',
      error: null,
      warnings: [expect.stringContaining('Form 13F archive 2026-Q3 skipped:')],
    });
    expect(degraded.releaseId).not.toBe(first.releaseId);
    // The failed 13F archive leaves the prior archive checkpoint untouched while publishing Form 4.
    expect(await f.checkpoint(degraded.releaseId!)).toMatchObject({
      throughDate: '2026-11-22',
      archives: checkpoint?.archives,
    });
    expect((await readdir(join(f.dir, 'raw', '13f'))).filter((file) => file.startsWith('form13f-refresh-'))).toHaveLength(1);
    f.statuses.clear();
    const buildLock = await acquireBuildLock(f.releases);
    try {
      expect(await f.run()).toMatchObject({ status: 'failed', stage: 'build', releaseId: degraded.releaseId });
    } finally {
      await buildLock.release();
    }
    expect(await readCurrentPointer(f.releases)).toMatchObject({ releaseId: degraded.releaseId });
    expect((await readdir(join(f.dir, 'raw', '13f'))).filter((file) => file.startsWith('form13f-refresh-'))).toHaveLength(1);
    const retried = await f.run();
    expect(retried.status).toBe('success');
    expect(retried.warnings).toBeUndefined();
    expect(await f.checkpoint(retried.releaseId!)).toMatchObject({ archives: { '2026-Q3': { checkedOn: '2026-11-23' } } });
    const manifest = ReleaseManifestSchema.parse(JSON.parse(await readFile(join(f.releases, retried.releaseId!, MANIFEST_FILE), 'utf8')));
    const raw = await Promise.all(manifest.inputs.filter(isForm13fInput).map(async ({ path }) => [path, await readFile(join(f.dir, path))] as const));
    expect(raw).toHaveLength(1);
    expect((await readdir(join(f.dir, 'raw', '13f'))).filter((file) => file.startsWith('form13f-refresh-'))).toHaveLength(2);
    expect(mergeForm13fBundles(manifest.inputs, new Map(raw)).filings).toMatchObject([{
      accessionNumber: ACCESSION_13F, managerName: 'Updated Seed Capital',
    }]);

    f.setToday('2026-11-30');
    f.requested.length = 0;
    const unchanged = await f.run();
    expect(unchanged.status).toBe('success');
    expect(f.requested.map(({ url }) => url)).toEqual([INDEX_Q4, INDEX_Q2, INDEX_Q3, ARCHIVE]);
  }, 15_000);

  it('reconciles rolling 13F windows across both spanned calendar-quarter master indexes and decouples 13F 404 outages', async () => {
    const f = await fixture();
    // Out-of-window May (Q2) and Sep (Q3) filings must not be required in 01jun2026-31aug2026_form13f.zip;
    // in-window June (Q2) and August (Q3) filings must both be reconciled.
    const mayRow = '1517137|Seed|13F-HR|2026-05-15|edgar/data/1517137/0001517137-26-000008.txt';
    const junRow = `1517137|Seed|13F-HR/A|2026-06-15|edgar/data/1517137/${ACCESSION_13F_Q2}.txt`;
    const sepRow = '1517137|Seed|13F-HR|2026-09-10|edgar/data/1517137/0001517137-26-000010.txt';
    f.routes.set(INDEX_Q2, index(mayRow, junRow));
    f.routes.set(INDEX_Q3, index(initial13fRow, sepRow));

    // When the 13F archive returns 404, 13D and Form 4 still publish with a visible warning.
    f.statuses.set(ARCHIVE, 404);
    const without13f = await f.run();
    expect(without13f).toMatchObject({
      status: 'success',
      stage: 'complete',
      error: null,
      warnings: ['Form 13F archive 2026-Q3 skipped: SEC returned HTTP 404.'],
    });
    expect(without13f.releaseId).toBeTruthy();
    expect(await f.checkpoint(without13f.releaseId!)).toMatchObject({
      throughDate: '2026-11-15',
      throughQuarter: null,
      archives: {},
    });

    // Once the ZIP appears without the June seed accession from QTR2/master.idx, reconciliation rejects it with a warning.
    f.statuses.clear();
    const missingJun = await f.run();
    expect(missingJun).toMatchObject({
      status: 'success',
      stage: 'complete',
      releaseId: without13f.releaseId,
      warnings: [expect.stringContaining('missing seed accessions')],
    });
    expect(await f.checkpoint(without13f.releaseId!)).toMatchObject({ throughQuarter: null, archives: {} });

    // Once the ZIP contains both June (Q2) and August (Q3) seed accessions, reconciliation succeeds even without May/Sep.
    const table = (header: string, ...rows: string[]) => Buffer.from(`${header.replaceAll('|', '\t')}\n${rows.map((r) => r.replaceAll('|', '\t')).join('\n')}\n`);
    f.routes.set(ARCHIVE, buildZip([
      {
        name: 'SUBMISSION.tsv',
        method: 8,
        data: table(
          'ACCESSION_NUMBER|FILING_DATE|SUBMISSIONTYPE|CIK|PERIODOFREPORT',
          `${ACCESSION_13F_Q2}|15-JUN-2026|13F-HR/A|${SEED}|31-MAR-2026`,
          `${ACCESSION_13F}|14-AUG-2026|13F-HR|${SEED}|30-JUN-2026`,
        ),
      },
      {
        name: 'COVERPAGE.tsv',
        method: 8,
        data: table(
          'ACCESSION_NUMBER|FILINGMANAGER_NAME|REPORTTYPE',
          `${ACCESSION_13F_Q2}|Seed Capital|13F HOLDINGS REPORT`,
          `${ACCESSION_13F}|Seed Capital|13F HOLDINGS REPORT`,
        ),
      },
      {
        name: 'SUMMARYPAGE.tsv',
        method: 0,
        data: table(
          'ACCESSION_NUMBER|TABLEENTRYTOTAL|TABLEVALUETOTAL',
          `${ACCESSION_13F_Q2}|1|1000`,
          `${ACCESSION_13F}|1|1000`,
        ),
      },
      {
        name: 'INFOTABLE.tsv',
        method: 8,
        data: table(
          'ACCESSION_NUMBER|INFOTABLE_SK|NAMEOFISSUER|TITLEOFCLASS|CUSIP|VALUE|SSHPRNAMT|SSHPRNAMTTYPE',
          `${ACCESSION_13F_Q2}|1|Example Corp|COM|000111222|1000|100|SH`,
          `${ACCESSION_13F}|1|Example Corp|COM|000111222|1000|100|SH`,
        ),
      },
    ]));
    const recovered = await f.run();
    expect(recovered.status).toBe('success');
    expect(recovered.warnings).toBeUndefined();
    expect(recovered.releaseId).not.toBe(without13f.releaseId);
    expect(await f.checkpoint(recovered.releaseId!)).toMatchObject({
      throughQuarter: '2026-Q3',
      archives: { '2026-Q3': { checkedOn: '2026-11-16' } },
    });
  }, 15_000);

  it('uses the rolled-back manifest and archive digest without bringing back an inactive quarter edition', async () => {
    const f = await fixture();
    const first = await f.run();
    expect(first.status).toBe('success');
    const manifestPath = join(f.releases, first.releaseId!, MANIFEST_FILE);
    const firstManifest = ReleaseManifestSchema.parse(JSON.parse(await readFile(manifestPath, 'utf8')));
    const firstCheckpoint = await f.checkpoint(first.releaseId!);
    f.setToday('2026-11-23');
    f.routes.set(ARCHIVE, archive('Corrected Seed Capital'));
    const corrected = await f.run();
    expect(corrected.status).toBe('success');
    const correctedCheckpoint = await f.checkpoint(corrected.releaseId!);
    expect(correctedCheckpoint?.archives['2026-Q3']?.sha256).not.toEqual(firstCheckpoint?.archives['2026-Q3']?.sha256);

    expect(await rollbackSnapshot({
      dataDir: f.dir,
      expectedCurrent: corrected.releaseId!,
      targetReleaseId: first.releaseId!,
    })).toMatchObject({ status: 'rolled_back', releaseId: first.releaseId });
    f.routes.set(ARCHIVE, archive());
    const refreshed = await f.run();
    expect(refreshed.status).toBe('success');
    const refreshedManifestPath = join(f.releases, refreshed.releaseId!, MANIFEST_FILE);
    const refreshedManifest = ReleaseManifestSchema.parse(JSON.parse(await readFile(refreshedManifestPath, 'utf8')));
    const refreshedCheckpoint = await f.checkpoint(refreshed.releaseId!);
    expect(refreshedCheckpoint?.archives['2026-Q3']).toMatchObject({
      sha256: firstCheckpoint?.archives['2026-Q3']?.sha256,
      bundlePath: firstCheckpoint?.archives['2026-Q3']?.bundlePath,
    });
    const raw = await Promise.all(refreshedManifest.inputs.filter(isForm13fInput)
      .map(async ({ path }) => [path, await readFile(join(f.dir, path))] as const));
    expect(raw).toHaveLength(1);
    expect(mergeForm13fBundles(refreshedManifest.inputs, new Map(raw)).filings).toMatchObject([{ managerName: 'Seed Capital' }]);
    const reader = new SnapshotManager({ releasesDir: f.releases });
    try {
      await reader.start();
      const published = await reader.getManagerHoldings(SEED, { quarter: '2026Q2' });
      expect(published?.data.manager.managerName).toBe('Seed Capital');
    } finally {
      await reader.close();
    }
    await expect(readFile(join(f.dir, correctedCheckpoint!.archives['2026-Q3']!.bundlePath))).resolves.toBeInstanceOf(Buffer);
    const datedTickerSupport = isCompanyTickersInput({ kind: 'raw', path: 'raw/13f/company_tickers-2026-11-16.json' });
    const tickers = firstManifest.inputs.filter(isCompanyTickersInput);
    expect(tickers).toHaveLength(1);
    if (datedTickerSupport) expect(tickers[0]!.path).toMatch(/company_tickers-\d{4}-\d{2}-\d{2}-[a-f0-9]{64}\.json$/);
    expect(refreshedManifest.inputs.filter(isCompanyTickersInput)).toEqual(tickers);
    const replay = await buildRelease({ dataDir: f.dir, fromManifestPath: refreshedManifestPath, releaseId: 'replay-refresh-fixture' });
    expect(replay.inputs.filter(isCompanyTickersInput)).toEqual(tickers);
    expect(replay.inputs.filter(isForm13fInput)).toEqual(refreshedManifest.inputs.filter(isForm13fInput));
  });

  it('preserves a committed journal across rollback and publishes a new edition of the same PDF', async () => {
    const f = await fixture();
    const first = await f.run();
    expect(first.status).toBe('success');
    const accession = '0001517137-26-000005';
    const pdfUrl = buildFilingDocumentUrl(SEED, accession, 'letter.pdf');
    const filing = `1517137|Seed|SCHEDULE 13D|2026-11-16|edgar/data/1517137/${accession}.txt`;
    f.routes.set(INDEX_Q4, index(initial13dRow, form4Row(FORM4_A), filing));
    f.routes.set(buildFilingIndexUrl(SEED, accession), `
      Accepted</div><div class="info">2026-11-16 16:30:00</div>
      <table class="tableFile" summary="Document Format Files">
      <tr><td>2</td><td>Letter</td><td><a href="${new URL(pdfUrl).pathname}">letter.pdf</a></td><td>EX-99.1</td><td>100</td></tr>
      </table>`);
    f.routes.set(buildFilingDocumentUrl(SEED, accession, 'primary_doc.xml'), schedule13dXml.replace('320193', '320194'));
    f.routes.set(pdfUrl, Buffer.from('%PDF-1.4 fixture parsed by the injected local adapter'));
    const parse = vi.fn(async () => ({ totalPages: 1, pages: [{ pageNum: 1, text: 'The board received a letter.' }] }));
    const runtime = { ...f.runtime, liteParse: { parse } };
    f.setToday('2026-11-17');
    vi.setSystemTime(new Date('2026-11-17T12:00:00Z'));
    try {
      const published = await runRefresh(f.args, runtime);
      expect(published.status).toBe('success');
      const manifestText = await readFile(join(f.releases, published.releaseId!, MANIFEST_FILE), 'utf8');
      const publishedManifest = ReleaseManifestSchema.parse(JSON.parse(manifestText));
      const original = publishedManifest.inputs.find(({ kind }) => kind === 'parsed_exhibit')!;
      const saved = join(f.dir, 'displaced-manifest.json');
      await writeFile(saved, manifestText);
      const originalBytes = await readFile(join(f.dir, original.path), 'utf8');
      expect(JSON.parse(originalBytes).createdAt).toBe('2026-11-17T12:00:00.000Z');

      // Restore the stage links and journal left by a crash immediately after publication.
      const initial = ReleaseManifestSchema.parse(JSON.parse(await readFile(join(f.releases, first.releaseId!, MANIFEST_FILE), 'utf8')));
      const initialPaths = new Set(initial.inputs.map(({ path }) => path));
      const paths = publishedManifest.inputs.map(({ path }) => path).filter((path) => !initialPaths.has(path));
      const stageDir = join(f.releases, '.refresh', 'attempt');
      await linkFiles(f.dir, stageDir, paths);
      await writeFile(join(stageDir, '.promotion.json'), JSON.stringify({ releaseId: published.releaseId, paths }));
      expect(await rollbackSnapshot({ dataDir: f.dir, expectedCurrent: published.releaseId!, targetReleaseId: first.releaseId! }))
        .toMatchObject({ status: 'rolled_back', releaseId: first.releaseId });
      expect(await readCurrentPointer(f.releases)).toMatchObject({ releaseId: first.releaseId, previousReleaseId: null });

      f.setToday('2026-11-18');
      vi.setSystemTime(new Date('2026-11-18T12:00:00Z'));
      const refreshed = await runRefresh(f.args, runtime);
      expect(refreshed.status).toBe('success');
      expect(parse).toHaveBeenCalledTimes(2);
      const refreshedManifest = ReleaseManifestSchema.parse(JSON.parse(await readFile(join(f.releases, refreshed.releaseId!, MANIFEST_FILE), 'utf8')));
      const replacement = refreshedManifest.inputs.filter(({ kind }) => kind === 'parsed_exhibit');
      expect(replacement).toHaveLength(1);
      expect(replacement[0]!.path).not.toBe(original.path);
      expect(JSON.parse(await readFile(join(f.dir, replacement[0]!.path), 'utf8')).createdAt).toBe('2026-11-18T12:00:00.000Z');
      expect(await readFile(join(f.dir, original.path), 'utf8')).toBe(originalBytes);
      await expect(readdir(stageDir)).rejects.toMatchObject({ code: 'ENOENT' });
      const replay = await buildRelease({ dataDir: f.dir, fromManifestPath: saved, releaseId: 'replay-displaced-pdf' });
      expect(replay.inputs).toEqual(publishedManifest.inputs);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['current', 'previous', 'pruned'] as const)('keeps legacy replay inputs when the adopting release is %s', async (adopter) => {
    const f = await fixture();
    const first = await f.run();
    expect(first.status).toBe('success');
    const firstText = await readFile(join(f.releases, first.releaseId!, MANIFEST_FILE), 'utf8');
    const firstManifest = ReleaseManifestSchema.parse(JSON.parse(firstText));
    const savedFirst = join(f.dir, 'saved-a.json');
    await writeFile(savedFirst, firstText);

    f.setToday('2026-11-17');
    f.routes.set(INDEX_Q4, index(initial13dRow, form4Row(FORM4_A), form4Row(FORM4_B)));
    const second = await f.run();
    expect(second.status).toBe('success');
    const secondManifestPath = join(f.releases, second.releaseId!, MANIFEST_FILE);
    const secondText = await readFile(secondManifestPath, 'utf8');
    const secondManifest = ReleaseManifestSchema.parse(JSON.parse(secondText));
    const savedSecond = join(f.dir, 'saved-b.json');
    await writeFile(savedSecond, secondText);
    const firstPaths = new Set(firstManifest.inputs.map((input) => input.path));
    const newInputs = secondManifest.inputs.filter((input) => !firstPaths.has(input.path));
    expect(newInputs).toEqual([expect.objectContaining({ path: expect.stringMatching(/^raw\/form4\//) })]);
    const stageDir = join(f.releases, '.refresh', 'attempt');
    const paths = newInputs.map(({ path }) => path);
    await linkFiles(f.dir, stageDir, paths);
    await writeFile(join(stageDir, '.promotion.json'), JSON.stringify({ releaseId: second.releaseId, paths }));
    const inputPath = join(f.dir, newInputs[0]!.path);
    const bytes = await readFile(inputPath, 'utf8');

    expect(await rollbackSnapshot({ dataDir: f.dir, expectedCurrent: second.releaseId!, targetReleaseId: first.releaseId! }))
      .toMatchObject({ status: 'rolled_back', releaseId: first.releaseId });
    const adopted = await buildRelease({ dataDir: f.dir, fromManifestPath: savedSecond, releaseId: 'replayed-b' });
    await expect(readFile(secondManifestPath)).rejects.toMatchObject({ code: 'ENOENT' });
    if (adopter !== 'current') await buildRelease({ dataDir: f.dir, fromManifestPath: savedFirst, releaseId: 'replayed-a-once' });
    if (adopter === 'pruned') {
      await buildRelease({ dataDir: f.dir, fromManifestPath: savedFirst, releaseId: 'replayed-a-twice' });
      await expect(readFile(join(f.releases, adopted.releaseId, MANIFEST_FILE))).rejects.toMatchObject({ code: 'ENOENT' });
    }
    const before = await readCurrentPointer(f.releases);
    if (adopter === 'current') expect(before?.releaseId).toBe(adopted.releaseId);
    if (adopter === 'previous') expect(before?.previousReleaseId).toBe(adopted.releaseId);

    f.statuses.set(INDEX_Q4, 503);
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await f.run()).toMatchObject({ status: 'failed', stage: '13d', releaseId: before?.releaseId, error: 'SEC returned HTTP 503.' });
      expect(await readFile(inputPath, 'utf8')).toBe(bytes);
      expect(await readCurrentPointer(f.releases)).toEqual(before);
    }
    await expect(readdir(stageDir)).rejects.toMatchObject({ code: 'ENOENT' });
    const replay = await buildRelease({ dataDir: f.dir, fromManifestPath: savedSecond, releaseId: 'replayed-b-after-recovery' });
    expect(replay.inputs).toEqual(secondManifest.inputs);
  });

  it.each(['partial', 'missing'] as const)('converges after an interrupted legacy promotion with a %s manifest', async (manifestState) => {
    const f = await fixture();
    const first = await f.run();
    expect(first.status).toBe('success');
    const path = 'raw/form4/interrupted-legacy.json';
    const stageDir = await stageInput(f.dir, path, '[]');
    await writeFile(join(stageDir, '.promotion.json'), JSON.stringify({ releaseId: INTERRUPTED_ID, paths: [path] }));
    if (manifestState === 'partial') {
      const releaseDir = join(f.releases, INTERRUPTED_ID);
      await mkdir(releaseDir);
      await writeFile(join(releaseDir, MANIFEST_FILE), '{"releaseId":');
    }
    f.setToday('2026-11-17');
    const recovered = await f.run();
    expect(recovered).toMatchObject({ status: 'success', stage: 'complete' });
    expect(recovered.releaseId).not.toBe(first.releaseId);
    expect(await f.run()).toEqual(recovered);
    await expect(readdir(stageDir)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(join(f.dir, path), 'utf8')).toBe('[]');
    const manifest = ReleaseManifestSchema.parse(JSON.parse(await readFile(join(f.releases, recovered.releaseId!, MANIFEST_FILE), 'utf8')));
    expect(manifest.inputs.map((input) => input.path)).not.toContain(path);
  });

  it('retains inputs when the versioned journal records publication intent without a release directory', async () => {
    const f = await fixture();
    const path = 'raw/form4/pre-pointer-intent.json';
    const stageDir = await stageInput(f.dir, path, '[]');
    const lock = await acquireBuildLock(f.releases);
    try {
      await markPublicationIntent(stageDir, INTERRUPTED_ID);
    } finally {
      await lock.release();
    }
    await expect(readFile(join(f.releases, INTERRUPTED_ID, MANIFEST_FILE))).rejects.toMatchObject({ code: 'ENOENT' });
    await cleanAttempt(stageDir, f.dir);
    expect(await readFile(join(f.dir, path), 'utf8')).toBe('[]');
    await expect(readdir(stageDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('retains promoted links adopted by a manual build after the pointer returns to its original value', async () => {
    const f = await fixture();
    const first = await f.run();
    expect(first.status).toBe('success');
    const before = await readCurrentPointer(f.releases);
    const path = 'raw/form4/adopted-by-manual-build.json';
    const stageDir = await stageInput(f.dir, path, '[]');
    const adopted = await buildRelease({ dataDir: f.dir, releaseId: 'adopted' });
    expect(adopted.inputs.map((input) => input.path)).toContain(path);
    const saved = join(f.dir, 'saved-adopted.json');
    await writeFile(saved, JSON.stringify(adopted));
    expect(await rollbackSnapshot({ dataDir: f.dir, expectedCurrent: adopted.releaseId, targetReleaseId: first.releaseId! }))
      .toMatchObject({ status: 'rolled_back' });
    expect(await readCurrentPointer(f.releases)).toEqual(before);
    f.statuses.set(INDEX_Q4, 503);
    expect(await f.run()).toMatchObject({ status: 'failed', stage: '13d', releaseId: first.releaseId });
    expect(await readFile(join(f.dir, path), 'utf8')).toBe('[]');
    await expect(readdir(stageDir)).rejects.toMatchObject({ code: 'ENOENT' });
    const replay = await buildRelease({ dataDir: f.dir, releaseId: 'replayed-adopted', fromManifestPath: saved });
    expect(replay.inputs).toEqual(adopted.inputs);
  });

  it.each(['current', 'previous'] as const)('protects a restored input referenced by the %s release', async (slot) => {
    const f = await fixture();
    const path = 'raw/form4/restored.json';
    await mkdir(dirname(join(f.dir, path)), { recursive: true });
    await writeFile(join(f.dir, path), '[]');
    await buildRelease({ dataDir: f.dir, releaseId: 'references-input' });
    if (slot === 'previous') await buildRelease({ dataDir: f.dir, releaseId: 'empty-current', inputHashes: new Map() });
    await rm(join(f.dir, path));
    const stageDir = await stageInput(f.dir, path, '[]');
    await cleanAttempt(stageDir, f.dir);
    expect(await readFile(join(f.dir, path), 'utf8')).toBe('[]');
    await expect(readdir(stageDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['missing', 'changed'] as const)('fails before contacting the SEC when a retained input is %s', async (problem) => {
    const f = await fixture();
    const first = await f.run();
    expect(first.status).toBe('success');
    const manifest = ReleaseManifestSchema.parse(JSON.parse(await readFile(join(f.releases, first.releaseId!, MANIFEST_FILE), 'utf8')));
    const path = join(f.dir, manifest.inputs.find((input) => input.path.startsWith('raw/form4/'))!.path);
    if (problem === 'missing') await rm(path);
    else {
      const before = await readFile(path, 'utf8');
      await writeFile(path, `${before.slice(0, -1)} `);
    }
    f.setToday('2026-11-24');
    f.requested.length = 0;
    expect(await f.run()).toMatchObject({ status: 'failed', stage: 'config', releaseId: first.releaseId, error: expect.stringContaining('retained input') });
    expect(f.requested).toEqual([]);
  });

  it('rejects cut-off rows, incomplete responses, and a seed amendment missing from an unchanged ZIP', async () => {
    const f = await fixture();
    f.routes.set(INDEX_Q4, index(initial13dRow, '1900001|Example Corp|4|2026-11-13'));
    expect(await f.run()).toMatchObject({ status: 'failed', stage: '13d', error: expect.stringContaining('truncated') });
    f.routes.set(INDEX_Q4, index(initial13dRow, form4Row(FORM4_A)).trimEnd());
    expect(await f.run()).toMatchObject({ status: 'failed', stage: '13d', error: expect.stringContaining('incomplete') });
    f.routes.set(INDEX_Q4, index(initial13dRow, form4Row(FORM4_A)));
    f.statuses.set(INDEX_Q4, 206);
    expect(await f.run()).toMatchObject({ status: 'failed', stage: '13d', error: expect.stringContaining('partial') });
    f.statuses.clear();
    f.headers.set(INDEX_Q4, { 'content-length': '99999' });
    expect(await f.run()).toMatchObject({ status: 'failed', stage: '13d', error: expect.stringContaining('incomplete') });
    f.headers.clear();
    const first = await f.run();
    expect(first.status).toBe('success');
    const amend = '1517137|Seed|13F-HR/A|2026-08-15|edgar/data/1517137/0001517137-26-000003.txt';
    f.routes.set(INDEX_Q3, index(initial13fRow, amend));
    f.setToday('2026-11-23');
    const missingFromUnchanged = await f.run();
    expect(missingFromUnchanged).toMatchObject({
      status: 'success',
      stage: 'complete',
      warnings: [expect.stringContaining('missing seed accessions')],
    });
    expect((await f.checkpoint(missingFromUnchanged.releaseId!))?.archives['2026-Q3']?.checkedOn).toBe('2026-11-16');
    f.routes.set(ARCHIVE, archive('Updated copy missing amendment'));
    const missingFromUpdated = await f.run();
    expect(missingFromUpdated).toMatchObject({
      status: 'success',
      stage: 'complete',
      releaseId: missingFromUnchanged.releaseId,
      warnings: [expect.stringContaining('missing seed accessions')],
    });
    expect((await f.checkpoint(missingFromUpdated.releaseId!))?.archives['2026-Q3']?.checkedOn).toBe('2026-11-16');
  });

  it('rejects empty or wrong-quarter indexes and accepts in-quarter rows with no matching forms', async () => {
    const f = await fixture();
    const setIndex = (url: string, body: string) => {
      f.routes.set(url, body);
      f.headers.set(url, { 'content-length': String(Buffer.byteLength(body)) });
    };
    for (const body of [index(), index(initial13fRow)]) {
      setIndex(INDEX_Q4, body);
      expect(await f.run()).toMatchObject({ status: 'failed', stage: '13d', releaseId: null, error: expect.stringContaining('requested quarter') });
    }
    setIndex(INDEX_Q4, index(initial13dRow.replace('SCHEDULE 13D', '10-K')));
    for (const body of [index(), index(initial13dRow)]) {
      f.requested.length = 0;
      setIndex(INDEX_Q3, body);
      const warned = await f.run();
      expect(warned).toMatchObject({
        status: 'success',
        stage: 'complete',
        warnings: [expect.stringContaining('requested quarter')],
      });
      expect(f.requested.map(({ url }) => url)).toEqual([INDEX_Q4, INDEX_Q2, INDEX_Q3]);
      expect(await f.checkpoint(warned.releaseId!)).toMatchObject({ throughDate: '2026-11-15', seen: {}, throughQuarter: null, archives: {} });
    }
    setIndex(INDEX_Q3, index(initial13fRow.replace('13F-HR', '10-K')));
    const attempt = await f.run();
    expect(attempt.status).toBe('success');
    expect(attempt.warnings).toBeUndefined();
    expect(await f.checkpoint(attempt.releaseId!)).toMatchObject({ throughDate: '2026-11-15', seen: {}, throughQuarter: '2026-Q3' });
  });

  it('only attests a clean selection and keeps a pre-existing unknown release unknown', async () => {
    const clean = await fixture();
    const cleanResult = await clean.run();
    expect(cleanResult.status).toBe('success');
    const cleanManifest = JSON.parse(await readFile(join(clean.releases, cleanResult.releaseId!, MANIFEST_FILE), 'utf8'));
    expect(cleanManifest.sourceMode).toBe('edgar_release');

    const manual = await fixture();
    await mkdir(join(manual.dir, 'raw/form4'), { recursive: true });
    await writeFile(join(manual.dir, 'raw/form4/manual.json'), '[]');
    await buildRelease({ dataDir: manual.dir, releaseId: 'manual-unknown' });
    const blended = await manual.run();
    expect(blended.status).toBe('success');
    const blendedManifest = JSON.parse(await readFile(join(manual.releases, blended.releaseId!, MANIFEST_FILE), 'utf8'));
    expect(blendedManifest.sourceMode ?? 'unknown').toBe('unknown');
    expect(blendedManifest.inputs).toContainEqual(expect.objectContaining({ path: 'raw/form4/manual.json' }));
  });

  it.each(['manual build', 'manifest replay'] as const)('carries verified EDGAR provenance from a %s with no checkpoint', async (base) => {
    const f = await fixture();
    await mkdir(join(f.dir, 'raw/form4'), { recursive: true });
    await writeFile(join(f.dir, 'raw/form4/manual.json'), '[]');
    let prior = await buildRelease({ dataDir: f.dir, releaseId: 'attested-base', sourceMode: 'edgar_release' });
    if (base === 'manifest replay') {
      prior = await buildRelease({ dataDir: f.dir, releaseId: 'replayed-base', fromManifestPath: join(f.releases, prior.releaseId, MANIFEST_FILE) });
    }
    expect(await f.checkpoint(prior.releaseId)).toBeNull();
    expect(prior.sourceMode).toBe('edgar_release');
    const result = await f.run();
    expect(result.status).toBe('success');
    const manifest = ReleaseManifestSchema.parse(JSON.parse(await readFile(join(f.releases, result.releaseId!, MANIFEST_FILE), 'utf8')));
    expect(manifest.sourceMode).toBe('edgar_release');
    expect(manifest.inputs).toContainEqual(prior.inputs[0]);
  });

  it('rejects the isolated sample release before ingest', async () => {
    const f = await fixture();
    await buildSampleDemoRelease(f.dir);
    const sample = await readCurrentPointer(f.releases);
    expect(sample?.releaseId).toBeTruthy();
    expect(await f.run()).toMatchObject({ status: 'failed', stage: 'config', releaseId: sample?.releaseId });
    expect(f.requested).toEqual([]);
    expect(await readCurrentPointer(f.releases)).toEqual(sample);
  });

  it('verifies the selected bytes under the builder lock and rejects missing paths', async () => {
    const f = await fixture();
    const path = 'raw/form4/expected.json';
    const inputHashes = new Map([[path, sha256String('[]')]]);
    await mkdir(join(f.dir, 'raw/form4'), { recursive: true });
    await expect(buildRelease({ dataDir: f.dir, inputHashes, fromManifestPath: 'unused.json' })).rejects
      .toThrow('Cannot combine manifest replay and input hashes');
    await expect(buildRelease({ dataDir: f.dir, inputHashes })).rejects.toThrow('A selected build input is missing');
    await writeFile(join(f.dir, path), '[]');
    await expect(buildRelease({ dataDir: f.dir, inputHashes,
      onLockAcquired: () => writeFile(join(f.dir, path), '[ ]'),
    })).rejects.toThrow('A selected build input changed');
    expect(await readCurrentPointer(f.releases)).toBeNull();
  });

  it('leaves both explicit and environment data directories untouched for unknown flags', async () => {
    const explicit = await fixture();
    const other = await fixture();
    const baseline = await other.run();
    expect(baseline.status).toBe('success');
    const attempt = join(other.releases, '.refresh', 'attempt');
    await mkdir(attempt);
    await writeFile(join(attempt, 'sentinel'), 'unchanged');
    const result = await runRefresh([...explicit.args, '--unknown-flag'], {
      ...explicit.runtime, env: { ...explicit.runtime.env, ACTIVIST_DATA_DIR: other.dir },
    });
    expect(result).toMatchObject({ status: 'failed', stage: 'config', releaseId: null });
    expect(JSON.parse(await readFile(other.statusPath, 'utf8'))).toEqual(baseline);
    expect(await readFile(join(attempt, 'sentinel'), 'utf8')).toBe('unchanged');
    expect(await readdir(explicit.dir)).toEqual([]);
  });

  it('starts archive eligibility on the 21st UTC day after each rolling window ends', () => {
    expect(() => archiveWindow(null, '2023-10-20', '2023-Q3', 1)).toThrow('Invalid refresh archive range');
    expect(archiveWindow(null, '2023-10-21', '2023-Q3', 1)).toMatchObject({ first: '2023-Q3', through: '2023-Q3', due: [2023 * 4 + 2] });
    expect(() => archiveWindow(null, '2026-09-20', '2026-Q3', 1)).toThrow('Invalid refresh archive range');
    expect(archiveWindow(null, '2026-09-21', '2026-Q3', 1)).toMatchObject({ first: '2026-Q3', through: '2026-Q3', due: [2026 * 4 + 2] });
    expect(() => archiveWindow(null, '2026-12-20', '2026-Q4', 1)).toThrow('Invalid refresh archive range');
    expect(archiveWindow(null, '2026-12-21', '2026-Q4', 1)).toMatchObject({ first: '2026-Q4', through: '2026-Q4', due: [2026 * 4 + 3] });
  });

  it('retains failed historical rechecks in pendingArchiveRetries even after newer quarters advance', () => {
    const sha = 'a'.repeat(64);
    const checkpoint = {
      version: 1 as const,
      seedHash: sha,
      activeAiProfile: null,
      firstDate: '2026-09-01',
      throughDate: '2026-09-22',
      seen: {},
      firstQuarter: '2026-Q1',
      throughQuarter: '2026-Q3',
      archives: {
        '2026-Q1': { sha256: sha, checkedOn: '2026-09-01', bundlePath: 'raw/13f/form13f-refresh-2026q1-a.json' },
        '2026-Q2': { sha256: sha, checkedOn: '2026-09-22', bundlePath: 'raw/13f/form13f-refresh-2026q2-a.json' },
        '2026-Q3': { sha256: sha, checkedOn: '2026-09-22', bundlePath: 'raw/13f/form13f-refresh-2026q3-a.json' },
      },
      pendingArchiveRetries: ['2026-Q1'],
    };
    // 2026-Q1 is outside [through - 1, end] (Q2..Q3), yet stays due because it is in pendingArchiveRetries.
    expect(archiveWindow(checkpoint, '2026-09-23', undefined, 2).due).toEqual([2026 * 4 + 0]);
    expect(contiguousThroughQuarter('2026-Q1', checkpoint.archives)).toBe('2026-Q3');
    // Gap at Q2 prevents throughQuarter from jumping to Q3.
    const gapped = { '2026-Q1': checkpoint.archives['2026-Q1'], '2026-Q3': checkpoint.archives['2026-Q3'] };
    expect(contiguousThroughQuarter('2026-Q1', gapped)).toBe('2026-Q1');
    expect(contiguousThroughQuarter('2026-Q2', { '2026-Q3': checkpoint.archives['2026-Q3'] })).toBeNull();
  });

  it('keeps throughQuarter contiguous on mixed-success multi-quarter ingestion and reuses later archives on recovery', async () => {
    const f = await fixture();
    const INDEX_Q1 = buildQuarterlyMasterIdxUrl(2026, 1);
    const ARCHIVE_Q2 = buildForm13fBulkZipUrl(2026, 2);
    f.routes.set(INDEX_Q1, index('1517137|Seed|10-K|2026-03-10|edgar/data/1517137/0001517137-26-000098.txt'));
    // First serve a wrong-window ZIP (August filing) for Q2 (Mar-May) and verify refresh rejects it cleanly.
    f.routes.set(ARCHIVE_Q2, archive('Wrong Window Seed Capital', '14-AUG-2026', '30-JUN-2026'));
    const wrongWindow = await runRefresh(['--data-dir', f.dir, '--from-date', '2026-11-10', '--from-quarter', '2026-Q2'], f.runtime);
    expect(wrongWindow).toMatchObject({
      status: 'success',
      stage: 'complete',
      warnings: [expect.stringContaining('Form 13F archive 2026-Q2 skipped:')],
    });
    expect(await f.checkpoint(wrongWindow.releaseId!)).toMatchObject({
      firstQuarter: '2026-Q2',
      throughQuarter: null,
      pendingArchiveRetries: ['2026-Q2'],
    });
    expect((await f.checkpoint(wrongWindow.releaseId!))?.archives['2026-Q2']).toBeUndefined();
    expect((await f.checkpoint(wrongWindow.releaseId!))?.archives['2026-Q3']).toBeTruthy();

    // Now serve a valid May 15 filing in Q2: refresh retries only Q2 (reusing Q3) and advances throughQuarter to 2026-Q3.
    f.routes.set(ARCHIVE_Q2, archive('Q2 Seed Capital', '15-MAY-2026', '31-MAR-2026'));
    f.requested.length = 0;
    const recovered = await runRefresh(['--data-dir', f.dir, '--from-date', '2026-11-10', '--from-quarter', '2026-Q2'], f.runtime);
    expect(recovered.status).toBe('success');
    expect(recovered.warnings).toBeUndefined();
    expect(f.requested.filter(({ url }) => url === ARCHIVE)).toHaveLength(0);
    expect(f.requested.filter(({ url }) => url === ARCHIVE_Q2)).toHaveLength(1);
    const recoveredCheckpoint = await f.checkpoint(recovered.releaseId!);
    expect(recoveredCheckpoint).toMatchObject({
      firstQuarter: '2026-Q2',
      throughQuarter: '2026-Q3',
    });
    expect(recoveredCheckpoint?.pendingArchiveRetries).toBeUndefined();
    expect(recoveredCheckpoint?.archives['2026-Q2']).toBeTruthy();
    expect(recoveredCheckpoint?.archives['2026-Q3']).toBeTruthy();
  }, 15_000);

  it('replaces superseded rolling manual 13F bulk bundles when refresh adopts an authoritative window edition', async () => {
    const f = await fixture();
    const shaA = 'a'.repeat(64);
    const shaB = 'b'.repeat(64);
    const manualRolling = `raw/13f/form13f-bulk-01jun2026-31aug2026_form13f-${shaA}.json`;
    const authoritative = `raw/13f/form13f-refresh-2026q3-form13f-2026q3-${shaB}.json`;
    const manifest = ReleaseManifestSchema.parse({
      releaseId: 'manual-rolling-base',
      builtAt: '2026-11-15T00:00:00.000Z',
      schemaVersion: 'phase4.0',
      sourceMode: 'edgar_release',
      activeAiProfile: null,
      inputs: [{ path: manualRolling, kind: 'raw', sha256: shaA, bytes: 2 }],
      stats: { watchlistCount: 0, withheldCount: 0, filingCount: 0 },
    });
    const checkpoint = {
      version: 1 as const,
      seedHash: shaA,
      activeAiProfile: null,
      firstDate: '2026-11-10',
      throughDate: '2026-11-15',
      seen: {},
      firstQuarter: '2026-Q3',
      throughQuarter: '2026-Q3',
      archives: { '2026-Q3': { sha256: shaB, checkedOn: '2026-11-16', bundlePath: authoritative } },
    };
    await mkdir(join(f.dir, 'stage', 'raw', '13f'), { recursive: true });
    await writeFile(join(f.dir, 'stage', authoritative), '{}');
    const selected = await selectRefreshInputs(join(f.dir, 'stage'), [authoritative], manifest, checkpoint);
    expect([...selected.keys()]).toEqual([authoritative]);
    expect(selected.has(manualRolling)).toBe(false);
  });

  it('defaults 13F refresh to seed_only mode and allows selecting full_universe mode for peer pricing', async () => {
    const PEER = '0001900099';
    const PEER_ACC = '0001900099-26-000001';
    const table = (header: string, ...rows: string[]) => Buffer.from(`${header.replaceAll('|', '\t')}\n${rows.map((r) => r.replaceAll('|', '\t')).join('\n')}\n`);
    const mixedZip = buildZip([
      {
        name: 'SUBMISSION.tsv',
        method: 8,
        data: table(
          'ACCESSION_NUMBER|FILING_DATE|SUBMISSIONTYPE|CIK|PERIODOFREPORT',
          `${PEER_ACC}|13-AUG-2026|13F-HR|${PEER}|30-JUN-2026`,
          `${ACCESSION_13F}|14-AUG-2026|13F-HR|${SEED}|30-JUN-2026`,
        ),
      },
      {
        name: 'COVERPAGE.tsv',
        method: 8,
        data: table(
          'ACCESSION_NUMBER|FILINGMANAGER_NAME|REPORTTYPE',
          `${PEER_ACC}|Peer Capital LLC|13F HOLDINGS REPORT`,
          `${ACCESSION_13F}|Seed Capital|13F HOLDINGS REPORT`,
        ),
      },
      {
        name: 'SUMMARYPAGE.tsv',
        method: 0,
        data: table(
          'ACCESSION_NUMBER|TABLEENTRYTOTAL|TABLEVALUETOTAL',
          `${PEER_ACC}|1|1000`,
          `${ACCESSION_13F}|1|1000`,
        ),
      },
      {
        name: 'INFOTABLE.tsv',
        method: 8,
        data: table(
          'ACCESSION_NUMBER|INFOTABLE_SK|NAMEOFISSUER|TITLEOFCLASS|CUSIP|VALUE|SSHPRNAMT|SSHPRNAMTTYPE',
          `${PEER_ACC}|1|Example Corp|COM|000111222|1000|100|SH`,
          `${ACCESSION_13F}|1|Example Corp|COM|000111222|1000|100|SH`,
        ),
      },
    ]);

    const seedOnly = await fixture();
    seedOnly.routes.set(ARCHIVE, mixedZip);
    const seedRes = await seedOnly.run();
    expect(seedRes.status).toBe('success');
    const seedManifest = ReleaseManifestSchema.parse(JSON.parse(await readFile(join(seedOnly.releases, seedRes.releaseId!, MANIFEST_FILE), 'utf8')));
    const seedRaw = await Promise.all(seedManifest.inputs.filter(isForm13fInput).map(async ({ path }) => [path, await readFile(join(seedOnly.dir, path))] as const));
    expect(mergeForm13fBundles(seedManifest.inputs, new Map(seedRaw)).filings.map((f) => f.managerCik)).toEqual([SEED]);
    expect((await seedOnly.checkpoint(seedRes.releaseId!))?.archives['2026-Q3']?.mode).toBe('seed_only');

    // Switching the same volume from seed_only to full_universe reparses the unchanged ZIP immediately.
    const switchedToFull = await seedOnly.run('--13f-mode', 'full_universe');
    expect(switchedToFull.status).toBe('success');
    expect(switchedToFull.releaseId).not.toBe(seedRes.releaseId);
    const switchedFullManifest = ReleaseManifestSchema.parse(JSON.parse(await readFile(join(seedOnly.releases, switchedToFull.releaseId!, MANIFEST_FILE), 'utf8')));
    const switchedFullRaw = await Promise.all(switchedFullManifest.inputs.filter(isForm13fInput).map(async ({ path }) => [path, await readFile(join(seedOnly.dir, path))] as const));
    expect(mergeForm13fBundles(switchedFullManifest.inputs, new Map(switchedFullRaw)).filings.map((f) => f.managerCik)).toEqual([SEED, PEER]);
    expect((await seedOnly.checkpoint(switchedToFull.releaseId!))?.archives['2026-Q3']?.mode).toBe('full_universe');

    // Switching back from full_universe to seed_only reparses and drops peers again.
    const switchedBack = await seedOnly.run('--13f-mode', 'seed_only');
    expect(switchedBack.status).toBe('success');
    const switchedBackManifest = ReleaseManifestSchema.parse(JSON.parse(await readFile(join(seedOnly.releases, switchedBack.releaseId!, MANIFEST_FILE), 'utf8')));
    const switchedBackRaw = await Promise.all(switchedBackManifest.inputs.filter(isForm13fInput).map(async ({ path }) => [path, await readFile(join(seedOnly.dir, path))] as const));
    expect(mergeForm13fBundles(switchedBackManifest.inputs, new Map(switchedBackRaw)).filings.map((f) => f.managerCik)).toEqual([SEED]);

    // In seed_only mode with zero expected seed filings, reject empty 4-table ZIPs and wrong-window peer-only ZIPs.
    const noSeed = await fixture();
    noSeed.routes.set(INDEX_Q3, index(initial13fRow.replace('13F-HR', '10-K')));
    noSeed.routes.set(ARCHIVE, buildZip([
      { name: 'SUBMISSION.tsv', method: 8, data: Buffer.from('ACCESSION_NUMBER\tFILING_DATE\tSUBMISSIONTYPE\tCIK\tPERIODOFREPORT\n') },
      { name: 'COVERPAGE.tsv', method: 8, data: Buffer.from('ACCESSION_NUMBER\tFILINGMANAGER_NAME\tREPORTTYPE\n') },
      { name: 'SUMMARYPAGE.tsv', method: 0, data: Buffer.from('ACCESSION_NUMBER\tTABLEENTRYTOTAL\tTABLEVALUETOTAL\n') },
      { name: 'INFOTABLE.tsv', method: 8, data: Buffer.from('ACCESSION_NUMBER\tINFOTABLE_SK\tNAMEOFISSUER\tTITLEOFCLASS\tCUSIP\tVALUE\tSSHPRNAMT\tSSHPRNAMTTYPE\n') },
    ]));
    const emptyZipRes = await noSeed.run();
    expect(emptyZipRes).toMatchObject({ status: 'success', warnings: [expect.stringContaining('2026-Q3 skipped')] });
    expect((await noSeed.checkpoint(emptyZipRes.releaseId!))?.archives['2026-Q3']).toBeUndefined();

    // Peer-only ZIP with an out-of-window May filing for Q3 (Jun-Aug) is also rejected before certifying Q3.
    noSeed.routes.set(ARCHIVE, buildZip([
      { name: 'SUBMISSION.tsv', method: 8, data: table('ACCESSION_NUMBER|FILING_DATE|SUBMISSIONTYPE|CIK|PERIODOFREPORT', `${PEER_ACC}|15-MAY-2026|13F-HR|${PEER}|31-MAR-2026`) },
      { name: 'COVERPAGE.tsv', method: 8, data: table('ACCESSION_NUMBER|FILINGMANAGER_NAME|REPORTTYPE', `${PEER_ACC}|Peer Capital LLC|13F HOLDINGS REPORT`) },
      { name: 'SUMMARYPAGE.tsv', method: 0, data: table('ACCESSION_NUMBER|TABLEENTRYTOTAL|TABLEVALUETOTAL', `${PEER_ACC}|1|1000`) },
      { name: 'INFOTABLE.tsv', method: 8, data: table('ACCESSION_NUMBER|INFOTABLE_SK|NAMEOFISSUER|TITLEOFCLASS|CUSIP|VALUE|SSHPRNAMT|SSHPRNAMTTYPE', `${PEER_ACC}|1|Example Corp|COM|000111222|1000|100|SH`) },
    ]));
    const wrongWindowPeerRes = await noSeed.run();
    expect(wrongWindowPeerRes).toMatchObject({ status: 'success', warnings: [expect.stringContaining('2026-Q3 skipped')] });
    expect((await noSeed.checkpoint(wrongWindowPeerRes.releaseId!))?.archives['2026-Q3']).toBeUndefined();

    expect(await seedOnly.run('--13f-mode', 'bogus')).toMatchObject({ status: 'failed', stage: 'config' });
  });

  it('advances bounded catch-up dates and defers optional extraction until enabled', async () => {
    const f = await fixture();
    const modelInvoker = vi.fn(async ({ user }: { user: string }) => ({
      parsedOutput: { catalysts: [{ catalystType: 'other_stated_plan', actionStance: 'proposing', summary: 'Stated plan.', paragraphIds: [/^\[([^\]]+)\] /m.exec(user)?.[1]] }] },
      refusalReason: null,
    }));
    const runtime = { ...f.runtime, modelInvoker };
    const bounded = await runRefresh([...f.args, '--max-days', '2'], runtime);
    expect(bounded.status).toBe('success');
    expect(await f.checkpoint(bounded.releaseId!)).toMatchObject({ throughDate: '2026-11-11' });
    expect(modelInvoker).not.toHaveBeenCalled();
    const limited = await runRefresh([...f.args, '--extract', '--max-campaigns', '0'], runtime);
    expect(limited).toMatchObject({ status: 'failed', stage: 'extract', releaseId: bounded.releaseId, error: expect.stringContaining('budget') });
    const extracted = await runRefresh([...f.args, '--extract'], runtime);
    expect(extracted.status).toBe('success');
    expect(modelInvoker).toHaveBeenCalledOnce();
    expect(await readdir(join(f.dir, 'cache/extractions'))).toContainEqual(expect.stringMatching(/\.json$/));
  });

  it('republishes once per AI profile switch and then settles', async () => {
    const f = await fixture();
    const modelInvoker = vi.fn(async ({ user }: { user: string }) => ({
      parsedOutput: { catalysts: [{ catalystType: 'other_stated_plan', actionStance: 'proposing', summary: 'Stated plan.', paragraphIds: [/^\[([^\]]+)\] /m.exec(user)?.[1]] }] },
      refusalReason: null,
    }));
    const run = (profile: string) => runRefresh([...f.args, '--extract', '--ai-profile', profile], { ...f.runtime, modelInvoker });
    const releases = new Set<string>();
    for (const profile of ['anthropic:claude-sonnet-5-5', 'openai:gpt-5.4-2026-03-05', 'anthropic:claude-sonnet-5-5']) {
      const switched = await run(profile);
      expect(switched).toMatchObject({ status: 'success', error: null });
      releases.add(switched.releaseId!);
      const { activeAiProfile, inputs } = await manifestOf(f.releases, switched.releaseId!);
      expect(activeAiProfile).toBe(profile);
      expect(inputs.filter(({ kind }) => kind === 'extraction')).toHaveLength(1);
      expect(await run(profile)).toEqual(switched);
      expect(await run(profile)).toEqual(switched);
    }
    expect(releases.size).toBe(3);
    expect(modelInvoker).toHaveBeenCalledTimes(2);
  }, 15_000);

  it('reuses validated extraction progress when a retry has the same cap', async () => {
    const f = await fixture();
    const accession = '0001517137-26-000004';
    const second = `1517137|Seed|SCHEDULE 13D|2026-11-13|edgar/data/1517137/${accession}.txt`;
    f.routes.set(INDEX_Q4, index(initial13dRow, second));
    f.routes.set(buildFilingIndexUrl(SEED, accession), 'Accepted</div><div class="info">2026-11-13 16:31:00');
    f.routes.set(buildFilingDocumentUrl(SEED, accession, 'primary_doc.xml'), schedule13dXml.replace('320193', '320194'));
    const modelInvoker = vi.fn(async ({ user }: { user: string }) => ({
      parsedOutput: { catalysts: [{ catalystType: 'other_stated_plan', actionStance: 'proposing', summary: 'Stated plan.', paragraphIds: [/^\[([^\]]+)\] /m.exec(user)?.[1]] }] },
      refusalReason: null,
    }));
    const runtime = { ...f.runtime, modelInvoker };
    const args = [...f.args, '--extract', '--max-campaigns', '1'];
    expect(await runRefresh(args, runtime)).toMatchObject({ status: 'failed', stage: 'extract', releaseId: null });
    expect(modelInvoker).toHaveBeenCalledOnce();
    expect(await readCurrentPointer(f.releases)).toBeNull();
    expect(await runRefresh(args, runtime)).toMatchObject({ status: 'success' });
    expect(modelInvoker).toHaveBeenCalledTimes(2);
    expect(modelInvoker.mock.calls[0]![0].user).not.toBe(modelInvoker.mock.calls[1]![0].user);
    expect(await readdir(join(f.dir, 'cache/extractions'))).toHaveLength(2);
  });

  it('reports contention without replacing the persisted completed attempt', async () => {
    const f = await fixture();
    const first = await f.run();
    const lock = await acquireBuildLock(join(f.releases, '.refresh'));
    try {
      expect(await f.run()).toMatchObject({ status: 'skipped', stage: 'lock', releaseId: first.releaseId });
      expect(JSON.parse(await readFile(f.statusPath, 'utf8'))).toEqual(first);
    } finally {
      await lock.release();
    }
  });

  it('rejects demo input and an invalid SEC index without publishing', async () => {
    const f = await fixture();
    await mkdir(join(f.dir, 'raw/13d'), { recursive: true });
    await writeFile(join(f.dir, 'raw/13d/phase1-campaigns.json'), '[]');
    expect(await f.run()).toMatchObject({ status: 'failed', stage: 'config', releaseId: null, error: expect.stringContaining('sample-free') });
    expect(f.requested).toHaveLength(0);
    await rm(join(f.dir, 'raw/13d/phase1-campaigns.json'));
    f.routes.set(INDEX_Q4, '<html>unexpected sensitive response</html>');
    expect(await f.run()).toMatchObject({ status: 'failed', stage: '13d', releaseId: null, error: 'SEC returned an incomplete or invalid master index.' });
    expect(await readCurrentPointer(f.releases)).toBeNull();
  });

  it('preserves an identical manual Form 4 import after interrupted promotion and an SEC outage', async () => {
    const f = await fixture();
    const stage = join(f.releases, '.refresh', 'attempt');
    const fetcher = SecFetcher.fromEnv(f.runtime.env, f.runtime.sec);
    const ingest = (dataDir: string) => ingestForm4Filings({ dataDir, fetcher, indexUrls: [INDEX_Q4] });
    const staged = await ingest(stage);
    const path = relative(stage, staged.bundle!.path);
    const contents = await readFile(staged.bundle!.path, 'utf8');
    const lock = await acquireBuildLock(f.releases);
    try {
      await promoteAttempt(stage, f.dir, INTERRUPTED_ID, [path]);
    } finally {
      await lock.release();
    }
    expect(await ingest(f.dir)).toMatchObject({
      ingested: 1, failures: [], bundle: { path: join(f.dir, path), filingCount: 1 },
    });
    f.statuses.set(INDEX_Q4, 503);
    expect(await f.run()).toMatchObject({ status: 'failed', stage: '13d', error: 'SEC returned HTTP 503.' });
    await expect(readdir(stage)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(join(f.dir, path), 'utf8')).toBe(contents);
    const manual = await buildRelease({ dataDir: f.dir, releaseId: 'manual-import' });
    expect(manual.inputs).toContainEqual(expect.objectContaining({ path, sha256: sha256String(contents) }));
  });

  it('cleans only its new links when recovering an unpublished attempt', async () => {
    const f = await fixture();
    const stage = join(f.releases, '.refresh', 'attempt');
    const newPath = 'raw/form4/new.json';
    const existingPath = 'raw/form4/existing.json';
    await mkdir(join(stage, 'raw/form4'), { recursive: true });
    await mkdir(join(f.dir, 'raw/form4'), { recursive: true });
    await writeFile(join(stage, newPath), 'new');
    await writeFile(join(stage, existingPath), 'other');
    await writeFile(join(f.dir, existingPath), 'existing');
    const lock = await acquireBuildLock(f.releases);
    try {
      await promoteAttempt(stage, f.dir, INTERRUPTED_ID, [newPath, existingPath]);
      await expect(cleanAttempt(stage, f.dir)).rejects.toThrow('Another build holds the release lock');
      expect(await readFile(join(f.dir, newPath), 'utf8')).toBe('new');
    } finally {
      await lock.release();
    }
    await cleanAttempt(stage, f.dir);
    expect(await readdir(join(f.dir, 'raw/form4'))).toEqual(['existing.json']);
    expect(await readFile(join(f.dir, existingPath), 'utf8')).toBe('existing');
  });

  it('cleans unpublished links after a failed build reserves its own release ID', async () => {
    const f = await fixture();
    const path = 'raw/form4/failed-build.json';
    const stage = join(f.releases, '.refresh', 'attempt');
    await mkdir(dirname(join(stage, path)), { recursive: true });
    await writeFile(join(stage, path), '[]');
    await expect(buildRelease({
      dataDir: f.dir,
      releaseId: INTERRUPTED_ID,
      onLockAcquired: () => promoteAttempt(stage, f.dir, INTERRUPTED_ID, [path]),
      onBeforeCommit: () => { throw new Error('Test failure before publication intent'); },
    })).rejects.toThrow('Test failure before publication intent');
    expect(await readCurrentPointer(f.releases)).toBeNull();
    expect(await readFile(join(f.dir, path), 'utf8')).toBe('[]');
    await cleanAttempt(stage, f.dir);
    await expect(readFile(join(f.dir, path))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readdir(stage)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('provides one parseable stdout line and a nonzero exit on configuration failure', async () => {
    const f = await fixture();
    const invocation = promisify(execFile)(process.execPath, ['--import', 'tsx', 'src/cli/refresh.ts', ...f.args], {
      env: { ...process.env, SEC_USER_AGENT: '', ACTIVIST_BOOTSTRAP_SAMPLE: 'false' },
      timeout: 14_000,
    });
    const failure = await invocation.catch((error: { code: number; stdout: string }) => error);
    expect(failure).toMatchObject({ code: 1 });
    const lines = failure.stdout.trim().split('\n');
    expect(lines).toHaveLength(1);
    const result = JSON.parse(lines[0]!);
    expect(result).toMatchObject({ status: 'failed', stage: 'config', releaseId: null, error: expect.stringContaining('SEC_USER_AGENT') });
    expect(JSON.parse(await readFile(f.statusPath, 'utf8'))).toEqual(result);
  }, 15_000);

  it('rejects an empty scheduled data directory before spawning either child', async () => {
    const f = await fixture();
    expect(await runRefresh(['--data-dir='], { ...f.runtime, env: { ...f.runtime.env, ACTIVIST_DATA_DIR: f.dir } }))
      .toMatchObject({ status: 'failed', stage: 'config', releaseId: null });
    const invocation = promisify(execFile)(process.execPath, ['--import', 'tsx', 'src/cli/refresh.ts', '--schedule', '--data-dir='], {
      env: { ...process.env, ACTIVIST_DATA_DIR: f.dir, ACTIVIST_REFRESH_INTERVAL_MINUTES: '1',
        ACTIVIST_BOOTSTRAP_SAMPLE: 'false', PORT: 'invalid-port', SEC_USER_AGENT: '' },
      timeout: 14_000,
    });
    const failure = await invocation.catch((error: { code: number; stdout: string; stderr: string }) => error);
    expect(failure).toMatchObject({ code: 1, stdout: '', stderr: '[refresh schedule] Invalid scheduling arguments.\n' });
    expect(await readdir(f.dir)).toEqual([]);
  }, 15_000);

  it('leaves the schedule disabled by default and accepts only bounded intervals', () => {
    expect(scheduleInterval(undefined)).toBeNull();
    expect(scheduleInterval('')).toBeNull();
    expect(scheduleInterval('1440')).toBe(86_400_000);
    for (const bad of ['0', '-1', '0.5', '10081', '1e3']) expect(() => scheduleInterval(bad)).toThrow();
  });
});

describe('durable refresh state', () => {
  it('resumes from the database when the local manifest and checkpoint copies are gone', async () => {
    const f = await fixture();
    const first = await f.run();
    expect(first.status).toBe('success');
    await rm(join(f.releases, first.releaseId!), { recursive: true });
    expect(await f.checkpoint(first.releaseId!)).toMatchObject({ throughDate: '2026-11-15' });
    expect(await manifestOf(f.releases, first.releaseId!)).toMatchObject({ releaseId: first.releaseId });
    f.requested.length = 0;
    expect(await f.run()).toEqual(first);
    expect(f.requested.map(({ url }) => url)).toEqual([INDEX_Q4]);
  });

  it('falls back to local copies for a release published before checkpoints were stored in the database', async () => {
    const f = await fixture();
    const first = await f.run();
    await sql(f.releases, 'DELETE FROM activist_radar.release_checkpoints');
    expect(await f.checkpoint(first.releaseId!)).toMatchObject({ throughDate: '2026-11-15' });
    await rm(join(f.releases, first.releaseId!, REFRESH_CHECKPOINT_FILE));
    expect(await f.checkpoint(first.releaseId!)).toBeNull();
    expect(await readReleaseManifest(f.releases, 'never-published')).toBeNull();
  });

  it('rolls back the checkpoint, manifest and pointer together when the pointer update fails', async () => {
    const f = await fixture();
    const first = await f.run();
    await sql(f.releases, `CREATE FUNCTION activist_radar.fail_pointer() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN RAISE EXCEPTION 'pointer failure'; END; $$`);
    await sql(f.releases, `CREATE TRIGGER fail_pointer BEFORE UPDATE ON activist_radar.release_pointer
      FOR EACH ROW EXECUTE FUNCTION activist_radar.fail_pointer()`);
    f.setToday('2026-11-17');
    expect(await f.run()).toMatchObject({ status: 'failed', stage: 'build', releaseId: first.releaseId });
    expect(await sql(f.releases, 'SELECT release_id FROM activist_radar.release_checkpoints')).toEqual([{ release_id: first.releaseId }]);
    expect(await sql(f.releases, 'SELECT release_id FROM activist_radar.releases')).toEqual([{ release_id: first.releaseId }]);
    await sql(f.releases, 'DROP TRIGGER fail_pointer ON activist_radar.release_pointer');
    expect(await f.run()).toMatchObject({ status: 'success' });
  });

  it('recovers promoted links using database manifests when local manifest copies are missing', async () => {
    const f = await fixture();
    await buildRelease({ dataDir: f.dir, releaseId: 'no-local-copy', inputHashes: new Map() });
    await rm(join(f.releases, 'no-local-copy'), { recursive: true });
    const path = 'raw/form4/unpublished.json';
    const stageDir = await stageInput(f.dir, path, '[]');
    await cleanAttempt(stageDir, f.dir);
    await expect(readFile(join(f.dir, path))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('remote refresh runner', () => {
  it('starts on an empty disk, then continues on another runner given only the hydrated inputs', async () => {
    const { PGlite } = await import('@electric-sql/pglite');
    remote.db = await PGlite.create();
    try {
      const setup = await openDatabase({ databaseUrl: REMOTE_URL });
      await setup.ensureSchema();
      await setup.close();
      const f = await fixture();
      const runtime = { ...f.runtime, env: { ...f.runtime.env, DIRECT_URL: REMOTE_URL } };
      const runIn = (dir: string) => runRefresh(['--data-dir', dir, ...f.args.slice(2)], runtime);
      const dirA = join(f.dir, 'runner-a', 'data');
      const first = await runIn(dirA);
      expect(first).toMatchObject({ status: 'success', error: null });
      await expect(readdir(join(dirA, 'releases', 'pglite'))).rejects.toMatchObject({ code: 'ENOENT' });

      const dirB = join(f.dir, 'runner-b', 'data');
      f.requested.length = 0;
      expect(await runIn(dirB)).toMatchObject({
        status: 'failed', stage: 'config', releaseId: first.releaseId, error: expect.stringContaining('retained input'),
      });
      expect(f.requested).toEqual([]);

      await cp(join(dirA, 'raw'), join(dirB, 'raw'), { recursive: true });
      expect(await runIn(dirB)).toEqual(first);
      expect(f.requested.map(({ url }) => url)).toEqual([INDEX_Q4]);
      f.setToday('2026-11-17');
      const next = await runIn(dirB);
      expect(next.status).toBe('success');
      expect(next.releaseId).not.toBe(first.releaseId);
      expect(await readCheckpoint(join(dirB, 'elsewhere', next.releaseId!), { databaseUrl: REMOTE_URL }))
        .toMatchObject({ throughDate: '2026-11-16' });
    } finally {
      await remote.db.close();
      remote.db = null;
    }
  }, 15_000);

  it('rejects a transaction pooler URL before touching the disk, the database or the SEC', async () => {
    const f = await fixture();
    const result = await runRefresh(f.args, {
      ...f.runtime, env: { ...f.runtime.env, DATABASE_URL: REMOTE_URL.replace(':5432', ':6543') },
    });
    expect(result).toMatchObject({ status: 'failed', stage: 'config', error: expect.stringMatching(/DIRECT_URL.*:5432/) });
    expect(result.error).not.toContain('secret');
    expect(f.requested).toEqual([]);
    expect(await readdir(f.dir)).toEqual([]);
  });
});

describe('R2 object sync', () => {
  const INPUTS = 'activist-radar/inputs/sha256/';
  const RETRY_CACHE = 'activist-radar/retry-cache/extractions/';

  /** In-memory R2 behind `fetch`. `intercept` may answer a request first. */
  function fakeR2() {
    const objects = new Map<string, { body: Buffer; sha256: string }>();
    const requests: string[] = [];
    const r2 = {
      objects,
      requests,
      intercept: (async () => undefined) as (method: string, key: string) => Promise<Response | undefined>,
      count: (method: string, prefix = '') => requests.filter((request) => request.startsWith(`${method} ${prefix}`)).length,
      store: null as unknown as R2ObjectStore,
    };
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const key = url.pathname.split('/').slice(2).join('/');
      const method = init!.method!;
      requests.push(`${method} ${key}`);
      const intercepted = await r2.intercept(method, key);
      if (intercepted) return intercepted;
      if (method === 'PUT') {
        objects.set(key, { body: Buffer.from(init!.body as Uint8Array), sha256: new Headers(init!.headers).get('x-amz-meta-sha256')! });
        return new Response(null);
      }
      if (key === '') {
        const keys = [...objects.keys()].filter((name) => name.startsWith(url.searchParams.get('prefix')!));
        return new Response(`<ListBucketResult>${keys.map((name) => `<Contents><Key>${name}</Key></Contents>`).join('')}<IsTruncated>false</IsTruncated></ListBucketResult>`);
      }
      const object = objects.get(key);
      if (!object) return new Response(null, { status: 404 });
      return new Response(method === 'HEAD' ? null : new Uint8Array(object.body), {
        headers: { 'content-length': String(object.body.length), 'x-amz-meta-sha256': object.sha256 },
      });
    };
    r2.store = new R2ObjectStore({
      endpoint: 'https://r2.example.test', bucket: 'bucket', accessKeyId: 'id', secretAccessKey: 'key', prefix: 'activist-radar',
    }, { fetchImpl, maxAttempts: 2, retryBaseMs: 1 });
    return r2;
  }

  /** Runners that share only Postgres and R2. `runIn` takes a runner name, which gets its own empty disk. */
  async function withRunners(
    test: (context: {
      f: Awaited<ReturnType<typeof fixture>>;
      r2: ReturnType<typeof fakeR2>;
      dirOf: (name: string) => string;
      runIn: (name: string, flags?: string[], extra?: Partial<NonNullable<Parameters<typeof runRefresh>[1]>>) => ReturnType<typeof runRefresh>;
      currentId: () => Promise<string | null>;
      manifest: (releaseId: string) => Promise<NonNullable<Awaited<ReturnType<typeof readReleaseManifest>>>>;
    }) => Promise<void>,
  ): Promise<void> {
    const { PGlite } = await import('@electric-sql/pglite');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    remote.db = await PGlite.create();
    try {
      const setup = await openDatabase({ databaseUrl: REMOTE_URL });
      await setup.ensureSchema();
      await setup.close();
      const f = await fixture();
      const r2 = fakeR2();
      const dirOf = (name: string) => join(f.dir, name, 'data');
      const nowhere = join(f.dir, 'nowhere');
      await test({
        f, r2, dirOf,
        runIn: (name, flags = [], extra = {}) => runRefresh(['--data-dir', dirOf(name), ...f.args.slice(2), ...flags], {
          ...f.runtime, env: { ...f.runtime.env, DIRECT_URL: REMOTE_URL }, r2Store: r2.store, ...extra,
        }),
        currentId: async () => (await readCurrentPointer(nowhere, { databaseUrl: REMOTE_URL }))?.releaseId ?? null,
        manifest: async (releaseId) => (await readReleaseManifest(nowhere, releaseId, { databaseUrl: REMOTE_URL }))!,
      });
    } finally {
      await remote.db.close();
      remote.db = null;
      warn.mockRestore();
    }
  }

  const addLateForm4 = (f: Awaited<ReturnType<typeof fixture>>) => {
    f.routes.set(INDEX_Q4, index(initial13dRow, form4Row(FORM4_A), form4Row(FORM4_B)));
    f.setToday('2026-11-17');
  };

  it('publishes from an empty disk, then continues on another empty disk from Postgres and R2 alone', async () => {
    await withRunners(async ({ f, r2, dirOf, runIn, currentId, manifest }) => {
      const pointersDuringUpload: Array<string | null> = [];
      r2.intercept = async (method) => {
        if (method === 'PUT') pointersDuringUpload.push(await currentId());
        return undefined;
      };
      const first = await runIn('runner-a');
      expect(first).toMatchObject({ status: 'success', error: null });
      const day1 = (await manifest(first.releaseId!)).inputs;
      expect([...r2.objects.keys()].sort()).toEqual([...new Set(day1.map(({ sha256 }) => INPUTS + sha256))].sort());
      expect(new Set(pointersDuringUpload)).toEqual(new Set([null]));

      await rm(dirOf('runner-a'), { recursive: true });
      addLateForm4(f);
      f.requested.length = 0;
      r2.requests.length = 0;
      pointersDuringUpload.length = 0;
      const second = await runIn('runner-b');
      expect(second).toMatchObject({ status: 'success', error: null });
      expect(second.releaseId).not.toBe(first.releaseId);
      expect(f.requested.map(({ url }) => url)).toEqual([INDEX_Q4, form4Url(FORM4_B)]);
      expect(await currentId()).toBe(second.releaseId);

      const day2 = (await manifest(second.releaseId!)).inputs;
      expect(day2).toEqual(expect.arrayContaining(day1));
      const added = day2.filter(({ path }) => !day1.some((input) => input.path === path));
      expect(added.map(({ path }) => path)).toEqual([expect.stringMatching(/^raw\/form4\/form4-daily-/)]);
      expect(r2.count('GET', INPUTS)).toBe(day1.length);
      expect(r2.requests.filter((request) => request.startsWith('PUT '))).toEqual(added.map(({ sha256 }) => `PUT ${INPUTS}${sha256}`));
      expect(pointersDuringUpload).toEqual([first.releaseId]);
      for (const { sha256, bytes } of day2) expect(r2.objects.get(INPUTS + sha256)?.body).toHaveLength(bytes);
    });
  }, 15_000);

  it('keeps the pointer on the last release when an upload fails, and publishes once R2 recovers', async () => {
    await withRunners(async ({ f, r2, dirOf, runIn, currentId }) => {
      const first = await runIn('runner-a');
      expect(first.status).toBe('success');
      const objects = new Set(r2.objects.keys());

      addLateForm4(f);
      r2.intercept = async (method) => (method === 'PUT' ? new Response(null, { status: 500 }) : undefined);
      expect(await runIn('runner-b')).toMatchObject({
        status: 'failed', stage: 'build', releaseId: first.releaseId, error: expect.stringContaining('upload release inputs to R2'),
      });
      expect(await currentId()).toBe(first.releaseId);
      expect((await remote.db!.query('SELECT release_id FROM activist_radar.releases')).rows).toEqual([{ release_id: first.releaseId }]);
      expect(new Set(r2.objects.keys())).toEqual(objects);
      expect(await readdir(join(dirOf('runner-b'), 'raw', 'form4'))).toHaveLength(1);

      r2.intercept = async () => undefined;
      const retried = await runIn('runner-c');
      expect(retried).toMatchObject({ status: 'success', error: null });
      expect(await currentId()).toBe(retried.releaseId);
      expect(retried.releaseId).not.toBe(first.releaseId);
      expect(r2.objects.size).toBe(objects.size + 1);
    });
  }, 15_000);

  it('restores validated extractions on a new runner after a budget stop, and pays only for the rest', async () => {
    await withRunners(async ({ f, r2, runIn, currentId, manifest }) => {
      const accession = '0001517137-26-000004';
      f.routes.set(INDEX_Q4, index(initial13dRow, `1517137|Seed|SCHEDULE 13D|2026-11-13|edgar/data/1517137/${accession}.txt`));
      f.routes.set(buildFilingIndexUrl(SEED, accession), 'Accepted</div><div class="info">2026-11-13 16:31:00');
      f.routes.set(buildFilingDocumentUrl(SEED, accession, 'primary_doc.xml'), schedule13dXml.replace('320193', '320194'));
      const newInvoker = () => vi.fn(async ({ user }: { user: string }) => ({
        parsedOutput: { catalysts: [{ catalystType: 'other_stated_plan', actionStance: 'proposing', summary: 'Stated plan.', paragraphIds: [/^\[([^\]]+)\] /m.exec(user)?.[1]] }] },
        refusalReason: null,
      }));
      const flags = ['--extract', '--max-campaigns', '1'];

      const invokerA = newInvoker();
      expect(await runIn('runner-a', flags, { modelInvoker: invokerA })).toMatchObject({
        status: 'failed', stage: 'extract', releaseId: null, error: expect.stringContaining('budget'),
      });
      expect(invokerA).toHaveBeenCalledOnce();
      expect([...r2.objects.keys()]).toEqual([expect.stringContaining(RETRY_CACHE)]);

      const invokerB = newInvoker();
      const published = await runIn('runner-b', flags, { modelInvoker: invokerB });
      expect(published).toMatchObject({ status: 'success', error: null });
      expect(invokerB).toHaveBeenCalledOnce();
      expect(invokerB.mock.calls[0]![0].user).not.toBe(invokerA.mock.calls[0]![0].user);
      expect(await currentId()).toBe(published.releaseId);
      const sidecars = (await manifest(published.releaseId!)).inputs.filter(({ kind }) => kind === 'extraction');
      expect(sidecars).toHaveLength(2);
      for (const { sha256 } of sidecars) expect(r2.objects.has(INPUTS + sha256)).toBe(true);

      // An unchanged follow-up run with --extract does not re-upload already-published extractions to retry-cache.
      r2.requests.length = 0;
      const invokerC = newInvoker();
      expect(await runIn('runner-c', flags, { modelInvoker: invokerC })).toMatchObject({
        status: 'success', releaseId: published.releaseId,
      });
      expect(invokerC).not.toHaveBeenCalled();
      expect(r2.requests.filter((req) => req.startsWith('PUT ') && req.includes(RETRY_CACHE))).toEqual([]);
    });
  }, 15_000);

  it('fails at config before contacting the SEC when a retained input is missing from or corrupt in R2', async () => {
    await withRunners(async ({ f, r2, runIn, currentId, manifest }) => {
      const first = await runIn('runner-a');
      const [input] = (await manifest(first.releaseId!)).inputs;
      const key = INPUTS + input!.sha256;
      const object = r2.objects.get(key)!;
      f.requested.length = 0;
      for (const damage of [
        () => r2.objects.delete(key),
        () => r2.objects.set(key, { ...object, body: Buffer.from('corrupt') }),
      ]) {
        damage();
        expect(await runIn('runner-b')).toMatchObject({
          status: 'failed', stage: 'config', releaseId: first.releaseId, error: 'Could not hydrate retained release inputs from R2.',
        });
      }
      expect(f.requested).toEqual([]);
      expect(await currentId()).toBe(first.releaseId);
    });
  }, 15_000);

  it('uploads retained local inputs (including displaced rollback targets) when a release published without R2 moves to it', async () => {
    await withRunners(async ({ f, r2, runIn, manifest, dirOf }) => {
      const local = await runIn('runner-a', [], { r2Store: undefined });
      expect(local.status).toBe('success');
      expect(r2.requests).toEqual([]);
      const priorManifest = await manifest(local.releaseId!);
      // Replace the 13F archive during migration to R2, then roll back and verify an empty runner can hydrate the prior archive.
      f.setToday('2026-11-23');
      f.routes.set(ARCHIVE, archive('Updated Seed Capital'));
      const migrated = await runIn('runner-a');
      expect(migrated.status).toBe('success');
      for (const { sha256 } of (await manifest(migrated.releaseId!)).inputs) expect(r2.objects.has(INPUTS + sha256)).toBe(true);
      for (const { sha256 } of priorManifest.inputs) expect(r2.objects.has(INPUTS + sha256)).toBe(true);
      expect(await rollbackSnapshot({
        dataDir: dirOf('runner-a'),
        databaseUrl: REMOTE_URL,
        expectedCurrent: migrated.releaseId!,
        targetReleaseId: local.releaseId!,
      })).toMatchObject({ status: 'rolled_back', releaseId: local.releaseId });
      f.routes.set(ARCHIVE, archive());
      expect(await runIn('runner-b')).toMatchObject({ status: 'success' });
    });
  }, 15_000);

  it('rejects partial R2 configuration before touching the disk or the SEC, without printing values', async () => {
    const f = await fixture();
    const result = await runRefresh(f.args, {
      ...f.runtime, env: { ...f.runtime.env, R2_BUCKET: 'private-bucket', R2_SECRET_ACCESS_KEY: 'very-secret-value' },
    });
    expect(result).toMatchObject({
      status: 'failed', stage: 'config', releaseId: null, error: expect.stringMatching(/R2_ACCESS_KEY_ID.*R2_ENDPOINT or R2_ACCOUNT_ID/),
    });
    expect(JSON.stringify(result)).not.toMatch(/very-secret-value|private-bucket/);
    expect(f.requested).toEqual([]);
    expect(await readdir(f.dir)).toEqual([]);
  });
});

describe('sample cutover', () => {
  it('keeps the sample when no EDGAR filing was ingested', async () => {
    const f = await fixture();
    await buildSampleDemoRelease(f.dir);
    const sample = await readCurrentPointer(f.releases);
    f.routes.set(INDEX_Q4, index(initial13dRow.replace('SCHEDULE 13D', '10-K')));
    f.statuses.set(ARCHIVE, 404);
    expect(await f.run('--replace-sample')).toMatchObject({
      status: 'failed', stage: 'build', releaseId: sample!.releaseId, error: expect.stringContaining('sample release was kept'),
    });
    expect(await readCurrentPointer(f.releases)).toEqual(sample);
    f.statuses.clear();
    expect(await f.run('--replace-sample')).toMatchObject({ status: 'success' });
  }, 15_000);

  it('keeps the sample when a peer-only 13F archive yields zero seed filings and no daily filings exist', async () => {
    const f = await fixture();
    await buildSampleDemoRelease(f.dir);
    const sample = await readCurrentPointer(f.releases);
    const PEER = '0001900099';
    const PEER_ACC = '0001900099-26-000001';
    const table = (header: string, row: string) => Buffer.from(`${header.replaceAll('|', '\t')}\n${row.replaceAll('|', '\t')}\n`);
    f.routes.set(INDEX_Q4, index(initial13dRow.replace('SCHEDULE 13D', '10-K')));
    f.routes.set(INDEX_Q3, index(initial13fRow.replace('13F-HR', '10-K')));
    f.routes.set(ARCHIVE, buildZip([
      { name: 'SUBMISSION.tsv', method: 8, data: table('ACCESSION_NUMBER|FILING_DATE|SUBMISSIONTYPE|CIK|PERIODOFREPORT', `${PEER_ACC}|13-AUG-2026|13F-HR|${PEER}|30-JUN-2026`) },
      { name: 'COVERPAGE.tsv', method: 8, data: table('ACCESSION_NUMBER|FILINGMANAGER_NAME|REPORTTYPE', `${PEER_ACC}|Peer Capital LLC|13F HOLDINGS REPORT`) },
      { name: 'SUMMARYPAGE.tsv', method: 0, data: table('ACCESSION_NUMBER|TABLEENTRYTOTAL|TABLEVALUETOTAL', `${PEER_ACC}|1|1000`) },
      { name: 'INFOTABLE.tsv', method: 8, data: table('ACCESSION_NUMBER|INFOTABLE_SK|NAMEOFISSUER|TITLEOFCLASS|CUSIP|VALUE|SSHPRNAMT|SSHPRNAMTTYPE', `${PEER_ACC}|1|Example Corp|COM|000111222|1000|100|SH`) },
    ]));
    expect(await f.run('--replace-sample')).toMatchObject({
      status: 'failed', stage: 'build', releaseId: sample!.releaseId, error: expect.stringContaining('sample release was kept'),
    });
    expect(await readCurrentPointer(f.releases)).toEqual(sample);
  }, 15_000);

  it('keeps the sample when retention drops the only archive that was ingested', async () => {
    const f = await fixture();
    await buildSampleDemoRelease(f.dir);
    const sample = await readCurrentPointer(f.releases);
    f.routes.set(INDEX_Q4, index(initial13dRow.replace('SCHEDULE 13D', '10-K')));
    f.routes.set(buildQuarterlyMasterIdxUrl(2026, 1), index('1517137|Seed|10-K|2026-03-10|edgar/data/1517137/0001517137-26-000098.txt'));
    f.routes.set(buildForm13fBulkZipUrl(2026, 2), archive('Q2 Seed Capital', '15-MAY-2026', '31-MAR-2026'));
    f.statuses.set(ARCHIVE, 503);
    const run = (...flags: string[]) => runRefresh(
      ['--data-dir', f.dir, '--from-date', '2026-11-10', '--from-quarter', '2026-Q2', '--replace-sample', ...flags], f.runtime);
    expect(await run('--retain-13f-quarters', '1')).toMatchObject({
      status: 'failed', stage: 'build', releaseId: sample!.releaseId, warnings: [expect.stringContaining('2026-Q3 skipped')],
    });
    expect(await readCurrentPointer(f.releases)).toEqual(sample);
    const kept = await run();
    expect(kept.status).toBe('success');
    expect((await manifestOf(f.releases, kept.releaseId!)).inputs.filter(isForm13fInput)).toHaveLength(1);
  }, 15_000);

  it('replaces an active sample with a clean EDGAR release only when asked', async () => {
    const f = await fixture();
    await buildSampleDemoRelease(f.dir);
    const sample = await readCurrentPointer(f.releases);
    const sampleManifest = await manifestOf(f.releases, sample!.releaseId);
    expect(sampleManifest.sourceMode).toBe('sample_fixtures');
    await expect(verifyRetainedManifest(f.dir, f.releases, sample!.releaseId)).rejects.toThrow('Invalid active release');

    const bootstrapping = { ...f.runtime, env: { ...f.runtime.env, ACTIVIST_BOOTSTRAP_SAMPLE: 'true' } };
    expect(await runRefresh([...f.args, '--replace-sample'], bootstrapping)).toMatchObject({ status: 'failed', stage: 'config' });
    const legacy = join(f.dir, 'raw/13d/phase1-campaigns.json');
    await mkdir(dirname(legacy), { recursive: true });
    await writeFile(legacy, '[]');
    expect(await f.run('--replace-sample')).toMatchObject({ status: 'failed', stage: 'config', error: expect.stringContaining('sample-free') });
    await rm(legacy);
    expect(f.requested).toEqual([]);

    const cutover = await f.run('--replace-sample');
    expect(cutover).toMatchObject({ status: 'success', stage: 'complete' });
    expect(await readCurrentPointer(f.releases)).toMatchObject({ releaseId: cutover.releaseId });
    const manifest = await manifestOf(f.releases, cutover.releaseId!);
    expect(manifest.sourceMode).toBe('edgar_release');
    const sampleInputs = new Set(sampleManifest.inputs.flatMap(({ path, sha256 }) => [path, sha256]));
    expect(manifest.inputs.filter(({ path, sha256 }) => sampleInputs.has(path) || sampleInputs.has(sha256))).toEqual([]);
    expect(await sql(f.releases, `SELECT accession FROM activist_radar.campaign_filings_13d WHERE release_id = '${cutover.releaseId}'`))
      .toEqual([{ accession: ACCESSION_13D }]);

    // Leaving the opt-in enabled is harmless once the release is EDGAR data.
    const env = { ...f.runtime.env, ACTIVIST_REPLACE_SAMPLE: 'true' };
    expect(await runRefresh(f.args, { ...f.runtime, env })).toEqual(cutover);
  }, 15_000);
});

describe('poison filings', () => {
  it('skips a filing on its third failure while healthy filings publish, and does not request it again', async () => {
    const f = await fixture();
    f.routes.set(INDEX_Q4, index(initial13dRow, form4Row(FORM4_A), form4Row(FORM4_B)));
    f.statuses.set(form4Url(FORM4_B), 404);
    for (const count of [1, 2]) {
      const failed = await f.run();
      expect(failed).toMatchObject({ status: 'failed', stage: 'form4', releaseId: null });
      expect(failed.warnings).toBeUndefined();
      expect(await poisonRows(f.releases)).toEqual([{ accession: FORM4_B, failure_count: count, skipped_at: null }]);
    }
    const warnings = [`Skipped poison form4 filing ${FORM4_B} after 3 failures: SEC returned HTTP 404.`];
    const third = await f.run();
    expect(third).toMatchObject({ status: 'success', warnings });
    expect(await poisonRows(f.releases)).toEqual([{ accession: FORM4_B, failure_count: 3, skipped_at: '2026-11-16T12:00:00.000Z' }]);
    expect((await f.checkpoint(third.releaseId!))?.seen['2026-11-13']).toEqual({ '13d': [ACCESSION_13D], form4: [FORM4_A] });
    const bundle = (await manifestOf(f.releases, third.releaseId!)).inputs.find(({ path }) => path.startsWith('raw/form4/'))!;
    expect(JSON.parse(await readFile(join(f.dir, bundle.path), 'utf8'))).toMatchObject([{ accession: FORM4_A }]);

    f.requested.length = 0;
    expect(await f.run()).toMatchObject({ status: 'success', releaseId: third.releaseId, warnings });
    expect(f.requested.map(({ url }) => url)).toEqual([INDEX_Q4]);
  }, 15_000);

  it('skips a lone malformed Form 4 on its third failure', async () => {
    const f = await fixture();
    f.routes.set(form4Url(FORM4_A), '<XML>not a Form 4</XML>');
    expect(await f.run()).toMatchObject({ status: 'failed', stage: 'form4' });
    expect(await f.run()).toMatchObject({ status: 'failed', stage: 'form4' });
    const warnings = [`Skipped poison form4 filing ${FORM4_A} after 3 failures: No <ownershipDocument> element found`];
    const third = await f.run();
    expect(third).toMatchObject({ status: 'success', warnings });
    f.requested.length = 0;
    expect(await f.run()).toMatchObject({ status: 'success', releaseId: third.releaseId, warnings });
    expect(f.requested.map(({ url }) => url)).toEqual([INDEX_Q4]);
  });

  it('counts malformed 13D filings, and forgets a filing that recovers before the threshold', async () => {
    const f = await fixture();
    f.routes.set(XML_13D, 'not a filing');
    expect(await f.run()).toMatchObject({ status: 'failed', stage: '13d' });
    expect(await f.run()).toMatchObject({ status: 'failed', stage: '13d' });
    expect(await poisonRows(f.releases)).toEqual([{ accession: ACCESSION_13D, failure_count: 2, skipped_at: null }]);
    f.routes.set(XML_13D, schedule13dXml);
    const recovered = await f.run();
    expect(recovered.status).toBe('success');
    expect(recovered.warnings).toBeUndefined();
    expect(await poisonRows(f.releases)).toEqual([]);
  });

  type Fixture = Awaited<ReturnType<typeof fixture>>;
  it.each<[string, (f: Fixture, url: string) => void]>([
    ['returns HTTP 503', (f, url) => f.statuses.set(url, 503)],
    ['returns HTTP 429', (f, url) => f.statuses.set(url, 429)],
    ['returns HTTP 403', (f, url) => f.statuses.set(url, 403)],
    ['returns HTTP 206', (f, url) => f.statuses.set(url, 206)],
    ['fails with an unrecognized transport error', (f, url) => f.routes.delete(url)],
    ['returns a truncated HTTP 200', (f, url) => {
      f.routes.set(url, form4Xml.slice(0, 80));
      f.headers.set(url, { 'content-length': String(Buffer.byteLength(form4Xml)) });
    }],
  ])('never skips a lone filing that %s, and holds the window for it', async (_label, breakFiling) => {
    const f = await fixture();
    const first = await f.run();
    f.routes.set(INDEX_Q4, index(initial13dRow, form4Row(FORM4_A), form4Row(FORM4_B)));
    breakFiling(f, form4Url(FORM4_B));
    for (const day of ['17', '18', '19', '20']) {
      f.setToday(`2026-11-${day}`);
      expect(await f.run()).toMatchObject({ status: 'failed', stage: 'form4', releaseId: first.releaseId });
    }
    expect(await poisonRows(f.releases)).toEqual([]);
    expect(await f.checkpoint(first.releaseId!)).toMatchObject({ throughDate: '2026-11-15' });
    f.statuses.clear();
    f.headers.clear();
    f.routes.set(form4Url(FORM4_B), form4Xml);
    const recovered = await f.run();
    expect(recovered.status).toBe('success');
    expect((await f.checkpoint(recovered.releaseId!))?.seen['2026-11-13']?.form4).toContain(FORM4_B);
  }, 15_000);

  it.each([['index page', INDEX_13D], ['XML', XML_13D]])('never skips a 13D whose %s is truncated', async (_label, url) => {
    const f = await fixture();
    f.routes.set(url, '<cut');
    f.headers.set(url, { 'content-length': '9999' });
    for (let attempt = 0; attempt < 4; attempt++) expect(await f.run()).toMatchObject({ status: 'failed', stage: '13d', releaseId: null });
    expect(await poisonRows(f.releases)).toEqual([]);
  });

  it('blames only permanent statuses and parse errors on the filing', async () => {
    const f = await fixture();
    const classify = async (outcome: unknown) => {
      const fetcher = SecFetcher.fromEnv(f.runtime.env, f.runtime.sec);
      vi.spyOn(fetcher, 'fetch').mockImplementation(async (url) => {
        if (url === INDEX_Q4) return new Response(index(form4Row(FORM4_A)));
        if (typeof outcome === 'string') return new Response(outcome);
        throw outcome;
      });
      return (await ingestForm4Filings({ dataDir: f.dir, fetcher, indexUrls: [INDEX_Q4] })).failures[0];
    };
    const http = (status: number) => new SecHttpError('https://www.sec.gov/x', status, 1);
    for (const error of [
      http(429), http(500), http(503), http(403), new IncompleteSecResponseError('partial'), new DOMException('slow', 'TimeoutError'),
      new TypeError('fetch failed'), Object.assign(new Error('system'), { code: 'ENOSPC' }), new Error('never seen before'),
    ]) expect(await classify(error), String(error)).toMatchObject({ accession: FORM4_A, message: expect.any(String), retryable: true });
    for (const outcome of [http(400), http(404), http(410), http(422), 'no document here', '<XML><ownershipDocument></ownershipDocument></XML>']) {
      expect(await classify(outcome), String(outcome)).toMatchObject({ retryable: false });
    }
    expect(await classify(http(404))).toMatchObject({ httpStatus: 404 });
  });
});

describe('bounded history retention', () => {
  const SHA = 'a'.repeat(64);
  const bundlePath = (id: string) => `raw/13f/form13f-refresh-${id.toLowerCase().replace('-', '')}-${SHA}.json`;
  const quarters = ['2025-Q1', '2025-Q2', '2025-Q3', '2025-Q4', '2026-Q1', '2026-Q2', '2026-Q3'];
  const checkpointWith = (ids: string[]) => ({
    version: 1 as const, seedHash: SHA, activeAiProfile: null, firstDate: '2026-01-01', throughDate: '2026-11-15', seen: {},
    firstQuarter: ids[0]!, throughQuarter: ids.at(-1)!,
    archives: Object.fromEntries(ids.map((id) => [id, { sha256: SHA, checkedOn: '2026-11-15', bundlePath: bundlePath(id) }])),
  });
  const manifestWith = (paths: string[]) => ReleaseManifestSchema.parse({
    releaseId: 'retention-base', builtAt: '2026-11-15T00:00:00.000Z', schemaVersion: 'phase4.0', sourceMode: 'edgar_release',
    activeAiProfile: null, inputs: paths.map((path) => ({ path, kind: 'raw', sha256: SHA, bytes: 2 })),
    stats: { watchlistCount: 0, withheldCount: 0, filingCount: 0 },
  });

  it('keeps the newest five 13F quarters and moves coverage forward so pruned ones are not due again', async () => {
    const checkpoint = { ...checkpointWith(quarters), pendingArchiveRetries: ['2025-Q1', '2026-Q3'] };
    const manual = `raw/13f/form13f-bulk-2024q4-${SHA}.json`;
    const selected = await selectRefreshInputs('unused', [], manifestWith([manual, ...quarters.map(bundlePath)]), checkpoint);
    expect([...selected.keys()]).toEqual([manual, ...quarters.slice(2).map(bundlePath)]);

    const cutoff = archiveCutoff([], checkpoint, 5);
    expect(cutoff).toBe('2025-Q3');
    pruneCheckpointArchives(checkpoint, cutoff);
    expect(Object.keys(checkpoint.archives)).toEqual(quarters.slice(2));
    expect(checkpoint).toMatchObject({ initialQuarter: '2025-Q1', firstQuarter: '2025-Q3', pendingArchiveRetries: ['2026-Q3'] });
    expect(archiveWindow({ ...checkpoint, pendingArchiveRetries: [] }, '2026-11-16', undefined, 2).due).toEqual([]);
    const unchanged = structuredClone(checkpoint);
    pruneCheckpointArchives(checkpoint, archiveCutoff([], checkpoint, 5));
    expect(checkpoint).toEqual(unchanged);
  });

  it('keeps good bundles inside the window when a recovered checkpoint knows only a newer archive', async () => {
    const active = ['2025-Q4', '2026-Q1', '2026-Q2'];
    const checkpoint = checkpointWith(['2026-Q3']);
    const manifest = manifestWith(active.map(bundlePath));
    const select = async () => [...(await selectRefreshInputs('unused', [], manifest, checkpoint)).keys()];
    expect(await select()).toEqual(active.map(bundlePath));
    // Quarters awaiting a retry hold a place in the window: six known quarters evict only the oldest.
    const pending = { ...checkpoint, pendingArchiveRetries: ['2025-Q2', '2025-Q3'] };
    expect(archiveCutoff(active.map(bundlePath), pending, 5)).toBe('2025-Q3');
    pruneCheckpointArchives(pending, '2025-Q3');
    expect(pending).toMatchObject({ firstQuarter: '2026-Q3', pendingArchiveRetries: ['2025-Q3'] });
    expect(pending).not.toHaveProperty('initialQuarter');
  });

  it('prunes only daily Form 4 bundles whose latest filing is past the cutoff', async () => {
    const f = await fixture();
    const daily = (letter: string) => `raw/form4/form4-daily-${letter.repeat(64)}.json`;
    const filing = (filingDate: string) => makeFiling({ accession: `0001900001-26-${filingDate.slice(5).replace('-', '')}00`, filingDate, owners: [CEO], lines: [] });
    // 180 days before 2026-11-15 is 2026-05-19.
    const files: Record<string, string> = {
      [daily('a')]: JSON.stringify([filing('2026-05-17'), filing('2026-05-18')]),
      [daily('b')]: JSON.stringify([filing('2026-05-19')]),
      [daily('c')]: JSON.stringify([filing('2026-01-01'), filing('2026-11-01')]),
      [daily('d')]: '{unreadable',
      [daily('e')]: JSON.stringify([filing('2026-01-01'), {}]),
      'raw/form4/manual.json': JSON.stringify([filing('2020-01-01')]),
    };
    await mkdir(join(f.dir, 'raw/form4'), { recursive: true });
    for (const [path, contents] of Object.entries(files)) await writeFile(join(f.dir, path), contents);
    const paths = [...Object.keys(files), daily('f')];
    const checkpoint = checkpointWith(['2026-Q3']);
    const select = async (days?: number) => [...(await selectRefreshInputs('unused', [], manifestWith(paths), checkpoint,
      { dataDir: f.dir, maxRetainedForm4Days: days })).keys()];
    expect(await select()).toEqual(paths.slice(1));
    expect(await select(181)).toEqual(paths);
  });

  it('keeps expired bundles that an amendment in a kept bundle still depends on', async () => {
    const f = await fixture();
    const daily = (letter: string) => `raw/form4/form4-daily-${letter.repeat(64)}.json`;
    const note = [{ id: 'F1', text: 'This amendment corrects the share count originally reported.' }];
    const line = (shares: number, code = 'P') => [{ date: '2026-05-15', shares, price: 10, code, fn: ['F1'] }];
    const original = (accession: string, filingDate: string, issuerCik: string) => makeFiling({
      accession, filingDate, issuerCik, owners: [CEO], lines: line(100) });
    const amendment = (accession: string, filingDate: string, dateOfOrigSub: string, issuerCik: string, code?: string) => makeFiling({
      accession, filingDate, dateOfOrigSub, issuerCik, formType: '4/A', owners: [CEO], lines: line(200, code), footnotes: note });
    const [X, Y, Z] = ['0001900001', '0001900002', '0001900003'] as const;
    const retained: Record<string, Form4FilingInput[]> = {
      // Needed by the kept 4/A, and itself amends a filing in the next bundle.
      [daily('a')]: [original('0001900001-26-000001', '2026-05-18', X), amendment('0001900001-26-000002', '2026-05-18', '2026-05-12', Y)],
      [daily('b')]: [original('0001900001-26-000003', '2026-05-12', Y)],
      // Same dates and issuer, but another owner set; and an amendment with no reconciled line.
      [daily('c')]: [{ ...original('0001900001-26-000004', '2026-05-18', X), reportingOwners: [CFO] }],
      [daily('d')]: [original('0001900001-26-000005', '2026-05-11', Z)],
      [daily('e')]: [amendment('0001900001-26-000006', '2026-05-20', '2026-05-18', X), amendment('0001900001-26-000007', '2026-05-20', '2026-05-11', Z, 'M')],
      // Only the newly staged amendment needs this one.
      [daily('f')]: [original('0001900001-26-000008', '2026-05-10', Z)],
    };
    const stagedPath = `raw/form4/form4-daily-${'0'.repeat(64)}.json`;
    const staged = [amendment('0001900001-26-000009', '2026-11-14', '2026-05-10', Z)];
    const stage = join(f.dir, 'stage');
    for (const [root, path, filings] of [
      ...Object.entries(retained).map(([path, filings]) => [f.dir, path, filings] as const), [stage, stagedPath, staged] as const,
    ]) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), JSON.stringify(filings));
    }
    const selected = await selectRefreshInputs(stage, [stagedPath], manifestWith(Object.keys(retained)), checkpointWith(['2026-Q3']), { dataDir: f.dir });
    expect([...selected.keys()]).toEqual([daily('a'), daily('b'), daily('e'), daily('f'), stagedPath]);

    const all = { ...retained, [stagedPath]: staged };
    const { records } = reconcileForm4Amendments([...selected.keys()].flatMap((path) => all[path]!));
    expect(records.map(({ action, targetLineId }) => ({ action, targetLineId }))).toEqual([
      { action: 'correct', targetLineId: '0001900001-26-000003:ND:1' },
      { action: 'correct', targetLineId: '0001900001-26-000001:ND:1' },
      { action: 'correct', targetLineId: '0001900001-26-000008:ND:1' },
    ]);
  });

  it('publishes when only the retention setting changes, then settles', async () => {
    const f = await fixture();
    await f.run();
    f.setToday('2026-12-17');
    const base = await f.run('--max-days', '31');
    expect(base.status).toBe('success');
    const form4Inputs = async (id: string) => (await manifestOf(f.releases, id)).inputs.filter(({ path }) => path.startsWith('raw/form4/'));
    expect(await form4Inputs(base.releaseId!)).toHaveLength(1);
    expect(await f.run('--max-days', '31')).toEqual(base);
    const pruned = await f.run('--max-days', '31', '--retain-form4-days', '31');
    expect(pruned.status).toBe('success');
    expect(pruned.releaseId).not.toBe(base.releaseId);
    expect(await form4Inputs(pruned.releaseId!)).toEqual([]);
    expect(await f.run('--max-days', '31', '--retain-form4-days', '31')).toEqual(pruned);
  }, 15_000);

  it('applies the retention flags to a published release and accepts the original --from-quarter afterwards', async () => {
    const f = await fixture();
    const ARCHIVE_Q2 = buildForm13fBulkZipUrl(2026, 2);
    f.routes.set(buildQuarterlyMasterIdxUrl(2026, 1), index('1517137|Seed|10-K|2026-03-10|edgar/data/1517137/0001517137-26-000098.txt'));
    f.routes.set(ARCHIVE_Q2, archive('Q2 Seed Capital', '15-MAY-2026', '31-MAR-2026'));
    const run = (...flags: string[]) => runRefresh(
      ['--data-dir', f.dir, '--from-date', '2026-11-10', '--from-quarter', '2026-Q2', ...flags], f.runtime);
    expect(await run('--retain-form4-days', '30')).toMatchObject({ status: 'failed', stage: 'config' });
    const both = await run();
    expect((await manifestOf(f.releases, both.releaseId!)).inputs.filter(isForm13fInput)).toHaveLength(2);

    const pruned = await run('--retain-13f-quarters', '1');
    expect(pruned.status).toBe('success');
    expect(await f.checkpoint(pruned.releaseId!)).toMatchObject({ initialQuarter: '2026-Q2', firstQuarter: '2026-Q3', throughQuarter: '2026-Q3' });
    const archives = (await manifestOf(f.releases, pruned.releaseId!)).inputs.filter(isForm13fInput);
    expect(archives).toMatchObject([{ path: expect.stringContaining('form13f-refresh-2026q3-') }]);

    f.requested.length = 0;
    expect(await run('--retain-13f-quarters', '1')).toEqual(pruned);
    expect(f.requested.map(({ url }) => url)).toEqual([INDEX_Q4]);
  }, 15_000);
});
