import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { REFRESH_STATUS_FILE, runRefresh } from '../../src/cli/refresh.ts';
import { buildSampleDemoRelease } from '../../src/cli/export-demo.ts';
import { ingestForm4Filings } from '../../src/cli/ingest.ts';
import { SecFetcher } from '../../src/sec/fetcher.ts';
import { cleanAttempt, linkFiles, markPublicationIntent, promoteAttempt } from '../../src/cli/refresh-files.ts';
import { scheduleInterval } from '../../src/cli/refresh-schedule.ts';
import { selectRefreshInputs } from '../../src/cli/refresh-inputs.ts';
import { archiveWindow, contiguousThroughQuarter, readCheckpoint } from '../../src/cli/refresh-state.ts';
import { buildRelease, isCompanyTickersInput, isForm13fInput, MANIFEST_FILE, mergeForm13fBundles, readCurrentPointer, releasesDirFor } from '../../src/db/builder.ts';
import { sha256String } from '../../src/shared/hash.ts';
import { ReleaseManifestSchema } from '../../src/shared/contracts.ts';
import { acquireBuildLock } from '../../src/db/lock.ts';
import { rollbackSnapshot } from '../../src/db/refresh-operations.ts';
import { SnapshotManager } from '../../src/db/snapshot-manager.ts';
import {
  buildCompanyTickersUrl, buildFilingDocumentUrl, buildFilingIndexUrl, buildForm13fBulkZipUrl,
  buildQuarterlyMasterIdxUrl, buildSubmissionsUrl,
} from '../../src/sec/edgar-index.ts';
import { buildZip } from '../ingest/form4/helpers.ts';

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
