/**
 * The restore drill: guests over HTTP, outages, a rollback and lost runners, against the frozen releases.
 * The rebuild after a lost database is tested with the command, in tests/cli/publication.test.ts.
 * Single steps, rejections, denials and stale writers are covered by the other tests here and in tests/server/guest-boundary.test.ts.
 */
import { mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { exportReleaseSnapshot } from '../../src/cli/export-demo.ts';
import { collectFiles } from '../../src/cli/refresh-files.ts';
import { readCheckpoint, writeCheckpointToDb } from '../../src/cli/refresh-state.ts';
import { buildRelease, readReleaseManifest } from '../../src/db/builder.ts';
import { confirmPublication, rejectPublication, releaseRef, verifyJournal } from '../../src/db/publication.ts';
import { rollbackSnapshot } from '../../src/db/refresh-operations.ts';
import { sha256File } from '../../src/shared/hash.ts';
import type { ReleaseRef } from '../../src/shared/publication.ts';
import { hydrateManifestInputs } from '../../src/storage/r2-sync.ts';
import { createFreshReleaseVerifier } from '../../src/storage/release-verifier.ts';
import { fixtureFiles, guestMetadata, type FixtureName } from './fixture.ts';
import { createWorld, expected, serveGuests, WORLD_TIMEOUT_MS, type World } from './world.ts';

let w: World;
/** Each release the storage verifier proved, in order, and how many objects it downloaded to do so. */
let verified: Array<[releaseId: string, downloads: number]>;
const network = vi.fn<typeof fetch>();
beforeEach(async () => {
  // The existing builder tries to prune a release that is still served. The database refuses and the builder only warns.
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  network.mockReset().mockRejectedValue(new Error('No network in tests'));
  vi.stubGlobal('fetch', network);
  w = await createWorld();
  // Every writer step in this file verifies through the storage lane. Recovery below downloads and hashes on its own.
  verified = [];
  const downloads = vi.spyOn(w.objects.store, 'streamObject');
  const verify = createFreshReleaseVerifier(w.objects.store);
  w.writer.verifyRelease = async (release, downloaded) => {
    const before = downloads.mock.calls.length;
    const result = await verify(release, downloaded);
    verified.push([release.manifest.releaseId, downloads.mock.calls.length - before]);
    return result;
  };
}, WORLD_TIMEOUT_MS);
afterEach(async () => {
  expect(network).not.toHaveBeenCalled();
});

const objectsOf = (name: FixtureName) =>
  [expected[name].ref.manifestSha256, expected[name].ref.checkpointSha256, ...expected[name].manifest.inputs.map(({ sha256 }) => sha256)];
/**
 * One verification of a frozen release: its manifest, its checkpoint and each distinct input downloaded once, without what the
 * same step just downloaded to verify `before`.
 */
const proof = (name: FixtureName, before?: FixtureName): [string, number] =>
  [expected[name].ref.releaseId, new Set(objectsOf(name).filter((sha256) => !before || !objectsOf(before).includes(sha256))).size];

const notices = async () => (await w.query<{ sequence: number; new_release_id: string }>(
  "SELECT sequence, new_release_id FROM activist_radar.publication_outbox WHERE state = 'eligible' ORDER BY sequence",
)).map((row) => `${row.new_release_id}@${row.sequence}`);

/** Confirms through an object storage outage, then a lost journal acknowledgement. Nothing changes until the last retry. */
async function confirmThroughOutages(reserved: Parameters<typeof confirmPublication>[2], expectUnchanged: () => Promise<void>) {
  const confirm = () => confirmPublication(w.target, w.writer, reserved);
  const before = [await w.pairs(), await notices()];
  const expectPending = async () => {
    expect([await w.pairs(), await notices()]).toEqual(before);
    expect(await w.pending()).toMatchObject({ state: 'committed', sequence: reserved.sequence });
    expect(await w.frozen()).toBeNull();
  };
  w.objects.outage = true;
  await expect(confirm()).rejects.toMatchObject({ name: 'R2RequestError', status: 503 });
  await expectPending();
  await expectUnchanged();
  w.objects.outage = false;
  w.journal.failNextAppend('after');
  await expect(confirm()).rejects.toThrow('Simulated lost acknowledgement');
  await expectPending();

  const receipt = await confirm();
  const head = await w.journal.headGeneration();
  expect(await confirm()).toEqual(receipt);
  expect(await w.journal.headGeneration()).toBe(head);
}

/** The digests of a served release as the signed journal recorded them, outside the database. */
async function journaledRef(releaseId: string): Promise<ReleaseRef> {
  const chain = await verifyJournal(w.journal, w.writer.journalPublicKey);
  const { allows } = JSON.parse(chain.at(-1)!.controlExport) as { allows: Array<ReleaseRef & { generation: number; rowsSha256: string }> };
  const { generation: _, rowsSha256: _rows, ...ref } = allows.find((allow) => allow.releaseId === releaseId)!;
  return ref;
}

/** An empty directory outside the world. */
async function blankRunner() {
  const runner = await mkdtemp(join(tmpdir(), 'ar-runner-'));
  onTestFinished(() => rm(runner, { recursive: true, force: true }));
  return runner;
}

/**
 * Rebuilds one release on a blank runner, in that runner's own scratch database. `trusted` must come from outside the
 * surviving database, which only supplies the manifest and checkpoint and is never written.
 */
async function recoverRelease(runner: string, trusted: ReleaseRef) {
  const { releasesDir } = w.target;
  const manifest = (await readReleaseManifest(releasesDir, trusted.releaseId))!;
  const checkpoint = (await readCheckpoint(join(releasesDir, trusted.releaseId)))!;
  expect(releaseRef({ manifest, checkpoint })).toEqual(trusted);

  const paths = manifest.inputs.map(({ path }) => path).sort();
  expect(await hydrateManifestInputs(w.objects.store, runner, manifest)).toEqual({ downloaded: paths, skipped: [] });
  // Every file on the runner, so an extra one counts too.
  const files = (await Promise.all(['raw', 'cache', 'config'].map((root) => collectFiles(runner, root)))).flat();
  expect(new Map(await Promise.all(files.map(async (path) => [path, await sha256File(join(runner, path))] as const))))
    .toEqual(new Map(manifest.inputs.map(({ path, sha256 }) => [path, sha256])));

  const fromManifestPath = join(runner, 'recovered-manifest.json');
  await writeFile(fromManifestPath, JSON.stringify(manifest));
  const rebuilt = await buildRelease({
    dataDir: runner, fromManifestPath, releaseId: manifest.releaseId, builtAt: manifest.builtAt, activeAiProfile: manifest.activeAiProfile,
    onBeforeCommit: (conn) => writeCheckpointToDb(conn, manifest.releaseId, checkpoint),
  });
  expect(releaseRef({ manifest: rebuilt, checkpoint: await readCheckpoint(join(runner, 'releases', manifest.releaseId)) })).toEqual(trusted);
  return exportReleaseSnapshot(runner, join(runner, 'export.json'));
}

/**
 * Loses the runner, then rebuilds a served release on another one from the journal, the database and stored objects. The new
 * runner takes over with only the inputs it recovered, so the next build depends on them.
 */
async function loseRunnerAndRecover(name: FixtureName) {
  await w.discardRunner();
  expect([await readdir(w.dataDir), await readdir(w.target.releasesDir)]).toEqual([['releases'], ['pglite']]);
  const before = [await w.pairs(), await notices(), await w.journal.headGeneration()];
  const { manifest, ref, responses } = expected[name];
  const trusted = await journaledRef(ref.releaseId);
  expect(trusted).toEqual(ref);
  const runner = await blankRunner();
  expect(await recoverRelease(runner, trusted)).toEqual({ ...guestMetadata(manifest, null), ...responses as object });
  expect([await w.pairs(), await notices(), await w.journal.headGeneration()]).toEqual(before);
  for (const root of ['raw', 'cache', 'config']) await rename(join(runner, root), join(w.dataDir, root));
}

it('rebuilds A, publishes B from it, rebuilds B, rolls back and rebuilds A, while guests only ever see a confirmed release', async () => {
  await w.admit();
  // Admission, then the opening of protected reads.
  expect(verified.splice(0)).toEqual([proof('a'), proof('p', 'a'), proof('a'), proof('p', 'a')]);
  const { expectGuests } = await serveGuests(w.target);
  await expectGuests('a', 'p', 0);
  await loseRunnerAndRecover('a');
  await expectGuests('a', 'p', 0);

  // B's fixture only adds files. The rest of its reserved manifest must come from the recovered A, or the commit is refused.
  const recovered = expected.a.manifest.inputs.map(({ path }) => path);
  expect([...fixtureFiles('b').keys()].filter((path) => recovered.includes(path))).toEqual([]);
  const publication = await w.commitB();
  // Reservation: the candidate, then the release it would displace.
  expect(verified.splice(0)).toEqual([proof('b'), proof('a', 'b')]);
  await confirmThroughOutages(publication, () => expectGuests('a', 'p', 0));
  // The outage proved nothing. The retry after the lost acknowledgement finds the signed marker, so it verifies nothing.
  expect(verified.splice(0)).toEqual([proof('b')]);
  await expectGuests('b', 'a', 1);
  expect(await notices()).toEqual(['fixture-b@1']);
  await loseRunnerAndRecover('b');

  const reservation = await w.reserve('rollback', expected.a.ref);
  expect(verified.splice(0)).toEqual([proof('a')]);
  expect(await rollbackSnapshot({
    dataDir: w.dataDir, expectedCurrent: 'fixture-b', targetReleaseId: 'fixture-a', reservation, verifyTarget: w.writer.verifyRelease,
  })).toMatchObject({ status: 'rolled_back' });
  // The rollback proves its target again before it moves the pointer.
  expect(verified.splice(0)).toEqual([proof('a')]);
  await confirmThroughOutages(reservation, () => expectGuests('b', 'a', 1));
  expect(verified.splice(0)).toEqual([proof('a')]);
  await expectGuests('a', null, 2);
  expect(await notices()).toEqual(['fixture-b@1', 'fixture-a@2']);
  await loseRunnerAndRecover('a');
  await expectGuests('a', null, 2);
}, WORLD_TIMEOUT_MS);

it.each(['manifestSha256', 'checkpointSha256'] as const)('confirms nothing while the backup has no object for %s', async (digest) => {
  await w.admit();
  const publication = await w.commitB();
  const path = w.objects.path(expected.b.ref[digest]!);
  await rename(path, `${path}.away`);
  const before = [await w.pairs(), await w.journal.headGeneration()];
  await expect(confirmPublication(w.target, w.writer, publication)).rejects.toMatchObject({ name: 'R2RequestError', status: 404 });
  expect([await w.pairs(), await w.journal.headGeneration()]).toEqual(before);
  expect([await w.guests(), await w.frozen(), await notices()]).toEqual([['fixture-a', 'fixture-p', 0], null, []]);
  await rename(`${path}.away`, path);
  await confirmPublication(w.target, w.writer, publication);
  expect(await w.guests()).toEqual(['fixture-b', 'fixture-a', 1]);
}, WORLD_TIMEOUT_MS);

/** Damages an object without changing its size. */
async function corrupt(sha256: string) {
  const path = w.objects.path(sha256);
  const bytes = await readFile(path);
  bytes[0]! ^= 1;
  await writeFile(path, bytes);
}

it('treats a corrupt object as damage, not as an outage', async () => {
  const [shared] = expected.a.manifest.inputs;
  await corrupt(shared!.sha256);
  await expect(w.admit()).rejects.toMatchObject({ code: 'invalid' });
  expect([(await w.pairs()).served, await w.journal.headGeneration()]).toEqual([null, 0]);
  await corrupt(shared!.sha256); // Undoes it.
  await w.admit();

  const publication = await w.commitB();
  const before = [await w.pairs(), await w.journal.headGeneration()];
  const inA = new Set(expected.a.manifest.inputs.map(({ sha256 }) => sha256));
  await corrupt(expected.b.manifest.inputs.find(({ sha256 }) => !inA.has(sha256))!.sha256);
  await expect(confirmPublication(w.target, w.writer, publication)).rejects.toMatchObject({ code: 'invalid' });
  expect([await w.pairs(), await w.journal.headGeneration(), await notices()]).toEqual([...before, []]);
  expect(await w.guests()).toEqual(['fixture-a', 'fixture-p', 0]);

  // The same in the release guests already read: its rows are right, only its backup is not. So it stops the step, and nothing else.
  await corrupt(shared!.sha256);
  const reject = () => rejectPublication(w.target, w.writer, { ...publication, requestedBy: 'fixture', reason: 'corrupt candidate' });
  await expect(reject()).rejects.toMatchObject({ code: 'invalid', message: expect.stringContaining(shared!.sha256) });
  expect([await w.guests(), await w.frozen()]).toEqual([['fixture-a', 'fixture-p', 0], null]);
  await corrupt(shared!.sha256);
  await reject();
}, WORLD_TIMEOUT_MS);

it.each<[string, RegExp, () => Promise<unknown>]>([
  ['manifest', /deeply equal/, () => w.query(`UPDATE activist_radar.releases SET manifest_json = jsonb_set(manifest_json::JSONB, '{stats,filingCount}', '4') WHERE release_id = 'fixture-a'`)],
  ['checkpoint', /deeply equal/, () => w.query(`UPDATE activist_radar.release_checkpoints SET checkpoint_json = jsonb_set(checkpoint_json::JSONB, '{firstDate}', '"2020-01-01"') WHERE release_id = 'fixture-a'`)],
  ['object of the same size', /does not match the manifest/, () => corrupt(expected.a.manifest.inputs[0]!.sha256)],
])('builds nothing from a changed %s', async (_label, problem, tamper) => {
  await tamper();
  await w.discardRunner();
  const before = await w.pairs();
  const runner = await blankRunner();
  await expect(recoverRelease(runner, expected.a.ref)).rejects.toThrow(problem);
  expect(await readdir(runner)).not.toContain('releases');
  expect(await w.pairs()).toEqual(before);
});
