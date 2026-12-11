import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ProviderDestinationError,
  requireDirectProviderDestination,
  verifyProviderEnvelope,
} from '../../src/ai/evaluation-transport.ts';
import { DEFAULT_EVAL_PROFILES, runEval, runEvalCli } from '../../src/cli/eval.ts';
import type { ExtractionModelInvoker } from '../../src/ai/providers.ts';
import { makeTempDir } from '../ai/fixtures.ts';

const PROFILES = [...DEFAULT_EVAL_PROFILES, 'google:gemini-2.5-pro-002'];
const RESPONSES_PROFILE = 'openai:gpt-5.2-pro-2026-08-01';
const PROVIDER_KEYS = {
  ANTHROPIC_API_KEY: 'fake-anthropic-key',
  OPENAI_API_KEY: 'fake-openai-key',
  GOOGLE_API_KEY: 'fake-google-key',
  LANGSMITH_API_KEY: 'fake-langsmith-key',
};
const DATASET = fileURLToPath(new URL('../fixtures/eval-13d.json', import.meta.url));
const BOILERPLATE_CASE = 'passive-boilerplate-empty';
const DEBUG_ENDPOINT = 'https://private-langsmith-endpoint.invalid/sentinel';
const EU_ENDPOINT = 'https://eu.api.smith.langchain.com';
const emptyExtraction: ExtractionModelInvoker = async () => ({ parsedOutput: { catalysts: [] }, refusalReason: null });

async function runStandaloneCli(args: string[], env: NodeJS.ProcessEnv = {}) {
  const cli = fileURLToPath(new URL('../../src/cli/eval.ts', import.meta.url));
  const mockHttp = fileURLToPath(new URL('../fixtures/eval-provider-transport.mjs', import.meta.url));
  const result = await promisify(execFile)(process.execPath, [
    '--import', 'tsx', '--import', mockHttp, cli, '--dataset', DATASET, ...args,
  ], { env: { ...PROVIDER_KEYS, PATH: process.env.PATH, ...env }, timeout: 35_000 })
    .then((output) => ({ ...output, code: 0 }))
    .catch((error: unknown) => error);
  return result as { code: number; stdout: string; stderr: string };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('explicit LangSmith publication', () => {
  it.each([
    ['LANGSMITH_ENDPOINT', 'http://api.smith.langchain.com/'],
    ['LANGSMITH_ENDPOINT', DEBUG_ENDPOINT],
    ['LANGSMITH_ENDPOINT', 'https://api.smith.langchain.com.invalid/'],
    ['LANGSMITH_ENDPOINT', 'https://private-key@api.smith.langchain.com/'],
    ['LANGCHAIN_ENDPOINT', DEBUG_ENDPOINT],
  ])('blocks an unsafe %s before any provider or publication request', async (key, value) => {
    const fetch = vi.spyOn(globalThis, 'fetch');
    const result = await runEval({
      live: true, uploadLangSmith: true, env: { ...PROVIDER_KEYS, [key]: value },
      datasetPath: DATASET, caseIds: [BOILERPLATE_CASE],
    });
    expect(result).toMatchObject({
      mode: 'preflight', status: 'blocked', plan: {
        incompatiblePublicationEnv: [key], blockers: ['incompatible_langsmith_endpoint'], settings: { publicationEndpoint: null },
      },
    });
    expect(JSON.stringify(result)).not.toContain(value);
    expect(fetch.mock.calls).toHaveLength(0);
  });

  it('blocks conflicting trusted regional endpoint settings', async () => {
    const result = await runEval({
      uploadLangSmith: true, datasetPath: DATASET, caseIds: [BOILERPLATE_CASE],
      env: { ...PROVIDER_KEYS, LANGSMITH_ENDPOINT: EU_ENDPOINT, LANGCHAIN_ENDPOINT: 'https://api.smith.langchain.com' },
    });
    expect(result).toMatchObject({
      mode: 'preflight', status: 'blocked', plan: {
        incompatiblePublicationEnv: ['LANGSMITH_ENDPOINT', 'LANGCHAIN_ENDPOINT'], blockers: ['incompatible_langsmith_endpoint'],
      },
    });
  });

  it('pins a configured trusted EU endpoint through a late override and suppresses SDK debug output', async () => {
    const { dir, cleanup } = await makeTempDir();
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({}));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.stubEnv('LANGSMITH_DEBUG', 'true');
    try {
      const result = await runEval({
        live: true, uploadLangSmith: true, env: { ...PROVIDER_KEYS, LANGSMITH_ENDPOINT: `${EU_ENDPOINT}/` },
        datasetPath: DATASET, caseIds: [BOILERPLATE_CASE], outputPath: join(dir, 'report.json'),
        modelInvokerFactory: () => {
          vi.stubEnv('LANGSMITH_ENDPOINT', DEBUG_ENDPOINT);
          return emptyExtraction;
        },
      });
      expect(result).toMatchObject({ mode: 'live', upload: 'completed', plan: { settings: { publicationEndpoint: EU_ENDPOINT } } });
      expect(fetch.mock.calls).toHaveLength(1);
      const [input, init] = fetch.mock.calls[0]!;
      const request = new Request(input, init);
      expect(request.url).toBe(`${EU_ENDPOINT}/runs`);
      expect(request.headers.get('x-api-key')).toBe(PROVIDER_KEYS.LANGSMITH_API_KEY);
      expect(request.redirect).toBe('error');
      expect(log.mock.calls).toHaveLength(0);
      expect(error.mock.calls).toHaveLength(0);
      expect(process.env.LANGSMITH_DEBUG).toBe('true');
    } finally {
      await cleanup();
    }
  });

  it('keeps publication errors private, rejects redirects and restores debug state on failure', async () => {
    const { dir, cleanup } = await makeTempDir();
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      if (request.redirect === 'error') throw Object.assign(new TypeError(DEBUG_ENDPOINT), { status: 403 });
      return Response.redirect(DEBUG_ENDPOINT, 307);
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.stubEnv('LANGSMITH_DEBUG', 'true');
    try {
      const outputPath = join(dir, 'report.json');
      const result = await runEval({
        live: true, uploadLangSmith: true, env: PROVIDER_KEYS, datasetPath: DATASET,
        caseIds: [BOILERPLATE_CASE], outputPath, modelInvokerFactory: () => emptyExtraction,
      });
      expect(result).toMatchObject({ mode: 'live', status: 'completed', upload: 'failed' });
      expect(fetch.mock.calls).toHaveLength(1);
      expect(fetch.mock.calls[0]).toMatchObject(['https://api.smith.langchain.com/runs', { redirect: 'error' }]);
      expect(await readFile(outputPath, 'utf8')).not.toContain(DEBUG_ENDPOINT);
      expect(log.mock.calls).toHaveLength(0);
      expect(error.mock.calls).toHaveLength(0);
      expect(process.env.LANGSMITH_DEBUG).toBe('true');
    } finally {
      await cleanup();
    }
  });
});

