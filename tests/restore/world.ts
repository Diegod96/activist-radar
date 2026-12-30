/** One disposable runner for protocol tests: releases P and A committed locally, their objects uploaded, an empty fake journal. */
import { randomBytes } from 'node:crypto';
import { constants, rmSync } from 'node:fs';
import { cp, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished } from 'vitest';
import { releasesDirFor } from '../../src/db/builder.ts';
import { openDatabase, PGLITE_DIR_NAME } from '../../src/db/pg-client.ts';
import {
  admitBaseline, LOCAL_FIXTURE_ENVIRONMENT, proposePublication, readGuestReleases, readPendingPublication, readPolicyRevision,
  readPublicationBase, readUnprotectedLegacyReleases, reservePublication, restoreProtectedReads,
  type PublicationTarget, type PublicationWriter,
} from '../../src/db/publication.ts';
import { SnapshotManager } from '../../src/db/snapshot-manager.ts';
import { createApp } from '../../src/server/app.ts';
import type { ReleaseManifest } from '../../src/shared/contracts.ts';
import type { DemoSnapshotPayload } from '../../src/shared/demo-contract.ts';
import type { GuestReleases, PublicationIntent, ReleaseRef } from '../../src/shared/publication.ts';
import { uploadReleaseDocuments } from '../../src/storage/r2-sync.ts';
import { createFakeJournal, createFakeObjects, createFakeReceipts, FIXTURE_PUBLIC_KEY } from './fakes.ts';
import { commitFixture, EXPECTED_FILE, fixture, fixtureFiles, guestMetadata, writeFixtureFiles, type FixtureName } from './fixture.ts';

export const expected = JSON.parse(await readFile(EXPECTED_FILE, 'utf8')) as Record<FixtureName, { ref: ReleaseRef; manifest: ReleaseManifest; responses: unknown }>;
/** B as `prepareCandidate` must return it, before any of its rows exist. */
export const candidateB = { manifest: expected.b.manifest, checkpoint: fixture.releases.b.checkpoint };

/** The restore ID that readers and the writer of a fixture database are configured with. */
export const RESTORE_ID = '1'.repeat(32);

/** The first world in a file also builds two releases, which a busy machine cannot do in the default 10 seconds. */
export const WORLD_TIMEOUT_MS = 60_000;

let template: Promise<string> | undefined;
function templateDir(): Promise<string> {
  return template ??= (async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ar-world-template-'));
    process.once('exit', () => { rmSync(dir, { recursive: true, force: true }); });
    await commitFixture(dir, 'p');
    await commitFixture(dir, 'a');
    return dir;
  })();
}

const summary = (releases: GuestReleases | null) =>
  releases && [releases.current.releaseId, releases.previous?.releaseId ?? null, releases.current.servedSequence];

