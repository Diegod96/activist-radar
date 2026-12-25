import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  DEFAULT_AI_PROFILE,
  PROVIDER_API_KEY_ENV,
  cacheKeyOptionsForProfile,
  parsePinnedAiProfile,
  resolveAiProfileConfig,
  resolveProviderApiKey,
} from '../../src/ai/config.ts';
import {
  Thesis13DWireSchema,
  buildExtractionMessages,
  estimatePromptInputTokens,
  verifyThesisExtraction,
} from '../../src/ai/schemas.ts';
import { isTransientHttpError } from '../../src/ai/providers.ts';
import { CorruptCacheError } from '../../src/ai/cache.ts';
import { InvalidAiProfileError } from '../../src/shared/ai-profile.ts';
import { Thesis13DStrictSchema } from '../../src/shared/contracts.ts';
import { reconstructCampaign } from '../../src/ingest/13d/state-machine.ts';
import { P0, P1, P2, VALID_OUTPUT, campaignInput } from './fixtures.ts';
import { lintCrossProviderJsonSchema } from './json-schema-lint.ts';

describe('pinned AI profile parsing', () => {
  it.each([
    ['anthropic:claude-sonnet-5-5', 'anthropic', 'jsonSchema', undefined],
    ['anthropic:claude-haiku-5-5', 'anthropic', 'jsonSchema', undefined],
    ['anthropic:claude-sonnet-5-5-20260929', 'anthropic', 'jsonSchema', undefined],
    ['anthropic:claude-opus-4-6', 'anthropic', 'functionCalling', 0],
    ['anthropic:claude-3-5-sonnet-20241022', 'anthropic', 'functionCalling', 0],
    ['openai:gpt-5.2-2026-08-01', 'openai', 'jsonSchema', 0],
    ['google:gemini-2.5-pro-002', 'google', 'functionCalling', 0],
  ] as const)('accepts %s', (profileId, provider, method, temperature) => {
    const profile = parsePinnedAiProfile(profileId);
    expect(profile.provider).toBe(provider);
    expect(profile.configuredPinnedModelId).toBe(profileId);
    expect(profile.structuredOutputMethod).toBe(method);
    expect(profile.generationParams.temperature).toBe(temperature);
  });

  it.each([
    'gemini-2.5-pro',
    'gemini-*',
    'claude-sonnet-5-5',
    'gpt-5.2',
    'openai:gpt-5.2-latest',
    'anthropic:claude-sonnet-5-5-latest',
    'google:gemini-2.5-pro',
    'anthropic:claude-3-5-sonnet',
    'anthropic:claude-opus-4-5',
    'anthropic:claude-sonnet-4-6-2026',
    'mistral:mistral-large-2411',
    '',
  ])('rejects %j', (profileId) => {
    expect(() => parsePinnedAiProfile(profileId)).toThrow(InvalidAiProfileError);
  });

  it('resolves explicit, env and default profiles', () => {
    expect(DEFAULT_AI_PROFILE).toBe('anthropic:claude-sonnet-5-5');
    expect(resolveAiProfileConfig(undefined, undefined, {}).profileId).toBe(DEFAULT_AI_PROFILE);
    expect(resolveAiProfileConfig(undefined, undefined, { ACTIVIST_AI_PROFILE: 'openai:gpt-5.2-2026-08-01' }).provider).toBe(
      'openai',
    );
    expect(
      resolveAiProfileConfig('google:gemini-2.5-pro-002', undefined, { ACTIVIST_AI_PROFILE: 'openai:gpt-5.2-2026-08-01' })
        .provider,
    ).toBe('google');
    expect(() => resolveAiProfileConfig(undefined, undefined, { ACTIVIST_AI_PROFILE: 'gpt-5.2' })).toThrow(
      InvalidAiProfileError,
    );
  });

  it('resolves provider API keys and names the missing env var', () => {
    expect(resolveProviderApiKey('anthropic', { ANTHROPIC_API_KEY: 'k1' })).toBe('k1');
    expect(resolveProviderApiKey('openai', {}, 'explicit')).toBe('explicit');
    for (const [provider, envVar] of Object.entries(PROVIDER_API_KEY_ENV)) {
      expect(() => resolveProviderApiKey(provider as keyof typeof PROVIDER_API_KEY_ENV, {})).toThrow(envVar);
    }
  });

  it('derives cache key options from the profile', () => {
    const options = cacheKeyOptionsForProfile(parsePinnedAiProfile('openai:gpt-5.2-2026-08-01'), 'digest-1');
    expect(options).toMatchObject({
      provider: 'openai',
      configuredPinnedModelId: 'openai:gpt-5.2-2026-08-01',
      structuredOutputMethod: 'jsonSchema',
      generationParams: { temperature: 0 },
      parserConfigDigest: 'digest-1',
    });
  });
});

