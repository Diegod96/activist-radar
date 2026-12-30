import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { buildRelease, isCampaign13dInput, isCompanyTickersInput, isForm13fInput, isForm4Input, releasesDirFor } from '../db/builder.ts';
import { SnapshotManager } from '../db/snapshot-manager.ts';
import { prevQuarter } from '../ingest/13f/portfolio.ts';
import { buildQuarterlyMasterIdxUrl, normalizeCik } from '../sec/edgar-index.ts';
import { MissingUserAgentError, SecFetcher } from '../sec/fetcher.ts';
import { createApp } from '../server/app.ts';
import { Form13fBundleInputSchema, SeedActivistsConfigSchema, type ReleaseManifest, type SeedActivistsConfig } from '../shared/contracts.ts';
import {
  DEFAULT_INGEST_LIMIT,
  DEFAULT_SEED_FILE,
  acquireSecLock,
  ingest13dFilings,
  ingest13fFilings,
  ingestForm4Filings,
  resolve13fQuarter,
  type Ingest13dResult,
} from './ingest.ts';
import { releaseApi, verifyCampaign, verifyCluster, verifyOverlap, verifyPivot } from './verify-sec-api.ts';
import { collectForm4Coverage, readForm4Bundle, reportEnd } from './verify-sec-coverage.ts';

const MAX_FILING_LIMIT = 75;
const MAX_REQUESTS = 400;
const MAX_RESPONSE_BYTES = 128 * 1024 * 1024;
const MAX_EXPANDED_ARCHIVE_BYTES = 450 * 1024 * 1024;
const MAX_ARCHIVE_FILINGS = 16;
const MAX_ARCHIVE_HOLDINGS = 20_000;
const MAX_EXTRA_PRICE_ISSUERS = 7;
const REQUEST_TIMEOUT_MS = 180_000;
const SEC_HOSTS = new Set(['www.sec.gov', 'data.sec.gov', 'sec.gov']);
const USAGE = `Usage: pnpm exec tsx --env-file-if-exists=.env src/cli/verify-sec.ts --live
  --issuer-cik <CIK> --13d-quarter <YYYY-QN> [--13d-quarter <next YYYY-QN>]
  --form4-quarter <YYYY-QN> --13f-archive-quarter <latest YYYY-QN>
  --13f-manager-cik <CIK> --13f-manager-cik <CIK> [--price-issuer-cik <CIK>]...
  [--13d-seed-cik <CIK>] [--limit <1-${MAX_FILING_LIMIT}>]

Uses two consecutive 13F archives ending in the supplied archive quarter.
Checks reports for the two quarters immediately preceding their respective archives.
SEC_USER_AGENT must be configured. See docs/sec-validation.md.`;

function readCik(value: string | undefined, flag: string): string {
  if (!value || !/^\d{1,10}$/.test(value) || /^0+$/.test(value)) throw new Error(`${flag} requires a nonzero SEC CIK of 1–10 digits.`);
  return normalizeCik(value);
}

