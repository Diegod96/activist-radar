import { DuckDBInstance } from '@duckdb/node-api';
import { spawnSync } from 'node:child_process';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildRelease, CURRENT_POINTER_FILE, MANIFEST_FILE, readCurrentPointer, RELEASE_DB_FILE, releasesDirFor } from '../../src/db/builder.ts';
import { acquireBuildLock } from '../../src/db/lock.ts';
import { checkRefresh, rollbackSnapshot } from '../../src/db/refresh-operations.ts';
import { SnapshotManager } from '../../src/db/snapshot-manager.ts';
import { createApp } from '../../src/server/app.ts';

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, rename: vi.fn(fs.rename) };
});

const CLI = fileURLToPath(new URL('../../src/cli/refresh-operations.ts', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CLI_TIMEOUT_MS = 15_000;
const CLI_TEST_TIMEOUT_MS = CLI_TIMEOUT_MS + 5_000;
const PRIOR = 'prior-release';
const CURRENT = 'current-release';
const PRIOR_BUILT_AT = '2026-01-01T00:00:00.000Z';
const CURRENT_BUILT_AT = '2026-01-02T00:00:00.000Z';
const COMPLETED_AT = '2026-01-10T00:00:00.000Z';
const NOW = new Date('2026-01-10T01:00:00.000Z');
const SUCCESS = { status: 'success', stage: 'complete', completedAt: COMPLETED_AT, releaseId: CURRENT, error: null };

let dataDir: string;
let releasesDir: string;
let pointerPath: string;
let recordPath: string;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'ar-refresh-operations-'));
  releasesDir = releasesDirFor(dataDir);
  pointerPath = join(releasesDir, CURRENT_POINTER_FILE);
  recordPath = join(releasesDir, 'refresh-status.json');
});

afterEach(async () => {
  vi.mocked(rename).mockClear();
  await rm(dataDir, { recursive: true, force: true });
});

async function record(value: unknown) {
  await mkdir(releasesDir, { recursive: true });
  await writeFile(recordPath, JSON.stringify(value));
}

async function publishPair() {
  await buildRelease({ dataDir, releaseId: PRIOR, builtAt: PRIOR_BUILT_AT });
  await buildRelease({ dataDir, releaseId: CURRENT, builtAt: CURRENT_BUILT_AT });
}

function rollback() {
  return rollbackSnapshot({ dataDir, expectedCurrent: CURRENT, targetReleaseId: PRIOR });
}

async function mutateDatabase(releaseId: string, sql: string) {
  const instance = await DuckDBInstance.create(join(releasesDir, releaseId, RELEASE_DB_FILE));
  try {
    const conn = await instance.connect();
    try {
      await conn.run(sql);
      await conn.run('CHECKPOINT');
    } finally {
      conn.closeSync();
    }
  } finally {
    instance.closeSync();
  }
}

function runCli(...args: string[]) {
  const result = spawnSync(process.execPath, ['--import', 'tsx', CLI, ...args], {
    cwd: REPO_ROOT,
    env: { PATH: process.env.PATH, ACTIVIST_DATA_DIR: dataDir },
    encoding: 'utf8',
    timeout: CLI_TIMEOUT_MS,
  });
  if (result.error) throw result.error;
  expect(result.stderr).toBe('');
  expect(result.stdout.trim().split('\n')).toHaveLength(1);
  return { code: result.status, output: JSON.parse(result.stdout) };
}

