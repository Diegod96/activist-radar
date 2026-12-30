/**
 * The private diagnostic against the real protocol, on synthetic releases. Prints one line per step, and what it measured:
 *
 *   node_modules/.bin/vitest run --maxWorkers=1 --reporter=verbose tests/restore/recovery-health.test.ts
 *
 * The fixture releases have fixed dates, so ages use a fixed clock (SIMULATED). Bytes, times, queries and memory are MEASURED here.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getDatabaseSizeBytes, type DatabaseHandle, type SqlExecutor } from '../../src/db/pg-client.ts';
import { buildRelease } from '../../src/db/builder.ts';
import { abandonPublication, confirmPublication, denyRelease, proposePublication, readProtectedReleaseIds, rejectPublication, withdrawRelease } from '../../src/db/publication.ts';
import {
  CAPACITY_EMERGENCY_BYTES, CAPACITY_LIMIT_BYTES, CAPACITY_WARNING_BYTES, CONFIRM_BUDGET_MS, decideCapacity, HANDOFF_BUDGET_MS,
  MAX_COMPLETION_AGE_MS, readRecoveryHealth, type CapacityEvidence, type HealthCounts, type RecoveryHealth, type RecoveryHealthOptions,
} from '../../src/db/recovery-health.ts';
import { rollbackSnapshot, writeRefreshStatus } from '../../src/db/refresh-operations.ts';
import { cutOver, drainNotices, SEQUENCE_ALERT } from '../../src/notices/dispatcher.ts';
import { createSide } from '../notices/harness.ts';
import { commitFixture, fixtureBuild, writeFixtureFiles } from './fixture.ts';
import { createWorld, expected, RESTORE_ID, WORLD_TIMEOUT_MS, type World } from './world.ts';

const MIB = 1024 * 1024;
const HOUR_MS = 3_600_000;
const NOW = Date.parse('2026-12-23T13:00:00.000Z');
const iso = (time: number) => new Date(time).toISOString();
/** A made-up verified plan and reserves. The drill checks that its own confirmation and denial fit in them. */
const EVIDENCE: CapacityEvidence = { plan: 500 * MIB, projectedPeakBytes: 100 * MIB, confirmationBytes: MIB, denialBytes: MIB };

let w: World;
beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => undefined); });

const read = (changes: Partial<RecoveryHealthOptions> = {}, db: DatabaseHandle = w.db) =>
  readRecoveryHealth(db, { restoreId: RESTORE_ID, notices: false, now: new Date(NOW), ...EVIDENCE, ...changes });
const codesOf = ({ status, failures, warnings }: RecoveryHealth) => {
  expect(status).toBe(failures.length > 0 ? 'failed' : warnings.length > 0 ? 'warning' : 'healthy');
  return [...failures, ...warnings];
};
const codes = async (changes?: Partial<RecoveryHealthOptions>) => codesOf(await read(changes));
const refreshed = (releaseId: string, at: number) =>
  writeRefreshStatus({ dataDir: w.dataDir }, { status: 'success', stage: 'complete', completedAt: iso(at), releaseId, error: null });
/** Moves the database's own stamps of the pending step to the fixed clock. */
const stamp = (at: number) => w.db.withWriteTransaction(async (conn) => {
  await conn.query('UPDATE activist_radar.publication_slot SET proposed_at = $1, committed_at = CASE WHEN committed_at IS NOT NULL THEN $1::TIMESTAMPTZ END', [iso(at)]);
  await conn.query('UPDATE activist_radar.publication_markers SET applied_at = $1', [iso(at)]);
  await conn.query("UPDATE activist_radar.publication_outbox SET created_at = $1 WHERE state = 'ineligible'", [iso(at)]);
});

/**
 * SYNTHETIC scaling rows, not a history the protocol wrote: publications of releases that never existed, each rolled back to A.
 * Every reservation, outbox row, pointer and marker follows from its intent and from the row before it. The markers are not
 * signed and carry no valid control export, so no journal would accept them.
 */
const addSyntheticHistory = (count: number) => w.db.withWriteTransaction((conn) => conn.exec(`DO $$
  DECLARE
    base JSONB; intent JSONB; target JSONB; text TEXT; sha TEXT; marker TEXT; step TEXT;
    head activist_radar.publication_markers;
    template JSONB := (SELECT intent_text FROM activist_radar.publication_reservations WHERE sequence = 1)::JSONB;
    a JSONB := (SELECT activist_radar.release_ref('fixture-a'));
  BEGIN
    SELECT * INTO head FROM activist_radar.publication_markers ORDER BY generation DESC LIMIT 1;
    base := activist_radar.publication_base();
    FOR n IN 3..${2 + count} LOOP
      target := CASE WHEN n % 2 = 0 THEN a ELSE a || jsonb_build_object('releaseId', 'synthetic-' || n) END;
      intent := template || jsonb_build_object('nonce', md5(n::TEXT), 'operation', CASE WHEN n % 2 = 0 THEN 'rollback' ELSE 'publish' END,
        'target', target, 'base', base, 'policyRevision', activist_radar.policy_revision());
      text := activist_radar.canonical_json(intent);
      sha := activist_radar.sha256_text(text);
      INSERT INTO activist_radar.publication_reservations VALUES (n, text, sha, 'confirmed');
      INSERT INTO activist_radar.publication_outbox (sequence, operation, prior_release_id, new_release_id, state, ready_at)
        VALUES (n, intent ->> 'operation', base #>> '{committed,currentReleaseId}', target ->> 'releaseId', 'eligible', '${iso(NOW)}');
      FOREACH step IN ARRAY ARRAY['reserve', 'confirm'] LOOP
        marker := activist_radar.canonical_json(head.marker_text::JSONB || jsonb_build_object('generation', head.generation + 1,
          'previousSha256', head.marker_sha256, 'kind', step, 'at', '${iso(NOW)}', 'sequence', n, 'intentSha256', sha));
        INSERT INTO activist_radar.publication_markers (generation, kind, sequence, marker_text, marker_sha256, receipt_text)
          VALUES (head.generation + 1, step, n, marker, activist_radar.sha256_text(marker), head.receipt_text) RETURNING * INTO head;
      END LOOP;
      base := jsonb_build_object('committed', activist_radar.intent_pair(intent), 'current', target,
        'served', activist_radar.intent_pair(intent) || jsonb_build_object('sequence', n, 'generation', head.generation));
    END LOOP;
    UPDATE activist_radar.publication_control SET sequence_floor = ${2 + count};
    UPDATE activist_radar.served_pointer SET sequence = ${2 + count}, generation = head.generation;
    UPDATE activist_radar.release_allows SET generation = head.generation WHERE release_id = 'fixture-a';
  END $$`));

