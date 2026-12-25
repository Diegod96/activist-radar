import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runRefresh } from '../../src/cli/refresh.ts';
import { buildSampleDemoRelease } from '../../src/cli/export-demo.ts';
import { verifyRetainedManifest } from '../../src/cli/refresh-inputs.ts';
import { isForm13fInput, readCurrentPointer } from '../../src/db/builder.ts';
import { buildForm13fBulkZipUrl, buildQuarterlyMasterIdxUrl } from '../../src/sec/edgar-index.ts';
import { buildZip } from '../ingest/form4/helpers.ts';
import {
  INDEX_Q3, INDEX_Q4, ARCHIVE, ACCESSION_13D, index, initial13fRow, initial13dRow, archive, fixture, sql,
  manifestOf,
} from './helpers/refresh.ts';

describe('sample cutover', () => {
  it('keeps the sample when no EDGAR filing was ingested', async () => {
    const f = await fixture({ keepDatabaseOpen: true });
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
    const f = await fixture({ keepDatabaseOpen: true });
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
    const f = await fixture({ keepDatabaseOpen: true });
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
    const f = await fixture({ keepDatabaseOpen: true });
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
