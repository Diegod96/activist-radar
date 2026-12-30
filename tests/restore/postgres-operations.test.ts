/**
 * Proof of the scoped refresh and cleanup routines in postgres-operations.sql, on a disposable PostgreSQL 17 of its own.
 * Opt in with `pnpm test:postgres:operations`. The closed default stays in postgres.test.ts. See docs/permissions.md.
 */
import { readFile } from 'node:fs/promises';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { buildRelease } from '../../src/db/builder.ts';
import {
  abandonPublication, admitBaseline, confirmPublication, denyRelease, proposePublication, rejectPublication, reservePublication, restoreProtectedReads,
} from '../../src/db/publication.ts';
import { checkRefresh, rollbackSnapshot } from '../../src/db/refresh-operations.ts';
import { canonicalJson, sha256String } from '../../src/shared/hash.ts';
import { fixtureBuild, writeFixtureFiles, type Reservation } from './fixture.ts';
import { admin, createPostgresDatabase, LOGINS, roleName, startPostgres, stopPostgres, tunnel, urlFor, type Role } from './postgres.ts';
import { candidateB, createWorld, expected, RESTORE_ID, serveGuests, type World } from './world.ts';

vi.mock('pg', async (importOriginal) => {
  const pg = await importOriginal<typeof import('pg')>();
  return {
    ...pg,
    Client: class extends pg.Client { constructor(config: object) { super({ ...config, stream: tunnel }); } },
    Pool: class extends pg.Pool { constructor(config: object) { super({ ...config, stream: tunnel }); } },
  };
});

const DENIED = { code: '42501' };
const BLOCKED = { code: 'AR001' };
const INVALID = { code: 'AR004' };

const JOB = 'fixture-recheck';
const DOC = '0000000000-26-000001';
const FORM4 = '0000000000-26-000002';
const INDEX = 'index/2026-Q4';
/** The approved bytes of a synthetic target are its own name. */
const bytes = (target: string) => sha256String(target);
/** A Wednesday, so no test runs into the next week by accident. */
const WEDNESDAY = '2026-12-02T12:00:00Z';
const WEEK = '2026-11-30';

let layer: string;
let database: string;
let w: World;
const as = (role: Role) => ({ ...w.target, databaseUrl: urlFor(role, database) });

async function session(role: Role, inDatabase = database) {
  const client = new Client({ connectionString: urlFor(role, inDatabase) });
  client.on('error', () => undefined);
  await client.connect();
  onTestFinished(() => client.end().catch(() => undefined));
  return async <T = Record<string, unknown>>(sql: string, params?: unknown[]) => (await client.query(sql, params)).rows as T[];
}
type Session = Awaited<ReturnType<typeof session>>;

const lockSql = (name: string, how = 'try_advisory_lock') => `SELECT pg_${how}(hashtext('activist_radar:${name}')) AS ok`;
async function takeLocks(query: Session) {
  for (const name of ['refresh', 'build']) expect(await query(lockSql(name))).toEqual([{ ok: true }]);
}
/** A session that holds both locks, as one job. */
async function worker(role: Role) {
  const query = await session(role);
  await takeLocks(query);
  return query;
}

/** Runs one routine and returns its result. */
async function call<T = string>(query: Session, routine: string, ...params: unknown[]): Promise<T> {
  const [row] = await query<{ value: T }>(`SELECT ar_operations.${routine}(${params.map((_, i) => `$${i + 1}`).join(', ')}) AS value`, params);
  return row!.value;
}
const begin = (query: Session) => call<number>(query, 'run_begin', JOB);
const prune = (query: Session, id: string) => call<boolean>(query, 'release_prune', id);

/** The routines' clock stands still until a test moves it, so no result depends on how fast a test runs. */
const setClock = (at: string) => w.query('UPDATE test_clock.clock SET at = $1', [at]);
const tick = (ms = 125) => w.query("UPDATE test_clock.clock SET at = at + $1 * INTERVAL '1 millisecond'", [ms]);

/** Charges an attempt, as soon after the last one as is allowed, and settles it with this result. */
async function attempt(query: Session, generation: number, target: string, sha256: string | null = bytes(target), permanent = false) {
  await tick();
  return call(query, 'attempt_finish', await call(query, 'attempt_start', generation, target), sha256, permanent);
}

const weeks = () => w.query(`SELECT week::TEXT, documents, reserve, document_ms, reserve_ms, uncertain FROM ar_operations.weeks ORDER BY 1`);
/** A week in which each attempt cost 30 seconds of its own pool, except for what `more` says. */
const spent = (documents: number, reserve: number, uncertain = 0, more: { week?: string; document_ms?: number; reserve_ms?: number } = {}) =>
  ({ week: WEEK, documents, reserve, document_ms: documents * 30_000, reserve_ms: reserve * 30_000, uncertain, ...more });
const EVERYTHING = spent(180, 20, 200, { document_ms: 540_000, reserve_ms: 60_000 });
/** Until one session of this database waits for a lock of another. */
const waiting = () => vi.waitFor(async () => expect(await admin(`SELECT count(*) FROM pg_stat_activity WHERE datname = '${database}' AND wait_event_type = 'Lock'`)).toBe('1'));
const PENDING = { ...BLOCKED, message: expect.stringContaining('a publication is pending') };
const poison = () => w.query('SELECT accession, failure_count, skipped_at IS NOT NULL AS skipped FROM activist_radar.refresh_poison_filings ORDER BY 1');
const status = async () => (await w.query('SELECT status, stage, completed_at, release_id, error, warnings_json FROM activist_radar.refresh_status'))[0];
const addTargets = (targets: string[], source = '13d') =>
  w.query('INSERT INTO ar_operations.targets (target, source, sha256) SELECT t, $2, encode(sha256(convert_to(t, \'UTF8\')), \'hex\') FROM unnest($1::TEXT[]) t', [targets, source]);

/** What only the operator does: list a release with the content it has now. */
const list = (id: string, hold: string | null = null) =>
  w.query('INSERT INTO ar_operations.disposable (release_id, ref, hold) VALUES ($1, activist_radar.release_ref($1), $2)', [id, hold]);
const releases = async () => (await w.query<{ release_id: string }>('SELECT release_id FROM activist_radar.releases ORDER BY 1')).map((row) => row.release_id);

async function admit() {
  await admitBaseline(as('writer'), w.writer, { current: 'fixture-a', previous: 'fixture-p' });
  await restoreProtectedReads(as('restorer'), w.writer);
}
async function reserveB(): Promise<Reservation & { sequence: number }> {
  const { intentSha256 } = await proposePublication(as('refresh'), await w.intent('publish', expected.b.ref));
  const { sequence } = await reservePublication(as('writer'), w.writer, { intentSha256, candidate: candidateB });
  return { intentSha256, sequence: sequence! };
}
async function buildB(reservation: Reservation) {
  await writeFixtureFiles(w.dataDir, 'b');
  await buildRelease({ ...fixtureBuild(w.dataDir, 'b', reservation), databaseUrl: as('publisher').databaseUrl });
}
async function commitB() {
  const reservation = await reserveB();
  await buildB(reservation);
  return reservation;
}
async function reserveRollback() {
  const { intentSha256 } = await proposePublication(as('refresh'), await w.intent('rollback', expected.a.ref));
  const { sequence } = await reservePublication(as('writer'), w.writer, { intentSha256, candidate: null });
  return { intentSha256, sequence: sequence! };
}
/** Returns from B to A, as a new publication. */
async function rollBackToA() {
  const reservation = await reserveRollback();
  await rollbackSnapshot({ dataDir: w.dataDir, databaseUrl: as('publisher').databaseUrl, expectedCurrent: 'fixture-b', targetReleaseId: 'fixture-a', reservation, verifyTarget: w.objects.verifyRelease });
  await confirmPublication(as('writer'), w.writer, reservation);
}
const reject = (reservation: Reservation & { sequence: number }) => rejectPublication(as('writer'), w.writer, { ...reservation, requestedBy: 'operator', reason: 'test' });

