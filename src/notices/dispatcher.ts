/**
 * Announces confirmed releases from `publication_outbox`. Offline drill only: it refuses any database but an embedded one.
 *
 * Only the release that guests read now is ever sent. Earlier eligible rows are settled without a send, and stay in the
 * history that `readTransitions` returns. A row is settled only by a receipt for that exact notice, so a crash at any point
 * leads to a repeat that the receiver recognizes, never to a loss. The lease keeps two dispatchers from sending at once. It is
 * not what makes a repeat safe.
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { NoticeReceiptSchema, type Notice, type NoticeReceipt } from './notice.ts';
import type { NoticeRequest } from './auth.ts';
import type { DatabaseHandle, SqlExecutor } from '../db/pg-client.ts';
import { LOCAL_FIXTURE_ENVIRONMENT } from '../db/publication.ts';
import { canonicalJson } from '../shared/hash.ts';
import { GuestReleaseSchema, RestoreIdSchema } from '../shared/publication.ts';

export const SEND_TIMEOUT_MS = 10_000;
/** The wait after each failed attempt. One more failure ends the drain, and the notice stays pending for the next one. */
export const BACKOFF_MS = [1_000, 5_000, 15_000];
/** Covers one send and the longest wait, after which the next attempt renews it. */
export const LEASE_MS = 30_000;
/** 90% of the Postgres INTEGER range. The publication protocol refuses to reserve past the end. */
export const SEQUENCE_ALERT = Math.floor(2_147_483_647 * 0.9);

/**
 * Proposed delivery state. A schema of its own, because the shared migrations belong to the integration owner.
 * Without a `control` row nothing is ever sent.
 */
const STATE_SQL = `
  CREATE SCHEMA IF NOT EXISTS activist_radar_notices;
  CREATE TABLE IF NOT EXISTS activist_radar_notices.control (
    id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
    watermark INTEGER NOT NULL CHECK (watermark >= 0),
    lease_token TEXT,
    lease_until BIGINT NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS activist_radar_notices.deliveries (
    sequence INTEGER PRIMARY KEY CHECK (sequence > 0),
    release_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending', 'delivered', 'superseded', 'withheld')),
    attempts INTEGER NOT NULL DEFAULT 0,
    receipt JSONB,
    CHECK ((state = 'delivered') = (receipt IS NOT NULL))
  );`;

/** Whether the last confirmed outbox row is the release `s` that guests read. Nothing has to be there for the baseline. */
const LEDGER_AGREES = `((SELECT jsonb_build_array(o.sequence, o.new_release_id) FROM activist_radar.publication_outbox o
    WHERE o.state = 'eligible' ORDER BY o.sequence DESC LIMIT 1)
  IS NOT DISTINCT FROM CASE WHEN s.sequence > 0 THEN jsonb_build_array(s.sequence, s.current_release_id) END)`;

export type HeldReason = 'wrong-environment' | 'publication-frozen' | 'reads-closed' | 'ledger-mismatch' | 'delivery-mismatch' | 'release-damaged';

interface Served extends Notice {
  held: HeldReason | null;
  /** Announced after the cutover and not settled yet. */
  due: boolean;
}

/**
 * The served release and any reason to send nothing, in one statement. Digests are compared only when something is due.
 * Before a baseline is admitted there is no environment, so that counts as the wrong one.
 */
