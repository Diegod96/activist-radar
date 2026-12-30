/**
 * Notices against 30-second polling: two tabs, one simulated clock, the same confirmations. The dispatcher, signatures, receiver
 * and database are real; the confirmations are synthetic, and every delay is an assumption in `DELAY`. So the results compare
 * the two schedules. They are not a measurement of a hosted service, and say nothing about commit -> ready.
 *
 * Prints every number, marked SIMULATED or MEASURED:
 *   node_modules/.bin/vitest run --maxWorkers=1 --reporter=verbose tests/notices/timing.test.ts
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cutOver, drainNotices, readTransitions } from '../../src/notices/dispatcher.ts';
import { CONNECTED_CHECK_MS, DISCONNECTED_POLL_MS, isNews, startReader, type Notice } from '../../src/notices/notice.ts';
import { createWorld, RESTORE_ID, WORLD_TIMEOUT_MS, type World } from '../restore/world.ts';
import { catchUp, confirmSynthetic, createSide, createSimulation } from './harness.ts';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
/** Assumed milliseconds, always the same. Both tabs pay the same `api` delay. */
const DELAY = {
  /** Ready -> the dispatcher runs. Zero, because no runner is modeled: any real queue adds to every notice. */
  dispatch: 0,
  /** Dispatcher -> receiver. */
  transport: 250,
  /** Receiver -> tab. */
  push: 250,
  /** Tab -> API and back. */
  api: 200,
};
const TRANSITIONS = 100;

let w: World;
const network = vi.fn<typeof fetch>();
beforeEach(async () => {
  network.mockReset().mockRejectedValue(new Error('No network in tests'));
  vi.stubGlobal('fetch', network);
  w = await createWorld();
  await w.admit();
  await cutOver(w.db, { restoreId: RESTORE_ID, watermark: 0 });
}, WORLD_TIMEOUT_MS);
afterEach(() => { expect(network).not.toHaveBeenCalled(); });

/** Mostly about a minute apart at uneven phases, with ten bursts of three within four seconds. Fixed by its seed. */
function confirmationTimes(): number[] {
  let seed = 20261228;
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  let time = 0;
  return Array.from({ length: TRANSITIONS }, (_, index) => {
    time += index % 10 > 7 ? 2 * SECOND : 30 * SECOND + random() * MINUTE;
    return Math.round(time);
  });
}

const percentile = (values: number[], p: number) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1]!;
const spread = (values: number[]) => ({ p50: percentile(values, 0.5) / SECOND, p95: percentile(values, 0.95) / SECOND, max: Math.max(...values) / SECOND });

type Span = [from: number, to: number];
interface Session {
  /** When each release is confirmed. */
  times: number[];
  end: number;
  /** This tab gets no pushes and knows it at once. The receiver works. */
  disconnect?: Span;
  /** The receiver is down, which also disconnects the tab. */
  outage?: Span;
  /** The receiver works, but its pushes silently reach nobody. */
  stall?: Span;
}
/** What made a tab ask the API: its own timer, a hint, or getting its connection back. */
type Trigger = 'routine' | 'hint' | 'reconnect';

