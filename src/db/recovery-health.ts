/**
 * Private, read-only diagnosis of publication and recovery. `pnpm publication show-state` runs it, as the owner of the tables.
 *
 * It returns fixed codes and counts, never release IDs, reasons or error text. Evidence that is missing, unreadable or from the
 * future is a failure, not a pass. It changes nothing: an overdue slot is reported and stays pending until a person or
 * `reconcilePublication` settles it. It cannot see the journal or stored objects, so `healthy` says nothing about either.
 */
import { z } from 'zod';
import { SEQUENCE_ALERT } from '../notices/dispatcher.ts';
import { RestoreIdSchema } from '../shared/publication.ts';
import { getDatabaseSizeBytes, type DatabaseHandle, type SqlExecutor } from './pg-client.ts';

const MIB = 1024 * 1024;
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const LAST_SEQUENCE = 2_147_483_647;

/** Database commit to confirmation. */
export const CONFIRM_BUDGET_MS = 5 * MINUTE_MS;
/** Each step before the commit: proposal to reservation, then reservation to commit. */
export const HANDOFF_BUDGET_MS = 15 * MINUTE_MS;
export const MAX_COMPLETION_AGE_MS = 26 * 60 * MINUTE_MS;
/** A backlog may last as long as a tab can take to find the release without a notice. */
export const NOTICE_BUDGET_MS = 5 * MINUTE_MS;
/** Refresh covers up to the day before it runs, and 26 hours can cross two midnights. */
export const MAX_COVERAGE_LAG_DAYS = 3;

export const CAPACITY_WARNING_BYTES = 350 * MIB;
export const CAPACITY_LIMIT_BYTES = 420 * MIB;
export const CAPACITY_EMERGENCY_BYTES = 480 * MIB;

export interface CapacityEvidence {
  /** Bytes the plan was verified to allow. A guess is `unknown`, and a plan that was turned down is `refused`. */
  plan: number | 'unknown' | 'refused';
  /** Forecast peak, with both served releases and the candidate. */
  projectedPeakBytes: number | null;
  /** Kept free for the writes that settle a commit, and for a denial at the worst moment. */
  confirmationBytes: number | null;
  denialBytes: number | null;
}

export interface CapacityDecision {
  code: 'capacity-emergency' | 'capacity-evidence-missing' | 'capacity-plan-unverified' | 'capacity-refused' | 'capacity-warning' | null;
  /** Whether a candidate may be staged or committed. A warning still allows it. */
  allowed: boolean;
  neededBytes: number | null;
  limitBytes: number | null;
}

const isBytes = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

/**
 * Call it before staging, and again inside the staging transaction with the size measured there. The larger of the forecast and
 * the measurement counts, plus both reserves. A size at a threshold has reached it.
 */
export function decideCapacity(measuredBytes: number | null, { plan, projectedPeakBytes, confirmationBytes, denialBytes }: CapacityEvidence): CapacityDecision {
  const neededBytes = isBytes(measuredBytes) && isBytes(projectedPeakBytes) && isBytes(confirmationBytes) && isBytes(denialBytes)
    ? Math.max(measuredBytes, projectedPeakBytes) + confirmationBytes + denialBytes : null;
  const limitBytes = isBytes(plan) ? Math.min(CAPACITY_LIMIT_BYTES, plan) : null;
  const decide = (code: CapacityDecision['code']) => ({ code, allowed: code === null || code === 'capacity-warning', neededBytes, limitBytes });
  // First, because the alarm must not depend on the rest of the evidence.
  if (measuredBytes !== null && measuredBytes >= CAPACITY_EMERGENCY_BYTES) return decide('capacity-emergency');
  if (neededBytes === null) return decide('capacity-evidence-missing');
  if (limitBytes === null) return decide('capacity-plan-unverified');
  if (neededBytes >= limitBytes) return decide('capacity-refused');
  return decide(neededBytes >= CAPACITY_WARNING_BYTES ? 'capacity-warning' : null);
}

type Clock = 'pending' | 'refresh' | 'build' | 'coverage' | 'notice';

