import { constants } from 'node:fs';
import { cp, mkdtemp, rename, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { releasesDirFor } from '../../src/db/builder.ts';
import { openDatabase, type DatabaseHandle } from '../../src/db/pg-client.ts';
import { confirmPublication, denyRelease } from '../../src/db/publication.ts';
import { rollbackSnapshot } from '../../src/db/refresh-operations.ts';
import { BACKOFF_MS, cutOver, drainNotices, LEASE_MS, readTransitions, SEQUENCE_ALERT, type DrainOptions } from '../../src/notices/dispatcher.ts';
import { applyServed, startReader, type Notice, type NoticeReceipt } from '../../src/notices/notice.ts';
import { createWorld, expected, RESTORE_ID, WORLD_TIMEOUT_MS, type World } from '../restore/world.ts';
import { catchUp, confirmSynthetic, createSide } from './harness.ts';

let w: World;
let side: ReturnType<typeof createSide>;
const network = vi.fn<typeof fetch>();
beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined); // The existing builder warns that it may not prune.
  network.mockReset().mockRejectedValue(new Error('No network in tests'));
  vi.stubGlobal('fetch', network);
  w = await createWorld();
  await w.admit();
  side = createSide(w.dataDir);
}, WORLD_TIMEOUT_MS);
afterEach(() => { expect(network).not.toHaveBeenCalled(); });

const start = () => cutOver(w.db, { restoreId: RESTORE_ID, watermark: 0 });
const drain = (changes: Partial<DrainOptions> = {}, db: DatabaseHandle = w.db) => drainNotices(db, { ...side.options, ...changes });
const page = (after: number, limit = 50, db: DatabaseHandle = w.db) => readTransitions(db, { restoreId: RESTORE_ID, after, limit });
const DELIVERIES = 'SELECT sequence, state, attempts, receipt FROM activist_radar_notices.deliveries ORDER BY sequence';
const latest = async () => (await side.receiver.state()).latest;
const idle = (...delivered: Notice[]) => ({ status: 'idle', delivered, alerts: [] });
const receipt = (notice: Notice, outcome: NoticeReceipt['outcome'] = 'advanced') => ({ ...notice, outcome });
const lost = async (request: Parameters<DrainOptions['transport']>[0]) => { await side.receiver.receive(request); throw new Error('Lost acknowledgement'); };
const down = async () => { throw new Error('Receiver down'); };
/** A transport that waits for `release` before it delivers, and says when it was reached. */
function paused() {
  let release!: () => void;
  let reached!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const sending = new Promise<void>((resolve) => { reached = resolve; });
  const transport: DrainOptions['transport'] = async (request) => { reached(); await gate; return side.receiver.receive(request); };
  return { release, sending, transport };
}

it('announces the real A -> B -> A only after each confirmation, and a tab that missed B prompts once', async () => {
  await start();
  const online = startReader({ sequence: 0, releaseId: 'fixture-a' }, 'fixture-a');
  const offline = online;

  const publication = await w.commitB();
  expect(await drain()).toEqual(idle()); // Committed, not confirmed.
  await confirmPublication(w.target, w.writer, publication);
  const b = { sequence: 1, releaseId: 'fixture-b' };
  expect(await drain()).toEqual(idle(b));
  expect(await drain()).toEqual(idle());
  const afterB = applyServed(online, (await page(0))!.served);
  expect(afterB).toEqual({ processed: 1, prompt: b });

  const reservation = await w.reserve('rollback', expected.a.ref);
  expect(await rollbackSnapshot({ dataDir: w.dataDir, expectedCurrent: 'fixture-b', targetReleaseId: 'fixture-a', reservation, verifyTarget: w.objects.verifyRelease })).toMatchObject({ status: 'rolled_back' });
  expect(await drain()).toEqual(idle());
  expect(await latest()).toEqual(b);
  await confirmPublication(w.target, w.writer, reservation);
  const a = { sequence: 2, releaseId: 'fixture-a' };
  expect(await drain()).toEqual(idle(a));
  expect(await latest()).toEqual(a);
  expect(await w.query(DELIVERIES)).toEqual([
    { sequence: 1, state: 'delivered', attempts: 1, receipt: receipt(b) },
    { sequence: 2, state: 'delivered', attempts: 1, receipt: receipt(a) },
  ]);

  expect(await page(0)).toEqual({ served: a, transitions: [b, a], through: 2 });
  for (const tab of [afterB, offline]) expect(applyServed(tab, a)).toEqual({ processed: 2, prompt: a });
}, WORLD_TIMEOUT_MS);

