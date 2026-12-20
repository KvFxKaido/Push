// The Workers AI live model list reaching the pickers: fetched once in the
// background, cached, and read by the TUI's /model picker, the REPL's /model
// command and the daemon's list_providers verb.
import { strict as assert } from 'node:assert';
import process from 'node:process';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { cliProviderModelSupportsNativeToolCalling } from '../native-tool-gate.ts';
import {
  LIVE_MODELS_RETRY_MS,
  getCuratedModels,
  getLiveToolCallingModels,
  getModelChoices,
  primeLiveModels,
  resetLiveModelsForTests,
} from '../model-catalog.ts';
import { PROVIDER_CONFIGS } from '../provider.ts';
import { PROTOCOL_VERSION } from '../../lib/protocol-schema.ts';

const TEXT = { name: 'Text Generation' };
const LIVE_ONLY = '@cf/zz/live-only-model';
const ENV_KEYS = [
  'PUSH_CLOUDFLARE_API_TOKEN',
  'CLOUDFLARE_API_TOKEN',
  'CLOUDFLARE_ACCOUNT_ID',
  'PUSH_CLOUDFLARE_ACCOUNT_ID',
  'CF_AI_GATEWAY_ACCOUNT_ID',
];

let originalFetch;
let savedEnv;
let fetches;

function failingFetch() {
  fetches = 0;
  globalThis.fetch = async () => {
    fetches += 1;
    return { ok: false, status: 403, json: async () => ({}) };
  };
}

function listProvidersRequest() {
  return {
    v: PROTOCOL_VERSION,
    kind: 'request',
    requestId: 'req_live_models',
    type: 'list_providers',
    sessionId: null,
    payload: {},
  };
}

async function captureStdout(run) {
  const original = process.stdout.write;
  let out = '';
  process.stdout.write = (chunk) => {
    out += String(chunk);
    return true;
  };
  try {
    await run();
  } finally {
    process.stdout.write = original;
  }
  return out;
}

function catalogFetch() {
  fetches = 0;
  globalThis.fetch = async () => {
    fetches += 1;
    return {
      ok: true,
      status: 200,
      json: async () => ({ success: true, result: [{ name: LIVE_ONLY, task: TEXT }] }),
    };
  };
}

beforeEach(() => {
  originalFetch = globalThis.fetch;
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.CLOUDFLARE_ACCOUNT_ID = 'acct123';
  resetLiveModelsForTests();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  resetLiveModelsForTests();
});

