/**
 * Proof of the claim and acknowledge routines in postgres-dispatch.sql, on a disposable PostgreSQL 17 of its own. Releases go
 * through the real protocol, each step as its own role. Receipts are made up: nothing is signed or sent.
 * Opt in with `pnpm test:postgres:dispatch`. The closed default stays in postgres.test.ts. See docs/permissions.md.
 */
import { readFile } from 'node:fs/promises';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { buildRelease } from '../../src/db/builder.ts';
import {
  abandonPublication, admitBaseline, confirmPublication, denyRelease, LOCAL_FIXTURE_ENVIRONMENT, proposePublication, reconcilePublication,
  rejectPublication, reservePublication, restoreProtectedReads,
} from '../../src/db/publication.ts';
import { rollbackSnapshot } from '../../src/db/refresh-operations.ts';
import { LEASE_MS } from '../../src/notices/dispatcher.ts';
import { NoticeReceiptSchema, type Notice, type NoticeReceipt } from '../../src/notices/notice.ts';
import { fixtureBuild, writeFixtureFiles, type Reservation } from './fixture.ts';
import { admin, createPostgresDatabase, LOGINS, startPostgres, stopPostgres, tunnel, urlFor, type Role } from './postgres.ts';
import { candidateB, createWorld, expected, RESTORE_ID, type World } from './world.ts';

vi.mock('pg', async (importOriginal) => {
  const pg = await importOriginal<typeof import('pg')>();
  return {
    ...pg,
    Client: class extends pg.Client { constructor(config: object) { super({ ...config, stream: tunnel }); } },
    Pool: class extends pg.Pool { constructor(config: object) { super({ ...config, stream: tunnel }); } },
  };
});

const DENIED = { code: '42501' };
const NOT_OPEN = { code: 'AR001', message: 'This is not the open claim' };
const MISMATCH = { code: 'AR001', message: 'The delivery state does not match the notice' };
const stale = (reason: string) => ({ code: 'AR001', message: `The claimed notice may no longer be announced: ${reason}` });
const OTHER_ID = '2'.repeat(32);
const B: Notice = { sequence: 1, releaseId: 'fixture-b' };
const A: Notice = { sequence: 2, releaseId: 'fixture-a' };

/** The closed database plus postgres-dispatch.sql. Each test copies it. */
let layer: string;
let database: string;
let w: World;
const as = (role: Role) => ({ ...w.target, databaseUrl: urlFor(role, database) });

async function session(role: Role) {
  const client = new Client({ connectionString: urlFor(role, database) });
  client.on('error', () => undefined);
  await client.connect();
  onTestFinished(() => client.end().catch(() => undefined));
  return async <T = Record<string, unknown>>(sql: string, params?: unknown[]) => (await client.query(sql, params)).rows as T[];
}
type Session = Awaited<ReturnType<typeof session>>;

type Claim = { status: 'send'; token: string } & Notice | { status: 'off' | 'busy' | 'idle' } | { status: 'held'; reason: string };
async function claim(query: Session, token: string | null = null, restoreId: string | null = RESTORE_ID, environment: string | null = LOCAL_FIXTURE_ENVIRONMENT) {
  const [row] = await query<{ value: Claim }>('SELECT ar_dispatch.notice_claim($1, $2, $3) AS value', [environment, restoreId, token]);
  return row!.value;
}
/** Claims, expects exactly this notice, and returns the token. */
async function take(query: Session, notice: Notice, ...options: [token?: string | null, restoreId?: string]) {
  const claimed = await claim(query, ...options);
  expect(claimed).toEqual({ status: 'send', token: expect.stringMatching(/^[0-9a-f-]{36}$/), ...notice });
  return (claimed as { token: string }).token;
}
const receipt = (notice: Notice, outcome: NoticeReceipt['outcome'] = 'advanced') => NoticeReceiptSchema.parse({ ...notice, outcome });
async function acknowledge(query: Session, token: string | null, answer: unknown) {
  const [row] = await query<{ value: boolean }>('SELECT ar_dispatch.notice_acknowledge($1, $2) AS value', [token, JSON.stringify(answer)]);
  return row!.value;
}

const cutOver = (watermark: number) => w.query('INSERT INTO ar_dispatch.control (watermark) VALUES ($1)', [watermark]);
/** Sequence, state and attempts of every recorded notice. */
const deliveries = async () => (await w.query<{ row: unknown[] }>(
  'SELECT jsonb_build_array(sequence, state, attempts) AS row FROM ar_dispatch.deliveries ORDER BY sequence')).map(({ row }) => row);
/** The routines' clock stands still until a test moves it, so no result depends on how fast a test runs. */
const tick = (ms: number) => w.query("UPDATE test_clock.clock SET at = at + $1 * INTERVAL '1 millisecond'", [ms]);
/** Until this many sessions of this database wait for a lock of another. */
const waiting = (count = 1) => vi.waitFor(async () =>
  expect(await admin(`SELECT count(*) FROM pg_stat_activity WHERE datname = '${database}' AND wait_event_type = 'Lock'`)).toBe(String(count)));