describe('cutover', () => {
  it('sends nothing before it, and never anything up to its watermark', async () => {
    await confirmSynthetic(w, 1, 'fixture-p');
    expect(await drain()).toEqual({ status: 'off', delivered: [], alerts: [] });
    await expect(cutOver(w.db, { restoreId: RESTORE_ID, watermark: 0 })).rejects.toThrow('Guests read sequence 1');
    expect(await drain()).toMatchObject({ status: 'off' });
    await cutOver(w.db, { restoreId: RESTORE_ID, watermark: 1 });
    expect(await drain()).toEqual(idle());
    const next = await confirmSynthetic(w, 2, 'fixture-a');
    expect(await drain()).toEqual(idle(next));
    // Repeating it is harmless. Moving it is not possible.
    await cutOver(w.db, { restoreId: RESTORE_ID, watermark: 1 });
    await expect(cutOver(w.db, { restoreId: RESTORE_ID, watermark: 2 })).rejects.toThrow('already start after sequence 1');
    expect((await w.query(DELIVERIES)).map(({ sequence }) => sequence)).toEqual([2]);
  });

  it('refuses closed reads and any database that is not embedded', async () => {
    await expect(cutOver(w.db, { restoreId: '2'.repeat(32), watermark: 0 })).rejects.toThrow('reads-closed');
    const remote = { ...w.db, kind: 'pg' } as DatabaseHandle;
    await expect(cutOver(remote, { restoreId: RESTORE_ID, watermark: 0 })).rejects.toThrow('embedded database');
    await expect(drain({}, remote)).rejects.toThrow('embedded database');
  });
});