describe('capacity', () => {
  const decide = (measured: number | null, changes: Partial<CapacityEvidence> = {}) => {
    const { code, allowed } = decideCapacity(measured, { ...EVIDENCE, projectedPeakBytes: 1, ...changes });
    expect(allowed).toBe(code === null || code === 'capacity-warning');
    return code;
  };
  // Needed is the measurement plus both 1 MiB reserves.
  const needs = (bytes: number) => bytes - 2 * MIB;

  it('refuses at the lower of 420 MiB and the plan, warns at 350 MiB, and counts the reserves', () => {
    expect(decide(needs(CAPACITY_WARNING_BYTES) - 1)).toBeNull();
    expect(decide(needs(CAPACITY_WARNING_BYTES))).toBe('capacity-warning');
    expect(decide(needs(CAPACITY_LIMIT_BYTES) - 1)).toBe('capacity-warning');
    expect(decide(needs(CAPACITY_LIMIT_BYTES))).toBe('capacity-refused');
    expect(decide(needs(200 * MIB) - 1, { plan: 200 * MIB })).toBeNull();
    expect(decide(needs(200 * MIB), { plan: 200 * MIB })).toBe('capacity-refused');
    // The forecast counts when it is the larger one.
    expect(decide(MIB, { projectedPeakBytes: needs(CAPACITY_LIMIT_BYTES) })).toBe('capacity-refused');
    expect(decide(CAPACITY_EMERGENCY_BYTES - 1)).toBe('capacity-refused');
    expect(decide(CAPACITY_EMERGENCY_BYTES)).toBe('capacity-emergency');
  });

  it('is never green without a verified plan and every size', () => {
    for (const plan of ['unknown', 'refused', 0, -1, NaN, Infinity] as const) expect(decide(MIB, { plan }), String(plan)).toBe('capacity-plan-unverified');
    for (const missing of [null, 0, -1, 1.5, NaN]) {
      expect(decide(missing), String(missing)).toBe('capacity-evidence-missing');
      for (const name of ['projectedPeakBytes', 'confirmationBytes', 'denialBytes'] as const) {
        expect(decide(MIB, { [name]: missing }), `${name} ${missing}`).toBe('capacity-evidence-missing');
      }
    }
    expect(decide(CAPACITY_EMERGENCY_BYTES, { plan: 'unknown', projectedPeakBytes: null })).toBe('capacity-emergency');
  });
});

