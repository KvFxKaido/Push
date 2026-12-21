// Integration tests for the lead-kernel lane (cli/lead-turn.ts) — §10 step 2.
//
// Pins that the lane runs the terminal turn as a `leadMode: true` run
// of the shared coder kernel: the lead identity reaches the provider (not the
// CLI engine's local identity, not the delegated Coder implementer prompt),
// tools round-trip through the real `executeToolCall` against the workspace,
// and the lane speaks the engine's existing event vocabulary so the TUI /
// daemon clients render it unchanged. Routing pins live at the
// `runAssistantTurn` seam: the kernel lane is the only lane (the CLI-local
// engine-loop opt-out was retired once the lane baked).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile as execFileCallback } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import {
  runLeadKernelTurn,
  buildLeadReasoningReplaySeed,
  buildLeadTurnPreamble,
  resolveDefaultExecMode,
  wrapCliDetectAllToolCalls,
} from '../lead-turn.ts';
import {
  LEAD_EXPLORER_DELEGATION_PROTOCOL,
  LEAD_MAX_PARALLEL_EXPLORERS,
} from '../lead-explorer.ts';
import { getCliNativeToolSchemas } from '../tool-function-schemas.ts';
import { roleCanUseTool } from '../../lib/capabilities.ts';
import { buildHandoffBlock } from '../../lib/llm-compaction.ts';
import { estimateContextTokens } from '../../lib/context-budget.ts';
import { runAssistantTurn } from '../engine.ts';
import { PROVIDER_CONFIGS } from '../provider.ts';
import { loadSessionEvents, loadSessionState, makeSessionId } from '../session-store.ts';
import { loadTaskLedger, saveTaskLedger } from '../task-ledger-store.ts';
import { normalizeTaskLedgerScope } from '../../lib/task-ledger.ts';
import { canListenOnLoopback } from './test-environment.mjs';

const loopbackAvailable = await canListenOnLoopback();
const execFile = promisify(execFileCallback);
const needsLoopback = {
  skip: !loopbackAvailable && 'loopback HTTP listeners are unavailable in this sandbox',
};

function makeState(cwd, overrides = {}) {
  return {
    sessionId: makeSessionId(),
    createdAt: 1_712_345_600_000,
    updatedAt: 1_712_345_600_000,
    provider: 'ollama',
    model: 'mock-model',
    cwd,
    rounds: 0,
    eventSeq: 0,
    sessionName: 'Lead-turn test',
    messages: [
      { role: 'system', content: 'You are a helpful assistant.' },
      { role: 'user', content: 'What does notes.txt say?' },
    ],
    ...overrides,
  };
}

async function withTempWorkspace(run) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'push-lead-turn-'));
  const prevSession = process.env.PUSH_SESSION_DIR;
  const prevMemory = process.env.PUSH_MEMORY_DIR;
  const prevTaskLedger = process.env.PUSH_TASK_LEDGER_DIR;
  process.env.PUSH_SESSION_DIR = path.join(tmpDir, 'sessions');
  process.env.PUSH_MEMORY_DIR = path.join(tmpDir, 'memory');
  process.env.PUSH_TASK_LEDGER_DIR = path.join(tmpDir, 'task-ledgers');
  try {
    return await run(tmpDir);
  } finally {
    if (prevSession === undefined) delete process.env.PUSH_SESSION_DIR;
    else process.env.PUSH_SESSION_DIR = prevSession;
    if (prevMemory === undefined) delete process.env.PUSH_MEMORY_DIR;
    else process.env.PUSH_MEMORY_DIR = prevMemory;
    if (prevTaskLedger === undefined) delete process.env.PUSH_TASK_LEDGER_DIR;
    else process.env.PUSH_TASK_LEDGER_DIR = prevTaskLedger;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

async function loadSessionEventsEventually(sessionId, predicate) {
  let events = [];
  for (let i = 0; i < 20; i++) {
    events = await loadSessionEvents(sessionId);
    if (predicate(events)) return events;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return events;
}

// Sequenced mock of the OpenAI-compatible streaming provider — one scripted
// response per request, with captured request bodies for prompt assertions.
async function startSequencedProviderServer(plans) {
  let requestCount = 0;
  const requests = [];

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString();
    });
    req.on('end', () => {
      let parsedBody = null;
      if (body) parsedBody = JSON.parse(body);
      requests.push(parsedBody);

      const plan = plans[Math.min(requestCount, plans.length - 1)] || {};
      requestCount += 1;

      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });

      for (const token of plan.reasoningTokens || []) {
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { reasoning_content: token } }],
          })}\n\n`,
        );
      }
      for (const token of plan.tokens || []) {
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { content: token } }],
          })}\n\n`,
        );
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('failed to bind sequenced provider server');
  }

  return {
    url: `http://127.0.0.1:${address.port}/v1/chat/completions`,
    requests,
    async stop() {
      await new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve(undefined));
      });
    },
  };
}

function makeProviderConfig(url) {
  return {
    ...PROVIDER_CONFIGS.ollama,
    url,
  };
}

describe('wrapCliDetectAllToolCalls — malformed signal (Rule 1 source)', () => {
  it('maps CLI parser malformations into droppedCandidates for kernel recovery', () => {
    const detected = wrapCliDetectAllToolCalls(
      '```json\n{"tool": "read_file", "args": {oops}}\n```',
    );

    assert.equal(detected.droppedCandidates.length, 1);
    // Name is intentionally blank: feeding a CLI-local name (e.g. read_file)
    // into the kernel's shared hint builder resolves to the wrong (GitHub)
    // tool, so we drop it and let the kernel emit its generic envelope hint.
    assert.equal(detected.droppedCandidates[0].rawToolName, '');
    assert.equal(detected.droppedCandidates[0].resolvedToolName, null);
    assert.match(detected.droppedCandidates[0].sample, /read_file/);
  });

  it('leaves droppedCandidates empty for a clean tool call', () => {
    const detected = wrapCliDetectAllToolCalls(
      '```json\n{"tool": "read_file", "args": {"path": "a"}}\n```',
    );

    assert.equal(detected.droppedCandidates.length, 0);
    assert.equal(detected.readOnly.length, 1);
  });
});

