/**
 * `pnpm extract [--data-dir <path>] [--ai-profile <provider:pinnedModelId>] [--concurrency <n>]
 *               [--max-campaigns <n>] [--max-input-tokens <n>] [--retry-withheld]`
 *
 * Runs the LangGraph 13D thesis extraction over every raw campaign bundle under
 * `<dataDir>/raw/` and writes content-addressed sidecars to `<dataDir>/cache/extractions/`.
 * It never reads or writes `<dataDir>/releases/`; `pnpm build` joins the sidecars later.
 *
 * Spend caps are enforced before any concurrency slot is taken: each campaign that will call the
 * model reserves its estimated input tokens and one campaign slot synchronously, in sorted
 * `campaignKey` order, so concurrent workers can never overshoot `--max-campaigns` or
 * `--max-input-tokens`. Cache hits, cached withholds, oversize prompts and empty scopes make zero
 * LLM calls and spend no budget.
 *
 * Exit codes: 0 every campaign finished, 1 usage/profile error, a corrupt cache file, or at
 * least one campaign failed.
 */
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import pLimit from 'p-limit';
import { CorruptCacheError, readExtractionSidecar, reconstructCampaignForExtraction } from '../ai/cache.ts';
import { MAX_EXTRACTION_PROMPT_CHARS, resolveAiProfileConfig, type PinnedAiProfile } from '../ai/config.ts';
import { type CampaignExtractionRunResult, createExtractionGraph, runCampaignExtraction } from '../ai/graph.ts';
import type { ExtractionModelInvoker } from '../ai/providers.ts';
import { buildExtractionMessages, estimatePromptInputTokens } from '../ai/schemas.ts';
import { RawCampaignBundleSchema, isCampaign13dInput } from '../db/builder.ts';
import type { ReconstructCampaignInput } from '../ingest/13d/state-machine.ts';
import type { CampaignExtractionStatus } from '../shared/contracts.ts';
import { disableLangSmithUnlessEnabled } from './env.ts';

export const DEFAULT_CONCURRENCY = 2;
export const DEFAULT_MAX_CAMPAIGNS = 25;
export const DEFAULT_MAX_INPUT_TOKENS = 500_000;

export interface ExtractCampaignsOptions {
  dataDir: string;
  /** `<provider>:<pinnedModelId>`; falls back to `ACTIVIST_AI_PROFILE`, then the default profile. */
  aiProfile?: string;
  concurrency?: number;
  maxCampaigns?: number;
  maxInputTokens?: number;
  retryWithheld?: boolean;
  /** Injected model invoker (tests); defaults to the profile's LangChain extractor. */
  modelInvoker?: ExtractionModelInvoker;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  /** Graph retry tuning for transient HTTP errors (tests). */
  retryInitialIntervalMs?: number;
  retryJitter?: boolean;
  log?: (message: string) => void;
}

/** How the runner planned a campaign before dispatch. */
export type ExtractPlan =
  | 'llm'
  | 'cached_valid'
  | 'cached_withheld'
  | 'withheld_input_too_large'
  | 'skipped_empty_scope'
  | 'budget_skipped_campaigns'
  | 'budget_skipped_tokens';

export interface ExtractCampaignResult {
  campaignKey: string;
  cacheKey: string;
  plan: ExtractPlan;
  /** Tokens reserved against `--max-input-tokens` (0 for every non-LLM plan). */
  reservedInputTokens: number;
  outcomeStatus: CampaignExtractionStatus | null;
  attempt: number;
  fromCache: boolean;
  sidecarPath: string | null;
  error: string | null;
}

export type ExtractStoppedReason = 'max_campaigns' | 'max_input_tokens';

export interface ExtractRunSummary {
  aiProfile: string;
  dataDir: string;
  cacheDir: string;
  concurrency: number;
  maxCampaigns: number;
  maxInputTokens: number;
  campaignCount: number;
  dispatchedLlmCampaigns: number;
  reservedInputTokens: number;
  /** Campaigns left unextracted because `--max-campaigns` was reached. */
  budgetSkippedCampaigns: string[];
  /** Campaigns left unextracted because their estimate would exceed `--max-input-tokens`. */
  budgetSkippedTokens: string[];
  /** First cap that stopped a campaign from being dispatched, or null. */
  stoppedReason: ExtractStoppedReason | null;
  statusCounts: Partial<Record<CampaignExtractionStatus, number>>;
  erroredCampaigns: Array<{ campaignKey: string; error: string }>;
  results: ExtractCampaignResult[];
}