it('follows A/P -> B/A -> A, and measures the database at each step', async ({ annotate }) => {
  w = await createWorld();
  await w.admit();
  const size = () => w.db.withConnection(getDatabaseSizeBytes);
  const steps: string[] = [];
  const bytes: Record<string, number> = {};
  /** The expected codes, and that the diagnosis agrees with the protocol's own check and changed nothing. */
  const step = async (name: string, now: number, expectedCodes: string[], counts: Partial<HealthCounts> = {}) => {
    const state = async () => JSON.stringify([await w.pairs(), await w.pending(), await w.query('SELECT activist_radar.publication_export() AS text')]);
    const before = await state();
    expect(await codes({ now: new Date(now) }), name).toEqual(expectedCodes);
    const { status, counts: actual } = await read({ now: new Date(now) });
    expect(actual, name).toMatchObject(counts);
    expect(await state(), name).toBe(before);
    await w.query('SELECT activist_radar.assert_pending_consistent()');
    const { slot, pendingSeconds, completionSeconds, buildSeconds } = actual!;
    steps.push(`  ${name.padEnd(30)} ${(await w.pairs()).served.padEnd(24)} ${status.padEnd(8)} slot ${slot} ${pendingSeconds ?? '-'} s, `
      + `completed ${completionSeconds} s, built ${buildSeconds} s ago | ${expectedCodes.join(', ') || 'no findings'}`);
  };

  // A day after A was built, a refresh that found nothing new still counts as recent.
  await refreshed('fixture-a', NOW - HOUR_MS);
  bytes['baseline, A and P'] = await size();
  await step('no-change refresh', NOW, [], { slot: 'none', completionSeconds: 3600, buildSeconds: 25 * 3600, coverageLagDays: 2 });
  await step('26 h since it finished', NOW - HOUR_MS + MAX_COMPLETION_AGE_MS, [], { completionSeconds: 26 * 3600 });
  await step('1 ms later', NOW - HOUR_MS + MAX_COMPLETION_AGE_MS + 1, ['refresh-overdue']);

  const reserved = await w.reserve('publish', expected.b.ref);
  await stamp(NOW);
  await step('B reserved, 15 min', NOW + HANDOFF_BUDGET_MS, [], { slot: 'reserved', pendingSeconds: 900 });
  await step('1 ms later', NOW + HANDOFF_BUDGET_MS + 1, ['handoff-overdue']);

  // The existing builder, with the size taken inside its transaction once the candidate is staged.
  await writeFixtureFiles(w.dataDir, 'b');
  const build = fixtureBuild(w.dataDir, 'b', reserved);
  await buildRelease({ ...build, onBeforeCommit: async (conn) => {
    await build.onBeforeCommit!(conn);
    bytes['B staged, before commit'] = await getDatabaseSizeBytes(conn);
    expect(decideCapacity(bytes['B staged, before commit'], EVIDENCE)).toMatchObject({ code: null, allowed: true });
  } });
  await refreshed('fixture-b', NOW);
  await stamp(NOW);
  bytes['B pending, A, P and B'] = await size();
  await step('B committed, 5 min', NOW + CONFIRM_BUDGET_MS, [], { slot: 'committed', pendingSeconds: 300 });
  await step('1 ms later', NOW + CONFIRM_BUDGET_MS + 1, ['confirmation-overdue']);
  await step('a day later, still pending', NOW + 24 * HOUR_MS, ['confirmation-overdue'], { slot: 'committed' });
  expect([await w.pending(), await w.guests()]).toMatchObject([{ state: 'committed', sequence: 1 }, ['fixture-a', 'fixture-p', 0]]);

  await confirmPublication(w.target, w.writer, reserved);
  bytes['B confirmed'] = await size();
  await step('B confirmed', NOW, [], { slot: 'none', pendingSeconds: null, buildSeconds: 3600 });

  // P is in neither pair now. This is the check that cleanup has to make, in the transaction that deletes.
  const pruned = await w.db.withWriteTransaction(async (conn) => conn.query<{ release_id: string }>(
    'DELETE FROM activist_radar.releases WHERE release_id <> ALL ($1) RETURNING release_id', [await readProtectedReleaseIds(conn)]));
  expect(pruned).toEqual([{ release_id: 'fixture-p' }]);
  bytes['P deleted'] = await size();
  await w.db.withConnection((conn) => conn.exec('VACUUM'));
  bytes['P deleted, after VACUUM'] = await size();
  await step('P pruned', NOW, []);

  const rollback = await w.reserve('rollback', expected.a.ref);
  expect(await rollbackSnapshot({ dataDir: w.dataDir, expectedCurrent: 'fixture-b', targetReleaseId: 'fixture-a', reservation: rollback, verifyTarget: w.objects.verifyRelease }))
    .toMatchObject({ status: 'rolled_back' });
  await stamp(NOW + 1);
  // The last refresh still names B, which the rollback replaced a moment later.
  await step('rollback to A pending', NOW + CONFIRM_BUDGET_MS, ['refresh-displaced'], { slot: 'committed' });
  await confirmPublication(w.target, w.writer, rollback);
  await step('rollback confirmed', NOW + CONFIRM_BUDGET_MS, ['refresh-displaced'], { slot: 'none' });
  // One that did not finish before the rollback has no such excuse.
  await refreshed('fixture-b', NOW + 1);
  await step('refresh names B afterwards', NOW + CONFIRM_BUDGET_MS, ['refresh-divergence']);
  await refreshed('fixture-a', NOW + 1);
  await step('no-change refresh of A', NOW + CONFIRM_BUDGET_MS, []);
  const beforeDenial = await size();
  await withdrawRelease(w.target, w.writer, 'fixture-b', 'Withdrawn');
  bytes['B withdrawn'] = await size();
  await step('B withdrawn', NOW + CONFIRM_BUDGET_MS, []);
  await annotate(`SIMULATED clock\n${steps.join('\n')}`);

  expect(bytes['B confirmed']! - bytes['B pending, A, P and B']!).toBeLessThan(EVIDENCE.confirmationBytes!);
  expect(bytes['B withdrawn']! - beforeDenial).toBeLessThan(EVIDENCE.denialBytes!);

  // Reads per run and time per run. Memory is the process high-water mark since it started, so it includes everything above.
  const statements: string[] = [];
  const counted: DatabaseHandle = { ...w.db, withReadTransaction: (run) => w.db.withReadTransaction((conn) => run({
    ...conn, query: (sql, params) => { statements.push(sql); return conn.query(sql, params); },
  } satisfies SqlExecutor)) };
  const measure = async (label: string) => {
    const RUNS = 51;
    const times: number[] = [];
    const peak = process.resourceUsage().maxRSS;
    for (let run = 0; run < RUNS; run++) {
      const started = performance.now();
      expect((await read({ now: new Date(NOW + CONFIRM_BUDGET_MS) }, counted)).status).toBe('healthy');
      times.push(performance.now() - started);
    }
    const peakAfter = process.resourceUsage().maxRSS;
    times.sort((a, b) => a - b);
    return `  ${label.padEnd(30)} p50 ${times[(RUNS - 1) / 2]!.toFixed(1)} ms, p95 ${times[Math.ceil(RUNS * 0.95) - 1]!.toFixed(1)} ms, ${statements.splice(0).length / RUNS} queries `
      + `| whole test process peaked at ${(peakAfter / 1024).toFixed(0)} MiB, ${((peakAfter - peak) / 1024).toFixed(1)} of it during these ${RUNS} runs`;
  };
  const timings = [await measure('2 publications')];
  const MORE = 364;
  const beforeHistory = await size();
  await addSyntheticHistory(MORE);
  await w.query('SELECT activist_radar.assert_pending_consistent()');
  timings.push(await measure(`${2 + MORE} publications, SYNTHETIC`));
  bytes[`${MORE} more, SYNTHETIC`] = await size();
  await annotate(`MEASURED on this machine, embedded database\n${Object.entries(bytes).map(([name, value]) =>
    `  ${name.padEnd(30)} ${value} bytes (${(value / MIB).toFixed(2)} MiB)`).join('\n')}\n`
    + `  control records per publication ${Math.round((bytes[`${MORE} more, SYNTHETIC`]! - beforeHistory) / MORE)} bytes\n${timings.join('\n')}`);
}, WORLD_TIMEOUT_MS);

