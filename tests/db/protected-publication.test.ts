/** The real builder, rollback and cleanup against the publication protocol, once a baseline is admitted. */
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { writeCheckpointToDb } from '../../src/cli/refresh-state.ts';
import { buildRelease, DatabaseCapacityError, pruneUnprotectedReleases, type BuildReleaseOptions } from '../../src/db/builder.ts';
import { acquireBuildLock } from '../../src/db/lock.ts';
import { openDatabase } from '../../src/db/pg-client.ts';
import {
  abandonPublication, confirmPublication, denyRelease, proposePublication, reconcilePublication, rejectPublication, releaseRef, reservePublication,
} from '../../src/db/publication.ts';
import { rollbackSnapshot, type RollbackOptions } from '../../src/db/refresh-operations.ts';
import { CorruptReleaseError, type FreshReleaseVerifier, type PublicationIntent, type ReleaseRef } from '../../src/shared/publication.ts';
import { fixture, fixtureBuild, writeFixtureFiles, type Reservation } from '../restore/fixture.ts';
import { candidateB, createWorld, expected, WORLD_TIMEOUT_MS, type World } from '../restore/world.ts';

// The real functions, so that a test can fail one `rm`.
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>();
  return { ...fs, rm: vi.fn(fs.rm) };
});

const A_P = 'fixture-a/fixture-p';
const B_A = 'fixture-b/fixture-a';
const ALL = ['fixture-a', 'fixture-b', 'fixture-p'];
const decision = { requestedBy: 'fixture-operator', reason: 'Backup did not finish' };

let w: World;
let warn: ReturnType<typeof vi.spyOn>;
beforeEach(async () => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  w = await createWorld();
  await w.admit();
  await writeFixtureFiles(w.dataDir, 'b');
}, WORLD_TIMEOUT_MS);

/** Claims only through the builder's own `reservation` option, never through `onBeforeCommit`. */
const buildB = (reservation?: Reservation, changes: Partial<BuildReleaseOptions> = {}) =>
  buildRelease({ ...fixtureBuild(w.dataDir, 'b'), reservation, ...changes });
const rollbackToA = (options: Pick<RollbackOptions, 'reservation' | 'verifyTarget'> = {}) =>
  rollbackSnapshot({ dataDir: w.dataDir, expectedCurrent: 'fixture-b', targetReleaseId: 'fixture-a', ...options });
const prune = () => pruneUnprotectedReleases(w.target);

const outbox = () => w.query('SELECT sequence, operation, state FROM activist_radar.publication_outbox ORDER BY sequence');
/** Release IDs in the database and on disk. */
async function kept() {
  const rows = await w.query<{ release_id: string }>('SELECT release_id FROM activist_radar.releases ORDER BY release_id');
  const disk = (await readdir(w.target.releasesDir)).filter((name) => name.startsWith('fixture-')).sort();
  return { db: rows.map((row) => row.release_id), disk };
}
/** Changes rows that the database normally protects, or deletes them when there is nothing to set. */
async function tamper(table: string, set: string | null, releaseId = 'fixture-a') {
  await w.query(`ALTER TABLE activist_radar.${table} DISABLE TRIGGER USER`);
  await w.query(`${set === null ? `DELETE FROM activist_radar.${table}` : `UPDATE activist_radar.${table} SET ${set}`} WHERE release_id = $1`, [releaseId]);
  await w.query(`ALTER TABLE activist_radar.${table} ENABLE TRIGGER USER`);
}
const history = () => w.query(`SELECT (SELECT count(*) FROM activist_radar.publication_markers)::INTEGER AS markers,
  (SELECT count(*) FROM activist_radar.publication_reservations)::INTEGER AS reservations,
  (SELECT count(*) FROM activist_radar.publication_outbox)::INTEGER AS outbox,
  (SELECT count(*) FROM activist_radar.release_denials)::INTEGER AS denials`);

async function publishB() {
  const reserved = await w.reserve('publish', expected.b.ref);
  await buildB(reserved);
  await confirmPublication(w.target, w.writer, reserved);
}

