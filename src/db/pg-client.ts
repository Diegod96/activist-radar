/**
 * Minimal Postgres database handle shared by both remote Supabase/Postgres (`pg.Pool`)
 * and offline/local embedded Postgres (`@electric-sql/pglite`).
 *
 * No ORM and no `SET search_path`: every query explicitly qualifies `activist_radar.<table>`,
 * and `pg` uses unnamed statements so connections work cleanly over Supavisor :6543.
 */
import { existsSync, rmSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { Pool, type PoolClient } from 'pg';
import type { PGlite } from '@electric-sql/pglite';

export const MIGRATIONS_DIR_URL = new URL('../../supabase/migrations/', import.meta.url);

export const PGLITE_DIR_NAME = 'pglite';

export interface SqlExecutor {
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<T[]>;
  exec(sql: string): Promise<void>;
}

export interface DatabaseHandle {
  readonly kind: 'pg' | 'pglite';
  withConnection<T>(run: (conn: SqlExecutor) => Promise<T>): Promise<T>;
  withReadTransaction<T>(run: (conn: SqlExecutor) => Promise<T>): Promise<T>;
  withWriteTransaction<T>(run: (conn: SqlExecutor) => Promise<T>): Promise<T>;
  ensureSchema(): Promise<void>;
  close(): Promise<void>;
}

export interface OpenDatabaseOptions {
  databaseUrl?: string;
  releasesDir?: string;
  maxConnections?: number;
}

let cachedMigrationSql: string | null = null;

async function loadMigrationSql(): Promise<string> {
  if (cachedMigrationSql === null) {
    const entries = (await readdir(MIGRATIONS_DIR_URL))
      .filter((name) => name.endsWith('.sql'))
      .sort();
    const parts = await Promise.all(entries.map((name) => readFile(new URL(name, MIGRATIONS_DIR_URL), 'utf8')));
    cachedMigrationSql = parts.join('\n\n');
  }
  return cachedMigrationSql;
}

export function sslConfigForDatabaseUrl(databaseUrl: string): false | { rejectUnauthorized: boolean } {
  try {
    const parsed = new URL(databaseUrl);
    const sslMode = parsed.searchParams.get('sslmode')?.toLowerCase();
    if (sslMode === 'disable') return false;
    if (sslMode === 'verify-full') return { rejectUnauthorized: true };
    const host = parsed.hostname.toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') {
      return false;
    }
    return { rejectUnauthorized: false };
  } catch {
    return /localhost|127\.0\.0\.1/.test(databaseUrl) ? false : { rejectUnauthorized: false };
  }
}

/**
 * Strips `sslmode=require|prefer|verify-ca` from the URI before passing it to `pg` so
 * `pg-connection-string` does not silently promote them to `verify-full` and reject
 * Supabase Supavisor's pooler certificate chain.
 */
export function pgConnectionConfig(databaseUrl: string): {
  connectionString: string;
  ssl: false | { rejectUnauthorized: boolean };
} {
  const ssl = sslConfigForDatabaseUrl(databaseUrl);
  try {
    const parsed = new URL(databaseUrl);
    const sslMode = parsed.searchParams.get('sslmode')?.toLowerCase();
    if (sslMode && sslMode !== 'disable' && sslMode !== 'verify-full') {
      parsed.searchParams.delete('sslmode');
      return { connectionString: parsed.toString(), ssl };
    }
  } catch {
    // Fall through with original string.
  }
  return { connectionString: databaseUrl, ssl };
}

export class RefreshDatabaseConfigError extends Error {
  override readonly name = 'RefreshDatabaseConfigError';
}

function isSupabaseHost(host: string): boolean {
  return /\.supabase\.(?:co|com)\.?$/i.test(host);
}

/**
 * True when `pg` would connect to `*.supabase.co` or `*.supabase.com`, whose plan limits do not apply
 * to other databases. Resolves the host as `pg` does: `host` parameter, decoded URL host, then PGHOST.
 */
