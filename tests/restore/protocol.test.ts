import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildRelease } from '../../src/db/builder.ts';
import { rollbackSnapshot } from '../../src/db/refresh-operations.ts';
import {
  abandonPublication, admitBaseline, assertJournalTarget, confirmPublication, denyRelease, proposePublication,
  readProtectedReleaseIds, reconcilePublication, rejectPublication, releaseRef, reservePublication, restoreProtectedReads, withdrawRelease,
} from '../../src/db/publication.ts';
import type { JournalEntry, PublicationIntent, ReleaseRef } from '../../src/shared/publication.ts';
import { createFreshReleaseVerifier } from '../../src/storage/release-verifier.ts';
import { createFakeJournal } from './fakes.ts';
import { commitFixture, fixture, fixtureBuild, writeFixtureFiles, type FixtureName, type Reservation } from './fixture.ts';
import { candidateB, createWorld, expected, RESTORE_ID, WORLD_TIMEOUT_MS, type World } from './world.ts';

const LEGACY = 'fixture-a/fixture-p';
const B_COMMITTED = 'fixture-b/fixture-a';
const decision = { requestedBy: 'fixture-operator', reason: 'Backup did not finish' };

let w: World;
beforeEach(async () => {
  // The existing builder tries to prune a release that is still served. The database refuses and the builder only warns.
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  w = await createWorld();
}, WORLD_TIMEOUT_MS);

const ledger = () => w.query('SELECT sequence, operation, prior_release_id, new_release_id, state FROM activist_radar.publication_outbox ORDER BY sequence');

/** How the reader and the builder of the version before protected publication (`dc275f1`) use the database. */
const previousVersion = {
  read: async (releaseId: string | null = null) => (await w.query<{ release_id: string | null }>(`
    WITH pointer AS (
      SELECT p.current_release_id, prev.release_id AS previous_release_id
      FROM activist_radar.release_pointer p
      LEFT JOIN activist_radar.releases prev
        ON prev.release_id = p.previous_release_id AND prev.release_id <> p.current_release_id
      WHERE p.id = TRUE
    ), selected AS (
      SELECT r.release_id FROM pointer p
      JOIN activist_radar.releases r ON r.release_id = coalesce($1::TEXT, p.current_release_id)
      WHERE r.release_id IN (p.current_release_id, p.previous_release_id)
    ) SELECT s.release_id FROM pointer p LEFT JOIN selected s ON TRUE`, [releaseId])).map((row) => row.release_id),
  publish: (releaseId: string) => w.db.withWriteTransaction(async (conn) => {
    const [pointer] = await conn.query<{ current_release_id: string }>(
      'SELECT current_release_id FROM activist_radar.release_pointer WHERE id = TRUE FOR UPDATE');
    await conn.query(`INSERT INTO activist_radar.release_pointer (id, current_release_id, previous_release_id, updated_at)
      VALUES (TRUE, $1, $2, now())
      ON CONFLICT (id) DO UPDATE SET current_release_id = EXCLUDED.current_release_id,
        previous_release_id = EXCLUDED.previous_release_id, updated_at = now()`, [releaseId, pointer?.current_release_id ?? null]);
  }),
};

describe('the previous app version', () => {
  it('reads and publishes until the baseline is admitted, and can do neither from then on', async () => {
    await previousVersion.publish('fixture-p');
    expect([await previousVersion.read(), await previousVersion.read('fixture-a')]).toEqual([['fixture-p'], ['fixture-a']]);
    await previousVersion.publish('fixture-a');
    expect(await previousVersion.read()).toEqual(['fixture-a']);

    await w.admit();
    const nothing = async () => {
      for (const releaseId of [null, 'fixture-a', 'fixture-b', 'fixture-p']) expect(await previousVersion.read(releaseId), `${releaseId}`).toEqual([]);
      await expect(previousVersion.publish('fixture-p')).rejects.toMatchObject({ code: 'AR001' });
    };
    await nothing();
    const reserved = await w.commitB();
    await nothing();
    await confirmPublication(w.target, w.writer, reserved);
    await withdrawRelease(w.target, w.writer, 'fixture-b', 'Withdrawn');
    await nothing();
    expect(await w.pairs()).toEqual({ committed: B_COMMITTED, served: `${B_COMMITTED}@1` });
  });
});

