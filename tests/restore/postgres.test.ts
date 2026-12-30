/**
 * The database permission and concurrency proof, on a disposable PostgreSQL 17 with one real session per connection.
 * Opt in with `pnpm test:postgres`. It needs Docker and the local image postgres:17-alpine. See docs/permissions.md.
 */
import { readFile } from 'node:fs/promises';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { clearPoisonFilings, recordPoisonFailure } from '../../src/cli/refresh-state.ts';
import { buildRelease } from '../../src/db/builder.ts';
import { acquireBuildLock } from '../../src/db/lock.ts';
import { openDatabase } from '../../src/db/pg-client.ts';
import {
  abandonPublication, admitBaseline, confirmPublication, denyRelease, proposePublication, readProtectedReleaseIds, reservePublication, restoreProtectedReads,
  withPublicationLocks,
} from '../../src/db/publication.ts';
import { checkRefresh, rollbackSnapshot, writeRefreshStatus } from '../../src/db/refresh-operations.ts';
import { SnapshotManager } from '../../src/db/snapshot-manager.ts';
import { createApp } from '../../src/server/app.ts';
import { canonicalJson } from '../../src/shared/hash.ts';
import type { DemoSnapshotPayload } from '../../src/shared/demo-contract.ts';
import { fixtureBuild, guestMetadata, writeFixtureFiles, type FixtureName, type Reservation } from './fixture.ts';
import {
  admin, applyMigration, createOpenDatabase, createPostgresDatabase, createSiteDatabase, localDockerEndpoint, LOGINS, migrate, MIGRATED, previousVersion, roleName,
  ROLES, SITE_LOGINS, startPostgres, stopPostgres, tunnel, urlFor, V4, type Role,
} from './postgres.ts';
import { candidateB, createWorld, expected, frozenRoutes, RESTORE_ID, serveGuests, type World } from './world.ts';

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

let database: string;
let w: World;
const as = (role: Role) => ({ ...w.target, databaseUrl: urlFor(role, database) });

/** One open session, closed when the test ends. */
async function session(role: Role, inDatabase = database) {
  const client = new Client({ connectionString: urlFor(role, inDatabase) });
  // A test may kill it.
  client.on('error', () => undefined);
  await client.connect();
  onTestFinished(() => client.end().catch(() => undefined));
  const query = async <T = Record<string, unknown>>(sql: string, params?: unknown[]) => (await client.query(sql, params)).rows as T[];
  return Object.assign(query, {
    /** The number of rows a write changed. */
    count: async (sql: string) => (await client.query(sql)).rowCount,
  });
}
type Session = Awaited<ReturnType<typeof session>>;

async function expectDenied(query: Session, statements: string[]) {
  for (const sql of statements) await expect(query(sql), sql).rejects.toMatchObject(DENIED);
}

/** Every privilege that anyone but the owner holds in the schema, and the objects it covers. */
async function grants(query: World['query']) {
  const rows = await query<{ held: string; objects: string[] }>(`
    WITH acl(object, items) AS (
      SELECT 'schema', nspacl FROM pg_namespace WHERE nspname = 'activist_radar'
      UNION ALL SELECT relname, relacl FROM pg_class WHERE relnamespace = 'activist_radar'::regnamespace
      UNION ALL SELECT c.relname || '.' || t.attname, t.attacl
        FROM pg_class c JOIN pg_attribute t ON t.attrelid = c.oid WHERE c.relnamespace = 'activist_radar'::regnamespace
      UNION ALL SELECT proname, coalesce(proacl, acldefault('f', proowner)) FROM pg_proc WHERE pronamespace = 'activist_radar'::regnamespace
    ), entries AS (
      SELECT object, concat_ws(' ', CASE grantee WHEN 0 THEN 'PUBLIC' ELSE pg_get_userbyid(grantee) END, privilege_type,
        CASE WHEN is_grantable THEN 'WITH GRANT OPTION' END) AS held
      FROM acl, aclexplode(items) WHERE grantee <> 'ar_owner'::regrole
    )
    SELECT held, array_agg(object::TEXT ORDER BY object::TEXT COLLATE "C") AS objects FROM entries GROUP BY held`);
  return Object.fromEntries(rows.map(({ held, objects }) => [held, objects]));
}

const VIEWS = ['protected_releases', 'unprotected_legacy_releases'];

/** PUBLIC, anon and authenticated hold nothing in a database without the role setup, and are refused when they try. */
async function expectClosed(name: string) {
  const owner = await session('owner', name);
  expect(Object.keys(await grants(owner)).filter((held) => /^(PUBLIC|anon|authenticated) /.test(held))).toEqual([]);
  const relations = await owner<{ name: string; kind: string; options: string[] | null }>(
    "SELECT relname AS name, relkind AS kind, reloptions AS options FROM pg_class WHERE relnamespace = 'activist_radar'::regnamespace AND relkind IN ('r', 'v') ORDER BY 1");
  const views = relations.filter(({ kind }) => kind === 'v');
  expect(views.map((view) => [view.name, view.options])).toEqual(VIEWS.map((view) => [view, ['security_invoker=true']]));
  const attempts = [
    ...relations.map((relation) => `SELECT 1 FROM activist_radar.${relation.name}`),
    ...relations.filter(({ kind }) => kind === 'r').map((relation) => `TRUNCATE activist_radar.${relation.name} CASCADE`),
    'SELECT manifest_json FROM activist_radar.releases', 'SELECT cache_key FROM activist_radar.campaign_extractions_13d',
    "SELECT activist_radar.publication_deny('fixture-a', 'x')",
  ];
  for (const role of ['anon', 'authenticated'] as const) await expectDenied(await session(role, name), attempts);
  // The same with access to the schema itself, as the monitor has, so that each object must refuse on its own.
  await owner('GRANT USAGE ON SCHEMA activist_radar TO anon');
  await expectDenied(await session('anon', name), attempts);
  await owner('REVOKE USAGE ON SCHEMA activist_radar FROM anon');
}

/** Admits A and P and opens protected reads, each as its own role. */
async function admit() {
  await admitBaseline(as('writer'), w.writer, { current: 'fixture-a', previous: 'fixture-p' });
  await restoreProtectedReads(as('restorer'), w.writer);
}

async function reserveB(): Promise<Reservation & { sequence: number }> {
  const { intentSha256 } = await proposePublication(as('refresh'), await w.intent('publish', expected.b.ref));
  const { sequence } = await reservePublication(as('writer'), w.writer, { intentSha256, candidate: candidateB });
  return { intentSha256, sequence: sequence! };
}

/** Builds B. `beforeCommit` runs once every row of B is written, but before the locks are checked and the pointer moves. */
async function buildB(role: Role, reservation?: Reservation, beforeCommit = async () => {}) {
  await writeFixtureFiles(w.dataDir, 'b');
  const options = fixtureBuild(w.dataDir, 'b', reservation);
  return buildRelease({
    ...options, databaseUrl: as(role).databaseUrl,
    onBeforeCommit: async (conn) => { await options.onBeforeCommit!(conn); await beforeCommit(); },
  });
}

const releasesIn = async (query: Session, table: string) =>
  (await query<{ release_id: string }>(`SELECT DISTINCT release_id FROM activist_radar.${table} ORDER BY 1`)).map((row) => row.release_id);

/** Fresh copies of the publication code, which share no lock registry with this process, as another runner would. */
async function otherRunner() {
  vi.resetModules();
  return { ...await import('../../src/db/publication.ts'), ...await import('../../src/db/lock.ts') };
}

