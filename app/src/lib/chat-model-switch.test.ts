import { describe, expect, it } from 'vitest';
import type { Conversation } from '@/types';
import { historyForModel, switchConversationModel } from './chat-model-switch';

// A text-dispatched call: the request is in the content as well as the sidecar.
const TEXT_CALL = '```json\n{"tool":"read_file","args":{}}\n```';

const chat: Conversation = {
  id: 'same-chat',
  title: 'Push',
  branch: 'revival',
  provider: 'anthropic',
  model: 'a',
  createdAt: 1,
  lastMessageAt: 3,
  messages: [
    {
      id: '1',
      role: 'user',
      content: 'Look here',
      timestamp: 1,
      attachments: [
        {
          id: 'img',
          filename: 'shot.png',
          type: 'image',
          content: 'pixels',
          mimeType: 'image/png',
          sizeBytes: 6,
        },
      ],
    },
    {
      id: '2',
      role: 'assistant',
      content: TEXT_CALL,
      timestamp: 2,
      isToolCall: true,
      reasoningBlocks: [{ type: 'thinking', text: 'private', signature: 'signed' }],
      toolUses: [{ type: 'tool_use', id: 'x', name: 'read_file', input: {} }],
    },
    {
      id: '3',
      role: 'user',
      content: 'result',
      timestamp: 3,
      isToolResult: true,
      toolResults: [{ type: 'tool_result', tool_use_id: 'x', content: 'result' }],
    },
  ],
};

describe('chat model switching', () => {
  it('keeps chat identity and portable history when changing models on one provider', () => {
    const next = switchConversationModel(chat, 'anthropic', ' b ');
    expect(next).toMatchObject({ id: chat.id, branch: 'revival', model: 'b', lastMessageAt: 3 });
    const api = historyForModel(next.messages, 'anthropic', 'b');
    expect(api.map((m) => m.content)).toEqual(['Look here', TEXT_CALL, 'result']);
    expect(api[1].reasoningBlocks).toBeUndefined();
    expect(api[1].toolUses).toBeUndefined();
    expect(api[2].toolResults).toBeUndefined();
    expect(api[2].isToolResult).toBe(true);
    expect(chat.messages[1].modelSource).toBeUndefined();
  });

  it('restores only the original model’s replay data after switching back', () => {
    const next = switchConversationModel(chat, 'openai', 'a');
    const away = historyForModel(next.messages, 'openai', 'a', true);
    expect(away[0].attachments).toEqual([]);
    expect(away[0].content).toContain('shot.png');
    expect(away[1].reasoningBlocks).toBeUndefined();
    next.messages.push({
      id: '4',
      role: 'assistant',
      timestamp: 4,
      content: 'answer',
      responsesReasoningItems: [{ type: 'reasoning', encrypted_content: 'opaque' }],
    });
    const restored = switchConversationModel(next, 'anthropic', 'a');
    const api = historyForModel(restored.messages, 'anthropic', 'a');
    expect(api[0].attachments).toEqual(chat.messages[0].attachments);
    expect(api[1].reasoningBlocks).toEqual(chat.messages[1].reasoningBlocks);
    expect(api[2].toolResults).toEqual(chat.messages[2].toolResults);
    expect(api[3].responsesReasoningItems).toBeUndefined();
    expect(restored.messages[3].modelSource).toEqual({ provider: 'openai', model: 'a' });
    expect(restored.messages[3].responsesReasoningItems).toHaveLength(1);
  });

  it('keeps a native tool call as text when its sidecar is removed', () => {
    const native: Conversation = {
      ...chat,
      messages: [
        { id: '1', role: 'user', content: 'Check the config', timestamp: 1 },
        {
          id: '2',
          role: 'assistant',
          content: '',
          timestamp: 2,
          isToolCall: true,
          toolUses: [
            { type: 'tool_use', id: 'x', name: 'read_file', input: { path: 'app/config.ts' } },
          ],
        },
        {
          id: '3',
          role: 'assistant',
          content: '```json\n{"tool":"list_dir","args":{"path":"app"}}\n```',
          timestamp: 3,
          isToolCall: true,
          toolUses: [{ type: 'tool_use', id: 'y', name: 'list_dir', input: { path: 'app' } }],
        },
      ],
    };
    const next = switchConversationModel(native, 'openai', 'b');
    const api = historyForModel(next.messages, 'openai', 'b');
    // A native call lives only in the sidecar, so it is rendered before the sidecar goes.
    expect(api[1].toolUses).toBeUndefined();
    expect(JSON.parse(api[1].content.replace(/```(json)?/g, ''))).toEqual({
      tool: 'read_file',
      args: { path: 'app/config.ts' },
    });
    // A text-dispatched call is already in the content and is not repeated.
    expect(api[2].content).toBe(native.messages[2].content);
    // Storage keeps the original shape for a switch back.
    expect(next.messages[1].content).toBe('');
    expect(next.messages[1].toolUses).toHaveLength(1);
  });

  it('detects an existing call by structure, not by the tool name appearing in text', () => {
    const use = {
      type: 'tool_use' as const,
      id: 'x',
      name: 'read_file',
      input: { path: 'a.ts' },
    };
    const source = { provider: 'anthropic' as const, model: 'a' };
    const base = { role: 'assistant' as const, isToolCall: true, modelSource: source };
    const api = historyForModel(
      [
        // Prose that quotes the tool name is not a call: the native call must still be rendered.
        {
          ...base,
          id: '1',
          timestamp: 1,
          content: 'I will use "read_file" here.',
          toolUses: [use],
        },
        // A text call with other formatting and key order is the same call: do not repeat it.
        {
          ...base,
          id: '2',
          timestamp: 2,
          content: '```json\n{\n  "args": { "path": "a.ts" },\n  "tool": "read_file"\n}\n```',
          toolUses: [use],
        },
      ],
      'openai',
      'b',
    );
    expect(api[0].content).toContain('I will use "read_file" here.');
    expect(api[0].content).toContain('{"tool":"read_file","args":{"path":"a.ts"}}');
    expect(api[1].content.match(/read_file/g)).toHaveLength(1);
  });

  it('removes replay data from a message whose image is also omitted', () => {
    const api = historyForModel(
      [
        {
          id: '1',
          role: 'user',
          content: 'screenshot captured',
          timestamp: 1,
          isToolResult: true,
          modelSource: { provider: 'anthropic', model: 'a' },
          toolResults: [{ type: 'tool_result', tool_use_id: 'x', content: 'screenshot captured' }],
          attachments: [
            {
              id: 'img',
              filename: 'shot.png',
              type: 'image',
              content: 'pixels',
              mimeType: 'image/png',
              sizeBytes: 6,
            },
          ],
        },
      ],
      'openai',
      'b',
      true,
    );
    expect(api[0].attachments).toEqual([]);
    expect(api[0].content).toContain('shot.png');
    expect(api[0].toolResults).toBeUndefined();
  });

  it('ignores empty, unchanged and daemon-owned selections', () => {
    expect(switchConversationModel(chat, 'anthropic', 'a')).toBe(chat);
    expect(switchConversationModel(chat, 'openai', ' ')).toBe(chat);
    const relay = { ...chat, mode: 'relay' as const };
    expect(switchConversationModel(relay, 'openai', 'new')).toBe(relay);
  });
});
