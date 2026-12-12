import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

export function scheduleInterval(raw: string | undefined): number | null {
  if (!raw) return null;
  const minutes = Number(raw);
  if (!/^\d+$/.test(raw) || minutes < 1 || minutes > 10_080) throw new Error('Invalid interval');
  return minutes * 60_000;
}

function startChild(entry: URL, args: string[], env: NodeJS.ProcessEnv): ChildProcess {
  return spawn(process.execPath, ['--import', 'tsx', fileURLToPath(entry), ...args], { stdio: 'inherit', env });
}

function waitForExit(child: ChildProcess): Promise<number> {
  return new Promise((resolve) => {
    child.once('error', () => resolve(1));
    child.once('close', (code, signal) => resolve(code ?? (signal === 'SIGINT' || signal === 'SIGTERM' ? 0 : 1)));
  });
}

/** Optional start command for a single persistent-volume service. */
export async function runRefreshSchedule(args: string[], dataDir?: string): Promise<number> {
  let interval: number | null;
  try {
    interval = scheduleInterval(process.env.ACTIVIST_REFRESH_INTERVAL_MINUTES);
  } catch {
    process.stderr.write('[refresh schedule] ACTIVIST_REFRESH_INTERVAL_MINUTES must be 1 to 10080.\n');
    return 1;
  }
  if (interval && process.env.ACTIVIST_BOOTSTRAP_SAMPLE === 'true') {
    process.stderr.write('[refresh schedule] Disable sample bootstrap before enabling the refresh schedule.\n');
    return 1;
  }
  const env = { ...process.env, ACTIVIST_DATA_DIR: dataDir ?? process.env.ACTIVIST_DATA_DIR };
  const controller = new AbortController();
  const server = startChild(new URL('../server/index.ts', import.meta.url), [], env);
  let refresh: ChildProcess | undefined;
  const stop = (signal: NodeJS.Signals) => {
    controller.abort();
    refresh?.kill(signal);
    server.kill(signal);
  };
  const interrupt = () => stop('SIGINT');
  const terminate = () => stop('SIGTERM');
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', terminate);
  const serverExit = waitForExit(server).then((code) => {
    controller.abort();
    refresh?.kill('SIGTERM');
    return code;
  });
  const schedule = async () => {
    if (interval === null) return;
    while (!controller.signal.aborted) {
      refresh = startChild(new URL('./refresh.ts', import.meta.url), args, env);
      const code = await waitForExit(refresh);
      refresh = undefined;
      if (code !== 0 && !controller.signal.aborted) process.stderr.write('[refresh schedule] Attempt exited unsuccessfully.\n');
      await delay(interval, undefined, { signal: controller.signal }).catch((error: Error) => {
        if (error.name !== 'AbortError') throw error;
      });
    }
  };
  try {
    const [code] = await Promise.all([serverExit, schedule()]);
    return code;
  } finally {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', terminate);
  }
}
