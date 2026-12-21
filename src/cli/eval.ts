import { randomUUID } from 'node:crypto';
import { mkdir, open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import pLimit from 'p-limit';
import {
  MAX_EXTRACTION_PROMPT_CHARS,
  PROVIDER_API_KEY_ENV,
  RECONSTRUCTION_VERSION,
  THESIS_13D_PROMPT_VERSION,
  THESIS_13D_SCHEMA_VERSION,
  VERIFIER_VERSION,
  parsePinnedAiProfile,
  resolveProviderApiKey,
  type PinnedAiProfile,
} from '../ai/config.ts';
import { gradeEvalCase, loadEvalDataset, type EvalCase, type EvalCaseGrade } from '../ai/evaluation.ts';
import {
  InvalidProviderEnvelopeError,
  ProviderDestinationError,
  incompatibleRoutingKeys,
  langSmithPublicationDestination,
  requireDirectProviderDestination,
  verifyProviderEnvelope,
} from '../ai/evaluation-transport.ts';
import { MAX_EXTRACTION_ATTEMPTS, TRANSIENT_RETRY_MAX_ATTEMPTS, runCampaignExtraction } from '../ai/graph.ts';
import { createLangChainExtractor, extractHttpStatus, isTransientHttpError, type ExtractionModelInvoker } from '../ai/providers.ts';
import { MAX_PARAGRAPH_IDS_PER_CATALYST, buildExtractionMessages } from '../ai/schemas.ts';
import { reconstructCampaign } from '../ingest/13d/state-machine.ts';
import { canonicalJson, sha256String } from '../shared/hash.ts';

export const DEFAULT_EVAL_PROFILES = ['anthropic:claude-sonnet-5-5', 'openai:gpt-5.2-2026-08-01'];
export const DEFAULT_EVAL_DATASET = 'tests/fixtures/eval-13d.json';
const DEFAULT_CONCURRENCY = 2;
const MAX_CONCURRENCY = 4;
const DEFAULT_REQUEST_BUDGET = 240;
const MAX_REQUEST_BUDGET = 600;
const REQUEST_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_TOKENS = 4_096;
const MAX_REQUESTS_PER_CASE = MAX_EXTRACTION_ATTEMPTS * TRANSIENT_RETRY_MAX_ATTEMPTS;
const liveComparisons = pLimit(1);
const TRACE_AND_VERBOSE_FLAGS = [
  'LANGSMITH_TRACING', 'LANGSMITH_TRACING_V2', 'LANGCHAIN_TRACING', 'LANGCHAIN_TRACING_V2', 'LANGCHAIN_VERBOSE',
  'LANGSMITH_DEBUG',
];

class EvalInputError extends Error {}

type SkipReason = 'empty_scope' | 'oversize_prompt';
type PreparedCase = EvalCase & {
  allowedParagraphIds: ReadonlySet<string>;
  promptChars: number;
  skipReason: SkipReason | null;
};

interface EvalPlan {
  schemaVersion: 1;
  datasetPath: string;
  datasetVersion: string;
  datasetDigest: string;
  outputPath: string;
  grading: 'deterministic_exact_match';
  settings: {
    concurrency: number;
    requestBudget: number;
    maxProviderRequests: number;
    requestTimeoutMs: number;
    maxOutputTokens: number;
    maxPromptChars: number;
    uploadLangSmith: boolean;
    publicationEndpoint: string | null;
  };
  profiles: Array<PinnedAiProfile & {
    extractionVersions: { reconstruction: string; verifier: string; schema: string; prompt: string };
    missingEnv: string | null;
  }>;
  cases: Array<{ caseId: string; promptChars: number; skipReason: SkipReason | null }>;
  incompatibleRoutingEnv: string[];
  incompatiblePublicationEnv: string[];
  blockers: Array<
    'missing_provider_keys' | 'missing_langsmith_key' | 'request_budget_exceeded' | 'no_eligible_cases' |
    'incompatible_provider_routing' | 'incompatible_langsmith_endpoint'
  >;
}

type CaseOutcome = {
  caseId: string;
  providerRequests: number;
} & (
  | { status: 'pass' | 'model_failure'; extractionStatus: 'citations_valid' | 'withheld_extraction_failed'; attempt: number; grade: EvalCaseGrade }
  | { status: 'skipped'; reason: SkipReason }
  | { status: 'execution_error'; error: 'provider_http' | 'provider_timeout' | 'provider_transport' | 'provider_destination' | 'request_limit' | 'evaluation_error'; httpStatus: number | null; transient: boolean }
);

interface ProfileOutcome {
  aiProfile: string;
  provider: PinnedAiProfile['provider'];
  status: 'completed' | 'incomplete';
  counts: Record<CaseOutcome['status'], number>;
  providerRequests: number;
  rates: Record<Exclude<keyof EvalCaseGrade, 'reasons'>, number> | null;
  perCase: CaseOutcome[];
}

interface EvalReport {
  mode: 'live';
  status: 'completed' | 'incomplete';
  generatedAt: string;
  plan: EvalPlan;
  profiles: ProfileOutcome[];
  upload: 'disabled' | 'completed' | 'failed';
}

export interface RunEvalOptions {
  live?: boolean;
  profiles?: ReadonlyArray<string>;
  singleProfile?: string;
  caseIds?: ReadonlyArray<string>;
  datasetPath?: string;
  outputPath?: string;
  concurrency?: number;
  maxRequests?: number;
  uploadLangSmith?: boolean;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  fetch?: typeof globalThis.fetch;
  modelInvokerFactory?: (profile: PinnedAiProfile) => ExtractionModelInvoker;
  uploadReport?: (report: EvalReport, apiKey: string) => Promise<void>;
}

function boundedInteger(value: number, max: number, flag: string): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new EvalInputError(`${flag} must be an integer from 1 to ${max}.`);
  }
  return value;
}