describe('refresh operations check', () => {
  it('alerts on a missing record even if a release is already published, without creating a status file', async () => {
    await buildRelease({ dataDir, releaseId: CURRENT });
    const { code, output } = runCli('check');
    expect(code).toBe(1);
    expect(output).toMatchObject({ status: 'missing', stage: 'record', releaseId: null, completedAt: null });
    await expect(lstat(recordPath)).rejects.toMatchObject({ code: 'ENOENT' });
  }, CLI_TEST_TIMEOUT_MS);

  it('uses refresh completion for freshness, including no-change runs against an older snapshot', async () => {
    await buildRelease({ dataDir, releaseId: CURRENT, builtAt: CURRENT_BUILT_AT });
    await record(SUCCESS);
    expect(await checkRefresh({ dataDir, now: NOW, maxAgeHours: 1 })).toEqual({
      status: 'healthy', stage: 'complete', completedAt: COMPLETED_AT, releaseId: CURRENT, errorSummary: null,
    });
    expect(await checkRefresh({ dataDir, now: new Date(NOW.getTime() + 1), maxAgeHours: 1 })).toMatchObject({
      status: 'stale', stage: 'refresh', completedAt: COMPLETED_AT, releaseId: CURRENT,
    });
    await record({ ...SUCCESS, completedAt: new Date().toISOString() });
    expect(runCli('check', '--data-dir', dataDir)).toMatchObject({ code: 0, output: { status: 'healthy', releaseId: CURRENT } });
  }, CLI_TEST_TIMEOUT_MS);

  it('preserves the safe stage and suppresses underlying failure text', async () => {
    await record({ ...SUCCESS, status: 'failed', stage: 'form4', error: 'provider payload with a private URL' });
    const { code, output } = runCli('check');
    expect(code).toBe(1);
    expect(output).toMatchObject({ status: 'failed', stage: 'form4', completedAt: COMPLETED_AT, releaseId: CURRENT });
    expect(JSON.stringify(output)).not.toContain('private URL');

    await record({ ...SUCCESS, status: 'failed', stage: 'sensitive text', error: null });
    expect(await checkRefresh({ dataDir, now: NOW })).toMatchObject({ status: 'failed', stage: 'refresh' });
  }, CLI_TEST_TIMEOUT_MS);

  it('alerts when a recorded success names a different release from the active one', async () => {
    await publishPair();
    await record({ ...SUCCESS, releaseId: PRIOR });
    expect(await checkRefresh({ dataDir, now: NOW })).toMatchObject({
      status: 'invalid', stage: 'publication', releaseId: PRIOR,
      errorSummary: expect.stringMatching(/current-release.*prior-release.*status write failure.*rollback/),
    });
  });

  it('alerts on missing and malformed publication pointers', async () => {
    await record(SUCCESS);
    expect(await checkRefresh({ dataDir, now: NOW })).toMatchObject({ status: 'missing', stage: 'publication' });
    await writeFile(pointerPath, '{}');
    expect(await checkRefresh({ dataDir, now: NOW })).toMatchObject({ status: 'invalid', stage: 'publication' });
  });

  it.each(['', 'nonempty garbage'])('alerts when a successful run points to invalid DuckDB contents %j', async (contents) => {
    await buildRelease({ dataDir, releaseId: CURRENT, builtAt: CURRENT_BUILT_AT });
    await record(SUCCESS);
    await writeFile(join(releasesDir, CURRENT, RELEASE_DB_FILE), contents);
    expect(await checkRefresh({ dataDir, now: NOW })).toMatchObject({ status: 'invalid', stage: 'publication' });
  });

  it('alerts if the active database is a valid DuckDB from another release', async () => {
    await publishPair();
    await record(SUCCESS);
    await copyFile(join(releasesDir, PRIOR, RELEASE_DB_FILE), join(releasesDir, CURRENT, RELEASE_DB_FILE));
    expect(await checkRefresh({ dataDir, now: NOW })).toMatchObject({ status: 'invalid', stage: 'publication' });
  });

  it('requires exactly one release_meta row even when one row matches the active release', async () => {
    await buildRelease({ dataDir, releaseId: CURRENT, builtAt: CURRENT_BUILT_AT });
    await record(SUCCESS);
    await mutateDatabase(CURRENT, "INSERT INTO release_meta SELECT 'extra-release', built_at, schema_version, active_ai_profile FROM release_meta");
    expect(await checkRefresh({ dataDir, now: NOW })).toMatchObject({ status: 'invalid', stage: 'publication' });
  });

  it('can verify the active database while the API holds it open and serves reads', async () => {
    await buildRelease({ dataDir, releaseId: CURRENT, builtAt: CURRENT_BUILT_AT });
    await record({ ...SUCCESS, completedAt: new Date().toISOString() });
    const manager = new SnapshotManager({ releasesDir });
    try {
      await manager.start();
      const app = createApp(manager);
      const [response, result] = await Promise.all([app.request('/api/overview'), checkRefresh({ dataDir })]);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ releaseId: CURRENT });
      expect(result).toMatchObject({ status: 'healthy', releaseId: CURRENT });
      expect(runCli('check')).toMatchObject({ code: 0, output: { status: 'healthy', releaseId: CURRENT } });
      expect((await app.request('/api/overview')).status).toBe(200);
    } finally {
      await manager.close();
    }
  }, CLI_TEST_TIMEOUT_MS);

  it.each([
    ['a future completion time', { ...SUCCESS, completedAt: '2099-01-01T00:00:00.000Z' }],
    ['a lock skip record', { ...SUCCESS, status: 'skipped', stage: 'lock' }],
    ['a success without a release ID', { ...SUCCESS, releaseId: null }],
    ['a success with an unfinished stage', { ...SUCCESS, stage: 'build' }],
    ['a success with an error', { ...SUCCESS, error: 'build failed' }],
    ['an invalid release ID', { ...SUCCESS, releaseId: '../private' }],
  ])('rejects %s', async (_label, value) => {
    await record(value);
    expect(await checkRefresh({ dataDir, now: NOW })).toMatchObject({ status: 'invalid', stage: 'record' });
  });

  it('reports malformed JSON and rejects invalid CLI options with a structured result', async () => {
    await record(SUCCESS);
    await writeFile(recordPath, '{unclosed');
    expect(await checkRefresh({ dataDir, now: NOW })).toMatchObject({ status: 'invalid', stage: 'record' });
    expect(runCli('check', '--max-age-hours', '0')).toMatchObject({ code: 2, output: { status: 'invalid', stage: 'arguments' } });
  }, CLI_TEST_TIMEOUT_MS);
});

