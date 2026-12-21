/**
 * Provider adapters for thesis extraction. Every LangChain chat model is built with
 * `maxRetries: 0` so SDK/LangChain retries never stack with the LangGraph node `retryPolicy`,
 * which is the single owner of transient-error retries.
 */
import { ChatAnthropic } from '@langchain/anthropic';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { type BaseMessage, HumanMessage, SystemMessage } from '@langchain/core/messages';
import { ChatGoogle } from '@langchain/google';
import { ChatOpenAI } from '@langchain/openai';
import { InvalidAiProfileError, type PinnedAiProfile } from '../shared/ai-profile.ts';
import { resolveProviderApiKey } from './config.ts';
import { Thesis13DWireSchema } from './schemas.ts';

export const EXTRACTION_TOOL_NAME = 'extract_13d_catalysts';

// ---------------------------------------------------------------------------
// Transient error classification
// ---------------------------------------------------------------------------

const TRANSIENT_HTTP_STATUSES: ReadonlySet<number> = new Set([408, 429, 500, 502, 503, 504, 529]);
const TRANSIENT_ERROR_IDS: ReadonlySet<string> = new Set([
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'AbortError',
  'TimeoutError',
  'APIConnectionError',
  'APIConnectionTimeoutError',
  'RateLimitError',
  'InternalServerError',
  'InvalidProviderEnvelopeError',
]);
/** Errors that are never worth retrying even if they carry a transient-looking name or code. */
const PERMANENT_ERROR_NAMES: ReadonlySet<string> = new Set([
  'CorruptCacheError',
  'InvalidAiProfileError',
  'ZodError',
  'OutputParserException',
  'SyntaxError',
]);

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

function numericStatus(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (typeof value === 'string' && /^\d{3}$/.test(value)) return Number(value);
  return null;
}

/** HTTP status from SDK, fetch, LangChain and wrapped error shapes (searches `cause` chains). */
export function extractHttpStatus(error: unknown, depth = 0): number | null {
  const record = asRecord(error);
  if (!record || depth > 4) return null;
  const response = asRecord(record.response);
  const candidates = [record.status, record.statusCode, response?.status, response?.statusCode];
  for (const candidate of candidates) {
    const status = numericStatus(candidate);
    if (status !== null) return status;
  }
  return extractHttpStatus(record.cause, depth + 1);
}

function errorIds(error: unknown, depth = 0): string[] {
  const record = asRecord(error);
  if (!record || depth > 4) return [];
  const ids = [record.name, record.code, record.errno, record.constructor === Object ? undefined : (record.constructor as { name?: unknown } | undefined)?.name]
    .filter((v): v is string => typeof v === 'string');
  return [...ids, ...errorIds(record.cause, depth + 1)];
}

/**
 * True only for retryable failures: HTTP 408/429/5xx-transient/529 and network or timeout errors.
 * False for permanent 4xx, cache corruption, invalid profiles and schema/parsing errors.
 */
export function isTransientHttpError(error: unknown): boolean {
  if (error instanceof InvalidAiProfileError) return false;
  const record = asRecord(error);
  if (!record) return false;
  if (typeof record.name === 'string' && PERMANENT_ERROR_NAMES.has(record.name)) return false;
  const status = extractHttpStatus(error);
  if (status !== null) return TRANSIENT_HTTP_STATUSES.has(status);
  return errorIds(error).some((id) => TRANSIENT_ERROR_IDS.has(id));
}

// ---------------------------------------------------------------------------
// Chat model construction
// ---------------------------------------------------------------------------

export interface ChatModelOptions {
  apiKey?: string;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof globalThis.fetch;
  /** Optional output budget for evaluation; production extraction keeps provider defaults. */
  maxOutputTokens?: number;
  quiet?: boolean;
}

/** Google's client contract: the injected fetch must add the API key header itself. */
function googleApiClient(apiKey: string, fetchImpl: typeof globalThis.fetch) {
  return {
    hasApiKey: () => true,
    getProjectId: async () => '',
    fetch: async (request: Request): Promise<Response> => {
      request.headers.set('x-goog-api-key', apiKey);
      return fetchImpl(request);
    },
  };
}

/** Builds the provider's LangChain chat model with retries disabled and temperature only when pinned. */
export function createChatModel(profile: PinnedAiProfile, options: ChatModelOptions = {}): BaseChatModel {
  const apiKey = resolveProviderApiKey(profile.provider, options.env ?? process.env, options.apiKey);
  const { temperature } = profile.generationParams;
  const temperatureParam = temperature !== undefined ? { temperature } : {};
  const { maxOutputTokens } = options;
  const sdkOptions = { fetch: options.fetch, logLevel: options.quiet ? ('off' as const) : undefined };
  switch (profile.provider) {
    case 'anthropic':
      return new ChatAnthropic({
        model: profile.modelId,
        apiKey,
        maxRetries: 0,
        maxTokens: maxOutputTokens,
        ...temperatureParam,
        clientOptions: sdkOptions,
      });
    case 'openai':
      return new ChatOpenAI({
        model: profile.modelId,
        apiKey,
        maxRetries: 0,
        maxTokens: maxOutputTokens,
        ...temperatureParam,
        configuration: sdkOptions,
      });
    case 'google':
      return new ChatGoogle({
        model: profile.modelId,
        apiKey,
        maxRetries: 0,
        maxOutputTokens,
        ...temperatureParam,
        apiClient: options.fetch ? googleApiClient(apiKey, options.fetch) : undefined,
      });
  }
}