describe('runLeadKernelTurn — tool protocol follows the tool channel', needsLoopback, () => {
  // With native schemas attached, the prose catalog repeats every tool and its
  // "Emit only JSON blocks" rule contradicts native calling, so the lead sends
  // the lean protocol. Text-mode models, and runs that may fail over to one,
  // keep the full catalog.
  const NATIVE_MODEL = 'anthropic/claude-sonnet-4.6:nitro';

  async function systemPromptFor({ provider, model, env = {} }) {
    const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
    Object.assign(process.env, env);
    try {
      return await withTempWorkspace(async (cwd) => {
        const server = await startSequencedProviderServer([{ tokens: ['Done.'] }]);
        try {
          await runLeadKernelTurn(
            makeState(cwd, { provider, model }),
            { ...PROVIDER_CONFIGS[provider], url: server.url },
            'mock-key',
            'Say hi.',
            5,
            { emit: () => {} },
          );
          const body = server.requests[0];
          const system = body.messages.find((m) => m.role === 'system');
          // A cached system prompt arrives as an array of text blocks; join
          // their text rather than JSON-stringifying, which escapes quotes.
          const text =
            typeof system.content === 'string'
              ? system.content
              : system.content.map((part) => part.text ?? '').join('');
          return { text, tools: body.tools ?? [] };
        } finally {
          await server.stop();
        }
      });
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }

  it('sends the lean protocol when native schemas are attached', async () => {
    const { text, tools } = await systemPromptFor({
      provider: 'openrouter',
      model: NATIVE_MODEL,
      env: { PUSH_OPENROUTER_TRANSPORT: 'chat', PUSH_PROVIDER_FAILOVER: '0' },
    });
    assert.ok(tools.length > 0, 'native schemas missing');
    assert.ok(!text.includes('Available tools:'), 'prose tool catalog still sent');
    assert.ok(!text.includes('Emit only JSON blocks'), 'text-dispatch rule still sent');
    assert.ok(text.includes('Per-turn tool budget'), 'protocol rules dropped with the catalog');
    assert.ok(text.includes('native tool interface'), 'placement boundary not worded for native');
    assert.ok(!text.includes('content channel only'), 'content-text-only dispatch still claimed');
  });

  it('drops the GitHub catalog but keeps its intro and rules when a token resolves', async () => {
    // PUSH_GITHUB_TOKEN wins the token chain, so the GitHub block is always
    // present here; without it the lean GitHub path may never run.
    const { text, tools } = await systemPromptFor({
      provider: 'openrouter',
      model: NATIVE_MODEL,
      env: {
        PUSH_OPENROUTER_TRANSPORT: 'chat',
        PUSH_PROVIDER_FAILOVER: '0',
        PUSH_GITHUB_TOKEN: 'test-token',
      },
    });
    assert.ok(
      tools.some((t) => (t.function?.name ?? t.name) === 'pr_create'),
      'GitHub native schemas missing',
    );
    assert.ok(text.includes('GITHUB TOOLS'), 'GitHub heading dropped');
    assert.ok(text.includes('`repo` is always "owner/name"'), 'GitHub repo-format intro dropped');
    assert.ok(text.includes('Merges happen through the PR flow'), 'GitHub rules dropped');
    assert.ok(!text.includes('Available tools:'), 'a prose tool catalog is still sent');
    assert.ok(!text.includes('Emit only JSON blocks'), 'a text-dispatch rule is still sent');
  });

  it('sends DeepSeek native tool schemas and the lean protocol', async () => {
    // DeepSeek rides the Anthropic transport (api.deepseek.com/anthropic), so
    // the request carries a top-level `system` and `tools`. The mock answers
    // in OpenAI SSE, which this transport can't parse; only the outgoing
    // request matters here, so a failed turn is fine.
    await withTempWorkspace(async (cwd) => {
      const server = await startSequencedProviderServer([{ tokens: ['Done.'] }]);
      try {
        await runLeadKernelTurn(
          makeState(cwd, { provider: 'deepseek', model: 'deepseek-flash' }),
          { ...PROVIDER_CONFIGS.deepseek, url: server.url },
          'mock-key',
          'Say hi.',
          1,
          { emit: () => {} },
        ).catch(() => {});
        const body = server.requests[0];
        assert.ok(body, 'no request reached the provider');
        const system = Array.isArray(body.system)
          ? body.system.map((part) => part.text ?? '').join('')
          : String(body.system ?? '');
        assert.ok((body.tools ?? []).length > 0, 'DeepSeek got no native tool schemas');
        assert.ok(!system.includes('Available tools:'), 'prose tool catalog still sent');
        assert.ok(!system.includes('Emit only JSON blocks'), 'text-dispatch rule still sent');
      } finally {
        await server.stop();
      }
    });
  });

  it('runs a native tool_use from DeepSeek end to end', async () => {
    // Anthropic-format SSE, which is what api.deepseek.com/anthropic returns:
    // round 1 asks for read_file natively, round 2 answers in text. The second
    // request must carry the tool's real output back as a tool_result.
    const requests = [];
    const sse = (events) =>
      events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
    const rounds = [
      sse([
        {
          type: 'message_start',
          message: {
            id: 'm1',
            role: 'assistant',
            content: [],
            usage: { input_tokens: 10, output_tokens: 0 },
          },
        },
        {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: {} },
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: '{"path":"notes.txt"}' },
        },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } },
        { type: 'message_stop' },
      ]),
      sse([
        {
          type: 'message_start',
          message: {
            id: 'm2',
            role: 'assistant',
            content: [],
            usage: { input_tokens: 20, output_tokens: 0 },
          },
        },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'The note says deepseek-sentinel. All done.' },
        },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 9 } },
        { type: 'message_stop' },
      ]),
    ];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => {
        body += c;
      });
      req.on('end', () => {
        requests.push(JSON.parse(body));
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(rounds[Math.min(requests.length - 1, rounds.length - 1)]);
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}/anthropic/v1/messages`;
    try {
      await withTempWorkspace(async (cwd) => {
        await fs.writeFile(path.join(cwd, 'notes.txt'), 'deepseek-sentinel', 'utf8');
        const result = await runLeadKernelTurn(
          makeState(cwd, { provider: 'deepseek', model: 'deepseek-flash' }),
          { ...PROVIDER_CONFIGS.deepseek, url },
          'mock-key',
          'What does notes.txt say?',
          5,
          { emit: () => {} },
        );
        assert.ok(result.finalAssistantText.includes('All done.'), result.finalAssistantText);
        assert.ok(
          requests.length >= 2,
          `expected a tool round trip, got ${requests.length} request(s)`,
        );
        // The transport parses tool_use either way, so pin that the model was
        // offered native tools; without the gate this round trip is luck.
        assert.ok((requests[0].tools ?? []).length > 0, 'DeepSeek was offered no native tools');
        const followUp = JSON.stringify(requests[1].messages);
        assert.ok(followUp.includes('tool_result'), 'round 2 carries no tool_result');
        assert.ok(
          followUp.includes('deepseek-sentinel'),
          'the tool never ran: file content missing',
        );
      });
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('applies a native coder_update_state call instead of failing it as an unknown tool', async () => {
    // The native schemas are parsed from the tool protocol, which lists
    // coder_update_state, so a native-tool model calls it as a function. It is
    // working memory, handled by the kernel, and must never reach the executor.
    const requests = [];
    const sse = (events) =>
      events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
    const start = (id) => ({
      type: 'message_start',
      message: {
        id,
        role: 'assistant',
        content: [],
        usage: { input_tokens: 10, output_tokens: 0 },
      },
    });
    const rounds = [
      sse([
        start('m1'),
        {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: 'toolu_1', name: 'coder_update_state', input: {} },
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: '{"plan":"sentinel-plan"}' },
        },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } },
        { type: 'message_stop' },
      ]),
      sse([
        start('m2'),
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        {
          type: 'content_block_delta',
          index: 0,
          // Worded to satisfy the completion-evidence policy, which is not under test.
          delta: {
            type: 'text_delta',
            text: 'I reviewed the task: the plan is to read the notes.txt file first.',
          },
        },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 9 } },
        { type: 'message_stop' },
      ]),
    ];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => {
        body += c;
      });
      req.on('end', () => {
        requests.push(JSON.parse(body));
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(rounds[Math.min(requests.length - 1, rounds.length - 1)]);
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}/anthropic/v1/messages`;
    try {
      await withTempWorkspace(async (cwd) => {
        const state = makeState(cwd, { provider: 'deepseek', model: 'deepseek-flash' });
        const result = await runLeadKernelTurn(
          state,
          { ...PROVIDER_CONFIGS.deepseek, url },
          'mock-key',
          'Plan the work.',
          5,
          { emit: () => {} },
        );
        assert.ok(
          result.finalAssistantText.includes('read the notes.txt file first'),
          result.finalAssistantText,
        );
        assert.equal(requests.length, 2, `expected two rounds, got ${requests.length}`);
        const followUp = JSON.stringify(requests[1].messages);
        assert.ok(!followUp.includes('Unknown tool'), 'the call reached the executor');
        assert.ok(followUp.includes('State updated'), 'no working-memory acknowledgement');
        assert.ok(followUp.includes('sentinel-plan'), 'the plan was not applied');
      });
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('keeps the full catalog for a text-dispatch model', async () => {
    const { text, tools } = await systemPromptFor({ provider: 'ollama', model: 'mock-model' });
    assert.equal(tools.length, 0);
    assert.ok(text.includes('Available tools:'));
    assert.ok(text.includes('Emit only JSON blocks'));
    assert.ok(text.includes('content channel only'));
  });

  it('keeps the full catalog when provider failover could switch to a text-mode model', async () => {
    const { text, tools } = await systemPromptFor({
      provider: 'openrouter',
      model: NATIVE_MODEL,
      env: { PUSH_OPENROUTER_TRANSPORT: 'chat', PUSH_PROVIDER_FAILOVER: '1' },
    });
    assert.ok(tools.length > 0);
    assert.ok(text.includes('Available tools:'));
  });
});

