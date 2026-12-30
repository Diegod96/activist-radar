import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildRelease, DatabaseCapacityError, readCurrentPointer, releasesDirFor } from '../../src/db/builder.ts';
import { acquireBuildLock, BuildLockHeldError, BuildLockLostError } from '../../src/db/lock.ts';
import { isHostedSupabaseUrl, openDatabase, resolveRefreshDatabaseUrl } from '../../src/db/pg-client.ts';

const pg = vi.hoisted(() => ({ acquired: true, fenced: false, reconnected: false, bytes: 0 }));
vi.mock('pg', () => ({
  // Answers every statement with nothing, except the size probe and the publication mode.
  Pool: class {
    on() { return this; }
    async connect() {
      return {
        query: async (sql: string) => ({
          rows: sql.includes('pg_database_size') ? [{ bytes: pg.bytes }] : sql.includes('publication_control') ? [{ legacy: true }] : [],
        }),
        release() {},
      };
    }
    async end() {}
  },
  Client: class {
    constructor({ connectionString }: { connectionString: string }) { new URL(connectionString); }
    on() { return this; }
    async connect() {}
    async end() {}
    async query(sql: string) {
      if (sql.includes('pg_locks')) return { rows: pg.reconnected ? [] : [{}] };
      return { rows: [{ acquired: sql.includes('pg_try_advisory_xact_lock') ? !pg.fenced : pg.acquired }] };
    }
  },
}));

const POOLER = 'postgres://postgres.ref:pw@aws-0-us-east-1.pooler.supabase.com';
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ar-lock-'));
  pg.acquired = true;
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('remote advisory build lock', () => {
  it('creates the lock directory on an empty disk and rejects a second holder', async () => {
    const refreshDir = join(dir, 'data', 'releases', '.refresh');
    const options = { databaseUrl: `${POOLER}:5432/postgres`, lockName: 'test:refresh' };
    const lock = await acquireBuildLock(refreshDir, options);
    expect((await stat(refreshDir)).isDirectory()).toBe(true);
    expect(await readdir(refreshDir)).toEqual([]);
    await expect(acquireBuildLock(refreshDir, options)).rejects.toBeInstanceOf(BuildLockHeldError);
    await lock.release();
    pg.acquired = false;
    await expect(acquireBuildLock(refreshDir, options)).rejects.toBeInstanceOf(BuildLockHeldError);
  });

  it('is refused while a commit fenced by a lost lock is still running', async () => {
    const options = { databaseUrl: `${POOLER}:5432/postgres` };
    pg.fenced = true;
    try {
      await expect(acquireBuildLock(dir, options)).rejects.toBeInstanceOf(BuildLockHeldError);
    } finally {
      pg.fenced = false;
    }
    await (await acquireBuildLock(dir, options)).release();
  });

  it('is lost when a pooler moved its session to another backend', async () => {
    const lock = await acquireBuildLock(dir, { databaseUrl: `${POOLER}:5432/postgres` });
    const conn = { query: async () => [], exec: async () => undefined };
    try {
      await lock.fence(conn);
      pg.reconnected = true;
      await expect(lock.fence(conn)).rejects.toBeInstanceOf(BuildLockLostError);
    } finally {
      pg.reconnected = false;
      await lock.release();
    }
  });

  it('does not hold the in-process lock after a malformed URL', async () => {
    await expect(acquireBuildLock(dir, { databaseUrl: 'postgres://[broken' })).rejects.toThrow(TypeError);
    const lock = await acquireBuildLock(dir, { databaseUrl: `${POOLER}:5432/postgres` });
    await lock.release();
  });

  it('does not need a writable disk', async () => {
    await writeFile(join(dir, 'blocked'), '');
    const lock = await acquireBuildLock(join(dir, 'blocked', 'releases'), { databaseUrl: `${POOLER}:5432/postgres` });
    await lock.release();
  });
});

