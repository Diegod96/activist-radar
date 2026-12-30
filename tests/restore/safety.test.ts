import { readFile, rm, writeFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  abandonPublication, confirmPublication, denyRelease, proposePublication, reconcilePublication, rejectPublication, reservePublication, verifyJournal,
  withdrawRelease,
} from '../../src/db/publication.ts';
import { checkRefresh, writeRefreshStatus } from '../../src/db/refresh-operations.ts';
import { canonicalJson, sha256String } from '../../src/shared/hash.ts';
import type { JournalEntry } from '../../src/shared/publication.ts';
import { FIXTURE_PUBLIC_KEY, signFixture } from './fakes.ts';
import { commitFixture } from './fixture.ts';
import { candidateB, createWorld, expected, RESTORE_ID, WORLD_TIMEOUT_MS, type World } from './world.ts';

const LEGACY = 'fixture-a/fixture-p';
const decision = { requestedBy: 'fixture-operator', reason: 'Backup did not finish' };

let w: World;
beforeEach(async () => {
  // The existing builder tries to prune a release that is still served. The database refuses and the builder only warns.
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  w = await createWorld();
}, WORLD_TIMEOUT_MS);

describe('denial', () => {
  beforeEach(async () => { await w.admit(); });

  it('closes reads at once, even while a publication is pending, and is journaled by the next step', async () => {
    await w.commitB();
    expect(await denyRelease(w.target, 'fixture-a', 'Withdrawn')).toEqual({ durable: false, releaseId: 'fixture-a', revision: 1 });
    expect(await denyRelease(w.target, 'fixture-a', 'Again')).toMatchObject({ revision: 1 });
    expect(await w.guests()).toBeNull();
    const head = await w.journal.headGeneration();
    await reconcilePublication(w.target, w.writer);
    const chain = await verifyJournal(w.journal, FIXTURE_PUBLIC_KEY);
    expect(chain).toHaveLength(head + 1);
    expect(chain.at(-1)!.marker).toMatchObject({ kind: 'policy', policyRevision: 1 });
    expect(JSON.parse(chain.at(-1)!.controlExport).denials).toMatchObject([{ releaseId: 'fixture-a', reason: 'Withdrawn' }]);
  });

  it('drops only the previous slot when that release is denied', async () => {
    await denyRelease(w.target, 'fixture-p', 'Withdrawn');
    expect(await w.guests()).toEqual(['fixture-a', null, 0]);
  });

  it.each(['fixture-a', 'fixture-b'])('blocks the pending commit and confirmation after %s is denied', async (denied) => {
    const reserved = await w.reserve('publish', expected.b.ref);
    await denyRelease(w.target, denied, 'Withdrawn');
    await expect(commitFixture(w.dataDir, 'b', reserved)).rejects.toMatchObject({ code: 'blocked' });
  });

  it('refuses to confirm a denied candidate, which can still be rejected', async () => {
    const reserved = await w.commitB();
    await denyRelease(w.target, 'fixture-b', 'Withdrawn');
    await expect(confirmPublication(w.target, w.writer, reserved)).rejects.toMatchObject({ code: 'policy' });
    expect(await w.guests()).toEqual(['fixture-a', 'fixture-p', 0]);
    await rejectPublication(w.target, w.writer, { ...reserved, ...decision });
    expect((await w.pairs()).committed).toBe(LEGACY);
  });

  it.each(['applied at once', 'applied after a crash'])('wins over a confirmation that was already journaled, %s', async (when) => {
    const reserved = await w.commitB();
    const { append } = w.journal;
    const journal = { ...w.journal, append: async (...args: Parameters<typeof append>) => {
      await append(...args);
      await denyRelease(w.target, 'fixture-b', 'Withdrawn');
      if (when === 'applied after a crash') throw new Error('Simulated crash');
    } };
    await expect(confirmPublication(w.target, { ...w.writer, journal }, reserved)).rejects.toThrow();
    const superseded = await w.journal.headGeneration();
    await reconcilePublication(w.target, w.writer);

    // B is neither served nor released, and A stays readable.
    expect(await w.guests()).toEqual(['fixture-a', 'fixture-p', 0]);
    expect(await w.query('SELECT state, ready_at FROM activist_radar.publication_outbox')).toEqual([{ state: 'ineligible', ready_at: null }]);
    expect(await w.query("SELECT 1 FROM activist_radar.release_allows WHERE release_id = 'fixture-b'")).toEqual([]);
    expect(await w.frozen()).toBeNull();
    // The next marker journals what really happened.
    const last = (await verifyJournal(w.journal, FIXTURE_PUBLIC_KEY)).at(-1)!;
    expect(last.marker).toMatchObject({ kind: 'policy', generation: superseded + 1 });
    expect(JSON.parse(last.controlExport)).toMatchObject({ superseded: [superseded], served: { currentReleaseId: 'fixture-a' } });

    await expect(confirmPublication(w.target, w.writer, reserved)).rejects.toMatchObject({ code: 'policy' });
    await rejectPublication(w.target, w.writer, { ...reserved, ...decision });
    expect(await w.pairs()).toEqual({ committed: LEGACY, served: `${LEGACY}@0` });
  });
});

