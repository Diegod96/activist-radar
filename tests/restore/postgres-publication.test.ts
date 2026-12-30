/**
 * The rehearsal of docs/publication.md: the real command as its own process, on a disposable PostgreSQL 17 and a local
 * stand-in for the two buckets. It starts from the site's database as it was on December 29, 2026.
 * Opt in with `pnpm test:postgres:publication`. It has the needs of `pnpm test:postgres`. See docs/permissions.md.
 */
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, describe, it, onTestFinished, vi } from 'vitest';
import { runRefresh } from '../../src/cli/refresh.ts';
import { checkRefresh } from '../../src/db/refresh-operations.ts';
import { SnapshotManager } from '../../src/db/snapshot-manager.ts';
import { createApp } from '../../src/server/app.ts';
import { sha256String } from '../../src/shared/hash.ts';
import { R2ObjectStore } from '../../src/storage/r2-sync.ts';
import { fixture as refreshFixture, form4Row, FORM4_A, index, INDEX_Q4 } from '../cli/helpers/refresh.ts';
import { CONFIG, FakeR2, serveBuckets } from '../storage/fake-r2.ts';
import { fixtureFiles, writeFixtureFiles } from './fixture.ts';
import {
  admin, applyMigration, copyDatabase, createDatabaseFromManual, createSiteDatabase, previousVersion, REFRESH_RIGHTS, servePostgres, startPostgres, stopPostgres, tunnel, urlFor, type Role,
} from './postgres.ts';
import { frozenRoutes, RESTORE_ID } from './world.ts';

vi.mock('pg', async (importOriginal) => {
  const pg = await importOriginal<typeof import('pg')>();
  return {
    ...pg,
    Client: class extends pg.Client { constructor(config: object) { super({ ...config, stream: tunnel }); } },
    Pool: class extends pg.Pool { constructor(config: object) { super({ ...config, stream: tunnel }); } },
  };
});

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const NEW_RESTORE_ID = 'c'.repeat(32);
const JOURNAL = 'activist-radar/journal/';
const RECEIPT = 'activist-radar/journal-receipt.json';
const PROTECTION = ['20261228000000_publication_protocol.sql', '20261229000000_schema_permissions.sql'];