/** Diagnoses the database with `sql` applied, in a transaction that is always rolled back. Triggers and foreign keys are off. */
async function withFault(sql: string, changes: Partial<RecoveryHealthOptions> = {}): Promise<RecoveryHealth> {
  const undo = new Error('undo');
  let found: RecoveryHealth;
  await expect(w.db.withWriteTransaction(async (conn) => {
    await conn.exec(`SET LOCAL session_replication_role = replica; ${sql}`);
    found = await read(changes, { ...w.db, withReadTransaction: (run) => run(conn) });
    throw undo;
  })).rejects.toBe(undo);
  return found!;
}

const set = (table: string, change: string) => `UPDATE activist_radar.${table} SET ${change};`;
/** An approval covers the rows too, so a changed row counts as damage unless it is approved as it is now. */
const APPROVE_ROWS = set('release_allows', 'rows_sha256 = activist_radar.release_rows_sha256(release_id)');
/** Changes every checkpoint, and approves the result, in the baseline marker too. */
const checkpoint = (key: string, value: string) =>
  `${set('release_checkpoints', `checkpoint_json = jsonb_set(checkpoint_json, '{${key}}', '${value}')`)}
   UPDATE activist_radar.release_allows a SET checkpoint_sha256 = activist_radar.release_ref(a.release_id) ->> 'checkpointSha256';
   ${APPROVE_ROWS}
   ${set('publication_markers', `marker_text = activist_radar.canonical_json(marker_text::JSONB || jsonb_build_object('baseline', jsonb_build_object(
     'current', activist_radar.release_ref('fixture-a'), 'previous', activist_radar.release_ref('fixture-p')))) WHERE kind = 'baseline'`)}
   ${set('publication_markers', "marker_sha256 = activist_radar.sha256_text(marker_text) WHERE kind = 'baseline'")}`;

