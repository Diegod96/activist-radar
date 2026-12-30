/** One damaged record of the served release closes every reader at once, and the same database reads normally before and after. */
import { randomBytes } from 'node:crypto';
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { confirmPublication, rejectPublication } from '../../src/db/publication.ts';
import { rollbackSnapshot } from '../../src/db/refresh-operations.ts';
import { SnapshotManager } from '../../src/db/snapshot-manager.ts';
import { cutOver, drainNotices } from '../../src/notices/dispatcher.ts';
import { createApp } from '../../src/server/app.ts';
import { createHistoryRoute } from '../../src/server/history.ts';
import { createSide } from '../notices/harness.ts';
import { commitFixture } from './fixture.ts';
import { candidateB, createWorld, expected, RESTORE_ID, WORLD_TIMEOUT_MS, type World } from './world.ts';

let w: World;
beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined); // The existing builder warns that it may not prune.
  w = await createWorld();
  await w.admit();
}, WORLD_TIMEOUT_MS);

const TABLES = ['publication_reservations', 'publication_outbox', 'publication_markers', 'release_allows', 'served_pointer'];
/** Runs the damage with the protocol's own triggers and foreign keys off, and returns how to undo it. */
async function damage(sql: string) {
  const each = (statement: (table: string) => string) => TABLES.map(statement).join(';');
  const unguarded = (statements: string) => w.db.withConnection((conn) =>
    conn.exec(`SET session_replication_role = replica; ${statements}; SET session_replication_role = origin`));
  await unguarded(`${each((table) => `CREATE TEMP TABLE kept_${table} AS SELECT * FROM activist_radar.${table}`)}; ${sql}`);
  return () => unguarded(each((table) => `DELETE FROM activist_radar.${table};
    INSERT INTO activist_radar.${table} SELECT * FROM kept_${table}; DROP TABLE kept_${table}`));
}

const set = (table: string, change: string, where = 'TRUE') => `UPDATE activist_radar.${table} SET ${change} WHERE ${where}`;
const drop = (table: string, where: string) => `DELETE FROM activist_radar.${table} WHERE ${where}`;
const OTHER_DIGEST = "repeat('0', 64)";
/** Changes a stored text and its digest together, so only another record can show it. */
const rewrite = (table: string, column: string, digest: string, from: string, to: string, where: string) =>
  set(table, `${column} = replace(${column}, '${from}', '${to}'), ${digest} = activist_radar.sha256_text(replace(${column}, '${from}', '${to}'))`, where);

