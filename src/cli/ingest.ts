/**
 * `pnpm ingest [--date YYYY-MM-DD | --quarter YYYY-QN] [--limit n] [--data-dir path] [--seed-file path]`
 *
 * Live Schedule 13D / exhibit download through the rate-limited `SecFetcher`: discovers
 * seed-scoped `SCHEDULE 13D` / `SCHEDULE 13D/A` filings from `master.idx`, fetches each filing's
 * `-index.htm` and `primary_doc.xml`, parses EX-99 / EX-99.* exhibits (HTML locally, PDFs through
 * the cached LiteParse pipeline under `<dataDir>/cache/parsed-exhibits/`), groups filings into
 * campaigns and writes one content-addressed, atomic bundle per campaign under
 * `<dataDir>/raw/13d/`. `pnpm build` replays those bundles deterministically.
 *
 * Exit codes: 0 ok (individual filing failures are reported, not fatal), 1 usage/config error
 * or missing `SEC_USER_AGENT`.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import {
  SeedActivistsConfigSchema,
  type ExhibitBlock,
  type FilingExhibit,
  type Schedule13dFormType,
  type SeedActivistsConfig,
} from '../shared/contracts.ts';
import {
  buildDailyMasterIdxUrl,
  buildFilingDocumentUrl,
  buildQuarterlyMasterIdxUrl,
  buildSeedActivistMap,
  computeCampaignKey,
  discover13dFromMasterIdx,
  resolveLeadReportingGroupKey,
  type MasterIdxEntry,
} from '../sec/edgar-index.ts';
import { MissingUserAgentError, SecFetcher, writeContentAddressedSnapshot } from '../sec/fetcher.ts';
import {
  discoverExhibitsFromIndexHtml,
  extractHtmlExhibitBlocks,
  type DiscoveredExhibit,
} from '../ingest/13d/exhibit-discovery.ts';
import { parseExhibitPdf, PermanentCloudRejectionError, type ParseExhibitPdfOptions } from '../ingest/13d/pdf-pipeline.ts';
import {
  sortCampaignFilings,
  type ReconstructCampaignInput,
  type ReconstructFilingInput,
} from '../ingest/13d/state-machine.ts';
import { parsePrimaryDoc13dXml } from '../ingest/13d/xml-parser.ts';
import { disableLangSmithUnlessEnabled } from './env.ts';

export const DEFAULT_INGEST_LIMIT = 25;
export const DEFAULT_SEED_FILE = 'config/seed-activists.json';
export const PRIMARY_DOC_FILENAME = 'primary_doc.xml';

export interface Ingest13dOptions {
  fetcher: SecFetcher;
  dataDir: string;
  seedConfig: SeedActivistsConfig;
  /** Quarterly or daily `master.idx` URLs to scan. */
  indexUrls: ReadonlyArray<string>;
  /** Most filings to download this run (oldest first). Default 25. */
  limit?: number;
  liteParse?: ParseExhibitPdfOptions['liteParse'];
  cloudClient?: ParseExhibitPdfOptions['cloudClient'];
  log?: (message: string) => void;
}

export interface Ingest13dResult {
  discovered: number;
  ingested: number;
  failures: Array<{ accession: string; message: string }>;
  bundles: Array<{ campaignKey: string; path: string; filingCount: number }>;
}

