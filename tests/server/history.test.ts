/** The offline history route, on the real app and an embedded database. The frozen releases go through the real protocol. */
import { randomBytes } from 'node:crypto';
import { inspect } from 'node:util';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { DatabaseHandle, SqlExecutor } from '../../src/db/pg-client.ts';
import { confirmPublication, denyRelease, rejectPublication, restoreProtectedReads } from '../../src/db/publication.ts';
import { rollbackSnapshot } from '../../src/db/refresh-operations.ts';
import { SnapshotManager } from '../../src/db/snapshot-manager.ts';
import { readTransitions } from '../../src/notices/dispatcher.ts';
import type { Notice } from '../../src/notices/notice.ts';
import { createApp } from '../../src/server/app.ts';
import { canonicalJson, sha256String } from '../../src/shared/hash.ts';
import { createHistoryRoute, CURSOR_TTL_MS, HISTORY_PAGE_SIZE, type HistoryOptions, type HistoryResponse } from '../../src/server/history.ts';
import { confirmSynthetic } from '../notices/harness.ts';
import { createWorld, expected, RESTORE_ID, WORLD_TIMEOUT_MS, type World } from '../restore/world.ts';

const NEW_ID = '2'.repeat(32);
/** A new key in every run, so nothing here can open anything real. */
const KEY = randomBytes(32);
const INVALID = { status: 400, body: { error: 'invalid_cursor', message: 'This cursor is not valid. Start again without one.' } };
const CHANGED = { status: 409, body: { error: 'history_changed', message: 'This cursor can no longer be used. Start again without one.' } };
const UNAVAILABLE = { status: 503, body: { error: 'history_unavailable', message: 'Release history is not available right now.' } };
const PAST = '/api/releases/history';

let w: World;
let clock: number;
beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined); // The existing builder warns that it may not prune.
  clock = Date.parse('2026-12-28T12:00:00.000Z');
  w = await createWorld();
}, WORLD_TIMEOUT_MS);