export type FailureCode =
  | 'evidence-unreadable' | 'restore-id-invalid' | 'control-missing' | 'baseline-missing' | 'pointer-missing'
  | 'publication-frozen' | 'restore-gate-closed' | 'restore-id-mismatch' | 'reads-closed' | 'release-damaged' | 'denial-unjournaled'
  | 'pointer-divergence' | 'ledger-divergence' | 'pending-refused' | 'handoff-overdue' | 'confirmation-overdue' | 'sequence-exhausted'
  | 'refresh-missing' | 'refresh-invalid' | 'refresh-failed' | 'refresh-overdue' | 'refresh-divergence' | 'coverage-missing' | 'notices-missing'
  | `${Clock}-clock-invalid` | `${Clock}-clock-future`
  | Exclude<CapacityDecision['code'], 'capacity-warning' | null>;

export type WarningCode =
  | 'sequence-near-limit' | 'refresh-displaced' | 'refresh-warnings' | 'coverage-behind' | 'archives-deferred'
  | 'poison-skipped' | 'notice-backlog' | 'capacity-warning';

/** Null where the evidence is missing, or where there is nothing to count. */
export interface HealthCounts {
  slot: 'none' | 'proposed' | 'reserved' | 'committed';
  /** Since the slot's last step. For a committed one, since the database committed it. */
  pendingSeconds: number | null;
  /** Since the last refresh finished, also when it changed nothing. */
  completionSeconds: number | null;
  /** Since the served release was built. It has no limit of its own. */
  buildSeconds: number | null;
  coverageLagDays: number | null;
  deferredArchives: number | null;
  refreshWarnings: number | null;
  poisonSkipped: number;
  /** Failing, but not skipped yet. */
  poisonFailing: number;
  /** Confirmed releases whose notice is not settled. Null while notices are off. */
  noticeBacklog: number | null;
  sequencesLeft: number;
  databaseBytes: number;
  neededBytes: number | null;
  limitBytes: number | null;
}

export interface RecoveryHealth {
  status: 'healthy' | 'warning' | 'failed';
  failures: FailureCode[];
  warnings: WarningCode[];
  counts: HealthCounts | null;
}

export interface RecoveryHealthOptions extends CapacityEvidence {
  /** The restore ID that readers are configured with. */
  restoreId: string;
  /** Whether notices should be on. Their state is reported either way, but only then is it a failure if it is missing. */
  notices: boolean;
  /** Defaults to the database clock, which also stamps commits. */
  now?: Date;
}

/**
 * All state in one statement. `pair_agrees` and `ledger_agrees` follow `assert_pending_consistent`, which takes a row lock and so
 * cannot run in a read-only transaction. They are stricter in two ways. A proposal already freezes both pairs. And the served
 * release must be the last one confirmed, exactly as its reservation, outbox row, approval and journal marker say. Older
 * history is only checked for outbox rows that their reservation contradicts and markers that do not match their digest.
 */
