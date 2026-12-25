import { spawnSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildRelease, MANIFEST_FILE, readCurrentPointer, releasesDirFor } from '../../src/db/builder.ts';
import { acquireBuildLock } from '../../src/db/lock.ts';
import { openDatabase } from '../../src/db/pg-client.ts';
import { checkRefresh, rollbackSnapshot, writeRefreshStatus } from '../../src/db/refresh-operations.ts';
import { SnapshotManager } from '../../src/db/snapshot-manager.ts';
import { createApp } from '../../src/server/app.ts';

const CLI = fileURLToPath(new URL('../../src/cli/refresh-operations.ts', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CLI_TIMEOUT_MS = 45_000;
const CLI_TEST_TIMEOUT_MS = CLI_TIMEOUT_MS + 5_000;
const PRIOR = 'prior-release';
const CURRENT = 'current-release';
const PRIOR_BUILT_AT = '2026-01-01T00:00:00.000Z';
const CURRENT_BUILT_AT = '2026-01-02T00:00:00.000Z';
const COMPLETED_AT = '2026-01-10T00:00:00.000Z';
const NOW = new Date('2026-01-10T01:00:00.000Z');
const SUCCESS = { status: 'success' as const, stage: 'complete', completedAt: COMPLETED_AT, releaseId: CURRENT, error: null };

let dataDir: string;
let releasesDir: string;
let recordPath: string;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'ar-refresh-operations-'));
  releasesDir = releasesDirFor(dataDir);
  recordPath = join(releasesDir, 'refresh-status.json');
});

afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

async function record(value: unknown) {
  await mkdir(releasesDir, { recursive: true });
  await writeFile(recordPath, JSON.stringify(value));
}

async function recordDb(value: typeof SUCCESS | { status: 'failed'; stage: string; completedAt: string; releaseId: string | null; error: string | null }) {
  await writeRefreshStatus({ dataDir }, value);
}

async function publishPair() {
  await buildRelease({ dataDir, releaseId: PRIOR, builtAt: PRIOR_BUILT_AT });
  await buildRelease({ dataDir, releaseId: CURRENT, builtAt: CURRENT_BUILT_AT });
}

function rollback() {
  return rollbackSnapshot({ dataDir, expectedCurrent: CURRENT, targetReleaseId: PRIOR });
}

