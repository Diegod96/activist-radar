/**
 * A remote publish whose advisory-lock session dies. One in-memory PGlite stands behind the `pg` API, so
 * every connection is really one database session: `endLockSession` fails a lock client the way
 * `pg_terminate_backend` does, and exclusion between sessions is only checked by statement order.
 */
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runRefresh } from '../../src/cli/refresh.ts';
import { buildRelease, pruneUnprotectedReleases, readCurrentPointer, releasesDirFor } from '../../src/db/builder.ts';
import { acquireBuildLock } from '../../src/db/lock.ts';
import { openDatabase } from '../../src/db/pg-client.ts';
import { rollbackSnapshot } from '../../src/db/refresh-operations.ts';
import { fixture } from '../cli/helpers/refresh.ts';
import { fixtureBuild, writeFixtureFiles } from '../restore/fixture.ts';
import { createWorld, expected, WORLD_TIMEOUT_MS } from '../restore/world.ts';

const BUILD = 'activist_radar:build';
const REFRESH = 'activist_radar:refresh';
const remote = vi.hoisted(() => ({
  db: null as null | Pick<import('@electric-sql/pglite').PGlite, 'query' | 'exec' | 'close'>,
  /** Live lock sessions by lock name. */
  sessions: new Map<string, () => Promise<void>>(),
  /** Lock names in the order they were taken. */
  taken: [] as string[],
  /** Runs after each statement on a pooled connection. */
  afterStatement: (async () => undefined) as (sql: string) => Promise<void>,
}));

vi.mock('pg', () => {
  const run = async (sql: string, params?: unknown[]) => {
    if (params?.length) return remote.db!.query(sql, params);
    return (await remote.db!.exec(sql)).at(-1) ?? { rows: [] };
  };
  class Client {
    onError: (error: Error) => void = () => undefined;
    ended = false;
    on(event: string, listener: (error: Error) => void) {
      if (event === 'error') this.onError = listener;
      return this;
    }
    async connect() {}
    async end() { this.ended = true; }
    async query(sql: string, params?: unknown[]) {
      if (this.ended) throw new Error('Client has encountered a connection error and is not queryable');
      const name = String(params?.[0]);
      if (sql.includes('pg_try_advisory_lock(')) {
        remote.taken.push(name);
        remote.sessions.set(name, async () => {
          await run('SELECT pg_advisory_unlock(hashtext($1))', [name]);
          this.ended = true;
          this.onError(new Error('terminating connection due to administrator command'));
        });
      }
      return run(sql, params);
    }
  }
  class Pool {
    on() { return this; }
    async connect() {
      return {
        async query(sql: string, params?: unknown[]) {
          const result = await run(sql, params);
          await remote.afterStatement(sql);
          return result;
        },
        release() {},
      };
    }
    async end() {}
  }
  return { Client, Pool };
});

const databaseUrl = 'postgres://user:secret@pooler.example.test:5432/postgres';
/** Does nothing when the job never took that lock, so the job then succeeds where it must fail. */
const endLockSession = async (name: string) => remote.sessions.get(name)?.();
/** Ends the lock session once, right after the first pooled statement that contains `text`. */
function endLockSessionAfter(text: string, name: string): void {
  remote.afterStatement = async (sql) => {
    if (!sql.includes(text)) return;
    remote.afterStatement = async () => undefined;
    await endLockSession(name);
  };
}