describe('what is sent', () => {
  beforeEach(start);

  it.each<[string, 'publish' | 'rollback', () => Promise<unknown>]>([
    ['denied', 'publish', () => denyRelease(w.target, 'fixture-p', 'Withdrawn')],
    // Outside the served pair, which has no previous release after a rollback.
    ['not approved', 'rollback', () => w.query("DELETE FROM activist_radar.release_allows WHERE release_id = 'fixture-p'")],
  ])('is only the release guests read now. Older rows are settled unsent, and history leaves out a release that is %s', async (_label, last, withhold) => {
    for (const sequence of [1, 2, 3]) await confirmSynthetic(w, sequence, sequence % 2 ? 'fixture-p' : 'fixture-a');
    await confirmSynthetic(w, 4, 'fixture-a', last);
    await withhold();
    const current = { sequence: 4, releaseId: 'fixture-a' };
    expect(await drain()).toEqual(idle(current));
    expect((await w.query(DELIVERIES)).map(({ sequence, state, attempts }) => [sequence, state, attempts])).toEqual([
      [1, 'withheld', 0], [2, 'superseded', 0], [3, 'withheld', 0], [4, 'delivered', 1],
    ]);
    expect(await page(0)).toEqual({ served: current, transitions: [{ sequence: 2, releaseId: 'fixture-a' }, current], through: 4 });
    // No page names the withheld release or stops at its sequence.
    expect(await page(0, 1)).toEqual({ served: current, transitions: [{ sequence: 2, releaseId: 'fixture-a' }], through: 2 });
    expect(await page(2, 1)).toMatchObject({ transitions: [current], through: 4 });
    expect(await page(4)).toEqual({ served: current, transitions: [], through: 4 });
  });

  it('is nothing while it is unsafe, even between two attempts, and resumes once it is safe', async () => {
    const control = 'UPDATE activist_radar.publication_control SET';
    const row = (sequence: number, set: string) => w.query(`UPDATE activist_radar.publication_outbox SET ${set} WHERE sequence = ${sequence}`);
    const approval = (from: string, to: string) => w.query(`UPDATE activist_radar.release_allows SET release_id = '${to}' WHERE release_id = '${from}'`);
    const delivery = (sequence: number, releaseId: string) => w.query(`UPDATE activist_radar_notices.deliveries SET release_id = '${releaseId}' WHERE sequence = ${sequence}`);
    const previous = (value: string) => w.query(`UPDATE activist_radar.served_pointer SET previous_release_id = ${value}`);
    const manifest = (value: string) => w.query(`UPDATE activist_radar.releases SET manifest_json = manifest_json ${value} WHERE release_id = 'fixture-a'`);
    // A real denial or freeze cannot be undone like this. Undoing it here only shows that the notice was kept.
    const cases: Array<[label: string, reason: string, change: (sequence: number) => Promise<unknown>, undo: (sequence: number) => Promise<unknown>]> = [
      ['the current release is denied', 'reads-closed', () => denyRelease(w.target, 'fixture-p', 'Withdrawn'), () => w.query('DELETE FROM activist_radar.release_denials')],
      ['a restore has closed reads', 'reads-closed', () => w.query('SELECT activist_radar.publication_close_reads()'), () => w.query(`${control} restore_id = '${RESTORE_ID}'`)],
      ['readers wait for a new restore ID', 'reads-closed', () => w.query(`${control} restore_id = '${'2'.repeat(32)}'`), () => w.query(`${control} restore_id = '${RESTORE_ID}'`)],
      ['publication is frozen', 'publication-frozen', () => w.query("SELECT activist_radar.publication_freeze('Conflict')"), () => w.query(`${control} frozen_reason = NULL`)],
      ['the outbox names another release', 'ledger-mismatch', (n) => row(n, "new_release_id = 'fixture-a'"), (n) => row(n, "new_release_id = 'fixture-p'")],
      ['the outbox row is not eligible', 'ledger-mismatch', (n) => row(n, "state = 'rejected', ready_at = NULL"), (n) => row(n, "state = 'eligible', ready_at = 'synthetic'")],
      ['the pair lost its previous release', 'ledger-mismatch', () => previous('NULL'), () => previous("'fixture-a'")],
      ['the pair names another previous release', 'ledger-mismatch', () => previous("'fixture-p'"), () => previous("'fixture-a'")],
      ['the pair kept a previous release after a rollback', 'ledger-mismatch', (n) => row(n, "operation = 'rollback'"), (n) => row(n, "operation = 'publish'")],
      ['the previous release of the pair is damaged', 'release-damaged', () => manifest(`|| '{"unknown":1}'`), () => manifest("- 'unknown'")],
      ['the previous release of the pair has no approval', 'release-damaged', () => approval('fixture-a', 'none'), () => approval('none', 'fixture-a')],
      ['the delivery row names another release', 'delivery-mismatch', (n) => delivery(n, 'fixture-a'), (n) => delivery(n, 'fixture-p')],
    ];
    await w.query('ALTER TABLE activist_radar.releases DISABLE TRIGGER USER');
    for (const [index, [label, reason, change, undo]] of cases.entries()) {
      const notice = await confirmSynthetic(w, index + 1, 'fixture-p');
      const transport = vi.fn(down);
      expect(await drain({ transport, sleep: async () => { await change(notice.sequence); } }), label).toEqual({ status: 'held', delivered: [], alerts: [reason] });
      expect(await drain({ transport }), label).toMatchObject({ status: 'held' });
      expect(transport, label).toHaveBeenCalledTimes(1);
      expect((await w.query(DELIVERIES)).at(-1), label).toEqual({ sequence: notice.sequence, state: 'pending', attempts: 1, receipt: null });
      // History refuses what guests may not read, which includes a served pair that its own records do not confirm.
      expect(await page(index) === null, label).toBe(reason === 'reads-closed' || reason === 'ledger-mismatch');
      await undo(notice.sequence);
      expect(await drain(), label).toEqual(idle(notice));
    }
  });

  it('switches to a newer release that is confirmed between two attempts', async () => {
    await confirmSynthetic(w, 1, 'fixture-p');
    let next!: Notice;
    const transport = vi.fn(side.options.transport).mockImplementationOnce(down);
    const result = await drain({ transport, sleep: async () => { next = await confirmSynthetic(w, 2, 'fixture-a'); } });
    expect(result).toEqual(idle(next));
    expect((await w.query(DELIVERIES)).map(({ state }) => state)).toEqual(['superseded', 'delivered']);
  });

  it('reaches the last sequence with an alert, and has nothing after it', async () => {
    const max = 2_147_483_647;
    const near = await confirmSynthetic(w, SEQUENCE_ALERT - 1, 'fixture-p');
    expect(await drain()).toEqual(idle(near));
    const last = await confirmSynthetic(w, max, 'fixture-a');
    expect(await drain()).toEqual({ ...idle(last), alerts: ['sequence-near-limit'] });
    await expect(confirmSynthetic(w, max + 1, 'fixture-p')).rejects.toThrow(/out of range/);
    // The real protocol cannot reserve past it either.
    await expect(w.reserve('publish', expected.b.ref)).rejects.toThrow();
    expect(await drain()).toMatchObject({ status: 'idle', delivered: [] });
    expect(await latest()).toEqual(last);
  });
});