describe.runIf(process.env.ACTIVIST_TEST_POSTGRES === '1')('PostgreSQL permissions', () => {
  beforeAll(startPostgres, 120_000);
  afterAll(stopPostgres);
  beforeEach(async () => {
    // The publisher may not prune, so the existing builder warns about it.
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    database = await createPostgresDatabase();
    w = await createWorld({ databaseUrl: urlFor('owner', database) });
  }, 60_000);

  describe('catalog', () => {
    it('runs PostgreSQL 17, and no role or owner here can bypass row security', async () => {
      const [version] = await w.query<{ v: string }>("SELECT current_setting('server_version_num') AS v");
      expect(Math.floor(Number(version!.v) / 10_000)).toBe(17);
      expect(await w.query(`SELECT rolname FROM pg_roles WHERE (rolsuper OR rolbypassrls) AND rolname NOT LIKE 'pg\\_%' ORDER BY 1`)).toEqual([{ rolname: 'postgres' }]);
      expect(await w.query('SELECT 1 FROM pg_auth_members WHERE member >= 16384')).toEqual([]);
    });

    it('enables row security on every table and pins the search path of every SECURITY DEFINER function', async () => {
      expect(await w.query(`SELECT relname FROM pg_class WHERE relnamespace = 'activist_radar'::regnamespace AND relkind IN ('r', 'p') AND NOT relrowsecurity`)).toEqual([]);
      expect(await w.query(`SELECT proname FROM pg_proc WHERE pronamespace = 'activist_radar'::regnamespace
        AND (pg_get_userbyid(proowner) <> 'ar_owner' OR prosecdef AND NOT coalesce(proconfig @> ARRAY['search_path=""'], FALSE))`)).toEqual([]);
    });

    // The next three use databases without the role setup, which would take back whatever a migration forgot.
    it('closes a fresh and an upgraded database that started out open to everyone', async () => {
      await createOpenDatabase('ar_fixture_fresh');
      await migrate('ar_fixture_fresh');
      for (const name of ['ar_fixture_fresh', MIGRATED]) await expectClosed(name);
    });

    it('closes an open v4 database, and one that was opened again later, without touching its releases', async () => {
      const name = await createPostgresDatabase(V4);
      const [owner, anon] = [await session('owner', name), await session('anon', name)];
      const releases = () => owner('SELECT * FROM activist_radar.releases ORDER BY release_id');
      const before = await releases();
      expect(before).toHaveLength(2);
      const truncate = async () => {
        await anon('BEGIN');
        await anon('TRUNCATE activist_radar.overview_items').finally(() => anon('ROLLBACK'));
      };
      // What v4 left open: through PUBLIC alone, anyone could empty a table and see past row security.
      await truncate();
      expect(await anon('SELECT release_id FROM activist_radar.protected_releases ORDER BY 1')).toEqual([{ release_id: 'fixture-a' }, { release_id: 'fixture-p' }]);
      expect(await anon('SELECT release_id FROM activist_radar.releases')).toEqual([]);
      await migrate(name);
      await expectClosed(name);

      await owner('GRANT ALL ON SCHEMA activist_radar TO PUBLIC');
      await owner('GRANT ALL ON ALL TABLES IN SCHEMA activist_radar TO PUBLIC');
      await owner('GRANT SELECT (manifest_json) ON activist_radar.releases TO PUBLIC');
      await owner('GRANT ALL ON ALL FUNCTIONS IN SCHEMA activist_radar TO PUBLIC');
      await truncate();
      expect(await anon('SELECT release_id FROM activist_radar.protected_releases')).toEqual([]);
      for (const view of VIEWS) await owner(`ALTER VIEW activist_radar.${view} RESET (security_invoker)`);
      // On its own, as an existing database gets it: the protocol migration also closes the functions.
      await owner(await readFile(new URL('../../supabase/migrations/20261229000000_schema_permissions.sql', import.meta.url), 'utf8'));
      await expectClosed(name);
      expect(await releases()).toEqual(before);
    });

    it('keeps every role and the release views as they are when the migrations run again', async () => {
      const before = await grants(w.query);
      await w.query('GRANT ALL ON ALL TABLES IN SCHEMA activist_radar TO PUBLIC');
      await migrate(database);
      expect(await grants(w.query)).toEqual(before);
      expect(await w.legacyGuests()).toEqual(['fixture-a', 'fixture-p', null]);

      await admit();
      const { expectGuests } = await serveGuests(as('guest'));
      const reservation = await reserveB();
      expect(await w.db.withConnection(readProtectedReleaseIds)).toEqual(['fixture-a', 'fixture-b', 'fixture-p']);
      await expectGuests('a', 'p', 0);
      const guest = await session('guest');
      await expectDenied(guest, VIEWS.map((view) => `SELECT * FROM activist_radar.${view}`));
      await w.query(`GRANT SELECT ON ${VIEWS.map((view) => `activist_radar.${view}`).join(', ')} TO ar_guest`);
      // Row security applies to the caller, who also needs the tables behind the view.
      await expectDenied(guest, VIEWS.map((view) => `SELECT * FROM activist_radar.${view}`));
      await buildB('publisher', reservation);
      await confirmPublication(as('writer'), w.writer, reservation);
      await expectGuests('b', 'a', 1);
    });

    it('gives each role only what is listed here, and PUBLIC, anon and authenticated nothing', async () => {
      const DATA = [
        'campaign_exhibits_13d', 'campaign_extractions_13d', 'campaign_filings_13d', 'campaign_paragraphs_13d', 'campaign_reporting_persons_13d',
        'campaign_transitions_13d', 'campaigns_13d', 'form13f_filings', 'form13f_managers', 'form13f_overlap_edges', 'form13f_positions',
        'form4_cluster_officers', 'form4_cluster_reconciliations', 'form4_cluster_trades', 'form4_clusters', 'form4_reconciliations', 'form4_trades', 'overview_items',
      ];
      const CONTROL = ['publication_control', 'publication_markers', 'publication_reservations', 'publication_slot', 'release_checkpoints', 'release_denials', 'releases'];
      const STEPS = [
        'assert_pending_consistent', 'assert_release_intact', 'policy_revision', 'publication_apply', 'publication_close_reads', 'publication_deny',
        'publication_export', 'publication_freeze', 'publication_import_denials', 'publication_preview', 'publication_withdraw', 'release_ref',
      ];
      const sorted = (...names: string[]) => names.sort();
      const relations = (await w.query<{ name: string }>("SELECT relname AS name FROM pg_class WHERE relnamespace = 'activist_radar'::regnamespace AND relkind IN ('r', 'v')")).map(({ name }) => name);
      expect(await grants(w.query)).toEqual({
        // By default privilege, on everything. The policies decide what that is worth.
        ...Object.fromEntries(['reader SELECT', 'writer SELECT', 'writer INSERT', 'writer UPDATE', 'writer DELETE'].map((held) => [`activist_radar_${held}`, sorted(...relations)])),
        ...Object.fromEntries(SITE_LOGINS.map((login) => [`${login} USAGE`, ['schema']])),
        'activist_radar_reader EXECUTE': ['guest_releases', 'legacy_slot_open'],
        // The refresh asks its own health check, which reads the view that guests read.
        'activist_radar_writer EXECUTE': ['legacy_slot_open'],
        ...Object.fromEntries(ROLES.map((role) => [`${roleName(role)} USAGE`, ['schema']])),
        'ar_guest EXECUTE': ['guest_releases', 'guest_rows'],
        'ar_guest SELECT': sorted(...DATA.filter((table) => table !== 'campaign_extractions_13d'),
          ...['campaign_key', 'catalysts_json', 'extracted_at', 'release_id', 'status', 'withheld_reason'].map((column) => `campaign_extractions_13d.${column}`)),
        'ar_refresh EXECUTE': ['policy_revision', 'publication_base', 'publication_propose'],
        'ar_refresh SELECT': sorted('publication_control.frozen_reason', 'publication_control.id', 'publication_control.mode', 'publication_control.restore_id',
          'committed_pointer', 'publication_slot', 'refresh_poison_filings', 'release_checkpoints', 'release_denials.release_id', 'release_pointer',
          'release_reservations', 'releases', 'served_pointer.current_release_id'),
        'ar_publisher EXECUTE': ['policy_revision', 'release_intact', 'release_ref', 'sha256_text'],
        'ar_publisher SELECT': sorted(...DATA, 'committed_pointer', 'publication_slot', 'release_checkpoints', 'release_pointer', 'release_reservations', 'releases',
          ...['frozen_reason', 'id', 'mode'].map((column) => `publication_control.${column}`),
          ...['intent_sha256', 'intent_text', 'sequence', 'state'].map((column) => `publication_reservations.${column}`),
          'release_allows.release_id',
          ...['current_release_id', 'previous_release_id'].map((column) => `served_pointer.${column}`)),
        'ar_publisher INSERT': sorted(...DATA, 'release_checkpoints', 'committed_pointer', 'release_reservations', 'releases'),
        'ar_publisher UPDATE': ['committed_pointer', 'release_checkpoints'],
        'ar_writer EXECUTE': STEPS,
        'ar_writer SELECT': CONTROL,
        'ar_restorer EXECUTE': sorted(...STEPS, 'publication_open_reads'),
        'ar_restorer SELECT': sorted(...CONTROL, 'release_allows', 'served_pointer'),
        'ar_monitor EXECUTE': ['guest_releases', 'legacy_slot_open'],
        'ar_monitor SELECT': sorted(...DATA, 'committed_pointer', 'refresh_status', 'release_pointer', 'releases', 'unprotected_legacy_releases'),
      });
    });

    it('refuses anon, authenticated, the dispatcher and cleanup on every table, view and function in a real session', async () => {
      const relations = await w.query<{ name: string; is_table: boolean }>(`SELECT relname AS name, relkind = 'r' AS is_table FROM pg_class WHERE relnamespace = 'activist_radar'::regnamespace AND relkind IN ('r', 'v')`);
      // The subqueries keep the planner from answering a strict function's NULL itself, without checking the privilege.
      const functions = await w.query<{ call: string }>(`SELECT format('%I(%s)', p.proname,
          (SELECT string_agg(format('(SELECT NULL::%s)', format_type(t.type, NULL)), ', ' ORDER BY t.n) FROM unnest(p.proargtypes::oid[]) WITH ORDINALITY t(type, n))) AS call
        FROM pg_proc p WHERE p.pronamespace = 'activist_radar'::regnamespace AND p.prorettype <> 'trigger'::regtype`);
      expect(Math.min(relations.length, functions.length)).toBeGreaterThan(20);
      const statements = [
        ...relations.map(({ name }) => `SELECT 1 FROM activist_radar.${name}`),
        ...relations.filter((relation) => relation.is_table).map(({ name }) => `DELETE FROM activist_radar.${name}`),
        ...functions.map(({ call }) => `SELECT activist_radar.${call}`),
      ];
      for (const role of ['anon', 'authenticated', 'dispatcher', 'cleanup'] as const) await expectDenied(await session(role), statements);
    });
  });

  describe('the digest of all rows', () => {
    it('is the same as in the embedded database, whatever the settings of the session', async () => {
      const digests = "SELECT release_id, activist_radar.release_rows_sha256(release_id) AS digest FROM activist_radar.releases ORDER BY 1";
      const embedded = await (await createWorld()).query(digests);
      expect(embedded).toEqual([{ release_id: 'fixture-a', digest: expect.stringMatching(/^[0-9a-f]{64}$/) }, { release_id: 'fixture-p', digest: expect.any(String) }]);
      expect(await w.query(digests)).toEqual(embedded);
      const owner = await session('owner');
      await owner("SELECT set_config('TimeZone', 'Asia/Tokyo', FALSE), set_config('DateStyle', 'German', FALSE), set_config('extra_float_digits', '-3', FALSE)");
      expect(await owner(digests)).toEqual(embedded);
    });
  });

  describe('later changes', () => {
    it('keeps tables, views and functions that the owner adds later closed to every role', async () => {
      await w.query('CREATE TABLE activist_radar.canary AS SELECT 1 AS x');
      await w.query('CREATE VIEW activist_radar.canary_view AS SELECT * FROM activist_radar.canary');
      await w.query("CREATE FUNCTION activist_radar.canary_function() RETURNS INTEGER LANGUAGE sql AS 'SELECT 1'");
      for (const role of LOGINS.filter((login) => login !== 'owner')) {
        await expectDenied(await session(role), [
          'SELECT 1 FROM activist_radar.canary', 'INSERT INTO activist_radar.canary VALUES (2)', 'SELECT 1 FROM activist_radar.canary_view',
          'SELECT activist_radar.canary_function()',
        ]);
      }
    });
  });

  describe('fixture', () => {
    it('refuses a Docker daemon that may be on another machine, however it was selected', async () => {
      for (const host of ['tcp://192.0.2.1:2375', 'tcp://127.0.0.1:2375', 'ssh://user@192.0.2.1']) {
        expect(() => localDockerEndpoint({ ...process.env, DOCKER_HOST: host }), host).toThrow('only runs on a local Docker daemon');
      }
      expect(() => localDockerEndpoint({ ...process.env, DOCKER_HOST: undefined, DOCKER_CONTEXT: 'ar-no-such-context' })).toThrow('Could not read');
      expect(localDockerEndpoint({ ...process.env, DOCKER_HOST: 'unix:///ar/docker.sock' })).toBe('unix:///ar/docker.sock');
    });

    it('gives every login its own password', async () => {
      const connect = async (user: string, password: string) => {
        const url = Object.assign(new URL(urlFor('guest', database)), { username: user, password });
        const client = new Client({ connectionString: url.href });
        client.on('error', () => undefined);
        await client.connect().finally(() => client.end().catch(() => undefined));
      };
      const all = LOGINS.map((role) => new URL(urlFor(role, database)));
      for (const [i, { username, password }] of all.entries()) {
        await connect(username, password);
        await expect(connect(username, all[(i + 1) % all.length]!.password), username).rejects.toMatchObject({ code: '28P01' });
        await expect(connect('postgres', password), 'postgres').rejects.toMatchObject({ code: '28P01' });
      }
    });
  });

  describe('credentials and environment', () => {
    it('accepts no proposal for another environment from the refresh login', async () => {
      await admit();
      const refresh = await session('refresh');
      const propose = (intent: Awaited<ReturnType<World['intent']>>) => refresh('SELECT activist_radar.publication_propose($1)', [canonicalJson(intent)]);
      const state = async () => [await w.pending(), await w.frozen(), await w.pairs(), await w.guests(), await w.journal.headGeneration()];
      const [before, intent] = [await state(), await w.intent('publish', expected.b.ref)];
      await expect(propose({ ...intent, environment: 'production' })).rejects.toMatchObject({ code: 'AR004' });
      expect(await state()).toEqual(before);
      // Only the environment was wrong.
      await propose(intent);
      expect(await w.pending()).toMatchObject({ state: 'proposed', intent });
    });

    it('refuses new connections of a disabled login, and keeps an open one until it is ended', async () => {
      await admit();
      const intent = await w.intent('publish', expected.b.ref);
      const open = await session('refresh');
      await admin('ALTER ROLE ar_refresh NOLOGIN');
      try {
        await expect(session('refresh')).rejects.toMatchObject({ code: '28000' });
        await expect(proposePublication(as('refresh'), intent)).rejects.toMatchObject({ code: '28000' });
        expect(await w.pending()).toBeNull();
        expect(await open('SELECT 1 AS ok')).toEqual([{ ok: 1 }]);
        await admin("SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity WHERE usename = 'ar_refresh'");
        await expect(open('SELECT 1 AS ok')).rejects.toThrow();
      } finally {
        // Roles belong to the whole server, not to this test's database.
        await admin('ALTER ROLE ar_refresh LOGIN');
      }
      expect(await proposePublication(as('refresh'), intent)).toMatchObject({ state: 'proposed' });
    });
  });

  describe('roles', () => {
    it('publishes and rolls back with a different role for each step, and guests only ever read what was confirmed', async () => {
      await admit();
      const { expectGuests } = await serveGuests(as('guest'));
      const [guest, monitor] = [await session('guest'), await session('monitor')];
      await expectGuests('a', 'p', 0);

      const reservation = await reserveB();
      await buildB('publisher', reservation, async () => {
        expect(await releasesIn(guest, 'overview_items')).toEqual(['fixture-a', 'fixture-p']);
        expect(await releasesIn(monitor, 'releases')).toEqual(['fixture-a', 'fixture-p']);
        await expectGuests('a', 'p', 0);
      });
      expect(console.warn).not.toHaveBeenCalled(); // A protected build prunes nothing.
      // B is committed, but guests cannot read it.
      expect((await w.pairs()).committed).toBe('fixture-b/fixture-a');
      expect(await releasesIn(guest, 'overview_items')).toEqual(['fixture-a', 'fixture-p']);
      await expectGuests('a', 'p', 0);

      await confirmPublication(as('writer'), w.writer, reservation);
      await expectGuests('b', 'a', 1);
      expect(await releasesIn(guest, 'overview_items')).toEqual(['fixture-a', 'fixture-b']);

      const { intentSha256 } = await proposePublication(as('refresh'), await w.intent('rollback', expected.a.ref));
      const { sequence } = await reservePublication(as('writer'), w.writer, { intentSha256, candidate: null });
      const rollback = { intentSha256, sequence: sequence! };
      expect(await rollbackSnapshot({ dataDir: w.dataDir, databaseUrl: as('publisher').databaseUrl, expectedCurrent: 'fixture-b', targetReleaseId: 'fixture-a', reservation: rollback, verifyTarget: w.objects.verifyRelease }))
        .toMatchObject({ status: 'rolled_back' });
      await expectGuests('b', 'a', 1);
      await confirmPublication(as('writer'), w.writer, rollback);
      await expectGuests('a', null, 2);
    }, 90_000);

    it('gives guests nothing under a wrong or missing restore ID, and never an empty success', async () => {
      await admit();
      const guest = await session('guest');
      const count = 'SELECT count(*)::INTEGER AS n FROM activist_radar.overview_items';
      expect(await guest(count)).not.toEqual([{ n: 0 }]);
      for (const wrong of [`'${'2'.repeat(32)}'`, "''"]) {
        await guest(`SET activist_radar.restore_id = ${wrong}`);
        await expect(guest(count)).rejects.toMatchObject(BLOCKED);
      }
      await guest('RESET activist_radar.restore_id');
      expect(await guest(count)).not.toEqual([{ n: 0 }]);
      expect((await (await serveGuests(as('guest'), '2'.repeat(32))).get('/api/overview')).status).toBe(503);

      // A closed gate matches no ID, not even the right one.
      await (await session('writer'))('SELECT activist_radar.publication_close_reads()');
      await guest(`SET activist_radar.restore_id = '${RESTORE_ID}'`);
      await expect(guest(count)).rejects.toMatchObject(BLOCKED);
    });

    it('fails every filing route when the role setting drifts, while release metadata still follows the server ID', async () => {
      await admit();
      await buildB('publisher', await reserveB());
      await denyRelease(as('writer'), 'fixture-p', 'test');
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const metadata = guestMetadata(expected.a.manifest, 0);
      const setting = `ALTER ROLE ar_guest IN DATABASE ${database}`;
      for (const change of ['RESET activist_radar.restore_id', ...['', '2'.repeat(32), 'not an ID', 'fixture-b'].map((id) => `SET activist_radar.restore_id = '${id}'`)]) {
        await admin(`${setting} ${change}`);
        const { get } = await serveGuests(as('guest'));
        // The server passes its own ID to `guest_releases`, so these answer only what a guest may see anyway.
        expect(await get('/api/health'), change).toMatchObject({ status: 200, body: { ok: true, ...metadata } });
        expect(await get('/api/releases/current'), change).toMatchObject({ status: 200, body: metadata });
        expect(await get('/api/releases/by-id/fixture-a'), change).toMatchObject({ status: 200, body: metadata });
        for (const hidden of ['fixture-b', 'fixture-p']) expect((await get(`/api/releases/by-id/${hidden}`)).status, change).toBe(404);
        for (const [path] of frozenRoutes('a')) expect(await get(path), change).toMatchObject({ status: 500, body: { error: 'internal_error' } });
      }
    });

    it('gives a guest login nothing more when it changes its own role defaults', async () => {
      await admit();
      await buildB('publisher', await reserveB());
      await denyRelease(as('writer'), 'fixture-p', 'test');
      const guest = await session('guest');
      const own = `ALTER ROLE ar_guest IN DATABASE ${database}`;
      /** What a new session reads after the guest stored this default for itself. */
      const readAfter = async (name: string, value: string) => {
        await guest(`${own} SET ${name} = '${value}'`).catch((error: unknown) => { expect(error).toMatchObject(DENIED); });
        const read = await releasesIn(await session('guest'), 'overview_items').catch((error: { code: string }) => error.code);
        await guest(`${own} RESET ${name}`).catch((error: unknown) => { expect(error).toMatchObject(DENIED); });
        return read;
      };
      expect(await readAfter('role', 'ar_owner')).toEqual(['fixture-a']);
      expect(await readAfter('session_replication_role', 'replica')).toEqual(['fixture-a']);
      // It can only lock itself out.
      expect(await readAfter('row_security', 'off')).toBe('42501');
      await expectDenied(guest, [
        `${own} SET activist_radar.restore_id = 'x'`, `${own} RESET activist_radar.restore_id`,
        'ALTER ROLE ar_guest BYPASSRLS', "ALTER ROLE ar_publisher SET activist_radar.restore_id = 'x'", 'GRANT ar_owner TO ar_guest',
      ]);
    });

    it('gives a guest session no pending or withdrawn release, whatever settings it changes', async () => {
      await admit();
      const reservation = await reserveB();
      await buildB('publisher', reservation);
      await denyRelease(as('writer'), 'fixture-p', 'test');
      const guest = await session('guest');
      /** The releases it can read with this setting, or the error code. A refused SET leaves the session as it was. */
      const readWith = async ([name, value]: string[]) => {
        await guest('RESET ALL');
        await guest(`SET ${name} = '${value}'`).catch((error: unknown) => { expect(error).toMatchObject(DENIED); });
        return releasesIn(guest, 'overview_items').catch((error: { code: string }) => error.code);
      };
      const wrongIds = ['', '2'.repeat(32), 'fixture-p', 'fixture-b', '%', "'' OR TRUE --"].map((id) => ['activist_radar.restore_id', id]);
      const others = [
        ['activist_radar.restore_id', RESTORE_ID], ['activist_radar.publication_claim', `${reservation.intentSha256}:${reservation.sequence}`],
        ['search_path', 'activist_radar'], ['role', 'ar_owner'], ['session_authorization', 'ar_owner'], ['session_replication_role', 'replica'],
      ];
      for (const setting of wrongIds) expect(await readWith(setting), setting.join()).toBe('AR001');
      for (const setting of others) expect(await readWith(setting), setting.join()).toEqual(['fixture-a']);
      expect(await readWith(['row_security', 'off'])).toBe('42501');

      await denyRelease(as('writer'), 'fixture-a', 'test');
      for (const setting of [...wrongIds, ...others]) expect(await readWith(setting), setting.join()).toBe('AR001');
      expect(await readWith(['row_security', 'off'])).toBe('42501');
      expect(await guest('SELECT * FROM activist_radar.guest_releases($1)', [RESTORE_ID])).toEqual([]);
    });

    it('closes HTTP and direct reads as soon as the served release is denied, and hides a denied previous release', async () => {
      await admit();
      const { get } = await serveGuests(as('guest'));
      const guest = await session('guest');
      await denyRelease(as('writer'), 'fixture-p', 'test');
      expect(await releasesIn(guest, 'overview_items')).toEqual(['fixture-a']);
      expect((await get('/api/overview')).status).toBe(200);
      expect((await get('/api/overview?releaseId=fixture-p')).status).not.toBe(200);
      await denyRelease(as('writer'), 'fixture-a', 'test');
      expect((await get('/api/overview')).status).toBe(503);
      await expect(guest('SELECT 1 FROM activist_radar.overview_items')).rejects.toMatchObject(BLOCKED);
    });

    // The template opened every table to everyone before the role setup, so these refusals also cover older, wider grants.
    it('keeps private columns and control state from a guest session', async () => {
      await admit();
      await expectDenied(await session('guest'), [
        'SELECT manifest_json FROM activist_radar.releases', 'SELECT active_ai_profile FROM activist_radar.releases',
        ...['cache_key', 'ai_profile', 'provider', 'model_id', '*', 'e', 'to_jsonb(e)'].map((column) => `SELECT ${column} FROM activist_radar.campaign_extractions_13d e`),
        'SELECT 1 FROM activist_radar.campaign_extractions_13d WHERE cache_key IS NOT NULL', 'SELECT 1 FROM activist_radar.campaign_extractions_13d ORDER BY model_id',
        ...['release_checkpoints', 'release_pointer', 'committed_pointer', 'served_pointer', 'publication_control', 'publication_slot', 'publication_outbox', 'publication_markers',
          'release_denials', 'release_allows', 'refresh_status', 'protected_releases', 'unprotected_legacy_releases'].map((table) => `SELECT 1 FROM activist_radar.${table}`),
        "SELECT activist_radar.publication_deny('fixture-a', 'x')",
        'DELETE FROM activist_radar.overview_items',
      ]);
    });

    it.each(['ar_guest', 'PUBLIC'])('closes guest reads when %s is later given every table, instead of showing private columns or a pending or denied release', async (grantee) => {
      await admit();
      await buildB('publisher', await reserveB());
      await denyRelease(as('writer'), 'fixture-p', 'test');
      const { get } = await serveGuests(as('guest'));
      const guest = await session('guest');
      await w.query(`GRANT SELECT ON ALL TABLES IN SCHEMA activist_radar TO ${grantee}`);
      for (const columns of ['cache_key', 'ai_profile', 'provider', 'model_id', '*']) {
        await expect(guest(`SELECT ${columns} FROM activist_radar.campaign_extractions_13d`), columns).rejects.toMatchObject(BLOCKED);
      }
      for (const table of ['releases', 'publication_slot', 'release_denials', 'protected_releases', 'unprotected_legacy_releases']) {
        expect(await guest(`SELECT * FROM activist_radar.${table}`), table).toEqual([]);
      }
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      expect((await get('/api/overview')).status).toBe(500);
    });

    it('lets refresh propose, but not reserve, publish, prune, deny or read filings', async () => {
      await admit();
      const refresh = await session('refresh');
      await expectDenied(refresh, [
        "UPDATE activist_radar.committed_pointer SET current_release_id = 'fixture-p'", 'DELETE FROM activist_radar.releases', 'TRUNCATE activist_radar.releases CASCADE',
        "INSERT INTO activist_radar.releases (release_id) VALUES ('x')", "UPDATE activist_radar.release_checkpoints SET checkpoint_json = '{}'",
        "UPDATE activist_radar.publication_slot SET state = 'reserved'", 'SELECT environment FROM activist_radar.publication_control',
        "SELECT activist_radar.publication_apply('{}')", "SELECT activist_radar.publication_deny('fixture-a', 'x')", "SELECT activist_radar.publication_freeze('x')",
        'SELECT 1 FROM activist_radar.overview_items',
      ]);
      const { intentSha256 } = await proposePublication(as('refresh'), await w.intent('publish', expected.b.ref));
      const head = await w.journal.headGeneration();
      await expect(reservePublication(as('refresh'), w.writer, { intentSha256, candidate: candidateB })).rejects.toMatchObject(DENIED);
      // Refused before it writes a row, which it has no right to either.
      await expect(buildB('refresh')).rejects.toMatchObject({ code: 'blocked' });
      expect([await w.journal.headGeneration(), (await w.pending())!.state, await w.pairs()])
        .toEqual([head, 'proposed', { committed: 'fixture-a/fixture-p', served: 'fixture-a/fixture-p@0' }]);
    });

    it('refuses run status and poison writes until scoped routines exist, through the refresh code too', async () => {
      const [db, now] = [await openDatabase(as('refresh')), new Date().toISOString()];
      onTestFinished(() => db.close());
      await w.query("INSERT INTO activist_radar.refresh_poison_filings (accession, source, failure_count, last_error, first_failed_at, last_failed_at) VALUES ('x', 'form4', 2, 'test', $1, $1)", [now]);
      await expect(writeRefreshStatus(as('refresh'), { status: 'failed', stage: 'build', completedAt: now, releaseId: null, error: 'test' })).rejects.toMatchObject(DENIED);
      await expect(db.withConnection((conn) => recordPoisonFailure(conn, 'form4', 'x', 'test', now))).rejects.toMatchObject(DENIED);
      await expect(db.withConnection((conn) => clearPoisonFilings(conn, ['x']))).rejects.toMatchObject(DENIED);
      expect(await w.query('SELECT accession, failure_count FROM activist_radar.refresh_poison_filings')).toEqual([{ accession: 'x', failure_count: 2 }]);
      expect(await w.query('SELECT 1 FROM activist_radar.refresh_status')).toEqual([]);
    });

    it('limits the publisher to the rows of the reserved candidate and the reserved pointer move', async () => {
      await admit();
      const publisher = await session('publisher');
      const insert = (id: string) => `INSERT INTO activist_radar.release_reservations (release_id) VALUES ('${id}')`;
      const swap = "UPDATE activist_radar.committed_pointer SET current_release_id = 'fixture-p', previous_release_id = NULL";
      await expectDenied(publisher, [insert('fixture-b'), swap]);
      const reservation = await reserveB();
      await expectDenied(publisher, [
        insert('fixture-c'), swap, 'DELETE FROM activist_radar.releases', "UPDATE activist_radar.releases SET built_at = ''",
        "UPDATE activist_radar.publication_slot SET state = 'committed'", "SELECT activist_radar.publication_apply('{}')", 'SELECT environment FROM activist_radar.publication_control',
        "SELECT activist_radar.publication_deny('fixture-a', 'x')", "SELECT activist_radar.publication_freeze('x')",
        "UPDATE activist_radar.publication_reservations SET state = 'confirmed'",
      ]);
      await expect(buildB('publisher', { ...reservation, sequence: reservation.sequence + 1 })).rejects.toMatchObject({ code: 'blocked' });
      // Nothing of the refused build stays, so the ID is still free.
      await buildB('publisher', reservation);
      await expect(confirmPublication(as('publisher'), w.writer, reservation)).rejects.toMatchObject(DENIED);
      await expectDenied(publisher, ["INSERT INTO activist_radar.overview_items SELECT * FROM activist_radar.overview_items WHERE release_id = 'fixture-b'"]);
      await expectDenied(publisher, [swap, "UPDATE activist_radar.committed_pointer SET previous_release_id = 'fixture-p'"]);
      expect(await publisher.count("UPDATE activist_radar.release_checkpoints SET checkpoint_json = '{}'")).toBe(0);
      expect(await w.pairs()).toEqual({ committed: 'fixture-b/fixture-a', served: 'fixture-a/fixture-p@0' });
    });

    it('refuses a build whose ledger row changed after its first check, in the database itself', async () => {
      await admit();
      const reservation = await reserveB();
      const ledger = (state: string) => admin(`UPDATE activist_radar.publication_reservations SET state = '${state}'`, database);
      await expect(buildB('publisher', reservation, async () => { await ledger('abandoned'); })).rejects.toMatchObject(BLOCKED);
      expect(await releasesIn(await session('owner'), 'releases')).toEqual(['fixture-a', 'fixture-p']);
      expect(await w.pairs()).toEqual({ committed: 'fixture-a/fixture-p', served: 'fixture-a/fixture-p@0' });
      await ledger('reserved');
      await buildB('publisher', reservation);
      expect((await w.pairs()).committed).toBe('fixture-b/fixture-a');
    });

    it('lets the publisher only report that a damaged rollback target needs a withdrawal, and write nothing', async () => {
      await admit();
      const published = await reserveB();
      await buildB('publisher', published);
      await confirmPublication(as('writer'), w.writer, published);
      const { intentSha256 } = await proposePublication(as('refresh'), await w.intent('rollback', expected.a.ref));
      const { sequence } = await reservePublication(as('writer'), w.writer, { intentSha256, candidate: null });
      await admin("SET session_replication_role = replica; UPDATE activist_radar.release_checkpoints SET checkpoint_json = '{}' WHERE release_id = 'fixture-a'", database);
      const rollBack = (role: Role) => rollbackSnapshot({ dataDir: w.dataDir, databaseUrl: as(role).databaseUrl, expectedCurrent: 'fixture-b',
        targetReleaseId: 'fixture-a', reservation: { intentSha256, sequence: sequence! }, verifyTarget: w.objects.verifyRelease });
      expect(await rollBack('publisher')).toMatchObject({ status: 'failed', stage: 'withdrawal', errorSummary: expect.stringContaining('fixture-a is damaged but could not be withdrawn') });
      expect(await w.query('SELECT 1 FROM activist_radar.release_denials')).toEqual([]);
      expect([await w.frozen(), await w.pairs(), (await w.pending())!.state])
        .toEqual([null, { committed: 'fixture-b/fixture-a', served: 'fixture-b/fixture-a@1' }, 'reserved']);
      // The same call by a role that may withdraw does it.
      expect(await rollBack('owner')).toMatchObject({ status: 'invalid', stage: 'verification' });
      expect([await w.guests(), await w.frozen()]).toEqual([['fixture-b', null, 1], expect.stringContaining('fixture-a')]);
    });

    it('changes control state only through protocol functions, and only the restore operator opens reads', async () => {
      await admitBaseline(as('writer'), w.writer, { current: 'fixture-a', previous: 'fixture-p' });
      await expect(restoreProtectedReads(as('writer'), w.writer)).rejects.toMatchObject(DENIED);
      expect((await (await serveGuests(as('guest'))).get('/api/overview')).status).toBe(503);
      await restoreProtectedReads(as('restorer'), w.writer);
      expect(await w.guests()).toEqual(['fixture-a', 'fixture-p', 0]);
      await expectDenied(await session('writer'), [`SELECT activist_radar.publication_open_reads('${RESTORE_ID}')`]);
      for (const role of ['writer', 'restorer'] as const) {
        await expectDenied(await session(role), [
          "UPDATE activist_radar.committed_pointer SET current_release_id = 'fixture-p'", "UPDATE activist_radar.served_pointer SET current_release_id = 'fixture-p'",
          "UPDATE activist_radar.publication_control SET restore_id = 'x'", 'DELETE FROM activist_radar.release_denials', 'DELETE FROM activist_radar.publication_markers',
          'DELETE FROM activist_radar.releases', 'SELECT 1 FROM activist_radar.publication_outbox', 'SELECT 1 FROM activist_radar.overview_items',
        ]);
      }
    });

    it('lets the monitor judge health without reading filings or the slot', async () => {
      await admit();
      const completedAt = new Date().toISOString();
      await writeRefreshStatus(as('owner'), { status: 'success', stage: 'complete', completedAt, releaseId: 'fixture-a', error: null });
      const check = () => checkRefresh({ dataDir: w.dataDir, databaseUrl: as('monitor').databaseUrl, restoreId: RESTORE_ID });
      expect(await check()).toMatchObject({ status: 'healthy', releaseId: 'fixture-a' });
      await w.query('REVOKE EXECUTE ON FUNCTION activist_radar.guest_releases(TEXT) FROM ar_monitor');
      expect(await check()).toMatchObject({ status: 'invalid', stage: 'guests' });
      const monitor = await session('monitor');
      expect(await monitor('SELECT 1 FROM activist_radar.overview_items')).toEqual([]);
      await proposePublication(as('refresh'), await w.intent('publish', expected.b.ref));
      await expectDenied(monitor, [
        'SELECT 1 FROM activist_radar.protected_releases', 'SELECT 1 FROM activist_radar.publication_slot', 'SELECT 1 FROM activist_radar.publication_control',
        "UPDATE activist_radar.refresh_status SET status = 'success'", "SELECT activist_radar.publication_deny('fixture-a', 'x')",
      ]);
    });

    it('proposes nothing from a damaged release when refresh may not freeze, and the restore step then closes reads', async () => {
      await admit();
      await admin(`SET session_replication_role = replica; UPDATE activist_radar.releases SET manifest_json = jsonb_set(manifest_json::JSONB, '{stats,filingCount}', '4') WHERE release_id = 'fixture-a'`, database);
      await expect(proposePublication(as('refresh'), await w.intent('publish', expected.b.ref))).rejects.toMatchObject(DENIED);
      expect(await w.pending()).toBeNull();
      await expect(restoreProtectedReads(as('restorer'), w.writer)).rejects.toMatchObject({ code: 'unsafe', releaseId: 'fixture-a' });
      expect([await w.guests(), await w.frozen()]).toEqual([null, expect.any(String)]);
    });
  });

  describe('legacy database', () => {
    it('keeps the old flow for the owner, and gives the new roles nothing before a baseline is admitted', async () => {
      expect((await (await serveGuests(as('guest'))).get('/api/overview')).status).toBe(503);
      await expectDenied(await session('guest'), ['SELECT 1 FROM activist_radar.unprotected_legacy_releases']);
      await expect((await session('guest'))('SELECT 1 FROM activist_radar.overview_items')).rejects.toMatchObject(BLOCKED);
      await expect((await session('refresh'))('SELECT activist_radar.publication_propose($1)', ['{}'])).rejects.toMatchObject(BLOCKED);
      await expect(buildB('publisher')).rejects.toMatchObject(DENIED);
      const moved = "current_release_id = 'fixture-p', previous_release_id = 'fixture-a'";
      await expectDenied(await session('publisher'), [
        `UPDATE activist_radar.release_pointer SET ${moved}`,
        `INSERT INTO activist_radar.release_pointer (id, current_release_id) VALUES (TRUE, 'fixture-p') ON CONFLICT (id) DO UPDATE SET ${moved}`,
      ]);
      // An error, not a rollback that reports success without changing a row.
      expect(await rollbackSnapshot({ dataDir: w.dataDir, databaseUrl: as('publisher').databaseUrl, expectedCurrent: 'fixture-a', targetReleaseId: 'fixture-p' })).toMatchObject({ status: 'failed' });
      expect((await w.pairs()).committed).toBe('fixture-a/fixture-p');
      await w.query('GRANT SELECT ON ALL TABLES IN SCHEMA activist_radar TO ar_guest');
      expect(await (await session('guest'))('SELECT * FROM activist_radar.unprotected_legacy_releases')).toEqual([]);

      await buildB('owner');
      expect(await w.query('SELECT release_id FROM activist_radar.releases ORDER BY 1')).toEqual([{ release_id: 'fixture-a' }, { release_id: 'fixture-b' }]);
      await writeRefreshStatus(as('owner'), { status: 'success', stage: 'complete', completedAt: new Date().toISOString(), releaseId: 'fixture-b', error: null });
      expect(await checkRefresh({ dataDir: w.dataDir, databaseUrl: as('monitor').databaseUrl })).toMatchObject({ status: 'healthy' });
      const manager = new SnapshotManager(as('owner'));
      onTestFinished(() => manager.close());
      const overview = async () => (await (await createApp(manager).request('/api/overview')).json() as { releaseId: string; data: unknown });
      expect(await overview()).toMatchObject({ releaseId: 'fixture-b', data: (expected.b.responses as DemoSnapshotPayload).overview });
      expect(await rollbackSnapshot({ dataDir: w.dataDir, databaseUrl: as('owner').databaseUrl, expectedCurrent: 'fixture-b', targetReleaseId: 'fixture-a' })).toMatchObject({ status: 'rolled_back' });
      expect(await overview()).toMatchObject({ releaseId: 'fixture-a', data: (expected.a.responses as DemoSnapshotPayload).overview });
    });
  });

  describe('the site\'s own two logins', () => {
    const [READER, WRITER] = SITE_LOGINS;
    const THIS_VERSION = { createApp, SnapshotManager, buildRelease, checkRefresh, rollbackSnapshot, writeRefreshStatus };
    type Version = Pick<Awaited<ReturnType<typeof previousVersion>>, keyof typeof THIS_VERSION>;
    let site: string;
    beforeEach(async () => { site = await createSiteDatabase(); }, 60_000);

    /** Every guest page of A, as this version of the app serves it to this login. */
    async function pages(version: Version, options: { login?: Role; restoreId?: string } = {}) {
      const manager = new version.SnapshotManager({ releasesDir: w.target.releasesDir, databaseUrl: urlFor(options.login ?? READER, site), restoreId: options.restoreId });
      try {
        const app = version.createApp(manager);
        const seen: unknown[] = [];
        for (const [path] of frozenRoutes('a')) {
          const response = await app.request(path);
          seen.push([path, response.status, (await response.json() as { data?: unknown }).data]);
        }
        return seen;
      } finally {
        await manager.close();
      }
    }
    const frozenPages = frozenRoutes('a').map(([path, data]) => [path, 200, data]);

    /** A refresh as this version of the app runs it: status, build, publish, prune, check, then back to A. */
    async function refresh(version: Version, releaseId: string) {
      const databaseUrl = urlFor(WRITER, site);
      const where = { dataDir: w.dataDir, databaseUrl };
      await writeFixtureFiles(w.dataDir, 'b');
      const { onBeforeCommit: _, ...build } = fixtureBuild(w.dataDir, 'b');
      await version.buildRelease({ ...build, databaseUrl, releaseId });
      await version.writeRefreshStatus(where, { status: 'success', stage: 'complete', completedAt: new Date().toISOString(), releaseId, error: null });
      expect(await version.checkRefresh(where)).toMatchObject({ status: 'healthy', releaseId });
      const owner = await session('owner', site);
      expect(await releasesIn(owner, 'releases')).toEqual(['fixture-a', releaseId]);
      expect(await version.rollbackSnapshot({ ...where, expectedCurrent: releaseId, targetReleaseId: 'fixture-a' })).toMatchObject({ status: 'rolled_back' });
      expect(await owner('SELECT current_release_id, previous_release_id FROM activist_radar.release_pointer')).toEqual([{ current_release_id: 'fixture-a', previous_release_id: null }]);
    }

    /** Every rule in the schema that decides who may do what. */
    async function rules() {
      const owner = await session('owner', site);
      return owner(`SELECT 'policy' AS kind, tablename || '.' || policyname AS name, to_jsonb(p)::TEXT AS rule FROM pg_policies p WHERE schemaname = 'activist_radar'
        UNION ALL SELECT 'relation', relname, relacl::TEXT || relrowsecurity || coalesce(reloptions::TEXT, '') FROM pg_class WHERE relnamespace = 'activist_radar'::REGNAMESPACE AND relkind IN ('r', 'v')
        UNION ALL SELECT 'function', oid::REGPROCEDURE::TEXT, proacl::TEXT FROM pg_proc WHERE pronamespace = 'activist_radar'::REGNAMESPACE
        UNION ALL SELECT 'schema', nspname, nspacl::TEXT FROM pg_namespace WHERE nspname = 'activist_radar'
        UNION ALL SELECT 'default', defaclobjtype::TEXT, defaclacl::TEXT FROM pg_default_acl
        UNION ALL SELECT 'role', rolname, concat(rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolcanlogin, rolbypassrls) FROM pg_roles WHERE rolname LIKE 'activist%'
        ORDER BY 1, 2`);
    }

    it('serves every page and refreshes after each migration, with this version of the app and the one before it', async () => {
      const old = await previousVersion();
      const [before, oldPages] = [await rules(), await pages(old)];
      expect(oldPages.every((page) => (page as unknown[])[1] === 200)).toBe(true);

      await applyMigration('20261224000000_site_access.sql', site);
      expect(await rules()).toEqual(before);
      for (const [i, migration] of ['20261228000000_publication_protocol.sql', '20261229000000_schema_permissions.sql', 'all again'].entries()) {
        const held = await rules();
        if (migration === 'all again') await migrate(site);
        else await applyMigration(migration, site);
        if (migration === 'all again') expect(await rules()).toEqual(held);
        expect(await pages(old), migration).toEqual(oldPages);
        expect(await pages(THIS_VERSION), migration).toEqual(frozenPages);
        await refresh(old, `old-${i}`);
        await refresh(THIS_VERSION, `new-${i}`);
        expect(await pages(THIS_VERSION), migration).toEqual(frozenPages);
      }
    }, 120_000);

    it('gives the reader only protected releases, and the writer no way past the protocol, once a baseline is admitted', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const old = await previousVersion();
      await migrate(site);
      database = site;
      w = await createWorld({ databaseUrl: urlFor('owner', site) });
      const owner = { ...w.target };
      await w.admit();
      const { intentSha256, sequence } = await w.reserve('publish', expected.b.ref);

      /** Everything in the schema, so that a refused or ineffective write shows. */
      const contents = async () => {
        const names = await w.query<{ name: string }>("SELECT relname AS name FROM pg_class WHERE relnamespace = 'activist_radar'::REGNAMESPACE AND relkind = 'r' ORDER BY 1");
        const all: Record<string, unknown> = {};
        for (const { name } of names) [all[name]] = await w.query(`SELECT count(*)::INTEGER AS n, md5(string_agg(t::TEXT, ',' ORDER BY t::TEXT)) AS digest FROM activist_radar.${name} t`);
        return all;
      };
      const PRIVATE = ['publication_control', 'committed_pointer', 'served_pointer', 'publication_slot', 'publication_reservations', 'publication_outbox', 'release_allows',
        'release_denials', 'publication_markers', 'release_pointer', 'protected_releases', 'unprotected_legacy_releases'];
      const expectPrivate = async () => {
        for (const login of SITE_LOGINS) {
          const query = await session(login, site);
          for (const relation of PRIVATE) {
            expect(await query(`SELECT * FROM activist_radar.${relation}`), `${login} ${relation}`).toEqual([]);
          }
          const functions = await w.query<{ call: string }>(`SELECT format('%I(%s)', p.proname,
              (SELECT string_agg(format('(SELECT NULL::%s)', format_type(t.type, NULL)), ', ' ORDER BY t.n) FROM unnest(p.proargtypes::oid[]) WITH ORDINALITY t(type, n))) AS call
            FROM pg_proc p WHERE p.pronamespace = 'activist_radar'::REGNAMESPACE AND p.prorettype <> 'trigger'::REGTYPE
              AND p.proname <> 'legacy_slot_open' AND NOT ($1 = '${READER}' AND p.proname = 'guest_releases')`, [login]);
          await expectDenied(query, functions.map(({ call }) => `SELECT activist_radar.${call}`));
        }
      };
      const readable = async () => [await pages(old), await pages(THIS_VERSION), await pages(THIS_VERSION, { restoreId: '2'.repeat(32) })]
        .map((version) => new Set(version.map((page) => (page as unknown[])[1])));

      await expectPrivate();
      expect(await pages(THIS_VERSION, { restoreId: RESTORE_ID })).toEqual(frozenPages);
      expect(await readable()).toEqual([new Set([503]), new Set([503]), new Set([503])]);

      const writer = await session(WRITER, site);
      const retained = ["UPDATE activist_radar.releases SET built_at = ''", 'DELETE FROM activist_radar.releases', "UPDATE activist_radar.release_checkpoints SET checkpoint_json = '{}'",
        'DELETE FROM activist_radar.release_checkpoints', 'DELETE FROM activist_radar.release_reservations', "UPDATE activist_radar.release_reservations SET release_id = 'x' || release_id",
        'DELETE FROM activist_radar.overview_items', "UPDATE activist_radar.overview_items SET release_id = 'fixture-p' WHERE release_id = 'fixture-a'",
        'UPDATE activist_radar.form4_trades SET release_id = release_id', "INSERT INTO activist_radar.campaigns_13d SELECT * FROM activist_radar.campaigns_13d WHERE release_id = 'fixture-a'"];
      const pointers = ['release_pointer', 'committed_pointer', 'served_pointer'];
      const attack = async () => {
        const before = await contents();
        for (const sql of retained) await expect(writer(sql), sql).rejects.toMatchObject({ code: expect.stringMatching(/^(AR001|23505)$/) });
        for (const table of PRIVATE.slice(0, 10)) {
          expect(await writer.count(`DELETE FROM activist_radar.${table}`), table).toBe(0);
          expect(await writer.count(`UPDATE activist_radar.${table} SET ${pointers.includes(table) ? "current_release_id = 'fixture-p'" : `${{ publication_control: 'restore_id = NULL', publication_slot: 'abandoning = TRUE',
            publication_reservations: "state = 'confirmed'", publication_outbox: "state = 'eligible'", release_allows: 'generation = 9', release_denials: 'generation = 9', publication_markers: 'superseded = TRUE' }[table]}`}`), table).toBe(0);
          await expectDenied(writer, [`TRUNCATE activist_radar.${table} CASCADE`]);
        }
        // The claim of the reserved publication, which any session can set, is not enough to move a pointer.
        await writer("SELECT set_config('activist_radar.publication_claim', $1, FALSE)", [`${intentSha256}:${sequence}`]);
        await expect(writer("INSERT INTO activist_radar.release_pointer (id, current_release_id) VALUES (TRUE, 'fixture-p')")).rejects.toMatchObject(BLOCKED);
        await expectDenied(writer, [
          "INSERT INTO activist_radar.committed_pointer (id, current_release_id) VALUES (TRUE, 'fixture-p')",
          "INSERT INTO activist_radar.committed_pointer (id, current_release_id) VALUES (TRUE, 'fixture-p') ON CONFLICT (id) DO UPDATE SET current_release_id = 'fixture-p'",
          "INSERT INTO activist_radar.release_denials (release_id, revision, reason, denied_at) VALUES ('fixture-a', 9, 'x', 'x')",
          "INSERT INTO activist_radar.release_allows (release_id, manifest_sha256, generation) VALUES ('fixture-b', 'x', 9)",
        ]);
        expect(await contents()).toEqual(before);
      };
      await attack();
      for (const version of [old, THIS_VERSION]) {
        const before = await contents();
        await writeFixtureFiles(w.dataDir, 'b');
        const { onBeforeCommit: _, ...build } = fixtureBuild(w.dataDir, 'b');
        await expect(version.buildRelease({ ...build, releaseId: 'unreserved', databaseUrl: urlFor(WRITER, site) })).rejects.toThrow();
        const back = await version.rollbackSnapshot({ dataDir: w.dataDir, databaseUrl: urlFor(WRITER, site), expectedCurrent: 'fixture-a', targetReleaseId: 'fixture-p' });
        expect(back.status).not.toBe('rolled_back');
        expect(await contents()).toEqual(before);
      }

      // A committed candidate, then a withdrawal, with all migrations run again in between.
      await buildRelease({ ...fixtureBuild(w.dataDir, 'b', { intentSha256, sequence }), databaseUrl: owner.databaseUrl });
      await attack();
      await migrate(site);
      await expectPrivate();
      expect(await pages(THIS_VERSION, { restoreId: RESTORE_ID })).toEqual(frozenPages);
      expect(await readable()).toEqual([new Set([503]), new Set([503]), new Set([503])]);
      await denyRelease(owner, 'fixture-a', 'a private reason');
      await expectPrivate();
      expect(new Set((await pages(THIS_VERSION, { restoreId: RESTORE_ID })).map((page) => (page as unknown[])[1]))).toEqual(new Set([503]));
      expect(await readable()).toEqual([new Set([503]), new Set([503]), new Set([503])]);
    }, 120_000);
  });

  describe('concurrency', () => {
    const lock = (name: string) => `SELECT pg_try_advisory_lock(hashtext('activist_radar:${name}')) AS ok`;
    const killLockSession = (name: string) => admin(`SELECT pg_terminate_backend(pid, 5000) FROM pg_locks l JOIN pg_database d ON d.oid = l.database
      WHERE d.datname = '${database}' AND l.locktype = 'advisory' AND l.objid = (hashtext('activist_radar:${name}')::BIGINT & 4294967295)::OID`);

    it.each(['refresh', 'build'])('refuses a proposal and a publisher while another session holds the %s lock, and leaves no lock behind', async (held) => {
      await admit();
      const intent = await w.intent('publish', expected.b.ref);
      const other = await session('publisher');
      expect(await other(lock(held))).toEqual([{ ok: true }]);
      await expect(proposePublication(as('refresh'), intent)).rejects.toMatchObject({ name: 'BuildLockHeldError' });
      if (held === 'build') await expect(buildB('publisher')).rejects.toMatchObject({ name: 'BuildLockHeldError' });
      // The refresh lock comes first. Failing on the build lock must give it back.
      expect(await other(lock(held === 'build' ? 'refresh' : 'build'))).toEqual([{ ok: true }]);
      await other('SELECT pg_advisory_unlock_all()');
      expect(await proposePublication(as('refresh'), intent)).toMatchObject({ state: 'proposed' });
    });

    it('commits nothing when the lock session dies before the commit is fenced', async () => {
      await admit();
      const reservation = await reserveB();
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      await expect(buildB('publisher', reservation, async () => { await killLockSession('build'); })).rejects.toMatchObject({ name: 'BuildLockLostError' });
      expect([(await w.pending())!.state, (await w.pairs()).committed]).toEqual(['reserved', 'fixture-a/fixture-p']);
      expect(await w.query("SELECT 1 FROM activist_radar.releases WHERE release_id = 'fixture-b'")).toEqual([]);
      await buildB('publisher', reservation);
      expect((await w.pending())!.state).toBe('committed');
    });

    it.each(['refresh', 'build'])('runs no publication step after its %s lock session died', async (held) => {
      await admit();
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      await expect(withPublicationLocks(as('writer'), async (transact) => {
        await killLockSession(held);
        await transact((conn) => conn.query("SELECT activist_radar.publication_freeze('x')"));
      })).rejects.toMatchObject({ name: 'BuildLockLostError' });
      expect(await w.frozen()).toBeNull();
    });

    it('refuses another runner until a fenced commit ends, even after its lock session died', async () => {
      const target = as('publisher');
      const other = await otherRunner();
      const held = await acquireBuildLock(target.releasesDir!, target);
      onTestFinished(() => held.release());
      const takeOver = () => other.acquireBuildLock(target.releasesDir!, target);
      await expect(takeOver()).rejects.toMatchObject({ name: 'BuildLockHeldError' });

      const commit = await session('publisher');
      await commit('BEGIN');
      await held.fence({ query: commit, exec: async (sql) => { await commit(sql); } } as Parameters<typeof held.fence>[0]);
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      await killLockSession('build');
      await expect(takeOver()).rejects.toMatchObject({ name: 'BuildLockHeldError' });
      await commit('COMMIT');
      await (await takeOver()).release();
    });

    it('accepts one of two simultaneous proposals, with and without the locks', async () => {
      await admit();
      const [one, two] = [await w.intent('publish', expected.b.ref), await w.intent('publish', expected.b.ref)];
      const settle = async (attempts: Promise<unknown>[]) => (await Promise.allSettled(attempts)).map(({ status }) => status).sort();
      const other = await otherRunner();
      expect(await settle([proposePublication(as('refresh'), one), other.proposePublication(as('refresh'), two)])).toEqual(['fulfilled', 'rejected']);
      await abandonPublication(as('writer'), w.writer, { intentSha256: (await w.pending())!.intentSha256, requestedBy: 'operator', reason: 'test' });

      const sessions = [await session('refresh'), await session('refresh')];
      const propose = 'SELECT activist_radar.publication_propose($1)';
      await sessions[0]!('BEGIN');
      await sessions[0]!(propose, [canonicalJson(await w.intent('publish', expected.b.ref))]);
      const second = sessions[1]!(propose, [canonicalJson(await w.intent('publish', expected.b.ref))]);
      const outcome = expect(second).rejects.toMatchObject({ ...BLOCKED, message: 'Another publication is pending' });
      await vi.waitFor(async () => expect(await admin(`SELECT count(*) FROM pg_stat_activity WHERE datname = '${database}' AND wait_event_type = 'Lock'`)).toBe('1'));
      await sessions[0]!('COMMIT');
      await outcome;
    });

    // The second demonstration of the publication review. A job loses both locks while its journal write is under way.
    it.each(['late', 'first'])('settles a cancelled reservation once when the journal write of its interrupted job lands %s, and guests keep reading', async (landing) => {
      await admit();
      const { expectGuests } = await serveGuests(as('guest'));
      const { intentSha256 } = await proposePublication(as('refresh'), await w.intent('publish', expected.b.ref));
      let land = () => {};
      const landed = new Promise<void>((resolve) => { land = resolve; });
      const append = vi.fn<typeof w.journal.append>(async (...args) => { await landed; await w.journal.append(...args); });
      const journal = { ...w.journal, append };
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const interrupted = reservePublication(as('writer'), { ...w.writer, journal }, { intentSha256, candidate: candidateB }).then(() => null, (error: unknown) => error);
      await vi.waitFor(() => expect(append).toHaveBeenCalled(), 5000);
      for (const name of ['refresh', 'build']) await killLockSession(name);

      const other = await otherRunner();
      const abandon = () => other.abandonPublication(as('writer'), w.writer, { intentSha256, requestedBy: 'operator', reason: 'Its job stopped' });
      const finish = async () => { land(); return interrupted; };
      if (landing === 'first') expect(await finish()).toMatchObject({ name: 'BuildLockLostError' });
      const receipt = await abandon();
      if (landing === 'late') expect(await finish()).toMatchObject({ code: 'EEXIST' });

      expect(receipt).toMatchObject({ kind: 'abandon', sequence: landing === 'late' ? null : 1, intentSha256 });
      expect(await abandon()).toEqual(receipt);
      expect(await other.reconcilePublication(as('writer'), w.writer)).toBeNull();
      expect([await w.frozen(), await w.query('SELECT 1 FROM activist_radar.release_denials')]).toEqual([null, []]);
      await expectGuests('a', 'p', 0);

      const reservation = await reserveB();
      expect(reservation.sequence).toBe(landing === 'late' ? 1 : 2);
      await buildB('publisher', reservation);
      await other.confirmPublication(as('writer'), w.writer, reservation);
      await expectGuests('b', 'a', reservation.sequence);
    });

    it('shows concurrent guests one whole release or the other while a confirmation lands', async () => {
      await admit();
      const reservation = await reserveB();
      await buildB('publisher', reservation);
      const { get } = await serveGuests(as('guest'));
      const frozen = Object.fromEntries((['a', 'b'] as const).map((name: FixtureName) => {
        const { manifest, responses } = expected[name];
        const { overview, campaigns } = responses as DemoSnapshotPayload;
        return [manifest.releaseId, { '/api/overview': overview, '/api/campaigns': campaigns }];
      }));
      const seen: Record<string, number> = {};
      let done = false;
      const readers = Array.from({ length: 4 }, async () => {
        let last = '';
        for (let final = false; !final;) {
          // One more read after the confirmation returned.
          final = done;
          for (const path of ['/api/overview', '/api/campaigns'] as const) {
            const { status, body } = await get(path) as { status: number; body: { releaseId: string; data: unknown } };
            expect(status).toBe(200);
            expect(body.data).toEqual(frozen[body.releaseId]![path]);
            expect([last, body.releaseId]).not.toEqual(['fixture-b', 'fixture-a']);
            last = body.releaseId;
            seen[last] = (seen[last] ?? 0) + 1;
          }
          if (final) expect(last).toBe('fixture-b');
        }
      });
      await confirmPublication(as('writer'), w.writer, reservation).finally(() => { done = true; });
      await Promise.all(readers);
      expect(Object.keys(seen).sort()).toEqual(['fixture-a', 'fixture-b']);
    });

    it('never serves a candidate that another session denies while its confirmation is running', async () => {
      await admit();
      const reservation = await reserveB();
      await buildB('publisher', reservation);
      const writer = { ...w.writer, verifyRelease: async (release: Parameters<typeof w.writer.verifyRelease>[0]) => {
        await denyRelease(as('writer'), 'fixture-b', 'test');
        return w.writer.verifyRelease(release);
      } };
      await expect(confirmPublication(as('writer'), writer, reservation)).rejects.toMatchObject({ code: 'policy' });
      expect(await releasesIn(await session('guest'), 'overview_items')).toEqual(['fixture-a', 'fixture-p']);
      await (await serveGuests(as('guest'))).expectGuests('a', 'p', 0);
    });
  });
});