async function admit() {
  await admitBaseline(as('writer'), w.writer, { current: 'fixture-a', previous: 'fixture-p' });
  await restoreProtectedReads(as('restorer'), w.writer);
}
async function reserve(operation: 'publish' | 'rollback') {
  const { intentSha256 } = await proposePublication(as('refresh'), await w.intent(operation, expected[operation === 'publish' ? 'b' : 'a'].ref));
  const { sequence } = await reservePublication(as('writer'), w.writer, { intentSha256, candidate: operation === 'publish' ? candidateB : null });
  return { intentSha256, sequence: sequence! };
}
async function buildB(reservation: Reservation) {
  await writeFixtureFiles(w.dataDir, 'b');
  await buildRelease({ ...fixtureBuild(w.dataDir, 'b', reservation), databaseUrl: as('publisher').databaseUrl });
}
async function commitB() {
  const reservation = await reserve('publish');
  await buildB(reservation);
  return reservation;
}
async function commitRollback() {
  const reservation = await reserve('rollback');
  await rollbackSnapshot({ dataDir: w.dataDir, databaseUrl: as('publisher').databaseUrl, expectedCurrent: 'fixture-b', targetReleaseId: 'fixture-a', reservation, verifyTarget: w.objects.verifyRelease });
  return reservation;
}
const confirm = (reservation: Reservation & { sequence: number }) => confirmPublication(as('writer'), w.writer, reservation);
const decision = { requestedBy: 'operator', reason: 'test' };
/** Dispatch is on since the baseline, and B is served but not announced yet. */
async function serveB() {
  await admit();
  await cutOver(0);
  await confirm(await commitB());
  return session('dispatcher');
}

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
/** Every row of the release schema, as one digest per table. */
async function releaseState() {
  const tables = (await admin("SELECT relname FROM pg_class WHERE relnamespace = 'activist_radar'::regnamespace AND relkind = 'r' ORDER BY 1", database)).split('\n');
  return admin(tables.map((table) => `SELECT '${table}', count(*), md5(string_agg(t::TEXT, '|' ORDER BY t::TEXT)) FROM activist_radar.${table} t;`).join('\n'), database);
}