describe('cross-provider JSON schema portability', () => {
  it('Thesis13DWireSchema passes with zero issues', () => {
    const result = lintCrossProviderJsonSchema(Thesis13DWireSchema);
    expect(result.issues).toEqual([]);
    expect(result.valid).toBe(true);
    expect(JSON.stringify(result.jsonSchema)).not.toMatch(/"type":"(?:number|integer)"/);
  });

  it('flags length, regex, item-count and numeric constraints', () => {
    const bad = z.object({
      summary: z.string().min(1).max(600),
      id: z.string().regex(/^p\d+$/),
      ids: z.array(z.string()).min(1).max(5),
      convictionScore: z.number(),
    });
    const { valid, issues } = lintCrossProviderJsonSchema(bad);
    expect(valid).toBe(false);
    const joined = issues.join('\n');
    for (const keyword of ['minLength', 'maxLength', 'pattern', 'minItems', 'maxItems']) {
      expect(joined).toContain(`"${keyword}"`);
    }
    expect(joined).toContain('numeric field');
  });

  it('flags optional properties missing from required and oneOf-style unions', () => {
    const { issues } = lintCrossProviderJsonSchema(z.object({ a: z.string().optional(), b: z.string().email() }));
    expect(issues.join('\n')).toContain('"a" must be listed in "required"');
    expect(issues.join('\n')).toContain('"format"');
  });
});

describe('Thesis13DStrictSchema', () => {
  const base = VALID_OUTPUT.catalysts[0]!;
  const withCatalyst = (overrides: Record<string, unknown>) => ({ catalysts: [{ ...base, ...overrides }] });

  it('accepts a valid extraction and an empty one', () => {
    expect(Thesis13DStrictSchema.safeParse(VALID_OUTPUT).success).toBe(true);
    expect(Thesis13DStrictSchema.safeParse({ catalysts: [] }).success).toBe(true);
  });

  it.each([
    ['bad paragraph ID', { paragraphIds: ['not a paragraph id!'] }],
    ['zero paragraph IDs', { paragraphIds: [] }],
    ['six paragraph IDs', { paragraphIds: [P0, P1, P2, `${P0}0`, `${P1}0`, `${P2}0`] }],
    ['invalid catalystType', { catalystType: 'hostile_takeover' }],
    ['invalid actionStance', { actionStance: 'yelling' }],
    ['empty summary', { summary: '   ' }],
    ['extra numeric field', { convictionScore: 80 }],
  ])('rejects %s', (_label, overrides) => {
    expect(Thesis13DStrictSchema.safeParse(withCatalyst(overrides)).success).toBe(false);
  });
});

