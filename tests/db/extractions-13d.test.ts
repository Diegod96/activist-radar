/**
 * Phase 2 offline extraction join: `pnpm build` selects only the active profile's
 * content-addressed sidecars (`cache/extractions/<cacheKey>.json`, keyed by the same
 * `reconstructCampaignAndCacheKey` that `pnpm extract` uses), verifies citations
 * deterministically, freezes them into the manifest and serves them through SnapshotManager.
 * Offline: committed fixtures, no SEC or LLM calls.
 */
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MANIFEST_FILE,
  ManifestVerificationError,
  buildRelease,
  readCurrentPointer,
  releasesDirFor,
} from '../../src/db/builder.ts';
import { openDatabase } from '../../src/db/pg-client.ts';
import { SAMPLE_INPUTS_DIR } from '../../src/db/snapshot-provenance.ts';
import { SnapshotManager } from '../../src/db/snapshot-manager.ts';
import {
  deriveParserConfigDigest,
  reconstructCampaign,
  reconstructCampaignAndCacheKey,
  type ReconstructCampaignInput,
} from '../../src/ingest/13d/state-machine.ts';
import {
  RECONSTRUCTION_VERSION,
  THESIS_13D_PROMPT_VERSION,
  THESIS_13D_SCHEMA_VERSION,
  VERIFIER_VERSION,
  parsePinnedAiProfile,
} from '../../src/shared/ai-profile.ts';
import {
  CampaignDetailSchema,
  PENDING_CAMPAIGN_EXTRACTION,
  type CampaignExtractionSidecar,
  type ThesisCatalyst,
} from '../../src/shared/contracts.ts';

const FIXTURE_PATH = fileURLToPath(new URL('../fixtures/phase1-campaigns.json', import.meta.url));
const PHASE1: ReconstructCampaignInput[] = JSON.parse(await readFile(FIXTURE_PATH, 'utf8'));
const [STARBOARD_INPUT, ELLIOTT_INPUT, SABA_INPUT] = PHASE1 as [
  ReconstructCampaignInput,
  ReconstructCampaignInput,
  ReconstructCampaignInput,
];

const PROFILE = 'anthropic:claude-sonnet-5-5-20260929';
const OTHER_PROFILE = 'openai:gpt-5.2-2026-08-01';

const STARBOARD = '0001944048:0001517137';
const ELLIOTT = '0000092380:0001791786';
const SABA = '0001864843:0001510281';
const ACME = '0000320193:0001336528';
const EMPTY = '0000789019:0001336528';

function singleFilingCampaign(campaignKey: string, accession: string, filingDate: string, item4Text: string): ReconstructCampaignInput {
  const [issuerCik, lead] = campaignKey.split(':') as [string, string];
  return {
    campaignKey,
    issuerCik,
    ticker: null,
    issuerName: `Issuer ${issuerCik}`,
    leadReportingGroupKey: lead,
    leadActivistName: 'Pershing Square Capital Management, L.P.',
    filings: [
      {
        accession,
        formType: 'SCHEDULE 13D',
        amendmentNo: 0,
        filingDate,
        edgarAcceptanceTime: `${filingDate}T16:05:00-05:00`,
        previouslyFiledFlag: false,
        item4Text,
        item4Blocks: [],
        reportingPersons: [],
        exhibits: [],
        exhibitBlocks: [],
        edgarUrl: `https://www.sec.gov/Archives/edgar/data/${Number(issuerCik)}/${accession.replace(/-/g, '')}/`,
      },
    ],
  };
}

/** Oversized-evidence campaign (withheld_input_too_large) and one with no Item 4 text at all (skipped_empty_scope). */
const ACME_INPUT = singleFilingCampaign(
  ACME,
  '0000950123-25-000101',
  '2025-01-10',
  'The Reporting Persons intend to engage with the Board regarding capital allocation.',
);
const EMPTY_INPUT = singleFilingCampaign(EMPTY, '0000950123-25-000102', '2025-01-03', '');
const ALL_INPUTS = [...PHASE1, ACME_INPUT, EMPTY_INPUT];
const BUNDLE_REL = 'raw/13d/campaigns.json';