it('names every fault, and passes nothing that it cannot read', async () => {
  w = await createWorld();
  expect(await codes()).toEqual(['baseline-missing', 'refresh-missing']);
  await w.admit();
  await refreshed('fixture-a', NOW - HOUR_MS);
  expect(await codes()).toEqual([]);

  const status = (change: string) => set('refresh_status', change);
  const poison = (skipped: string) => `INSERT INTO activist_radar.refresh_poison_filings VALUES ('x', 'form4', 3, 'private', '', '', ${skipped});`;
  for (const [sql, ...expectedCodes] of [
    [set('publication_control', "frozen_reason = 'private'"), 'publication-frozen'],
    [set('publication_control', 'restore_id = NULL'), 'restore-gate-closed'],
    [set('publication_control', `restore_id = '${'2'.repeat(32)}'`), 'restore-id-mismatch'],
    ["INSERT INTO activist_radar.release_denials VALUES ('fixture-a', 1, 'private', 'x', 9);", 'reads-closed'],
    ["DELETE FROM activist_radar.release_allows WHERE release_id = 'fixture-a';", 'reads-closed'],
    ["UPDATE activist_radar.releases SET manifest_json = jsonb_set(manifest_json, '{schemaVersion}', '\"x\"') WHERE release_id = 'fixture-p';", 'release-damaged'],
    ['DELETE FROM activist_radar.served_pointer;', 'pointer-missing'],
    ['DELETE FROM activist_radar.publication_control;', 'control-missing'],
    ['DROP TABLE activist_radar.refresh_status CASCADE;', 'evidence-unreadable'],
    // Unexplained changes of either pointer, and of the ledger.
    [set('committed_pointer', "current_release_id = 'fixture-p', previous_release_id = NULL"), 'pointer-divergence', 'refresh-divergence', 'coverage-behind'],
    [set('publication_control', 'sequence_floor = 1'), 'ledger-divergence'],
    [set('served_pointer', 'sequence = 1'), 'reads-closed', 'ledger-divergence'],
    [set('publication_control', `sequence_floor = ${SEQUENCE_ALERT - 1}`), 'ledger-divergence'],
    [set('publication_control', `sequence_floor = ${SEQUENCE_ALERT}`), 'ledger-divergence', 'sequence-near-limit'],
    [set('publication_control', 'sequence_floor = 2147483647'), 'ledger-divergence', 'sequence-exhausted'],
    ['DELETE FROM activist_radar.refresh_status;', 'refresh-missing'],
    [status("status = 'failed', stage = '13f', error = 'private'"), 'refresh-failed'],
    [status("stage = '13f'"), 'refresh-invalid'],
    [status("status = 'skipped'"), 'refresh-invalid'],
    [status("release_id = 'fixture-p'"), 'refresh-divergence'],
    [status("completed_at = 'yesterday'"), 'refresh-clock-invalid'],
    [status(`completed_at = '${iso(NOW + 1)}'`), 'refresh-clock-future'],
    [status(`warnings_json = '["private", "private"]'`), 'refresh-warnings'],
    [set('releases', `built_at = '${iso(NOW + 1)}'`), 'release-damaged', 'build-clock-future'],
    [set('releases', `built_at = '${iso(NOW + 1)}'`) + APPROVE_ROWS, 'build-clock-future'],
    [set('releases', "built_at = ''") + APPROVE_ROWS, 'build-clock-invalid'],
    [checkpoint('throughDate', '"2026-12-20"')],
    [checkpoint('throughDate', '"2026-12-19"'), 'coverage-behind'],
    [checkpoint('throughDate', '"2026-12-23"'), 'coverage-clock-future'],
    [checkpoint('throughDate', '"soon"'), 'coverage-clock-invalid'],
    ['DELETE FROM activist_radar.release_checkpoints;', 'release-damaged', 'coverage-missing'],
    [checkpoint('pendingArchiveRetries', '["2026-Q3"]'), 'archives-deferred'],
    [checkpoint('pendingArchiveRetries', '7'), 'evidence-unreadable'],
    [poison("'x'"), 'poison-skipped'],
    [poison('NULL')],
  ] as Array<[string, ...string[]]>) expect(codesOf(await withFault(sql)), sql).toEqual(expectedCodes);

  expect(await codes({ now: new Date(NaN) })).toEqual(['refresh-clock-invalid', 'build-clock-invalid', 'coverage-clock-invalid']);
  expect(await codes({ notices: true })).toEqual(['notices-missing']);
  expect(await codes({ plan: 'refused' })).toEqual(['capacity-plan-unverified']);
  expect(await codes({ projectedPeakBytes: CAPACITY_LIMIT_BYTES })).toEqual(['capacity-refused']);
  expect(await codes({ projectedPeakBytes: CAPACITY_WARNING_BYTES })).toEqual(['capacity-warning']);

  // A proposal has no sequence yet, but it already froze both pairs.
  const { intentSha256 } = await proposePublication(w.target, await w.intent('publish', expected.b.ref));
  await stamp(NOW);
  expect(codesOf(await read())).toEqual([]);
  expect((await read()).counts).toMatchObject({ slot: 'proposed', pendingSeconds: 0 });
  const toP = "current_release_id = 'fixture-p', previous_release_id = NULL";
  const moveBoth = set('committed_pointer', toP) + set('served_pointer', toP);
  for (const [sql, ...failures] of [
    [moveBoth, 'reads-closed', 'pointer-divergence', 'refresh-divergence'],
    // The same, with an intent rewritten to match only the committed pair.
    [`${set('committed_pointer', toP)} UPDATE activist_radar.publication_slot SET intent_text = activist_radar.canonical_json(
        jsonb_set(intent_text::JSONB, '{base,committed}', activist_radar.committed_pair()));
      ${set('publication_slot', 'intent_sha256 = activist_radar.sha256_text(intent_text)')}`, 'pointer-divergence', 'refresh-divergence'],
    [set('publication_slot', `proposed_at = '${iso(NOW - HANDOFF_BUDGET_MS)}'`)],
    [set('publication_slot', `proposed_at = '${iso(NOW - HANDOFF_BUDGET_MS - 1)}'`), 'handoff-overdue'],
  ] as Array<[string, ...string[]]>) expect((await withFault(sql)).failures, sql).toEqual(failures);
  await abandonPublication(w.target, w.writer, { intentSha256, requestedBy: 'fixture', reason: 'Drill' });

  // The marker that reserved the sequence, before the commit and after it.
  const zeros = '0'.repeat(64);
  const reserveMarker = async (...missing: string[]) => {
    for (const [sql, ...failures] of [
      [''],
      ["DELETE FROM activist_radar.publication_markers WHERE kind = 'reserve';", 'ledger-divergence', ...missing],
      [set('publication_markers', "superseded = TRUE WHERE kind = 'reserve'"), 'ledger-divergence'],
      [set('publication_markers', `marker_text = replace(marker_text, '${reserved.intentSha256}', '${zeros}') WHERE kind = 'reserve'`), 'ledger-divergence'],
      // The expected intent, under a digest that its text does not have.
      [set('publication_markers', `marker_sha256 = '${zeros}' WHERE kind = 'reserve'`), 'ledger-divergence'],
    ] as Array<[string, ...string[]]>) expect((await withFault(sql)).failures, sql).toEqual(failures);
  };
  const reserved = await w.reserve('publish', expected.b.ref);
  await stamp(NOW);
  await reserveMarker('pending-clock-invalid');
  expect((await withFault(set('publication_slot', 'abandoning = TRUE'))).failures).toEqual(['pending-refused']);

  await commitFixture(w.dataDir, 'b', reserved);
  await stamp(NOW);
  await reserveMarker();
  // Damage to B alone, while guests still read A.
  for (const sql of [
    "UPDATE activist_radar.releases SET manifest_json = jsonb_set(manifest_json, '{schemaVersion}', '\"x\"') WHERE release_id = 'fixture-b';",
    "UPDATE activist_radar.release_checkpoints SET checkpoint_json = jsonb_set(checkpoint_json, '{drill}', '1') WHERE release_id = 'fixture-b';",
    "DELETE FROM activist_radar.releases WHERE release_id = 'fixture-b';",
  ]) expect((await withFault(sql)).failures, sql).toEqual(['release-damaged']);
  // Nothing has recorded a refresh for B yet.
  expect(await codes()).toEqual(['refresh-displaced']);
  for (const [sql, code] of [
    [set('publication_slot', 'committed_at = NULL'), 'pending-clock-invalid'],
    [set('publication_slot', "committed_at = 'infinity'"), 'pending-clock-invalid'],
    [set('publication_slot', `committed_at = '${iso(NOW + 1)}'`), 'pending-clock-future'],
    [set('committed_pointer', "current_release_id = 'fixture-a', previous_release_id = 'fixture-p'"), 'pointer-divergence'],
    [set('publication_slot', "intent_text = intent_text || ' '"), 'ledger-divergence'],
    ['DELETE FROM activist_radar.publication_slot;', 'pointer-divergence'],
  ] as const) expect((await withFault(sql)).failures, sql).toContain(code);
  // A replacement that its own intent contradicts does not excuse the refresh either.
  expect(codesOf(await withFault(set('publication_outbox', "operation = 'rollback'")))).toEqual(['ledger-divergence', 'refresh-divergence']);
  // An emergency denial takes effect before it is durable.
  await denyRelease(w.target, 'fixture-b', 'private');
  expect(await codes()).toEqual(['denial-unjournaled', 'pending-refused', 'refresh-displaced']);
  // Once it is durable, B is still within its five minutes, but it can never be confirmed.
  await withdrawRelease(w.target, w.writer, 'fixture-b', 'private');
  expect(await codes()).toEqual(['pending-refused', 'refresh-displaced']);

  // Nothing private leaves the database: only codes and numbers.
  const report = JSON.stringify(await withFault(set('publication_control', "frozen_reason = 'private'") + poison("'x'")));
  expect(report).toContain('publication-frozen');
  expect(report).not.toMatch(/private|fixture-|[0-9a-f]{32}/);
}, WORLD_TIMEOUT_MS);

