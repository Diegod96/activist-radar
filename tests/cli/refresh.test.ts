import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { isForm13fInput, MANIFEST_FILE, mergeForm13fBundles, readCurrentPointer } from '../../src/db/builder.ts';
import { ReleaseManifestSchema } from '../../src/shared/contracts.ts';
import { acquireBuildLock } from '../../src/db/lock.ts';
import { buildSubmissionsUrl } from '../../src/sec/edgar-index.ts';
import { runRefresh } from '../../src/cli/refresh.ts';
import {
  INDEX_Q2, INDEX_Q3, INDEX_Q4, ARCHIVE, SEED, ACCESSION_13D, ACCESSION_13F, FORM4_A, FORM4_B, form4Url,
  form4Row, index, initial13fRow, initial13dRow, archive, fixture,
} from './helpers/refresh.ts';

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
  }, 60_000);

  it('spaces its requests by the real clock when it was given a clock but no transport', async () => {
    const f = await fixture();
    const starts: number[] = [];
    // Nothing leaves this process: the fixture answers in place of the network.
    vi.stubGlobal('fetch', (...request: Parameters<typeof fetch>) => { starts.push(performance.now()); return f.runtime.sec.fetchImpl(...request); });
    let elapsed = 0;
    const result = await runRefresh(f.args, { ...f.runtime, sec: { maxRetries: 0, now: () => (elapsed += 200) } });
    expect(result.status).toBe('success');
    expect(starts.length).toBeGreaterThan(5);
    expect(starts.slice(1).filter((start, i) => start - starts[i]! < 125)).toEqual([]);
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
    const f = await fixture({ keepDatabaseOpen: true });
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

  it('rejects cut-off rows, incomplete responses, and a seed amendment missing from an unchanged ZIP', async () => {
    const f = await fixture({ keepDatabaseOpen: true });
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
    const f = await fixture({ keepDatabaseOpen: true });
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
});