describe('baseline', () => {
  it('leaves the existing builder, rollback and reads alone until a baseline is admitted', async () => {
    expect(await w.legacyGuests()).toEqual(['fixture-a', 'fixture-p', null]);
    await commitFixture(w.dataDir, 'b');
    expect(await w.legacyGuests()).toEqual(['fixture-b', 'fixture-a', null]);
    await expect(rollbackSnapshot({ dataDir: w.dataDir, expectedCurrent: 'fixture-b', targetReleaseId: 'fixture-a' }))
      .resolves.toMatchObject({ status: 'rolled_back' });
    expect(await w.legacyGuests()).toEqual(['fixture-a', null, null]);
    // The protected path never shows unverified releases.
    expect(await w.guests()).toBeNull();
  });

  it('opens protected reads only through the restore gate, and closes the legacy path for good', async () => {
    await expect(restoreProtectedReads(w.target, w.writer)).rejects.toMatchObject({ code: 'blocked' });
    expect([await w.journal.headGeneration(), await w.frozen()]).toEqual([0, null]);
    expect(await w.legacyGuests()).toEqual(['fixture-a', 'fixture-p', null]);
    const pair = { current: 'fixture-a', previous: 'fixture-p' };
    const receipt = await admitBaseline(w.target, w.writer, pair);
    expect([await w.guests(), await w.legacyGuests()]).toEqual([null, null]);
    // Not even in SQL, without the journaled handoff.
    await expect(w.query('SELECT activist_radar.publication_open_reads($1)', [RESTORE_ID])).rejects.toMatchObject({ code: 'AR001' });
    await expect(proposePublication(w.target, await w.intent('publish', expected.b.ref))).rejects.toMatchObject({ code: 'blocked' });
    // Until the gate opens, only a repeated admission still works, and nothing else reaches the journal.
    await expect(withdrawRelease(w.target, w.writer, 'fixture-x', 'Withdrawn')).rejects.toMatchObject({ code: 'blocked' });
    expect(await admitBaseline(w.target, w.writer, pair)).toEqual(receipt);
    expect(await w.journal.headGeneration()).toBe(1);
    await restoreProtectedReads(w.target, w.writer);
    expect(await w.guests()).toEqual(['fixture-a', 'fixture-p', 0]);
    expect([await w.guests('2'.repeat(32)), await w.guests(''), await w.legacyGuests()]).toEqual([null, null, null]);
  });

  it('serves the committed pair at sequence 0 once both releases verify', async () => {
    const receipt = await w.admit();
    expect(receipt).toMatchObject({ generation: 1, kind: 'baseline', sequence: null, served: { currentReleaseId: 'fixture-a', previousReleaseId: 'fixture-p', sequence: 0 } });
    expect(await w.pairs()).toEqual({ committed: LEGACY, served: `${LEGACY}@0` });
    expect(await w.guests()).toEqual(['fixture-a', 'fixture-p', 0]);
    // A repeat returns the original receipt. A different baseline is refused without freezing anything.
    expect(await w.admit()).toEqual(receipt);
    await expect(admitBaseline(w.target, w.writer, { current: 'fixture-a', previous: null })).rejects.toMatchObject({ code: 'blocked' });
    expect(await w.frozen()).toBeNull();
  });

  it('finishes an interrupted admission, but journals a denial made meanwhile only after the gate opens', async () => {
    w.journal.failNextAppend('after');
    await expect(admitBaseline(w.target, w.writer, { current: 'fixture-a', previous: 'fixture-p' })).rejects.toThrow('Simulated lost acknowledgement');
    await denyRelease(w.target, 'fixture-p', 'Withdrawn');
    await expect(reconcilePublication(w.target, w.writer)).rejects.toMatchObject({ code: 'blocked' });
    expect(await w.journal.headGeneration()).toBe(1);
    await restoreProtectedReads(w.target, w.writer);
    expect(await w.journal.headGeneration()).toBe(3);
    expect(await w.guests()).toEqual(['fixture-a', null, 0]);
  });

  it('leaves the site as it was when an admission fails, even over damage', async () => {
    const verifyRelease: typeof w.objects.verifyRelease = async (release) => {
      const verified = await w.objects.verifyRelease(release);
      await w.query("UPDATE activist_radar.release_checkpoints SET checkpoint_json = '{}' WHERE release_id = 'fixture-a'");
      return verified;
    };
    await expect(admitBaseline(w.target, { ...w.writer, verifyRelease }, { current: 'fixture-a', previous: null })).rejects.toMatchObject({ code: 'unsafe' });
    expect([await w.legacyGuests(), await w.frozen(), await w.journal.headGeneration()]).toEqual([['fixture-a', 'fixture-p', null], null, 0]);
    expect(await w.query('SELECT 1 FROM activist_radar.release_denials')).toEqual([]);
    await commitFixture(w.dataDir, 'b');
    expect(await w.legacyGuests()).toEqual(['fixture-b', 'fixture-a', null]);
  });

  it('refuses releases that are not the committed pair, without journaling or freezing', async () => {
    await expect(admitBaseline(w.target, w.writer, { current: 'fixture-p', previous: null })).rejects.toMatchObject({ code: 'invalid' });
    await expect(admitBaseline(w.target, w.writer, { current: 'fixture-a', previous: 'fixture-a' })).rejects.toMatchObject({ code: 'invalid' });
    expect([await w.journal.headGeneration(), await w.frozen()]).toEqual([0, null]);
    await w.admit();
  });

  it('refuses a release whose objects are missing or changed, or that is denied', async () => {
    const { sha256 } = expected.a.manifest.inputs[0]!;
    const bytes = await readFile(w.objects.path(sha256), 'utf8');
    await writeFile(w.objects.path(sha256), `${bytes} `);
    await expect(w.admit()).rejects.toMatchObject({ code: 'invalid' });
    await rm(w.objects.path(sha256));
    await expect(w.admit()).rejects.toThrow(/ENOENT/);
    await writeFile(w.objects.path(sha256), bytes);
    // Without a baseline there is no journal to make a withdrawal durable, but the denial holds.
    await expect(withdrawRelease(w.target, w.writer, 'fixture-p', 'Withdrawn')).rejects.toMatchObject({ code: 'blocked' });
    await expect(w.admit()).rejects.toMatchObject({ code: 'policy' });
    expect(await w.journal.headGeneration()).toBe(0);
    // The current release alone is still a valid baseline.
    await admitBaseline(w.target, w.writer, { current: 'fixture-a', previous: null });
    await restoreProtectedReads(w.target, w.writer);
    expect(await w.guests()).toEqual(['fixture-a', null, 0]);
  });
});

