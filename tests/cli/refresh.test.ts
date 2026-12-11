import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { REFRESH_STATUS_FILE, runRefresh } from '../../src/cli/refresh.ts';
import { cleanAttempt, promoteAttempt } from '../../src/cli/refresh-files.ts';
import { scheduleInterval } from '../../src/cli/refresh-schedule.ts';
import { readCheckpoint } from '../../src/cli/refresh-state.ts';
import { isForm13fInput, MANIFEST_FILE, mergeForm13fBundles, readCurrentPointer, releasesDirFor } from '../../src/db/builder.ts';
import { ReleaseManifestSchema } from '../../src/shared/contracts.ts';
import { acquireBuildLock } from '../../src/db/lock.ts';
import {
  buildCompanyTickersUrl, buildFilingDocumentUrl, buildFilingIndexUrl, buildForm13fBulkZipUrl,
  buildQuarterlyMasterIdxUrl, buildSubmissionsUrl,
} from '../../src/sec/edgar-index.ts';
import { buildZip } from '../ingest/form4/helpers.ts';

const INDEX_Q3 = buildQuarterlyMasterIdxUrl(2026, 3);
const INDEX_Q4 = buildQuarterlyMasterIdxUrl(2026, 4);
const ARCHIVE = buildForm13fBulkZipUrl(2026, 3);
const SEED = '0001517137';
const ACCESSION_13D = '0001517137-26-000001';
const ACCESSION_13F = '0001517137-26-000002';
const INDEX_13D = buildFilingIndexUrl(SEED, ACCESSION_13D);
const XML_13D = buildFilingDocumentUrl(SEED, ACCESSION_13D, 'primary_doc.xml');
const FORM4_A = '0001900001-26-000001';
const FORM4_B = '0001900001-26-000002';
const form4Path = (accession: string) => `edgar/data/1900001/${accession}.txt`;
const form4Url = (accession: string) => `https://www.sec.gov/Archives/${form4Path(accession)}`;
const form4Row = (accession: string) => `1900001|Example Corp|4|2026-11-13|${form4Path(accession)}`;
const index = (...rows: string[]) => ['CIK|Company Name|Form Type|Date Filed|Filename', '-----', ...rows].join('\n');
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