/** A reservation that was abandoned, and the identical one that replaced it. */
async function replaceReservation(operation: PublicationIntent['operation'], ref: ReleaseRef) {
  const stale = await w.reserve(operation, ref);
  await abandonPublication(w.target, w.writer, { intentSha256: stale.intentSha256, ...decision });
  return { stale, live: await w.reserve(operation, ref) };
}

describe('publishing B over A/P', () => {
  it('keeps A/P served and stored while B is pending, then serves B/A once and prunes only P', async () => {
    const reserved = await w.reserve('publish', expected.b.ref);
    await expect(prune()).rejects.toMatchObject({ code: 'blocked' });
    await buildB(reserved);

    expect(await w.pairs()).toEqual({ committed: B_A, served: `${A_P}@0` });
    expect(await w.guests()).toEqual(['fixture-a', 'fixture-p', 0]);
    expect(await outbox()).toEqual([{ sequence: 1, operation: 'publish', state: 'ineligible' }]);
    await expect(prune()).rejects.toMatchObject({ code: 'blocked', message: expect.stringContaining('pending') });
    for (const reservation of [undefined, reserved]) {
      await expect(buildB(reservation, { releaseId: 'fixture-racer' })).rejects.toMatchObject({ code: 'blocked' });
    }
    expect(await kept()).toEqual({ db: ALL, disk: ALL });
    // The builder does not even try to prune, so the database had nothing to refuse.
    expect(warn).not.toHaveBeenCalled();

    const receipt = await confirmPublication(w.target, w.writer, reserved);
    expect(await confirmPublication(w.target, w.writer, reserved)).toEqual(receipt);
    expect(await w.pairs()).toEqual({ committed: B_A, served: `${B_A}@1` });
    expect(await w.guests()).toEqual(['fixture-b', 'fixture-a', 1]);
    expect(await outbox()).toEqual([{ sequence: 1, operation: 'publish', state: 'eligible' }]);

    await denyRelease(w.target, 'fixture-p', 'Withdrawn');
    const before = await history();
    expect(await prune()).toEqual({ removedDb: ['fixture-p'], removedDisk: ['fixture-p'] });
    expect(await kept()).toEqual({ db: ['fixture-a', 'fixture-b'], disk: ['fixture-a', 'fixture-b'] });
    expect(await history()).toEqual(before);
    expect(await prune()).toEqual({ removedDb: [], removedDisk: [] });
    expect(await w.guests()).toEqual(['fixture-b', 'fixture-a', 1]);
  });

  it('prunes nothing while writes are frozen', async () => {
    await publishB();
    await w.query("SELECT activist_radar.publication_freeze('Investigating')");
    await expect(prune()).rejects.toMatchObject({ code: 'blocked', message: expect.stringContaining('frozen') });
    expect(await kept()).toEqual({ db: ALL, disk: ALL });
  });

  it('rejects B: restores A/P, burns the sequence, and the next publication uses a higher one', async () => {
    const reserved = await w.reserve('publish', expected.b.ref);
    await buildB(reserved);
    await rejectPublication(w.target, w.writer, { ...reserved, ...decision });
    expect(await w.pairs()).toEqual({ committed: A_P, served: `${A_P}@0` });
    expect(await outbox()).toEqual([{ sequence: 1, operation: 'publish', state: 'rejected' }]);
    expect(await w.pending()).toBeNull();
    expect(await prune()).toEqual({ removedDb: ['fixture-b'], removedDisk: ['fixture-b'] });

    // The same content under a new ID, because the rejected ID is used up.
    const candidate = { ...candidateB, manifest: { ...expected.b.manifest, releaseId: 'fixture-c' } };
    const { intentSha256 } = await proposePublication(w.target, await w.intent('publish', releaseRef(candidate)));
    const { sequence } = await reservePublication(w.target, w.writer, { intentSha256, candidate });
    expect(sequence).toBeGreaterThan(reserved.sequence);
    const next = { intentSha256, sequence: sequence! };
    await buildB(next, {
      releaseId: 'fixture-c', onBeforeCommit: (conn) => writeCheckpointToDb(conn, 'fixture-c', fixture.releases.b.checkpoint),
    });
    await confirmPublication(w.target, w.writer, next);
    expect(await w.guests()).toEqual(['fixture-c', 'fixture-a', 2]);
    expect(await outbox()).toEqual([
      { sequence: 1, operation: 'publish', state: 'rejected' }, { sequence: 2, operation: 'publish', state: 'eligible' },
    ]);
  });

  it('refuses an unreserved or stale build before it writes any rows', async () => {
    const { stale, live } = await replaceReservation('publish', expected.b.ref);
    for (const reservation of [undefined, stale, { ...live, sequence: stale.sequence }, { ...stale, sequence: live.sequence }]) {
      const onBeforeCommit = vi.fn();
      await expect(buildB(reservation, { onBeforeCommit })).rejects.toMatchObject({ code: 'blocked' });
      expect(onBeforeCommit).not.toHaveBeenCalled();
    }
    expect(await w.pending()).toMatchObject({ state: 'reserved', sequence: live.sequence });
    expect(await kept()).toEqual({ db: ['fixture-a', 'fixture-p'], disk: ['fixture-a', 'fixture-p'] });
    await buildB(live);
    expect((await w.pairs()).committed).toBe(B_A);
  });

  // The trigger refuses a commit with an `AR` code, so `blocked` here is the check before any row is written.
  it.each([
    ['is missing', 'DELETE FROM activist_radar.publication_reservations'],
    ['is already settled', "UPDATE activist_radar.publication_reservations SET state = 'abandoned'"],
    ['has another sequence', 'UPDATE activist_radar.publication_reservations SET sequence = sequence + 1'],
    ['has another intent', "UPDATE activist_radar.publication_reservations SET intent_text = intent_text || ' '"],
    ['has another digest', "UPDATE activist_radar.publication_reservations SET intent_sha256 = repeat('0', 64)"],
  ])('refuses a build whose ledger row %s, before it writes any rows', async (_label, damage) => {
    const reserved = await w.reserve('publish', expected.b.ref);
    await w.query(damage);
    const onBeforeCommit = vi.fn(fixtureBuild(w.dataDir, 'b').onBeforeCommit);
    await expect(buildB(reserved, { onBeforeCommit })).rejects.toMatchObject({ code: 'blocked' });
    expect(onBeforeCommit).not.toHaveBeenCalled();
    expect(await w.pairs()).toEqual({ committed: A_P, served: `${A_P}@0` });
    expect([await outbox(), (await kept()).db]).toEqual([[], ['fixture-a', 'fixture-p']]);
  });

  it.each(['.refresh', ''])('publishes nothing while another job holds the lock in releases/%s', async (directory) => {
    const reserved = await w.reserve('publish', expected.b.ref);
    const onLockAcquired = vi.fn();
    const held = await acquireBuildLock(join(w.target.releasesDir, directory));
    try {
      await expect(buildB(reserved, { onLockAcquired })).rejects.toMatchObject({ name: 'BuildLockHeldError', lockPath: held.lockPath });
    } finally {
      await held.release();
    }
    expect(onLockAcquired).not.toHaveBeenCalled();
    expect([(await w.pairs()).committed, await outbox(), (await kept()).db]).toEqual([A_P, [], ['fixture-a', 'fixture-p']]);
    // The refused build kept neither lock.
    await buildB(reserved);
    expect((await w.pairs()).committed).toBe(B_A);
  });

  it('builds under a refresh lock that the caller holds and keeps, but not under one it released', async () => {
    const reserved = await w.reserve('publish', expected.b.ref);
    const refreshDir = join(w.target.releasesDir, '.refresh');
    const released = await acquireBuildLock(refreshDir);
    await released.release();
    await expect(buildB(reserved, { refreshLock: released })).rejects.toMatchObject({ name: 'BuildLockLostError' });
    expect([(await w.pairs()).committed, (await kept()).db]).toEqual([A_P, ['fixture-a', 'fixture-p']]);

    const refreshLock = await acquireBuildLock(refreshDir);
    onTestFinished(() => refreshLock.release());
    await buildB(reserved, { refreshLock });
    expect((await w.pairs()).committed).toBe(B_A);
    await expect(acquireBuildLock(refreshDir)).rejects.toMatchObject({ name: 'BuildLockHeldError' });
  });

  it.each([
    ['a denial', 'AR002', "SELECT activist_radar.publication_deny('fixture-x', 'Withdrawn')"],
    ['a freeze', 'AR001', "SELECT activist_radar.publication_freeze('Investigating')"],
  ])('leaves the last word to the database when %s lands during the build', async (_label, code, sql) => {
    const reserved = await w.reserve('publish', expected.b.ref);
    await expect(buildB(reserved, { onBeforeCommit: async (conn) => { await conn.query(sql); } })).rejects.toMatchObject({ code });
    expect(await w.pairs()).toEqual({ committed: A_P, served: `${A_P}@0` });
    expect((await kept()).db).toEqual(['fixture-a', 'fixture-p']);
  });
});