describe('runLeadKernelTurn — leadMode run of the shared kernel', needsLoopback, () => {
  it('sends the lead identity and commits the kernel summary as the assistant turn', async () => {
    await withTempWorkspace(async (cwd) => {
      const server = await startSequencedProviderServer([{ tokens: ['Direct kernel reply.'] }]);

      try {
        const providerConfig = makeProviderConfig(server.url);
        const state = makeState(cwd);
        const emitted = [];

        const result = await runLeadKernelTurn(
          state,
          providerConfig,
          'mock-key',
          'What does notes.txt say?',
          5,
          { emit: (event) => emitted.push(event) },
        );

        assert.equal(result.outcome, 'success');
        assert.ok(result.finalAssistantText.includes('Direct kernel reply.'));

        // The kernel's lead framing reached the provider — not the CLI
        // engine's local identity, not the delegated implementer prompt.
        const requestText = JSON.stringify(server.requests[0]);
        assert.ok(
          requestText.includes(
            'You are `mock-model`, served via Ollama. You are the lead in this chat',
          ),
          'lead identity missing from provider request',
        );
        assert.ok(
          !requestText.includes('You are the Coder agent'),
          'delegated Coder identity leaked into a lead turn',
        );
        assert.ok(
          !requestText.includes('coding assistant running in a local workspace'),
          'CLI engine identity leaked into a kernel-lane turn',
        );

        // The user turn rides the task preamble.
        assert.ok(requestText.includes('Task: What does notes.txt say?'));

        // The turn is committed to the session transcript.
        const lastMessage = state.messages[state.messages.length - 1];
        assert.equal(lastMessage.role, 'assistant');
        assert.ok(lastMessage.content.includes('Direct kernel reply.'));

        // Engine event vocabulary only — streaming, commit, completion.
        const eventTypes = emitted.map((e) => e.type);
        assert.ok(eventTypes.includes('assistant_token'));
        assert.ok(eventTypes.includes('assistant_done'));
        const runComplete = emitted.find((e) => e.type === 'run_complete');
        assert.ok(runComplete);
        assert.equal(runComplete.payload.outcome, 'success');
        assert.ok(
          !eventTypes.some((t) => t.startsWith('subagent.') || t.startsWith('task_graph.')),
          `org-chart envelopes emitted by the lead lane (got ${eventTypes.join(', ')})`,
        );
      } finally {
        await server.stop();
      }
    });
  });

  it('persists plain reasoning and replays it at the serializer boundary after resume (#1537)', async () => {
    await withTempWorkspace(async (cwd) => {
      const reasoning = 'first line of thought\nsecond line with exact spacing';
      const server = await startSequencedProviderServer([
        { reasoningTokens: [reasoning], tokens: ['Two plus two is four.'] },
        { tokens: ['I said that two plus two is four.'] },
      ]);

      try {
        // A reasoning-replay route (`kimi` always replays `reasoning_content`);
        // the route gate below only promotes the structured seed for these.
        const providerConfig = { ...PROVIDER_CONFIGS.kimi, url: server.url };
        const state = makeState(cwd, {
          provider: 'kimi',
          messages: [
            { role: 'system', content: 'You are a helpful assistant.' },
            { role: 'user', content: 'What is two plus two?' },
          ],
        });

        await runLeadKernelTurn(state, providerConfig, 'mock-key', 'What is two plus two?', 5, {
          emit: () => {},
        });

        const resumed = await loadSessionState(state.sessionId);
        const persistedAssistant = resumed.messages.find(
          (message) =>
            message?.role === 'assistant' && message?.content === 'Two plus two is four.',
        );
        assert.ok(persistedAssistant, 'first assistant turn was not persisted');
        assert.equal(persistedAssistant.reasoningContent, reasoning);

        resumed.messages.push({ role: 'user', content: 'What did you just say?' });
        await runLeadKernelTurn(resumed, providerConfig, 'mock-key', 'What did you just say?', 5, {
          emit: () => {},
        });

        assert.equal(server.requests.length, 2);
        const replayRequest = server.requests[1];
        const replayedAssistant = replayRequest.messages.find(
          (message) => message.role === 'assistant' && message.content === 'Two plus two is four.',
        );
        assert.ok(replayedAssistant, 'resumed assistant turn did not reach the provider body');
        assert.equal(replayedAssistant.reasoning_content, reasoning);
        assert.ok(
          replayRequest.messages.some(
            (message) =>
              message.role === 'user' && message.content.includes('Task: What did you just say?'),
          ),
          'current task preamble missing from resumed request',
        );
        assert.ok(
          !JSON.stringify(replayRequest).includes('Prior conversation in this chat'),
          'structured replay duplicated the same history inside the text preamble',
        );
      } finally {
        await server.stop();
      }
    });
  });

  it('does NOT structurally replay reasoning on a route that does not want it (#1537 review)', async () => {
    await withTempWorkspace(async (cwd) => {
      const reasoning = 'thoughts that must not reach a non-reasoning route';
      const server = await startSequencedProviderServer([
        { reasoningTokens: [reasoning], tokens: ['Two plus two is four.'] },
        { tokens: ['I said that two plus two is four.'] },
      ]);

      try {
        // `ollama`/`mock-model` is not a reasoning-replay route — the reasoning is
        // still persisted, but the resumed turn must fall back to the text
        // preamble rather than replaying `reasoning_content` to a route that
        // never asked for it.
        const providerConfig = makeProviderConfig(server.url);
        const state = makeState(cwd, {
          messages: [
            { role: 'system', content: 'You are a helpful assistant.' },
            { role: 'user', content: 'What is two plus two?' },
          ],
        });

        await runLeadKernelTurn(state, providerConfig, 'mock-key', 'What is two plus two?', 5, {
          emit: () => {},
        });

        const resumed = await loadSessionState(state.sessionId);
        const persistedAssistant = resumed.messages.find(
          (message) =>
            message?.role === 'assistant' && message?.content === 'Two plus two is four.',
        );
        // Persistence still happens regardless of route — only replay is gated.
        assert.equal(persistedAssistant?.reasoningContent, reasoning);

        resumed.messages.push({ role: 'user', content: 'What did you just say?' });
        await runLeadKernelTurn(resumed, providerConfig, 'mock-key', 'What did you just say?', 5, {
          emit: () => {},
        });

        const replayRequest = server.requests[1];
        assert.ok(
          !replayRequest.messages.some((message) => message.reasoning_content),
          'reasoning_content leaked to a non-replay route',
        );
        // Falls back to the text preamble, so prior history rides there instead.
        assert.ok(
          JSON.stringify(replayRequest).includes('Prior conversation in this chat'),
          'non-replay route should use the text preamble history path',
        );
      } finally {
        await server.stop();
      }
    });
  });

  it('falls back to bounded text history when no complete reasoning turn fits', async () => {
    await withTempWorkspace(async (cwd) => {
      const server = await startSequencedProviderServer([
        { tokens: ['Continued without an oversized replay.'] },
      ]);

      try {
        const providerConfig = { ...PROVIDER_CONFIGS.kimi, url: server.url };
        const state = makeState(cwd, {
          provider: 'kimi',
          model: providerConfig.defaultModel,
          messages: [
            { role: 'user', content: 'prior question' },
            {
              role: 'assistant',
              content: 'short prior answer',
              reasoningContent: 'r'.repeat(800_000),
            },
            { role: 'user', content: 'current question' },
          ],
        });

        await runLeadKernelTurn(state, providerConfig, 'mock-key', 'current question', 5, {
          emit: () => {},
        });

        const request = server.requests[0];
        assert.ok(
          !request.messages.some((message) => message.reasoning_content),
          'over-budget reasoning_content leaked onto the wire',
        );
        assert.ok(
          JSON.stringify(request).includes('Prior conversation in this chat'),
          'fallback must restore the bounded visible-history preamble',
        );
      } finally {
        await server.stop();
      }
    });
  });

  it('keeps the reasoning replay seed strictly role-alternating (#1537 review)', () => {
    // Prior window ends on a user turn (no assistant reply after "follow-up"),
    // and the appended taskPreamble is also a user message — without alternation
    // repair the seed sends `user, user` to a strict reasoner and 400s.
    const messages = [
      { role: 'user', content: 'What is two plus two?' },
      { role: 'assistant', content: 'Four.', reasoningContent: 'add the two twos' },
      { role: 'user', content: 'unanswered follow-up' },
      { role: 'user', content: 'current question' },
    ];
    const seed = buildLeadReasoningReplaySeed(
      'current question',
      messages,
      'Task: current question',
    );
    assert.ok(seed, 'seed should be built when prior reasoning exists');
    for (let i = 1; i < seed.length; i++) {
      assert.notEqual(
        seed[i].role,
        seed[i - 1].role,
        `consecutive ${seed[i].role} messages at ${i - 1}/${i}`,
      );
    }
    // The reasoning-bearing assistant turn survives normalization untouched.
    const assistant = seed.find((m) => m.role === 'assistant' && m.reasoningContent);
    assert.ok(assistant, 'assistant reasoning turn was dropped by normalization');
    assert.equal(assistant.reasoningContent, 'add the two twos');
  });

  it('builds a structured replay seed for persisted encrypted Responses reasoning', () => {
    const item = {
      type: 'reasoning',
      id: 'rs_1',
      encrypted_content: 'opaque-ciphertext',
    };
    const messages = [
      { role: 'user', content: 'Inspect the repository.' },
      {
        role: 'assistant',
        content: 'I need to read a file.',
        responsesReasoningItems: [item],
      },
      { role: 'user', content: 'current question' },
    ];

    const seed = buildLeadReasoningReplaySeed(
      'current question',
      messages,
      'Task: current question',
    );

    assert.ok(seed, 'encrypted reasoning should select the structured seed');
    assert.deepEqual(
      seed.find((message) => message.role === 'assistant')?.responsesReasoningItems,
      [item],
    );
  });

  it('bounds replay by evicting complete oldest turns without clipping reasoning', () => {
    const oldReasoning = 'old-reasoning-'.repeat(300);
    const recentReasoning = 'recent-reasoning-'.repeat(300);
    const taskPreamble = 'Task: current question';
    const messages = [
      { role: 'user', content: 'old question' },
      { role: 'assistant', content: 'old answer', reasoningContent: oldReasoning },
      { role: 'user', content: 'recent question' },
      { role: 'assistant', content: 'recent answer', reasoningContent: recentReasoning },
      { role: 'user', content: 'current question' },
    ];
    const newestTurnBudget =
      estimateContextTokens([messages[2], messages[3], { role: 'user', content: taskPreamble }]) +
      1;

    const seed = buildLeadReasoningReplaySeed('current question', messages, taskPreamble, {
      maxTokens: newestTurnBudget,
    });

    assert.ok(seed, 'the newest reasoning turn should fit');
    assert.ok(estimateContextTokens(seed) <= newestTurnBudget);
    // Eviction runs AFTER role normalization, so it must not re-introduce the
    // consecutive same-role turns strict reasoners reject: it drops whole
    // (user, assistant) pairs off the front, never splitting one. (fugu review.)
    for (let i = 1; i < seed.length; i++) {
      assert.notEqual(seed[i].role, seed[i - 1].role, `consecutive ${seed[i].role} after eviction`);
    }
    assert.equal(
      seed.some((message) => message.content === 'old question'),
      false,
    );
    assert.equal(
      seed.some((message) => message.reasoningContent === oldReasoning),
      false,
    );
    assert.equal(
      seed.some((message) => message.content === 'recent question'),
      true,
    );
    assert.equal(
      seed.find((message) => message.reasoningContent)?.reasoningContent,
      recentReasoning,
      'provider-authored reasoning must survive byte-for-byte',
    );

    assert.equal(
      buildLeadReasoningReplaySeed('current question', messages, taskPreamble, {
        maxTokens: estimateContextTokens([{ role: 'user', content: taskPreamble }]),
      }),
      undefined,
      'caller must fall back to the text preamble when no complete reasoning turn fits',
    );
  });

  it('keeps task-shaped lead turns on strict completion grounding', async () => {
    await withTempWorkspace(async (cwd) => {
      const server = await startSequencedProviderServer([
        { tokens: ['Recovered after adaptation.'] },
        { tokens: ['I modified the notes.txt file and verified the requested fix.'] },
      ]);

      try {
        const result = await runLeadKernelTurn(
          makeState(cwd),
          makeProviderConfig(server.url),
          'mock-key',
          'Fix notes.txt',
          5,
          { emit: () => {} },
        );

        assert.equal(result.outcome, 'success');
        assert.equal(server.requests.length, 2);
        assert.ok(JSON.stringify(server.requests[1]).includes('INCOMPLETE_COMPLETION'));
        assert.ok(result.finalAssistantText.includes('I modified the notes.txt'));
      } finally {
        await server.stop();
      }
    });
  });

  it('stops re-asking for completion evidence after two tries, without growing the round cap', async () => {
    await withTempWorkspace(async (cwd) => {
      // A model that keeps giving the same evidence-free reply. Uncapped, the
      // policy bounced it every round, and the adaptive harness read the
      // error-free rounds as healthy progress and grew the cap to 200.
      const server = await startSequencedProviderServer([{ tokens: ['Task is done.'] }]);
      try {
        const emitted = [];
        const result = await runLeadKernelTurn(
          makeState(cwd),
          makeProviderConfig(server.url),
          'mock-key',
          'Fix notes.txt',
          5,
          { emit: (event) => emitted.push(event) },
        );

        assert.equal(server.requests.length, 3, 'two re-asks, then the reply is accepted');
        assert.equal(result.outcome, 'success');
        assert.ok(result.finalAssistantText.includes('Task is done.'));
        assert.deepEqual(
          emitted.filter((e) => e.type === 'harness.adaptation'),
          [],
          'the round cap grew with no tool work done',
        );
      } finally {
        await server.stop();
      }
    });
  });

  it('still grows the round cap near the ceiling when tools have run', async () => {
    await withTempWorkspace(async (cwd) => {
      await fs.writeFile(path.join(cwd, 'notes.txt'), 'growth-sentinel', 'utf8');
      const call = (tool, args) => '```json\n' + JSON.stringify({ tool, args }) + '\n```';
      const server = await startSequencedProviderServer([
        { tokens: [call('read_file', { path: 'notes.txt' })] },
        { tokens: [call('list_dir', { path: '.' })] },
        { tokens: [call('search_files', { pattern: 'growth-sentinel' })] },
        { tokens: ['I read the notes.txt file: it says growth-sentinel.'] },
      ]);
      try {
        const emitted = [];
        const result = await runLeadKernelTurn(
          makeState(cwd),
          makeProviderConfig(server.url),
          'mock-key',
          'What does notes.txt say?',
          5,
          { emit: (event) => emitted.push(event) },
        );

        assert.equal(result.outcome, 'success');
        const adaptations = emitted.filter((e) => e.type === 'harness.adaptation');
        assert.equal(adaptations.length, 1);
        assert.equal(adaptations[0].payload.fromMaxRounds, 5);
        assert.equal(adaptations[0].payload.toMaxRounds, 20);
      } finally {
        await server.stop();
      }
    });
  });

  it('surfaces a max_rounds outcome when the round cap is hit (headless parity, #942)', async () => {
    await withTempWorkspace(async (cwd) => {
      // Round 0 emits a non-terminal state-update tool call so the kernel does
      // not complete; with maxRounds=1, round 1 hits the cap and stops. The
      // lane must report `max_rounds`, not flatten the graceful stop to success.
      const server = await startSequencedProviderServer([
        {
          tokens: [
            '{"tool":"coder_update_state","args":{"plan":"keep going","currentPhase":"investigation"}}',
          ],
        },
      ]);
      try {
        const providerConfig = makeProviderConfig(server.url);
        const state = makeState(cwd);
        const emitted = [];

        const result = await runLeadKernelTurn(
          state,
          providerConfig,
          'mock-key',
          'Do the thing',
          1,
          // Explicit cap → the adaptive harness is off, so round 1
          // deterministically hits the cap instead of growing past it.
          { emit: (event) => emitted.push(event), explicitMaxRounds: true },
        );

        assert.equal(result.outcome, 'max_rounds');
        const runComplete = emitted.find((e) => e.type === 'run_complete');
        assert.equal(runComplete.payload.outcome, 'max_rounds');
      } finally {
        await server.stop();
      }
    });
  });

  it('emits and persists harness.adaptation when adaptive max rounds changes', async () => {
    await withTempWorkspace(async (cwd) => {
      const malformedCall = '```json\n{"tool": "read_file", "args": {oops}}\n```';
      const server = await startSequencedProviderServer([
        { tokens: [malformedCall] },
        { tokens: [malformedCall] },
        { tokens: [malformedCall] },
        { tokens: ['I read the notes.txt file after recovery.'] },
      ]);

      try {
        const providerConfig = makeProviderConfig(server.url);
        const state = makeState(cwd);
        const emitted = [];

        const result = await runLeadKernelTurn(
          state,
          providerConfig,
          'mock-key',
          'Read notes.txt',
          30,
          { emit: (event) => emitted.push(event) },
        );

        assert.equal(result.outcome, 'success');
        assert.equal(server.requests.length, 4, 'expected three recovery rounds plus final answer');

        const emittedAdaptations = emitted.filter((e) => e.type === 'harness.adaptation');
        assert.equal(emittedAdaptations.length, 1);
        assert.deepEqual(emittedAdaptations[0].payload, {
          round: 3,
          fromMaxRounds: 30,
          toMaxRounds: 20,
          reasons: ['Reduce max rounds to 20: 3 malformed tool calls'],
        });

        const events = await loadSessionEventsEventually(state.sessionId, (loaded) =>
          loaded.some((event) => event.type === 'harness.adaptation'),
        );
        const persistedAdaptations = events.filter((event) => event.type === 'harness.adaptation');
        assert.equal(persistedAdaptations.length, 1);
        assert.deepEqual(persistedAdaptations[0].payload, emittedAdaptations[0].payload);
      } finally {
        await server.stop();
      }
    });
  });

  it('injects persisted workspace memory into the task preamble', async () => {
    await withTempWorkspace(async (cwd) => {
      // Same store the engine loop's `[MEMORY]` prompt section reads
      // (loadMemory). The default lane must not drop saved project
      // conventions — Codex P2 on PR #905.
      await fs.mkdir(path.join(cwd, '.push'), { recursive: true });
      await fs.writeFile(
        path.join(cwd, '.push', 'memory.md'),
        'Always run `npm run typecheck:tsgo` before committing.\n',
      );

      const server = await startSequencedProviderServer([{ tokens: ['Understood.'] }]);
      try {
        const providerConfig = makeProviderConfig(server.url);
        const state = makeState(cwd);

        const result = await runLeadKernelTurn(
          state,
          providerConfig,
          'mock-key',
          'What does notes.txt say?',
          5,
          { emit: () => {} },
        );

        assert.equal(result.outcome, 'success');
        const requestText = JSON.stringify(server.requests[0]);
        assert.ok(requestText.includes('[MEMORY]'), 'memory block missing from kernel-lane prompt');
        assert.ok(
          requestText.includes('Always run `npm run typecheck:tsgo` before committing.'),
          'persisted memory content did not reach the provider',
        );
      } finally {
        await server.stop();
      }
    });
  });

  it('loads the user-owned goal file after compaction and injects it near the task', async () => {
    await withTempWorkspace(async (cwd) => {
      await fs.mkdir(path.join(cwd, '.push'), { recursive: true });
      await fs.writeFile(
        path.join(cwd, '.push', 'goal.md'),
        '# Goal\n\n## Initial ask\n\nUnify the runtime.\n\n## Current working goal\n\nFinish phase 4.\n\n## Constraints\n\n- Keep shell storage local.\n\n## Do not\n\n- Add a hook framework.\n\n## Last refreshed\n\n2026-07-17T00:00:00.000Z\n',
      );
      const server = await startSequencedProviderServer([
        { tokens: ['The current working goal is to finish phase 4.'] },
      ]);
      try {
        const providerConfig = makeProviderConfig(server.url);
        const state = makeState(cwd, {
          messages: [
            { role: 'user', content: 'Unify the runtime.' },
            { role: 'user', content: buildHandoffBlock('Phases 1 through 3 are complete.') },
            { role: 'user', content: 'What is the current goal?' },
          ],
        });
        await runLeadKernelTurn(state, providerConfig, 'mock-key', 'What is the current goal?', 5, {
          emit: () => {},
        });
        const requestText = JSON.stringify(server.requests[0]);
        assert.ok(requestText.includes('[USER_GOAL]'));
        assert.ok(requestText.includes('Current working goal: Finish phase 4.'));
        assert.ok(requestText.includes('Do not: Add a hook framework.'));
        assert.ok(
          requestText.indexOf('[/USER_GOAL]') <
            requestText.indexOf('Task: What is the current goal?'),
        );
      } finally {
        await server.stop();
      }
    });
  });

  it('round-trips a read_file tool call through executeToolCall', async () => {
    await withTempWorkspace(async (cwd) => {
      await fs.writeFile(path.join(cwd, 'notes.txt'), 'hello from notes\n');

      const toolCall = JSON.stringify({ tool: 'read_file', args: { path: 'notes.txt' } });

      const server = await startSequencedProviderServer([
        // The opening brace arrives before the `tool` key is recognizable.
        // An append-only client must not receive that ambiguous byte.
        { tokens: ['{', toolCall.slice(1)] },
        { tokens: ['notes.txt says: hello from notes'] },
      ]);

      try {
        const providerConfig = makeProviderConfig(server.url);
        const state = makeState(cwd);
        const emitted = [];

        const result = await runLeadKernelTurn(
          state,
          providerConfig,
          'mock-key',
          'What does notes.txt say?',
          5,
          { emit: (event) => emitted.push(event) },
        );

        assert.equal(result.outcome, 'success');
        assert.ok(result.finalAssistantText.includes('hello from notes'));
        assert.equal(server.requests.length, 2, 'expected tool round + answer round');

        // The real file content flowed back into the kernel's next round.
        const secondRequest = JSON.stringify(server.requests[1]);
        assert.ok(
          secondRequest.includes('hello from notes'),
          'tool result missing from follow-up request',
        );

        // The synthesized start precedes the kernel's complete (Codex P2,
        // PR #904): the TUI creates the transcript tool entry + its
        // file-awareness args queue on start and only updates it on
        // the completion carrying the same stable execution id.
        const startIdx = emitted.findIndex((e) => e.type === 'tool.execution_start');
        const completeIdx = emitted.findIndex((e) => e.type === 'tool.execution_complete');
        assert.ok(startIdx >= 0, 'missing tool.execution_start event');
        assert.ok(completeIdx > startIdx, 'tool.execution_start must precede complete');
        const streamedBeforeTool = emitted
          .slice(0, startIdx)
          .filter((event) => event.type === 'assistant_token')
          .map((event) => event.payload.text)
          .join('');
        assert.equal(streamedBeforeTool, '');
        assert.equal(streamedBeforeTool.includes('{'), false, 'raw tool prefix leaked');
        const startEvent = emitted[startIdx];
        assert.equal(startEvent.payload.toolName, 'read_file');
        assert.deepEqual(startEvent.payload.args, { path: 'notes.txt' });

        // The kernel's tool event reaches the engine event stream.
        const toolEvent = emitted[completeIdx];
        assert.equal(toolEvent.payload.toolName, 'read_file');
        assert.equal(toolEvent.payload.isError, false);
        assert.equal(toolEvent.payload.executionId, startEvent.payload.executionId);
      } finally {
        await server.stop();
      }
    });
  });

  it('detects, persists, and emits a CLI task-ledger update through the production turn', async () => {
    await withTempWorkspace(async (cwd) => {
      const steps = [
        {
          id: 'inspect',
          content: 'Inspect the implementation',
          activeForm: 'Inspecting the implementation',
          status: 'in_progress',
        },
      ];
      const server = await startSequencedProviderServer([
        { tokens: [fencedCall('todo_write', { todos: steps })] },
        { tokens: ['The implementation plan is recorded.'] },
      ]);

      try {
        const state = makeState(cwd);
        const emitted = [];
        const result = await runLeadKernelTurn(
          state,
          makeProviderConfig(server.url),
          'mock-key',
          'What should the implementation plan include?',
          5,
          { emit: (event) => emitted.push(event) },
        );

        assert.equal(result.outcome, 'success');
        const snapshotEvent = emitted.find(
          (event) => event.type === 'task.ledger_snapshot' && event.payload.cause === 'updated',
        );
        assert.ok(snapshotEvent, 'missing task.ledger_snapshot update');
        assert.deepEqual(snapshotEvent.payload.steps, steps);

        const stored = await loadTaskLedger(snapshotEvent.payload.scope);
        assert.deepEqual(stored.steps, steps);

        const persisted = await loadSessionEventsEventually(state.sessionId, (events) =>
          events.some(
            (event) => event.type === 'task.ledger_snapshot' && event.payload?.cause === 'updated',
          ),
        );
        assert.ok(
          persisted.some(
            (event) => event.type === 'task.ledger_snapshot' && event.payload?.cause === 'updated',
          ),
          'ledger update was emitted but not persisted to the session journal',
        );
      } finally {
        await server.stop();
      }
    });
  });

  it('fires the kernel drift transition and injects current ledger evidence', async () => {
    await withTempWorkspace(async (cwd) => {
      await fs.writeFile(path.join(cwd, 'notes.txt'), 'one\ntwo\nthree\nfour\nfive\n');
      const scope = normalizeTaskLedgerScope({
        repoFullName: path.basename(cwd),
        branch: null,
      });
      await saveTaskLedger(scope, [
        {
          id: 'inspect',
          content: 'Inspect notes.txt',
          activeForm: 'Inspecting notes.txt',
          status: 'in_progress',
        },
      ]);
      const readPlans = Array.from({ length: 5 }, (_, index) => ({
        tokens: [
          fencedCall('read_file', {
            path: 'notes.txt',
            start_line: index + 1,
            end_line: index + 1,
          }),
        ],
      }));
      const server = await startSequencedProviderServer([
        ...readPlans,
        { tokens: ['notes.txt contains five numbered lines.'] },
      ]);

      try {
        const state = makeState(cwd);
        const emitted = [];
        const result = await runLeadKernelTurn(
          state,
          makeProviderConfig(server.url),
          'mock-key',
          'What patterns does notes.txt contain?',
          8,
          { emit: (event) => emitted.push(event) },
        );

        assert.equal(result.outcome, 'success');
        const drift = emitted.find(
          (event) =>
            event.type === 'task.drift_changed' &&
            event.payload.fired?.some((signal) => signal.kind === 'no_novel_reads'),
        );
        assert.ok(drift, 'production kernel did not emit the no-novel-read transition');
        assert.equal(drift.payload.health, 'possibly_stalled');

        const steeredRequest = JSON.stringify(server.requests[5]);
        assert.ok(steeredRequest.includes('source=\\"task_drift\\"'));
        assert.ok(steeredRequest.includes('Inspecting notes.txt'));
        assert.ok(steeredRequest.includes('read activity found no new target'));
      } finally {
        await server.stop();
      }
    });
  });

  it('adopts and re-injects the destination ledger after a CLI branch switch', async () => {
    await withTempWorkspace(async (cwd) => {
      const repoDir = path.join(cwd, 'repo');
      await fs.mkdir(repoDir);
      await execFile('git', ['init', '-b', 'branch-a'], { cwd: repoDir });
      await execFile('git', ['config', 'user.name', 'Push Test'], { cwd: repoDir });
      await execFile('git', ['config', 'user.email', 'push-test@example.com'], { cwd: repoDir });
      await fs.writeFile(path.join(repoDir, 'notes.txt'), 'branch ledger fixture\n');
      await execFile('git', ['add', 'notes.txt'], { cwd: repoDir });
      await execFile('git', ['commit', '-m', 'fixture'], { cwd: repoDir });
      await execFile('git', ['branch', 'branch-b'], { cwd: repoDir });

      const repoFullName = path.basename(repoDir);
      const sourceScope = normalizeTaskLedgerScope({ repoFullName, branch: 'branch-a' });
      const destinationScope = normalizeTaskLedgerScope({ repoFullName, branch: 'branch-b' });
      const sourceSteps = [
        {
          id: 'source',
          content: 'Source branch step',
          activeForm: 'Working on the source branch',
          status: 'in_progress',
        },
      ];
      const destinationSteps = [
        {
          id: 'destination',
          content: 'Destination branch step',
          activeForm: 'Working on the destination branch',
          status: 'pending',
        },
      ];
      const updatedDestinationSteps = [
        { ...destinationSteps[0], status: 'completed' },
        {
          id: 'verify',
          content: 'Verify destination branch',
          activeForm: 'Verifying destination branch',
          status: 'in_progress',
        },
      ];
      await saveTaskLedger(sourceScope, sourceSteps);
      await saveTaskLedger(destinationScope, destinationSteps);

      const server = await startSequencedProviderServer([
        { tokens: [fencedCall('git_switch_branch', { branch: 'branch-b' })] },
        { tokens: [fencedCall('todo_read', {})] },
        { tokens: [fencedCall('todo_write', { todos: updatedDestinationSteps })] },
        { tokens: [fencedCall('git_status', {})] },
        { tokens: ['The destination branch ledger is updated.'] },
      ]);

      try {
        const state = makeState(repoDir);
        const emitted = [];
        const result = await runLeadKernelTurn(
          state,
          makeProviderConfig(server.url),
          'mock-key',
          "What should branch-b's implementation plan include?",
          8,
          { emit: (event) => emitted.push(event), explicitMaxRounds: true },
        );

        assert.equal(result.outcome, 'success');
        assert.equal(server.requests.length, 5);
        assert.match(JSON.stringify(server.requests[1]), /Destination branch step/);
        assert.match(JSON.stringify(server.requests[2]), /Destination branch step/);
        assert.ok(
          emitted.some(
            (event) =>
              event.type === 'task.ledger_snapshot' &&
              event.payload.cause === 'loaded' &&
              event.payload.scope.branch === 'branch-b',
          ),
          'destination ledger snapshot was not emitted after branch switch',
        );
        assert.deepEqual((await loadTaskLedger(sourceScope)).steps, sourceSteps);
        assert.deepEqual((await loadTaskLedger(destinationScope)).steps, updatedDestinationSteps);
      } finally {
        await server.stop();
      }
    });
  });
});