describe('a release that another version of the app wrote', () => {
  const ref = { ...expected.a.ref };
  beforeEach(async () => {
    // Before a baseline nothing guards the row. The parsed manifest drops a field that this version does not know.
    await w.query(`UPDATE activist_radar.releases SET manifest_json = manifest_json || '{"addedLater":1}' WHERE release_id = 'fixture-a'`);
    const [row] = await w.query<{ sha: string }>("SELECT activist_radar.release_ref('fixture-a') ->> 'manifestSha256' AS sha");
    ref.manifestSha256 = row!.sha;
  });

  it('is admitted, displaced and restored by rollback under the digest that the database has', async () => {
    expect(ref.manifestSha256).not.toBe(expected.a.ref.manifestSha256);
    await w.admit();
    expect(await w.guests()).toEqual(['fixture-a', 'fixture-p', 0]);
    await confirmPublication(w.target, w.writer, await w.commitB());
    const reservation = await w.reserve('rollback', ref);
    expect(await rollbackSnapshot({
      dataDir: w.dataDir, expectedCurrent: 'fixture-b', targetReleaseId: 'fixture-a', reservation, verifyTarget: w.objects.verifyRelease,
    })).toMatchObject({ status: 'rolled_back' });
    await confirmPublication(w.target, w.writer, reservation);
    expect([await w.guests(), await w.frozen()]).toEqual([['fixture-a', null, 2], null]);
  });

  it('stays readable when this version refuses its checkpoint, which stops the step and proves no damage', async () => {
    await w.query(`UPDATE activist_radar.release_checkpoints SET checkpoint_json = checkpoint_json || '{"throughDate":"2099-01-01"}' WHERE release_id = 'fixture-a'`);
    await w.admit();
    const writer = { ...w.writer, verifyRelease: createFreshReleaseVerifier(w.objects.store) };
    const { intentSha256 } = await proposePublication(w.target, await w.intent('publish', expected.b.ref));
    await expect(reservePublication(w.target, writer, { intentSha256, candidate: candidateB })).rejects.toMatchObject({ code: 'invalid' });
    expect([await w.guests(), await w.frozen()]).toEqual([['fixture-a', 'fixture-p', 0], null]);
    // The same for a rollback to it.
    await confirmPublication(w.target, w.writer, await (async () => {
      const { sequence } = await reservePublication(w.target, w.writer, { intentSha256, candidate: candidateB });
      await commitFixture(w.dataDir, 'b', { intentSha256, sequence: sequence! });
      return { intentSha256, sequence: sequence! };
    })());
    const [row] = await w.query<{ ref: ReleaseRef }>("SELECT activist_radar.release_ref('fixture-a') AS ref");
    const reservation = await w.reserve('rollback', row!.ref);
    expect(await rollbackSnapshot({
      dataDir: w.dataDir, expectedCurrent: 'fixture-b', targetReleaseId: 'fixture-a', reservation, verifyTarget: writer.verifyRelease,
    })).toMatchObject({ status: 'invalid', errorSummary: expect.not.stringContaining('withdrawn') });
    expect([await w.guests(), await w.frozen()]).toEqual([['fixture-b', 'fixture-a', 1], null]);
  });
});