async function readServed(conn: SqlExecutor, restoreId: string, watermark: number): Promise<Served> {
  const [row] = await conn.query<Served & Record<string, unknown>>(`
    SELECT s.sequence, s.current_release_id AS "releaseId", due.is_due AS due, CASE
      WHEN c.environment IS DISTINCT FROM $2 THEN 'wrong-environment'
      WHEN c.frozen_reason IS NOT NULL THEN 'publication-frozen'
      WHEN NOT ${LEDGER_AGREES} THEN 'ledger-mismatch'
      -- The previous release must be what that confirmation left: none after a rollback. A baseline has no row to compare.
      WHEN s.sequence > 0 AND s.previous_release_id IS DISTINCT FROM (
        SELECT CASE WHEN o.operation = 'publish' THEN o.prior_release_id END
        FROM activist_radar.publication_outbox o WHERE o.sequence = s.sequence) THEN 'ledger-mismatch'
      WHEN EXISTS (SELECT 1 FROM activist_radar_notices.deliveries d
        WHERE d.sequence = s.sequence AND d.release_id <> s.current_release_id) THEN 'delivery-mismatch'
      -- A missing approval counts as damage. After a rollback there is no previous release to check.
      WHEN due.is_due AND EXISTS (SELECT 1 FROM unnest(ARRAY[s.current_release_id, s.previous_release_id]) r(id)
        LEFT JOIN activist_radar.release_allows a ON a.release_id = r.id
        WHERE r.id IS NOT NULL
          AND activist_radar.release_ref(r.id) IS DISTINCT FROM jsonb_build_object(
            'releaseId', a.release_id, 'manifestSha256', a.manifest_sha256, 'checkpointSha256', a.checkpoint_sha256)) THEN 'release-damaged'
      -- Last, because it also closes for damage that has a more exact reason above. It alone decides what guests may read.
      WHEN NOT EXISTS (SELECT 1 FROM activist_radar.guest_releases($1) g
        WHERE g.slot = 'current' AND g.release_id = s.current_release_id AND g.served_sequence = s.sequence) THEN 'reads-closed'
    END AS held
    FROM activist_radar.publication_control c
    LEFT JOIN activist_radar.served_pointer s ON s.id
    CROSS JOIN LATERAL (SELECT s.sequence > $3::INTEGER AND NOT EXISTS (SELECT 1 FROM activist_radar_notices.deliveries d
      WHERE d.sequence = s.sequence AND d.state <> 'pending') AS is_due) due
    WHERE c.id`, [restoreId, LOCAL_FIXTURE_ENVIRONMENT, watermark]);
  return row!;
}

function assertLocal(db: DatabaseHandle, restoreId: string): void {
  if (db.kind !== 'pglite') throw new Error('The notice drill only runs on an embedded database');
  RestoreIdSchema.parse(restoreId);
}

/**
 * Turns dispatch on, once. `watermark` is the served sequence the operator agreed to start after, so nothing up to it is ever
 * announced. Repeating the same cutover changes nothing.
 */
export async function cutOver(db: DatabaseHandle, { restoreId, watermark }: { restoreId: string; watermark: number }): Promise<void> {
  assertLocal(db, restoreId);
  await db.withWriteTransaction(async (conn) => {
    await conn.exec(STATE_SQL);
    const [existing] = await conn.query<{ watermark: number }>('SELECT watermark FROM activist_radar_notices.control');
    if (existing?.watermark === watermark) return;
    if (existing) throw new Error(`Notices already start after sequence ${existing.watermark}`);
    const served = await readServed(conn, restoreId, watermark);
    if (served.held) throw new Error(`Notices cannot start: ${served.held}`);
    if (served.sequence !== watermark) throw new Error(`Guests read sequence ${served.sequence}, not the agreed ${watermark}`);
    await conn.query('INSERT INTO activist_radar_notices.control (watermark) VALUES ($1)', [watermark]);
  });
}

export interface DrainOptions {
  /** The readers' restore ID, so a restored copy sends nothing until its reads open. */
  restoreId: string;
  /** Called for every attempt. It holds the key, the dispatcher does not. */
  sign: (notice: Notice, now: number) => NoticeRequest;
  /** Resolves with the receiver's answer, whatever it is. */
  transport: (request: NoticeRequest, signal: AbortSignal) => Promise<unknown>;
  // ponytail: leases use the caller's clock. Use clock_timestamp() before dispatchers run on more than one machine.
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
}

export interface DrainResult {
  /**
   * `idle`: nothing left to send. `backlog`: still pending, after the last attempt or a conflict. `held`: not safe to send.
   * `busy`: another dispatcher holds the lease. `off`: no cutover yet.
   */
  status: 'idle' | 'backlog' | 'held' | 'busy' | 'off';
  /** Settled by a receipt in this drain, in order. */
  delivered: Notice[];
  /** What a person must hear about. */
  alerts: string[];
}

