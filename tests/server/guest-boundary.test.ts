/** What a guest can reach over HTTP in each publication state, against the frozen releases P, A and B in a real database. */
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { exportReleaseSnapshot } from '../../src/cli/export-demo.ts';
import { admitBaseline, confirmPublication, denyRelease, readPublicationBase, rejectPublication } from '../../src/db/publication.ts';
import { rollbackSnapshot } from '../../src/db/refresh-operations.ts';
import { SnapshotManager } from '../../src/db/snapshot-manager.ts';
import { createApp } from '../../src/server/app.ts';
import { parsePinnedAiProfile } from '../../src/shared/ai-profile.ts';
import type { CampaignDetail } from '../../src/shared/contracts.ts';
import { commitFixture, fixture } from '../restore/fixture.ts';
import { createWorld, expected, RESTORE_ID, WORLD_TIMEOUT_MS, type World } from '../restore/world.ts';

/** Written over the private columns of P and A. B is committed later, so it keeps the real values listed below. */
const SENTINELS = { activeAiProfile: 'manifest-profile-sentinel', cache_key: 'cache-key-sentinel', ai_profile: 'profile-sentinel', provider: 'provider-sentinel', model_id: 'model-sentinel' };
/** Written where the build stores the text of a failed parser or cloud client. Only B has an exhibit. */
const PARSER_ERROR = 'parser-error-sentinel /private/build/path';
const { profileId, provider, modelId } = parsePinnedAiProfile(fixture.activeAiProfile);
const PRIVATE_VALUES = [
  ...Object.values(SENTINELS), PARSER_ERROR, profileId, provider, modelId,
  // An extraction input is named after its cache key.
  ...Object.values(expected).flatMap(({ manifest }) => manifest.inputs.flatMap(({ path, sha256 }) => [path, sha256, ...(path.startsWith('cache/') ? [basename(path, '.json')] : [])])),
];
const PRIVATE_KEYS = ['manifest', 'manifest_json', 'inputs', 'activeAiProfile', 'schemaVersion', 'stats', 'sha256'];
/** Part of the public shape, but always null. */
const NULLED_KEYS = ['cacheKey', 'aiProfile', 'provider', 'modelId', 'errorMessage'];
const GUEST_FIELDS = ['builtAt', 'filingCoverage', 'releaseId', 'servedSequence', 'sourceMode'];

type Overlap = { quarter: string; edges: { edgeId: string; managerACik: string }[] };
const a = expected.a.responses as {
  campaignDetails: Record<string, CampaignDetail>; clusterDetails: object; overlapByVariant: Record<string, Overlap>; campaigns: { campaigns: { issuerCik: string }[] };
};
/** Filings in the one campaign of each release. B adds an amendment. */
const FILINGS: Record<string, number> = { 'fixture-p': 1, 'fixture-a': 1, 'fixture-b': 2 };
const [campaignKey, campaignDetail] = Object.entries(a.campaignDetails)[0]!;
const edge = Object.values(a.overlapByVariant).flatMap((variant) => variant.edges)[0]!;
/** One request per data query of the reader. Every one of them finds something in release A. */
const DATA_ROUTES = [
  '/api/overview',
  '/api/campaigns',
  `/api/campaigns/${encodeURIComponent(campaignKey)}`,
  '/api/clusters',
  `/api/clusters/${encodeURIComponent(Object.keys(a.clusterDetails)[0]!)}`,
  '/api/overlap',
  `/api/overlap/edges/${encodeURIComponent(edge.edgeId)}`,
  `/api/overlap/managers/${edge.managerACik}`,
  `/api/tickers/${a.campaigns.campaigns[0]!.issuerCik}/pivot`,
];

let w: World;
beforeEach(async () => {
  // The existing builder tries to prune a release that is still served. The database refuses and the builder only warns.
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  w = await createWorld();
  const { activeAiProfile, ...columns } = SENTINELS;
  await w.query(`UPDATE activist_radar.releases SET active_ai_profile = $1, manifest_json = manifest_json || jsonb_build_object('activeAiProfile', $1::TEXT)`, [activeAiProfile]);
  await w.query('UPDATE activist_radar.campaign_extractions_13d SET cache_key = $1, ai_profile = $2, provider = $3, model_id = $4', Object.values(columns));
}, WORLD_TIMEOUT_MS);