export function validationScope(args: string[], today = new Date()) {
  const { values } = parseArgs({
    args,
    options: {
      live: { type: 'boolean' },
      help: { type: 'boolean' },
      'issuer-cik': { type: 'string' },
      '13d-quarter': { type: 'string', multiple: true },
      'form4-quarter': { type: 'string' },
      '13f-archive-quarter': { type: 'string' },
      '13f-manager-cik': { type: 'string', multiple: true },
      'price-issuer-cik': { type: 'string', multiple: true },
      '13d-seed-cik': { type: 'string' },
      limit: { type: 'string' },
    },
  });
  if (values.help) return null;
  if (!values.live) throw new Error('Pass --live to opt in to SEC downloads.');
  const issuer = readCik(values['issuer-cik'], '--issuer-cik');
  const managerCiks = [...new Set((values['13f-manager-cik'] ?? []).map((value) => readCik(value, '--13f-manager-cik')))];
  if (values['13f-manager-cik']?.length !== 2 || managerCiks.length !== 2) {
    throw new Error('Supply two distinct --13f-manager-cik values from the configured seed cohort.');
  }
  const extraIssuers = values['price-issuer-cik'] ?? [];
  if (extraIssuers.length > MAX_EXTRA_PRICE_ISSUERS) throw new Error(`Use at most ${MAX_EXTRA_PRICE_ISSUERS} --price-issuer-cik values.`);
  const priceIssuers = [...new Set([issuer, ...extraIssuers.map((value) => readCik(value, '--price-issuer-cik'))])];
  const seedCik = values['13d-seed-cik'] === undefined ? undefined : readCik(values['13d-seed-cik'], '--13d-seed-cik');
  const currentQuarter = `${today.getUTCFullYear()}Q${Math.floor(today.getUTCMonth() / 3) + 1}`;
  const completedQuarter = (input: string | undefined, flag: string, earliest: string) => {
    if (!input || !/^\d{4}-Q[1-4]$/.test(input)) throw new Error(`${flag} requires a quarter such as 2025-Q2.`);
    const label = input.replace('-', '');
    if (label < earliest || label >= currentQuarter) {
      throw new Error(`${flag} requires a completed quarter from ${earliest.replace('Q', '-Q')} onward.`);
    }
    return label;
  };
  const campaignQuarters = (values['13d-quarter'] ?? [])
    .map((input) => completedQuarter(input, '--13d-quarter', '2024Q4'))
    .sort();
  if (campaignQuarters.length !== 1 && (campaignQuarters.length !== 2 || prevQuarter(campaignQuarters[1]!) !== campaignQuarters[0])) {
    throw new Error('Provide one --13d-quarter or two consecutive --13d-quarter values.');
  }
  const clusterQuarter = completedQuarter(values['form4-quarter'], '--form4-quarter', '2023Q2');
  // The earlier report end must follow the April 2023 Form 4 index cutoff.
  const latestArchive = completedQuarter(values['13f-archive-quarter'], '--13f-archive-quarter', '2023Q4');
  const priorArchive = prevQuarter(latestArchive);
  const limitText = values.limit ?? String(DEFAULT_INGEST_LIMIT);
  const limit = Number(limitText);
  if (!/^\d+$/.test(limitText) || limit < 1 || limit > MAX_FILING_LIMIT) {
    throw new Error(`--limit must be an integer from 1 to ${MAX_FILING_LIMIT}.`);
  }
  return {
    issuer, seedCik, managerCiks, priceIssuers, campaignQuarters, clusterQuarter, limit,
    archives: [priorArchive, latestArchive] as const,
    reportQuarters: [prevQuarter(priorArchive), priorArchive] as const,
  };
}

function archiveQuarter(label: string) {
  return resolve13fQuarter(label.replace('Q', '-Q'));
}

function quarterIndex(label: string): string {
  const { year, quarter } = archiveQuarter(label);
  return buildQuarterlyMasterIdxUrl(year, quarter);
}

export async function limitSecResponse(response: Response, maxBytes: number): Promise<Response> {
  if (!response.ok || !response.body) return response;
  const error = () => new Error(`SEC response exceeds the ${maxBytes} byte download limit.`);
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body.cancel();
    throw error();
  }
  let bytes = 0;
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      if (bytes > maxBytes) throw error();
      controller.enqueue(chunk);
    },
  }));
  return new Response(body, { status: response.status, headers: response.headers });
}