export function isHostedSupabaseUrl(databaseUrl: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  const trimmed = databaseUrl?.trim();
  if (!trimmed) return false;
  let host: string | undefined;
  try {
    const url = new URL(trimmed);
    host = url.searchParams.getAll('host').at(-1) || decodeURIComponent(url.hostname);
  } catch {
    // `pg` accepts hostless userinfo forms such as `postgres://user:pass@/?host=...` that `URL` rejects.
    const queryStart = trimmed.indexOf('?');
    if (queryStart >= 0) {
      const queryHost = new URLSearchParams(trimmed.slice(queryStart + 1)).getAll('host').at(-1);
      if (queryHost) host = queryHost;
    }
  }
  return isSupabaseHost(host || env.PGHOST?.trim() || '');
}

/**
 * The connection refresh must use: `DIRECT_URL`, else a self-hosted `DATABASE_URL`, else undefined
 * (local PGlite). Session advisory locks do not hold over a transaction pooler, so only session
 * connections on :5432 are accepted. Errors never include the URL.
 */
export function resolveRefreshDatabaseUrl(env: NodeJS.ProcessEnv): string | undefined {
  const name = env.DIRECT_URL?.trim() ? 'DIRECT_URL' : 'DATABASE_URL';
  const databaseUrl = env[name]?.trim();
  if (!databaseUrl) return undefined;
  const reject = (problem: string): never => {
    throw new RefreshDatabaseConfigError(
      `${name} ${problem}. Refresh requires DIRECT_URL on the Supavisor session pooler (:5432) `
      + 'because session advisory locks fail on the transaction pooler (:6543).',
    );
  };
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    return reject('is not a valid Postgres URL');
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') return reject('is not a valid Postgres URL');
  // `pg` would take a missing host from PGHOST and decode an encoded one, hiding the real target.
  if (!url.hostname || url.hostname.includes('%')) return reject('must name its host explicitly, without percent-encoding');
  // `pg` lets these query parameters override the address checked below.
  if ([...url.searchParams.keys()].some((key) => ['host', 'port', 'pgbouncer'].includes(key.toLowerCase()))) {
    return reject('must not set host, port or pgbouncer as query parameters');
  }
  if (name === 'DATABASE_URL' && isSupabaseHost(url.hostname)) return reject('targets hosted Supabase but DIRECT_URL is not set');
  // `pg` takes a missing port from PGPORT.
  const port = url.port || env.PGPORT?.trim() || '5432';
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname.toLowerCase());
  if (port === '6543' || (port !== '5432' && !loopback)) return reject('must use port 5432');
  return databaseUrl;
}

export async function getDatabaseSizeBytes(conn: SqlExecutor): Promise<number> {
  const rows = await conn.query<{ bytes: number | string }>(
    'SELECT pg_database_size(current_database())::DOUBLE PRECISION AS bytes',
  );
  return Number(rows[0]?.bytes ?? 0);
}

function executorForPgClient(client: PoolClient): SqlExecutor {
  return {
    async query<T extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params?: unknown[],
    ): Promise<T[]> {
      const result = params && params.length > 0 ? await client.query(sql, params) : await client.query(sql);
      return result.rows as T[];
    },
    async exec(sql: string): Promise<void> {
      await client.query(sql);
    },
  };
}

function executorForPglite(db: PGlite): SqlExecutor {
  return {
    async query<T extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params?: unknown[],
    ): Promise<T[]> {
      const result = await db.query<T>(sql, params);
      return result.rows;
    },
    async exec(sql: string): Promise<void> {
      await db.exec(sql);
    },
  };
}

interface PgliteRegistryEntry {
  dbPromise: Promise<PGlite>;
  exec: Promise<SqlExecutor>;
  queue: Promise<void>;
  refs: number;
  schemaEnsured: boolean;
}

const pgliteRegistry = new Map<string, PgliteRegistryEntry>();
const SCHEMA_MARKER = '.activist-radar-schema-v3';
let templateDirPromise: Promise<string> | null = null;