/** Checks every key and string at any depth. */
function expectNoLeak(value: unknown, at = '$'): void {
  if (typeof value === 'string') {
    expect(PRIVATE_VALUES.filter((secret) => value.includes(secret)), at).toEqual([]);
  } else if (value !== null && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      const path = `${at}.${key}`;
      expectNoLeak(key, path);
      if (!Array.isArray(value)) expect(PRIVATE_KEYS, path).not.toContain(key);
      if (NULLED_KEYS.includes(key)) expect(child, path).toBeNull();
      expectNoLeak(child, path);
    }
  }
}

/** A server configured with this restore ID, or without one. Every response is checked for private fields. */
async function serve(restoreId?: string) {
  const manager = new SnapshotManager({ ...w.target, restoreId });
  onTestFinished(() => manager.close());
  await manager.start();
  const app = createApp(manager);
  const get = async (path: string) => {
    const res = await app.request(path);
    const body = JSON.parse(await res.text());
    expectNoLeak(body);
    return { status: res.status, body };
  };
  /** The rows must come from the release that the response names. */
  const expectFilings = async (releaseId: string, query = '') => {
    const list = await get(`/api/campaigns${query}`);
    const detail = await get(`/api/campaigns/${encodeURIComponent(campaignKey)}${query}`);
    expect([list.body.releaseId, detail.body.releaseId]).toEqual([releaseId, releaseId]);
    expect(list.body.data.campaigns.map((c: { filingCount: number }) => c.filingCount)).toEqual([FILINGS[releaseId]]);
    expect(detail.body.data.filings).toHaveLength(FILINGS[releaseId]!);
  };
  return {
    get,
    /** Which release each kind of route serves: current, by ID and unpinned data. */
    async expectServed(releaseId: 'fixture-a' | 'fixture-b' | 'fixture-p', servedSequence: number | null) {
      const { status, body } = await get('/api/releases/current');
      expect(status).toBe(200);
      expect(Object.keys(body).sort()).toEqual(GUEST_FIELDS);
      const { builtAt, filingCoverage } = Object.values(expected).find(({ manifest }) => manifest.releaseId === releaseId)!.manifest;
      expect(body).toEqual({ releaseId, builtAt, sourceMode: 'unknown', filingCoverage, servedSequence });
      expect(await get('/api/health')).toEqual({ status: 200, body: { ok: true, ...body } });
      for (const path of DATA_ROUTES) expect(await get(path), path).toMatchObject({ status: 200, body: { releaseId, builtAt } });
      await expectFilings(releaseId);
    },
    async expectPinned(releaseId: string, servedSequence: number | null) {
      const { status, body } = await get(`/api/releases/by-id/${releaseId}`);
      expect({ status, ...body }).toMatchObject({ status: 200, releaseId, servedSequence });
      expect(Object.keys(body).sort()).toEqual(GUEST_FIELDS);
      const { body: health } = await get(`/api/health?shown=${releaseId}`);
      expect(health.releaseId === releaseId ? health : health.shown).toMatchObject(body);
      for (const path of ['/api/overview', '/api/campaigns', '/api/clusters', '/api/overlap']) {
        expect(await get(`${path}?releaseId=${releaseId}`), path).toMatchObject({ status: 200, body: { releaseId } });
      }
      await expectFilings(releaseId, `?releaseId=${releaseId}`);
    },
    /** The answer for a release that exists but may not be read must match the one for a release that never existed. */
    async expectHidden(releaseId: string, currentReleaseId: string) {
      const byId = await get(`/api/releases/by-id/${releaseId}`);
      expect(byId.status).toBe(404);
      expect(byId).toEqual(await get('/api/releases/by-id/never-existed'));
      expect(JSON.stringify(byId)).not.toContain(releaseId);
      const health = await get(`/api/health?shown=${releaseId}`);
      expect(health).toMatchObject({ status: 200, body: { releaseId: currentReleaseId, shown: null } });
      expect(health).toEqual(await get('/api/health?shown=never-existed'));
      for (const path of DATA_ROUTES) {
        expect(await get(`${path}?releaseId=${releaseId}`), path).toEqual({ status: 409, body: {
          error: 'release_evicted', currentReleaseId, message: 'This snapshot is no longer available.',
        } });
      }
    },
    async expectClosed() {
      expect(await get('/api/health')).toEqual({
        status: 200, body: { ok: true, releaseId: null, builtAt: null, sourceMode: null, filingCoverage: null, servedSequence: null },
      });
      for (const pin of ['fixture-p', 'fixture-a', 'fixture-b']) {
        expect((await get(`/api/health?shown=${pin}`)).body).toMatchObject({ releaseId: null, shown: null });
      }
      const closed = [await get('/api/releases/current')];
      for (const path of DATA_ROUTES) {
        closed.push(await get(path));
        for (const pin of ['fixture-p', 'fixture-a', 'fixture-b']) closed.push(await get(`${path}?releaseId=${pin}`));
      }
      for (const { status, body } of closed) {
        expect({ status, error: body.error }).toEqual({ status: 503, error: 'no_release_published' });
        expect(JSON.stringify(body)).not.toContain('fixture-');
      }
      for (const pin of ['fixture-p', 'fixture-a', 'fixture-b']) expect((await get(`/api/releases/by-id/${pin}`)).status).toBe(404);
    },
  };
}