const STARBOARD_CATALYSTS: ThesisCatalyst[] = [
  {
    catalystType: 'board_representation',
    actionStance: 'demanding',
    summary: 'Starboard seeks board seats to drive a strategic review.',
    paragraphIds: ['0000921895-25-000214:item4:0', '0000921895-25-000498:item4:0'],
  },
  {
    catalystType: 'capital_allocation',
    actionStance: 'proposing',
    summary: 'The letter proposes a capital return program.',
    paragraphIds: ['0000921895-25-000498-EX99-p0-b0', '0000921895-25-000498-EX99-p0-b1'],
  },
];

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function cacheKeyFor(input: ReconstructCampaignInput, profile: string = PROFILE): string {
  return reconstructCampaignAndCacheKey(input, profile).extractionCacheKey;
}

function sidecarRel(cacheKey: string): string {
  return `cache/extractions/${cacheKey}.json`;
}

function makeSidecar(
  input: ReconstructCampaignInput,
  status: CampaignExtractionSidecar['status'],
  catalysts: ThesisCatalyst[],
  profile: string = PROFILE,
): CampaignExtractionSidecar {
  const { detail, extractionCacheKey } = reconstructCampaignAndCacheKey(input, profile);
  const pinned = parsePinnedAiProfile(profile);
  return {
    schemaVersion: THESIS_13D_SCHEMA_VERSION,
    promptVersion: THESIS_13D_PROMPT_VERSION,
    verifierVersion: VERIFIER_VERSION,
    reconstructionVersion: RECONSTRUCTION_VERSION,
    parserConfigDigest: deriveParserConfigDigest(detail),
    cacheKey: extractionCacheKey,
    campaignKey: input.campaignKey,
    aiProfile: pinned.profileId,
    provider: pinned.provider,
    configuredPinnedModelId: pinned.configuredPinnedModelId,
    structuredOutputMethod: pinned.structuredOutputMethod,
    generationParams: { ...pinned.generationParams },
    extractionScope: detail.campaign.extractionScope,
    status,
    catalysts,
    verifierErrors: status === 'withheld_extraction_failed' ? ['catalyst 0 cites an unknown paragraph'] : [],
    refusalReason: null,
    attemptCount: status === 'withheld_input_too_large' ? 0 : 2,
    extractedAt: '2026-12-05T10:00:00.000Z',
  };
}

async function writeData(dataDir: string, rel: string, value: unknown): Promise<void> {
  await writeFile(join(dataDir, SAMPLE_INPUTS_DIR, ...rel.split('/')), typeof value === 'string' ? value : JSON.stringify(value, null, 2));
}

async function makeDataDir(): Promise<string> {
  const dataDir = await mkdtemp(join(tmpdir(), 'ar-extractions-'));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  await mkdir(join(dataDir, SAMPLE_INPUTS_DIR, 'raw', '13d'), { recursive: true });
  await mkdir(join(dataDir, SAMPLE_INPUTS_DIR, 'cache', 'extractions'), { recursive: true });
  await writeData(dataDir, BUNDLE_REL, ALL_INPUTS);
  // Active-profile sidecars: Starboard (valid), Elliott (withheld), Acme (too large); Saba has none.
  await writeData(dataDir, sidecarRel(cacheKeyFor(STARBOARD_INPUT)), makeSidecar(STARBOARD_INPUT, 'citations_valid', STARBOARD_CATALYSTS));
  await writeData(dataDir, sidecarRel(cacheKeyFor(ELLIOTT_INPUT)), makeSidecar(ELLIOTT_INPUT, 'withheld_extraction_failed', []));
  await writeData(dataDir, sidecarRel(cacheKeyFor(ACME_INPUT)), makeSidecar(ACME_INPUT, 'withheld_input_too_large', []));
  return dataDir;
}