describe('rejection', () => {
  let reserved: Awaited<ReturnType<World['commitB']>>;
  beforeEach(async () => {
    await w.admit();
    reserved = await w.commitB();
  }, WORLD_TIMEOUT_MS);
  const reject = () => rejectPublication(w.target, w.writer, { ...reserved, ...decision });

  it('is retried when it stops before the journal append', async () => {
    w.journal.failNextAppend('before');
    await expect(reject()).rejects.toThrow('Simulated journal outage');
    expect(await w.pending()).toMatchObject({ state: 'committed' });
    expect(await w.guests()).toEqual(['fixture-a', 'fixture-p', 0]);
    await reject();
    expect((await w.pairs()).committed).toBe(LEGACY);
  });

  it('is finished by the next step when it stops between the append and the database', async () => {
    w.journal.failNextAppend('after');
    await expect(reject()).rejects.toThrow('Simulated lost acknowledgement');
    const head = await w.journal.headGeneration();
    // Whoever comes next completes the rejection, even if they wanted to confirm.
    await expect(confirmPublication(w.target, w.writer, reserved)).rejects.toMatchObject({ code: 'blocked' });
    expect(await w.pairs()).toEqual({ committed: LEGACY, served: `${LEGACY}@0` });
    expect(await reject()).toMatchObject({ kind: 'reject', generation: head });
    expect(await w.journal.headGeneration()).toBe(head);
  });

  it('returns the original receipt when it stops after the database applied it', async () => {
    const receipt = await reject();
    expect(await reject()).toEqual(receipt);
    expect(await w.query('SELECT state FROM activist_radar.publication_outbox')).toEqual([{ state: 'rejected' }]);
  });

  it('keeps serving the prior release when its stored objects are wrong, and names the one to put back', async () => {
    const { path, sha256 } = expected.a.manifest.inputs[0]!;
    const bytes = await readFile(w.objects.path(sha256));
    await writeFile(w.objects.path(sha256), 'damaged');
    await expect(reject()).rejects.toMatchObject({ code: 'invalid', message: expect.stringMatching(new RegExp(`^Release fixture-a .*${path}`)) });
    expect([await w.guests(), await w.frozen(), await w.query('SELECT 1 FROM activist_radar.release_denials')]).toEqual([['fixture-a', 'fixture-p', 0], null, []]);
    await writeFile(w.objects.path(sha256), bytes);
    await reject();
  });

  it('keeps serving the prior release when object storage is only unavailable', async () => {
    const { sha256 } = expected.a.manifest.inputs[0]!;
    const bytes = await readFile(w.objects.path(sha256));
    await rm(w.objects.path(sha256));
    await expect(reject()).rejects.toThrow(/ENOENT/);
    expect(await w.guests()).toEqual(['fixture-a', 'fixture-p', 0]);
    expect(await w.frozen()).toBeNull();
    await writeFile(w.objects.path(sha256), bytes);
    await reject();
  });
});

