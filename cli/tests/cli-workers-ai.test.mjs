// CLI Workers AI (`cloudflare`): the per-account REST endpoint, and routing
// through Cloudflare AI Gateway's `workers-ai` provider. Drives the real
// stream boundary (`createProviderStream`) like cli-ai-gateway.test.mjs.
import { strict as assert } from 'node:assert';
import process from 'node:process';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createProviderStream, PROVIDER_CONFIGS, resolveApiKey } from '../provider.ts';

const ENV_KEYS = [
  'CF_AI_GATEWAY_ACCOUNT_ID',
  'CF_AI_GATEWAY_SLUG',
  'CF_AI_GATEWAY_TOKEN',
  'CF_AI_GATEWAY_BYOK',
  'PUSH_CLOUDFLARE_ACCOUNT_ID',
  'CLOUDFLARE_ACCOUNT_ID',
  'PUSH_CLOUDFLARE_API_TOKEN',
  'CLOUDFLARE_API_TOKEN',
  'PUSH_CLOUDFLARE_URL',
  'PUSH_CLOUDFLARE_MODEL',
];
const CHAT_SSE = `data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' } }] })}\n\ndata: [DONE]\n\n`;
const MODEL = '@cf/qwen/qwen3-30b-a3b-fp8';

let saved;
let originalFetch;
let calls;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  originalFetch = globalThis.fetch;
  calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    return new Response(CHAT_SSE, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
  };
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

async function send(apiKey) {
  const stream = createProviderStream(PROVIDER_CONFIGS.cloudflare, apiKey);
  let text = '';
  for await (const ev of stream({
    provider: 'cloudflare',
    model: MODEL,
    messages: [{ id: '1', role: 'user', content: 'hi', timestamp: 0 }],
  })) {
    if (ev.type === 'text_delta') text += ev.text;
  }
  return text;
}

describe('CLI Workers AI', () => {
  it('calls the account REST endpoint with the API token', async () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = 'acct123';
    assert.equal(await send('cf-token'), 'ok');
    assert.equal(
      calls[0].url,
      'https://api.cloudflare.com/client/v4/accounts/acct123/ai/v1/chat/completions',
    );
    assert.equal(calls[0].headers.Authorization, 'Bearer cf-token');
    assert.equal(calls[0].body.model, MODEL);
  });

  it("prefers Push's own account var and falls back to the gateway's", () => {
    process.env.CF_AI_GATEWAY_ACCOUNT_ID = 'gateway-acct';
    assert.match(PROVIDER_CONFIGS.cloudflare.url, /\/accounts\/gateway-acct\//);
    process.env.PUSH_CLOUDFLARE_ACCOUNT_ID = 'push-acct';
    assert.match(PROVIDER_CONFIGS.cloudflare.url, /\/accounts\/push-acct\//);
  });

  it('refuses to send without an account id', () => {
    assert.throws(
      () => createProviderStream(PROVIDER_CONFIGS.cloudflare, 'cf-token'),
      /account id/,
    );
  });

  it('reads the token from CLOUDFLARE_API_TOKEN', () => {
    process.env.CLOUDFLARE_API_TOKEN = 'cf-token';
    assert.equal(resolveApiKey(PROVIDER_CONFIGS.cloudflare), 'cf-token');
  });

  it("routes through the gateway's workers-ai provider, keeping the token", async () => {
    Object.assign(process.env, {
      CF_AI_GATEWAY_ACCOUNT_ID: 'acct123',
      CF_AI_GATEWAY_SLUG: 'push-gate',
      CF_AI_GATEWAY_TOKEN: 'aig-token',
    });
    assert.equal(await send('cf-token'), 'ok');
    assert.equal(
      calls[0].url,
      'https://gateway.ai.cloudflare.com/v1/acct123/push-gate/workers-ai/v1/chat/completions',
    );
    assert.equal(calls[0].headers.Authorization, 'Bearer cf-token');
    assert.equal(calls[0].headers['cf-aig-authorization'], 'Bearer aig-token');
  });

  it('stays direct when the endpoint is set explicitly', async () => {
    Object.assign(process.env, {
      CF_AI_GATEWAY_ACCOUNT_ID: 'acct123',
      CF_AI_GATEWAY_SLUG: 'push-gate',
      PUSH_CLOUDFLARE_URL: 'https://example.test/v1/chat/completions',
    });
    await send('cf-token');
    assert.equal(calls[0].url, 'https://example.test/v1/chat/completions');
    assert.equal(calls[0].headers['cf-aig-authorization'], undefined);
  });
});