/** Every record that proves a confirmed release, damaged one at a time. */
const confirmedDamage = (n: number, current: string): Record<string, string> => ({
  'no reservation': drop('publication_reservations', `sequence = ${n}`),
  'rejected reservation': set('publication_reservations', "state = 'rejected'", `sequence = ${n}`),
  'abandoned reservation': set('publication_reservations', "state = 'abandoned'", `sequence = ${n}`),
  'unconfirmed reservation': set('publication_reservations', "state = 'reserved'", `sequence = ${n}`),
  'altered intent': set('publication_reservations', "intent_text = replace(intent_text, 'fixture-run', 'other-run')", `sequence = ${n}`),
  'intent that is not JSON': set('publication_reservations', "intent_text = 'private-text'", `sequence = ${n}`),
  'altered intent digest': set('publication_reservations', `intent_sha256 = ${OTHER_DIGEST}`, `sequence = ${n}`),
  'altered intent with its own digest': rewrite('publication_reservations', 'intent_text', 'intent_sha256', 'fixture-run', 'other-run', `sequence = ${n}`),
  'no outbox row': drop('publication_outbox', `sequence = ${n}`),
  'rejected outbox row': set('publication_outbox', "state = 'rejected', ready_at = NULL", `sequence = ${n}`),
  'ineligible outbox row': set('publication_outbox', "state = 'ineligible', ready_at = NULL", `sequence = ${n}`),
  'other operation': set('publication_outbox', "operation = CASE operation WHEN 'publish' THEN 'rollback' ELSE 'publish' END", `sequence = ${n}`),
  'other prior release': set('publication_outbox', "prior_release_id = 'fixture-p'", `sequence = ${n}`),
  'other new release': set('publication_outbox', "new_release_id = 'fixture-p'", `sequence = ${n}`),
  'later confirmed reservation': `INSERT INTO activist_radar.publication_reservations VALUES (${n + 1}, '{}', 'later', 'confirmed')`,
  'later eligible outbox row': `INSERT INTO activist_radar.publication_outbox VALUES (${n + 1}, 'publish', '${current}', 'fixture-p', 'eligible', 'x')`,
  'other served sequence': set('served_pointer', `sequence = ${n - 1}`),
  'other served generation': set('served_pointer', 'generation = generation - 1'),
});
/** The same for any served release, the baseline included. */
const servedDamage = (current: string): Record<string, string> => ({
  'other served release': set('served_pointer', "current_release_id = 'fixture-p'"),
  'no approval': drop('release_allows', `release_id = '${current}'`),
  'approval of another confirmation': set('release_allows', 'generation = generation + 100', `release_id = '${current}'`),
  'approval of another manifest': set('release_allows', `manifest_sha256 = ${OTHER_DIGEST}`, `release_id = '${current}'`),
  'approval of another checkpoint': set('release_allows', 'checkpoint_sha256 = NULL', `release_id = '${current}'`),
  'no marker': drop('publication_markers', 'generation = (SELECT generation FROM activist_radar.served_pointer)'),
  'altered marker': set('publication_markers', "marker_text = replace(marker_text, 'local-fixture', 'production')", 'generation = (SELECT generation FROM activist_radar.served_pointer)'),
  'marker that is not JSON': set('publication_markers', "marker_text = 'private-text'", 'generation = (SELECT generation FROM activist_radar.served_pointer)'),
  'marker of a superseded confirmation': set('publication_markers', 'superseded = TRUE', 'generation = (SELECT generation FROM activist_radar.served_pointer)'),
});

/** Turns dispatch on at the baseline, and serves guests, the history route and the dispatcher from the same database. */
async function openReaders() {
  await cutOver(w.db, { restoreId: RESTORE_ID, watermark: 0 });
  const side = createSide(w.dataDir);
  const transport = vi.fn(side.options.transport);
  const manager = new SnapshotManager({ ...w.target, restoreId: RESTORE_ID });
  onTestFinished(() => manager.close());
  const app = createApp(manager, createHistoryRoute({ db: w.db, restoreId: RESTORE_ID, key: randomBytes(32), now: () => side.clock.now }));
  const get = async (path: string) => {
    const response = await app.request(path);
    return { status: response.status, text: await response.text() };
  };
  const start = JSON.parse((await get('/api/releases/history')).text) as { cursor: string };
  const drain = () => drainNotices(w.db, { ...side.options, transport });

  /** What a reader of `current` and `previous` gets: the status of every route, and whether any answer names a release. */
  async function read(current: string, previous: string | null) {
    const paths = {
      current: '/api/releases/current', health: '/api/health', overview: '/api/overview', campaigns: '/api/campaigns',
      metadata: `/api/releases/by-id/${current}`, pin: `/api/overview?releaseId=${current}`,
      ...(previous && { previousMetadata: `/api/releases/by-id/${previous}`, previousPin: `/api/overview?releaseId=${previous}` }),
      history: '/api/releases/history', historyFromStart: `/api/releases/history?cursor=${start.cursor}`,
    };
    const answers = await Promise.all(Object.entries(paths).map(async ([name, path]) => [name, await get(path)] as const));
    return {
      statuses: Object.fromEntries(answers.map(([name, { status }]) => [name, status])),
      named: answers.filter(([, { text }]) => /fixture-|private|20\d\d-/.test(text)).map(([name]) => name),
    };
  }

  /** Damages one record at a time. Every reader must refuse, name nothing and send nothing, and read again once it is undone. */
  async function expectClosed(current: string, previous: string | null, cases: Record<string, string>) {
    const healthy = await read(current, previous);
    expect(new Set(Object.values(healthy.statuses))).toEqual(new Set([200]));
    const names = Object.keys(healthy.statuses);
    // Metadata by ID answers 404 for whatever cannot be read now, and health always answers.
    const closed = Object.fromEntries(names.map((name) => [name, /etadata/.test(name) ? 404 : name === 'health' ? 200 : 503]));
    const open: Record<string, unknown> = {};
    for (const [label, sql] of Object.entries(cases)) {
      transport.mockClear();
      const undo = await damage(sql);
      const answer = await read(current, previous);
      const dispatch = (await drain()).status;
      const wrong = [...names.filter((name) => answer.statuses[name] !== closed[name] || answer.named.includes(name)),
        ...(dispatch === 'held' ? [] : [`dispatch ${dispatch}`]), ...(transport.mock.calls.length ? ['sent'] : [])];
      if (wrong.length) open[label] = wrong;
      await undo();
      // A send that should not have happened settled the notice, which would hide the next one.
      await w.query('DELETE FROM activist_radar_notices.deliveries');
      expect(await read(current, previous), `after ${label}`).toEqual(healthy);
    }
    expect(open).toEqual({});
  }
  return { get, drain, transport, expectClosed };
}

