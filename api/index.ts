/**
 * Vercel serverless entrypoint: lazily initializes a single SnapshotManager
 * backed by Supabase/Postgres (DATABASE_URL) and mounts the Hono API.
 */
import { Hono } from 'hono';
import { SnapshotManager } from '../src/db/snapshot-manager.ts';
import { createApp } from '../src/server/app.ts';

let initPromise: Promise<Hono> | null = null;

function getApiApp(): Promise<Hono> {
  if (!initPromise) {
    initPromise = (async () => {
      const manager = new SnapshotManager({
        databaseUrl: process.env.DATABASE_URL,
        restoreId: process.env.ACTIVIST_RESTORE_ID,
      });
      await manager.start().catch(async (error: unknown) => {
        // Every request starts again, so an attempt that fails must not keep its connections.
        await manager.close().catch(() => undefined);
        throw error;
      });
      const inner = new Hono();
      inner.route('/', createApp(manager));
      inner.all('/api/*', (c) => c.json({ error: 'not_found', message: 'Unknown API route.' }, 404));
      return inner;
    })().catch((error: unknown) => {
      initPromise = null;
      throw error;
    });
  }
  return initPromise;
}

const app = new Hono();

app.all('*', async (c) => {
  c.header('Cache-Control', 'no-store');
  if (!process.env.DATABASE_URL) {
    return c.json({ error: 'service_unavailable', message: 'DATABASE_URL is not configured.' }, 503);
  }
  let inner: Hono;
  try {
    inner = await getApiApp();
  } catch {
    // Not the error: it can name the database, its user or the restore ID.
    console.error('[api] failed to initialize SnapshotManager');
    return c.json({ error: 'service_unavailable', message: 'Database initialization failed.' }, 503);
  }
  return inner.fetch(c.req.raw);
});

export default app;
