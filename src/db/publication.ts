/**
 * Publication protocol over `supabase/migrations/20261228000000_publication_protocol.sql`.
 *
 * SQL decides every state change. This module takes the locks, reads objects back, and writes the journal:
 *
 *   propose -> reserve* -> (builder or rollback commits) -> confirm*      * = one journaled marker
 *          \-> abandon* \-> abandon*                     \-> reject*
 *
 * Every commit calls `claimReservation` in its own transaction, or the database refuses it.
 * Guests read only after `restoreProtectedReads` opens the gate, on first cutover and after every database restore.
 *
 * Every step first checks the whole journal, once. Each journaled step then previews its result in SQL, appends the marker,
 * reads that one entry back against the checked chain, records its receipt, and applies it. A crash between append and apply is
 * finished by the next step, because the journal is then exactly one marker ahead.
 */
import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import { isUnprotected, type DbLocationOptions } from './builder.ts';
import { acquireBuildLock } from './lock.ts';
import { openDatabase, type SqlExecutor } from './pg-client.ts';
import { ReleaseManifestSchema, type ReleaseManifest } from '../shared/contracts.ts';
import { canonicalJson, sha256String } from '../shared/hash.ts';
import {
  CorruptReleaseError,
  GuestReleaseSchema,
  JournalEntrySchema,
  PublicationBaseSchema,
  PublicationDecisionSchema,
  PublicationIntentSchema,
  PublicationMarkerSchema,
  PublicationReceiptSchema,
  ReleaseRefSchema,
  RestoreIdSchema,
  type DurableWithdrawal,
  type FreshReleaseVerifier,
  type GuestReleases,
  JournalReceiptSchema,
  type JournalReceipt,
  type JournalEntry,
  type JournalReceiptStore,
  type PendingPublication,
  type PendingWithdrawal,
  type PublicationBase,
  type PublicationDecision,
  type PublicationIntent,
  type PublicationJournal,
  type PublicationMarker,
  type PublicationReceipt,
  type ReleaseRef,
  type StoredRelease,
} from '../shared/publication.ts';

/** The environment of the fake journal in tests/restore. It never works against a remote database. */
export const LOCAL_FIXTURE_ENVIRONMENT = 'local-fixture';

export interface PublicationTarget extends DbLocationOptions {
  releasesDir: string;
}

/** What only the independent writer holds. Refresh and the publisher never get one. */
export interface PublicationWriter {
  journal: PublicationJournal;
  /** What this journal acknowledged last. Every writer of the environment shares it, also on a restored copy. */
  receipts: JournalReceiptStore;
  /** Pinned Ed25519 public key (PEM). */
  journalPublicKey: string;
  verifyRelease: FreshReleaseVerifier;
  /**
   * This deployment's restore ID, from the same configuration as its readers. A step may journal only when the database
   * holds the same ID, so a restored copy, which still holds the old one, can write nothing before its own restore.
   */
  restoreId: string;
  now?: () => Date;
}

export type PublicationErrorCode = 'blocked' | 'policy' | 'conflict' | 'invalid' | 'unsafe' | 'altered';
const SQL_ERRORS: Readonly<Record<string, PublicationErrorCode>> = {
  AR001: 'blocked', AR002: 'policy', AR003: 'conflict', AR004: 'invalid', AR005: 'unsafe', AR006: 'altered',
};

export class PublicationError extends Error {
  override readonly name = 'PublicationError';
  /** `conflict` and `unsafe` from a writer step also froze further writes. After `altered`, the candidate can only be rejected. */
  readonly code: PublicationErrorCode;
  readonly releaseId: string | null;

  constructor(code: PublicationErrorCode, message: string, options?: { cause?: unknown; releaseId?: string }) {
    super(message, options);
    this.code = code;
    this.releaseId = options?.releaseId ?? null;
  }
}

/** Turns a protocol SQLSTATE into a `PublicationError`; any other error passes through. */
export function asPublicationError(error: unknown): unknown {
  const { code, message, detail } = (error ?? {}) as { code?: string; message?: string; detail?: string };
  const known = code === undefined ? undefined : SQL_ERRORS[code];
  return known ? new PublicationError(known, message ?? known, { cause: error, releaseId: detail }) : error;
}

// ---------------------------------------------------------------------------
// Reads and statements for one connection
// ---------------------------------------------------------------------------

export function releaseRef({ manifest, checkpoint }: StoredRelease): ReleaseRef {
  return {
    releaseId: manifest.releaseId,
    manifestSha256: sha256String(canonicalJson(manifest)),
    checkpointSha256: checkpoint === null || checkpoint === undefined ? null : sha256String(canonicalJson(checkpoint)),
  };
}

