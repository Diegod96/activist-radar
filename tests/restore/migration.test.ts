import { readdir, readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { expect, it, onTestFinished, vi } from 'vitest';
import { openDatabase, type DatabaseHandle, type SqlExecutor } from '../../src/db/pg-client.ts';
import { confirmPublication, readGuestReleases, readPublicationBase, readUnprotectedLegacyReleases } from '../../src/db/publication.ts';
import { canonicalJson, sha256String } from '../../src/shared/hash.ts';
import { siteRules } from './postgres.ts';
import { createWorld, expected, RESTORE_ID, WORLD_TIMEOUT_MS } from './world.ts';

const MIGRATIONS = new URL('../../supabase/migrations/', import.meta.url);
const PROTOCOL = '20261228000000_publication_protocol.sql';
const PERMISSIONS = '20261229000000_schema_permissions.sql';
const ACCESS = '20261224000000_site_access.sql';
const PROTOCOL_TABLES = ['publication_control', 'committed_pointer', 'served_pointer', 'publication_slot', 'publication_reservations', 'publication_outbox',
  'release_allows', 'release_denials', 'publication_markers'];

async function migrationSql(): Promise<Array<{ name: string; sql: string }>> {
  const names = (await readdir(MIGRATIONS)).filter((name) => name.endsWith('.sql')).sort();
  return Promise.all(names.map(async (name) => ({ name, sql: await readFile(new URL(name, MIGRATIONS), 'utf8') })));
}

async function blank(): Promise<PGlite> {
  const db = await PGlite.create();
  onTestFinished(() => db.close());
  return db;
}

/** Everything the protocol migration can create or change, as Postgres describes it. */
async function catalog(db: PGlite): Promise<unknown> {
  const { rows } = await db.query(`
    SELECT 'function' AS kind, p.oid::regprocedure::TEXT AS name, md5(pg_get_functiondef(p.oid)) || coalesce(p.proacl::TEXT, '') AS definition
      FROM pg_proc p WHERE pronamespace = 'activist_radar'::regnamespace
    UNION ALL SELECT 'relation', c.relname, c.relkind::TEXT || c.relrowsecurity || coalesce(c.relacl::TEXT, '') || coalesce(pg_get_viewdef(
      CASE WHEN c.relkind = 'v' THEN c.oid END), '') || coalesce(c.reloptions::TEXT, '') FROM pg_class c WHERE relnamespace = 'activist_radar'::regnamespace
    UNION ALL SELECT 'policy', tablename || '.' || policyname, to_jsonb(p)::TEXT FROM pg_policies p WHERE schemaname = 'activist_radar'
    UNION ALL SELECT 'schema', nspname, nspacl::TEXT FROM pg_namespace WHERE nspname = 'activist_radar'
    UNION ALL SELECT 'default', defaclnamespace::REGNAMESPACE || defaclobjtype::TEXT, defaclacl::TEXT FROM pg_default_acl
    UNION ALL SELECT 'constraint', conrelid::regclass || '.' || conname, pg_get_constraintdef(oid) FROM pg_constraint WHERE connamespace = 'activist_radar'::regnamespace
    UNION ALL SELECT 'trigger', tgrelid::regclass || '.' || tgname, pg_get_triggerdef(oid) FROM pg_trigger WHERE NOT tgisinternal
    ORDER BY 1, 2`);
  return rows;
}

const OPEN_VIEWS = `SELECT relname FROM pg_class WHERE relnamespace = 'activist_radar'::regnamespace AND relkind = 'v'
  AND NOT coalesce(reloptions @> ARRAY['security_invoker=true'], FALSE) ORDER BY 1`;
/** Views that ignore the row security of their caller. */
const openViews = async (db: PGlite) => (await db.query(OPEN_VIEWS)).rows;

it('applies to a fresh database, and repeating every migration changes nothing', async () => {
  const db = await blank();
  const migrations = await migrationSql();
  expect(migrations.slice(-2).map(({ name }) => name)).toEqual([PROTOCOL, PERMISSIONS]);
  for (const { sql } of migrations) await db.exec(sql);
  const first = await catalog(db);
  expect(await openViews(db)).toEqual([]);
  for (const { sql } of migrations) await db.exec(sql);
  expect(await catalog(db)).toEqual(first);
  expect((await db.query('SELECT mode, sequence_floor, frozen_reason FROM activist_radar.publication_control')).rows)
    .toEqual([{ mode: 'legacy', sequence_floor: 0, frozen_reason: null }]);
});

it('finds the marker of a sequence by an index, and tells the planner that guests read at most two releases', async () => {
  const db = await blank();
  for (const { sql } of await migrationSql()) await db.exec(sql);
  await db.exec('SET enable_seqscan = off'); // An empty table is always read whole.
  const plan = async (sql: string) => JSON.stringify((await db.query(`EXPLAIN (FORMAT JSON) ${sql}`)).rows);
  expect(await plan("SELECT receipt_text FROM activist_radar.publication_markers WHERE kind = 'reserve' AND sequence = 1"))
    .toContain('"Index Name":"idx_publication_markers_sequence_kind"');
  expect(await plan('SELECT coalesce(max(sequence), 0) FROM activist_radar.publication_markers')).toContain('"Index Name":"idx_publication_markers_sequence_kind"');
  expect(await plan("SELECT * FROM activist_radar.guest_releases('x')")).toContain('"Plan Rows":2,');
});

it('upgrades a local database that has the previous schema marker, and keeps its releases and protocol state', async () => {
  const w = await createWorld();
  await w.admit();
  const base = await w.db.withConnection(readPublicationBase);
  await w.db.close();
  const pglite = join(w.target.releasesDir, 'pglite');
  const marker = (await readdir(pglite)).find((name) => name.startsWith('.activist-radar-schema-'))!;
  expect(marker).toBe('.activist-radar-schema-v6');
  const protocol = (await migrationSql()).find(({ name }) => name === PROTOCOL)!.sql;

  // First as v4 left it, with protocol state, open views and grants to PUBLIC. Then as v3 did, before the protocol existed.
  for (const dropProtocol of [false, true]) {
    if (dropProtocol) {
      const old = await openDatabase(w.target);
      await old.withConnection((conn) => conn.exec(`
        DROP VIEW activist_radar.unprotected_legacy_releases, activist_radar.protected_releases;
        DROP FUNCTION activist_radar.guest_releases;
        DROP TRIGGER guard_release_pointer ON activist_radar.release_pointer;
        INSERT INTO activist_radar.release_pointer SELECT * FROM activist_radar.committed_pointer;
        DROP TRIGGER guard_retained_release ON activist_radar.releases;
        DROP TRIGGER guard_retained_checkpoint ON activist_radar.release_checkpoints;
        DROP TABLE ${PROTOCOL_TABLES.map((name) => `activist_radar.${name}`).join(', ')} CASCADE`));
      await old.close();
    } else {
      const old = await openDatabase(w.target);
      await old.withConnection((conn) => conn.exec(`${protocol}; GRANT ALL ON SCHEMA activist_radar TO PUBLIC;
        GRANT ALL ON ALL TABLES IN SCHEMA activist_radar TO PUBLIC; GRANT ALL ON ALL FUNCTIONS IN SCHEMA activist_radar TO PUBLIC;`));
      expect(await old.withConnection((conn) => conn.query(OPEN_VIEWS))).toEqual([{ relname: 'protected_releases' }]);
      await old.close();
    }
    await rename(join(pglite, marker), join(pglite, `.activist-radar-schema-${dropProtocol ? 'v3' : 'v4'}`));
    const db = await openDatabase(w.target);
    try {
      expect(await db.withConnection(readPublicationBase)).toEqual(dropProtocol ? null : base);
      const read = dropProtocol ? readUnprotectedLegacyReleases : (conn: SqlExecutor) => readGuestReleases(conn, RESTORE_ID);
      expect(await db.withConnection(read)).toMatchObject({
        current: { releaseId: 'fixture-a', servedSequence: dropProtocol ? null : 0 }, previous: { releaseId: 'fixture-p' },
      });
      expect(await db.withConnection((conn) => conn.query(OPEN_VIEWS))).toEqual([]);
      expect(await db.withConnection((conn) => conn.query(`
        SELECT 1 FROM pg_namespace, aclexplode(nspacl) a WHERE nspname = 'activist_radar' AND a.grantee = 0
        UNION ALL SELECT 1 FROM pg_class, aclexplode(relacl) a WHERE relnamespace = 'activist_radar'::regnamespace AND a.grantee = 0
        UNION ALL SELECT 1 FROM pg_proc, aclexplode(coalesce(proacl, acldefault('f', proowner))) a
          WHERE pronamespace = 'activist_radar'::regnamespace AND a.grantee = 0`))).toEqual([]);
    } finally {
      await db.close();
    }
    expect(await readdir(pglite)).toContain(marker);
  }
});

it('replaces the v5 guest function, which did not check the ledger, and keeps a served release with its data and pointers', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined); // The existing builder warns that it may not prune.
  const w = await createWorld();
  await w.admit();
  await confirmPublication(w.target, w.writer, await w.commitB());
  // The function as v5 had it: only the pointer, the approval and the denials.
  await w.db.withConnection((conn) => conn.exec(`CREATE OR REPLACE FUNCTION activist_radar.guest_releases(p_restore_id TEXT)
    RETURNS TABLE (slot TEXT, release_id TEXT, built_at TEXT, source_mode TEXT, filing_coverage JSONB, served_sequence INTEGER)
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
      SELECT x.slot, r.release_id, r.built_at, coalesce(r.manifest_json ->> 'sourceMode', 'unknown'),
        nullif(r.manifest_json -> 'filingCoverage', 'null'::JSONB), s.sequence
      FROM activist_radar.publication_control c
      JOIN activist_radar.served_pointer s ON s.id
      JOIN activist_radar.release_allows current_allow ON current_allow.release_id = s.current_release_id AND current_allow.generation = s.generation
      CROSS JOIN LATERAL (VALUES ('current', s.current_release_id), ('previous', s.previous_release_id)) AS x(slot, release_id)
      JOIN activist_radar.release_allows a ON a.release_id = x.release_id
      JOIN activist_radar.releases r ON r.release_id = x.release_id
      WHERE c.mode = 'served' AND c.restore_id = p_restore_id
        AND NOT EXISTS (SELECT 1 FROM activist_radar.release_denials d WHERE d.release_id IN (s.current_release_id, x.release_id))
    $$`));
  const tables = (await w.query<{ name: string }>(
    "SELECT relname AS name FROM pg_class WHERE relnamespace = 'activist_radar'::regnamespace AND relkind = 'r' ORDER BY 1")).map(({ name }) => name);
  const contents = (db: DatabaseHandle) => db.withConnection(async (conn) => {
    const all: Record<string, unknown> = {};
    for (const name of tables) [all[name]] = await conn.query(`SELECT count(*)::INTEGER AS n, md5(string_agg(t::TEXT, ',' ORDER BY t::TEXT)) AS digest FROM activist_radar.${name} t`);
    return all;
  });
  const before = await contents(w.db);
  expect(before).toMatchObject({ served_pointer: { n: 1 }, committed_pointer: { n: 1 }, release_pointer: { n: 0 }, publication_reservations: { n: 1 }, releases: { n: 3 } });
  await w.db.close();
  const pglite = join(w.target.releasesDir, 'pglite');
  for (const name of await readdir(pglite)) if (name.startsWith('.activist-radar-schema-')) await rename(join(pglite, name), join(pglite, '.activist-radar-schema-v5'));

  const db = await openDatabase(w.target);
  onTestFinished(() => db.close());
  expect(await contents(db)).toEqual(before);
  const guests = () => db.withConnection((conn) => readGuestReleases(conn, RESTORE_ID));
  expect(await guests()).toMatchObject({ current: { releaseId: 'fixture-b', servedSequence: 1 }, previous: { releaseId: 'fixture-a' } });
  await db.withConnection((conn) => conn.query("UPDATE activist_radar.publication_reservations SET state = 'rejected'"));
  expect(await guests()).toBeNull();
}, WORLD_TIMEOUT_MS);

