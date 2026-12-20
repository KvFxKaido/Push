// TUI `/new` starts a fresh session (same provider/model/cwd), as the REPL's
// does; `/clear` only hides the transcript. Before, both only hid the display,
// so the model kept the whole conversation after `/new`.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

function baseState(sessionId, messages) {
  return {
    sessionId,
    messages,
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
}

async function makeController(extraDeps = {}) {
  const { createSilveryController } = await import('../silvery/controller.ts');
  const initCalls = [];
  const saved = [];
  const old = baseState('sess_old_abc123', [
    { role: 'system', content: 'system' },
    { role: 'user', content: 'Hello, just testing' },
    { role: 'assistant', content: 'Hello! Testing received.' },
  ]);
  const controller = await createSilveryController(
    { sessionId: old.sessionId },
    {
      loadConfig: async () => ({ safeExecPatterns: [] }),
      saveConfig: async () => '/tmp/push-config.json',
      useDaemon: false,
      initSession: async (sessionId, provider, model, cwd, mode) => {
        initCalls.push({ sessionId, provider, model, cwd, mode });
        if (sessionId) return old;
        return baseState('sess_fresh_def456', [{ role: 'system', content: 'system' }]);
      },
      gitStatus: async () => ({ branch: 'main', dirty: 0, ahead: 0, behind: 0 }),
      saveState: async (state) => {
        saved.push(state.sessionId);
      },
      appendEvent: async () => undefined,
      resolveKey: () => 'cf-token',
      ...extraDeps,
    },
  );
  return { controller, initCalls, saved };
}

function statusText(controller) {
  return controller
    .getSnapshot()
    .rows.map((row) => row.text)
    .join('\n');
}

describe('TUI /new', () => {
  it('starts a fresh session with the same provider, model and cwd', async () => {
    const { controller, initCalls, saved } = await makeController();

    await controller.submit('/new');

    assert.deepEqual(initCalls.at(-1), {
      sessionId: null,
      provider: 'cloudflare',
      model: '@cf/zai-org/glm-5.3',
      cwd: '/repo',
      mode: 'tui',
    });
    assert.ok(saved.includes('sess_old_abc123'), 'the previous session is flushed first');
    assert.match(
      statusText(controller),
      /Started new session sess_fresh_def456 \(from sess_old_abc123\)/,
    );

    await controller.submit('/session');
    assert.match(statusText(controller), /session: sess_fresh_def456/);
    assert.doesNotMatch(
      statusText(controller),
      /Hello, just testing/,
      'the old conversation is not shown in the new session',
    );
  });

  it('drops the daemon binding so the next prompt starts a daemon session', async () => {
    let hooks;
    const rebinds = [];
    const { controller } = await makeController({
      createDaemon: (receivedHooks) => {
        hooks = receivedHooks;
        return {
          connected: true,
          sessionId: null,
          attachToken: null,
          client: { connected: true, request: async () => ({ payload: {} }) },
          ensureConnected: async () => true,
          ensureReady: async () => true,
          ensureSession: async () => undefined,
          rebindExistingSession: async () => {
            rebinds.push({ ...hooks.getDurableSession() });
            return false;
          },
          noteSeenSeq: () => undefined,
          scheduleReconnect: () => undefined,
          teardown: () => undefined,
        };
      },
    });

    await controller.submit('/new');

    assert.equal(rebinds.length, 1);
    assert.deepEqual(rebinds[0], { persisted: false, sessionId: null, attachToken: null });
  });

  it('keeps /clear as a display-only clear', async () => {
    const { controller, initCalls } = await makeController();
    const before = initCalls.length;

    await controller.submit('/clear');
    await controller.submit('/session');

    assert.equal(initCalls.length, before, '/clear does not start a session');
    assert.match(statusText(controller), /session: sess_old_abc123/);
  });

  it('ignores a transcript resync for the previous session that lands after /new', async () => {
    let hooks;
    let releaseSnapshot;
    const pendingSnapshot = new Promise((resolve) => {
      releaseSnapshot = resolve;
    });
    const { controller } = await makeController({
      createDaemon: (receivedHooks) => {
        hooks = receivedHooks;
        return {
          connected: true,
          sessionId: 'sess_old_abc123',
          attachToken: 'token-old',
          client: {
            connected: true,
            request: async (type) =>
              type === 'get_session_snapshot' ? pendingSnapshot : { payload: {} },
          },
          ensureConnected: async () => true,
          ensureReady: async () => true,
          ensureSession: async () => undefined,
          rebindExistingSession: async () => false,
          noteSeenSeq: () => undefined,
          scheduleReconnect: () => undefined,
          teardown: () => undefined,
        };
      },
    });

    // The old session's attach starts a fire-and-forget resync that has not answered yet.
    hooks.onAttached({});
    await controller.submit('/new');
    releaseSnapshot({
      payload: {
        transcript: {
          mirror: {
            rows: [{ id: 'old-1', kind: 'message', role: 'user', text: 'old session secret' }],
            liveText: '',
            lastSeq: 5,
          },
        },
      },
    });
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));

    assert.doesNotMatch(statusText(controller), /old session secret/);
  });
});
