import { cp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { runRefresh } from '../../src/cli/refresh.ts';
import { readCheckpoint } from '../../src/cli/refresh-state.ts';
import { readCurrentPointer, readReleaseManifest } from '../../src/db/builder.ts';
import { R2ObjectStore } from '../../src/storage/r2-sync.ts';
import { openDatabase } from '../../src/db/pg-client.ts';
import { rollbackSnapshot } from '../../src/db/refresh-operations.ts';
import { buildFilingDocumentUrl, buildFilingIndexUrl } from '../../src/sec/edgar-index.ts';
import {
  INDEX_Q4, ARCHIVE, SEED, FORM4_A, FORM4_B, form4Url, form4Row, index, initial13dRow, schedule13dXml, archive,
  fixture,
} from './helpers/refresh.ts';

/** `databaseUrl` runs use one in-memory PGlite behind the `pg` API, so remote mode stays offline. */
const remote = vi.hoisted(() => ({ db: null as null | import('@electric-sql/pglite').PGlite }));
vi.mock('pg', () => {
  const query = async (sql: string, params?: unknown[]) => {
    if (params?.length) return remote.db!.query(sql, params);
    return (await remote.db!.exec(sql)).at(-1) ?? { rows: [] };
  };
  class Client {
    on() { return this; }
    async connect() {}
    async end() {}
    query = query;
  }
  class Pool {
    on() { return this; }
    async connect() { return { query, release() {} }; }
    async end() {}
  }
  return { Client, Pool };
});
const REMOTE_URL = 'postgres://user:secret@pooler.example.test:5432/postgres';

describe('remote refresh runner', () => {
  it('starts on an empty disk, then continues on another runner given only the hydrated inputs', async () => {
    const { PGlite } = await import('@electric-sql/pglite');
    remote.db = await PGlite.create();
    try {
      const setup = await openDatabase({ databaseUrl: REMOTE_URL });
      await setup.ensureSchema();
      await setup.close();
      const f = await fixture();
      const runtime = { ...f.runtime, env: { ...f.runtime.env, DIRECT_URL: REMOTE_URL } };
      const runIn = (dir: string) => runRefresh(['--data-dir', dir, ...f.args.slice(2)], runtime);
      const dirA = join(f.dir, 'runner-a', 'data');
      const first = await runIn(dirA);
      expect(first).toMatchObject({ status: 'success', error: null });
      await expect(readdir(join(dirA, 'releases', 'pglite'))).rejects.toMatchObject({ code: 'ENOENT' });

      const dirB = join(f.dir, 'runner-b', 'data');
      f.requested.length = 0;
      expect(await runIn(dirB)).toMatchObject({
        status: 'failed', stage: 'config', releaseId: first.releaseId, error: expect.stringContaining('retained input'),
      });
      expect(f.requested).toEqual([]);

      await cp(join(dirA, 'raw'), join(dirB, 'raw'), { recursive: true });
      expect(await runIn(dirB)).toEqual(first);
      expect(f.requested.map(({ url }) => url)).toEqual([INDEX_Q4]);
      f.setToday('2026-11-17');
      const next = await runIn(dirB);
      expect(next.status).toBe('success');
      expect(next.releaseId).not.toBe(first.releaseId);
      expect(await readCheckpoint(join(dirB, 'elsewhere', next.releaseId!), { databaseUrl: REMOTE_URL }))
        .toMatchObject({ throughDate: '2026-11-16' });
    } finally {
      await remote.db.close();
      remote.db = null;
    }
  }, 15_000);

  it('rejects a transaction pooler URL before touching the disk, the database or the SEC', async () => {
    const f = await fixture();
    const result = await runRefresh(f.args, {
      ...f.runtime, env: { ...f.runtime.env, DATABASE_URL: REMOTE_URL.replace(':5432', ':6543') },
    });
    expect(result).toMatchObject({ status: 'failed', stage: 'config', error: expect.stringMatching(/DIRECT_URL.*:5432/) });
    expect(result.error).not.toContain('secret');
    expect(f.requested).toEqual([]);
    expect(await readdir(f.dir)).toEqual([]);
  });
});

describe('R2 object sync', () => {
  const INPUTS = 'activist-radar/inputs/sha256/';
  const RETRY_CACHE = 'activist-radar/retry-cache/extractions/';

  /** In-memory R2 behind `fetch`. `intercept` may answer a request first. */
  function fakeR2() {
    const objects = new Map<string, { body: Buffer; sha256: string }>();
    const requests: string[] = [];
    const r2 = {
      objects,
      requests,
      intercept: (async () => undefined) as (method: string, key: string) => Promise<Response | undefined>,
      count: (method: string, prefix = '') => requests.filter((request) => request.startsWith(`${method} ${prefix}`)).length,
      store: null as unknown as R2ObjectStore,
    };
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const key = url.pathname.split('/').slice(2).join('/');
      const method = init!.method!;
      requests.push(`${method} ${key}`);
      const intercepted = await r2.intercept(method, key);
      if (intercepted) return intercepted;
      if (method === 'PUT') {
        objects.set(key, { body: Buffer.from(init!.body as Uint8Array), sha256: new Headers(init!.headers).get('x-amz-meta-sha256')! });
        return new Response(null);
      }
      if (key === '') {
        const keys = [...objects.keys()].filter((name) => name.startsWith(url.searchParams.get('prefix')!));
        return new Response(`<ListBucketResult>${keys.map((name) => `<Contents><Key>${name}</Key></Contents>`).join('')}<IsTruncated>false</IsTruncated></ListBucketResult>`);
      }
      const object = objects.get(key);
      if (!object) return new Response(null, { status: 404 });
      return new Response(method === 'HEAD' ? null : new Uint8Array(object.body), {
        headers: { 'content-length': String(object.body.length), 'x-amz-meta-sha256': object.sha256 },
      });
    };
    r2.store = new R2ObjectStore({
      endpoint: 'https://r2.example.test', bucket: 'bucket', accessKeyId: 'id', secretAccessKey: 'key', prefix: 'activist-radar',
    }, { fetchImpl, maxAttempts: 2, retryBaseMs: 1 });
    return r2;
  }

  /** Runners that share only Postgres and R2. `runIn` takes a runner name, which gets its own empty disk. */
  async function withRunners(
    test: (context: {
      f: Awaited<ReturnType<typeof fixture>>;
      r2: ReturnType<typeof fakeR2>;
      dirOf: (name: string) => string;
      runIn: (name: string, flags?: string[], extra?: Partial<NonNullable<Parameters<typeof runRefresh>[1]>>) => ReturnType<typeof runRefresh>;
      currentId: () => Promise<string | null>;
      manifest: (releaseId: string) => Promise<NonNullable<Awaited<ReturnType<typeof readReleaseManifest>>>>;
    }) => Promise<void>,
  ): Promise<void> {
    const { PGlite } = await import('@electric-sql/pglite');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    remote.db = await PGlite.create();
    try {
      const setup = await openDatabase({ databaseUrl: REMOTE_URL });
      await setup.ensureSchema();
      await setup.close();
      const f = await fixture();
      const r2 = fakeR2();
      const dirOf = (name: string) => join(f.dir, name, 'data');
      const nowhere = join(f.dir, 'nowhere');
      await test({
        f, r2, dirOf,
        runIn: (name, flags = [], extra = {}) => runRefresh(['--data-dir', dirOf(name), ...f.args.slice(2), ...flags], {
          ...f.runtime, env: { ...f.runtime.env, DIRECT_URL: REMOTE_URL }, r2Store: r2.store, ...extra,
        }),
        currentId: async () => (await readCurrentPointer(nowhere, { databaseUrl: REMOTE_URL }))?.releaseId ?? null,
        manifest: async (releaseId) => (await readReleaseManifest(nowhere, releaseId, { databaseUrl: REMOTE_URL }))!,
      });
    } finally {
      await remote.db.close();
      remote.db = null;
      warn.mockRestore();
    }
  }

  const addLateForm4 = (f: Awaited<ReturnType<typeof fixture>>) => {
    f.routes.set(INDEX_Q4, index(initial13dRow, form4Row(FORM4_A), form4Row(FORM4_B)));
    f.setToday('2026-11-17');
  };

  it('publishes from an empty disk, then continues on another empty disk from Postgres and R2 alone', async () => {
    await withRunners(async ({ f, r2, dirOf, runIn, currentId, manifest }) => {
      const pointersDuringUpload: Array<string | null> = [];
      r2.intercept = async (method) => {
        if (method === 'PUT') pointersDuringUpload.push(await currentId());
        return undefined;
      };
      const first = await runIn('runner-a');
      expect(first).toMatchObject({ status: 'success', error: null });
      const day1 = (await manifest(first.releaseId!)).inputs;
      expect([...r2.objects.keys()].sort()).toEqual([...new Set(day1.map(({ sha256 }) => INPUTS + sha256))].sort());
      expect(new Set(pointersDuringUpload)).toEqual(new Set([null]));

      await rm(dirOf('runner-a'), { recursive: true });
      addLateForm4(f);
      f.requested.length = 0;
      r2.requests.length = 0;
      pointersDuringUpload.length = 0;
      const second = await runIn('runner-b');
      expect(second).toMatchObject({ status: 'success', error: null });
      expect(second.releaseId).not.toBe(first.releaseId);
      expect(f.requested.map(({ url }) => url)).toEqual([INDEX_Q4, form4Url(FORM4_B)]);
      expect(await currentId()).toBe(second.releaseId);

      const day2 = (await manifest(second.releaseId!)).inputs;
      expect(day2).toEqual(expect.arrayContaining(day1));
      const added = day2.filter(({ path }) => !day1.some((input) => input.path === path));
      expect(added.map(({ path }) => path)).toEqual([expect.stringMatching(/^raw\/form4\/form4-daily-/)]);
      expect(r2.count('GET', INPUTS)).toBe(day1.length);
      expect(r2.requests.filter((request) => request.startsWith('PUT '))).toEqual(added.map(({ sha256 }) => `PUT ${INPUTS}${sha256}`));
      expect(pointersDuringUpload).toEqual([first.releaseId]);
      for (const { sha256, bytes } of day2) expect(r2.objects.get(INPUTS + sha256)?.body).toHaveLength(bytes);
    });
  }, 15_000);

  it('keeps the pointer on the last release when an upload fails, and publishes once R2 recovers', async () => {
    await withRunners(async ({ f, r2, dirOf, runIn, currentId }) => {
      const first = await runIn('runner-a');
      expect(first.status).toBe('success');
      const objects = new Set(r2.objects.keys());

      addLateForm4(f);
      r2.intercept = async (method) => (method === 'PUT' ? new Response(null, { status: 500 }) : undefined);
      expect(await runIn('runner-b')).toMatchObject({
        status: 'failed', stage: 'build', releaseId: first.releaseId, error: expect.stringContaining('upload release inputs to R2'),
      });
      expect(await currentId()).toBe(first.releaseId);
      expect((await remote.db!.query('SELECT release_id FROM activist_radar.releases')).rows).toEqual([{ release_id: first.releaseId }]);
      expect(new Set(r2.objects.keys())).toEqual(objects);
      expect(await readdir(join(dirOf('runner-b'), 'raw', 'form4'))).toHaveLength(1);

      r2.intercept = async () => undefined;
      const retried = await runIn('runner-c');
      expect(retried).toMatchObject({ status: 'success', error: null });
      expect(await currentId()).toBe(retried.releaseId);
      expect(retried.releaseId).not.toBe(first.releaseId);
      expect(r2.objects.size).toBe(objects.size + 1);
    });
  }, 15_000);

  it('restores validated extractions on a new runner after a budget stop, and pays only for the rest', async () => {
    await withRunners(async ({ f, r2, runIn, currentId, manifest }) => {
      const accession = '0001517137-26-000004';
      f.routes.set(INDEX_Q4, index(initial13dRow, `1517137|Seed|SCHEDULE 13D|2026-11-13|edgar/data/1517137/${accession}.txt`));
      f.routes.set(buildFilingIndexUrl(SEED, accession), 'Accepted</div><div class="info">2026-11-13 16:31:00');
      f.routes.set(buildFilingDocumentUrl(SEED, accession, 'primary_doc.xml'), schedule13dXml.replace('320193', '320194'));
      const newInvoker = () => vi.fn(async ({ user }: { user: string }) => ({
        parsedOutput: { catalysts: [{ catalystType: 'other_stated_plan', actionStance: 'proposing', summary: 'Stated plan.', paragraphIds: [/^\[([^\]]+)\] /m.exec(user)?.[1]] }] },
        refusalReason: null,
      }));
      const flags = ['--extract', '--max-campaigns', '1'];

      const invokerA = newInvoker();
      expect(await runIn('runner-a', flags, { modelInvoker: invokerA })).toMatchObject({
        status: 'failed', stage: 'extract', releaseId: null, error: expect.stringContaining('budget'),
      });
      expect(invokerA).toHaveBeenCalledOnce();
      expect([...r2.objects.keys()]).toEqual([expect.stringContaining(RETRY_CACHE)]);

      const invokerB = newInvoker();
      const published = await runIn('runner-b', flags, { modelInvoker: invokerB });
      expect(published).toMatchObject({ status: 'success', error: null });
      expect(invokerB).toHaveBeenCalledOnce();
      expect(invokerB.mock.calls[0]![0].user).not.toBe(invokerA.mock.calls[0]![0].user);
      expect(await currentId()).toBe(published.releaseId);
      const sidecars = (await manifest(published.releaseId!)).inputs.filter(({ kind }) => kind === 'extraction');
      expect(sidecars).toHaveLength(2);
      for (const { sha256 } of sidecars) expect(r2.objects.has(INPUTS + sha256)).toBe(true);

      // An unchanged follow-up run with --extract does not re-upload already-published extractions to retry-cache.
      r2.requests.length = 0;
      const invokerC = newInvoker();
      expect(await runIn('runner-c', flags, { modelInvoker: invokerC })).toMatchObject({
        status: 'success', releaseId: published.releaseId,
      });
      expect(invokerC).not.toHaveBeenCalled();
      expect(r2.requests.filter((req) => req.startsWith('PUT ') && req.includes(RETRY_CACHE))).toEqual([]);
    });
  }, 15_000);

  it('fails at config before contacting the SEC when a retained input is missing from or corrupt in R2', async () => {
    await withRunners(async ({ f, r2, runIn, currentId, manifest }) => {
      const first = await runIn('runner-a');
      const [input] = (await manifest(first.releaseId!)).inputs;
      const key = INPUTS + input!.sha256;
      const object = r2.objects.get(key)!;
      f.requested.length = 0;
      for (const damage of [
        () => r2.objects.delete(key),
        () => r2.objects.set(key, { ...object, body: Buffer.from('corrupt') }),
      ]) {
        damage();
        expect(await runIn('runner-b')).toMatchObject({
          status: 'failed', stage: 'config', releaseId: first.releaseId, error: 'Could not hydrate retained release inputs from R2.',
        });
      }
      expect(f.requested).toEqual([]);
      expect(await currentId()).toBe(first.releaseId);
    });
  }, 15_000);

  it('uploads retained local inputs (including displaced rollback targets) when a release published without R2 moves to it', async () => {
    await withRunners(async ({ f, r2, runIn, manifest, dirOf }) => {
      const local = await runIn('runner-a', [], { r2Store: undefined });
      expect(local.status).toBe('success');
      expect(r2.requests).toEqual([]);
      const priorManifest = await manifest(local.releaseId!);
      // Replace the 13F archive during migration to R2, then roll back and verify an empty runner can hydrate the prior archive.
      f.setToday('2026-11-23');
      f.routes.set(ARCHIVE, archive('Updated Seed Capital'));
      const migrated = await runIn('runner-a');
      expect(migrated.status).toBe('success');
      for (const { sha256 } of (await manifest(migrated.releaseId!)).inputs) expect(r2.objects.has(INPUTS + sha256)).toBe(true);
      for (const { sha256 } of priorManifest.inputs) expect(r2.objects.has(INPUTS + sha256)).toBe(true);
      expect(await rollbackSnapshot({
        dataDir: dirOf('runner-a'),
        databaseUrl: REMOTE_URL,
        expectedCurrent: migrated.releaseId!,
        targetReleaseId: local.releaseId!,
      })).toMatchObject({ status: 'rolled_back', releaseId: local.releaseId });
      f.routes.set(ARCHIVE, archive());
      expect(await runIn('runner-b')).toMatchObject({ status: 'success' });
    });
  }, 15_000);

  it('rejects partial R2 configuration before touching the disk or the SEC, without printing values', async () => {
    const f = await fixture();
    const result = await runRefresh(f.args, {
      ...f.runtime, env: { ...f.runtime.env, R2_BUCKET: 'private-bucket', R2_SECRET_ACCESS_KEY: 'very-secret-value' },
    });
    expect(result).toMatchObject({
      status: 'failed', stage: 'config', releaseId: null, error: expect.stringMatching(/R2_ACCESS_KEY_ID.*R2_ENDPOINT or R2_ACCOUNT_ID/),
    });
    expect(JSON.stringify(result)).not.toMatch(/very-secret-value|private-bucket/);
    expect(f.requested).toEqual([]);
    expect(await readdir(f.dir)).toEqual([]);
  });
});