/** Whether readers may be told about outbox row `o`: its release was approved, and never denied. */
const APPROVED = `(EXISTS (SELECT 1 FROM activist_radar.release_allows a WHERE a.release_id = o.new_release_id)
  AND NOT EXISTS (SELECT 1 FROM activist_radar.release_denials x WHERE x.release_id = o.new_release_id))`;

type Step = { status: 'send'; notice: Notice } | { status: Exclude<DrainResult['status'], 'backlog'>; alerts: string[] };

/** Takes or renews the lease, checks policy and the served pair, settles what must not be sent, and counts the attempt. */
async function nextStep(conn: SqlExecutor, token: string, now: number, restoreId: string): Promise<Step> {
  const [{ installed } = { installed: false }] = await conn.query<{ installed: boolean }>(
    "SELECT to_regclass('activist_radar_notices.control') IS NOT NULL AS installed");
  if (!installed) return { status: 'off', alerts: [] };
  const [lease] = await conn.query<{ watermark: number }>(
    `UPDATE activist_radar_notices.control SET lease_token = $1, lease_until = $2
     WHERE lease_token = $1 OR lease_until <= $3 RETURNING watermark`, [token, now + LEASE_MS, now]);
  if (!lease) {
    const [row] = await conn.query('SELECT 1 FROM activist_radar_notices.control');
    return { status: row ? 'busy' : 'off', alerts: [] };
  }

  const { held, due, sequence, releaseId } = await readServed(conn, restoreId, lease.watermark);
  if (held) return { status: 'held', alerts: [held] };
  if (!due) return { status: 'idle', alerts: sequence >= SEQUENCE_ALERT ? ['sequence-near-limit'] : [] };
  // Each earlier send settled everything before it, so only the last known row can still be pending. Start there.
  await conn.query(
    `INSERT INTO activist_radar_notices.deliveries AS d (sequence, release_id, state)
     SELECT o.sequence, o.new_release_id, CASE WHEN ${APPROVED} THEN 'superseded' ELSE 'withheld' END
     FROM activist_radar.publication_outbox o
     WHERE o.state = 'eligible' AND o.sequence > $1 AND o.sequence < $2
       AND o.sequence >= (SELECT coalesce(max(sequence), 0) FROM activist_radar_notices.deliveries)
     ON CONFLICT (sequence) DO UPDATE SET state = EXCLUDED.state WHERE d.state = 'pending'`, [lease.watermark, sequence]);
  await conn.query(
    `INSERT INTO activist_radar_notices.deliveries AS d (sequence, release_id, state, attempts) VALUES ($1, $2, 'pending', 1)
     ON CONFLICT (sequence) DO UPDATE SET attempts = d.attempts + 1`, [sequence, releaseId]);
  return { status: 'send', notice: { sequence, releaseId } };
}

/** The receipt for this exact notice, or why there is none. */
async function send(notice: Notice, { sign, transport, now = Date.now, timeoutMs = SEND_TIMEOUT_MS }: DrainOptions): Promise<NoticeReceipt | string> {
  const timeout = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  try {
    const answer = await Promise.race([
      transport(sign(notice, now()), timeout.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => { reject(new Error('Timed out')); timeout.abort(); }, timeoutMs);
      }),
    ]);
    const { success, data } = NoticeReceiptSchema.safeParse(answer);
    if (!success || data.sequence !== notice.sequence || data.releaseId !== notice.releaseId) return 'invalid-receipt';
    return data.outcome === 'advanced' || data.outcome === 'duplicate' ? data : `receiver-${data.outcome}`;
  } catch {
    return 'no-receipt';
  } finally {
    clearTimeout(timer);
  }
}