function fencedCall(tool, args) {
  return `\`\`\`json\n${JSON.stringify({ tool, args })}\n\`\`\``;
}

describe('wrapCliDetectAllToolCalls — lead Explorer fan-out bucket', () => {
  it('keeps delegate_explorer in the trailing slot by default (delegated nodes unchanged)', () => {
    const detected = wrapCliDetectAllToolCalls(
      [
        fencedCall('read_file', { path: 'a.txt' }),
        fencedCall('delegate_explorer', { task: 'Trace flow A' }),
      ].join('\n'),
    );

    assert.equal(detected.readOnly.length, 1);
    assert.equal((detected.parallelDelegations ?? []).length, 0);
    assert.equal(detected.sideEffects[0]?.call.tool, 'delegate_explorer');
  });

  it('rides delegations alongside reads when the lead cap is enabled', () => {
    const detected = wrapCliDetectAllToolCalls(
      [
        fencedCall('delegate_explorer', { task: 'Trace flow A' }),
        fencedCall('read_file', { path: 'a.txt' }),
        fencedCall('delegate_explorer', { task: 'Trace flow B' }),
      ].join('\n'),
      { maxParallelDelegations: LEAD_MAX_PARALLEL_EXPLORERS },
    );

    assert.equal(detected.readOnly.length, 1);
    assert.equal(detected.parallelDelegations.length, 2);
    assert.deepEqual(detected.sideEffects, []);
    assert.equal(detected.extraMutations.length, 0);
  });

  it('rejects fan-out past the cap into extraMutations (no silent drop)', () => {
    const detected = wrapCliDetectAllToolCalls(
      [
        fencedCall('delegate_explorer', { task: 'A' }),
        fencedCall('delegate_explorer', { task: 'B' }),
        fencedCall('delegate_explorer', { task: 'C' }),
      ].join('\n'),
      { maxParallelDelegations: LEAD_MAX_PARALLEL_EXPLORERS },
    );

    assert.equal(detected.parallelDelegations.length, 2);
    assert.equal(detected.extraMutations.length, 1);
    assert.equal(detected.extraMutations[0].call.args.task, 'C');
  });

  it('treats a delegation after a mutation as an ordering violation', () => {
    const detected = wrapCliDetectAllToolCalls(
      [
        fencedCall('write_file', { path: 'a.txt', content: 'x' }),
        fencedCall('delegate_explorer', { task: 'A' }),
      ].join('\n'),
      { maxParallelDelegations: LEAD_MAX_PARALLEL_EXPLORERS },
    );

    assert.equal(detected.fileMutations.length, 1);
    assert.equal(detected.parallelDelegations.length, 0);
    assert.equal(detected.extraMutations.length, 1);
    assert.equal(detected.extraMutations[0].call.tool, 'delegate_explorer');
  });
});