it('checks the served release against the publication that confirmed it', async () => {
  w = await createWorld();
  await w.admit();
  await confirmPublication(w.target, w.writer, await w.commitB());
  await refreshed('fixture-b', NOW);
  expect(await codes()).toEqual([]);
  const zeros = `'${'0'.repeat(64)}'`;
  for (const sql of [
    set('publication_outbox', "operation = 'rollback'"),
    set('publication_outbox', "prior_release_id = 'fixture-p'"),
    set('publication_outbox', "new_release_id = 'fixture-a'"),
    set('publication_reservations', `intent_sha256 = ${zeros}`),
    set('publication_reservations', "intent_text = intent_text || ' '"),
    set('publication_reservations', "state = 'rejected'"),
    // Another intent, with the digest that goes with it. Only the journal marker still names the real one.
    `${set('publication_reservations', "intent_text = replace(intent_text, 'fixture-run', 'another-run')")}
     ${set('publication_reservations', 'intent_sha256 = activist_radar.sha256_text(intent_text)')}`,
    "DELETE FROM activist_radar.publication_markers WHERE kind = 'confirm';",
    set('publication_markers', "superseded = TRUE WHERE kind = 'confirm'"),
    // The expected intent, under a digest that its text does not have.
    set('publication_markers', `marker_sha256 = ${zeros} WHERE kind = 'confirm'`),
    set('publication_markers', `marker_sha256 = ${zeros} WHERE kind = 'reserve'`),
    // Both pointers lose P together, and an approval moves to content that was never reserved.
    set('committed_pointer', 'previous_release_id = NULL') + set('served_pointer', 'previous_release_id = NULL'),
    checkpoint('drill', '1'),
    // Guests stop reading too, unless only the marker of the reservation is damaged.
  ]) expect(codesOf(await withFault(sql)), sql).toEqual(sql.includes("kind = 'reserve'") ? ['ledger-divergence'] : ['reads-closed', 'ledger-divergence']);
}, WORLD_TIMEOUT_MS);

