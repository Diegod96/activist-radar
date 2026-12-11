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
import { makeTempDir } from '../ai/fixtures.ts';

const PROFILES = [...DEFAULT_EVAL_PROFILES, 'google:gemini-2.5-pro-002'];
const PROVIDER_KEYS = {
  ANTHROPIC_API_KEY: 'fake-anthropic-key',
  OPENAI_API_KEY: 'fake-openai-key',
  GOOGLE_API_KEY: 'fake-google-key',
  LANGSMITH_API_KEY: 'fake-langsmith-key',
};
const DATASET = fileURLToPath(new URL('../fixtures/eval-13d.json', import.meta.url));
const BOILERPLATE_CASE = 'passive-boilerplate-empty';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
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

  it('emits one JSON document and empty stderr for retries, malformed envelopes, and malformed generated content', async () => {
    const cli = fileURLToPath(new URL('../../src/cli/eval.ts', import.meta.url));
    const mockHttp = fileURLToPath(new URL('../fixtures/eval-provider-transport.mjs', import.meta.url));
    const { dir, cleanup } = await makeTempDir();
    const outputPath = join(dir, 'report.json');
    try {
      const result = await promisify(execFile)(process.execPath, [
        '--import', 'tsx', '--import', mockHttp, cli, '--live', '--local-only',
        '--profiles', PROFILES.join(','), '--dataset', DATASET, '--output', outputPath,
        '--cases', 'board-demand-slate,passive-boilerplate-empty,ownership-update-empty',
      ], {
        env: { ...PROVIDER_KEYS, PATH: process.env.PATH },
        timeout: 25_000,
      }).catch((error: unknown) => error);
      const { code, stdout, stderr } = result as { code: unknown; stdout: string; stderr: string };
      expect(code).toBe(1);
      expect(stderr).toBe('');
      expect(stdout).toBe(await readFile(outputPath, 'utf8'));
      expect(stdout).not.toContain('PRIVATE_PROVIDER_SENTINEL');
      for (const value of Object.values(PROVIDER_KEYS)) expect(stdout).not.toContain(value);

      const parsed = JSON.parse(stdout);
      expect(parsed).toMatchObject({ mode: 'live', status: 'incomplete', upload: 'disabled' });
      expect(parsed.profiles.map((profile: { provider: string }) => profile.provider)).toEqual(['anthropic', 'openai', 'google']);
      for (const profile of parsed.profiles) {
        expect(profile).toMatchObject({
          counts: { model_failure: 1, execution_error: 2, pass: 0, skipped: 0 },
          rates: { overallExactMatch: 0 },
          perCase: [
            { caseId: 'board-demand-slate', status: 'execution_error', error: 'provider_http', httpStatus: 429, providerRequests: 3 },
            { caseId: BOILERPLATE_CASE, status: 'execution_error', error: 'provider_transport', httpStatus: null, providerRequests: 3 },
            { caseId: 'ownership-update-empty', status: 'model_failure', providerRequests: 2, grade: { overallExactMatch: 0 } },
          ],
        });
        expect(profile.perCase[0]).not.toHaveProperty('grade');
        expect(profile.perCase[1]).not.toHaveProperty('grade');
      }
    } finally {
      await cleanup();
    }
  }, 30_000);
});