describe('resolveRefreshDatabaseUrl', () => {
  it('uses DIRECT_URL, then a self-hosted DATABASE_URL, then local PGlite', () => {
    const session = `${POOLER}:5432/postgres?sslmode=require`;
    const selfHosted = 'postgresql://user@db.example.test/app';
    expect(resolveRefreshDatabaseUrl({ DIRECT_URL: session, DATABASE_URL: `${POOLER}:6543/postgres` })).toBe(session);
    expect(resolveRefreshDatabaseUrl({ DIRECT_URL: ' ', DATABASE_URL: selfHosted })).toBe(selfHosted);
    for (const url of ['postgres://[2001:db8::1]:5432/app', 'postgres://[::1]:5432/app', 'postgres://localhost:54322/app']) {
      expect(resolveRefreshDatabaseUrl({ DATABASE_URL: url })).toBe(url);
    }
    expect(resolveRefreshDatabaseUrl({ DIRECT_URL: '', DATABASE_URL: '' })).toBeUndefined();
    expect(resolveRefreshDatabaseUrl({})).toBeUndefined();
  });

  it.each([
    ['transaction port', ':6543/postgres'],
    ['another port', ':5433/postgres'],
    ['pgbouncer flag', ':5432/postgres?pgbouncer=true'],
    ['pgbouncer flag in another case', ':5432/postgres?PgBouncer=1'],
    ['port override', ':5432/postgres?port=6543'],
    ['duplicate port override', ':5432/postgres?port=5432&port=6543'],
    ['zero-padded port override', ':5432/postgres?port=06543'],
    ['zero-padded port', ':06543/postgres'],
    ['host override', ':5432/postgres?host=other.example.test'],
  ])('rejects a %s', (_label, suffix) => {
    expect(() => resolveRefreshDatabaseUrl({ DIRECT_URL: `${POOLER}${suffix}` })).toThrow(/^DIRECT_URL .*requires DIRECT_URL.*:5432/);
    expect(() => resolveRefreshDatabaseUrl({ DATABASE_URL: `postgres://u:pw@db.example.test${suffix}` })).toThrow(/^DATABASE_URL /);
  });

  it.each([
    'postgres://[2001:db8::1]:6543/app', 'postgres://[::1]:6543/app', 'postgres://user:hunter2@[host:5432/app',
    'mysql://user:hunter2@db.example.test:5432/app', 'user:hunter2@db.example.test', 'host=db.example.test password=hunter2',
  ])('rejects %s without repeating it', (url) => {
    let message = '';
    try { resolveRefreshDatabaseUrl({ DIRECT_URL: url }); } catch (error) { message = (error as Error).message; }
    expect(message).toMatch(/^DIRECT_URL /);
    expect(message).not.toContain('hunter2');
  });

  it.each(['postgres:///postgres', 'postgres://user@/postgres', 'postgres://db.foo.%73upabase.co/postgres'])('rejects the hidden host of %s', (url) => {
    for (const name of ['DIRECT_URL', 'DATABASE_URL']) {
      expect(() => resolveRefreshDatabaseUrl({ [name]: url, PGHOST: 'db.ref.supabase.co' })).toThrow(new RegExp(`^${name} `));
    }
  });

  it('requires DIRECT_URL for hosted Supabase and honors PGPORT', () => {
    for (const url of [`${POOLER}:5432/postgres`, 'postgres://postgres@db.ref.supabase.co/postgres', 'postgres://postgres@DB.REF.SUPABASE.CO./postgres']) {
      expect(() => resolveRefreshDatabaseUrl({ DATABASE_URL: url })).toThrow('DIRECT_URL is not set');
    }
    expect(() => resolveRefreshDatabaseUrl({ DIRECT_URL: `${POOLER}/postgres`, PGPORT: '6543' })).toThrow('must use port 5432');
  });
});

describe('isHostedSupabaseUrl', () => {
  const hosted = { PGHOST: 'db.ref.supabase.co' };
  it.each([
    [`${POOLER}:5432/postgres`, {}, true],
    ['postgres:///postgres', hosted, true],
    ['postgres://user@/postgres', hosted, true],
    ['postgres://user:pass@/?host=db.ref.supabase.co', {}, true],
    ['postgres://user:pass@/?host=db.foo.%73upabase.co', {}, true],
    ['postgres://db.foo.%73upabase.co/postgres', {}, true],
    ['postgres://db.example.test/postgres?host=db.ref.supabase.co', {}, true],
    ['postgres://db.example.test/postgres', hosted, false],
    ['postgres:///postgres', {}, false],
    ['postgres://supabase.co.example.test/postgres', {}, false],
    [undefined, hosted, false],
  ])('%s with %j is %s', (url, env, expected) => {
    expect(isHostedSupabaseUrl(url, env)).toBe(expected);
  });
});

describe('pre-publish database size guard', () => {
  it('applies the default cap to hosted Supabase only', async () => {
    pg.bytes = 421 * 1024 * 1024;
    const build = (databaseUrl: string, maxDatabaseSizeBytes?: number) => buildRelease({
      dataDir: dir, releaseId: 'large', databaseUrl, maxDatabaseSizeBytes });
    await expect(build(`${POOLER}:5432/postgres`)).rejects.toThrow('exceeds the 420 MB pre-publish limit');
    await expect(build('postgres://postgres@db.ref.supabase.co/postgres')).rejects.toBeInstanceOf(DatabaseCapacityError);
    await expect(build('postgres://postgres@db.foo.%73upabase.co/postgres')).rejects.toBeInstanceOf(DatabaseCapacityError);
    vi.stubEnv('PGHOST', 'db.ref.supabase.co');
    try {
      await expect(build('postgres:///postgres')).rejects.toBeInstanceOf(DatabaseCapacityError);
    } finally {
      vi.unstubAllEnvs();
    }
    const selfHosted = 'postgres://postgres@supabase.com.example.test/postgres';
    expect(await build(selfHosted)).toMatchObject({ releaseId: 'large' });
    await expect(build(selfHosted, 1024)).rejects.toBeInstanceOf(DatabaseCapacityError);
    expect(await build(`${POOLER}:5432/postgres`, 500 * 1024 * 1024)).toMatchObject({ releaseId: 'large' });
  });

  it('aborts before writing anything and leaves the release ID reusable', async () => {
    const releasesDir = releasesDirFor(dir);
    await buildRelease({ dataDir: dir, releaseId: 'fits' });
    const attempt = buildRelease({ dataDir: dir, releaseId: 'too-big', maxDatabaseSizeBytes: 1024 });
    await expect(attempt).rejects.toBeInstanceOf(DatabaseCapacityError);
    await expect(attempt).rejects.toThrow('pre-publish limit');
    expect(await readCurrentPointer(releasesDir)).toMatchObject({ releaseId: 'fits' });
    const db = await openDatabase({ releasesDir });
    try {
      expect(await db.withConnection((conn) => conn.query('SELECT release_id FROM activist_radar.release_reservations')))
        .toEqual([{ release_id: 'fits' }]);
    } finally {
      await db.close();
    }
    expect(await buildRelease({ dataDir: dir, releaseId: 'too-big' })).toMatchObject({ releaseId: 'too-big' });
  });
});
