import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { CorruptCacheError, extractionSidecarPath, readExtractionSidecar, reconstructCampaignForExtraction } from '../../src/ai/cache.ts';
import { InvalidAiProfileError, parsePinnedAiProfile } from '../../src/shared/ai-profile.ts';
import type { ExtractionModelInvoker } from '../../src/ai/providers.ts';
import { buildExtractionMessages, estimatePromptInputTokens } from '../../src/ai/schemas.ts';
import { extractCampaigns, loadRawCampaignInputs } from '../../src/cli/extract.ts';
import { reconstructCampaignAndCacheKey, type ReconstructCampaignInput } from '../../src/ingest/13d/state-machine.ts';
import { campaignInput, HALLUCINATED_OUTPUT, makeTempDir } from '../ai/fixtures.ts';

const PROFILE = 'anthropic:claude-sonnet-5-5-20260929';
const PHASE1_FIXTURE = new URL('../fixtures/phase1-campaigns.json', import.meta.url);

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function tempDataDir(): Promise<string> {
  const { dir, cleanup } = await makeTempDir('activist-extract-');
  cleanups.push(cleanup);
  return dir;
}

async function writeBundle(dataDir: string, relPath: string, campaigns: unknown): Promise<void> {
  const path = join(dataDir, 'raw', ...relPath.split('/'));
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, JSON.stringify(campaigns), 'utf8');
}

/** A distinct one-filing campaign; `item4Blocks` controls the prompt size. */
function syntheticCampaign(i: number, item4Blocks?: string[]): ReconstructCampaignInput {
  const base = campaignInput(
    item4Blocks ?? [`The Reporting Persons intend to propose a review of strategic alternatives for issuer number ${i}.`],
  );
  const accession = `00000000${String(i).padStart(2, '0')}-25-0000${String(i).padStart(2, '0')}`;
  return {
    ...base,
    campaignKey: `0009${String(i).padStart(6, '0')}:group-${i}`,
    issuerCik: `0009${String(i).padStart(6, '0')}`,
    leadReportingGroupKey: `group-${i}`,
    filings: base.filings.map((f) => ({ ...f, accession })),
  };
}

const ALLOWED_ID_LINE = /^\[([^\]]+)\] /gm;

/** Cites the first allowed paragraph listed in the prompt. */
const citeFirst: ExtractionModelInvoker = async ({ user }) => {
  const [first] = [...user.matchAll(ALLOWED_ID_LINE)].map((m) => m[1]!);
  return {
    parsedOutput: {
      catalysts: [{ catalystType: 'other_stated_plan', actionStance: 'proposing', summary: 'Stated plan.', paragraphIds: [first] }],
    },
    refusalReason: null,
  };
};

function countingInvoker(delayMs = 0, inner: ExtractionModelInvoker = citeFirst) {
  const stats = { calls: 0, inFlight: 0, peak: 0 };
  const invoker: ExtractionModelInvoker = async (args) => {
    stats.calls += 1;
    stats.inFlight += 1;
    stats.peak = Math.max(stats.peak, stats.inFlight);
    try {
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      return await inner(args);
    } finally {
      stats.inFlight -= 1;
    }
  };
  return { invoker, stats };
}

function estimateFor(input: ReconstructCampaignInput): number {
  const { detail } = reconstructCampaignForExtraction(input, parsePinnedAiProfile(PROFILE));
  return estimatePromptInputTokens(buildExtractionMessages(detail, []).promptChars);
}

describe('loadRawCampaignInputs', () => {
  it('unions raw/13d/*.json and raw/campaigns-13d*.json by campaignKey and accession', async () => {
    const dataDir = await tempDataDir();
    const fixture = JSON.parse(await readFile(PHASE1_FIXTURE, 'utf8')) as ReconstructCampaignInput[];
    const [first] = fixture;
    await writeBundle(dataDir, '13d/run-a.json', [{ ...first!, filings: first!.filings.slice(0, 1) }]);
    await writeBundle(dataDir, 'campaigns-13d-run-b.json', fixture);
    await writeBundle(dataDir, 'overview-items.json', []); // not a campaign bundle

    const loaded = await loadRawCampaignInputs(dataDir);
    expect(loaded.map((c) => c.campaignKey)).toEqual(fixture.map((c) => c.campaignKey).sort());
    const merged = loaded.find((c) => c.campaignKey === first!.campaignKey)!;
    expect(merged.filings.map((f) => f.accession).sort()).toEqual(first!.filings.map((f) => f.accession).sort());
  });
});

