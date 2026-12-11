import type { AiProvider } from './config.ts';

const DIRECT_ENDPOINTS = {
  anthropic: { baseUrl: 'https://api.anthropic.com', envKeys: ['ANTHROPIC_API_URL', 'ANTHROPIC_BASE_URL'] },
  openai: { baseUrl: 'https://api.openai.com/v1', envKeys: ['OPENAI_API_BASE', 'OPENAI_BASE_URL'] },
  google: { baseUrl: 'https://generativelanguage.googleapis.com', envKeys: ['GOOGLE_GEMINI_BASE_URL'] },
} satisfies Record<AiProvider, { baseUrl: string; envKeys: string[] }>;

/** Only variable names are returned. The SDK can consult process.env independently of the eval config. */
export function incompatibleRoutingKeys(providers: Iterable<AiProvider>, env: NodeJS.ProcessEnv): string[] {
  const sources = [env, process.env];
  const incompatible = new Set<string>();
  if (sources.some(({ LANGSMITH_GATEWAY: value }) => value && !['false', '0', 'no'].includes(value.toLowerCase()))) {
    incompatible.add('LANGSMITH_GATEWAY');
  }
  for (const provider of providers) {
    const { baseUrl, envKeys } = DIRECT_ENDPOINTS[provider];
    for (const key of envKeys) {
      if (sources.some((source) => source[key] && source[key]?.replace(/\/+$/, '') !== baseUrl)) incompatible.add(key);
    }
  }
  return [...incompatible];
}

export class ProviderDestinationError extends Error {
  override readonly name = 'ProviderDestinationError';
}

export function requireDirectProviderDestination(provider: AiProvider, input: Parameters<typeof fetch>[0]): void {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.protocol !== 'https:' || url.origin !== new URL(DIRECT_ENDPOINTS[provider].baseUrl).origin || url.username || url.password) {
    throw new ProviderDestinationError('Provider request destination is outside the allowed HTTPS origin');
  }
}

export class InvalidProviderEnvelopeError extends Error {
  override readonly name = 'InvalidProviderEnvelopeError';
}

/** Validate the non-streaming HTTP envelope before the SDK parses any model-generated content. */
export async function verifyProviderEnvelope(provider: AiProvider, response: Response): Promise<void> {
  if (!response.ok) return;
  try {
    const body: unknown = await response.clone().json();
    if (typeof body === 'object' && body !== null) {
      const fields = body as Record<string, unknown>;
      switch (provider) {
        case 'anthropic':
          if (Array.isArray(fields.content)) return;
          break;
        case 'openai':
          if (Array.isArray(fields.choices) || Array.isArray(fields.output)) return;
          break;
        case 'google':
          if (Array.isArray(fields.candidates)) return;
          const feedback = fields.promptFeedback as { blockReason?: unknown } | null | undefined;
          if (typeof feedback?.blockReason === 'string' && feedback.blockReason !== '') return;
          break;
      }
    }
  } catch {
    // The provider payload and parse error can both contain raw response content.
  }
  void response.body?.cancel().catch(() => undefined);
  throw new InvalidProviderEnvelopeError('Provider returned a malformed response envelope');
}