function parseJson(value: unknown): unknown {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

async function scalar<T>(conn: SqlExecutor, sql: string, params?: unknown[]): Promise<T> {
  const [row] = await conn.query<{ value: T }>(sql, params);
  return row!.value;
}

/** Null until a baseline is admitted, when the legacy flow still applies. */
export async function readPublicationBase(conn: SqlExecutor): Promise<PublicationBase | null> {
  const base = await scalar<unknown>(conn, 'SELECT activist_radar.publication_base() AS value');
  return base === null ? null : PublicationBaseSchema.parse(parseJson(base));
}

export function readPolicyRevision(conn: SqlExecutor): Promise<number> {
  return scalar(conn, 'SELECT activist_radar.policy_revision() AS value');
}

/** Whatever blocks the next refresh, build or rollback; null when the slot is free. */
export async function readPendingPublication(conn: SqlExecutor): Promise<PendingPublication | null> {
  const [row] = await conn.query<{ intent_text: string; intent_sha256: string; state: PendingPublication['state']; sequence: number | null }>(
    'SELECT intent_text, intent_sha256, state, sequence FROM activist_radar.publication_slot',
  );
  return row
    ? { intent: PublicationIntentSchema.parse(JSON.parse(row.intent_text)), intentSha256: row.intent_sha256, state: row.state, sequence: row.sequence }
    : null;
}

/** Both pointer pairs and the pending slot. Cleanup must read this in the transaction that deletes. */
export async function readProtectedReleaseIds(conn: SqlExecutor): Promise<string[]> {
  const rows = await conn.query<{ release_id: string }>('SELECT release_id FROM activist_radar.protected_releases ORDER BY release_id');
  return rows.map((row) => row.release_id);
}

/**
 * The protected path. Null means no safe release, which guests see as 503; never fall back to another source.
 * Data reads join `guest_releases($n)` in their own statement. See the reader boundary in src/shared/publication.ts.
 */
export async function readGuestReleases(conn: SqlExecutor, restoreId: string): Promise<GuestReleases | null> {
  return parseGuestRows(await conn.query('SELECT * FROM activist_radar.guest_releases($1)', [restoreId]));
}

/** NOT PROTECTED: the committed pair of a database that never admitted a baseline. Only for readers configured without a restore ID. */
export async function readUnprotectedLegacyReleases(conn: SqlExecutor): Promise<GuestReleases | null> {
  return parseGuestRows(await conn.query('SELECT * FROM activist_radar.unprotected_legacy_releases'));
}

function parseGuestRows(rows: Array<Record<string, unknown>>): GuestReleases | null {
  const guest = (slot: 'current' | 'previous') => {
    const row = rows.find((candidate) => candidate.slot === slot);
    return row === undefined ? null : GuestReleaseSchema.parse({
      releaseId: row.release_id,
      builtAt: row.built_at,
      sourceMode: row.source_mode,
      filingCoverage: parseJson(row.filing_coverage),
      servedSequence: row.served_sequence,
    });
  };
  const current = guest('current');
  return current && { current, previous: guest('previous') };
}

/** The manifest and checkpoint exactly as stored, which a verifier needs, and the digests that the database computes from them. */
export async function readStoredRelease(conn: SqlExecutor, releaseId: string): Promise<{ stored: StoredRelease; ref: ReleaseRef }> {
  const [row] = await conn.query<{ manifest_json: unknown; checkpoint_json: unknown; ref: unknown }>(
    `SELECT r.manifest_json, k.checkpoint_json, activist_radar.release_ref(r.release_id) AS ref FROM activist_radar.releases r
     LEFT JOIN activist_radar.release_checkpoints k ON k.release_id = r.release_id WHERE r.release_id = $1`,
    [releaseId],
  );
  if (!row) throw new PublicationError('invalid', `Release ${releaseId} is not in the database`);
  const { data: ref } = ReleaseRefSchema.safeParse(parseJson(row.ref));
  if (!ref) throw new PublicationError('invalid', `The manifest of ${releaseId} names another release`);
  return { stored: { manifest: parseJson(row.manifest_json) as ReleaseManifest, checkpoint: parseJson(row.checkpoint_json) }, ref };
}

/**
 * Names the reservation that the current transaction commits, before it moves the pointer. The database compares it with the
 * pending one, so a stale job cannot use a reservation that replaced its own. It ends with the transaction. Pass what the
 * job itself reserved. Reading the slot again at commit time would claim whatever reservation is there by then.
 */
export async function claimReservation(conn: SqlExecutor, { intentSha256, sequence }: Pick<PendingPublication, 'intentSha256' | 'sequence'>): Promise<void> {
  await conn.query("SELECT set_config('activist_radar.publication_claim', $1, TRUE)", [`${intentSha256}:${sequence}`]);
}

/**
 * The emergency close. Takes effect in its own statement, without the publication locks or the journal, even while a
 * publication is pending or frozen. It is not durable: follow it with `withdrawRelease`, or the next writer step journals it.
 */
export async function denyRelease(target: PublicationTarget, releaseId: string, reason: string): Promise<PendingWithdrawal> {
  const revision = await withDatabase(target, (transact) => transact((conn) =>
    scalar<number>(conn, 'SELECT activist_radar.publication_deny($1, $2) AS value', [releaseId, reason])));
  return { durable: false, releaseId, revision };
}

// ---------------------------------------------------------------------------
// Locks
// ---------------------------------------------------------------------------

type Transact = <T>(run: (conn: SqlExecutor) => Promise<T>) => Promise<T>;

async function withDatabase<T>(target: PublicationTarget, run: (transact: Transact) => Promise<T>): Promise<T> {
  const db = await openDatabase(target);
  try {
    return await run((step) => db.withWriteTransaction(step).catch((error: unknown) => { throw asPublicationError(error); }));
  } finally {
    await db.close();
  }
}

/**
 * Holds the refresh lock, then the build lock. Every transaction fences both before it does anything, so neither lock
 * can change hands until it ends. Keep object storage and journal calls outside `transact`.
 */
export async function withPublicationLocks<T>(target: PublicationTarget, run: (transact: Transact) => Promise<T>): Promise<T> {
  const { releasesDir, databaseUrl } = target;
  const refreshLock = await acquireBuildLock(join(releasesDir, '.refresh'), { databaseUrl, lockName: 'activist_radar:refresh' });
  try {
    const buildLock = await acquireBuildLock(releasesDir, { databaseUrl });
    try {
      return await withDatabase(target, (transact) => run((step) => transact(async (conn) => {
        await refreshLock.fence(conn);
        await buildLock.fence(conn);
        return step(conn);
      })));
    } finally {
      await buildLock.release();
    }
  } finally {
    await refreshLock.release();
  }
}

/**
 * After a failed step has rolled back: a conflict freezes further writes. An unsafe release is also denied, which closes the
 * reads that depend on it. An outage changes nothing, and neither does an admission before there is a baseline: the site goes on.
 */
async function freezeOnDamage<T>(transact: Transact, run: () => Promise<T>, step: WriterStep = 'ordinary'): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof PublicationError && (error.code === 'conflict' || error.code === 'unsafe')) {
      await transact(async (conn) => {
        if (step === 'admit' && await isUnprotected(conn)) return;
        if (error.releaseId) await conn.query('SELECT activist_radar.publication_deny($1, $2)', [error.releaseId, error.message]);
        await conn.query('SELECT activist_radar.publication_freeze($1)', [error.message]);
      });
    }
    throw error;
  }
}

/** Freezes one exact intent in the slot. The slot then blocks every other publication until it is settled. */
export async function proposePublication(target: PublicationTarget, intent: PublicationIntent): Promise<PendingPublication> {
  const parsed = PublicationIntentSchema.parse(intent);
  return withPublicationLocks(target, (transact) => freezeOnDamage(transact, () => transact(async (conn) => {
    await conn.query('SELECT activist_radar.publication_propose($1)', [canonicalJson(parsed)]);
    return (await readPendingPublication(conn))!;
  })));
}

// ---------------------------------------------------------------------------
// Journaled writer steps
// ---------------------------------------------------------------------------

