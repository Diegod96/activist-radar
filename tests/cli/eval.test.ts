import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { PinnedAiProfile } from '../../src/ai/config.ts';
import { InvalidAiProfileError } from '../../src/ai/config.ts';
import type { ExtractionModelInvoker } from '../../src/ai/providers.ts';
import { ActionStanceSchema, CatalystTypeSchema } from '../../src/ai/schemas.ts';
import {
  type EvalDataset,
  EvalDatasetSchema,
  EVAL_METRIC_KEYS,
  type EvalReport,
  type LangSmithEvaluateFn,
  type SyncLangSmithDatasetFn,
  allowedParagraphIdsForCase,
  gradeEvalCase,
  runEval,
} from '../../src/cli/eval.ts';
import { reconstructCampaign } from '../../src/ingest/13d/state-machine.ts';
import { makeTempDir } from '../ai/fixtures.ts';

const DATASET_PATH = new URL('../fixtures/eval-13d.json', import.meta.url).pathname;
const PROFILES = ['anthropic:claude-sonnet-5-5-20260929', 'openai:gpt-5.2-2026-08-01'];

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function tempDir(): Promise<string> {
  const { dir, cleanup } = await makeTempDir('activist-eval-test-');
  cleanups.push(cleanup);
  return dir;
}

async function loadDataset(): Promise<EvalDataset> {
  return EvalDatasetSchema.parse(JSON.parse(await readFile(DATASET_PATH, 'utf8')));
}

/** Answers every case with its gold catalysts, citing the required paragraphs. */
function oracleInvoker(dataset: EvalDataset): ExtractionModelInvoker {
  const byKey = new Map(dataset.cases.map((c) => [c.campaign.campaignKey, c]));
  return async ({ user }) => {
    const campaignKey = /- campaignKey: (\S+)/.exec(user)![1]!;
    const evalCase = byKey.get(campaignKey)!;
    return {
      parsedOutput: {
        catalysts: evalCase.expectedCatalysts.map((e) => ({
          catalystType: e.catalystType,
          actionStance: e.actionStance,
          summary: `${e.catalystType} (${e.actionStance})`,
          paragraphIds: e.requiredParagraphIds ?? [allowedParagraphIdsForCase(evalCase)[0]!],
        })),
      },
      refusalReason: null,
    };
  };
}

/** Always returns a valid empty extraction. */
const alwaysEmpty: ExtractionModelInvoker = async () => ({ parsedOutput: { catalysts: [] }, refusalReason: null });

function invokerFactory(dataset: EvalDataset) {
  const calls: string[] = [];
  const factory = (profile: PinnedAiProfile): ExtractionModelInvoker => {
    const inner = profile.provider === 'anthropic' ? oracleInvoker(dataset) : alwaysEmpty;
    return async (args) => {
      calls.push(profile.profileId);
      return inner(args);
    };
  };
  return { factory, calls };
}

describe('eval-13d.json dataset', () => {
  it('is a valid, hand-labeled dataset covering every category, stance and scope edge case', async () => {
    const dataset = await loadDataset();
    expect(dataset.cases.length).toBeGreaterThanOrEqual(15);
    expect(dataset.cases).toHaveLength(18);

    const expected = dataset.cases.flatMap((c) => c.expectedCatalysts);
    expect(new Set(expected.map((e) => e.catalystType))).toEqual(new Set(CatalystTypeSchema.options));
    expect(new Set(expected.map((e) => e.actionStance))).toEqual(new Set(ActionStanceSchema.options));
    expect(dataset.cases.some((c) => c.expectedCatalysts.length === 0)).toBe(true);
    expect(dataset.cases.some((c) => c.expectedCatalysts.length >= 2)).toBe(true);
    expect(dataset.cases.some((c) => c.expectedCatalysts.length === 3)).toBe(true);

    const citedSourceKinds = new Set<string>();
    const citedExhibitSeqs = new Set<string>();
    let incremental = 0;
    for (const evalCase of dataset.cases) {
      const detail = reconstructCampaign(evalCase.campaign);
      if (detail.campaign.extractionScope === 'incremental_amendment_only') {
        incremental += 1;
        // Uncertain or superseded history exists or the base is unknown; none of it is citable.
        const outOfScope = detail.historyParagraphs.filter((p) => p.state !== 'verified_incremental').map((p) => p.id);
        for (const e of evalCase.expectedCatalysts) {
          for (const id of e.requiredParagraphIds ?? []) expect(outOfScope).not.toContain(id);
        }
      }
      const evidence = new Map(detail.currentActiveEvidence.map((p) => [p.id, p]));
      for (const e of evalCase.expectedCatalysts) {
        for (const id of e.requiredParagraphIds ?? []) {
          expect(evidence.has(id), `${evalCase.caseId}: ${id} is in current evidence`).toBe(true);
          citedSourceKinds.add(evidence.get(id)!.sourceKind);
          citedExhibitSeqs.add(evidence.get(id)!.exhibitSeq);
        }
      }
    }
    expect(incremental).toBeGreaterThanOrEqual(2);
    expect(citedSourceKinds).toEqual(new Set(['item4', 'exhibit_html', 'exhibit_pdf']));
    expect(citedExhibitSeqs).toContain('EX99');
    expect(citedExhibitSeqs).toContain('EX99.1');
  });
});

