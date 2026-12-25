import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cleanAttempt } from '../../src/cli/refresh-files.ts';
import { REFRESH_CHECKPOINT_FILE } from '../../src/cli/refresh-state.ts';
import { buildRelease, readReleaseManifest } from '../../src/db/builder.ts';
import { INDEX_Q4, fixture, sql, manifestOf, stageInput } from './helpers/refresh.ts';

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
  }, 60_000);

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
  }, 60_000);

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