describe('LEAD_EXPLORER_DELEGATION_PROTOCOL — advertise/executor drift pins', () => {
  it('parses into a native function schema from the same block the prompt advertises', () => {
    const schemas = getCliNativeToolSchemas({
      extraProtocolBlocks: [LEAD_EXPLORER_DELEGATION_PROTOCOL],
    });
    const schema = schemas.find((s) => s.name === 'delegate_explorer');
    assert.ok(schema, 'delegate_explorer schema missing from extraProtocolBlocks parse');
    assert.deepEqual(schema.input_schema.required, ['task']);
    assert.equal(schema.input_schema.properties.files.type, 'array');
    assert.equal(schema.input_schema.properties.knownContext.type, 'array');
  });

  it('is absent from the default schema set (delegated nodes advertise no delegation)', () => {
    const schemas = getCliNativeToolSchemas();
    assert.ok(!schemas.some((s) => s.name === 'delegate_explorer'));
  });

  it('matches the shared capability table: lead-capable coder yes, explorer no', () => {
    // The lead runs under the `coder` grant, which carries `delegate:explorer`
    // (lib/capabilities.ts). Explorer itself must NOT be able to fan out
    // further Explorers — the runner hands sub-runs the default detectors and
    // the capability gate refuses the call.
    assert.equal(roleCanUseTool('coder', 'delegate_explorer'), true);
    assert.equal(roleCanUseTool('explorer', 'delegate_explorer'), false);
  });

  it('states the fan-out cap it enforces', () => {
    assert.ok(
      LEAD_EXPLORER_DELEGATION_PROTOCOL.includes(
        `up to ${LEAD_MAX_PARALLEL_EXPLORERS} delegate_explorer calls`,
      ),
      'protocol text must state the cap the classifier enforces',
    );
  });
});

