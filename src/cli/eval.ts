/**
 * `pnpm eval [--profiles <p1,p2>] [--dataset <path>] [--output <path>] [--local-only] [--concurrency <n>]`
 *
 * Opt-in extraction eval over the hand-labeled 13D dataset (`tests/fixtures/eval-13d.json`) for
 * two or more pinned AI profiles. Every case runs through the production extraction graph
 * (targeted retry and verifier included) against a throwaway cache, then is graded by
 * deterministic exact match only: no LLM-as-a-judge.
 *
 * With `LANGSMITH_API_KEY` set (and no `--local-only`), each profile runs as a LangSmith
 * `evaluate()` experiment with the same deterministic evaluators. Otherwise it runs locally.
 * Both modes write a JSON report (default `data/eval/eval-<timestamp>.json`).
 *
 * Exit codes: 0 report written, 1 usage/profile/dataset error or failed run.
 */
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import pLimit from 'p-limit';
import { z } from 'zod';
import { type PinnedAiProfile, parsePinnedAiProfile } from '../ai/config.ts';
import { createExtractionGraph, runCampaignExtraction } from '../ai/graph.ts';
import type { ExtractionModelInvoker } from '../ai/providers.ts';
import {
  ActionStanceSchema,
  CatalystTypeSchema,
  PARAGRAPH_ID_REGEX,
  type Thesis13D,
  verifyThesisExtraction,
} from '../ai/schemas.ts';
import { RawCampaignInputSchema } from '../db/builder.ts';
import { reconstructCampaign } from '../ingest/13d/state-machine.ts';
import type { CampaignExtractionStatus } from '../shared/contracts.ts';
import { canonicalJson } from '../shared/hash.ts';
import { disableLangSmithUnlessEnabled } from './env.ts';

export const DEFAULT_EVAL_PROFILES: ReadonlyArray<string> = [
  'anthropic:claude-sonnet-5-5-20260929',
  'openai:gpt-5.2-2026-08-01',
];
export const DEFAULT_EVAL_DATASET = 'tests/fixtures/eval-13d.json';
export const DEFAULT_EVAL_CONCURRENCY = 2;
export const EVAL_METRIC_KEYS = [
  'schema_and_citations_valid',
  'catalyst_stance_exact_match',
  'required_citations_covered',
  'overall_exact_match',
] as const;
export type EvalMetricKey = (typeof EVAL_METRIC_KEYS)[number];

// ---------------------------------------------------------------------------
// Dataset
// ---------------------------------------------------------------------------

export const EvalExpectedCatalystSchema = z
  .object({
    catalystType: CatalystTypeSchema,
    actionStance: ActionStanceSchema,
    /** Paragraphs the matching predicted catalyst must cite (it may cite others too). */
    requiredParagraphIds: z.array(z.string().regex(PARAGRAPH_ID_REGEX)).min(1).optional(),
  })
  .strict();
export type EvalExpectedCatalyst = z.infer<typeof EvalExpectedCatalystSchema>;

export const EvalCaseSchema = z
  .object({
    caseId: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
    description: z.string().min(1),
    tags: z.array(z.string().min(1)),
    campaign: RawCampaignInputSchema,
    expectedCatalysts: z.array(EvalExpectedCatalystSchema),
  })
  .strict();
export type EvalCase = z.infer<typeof EvalCaseSchema>;

export const EvalDatasetSchema = z
  .object({
    datasetVersion: z.string().min(1),
    description: z.string().min(1),
    cases: z.array(EvalCaseSchema).min(1),
  })
  .strict()
  .superRefine((dataset, ctx) => {
    const seen = new Set<string>();
    dataset.cases.forEach((c, index) => {
      if (seen.has(c.caseId)) {
        ctx.addIssue({ code: 'custom', path: ['cases', index, 'caseId'], message: `duplicate caseId ${c.caseId}` });
      }
      seen.add(c.caseId);
    });
  });
export type EvalDataset = z.infer<typeof EvalDatasetSchema>;

export async function loadEvalDataset(path: string): Promise<EvalDataset> {
  return EvalDatasetSchema.parse(JSON.parse(await readFile(path, 'utf8')));
}

// ---------------------------------------------------------------------------
// Deterministic grading
// ---------------------------------------------------------------------------

export interface EvalGradeInput {
  expectedCatalysts: ReadonlyArray<EvalExpectedCatalyst>;
  allowedParagraphIds: Iterable<string>;
}

