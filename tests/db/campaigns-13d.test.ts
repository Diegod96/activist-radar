/**
 * Phase 1 Schedule 13D campaigns end to end: raw bundle → deterministic state machine →
 * Postgres/PGlite (`activist_radar.*`) → SnapshotManager reads, pinning, eviction and
 * `--from-manifest` replay. Offline: the fixture is committed, no SEC or LLM calls.
 */
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { MANIFEST_FILE, ManifestVerificationError, buildRelease, releasesDirFor } from '../../src/db/builder.ts';
import { SAMPLE_INPUTS_DIR } from '../../src/db/snapshot-provenance.ts';
import { SnapshotManager } from '../../src/db/snapshot-manager.ts';
import { reconstructCampaign, type ReconstructCampaignInput } from '../../src/ingest/13d/state-machine.ts';
import {
  CampaignDetailSchema,
  CampaignsListDataSchema,
  ReleaseEvictedError,
} from '../../src/shared/contracts.ts';

const FIXTURE_PATH = fileURLToPath(new URL('../fixtures/phase1-campaigns.json', import.meta.url));
const FIXTURE: ReconstructCampaignInput[] = JSON.parse(await readFile(FIXTURE_PATH, 'utf8'));

const STARBOARD = '0001944048:0001517137';
const ELLIOTT = '0000092380:0001791786';
const SABA = '0001864843:0001510281';
const BUNDLE_REL = 'raw/13d/campaigns-fixture.json';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function makeDataDir(): Promise<string> {
  const dataDir = await mkdtemp(join(tmpdir(), 'ar-campaigns-'));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  await mkdir(join(dataDir, SAMPLE_INPUTS_DIR, 'raw', '13d'), { recursive: true });
  await writeFile(join(dataDir, SAMPLE_INPUTS_DIR, ...BUNDLE_REL.split('/')), await readFile(FIXTURE_PATH));
  return dataDir;
}

async function startManager(dataDir: string): Promise<SnapshotManager> {
  const manager = new SnapshotManager({ releasesDir: releasesDirFor(dataDir), pollIntervalMs: 60_000 });
  cleanups.push(() => manager.close());
  await manager.start();
  return manager;
}