let dataDir: string;
const pointer = () => readCurrentPointer(releasesDirFor(dataDir), { databaseUrl });
const releaseIds = async () => (await remote.db!.query<{ release_id: string }>(
  'SELECT release_id FROM activist_radar.releases ORDER BY release_id')).rows.map((row) => row.release_id);

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'ar-lock-loss-'));
  const { PGlite } = await import('@electric-sql/pglite');
  remote.db = await PGlite.create();
  const setup = await openDatabase({ databaseUrl });
  await setup.ensureSchema();
  await setup.close();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(async () => {
  remote.afterStatement = async () => undefined;
  remote.sessions.clear();
  remote.taken.length = 0;
  await remote.db!.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe('a publish that loses its advisory lock', () => {
  it.each([
    ['before the publish transaction', { onLockAcquired: () => endLockSession(BUILD) }],
    ['during the publish transaction', { onBeforeCommit: () => endLockSession(BUILD) }],
  ])('keeps the old release live when the lock is lost %s', async (_label, hooks) => {
    await buildRelease({ dataDir, databaseUrl, releaseId: 'rel-1' });
    const before = await pointer();
    await expect(buildRelease({ dataDir, databaseUrl, releaseId: 'rel-2', ...hooks }))
      .rejects.toMatchObject({ name: 'BuildLockLostError' });
    expect(await pointer()).toEqual(before);
    expect(await releaseIds()).toEqual(['rel-1']);
    // Nothing stays reserved or locked: the same ID publishes on retry.
    await buildRelease({ dataDir, databaseUrl, releaseId: 'rel-2' });
    expect(await pointer()).toMatchObject({ releaseId: 'rel-2', previousReleaseId: 'rel-1' });
  });

  it('reports a committed publish as published when the lock is lost just after COMMIT', async () => {
    await buildRelease({ dataDir, databaseUrl, releaseId: 'rel-1' });
    endLockSessionAfter('COMMIT', BUILD);
    await expect(buildRelease({ dataDir, databaseUrl, releaseId: 'rel-2' })).resolves.toMatchObject({ releaseId: 'rel-2' });
    expect(await pointer()).toMatchObject({ releaseId: 'rel-2', previousReleaseId: 'rel-1' });
  });

  it('fails a refresh whose refresh lock is lost and publishes on the next run', async () => {
    const f = await fixture();
    const runtime = { ...f.runtime, env: { ...f.runtime.env, DIRECT_URL: databaseUrl } };
    endLockSessionAfter('INSERT INTO activist_radar.releases', REFRESH);
    expect(await runRefresh(f.args, runtime)).toMatchObject({
      status: 'failed', stage: 'build', releaseId: null, error: expect.stringContaining('lock was lost'),
    });
    expect(await releaseIds()).toEqual([]);
    expect(await runRefresh(f.args, runtime)).toMatchObject({ status: 'success' });
  });

  it.each([BUILD, REFRESH])('blocks a rollback that loses %s', async (name) => {
    await buildRelease({ dataDir, databaseUrl, releaseId: 'rel-1' });
    await buildRelease({ dataDir, databaseUrl, releaseId: 'rel-2' });
    const before = await pointer();
    const rollback = () => rollbackSnapshot({ dataDir, databaseUrl, expectedCurrent: 'rel-2', targetReleaseId: 'rel-1' });
    endLockSessionAfter('FROM activist_radar.overview_items', name);
    expect(await rollback()).toMatchObject({ status: 'blocked', stage: 'lock' });
    expect(await pointer()).toEqual(before);
    expect(await rollback()).toMatchObject({ status: 'rolled_back', releaseId: 'rel-1' });
  });

  it.each([BUILD, REFRESH])('prunes nothing after losing %s', async (name) => {
    await buildRelease({ dataDir, databaseUrl, releaseId: 'rel-1' });
    await buildRelease({ dataDir, databaseUrl, releaseId: 'rel-2' });
    await rollbackSnapshot({ dataDir, databaseUrl, expectedCurrent: 'rel-2', targetReleaseId: 'rel-1' });
    const target = { releasesDir: releasesDirFor(dataDir), databaseUrl };
    endLockSessionAfter('BEGIN', name);
    await expect(pruneUnprotectedReleases(target)).rejects.toMatchObject({ name: 'BuildLockLostError' });
    expect(await releaseIds()).toEqual(['rel-1', 'rel-2']);
    expect(await pruneUnprotectedReleases(target)).toEqual({ removedDb: ['rel-2'], removedDisk: ['rel-2'] });
    expect(await releaseIds()).toEqual(['rel-1']);
  });

  it('keeps the directory of a publisher that takes over during cleanup, and still reports success', async () => {
    const releasesDir = releasesDirFor(dataDir);
    for (const releaseId of ['rel-1', 'rel-2']) await buildRelease({ dataDir, databaseUrl, releaseId });
    let commits = 0;
    remote.afterStatement = async (sql) => {
      // The second COMMIT is the cleanup. Its lock dies and another process publishes at once.
      if (sql !== 'COMMIT' || ++commits !== 2) return;
      await endLockSession(BUILD);
      await remote.db!.query("INSERT INTO activist_radar.release_reservations (release_id) VALUES ('rel-other')");
      await mkdir(join(releasesDir, 'rel-other'));
    };
    await expect(buildRelease({ dataDir, databaseUrl, releaseId: 'rel-3' })).resolves.toMatchObject({ releaseId: 'rel-3' });
    expect(commits).toBe(2);
    expect((await readdir(releasesDir)).filter((name) => name.startsWith('rel-')).sort()).toEqual(['rel-2', 'rel-3', 'rel-other']);
  });

  it('skips cleanup when the lock is lost just after COMMIT', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (const releaseId of ['rel-1', 'rel-2']) await buildRelease({ dataDir, databaseUrl, releaseId });
    endLockSessionAfter('COMMIT', BUILD);
    await buildRelease({ dataDir, databaseUrl, releaseId: 'rel-3' });
    expect(await releaseIds()).toEqual(['rel-1', 'rel-2', 'rel-3']);
    expect(await readdir(releasesDirFor(dataDir))).toEqual(expect.arrayContaining(['rel-1', 'rel-2', 'rel-3']));
  });

  it('frees the database even when the local release directory cannot be read', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (const releaseId of ['rel-1', 'rel-2']) await buildRelease({ dataDir, databaseUrl, releaseId });
    await rollbackSnapshot({ dataDir, databaseUrl, expectedCurrent: 'rel-2', targetReleaseId: 'rel-1' });
    const notADirectory = join(dataDir, 'file');
    await writeFile(notADirectory, '');
    expect(await pruneUnprotectedReleases({ releasesDir: notADirectory, databaseUrl })).toEqual({ removedDb: ['rel-2'], removedDisk: [] });
    expect(await releaseIds()).toEqual(['rel-1']);
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('ENOTDIR'));
  });

  it('prunes without a row lock that an emergency denial would wait for', async () => {
    await buildRelease({ dataDir, databaseUrl, releaseId: 'rel-1' });
    let locks: unknown[] | undefined;
    remote.afterStatement = async (sql) => {
      if (!sql.startsWith('DELETE FROM activist_radar.releases')) return;
      locks = (await remote.db!.query(`SELECT mode FROM pg_locks WHERE relation = 'activist_radar.publication_control'::REGCLASS
        AND mode <> 'AccessShareLock'`)).rows;
    };
    await pruneUnprotectedReleases({ releasesDir: releasesDirFor(dataDir), databaseUrl });
    expect(locks).toEqual([]);
  });
});