export interface EvalActual {
  /** The verified (or raw) model output; null when the run was withheld or errored. */
  thesis: Thesis13D | null;
  outcomeStatus: CampaignExtractionStatus | null;
}

export type Score = 0 | 1;

export interface EvalCaseGrade {
  schemaAndCitationsValid: Score;
  catalystStanceExactMatch: Score;
  requiredCitationsCovered: Score;
  overallExactMatch: Score;
  errors: string[];
}

const pairKey = (c: { catalystType: string; actionStance: string }): string => `${c.catalystType}:${c.actionStance}`;

function predictedCatalysts(thesis: unknown): Array<{ catalystType: string; actionStance: string; paragraphIds: string[] }> | null {
  if (typeof thesis !== 'object' || thesis === null) return null;
  const catalysts = (thesis as { catalysts?: unknown }).catalysts;
  if (!Array.isArray(catalysts)) return null;
  return catalysts.map((c: unknown) => {
    const record = (typeof c === 'object' && c !== null ? c : {}) as Record<string, unknown>;
    return {
      catalystType: String(record.catalystType),
      actionStance: String(record.actionStance),
      paragraphIds: Array.isArray(record.paragraphIds) ? record.paragraphIds.map(String) : [],
    };
  });
}

/** Exact-match grading of one case. Every metric is 0 or 1; nothing here calls a model. */
export function gradeEvalCase(gold: EvalGradeInput, actual: EvalActual): EvalCaseGrade {
  const errors: string[] = [];
  const allowed = new Set(gold.allowedParagraphIds);
  const usable = actual.thesis !== null && actual.outcomeStatus !== 'withheld_extraction_failed';
  if (!usable) errors.push(`no usable extraction (outcome ${actual.outcomeStatus ?? 'error'})`);

  let schemaAndCitationsValid: Score = 0;
  if (usable) {
    const verified = verifyThesisExtraction(actual.thesis, null, allowed);
    if (verified.ok) schemaAndCitationsValid = 1;
    else errors.push(...verified.errors);
  }

  const predicted = usable ? predictedCatalysts(actual.thesis) : null;
  let catalystStanceExactMatch: Score = 0;
  if (predicted) {
    const goldPairs = gold.expectedCatalysts.map(pairKey).sort();
    const predictedPairs = predicted.map(pairKey).sort();
    if (canonicalJson(goldPairs) === canonicalJson(predictedPairs)) catalystStanceExactMatch = 1;
    else errors.push(`catalyst/stance mismatch: expected [${goldPairs.join(', ')}], got [${predictedPairs.join(', ')}]`);
  }

  let requiredCitationsCovered: Score = 0;
  if (predicted) {
    // Each gold catalyst claims a distinct predicted catalyst with the same pair that cites
    // every required paragraph (greedy; gold pairs are tiny so this is exact in practice).
    const unclaimed = predicted.map((p, i) => ({ ...p, i }));
    const uncovered: string[] = [];
    for (const expected of gold.expectedCatalysts) {
      const required = expected.requiredParagraphIds ?? [];
      const index = unclaimed.findIndex(
        (p) => pairKey(p) === pairKey(expected) && required.every((id) => p.paragraphIds.includes(id)),
      );
      if (index === -1) uncovered.push(`${pairKey(expected)} [${required.join(', ')}]`);
      else unclaimed.splice(index, 1);
    }
    if (uncovered.length === 0) requiredCitationsCovered = 1;
    else errors.push(`required citations not covered: ${uncovered.join('; ')}`);
  }

  const overallExactMatch: Score =
    schemaAndCitationsValid && catalystStanceExactMatch && requiredCitationsCovered ? 1 : 0;
  return { schemaAndCitationsValid, catalystStanceExactMatch, requiredCitationsCovered, overallExactMatch, errors };
}

export function gradeToMetrics(grade: EvalCaseGrade): Record<EvalMetricKey, Score> {
  return {
    schema_and_citations_valid: grade.schemaAndCitationsValid,
    catalyst_stance_exact_match: grade.catalystStanceExactMatch,
    required_citations_covered: grade.requiredCitationsCovered,
    overall_exact_match: grade.overallExactMatch,
  };
}