/** The site's database, two buckets, and everyone who works with them. */
async function createSite() {
  let database = await createSiteDatabase();
  const [bucket, receipts] = [new FakeR2(), new FakeR2('receipt-bucket')];
  for (const name of ['p', 'a'] as const) for (const content of fixtureFiles(name).values()) bucket.objects.set(`activist-radar/inputs/sha256/${sha256String(content)}`, Buffer.from(content));
  const [server, postgres] = [await serveBuckets(bucket, receipts), await servePostgres()];
  onTestFinished(async () => { await server.close(); await postgres.close(); });
  const signingKey = generateKeyPairSync('ed25519').privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');
  const f = await refreshFixture();
  // Its refreshes go on from fixture A, so with the seed list and the dates of that release.
  await writeFixtureFiles(f.dir, 'p');
  f.routes.set(INDEX_Q4, index(form4Row(FORM4_A).replace('2026-11-13', '2026-12-22')));
  let [day, runners, restoreId] = [22, 0, RESTORE_ID];
  /** What the site was deployed with. Nothing until protection is on. */
  let deployed: string | undefined;
  let printed = '';

  /** Starts the command file as an operator would, with nothing in its environment but its settings. */
  function start(args: string[], { inDatabase = database, withRestoreId = restoreId } = {}) {
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli/publication.ts', ...args, '--data-dir', join(f.dir, `operator-${++runners}`)], {
      cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
        DIRECT_URL: postgres.urlFor('owner', inDatabase), R2_ENDPOINT: server.endpoint, R2_BUCKET: bucket.bucket, R2_RECEIPT_BUCKET: receipts.bucket,
        R2_ACCESS_KEY_ID: CONFIG.accessKeyId, R2_SECRET_ACCESS_KEY: CONFIG.secretAccessKey,
        ACTIVIST_RESTORE_ID: withRestoreId, ACTIVIST_PUBLICATION_ENVIRONMENT: 'rehearsal', ACTIVIST_JOURNAL_PRIVATE_KEY: signingKey,
      },
    });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += String(chunk); });
    const done = new Promise<{ code: number | null; output: string }>((resolve) => {
      child.on('close', (code) => { printed += output; resolve({ code, output }); });
    });
    return { child, done };
  }

  const site = {
    bucket, receipts, start,
    get database() { return database; },
    deploy() { deployed = restoreId; },
    run: (...args: string[]) => start(args).done,
    async does(...args: string[]) {
      const result = await start(args).done;
      expect(result, args.join(' ')).toMatchObject({ code: 0 });
      return result.output;
    },
    /** Kills the process when it is about to store this object, then waits until PostgreSQL has let go of its locks. */
    async killedBefore(key: string, ...args: string[]) {
      const { child, done } = start(args);
      for (const each of [bucket, receipts]) {
        each.intercept = (request) => {
          if (request.method !== 'PUT' || request.key !== key) return undefined;
          child.kill('SIGKILL');
          return new Promise(() => undefined);
        };
      }
      expect((await done).code, 'was killed').toBeNull();
      for (const each of [bucket, receipts]) each.intercept = () => undefined;
      await site.sessionsEnd();
    },
    async sessionsEnd(name = database) {
      for (let attempt = 0; await admin(`SELECT count(*) FROM pg_stat_activity WHERE datname = '${name}'`) !== '0'; attempt++) {
        if (attempt === 100) throw new Error('A session is still open');
        await sleep(100);
      }
    },
    /** A real refresh as the site's own login, on an empty disk and on the next day. */
    async refresh(run: typeof runRefresh = runRefresh) {
      f.setToday(`2026-12-${++day}`);
      return run(['--data-dir', join(f.dir, `runner-${++runners}`), '--seed-file', join(f.dir, 'config/seed-activists.json')], {
        ...f.runtime, env: { ...f.runtime.env, DIRECT_URL: urlFor('activist_radar_writer', database) }, r2Store: new R2ObjectStore(CONFIG, { fetchImpl: bucket.fetch }),
      });
    },
    async refreshed(run?: typeof runRefresh) {
      const result = await site.refresh(run);
      expect(result).toMatchObject({ status: 'success', error: null });
      return result.prepared ?? result.releaseId!;
    },
    /** Once protection is on, the refresh login may not ask what guests can read. The monitor's own login may: see postgres.test.ts. */
    check: (login: Role = deployed === undefined ? 'activist_radar_writer' : 'owner') => checkRefresh({ dataDir: f.dir, databaseUrl: urlFor(login, database), restoreId: deployed, now: f.runtime.now() }),
    /** The release every page of the site is about, read with the site's own login. Null when no page answers. */
    async guests(options: { withRestoreId?: string; inDatabase?: string; ofLostProject?: boolean; version?: { createApp: typeof createApp; SnapshotManager: typeof SnapshotManager } } = {}) {
      const { createApp: app, SnapshotManager: Manager } = options.version ?? { createApp, SnapshotManager };
      const manager = new Manager({ releasesDir: f.releases, databaseUrl: urlFor('activist_radar_reader', options.inDatabase ?? database).replace('//', options.ofLostProject ? '//lost_' : '//'), restoreId: options.withRestoreId ?? deployed });
      try {
        const server = app(manager);
        const pages = [...new Set(frozenRoutes('a').map(([path]) => path))];
        const get = async (path: string) => {
          const response = await server.request(path);
          return { path, status: response.status, body: await response.json() as { releaseId?: string } };
        };
        const { status, body: { releaseId } } = await get('/api/releases/current');
        // Another release has other campaigns and managers, so a detail page may be unknown there. None may fail.
        for (const path of pages) {
          const page = await get(path);
          if (status !== 200) expect(page).toMatchObject({ path, status: 503 });
          else if (/^\/api\/(overview|campaigns|clusters|overlap)\?/.test(path)) expect(page).toMatchObject({ path, status: 200, body: { releaseId } });
          else expect([200, 404], path).toContain(page.status);
        }
        return status === 200 ? releaseId! : null;
      } finally {
        await manager.close();
      }
    },
    query: (sql: string) => admin(sql, database),
    /** Another copy of the database, as the manual says to take and restore it. */
    async copy() {
      await site.sessionsEnd();
      const name = `${database}_copy_${++runners}`;
      await copyDatabase(database, name);
      return name;
    },
    async replaceWith(copy: string, newRestoreId: string) {
      await site.sessionsEnd();
      await admin(`DROP DATABASE ${database};`);
      [database, restoreId] = [copy, newRestoreId];
    },
    /** Goes on in an empty database of a new project. Returns the one that it leaves behind. */
    async startOver(newRestoreId: string) {
      const lost = database;
      [database, restoreId] = [await createDatabaseFromManual(), newRestoreId];
      return lost;
    },
    /** Show-state has nothing to say but these codes, and that the refreshes of this rehearsal, whose calendar is fixed, are days ago. */
    async expectSettled(current: string, previous = '', codes: string[] = []) {
      const { output } = await site.run('show-state');
      expect(output).toContain(`Guests see: ${current}. Before it: ${previous}`);
      const [attention, ...others] = output.split('\n').filter((line) => /^(Attention|Unfinished)/.test(line));
      expect(others).toEqual([]);
      const found = /^Attention: Checks that did not pass: ([a-z, -]+)\. docs/.exec(attention!)![1]!.split(', ');
      expect(found.filter((code) => code !== 'refresh-overdue' && code !== 'coverage-behind')).toEqual(codes);
    },
    expectNoSecrets() {
      for (const secret of [signingKey, CONFIG.secretAccessKey, CONFIG.accessKeyId, 'postgres://', 'X-Amz', /:\/\/[^\s/]*:[^\s/]*@/]) expect(printed).not.toMatch(secret);
    },
  };
  return site;
}
type Site = Awaited<ReturnType<typeof createSite>>;

