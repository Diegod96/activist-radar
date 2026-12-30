/** The operator's command against an in-memory PostgreSQL and a local stand-in for the bucket. The same command runs as its own process in tests/restore/postgres-publication.test.ts. */
import { generateKeyPairSync } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { appVersion, runPublication } from '../../src/cli/publication.ts';
import { runRefresh } from '../../src/cli/refresh.ts';
import { buildRelease } from '../../src/db/builder.ts';
import { acquireBuildLock } from '../../src/db/lock.ts';
import { openDatabase } from '../../src/db/pg-client.ts';
import { checkRefresh } from '../../src/db/refresh-operations.ts';
import { canonicalJson, sha256String } from '../../src/shared/hash.ts';
import { fixtureBuild, fixtureFiles, writeFixtureFiles } from '../restore/fixture.ts';
import { FakeR2, serveBuckets } from '../storage/fake-r2.ts';
import { fixture, form4Row, FORM4_A, FORM4_B, index, INDEX_Q4, initial13dRow } from './helpers/refresh.ts';

const remote = vi.hoisted(() => ({ db: null as null | PGlite, locks: new Set<{ ended: boolean }>() }));
vi.mock('pg', () => {
  const query = async (sql: string, params?: unknown[]) => {
    if (params?.length) return remote.db!.query(sql, params);
    return (await remote.db!.exec(sql)).at(-1) ?? { rows: [] };
  };
  class Client {
    ended = false;
    on() { return this; }
    async connect() { remote.locks.add(this); }
    async end() { remote.locks.delete(this); }
    async query(sql: string, params?: unknown[]) {
      if (this.ended) throw new Error('Client has encountered a connection error and is not queryable');
      return query(sql, params);
    }
  }
  class Pool {
    on() { return this; }
    async connect() { return { query, release() {} }; }
    async end() {}
  }
  return { Client, Pool };
});

const DATABASE_URL = 'postgres://owner:db-secret@pooler.example.test:5432/postgres';
const newKey = () => generateKeyPairSync('ed25519').privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');
const RESTORE_ID = 'a'.repeat(32);
const JOURNAL = 'activist-radar/journal/';
const RECEIPT = 'activist-radar/journal-receipt.json';

