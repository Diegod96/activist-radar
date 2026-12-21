/**
 * Real LangChain adapters (ChatAnthropic, ChatOpenAI, ChatGoogle) driven by a mocked `fetch`
 * returning realistic provider HTTP envelopes. No network, no real keys.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HumanMessage, SystemMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { parsePinnedAiProfile } from '../../src/ai/config.ts';
import { runCampaignExtraction } from '../../src/ai/graph.ts';
import { EXTRACTION_TOOL_NAME, createChatModel, createLangChainExtractor } from '../../src/ai/providers.ts';
import { Thesis13DStrictSchema, Thesis13DWireSchema } from '../../src/ai/schemas.ts';
import { VALID_OUTPUT, campaignInput, makeTempDir, sidecarFiles } from './fixtures.ts';

const API_KEY = 'test-key-not-real';

interface RecordedCall {
  url: string;
  method: string;
  headers: Headers;
  body: Record<string, unknown>;
}

/** A fetch stub that records each request and answers with `respond(call, index)`. */
function mockFetch(respond: (call: RecordedCall, index: number) => Response) {
  const calls: RecordedCall[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const text = await request.clone().text();
    const call: RecordedCall = {
      url: request.url,
      method: request.method,
      headers: request.headers,
      body: text ? (JSON.parse(text) as Record<string, unknown>) : {},
    };
    calls.push(call);
    return respond(call, calls.length - 1);
  }) as typeof globalThis.fetch;
  return { calls, fetch: fetchImpl };
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'request-id': 'req_test', 'x-request-id': 'req_test', ...headers },
  });
}

const messages = [new SystemMessage('Extract catalysts.'), new HumanMessage('[p] text')];

// --- Provider envelopes --------------------------------------------------------

function anthropicMessage(model: string, content: unknown[], stopReason: string) {
  return {
    id: 'msg_01Test',
    type: 'message',
    role: 'assistant',
    model,
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: { input_tokens: 812, output_tokens: 143 },
  };
}

function openAiCompletion(model: string, message: Record<string, unknown>, finishReason: string) {
  return {
    id: 'chatcmpl-test',
    object: 'chat.completion',
    created: 1_765_000_000,
    model,
    choices: [{ index: 0, message: { role: 'assistant', refusal: null, ...message }, logprobs: null, finish_reason: finishReason }],
    usage: { prompt_tokens: 812, completion_tokens: 143, total_tokens: 955 },
    system_fingerprint: 'fp_test',
  };
}

function geminiResponse(parts: unknown[], finishReason = 'STOP') {
  return {
    candidates: [{ content: { role: 'model', parts }, finishReason, index: 0 }],
    usageMetadata: { promptTokenCount: 812, candidatesTokenCount: 143, totalTokenCount: 955 },
    modelVersion: 'gemini-2.5-pro-002',
    responseId: 'resp_test',
  };
}

const anthropic429 = () =>
  json({ type: 'error', error: { type: 'rate_limit_error', message: 'Number of request tokens has exceeded your rate limit.' } }, 429, {
    'retry-after': '0',
  });
const openAi429 = () =>
  json({ error: { message: 'Rate limit reached', type: 'requests', param: null, code: 'rate_limit_exceeded' } }, 429, {
    'retry-after': '0',
  });
const anthropic401 = () =>
  json({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }, 401);
const openAi400 = () =>
  json({ error: { message: 'Invalid request payload', type: 'invalid_request_error', param: null, code: 'invalid_request' } }, 400);

// --- Tests --------------------------------------------------------------------

