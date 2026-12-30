import { execFile } from 'node:child_process';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { runRefresh } from '../../src/cli/refresh.ts';
import { scheduleInterval } from '../../src/cli/refresh-schedule.ts';
import { fixture } from './helpers/refresh.ts';

describe('incremental refresh', () => {
  it('leaves both explicit and environment data directories untouched for unknown flags', async () => {
    const explicit = await fixture();
    const other = await fixture();
    const baseline = await other.run();
    expect(baseline.status).toBe('success');
    const attempt = join(other.releases, '.refresh', 'attempt');
    await mkdir(attempt);
    await writeFile(join(attempt, 'sentinel'), 'unchanged');
    const result = await runRefresh([...explicit.args, '--unknown-flag'], {
      ...explicit.runtime, env: { ...explicit.runtime.env, ACTIVIST_DATA_DIR: other.dir },
    });
    expect(result).toMatchObject({ status: 'failed', stage: 'config', releaseId: null });
    expect(JSON.parse(await readFile(other.statusPath, 'utf8'))).toEqual(baseline);
    expect(await readFile(join(attempt, 'sentinel'), 'utf8')).toBe('unchanged');
    expect(await readdir(explicit.dir)).toEqual([]);
  }, 60_000);

  it('provides one parseable stdout line and a nonzero exit on configuration failure', async () => {
    const f = await fixture();
    const invocation = promisify(execFile)(process.execPath, ['--import', 'tsx', 'src/cli/refresh.ts', ...f.args], {
      env: { ...process.env, HOME: f.dir, SEC_USER_AGENT: '', ACTIVIST_BOOTSTRAP_SAMPLE: 'false' },
      timeout: 55_000,
    });
    const failure = await invocation.catch((error: { code: number; stdout: string }) => error);
    expect(failure).toMatchObject({ code: 1 });
    const lines = failure.stdout.trim().split('\n');
    expect(lines).toHaveLength(1);
    const result = JSON.parse(lines[0]!);
    expect(result).toMatchObject({ status: 'failed', stage: 'config', releaseId: null, error: expect.stringContaining('SEC_USER_AGENT') });
    expect(JSON.parse(await readFile(f.statusPath, 'utf8'))).toEqual(result);
  }, 60_000);

  it('rejects an empty scheduled data directory before spawning either child', async () => {
    const f = await fixture();
    expect(await runRefresh(['--data-dir='], { ...f.runtime, env: { ...f.runtime.env, ACTIVIST_DATA_DIR: f.dir } }))
      .toMatchObject({ status: 'failed', stage: 'config', releaseId: null });
    const invocation = promisify(execFile)(process.execPath, ['--import', 'tsx', 'src/cli/refresh.ts', '--schedule', '--data-dir='], {
      env: { ...process.env, ACTIVIST_DATA_DIR: f.dir, ACTIVIST_REFRESH_INTERVAL_MINUTES: '1',
        ACTIVIST_BOOTSTRAP_SAMPLE: 'false', PORT: 'invalid-port', SEC_USER_AGENT: '' },
      timeout: 28_000,
    });
    const failure = await invocation.catch((error: { code: number; stdout: string; stderr: string }) => error);
    expect(failure).toMatchObject({ code: 1, stdout: '', stderr: '[refresh schedule] Invalid scheduling arguments.\n' });
    expect(await readdir(f.dir)).toEqual([]);
  });

  it('leaves the schedule disabled by default and accepts only bounded intervals', () => {
    expect(scheduleInterval(undefined)).toBeNull();
    expect(scheduleInterval('')).toBeNull();
    expect(scheduleInterval('1440')).toBe(86_400_000);
    for (const bad of ['0', '-1', '0.5', '10081', '1e3']) expect(() => scheduleInterval(bad)).toThrow();
  });
});