/** A site that two refreshes have published to, before protection is on. */
async function createSite() {
  const { PGlite } = await import('@electric-sql/pglite');
  const db = remote.db = await PGlite.create();
  const [bucket, receipts] = [new FakeR2(), new FakeR2('receipt-bucket')];
  const server = await serveBuckets(bucket, receipts);
  onTestFinished(async () => { await server.close(); await db.close(); remote.db = null; });
  const setup = await openDatabase({ databaseUrl: DATABASE_URL });
  await setup.ensureSchema();
  await setup.close();

  const f = await fixture();
  const env: NodeJS.ProcessEnv = {
    ...f.runtime.env, DIRECT_URL: DATABASE_URL, R2_ENDPOINT: server.endpoint, R2_BUCKET: bucket.bucket, R2_ACCESS_KEY_ID: 'bucket-key-id', R2_SECRET_ACCESS_KEY: 'bucket-secret',
    R2_RECEIPT_BUCKET: receipts.bucket, ACTIVIST_RESTORE_ID: RESTORE_ID, ACTIVIST_PUBLICATION_ENVIRONMENT: 'rehearsal', ACTIVIST_JOURNAL_PRIVATE_KEY: newKey(),
  };
  let runners = 0;
  const printed: string[] = [];
  for (const stream of ['log', 'error', 'warn'] as const) vi.spyOn(console, stream).mockImplementation((...args) => { printed.push(args.join(' ')); });
  const query = async <T>(sql: string) => (await db.query<T>(sql)).rows;
  const site = {
    env, bucket, receipts, printed, query, f,
    /** Each runs on an empty disk, like a hosted runner. */
    refresh: () => runRefresh(['--data-dir', join(f.dir, `runner-${++runners}`), ...f.args.slice(2)], { ...f.runtime, env }),
    async run(args: string, changes: NodeJS.ProcessEnv = {}) {
      const from = printed.length;
      const code = await runPublication([...args.match(/"[^"]*"|\S+/g)!.map((arg) => arg.replaceAll('"', '')), '--data-dir', join(f.dir, `runner-${++runners}`)], { ...env, ...changes });
      return { code, output: printed.slice(from).join('\n') };
    },
    async guests() {
      const rows = await query<{ slot: string; release_id: string }>(`SELECT slot, release_id FROM activist_radar.guest_releases('${RESTORE_ID}')
        UNION ALL SELECT slot, release_id FROM activist_radar.unprotected_legacy_releases ORDER BY slot`);
      return rows.map((row) => row.release_id);
    },
    frozen: async () => (await query<{ frozen_reason: string | null }>('SELECT frozen_reason FROM activist_radar.publication_control'))[0]!.frozen_reason,
    check: () => checkRefresh({ dataDir: f.dir, databaseUrl: DATABASE_URL, restoreId: RESTORE_ID, now: f.runtime.now() }),
    /** Every later request is refused from the first one that matches, as when the process or its network dies there. */
    dieAt(method: string, key: string) {
      let dead = false;
      for (const each of [bucket, receipts]) {
        each.intercept = (request) => {
          dead ||= request.method === method && request.key.startsWith(key);
          return dead ? new Response(null, { status: 403 }) : undefined;
        };
      }
    },
    revive() { for (const each of [bucket, receipts]) each.intercept = () => undefined; },
    /** Another day with another filing, so the refresh has something new. */
    nextDay(day: string) {
      f.setToday(day);
      f.routes.set(INDEX_Q4, index(initial13dRow, form4Row(FORM4_A), form4Row(FORM4_B)));
    },
  };
  const first = (await site.refresh()).releaseId!;
  site.nextDay('2026-11-17');
  const second = (await site.refresh()).releaseId!;
  expect(await site.guests()).toEqual([second, first]);
  return { ...site, first, second };
}

type Site = Awaited<ReturnType<typeof createSite>>;
let site: Site;
beforeEach(async () => { site = await createSite(); }, 60_000);

/** Also proves that nothing it printed on the way gives a secret away. */
const expectNoSecrets = () => {
  const text = site.printed.join('\n');
  for (const secret of [site.env.ACTIVIST_JOURNAL_PRIVATE_KEY!, 'bucket-secret', 'bucket-key-id', 'db-secret', 'postgres://', 'X-Amz']) expect(text).not.toContain(secret);
};
const turnOn = async () => { expect(await site.run(`turn-on --release ${site.second}`)).toMatchObject({ code: 0 }); };
const prepare = async (day: string) => {
  site.nextDay(day);
  const result = await site.refresh();
  expect(result).toMatchObject({ status: 'success', prepared: expect.stringMatching(/^refresh-/) });
  return result.prepared!;
};

/** What the operator sets for a restored copy. */
const NEW_ID = { ACTIVIST_RESTORE_ID: 'b'.repeat(32) };
/** Puts this copy in the place of the database. `visible` is what guests with that restore ID read there. */
async function load(loadDataDir: Blob) {
  const db = remote.db = await (await import('@electric-sql/pglite')).PGlite.create({ loadDataDir });
  onTestFinished(() => db.close());
  const query = async <T>(sql: string) => (await db.query<T>(sql)).rows;
  return {
    db, query,
    visible: async (id: string) => (await query<{ release_id: string }>(`SELECT release_id FROM activist_radar.guest_releases('${id}')`)).map((row) => row.release_id),
  };
}

describe('pnpm publication', () => {
  it('takes a site from its first protected release through publish, go back, withdraw and publish again', async () => {
    expect(await site.run('restore')).toMatchObject({ code: 1, output: expect.stringMatching(/no protection to restore.*turn-on --release/s) });
    expect(await site.run('publish')).toMatchObject({ code: 1, output: expect.stringContaining('Protection is off') });
    const plan = await site.run('turn-on');
    expect(plan).toMatchObject({ code: 2, output: expect.stringContaining(`Nothing was changed. To do it, run: pnpm publication turn-on --release ${site.second}`) });
    expect(await site.run(`turn-on --release ${site.first}`)).toMatchObject({ code: 1, output: expect.stringContaining(`about release ${site.second}`) });
    expect(site.bucket.objects.has(`${JOURNAL}00000001.json`)).toBe(false);

    await turnOn();
    expect(await site.guests()).toEqual([site.second, site.first]);
    expect(await site.run(`turn-on --release ${site.second}`)).toMatchObject({ code: 1, output: expect.stringContaining('already on') });
    expect(await site.check()).toMatchObject({ status: 'healthy' });

    const third = await prepare('2026-11-18');
    expect(await site.guests()).toEqual([site.second, site.first]);
    expect(await site.check()).toMatchObject({ status: 'healthy', releaseId: site.second });
    expect(await site.run('show-state')).toMatchObject({ output: expect.stringContaining(`pnpm publication publish --release ${third}`) });
    expect(await site.run('publish')).toMatchObject({ code: 2, output: expect.stringContaining(`shows ${third} to guests in place of ${site.second}`) });
    expect(await site.run(`publish --release ${third}`)).toMatchObject({ code: 0, output: expect.stringMatching(new RegExp(`Done: published ${third}.*Take a copy of the database now`, 's')) });
    expect(await site.guests()).toEqual([third, site.second]);
    expect(await site.query("SELECT release_id FROM activist_radar.releases WHERE release_id LIKE 'refresh-%'")).toHaveLength(2);
    expect(await site.check()).toMatchObject({ status: 'healthy', releaseId: third });
    expect(await site.run(`publish --release ${third}`)).toMatchObject({ code: 0, output: expect.stringContaining('already the live release') });

    expect(await site.run(`go-back --release ${site.second}`)).toMatchObject({ code: 0 });
    expect(await site.guests()).toEqual([site.second]);
    expect(await site.run(`publish --release ${third}`)).toMatchObject({ code: 1, output: expect.stringContaining('used only once') });

    expect(await site.run(`withdraw --release ${site.second}`)).toMatchObject({ code: 1, output: expect.stringContaining('--reason') });
    expect(await site.run('withdraw --release nonsense --reason "x"')).toMatchObject({ code: 1, output: expect.stringContaining('not known') });
    expect(await site.guests()).toEqual([site.second]);
    expect(await site.run(`withdraw --release ${site.second} --reason "wrong numbers"`)).toMatchObject({ code: 0, output: expect.stringContaining('The journal has it too') });
    expect(await site.guests()).toEqual([]);

    const fourth = await prepare('2026-11-19');
    expect(await site.run(`publish --release ${fourth}`)).toMatchObject({ code: 0 });
    expect(await site.guests()).toEqual([fourth]);
    expect(await site.check()).toMatchObject({ status: 'healthy', releaseId: fourth });
    expect(await site.run('show-state')).toMatchObject({ output: expect.stringMatching(/Withdrawn: .*wrong numbers[^]*Next: look at the lines/) });
    expectNoSecrets();
  }, 60_000);

  it.each<[string, string, string]>([
    ['the reservation is journaled', 'PUT', 'activist-radar/journal/00000003.json'],
    ['its receipt is stored', 'PUT', RECEIPT],
    ['the confirmation is journaled', 'PUT', 'activist-radar/journal/00000004.json'],
  ])('publishes on the second try when the first died before %s', async (_label, method, key) => {
    await turnOn();
    const next = await prepare('2026-11-18');
    site.dieAt(method, key);
    expect((await site.run(`publish --release ${next}`)).code).toBe(1);
    expect(await site.guests()).toEqual([site.second, site.first]);
    expect(await site.frozen()).toBeNull();
    site.revive();
    expect(await site.run('go-back')).toMatchObject({ code: 1, output: expect.stringMatching(new RegExp(`interrupted.*publish.*${next}`, 's')) });
    expect(await site.run(`publish --release ${next}`)).toMatchObject({ code: 0 });
    expect(await site.guests()).toEqual([next, site.second]);
  }, 60_000);

  it('leaves the site alone when the release cannot be proven, and finishes an interrupted start', async () => {
    const before = await site.query('SELECT * FROM activist_radar.release_pointer');
    const [input] = await site.query<{ sha256: string }>(`SELECT i ->> 'sha256' AS sha256 FROM activist_radar.releases, jsonb_array_elements(manifest_json -> 'inputs') i WHERE release_id = '${site.second}'`);
    const key = `activist-radar/inputs/sha256/${input!.sha256}`;
    const bytes = site.bucket.objects.get(key)!;
    site.bucket.objects.set(key, Buffer.from('damaged'));
    expect(await site.run(`turn-on --release ${site.second}`)).toMatchObject({ code: 1, output: expect.stringContaining('did not verify') });
    site.bucket.objects.delete(key);
    expect(await site.run(`turn-on --release ${site.second}`)).toMatchObject({ code: 1, output: expect.stringContaining('missing in the bucket') });
    expect([await site.query('SELECT * FROM activist_radar.release_pointer'), await site.guests(), await site.frozen()]).toEqual([before, [site.second, site.first], null]);
    site.bucket.objects.set(key, bytes);

    site.dieAt('PUT', RECEIPT); // The baseline is in the journal, but not in the database.
    expect((await site.run(`turn-on --release ${site.second}`)).code).toBe(1);
    expect(await site.guests()).toEqual([site.second, site.first]);
    site.revive();
    site.dieAt('PUT', `${JOURNAL}00000002.json`); // Now in both, with reads still closed.
    expect(await site.run(`turn-on --release ${site.second}`)).toMatchObject({ code: 1, output: expect.stringMatching(/Reads are closed.*turn-on --release/s) });
    site.revive();
    await turnOn();
    expect(await site.guests()).toEqual([site.second, site.first]);
  }, 60_000);

  it('stops without freezing anything when a setting is missing or belongs to another journal', async () => {
    for (const name of ['DIRECT_URL', 'R2_BUCKET', 'R2_RECEIPT_BUCKET', 'ACTIVIST_RESTORE_ID', 'ACTIVIST_PUBLICATION_ENVIRONMENT', 'ACTIVIST_JOURNAL_PRIVATE_KEY']) {
      for (const action of ['turn-on', 'show-state']) expect(await site.run(action, { [name]: '' }), name).toMatchObject({ code: 1, output: expect.stringContaining(`missing: ${name}.`) });
    }
    expect(await site.run('show-state', { ACTIVIST_JOURNAL_PRIVATE_KEY: 'private-text' })).toMatchObject({ code: 1, output: expect.not.stringContaining('private-text') });
    await turnOn();
    const next = await prepare('2026-11-18');
    for (const [name, value, problem] of [
      ['ACTIVIST_JOURNAL_PRIVATE_KEY', newKey(), 'not the key'],
      ['ACTIVIST_PUBLICATION_ENVIRONMENT', 'other', 'not the environment'],
      ['ACTIVIST_RESTORE_ID', 'b'.repeat(32), 'another ACTIVIST_RESTORE_ID'],
    ]) {
      expect(await site.run(`publish --release ${next}`, { [name!]: value }), name).toMatchObject({ code: 1, output: expect.stringContaining(problem!) });
    }
    expect(await site.run(`withdraw --release ${next} --reason "x"`, { R2_PREFIX: 'typo' })).toMatchObject({ code: 1 });
    expect(await site.frozen()).toBeNull();
    expect(await site.guests()).toEqual([site.second, site.first]);
    expectNoSecrets();
  }, 60_000);

  it('stops the second operator, and lets a withdrawal through at once', async () => {
    await turnOn();
    const next = await prepare('2026-11-18');
    const held = await acquireBuildLock(join(site.f.dir, 'other'), { databaseUrl: DATABASE_URL, lockName: 'activist_radar:publication' });
    const before = [...site.bucket.objects.keys()];
    expect(await site.run(`publish --release ${next}`)).toMatchObject({ code: 1, output: expect.stringContaining('Someone else is publishing') });
    expect([[...site.bucket.objects.keys()], await site.guests()]).toEqual([before, [site.second, site.first]]);
    expect(await site.run(`withdraw --release ${site.second} --reason "wrong"`)).toMatchObject({ code: 1, output: expect.stringMatching(/not in the journal yet/) });
    expect(await site.guests()).toEqual([]);
    await held.release();
    expect(await site.run(`withdraw --release ${site.second} --reason "wrong"`)).toMatchObject({ code: 0 });
  }, 60_000);

  it('restores a copy from the bucket, with a withdrawal that the copy never saw', async () => {
    await turnOn();
    const tooOld = await remote.db!.dumpDataDir('none');
    const next = await prepare('2026-11-18');
    await site.run(`publish --release ${next}`);
    const copy = await remote.db!.dumpDataDir('none');
    const copyable = async () => /Only one from after ([\d :-]+) UTC is current/.exec((await site.run('show-state')).output)![1]!;
    const since = await copyable();
    expect(Date.parse(`${since.replace(' ', 'T')}Z`)).toBeGreaterThan(Date.now() - 60_000);
    await site.run(`withdraw --release ${next} --reason "wrong numbers"`);
    // The copy can catch up on a withdrawal, so it still counts.
    expect(await copyable()).toBe(since);

    const newId = NEW_ID;
    const { visible: old } = await load(tooOld);
    expect(await site.run(`restore --release ${site.second}`, newId)).toMatchObject({ code: 1, output: expect.stringMatching(/older than journal generation.*Guests see: nothing/s) });
    expect([await old(RESTORE_ID), await old(newId.ACTIVIST_RESTORE_ID)]).toEqual([[], []]);

    const { visible: restored } = await load(copy);
    expect(await site.run(`restore --release ${next}`)).toMatchObject({ code: 1, output: expect.stringMatching(/older copy.*new ACTIVIST_RESTORE_ID/) });
    expect(await site.run('show-state', newId)).toMatchObject({ code: 1, output: expect.stringContaining(`pnpm publication restore --release ${next}`) });
    expect(await site.run(`restore --release ${next}`, newId)).toMatchObject({ code: 0 });
    expect([await restored(RESTORE_ID), await restored(newId.ACTIVIST_RESTORE_ID)]).toEqual([[], []]);
    expect(await site.run(`go-back --release ${site.second}`, newId)).toMatchObject({ code: 0 });
    expect(await restored(newId.ACTIVIST_RESTORE_ID)).toEqual([site.second]);
  }, 60_000);

  it('says how to go on after a freeze, a lost receipt and a withdrawal in the middle of a publication', async () => {
    await turnOn();
    const next = await prepare('2026-11-18');
    site.dieAt('PUT', `${JOURNAL}00000004.json`);
    await site.run(`publish --release ${next}`);
    site.revive();
    expect(await site.run(`withdraw --release ${next} --reason "not this one"`)).toMatchObject({ code: 0 });
    expect(await site.query('SELECT 1 FROM activist_radar.publication_slot')).toEqual([]);
    expect(await site.guests()).toEqual([site.second, site.first]);

    const receipt = site.receipts.objects.get(RECEIPT)!;
    site.receipts.objects.delete(RECEIPT);
    expect(await site.run('go-back --release ' + site.first)).toMatchObject({ code: 1, output: expect.stringContaining('receipt was lost') });
    const shown = await site.run('show-state');
    expect(shown.code).toBe(1);
    expect(JSON.parse(/with: (\{.*\})/.exec(shown.output)![1]!)).toEqual(JSON.parse(receipt.toString()));
    site.receipts.objects.set(RECEIPT, receipt);

    await site.query("SELECT activist_radar.publication_freeze('Test reason')");
    for (const action of ['publish', `go-back --release ${site.first}`, 'show-state']) {
      expect(await site.run(action), action).toMatchObject({ code: 1, output: expect.stringMatching(/frozen: Test reason.*Lift a freeze/s) });
    }
    await site.query('UPDATE activist_radar.publication_control SET frozen_reason = NULL');
    expect(await site.run(`go-back --release ${site.first}`)).toMatchObject({ code: 0 });
    expect(await site.guests()).toEqual([site.first]);
  }, 60_000);

  it('never shows a release whose rows went missing before it was approved, and cancels it', async () => {
    await turnOn();
    const next = await prepare('2026-11-18');
    site.dieAt('PUT', `${JOURNAL}00000004.json`);
    expect((await site.run(`publish --release ${next}`)).code).toBe(1);
    site.revive();
    const { db, query, visible } = await load(await remote.db!.dumpDataDir('none'));
    expect(await query('SELECT state FROM activist_radar.publication_slot')).toEqual([{ state: 'committed' }]);
    await db.exec(`SET session_replication_role = replica; DELETE FROM activist_radar.overview_items WHERE release_id = '${next}'; SET session_replication_role = origin`);
    expect(await site.run(`restore --release ${site.second}`, NEW_ID)).toMatchObject({ code: 0 });
    expect(await site.run(`publish --release ${next}`, NEW_ID)).toMatchObject({ code: 1, output: expect.stringMatching(/not the rows that were committed.*cancelled.*Run a refresh/s) });
    expect(await visible(NEW_ID.ACTIVIST_RESTORE_ID)).toEqual([site.second, site.first]);
    expect(await query('SELECT frozen_reason, (SELECT state FROM activist_radar.publication_reservations) AS state FROM activist_radar.publication_control'))
      .toEqual([{ frozen_reason: null, state: 'rejected' }]);
  }, 60_000);

  it('closes an older copy that keeps its restore ID when it is restored, and brings back the withdrawal that it never saw', async () => {
    await turnOn();
    const older = await remote.db!.dumpDataDir('none');
    expect(await site.run(`withdraw --release ${site.second} --reason "wrong numbers"`)).toMatchObject({ code: 0 });
    const { query, visible } = await load(older);
    expect(await visible(RESTORE_ID)).toEqual([site.second, site.first]);
    expect(await site.run('show-state')).toMatchObject({ code: 1, output: expect.stringMatching(/journal is ahead.*If this database is a copy.*new ACTIVIST_RESTORE_ID/) });
    expect(await site.run(`restore --release ${site.second}`)).toMatchObject({ code: 1, output: expect.stringMatching(/older copy.*new ACTIVIST_RESTORE_ID.*Guests see: nothing/s) });
    expect(await visible(RESTORE_ID)).toEqual([]);
    expect(await query('SELECT release_id, (SELECT frozen_reason FROM activist_radar.publication_control) AS frozen FROM activist_radar.release_denials')).toEqual([{ release_id: site.second, frozen: null }]);
    expect(await site.run(`restore --release ${site.second}`, NEW_ID)).toMatchObject({ code: 0 });
    expect(await visible(NEW_ID.ACTIVIST_RESTORE_ID)).toEqual([]);
    expect(await site.run(`go-back --release ${site.first}`, NEW_ID)).toMatchObject({ code: 0 });
    expect(await visible(NEW_ID.ACTIVIST_RESTORE_ID)).toEqual([site.first]);
  }, 60_000);

  it.each<[string, string]>([
    ['the entry is stored', `${JOURNAL}00000004.json`],
    ['its receipt is stored', RECEIPT],
  ])('journals the withdrawal that a restored copy brought with it when restore is repeated after it died before %s', async (_label, key) => {
    await turnOn();
    site.dieAt('PUT', `${JOURNAL}00000003.json`);
    expect((await site.run(`withdraw --release ${site.first} --reason "wrong numbers"`)).code).toBe(1);
    site.revive();
    const { query, visible } = await load(await remote.db!.dumpDataDir('none'));
    let handedOver = false;
    for (const each of [site.bucket, site.receipts]) {
      each.intercept = (request) => {
        // The receipt of the handoff itself still goes through.
        if (request.method !== 'PUT' || request.key !== key || (key === RECEIPT && !site.bucket.objects.has(`${JOURNAL}00000004.json`))) return handedOver ? new Response(null, { status: 403 }) : undefined;
        handedOver = true;
        return new Response(null, { status: 403 });
      };
    }
    expect((await site.run(`restore --release ${site.second}`, NEW_ID)).code).toBe(1);
    site.revive();
    expect(await visible(NEW_ID.ACTIVIST_RESTORE_ID)).toEqual([site.second]);
    expect(await query('SELECT generation FROM activist_radar.release_denials')).toEqual([{ generation: null }]);
    expect(await site.run(`restore --release ${site.second}`, NEW_ID)).toMatchObject({ code: 0, output: expect.stringContaining('already open') });
    expect(await query('SELECT generation FROM activist_radar.release_denials')).toEqual([{ generation: 4 }]);
    expect([site.bucket.objects.has(`${JOURNAL}00000004.json`), await visible(NEW_ID.ACTIVIST_RESTORE_ID)]).toEqual([true, [site.second]]);
  }, 60_000);

  /** Runs `meanwhile` as another operator, whose process got the lock because the session that held it for `args` had ended. */
  const overtaken = async (args: string, meanwhile: (run: Site['run']) => Promise<unknown>) => {
    let paused = false;
    site.bucket.intercept = async (request) => {
      if (paused || request.method !== 'GET' || request.key !== `${JOURNAL}00000001.json`) return undefined;
      paused = true;
      vi.resetModules();
      const other = await import('../../src/cli/publication.ts');
      await meanwhile(async (command) => {
        const code = await other.runPublication([...command.split(' '), '--data-dir', join(site.f.dir, 'other')], site.env);
        return { code, output: '' };
      });
      for (const each of [site.bucket, site.receipts]) each.intercept = () => undefined;
      return undefined;
    };
    return site.run(args);
  };

  it('settles only the publication that it announced, when another operator got in between', async () => {
    await turnOn();
    const next = await prepare('2026-11-18');
    expect(await overtaken(`go-back --release ${site.first}`, async (run) => {
      site.dieAt('PUT', `${JOURNAL}00000004.json`);
      expect((await run(`publish --release ${next}`)).code).toBe(1);
    })).toMatchObject({ code: 1, output: expect.stringMatching(new RegExp(`Another action started.*publish for ${next}`, 's')) });
    expect(await site.guests()).toEqual([site.second, site.first]);
    expect(await site.query('SELECT state FROM activist_radar.publication_slot')).toEqual([{ state: 'committed' }]);
    expect(await site.run(`publish --release ${next}`)).toMatchObject({ code: 0 });
  }, 60_000);

  it('replaces only the release that it announced, when another operator went back in between', async () => {
    await turnOn();
    const next = await prepare('2026-11-18');
    expect(await overtaken(`publish --release ${next}`, async (run) => {
      expect((await run(`go-back --release ${site.first}`)).code).toBe(0);
    })).toMatchObject({ code: 1, output: expect.stringContaining(`${site.first} is live by now`) });
    expect(await site.guests()).toEqual([site.first]);
    expect(await site.run(`publish --release ${next}`)).toMatchObject({ code: 0 });
  }, 60_000);

  it('changes nothing when a withdrawal is repeated that the journal has, also while a newer release waits', async () => {
    await turnOn();
    const withdraw = `withdraw --release ${site.first} --reason "wrong numbers"`;
    expect(await site.run(withdraw)).toMatchObject({ code: 0 });
    const next = await prepare('2026-11-18');
    site.dieAt('PUT', `${JOURNAL}00000005.json`);
    expect((await site.run(`publish --release ${next}`)).code).toBe(1);
    site.revive();
    expect(await site.run(withdraw)).toMatchObject({ code: 0, output: expect.stringMatching(/was withdrawn before.*Nothing was changed/s) });
    expect(await site.query('SELECT state FROM activist_radar.publication_slot')).toEqual([{ state: 'committed' }]);
    expect(await site.run(`publish --release ${next}`)).toMatchObject({ code: 0 });
    expect(await site.guests()).toEqual([next, site.second]);
  }, 60_000);

  it('still cancels what a withdrawal overtook when its first attempt died before that', async () => {
    await turnOn();
    const next = await prepare('2026-11-18');
    site.dieAt('PUT', `${JOURNAL}00000004.json`);
    expect((await site.run(`publish --release ${next}`)).code).toBe(1);
    const withdraw = `withdraw --release ${site.first} --reason "wrong numbers"`;
    site.revive();
    site.dieAt('PUT', `${JOURNAL}00000005.json`); // The withdrawal is journaled, but the publication not yet cancelled.
    expect((await site.run(withdraw)).code).toBe(1);
    site.revive();
    expect(await site.query('SELECT generation FROM activist_radar.release_denials')).toEqual([{ generation: 4 }]);
    expect(await site.run(withdraw)).toMatchObject({ code: 0 });
    expect(await site.query('SELECT state FROM activist_radar.publication_reservations')).toEqual([{ state: 'rejected' }]);
    expect(await site.guests()).toEqual([site.second]);
  }, 60_000);

  it('names the step that works when the release is withdrawn in the middle of turn-on', async () => {
    site.dieAt('PUT', `${JOURNAL}00000002.json`);
    expect((await site.run(`turn-on --release ${site.second}`)).code).toBe(1);
    site.revive();
    expect(await site.run(`withdraw --release ${site.second} --reason "wrong numbers"`)).toMatchObject({ code: 1 });
    const restore = `restore --release ${site.second}`;
    expect(await site.run('show-state')).toMatchObject({ output: expect.stringContaining(`Next: Reads are closed. Open them: pnpm publication ${restore}`) });
    expect(await site.run(`turn-on --release ${site.second}`)).toMatchObject({ code: 1, output: expect.stringMatching(new RegExp(`Stopped.*is withdrawn.*pnpm publication ${restore}.*\n.*\nNext`)) });
    expect(await site.run(restore)).toMatchObject({ code: 0 });
    expect(await site.guests()).toEqual([]);
    expect(await site.run(`go-back --release ${site.first}`)).toMatchObject({ code: 0 });
    expect(await site.guests()).toEqual([site.first]);
  }, 60_000);

  it.each<[string, 'manifest' | 'input']>([
    ['the manifest of the live release', 'manifest'],
    ['an input that the next release shares', 'input'],
  ])('only stops when the bucket holds wrong bytes for %s, and names the object', async (_label, part) => {
    await turnOn();
    const next = await prepare('2026-11-18');
    const [row] = await site.query<{ manifest: string; input: string }>(`SELECT activist_radar.release_ref(release_id) ->> 'manifestSha256' AS manifest,
      manifest_json #>> '{inputs,0,sha256}' AS input FROM activist_radar.releases WHERE release_id = '${site.second}'`);
    const key = `activist-radar/inputs/sha256/${row![part]}`;
    const bytes = site.bucket.objects.get(key)!;
    site.bucket.objects.set(key, Buffer.from('damaged'));
    expect(await site.run(`publish --release ${next}`)).toMatchObject({ code: 1, output: expect.stringMatching(new RegExp(`Stopped.*${row![part]}.*does not match.*Put the right object back.*Guests see: ${site.second}`, 's')) });
    expect([await site.guests(), await site.frozen(), await site.query('SELECT 1 FROM activist_radar.release_denials')]).toEqual([[site.second, site.first], null, []]);
    site.bucket.objects.set(key, bytes);
    expect(await site.run(`publish --release ${next}`)).toMatchObject({ code: 0 });
  }, 60_000);

  it('stops before it changes anything when the bucket settings lead to another journal with the same key and environment', async () => {
    const production = remote.db!;
    const copy = await production.dumpDataDir('none');
    await turnOn();
    // A rehearsal with a copied .env: its own database and prefix, and nothing else of its own.
    await load(copy);
    const rehearsal = { R2_PREFIX: 'rehearsal' };
    for (const [key, bytes] of [...site.bucket.objects]) if (key.includes('/inputs/')) site.bucket.objects.set(key.replace('activist-radar/', 'rehearsal/'), bytes);
    expect(await site.run(`turn-on --release ${site.second}`, rehearsal)).toMatchObject({ code: 0 });
    expect(await site.run(`withdraw --release ${site.first} --reason "rehearsed"`, rehearsal)).toMatchObject({ code: 0 });
    remote.db = production;

    const before = [...site.bucket.objects.keys()];
    const other = expect.stringContaining('another journal than the one of this database. Check R2_BUCKET and R2_PREFIX');
    expect(await site.run('show-state', rehearsal)).toMatchObject({ code: 1, output: other });
    expect((await site.run('show-state', rehearsal)).output).not.toContain('interrupted');
    for (const action of [`go-back --release ${site.first}`, `publish --release ${site.second}`, `restore --release ${site.second}`]) {
      expect(await site.run(action, rehearsal), action).toMatchObject({ code: 1, output: other });
    }
    expect([await site.guests(), await site.frozen(), await site.query('SELECT 1 FROM activist_radar.release_denials')]).toEqual([[site.second, site.first], null, []]);
    expect([...site.bucket.objects.keys()]).toEqual(before);
    expect(await site.run(`go-back --release ${site.first}`)).toMatchObject({ code: 0 });
  }, 60_000);

  it('keeps the newer prepared release when an older refresh goes on after it lost its lock', async () => {
    await turnOn();
    site.nextDay('2026-11-18');
    let newer: string | null | undefined;
    site.bucket.intercept = async ({ method, body }) => {
      if (newer !== undefined || method !== 'PUT' || !body.includes('"watchlistCountMode"')) return undefined;
      newer = null;
      // Its database session ends while it stores its manifest, and the refresh of the next day runs on another machine.
      await remote.db!.exec('SELECT pg_advisory_unlock_all()');
      for (const session of remote.locks) session.ended = true;
      vi.resetModules();
      const other = await import('../../src/cli/refresh.ts');
      site.f.setToday('2026-11-19');
      newer = (await other.runRefresh(['--data-dir', join(site.f.dir, 'other'), ...site.f.args.slice(2)], { ...site.f.runtime, env: site.env })).prepared;
      return undefined;
    };
    const older = await site.refresh();
    expect(newer).toMatch(/^refresh-/);
    expect(JSON.parse(site.bucket.objects.get('activist-radar/candidate.json')!.toString())).toMatchObject({ releaseId: newer });
    expect(older).toMatchObject({ status: 'failed', error: expect.stringContaining('lock was lost') });
    expect(await site.run(`publish --release ${newer}`)).toMatchObject({ code: 0 });
  }, 60_000);

  it('writes the commit it ran at into the journal, and nothing else about this computer', async () => {
    await turnOn();
    const third = await prepare('2026-11-18');
    expect(await site.run(`publish --release ${third}`)).toMatchObject({ code: 0 });
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const entry = JSON.parse(site.bucket.objects.get(`${JOURNAL}00000003.json`)!.toString()) as { controlExport: string };
    const { reservations: [reserved] } = JSON.parse(entry.controlExport) as { reservations: Array<{ intent: string }> };
    expect((JSON.parse(reserved!.intent) as { workflowRun: string }).workflowRun).toMatch(new RegExp(`^pnpm publication at commit ${head}( with changed files)?$`));

    // The same in a repository of its own, where the files can change, and outside one.
    const dir = join(site.f.dir, 'checkout');
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Private Person', '-c', 'user.email=private@example.test', ...args], { cwd: dir, encoding: 'utf8' }).trim();
    await mkdir(join(dir, 'copy'), { recursive: true });
    expect(appVersion(dir)).toBe('unknown');
    git('init', '--quiet');
    await writeFile(join(dir, 'app.ts'), '1');
    git('add', 'app.ts');
    git('commit', '--quiet', '--no-gpg-sign', '-m', 'first');
    git('tag', '-a', '-m', 'v1', 'v1');
    await writeFile(join(dir, 'untracked.ts'), '1');
    expect(appVersion(dir)).toBe(git('rev-parse', 'HEAD'));
    await writeFile(join(dir, 'app.ts'), '2');
    expect(appVersion(dir)).toBe(`${git('rev-parse', 'HEAD')} with changed files`);
    expect(appVersion(join(dir, 'copy')), 'an unpacked copy inside of another repository').toBe('unknown');
  }, 60_000);

  it('stops when its login does not own the tables, before it reads or writes anything else', async () => {
    await site.query('GRANT ALL ON ALL TABLES IN SCHEMA activist_radar TO activist_radar_writer');
    await site.query('GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA activist_radar TO activist_radar_writer');
    const requests: string[] = [];
    for (const each of [site.bucket, site.receipts]) each.intercept = ({ key }) => { requests.push(key); return undefined; };
    await site.query('SET ROLE activist_radar_writer');
    try {
      for (const args of ['show-state', 'turn-on', `turn-on --release ${site.second}`, `withdraw --release ${site.second} --reason "x"`, 'restore']) {
        expect(await site.run(args), args).toMatchObject({ code: 1, output: expect.stringContaining('does not own the tables of this database. Use the one that does') });
      }
    } finally {
      await site.query('RESET ROLE');
    }
    expect(requests).toEqual([]);
    expect(await site.guests()).toEqual([site.second, site.first]);
  }, 60_000);

  it('says what the login of the health check lacks, or that there is none', async () => {
    expect((await site.run('show-state')).output).toContain('activist_monitor does not exist');
    await site.query('CREATE ROLE activist_monitor NOSUPERUSER NOBYPASSRLS');
    await site.query('GRANT USAGE ON SCHEMA activist_radar TO activist_monitor');
    await site.query('GRANT SELECT ON activist_radar.releases TO activist_monitor'); // Without its policy it sees no row.
    expect(await site.run('show-state')).toMatchObject({ code: 1, output: expect.stringMatching(
      /activist_monitor, which runs the health check, may not use: committed_pointer, guest_releases\(text\), legacy_slot_open\(text\), refresh_status, release_pointer, releases, unprotected_legacy_releases\./) });
    const grants = /```sql\n(GRANT USAGE ON SCHEMA activist_radar TO activist_monitor;[^]*?)```/.exec(await readFile(new URL('../../docs/refresh.md', import.meta.url), 'utf8'))![1]!;
    await remote.db!.exec(grants);
    expect((await site.run('show-state')).output).not.toContain('activist_monitor');
  }, 60_000);

  describe('restore in an empty database', () => {
    /** Loses the database, and puts an empty one with every migration in its place. Whatever the journal still names is in the bucket. */
    const lose = async () => {
      const lost = remote.db!;
      const { PGlite } = await import('@electric-sql/pglite');
      const db = remote.db = await PGlite.create();
      onTestFinished(() => db.close());
      const setup = await openDatabase({ databaseUrl: DATABASE_URL });
      await setup.ensureSchema();
      await setup.close();
      const query = async <T>(sql: string) => (await db.query<T>(sql)).rows;
      /** What anyone can read, under either restore ID and without one. */
      const guests = async () => (await query<{ release_id: string }>(`SELECT release_id FROM activist_radar.guest_releases('${NEW_ID.ACTIVIST_RESTORE_ID}')
        UNION ALL SELECT release_id FROM activist_radar.guest_releases('${RESTORE_ID}') UNION ALL SELECT release_id FROM activist_radar.unprotected_legacy_releases`)).map((row) => row.release_id);
      Object.assign(site.env, NEW_ID);
      return { lost, query, guests };
    };
    const exported = async (db: PGlite) => (await db.query<{ value: string }>('SELECT activist_radar.publication_export() AS value')).rows[0]!.value;
    /** Every row of every table that holds rows of a release, without the times the database stamps itself. */
    const filingRows = async (db: PGlite, releaseId: string): Promise<Record<string, string[]>> => {
      const tables = (await db.query<{ name: string; stamps: string[] }>(`
        SELECT c.relname AS name, array(SELECT attname::TEXT FROM pg_attribute WHERE attrelid = c.oid AND atttypid = 'timestamptz'::REGTYPE AND atthasdef) AS stamps
        FROM pg_class c WHERE c.oid = 'activist_radar.releases'::REGCLASS OR c.oid IN (SELECT conrelid FROM pg_constraint
          WHERE contype = 'f' AND confdeltype = 'c' AND confrelid = 'activist_radar.releases'::REGCLASS) ORDER BY 1`)).rows;
      return Object.fromEntries(await Promise.all(tables.map(async ({ name, stamps }) => [name, (await db.query<{ row: string }>(
        `SELECT (to_jsonb(t) - $2::TEXT[])::TEXT AS row FROM activist_radar.${name} t WHERE release_id = $1 ORDER BY 1`, [releaseId, stamps],
      )).rows.map(({ row }) => row)])));
    };

    it('rebuilds the site from the bucket alone, shows nothing before the last step, and goes on publishing', async () => {
      await turnOn();
      const third = await prepare('2026-11-18');
      expect(await site.run(`withdraw --release ${site.first} --reason "wrong numbers"`)).toMatchObject({ code: 0 });
      expect(await site.run(`publish --release ${third}`)).toMatchObject({ code: 0 });
      const { lost, query, guests } = await lose();
      const rows = { third: await filingRows(lost, third), second: await filingRows(lost, site.second) };
      expect(Object.values(rows.third).filter((found) => found.length > 0).length).toBeGreaterThan(3);

      expect(await site.run('show-state')).toMatchObject({ code: 1, output: expect.stringContaining('If this database replaces one that was lost: pnpm publication restore') });
      const plan = await site.run('restore');
      expect(plan).toMatchObject({ code: 2, output: expect.stringMatching(/rebuilds it from the bucket: as the site "rehearsal" was after entry 5 of its journal/) });
      expect(plan.output).toContain(`The live release is ${third}. Before it: ${site.second}. Withdrawn in all: 1.`);
      expect(plan.output).toContain(`If ${site.second} cannot be rebuilt, because this version of the app or its files do not fit, it is withdrawn for good`);
      expect(plan.output).toContain('If the live release cannot be rebuilt either, nothing is changed.');
      expect(plan.output).toContain(`Nothing was changed. To do it, run: pnpm publication restore --release ${third}`);
      expect(await query('SELECT 1 FROM activist_radar.release_denials')).toEqual([]);

      // Looked at from outside before each request, up to the one that takes the journal over.
      const seen = new Set<string>();
      let looks = 0;
      for (const each of [site.bucket, site.receipts]) {
        each.intercept = async () => { looks++; for (const releaseId of await guests()) seen.add(releaseId); return undefined; };
      }
      expect(await site.run(`restore --release ${third}`)).toMatchObject({ code: 0, output: expect.stringContaining('This database is rebuilt and open.') });
      site.revive();
      expect([looks > 20, [...seen]]).toEqual([true, []]);
      expect(await guests()).toEqual([third, site.second]);
      expect({ third: await filingRows(remote.db!, third), second: await filingRows(remote.db!, site.second) }).toEqual(rows);
      // A settled reservation exports no intent. The entry that reserved it has the text, and the rebuilt one got it from there.
      expect((JSON.parse(await exported(lost)) as { reservations: unknown }).reservations).toEqual([{ sequence: 1, intent: null, intentSha256: expect.stringMatching(/^[0-9a-f]{64}$/), state: 'confirmed' }]);
      const ledger = 'SELECT sequence, intent_text, intent_sha256, state FROM activist_radar.publication_reservations';
      expect(await query(ledger)).toEqual((await lost.query(ledger)).rows);
      const settled = async (db: PGlite) => { const { generation: _, ...rest } = JSON.parse(await exported(db)) as { generation: number }; return rest; };
      expect(await settled(remote.db!)).toEqual(await settled(lost));
      expect((await site.run('show-state')).output).not.toMatch(/damaged|diverge|ledger|journal is ahead/);

      const fourth = await prepare('2026-11-19');
      expect(await site.run(`publish --release ${fourth}`)).toMatchObject({ code: 0 });
      expect(await guests()).toEqual([fourth, third]);
      expect(await site.run(`go-back --release ${third}`)).toMatchObject({ code: 0 });
      expect(await guests()).toEqual([third]);

      // The lost one turns up again. It still opens to a site with the old ID, but it may add nothing to the journal.
      const entries = () => [...site.bucket.objects.keys()].filter((key) => key.startsWith(JOURNAL)).length;
      const before = entries();
      remote.db = lost;
      const old = { ACTIVIST_RESTORE_ID: RESTORE_ID };
      expect(await site.run(`go-back --release ${site.second}`, old)).toMatchObject({ code: 1 });
      expect(await site.run(`withdraw --release ${third} --reason "late"`, old)).toMatchObject({ code: 1 });
      expect([entries(), await site.guests()]).toEqual([before, []]);
      expectNoSecrets();
    }, 90_000);

    it('cancels or finishes the publication that the lost database had begun', async () => {
      await turnOn();
      const third = await prepare('2026-11-18');
      site.dieAt('PUT', `${JOURNAL}00000004.json`); // Committed there, and never confirmed.
      expect((await site.run(`publish --release ${third}`)).code).toBe(1);
      site.revive();
      const { query, guests } = await lose();
      expect(await site.run(`restore --release ${site.second}`)).toMatchObject({ code: 0, output: expect.stringContaining(`pnpm publication publish --release ${third}`) });
      expect(await guests()).toEqual([site.second, site.first]);
      expect(await query('SELECT state FROM activist_radar.publication_slot')).toEqual([{ state: 'reserved' }]);
      expect(await site.run(`publish --release ${third}`)).toMatchObject({ code: 0, output: expect.stringContaining('Cancelled the interrupted attempt') });
      expect(await guests()).toEqual([third, site.second]);
    }, 60_000);

    it('comes back without the release that the start left out, also with a publication begun', async () => {
      expect(await site.run(`withdraw --release ${site.first} --reason "wrong numbers"`)).toMatchObject({ code: 0 });
      await turnOn();
      expect(await site.guests()).toEqual([site.second]);
      const third = await prepare('2026-11-18');
      site.dieAt('PUT', `${JOURNAL}00000004.json`);
      expect((await site.run(`publish --release ${third}`)).code).toBe(1);
      site.revive();
      const { guests } = await lose();
      expect(await site.run(`restore --release ${site.second}`)).toMatchObject({ code: 0 });
      expect(await guests()).toEqual([site.second]);
      expect(await site.run(`publish --release ${third}`)).toMatchObject({ code: 0 });
      expect(await guests()).toEqual([third, site.second]);
    }, 60_000);

    it('comes back withdrawn when the live release was, and names what to do next', async () => {
      await turnOn();
      expect(await site.run(`withdraw --release ${site.second} --reason "wrong numbers"`)).toMatchObject({ code: 0 });
      const { guests } = await lose();
      expect(await site.run('restore')).toMatchObject({ code: 2, output: expect.stringContaining(`The live release is ${site.second}, which is withdrawn.`) });
      expect(await site.run(`restore --release ${site.second}`)).toMatchObject({ code: 0, output: expect.stringContaining('Guests see: nothing') });
      expect(await guests()).toEqual([]);
      expect(await site.run('show-state')).toMatchObject({ code: 1, output: expect.stringMatching(new RegExp(`Withdrawn: ${site.second}. Reason: wrong numbers[^]*Next: .*go-back --release ${site.first}. Or run a refresh`)) });
      const third = await prepare('2026-11-18'); // It goes on from the withdrawn one.
      expect(await site.run(`publish --release ${third}`)).toMatchObject({ code: 0 });
      expect(await guests()).toEqual([third]);
    }, 60_000);

    /** Another version of the app: it derives something else from the inputs of these releases, or writes other rows for them. */
    const otherVersion = async (args: string, derives: string[], writes: string[] = []) => {
      vi.resetModules();
      vi.doMock('../../src/db/builder.ts', async (importOriginal) => {
        const original = await importOriginal<typeof import('../../src/db/builder.ts')>();
        return { ...original, buildRelease: async (options: Parameters<typeof original.buildRelease>[0]) => {
          const { onBeforeCommit } = options;
          const manifest = await original.buildRelease(writes.includes(options.releaseId!) && options.rowsOnly ? { ...options, onBeforeCommit: async (conn) => {
            await onBeforeCommit?.(conn);
            await conn.query("DELETE FROM activist_radar.overview_items WHERE release_id = $1", [options.releaseId]);
          } } : options);
          return derives.includes(options.releaseId!) ? { ...manifest, stats: { ...manifest.stats, filingCount: 999 } } : manifest;
        } };
      });
      try {
        const { runPublication: other } = await import('../../src/cli/publication.ts');
        const from = site.printed.length;
        const code = await other([...args.split(' '), '--data-dir', join(site.f.dir, 'other-version')], site.env);
        return { code, output: site.printed.slice(from).join('\n') };
      } finally {
        vi.doUnmock('../../src/db/builder.ts');
        vi.resetModules();
      }
    };
    /** What the journal says about who published this release. */
    const publishedBy = async (releaseId: string) => (await site.query<{ by: string }>(
      `SELECT intent_text::JSONB ->> 'workflowRun' AS by FROM activist_radar.publication_reservations WHERE intent_text::JSONB #>> '{target,releaseId}' = '${releaseId}'`))[0]!.by;

    it('names the version of the app that fits, in the plan and when a release does not', async () => {
      await turnOn();
      const third = await prepare('2026-11-18');
      const wrong = await otherVersion(`publish --release ${third}`, [third]);
      expect(wrong).toMatchObject({ code: 1, output: expect.stringMatching(/builds something else from .*Use the one that the refresh ran: its run on GitHub names the commit/) });
      // So does a data format that this version does not know.
      const [candidate, body] = ['activist-radar/candidate.json', (text: string) => Buffer.from(text)];
      const prepared = site.bucket.objects.get(candidate)!;
      const ref = JSON.parse(prepared.toString()) as { manifestSha256: string };
      const newer = canonicalJson({ ...JSON.parse(site.bucket.objects.get(`activist-radar/inputs/sha256/${ref.manifestSha256}`)!.toString()) as object, added: true });
      site.bucket.objects.set(`activist-radar/inputs/sha256/${sha256String(newer)}`, body(newer));
      site.bucket.objects.set(candidate, body(JSON.stringify({ ...ref, manifestSha256: sha256String(newer) })));
      expect(await site.run(`publish --release ${third}`)).toMatchObject({ code: 1, output: expect.stringContaining('Use the one that the refresh ran') });
      site.bucket.objects.set(candidate, prepared);
      expect(await site.run(`publish --release ${third}`)).toMatchObject({ code: 0 });
      const by = await publishedBy(third);
      expect(by).toMatch(/commit/);
      const { guests } = await lose();
      expect(await site.run('restore')).toMatchObject({ code: 2, output: expect.stringContaining(`${third} was published by ${by}. ${site.second} was live before protection, so the journal does not name its version.`) });
      const refused = await otherVersion(`restore --release ${third}`, [third]);
      expect(refused).toMatchObject({ code: 1, output: expect.stringContaining(`Use the version of the app that published it: ${by}.`) });
      expect(await guests()).toEqual([]);
    }, 60_000);

    const documentOf = async (releaseId: string) => `activist-radar/inputs/sha256/${(await site.query<{ sha: string }>(`SELECT activist_radar.release_ref('${releaseId}') ->> 'manifestSha256' AS sha`))[0]!.sha}`;

    it.each<[string, () => Promise<{ code: number; output: string }>, RegExp]>([
      ['this version derives something else from it', () => otherVersion(`restore --release ${site.second}`, [site.first]), /builds something else from it/],
      ['this version writes other rows for it', () => otherVersion(`restore --release ${site.second}`, [], [site.first]), /writes other rows for it/],
      ['its files are gone', async () => { site.bucket.objects.delete(await documentOf(site.first)); return site.run(`restore --release ${site.second}`); }, /missing in the bucket/],
    ])('brings the live release back, and withdraws the one before it, when %s', async (_label, restore, reason) => {
      await turnOn();
      const { query, guests } = await lose();
      const result = await restore();
      expect(result).toMatchObject({ code: 0, output: expect.stringMatching(new RegExp(`The release before it, ${site.first}, is left out and withdrawn`)) });
      expect(result.output).toMatch(reason);
      expect(await guests()).toEqual([site.second]);
      expect(await query('SELECT release_id, generation FROM activist_radar.release_denials')).toEqual([{ release_id: site.first, generation: 4 }]);
      const [{ stored }] = await query<{ stored: string }>('SELECT reason AS stored FROM activist_radar.release_denials') as [{ stored: string }];
      expect(stored).toMatch(reason);
      expect([stored, result.output].join()).not.toMatch(/Put it back|withdraw the release|Use the one/);
      expect((await site.run('show-state')).output).not.toMatch(/damaged|diverge|ledger|not in the journal/);
      expect(await site.run(`go-back --release ${site.first}`)).toMatchObject({ code: 1, output: expect.stringContaining('withdrawn') });
      const third = await prepare('2026-11-18');
      expect(await site.run(`publish --release ${third}`)).toMatchObject({ code: 0 });
      expect(await guests()).toEqual([third, site.second]);
    }, 60_000);

    it.each<[string, () => Promise<{ code: number; output: string }>, RegExp]>([
      ['this version derives something else from them', () => otherVersion(`restore --release ${site.second}`, [site.second, site.first]), /builds something else from it/],
      ['this version writes other rows for them', () => otherVersion(`restore --release ${site.second}`, [], [site.second, site.first]), /writes other rows for it/],
    ])('withdraws nothing when the live release is withdrawn and neither can be rebuilt, because %s', async (_label, restore, reason) => {
      await turnOn();
      expect(await site.run(`withdraw --release ${site.second} --reason "wrong numbers"`)).toMatchObject({ code: 0 });
      const { query, guests } = await lose();
      const result = await restore();
      expect(await query('SELECT release_id FROM activist_radar.release_denials')).toEqual([{ release_id: site.second }]);
      expect([...site.bucket.objects.keys()].filter((key) => key.startsWith(JOURNAL))).toHaveLength(3);
      expect(result).toMatchObject({ code: 1, output: expect.stringMatching(/No release can be rebuilt, so nothing was changed.*likely cause is the version of this app.*"Start over"/) });
      expect(result.output).toMatch(reason);
      // With the right version, the one before it is still there to go back to.
      expect(await site.run(`restore --release ${site.second}`)).toMatchObject({ code: 0 });
      expect(await site.run(`go-back --release ${site.first}`)).toMatchObject({ code: 0 });
      expect(await guests()).toEqual([site.first]);
    }, 60_000);

    it('refuses when the live release cannot be rebuilt, and says what helps', async () => {
      await turnOn();
      const document = await documentOf(site.second);
      const { query, guests } = await lose();
      const untouched = async () => {
        expect(await guests()).toEqual([]);
        expect(await query("SELECT 1 FROM activist_radar.releases UNION ALL SELECT 1 FROM activist_radar.release_denials UNION ALL SELECT 1 FROM activist_radar.publication_markers")).toEqual([]);
        expect(await query('SELECT mode, frozen_reason FROM activist_radar.publication_control')).toEqual([{ mode: 'legacy', frozen_reason: null }]);
        expect([...site.bucket.objects.keys()].filter((key) => key.startsWith(JOURNAL))).toHaveLength(2);
      };
      for (const [derives, writes] of [[[site.second], []], [[], [site.second]]] as const) {
        expect(await otherVersion(`restore --release ${site.second}`, [...derives], [...writes])).toMatchObject({ code: 1, output: expect.stringMatching(new RegExp(`live release ${site.second} cannot be rebuilt.*version`)) });
        await untouched();
      }
      site.bucket.objects.set(document, Buffer.from('damaged'));
      expect(await site.run(`restore --release ${site.second}`)).toMatchObject({ code: 1, output: expect.stringMatching(new RegExp(`cannot be rebuilt.*${document.slice(-64)}.*Put the right object back, or withdraw`)) });
      await untouched();
      site.bucket.objects.delete(document);
      expect(await site.run(`restore --release ${site.second}`)).toMatchObject({ code: 1, output: expect.stringMatching(/cannot be rebuilt.*missing in the bucket/) });
      await untouched();

      // Nobody has the file any more. The withdrawal is known here, although this database has no release yet.
      expect(await site.run('withdraw --release nonsense --reason "x"')).toMatchObject({ code: 1, output: expect.stringContaining('not known') });
      expect(await site.run(`withdraw --release ${site.second} --reason "its files are lost"`)).toMatchObject({ code: 0, output: expect.stringContaining(`pnpm publication restore --release ${site.second}`) });
      expect(await site.run(`restore --release ${site.second}`)).toMatchObject({ code: 0, output: expect.stringContaining(`pnpm publication go-back --release ${site.first}`) });
      expect(await guests()).toEqual([]);
      expect(await site.run(`go-back --release ${site.first}`)).toMatchObject({ code: 0 });
      expect(await guests()).toEqual([site.first]);
    }, 60_000);

    it('names a refresh only when one can go on from the withdrawn live release', async () => {
      await turnOn();
      const document = await documentOf(site.second);
      expect(await site.run(`withdraw --release ${site.second} --reason "wrong numbers"`)).toMatchObject({ code: 0 });
      await lose();
      site.bucket.objects.delete(document);
      const restored = await site.run(`restore --release ${site.second}`);
      expect(restored).toMatchObject({ code: 0, output: expect.stringMatching(new RegExp(`Next: .*does not have its rows.*pnpm publication go-back --release ${site.first}. A refresh fails until then`)) });
      site.nextDay('2026-11-18');
      expect(await site.refresh()).toMatchObject({ status: 'failed' });
      expect(await site.run(`withdraw --release ${site.first} --reason "wrong too"`)).toMatchObject({ code: 0 });
      expect((await site.run('show-state')).output).toMatch(/Next: .*none to go back to. See "Start over"/);
    }, 60_000);

    it('sends the operator to another empty database when the lost one finished its publication first', async () => {
      await turnOn();
      const third = await prepare('2026-11-18');
      const next = `${JOURNAL}00000004.json`;
      site.dieAt('PUT', next); // Committed there, and never confirmed.
      expect(await site.run(`publish --release ${third}`)).toMatchObject({ code: 1 });
      site.revive();
      const { lost } = await lose();
      site.dieAt('PUT', next); // Rebuilt here, and the journal not taken over.
      expect(await site.run(`restore --release ${site.second}`)).toMatchObject({ code: 1 });
      site.revive();
      const rebuilt = remote.db;
      remote.db = lost;
      expect(await site.run(`publish --release ${third}`, { ACTIVIST_RESTORE_ID: RESTORE_ID })).toMatchObject({ code: 0 });

      remote.db = rebuilt;
      const wayOut = 'Take another, empty database: a restore rebuilds that one from the bucket';
      expect(await site.run(`restore --release ${site.second}`)).toMatchObject({ code: 1, output: expect.stringContaining(`does not match the pending publication. ${wayOut}`) });
      const { output } = await site.run('show-state');
      expect(output).toMatch(new RegExp(`Next: .*${wayOut}`));
      expect(output).not.toContain('Lift a freeze');
      const { guests } = await lose();
      expect(await site.run(`restore --release ${third}`)).toMatchObject({ code: 0 });
      expect(await guests()).toEqual([third, site.second]);
    }, 60_000);

    it('sends the operator to another empty database when a refresh ran in this one first', async () => {
      await turnOn();
      await lose();
      const mistaken = (await site.refresh()).releaseId!;
      expect(mistaken).toMatch(/^refresh-/);
      const refused = await site.run(`restore --release ${site.second}`);
      const stopped = (output: string) => output.split('\n').find((line) => line.startsWith('Stopped.'));
      expect(refused.code).toBe(1);
      expect(stopped(refused.output)).toMatch(/a refresh ran in it.*Take another, empty database/);
      expect(stopped(refused.output)).not.toContain('turn-on');
      expect(stopped((await site.run(`turn-on --release ${mistaken}`)).output)).toMatch(/belongs to another start.*replaces a lost one.*Take another, empty database/);
    }, 60_000);

    it('goes on after it was interrupted at any point', async () => {
      await turnOn();
      expect(await site.run(`withdraw --release ${site.first} --reason "wrong numbers"`)).toMatchObject({ code: 0 });
      const third = await prepare('2026-11-18');
      expect(await site.run(`publish --release ${third}`)).toMatchObject({ code: 0 });
      const { query, guests } = await lose();
      const [inputs, documents] = ['activist-radar/inputs/sha256/', await documentOf(site.second)];
      const points: Array<[method: string, key: string, applied: number]> = [
        ['GET', inputs, 0], ['GET', documents, 0], // Nothing is built, then only the live release.
        ['PUT', JOURNAL, 5], ['PUT', RECEIPT, 5], // All is rebuilt, and closed.
      ];
      for (const [method, key, applied] of points) {
        site.dieAt(method, key);
        expect(await site.run(`restore --release ${third}`), key).toMatchObject({ code: 1 });
        site.revive();
        expect(await guests()).toEqual([]);
        expect(await query('SELECT 1 FROM activist_radar.publication_markers')).toHaveLength(applied);
        expect(await query('SELECT release_id FROM activist_radar.release_denials')).toEqual([{ release_id: site.first }]);
      }
      expect(await site.run(`restore --release ${third}`)).toMatchObject({ code: 0 });
      expect(await guests()).toEqual([third, site.second]);
    }, 60_000);

    it('stops when nothing shows whose journal it is, or that it is whole', async () => {
      const none = await lose();
      expect(await site.run(`restore --release ${site.second}`)).toMatchObject({ code: 1, output: expect.stringContaining('they lead to no journal') });
      expect(await none.guests()).toEqual([]);

      remote.db = none.lost;
      site.env.ACTIVIST_RESTORE_ID = RESTORE_ID;
      await turnOn();
      expect(await site.run(`withdraw --release ${site.first} --reason "wrong numbers"`)).toMatchObject({ code: 0 });
      const again = await lose();
      const check = async (output: RegExp, changes?: NodeJS.ProcessEnv) => {
        expect(await site.run(`restore --release ${site.second}`, changes)).toMatchObject({ code: 1, output: expect.stringMatching(output) });
        expect(await again.guests()).toEqual([]);
        expect(await again.query('SELECT 1 FROM activist_radar.releases UNION ALL SELECT 1 FROM activist_radar.release_denials')).toEqual([]);
      };
      await check(/ACTIVIST_PUBLICATION_ENVIRONMENT is not the environment of this journal/, { ACTIVIST_PUBLICATION_ENVIRONMENT: 'production' });
      await check(/is not the key that signed this journal/, { ACTIVIST_JOURNAL_PRIVATE_KEY: newKey() });
      const receipt = site.receipts.objects.get(RECEIPT)!;
      site.receipts.objects.delete(RECEIPT);
      await check(/There is no receipt/);
      site.receipts.objects.set(RECEIPT, receipt);
      const last = site.bucket.objects.get(`${JOURNAL}00000003.json`)!;
      site.bucket.objects.delete(`${JOURNAL}00000003.json`);
      await check(/no longer has the entry of generation 3/);
      site.bucket.objects.set(`${JOURNAL}00000003.json`, last);
      expect(await site.run(`restore --release ${site.second}`)).toMatchObject({ code: 0 });
      expect(await again.guests()).toEqual([site.second]);
    }, 60_000);

    it('rebuilds every filing row of both releases, with trades, positions and clusters in them', async () => {
      await lose(); // Its place is taken by a site with the frozen releases A and B.
      for (const name of ['p', 'a', 'b'] as const) {
        await writeFixtureFiles(site.f.dir, name);
        for (const content of fixtureFiles(name).values()) site.bucket.objects.set(`activist-radar/inputs/sha256/${sha256String(content)}`, Buffer.from(content));
        if (name !== 'p') await buildRelease({ ...fixtureBuild(site.f.dir, name), databaseUrl: DATABASE_URL });
      }
      expect(await site.run('turn-on --release fixture-b')).toMatchObject({ code: 0 });
      const { lost, guests } = await lose();
      const rows = async (db: PGlite) => ({ a: await filingRows(db, 'fixture-a'), b: await filingRows(db, 'fixture-b') });
      const original = await rows(lost);
      for (const table of ['form4_trades', 'form4_clusters', 'form13f_positions', 'form13f_overlap_edges']) expect(original.b[table]!.length, table).toBeGreaterThan(0);
      expect(await site.run('restore --release fixture-b')).toMatchObject({ code: 0 });
      expect(await guests()).toEqual(['fixture-b', 'fixture-a']);
      expect(await rows(remote.db!)).toEqual(original);
    }, 60_000);
  });
});