async function prepareEval(options: RunEvalOptions, env: NodeJS.ProcessEnv, startedAt: string) {
  if (options.singleProfile !== undefined && options.profiles !== undefined) {
    throw new EvalInputError('Choose either --profiles or --single-profile.');
  }
  let profiles: PinnedAiProfile[];
  if (options.singleProfile !== undefined) {
    const raw = options.singleProfile;
    if (typeof raw !== 'string' || raw.trim() === '' || raw.includes(',')) {
      throw new EvalInputError('--single-profile requires one pinned provider:model ID.');
    }
    try {
      profiles = [parsePinnedAiProfile(raw)];
    } catch {
      throw new EvalInputError('--single-profile requires one pinned provider:model ID.');
    }
  } else {
    try {
      profiles = (options.profiles ?? DEFAULT_EVAL_PROFILES).map((profile) => parsePinnedAiProfile(profile));
    } catch {
      throw new EvalInputError('Each --profiles entry must be a pinned provider:model ID.');
    }
    if (new Set(profiles.map((profile) => profile.profileId)).size !== profiles.length) {
      throw new EvalInputError('Duplicate --profiles entries.');
    }
    if (new Set(profiles.map((profile) => profile.provider)).size < 2) {
      throw new EvalInputError('Choose profiles from at least two distinct providers.');
    }
  }
  const concurrency = boundedInteger(options.concurrency ?? DEFAULT_CONCURRENCY, MAX_CONCURRENCY, '--concurrency');
  const requestBudget = boundedInteger(options.maxRequests ?? DEFAULT_REQUEST_BUDGET, MAX_REQUEST_BUDGET, '--max-requests');
  const datasetPath = options.datasetPath ?? DEFAULT_EVAL_DATASET;
  const dataset = await loadEvalDataset(datasetPath).catch(() => {
    throw new EvalInputError('Unable to read or validate the evaluation dataset.');
  });
  const selected = new Set(options.caseIds);
  if (options.caseIds && (selected.size !== options.caseIds.length || selected.size === 0)) {
    throw new EvalInputError('--cases requires unique case IDs.');
  }
  const selectedCases = options.caseIds ? dataset.cases.filter(({ caseId }) => selected.has(caseId)) : dataset.cases;
  if (options.caseIds && selected.size !== selectedCases.length) throw new EvalInputError('--cases contains an unknown case ID.');

  const cases = selectedCases.map((entry): PreparedCase => {
    const detail = reconstructCampaign(entry.campaign);
    const allowedParagraphIds = new Set(detail.currentActiveEvidence.map(({ id }) => id));
    for (const gold of entry.expectedCatalysts) {
      const required = gold.requiredParagraphIds ?? [];
      if (new Set(required).size !== required.length || required.length > MAX_PARAGRAPH_IDS_PER_CATALYST ||
        required.some((id) => !allowedParagraphIds.has(id))) {
        throw new EvalInputError('An expected citation is duplicated, out of scope, or exceeds the extraction citation limit.');
      }
    }

    const promptChars = allowedParagraphIds.size === 0 ? 0 : buildExtractionMessages(detail, []).promptChars;
    const skipReason = promptChars === 0 ? 'empty_scope' : promptChars > MAX_EXTRACTION_PROMPT_CHARS ? 'oversize_prompt' : null;
    return { ...entry, allowedParagraphIds, promptChars, skipReason };
  });

  const planProfiles = profiles.map((profile) => {
    const keyName = PROVIDER_API_KEY_ENV[profile.provider];
    return {
      ...profile,
      extractionVersions: {
        reconstruction: RECONSTRUCTION_VERSION,
        verifier: VERIFIER_VERSION,
        schema: THESIS_13D_SCHEMA_VERSION,
        prompt: THESIS_13D_PROMPT_VERSION,
      },
      missingEnv: env[keyName]?.trim() ? null : keyName,
    };
  });
  const eligibleCaseCount = cases.filter(({ skipReason }) => skipReason === null).length;
  const maxProviderRequests = eligibleCaseCount * profiles.length * MAX_REQUESTS_PER_CASE;
  const uploadLangSmith = options.uploadLangSmith ?? false;
  const publication = uploadLangSmith ? langSmithPublicationDestination(env) : { endpoint: null, incompatibleEnv: [] };
  const incompatibleRoutingEnv = incompatibleRoutingKeys(profiles.map(({ provider }) => provider), env);
  const blockers: EvalPlan['blockers'] = [];
  if (planProfiles.some(({ missingEnv }) => missingEnv !== null)) blockers.push('missing_provider_keys');
  if (uploadLangSmith && !env.LANGSMITH_API_KEY?.trim()) blockers.push('missing_langsmith_key');
  if (maxProviderRequests > requestBudget) blockers.push('request_budget_exceeded');
  if (eligibleCaseCount === 0) blockers.push('no_eligible_cases');
  if (incompatibleRoutingEnv.length > 0) blockers.push('incompatible_provider_routing');
  if (publication.incompatibleEnv.length > 0) blockers.push('incompatible_langsmith_endpoint');

  const plan: EvalPlan = {
    schemaVersion: 1,
    datasetPath,
    datasetVersion: dataset.datasetVersion,
    datasetDigest: sha256String(canonicalJson(dataset)),
    outputPath: options.outputPath ?? join('data', 'eval', `eval-${startedAt.replace(/[:.]/g, '-')}.json`),
    grading: 'deterministic_exact_match',
    settings: {
      concurrency,
      requestBudget,
      maxProviderRequests,
      requestTimeoutMs: REQUEST_TIMEOUT_MS,
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      maxPromptChars: MAX_EXTRACTION_PROMPT_CHARS,
      uploadLangSmith,
      publicationEndpoint: publication.endpoint,
    },
    profiles: planProfiles,
    cases: cases.map(({ caseId, promptChars, skipReason }) => ({ caseId, promptChars, skipReason })),
    incompatibleRoutingEnv,
    incompatiblePublicationEnv: publication.incompatibleEnv,
    blockers,
  };
  return { plan, cases };
}

