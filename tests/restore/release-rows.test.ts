/** An approval covers every filing row of its release. One row that is missing or different stops a restore and a rollback. */
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { confirmPublication, proposePublication, rejectPublication, restoreProtectedReads } from '../../src/db/publication.ts';
import { rollbackSnapshot } from '../../src/db/refresh-operations.ts';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { releasesDirFor } from '../../src/db/builder.ts';
import { openDatabase } from '../../src/db/pg-client.ts';
import { commitFixture } from './fixture.ts';
import { createWorld, expected, WORLD_TIMEOUT_MS, type World } from './world.ts';

let w: World;
beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined); // The existing builder warns that it may not prune.
  w = await createWorld();
  await w.admit();
}, WORLD_TIMEOUT_MS);

/** Damage from below the triggers, like a partial restore or a repair by the owner. */
const damage = (sql: string) => w.db.withConnection((conn) =>
  conn.exec(`SET session_replication_role = replica; ${sql}; SET session_replication_role = origin`));
const LOST = "DELETE FROM activist_radar.form4_trades WHERE release_id = 'fixture-a'";
const CHANGED = "UPDATE activist_radar.form4_trades SET shares = shares + 1 WHERE release_id = 'fixture-a'";

/** How often the database called each function while `run` went on, also in a step that it rolled back. */
const calls = async (run: () => Promise<unknown>) => {
  await w.query("SET track_functions = 'pl'");
  const read = async () => {
    await w.query('SELECT pg_stat_force_next_flush()');
    const [row] = await w.query<{ rows: number }>("SELECT coalesce(sum(calls), 0)::INTEGER AS rows FROM pg_stat_user_functions WHERE funcname = 'release_rows_sha256'");
    return row!.rows;
  };
  const before = await read();
  await run();
  return await read() - before;
};

describe.each([['lost', LOST], ['changed', CHANGED]])('filing rows that were %s', (_label, sql) => {
  it('keep a restored database closed', async () => {
    await damage(sql);
    await expect(restoreProtectedReads(w.target, w.writer)).rejects.toMatchObject({ code: 'unsafe', releaseId: 'fixture-a' });
    expect(await w.guests()).toBeNull();
    expect(await w.frozen()).toContain('fixture-a');
  });

  it('refuse to become the target of a rollback, whether they go before the proposal or before the commit', async () => {
    const reserved = await w.commitB();
    await confirmPublication(w.target, w.writer, reserved);
    const intent = await w.intent('rollback', expected.a.ref);
    const rollback = await w.reserve('rollback', expected.a.ref);
    await damage(sql);
    expect(await rollbackSnapshot({
      dataDir: w.dataDir, expectedCurrent: 'fixture-b', targetReleaseId: 'fixture-a', reservation: rollback, verifyTarget: w.objects.verifyRelease,
    })).toMatchObject({ status: 'invalid' });
    expect((await w.pairs()).committed).toBe('fixture-b/fixture-a');
    expect(await w.guests()).toEqual(['fixture-b', null, 1]);
    await expect(proposePublication(w.target, intent)).rejects.toThrow();
  });
});

describe.each([['lost', LOST], ['changed', CHANGED]])('a private candidate whose rows were %s before its confirmation', (_label, sql) => {
  it('is not shown, also in a restored copy, and can only be rejected', async () => {
    const reserved = await w.commitB();
    await damage(sql.replaceAll('fixture-a', 'fixture-b'));
    const writer = { ...w.writer, restoreId: '2'.repeat(32) };
    await restoreProtectedReads(w.target, writer);
    const head = await w.journal.headGeneration();
    await expect(confirmPublication(w.target, writer, reserved)).rejects.toMatchObject({ code: 'altered', message: 'The rows of release fixture-b are not the rows that were committed' });
    expect(await w.guests(writer.restoreId)).toEqual(['fixture-a', 'fixture-p', 0]);
    expect([await w.journal.headGeneration(), await w.frozen(), await w.query('SELECT 1 FROM activist_radar.release_denials')]).toEqual([head, null, []]);
    await rejectPublication(w.target, writer, { ...reserved, requestedBy: 'test', reason: 'damaged' });
    expect(await w.guests(writer.restoreId)).toEqual(['fixture-a', 'fixture-p', 0]);
  });
});

