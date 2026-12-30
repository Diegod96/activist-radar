import { readFile, rm, writeFile } from 'node:fs/promises';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  admitBaseline, confirmPublication, denyRelease, proposePublication, reconcilePublication, restoreProtectedReads, withdrawRelease,
} from '../../src/db/publication.ts';
import { rollbackSnapshot } from '../../src/db/refresh-operations.ts';
import { canonicalJson } from '../../src/shared/hash.ts';
import { signFixture } from './fakes.ts';
import { commitFixture } from './fixture.ts';
import { createWorld, expected, RESTORE_ID, WORLD_TIMEOUT_MS, type World } from './world.ts';

const LEGACY = 'fixture-a/fixture-p';

let w: World;
beforeEach(async () => {
  // The existing builder tries to prune a release that is still served. The database refuses and the builder only warns.
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  w = await createWorld();
}, WORLD_TIMEOUT_MS);

describe('restoring an older database', () => {
  const NEW_ID = '2'.repeat(32);
  let older: World;
  let olderWriter: World['writer'];
  beforeEach(async () => {
    await w.admit();
    // Applying the same markers gives a second database in the same state, like a backup taken now.
    older = await createWorld();
    olderWriter = { ...older.writer, journal: w.journal, receipts: w.receipts, restoreId: NEW_ID };
    for (const generation of [1, 2]) {
      await older.query('SELECT activist_radar.publication_apply($1)', [(await w.journal.read(generation))!.markerText]);
    }
    await older.query('SELECT activist_radar.publication_open_reads($1)', [RESTORE_ID]);
    expect(await older.guests()).toEqual(['fixture-a', 'fixture-p', 0]);
  }, WORLD_TIMEOUT_MS);

  const denials = (world: World) => world.query('SELECT release_id, revision, reason, denied_at, generation FROM activist_radar.release_denials ORDER BY revision');

  it('stays closed to readers with a new restore ID, then brings back denials before it serves', async () => {
    await denyRelease(w.target, 'fixture-p', 'Withdrawn');
    await reconcilePublication(w.target, w.writer);
    expect(await older.guests(NEW_ID)).toBeNull();
    await restoreProtectedReads(older.target, olderWriter);
    expect(await older.guests(NEW_ID)).toEqual(['fixture-a', null, 0]);
    expect(await older.guests(RESTORE_ID)).toBeNull();
    expect(await denials(older)).toEqual(await denials(w));
    expect(await older.frozen()).toBeNull();
  });

  it.each<[string, () => Promise<unknown>]>([
    ['the restore gate', () => restoreProtectedReads(older.target, olderWriter)],
    ['a refused writer step', () => expect(reconcilePublication(older.target, olderWriter)).rejects.toMatchObject({ code: 'blocked' })],
    ['a writer step with the old restore ID', () => reconcilePublication(older.target, { ...olderWriter, restoreId: RESTORE_ID })],
  ])('never serves a withdrawn current release again after %s', async (_label, step) => {
    await denyRelease(w.target, 'fixture-a', 'Withdrawn');
    await reconcilePublication(w.target, w.writer);
    await step();
    expect([await older.guests(NEW_ID), await older.guests(RESTORE_ID)]).toEqual([null, null]);
  });

  it('keeps a denial made on the older copy, above the journaled ones', async () => {
    await denyRelease(w.target, 'fixture-p', 'Withdrawn');
    await reconcilePublication(w.target, w.writer);
    await denyRelease(older.target, 'fixture-x', 'Local');
    await restoreProtectedReads(older.target, olderWriter);
    const [journaled, local] = await denials(older);
    expect(journaled).toMatchObject({ release_id: 'fixture-p', revision: 1 });
    expect(local).toMatchObject({ release_id: 'fixture-x', reason: 'Local', generation: await w.journal.headGeneration() });
    expect(await older.guests(NEW_ID)).toEqual(['fixture-a', null, 0]);
  });

  it('never serves a durably withdrawn release again, even if its database is lost right after the receipt', async () => {
    const receipt = await withdrawRelease(w.target, w.writer, 'fixture-a', 'Withdrawn');
    expect(receipt).toMatchObject({ durable: true, releaseId: 'fixture-a', revision: 1, generation: 3 });
    // `w` is lost here. Nothing touches it again.
    await restoreProtectedReads(older.target, olderWriter);
    expect([await older.guests(NEW_ID), await older.guests(RESTORE_ID)]).toEqual([null, null]);
    expect(await withdrawRelease(older.target, olderWriter, 'fixture-a', 'Again')).toEqual(receipt);
  });

  it.each<[string, () => Promise<unknown>]>([
    ['lost its last entry', () => rm(w.journal.path(3))],
    ['has another entry in its place', async () => {
      const { markerText, ...entry } = (await w.journal.read(3))!;
      const other = canonicalJson({ ...JSON.parse(markerText) as object, at: '2026-12-01T00:00:00.000Z' });
      await writeFile(w.journal.path(3), JSON.stringify({ ...entry, markerText: other, signature: signFixture(other) }));
    }],
  ])('stays closed when the journal of a durable withdrawal %s', async (_label, damage) => {
    await withdrawRelease(w.target, w.writer, 'fixture-a', 'Withdrawn');
    await damage();
    // `w` is lost here. The journal is complete and correctly signed as far as it goes.
    await expect(restoreProtectedReads(older.target, olderWriter)).rejects.toMatchObject({ code: 'conflict', message: expect.stringMatching(/receipt/) });
    expect([await older.guests(NEW_ID), await older.guests(RESTORE_ID)]).toEqual([null, null]);
    expect(await older.frozen()).not.toBeNull();
  });

  it('closes an older copy that a writer step reaches after the journal lost what was acknowledged', async () => {
    await withdrawRelease(w.target, w.writer, 'fixture-a', 'Withdrawn');
    await rm(w.journal.path(3));
    await expect(reconcilePublication(older.target, { ...olderWriter, restoreId: RESTORE_ID })).rejects.toMatchObject({ code: 'conflict' });
    expect(await older.guests()).toBeNull();
    // The source has the withdrawal, so it goes on serving what it did.
    await expect(reconcilePublication(w.target, w.writer)).rejects.toMatchObject({ code: 'conflict' });
    expect([await w.guests(), await w.frozen()]).toEqual([null, expect.any(String)]);
    expect(await w.query("SELECT 1 FROM activist_radar.publication_control WHERE restore_id IS NOT NULL")).toHaveLength(1);
  });

  it('finishes and acknowledges a withdrawal whose step died before its receipt, and until then it was not durable', async () => {
    w.receipts.failNextRecord();
    await expect(withdrawRelease(w.target, w.writer, 'fixture-a', 'Withdrawn')).rejects.toThrow('Simulated receipt outage');
    expect([await w.journal.headGeneration(), await w.receipts.read()]).toEqual([3, { generation: 2, markerSha256: expect.any(String) }]);
    // Written, but the database did not go ahead of its receipt.
    expect(await w.query('SELECT max(generation) AS head FROM activist_radar.publication_markers')).toEqual([{ head: 2 }]);
    const receipt = await withdrawRelease(w.target, w.writer, 'fixture-a', 'Withdrawn');
    expect(receipt).toMatchObject({ durable: true, generation: 3 });
    expect(await w.receipts.read()).toEqual({ generation: 3, markerSha256: receipt.markerSha256 });
  });

  it('lets a restore go on without an entry that nobody was told about', async () => {
    w.receipts.failNextRecord();
    await expect(withdrawRelease(w.target, w.writer, 'fixture-a', 'Withdrawn')).rejects.toThrow('Simulated receipt outage');
    await rm(w.journal.path(3));
    await restoreProtectedReads(older.target, olderWriter);
    expect(await older.guests(NEW_ID)).toEqual(['fixture-a', 'fixture-p', 0]);
  });

  it('stops without freezing or closing anything when the receipt itself is lost', async () => {
    await w.receipts.lose();
    await expect(reconcilePublication(w.target, w.writer)).rejects.toMatchObject({ code: 'blocked', message: expect.stringMatching(/receipt/) });
    expect([await w.guests(), await w.frozen(), await w.receipts.read()]).toEqual([['fixture-a', 'fixture-p', 0], null, null]);
  });

  it('reports a durable withdrawal only once the journal holds it, while reads close at once', async () => {
    w.journal.failNextAppend('before');
    await expect(withdrawRelease(w.target, w.writer, 'fixture-a', 'Withdrawn')).rejects.toThrow('Simulated journal outage');
    expect(await w.guests()).toBeNull();
    expect(await w.journal.headGeneration()).toBe(2);
    w.journal.failNextAppend('after');
    await expect(withdrawRelease(w.target, w.writer, 'fixture-a', 'Withdrawn')).rejects.toThrow('Simulated lost acknowledgement');
    expect(await withdrawRelease(w.target, w.writer, 'fixture-a', 'Withdrawn')).toMatchObject({ durable: true, generation: 3 });
    expect(await w.journal.headGeneration()).toBe(3);
  });

  it('stays closed when the source journals a withdrawal during verification, then honors it on the next run', async () => {
    let withdrawn: unknown;
    const verifyRelease: typeof olderWriter.verifyRelease = async (release) => {
      withdrawn ??= await withdrawRelease(w.target, w.writer, 'fixture-a', 'Withdrawn');
      return olderWriter.verifyRelease(release);
    };
    await expect(restoreProtectedReads(older.target, { ...olderWriter, verifyRelease })).rejects.toMatchObject({ code: 'blocked', message: expect.stringMatching(/journal moved/) });
    expect(withdrawn).toMatchObject({ durable: true });
    expect([await older.guests(NEW_ID), await older.guests(RESTORE_ID), await older.frozen()]).toEqual([null, null, null]);
    await restoreProtectedReads(older.target, olderWriter);
    expect(await older.guests(NEW_ID)).toBeNull();
  });

  it('loses the handoff to a withdrawal that lands after the last check', async () => {
    const { append } = w.journal;
    const journal = { ...w.journal, append: async (...args: Parameters<typeof append>) => {
      await withdrawRelease(w.target, w.writer, 'fixture-p', 'Withdrawn');
      return append(...args);
    } };
    await expect(restoreProtectedReads(older.target, { ...olderWriter, journal })).rejects.toMatchObject({ code: 'EEXIST' });
    expect([await older.guests(NEW_ID), await older.guests(RESTORE_ID)]).toEqual([null, null]);
    await restoreProtectedReads(older.target, olderWriter);
    expect(await older.guests(NEW_ID)).toEqual(['fixture-a', null, 0]);
  });

  it('shuts the source out after the handoff, so it cannot report a durable withdrawal that the copy missed', async () => {
    expect(await restoreProtectedReads(older.target, olderWriter)).toMatchObject({ kind: 'restore', generation: 3 });
    await expect(withdrawRelease(w.target, w.writer, 'fixture-a', 'Withdrawn')).rejects.toMatchObject({ code: 'blocked', message: expect.stringMatching(/does not own the journal/) });
    expect(await w.guests()).toBeNull();
    await expect(proposePublication(w.target, await w.intent('publish', expected.b.ref))).rejects.toMatchObject({ code: 'blocked' });
    expect(await older.guests(NEW_ID)).toEqual(['fixture-a', 'fixture-p', 0]);
    expect(await withdrawRelease(older.target, olderWriter, 'fixture-a', 'Withdrawn')).toMatchObject({ durable: true, generation: 4 });
  });

  it.each(['before', 'after'])('keeps a deposed source out of the journal when its own restore fails, with a denial made %s it', async (when) => {
    await restoreProtectedReads(older.target, olderWriter);
    if (when === 'before') await denyRelease(w.target, 'fixture-p', 'Local');
    const object = w.objects.path(expected.a.manifest.inputs[0]!.sha256);
    const bytes = await readFile(object);
    await rm(object);
    const THIRD_ID = '3'.repeat(32);
    const third = { ...w.writer, restoreId: THIRD_ID };
    await expect(restoreProtectedReads(w.target, third)).rejects.toThrow(/ENOENT/);

    // It has caught up with the handoff, but still owns nothing.
    await expect(withdrawRelease(w.target, third, 'fixture-p', 'Local')).rejects.toMatchObject({ code: 'blocked' });
    await expect(reconcilePublication(w.target, third)).rejects.toMatchObject({ code: 'blocked' });
    expect(await w.journal.headGeneration()).toBe(3);
    expect(await denials(w)).toMatchObject([{ release_id: 'fixture-p', generation: null }]);
    expect([await w.guests(THIRD_ID), await w.frozen()]).toEqual([null, null]);
    expect(await older.guests(NEW_ID)).toEqual(['fixture-a', 'fixture-p', 0]);

    await writeFile(object, bytes);
    expect(await restoreProtectedReads(w.target, third)).toMatchObject({ kind: 'restore', generation: 4 });
    expect(await w.guests(THIRD_ID)).toEqual(['fixture-a', null, 0]);
    expect(await w.journal.headGeneration()).toBe(5);
    expect(await withdrawRelease(w.target, third, 'fixture-p', 'Again')).toMatchObject({ durable: true, generation: 5 });
    await expect(reconcilePublication(older.target, olderWriter)).rejects.toMatchObject({ code: 'blocked' });
  });

  it('opens without the denied release when only journaling the local denial fails, and the next step journals it', async () => {
    await denyRelease(older.target, 'fixture-p', 'Local');
    const { append } = w.journal;
    const journal = { ...w.journal, append: async (...args: Parameters<typeof append>) => {
      await append(...args);
      w.journal.failNextAppend('before');
    } };
    await expect(restoreProtectedReads(older.target, { ...olderWriter, journal })).rejects.toThrow('Simulated journal outage');
    expect(await older.guests(NEW_ID)).toEqual(['fixture-a', null, 0]);
    expect(await denials(older)).toMatchObject([{ generation: null }]);
    await reconcilePublication(older.target, olderWriter);
    expect(await denials(older)).toMatchObject([{ generation: 4 }]);
  });

  it.each([
    ['reason and time', 'Local', '2026-12-01T00:00:00.000Z'],
    ['time only', 'Withdrawn', '2026-12-01T00:00:00.000Z'],
  ])('takes the signed denial when this copy denied the same release at the same revision with another %s', async (_label, reason, deniedAt) => {
    await denyRelease(older.target, 'fixture-p', reason);
    await older.query('UPDATE activist_radar.release_denials SET denied_at = $1', [deniedAt]);
    await denyRelease(older.target, 'fixture-x', 'Local only');
    await withdrawRelease(w.target, w.writer, 'fixture-p', 'Withdrawn');
    const [signed] = await denials(w);
    expect(await denials(older)).toMatchObject([{ release_id: 'fixture-p', revision: signed!.revision, denied_at: deniedAt }, {}]);

    await restoreProtectedReads(older.target, olderWriter);
    const [imported, local] = await denials(older);
    expect(imported).toEqual(signed);
    expect(local).toMatchObject({ release_id: 'fixture-x', reason: 'Local only', generation: await w.journal.headGeneration() });
    expect(local!.revision).toBeGreaterThan(signed!.revision as number);
    expect(await older.frozen()).toBeNull();
    expect(await older.guests(NEW_ID)).toEqual(['fixture-a', null, 0]);
  });

  it('refuses a journaled denial that was changed here, instead of rewriting it', async () => {
    await withdrawRelease(w.target, w.writer, 'fixture-p', 'Withdrawn');
    await w.query("UPDATE activist_radar.release_denials SET reason = 'Changed'");
    await expect(reconcilePublication(w.target, w.writer)).rejects.toMatchObject({ code: 'conflict' });
    expect(await denials(w)).toMatchObject([{ reason: 'Changed', generation: 3 }]);
    expect(await w.guests()).toBeNull();
    expect(await w.frozen()).not.toBeNull();
  });

  it('stays closed when a handoff stops halfway, until the restore runs again', async () => {
    w.journal.failNextAppend('after');
    await expect(restoreProtectedReads(older.target, olderWriter)).rejects.toThrow('Simulated lost acknowledgement');
    await expect(reconcilePublication(older.target, olderWriter)).rejects.toMatchObject({ code: 'blocked' });
    expect(await older.guests(NEW_ID)).toBeNull();
    await restoreProtectedReads(older.target, olderWriter);
    expect(await older.guests(NEW_ID)).toEqual(['fixture-a', 'fixture-p', 0]);
  });

  it.each([
    ['its restore catches up', false, () => restoreProtectedReads(older.target, olderWriter)],
    ['its restore meets a denial of its own', true, () => restoreProtectedReads(older.target, olderWriter)],
    ['a repeated admission meets a denial of its own', true, () => admitBaseline(older.target, olderWriter, { current: 'fixture-a', previous: 'fixture-p' })],
  ])('never reverses a confirmation that the copy missed when %s', async (_label, denies, step) => {
    // Bring the copy to the moment after B commits, before the source confirms it.
    const reserved = await w.reserve('publish', expected.b.ref);
    const [slot] = await w.query('SELECT intent_text FROM activist_radar.publication_slot');
    await older.query('SELECT activist_radar.publication_propose($1)', [slot!.intent_text]);
    await older.query('SELECT activist_radar.publication_apply($1)', [(await w.journal.read(3))!.markerText]);
    for (const world of [w, older]) await commitFixture(world.dataDir, 'b', reserved);
    await confirmPublication(w.target, w.writer, reserved);
    if (denies) await denyRelease(older.target, 'fixture-x', 'Unrelated');

    if (denies) {
      await expect(step()).rejects.toMatchObject({ code: 'conflict' });
      expect(await older.frozen()).toMatch(/contradicts the confirmation/);
      expect([await older.guests(NEW_ID), await older.guests(RESTORE_ID)]).toEqual([null, null]);
      expect(await older.query('SELECT max(generation) AS generation FROM activist_radar.publication_markers')).toEqual([{ generation: 3 }]);
      expect(await w.journal.headGeneration()).toBe(4);
      await reconcilePublication(w.target, w.writer);
      expect(await w.guests()).toEqual(['fixture-b', 'fixture-a', 1]);
    } else {
      await step();
      expect(await older.guests(NEW_ID)).toEqual(['fixture-b', 'fixture-a', 1]);
    }
    const winner = denies ? w : older;
    expect(await winner.query('SELECT sequence, state FROM activist_radar.publication_outbox')).toEqual([{ sequence: 1, state: 'eligible' }]);
  });

  it('journals nothing from an untouched copy until its own restore', async () => {
    await denyRelease(older.target, 'fixture-p', 'Local');
    await expect(withdrawRelease(older.target, olderWriter, 'fixture-p', 'Local')).rejects.toMatchObject({ code: 'blocked' });
    await expect(reconcilePublication(older.target, olderWriter)).rejects.toMatchObject({ code: 'blocked' });
    expect(await w.journal.headGeneration()).toBe(2);
    expect(await denials(older)).toMatchObject([{ generation: null }]);
    expect(await w.guests()).toEqual(['fixture-a', 'fixture-p', 0]);
    await restoreProtectedReads(older.target, olderWriter);
    expect(await withdrawRelease(older.target, olderWriter, 'fixture-p', 'Local')).toMatchObject({ durable: true, generation: 4 });
  });

  it('refuses a job with the wrong restore ID without closing a healthy database', async () => {
    const wrong = { ...w.writer, restoreId: NEW_ID };
    await expect(reconcilePublication(w.target, wrong)).rejects.toMatchObject({ code: 'blocked' });
    await expect(reconcilePublication(w.target, { ...w.writer, restoreId: '' })).rejects.toThrow();
    expect(await w.guests()).toEqual(['fixture-a', 'fixture-p', 0]);
    await reconcilePublication(w.target, w.writer);
  });

  it('closes reads when a journaled denial was moved to another release', async () => {
    await withdrawRelease(w.target, w.writer, 'fixture-a', 'Withdrawn');
    await w.query("UPDATE activist_radar.release_denials SET release_id = 'fixture-x' WHERE revision = 1");
    await expect(reconcilePublication(w.target, w.writer)).rejects.toMatchObject({ code: 'conflict' });
    expect(await w.frozen()).not.toBeNull();
    expect(await w.query('SELECT * FROM activist_radar.guest_releases($1)', [RESTORE_ID])).toEqual([]);
  });

  it('closes and freezes a copy too old to catch up, after importing its denials', async () => {
    await confirmPublication(w.target, w.writer, await w.commitB());
    await denyRelease(w.target, 'fixture-p', 'Withdrawn');
    await reconcilePublication(w.target, w.writer);
    await expect(reconcilePublication(older.target, { ...olderWriter, restoreId: RESTORE_ID })).rejects.toMatchObject({ code: 'conflict' });
    expect(await older.guests()).toBeNull();
    expect(await denials(older)).toMatchObject([{ release_id: 'fixture-p' }]);
    await expect(restoreProtectedReads(older.target, olderWriter)).rejects.toMatchObject({ code: 'conflict' });
    expect(await older.guests(NEW_ID)).toBeNull();
    expect(await w.guests()).toEqual(['fixture-b', 'fixture-a', 1]);
  });

  it('stays closed when a served release cannot be read back, and opens on retry', async () => {
    const { sha256 } = expected.a.manifest.inputs[0]!;
    const bytes = await readFile(older.objects.path(sha256));
    await rm(older.objects.path(sha256));
    await expect(restoreProtectedReads(older.target, olderWriter)).rejects.toThrow(/ENOENT/);
    expect([await older.guests(NEW_ID), await older.guests(RESTORE_ID)]).toEqual([null, null]);
    await writeFile(older.objects.path(sha256), bytes);
    await restoreProtectedReads(older.target, olderWriter);
    expect(await older.guests(NEW_ID)).toEqual(['fixture-a', 'fixture-p', 0]);
  });
});