/** Allows the fake journal on embedded PGlite, or on a loopback database whose name starts with `ar_fixture`. */
export function assertJournalTarget(environment: string, databaseUrl: string | undefined): void {
  if (environment !== LOCAL_FIXTURE_ENVIRONMENT || !databaseUrl?.trim()) return;
  const url = URL.canParse(databaseUrl) ? new URL(databaseUrl) : null;
  if (!url || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || !url.pathname.startsWith('/ar_fixture')
    || [...url.searchParams.keys()].some((key) => key.toLowerCase().startsWith('host'))) {
    throw new PublicationError('invalid', 'The local fixture journal cannot be used with a remote database');
  }
}

interface WriterContext extends PublicationWriter {
  transact: Transact;
  /** The journal as this step verified it under both locks, plus each entry the step appended and read back. */
  chain: VerifiedEntry[];
  /** What this step already read back from object storage. See `FreshReleaseVerifier`. */
  downloaded: Map<string, number>;
}

const closeReads = (conn: SqlExecutor) => conn.query('SELECT activist_radar.publication_close_reads()');

/** For a database that can never follow the journal again. Lifting a freeze does not help it. */
export const EMPTY_DATABASE = 'Take another, empty database: a restore rebuilds that one from the bucket';

const notOwner = () => new PublicationError('blocked',
  'This database does not own the journal under the configured restore ID. Only restoreProtectedReads can continue here');

/**
 * `ordinary` steps need an open restore gate with the writer's own ID. `admit` comes before the gate and `restore` opens it,
 * so those two may run without it, but journal nothing except their own marker until then. `reopen` is an ordinary step that
 * does not catch up with a journal that went on without this database.
 */
type WriterStep = 'ordinary' | 'admit' | 'restore' | 'reopen';

/** Runs one writer step under both locks, after the journal and database are proven to agree. */
async function withWriter<T>(
  target: PublicationTarget, writer: PublicationWriter, run: (context: WriterContext) => Promise<T>, step: WriterStep = 'ordinary',
): Promise<T> {
  assertJournalTarget(writer.journal.environment, target.databaseUrl);
  RestoreIdSchema.parse(writer.restoreId);
  return withPublicationLocks(target, (transact) => freezeOnDamage(transact, async () => {
    const context: WriterContext = { ...writer, transact, chain: [], downloaded: new Map() };
    if (step === 'restore') await transact(closeReads);
    await reconcile(context, step);
    return run(context);
  }, step));
}

interface JournalHead {
  generation: number;
  marker_sha256: string | null;
  superseded: boolean | null;
  unjournaled: number;
  /** The restore gate. Null while closed. */
  restore_id: string | null;
  /** The publication in progress. */
  pending_sha256: string | null;
  denied: string[];
}

async function readHead(conn: SqlExecutor): Promise<JournalHead> {
  const [row] = await conn.query<JournalHead & Record<string, unknown>>(`
    SELECT coalesce(max(generation), 0) AS generation,
      (SELECT marker_sha256 FROM activist_radar.publication_markers ORDER BY generation DESC LIMIT 1) AS marker_sha256,
      (SELECT superseded FROM activist_radar.publication_markers ORDER BY generation DESC LIMIT 1) AS superseded,
      (SELECT count(*)::INTEGER FROM activist_radar.release_denials WHERE generation IS NULL) AS unjournaled,
      (SELECT restore_id FROM activist_radar.publication_control) AS restore_id,
      (SELECT intent_sha256 FROM activist_radar.publication_slot) AS pending_sha256,
      (SELECT coalesce(jsonb_agg(release_id), '[]') FROM activist_radar.release_denials) AS denied
    FROM activist_radar.publication_markers`);
  return row!;
}

/** The parts of a control export that recovery reads. Loose, because the whole export is compared byte for byte. */
const ControlExportSchema = z.looseObject({
  superseded: z.array(z.int()),
  denials: z.array(z.looseObject({ releaseId: z.string(), revision: z.int(), reason: z.string(), deniedAt: z.string(), generation: z.int() })),
});

interface VerifiedEntry extends JournalEntry {
  marker: PublicationMarker;
  /** Parsed when it is first read, because a step uses at most two of them and each one holds the whole history. */
  readonly control: z.infer<typeof ControlExportSchema>;
  /** Lets go of the export once it is verified. Reading it or `control` after that throws. */
  dropExport(): void;
}

/** Entries read at a time. */
const JOURNAL_READS = 16;

/**
 * Walks the signed chain on from `chain`, which it extends: by default from the first marker. A gap, fork, bad signature or
 * altered export is a conflict. Every export is checked, but only the last one and those that `keepsExport` names stay in memory.
 * ponytail: every step reads every generation once. Start from a verified segment once the journal has thousands.
 */
export async function verifyJournal(
  journal: PublicationJournal, publicKey: string, chain: VerifiedEntry[] = [], keepsExport: (generation: number) => boolean = () => true,
): Promise<VerifiedEntry[]> {
  const key = createPublicKey(publicKey);
  const head = await journal.headGeneration();
  while (chain.length < head) {
    const first = chain.length + 1;
    // Settled, so the entries are judged in order: an outage further on cannot hide damage before it, or the reverse.
    const reads = await Promise.allSettled(Array.from({ length: Math.min(JOURNAL_READS, head - first + 1) }, (_, index) => journal.read(first + index)));
    for (const read of reads) {
      const previous = chain.at(-1);
      chain.push(verifyEntry(journal.environment, key, previous, chain.length + 1, read));
      if (previous && !keepsExport(previous.marker.generation)) previous.dropExport();
    }
  }
  return chain;
}

