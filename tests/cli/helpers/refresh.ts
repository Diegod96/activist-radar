/** Shared fixtures for the refresh tests: a temp data dir, a fake clock and offline SEC routes. */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, onTestFinished } from 'vitest';
import { REFRESH_STATUS_FILE, runRefresh } from '../../../src/cli/refresh.ts';
import { promoteAttempt } from '../../../src/cli/refresh-files.ts';
import { readCheckpoint } from '../../../src/cli/refresh-state.ts';
import { readReleaseManifest, releasesDirFor } from '../../../src/db/builder.ts';
import { acquireBuildLock } from '../../../src/db/lock.ts';
import { openDatabase } from '../../../src/db/pg-client.ts';
import {
  buildCompanyTickersUrl, buildFilingDocumentUrl, buildFilingIndexUrl, buildForm13fBulkZipUrl,
  buildQuarterlyMasterIdxUrl, buildSubmissionsUrl,
} from '../../../src/sec/edgar-index.ts';
import { buildZip } from '../../ingest/form4/helpers.ts';

export const INDEX_Q2 = buildQuarterlyMasterIdxUrl(2026, 2);
export const INDEX_Q3 = buildQuarterlyMasterIdxUrl(2026, 3);
export const INDEX_Q4 = buildQuarterlyMasterIdxUrl(2026, 4);
export const ARCHIVE = buildForm13fBulkZipUrl(2026, 3);
export const INTERRUPTED_ID = 'refresh-00000000-0000-0000-0000-000000000000';
export const SEED = '0001517137';
export const ACCESSION_13D = '0001517137-26-000001';
export const ACCESSION_13F = '0001517137-26-000002';
export const ACCESSION_13F_Q2 = '0001517137-26-000009';
export const INDEX_13D = buildFilingIndexUrl(SEED, ACCESSION_13D);
export const XML_13D = buildFilingDocumentUrl(SEED, ACCESSION_13D, 'primary_doc.xml');
export const FORM4_A = '0001900001-26-000001';
export const FORM4_B = '0001900001-26-000002';
const form4Path = (accession: string) => `edgar/data/1900001/${accession}.txt`;
export const form4Url = (accession: string) => `https://www.sec.gov/Archives/${form4Path(accession)}`;
export const form4Row = (accession: string) => `1900001|Example Corp|4|2026-11-13|${form4Path(accession)}`;
export const index = (...rows: string[]) => ['CIK|Company Name|Form Type|Date Filed|Filename', '-----', ...rows].join('\n') + '\n';
const initial13fQ2Row = `1517137|Seed|10-K|2026-06-10|edgar/data/1517137/0001517137-26-000099.txt`;
export const initial13fRow = `1517137|Seed|13F-HR|2026-08-14|edgar/data/1517137/${ACCESSION_13F}.txt`;
export const initial13dRow = `1517137|Seed|SCHEDULE 13D|2026-11-13|edgar/data/1517137/${ACCESSION_13D}.txt`;
export const schedule13dXml = `<edgarSubmission>
  <headerData><submissionType>SCHEDULE 13D</submissionType></headerData>
  <formData><coverPageHeader><issuerInfo><issuerCIK>320193</issuerCIK><issuerName>Example Corp</issuerName></issuerInfo></coverPageHeader>
  <reportingPersons><reportingPersonInfo><reportingPersonCIK>${SEED}</reportingPersonCIK><reportingPersonName>Starboard Value LP</reportingPersonName></reportingPersonInfo></reportingPersons>
  <items1To7><item4><transactionPurpose>The reporting person intends to discuss strategic alternatives with the board.</transactionPurpose></item4></items1To7></formData>
</edgarSubmission>`;
export const form4Xml = `<SEC-HEADER><ACCEPTANCE-DATETIME>20261113161500</SEC-HEADER>
<XML><ownershipDocument><documentType>4</documentType><aff10b5One>0</aff10b5One>
<issuer><issuerCik>0001900001</issuerCik><issuerName>Example Corp</issuerName><issuerTradingSymbol>EXM</issuerTradingSymbol></issuer>
<reportingOwner><reportingOwnerId><rptOwnerCik>0001910001</rptOwnerCik><rptOwnerName>TEST OFFICER</rptOwnerName></reportingOwnerId>
<reportingOwnerRelationship><isOfficer>1</isOfficer><officerTitle>CEO</officerTitle></reportingOwnerRelationship></reportingOwner>
</ownershipDocument></XML>`;

export function archive(managerName = 'Seed Capital', filingDate = '14-AUG-2026', periodOfReport = '30-JUN-2026') {
  const table = (header: string, cells: string) => Buffer.from(`${header.replaceAll('|', '\t')}\n${cells.replaceAll('|', '\t')}\n`);
  return buildZip([
    { name: 'SUBMISSION.tsv', method: 8, data: table('ACCESSION_NUMBER|FILING_DATE|SUBMISSIONTYPE|CIK|PERIODOFREPORT', `${ACCESSION_13F}|${filingDate}|13F-HR|${SEED}|${periodOfReport}`) },
    { name: 'COVERPAGE.tsv', method: 8, data: table('ACCESSION_NUMBER|FILINGMANAGER_NAME|REPORTTYPE', `${ACCESSION_13F}|${managerName}|13F HOLDINGS REPORT`) },
    { name: 'SUMMARYPAGE.tsv', method: 0, data: table('ACCESSION_NUMBER|TABLEENTRYTOTAL|TABLEVALUETOTAL', `${ACCESSION_13F}|1|1000`) },
    { name: 'INFOTABLE.tsv', method: 8, data: table('ACCESSION_NUMBER|INFOTABLE_SK|NAMEOFISSUER|TITLEOFCLASS|CUSIP|VALUE|SSHPRNAMT|SSHPRNAMTTYPE', `${ACCESSION_13F}|1|Example Corp|COM|000111222|1000|100|SH`) },
  ]);
}

/**
 * Each refresh run opens and closes the PGlite database 6 to 8 times, which is most of its time here. `keepDatabaseOpen`
 * makes a test's runs share one open database. Tests about recovery, locks or reopening must not use it.
 */
export async function fixture({ keepDatabaseOpen = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'activist-refresh-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const releases = releasesDirFor(dir);
  if (keepDatabaseOpen) {
    const db = await openDatabase({ releasesDir: releases });
    onTestFinished(() => db.close());
  }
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

export async function sql<T extends Record<string, unknown>>(releasesDir: string, text: string): Promise<T[]> {
  const db = await openDatabase({ releasesDir });
  try {
    return await db.withConnection((conn) => conn.query<T>(text));
  } finally {
    await db.close();
  }
}

export const poisonRows = (releasesDir: string) => sql<{ accession: string; failure_count: number; skipped_at: string | null }>(
  releasesDir, 'SELECT accession, failure_count, skipped_at FROM activist_radar.refresh_poison_filings ORDER BY accession',
);

export async function manifestOf(releasesDir: string, releaseId: string) {
  return (await readReleaseManifest(releasesDir, releaseId))!;
}

export async function stageInput(dataDir: string, path: string, contents: string): Promise<string> {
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