/** Downloads, parses and bundles seed-scoped Schedule 13D filings. Every SEC call goes through `fetcher`. */
export async function ingest13dFilings(options: Ingest13dOptions): Promise<Ingest13dResult> {
  const log = options.log ?? (() => undefined);
  const limit = options.limit ?? DEFAULT_INGEST_LIMIT;
  const seedMap = buildSeedActivistMap(options.seedConfig.activists);
  const allowedCiks = new Set(seedMap.keys());

  const byAccession = new Map<string, MasterIdxEntry>();
  for (const url of options.indexUrls) {
    for (const entry of await discover13dFromMasterIdx(options.fetcher, url, { allowedCiks })) {
      if (!byAccession.has(entry.accession)) byAccession.set(entry.accession, entry);
    }
  }
  const entries = [...byAccession.values()]
    .sort((a, b) => (a.dateFiled !== b.dateFiled ? (a.dateFiled < b.dateFiled ? -1 : 1) : a.accession < b.accession ? -1 : 1))
    .slice(0, limit);
  log(`[ingest] ${byAccession.size} seed Schedule 13D filing(s) discovered; downloading ${entries.length}`);

  const campaigns = new Map<string, ReconstructCampaignInput & { filings: ReconstructFilingInput[] }>();
  const failures: Ingest13dResult['failures'] = [];
  for (const entry of entries) {
    try {
      const { filing, issuerCik, issuerName, reportingPersons } = await ingestFiling(options, entry);
      const lead = resolveLeadReportingGroupKey(reportingPersons, seedMap);
      const campaignKey = computeCampaignKey(issuerCik, lead.key);
      const campaign = campaigns.get(campaignKey) ?? {
        campaignKey,
        issuerCik,
        ticker: null,
        issuerName,
        leadReportingGroupKey: lead.key,
        leadActivistName: lead.displayName,
        has13gSwitch: false,
        filings: [],
      };
      campaign.has13gSwitch = campaign.has13gSwitch || filing.previouslyFiledFlag;
      campaign.filings.push(filing);
      campaigns.set(campaignKey, campaign);
      log(`[ingest] ${entry.accession} ${entry.formType} -> ${campaignKey}`);
    } catch (error) {
      const message = (error as Error).message;
      failures.push({ accession: entry.accession, message });
      log(`[ingest] ${entry.accession} failed: ${message}`);
    }
  }

  const bundleDir = join(options.dataDir, 'raw', '13d');
  const bundles: Ingest13dResult['bundles'] = [];
  for (const campaign of [...campaigns.values()].sort((a, b) => (a.campaignKey < b.campaignKey ? -1 : 1))) {
    const bundle: ReconstructCampaignInput[] = [{ ...campaign, filings: sortCampaignFilings(campaign.filings) }];
    const baseName = `campaign-${campaign.campaignKey.replace(/[^A-Za-z0-9._-]/g, '_')}`;
    const written = await writeContentAddressedSnapshot(bundleDir, baseName, `${JSON.stringify(bundle, null, 2)}\n`);
    bundles.push({ campaignKey: campaign.campaignKey, path: written.filePath, filingCount: campaign.filings.length });
  }
  return { discovered: byAccession.size, ingested: entries.length - failures.length, failures, bundles };
}

async function ingestFiling(options: Ingest13dOptions, entry: MasterIdxEntry) {
  const { fetcher } = options;
  const indexHtml = await (await fetcher.fetch(entry.filingIndexUrl)).text();
  const xml = await (await fetcher.fetch(buildFilingDocumentUrl(entry.cik, entry.accession, PRIMARY_DOC_FILENAME))).text();
  const accepted = /Accepted<\/div>\s*<div[^>]*class="info"[^>]*>\s*([\d-]+ [\d:]+)/i.exec(indexHtml)?.[1];
  const parsed = parsePrimaryDoc13dXml(xml, {
    accession: entry.accession,
    filingDate: entry.dateFiled,
    formType: entry.formType as Schedule13dFormType,
    sgmlHeader: accepted ? `<ACCEPTANCE-DATETIME>${accepted.replace(' ', 'T')}` : undefined,
    edgarUrl: entry.filingIndexUrl,
  });

  const exhibits: FilingExhibit[] = [];
  const exhibitBlocks: ExhibitBlock[] = [];
  for (const discovered of discoverExhibitsFromIndexHtml(indexHtml, { cik: entry.cik, accession: entry.accession })) {
    const { exhibit, blocks } = await parseExhibit(options, discovered);
    exhibits.push(exhibit);
    exhibitBlocks.push(...blocks);
  }

  const filing: ReconstructFilingInput = {
    accession: entry.accession,
    formType: parsed.formType,
    amendmentNo: parsed.amendmentNo,
    filingDate: parsed.filingDate,
    edgarAcceptanceTime: parsed.edgarAcceptanceTime,
    previouslyFiledFlag: parsed.previouslyFiledFlag,
    item4Text: parsed.item4Text,
    item4Blocks: parsed.item4Blocks.map((block) => block.text),
    reportingPersons: parsed.reportingPersons,
    exhibits,
    exhibitBlocks,
    edgarUrl: entry.filingIndexUrl,
  };
  return { filing, issuerCik: parsed.issuerCik, issuerName: parsed.issuerName, reportingPersons: parsed.reportingPersons };
}

/**
 * Parses one EX-99 exhibit. `FilingExhibit.sequence` carries the citation token
 * (`exhibitSeq`, e.g. `EX99.1`) so the state machine can join blocks back to their exhibit.
 */