/** Initializes one blank PGlite cluster + schema per process so fresh local dirs skip initdb. */
function getPgliteTemplateDir(): Promise<string> {
  if (!templateDirPromise) {
    templateDirPromise = (async () => {
      const dir = await mkdtemp(join(tmpdir(), 'ar-pglite-tpl-'));
      process.once('exit', () => {
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup of temp template directory on exit.
        }
      });
      const [{ PGlite: PGliteCtor }, sql] = await Promise.all([
        import('@electric-sql/pglite'),
        loadMigrationSql(),
      ]);
      const db = await PGliteCtor.create(dir);
      try {
        await db.exec(sql);
      } finally {
        await db.close();
      }
      await writeFile(join(dir, SCHEMA_MARKER), '1\n', 'utf8');
      return dir;
    })().catch((error: unknown) => {
      templateDirPromise = null;
      throw error;
    });
  }
  return templateDirPromise;
}

/**
 * Copies the template in parallel, which is several times faster than `fs.cp` for its ~1,000 files.
 * The root PG_VERSION marks a directory as initialized, so it lands last and atomically: an
 * interrupted copy is redone on the next open.
 */
export async function copyPgliteTemplate(templateDir: string, targetDir: string): Promise<void> {
  const entries = (await readdir(templateDir, { recursive: true, withFileTypes: true })).map((entry) => ({
    path: relative(templateDir, join(entry.parentPath, entry.name)),
    isDirectory: entry.isDirectory(),
  }));
  for (const { path, isDirectory } of entries) {
    if (isDirectory) await mkdir(join(targetDir, path), { recursive: true });
  }
  // Each copyFile opens and closes its files within one libuv thread, so the thread pool bounds open files.
  // Wait for every copy even after a failure, so none is still writing when the caller retries.
  const results = await Promise.allSettled(
    entries
      .filter(({ path, isDirectory }) => !isDirectory && path !== 'PG_VERSION')
      .map(({ path }) => copyFile(join(templateDir, path), join(targetDir, path))),
  );
  const failure = results.find((result) => result.status === 'rejected');
  if (failure) throw failure.reason;
  const pendingVersion = join(targetDir, 'PG_VERSION.tmp');
  await copyFile(join(templateDir, 'PG_VERSION'), pendingVersion);
  await rename(pendingVersion, join(targetDir, 'PG_VERSION'));
}

