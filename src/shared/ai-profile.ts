/**
 * Pinned AI profile parsing and the version constants that feed the extraction cache key.
 * Runtime-agnostic: Zod and plain TypeScript only (no Node, DOM or LangChain imports), so the
 * state machine, the DB builder, the extract CLI and the web bundle can all import it.
 */
import { z } from 'zod';

export const RECONSTRUCTION_VERSION = '1';
export const VERIFIER_VERSION = '1';
export const THESIS_13D_SCHEMA_VERSION = '1';
export const THESIS_13D_PROMPT_VERSION = '1';
export const MAX_EXTRACTION_PROMPT_CHARS = 120_000;

/** Mirrors `computeParserConfigDigest` in src/ingest/13d/pdf-pipeline.ts (minus `cloudEnabled`). */
export const EXTRACTION_PARSER_CONFIG_DEFAULTS = {
  liteparseVersion: '2.22.0',
  ocrEnabled: false,
  extractBlocks: true,
  tier: 'cost_effective',
  cloudVersion: '2026-11-09',
} as const;

export const AiProviderSchema = z.enum(['anthropic', 'openai', 'google']);
export type AiProvider = z.infer<typeof AiProviderSchema>;

export const StructuredOutputMethodSchema = z.enum(['functionCalling', 'jsonSchema', 'jsonMode']);
export type StructuredOutputMethod = z.infer<typeof StructuredOutputMethodSchema>;

export interface PinnedAiProfile {
  /** Exactly `${provider}:${modelId}`. */
  profileId: string;
  provider: AiProvider;
  /** The pinned model ID after the first colon. */
  modelId: string;
  /** Same value as `profileId`, e.g. `anthropic:claude-sonnet-5-5-20260929`. */
  configuredPinnedModelId: string;
  structuredOutputMethod: StructuredOutputMethod;
  generationParams: Readonly<{ temperature?: number }>;
}

/**
 * Per-provider default, matching each adapter's native structured-output path:
 * `@langchain/anthropic` uses `jsonSchema` on Claude 5.x / Opus 4.7+ (where thinking is on and
 * non-default temperature is rejected) and `functionCalling` on earlier Claude models;
 * `@langchain/google` defaults to `functionCalling`; `@langchain/openai` defaults to `jsonSchema`.
 */
export const DEFAULT_STRUCTURED_OUTPUT_METHOD: Readonly<Record<AiProvider, StructuredOutputMethod>> = Object.freeze({
  anthropic: 'functionCalling',
  openai: 'jsonSchema',
  google: 'functionCalling',
});

export const DEFAULT_GENERATION_PARAMS: Readonly<{ temperature?: number }> = Object.freeze({ temperature: 0 });

/** Anthropic models in `@langchain/anthropic@1.6.7` that reject non-default `temperature` and keep thinking on. */
const ANTHROPIC_DEFAULT_TEMP_ONLY_RE = /^(?:claude-(?:opus|sonnet|haiku|fable|mythos)-5|claude-opus-4-[78])/;

export function isAnthropicDefaultTempOnlyModel(modelId: string): boolean {
  return ANTHROPIC_DEFAULT_TEMP_ONLY_RE.test(modelId);
}

/** A model ID must end in a dated or numbered revision so the profile cannot drift. */
const PINNED_MODEL_ID_PATTERNS: Readonly<Record<AiProvider, RegExp>> = {
  // claude-sonnet-5-5-20260929, claude-3-5-sonnet-20241022, ...-20241022-v2:0, ...-v1:0,
  // or a fixed post-4.6 dateless ID such as claude-sonnet-5-5 and claude-opus-4-7.
  anthropic: /(?:^claude-(?:opus|sonnet|haiku|fable|mythos)-(?:4-[6-9]|[5-9](?:-\d+)?)$|(?:-\d{8}(?:-v\d+:\d+)?|-v\d+:\d+)$)/,
  // gpt-5.2-2026-08-01, gpt-4o-2024-08-06, gpt-4-0613
  openai: /(?:-\d{4}-\d{2}-\d{2}|-\d{4})$/,
  // gemini-2.5-pro-002, gemini-2.5-flash-preview-09-2025, ...-2026-01-15
  google: /(?:-\d{3}|-\d{2}-\d{4}|-\d{4}-\d{2}-\d{2})$/,
};