function verifyEntry(
  environment: string, key: KeyObject, previous: VerifiedEntry | undefined, generation: number, read: PromiseSettledResult<JournalEntry | null>,
): VerifiedEntry {
  const invalid = (problem: string) => new PublicationError('conflict', `Journal generation ${generation} ${problem}`);
  const malformed = (error: unknown) => (error instanceof SyntaxError ? invalid('is not valid JSON') : error);
  const parse = (text: string): unknown => {
    try { return JSON.parse(text); } catch (error) { throw malformed(error); }
  };
  if (read.status === 'rejected') throw malformed(read.reason);
  if (!read.value) throw invalid('is missing');
  const { data: entry } = JournalEntrySchema.safeParse(read.value);
  if (!entry) throw invalid('is not a valid entry');
  if (!verify(null, Buffer.from(entry.markerText, 'utf8'), key, Buffer.from(entry.signature, 'base64'))) throw invalid('has an invalid signature');
  const parsed = PublicationMarkerSchema.safeParse(parse(entry.markerText));
  if (!parsed.success) throw invalid('is not a valid marker');
  const marker = parsed.data;
  if (marker.generation !== generation || marker.environment !== environment
    || marker.previousSha256 !== (previous ? sha256String(previous.markerText) : null)) throw invalid('does not continue the chain');
  if (sha256String(entry.controlExport) !== marker.controlExportSha256) throw invalid('does not match its control export');
  const { markerText, signature } = entry;
  let controlExport: string | null = entry.controlExport;
  let control: VerifiedEntry['control'] | undefined;
  return {
    markerText,
    signature,
    marker,
    get controlExport() {
      if (controlExport === null) throw new Error(`The control export of journal generation ${generation} was not kept`);
      return controlExport;
    },
    get control() {
      control ??= ControlExportSchema.safeParse(parse(this.controlExport)).data;
      if (!control) throw invalid('is not a valid control export');
      return control;
    },
    dropExport() { controlExport = null; control = undefined; },
  };
}

/** Why the journal and its receipt do not agree, or null. A `conflict` says that the journal lost what was acknowledged. */
function receiptProblem(chain: VerifiedEntry[], receipt: JournalReceipt | null): PublicationError | null {
  if (receipt && (chain.length < receipt.generation || sha256String(chain[receipt.generation - 1]!.markerText) !== receipt.markerSha256)) {
    return new PublicationError('conflict', `The journal no longer has the entry of generation ${receipt.generation} that its receipt names`);
  }
  // Every step records what it read back before anyone can write the next entry.
  if (chain.length > (receipt?.generation ?? 0) + 1) {
    return new PublicationError('blocked', `The journal is at generation ${chain.length} but its receipt is at ${receipt?.generation ?? 0}. Repeat the step. If that does not help, the receipt was lost`);
  }
  return null;
}

/** What the database must export at `generation`. A superseded marker changed nothing but these two fields. */
function expectedExport(chain: VerifiedEntry[], generation: number, superseded: boolean | null): string {
  if (!superseded) return chain[generation - 1]!.controlExport;
  const before = chain[generation - 2]!.control;
  return canonicalJson({ ...before, generation, superseded: [...before.superseded, generation] });
}

/**
 * Brings back journaled denials, proves that the journal still has what it acknowledged and that the database holds the
 * journaled state, applies what it missed, then journals new denials.
 */
async function reconcile(context: WriterContext, step: WriterStep): Promise<void> {
  const { chain, journal, journalPublicKey, receipts, transact } = context;
  // Before the journal, which may only be longer by then.
  const receipt = JournalReceiptSchema.nullable().parse(await receipts.read());
  const head = await transact(readHead);
  // Besides the last one, `expectedExport` needs the one that the database is at, or the one before it.
  await verifyJournal(journal, journalPublicKey, chain, (generation) => generation === head.generation || generation === head.generation - 1);
  const trusted = chain.at(-1);
  // Parsed before the database sees it, which would report a signed export that is not valid as an outage.
  const denials = trusted && JSON.stringify({ denials: trusted.control.denials });
  const contradicted = async (error: unknown): Promise<never> => {
    if (!(error instanceof PublicationError)) throw error;
    // This database cannot be brought to the journaled state, so what it serves is stale or altered.
    await transact(closeReads);
    throw new PublicationError('conflict', error.message, { cause: error, releaseId: error.releaseId ?? undefined });
  };
  // First, and in its own transaction, so a restored database stops serving withdrawn releases whatever happens next.
  if (denials) await transact((conn) => conn.query('SELECT activist_radar.publication_import_denials($1)', [denials])).catch(contradicted);
  const problem = receiptProblem(chain, receipt);
  if (receipt && problem?.code === 'conflict') {
    // A withdrawal may be missing. Only a database that applied the acknowledged entry itself still has it.
    await transact(async (conn) => {
      const applied = await conn.query('SELECT 1 FROM activist_radar.publication_markers WHERE generation = $1 AND marker_sha256 = $2', [receipt.generation, receipt.markerSha256]);
      if (applied.length === 0) await closeReads(conn);
    });
  }
  if (problem) throw problem;
  if (head.generation > chain.length) {
    // The journal lost its tail. That says nothing against the release being served.
    throw new PublicationError('conflict', `The database is at generation ${head.generation} but the journal is at ${chain.length}`);
  }
  // The step that wrote it may have died before it could.
  if (trusted && chain.length !== receipt?.generation) await receipts.record({ generation: chain.length, markerSha256: sha256String(trusted.markerText) });
  const missed = chain.slice(head.generation);
  if (step === 'reopen' && missed.length > 0 && !(missed.length === 1 && isBegunHere(head, missed[0]!))) {
    await transact(closeReads);
    throw new PublicationError('blocked', `This database is an older copy: the journal has ${chain.length} entries and it knows ${head.generation}. Its withdrawals are brought up to date and it shows nothing now. Set a new ACTIVIST_RESTORE_ID, here and on the site, then repeat this`);
  }
  if (head.generation > 0 && step !== 'restore' && missed.some(({ marker }) => marker.kind === 'restore')) {
    // Another database took over, or a restore stopped halfway. Nothing is damaged, so close without freezing.
    await transact(closeReads);
    throw notOwner();
  }
  const ordinary = step === 'ordinary' || step === 'reopen';
  // Before applying anything. Reads stay as they are: this may be a job with the wrong ID on a healthy database.
  if (head.generation > 0 && ordinary && head.restore_id !== context.restoreId) throw notOwner();
  try {
    if (head.generation > 0 && (sha256String(chain[head.generation - 1]!.markerText) !== head.marker_sha256
      || expectedExport(chain, head.generation, head.superseded) !== await transact((conn) => scalar(conn, 'SELECT activist_radar.publication_export() AS value')))) {
      throw new PublicationError('conflict', 'The control state no longer matches its last journaled export');
    }
    // One step behind is an interrupted apply. Further behind is an older copy, which can only catch up on policy and handoffs.
    for (const [index, { marker, markerText }] of missed.entries()) {
      if (marker.kind !== 'policy' && marker.kind !== 'restore' && head.generation + index + 1 < chain.length) {
        throw new PublicationError('conflict', `The database is older than journal generation ${marker.generation}, which needs releases it does not have. ${EMPTY_DATABASE}`);
      }
      await applyMarker(transact, markerText, head.restore_id === context.restoreId);
    }
  } catch (error) {
    const stuck = step === 'restore' && error instanceof PublicationError && !error.message.endsWith(EMPTY_DATABASE);
    await contradicted(stuck ? new PublicationError(error.code, `${error.message}. ${EMPTY_DATABASE}`, { cause: error, releaseId: error.releaseId ?? undefined }) : error);
  }
  await transact((conn) => conn.query('SELECT activist_radar.assert_pending_consistent()'));
  if (ordinary) await journalDenials(context);
}