describe('the refresh monitor', () => {
  const check = (restoreId?: string) => checkRefresh({ dataDir: w.dataDir, restoreId });
  beforeEach(async () => {
    await writeRefreshStatus({ dataDir: w.dataDir }, { status: 'success', stage: 'complete', completedAt: new Date().toISOString(), releaseId: 'fixture-a', error: null });
  });

  it('is healthy only while guests can read a release under the restore ID of the site', async () => {
    expect(await check()).toMatchObject({ status: 'healthy' });
    await w.admit();
    expect(await check(RESTORE_ID)).toMatchObject({ status: 'healthy', releaseId: 'fixture-a' });
    // A site without the ID, or with the one of another copy, shows nothing.
    for (const restoreId of [undefined, '2'.repeat(32)]) expect(await check(restoreId)).toMatchObject({ status: 'missing', stage: 'guests' });
    await denyRelease(w.target, 'fixture-p', 'Withdrawn');
    expect(await check(RESTORE_ID)).toMatchObject({ status: 'healthy' });
    await denyRelease(w.target, 'fixture-a', 'Withdrawn');
    expect(await w.guests()).toBeNull();
    expect(await check(RESTORE_ID)).toMatchObject({ status: 'missing', stage: 'guests', releaseId: 'fixture-a' });
  });

  it('is not healthy after a withdrawal before any baseline', async () => {
    await denyRelease(w.target, 'fixture-p', 'Withdrawn');
    expect(await check()).toMatchObject({ status: 'healthy' });
    await denyRelease(w.target, 'fixture-a', 'Withdrawn');
    expect(await w.legacyGuests()).toBeNull();
    expect(await check()).toMatchObject({ status: 'missing', stage: 'guests', releaseId: 'fixture-a' });
  });

  it('is not healthy when it may not ask what guests can read', async () => {
    await w.admit();
    await w.query('ALTER FUNCTION activist_radar.guest_releases(TEXT) RENAME TO renamed');
    expect(await check(RESTORE_ID)).toMatchObject({ status: 'invalid', stage: 'guests' });
  });
});

describe('a damaged release that guests could read', () => {
  const damage: Record<string, () => Promise<unknown>> = {
    'its checkpoint': () => w.db.withConnection((conn) => conn.exec(`SET session_replication_role = replica;
      UPDATE activist_radar.release_checkpoints SET checkpoint_json = '{}' WHERE release_id = 'fixture-a'; SET session_replication_role = origin`)),
    'a filing row': () => w.db.withConnection((conn) => conn.exec(`SET session_replication_role = replica;
      DELETE FROM activist_radar.form4_trades WHERE release_id = 'fixture-a'; SET session_replication_role = origin`)),
  };
  /** Finds the damage of A, which denies it and freezes. Then the operator lifts the freeze and clears the stopped publication. */
  async function unfreeze() {
    await expect(w.reserve('publish', expected.b.ref)).rejects.toMatchObject({ code: 'unsafe', releaseId: 'fixture-a' });
    expect([await w.guests(), await w.frozen()]).toEqual([null, expect.stringContaining('fixture-a')]);
    await w.query('UPDATE activist_radar.publication_control SET frozen_reason = NULL');
    const pending = await reconcilePublication(w.target, w.writer);
    if (pending) await abandonPublication(w.target, w.writer, { intentSha256: pending.intentSha256, ...decision });
  }

  it.each(Object.keys(damage))('does not stop its successor once it is denied: %s', async (part) => {
    await w.admit();
    await damage[part]!();
    await unfreeze();
    await confirmPublication(w.target, w.writer, await w.commitB());
    // The damaged one stays hidden, and cannot come back.
    expect([await w.guests(), await w.frozen()]).toEqual([['fixture-b', null, 1], null]);
    await expect(proposePublication(w.target, await w.intent('rollback', expected.a.ref))).rejects.toMatchObject({ code: 'policy' });
  });

  it.each(Object.keys(damage))('does not stop the rejection of its successor either: %s', async (part) => {
    await w.admit();
    await damage[part]!();
    await unfreeze();
    await rejectPublication(w.target, w.writer, { ...await w.commitB(), ...decision });
    expect([(await w.pairs()).committed, await w.guests(), await w.frozen()]).toEqual([LEGACY, null, null]);
  });
});