describe('a database that never admitted a baseline', () => {
  it('refuses a job that names a reservation, and runs the same job without one', async () => {
    const legacy = await createWorld();
    const reservation = { intentSha256: '0'.repeat(64), sequence: 1 };
    const pointer = () => legacy.query('SELECT current_release_id, previous_release_id FROM activist_radar.release_pointer');
    const before = await pointer();
    await writeFixtureFiles(legacy.dataDir, 'b');
    const onBeforeCommit = vi.fn();
    const build = { ...fixtureBuild(legacy.dataDir, 'b'), onBeforeCommit };
    await expect(buildRelease({ ...build, reservation })).rejects.toMatchObject({ code: 'blocked' });
    expect(onBeforeCommit).not.toHaveBeenCalled();

    const verifyTarget = vi.fn(legacy.objects.verifyRelease);
    const rollback = { dataDir: legacy.dataDir, expectedCurrent: 'fixture-a', targetReleaseId: 'fixture-p' };
    for (const verifier of [undefined, verifyTarget]) {
      expect(await rollbackSnapshot({ ...rollback, reservation, verifyTarget: verifier })).toMatchObject({ status: 'failed', stage: 'publication' });
    }
    expect(verifyTarget).not.toHaveBeenCalled();
    expect(await pointer()).toEqual(before);

    expect(await rollbackSnapshot(rollback)).toMatchObject({ status: 'rolled_back' });
    // An unprotected build still needs only the build lock.
    const refreshLock = await acquireBuildLock(join(legacy.target.releasesDir, '.refresh'));
    onTestFinished(() => refreshLock.release());
    await buildRelease(build);
    expect(await pointer()).toEqual([{ current_release_id: 'fixture-b', previous_release_id: 'fixture-p' }]);
  }, WORLD_TIMEOUT_MS);
});