describe('runLeadKernelTurn — Explorer fan-out (§10 lead delegation arc)', needsLoopback, () => {
  it('sends a native-capable fanned-out Explorer the lean protocol', async () => {
    const saved = process.env.PUSH_OPENROUTER_TRANSPORT;
    process.env.PUSH_OPENROUTER_TRANSPORT = 'chat';
    try {
      await withTempWorkspace(async (cwd) => {
        const server = await startSequencedProviderServer([
          { tokens: [fencedCall('delegate_explorer', { task: 'Trace flow A' })] },
          { tokens: ['Findings: alpha'] },
          { tokens: ['Traced. All done.'] },
        ]);
        try {
          await runLeadKernelTurn(
            makeState(cwd, { provider: 'openrouter', model: 'anthropic/claude-sonnet-4.6:nitro' }),
            { ...PROVIDER_CONFIGS.openrouter, url: server.url },
            'mock-key',
            'Investigate flow A',
            5,
            { emit: () => {} },
          );
          const explorer = server.requests[1];
          const system = explorer.messages.find((m) => m.role === 'system');
          const text =
            typeof system.content === 'string'
              ? system.content
              : system.content.map((part) => part.text ?? '').join('');
          assert.ok(text.includes('You are the Explorer agent'), 'not the Explorer request');
          assert.ok((explorer.tools ?? []).length > 0, 'native schemas missing');
          assert.ok(!text.includes('Available tools'), 'prose tool catalog still sent');
          assert.ok(!text.includes('Emit only JSON blocks'), 'text-dispatch rule still sent');
          assert.ok(
            !text.includes('MUST include a fenced JSON block'),
            'Explorer JSON rule still sent',
          );
        } finally {
          await server.stop();
        }
      });
    } finally {
      if (saved === undefined) delete process.env.PUSH_OPENROUTER_TRANSPORT;
      else process.env.PUSH_OPENROUTER_TRANSPORT = saved;
    }
  });

  it('fans out two Explorers in one turn and feeds their reports back to the lead', async () => {
    await withTempWorkspace(async (cwd) => {
      await fs.writeFile(path.join(cwd, 'notes.txt'), 'fan-out sentinel', 'utf8');
      const fanOut = [
        fencedCall('delegate_explorer', { task: 'Trace flow A', files: ['notes.txt'] }),
        fencedCall('delegate_explorer', { task: 'Trace flow B' }),
      ].join('\n');
      // Request order: lead round 1 → two concurrent Explorer runs (one
      // provider request each; interchangeable plans) → lead round 2.
      const server = await startSequencedProviderServer([
        { tokens: [fanOut] },
        { tokens: ['Findings: alpha beta'] },
        { tokens: ['Findings: alpha beta'] },
        { tokens: ['Both flows traced in the notes.txt file. All done.'] },
      ]);

      try {
        const providerConfig = makeProviderConfig(server.url);
        const state = makeState(cwd);
        const emitted = [];

        const result = await runLeadKernelTurn(
          state,
          providerConfig,
          'mock-key',
          'Investigate both flows',
          5,
          { emit: (event) => emitted.push(event) },
        );

        assert.equal(result.outcome, 'success');
        assert.ok(result.finalAssistantText.includes('All done.'));
        assert.equal(server.requests.length, 4, 'expected lead + 2 explorers + lead');

        // The lead advertises the fan-out arc it executes.
        assert.ok(
          JSON.stringify(server.requests[0]).includes('[DELEGATE_EXPLORER]'),
          'Explorer delegation protocol missing from the lead prompt',
        );

        // Both Explorer runs hit the provider under the Explorer identity,
        // each with its own delegation brief.
        const explorerRequests = [server.requests[1], server.requests[2]].map((r) =>
          JSON.stringify(r),
        );
        for (const requestText of explorerRequests) {
          assert.ok(
            requestText.includes('You are the Explorer agent'),
            'Explorer identity missing from delegated request',
          );
        }
        assert.ok(explorerRequests.some((r) => r.includes('Task: Trace flow A')));
        assert.ok(explorerRequests.some((r) => r.includes('Task: Trace flow B')));

        // The lead's next round sees both compact reports.
        const leadRound2 = JSON.stringify(server.requests[3]);
        assert.ok(leadRound2.includes('EXPLORER_RESULT'));
        assert.ok(leadRound2.includes('Findings: alpha beta'));

        // Delegation lifecycle events, one pair per Explorer — the TUI/REPL
        // delegation renderers key on these.
        const started = emitted.filter((e) => e.type === 'subagent.started');
        const completed = emitted.filter((e) => e.type === 'subagent.completed');
        assert.equal(started.length, 2);
        assert.equal(completed.length, 2);
        for (const event of [...started, ...completed]) {
          assert.equal(event.payload.agent, 'explorer');
          assert.ok(event.payload.executionId);
        }
        for (const event of completed) {
          assert.equal(event.payload.status, 'complete');
          assert.ok(event.payload.summary.includes('Findings'));
        }
        const delegationCards = emitted
          .filter((event) => event.type === 'tool.execution_complete')
          .map((event) => event.payload.card)
          .filter((card) => card?.type === 'delegation-result');
        assert.equal(delegationCards.length, 2);
        assert.ok(delegationCards.every((card) => card.data.status === 'complete'));

        // Lifecycle events are persisted to the session log too.
        const events = await loadSessionEventsEventually(
          state.sessionId,
          (loaded) => loaded.filter((e) => e.type === 'subagent.completed').length === 2,
        );
        assert.equal(events.filter((e) => e.type === 'subagent.started').length, 2);
        assert.equal(events.filter((e) => e.type === 'subagent.completed').length, 2);
      } finally {
        await server.stop();
      }
    });
  });

  it('honors disabledTools: no advertise, no spawn, canonical TOOL_DISABLED denial (Codex P2 #1370)', async () => {
    await withTempWorkspace(async (cwd) => {
      const server = await startSequencedProviderServer([
        { tokens: [fencedCall('delegate_explorer', { task: 'Trace flow A' })] },
        {
          tokens: [
            'I cannot delegate because it is disabled by user config; no Explorer was spawned.',
          ],
        },
      ]);

      try {
        const providerConfig = makeProviderConfig(server.url);
        const state = makeState(cwd);
        const emitted = [];

        const result = await runLeadKernelTurn(state, providerConfig, 'mock-key', 'Go', 5, {
          emit: (event) => emitted.push(event),
          disabledTools: ['delegate_explorer'],
        });

        assert.equal(result.outcome, 'success');
        // Advertising stays aligned with executor support: the disabled arc
        // is not in the prompt.
        assert.ok(
          !JSON.stringify(server.requests[0]).includes('[DELEGATE_EXPLORER]'),
          'disabled Explorer arc still advertised in the lead prompt',
        );
        // No Explorer provider request — the call fell through to
        // executeToolCall's dispatch gate.
        assert.equal(server.requests.length, 2);
        assert.ok(
          JSON.stringify(server.requests[1]).includes('disabled by user config'),
          'TOOL_DISABLED denial not fed back to the lead',
        );
        assert.ok(!emitted.some((e) => e.type.startsWith('subagent.')));
      } finally {
        await server.stop();
      }
    });
  });

  it('keeps the never-throw contract when the event sink throws on subagent events', async () => {
    await withTempWorkspace(async (cwd) => {
      const server = await startSequencedProviderServer([
        { tokens: [fencedCall('delegate_explorer', { task: 'Trace flow A' })] },
        { tokens: ['Findings: alpha beta'] },
        { tokens: ['Investigated the notes.txt file and summarized the findings.'] },
      ]);

      try {
        const providerConfig = makeProviderConfig(server.url);
        const state = makeState(cwd);

        // A client emit callback that throws on the delegation lifecycle
        // events — previously the unguarded subagent.started emit rejected
        // the kernel's fan-out batch before the runner's try (fugu review on
        // #1370); now lifecycle emission is best-effort.
        const result = await runLeadKernelTurn(
          state,
          providerConfig,
          'mock-key',
          'Investigate the flow',
          5,
          {
            emit: (event) => {
              if (event.type.startsWith('subagent.')) {
                throw new Error('sink exploded');
              }
            },
          },
        );

        assert.equal(result.outcome, 'success');
        assert.ok(result.finalAssistantText.includes('summarized the findings'));
        // The Explorer still ran and its report still reached the lead.
        assert.equal(server.requests.length, 3);
        assert.ok(JSON.stringify(server.requests[2]).includes('Findings: alpha beta'));
      } finally {
        await server.stop();
      }
    });
  });

  it('rejects a task-less delegation with a tool error and no Explorer spawn', async () => {
    await withTempWorkspace(async (cwd) => {
      const server = await startSequencedProviderServer([
        { tokens: [fencedCall('delegate_explorer', {})] },
        {
          tokens: [
            'I was unable to delegate because the required task argument was empty, so no Explorer was spawned.',
          ],
        },
      ]);

      try {
        const providerConfig = makeProviderConfig(server.url);
        const state = makeState(cwd);
        const emitted = [];

        const result = await runLeadKernelTurn(state, providerConfig, 'mock-key', 'Go', 5, {
          emit: (event) => emitted.push(event),
        });

        assert.equal(result.outcome, 'success');
        // Only the two lead rounds — no Explorer provider request was made.
        assert.equal(server.requests.length, 2);
        // (JSON.stringify escapes the quotes around "task" in the body.)
        assert.ok(
          JSON.stringify(server.requests[1]).includes('delegate_explorer requires a non-empty'),
          'validation error not fed back to the lead',
        );
        assert.ok(!emitted.some((e) => e.type.startsWith('subagent.')));
      } finally {
        await server.stop();
      }
    });
  });
});