/** A fixture world behind the `pg` API. */
async function remoteWorld() {
  const w = await createWorld();
  await remote.db!.close();
  remote.db = {
    query: async (sql: string, params?: unknown[]) => ({ rows: await w.query(sql, params), fields: [] }),
    exec: async (sql: string) => [{ rows: await w.query(sql), fields: [] }],
    close: async () => undefined,
  } as unknown as typeof remote.db;
  return { w, job: { dataDir: w.dataDir, databaseUrl: 'postgres://fixture@localhost:5432/ar_fixture' } };
}

it('sends no write to the database for a job whose reservation does not fit it', async () => {
  const { w, job } = await remoteWorld();
  await writeFixtureFiles(w.dataDir, 'b');
  const writes: string[] = [];
  remote.afterStatement = async (sql) => { if (/\b(INSERT|UPDATE|DELETE)\b/.test(sql)) writes.push(sql); };
  const refuse = async (reservation?: { intentSha256: string; sequence: number }) => {
    await expect(buildRelease({ ...fixtureBuild(w.dataDir, 'b'), ...job, reservation })).rejects.toMatchObject({ code: 'blocked' });
    expect(await rollbackSnapshot({ ...job, expectedCurrent: 'fixture-a', targetReleaseId: 'fixture-p', reservation }))
      .toMatchObject({ status: 'failed', stage: 'publication' });
  };
  const unknown = { intentSha256: '0'.repeat(64), sequence: 1 };
  await refuse(unknown);
  await w.admit();
  await refuse();
  await refuse(unknown);
  expect(writes).toEqual([]);
}, WORLD_TIMEOUT_MS);