function runExclusive<T>(entry: PgliteRegistryEntry, task: (conn: SqlExecutor) => Promise<T>): Promise<T> {
  const next = entry.queue.then(async () => task(await entry.exec));
  entry.queue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

async function openPgliteRegistryEntry(releasesDir: string): Promise<{ key: string; entry: PgliteRegistryEntry }> {
  const pgliteDir = join(releasesDir, PGLITE_DIR_NAME);
  await mkdir(pgliteDir, { recursive: true });
  const key = await realpath(pgliteDir);

  let entry = pgliteRegistry.get(key);
  if (!entry) {
    const needsInit = !existsSync(join(key, 'PG_VERSION'));
    const hasSchemaMarker = !needsInit && existsSync(join(key, SCHEMA_MARKER));
    const dbPromise = (async () => {
      if (needsInit) {
        const templateDir = await getPgliteTemplateDir();
        await copyPgliteTemplate(templateDir, key);
      }
      const { PGlite: PGliteCtor } = await import('@electric-sql/pglite');
      return PGliteCtor.create(key);
    })();
    entry = {
      dbPromise,
      exec: dbPromise.then(executorForPglite),
      queue: Promise.resolve(),
      refs: 0,
      schemaEnsured: needsInit || hasSchemaMarker,
    };
    pgliteRegistry.set(key, entry);
  }
  entry.refs++;
  try {
    await entry.dbPromise;
    if (!entry.schemaEnsured) {
      const sql = await loadMigrationSql();
      await runExclusive(entry, async (conn) => {
        if (!entry!.schemaEnsured) {
          await conn.exec(sql);
          await writeFile(join(key, SCHEMA_MARKER), '1\n', 'utf8');
          entry!.schemaEnsured = true;
        }
      });
    }
    return { key, entry };
  } catch (error) {
    entry.refs--;
    if (entry.refs === 0) {
      pgliteRegistry.delete(key);
      const db = await entry.dbPromise.catch(() => null);
      await db?.close().catch(() => undefined);
    }
    throw error;
  }
}

export async function openDatabase(options: OpenDatabaseOptions): Promise<DatabaseHandle> {
  const databaseUrl = options.databaseUrl?.trim();
  if (databaseUrl) {
    const pool = new Pool({
      ...pgConnectionConfig(databaseUrl),
      max: options.maxConnections ?? 5,
    });
    pool.on('error', (error) => {
      console.error('[pg] idle pool client error', error);
    });
    let closed = false;
    const withConnection = async <T>(run: (conn: SqlExecutor) => Promise<T>): Promise<T> => {
      const client = await pool.connect();
      try {
        return await run(executorForPgClient(client));
      } finally {
        client.release();
      }
    };
    return {
      kind: 'pg',
      withConnection,
      async withReadTransaction<T>(run: (conn: SqlExecutor) => Promise<T>): Promise<T> {
        return withConnection(async (conn) => {
          await conn.exec('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
          try {
            const result = await run(conn);
            await conn.exec('COMMIT');
            return result;
          } catch (error) {
            await conn.exec('ROLLBACK').catch(() => undefined);
            throw error;
          }
        });
      },
      async withWriteTransaction<T>(run: (conn: SqlExecutor) => Promise<T>): Promise<T> {
        return withConnection(async (conn) => {
          await conn.exec('BEGIN');
          try {
            const result = await run(conn);
            await conn.exec('COMMIT');
            return result;
          } catch (error) {
            await conn.exec('ROLLBACK').catch(() => undefined);
            throw error;
          }
        });
      },
      async ensureSchema(): Promise<void> {
        const sql = await loadMigrationSql();
        await withConnection((conn) => conn.exec(sql));
      },
      async close(): Promise<void> {
        if (closed) return;
        closed = true;
        await pool.end();
      },
    };
  }

  if (!options.releasesDir) {
    throw new Error('openDatabase requires either databaseUrl or releasesDir');
  }
  const { key, entry } = await openPgliteRegistryEntry(options.releasesDir);
  let closed = false;

  return {
    kind: 'pglite',
    withConnection<T>(run: (conn: SqlExecutor) => Promise<T>): Promise<T> {
      if (closed) return Promise.reject(new Error('Database handle is closed'));
      return runExclusive(entry, run);
    },
    withReadTransaction<T>(run: (conn: SqlExecutor) => Promise<T>): Promise<T> {
      if (closed) return Promise.reject(new Error('Database handle is closed'));
      return runExclusive(entry, async (conn) => {
        await conn.exec('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
        try {
          const result = await run(conn);
          await conn.exec('COMMIT');
          return result;
        } catch (error) {
          await conn.exec('ROLLBACK').catch(() => undefined);
          throw error;
        }
      });
    },
    withWriteTransaction<T>(run: (conn: SqlExecutor) => Promise<T>): Promise<T> {
      if (closed) return Promise.reject(new Error('Database handle is closed'));
      return runExclusive(entry, async (conn) => {
        await conn.exec('BEGIN');
        try {
          const result = await run(conn);
          await conn.exec('COMMIT');
          return result;
        } catch (error) {
          await conn.exec('ROLLBACK').catch(() => undefined);
          throw error;
        }
      });
    },
    async ensureSchema(): Promise<void> {
      if (closed) throw new Error('Database handle is closed');
      const sql = await loadMigrationSql();
      await runExclusive(entry, async (conn) => {
        await conn.exec(sql);
        entry.schemaEnsured = true;
      });
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      entry.refs--;
      if (entry.refs === 0) {
        pgliteRegistry.delete(key);
        await entry.queue.catch(() => undefined);
        const db = await entry.dbPromise;
        await db.close();
      }
    },
  };
}