it('finds tables that a partial restore left at different moments', async () => {
  w = await createWorld();
  await w.admit();
  const reserved = await w.commitB();
  await stamp(NOW);
  await refreshed('fixture-b', NOW);
  const back = async (table: string) => {
    const [{ row }] = await w.query<{ row: string }>(`SELECT to_jsonb(t)::TEXT AS row FROM activist_radar.${table} t`) as [{ row: string }];
    return `DELETE FROM activist_radar.${table}; INSERT INTO activist_radar.${table} SELECT * FROM jsonb_populate_record(NULL::activist_radar.${table}, '${row}');`;
  };
  const slotAndServed = await back('publication_slot') + await back('served_pointer');
  await confirmPublication(w.target, w.writer, reserved);

  // Everything back to where B waited for its confirmation, or for its commit, except the marker that settled it.
  const committed = `${slotAndServed} DELETE FROM activist_radar.release_allows WHERE release_id = 'fixture-b';
    ${set('publication_reservations', "state = 'reserved'")} ${set('publication_outbox', "state = 'ineligible', ready_at = NULL")}`;
  const uncommitted = `${committed} DELETE FROM activist_radar.publication_outbox; ${set('publication_slot', "state = 'reserved', committed_at = NULL")}
    ${set('committed_pointer', "current_release_id = 'fixture-a', previous_release_id = 'fixture-p'")} ${set('refresh_status', "release_id = 'fixture-a'")}`;
  for (const [name, state] of Object.entries({ committed, uncommitted })) {
    expect(codesOf(await withFault(`${state} DELETE FROM activist_radar.publication_markers WHERE kind = 'confirm';`)), name).toEqual([]);
    for (const kind of ['confirm', 'reject', 'abandon']) {
      expect(codesOf(await withFault(state + set('publication_markers', `kind = '${kind}' WHERE kind = 'confirm'`))), `${name}, ${kind}`).toEqual(['ledger-divergence']);
    }
  }
  // A confirmation that a denial overtook belongs there. It settled nothing.
  expect(codesOf(await withFault(`${committed} ${set('publication_markers', "superseded = TRUE WHERE kind = 'confirm'")}
    INSERT INTO activist_radar.release_denials VALUES ('fixture-b', 1, 'private', 'x', 9);`))).toEqual(['pending-refused']);

  const [{ generation }] = await w.query<{ generation: number }>('SELECT generation FROM activist_radar.served_pointer') as [{ generation: number }];
  const rollback = await w.reserve('rollback', expected.a.ref);
  await rollbackSnapshot({ dataDir: w.dataDir, expectedCurrent: 'fixture-b', targetReleaseId: 'fixture-a', reservation: rollback, verifyTarget: w.objects.verifyRelease });
  await confirmPublication(w.target, w.writer, rollback);
  await refreshed('fixture-b', NOW);

  // Each step takes one more table back to the moment before the rollback.
  const pair = "current_release_id = 'fixture-b', previous_release_id = 'fixture-a'";
  const pointersAndOutbox = `${set('committed_pointer', pair)} ${set('served_pointer', `${pair}, sequence = 1, generation = ${generation}`)}
    DELETE FROM activist_radar.publication_outbox WHERE sequence = 2;`;
  const reservations = `DELETE FROM activist_radar.publication_reservations WHERE sequence = 2; ${set('publication_control', 'sequence_floor = 1')}`;
  const markers = 'DELETE FROM activist_radar.publication_markers WHERE sequence = 2;';
  expect(codesOf(await withFault(pointersAndOutbox))).toEqual(['reads-closed', 'ledger-divergence']);
  expect(codesOf(await withFault(pointersAndOutbox + reservations))).toEqual(['ledger-divergence']);
  // An old but complete copy agrees with itself. Only the journal can tell.
  expect(codesOf(await withFault(pointersAndOutbox + reservations + markers))).toEqual([]);
}, WORLD_TIMEOUT_MS);

it('finds an outbox row that its reservation does not explain', async () => {
  w = await createWorld();
  await w.admit();
  const { intentSha256, sequence } = await w.commitB();
  await rejectPublication(w.target, w.writer, { intentSha256, sequence, requestedBy: 'fixture', reason: 'Drill' });
  await stamp(NOW);
  // The refresh names A, which is committed again, so only the ledger can tell.
  await refreshed('fixture-a', NOW);
  expect(await codes()).toEqual([]);

  // Back to where B waited for its commit, except the outbox row of its rejection.
  const reserved = `${set('publication_reservations', "state = 'reserved'")} DELETE FROM activist_radar.publication_markers WHERE kind = 'reject';
    INSERT INTO activist_radar.publication_slot (intent_text, intent_sha256, state, sequence, proposed_at)
      SELECT intent_text, intent_sha256, 'reserved', sequence, '${iso(NOW)}' FROM activist_radar.publication_reservations;`;
  expect(codesOf(await withFault(`${reserved} DELETE FROM activist_radar.publication_outbox;`))).toEqual([]);
  expect.soft(codesOf(await withFault(reserved)), 'pending again').toEqual(['ledger-divergence']);
  // A row above every reservation, from a publication that the other tables have lost.
  expect.soft(codesOf(await withFault(`INSERT INTO activist_radar.publication_outbox (sequence, operation, prior_release_id, new_release_id, state)
    VALUES (2, 'publish', 'fixture-a', 'fixture-b', 'rejected');`)), 'above the floor').toEqual(['ledger-divergence']);
}, WORLD_TIMEOUT_MS);