describe('Workers AI live model list', () => {
  it('serves the curated list until the live one has been fetched, then the live one', async () => {
    catalogFetch();
    assert.deepEqual(getModelChoices('cloudflare'), getCuratedModels('cloudflare'));
    await primeLiveModels(PROVIDER_CONFIGS.cloudflare, 'cf-token');
    assert.deepEqual(getModelChoices('cloudflare'), [LIVE_ONLY]);
  });

  it('fetches once, even when primed concurrently or again later', async () => {
    catalogFetch();
    await Promise.all([
      primeLiveModels(PROVIDER_CONFIGS.cloudflare, 'cf-token'),
      primeLiveModels(PROVIDER_CONFIGS.cloudflare, 'cf-token'),
    ]);
    await primeLiveModels(PROVIDER_CONFIGS.cloudflare, 'cf-token');
    assert.equal(fetches, 1);
  });

  it('keeps the curated list when the fetch fails', async () => {
    globalThis.fetch = async () => ({ ok: false, status: 403, json: async () => ({}) });
    await primeLiveModels(PROVIDER_CONFIGS.cloudflare, 'cf-token');
    assert.deepEqual(getModelChoices('cloudflare'), getCuratedModels('cloudflare'));
  });

  it('waits out the retry window after a failed fetch instead of refetching', async () => {
    failingFetch();
    const start = 1_000_000;
    await primeLiveModels(PROVIDER_CONFIGS.cloudflare, 'cf-token', { now: start });
    await primeLiveModels(PROVIDER_CONFIGS.cloudflare, 'cf-token', { now: start + 1_000 });
    assert.equal(fetches, 1);

    catalogFetch();
    await primeLiveModels(PROVIDER_CONFIGS.cloudflare, 'cf-token', {
      now: start + LIVE_MODELS_RETRY_MS - 1,
    });
    assert.equal(fetches, 0);
    await primeLiveModels(PROVIDER_CONFIGS.cloudflare, 'cf-token', {
      now: start + LIVE_MODELS_RETRY_MS,
    });
    assert.equal(fetches, 1);
    assert.deepEqual(getModelChoices('cloudflare'), [LIVE_ONLY]);
  });

  it('does not fetch for providers without a live list', async () => {
    catalogFetch();
    await primeLiveModels(PROVIDER_CONFIGS.anthropic, 'key');
    assert.equal(fetches, 0);
    assert.deepEqual(getModelChoices('anthropic'), getCuratedModels('anthropic'));
  });

  it('shows the live list in the TUI /model picker', async () => {
    catalogFetch();
    const { createSilveryController } = await import('../silvery/controller.ts');
    const state = {
      sessionId: 'sess_live_models',
      messages: [{ role: 'system', content: 'system' }],
      eventSeq: 0,
      updatedAt: Date.now(),
      cwd: '/repo',
      provider: 'cloudflare',
      model: '@cf/zai-org/glm-5.3',
      rounds: 0,
      sessionName: '',
      workingMemory: {},
      mode: 'tui',
    };
    const controller = await createSilveryController(
      { sessionId: state.sessionId },
      {
        loadConfig: async () => ({ safeExecPatterns: [] }),
        saveConfig: async () => '/tmp/push-config.json',
        useDaemon: false,
        initSession: async () => state,
        gitStatus: async () => ({ branch: 'main', dirty: 0, ahead: 0, behind: 0 }),
        saveState: async () => undefined,
        appendEvent: async () => undefined,
        resolveKey: () => 'cf-token',
      },
    );
    // The controller started the fetch; priming again joins it.
    await primeLiveModels(PROVIDER_CONFIGS.cloudflare, 'cf-token');
    assert.equal(fetches, 1);

    await controller.submit('/model');
    const picker = controller.getSnapshot().picker;
    assert.equal(picker?.kind, 'model');
    assert.deepEqual(
      picker.options.map((option) => option.id),
      [LIVE_ONLY],
    );
  });

  it('lists the live models in the REPL /model command', async () => {
    catalogFetch();
    await primeLiveModels(PROVIDER_CONFIGS.cloudflare, 'cf-token');
    const { handleModelCommand } = await import('../cli.ts');
    const out = await captureStdout(() =>
      handleModelCommand(
        null,
        { providerConfig: PROVIDER_CONFIGS.cloudflare },
        { model: LIVE_ONLY },
        {},
      ),
    );
    assert.match(out, new RegExp(`1\\. ${LIVE_ONLY}`));
    assert.ok(!out.includes(getCuratedModels('cloudflare')[0]));
  });

  it('returns the live models from the daemon list_providers verb', async () => {
    catalogFetch();
    process.env.PUSH_CLOUDFLARE_API_TOKEN = 'cf-token';
    const { handleRequest } = await import('../pushd.ts');
    const res = await handleRequest(listProvidersRequest(), () => {});
    assert.equal(res.ok, true, `expected ok, got ${JSON.stringify(res.error)}`);
    const cloudflare = res.payload.providers.find((p) => p.id === 'cloudflare');
    assert.deepEqual(cloudflare.models, [LIVE_ONLY]);
    assert.equal(fetches, 1);
  });

  it('asks the catalog once across daemon list_providers calls when it fails', async () => {
    failingFetch();
    process.env.PUSH_CLOUDFLARE_API_TOKEN = 'cf-token';
    const { handleRequest } = await import('../pushd.ts');
    await handleRequest(listProvidersRequest(), () => {});
    const res = await handleRequest(listProvidersRequest(), () => {});
    const cloudflare = res.payload.providers.find((p) => p.id === 'cloudflare');
    assert.deepEqual(cloudflare.models, [...getCuratedModels('cloudflare')]);
    assert.equal(fetches, 1);
  });

  it('sends native tools only to models the catalog marks with function_calling', async () => {
    const DEEPSEEK = '@cf/deepseek-ai/deepseek-v4.1-flash-1214';
    const PLAIN = '@cf/qwen/qwen2.5-coder-32b-instruct';
    // Until the catalog arrives, Workers AI stays a known denial (no name-based guess).
    assert.equal(cliProviderModelSupportsNativeToolCalling('cloudflare', DEEPSEEK), false);

    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        result: [
          {
            name: DEEPSEEK,
            task: TEXT,
            properties: [{ property_id: 'function_calling', value: 'true' }],
          },
          { name: PLAIN, task: TEXT },
        ],
      }),
    });
    await primeLiveModels(PROVIDER_CONFIGS.cloudflare, 'cf-token');

    assert.deepEqual([...getLiveToolCallingModels('cloudflare')], [DEEPSEEK]);
    assert.equal(cliProviderModelSupportsNativeToolCalling('cloudflare', DEEPSEEK), true);
    assert.equal(cliProviderModelSupportsNativeToolCalling('cloudflare', PLAIN), false);
  });
});