/** The three migrations, each followed by the site's own two logins. Leaves two releases of real refreshes. */
async function migrated(): Promise<Site> {
  const site = await createSite();
  const old = await previousVersion();
  expect(await site.guests({ version: old })).toBe('fixture-a');
  await applyMigration('20261224000000_site_access.sql', site.database);
  expect(await site.guests({ version: old })).toBe('fixture-a');
  const first = await site.refreshed(old.runRefresh);
  expect(await site.guests({ version: old })).toBe(first);
  for (const migration of PROTECTION) {
    await applyMigration(migration, site.database);
    const next = await site.refreshed();
    expect(await site.guests(), migration).toBe(next);
    expect(await site.check(), migration).toMatchObject({ status: 'healthy', releaseId: next });
  }
  return site;
}

describe.runIf(process.env.ACTIVIST_TEST_POSTGRES_PUBLICATION === '1')('the publication command on PostgreSQL 17', () => {
  beforeAll(startPostgres, 180_000);
  afterAll(stopPostgres);

  it('goes from the site as it is today to a restored database, through every action and an interruption', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const site = await migrated();
    const live = (await site.guests())!;

    const before = await site.run('show-state');
    expect(before.output).toMatch(new RegExp(`Protection: off\\.\\nGuests see: ${live}`));
    expect(before.output).toContain(`pnpm publication turn-on --release ${live}`);
    expect(await site.run('turn-on')).toMatchObject({ code: 2, output: expect.stringContaining('Nothing was changed') });
    await site.killedBefore(`${JOURNAL}00000002.json`, 'turn-on', '--release', live); // The baseline is in, the reads are closed.
    expect(await site.run('show-state')).toMatchObject({ code: 1, output: expect.stringContaining(`Reads are closed. Open them: pnpm publication turn-on --release ${live}`) });
    await site.does('turn-on', '--release', live);
    expect(await site.guests()).toBeNull(); // Until the site is deployed with the restore ID.
    site.deploy();
    expect(await site.guests()).toBe(live);
    expect(await site.guests({ withRestoreId: NEW_RESTORE_ID })).toBeNull();

    // What still has to be granted: without it a refresh is refused, and changes nothing.
    expect(await site.refresh()).toMatchObject({ status: 'failed', error: expect.stringContaining('docs/permissions.md') });
    expect(await site.run('show-state')).toMatchObject({ code: 1, output: expect.stringContaining('may not use: committed_pointer, publication_control, publication_slot, release_denials, served_pointer') });
    await site.query(REFRESH_RIGHTS);
    expect(await site.check()).toMatchObject({ status: 'healthy', releaseId: live });
    await site.expectSettled(live);

    const second = await site.refreshed();
    expect(await site.guests()).toBe(live);
    expect((await site.run('show-state')).output).toContain(`pnpm publication publish --release ${second}`);
    await site.killedBefore(`${JOURNAL}00000004.json`, 'publish', '--release', second); // Written to the database, and not shown.
    expect(await site.guests()).toBe(live);
    expect(await site.run('show-state')).toMatchObject({ code: 1, output: expect.stringMatching(new RegExp(`Unfinished: publish for ${second} \\(committed\\)[^]*pnpm publication publish --release ${second}`)) });
    expect(await site.does('publish', '--release', second)).toContain('Finishing the interrupted action.');
    expect(await site.guests()).toBe(second);
    expect(await site.check()).toMatchObject({ status: 'healthy', releaseId: second });

    const older = await site.copy();
    await site.does('go-back', '--release', live);
    expect(await site.guests()).toBe(live);
    await site.expectSettled(live, 'none', ['refresh-displaced']); // The last refresh made another one.
    const backup = await site.copy();

    await site.does('withdraw', '--release', live, '--reason', 'wrong numbers');
    expect(await site.guests()).toBeNull();
    expect((await site.check()).status).not.toBe('healthy');
    expect(await site.run('show-state')).toMatchObject({ code: 1, output: expect.stringMatching(/Withdrawn: .*wrong numbers[^]*none to go back to/) });

    // The database is lost. The copy is from before the withdrawal, and gets it back from the bucket.
    await site.replaceWith(backup, NEW_RESTORE_ID);
    expect(await site.run('show-state')).toMatchObject({ code: 1, output: expect.stringContaining(`pnpm publication restore --release ${live}`) });
    await site.does('restore', '--release', live);
    site.deploy();
    expect([await site.guests(), await site.guests({ withRestoreId: RESTORE_ID })]).toEqual([null, null]);
    expect(await site.run('show-state')).toMatchObject({ code: 1, output: expect.stringContaining('wrong numbers') });

    const third = await site.refreshed();
    await site.does('publish', '--release', third);
    expect(await site.guests()).toBe(third);
    expect(await site.check()).toMatchObject({ status: 'healthy', releaseId: third });
    await site.expectSettled(third, 'none');

    // A copy from before the last publication lacks its rows. It stays closed, and the site is untouched.
    const refused = await site.start(['restore', '--release', second], { inDatabase: older, withRestoreId: 'd'.repeat(32) }).done;
    expect(refused).toMatchObject({ code: 1, output: expect.stringMatching(/older than journal generation[^]*Guests see: nothing/) });
    expect([await site.guests(), await site.guests({ inDatabase: older, withRestoreId: 'd'.repeat(32) })]).toEqual([third, null]);

    // Lost again, and this time without a copy. An empty database gets everything back from the bucket.
    const rows = (inDatabase: string) => admin("SELECT string_agg(release_id || ' ' || activist_radar.release_rows_sha256(release_id), ', ' ORDER BY release_id) FROM activist_radar.releases", inDatabase);
    const entries = () => [...site.bucket.objects.keys()].filter((key) => key.startsWith(JOURNAL)).length;
    const lost = await site.startOver('e'.repeat(32));
    // The old site still reads its database with its own login, so what it does not show later is closed there.
    expect(await site.guests({ inDatabase: lost, withRestoreId: NEW_RESTORE_ID, ofLostProject: true })).toBe(third);
    expect(await site.run('restore')).toMatchObject({ code: 2, output: expect.stringContaining(`as the site "rehearsal" was after entry ${entries()} of its journal`) });
    await site.killedBefore(`${JOURNAL}${String(entries() + 1).padStart(8, '0')}.json`, 'restore', '--release', third); // All is rebuilt, and closed.
    expect(await site.guests({ withRestoreId: 'e'.repeat(32) })).toBeNull();
    await site.does('restore', '--release', third);
    site.deploy();
    expect([await site.guests(), await rows(site.database)]).toEqual([third, await rows(lost)]);
    expect(await site.check('activist_monitor')).toMatchObject({ status: 'missing' }); // Until the next refresh.
    expect((await site.run('show-state')).output).toContain('wrong numbers');
    const fourth = await site.refreshed();
    await site.does('publish', '--release', fourth);
    expect(await site.guests()).toBe(fourth);
    expect(await site.check('activist_monitor')).toMatchObject({ status: 'healthy', releaseId: fourth });
    // On this day the refresh looks at an archive again that the fixture does not have.
    await site.expectSettled(fourth, third, ['refresh-warnings', 'archives-deferred']);
    const journaled = entries();
    expect(await site.start(['withdraw', '--release', third, '--reason', 'late'], { inDatabase: lost, withRestoreId: NEW_RESTORE_ID }).done).toMatchObject({ code: 1 });
    expect([entries(), await site.guests(), await site.guests({ inDatabase: lost, withRestoreId: NEW_RESTORE_ID, ofLostProject: true })]).toEqual([journaled, fourth, null]);
    site.expectNoSecrets();
  }, 600_000);

  it('lets one of two operators win, in one database and in two copies of it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const site = await migrated();
    const live = (await site.guests())!;
    const both = async (...runs: Array<Promise<{ code: number | null; output: string }>>) => {
      const results = (await Promise.all(runs)).sort((a, b) => a.code! - b.code!);
      expect(results.map(({ code }) => code), JSON.stringify(results)).toEqual([0, 1]);
      return results[1]!.output;
    };
    const entries = () => [...site.bucket.objects.keys()].filter((key) => key.startsWith(JOURNAL)).length;

    expect(await both(site.run('turn-on', '--release', live), site.run('turn-on', '--release', live))).toMatch(/Someone else is publishing|already on/);
    site.deploy();
    expect([await site.guests(), entries()]).toEqual([live, 2]);
    await site.query(REFRESH_RIGHTS);
    const next = await site.refreshed();
    // The winner holds its first request until the other one has stopped, so the two really overlap.
    let other: Promise<{ code: number | null; output: string }> | undefined;
    site.bucket.intercept = async (request) => {
      if (request.key === `${JOURNAL}00000003.json` && request.method === 'PUT') await (other ??= site.run('publish', '--release', next));
      return undefined;
    };
    expect(await site.does('publish', '--release', next)).toContain(`Done: published ${next}`);
    expect(await other).toMatchObject({ code: 1, output: expect.stringMatching(/Stopped\. Someone else is publishing/) });
    site.bucket.intercept = () => undefined;
    expect([await site.guests(), entries()]).toEqual([next, 4]);

    // Two people restore two copies. Only the bucket is common to both, and its conditional write picks one.
    const copies = [await site.copy(), await site.copy()];
    const ids = ['d'.repeat(32), 'e'.repeat(32)];
    let waiting: Array<() => void> = [];
    site.bucket.intercept = (request) => (request.key === `${JOURNAL}00000005.json` && request.method === 'PUT' ? new Promise((resolve) => {
      waiting.push(() => resolve(undefined));
      if (waiting.length === 2) { waiting.forEach((go) => go()); waiting = []; }
    }) : undefined);
    expect(await both(...copies.map((inDatabase, i) => site.start(['restore', '--release', next], { inDatabase, withRestoreId: ids[i]! }).done)))
      .toMatch(/Someone else published at the same moment/);
    site.bucket.intercept = () => undefined;
    const seen = await Promise.all(copies.map((inDatabase, i) => site.guests({ inDatabase, withRestoreId: ids[i]! })));
    expect(seen.filter(Boolean)).toEqual([next]);
    expect([site.receipts.objects.has(RECEIPT), entries()]).toEqual([true, 5]);
    site.expectNoSecrets();
  }, 600_000);

  it('changes nothing with an action or a refresh that goes on after its lock was lost', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const site = await migrated();
    const live = (await site.guests())!;
    await site.does('turn-on', '--release', live);
    site.deploy();
    await site.query(REFRESH_RIGHTS);
    const previous = await site.query('SELECT previous_release_id FROM activist_radar.served_pointer');
    const next = await site.refreshed();
    /** Holds the first such request of `run`, ends the sessions that hold these locks, and lets it go on after `meanwhile`. */
    const overtaken = async <T>(run: () => Promise<T>, method: string, key: string, locks: string[], meanwhile: () => Promise<void>) => {
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      let arrived!: (arrived: true) => void;
      const reached = new Promise<true>((resolve) => { arrived = resolve; });
      site.bucket.intercept = async (request) => {
        if (request.method !== method || request.key !== key) return undefined;
        site.bucket.intercept = () => undefined;
        arrived(true);
        await held;
        return undefined;
      };
      const running = run();
      try {
        expect(await Promise.race([reached, running.then(() => false)])).toBe(true);
        const names = locks.map((name) => `(hashtext('activist_radar:${name}')::BIGINT & 4294967295)::OID`).join(', ');
        expect(await site.query(`SELECT pg_terminate_backend(l.pid, 5000) FROM pg_locks l JOIN pg_stat_activity a USING (pid)
          WHERE l.locktype = 'advisory' AND l.granted AND a.datname = current_database() AND l.objid IN (${names})`)).toBe(locks.map(() => 't').join('\n'));
        await meanwhile();
      } finally {
        release();
      }
      return running;
    };

    const stale = await overtaken(() => site.run('go-back', '--release', previous), 'GET', `${JOURNAL}00000001.json`, ['publication'],
      () => site.killedBefore(`${JOURNAL}00000004.json`, 'publish', '--release', next));
    expect(stale).toMatchObject({ code: 1, output: expect.stringContaining('Another action started in the meantime') });
    expect([await site.guests(), await site.query('SELECT state FROM activist_radar.publication_slot')]).toEqual([live, 'committed']);
    await site.does('publish', '--release', next);
    expect(await site.guests()).toBe(next);

    // It writes the candidate when its sessions end. No other refresh starts before that write is over, so none is overwritten.
    const candidate = 'activist-radar/candidate.json';
    const named = () => (JSON.parse(site.bucket.objects.get(candidate)!.toString()) as { releaseId: string }).releaseId;
    vi.resetModules();
    const { runRefresh: other } = await import('../../src/cli/refresh.ts');
    const older = await overtaken(() => site.refresh(), 'PUT', candidate, ['refresh', 'build'], async () => {
      expect(await site.refresh(other)).toMatchObject({ status: 'skipped', stage: 'lock' });
    });
    expect(named()).toBe(older.prepared);
    const newest = await site.refreshed(other);
    expect(named()).toBe(newest);
    await site.does('publish', '--release', newest);
    expect(await site.guests()).toBe(newest);
    site.expectNoSecrets();
  }, 600_000);
});