describe('a protected build', () => {
  it.each([
    [REFRESH, 'itself'], [BUILD, 'itself'], [REFRESH, 'the caller'], [BUILD, 'the caller'],
  ])('publishes nothing after losing %s, with the refresh lock held by %s, and publishes on retry', async (name, holder) => {
    const { w, job } = await remoteWorld();
    await w.admit();
    const reservation = await w.reserve('publish', expected.b.ref);
    await writeFixtureFiles(w.dataDir, 'b');
    const build = async () => {
      const refreshLock = holder === 'itself' ? undefined
        : await acquireBuildLock(join(w.target.releasesDir, '.refresh'), { ...job, lockName: REFRESH });
      try {
        return await buildRelease({ ...fixtureBuild(w.dataDir, 'b', reservation), ...job, refreshLock });
      } finally {
        await refreshLock?.release();
      }
    };
    const before = await w.pairs();
    endLockSessionAfter('INSERT INTO activist_radar.releases', name);
    await expect(build()).rejects.toMatchObject({ name: 'BuildLockLostError' });
    expect(remote.taken.splice(0)).toEqual([REFRESH, BUILD]);
    expect([await w.pairs(), await w.pending()]).toMatchObject([before, { state: 'reserved' }]);
    expect(await w.query(`SELECT release_id FROM activist_radar.releases WHERE release_id = 'fixture-b'
      UNION ALL SELECT new_release_id FROM activist_radar.publication_outbox`)).toEqual([]);
    await build();
    expect((await w.pairs()).committed).toBe('fixture-b/fixture-a');
  }, WORLD_TIMEOUT_MS);
});