const STATE_SQL = `
  SELECT extract(epoch FROM now())::DOUBLE PRECISION * 1000 AS now,
    c.mode = 'served' AS admitted, c.frozen_reason IS NOT NULL AS frozen, c.restore_id IS NOT NULL AS gate_open,
    c.restore_id IS NOT DISTINCT FROM $1 AS gate_matches, c.sequence_floor AS floor,
    p.id IS NOT NULL AND s.id IS NOT NULL AS pointed,
    (SELECT count(*)::INTEGER FROM activist_radar.guest_releases($1)) AS readable,
    EXISTS (SELECT 1 FROM activist_radar.release_denials WHERE generation IS NULL) AS unjournaled,
    EXISTS (SELECT 1 FROM activist_radar.release_allows a WHERE a.release_id IN (s.current_release_id, s.previous_release_id)
      AND NOT EXISTS (SELECT 1 FROM activist_radar.release_denials d WHERE d.release_id = a.release_id) AND NOT activist_radar.release_intact(a.release_id))
      -- A committed candidate has no approval yet, only its intent.
      OR (k.state = 'committed' AND activist_radar.release_ref(p.current_release_id) IS DISTINCT FROM x.i -> 'target') AS damaged,
    -- What assert_intent_permitted refuses, apart from expiry. Every denial raises the revision.
    k.id IS NOT NULL AND (k.abandoning OR (x.i ->> 'policyRevision')::INTEGER IS DISTINCT FROM activist_radar.policy_revision()) AS refused,
    -- Both pairs agree when nothing is pending. A pending publication freezes that state as its base, so the base must agree too.
    (x.base #>> '{committed,currentReleaseId}' = x.base #>> '{served,currentReleaseId}'
      AND (x.base #>> '{served,previousReleaseId}' IS NULL OR x.base #>> '{served,previousReleaseId}' = x.base #>> '{committed,previousReleaseId}')
      AND (k.id IS NULL OR (x.served = x.base -> 'served'
        AND x.committed = CASE k.state WHEN 'committed' THEN activist_radar.intent_pair(x.i) ELSE x.base -> 'committed' END))) IS TRUE AS pair_agrees,
    (c.sequence_floor = (SELECT coalesce(max(sequence), 0) FROM activist_radar.publication_reservations)
      AND c.sequence_floor = (SELECT coalesce(max(sequence), 0) FROM activist_radar.publication_markers)
      AND (SELECT count(*) FROM activist_radar.publication_reservations WHERE state = 'reserved') = CASE WHEN k.sequence IS NULL THEN 0 ELSE 1 END
      AND (SELECT count(*) FROM activist_radar.publication_outbox WHERE state = 'ineligible') = CASE k.state WHEN 'committed' THEN 1 ELSE 0 END
      -- Every outbox row follows from its reservation, so one that is reserved again, or gone, has no settled row.
      AND NOT EXISTS (SELECT 1 FROM activist_radar.publication_outbox o LEFT JOIN activist_radar.publication_reservations r ON r.sequence = o.sequence
        WHERE r.state IS DISTINCT FROM CASE o.state WHEN 'ineligible' THEN 'reserved' WHEN 'eligible' THEN 'confirmed' ELSE 'rejected' END)
      -- A marker proves nothing under a digest that its text does not have.
      AND NOT EXISTS (SELECT 1 FROM activist_radar.publication_markers WHERE marker_sha256 IS DISTINCT FROM activist_radar.sha256_text(marker_text))
      AND (k.id IS NULL OR activist_radar.sha256_text(k.intent_text) = k.intent_sha256)
      AND (k.sequence IS NULL OR EXISTS (SELECT 1 FROM activist_radar.publication_reservations r WHERE r.sequence = k.sequence
        AND r.state = 'reserved' AND r.intent_text = k.intent_text AND r.intent_sha256 = k.intent_sha256))
      AND (k.sequence IS NULL OR EXISTS (SELECT 1 FROM activist_radar.publication_markers m WHERE m.kind = 'reserve'
        AND m.sequence = k.sequence AND NOT m.superseded AND m.marker_text::JSONB ->> 'intentSha256' = k.intent_sha256))
      -- A marker that already settled the pending sequence, left behind by a partial restore. The next line finds a confirmation.
      AND NOT EXISTS (SELECT 1 FROM activist_radar.publication_markers m WHERE m.sequence = k.sequence AND m.kind IN ('reject', 'abandon'))
      AND s.sequence = (SELECT coalesce(max(sequence), 0) FROM activist_radar.publication_markers WHERE kind = 'confirm' AND NOT superseded)
      AND (k.state IS DISTINCT FROM 'committed' OR EXISTS (SELECT 1 FROM activist_radar.publication_outbox o WHERE o.sequence = k.sequence
        AND o.state = 'ineligible' AND o.operation = x.i ->> 'operation'
        AND o.prior_release_id = x.i #>> '{base,committed,currentReleaseId}' AND o.new_release_id = x.i #>> '{target,releaseId}'))
      AND s.sequence = (SELECT coalesce(max(sequence), 0) FROM activist_radar.publication_outbox WHERE state = 'eligible')
      AND s.sequence = (SELECT coalesce(max(sequence), 0) FROM activist_radar.publication_reservations WHERE state = 'confirmed')
      -- Sequence 0 is the baseline, which had no reservation.
      AND (s.sequence = 0 OR EXISTS (SELECT 1 FROM activist_radar.publication_reservations r
        JOIN activist_radar.publication_outbox o ON o.sequence = r.sequence
        JOIN activist_radar.publication_markers m ON m.generation = s.generation
        JOIN activist_radar.release_allows a ON a.release_id = s.current_release_id
        CROSS JOIN LATERAL (SELECT r.intent_text::JSONB AS i) h
        WHERE r.sequence = s.sequence AND r.state = 'confirmed' AND r.intent_sha256 = activist_radar.sha256_text(r.intent_text)
          AND m.kind = 'confirm' AND m.sequence = s.sequence AND NOT m.superseded AND m.marker_text::JSONB ->> 'intentSha256' = r.intent_sha256
          AND o.operation = h.i ->> 'operation' AND o.prior_release_id = h.i #>> '{base,committed,currentReleaseId}'
          AND o.new_release_id = h.i #>> '{target,releaseId}'
          AND activist_radar.intent_pair(h.i) = x.served - 'sequence' - 'generation'
          AND h.i -> 'target' = jsonb_build_object(
            'releaseId', a.release_id, 'manifestSha256', a.manifest_sha256, 'checkpointSha256', a.checkpoint_sha256)))) IS TRUE AS ledger_agrees,
    k.state AS slot, extract(epoch FROM CASE k.state
      WHEN 'proposed' THEN k.proposed_at
      WHEN 'reserved' THEN (SELECT m.applied_at FROM activist_radar.publication_markers m WHERE m.kind = 'reserve' AND m.sequence = k.sequence)
      ELSE k.committed_at END)::DOUBLE PRECISION * 1000 AS slot_since,
    r.status AS refresh, r.completed_at,
    r.status = 'failed' OR (r.status = 'success' AND r.stage = 'complete' AND r.error IS NULL AND r.release_id IS NOT NULL) AS refresh_valid,
    coalesce(jsonb_array_length(nullif(r.warnings_json, 'null')), 0) AS refresh_warnings,
    CASE WHEN r.release_id = p.current_release_id THEN 'committed'
      WHEN t.state = 'rejected' AND r.release_id = t.new_release_id THEN 'displaced'
      WHEN t.state <> 'rejected' AND r.release_id = t.prior_release_id AND p.current_release_id = t.new_release_id THEN 'displaced'
    END AS refresh_release,
    -- When its release was replaced or rejected, or null unless the reservation, its intent and any rejection marker all say so.
    -- A replay stamps applied_at again, so a rejection counts from its journaled time.
    (SELECT extract(epoch FROM CASE t.state WHEN 'rejected' THEN (m.marker_text::JSONB ->> 'at')::TIMESTAMPTZ ELSE t.created_at END)
      FROM activist_radar.publication_reservations v
      CROSS JOIN LATERAL (SELECT v.intent_text::JSONB AS i) h
      LEFT JOIN activist_radar.publication_markers m ON m.kind = 'reject' AND m.sequence = v.sequence AND NOT m.superseded
        AND m.marker_sha256 = activist_radar.sha256_text(m.marker_text) AND m.marker_text::JSONB ->> 'intentSha256' = v.intent_sha256
      WHERE v.sequence = t.sequence AND v.intent_sha256 = activist_radar.sha256_text(v.intent_text)
        AND v.state = CASE t.state WHEN 'ineligible' THEN 'reserved' WHEN 'eligible' THEN 'confirmed' ELSE 'rejected' END
        AND t.operation = h.i ->> 'operation' AND t.prior_release_id = h.i #>> '{base,committed,currentReleaseId}'
        AND t.new_release_id = h.i #>> '{target,releaseId}')::DOUBLE PRECISION * 1000 AS displaced_at,
    b.built_at, q.checkpoint_json ->> 'throughDate' AS through_date,
    coalesce(jsonb_array_length(q.checkpoint_json -> 'pendingArchiveRetries'), 0) AS deferred_archives,
    (SELECT count(*)::INTEGER FROM activist_radar.refresh_poison_filings WHERE skipped_at IS NOT NULL) AS poison_skipped,
    (SELECT count(*)::INTEGER FROM activist_radar.refresh_poison_filings WHERE skipped_at IS NULL) AS poison_failing,
    to_regclass('activist_radar_notices.control') IS NOT NULL AS notices_installed
  FROM activist_radar.publication_control c
  LEFT JOIN (TABLE activist_radar.committed_pointer UNION ALL TABLE activist_radar.release_pointer) p ON p.id
  LEFT JOIN activist_radar.served_pointer s ON s.id
  LEFT JOIN activist_radar.publication_slot k ON k.id
  LEFT JOIN activist_radar.refresh_status r ON r.id
  LEFT JOIN activist_radar.releases b ON b.release_id = s.current_release_id
  LEFT JOIN activist_radar.release_checkpoints q ON q.release_id = p.current_release_id
  LEFT JOIN LATERAL (SELECT * FROM activist_radar.publication_outbox ORDER BY sequence DESC LIMIT 1) t ON TRUE
  CROSS JOIN LATERAL (SELECT k.intent_text::JSONB AS i, activist_radar.committed_pair() AS committed, activist_radar.served_pair() AS served,
    CASE WHEN k.id IS NULL THEN jsonb_build_object('committed', activist_radar.committed_pair(), 'served', activist_radar.served_pair())
      ELSE k.intent_text::JSONB -> 'base' END AS base) x
  WHERE c.id`;

