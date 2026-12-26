/**
 * `tsx src/cli/export-demo.ts [--out <path>] [--data-dir <path>]`
 *
 * Exports every API response of one real Postgres/PGlite release as a static `DemoSnapshotPayload` for
 * the static demo. With `--data-dir` it reads that directory's current release and its
 * recorded source. Otherwise it builds an enriched sample from the committed fixtures in a
 * temporary directory.
 */
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  DEFAULT_AI_PROFILE,
  RECONSTRUCTION_VERSION,
  THESIS_13D_PROMPT_VERSION,
  THESIS_13D_SCHEMA_VERSION,
  VERIFIER_VERSION,
  cacheKeyOptionsForProfile,
  parsePinnedAiProfile,
} from '../ai/config.ts';
import { bootstrapSampleRelease, campaignSidecarPath, releasesDirFor, type DbLocationOptions } from '../db/builder.ts';
import { SnapshotManager } from '../db/snapshot-manager.ts';
import { SAMPLE_EXTRACTION_TIMESTAMP } from '../ai/sample-provenance.ts';
import { deriveParserConfigDigest, reconstructCampaignAndCacheKey, type ReconstructCampaignInput } from '../ingest/13d/state-machine.ts';
import {
  overviewIssuerCik,
  snapshotMetadata,
  type CampaignExtractionSidecar,
  type ClusterWindow,
  type Form4FilingInput,
  type ThesisCatalyst,
} from '../shared/contracts.ts';
import {
  DemoSnapshotPayloadSchema,
  managerHoldingsKey,
  overlapEdgeKey,
  overlapVariantKey,
  tickerPivotKey,
  type DemoSnapshotPayload,
  type DemoTourTargets,
} from '../shared/demo-contract.ts';

const DEFAULT_DEMO_OUT = 'dist/demo-public/demo-snapshot.json';
const KVUE_CIK = '0001944048';
const WINDOWS: readonly ClusterWindow[] = ['7d', '14d', '30d'];
const FIXTURES_DIR = fileURLToPath(new URL('../../tests/fixtures/', import.meta.url));

interface ExportDemoOptions {
  out?: string;
  /** Read this already-built data directory instead of building the sample release. */
  dataDir?: string;
  /** Optional Postgres connection string; defaults to local PGlite when omitted. */
  databaseUrl?: string;
}

