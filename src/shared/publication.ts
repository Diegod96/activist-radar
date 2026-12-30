/**
 * Publication contract shared by the database protocol, object storage, the API and the UI.
 * Runtime-agnostic, like contracts.ts: no Node or DOM imports.
 *
 * Committed pair (`committed_pointer`, or `release_pointer` before a baseline): what the builder or a rollback last wrote. Private.
 * Served pair (`served_pointer`): what guests read. It moves only when a journaled confirmation is applied.
 */
import { z } from 'zod';
import { FilingCoverageSchema, SnapshotSourceModeSchema, type ManifestInput, type ReleaseManifest } from './contracts.ts';

const Sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);
const ReleaseIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
/** Postgres INTEGER, per the schema convention. */
const SequenceSchema = z.number().int().min(0).max(2_147_483_647);
const IsoTimeSchema = z.iso.datetime();

/** Digests are SHA-256 over `canonicalJson`. The database recomputes them from its own rows. */
export const ReleaseRefSchema = z.strictObject({
  releaseId: ReleaseIdSchema,
  manifestSha256: Sha256Schema,
  /** Null for a release built without a refresh checkpoint. */
  checkpointSha256: Sha256Schema.nullable(),
});
export type ReleaseRef = z.infer<typeof ReleaseRefSchema>;

const CommittedPairSchema = z.strictObject({
  currentReleaseId: ReleaseIdSchema,
  previousReleaseId: ReleaseIdSchema.nullable(),
});
const ServedPairSchema = CommittedPairSchema.extend({ sequence: SequenceSchema, generation: SequenceSchema });

/** The live state an intent is bound to. Any change to it makes the intent unusable. */
export const PublicationBaseSchema = z.strictObject({
  committed: CommittedPairSchema,
  served: ServedPairSchema,
  current: ReleaseRefSchema,
});
export type PublicationBase = z.infer<typeof PublicationBaseSchema>;

export const PublicationIntentSchema = z.strictObject({
  version: z.literal(1),
  environment: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
  workflowRun: z.string().min(1).max(200),
  nonce: z.string().regex(/^[0-9a-f]{32}$/),
  /** Limits the steps before commit. A committed candidate can still be confirmed or rejected later. */
  expiresAt: IsoTimeSchema,
  operation: z.enum(['publish', 'rollback']),
  target: ReleaseRefSchema,
  base: PublicationBaseSchema,
  policyRevision: SequenceSchema,
});
export type PublicationIntent = z.infer<typeof PublicationIntentSchema>;

export interface PendingPublication {
  intent: PublicationIntent;
  intentSha256: string;
  state: 'proposed' | 'reserved' | 'committed';
  /** Null only while proposed. */
  sequence: number | null;
}

/** Who settles a pending publication without serving it, and why. */
export const PublicationDecisionSchema = z.object({
  intentSha256: Sha256Schema,
  requestedBy: z.string().regex(/\S/).max(200),
  reason: z.string().regex(/\S/).max(1000),
});
export type PublicationDecision = z.infer<typeof PublicationDecisionSchema>;

export const PublicationMarkerSchema = z.strictObject({
  version: z.literal(1),
  environment: PublicationIntentSchema.shape.environment,
  generation: SequenceSchema.min(1),
  previousSha256: Sha256Schema.nullable(),
  /** `restore` hands the journal, and guest reads, to the one database that wrote it. */
  kind: z.enum(['baseline', 'policy', 'restore', 'reserve', 'confirm', 'reject', 'abandon']),
  at: IsoTimeSchema,
  /** Null on an `abandon` of a proposal that was never reserved. */
  sequence: SequenceSchema.nullable(),
  intentSha256: Sha256Schema.nullable(),
  baseline: z.strictObject({ current: ReleaseRefSchema, previous: ReleaseRefSchema.nullable() }).nullable(),
  policyRevision: SequenceSchema,
  requestedBy: PublicationDecisionSchema.shape.requestedBy.nullable(),
  reason: PublicationDecisionSchema.shape.reason.nullable(),
  /** Digest of the canonical control export once this marker is applied. */
  controlExportSha256: Sha256Schema,
});
export type PublicationMarker = z.infer<typeof PublicationMarkerSchema>;

export const PublicationReceiptSchema = z.strictObject({
  generation: SequenceSchema,
  kind: PublicationMarkerSchema.shape.kind,
  at: IsoTimeSchema,
  sequence: SequenceSchema.nullable(),
  intentSha256: Sha256Schema.nullable(),
  markerSha256: Sha256Schema,
  /** A denial overtook this confirmation before it was applied, so it served nothing. */
  superseded: z.boolean(),
  committed: CommittedPairSchema,
  served: ServedPairSchema,
});
export type PublicationReceipt = z.infer<typeof PublicationReceiptSchema>;

/** The denial works in this database only. If the database is lost now, a restored copy can serve the release again. */
export interface PendingWithdrawal {
  durable: false;
  releaseId: string;
  revision: number;
}

/** The denial was read back from the verified journal and its receipt is stored, so every later restore brings it back or stays closed. */
export interface DurableWithdrawal {
  durable: true;
  releaseId: string;
  revision: number;
  /** The first journal generation that holds the denial, and the digest of its marker. */
  generation: number;
  markerSha256: string;
}

// ---------------------------------------------------------------------------
// Recovery journal
// ---------------------------------------------------------------------------

export const JournalEntrySchema = z.strictObject({
  /** Exact canonical JSON of a `PublicationMarker`. */
  markerText: z.string(),
  /** Canonical control state after the marker, so the journal alone can rebuild it. */
  controlExport: z.string(),
  /** Base64 Ed25519 signature over `markerText`. */
  signature: z.string(),
});
export type JournalEntry = z.infer<typeof JournalEntrySchema>;

