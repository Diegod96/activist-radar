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

type Completion = 'complete' | 'model_failure';

/** Validate the non-streaming HTTP envelope before the SDK parses any model-generated content. */
export async function verifyProviderEnvelope(
  provider: AiProvider, response: Response, path = '',
): Promise<{ response: Response; completion?: Completion }> {
  if (!response.ok) return { response };
  try {
    const fields = record(await response.clone().json());
    if (fields && fields.error == null && fields.type !== 'error' && fields.object !== 'error') {
      const completion = envelopeCompletion(provider, fields, path);
      if (completion) {
        const filtered = provider === 'openai' && path.endsWith('/responses')
          ? withoutCommentary(response, fields) : response;
        return { completion, response: filtered };
      }
    }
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

function anthropicCompletion(fields: Record<string, unknown>): Completion | undefined {
  if (!Array.isArray(fields.content) || !fields.content.every(anthropicContent)) return;
  // The installed SDK marks pause_turn as suspended. This eval has no continuation turn.
  switch (fields.stop_reason) {
    case 'max_tokens':
    case 'model_context_window_exceeded':
    case 'refusal': return 'model_failure';
    case 'end_turn':
    case 'stop_sequence':
      return fields.content.length === 0 || fields.content.some((block) => record(block)?.type === 'refusal') ? 'model_failure' : 'complete';
    case 'tool_use': return fields.content.some((block) => record(block)?.type === 'tool_use') ? 'complete' : undefined;
    default: return;
  }
}

function openAiChatChoice(value: unknown): Completion | undefined {
  const choice = record(value);
  const message = record(choice?.message);
  if (message?.role !== 'assistant') return;
  if (message.tool_calls != null && (!Array.isArray(message.tool_calls) || !message.tool_calls.every((entry) => {
    const call = record(entry);
    return nonemptyString(call?.id) && call?.type === 'function' && functionPayload(call.function);
  }))) return;
  if (message.function_call != null && !functionPayload(message.function_call)) return;
  if (message.content != null && typeof message.content !== 'string') return;
  const hasToolCall = Array.isArray(message.tool_calls) && message.tool_calls.length > 0;
  switch (choice?.finish_reason) {
    case 'length':
    case 'content_filter': return 'model_failure';
    case 'tool_calls': return hasToolCall ? 'complete' : undefined;
    case 'function_call': return message.function_call != null ? 'complete' : undefined;
    case 'stop':
      if (nonemptyString(message.refusal)) return 'model_failure';
      if (typeof message.content === 'string' || hasToolCall || message.function_call != null) return 'complete';
      return message.content === null ? 'model_failure' : undefined;
    default: return;
  }
}

function isCommentary(value: unknown): boolean {
  const item = record(value);
  return item?.type === 'message' && item.phase === 'commentary';
}

// The SDK concatenates all message text before parsing the extraction.
function withoutCommentary(response: Response, fields: Record<string, unknown>): Response {
  if (!Array.isArray(fields.output) || !fields.output.some(isCommentary)) return response;
  const output = fields.output.filter((item) => !isCommentary(item));
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  headers.delete('content-encoding');
  delete fields.output_text;
  void response.body?.cancel().catch(() => undefined);
  return Response.json({ ...fields, output }, { status: response.status, headers });
}

function openAiResponseItem(value: unknown, incomplete: boolean): boolean {
  const item = record(value);
  if (!item) return false;
  // Message status is required in the SDK; function and reasoning item statuses are optional.
  if (item.status !== 'completed' && !(incomplete && item.status === 'incomplete') &&
    !(item.type !== 'message' && item.status === undefined)) return false;
  if (item.type === 'function_call') return nonemptyString(item.call_id) && functionPayload(item);
  if (item.type === 'reasoning') {
    return item.summary === undefined ||
      (Array.isArray(item.summary) && item.summary.every((part) => typeof record(part)?.text === 'string'));
  }
  if (item.type !== 'message' || item.role !== 'assistant' || !Array.isArray(item.content)) return false;
  if (item.phase != null && item.phase !== 'commentary' && item.phase !== 'final_answer') return false;
  return (item.content.length > 0 || incomplete) && item.content.every((entry) => {
    const part = record(entry);
    if (part?.type === 'refusal') return nonemptyString(part.refusal);
    return part?.type === 'output_text' && typeof part.text === 'string' &&
      Array.isArray(part.annotations) && part.annotations.every((annotation) => nonemptyString(record(annotation)?.type));
  });
}

function openAiResponsesCompletion(fields: Record<string, unknown>): Completion | undefined {
  const reason = record(fields.incomplete_details)?.reason;
  const incomplete = fields.status === 'incomplete' && (reason === 'max_output_tokens' || reason === 'content_filter');
  if (!Array.isArray(fields.output) || !fields.output.every((item) => openAiResponseItem(item, incomplete))) return;
  if (incomplete) return 'model_failure';
  if (fields.status !== 'completed' || fields.incomplete_details != null) return;
  const answers = fields.output.filter((entry) => record(entry)?.type !== 'reasoning' && !isCommentary(entry));
  if (answers.length === 0) return;
  const refused = answers.some((entry) => {
    const item = record(entry);
    return item?.type === 'message' && Array.isArray(item.content) && item.content.some((part) => record(part)?.type === 'refusal');
  });
  return refused ? 'model_failure' : 'complete';
}

// GenerateContent terminal reasons from the installed SDK plus its MAX_TOKEN alias and MODEL_ARMOR.
const GOOGLE_UNSUCCESSFUL_FINISH_REASONS = new Set([
  'MAX_TOKENS', 'MAX_TOKEN', 'SAFETY', 'RECITATION', 'LANGUAGE', 'OTHER', 'BLOCKLIST', 'PROHIBITED_CONTENT',
  'SPII', 'MODEL_ARMOR', 'MALFORMED_FUNCTION_CALL', 'IMAGE_SAFETY', 'IMAGE_PROHIBITED_CONTENT', 'IMAGE_OTHER',
  'NO_IMAGE', 'IMAGE_RECITATION', 'UNEXPECTED_TOOL_CALL', 'TOO_MANY_TOOL_CALLS', 'MISSING_THOUGHT_SIGNATURE',
  'MALFORMED_RESPONSE',
]);
const GOOGLE_PROMPT_BLOCK_REASONS = new Set(['SAFETY', 'OTHER', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'IMAGE_SAFETY']);

function googleCandidate(value: unknown): Completion | undefined {
  const candidate = record(value);
  if (typeof candidate?.finishReason !== 'string') return;
  const reason = candidate.finishReason.toUpperCase().replace(/-/g, '_');
  const unsuccessful = GOOGLE_UNSUCCESSFUL_FINISH_REASONS.has(reason);
  if (reason !== 'STOP' && !unsuccessful) return;
  if (candidate.content != null && !record(candidate.content)) return;
  const parts = record(candidate?.content)?.parts;
  if (parts === undefined || (Array.isArray(parts) && parts.length === 0)) {
    return unsuccessful ? 'model_failure' : undefined;
  }
  if (!Array.isArray(parts) || !parts.every((entry) => {
    const part = record(entry);
    const call = record(part?.functionCall);
    return typeof part?.text === 'string' || (nonemptyString(call?.name) && (call?.args === undefined || !!record(call.args)));
  })) return;
  return unsuccessful ? 'model_failure' : 'complete';
}

function candidateCompletion(values: unknown, classify: (value: unknown) => Completion | undefined): Completion | undefined {
  if (!Array.isArray(values) || values.length === 0) return;
  const outcomes = values.map(classify);
  if (outcomes.includes(undefined)) return;
  return outcomes.includes('model_failure') ? 'model_failure' : 'complete';
}

function envelopeCompletion(provider: AiProvider, fields: Record<string, unknown>, path: string): Completion | undefined {
  switch (provider) {
    case 'anthropic': return anthropicCompletion(fields);
    case 'openai': return path.endsWith('/responses') ? openAiResponsesCompletion(fields) : candidateCompletion(fields.choices, openAiChatChoice);
    case 'google': {
      const blockReason = record(fields.promptFeedback)?.blockReason;
      if (blockReason !== undefined && blockReason !== 'BLOCK_REASON_UNSPECIFIED') {
        const noCandidates = fields.candidates === undefined || (Array.isArray(fields.candidates) && fields.candidates.length === 0);
        return noCandidates && typeof blockReason === 'string' && GOOGLE_PROMPT_BLOCK_REASONS.has(blockReason) ? 'model_failure' : undefined;
      }
      return candidateCompletion(fields.candidates, googleCandidate);
    }
  }
}