export async function exportDemoSnapshot(options: ExportDemoOptions = {}): Promise<DemoSnapshotPayload> {
  const out = options.out ?? DEFAULT_DEMO_OUT;
  if (options.dataDir) return exportReleaseSnapshot(options.dataDir, out, { databaseUrl: options.databaseUrl });
  const dataDir = await mkdtemp(join(tmpdir(), 'ar-demo-'));
  try {
    await buildSampleDemoRelease(dataDir, undefined, { databaseUrl: options.databaseUrl });
    return await exportReleaseSnapshot(dataDir, out, { databaseUrl: options.databaseUrl });
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}

/** Reads the current release of `dataDir`, validates the payload and writes it atomically to `out`. */
export async function exportReleaseSnapshot(
  dataDir: string,
  out: string,
  options?: DbLocationOptions,
): Promise<DemoSnapshotPayload> {
  const manager = new SnapshotManager({
    releasesDir: releasesDirFor(dataDir),
    databaseUrl: options?.databaseUrl,
    pollIntervalMs: 60_000,
  });
  try {
    await manager.start();
    const payload = DemoSnapshotPayloadSchema.parse(await collectDemoPayload(manager));
    const json = JSON.stringify(payload);
    if (/"cusip"/i.test(json)) throw new Error('Demo snapshot must not contain raw CUSIP fields');
    await mkdir(dirname(out), { recursive: true });
    const tmp = `${out}.${process.pid}.tmp`;
    await writeFile(tmp, json);
    await rename(tmp, out);
    return payload;
  } finally {
    await manager.close();
  }
}

/** Queries every endpoint variant of the manager's current release. */
async function collectDemoPayload(manager: SnapshotManager): Promise<DemoSnapshotPayload> {
  const info = await manager.getCurrentInfo();
  if (!info) throw new Error('No release has been published in this data directory. Run `pnpm build` first.');
  const releaseId = info.releaseId;
  const pinned = { releaseId };
  const data = async <T>(envelope: Promise<{ data: T } | null>): Promise<T | null> => (await envelope)?.data ?? null;

  const overview = (await manager.getOverview(pinned)).data;
  const campaigns = (await manager.getCampaigns(pinned)).data;
  const campaignDetails: DemoSnapshotPayload['campaignDetails'] = {};
  for (const c of campaigns.campaigns) campaignDetails[c.campaignKey] = (await data(manager.getCampaignDetail(c.campaignKey, pinned)))!;

  const clustersByWindow = {} as DemoSnapshotPayload['clustersByWindow'];
  const clusterDetails: DemoSnapshotPayload['clusterDetails'] = {};
  for (const window of WINDOWS) {
    clustersByWindow[window] = (await manager.getClusters({ ...pinned, window })).data;
    for (const c of clustersByWindow[window].clusters) {
      clusterDetails[c.clusterId] ??= (await data(manager.getClusterDetail(c.clusterId, pinned)))!;
    }
  }

  const availableQuarters = (await manager.getOverlap(pinned)).data.availableQuarters;
  const overlapByVariant: DemoSnapshotPayload['overlapByVariant'] = {};
  const overlapEdgeDetails: DemoSnapshotPayload['overlapEdgeDetails'] = {};
  const managerHoldings: DemoSnapshotPayload['managerHoldings'] = {};
  for (const quarter of availableQuarters) {
    for (const commonStockOnly of [false, true]) {
      const variant = (await manager.getOverlap({ ...pinned, quarter, commonStockOnly })).data;
      overlapByVariant[overlapVariantKey(quarter, commonStockOnly)] = variant;
      for (const e of variant.edges) {
        overlapEdgeDetails[overlapEdgeKey(e.edgeId, commonStockOnly)] = (await data(
          manager.getOverlapEdgeDetail(e.edgeId, { ...pinned, commonStockOnly }),
        ))!;
      }
      for (const m of variant.managers) {
        managerHoldings[managerHoldingsKey(m.managerCik, quarter, commonStockOnly)] = (await data(
          manager.getManagerHoldings(m.managerCik, { ...pinned, quarter, commonStockOnly }),
        ))!;
      }
    }
  }

  const issuers = new Set<string>([
    ...overview.items.flatMap((i) => overviewIssuerCik(i) ?? []),
    ...campaigns.campaigns.map((c) => c.issuerCik),
    ...Object.values(clusterDetails).map((d) => d.cluster.issuerCik),
    ...Object.values(managerHoldings).flatMap((h) => h.positions.flatMap((p) => p.issuerCik ?? [])),
  ]);
  const tickerPivots: DemoSnapshotPayload['tickerPivots'] = {};
  for (const issuerCik of [...issuers].sort()) {
    for (const quarter of [undefined, ...availableQuarters]) {
      const pivot = await data(manager.getTickerPivot(issuerCik, { ...pinned, quarter }));
      if (pivot) tickerPivots[tickerPivotKey(issuerCik, quarter)] = pivot;
    }
  }

  return {
    formatVersion: 1,
    sourceMode: snapshotMetadata(info.manifest).sourceMode,
    releaseId,
    builtAt: info.builtAt,
    manifest: info.manifest,
    tour: pickTour(campaigns, clustersByWindow, overlapByVariant, availableQuarters),
    overview,
    campaigns,
    campaignDetails,
    clustersByWindow,
    clusterDetails,
    overlapByVariant,
    overlapEdgeDetails,
    managerHoldings,
    tickerPivots,
    availableQuarters,
  };
}

function pickTour(
  campaigns: DemoSnapshotPayload['campaigns'],
  clustersByWindow: DemoSnapshotPayload['clustersByWindow'],
  overlapByVariant: DemoSnapshotPayload['overlapByVariant'],
  availableQuarters: string[],
): DemoTourTargets {
  const edge = availableQuarters
    .flatMap((q) => overlapByVariant[overlapVariantKey(q, false)]?.edges ?? [])
    .sort((a, b) => b.overlapPct - a.overlapPct || b.quarterLabel.localeCompare(a.quarterLabel))[0];
  const valid = campaigns.campaigns.filter((c) => c.extractionStatus === 'citations_valid');
  const campaign = valid.find((c) => c.issuerCik === KVUE_CIK) ?? valid[0];
  const verified = (['14d', '7d', '30d'] as const).flatMap((w) => clustersByWindow[w].clusters.filter((c) => c.status === 'verified'));
  const cluster = verified.find((c) => c.issuerCik === KVUE_CIK) ?? verified[0];
  return {
    overlap: edge && {
      quarter: edge.quarterLabel,
      edgeId: edge.edgeId,
      label: `${edge.managerAName} ↔ ${edge.managerBName}: ${edge.overlapPct.toFixed(1)}% overlap (${edge.quarterLabel})`,
    },
    campaign: campaign && {
      campaignKey: campaign.campaignKey,
      label: `${campaign.leadActivistName} at ${campaign.ticker ?? campaign.issuerName}`,
    },
    cluster: cluster && {
      window: cluster.window,
      clusterId: cluster.clusterId,
      label: `${cluster.distinctOfficerCount} officers bought ${cluster.ticker ?? cluster.issuerName} (${cluster.window} window)`,
    },
  };
}

// ---------------------------------------------------------------------------
// Enriched sample release (demo only; committed fixtures stay untouched)
// ---------------------------------------------------------------------------

/** Two non-10b5-1 open-market officer purchases at Kenvue, so KVUE spans 13F, Form 4 and 13D. */
const KVUE_FORM4_FILINGS: Form4FilingInput[] = [
  kvuePurchase('0001960001-26-000601', '2026-11-18', '2026-11-18T21:12:00.000Z', {
    cik: '0001960001',
    name: 'HARTWELL MICHAEL J',
    title: 'Chief Executive Officer',
    relationships: ['DIRECTOR', 'OFFICER'],
    isDirector: true,
    transDate: '2026-11-17',
    shares: 4500,
    price: 21.85,
  }),
  kvuePurchase('0001960002-26-000602', '2026-11-19', '2026-11-19T20:41:00.000Z', {
    cik: '0001960002',
    name: 'OKONKWO PRIYA',
    title: 'Chief Financial Officer',
    relationships: ['OFFICER'],
    isDirector: false,
    transDate: '2026-11-18',
    shares: 2300,
    price: 21.9,
  }),
];

function kvuePurchase(
  accession: string,
  filingDate: string,
  edgarAcceptanceTime: string,
  o: { cik: string; name: string; title: string; relationships: string[]; isDirector: boolean; transDate: string; shares: number; price: number },
): Form4FilingInput {
  return {
    accession,
    formType: '4',
    sourceKind: 'daily_xml',
    timestampPrecision: 'acceptance_datetime',
    issuerCik: KVUE_CIK,
    issuerName: 'Kenvue Inc.',
    ticker: 'KVUE',
    filingDate,
    edgarAcceptanceTime,
    dateOfOrigSub: null,
    aff10b5One: '0',
    remarks: null,
    reportingOwners: [
      {
        cik: o.cik,
        name: o.name,
        relationships: o.relationships,
        isOfficer: true,
        isDirector: o.isDirector,
        isTenPercentOwner: false,
        officerTitle: o.title,
      },
    ],
    footnotes: [
      {
        id: 'F1',
        text: `The shares were purchased in multiple open market transactions at prices ranging from $${(o.price - 0.1).toFixed(2)} to $${(o.price + 0.1).toFixed(2)}. The price reported is a weighted average price.`,
      },
    ],
    transactions: [
      {
        lineId: `${accession}:ND:1`,
        accession,
        securityTitle: 'Common Stock',
        transDate: o.transDate,
        transCode: 'P',
        acquiredDisposedCode: 'A',
        shares: o.shares,
        pricePerShare: o.price,
        directOrIndirect: 'D',
        natureOfOwnership: null,
        footnoteIds: ['F1'],
      },
    ],
    // Required URI field. Identify the sample locally without inventing an SEC destination.
    edgarUrl: `urn:activist-radar:sample:${accession}`,
  };
}

/** Catalysts grounded in each campaign's current active Item 4 / exhibit paragraphs. */
const SAMPLE_CATALYSTS: Record<string, ThesisCatalyst[]> = {
  '0001944048:0001517137': [
    {
      catalystType: 'operational_improvement',
      actionStance: 'proposing',
      summary:
        'Starboard sees significant opportunities to improve margins and reduce corporate overhead, citing an adjusted operating margin of 21.6% versus a 24.9% peer median.',
      paragraphIds: ['0000921895-25-000498-EX99-p0-b2', '0000921895-25-000498-EX99.1-p3-b0', '0000921895-25-000811:item4:0'],
    },
    {
      catalystType: 'strategic_alternatives',
      actionStance: 'exploring',
      summary: 'Discussions with the Board include a review of strategic alternatives for the skin health segment.',
      paragraphIds: ['0000921895-25-000811:item4:0'],
    },
    {
      catalystType: 'board_representation',
      actionStance: 'proposing',
      summary:
        'Starboard seeks to refresh the Board with consumer health operators, including the appointment of two independent directors.',
      paragraphIds: ['0000921895-25-000498-EX99-p0-b2', '0000921895-25-000811:item4:0'],
    },
  ],
  '0000092380:0001791786': [
    {
      catalystType: 'board_representation',
      actionStance: 'demanding',
      summary: 'Elliott requested a special meeting of shareholders to elect ten director candidates it nominated.',
      paragraphIds: ['0001193125-25-058236:item4:0'],
    },
    {
      catalystType: 'governance_change',
      actionStance: 'exploring',
      summary: 'Elliott intends to continue discussions on governance and Board composition and may nominate directors.',
      paragraphIds: ['0001193125-25-031902:item4:0'],
    },
  ],
  '0001864843:0001510281': [
    {
      catalystType: 'capital_allocation',
      actionStance: 'proposing',
      summary: 'Saba submitted a shareholder proposal asking the Board to run a tender offer for all common shares at or near NAV.',
      paragraphIds: ['0001062993-25-002291:item4:0'],
    },
    {
      catalystType: 'board_representation',
      actionStance: 'proposing',
      summary: 'Saba gave notice that it intends to nominate four Trustee candidates at the 2025 annual meeting.',
      paragraphIds: ['0001062993-25-006874:item4:0'],
    },
  ],
};

/** Publishes a sample to an empty target with independently stored fixture inputs. */
export function buildSampleDemoRelease(
  dataDir: string,
  aiProfile: string = DEFAULT_AI_PROFILE,
  options?: DbLocationOptions,
): Promise<boolean> {
  return bootstrapSampleRelease(dataDir, aiProfile, (inputDir) => writeSampleInputs(inputDir, aiProfile), options);
}

async function writeSampleInputs(dataDir: string, aiProfile: string): Promise<void> {
  for (const dir of ['raw/13d', 'raw/form4', 'raw/13f', 'cache/extractions']) await mkdir(join(dataDir, dir), { recursive: true });
  await copyFile(join(FIXTURES_DIR, 'phase1-campaigns.json'), join(dataDir, 'raw/13d/phase1-campaigns.json'));
  await copyFile(join(FIXTURES_DIR, 'phase4-13f.json'), join(dataDir, 'raw/13f/phase4-13f.json'));
  const form4: Form4FilingInput[] = JSON.parse(await readFile(join(FIXTURES_DIR, 'phase3-form4.json'), 'utf8'));
  await writeFile(join(dataDir, 'raw/form4/phase3-form4.json'), JSON.stringify([...form4, ...KVUE_FORM4_FILINGS], null, 2));

  const pinned = parsePinnedAiProfile(aiProfile);
  const campaigns: ReconstructCampaignInput[] = JSON.parse(await readFile(join(FIXTURES_DIR, 'phase1-campaigns.json'), 'utf8'));
  for (const input of campaigns) {
    const catalysts = SAMPLE_CATALYSTS[input.campaignKey];
    if (!catalysts) continue;
    const { detail, extractionCacheKey } = reconstructCampaignAndCacheKey(input, aiProfile, cacheKeyOptionsForProfile(pinned));
    const sidecar: CampaignExtractionSidecar & { syntheticDemo: true } = {
      syntheticDemo: true,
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
      status: 'citations_valid',
      catalysts,
      verifierErrors: [],
      refusalReason: null,
      attemptCount: 1,
      extractedAt: SAMPLE_EXTRACTION_TIMESTAMP,
    };
    await writeFile(join(dataDir, ...campaignSidecarPath(extractionCacheKey).split('/')), JSON.stringify(sidecar, null, 2));
  }
}

async function main(): Promise<number> {
  try {
    const { values } = parseArgs({
      options: { out: { type: 'string' }, 'data-dir': { type: 'string' } },
      strict: true,
      allowPositionals: false,
    });
    const out = values.out ?? DEFAULT_DEMO_OUT;
    const payload = await exportDemoSnapshot({ out, dataDir: values['data-dir'] });
    console.log(
      JSON.stringify(
        {
          out,
          sourceMode: payload.sourceMode,
          releaseId: payload.releaseId,
          campaigns: Object.keys(payload.campaignDetails).length,
          clusters: Object.keys(payload.clusterDetails).length,
          overlapEdges: Object.keys(payload.overlapEdgeDetails).length,
          tickerPivots: Object.keys(payload.tickerPivots).length,
          tour: payload.tour,
        },
        null,
        2,
      ),
    );
    return 0;
  } catch (error) {
    console.error(`[export-demo] failed: ${(error as Error).stack ?? String(error)}`);
    return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = await main();