/** Both tabs are already open and up to date at 0. The request that opened each one is not counted. */
async function runSession({ times, end, disconnect, outage, stall }: Session) {
  const sim = createSimulation();
  const { clock, receiver, options } = createSide(w.dataDir);
  const epoch = clock.now;
  const during = (span?: Span) => span !== undefined && sim.now() >= span[0] && sim.now() < span[1];
  const [{ base }] = await w.query<{ base: number }>('SELECT sequence AS base FROM activist_radar.served_pointer') as [{ base: number }];
  const ready = new Map<number, number>();
  const drainMs: number[] = [];
  const alerts: string[] = [];
  const delivery = { sends: 0, pushes: 0 };

  /** One tab. Checks never overlap, and a trigger during one leads to one more. Each page of history is a request. */
  function createTab() {
    let checking = false;
    let again: Trigger | null = null;
    const tab = {
      requests: { routine: 0, hint: 0, reconnect: 0 },
      prompts: [] as number[],
      caughtUp: new Map<number, number>(),
      state: startReader({ sequence: base, releaseId: 'on-screen' }, 'on-screen'),
      async check(trigger: Trigger) {
        if (checking) { again = trigger; return; }
        checking = true;
        for (let next: Trigger | null = trigger; next; next = again) {
          again = null;
          const kind = next;
          await catchUp(tab, async (after) => {
            tab.requests[kind]++;
            await sim.sleep(DELAY.api);
            return readTransitions(w.db, { restoreId: RESTORE_ID, after });
          }, ({ transitions }, { prompt }) => {
            for (const { sequence } of transitions) tab.caughtUp.set(sequence, sim.now() - ready.get(sequence)!);
            if (prompt && prompt.sequence !== tab.prompts.at(-1)) tab.prompts.push(prompt.sequence);
          });
        }
        checking = false;
      },
    };
    return tab;
  }

  const polling = createTab();
  const notified = createTab();
  const offline = () => during(disconnect) || during(outage);
  let checks = 0;
  /** Every check restarts the five minutes. */
  const restartTimer = () => {
    const latest = ++checks;
    const due = sim.now() + CONNECTED_CHECK_MS;
    if (due <= end) sim.at(due, async () => { if (latest === checks && !offline()) await check('routine'); });
  };
  const check = (trigger: Trigger) => { restartTimer(); return notified.check(trigger); };
  restartTimer();
  // Disconnected, it polls on the other tab's ticks, so neither gets a luckier phase.
  for (let time = DISCONNECTED_POLL_MS; time <= end; time += DISCONNECTED_POLL_MS) {
    sim.at(time, () => polling.check('routine'));
    sim.at(time, async () => { if (offline()) await check('routine'); });
  }
  for (const span of [disconnect, outage]) if (span) sim.at(span[1], () => check('reconnect'));

  let pushed: Notice | null = null;
  const drain = async () => {
    const started = performance.now();
    let waited = 0;
    const real = async <T>(work: Promise<T>) => { const from = performance.now(); try { return await work; } finally { waited += performance.now() - from; } };
    const result = await drainNotices(w.db, {
      ...options,
      now: () => epoch + sim.now(),
      sleep: (ms) => real(sim.sleep(ms)),
      async transport(request) {
        delivery.sends++;
        await real(sim.sleep(DELAY.transport));
        if (during(outage)) throw new Error('Receiver down');
        clock.now = epoch + sim.now(); // For the receiver.
        const receipt = await receiver.receive(request);
        const { latest } = await receiver.state();
        if (latest?.sequence !== pushed?.sequence && !during(stall) && !offline()) {
          delivery.pushes++;
          sim.at(sim.now() + DELAY.push, async () => { if (isNews(notified.state, latest)) await check('hint'); });
        }
        pushed = latest;
        return receipt;
      },
    });
    drainMs.push(performance.now() - started - waited);
    alerts.push(...result.alerts);
  };
  times.forEach((time, index) => sim.at(time, async () => {
    const sequence = base + index + 1;
    await confirmSynthetic(w, sequence, sequence % 2 ? 'fixture-p' : 'fixture-a');
    ready.set(sequence, sim.now());
    if (DELAY.dispatch) await sim.sleep(DELAY.dispatch);
    await drain();
  }));
  // The last requests still get their answers.
  await sim.run(end + SECOND);

  const [counts] = await w.query<{ settled: number; delivered: number }>(`
    SELECT count(*) FILTER (WHERE state <> 'pending')::INTEGER AS settled, count(*) FILTER (WHERE state = 'delivered')::INTEGER AS delivered
    FROM activist_radar_notices.deliveries WHERE sequence > $1`, [base]);
  const arm = ({ requests, prompts, caughtUp, state }: typeof polling) => ({
    delays: [...caughtUp.values()],
    requests: { ...requests, total: requests.routine + requests.hint + requests.reconnect },
    missed: times.length - caughtUp.size,
    prompts: prompts.length,
    repeatedPrompts: prompts.length - new Set(prompts).size,
    behind: base + times.length - state.processed,
  });
  return { polling: arm(polling), notices: arm(notified), delivery: { ...delivery, ...counts! }, alerts, drainMs };
}
const COMPLETE = { missed: 0, repeatedPrompts: 0, behind: 0 };

type Result = Awaited<ReturnType<typeof runSession>>;
/** A readable block for the verbose reporter. Delays are per release, from ready until the tab knows about it. */
function report(title: string, { polling, notices, delivery, alerts }: Result): string {
  const seconds = (ms: number) => (ms / SECOND).toFixed(1);
  const row = (name: string, { requests, prompts, delays }: Result['polling']) => {
    const { p50, p95, max } = spread(delays);
    return `  ${name.padEnd(8)} requests ${requests.total} = ${requests.routine} routine + ${requests.hint} hint + ${requests.reconnect} reconnect | `
      + `${prompts} prompts for ${delays.length} releases | delay s: ${delays.length === 0 ? 'none'
        : delays.length <= 5 ? delays.map(seconds).join(', ') : `p50 ${p50}, p95 ${p95}, max ${max}`}`;
  };
  return [`SIMULATED ${title}`, row('polling', polling), row('notices', notices),
    `  delivery ${delivery.sends} sends, ${delivery.pushes} pushes, ${delivery.delivered} delivered, ${alerts.length} alerts`].join('\n');
}

