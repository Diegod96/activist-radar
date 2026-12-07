import { readFile, writeFile } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MemorySaver } from '@langchain/langgraph';
import { parsePinnedAiProfile } from '../../src/ai/config.ts';
import { CorruptCacheError, extractionSidecarPath, readExtractionSidecar } from '../../src/ai/cache.ts';
import {
  EXTRACTION_GRAPH_NODES,
  type CreateExtractionGraphOptions,
  runCampaignExtraction,
} from '../../src/ai/graph.ts';
import type { ExtractionModelInvoker, ModelExtractionResult } from '../../src/ai/providers.ts';
import { MAX_EXTRACTION_PROMPT_CHARS } from '../../src/shared/ai-profile.ts';
import {
  HALLUCINATED_OUTPUT,
  P0,
  P1,
  VALID_OUTPUT,
  campaignInput,
  makeTempDir,
  sidecarFiles,
} from './fixtures.ts';

const profile = parsePinnedAiProfile('anthropic:claude-sonnet-5-5-20260929');

interface ScriptedInvoker {
  invoker: ExtractionModelInvoker;
  calls: Array<{ system: string; user: string }>;
}

/** Returns each scripted response in turn (the last one repeats); functions may throw. */
function scripted(...responses: Array<ModelExtractionResult | (() => ModelExtractionResult)>): ScriptedInvoker {
  const calls: ScriptedInvoker['calls'] = [];
  const invoker: ExtractionModelInvoker = async ({ system, user }) => {
    calls.push({ system, user });
    const next = responses[Math.min(calls.length - 1, responses.length - 1)]!;
    return typeof next === 'function' ? next() : next;
  };
  return { invoker, calls };
}

const ok = (parsedOutput: unknown): ModelExtractionResult => ({ parsedOutput, refusalReason: null });

let cacheDir: string;
let cleanup: () => Promise<void>;

beforeEach(async () => {
  ({ dir: cacheDir, cleanup } = await makeTempDir());
});
afterEach(async () => {
  await cleanup();
});

function run(invoker: ExtractionModelInvoker, extra: Partial<CreateExtractionGraphOptions> = {}, input = campaignInput()) {
  return runCampaignExtraction(input, {
    profile,
    cacheDir,
    modelInvoker: invoker,
    checkpointer: new MemorySaver(),
    retryInitialIntervalMs: 1,
    retryJitter: false,
    now: () => new Date('2026-12-06T00:00:00.000Z'),
    ...extra,
  });
}