async function evaluateCase(
  entry: PreparedCase,
  profile: PinnedAiProfile,
  apiKey: string,
  options: RunEvalOptions,
): Promise<CaseOutcome> {
  const { caseId, skipReason } = entry;
  let providerRequests = 0;
  if (skipReason) return { caseId, providerRequests, status: 'skipped', reason: skipReason };

  let requestLimitReached = false;
  let fetchFailed = false;
  let deadline: AbortSignal | undefined;
  let boundaryError: ProviderDestinationError | InvalidProviderEnvelopeError | undefined;
  let modelCompletionFailed = false;
  const boundedFetch: typeof globalThis.fetch = async (input, init) => {
    if (providerRequests >= MAX_REQUESTS_PER_CASE) {
      requestLimitReached = true;
      throw new Error('Provider request limit reached');
    }
    try {
      const destination = requireDirectProviderDestination(profile.provider, input);
      const request = new Request(input, init);
      deadline = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
      fetchFailed = false;
      providerRequests += 1;
      const response = await (options.fetch ?? globalThis.fetch)(request, {
        signal: AbortSignal.any([request.signal, deadline]),
        redirect: 'error',
      });
      const verified = await verifyProviderEnvelope(profile.provider, response, destination.pathname);
      modelCompletionFailed = verified.completion === 'model_failure';
      return verified.response;
    } catch (error) {
      if (error instanceof ProviderDestinationError || error instanceof InvalidProviderEnvelopeError) boundaryError = error;
      fetchFailed = true;
      throw error;
    }
  };
  try {
    const extract = options.modelInvokerFactory?.(profile) ??
      createLangChainExtractor(profile, { apiKey, fetch: boundedFetch, maxOutputTokens: MAX_OUTPUT_TOKENS, quiet: true });
    const modelInvoker: ExtractionModelInvoker = async (args) => {
      if (args.system.length + args.user.length > MAX_EXTRACTION_PROMPT_CHARS) {
        return { parsedOutput: null, refusalReason: 'Targeted retry exceeded the prompt limit' };
      }
      boundaryError = undefined;
      modelCompletionFailed = false;
      const noCompleteExtraction = { parsedOutput: null, refusalReason: 'Provider stopped without a complete extraction' };
      // The SDK can wrap a malformed envelope or parse plausible text from an interrupted generation.
      const result = await extract(args).catch((error: unknown) => {
        if (boundaryError || !modelCompletionFailed) throw boundaryError ?? error;
        return noCompleteExtraction;
      });
      if (boundaryError) throw boundaryError;
      return modelCompletionFailed ? noCompleteExtraction : result;
    };
    const run = await runCampaignExtraction(entry.campaign, {
      profile,
      modelInvoker,
      useCache: false,
      retryJitter: false,
      retryLogWarning: false,
    });
    const extractionStatus = run.outcomeStatus;
    if (extractionStatus !== 'citations_valid' && extractionStatus !== 'withheld_extraction_failed') {
      throw new Error('Unexpected extraction status');
    }
    const grade = gradeEvalCase(entry.expectedCatalysts, entry.allowedParagraphIds, run.refusalReason === null ? run.parsedOutput : null);
    return {
      caseId,
      providerRequests,
      status: extractionStatus === 'citations_valid' && grade.overallExactMatch ? 'pass' : 'model_failure',
      extractionStatus,
      attempt: run.attempt,
      grade,
    };
  } catch (error) {
    const httpStatus = extractHttpStatus(error);
    const transient = isTransientHttpError(error);
    const kind = error instanceof ProviderDestinationError ? 'provider_destination' :
      requestLimitReached ? 'request_limit' : httpStatus !== null ? 'provider_http' :
      deadline?.aborted ? 'provider_timeout' : fetchFailed || transient ? 'provider_transport' : 'evaluation_error';
    return { caseId, providerRequests, status: 'execution_error', error: kind, httpStatus, transient };
  }
}