/** Sidecars that must never be selected: another model's, and one keyed to stale evidence. */
async function writeForeignSidecars(dataDir: string): Promise<string[]> {
  const otherModel = makeSidecar(STARBOARD_INPUT, 'citations_valid', STARBOARD_CATALYSTS.slice(0, 1), OTHER_PROFILE);
  const staleInput = { ...SABA_INPUT, filings: SABA_INPUT.filings.slice(0, 1) };
  const stale = makeSidecar(staleInput, 'citations_valid', []);
  await writeData(dataDir, sidecarRel(otherModel.cacheKey), otherModel);
  await writeData(dataDir, sidecarRel(stale.cacheKey), stale);
  return [sidecarRel(otherModel.cacheKey), sidecarRel(stale.cacheKey)];
}

async function startManager(dataDir: string): Promise<SnapshotManager> {
  const manager = new SnapshotManager({ releasesDir: releasesDirFor(dataDir), pollIntervalMs: 60_000 });
  cleanups.push(() => manager.close());
  await manager.start();
  return manager;
}

const pinned = parsePinnedAiProfile(PROFILE);
/** Names the private build input, so the reader never returns it. */
const PRIVATE = { cacheKey: null, aiProfile: null, provider: null, modelId: null };

/** Which sidecar and model each stored extraction came from. */
async function storedProvenance(dataDir: string): Promise<Record<string, unknown>> {
  const db = await openDatabase({ releasesDir: releasesDirFor(dataDir) });
  try {
    const rows = await db.withConnection((conn) => conn.query(
      'SELECT campaign_key, cache_key, ai_profile, provider, model_id FROM activist_radar.campaign_extractions_13d'));
    return Object.fromEntries(rows.map(({ campaign_key, ...row }) => [campaign_key, row]));
  } finally {
    await db.close();
  }
}