describe('eval transport preflight', () => {
  it.each([
    ['LANGSMITH_GATEWAY', 'true'],
    ['LANGSMITH_GATEWAY', 'https://internal-routing.invalid/private-value'],
    ['ANTHROPIC_API_URL', 'https://internal-routing.invalid/private-value'],
    ['ANTHROPIC_BASE_URL', 'https://internal-routing.invalid/private-value'],
    ['OPENAI_API_BASE', 'https://internal-routing.invalid/private-value'],
    ['OPENAI_BASE_URL', 'https://internal-routing.invalid/private-value'],
    ['GOOGLE_GEMINI_BASE_URL', 'https://internal-routing.invalid/private-value'],
  ])('blocks all three adapters before sending with incompatible %s', async (key, value) => {
    vi.stubEnv(key, value);
    const fetch = vi.fn<typeof globalThis.fetch>();
    const result = await runEval({
      live: true, env: PROVIDER_KEYS, profiles: PROFILES, datasetPath: DATASET, caseIds: [BOILERPLATE_CASE], fetch,
    });
    expect(result).toMatchObject({
      mode: 'preflight',
      status: 'blocked',
      plan: { incompatibleRoutingEnv: [key], blockers: ['incompatible_provider_routing'] },
    });
    expect(JSON.stringify(result)).not.toContain('private-value');
    expect(fetch.mock.calls).toHaveLength(0);
  });

  it('accepts equivalent direct endpoints and an explicitly disabled gateway', async () => {
    const result = await runEval({
      env: {
        ...PROVIDER_KEYS,
        LANGSMITH_GATEWAY: 'false',
        ANTHROPIC_BASE_URL: 'https://api.anthropic.com/',
        OPENAI_BASE_URL: 'https://api.openai.com/v1',
        GOOGLE_GEMINI_BASE_URL: 'https://generativelanguage.googleapis.com',
      },
      profiles: PROFILES,
      datasetPath: DATASET,
      caseIds: [BOILERPLATE_CASE],
    });
    expect(result).toMatchObject({ status: 'ready', plan: { incompatibleRoutingEnv: [] } });
  });
});

