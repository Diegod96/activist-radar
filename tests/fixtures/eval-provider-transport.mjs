// Offline fetch preload for a real eval CLI process.
import { readFileSync } from 'node:fs';

const dataset = JSON.parse(readFileSync(new URL('./eval-13d.json', import.meta.url), 'utf8'));
const campaignKey = (caseId) => dataset.cases.find((entry) => entry.caseId === caseId).campaign.campaignKey;
const rateLimited = campaignKey('board-demand-slate');
const incompleteEnvelope = campaignKey('strategic-review-demand');
const refusal = campaignKey('governance-declassify-demand');
const truncated = campaignKey('passive-boilerplate-empty');
const explicitError = campaignKey('ownership-update-empty');
const tooManyToolCalls = campaignKey('buyback-proposal');
const sentinel = 'PRIVATE_PROVIDER_SENTINEL';
const hosts = new Set(['https://api.anthropic.com', 'https://api.openai.com', 'https://generativelanguage.googleapis.com']);

// Skip the graph's 500 ms and 1 s retry backoff: no real provider is recovering. Other timers keep their delay.
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (callback, ms, ...args) => realSetTimeout(callback, ms === 500 || ms === 1000 ? 0 : ms, ...args);

function reply(origin, path, model, outcome) {
  const emptyExtraction = outcome === 'explicit-error' || outcome === 'complete';
  const text = emptyExtraction ? '{"catalysts":[]}' : `{"catalysts":"${sentinel}`;
  if (origin === 'https://api.anthropic.com') {
    const content = outcome === 'refusal' ? [] : outcome === 'incomplete' ? [{ type: 'text' }] : [{ type: 'text', text }];
    return {
      id: 'msg_test', type: 'message', role: 'assistant', model, content,
      stop_reason: outcome === 'refusal' ? 'refusal' : 'end_turn',
      usage: { input_tokens: 25, output_tokens: 10 },
    };
  }
  if (origin === 'https://api.openai.com' && path === '/v1/responses') {
    const part = outcome === 'refusal'
      ? { type: 'output_text', annotations: [], text: '{"catalysts":[]}' }
      : outcome === 'incomplete' ? { type: 'output_text', annotations: [] } : { type: 'output_text', annotations: [], text };
    return {
      id: 'resp-test', object: 'response', created_at: 1, error: null, model,
      status: outcome === 'refusal' ? 'incomplete' : 'completed',
      incomplete_details: outcome === 'refusal' ? { reason: 'content_filter' } : null,
      output: [{ id: 'msg-test', status: 'completed', type: 'message', role: 'assistant', content: [part] }],
      usage: { input_tokens: 25, output_tokens: 10, total_tokens: 35 },
    };
  }
  if (origin === 'https://api.openai.com') {
    const message = outcome === 'refusal' ? { role: 'assistant', content: null, refusal: sentinel } :
      outcome === 'incomplete' ? {} : { role: 'assistant', content: text };
    return {
      id: 'chatcmpl-test', object: 'chat.completion', created: 1, model,
      choices: [{ index: 0, message, finish_reason: 'stop' }],
      usage: { prompt_tokens: 25, completion_tokens: 10, total_tokens: 35 },
    };
  }

  if (outcome === 'refusal') return { promptFeedback: { blockReason: 'SAFETY', blockReasonMessage: sentinel } };
  const parts = [{ functionCall: { name: 'extract_13d_catalysts', args: { catalysts: emptyExtraction ? [] : sentinel } } }];
  return {
    candidates: [{ content: outcome === 'incomplete' ? {} : { role: 'model', parts }, finishReason: 'STOP', index: 0 }],
    usageMetadata: { promptTokenCount: 25, candidatesTokenCount: 10, totalTokenCount: 35 },
  };
}

function completionFixture(origin, path, model, prompt) {
  const body = reply(origin, path, model, 'complete');
  if (process.env.EVAL_TEST_COMPLETION === 'nonterminal') {
    if (origin === 'https://api.anthropic.com') body.stop_reason = null;
    else if (path === '/v1/responses') body.output[0].status = 'in_progress';
    else if (origin === 'https://api.openai.com') body.choices[0].finish_reason = null;
    else delete body.candidates[0].finishReason;
  } else if (!prompt.includes(truncated)) {
    // The terminal run uses three non-pass cases, including parseable empty outputs at the token limit.
    const limit = prompt.includes(explicitError);
    if (origin === 'https://api.anthropic.com') {
      body.stop_reason = limit ? 'max_tokens' : 'model_context_window_exceeded';
      if (!limit) body.content = [];
    } else if (path === '/v1/responses') {
      body.status = 'incomplete';
      body.incomplete_details = { reason: limit ? 'max_output_tokens' : 'content_filter' };
      if (!limit) body.output = [];
      else body.output[0].status = 'incomplete';
    } else if (origin === 'https://api.openai.com') {
      body.choices[0].finish_reason = limit ? 'length' : 'content_filter';
      if (!limit) body.choices[0].message.content = null;
    } else {
      body.candidates[0].finishReason = limit ? 'MAX_TOKENS' : prompt.includes(tooManyToolCalls) ? 'TOO_MANY_TOOL_CALLS' : 'LANGUAGE';
      if (!limit) delete body.candidates[0].content;
    }
  }
  return Response.json(body);
}

globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  const { origin, pathname } = new URL(request.url);
  if (!hosts.has(origin) || request.redirect !== 'error' || request.method !== 'POST') {
    throw new Error('Unexpected eval transport request');
  }
  const prompt = await request.text();
  const { model } = JSON.parse(prompt);
  if (model?.includes('gpt-5.2-pro') && pathname !== '/v1/responses') throw new Error('Expected the Responses API');
  if (process.env.EVAL_TEST_COMPLETION) return completionFixture(origin, pathname, model, prompt);
  if (prompt.includes(rateLimited)) {
    const error = origin === 'https://generativelanguage.googleapis.com'
      ? { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: sentinel } }
      : { type: 'error', error: { type: 'rate_limit_error', message: sentinel } };
    return Response.json(error, { status: 429 });
  }
  if (prompt.includes(truncated)) {
    return new Response(`{"data":"${sentinel}`, { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (prompt.includes(incompleteEnvelope)) return Response.json(reply(origin, pathname, model, 'incomplete'));
  if (prompt.includes(refusal)) return Response.json(reply(origin, pathname, model, 'refusal'));
  if (prompt.includes(explicitError)) {
    return Response.json({ ...reply(origin, pathname, model, 'explicit-error'), error: { code: 'server_error', message: sentinel } });
  }
  return Response.json(reply(origin, pathname, model, 'invalid-model-output'));
};
