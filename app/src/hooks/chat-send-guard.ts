/**
 * Pre-send gate for `useChat.sendMessage`: the reasons a turn must not start at
 * all, checked before any turn state exists. Applies to every send route
 * (Orchestrator loop, inline lane, background engine), which is why it has its
 * own module instead of living with one of them.
 */

import { CHAT_PROVIDER_UNAVAILABLE_MESSAGE } from '@/lib/composer-provider-controls';
import { getActiveProvider, isProviderAvailable } from '@/lib/orchestrator';
import { resolveChatProviderSelection } from '@/lib/provider-selection';
import type { AIProviderType, Conversation } from '@/types';
import { ZEN_FREE_TIER_MESSAGE, isZenFreeTierModel } from '@push/lib/provider-models';

/**
 * Why this send must not start, as a message for the user, or null when it may.
 * Runs before any turn state is created. It resolves provider and model with
 * the same inputs `prepareSendContext` passes, so it judges the selection the
 * turn would really use. The Worker (`handleZenChat`) and the CLI Zen stream
 * refuse the same ids, so this is the early, in-app form of a refusal every
 * surface makes. Nothing is swapped: a blocked send keeps the user's
 * selection and says what to change.
 */
export function getSendBlockedMessage(
  conversation: Conversation | undefined,
  requested?: { provider?: AIProviderType | null; model?: string | null },
): string | null {
  const pin = conversation?.provider;
  if (pin && pin !== 'demo' && !isProviderAvailable(pin)) {
    console.log(
      JSON.stringify({
        level: 'warn',
        event: 'chat_send_blocked',
        reason: 'provider_unavailable',
        provider: pin,
      }),
    );
    return CHAT_PROVIDER_UNAVAILABLE_MESSAGE;
  }
  const { provider, model } = resolveChatProviderSelection({
    existingProvider: pin || null,
    existingModel: conversation?.model || null,
    requestedProvider: requested?.provider ?? null,
    requestedModel: requested?.model || null,
    fallbackProvider: getActiveProvider(),
    isProviderAvailable,
  });
  if (provider === 'zen' && typeof model === 'string' && isZenFreeTierModel(model)) {
    console.log(
      JSON.stringify({
        level: 'warn',
        event: 'chat_send_blocked',
        reason: 'zen_free_tier',
        provider,
        model,
      }),
    );
    return ZEN_FREE_TIER_MESSAGE;
  }
  return null;
}