describe('extraction graph', () => {
  it('declares exactly the seven plan nodes', () => {
    expect(EXTRACTION_GRAPH_NODES).toEqual([
      'prepare_scope_and_cache_key',
      'lookup_sidecar_cache',
      'extract_catalysts_llm',
      'verify_extraction',
      'write_sidecar_cache',
      'mark_withheld_content',
      'mark_withheld_oversize',
    ]);
  });

  it('withholds after 2 invalid attempts, serves the withheld sidecar with 0 calls, and retries it on request', async () => {
    const bad = scripted(ok(HALLUCINATED_OUTPUT));
    const first = await run(bad.invoker);
    expect(bad.calls).toHaveLength(2);
    expect(first.outcomeStatus).toBe('withheld_extraction_failed');
    expect(first.attempt).toBe(2);
    const sidecar = await readExtractionSidecar(cacheDir, first.cacheKey);
    expect(sidecar).toMatchObject({ status: 'withheld_extraction_failed', catalysts: [], attemptCount: 2 });
    expect(sidecar!.verifierErrors.join()).toContain('is not one of the allowed paragraph IDs');
    // The retry prompt carried the targeted correction block.
    expect(bad.calls[1]!.user).toContain('failed deterministic verification');

    const second = scripted(ok(VALID_OUTPUT));
    const cached = await run(second.invoker);
    expect(second.calls).toHaveLength(0);
    expect(cached).toMatchObject({ outcomeStatus: 'withheld_extraction_failed', fromCache: true });

    const third = scripted(ok(VALID_OUTPUT));
    const retried = await run(third.invoker, { retryWithheld: true });
    expect(third.calls).toHaveLength(1);
    expect(retried).toMatchObject({ outcomeStatus: 'citations_valid', fromCache: false, attempt: 1, verifierErrors: [] });
    expect(third.calls[0]!.user).not.toContain('failed deterministic verification');
    expect(await readExtractionSidecar(cacheDir, retried.cacheKey)).toMatchObject({
      status: 'citations_valid',
      catalysts: VALID_OUTPUT.catalysts,
      attemptCount: 1,
    });
  });

  it('accepts a valid empty result in exactly 1 invocation', async () => {
    const empty = scripted(ok({ catalysts: [] }));
    const result = await run(empty.invoker);
    expect(empty.calls).toHaveLength(1);
    expect(result.outcomeStatus).toBe('citations_valid');
    expect(await readExtractionSidecar(cacheDir, result.cacheKey)).toMatchObject({ status: 'citations_valid', catalysts: [] });
  });

  it('never treats a refusal as a valid empty result', async () => {
    const refusal = scripted({ parsedOutput: { catalysts: [] }, refusalReason: 'stop_reason=refusal' });
    const result = await run(refusal.invoker);
    expect(refusal.calls).toHaveLength(2);
    expect(result.outcomeStatus).toBe('withheld_extraction_failed');
    const sidecar = await readExtractionSidecar(cacheDir, result.cacheKey);
    expect(sidecar).toMatchObject({ status: 'withheld_extraction_failed', refusalReason: 'stop_reason=refusal', catalysts: [] });
  });

  it('never treats a missing tool call as a valid empty result', async () => {
    const missing = scripted({ parsedOutput: null, refusalReason: null });
    const result = await run(missing.invoker);
    expect(missing.calls).toHaveLength(2);
    expect(result.outcomeStatus).toBe('withheld_extraction_failed');
    expect(result.verifierErrors).toEqual(['Missing structured tool call / parsed output']);
  });

  it('overwrites verifierErrors (not appends) when the targeted retry succeeds', async () => {
    const fixed = scripted(ok(HALLUCINATED_OUTPUT), ok(VALID_OUTPUT));
    const result = await run(fixed.invoker);
    expect(fixed.calls).toHaveLength(2);
    expect(result).toMatchObject({ outcomeStatus: 'citations_valid', attempt: 2, verifierErrors: [] });
    expect(fixed.calls[1]!.user).toContain(`${P0.slice(0, -1)}99`);
    expect(await readExtractionSidecar(cacheDir, result.cacheKey)).toMatchObject({ attemptCount: 2, verifierErrors: [] });
  });

  it('serves a valid cache hit with 0 invocations after re-verifying it', async () => {
    const first = await run(scripted(ok(VALID_OUTPUT)).invoker);
    const again = scripted(ok({ catalysts: [] }));
    const result = await run(again.invoker);
    expect(again.calls).toHaveLength(0);
    expect(result).toMatchObject({ outcomeStatus: 'citations_valid', fromCache: true, cacheKey: first.cacheKey });
    expect(result.parsedOutput).toEqual(VALID_OUTPUT);
  });

  it('throws CorruptCacheError on malformed sidecar JSON', async () => {
    const first = await run(scripted(ok(VALID_OUTPUT)).invoker);
    await writeFile(extractionSidecarPath(cacheDir, first.cacheKey), '{"status": "citations_valid", ', 'utf8');
    const again = scripted(ok(VALID_OUTPUT));
    await expect(run(again.invoker)).rejects.toBeInstanceOf(CorruptCacheError);
    expect(again.calls).toHaveLength(0);
  });

  it('throws CorruptCacheError when a cached citations_valid sidecar cites an out-of-scope paragraph', async () => {
    const first = await run(scripted(ok(VALID_OUTPUT)).invoker);
    const path = extractionSidecarPath(cacheDir, first.cacheKey);
    const tampered = JSON.parse(await readFile(path, 'utf8'));
    tampered.catalysts[0].paragraphIds = [`${P1.slice(0, -1)}42`];
    await writeFile(path, JSON.stringify(tampered), 'utf8');
    const again = scripted(ok(VALID_OUTPUT));
    const error = await run(again.invoker).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CorruptCacheError);
    expect((error as CorruptCacheError).message).toContain('fails verification');
    expect(again.calls).toHaveLength(0);
  });

  it('retries persistent HTTP 429 exactly 3 times, throws, and writes no sidecar', async () => {
    const rateLimited = scripted(() => {
      throw Object.assign(new Error('rate limited'), { status: 429 });
    });
    await expect(run(rateLimited.invoker)).rejects.toThrow('rate limited');
    expect(rateLimited.calls).toHaveLength(3);
    expect(await sidecarFiles(cacheDir)).toEqual([]);
  });

  it('does not retry a permanent 400 error', async () => {
    const badRequest = scripted(() => {
      throw Object.assign(new Error('bad request'), { status: 400 });
    });
    await expect(run(badRequest.invoker)).rejects.toThrow('bad request');
    expect(badRequest.calls).toHaveLength(1);
    expect(await sidecarFiles(cacheDir)).toEqual([]);
  });

  it('skips an empty scope with 0 invocations and no sidecar', async () => {
    const never = scripted(ok(VALID_OUTPUT));
    const result = await run(never.invoker, {}, campaignInput([]));
    expect(result.outcomeStatus).toBe('skipped_empty_scope');
    expect(never.calls).toHaveLength(0);
    expect(await sidecarFiles(cacheDir)).toEqual([]);
  });

  it('withholds a prompt over the character limit with 0 invocations and preserves existing sidecar bytes on re-run', async () => {
    const huge = `The Reporting Persons intend to seek board seats. ${'x'.repeat(MAX_EXTRACTION_PROMPT_CHARS)}`;
    const never = scripted(ok(VALID_OUTPUT));
    const input = campaignInput([huge]);
    const first = await run(never.invoker, { now: () => new Date('2026-12-06T12:00:00.000Z') }, input);
    expect(first.outcomeStatus).toBe('withheld_input_too_large');
    expect(first.fromCache).toBe(false);
    expect(first.promptChars).toBeGreaterThan(MAX_EXTRACTION_PROMPT_CHARS);
    expect(never.calls).toHaveLength(0);
    const path = extractionSidecarPath(cacheDir, first.cacheKey);
    const bytesBefore = await readFile(path, 'utf8');
    expect(await readExtractionSidecar(cacheDir, first.cacheKey)).toMatchObject({
      status: 'withheld_input_too_large',
      attemptCount: 0,
      catalysts: [],
      extractedAt: '2026-12-06T12:00:00.000Z',
    });

    // Re-running must reuse the existing sidecar untouched so manifest replay digests never drift.
    const second = await run(never.invoker, { now: () => new Date('2026-12-07T12:00:00.000Z') }, input);
    expect(second.outcomeStatus).toBe('withheld_input_too_large');
    expect(second.fromCache).toBe(true);
    expect(never.calls).toHaveLength(0);
    expect(await readFile(path, 'utf8')).toBe(bytesBefore);

    // Corrupted oversize sidecar throws CorruptCacheError.
    await writeFile(path, '{corrupt', 'utf8');
    await expect(run(never.invoker, {}, input)).rejects.toBeInstanceOf(CorruptCacheError);
  });

  it('keys the cache on the pinned profile', async () => {
    const a = await run(scripted(ok(VALID_OUTPUT)).invoker);
    const other = scripted(ok(VALID_OUTPUT));
    const b = await run(other.invoker, { profile: parsePinnedAiProfile('openai:gpt-5.2-2026-08-01') });
    expect(b.cacheKey).not.toBe(a.cacheKey);
    expect(other.calls).toHaveLength(1);
    expect(await sidecarFiles(cacheDir)).toHaveLength(2);
  });
});