it('computes the digest of all rows 7 times in a publish and 6 times in a rollback', async () => {
  let reserved!: Awaited<ReturnType<World['commitB']>>;
  expect(await calls(async () => { reserved = await w.commitB(); }), 'until the publish is committed').toBe(3);
  expect(await calls(() => confirmPublication(w.target, w.writer, reserved)), 'to show it').toBe(4);
  expect(await calls(async () => {
    const rollback = await w.reserve('rollback', expected.a.ref);
    await rollbackSnapshot({ dataDir: w.dataDir, expectedCurrent: 'fixture-b', targetReleaseId: 'fixture-a', reservation: rollback, verifyTarget: w.objects.verifyRelease });
    await confirmPublication(w.target, w.writer, rollback);
  }), 'a whole rollback').toBe(6);
});

describe('a rollback that is committed', () => {
  let rollback: Awaited<ReturnType<World['reserve']>>;
  beforeEach(async () => {
    await confirmPublication(w.target, w.writer, await w.commitB());
    rollback = await w.reserve('rollback', expected.a.ref);
    expect(await rollbackSnapshot({
      dataDir: w.dataDir, expectedCurrent: 'fixture-b', targetReleaseId: 'fixture-a', reservation: rollback, verifyTarget: w.objects.verifyRelease,
    })).toMatchObject({ status: 'rolled_back' });
  });

  it('is confirmed with one digest in the preview and one when it is applied', async () => {
    expect(await calls(() => confirmPublication(w.target, w.writer, rollback))).toBe(2);
    expect(await w.guests()).toEqual(['fixture-a', null, 2]);
  });

  it.each([
    ['lost rows', LOST], ['changed rows', CHANGED],
    ['a changed manifest', `UPDATE activist_radar.releases SET manifest_json = manifest_json || '{"schemaVersion":"other"}' WHERE release_id = 'fixture-a'`],
    ['a manifest that names another release', `UPDATE activist_radar.releases SET manifest_json = manifest_json || '{"releaseId":"other"}' WHERE release_id = 'fixture-a'`],
    ['a lost checkpoint', "DELETE FROM activist_radar.release_checkpoints WHERE release_id = 'fixture-a'"],
  ])('is not confirmed with %s: the target is withdrawn, writes freeze and the journal stays as it was', async (_label, sql) => {
    await damage(sql);
    const head = await w.journal.headGeneration();
    await expect(confirmPublication(w.target, w.writer, rollback)).rejects.toMatchObject({
      code: 'unsafe', releaseId: 'fixture-a', message: 'Release fixture-a no longer matches its verified manifest, checkpoint and rows',
    });
    expect(await w.frozen()).toContain('fixture-a');
    expect(await w.query('SELECT release_id FROM activist_radar.release_denials')).toEqual([{ release_id: 'fixture-a' }]);
    expect(await w.journal.headGeneration()).toBe(head);
    expect(await w.guests()).toEqual(['fixture-b', null, 1]);
  });
});

it('reads the manifest and checkpoint once to check a release', async () => {
  const ref = "jsonb_build_object('releaseId', release_id, 'manifestSha256', manifest_sha256, 'checkpointSha256', checkpoint_sha256)";
  await w.query("SET track_functions = 'all'");
  // Counts inside one transaction, so nothing else adds to them.
  const [row] = await w.query<{ calls: number }>(`
    WITH checked AS MATERIALIZED (SELECT activist_radar.assert_release_intact(${ref}) FROM activist_radar.release_allows WHERE release_id = 'fixture-a')
    SELECT (SELECT pg_stat_get_xact_function_calls('activist_radar.release_ref(TEXT)'::REGPROCEDURE) FROM checked)::INTEGER AS calls`);
  expect(row).toEqual({ calls: 1 });
});

