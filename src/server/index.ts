/**
 * Node entrypoint: serves the API from the current published snapshot and, after
 * `pnpm build:web`, the analyst UI from dist/web/ on the same port.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { buildSampleDemoRelease } from '../cli/export-demo.ts';
import { SnapshotManager } from '../db/snapshot-manager.ts';
import { createApp } from './app.ts';

const SHUTDOWN_GRACE_MS = 5_000;

/**
 * Opt-in (ACTIVIST_BOOTSTRAP_SAMPLE=true): seeds the sample fixture release before
 * any release or live input files exist.
 */
export async function maybeBootstrapSampleRelease(dataDir: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  if (env.ACTIVIST_BOOTSTRAP_SAMPLE !== 'true') return false;
  const databaseUrl = env.DIRECT_URL || env.DATABASE_URL || undefined;
  if (!(await buildSampleDemoRelease(dataDir, undefined, { databaseUrl }))) return false;
  console.log(`[server] no release found; bootstrapped sample release in ${path.resolve(dataDir)}`);
  return true;
}

async function main(): Promise<void> {
  const host = process.env.HOST || '127.0.0.1';
  const port = Number.parseInt(process.env.PORT || '3001', 10);
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) throw new Error(`Invalid PORT: ${process.env.PORT}`);
  const dataDir = process.env.ACTIVIST_DATA_DIR || 'data';
  const releasesDir = path.resolve(dataDir, 'releases');

  const snapshotManager = new SnapshotManager({
    releasesDir,
    databaseUrl: process.env.DATABASE_URL || undefined,
    restoreId: process.env.ACTIVIST_RESTORE_ID,
  });
  await maybeBootstrapSampleRelease(dataDir);
  await snapshotManager.start();

  const root = new Hono();
  root.route('/', createApp(snapshotManager));
  root.all('/api/*', (c) => c.json({ error: 'not_found', message: 'Unknown API route.' }, 404));

  const webDir = path.resolve('dist/web');
  const indexHtml = path.join(webDir, 'index.html');
  if (existsSync(indexHtml)) {
    root.use('/*', serveStatic({ root: webDir }));
    // SPA fallback: client-side routes (/campaigns, /clusters, ...) load the app shell.
    root.get('*', serveStatic({ path: indexHtml }));
  }

  const server = serve({ fetch: root.fetch, hostname: host, port }, (info) => {
    console.log(`[server] listening on http://${host}:${info.port} (releases: ${releasesDir})`);
  });

  let shuttingDown = false;
  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[server] ${signal} received, shutting down`);
    const force = setTimeout(() => {
      if ('closeAllConnections' in server) server.closeAllConnections();
    }, SHUTDOWN_GRACE_MS);
    force.unref();
    try {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
      await snapshotManager.close();
      process.exit(0);
    } catch (err) {
      console.error('[server] shutdown failed', err);
      process.exit(1);
    }
  };
  process.once('SIGINT', (signal) => void shutdown(signal));
  process.once('SIGTERM', (signal) => void shutdown(signal));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => {
    console.error('[server] failed to start', err);
    process.exit(1);
  });
}