describe('gradeEvalCase (deterministic exact match)', () => {
  const P0 = '0000000001-25-000001:item4:0';
  const P1 = '0000000001-25-000001:item4:1';
  const gold = {
    expectedCatalysts: [
      { catalystType: 'board_representation' as const, actionStance: 'demanding' as const, requiredParagraphIds: [P1] },
    ],
    allowedParagraphIds: [P0, P1],
  };
  const thesis = (catalystType: string, actionStance: string, paragraphIds: string[]) =>
    ({ catalysts: [{ catalystType, actionStance, summary: 'Seek board seats.', paragraphIds }] }) as never;

  it('scores an exact match as 1 on every metric', () => {
    const grade = gradeEvalCase(gold, { thesis: thesis('board_representation', 'demanding', [P1]), outcomeStatus: 'citations_valid' });
    expect(grade).toMatchObject({ schemaAndCitationsValid: 1, catalystStanceExactMatch: 1, requiredCitationsCovered: 1, overallExactMatch: 1 });
    expect(grade.errors).toEqual([]);
  });

  it('scores a wrong stance or a wrong catalyst type as 0', () => {
    const stance = gradeEvalCase(gold, { thesis: thesis('board_representation', 'proposing', [P1]), outcomeStatus: 'citations_valid' });
    expect(stance).toMatchObject({ schemaAndCitationsValid: 1, catalystStanceExactMatch: 0, overallExactMatch: 0 });
    const type = gradeEvalCase(gold, { thesis: thesis('governance_change', 'demanding', [P1]), outcomeStatus: 'citations_valid' });
    expect(type).toMatchObject({ catalystStanceExactMatch: 0, requiredCitationsCovered: 0, overallExactMatch: 0 });
  });

  it('scores a hallucinated paragraph ID as 0', () => {
    const grade = gradeEvalCase(gold, {
      thesis: thesis('board_representation', 'demanding', ['0000000001-25-000001:item4:99']),
      outcomeStatus: 'citations_valid',
    });
    expect(grade).toMatchObject({ schemaAndCitationsValid: 0, catalystStanceExactMatch: 1, requiredCitationsCovered: 0, overallExactMatch: 0 });
  });

  it('scores a valid empty extraction against empty gold as 1, and an extra catalyst as 0', () => {
    const emptyGold = { expectedCatalysts: [], allowedParagraphIds: [P0, P1] };
    expect(gradeEvalCase(emptyGold, { thesis: { catalysts: [] }, outcomeStatus: 'citations_valid' }).overallExactMatch).toBe(1);
    expect(
      gradeEvalCase(emptyGold, { thesis: thesis('passive_monitoring', 'monitoring', [P0]), outcomeStatus: 'citations_valid' })
        .overallExactMatch,
    ).toBe(0);

    const extra = {
      catalysts: [
        { catalystType: 'board_representation', actionStance: 'demanding', summary: 'Seats.', paragraphIds: [P1] },
        { catalystType: 'capital_allocation', actionStance: 'proposing', summary: 'Buyback.', paragraphIds: [P0] },
      ],
    } as never;
    expect(gradeEvalCase(gold, { thesis: extra, outcomeStatus: 'citations_valid' })).toMatchObject({
      catalystStanceExactMatch: 0,
      overallExactMatch: 0,
    });
  });

  it('scores a withheld or errored run as 0', () => {
    expect(gradeEvalCase(gold, { thesis: null, outcomeStatus: 'withheld_extraction_failed' }).overallExactMatch).toBe(0);
    expect(gradeEvalCase({ expectedCatalysts: [], allowedParagraphIds: [P0] }, { thesis: null, outcomeStatus: null }).overallExactMatch).toBe(0);
  });
});

