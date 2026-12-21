// The Workers AI live model list reaching the pickers: fetched once in the
// background, cached, and read by the TUI's /model picker, the REPL's /model
// command and the daemon's list_providers verb.
import { strict as assert } from 'node:assert';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { runAssistantTurn } from '../engine.ts';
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
import { makeSessionId } from '../session-store.ts';
import { PROTOCOL_VERSION } from '../../lib/protocol-schema.ts';

const TEXT = { name: 'Text Generation' };
const LIVE_ONLY = '@cf/zz/live-only-model';
const DEEPSEEK = '@cf/deepseek-ai/deepseek-v4.1-flash-1214';
const ENV_KEYS = [
  'PUSH_SESSION_DIR',
  'PUSH_MEMORY_DIR',
  'PUSH_TASK_LEDGER_DIR',
  'PUSH_PROVIDER_FAILOVER',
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

  it('aborts a prime that names no timeout after five seconds', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      let aborted = false;
      globalThis.fetch = (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            aborted = true;
            reject(new Error('aborted'));
          });
        });
      const pending = primeLiveModels(PROVIDER_CONFIGS.cloudflare, 'cf-token');
      // Let fetchModels reach its fetch call and arm the timer.
      await new Promise((resolve) => setImmediate(resolve));
      mock.timers.tick(4_999);
      assert.equal(aborted, false);
      mock.timers.tick(1);
      assert.equal(aborted, true, 'still waiting on the 10s fetch default');
      await pending;
    } finally {
      mock.timers.reset();
    }
  });
});

// The interactive surfaces (REPL, inline TUI) prime the catalog in the
// background, so a fast first message used to pick its tool protocol before
// the catalog said whether the model takes native tools. These drive the real
// `runAssistantTurn`, the dispatcher every surface shares.
describe('Workers AI catalog wait before a turn', () => {
  let tmpDir;
  let catalogFetches;
  let completionRequests;

  function deferred() {
    let resolve;
    const promise = new Promise((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  function catalogResponse() {
    return {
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
        ],
      }),
    };
  }

  function completionResponse() {
    const chunk = { choices: [{ delta: { content: 'Hello.' }, finish_reason: 'stop' }] };
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    });
  }

  /** Route the catalog and chat endpoints apart; `catalog` answers the catalog fetch. */
  function routeFetch(catalog) {
    catalogFetches = [];
    completionRequests = [];
    globalThis.fetch = async (url, init) => {
      if (String(url).includes('/ai/models/search')) {
        catalogFetches.push(init);
        return catalog(init);
      }
      completionRequests.push(JSON.parse(init.body));
      return completionResponse();
    };
  }

  function makeState() {
    return {
      sessionId: makeSessionId(),
      createdAt: 1_712_345_600_000,
      updatedAt: 1_712_345_600_000,
      provider: 'cloudflare',
      model: DEEPSEEK,
      cwd: tmpDir,
      rounds: 0,
      eventSeq: 0,
      sessionName: 'Catalog wait test',
      messages: [
        { role: 'system', content: 'You are a helpful assistant.' },
        { role: 'user', content: 'Say hello.' },
      ],
    };
  }

  const turn = (options = {}) =>
    runAssistantTurn(makeState(), PROVIDER_CONFIGS.cloudflare, 'cf-token', 'Say hello.', 5, {
      emit: () => {},
      ...options,
    });

  const tick = () => new Promise((resolve) => setImmediate(resolve));

  /** Resolve as soon as a model request is seen, or after `ms` if none is. */
  async function waitForCompletionRequest(ms) {
    const deadline = Date.now() + ms;
    while (completionRequests.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'push-catalog-wait-'));
    process.env.PUSH_SESSION_DIR = path.join(tmpDir, 'sessions');
    process.env.PUSH_MEMORY_DIR = path.join(tmpDir, 'memory');
    process.env.PUSH_TASK_LEDGER_DIR = path.join(tmpDir, 'task-ledgers');
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('holds the first turn for a background prime, then sends native tools', async () => {
    const catalog = deferred();
    routeFetch(() => catalog.promise);
    // The REPL and inline TUI start the prime like this and move on.
    const background = primeLiveModels(PROVIDER_CONFIGS.cloudflare, 'cf-token');
    assert.equal(cliProviderModelSupportsNativeToolCalling('cloudflare', DEEPSEEK), false);

    const running = turn();
    // A turn that does not wait reaches the model well inside this window. The
    // window can only hide a missing wait on a slow machine, never invent one.
    await waitForCompletionRequest(750);
    assert.equal(completionRequests.length, 0, 'the turn went out before the catalog arrived');

    catalog.resolve(catalogResponse());
    await background;
    const result = await running;

    assert.equal(result.outcome, 'success');
    assert.equal(catalogFetches.length, 1, 'the turn started its own catalog fetch');
    assert.ok((completionRequests[0].tools ?? []).length > 0, 'no native tool schemas sent');
    assert.ok(
      !JSON.stringify(completionRequests[0].messages).includes('Available tools:'),
      'prose tool catalog still sent alongside native schemas',
    );
  });

  it('fetches the catalog itself when nothing primed it, and only once across turns', async () => {
    routeFetch(() => catalogResponse());
    await turn();
    await turn();
    assert.equal(catalogFetches.length, 1);
    assert.equal(completionRequests.length, 2);
    assert.ok((completionRequests[0].tools ?? []).length > 0, 'no native tool schemas sent');
  });

  it('falls back to the text protocol when the catalog fails, without refetching', async () => {
    routeFetch(() => ({ ok: false, status: 403, json: async () => ({}) }));
    const first = await turn();
    await turn();
    assert.equal(first.outcome, 'success');
    assert.equal(catalogFetches.length, 1, 'refetched inside the retry window');
    assert.equal(completionRequests.length, 2);
    assert.equal(completionRequests[0].tools, undefined);
  });

  it('stops waiting when the turn is cancelled, and leaves the shared fetch running', async () => {
    const catalog = deferred();
    routeFetch(() => catalog.promise);
    const controller = new AbortController();
    const running = turn({ signal: controller.signal });
    for (let i = 0; i < 20; i++) await tick();
    assert.equal(catalogFetches.length, 1);

    controller.abort();
    // Resolves with the catalog still pending: the wait did not outlive the cancel.
    await running;

    assert.equal(completionRequests.length, 0, 'a cancelled turn still called the model');
    assert.equal(catalogFetches[0].signal.aborted, false, 'cancel aborted the shared fetch');
    catalog.resolve(catalogResponse());
    await primeLiveModels(PROVIDER_CONFIGS.cloudflare, 'cf-token');
    assert.equal(cliProviderModelSupportsNativeToolCalling('cloudflare', DEEPSEEK), true);
  });

  it('does not hold a turn on another provider behind a pending Workers AI fetch', async () => {
    const catalog = deferred();
    routeFetch(() => catalog.promise);
    const background = primeLiveModels(PROVIDER_CONFIGS.cloudflare, 'cf-token');
    const result = await runAssistantTurn(
      { ...makeState(), provider: 'zen', model: 'deepseek-v4-pro' },
      PROVIDER_CONFIGS.zen,
      'zen-key',
      'Say hello.',
      5,
      { emit: () => {} },
    );
    assert.equal(result.outcome, 'success');
    assert.ok(completionRequests.length > 0);
    catalog.resolve(catalogResponse());
    await background;
  });
});