describe('a job that stops while it reserves', () => {
  beforeEach(async () => { await w.admit(); });

  /** Reserves with a journal write that lands only when `land` is called, long after its job lost the locks. */
  async function stalledReservation() {
    const { intentSha256 } = await proposePublication(w.target, await w.intent('publish', expected.b.ref));
    let land!: () => Promise<void>;
    const journal = { ...w.journal, append: async (...args: Parameters<typeof w.journal.append>) => {
      land = () => w.journal.append(...args);
      throw new Error('Simulated stall');
    } };
    await expect(reservePublication(w.target, { ...w.writer, journal }, { intentSha256, candidate: candidateB })).rejects.toThrow('Simulated stall');
    return { intentSha256, land: () => land() };
  }
  const abandon = (intentSha256: string) => abandonPublication(w.target, w.writer, { intentSha256, ...decision });

  it('cannot reserve any more once its proposal was cancelled, and guests keep reading', async () => {
    const { intentSha256, land } = await stalledReservation();
    const receipt = await abandon(intentSha256);
    await land().catch(() => undefined);
    expect(await reconcilePublication(w.target, w.writer)).toBeNull();
    expect([await w.guests(), await w.frozen()]).toEqual([['fixture-a', 'fixture-p', 0], null]);
    // The cancellation took the journal generation that the late write wanted.
    expect(receipt).toMatchObject({ kind: 'abandon', sequence: null, intentSha256 });
    expect(await abandon(intentSha256)).toEqual(receipt);
    expect(await w.reserve('publish', expected.b.ref)).toMatchObject({ sequence: 1 });
  });

  it('keeps its reservation when that landed first, which the cancellation then finishes and burns', async () => {
    const { intentSha256, land } = await stalledReservation();
    const append: typeof w.journal.append = async (...args) => { await land(); return w.journal.append(...args); };
    const race = abandonPublication(w.target, { ...w.writer, journal: { ...w.journal, append } }, { intentSha256, ...decision });
    await expect(race).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await abandon(intentSha256)).toMatchObject({ kind: 'abandon', sequence: 1, intentSha256 });
    expect([await w.pending(), await w.guests(), await w.frozen()]).toEqual([null, ['fixture-a', 'fixture-p', 0], null]);
    expect(await w.reserve('publish', expected.b.ref)).toMatchObject({ sequence: 2 });
  });
});