describe('runEval', () => {
  it('runs locally across two providers and writes a JSON report when LANGSMITH_API_KEY is unset', async () => {
    const dataset = await loadDataset();
    const outputPath = join(await tempDir(), 'nested', 'report.json');
    const { factory, calls } = invokerFactory(dataset);

    const report = await runEval({ profiles: PROFILES, datasetPath: DATASET_PATH, outputPath, modelInvokerFactory: factory, env: {} });

    expect(report.mode).toBe('local');
    expect(report.langsmithDatasetName).toBeNull();
    const written = JSON.parse(await readFile(outputPath, 'utf8')) as EvalReport;
    expect(written).toEqual(report);
    expect(written.profiles.map((p) => p.aiProfile)).toEqual(PROFILES);

    const [anthropic, openai] = written.profiles;
    expect(anthropic).toMatchObject({ provider: 'anthropic', caseCount: 18, exactMatchRate: 1, citationValidityRate: 1, errorCount: 0 });
    const emptyCases = dataset.cases.filter((c) => c.expectedCatalysts.length === 0).length;
    expect(openai).toMatchObject({ provider: 'openai', caseCount: 18, citationValidityRate: 1, errorCount: 0 });
    expect(openai!.exactMatchRate).toBeCloseTo(emptyCases / 18);
    expect(openai!.perCase).toHaveLength(18);
    expect(calls.filter((p) => p === PROFILES[0])).toHaveLength(18);
    expect(calls.filter((p) => p === PROFILES[1])).toHaveLength(18);
  });

  it('uses LangSmith evaluate() once per provider with deterministic evaluators when an API key is set', async () => {
    const dataset = await loadDataset();
    const outputPath = join(await tempDir(), 'report.json');
    const { factory } = invokerFactory(dataset);
    const synced: Array<Parameters<SyncLangSmithDatasetFn>[0]> = [];
    const syncLangSmithDataset: SyncLangSmithDatasetFn = async (args) => {
      synced.push(args);
    };
    const evaluateCalls: Array<{ data: string; evaluatorKeys: string[]; experimentPrefix: string; scores: number[] }> = [];
    const langsmithEvaluate: LangSmithEvaluateFn = async (target, options) => {
      const scores: number[] = [];
      const evaluatorKeys = new Set<string>();
      for (const example of synced[0]!.examples) {
        const outputs = await target(example.inputs);
        for (const evaluator of options.evaluators) {
          const result = evaluator({ outputs, referenceOutputs: example.reference_outputs });
          evaluatorKeys.add(result.key);
          scores.push(result.score);
        }
      }
      evaluateCalls.push({ data: options.data, evaluatorKeys: [...evaluatorKeys], experimentPrefix: options.experimentPrefix, scores });
      return { experimentName: `${options.experimentPrefix}-stub` };
    };

    const report = await runEval({
      profiles: PROFILES,
      datasetPath: DATASET_PATH,
      outputPath,
      langsmithApiKey: 'ls-test-key',
      langsmithEvaluate,
      syncLangSmithDataset,
      modelInvokerFactory: factory,
      env: {},
    });

    expect(report.mode).toBe('langsmith');
    expect(synced).toHaveLength(1);
    expect(synced[0]!.datasetName).toBe(report.langsmithDatasetName);
    expect(synced[0]!.examples).toHaveLength(18);
    expect(evaluateCalls).toHaveLength(2);
    for (const call of evaluateCalls) {
      expect(call.data).toBe(report.langsmithDatasetName);
      expect(call.evaluatorKeys).toEqual([...EVAL_METRIC_KEYS]);
      expect(call.scores.every((s) => s === 0 || s === 1)).toBe(true);
    }
    expect(report.profiles.map((p) => p.experimentName)).toEqual(evaluateCalls.map((c) => `${c.experimentPrefix}-stub`));
    expect(report.profiles[0]).toMatchObject({ exactMatchRate: 1, caseCount: 18 });
    expect(report.profiles[1]!.exactMatchRate).toBeLessThan(1);
  });

  it('stays local with --local-only and rejects fewer than two or unpinned profiles', async () => {
    const dataset = await loadDataset();
    const outputPath = join(await tempDir(), 'report.json');
    let evaluated = 0;
    const report = await runEval({
      profiles: PROFILES,
      datasetPath: DATASET_PATH,
      outputPath,
      localOnly: true,
      langsmithApiKey: 'ls-test-key',
      langsmithEvaluate: async () => {
        evaluated += 1;
        return {};
      },
      modelInvokerFactory: invokerFactory(dataset).factory,
      env: {},
    });
    expect(report.mode).toBe('local');
    expect(evaluated).toBe(0);

    await expect(runEval({ profiles: [PROFILES[0]!], datasetPath: DATASET_PATH, outputPath, env: {} })).rejects.toThrow(/at least 2/);
    await expect(
      runEval({ profiles: [PROFILES[0]!, 'openai:gpt-5.2'], datasetPath: DATASET_PATH, outputPath, env: {} }),
    ).rejects.toBeInstanceOf(InvalidAiProfileError);
  });
});