describe('no way back to legacy', () => {
  const closed = async () => {
    expect(await w.frozen()).not.toBeNull();
    expect([await w.guests(), await w.legacyGuests()]).toEqual([null, null]);
    await expect(commitFixture(w.dataDir, 'b')).rejects.toMatchObject({ code: 'blocked' });
    expect((await rollbackSnapshot({ dataDir: w.dataDir, expectedCurrent: 'fixture-a', targetReleaseId: 'fixture-p' })).status).toBe('failed');
    expect((await w.pairs()).committed).toBe(LEGACY);
  };

  it.each([
    "UPDATE activist_radar.publication_control SET mode = 'legacy'",
    "UPDATE activist_radar.publication_control SET environment = 'other'",
    'UPDATE activist_radar.publication_control SET sequence_floor = 0',
    'DELETE FROM activist_radar.publication_control',
    'TRUNCATE activist_radar.publication_control',
  ])('refuses %s, so a pending slot and a denial still hold', async (statement) => {
    await w.admit();
    await w.commitB();
    await denyRelease(w.target, 'fixture-a', 'Withdrawn');
    await expect(w.query(statement)).rejects.toMatchObject({ code: 'AR001' });
    await w.db.ensureSchema();
    expect(await w.guests()).toBeNull();
    expect(await w.pending()).toMatchObject({ state: 'committed' });
    await expect(w.movePointer('fixture-a')).rejects.toMatchObject({ code: 'AR001' });
  });

  it('closes reads and commits when a database lost the protected state its journal records', async () => {
    const protectedWorld = await createWorld();
    await protectedWorld.admit();
    await protectedWorld.reserve('publish', expected.b.ref);
    // `w` is still legacy, like a database restored from before admission.
    await expect(reconcilePublication(w.target, { ...w.writer, journal: protectedWorld.journal, receipts: protectedWorld.receipts })).rejects.toMatchObject({ code: 'conflict' });
    await closed();
  });

  it('closes reads and commits when a journaled baseline no longer fits the database', async () => {
    w.journal.failNextAppend('after');
    await expect(w.admit()).rejects.toThrow('Simulated lost acknowledgement');
    await w.movePointer('fixture-p');
    await expect(reconcilePublication(w.target, w.writer)).rejects.toMatchObject({ code: 'conflict' });
    expect(await w.frozen()).not.toBeNull();
    expect([await w.guests(), await w.legacyGuests()]).toEqual([null, null]);
    await expect(commitFixture(w.dataDir, 'b')).rejects.toMatchObject({ code: 'blocked' });
  });
});