/** `databaseUrl` names a database that already holds P and A. Without it, the world gets its own embedded one. */
export async function createWorld({ databaseUrl }: { databaseUrl?: string } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'ar-world-'));
  const dataDir = join(root, 'data');
  // Clones the ~1,000 database files where the filesystem can.
  if (databaseUrl === undefined) await cp(await templateDir(), dataDir, { recursive: true, mode: constants.COPYFILE_FICLONE });
  else for (const name of ['p', 'a'] as const) await writeFixtureFiles(dataDir, name);
  const target: PublicationTarget = { releasesDir: releasesDirFor(dataDir), databaseUrl };
  // Keeps the embedded database open, so each step does not start it again.
  const db = await openDatabase(target);
  onTestFinished(async () => {
    await db.close();
    await rm(root, { recursive: true, force: true });
  });
  const objects = await createFakeObjects(join(root, 'objects'));
  for (const name of ['p', 'a', 'b'] as const) {
    for (const content of fixtureFiles(name).values()) await objects.upload(content);
    await uploadReleaseDocuments(objects.store, { manifest: expected[name].manifest, checkpoint: fixture.releases[name].checkpoint });
  }
  const journal = await createFakeJournal(join(root, 'journal'));
  // Beside the journal and the objects, not inside either: what one of them loses, the others still have.
  const receipts = await createFakeReceipts(join(root, 'receipts'));
  const writer: PublicationWriter = { journal, receipts, journalPublicKey: FIXTURE_PUBLIC_KEY, verifyRelease: objects.verifyRelease, restoreId: RESTORE_ID };
  const query = <T extends Record<string, unknown>>(sql: string, params?: unknown[]) => db.withConnection((conn) => conn.query<T>(sql, params));

  const world = {
    dataDir, target, db, objects, journal, receipts, writer, query,
    /** Destroys the runner: every input and local release copy. Only the database, which outlives runners, stays. */
    async discardRunner() {
      for (const directory of [dataDir, target.releasesDir]) {
        for (const name of await readdir(directory)) {
          const path = join(directory, name);
          if (path !== target.releasesDir && name !== PGLITE_DIR_NAME) await rm(path, { recursive: true });
        }
      }
    },
    /** Admits A and P, then opens the restore gate. */
    async admit() {
      const receipt = await admitBaseline(target, writer, { current: 'fixture-a', previous: 'fixture-p' });
      await restoreProtectedReads(target, writer);
      return receipt;
    },
    /** An intent bound to the live state, as an approver would freeze it. */
    async intent(operation: PublicationIntent['operation'], ref: ReleaseRef, changes: Partial<PublicationIntent> = {}): Promise<PublicationIntent> {
      return db.withConnection(async (conn) => ({
        version: 1, environment: LOCAL_FIXTURE_ENVIRONMENT, workflowRun: 'fixture-run', nonce: randomBytes(16).toString('hex'),
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(), operation, target: ref,
        base: (await readPublicationBase(conn))!, policyRevision: await readPolicyRevision(conn), ...changes,
      }));
    },
    /** Proposes and reserves. */
    async reserve(operation: PublicationIntent['operation'], ref: ReleaseRef) {
      const { intentSha256 } = await proposePublication(target, await world.intent(operation, ref));
      const { sequence } = await reservePublication(target, writer, { intentSha256, candidate: operation === 'publish' ? candidateB : null });
      return { intentSha256, sequence: sequence! };
    },
    /** Reserves B, then commits it with the existing builder. */
    async commitB() {
      const reserved = await world.reserve('publish', expected.b.ref);
      await commitFixture(dataDir, 'b', reserved);
      return reserved;
    },
    /** What a guest can read: current, previous and served sequence; null means 503. */
    guests: async (restoreId = RESTORE_ID) => summary(await db.withReadTransaction((conn) => readGuestReleases(conn, restoreId))),
    legacyGuests: async () => summary(await db.withReadTransaction(readUnprotectedLegacyReleases)),
    pending: () => db.withConnection(readPendingPublication),
    async frozen() {
      return (await query<{ frozen_reason: string | null }>('SELECT frozen_reason FROM activist_radar.publication_control'))[0]!.frozen_reason;
    },
    /** A pointer write that no reservation allows. */
    async movePointer(current: string) {
      for (const table of ['committed_pointer', 'release_pointer']) { // The second only has a row before a baseline.
        await query(`UPDATE activist_radar.${table} SET current_release_id = $1, previous_release_id = NULL`, [current]);
      }
    },
    async pairs() {
      const [row] = await query<{ committed: string; served: string }>(`
        SELECT p.current_release_id || '/' || coalesce(p.previous_release_id, '-') AS committed,
          s.current_release_id || '/' || coalesce(s.previous_release_id, '-') || '@' || s.sequence AS served
        FROM (TABLE activist_radar.release_pointer UNION ALL TABLE activist_radar.committed_pointer) p LEFT JOIN activist_radar.served_pointer s ON s.id`);
      return row!;
    },
  };
  return world;
}
export type World = Awaited<ReturnType<typeof createWorld>>;

/** Every guest data route of a frozen release, with the exact data it must return. */
export function frozenRoutes(name: FixtureName): Array<[path: string, data: unknown]> {
  const frozen = expected[name].responses as DemoSnapshotPayload;
  const route = (path: string, quarter?: string, commonStockOnly?: string) =>
    `${path}?${new URLSearchParams({ ...(quarter && { quarter }), ...(commonStockOnly === '1' && { commonStockOnly: 'true' }) })}`;
  const each = <T>(entries: Record<string, T>, path: (...key: string[]) => string) =>
    Object.entries(entries).map(([key, data]): [string, unknown] => [path(...key.split('|')), data]);
  return [
    ['/api/overview?', frozen.overview],
    ['/api/campaigns?', frozen.campaigns],
    ...each(frozen.campaignDetails, (key) => route(`/api/campaigns/${key}`)),
    ...each(frozen.clustersByWindow, (window) => `/api/clusters?window=${window}`),
    ...each(frozen.clusterDetails, (id) => route(`/api/clusters/${id}`)),
    ...each(frozen.overlapByVariant, (quarter, common) => route('/api/overlap', quarter, common)),
    ...each(frozen.overlapEdgeDetails, (id, common) => route(`/api/overlap/edges/${id}`, undefined, common)),
    ...each(frozen.managerHoldings, (cik, quarter, common) => route(`/api/overlap/managers/${cik}`, quarter, common)),
    ...each(frozen.tickerPivots, (cik, quarter) => route(`/api/tickers/${cik}/pivot`, quarter === 'default' ? undefined : quarter)),
  ];
}

/** A guest server that runs until the test ends. `expectGuests` checks every data route of what it serves over HTTP. */
export async function serveGuests(target: PublicationTarget, restoreId = RESTORE_ID) {
  const manager = new SnapshotManager({ ...target, restoreId });
  onTestFinished(() => manager.close());
  await manager.start();
  const app = createApp(manager);
  const get = async (path: string) => {
    const response = await app.request(path);
    return { path, status: response.status, body: await response.json() as unknown };
  };
  const expectData = async (name: FixtureName, pin = '') => {
    const { releaseId, builtAt } = expected[name].manifest;
    for (const [path, data] of frozenRoutes(name)) expect(await get(path + pin)).toEqual({ path: path + pin, status: 200, body: { releaseId, builtAt, data } });
  };
  const expectGuests = async (current: FixtureName, previous: FixtureName | null, sequence: number) => {
    expect(await get('/api/releases/current')).toMatchObject({ status: 200, body: guestMetadata(expected[current].manifest, sequence) });
    await expectData(current);
    if (previous) await expectData(previous, `&releaseId=${expected[previous].ref.releaseId}`);
  };
  return { get, expectGuests };
}