describe('a protected rollback of a damaged target', () => {
  it.each([BUILD, REFRESH].flatMap((name) => [
    { name, rows: 'healthy', and: 'nothing else' }, { name, rows: 'damaged', and: 'nothing else' },
    { name, rows: 'damaged', and: 'an unrelated denial' }, { name, rows: 'damaged', and: 'a storage outage' },
  ]))('checks the $rows rows after losing $name during the download, with $and', async ({ name, rows, and }) => {
    const { w, job } = await remoteWorld();
    await w.admit();
    const reservation = await w.reserve('rollback', expected.p.ref);
    const rollback = (verifyTarget: typeof w.objects.verifyRelease) =>
      rollbackSnapshot({ ...job, expectedCurrent: 'fixture-a', targetReleaseId: 'fixture-p', reservation, verifyTarget });
    const denials = async () => (await w.query('SELECT release_id FROM activist_radar.release_denials ORDER BY 1')).map((row) => row.release_id);
    const before = await w.pairs();
    const result = await rollback(async (release) => {
      const verified = await w.objects.verifyRelease(release);
      if (rows === 'damaged') {
        // Zod drops this key, so only the raw digest changes.
        await w.query('ALTER TABLE activist_radar.releases DISABLE TRIGGER USER');
        await w.query(`UPDATE activist_radar.releases SET manifest_json = manifest_json || '{"unknown":1}' WHERE release_id = 'fixture-p'`);
      }
      if (and === 'an unrelated denial') await w.query("SELECT activist_radar.publication_deny('fixture-x', 'Unrelated')");
      await endLockSession(name);
      if (and === 'a storage outage') throw new Error('Simulated outage');
      return verified;
    });
    expect(result).toMatchObject(rows === 'healthy' ? { status: 'blocked', stage: 'lock' }
      : { status: 'failed', stage: 'withdrawal', errorSummary: expect.stringContaining('fixture-p') });
    // The job wrote nothing after it lost the lock.
    expect([await w.pairs(), await w.frozen(), await w.guests()]).toEqual([before, null, ['fixture-a', 'fixture-p', 0]]);
    expect(await denials()).toEqual(and === 'an unrelated denial' ? ['fixture-x'] : []);
    if (and === 'an unrelated denial') return; // It ended the reservation, so a retry stops before the check.
    expect(await rollback(w.objects.verifyRelease)).toMatchObject(rows === 'healthy' ? { status: 'rolled_back' } : { status: 'invalid', stage: 'verification' });
    expect(await denials()).toEqual(rows === 'healthy' ? [] : ['fixture-p']);
  }, WORLD_TIMEOUT_MS);

  it.each([BUILD, REFRESH])('withdraws nothing after losing %s, says so, and withdraws on retry', async (name) => {
    const { w, job } = await remoteWorld();
    await w.admit();
    const reservation = await w.reserve('rollback', expected.p.ref);
    const rollback = (loseLock: boolean) => rollbackSnapshot({
      ...job, expectedCurrent: 'fixture-a', targetReleaseId: 'fixture-p', reservation,
      verifyTarget: async (release) => {
        await w.query('ALTER TABLE activist_radar.releases DISABLE TRIGGER USER');
        await w.query(`UPDATE activist_radar.releases SET manifest_json = manifest_json || '{"unknown":1}' WHERE release_id = 'fixture-p'`);
        if (loseLock) await endLockSession(name);
        return w.objects.verifyRelease(release);
      },
    });
    const before = await w.pairs();
    expect(await rollback(true)).toMatchObject({ status: 'failed', stage: 'withdrawal' });
    expect([await w.frozen(), await w.guests()]).toEqual([null, ['fixture-a', 'fixture-p', 0]]);
    expect(await rollback(false)).toMatchObject({ status: 'invalid', stage: 'verification' });
    expect(await w.guests()).toEqual(['fixture-a', null, 0]);
    expect(await w.frozen()).toContain('fixture-p');
    expect(await w.pairs()).toEqual(before);
  }, WORLD_TIMEOUT_MS);

  it.each([BUILD, REFRESH])('reports damage found after a refusal when %s is lost before the withdrawal', async (name) => {
    const { w, job } = await remoteWorld();
    await w.admit();
    const reservation = await w.reserve('rollback', expected.p.ref);
    const result = await rollbackSnapshot({
      ...job, expectedCurrent: 'fixture-a', targetReleaseId: 'fixture-p', reservation,
      verifyTarget: async (release) => {
        // Only the digest of all rows covers this, so the refusal of the ended reservation comes first.
        await w.query('ALTER TABLE activist_radar.overview_items DISABLE TRIGGER USER');
        await w.query("UPDATE activist_radar.overview_items SET headline = headline || 'x' WHERE release_id = 'fixture-p'");
        await w.query("SELECT activist_radar.publication_deny('fixture-x', 'Unrelated')");
        const verified = await w.objects.verifyRelease(release);
        // The next COMMIT ends the transaction that refuses the reservation.
        endLockSessionAfter('COMMIT', name);
        return verified;
      },
    });
    expect(result).toMatchObject({ status: 'failed', stage: 'withdrawal' });
    expect([await w.frozen(), await w.query("SELECT 1 FROM activist_radar.release_denials WHERE release_id = 'fixture-p'")]).toEqual([null, []]);
  }, WORLD_TIMEOUT_MS);
});