// ---------------------------------------------------------------------------
// Structured extraction invoker
// ---------------------------------------------------------------------------

export interface ModelExtractionResult {
  parsedOutput: unknown;
  refusalReason: string | null;
}

export type ExtractionModelInvoker = (args: {
  system: string;
  user: string;
  profile: PinnedAiProfile;
}) => Promise<ModelExtractionResult>;

const REFUSAL_FINISH_REASONS: ReadonlySet<string> = new Set([
  'content_filter',
  'refusal',
  'SAFETY',
  'RECITATION',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
]);

function errorMessage(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}

function messageText(message: unknown): string {
  const content = asRecord(message)?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part: unknown) => {
      if (typeof part === 'string') return part;
      const block = asRecord(part);
      return block?.type === 'text' && typeof block.text === 'string' ? block.text : '';
    })
    .join('');
}

/** Returns a refusal / missing-output reason from the raw provider message, or null. */
export function detectRefusal(raw: unknown, method: PinnedAiProfile['structuredOutputMethod']): string | null {
  const message = asRecord(raw);
  if (!message) return null;
  const kwargs = asRecord(message.additional_kwargs);
  if (typeof kwargs?.refusal === 'string' && kwargs.refusal !== '') return `refusal: ${kwargs.refusal}`;

  const metadata = asRecord(message.response_metadata);
  for (const key of ['stop_reason', 'finish_reason', 'finishReason', 'normalized_finish_reason']) {
    const reason = metadata?.[key];
    if (typeof reason === 'string' && REFUSAL_FINISH_REASONS.has(reason)) {
      const text = messageText(raw).trim();
      return `${key}=${reason}${text ? `: ${text.slice(0, 500)}` : ''}`;
    }
  }

  try {
    const blocks = (raw as { contentBlocks?: ReadonlyArray<{ type?: string; refusal?: unknown }> }).contentBlocks;
    const refusal = blocks?.find((block) => block.type === 'refusal');
    if (refusal) return `refusal: ${typeof refusal.refusal === 'string' ? refusal.refusal : 'content refusal block'}`;
  } catch {
    // A content-block translator error is not a refusal.
  }

  if (method === 'functionCalling') {
    const toolCalls = message.tool_calls;
    if (!Array.isArray(toolCalls) || toolCalls.length === 0) {
      const text = messageText(raw).trim();
      return `Model returned no ${EXTRACTION_TOOL_NAME} tool call${text ? `: ${text.slice(0, 500)}` : ''}`;
    }
  }
  return null;
}

interface StructuredRawResult {
  raw: BaseMessage;
  parsed: unknown;
  parsingError?: unknown;
}

const MODEL_OUTPUT_ERROR_NAMES: ReadonlySet<string> = new Set([
  'PromptBlockedError',
  'NoCandidatesError',
  'ContentFilterFinishReasonError',
  'LengthFinishReasonError',
  'MalformedOutputError',
  'OutputParserException',
  'ZodError',
  'SyntaxError',
]);

function isModelOutputError(error: unknown): boolean {
  if (extractHttpStatus(error) !== null || isTransientHttpError(error)) return false;
  return errorIds(error).some((id) => MODEL_OUTPUT_ERROR_NAMES.has(id));
}

/**
 * Wraps a real LangChain chat model in `withStructuredOutput(Thesis13DWireSchema, includeRaw)`.
 * All HTTP/API/transport errors are rethrown (transient ones retry via the graph's retryPolicy;
 * permanent 4xx fail fast without poisoning the cache). Only explicit refusal, truncation, missing
 * tool call and output-parse failures become `{ parsedOutput: null, refusalReason }`.
 */
export function createLangChainExtractor(profile: PinnedAiProfile, options: ChatModelOptions = {}): ExtractionModelInvoker {
  const model = createChatModel(profile, options);
  const method = profile.structuredOutputMethod;
  const structured = model.withStructuredOutput(Thesis13DWireSchema, {
    name: EXTRACTION_TOOL_NAME,
    method,
    includeRaw: true,
  });

  return async ({ system, user }) => {
    let result: StructuredRawResult;
    try {
      result = (await structured.invoke([new SystemMessage(system), new HumanMessage(user)])) as StructuredRawResult;
    } catch (error) {
      if (isModelOutputError(error)) return { parsedOutput: null, refusalReason: errorMessage(error) };
      throw error;
    }

    const refusalReason = detectRefusal(result.raw, method);
    if (refusalReason !== null) return { parsedOutput: null, refusalReason };
    if (result.parsed === null || result.parsed === undefined) {
      return {
        parsedOutput: null,
        refusalReason: result.parsingError
          ? errorMessage(result.parsingError)
          : 'Model returned no structured tool call or JSON payload',
      };
    }
    return { parsedOutput: result.parsed, refusalReason: null };
  };
}
