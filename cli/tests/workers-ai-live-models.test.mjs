// The Workers AI live model list reaching the pickers: fetched once in the
// background, cached, and read by the TUI's /model picker.
import { strict as assert } from 'node:assert';
import process from 'node:process';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  getCuratedModels,
  getModelChoices,
  primeLiveModels,
  resetLiveModelsForTests,
} from '../model-catalog.ts';
import { PROVIDER_CONFIGS } from '../provider.ts';

const TEXT = { name: 'Text Generation' };
const LIVE_ONLY = '@cf/zz/live-only-model';
const ENV_KEYS = [
  'CLOUDFLARE_ACCOUNT_ID',
  'PUSH_CLOUDFLARE_ACCOUNT_ID',
  'CF_AI_GATEWAY_ACCOUNT_ID',
];

let originalFetch;
let savedEnv;
let fetches;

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
});
