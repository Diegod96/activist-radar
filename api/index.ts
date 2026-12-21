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
      const manager = new SnapshotManager({ databaseUrl: process.env.DATABASE_URL });
      await manager.start();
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
  if (!process.env.DATABASE_URL) {
    return c.json({ error: 'service_unavailable', message: 'DATABASE_URL is not configured.' }, 503);
  }
  let inner: Hono;
  try {
    inner = await getApiApp();
  } catch (error) {
    console.error('[api] failed to initialize SnapshotManager', error);
    return c.json({ error: 'service_unavailable', message: 'Database initialization failed.' }, 503);
  }
  return inner.fetch(c.req.raw);
});

export default app;