const SITE_ROLES = 'CREATE ROLE activist_radar_reader; CREATE ROLE activist_radar_writer;';
/** A database as it was before the access migration. */
async function beforeAccess() {
  const db = await blank();
  const migrations = await migrationSql();
  for (const { name, sql } of migrations) if (name < ACCESS) await db.exec(sql);
  const tables = await db.query<{ name: string }>("SELECT relname AS name FROM pg_class WHERE relnamespace = 'activist_radar'::regnamespace AND relkind = 'r'");
  return { db, tables: tables.rows.map(({ name }) => name), sql: (name: string) => migrations.find((migration) => migration.name === name)!.sql };
}

it('gives an empty database the access rules of the hosted one, where the same file changes nothing', async () => {
  const [hosted, empty] = [await beforeAccess(), await beforeAccess()];
  await hosted.db.exec(SITE_ROLES + siteRules(hosted.tables));
  const rules = await catalog(hosted.db);
  await hosted.db.exec(hosted.sql(ACCESS));
  expect(await catalog(hosted.db)).toEqual(rules);
  await empty.db.exec(empty.sql(ACCESS));
  expect(await catalog(empty.db)).toEqual(rules);
  expect((await empty.db.query("SELECT rolname FROM pg_roles WHERE rolname LIKE 'activist%' AND NOT (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb) ORDER BY 1")).rows)
    .toEqual([{ rolname: 'activist_radar_reader' }, { rolname: 'activist_radar_writer' }]);
});