describe('failures', () => {
  let one: Notice;
  beforeEach(async () => { await start(); one = await confirmSynthetic(w, 1, 'fixture-p'); });

  it('settles only with a receipt: a lost acknowledgement is repeated with a new token and recognized', async () => {
    const tokens: string[] = [];
    const transport: DrainOptions['transport'] = async (request) => {
      tokens.push(request.token);
      return tokens.length === 1 ? lost(request) : side.receiver.receive(request);
    };
    expect(await drain({ transport })).toEqual(idle(one));
    expect(new Set(tokens).size).toBe(2);
    expect(await w.query(DELIVERIES)).toEqual([{ sequence: 1, state: 'delivered', attempts: 2, receipt: receipt(one, 'duplicate') }]);
  });

  it('stops after bounded attempts, alerts and keeps the notice, whatever the receiver does wrong', async () => {
    const signals: AbortSignal[] = [];
    const cases: Array<[label: string, alert: string, answer: (notice: Notice, signal: AbortSignal) => Promise<unknown>]> = [
      ['is down', 'no-receipt', down],
      ['never answers', 'no-receipt', (_notice, signal) => { signals.push(signal); return new Promise(() => undefined); }],
      ['answers something else', 'invalid-receipt', async () => ({ ok: true })],
      ['answers for another release', 'invalid-receipt', async (notice) => receipt({ ...notice, releaseId: 'fixture-b' })],
      ['is ahead of this database', 'receiver-older', async (notice) => receipt(notice, 'older')],
    ];
    for (const [index, [label, alert, answer]] of cases.entries()) {
      const notice = index === 0 ? one : await confirmSynthetic(w, index + 1, 'fixture-p');
      side.waits.length = 0;
      const transport = vi.fn<DrainOptions['transport']>((_request, signal) => answer(notice, signal));
      expect(await drain({ transport, timeoutMs: 20 }), label).toEqual({ status: 'backlog', delivered: [], alerts: [alert] });
      expect(transport, label).toHaveBeenCalledTimes(BACKOFF_MS.length + 1);
      expect(side.waits, label).toEqual(BACKOFF_MS);
      expect((await w.query(DELIVERIES)).at(-1), label).toEqual({ sequence: notice.sequence, state: 'pending', attempts: 4, receipt: null });
      expect(await drain(), label).toEqual(idle(notice));
    }
    expect(signals.map(({ aborted }) => aborted)).toEqual([true, true, true, true]);
  });

  it('reports a conflict at once, so a newer release cannot hide it', async () => {
    const transport = vi.fn(side.options.transport).mockImplementationOnce(async () => receipt(one, 'conflict'));
    const confirmNext = vi.fn(async () => { await confirmSynthetic(w, 2, 'fixture-a'); });
    expect(await drain({ transport, sleep: confirmNext })).toEqual({ status: 'backlog', delivered: [], alerts: ['receiver-conflict'] });
    expect([transport.mock.calls.length, confirmNext.mock.calls.length]).toEqual([1, 0]);
    await confirmNext();
    expect(await drain()).toEqual(idle({ sequence: 2, releaseId: 'fixture-a' }));
  });

  it.each([
    ['names another release', "UPDATE activist_radar_notices.deliveries SET release_id = 'fixture-a'"],
    ['is gone', 'DELETE FROM activist_radar_notices.deliveries'],
  ])('holds after one send, and reports no delivery, when the row it was for %s', async (_label, change) => {
    const transport = vi.fn(side.options.transport).mockImplementationOnce(async (request) => {
      const answer = await side.receiver.receive(request);
      await w.query(change);
      return answer;
    });
    expect(await drain({ transport })).toEqual({ status: 'held', delivered: [], alerts: ['delivery-mismatch'] });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(await w.query("SELECT 1 FROM activist_radar_notices.deliveries WHERE state <> 'pending' OR receipt IS NOT NULL")).toEqual([]);
    // Repaired, or written again by the next drain, the notice is repeated and recognized.
    await w.query("UPDATE activist_radar_notices.deliveries SET release_id = 'fixture-p'");
    expect(await drain({ transport })).toEqual(idle(one));
    expect(await w.query(DELIVERIES)).toMatchObject([{ sequence: 1, state: 'delivered', receipt: receipt(one, 'duplicate') }]);
  });

  it('keeps what the receiver knew when its state cannot be read for a moment', async () => {
    const requests: Parameters<DrainOptions['transport']>[0][] = [];
    await drain({ transport: (request) => { requests.push(request); return side.receiver.receive(request); } });
    const file = join(w.dataDir, 'receiver.json');
    await rename(file, `${file}.away`);
    await symlink(file, file); // Cannot be read, but could be replaced.
    await expect(side.receiver.receive(requests[0]!)).rejects.toMatchObject({ code: 'ELOOP' });
    await rename(`${file}.away`, file);
    expect(await latest()).toEqual(one);
    await expect(side.receiver.receive(requests[0]!)).rejects.toMatchObject({ code: 'replayed' });
  });

  it('lets one of two racing dispatchers send', async () => {
    const transport = vi.fn(side.options.transport);
    const results = await Promise.all([drain({ transport }), drain({ transport })]);
    expect(results.map(({ status }) => status).sort()).toEqual(['busy', 'idle']);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(await drain()).toEqual(idle());
  });

  it('takes over an expired lease, and a send that was stuck since then rewinds nothing', async () => {
    const stuck = paused();
    const first = drain({ transport: stuck.transport });
    await stuck.sending;
    expect(await drain()).toMatchObject({ status: 'busy' });
    side.clock.now += LEASE_MS - 1;
    expect(await drain()).toMatchObject({ status: 'busy' });
    side.clock.now += 1;
    const two = await confirmSynthetic(w, 2, 'fixture-a');
    expect(await drain()).toEqual(idle(two));
    stuck.release();
    expect(await first).toEqual(idle());
    expect(await latest()).toEqual(two);
    expect((await w.query(DELIVERIES)).map(({ state }) => state)).toEqual(['superseded', 'delivered']);
  });

  it('keeps a genuine receipt that arrives after the lease was lost', async () => {
    const stuck = paused();
    const first = drain({ transport: stuck.transport });
    await stuck.sending;
    side.clock.now += LEASE_MS;
    const other = paused();
    const second = drain({ transport: other.transport });
    await other.sending;
    stuck.release();
    // Settled, but the lease now belongs to the other dispatcher.
    expect(await first).toEqual({ status: 'busy', delivered: [one], alerts: [] });
    other.release();
    expect(await second).toEqual(idle());
    expect(await w.query(DELIVERIES)).toEqual([{ sequence: 1, state: 'delivered', attempts: 2, receipt: receipt(one) }]);
  });
});