function archive(managerName = 'Seed Capital') {
  const table = (header: string, cells: string) => Buffer.from(`${header.replaceAll('|', '\t')}\n${cells.replaceAll('|', '\t')}\n`);
  return buildZip([
    { name: 'SUBMISSION.tsv', method: 8, data: table('ACCESSION_NUMBER|FILING_DATE|SUBMISSIONTYPE|CIK|PERIODOFREPORT', `${ACCESSION_13F}|14-AUG-2026|13F-HR|${SEED}|30-JUN-2026`) },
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
  const requested: Array<{ url: string; at: number }> = [];
  let inFlight = 0;
  let peak = 0;
  const routes = new Map<string, string | Buffer>([
    [INDEX_Q4, index(initial13dRow, form4Row(FORM4_A), form4Row(FORM4_A))],
    [INDEX_Q3, index(`1517137|Seed|13F-HR|2026-08-14|edgar/data/1517137/${ACCESSION_13F}.txt`)],
    [INDEX_13D, 'Accepted</div><div class="info">2026-11-13 16:30:00'],
    [XML_13D, schedule13dXml],
    [form4Url(FORM4_A), form4Xml],
    [form4Url(FORM4_B), form4Xml],
    [ARCHIVE, archive()],
    [buildSubmissionsUrl(SEED), JSON.stringify({ filings: { recent: { accessionNumber: [], acceptanceDateTime: [] } } })],
    [buildCompanyTickersUrl(), '{}'],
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
    return new Response(typeof contents === 'string' ? contents : Uint8Array.from(contents));
  };
  const runtime = {
    env,
    now: () => new Date(`${today}T12:00:00.000Z`),
    sec: { now: () => elapsed, sleep: async (ms: number) => { elapsed += ms; }, fetchImpl: fakeFetch, maxRetries: 0 },
  };
  return {
    args, dir, releases, statusPath, routes, statuses, runtime, requested,
    peak: () => peak,
    setToday: (day: string) => { today = day; },
    checkpoint: async (release: string) => readCheckpoint(join(releases, release)),
    run: (...flags: string[]) => runRefresh([...args, ...flags], runtime),
  };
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
      expect.stringMatching(/^raw\/13f\/zz-refresh-/),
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

  it('keeps the last good release when archive enrichment or snapshot publication fails', async () => {
    const f = await fixture();
    const first = await f.run();
    expect(first.status).toBe('success');
    const checkpoint = await f.checkpoint(first.releaseId!);
    f.setToday('2026-11-23');
    f.routes.set(ARCHIVE, archive('Updated Seed Capital'));
    f.statuses.set(buildSubmissionsUrl(SEED), 403);
    f.routes.set(INDEX_Q4, index(initial13dRow, form4Row(FORM4_A), form4Row(FORM4_B)));
    const failedArchive = await f.run();
    expect(failedArchive).toMatchObject({ status: 'failed', stage: '13f', releaseId: first.releaseId });
    expect(await f.checkpoint(first.releaseId!)).toEqual(checkpoint);
    f.statuses.clear();
    await writeFile(join(f.dir, 'raw/13d/bad-bundle.json'), '{ bad json');
    expect(await f.run()).toMatchObject({ status: 'failed', stage: 'build', releaseId: first.releaseId });
    expect(await readCurrentPointer(f.releases)).toMatchObject({ releaseId: first.releaseId });
    expect(await readdir(join(f.dir, 'raw', 'form4'))).toHaveLength(1);
    expect((await readdir(join(f.dir, 'raw', '13f'))).filter((file) => file.startsWith('zz-refresh-'))).toHaveLength(1);
    await rm(join(f.dir, 'raw/13d/bad-bundle.json'));
    const retried = await f.run();
    expect(retried.status).toBe('success');
    expect(await f.checkpoint(retried.releaseId!)).toMatchObject({ archives: { '2026-Q3': { checkedOn: '2026-11-23' } } });
    const manifest = ReleaseManifestSchema.parse(JSON.parse(await readFile(join(f.releases, retried.releaseId!, MANIFEST_FILE), 'utf8')));
    const raw = await Promise.all(manifest.inputs.filter(isForm13fInput).map(async ({ path }) => [path, await readFile(join(f.dir, path))] as const));
    expect(raw).toHaveLength(2);
    expect(mergeForm13fBundles(manifest.inputs, new Map(raw)).filings).toMatchObject([{
      accessionNumber: ACCESSION_13F, managerName: 'Updated Seed Capital',
    }]);

    f.setToday('2026-11-30');
    f.requested.length = 0;
    const unchanged = await f.run();
    expect(unchanged.status).toBe('success');
    expect(f.requested.map(({ url }) => url)).toEqual([INDEX_Q4, ARCHIVE]);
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
    expect(await f.run()).toMatchObject({ status: 'failed', stage: '13d', releaseId: null, error: 'SEC returned an invalid master index.' });
    expect(await readCurrentPointer(f.releases)).toBeNull();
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
    await promoteAttempt(stage, f.dir, 'refresh-00000000-0000-0000-0000-000000000000', [newPath, existingPath]);
    expect(await readFile(join(f.dir, newPath), 'utf8')).toBe('new');
    await cleanAttempt(stage, f.dir, null);
    expect(await readdir(join(f.dir, 'raw/form4'))).toEqual(['existing.json']);
    expect(await readFile(join(f.dir, existingPath), 'utf8')).toBe('existing');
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

  it('leaves the schedule disabled by default and accepts only bounded intervals', () => {
    expect(scheduleInterval(undefined)).toBeNull();
    expect(scheduleInterval('')).toBeNull();
    expect(scheduleInterval('1440')).toBe(86_400_000);
    for (const bad of ['0', '-1', '0.5', '10081', '1e3']) expect(() => scheduleInterval(bad)).toThrow();
  });
});