describe('snapshot rollback', () => {
  it('activates the verified prior release for a running reader and preserves artifacts and the refresh result', async () => {
    await publishPair();
    await record(SUCCESS);
    const artifacts = [PRIOR, CURRENT].flatMap((id) => [MANIFEST_FILE, RELEASE_DB_FILE].map((file) => join(releasesDir, id, file)));
    const before = await Promise.all([...artifacts, recordPath].map((path) => readFile(path)));
    const manager = new SnapshotManager({ releasesDir });
    const app = createApp(manager);
    try {
      await manager.start();
      expect((await manager.getOverview()).releaseId).toBe(CURRENT);

      const { code, output } = runCli('rollback', '--expected-current', CURRENT, '--to', PRIOR);
      expect(code).toBe(0);
      expect(output).toEqual({ status: 'rolled_back', stage: 'complete', completedAt: expect.any(String), releaseId: PRIOR, errorSummary: null });
      expect(await readCurrentPointer(releasesDir)).toEqual({ releaseId: PRIOR, builtAt: PRIOR_BUILT_AT, previousReleaseId: null });
      await manager.refresh();
      expect(await (await app.request('/api/releases/current')).json()).toMatchObject({ releaseId: PRIOR });
      expect(await (await app.request('/api/overview')).json()).toMatchObject({ releaseId: PRIOR });
      expect(manager.getRetainedReleaseIds()).toEqual([PRIOR]);
      expect(await Promise.all([...artifacts, recordPath].map((path) => readFile(path)))).toEqual(before);
      expect(await rollback()).toMatchObject({ status: 'blocked', stage: 'publication' });
    } finally {
      await manager.close();
    }
  }, CLI_TEST_TIMEOUT_MS);

  it.each(['refresh', 'publication'])('refuses to roll back under the %s lock across processes', async (which) => {
    await publishPair();
    const before = await readFile(pointerPath);
    const lock = await acquireBuildLock(which === 'refresh' ? join(releasesDir, '.refresh') : releasesDir);
    try {
      expect(runCli('rollback', '--expected-current', CURRENT, '--to', PRIOR)).toMatchObject({
        code: 1, output: { status: 'blocked', stage: 'lock' },
      });
    } finally {
      await lock.release();
    }
    expect(await readFile(pointerPath)).toEqual(before);
    expect(await rollback()).toMatchObject({ status: 'rolled_back' });
  }, CLI_TEST_TIMEOUT_MS);

  it('rejects an unrelated target, unexpected current ID and path traversal', async () => {
    await publishPair();
    const before = await readFile(pointerPath);
    expect(await rollbackSnapshot({ dataDir, expectedCurrent: 'old-current', targetReleaseId: PRIOR })).toMatchObject({ status: 'blocked' });
    expect(await rollbackSnapshot({ dataDir, expectedCurrent: CURRENT, targetReleaseId: 'unrelated' })).toMatchObject({ status: 'blocked' });
    expect(await rollbackSnapshot({ dataDir, expectedCurrent: CURRENT, targetReleaseId: '../private' })).toMatchObject({ status: 'invalid', stage: 'arguments' });
    expect(await readFile(pointerPath)).toEqual(before);
  });

  it.each(['missing manifest', 'wrong manifest ID', 'wrong manifest counts', 'unreadable database', 'wrong database metadata', 'write-ahead log', 'symlinked directory'])(
    'keeps the current pointer when verification finds %s',
    async (problem) => {
      await publishPair();
      const before = await readFile(pointerPath);
      const releaseDir = join(releasesDir, PRIOR);
      const manifestPath = join(releaseDir, MANIFEST_FILE);
      const dbPath = join(releaseDir, RELEASE_DB_FILE);
      if (problem === 'missing manifest') await rm(manifestPath);
      if (problem === 'wrong manifest ID' || problem === 'wrong manifest counts') {
        const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
        if (problem === 'wrong manifest ID') manifest.releaseId = 'wrong-id';
        else manifest.stats.filingCount++;
        await writeFile(manifestPath, JSON.stringify(manifest));
      }
      if (problem === 'unreadable database') await writeFile(dbPath, 'corrupt database');
      if (problem === 'wrong database metadata') {
        await mutateDatabase(PRIOR, "UPDATE release_meta SET release_id = 'wrong-id'");
      }
      if (problem === 'write-ahead log') await writeFile(`${dbPath}.wal`, 'unexpected WAL');
      if (problem === 'symlinked directory') {
        const relocated = join(dataDir, 'relocated');
        await rename(releaseDir, relocated);
        await symlink(relocated, releaseDir);
      }
      expect(await rollback()).toMatchObject({ status: 'invalid', stage: 'verification' });
      expect(await readFile(pointerPath)).toEqual(before);
    },
  );

  it.each([
    ['the overview headline column', 'ALTER TABLE overview_items DROP COLUMN headline'],
    ['the 13D exhibit detail table', 'DROP TABLE campaign_exhibits_13d'],
    ['the Form 4 cluster trade detail table', 'DROP TABLE form4_cluster_trades'],
    ['the 13F filing detail table', 'DROP TABLE form13f_filings'],
  ])('leaves the pointer unchanged if the prior snapshot lacks %s', async (_label, sql) => {
    await publishPair();
    const before = await readFile(pointerPath);
    await mutateDatabase(PRIOR, sql);
    expect(await rollback()).toMatchObject({ status: 'invalid', stage: 'verification' });
    expect(await readFile(pointerPath)).toEqual(before);
  });

  it('keeps the original pointer and removes the temporary write if atomic rename fails', async () => {
    await publishPair();
    const before = await readFile(pointerPath);
    vi.mocked(rename).mockRejectedValueOnce(new Error('private filesystem error'));
    const result = await rollback();
    expect(result).toMatchObject({ status: 'failed', stage: 'publication' });
    expect(JSON.stringify(result)).not.toContain('private filesystem error');
    expect(await readFile(pointerPath)).toEqual(before);
    expect((await readdir(releasesDir)).filter((file) => file.startsWith('.current.json.tmp-'))).toEqual([]);
    expect(await rollback()).toMatchObject({ status: 'rolled_back' });
  });
});