describe.runIf(process.env.ACTIVIST_TEST_POSTGRES_DISPATCH === '1')('PostgreSQL dispatch', () => {
  beforeAll(async () => {
    await startPostgres();
    layer = await createPostgresDatabase();
    await admin(await readFile(new URL('postgres-dispatch.sql', import.meta.url), 'utf8'), layer);
    expect(await admin('SELECT abs(extract(epoch FROM ar_dispatch.server_now() - clock_timestamp())) < 5', layer)).toBe('t');
    // Only the superuser can replace the clock that the routines read.
    await admin(`CREATE SCHEMA test_clock;
      CREATE TABLE test_clock.clock AS SELECT '2026-12-28T12:00:00Z'::TIMESTAMPTZ AS at;
      GRANT USAGE ON SCHEMA test_clock TO ar_owner, ar_dispatch_routines;
      GRANT SELECT ON test_clock.clock TO ar_owner, ar_dispatch_routines;
      GRANT UPDATE ON test_clock.clock TO ar_owner;
      CREATE OR REPLACE FUNCTION ar_dispatch.server_now() RETURNS TIMESTAMPTZ
        LANGUAGE sql VOLATILE SET search_path = pg_catalog, pg_temp AS 'SELECT at FROM test_clock.clock'`, layer);
  }, 120_000);
  afterAll(stopPostgres);
  beforeEach(async () => {
    // The publisher may not prune, so the existing builder warns about it.
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    database = await createPostgresDatabase(layer);
    // Not copied from the template. The protocol functions that these routines call do not put temporary names last.
    await admin(`REVOKE TEMPORARY ON DATABASE ${database} FROM PUBLIC`);
    w = await createWorld({ databaseUrl: urlFor('owner', database) });
  }, 60_000);

  describe('permissions', () => {
    it('gives the dispatcher two routines and their owner only what those need, and leaves every login as closed as before', async () => {
      const closed = await grants('activist_radar', await createPostgresDatabase());
      const columns = (privilege: string, table: string, ...names: string[]) => names.map((name) => `${privilege} ${table}.${name}`);
      const toOwner = (held: string[]) => held.map((grant) => `ar_dispatch_routines ${grant}`);
      expect(await grants('activist_radar')).toEqual([...closed, ...toOwner([
        'EXECUTE guest_releases', 'EXECUTE release_ref', 'USAGE schema',
        ...columns('SELECT', 'publication_control', 'id', 'environment', 'frozen_reason'),
        ...columns('SELECT', 'served_pointer', 'id', 'current_release_id', 'previous_release_id', 'sequence'),
        ...columns('SELECT', 'publication_outbox', 'sequence', 'operation', 'prior_release_id', 'new_release_id', 'state'),
        ...columns('SELECT', 'release_allows', 'release_id', 'manifest_sha256', 'checkpoint_sha256'),
        ...columns('SELECT', 'release_denials', 'release_id'),
      ])].sort());
      expect(await grants('ar_dispatch')).toEqual(['EXECUTE notice_acknowledge', 'EXECUTE notice_claim', 'USAGE schema'].map((grant) => `ar_dispatcher ${grant}`).concat(toOwner([
        'USAGE schema', 'EXECUTE enter', 'EXECUTE served', 'EXECUTE server_now', 'SELECT control', 'SELECT deliveries', 'INSERT deliveries',
        ...columns('UPDATE', 'control', 'token', 'lease_until', 'environment', 'restore_id', 'sequence'),
        ...columns('UPDATE', 'deliveries', 'state', 'attempts', 'token', 'receipt'),
      ])).sort());

      expect(await w.query(`SELECT rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb AS wide FROM pg_roles WHERE rolname = 'ar_dispatch_routines'`)).toEqual([{ wide: false }]);
      expect(await w.query('SELECT 1 FROM pg_auth_members WHERE member >= 16384')).toEqual([]);
      // System names first and temporary ones last, so nothing a caller creates can stand in for them.
      expect(await w.query(`SELECT proname AS name, pg_get_userbyid(proowner) AS owner, prosecdef AS definer, proconfig AS config
        FROM pg_proc WHERE pronamespace = 'ar_dispatch'::regnamespace ORDER BY 1`)).toEqual([
        ['enter', 'ar_owner', true], ['notice_acknowledge', 'ar_dispatch_routines', true], ['notice_claim', 'ar_dispatch_routines', true],
        ['served', 'ar_owner', false], ['server_now', 'ar_owner', false],
      ].map(([name, owner, definer]) => ({ name, owner, definer, config: ['search_path=pg_catalog, pg_temp'] })));
      expect(await w.query("SELECT relname FROM pg_class WHERE relnamespace = 'ar_dispatch'::regnamespace AND relkind = 'r' AND NOT relrowsecurity")).toEqual([]);
    });

    it('refuses every login the tables, the helpers, the outbox and other roles, and every other login the two routines', async () => {
      await serveB();
      const routines = ["notice_claim('x', 'x')", 'notice_acknowledge(NULL, NULL)'].map((call) => `SELECT ar_dispatch.${call}`);
      for (const role of LOGINS.filter((login) => login !== 'owner')) {
        const query = await session(role);
        for (const sql of [
          ...['control', 'deliveries'].flatMap((table) => [`SELECT 1 FROM ar_dispatch.${table}`, `DELETE FROM ar_dispatch.${table}`, `TRUNCATE ar_dispatch.${table}`]),
          'INSERT INTO ar_dispatch.control (watermark) VALUES (0)', 'UPDATE ar_dispatch.control SET watermark = 0', 'UPDATE ar_dispatch.control SET token = NULL',
          "INSERT INTO ar_dispatch.deliveries (sequence, release_id, state) VALUES (1, 'x', 'withheld')", "UPDATE ar_dispatch.deliveries SET state = 'pending'",
          'SELECT ar_dispatch.enter()', 'SELECT ar_dispatch.server_now()', "SELECT ar_dispatch.served('x', 'x', 0)", ...role === 'dispatcher' ? [] : routines,
          'SELECT sequence FROM activist_radar.publication_outbox', "UPDATE activist_radar.publication_outbox SET state = 'eligible', ready_at = 'x'",
          'CREATE TABLE ar_dispatch.canary ()', 'CREATE TEMPORARY TABLE canary ()',
          ...['ar_owner', 'ar_dispatch_routines'].flatMap((name) => [`SET ROLE ${name}`, `SET SESSION AUTHORIZATION ${name}`]),
        ]) await expect(query(sql), `${role}: ${sql}`).rejects.toMatchObject(DENIED);
      }
      // The dispatcher has no right to pass on, so its grants change nothing. PostgreSQL only warns about that.
      const dispatcher = await session('dispatcher');
      const before = await grants('ar_dispatch');
      await dispatcher('GRANT EXECUTE ON FUNCTION ar_dispatch.notice_claim(TEXT, TEXT, UUID) TO PUBLIC');
      expect(await grants('ar_dispatch')).toEqual(before);
      // Neither it nor the owner of the routines can write anything about releases, not even through a later grant to a column.
      expect(await w.query(`SELECT r.name AS role, c.relname, p.name FROM unnest(ARRAY['ar_dispatcher', 'ar_dispatch_routines']) r(name), pg_class c, unnest(ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) p(name)
        WHERE c.relnamespace = 'activist_radar'::regnamespace AND c.relkind IN ('r', 'v')
          AND (has_table_privilege(r.name, c.oid, p.name) OR p.name IN ('INSERT', 'UPDATE') AND has_any_column_privilege(r.name, c.oid, p.name))`)).toEqual([]);
      for (const call of ["publication_propose('{}')", "publication_apply('{}')", "publication_deny('fixture-a', 'x')", "publication_freeze('x')", "publication_open_reads('x')", 'publication_export()', `guest_releases('${RESTORE_ID}')`]) {
        await expect(dispatcher(`SELECT activist_radar.${call}`), call).rejects.toMatchObject(DENIED);
      }
    });

    it('stays closed to every other login when someone later grants every routine to everyone', async () => {
      await serveB();
      await admin('GRANT USAGE ON SCHEMA ar_dispatch TO PUBLIC; GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ar_dispatch TO PUBLIC', database);
      for (const role of LOGINS.filter((login) => login !== 'dispatcher')) {
        const query = await session(role);
        await expect(claim(query), role).rejects.toMatchObject(DENIED);
        await expect(acknowledge(query, null, receipt(B)), role).rejects.toMatchObject(DENIED);
        await expect(query('SELECT ar_dispatch.enter()'), role).rejects.toMatchObject(DENIED);
      }
      expect(await deliveries()).toEqual([]);
    });
  });

  describe('what can be claimed', () => {
    it('is each release of a real A -> B -> A once it is confirmed, and nothing outside the delivery tables changes', async () => {
      const dispatcher = await session('dispatcher');
      expect(await claim(dispatcher)).toEqual({ status: 'off' });
      await cutOver(0);
      expect(await claim(dispatcher)).toEqual({ status: 'held', reason: 'wrong-environment' }); // No baseline yet.
      await admit();
      const nothing = async (phase: string) => expect(await claim(dispatcher), phase).toEqual({ status: 'idle' });
      await nothing('baseline');
      const { intentSha256 } = await proposePublication(as('refresh'), await w.intent('publish', expected.b.ref));
      await nothing('proposed');
      const { sequence } = await reservePublication(as('writer'), w.writer, { intentSha256, candidate: candidateB });
      await nothing('reserved');
      await buildB({ intentSha256, sequence: sequence! });
      await nothing('committed');
      await confirm({ intentSha256, sequence: sequence! });

      const before = await releaseState();
      const token = await take(dispatcher, B);
      expect(await acknowledge(dispatcher, token, receipt(B))).toBe(true);
      await nothing('delivered');
      expect(await releaseState()).toBe(before);

      const rollback = await commitRollback();
      await nothing('rollback committed');
      await confirm(rollback);
      expect(await w.query('SELECT previous_release_id FROM activist_radar.served_pointer')).toEqual([{ previous_release_id: null }]);
      expect(await acknowledge(dispatcher, await take(dispatcher, A), receipt(A))).toBe(true);
      await nothing('rollback delivered');
      expect(await w.query('SELECT sequence, release_id, state, attempts, receipt FROM ar_dispatch.deliveries ORDER BY 1')).toEqual(
        [B, A].map((notice) => ({ sequence: notice.sequence, release_id: notice.releaseId, state: 'delivered', attempts: 1, receipt: receipt(notice) })));
      expect(await w.query('SELECT sequence, state FROM activist_radar.publication_outbox ORDER BY 1')).toEqual([{ sequence: 1, state: 'eligible' }, { sequence: 2, state: 'eligible' }]);
    });

    it('is nothing up to the cutover, and leaves no trace of that history', async () => {
      await admit();
      await confirm(await commitB());
      await cutOver(1);
      await expect(cutOver(0)).rejects.toMatchObject({ code: '23505' });
      const dispatcher = await session('dispatcher');
      // Asking again while there is no claim to clear writes no new version of the row.
      const version = () => w.query('SELECT xmin::TEXT, ctid::TEXT FROM ar_dispatch.control');
      const before = await version();
      expect(await claim(dispatcher)).toEqual({ status: 'idle' });
      expect(await claim(dispatcher, null, OTHER_ID)).toEqual({ status: 'held', reason: 'reads-closed' });
      expect(await version()).toEqual(before);
      await confirm(await commitRollback());
      await take(dispatcher, A);
      expect(await deliveries()).toEqual([[2, 'pending', 1]]);
    });

    it('is never a sequence that was abandoned, overtaken by a denial or rejected', async () => {
      await admit();
      await cutOver(0);
      const dispatcher = await session('dispatcher');
      const nothing = async (phase: string) => expect(await claim(dispatcher), phase).toEqual({ status: 'idle' });
      await abandonPublication(as('writer'), w.writer, { intentSha256: (await reserve('publish')).intentSha256, ...decision });
      await nothing('abandoned');
      // A denial that lands once the confirmation is journaled, but not applied yet. See safety.test.ts.
      const reservation = await commitB();
      const journal = { ...w.journal, append: async (...args: Parameters<typeof w.journal.append>) => {
        await w.journal.append(...args);
        await denyRelease(as('writer'), 'fixture-b', 'test');
      } };
      await expect(confirmPublication(as('writer'), { ...w.writer, journal }, reservation)).rejects.toMatchObject({ code: 'policy' });
      await nothing('overtaken');
      await reconcilePublication(as('writer'), w.writer);
      await nothing('reconciled');
      await rejectPublication(as('writer'), w.writer, { ...reservation, ...decision });
      await nothing('rejected');
      expect(await w.query('SELECT sequence, state FROM activist_radar.publication_reservations ORDER BY 1')).toEqual([{ sequence: 1, state: 'abandoned' }, { sequence: 2, state: 'rejected' }]);
      expect(await deliveries()).toEqual([]);
    });

    it('is nothing while any proof is missing. A claim made before that cannot be settled, and the notice stays', async () => {
      const dispatcher = await serveB();
      const control = 'UPDATE activist_radar.publication_control SET';
      const outbox = 'UPDATE activist_radar.publication_outbox SET';
      const served = 'UPDATE activist_radar.served_pointer SET previous_release_id =';
      const manifest = "UPDATE activist_radar.releases SET manifest_json = manifest_json";
      // As the superuser with the protocol's own triggers off. Real changes like these cannot be undone. Undoing them shows that the notice was kept.
      const cases: Array<[label: string, reason: string, change: string, undo: string]> = [
        ['frozen', 'publication-frozen', `${control} frozen_reason = 'test'`, `${control} frozen_reason = NULL`],
        ['another environment', 'wrong-environment', `${control} environment = 'production'`, `${control} environment = '${LOCAL_FIXTURE_ENVIRONMENT}'`],
        ['reads closed', 'reads-closed', `${control} restore_id = NULL`, `${control} restore_id = '${RESTORE_ID}'`],
        ['reads open under another ID', 'reads-closed', `${control} restore_id = '${OTHER_ID}'`, `${control} restore_id = '${RESTORE_ID}'`],
        ['denied', 'reads-closed', "INSERT INTO activist_radar.release_denials VALUES ('fixture-b', 1, 'test', 'x')", 'DELETE FROM activist_radar.release_denials'],
        ['approved by another confirmation', 'reads-closed', "UPDATE activist_radar.release_allows SET generation = generation + 100 WHERE release_id = 'fixture-b'",
          "UPDATE activist_radar.release_allows SET generation = generation - 100 WHERE release_id = 'fixture-b'"],
        ['reservation rejected', 'reads-closed', "UPDATE activist_radar.publication_reservations SET state = 'rejected'",
          "UPDATE activist_radar.publication_reservations SET state = 'confirmed'"],
        ['reservation for another intent', 'reads-closed', "UPDATE activist_radar.publication_reservations SET intent_text = intent_text || ' '",
          'UPDATE activist_radar.publication_reservations SET intent_text = rtrim(intent_text)'],
        ['confirmation marker superseded', 'reads-closed', "UPDATE activist_radar.publication_markers SET superseded = TRUE WHERE kind = 'confirm'",
          'UPDATE activist_radar.publication_markers SET superseded = FALSE'],
        ['outbox names another release', 'ledger-mismatch', `${outbox} new_release_id = 'fixture-p'`, `${outbox} new_release_id = 'fixture-b'`],
        ['outbox not eligible', 'ledger-mismatch', `${outbox} state = 'ineligible', ready_at = NULL`, `${outbox} state = 'eligible', ready_at = 'x'`],
        ['previous release missing', 'ledger-mismatch', `${served} NULL`, `${served} 'fixture-a'`],
        ['previous release replaced by another approved one', 'ledger-mismatch', `${served} 'fixture-p'`, `${served} 'fixture-a'`],
        ['current release changed', 'release-damaged', `${manifest} || '{"x":1}' WHERE release_id = 'fixture-b'`, `${manifest} - 'x' WHERE release_id = 'fixture-b'`],
        ['previous release changed', 'release-damaged', `${manifest} || '{"x":1}' WHERE release_id = 'fixture-a'`, `${manifest} - 'x' WHERE release_id = 'fixture-a'`],
        ['previous release without approval', 'release-damaged', "UPDATE activist_radar.release_allows SET release_id = 'gone' WHERE release_id = 'fixture-a'",
          "UPDATE activist_radar.release_allows SET release_id = 'fixture-a' WHERE release_id = 'gone'"],
      ];
      let attempts = 0;
      for (const [label, reason, change, undo] of cases) {
        const token = await take(dispatcher, B);
        attempts++;
        await admin(`SET session_replication_role = replica; ${change}`, database);
        await expect(acknowledge(dispatcher, token, receipt(B)), label).rejects.toMatchObject(stale(reason));
        // Trying again ends the claim, and nobody gets another one.
        for (const again of [token, null]) expect(await claim(dispatcher, again), label).toEqual({ status: 'held', reason });
        await expect(acknowledge(dispatcher, token, receipt(B)), label).rejects.toMatchObject(NOT_OPEN);
        await admin(`SET session_replication_role = replica; ${undo}`, database);
        expect(await deliveries(), label).toEqual([[1, 'pending', attempts]]);
      }
      for (const [restoreId, environment, reason] of [
        [OTHER_ID, LOCAL_FIXTURE_ENVIRONMENT, 'reads-closed'], [null, LOCAL_FIXTURE_ENVIRONMENT, 'reads-closed'],
        [RESTORE_ID, 'production', 'wrong-environment'], [RESTORE_ID, null, 'wrong-environment'],
      ] as const) expect(await claim(dispatcher, null, restoreId, environment)).toEqual({ status: 'held', reason });
      expect(await acknowledge(dispatcher, await take(dispatcher, B), receipt(B))).toBe(true);
    });
  });

  describe('a claim', () => {
    it('is the only one for as long as the lease in the accepted dispatcher, by the database clock', async () => {
      const [one, two] = [await serveB(), await session('dispatcher')];
      const first = await take(one, B);
      for (const token of [null, '00000000-0000-4000-8000-000000000000']) expect(await claim(two, token)).toEqual({ status: 'busy' });
      await tick(LEASE_MS - 1);
      expect(await claim(two)).toEqual({ status: 'busy' });
      await tick(1);
      await expect(acknowledge(one, first, receipt(B))).rejects.toMatchObject(NOT_OPEN);
      const second = await take(two, B);
      expect(await claim(one, first)).toEqual({ status: 'busy' });
      // The first send did arrive, so the receiver knows the notice already. Only the open claim can settle it.
      await expect(acknowledge(one, first, receipt(B))).rejects.toMatchObject(NOT_OPEN);
      await tick(LEASE_MS - 1);
      expect(await acknowledge(two, second, receipt(B, 'duplicate'))).toBe(true);
      expect(await claim(one)).toEqual({ status: 'idle' });
      expect(await deliveries()).toEqual([[1, 'delivered', 2]]);
    });

    it('is renewed for another try with a new token, which replaces the old one', async () => {
      const [one, two] = [await serveB(), await session('dispatcher')];
      const first = await take(one, B);
      await tick(LEASE_MS - 1);
      const second = await take(one, B, first);
      expect(second).not.toBe(first);
      expect(await claim(one, first)).toEqual({ status: 'busy' });
      await expect(acknowledge(one, first, receipt(B))).rejects.toMatchObject(NOT_OPEN);
      await tick(LEASE_MS - 1);
      expect(await claim(two)).toEqual({ status: 'busy' });
      expect(await acknowledge(one, second, receipt(B))).toBe(true);
      expect(await deliveries()).toEqual([[1, 'delivered', 2]]);
    });

    it('is settled only by the exact receipt, and the same call again changes nothing, even after a denial', async () => {
      const dispatcher = await serveB();
      const token = await take(dispatcher, B);
      const invalid = { code: 'AR004' };
      const refused = { code: 'AR003' };
      for (const [answer, error] of [
        [null, invalid], [[], invalid], ['advanced', invalid], [{}, invalid], [B, invalid], [{ ...B, outcome: 'ok' }, invalid], [{ ...B, outcome: null }, invalid],
        [receipt({ ...B, sequence: 2 }), invalid], [receipt({ ...B, releaseId: 'fixture-a' }), invalid], [{ ...receipt(B), sequence: '1' }, invalid],
        [{ ...receipt(B), extra: true }, invalid], [receipt(B, 'older'), refused], [receipt(B, 'conflict'), refused],
      ] as const) await expect(acknowledge(dispatcher, token, answer), JSON.stringify(answer)).rejects.toMatchObject(error);
      await expect(acknowledge(dispatcher, null, receipt(B))).rejects.toMatchObject(NOT_OPEN);
      expect(await deliveries()).toEqual([[1, 'pending', 1]]);

      expect(await acknowledge(dispatcher, token, receipt(B))).toBe(true);
      const settled = await w.query('SELECT * FROM ar_dispatch.deliveries');
      const replay = async () => {
        expect(await acknowledge(dispatcher, token, receipt(B))).toBe(false);
        for (const other of [receipt(B, 'duplicate'), null]) await expect(acknowledge(dispatcher, token, other)).rejects.toMatchObject(refused);
        expect(await w.query('SELECT * FROM ar_dispatch.deliveries')).toEqual(settled);
      };
      await replay();
      await tick(LEASE_MS);
      await denyRelease(as('writer'), 'fixture-b', 'test');
      await replay();
      expect(await claim(dispatcher)).toEqual({ status: 'held', reason: 'reads-closed' });
    });

    it('ends when the owner moves the cutover past it, but a notice that was settled before stays settled', async () => {
      const dispatcher = await serveB();
      const moveCutover = (watermark: number) => w.query('UPDATE ar_dispatch.control SET watermark = $1', [watermark]);
      const token = await take(dispatcher, B);
      await moveCutover(1);
      await expect(acknowledge(dispatcher, token, receipt(B))).rejects.toMatchObject(stale('not due'));
      expect(await claim(dispatcher, token)).toEqual({ status: 'idle' });
      expect(await deliveries()).toEqual([[1, 'pending', 1]]);

      await moveCutover(0);
      const settled = await take(dispatcher, B);
      expect(await acknowledge(dispatcher, settled, receipt(B))).toBe(true);
      await moveCutover(1);
      expect(await acknowledge(dispatcher, settled, receipt(B))).toBe(false);
      expect(await deliveries()).toEqual([[1, 'delivered', 2]]);
    });

    it('is made and settled only with its own pending delivery row', async () => {
      const dispatcher = await serveB();
      const token = await take(dispatcher, B);
      const change = (set: string) => w.query(`UPDATE ar_dispatch.deliveries SET ${set}`);
      await change("release_id = 'fixture-a'");
      await expect(acknowledge(dispatcher, token, receipt(B))).rejects.toMatchObject(MISMATCH);
      await expect(claim(dispatcher, token)).rejects.toMatchObject(MISMATCH);
      await change("release_id = 'fixture-b', state = 'withheld'");
      await expect(acknowledge(dispatcher, token, receipt(B))).rejects.toMatchObject(stale('not due'));
      expect(await deliveries()).toEqual([[1, 'withheld', 1]]);
      await w.query('DELETE FROM ar_dispatch.deliveries');
      await expect(acknowledge(dispatcher, token, receipt(B))).rejects.toMatchObject(MISMATCH);
      expect(await deliveries()).toEqual([]);
      // None of those refusals ended the claim, and claiming again records the notice anew.
      expect(await acknowledge(dispatcher, await take(dispatcher, B, token), receipt(B))).toBe(true);
      expect(await deliveries()).toEqual([[1, 'delivered', 1]]);
    });

    it.each(['superseded', 'withheld'] as const)('ends when a rollback is confirmed. The release it announced is %s, and the next notice takes its place', async (state) => {
      const dispatcher = await serveB();
      const token = await take(dispatcher, B);
      if (state === 'withheld') {
        await denyRelease(as('writer'), 'fixture-b', 'test');
        await expect(acknowledge(dispatcher, token, receipt(B))).rejects.toMatchObject(stale('reads-closed'));
      }
      await confirm(await commitRollback());
      for (const notice of [B, A]) await expect(acknowledge(dispatcher, token, receipt(notice))).rejects.toMatchObject(stale('superseded'));
      const next = await take(dispatcher, A, token);
      expect(await deliveries()).toEqual([[1, state, 1], [2, 'pending', 1]]);
      await expect(acknowledge(dispatcher, next, receipt(B))).rejects.toMatchObject({ code: 'AR004' });
      expect(await acknowledge(dispatcher, next, receipt(A))).toBe(true);
      expect(await deliveries()).toEqual([[1, state, 1], [2, 'delivered', 1]]);
    });

    it('ends when reads close for a restore, and the same notice is sent again once they open under the new ID', async () => {
      const dispatcher = await serveB();
      const token = await take(dispatcher, B);
      await restoreProtectedReads(as('restorer'), { ...w.writer, restoreId: OTHER_ID });
      await expect(acknowledge(dispatcher, token, receipt(B))).rejects.toMatchObject(stale('reads-closed'));
      expect(await claim(dispatcher, token)).toEqual({ status: 'held', reason: 'reads-closed' });
      expect(await acknowledge(dispatcher, await take(dispatcher, B, null, OTHER_ID), receipt(B, 'duplicate'))).toBe(true);
      expect(await deliveries()).toEqual([[1, 'delivered', 2]]);
    });
  });

  describe('races', () => {
    it('gives one of two simultaneous dispatchers the claim, and the other one only if the first is rolled back', async () => {
      const [one, two] = [await serveB(), await session('dispatcher')];
      for (const level of ['REPEATABLE READ', 'SERIALIZABLE']) {
        await one(`BEGIN ISOLATION LEVEL ${level}`);
        await expect(claim(one), level).rejects.toMatchObject({ code: 'AR001', message: 'This routine needs READ COMMITTED' });
        await one('ROLLBACK');
      }
      await one('BEGIN');
      const lost = await take(one, B);
      const other = take(two, B);
      await waiting();
      await one('ROLLBACK');
      const token = await other;
      await expect(acknowledge(one, lost, receipt(B))).rejects.toMatchObject(NOT_OPEN);
      expect(await deliveries()).toEqual([[1, 'pending', 1]]);

      await tick(LEASE_MS);
      await one('BEGIN');
      const kept = await take(one, B);
      const refused = claim(two, token);
      await waiting();
      await one('COMMIT');
      expect(await refused).toEqual({ status: 'busy' });

      // The same receipt twice at once settles once.
      await one('BEGIN');
      expect(await acknowledge(one, kept, receipt(B))).toBe(true);
      const again = acknowledge(two, kept, receipt(B));
      await waiting();
      await one('COMMIT');
      expect(await again).toBe(false);
      expect(await deliveries()).toEqual([[1, 'delivered', 2]]);
    });

    it('lets no claim or receipt pass a denial, freeze or closing of reads that is just being committed', async () => {
      const dispatcher = await serveB();
      const [writer, restorer] = [await session('writer'), await session('restorer')];
      /** What a routine answers that ran into this uncommitted change, and had to wait until it ended. */
      const behind = async (other: Session, sql: string, end: 'COMMIT' | 'ROLLBACK', routine: () => Promise<unknown>) => {
        await other('BEGIN');
        await other(sql);
        const answer = routine().catch((error: unknown) => error);
        await waiting();
        await other(end);
        return answer;
      };
      const close = 'SELECT activist_radar.publication_close_reads()';
      expect(await behind(restorer, close, 'ROLLBACK', () => claim(dispatcher))).toMatchObject({ status: 'send' });
      await tick(LEASE_MS);
      expect(await behind(restorer, close, 'COMMIT', () => claim(dispatcher))).toEqual({ status: 'held', reason: 'reads-closed' });
      await restoreProtectedReads(as('restorer'), w.writer);
      const token = await take(dispatcher, B);
      expect(await behind(writer, "SELECT activist_radar.publication_deny('fixture-b', 'test')", 'COMMIT', () => acknowledge(dispatcher, token, receipt(B)))).toMatchObject(stale('reads-closed'));
      expect(await behind(writer, "SELECT activist_radar.publication_freeze('test')", 'COMMIT', () => claim(dispatcher, token))).toEqual({ status: 'held', reason: 'publication-frozen' });
      expect(await deliveries()).toEqual([[1, 'pending', 2]]);
    });

    it('waits for a confirmation that is just being applied, and then claims only the new release', async () => {
      const dispatcher = await serveB();
      const token = await take(dispatcher, B);
      const rollback = await commitRollback();
      // Stops once the confirmation is journaled, so that this test can apply it in a transaction of its own.
      let marker = '';
      const journal = { ...w.journal, append: async (...args: Parameters<typeof w.journal.append>) => {
        await w.journal.append(...args);
        marker = args[1].markerText;
        throw new Error('Simulated crash');
      } };
      await expect(confirmPublication(as('writer'), { ...w.writer, journal }, rollback)).rejects.toThrow('Simulated crash');
      const writer = await session('writer');
      await writer('BEGIN');
      await writer('SELECT activist_radar.publication_apply($1)', [marker]);
      const late = acknowledge(dispatcher, token, receipt(B)).catch((error: unknown) => error);
      await waiting();
      await writer('COMMIT');
      expect(await late).toMatchObject(stale('superseded'));
      await take(dispatcher, A, token);
      expect(await deliveries()).toEqual([[1, 'superseded', 1], [2, 'pending', 1]]);
    });

    it('makes a denial wait until an open claim is committed, and checks the time only after its own wait', async () => {
      const dispatcher = await serveB();
      const writer = await session('writer');
      await dispatcher('BEGIN');
      const token = await take(dispatcher, B);
      const denied = writer("SELECT activist_radar.publication_deny('fixture-p', 'test')");
      await waiting();
      await dispatcher('COMMIT');
      await denied;

      await writer('BEGIN');
      await writer("SELECT activist_radar.publication_deny('fixture-a', 'test')");
      const late = acknowledge(dispatcher, token, receipt(B)).catch((error: unknown) => error);
      await waiting();
      await tick(LEASE_MS);
      await writer('ROLLBACK');
      expect(await late).toMatchObject(NOT_OPEN);
      expect(await deliveries()).toEqual([[1, 'pending', 1]]);
    });

    it('starts the lease after a wait for the delivery row, and refuses a receipt whose claim ended during one', async () => {
      const [one, two, owner] = [await serveB(), await session('dispatcher'), await session('owner')];
      const first = await take(one, B);
      /** What a routine answers that had to wait for the delivery row while this much time passed. */
      const after = async (ms: number, routine: () => Promise<unknown>) => {
        await owner('BEGIN');
        await owner('SELECT 1 FROM ar_dispatch.deliveries WHERE sequence = 1 FOR UPDATE');
        const answer = routine().catch((error: unknown) => error);
        await waiting();
        await tick(ms);
        await owner('COMMIT');
        return answer;
      };
      const renewed = await after(LEASE_MS, () => claim(one, first));
      expect(renewed).toMatchObject({ status: 'send', ...B });
      expect(await claim(two)).toEqual({ status: 'busy' });
      await tick(LEASE_MS - 1);
      expect(await claim(two)).toEqual({ status: 'busy' });
      expect(await after(1, () => acknowledge(one, (renewed as { token: string }).token, receipt(B)))).toMatchObject(NOT_OPEN);
      expect(await deliveries()).toEqual([[1, 'pending', 2]]);
      expect(await acknowledge(two, await take(two, B), receipt(B, 'duplicate'))).toBe(true);
    });
  });
});
