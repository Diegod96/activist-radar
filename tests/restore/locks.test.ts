/**
 * The writer over a "remote" fixture database whose lock session dies. One in-memory PGlite stands behind the `pg` API,
 * as in tests/db/lock-loss.test.ts, so this proves lock order and fencing but not contention between real sessions.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { admitBaseline, proposePublication, reconcilePublication, restoreProtectedReads } from '../../src/db/publication.ts';
import { createWorld, expected, WORLD_TIMEOUT_MS, type World } from './world.ts';

const REFRESH = 'activist_radar:refresh';
const BUILD = 'activist_radar:build';
const databaseUrl = 'postgres://fixture@localhost:5432/ar_fixture';

const remote = vi.hoisted(() => ({
  run: null as null | ((sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>),
  /** Lock names in the order they were taken. */
  taken: [] as string[],
  sessions: new Map<string, () => Promise<void>>(),
}));

vi.mock('pg', () => {
  class Client {
    ended = false;
    on() { return this; }
    async connect() {}
    async end() { this.ended = true; }
    async query(sql: string, params?: unknown[]) {
      if (this.ended) throw new Error('Client has encountered a connection error and is not queryable');
      if (sql.includes('pg_try_advisory_lock(')) {
        const name = String(params![0]);
        remote.taken.push(name);
        remote.sessions.set(name, async () => {
          await remote.run!('SELECT pg_advisory_unlock(hashtext($1))', [name]);
          this.ended = true;
        });
      }
      return remote.run!(sql, params);
    }
  }
  class Pool {
    on() { return this; }
    async connect() { return { query: (sql: string, params?: unknown[]) => remote.run!(sql, params), release() {} }; }
    async end() {}
  }
  return { Client, Pool };
});

let w: World;
let target: World['target'];
beforeEach(async () => {
  w = await createWorld();
  remote.run = async (sql, params) => ({ rows: params?.length ? await w.query(sql, params) : await w.query(sql) });
  target = { ...w.target, databaseUrl };
}, WORLD_TIMEOUT_MS);
afterEach(() => {
  remote.taken.length = 0;
  remote.sessions.clear();
});

it('takes the refresh lock, then the build lock', async () => {
  await admitBaseline(target, w.writer, { current: 'fixture-a', previous: 'fixture-p' });
  expect(remote.taken).toEqual([REFRESH, BUILD]);
});

it.each([REFRESH, BUILD])('applies nothing after %s is lost, and the next writer finishes the journaled step', async (name) => {
  const { append } = w.journal;
  const stale = { ...w.writer, journal: { ...w.journal, append: async (...args: Parameters<typeof append>) => {
    await append(...args);
    await remote.sessions.get(name)!();
  } } };
  await expect(admitBaseline(target, stale, { current: 'fixture-a', previous: 'fixture-p' })).rejects.toMatchObject({ name: 'BuildLockLostError' });
  expect((await w.pairs()).served).toBeNull();
  expect(await w.journal.headGeneration()).toBe(1);

  await reconcilePublication(target, w.writer);
  expect((await w.pairs()).served).toBe('fixture-a/fixture-p@0');
  await restoreProtectedReads(target, w.writer);
  await expect(proposePublication(target, await w.intent('publish', expected.b.ref))).resolves.toMatchObject({ state: 'proposed' });
});
