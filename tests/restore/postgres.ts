/**
 * A disposable PostgreSQL 17 for postgres.test.ts. The container has no network and publishes no port. Setup runs `psql`
 * inside it, and `pg` talks to it through `docker exec`, so nothing here can reach a database on this machine. It starts only
 * on a local Docker daemon.
 */
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, symlink } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Duplex } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { buildRelease } from '../../src/db/builder.ts';
import { openDatabase } from '../../src/db/pg-client.ts';
import { fixtureBuild, writeFixtureFiles } from './fixture.ts';
import { RESTORE_ID } from './world.ts';

const IMAGE = 'postgres:17-alpine';
/** The container stops, and is removed, after this long even if the test process was killed. */
const LIFETIME_SECONDS = 900;
/** Commits only P and A, before any baseline is admitted. Each test copies it. */
const TEMPLATE = 'ar_fixture_template';
/** The template before the permissions migration, when the local schema marker was v4. */
export const V4 = 'ar_fixture_v4';
/** The template as the migrations left it, before the role setup. */
export const MIGRATED = 'ar_fixture_migrated';

export const ROLES = ['guest', 'refresh', 'publisher', 'writer', 'restorer', 'cleanup', 'monitor', 'dispatcher'] as const;
/** The two logins of the site's own database. 20261224000000_site_access.sql has their rules. */
export const SITE_LOGINS = ['activist_radar_reader', 'activist_radar_writer'] as const;
/** The login of the health check. Only docs/publication.md creates it. */
const MONITOR = 'activist_monitor';
export type Role = typeof ROLES[number] | typeof SITE_LOGINS[number] | typeof MONITOR | 'owner' | 'anon' | 'authenticated';
/** As the database names it. Supabase chose the first two. */
export const roleName = (role: Role) => (/^(anon|authenticated|activist_.*)$/.test(role) ? role : `ar_${role}`);

export const LOGINS = ['owner', 'anon', 'authenticated', ...ROLES] as const;
const newPassword = () => randomBytes(16).toString('hex');
const passwords = Object.fromEntries([...LOGINS, ...SITE_LOGINS, MONITOR].map((role) => [role, newPassword()])) as Record<Role, string>;

/** The daemon this environment selects. Reading it contacts no daemon. Anything but a Unix socket could be another machine. */
export function localDockerEndpoint(env: NodeJS.ProcessEnv = process.env): string {
  const { status, stdout, stderr } = spawnSync('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], { encoding: 'utf8', env });
  if (status !== 0) throw new Error(`Could not read the Docker endpoint: ${stderr}`);
  const endpoint = stdout.trim();
  if (!/^unix:\/\/\/\S+$/.test(endpoint)) throw new Error('This test only runs on a local Docker daemon (unix://)');
  return endpoint;
}

/** Set once by `startPostgres`. Every later command uses this daemon and this container, whatever the environment says. */
let endpoint: string;
let container: string | undefined;
const inContainer = (...command: string[]) => ['--host', endpoint, 'exec', '-i', container!, ...command];
let databases = 0;

/** What `pg` uses in place of a socket. It always leads to the container, whatever host a URL names. */
export function tunnel(): Duplex {
  const child = spawn('docker', inContainer('nc', '127.0.0.1', '5432'), { stdio: ['pipe', 'pipe', 'ignore'] });
  const socket = Duplex.from({ readable: child.stdout, writable: child.stdin });
  const ignore = () => socket;
  return Object.assign(socket, {
    setNoDelay: ignore, setKeepAlive: ignore, ref: ignore, unref: ignore,
    connect: () => { setImmediate(() => socket.emit('connect')); return socket; },
  });
}

/** Runs SQL as the superuser, for setup and for killing sessions. */
export function admin(sql: string, database = 'postgres'): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile('docker', inContainer('psql', '-U', 'postgres', '-d', database, '-qAt', '-v', 'ON_ERROR_STOP=1'),
      (error, stdout) => { if (error) reject(error); else resolve(stdout.trim()); });
    child.stdin!.end(sql);
  });
}

export const urlFor = (role: Role, database: string) => `postgres://${roleName(role)}:${passwords[role]}@localhost:1/${database}`;