interface State extends Record<string, unknown> {
  now: number;
  admitted: boolean; frozen: boolean; gate_open: boolean; gate_matches: boolean; floor: number;
  pointed: boolean; readable: number; unjournaled: boolean; damaged: boolean; refused: boolean; pair_agrees: boolean; ledger_agrees: boolean;
  slot: 'proposed' | 'reserved' | 'committed' | null; slot_since: number | null;
  refresh: string | null; completed_at: string | null; refresh_valid: boolean | null; refresh_warnings: number;
  refresh_release: 'committed' | 'displaced' | null; displaced_at: number | null;
  built_at: string | null; through_date: string | null; deferred_archives: number;
  poison_skipped: number; poison_failing: number; notices_installed: boolean;
}

/**
 * The same rows that a dispatcher still has to settle. No row while notices are off. Times are text in the one format that the
 * journal writes, which sorts by time. `readable` counts the rows that keep to it, so one bad time cannot hide behind the others.
 */
const NOTICES_SQL = `
  SELECT (SELECT jsonb_build_object('count', count(*), 'oldest', min(o.ready_at COLLATE "C"), 'newest', max(o.ready_at COLLATE "C"),
      'readable', count(*) FILTER (WHERE o.ready_at ~ '^[0-9]{4}(-[0-9]{2}){2}T[0-9]{2}(:[0-9]{2}){2}[.][0-9]{3}Z$' AND pg_input_is_valid(o.ready_at, 'timestamptz')))
    FROM activist_radar.publication_outbox o
    WHERE o.state = 'eligible' AND o.sequence > c.watermark AND NOT EXISTS (SELECT 1 FROM activist_radar_notices.deliveries d
      WHERE d.sequence = o.sequence AND d.state <> 'pending')) AS backlog
  FROM activist_radar_notices.control c`;

