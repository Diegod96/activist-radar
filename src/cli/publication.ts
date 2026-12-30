/**
 * `pnpm publication <turn-on|publish|go-back|withdraw|restore|show-state> [--release ID] [--reason TEXT] [--data-dir PATH]`
 *
 * The operator's command over src/db/publication.ts. docs/publication.md is its manual. Without `--release` an action only says
 * what it would do. With the exact ID it says so, then does it. Repeating an interrupted action finishes it.
 *
 * Exit codes: 0 done, 1 stopped or something needs attention, 2 nothing was asked for: wrong arguments, or no release ID.
 */
import { spawnSync } from 'node:child_process';
import { createPrivateKey, createPublicKey, randomBytes, verify, type KeyObject } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { buildRelease, type BuildReleaseOptions, DatabaseCapacityError, ManifestVerificationError, pruneUnprotectedReleases, releasesDirFor } from '../db/builder.ts';
import { acquireBuildLock, BuildLockHeldError, BuildLockLostError } from '../db/lock.ts';
import { getDatabaseSizeBytes, openDatabase, RefreshDatabaseConfigError, resolveRefreshDatabaseUrl, type SqlExecutor } from '../db/pg-client.ts';
import {
  abandonPublication, admitBaseline, confirmPublication, denyRelease, EMPTY_DATABASE, proposePublication, PublicationError, readGuestReleases, readPendingPublication,
  readJournaledState, readPolicyRevision, readPublicationBase, readStoredRelease, readUnprotectedLegacyReleases, rebuildFromJournal, recheckProtectedReads, reconcilePublication, rejectPublication,
  releaseRef, reservePublication, restoreProtectedReads, verifyJournal, withdrawRelease, type PublicationTarget, type PublicationWriter,
} from '../db/publication.ts';
import { readRecoveryHealth } from '../db/recovery-health.ts';
import { rollbackSnapshot } from '../db/refresh-operations.ts';
import { canonicalJson, sha256String } from '../shared/hash.ts';
import {
  CorruptReleaseError, PublicationIntentSchema, PublicationMarkerSchema, RestoreIdSchema,
  type GuestReleases, type PendingPublication, type ReleaseRef, type StoredRelease,
} from '../shared/publication.ts';
import { createPublicationJournal, createReceiptStore, JournalGenerationTakenError, readCandidate, readReleaseDocuments } from '../storage/publication-store.ts';
import { hydrateManifestInputs, r2ConfigFromEnv, R2ObjectStore, R2RequestError, uploadReleaseDocuments } from '../storage/r2-sync.ts';
import { createFreshReleaseVerifier } from '../storage/release-verifier.ts';
import { writeCheckpointToDb, type Checkpoint } from './refresh-state.ts';

const ACTIONS = ['turn-on', 'publish', 'go-back', 'withdraw', 'restore', 'show-state'] as const;
type Action = typeof ACTIONS[number];
const USAGE = `Use: pnpm publication <${ACTIONS.join('|')}> [--release ID] [--reason TEXT] [--data-dir PATH]. docs/publication.md explains each one.`;
const MANUAL = 'docs/publication.md';
/** Long enough for the downloads and the build. A publication that outlives it is cancelled and started again. */
const INTENT_LIFETIME_MS = 2 * 60 * 60_000;

/** Stops an action with a sentence for the operator. */
class Stop extends Error {}
/** The same, before anything changed: the release ID was not given. */
class PlanOnly extends Error {}

/**
 * The commit of this checkout, marked when files that Git tracks were changed since. It goes into the journal, which is kept for
 * good and never corrected, so nothing but these three answers can come out: no path, no name and no message of Git. Only a
 * release that this version builds as it was prepared gets published, so the commit also names a version that can rebuild it.
 */
export function appVersion(dir = fileURLToPath(new URL('../../', import.meta.url))): string {
  const { stdout } = spawnSync('git', ['describe', '--always', '--abbrev=40', '--exclude=*', '--dirty= with changed files'], {
    // An unpacked copy may lie inside of another repository, whose commit says nothing about it.
    cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_CEILING_DIRECTORIES: dirname(resolve(dir)) },
  });
  return /^[0-9a-f]{40}( with changed files)?$/.exec(stdout?.trim() ?? '')?.[0] ?? 'unknown';
}

const say = (line: string) => { console.log(line); };

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

interface Context {
  target: PublicationTarget & { databaseUrl: string };
  dataDir: string;
  store: R2ObjectStore;
  receiptKey: string;
  writer: PublicationWriter;
}