describe('propose and reserve', () => {
  beforeEach(async () => { await w.admit(); });

  it.each<[string, (intent: PublicationIntent) => unknown]>([
    ['another environment', (intent) => ({ ...intent, environment: 'production' })],
    ['a stale served sequence', (intent) => ({ ...intent, base: { ...intent.base, served: { ...intent.base.served, sequence: 7 } } })],
    ['a stale committed pair', (intent) => ({ ...intent, base: { ...intent.base, committed: { currentReleaseId: 'fixture-p', previousReleaseId: null } } })],
    ['a stale policy revision', (intent) => ({ ...intent, policyRevision: 3 })],
    ['an unverified rollback target', (intent) => ({ ...intent, operation: 'rollback' })],
    ['a reused release ID', (intent) => ({ ...intent, target: expected.a.ref })],
    ['a past expiry', (intent) => ({ ...intent, expiresAt: '2026-12-01T00:00:00.000Z' })],
    ['an extra field', (intent) => ({ ...intent, note: 'x' })],
  ])('refuses an intent with %s', async (_label, change) => {
    const intent = change(await w.intent('publish', expected.b.ref)) as PublicationIntent;
    await expect(proposePublication(w.target, intent)).rejects.toThrow();
    expect(await w.pending()).toBeNull();
  });

  it('refuses the same bad intents in SQL, without the TypeScript schema', async () => {
    const intent = await w.intent('publish', expected.b.ref);
    await expect(w.query('SELECT activist_radar.publication_propose($1)', [JSON.stringify(intent)])).rejects.toMatchObject({ code: 'AR004' });
  });

  it('holds the slot until it is settled, and the committed pair cannot move without it', async () => {
    await expect(w.movePointer('fixture-p')).rejects.toMatchObject({ code: 'AR001' });
    await expect(w.query('DELETE FROM activist_radar.committed_pointer')).rejects.toMatchObject({ code: 'AR001' });
    const first = await proposePublication(w.target, await w.intent('publish', expected.b.ref));
    expect(first).toMatchObject({ state: 'proposed', sequence: null });
    await expect(proposePublication(w.target, await w.intent('publish', expected.b.ref))).rejects.toMatchObject({ code: 'blocked' });
    // Proposed is not reserved.
    await expect(commitFixture(w.dataDir, 'b')).rejects.toMatchObject({ code: 'blocked' });
    expect(await w.query("SELECT 1 FROM activist_radar.releases WHERE release_id = 'fixture-b'")).toEqual([]);
    expect(await abandonPublication(w.target, w.writer, { intentSha256: first.intentSha256, ...decision })).toMatchObject({ kind: 'abandon', sequence: null });
    expect(await w.pending()).toBeNull();
    // Its cancellation is on record, so the same intent cannot come back.
    await expect(proposePublication(w.target, first.intent)).rejects.toMatchObject({ code: 'invalid', message: 'This publication intent was already used' });
  });

  it('refuses to propose once every sequence is used, and keeps serving A', async () => {
    await w.query('UPDATE activist_radar.publication_control SET sequence_floor = 2147483647');
    await expect(proposePublication(w.target, await w.intent('publish', expected.b.ref))).rejects.toMatchObject({
      code: 'blocked', message: 'No publication sequences are left',
    });
    expect(await w.pending()).toBeNull();
    expect(await w.guests()).toEqual(['fixture-a', 'fixture-p', 0]);
  });

  it('reserves only a candidate that restores from objects, and returns the same receipt when repeated', async () => {
    const { intentSha256 } = await proposePublication(w.target, await w.intent('publish', expected.b.ref));
    const request = { intentSha256, candidate: candidateB };
    await expect(reservePublication(w.target, w.writer, { intentSha256, candidate: null })).rejects.toMatchObject({ code: 'invalid' });
    const changed = { ...candidateB, checkpoint: fixture.releases.a.checkpoint };
    await expect(reservePublication(w.target, w.writer, { intentSha256, candidate: changed })).rejects.toMatchObject({ code: 'invalid' });
    const receipt = await reservePublication(w.target, w.writer, request);
    expect(receipt).toMatchObject({ kind: 'reserve', sequence: 1, generation: 3 });
    expect(await reservePublication(w.target, w.writer, request)).toEqual(receipt);
    expect(await w.journal.headGeneration()).toBe(3);
  });

  it('downloads what the candidate and the served release share once to reserve, and the candidate again to confirm', async () => {
    const download = vi.spyOn(w.objects.store, 'streamObject');
    const downloads = () => download.mock.calls.splice(0).map(([key]) => basename(key)).sort();
    const objectsOf = (...names: FixtureName[]) => [...new Set(names.flatMap((name) =>
      [expected[name].ref.manifestSha256, expected[name].ref.checkpointSha256!, ...expected[name].manifest.inputs.map(({ sha256 }) => sha256)]))].sort();
    const writer = { ...w.writer, verifyRelease: createFreshReleaseVerifier(w.objects.store) };
    const { intentSha256 } = await proposePublication(w.target, await w.intent('publish', expected.b.ref));
    const { sequence } = await reservePublication(w.target, writer, { intentSha256, candidate: candidateB });
    expect(downloads()).toEqual(objectsOf('a', 'b'));
    await commitFixture(w.dataDir, 'b', { intentSha256, sequence });
    await confirmPublication(w.target, writer, { intentSha256, sequence: sequence! });
    expect(downloads()).toEqual(objectsOf('b'));
  });

  it('aborts a commit whose manifest or checkpoint differs from the reservation', async () => {
    const reserved = await w.reserve('publish', expected.b.ref);
    await writeFixtureFiles(w.dataDir, 'b');
    const build = fixtureBuild(w.dataDir, 'b', reserved);
    await expect(buildRelease({ ...build, builtAt: '2026-12-23T12:00:01.000Z' })).rejects.toMatchObject({ code: 'AR001' });
    await expect(buildRelease({ ...build, onBeforeCommit: undefined })).rejects.toMatchObject({ code: 'AR001' });
    expect(await w.pairs()).toEqual({ committed: LEGACY, served: `${LEGACY}@0` });
    expect(await ledger()).toEqual([]);
    await buildRelease(build);
    expect((await w.pairs()).committed).toBe(B_COMMITTED);
  });
});

