/** Test-only stand-ins around the real dispatcher: throwaway keys, a receiver whose state is one file, and a virtual clock. */
import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { LOCAL_FIXTURE_ENVIRONMENT } from '../../src/db/publication.ts';
import { EMPTY_RECEIVER, receiveNotice, signNotice, type NoticeBinding, type NoticeRequest, type ReceiverState } from '../../src/notices/auth.ts';
import type { DrainOptions, TransitionPage } from '../../src/notices/dispatcher.ts';
import { applyServed, type Notice, type NoticeReceipt, type ReaderState } from '../../src/notices/notice.ts';
import { canonicalJson, sha256String } from '../../src/shared/hash.ts';
import { expected, RESTORE_ID, type World } from '../restore/world.ts';

export const BINDING: NoticeBinding = {
  issuer: 'fixture-issuer', audience: 'fixture-audience', subject: 'fixture-dispatcher', environment: LOCAL_FIXTURE_ENVIRONMENT,
};

/** A new key pair on every call, so nothing here can protect or open anything real. */
export function createKey(kid: string) {
  return { kid, ...generateKeyPairSync('ed25519') };
}

/** Stands in for the public service. Its state outlives any one process, and is on disk before an answer leaves. */
export function createReceiver(directory: string, keys: ReadonlyMap<string, KeyObject>, now: () => number) {
  const file = join(directory, 'receiver.json');
  let queue: Promise<unknown> = Promise.resolve();
  const state = async (): Promise<ReceiverState> =>
    readFile(file, 'utf8').then((text) => JSON.parse(text) as ReceiverState, (error: NodeJS.ErrnoException) => {
      // Only a receiver that never stored anything starts empty. Any other failure must not forget what it knew.
      if (error.code === 'ENOENT') return EMPTY_RECEIVER;
      throw error;
    });
  return {
    state,
    /** One request at a time, like a transaction. */
    receive(request: NoticeRequest): Promise<NoticeReceipt> {
      const answer = queue.then(async () => {
        const next = receiveNotice(await state(), request, { keys, binding: BINDING, now: now() });
        await writeFile(`${file}.tmp`, JSON.stringify(next.state));
        await rename(`${file}.tmp`, file);
        return next.receipt;
      });
      queue = answer.catch(() => undefined);
      return answer;
    },
  };
}

/**
 * A tab's check, one page at a time. The tab moves only once `apply` has finished with a page. If a read or `apply` fails, the
 * next check starts again at that page, so `apply` can see a page twice but never skips one.
 */
export async function catchUp(
  tab: { state: ReaderState },
  read: (after: number) => Promise<TransitionPage | null>,
  apply: (page: TransitionPage, next: ReaderState) => void | Promise<void>,
) {
  for (;;) {
    const page = await read(tab.state.processed);
    if (!page) return;
    const next = applyServed(tab.state, page.served, page.through);
    if (next === tab.state) return;
    await apply(page, next);
    tab.state = next;
    if (page.through === page.served.sequence) return;
  }
}

/** Drain options with one valid key, a receiver in the world's temp directory, and waits that only move the clock. */
export function createSide(directory: string) {
  const key = createKey('fixture-1');
  const clock = { now: Date.parse('2026-12-28T12:00:00.000Z') };
  const receiver = createReceiver(directory, new Map([[key.kid, key.publicKey]]), () => clock.now);
  const waits: number[] = [];
  const options: DrainOptions = {
    restoreId: RESTORE_ID,
    now: () => clock.now,
    sign: (notice, now) => signNotice(notice, key, BINDING, now),
    transport: receiver.receive,
    sleep: async (ms) => { waits.push(ms); clock.now += ms; },
  };
  return { clock, receiver, waits, options };
}

/**
 * Writes what a confirmation leaves behind, without building a release: its marker, a confirmed reservation, the eligible
 * outbox row, the approval and the served pair. Only the journal does not have it. It stands in for many or extreme
 * sequences. The A -> B -> A test uses the real protocol.
 */
export async function confirmSynthetic(
  w: World, sequence: number, releaseId: 'fixture-a' | 'fixture-p', operation: 'publish' | 'rollback' = 'publish',
): Promise<Notice> {
  const [target, base] = releaseId === 'fixture-a' ? [expected.a.ref, expected.p.ref] : [expected.p.ref, expected.a.ref];
  const environment = LOCAL_FIXTURE_ENVIRONMENT;
  const intent = canonicalJson({ environment, nonce: sequence, operation, target, base: { committed: { currentReleaseId: base.releaseId }, current: base } });
  const intentSha256 = sha256String(intent);
  await w.db.withWriteTransaction(async (conn) => {
    const [{ generation }] = await conn.query('SELECT max(generation) + 1 AS generation FROM activist_radar.publication_markers') as [{ generation: number }];
    const marker = canonicalJson({ environment, generation, kind: 'confirm', sequence, intentSha256 });
    await conn.query(`INSERT INTO activist_radar.publication_markers (generation, kind, sequence, marker_text, marker_sha256, receipt_text)
      VALUES ($1, 'confirm', $2, $3, $4, '{}')`, [generation, sequence, marker, sha256String(marker)]);
    await conn.query(`INSERT INTO activist_radar.publication_reservations (sequence, intent_text, intent_sha256, state)
      VALUES ($1, $2, $3, 'confirmed')`, [sequence, intent, intentSha256]);
    await conn.query(`INSERT INTO activist_radar.publication_outbox (sequence, operation, prior_release_id, new_release_id, state, ready_at)
      VALUES ($1, $2, $3, $4, 'eligible', 'synthetic')`, [sequence, operation, base.releaseId, releaseId]);
    await conn.query('UPDATE activist_radar.release_allows SET generation = $1 WHERE release_id = $2', [generation, releaseId]);
    await conn.query('UPDATE activist_radar.served_pointer SET current_release_id = $1, previous_release_id = $2, sequence = $3, generation = $4',
      [releaseId, operation === 'publish' ? base.releaseId : null, sequence, generation]);
    await conn.query('UPDATE activist_radar.publication_control SET sequence_floor = $1', [sequence]);
  });
  return { sequence, releaseId };
}

/**
 * Virtual time for concurrent tasks that also do real work, which takes no virtual time. Time moves only when every task is
 * finished or asleep, so the order of events never depends on the machine.
 */
export function createSimulation() {
  let now = 0;
  let active = 0;
  let quiet: (() => void) | undefined;
  let failure: unknown;
  const events: Array<{ at: number; run: () => void }> = [];
  const settle = () => { if (--active === 0) quiet?.(); };
  const schedule = (at: number, run: () => void) => {
    const index = events.findIndex((event) => event.at > at);
    events.splice(index === -1 ? events.length : index, 0, { at, run });
  };
  const simulation = {
    now: () => now,
    /** Only for a task started with `at`. */
    sleep: (ms: number) => new Promise<void>((resolve) => {
      schedule(now + ms, () => { active++; resolve(); });
      settle();
    }),
    at(time: number, task: () => Promise<void> | void) {
      schedule(time, () => {
        active++;
        void (async () => { await task(); })().catch((error: unknown) => { failure ??= error; }).finally(settle);
      });
    },
    async run(until: number) {
      while (events[0] && events[0].at <= until) {
        const { at, run } = events.shift()!;
        now = at;
        const idle = new Promise<void>((resolve) => { quiet = resolve; });
        run();
        await idle;
        if (failure) throw failure;
      }
    },
  };
  return simulation;
}