describe('ChatAnthropic (real adapter, mocked fetch)', () => {
  it('claude-sonnet-5-5: native jsonSchema output_config.format, no temperature', async () => {
    const profile = parsePinnedAiProfile('anthropic:claude-sonnet-5-5-20260929');
    const stub = mockFetch(() =>
      json(anthropicMessage(profile.modelId, [{ type: 'text', text: JSON.stringify(VALID_OUTPUT) }], 'end_turn')),
    );
    const extract = createLangChainExtractor(profile, { apiKey: API_KEY, fetch: stub.fetch });
    const result = await extract({ system: 'Extract catalysts.', user: '[p] text', profile });

    expect(result).toEqual({ parsedOutput: VALID_OUTPUT, refusalReason: null });
    expect(Thesis13DStrictSchema.safeParse(result.parsedOutput).success).toBe(true);
    expect(stub.calls).toHaveLength(1);
    const [call] = stub.calls;
    expect(call!.url).toBe('https://api.anthropic.com/v1/messages');
    // The bundled Anthropic SDK sends the key as a bearer token; older versions used x-api-key.
    expect(`${call!.headers.get('x-api-key')} ${call!.headers.get('authorization')}`).toContain(API_KEY);
    expect(call!.headers.get('x-stainless-retry-count')).toBe('0');
    expect(call!.body.model).toBe('claude-sonnet-5-5-20260929');
    expect(call!.body).not.toHaveProperty('temperature');
    expect(call!.body).toHaveProperty('output_config.format.type', 'json_schema');
    expect(call!.body).not.toHaveProperty('tools');
  });

  it('claude-3-5-sonnet: functionCalling tool_use response with temperature 0', async () => {
    const profile = parsePinnedAiProfile('anthropic:claude-3-5-sonnet-20241022');
    const stub = mockFetch(() =>
      json(
        anthropicMessage(
          profile.modelId,
          [{ type: 'tool_use', id: 'toolu_01', name: EXTRACTION_TOOL_NAME, input: VALID_OUTPUT }],
          'tool_use',
        ),
      ),
    );
    const extract = createLangChainExtractor(profile, { apiKey: API_KEY, fetch: stub.fetch });
    const result = await extract({ system: 'Extract catalysts.', user: '[p] text', profile });

    expect(result).toEqual({ parsedOutput: VALID_OUTPUT, refusalReason: null });
    const body = stub.calls[0]!.body;
    expect(body.temperature).toBe(0);
    expect(body.tool_choice).toEqual({ type: 'tool', name: EXTRACTION_TOOL_NAME });
    expect((body.tools as Array<{ name: string }>)[0]!.name).toBe(EXTRACTION_TOOL_NAME);
  });

  it('bindTools puts parsed args in tool_calls[0].args', async () => {
    const profile = parsePinnedAiProfile('anthropic:claude-3-5-sonnet-20241022');
    const stub = mockFetch(() =>
      json(
        anthropicMessage(
          profile.modelId,
          [{ type: 'tool_use', id: 'toolu_01', name: EXTRACTION_TOOL_NAME, input: VALID_OUTPUT }],
          'tool_use',
        ),
      ),
    );
    const model = createChatModel(profile, { apiKey: API_KEY, fetch: stub.fetch });
    const bound = model.bindTools!(
      [{ name: EXTRACTION_TOOL_NAME, description: 'Extract catalysts', schema: Thesis13DWireSchema }],
      { tool_choice: EXTRACTION_TOOL_NAME },
    );
    const message = await bound.invoke(messages);
    expect(Thesis13DStrictSchema.safeParse(message.tool_calls?.[0]?.args).success).toBe(true);
  });

  it('stop_reason "refusal" is a refusal, not an empty extraction', async () => {
    const profile = parsePinnedAiProfile('anthropic:claude-sonnet-5-5-20260929');
    const stub = mockFetch(() =>
      json(anthropicMessage(profile.modelId, [{ type: 'text', text: "I can't help with that request." }], 'refusal')),
    );
    const extract = createLangChainExtractor(profile, { apiKey: API_KEY, fetch: stub.fetch });
    const result = await extract({ system: 'Extract catalysts.', user: '[p] text', profile });
    expect(result.parsedOutput).toBeNull();
    expect(result.refusalReason).toMatch(/refusal/i);
  });

  it('a text-only reply without a tool call is reported, not coerced to empty', async () => {
    const profile = parsePinnedAiProfile('anthropic:claude-3-5-sonnet-20241022');
    const stub = mockFetch(() =>
      json(anthropicMessage(profile.modelId, [{ type: 'text', text: 'There are no catalysts here.' }], 'end_turn')),
    );
    const extract = createLangChainExtractor(profile, { apiKey: API_KEY, fetch: stub.fetch });
    const result = await extract({ system: 'Extract catalysts.', user: '[p] text', profile });
    expect(result.parsedOutput).toBeNull();
    expect(result.refusalReason).toContain('no extract_13d_catalysts tool call');
  });
});