/** The app as a guest reaches it, with the history route on the same database and restore ID. */
async function serve(changes: Partial<HistoryOptions> = {}, world = w) {
  const { restoreId = RESTORE_ID } = changes;
  const manager = new SnapshotManager({ ...world.target, restoreId });
  onTestFinished(() => manager.close());
  const app = createApp(manager, createHistoryRoute({ db: world.db, restoreId, key: KEY, now: () => clock, ...changes }));
  const get = async (path: string) => {
    const res = await app.request(path);
    expect(res.headers.get('cache-control'), path).toBe('no-store');
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  const history = (cursor?: string) => get(cursor === undefined ? PAST : `${PAST}?cursor=${encodeURIComponent(cursor)}`);
  return {
    get, history,
    /** A page, checked for exactly the public fields. */
    async page(cursor?: string): Promise<HistoryResponse> {
      const answer = await history(cursor);
      expect({ ...answer, body: Object.keys(answer.body).sort() }).toEqual({ status: 200, body: ['cursor', 'more', 'served', 'transitions'] });
      const body = answer.body as unknown as HistoryResponse;
      for (const notice of [body.served, ...body.transitions]) expect(Object.keys(notice).sort()).toEqual(['releaseId', 'sequence']);
      expect(body.cursor).toMatch(/^[\w-]{88}$/);
      return body;
    },
  };
}
type Guest = Awaited<ReturnType<typeof serve>>;

/** All pages from here. */
async function readAll(guest: Guest, cursor?: string) {
  const pages: HistoryResponse[] = [];
  do pages.push(await guest.page(pages.at(-1)?.cursor ?? cursor)); while (pages.at(-1)!.more);
  return { pages, cursor: pages.at(-1)!.cursor, transitions: pages.flatMap(({ transitions }) => transitions) };
}

const confirm = (sequence: number, releaseId: 'fixture-a' | 'fixture-p', world = w): Promise<Notice> => confirmSynthetic(world, sequence, releaseId);
const setIntent = (sequence: number, intent: object, world = w) => world.query(
  'UPDATE activist_radar.publication_reservations SET intent_text = $2, intent_sha256 = $3 WHERE sequence = $1',
  [sequence, canonicalJson(intent), sha256String(canonicalJson(intent))]);

/** The database as it was before its last confirmation, which is sound by itself. */
const forgetLast = () => w.db.withConnection((conn) => conn.exec(`
  DELETE FROM activist_radar.publication_outbox WHERE sequence = (SELECT sequence FROM activist_radar.served_pointer);
  DELETE FROM activist_radar.publication_reservations WHERE sequence = (SELECT sequence FROM activist_radar.served_pointer);
  DELETE FROM activist_radar.publication_markers WHERE generation = (SELECT generation FROM activist_radar.served_pointer);
  UPDATE activist_radar.served_pointer s SET sequence = o.sequence, current_release_id = o.new_release_id, previous_release_id = o.prior_release_id,
    generation = (SELECT max(generation) FROM activist_radar.publication_markers)
  FROM activist_radar.publication_outbox o WHERE o.sequence = (SELECT max(sequence) FROM activist_radar.publication_outbox)`));

/** Odd sequences serve P, even ones serve A. */
async function confirmMany(from: number, to: number): Promise<Notice[]> {
  const notices: Notice[] = [];
  for (let sequence = from; sequence <= to; sequence++) notices.push(await confirm(sequence, sequence % 2 ? 'fixture-p' : 'fixture-a'));
  return notices;
}

/**
 * The database, with `before` run ahead of each connection (1 reads the page, 2 checks it), or `query` in place of the
 * real one for the page.
 */
function intercept({ before, query }: { before?: (call: number) => Promise<unknown>; query?: SqlExecutor['query'] }): DatabaseHandle {
  let calls = 0;
  return { ...w.db, async withConnection(run) {
    await before?.(++calls);
    return w.db.withConnection((conn) => run({ ...conn, query: (sql, params) => (query && sql.includes('AS transitions') ? query(sql, params) : conn.query(sql, params)) } as SqlExecutor));
  } };
}

describe('publication lifecycle', () => {
  it('lists the real A -> B -> A only after each confirmation, and pins follow the existing rules', async () => {
    const guest = await serve();
    expect(await guest.history()).toEqual(UNAVAILABLE); // Still the legacy pair.
    await w.admit();
    const start = await guest.page();
    expect(start).toMatchObject({ served: { sequence: 0, releaseId: 'fixture-a' }, transitions: [], more: false });

    const publication = await w.commitB();
    for (const cursor of [undefined, start.cursor]) expect(await guest.page(cursor)).toMatchObject({ served: start.served, transitions: [], more: false });
    await confirmPublication(w.target, w.writer, publication);
    const b = { sequence: 1, releaseId: 'fixture-b' };
    const second = await guest.page(start.cursor);
    expect(second).toMatchObject({ served: b, transitions: [b], more: false });

    const reservation = await w.reserve('rollback', expected.a.ref);
    expect(await rollbackSnapshot({ dataDir: w.dataDir, expectedCurrent: 'fixture-b', targetReleaseId: 'fixture-a', reservation, verifyTarget: w.objects.verifyRelease })).toMatchObject({ status: 'rolled_back' });
    expect(await guest.page(second.cursor)).toMatchObject({ served: b, transitions: [], more: false });
    expect(await guest.get('/api/overview?releaseId=fixture-a')).toMatchObject({ status: 200, body: { releaseId: 'fixture-a' } });
    await confirmPublication(w.target, w.writer, reservation);
    const a = { sequence: 2, releaseId: 'fixture-a' };
    expect(await guest.page(second.cursor)).toMatchObject({ served: a, transitions: [a], more: false });
    // Two missed releases arrive together, and the same cursor can be sent again.
    for (let attempt = 0; attempt < 2; attempt++) expect(await guest.page(start.cursor)).toMatchObject({ served: a, transitions: [b, a], more: false });

    // B stays in the history, but being listed does not make a release readable.
    expect(await guest.get('/api/releases/current')).toMatchObject({ status: 200, body: { releaseId: 'fixture-a', servedSequence: 2 } });
    expect((await guest.get('/api/releases/by-id/fixture-b')).status).toBe(404);
    expect(await guest.get('/api/overview?releaseId=fixture-b')).toMatchObject({ status: 409, body: { currentReleaseId: 'fixture-a' } });
  }, WORLD_TIMEOUT_MS);

  it('never names a rejected candidate', async () => {
    await w.admit();
    const guest = await serve();
    const publication = await w.commitB();
    await rejectPublication(w.target, w.writer, { ...publication, requestedBy: 'fixture-operator', reason: 'Backup did not finish' });
    expect(await guest.page()).toMatchObject({ served: { sequence: 0 }, transitions: [], more: false });
  }, WORLD_TIMEOUT_MS);

  it('is unknown unless it is passed in, and refuses anything but an embedded fixture database', async () => {
    await w.admit();
    const manager = new SnapshotManager({ ...w.target, restoreId: RESTORE_ID });
    onTestFinished(() => manager.close());
    expect((await createApp(manager).request(PAST)).status).toBe(404);
    const options = { db: w.db, restoreId: RESTORE_ID, key: KEY };
    expect(() => createHistoryRoute({ ...options, db: { ...w.db, kind: 'pg' } })).toThrow('embedded database');
    expect(() => createHistoryRoute({ ...options, restoreId: '' })).toThrow();
    expect(() => createHistoryRoute({ ...options, key: KEY.subarray(1) })).toThrow('32 bytes');
  });
});

describe('pages', () => {
  beforeEach(() => w.admit());

  it('gives every one of 120 releases once in bounded pages, and repeats a page that was lost', async () => {
    const all = await confirmMany(1, 2 * HISTORY_PAGE_SIZE + 20);
    const guest = await serve();
    const { pages, transitions, cursor } = await readAll(guest);
    expect(transitions).toEqual(all);
    expect(pages.map((page) => [page.transitions.length, page.more])).toEqual([[50, true], [50, true], [20, false]]);
    const { cursor: _, ...third } = pages[2]!;
    expect(await guest.page(pages[1]!.cursor)).toMatchObject(third);
    expect(await guest.page(cursor)).toMatchObject({ transitions: [], more: false });

    const news = await confirmMany(121, 123);
    expect((await readAll(guest, cursor)).transitions).toEqual(news);
    // A page in the middle now reaches further, still without a gap or a repeat.
    expect((await readAll(guest, pages[0]!.cursor)).transitions).toEqual([...all.slice(50), ...news]);
  }, WORLD_TIMEOUT_MS);

  it('ends on a full page without an empty one after it', async () => {
    await confirmMany(1, HISTORY_PAGE_SIZE);
    expect(await (await serve()).page()).toMatchObject({ transitions: { length: HISTORY_PAGE_SIZE }, more: false });
  });

  it('reaches the last possible sequence and continues from it', async () => {
    const last = await confirm(2 ** 31 - 1, 'fixture-p');
    const guest = await serve();
    const { cursor, ...page } = await guest.page();
    expect(page).toEqual({ served: last, transitions: [last], more: false });
    expect(await guest.page(cursor)).toMatchObject({ served: last, transitions: [], more: false });
  });
});

describe('withdrawal', () => {
  beforeEach(() => w.admit());

  it('drops a denied release at once and ends every cursor from before', async () => {
    const all = await confirmMany(1, HISTORY_PAGE_SIZE + 2);
    const guest = await serve();
    const first = await guest.page();
    const { cursor } = await readAll(guest);
    await denyRelease(w.target, 'fixture-p', 'Withdrawn');
    for (const stale of [first.cursor, cursor]) expect(await guest.history(stale)).toEqual(CHANGED);
    const fresh = await readAll(guest);
    expect(fresh.transitions).toEqual(all.filter(({ releaseId }) => releaseId === 'fixture-a'));
    expect(fresh.pages).toHaveLength(1);
    expect((await guest.page(fresh.cursor)).transitions).toEqual([]);
  }, WORLD_TIMEOUT_MS);

  it.each([
    ['page two', 0, 1], ['page two', 0, 2], ['the last page', 1, 1], ['the last page', 1, 2], ['a check with nothing new', 2, 1], ['a check with nothing new', 2, 2],
  ])('answers 409 at once when a release is denied during %s (from page %i, before read %i)', async (_name, from, moment) => {
    await confirmMany(1, 2 * HISTORY_PAGE_SIZE + 2);
    const { pages } = await readAll(await serve());
    const guest = await serve({ db: intercept({ before: async (call) => { if (call === moment) await denyRelease(w.target, 'fixture-p', 'Withdrawn'); } }) });
    expect(await guest.history(pages[from]!.cursor)).toEqual(CHANGED);
  }, WORLD_TIMEOUT_MS);

  it('never sends a first page with a release denied after it was read', async () => {
    const [, a] = await confirmMany(1, 2);
    const guest = await serve({ db: intercept({ before: async (call) => { if (call === 2) await denyRelease(w.target, 'fixture-p', 'Withdrawn'); } }) });
    expect(await guest.history()).toEqual(UNAVAILABLE);
    expect((await guest.page()).transitions).toEqual([a]);
  });

  it('closes when the current release is denied, like every other guest read', async () => {
    await confirmMany(1, 2);
    const guest = await serve();
    const { cursor } = await guest.page();
    await denyRelease(w.target, 'fixture-a', 'Withdrawn');
    expect(await guest.history(cursor)).toEqual(CHANGED);
    expect(await guest.history()).toEqual(UNAVAILABLE);
    expect((await guest.get('/api/releases/current')).status).toBe(503);
  });
});

describe('cursors', () => {
  beforeEach(() => w.admit());

  it('refuses every altered or foreign cursor alike, before it reads the database', async () => {
    const guest = await serve();
    const { cursor } = await guest.page();
    const other = await (await serve({ key: randomBytes(32) })).page();
    const withConnection = vi.spyOn(w.db, 'withConnection');
    const flip = (index: number) => cursor.slice(0, index) + (cursor[index] === 'A' ? 'B' : 'A') + cursor.slice(index + 1);
    const forged = [
      ...Array.from(cursor, (_, index) => flip(index)), other.cursor,
      '', '0', '1', 'null', cursor.slice(1), cursor.slice(0, 84), `${cursor}A`, `${cursor}=`, ` ${cursor}`, 'A'.repeat(88), 'A'.repeat(100_000), `${cursor.slice(0, 87)}é`,
    ];
    for (const value of forged) expect(await guest.history(value), value.slice(0, 80)).toEqual(INVALID);
    expect(await guest.get(`${PAST}?cursor=${cursor}&cursor=${cursor}`)).toEqual(INVALID);
    expect(withConnection).not.toHaveBeenCalled();
  });

  it('expires, unless it is used in time', async () => {
    const guest = await serve();
    const { cursor } = await guest.page();
    clock += CURSOR_TTL_MS - 1;
    const renewed = await guest.page(cursor);
    clock += 1;
    expect(await guest.history(cursor)).toEqual(CHANGED);
    await guest.page(renewed.cursor);
  });

  it('survives a restart of the server, but not a restore under a new restore ID', async () => {
    await confirmMany(1, 1);
    const { cursor } = await (await serve()).page();
    expect(await (await serve()).page(cursor)).toMatchObject({ transitions: [] });

    const copy = await createWorld();
    await copy.admit();
    await restoreProtectedReads(copy.target, { ...copy.writer, restoreId: NEW_ID });
    // A server still set to the old ID has nothing to read. One with the new ID refuses older cursors, with the same key.
    expect(await (await serve({}, copy)).history(cursor)).toEqual(UNAVAILABLE);
    const restored = await serve({ restoreId: NEW_ID }, copy);
    expect(await restored.history(cursor)).toEqual(INVALID);
    expect(await restored.page()).toMatchObject({ served: { sequence: 0 }, transitions: [] });
  }, WORLD_TIMEOUT_MS);

  it('names no position: a cursor from the same place is different every time', async () => {
    const guest = await serve();
    expect((await guest.page()).cursor).not.toBe((await guest.page()).cursor);
  });
});

describe('unsafe state', () => {
  beforeEach(() => w.admit());

  it.each([
    ['reads are closed', 'SELECT activist_radar.publication_close_reads()', `UPDATE activist_radar.publication_control SET restore_id = '${RESTORE_ID}'`],
    ['the outbox lost the served release', "UPDATE activist_radar.publication_outbox SET state = 'ineligible', ready_at = NULL WHERE sequence = 2",
      "UPDATE activist_radar.publication_outbox SET state = 'eligible', ready_at = 'synthetic' WHERE sequence = 2"],
    ['the served pair fell behind its outbox', 'UPDATE activist_radar.served_pointer SET sequence = 1', 'UPDATE activist_radar.served_pointer SET sequence = 2'],
  ])('gives nothing while %s, and the cursor works again afterwards', async (_name, damage, repair) => {
    await confirmMany(1, 2);
    const guest = await serve();
    const { cursor } = await guest.page();
    await w.query(damage);
    for (const value of [undefined, cursor]) expect(await guest.history(value)).toEqual(UNAVAILABLE);
    await w.query(repair);
    expect(await guest.page(cursor)).toMatchObject({ served: { sequence: 2 }, transitions: [] });
  });

  it('gives nothing outside the fixture environment', async () => {
    const db = { ...w.db, withConnection: (run) => w.db.withConnection((conn) => run({ ...conn, query: (sql, params) =>
      conn.query(sql, params?.map((value) => (value === 'local-fixture' ? 'production' : value))) } as SqlExecutor)) } as DatabaseHandle;
    expect(await (await serve({ db })).history()).toEqual(UNAVAILABLE);
  });

  it('refuses a database that went back to before the cursor', async () => {
    await confirmMany(1, 2);
    const { cursor } = await (await serve()).page();
    const older = await createWorld();
    await older.admit();
    expect(await (await serve({}, older)).history(cursor)).toEqual(UNAVAILABLE);
  }, WORLD_TIMEOUT_MS);

  it('refuses a database that lost releases the reader was told about, even above the cursor position', async () => {
    await confirmMany(1, HISTORY_PAGE_SIZE + 2);
    const guest = await serve();
    const { cursor, more } = await guest.page();
    expect(more).toBe(true);
    await forgetLast();
    expect(await guest.history(cursor)).toEqual(UNAVAILABLE);
    // What is left is sound, so only the cursor shows the loss.
    expect(await guest.page()).toMatchObject({ served: { sequence: 51 } });
    await confirm(52, 'fixture-a');
    expect(await guest.page(cursor)).toMatchObject({ served: { sequence: 52 }, transitions: [{ sequence: 51 }, { sequence: 52 }] });
  }, WORLD_TIMEOUT_MS);

  it('refuses another history with the same restore ID, at the sequence that the reader knew and after it', async () => {
    const start = (await (await serve()).page()).cursor;
    await confirmMany(1, 2);
    const known = (await (await serve()).page()).cursor;
    // Sound by itself, but release 2 is another one.
    const copy = await createWorld();
    await copy.admit();
    const other = await serve({}, copy);
    await confirm(2, 'fixture-p', copy);
    expect(await other.page()).toMatchObject({ served: { sequence: 2, releaseId: 'fixture-p' }, transitions: [{ sequence: 2 }] });
    expect(await other.history(known)).toEqual(UNAVAILABLE);
    await confirm(3, 'fixture-a', copy);
    expect(await other.history(known)).toEqual(UNAVAILABLE);
    // Both start from the same baseline, and the history that the cursor came from goes on.
    expect(await other.page(start)).toMatchObject({ transitions: [{ sequence: 2 }, { sequence: 3 }] });
    await confirmMany(3, 3);
    expect(await (await serve()).page(known)).toMatchObject({ transitions: [{ sequence: 3 }] });
  }, WORLD_TIMEOUT_MS);

  it.each([
    ['was lost', ['DELETE FROM activist_radar.publication_outbox WHERE sequence <= 2', 'DELETE FROM activist_radar.publication_reservations WHERE sequence <= 2']],
    ['is no longer confirmed', ["UPDATE activist_radar.publication_reservations SET state = 'rejected' WHERE sequence = 2"]],
    ['is no longer in the outbox', ["UPDATE activist_radar.publication_outbox SET state = 'rejected', ready_at = NULL WHERE sequence = 2"]],
  ])('refuses a cursor when the release that the reader knew %s, although the next one replaced the same ID', async (_name, damage) => {
    const start = (await (await serve()).page()).cursor;
    await confirmMany(1, 2);
    const guest = await serve();
    const known = (await guest.page()).cursor;
    // The baseline, release 2 and the one that release 3 replaced are all A.
    await confirmMany(3, 3);
    expect(await guest.page(known)).toMatchObject({ transitions: [{ sequence: 3 }] });
    for (const sql of damage) await w.query(sql);
    expect(await guest.history(known)).toEqual(UNAVAILABLE);
    // A reader who was never told about release 2 has nothing to compare. The other two rows no longer agree.
    if (damage.length === 2) expect(await guest.page(start)).toMatchObject({ transitions: [{ sequence: 3 }] });
  });

  it('continues past skipped sequences, withdrawn releases and an ID that is served again', async () => {
    const guest = await serve();
    let { cursor } = await guest.page();
    const all: Notice[] = [];
    for (const [sequence, releaseId] of [[2, 'fixture-p'], [5, 'fixture-a'], [6, 'fixture-p'], [9, 'fixture-a']] as const) {
      all.push(await confirm(sequence, releaseId));
      const page = await guest.page(cursor);
      expect(page.transitions).toEqual(all.slice(-1));
      cursor = page.cursor;
    }
    await denyRelease(w.target, 'fixture-p', 'Withdrawn');
    const left = await guest.page();
    expect(left.transitions).toEqual([all[1], all[3]]);
    expect(await guest.page(left.cursor)).toMatchObject({ served: { sequence: 9 }, transitions: [] });
  });

  it.each([
    ['is rejected', "state = 'rejected', ready_at = NULL"],
    ['is pending again', "state = 'ineligible', ready_at = NULL"],
    ['loses its time', 'ready_at = NULL'],
    ['names another release', "new_release_id = 'fixture-a'"],
  ])('gives nothing when the outbox row of an old release %s after the page was read', async (_name, damage) => {
    const { cursor } = await (await serve()).page();
    await confirmMany(1, 3);
    await w.query('ALTER TABLE activist_radar.publication_outbox DROP CONSTRAINT IF EXISTS publication_outbox_check');
    for (const value of [undefined, cursor]) {
      await w.query("UPDATE activist_radar.publication_outbox SET state = 'eligible', ready_at = 'synthetic', new_release_id = 'fixture-p' WHERE sequence = 1");
      const guest = await serve({ db: intercept({ before: async (call) => {
        if (call === 2) await w.query(`UPDATE activist_radar.publication_outbox SET ${damage} WHERE sequence = 1`);
      } }) });
      expect(await guest.history(value)).toEqual(UNAVAILABLE);
    }
  });

  it('never skips a confirmed release that lost its approval', async () => {
    await confirmMany(1, 2);
    await w.query("DELETE FROM activist_radar.release_allows WHERE release_id = 'fixture-p'");
    expect((await readTransitions(w.db, { restoreId: RESTORE_ID, after: 0 }))!.transitions).toMatchObject([{ sequence: 2 }]);
    expect(await (await serve()).history()).toEqual(UNAVAILABLE);
  });

  it('gives nothing when the served pair and the last release of a page disagree on the ID', async () => {
    const listed = await confirmMany(1, 2);
    const wrong = { sequence: 2, releaseId: 'fixture-p', transitions: listed };
    await w.query("UPDATE activist_radar.served_pointer SET current_release_id = 'fixture-p', previous_release_id = 'fixture-a'");
    // The pointer agrees with the page's served release, and the ledger with its last one.
    expect(await (await serve({ db: intercept({ query: async () => [wrong] as never }) })).history()).toEqual(UNAVAILABLE);
  });

  it('gives nothing for a page of real releases that is too long, or runs past the served one', async () => {
    const listed = await confirmMany(1, 1);
    const read = async (answer: object, cursor?: string) => (await serve({ db: intercept({ query: async () => [answer] as never }) })).history(cursor);
    const { body } = await read({ ...listed[0]!, transitions: listed.slice(0, 1) });
    listed.push(...await confirmMany(2, HISTORY_PAGE_SIZE + 1));
    expect(await read({ ...listed.at(-1)!, transitions: listed })).toEqual(UNAVAILABLE);

    await forgetLast();
    // Fifty releases, so the page would end at 51.
    expect(await read({ ...listed[49]!, transitions: listed.slice(1) }, body.cursor as string)).toEqual(UNAVAILABLE);
    expect(await read({ ...listed[49]!, transitions: listed.slice(1, 50) }, body.cursor as string)).toMatchObject({ status: 200 });
  }, WORLD_TIMEOUT_MS);

  it('gives nothing when a release is confirmed while the page is read, and everything on the next try', async () => {
    const [one] = await confirmMany(1, 1);
    const { cursor } = await (await serve()).page();
    const guest = await serve({ db: intercept({ before: async (call) => { if (call === 2) await confirmMany(2, 2); } }) });
    expect(await guest.history(cursor)).toEqual(UNAVAILABLE);
    expect(await guest.page(cursor)).toMatchObject({ transitions: [{ sequence: 2 }] });
    expect((await guest.page()).transitions).toMatchObject([one, { sequence: 2 }]);
  });

  it('never names a rejected rollback whose outbox row was damaged to look confirmed, under a later valid release', async () => {
    const guest = await serve();
    await confirmPublication(w.target, w.writer, await w.commitB());
    const { cursor } = await guest.page();
    const rollBack = async () => {
      const reservation = await w.reserve('rollback', expected.a.ref);
      expect(await rollbackSnapshot({ dataDir: w.dataDir, expectedCurrent: 'fixture-b', targetReleaseId: 'fixture-a', reservation, verifyTarget: w.objects.verifyRelease })).toMatchObject({ status: 'rolled_back' });
      return reservation;
    };
    await rejectPublication(w.target, w.writer, { ...await rollBack(), requestedBy: 'fixture-operator', reason: 'Backup did not finish' });
    await confirmPublication(w.target, w.writer, await rollBack());
    const [b, a] = [{ sequence: 1, releaseId: 'fixture-b' }, { sequence: 3, releaseId: 'fixture-a' }];
    expect(await guest.page()).toMatchObject({ served: a, transitions: [b, a] });
    // The rejected sequence is a normal gap, for a cursor from before it and for one from after it.
    const last = await guest.page(cursor);
    expect(last).toMatchObject({ served: a, transitions: [a] });
    expect(await guest.page(last.cursor)).toMatchObject({ served: a, transitions: [] });

    await w.query("UPDATE activist_radar.publication_outbox SET state = 'eligible', ready_at = 'damaged' WHERE sequence = 2");
    // The accepted reader lists it, because its release was approved earlier.
    expect((await readTransitions(w.db, { restoreId: RESTORE_ID, after: 0 }))!.transitions).toEqual([b, { ...a, sequence: 2 }, a]);
    for (const value of [undefined, cursor]) expect(await guest.history(value)).toEqual(UNAVAILABLE);
    expect(await guest.get('/api/releases/current')).toMatchObject({ status: 200, body: { servedSequence: 3 } });
  }, WORLD_TIMEOUT_MS);

  const intent = (changes: object) => ({ environment: 'local-fixture', nonce: 2, operation: 'publish', target: expected.a.ref, base: { committed: { currentReleaseId: 'fixture-p' } }, ...changes });
  const reservation = (change: string) => () => w.query(`UPDATE activist_radar.publication_reservations SET ${change} WHERE sequence = 2`);
  const outbox = (change: string) => () => w.query(`UPDATE activist_radar.publication_outbox SET ${change} WHERE sequence = 2`);
  it.each<[string, () => Promise<unknown>]>([
    ['was rejected', reservation("state = 'rejected'")],
    ['was abandoned', reservation("state = 'abandoned'")],
    ['has another digest', reservation("intent_sha256 = repeat('0', 64)")],
    ['has a changed intent', reservation("intent_text = replace(intent_text, 'publish', 'rollback')")],
    ['is for another environment', () => setIntent(2, intent({ environment: 'production' }))],
    ['is for another action', () => setIntent(2, intent({ operation: 'rollback' }))],
    ['is for another release', () => setIntent(2, intent({ target: expected.p.ref }))],
    ['is for another manifest', () => setIntent(2, intent({ target: { ...expected.a.ref, manifestSha256: '0'.repeat(64) } }))],
    ['is for another checkpoint', () => setIntent(2, intent({ target: { ...expected.a.ref, checkpointSha256: null } }))],
    ['is based on another release', () => setIntent(2, intent({ base: { committed: { currentReleaseId: 'fixture-a' } } }))],
    ['has an outbox row for another release', outbox("new_release_id = 'fixture-p'")],
    ['has an outbox row for another action', outbox("operation = 'rollback'")],
    ['lost its outbox row', outbox("state = 'rejected', ready_at = NULL")],
  ])('gives nothing when the reservation of a listed release %s, whether it is old or served now', async (_name, damage) => {
    await confirmMany(1, 2);
    await damage();
    const guest = await serve();
    expect(await guest.history()).toEqual(UNAVAILABLE);
    await confirmMany(3, 3);
    expect(await guest.history()).toEqual(UNAVAILABLE);
  });

  it('checks the served release also when a page has nothing new', async () => {
    await confirmMany(1, 2);
    const guest = await serve();
    const { cursor } = await guest.page();
    await w.query("UPDATE activist_radar.publication_reservations SET state = 'rejected' WHERE sequence = 2");
    expect(await guest.history(cursor)).toEqual(UNAVAILABLE);
  });

  const [one, two] = [{ sequence: 1, releaseId: 'fixture-p' }, { sequence: 2, releaseId: 'fixture-a' }];
  it.each<[string, Record<string, unknown>, number?]>([
    ['a private field', { ...two, transitions: [{ ...one, reason: 'private-reason' }, two] }],
    ['an unsafe release ID', { ...two, transitions: [{ ...one, releaseId: '../private' }, two] }],
    ['another release at the served sequence', { ...two, transitions: [one, { ...two, releaseId: 'fixture-p' }] }],
    ['another served release', { ...two, releaseId: 'fixture-p', transitions: [one, two] }],
    ['the baseline', { ...two, transitions: [{ ...one, sequence: 0 }, two] }],
    ['releases out of order', { ...two, transitions: [two, one] }],
    ['a repeated release', { ...two, transitions: [one, two, two] }],
    ['a release that is not served yet', { ...two, transitions: [one, two, { sequence: 3, releaseId: 'fixture-b' }] }],
    ['a sequence out of range', { ...two, sequence: 2 ** 31, transitions: [one, { ...two, sequence: 2 ** 31 }] }],
    ['a gap before the served release', { ...two, transitions: [one] }],
    ['a gap at its start', { ...two, transitions: [two] }],
    ['nothing although releases were confirmed', { ...two, transitions: [] }],
    ['nothing although one release is new', { ...two, transitions: [] }, 1],
  ])('gives nothing when a page has %s', async (_name, row, from = 0) => {
    await confirmMany(1, from);
    const { cursor } = await (await serve()).page();
    await confirmMany(from + 1, 2);
    const read = async (answer: Record<string, unknown>) => (await serve({ db: intercept({ query: async () => [answer] as never }) })).history(cursor);
    expect(await read({ ...two, transitions: [one, two].slice(from) })).toMatchObject({ status: 200 });
    expect(await read(row)).toEqual(UNAVAILABLE);
  });

  it('answers a database failure like the rest of the API, and logs nothing private', async () => {
    await confirmMany(1, 2);
    const { cursor } = await (await serve()).page();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failed = { status: 500, body: { error: 'internal_error', message: 'Unexpected server error.' } };
    const fail = async () => {
      throw Object.assign(new Error('private-message', { cause: 'private-cause' }), { name: 'private-name', code: 'private-code', query: 'private-query', params: [RESTORE_ID, 2] });
    };
    expect(await (await serve({ db: intercept({ query: fail }) })).history(cursor)).toEqual(failed);
    // A real one: PGlite names the text it cannot read, the statement and its parameters. Not in the served release, whose
    // damage closes reads before anything is parsed.
    await confirmMany(3, 4);
    await w.query("UPDATE activist_radar.publication_reservations SET intent_text = 'private-text' WHERE sequence = 3");
    await expect(w.query('SELECT intent_text::JSONB FROM activist_radar.publication_reservations WHERE sequence = $1', [3])).rejects.toThrow(/private|json/);
    expect(await (await serve()).history(cursor)).toEqual(failed);
    expect(error.mock.calls).toEqual([['[api] unhandled error'], ['[api] unhandled error']]);
    expect(inspect(error.mock.calls)).not.toMatch(new RegExp(`private|${RESTORE_ID}`));
  });
});
