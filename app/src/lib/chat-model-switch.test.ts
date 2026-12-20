import { describe, expect, it } from 'vitest';
import type { Conversation } from '@/types';
import { historyForModel, switchConversationModel } from './chat-model-switch';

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
      content: 'read_file()',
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
    expect(api.map((m) => m.content)).toEqual(['Look here', 'read_file()', 'result']);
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

  it('ignores empty, unchanged and daemon-owned selections', () => {
    expect(switchConversationModel(chat, 'anthropic', 'a')).toBe(chat);
    expect(switchConversationModel(chat, 'openai', ' ')).toBe(chat);
    const relay = { ...chat, mode: 'relay' as const };
    expect(switchConversationModel(relay, 'openai', 'new')).toBe(relay);
  });
});