describe('prompt construction', () => {
  const detail = reconstructCampaign(campaignInput());

  it('is deterministic and lists every allowed paragraph', () => {
    const a = buildExtractionMessages(detail, []);
    const b = buildExtractionMessages(detail, []);
    expect(a).toEqual(b);
    expect(a.user).toContain(`[${P0}] (item4, p0): The Reporting Persons intend`);
    expect(a.user).toContain('extraction_scope: full_current_state');
    expect(a.system).toContain('{"catalysts": []}');
    expect(a.promptChars).toBe(a.system.length + a.user.length);
    expect(estimatePromptInputTokens(a.promptChars)).toBe(Math.ceil(a.promptChars / 4));
  });

  it('appends a targeted correction block only when verifier errors exist', () => {
    const plain = buildExtractionMessages(detail, []);
    const retry = buildExtractionMessages(detail, ['catalysts[0].paragraphIds: "x" is not allowed']);
    expect(plain.user).not.toContain('failed deterministic verification');
    expect(retry.user).toContain('failed deterministic verification');
    expect(retry.user).toContain('- catalysts[0].paragraphIds: "x" is not allowed');
  });
});

describe('verifyThesisExtraction', () => {
  const allowed = new Set([P0, P1, P2]);

  it('passes valid and valid-empty output', () => {
    expect(verifyThesisExtraction(VALID_OUTPUT, null, allowed)).toMatchObject({ ok: true });
    expect(verifyThesisExtraction({ catalysts: [] }, null, allowed)).toEqual({ ok: true, data: { catalysts: [] } });
  });

  it('fails refusals and missing output instead of treating them as empty', () => {
    const refused = verifyThesisExtraction({ catalysts: [] }, 'stop_reason=refusal', allowed);
    expect(refused).toEqual({ ok: false, errors: ['Model refused or failed to produce structured output: stop_reason=refusal'] });
    expect(verifyThesisExtraction(null, null, allowed)).toEqual({
      ok: false,
      errors: ['Missing structured tool call / parsed output'],
    });
  });

  it('fails unknown and duplicate paragraph IDs', () => {
    const unknown = verifyThesisExtraction(
      { catalysts: [{ ...VALID_OUTPUT.catalysts[0], paragraphIds: [`${P0.slice(0, -1)}7`] }] },
      null,
      allowed,
    );
    expect(unknown.ok).toBe(false);
    expect(!unknown.ok && unknown.errors.join()).toContain('is not one of the allowed paragraph IDs');

    const dup = verifyThesisExtraction(
      { catalysts: [{ ...VALID_OUTPUT.catalysts[0], paragraphIds: [P0, P0] }] },
      null,
      allowed,
    );
    expect(dup.ok).toBe(false);
    expect(!dup.ok && dup.errors.join()).toContain('duplicate paragraph ID');
  });
});

describe('isTransientHttpError', () => {
  it.each([408, 429, 500, 502, 503, 504, 529])('retries HTTP %i', (status) => {
    expect(isTransientHttpError(Object.assign(new Error('x'), { status }))).toBe(true);
    expect(isTransientHttpError({ response: { status } })).toBe(true);
    expect(isTransientHttpError(new Error('wrapped', { cause: { statusCode: status } }))).toBe(true);
  });

  it.each([400, 401, 403, 404, 422])('does not retry HTTP %i', (status) => {
    expect(isTransientHttpError(Object.assign(new Error('x'), { status }))).toBe(false);
  });

  it('retries network/timeout errors and not permanent errors', () => {
    expect(isTransientHttpError(Object.assign(new Error('reset'), { code: 'ECONNRESET' }))).toBe(true);
    expect(isTransientHttpError(Object.assign(new Error('t'), { name: 'TimeoutError' }))).toBe(true);
    expect(isTransientHttpError(new CorruptCacheError('/x.json', 'bad'))).toBe(false);
    expect(isTransientHttpError(new InvalidAiProfileError('gpt-5.2', 'bad'))).toBe(false);
    expect(isTransientHttpError(z.string().safeParse(1).error)).toBe(false);
    expect(isTransientHttpError(new SyntaxError('Unexpected token'))).toBe(false);
    expect(isTransientHttpError('429')).toBe(false);
  });
});
