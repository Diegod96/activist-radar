/**
 * Release history for a reader who missed some releases. Offline drill only: it refuses any database but an embedded one,
 * answers only for the local fixture environment, and no entrypoint mounts it. A test passes it to `createApp`.
 *
 * GET /api/releases/history          the oldest page
 * GET /api/releases/history?cursor=  the page after it, or whatever is new since the last page
 *
 * A cursor can be sent again and always continues from the same place. After a 400 or 409, drop it and start again without
 * one: a release that was listed before may be withdrawn now. 503 says nothing about the release on screen, so keep the
 * cursor and try again. It is also the answer when a release was confirmed or withdrawn while the page was read.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { Hono } from 'hono';
import type { DatabaseHandle } from '../db/pg-client.ts';
import { LOCAL_FIXTURE_ENVIRONMENT } from '../db/publication.ts';
import { readTransitions, type TransitionPage } from '../notices/dispatcher.ts';
import type { Notice } from '../notices/notice.ts';
import { RestoreIdSchema } from '../shared/publication.ts';

export const HISTORY_PAGE_SIZE = 50;
/** Three of a connected tab's five-minute checks. Every page returns a new cursor. */
export const CURSOR_TTL_MS = 15 * 60_000;

export interface HistoryResponse {
  /** What guests read now. Sequence 0 is the baseline, which is never listed. */
  served: Notice;
  /** Confirmed and approved, oldest first. Withdrawn releases are left out. */
  transitions: Notice[];
  /** More releases follow now. Without it, the cursor is for the next check. */
  more: boolean;
  cursor: string;
}

/** Where to continue, and the policy that the pages so far were read under. */
interface Position {
  after: number;
  /** What guests read then. A database that serves less, or another release at that sequence, has another history. */
  served: number;
  servedDigest: Buffer;
  policyRevision: number;
  expiresAt: number;
}

const ALGORITHM = 'aes-256-gcm';
const [NONCE, BODY, TAG] = [12, 38, 16];
/** 66 bytes, so every character counts and one cursor has only one spelling. */
const CURSOR_PATTERN = /^[\w-]{88}$/;
/** A release ID can have 128 characters. This always has 18 bytes. */
const digest = (releaseId: string) => createHash('sha256').update(releaseId).digest().subarray(0, 18);

/** Encrypted and authenticated, and bound to one restored database: a copy with a new restore ID refuses older cursors. */
function createCursors(key: Uint8Array, restoreId: string) {
  if (key.length !== 32) throw new Error('A cursor key has 32 bytes');
  const context = Buffer.from(`activist-radar/history/1/${restoreId}`);
  return {
    seal({ after, served, servedDigest, policyRevision, expiresAt }: Position): string {
      const nonce = randomBytes(NONCE);
      const body = Buffer.alloc(BODY);
      body.writeUInt32BE(after, 0);
      body.writeUInt32BE(served, 4);
      body.writeUInt32BE(policyRevision, 8);
      body.writeDoubleBE(expiresAt, 12);
      servedDigest.copy(body, 20);
      const cipher = createCipheriv(ALGORITHM, key, nonce).setAAD(context);
      return Buffer.concat([nonce, cipher.update(body), cipher.final(), cipher.getAuthTag()]).toString('base64url');
    },
    /** Null unless it was sealed with this key for this database. The reason is not reported. */
    open(cursor: string): Position | null {
      if (!CURSOR_PATTERN.test(cursor)) return null;
      const bytes = Buffer.from(cursor, 'base64url');
      const decipher = createDecipheriv(ALGORITHM, key, bytes.subarray(0, NONCE), { authTagLength: TAG })
        .setAAD(context).setAuthTag(bytes.subarray(NONCE + BODY));
      try {
        const body = Buffer.concat([decipher.update(bytes.subarray(NONCE, NONCE + BODY)), decipher.final()]);
        return {
          after: body.readUInt32BE(0), served: body.readUInt32BE(4), servedDigest: body.subarray(20),
          policyRevision: body.readUInt32BE(8), expiresAt: body.readDoubleBE(12),
        };
      } catch {
        return null;
      }
    },
  };
}

/**
 * The policy now, and whether the page is exactly what the reservations between its ends say was confirmed and is still
 * approved, up to what guests read now. The outbox alone is not proof: a damaged row can name a publication that was rejected.
 * An invalid reservation counts as null, which no page contains. So does one past the served release. `guest_releases` has
 * proved the served one, so it is only read here when the page lists it.
 *
 * `knownId` is the release that guests read at sequence `known`, from its own confirmed row, or null if that is gone. The
 * baseline has no row, so it is the release that the first confirmed publication replaced.
 */