/** Whether an entry that this database has not applied is the last step of its own, which only lost its end. */
function isBegunHere({ denied, pending_sha256 }: JournalHead, { control, marker }: VerifiedEntry): boolean {
  if (marker.kind === 'policy') return control.denials.every(({ releaseId }) => denied.includes(releaseId));
  return marker.intentSha256 !== null && marker.intentSha256 === pending_sha256;
}

async function journalDenials(context: WriterContext): Promise<void> {
  const { generation, unjournaled } = await context.transact(readHead);
  if (generation > 0 && unjournaled > 0) await writeMarker(context, { kind: 'policy' });
}

async function applyMarker(transact: Transact, markerText: string, ownsJournal = true): Promise<PublicationReceipt> {
  return transact(async (conn) => {
    const receipt = PublicationReceiptSchema.parse(JSON.parse(
      await scalar<string>(conn, 'SELECT activist_radar.publication_apply($1) AS value', [markerText])));
    // Only the owner may let its own denial overtake a confirmation. In a copy, another database may already serve it.
    // Throwing rolls the marker back.
    if (receipt.superseded && !ownsJournal) {
      throw new PublicationError('conflict', `A denial in this database contradicts the confirmation in journal generation ${receipt.generation}`);
    }
    return receipt;
  });
}

async function writeMarker(
  { chain, journal, journalPublicKey, now, receipts, restoreId, transact }: WriterContext,
  step: Pick<PublicationMarker, 'kind'> & Partial<Pick<PublicationMarker, 'sequence' | 'intentSha256' | 'baseline' | 'requestedBy' | 'reason'>>,
): Promise<PublicationReceipt> {
  const { draft, controlExport } = await transact(async (conn) => {
    const head = await readHead(conn);
    if (step.kind !== 'baseline' && step.kind !== 'restore' && head.restore_id !== restoreId) throw notOwner();
    const fields = {
      version: 1 as const,
      environment: journal.environment,
      generation: head.generation + 1,
      previousSha256: head.marker_sha256,
      at: (now?.() ?? new Date()).toISOString(),
      sequence: null, intentSha256: null, baseline: null, requestedBy: null, reason: null,
      ...step,
      policyRevision: await readPolicyRevision(conn),
    };
    const preview = await scalar<string>(conn, 'SELECT activist_radar.publication_preview($1) AS value', [canonicalJson(fields)]);
    return { draft: fields, controlExport: preview };
  });
  const marker = PublicationMarkerSchema.parse({ ...draft, controlExportSha256: sha256String(controlExport) });
  const markerText = canonicalJson(marker);
  await journal.append(marker.generation, { markerText, controlExport });
  await verifyJournal(journal, journalPublicKey, chain, () => false);
  if (chain.length !== marker.generation || chain.at(-1)!.markerText !== markerText) {
    throw new PublicationError('conflict', `Journal generation ${marker.generation} did not read back as written`);
  }
  await receipts.record({ generation: marker.generation, markerSha256: sha256String(markerText) });
  return applyMarker(transact, markerText);
}

/**
 * Restores the release from objects and requires exactly the expected manifest, checkpoint and inputs. Anything else only stops
 * the step, like an outage, which passes through: a backup that is wrong says nothing against the rows that guests read.
 */
async function requireFresh({ downloaded, verifyRelease }: WriterContext, stored: StoredRelease, expected: ReleaseRef): Promise<void> {
  const refuse = (why: string, cause?: unknown) => new PublicationError('invalid', `Release ${expected.releaseId} did not verify from object storage: ${why}`, { cause });
  const { inputs, ...found } = await verifyRelease(stored, downloaded).catch((error: unknown) => {
    throw error instanceof CorruptReleaseError ? refuse(error.message, error) : error;
  });
  if ([releaseRef(stored), found].some((ref) => canonicalJson(ref) !== canonicalJson(expected))) throw refuse('it has another manifest or checkpoint');
  if (canonicalJson(inputs) !== canonicalJson(ReleaseManifestSchema.parse(stored.manifest).inputs)) throw refuse('it has other inputs');
}

/**
 * The same for a release that guests can read or could until now, checking its database rows first. A denied one is not checked:
 * guests never read it again, so its damage must not stop the release that replaces it. The preview refuses to serve it.
 * `previewChecksRows` leaves the slow digest of all rows to the preview that follows, which reports it in the same way.
 */
async function requireServedFresh(context: WriterContext, expected: ReleaseRef, previewChecksRows = false): Promise<void> {
  const stored = await context.transact(async (conn) => {
    if ((await conn.query('SELECT 1 FROM activist_radar.release_denials WHERE release_id = $1', [expected.releaseId])).length > 0) return null;
    const unlessMatching = " WHERE activist_radar.release_ref($1::JSONB ->> 'releaseId') IS DISTINCT FROM $1::JSONB";
    await conn.query(`SELECT activist_radar.assert_release_intact($1::JSONB)${previewChecksRows ? unlessMatching : ''}`, [canonicalJson(expected)]);
    return (await readStoredRelease(conn, expected.releaseId)).stored;
  });
  if (stored) await requireFresh(context, stored, expected);
}

/**
 * Once per database: serves the committed pair at sequence 0. Leave `previous` null when it cannot be verified.
 * Repeating the same admission returns its original receipt.
 */
