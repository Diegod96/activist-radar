/**
 * AI profile configuration for `pnpm extract`: resolves the pinned `<provider>:<modelId>` profile,
 * the provider API key, and the extraction cache-key options derived from the profile.
 */
import {
  type AiProvider,
  type PinnedAiProfile,
  type PinnedAiProfileOverrides,
  RECONSTRUCTION_VERSION,
  THESIS_13D_PROMPT_VERSION,
  THESIS_13D_SCHEMA_VERSION,
  VERIFIER_VERSION,
  parsePinnedAiProfile,
} from '../shared/ai-profile.ts';
import type { ExtractionCacheKeyOptions } from '../ingest/13d/state-machine.ts';

export {
  DEFAULT_GENERATION_PARAMS,
  DEFAULT_STRUCTURED_OUTPUT_METHOD,
  EXTRACTION_PARSER_CONFIG_DEFAULTS,
  InvalidAiProfileError,
  MAX_EXTRACTION_PROMPT_CHARS,
  RECONSTRUCTION_VERSION,
  THESIS_13D_PROMPT_VERSION,
  THESIS_13D_SCHEMA_VERSION,
  VERIFIER_VERSION,
  isAnthropicDefaultTempOnlyModel,
  parsePinnedAiProfile,
  tryParsePinnedAiProfile,
  type AiProvider,
  type PinnedAiProfile,
  type PinnedAiProfileOverrides,
  type StructuredOutputMethod,
} from '../shared/ai-profile.ts';

export const DEFAULT_AI_PROFILE = 'anthropic:claude-sonnet-5-5-20260929';

export const PROVIDER_API_KEY_ENV: Readonly<Record<AiProvider, string>> = Object.freeze({
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  google: 'GOOGLE_API_KEY',
});

/**
 * Resolves the active pinned profile: explicit string, then `ACTIVIST_AI_PROFILE`, then the default.
 * @throws InvalidAiProfileError
 */
export function resolveAiProfileConfig(
  profileString?: string,
  overrides?: PinnedAiProfileOverrides,
  env: NodeJS.ProcessEnv = process.env,
): PinnedAiProfile {
  const raw = profileString ?? env.ACTIVIST_AI_PROFILE ?? DEFAULT_AI_PROFILE;
  return parsePinnedAiProfile(raw, overrides);
}

/** Returns the explicit key or the provider's env var; throws naming the env var when missing. */
export function resolveProviderApiKey(
  provider: AiProvider,
  env: NodeJS.ProcessEnv = process.env,
  explicitApiKey?: string,
): string {
  const envVar = PROVIDER_API_KEY_ENV[provider];
  const key = explicitApiKey ?? env[envVar];
  if (typeof key !== 'string' || key.trim() === '') {
    throw new Error(`Missing API key for AI provider "${provider}": set ${envVar} in the environment or .env.`);
  }
  return key;
}

/** Cache-key inputs that pin the extraction to this profile and the current version constants. */
export function cacheKeyOptionsForProfile(profile: PinnedAiProfile, parserConfigDigest?: string): ExtractionCacheKeyOptions {
  return {
    reconstructionVersion: RECONSTRUCTION_VERSION,
    verifierVersion: VERIFIER_VERSION,
    parserConfigDigest,
    schemaVersion: THESIS_13D_SCHEMA_VERSION,
    promptVersion: THESIS_13D_PROMPT_VERSION,
    provider: profile.provider,
    configuredPinnedModelId: profile.configuredPinnedModelId,
    structuredOutputMethod: profile.structuredOutputMethod,
    generationParams: { ...profile.generationParams },
  };
}