describe('the digest of all rows', () => {
  const ROWS_OF_A = "SELECT activist_radar.release_rows_sha256('fixture-a') AS digest";

  it('is the same in a database that was built again from the same files', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ar-rows-'));
    onTestFinished(() => rm(dataDir, { recursive: true, force: true }));
    for (const name of ['p', 'a'] as const) await commitFixture(dataDir, name);
    const other = await openDatabase({ releasesDir: releasesDirFor(dataDir) });
    onTestFinished(() => other.close());
    const [digests] = await w.query(ROWS_OF_A);
    expect(digests).toEqual({ digest: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(await other.withConnection((conn) => conn.query(ROWS_OF_A))).toEqual([digests]);
    expect(await w.query("SELECT rows_sha256 AS digest FROM activist_radar.release_allows WHERE release_id = 'fixture-a'")).toEqual([digests]);
  });

  it('is still the one of a release that was approved before the last migration', async () => {
    const [row] = await w.query<{ digest: string }>(ROWS_OF_A);
    expect(row!.digest, `The rows of the frozen release fixture-a have another digest than before. If a migration did this, the next publication withdraws the
      live release for good: a new column on releases, or on a table that is deleted with it, must stay empty for existing releases. See "Database migrations"
      in docs/release.md. If the app now writes other rows from the same files, a restore cannot rebuild older releases with it. Is that what you want? Then
      put the new digest here`).toBe('f3db168f416e6ae520a8f6d378f924ef3389f87e3ef2f1aead2c8287fa4b794d');
  });

  it('changes with every column of every table that holds rows of a release, except the times the database stamps', async () => {
    const columns = await w.query<{ table: string; column: string; type: string }>(`
      SELECT c.table_name AS table, c.column_name AS column, c.data_type AS type FROM information_schema.columns c
      JOIN information_schema.tables t USING (table_schema, table_name)
      WHERE c.table_schema = 'activist_radar' AND t.table_type = 'BASE TABLE' AND EXISTS (SELECT 1 FROM information_schema.columns r
        WHERE r.table_schema = c.table_schema AND r.table_name = c.table_name AND r.column_name = 'release_id')
      ORDER BY 1, 2`);
    // These describe the site or the protocol, not a release.
    const control = ['refresh_status', 'release_allows', 'release_denials', 'release_reservations'];
    const tables = [...new Set(columns.map(({ table }) => table))].filter((table) => !control.includes(table));
    expect(tables).toHaveLength(20);
    const other: Record<string, (column: string) => string> = {
      text: (column) => `coalesce(${column}, '') || 'x'`, boolean: (column) => `NOT coalesce(${column}, FALSE)`, jsonb: () => `'"x"'`,
      integer: (column) => `coalesce(${column}, 0) + 1000`, 'double precision': (column) => `coalesce(${column}, 0) + 0.1`,
      'timestamp with time zone': () => "'2020-01-01T00:00:00Z'",
    };
    const filler: Record<string, string> = { text: "'a'", boolean: 'TRUE', jsonb: "'[]'", integer: '1', 'double precision': '1.5', 'timestamp with time zone': 'now()' };
    const unchanged: string[] = [];
    await w.db.withConnection(async (conn) => {
      for (const table of tables) {
        const name = `activist_radar.${table}`;
        const own = columns.filter((each) => each.table === table);
        // Some tables have no row in this fixture.
        await conn.exec(`SET session_replication_role = replica; INSERT INTO ${name} (${own.map(({ column }) => column).join()})
          SELECT ${own.map(({ column, type }) => (column === 'release_id' ? "'fixture-a'" : filler[type])).join()}
          WHERE NOT EXISTS (SELECT 1 FROM ${name} WHERE release_id = 'fixture-a')`);
        const changes = [[table, `DELETE FROM ${name}`], ...own
          .map(({ column, type }) => [`${table}.${column}`, `UPDATE ${name} SET ${column} = ${other[type]!(column)}`])] as const;
        // With one row left in this table, a changed key cannot meet another row's.
        await conn.exec(`BEGIN; DELETE FROM ${name} WHERE ctid <> (SELECT ctid FROM ${name} WHERE release_id = 'fixture-a' LIMIT 1); SAVEPOINT one`);
        const [before] = await conn.query(ROWS_OF_A);
        for (const [label, change] of changes) {
          await conn.exec(change);
          const [after] = await conn.query(ROWS_OF_A);
          await conn.exec('ROLLBACK TO one');
          if (JSON.stringify(after) === JSON.stringify(before)) unchanged.push(label);
        }
        await conn.exec('ROLLBACK');
      }
    });
    expect(unchanged).toEqual(['release_checkpoints.updated_at', 'releases.created_at']);
  });
});