async function checkPage(db: DatabaseHandle, restoreId: string, after: number, known: number, page: TransitionPage | null) {
  const { served, transitions, through } = page ?? { served: null, transitions: [], through: after };
  // A page with nothing new has nothing between its ends. Leave this out then: planning it takes longer than the rest.
  const listed = through <= after ? 'NULL::JSONB' : `(
    SELECT coalesce(jsonb_agg(CASE WHEN r.intent_sha256 = activist_radar.sha256_text(r.intent_text)
        AND i.intent ->> 'environment' = c.environment AND i.intent ->> 'operation' = o.operation
        AND i.intent #>> '{base,committed,currentReleaseId}' = o.prior_release_id
        AND o.state = 'eligible' AND o.ready_at IS NOT NULL AND o.new_release_id = a.release_id
        AND (r.sequence < g.served_sequence OR (r.sequence, a.release_id) = (g.served_sequence, g.release_id))
        AND i.intent #>> '{target,manifestSha256}' = a.manifest_sha256
        AND i.intent #>> '{target,checkpointSha256}' IS NOT DISTINCT FROM a.checkpoint_sha256
      THEN jsonb_build_object('sequence', r.sequence, 'releaseId', a.release_id) END ORDER BY r.sequence), '[]')
    FROM activist_radar.publication_reservations r
    CROSS JOIN LATERAL (SELECT r.intent_text::JSONB AS intent OFFSET 0) i -- Read once, not for every comparison.
    LEFT JOIN activist_radar.release_allows a ON a.release_id = i.intent #>> '{target,releaseId}'
    LEFT JOIN activist_radar.publication_outbox o ON o.sequence = r.sequence
    WHERE r.state = 'confirmed' AND r.sequence > $5::BIGINT AND r.sequence <= $6::BIGINT
      AND NOT EXISTS (SELECT 1 FROM activist_radar.release_denials d WHERE d.release_id = i.intent #>> '{target,releaseId}'))`;
  const [row] = await db.withConnection((conn) => conn.query<{ policyRevision: number; knownId: string | null; sound: boolean }>(`
    SELECT activist_radar.policy_revision() AS "policyRevision",
      CASE WHEN $7::BIGINT = g.served_sequence THEN g.release_id
        WHEN $7::BIGINT > 0 THEN (SELECT o.new_release_id FROM activist_radar.publication_outbox o
          JOIN activist_radar.publication_reservations r ON r.sequence = o.sequence AND r.state = 'confirmed'
            AND r.intent_sha256 = activist_radar.sha256_text(r.intent_text) AND r.intent_text::JSONB #>> '{target,releaseId}' = o.new_release_id
          WHERE o.sequence = $7::BIGINT AND o.state = 'eligible')
        ELSE coalesce((SELECT o.prior_release_id FROM activist_radar.publication_outbox o WHERE o.state = 'eligible'
          ORDER BY o.sequence LIMIT 1), g.release_id) END AS "knownId",
      coalesce(jsonb_build_object('sequence', g.served_sequence, 'releaseId', g.release_id) = $3::JSONB, FALSE) AND $4::JSONB =
        CASE WHEN $5::BIGINT < $6::BIGINT THEN ${listed} ELSE '[]' END AS sound
    FROM activist_radar.publication_control c LEFT JOIN activist_radar.guest_releases($1) g ON g.slot = 'current'
    WHERE c.id AND c.environment = $2`,
  [restoreId, LOCAL_FIXTURE_ENVIRONMENT, JSON.stringify(served), JSON.stringify(transitions), after, through, known]));
  return row;
}

export interface HistoryOptions {
  db: DatabaseHandle;
  /** The one that the app's own reader is configured with. */
  restoreId: string;
  /** The caller owns it. This module never makes or stores one. */
  key: Uint8Array;
  now?: () => number;
}

export function createHistoryRoute({ db, restoreId, key, now = Date.now }: HistoryOptions): Hono {
  if (db.kind !== 'pglite') throw new Error('Release history only runs on an embedded database');
  const cursors = createCursors(key, RestoreIdSchema.parse(restoreId));

  return new Hono().get('/api/releases/history', async (c) => {
    const given = c.req.queries('cursor') ?? [];
    const position = given.length === 1 ? cursors.open(given[0]!) : null;
    if (given.length > 0 && !position) {
      return c.json({ error: 'invalid_cursor', message: 'This cursor is not valid. Start again without one.' }, 400);
    }
    const stale = () => c.json({ error: 'history_changed', message: 'This cursor can no longer be used. Start again without one.' }, 409);
    const unavailable = () => c.json({ error: 'history_unavailable', message: 'Release history is not available right now.' }, 503);
    if (position && position.expiresAt <= now()) return stale();

    const after = position?.after ?? 0;
    const page = await readTransitions(db, { restoreId, after, limit: HISTORY_PAGE_SIZE });
    const check = await checkPage(db, restoreId, after, position?.served ?? 0, page);
    if (position && check && check.policyRevision !== position.policyRevision) return stale();
    if (!page || page.transitions.length > HISTORY_PAGE_SIZE || !check?.sound) return unavailable();
    if (position && (page.served.sequence < position.served || check.knownId === null
      || !digest(check.knownId).equals(position.servedDigest))) return unavailable();

    const { served, transitions, through } = page;
    const body: HistoryResponse = {
      served, transitions, more: through < served.sequence,
      cursor: cursors.seal({
        after: through, served: served.sequence, servedDigest: digest(served.releaseId),
        policyRevision: check.policyRevision, expiresAt: now() + CURSOR_TTL_MS,
      }),
    };
    return c.json(body, 200);
  });
}