export async function admitBaseline(
  target: PublicationTarget, writer: PublicationWriter, baseline: { current: string; previous: string | null },
): Promise<PublicationReceipt> {
  return withWriter(target, writer, async (context) => {
    const [admitted] = await context.transact((conn) => conn.query<{ marker_text: string; receipt_text: string }>(
      "SELECT marker_text, receipt_text FROM activist_radar.publication_markers WHERE kind = 'baseline'"));
    if (admitted) {
      const { baseline: original } = PublicationMarkerSchema.parse(JSON.parse(admitted.marker_text));
      if (original?.current.releaseId !== baseline.current || (original.previous?.releaseId ?? null) !== baseline.previous) {
        throw new PublicationError('blocked', 'A different baseline was already admitted');
      }
      return PublicationReceiptSchema.parse(JSON.parse(admitted.receipt_text));
    }
    const verified = async (releaseId: string) => {
      const { stored, ref } = await context.transact((conn) => readStoredRelease(conn, releaseId));
      await requireFresh(context, stored, ref);
      return ref;
    };
    return writeMarker(context, {
      kind: 'baseline',
      baseline: { current: await verified(baseline.current), previous: baseline.previous === null ? null : await verified(baseline.previous) },
    });
  }, 'admit');
}

/**
 * The only way to open protected reads: after the baseline is admitted, and again whenever this database is restored or
 * copied. It closes reads first, brings back every journaled denial, catches up with the journal, and verifies the served
 * releases from objects. If the database is too old, damaged or frozen, reads stay closed. It opens them under
 * `writer.restoreId`, which must be new for each restored copy. See the reader boundary in src/shared/publication.ts.
 *
 * It then takes the journal over exclusively by appending a `restore` marker as the next generation. If the old database
 * journaled anything during the verification, that generation is taken, so this fails with reads closed: run it again. Once
 * the marker is in, the old database can no longer journal, so it cannot report a durable withdrawal that this one missed.
 *
 * After a crash on the same database, run `reconcilePublication` first. Only that finishes a confirmation that a later denial
 * overtook. Here it counts as another database's confirmation, which a denial made only in this copy must not reverse.
 *
 * This database's own denials hold throughout, but are journaled last, once it owns the journal. If only that append fails,
 * this throws with reads already open, without the denied releases, and the next writer step journals them.
 */
export async function restoreProtectedReads(target: PublicationTarget, writer: PublicationWriter): Promise<PublicationReceipt> {
  return withWriter(target, writer, async (context) => {
    const served = await context.transact((conn) => conn.query<{ ref: unknown }>(`
      SELECT jsonb_build_object('releaseId', a.release_id, 'manifestSha256', a.manifest_sha256, 'checkpointSha256', a.checkpoint_sha256) AS ref
      FROM activist_radar.served_pointer s JOIN activist_radar.release_allows a ON a.release_id IN (s.current_release_id, s.previous_release_id)
      WHERE NOT EXISTS (SELECT 1 FROM activist_radar.release_denials d WHERE d.release_id = a.release_id)`));
    for (const { ref } of served) await requireServedFresh(context, ReleaseRefSchema.parse(parseJson(ref)));
    const { generation } = await context.transact(readHead);
    if (generation === 0) throw new PublicationError('blocked', 'Admit a baseline before opening protected reads');
    if (await writer.journal.headGeneration() !== generation) {
      throw new PublicationError('blocked', 'The journal moved while the releases were being verified. Run the restore again');
    }
    const receipt = await writeMarker(context, { kind: 'restore' });
    await context.transact((conn) => conn.query('SELECT activist_radar.publication_open_reads($1)', [writer.restoreId]));
    await journalDenials(context);
    return receipt;
  }, 'restore');
}

/**
 * For a restore that finds reads open under its own ID: it already ran, or this copy was put in the place of the original and
 * kept its ID. Finishes the last step of this database, denials that only it has included. If the journal has more than that,
 * it closes reads, with every journaled denial in place, and throws `blocked`: the copy needs a restore under a new ID.
 */
export async function recheckProtectedReads(target: PublicationTarget, writer: PublicationWriter): Promise<void> {
  await withWriter(target, writer, () => Promise.resolve(), 'reopen');
}

// ---------------------------------------------------------------------------
// Rebuild
// ---------------------------------------------------------------------------

const RebuildExportSchema = z.looseObject({
  served: PublicationBaseSchema.shape.served,
  allows: z.array(z.looseObject({ ...ReleaseRefSchema.shape, rowsSha256: z.string() })),
  reservations: z.array(z.looseObject({ sequence: z.int(), intent: z.string().nullable() })),
});
type ApprovedRelease = z.infer<typeof RebuildExportSchema>['allows'][number];

/** The site as the last journal entry left it, proven by the journal and its receipt alone. */
export interface JournaledState {
  environment: string;
  entries: number;
  /** When the last entry was written. */
  at: string;
  current: ApprovedRelease;
  previous: ApprovedRelease | null;
  denied: string[];
  /** Per release the `workflowRun` that published it, which names the version of the app. Not for the releases of the baseline. */
  publishedBy: Record<string, string>;
  controlExport: string;
  /** Per entry its marker, the served pair it led to and the intent it reserved. */
  history: string;
}

/** Changes nothing. Unlike a step of a database that has a state of its own, this needs the receipt: nothing else shows that the journal is whole. */
export async function readJournaledState({ journal, journalPublicKey, receipts }: PublicationWriter): Promise<JournaledState> {
  const receipt = JournalReceiptSchema.nullable().parse(await receipts.read());
  if (!receipt) throw new PublicationError('blocked', 'There is no receipt, so nothing shows that the journal is complete. Check R2_RECEIPT_BUCKET. If it is right, the receipt was lost');
  const chain: VerifiedEntry[] = [];
  const history: Array<{ marker: string; served: unknown; intent: string | null }> = [];
  const note = ({ control, marker, markerText }: VerifiedEntry) => {
    const { data } = RebuildExportSchema.safeParse(control);
    if (!data) throw new PublicationError('conflict', `Journal generation ${marker.generation} is not a valid control export`);
    history.push({ marker: markerText, served: data.served, intent: marker.kind === 'reserve' ? data.reservations.find(({ sequence }) => sequence === marker.sequence)?.intent ?? null : null });
    return data;
  };
  await verifyJournal(journal, journalPublicKey, chain, (generation) => { note(chain[generation - 1]!); return false; });
  const problem = receiptProblem(chain, receipt);
  if (problem) throw problem;
  const last = chain.at(-1)!;
  const { served, allows } = note(last);
  const approved = (releaseId: string | null) => allows.find((allow) => allow.releaseId === releaseId) ?? null;
  return {
    environment: journal.environment, entries: chain.length, at: last.marker.at,
    current: approved(served.currentReleaseId)!, previous: approved(served.previousReleaseId),
    denied: last.control.denials.map(({ releaseId }) => releaseId),
    publishedBy: Object.fromEntries(history.flatMap(({ intent }) => (intent === null ? [] : [PublicationIntentSchema.parse(JSON.parse(intent))]))
      .filter(({ operation }) => operation === 'publish').map(({ target, workflowRun }) => [target.releaseId, workflowRun])),
    controlExport: last.controlExport, history: JSON.stringify(history),
  };
}

