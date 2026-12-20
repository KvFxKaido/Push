/**
 * Tests for `getSendBlockedMessage`, the pre-send gate: a send on an unavailable
 * pinned provider, or on a free-tier Zen model (which only answers the OpenCode
 * client), is refused with a reason instead of starting a turn.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Conversation } from '@/types';

const storage = vi.hoisted(() => ({ map: new Map<string, string>() }));

vi.mock('@/lib/safe-storage', () => ({
  safeStorageGet: (key: string) => storage.map.get(key) ?? null,
  safeStorageSet: (key: string, value: string) => {
    storage.map.set(key, value);
    return true;
  },
  safeStorageRemove: (key: string) => {
    storage.map.delete(key);
    return true;
  },
}));

vi.mock('@/lib/orchestrator', () => ({
  getActiveProvider: vi.fn(() => 'ollama'),
  isProviderAvailable: vi.fn(() => true),
}));

import { CHAT_PROVIDER_UNAVAILABLE_MESSAGE } from '@/lib/composer-provider-controls';
import { getActiveProvider, isProviderAvailable } from '@/lib/orchestrator';
import { getProviderModelStorageKey } from '@push/lib/provider-definition';
import { ZEN_FREE_TIER_MESSAGE } from '@push/lib/provider-models';
import { getSendBlockedMessage } from './chat-send-guard';

describe('getSendBlockedMessage', () => {
  const chat = (provider: string, model?: string) =>
    ({ provider, model }) as unknown as Conversation;

  beforeEach(() => {
    storage.map.clear();
    vi.mocked(getActiveProvider).mockReturnValue('ollama' as never);
    vi.mocked(isProviderAvailable).mockReturnValue(true);
  });

  it('allows a paid Zen model', () => {
    expect(getSendBlockedMessage(chat('zen', 'deepseek-v4-pro'))).toBeNull();
  });

  it.each(['big-pickle', 'glm-5.3-flash-free', ' big-pickle '])(
    'refuses the free-tier Zen model %j pinned to a chat',
    (model) => {
      expect(getSendBlockedMessage(chat('zen', model))).toBe(ZEN_FREE_TIER_MESSAGE);
    },
  );

  it('refuses a new chat whose stored Zen selection is free-tier', () => {
    vi.mocked(getActiveProvider).mockReturnValue('zen' as never);
    storage.map.set(getProviderModelStorageKey('zen') as string, 'big-pickle');
    expect(getSendBlockedMessage(undefined)).toBe(ZEN_FREE_TIER_MESSAGE);
  });

  it('refuses a free-tier Zen model requested for this send', () => {
    expect(getSendBlockedMessage(undefined, { provider: 'zen', model: 'beam-free' })).toBe(
      ZEN_FREE_TIER_MESSAGE,
    );
  });

  it('leaves a -free id on another provider alone', () => {
    expect(getSendBlockedMessage(chat('openrouter', 'vendor/model-free'))).toBeNull();
  });

  it('reports an unavailable pinned provider first', () => {
    vi.mocked(isProviderAvailable).mockReturnValue(false);
    expect(getSendBlockedMessage(chat('zen', 'big-pickle'))).toBe(
      CHAT_PROVIDER_UNAVAILABLE_MESSAGE,
    );
  });
});
