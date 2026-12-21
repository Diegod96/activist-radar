import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { gradeEvalCase, loadEvalDataset } from '../../src/ai/evaluation.ts';
import type { ExtractionModelInvoker } from '../../src/ai/providers.ts';
import { ActionStanceSchema, CatalystTypeSchema } from '../../src/ai/schemas.ts';
import { DEFAULT_EVAL_PROFILES, runEval, runEvalCli } from '../../src/cli/eval.ts';
import { reconstructCampaign } from '../../src/ingest/13d/state-machine.ts';
import { makeTempDir } from '../ai/fixtures.ts';

const DATASET_PATH = fileURLToPath(new URL('../fixtures/eval-13d.json', import.meta.url));
const PROFILES = DEFAULT_EVAL_PROFILES;
const TEST_ENV = {
  ANTHROPIC_API_KEY: 'test-only-anthropic-secret',
  OPENAI_API_KEY: 'test-only-openai-secret',
  LANGSMITH_API_KEY: 'test-only-langsmith-secret',
  ACTIVIST_ENABLE_LANGSMITH: '1',
};
const emptyCase = 'passive-boilerplate-empty';
const firstCase = 'board-demand-slate';
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function tempDir(): Promise<string> {
  const { dir, cleanup } = await makeTempDir('activist-eval-test-');
  cleanups.push(cleanup);
  return dir;
}

function loadDataset() {
  return loadEvalDataset(DATASET_PATH);
}

const alwaysEmpty: ExtractionModelInvoker = async () => ({ parsedOutput: { catalysts: [] }, refusalReason: null });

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

describe('deterministic grades', () => {
  const first = '0000000001-25-000001:item4:0';
  const second = '0000000001-25-000001:item4:1';
  const allowed = new Set([first, second]);
  const pair = { catalystType: 'board_representation', actionStance: 'demanding' } as const;
  const catalyst = (paragraphIds: string[]) => ({ ...pair, summary: 'Seek board seats.', paragraphIds });
  const gold = [{ ...pair, requiredParagraphIds: [second] }];

  it('distinguishes category matches, citation scope, and required evidence', () => {
    expect(gradeEvalCase(gold, allowed, { catalysts: [catalyst([second])] }).overallExactMatch).toBe(1);
    expect(gradeEvalCase(gold, allowed, { catalysts: [catalyst([first])] })).toMatchObject({
      schemaAndCitationsValid: 1, catalystStanceExactMatch: 1, requiredCitationsCovered: 0, overallExactMatch: 0,
    });
    const bogusId = '0000000001-25-000001:item4:99';
    const invalid = gradeEvalCase(gold, allowed, { catalysts: [catalyst([second, bogusId])] });
    expect(invalid).toMatchObject({
      schemaAndCitationsValid: 0, catalystStanceExactMatch: 1, requiredCitationsCovered: 1, overallExactMatch: 0,
    });
    expect(JSON.stringify(invalid)).not.toContain(bogusId);
    const wrong = { ...catalyst([second]), actionStance: 'monitoring' };
    expect(gradeEvalCase(gold, allowed, { catalysts: [wrong] }).catalystStanceExactMatch).toBe(0);
  });

  it('matches repeated pairs one-to-one regardless of catalyst order', () => {
    const repeatedGold = [{ ...pair, requiredParagraphIds: [first] }, { ...pair, requiredParagraphIds: [second] }];
    const broad = catalyst([first, second]);
    const narrow = catalyst([first]);
    expect(gradeEvalCase(repeatedGold, allowed, { catalysts: [broad, narrow] }).overallExactMatch).toBe(1);
    expect(gradeEvalCase(repeatedGold, allowed, { catalysts: [narrow, broad] }).overallExactMatch).toBe(1);
    expect(gradeEvalCase(repeatedGold, allowed, { catalysts: [broad] })).toMatchObject({
      requiredCitationsCovered: 0, catalystStanceExactMatch: 0,
    });
  });

  it('grades a valid empty answer and refuses to treat missing output as empty', () => {
    expect(gradeEvalCase([], allowed, { catalysts: [] }).overallExactMatch).toBe(1);
    expect(gradeEvalCase([], allowed, null).overallExactMatch).toBe(0);
    expect(gradeEvalCase(gold, allowed, { catalysts: [catalyst([second]), catalyst([first])] })).toMatchObject({
      catalystStanceExactMatch: 0, overallExactMatch: 0,
    });
  });
});

