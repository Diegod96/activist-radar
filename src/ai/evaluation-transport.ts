import type { AiProvider } from './config.ts';

const DIRECT_ENDPOINTS = {
  anthropic: { baseUrl: 'https://api.anthropic.com', envKeys: ['ANTHROPIC_API_URL', 'ANTHROPIC_BASE_URL'] },
  openai: { baseUrl: 'https://api.openai.com/v1', envKeys: ['OPENAI_API_BASE', 'OPENAI_BASE_URL'] },
  google: { baseUrl: 'https://generativelanguage.googleapis.com', envKeys: ['GOOGLE_GEMINI_BASE_URL'] },
} satisfies Record<AiProvider, { baseUrl: string; envKeys: string[] }>;

const LANGSMITH_API_URL = 'https://api.smith.langchain.com';
const TRUSTED_LANGSMITH_ENDPOINTS = new Set([LANGSMITH_API_URL, 'https://eu.api.smith.langchain.com']);

export function langSmithPublicationDestination(env: NodeJS.ProcessEnv) {
  const configured = new Map<string, string[]>();
  for (const key of ['LANGSMITH_ENDPOINT', 'LANGCHAIN_ENDPOINT']) {
    const values = [env[key], process.env[key]].flatMap((value) => value ? [value.replace(/\/+$/, '')] : []);
    if (values.length > 0) configured.set(key, values);
  }
  const endpoints = new Set([...configured.values()].flat());
  if (endpoints.size > 1 || [...endpoints].some((endpoint) => !TRUSTED_LANGSMITH_ENDPOINTS.has(endpoint))) {
    return { endpoint: null, incompatibleEnv: [...configured.keys()] };
  }
  return { endpoint: endpoints.values().next().value ?? LANGSMITH_API_URL, incompatibleEnv: [] };
}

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

export function requireDirectProviderDestination(provider: AiProvider, input: Parameters<typeof fetch>[0]): URL {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.protocol !== 'https:' || url.origin !== new URL(DIRECT_ENDPOINTS[provider].baseUrl).origin || url.username || url.password) {
    throw new ProviderDestinationError('Provider request destination is outside the allowed HTTPS origin');
  }
  return url;
}

export class InvalidProviderEnvelopeError extends Error {
  override readonly name = 'InvalidProviderEnvelopeError';
}

/** Validate the non-streaming HTTP envelope before the SDK parses any model-generated content. */
export async function verifyProviderEnvelope(provider: AiProvider, response: Response, path = ''): Promise<void> {
  if (!response.ok) return;
  try {
    const fields = record(await response.clone().json());
    if (fields && fields.error == null && fields.type !== 'error' && fields.object !== 'error' && validEnvelope(provider, fields, path)) return;
  } catch {
    // Keep response bytes and decoder errors inside the transport boundary.
  }
  void response.body?.cancel().catch(() => undefined);
  throw new InvalidProviderEnvelopeError('Provider returned a malformed response envelope');
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function nonemptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function functionPayload(value: unknown): boolean {
  const call = record(value);
  return nonemptyString(call?.name) && typeof call?.arguments === 'string';
}

function anthropicContent(value: unknown): boolean {
  const block = record(value);
  switch (block?.type) {
    case 'text': return typeof block.text === 'string';
    case 'tool_use': return nonemptyString(block.id) && nonemptyString(block.name) && 'input' in block;
    case 'thinking': return typeof block.thinking === 'string';
    case 'redacted_thinking': return typeof block.data === 'string';
    case 'refusal': return nonemptyString(block.refusal);
    default: return false;
  }
}

function openAiChatChoice(value: unknown): boolean {
  const choice = record(value);
  const message = record(choice?.message);
  if (message?.role !== 'assistant') return false;
  if (message.tool_calls != null && (!Array.isArray(message.tool_calls) || !message.tool_calls.every((entry) => {
    const call = record(entry);
    return nonemptyString(call?.id) && call?.type === 'function' && functionPayload(call.function);
  }))) return false;
  const finishReason = choice?.finish_reason;
  return typeof message.content === 'string' || nonemptyString(message.refusal) ||
    (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) || functionPayload(message.function_call) ||
    (message.content === null && nonemptyString(finishReason)) ||
    (message.content === undefined && (finishReason === 'content_filter' || finishReason === 'length'));
}

function openAiResponseItem(value: unknown, incomplete: boolean): boolean {
  const item = record(value);
  if (item?.type === 'function_call') return nonemptyString(item.call_id) && functionPayload(item);
  if (item?.type === 'reasoning') {
    return item.summary === undefined ||
      (Array.isArray(item.summary) && item.summary.every((part) => typeof record(part)?.text === 'string'));
  }
  if (item?.type !== 'message' || item.role !== 'assistant' || !Array.isArray(item.content)) return false;
  return (item.content.length > 0 || incomplete) && item.content.every((entry) => {
    const part = record(entry);
    if (part?.type === 'refusal') return nonemptyString(part.refusal);
    return part?.type === 'output_text' && typeof part.text === 'string' &&
      Array.isArray(part.annotations) && part.annotations.every((annotation) => nonemptyString(record(annotation)?.type));
  });
}

const GOOGLE_NO_OUTPUT_FINISH_REASONS = new Set([
  'MAX_TOKENS', 'SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'MODEL_ARMOR',
  'MALFORMED_FUNCTION_CALL', 'UNEXPECTED_TOOL_CALL',
]);

function googleCandidate(value: unknown): boolean {
  const candidate = record(value);
  const parts = record(candidate?.content)?.parts;
  if (parts === undefined || (Array.isArray(parts) && parts.length === 0)) {
    return typeof candidate?.finishReason === 'string' && GOOGLE_NO_OUTPUT_FINISH_REASONS.has(candidate.finishReason);
  }
  return Array.isArray(parts) && parts.every((entry) => {
    const part = record(entry);
    const call = record(part?.functionCall);
    return typeof part?.text === 'string' || (nonemptyString(call?.name) && (call?.args === undefined || !!record(call.args)));
  });
}

function validEnvelope(provider: AiProvider, fields: Record<string, unknown>, path: string): boolean {
  switch (provider) {
    case 'anthropic':
      return Array.isArray(fields.content) && fields.content.every(anthropicContent) &&
        (fields.content.length > 0 || fields.stop_reason === 'refusal' || fields.stop_reason === 'max_tokens');
    case 'openai': {
      if (!path.endsWith('/responses')) {
        return Array.isArray(fields.choices) && fields.choices.length > 0 && fields.choices.every(openAiChatChoice);
      }
      const reason = record(fields.incomplete_details)?.reason;
      const incomplete = fields.status === 'incomplete' && (reason === 'max_output_tokens' || reason === 'content_filter');
      return Array.isArray(fields.output) && fields.output.every((item) => openAiResponseItem(item, incomplete)) &&
        (incomplete || (fields.status === 'completed' && fields.output.length > 0));
    }
    case 'google':
      return nonemptyString(record(fields.promptFeedback)?.blockReason) ||
        (Array.isArray(fields.candidates) && fields.candidates.length > 0 && fields.candidates.every(googleCandidate));
  }
}
