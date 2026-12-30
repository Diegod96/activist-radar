/**
 * Test-only recovery records. The publication journal already signs denials, reservations, served pairs, the sequence floor
 * and notices. This chain adds what that journal does not hold: where each release's manifest, checkpoint and input map are,
 * reviewer decisions, and recheck progress exactly as its owner reported it. Every record is bound to one publication marker.
 *
 * It restores simple releases only: one known edition of every input. It never opens reads, publishes, reserves, chooses an
 * edition or decides what a recheck may spend. Records are signed by the fixture issuer and are not encrypted. Nothing in
 * src/ may import this file.
 */
import { verify } from 'node:crypto';
import { readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { exportReleaseSnapshot } from '../../src/cli/export-demo.ts';
import { readCheckpoint, writeCheckpointToDb, type Checkpoint } from '../../src/cli/refresh-state.ts';
import { buildRelease, releasesDirFor } from '../../src/db/builder.ts';
import { openDatabase } from '../../src/db/pg-client.ts';
import { asPublicationError, PublicationError, releaseRef, verifyJournal } from '../../src/db/publication.ts';
import { ReleaseManifestSchema, type ReleaseManifest } from '../../src/shared/contracts.ts';
import { canonicalJson, sha256Buffer, sha256String } from '../../src/shared/hash.ts';
import { JournalEntrySchema, PublicationIntentSchema, ReleaseRefSchema, type PublicationMarker, type ReleaseRef, type StoredRelease } from '../../src/shared/publication.ts';
import { hydrateManifestInputs, inputObjectKey } from '../../src/storage/r2-sync.ts';
import { createFreshReleaseVerifier } from '../../src/storage/release-verifier.ts';
import { FIXTURE_PUBLIC_KEY, type FakeJournal, type FakeObjects } from './fakes.ts';

/** The proposed limits of plan section 5. */
export const MAX_SHARD_BYTES = 4 * 1024 ** 2;
export const MAX_MAP_BYTES = 64 * 1024 ** 2;

export type BlockedReason =
  | 'damaged' | 'stale' | 'changed' | 'unrelated' | 'denied' | 'suspended' | 'uncertified' | 'unsupported' | 'moved' | 'not empty';

/** Nothing was restored or recorded. Any other error is an outage, which also restores nothing. */
export class RecoveryBlocked extends Error {
  override readonly name = 'RecoveryBlocked';
  readonly reason: BlockedReason;

  constructor(reason: BlockedReason, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.reason = reason;
  }
}

// ---------------------------------------------------------------------------
// What a record holds
// ---------------------------------------------------------------------------

const Sha = z.string().regex(/^[0-9a-f]{64}$/);
const Count = z.int().min(0);
const Time = z.iso.datetime();
const Text = z.string().regex(/\S/).max(1000);

/** The exact identity of a release. Its digests are also the names of its objects. */
const ReleaseRecordSchema = ReleaseRefSchema.extend({ checkpointSha256: Sha, mapSha256: Sha });
export type ReleaseRecord = z.infer<typeof ReleaseRecordSchema>;

const DecisionSchema = z.strictObject({
  revision: Count.min(1),
  /** `certify` allows showing a release again after a rollback, at one served sequence. */
  kind: z.enum(['approve', 'suspend', 'certify']),
  release: ReleaseRecordSchema,
  /** One exact input of that release, or null for all of it. */
  input: z.strictObject({ path: Text, sha256: Sha }).nullable(),
  sequence: Count.nullable(),
  /** The previous decision about the same thing. */
  supersedes: Count.nullable(),
  actor: Text, reason: Text, at: Time,
}).refine(({ kind, input, sequence }) => (kind === 'certify') === (sequence !== null) && (kind !== 'certify' || input === null));
export type Decision = z.infer<typeof DecisionSchema>;

/** Recheck progress from its own trusted source. It is kept as it came: nothing here works out what may still be spent. */
const ProgressSchema = z.strictObject({
  revision: Count.min(1), at: Time,
  cursor: z.record(z.string(), Text),
  gaps: z.array(z.strictObject({ target: Text, since: Time, reason: Text })),
  charges: z.array(z.strictObject({ attempt: Text, week: z.iso.date(), ms: Count, result: z.enum(['settled', 'open', 'uncertain']) })),
});
export type Progress = z.infer<typeof ProgressSchema>;

const StateSchema = z.strictObject({
  schemaVersion: z.literal(1), revision: Count,
  releases: z.array(ReleaseRecordSchema), decisions: z.array(DecisionSchema), progress: ProgressSchema.nullable(),
});
export type RecoveryState = z.infer<typeof StateSchema>;
/** What is held before the first record. */
export const EMPTY_STATE = canonicalJson({ schemaVersion: 1, revision: 0, releases: [], decisions: [], progress: null } satisfies RecoveryState);

const RecordMarkerSchema = z.strictObject({
  version: z.literal(1), kind: z.literal('recovery-record'), environment: Text,
  generation: Count.min(1), previousSha256: Sha.nullable(), at: Time,
  stateSchemaVersion: z.literal(1), stateSha256: Sha,
  /** The publication marker this record belongs to, and the control export that marker signed. */
  publication: z.strictObject({ generation: Count.min(1), markerSha256: Sha, controlExportSha256: Sha }),
});

/** The whole of `publication_export()`. */
const ControlSchema = z.strictObject({
  schemaVersion: z.literal(1), mode: z.literal('served'), environment: Text, generation: Count, sequenceFloor: Count, superseded: z.array(Count),
  served: z.strictObject({ currentReleaseId: Text, previousReleaseId: Text.nullable(), sequence: Count, generation: Count }),
  /** `rowsSha256` covers every row the release had when it was approved. */
  allows: z.array(ReleaseRefSchema.extend({ rowsSha256: Sha, generation: Count })),
  denials: z.array(z.strictObject({ releaseId: z.string(), revision: Count, reason: z.string(), deniedAt: z.string(), generation: Count })),
  reservations: z.array(z.strictObject({
    sequence: Count, intentSha256: Sha, state: z.enum(['reserved', 'confirmed', 'rejected', 'abandoned']),
    /** Only while it is open. Once settled, the entry that reserved it is the only one with the text. */
    intent: z.string().nullable(),
  })),
  outbox: z.array(z.strictObject({
    sequence: Count, operation: z.enum(['publish', 'rollback']), priorReleaseId: Text, newReleaseId: Text,
    state: z.enum(['eligible', 'rejected']), readyAt: z.string().nullable(),
  })),
});
type Control = z.infer<typeof ControlSchema>;
function intentOf({ intent }: { intent: string | null }) {
  try {
    return PublicationIntentSchema.safeParse(JSON.parse(intent ?? '')).data;
  } catch {
    return undefined;
  }
}

const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
/** Only one spelling of a value is ever written. A signature or digest over any other proves nothing. */
function isCanonical(text: string): boolean {
  try {
    return canonicalJson(JSON.parse(text)) === text;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------

/** What someone outside both journals wrote down after reading a marker back. */
export interface Receipt { journal: 'publication' | 'records'; generation: number; markerSha256: string }

type Query = (sql: string, params?: unknown[]) => Promise<Array<Record<string, unknown>>>;

export interface Vault {
  publication: FakeJournal;
  records: FakeJournal;
  objects: FakeObjects;
  /** An intentionally fake trusted ledger. */
  receipts: Receipt[];
}

const damaged = (message: string, cause?: unknown) => new RecoveryBlocked('damaged', message, { cause });

function checkReceipts({ receipts }: Pick<Vault, 'receipts'>, journal: Receipt['journal'], markers: Array<{ markerText: string }>): void {
  for (const { generation, markerSha256 } of receipts.filter((receipt) => receipt.journal === journal)) {
    const text = markers[generation - 1]?.markerText;
    if (text === undefined) throw new RecoveryBlocked('stale', `The ${journal} journal ends before receipt ${generation}`);
    if (sha256String(text) !== markerSha256) throw damaged(`Generation ${generation} of the ${journal} journal is not the one that was receipted`);
  }
}

/** The markers a database applied. Applying one needs its verified read-back first, so each is an acknowledged receipt. */
async function appliedMarkers(database: Query): Promise<Receipt[]> {
  const rows = await database('SELECT generation, marker_sha256 AS "markerSha256" FROM activist_radar.publication_markers ORDER BY generation');
  return rows.map((row) => ({ journal: 'publication' as const, ...(row as Pick<Receipt, 'generation' | 'markerSha256'>) }));
}

function keepReceipts({ receipts }: Vault, found: Receipt[]): void {
  // By full identity, so a second digest for one generation is kept too, and refused later.
  const known = new Set(receipts.map((receipt) => canonicalJson(receipt)));
  receipts.push(...found.filter((receipt) => !known.has(canonicalJson(receipt))));
}

/** Call it after every publication step that succeeded. It also finds the receipt of a step that only finished an earlier attempt. */
export async function acknowledge(vault: Vault, database: Query): Promise<void> {
  keepReceipts(vault, await appliedMarkers(database));
}

/** Whether exactly this release was confirmed. */
const isAllowed = (allows: Control['allows'], { releaseId, manifestSha256, checkpointSha256 }: ReleaseRef) =>
  allows.some(({ generation: _, rowsSha256: _rows, ...allowed }) => same(allowed, { releaseId, manifestSha256, checkpointSha256 }));

type History = ReadonlyArray<{ marker: PublicationMarker; control: Control }>;

/** Whether `publication_propose` could have accepted this intent in that control state, after what the journal holds so far. */
function permitsIntent(
  { served, allows, denials, reservations, outbox }: Control, { environment, policyRevision }: PublicationMarker, text: string, history: History,
): boolean {
  const intent = intentOf({ intent: text });
  if (!intent || canonicalJson(intent) !== text) return false;
  const { operation, target, base: { committed, current, ...base } } = intent;
  // A baseline may leave out a prior release that could not be verified. The first intent is always based on the baseline and
  // names it. It cannot change before something is confirmed, and its release ID stays used for good.
  const first = history.find(({ marker }) => marker.kind === 'reserve')?.control.reservations[0];
  const baselinePrior = (first ? intentOf(first)! : intent).base.committed.previousReleaseId;
  const used = history.some(({ marker }) => (marker.kind === 'reserve' || marker.kind === 'abandon') && marker.intentSha256 === sha256String(text));
  return intent.environment === environment && intent.policyRevision === policyRevision && same(base.served, served)
    && committed.currentReleaseId === served.currentReleaseId && current.releaseId === served.currentReleaseId
    // A denied release may be displaced even when it no longer matches its approval.
    && (isAllowed(allows, current) || denials.some(({ releaseId }) => releaseId === current.releaseId))
    // From the first confirmation on, both pairs agree.
    && committed.previousReleaseId === (served.sequence === 0 ? served.previousReleaseId ?? baselinePrior : served.previousReleaseId)
    && !used && !reservations.some((each) => each.state === 'reserved')
    && !denials.some(({ releaseId }) => releaseId === target.releaseId)
    && (operation === 'rollback' ? target.releaseId === served.previousReleaseId && isAllowed(allows, target)
      : target.releaseId !== baselinePrior && !allows.some(({ releaseId }) => releaseId === target.releaseId) && !outbox.some(({ newReleaseId }) => newReleaseId === target.releaseId));
}

/**
 * The control state that a marker leads to, as `publication_step` defines it, or null when the marker cannot follow. Only three
 * things come from the claimed export: the denials a policy marker adds, the intent whose digest the marker signed, and the rows
 * digest of a newly approved release, which only its database could compute. `rebuild` checks that one.
 */
function controlAfter(before: Control | undefined, marker: PublicationMarker, claimed: Control, history: History): Control | null {
  const { kind, environment, generation, baseline, sequence, intentSha256, policyRevision, at } = marker;
  const approve = (ref: ReleaseRef) => ({ ...ref, rowsSha256: claimed.allows.find(({ releaseId }) => releaseId === ref.releaseId)?.rowsSha256 ?? '', generation });
  let next: Control;
  if (kind === 'baseline') {
    if (before || !baseline) return null;
    const { current, previous } = baseline;
    next = {
      schemaVersion: 1, mode: 'served', environment, generation, sequenceFloor: 0, superseded: [], denials: [], reservations: [], outbox: [],
      served: { currentReleaseId: current.releaseId, previousReleaseId: previous?.releaseId ?? null, sequence: 0, generation },
      allows: [current, ...(previous ? [previous] : [])].map(approve),
    };
  } else {
    if (!before) return null;
    next = { ...before, generation };
  }

  if (kind === 'baseline' || kind === 'policy') {
    const added = claimed.denials.slice(next.denials.length);
    const denials = next.denials = [...next.denials, ...added];
    if (added.some((denial) => denial.generation !== generation) || new Set(denials.map(({ releaseId }) => releaseId)).size !== denials.length
      || denials.some(({ revision }, index) => revision <= (denials[index - 1]?.revision ?? 0))
      || (denials.at(-1)?.revision ?? 0) !== policyRevision) return null;
  } else if (kind === 'reserve') {
    // Sequences may skip, but never go back.
    const intent = claimed.reservations.at(-1)?.intent;
    if (sequence === null || sequence <= next.sequenceFloor || !intent || intentSha256 !== sha256String(intent)
      || !permitsIntent(next, marker, intent, history)) return null;
    next.reservations = [...next.reservations, { sequence, intent, intentSha256, state: 'reserved' }];
    next.sequenceFloor = sequence;
  } else if (kind === 'abandon' && sequence === null) {
    // A proposal that was cancelled before it was reserved. No export holds proposals, so only its place in the chain shows.
    if (!intentSha256 || next.reservations.some((each) => each.state === 'reserved' || each.intentSha256 === intentSha256)) return null;
  } else if (kind !== 'restore') {
    const reserved = next.reservations.find((each) => each.sequence === sequence && each.intentSha256 === intentSha256 && each.state === 'reserved');
    const intent = reserved && intentOf(reserved);
    if (!intent || (kind === 'confirm' && intent.policyRevision !== policyRevision)) return null;
    const state = ({ confirm: 'confirmed', reject: 'rejected', abandon: 'abandoned' } as const)[kind];
    next.reservations = next.reservations.map((each) => (each === reserved ? { ...each, state, intent: null } : each));
    const { operation, target, base: { committed: { currentReleaseId: priorReleaseId } } } = intent;
    if (kind !== 'abandon') {
      next.outbox = [...next.outbox, {
        sequence: reserved.sequence, operation, priorReleaseId, newReleaseId: target.releaseId,
        ...(kind === 'confirm' ? { state: 'eligible', readyAt: at } : { state: 'rejected', readyAt: null }),
      }];
    }
    if (kind === 'confirm') {
      const allowed = next.allows.find(({ releaseId }) => releaseId === target.releaseId);
      next.allows = [...next.allows.filter((each) => each !== allowed), allowed ? { ...allowed, generation } : approve(target)];
      next.served = { currentReleaseId: target.releaseId, previousReleaseId: operation === 'publish' ? priorReleaseId : null, sequence: reserved.sequence, generation };
    }
  }
  next.allows = next.allows.toSorted((a, b) => (a.releaseId < b.releaseId ? -1 : 1));
  return next;
}

/** The signed chain, all of its receipts, and proof that every control export follows from the one before. */
async function verifyPublication(vault: Vault) {
  const chain = await verifyJournal(vault.publication, FIXTURE_PUBLIC_KEY).catch((error: unknown) => {
    throw error instanceof PublicationError ? damaged(error.message, error) : error;
  });
  checkReceipts(vault, 'publication', chain);
  if (chain.length === 0) throw new RecoveryBlocked('stale', 'The publication journal is empty');
  const verified: Array<{ marker: PublicationMarker; markerText: string; controlExport: string; control: Control }> = [];
  let earlier: Control | undefined;
  let before: Control | undefined;
  for (const { marker, markerText, controlExport } of chain) {
    if (!isCanonical(markerText)) throw damaged(`Publication marker ${marker.generation} is not canonical`);
    const claimed = ControlSchema.safeParse(JSON.parse(controlExport)).data;
    const last = verified.at(-1)?.marker;
    // A denial that landed before a confirmation was applied cancels it. The next export shows that, and its higher policy revision proves it.
    if (earlier && last?.kind === 'confirm' && claimed?.superseded.at(-1) === last.generation && marker.policyRevision > last.policyRevision) {
      before = { ...earlier, generation: last.generation, superseded: [...earlier.superseded, last.generation] };
    }
    const control: Control | null | undefined = claimed && controlAfter(before, marker, claimed, verified);
    if (!control || canonicalJson(control) !== controlExport) {
      throw damaged(`The control export of publication marker ${marker.generation} does not follow from the one before`);
    }
    // Every step but a handoff first journals the denials its database already has. So after a marker that saw one that no marker holds
    // yet, only the policy marker with that denial may follow. Anything else, such as the handoff to a database that never had
    // it, could hide it for good. The same writer repeating its handoff looks exactly like that, so it is refused too.
    const seen = last?.policyRevision ?? 0;
    const pending = seen > (before?.denials.at(-1)?.revision ?? 0);
    if (marker.policyRevision < seen || (pending && !(marker.kind === 'policy' && control.denials.some(({ revision }) => revision === seen)))) {
      throw new RecoveryBlocked('stale', `Publication marker ${marker.generation} lost a denial that the marker before it had seen`);
    }
    verified.push({ marker, markerText, controlExport, control });
    [earlier, before] = [before, control];
  }
  return verified;
}
type PublicationChain = Awaited<ReturnType<typeof verifyPublication>>;

/**
 * Walks the records like the publication chain, and proves that each one belongs to the marker it names.
 * ponytail: every entry of both journals holds the whole state, and the walk checks each one in full. With steady growth, stored
 * bytes and the work of one walk both grow with the square of the number of entries, and every restore walks twice. Fine for a
 * fixture. Real use needs deltas or a verified starting point.
 */
async function verifyRecords(vault: Vault, chain: PublicationChain) {
  const { records } = vault;
  const entries: Array<{ marker: z.infer<typeof RecordMarkerSchema>; markerText: string; stateText: string; state: RecoveryState }> = [];
  const head = await records.headGeneration();
  for (let generation = 1; generation <= head; generation++) {
    const refuse = (problem: string, cause?: unknown) => damaged(`Recovery record ${generation} ${problem}`, cause);
    const stored = await records.read(generation).catch((error: unknown) => { throw error instanceof SyntaxError ? refuse('is not valid JSON', error) : error; });
    if (!stored) throw refuse('is missing');
    const entry = JournalEntrySchema.safeParse(stored).data;
    if (!entry) throw refuse('is not a valid entry');
    const { markerText, controlExport: stateText, signature } = entry;
    if (!isCanonical(markerText) || !isCanonical(stateText)) throw refuse('is not canonical');
    if (!verify(null, Buffer.from(markerText), FIXTURE_PUBLIC_KEY, Buffer.from(signature, 'base64'))) throw refuse('has an invalid signature');
    // It may still be another kind of marker.
    const marker = RecordMarkerSchema.safeParse(JSON.parse(markerText)).data;
    const previous = entries.at(-1);
    if (!marker || marker.generation !== generation || marker.environment !== records.environment
      || marker.previousSha256 !== (previous ? sha256String(previous.markerText) : null)) throw refuse('does not continue the chain');
    if (sha256String(stateText) !== marker.stateSha256) throw refuse('does not match its signed digest');
    const state = StateSchema.safeParse(JSON.parse(stateText)).data;
    if (!state || state.revision !== generation) throw refuse('is not a valid state');
    const bound = chain[marker.publication.generation - 1];
    if (!bound) throw new RecoveryBlocked('stale', `The publication journal ends before the marker of recovery record ${generation}`);
    if (marker.publication.markerSha256 !== sha256String(bound.markerText) || marker.publication.controlExportSha256 !== bound.marker.controlExportSha256
      || marker.publication.generation < (previous?.marker.publication.generation ?? 0)) throw refuse('belongs to another publication marker');
    assertContinues(previous?.state ?? JSON.parse(EMPTY_STATE) as RecoveryState, state, bound.control);
    entries.push({ marker, markerText, stateText, state });
  }
  checkReceipts(vault, 'records', entries);
  return entries;
}

export async function verifyVault(vault: Vault) {
  const chain = await verifyPublication(vault);
  return { chain, entries: await verifyRecords(vault, chain) };
}

// ---------------------------------------------------------------------------
// Objects and maps
// ---------------------------------------------------------------------------

const MapEntrySchema = z.strictObject({
  path: Text, sha256: Sha, bytes: Count,
  /** `sole`: only this edition is known. `selected`: a reviewer chose it over another. `unknown`: its source bytes are not known. */
  basis: z.enum(['sole', 'selected', 'unknown']),
});
export type MapEntry = z.infer<typeof MapEntrySchema>;
const ShardSchema = z.strictObject({ schemaVersion: z.literal(1), manifestSha256: Sha, entries: z.array(MapEntrySchema).min(1) });
const MapRootSchema = z.strictObject({
  schemaVersion: z.literal(1), manifestSha256: Sha, shards: z.array(z.strictObject({ sha256: Sha, bytes: Count.max(MAX_SHARD_BYTES) })),
});

/** Uploads the manifest, checkpoint and map of a release. Its inputs must be there already. Equal objects share one name. */
export async function storeRelease(
  objects: FakeObjects, stored: StoredRelease, basis: Record<string, MapEntry['basis']> = {}, perShard = 1000,
): Promise<ReleaseRecord> {
  if (!Number.isInteger(perShard) || perShard < 1) throw new RangeError('A map part holds at least one whole entry');
  const { checkpointSha256, ...ref } = releaseRef(stored);
  const { manifestSha256 } = ref;
  const put = async (value: unknown) => {
    const text = canonicalJson(value);
    await objects.upload(text);
    return { sha256: sha256String(text), bytes: Buffer.byteLength(text) };
  };
  await put(stored.manifest);
  await put(stored.checkpoint);
  const entries = stored.manifest.inputs.map(({ path, sha256, bytes }): MapEntry => ({ path, sha256, bytes, basis: basis[path] ?? 'sole' }));
  const shards = [];
  for (let at = 0; at < entries.length; at += perShard) shards.push(await put({ schemaVersion: 1, manifestSha256, entries: entries.slice(at, at + perShard) }));
  const { sha256: mapSha256 } = await put({ schemaVersion: 1, manifestSha256, shards });
  return ReleaseRecordSchema.parse({ ...ref, checkpointSha256, mapSha256 });
}

/** Reads one object from storage, and stops as soon as it is over the limit. The name proves the bytes, whoever put them there. */
async function readObject({ store }: FakeObjects, sha256: string, limit = MAX_MAP_BYTES): Promise<{ bytes: number; value: unknown }> {
  const body = await store.streamObject(inputObjectKey(store, sha256), async (chunks) => {
    const parts: Uint8Array[] = [];
    let bytes = 0;
    for await (const chunk of chunks) {
      bytes += chunk.length;
      if (bytes > limit) throw damaged(`Object ${sha256} is larger than allowed`);
      parts.push(chunk);
    }
    return Buffer.concat(parts);
  });
  if (sha256Buffer(body) !== sha256) throw damaged(`Object ${sha256} has other bytes`);
  try {
    return { bytes: body.length, value: JSON.parse(body.toString('utf8')) };
  } catch (error) {
    throw damaged(`Object ${sha256} is not JSON`, error);
  }
}

interface LoadedRelease { record: ReleaseRecord; manifest: ReleaseManifest; checkpoint: Checkpoint; entries: MapEntry[] }

/** Reads the manifest, checkpoint and whole map of a release, and requires the map to name exactly its inputs. */
async function loadRelease(objects: FakeObjects, record: ReleaseRecord): Promise<LoadedRelease> {
  const refuse = (problem: string) => damaged(`Release ${record.releaseId} ${problem}`);
  const manifest = ReleaseManifestSchema.safeParse((await readObject(objects, record.manifestSha256)).value).data;
  if (!manifest) throw refuse('has no valid manifest');
  const checkpoint = (await readObject(objects, record.checkpointSha256)).value as Checkpoint;
  const { mapSha256, ...ref } = record;
  if (!same(releaseRef({ manifest, checkpoint }), ref)) throw refuse('is not the one that was recorded');
  const stored = await readObject(objects, mapSha256, MAX_SHARD_BYTES);
  const root = MapRootSchema.safeParse(stored.value).data;
  if (!root || root.manifestSha256 !== ref.manifestSha256) throw refuse('has the map of another release');
  if (root.shards.reduce((sum, { bytes }) => sum + bytes, stored.bytes) > MAX_MAP_BYTES) throw refuse('has a map larger than allowed');
  const entries: MapEntry[] = [];
  for (const { sha256, bytes } of root.shards) {
    const found = await readObject(objects, sha256, bytes);
    const shard = ShardSchema.safeParse(found.value).data;
    if (!shard || found.bytes !== bytes || shard.manifestSha256 !== ref.manifestSha256) throw refuse('has a map part of another release');
    entries.push(...shard.entries);
  }
  if (!same(entries.map(({ basis: _, ...input }) => input), manifest.inputs.map(({ path, sha256, bytes }) => ({ path, sha256, bytes })))) {
    throw refuse('has a map that does not name exactly its inputs');
  }
  return { record, manifest, checkpoint, entries };
}

// ---------------------------------------------------------------------------
// Recording
// ---------------------------------------------------------------------------

const subject = ({ release, input }: Decision) => canonicalJson([release.releaseId, input?.path ?? null]);

/**
 * Nothing that was recorded may go missing or change, every new release must be confirmed in the control state that the record
 * is bound to, and every decision must be about something recorded. Writing and reading a record both use this.
 */
function assertContinues(previous: RecoveryState, next: RecoveryState, { allows }: Control): void {
  const changed = (what: string) => new RecoveryBlocked('changed', `The new state ${what}`);
  if (!same(next.releases.slice(0, previous.releases.length), previous.releases)) throw changed('changes a recorded release');
  const recorded = new Map(next.releases.map((release) => [release.releaseId, release]));
  if (recorded.size !== next.releases.length) throw changed('records a release twice');
  const unconfirmed = next.releases.slice(previous.releases.length).find((release) => !isAllowed(allows, release));
  if (unconfirmed) throw new RecoveryBlocked('unrelated', `Release ${unconfirmed.releaseId} was never confirmed`);
  if (!same(next.decisions.slice(0, previous.decisions.length), previous.decisions)) throw changed('changes the history of decisions');
  const latest = new Map<string, number>();
  for (const [index, decision] of next.decisions.entries()) {
    if (decision.revision !== index + 1 || decision.supersedes !== (latest.get(subject(decision)) ?? null)) throw changed('has a decision out of order');
    if (!same(recorded.get(decision.release.releaseId) ?? null, decision.release)) {
      throw new RecoveryBlocked('unrelated', `Decision ${decision.revision} is about a release that is not recorded`);
    }
    latest.set(subject(decision), decision.revision);
  }
  const [before, after] = [previous.progress, next.progress];
  if (!before) return;
  if (!after || after.revision < before.revision || (after.revision === before.revision && !same(after, before))) throw changed('goes back in recheck progress');
  const charges = new Map(after.charges.map((charge) => [charge.attempt, charge]));
  for (const { attempt, week, ms } of before.charges) {
    const kept = charges.get(attempt);
    if (kept?.week !== week || kept.ms < ms) throw changed(`loses the charge of ${attempt}`);
  }
}

async function assertDecisionsRelated(decisions: Decision[], load: (record: ReleaseRecord) => Promise<LoadedRelease>): Promise<void> {
  for (const { revision, release, input } of decisions) {
    if (input && !(await load(release)).entries.some(({ path, sha256 }) => same({ path, sha256 }, input))) {
      throw new RecoveryBlocked('unrelated', `Decision ${revision} is about an input that ${release.releaseId} does not have`);
    }
  }
}

/** The exact text held by whoever wants to change something: the last recorded state, and `publication_export()` of the database. */
export interface Held { state: string; publicationExport: string }

/**
 * Compares what is held now with what the last markers signed, before any change is considered. It needs the public key and
 * the ledger only: no signing or decryption key.
 */
export async function requireConfirmed(vault: Vault, held: Held) {
  const verified = await verifyVault(vault);
  if (sha256String(held.state) !== (verified.entries.at(-1)?.marker.stateSha256 ?? sha256String(EMPTY_STATE))) {
    throw new RecoveryBlocked('changed', 'The held state is not the one that was last confirmed');
  }
  if (sha256String(held.publicationExport) !== verified.chain.at(-1)!.marker.controlExportSha256) {
    throw new RecoveryBlocked('changed', 'The control export of the database is not the one that was last confirmed');
  }
  // Whoever holds exactly this has it confirmed, also when the acknowledgement of the append itself was lost.
  const receiptOf = (journal: Receipt['journal'], markers: Array<{ markerText: string }>): Receipt[] => (markers.length === 0 ? []
    : [{ journal, generation: markers.length, markerSha256: sha256String(markers.at(-1)!.markerText) }]);
  keepReceipts(vault, [...receiptOf('publication', verified.chain), ...receiptOf('records', verified.entries)]);
  return verified;
}

/** Appends one record, reads it back, and only then writes its receipt. Returns the state to hold from now on. */
export async function record(vault: Vault, held: Held, change: (state: RecoveryState) => Partial<RecoveryState>): Promise<string> {
  const { chain, entries } = await requireConfirmed(vault, held);
  const previous = JSON.parse(held.state) as RecoveryState;
  // The caller gets a copy. Whatever it changes there counts as the change, and is compared with the untouched original.
  const draft = structuredClone(previous);
  const patch = change(draft);
  const state = StateSchema.parse({ ...draft, ...patch, revision: previous.revision + 1 });
  assertContinues(previous, state, chain.at(-1)!.control);
  // Everything a new record points to must be readable before the record exists.
  for (const release of state.releases.slice(previous.releases.length)) {
    await verifyInputs(vault.objects, await loadRelease(vault.objects, release));
  }
  await assertDecisionsRelated(state.decisions.slice(previous.decisions.length), (release) => loadRelease(vault.objects, release));

  const bound = chain.at(-1)!;
  const stateText = canonicalJson(state);
  const markerText = canonicalJson(RecordMarkerSchema.parse({
    version: 1, kind: 'recovery-record', environment: vault.records.environment, generation: state.revision,
    previousSha256: entries.length > 0 ? sha256String(entries.at(-1)!.markerText) : null, at: new Date().toISOString(),
    stateSchemaVersion: 1, stateSha256: sha256String(stateText),
    publication: { generation: chain.length, markerSha256: sha256String(bound.markerText), controlExportSha256: bound.marker.controlExportSha256 },
  }));
  await vault.records.append(state.revision, { markerText, controlExport: stateText });
  const written = (await verifyVault(vault)).entries.at(-1)!;
  if (written.markerText !== markerText) throw damaged(`Recovery record ${state.revision} did not read back as written`);
  keepReceipts(vault, [{ journal: 'records', generation: state.revision, markerSha256: sha256String(markerText) }]);
  return stateText;
}

// ---------------------------------------------------------------------------
// Restoring
// ---------------------------------------------------------------------------

/**
 * How far a release got. A stored object says nothing. A signed confirmation is what was meant to be served. Only a database
 * that applied that same marker has served it.
 */
export async function publicationEvidence(
  vault: Vault, ref: ReleaseRef, database?: Query,
): Promise<'published' | 'intended' | 'reserved' | 'object only' | 'none'> {
  const chain = await verifyPublication(vault);
  const { reservations, superseded } = chain.at(-1)!.control;
  const reserved = chain.filter(({ marker }) => marker.kind === 'reserve').map(({ control }) => control.reservations.at(-1)!);
  const targets = reservations.filter((_, index) => same(intentOf(reserved[index]!)!.target, ref));
  const confirmed = chain.findLast(({ marker: { kind, sequence, baseline, generation } }) => !superseded.includes(generation)
    && (kind === 'confirm' ? targets.some((target) => target.sequence === sequence) : [baseline?.current, baseline?.previous].some((served) => served && same(served, ref))));
  if (confirmed) {
    const applied = await database?.('SELECT 1 FROM activist_radar.publication_markers WHERE generation = $1 AND marker_sha256 = $2 AND NOT superseded',
      [confirmed.marker.generation, sha256String(confirmed.markerText)]);
    return applied?.length ? 'published' : 'intended';
  }
  if (targets.some(({ state }) => state === 'reserved')) return 'reserved';
  return readObject(vault.objects, ref.manifestSha256).then(() => 'object only' as const, (error: { status?: unknown }) => {
    // Only a missing object is no evidence. An outage or other bytes must not look like that.
    if (error.status === 404) return 'none' as const;
    throw error;
  });
}

/** Every input again from storage, through the storage lane's own verifier. */
async function verifyInputs({ store }: FakeObjects, { manifest, checkpoint, record: { mapSha256: _, ...ref } }: LoadedRelease): Promise<void> {
  const { inputs, ...found } = await createFreshReleaseVerifier(store)({ manifest, checkpoint }).catch((error: unknown) => {
    throw error instanceof Error && error.name === 'CorruptReleaseError' ? damaged(error.message, error) : error;
  });
  if (!same(found, ref) || !same(inputs, manifest.inputs)) throw damaged(`Release ${ref.releaseId} did not verify from object storage`);
}

/** Builds the release from its objects alone, in the directory's own new database, and requires exactly the rows that were approved. */
async function rebuild(
  { store }: FakeObjects, directory: string, { manifest, checkpoint, record: { mapSha256: _, ...ref } }: LoadedRelease, allows: Control['allows'],
): Promise<void> {
  await hydrateManifestInputs(store, directory, manifest);
  const fromManifestPath = join(directory, 'recovered-manifest.json');
  await writeFile(fromManifestPath, JSON.stringify(manifest));
  const { releaseId, builtAt, activeAiProfile } = manifest;
  const rebuilt = await buildRelease({
    dataDir: directory, fromManifestPath, releaseId, builtAt, activeAiProfile, onBeforeCommit: (conn) => writeCheckpointToDb(conn, releaseId, checkpoint),
  });
  const db = await openDatabase({ releasesDir: releasesDirFor(directory) });
  const [rows] = await db.withConnection((conn) => conn.query('SELECT activist_radar.release_rows_sha256($1) AS "rowsSha256"', [releaseId]))
    .finally(() => db.close());
  if (!same(releaseRef({ manifest: rebuilt, checkpoint: await readCheckpoint(join(directory, 'releases', releaseId)) }), ref)
    || rows!.rowsSha256 !== allows.find((allowed) => allowed.releaseId === releaseId)?.rowsSha256) {
    throw damaged(`Release ${releaseId} did not rebuild exactly`);
  }
}

/** Refuses when the database knows of a denial or a marker that the verified journal does not have. */
async function assertDatabaseKnown(database: Query, chain: PublicationChain): Promise<void> {
  checkReceipts({ receipts: await appliedMarkers(database) }, 'publication', chain);
  const denials = await database('SELECT release_id AS "releaseId", revision, reason, denied_at AS "deniedAt" FROM activist_radar.release_denials ORDER BY revision');
  if (!same(denials, chain.at(-1)!.control.denials.map(({ generation: _, ...denial }) => denial))) {
    throw new RecoveryBlocked('changed', 'The denials of the database are not exactly the journaled ones');
  }
}

/**
 * Rebuilds the served release in an empty directory from the two journals and stored objects, or refuses and leaves the
 * directory empty. `database` is an older copy: its reads are closed and every journaled denial is imported before anything
 * else, and it gets nothing more here. Only `restoreProtectedReads` can bring it up to date.
 *
 * The result is private evidence, not permission to serve. It was true when both heads were last read, and a withdrawal can
 * land right after that. Only the publication gate can check and open reads in one step.
 */
export async function restoreServed(vault: Vault, directory: string, database?: Query) {
  await database?.('SELECT activist_radar.publication_close_reads()');
  const chain = await verifyPublication(vault);
  const control = chain.at(-1)!.control;
  await database?.('SELECT activist_radar.publication_import_denials($1)', [chain.at(-1)!.controlExport]).catch((error: unknown) => {
    const known = asPublicationError(error);
    throw known instanceof PublicationError ? new RecoveryBlocked('changed', known.message, { cause: error }) : error;
  });
  if (database) await assertDatabaseKnown(database, chain);
  if ((await readdir(directory)).length > 0) throw new RecoveryBlocked('not empty', 'A release is restored into an empty directory only');

  // A database can hand itself the journal while a denial of its own is not in it yet.
  if (chain.at(-1)!.marker.policyRevision > (control.denials.at(-1)?.revision ?? 0)) {
    throw new RecoveryBlocked('stale', 'The last marker was written after a denial that no marker holds yet');
  }
  const entries = await verifyRecords(vault, chain);
  const last = entries.at(-1);
  if (!last || !same(chain[last.marker.publication.generation - 1]!.control.served, control.served)) {
    throw new RecoveryBlocked('stale', 'The last recovery record is older than the served release');
  }
  const { releases, decisions, progress } = last.state;
  const { served } = control;
  const denied = control.denials.map(({ releaseId }) => releaseId);
  if (denied.includes(served.currentReleaseId)) throw new RecoveryBlocked('denied', `Release ${served.currentReleaseId} was withdrawn`);

  const loaded = new Map<string, LoadedRelease>();
  const load = async (release: ReleaseRecord) => {
    const known = loaded.get(release.releaseId) ?? await loadRelease(vault.objects, release);
    loaded.set(release.releaseId, known);
    return known;
  };
  // A withdrawn release keeps its history, but its objects may be gone.
  const active = [...new Map(decisions.map((decision) => [subject(decision), decision])).values()];
  await assertDecisionsRelated(decisions.filter(({ release }) => !denied.includes(release.releaseId)), load);
  const suspended = active.filter(({ kind }) => kind === 'suspend');

  const pair = [served.currentReleaseId, ...(served.previousReleaseId && !denied.includes(served.previousReleaseId) ? [served.previousReleaseId] : [])];
  for (const releaseId of pair) {
    const release = releases.find((each) => each.releaseId === releaseId);
    if (!release || !isAllowed(control.allows, release)) {
      throw damaged(`The records do not hold the release ${releaseId} that was confirmed`);
    }
    const { entries: inputs } = await load(release);
    if (suspended.some((each) => (each.input ? inputs.some(({ sha256 }) => sha256 === each.input!.sha256) : each.release.releaseId === releaseId))) {
      throw new RecoveryBlocked('suspended', `Release ${releaseId} rests on something a reviewer suspended`);
    }
    const unsupported = inputs.filter(({ basis }) => basis !== 'sole').map(({ path, basis }) => `${path} (${basis})`);
    if (unsupported.length > 0) throw new RecoveryBlocked('unsupported', `Release ${releaseId} needs an edition to be chosen: ${unsupported.join(', ')}`);
  }
  const [current, previous] = pair.map((releaseId) => loaded.get(releaseId)!) as [LoadedRelease, LoadedRelease | undefined];
  if (control.outbox.some(({ sequence, operation }) => sequence === served.sequence && operation === 'rollback')
    && !active.some(({ kind, release, sequence }) => kind === 'certify' && sequence === served.sequence && same(release, current.record))) {
    throw new RecoveryBlocked('uncertified', `Nobody certified ${served.currentReleaseId} for display at sequence ${served.sequence}`);
  }

  const moved = () => new RecoveryBlocked('moved', 'A journal moved during the restore. Run it again');
  try {
    if (previous) await verifyInputs(vault.objects, previous);
    await rebuild(vault.objects, directory, current, control.allows);
    // Again right before anything is rendered: a decision made during the rebuild must count.
    const now = await verifyVault(vault);
    if (now.chain.at(-1)!.markerText !== chain.at(-1)!.markerText || now.entries.at(-1)!.markerText !== last.markerText) {
      throw moved();
    }
    const responses = await exportReleaseSnapshot(directory, join(directory, 'export.json'));
    // Both chains only grow, so their heads show anything that landed since they were read. Withdrawals are looked for last.
    if (await vault.records.headGeneration() !== entries.length || await vault.publication.headGeneration() !== chain.length) throw moved();
    if (database) await assertDatabaseKnown(database, chain);
    // An approved edition that the restored release does not have would have to be chosen again.
    const reselect = active.filter(({ kind, release, input }) => kind === 'approve' && !denied.includes(release.releaseId)
      && (input ? !current.entries.some(({ sha256 }) => sha256 === input.sha256) : !same(release, current.record)));
    return {
      publicationGeneration: chain.length, recordGeneration: entries.length,
      current: current.record, previousReleaseId: previous?.record.releaseId ?? null, servedSequence: served.sequence, denied, responses,
      /** The next sequence must be higher than the floor. Burned ones are never used again. */
      sequenceFloor: control.sequenceFloor,
      burned: control.reservations.filter(({ state }) => state === 'rejected' || state === 'abandoned').map(({ sequence }) => sequence),
      openSequences: control.reservations.filter(({ state }) => state === 'reserved').map(({ sequence }) => sequence),
      /** No journal holds delivery receipts, so whether these were sent is unknown. */
      unknownDelivery: control.outbox.filter(({ state }) => state === 'eligible').map(({ sequence }) => sequence),
      decisions, progress,
      /** Work after `progress.at` may be lost, and what is left of the budget is unknown. */
      budgetLeft: null,
      /** By decision revision. Both keep the next refresh from publishing. */
      nextRefresh: { blocked: true as const, suspended: suspended.map(({ revision }) => revision), needsSelector: reselect.map(({ revision }) => revision) },
    };
  } catch (error) {
    for (const name of await readdir(directory)) await rm(join(directory, name), { recursive: true, force: true });
    throw error;
  }
}