describe('protected reads', () => {
  it('stay closed before the gate opens, and for any other restore ID', async () => {
    const guest = await serve(RESTORE_ID);
    // The legacy pair is committed and readable, but a protected server never falls back to it.
    expect(await w.legacyGuests()).toEqual(['fixture-a', 'fixture-p', null]);
    await guest.expectClosed();
    await admitBaseline(w.target, w.writer, { current: 'fixture-a', previous: 'fixture-p' });
    await guest.expectClosed();
    await w.admit();
    await guest.expectServed('fixture-a', 0);
    await guest.expectPinned('fixture-p', 0);
    await (await serve('2'.repeat(32))).expectClosed();
    await w.query('SELECT activist_radar.publication_close_reads()');
    await guest.expectClosed();
  });

  it('keep the evidence and citations of an extraction without naming the model or its cached input', async () => {
    await w.admit();
    const { body } = await (await serve(RESTORE_ID)).get(`/api/campaigns/${encodeURIComponent(campaignKey)}`);
    const { extraction, ...evidence } = campaignDetail;
    expect(body.data).toEqual({ ...evidence, extraction: { ...extraction, cacheKey: null, aiProfile: null, provider: null, modelId: null } });
    expect(extraction.catalysts.flatMap((catalyst) => catalyst.paragraphIds).length).toBeGreaterThan(0);
  });

  it('cannot be switched to another path after startup', async () => {
    const options: { releasesDir: string; restoreId?: string } = { ...w.target, restoreId: RESTORE_ID };
    const manager = new SnapshotManager(options);
    onTestFinished(() => manager.close());
    delete options.restoreId;
    expect(await w.legacyGuests()).toEqual(['fixture-a', 'fixture-p', null]);
    expect(await manager.getCurrentInfo()).toBeNull();
    await w.admit();
    options.restoreId = '2'.repeat(32);
    expect(await manager.getCurrentInfo()).toMatchObject({ releaseId: 'fixture-a', servedSequence: 0 });
  });

  it('hide a committed publish or rollback until it is confirmed, then move the pair', async () => {
    await w.admit();
    const guest = await serve(RESTORE_ID);
    const { current: refA } = (await w.db.withConnection(readPublicationBase))!;
    const reserved = await w.commitB();
    expect((await w.pairs()).committed).toBe('fixture-b/fixture-a');
    await guest.expectServed('fixture-a', 0);
    await guest.expectPinned('fixture-p', 0);
    await guest.expectHidden('fixture-b', 'fixture-a');

    await confirmPublication(w.target, w.writer, reserved);
    await guest.expectServed('fixture-b', 1);
    await guest.expectPinned('fixture-a', 1);
    await guest.expectHidden('fixture-p', 'fixture-b');

    const reservation = await w.reserve('rollback', refA);
    expect(await rollbackSnapshot({
      dataDir: w.dataDir, expectedCurrent: 'fixture-b', targetReleaseId: 'fixture-a', reservation, verifyTarget: w.objects.verifyRelease,
    })).toMatchObject({ status: 'rolled_back' });
    expect((await w.pairs()).committed).toBe('fixture-a/-');
    await guest.expectServed('fixture-b', 1);
    await guest.expectPinned('fixture-a', 1);
    await guest.expectHidden('fixture-p', 'fixture-b');

    await confirmPublication(w.target, w.writer, reservation);
    await guest.expectServed('fixture-a', 2);
    await guest.expectPinned('fixture-a', 2);
    // B is hidden by the boundary, not because its rows are gone.
    expect(await w.query(`SELECT release_id FROM activist_radar.releases WHERE release_id = 'fixture-b'`)).toHaveLength(1);
    await guest.expectHidden('fixture-b', 'fixture-a');
    await guest.expectHidden('fixture-p', 'fixture-a');
  }, WORLD_TIMEOUT_MS);

  it('never show a rejected candidate', async () => {
    await w.admit();
    const guest = await serve(RESTORE_ID);
    const reserved = await w.commitB();
    await rejectPublication(w.target, w.writer, { ...reserved, requestedBy: 'fixture-operator', reason: 'Backup did not finish' });
    await guest.expectServed('fixture-a', 0);
    await guest.expectHidden('fixture-b', 'fixture-a');
  }, WORLD_TIMEOUT_MS);

  it('hide a withdrawn previous release, and close completely when the current one is withdrawn', async () => {
    await w.admit();
    const guest = await serve(RESTORE_ID);
    await denyRelease(w.target, 'fixture-p', 'Withdrawn');
    await guest.expectServed('fixture-a', 0);
    await guest.expectHidden('fixture-p', 'fixture-a');
    await denyRelease(w.target, 'fixture-a', 'Withdrawn');
    await guest.expectClosed();
  });

  it('do not fall back to a readable previous release when only the current one is withdrawn', async () => {
    await w.admit();
    const guest = await serve(RESTORE_ID);
    await denyRelease(w.target, 'fixture-a', 'Withdrawn');
    await guest.expectClosed();
  });
});