const DateTimeSchema = z.iso.datetime({ offset: true });
const toTime = (text: string | null) => (DateTimeSchema.safeParse(text).success ? Date.parse(text!) : null);
const toSeconds = (ms: number | null) => (ms === null ? null : Math.floor(ms / 1000));

export async function readRecoveryHealth(db: DatabaseHandle, options: RecoveryHealthOptions): Promise<RecoveryHealth> {
  const failed = (code: FailureCode): RecoveryHealth => ({ status: 'failed', failures: [code], warnings: [], counts: null });
  if (!RestoreIdSchema.safeParse(options.restoreId).success) return failed('restore-id-invalid');
  try {
    return await db.withReadTransaction((conn) => diagnose(conn, options));
  } catch {
    // The error text can name private state.
    return failed('evidence-unreadable');
  }
}

async function diagnose(conn: SqlExecutor, { restoreId, notices, now: clock, ...evidence }: RecoveryHealthOptions): Promise<RecoveryHealth> {
  const failures: FailureCode[] = [];
  const warnings: WarningCode[] = [];
  const result = (counts: HealthCounts | null): RecoveryHealth =>
    ({ status: failures.length > 0 ? 'failed' : warnings.length > 0 ? 'warning' : 'healthy', failures, warnings, counts });

  const [state] = await conn.query<State>(STATE_SQL, [restoreId]);
  if (!state) {
    failures.push('control-missing');
    return result(null);
  }
  const now = clock ? clock.getTime() : state.now;
  /** Milliseconds since `time`, or null with a failure when that cannot be known. */
  const ageOf = (name: Clock, time: number | null): number | null => {
    const age = now - (time ?? NaN);
    if (Number.isFinite(age) && age >= 0) return age;
    failures.push(Number.isFinite(age) ? `${name}-clock-future` : `${name}-clock-invalid`);
    return null;
  };

  if (state.frozen) failures.push('publication-frozen');
  if (!state.admitted) failures.push('baseline-missing');
  else if (!state.pointed) failures.push('pointer-missing');
  else {
    if (!state.gate_open) failures.push('restore-gate-closed');
    else if (!state.gate_matches) failures.push('restore-id-mismatch');
    else if (state.readable === 0) failures.push('reads-closed');
    if (state.damaged) failures.push('release-damaged');
    if (!state.pair_agrees) failures.push('pointer-divergence');
    if (!state.ledger_agrees) failures.push('ledger-divergence');
  }
  if (state.unjournaled) failures.push('denial-unjournaled');
  if (state.floor >= LAST_SEQUENCE) failures.push('sequence-exhausted');
  else if (state.floor >= SEQUENCE_ALERT) warnings.push('sequence-near-limit');

  if (state.refused) failures.push('pending-refused');
  const pending = state.slot && ageOf('pending', state.slot_since);
  if (pending !== null) {
    if (state.slot === 'committed' && pending > CONFIRM_BUDGET_MS) failures.push('confirmation-overdue');
    if (state.slot !== 'committed' && pending > HANDOFF_BUDGET_MS) failures.push('handoff-overdue');
  }

  let completion: number | null = null;
  if (state.refresh === null) failures.push('refresh-missing');
  else {
    const completedAt = toTime(state.completed_at);
    completion = ageOf('refresh', completedAt);
    if (completion !== null && completion > MAX_COMPLETION_AGE_MS) failures.push('refresh-overdue');
    if (!state.refresh_valid) failures.push('refresh-invalid');
    else if (state.refresh === 'failed') failures.push('refresh-failed');
    else if (state.refresh_release !== 'committed') {
      // A refresh is only behind if its release was replaced or rejected later. One that finished afterwards, or without proof of
      // the order, should name the committed one.
      const displacedLater = state.refresh_release === 'displaced' && completedAt !== null && state.displaced_at !== null
        && completedAt < state.displaced_at && state.displaced_at <= now;
      if (displacedLater) warnings.push('refresh-displaced');
      else failures.push('refresh-divergence');
    }
    if (state.refresh_warnings > 0) warnings.push('refresh-warnings');
  }
  const build = state.pointed ? ageOf('build', toTime(state.built_at)) : null;

  let lag: number | null = null;
  if (state.through_date === null) failures.push('coverage-missing');
  else {
    const through = z.iso.date().safeParse(state.through_date).success ? Date.parse(state.through_date) : null;
    // The day itself has to be over before it can be covered.
    if (ageOf('coverage', through === null ? null : through + DAY_MS) !== null) {
      lag = Math.floor((now - through!) / DAY_MS);
      if (lag > MAX_COVERAGE_LAG_DAYS) warnings.push('coverage-behind');
    }
    if (state.deferred_archives > 0) warnings.push('archives-deferred');
  }
  if (state.poison_skipped > 0) warnings.push('poison-skipped');

  const [notice] = state.notices_installed ? await conn.query<{ backlog: { count: number; readable: number; oldest: string | null; newest: string | null } }>(NOTICES_SQL) : [];
  if (!notice && notices) failures.push('notices-missing');
  if (notice && notice.backlog.count > 0) {
    const { count, readable, oldest, newest } = notice.backlog;
    // If the newest is not from the future, none is.
    const newestAge = ageOf('notice', readable === count ? toTime(newest) : null);
    if (newestAge !== null && now - toTime(oldest)! > NOTICE_BUDGET_MS) warnings.push('notice-backlog');
  }

  const databaseBytes = await getDatabaseSizeBytes(conn);
  const { code, neededBytes, limitBytes } = decideCapacity(databaseBytes, evidence);
  if (code === 'capacity-warning') warnings.push(code);
  else if (code !== null) failures.push(code);

  return result({
    slot: state.slot ?? 'none',
    pendingSeconds: toSeconds(pending),
    completionSeconds: toSeconds(completion),
    buildSeconds: toSeconds(build),
    coverageLagDays: lag,
    deferredArchives: state.through_date === null ? null : state.deferred_archives,
    refreshWarnings: state.refresh === null ? null : state.refresh_warnings,
    poisonSkipped: state.poison_skipped,
    poisonFailing: state.poison_failing,
    noticeBacklog: notice ? notice.backlog.count : null,
    sequencesLeft: LAST_SEQUENCE - state.floor,
    databaseBytes, neededBytes, limitBytes,
  });
}