/** Allowed paragraph IDs: the reconstructed campaign's current evidence. */
export function allowedParagraphIdsForCase(evalCase: EvalCase): string[] {
  return reconstructCampaign(evalCase.campaign).currentActiveEvidence.map((p) => p.id);
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

/** Minimal structural view of `langsmith/evaluation`'s `evaluate` that this runner relies on. */
export type LangSmithEvaluateFn = (
  target: (inputs: { caseId: string }) => Promise<EvalTargetOutputs>,
  options: {
    data: string;
    evaluators: Array<(args: { outputs: Record<string, unknown>; referenceOutputs?: Record<string, unknown> }) => {
      key: string;
      score: number;
      comment?: string;
    }>;
    experimentPrefix: string;
    description?: string;
    metadata?: Record<string, unknown>;
    maxConcurrency?: number;
  },
) => Promise<{ experimentName?: string }>;

export type SyncLangSmithDatasetFn = (args: {
  apiKey: string;
  datasetName: string;
  description: string;
  examples: Array<{ id: string; inputs: { caseId: string }; reference_outputs: EvalReferenceOutputs; metadata: Record<string, unknown> }>;
}) => Promise<void>;

// Type aliases (not interfaces) so they satisfy LangSmith's `KVMap` index signature.
export type EvalReferenceOutputs = {
  expectedCatalysts: EvalExpectedCatalyst[];
  allowedParagraphIds: string[];
};

export type EvalTargetOutputs = {
  caseId: string;
  outcomeStatus: CampaignExtractionStatus | null;
  thesis: Thesis13D | null;
  attempt: number;
  verifierErrors: string[];
  error: string | null;
};

export interface RunEvalOptions {
  profiles?: ReadonlyArray<string>;
  datasetPath?: string;
  outputPath?: string;
  localOnly?: boolean;
  concurrency?: number;
  /** Defaults to `LANGSMITH_API_KEY`; LangSmith mode needs it and `!localOnly`. */
  langsmithApiKey?: string;
  /** Injected invoker factory (tests); defaults to each profile's LangChain extractor. */
  modelInvokerFactory?: (profile: PinnedAiProfile) => ExtractionModelInvoker;
  langsmithEvaluate?: LangSmithEvaluateFn;
  syncLangSmithDataset?: SyncLangSmithDatasetFn;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  log?: (message: string) => void;
}

export interface EvalPerCase extends EvalCaseGrade {
  caseId: string;
  outcomeStatus: CampaignExtractionStatus | null;
  attempt: number;
  error: string | null;
}

export interface EvalProviderSummary {
  aiProfile: string;
  provider: string;
  caseCount: number;
  exactMatchRate: number;
  citationValidityRate: number;
  catalystStanceMatchRate: number;
  requiredCitationsCoverageRate: number;
  errorCount: number;
  experimentName: string | null;
  perCase: EvalPerCase[];
}

export interface EvalReport {
  mode: 'local' | 'langsmith';
  generatedAt: string;
  datasetPath: string;
  datasetVersion: string;
  datasetDigest: string;
  langsmithDatasetName: string | null;
  grading: 'deterministic_exact_match';
  profiles: EvalProviderSummary[];
  outputPath: string;
}

function rate(values: ReadonlyArray<number>): number {
  return values.length === 0 ? 0 : values.reduce((sum, v) => sum + v, 0) / values.length;
}

function summarize(profile: PinnedAiProfile, perCase: EvalPerCase[], experimentName: string | null): EvalProviderSummary {
  return {
    aiProfile: profile.profileId,
    provider: profile.provider,
    caseCount: perCase.length,
    exactMatchRate: rate(perCase.map((c) => c.overallExactMatch)),
    citationValidityRate: rate(perCase.map((c) => c.schemaAndCitationsValid)),
    catalystStanceMatchRate: rate(perCase.map((c) => c.catalystStanceExactMatch)),
    requiredCitationsCoverageRate: rate(perCase.map((c) => c.requiredCitationsCovered)),
    errorCount: perCase.filter((c) => c.error !== null).length,
    experimentName,
    perCase,
  };
}

function defaultOutputPath(now: Date): string {
  return join('data', 'eval', `eval-${now.toISOString().replace(/[:.]/g, '-')}.json`);
}

async function defaultSyncLangSmithDataset(args: Parameters<SyncLangSmithDatasetFn>[0]): Promise<void> {
  const { Client } = await import('langsmith');
  const client = new Client({ apiKey: args.apiKey });
  // Content-addressed name: an existing dataset already holds exactly these examples.
  if (await client.hasDataset({ datasetName: args.datasetName })) return;
  const dataset = await client.createDataset(args.datasetName, { description: args.description });
  await client.createExamples(args.examples.map((e) => ({ ...e, dataset_id: dataset.id })));
}

function makeDefaultLangSmithEvaluate(apiKey: string): LangSmithEvaluateFn {
  return async (target, evalOptions) => {
    const [{ evaluate }, { Client }] = await Promise.all([import('langsmith/evaluation'), import('langsmith')]);
    return evaluate(target, { ...evalOptions, client: new Client({ apiKey }) });
  };
}

/** Deterministic UUID (v4 layout) so re-syncs of the same case reuse the same example ID. */
function stableUuid(seed: string): string {
  const hex = createHash('sha256').update(seed).digest('hex');
  const variant = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Runs the eval for every profile. LangSmith `evaluate()` when an API key is available and
 * `localOnly` is false; otherwise local. Always writes the JSON report to `outputPath`.
 */
export async function runEval(options: RunEvalOptions = {}): Promise<EvalReport> {
  const env = options.env ?? process.env;
  disableLangSmithUnlessEnabled(env);
  const profileStrings = options.profiles ?? DEFAULT_EVAL_PROFILES;
  if (profileStrings.length < 2) throw new Error(`pnpm eval needs at least 2 profiles; got ${profileStrings.length}`);
  const profiles = profileStrings.map((p) => parsePinnedAiProfile(p));
  if (new Set(profiles.map((p) => p.profileId)).size !== profiles.length) throw new Error('duplicate --profiles entries');
  const concurrency = options.concurrency ?? DEFAULT_EVAL_CONCURRENCY;
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error(`--concurrency must be a positive integer; got ${concurrency}`);

  const datasetPath = options.datasetPath ?? DEFAULT_EVAL_DATASET;
  const dataset = await loadEvalDataset(datasetPath);
  const datasetDigest = createHash('sha256').update(canonicalJson(dataset)).digest('hex');
  const now = options.now ?? (() => new Date());
  const startedAt = now();
  const outputPath = options.outputPath ?? defaultOutputPath(startedAt);
  const log = options.log ?? (() => undefined);
  const apiKey = options.langsmithApiKey ?? env.LANGSMITH_API_KEY;
  const mode: EvalReport['mode'] = apiKey && !options.localOnly ? 'langsmith' : 'local';

  const casesById = new Map(dataset.cases.map((c) => [c.caseId, c] as const));
  const references = new Map(
    dataset.cases.map((c) => [
      c.caseId,
      { expectedCatalysts: c.expectedCatalysts, allowedParagraphIds: allowedParagraphIdsForCase(c) } satisfies EvalReferenceOutputs,
    ]),
  );

  // Fresh cache per eval run so every case actually calls the model.
  const cacheRoot = await mkdtemp(join(tmpdir(), 'activist-eval-'));
  const makeTarget = (profile: PinnedAiProfile) => {
    const graph = createExtractionGraph({
      profile,
      cacheDir: join(cacheRoot, profile.profileId.replace(/[^A-Za-z0-9._-]/g, '_')),
      modelInvoker: options.modelInvokerFactory?.(profile),
      env,
      now,
    });
    return async ({ caseId }: { caseId: string }): Promise<EvalTargetOutputs> => {
      const evalCase = casesById.get(caseId);
      if (!evalCase) throw new Error(`unknown eval caseId ${caseId}`);
      try {
        const run = await runCampaignExtraction(evalCase.campaign, { profile, graph });
        const usable = run.outcomeStatus === 'citations_valid';
        return {
          caseId,
          outcomeStatus: run.outcomeStatus,
          thesis: usable ? (run.parsedOutput as Thesis13D) : null,
          attempt: run.attempt,
          verifierErrors: run.verifierErrors,
          error: null,
        };
      } catch (error) {
        return {
          caseId,
          outcomeStatus: null,
          thesis: null,
          attempt: 0,
          verifierErrors: [],
          error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
        };
      }
    };
  };
  const gradeOutputs = (outputs: EvalTargetOutputs): EvalPerCase => {
    const reference = references.get(outputs.caseId)!;
    const grade = gradeEvalCase(reference, { thesis: outputs.thesis, outcomeStatus: outputs.outcomeStatus });
    return { caseId: outputs.caseId, outcomeStatus: outputs.outcomeStatus, attempt: outputs.attempt, error: outputs.error, ...grade };
  };

  let langsmithDatasetName: string | null = null;
  const summaries: EvalProviderSummary[] = [];
  try {
    if (mode === 'local') {
      for (const profile of profiles) {
        const target = makeTarget(profile);
        const limit = pLimit(concurrency);
        const perCase = await Promise.all(dataset.cases.map((c) => limit(async () => gradeOutputs(await target({ caseId: c.caseId })))));
        const summary = summarize(profile, perCase, null);
        log(`[eval] ${profile.profileId}: exact match ${summary.exactMatchRate.toFixed(3)} over ${summary.caseCount} cases`);
        summaries.push(summary);
      }
    } else {
      langsmithDatasetName = `activist-radar-eval-13d-v${dataset.datasetVersion}-${datasetDigest.slice(0, 12)}`;
      await (options.syncLangSmithDataset ?? defaultSyncLangSmithDataset)({
        apiKey: apiKey!,
        datasetName: langsmithDatasetName,
        description: dataset.description,
        examples: dataset.cases.map((c) => ({
          id: stableUuid(`${datasetDigest}:${c.caseId}`),
          inputs: { caseId: c.caseId },
          reference_outputs: references.get(c.caseId)!,
          metadata: { tags: c.tags, description: c.description },
        })),
      });
      const evaluate = options.langsmithEvaluate ?? makeDefaultLangSmithEvaluate(apiKey!);
      for (const profile of profiles) {
        const perCase = new Map<string, EvalPerCase>();
        const gradeOnce = (outputs: Record<string, unknown>): EvalPerCase => {
          const typed = outputs as unknown as EvalTargetOutputs;
          let graded = perCase.get(typed.caseId);
          if (!graded) {
            graded = gradeOutputs(typed);
            perCase.set(typed.caseId, graded);
          }
          return graded;
        };
        const metricEvaluator =
          (key: EvalMetricKey) =>
          ({ outputs }: { outputs: Record<string, unknown> }) => {
            const graded = gradeOnce(outputs);
            return { key, score: gradeToMetrics(graded)[key], comment: graded.errors.join('; ') || undefined };
          };
        const experiment = await evaluate(makeTarget(profile), {
          data: langsmithDatasetName,
          evaluators: EVAL_METRIC_KEYS.map(metricEvaluator),
          experimentPrefix: `activist-radar-13d-${profile.profileId}`,
          description: `Deterministic exact-match 13D extraction eval for ${profile.profileId}`,
          metadata: { aiProfile: profile.profileId, provider: profile.provider, datasetDigest, grading: 'deterministic_exact_match' },
          maxConcurrency: concurrency,
        });
        const ordered = dataset.cases.flatMap((c) => perCase.get(c.caseId) ?? []);
        const summary = summarize(profile, ordered, experiment.experimentName ?? null);
        log(`[eval] ${profile.profileId}: exact match ${summary.exactMatchRate.toFixed(3)} (LangSmith ${summary.experimentName ?? 'experiment'})`);
        summaries.push(summary);
      }
    }
  } finally {
    await rm(cacheRoot, { recursive: true, force: true });
  }

  const report: EvalReport = {
    mode,
    generatedAt: startedAt.toISOString(),
    datasetPath,
    datasetVersion: dataset.datasetVersion,
    datasetDigest,
    langsmithDatasetName,
    grading: 'deterministic_exact_match',
    profiles: summaries,
    outputPath,
  };
  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  return report;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

async function main(): Promise<number> {
  disableLangSmithUnlessEnabled();
  try {
    const { values } = parseArgs({
      options: {
        profiles: { type: 'string' },
        dataset: { type: 'string' },
        output: { type: 'string' },
        'local-only': { type: 'boolean' },
        concurrency: { type: 'string' },
      },
      strict: true,
      allowPositionals: false,
    });
    if (values.concurrency !== undefined && !/^\d+$/.test(values.concurrency)) {
      throw new Error(`--concurrency must be a positive integer; got ${values.concurrency}`);
    }
    const report = await runEval({
      profiles: values.profiles?.split(',').map((p) => p.trim()).filter((p) => p !== ''),
      datasetPath: values.dataset,
      outputPath: values.output,
      localOnly: values['local-only'] ?? false,
      concurrency: values.concurrency === undefined ? undefined : Number(values.concurrency),
      log: (message) => console.error(message),
    });
    console.log(
      JSON.stringify(
        {
          mode: report.mode,
          outputPath: report.outputPath,
          langsmithDatasetName: report.langsmithDatasetName,
          profiles: report.profiles.map(({ perCase: _perCase, ...rest }) => rest),
        },
        null,
        2,
      ),
    );
    return report.profiles.some((p) => p.errorCount > 0) ? 1 : 0;
  } catch (error) {
    console.error(`[eval] failed: ${(error as Error).message}`);
    return 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = await main();
}