function boundedSecClient() {
  let requests = 0;
  const deadline = AbortSignal.timeout(15 * 60_000);
  const fetcher = SecFetcher.fromEnv(process.env, {
    maxRetries: 0,
    fetchImpl: async (input, init) => {
      // SecFetcher calls this transport on every request start, including redirects.
      const url = new URL(String(input));
      if (url.protocol !== 'https:' || !SEC_HOSTS.has(url.hostname) || url.port || url.username || url.password) {
        throw new Error('The validation client refused a destination outside the SEC HTTPS hosts.');
      }
      if (requests >= MAX_REQUESTS) throw new Error(`SEC request budget exhausted (${MAX_REQUESTS}); narrow the filing sample.`);
      deadline.throwIfAborted();
      requests++;
      const signals = [deadline, AbortSignal.timeout(REQUEST_TIMEOUT_MS)];
      if (init?.signal) signals.push(init.signal);
      return limitSecResponse(await fetch(input, { ...init, signal: AbortSignal.any(signals) }), MAX_RESPONSE_BYTES);
    },
  });
  return { fetcher, requestCount: () => requests };
}

export function requireFilingSample(
  result: Pick<Ingest13dResult, 'discovered' | 'ingested' | 'failures'>, limit: number, scopeHint: string,
): string {
  const { discovered, ingested, failures } = result;
  const selected = Math.min(discovered, limit);
  const counts = `${discovered} discovered, ${selected} selected, ${ingested} ingested, ${failures.length} failed.`;
  if (selected === 0 || ingested !== selected || failures.length > 0) {
    const examples = failures.slice(0, 3).map((failure) => `${failure.accession} ${failure.message}`).join(' | ');
    throw new Error(`${counts} ${examples ? `${examples}. ` : ''}${scopeHint}`);
  }
  return counts;
}

export function requireLiveInputs(
  dataDir: string,
  manifest: ReleaseManifest,
  outputs: { campaigns: readonly string[]; form4: readonly string[]; archives: readonly [string, string]; tickers: readonly string[] },
): void {
  if ('sourceMode' in manifest && manifest.sourceMode !== 'edgar_release') {
    throw new Error('The built release did not declare EDGAR provenance.');
  }
  const requireOutputs = (label: string, paths: readonly string[], isInput: typeof isCampaign13dInput) => {
    const consumed = new Set(manifest.inputs.filter(isInput).map((input) => input.path));
    if (!paths.length || paths.some((path) => !consumed.has(relative(dataDir, path).split(sep).join('/')))) {
      throw new Error(`The release is missing freshly ingested ${label} inputs. Empty, partial or fixture-only releases cannot pass.`);
    }
  };
  requireOutputs('Schedule 13D', outputs.campaigns, isCampaign13dInput);
  requireOutputs('Form 4', outputs.form4, isForm4Input);
  requireOutputs('Form 13F', outputs.archives, isForm13fInput);
  requireOutputs('SEC company ticker', outputs.tickers, isCompanyTickersInput);
  if (manifest.stats.filingCount === 0) throw new Error('The release manifest has zero filings.');
}

type ValidationScope = NonNullable<ReturnType<typeof validationScope>>;

