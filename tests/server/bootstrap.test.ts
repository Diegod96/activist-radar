import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CURRENT_POINTER_FILE, readCurrentPointer, releasesDirFor } from '../../src/db/builder.ts';
import { SnapshotManager } from '../../src/db/snapshot-manager.ts';
import { maybeBootstrapSampleRelease } from '../../src/server/index.ts';

const dirs: string[] = [];
async function tempDataDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ar-bootstrap-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('maybeBootstrapSampleRelease', () => {
  it.each([{}, { ACTIVIST_BOOTSTRAP_SAMPLE: 'false' }])('is a no-op when not opted in (%o)', async (env) => {
    const dataDir = await tempDataDir();
    expect(await maybeBootstrapSampleRelease(dataDir, env)).toBe(false);
    expect(await readdir(dataDir)).toEqual([]);
  });

  it('seeds a readable release when empty and never overwrites it', async () => {
    const dataDir = await tempDataDir();
    const env = { ACTIVIST_BOOTSTRAP_SAMPLE: 'true' };
    expect(await maybeBootstrapSampleRelease(dataDir, env)).toBe(true);

    const releasesDir = releasesDirFor(dataDir);
    const pointer = await readCurrentPointer(releasesDir);
    expect(pointer).not.toBeNull();
    const manager = new SnapshotManager({ releasesDir, pollIntervalMs: 60_000 });
    try {
      await manager.start();
      expect(manager.getCurrentInfo()?.releaseId).toBe(pointer?.releaseId);
    } finally {
      await manager.close();
    }
    const pointerFile = join(releasesDir, CURRENT_POINTER_FILE);
    const before = (await stat(pointerFile)).mtimeMs;

    expect(await maybeBootstrapSampleRelease(dataDir, env)).toBe(false);
    expect(await readCurrentPointer(releasesDir)).toEqual(pointer);
    expect((await stat(pointerFile)).mtimeMs).toBe(before);
  }, 60_000);
});