/** Append-only store outside the database. The signing key stays with the adapter. */
export interface PublicationJournal {
  /** Must equal the environment the database was admitted with. */
  readonly environment: string;
  /**
   * Creates `generation` only if it is absent, atomically across every process and database, and otherwise rejects.
   * This decides who wins between a restore handoff and a writer on the old database, so an adapter must not weaken it.
   */
  append(generation: number, entry: Omit<JournalEntry, 'signature'>): Promise<void>;
  /**
   * Null when absent. Bytes that are not JSON reject with `SyntaxError`, which freezes publication, like any malformed
   * entry. Every other error is an outage: it stops the step and changes nothing.
   */
  read(generation: number): Promise<JournalEntry | null>;
  /** The highest generation present, 0 when empty. The caller checks for gaps and forks. */
  headGeneration(): Promise<number>;
}

export const JournalReceiptSchema = z.strictObject({ generation: SequenceSchema.min(1), markerSha256: Sha256Schema });
/** The last journal entry that a writer step read back. */
export type JournalReceipt = z.infer<typeof JournalReceiptSchema>;

/**
 * One small record, one per environment, kept where losing the database or the journal does not lose it too. A journal that
 * lost its last entries still looks complete, so only this shows that a withdrawal is missing.
 */
export interface JournalReceiptStore {
  /** Null when nothing was ever recorded. An outage rejects, which stops the step and changes nothing. */
  read(): Promise<JournalReceipt | null>;
  /**
   * Returns once the receipt is durable. Atomically rejects one below the stored generation, or another digest at the same
   * one, so a job that lost its locks cannot take it back. Repeating the stored one succeeds.
   */
  record(receipt: JournalReceipt): Promise<void>;
}

// ---------------------------------------------------------------------------
// Fresh-object verification (implemented by src/storage/release-verifier.ts)
// ---------------------------------------------------------------------------

export interface StoredRelease {
  /** Exactly as stored. It may have fields that this version does not know, and they count in its digest. */
  manifest: ReleaseManifest;
  /** The refresh checkpoint exactly as stored, or null. */
  checkpoint: unknown;
}

export interface VerifiedRelease extends ReleaseRef {
  /** Path, kind, size and digest of every input, measured from the bytes just read back. In manifest order. */
  inputs: ManifestInput[];
}

/** Damage, not an outage. It stops the step like one: the rows that guests read were not compared here. */
export class CorruptReleaseError extends Error {
  override readonly name = 'CorruptReleaseError';
  /**
   * False when this code refuses the manifest or checkpoint as such, before it reads a byte from storage. The approval of a
   * served release covers exactly those, so then two versions of the code disagree and the release is not damaged.
   */
  readonly storage: boolean;

  constructor(message: string, { storage = true, ...options }: { storage?: boolean; cause?: unknown } = {}) {
    super(message, options);
    this.storage = storage;
  }
}

/**
 * Reads the manifest, checkpoint and every input of one release back from object storage under their digests and reports what
 * it found. So a release that passes can be rebuilt from storage and the journal alone, on any disk.
 * It must GET each object, and never use files already on disk or trust object metadata.
 *
 * `downloaded` maps the digest of each object that this same step already downloaded and proved to its size. Those are not
 * downloaded again, and it adds its own. Never keep one for another step: a confirmation has to see what storage holds then.
 *
 * It throws `CorruptReleaseError` only for proven damage: wrong bytes, paths that some disk could not restore, or a checkpoint
 * that does not fit the manifest. The last two are not damage in `storage`. A missing object, timeout or denied request throws
 * anything else, which stops the step and changes nothing.
 */
export type FreshReleaseVerifier = (release: StoredRelease, downloaded?: Map<string, number>) => Promise<VerifiedRelease>;

// ---------------------------------------------------------------------------
// Guest projection
// ---------------------------------------------------------------------------

/**
 * Boundary for readers. The deployment's configuration picks one path at startup, and a request never switches paths:
 *
 * - Protected: a restore ID is configured. Read only through `guest_releases(restore_id)`. No row means 503. Never fall
 *   back to `committed_pointer`, `unprotected_legacy_releases`, a local manifest or a cached release.
 * - Not protected: no restore ID is configured, for databases that never admitted a baseline (local use, the sample).
 *   Read through `unprotected_legacy_releases`, which is empty for good once a baseline is admitted.
 *
 * Every restored or copied database needs a new restore ID, in one setting for its readers and its writer, before either can
 * reach it. The copy still holds the old ID, so it serves and journals nothing until `restoreProtectedReads` has verified it.
 *
 * One journal belongs to one database. After a handoff the old database can journal nothing, but it keeps answering readers
 * that still use its old ID until its own next writer step. Move every reader to the new database, or take the old one down.
 */
export const RestoreIdSchema = z.string().regex(/^[0-9a-f]{32}$/);

/** Every release field a guest may see. Strict, so a new private field cannot slip through. */
export const GuestReleaseSchema = z.strictObject({
  releaseId: ReleaseIdSchema,
  builtAt: z.iso.datetime({ offset: true }),
  sourceMode: SnapshotSourceModeSchema,
  filingCoverage: FilingCoverageSchema.nullable(),
  /** Sequence of the served pair, also on its previous release. Null only on the unprotected path. */
  servedSequence: SequenceSchema.nullable(),
});
export type GuestRelease = z.infer<typeof GuestReleaseSchema>;

export interface GuestReleases {
  current: GuestRelease;
  /** The only other release that may be pinned. */
  previous: GuestRelease | null;
}