describe('Phase 2 Schedule 13D extraction join', () => {
  it('joins only the active profile sidecars by reconstructCampaignAndCacheKey and serves them', async () => {
    const dataDir = await makeDataDir();
    const foreign = await writeForeignSidecars(dataDir);
    const manifest = await buildRelease({ dataDir, sourceMode: 'sample_fixtures', releaseId: 'rel-1', activeAiProfile: PROFILE });

    const expectedSidecars = [STARBOARD_INPUT, ELLIOTT_INPUT, ACME_INPUT].map((i) => sidecarRel(cacheKeyFor(i))).sort();
    expect(manifest.schemaVersion).toBe('phase4.0');
    expect(manifest.activeAiProfile).toBe(PROFILE);
    expect(manifest.inputs.map((i) => [i.path, i.kind])).toEqual([
      ...expectedSidecars.map((path) => [path, 'extraction']),
      [BUNDLE_REL, 'raw'],
    ]);
    for (const path of foreign) expect(manifest.inputs.map((i) => i.path)).not.toContain(path);

    expect(await storedProvenance(dataDir)).toEqual(Object.fromEntries(ALL_INPUTS.map((input) => [input.campaignKey, {
      cache_key: cacheKeyFor(input), ai_profile: PROFILE, provider: pinned.provider, model_id: pinned.modelId,
    }])));

    const manager = await startManager(dataDir);
    const list = await manager.getCampaigns();
    expect(list.data.campaigns.map((c) => [c.campaignKey, c.extractionStatus, c.catalystCount])).toEqual([
      [SABA, 'pending_extraction', 0],
      [STARBOARD, 'citations_valid', 2],
      [ELLIOTT, 'withheld_extraction_failed', 0],
      [ACME, 'withheld_input_too_large', 0],
      [EMPTY, 'skipped_empty_scope', 0],
    ]);

    const detail = async (key: string) => {
      const envelope = await manager.getCampaignDetail(key);
      expect(CampaignDetailSchema.parse(JSON.parse(JSON.stringify(envelope!.data)))).toEqual(envelope!.data);
      return envelope!.data;
    };

    const starboard = await detail(STARBOARD);
    expect(starboard.extraction).toEqual({
      status: 'citations_valid',
      ...PRIVATE,
      extractedAt: '2026-12-05T10:00:00.000Z',
      catalysts: STARBOARD_CATALYSTS,
      withheldReason: null,
    });
    const evidenceIds = new Set(starboard.currentActiveEvidence.map((p) => p.id));
    expect(starboard.extraction.catalysts.flatMap((c) => c.paragraphIds).every((id) => evidenceIds.has(id))).toBe(true);
    // Everything except the extraction fields matches the pure state machine.
    const reconstructed = reconstructCampaign(STARBOARD_INPUT);
    expect({ ...starboard, extraction: reconstructed.extraction, campaign: reconstructed.campaign }).toEqual(reconstructed);
    expect(starboard.campaign).toEqual({ ...reconstructed.campaign, extractionStatus: 'citations_valid', catalystCount: 2 });

    const elliott = await detail(ELLIOTT);
    expect(elliott.extraction).toMatchObject({ status: 'withheld_extraction_failed', catalysts: [], ...PRIVATE });
    expect(elliott.extraction.withheldReason).toMatch(/could not be verified against the filing/);
    expect(elliott.extraction.withheldReason).not.toMatch(/catalyst 0|unknown paragraph|Error|stack/);

    expect((await detail(ACME)).extraction).toMatchObject({
      status: 'withheld_input_too_large',
      catalysts: [],
      withheldReason: 'Filing evidence exceeds the extraction length limit; review the source paragraphs directly.',
    });

    expect((await detail(SABA)).extraction).toEqual({
      status: 'pending_extraction',
      ...PRIVATE,
      extractedAt: null,
      catalysts: [],
      withheldReason: null,
    });
    const empty = await detail(EMPTY);
    expect(empty.currentActiveEvidence).toEqual([]);
    expect(empty.extraction).toMatchObject({ status: 'skipped_empty_scope', ...PRIVATE, catalysts: [] });

    const keys = async (options: Parameters<SnapshotManager['getCampaigns']>[0]) =>
      (await manager.getCampaigns(options)).data.campaigns.map((c) => c.campaignKey);
    expect(await keys({ extractionStatus: 'citations_valid' })).toEqual([STARBOARD]);
    expect(await keys({ extractionStatus: 'pending_extraction' })).toEqual([SABA]);
    expect(await keys({ extractionStatus: 'withheld_extraction_failed' })).toEqual([ELLIOTT]);
    expect(await keys({ extractionStatus: 'withheld_input_too_large', q: 'issuer 0000320193' })).toEqual([ACME]);
    expect(await keys({ extractionStatus: 'citations_valid', uncertaintyState: 'uncertain_amendment_target' })).toEqual([]);
    const filtered = await manager.getCampaigns({ extractionStatus: 'citations_valid' });
    expect(filtered.data.summary.totalCampaigns).toBe(5);
  });

  it('with no active profile every campaign is pending, matches PENDING_CAMPAIGN_EXTRACTION and no sidecar is frozen', async () => {
    const dataDir = await makeDataDir();
    const manifest = await buildRelease({ dataDir, sourceMode: 'sample_fixtures', releaseId: 'rel-1' });
    expect(manifest.activeAiProfile).toBeNull();
    expect(manifest.inputs.map((i) => i.path)).toEqual([BUNDLE_REL]);

    const manager = await startManager(dataDir);
    for (const input of ALL_INPUTS) {
      const data = (await manager.getCampaignDetail(input.campaignKey))!.data;
      expect(data).toEqual(reconstructCampaign(input));
      expect(data.extraction).toEqual(PENDING_CAMPAIGN_EXTRACTION);
    }
    expect((await manager.getCampaigns({ extractionStatus: 'pending_extraction' })).data.campaigns).toHaveLength(ALL_INPUTS.length);
  });

  it('accepts an empty verified catalyst list for a campaign with evidence', async () => {
    const dataDir = await makeDataDir();
    const empty = makeSidecar(STARBOARD_INPUT, 'citations_valid', []);
    await writeData(dataDir, sidecarRel(empty.cacheKey), empty);
    await buildRelease({ dataDir, sourceMode: 'sample_fixtures', releaseId: 'rel-empty', activeAiProfile: PROFILE });
    const manager = await startManager(dataDir);
    expect((await manager.getCampaignDetail(STARBOARD))!.data.extraction).toMatchObject({ status: 'citations_valid', catalysts: [] });
  });

  it.each([
    [
      'cites a paragraph outside current evidence',
      () => makeSidecar(STARBOARD_INPUT, 'citations_valid', [
        { ...STARBOARD_CATALYSTS[0]!, paragraphIds: ['0000921895-25-000214:item4:1'] }, // superseded paragraph
      ]),
      /campaign 0001944048:0001517137.*0000921895-25-000214:item4:1.*allowed paragraph IDs/,
    ],
    [
      'duplicates a citation',
      () => makeSidecar(STARBOARD_INPUT, 'citations_valid', [
        { ...STARBOARD_CATALYSTS[0]!, paragraphIds: Array(2).fill(STARBOARD_CATALYSTS[0]!.paragraphIds[0]) },
      ]),
      /duplicate paragraph ID/,
    ],
    [
      'exceeds the catalyst limit',
      () => makeSidecar(STARBOARD_INPUT, 'citations_valid', Array(21).fill(STARBOARD_CATALYSTS[0])),
      /catalysts.*20/,
    ],
    [
      'misstates the profile',
      () => ({ ...makeSidecar(STARBOARD_INPUT, 'citations_valid', []), aiProfile: OTHER_PROFILE }),
      /aiProfile/,
    ],
    [
      'misstates pinned model metadata',
      () => ({ ...makeSidecar(STARBOARD_INPUT, 'citations_valid', []), configuredPinnedModelId: OTHER_PROFILE }),
      /configuredPinnedModelId/,
    ],
    [
      'reports a refusal as verified',
      () => ({ ...makeSidecar(STARBOARD_INPUT, 'citations_valid', []), refusalReason: 'unavailable' }),
      /Model refused/,
    ],
    [
      'misstates the scope',
      () => ({ ...makeSidecar(STARBOARD_INPUT, 'citations_valid', []), extractionScope: 'incremental_amendment_only' }),
      /extractionScope/,
    ],
    [
      'declares a different cacheKey',
      () => ({ ...makeSidecar(STARBOARD_INPUT, 'citations_valid', []), cacheKey: 'f'.repeat(64) }),
      /declares cacheKey f{64}, expected/,
    ],
    [
      'names a different campaign',
      () => ({ ...makeSidecar(STARBOARD_INPUT, 'citations_valid', []), campaignKey: ELLIOTT }),
      /is for campaign 0000092380:0001791786, expected 0001944048:0001517137/,
    ],
    ['fails the sidecar schema', () => ({ ...makeSidecar(STARBOARD_INPUT, 'citations_valid', []), status: 'verified' }), /failed validation/],
    ['is not JSON', () => '{ not json', /Invalid JSON in build input/],
  ])('fails the build loudly when the active sidecar %s, leaving current.json untouched', async (_label, sidecar, message) => {
    const dataDir = await makeDataDir();
    const releasesDir = releasesDirFor(dataDir);
    await buildRelease({ dataDir, sourceMode: 'sample_fixtures', releaseId: 'rel-good', activeAiProfile: PROFILE });

    await writeData(dataDir, sidecarRel(cacheKeyFor(STARBOARD_INPUT)), sidecar());
    await expect(buildRelease({ dataDir, sourceMode: 'sample_fixtures', releaseId: 'rel-bad', activeAiProfile: PROFILE })).rejects.toThrow(message);
    expect((await readCurrentPointer(releasesDir))?.releaseId).toBe('rel-good');
    expect(existsSync(join(releasesDir, 'rel-bad'))).toBe(false);
  });

  it('--from-manifest replays the frozen extractions after new sidecars arrive and refuses a 1-byte-mutated sidecar', async () => {
    const dataDir = await makeDataDir();
    const releasesDir = releasesDirFor(dataDir);
    const release1 = await buildRelease({ dataDir, sourceMode: 'sample_fixtures', releaseId: 'rel-1', activeAiProfile: PROFILE });
    const manager = await startManager(dataDir);
    const originalList = (await manager.getCampaigns()).data;
    const originalDetails = await Promise.all(ALL_INPUTS.map(async (i) => (await manager.getCampaignDetail(i.campaignKey))!.data));

    // After release 1: Saba's extraction lands, plus another model's and a stale sidecar.
    await writeData(
      dataDir,
      sidecarRel(cacheKeyFor(SABA_INPUT)),
      makeSidecar(SABA_INPUT, 'citations_valid', [
        { catalystType: 'governance_change', actionStance: 'demanding', summary: 'Saba demands a vote.', paragraphIds: ['0001062993-25-006874:item4:0'] },
      ]),
    );
    await writeForeignSidecars(dataDir);

    // Keep a copy outside releases/: rel-1 itself is pruned once two newer releases publish.
    const manifestPath = join(dataDir, 'rel-1-manifest.json');
    await writeFile(manifestPath, await readFile(join(releasesDir, 'rel-1', MANIFEST_FILE)));
    const replay = await buildRelease({ dataDir, sourceMode: 'sample_fixtures', releaseId: 'rel-replay', fromManifestPath: manifestPath, activeAiProfile: OTHER_PROFILE });
    expect(replay.inputs).toEqual(release1.inputs);
    expect(replay.activeAiProfile).toBe(PROFILE);
    await manager.refresh();
    expect((await manager.getCampaigns()).releaseId).toBe('rel-replay');
    expect((await manager.getCampaigns()).data).toEqual(originalList);
    for (const [index, input] of ALL_INPUTS.entries()) {
      expect((await manager.getCampaignDetail(input.campaignKey))!.data).toEqual(originalDetails[index]);
    }
    expect((await manager.getCampaignDetail(SABA))!.data.extraction.status).toBe('pending_extraction');

    // A fresh (non-manifest) build does pick up Saba's new sidecar.
    await buildRelease({ dataDir, sourceMode: 'sample_fixtures', releaseId: 'rel-2', activeAiProfile: PROFILE });
    await manager.refresh();
    expect((await manager.getCampaignDetail(SABA))!.data.extraction).toMatchObject({ status: 'citations_valid', catalysts: [expect.any(Object)] });

    // Flip one byte (same size) of a sidecar frozen in release 1.
    const starboardSidecar = sidecarRel(cacheKeyFor(STARBOARD_INPUT));
    const absPath = join(dataDir, SAMPLE_INPUTS_DIR, ...starboardSidecar.split('/'));
    const bytes = await readFile(absPath);
    bytes[bytes.indexOf('board seats')] = 'B'.charCodeAt(0);
    await writeFile(absPath, bytes);
    const tampered = await buildRelease({ dataDir, sourceMode: 'sample_fixtures', releaseId: 'rel-tampered', fromManifestPath: manifestPath }).catch(
      (error: unknown) => error,
    );
    expect(tampered).toBeInstanceOf(ManifestVerificationError);
    const problems = (tampered as ManifestVerificationError).problems;
    expect(problems).toHaveLength(1);
    expect(problems[0]!.startsWith(`${starboardSidecar}: sha256 `)).toBe(true);
    expect(existsSync(join(releasesDir, 'rel-tampered'))).toBe(false);
    expect((await readCurrentPointer(releasesDir))?.releaseId).toBe('rel-2');

    await rm(absPath);
    await expect(buildRelease({ dataDir, sourceMode: 'sample_fixtures', fromManifestPath: manifestPath })).rejects.toThrow(
      new RegExp(`${cacheKeyFor(STARBOARD_INPUT)}\\.json: missing`),
    );
  }, 30_000);
});