describe('Phase 1 Schedule 13D campaigns release', () => {
  it('builds campaigns into the release and lists them with summary, filters and ordering (no BigInt)', async () => {
    const dataDir = await makeDataDir();
    const manifest = await buildRelease({ dataDir, sourceMode: 'sample_fixtures', releaseId: 'rel-1', builtAt: '2026-12-06T12:00:00.000Z' });
    expect(manifest.schemaVersion).toBe('phase4.0');
    expect(manifest.inputs.map((i) => [i.path, i.kind])).toEqual([[BUNDLE_REL, 'raw']]);
    // Each campaign also surfaces as an Overview row; all three are withheld for a stated reason.
    expect(manifest.stats).toEqual({ watchlistCount: 3, withheldCount: 3, filingCount: 3 });

    const manager = await startManager(dataDir);
    const all = await manager.getCampaigns();
    expect(all).toMatchObject({ releaseId: 'rel-1', builtAt: '2026-12-06T12:00:00.000Z' });
    expect(CampaignsListDataSchema.parse(JSON.parse(JSON.stringify(all.data)))).toEqual(all.data);
    expect(all.data.summary).toEqual({
      totalCampaigns: 3,
      certainCount: 1,
      uncertainCount: 2,
      preXmlLegacyCount: 1,
      withExhibitWarningsCount: 1,
      switchFrom13gCount: 1,
    });
    // latest_acceptance_time DESC: Saba (Apr 2), Starboard (Mar 24), Elliott (Mar 12).
    expect(all.data.campaigns.map((c) => c.campaignKey)).toEqual([SABA, STARBOARD, ELLIOTT]);
    expect(all.data.campaigns[1]).toEqual(reconstructCampaign(FIXTURE[0]!).campaign);
    expect(all.data.campaigns[1]).toMatchObject({
      ticker: 'KVUE',
      has13gSwitch: true,
      filingCount: 3,
      exhibitCount: 3,
      exhibitWarnings: ['local_complex_layout_fallback', 'unresolved_scanned_page', 'unresolved_image_only_exhibit'],
    });
    expect(all.data.campaigns[0]).toMatchObject({
      preXmlLegacyBase: true,
      uncertaintyState: 'uncertain_amendment_target',
      extractionScope: 'incremental_amendment_only',
      latestAmendmentNo: 6,
    });

    const keys = async (options: Parameters<SnapshotManager['getCampaigns']>[0]) =>
      (await manager.getCampaigns(options)).data.campaigns.map((c) => c.campaignKey);
    expect(await keys({ q: 'kvue' })).toEqual([STARBOARD]);
    expect(await keys({ q: 'southwest' })).toEqual([ELLIOTT]);
    expect(await keys({ q: '0001864843' })).toEqual([SABA]);
    expect(await keys({ q: 'ELLIOTT investment' })).toEqual([ELLIOTT]);
    expect(await keys({ q: '0001517137' })).toEqual([STARBOARD]);
    expect(await keys({ uncertaintyState: 'certain' })).toEqual([STARBOARD]);
    expect(await keys({ uncertaintyState: 'uncertain_amendment_target' })).toEqual([SABA, ELLIOTT]);
    expect(await keys({ hasExhibitWarning: 'true' })).toEqual([STARBOARD]);
    expect(await keys({ hasExhibitWarning: 'false' })).toEqual([SABA, ELLIOTT]);
    expect(await keys({ hasExhibitWarning: 'false', uncertaintyState: 'certain' })).toEqual([]);

    const none = await manager.getCampaigns({ q: 'no such issuer' });
    expect(none.data.campaigns).toEqual([]);
    expect(none.data.summary.totalCampaigns).toBe(3);

    const overview = await manager.getOverview({ pillar: '13d' });
    expect(overview.data.items.map((i) => [i.id, i.status])).toEqual([
      [`campaign-${SABA}`, 'withheld'],
      [`campaign-${STARBOARD}`, 'withheld'],
      [`campaign-${ELLIOTT}`, 'withheld'],
    ]);
    expect(overview.data.items[1]?.withheldReason).toMatch(/2 exhibits could not be fully read/);
    expect(overview.data.items[0]?.withheldReason).toMatch(/only incremental amendment text/);
  });

  it.each([
    ['an amendment without a number', { formType: 'SCHEDULE 13D/A', amendmentNo: 0 }, 'filed Schedule 13D/A on'],
    ['a numbered amendment on the form of an initial', { formType: 'SCHEDULE 13D', amendmentNo: 1 }, 'filed Schedule 13D/A Amendment No. 1 on'],
    ['an initial', null, 'filed an initial Schedule 13D on'],
  ] as const)('names %s in the overview for what it is', async (_name, latest, headline) => {
    const dataDir = await makeDataDir();
    const { filings, ...campaign } = FIXTURE[0]!;
    await writeFile(join(dataDir, SAMPLE_INPUTS_DIR, ...BUNDLE_REL.split('/')), JSON.stringify([
      { ...campaign, filings: latest ? [filings[0], { ...filings[1], ...latest }] : [filings[0]] },
    ]));
    await buildRelease({ dataDir, sourceMode: 'sample_fixtures', releaseId: 'rel-1', builtAt: '2026-12-06T12:00:00.000Z' });
    const { data } = await (await startManager(dataDir)).getOverview({ pillar: '13d' });
    expect(data.items.map((item) => item.headline)).toEqual([expect.stringContaining(headline)]);
  });

  it('returns full campaign detail identical to the state machine, and null for unknown keys', async () => {
    const dataDir = await makeDataDir();
    await buildRelease({ dataDir, sourceMode: 'sample_fixtures', releaseId: 'rel-1' });
    const manager = await startManager(dataDir);

    for (const input of FIXTURE) {
      const detail = await manager.getCampaignDetail(input.campaignKey);
      expect(detail?.releaseId).toBe('rel-1');
      expect(detail!.data).toEqual(reconstructCampaign(input));
      expect(CampaignDetailSchema.parse(JSON.parse(JSON.stringify(detail!.data)))).toEqual(detail!.data);
    }

    const starboard = (await manager.getCampaignDetail(STARBOARD))!.data;
    expect(starboard.filings.map((f) => [f.amendmentNo, f.classificationBranch])).toEqual([
      [0, 'initial'],
      [1, 'additive_supplement'],
      [2, 'partial_restatement'],
    ]);
    expect(starboard.filings[0]!.previouslyFiledFlag).toBe(true);
    // Reporting persons stay separate rows; nothing is summed.
    expect(starboard.filings[0]!.reportingPersons.map((p) => [p.name, p.percentOfClass])).toEqual([
      ['Starboard Value LP', 5.03],
      ['Starboard Value and Opportunity Master Fund Ltd', 3.04],
    ]);
    expect(starboard.filings[1]!.exhibits.map((e) => [e.filename, e.docType, e.kind, e.parseQuality])).toEqual([
      ['letter.htm', 'EX-99', 'html', 'local_clean'],
      ['a991_deck.pdf', 'EX-99.1', 'pdf', 'unresolved_scanned_page'],
      ['slides_img.htm', 'EX-99.2', 'html', 'unresolved_image_only_exhibit'],
    ]);
    expect(starboard.filings[1]!.exhibits[1]).toMatchObject({ totalPages: 3, unresolvedScannedPages: [2], complexFallbackPages: [3] });
    const replaced = `${starboard.filings[0]!.accession}:item4:1`;
    expect(starboard.filings[2]!.resolvedTargetParagraphId).toBe(replaced);
    expect(starboard.historyParagraphs.find((p) => p.id === replaced)).toMatchObject({
      state: 'superseded',
      supersededByAccession: starboard.filings[2]!.accession,
    });
    expect(starboard.currentActiveEvidence.map((p) => p.id)).not.toContain(replaced);
    expect(starboard.currentActiveEvidence.every((p) => p.state === 'active')).toBe(true);
    expect(starboard.historyParagraphs).toHaveLength(starboard.currentActiveEvidence.length + 1);
    expect(starboard.resolvedExhibitsDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(starboard.transitions[2]).toMatchObject({ supersededParagraphIds: [replaced], uncertaintyStateAfter: 'certain' });

    const elliott = (await manager.getCampaignDetail(ELLIOTT))!.data;
    expect(elliott.campaign.uncertaintyState).toBe('uncertain_amendment_target');
    expect(elliott.currentActiveEvidence.map((p) => p.state)).toEqual(['verified_incremental', 'verified_incremental']);
    expect(elliott.historyParagraphs.map((p) => p.state)).toEqual([
      'uncertain_current_state',
      'uncertain_current_state',
      'verified_incremental',
      'verified_incremental',
    ]);
    expect(elliott.transitions.map((t) => [t.classificationBranch, t.uncertaintyStateBefore, t.uncertaintyStateAfter])).toEqual([
      ['initial', 'certain', 'certain'],
      ['partial_restatement', 'certain', 'uncertain_amendment_target'],
      ['additive_supplement', 'uncertain_amendment_target', 'uncertain_amendment_target'],
    ]);

    expect(await manager.getCampaignDetail('nonexistent')).toBeNull();
  });

  it('pins ?releaseId= for list and detail and raises ReleaseEvictedError once evicted', async () => {
    const dataDir = await makeDataDir();
    await buildRelease({ dataDir, sourceMode: 'sample_fixtures', releaseId: 'rel-a' });
    const manager = await startManager(dataDir);

    // rel-b drops the Saba campaign.
    await writeFile(join(dataDir, SAMPLE_INPUTS_DIR, ...BUNDLE_REL.split('/')), JSON.stringify(FIXTURE.slice(0, 2)));
    await buildRelease({ dataDir, sourceMode: 'sample_fixtures', releaseId: 'rel-b' });
    await manager.refresh();

    expect((await manager.getCampaigns()).data.summary.totalCampaigns).toBe(2);
    const pinned = await manager.getCampaigns({ releaseId: 'rel-a' });
    expect(pinned.releaseId).toBe('rel-a');
    expect(pinned.data.summary.totalCampaigns).toBe(3);
    expect((await manager.getCampaignDetail(SABA, { releaseId: 'rel-a' }))?.releaseId).toBe('rel-a');
    expect(await manager.getCampaignDetail(SABA)).toBeNull();

    await buildRelease({ dataDir, sourceMode: 'sample_fixtures', releaseId: 'rel-c' });
    await manager.refresh();
    await expect(manager.getCampaigns({ releaseId: 'rel-a' })).rejects.toBeInstanceOf(ReleaseEvictedError);
    const evicted = await manager.getCampaignDetail(SABA, { releaseId: 'rel-a' }).catch((error: unknown) => error);
    expect(evicted).toBeInstanceOf(ReleaseEvictedError);
    expect(evicted).toMatchObject({ requestedReleaseId: 'rel-a', currentReleaseId: 'rel-c' });
    expect((await manager.getCampaigns({ releaseId: 'rel-b' })).releaseId).toBe('rel-b');
  });

  it('--from-manifest replays campaigns identically and refuses a tampered bundle', async () => {
    const dataDir = await makeDataDir();
    const releasesDir = releasesDirFor(dataDir);
    const release1 = await buildRelease({ dataDir, sourceMode: 'sample_fixtures', releaseId: 'rel-1' });
    const manager = await startManager(dataDir);
    const originalList = await manager.getCampaigns();
    const originalDetail = await manager.getCampaignDetail(STARBOARD);

    // A later ingest bundle must not leak into the replay.
    await writeFile(join(dataDir, SAMPLE_INPUTS_DIR, 'raw', '13d', 'later.json'), JSON.stringify(FIXTURE.slice(2)));
    const manifestPath = join(releasesDir, 'rel-1', MANIFEST_FILE);
    const replay = await buildRelease({ dataDir, sourceMode: 'sample_fixtures', releaseId: 'rel-replay', fromManifestPath: manifestPath });
    expect(replay.inputs).toEqual(release1.inputs);
    expect(replay.stats).toEqual(release1.stats);
    await manager.refresh();
    expect((await manager.getCampaigns()).data).toEqual(originalList.data);
    expect((await manager.getCampaignDetail(STARBOARD))!.data).toEqual(originalDetail!.data);

    const bundlePath = join(dataDir, SAMPLE_INPUTS_DIR, ...BUNDLE_REL.split('/'));
    const bytes = await readFile(bundlePath);
    bytes[bytes.indexOf('KVUE')] = 'Q'.charCodeAt(0);
    await writeFile(bundlePath, bytes);
    const tampered = await buildRelease({ dataDir, sourceMode: 'sample_fixtures', releaseId: 'rel-tampered', fromManifestPath: manifestPath }).catch(
      (error: unknown) => error,
    );
    expect(tampered).toBeInstanceOf(ManifestVerificationError);
    expect((tampered as ManifestVerificationError).problems).toEqual([expect.stringMatching(/^raw\/13d\/campaigns-fixture\.json: sha256 /)]);
    expect(existsSync(join(releasesDir, 'rel-tampered'))).toBe(false);

    await rm(bundlePath);
    await expect(buildRelease({ dataDir, sourceMode: 'sample_fixtures', fromManifestPath: manifestPath })).rejects.toThrow(/campaigns-fixture\.json: missing/);
  });

  it('merges filings for one campaign split across several ingest bundles', async () => {
    const dataDir = await makeDataDir();
    const [starboard] = FIXTURE;
    await writeFile(join(dataDir, SAMPLE_INPUTS_DIR, ...BUNDLE_REL.split('/')), JSON.stringify([{ ...starboard, filings: starboard!.filings.slice(0, 2) }]));
    await writeFile(join(dataDir, SAMPLE_INPUTS_DIR, 'raw', '13d', 'zz-later.json'), JSON.stringify([{ ...starboard, filings: starboard!.filings.slice(2) }]));
    await buildRelease({ dataDir, sourceMode: 'sample_fixtures', releaseId: 'rel-1' });
    const manager = await startManager(dataDir);
    expect((await manager.getCampaignDetail(STARBOARD))!.data).toEqual(reconstructCampaign(starboard!));
  });

  it('prefers clean exhibit parses over degraded ones regardless of filename order and preserves non-null ticker (S4)', async () => {
    const dataDir = await makeDataDir();
    const [starboard] = FIXTURE;
    const cleanBundle = [starboard!];
    const degradedBundle = [
      {
        ...starboard!,
        ticker: null,
        filings: starboard!.filings.map((f, idx) =>
          idx === 1
            ? {
                ...f,
                exhibits: f.exhibits.map((e) => ({ ...e, parseState: 'degraded_cloud_failed' as const })),
                exhibitBlocks: [],
              }
            : f,
        ),
      },
    ];
    await writeFile(join(dataDir, SAMPLE_INPUTS_DIR, 'raw', '13d', 'aa-clean.json'), JSON.stringify(cleanBundle));
    await writeFile(join(dataDir, SAMPLE_INPUTS_DIR, 'raw', '13d', 'zz-degraded.json'), JSON.stringify(degradedBundle));
    await rm(join(dataDir, SAMPLE_INPUTS_DIR, ...BUNDLE_REL.split('/')));
    await buildRelease({ dataDir, sourceMode: 'sample_fixtures', releaseId: 'rel-merge-health' });
    const manager = await startManager(dataDir);
    const detail = (await manager.getCampaignDetail(STARBOARD))!.data;
    expect(detail.campaign.ticker).toBe('KVUE');
    expect(detail.filings[1]!.exhibits.every((e) => e.parseState === 'clean')).toBe(true);
  });

  it('orders getCampaigns by UTC instant across mixed timezone offsets (S7)', async () => {
    const dataDir = await makeDataDir();
    const [starboard, elliott] = FIXTURE;
    const earlierInstantHigherClock = {
      ...starboard!,
      filings: [
        {
          ...starboard!.filings[0]!,
          edgarAcceptanceTime: '2025-03-24T17:00:00Z', // 17:00 UTC
        },
      ],
    };
    const laterInstantLowerClock = {
      ...elliott!,
      filings: [
        {
          ...elliott!.filings[0]!,
          edgarAcceptanceTime: '2025-03-24T14:00:00-05:00', // 19:00 UTC (2h later than 17:00Z!)
        },
      ],
    };
    await writeFile(join(dataDir, SAMPLE_INPUTS_DIR, ...BUNDLE_REL.split('/')), JSON.stringify([earlierInstantHigherClock, laterInstantLowerClock]));
    await buildRelease({ dataDir, sourceMode: 'sample_fixtures', releaseId: 'rel-tz-order' });
    const manager = await startManager(dataDir);
    const list = await manager.getCampaigns();
    expect(list.data.campaigns.map((c) => c.campaignKey)).toEqual([ELLIOTT, STARBOARD]);
  });
});