const rollBack = async () => {
  const reservation = await w.reserve('rollback', expected.a.ref);
  expect(await rollbackSnapshot({ dataDir: w.dataDir, expectedCurrent: 'fixture-b', targetReleaseId: 'fixture-a', reservation, verifyTarget: w.objects.verifyRelease }))
    .toMatchObject({ status: 'rolled_back' });
  await confirmPublication(w.target, w.writer, reservation);
};

it('closes the baseline everywhere when any of its records is damaged', async () => {
  const { drain, transport, expectClosed } = await openReaders();
  await expectClosed('fixture-a', 'fixture-p', {
    ...servedDamage('fixture-a'),
    'no previous release': set('served_pointer', 'previous_release_id = NULL'),
    'other previous release': set('served_pointer', "previous_release_id = 'fixture-a'"),
    'a confirmed reservation': "INSERT INTO activist_radar.publication_reservations VALUES (1, '{}', 'later', 'confirmed')",
    'an eligible outbox row': "INSERT INTO activist_radar.publication_outbox VALUES (1, 'publish', 'fixture-a', 'fixture-p', 'eligible', 'x')",
  });
  expect(await drain()).toEqual({ status: 'idle', delivered: [], alerts: [] });
  expect(transport).not.toHaveBeenCalled();
}, WORLD_TIMEOUT_MS);

it('closes a published release everywhere when any of its records is damaged, and announces it once they are whole', async () => {
  const { drain, transport, expectClosed } = await openReaders();
  await confirmPublication(w.target, w.writer, await w.commitB());
  await expectClosed('fixture-b', 'fixture-a', {
    ...confirmedDamage(1, 'fixture-b'), ...servedDamage('fixture-b'),
    'no previous release': set('served_pointer', 'previous_release_id = NULL'),
    'other previous release': set('served_pointer', "previous_release_id = 'fixture-p'"),
  });
  transport.mockClear();
  expect(await drain()).toEqual({ status: 'idle', delivered: [{ sequence: 1, releaseId: 'fixture-b' }], alerts: [] });
  expect(transport).toHaveBeenCalledTimes(1);
}, 2 * WORLD_TIMEOUT_MS);

it('closes a rolled back release everywhere when any of its records is damaged, and announces it once they are whole', async () => {
  const { drain, transport, expectClosed } = await openReaders();
  await confirmPublication(w.target, w.writer, await w.commitB());
  await rollBack();
  await expectClosed('fixture-a', null, {
    ...confirmedDamage(2, 'fixture-a'), ...servedDamage('fixture-a'),
    'a previous release': set('served_pointer', "previous_release_id = 'fixture-b'"),
  });
  transport.mockClear();
  expect(await drain()).toEqual({ status: 'idle', delivered: [{ sequence: 2, releaseId: 'fixture-a' }], alerts: [] });
  expect(transport).toHaveBeenCalledTimes(1);
}, 2 * WORLD_TIMEOUT_MS);