/**
 * Brings `state` back into a database that has only its migrations, for when the original is lost and no current copy of it
 * exists. `build` writes the rows of one release from objects, with `rowsOnly`, or says why this code or those objects
 * cannot, with advice unless it is the code. Of a withdrawal only the problem stays. An outage must throw instead. Reads stay
 * closed: `restoreProtectedReads` comes next, as on any restored copy.
 *
 * The journaled denials come first, before a row exists. A denied release is built too if it can be, because the next refresh
 * goes on from the committed one. If only the previous release cannot be built as it was approved, it is denied, and the returned
 * reason says why. If the current one cannot and is not denied, or none can, this throws `invalid` and denies nothing: that is
 * how code of the wrong version looks. It can be repeated after any interruption.
 */
export async function rebuildFromJournal(
  target: PublicationTarget, writer: PublicationWriter, state: JournaledState, build: (release: ReleaseRef) => Promise<{ problem: string; advice?: string } | null>,
): Promise<{ leftOut: string | null }> {
  assertJournalTarget(writer.journal.environment, target.databaseUrl);
  await withPublicationLocks(target, (transact) => transact(async (conn) => {
    const used = await conn.query('SELECT 1 FROM activist_radar.release_pointer UNION ALL SELECT 1 FROM activist_radar.publication_markers');
    if (used.length > 0 || !await isUnprotected(conn)) throw new PublicationError('blocked', 'Only a database without any release can be rebuilt');
    // Of an attempt that stopped. No pointer names them, and the journal may have moved on since.
    await conn.query('DELETE FROM activist_radar.releases');
    await conn.query('DELETE FROM activist_radar.release_reservations');
    await conn.query('SELECT activist_radar.publication_import_denials($1)', [state.controlExport]);
  }));
  let leftOut: string | null = null;
  const failed: string[] = [];
  let rebuilt = 0;
  // The current one first, so that nothing is denied for a rebuild that cannot succeed.
  for (const { rowsSha256, releaseId, manifestSha256, checkpointSha256 } of [state.current, state.previous].filter((release) => release !== null)) {
    const ref = { releaseId, manifestSha256, checkpointSha256 };
    let misfit = await build(ref);
    const denied = await withPublicationLocks(target, (transact) => transact(async (conn) => {
      if (misfit === null && !await scalar<boolean>(conn, `SELECT activist_radar.release_ref($1) IS NOT DISTINCT FROM $2::JSONB
        AND activist_radar.release_rows_sha256($1) IS NOT DISTINCT FROM $3 AS value`, [releaseId, canonicalJson(ref), rowsSha256])) {
        misfit = { problem: 'This version of the app writes other rows for it than the ones that were approved.' };
        await conn.query('DELETE FROM activist_radar.releases WHERE release_id = $1', [releaseId]);
      }
      return (await conn.query('SELECT 1 FROM activist_radar.release_denials WHERE release_id = $1', [releaseId])).length > 0;
    }));
    if (misfit === null) {
      rebuilt++;
      continue;
    }
    const by = state.publishedBy[releaseId];
    const { problem, advice = by ? `Use the version of the app that published it: ${by}.` : 'Use the version of the app that prepared it. "Restore" in docs/publication.md says how to find it.' } = misfit;
    failed.push(`${releaseId}: ${problem} ${advice}`);
    if (denied) continue;
    if (releaseId === state.current.releaseId) throw new PublicationError('invalid', `The live release ${releaseId} cannot be rebuilt. ${problem} ${advice}`);
    if (rebuilt === 0) break;
    await denyRelease(target, releaseId, `It could not be rebuilt from the bucket. ${problem}`);
    leftOut = problem;
  }
  if (rebuilt === 0) {
    throw new PublicationError('invalid', `No release can be rebuilt, so nothing was changed. The likely cause is the version of this app. ${failed.join(' ')} If their files are gone for good, see "Start over" in docs/publication.md`);
  }
  await withPublicationLocks(target, async (transact) => {
    if (await writer.journal.headGeneration() !== state.entries) throw new PublicationError('blocked', 'The journal moved while the releases were being rebuilt. Run the restore again');
    await transact((conn) => conn.query('SELECT activist_radar.publication_rebuild($1, $2)', [state.controlExport, state.history]));
  });
  return { leftOut };
}

type SettledState = 'reserved' | 'confirmed' | 'rejected' | 'abandoned';

/** The original receipt when this exact outcome already happened; throws when a different one did. */
async function settledReceipt(
  { transact }: WriterContext, intentSha256: string, sequence: number, kind: 'confirm' | 'reject' | 'abandon', state: SettledState,
): Promise<PublicationReceipt | null> {
  const [row] = await transact((conn) => conn.query<{ intent_sha256: string; state: SettledState; receipt_text: string | null }>(
    `SELECT r.intent_sha256, r.state, m.receipt_text FROM activist_radar.publication_reservations r
     LEFT JOIN activist_radar.publication_markers m ON m.sequence = r.sequence AND m.kind = $2
     WHERE r.sequence = $1`, [sequence, kind]));
  if (row?.intent_sha256 !== intentSha256) throw new PublicationError('invalid', `Sequence ${sequence} was not reserved for this intent`);
  if (row.state === 'reserved') return null;
  if (row.state !== state) throw new PublicationError('blocked', `Sequence ${sequence} was already ${row.state}`);
  return PublicationReceiptSchema.parse(JSON.parse(row.receipt_text!));
}

async function requirePending({ transact }: WriterContext, intentSha256: string, state: PendingPublication['state']): Promise<PendingPublication> {
  const pending = await transact(readPendingPublication);
  if (pending?.intentSha256 !== intentSha256) throw new PublicationError('invalid', 'This intent is not the pending publication');
  if (pending.state !== state) throw new PublicationError('blocked', `The pending publication is ${pending.state}, not ${state}`);
  return pending;
}

/**
 * Journals the next sequence for a proposal once its target, and the release a publish would displace, are
 * recoverable from object storage. `candidate` is the prepared release for a publish, which has no rows yet.
 */