describe('eval preflight', () => {
  it('plans the entire fixture without I/O to providers, uploads, or writing a report even with keys present', async () => {
    const outputPath = join(await tempDir(), 'report.json');
    const factory = vi.fn(() => alwaysEmpty);
    const uploadReport = vi.fn();
    const preflight = await runEval({ datasetPath: DATASET_PATH, env: TEST_ENV, outputPath, modelInvokerFactory: factory, uploadReport });
    expect(preflight).toMatchObject({
      mode: 'preflight',
      status: 'ready',
      plan: {
        blockers: [],
        settings: { maxProviderRequests: 216, requestBudget: 240, uploadLangSmith: false },
      },
    });
    expect(preflight.plan.cases).toHaveLength(18);
    expect(preflight.plan.datasetDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(preflight.plan.profiles.map(({ profileId }) => profileId)).toEqual(PROFILES);
    expect(factory).not.toHaveBeenCalled();
    expect(uploadReport).not.toHaveBeenCalled();
    await expect(readFile(outputPath, 'utf8')).rejects.toHaveProperty('code', 'ENOENT');
  });

  it('blocks the entire comparison when any key is missing or the maximum request count exceeds the budget', async () => {
    const factory = vi.fn(() => alwaysEmpty);
    const result = await runEval({
      live: true, datasetPath: DATASET_PATH, caseIds: [firstCase], maxRequests: 11,
      uploadLangSmith: true, env: { ANTHROPIC_API_KEY: 'valid-test-value', OPENAI_API_KEY: '  ' }, modelInvokerFactory: factory,
    });
    expect(result).toMatchObject({
      mode: 'preflight',
      status: 'blocked',
      plan: {
        blockers: ['missing_provider_keys', 'missing_langsmith_key', 'request_budget_exceeded'],
        settings: { maxProviderRequests: 12 },
      },
    });
    expect(result.plan.profiles.map(({ missingEnv }) => missingEnv)).toEqual([null, 'OPENAI_API_KEY']);
    expect(JSON.stringify(result)).not.toContain('valid-test-value');
    expect(factory).not.toHaveBeenCalled();
  });

  it('rejects unpinned, duplicate, single-provider, or unknown case selections before execution', async () => {
    const base = { env: TEST_ENV, datasetPath: DATASET_PATH, live: true };
    await expect(runEval({ ...base, profiles: [PROFILES[0]!, 'openai:gpt-5.2'] })).rejects.toThrow('pinned');
    await expect(runEval({ ...base, profiles: [PROFILES[0]!, PROFILES[0]!] })).rejects.toThrow('Duplicate');
    await expect(runEval({ ...base, profiles: [PROFILES[0]!, 'anthropic:claude-3-5-sonnet-20241022'] })).rejects.toThrow('distinct');
    await expect(runEval({ ...base, caseIds: ['missing-case'] })).rejects.toThrow('unknown case');
    await expect(runEval({ ...base, concurrency: 5 })).rejects.toThrow('--concurrency');
  });

  it('rejects out-of-scope gold citations and protects existing output before calling a model', async () => {
    const dataset = await loadDataset();
    dataset.cases[0]!.expectedCatalysts[0]!.requiredParagraphIds = ['0000000001-25-000001:item4:0'];
    const path = join(await tempDir(), 'dataset.json');
    await writeFile(path, JSON.stringify(dataset));
    const factory = vi.fn(() => alwaysEmpty);
    await expect(runEval({ live: true, env: TEST_ENV, datasetPath: path, modelInvokerFactory: factory })).rejects.toThrow('out of scope');

    await expect(runEval({ live: true, env: TEST_ENV, datasetPath: DATASET_PATH, outputPath: path, modelInvokerFactory: factory }))
      .rejects.toThrow('unused --output');
    expect(factory).not.toHaveBeenCalled();
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual(dataset);
  });

  it('exits with structured missing-key or invalid-input output from the CLI', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await runEvalCli(['--live', '--dataset', DATASET_PATH])).toBe(2);
    expect(error.mock.calls).toHaveLength(0);
    expect(JSON.parse(log.mock.calls[0]![0])).toMatchObject({ status: 'blocked', mode: 'preflight' });

    expect(await runEvalCli(['--profiles', 'sensitive-unparsed-value'])).toBe(2);
    expect(log.mock.calls).toHaveLength(1);
    const stderr = error.mock.calls[0]![0];
    expect(JSON.parse(stderr)).toMatchObject({ status: 'error' });
    expect(stderr).not.toContain('sensitive-unparsed-value');
  });

  it('supports opt-in --single-profile preflight with one provider key and blocks when it is missing', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const fetch = vi.spyOn(globalThis, 'fetch');
    vi.stubEnv('ANTHROPIC_API_KEY', 'test-only-anthropic-secret');
    expect(await runEvalCli([
      '--preflight', '--single-profile', 'anthropic:claude-sonnet-5-5', '--dataset', DATASET_PATH,
      '--cases', `${firstCase},${emptyCase}`, '--max-requests', '12', '--concurrency', '1', '--local-only',
    ])).toBe(0);
    const ready = JSON.parse(log.mock.calls[0]![0] as string);
    expect(ready).toMatchObject({
      mode: 'preflight', status: 'ready',
      plan: {
        blockers: [],
        settings: { maxProviderRequests: 12, requestBudget: 12, concurrency: 1, uploadLangSmith: false },
        profiles: [{
          profileId: 'anthropic:claude-sonnet-5-5', provider: 'anthropic',
          structuredOutputMethod: 'jsonSchema', missingEnv: null,
        }],
      },
    });
    expect(ready.plan.profiles).toHaveLength(1);
    expect(JSON.stringify(ready)).not.toContain('test-only-anthropic-secret');
    expect(fetch.mock.calls).toHaveLength(0);

    vi.stubEnv('ANTHROPIC_API_KEY', '  ');
    expect(await runEvalCli([
      '--preflight', '--single-profile', 'anthropic:claude-sonnet-5-5', '--dataset', DATASET_PATH,
    ])).toBe(2);
    const blocked = JSON.parse(log.mock.calls[1]![0] as string);
    expect(blocked).toMatchObject({
      mode: 'preflight', status: 'blocked',
      plan: {
        blockers: ['missing_provider_keys'],
        profiles: [{ profileId: 'anthropic:claude-sonnet-5-5', missingEnv: 'ANTHROPIC_API_KEY' }],
      },
    });
    expect(error.mock.calls).toHaveLength(0);
    expect(fetch.mock.calls).toHaveLength(0);
  });

  it('rejects invalid --single-profile inputs and keeps --profiles two-provider enforcement', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const fetch = vi.spyOn(globalThis, 'fetch');
    vi.stubEnv('ANTHROPIC_API_KEY', 'test-only-anthropic-secret');
    vi.stubEnv('OPENAI_API_KEY', 'test-only-openai-secret');
    const base = ['--preflight', '--dataset', DATASET_PATH];
    const invalidCliArgs: string[][] = [
      [...base, '--profiles', PROFILES.join(','), '--single-profile', 'anthropic:claude-sonnet-5-5'],
      [...base, '--single-profile', `${PROFILES[0]},${PROFILES[1]}`],
      [...base, '--single-profile', '   '],
      [...base, '--single-profile', 'anthropic:claude-3-5-sonnet'],
      [...base, '--profiles', PROFILES[0]!],
      [...base, '--profiles', 'anthropic:claude-sonnet-5-5,anthropic:claude-3-5-sonnet-20241022'],
    ];
    for (const args of invalidCliArgs) {
      expect(await runEvalCli(args), args.join(' ')).toBe(2);
    }
    expect(error.mock.calls).toHaveLength(invalidCliArgs.length);
    for (const call of error.mock.calls) {
      expect(JSON.parse(call[0] as string)).toMatchObject({ status: 'error' });
    }
    expect(log.mock.calls).toHaveLength(0);
    expect(fetch.mock.calls).toHaveLength(0);

    await expect(runEval({
      env: TEST_ENV, datasetPath: DATASET_PATH, profiles: [PROFILES[0]!], singleProfile: PROFILES[0]!,
    })).rejects.toThrow('Choose either');
    await expect(runEval({
      env: TEST_ENV, datasetPath: DATASET_PATH, singleProfile: `${PROFILES[0]},${PROFILES[1]}`,
    })).rejects.toThrow('one pinned');
    await expect(runEval({
      env: TEST_ENV, datasetPath: DATASET_PATH, singleProfile: '',
    })).rejects.toThrow('one pinned');
    await expect(runEval({
      env: TEST_ENV, datasetPath: DATASET_PATH, profiles: [PROFILES[0]!, 'anthropic:claude-3-5-sonnet-20241022'],
    })).rejects.toThrow('distinct');
    expect(fetch.mock.calls).toHaveLength(0);
  });
});