async function mutateDatabase(sql: string, params?: unknown[]) {
  const db = await openDatabase({ releasesDir });
  try {
    await db.withConnection(async (conn) => {
      if (params) await conn.query(sql, params);
      else await conn.exec(sql);
    });
  } finally {
    await db.close();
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
    await recordDb(SUCCESS);
    expect(await checkRefresh({ dataDir, now: NOW, maxAgeHours: 1 })).toMatchObject({
      status: 'healthy',
      stage: 'complete',
      completedAt: COMPLETED_AT,
      releaseId: CURRENT,
      errorSummary: null,
      databaseSizeBytes: expect.any(Number),
    });
    expect(await checkRefresh({ dataDir, now: new Date(NOW.getTime() + 1), maxAgeHours: 1 })).toMatchObject({
      status: 'stale', stage: 'refresh', completedAt: COMPLETED_AT, releaseId: CURRENT,
    });
    await recordDb({ ...SUCCESS, completedAt: new Date().toISOString() });
    expect(runCli('check', '--data-dir', dataDir)).toMatchObject({ code: 0, output: { status: 'healthy', releaseId: CURRENT } });
  }, CLI_TEST_TIMEOUT_MS);

  it('persists and surfaces non-fatal warnings from database-backed refresh status while staying healthy', async () => {
    await buildRelease({ dataDir, releaseId: CURRENT, builtAt: CURRENT_BUILT_AT });
    const warnings = ['Form 13F archive 2026-Q3 skipped: SEC returned HTTP 404.'];
    await writeRefreshStatus({ dataDir }, { ...SUCCESS, warnings });
    expect(await checkRefresh({ dataDir, now: NOW, maxAgeHours: 1 })).toMatchObject({
      status: 'healthy',
      stage: 'complete',
      releaseId: CURRENT,
      errorSummary: null,
      warnings,
    });
  });

  it('upgrades an existing v1 PGlite volume lacking warnings_json so refresh status writes and checks succeed', async () => {
    await buildRelease({ dataDir, releaseId: CURRENT, builtAt: CURRENT_BUILT_AT });
    await mutateDatabase('ALTER TABLE activist_radar.refresh_status DROP COLUMN IF EXISTS warnings_json');
    const pgliteDir = join(releasesDir, 'pglite');
    await rm(join(pgliteDir, '.activist-radar-schema-v3'), { force: true });
    await writeFile(join(pgliteDir, '.activist-radar-schema-v1'), '1\n');
    const warnings = ['Form 13F archive 2026-Q3 skipped: SEC returned HTTP 503.'];
    await writeRefreshStatus({ dataDir }, { ...SUCCESS, warnings });
    expect(await checkRefresh({ dataDir, now: NOW, maxAgeHours: 1 })).toMatchObject({
      status: 'healthy',
      stage: 'complete',
      releaseId: CURRENT,
      warnings,
    });
  });

  it('allows a least-privilege non-owner monitor role to read status, pointer, and releases with documented RLS policies', async () => {
    await buildRelease({ dataDir, releaseId: CURRENT, builtAt: CURRENT_BUILT_AT });
    await writeRefreshStatus({ dataDir }, SUCCESS);
    const db = await openDatabase({ releasesDir });
    try {
      await db.withConnection(async (conn) => {
        await conn.exec(`
          DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'activist_monitor') THEN
              CREATE ROLE activist_monitor NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
            END IF;
          END $$;
          GRANT USAGE ON SCHEMA activist_radar TO activist_monitor;
          GRANT SELECT ON ALL TABLES IN SCHEMA activist_radar TO activist_monitor;
          CREATE POLICY monitor_read_refresh_status ON activist_radar.refresh_status FOR SELECT TO activist_monitor USING (true);
          CREATE POLICY monitor_read_release_pointer ON activist_radar.release_pointer FOR SELECT TO activist_monitor USING (true);
          CREATE POLICY monitor_read_releases ON activist_radar.releases FOR SELECT TO activist_monitor USING (true);
        `);
        await conn.exec('SET LOCAL ROLE activist_monitor');
        const statusRows = await conn.query('SELECT status, release_id FROM activist_radar.refresh_status');
        const pointerRows = await conn.query('SELECT current_release_id FROM activist_radar.release_pointer');
        const releaseRows = await conn.query('SELECT release_id FROM activist_radar.releases');
        const schemaRows = await conn.query(
          `SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'activist_radar'`,
        );
        expect(statusRows).toEqual([{ status: 'success', release_id: CURRENT }]);
        expect(pointerRows).toEqual([{ current_release_id: CURRENT }]);
        expect(releaseRows).toEqual([{ release_id: CURRENT }]);
        expect(schemaRows.length).toBeGreaterThan(25);
        await conn.exec('RESET ROLE');
      });
    } finally {
      await db.close();
    }
  });

  it('upgrades an existing v2 PGlite volume with the durable refresh tables', async () => {
    await buildRelease({ dataDir, releaseId: CURRENT, builtAt: CURRENT_BUILT_AT });
    await mutateDatabase('DROP TABLE activist_radar.release_checkpoints; DROP TABLE activist_radar.refresh_poison_filings');
    const pgliteDir = join(releasesDir, 'pglite');
    await rm(join(pgliteDir, '.activist-radar-schema-v3'));
    await writeFile(join(pgliteDir, '.activist-radar-schema-v2'), '1\n');
    const db = await openDatabase({ releasesDir });
    try {
      const tables = await db.withConnection((conn) => conn.query<{ relname: string; relrowsecurity: boolean }>(
        `SELECT relname, relrowsecurity FROM pg_class
         WHERE relname IN ('release_checkpoints', 'refresh_poison_filings') ORDER BY relname`,
      ));
      expect(tables).toEqual([
        { relname: 'refresh_poison_filings', relrowsecurity: true },
        { relname: 'release_checkpoints', relrowsecurity: true },
      ]);
    } finally {
      await db.close();
    }
    expect(await readCurrentPointer(releasesDir)).toMatchObject({ releaseId: CURRENT });
  });

  it('preserves the safe stage and suppresses underlying failure text', async () => {
    await record({ ...SUCCESS, status: 'failed', stage: 'form4', error: 'provider payload with a private URL' });
    const { code, output } = runCli('check');
    expect(code).toBe(1);
    expect(output).toMatchObject({ status: 'failed', stage: 'form4', completedAt: COMPLETED_AT, releaseId: CURRENT });
    expect(JSON.stringify(output)).not.toContain('private URL');
    await buildRelease({ dataDir, releaseId: CURRENT, builtAt: CURRENT_BUILT_AT });
    await recordDb({ ...SUCCESS, status: 'failed', stage: 'form4', error: 'provider payload with a private URL' });
    const dbCheck = runCli('check');
    expect(dbCheck.code).toBe(1);
    expect(dbCheck.output).toMatchObject({ status: 'failed', stage: 'form4', completedAt: COMPLETED_AT, releaseId: CURRENT });
    expect(JSON.stringify(dbCheck.output)).not.toContain('private URL');

    await recordDb({ ...SUCCESS, status: 'failed', stage: 'sensitive text', error: null });
    expect(await checkRefresh({ dataDir, now: NOW })).toMatchObject({ status: 'failed', stage: 'refresh' });
  }, CLI_TEST_TIMEOUT_MS);

  it('alerts when a recorded success names a different release from the active one', async () => {
    await publishPair();
    await recordDb({ ...SUCCESS, releaseId: PRIOR });
    expect(await checkRefresh({ dataDir, now: NOW })).toMatchObject({
      status: 'invalid', stage: 'publication', releaseId: PRIOR,
      errorSummary: expect.stringMatching(/current-release.*prior-release.*status write failure.*rollback/),
    });
  });

  it('alerts on missing and malformed publication pointers', async () => {
    await record(SUCCESS);
    expect(await checkRefresh({ dataDir, now: NOW })).toMatchObject({ status: 'missing', stage: 'publication' });
    await buildRelease({ dataDir, releaseId: CURRENT, builtAt: CURRENT_BUILT_AT });
    await recordDb(SUCCESS);
    await mutateDatabase('DELETE FROM activist_radar.release_pointer');
    expect(await checkRefresh({ dataDir, now: NOW })).toMatchObject({ status: 'missing', stage: 'publication' });
  });

  it('alerts when a successful run points to invalid release manifest metadata', async () => {
    await buildRelease({ dataDir, releaseId: CURRENT, builtAt: CURRENT_BUILT_AT });
    await recordDb(SUCCESS);
    await mutateDatabase("UPDATE activist_radar.releases SET manifest_json = '{}'::jsonb WHERE release_id = $1", [CURRENT]);
    expect(await checkRefresh({ dataDir, now: NOW })).toMatchObject({ status: 'invalid', stage: 'publication' });
  });

  it('alerts if the active release metadata row belongs to another release', async () => {
    await publishPair();
    await recordDb(SUCCESS);
    await mutateDatabase(
      `UPDATE activist_radar.releases
       SET manifest_json = (SELECT manifest_json FROM activist_radar.releases WHERE release_id = $2)
       WHERE release_id = $1`,
      [CURRENT, PRIOR],
    );
    expect(await checkRefresh({ dataDir, now: NOW })).toMatchObject({ status: 'invalid', stage: 'publication' });
  });

  it('alerts if built_at in activist_radar.releases differs from the manifest', async () => {
    await buildRelease({ dataDir, releaseId: CURRENT, builtAt: CURRENT_BUILT_AT });
    await recordDb(SUCCESS);
    await mutateDatabase("UPDATE activist_radar.releases SET built_at = '2099-01-01T00:00:00.000Z' WHERE release_id = $1", [CURRENT]);
    expect(await checkRefresh({ dataDir, now: NOW })).toMatchObject({ status: 'invalid', stage: 'publication' });
  });

  it('can verify the active database while the API holds it open and serves reads', async () => {
    await buildRelease({ dataDir, releaseId: CURRENT, builtAt: CURRENT_BUILT_AT });
    await recordDb({ ...SUCCESS, completedAt: new Date().toISOString() });
    const manager = new SnapshotManager({ releasesDir });
    try {
      await manager.start();
      const app = createApp(manager);
      const [response, result] = await Promise.all([app.request('/api/overview'), checkRefresh({ dataDir })]);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ releaseId: CURRENT });
      expect(result).toMatchObject({ status: 'healthy', releaseId: CURRENT });
      expect((await app.request('/api/overview')).status).toBe(200);
    } finally {
      await manager.close();
    }
    expect(runCli('check')).toMatchObject({ code: 0, output: { status: 'healthy', releaseId: CURRENT } });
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
    await recordDb(SUCCESS);
    const artifacts = [PRIOR, CURRENT].map((id) => join(releasesDir, id, MANIFEST_FILE));
    const before = await Promise.all(artifacts.map((path) => readFile(path)));
    const manager = new SnapshotManager({ releasesDir });
    const app = createApp(manager);
    try {
      await manager.start();
      expect((await manager.getOverview()).releaseId).toBe(CURRENT);
      await manager.close();

      const { code, output } = runCli('rollback', '--expected-current', CURRENT, '--to', PRIOR);
      expect(code).toBe(0);
      expect(output).toEqual({ status: 'rolled_back', stage: 'complete', completedAt: expect.any(String), releaseId: PRIOR, errorSummary: null });
      expect(await readCurrentPointer(releasesDir)).toEqual({ releaseId: PRIOR, builtAt: PRIOR_BUILT_AT, previousReleaseId: null });
    } finally {
      await manager.close();
    }

    const restarted = new SnapshotManager({ releasesDir });
    const restartedApp = createApp(restarted);
    try {
      await restarted.start();
      expect(await (await restartedApp.request('/api/releases/current')).json()).toMatchObject({ releaseId: PRIOR });
      expect(await (await restartedApp.request('/api/overview')).json()).toMatchObject({ releaseId: PRIOR });
      expect(restarted.getRetainedReleaseIds()).toEqual([PRIOR]);
      expect(await Promise.all(artifacts.map((path) => readFile(path)))).toEqual(before);
      expect(await rollback()).toMatchObject({ status: 'blocked', stage: 'publication' });
    } finally {
      await restarted.close();
    }
  }, CLI_TEST_TIMEOUT_MS);

  it.each(['refresh', 'publication'])('refuses to roll back under the %s lock across processes', async (which) => {
    await publishPair();
    const before = await readCurrentPointer(releasesDir);
    const lock = await acquireBuildLock(which === 'refresh' ? join(releasesDir, '.refresh') : releasesDir);
    try {
      expect(runCli('rollback', '--expected-current', CURRENT, '--to', PRIOR)).toMatchObject({
        code: 1, output: { status: 'blocked', stage: 'lock' },
      });
    } finally {
      await lock.release();
    }
    expect(await readCurrentPointer(releasesDir)).toEqual(before);
    expect(await rollback()).toMatchObject({ status: 'rolled_back' });
  }, CLI_TEST_TIMEOUT_MS);

  it('rejects an unrelated target, unexpected current ID and path traversal', async () => {
    await publishPair();
    const before = await readCurrentPointer(releasesDir);
    expect(await rollbackSnapshot({ dataDir, expectedCurrent: 'old-current', targetReleaseId: PRIOR })).toMatchObject({ status: 'blocked' });
    expect(await rollbackSnapshot({ dataDir, expectedCurrent: CURRENT, targetReleaseId: 'unrelated' })).toMatchObject({ status: 'blocked' });
    expect(await rollbackSnapshot({ dataDir, expectedCurrent: CURRENT, targetReleaseId: '../private' })).toMatchObject({ status: 'invalid', stage: 'arguments' });
    expect(await readCurrentPointer(releasesDir)).toEqual(before);
  });

  it.each(['wrong manifest ID', 'wrong manifest counts', 'corrupt manifest json', 'wrong schema version', 'wrong built_at metadata'])(
    'keeps the current pointer when verification finds %s',
    async (problem) => {
      await publishPair();
      const before = await readCurrentPointer(releasesDir);
      if (problem === 'wrong manifest ID') {
        await mutateDatabase(
          `UPDATE activist_radar.releases
           SET manifest_json = jsonb_set(manifest_json, '{releaseId}', '"wrong-id"'::jsonb)
           WHERE release_id = $1`,
          [PRIOR],
        );
      }
      if (problem === 'wrong manifest counts') {
        await mutateDatabase(
          `UPDATE activist_radar.releases
           SET manifest_json = jsonb_set(manifest_json, '{stats,filingCount}', '999'::jsonb)
           WHERE release_id = $1`,
          [PRIOR],
        );
      }
      if (problem === 'corrupt manifest json') {
        await mutateDatabase("UPDATE activist_radar.releases SET manifest_json = '{}'::jsonb WHERE release_id = $1", [PRIOR]);
      }
      if (problem === 'wrong schema version') {
        await mutateDatabase("UPDATE activist_radar.releases SET schema_version = 'wrong' WHERE release_id = $1", [PRIOR]);
      }
      if (problem === 'wrong built_at metadata') {
        await mutateDatabase("UPDATE activist_radar.releases SET built_at = '2099-01-01T00:00:00.000Z' WHERE release_id = $1", [PRIOR]);
      }
      expect(await rollback()).toMatchObject({ status: 'invalid', stage: 'verification' });
      expect(await readCurrentPointer(releasesDir)).toEqual(before);
    },
  );

  it.each([
    ['the overview headline column', 'ALTER TABLE activist_radar.overview_items DROP COLUMN headline'],
    ['the 13D exhibit detail table', 'DROP TABLE activist_radar.campaign_exhibits_13d'],
    ['the Form 4 cluster trade detail table', 'DROP TABLE activist_radar.form4_cluster_trades'],
    ['the 13F filing detail table', 'DROP TABLE activist_radar.form13f_filings'],
  ])('leaves the pointer unchanged if the prior snapshot lacks %s', async (_label, sql) => {
    await publishPair();
    // Hold one handle open so PGlite does not re-run CREATE TABLE IF NOT EXISTS on reopen.
    const handle = await openDatabase({ releasesDir });
    try {
      const before = await readCurrentPointer(releasesDir);
      await handle.withConnection((conn) => conn.exec(sql));
      expect(await rollback()).toMatchObject({ status: 'invalid', stage: 'verification' });
      expect(await readCurrentPointer(releasesDir)).toEqual(before);
    } finally {
      await handle.close();
    }
  });

  it('keeps the original pointer and hides internal DB errors if the pointer update fails', async () => {
    await publishPair();
    const before = await readCurrentPointer(releasesDir);
    await mutateDatabase(`
      CREATE OR REPLACE FUNCTION activist_radar.fail_pointer_update()
      RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'private database error';
      END;
      $$;
      CREATE TRIGGER fail_pointer_update_trg
        BEFORE UPDATE ON activist_radar.release_pointer
        FOR EACH ROW EXECUTE FUNCTION activist_radar.fail_pointer_update();
    `);
    const result = await rollback();
    expect(result).toMatchObject({ status: 'failed', stage: 'publication' });
    expect(JSON.stringify(result)).not.toContain('private database error');
    expect(await readCurrentPointer(releasesDir)).toEqual(before);

    await mutateDatabase('DROP TRIGGER fail_pointer_update_trg ON activist_radar.release_pointer');
    expect(await rollback()).toMatchObject({ status: 'rolled_back' });
  });
});