describe('commit, confirm and roll back', () => {
  beforeEach(async () => { await w.admit(); });
  const rollbackToA = (reservation?: Reservation) =>
    rollbackSnapshot({ dataDir: w.dataDir, expectedCurrent: 'fixture-b', targetReleaseId: 'fixture-a', reservation, verifyTarget: w.objects.verifyRelease });
  const B_NOTICE = { sequence: 1, operation: 'publish', prior_release_id: 'fixture-a', new_release_id: 'fixture-b', state: 'eligible' };
  const ROLLBACK_NOTICE = { sequence: 2, operation: 'rollback', prior_release_id: 'fixture-b', new_release_id: 'fixture-a' };

  it('keeps A served while B is pending, then serves B exactly once', async () => {
    const reserved = await w.commitB();
    expect(await w.pairs()).toEqual({ committed: B_COMMITTED, served: `${LEGACY}@0` });
    expect(await w.guests()).toEqual(['fixture-a', 'fixture-p', 0]);
    expect(await w.pending()).toMatchObject({ state: 'committed', sequence: 1 });
    expect(await ledger()).toEqual([{ sequence: 1, operation: 'publish', prior_release_id: 'fixture-a', new_release_id: 'fixture-b', state: 'ineligible' }]);
    expect(await w.db.withConnection(readProtectedReleaseIds)).toEqual(['fixture-a', 'fixture-b', 'fixture-p']);

    await expect(confirmPublication(w.target, w.writer, { ...reserved, sequence: 2 })).rejects.toMatchObject({ code: 'invalid' });
    const receipt = await confirmPublication(w.target, w.writer, reserved);
    expect(await w.pairs()).toEqual({ committed: B_COMMITTED, served: `${B_COMMITTED}@1` });
    expect(await w.guests()).toEqual(['fixture-b', 'fixture-a', 1]);
    expect(await ledger()).toMatchObject([{ state: 'eligible' }]);

    // A runner that lost the acknowledgement repeats the call.
    const head = await w.journal.headGeneration();
    expect(await confirmPublication(w.target, w.writer, reserved)).toEqual(receipt);
    expect(await w.journal.headGeneration()).toBe(head);
    await expect(rejectPublication(w.target, w.writer, { ...reserved, ...decision })).rejects.toMatchObject({ code: 'blocked' });
  });

  it('rolls back to A at a higher sequence, and serves B until that is confirmed', async () => {
    await confirmPublication(w.target, w.writer, await w.commitB());
    // Unreserved.
    expect((await rollbackToA()).status).toBe('failed');
    const reserved = await w.reserve('rollback', expected.a.ref);
    expect(reserved.sequence).toBe(2);
    // Reserved, but this job does not say so.
    expect((await rollbackToA()).status).toBe('failed');
    expect((await rollbackToA(reserved)).status).toBe('rolled_back');
    expect(await w.guests()).toEqual(['fixture-b', 'fixture-a', 1]);
    expect(await ledger()).toEqual([B_NOTICE, { ...ROLLBACK_NOTICE, state: 'ineligible' }]);
    const receipt = await confirmPublication(w.target, w.writer, reserved);
    expect(await confirmPublication(w.target, w.writer, reserved)).toEqual(receipt);
    expect(await ledger()).toEqual([B_NOTICE, { ...ROLLBACK_NOTICE, state: 'eligible' }]);
    expect(await w.guests()).toEqual(['fixture-a', null, 2]);
    expect(await w.pairs()).toEqual({ committed: 'fixture-a/-', served: 'fixture-a/-@2' });
  });

  it('rejects a committed rollback without releasing its notice, and keeps B', async () => {
    await confirmPublication(w.target, w.writer, await w.commitB());
    const reserved = await w.reserve('rollback', expected.a.ref);
    expect((await rollbackToA(reserved)).status).toBe('rolled_back');
    const request = { ...reserved, ...decision };
    const receipt = await rejectPublication(w.target, w.writer, request);
    expect(await rejectPublication(w.target, w.writer, request)).toEqual(receipt);
    expect(await ledger()).toEqual([B_NOTICE, { ...ROLLBACK_NOTICE, state: 'rejected' }]);
    expect(await w.pairs()).toEqual({ committed: B_COMMITTED, served: `${B_COMMITTED}@1` });
  });

  it('refuses a stale job after its reservation was replaced by an identical one', async () => {
    const abandonAndRepeat = async (operation: PublicationIntent['operation'], ref: ReleaseRef) => {
      const stale = await w.reserve(operation, ref);
      await abandonPublication(w.target, w.writer, { intentSha256: stale.intentSha256, ...decision });
      return { stale, live: await w.reserve(operation, ref) };
    };
    const publish = await abandonAndRepeat('publish', expected.b.ref);
    const mixed = [{ ...publish.live, sequence: publish.stale.sequence }, { ...publish.stale, sequence: publish.live.sequence }];
    for (const reservation of [publish.stale, undefined, ...mixed]) {
      await expect(commitFixture(w.dataDir, 'b', reservation)).rejects.toMatchObject({ code: 'blocked' });
    }
    expect(await w.pending()).toMatchObject({ state: 'reserved', sequence: publish.live.sequence });
    expect(await ledger()).toEqual([]);
    await commitFixture(w.dataDir, 'b', publish.live);
    await confirmPublication(w.target, w.writer, publish.live);

    const rollback = await abandonAndRepeat('rollback', expected.a.ref);
    expect((await rollbackToA(rollback.stale)).status).toBe('failed');
    expect(await w.pending()).toMatchObject({ state: 'reserved' });
    expect((await rollbackToA(rollback.live)).status).toBe('rolled_back');
  });

  it('rejects a committed candidate: restores the pair and checkpoint and burns the sequence', async () => {
    const checkpointOf = (id: string) => w.query('SELECT checkpoint_json FROM activist_radar.release_checkpoints WHERE release_id = $1', [id]);
    const before = await checkpointOf('fixture-a');
    const reserved = await w.commitB();
    const receipt = await rejectPublication(w.target, w.writer, { ...reserved, ...decision });
    expect(await w.pairs()).toEqual({ committed: LEGACY, served: `${LEGACY}@0` });
    expect(await checkpointOf('fixture-a')).toEqual(before);
    expect(await ledger()).toMatchObject([{ sequence: 1, state: 'rejected' }]);
    expect(await w.pending()).toBeNull();

    expect(await rejectPublication(w.target, w.writer, { ...reserved, ...decision })).toEqual(receipt);
    await expect(confirmPublication(w.target, w.writer, reserved)).rejects.toMatchObject({ code: 'blocked' });
    // The next publication cannot reuse the burned sequence or the rejected release ID.
    await expect(proposePublication(w.target, await w.intent('publish', expected.b.ref))).rejects.toMatchObject({ code: 'invalid' });
    const other = { ...expected.b.manifest, releaseId: 'fixture-c' };
    const candidate = { ...candidateB, manifest: other };
    const { intentSha256 } = await proposePublication(w.target, await w.intent('publish', releaseRef(candidate)));
    expect(await reservePublication(w.target, w.writer, { intentSha256, candidate })).toMatchObject({ sequence: 2 });
  });

  it('abandons a reservation that never committed, which then cannot commit', async () => {
    const reserved = await w.reserve('publish', expected.b.ref);
    const receipt = await abandonPublication(w.target, w.writer, { intentSha256: reserved.intentSha256, ...decision });
    expect(receipt).toMatchObject({ kind: 'abandon', sequence: 1 });
    expect(await abandonPublication(w.target, w.writer, { intentSha256: reserved.intentSha256, ...decision })).toEqual(receipt);
    await expect(commitFixture(w.dataDir, 'b', reserved)).rejects.toMatchObject({ code: 'blocked' });
  });

  it.each(['before', 'after'] as const)('blocks the canceled commit when the journal fails just %s the abandonment is written', async (when) => {
    const reserved = await w.reserve('publish', expected.b.ref);
    const abandon = () => abandonPublication(w.target, w.writer, { intentSha256: reserved.intentSha256, ...decision });
    w.journal.failNextAppend(when);
    await expect(abandon()).rejects.toThrow('Simulated');
    await expect(commitFixture(w.dataDir, 'b', reserved)).rejects.toMatchObject({ code: 'blocked' });
    // Reconciling finishes a journaled abandonment. One that never reached the journal waits for the retry.
    const pending = await reconcilePublication(w.target, w.writer);
    if (when === 'after') expect(pending).toBeNull();
    else expect(pending).toMatchObject({ state: 'reserved' });
    expect(await abandon()).toMatchObject({ kind: 'abandon', sequence: 1, generation: 4 });
    expect([await w.pending(), await w.frozen(), await w.journal.headGeneration()]).toEqual([null, null, 4]);
    expect(await w.guests()).toEqual(['fixture-a', 'fixture-p', 0]);
    expect(await w.commitB()).toMatchObject({ sequence: 2 });
  });

  it('checks who abandons and why before it stops the reservation', async () => {
    const reserved = await w.reserve('publish', expected.b.ref);
    for (const change of [{ reason: '' }, { reason: ' ' }, { requestedBy: 'x'.repeat(201) }]) {
      await expect(abandonPublication(w.target, w.writer, { intentSha256: reserved.intentSha256, ...decision, ...change })).rejects.toThrow();
    }
    expect(await w.query('SELECT state, abandoning FROM activist_radar.publication_slot')).toEqual([{ state: 'reserved', abandoning: false }]);
    await commitFixture(w.dataDir, 'b', reserved);
    await confirmPublication(w.target, w.writer, reserved);
  });

  it('refuses to abandon a committed publication or reject an uncommitted one', async () => {
    const reserved = await w.reserve('publish', expected.b.ref);
    await expect(rejectPublication(w.target, w.writer, { ...reserved, ...decision })).rejects.toMatchObject({ code: 'blocked' });
    await expect(confirmPublication(w.target, w.writer, reserved)).rejects.toMatchObject({ code: 'blocked' });
    await commitFixture(w.dataDir, 'b', reserved);
    await expect(abandonPublication(w.target, w.writer, { intentSha256: reserved.intentSha256, ...decision })).rejects.toMatchObject({ code: 'blocked' });
  });

  it('keeps every release that a pointer or the slot still needs', async () => {
    const reserved = await w.commitB();
    for (const id of ['fixture-p', 'fixture-a', 'fixture-b']) {
      await expect(w.query('DELETE FROM activist_radar.releases WHERE release_id = $1', [id])).rejects.toMatchObject({ code: 'AR001' });
    }
    await confirmPublication(w.target, w.writer, reserved);
    await w.query("DELETE FROM activist_radar.releases WHERE release_id = 'fixture-p'");
  });
});