/** Every privilege that a role other than the owner of an object holds in a schema. */
async function grants(schema: string, inDatabase = database) {
  const out = await admin(`WITH acl(object, items, owner) AS (
      SELECT 'schema', nspacl, nspowner FROM pg_namespace WHERE nspname = '${schema}'
      UNION ALL SELECT relname, relacl, relowner FROM pg_class WHERE relnamespace = '${schema}'::regnamespace
      UNION ALL SELECT c.relname || '.' || t.attname, t.attacl, c.relowner
        FROM pg_class c JOIN pg_attribute t ON t.attrelid = c.oid WHERE c.relnamespace = '${schema}'::regnamespace
      UNION ALL SELECT proname, coalesce(proacl, acldefault('f', proowner)), proowner FROM pg_proc WHERE pronamespace = '${schema}'::regnamespace)
    SELECT DISTINCT concat_ws(' ', CASE grantee WHEN 0 THEN 'PUBLIC' ELSE pg_get_userbyid(grantee) END, privilege_type, object,
      CASE WHEN is_grantable THEN 'WITH GRANT OPTION' END) COLLATE "C" FROM acl, aclexplode(items) WHERE grantee <> owner ORDER BY 1`, inDatabase);
  return out.split('\n');
}

describe.runIf(process.env.ACTIVIST_TEST_POSTGRES_OPERATIONS === '1')('PostgreSQL operations', () => {
  beforeAll(async () => {
    await startPostgres();
    layer = await createPostgresDatabase();
    await admin(await readFile(new URL('postgres-operations.sql', import.meta.url), 'utf8'), layer);
    await admin(`INSERT INTO ar_operations.job (name, restore_id) VALUES ('${JOB}', '${RESTORE_ID}');
      INSERT INTO ar_operations.targets (target, source, sha256) VALUES
        ('${DOC}', '13d', '${bytes(DOC)}'), ('${FORM4}', 'form4', '${bytes(FORM4)}'), ('${INDEX}', 'index', '${bytes(INDEX)}')`, layer);
    expect(await admin('SELECT abs(extract(epoch FROM ar_operations.server_now() - clock_timestamp())) < 5', layer)).toBe('t');
    // Only the superuser can replace the clock that the routines read.
    await admin(`CREATE SCHEMA test_clock;
      CREATE TABLE test_clock.clock AS SELECT '${WEDNESDAY}'::TIMESTAMPTZ AS at;
      GRANT USAGE ON SCHEMA test_clock TO ar_owner, ar_refresh_routines, ar_cleanup_routines;
      GRANT SELECT ON test_clock.clock TO ar_owner, ar_refresh_routines, ar_cleanup_routines;
      GRANT UPDATE ON test_clock.clock TO ar_owner;
      CREATE OR REPLACE FUNCTION ar_operations.server_now() RETURNS TIMESTAMPTZ
        LANGUAGE sql VOLATILE SET search_path = pg_catalog, pg_temp AS 'SELECT at FROM test_clock.clock'`, layer);
  }, 120_000);
  afterAll(stopPostgres);
  beforeEach(async () => {
    // The publisher may not prune, so the existing builder warns about it.
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    database = await createPostgresDatabase(layer);
    // Not copied from the template. The protocol functions that these routines reach do not put temporary names last.
    await admin(`REVOKE TEMPORARY ON DATABASE ${database} FROM PUBLIC`);
    w = await createWorld({ databaseUrl: urlFor('owner', database) });
  }, 60_000);

  describe('permissions', () => {
    const REFRESH = ['attempt_finish', 'attempt_start', 'run_begin', 'run_fail', 'run_succeed'];
    const byRole = (all: string[], role: string) => all.flatMap((grant) => (grant.startsWith(`${role} `) ? [grant.slice(role.length + 1)] : []));

    it('gives refresh five routines and cleanup one, and leaves every login exactly what the closed default gives it', async () => {
      const operations = await grants('ar_operations');
      expect(byRole(operations, 'ar_refresh')).toEqual([...REFRESH.map((name) => `EXECUTE ${name}`), 'USAGE schema']);
      expect(byRole(operations, 'ar_cleanup')).toEqual(['EXECUTE release_prune', 'USAGE schema']);
      expect(new Set(operations.map((grant) => grant.split(' ')[0]))).toEqual(new Set(['ar_refresh', 'ar_cleanup', 'ar_refresh_routines', 'ar_cleanup_routines']));

      const added = (await grants('activist_radar')).filter((grant) => !/^ar_(refresh|cleanup)_routines /.test(grant));
      expect(added).toEqual(await grants('activist_radar', await createPostgresDatabase()));
    });

    it('gives the owners of the routines only what the routines need', async () => {
      const held = [...await grants('activist_radar'), ...await grants('ar_operations')];
      const writes = (role: string) => byRole(held, role).filter((grant) => !/^(SELECT|USAGE|EXECUTE) /.test(grant));
      const columns = (table: string, ...names: string[]) => names.map((name) => `UPDATE ${table}.${name}`).sort();
      expect(writes('ar_refresh_routines')).toEqual([
        'DELETE refresh_poison_filings', 'INSERT refresh_poison_filings', 'INSERT refresh_status', 'UPDATE refresh_poison_filings', 'UPDATE refresh_status', 'INSERT weeks',
        ...columns('job', 'charged_in', 'generation', 'holder', 'receipt', 'restore_id', 'served_sequence', 'started_at', 'target', 'updated_at'),
        ...columns('targets', 'attempts', 'checked_at', 'checked_generation', 'failed_generation', 'last_outcome'), 'UPDATE weeks',
      ]);
      expect(writes('ar_cleanup_routines')).toEqual(['DELETE releases', 'UPDATE disposable.pruned_at']);
      expect(held.filter((grant) => grant.includes('WITH GRANT OPTION'))).toEqual([]);

      expect(await w.query(`SELECT rolname FROM pg_roles WHERE rolname LIKE '%\\_routines' AND NOT (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb) ORDER BY 1`))
        .toEqual([{ rolname: 'ar_cleanup_routines' }, { rolname: 'ar_refresh_routines' }]);
      expect(await w.query('SELECT 1 FROM pg_auth_members WHERE member >= 16384')).toEqual([]);
      const functions = await w.query<{ name: string; owner: string; definer: boolean; pinned: boolean }>(`SELECT proname AS name, pg_get_userbyid(proowner) AS owner,
        prosecdef AS definer, coalesce(proconfig @> ARRAY['search_path=pg_catalog, pg_temp'], FALSE) AS pinned FROM pg_proc WHERE pronamespace = 'ar_operations'::regnamespace ORDER BY 1`);
      // System names first and temporary ones last, so nothing a caller creates can stand in for them.
      expect(functions.filter(({ pinned }) => !pinned)).toEqual([]);
      expect(functions.flatMap(({ name, owner, definer }) => (definer ? [`${name} ${owner}`] : [])))
        .toEqual([...REFRESH.slice(0, 2).map((name) => `${name} ar_refresh_routines`), 'lock_content ar_owner', 'release_prune ar_cleanup_routines', ...REFRESH.slice(2).map((name) => `${name} ar_refresh_routines`)]);
      expect(await w.query(`SELECT relname FROM pg_class WHERE relnamespace = 'ar_operations'::regnamespace AND relkind = 'r' AND NOT relrowsecurity`)).toEqual([]);
    });

    it('refuses every table and every routine that is not a login’s own, also to a session that holds the locks', async () => {
      await admit();
      const tables = ['job', 'targets', 'weeks', 'disposable'].map((name) => `ar_operations.${name}`);
      const routines = await w.query<{ name: string; call: string }>(`SELECT p.proname AS name, format('ar_operations.%I(%s)', p.proname,
          (SELECT string_agg(format('(SELECT NULL::%s)', format_type(t.type, NULL)), ', ' ORDER BY t.n) FROM unnest(p.proargtypes::oid[]) WITH ORDINALITY t(type, n))) AS call
        FROM pg_proc p WHERE p.pronamespace = 'ar_operations'::regnamespace AND p.prorettype <> 'trigger'::regtype`);
      expect(routines).toHaveLength(16);
      for (const role of LOGINS.filter((login) => login !== 'owner')) {
        const own = role === 'refresh' ? REFRESH : role === 'cleanup' ? ['release_prune'] : [];
        const query = await worker(role);
        for (const sql of [
          ...tables.flatMap((table) => [`SELECT 1 FROM ${table}`, `DELETE FROM ${table}`, `TRUNCATE ${table} CASCADE`]),
          'UPDATE ar_operations.weeks SET document_ms = 0', "UPDATE ar_operations.job SET updated_at = now()", 'UPDATE ar_operations.disposable SET hold = NULL',
          "SELECT nextval('ar_operations.generations')",
          "INSERT INTO ar_operations.disposable (release_id, ref) VALUES ('fixture-p', '{}')",
          "INSERT INTO activist_radar.refresh_status (status, stage, completed_at) VALUES ('success', 'complete', '2026-12-02T12:00:00.000Z')",
          "UPDATE activist_radar.refresh_status SET completed_at = '2026-12-02T12:00:00.000Z'",
          'DELETE FROM activist_radar.refresh_poison_filings', 'DELETE FROM activist_radar.releases',
          "UPDATE activist_radar.publication_outbox SET state = 'eligible', ready_at = '2026-12-02T12:00:00.000Z'",
          ...routines.filter(({ name }) => !own.includes(name)).map((routine) => `SELECT ${routine.call}`),
          'CREATE TABLE ar_operations.canary ()', 'CREATE TEMPORARY TABLE canary ()',
          ...['ar_owner', 'ar_refresh_routines', 'ar_cleanup_routines'].flatMap((name) => [`SET ROLE ${name}`, `SET SESSION AUTHORIZATION ${name}`]),
        ]) await expect(query(sql), `${role}: ${sql}`).rejects.toMatchObject(DENIED);
        await query('SELECT pg_advisory_unlock_all()');
      }
    });

    it('stays closed to the wrong login when someone later grants every routine to everyone', async () => {
      await admit();
      await admin('GRANT USAGE ON SCHEMA ar_operations TO PUBLIC; GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ar_operations TO PUBLIC', database);
      for (const role of ['guest', 'publisher', 'writer', 'monitor', 'dispatcher', 'cleanup'] as const) {
        const query = await worker(role);
        await expect(begin(query), role).rejects.toMatchObject(DENIED);
        await expect(call(query, 'lock_job'), role).rejects.toMatchObject(DENIED);
        if (role !== 'cleanup') {
          await expect(prune(query, 'fixture-p'), role).rejects.toMatchObject(DENIED);
          await expect(call(query, 'lock_content', 'fixture-p'), role).rejects.toMatchObject(DENIED);
        }
        await query('SELECT pg_advisory_unlock_all()');
      }
      await expect(prune(await worker('refresh'), 'fixture-p')).rejects.toMatchObject(DENIED);
      expect(await weeks()).toEqual([]);
    });

    it('lets no role, not even the owners of the routines, make a notice ready or move a pointer', async () => {
      await admit();
      await commitB();
      const roles = [...LOGINS.map(roleName).filter((name) => name !== 'ar_owner'), 'ar_refresh_routines', 'ar_cleanup_routines'];
      expect(await w.query(`SELECT r.role, t.name, p.privilege FROM unnest($1::TEXT[]) r(role), unnest(ARRAY['publication_outbox', 'publication_control', 'publication_markers',
          'publication_reservations', 'publication_slot', 'served_pointer', 'release_allows', 'release_denials']) t(name), unnest(ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) p(privilege)
        WHERE has_table_privilege(r.role, 'activist_radar.' || t.name, p.privilege)`, [roles])).toEqual([]);
      await expect(begin(await worker('refresh'))).rejects.toMatchObject(PENDING);
      expect(await w.query('SELECT sequence, state, ready_at FROM activist_radar.publication_outbox')).toEqual([{ sequence: 1, state: 'ineligible', ready_at: null }]);
    });
  });

  describe('locks', () => {
    it('needs both locks in the calling session, exclusively, at READ COMMITTED and with no older commit running', async () => {
      await admit();
      await list('fixture-p');
      const query = { refresh: await session('refresh'), cleanup: await session('cleanup') };
      const refused = async (why: string) => {
        await expect(begin(query.refresh), why).rejects.toMatchObject(BLOCKED);
        await expect(prune(query.cleanup, 'fixture-p'), why).rejects.toMatchObject(BLOCKED);
      };
      await refused('no lock');
      const other = await worker('refresh');
      await refused('held by another session');
      await other('SELECT pg_advisory_unlock_all()');

      for (const role of ['refresh', 'cleanup'] as const) {
        const mine = query[role];
        const attemptIt = () => (role === 'refresh' ? begin(mine) : prune(mine, 'fixture-p'));
        for (const only of ['refresh', 'build']) {
          await mine(lockSql(only));
          await expect(attemptIt(), `only ${only}`).rejects.toMatchObject({ ...BLOCKED, message: expect.stringContaining('does not hold the lock') });
          await mine('SELECT pg_advisory_unlock_all()');
        }
        await mine(lockSql('refresh'));
        await mine(lockSql('build', 'try_advisory_lock_shared'));
        await expect(attemptIt(), 'shared').rejects.toMatchObject({ ...BLOCKED, message: expect.stringContaining('does not hold the lock') });
        await mine('SELECT pg_advisory_unlock_all()');

        await takeLocks(mine);
        for (const level of ['REPEATABLE READ', 'SERIALIZABLE']) {
          await mine(`BEGIN ISOLATION LEVEL ${level}`);
          await expect(attemptIt(), level).rejects.toMatchObject({ ...BLOCKED, message: expect.stringContaining('READ COMMITTED') });
          await mine('ROLLBACK');
        }
        // A publisher whose lock session died after it fenced a commit that is still running.
        const publisher = await session('publisher');
        await publisher('BEGIN');
        await publisher(lockSql('build:commit', 'try_advisory_xact_lock'));
        await expect(attemptIt(), 'fence').rejects.toMatchObject({ ...BLOCKED, message: expect.stringContaining('still running') });
        await publisher('COMMIT');
        await mine('SELECT pg_advisory_unlock_all()');
      }
      expect([await weeks(), await releases(), await w.query('SELECT generation FROM ar_operations.job')]).toEqual([[], ['fixture-a', 'fixture-p'], [{ generation: 0 }]]);
    });

    it('stops a run whose locks were released, and one job at a time holds them', async () => {
      await admit();
      const [one, two] = [await worker('refresh'), await session('refresh')];
      const generation = await begin(one);
      expect(await two(lockSql('refresh'))).toEqual([{ ok: false }]);
      await expect(begin(two)).rejects.toMatchObject(BLOCKED);
      await one('SELECT pg_advisory_unlock_all()');
      await expect(call(one, 'attempt_start', generation, DOC)).rejects.toMatchObject(BLOCKED);
      expect(await weeks()).toEqual([]);

      // Another run then takes over. The first gets nothing back with its old generation, even with the locks.
      await takeLocks(two);
      expect(await begin(two)).toBe(generation + 1);
      await two('SELECT pg_advisory_unlock_all()');
      await takeLocks(one);
      await expect(call(one, 'attempt_start', generation, DOC)).rejects.toMatchObject(BLOCKED);
      // Nor can it use the current one, which belongs to another session.
      await expect(call(one, 'attempt_start', generation + 1, DOC)).rejects.toMatchObject(BLOCKED);
      await expect(call(one, 'run_fail', generation + 1, 'build', 'test')).rejects.toMatchObject(BLOCKED);
      expect(await status()).toBeUndefined();
    });

    it('keeps the charge of a session that died, as uncertain, and refuses its late result', async () => {
      await admit();
      const dead = await worker('refresh');
      const receipt = await call(dead, 'attempt_start', await begin(dead), DOC);
      await admin(`SELECT pg_terminate_backend(pid, 5000) FROM pg_locks l JOIN pg_database d ON d.oid = l.database WHERE d.datname = '${database}' AND l.locktype = 'advisory'`);
      await expect(dead('SELECT 1')).rejects.toThrow();
      expect(await weeks()).toEqual([spent(1, 0)]);

      // Nobody knows when its request ended, so only the 30 seconds count.
      await tick(60_000);
      const next = await worker('refresh');
      const generation = await begin(next);
      expect(await weeks()).toEqual([spent(1, 0, 1)]);
      await expect(call(next, 'attempt_finish', receipt, bytes(DOC))).rejects.toMatchObject(BLOCKED);
      // Trying again is a new charge, from the reserve.
      expect(await attempt(next, generation, DOC)).toBe('completed');
      expect(await weeks()).toEqual([spent(1, 1, 1)]);
      expect(await poison()).toEqual([]);
    });

    it('does not take a later session for the one that began the run, not even with the same process ID', async () => {
      await admit();
      const first = await worker('refresh');
      const generation = await begin(first);
      const receipt = await call(first, 'attempt_start', generation, DOC);
      await first('SELECT pg_advisory_unlock_all()');
      const second = await worker('refresh');
      // Two live sessions never share a process ID, so the row is changed to look as if the second one had got it.
      const [{ pid }] = await second<{ pid: number }>('SELECT pg_backend_pid() AS pid') as [{ pid: number }];
      await w.query('UPDATE ar_operations.job SET holder = $1', [pid]);
      await expect(call(second, 'attempt_finish', receipt, bytes(DOC))).rejects.toMatchObject({ ...BLOCKED, message: 'This is not the open attempt of this session' });
      for (const [routine, ...params] of [['attempt_start', FORM4], ['run_succeed'], ['run_fail', 'build', 'test']] as const) {
        await expect(call(second, routine, generation, ...params), routine).rejects.toMatchObject({ ...BLOCKED, message: 'This is not the current run of this session' });
      }
      // Its own run closes the lost attempt, and charges no time that only the first session could know of.
      await tick(60_000);
      expect(await begin(second)).toBe(generation + 1);
      expect(await weeks()).toEqual([spent(1, 0, 1)]);
      expect(await attempt(second, generation + 1, FORM4)).toBe('completed');
    });
  });

  describe('weekly meter', () => {
    it('charges each attempt once and in full before its result, whatever the result', async () => {
      await admit();
      const refresh = await worker('refresh');
      const generation = await begin(refresh);
      const receipt = await call(refresh, 'attempt_start', generation, DOC);
      expect(receipt).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
      expect(await weeks()).toEqual([spent(1, 0)]);
      // One attempt at a time, and only for the known job and inventory.
      await expect(call(refresh, 'attempt_start', generation, FORM4)).rejects.toMatchObject({ ...BLOCKED, message: 'Finish the open attempt first' });
      await expect(call(refresh, 'attempt_finish', '00000000-0000-4000-8000-000000000000', bytes(DOC))).rejects.toMatchObject(BLOCKED);
      await expect(call(refresh, 'attempt_finish', receipt, bytes(DOC), true)).rejects.toMatchObject(INVALID);
      expect(await call(refresh, 'attempt_finish', receipt, bytes(DOC))).toBe('completed');
      await expect(call(refresh, 'attempt_finish', receipt, bytes(DOC))).rejects.toMatchObject(BLOCKED);
      await expect(call(refresh, 'run_begin', 'another-job')).rejects.toMatchObject(INVALID);
      await tick();
      for (const target of ['0000000000-26-000099', '0001193125-26-000001', '']) await expect(call(refresh, 'attempt_start', generation, target)).rejects.toMatchObject(INVALID);
      expect(await weeks()).toEqual([spent(1, 0)]);

      expect(await attempt(refresh, generation, INDEX)).toBe('completed');
      expect(await attempt(refresh, generation, FORM4, bytes(DOC))).toBe('failed');
      expect(await attempt(refresh, generation, FORM4)).toBe('completed');
      expect(await weeks()).toEqual([spent(2, 2)]);
      expect(await w.query('SELECT target, attempts, last_outcome FROM ar_operations.targets ORDER BY 1')).toEqual([
        { target: DOC, attempts: 1, last_outcome: 'completed' }, { target: FORM4, attempts: 2, last_outcome: 'completed' }, { target: INDEX, attempts: 1, last_outcome: 'completed' },
      ]);
    });

    it('accepts no result for a charge that is not committed, and never reuses what a rolled-back run or attempt was given', async () => {
      await admit();
      const refresh = await worker('refresh');
      await refresh('BEGIN');
      const lostRun = await begin(refresh);
      await refresh('ROLLBACK');
      const generation = await begin(refresh);
      for (const [routine, ...params] of [['attempt_start', DOC], ['run_succeed'], ['run_fail', 'build', 'test']] as const) {
        await expect(call(refresh, routine, lostRun, ...params), routine).rejects.toMatchObject({ ...BLOCKED, message: 'This is not the current run of this session' });
      }

      await refresh('BEGIN');
      const lost = await call(refresh, 'attempt_start', generation, DOC);
      await expect(call(refresh, 'attempt_finish', lost, bytes(DOC))).rejects.toMatchObject({ ...BLOCKED, message: 'Commit the charge before the request is sent' });
      await refresh('ROLLBACK');
      expect(await weeks()).toEqual([]);

      // The late result of the lost attempt cannot settle the one that replaced it.
      const receipt = await call(refresh, 'attempt_start', generation, DOC);
      await expect(call(refresh, 'attempt_finish', lost, bytes(DOC))).rejects.toMatchObject({ ...BLOCKED, message: 'This is not the open attempt of this session' });
      expect(await w.query('SELECT receipt, last_outcome FROM ar_operations.job JOIN ar_operations.targets USING (target)')).toEqual([{ receipt, last_outcome: null }]);
      expect(await call(refresh, 'attempt_finish', receipt, bytes(DOC))).toBe('completed');
      expect(await weeks()).toEqual([spent(1, 0)]);
    });

    it('spaces attempts by 125 ms, and stops documents at nine minutes and indexes and retries at one', async () => {
      await admit();
      const targets = Array.from({ length: 19 }, (_, i) => `0000000000-26-${String(i + 100).padStart(6, '0')}`);
      await addTargets(targets);
      const refresh = await worker('refresh');
      const generation = await begin(refresh);
      expect(await attempt(refresh, generation, targets[0]!, null)).toBe('failed');
      await tick(124);
      await expect(call(refresh, 'attempt_start', generation, targets[1])).rejects.toMatchObject({ ...BLOCKED, message: 'Attempts must be at least 125 ms apart' });
      await tick(1);
      await call(refresh, 'attempt_finish', await call(refresh, 'attempt_start', generation, targets[1]), bytes(targets[1]!));

      for (const target of targets.slice(2, 18)) expect(await attempt(refresh, generation, target)).toBe('completed');
      expect(await weeks()).toEqual([spent(18, 0)]);
      const refused = { ...BLOCKED, message: 'The weekly budget for documents is spent' };
      await expect(attempt(refresh, generation, targets[18]!)).rejects.toMatchObject(refused);
      // The other minute is still there for the retry and the index.
      expect(await attempt(refresh, generation, targets[0]!)).toBe('completed');
      expect(await attempt(refresh, generation, INDEX)).toBe('completed');
      await expect(attempt(refresh, generation, INDEX)).rejects.toMatchObject({ ...BLOCKED, message: 'The weekly budget for indexes and retries is spent' });
      expect(await weeks()).toEqual([spent(18, 2)]);
    }, 60_000);

    it('gives indexes and retries nothing of the documents’ time, however early they come', async () => {
      await admit();
      const refresh = await worker('refresh');
      const generation = await begin(refresh);
      expect(await attempt(refresh, generation, INDEX)).toBe('completed');
      expect(await attempt(refresh, generation, FORM4, null)).toBe('failed');
      expect(await attempt(refresh, generation, INDEX)).toBe('completed');
      for (const target of [INDEX, FORM4]) {
        await expect(attempt(refresh, generation, target), target).rejects.toMatchObject({ ...BLOCKED, message: 'The weekly budget for indexes and retries is spent' });
      }
      expect(await attempt(refresh, generation, DOC)).toBe('completed');
      expect(await weeks()).toEqual([spent(2, 2)]);
    });

    it('also stops at 180 documents and 20 others, which the full charge never reaches first', async () => {
      await admit();
      const row = 'INSERT INTO ar_operations.weeks VALUES ($1, $2, $3, $4, $5, 0)';
      await w.query(row, [WEEK, 180, 20, 180 * 125, 20 * 125]);
      const refresh = await worker('refresh');
      const generation = await begin(refresh);
      await expect(attempt(refresh, generation, DOC)).rejects.toMatchObject({ ...BLOCKED, message: 'The weekly budget for documents is spent' });
      await expect(attempt(refresh, generation, INDEX)).rejects.toMatchObject({ ...BLOCKED, message: 'The weekly budget for indexes and retries is spent' });

      // One below each limit, it still starts.
      await setClock('2026-12-09T12:00:00Z');
      await w.query(row, ['2026-12-07', 179, 19, 179 * 125, 19 * 125]);
      for (const target of [DOC, INDEX]) expect(await attempt(refresh, generation, target)).toBe('completed');
      expect((await weeks())[1]).toEqual(spent(180, 20, 0, { week: '2026-12-07', document_ms: 179 * 125 + 30_000, reserve_ms: 19 * 125 + 30_000 }));
    });

    it('never lowers a charge, not even for the schema owner', async () => {
      await w.query('INSERT INTO ar_operations.weeks VALUES ($1, 3, 2, 90000, 60000, 1)', [WEEK]);
      for (const sql of ['SET documents = 2', 'SET reserve = 1', 'SET document_ms = 89999', 'SET reserve_ms = 59999', 'SET uncertain = 0', "SET week = '2026-12-07'"]) {
        await expect(w.query(`UPDATE ar_operations.weeks ${sql}`), sql).rejects.toMatchObject(BLOCKED);
      }
      await expect(w.query('DELETE FROM ar_operations.weeks')).rejects.toMatchObject(BLOCKED);
      await expect(w.query('TRUNCATE ar_operations.weeks')).rejects.toMatchObject(BLOCKED);
      for (const row of [[181, 0, 30_000, 0], [0, 21, 0, 30_000], [1, 0, 540_001, 0], [0, 1, 0, 60_001], [2, 0, 249, 0], [0, 2, 0, 249]]) {
        await expect(w.query("INSERT INTO ar_operations.weeks VALUES ('2026-12-07', $1, $2, $3, $4, 0)", row), String(row)).rejects.toMatchObject({ code: '23514' });
      }
      await expect(w.query("INSERT INTO ar_operations.weeks VALUES ('2026-12-08')")).rejects.toMatchObject({ code: '23514' });
    });

    it('uses UTC weeks from the server clock, whatever the session says, and starts nothing that could cross into Monday', async () => {
      await admit();
      const refresh = await worker('refresh');
      const generation = await begin(refresh);
      // Already Monday in Auckland.
      await setClock('2026-12-06T23:00:00Z');
      await refresh("SET TimeZone = 'Pacific/Auckland'");
      await refresh("SET DateStyle = 'German'");
      expect(await attempt(refresh, generation, DOC)).toBe('completed');
      expect(await weeks()).toEqual([spent(1, 0)]);
      await setClock('2026-12-06T23:59:31Z');
      await expect(call(refresh, 'attempt_start', generation, FORM4)).rejects.toMatchObject({ ...BLOCKED, message: 'This attempt could run into the next week' });
      await setClock('2026-12-07T00:00:00Z');
      expect(await attempt(refresh, generation, FORM4)).toBe('completed');
      expect(await weeks()).toEqual([spent(1, 0), spent(1, 0, 0, { week: '2026-12-07' })]);
      // A clock that goes back cannot reopen the old week.
      await setClock('2026-12-06T12:00:00Z');
      await expect(call(refresh, 'attempt_start', generation, INDEX)).rejects.toMatchObject({ ...BLOCKED, message: 'The clock is behind the last recorded step' });
      await expect(begin(refresh)).rejects.toMatchObject(BLOCKED);
    });

    it('does not believe a result after 30 seconds, and adds the time it ran over, whichever way it ends', async () => {
      await admit();
      const [third, fourth] = ['0000000000-26-000003', '0000000000-26-000004'] as const;
      await addTargets([third, fourth]);
      const refresh = await worker('refresh');
      let generation = await begin(refresh);
      const finishAfter = async (ms: number, target: string) => {
        const receipt = await call(refresh, 'attempt_start', generation, target);
        await tick(ms);
        return call(refresh, 'attempt_finish', receipt, bytes(target));
      };
      expect(await finishAfter(30_000, FORM4)).toBe('completed');
      expect(await weeks()).toEqual([spent(1, 0)]);
      expect(await finishAfter(120_000, DOC)).toBe('uncertain');
      expect(await weeks()).toEqual([spent(2, 0, 1, { document_ms: 150_000 })]);
      // 60 seconds over, when its own pool has 30 left. The other pool pays the rest.
      expect(await finishAfter(90_000, INDEX)).toBe('uncertain');
      expect(await weeks()).toEqual([spent(2, 1, 2, { document_ms: 180_000, reserve_ms: 60_000 })]);
      // Reporting a failure, or starting again, does not avoid it.
      await call(refresh, 'attempt_start', generation, third);
      await tick(40_000);
      await call(refresh, 'run_fail', generation, 'build', 'test');
      expect(await weeks()).toEqual([spent(3, 1, 3, { document_ms: 220_000, reserve_ms: 60_000 })]);

      // This one is lost for a week. Its time counts where it ended, up to everything that week has.
      generation = await begin(refresh);
      await call(refresh, 'attempt_start', generation, fourth);
      await setClock('2026-12-08T12:00:00Z');
      await begin(refresh);
      expect(await weeks()).toEqual([
        spent(4, 1, 4, { document_ms: 250_000, reserve_ms: 60_000 }), spent(0, 0, 0, { week: '2026-12-07', document_ms: 540_000, reserve_ms: 60_000 }),
      ]);
    });
  });

  describe('poison counts and status', () => {
    it('counts one permanent failure a run, skips a filing after three, and lets refresh neither clear nor retry it', async () => {
      await admit();
      const refresh = await worker('refresh');
      // A week each, because two retries use up the reserve.
      for (const [run, day] of [[1, '02'], [2, '09'], [3, '16']] as const) {
        await setClock(`2026-12-${day}T12:00:00Z`);
        const generation = await begin(refresh);
        await attempt(refresh, generation, DOC, null, true);
        if (run < 3) await attempt(refresh, generation, DOC, null, true);
        expect(await poison()).toEqual([{ accession: DOC, failure_count: run, skipped: run === 3 }]);
      }
      const generation = await begin(refresh);
      await expect(attempt(refresh, generation, DOC)).rejects.toMatchObject({ ...BLOCKED, message: 'This filing is skipped after repeated failures' });
      // One success clears a count that did not reach the limit. A failure after it, in the same run, counts again.
      const skipped = { accession: DOC, failure_count: 3, skipped: true };
      const failedOnce = [skipped, { accession: FORM4, failure_count: 1, skipped: false }];
      await attempt(refresh, generation, FORM4, null, true);
      expect(await poison()).toEqual(failedOnce);
      await attempt(refresh, generation, FORM4);
      expect(await poison()).toEqual([skipped]);
      await attempt(refresh, generation, FORM4, null, true);
      expect(await poison()).toEqual(failedOnce);
      await setClock('2026-12-23T12:00:00Z');
      await attempt(refresh, generation, FORM4);
      // An index is not a filing.
      await attempt(refresh, generation, INDEX, null, true);
      expect(await poison()).toEqual([skipped]);

      // A healthy run still reports what it skips.
      await setClock('2026-12-30T12:00:00Z');
      await attempt(refresh, generation, INDEX);
      await call(refresh, 'run_succeed', generation);
      expect(await status()).toMatchObject({ status: 'success', warnings_json: [`Skipped after repeated failures: ${DOC}`] });
    });

    it('never skips a filing for an outage or for other bytes, however long that lasts', async () => {
      await admit();
      const refresh = await worker('refresh');
      let generation = 0;
      for (const day of ['02', '09', '16', '23']) {
        await setClock(`2026-12-${day}T12:00:00Z`);
        generation = await begin(refresh);
        expect(await attempt(refresh, generation, DOC, null)).toBe('failed');
        expect(await attempt(refresh, generation, DOC, bytes('something else'))).toBe('failed');
        expect(await poison()).toEqual([]);
      }
      // Each try cost its 30 seconds, and the run is not healthy without the filing.
      expect((await weeks()).map(({ documents, reserve }) => [documents, reserve])).toEqual([[1, 1], [0, 2], [0, 2], [0, 2]]);
      await setClock('2026-12-30T12:00:00Z');
      for (const target of [FORM4, INDEX]) await attempt(refresh, generation, target);
      await expect(call(refresh, 'run_succeed', generation)).rejects.toMatchObject(BLOCKED);
      expect(await attempt(refresh, generation, DOC)).toBe('completed');
      await call(refresh, 'run_succeed', generation);
      expect(await status()).toMatchObject({ status: 'success', warnings_json: null });

      // An outage does not hide a permanent failure later in the same run.
      await setClock('2027-01-06T12:00:00Z');
      generation = await begin(refresh);
      await attempt(refresh, generation, DOC, null);
      await attempt(refresh, generation, DOC, null, true);
      expect(await poison()).toEqual([{ accession: DOC, failure_count: 1, skipped: false }]);
    });

    it('reports success only from what the database saw, with its own time and release', async () => {
      await admit();
      const refresh = await worker('refresh');
      const succeed = (generation: number) => call(refresh, 'run_succeed', generation);
      const unproven = { ...BLOCKED, message: 'The database has no evidence that this run succeeded' };
      let generation = await begin(refresh);
      await expect(succeed(generation)).rejects.toMatchObject(unproven);
      for (const target of [DOC, FORM4]) await attempt(refresh, generation, target);
      await expect(succeed(generation)).rejects.toMatchObject(unproven);
      await tick();
      const receipt = await call(refresh, 'attempt_start', generation, INDEX);
      await expect(succeed(generation)).rejects.toMatchObject(unproven);
      await call(refresh, 'attempt_finish', receipt, bytes(INDEX));
      // A later failure takes the earlier success back.
      await attempt(refresh, generation, DOC, null);
      await expect(succeed(generation)).rejects.toMatchObject(unproven);
      await attempt(refresh, generation, DOC);
      expect(await status()).toBeUndefined();
      await succeed(generation);
      expect(await status()).toEqual({ status: 'success', stage: 'complete', completed_at: '2026-12-02T12:00:00.625Z', release_id: 'fixture-a', error: null, warnings_json: null });
      const health = (at: string) => checkRefresh({ dataDir: w.dataDir, databaseUrl: as('monitor').databaseUrl, now: new Date(at), restoreId: RESTORE_ID });
      expect(await health('2026-12-02T13:00:00Z')).toMatchObject({ status: 'healthy', releaseId: 'fixture-a' });

      // A finished run is over, and the next one proves nothing with old checks.
      await expect(succeed(generation)).rejects.toMatchObject(BLOCKED);
      generation = await begin(refresh);
      await expect(succeed(generation)).rejects.toMatchObject(unproven);
      for (const [stage, error] of [['complete', 'x'], ['build', ''], ['build', null], [null, 'x'], ['build', 'x'.repeat(501)]]) {
        await expect(call(refresh, 'run_fail', generation, stage, error)).rejects.toMatchObject(INVALID);
      }
      await tick();
      await call(refresh, 'attempt_start', generation, DOC);
      await call(refresh, 'run_fail', generation, 'build', 'test');
      expect(await status()).toMatchObject({ status: 'failed', stage: 'build', release_id: null, error: 'test' });
      expect((await weeks())[0]).toMatchObject({ uncertain: 1 });
      expect(await health('2026-12-02T13:00:00Z')).toMatchObject({ status: 'failed', stage: 'build' });
    });

    it('lets no begin, start, finish or success pass a proposal or a denial that is just being committed', async () => {
      await admit();
      const refresh = await worker('refresh');
      const writer = await session('writer');
      const proposer = await session('refresh');
      const intent = canonicalJson(await w.intent('publish', expected.b.ref));
      /** What a routine answers that ran into this uncommitted change, and had to wait until it was committed. */
      const behind = async (other: Session, sql: string, params: string[], routine: () => Promise<unknown>) => {
        await other('BEGIN');
        await other(sql, params);
        const answer = routine().catch((error: unknown) => error);
        await waiting();
        await other('COMMIT');
        return answer;
      };
      const behindProposal = async (routine: () => Promise<unknown>) => {
        const answer = await behind(proposer, 'SELECT activist_radar.publication_propose($1)', [intent], routine);
        await w.query('DELETE FROM activist_radar.publication_slot'); // By hand: only the wait matters here.
        return answer;
      };
      const state = async () => [await weeks(), await w.query('SELECT * FROM ar_operations.job'), await w.query('SELECT * FROM ar_operations.targets ORDER BY target')];
      const generation = await begin(refresh);
      const before = await state();
      expect(await behindProposal(() => begin(refresh))).toMatchObject(PENDING);
      expect(await behindProposal(() => call(refresh, 'attempt_start', generation, DOC))).toMatchObject(PENDING);
      expect(await state()).toEqual(before);

      const receipt = await call(refresh, 'attempt_start', generation, DOC);
      expect(await behindProposal(() => call(refresh, 'attempt_finish', receipt, bytes(DOC)))).toBe('uncertain');
      expect(await weeks()).toEqual([spent(1, 0, 1)]);

      const unproven = { ...BLOCKED, message: 'The database has no evidence that this run succeeded' };
      for (const target of [DOC, FORM4, INDEX]) expect(await attempt(refresh, generation, target)).toBe('completed');
      expect(await behindProposal(() => call(refresh, 'run_succeed', generation))).toMatchObject(unproven);
      expect(await behind(writer, "SELECT activist_radar.publication_deny('fixture-a', 'test')", [], () => call(refresh, 'run_succeed', generation))).toMatchObject(unproven);
      expect(await status()).toBeUndefined();
      await call(refresh, 'run_fail', generation, 'status', 'denied');
    });

    it('charges the week in which it got to start, not the one in which it began to wait', async () => {
      await admit();
      const refresh = await worker('refresh');
      await setClock('2026-12-06T23:59:29Z');
      const generation = await begin(refresh);
      const proposer = await session('refresh');
      const intent = canonicalJson(await w.intent('publish', expected.b.ref));
      await proposer('BEGIN');
      await proposer('SELECT activist_radar.publication_propose($1)', [intent]);
      const started = call(refresh, 'attempt_start', generation, DOC);
      await waiting();
      await setClock('2026-12-07T00:00:00Z');
      await proposer('ROLLBACK');
      expect(await call(refresh, 'attempt_finish', await started, bytes(DOC))).toBe('completed');
      expect(await weeks()).toEqual([spent(1, 0, 0, { week: '2026-12-07' })]);
    });

    it.each(['a proposal that is taken back', 'an operator who holds the target'])('settles at the time after its wait, behind %s', async (blocker) => {
      await admit();
      const refresh = await worker('refresh');
      const receipt = await call(refresh, 'attempt_start', await begin(refresh), DOC);
      const intent = canonicalJson(await w.intent('publish', expected.b.ref));
      const byProposal = blocker.startsWith('a proposal');
      const other = await session(byProposal ? 'refresh' : 'owner');
      await other('BEGIN');
      if (byProposal) await other('SELECT activist_radar.publication_propose($1)', [intent]);
      else await other('SELECT 1 FROM ar_operations.targets WHERE target = $1 FOR UPDATE', [DOC]);
      // Sent after 29 seconds, and settled after 31.
      await tick(29_000);
      const finished = call(refresh, 'attempt_finish', receipt, bytes(DOC));
      await waiting();
      await tick(2_000);
      await other('ROLLBACK');
      expect(await finished).toBe('uncertain');
      expect(await weeks()).toEqual([spent(1, 0, 1, { document_ms: 31_000 })]);
      expect(await w.query('SELECT updated_at FROM ar_operations.job')).toEqual([{ updated_at: new Date(Date.parse(WEDNESDAY) + 31_000) }]);
    });

    it('believes nothing that a run checked before another publication was served, not even once the same release is back', async () => {
      await admit();
      const refresh = await worker('refresh');
      const unlock = () => refresh('SELECT pg_advisory_unlock_all()');
      let generation = await begin(refresh);
      for (const target of [DOC, FORM4, INDEX]) expect(await attempt(refresh, generation, target)).toBe('completed');
      const stale = async (served: string) => {
        await takeLocks(refresh);
        expect((await w.pairs()).served).toBe(served);
        await expect(call(refresh, 'run_succeed', generation), served).rejects.toMatchObject({ ...BLOCKED, message: 'The database has no evidence that this run succeeded' });
        await expect(attempt(refresh, generation, FORM4), served).rejects.toMatchObject({ ...BLOCKED, message: expect.stringContaining('another publication was served') });
        await unlock();
      };
      await unlock();
      await confirmPublication(as('writer'), w.writer, await commitB());
      await stale('fixture-b/fixture-a@1');
      await rollBackToA();
      await stale('fixture-a/-@2');
      expect(await status()).toBeUndefined();
      expect(await weeks()).toEqual([spent(2, 1)]);

      // The next run has to check everything itself.
      await takeLocks(refresh);
      await setClock('2026-12-09T12:00:00Z');
      generation = await begin(refresh);
      await expect(call(refresh, 'run_succeed', generation)).rejects.toMatchObject(BLOCKED);
      for (const target of [DOC, FORM4, INDEX]) expect(await attempt(refresh, generation, target)).toBe('completed');
      await call(refresh, 'run_succeed', generation);
      expect(await status()).toMatchObject({ status: 'success', release_id: 'fixture-a' });
    });

    it('settles an attempt as uncertain, at full cost, if another publication was served while it was open', async () => {
      await admit();
      const refresh = await worker('refresh');
      const generation = await begin(refresh);
      const receipt = await call(refresh, 'attempt_start', generation, DOC);
      await refresh('SELECT pg_advisory_unlock_all()');
      await confirmPublication(as('writer'), w.writer, await commitB());
      await rollBackToA();
      await takeLocks(refresh);
      await tick(50_000);
      expect(await call(refresh, 'attempt_finish', receipt, bytes(DOC))).toBe('uncertain');
      expect(await weeks()).toEqual([spent(1, 0, 1, { document_ms: 50_000 })]);
      expect(await w.query('SELECT last_outcome, checked_generation FROM ar_operations.targets WHERE target = $1', [DOC])).toEqual([{ last_outcome: 'uncertain', checked_generation: null }]);
      await call(refresh, 'run_fail', generation, 'build', 'test');
      expect(await status()).toMatchObject({ status: 'failed' });
    });

    it('keeps what a run checked when only reads reopen under the same ID, or a release that is not current is denied', async () => {
      await admit();
      const refresh = await worker('refresh');
      const generation = await begin(refresh);
      for (const target of [DOC, FORM4, INDEX]) await attempt(refresh, generation, target);
      await refresh('SELECT pg_advisory_unlock_all()');
      await restoreProtectedReads(as('restorer'), w.writer);
      await (await session('writer'))("SELECT activist_radar.publication_deny('fixture-p', 'test')");
      await takeLocks(refresh);
      await call(refresh, 'run_succeed', generation);
      expect(await status()).toMatchObject({ status: 'success', release_id: 'fixture-a' });
    });

    it('starts, charges and believes nothing in any phase of a pending publication, but still reports a failed run', async () => {
      await admit();
      const refresh = await worker('refresh');
      const generation = await begin(refresh);
      expect(await attempt(refresh, generation, FORM4)).toBe('completed');
      await tick();
      const receipt = await call(refresh, 'attempt_start', generation, DOC);
      const unlock = () => refresh('SELECT pg_advisory_unlock_all()');
      const refused = async (phase: string) => {
        await takeLocks(refresh);
        await expect(begin(refresh), phase).rejects.toMatchObject(PENDING);
        await expect(attempt(refresh, generation, INDEX), phase).rejects.toMatchObject(PENDING);
        await expect(call(refresh, 'run_succeed', generation), phase).rejects.toMatchObject(BLOCKED);
        await unlock();
      };
      await unlock();
      const { intentSha256 } = await proposePublication(as('refresh'), await w.intent('publish', expected.b.ref));
      await refused('proposed, with an attempt open');
      await takeLocks(refresh);
      expect(await call(refresh, 'attempt_finish', receipt, bytes(DOC))).toBe('uncertain');
      await unlock();
      await refused('proposed');
      const { sequence } = await reservePublication(as('writer'), w.writer, { intentSha256, candidate: candidateB });
      await refused('reserved');
      const reservation = { intentSha256, sequence: sequence! };
      await buildB(reservation);
      await refused('committed');
      expect(await weeks()).toEqual([spent(2, 0, 1)]);
      expect(await w.query('SELECT target, attempts, last_outcome FROM ar_operations.targets ORDER BY 1')).toEqual([
        { target: DOC, attempts: 1, last_outcome: 'uncertain' }, { target: FORM4, attempts: 1, last_outcome: 'completed' }, { target: INDEX, attempts: 0, last_outcome: null },
      ]);
      await takeLocks(refresh);
      await call(refresh, 'run_fail', generation, 'build', 'test');
      expect(await status()).toMatchObject({ status: 'failed', stage: 'build' });
      await unlock();

      await confirmPublication(as('writer'), w.writer, reservation);
      await takeLocks(refresh);
      expect(await attempt(refresh, await begin(refresh), DOC)).toBe('completed');
    });
  });

  describe('restore', () => {
    it('counts the rest of the week as spent after a restore, and does nothing before reads open', async () => {
      const refresh = await worker('refresh');
      await expect(begin(refresh)).rejects.toMatchObject({ ...BLOCKED, message: 'Protected reads are closed or frozen, or a publication is pending' });
      await refresh('SELECT pg_advisory_unlock_all()');
      await admit();
      await takeLocks(refresh);
      let generation = await begin(refresh);
      const receipt = await call(refresh, 'attempt_start', generation, DOC);

      // Reads close, and open again under the ID that a restored database gets, while the attempt is out.
      await (await session('writer'))('SELECT activist_radar.publication_close_reads()');
      await expect(begin(refresh)).rejects.toMatchObject(BLOCKED);
      await refresh('SELECT pg_advisory_unlock_all()');
      const restored = { ...w.writer, restoreId: '2'.repeat(32) };
      await restoreProtectedReads(as('restorer'), restored);
      await takeLocks(refresh);
      expect(await call(refresh, 'attempt_finish', receipt, bytes(DOC))).toBe('uncertain');
      await expect(attempt(refresh, generation, FORM4)).rejects.toMatchObject({ ...BLOCKED, message: expect.stringContaining('reads were restored') });
      expect(await weeks()).toEqual([spent(1, 0, 1)]);

      generation = await begin(refresh);
      expect(await weeks()).toEqual([EVERYTHING]);
      for (const target of [DOC, FORM4, INDEX]) await expect(call(refresh, 'attempt_start', generation, target)).rejects.toMatchObject({ ...BLOCKED, message: expect.stringContaining('is spent') });
      await call(refresh, 'run_fail', generation, 'lock', 'budget spent');
      await setClock('2026-12-07T00:00:01Z');
      generation = await begin(refresh);
      expect(await attempt(refresh, generation, FORM4)).toBe('completed');
      expect(await weeks()).toEqual([EVERYTHING, spent(1, 0, 0, { week: '2026-12-07' })]);
    });

    it('stops charges and cleanup while publication is frozen', async () => {
      await admit();
      await confirmPublication(as('writer'), w.writer, await commitB());
      await list('fixture-p');
      const refresh = await worker('refresh');
      const generation = await begin(refresh);
      await (await session('writer'))("SELECT activist_radar.publication_freeze('test')");
      await expect(call(refresh, 'attempt_start', generation, DOC)).rejects.toMatchObject(BLOCKED);
      await call(refresh, 'run_fail', generation, 'build', 'frozen');
      await expect(begin(refresh)).rejects.toMatchObject(BLOCKED);
      await refresh('SELECT pg_advisory_unlock_all()');
      await expect(prune(await worker('cleanup'), 'fixture-p')).rejects.toMatchObject({ ...BLOCKED, message: expect.stringContaining('closed or frozen') });
      expect(await releases()).toEqual(['fixture-a', 'fixture-b', 'fixture-p']);
    });
  });

  describe('cleanup', () => {
    /** Tries to prune in a session of its own, and gives the locks back. */
    async function pruneOnce(id: string) {
      const cleanup = await worker('cleanup');
      return prune(cleanup, id).finally(() => cleanup('SELECT pg_advisory_unlock_all()'));
    }
    const mustStay = async (id: string, why: string) => {
      const before = await releases();
      await expect(pruneOnce(id), why).rejects.toMatchObject({ ...BLOCKED, message: `Release ${id} must stay: ${why}` });
      expect(await releases()).toEqual(before);
    };
    /** Rows by table that carry this release ID. */
    const rowsOf = async (id: string) => {
      const tables = await w.query<{ name: string }>(`SELECT c.table_name AS name FROM information_schema.columns c JOIN information_schema.tables t USING (table_schema, table_name)
        WHERE c.table_schema = 'activist_radar' AND c.column_name = 'release_id' AND t.table_type = 'BASE TABLE' ORDER BY 1`);
      const counts = await w.query<Record<string, number>>(`SELECT ${tables.map(({ name }) => `(SELECT count(*)::INTEGER FROM activist_radar.${name} WHERE release_id = $1) AS ${name}`).join(', ')}`, [id]);
      return Object.fromEntries(Object.entries(counts[0]!).filter(([, count]) => count > 0));
    };
    const history = () => w.query(`SELECT activist_radar.publication_export() AS control, (SELECT count(*)::INTEGER FROM activist_radar.publication_markers) AS markers,
      (SELECT jsonb_agg(release_id ORDER BY release_id) FROM activist_radar.release_reservations) AS used`);

    it('removes only the listed old release, and only once its successor is confirmed', async () => {
      await admit();
      await list('fixture-p');
      const notYet = 'the last journaled step is not a confirmation or a rejection';
      await mustStay('fixture-p', notYet);
      const pending = 'a publication is pending';
      const { intentSha256 } = await proposePublication(as('refresh'), await w.intent('publish', expected.b.ref));
      await mustStay('fixture-p', pending);
      const { sequence } = await reservePublication(as('writer'), w.writer, { intentSha256, candidate: candidateB });
      await mustStay('fixture-p', pending);
      const reservation = { intentSha256, sequence: sequence! };
      await buildB(reservation);
      await mustStay('fixture-p', pending);
      await list('fixture-b');
      await mustStay('fixture-b', pending);
      await confirmPublication(as('writer'), w.writer, reservation);

      await list('fixture-a');
      for (const id of ['fixture-a', 'fixture-b']) await mustStay(id, 'it is current or previous');
      for (const id of ['fixture-c', '', "fixture-p' OR TRUE --"]) await expect(pruneOnce(id)).rejects.toMatchObject(INVALID);
      const [rows, kept] = [await rowsOf('fixture-a'), await history()];
      const before = await rowsOf('fixture-p');
      expect(before).toMatchObject({ releases: 1, release_checkpoints: 1, overview_items: expect.any(Number) });
      const prunedAt = () => w.query("SELECT pruned_at FROM ar_operations.disposable WHERE release_id = 'fixture-p'");
      // Rolled back, all of it is undone together, and the release can still be removed.
      const cleanup = await worker('cleanup');
      await cleanup('BEGIN');
      expect(await prune(cleanup, 'fixture-p')).toBe(true);
      await cleanup('ROLLBACK');
      await cleanup('SELECT pg_advisory_unlock_all()');
      expect([await rowsOf('fixture-p'), await prunedAt(), await history()]).toEqual([before, [{ pruned_at: null }], kept]);

      expect(await pruneOnce('fixture-p')).toBe(true);
      expect([await releases(), await prunedAt()]).toEqual([['fixture-a', 'fixture-b'], [{ pruned_at: new Date(WEDNESDAY) }]]);
      // What stays is its used ID and its approval, which the signed control export contains.
      expect(await rowsOf('fixture-p')).toEqual({ release_allows: 1, release_reservations: 1 });
      expect(await rowsOf('fixture-a')).toEqual(rows);
      expect(await history()).toEqual(kept);
      await (await serveGuests(as('guest'))).expectGuests('b', 'a', 1);
      expect(await pruneOnce('fixture-p')).toBe(false);
      // The journal still verifies, and the next publication step still works.
      expect(await proposePublication(as('refresh'), await w.intent('rollback', expected.a.ref))).toMatchObject({ state: 'proposed' });
    });

    it('removes a rejected candidate and keeps the prior pair, and its ID cannot be used again', async () => {
      await admit();
      const reservation = await commitB();
      await list('fixture-b');
      await list('fixture-p');
      await mustStay('fixture-b', 'a publication is pending');
      await reject(reservation);
      await mustStay('fixture-p', 'it is current or previous');
      expect(await pruneOnce('fixture-b')).toBe(true);
      expect([await releases(), await w.pairs()]).toEqual([['fixture-a', 'fixture-p'], { committed: 'fixture-a/fixture-p', served: 'fixture-a/fixture-p@0' }]);
      await (await serveGuests(as('guest'))).expectGuests('a', 'p', 0);
      expect(await w.query('SELECT state FROM activist_radar.publication_outbox')).toEqual([{ state: 'rejected' }]);
      await expect(proposePublication(as('refresh'), await w.intent('publish', expected.b.ref))).rejects.toMatchObject({ code: 'invalid' });
    });

    it('keeps a release that is held, changed, unresolved or still referred to', async () => {
      await admit();
      await confirmPublication(as('writer'), w.writer, await commitB());
      await list('fixture-p');
      // Only the operator knows these reasons. No routine derives them, so without a hold the release would go.
      for (const hold of ['retention', 'the only backup of it is not verified yet', 'an original document of it is not resolved yet']) {
        await w.query('UPDATE ar_operations.disposable SET hold = $1', [hold]);
        await mustStay('fixture-p', 'it is on hold');
      }
      await w.query('UPDATE ar_operations.disposable SET hold = NULL');

      const now = new Date().toISOString();
      await w.query("INSERT INTO activist_radar.refresh_status (status, stage, completed_at, release_id) VALUES ('success', 'complete', $1, 'fixture-p')", [now]);
      await mustStay('fixture-p', 'the last run refers to it');
      await w.query("UPDATE activist_radar.refresh_status SET release_id = 'fixture-b'");

      await w.query("UPDATE activist_radar.releases SET manifest_json = manifest_json || '{\"changed\": true}' WHERE release_id = 'fixture-p'");
      await mustStay('fixture-p', 'it is not the content that was listed');
      await w.query("UPDATE activist_radar.releases SET manifest_json = manifest_json - 'changed' WHERE release_id = 'fixture-p'");
      await w.query("UPDATE activist_radar.release_checkpoints SET checkpoint_json = '{}' WHERE release_id = 'fixture-p'");
      await mustStay('fixture-p', 'it is not the content that was listed');

      // Rows that no journaled step ever settled, for example from before the baseline.
      await w.query("INSERT INTO activist_radar.releases SELECT 'stray', built_at, schema_version, source_mode, active_ai_profile, jsonb_set(manifest_json, '{releaseId}', '\"stray\"') FROM activist_radar.releases WHERE release_id = 'fixture-p'");
      await list('stray');
      await mustStay('stray', 'it was never confirmed or rejected');
    });

    it('stops after an abandoned publication or a restore until the next one is confirmed', async () => {
      await admit();
      await confirmPublication(as('writer'), w.writer, await commitB());
      await list('fixture-p');
      const stopped = 'the last journaled step is not a confirmation or a rejection';
      const { intentSha256 } = await reserveRollback();
      await abandonPublication(as('writer'), w.writer, { intentSha256, requestedBy: 'operator', reason: 'test' });
      await mustStay('fixture-p', stopped);
      await restoreProtectedReads(as('restorer'), w.writer);
      await mustStay('fixture-p', stopped);

      await rollBackToA();
      expect(await pruneOnce('fixture-p')).toBe(true);
    });

    it('sees a denial and a hold that were committed while it waited', async () => {
      await admit();
      await confirmPublication(as('writer'), w.writer, await commitB());
      await list('fixture-p');
      const cleanup = await worker('cleanup');
      const owner = await session('owner');
      await owner('BEGIN');
      await owner("UPDATE ar_operations.disposable SET hold = 'retention'");
      const held = expect(prune(cleanup, 'fixture-p')).rejects.toMatchObject({ message: 'Release fixture-p must stay: it is on hold' });
      await waiting();
      await owner('COMMIT');
      await held;
      await w.query('UPDATE ar_operations.disposable SET hold = NULL');

      const writer = await session('writer');
      await writer('BEGIN');
      await writer("SELECT activist_radar.publication_deny('fixture-p', 'test')");
      const denied = expect(prune(cleanup, 'fixture-p')).rejects.toMatchObject({ message: 'Release fixture-p must stay: it is denied' });
      await waiting();
      await writer('COMMIT');
      await denied;
      expect(await releases()).toEqual(['fixture-a', 'fixture-b', 'fixture-p']);
    });

    it.each([
      ['manifest', 'UPDATE activist_radar.releases SET manifest_json = manifest_json ||'],
      ['checkpoint', 'UPDATE activist_radar.release_checkpoints SET checkpoint_json = checkpoint_json ||'],
    ])('keeps a release whose %s changed while it waited', async (_, update) => {
      await admit();
      await confirmPublication(as('writer'), w.writer, await commitB());
      await list('fixture-p');
      const cleanup = await worker('cleanup');
      const owner = await session('owner');
      const behind = async (end: 'COMMIT' | 'ROLLBACK') => {
        await owner('BEGIN');
        await owner(`${update} '{"changed": "${end}"}' WHERE release_id = 'fixture-p'`);
        const answer = prune(cleanup, 'fixture-p').catch((error: unknown) => error);
        await waiting();
        await owner(end);
        return answer;
      };
      const before = await rowsOf('fixture-p');
      expect(await behind('COMMIT')).toMatchObject({ ...BLOCKED, message: 'Release fixture-p must stay: it is not the content that was listed' });
      expect(await rowsOf('fixture-p')).toEqual(before);
      // A change that is taken back does not count.
      await w.query("UPDATE ar_operations.disposable SET ref = activist_radar.release_ref('fixture-p')");
      expect(await behind('ROLLBACK')).toBe(true);
      expect(await releases()).toEqual(['fixture-a', 'fixture-b']);
    });

    it('cannot delete past its row policy, even with the rights of the routine itself', async () => {
      await admit();
      await confirmPublication(as('writer'), w.writer, await commitB());
      const direct = (where = '') => admin(`SET ROLE ar_cleanup_routines; WITH gone AS (DELETE FROM activist_radar.releases ${where} RETURNING release_id) SELECT count(*) FROM gone`, database);
      expect(await direct()).toBe('0');
      await list('fixture-a');
      await list('fixture-p', 'retention');
      expect(await direct()).toBe('0');
      // With row security off, the caller gets an error and not an unfiltered delete.
      await w.query("UPDATE ar_operations.disposable SET hold = NULL WHERE release_id = 'fixture-p'");
      const cleanup = await worker('cleanup');
      await cleanup('SET row_security = off');
      await expect(prune(cleanup, 'fixture-p')).rejects.toMatchObject(DENIED);
      await cleanup('RESET row_security');
      expect(await prune(cleanup, 'fixture-p')).toBe(true);
    });
  });
});