const MODEL_ID_CHARSET = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

export class InvalidAiProfileError extends Error {
  override readonly name = 'InvalidAiProfileError';
  readonly profile: string;

  constructor(profile: string, reason: string) {
    super(`Invalid AI profile ${JSON.stringify(profile)}: ${reason}`);
    this.profile = profile;
  }
}

export interface PinnedAiProfileOverrides {
  structuredOutputMethod?: StructuredOutputMethod;
  generationParams?: { temperature?: number };
}

/**
 * Parses `<provider>:<pinnedModelId>`. Rejects empty input, a missing colon, unknown providers,
 * `latest` aliases and bare (undated / unrevisioned) model IDs.
 * @throws InvalidAiProfileError
 */
export function parsePinnedAiProfile(profile: string, overrides?: PinnedAiProfileOverrides): PinnedAiProfile {
  if (typeof profile !== 'string' || profile.trim() === '') {
    throw new InvalidAiProfileError(String(profile), 'profile is empty');
  }
  if (profile !== profile.trim() || /\s/.test(profile)) {
    throw new InvalidAiProfileError(profile, 'profile must not contain whitespace');
  }
  const colon = profile.indexOf(':');
  if (colon === -1) {
    throw new InvalidAiProfileError(profile, 'expected "<provider>:<pinnedModelId>"');
  }
  const providerResult = AiProviderSchema.safeParse(profile.slice(0, colon));
  if (!providerResult.success) {
    throw new InvalidAiProfileError(profile, `unknown provider; expected one of ${AiProviderSchema.options.join(', ')}`);
  }
  const provider = providerResult.data;
  const modelId = profile.slice(colon + 1);
  if (modelId === '' || !MODEL_ID_CHARSET.test(modelId)) {
    throw new InvalidAiProfileError(profile, 'model ID is empty or has invalid characters');
  }
  if (/latest/i.test(modelId)) {
    throw new InvalidAiProfileError(profile, '"latest" aliases are not pinned');
  }
  if (!PINNED_MODEL_ID_PATTERNS[provider].test(modelId)) {
    throw new InvalidAiProfileError(profile, `model ID is not pinned to a dated or numbered ${provider} revision`);
  }

  const defaultTempOnly = provider === 'anthropic' && isAnthropicDefaultTempOnlyModel(modelId);
  const defaultMethod: StructuredOutputMethod = defaultTempOnly ? 'jsonSchema' : DEFAULT_STRUCTURED_OUTPUT_METHOD[provider];
  const methodResult = StructuredOutputMethodSchema.safeParse(overrides?.structuredOutputMethod ?? defaultMethod);
  if (!methodResult.success) {
    throw new InvalidAiProfileError(profile, 'unknown structured output method');
  }
  const structuredOutputMethod = methodResult.data;

  const hasTempOverride = overrides?.generationParams !== undefined && 'temperature' in overrides.generationParams;
  const temperature = hasTempOverride
    ? overrides!.generationParams!.temperature
    : defaultTempOnly
      ? undefined
      : DEFAULT_GENERATION_PARAMS.temperature;
  if (temperature !== undefined) {
    if (!Number.isFinite(temperature) || temperature < 0) {
      throw new InvalidAiProfileError(profile, 'temperature must be a finite, non-negative number');
    }
    if (defaultTempOnly && temperature !== 1) {
      throw new InvalidAiProfileError(profile, 'this Anthropic model rejects non-default temperature (omit or set 1)');
    }
  }

  return Object.freeze({
    profileId: profile,
    provider,
    modelId,
    configuredPinnedModelId: profile,
    structuredOutputMethod,
    generationParams: Object.freeze(temperature === undefined ? {} : { temperature }),
  });
}

/** Non-throwing variant: null for null/undefined/invalid profiles. */
export function tryParsePinnedAiProfile(profile: string | null | undefined): PinnedAiProfile | null {
  if (profile === null || profile === undefined) return null;
  try {
    return parsePinnedAiProfile(profile);
  } catch (error) {
    if (error instanceof InvalidAiProfileError) return null;
    throw error;
  }
}