describe('journal', () => {
  beforeEach(async () => { await w.admit(); });

  it('changes nothing when the append fails, then confirms on retry', async () => {
    const reserved = await w.commitB();
    w.journal.failNextAppend('before');
    await expect(confirmPublication(w.target, w.writer, reserved)).rejects.toThrow('Simulated journal outage');
    expect(await w.guests()).toEqual(['fixture-a', 'fixture-p', 0]);
    await confirmPublication(w.target, w.writer, reserved);
    expect(await w.guests()).toEqual(['fixture-b', 'fixture-a', 1]);
  });

  it('finishes a step that was journaled but never applied', async () => {
    const reserved = await w.commitB();
    w.journal.failNextAppend('after');
    await expect(confirmPublication(w.target, w.writer, reserved)).rejects.toThrow('Simulated lost acknowledgement');
    expect(await w.guests()).toEqual(['fixture-a', 'fixture-p', 0]);
    const head = await w.journal.headGeneration();
    expect(await confirmPublication(w.target, w.writer, reserved)).toMatchObject({ kind: 'confirm', generation: head });
    expect(await w.journal.headGeneration()).toBe(head);
    expect(await w.guests()).toEqual(['fixture-b', 'fixture-a', 1]);
  });

  it('never overwrites a generation', async () => {
    const entry = (await w.journal.read(1))!;
    await expect(w.journal.append(1, entry)).rejects.toMatchObject({ code: 'EEXIST' });
  });

  const edit = async (generation: number, change: (entry: JournalEntry) => JournalEntry) =>
    writeFile(w.journal.path(generation), JSON.stringify(change((await w.journal.read(generation))!)));

  /** Correctly signed over an export with a matching digest, so only its content is wrong. */
  const signExport = (controlExport: string) => edit(3, (entry) => {
    const markerText = entry.markerText.replace(/"controlExportSha256":"[0-9a-f]{64}"/, `"controlExportSha256":"${sha256String(controlExport)}"`);
    return { markerText, controlExport, signature: signFixture(markerText) };
  });

  it.each<[string, () => Promise<unknown>]>([
    ['a missing generation', () => rm(w.journal.path(1))],
    ['a truncated head', () => rm(w.journal.path(3))],
    ['a bad signature', () => edit(1, (entry) => ({ ...entry, signature: signFixture('other') }))],
    ['a changed export', () => edit(2, (entry) => ({ ...entry, controlExport: entry.controlExport.replace('"mode":"served"', '"mode":"legacy"') }))],
    ['a re-signed fork', () => edit(2, (entry) => {
      const markerText = entry.markerText.replace(/"previousSha256":"[0-9a-f]{64}"/, `"previousSha256":"${'0'.repeat(64)}"`);
      return { ...entry, markerText, signature: signFixture(markerText) };
    })],
    ['an entry cut short', async () => {
      const path = w.journal.path(3);
      await writeFile(path, (await readFile(path, 'utf8')).slice(0, -20));
    }],
    ['an entry without its signature', () => edit(3, ({ signature: _, ...entry }) => entry as JournalEntry)],
    ['an entry without its marker', () => edit(3, ({ markerText: _, ...entry }) => entry as JournalEntry)],
    ['a signed marker that is not JSON', () => edit(3, (entry) => ({ ...entry, markerText: '{', signature: signFixture('{') }))],
    ['a signed export that is not JSON', () => signExport('{bad')],
    ['a signed export without its denials', () => signExport('{"superseded":[]}')],
  ])('freezes writes on %s, while guests keep reading', async (_label, tamper) => {
    const reserved = await w.reserve('publish', expected.b.ref);
    await tamper();
    await expect(reconcilePublication(w.target, w.writer)).rejects.toMatchObject({ code: 'conflict' });
    expect(await w.frozen()).not.toBeNull();
    await expect(commitFixture(w.dataDir, 'b', reserved)).rejects.toMatchObject({ code: 'blocked' });
    expect(await w.guests()).toEqual(['fixture-a', 'fixture-p', 0]);
  });

  it('reads each entry once in a step, the one it wrote included, and opens only the last control export', async () => {
    const read = vi.spyOn(w.journal, 'read');
    const parse = vi.spyOn(JSON, 'parse');
    expect(await withdrawRelease(w.target, w.writer, 'fixture-x', 'Withdrawn')).toMatchObject({ durable: true, generation: 3 });
    const exports = await Promise.all([1, 2, 3].map(async (generation) => (await w.journal.read(generation))!.controlExport));
    expect(read.mock.calls.slice(0, -3).map(([generation]) => generation)).toEqual([1, 2, 3]);
    // Generation 2 for the denials to bring back, then 3 for the one that was just journaled.
    expect(parse.mock.calls.map(([text]) => exports.indexOf(text) + 1).filter((generation) => generation > 0)).toEqual([2, 3]);
  });

  it('opens an export once and computes the one of the database once, also when the step finds everything done', async () => {
    const query = vi.spyOn(PGlite.prototype, 'query');
    const computed = () => query.mock.calls.filter(([sql]) => sql.includes('publication_export()')).length;
    await withdrawRelease(w.target, w.writer, 'fixture-x', 'Withdrawn');
    expect(computed()).toBe(1);
    const { controlExport } = (await w.journal.read(3))!;
    const parse = vi.spyOn(JSON, 'parse');
    expect(await withdrawRelease(w.target, w.writer, 'fixture-x', 'Withdrawn')).toMatchObject({ durable: true, generation: 3 });
    expect(parse.mock.calls.filter(([text]) => text === controlExport)).toHaveLength(1);
    expect(computed()).toBe(2);
  });

  it('keeps only the exports that are asked for and the last one, and refuses to go on without one that it dropped', async () => {
    await withdrawRelease(w.target, w.writer, 'fixture-x', 'Withdrawn');
    await withdrawRelease(w.target, w.writer, 'fixture-y', 'Withdrawn');
    const chain = await verifyJournal(w.journal, FIXTURE_PUBLIC_KEY, [], (generation) => generation === 2);
    const kept = chain.map((entry) => { try { return entry.controlExport.length > 0; } catch { return false; } });
    expect(kept).toEqual([false, true, false, true]);
    expect(() => chain[0]!.control).toThrow('generation 1 was not kept');
    // It was still checked.
    await edit(1, (entry) => ({ ...entry, controlExport: `${entry.controlExport} ` }));
    await expect(verifyJournal(w.journal, FIXTURE_PUBLIC_KEY, [], () => false)).rejects.toThrow('Journal generation 1 does not match its control export');
  });

  it.each<[string, () => Promise<unknown>]>([
    ['is not there', () => rm(w.journal.path(3))],
    ['has a bad signature', () => edit(3, (entry) => ({ ...entry, signature: signFixture('other') }))],
    ['has a changed export', () => edit(3, (entry) => ({ ...entry, controlExport: entry.controlExport.replace('Withdrawn', 'Other') }))],
    ['is another signed entry', () => edit(3, (entry) => {
      const markerText = entry.markerText.replace(/"at":"[^"]+"/, '"at":"2026-01-01T00:00:00.000Z"');
      return { ...entry, markerText, signature: signFixture(markerText) };
    })],
    ['already has a successor', async () => w.journal.append(4, (await w.journal.read(3))!)],
  ])('reports no durable withdrawal when the entry it wrote %s', async (_label, tamper) => {
    const { append } = w.journal;
    const journal = { ...w.journal, append: async (...entry: Parameters<typeof append>) => { await append(...entry); await tamper(); } };
    await expect(withdrawRelease(w.target, { ...w.writer, journal }, 'fixture-x', 'Withdrawn')).rejects.toMatchObject({ code: 'conflict' });
    expect(await w.receipts.read()).toMatchObject({ generation: 2 });
    expect(await w.frozen()).not.toBeNull();
  });

  it('reads many entries at a time, but no more than its limit, and still reports the first bad one', async () => {
    let previousSha256: string | null = null;
    const entries = Array.from({ length: 40 }, (_, index): JournalEntry => {
      const controlExport = '{"denials":[],"superseded":[]}';
      const markerText = canonicalJson({
        version: 1, environment: w.journal.environment, generation: index + 1, previousSha256, kind: 'policy', at: '2026-12-22T00:00:00.000Z',
        sequence: null, intentSha256: null, baseline: null, policyRevision: 0, requestedBy: null, reason: null, controlExportSha256: sha256String(controlExport),
      });
      previousSha256 = sha256String(markerText);
      return { markerText, controlExport, signature: signFixture(markerText) };
    });
    let reading = 0;
    let most = 0;
    const journal = {
      ...w.journal,
      headGeneration: async () => entries.length,
      read: async (generation: number) => {
        most = Math.max(most, ++reading);
        // The later ones answer first.
        await new Promise((resolve) => setTimeout(resolve, 40 - generation));
        reading -= 1;
        if (generation > 20) throw new Error('Simulated journal outage');
        return entries[generation - 1]!;
      },
    };
    entries[17]!.signature = signFixture('other');
    await expect(verifyJournal(journal, FIXTURE_PUBLIC_KEY)).rejects.toThrow('Journal generation 18 has an invalid signature');
    expect(most).toBe(16);
  });

  it('changes nothing when the journal cannot be read, then carries on', async () => {
    const reserved = await w.reserve('publish', expected.b.ref);
    const journal = { ...w.journal, read: async () => { throw Object.assign(new Error('Simulated read failure'), { code: 'EIO' }); } };
    await expect(reconcilePublication(w.target, { ...w.writer, journal })).rejects.toMatchObject({ code: 'EIO' });
    expect(await w.frozen()).toBeNull();
    await commitFixture(w.dataDir, 'b', reserved);
    await confirmPublication(w.target, w.writer, reserved);
  });

  it('closes reads when the database differs from its journaled state', async () => {
    await w.reserve('publish', expected.b.ref);
    await w.query("UPDATE activist_radar.publication_reservations SET state = 'abandoned'");
    await expect(reconcilePublication(w.target, w.writer)).rejects.toMatchObject({ code: 'conflict' });
    expect(await w.frozen()).not.toBeNull();
    expect(await w.guests()).toBeNull();
  });

  it.each([
    ['slot', 'DELETE FROM activist_radar.publication_slot'],
    ['ledger row', 'DELETE FROM activist_radar.publication_outbox'],
    ['committed state', "UPDATE activist_radar.publication_slot SET state = 'reserved'"],
    ['committed pair', `ALTER TABLE activist_radar.committed_pointer DISABLE TRIGGER guard_committed_pointer;
      UPDATE activist_radar.committed_pointer SET current_release_id = 'fixture-a', previous_release_id = 'fixture-p';
      ALTER TABLE activist_radar.committed_pointer ENABLE TRIGGER guard_committed_pointer`],
  ])('freezes when a committed publication lost its %s, and keeps serving A', async (_label, damage) => {
    await w.commitB();
    await w.db.withConnection((conn) => conn.exec(damage));
    await expect(reconcilePublication(w.target, w.writer)).rejects.toMatchObject({ code: 'conflict' });
    expect(await w.frozen()).toMatch(/do not agree/);
    await expect(w.reserve('publish', expected.b.ref)).rejects.toThrow();
    expect(await w.guests()).toEqual(['fixture-a', 'fixture-p', 0]);
  });

  it('refuses to change a retained manifest or checkpoint', async () => {
    await w.commitB();
    for (const id of ['fixture-p', 'fixture-a', 'fixture-b']) {
      for (const statement of [
        "UPDATE activist_radar.releases SET manifest_json = '{}' WHERE release_id = $1",
        "UPDATE activist_radar.release_checkpoints SET checkpoint_json = '{}' WHERE release_id = $1",
        'DELETE FROM activist_radar.release_checkpoints WHERE release_id = $1',
      ]) await expect(w.query(statement, [id]), `${id} ${statement}`).rejects.toMatchObject({ code: 'AR001' });
    }
  });

  const damage = (releaseId: string) => w.db.withConnection((conn) =>
    conn.exec(`ALTER TABLE activist_radar.release_checkpoints DISABLE TRIGGER guard_retained_checkpoint;
      UPDATE activist_radar.release_checkpoints SET checkpoint_json = '{}' WHERE release_id = '${releaseId}'`));

  it.each([
    ['current', 'fixture-a', 'publish', expected.b.ref, null],
    ['previous', 'fixture-p', 'rollback', expected.p.ref, ['fixture-a', null, 0]],
  ] as const)('denies and freezes when a proposal finds the %s release damaged', async (_label, releaseId, operation, ref, guests) => {
    await damage(releaseId);
    await expect(proposePublication(w.target, await w.intent(operation, ref))).rejects.toMatchObject({ code: 'unsafe', releaseId });
    expect(await w.query('SELECT release_id FROM activist_radar.release_denials')).toEqual([{ release_id: releaseId }]);
    expect(await w.frozen()).toMatch(releaseId);
    expect(await w.pending()).toBeNull();
    expect(await w.guests()).toEqual(guests);
  });

  it('denies and freezes when the served release changed under its reservation anyway', async () => {
    const reserved = await w.commitB();
    await damage('fixture-a');
    await expect(confirmPublication(w.target, w.writer, reserved)).rejects.toMatchObject({ code: 'unsafe', releaseId: 'fixture-a' });
    expect(await w.guests()).toBeNull();
    expect(await w.frozen()).toMatch(/fixture-a/);
  });
});