it('stops before it changes anything when one of the two roles is missing', async () => {
  const { db, sql } = await beforeAccess();
  for (const name of [PROTOCOL, PERMISSIONS]) {
    const before = await catalog(db);
    await expect(db.exec(sql(name)), name).rejects.toThrow('activist_radar_reader or activist_radar_writer is missing. Apply 20261224000000_site_access.sql first.');
    expect(await catalog(db)).toEqual(before);
  }
  // Someone reads the site under another name. A grant without a policy shows nothing, so that role does not count.
  await db.exec(`CREATE ROLE old_reader; CREATE ROLE sees_nothing; GRANT USAGE ON SCHEMA activist_radar TO old_reader, sees_nothing;
    GRANT SELECT ON activist_radar.releases TO old_reader, sees_nothing; CREATE POLICY old ON activist_radar.releases FOR SELECT TO old_reader USING (TRUE)`);
  const before = await catalog(db);
  await expect(db.exec(sql(ACCESS))).rejects.toThrow('is missing, but old_reader can already read the releases.');
  expect(await catalog(db)).toEqual(before);
  await db.exec('DROP POLICY old ON activist_radar.releases; ALTER ROLE old_reader BYPASSRLS');
  await expect(db.exec(sql(ACCESS))).rejects.toThrow('but old_reader can already read the releases.');
  await db.exec('REVOKE SELECT ON activist_radar.releases FROM old_reader');
  await db.exec(sql(ACCESS));
});