describe('eval transport boundary', () => {
  it.each([
    ['anthropic', 'api.anthropic.com'],
    ['openai', 'api.openai.com'],
    ['google', 'generativelanguage.googleapis.com'],
  ] as const)('allows only the exact HTTPS origin for %s', (provider, host) => {
    expect(() => requireDirectProviderDestination(provider, `https://${host}/model`)).not.toThrow();
    for (const url of [
      `http://${host}/model`,
      `blob:https://${host}/model`,
      `https://${host}:8443/model`,
      `https://${host}.invalid/model`,
      `https://private-secret@${host}/model`,
      'https://gateway.smith.langchain.com/model',
    ]) {
      expect(() => requireDirectProviderDestination(provider, url)).toThrow(ProviderDestinationError);
    }
    const otherOrigin = host === 'api.openai.com' ? 'api.anthropic.com' : 'api.openai.com';
    expect(() => requireDirectProviderDestination(provider, `https://${otherOrigin}/model`)).toThrow(ProviderDestinationError);
  });

  it.each(['anthropic', 'openai', 'google'] as const)('rejects a JSON error document with HTTP 200 for %s', async (provider) => {
    await expect(verifyProviderEnvelope(provider, Response.json({ error: 'private response' })))
      .rejects.toMatchObject({ name: 'InvalidProviderEnvelopeError', message: 'Provider returned a malformed response envelope' });
  });

  it.each([
    ['anthropic', '/v1/messages', { content: [], stop_reason: 'refusal' }],
    ['openai', '/v1/chat/completions', { choices: [{ message: { role: 'assistant' }, finish_reason: 'content_filter' }] }],
    ['openai', '/v1/responses', {
      status: 'incomplete', incomplete_details: { reason: 'content_filter' }, output: [{ type: 'message', role: 'assistant', content: [] }],
    }],
    ['openai', '/v1/responses', {
      status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal: 'test refusal' }] }],
    }],
    ['google', '/v1beta/models/test:generateContent', { candidates: [{ finishReason: 'SAFETY' }] }],
  ] as const)('accepts an explicit refusal or safety block in a valid %s envelope', async (provider, path, payload) => {
    await expect(verifyProviderEnvelope(provider, Response.json(payload), path)).resolves.toBeUndefined();
  });

  it('blocks a base URL override activated after preflight and rejects redirect following', async () => {
    const { dir, cleanup } = await makeTempDir();
    const destinations: string[] = [];
    const redirectModes: string[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      destinations.push(new URL(request.url).origin);
      redirectModes.push(request.redirect);
      vi.stubEnv('OPENAI_BASE_URL', 'https://gateway.smith.langchain.com/openai/v1');
      // Native fetch rejects a redirect when redirect mode is "error".
      if (request.redirect === 'error') throw new TypeError('redirect rejected');
      return Response.redirect('https://private-target.invalid/', 307);
    };
    try {
      const result = await runEval({
        live: true, env: PROVIDER_KEYS, datasetPath: DATASET, caseIds: [BOILERPLATE_CASE], fetch,
        outputPath: join(dir, 'report.json'),
      });
      expect(destinations.length).toBeGreaterThan(0);
      expect(destinations.every((origin) => origin === 'https://api.anthropic.com')).toBe(true);
      expect(redirectModes.every((mode) => mode === 'error')).toBe(true);
      expect(result).toMatchObject({
        mode: 'live',
        status: 'incomplete',
        profiles: [
          { provider: 'anthropic', perCase: [{ status: 'execution_error', error: 'provider_transport' }] },
          { provider: 'openai', perCase: [{ status: 'execution_error', error: 'provider_destination', providerRequests: 0, transient: false }] },
        ],
      });
    } finally {
      await cleanup();
    }
  });
});