describe('live eval with offline provider doubles', () => {
  it('runs a live single-profile evaluation through mocked Anthropic HTTP with one provider key', async () => {
    const outputPath = join(await tempDir(), 'report.json');
    const requests: Array<{ origin: string; path: string; model: unknown; body: Record<string, unknown> }> = [];
    const raw = 'RAW RESPONSE MUST NOT LEAK';
    const fetch: typeof globalThis.fetch = async (input, init) => {
      expect(init?.redirect).toBe('error');
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      const request = new Request(input, init);
      const url = new URL(request.url);
      const body = await request.json() as Record<string, unknown>;
      requests.push({ origin: url.origin, path: url.pathname, model: body.model, body });
      return Response.json({
        id: 'msg_test', type: 'message', role: 'assistant', model: body.model,
        content: [{ type: 'text', text: '{"catalysts":[]}' }], stop_reason: 'end_turn',
        usage: { input_tokens: 25, output_tokens: 10 },
      });
    };
    const result = await runEval({
      live: true, singleProfile: 'anthropic:claude-sonnet-5-5', env: { ANTHROPIC_API_KEY: 'test-only-anthropic-secret' },
      datasetPath: DATASET_PATH, caseIds: [emptyCase], outputPath, concurrency: 1, fetch,
    });
    expect(result.mode).toBe('live');
    if (result.mode !== 'live') throw new Error('Expected live comparison');
    expect(result.status).toBe('completed');
    expect(result.profiles).toHaveLength(1);
    expect(result.profiles[0]).toMatchObject({
      aiProfile: 'anthropic:claude-sonnet-5-5',
      provider: 'anthropic',
      status: 'completed',
      counts: { pass: 1, model_failure: 0, execution_error: 0, skipped: 0 },
      providerRequests: 1,
      rates: { overallExactMatch: 1 },
      perCase: [{ caseId: emptyCase, status: 'pass', providerRequests: 1 }],
    });
    expect(result.plan.profiles.map(({ profileId }) => profileId)).toEqual(['anthropic:claude-sonnet-5-5']);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ origin: 'https://api.anthropic.com', path: '/v1/messages', model: 'claude-sonnet-5-5' });
    expect(requests[0]!.body).not.toHaveProperty('temperature');
    const written = await readFile(outputPath, 'utf8');
    expect(JSON.parse(written)).toEqual(result);
    for (const secret of ['test-only-anthropic-secret', raw]) {
      expect(written).not.toContain(secret);
      expect(JSON.stringify(result)).not.toContain(secret);
    }
  });

  it('uses the real adapters and production verifier, separating HTTP errors from model failures', async () => {
    const outputPath = join(await tempDir(), 'report.json');
    const dataset = await loadDataset();
    const firstCampaign = dataset.cases.find(({ caseId }) => caseId === firstCase)!.campaign.campaignKey;
    vi.stubEnv('LANGSMITH_TRACING', 'true');
    vi.stubEnv('LANGCHAIN_TRACING_V2', 'true');
    vi.stubEnv('LANGSMITH_API_KEY', TEST_ENV.LANGSMITH_API_KEY);
    const ambientFetch = vi.spyOn(globalThis, 'fetch');
    const requests: Array<{ provider: string; body: Record<string, unknown> }> = [];
    const raw = 'RAW RESPONSE MUST NOT LEAK';
    const fetch: typeof globalThis.fetch = async (input, init) => {
      expect(init?.redirect).toBe('error');
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      const request = new Request(input, init);
      const provider = new URL(request.url).hostname;
      const body = await request.json() as Record<string, unknown>;
      requests.push({ provider, body });
      if (provider === 'api.anthropic.com') {
        if (JSON.stringify(body).includes(firstCampaign)) {
          return Response.json({ type: 'error', error: { type: 'authentication_error', message: raw } }, { status: 401 });
        }
        return Response.json({
          id: 'msg_test', type: 'message', role: 'assistant', model: body.model,
          content: [{ type: 'text', text: '{"catalysts":[]}' }], stop_reason: 'end_turn',
          usage: { input_tokens: 25, output_tokens: 10 },
        });
      }
      expect(provider).toBe('api.openai.com');
      return Response.json({
        id: 'chatcmpl-test', object: 'chat.completion', created: 1, model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: null, refusal: raw }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 25, completion_tokens: 10, total_tokens: 35 },
      });
    };

    const uploadReport = vi.fn();
    const result = await runEval({
      live: true, env: TEST_ENV, datasetPath: DATASET_PATH, caseIds: [emptyCase, firstCase], outputPath, fetch, uploadReport,
    });
    expect(result.mode).toBe('live');
    if (result.mode !== 'live') throw new Error('Expected live comparison');
    expect(result.status).toBe('incomplete');
    expect(result.upload).toBe('disabled');
    expect(uploadReport).not.toHaveBeenCalled();
    expect(ambientFetch.mock.calls).toHaveLength(0);
    expect(process.env.LANGSMITH_TRACING).toBe('true');

    const written = await readFile(outputPath, 'utf8');
    expect(JSON.parse(written)).toEqual(result);
    for (const secret of [...Object.values(TEST_ENV).filter((v) => v !== '1'), raw]) expect(written).not.toContain(secret);
    expect(result.profiles[0]).toMatchObject({
      status: 'incomplete',
      counts: { pass: 1, model_failure: 0, execution_error: 1, skipped: 0 },
      rates: { overallExactMatch: 1 },
      perCase: [
        { caseId: firstCase, status: 'execution_error', error: 'provider_http', httpStatus: 401, providerRequests: 1 },
        { caseId: emptyCase, status: 'pass', providerRequests: 1 },
      ],
    });
    expect(result.profiles[0]!.perCase[0]).not.toHaveProperty('grade');
    expect(result.profiles[1]).toMatchObject({
      status: 'completed',
      counts: { model_failure: 2, execution_error: 0 },
      providerRequests: 4,
      rates: { overallExactMatch: 0 },
      perCase: [
        { caseId: firstCase, status: 'model_failure', attempt: 2, extractionStatus: 'withheld_extraction_failed' },
        { caseId: emptyCase, status: 'model_failure', attempt: 2, extractionStatus: 'withheld_extraction_failed' },
      ],
    });
    expect(requests.filter(({ provider }) => provider === 'api.anthropic.com').every(({ body }) => body.max_tokens === 4096)).toBe(true);
    expect(requests.filter(({ provider }) => provider === 'api.openai.com').every(({ body }) => body.max_completion_tokens === 4096)).toBe(true);
  });

  it('preserves both independently labeled cases when their campaign inputs are identical', async () => {
    const dataset = await loadDataset();
    const first = dataset.cases[0]!;
    dataset.cases = [first, { ...first, caseId: 'a-second-label' }];
    const dir = await tempDir();
    const path = join(dir, 'dataset.json');
    await writeFile(path, JSON.stringify(dataset));
    const model = vi.fn(alwaysEmpty);
    const result = await runEval({
      live: true, env: TEST_ENV, datasetPath: path, outputPath: join(dir, 'report.json'),
      concurrency: 1, modelInvokerFactory: () => model,
    });
    expect(model).toHaveBeenCalledTimes(4);
    expect(result).toMatchObject({ status: 'completed' });
    if (result.mode !== 'live') throw new Error('Expected live comparison');
    for (const profile of result.profiles) expect(profile.perCase.map(({ caseId }) => caseId)).toEqual([first.caseId, 'a-second-label']);
  });

  it('reports empty evidence as skipped and excludes it from the request plan and grades', async () => {
    const dataset = await loadDataset();
    const populated = dataset.cases[0]!;
    const noEvidence = structuredClone(populated);
    noEvidence.caseId = 'empty-evidence';
    noEvidence.expectedCatalysts = [];
    for (const filing of noEvidence.campaign.filings) {
      Object.assign(filing, { item4Text: '', item4Blocks: [], exhibits: [], exhibitBlocks: [] });
    }
    dataset.cases = [noEvidence, populated];
    const dir = await tempDir();
    const datasetPath = join(dir, 'dataset.json');
    await writeFile(datasetPath, JSON.stringify(dataset));
    const model = vi.fn(alwaysEmpty);
    const result = await runEval({
      live: true, env: TEST_ENV, datasetPath, outputPath: join(dir, 'report.json'), modelInvokerFactory: () => model,
    });
    expect(model).toHaveBeenCalledTimes(2);
    expect(result.plan.settings.maxProviderRequests).toBe(12);
    if (result.mode !== 'live') throw new Error('Expected live comparison');
    for (const profile of result.profiles) {
      expect(profile.counts).toMatchObject({ skipped: 1, model_failure: 1 });
      expect(profile.perCase[0]).toEqual({ caseId: noEvidence.caseId, status: 'skipped', reason: 'empty_scope', providerRequests: 0 });
    }
  });

  it('publishes only the sanitized comparison through the real LangSmith client when requested', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({}));
    const outputPath = join(await tempDir(), 'report.json');
    const result = await runEval({
      live: true, uploadLangSmith: true, env: TEST_ENV, caseIds: [emptyCase], datasetPath: DATASET_PATH,
      outputPath, modelInvokerFactory: () => async () => ({ parsedOutput: null, refusalReason: 'private-model-refusal' }),
    });
    expect(result).toMatchObject({ mode: 'live', upload: 'completed' });
    expect(fetch.mock.calls).toHaveLength(1);
    const [input, init] = fetch.mock.calls[0]!;
    expect(new URL(String(input)).pathname).toBe('/runs');
    expect(init).toMatchObject({ method: 'POST', redirect: 'error' });
    const body = await new Request(input, init).text();
    expect(JSON.parse(body)).toMatchObject({
      session_name: 'activist-radar-eval',
      outputs: { profiles: expect.arrayContaining([expect.objectContaining({ counts: { pass: 0, model_failure: 1, execution_error: 0, skipped: 0 } })]) },
    });
    for (const value of ['private-model-refusal', outputPath, DATASET_PATH, ...Object.values(TEST_ENV).filter((key) => key !== '1')]) {
      expect(body).not.toContain(value);
    }
  });

  it('attempts an explicitly requested upload once and keeps local grades on upload failure', async () => {
    const uploadReport = vi.fn(async () => { throw new Error('private upload error'); });
    const outputPath = join(await tempDir(), 'report.json');
    const result = await runEval({
      live: true, uploadLangSmith: true, env: TEST_ENV, caseIds: [emptyCase],
      datasetPath: DATASET_PATH, outputPath, modelInvokerFactory: () => alwaysEmpty, uploadReport,
    });
    expect(uploadReport).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ mode: 'live', status: 'completed', upload: 'failed' });
    expect(JSON.parse(await readFile(outputPath, 'utf8'))).toEqual(result);
    expect(JSON.stringify(result)).not.toContain('private upload error');
    expect(JSON.stringify(uploadReport.mock.calls)).not.toContain('Campaign metadata');
  });
});