// ---------------------------------------------------------------------------
// Raw bundle discovery (mirrors src/db/builder.ts scanInputs + mergeCampaignInputs)
// ---------------------------------------------------------------------------

function comparePaths(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

async function listFiles(root: string, relPrefix: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const out: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const rel = `${relPrefix}/${entry.name}`;
    if (entry.isDirectory()) out.push(...(await listFiles(join(root, entry.name), rel)));
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

type RawFiling = ReconstructCampaignInput['filings'][number];

/** Same precedence as the builder: fewer degraded exhibits, then more clean ones, then more blocks. */
function compareFilingHealth(existing: RawFiling, candidate: RawFiling): number {
  const degradedCount = (f: RawFiling) => f.exhibits.filter((e) => e.parseState === 'degraded_cloud_failed').length;
  const cleanCount = (f: RawFiling) => f.exhibits.filter((e) => e.parseState === 'clean').length;
  return (
    degradedCount(existing) - degradedCount(candidate) ||
    cleanCount(candidate) - cleanCount(existing) ||
    candidate.exhibitBlocks.length - existing.exhibitBlocks.length
  );
}

/**
 * Loads every raw 13D campaign bundle (`raw/13d/*.json`, `raw/**\/campaigns-13d*.json`) and
 * unions them by `campaignKey`, filings by accession, exactly as `pnpm build` does. Sorted by
 * `campaignKey`.
 */
export async function loadRawCampaignInputs(dataDir: string): Promise<ReconstructCampaignInput[]> {
  const paths = (await listFiles(join(dataDir, 'raw'), 'raw'))
    .filter((path) => isCampaign13dInput({ path, kind: 'raw' }))
    .sort(comparePaths);
  const byKey = new Map<string, { campaign: ReconstructCampaignInput; filings: Map<string, RawFiling> }>();
  for (const path of paths) {
    const text = await readFile(join(dataDir, ...path.split('/')), 'utf8');
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch (error) {
      throw new Error(`Invalid JSON in raw campaign bundle ${path}: ${(error as Error).message}`);
    }
    const parsed = RawCampaignBundleSchema.safeParse(json);
    if (!parsed.success) throw new Error(`Raw campaign bundle ${path} failed validation: ${parsed.error.message}`);
    for (const campaign of parsed.data) {
      const entry = byKey.get(campaign.campaignKey);
      const filings = entry?.filings ?? new Map<string, RawFiling>();
      for (const filing of campaign.filings) {
        const prev = filings.get(filing.accession);
        if (!prev || compareFilingHealth(prev, filing) >= 0) filings.set(filing.accession, filing);
      }
      const has13gSwitch = (entry?.campaign.has13gSwitch ?? false) || (campaign.has13gSwitch ?? false);
      const ticker = campaign.ticker ?? entry?.campaign.ticker ?? null;
      byKey.set(campaign.campaignKey, { campaign: { ...campaign, ticker, has13gSwitch }, filings });
    }
  }
  return [...byKey.values()]
    .map(({ campaign, filings }) => ({ ...campaign, filings: [...filings.values()] }))
    .sort((a, b) => comparePaths(a.campaignKey, b.campaignKey));
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

function requireInteger(name: string, value: number, min: number): number {
  if (!Number.isInteger(value) || value < min) throw new Error(`${name} must be an integer >= ${min}; got ${value}`);
  return value;
}

interface CampaignPlan {
  campaignKey: string;
  cacheKey: string;
  plan: Exclude<ExtractPlan, 'llm' | 'budget_skipped_campaigns' | 'budget_skipped_tokens'> | 'llm';
  estimatedTokens: number;
}

/** Deterministic pre-dispatch inspection; reads (and integrity-checks) any existing sidecar. */
async function planCampaign(
  input: ReconstructCampaignInput,
  profile: PinnedAiProfile,
  cacheDir: string,
  retryWithheld: boolean,
): Promise<CampaignPlan> {
  const { detail, extractionCacheKey } = reconstructCampaignForExtraction(input, profile);
  const base = { campaignKey: detail.campaign.campaignKey, cacheKey: extractionCacheKey };
  if (detail.currentActiveEvidence.length === 0) return { ...base, plan: 'skipped_empty_scope', estimatedTokens: 0 };
  const { promptChars } = buildExtractionMessages(detail, []);
  if (promptChars > MAX_EXTRACTION_PROMPT_CHARS) return { ...base, plan: 'withheld_input_too_large', estimatedTokens: 0 };
  const sidecar = await readExtractionSidecar(cacheDir, extractionCacheKey);
  if (sidecar?.status === 'citations_valid') return { ...base, plan: 'cached_valid', estimatedTokens: 0 };
  if (sidecar?.status === 'withheld_extraction_failed' && !retryWithheld) {
    return { ...base, plan: 'cached_withheld', estimatedTokens: 0 };
  }
  return { ...base, plan: 'llm', estimatedTokens: estimatePromptInputTokens(promptChars) };
}

function errorText(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

/**
 * Extracts every raw campaign under the spend caps. Rethrows `CorruptCacheError` (after letting
 * in-flight campaigns settle); every other per-campaign failure is reported in the summary.
 */
export async function extractCampaigns(options: ExtractCampaignsOptions): Promise<ExtractRunSummary> {
  const env = options.env ?? process.env;
  disableLangSmithUnlessEnabled(env);
  const profile = resolveAiProfileConfig(options.aiProfile, undefined, env);
  const concurrency = requireInteger('--concurrency', options.concurrency ?? DEFAULT_CONCURRENCY, 1);
  const maxCampaigns = requireInteger('--max-campaigns', options.maxCampaigns ?? DEFAULT_MAX_CAMPAIGNS, 0);
  const maxInputTokens = requireInteger('--max-input-tokens', options.maxInputTokens ?? DEFAULT_MAX_INPUT_TOKENS, 0);
  const retryWithheld = options.retryWithheld ?? false;
  const cacheDir = join(options.dataDir, 'cache', 'extractions');
  const log = options.log ?? (() => undefined);

  const graph = createExtractionGraph({
    profile,
    cacheDir,
    retryWithheld,
    modelInvoker: options.modelInvoker,
    env,
    now: options.now,
    retryInitialIntervalMs: options.retryInitialIntervalMs,
    retryJitter: options.retryJitter,
    checkpointer: undefined,
  });

  const campaigns = await loadRawCampaignInputs(options.dataDir);
  const limit = pLimit(concurrency);
  const results: ExtractCampaignResult[] = [];
  const runs: Array<Promise<void>> = [];
  const budgetSkippedCampaigns: string[] = [];
  const budgetSkippedTokens: string[] = [];
  let stoppedReason: ExtractStoppedReason | null = null;
  let dispatchedLlmCampaigns = 0;
  let reservedInputTokens = 0;
  let corrupt: CorruptCacheError | null = null;

  const dispatch = (input: ReconstructCampaignInput, plan: CampaignPlan, reserved: number): void => {
    const result: ExtractCampaignResult = {
      campaignKey: plan.campaignKey,
      cacheKey: plan.cacheKey,
      plan: plan.plan,
      reservedInputTokens: reserved,
      outcomeStatus: null,
      attempt: 0,
      fromCache: false,
      sidecarPath: null,
      error: null,
    };
    results.push(result);
    runs.push(
      limit(async () => {
        let run: CampaignExtractionRunResult;
        try {
          run = await runCampaignExtraction(input, { profile, cacheDir, retryWithheld, graph });
        } catch (error) {
          if (error instanceof CorruptCacheError) corrupt ??= error;
          result.error = errorText(error);
          log(`[extract] ${plan.campaignKey} failed: ${result.error}`);
          return;
        }
        result.outcomeStatus = run.outcomeStatus;
        result.attempt = run.attempt;
        result.fromCache = run.fromCache;
        result.sidecarPath = run.sidecarPath;
        log(`[extract] ${plan.campaignKey} → ${run.outcomeStatus}${run.fromCache ? ' (cached)' : ''}`);
      }),
    );
  };

  try {
    for (const input of campaigns) {
      const plan = await planCampaign(input, profile, cacheDir, retryWithheld);
      if (plan.plan !== 'llm') {
        dispatch(input, plan, 0);
        continue;
      }
      // Synchronous budget check + reservation BEFORE limit(): no await between here and dispatch.
      if (dispatchedLlmCampaigns >= maxCampaigns) {
        budgetSkippedCampaigns.push(plan.campaignKey);
        stoppedReason ??= 'max_campaigns';
        results.push(skippedResult(plan, 'budget_skipped_campaigns'));
        continue;
      }
      if (reservedInputTokens + plan.estimatedTokens > maxInputTokens) {
        budgetSkippedTokens.push(plan.campaignKey);
        stoppedReason ??= 'max_input_tokens';
        results.push(skippedResult(plan, 'budget_skipped_tokens'));
        continue;
      }
      reservedInputTokens += plan.estimatedTokens;
      dispatchedLlmCampaigns += 1;
      dispatch(input, plan, plan.estimatedTokens);
    }
  } catch (error) {
    limit.clearQueue();
    await Promise.allSettled(runs);
    throw error;
  }

  await Promise.all(runs);
  if (corrupt) throw corrupt;

  const statusCounts: Partial<Record<CampaignExtractionStatus, number>> = {};
  for (const result of results) {
    if (result.outcomeStatus) statusCounts[result.outcomeStatus] = (statusCounts[result.outcomeStatus] ?? 0) + 1;
  }
  results.sort((a, b) => comparePaths(a.campaignKey, b.campaignKey));
  return {
    aiProfile: profile.profileId,
    dataDir: options.dataDir,
    cacheDir,
    concurrency,
    maxCampaigns,
    maxInputTokens,
    campaignCount: campaigns.length,
    dispatchedLlmCampaigns,
    reservedInputTokens,
    budgetSkippedCampaigns,
    budgetSkippedTokens,
    stoppedReason,
    statusCounts,
    erroredCampaigns: results.flatMap((r) => (r.error === null ? [] : [{ campaignKey: r.campaignKey, error: r.error }])),
    results,
  };
}

function skippedResult(plan: CampaignPlan, kind: 'budget_skipped_campaigns' | 'budget_skipped_tokens'): ExtractCampaignResult {
  return {
    campaignKey: plan.campaignKey,
    cacheKey: plan.cacheKey,
    plan: kind,
    reservedInputTokens: 0,
    outcomeStatus: null,
    attempt: 0,
    fromCache: false,
    sidecarPath: null,
    error: null,
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseIntegerFlag(name: string, raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw)) throw new Error(`--${name} must be a non-negative integer; got ${raw}`);
  return Number(raw);
}

async function main(): Promise<number> {
  disableLangSmithUnlessEnabled();
  try {
    const { values } = parseArgs({
      options: {
        'data-dir': { type: 'string' },
        'ai-profile': { type: 'string' },
        concurrency: { type: 'string' },
        'max-campaigns': { type: 'string' },
        'max-input-tokens': { type: 'string' },
        'retry-withheld': { type: 'boolean' },
      },
      strict: true,
      allowPositionals: false,
    });
    const summary = await extractCampaigns({
      dataDir: values['data-dir'] ?? (process.env.ACTIVIST_DATA_DIR || 'data'),
      aiProfile: values['ai-profile'],
      concurrency: parseIntegerFlag('concurrency', values.concurrency),
      maxCampaigns: parseIntegerFlag('max-campaigns', values['max-campaigns']),
      maxInputTokens: parseIntegerFlag('max-input-tokens', values['max-input-tokens']),
      retryWithheld: values['retry-withheld'] ?? false,
      log: (message) => console.error(message),
    });
    console.log(JSON.stringify(summary, null, 2));
    if (summary.stoppedReason) {
      console.error(
        `[extract] spend cap reached (${summary.stoppedReason}): ${summary.budgetSkippedCampaigns.length + summary.budgetSkippedTokens.length} campaign(s) left for a later run.`,
      );
    }
    return summary.erroredCampaigns.length > 0 ? 1 : 0;
  } catch (error) {
    console.error(`[extract] failed: ${(error as Error).message}`);
    return 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = await main();
}