/** Removes only the container that `startPostgres` created. */
const remove = () => {
  if (container) spawnSync('docker', ['--host', endpoint, 'rm', '--force', '--volumes', container], { stdio: 'ignore' });
  container = undefined;
};

/** The same database on a port of this machine, for a command that runs as its own process. Close it at the end. */
export async function servePostgres() {
  const server = createServer((socket) => {
    const database = tunnel();
    const end = () => { socket.destroy(); database.destroy(); };
    for (const side of [socket, database]) side.on('error', end).on('close', end);
    socket.pipe(database).pipe(socket);
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const { port } = server.address() as AddressInfo;
  return {
    urlFor: (role: Role, database: string) => urlFor(role, database).replace('@localhost:1/', `@127.0.0.1:${port}/`),
    close: () => new Promise((resolve) => { server.close(resolve); }),
  };
}

export async function stopPostgres(): Promise<void> {
  process.off('exit', remove);
  remove();
}

export async function startPostgres(): Promise<void> {
  endpoint = localDockerEndpoint();
  const run = spawnSync('docker', ['--host', endpoint, 'run', '--detach', '--rm', '--pull=never', '--network=none',
    '--name', `ar-permissions-${process.pid}-${randomBytes(4).toString('hex')}`,
    '--tmpfs', '/var/lib/postgresql/data', '--env', 'POSTGRES_PASSWORD', '--env', 'POSTGRES_INITDB_ARGS=--auth-host=scram-sha-256',
    '--entrypoint', 'timeout', IMAGE, String(LIFETIME_SECONDS), 'docker-entrypoint.sh', 'postgres', '-c', 'fsync=off'],
  { encoding: 'utf8', env: { ...process.env, POSTGRES_PASSWORD: newPassword() } });
  if (run.status !== 0) throw new Error(`Could not start ${IMAGE}: ${run.stderr}`);
  container = run.stdout.trim();
  process.once('exit', remove);
  // The entrypoint first starts a temporary server that does not listen on TCP.
  for (let attempt = 0; spawnSync('docker', inContainer('pg_isready', '-q', '-h', '127.0.0.1')).status !== 0; attempt++) {
    if (attempt === 150) throw new Error('PostgreSQL did not start');
    await sleep(200);
  }

  await admin([...LOGINS, ...SITE_LOGINS].map((role) => `CREATE ROLE ${roleName(role)} LOGIN PASSWORD '${passwords[role]}';`).join('\n'));
  await createOpenDatabase(TEMPLATE);

  const databaseUrl = urlFor('owner', TEMPLATE);
  const dataDir = await mkdtemp(join(tmpdir(), 'ar-postgres-'));
  let db = await openDatabase({ databaseUrl });
  try {
    for (const name of await migrationNames()) if (name < '20261229') await applyMigration(name, TEMPLATE);
    for (const name of ['p', 'a'] as const) {
      await writeFixtureFiles(dataDir, name);
      await buildRelease({ ...fixtureBuild(dataDir, name), databaseUrl });
    }
    await db.close();
    await admin(`CREATE DATABASE ${V4} TEMPLATE ${TEMPLATE} OWNER ar_owner;`);
    // Twice, because every migration must be repeatable.
    await migrate(TEMPLATE);
    await migrate(TEMPLATE);
    await admin(`CREATE DATABASE ${MIGRATED} TEMPLATE ${TEMPLATE} OWNER ar_owner;`);
    db = await openDatabase({ databaseUrl });
    const roles = await readFile(new URL('postgres-roles.sql', import.meta.url), 'utf8');
    await db.withWriteTransaction((conn) => conn.exec(roles));
  } finally {
    await db.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}

/** An empty database whose schema, and every table and function added to it, starts out open to everyone. */
export async function createOpenDatabase(name: string): Promise<void> {
  const everyone = ['PUBLIC', ...LOGINS.filter((role) => role !== 'owner').map(roleName)].join(', ');
  await admin(`CREATE DATABASE ${name} OWNER ar_owner;`);
  await admin(`CREATE SCHEMA activist_radar AUTHORIZATION ar_owner;
    GRANT ALL ON SCHEMA activist_radar TO PUBLIC, anon, authenticated;
    ${['', 'IN SCHEMA activist_radar'].flatMap((scope) => ['TABLES', 'FUNCTIONS'].map((kind) =>
    `ALTER DEFAULT PRIVILEGES FOR ROLE ar_owner ${scope} GRANT ALL ON ${kind} TO ${everyone};`)).join('\n')}`, name);
}

const MIGRATIONS = new URL('../../supabase/migrations/', import.meta.url);
export const migrationNames = async () => (await readdir(MIGRATIONS)).sort();

/** Runs one migration as the owner. */
export async function applyMigration(name: string, database: string): Promise<void> {
  const db = await openDatabase({ databaseUrl: urlFor('owner', database) });
  const sql = await readFile(new URL(name, MIGRATIONS), 'utf8');
  await db.withConnection((conn) => conn.exec(sql)).finally(() => db.close());
}

/** The rules of the site's own database on December 29, 2026, as its catalog showed them, for the tables it had. The owner runs them. */
export const siteRules = (tables: string[]) => `
  GRANT USAGE ON SCHEMA activist_radar TO activist_radar_reader, activist_radar_writer;
  GRANT SELECT ON ALL TABLES IN SCHEMA activist_radar TO activist_radar_reader;
  GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA activist_radar TO activist_radar_writer;
  ALTER DEFAULT PRIVILEGES IN SCHEMA activist_radar GRANT SELECT ON TABLES TO activist_radar_reader;
  ALTER DEFAULT PRIVILEGES IN SCHEMA activist_radar GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO activist_radar_writer;
  CREATE POLICY refresh_checkpoint_writer ON activist_radar.release_checkpoints TO activist_radar_writer USING (TRUE) WITH CHECK (TRUE);
  CREATE POLICY refresh_poison_writer ON activist_radar.refresh_poison_filings TO activist_radar_writer USING (TRUE) WITH CHECK (TRUE);
  ${tables.filter((table) => !['release_checkpoints', 'refresh_poison_filings'].includes(table)).map((table) => `
    CREATE POLICY activist_radar_reader_select ON activist_radar.${table} FOR SELECT TO activist_radar_reader USING (TRUE);
    CREATE POLICY activist_radar_writer_all ON activist_radar.${table} TO activist_radar_writer USING (TRUE) WITH CHECK (TRUE);`).join('')}`;

/** The site's database as it was on December 29, 2026, before the access migration and the two after it, with P and A in it. */
export async function createSiteDatabase(): Promise<string> {
  const name = `ar_fixture_${++databases}`;
  await admin(`CREATE DATABASE ${name} OWNER ar_owner;`);
  for (const migration of await migrationNames()) if (migration < '20261224') await applyMigration(migration, name);
  const tables = (await admin("SELECT relname FROM pg_class WHERE relnamespace = 'activist_radar'::REGNAMESPACE AND relkind = 'r'", name)).split('\n');
  await admin(`SET ROLE ar_owner; ${siteRules(tables)}`, name);
  execFileSync('docker', inContainer('sh', '-c', `pg_dump -U postgres --data-only --disable-triggers ${tables.map((table) => `-t activist_radar.${table}`).join(' ')} ${TEMPLATE} | psql -U postgres -d ${name} -q -v ON_ERROR_STOP=1`));
  return name;
}

const manual = (name: string) => readFile(new URL(`../../docs/${name}.md`, import.meta.url), 'utf8');
/** The first block of commands in this language under a heading of a manual. */
const commands = (text: string, heading: string, language: 'sql' | 'sh') => new RegExp(`^#+ ${heading}$[^]*?\\n *\`\`\`${language}\\n([^]*?)\`\`\``, 'm').exec(text)![1]!;
/** What the refresh login still needs before it can prepare a release. No migration grants it. */
export const REFRESH_RIGHTS = commands(await manual('permissions'), 'Let the refresh prepare a release', 'sql');

/**
 * An empty database in a new project, set up with nothing but the commands in the manuals. The logins belong to the whole
 * server here, so those of the lost project first get another name, `lost_...`. They keep their password and rights there.
 */
export async function createDatabaseFromManual(): Promise<string> {
  const name = `ar_fixture_${++databases}`;
  const text = await manual('publication');
  await admin(`${SITE_LOGINS.map((role) => `ALTER ROLE ${role} RENAME TO lost_${role};`).join('\n')} CREATE DATABASE ${name} OWNER ar_owner;`);
  const placeholders = { READER_PASSWORD: passwords.activist_radar_reader, WRITER_PASSWORD: passwords.activist_radar_writer, MONITOR_PASSWORD: passwords[MONITOR] };
  await admin(Object.entries(placeholders).reduce((sql, [word, password]) => sql.replace(word, password), commands(text, 'Restore', 'sql')), name);
  execFileSync('docker', inContainer('sh', '-c', 'mkdir -p /tmp/app && tar -x -C /tmp/app'), { input: execFileSync('tar', ['-c', '-C', fileURLToPath(new URL('../../', import.meta.url)), 'supabase/migrations']) });
  // Inside of the container this address needs no password.
  execFileSync('docker', inContainer('sh', '-c', `cd /tmp/app; NEW_DIRECT_URL='postgres:///${name}?user=ar_owner'; ${commands(text, 'Restore', 'sh')}`));
  await admin(`SET ROLE ar_owner; ${REFRESH_RIGHTS} ${commands(await manual('refresh'), 'Schedule on GitHub Actions', 'sql')}`, name);
  return name;
}

/** A copy of a database, taken and put back with the commands in docs/publication.md. */
export async function copyDatabase(from: string, to: string): Promise<void> {
  const [, dump, restore] = /^pg_dump (.+) --file=\S+ "\$DIRECT_URL"\npg_restore (.+) --dbname="\$NEW_DIRECT_URL" \S+$/m.exec(await manual('publication'))!;
  await admin(`CREATE DATABASE ${to} OWNER ar_owner;`);
  execFileSync('docker', inContainer('sh', '-c', `pg_dump ${dump} -U ar_owner -d ${from} > /tmp/${to}.dump && pg_restore ${restore} -U ar_owner -d ${to} /tmp/${to}.dump`));
}

/** The app as it was before protected publication, from this repository's own history. Removed when the process ends. */
export async function previousVersion() {
  const dir = await mkdtemp(join(tmpdir(), 'ar-previous-version-'));
  process.once('exit', () => { rmSync(dir, { recursive: true, force: true }); });
  const root = fileURLToPath(new URL('../../', import.meta.url));
  execFileSync('tar', ['-x', '-C', dir], { input: execFileSync('git', ['archive', 'dc275f1', 'src', 'package.json'], { cwd: root, maxBuffer: 2 ** 28 }) });
  await symlink(join(root, 'node_modules'), join(dir, 'node_modules'));
  const load = <T>(path: string) => import(/* @vite-ignore */ join(dir, 'src', path)) as Promise<T>;
  return {
    ...await load<Pick<typeof import('../../src/server/app.ts'), 'createApp'>>('server/app.ts'),
    ...await load<Pick<typeof import('../../src/db/snapshot-manager.ts'), 'SnapshotManager'>>('db/snapshot-manager.ts'),
    ...await load<Pick<typeof import('../../src/db/builder.ts'), 'buildRelease'>>('db/builder.ts'),
    ...await load<Pick<typeof import('../../src/db/refresh-operations.ts'), 'checkRefresh' | 'rollbackSnapshot' | 'writeRefreshStatus'>>('db/refresh-operations.ts'),
    ...await load<Pick<typeof import('../../src/cli/refresh.ts'), 'runRefresh'>>('cli/refresh.ts'),
  };
}

/** Runs every migration as the owner. */
export async function migrate(database: string): Promise<void> {
  const db = await openDatabase({ databaseUrl: urlFor('owner', database) });
  await db.ensureSchema().finally(() => db.close());
}

/** A new database with P and A committed, and every role's grants unless it starts `from` an earlier state. Removed with the container. */
export async function createPostgresDatabase(from = TEMPLATE): Promise<string> {
  const name = `ar_fixture_${++databases}`;
  await admin(`CREATE DATABASE ${name} TEMPLATE ${from} OWNER ar_owner;
    ALTER ROLE ar_guest IN DATABASE ${name} SET activist_radar.restore_id = '${RESTORE_ID}';`);
  return name;
}