it.each([
  ['has no approval', drop('release_allows', "release_id = 'fixture-a'")],
  ['is approved with another manifest', set('release_allows', `manifest_sha256 = ${OTHER_DIGEST}`, "release_id = 'fixture-a'")],
])('hides only the previous release when it %s, and announces nothing', async (_label, sql) => {
  const { get, drain, transport } = await openReaders();
  await confirmPublication(w.target, w.writer, await w.commitB());
  const undo = await damage(sql);
  expect(await w.guests()).toEqual(['fixture-b', null, 1]);
  expect((await get('/api/releases/by-id/fixture-a')).status).toBe(404);
  expect((await get('/api/overview?releaseId=fixture-a')).status).toBe(409);
  expect(await drain()).toEqual({ status: 'held', delivered: [], alerts: ['release-damaged'] });
  expect(transport).not.toHaveBeenCalled();
  await undo();
  expect(await w.guests()).toEqual(['fixture-b', 'fixture-a', 1]);
  expect(await drain()).toMatchObject({ status: 'idle', delivered: [{ sequence: 1 }] });
}, WORLD_TIMEOUT_MS);

it('commits nothing unless the ledger holds the exact reservation', async () => {
  const reserved = await w.reserve('publish', expected.b.ref);
  const accepted: string[] = [];
  for (const [label, sql] of Object.entries({
    missing: drop('publication_reservations', 'sequence = 1'),
    confirmed: set('publication_reservations', "state = 'confirmed'"),
    rejected: set('publication_reservations', "state = 'rejected'"),
    abandoned: set('publication_reservations', "state = 'abandoned'"),
    'at another sequence': set('publication_reservations', 'sequence = 2'),
    'with another intent': set('publication_reservations', "intent_text = replace(intent_text, 'fixture-run', 'other-run')"),
    'with another digest': set('publication_reservations', `intent_sha256 = ${OTHER_DIGEST}`),
  })) {
    const undo = await damage(sql);
    // Undone in the same transaction if the trigger lets it through, so that every case starts from the same reservation.
    const code = await w.db.withWriteTransaction(async (conn) => {
      await conn.query("SELECT set_config('activist_radar.publication_claim', $1, TRUE)", [`${reserved.intentSha256}:${reserved.sequence}`]);
      await conn.query(`INSERT INTO activist_radar.releases (release_id, built_at, schema_version, source_mode, manifest_json)
        VALUES ('fixture-b', $1, '1', 'unknown', $2::JSONB)`,
        [expected.b.manifest.builtAt, JSON.stringify(expected.b.manifest)]);
      await conn.query("INSERT INTO activist_radar.release_checkpoints (release_id, checkpoint_json) VALUES ('fixture-b', $1::JSONB)", [JSON.stringify(candidateB.checkpoint)]);
      await conn.query("UPDATE activist_radar.committed_pointer SET current_release_id = 'fixture-b', previous_release_id = 'fixture-a'");
      throw Object.assign(new Error('Committed'), { code: 'committed' });
    }).catch((error: { code?: string }) => error.code);
    if (code !== 'AR001') accepted.push(`${label}: ${code}`);
    await undo();
  }
  expect(accepted).toEqual([]);
  expect(await w.pairs()).toEqual({ committed: 'fixture-a/fixture-p', served: 'fixture-a/fixture-p@0' });

  // The reservation itself still commits, and a journaled rejection still restores the pair.
  await commitFixture(w.dataDir, 'b', reserved);
  expect(await w.pairs()).toEqual({ committed: 'fixture-b/fixture-a', served: 'fixture-a/fixture-p@0' });
  await rejectPublication(w.target, w.writer, { ...reserved, requestedBy: 'fixture-operator', reason: 'Backup did not finish' });
  expect(await w.pairs()).toEqual({ committed: 'fixture-a/fixture-p', served: 'fixture-a/fixture-p@0' });
}, WORLD_TIMEOUT_MS);