describe('cleanup', () => {
  it('removes only directories that were releases, and finishes an interrupted removal', async () => {
    await publishB();
    const { releasesDir } = w.target;
    await mkdir(join(releasesDir, 'backups'));
    vi.mocked(rm).mockRejectedValueOnce(new Error('Simulated disk failure'));
    expect(await prune()).toEqual({ removedDb: ['fixture-p'], removedDisk: [] });
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('fixture-p failed: Simulated disk failure'));
    expect(await prune()).toEqual({ removedDb: [], removedDisk: ['fixture-p'] });
    expect(await readdir(releasesDir)).toEqual(expect.arrayContaining(['backups', 'fixture-a', 'fixture-b', 'pglite']));
  });

  it('refuses without a database or a committed release, and does not create a database to find that out', async () => {
    const releasesDir = await mkdtemp(join(tmpdir(), 'ar-prune-'));
    onTestFinished(() => rm(releasesDir, { recursive: true, force: true }));
    const refusal = (message: string) => ({ code: 'blocked', message: expect.stringContaining(message) });
    await expect(pruneUnprotectedReleases({ releasesDir })).rejects.toMatchObject(refusal('no complete local database'));
    expect(await readdir(releasesDir)).toEqual([]);
    await mkdir(join(releasesDir, 'pglite'));
    await expect(pruneUnprotectedReleases({ releasesDir })).rejects.toMatchObject(refusal('no complete local database'));
    expect(await readdir(join(releasesDir, 'pglite'))).toEqual([]);
    await (await openDatabase({ releasesDir })).close();
    await expect(pruneUnprotectedReleases({ releasesDir })).rejects.toMatchObject(refusal('No release is committed'));
  });

  it('keeps the size limit on a reserved build, which can be abandoned to free space', async () => {
    await publishB();
    const candidate = { ...candidateB, manifest: { ...expected.b.manifest, releaseId: 'fixture-c' } };
    const { intentSha256 } = await proposePublication(w.target, await w.intent('publish', releaseRef(candidate)));
    const { sequence } = await reservePublication(w.target, w.writer, { intentSha256, candidate });
    const build = buildB({ intentSha256, sequence: sequence! }, { releaseId: 'fixture-c', maxDatabaseSizeBytes: 1 });
    await expect(build).rejects.toBeInstanceOf(DatabaseCapacityError);
    await expect(prune()).rejects.toMatchObject({ code: 'blocked' });
    await abandonPublication(w.target, w.writer, { intentSha256, ...decision });
    expect((await prune()).removedDb).toEqual(['fixture-p']);
  });
});