async function run(scope: ValidationScope, seeds: SeedActivistsConfig, client: ReturnType<typeof boundedSecClient>): Promise<boolean> {
  // Where a refresh keeps its lock. Everything else goes to a directory of its own.
  const lock = await acquireSecLock(process.env.ACTIVIST_DATA_DIR || 'data');
  const dataDir = await mkdtemp(join(tmpdir(), 'activist-radar-sec-'));
  const { fetcher } = client;
  const { userAgent } = fetcher;
  async function check<T extends { detail: string }>(stage: string, work: () => Promise<T>): Promise<T | undefined> {
    try {
      const result = await work();
      console.log(`[verify-sec] PASS ${stage} | ${result.detail}`);
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[verify-sec] FAIL ${stage} | ${message.replaceAll(userAgent, '[redacted]')}`);
      return undefined;
    }
  }

  try {
    const campaign = await check('13D ingest', async () => {
      const result = await ingest13dFilings({
        fetcher, dataDir, limit: scope.limit,
        indexUrls: scope.campaignQuarters.map(quarterIndex),
        seedConfig: { ...seeds, activists: seeds.activists.filter((row) => !scope.seedCik || row.cik === scope.seedCik) },
        cloudClient: null,
      });
      const detail = requireFilingSample(result, scope.limit, 'Check the seed CIK and completed Schedule 13D index quarters.');
      return { paths: result.bundles.map((bundle) => bundle.path), detail };
    });

    const cluster = await check('Form 4 ingest', async () => {
      const result = await ingestForm4Filings({
        fetcher, dataDir, limit: scope.limit, indexUrls: [quarterIndex(scope.clusterQuarter)], allowedCiks: new Set([scope.issuer]),
      });
      const detail = requireFilingSample(result, scope.limit, 'Check the Form 4 index quarter and issuer CIK.');
      if (!result.bundle) throw new Error('Form 4 ingest reported filings but wrote no bundle.');
      const filings = await readForm4Bundle(result.bundle.path);
      return { path: result.bundle.path, accessions: new Set(filings.map((filing) => filing.accession)), detail };
    });

    const periods = scope.reportQuarters.map(reportEnd);
    const priorPrices = await check(`Form 4 price and issuer coverage ${periods[0]}`, () =>
      collectForm4Coverage(fetcher, dataDir, periods[0]!, scope.priceIssuers));
    const latestPrices = await check(`Form 4 price and issuer coverage ${periods[1]}`, () =>
      collectForm4Coverage(fetcher, dataDir, periods[1]!, scope.priceIssuers));

    const selectedManagers = { ...seeds, activists: seeds.activists.filter((row) => scope.managerCiks.includes(row.cik)) };
    async function ingestArchive(label: string, period: string) {
      return check(`13F ingest ${label}`, async () => {
        const result = await ingest13fFilings({
          fetcher, dataDir, seedConfig: selectedManagers, ...archiveQuarter(label), indexUrls: [quarterIndex(label)],
          sample: { reportPeriod: period, maxFilings: MAX_ARCHIVE_FILINGS, maxHoldings: MAX_ARCHIVE_HOLDINGS,
            maxUncompressedBytes: MAX_EXPANDED_ARCHIVE_BYTES },
        });
        const counts = `${result.filingCount} filings, ${result.seedFilingCount} seed filings, ${result.discoveredSeedFilings} seed index hits.`;
        if (result.failures.length > 0) {
          const examples = result.failures.slice(0, 3).map((failure) => `${failure.cik} ${failure.message}`).join(' | ');
          throw new Error(`${counts} ${result.failures.length} submissions download(s) failed. ${examples}`);
        }
        const bundle = Form13fBundleInputSchema.parse(JSON.parse(await readFile(result.path, 'utf8')));
        const managers = new Set(bundle.filings.map((filing) => filing.managerCik));
        if (managers.size !== 2 || !scope.managerCiks.every((cik) => managers.has(cik))
          || bundle.filings.some((filing) => filing.isSeedCohort !== true || filing.periodOfReport !== period)) {
          throw new Error(`${counts} Expected only the two selected managers with complete filings for ${period}.`);
        }
        if (bundle.securityMappings?.length || bundle.form4PriceAnchors?.length) {
          throw new Error('The 13F archive bundle unexpectedly supplied mappings or price anchors.');
        }
        return { path: result.path, companyTickers: result.companyTickersSnapshot, detail: counts };
      });
    }
    if (!campaign || !cluster || !priorPrices || !latestPrices) {
      console.error('[verify-sec] 13F downloads skipped because Form 4 coverage or another prerequisite failed.');
      return false;
    }
    const prior = await ingestArchive(scope.archives[0], periods[0]!);
    const latest = await ingestArchive(scope.archives[1], periods[1]!);
    if (!prior || !latest) {
      console.error('[verify-sec] Snapshot and API verification require both 13F ingestion checks to pass.');
      return false;
    }

    // Nothing is sent from here on.
    await lock.release();
    const snapshot = await check('snapshot build', async () => {
      // Newer builders use sourceMode to attest provenance. The verifier also checks the
      // generated inputs so its evidence check works on builders predating this field.
      const options = { dataDir, activeAiProfile: null, sourceMode: 'edgar_release' as const };
      const manifest = await buildRelease(options);
      requireLiveInputs(dataDir, manifest, {
        campaigns: campaign.paths,
        form4: [cluster.path, ...priorPrices.paths, ...latestPrices.paths],
        archives: [prior.path, latest.path], tickers: [prior.companyTickers, latest.companyTickers],
      });
      return { manifest, detail: `${manifest.releaseId}, ${manifest.stats.filingCount} filings.` };
    });
    if (!snapshot) return false;

    const manager = new SnapshotManager({ releasesDir: releasesDirFor(dataDir) });
    try {
      await manager.refresh();
      const api = releaseApi(createApp(manager), snapshot.manifest.releaseId, snapshot.manifest.builtAt);
      const amendment = await check('13D amendment and exhibit API', () => verifyCampaign(api, scope.issuer));
      const purchases = await check('Form 4 cluster API', () => verifyCluster(api, scope.issuer, cluster.accessions));
      const overlap = await check('two-quarter 13F overlap API', () =>
        verifyOverlap(api, scope.issuer, scope.reportQuarters, [priorPrices.candidates, latestPrices.candidates]));
      if (!amendment || !purchases || !overlap) {
        console.error('[verify-sec] Issuer pivot verification requires API evidence from all three pillars.');
        return false;
      }
      return (await check('issuer pivot API', () => verifyPivot(api, scope.issuer, scope.reportQuarters, {
        ...amendment, ...purchases, ...overlap,
      }))) !== undefined;
    } finally {
      await manager.close();
    }
  } finally {
    await lock.release();
    await rm(dataDir, { recursive: true, force: true });
  }
}

async function main(): Promise<number> {
  try {
    const scope = validationScope(process.argv.slice(2));
    if (!scope) {
      console.log(USAGE);
      return 0;
    }
    const client = boundedSecClient();
    const seeds = SeedActivistsConfigSchema.parse(JSON.parse(await readFile(DEFAULT_SEED_FILE, 'utf8')));
    if (scope.seedCik && !seeds.activists.some((row) => row.cik === scope.seedCik)) {
      throw new Error(`--13d-seed-cik ${scope.seedCik} is absent from ${DEFAULT_SEED_FILE}.`);
    }
    if (!scope.managerCiks.every((cik) => seeds.activists.some((row) => row.cik === cik))) {
      throw new Error(`Both --13f-manager-cik values must be in ${DEFAULT_SEED_FILE}.`);
    }

    console.log(
      `[verify-sec] Issuer ${scope.issuer} | 13D ${scope.campaignQuarters.join(', ')} (${scope.seedCik ?? 'seed cohort'})`
      + ` | Form 4 ${scope.clusterQuarter} | 13F archives ${scope.archives.join(', ')}, reports ${scope.reportQuarters.join(', ')}`,
    );
    console.log(`[verify-sec] 13F managers ${scope.managerCiks.join(', ')} | Form 4 price issuers ${scope.priceIssuers.join(', ')}`);
    const passed = await run(scope, seeds, client);
    console.log(`[verify-sec] ${passed ? 'LIVE PASS' : 'LIVE FAIL'} | ${client.requestCount()} SEC request(s).`);
    return passed ? 0 : 1;
  } catch (error) {
    if (error instanceof MissingUserAgentError) {
      console.error('[verify-sec] BLOCKED | Set SEC_USER_AGENT to your descriptive SEC contact header and rerun with --live.');
      return 2;
    }
    const message = error instanceof Error ? error.message : String(error);
    const userAgent = process.env.SEC_USER_AGENT?.trim();
    console.error(`[verify-sec] FAIL | ${userAgent ? message.replaceAll(userAgent, '[redacted]') : message}`);
    return 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = await main();
}