describe(
  'runAssistantTurn — runs the lead turn on the shared kernel (§10 step 2)',
  needsLoopback,
  () => {
    it('routes every turn to the kernel lane (engine-loop opt-out retired)', async () => {
      await withTempWorkspace(async (cwd) => {
        const server = await startSequencedProviderServer([{ tokens: ['Kernel-lane reply.'] }]);
        try {
          const providerConfig = makeProviderConfig(server.url);
          const state = makeState(cwd);

          const result = await runAssistantTurn(
            state,
            providerConfig,
            'mock-key',
            'What does notes.txt say?',
            5,
            { emit: () => {} },
          );

          assert.equal(result.outcome, 'success');
          const requestText = JSON.stringify(server.requests[0]);
          assert.ok(
            requestText.includes(
              'You are `mock-model`, served via Ollama. You are the lead in this chat',
            ),
            'kernel lane not engaged',
          );
        } finally {
          await server.stop();
        }
      });
    });
  },
);

describe('buildLeadTurnPreamble', () => {
  it('places the user-goal anchor immediately before the current task', () => {
    const preamble = buildLeadTurnPreamble(
      'finish phase 4',
      [{ role: 'user', content: 'finish phase 4' }],
      '',
      null,
      {
        initialAsk: 'complete runtime unification',
        currentWorkingGoal: 'finish phase 4',
        branchLabel: 'owner/repo@feature',
      },
    );
    assert.match(preamble, /\[USER_GOAL\]/);
    assert.match(preamble, /Current working goal: finish phase 4/);
    assert.ok(preamble.indexOf('[/USER_GOAL]') < preamble.indexOf('Task: finish phase 4'));
  });

  it('bounds prior turns, drops the trailing user turn, and carries the snapshot', () => {
    const messages = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'first question' },
      { role: 'assistant', content: 'first answer' },
      { role: 'user', content: '[TOOL_RESULT] noise [/TOOL_RESULT]' },
      { role: 'user', content: 'current question' },
    ];
    const preamble = buildLeadTurnPreamble(
      'current question',
      messages,
      '[Workspace Snapshot]\nBranch: main',
    );

    assert.ok(preamble.includes('[Workspace Snapshot]'));
    assert.ok(preamble.includes('[user] first question'));
    assert.ok(preamble.includes('[assistant] first answer'));
    assert.ok(!preamble.includes('TOOL_RESULT'), 'tool results leaked into preamble');
    assert.ok(preamble.endsWith('Task: current question'));
    // The trailing user turn is the task — it must not be duplicated as history.
    assert.ok(!preamble.includes('[user] current question'));
  });

  it('carries the latest [CONTEXT HANDOFF] even when it falls outside the last PRIOR_TURNS_MAX', () => {
    // Compaction replaces the old span in state.messages with a handoff, but the
    // token-based tail can preserve more than PRIOR_TURNS_MAX (6) turns, pushing
    // the handoff out of the slice(-6) window. Since the raw turns it summarizes
    // are already gone, dropping it would silently lose all compacted history —
    // so it must be carried forward un-clipped (Codex P1 on #1065).
    const summaryBody = 'SUMMARY-LINE '.repeat(120); // > PRIOR_TURN_MAX_CHARS (700)
    // Use the real engine helper so the content carries the full handoff prefix
    // that `isHandoffBlock` matches (not just the bare `[CONTEXT HANDOFF]` tag).
    const handoff = { role: 'user', content: buildHandoffBlock(summaryBody) };
    const messages = [
      handoff,
      { role: 'user', content: 'q1' },
      { role: 'assistant', content: 'a1' },
      { role: 'user', content: 'q2' },
      { role: 'assistant', content: 'a2' },
      { role: 'user', content: 'q3' },
      { role: 'assistant', content: 'a3' },
      { role: 'user', content: 'current task' },
    ];
    const preamble = buildLeadTurnPreamble('current task', messages, '');

    assert.ok(preamble.includes('[CONTEXT HANDOFF]'), 'handoff dropped from preamble');
    // Un-clipped: the full summary body survives, not just the first 700 chars.
    assert.ok(preamble.includes(summaryBody.trim()), 'handoff summary was clipped or dropped');
    // The recent turns still ride along.
    assert.ok(preamble.includes('[assistant] a3'));
  });

  it('carries a trailing [REFERENCED_FILES] block into the task section un-clipped', () => {
    // `appendUserMessageWithFileReferences` pushes the raw line then a separate
    // [REFERENCED_FILES] block. The block must ride the task verbatim, not get
    // clipped to PRIOR_TURN_MAX_CHARS (700) as prior conversation (Codex P2, #936).
    const bigFileBody = 'X'.repeat(2000);
    const refsBlock = `[REFERENCED_FILES]\n{"version":1}\n[FILE_REFERENCE]\n{"reference":"@util.ts"}\n${bigFileBody}\n[/FILE_REFERENCE]\n[/REFERENCED_FILES]`;
    const messages = [
      { role: 'user', content: 'explain @util.ts' },
      { role: 'user', content: refsBlock },
    ];
    const preamble = buildLeadTurnPreamble('explain @util.ts', messages, '');

    // Full file content rides the preamble verbatim — not clipped/dropped.
    assert.ok(preamble.includes(bigFileBody), 'referenced file content was clipped or dropped');
    assert.ok(preamble.includes('[REFERENCED_FILES]'));
    // The current turn (line + refs block) is not duplicated as prior history.
    assert.ok(!preamble.includes('[user] explain @util.ts'));
    assert.ok(!preamble.includes('[user] [REFERENCED_FILES]'));
    // The task line precedes the carried reference block.
    assert.ok(preamble.includes('Task: explain @util.ts'));
    assert.ok(preamble.indexOf('Task: explain @util.ts') < preamble.indexOf(bigFileBody));
  });
});