it('compares ten-minute sessions: quiet, one release, a burst, a reconnect and an outage', async ({ annotate }) => {
  const at = (minutes: number, seconds: number) => minutes * MINUTE + seconds * SECOND;
  await annotate(`ASSUMED delays, ms: ${JSON.stringify(DELAY)}`);
  const session = async (label: string, changes: Partial<Session>) => {
    const result = await runSession({ times: [], end: 10 * MINUTE, ...changes });
    await annotate(report(`10 minutes, ${label}`, result));
    const { polling, notices, delivery: { sends, pushes }, alerts } = result;
    for (const tab of [polling, notices]) expect(tab, label).toMatchObject(COMPLETE);
    // Whatever happens to notices, the other tab polls 20 times.
    expect(polling.requests, label).toEqual(requests(20));
    return { polling: polling.delays, notices: notices.delays, requests: notices.requests, sends, pushes, alerts };
  };
  const requests = (routine: number, hint = 0, reconnect = 0) => ({ routine, hint, reconnect, total: routine + hint + reconnect });

  expect(await session('quiet', {})).toEqual({ polling: [], notices: [], requests: requests(2), sends: 0, pushes: 0, alerts: [] });
  // The hint restarts the five minutes, so only one timed check is left, at 9:10.
  expect(await session('one release', { times: [at(4, 10)] })).toEqual({
    polling: [20_200], notices: [700], requests: requests(1, 1), sends: 1, pushes: 1, alerts: [],
  });
  expect(await session('burst', { times: [at(2, 5), at(2, 7), at(2, 9), at(7, 20)] })).toEqual({
    polling: [25_200, 23_200, 21_200, 10_200], notices: [700, 700, 700, 700], requests: requests(1, 4), sends: 4, pushes: 4, alerts: [],
  });
  // Disconnected, the tab polls like the other one. It reconnects at 6:10, before its next poll.
  const times = [at(4, 10), at(6, 5), at(8, 20)];
  const gap: Span = [at(3, 0), at(6, 10)];
  expect(await session('tab offline 3:00-6:10', { times, disconnect: gap })).toEqual({
    polling: [20_200, 25_200, 10_200], notices: [20_200, 5_200, 700], requests: requests(7, 1, 1), sends: 3, pushes: 1, alerts: [],
  });
  // The first release runs out of attempts. The second gets through on its third, after the tab had already caught up.
  expect(await session('receiver down 3:00-6:10', { times, outage: gap })).toEqual({
    polling: [20_200, 25_200, 10_200], notices: [20_200, 5_200, 700], requests: requests(7, 1, 1), sends: 8, pushes: 2, alerts: ['no-receipt'],
  });
}, WORLD_TIMEOUT_MS);

const POLLING_SPREAD = { p50: 16.554, p95: 28.926, max: 29.721 };

it('beats polling on delay and requests over 100 releases, and misses and repeats nothing', async ({ annotate }) => {
  const times = confirmationTimes();
  const result = await runSession({ times, end: times.at(-1)! + 2 * CONNECTED_CHECK_MS });
  const { polling, notices, delivery, alerts, drainMs } = result;
  await annotate(report('100 releases, healthy', result));
  await annotate(`MEASURED on this machine, embedded database: ms per drain p50 ${percentile(drainMs, 0.5).toFixed(1)}, p95 ${percentile(drainMs, 0.95).toFixed(1)}, `
    + `last 10 of 100 p50 ${percentile(drainMs.slice(-10), 0.5).toFixed(1)}`);
  for (const tab of [polling, notices]) expect(tab).toMatchObject(COMPLETE);
  // Releases that land between two polls share a prompt.
  const polls = new Set(times.map((time) => Math.ceil((time - DELAY.api) / DISCONNECTED_POLL_MS)));
  expect([polling.prompts, notices.prompts]).toEqual([polls.size, TRANSITIONS]);
  expect(spread(polling.delays)).toEqual(POLLING_SPREAD);
  expect(spread(notices.delays)).toEqual({ p50: 0.7, p95: 0.7, max: 0.7 });
  expect([polling.requests.total, notices.requests]).toEqual([185, { routine: 1, hint: 100, reconnect: 0, total: 101 }]);
  expect(delivery).toEqual({ sends: 100, pushes: 100, settled: 100, delivered: 100 });
  expect(alerts).toEqual([]);
}, WORLD_TIMEOUT_MS);

it('recovers every one of 100 releases after an outage, a reconnect and a silent stall', async ({ annotate }) => {
  const times = confirmationTimes();
  const result = await runSession({
    times, end: times.at(-1)! + 2 * CONNECTED_CHECK_MS, outage: [20 * MINUTE, 35 * MINUTE], stall: [50 * MINUTE, 62 * MINUTE],
  });
  const { polling, notices, delivery, alerts } = result;
  await annotate(report('100 releases, receiver down 20:00-35:00, silent stall 50:00-62:00', result));
  for (const tab of [polling, notices]) expect(tab).toMatchObject(COMPLETE);
  expect(spread(polling.delays)).toEqual(POLLING_SPREAD);
  // Polling covers the outage, and the five-minute check covers the stall. Neither can notice sooner.
  expect(spread(notices.delays)).toEqual({ p50: 0.7, p95: 171.466, max: 298.7 });
  expect([polling.requests.total, notices.requests]).toEqual([185, { routine: 33, hint: 66, reconnect: 1, total: 100 }]);
  // The 18 releases that were never delivered were overtaken by a later one.
  expect(delivery).toEqual({ sends: 138, pushes: 66, settled: 100, delivered: 82 });
  expect(new Set(alerts)).toEqual(new Set(['no-receipt']));
}, WORLD_TIMEOUT_MS);
