import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runRefresh } from '../../src/cli/refresh.ts';
import { reconcileForm4Amendments } from '../../src/ingest/form4/reconciler.ts';
import { archiveCutoff, selectRefreshInputs } from '../../src/cli/refresh-inputs.ts';
import { archiveWindow, pruneCheckpointArchives } from '../../src/cli/refresh-state.ts';
import { isForm13fInput } from '../../src/db/builder.ts';
import { ReleaseManifestSchema, type Form4FilingInput } from '../../src/shared/contracts.ts';
import { buildForm13fBulkZipUrl, buildQuarterlyMasterIdxUrl } from '../../src/sec/edgar-index.ts';
import { CEO, CFO, makeFiling } from '../ingest/form4/helpers.ts';
import { INDEX_Q4, index, archive, fixture, manifestOf } from './helpers/refresh.ts';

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
    const f = await fixture({ keepDatabaseOpen: true });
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
    const f = await fixture({ keepDatabaseOpen: true });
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