it('excuses a refresh of a rejected release only when it finished before the rejection', async () => {
  w = await createWorld();
  await w.admit();
  const { intentSha256, sequence } = await w.commitB();
  const { at } = await rejectPublication(w.target, w.writer, { intentSha256, sequence, requestedBy: 'fixture', reason: 'Drill' });
  const rejectedAt = Date.parse(at);
  const finished = async (offset: number, sql = '') => {
    await refreshed('fixture-b', rejectedAt + offset);
    return codesOf(await withFault(sql, { now: new Date(rejectedAt + 1000) })).filter((code) => code.startsWith('refresh-'));
  };
  expect(await finished(-1)).toEqual(['refresh-displaced']);
  expect(await finished(0)).toEqual(['refresh-divergence']);
  expect(await finished(1)).toEqual(['refresh-divergence']);
  // A replay stamps `applied_at` again. The journaled time still counts.
  expect(await finished(1, set('publication_markers', `applied_at = '${iso(rejectedAt + 500)}'`))).toEqual(['refresh-divergence']);
  // No proof of when it was rejected, or a time that has not come yet.
  expect(await finished(-1, "DELETE FROM activist_radar.publication_markers WHERE kind = 'reject';")).toEqual(['refresh-divergence']);
  const sign = set('publication_markers', "marker_sha256 = activist_radar.sha256_text(marker_text) WHERE kind = 'reject'");
  const rejection = (from: string, to: string) => set('publication_markers', `marker_text = replace(marker_text, '${from}', '${to}') WHERE kind = 'reject'`);
  expect(await finished(-1, rejection(at, iso(rejectedAt + 1001)) + sign)).toEqual(['refresh-divergence']);

  // Evidence that contradicts itself. In the first two nothing says that P was rejected.
  const toP = set('publication_outbox', "new_release_id = 'fixture-p'") + set('refresh_status', "release_id = 'fixture-p'");
  const intentToP = `${set('publication_reservations', "intent_text = replace(intent_text, '\"fixture-b\"', '\"fixture-p\"')")}
    ${set('publication_reservations', 'intent_sha256 = activist_radar.sha256_text(intent_text)')}`;
  for (const sql of [
    toP,
    toP + intentToP,
    set('publication_outbox', "operation = 'rollback'"),
    set('publication_outbox', "prior_release_id = 'fixture-p'"),
    set('publication_reservations', `intent_sha256 = '${'0'.repeat(64)}'`),
    set('publication_reservations', "state = 'abandoned'"),
    set('publication_markers', "superseded = TRUE WHERE kind = 'reject'"),
    rejection(intentSha256, '0'.repeat(64)) + sign,
    rejection(at, iso(rejectedAt + 1)),
  ]) expect(await finished(-1, sql), sql).toEqual(['refresh-divergence']);
}, WORLD_TIMEOUT_MS);

it('counts notices that wait, and warns once one has waited five minutes', async () => {
  w = await createWorld();
  await w.admit();
  await cutOver(w.db, { restoreId: RESTORE_ID, watermark: 0 });
  await confirmPublication(w.target, w.writer, await w.commitB());
  const [{ ready }] = await w.query<{ ready: string }>('SELECT ready_at AS ready FROM activist_radar.publication_outbox') as [{ ready: string }];
  const backlog = async (after: number) => {
    const { counts, warnings } = await read({ notices: true, now: new Date(Date.parse(ready) + after) });
    return [counts!.noticeBacklog, warnings.includes('notice-backlog')];
  };
  expect(await backlog(5 * 60_000)).toEqual([1, false]);
  expect(await backlog(5 * 60_000 + 1)).toEqual([1, true]);
  expect((await read({ now: new Date(Date.parse(ready) - 1) })).failures).toContain('notice-clock-future');
  // Without a clock from the caller it uses the database's, which stamped the commit moments ago.
  expect((await read({ notices: true, now: undefined })).failures).toEqual(['refresh-missing']);

  // A second notice cannot hide behind the first, which is valid and waits longer.
  const rollback = await w.reserve('rollback', expected.a.ref);
  await rollbackSnapshot({ dataDir: w.dataDir, expectedCurrent: 'fixture-b', targetReleaseId: 'fixture-a', reservation: rollback, verifyTarget: w.objects.verifyRelease });
  await confirmPublication(w.target, w.writer, rollback);
  const now = new Date(Date.parse(ready) + HOUR_MS);
  const notice = async (sql: string) => codesOf(await withFault(sql, { notices: true, now })).filter((code) => code.startsWith('notice-'));
  const second = (value: string) => `ALTER TABLE activist_radar.publication_outbox DROP CONSTRAINT publication_outbox_check;
    ${set('publication_outbox', `ready_at = ${value} WHERE sequence = 2`)}`;
  expect(await notice('')).toEqual(['notice-backlog']);
  expect(await notice(second(`'${iso(now.getTime() + 1)}'`))).toEqual(['notice-clock-future']);
  for (const value of ['NULL', "'soon'", "'infinity'", "'2026-02-31T00:00:00.000Z'"]) expect(await notice(second(value)), value).toEqual(['notice-clock-invalid']);

  expect(await drainNotices(w.db, createSide(w.dataDir).options)).toMatchObject({ status: 'idle' });
  expect(await backlog(HOUR_MS)).toEqual([0, false]);
}, WORLD_TIMEOUT_MS);

it('reads any PostgreSQL, in one read-only transaction', async () => {
  const withReadTransaction = vi.fn(w.db.withReadTransaction);
  expect(await read({}, { kind: 'pg', withReadTransaction } as unknown as DatabaseHandle)).toEqual(await read({}));
  expect(withReadTransaction).toHaveBeenCalledOnce();
});

it('returns a fixed code for a malformed restore ID, before it queries', async () => {
  const withReadTransaction = vi.fn();
  for (const restoreId of ['', 'private', `${RESTORE_ID}\n`, undefined, null] as string[]) {
    expect(await read({ restoreId }, { kind: 'pglite', withReadTransaction } as unknown as DatabaseHandle))
      .toEqual({ status: 'failed', failures: ['restore-id-invalid'], warnings: [], counts: null });
  }
  expect(withReadTransaction).not.toHaveBeenCalled();
});