it('lets the site read and refresh as its own two roles before a baseline, and only read protected releases after it', async () => {
  const w = await createWorld();
  const as = <T extends Record<string, unknown>>(role: 'reader' | 'writer', sql: string, params?: unknown[]) => w.db.withConnection(async (conn) => {
    await conn.query(`SET ROLE activist_radar_${role}`);
    return conn.query<T>(sql, params).finally(() => conn.query('RESET ROLE'));
  });
  const GUESTS = `SELECT slot, release_id FROM activist_radar.guest_releases('${RESTORE_ID}')`;
  const visible = [{ slot: 'current', release_id: 'fixture-a' }, { slot: 'previous', release_id: 'fixture-p' }];
  expect(await as('reader', 'SELECT slot, release_id FROM activist_radar.unprotected_legacy_releases')).toEqual(visible);
  expect(await as('reader', 'SELECT 1 FROM activist_radar.publication_control')).toEqual([]);
  expect(await as('writer', 'SELECT mode FROM activist_radar.publication_control')).toEqual([{ mode: 'legacy' }]);
  await as('writer', "UPDATE activist_radar.release_pointer SET previous_release_id = NULL");
  await as('writer', "UPDATE activist_radar.release_pointer SET previous_release_id = 'fixture-p'");

  await w.admit();
  expect(await as('reader', GUESTS)).toEqual(visible);
  await expect(as('writer', GUESTS)).rejects.toMatchObject({ code: '42501' });
  for (const relation of [...PROTOCOL_TABLES, 'release_pointer', 'protected_releases']) {
    for (const role of ['reader', 'writer'] as const) expect(await as(role, `SELECT * FROM activist_radar.${relation}`), `${role} ${relation}`).toEqual([]);
  }
  for (const [sql, code] of [
    ["INSERT INTO activist_radar.release_pointer (id, current_release_id) VALUES (TRUE, 'fixture-p')", 'AR001'],
    ["INSERT INTO activist_radar.committed_pointer (id, current_release_id) VALUES (TRUE, 'fixture-p')", '42501'],
    ['DELETE FROM activist_radar.releases', 'AR001'], ['DELETE FROM activist_radar.release_reservations', 'AR001'],
    ['DELETE FROM activist_radar.overview_items', 'AR001'], ['UPDATE activist_radar.form4_trades SET release_id = release_id', 'AR001'],
  ] as const) await expect(as('writer', sql), sql).rejects.toMatchObject({ code });
  await w.db.withConnection((conn) => conn.query("SELECT activist_radar.publication_deny('fixture-a', 'x')"));
  expect(await as('reader', GUESTS)).toEqual([]);
}, WORLD_TIMEOUT_MS);