describe('ChatOpenAI (real adapter, mocked fetch)', () => {
  const profile = parsePinnedAiProfile('openai:gpt-5.2-2026-08-01');

  it('jsonSchema structured output via /v1/chat/completions', async () => {
    const stub = mockFetch(() =>
      json(openAiCompletion(profile.modelId, { content: JSON.stringify(VALID_OUTPUT) }, 'stop')),
    );
    const extract = createLangChainExtractor(profile, { apiKey: API_KEY, fetch: stub.fetch });
    const result = await extract({ system: 'Extract catalysts.', user: '[p] text', profile });

    expect(result).toEqual({ parsedOutput: VALID_OUTPUT, refusalReason: null });
    const [call] = stub.calls;
    expect(call!.url).toBe('https://api.openai.com/v1/chat/completions');
    expect(call!.headers.get('authorization')).toBe(`Bearer ${API_KEY}`);
    expect(call!.body).toHaveProperty('response_format.type', 'json_schema');
    expect(call!.body).toHaveProperty('response_format.json_schema.name', EXTRACTION_TOOL_NAME);
    expect(call!.body).toHaveProperty('response_format.json_schema.strict', true);
    expect(call!.body.temperature).toBe(0);
  });

  it('functionCalling structured output and bindTools', async () => {
    const fcProfile = parsePinnedAiProfile('openai:gpt-5.2-2026-08-01', { structuredOutputMethod: 'functionCalling' });
    const toolCallResponse = () =>
      json(
        openAiCompletion(
          fcProfile.modelId,
          {
            content: null,
            tool_calls: [
              { id: 'call_1', type: 'function', function: { name: EXTRACTION_TOOL_NAME, arguments: JSON.stringify(VALID_OUTPUT) } },
            ],
          },
          'tool_calls',
        ),
      );
    const stub = mockFetch(toolCallResponse);
    const extract = createLangChainExtractor(fcProfile, { apiKey: API_KEY, fetch: stub.fetch });
    expect(await extract({ system: 's', user: 'u', profile: fcProfile })).toEqual({ parsedOutput: VALID_OUTPUT, refusalReason: null });
    expect((stub.calls[0]!.body.tools as Array<{ function: { name: string } }>)[0]!.function.name).toBe(EXTRACTION_TOOL_NAME);

    const model = createChatModel(fcProfile, { apiKey: API_KEY, fetch: mockFetch(toolCallResponse).fetch });
    const bound = model.bindTools!(
      [{ name: EXTRACTION_TOOL_NAME, description: 'Extract catalysts', schema: Thesis13DWireSchema }],
      { tool_choice: EXTRACTION_TOOL_NAME },
    );
    const message = await bound.invoke(messages);
    expect(Thesis13DStrictSchema.safeParse(message.tool_calls?.[0]?.args).success).toBe(true);
  });

  it('message.refusal is a refusal, not an empty extraction', async () => {
    const stub = mockFetch(() =>
      json(openAiCompletion(profile.modelId, { content: null, refusal: "I'm sorry, I can't assist with that." }, 'stop')),
    );
    const extract = createLangChainExtractor(profile, { apiKey: API_KEY, fetch: stub.fetch });
    const result = await extract({ system: 's', user: 'u', profile });
    expect(result.parsedOutput).toBeNull();
    expect(result.refusalReason).toMatch(/can't assist/);
  });
});

describe('ChatGoogle (real adapter, mocked fetch)', () => {
  const profile = parsePinnedAiProfile('google:gemini-2.5-pro-002');

  it('functionCalling generateContent response', async () => {
    const stub = mockFetch(() => json(geminiResponse([{ functionCall: { name: EXTRACTION_TOOL_NAME, args: VALID_OUTPUT } }])));
    const extract = createLangChainExtractor(profile, { apiKey: API_KEY, fetch: stub.fetch, maxOutputTokens: 4096 });
    const result = await extract({ system: 'Extract catalysts.', user: '[p] text', profile });

    expect(result).toEqual({ parsedOutput: VALID_OUTPUT, refusalReason: null });
    expect(Thesis13DStrictSchema.safeParse(result.parsedOutput).success).toBe(true);
    const [call] = stub.calls;
    expect(call!.url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro-002:generateContent');
    expect(call!.headers.get('x-goog-api-key')).toBe(API_KEY);
    expect(call!.body).toHaveProperty('generationConfig.temperature', 0);
    expect(call!.body).toHaveProperty('generationConfig.maxOutputTokens', 4096);
    expect(JSON.stringify(call!.body.tools)).toContain(EXTRACTION_TOOL_NAME);
  });

  it('bindTools puts parsed args in tool_calls[0].args', async () => {
    const stub = mockFetch(() => json(geminiResponse([{ functionCall: { name: EXTRACTION_TOOL_NAME, args: VALID_OUTPUT } }])));
    const model = createChatModel(profile, { apiKey: API_KEY, fetch: stub.fetch });
    const bound = model.bindTools!(
      [{ name: EXTRACTION_TOOL_NAME, description: 'Extract catalysts', schema: Thesis13DWireSchema }],
      { tool_choice: EXTRACTION_TOOL_NAME },
    );
    const message = await bound.invoke(messages);
    expect(Thesis13DStrictSchema.safeParse(message.tool_calls?.[0]?.args).success).toBe(true);
  });
});

describe('persistent HTTP 429 through real adapters inside the 7-node graph', () => {
  let cacheDir: string;
  let cleanup: () => Promise<void>;
  beforeEach(async () => {
    ({ dir: cacheDir, cleanup } = await makeTempDir());
  });
  afterEach(async () => {
    await cleanup();
  });

  it.each([
    ['ChatAnthropic', 'anthropic:claude-sonnet-5-5-20260929', anthropic429],
    ['ChatOpenAI', 'openai:gpt-5.2-2026-08-01', openAi429],
  ] as const)('%s: exactly 3 HTTP calls (no stacked SDK retries), throws, zero sidecars', async (_name, profileId, respond) => {
    const stub = mockFetch(respond);
    const run = runCampaignExtraction(campaignInput(), {
      profile: parsePinnedAiProfile(profileId),
      cacheDir,
      apiKey: API_KEY,
      fetch: stub.fetch,
      checkpointer: new MemorySaver(),
      retryInitialIntervalMs: 1,
      retryJitter: false,
    });
    const error = await run.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(stub.calls).toHaveLength(3);
    expect(await sidecarFiles(cacheDir)).toEqual([]);
  });

  it.each([
    ['ChatAnthropic 401', 'anthropic:claude-sonnet-5-5-20260929', anthropic401],
    ['ChatOpenAI 400', 'openai:gpt-5.2-2026-08-01', openAi400],
  ] as const)('%s: permanent 4xx throws after 1 HTTP call and writes zero sidecars', async (_name, profileId, respond) => {
    const stub = mockFetch(respond);
    const run = runCampaignExtraction(campaignInput(), {
      profile: parsePinnedAiProfile(profileId),
      cacheDir,
      apiKey: API_KEY,
      fetch: stub.fetch,
      checkpointer: new MemorySaver(),
      retryInitialIntervalMs: 1,
      retryJitter: false,
    });
    const error = await run.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(stub.calls).toHaveLength(1);
    expect(await sidecarFiles(cacheDir)).toEqual([]);
  });
});