describe('fixture-only journal', () => {
  it('ignores unfinished files, and lets one of several concurrent appends publish a complete generation', async () => {
    await writeFile(w.journal.path(9).replace('.json', '.unfinished.tmp'), '{"markerText":"cut o');
    await writeFile(`${w.journal.path(8)}.tmp`, '');
    expect([await w.journal.headGeneration(), await w.journal.read(8), await w.journal.read(9)]).toEqual([0, null, null]);

    // Large enough that a direct write to the final name would be seen half done.
    const entries = ['a', 'b', 'c', 'd'].map((letter) => ({ markerText: letter, controlExport: letter.repeat(4_000_000) }));
    let settled = false;
    const appends = Promise.allSettled(entries.map((entry) => w.journal.append(1, entry))).finally(() => { settled = true; });
    const isComplete = (entry: JournalEntry | null) => entries.some(({ markerText, controlExport }) =>
      entry?.markerText === markerText && entry.controlExport === controlExport);
    while (!settled) {
      const seen = await w.journal.read(1);
      expect(seen === null || isComplete(seen)).toBe(true);
    }
    const results = await appends;
    expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    for (const result of results) if (result.status === 'rejected') expect(result.reason).toMatchObject({ code: 'EEXIST' });
    const winner = entries[results.findIndex(({ status }) => status === 'fulfilled')]!;
    expect((await w.journal.read(1))!.markerText).toBe(winner.markerText);
    expect(isComplete(await w.journal.read(1))).toBe(true);
    expect((await readdir(dirname(w.journal.path(1)))).sort()).toEqual(['1.json', '8.json.tmp', '9.unfinished.tmp']);
  });

  it.each([
    'postgres://user@db.example.test:5432/ar_fixture', 'postgres://user@localhost:5432/postgres',
    'postgres://user@localhost:5432/ar_fixture?host=db.example.test', 'not a url',
  ])('refuses %s', (url) => {
    expect(() => assertJournalTarget('local-fixture', url)).toThrow(/cannot be used with a remote database/);
  });

  it('refuses a remote target before it connects or journals anything', async () => {
    const target = { ...w.target, databaseUrl: 'postgres://user@db.example.test:5432/postgres' };
    await expect(admitBaseline(target, w.writer, { current: 'fixture-a', previous: null })).rejects.toMatchObject({ code: 'invalid' });
    await expect(withdrawRelease(target, w.writer, 'fixture-a', 'Withdrawn')).rejects.toMatchObject({ code: 'invalid' });
    expect(await w.query('SELECT 1 FROM activist_radar.release_denials')).toEqual([]);
    expect(await w.journal.headGeneration()).toBe(0);
  });

  it('allows a loopback fixture database, and stores only in the temp directory', async () => {
    expect(() => assertJournalTarget('local-fixture', 'postgres://user@127.0.0.1:5432/ar_fixture_1')).not.toThrow();
    await expect(createFakeJournal(`${process.cwd()}/node_modules/.ar-fixture`)).rejects.toThrow(/temp directory/);
  });
});