it('digests canonical JSON the way TypeScript does', async () => {
  const db = await blank();
  for (const { sql } of await migrationSql()) await db.exec(sql);
  const values = [
    expected.b.manifest, {}, [], null, true, 0, -12, 'plain',
    { b: [1, { z: null, a: false }], a: 'quote " slash \\ / tab \t newline \n bell \u0007 é 漢 😀 \u2028', 'ключ': 1, A: 2, _: 3, 10: 4, 9: 5 },
  ];
  for (const value of values) {
    const { rows } = await db.query('SELECT activist_radar.canonical_json($1::JSONB) AS text, activist_radar.sha256_text(activist_radar.canonical_json($1::JSONB)) AS sha', [JSON.stringify(value)]);
    expect(rows).toEqual([{ text: canonicalJson(value), sha: sha256String(canonicalJson(value)) }]);
  }
});

it('gives hosted API roles nothing, even when default privileges would', async () => {
  const db = await blank();
  await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE reader;
    CREATE SCHEMA activist_radar; GRANT ALL ON SCHEMA activist_radar TO PUBLIC;
    ALTER DEFAULT PRIVILEGES GRANT ALL ON TABLES TO PUBLIC, anon, authenticated;
    ALTER DEFAULT PRIVILEGES GRANT ALL ON FUNCTIONS TO PUBLIC, anon, authenticated;`);
  for (const { sql } of await migrationSql()) await db.exec(sql);
  await db.exec('SET ROLE reader');
  await expect(db.query('SELECT 1 FROM activist_radar.releases')).rejects.toMatchObject({ code: '42501', message: 'permission denied for schema activist_radar' });
  await db.exec('RESET ROLE');
  await db.exec('GRANT USAGE ON SCHEMA activist_radar TO anon, authenticated, reader');
  for (const role of ['anon', 'authenticated', 'reader']) {
    await db.exec(`SET ROLE ${role}`);
    for (const relation of [...PROTOCOL_TABLES, 'unprotected_legacy_releases', 'protected_releases']) {
      await expect(db.query(`SELECT * FROM activist_radar.${relation}`), `${role} ${relation}`).rejects.toMatchObject({ code: '42501' });
    }
    for (const table of [...PROTOCOL_TABLES, 'releases', 'overview_items']) {
      await expect(db.query(`TRUNCATE activist_radar.${table} CASCADE`), `${role} ${table}`).rejects.toMatchObject({ code: '42501' });
    }
    for (const call of ["publication_deny('x', 'y')", "publication_freeze('x')", "publication_propose('{}')", "publication_apply('{}')",
      "publication_preview('{}')", "publication_step('{}')", "publication_withdraw('x')", 'publication_export()',
      "guest_releases('x')", "publication_open_reads('x')", 'publication_close_reads()', "publication_import_denials('{}')"]) {
      await expect(db.query(`SELECT activist_radar.${call}`), `${role} ${call}`).rejects.toMatchObject({ code: '42501' });
    }
    await db.exec('RESET ROLE');
  }
});