describe('unprotected reads', () => {
  it('follow the committed pair until a baseline is admitted, then close for good', async () => {
    const guest = await serve();
    await guest.expectServed('fixture-a', null);
    await guest.expectPinned('fixture-p', null);
    await commitFixture(w.dataDir, 'b');
    await guest.expectServed('fixture-b', null);
    await guest.expectHidden('fixture-p', 'fixture-b');
    await admitBaseline(w.target, w.writer, { current: 'fixture-b', previous: 'fixture-a' });
    await guest.expectClosed();
  }, WORLD_TIMEOUT_MS);

  it('say how well an exhibit was read, without the error text of the parser, also in the demo file', async () => {
    const guest = await serve();
    await commitFixture(w.dataDir, 'b');
    expect(await w.query('UPDATE activist_radar.campaign_exhibits_13d SET error_message = $1 RETURNING release_id', [PARSER_ERROR]))
      .toEqual([{ release_id: 'fixture-b' }]);
    for (const path of DATA_ROUTES) await guest.get(path);
    const { body } = await guest.get(`/api/campaigns/${encodeURIComponent(campaignKey)}`);
    const exhibits = (detail: CampaignDetail) => detail.filings.flatMap((filing) => filing.exhibits);
    const { campaignDetails } = expected.b.responses as typeof a;
    expect(exhibits(body.data)).toEqual(exhibits(campaignDetails[campaignKey]!).map((exhibit) => ({ ...exhibit, errorMessage: null })));
    expect(exhibits(body.data)).toHaveLength(1);
    const out = join(w.dataDir, 'demo.json');
    await exportReleaseSnapshot(w.dataDir, out);
    expectNoLeak(JSON.parse(await readFile(out, 'utf8')));
  }, WORLD_TIMEOUT_MS);

  it('export a demo file without private fields, and nothing from a protected database', async () => {
    const out = join(w.dataDir, 'demo.json');
    await exportReleaseSnapshot(w.dataDir, out);
    const payload = JSON.parse(await readFile(out, 'utf8'));
    expectNoLeak(payload);
    expect(payload).toMatchObject({ releaseId: 'fixture-a', servedSequence: null });
    expect(payload.campaignDetails[campaignKey].extraction.catalysts).toEqual(campaignDetail.extraction.catalysts);
    await w.admit();
    await expect(exportReleaseSnapshot(w.dataDir, out)).rejects.toThrow('No release has been published');
  });
});
