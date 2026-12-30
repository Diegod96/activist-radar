import { mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runBuild } from '../../src/cli/build.ts';
import { runRefresh } from '../../src/cli/refresh.ts';
import { collectFiles } from '../../src/cli/refresh-files.ts';
import { admitBaseline, denyRelease, proposePublication } from '../../src/db/publication.ts';
import { sha256File } from '../../src/shared/hash.ts';
import { R2ObjectStore } from '../../src/storage/r2-sync.ts';
import { stageInput } from '../cli/helpers/refresh.ts';
import { createWorld, expected, WORLD_TIMEOUT_MS, type World } from './world.ts';

/** Left by an interrupted refresh. Cleanup removes both copies. */
const INTERRUPTED = 'raw/form4/interrupted.json';

let w: World;
const network = vi.fn<typeof fetch>();
beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  for (const name of ['DIRECT_URL', 'DATABASE_URL']) vi.stubEnv(name, '');
  network.mockReset().mockRejectedValue(new Error('No network in tests'));
  vi.stubGlobal('fetch', network);
  w = await createWorld();
}, WORLD_TIMEOUT_MS);

const refresh = (dataDir = w.dataDir) => runRefresh(['--data-dir', dataDir, '--seed-file', join(w.dataDir, 'config/seed-activists.json')], {
  env: { SEC_USER_AGENT: 'offline-fixture' },
  now: () => new Date('2026-12-24T12:00:00.000Z'),
  sec: { fetchImpl: network, maxRetries: 0 },
  r2Store: new R2ObjectStore({
    endpoint: 'https://fixture.invalid', bucket: 'fixture', prefix: 'fixture', accessKeyId: 'fixture', secretAccessKey: 'fixture',
  }, { fetchImpl: network, maxAttempts: 1 }),
});

/** Every file outside the database, and every row in it. */
async function everything() {
  const files = (await readdir(w.dataDir, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => !path.startsWith(join(w.target.releasesDir, 'pglite'))).sort();
  const tables = await w.query<{ name: string }>("SELECT tablename AS name FROM pg_tables WHERE schemaname = 'activist_radar' ORDER BY 1");
  const rows: unknown[] = [];
  for (const { name } of tables) {
    rows.push([name, await w.query(`SELECT md5(string_agg(t::TEXT, '|' ORDER BY t::TEXT)) AS digest FROM activist_radar.${name} t`)]);
  }
  return { files: await Promise.all(files.map(async (path) => [path, await sha256File(path)])), rows };
}

describe('refresh and build without a reservation', () => {
  it.each<[string, RegExp, () => Promise<unknown>]>([
    ['a free slot', /only accepts reserved/, () => w.admit()],
    ['a closed restore gate', /reads are closed/, () =>
      admitBaseline(w.target, w.writer, { current: 'fixture-a', previous: 'fixture-p' })],
    ['a proposed publication', /pending \(proposed\)/, async () => {
      await w.admit();
      await proposePublication(w.target, await w.intent('publish', expected.b.ref));
    }],
    ['a reserved publication', /pending \(reserved\)/, async () => { await w.admit(); await w.reserve('publish', expected.b.ref); }],
    ['a committed publication', /pending \(committed\)/, async () => { await w.admit(); await w.commitB(); }],
    ['a denied release', /fixture-a was denied/, async () => { await w.admit(); await denyRelease(w.target, 'fixture-a', 'Test'); }],
    ['frozen writes', /frozen: Test/, async () => { await w.admit(); await w.query("SELECT activist_radar.publication_freeze('Test')"); }],
    ['frozen writes and no baseline', /frozen: Test/, () => w.query("SELECT activist_radar.publication_freeze('Test')")],
  ])('changes nothing and calls nothing on %s', async (_label, reason, arrange) => {
    await arrange();
    await stageInput(w.dataDir, INTERRUPTED, '[]');
    const before = await everything();

    expect(await refresh()).toMatchObject({ status: 'failed', stage: 'lock', error: expect.stringMatching(reason) });
    expect(await runBuild(['--data-dir', w.dataDir])).toBe(1);
    expect(vi.mocked(console.error).mock.calls).toEqual([[expect.stringMatching(reason)]]);

    expect(await everything()).toEqual(before);
    expect(network).not.toHaveBeenCalled();
  });

  it('still runs on a database that never admitted a baseline, even with a denied release', async () => {
    await denyRelease(w.target, 'fixture-a', 'Test');
    const stageDir = await stageInput(w.dataDir, INTERRUPTED, '[]');
    expect(await refresh()).toMatchObject({ status: 'failed', stage: '13d' });
    expect(network).toHaveBeenCalled();
    expect([await collectFiles(stageDir, 'raw'), (await collectFiles(w.dataDir, 'raw')).includes(INTERRUPTED)]).toEqual([[], false]);
    expect(await runBuild(['--data-dir', w.dataDir, '--release-id', 'manual'])).toBe(0);
    expect(await w.pairs()).toMatchObject({ committed: 'manual/fixture-a' });
  });

  it('never puts a blank database in place of an incomplete one', async () => {
    const dataDir = join(w.dataDir, 'damaged');
    const database = join(dataDir, 'releases', 'pglite');
    await mkdir(join(database, 'base'), { recursive: true });
    expect(await refresh(dataDir)).toMatchObject({ status: 'failed', stage: 'lock', error: expect.stringMatching(/incomplete/) });
    expect(await runBuild(['--data-dir', dataDir])).toBe(1);
    expect(vi.mocked(console.error).mock.calls).toEqual([[expect.stringMatching(/incomplete/)]]);
    expect(await readdir(database)).toEqual(['base']);
    expect(network).not.toHaveBeenCalled();
  });
});