describe('history', () => {
  it('gives a tab every one of 52 releases, resumes at a page that failed to load or apply, and pages across withheld ones', async () => {
    let last!: Notice;
    for (let sequence = 1; sequence <= 52; sequence++) last = await confirmSynthetic(w, sequence, sequence % 2 ? 'fixture-p' : 'fixture-a');
    const seen: number[] = [];
    const collect = ({ transitions }: { transitions: Notice[] }) => { seen.push(...transitions.map(({ sequence }) => sequence)); };
    const tab = { state: startReader({ sequence: 0, releaseId: 'fixture-a' }, 'fixture-a') };
    const failToApply = async (state: typeof tab.state) => {
      for (const apply of [() => { throw new Error('not applied'); }, async () => { await page(0, 1); throw new Error('not applied'); }]) {
        await expect(catchUp(tab, page, apply)).rejects.toThrow('not applied');
        expect(tab.state).toEqual(state);
      }
    };
    await failToApply({ processed: 0, prompt: null });
    await expect(catchUp(tab, (after) => after === 0 ? page(after) : Promise.reject(new Error('offline')), collect)).rejects.toThrow('offline');
    expect([tab.state, seen.length]).toEqual([{ processed: 50, prompt: null }, 50]);
    // On the last page, which would prompt.
    await failToApply({ processed: 50, prompt: null });
    await catchUp(tab, page, collect);
    expect(tab.state).toEqual({ processed: 52, prompt: last });
    expect(seen).toEqual(Array.from({ length: 52 }, (_, index) => index + 1));

    await denyRelease(w.target, 'fixture-p', 'Withdrawn');
    const sizes: number[] = [];
    seen.length = 0;
    const late = { state: startReader({ sequence: 0, releaseId: 'fixture-a' }, 'fixture-a') };
    await catchUp(late, (after) => page(after, 10), (next) => { sizes.push(next.transitions.length); collect(next); });
    expect([late.state, sizes]).toEqual([{ processed: 52, prompt: last }, [10, 10, 6]]);
    expect(seen).toEqual(Array.from({ length: 26 }, (_, index) => 2 * index + 2));

    // A prompt that is already there survives a failure too.
    await confirmSynthetic(w, 53, 'fixture-a');
    await failToApply({ processed: 52, prompt: last });
  });

  it('refuses a database that is not embedded, and any unbounded page, before it queries', async () => {
    const withConnection = vi.fn();
    await expect(page(0, 50, { ...w.db, kind: 'pg', withConnection })).rejects.toThrow('embedded database');
    const local = { ...w.db, withConnection };
    for (const [after, limit] of [[-1, 50], [0.5, 50], [2 ** 31, 50], [NaN, 50], [0, 0], [0, 101], [0, 1.5]] as const) {
      await expect(page(after, limit, local), `${after}/${limit}`).rejects.toThrow();
    }
    expect(withConnection).not.toHaveBeenCalled();
  });
});