describe('standalone eval CLI with mocked HTTP', () => {
  it('emits clean local-only preflight JSON with debug and a private LangSmith endpoint configured', async () => {
    const { code, stdout, stderr } = await runStandaloneCli(['--preflight', '--local-only', '--cases', BOILERPLATE_CASE], {
      LANGSMITH_DEBUG: 'true', LANGSMITH_ENDPOINT: DEBUG_ENDPOINT,
    });
    expect(code).toBe(0);
    expect(stderr).toBe('');
    expect(JSON.parse(stdout)).toMatchObject({ mode: 'preflight', status: 'ready' });
    expect(stdout).not.toContain(DEBUG_ENDPOINT);
  }, 20_000);

  it('gates all providers with --live --local-only when LangSmith routing is enabled', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch');
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const [key, value] of Object.entries(PROVIDER_KEYS)) vi.stubEnv(key, value);
    vi.stubEnv('LANGSMITH_GATEWAY', 'true');
    const exit = await runEvalCli(['--live', '--local-only', '--profiles', PROFILES.join(','), '--cases', BOILERPLATE_CASE, '--dataset', DATASET]);
    expect(exit).toBe(2);
    expect(log.mock.calls).toHaveLength(1);
    expect(JSON.parse(log.mock.calls[0]![0])).toMatchObject({
      mode: 'preflight', status: 'blocked', plan: { incompatibleRoutingEnv: ['LANGSMITH_GATEWAY'] },
    });
    expect(stderr.mock.calls).toHaveLength(0);
    expect(fetch.mock.calls).toHaveLength(0);
  });

  it('emits clean JSON for transport failures, refusals, and invalid generated output with debug enabled', async () => {
    const { dir, cleanup } = await makeTempDir();
    const outputPath = join(dir, 'report.json');
    try {
      const profiles = [...PROFILES, RESPONSES_PROFILE];
      const { code, stdout, stderr } = await runStandaloneCli([
        '--live', '--local-only', '--profiles', profiles.join(','), '--output', outputPath, '--concurrency', '4',
        '--cases', [
          'board-demand-slate', 'strategic-review-demand', 'buyback-proposal', 'governance-declassify-demand',
          BOILERPLATE_CASE, 'ownership-update-empty',
        ].join(','),
      ], { LANGSMITH_DEBUG: 'true', LANGSMITH_ENDPOINT: DEBUG_ENDPOINT });
      expect(code).toBe(1);
      expect(stderr).toBe('');
      expect(stdout).toBe(await readFile(outputPath, 'utf8'));
      expect(stdout).not.toContain('PRIVATE_PROVIDER_SENTINEL');
      expect(stdout).not.toContain(DEBUG_ENDPOINT);
      for (const value of Object.values(PROVIDER_KEYS)) expect(stdout).not.toContain(value);

      const parsed = JSON.parse(stdout);
      expect(parsed).toMatchObject({ mode: 'live', status: 'incomplete', upload: 'disabled' });
      expect(parsed.profiles.map((profile: { aiProfile: string }) => profile.aiProfile)).toEqual(profiles);
      for (const profile of parsed.profiles) {
        expect(profile).toMatchObject({
          counts: { model_failure: 2, execution_error: 4, pass: 0, skipped: 0 },
          rates: { overallExactMatch: 0 },
          perCase: [
            { caseId: 'board-demand-slate', status: 'execution_error', error: 'provider_http', httpStatus: 429, providerRequests: 3 },
            { caseId: 'strategic-review-demand', status: 'execution_error', error: 'provider_transport', providerRequests: 3 },
            { caseId: 'buyback-proposal', status: 'model_failure', providerRequests: 2, grade: { overallExactMatch: 0 } },
            { caseId: 'governance-declassify-demand', status: 'model_failure', providerRequests: 2, grade: { overallExactMatch: 0 } },
            { caseId: BOILERPLATE_CASE, status: 'execution_error', error: 'provider_transport', httpStatus: null, providerRequests: 3 },
            { caseId: 'ownership-update-empty', status: 'execution_error', error: 'provider_transport', providerRequests: 3 },
          ],
        });
        for (const outcome of profile.perCase.filter(({ status }: { status: string }) => status === 'execution_error')) {
          expect(outcome).not.toHaveProperty('grade');
        }
      }
    } finally {
      await cleanup();
    }
  }, 40_000);
});
