// Offline fetch preload for a real eval CLI process.
import { readFileSync } from 'node:fs';

const dataset = JSON.parse(readFileSync(new URL('./eval-13d.json', import.meta.url), 'utf8'));
const campaignKey = (caseId) => dataset.cases.find((entry) => entry.caseId === caseId).campaign.campaignKey;
const rateLimited = campaignKey('board-demand-slate');
const truncated = campaignKey('passive-boilerplate-empty');
const sentinel = 'PRIVATE_PROVIDER_SENTINEL';
const hosts = new Set(['https://api.anthropic.com', 'https://api.openai.com', 'https://generativelanguage.googleapis.com']);

globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  const { origin } = new URL(request.url);
  if (!hosts.has(origin) || request.redirect !== 'error' || request.method !== 'POST') {
    throw new Error('Unexpected eval transport request');
  }
  const prompt = await request.text();
  const { model } = JSON.parse(prompt);
  if (prompt.includes(rateLimited)) {
    const error = origin === 'https://generativelanguage.googleapis.com'
      ? { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: sentinel } }
      : { type: 'error', error: { type: 'rate_limit_error', message: sentinel } };
    return Response.json(error, { status: 429 });
  }
  if (prompt.includes(truncated)) {
    return new Response(`{"data":"${sentinel}`, { status: 200, headers: { 'content-type': 'application/json' } });
  }

  // Valid provider envelopes containing malformed generated output.
  if (origin === 'https://api.anthropic.com') {
    return Response.json({
      id: 'msg_test', type: 'message', role: 'assistant', model,
      content: [{ type: 'text', text: `{"catalysts":"${sentinel}` }], stop_reason: 'end_turn',
      usage: { input_tokens: 25, output_tokens: 10 },
    });
  }
  if (origin === 'https://api.openai.com') {
    return Response.json({
      id: 'chatcmpl-test', object: 'chat.completion', created: 1, model,
      choices: [{ index: 0, message: { role: 'assistant', content: `{"catalysts":"${sentinel}` }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 25, completion_tokens: 10, total_tokens: 35 },
    });
  }
  return Response.json({
    candidates: [{
      content: { role: 'model', parts: [{ functionCall: { name: 'extract_13d_catalysts', args: { catalysts: sentinel } } }] },
      finishReason: 'STOP',
      index: 0,
    }],
    usageMetadata: { promptTokenCount: 25, candidatesTokenCount: 10, totalTokenCount: 35 },
  });
};