function summarize(profile: PinnedAiProfile, perCase: CaseOutcome[]): ProfileOutcome {
  const counts: ProfileOutcome['counts'] = { pass: 0, model_failure: 0, execution_error: 0, skipped: 0 };
  for (const outcome of perCase) counts[outcome.status] += 1;
  const grades = perCase.flatMap((outcome) => 'grade' in outcome ? [outcome.grade] : []);
  const rate = (metric: Exclude<keyof EvalCaseGrade, 'reasons'>) =>
    grades.reduce((sum, grade) => sum + grade[metric], 0) / grades.length;
  return {
    aiProfile: profile.profileId,
    provider: profile.provider,
    status: counts.execution_error > 0 ? 'incomplete' : 'completed',
    counts,
    providerRequests: perCase.reduce((sum, outcome) => sum + outcome.providerRequests, 0),
    rates: grades.length === 0 ? null : {
      schemaAndCitationsValid: rate('schemaAndCitationsValid'),
      catalystStanceExactMatch: rate('catalystStanceExactMatch'),
      requiredCitationsCovered: rate('requiredCitationsCovered'),
      overallExactMatch: rate('overallExactMatch'),
    },
    perCase,
  };
}

async function publishReport(report: EvalReport, apiKey: string): Promise<void> {
  const apiUrl = report.plan.settings.publicationEndpoint;
  if (!apiUrl) throw new Error('Missing trusted LangSmith publication endpoint');
  const { Client } = await import('langsmith');
  const client = new Client({
    apiKey,
    apiUrl,
    autoBatchTracing: false,
    debug: false,
    omitTracedRuntimeInfo: true,
    tracingSamplingRate: 1,
    fetchOptions: { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
    fetchImplementation: async (input, init) => {
      const requestUrl = input instanceof Request ? input.url : String(input);
      const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
      if (requestUrl !== `${apiUrl}/runs` || method !== 'POST') throw new Error('Unexpected LangSmith publication request');
      return globalThis.fetch(input, { ...init, redirect: 'error' });
    },
  });
  await client.createRun({
    id: randomUUID(),
    name: 'activist-radar-13d-provider-comparison',
    run_type: 'chain',
    project_name: 'activist-radar-eval',
    start_time: Date.parse(report.generatedAt),
    end_time: Date.now(),
    inputs: {
      datasetDigest: report.plan.datasetDigest,
      settings: report.plan.settings,
    },
    outputs: { status: report.status, profiles: report.profiles },
  });
}

async function withQuietSdkEnvironment<T>(run: () => Promise<T>): Promise<T> {
  // Nested LangChain calls can re-read process flags even in a disabled trace context.
  const previous = TRACE_AND_VERBOSE_FLAGS.map((key) => [key, process.env[key]] as const);
  for (const key of TRACE_AND_VERBOSE_FLAGS) process.env[key] = 'false';
  try {
    return await run();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function compareWithoutTracing(plan: EvalPlan, cases: PreparedCase[], env: NodeJS.ProcessEnv, options: RunEvalOptions) {
  const { traceable } = await import('langsmith/traceable');
  return traceable(async () => {
    const results: ProfileOutcome[] = [];
    const limit = pLimit(plan.settings.concurrency);
    for (const profile of plan.profiles) {
      const apiKey = resolveProviderApiKey(profile.provider, env);
      const perCase = await Promise.all(cases.map((entry) => limit(() => evaluateCase(entry, profile, apiKey, options))));
      results.push(summarize(profile, perCase));
    }
    return results;
  }, { tracingEnabled: false })();
}

async function compare(plan: EvalPlan, cases: PreparedCase[], env: NodeJS.ProcessEnv, startedAt: string, options: RunEvalOptions) {
  // Reserve the report file before making calls. An existing file, even the input dataset, stays intact.
  const output = await (async () => {
    try {
      await mkdir(dirname(plan.outputPath), { recursive: true });
      return await open(plan.outputPath, 'wx', 0o600);
    } catch {
      throw new EvalInputError('Unable to create a new report file. Choose a writable, unused --output path.');
    }
  })();
  try {
    const profiles = await compareWithoutTracing(plan, cases, env, options);
    const report: EvalReport = {
      mode: 'live',
      status: profiles.some(({ status }) => status === 'incomplete') ? 'incomplete' : 'completed',
      generatedAt: startedAt,
      plan,
      profiles,
      upload: 'disabled',
    };
    if (plan.settings.uploadLangSmith) {
      try {
        await (options.uploadReport ?? publishReport)(report, env.LANGSMITH_API_KEY!);
        report.upload = 'completed';
      } catch {
        report.upload = 'failed';
      }
    }
    await output.writeFile(`${JSON.stringify(report, null, 2)}\n`, 'utf8');
    return report;
  } finally {
    await output.close();
  }
}

export async function runEval(options: RunEvalOptions = {}) {
  const env = options.env ?? process.env;
  const startedAt = (options.now?.() ?? new Date()).toISOString();
  const { plan, cases } = await prepareEval(options, env, startedAt);
  if (!options.live || plan.blockers.length > 0) {
    return { mode: 'preflight' as const, status: plan.blockers.length ? 'blocked' as const : 'ready' as const, plan };
  }
  return liveComparisons(() => withQuietSdkEnvironment(() => compare(plan, cases, env, startedAt, options)));
}

const USAGE = `Usage: pnpm eval [--live | --preflight] [--profiles <p1,p2> | --single-profile <provider:model>]
                 [--dataset <path>] [--cases <id1,id2>] [--output <path>] [--concurrency <1-${MAX_CONCURRENCY}>]
                 [--max-requests <1-${MAX_REQUEST_BUDGET}>] [--upload-langsmith | --local-only]

Default: network-free preflight. --live sends evidence to the selected providers.
--profiles compares at least two distinct providers. --single-profile opts into one pinned profile.
--upload-langsmith publishes only grades and run metadata after comparison.`;

export async function runEvalCli(args: string[]): Promise<number> {
  try {
    const { values } = parseArgs({
      args,
      options: {
        help: { type: 'boolean', short: 'h' },
        live: { type: 'boolean' },
        preflight: { type: 'boolean' },
        profiles: { type: 'string' },
        'single-profile': { type: 'string' },
        dataset: { type: 'string' },
        cases: { type: 'string' },
        output: { type: 'string' },
        'local-only': { type: 'boolean' },
        'upload-langsmith': { type: 'boolean' },
        concurrency: { type: 'string' },
        'max-requests': { type: 'string' },
      },
      strict: true,
      allowPositionals: false,
    });
    if (values.help) {
      console.log(USAGE);
      return 0;
    }
    if (values.live && values.preflight) throw new EvalInputError('Choose either --live or --preflight.');
    if (values['upload-langsmith'] && values['local-only']) throw new EvalInputError('Choose either --upload-langsmith or --local-only.');
    const splitList = (value?: string) => value?.split(',').map((item) => item.trim());
    const result = await runEval({
      live: values.live,
      profiles: splitList(values.profiles),
      singleProfile: values['single-profile'],
      caseIds: splitList(values.cases),
      datasetPath: values.dataset,
      outputPath: values.output,
      uploadLangSmith: values['upload-langsmith'],
      concurrency: values.concurrency === undefined ? undefined : Number(values.concurrency),
      maxRequests: values['max-requests'] === undefined ? undefined : Number(values['max-requests']),
    });
    console.log(JSON.stringify(result, null, 2));
    if (result.mode === 'preflight') return result.status === 'ready' ? 0 : 2;
    return result.status === 'incomplete' || result.upload === 'failed' ? 1 : 0;
  } catch (error) {
    const invalidInput = error instanceof EvalInputError;
    const invalidArguments = error instanceof TypeError && 'code' in error && String(error.code).startsWith('ERR_PARSE_ARGS_');
    const message = invalidInput ? error.message : invalidArguments ? 'Invalid arguments. Run pnpm eval --help.' : 'Evaluation could not complete.';
    console.error(JSON.stringify({ status: 'error', message }));
    return invalidInput || invalidArguments ? 2 : 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = await runEvalCli(process.argv.slice(2));
}
