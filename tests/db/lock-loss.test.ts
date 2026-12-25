/**
 * A remote publish whose advisory-lock session dies. One in-memory PGlite stands behind the `pg` API, so
 * every connection is really one database session: `endLockSession` fails a lock client the way
 * `pg_terminate_backend` does, and exclusion between sessions is only checked by statement order.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runRefresh } from '../../src/cli/refresh.ts';
import { buildRelease, readCurrentPointer, releasesDirFor } from '../../src/db/builder.ts';
import { openDatabase } from '../../src/db/pg-client.ts';
import { rollbackSnapshot } from '../../src/db/refresh-operations.ts';
import { fixture } from '../cli/helpers/refresh.ts';

const BUILD = 'activist_radar:build';
const REFRESH = 'activist_radar:refresh';
const remote = vi.hoisted(() => ({
  db: null as null | import('@electric-sql/pglite').PGlite,
  /** Live lock sessions by lock name. */
  sessions: new Map<string, () => Promise<void>>(),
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
const endLockSession = (name: string) => remote.sessions.get(name)!();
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
});