describe('rolling B back to A', () => {
  beforeEach(publishB, WORLD_TIMEOUT_MS);

  it('keeps B served until the verified rollback is confirmed, and prunes nothing itself', async () => {
    const reservation = await w.reserve('rollback', expected.a.ref);
    const verifyTarget = vi.fn<typeof w.objects.verifyRelease>(async (release) => {
      // Would deadlock on the embedded database if the rollback held a transaction open here.
      expect((await w.pairs()).committed).toBe(B_A);
      return w.objects.verifyRelease(release);
    });
    expect(await rollbackToA({ reservation, verifyTarget })).toMatchObject({ status: 'rolled_back', releaseId: 'fixture-a' });
    expect(verifyTarget).toHaveBeenCalledExactlyOnceWith({ manifest: expected.a.manifest, checkpoint: fixture.releases.a.checkpoint });
    expect(await w.pairs()).toEqual({ committed: 'fixture-a/-', served: `${B_A}@1` });
    expect(await w.guests()).toEqual(['fixture-b', 'fixture-a', 1]);
    expect((await outbox())[1]).toEqual({ sequence: 2, operation: 'rollback', state: 'ineligible' });
    await expect(prune()).rejects.toMatchObject({ code: 'blocked' });
    expect(await kept()).toEqual({ db: ALL, disk: ALL });

    await confirmPublication(w.target, w.writer, reservation);
    expect(await w.pairs()).toEqual({ committed: 'fixture-a/-', served: 'fixture-a/-@2' });
    expect(await outbox()).toEqual([
      { sequence: 1, operation: 'publish', state: 'eligible' }, { sequence: 2, operation: 'rollback', state: 'eligible' },
    ]);
    expect(await prune()).toEqual({ removedDb: ['fixture-b', 'fixture-p'], removedDisk: ['fixture-b', 'fixture-p'] });
    expect(await w.guests()).toEqual(['fixture-a', null, 2]);
  });

  it('rejects a committed rollback: restores B/A and burns the sequence', async () => {
    const reservation = await w.reserve('rollback', expected.a.ref);
    expect(await rollbackToA({ reservation, verifyTarget: w.objects.verifyRelease })).toMatchObject({ status: 'rolled_back' });
    await rejectPublication(w.target, w.writer, { ...reservation, ...decision });
    expect(await w.pairs()).toEqual({ committed: B_A, served: `${B_A}@1` });
    expect(await outbox()).toEqual([
      { sequence: 1, operation: 'publish', state: 'eligible' }, { sequence: 2, operation: 'rollback', state: 'rejected' },
    ]);
    expect((await w.reserve('rollback', expected.a.ref)).sequence).toBe(3);
  });

  const objectOfA = () => w.objects.path(expected.a.manifest.inputs[0]!.sha256);
  const changeCheckpoint = () => tamper('release_checkpoints', "checkpoint_json = '{}'");
  /** Changes the policy revision, which ends the reservation. */
  const denyUnrelated = () => denyRelease(w.target, 'fixture-x', 'Unrelated');
  /** Zod drops this key, so the parsed manifest keeps its digest and only the raw one changes. */
  const addManifestKey = () => tamper('releases', `manifest_json = manifest_json || '{"unknown":1}'`);

  it.each<[string, { before?: () => Promise<unknown>; verify?: (verified: Awaited<ReturnType<FreshReleaseVerifier>>) => unknown; reads: 0 | 1 }]>([
    ['its checkpoint row changed', { before: changeCheckpoint, reads: 0 }],
    ['its checkpoint row changes during the check', { verify: async (verified) => { await changeCheckpoint(); return verified; }, reads: 1 }],
    ['its manifest row is unreadable', { before: () => tamper('releases', "manifest_json = '{}'"), reads: 0 }],
    ['its manifest has an extra key', { before: addManifestKey, reads: 0 }],
    ['its manifest gains a key during the check', { verify: async (verified) => { await addManifestKey(); return verified; }, reads: 1 }],
    ['its built_at column changed', { before: () => tamper('releases', "built_at = '2099-01-01T00:00:00.000Z'"), reads: 0 }],
    ['its schema_version column changed', { before: () => tamper('releases', "schema_version = 'other'"), reads: 0 }],
    ['its source_mode column changed', { before: () => tamper('releases', "source_mode = 'live_sec'"), reads: 0 }],
    ['its manifest gains a key and a denial ends the reservation, both during the check', {
      verify: async (verified) => { await addManifestKey(); await denyUnrelated(); return verified; }, reads: 1,
    }],
    ['its active_ai_profile column changed', { before: () => tamper('releases', 'active_ai_profile = NULL'), reads: 0 }],
    ['its built_at column changes during the check', {
      verify: async (verified) => { await tamper('releases', "built_at = '2099-01-01T00:00:00.000Z'"); return verified; }, reads: 1,
    }],
    ['its manifest gains a key and storage then fails', { verify: async () => { await addManifestKey(); throw new Error('Simulated outage'); }, reads: 1 }],
    ['its overview rows are gone', { before: () => tamper('overview_items', null), reads: 0 }],
  ])('withdraws A and freezes writes, without moving a pointer, when %s', async (_label, { before, verify, reads }) => {
    const reservation = await w.reserve('rollback', expected.a.ref);
    await before?.();
    const verifyTarget = vi.fn<FreshReleaseVerifier>(async (release) => {
      const verified = await w.objects.verifyRelease(release);
      return (await verify?.(verified) ?? verified) as typeof verified;
    });
    expect(await rollbackToA({ reservation, verifyTarget })).toMatchObject({
      status: 'invalid', stage: 'verification', errorSummary: expect.stringContaining('withdrawn'),
    });
    expect(verifyTarget).toHaveBeenCalledTimes(reads);
    expect(await w.pairs()).toEqual({ committed: B_A, served: `${B_A}@1` });
    expect(await w.guests()).toEqual(['fixture-b', null, 1]);
    expect(await w.query("SELECT release_id FROM activist_radar.release_denials WHERE release_id <> 'fixture-x'")).toEqual([{ release_id: 'fixture-a' }]);
    expect(await w.frozen()).toContain('fixture-a');
    // The same reservation is dead, and is refused without another download.
    expect(await rollbackToA({ reservation, verifyTarget })).toMatchObject({ status: 'failed', stage: 'publication' });
    expect(verifyTarget).toHaveBeenCalledTimes(reads);
  });

  const alterSlot = () => w.query(`UPDATE activist_radar.publication_slot
    SET intent_text = jsonb_set(intent_text::JSONB, '{target,manifestSha256}', to_jsonb(repeat('0', 64)))::TEXT`);

  const settleLedger = () => w.query("UPDATE activist_radar.publication_reservations SET state = 'abandoned' WHERE state = 'reserved'");

  it.each([
    ['its slot names another digest', 0, { before: alterSlot }],
    ['its slot changes during the check', 1, { during: alterSlot }],
    ['its ledger row is already settled', 0, { before: settleLedger }],
    ['its ledger row is missing', 0, { before: () => w.query("DELETE FROM activist_radar.publication_reservations WHERE state = 'reserved'") }],
    ['its ledger row is settled during the check', 1, { during: settleLedger }],
    ['an unrelated release is denied during the check', 1, { during: () => denyUnrelated() }],
  ])('refuses the reservation but keeps the healthy A readable when %s', async (_label, reads, { before, during }: Record<string, () => Promise<unknown>>) => {
    const reservation = await w.reserve('rollback', expected.a.ref);
    await before?.();
    const verifyTarget = vi.fn<FreshReleaseVerifier>(async (release) => {
      await during?.();
      return w.objects.verifyRelease(release);
    });
    expect(await rollbackToA({ reservation, verifyTarget })).toMatchObject({ status: 'failed', stage: 'publication' });
    expect(verifyTarget).toHaveBeenCalledTimes(reads);
    expect([await w.pairs(), await w.guests(), await w.frozen()]).toEqual([
      { committed: B_A, served: `${B_A}@1` }, ['fixture-b', 'fixture-a', 1], null,
    ]);
    expect(await w.query("SELECT 1 FROM activist_radar.release_denials WHERE release_id <> 'fixture-x'")).toEqual([]);
  });

  it.each<[string, FreshReleaseVerifier]>([
    ['its object bytes are wrong', async () => { throw new CorruptReleaseError('The stored object of a.json is wrong.'); }],
    ['the verifier reports other digests', async (release) => ({ ...await w.objects.verifyRelease(release), checkpointSha256: null })],
    ['the verifier reports other inputs', async (release) => ({ ...await w.objects.verifyRelease(release), inputs: [] })],
  ])('changes nothing when %s but its rows are right, and the same reservation commits once storage is', async (_label, verifyTarget) => {
    const reservation = await w.reserve('rollback', expected.a.ref);
    expect(await rollbackToA({ reservation, verifyTarget })).toMatchObject({ status: 'invalid', stage: 'verification', errorSummary: expect.stringMatching(/stored.*nothing changed/i) });
    expect([await w.pairs(), await w.guests(), await w.frozen(), await w.query('SELECT 1 FROM activist_radar.release_denials')])
      .toEqual([{ committed: B_A, served: `${B_A}@1` }, ['fixture-b', 'fixture-a', 1], null, []]);
    expect(await rollbackToA({ reservation, verifyTarget: w.objects.verifyRelease })).toMatchObject({ status: 'rolled_back' });
  });

  it('journals that denial with the next writer step', async () => {
    const reservation = await w.reserve('rollback', expected.a.ref);
    await addManifestKey();
    await rollbackToA({ reservation, verifyTarget: w.objects.verifyRelease });
    await reconcilePublication(w.target, w.writer);
    expect(await w.query('SELECT release_id FROM activist_radar.release_denials WHERE generation IS NOT NULL')).toEqual([{ release_id: 'fixture-a' }]);
  });

  it('changes nothing during a storage outage, and the same reservation commits afterwards', async () => {
    const reservation = await w.reserve('rollback', expected.a.ref);
    const { verifyRelease: verifyTarget } = w.objects;
    const bytes = await readFile(objectOfA());
    await rm(objectOfA());
    expect(await rollbackToA({ reservation, verifyTarget })).toMatchObject({ status: 'failed', stage: 'verification' });
    expect(await w.pairs()).toEqual({ committed: B_A, served: `${B_A}@1` });
    expect(await w.guests()).toEqual(['fixture-b', 'fixture-a', 1]);
    expect([await w.frozen(), await w.query('SELECT 1 FROM activist_radar.release_denials')]).toEqual([null, []]);
    await writeFile(objectOfA(), bytes);
    expect(await rollbackToA({ reservation, verifyTarget })).toMatchObject({ status: 'rolled_back' });
  });

  it.each([
    ['before', { status: 'failed', stage: 'publication' }], ['during', { status: 'invalid', stage: 'verification' }],
  ])('reports a database that fails %s the check without its text, and calls nothing damaged', async (when, refused) => {
    const reservation = await w.reserve('rollback', expected.a.ref);
    const breakDatabase = () => w.query('ALTER TABLE activist_radar.release_checkpoints RENAME TO hidden_checkpoints');
    if (when === 'before') await breakDatabase();
    const result = await rollbackToA({ reservation, verifyTarget: async (release) => {
      const verified = await w.objects.verifyRelease(release);
      await breakDatabase();
      return verified;
    } });
    expect(result).toMatchObject(refused);
    expect(result.errorSummary).not.toMatch(/release_checkpoints|damaged/);
    await w.query('ALTER TABLE activist_radar.hidden_checkpoints RENAME TO release_checkpoints');
    expect([await w.frozen(), await w.guests()]).toEqual([null, ['fixture-b', 'fixture-a', 1]]);
  });

  it('refuses a missing, stale or replaced reservation before reading storage, and always needs the verifier', async () => {
    const { stale, live } = await replaceReservation('rollback', expected.a.ref);
    const verifyTarget = vi.fn(w.objects.verifyRelease);
    const refused = { status: 'failed', stage: 'publication' };
    for (const reservation of [undefined, stale, { ...live, sequence: stale.sequence }, { ...stale, sequence: live.sequence }]) {
      expect(await rollbackToA({ reservation, verifyTarget })).toMatchObject(refused);
    }
    expect(await rollbackToA({ reservation: live })).toMatchObject(refused);
    expect(verifyTarget).not.toHaveBeenCalled();
    expect(await w.pairs()).toEqual({ committed: B_A, served: `${B_A}@1` });
    expect(await w.pending()).toMatchObject({ state: 'reserved', sequence: live.sequence });
    expect(await rollbackToA({ reservation: live, verifyTarget })).toMatchObject({ status: 'rolled_back' });
  });
});

