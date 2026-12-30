/**
 * Private recovery from the publication journal, the recovery records and stored objects, on the frozen releases. A release
 * rebuilt in an empty directory is compared with real rows. What an older database gets is checked separately, because the
 * existing recovery can bring one up to date only when it missed no confirmation.
 */
import { sign, generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { readCheckpoint } from '../../src/cli/refresh-state.ts';
import { readReleaseManifest } from '../../src/db/builder.ts';
import { openDatabase } from '../../src/db/pg-client.ts';
import * as protocol from '../../src/db/publication.ts';
import { denyRelease, proposePublication, releaseRef, type PublicationTarget } from '../../src/db/publication.ts';
import { rollbackSnapshot } from '../../src/db/refresh-operations.ts';
import { canonicalJson, sha256String } from '../../src/shared/hash.ts';
import type { JournalEntry, StoredRelease } from '../../src/shared/publication.ts';
import { createFakeJournal, signFixture } from './fakes.ts';
import { commitFixture, guestMetadata, type FixtureName } from './fixture.ts';
import {
  acknowledge, EMPTY_STATE, MAX_SHARD_BYTES, publicationEvidence, record, requireConfirmed, restoreServed, storeRelease, verifyVault,
  type Decision, type MapEntry, type Progress, type RecoveryState, type ReleaseRecord, type Vault,
} from './recovery-journal.ts';
import { createWorld, expected, RESTORE_ID, WORLD_TIMEOUT_MS, type World } from './world.ts';

const NEW_ID = '2'.repeat(32);
/** Sample progress from another trusted source. Only its shape matters here. */
const PROGRESS: Progress = {
  revision: 7, at: '2026-12-22T09:00:00.000Z',
  cursor: { form4: '2026-Q3/0009992001-26-000001' },
  gaps: [{ target: 'index/2026-Q2', since: '2026-12-20T09:00:00.000Z', reason: 'throttled' }],
  charges: [
    { attempt: '0.11', week: '2026-12-21', ms: 1_200, result: 'settled' },
    { attempt: '0.13', week: '2026-12-21', ms: 30_000, result: 'uncertain' },
  ],
};
/** The corrected 13D bundle that only B has. */
const CORRECTED = expected.b.manifest.inputs.find(({ path }) => path.startsWith('raw/13d/') && !expected.a.manifest.inputs.some((input) => input.path === path))!;
const input = ({ path, sha256 }: { path: string; sha256: string }) => ({ path, sha256 });

let w: World;
let vault: Vault;
let state: string;
beforeEach(async () => {
  // The existing builder tries to prune a release that is still served. The database refuses and the builder only warns.
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  w = await createWorld();
  vault = { publication: w.journal, records: await createFakeJournal(join(w.dataDir, '..', 'records')), objects: w.objects, receipts: [] };
  const { reserve } = w;
  w.reserve = async (...args) => {
    const reserved = await reserve(...args);
    await acknowledge(vault, w.query);
    return reserved;
  };
  state = EMPTY_STATE;
  await w.admit();
  await acknowledge(vault, w.query);
}, WORLD_TIMEOUT_MS);

/** Publication steps as every test here calls them: each one that succeeds leaves its receipts in the ledger, retries included. */
function acknowledged<A extends unknown[], R>(step: (target: PublicationTarget, ...args: A) => Promise<R>) {
  return async (target: PublicationTarget, ...args: A): Promise<R> => {
    const result = await step(target, ...args);
    const db = await openDatabase(target);
    try {
      await acknowledge(vault, (sql, params) => db.withConnection((conn) => conn.query(sql, params)));
    } finally {
      await db.close();
    }
    return result;
  };
}
const abandonPublication = acknowledged(protocol.abandonPublication);
const confirmPublication = acknowledged(protocol.confirmPublication);
const reconcilePublication = acknowledged(protocol.reconcilePublication);
const rejectPublication = acknowledged(protocol.rejectPublication);
const restoreProtectedReads = acknowledged(protocol.restoreProtectedReads);
const withdrawRelease = acknowledged(protocol.withdrawRelease);

const held = async () => ({ state, publicationExport: (await w.query<{ text: string }>('SELECT activist_radar.publication_export() AS text'))[0]!.text });
const change = async (next: (state: RecoveryState) => Partial<RecoveryState>) => { state = await record(vault, await held(), next); };
const receiptsOf = (journal: 'publication' | 'records') => vault.receipts.filter((receipt) => receipt.journal === journal);
const current = () => JSON.parse(state) as RecoveryState;
const recorded = (name: FixtureName) => current().releases.find(({ releaseId }) => releaseId === `fixture-${name}`)!;

/** The release as the database holds it. */
async function stored(name: FixtureName): Promise<StoredRelease> {
  const { releasesDir } = w.target;
  return { manifest: (await readReleaseManifest(releasesDir, `fixture-${name}`))!, checkpoint: await readCheckpoint(join(releasesDir, `fixture-${name}`)) };
}
const upload = async (name: FixtureName, basis?: Record<string, MapEntry['basis']>, perShard?: number) => storeRelease(w.objects, await stored(name), basis, perShard);
const recordReleases = async (...releases: ReleaseRecord[]) => change((now) => ({ releases: [...now.releases, ...releases] }));
const recordPair = async () => {
  const releases = [await upload('a'), await upload('p')];
  await change(() => ({ releases, progress: PROGRESS }));
};

/** The next decision, superseding the last one about the same thing. */
function decide(kind: Decision['kind'], release: ReleaseRecord, on: Decision['input'] = null, sequence: number | null = null) {
  return ({ decisions }: RecoveryState): Pick<RecoveryState, 'decisions'> => ({ decisions: [...decisions, {
    revision: decisions.length + 1, kind, release, input: on, sequence, actor: 'fixture-reviewer', reason: `Fixture ${kind}`, at: '2026-12-22T10:00:00.000Z',
    supersedes: decisions.findLast((each) => each.release.releaseId === release.releaseId && each.input?.path === on?.path)?.revision ?? null,
  }] });
}

/** Burns sequence 1, publishes B at 2 with an approved correction, rolls back to A at 3 and certifies A. */
async function publishAndRollBack() {
  const burned = await w.reserve('publish', expected.b.ref);
  await abandonPublication(w.target, w.writer, { intentSha256: burned.intentSha256, requestedBy: 'fixture', reason: 'Lost runner' });
  await confirmPublication(w.target, w.writer, await w.commitB());
  await recordReleases(await upload('b', { [CORRECTED.path]: 'selected' }, 4));
  await change(decide('approve', recorded('b'), input(CORRECTED)));
  const reservation = await w.reserve('rollback', expected.a.ref);
  expect(await rollbackSnapshot({ dataDir: w.dataDir, expectedCurrent: 'fixture-b', targetReleaseId: 'fixture-a', reservation, verifyTarget: w.objects.verifyRelease })).toMatchObject({ status: 'rolled_back' });
  await confirmPublication(w.target, w.writer, reservation);
  await change(decide('certify', recorded('a'), null, reservation.sequence));
}

async function blankDirectory() {
  const directory = await mkdtemp(join(tmpdir(), 'ar-recovery-'));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

/** A second database in the state right after admission, like a backup taken then. */
async function olderCopy() {
  const older = await createWorld();
  for (const generation of [1, 2]) await older.query('SELECT activist_radar.publication_apply($1)', [(await w.journal.read(generation))!.markerText]);
  await older.query('SELECT activist_radar.publication_open_reads($1)', [RESTORE_ID]);
  expect(await older.guests()).toEqual(['fixture-a', 'fixture-p', 0]);
  return { older, writer: { ...older.writer, journal: w.journal, receipts: w.receipts, restoreId: NEW_ID } };
}
const denials = (world: World) => world.query('SELECT release_id, revision, reason, denied_at FROM activist_radar.release_denials ORDER BY revision');

/**
 * Every row of one release, from every table that has a release ID, without the publication protocol's own tables. Two columns
 * are left out: `created_at` and `updated_at` default to the time of the insert, so they differ between any two databases.
 */
async function releaseRows(query: World['query'], releaseId: string) {
  const tables = await query<{ name: string }>(`SELECT c.table_name AS name FROM information_schema.columns c JOIN information_schema.tables t USING (table_schema, table_name)
    WHERE c.table_schema = 'activist_radar' AND c.column_name = 'release_id' AND t.table_type = 'BASE TABLE' AND c.table_name NOT IN ('release_allows', 'release_denials') ORDER BY 1`);
  const rows: Record<string, string[]> = {};
  for (const { name } of tables) {
    const found = await query<{ row: unknown }>(`SELECT to_jsonb(t) AS row FROM activist_radar.${name} t WHERE release_id = $1`, [releaseId]);
    rows[name] = found.map(({ row }) => {
      const { created_at: _, updated_at: __, ...columns } = (typeof row === 'string' ? JSON.parse(row) : row) as Record<string, unknown>;
      return canonicalJson(columns);
    }).sort();
  }
  return rows;
}
async function rebuiltRows(directory: string, releaseId: string) {
  const db = await openDatabase({ releasesDir: join(directory, 'releases') });
  try {
    return await releaseRows((sql, params) => db.withConnection((conn) => conn.query(sql, params)), releaseId);
  } finally {
    await db.close();
  }
}
const frozen = (name: FixtureName) => ({ ...guestMetadata(expected[name].manifest, null), ...expected[name].responses as object });

describe('recording', () => {
  it('compares the held state and the control export with the last signed markers before it changes anything', async () => {
    await recordPair();
    await withdrawRelease(w.target, w.writer, 'fixture-p', 'Withdrawn');
    // No key is needed: this reads the public key and the ledger only.
    const { entries } = await requireConfirmed(vault, await held());
    expect(entries.at(-1)!.marker).toMatchObject({ stateSchemaVersion: 1, stateSha256: sha256String(state), publication: { generation: 2 } });

    const now = await held();
    const refused = async (wrong: Partial<typeof now>) => {
      await expect(record(vault, { ...now, ...wrong }, () => ({}))).rejects.toMatchObject({ reason: 'changed' });
      expect([await vault.records.headGeneration(), receiptsOf('records').length]).toEqual([1, 1]);
    };
    await refused({ state: EMPTY_STATE });
    await refused({ state: JSON.stringify(current(), null, 1) });
    await refused({ state: canonicalJson({ ...current(), progress: null }) });
    // A denial that was changed in the real database.
    await w.query("UPDATE activist_radar.release_denials SET reason = 'Changed'");
    await refused({ publicationExport: (await held()).publicationExport });
    await w.query("UPDATE activist_radar.release_denials SET reason = 'Withdrawn'");
    await change(() => ({}));
    expect((await verifyVault(vault)).entries.at(-1)!.marker.publication.generation).toBe(3);
  });

  it('never loses or rewrites what was recorded, and takes only related decisions', async () => {
    await recordPair();
    await change(decide('suspend', recorded('p')));
    const { decisions: [first], releases } = current();
    const [{ gaps, charges, ...rest }, a] = [PROGRESS, recorded('a')];
    const [known] = expected.a.manifest.inputs;
    const cases: Array<[reason: string, next: (state: RecoveryState) => Partial<RecoveryState>]> = [
      ['changed', () => ({ decisions: [] })],
      ['changed', () => ({ decisions: [{ ...first!, reason: 'Rewritten' }] })],
      ['changed', () => ({ decisions: [first!, { ...decide('approve', recorded('p'))(current()).decisions[1]!, supersedes: null }] })],
      ['changed', () => ({ releases: releases.slice(1) })],
      ['changed', () => ({ releases: [...releases, a] })],
      ['changed', () => ({ progress: null })],
      ['changed', () => ({ progress: { ...PROGRESS, revision: 6 } })],
      ['changed', () => ({ progress: { ...PROGRESS, gaps: [] } })],
      ['changed', () => ({ progress: { ...rest, gaps, revision: 8, charges: charges.slice(1) } })],
      ['changed', () => ({ progress: { ...rest, gaps, revision: 8, charges: [charges[0]!, { ...charges[1]!, ms: 200 }] } })],
      ['unrelated', decide('suspend', { ...a, mapSha256: 'f'.repeat(64) })],
      ['unrelated', decide('suspend', a, input(CORRECTED))],
      ['unrelated', decide('suspend', a, { path: known!.path, sha256: CORRECTED.sha256 })],
    ];
    for (const [index, [reason, next]] of cases.entries()) {
      await expect(record(vault, await held(), next), `case ${index}`).rejects.toMatchObject({ reason });
    }
    expect(await vault.records.headGeneration()).toBe(2);
    // B was built from the same files, but no marker confirmed it.
    await w.commitB();
    const b = await upload('b');
    await expect(record(vault, await held(), (now) => ({ releases: [...now.releases, b] }))).rejects.toMatchObject({ reason: 'unrelated' });
  });

  it('compares a change made in place with the untouched state', async () => {
    await recordPair();
    await change(decide('suspend', recorded('p')));
    await w.commitB();
    const b = await upload('b');
    const inPlace = (edit: (state: RecoveryState) => unknown) => async () => record(vault, await held(), (now) => { edit(now); return {}; });
    // B is reserved, but no marker confirmed it.
    await expect(inPlace(({ releases }) => releases.push(b))()).rejects.toMatchObject({ reason: 'unrelated', message: expect.stringMatching(/never confirmed/) });
    await expect(record(vault, await held(), (now) => { now.releases.push(b); return now; })).rejects.toMatchObject({ reason: 'unrelated' });
    await expect(inPlace(({ decisions }) => { decisions[0]!.reason = 'Rewritten'; })()).rejects.toMatchObject({ reason: 'changed' });
    await expect(inPlace(({ progress }) => { progress!.charges.length = 0; progress!.revision++; })()).rejects.toMatchObject({ reason: 'changed' });
    await expect(inPlace((now) => { now.decisions = []; })()).rejects.toMatchObject({ reason: 'changed' });
    expect([await vault.records.headGeneration(), receiptsOf('records').length]).toEqual([2, 2]);
    // A valid change made in place is recorded, not dropped, whether it edits the list or replaces it.
    state = await inPlace((now) => now.decisions.push(decide('approve', recorded('p'))(now).decisions.at(-1)!))();
    state = await inPlace((now) => { now.decisions = decide('suspend', recorded('p'))(now).decisions; })();
    expect((await verifyVault(vault)).entries.at(-1)!.state.decisions.map(({ kind }) => kind)).toEqual(['suspend', 'approve', 'suspend']);
  });

  it('writes no receipt for a lost acknowledgement, and the verified record still counts', async () => {
    await recordPair();
    const next = decide('suspend', recorded('p'));
    vault.records.failNextAppend('before');
    await expect(change(next)).rejects.toThrow('Simulated journal outage');
    expect(await vault.records.headGeneration()).toBe(1);
    vault.records.failNextAppend('after');
    await expect(change(next)).rejects.toThrow('Simulated lost acknowledgement');
    expect(receiptsOf('records')).toHaveLength(1);
    // The old state is refused now. Whoever retries takes the state from the verified record.
    await expect(change(next)).rejects.toMatchObject({ reason: 'changed' });
    const { entries } = await verifyVault(vault);
    expect(entries.at(-1)!.state.decisions).toMatchObject([{ kind: 'suspend' }]);
    await expect(restoreServed(vault, await blankDirectory())).rejects.toMatchObject({ reason: 'suspended' });
    // Holding exactly that state confirms it, so from then on its loss is noticed.
    await requireConfirmed(vault, { ...await held(), state: entries.at(-1)!.stateText });
    expect(receiptsOf('records')).toHaveLength(2);
    await rm(vault.records.path(2));
    await expect(restoreServed(vault, await blankDirectory())).rejects.toMatchObject({ reason: 'stale' });
  });

  it('tells a stored object, a reservation, a signed confirmation and a served release apart', async () => {
    const evidence = (query?: World['query']) => publicationEvidence(vault, expected.b.ref, query);
    await rm(w.objects.path(expected.b.ref.manifestSha256));
    expect(await evidence(w.query)).toBe('none');
    await w.objects.upload(canonicalJson(expected.b.manifest));
    expect(await evidence(w.query)).toBe('object only');
    // An outage is not the same as finding nothing.
    w.objects.outage = true;
    await expect(evidence(w.query)).rejects.toMatchObject({ status: 503 });
    w.objects.outage = false;
    const reserved = await w.commitB();
    expect(await evidence(w.query)).toBe('reserved');
    w.journal.failNextAppend('after');
    await expect(confirmPublication(w.target, w.writer, reserved)).rejects.toThrow('Simulated lost acknowledgement');
    // The exact confirmation is signed, but guests still read A.
    expect([await evidence(w.query), await w.guests()]).toEqual(['intended', ['fixture-a', 'fixture-p', 0]]);
    await reconcilePublication(w.target, w.writer);
    expect([await evidence(w.query), await w.guests()]).toEqual(['published', ['fixture-b', 'fixture-a', 1]]);
    // The journals alone never prove more than the intention.
    expect(await evidence()).toBe('intended');
  });
});

describe('restoring', () => {
  it('restores into a database from before a withdrawal', async () => {
    await recordPair();
    const { older, writer } = await olderCopy();
    await withdrawRelease(w.target, w.writer, 'fixture-p', 'Withdrawn');
    // Without its last marker the journal still looks whole, and would bring P back. The receipt of the withdrawal prevents that.
    const tail = await readFile(w.journal.path(3));
    await rm(w.journal.path(3));
    await refuses('stale', older.query, /publication journal ends before receipt 3/);
    expect([await older.guests(), await denials(older)]).toEqual([null, []]);
    await writeFile(w.journal.path(3), tail);

    const directory = await blankDirectory();
    const report = await restoreServed(vault, directory, older.query);
    expect(report).toMatchObject({
      current: recorded('a'), previousReleaseId: null, servedSequence: 0, denied: ['fixture-p'], sequenceFloor: 0, burned: [], unknownDelivery: [],
      publicationGeneration: 3, recordGeneration: 1, progress: PROGRESS, budgetLeft: null, nextRefresh: { suspended: [], needsSelector: [] },
    });
    expect(report.responses).toEqual(frozen('a'));
    // The older database got the denial and nothing else. It is closed under every ID and journaled nothing.
    expect(await denials(older)).toEqual(await denials(w));
    expect([await older.guests(), await older.guests(NEW_ID), await w.journal.headGeneration()]).toEqual([null, null, 3]);
    // Its own rows of A are exactly the ones rebuilt from objects.
    const rows = await releaseRows(older.query, 'fixture-a');
    expect(Object.values(rows).flat().length).toBeGreaterThan(20);
    expect(await rebuiltRows(directory, 'fixture-a')).toEqual(rows);

    // Separately, the existing restore gate can bring this database up to date.
    await restoreProtectedReads(older.target, writer);
    expect(await older.guests(NEW_ID)).toEqual(['fixture-a', null, 0]);
    expect(await older.guests()).toBeNull();
  }, WORLD_TIMEOUT_MS);

  it('keeps the receipt of a withdrawal that only succeeded when it was repeated', async () => {
    await recordPair();
    const { older } = await olderCopy();
    w.journal.failNextAppend('after');
    await expect(withdrawRelease(w.target, w.writer, 'fixture-p', 'Withdrawn')).rejects.toThrow('Simulated lost acknowledgement');
    expect(receiptsOf('publication').map(({ generation }) => generation)).toEqual([1, 2]);
    // The repeat applies the marker that is already there. It appends nothing.
    const { generation, markerSha256 } = await withdrawRelease(w.target, w.writer, 'fixture-p', 'Withdrawn');
    expect([generation, await w.journal.headGeneration()]).toEqual([3, 3]);
    expect(receiptsOf('publication').at(-1)).toEqual({ journal: 'publication', generation, markerSha256 });
    await rm(w.journal.path(3));
    await refuses('stale', older.query, /publication journal ends before receipt 3/);
    expect(await older.guests()).toBeNull();
  }, WORLD_TIMEOUT_MS);

  it.each<[string, RegExp, (older: World) => Promise<unknown>]>([
    ['denied the current release', /not exactly the journaled ones/, (older) => denyRelease(older.target, 'fixture-a', 'Local')],
    ['denied the previous release', /not exactly the journaled ones/, (older) => denyRelease(older.target, 'fixture-p', 'Local')],
    ['journaled another reason', /not exactly the journaled ones/, (older) => older.query(
      "INSERT INTO activist_radar.release_denials VALUES ('fixture-x', 1, 'Other', '2026-12-22T00:00:00.000Z', 3)")],
    ['journaled another release at the same revision', /contradict this database/, (older) => older.query(
      "INSERT INTO activist_radar.release_denials VALUES ('fixture-a', 1, 'Withdrawn', '2026-12-22T00:00:00.000Z', 3)")],
  ])('refuses when the database itself %s', async (_label, message, deny) => {
    await recordPair();
    await withdrawRelease(w.target, w.writer, 'fixture-x', 'Withdrawn');
    const { older } = await olderCopy();
    await deny(older);
    const local = await denials(older);
    await refuses('changed', older.query, message);
    expect(await older.guests()).toBeNull();
    // Its own denial is still there.
    expect((await denials(older)).map(({ release_id }) => release_id)).toEqual(expect.arrayContaining(local.map(({ release_id }) => release_id)));
  }, WORLD_TIMEOUT_MS);

  it('refuses when the database applied a marker that the journal and the ledger both lost', async () => {
    await recordPair();
    await w.reserve('publish', expected.b.ref);
    await rm(w.journal.path(3));
    vault.receipts = vault.receipts.filter(({ journal, generation }) => journal === 'records' || generation < 3);
    await refuses('stale', w.query, /publication journal ends before receipt 3/);
    expect(await w.guests()).toBeNull();
  });

  it('rebuilds A after a rollback, holds the next refresh, and leaves an older database closed', async () => {
    const { older, writer } = await olderCopy();
    await recordPair();
    await publishAndRollBack();
    const history = current().decisions;
    const restored = async (database?: World['query']) => {
      const directory = await blankDirectory();
      const report = await restoreServed(vault, directory, database);
      expect(report.responses).toEqual(frozen('a'));
      expect(report).toMatchObject({ current: recorded('a'), previousReleaseId: null, servedSequence: 3, sequenceFloor: 3, burned: [1], openSequences: [], progress: PROGRESS });
      return { directory, report };
    };
    // B's correction is still approved, so the next refresh would have to choose it again.
    const approved = await restored();
    expect(approved.report).toMatchObject({ denied: [], decisions: history, unknownDelivery: [2, 3], nextRefresh: { blocked: true, suspended: [], needsSelector: [1] } });
    await change(decide('suspend', recorded('b'), input(CORRECTED)));
    expect((await restored()).report.nextRefresh).toEqual({ blocked: true, suspended: [3], needsSelector: [] });
    // Reinstated by a fresh decision: back to needing the choice, with the whole history kept.
    await change(decide('approve', recorded('b'), input(CORRECTED)));
    await withdrawRelease(w.target, w.writer, 'fixture-p', 'Withdrawn');
    const { directory, report } = await restored(older.query);
    expect(report).toMatchObject({ denied: ['fixture-p'], nextRefresh: { blocked: true, suspended: [], needsSelector: [4] } });
    expect(report.decisions.map(({ kind, supersedes }) => [kind, supersedes])).toEqual([['approve', null], ['certify', null], ['suspend', 1], ['approve', 3]]);

    // The older database holds the same rows of A, but it missed two confirmations. The existing recovery refuses it.
    expect(await rebuiltRows(directory, 'fixture-a')).toEqual(await releaseRows(older.query, 'fixture-a'));
    expect(await denials(older)).toEqual(await denials(w));
    const before = [await older.pairs(), await w.journal.headGeneration()];
    await expect(restoreProtectedReads(older.target, writer)).rejects.toMatchObject({ code: 'conflict', message: expect.stringMatching(/needs releases it does not have/) });
    expect([await older.pairs(), await w.journal.headGeneration()]).toEqual(before);
    expect(await older.query('SELECT sequence_floor FROM activist_radar.publication_control')).toEqual([{ sequence_floor: 0 }]);
    expect([await older.guests(), await older.guests(NEW_ID), await older.frozen()]).toEqual([null, null, expect.any(String)]);
    expect(await w.guests()).toEqual(['fixture-a', null, 3]);
  }, WORLD_TIMEOUT_MS);

  /** Restores nothing, and leaves the directory as empty as it was. */
  async function refuses(reason: string, database?: World['query'], message = /./) {
    const directory = await blankDirectory();
    await expect(restoreServed(vault, directory, database)).rejects.toMatchObject({ reason, message: expect.stringMatching(message) });
    expect(await readdir(directory)).toEqual([]);
  }

  it('restores only a simple release that is certified, not suspended and not withdrawn', async () => {
    await recordPair();
    await publishAndRollBack();
    const good = [state, vault.receipts.length] as const;
    /** Tries one more record, then takes it back, ledger included. */
    const trial = async (reason: string, ...next: Array<(state: RecoveryState) => Partial<RecoveryState>>) => {
      for (const each of next) await change(each);
      await refuses(reason);
      for (let generation = current().revision; generation > (JSON.parse(good[0]) as RecoveryState).revision; generation--) await rm(vault.records.path(generation));
      vault.receipts.length = good[1];
      state = good[0];
    };
    const a = recorded('a');
    // The certificate names one release at one served sequence.
    await trial('uncertified', decide('certify', a, null, 2));
    await trial('uncertified', decide('approve', a));
    await trial('suspended', decide('suspend', a));
    // B has the same config file as A, so suspending it in B holds A too, also once B itself is withdrawn.
    const [shared] = expected.b.manifest.inputs.filter(({ path }) => path.startsWith('config/'));
    await trial('suspended', decide('suspend', recorded('b'), input(shared!)));
    await change(decide('suspend', recorded('b'), input(shared!)));
    await withdrawRelease(w.target, w.writer, 'fixture-b', 'Withdrawn');
    await refuses('suspended');
    await withdrawRelease(w.target, w.writer, 'fixture-a', 'Withdrawn');
    await refuses('denied');
  }, WORLD_TIMEOUT_MS);

  it.each(['unknown', 'selected'] as const)('refuses a served release with an edition that is %s, and keeps that on record', async (basis) => {
    const [first] = expected.a.manifest.inputs;
    const a = await upload('a', { [first!.path]: basis });
    await recordReleases(a, await upload('p'));
    await expect(restoreServed(vault, await blankDirectory())).rejects.toMatchObject({ reason: 'unsupported', message: expect.stringContaining(`${first!.path} (${basis})`) });
    expect((await verifyVault(vault)).entries.at(-1)!.state.releases[0]).toEqual(a);
  });

  it('refuses while B is served, because its correction was chosen', async () => {
    await recordPair();
    await confirmPublication(w.target, w.writer, await w.commitB());
    // First because no record knows B yet, then because of what B needs.
    await refuses('stale');
    await recordReleases(await upload('b', { [CORRECTED.path]: 'selected' }));
    await refuses('unsupported');
  });

  it.each<[string, () => Promise<unknown>]>([
    ['withdrawal', () => withdrawRelease(w.target, w.writer, 'fixture-a', 'Withdrawn')],
    ['suspension', () => change(decide('suspend', recorded('a')))],
  ])('checks for a new %s after the rebuild, before it renders anything', async (_label, step) => {
    await recordPair();
    const { streamObject } = w.objects.store;
    let ran = false;
    vi.spyOn(w.objects.store, 'streamObject').mockImplementation(async (key, consume, signal) => {
      // Inputs are read only after every decision was checked.
      if (!ran && key.endsWith(expected.a.manifest.inputs.find(({ path }) => path.startsWith('raw/13f'))!.sha256)) {
        ran = true;
        await step();
      }
      return streamObject.call(w.objects.store, key, consume, signal) as never;
    });
    await refuses('moved');
    expect(ran).toBe(true);
    await refuses(_label === 'withdrawal' ? 'denied' : 'suspended');
  });

  it('refuses a withdrawal that lands while the records are read for the last time', async () => {
    await recordPair();
    const { read } = vault.records;
    let reads = 0;
    vi.spyOn(vault.records, 'read').mockImplementation(async (generation) => {
      // By now the publication journal has been checked for the second time.
      if (++reads === 2) await withdrawRelease(w.target, w.writer, 'fixture-a', 'Withdrawn');
      return read(generation);
    });
    await refuses('moved');
    expect(reads).toBe(2);
    await refuses('denied');
  });

  it('refuses a denial made in the database itself during the restore', async () => {
    await recordPair();
    const { older } = await olderCopy();
    const { read } = vault.records;
    let reads = 0;
    vi.spyOn(vault.records, 'read').mockImplementation(async (generation) => {
      if (++reads === 2) await denyRelease(older.target, 'fixture-a', 'Local');
      return read(generation);
    });
    await refuses('changed', older.query, /not exactly the journaled ones/);
    expect(reads).toBe(2);
  }, WORLD_TIMEOUT_MS);

  const edit = async (path: string, next: (entry: JournalEntry) => JournalEntry) => writeFile(path, JSON.stringify(next(JSON.parse(await readFile(path, 'utf8')) as JournalEntry)));
  /** Signs a changed marker again, as a faulty issuer would. */
  const resign = (changes: (marker: Record<string, unknown>) => object) => (entry: JournalEntry): JournalEntry => {
    const marker = JSON.parse(entry.markerText) as Record<string, unknown>;
    const markerText = canonicalJson({ ...marker, ...changes(marker) });
    return { ...entry, markerText, signature: signFixture(markerText) };
  };
  const flip = async (sha256: string) => {
    const bytes = await readFile(w.objects.path(sha256));
    bytes[bytes.length - 2]! ^= 1;
    await writeFile(w.objects.path(sha256), bytes);
  };
  const last = () => vault.records.path(current().revision);

  it.each<[string, string, RegExp, () => Promise<unknown>]>([
    ['a record head behind its receipt', 'stale', /records journal ends before receipt 3/i, () => rm(last())],
    ['a publication head behind the records', 'stale', /publication journal ends before the marker of recovery record 2/i, () => {
      // Also when the ledger has no receipt for it.
      vault.receipts = receiptsOf('records');
      return rm(w.journal.path(3));
    }],
    ['a publication head behind its receipt', 'stale', /publication journal ends before receipt 4/i, async () => {
      await rm(w.journal.path((await withdrawRelease(w.target, w.writer, 'fixture-y', 'Withdrawn')).generation));
    }],
    ['a missing record', 'damaged', /record 1 is missing/i, () => rm(vault.records.path(1))],
    ['a missing publication marker', 'damaged', /generation 2/i, () => rm(w.journal.path(2))],
    ['a record cut short', 'damaged', /not valid JSON/i, () => writeFile(last(), '{"markerText":')],
    ['a changed state', 'damaged', /does not match its signed digest/i, () => edit(last(), (entry) => ({ ...entry, controlExport: entry.controlExport.replace('uncertain', 'settled') }))],
    ['another issuer', 'damaged', /invalid signature/i, () => edit(last(), (entry) => ({
      ...entry, signature: sign(null, Buffer.from(entry.markerText), generateKeyPairSync('ed25519').privateKey).toString('base64'),
    }))],
    ['a signed record that was replaced', 'damaged', /not the one that was receipted/i, () => edit(last(), resign(() => ({ at: '2026-12-23T00:00:00.000Z' })))],
    ['another environment', 'damaged', /does not continue the chain/i, () => edit(last(), resign(() => ({ environment: 'production' })))],
    ['a record bound to another publication marker', 'damaged', /belongs to another publication marker/i, () => edit(last(), resign(({ publication }) => ({ publication: { ...publication as object, generation: 1 } })))],
    ['a publication marker in place of a record', 'damaged', /does not continue the chain/i, async () => writeFile(last(), await readFile(w.journal.path(2)))],
    ['a signed record that drops a decision', 'changed', /changes the history of decisions/i, () => edit(last(), (entry) => {
      const controlExport = canonicalJson({ ...JSON.parse(entry.controlExport) as RecoveryState, decisions: [] });
      return { ...resign(() => ({ stateSha256: sha256String(controlExport) }))(entry), controlExport };
    })],
    ['a changed map', 'damaged', /has other bytes/i, () => flip(recorded('a').mapSha256)],
    ['the map of another release in its place', 'damaged', /has other bytes/i, async () => writeFile(w.objects.path(recorded('a').mapSha256), await readFile(w.objects.path(recorded('p').mapSha256)))],
    ['a changed manifest', 'damaged', /has other bytes/i, () => flip(recorded('a').manifestSha256)],
    ['a changed checkpoint', 'damaged', /has other bytes/i, () => flip(recorded('a').checkpointSha256)],
    ['a changed input of the previous release', 'damaged', /extraction|digest|match/i, () => flip(expected.p.manifest.inputs.find(({ kind }) => kind === 'extraction')!.sha256)],
  ])('refuses %s', async (_label, reason, message, damage) => {
    await recordPair();
    await withdrawRelease(w.target, w.writer, 'fixture-x', 'Withdrawn');
    await change(decide('approve', recorded('a')));
    await change(() => ({}));
    const { older } = await olderCopy();
    await damage();
    await refuses(reason, older.query, message);
    // Whatever is wrong with the vault, the older database stops serving.
    expect(await older.guests()).toBeNull();
  });

  /** Appends one more correctly linked and signed marker, as a faulty issuer would. By default it is a valid handoff. */
  async function forge(claim: (control: Record<string, unknown>) => object = () => ({}), changes: object = {}) {
    const generation = await w.journal.headGeneration() + 1;
    const { markerText, controlExport } = (await w.journal.read(generation - 1))!;
    const control = JSON.parse(controlExport) as Record<string, unknown>;
    const text = canonicalJson({ ...control, generation, ...claim(control) });
    await w.journal.append(generation, { controlExport: text, markerText: canonicalJson({
      ...JSON.parse(markerText) as object, kind: 'restore', generation, previousSha256: sha256String(markerText),
      sequence: null, intentSha256: null, baseline: null, requestedBy: null, reason: null, ...changes, controlExportSha256: sha256String(text),
    }) });
    return () => rm(w.journal.path(generation));
  }

  /** A correctly signed reservation of any intent. */
  async function forgeReserve(intent: string, sequence: number, changes: object = {}) {
    const reservation = { sequence, intent, intentSha256: sha256String(intent), state: 'reserved' };
    return forge((control) => ({ reservations: [...control.reservations as object[], reservation], sequenceFloor: sequence }), { kind: 'reserve', sequence, intentSha256: reservation.intentSha256, ...changes });
  }

  it('refuses a signed control export that contradicts the ones before it', async () => {
    await recordPair();
    const { intentSha256 } = await w.reserve('publish', expected.b.ref);
    await abandonPublication(w.target, w.writer, { intentSha256, requestedBy: 'fixture', reason: 'Lost runner' });
    await withdrawRelease(w.target, w.writer, 'fixture-p', 'Withdrawn');
    // The same marker without a contradiction is fine.
    const takeBack = await forge();
    expect((await restoreServed(vault, await blankDirectory())).denied).toEqual(['fixture-p']);
    await takeBack();

    const rows = (control: Record<string, unknown>, field: string) => control[field] as Array<Record<string, unknown>>;
    const claims: Array<[what: string, claim: Parameters<typeof forge>[0], marker?: object]> = [
      ['drops a denial', () => ({ denials: [] })],
      ['drops a denial in a policy marker', () => ({ denials: [] }), { kind: 'policy', policyRevision: 0 }],
      ['changes a denial', (control) => ({ denials: [{ ...rows(control, 'denials')[0], releaseId: 'fixture-x' }] })],
      ['adds a denial without a policy marker', (control) => ({ denials: [...rows(control, 'denials'), { ...rows(control, 'denials')[0], releaseId: 'fixture-x', revision: 2, generation: 6 }] })],
      ['lowers the floor', () => ({ sequenceFloor: 0 })],
      ['forgets a burned sequence', () => ({ reservations: [], sequenceFloor: 0 })],
      ['reopens a burned sequence', (control) => ({ reservations: [{ ...rows(control, 'reservations')[0], state: 'reserved' }] })],
      ['reserves a burned sequence again', (control) => ({ reservations: [...rows(control, 'reservations'), rows(control, 'reservations')[0]] }), { kind: 'reserve', sequence: 1, intentSha256 }],
      ['changes an allowed release', (control) => ({ allows: rows(control, 'allows').map((allow) => ({ ...allow, manifestSha256: 'f'.repeat(64) })) })],
      ['changes the approved rows', (control) => ({ allows: rows(control, 'allows').map((allow) => ({ ...allow, rowsSha256: 'f'.repeat(64) })) })],
      ['has another schema version', () => ({ schemaVersion: 2 })],
      ['has another generation', () => ({ generation: 5 })],
      ['has another environment', () => ({ environment: 'production' })],
    ];
    for (const [what, claim, marker] of claims) {
      const undo = await forge(claim, marker);
      await expect(verifyVault(vault), what).rejects.toMatchObject({ reason: 'damaged', message: expect.stringMatching(/marker 6 does not follow/) });
      await undo();
    }
    // The restore stops there too, and an older copy stays closed.
    const { older } = await olderCopy();
    await forge(() => ({ denials: [] }));
    await refuses('damaged', older.query, /marker 6 does not follow/);
    expect(await older.guests()).toBeNull();
  }, WORLD_TIMEOUT_MS);

  it('refuses a signed reservation that the protocol could never have accepted', async () => {
    await recordPair();
    const { intentSha256 } = await w.reserve('publish', expected.b.ref);
    await abandonPublication(w.target, w.writer, { intentSha256, requestedBy: 'fixture', reason: 'Lost runner' });
    const used = (JSON.parse((await w.journal.read(3))!.controlExport) as { reservations: Array<{ intent: string }> }).reservations[0]!.intent;
    const publish = await w.intent('publish', expected.b.ref);
    const rollback = await w.intent('rollback', expected.p.ref);
    const { base } = publish;
    for (const valid of [publish, rollback]) {
      const undo = await forgeReserve(canonicalJson(valid), 2);
      expect((await verifyVault(vault)).chain).toHaveLength(5);
      await undo();
    }
    const cases: Array<[what: string, intent: string]> = [
      ['the intent of the burned sequence', used],
      ['something that is not JSON', 'intent'],
      ['an intent that is not canonical', JSON.stringify(publish, null, 1)],
      ['an unknown field', canonicalJson({ ...publish, extra: true })],
      ['another environment', canonicalJson({ ...publish, environment: 'production' })],
      ['another policy revision', canonicalJson({ ...publish, policyRevision: 1 })],
      ['another served base', canonicalJson({ ...publish, base: { ...base, served: { ...base.served, sequence: 1 } } })],
      ['another committed base', canonicalJson({ ...publish, base: { ...base, committed: { ...base.committed, previousReleaseId: null } } })],
      ['another current release', canonicalJson({ ...publish, base: { ...base, current: expected.p.ref } })],
      ['a publication of a known release', canonicalJson({ ...publish, target: expected.a.ref })],
      ['a rollback to a release that is not the previous one', canonicalJson({ ...rollback, target: expected.b.ref })],
      ['a rollback to other bytes', canonicalJson({ ...rollback, target: { ...expected.p.ref, manifestSha256: 'f'.repeat(64) } })],
    ];
    for (const [what, intent] of cases) {
      const undo = await forgeReserve(intent, 2);
      await expect(verifyVault(vault), what).rejects.toMatchObject({ reason: 'damaged', message: expect.stringMatching(/marker 5 does not follow/) });
      await undo();
    }
    // Only one may be open at a time.
    await forgeReserve(canonicalJson(publish), 2);
    await forgeReserve(canonicalJson(await w.intent('publish', expected.b.ref)), 3);
    await refuses('damaged', undefined, /marker 6 does not follow/);
  }, WORLD_TIMEOUT_MS);

  it('accepts a committed prior that is not served from a baseline only, not after a rollback', async () => {
    // A baseline that left out P. The real writer reserves on top of it.
    const bare = await createWorld();
    await protocol.admitBaseline(bare.target, bare.writer, { current: 'fixture-a', previous: null });
    await protocol.restoreProtectedReads(bare.target, bare.writer);
    const { base } = await bare.intent('publish', expected.b.ref);
    expect([base.committed.previousReleaseId, base.served.previousReleaseId]).toEqual(['fixture-p', null]);
    await bare.reserve('publish', expected.b.ref);
    expect(await publicationEvidence({ ...vault, publication: bare.journal, receipts: [] }, expected.b.ref)).toBe('reserved');

    await recordPair();
    await publishAndRollBack();
    const intent = await w.intent('publish', { ...expected.b.ref, releaseId: 'fixture-c' });
    expect([intent.base.committed.previousReleaseId, intent.base.served.previousReleaseId]).toEqual([null, null]);
    const undo = await forgeReserve(canonicalJson(intent), 4);
    expect((await verifyVault(vault)).chain).toHaveLength(9);
    await undo();
    await forgeReserve(canonicalJson({ ...intent, base: { ...intent.base, committed: { ...intent.base.committed, previousReleaseId: 'fixture-b' } } }), 4);
    await refuses('damaged', undefined, /marker 9 does not follow/);
  }, WORLD_TIMEOUT_MS);

  /** A sequence that burns without committing anything, so the committed pair stays what it was. */
  const burn = async () => {
    const { intentSha256 } = await w.reserve('publish', expected.b.ref);
    await abandonPublication(w.target, w.writer, { intentSha256, requestedBy: 'fixture', reason: 'Lost runner' });
  };
  it.each<[string, { releaseId: string; hidden: boolean; before?: () => Promise<unknown> }]>([
    ['is published as new', { releaseId: 'fixture-p', hidden: false }],
    ['is published as new by an intent that hides it', { releaseId: 'fixture-p', hidden: true, before: burn }],
    ['is published as new after another release was served', {
      releaseId: 'fixture-p', hidden: false, before: async () => confirmPublication(w.target, w.writer, await w.commitB()),
    }],
    ['disappears from the next intent', { releaseId: 'fixture-c', hidden: true, before: burn }],
  ])('refuses when the prior release that a baseline left out %s', async (_label, { releaseId, hidden, before }) => {
    w = await createWorld();
    vault = { ...vault, publication: w.journal, receipts: [] };
    await protocol.admitBaseline(w.target, w.writer, { current: 'fixture-a', previous: null });
    await restoreProtectedReads(w.target, w.writer);
    await before?.();
    const intent = await w.intent('publish', { ...expected.p.ref, releaseId });
    if (hidden) intent.base.committed.previousReleaseId = null;
    // The database refuses it too.
    await expect(proposePublication(w.target, intent)).rejects.toMatchObject({ code: 'invalid' });
    const { length } = (await verifyVault(vault)).chain;
    await forgeReserve(canonicalJson(intent), 2);
    await expect(verifyVault(vault)).rejects.toMatchObject({ reason: 'damaged', message: expect.stringMatching(`marker ${length + 1} does not follow`) });
  }, WORLD_TIMEOUT_MS);

  it('follows a skipped sequence, a confirmation that a denial overtook, and its rejection', async () => {
    await recordPair();
    // The writer always takes the next sequence. The database also accepts a higher one.
    const { intentSha256 } = await proposePublication(w.target, await w.intent('publish', expected.b.ref));
    const { markerText } = (await w.journal.read(2))!;
    const draft = { ...JSON.parse(markerText) as object, kind: 'reserve', generation: 3, previousSha256: sha256String(markerText), sequence: 5, intentSha256 };
    const [{ text: controlExport }] = await w.query<{ text: string }>('SELECT activist_radar.publication_preview($1) AS text', [canonicalJson(draft)]) as [{ text: string }];
    const reserve = canonicalJson({ ...draft, controlExportSha256: sha256String(controlExport) });
    await w.journal.append(3, { markerText: reserve, controlExport });
    await w.query('SELECT activist_radar.publication_apply($1)', [reserve]);
    const reserved = { intentSha256, sequence: 5 };
    await commitFixture(w.dataDir, 'b', reserved);

    // B is denied after its confirmation was journaled and before it was applied.
    const journal = { ...w.journal, append: async (...args: Parameters<typeof w.journal.append>) => {
      await w.journal.append(...args);
      await denyRelease(w.target, 'fixture-b', 'Withdrawn');
    } };
    await expect(confirmPublication(w.target, { ...w.writer, journal }, reserved)).rejects.toMatchObject({ code: 'policy' });
    // Nobody may take back a confirmation without such a denial.
    const before = JSON.parse((await w.journal.read(3))!.controlExport) as object;
    const undo = await forge(() => ({ ...before, generation: 5, superseded: [4] }));
    await expect(verifyVault(vault)).rejects.toMatchObject({ reason: 'damaged', message: expect.stringMatching(/marker 5 does not follow/) });
    await undo();

    await reconcilePublication(w.target, w.writer);
    expect(await publicationEvidence(vault, expected.b.ref, w.query)).toBe('reserved');
    await rejectPublication(w.target, w.writer, { ...reserved, requestedBy: 'fixture', reason: 'Withdrawn' });
    const { chain } = await verifyVault(vault);
    expect(chain.map(({ marker }) => marker.kind)).toEqual(['baseline', 'restore', 'reserve', 'confirm', 'policy', 'reject']);
    const report = await restoreServed(vault, await blankDirectory());
    expect(report).toMatchObject({ current: recorded('a'), previousReleaseId: 'fixture-p', servedSequence: 0, sequenceFloor: 5, burned: [5], denied: ['fixture-b'], unknownDelivery: [] });
    expect(report.responses).toEqual(frozen('a'));
  }, WORLD_TIMEOUT_MS);

  /** The handoff is journaled first, as generation 3, and a pending denial only after it. The runner is lost in between. */
  async function handOffAndCrash() {
    const journal = { ...w.journal, append: async (...args: Parameters<typeof w.journal.append>) => {
      if (args[0] === 4) throw new Error('Simulated crash');
      await w.journal.append(...args);
    } };
    await expect(restoreProtectedReads(w.target, { ...w.writer, journal })).rejects.toThrow('Simulated crash');
  }

  it('refuses while the last marker shows a denial that is not journaled yet', async () => {
    await recordPair();
    await denyRelease(w.target, 'fixture-p', 'Withdrawn');
    await handOffAndCrash();
    await refuses('stale', undefined, /denial that no marker holds yet/);
    await reconcilePublication(w.target, w.writer);
    expect(await restoreServed(vault, await blankDirectory())).toMatchObject({ denied: ['fixture-p'], previousReleaseId: null });
  }, WORLD_TIMEOUT_MS);

  it.each<[string, (older: World) => Promise<unknown>]>([
    ['knows nothing of it', async () => undefined],
    // The same policy revision as before, but for another release.
    ['has another denial at the same revision', (older) => denyRelease(older.target, 'fixture-x', 'Local')],
  ])('refuses for good once an older database that %s took over from an unjournaled denial', async (_label, prepare) => {
    await recordPair();
    const { older, writer } = await olderCopy();
    await denyRelease(w.target, 'fixture-p', 'Withdrawn');
    await handOffAndCrash();
    await prepare(older);
    await restoreProtectedReads(older.target, writer);
    // The last marker looks settled, and nothing in the journal names P.
    const { markerText, controlExport } = (await w.journal.read(await w.journal.headGeneration()))!;
    const denied = (JSON.parse(controlExport) as { denials: Array<{ releaseId: string; revision: number }> }).denials;
    expect((JSON.parse(markerText) as { policyRevision: number }).policyRevision).toBe(denied.at(-1)?.revision ?? 0);
    expect(denied.map(({ releaseId }) => releaseId)).not.toContain('fixture-p');
    await refuses('stale', undefined, /marker 4 lost a denial/);
  }, WORLD_TIMEOUT_MS);

  it('refuses a signed marker that skips or forgets the denial seen before it', async () => {
    await recordPair();
    const denial = (revision: number, generation: number) => ({ releaseId: `fixture-x${revision}`, revision, reason: 'Withdrawn', deniedAt: '2026-12-22T00:00:00.000Z', generation });
    await forge(() => ({}), { policyRevision: 1 });
    const undo = await forge(() => ({ denials: [denial(1, 4), denial(2, 4)] }), { kind: 'policy', policyRevision: 2 });
    expect((await verifyVault(vault)).chain).toHaveLength(4);
    await undo();
    const intent = canonicalJson(await w.intent('publish', expected.b.ref));
    const reservation = { sequence: 1, intent, intentSha256: sha256String(intent), state: 'reserved' };
    for (const [claim, changes] of [
      [{ denials: [denial(2, 4)] }, { kind: 'policy', policyRevision: 2 }],
      [{ reservations: [reservation], sequenceFloor: 1 }, { kind: 'reserve', sequence: 1, intentSha256: reservation.intentSha256, policyRevision: 0 }],
    ]) {
      const takeBack = await forge(() => claim!, changes);
      await refuses('stale', undefined, /marker 4 lost a denial/);
      await takeBack();
    }
  });

  it('refuses a reservation between a handoff that saw a denial and the policy marker after it', async () => {
    await recordPair();
    await forge(() => ({}), { policyRevision: 1 });
    await forgeReserve(canonicalJson(await w.intent('publish', expected.b.ref, { policyRevision: 2 })), 1, { policyRevision: 2 });
    // Only the second denial is journaled. The one that the handoff saw is gone.
    await forge(() => ({ denials: [{ releaseId: 'fixture-x', revision: 2, reason: 'Withdrawn', deniedAt: '2026-12-22T00:00:00.000Z', generation: 5 }] }), { kind: 'policy', policyRevision: 2 });
    await refuses('stale', undefined, /marker 4 lost a denial/);
  });

  it('accepts a rejection that saw a denial, once the next marker journals it', async () => {
    await recordPair();
    const reserved = await w.commitB();
    const verifyRelease: typeof w.writer.verifyRelease = async (release) => {
      await denyRelease(w.target, 'fixture-x', 'Withdrawn');
      return w.writer.verifyRelease(release);
    };
    await rejectPublication(w.target, { ...w.writer, verifyRelease }, { ...reserved, requestedBy: 'fixture', reason: 'Not needed' });
    await refuses('stale', undefined, /denial that no marker holds yet/);
    await reconcilePublication(w.target, w.writer);
    expect(await restoreServed(vault, await blankDirectory())).toMatchObject({ denied: ['fixture-x'], burned: [1] });
  }, WORLD_TIMEOUT_MS);

  it('also refuses when the same writer repeats its handoff first, which looks the same as another database', async () => {
    await recordPair();
    await denyRelease(w.target, 'fixture-p', 'Withdrawn');
    await handOffAndCrash();
    await restoreProtectedReads(w.target, w.writer);
    await refuses('stale', undefined, /marker 4 lost a denial/);
  }, WORLD_TIMEOUT_MS);

  const pretty = (text: string) => JSON.stringify(JSON.parse(text), null, 1);
  it.each<[string, RegExp, () => Promise<unknown>]>([
    ['state', /record 1 is not canonical/i, () => edit(last(), (entry) => {
      const controlExport = pretty(entry.controlExport);
      return { ...resign(() => ({ stateSha256: sha256String(controlExport) }))(entry), controlExport };
    })],
    ['record marker', /record 1 is not canonical/i, () => edit(last(), (entry) => {
      const markerText = pretty(entry.markerText);
      return { ...entry, markerText, signature: signFixture(markerText) };
    })],
    ['publication marker', /publication marker 3 is not canonical/i, async () => {
      await forge();
      await edit(w.journal.path(3), (entry) => {
        const markerText = pretty(entry.markerText);
        return { ...entry, markerText, signature: signFixture(markerText) };
      });
    }],
  ])('refuses a correctly signed %s that is not canonical', async (label, message, damage) => {
    await recordPair();
    // Without a receipt, only the bytes themselves can show it.
    vault.receipts = [];
    await damage();
    const { publicationExport } = await held();
    if (label === 'state') await expect(requireConfirmed(vault, { publicationExport, state: pretty(state) })).rejects.toMatchObject({ reason: 'damaged' });
    await refuses('damaged', undefined, message);
  });

  it('refuses a signed record that adds a release nobody confirmed', async () => {
    await recordPair();
    await w.commitB();
    const b = await upload('b');
    const append = async (next: (state: RecoveryState) => Partial<RecoveryState>) => {
      const { markerText, controlExport } = (await vault.records.read(1))!;
      const last = JSON.parse(controlExport) as RecoveryState;
      const text = canonicalJson({ ...last, ...next(last), revision: 2 });
      await vault.records.append(2, { controlExport: text, markerText: canonicalJson({
        ...JSON.parse(markerText) as object, generation: 2, previousSha256: sha256String(markerText), stateSha256: sha256String(text),
      }) });
    };
    // Signed the same way, a decision about A is fine.
    await append(decide('approve', recorded('a')));
    expect((await verifyVault(vault)).entries).toHaveLength(2);
    await rm(vault.records.path(2));
    await append((last) => ({ releases: [...last.releases, b], ...decide('approve', b)(last) }));
    await refuses('unrelated', undefined, /fixture-b was never confirmed/);
  });

  it('keeps two different receipts for one generation, once each, and refuses', async () => {
    await recordPair();
    const [first] = receiptsOf('publication');
    vault.receipts.unshift({ ...first!, markerSha256: 'f'.repeat(64) });
    const before = [...vault.receipts];
    await acknowledge(vault, w.query);
    await acknowledge(vault, w.query);
    expect(vault.receipts).toEqual(before);
    await refuses('damaged', undefined, /not the one that was receipted/);
  });

  it('refuses a map that is not exactly the inputs of its release', async () => {
    const { manifest, checkpoint } = await stored('a');
    const other = await storeRelease(w.objects, { manifest: { ...manifest, inputs: manifest.inputs.slice(1) }, checkpoint });
    const a = await upload('a');
    // The map of a shorter manifest, first as it is, then claiming to be A's.
    await expect(recordReleases({ ...a, mapSha256: other.mapSha256 })).rejects.toMatchObject({ reason: 'damaged' });
    const put = async (value: unknown) => {
      const text = canonicalJson(value);
      await w.objects.upload(text);
      return { sha256: sha256String(text), bytes: Buffer.byteLength(text) };
    };
    const entries = manifest.inputs.map(({ path, sha256, bytes }) => ({ path, sha256, bytes, basis: 'sole' }));
    const { manifestSha256 } = releaseRef({ manifest, checkpoint });
    for (const wrong of [entries.slice(1), [...entries, entries[0]!], [...entries].reverse()]) {
      const shard = await put({ schemaVersion: 1, manifestSha256, entries: wrong });
      const { sha256: mapSha256 } = await put({ schemaVersion: 1, manifestSha256, shards: [shard] });
      await expect(recordReleases({ ...a, mapSha256 })).rejects.toMatchObject({ reason: 'damaged', message: expect.stringMatching(/exactly its inputs/) });
    }
    // Sizes are refused from the root alone, before any part is read.
    const { sha256: mapSha256 } = await put({ schemaVersion: 1, manifestSha256, shards: Array.from({ length: 16 }, () => ({ sha256: 'f'.repeat(64), bytes: MAX_SHARD_BYTES })) });
    await expect(recordReleases({ ...a, mapSha256 })).rejects.toMatchObject({ reason: 'damaged', message: expect.stringMatching(/larger than allowed/) });
    expect(await vault.records.headGeneration()).toBe(0);
  });

  it('stops reading a map part as soon as it is over its declared size', async () => {
    const uploads = vi.spyOn(w.objects, 'upload');
    for (const perShard of [0, -1, 1.5, Number.NaN]) await expect(upload('a', {}, perShard), String(perShard)).rejects.toThrow(RangeError);
    expect(uploads).not.toHaveBeenCalled();

    const a = await upload('a');
    const { shards: [shard] } = JSON.parse(await readFile(w.objects.path(a.mapSha256), 'utf8')) as { shards: Array<{ sha256: string; bytes: number }> };
    const { streamObject } = w.objects.store;
    let sent = 0;
    vi.spyOn(w.objects.store, 'streamObject').mockImplementation((key, consume, signal) => (basename(key) !== shard!.sha256
      ? streamObject.call(w.objects.store, key, consume, signal)
      : consume((async function* () {
        for (; sent < 100; sent++) yield new Uint8Array(shard!.bytes);
      })())) as never);
    await expect(recordReleases(a)).rejects.toMatchObject({ reason: 'damaged', message: expect.stringMatching(/larger than allowed/) });
    // The second chunk is one too many. No third one is asked for.
    expect(sent).toBe(1);
    expect(await vault.records.headGeneration()).toBe(0);
  });

  it('treats an outage or a missing object as neither damage nor success, and restores on retry', async () => {
    await recordPair();
    const directory = await blankDirectory();
    w.objects.outage = true;
    await expect(restoreServed(vault, directory)).rejects.toMatchObject({ name: 'R2RequestError', status: 503 });
    w.objects.outage = false;
    const object = w.objects.path(expected.a.manifest.inputs.at(-1)!.sha256);
    const bytes = await readFile(object);
    await rm(object);
    await expect(restoreServed(vault, directory)).rejects.toMatchObject({ name: 'R2RequestError', status: 404 });
    expect(await readdir(directory)).toEqual([]);
    await writeFile(object, bytes);
    expect((await restoreServed(vault, directory)).previousReleaseId).toBe('fixture-p');
    await expect(restoreServed(vault, directory)).rejects.toMatchObject({ reason: 'not empty' });
  });

  it('downloads each object of a clean restore a fixed number of times', async () => {
    const size = async (path: string) => (await stat(path)).size;
    const objectSize = (sha256: string) => size(w.objects.path(sha256));
    const total = async (names: Iterable<string>) => (await Promise.all([...names].map(objectSize))).reduce((sum, bytes) => sum + bytes, 0);
    const downloads = vi.spyOn(w.objects.store, 'streamObject');
    const journalReads = [vault.publication, vault.records].map((journal) => vi.spyOn(journal, 'read'));
    const journalHeads = [vault.publication, vault.records].map((journal) => vi.spyOn(journal, 'headGeneration'));
    const uploads = vi.spyOn(w.objects, 'upload');
    const calls = (spies: Array<{ mock: { calls: unknown[] } }>) => spies.reduce((sum, spy) => sum + spy.mock.calls.length, 0);
    /** Counts what one step costs. */
    const measure = async (step: () => Promise<unknown>) => {
      for (const spy of [downloads, uploads, ...journalReads, ...journalHeads]) spy.mockClear();
      const started = performance.now();
      await step();
      const ms = Math.round(performance.now() - started);
      const names = downloads.mock.calls.map(([key]) => basename(key));
      return { gets: names.length, getBytes: await total(names), puts: uploads.mock.calls.length, journalReads: calls(journalReads), journalHeads: calls(journalHeads), ms };
    };
    const mapOf = async ({ mapSha256 }: ReleaseRecord) => {
      const { shards } = JSON.parse(await readFile(w.objects.path(mapSha256), 'utf8')) as { shards: Array<{ sha256: string; bytes: number }> };
      return { shards: shards.length, largestShard: Math.max(...shards.map(({ bytes }) => bytes)), bytes: await total([mapSha256, ...shards.map(({ sha256 }) => sha256)]) };
    };
    const objectsOf = async (name: FixtureName) => {
      const { manifestSha256, checkpointSha256, mapSha256 } = recorded(name);
      const { shards } = JSON.parse(await readFile(w.objects.path(mapSha256), 'utf8')) as { shards: Array<{ sha256: string }> };
      return [...expected[name].manifest.inputs.map(({ sha256 }) => sha256), manifestSha256, checkpointSha256, mapSha256, ...shards.map(({ sha256 }) => sha256)];
    };

    const recording = await measure(recordPair);
    const restoring = await measure(async () => restoreServed(vault, await blankDirectory()));
    // Per release: manifest, checkpoint, map root and shard once. Then the inputs, once to verify P and once to build A.
    const inputs = (name: FixtureName) => expected[name].manifest.inputs.length;
    const fresh = [...await objectsOf('a'), ...await objectsOf('p')];
    expect(fresh).toHaveLength(8 + inputs('a') + inputs('p'));
    // Each verification reads the manifest and checkpoint back once more, as proof that they are in storage.
    const proof = (name: FixtureName) => [recorded(name).manifestSha256, recorded(name).checkpointSha256!];
    const proved = [...fresh, ...proof('p')];
    expect(restoring).toMatchObject({ gets: proved.length, getBytes: await total(proved), puts: 0, journalReads: 6, journalHeads: 6 });
    proved.push(...proof('a'));
    expect(recording).toMatchObject({ gets: proved.length, getBytes: await total(proved), puts: 8 });

    await publishAndRollBack();
    const [p, a, b] = [await objectsOf('p'), await objectsOf('a'), await objectsOf('b')];
    const steps: Record<string, { objects: number; bytes: number }> = {};
    const unique = new Set<string>();
    for (const [name, objects] of Object.entries({ p, a, b })) {
      const added = new Set(objects.filter((sha256) => !unique.has(sha256)));
      for (const sha256 of added) unique.add(sha256);
      steps[name] = { objects: added.size, bytes: await total(added) };
    }
    const entrySizes = async (journal: typeof vault.records) => Promise.all(Array.from({ length: await journal.headGeneration() }, (_, index) => size(journal.path(index + 1))));
    const afterRollback = await measure(async () => restoreServed(vault, await blankDirectory()));
    // A in full and B's manifest, checkpoint and map, which its decisions need. Every entry of both journals is read twice.
    const read = [...a, ...b.slice(inputs('b'))];
    expect(afterRollback).toMatchObject({ gets: read.length, getBytes: await total(read), puts: 0, journalReads: 2 * (8 + 4), journalHeads: 6 });
    expect(read).toHaveLength(17);
    // Sharing works: B adds only what A and P do not have.
    expect(steps.b!.objects).toBeLessThan(b.length);
    if (process.env.AR_RECOVERY_SIZES) {
      console.log(JSON.stringify({
        unique: { objects: unique.size, bytes: await total(unique) }, addedBy: steps, recording, restoring, afterRollback,
        publicationEntries: await entrySizes(vault.publication), recordEntries: await entrySizes(vault.records),
        maps: { p: await mapOf(recorded('p')), a: await mapOf(recorded('a')), b: await mapOf(recorded('b')) },
        inputs: { p: inputs('p'), a: inputs('a'), b: inputs('b') },
      }));
    }
  }, WORLD_TIMEOUT_MS);
});