it('makes 39 attempts in total to record 20 releases that are drained one by one', async () => {
  await start();
  // Fires for every row that a drain tries to record, also when the row is there already.
  await w.db.withConnection((conn) => conn.exec(`CREATE TABLE activist_radar_notices.touched (sequence INTEGER);
    CREATE FUNCTION activist_radar_notices.touch() RETURNS TRIGGER LANGUAGE plpgsql AS
      $$ BEGIN INSERT INTO activist_radar_notices.touched VALUES (NEW.sequence); RETURN NEW; END $$;
    CREATE TRIGGER touch BEFORE INSERT ON activist_radar_notices.deliveries FOR EACH ROW EXECUTE FUNCTION activist_radar_notices.touch()`));
  const releases = 20;
  for (let sequence = 1; sequence <= releases; sequence++) {
    expect(await drain()).toEqual(idle());
    await confirmSynthetic(w, sequence, sequence % 2 ? 'fixture-p' : 'fixture-a');
    await drain();
  }
  // Once when it is sent, and once more as the last known row before the next one.
  expect(await w.query('SELECT count(*)::INTEGER AS touched FROM activist_radar_notices.touched')).toEqual([{ touched: 2 * releases - 1 }]);
});

/**
 * The database files as a killed process leaves them: copied while the database is still open, so the copy was never shut
 * down and recovers from its own log. The receiver is a separate service, and its file is copied with them.
 */
async function killAndRestart() {
  const root = await mkdtemp(join(tmpdir(), 'ar-notice-crash-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  await cp(w.dataDir, dataDir, { recursive: true, mode: constants.COPYFILE_FICLONE });
  const db = await openDatabase({ releasesDir: releasesDirFor(dataDir) });
  onTestFinished(() => db.close());
  return { db, dataDir };
}

describe('after the process dies', () => {
  it('during a send that arrived, waits out the dead lease, repeats the notice and settles it', async () => {
    await start();
    const one = await confirmSynthetic(w, 1, 'fixture-p');
    let restarted!: Awaited<ReturnType<typeof killAndRestart>>;
    await drain({ transport: async (request) => {
      await side.receiver.receive(request);
      restarted ??= await killAndRestart();
      throw new Error('Killed');
    }, sleep: async () => { throw new Error('Killed'); } }).catch(() => undefined);

    const { db, dataDir } = restarted;
    const query = (sql: string) => db.withConnection((conn) => conn.query(sql));
    // A new receiver process with the same key would read the same file. This one only has a new key, as after a rotation.
    const next = createSide(dataDir);
    next.clock.now = side.clock.now;
    expect((await next.receiver.state()).latest).toEqual(one);
    expect(await query(DELIVERIES)).toEqual([{ sequence: 1, state: 'pending', attempts: 1, receipt: null }]);
    expect(await drainNotices(db, next.options)).toMatchObject({ status: 'busy' });
    next.clock.now += LEASE_MS;
    expect(await drainNotices(db, next.options)).toEqual(idle(one));
    expect(await query(DELIVERIES)).toEqual([{ sequence: 1, state: 'delivered', attempts: 2, receipt: receipt(one, 'duplicate') }]);
  });

  it('after settling, repeats nothing and keeps its cutover', async () => {
    await start();
    await confirmSynthetic(w, 1, 'fixture-p');
    await drain();
    const { db } = await killAndRestart();
    const transport = vi.fn(down);
    expect(await drain({ transport }, db)).toEqual(idle());
    expect(transport).not.toHaveBeenCalled();
    await expect(cutOver(db, { restoreId: RESTORE_ID, watermark: 1 })).rejects.toThrow('already start after sequence 0');
  });
});