describe('extractCampaigns (pnpm extract)', () => {
  it('extracts the Phase 1 fixture into cache/extractions without touching releases/', async () => {
    const dataDir = await tempDataDir();
    const fixture = JSON.parse(await readFile(PHASE1_FIXTURE, 'utf8')) as ReconstructCampaignInput[];
    await writeBundle(dataDir, 'campaigns-13d-phase1.json', fixture);
    const { invoker, stats } = countingInvoker();

    const summary = await extractCampaigns({ dataDir, aiProfile: PROFILE, modelInvoker: invoker, env: {} });

    expect(summary.campaignCount).toBe(fixture.length);
    expect(summary.erroredCampaigns).toEqual([]);
    expect(summary.stoppedReason).toBeNull();
    const cacheDir = join(dataDir, 'cache', 'extractions');
    expect(summary.cacheDir).toBe(cacheDir);
    const extracted = summary.results.filter((r) => r.plan === 'llm');
    expect(extracted.length).toBeGreaterThan(0);
    expect(stats.calls).toBe(extracted.length);
    for (const result of extracted) {
      expect(result.outcomeStatus).toBe('citations_valid');
      const sidecar = await readExtractionSidecar(cacheDir, result.cacheKey);
      expect(sidecar?.status).toBe('citations_valid');
      expect(sidecar?.aiProfile).toBe(PROFILE);
      // pnpm build derives the same content-addressed key, so it will join this sidecar.
      const input = fixture.find((c) => c.campaignKey === result.campaignKey)!;
      expect(reconstructCampaignAndCacheKey(input, PROFILE).extractionCacheKey).toBe(result.cacheKey);
    }
    expect(existsSync(join(dataDir, 'releases'))).toBe(false);
    expect((await readdir(dataDir)).sort()).toEqual(['cache', 'raw']);
  });

  it('bounds in-flight LLM invocations to --concurrency via p-limit', async () => {
    const dataDir = await tempDataDir();
    await writeBundle(dataDir, '13d/six.json', [1, 2, 3, 4, 5, 6].map((i) => syntheticCampaign(i)));
    const { invoker, stats } = countingInvoker(25);

    const summary = await extractCampaigns({ dataDir, aiProfile: PROFILE, concurrency: 2, modelInvoker: invoker, env: {} });

    expect(stats.calls).toBe(6);
    expect(stats.peak).toBeLessThanOrEqual(2);
    expect(stats.peak).toBe(2);
    expect(summary.statusCounts.citations_valid).toBe(6);
  });

  it('reserves --max-input-tokens before acquiring a concurrency slot', async () => {
    const dataDir = await tempDataDir();
    const campaigns = [1, 2, 3, 4].map((i) => syntheticCampaign(i));
    const estimates = campaigns.map(estimateFor);
    // Each campaign estimates ~300 tokens: two fit under 650, a third would not.
    for (const estimate of estimates) {
      expect(estimate).toBeGreaterThan(650 / 3);
      expect(estimate * 2).toBeLessThanOrEqual(650);
    }
    await writeBundle(dataDir, '13d/four.json', campaigns);
    const { invoker, stats } = countingInvoker(25);

    const summary = await extractCampaigns({
      dataDir,
      aiProfile: PROFILE,
      concurrency: 4,
      maxInputTokens: 650,
      modelInvoker: invoker,
      env: {},
    });

    expect(stats.calls).toBe(2);
    expect(summary.dispatchedLlmCampaigns).toBe(2);
    expect(summary.reservedInputTokens).toBeLessThanOrEqual(650);
    expect(summary.reservedInputTokens).toBe(estimates[0]! + estimates[1]!);
    expect(summary.budgetSkippedTokens).toHaveLength(2);
    expect(summary.budgetSkippedCampaigns).toEqual([]);
    expect(summary.stoppedReason).toBe('max_input_tokens');
    expect(summary.results.filter((r) => r.plan === 'budget_skipped_tokens')).toHaveLength(2);
    expect(await readdir(join(dataDir, 'cache', 'extractions'))).toHaveLength(2);
  });

  it('caps LLM campaigns at --max-campaigns', async () => {
    const dataDir = await tempDataDir();
    await writeBundle(dataDir, '13d/five.json', [1, 2, 3, 4, 5].map((i) => syntheticCampaign(i)));
    const { invoker, stats } = countingInvoker(10);

    const summary = await extractCampaigns({
      dataDir,
      aiProfile: PROFILE,
      concurrency: 5,
      maxCampaigns: 2,
      modelInvoker: invoker,
      env: {},
    });

    expect(stats.calls).toBe(2);
    expect(summary.dispatchedLlmCampaigns).toBe(2);
    expect(summary.budgetSkippedCampaigns).toHaveLength(3);
    expect(summary.stoppedReason).toBe('max_campaigns');
  });

  it('spends no budget on cache hits, withheld sidecars, oversize prompts or empty scopes; --retry-withheld retries', async () => {
    const dataDir = await tempDataDir();
    const valid = syntheticCampaign(1);
    const flaky = syntheticCampaign(2);
    const oversize = syntheticCampaign(3, ['x'.repeat(125_000)]);
    const empty = { ...syntheticCampaign(4), filings: syntheticCampaign(4).filings.map((f) => ({ ...f, item4Text: '', item4Blocks: [] })) };
    await writeBundle(dataDir, '13d/mixed.json', [valid, flaky, oversize, empty]);

    // Run 1: the flaky campaign hallucinates twice and is withheld.
    const first = countingInvoker(0, async (args) =>
      args.user.includes(flaky.campaignKey) ? { parsedOutput: HALLUCINATED_OUTPUT, refusalReason: null } : citeFirst(args),
    );
    const run1 = await extractCampaigns({ dataDir, aiProfile: PROFILE, modelInvoker: first.invoker, env: {} });
    const byKey1 = new Map(run1.results.map((r) => [r.campaignKey, r]));
    expect(byKey1.get(valid.campaignKey)?.outcomeStatus).toBe('citations_valid');
    expect(byKey1.get(flaky.campaignKey)?.outcomeStatus).toBe('withheld_extraction_failed');
    expect(byKey1.get(oversize.campaignKey)).toMatchObject({ plan: 'withheld_input_too_large', reservedInputTokens: 0 });
    expect(byKey1.get(oversize.campaignKey)?.outcomeStatus).toBe('withheld_input_too_large');
    expect(byKey1.get(empty.campaignKey)).toMatchObject({ plan: 'skipped_empty_scope', outcomeStatus: 'skipped_empty_scope' });
    expect(first.stats.calls).toBe(3); // valid ×1 + flaky ×2 (targeted retry)
    expect(run1.dispatchedLlmCampaigns).toBe(2);

    // Run 2: zero budgets, yet every campaign resolves from disk with zero LLM calls.
    const never = countingInvoker(0, async () => {
      throw new Error('model must not be called');
    });
    const run2 = await extractCampaigns({
      dataDir,
      aiProfile: PROFILE,
      maxCampaigns: 0,
      maxInputTokens: 0,
      modelInvoker: never.invoker,
      env: {},
    });
    expect(never.stats.calls).toBe(0);
    expect(run2.erroredCampaigns).toEqual([]);
    expect(run2.dispatchedLlmCampaigns).toBe(0);
    expect(run2.reservedInputTokens).toBe(0);
    expect(run2.budgetSkippedCampaigns).toEqual([]);
    expect(run2.budgetSkippedTokens).toEqual([]);
    expect(run2.stoppedReason).toBeNull();
    const byKey2 = new Map(run2.results.map((r) => [r.campaignKey, r]));
    expect(byKey2.get(valid.campaignKey)).toMatchObject({ plan: 'cached_valid', fromCache: true, outcomeStatus: 'citations_valid' });
    expect(byKey2.get(flaky.campaignKey)).toMatchObject({ plan: 'cached_withheld', outcomeStatus: 'withheld_extraction_failed' });
    expect(byKey2.get(oversize.campaignKey)?.outcomeStatus).toBe('withheld_input_too_large');

    // Run 3: --retry-withheld re-extracts only the withheld campaign.
    const retry = countingInvoker();
    const run3 = await extractCampaigns({
      dataDir,
      aiProfile: PROFILE,
      retryWithheld: true,
      maxCampaigns: 1,
      modelInvoker: retry.invoker,
      env: {},
    });
    expect(retry.stats.calls).toBe(1);
    expect(run3.dispatchedLlmCampaigns).toBe(1);
    const byKey3 = new Map(run3.results.map((r) => [r.campaignKey, r]));
    expect(byKey3.get(flaky.campaignKey)).toMatchObject({ plan: 'llm', outcomeStatus: 'citations_valid' });
    expect(byKey3.get(valid.campaignKey)?.plan).toBe('cached_valid');
  });

  it('rethrows CorruptCacheError for a corrupt sidecar and fails fast on an unpinned profile', async () => {
    const dataDir = await tempDataDir();
    const campaign = syntheticCampaign(1);
    await writeBundle(dataDir, '13d/one.json', [campaign]);
    const { extractionCacheKey } = reconstructCampaignForExtraction(campaign, parsePinnedAiProfile(PROFILE));
    const cacheDir = join(dataDir, 'cache', 'extractions');
    await mkdir(cacheDir, { recursive: true });
    await writeFile(extractionSidecarPath(cacheDir, extractionCacheKey), '{not json', 'utf8');
    const { invoker, stats } = countingInvoker();

    await expect(extractCampaigns({ dataDir, aiProfile: PROFILE, modelInvoker: invoker, env: {} })).rejects.toBeInstanceOf(
      CorruptCacheError,
    );
    expect(stats.calls).toBe(0);
    await expect(
      extractCampaigns({ dataDir, aiProfile: 'anthropic:claude-sonnet-latest', modelInvoker: invoker, env: {} }),
    ).rejects.toBeInstanceOf(InvalidAiProfileError);
  });

  describe('when planning a later campaign fails with one running and one queued', () => {
    async function planningFailure() {
      const dataDir = await tempDataDir();
      const campaigns = [1, 2, 3].map((i) => syntheticCampaign(i));
      await writeBundle(dataDir, '13d/three.json', campaigns);
      const cacheDir = join(dataDir, 'cache', 'extractions');
      const [running, queued, corrupt] = campaigns.map((campaign) =>
        extractionSidecarPath(cacheDir, reconstructCampaignForExtraction(campaign, parsePinnedAiProfile(PROFILE)).extractionCacheKey),
      );
      await mkdir(cacheDir, { recursive: true });
      await writeFile(corrupt!, '{not json', 'utf8');
      return { dataDir, running: running!, queued: queued! };
    }

    it('rejects after the running campaign settles and never starts the queued one', async () => {
      const { dataDir, running, queued } = await planningFailure();
      const { invoker, stats } = countingInvoker(500);

      await expect(
        extractCampaigns({ dataDir, aiProfile: PROFILE, concurrency: 1, modelInvoker: invoker, env: {} }),
      ).rejects.toBeInstanceOf(CorruptCacheError);

      expect(stats).toEqual({ calls: 1, inFlight: 0, peak: 1 });
      expect(existsSync(running)).toBe(true);
      expect(existsSync(queued)).toBe(false);
    });

    it('prints the planning error and exits 1 from the real CLI', async () => {
      const { dataDir, running, queued } = await planningFailure();
      // Offline preload: every provider request waits, then gets an empty but valid extraction.
      const fakeFetch = `globalThis.fetch = async () => {
        await new Promise((resolve) => setTimeout(resolve, 500));
        return Response.json({
          id: 'msg_test', type: 'message', role: 'assistant', model: 'fake', stop_reason: 'end_turn',
          content: [{ type: 'text', text: '{"catalysts":[]}' }], usage: { input_tokens: 1, output_tokens: 1 },
        });
      };`;
      const failure = await promisify(execFile)(
        process.execPath,
        [
          '--import', 'tsx', '--import', `data:text/javascript,${encodeURIComponent(fakeFetch)}`,
          fileURLToPath(new URL('../../src/cli/extract.ts', import.meta.url)),
          '--data-dir', dataDir, '--ai-profile', PROFILE, '--concurrency', '1',
        ],
        { env: { PATH: process.env.PATH, ANTHROPIC_API_KEY: 'fake-key' }, timeout: 25_000 },
      ).catch((error: unknown) => error);

      expect(failure).toMatchObject({ code: 1, stdout: '', stderr: expect.stringContaining('[extract] failed: ') });
      expect(failure).toMatchObject({ stderr: expect.stringContaining('invalid JSON') });
      expect(existsSync(running)).toBe(true);
      expect(existsSync(queued)).toBe(false);
    });
  });

  it('keeps LangSmith tracing disabled unless ACTIVIST_ENABLE_LANGSMITH=1', async () => {
    const dataDir = await tempDataDir();
    const env: NodeJS.ProcessEnv = { LANGSMITH_TRACING: 'true', LANGCHAIN_TRACING_V2: 'true' };
    await extractCampaigns({ dataDir, aiProfile: PROFILE, modelInvoker: citeFirst, env });
    expect(env.LANGSMITH_TRACING).toBe('false');
    expect(env.LANGCHAIN_TRACING_V2).toBe('false');

    const enabled: NodeJS.ProcessEnv = { ACTIVIST_ENABLE_LANGSMITH: '1', LANGSMITH_TRACING: 'true', LANGCHAIN_TRACING_V2: 'true' };
    await extractCampaigns({ dataDir, aiProfile: PROFILE, modelInvoker: citeFirst, env: enabled });
    expect(enabled.LANGSMITH_TRACING).toBe('true');
    expect(enabled.LANGCHAIN_TRACING_V2).toBe('true');
  });
});