export async function reservePublication(
  target: PublicationTarget, writer: PublicationWriter, request: { intentSha256: string; candidate: StoredRelease | null },
): Promise<PublicationReceipt> {
  return withWriter(target, writer, async (context) => {
    const pending = await context.transact(readPendingPublication);
    if (pending?.intentSha256 === request.intentSha256 && pending.state === 'reserved') {
      // The reservation was journaled before its acknowledgement was lost.
      const [row] = await context.transact((conn) => conn.query<{ receipt_text: string }>(
        "SELECT receipt_text FROM activist_radar.publication_markers WHERE kind = 'reserve' AND sequence = $1", [pending.sequence]));
      return PublicationReceiptSchema.parse(JSON.parse(row!.receipt_text));
    }
    const { intent } = await requirePending(context, request.intentSha256, 'proposed');
    if (intent.operation === 'publish') {
      if (!request.candidate) throw new PublicationError('invalid', 'A publish needs its prepared candidate');
      await requireFresh(context, request.candidate, intent.target);
      await requireServedFresh(context, intent.base.current);
    } else {
      await requireServedFresh(context, intent.target);
    }
    const floor = await context.transact((conn) => scalar<number>(conn, 'SELECT sequence_floor AS value FROM activist_radar.publication_control'));
    return writeMarker(context, { kind: 'reserve', intentSha256: request.intentSha256, sequence: floor + 1 });
  });
}

/** Serves the committed candidate, unless a denial overtakes it. Safe to repeat after a lost acknowledgement: it returns the original receipt. */
export async function confirmPublication(
  target: PublicationTarget, writer: PublicationWriter, { intentSha256, sequence }: { intentSha256: string; sequence: number },
): Promise<PublicationReceipt> {
  return withWriter(target, writer, async (context) => {
    const settled = await settledReceipt(context, intentSha256, sequence, 'confirm', 'confirmed');
    if (settled) return settled;
    const { intent } = await requirePending(context, intentSha256, 'committed');
    if (intent.operation === 'rollback') await requireServedFresh(context, intent.target, true);
    else await requireFresh(context, (await context.transact((conn) => readStoredRelease(conn, intent.target.releaseId))).stored, intent.target);
    const receipt = await writeMarker(context, { kind: 'confirm', intentSha256, sequence });
    if (receipt.superseded) throw new PublicationError('policy', 'A denial overtook this confirmation, so it served nothing. Reject the candidate');
    return receipt;
  });
}

/** Recovers from a committed candidate that cannot be served: restores the prior committed pair and burns the sequence. */
export async function rejectPublication(
  target: PublicationTarget, writer: PublicationWriter, { sequence, ...decision }: PublicationDecision & { sequence: number },
): Promise<PublicationReceipt> {
  const { intentSha256, requestedBy, reason } = PublicationDecisionSchema.parse(decision);
  return withWriter(target, writer, async (context) => {
    const settled = await settledReceipt(context, intentSha256, sequence, 'reject', 'rejected');
    if (settled) return settled;
    const { intent } = await requirePending(context, intentSha256, 'committed');
    await requireServedFresh(context, intent.base.current);
    return writeMarker(context, { kind: 'reject', intentSha256, sequence, requestedBy, reason });
  });
}

/**
 * Clears a publication that never committed. Repeating it returns the original receipt. A proposal is journaled too, without a
 * sequence: that takes the generation a reservation of a stopped job may still try to write. If that one landed first, this
 * fails, and repeating it abandons the reservation instead.
 */
export async function abandonPublication(
  target: PublicationTarget, writer: PublicationWriter, decision: PublicationDecision,
): Promise<PublicationReceipt> {
  // Before anything else: withdrawing already stops the reservation from committing.
  const { intentSha256, requestedBy, reason } = PublicationDecisionSchema.parse(decision);
  return withWriter(target, writer, async (context) => {
    // Holding both locks proves that no commit is still running.
    await context.transact((conn) => conn.query('SELECT activist_radar.publication_withdraw($1)', [intentSha256]));
    const [row] = await context.transact((conn) => conn.query<{ sequence: number }>(
      'SELECT sequence FROM activist_radar.publication_reservations WHERE intent_sha256 = $1', [intentSha256]));
    if (!row) {
      const [cancelled] = await context.transact((conn) => conn.query<{ receipt_text: string }>(
        `SELECT receipt_text FROM activist_radar.publication_markers
         WHERE kind = 'abandon' AND sequence IS NULL AND marker_text::JSONB ->> 'intentSha256' = $1`, [intentSha256]));
      if (cancelled) return PublicationReceiptSchema.parse(JSON.parse(cancelled.receipt_text));
      await requirePending(context, intentSha256, 'proposed');
      return writeMarker(context, { kind: 'abandon', intentSha256, requestedBy, reason });
    }
    const settled = await settledReceipt(context, intentSha256, row.sequence, 'abandon', 'abandoned');
    if (settled) return settled;
    await requirePending(context, intentSha256, 'reserved');
    return writeMarker(context, { kind: 'abandon', intentSha256, sequence: row.sequence, requestedBy, reason });
  });
}

/** Finishes an interrupted step and journals new denials without starting anything. Run it before every job. */
export async function reconcilePublication(target: PublicationTarget, writer: PublicationWriter): Promise<PendingPublication | null> {
  return withWriter(target, writer, ({ transact }) => transact(readPendingPublication));
}

/**
 * Denies the release at once, then returns only after reading that denial back from the verified journal. If it throws, the
 * denial still holds in this database but may not survive losing it: repeat the call until it returns.
 */
export async function withdrawRelease(
  target: PublicationTarget, writer: PublicationWriter, releaseId: string, reason: string,
): Promise<DurableWithdrawal> {
  assertJournalTarget(writer.journal.environment, target.databaseUrl);
  await denyRelease(target, releaseId, reason);
  return withWriter(target, writer, async ({ chain }) => {
    // Reconciling has journaled the denial, here or in an earlier attempt, and read it back.
    const denial = chain.at(-1)?.control.denials.find((candidate) => candidate.releaseId === releaseId);
    if (!denial) throw new PublicationError('blocked', `The denial of ${releaseId} is not journaled. A database needs an admitted baseline first`);
    const { revision, generation } = denial;
    return { durable: true, releaseId, revision, generation, markerSha256: sha256String(chain[generation - 1]!.markerText) };
  });
}