async function parseExhibit(
  options: Ingest13dOptions,
  discovered: DiscoveredExhibit,
): Promise<{ exhibit: FilingExhibit; blocks: ExhibitBlock[] }> {
  const base = {
    accession: discovered.accession,
    sequence: discovered.exhibitSeq,
    docType: discovered.docType,
    filename: discovered.filename,
    description: discovered.description,
    edgarUrl: discovered.edgarUrl,
    kind: discovered.kind,
  };
  if (discovered.kind === 'html') {
    const html = await (await options.fetcher.fetch(discovered.edgarUrl)).text();
    const result = extractHtmlExhibitBlocks(html, discovered);
    return {
      exhibit: {
        ...base,
        parseQuality: result.parseQuality,
        parseState: result.parseState,
        totalPages: null,
        unresolvedScannedPages: [],
        complexFallbackPages: [],
        blockCount: result.blocks.length,
        errorMessage: null,
      },
      blocks: result.blocks,
    };
  }
  if (discovered.kind === 'pdf') {
    const pdfBuffer = await options.fetcher.fetchBuffer(discovered.edgarUrl);
    try {
      const { artifact } = await parseExhibitPdf({
        pdfBuffer,
        filingAccession: discovered.accession,
        exhibitSeq: discovered.exhibitSeq,
        filename: discovered.filename,
        cacheDir: join(options.dataDir, 'cache', 'parsed-exhibits'),
        liteParse: options.liteParse,
        cloudClient: options.cloudClient,
      });
      const pagesWith = (quality: string) => artifact.pages.filter((p) => p.parseQuality === quality).map((p) => p.pageNum);
      return {
        exhibit: {
          ...base,
          parseQuality: artifact.parseQuality,
          parseState: artifact.parseState,
          totalPages: artifact.totalPages,
          unresolvedScannedPages: pagesWith('unresolved_scanned_page'),
          complexFallbackPages: pagesWith('local_complex_layout_fallback'),
          blockCount: artifact.blocks.length,
          errorMessage: artifact.errorMessage,
        },
        blocks: artifact.blocks,
      };
    } catch (error) {
      if (!(error instanceof PermanentCloudRejectionError)) throw error;
      return {
        exhibit: {
          ...base,
          parseQuality: 'rejected_cloud_4xx',
          parseState: 'rejected_4xx',
          totalPages: error.artifact.totalPages,
          unresolvedScannedPages: [],
          complexFallbackPages: [],
          blockCount: 0,
          errorMessage: error.artifact.errorMessage,
        },
        blocks: [],
      };
    }
  }
  // Plain-text or other formats are listed (with their EDGAR link) but never cited.
  return {
    exhibit: {
      ...base,
      parseQuality: 'withheld_exhibit_parse_failed',
      parseState: 'withheld',
      totalPages: null,
      unresolvedScannedPages: [],
      complexFallbackPages: [],
      blockCount: 0,
      errorMessage: `Unsupported exhibit format: ${discovered.filename}`,
    },
    blocks: [],
  };
}

/** `--date` → that day's daily index; `--quarter YYYY-QN` → that quarter's full index. */
export function resolveIndexUrls(args: { date?: string; quarter?: string }, today = new Date()): string[] {
  if (args.date && args.quarter) throw new Error('Pass either --date or --quarter, not both');
  if (args.date) return [buildDailyMasterIdxUrl(args.date)];
  if (args.quarter) {
    const match = /^(\d{4})-Q([1-4])$/i.exec(args.quarter.trim());
    if (!match) throw new Error(`--quarter must look like 2025-Q1; got ${JSON.stringify(args.quarter)}`);
    return [buildQuarterlyMasterIdxUrl(Number(match[1]), Number(match[2]) as 1 | 2 | 3 | 4)];
  }
  const quarter = (Math.floor(today.getUTCMonth() / 3) + 1) as 1 | 2 | 3 | 4;
  return [buildQuarterlyMasterIdxUrl(today.getUTCFullYear(), quarter)];
}

async function main(): Promise<number> {
  disableLangSmithUnlessEnabled();
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        date: { type: 'string' },
        quarter: { type: 'string' },
        limit: { type: 'string' },
        'data-dir': { type: 'string' },
        'seed-file': { type: 'string' },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    console.error(`[ingest] ${(error as Error).message}`);
    return 1;
  }

  let fetcher: SecFetcher;
  try {
    fetcher = SecFetcher.fromEnv();
  } catch (error) {
    if (error instanceof MissingUserAgentError) {
      console.error(`[ingest] ${error.message}`);
      return 1;
    }
    throw error;
  }

  try {
    const limit = values.limit === undefined ? DEFAULT_INGEST_LIMIT : Number(values.limit);
    if (!Number.isInteger(limit) || limit < 1) throw new Error(`--limit must be a positive integer; got ${values.limit}`);
    const seedFile = values['seed-file'] ?? DEFAULT_SEED_FILE;
    const seedConfig = SeedActivistsConfigSchema.parse(JSON.parse(await readFile(seedFile, 'utf8')));
    const indexUrls = resolveIndexUrls({ date: values.date, quarter: values.quarter });
    const result = await ingest13dFilings({
      fetcher,
      dataDir: values['data-dir'] ?? (process.env.ACTIVIST_DATA_DIR || 'data'),
      seedConfig,
      indexUrls,
      limit,
      log: (message) => console.error(message),
    });
    console.log(JSON.stringify(result, null, 2));
    return 0;
  } catch (error) {
    console.error(`[ingest] failed: ${(error as Error).message}`);
    return 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = await main();
}