it('rolls back to an older release whose manifest declares no source mode', async () => {
  const old = await createWorld();
  await old.query(`UPDATE activist_radar.releases SET source_mode = 'live_sec', manifest_json = manifest_json - 'sourceMode' WHERE release_id = 'fixture-p'`);
  expect(await rollbackSnapshot({ dataDir: old.dataDir, expectedCurrent: 'fixture-a', targetReleaseId: 'fixture-p' })).toMatchObject({ status: 'rolled_back' });
}, WORLD_TIMEOUT_MS);

it('refuses an intact release with an unsupported schema version, and does not call it damaged', async () => {
  const old = await createWorld();
  await old.query(`UPDATE activist_radar.releases SET schema_version = 'phase0.0',
    manifest_json = jsonb_set(manifest_json, '{schemaVersion}', '"phase0.0"') WHERE release_id = 'fixture-p'`);
  await old.admit();
  const reservation = await old.reserve('rollback', releaseRef({
    manifest: { ...expected.p.manifest, schemaVersion: 'phase0.0' }, checkpoint: fixture.releases.p.checkpoint,
  }));
  const verifyTarget = vi.fn(old.objects.verifyRelease);
  const rollback = { dataDir: old.dataDir, expectedCurrent: 'fixture-a', targetReleaseId: 'fixture-p', reservation, verifyTarget };
  expect(await rollbackSnapshot(rollback)).toMatchObject({
    status: 'invalid', stage: 'verification', errorSummary: expect.stringContaining('schema version'),
  });
  expect(verifyTarget).not.toHaveBeenCalled();
  expect([await old.guests(), await old.frozen(), await old.query('SELECT 1 FROM activist_radar.release_denials')])
    .toEqual([['fixture-a', 'fixture-p', 0], null, []]);
}, WORLD_TIMEOUT_MS);