/** Sends what is due. Run it after every confirmation, on every retry and after a run that changed nothing. */
export async function drainNotices(db: DatabaseHandle, options: DrainOptions): Promise<DrainResult> {
  const { restoreId, now = Date.now, sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }) } = options;
  assertLocal(db, restoreId);
  const token = randomUUID();
  const delivered: Notice[] = [];
  let failures = 0;
  try {
    for (;;) {
      const step = await db.withWriteTransaction((conn) => nextStep(conn, token, now(), restoreId));
      if (step.status !== 'send') return { ...step, delivered };
      const { notice } = step;
      const receipt = await send(notice, options);
      if (typeof receipt !== 'string') {
        // Not tied to the lease: a genuine receipt stays true when it arrives late.
        const [row] = await db.withWriteTransaction((conn) => conn.query<{ settled: boolean; earlier: boolean }>(
          `WITH settled AS (UPDATE activist_radar_notices.deliveries SET state = 'delivered', receipt = $3::JSONB
             WHERE sequence = $1 AND release_id = $2 AND state = 'pending' RETURNING 1)
           SELECT EXISTS (SELECT 1 FROM settled) AS settled, EXISTS (SELECT 1 FROM activist_radar_notices.deliveries
             WHERE sequence = $1 AND release_id = $2 AND state <> 'pending') AS earlier`,
          [notice.sequence, notice.releaseId, canonicalJson(receipt)]));
        if (row!.settled) delivered.push(notice);
        // The row is gone or names another release. Going on could send the same notice forever.
        else if (!row!.earlier) return { status: 'held', delivered, alerts: ['delivery-mismatch' satisfies HeldReason] };
        failures = 0;
        continue;
      }
      // A conflict is not an outage. Waiting could let a newer release replace this one, and the alert with it.
      const wait = receipt === 'receiver-conflict' ? undefined : BACKOFF_MS[failures++];
      if (wait === undefined) return { status: 'backlog', delivered, alerts: [receipt] };
      await sleep(wait);
    }
  } finally {
    // If this fails, the lease expires by itself. Before the cutover there is no table.
    await db.withConnection((conn) => conn.query(
      'UPDATE activist_radar_notices.control SET lease_token = NULL, lease_until = 0 WHERE lease_token = $1', [token])).catch(() => undefined);
  }
}

/** Internal: `through` is a raw position. Anything public must wrap it in an opaque cursor, and never send it as it is. */
export interface TransitionPage {
  /** What guests read now, from the same statement. */
  served: Notice;
  /** Confirmed and approved, oldest first. Withheld releases are left out. A gap in the sequences does not say why. */
  transitions: Notice[];
  /** The `after` of the next page. The last page ends at the served sequence. */
  through: number;
}

const PageSchema = z.object({ after: GuestReleaseSchema.shape.servedSequence.unwrap(), limit: z.int().min(1).max(100) });

/**
 * Internal history read, for a server that wraps its position. Null means there is nothing safe to report now: guests may read
 * nothing, or the outbox disagrees with what they read. The reader keeps its place either way.
 */
export async function readTransitions(db: DatabaseHandle, { restoreId, ...page }: { restoreId: string; after: number; limit?: number }): Promise<TransitionPage | null> {
  assertLocal(db, restoreId);
  const { after, limit } = PageSchema.parse({ limit: 50, ...page });
  const [row] = await db.withConnection((conn) => conn.query<Notice & { transitions: Notice[] }>(`
    SELECT s.sequence, s.current_release_id AS "releaseId", (
      SELECT coalesce(jsonb_agg(jsonb_build_object('sequence', t.sequence, 'releaseId', t.new_release_id) ORDER BY t.sequence), '[]')
      FROM (SELECT o.sequence, o.new_release_id FROM activist_radar.publication_outbox o
        WHERE o.state = 'eligible' AND o.sequence > $2 AND o.sequence <= s.sequence AND ${APPROVED}
        ORDER BY o.sequence LIMIT $3) t) AS transitions
    FROM (SELECT g.served_sequence AS sequence, g.release_id AS current_release_id
      FROM activist_radar.guest_releases($1) g WHERE g.slot = 'current') s`, [restoreId, after, limit]));
  if (!row) return null;
  const { sequence, releaseId, transitions } = row;
  return { served: { sequence, releaseId }, transitions, through: transitions.length < limit ? sequence : transitions.at(-1)!.sequence };
}