/** @throws `Stop` naming every setting that is missing or malformed, never its value. */
function readSettings(env: NodeJS.ProcessEnv, dataDir: string): Context {
  const read = (name: string) => env[name]?.trim() ?? '';
  const missing = ['DIRECT_URL', 'R2_BUCKET', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_RECEIPT_BUCKET', 'ACTIVIST_RESTORE_ID',
    'ACTIVIST_PUBLICATION_ENVIRONMENT', 'ACTIVIST_JOURNAL_PRIVATE_KEY'].filter((name) => !read(name));
  if (!read('R2_ENDPOINT') && !read('R2_ACCOUNT_ID')) missing.push('R2_ENDPOINT or R2_ACCOUNT_ID');
  if (missing.length > 0) throw new Stop(`These settings are missing: ${missing.join(', ')}. None of them has a default. See .env.example`);

  const malformed = (name: string, rule: string) => new Stop(`${name} is not valid: it must be ${rule}`);
  const databaseUrl = resolveRefreshDatabaseUrl(env)!;
  const config = r2ConfigFromEnv(env)!;
  const receiptBucket = read('R2_RECEIPT_BUCKET');
  if (!/^[a-z0-9][a-z0-9-]*$/.test(receiptBucket)) throw malformed('R2_RECEIPT_BUCKET', 'a bucket name');
  const restoreId = read('ACTIVIST_RESTORE_ID');
  if (!RestoreIdSchema.safeParse(restoreId).success) throw malformed('ACTIVIST_RESTORE_ID', '32 lowercase hexadecimal characters');
  const environment = read('ACTIVIST_PUBLICATION_ENVIRONMENT');
  if (!PublicationIntentSchema.shape.environment.safeParse(environment).success) {
    throw malformed('ACTIVIST_PUBLICATION_ENVIRONMENT', 'up to 32 lowercase letters, digits and hyphens, starting with a letter');
  }
  let signingKey: KeyObject | undefined;
  try {
    signingKey = createPrivateKey({ key: Buffer.from(read('ACTIVIST_JOURNAL_PRIVATE_KEY'), 'base64'), format: 'der', type: 'pkcs8' });
  } catch {
    // The error could quote the key.
  }
  if (signingKey?.asymmetricKeyType !== 'ed25519') throw malformed('ACTIVIST_JOURNAL_PRIVATE_KEY', 'an Ed25519 private key in PKCS #8 DER, as one line of base64');

  const store = new R2ObjectStore(config);
  const receiptStore = new R2ObjectStore({ ...config, bucket: receiptBucket });
  return {
    target: { releasesDir: releasesDirFor(dataDir), databaseUrl },
    dataDir,
    store,
    receiptKey: receiptStore.key('journal-receipt.json'),
    writer: {
      journal: createPublicationJournal(store, { environment, signingKey }),
      receipts: createReceiptStore(receiptStore),
      journalPublicKey: createPublicKey(signingKey).export({ type: 'spki', format: 'pem' }).toString(),
      verifyRelease: createFreshReleaseVerifier(store),
      restoreId,
    },
  };
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

interface State {
  mode: 'legacy' | 'served';
  frozen: string | null;
  /** The restore ID under which reads are open. Null while they are closed. */
  gate: string | null;
  generation: number;
  /** SHA-256 of the first journal entry that this database applied. */
  firstMarker: string | null;
  /** Only `turn-on` has written to the journal so far. */
  onlyTurnedOn: boolean;
  /** The served pair, or the pair of the unprotected flow before protection is on. */
  /** Only a copy of the database from after this can catch up with the journal. In UTC. */
  copyableSince: string | null;
  current: string | null;
  /** False when a rebuild could not bring the rows of the withdrawn live release back. A refresh cannot go on from it. */
  currentHasRows: boolean;
  previous: string | null;
  denials: Array<{ releaseId: string; revision: number; reason: string; journaled: boolean }>;
  pending: PendingPublication | null;
  /** What this command's restore ID shows to guests right now. */
  guests: GuestReleases | null;
}

async function withRead<T>({ target }: Context, run: (conn: SqlExecutor) => Promise<T>): Promise<T> {
  const db = await openDatabase(target);
  try {
    return await db.withReadTransaction(run);
  } finally {
    await db.close();
  }
}

const readState = (context: Context): Promise<State> => withRead(context, async (conn) => {
  const [row] = await conn.query<Record<string, unknown> & Omit<State, 'pending' | 'guests'>>(`
    SELECT c.mode, c.frozen_reason AS frozen, c.restore_id AS gate,
      (SELECT coalesce(max(generation), 0) FROM activist_radar.publication_markers) AS generation,
      (SELECT marker_sha256 FROM activist_radar.publication_markers WHERE generation = 1) AS "firstMarker",
      NOT EXISTS (SELECT 1 FROM activist_radar.publication_markers WHERE kind NOT IN ('baseline', 'restore')) AS "onlyTurnedOn",
      (SELECT to_char(max(applied_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') FROM activist_radar.publication_markers
        WHERE kind NOT IN ('policy', 'restore')) AS "copyableSince",
      p.current_release_id AS current, p.previous_release_id AS previous,
      EXISTS (SELECT 1 FROM activist_radar.releases r WHERE r.release_id = p.current_release_id AND r.manifest_json ->> 'releaseId' = r.release_id) AS "currentHasRows",
      (SELECT coalesce(jsonb_agg(jsonb_build_object('releaseId', release_id, 'revision', revision, 'reason', reason, 'journaled', generation IS NOT NULL) ORDER BY revision), '[]')
        FROM activist_radar.release_denials) AS denials
    FROM activist_radar.publication_control c LEFT JOIN (
      SELECT TRUE AS id, current_release_id, previous_release_id FROM activist_radar.served_pointer
      UNION ALL SELECT TRUE, current_release_id, previous_release_id FROM activist_radar.release_pointer) p ON p.id
    WHERE c.id`);
  if (!row) throw new Stop('This database has no publication state. Apply every migration in supabase/migrations, in order');
  return {
    ...row,
    pending: await readPendingPublication(conn),
    guests: row.mode === 'legacy' ? await readUnprotectedLegacyReleases(conn) : await readGuestReleases(conn, context.writer.restoreId),
  };
});

/** Whether the builder ever committed a release under this ID, also if it was cancelled or removed since. */
const isUsed = async (context: Context, releaseId: string) =>
  (await withRead(context, (conn) => conn.query('SELECT 1 FROM activist_radar.release_reservations WHERE release_id = $1', [releaseId]))).length > 0;

const isDenied = (state: State, releaseId: string | null) => state.denials.some((denial) => denial.releaseId === releaseId);
const actionOf = ({ intent }: PendingPublication): Action => (intent.operation === 'publish' ? 'publish' : 'go-back');
const command = (action: Action, releaseId: string) => `pnpm publication ${action} --release ${releaseId}`;

const COPY_DUE = 'Take a copy of the database now. If this database is lost, a current copy brings the site back soonest. Without one, restore rebuilds it from the bucket.';

const describeGuests = ({ guests }: State) => (guests === null ? 'Guests see: nothing. Every page answers that no release is available.'
  : `Guests see: ${guests.current.releaseId}. Before it: ${guests.previous?.releaseId ?? 'none, so there is nothing to go back to'}.`);

/** The one thing to do next, or null when nothing is waiting. */
function nextStep(state: State, { writer }: Context): string | null {
  const { current, gate, pending } = state;
  if (state.frozen?.endsWith(EMPTY_DATABASE)) return `This database cannot be used any more: ${state.frozen}.`;
  if (state.frozen !== null) return `Publishing is frozen: ${state.frozen}. Follow "Lift a freeze" in ${MANUAL}.`;
  if (current === null) return 'There is no release yet. If this database replaces one that was lost: pnpm publication restore. If the site is new, run a refresh.';
  if (state.mode === 'legacy') {
    return isDenied(state, current) ? 'The live release is withdrawn. Run a refresh, which publishes a new one.'
      : `Protection is off. To turn it on, once ${MANUAL} says you are ready: ${command('turn-on', current)}`;
  }
  if (gate === null) return `Reads are closed. Open them: ${command(state.onlyTurnedOn && !isDenied(state, current) ? 'turn-on' : 'restore', current)}`;
  if (gate !== writer.restoreId) {
    return `Reads are open under another ACTIVIST_RESTORE_ID than the one set here. If this database is a restored copy: ${command('restore', current)}. Otherwise correct the setting.`;
  }
  if (pending) return `An action was interrupted (${pending.state}). Finish it: ${command(actionOf(pending), pending.intent.target.releaseId)}`;
  const unjournaled = state.denials.find(({ journaled }) => !journaled);
  if (unjournaled) return `The withdrawal of ${unjournaled.releaseId} is not in the journal yet, so losing this database would undo it. Finish it: ${command('withdraw', unjournaled.releaseId)} --reason "..."`;
  if (isDenied(state, current)) {
    const withdrawn = `The live release is withdrawn${state.currentHasRows ? '' : ', and this database does not have its rows'}`;
    if (state.previous === null || isDenied(state, state.previous)) {
      return `${withdrawn}, and there is none to go back to. ${state.currentHasRows ? 'Run a refresh and publish what it prepares.' : `See "Start over" in ${MANUAL}.`}`;
    }
    return `${withdrawn}. Go back to the one before it: ${command('go-back', state.previous)}. ${state.currentHasRows ? 'Or run a refresh and publish what it prepares.' : 'A refresh fails until then.'}`;
  }
  return null;
}

/** Whether publish and go-back can start at all. */
function assertOpen(state: State, context: Context): void {
  if (state.mode === 'legacy') throw new Stop('Protection is off, so there is nothing to publish here: a refresh publishes by itself, and docs/operations.md has the rollback');
  if (state.frozen !== null || state.gate !== context.writer.restoreId) throw new Stop('Publishing is not possible right now');
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

/**
 * Compares the ID that the operator typed with the one the action is about, and says what will change. Without one it stops
 * there, so nobody has to look up an ID before they know what it does.
 */
function announce(action: Action, given: string | undefined, expected: string, plan: string[]): void {
  if (given !== undefined && given !== expected) throw new Stop(`This action is about release ${expected}, not ${given}`);
  for (const line of plan) say(line);
  if (given === undefined) throw new PlanOnly(command(action, expected));
}

/** Two people cannot both run an action. A refresh holds other locks, which every step takes for itself. */
async function exclusively<T>({ target }: Context, run: () => Promise<T>): Promise<T> {
  const lock = await acquireBuildLock(join(target.releasesDir, '.publication'), { databaseUrl: target.databaseUrl, lockName: 'activist_radar:publication' });
  try {
    return await run();
  } finally {
    await lock.release();
  }
}

/**
 * A wrong key, environment, bucket or prefix looks exactly like a forged or lost journal, and a writer step would freeze the
 * site over it, with the withdrawals of the other journal. So this compares them first, and changes nothing. Returns the first
 * entry, which `turn-on` wrote.
 */
async function checkJournalSettings({ writer: { journal, journalPublicKey } }: Context, { firstMarker, generation }: State) {
  const entry = await journal.read(1).catch((error: unknown) => { throw error instanceof SyntaxError ? new Stop('The first entry of the journal is unreadable') : error; });
  if (entry === null) {
    if (generation === 0) return null;
    throw new Stop(`The bucket has no journal, but this database has ${generation} entries from one. Check R2_BUCKET and R2_PREFIX. If they are right, the journal is lost: see "Restore" in ${MANUAL}`);
  }
  if (!verify(null, Buffer.from(entry.markerText ?? ''), createPublicKey(journalPublicKey), Buffer.from(entry.signature ?? '', 'base64'))) {
    throw new Stop('ACTIVIST_JOURNAL_PRIVATE_KEY is not the key that signed this journal');
  }
  const marker = PublicationMarkerSchema.parse(JSON.parse(entry.markerText));
  if (marker.environment !== journal.environment) throw new Stop('ACTIVIST_PUBLICATION_ENVIRONMENT is not the environment of this journal');
  if (firstMarker !== null && sha256String(entry.markerText) !== firstMarker) {
    throw new Stop('These settings lead to another journal than the one of this database. Check R2_BUCKET and R2_PREFIX');
  }
  return marker;
}

async function turnOn(context: Context, given: string | undefined): Promise<void> {
  const { store, target, writer } = context;
  const state = await readState(context);
  if (state.mode === 'served' && !(state.gate === null && state.onlyTurnedOn)) throw new Stop('Protection is already on. It is turned on once and stays on');
  if (state.frozen !== null) throw new Stop('Protection cannot be turned on while publishing is frozen');
  const { current } = state;
  if (current === null) throw new Stop('There is no release to protect yet. Run a refresh first');
  if (isDenied(state, current)) {
    throw new Stop(state.mode === 'served' ? `The release ${current} is withdrawn, but protection is on already. This opens the site without it: ${command('restore', current)}`
      : `The live release ${current} is withdrawn, so it cannot be the first protected one. Run a refresh first`);
  }
  announce('turn-on', given, current, [
    `This turns on protection for ${current}. It cannot be turned off again.`,
    'First it proves that every file of this release is in the bucket. If not, the site stays as it is.',
    'Then guests see it only through a site that has the same ACTIVIST_RESTORE_ID as this command. Until you deploy that, they see nothing.',
  ]);

  const first = await checkJournalSettings(context, state);
  if (state.mode === 'legacy') {
    let previous = state.previous;
    if (first) {
      // An earlier attempt reached the journal, which decides what it was about.
      if (first.baseline?.current.releaseId !== current) throw new Stop(`The journal in this bucket belongs to another start: see "Turn on protection" in ${MANUAL}. If this database replaces a lost one, a refresh ran in it too early. ${EMPTY_DATABASE}`);
      previous = first.baseline.previous?.releaseId ?? null;
      say('Finishing an earlier attempt.');
    }
    const stored = (releaseId: string) => withRead(context, async (conn) => (await readStoredRelease(conn, releaseId)).stored);
    if (previous !== null && !first) {
      // Optional: without it there is only nothing to go back to at first. An outage is no answer, so it stops the action.
      const release = await stored(previous);
      const problem = isDenied(state, previous) ? 'is withdrawn' : await uploadReleaseDocuments(store, release).then(() => writer.verifyRelease(release)).then(() => null, (error: unknown) => {
        if (error instanceof CorruptReleaseError || (error instanceof R2RequestError && error.status === 404)) return 'has files that are missing or damaged in the bucket';
        throw error;
      });
      if (problem) {
        say(`The release before it, ${previous}, ${problem}. It is left out, so there is nothing to go back to until the next publication.`);
        previous = null;
      }
    }
    await uploadReleaseDocuments(store, await stored(current));
    await admitBaseline(target, writer, { current, previous });
  }
  await restoreProtectedReads(target, writer);
  say(`Protection is on for ${current}.`);
  say('Next: deploy the site with the same ACTIVIST_RESTORE_ID now, and give it to the health check. Then open /api/releases/current on the site.');
  say(COPY_DUE);
}

async function restore(context: Context, given: string | undefined): Promise<void> {
  const { target, writer } = context;
  const state = await readState(context);
  if (state.mode === 'legacy') {
    await rebuild(context, state, given);
    return;
  }
  const open = state.gate === writer.restoreId;
  const frozen = new Stop('Reads cannot be opened while publishing is frozen');
  if (state.frozen !== null && !open) throw frozen;
  announce('restore', given, state.current!, [
    `This makes this database the one that publishes, and opens it to guests with ${state.current} as the live release.`,
    'First it closes reads here, catches up with the journal, and proves the release from the bucket. If that fails, reads stay closed.',
    'After that, the database this copy was made from can publish nothing. Point the site and every job at this one.',
  ]);
  await checkJournalSettings(context, state);
  if (open) {
    await recheckProtectedReads(target, writer);
    if (state.frozen !== null) throw frozen;
    say('Reads are already open here under the ACTIVIST_RESTORE_ID that is set, and this database has everything that the journal has.');
    say('If it is a copy and the original still exists, it needs a new ACTIVIST_RESTORE_ID, here and on the site. Set it, then repeat this.');
    return;
  }
  await restoreProtectedReads(target, writer);
  say('This database is restored and open.');
}

/**
 * `restore` in a database that has only its migrations. It gets back what the journal and the files in the bucket say, which is
 * all that is left when the database is lost and no copy is current. From there on it is a restored copy like any other.
 */
async function rebuild(context: Context, state: State, given: string | undefined): Promise<void> {
  const { target, writer } = context;
  const first = await checkJournalSettings(context, state);
  // Only the start that wrote the first entry can go on with `turn-on`.
  if (state.current !== null && first && first.baseline?.current.releaseId !== state.current) {
    throw new Stop(`This database never had the protection that its journal is about. It is a copy from before that, or a refresh ran in it before the restore. ${EMPTY_DATABASE}`);
  }
  if (state.current !== null || first === null) {
    throw new Stop(`This database has no protection to restore. If its site never had any, use turn-on: ${command('turn-on', state.current ?? 'ID')}. `
      + (first ? 'If it had, this copy is from before that: use a newer one, or an empty database, which this rebuilds from the bucket' : 'If it had, check R2_BUCKET and R2_PREFIX: they lead to no journal'));
  }
  if (state.frozen !== null) throw new Stop('Nothing can be rebuilt while publishing is frozen');
  const journaled = await readJournaledState(writer);
  const { at, current, denied, entries, environment, previous, publishedBy } = journaled;
  const withdrawn = (releaseId: string) => (denied.includes(releaseId) || isDenied(state, releaseId) ? ', which is withdrawn' : '');
  announce('restore', given, current.releaseId, [
    `This database is empty, so this rebuilds it from the bucket: as the site "${environment}" was after entry ${entries} of its journal, from ${at}.`,
    `The live release is ${current.releaseId}${withdrawn(current.releaseId)}. Before it: ${previous ? `${previous.releaseId}${withdrawn(previous.releaseId)}` : 'none'}. Withdrawn in all: ${denied.length}.`,
    ...(previous && !withdrawn(previous.releaseId) ? [`If ${previous.releaseId} cannot be rebuilt, because this version of the app or its files do not fit, it is withdrawn for good, and the live release comes back without it. If the live release cannot be rebuilt either, nothing is changed.`] : []),
    [current, previous].flatMap((release) => (release === null ? [] : [publishedBy[release.releaseId] ? `${release.releaseId} was published by ${publishedBy[release.releaseId]}.`
      : `${release.releaseId} was live before protection, so the journal does not name its version.`])).concat(`This is commit ${appVersion()}.`).join(' '),
    'Guests see nothing here until the last step. If it stops before that, repeat it.',
    'After that, the lost database can publish nothing, even if it comes back. Point the site and every job at this one.',
  ]);
  const workDir = await mkdtemp(join(tmpdir(), 'ar-publication-'));
  try {
    const { leftOut } = await rebuildFromJournal(target, writer, journaled, async (ref) => {
      say(`Building ${ref.releaseId} from the bucket.`);
      try {
        const { build, manifest, matches } = await fromBucket(context, ref, workDir);
        if (!matches) return { problem: `This version of the app builds something else from it than the one that prepared it, on ${manifest.builtAt} with data format ${manifest.schemaVersion}.` };
        await build({ rowsOnly: true });
        return null;
      } catch (error) {
        // Anything else may be gone on the next attempt.
        const file = fileProblem(error);
        if (!file && !(error instanceof CorruptReleaseError) && !(error instanceof ManifestVerificationError)) throw error;
        return file ?? { problem: sentence(explain(error)) };
      }
    });
    if (leftOut !== null) say(`The release before it, ${previous!.releaseId}, is left out and withdrawn, so there is nothing to go back to until the next publication. ${leftOut}`);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
  await restoreProtectedReads(target, writer);
  say('This database is rebuilt and open.');
  say(COPY_DUE);
}

/** A stored release with its inputs on this disk, and how to write it to the database. `matches` is whether this version of the app derives the same from them. */
async function fromBucket({ dataDir, store, target: { databaseUrl } }: Context, ref: ReleaseRef, workDir: string) {
  const release = await readReleaseDocuments(store, ref);
  const { manifest, checkpoint } = release;
  await hydrateManifestInputs(store, dataDir, manifest);
  const fromManifestPath = join(workDir, `${manifest.releaseId}.json`);
  await writeFile(fromManifestPath, JSON.stringify(manifest));
  const options = { dataDir, databaseUrl, releaseId: manifest.releaseId, builtAt: manifest.builtAt, activeAiProfile: manifest.activeAiProfile, fromManifestPath };
  const derived = await buildRelease({ ...options, onPrepared: () => undefined }).catch((error: unknown) => {
    // It reads and derives only what is on this disk, so whatever else it cannot do is up to this version.
    if (typeof (error as { code?: unknown }).code === 'string' || [BuildLockHeldError, BuildLockLostError, ManifestVerificationError].some((known) => error instanceof known)) throw error;
    return null;
  });
  return {
    release, manifest, matches: canonicalJson(derived) === canonicalJson(manifest),
    async build(how: Pick<BuildReleaseOptions, 'reservation' | 'rowsOnly'>): Promise<void> {
      await buildRelease({ ...options, ...how, onBeforeCommit: async (conn) => {
        if (checkpoint !== null) await writeCheckpointToDb(conn, manifest.releaseId, checkpoint as Checkpoint);
      } });
    },
  };
}

const decision = { requestedBy: 'pnpm publication' };
const cancel = ({ target, writer }: Context, { intentSha256 }: Pick<PendingPublication, 'intentSha256'>, reason: string) =>
  abandonPublication(target, writer, { ...decision, intentSha256, reason });

/** Shows a committed release to guests. If a withdrawal came first, or it is no longer what was committed, it takes the release back out. */
async function confirm({ target, writer }: Context, intentSha256: string, sequence: number): Promise<void> {
  try {
    await confirmPublication(target, writer, { intentSha256, sequence });
  } catch (error) {
    if (!(error instanceof PublicationError) || (error.code !== 'policy' && error.code !== 'altered')) throw error;
    const withdrawn = error.code === 'policy';
    await rejectPublication(target, writer, { ...decision, intentSha256, sequence, reason: withdrawn ? 'A withdrawal came before the confirmation' : error.message });
    throw new Stop(withdrawn ? 'A release was withdrawn in the meantime, so this was cancelled' : `${error.message}, so this was cancelled. Run a refresh to prepare a new release`);
  }
}

/** Publish and go-back: the same steps, with another way to commit. */
async function move(context: Context, action: 'publish' | 'go-back', given: string | undefined): Promise<void> {
  const { dataDir, store, target, writer } = context;
  const { databaseUrl } = target;
  let state = await readState(context);
  assertOpen(state, context);
  const { pending: interrupted } = state;
  if (interrupted && (actionOf(interrupted) !== action || (given ?? interrupted.intent.target.releaseId) !== interrupted.intent.target.releaseId)) {
    throw new Stop(`Another action was interrupted and comes first: ${actionOf(interrupted)} for ${interrupted.intent.target.releaseId}`);
  }
  if (!interrupted && given !== undefined && given === state.current && !isDenied(state, given)) {
    await checkJournalSettings(context, state);
    await reconcilePublication(target, writer);
    await finish(context, action);
    say(`${given} is already the live release.`);
    return;
  }
  const candidate = action === 'publish' ? await readCandidate(store) : null;
  const expected = interrupted?.intent.target.releaseId ?? (action === 'publish' ? candidate?.releaseId : state.previous);
  if (!expected) throw new Stop(action === 'publish' ? 'No refresh has prepared a release yet' : 'There is no earlier release to go back to');
  if (action === 'publish' && !interrupted && await isUsed(context, expected)) {
    throw new Stop(`The last prepared release, ${expected}, was published or cancelled before, and each is used only once. Run a refresh to prepare a new one`);
  }
  if (isDenied(state, expected) && !interrupted) throw new Stop(`${expected} is withdrawn and is never shown again`);
  const replaced = state.current;
  announce(action, given, expected, [
    `This shows ${expected} to guests in place of ${replaced}${isDenied(state, state.current) ? ', which is withdrawn' : ''}.`,
    action === 'publish' ? `${state.current} stays as the one to go back to. Older releases are removed from the database. The bucket keeps them.`
      : `There is nothing to go back to after that, until the next publication.`,
    'Guests keep seeing what they see now until the last step.',
  ]);

  await checkJournalSettings(context, state);
  const pending = await reconcilePublication(target, writer);
  // The lock of this action ends with its database session, which can be gone by now. Everything below is about what was announced.
  if (pending && pending.intentSha256 !== interrupted?.intentSha256) {
    throw new Stop(`Another action started in the meantime and comes first: ${actionOf(pending)} for ${pending.intent.target.releaseId}`);
  }
  if (pending?.state === 'committed') {
    say('Finishing the interrupted action.');
    await confirm(context, pending.intentSha256, pending.sequence!);
  } else if (interrupted && !pending && (state = await readState(context)).current === expected) {
    say('The interrupted action had already reached its last step.');
  } else {
    if (pending) {
      // Nothing of it is visible. Starting again repeats every check, whatever the reason was that it stopped.
      await cancel(context, pending, 'It was interrupted before it was committed');
      say('Cancelled the interrupted attempt and started again.');
    }
    if (isDenied(await readState(context), expected)) throw new Stop(`${expected} was withdrawn, so it is not shown`);
    let release: StoredRelease | null = null;
    let ref: ReleaseRef;
    let build = async (_: { intentSha256: string; sequence: number }): Promise<void> => undefined;
    const workDir = await mkdtemp(join(tmpdir(), 'ar-publication-'));
    try {
      if (action === 'publish') {
        if (candidate?.releaseId !== expected) throw new Stop(`The bucket no longer names ${expected} as the prepared release. Run a refresh to prepare a new one`);
        ref = candidate;
        const stored = await fromBucket(context, ref, workDir).catch((error: unknown) => {
          if (error instanceof CorruptReleaseError && !error.storage) return null; // A data format that this version does not know.
          throw error;
        });
        // Before anything is proposed: another version of the app can derive something else from the same inputs.
        if (!stored?.matches) throw new Stop(`This version of the app builds something else from ${expected} than the one that prepared it. Use the one that ${interrupted ? `began this publication: ${interrupted.intent.workflowRun}` : 'the refresh ran: its run on GitHub names the commit'}`);
        release = stored.release;
        build = (reservation) => stored.build({ reservation });
      } else {
        ref = (await withRead(context, (conn) => readStoredRelease(conn, expected))).ref;
        build = async (reservation) => {
          const result = await rollbackSnapshot({ dataDir, databaseUrl, expectedCurrent: state.current!, targetReleaseId: expected, reservation, verifyTarget: writer.verifyRelease });
          if (result.status !== 'rolled_back') throw new Stop(result.errorSummary ?? 'The rollback was refused');
        };
      }

      const intent = await withRead(context, async (conn) => PublicationIntentSchema.parse({
        version: 1, environment: writer.journal.environment, workflowRun: `pnpm publication at commit ${appVersion()}`, nonce: randomBytes(16).toString('hex'),
        expiresAt: new Date(Date.now() + INTENT_LIFETIME_MS).toISOString(), operation: action === 'publish' ? 'publish' : 'rollback', target: ref,
        base: await readPublicationBase(conn), policyRevision: await readPolicyRevision(conn),
      }));
      // From here on the database compares: it takes no proposal that is based on anything but what is live then.
      const live = intent.base.served.currentReleaseId;
      if (live !== replaced) throw new Stop(`Another action finished in the meantime: ${live} is live by now, not ${replaced}`);
      const proposed = await proposePublication(target, intent);
      let sequence: number;
      try {
        say('Checking every file of the release in the bucket.');
        sequence = (await reservePublication(target, writer, { intentSha256: proposed.intentSha256, candidate: release })).sequence!;
        say('Writing the release to the database.');
        await build({ intentSha256: proposed.intentSha256, sequence });
      } catch (error) {
        // So that a refresh is not held up. If this fails too, or the release was committed after all, repeating the action settles it.
        await cancel(context, proposed, 'It failed before it was committed').catch(() => undefined);
        throw error;
      }
      say('Checking it once more, then showing it.');
      await confirm(context, proposed.intentSha256, sequence);
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  }
  await finish(context, action);
  say(`Done: ${action === 'publish' ? 'published' : 'went back to'} ${expected}.`);
  say(COPY_DUE);
}

/** What a refresh did by itself before protection was on: name the new release in its record, and remove older ones. */
async function finish({ target }: Context, action: 'publish' | 'go-back'): Promise<void> {
  if (action !== 'publish') return;
  try {
    const db = await openDatabase(target);
    try {
      await db.withWriteTransaction((conn) => conn.query(`UPDATE activist_radar.refresh_status s SET release_id = p.current_release_id, updated_at = now()
        FROM activist_radar.served_pointer p WHERE s.status = 'success' AND s.release_id = p.previous_release_id`));
    } finally {
      await db.close();
    }
    await pruneUnprotectedReleases(target);
  } catch (error) {
    say(`The release is live, but tidying up after it failed (${explain(error)}). The next publication tries again.`);
  }
}

async function withdraw(context: Context, given: string | undefined, reason: string | undefined): Promise<void> {
  const { target, writer } = context;
  const state = await readState(context);
  const { current, previous, pending } = state;
  if (given === undefined) {
    if (current === null) throw new Stop('There is no release to withdraw');
    say(`Name the release to withdraw. Guests see ${current}${previous === null ? '' : `, and ${previous} is the one before it`}.`);
    throw new PlanOnly(`${command('withdraw', current)} --reason "why"`);
  }
  if (!reason?.trim()) throw new Stop('Say why with --reason "..."');
  let known = [current, previous, pending?.intent.target.releaseId].includes(given) || isDenied(state, given)
    || await isUsed(context, given) || (await readCandidate(context.store))?.releaseId === given;
  // An empty database that is about to be rebuilt.
  const lost = current === null && await checkJournalSettings(context, state) ? await readJournaledState(writer) : null;
  known ||= lost?.current.releaseId === given || lost?.previous?.releaseId === given;
  if (!known) throw new Stop(`Release ${given} is not known here. Check the ID: a withdrawal cannot be undone`);
  // A withdrawal ends whatever was being published before it, and nothing that was proposed after it.
  const earlier = state.denials.find(({ releaseId }) => releaseId === given);
  const overtakes = ({ intent }: PendingPublication, revision: number) => intent.policyRevision < revision;
  const cancels = pending !== null && (!earlier || overtakes(pending, earlier.revision));
  if (earlier?.journaled && !cancels) {
    say(`${given} was withdrawn before, and the journal has it. Nothing was changed.`);
    return;
  }
  say(`This withdraws ${given} for good. It is never shown again, also not after a restore.`);
  if (given === current) say('It is the live release, so guests see nothing until you publish another one or go back.');
  if (given === previous) say('It is the one to go back to, so there is none after this.');
  if (cancels) say(`It also cancels the interrupted action for ${pending.intent.target.releaseId}.`);

  // At once and without a lock: this must not wait for anyone.
  await denyRelease(target, given, reason);
  say(`${given} is withdrawn in this database.`);
  if (lost) {
    say(`The journal does not have it yet. It gets it when this database is rebuilt: ${command('restore', lost.current.releaseId)}`);
    return;
  }
  if (state.mode === 'legacy') {
    say('Protection is off, so no journal has this. If you restore an older copy of the database, withdraw it again.');
    return;
  }
  await exclusively(context, async () => {
    await checkJournalSettings(context, state);
    const { revision } = await withdrawRelease(target, writer, given, reason);
    const left = await reconcilePublication(target, writer);
    if (!left || !overtakes(left, revision)) return;
    if (left.state === 'committed') await rejectPublication(target, writer, { ...decision, intentSha256: left.intentSha256, sequence: left.sequence!, reason: 'A release was withdrawn' });
    else await cancel(context, left, 'A release was withdrawn');
  });
  say('The journal has it too, so every later restore keeps it withdrawn.');
}

/** Before anything else is read or written. Another login would see no rows, or stop halfway, and not know why. */
const assertOwner = (context: Context): Promise<void> => withRead(context, async (conn) => {
  const [row] = await conn.query<{ owner: boolean | null }>(`SELECT bool_and(pg_has_role(relowner, 'USAGE')) AS owner FROM pg_class
    WHERE relnamespace = to_regnamespace('activist_radar') AND relkind IN ('r', 'v')`);
  if (row!.owner === null) throw new Stop('This database has none of the tables. Apply every migration in supabase/migrations, in order');
  if (!row!.owner) throw new Stop('The login in DIRECT_URL does not own the tables of this database. Use the one that does: postgres on Supabase');
});

/**
 * What the site's two logins and the one of the health check still lack. A policy with a condition does not count: the refresh
 * login may read `publication_control` only until protection is on, which is exactly when it starts to need it.
 */
const RIGHTS_SQL = `
  WITH needed(role, kind, name) AS (VALUES
    ('activist_radar_reader', 'function', 'guest_releases(text)'),
    ('activist_radar_reader', 'function', 'legacy_slot_open(text)'),
    ('activist_radar_reader', 'table', 'unprotected_legacy_releases'),
    ('activist_radar_writer', 'function', 'legacy_slot_open(text)'),
    ('activist_radar_writer', 'table', 'publication_control'),
    ('activist_radar_writer', 'table', 'publication_slot'),
    ('activist_radar_writer', 'table', 'committed_pointer'),
    ('activist_radar_writer', 'table', 'served_pointer'),
    ('activist_radar_writer', 'table', 'release_denials'),
    ('activist_monitor', 'function', 'guest_releases(text)'),
    ('activist_monitor', 'function', 'legacy_slot_open(text)'),
    ('activist_monitor', 'table', 'unprotected_legacy_releases'),
    ('activist_monitor', 'table', 'refresh_status'),
    ('activist_monitor', 'table', 'release_pointer'),
    ('activist_monitor', 'table', 'committed_pointer'),
    ('activist_monitor', 'table', 'releases')
    UNION ALL SELECT 'activist_radar_reader', 'table', conrelid::REGCLASS::TEXT FROM pg_constraint
      WHERE contype = 'f' AND confdeltype = 'c' AND confrelid = 'activist_radar.releases'::REGCLASS AND conrelid <> 'activist_radar.release_checkpoints'::REGCLASS)
  SELECT n.role, bool_and(r.oid IS NOT NULL) AS exists, string_agg(n.name, ', ' ORDER BY n.name) AS lacks FROM (SELECT role, kind, regexp_replace(name, '^activist_radar[.]', '') AS name FROM needed) n
  LEFT JOIN pg_roles r ON r.rolname = n.role
  LEFT JOIN pg_class c ON n.kind = 'table' AND c.oid = to_regclass('activist_radar.' || n.name)
  WHERE (CASE WHEN r.oid IS NULL THEN FALSE
    WHEN n.kind = 'function' THEN has_function_privilege(r.oid, to_regprocedure('activist_radar.' || n.name), 'EXECUTE')
    ELSE has_table_privilege(r.oid, c.oid, 'SELECT') AND (NOT c.relrowsecurity OR EXISTS (SELECT 1 FROM pg_policy p
      WHERE p.polrelid = c.oid AND p.polpermissive AND p.polcmd IN ('r', '*') AND r.oid = ANY(p.polroles) AND coalesce(pg_get_expr(p.polqual, p.polrelid), 'true') = 'true')) END) IS NOT TRUE
  GROUP BY n.role ORDER BY n.role`;

/** Reads only. Returns whether anything needs attention. */
async function showState(context: Context): Promise<boolean> {
  const { receiptKey, store, target, writer } = context;
  const state = await readState(context);
  const problems: string[] = [];
  say(`Protection: ${state.mode === 'legacy' ? 'off' : 'on'}.`);
  say(describeGuests(state));
  for (const { releaseId, reason } of state.denials) say(`Withdrawn: ${releaseId}. Reason: ${reason}`);
  if (state.copyableSince) say(`Copies of the database: this command cannot see them. Only one from after ${state.copyableSince} UTC is current. In place of an older one, take an empty database: restore rebuilds it from the bucket.`);
  if (state.pending) say(`Unfinished: ${actionOf(state.pending)} for ${state.pending.intent.target.releaseId} (${state.pending.state}).`);

  try {
    await checkJournalSettings(context, state);
    const chain = await verifyJournal(writer.journal, writer.journalPublicKey, [], () => false);
    const receipt = await writer.receipts.read();
    say(`Journal: ${chain.length} entries. This database has applied ${state.generation}. The receipt is at ${receipt?.generation ?? 'none'}.`);
    if (state.generation > chain.length) problems.push(`The journal lost entries: this database has more. See "Restore" in ${MANUAL}.`);
    if (receipt && sha256String(chain[receipt.generation - 1]?.markerText ?? '') !== receipt.markerSha256) problems.push(`The journal no longer has the entry that its receipt names. See "Restore" in ${MANUAL}.`);
    if (chain.length > (receipt?.generation ?? 0) + 1) {
      problems.push(`The receipt is missing or old. "A lost receipt" in ${MANUAL} says when to replace it. It would be the object ${receiptKey} with: `
        + JSON.stringify({ generation: chain.length, markerSha256: sha256String(chain.at(-1)!.markerText) }));
    } else if (chain.length > state.generation && state.mode === 'served') {
      problems.push('The journal is ahead of this database: an action was interrupted, or another database publishes now. If this database is a copy, set a new ACTIVIST_RESTORE_ID and run restore.');
    }
  } catch (error) {
    problems.push(`The journal could not be checked: ${explain(error)}.`);
  }
  try {
    const candidate = await readCandidate(store);
    if (state.mode === 'served' && candidate && !isDenied(state, candidate.releaseId) && !await isUsed(context, candidate.releaseId)) say(`Prepared and not published: ${candidate.releaseId}. To publish it: ${command('publish', candidate.releaseId)}`);
  } catch (error) {
    problems.push(`The prepared release could not be read: ${explain(error)}.`);
  }

  const db = await openDatabase(target);
  try {
    say(`Database size: ${Math.round(await db.withConnection(getDatabaseSizeBytes) / 1024 / 1024)} MiB.`);
    if (state.mode === 'served') {
      // Nobody measures a forecast yet, so the capacity codes about missing evidence would never go away.
      const { failures, warnings } = await readRecoveryHealth(db, { restoreId: writer.restoreId, notices: false, plan: 'unknown', projectedPeakBytes: null, confirmationBytes: null, denialBytes: null });
      const found = [...failures, ...warnings].filter((code) => code !== 'capacity-evidence-missing' && code !== 'capacity-plan-unverified');
      if (found.length > 0) problems.push(`Checks that did not pass: ${found.join(', ')}. docs/recovery-health.md explains each.`);
    }
    for (const { role, exists, lacks } of await db.withConnection((conn) => conn.query<{ role: string; exists: boolean; lacks: string }>(RIGHTS_SQL))) {
      if (role === 'activist_monitor') {
        // A choice, not a fault: the check can also run with the owner of the tables.
        if (!exists) say(`The health check has no login of its own: ${role} does not exist. docs/refresh.md has the rights to give it.`);
        else problems.push(`The login ${role}, which runs the health check, may not use: ${lacks}. Without them the check fails, whatever guests see. docs/refresh.md has the grants.`);
      } else problems.push(role === 'activist_radar_writer'
        ? `The login ${role}, which runs the refresh, may not use: ${lacks}. Once protection is on, a refresh needs them to prepare a release. See docs/permissions.md.`
        : `The login ${role}, which runs the site, may not use: ${lacks}. Without them guests see errors. See docs/permissions.md.`);
    }
  } finally {
    await db.close();
  }
  for (const problem of problems) say(`Attention: ${problem}`);
  const next = nextStep(state, context);
  say(`Next: ${next ?? (problems.length > 0 ? 'look at the lines marked Attention.' : 'nothing to do.')}`);
  return problems.length > 0 || (next !== null && state.mode === 'served');
}

// ---------------------------------------------------------------------------
// Command
// ---------------------------------------------------------------------------

/** When a file in the bucket is missing or wrong: which, and what helps as long as its release is not withdrawn. */
function fileProblem(error: unknown): { problem: string; advice: string } | null {
  if (error instanceof R2RequestError && error.status === 404) return { problem: `A file is missing in the bucket. ${error.message}`, advice: 'Put it back, or withdraw the release that needs it.' };
  const damage = error instanceof PublicationError ? error.cause : error;
  if (damage instanceof CorruptReleaseError && damage.storage) return { problem: (error as Error).message, advice: 'Put the right object back, or withdraw the release that needs it.' };
  return null;
}

/** One sentence without a final full stop. Errors of unknown origin can quote a host or a value, so only their code is shown. */
function explain(error: unknown): string {
  if (error instanceof BuildLockHeldError) return 'Someone else is publishing, or a refresh is running. Wait until that is finished, then look at show-state before you repeat this';
  if (error instanceof JournalGenerationTakenError) return 'Someone else published at the same moment, from this database or from a copy of it, and was first';
  const file = fileProblem(error);
  if (file) return `${file.problem} ${file.advice}`;
  if (error instanceof R2RequestError) return `The bucket did not do what was asked. ${error.message}`;
  if ([Stop, PublicationError, CorruptReleaseError, DatabaseCapacityError, ManifestVerificationError, BuildLockLostError, RefreshDatabaseConfigError]
    .some((known) => error instanceof known)) return (error as Error).message;
  const { code, name } = (error ?? {}) as { code?: string; name?: string };
  if (code === '42P01' || code === '42883') return 'This database lacks a table or function. Apply every migration in supabase/migrations, in order';
  if (code === '42501') return 'The login in DIRECT_URL may not do this. Use the owner of the tables';
  return `The database, the bucket or this computer had a problem (${code ?? name ?? 'unknown'})`;
}
const sentence = (text: string) => `${text.trim().replace(/\.$/, '')}.`;

export async function runPublication(args: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  let context: Context | undefined;
  let action: Action | undefined;
  try {
    const { values, positionals } = parseArgs({
      args, allowPositionals: true,
      options: { release: { type: 'string' }, reason: { type: 'string' }, 'data-dir': { type: 'string' } },
    });
    action = ACTIONS.find((name) => name === positionals[0]);
    if (!action || positionals.length !== 1 || values['data-dir'] === '' || values.release === '') throw new TypeError(USAGE);
    context = readSettings(env, resolve(values['data-dir'] ?? (env.ACTIVIST_DATA_DIR || 'data')));
    const { release } = values;
    await assertOwner(context);
    if (action === 'show-state') return await showState(context) ? 1 : 0;
    if (action === 'withdraw') await withdraw(context, release, values.reason);
    else {
      const run = action === 'turn-on' ? turnOn : action === 'restore' ? restore : (c: Context, id: string | undefined) => move(c, action as 'publish' | 'go-back', id);
      const act = () => run(context!, release);
      await (release === undefined ? act() : exclusively(context, act));
    }
    const state = await readState(context);
    say(describeGuests(state));
    const next = action === 'restore' ? nextStep(state, context) : null;
    if (next !== null) say(`Next: ${next}`);
    return 0;
  } catch (error) {
    if (error instanceof PlanOnly) {
      say(`Nothing was changed. To do it, run: ${error.message}`);
      return 2;
    }
    if (!context && !(error instanceof Stop)) {
      console.error(error instanceof RefreshDatabaseConfigError || /^(R2_|Incomplete R2)/.test((error as Error).message) ? `Stopped. ${sentence((error as Error).message)}` : USAGE);
      return 2;
    }
    console.error(`Stopped. ${sentence(explain(error))}`);
    // What holds now, read again, rather than a guess at how far the action got.
    const state = context && await readState(context).catch(() => null);
    if (state) {
      console.error(describeGuests(state));
      const next = nextStep(state, context!);
      if (next !== null) console.error(`Next: ${next}`);
    }
    return 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exitCode = await runPublication(process.argv.slice(2));