describe('resolveDefaultExecMode', () => {
  let savedExecMode;

  function withSavedExecMode(fn) {
    savedExecMode = process.env.PUSH_EXEC_MODE;
    try {
      return fn();
    } finally {
      if (savedExecMode === undefined) delete process.env.PUSH_EXEC_MODE;
      else process.env.PUSH_EXEC_MODE = savedExecMode;
    }
  }

  it('reads the live daemon setting when set (Codex P1 on #1318)', () => {
    withSavedExecMode(() => {
      process.env.PUSH_EXEC_MODE = 'yolo';
      assert.equal(resolveDefaultExecMode(), 'yolo');

      process.env.PUSH_EXEC_MODE = 'strict';
      assert.equal(resolveDefaultExecMode(), 'strict');
    });
  });

  it('falls back to auto when unset', () => {
    withSavedExecMode(() => {
      delete process.env.PUSH_EXEC_MODE;
      assert.equal(resolveDefaultExecMode(), 'auto');
    });
  });
});

describe('runLeadKernelTurn — transcript noise (status durability)', needsLoopback, () => {
  it('keeps loop mechanics out of the permanent transcript, and lets tool rows group', async () => {
    await withTempWorkspace(async (cwd) => {
      await fs.writeFile(path.join(cwd, 'a.txt'), 'alpha\n', 'utf8');
      await fs.writeFile(path.join(cwd, 'b.txt'), 'beta\n', 'utf8');
      // Three rounds: read, read, then a plain answer.
      const server = await startSequencedProviderServer([
        { tokens: ['{"tool":"read_file","args":{"path":"a.txt"}}'] },
        { tokens: ['{"tool":"read_file","args":{"path":"b.txt"}}'] },
        { tokens: ['Both files read.'] },
      ]);

      try {
        const state = makeState(cwd);
        const emitted = [];
        const result = await runLeadKernelTurn(
          state,
          makeProviderConfig(server.url),
          'mock-key',
          'Read both files',
          5,
          { emit: (event) => emitted.push(event) },
        );
        assert.equal(result.outcome, 'success');

        const statuses = emitted.filter((e) => e.type === 'status');
        const texts = statuses.map((e) => `${e.payload?.phase} · ${e.payload?.detail}`);

        // The two that flooded every real transcript. 'Coder working...' is pure
        // round bookkeeping; 'Coder executing...' duplicates the tool card
        // rendered directly beneath it.
        assert.deepEqual(
          texts.filter((t) => /^Coder (working|executing|reasoning|resuming)/.test(t)),
          [],
          `loop mechanics reached the transcript: ${texts.join(' | ')}`,
        );

        // The real point: with the noise gone, consecutive tool rows are
        // ACTUALLY consecutive, so the grouping projection can fire. It never
        // could before — a status row sat between every pair, so the run length
        // was always 1 and `groupSilveryTranscriptRows` folded nothing.
        const { groupSilveryTranscriptRows } = await import('../silvery/transcript-groups.ts');
        const rows = emitted
          .filter((e) => e.type === 'tool.execution_complete')
          .map((e, i) => ({
            id: `t${i}`,
            kind: 'tool',
            role: 'assistant',
            text: '',
            pending: false,
            toolName: e.payload?.toolName,
            target: e.payload?.target,
          }));
        assert.equal(rows.length, 2, 'precondition: two settled tool calls');
        const display = groupSilveryTranscriptRows(rows);
        assert.equal(display.length, 1, 'two consecutive reads did not fold into one row');
        assert.equal(display[0].kind, 'tool_group');
        assert.equal(display[0].summary, 'Read 2 files');
      } finally {
        await server.stop();
      }
    });
  });

  it('still surfaces a status that outlives the moment it describes', async () => {
    await withTempWorkspace(async (cwd) => {
      // maxRounds=1 with an unfinished plan → the kernel halts on the cap and
      // emits 'Coder stopped'. That is a fact about the run, not a heartbeat:
      // dropping it would make a silent halt look like a normal end.
      const server = await startSequencedProviderServer([
        {
          tokens: [
            '{"tool":"coder_update_state","args":{"plan":"keep going","currentPhase":"investigation"}}',
          ],
        },
      ]);
      try {
        const state = makeState(cwd);
        const emitted = [];
        await runLeadKernelTurn(
          state,
          makeProviderConfig(server.url),
          'mock-key',
          'Do the thing',
          1,
          { emit: (event) => emitted.push(event), explicitMaxRounds: true },
        );
        const stops = emitted.filter(
          (e) => e.type === 'status' && /stopped/i.test(String(e.payload?.phase)),
        );
        assert.ok(
          stops.length > 0,
          'the round-limit halt was filtered out with the loop noise — a silent stop',
        );
        assert.match(String(stops[0].payload?.detail), /round limit/i);
      } finally {
        await server.stop();
      }
    });
  });
});
