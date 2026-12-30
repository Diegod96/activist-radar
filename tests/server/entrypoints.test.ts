/** `ACTIVIST_RESTORE_ID` through the real Vercel and Node entrypoints. Only an absent setting may read the legacy pair. */
import { fileURLToPath } from 'node:url';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createWorld, RESTORE_ID, WORLD_TIMEOUT_MS } from '../restore/world.ts';

type Fetch = (request: Request) => Response | Promise<Response>;
const harness = vi.hoisted(() => ({ releasesDir: '', managers: [] as { close(): Promise<void> }[], serve: (_fetch: unknown) => {}, failure: undefined as Error | undefined }));

// The real reader and its validation, on the test's embedded database.
vi.mock('../../src/db/snapshot-manager.ts', async (importActual) => {
  const { SnapshotManager } = await importActual<typeof import('../../src/db/snapshot-manager.ts')>();
  return { SnapshotManager: class extends SnapshotManager {
    constructor(options: ConstructorParameters<typeof SnapshotManager>[0]) {
      if (harness.failure) throw harness.failure;
      super({ ...options, databaseUrl: undefined, releasesDir: harness.releasesDir });
      harness.managers.push(this);
    }
  } };
});
vi.mock('@hono/node-server', () => ({ serve: ({ fetch }: { fetch: unknown }) => { harness.serve(fetch); } }));

let loads = 0;
/** A new copy of the entrypoint, because each one starts only once. */
const load = (path: string) => import(/* @vite-ignore */ `${path}?load=${++loads}`);

/** Null when the entrypoint refuses to start. */
const ENTRYPOINTS: Record<string, () => Promise<Fetch | null>> = {
  async 'api/index.ts'() {
    const { default: app } = await load('../../api/index.ts');
    const { status, ...res } = await app.request('/api/health').then(async (r: Response) => {
      expect(r.headers.get('cache-control')).toBe('no-store');
      return { status: r.status, body: await r.json() };
    });
    if (status === 200) return app.fetch;
    expect({ status, ...res }).toEqual({ status: 503, body: { error: 'service_unavailable', message: 'Database initialization failed.' } });
    return null;
  },
  async 'src/server/index.ts'() {
    const path = '../../src/server/index.ts';
    const [argv1] = process.argv.splice(1, 1, fileURLToPath(new URL(path, import.meta.url)));
    vi.spyOn(process, 'once').mockReturnValue(process);
    try {
      return await new Promise<Fetch | null>((resolve, reject) => {
        harness.serve = (fetch) => resolve(fetch as Fetch);
        vi.spyOn(process, 'exit').mockImplementation(((code: number) => { expect(code).toBe(1); resolve(null); }) as never);
        load(path).catch(reject);
      });
    } finally {
      process.argv.splice(1, 1, argv1!);
    }
  },
};

it.each(Object.keys(ENTRYPOINTS))('%s reads the legacy pair only when the restore ID is absent', async (entrypoint) => {
  const w = await createWorld();
  onTestFinished(async () => { await Promise.all(harness.managers.splice(0).map((manager) => manager.close())); });
  harness.releasesDir = w.target.releasesDir;
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.stubEnv('DATABASE_URL', 'postgres://unused.invalid/db');
  vi.stubEnv('ACTIVIST_BOOTSTRAP_SAMPLE', undefined);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const start = (restoreId: string | undefined) => {
    vi.stubEnv('ACTIVIST_RESTORE_ID', restoreId);
    return ENTRYPOINTS[entrypoint]!();
  };
  const current = async (fetch: Fetch | null) => {
    const res = await fetch!(new Request('http://local/api/releases/current'));
    return { status: res.status, ...await res.json() as object };
  };

  // The legacy pair is readable now, so a fallback would show it.
  expect(await current(await start(undefined))).toMatchObject({ status: 200, releaseId: 'fixture-a', servedSequence: null });
  for (const restoreId of ['', ' ', 'nope']) expect(await start(restoreId), JSON.stringify(restoreId)).toBeNull();
  const guest = await start(RESTORE_ID);
  expect(await current(guest)).toMatchObject({ status: 503, error: 'no_release_published' });
  await w.admit();
  expect(await current(guest)).toMatchObject({ status: 200, releaseId: 'fixture-a', servedSequence: 0 });

  const answer = async (path: string) => {
    const res = await guest!(new Request(`http://local/api/${path}`));
    expect(res.headers.get('cache-control'), path).toBe('no-store');
    return { status: res.status, ...await res.json() as object };
  };
  expect(await answer('overview')).toMatchObject({ status: 200, releaseId: 'fixture-a' });
  expect(await answer('overview?releaseId=never-existed')).toMatchObject({ status: 409, error: 'release_evicted' });
  expect(await answer('releases/by-id/never-existed')).toMatchObject({ status: 404, error: 'release_not_found' });
  // The history drill is not mounted.
  expect(await answer('releases/history')).toMatchObject({ status: 404, error: 'not_found' });
  await w.query('SELECT activist_radar.publication_close_reads()');
  expect(await answer('overview')).toMatchObject({ status: 503, error: 'no_release_published' });
}, WORLD_TIMEOUT_MS);

it('api/index.ts forbids storing its own 503s, and logs nothing about why it could not start', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  onTestFinished(() => { vi.unstubAllEnvs(); harness.failure = undefined; });
  vi.stubEnv('ACTIVIST_RESTORE_ID', undefined);
  const health = async () => {
    const { default: app } = await load('../../api/index.ts');
    const res: Response = await app.request('/api/health');
    return { status: res.status, cache: res.headers.get('cache-control'), body: await res.json() };
  };
  const refused = (message: string) => ({ status: 503, cache: 'no-store', body: { error: 'service_unavailable', message } });
  vi.stubEnv('DATABASE_URL', undefined);
  expect(await health()).toEqual(refused('DATABASE_URL is not configured.'));
  expect(error).not.toHaveBeenCalled();
  vi.stubEnv('DATABASE_URL', 'postgres://private-user@private.invalid/db');
  harness.failure = Object.assign(new Error('private-message'), { name: 'private-name', code: 'private-code', host: 'private.invalid' });
  expect(await health()).toEqual(refused('Database initialization failed.'));
  expect(error.mock.calls).toEqual([['[api] failed to initialize SnapshotManager']]);
});

it('api/index.ts leaves no connection open when it could not start, and tries again at the next request', async () => {
  const { SnapshotManager } = await import('../../src/db/snapshot-manager.ts');
  const start = vi.spyOn(SnapshotManager.prototype, 'start').mockRejectedValue(new Error('This database lacks a migration'));
  const close = vi.spyOn(SnapshotManager.prototype, 'close').mockRejectedValue(new Error('The connection is gone'));
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  onTestFinished(() => { start.mockRestore(); close.mockRestore(); vi.unstubAllEnvs(); });
  vi.stubEnv('DATABASE_URL', 'postgres://unused.invalid/db');
  vi.stubEnv('ACTIVIST_RESTORE_ID', undefined);
  const { default: app } = await load('../../api/index.ts');
  for (const times of [1, 2]) {
    expect((await app.request('/api/health')).status).toBe(503);
    expect([start.mock.calls.length, close.mock.calls.length]).toEqual([times, times]);
  }
});
