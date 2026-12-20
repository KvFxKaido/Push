import type { AIProviderType, ChatMessage, Conversation } from '@/types';
import type { PreferredProvider } from './providers';
import { extractBareToolJsonObjects } from '@push/lib/tool-call-parsing';
import { strandedReasoningAnswerText } from './message-content';

/** Only an explicit picker action moves the pin. Keep the original chat and run history. */
export function switchConversationModel(
  chat: Conversation,
  provider: PreferredProvider,
  model: string,
): Conversation {
  const next = model.trim();
  if (!next || chat.mode === 'relay' || (chat.provider === provider && chat.model === next)) {
    return chat;
  }

  // Older transcripts have only a conversation-level pin. Capture it before replacing it.
  const previous = chat.provider ? { provider: chat.provider, model: chat.model } : undefined;
  const messages = chat.messages.map((message) => {
    if (!previous || message.modelSource || message.kind) return message;
    if (message.role !== 'assistant' && !message.isToolResult) return message;
    return { ...message, modelSource: previous };
  });
  return { ...chat, provider, model: next, messages };
}

/** Build a request copy. Never erase replay data from storage when switching away and back. */
export function historyForModel(
  messages: readonly ChatMessage[],
  provider: AIProviderType,
  model: string | undefined,
  textOnly = false,
): ChatMessage[] {
  return messages.map((stored) => {
    // Images can predate a text-only model. That includes the last message: regenerate and
    // edit-resend replay a stored prompt without passing the composer's attachment check.
    // Omission and replay-data removal are independent, so one message can need both.
    let message = stored;
    if (textOnly && stored.attachments?.some(isImage)) {
      const images = stored.attachments.filter(isImage);
      const notes = images.map((a) => `[Image omitted for text-only model: ${a.filename}]`);
      message = {
        ...stored,
        content: [stored.content, ...notes].filter(Boolean).join('\n'),
        attachments: stored.attachments.filter((a) => !isImage(a)),
      };
    }
    const source = message.modelSource;
    if (!source || (source.provider === provider && source.model === model)) return message;

    // Keep the portable text transcript (including fenced calls and results). Signed and
    // encrypted reasoning and native tool IDs belong to the original model's wire format.
    const copy = {
      ...message,
      content: withNativeToolCalls(
        strandedReasoningAnswerText(message) ?? message.content,
        message.toolUses,
      ),
    };
    delete copy.thinking;
    delete copy.reasoningBlocks;
    delete copy.responsesReasoningItems;
    delete copy.toolUses;
    delete copy.toolResults;
    return copy;
  });
}

/**
 * A native tool call exists only in the `toolUses` sidecar, never in the content. Render it as
 * the fenced text form before the sidecar is removed, so its result keeps the request that
 * explains it. A text-dispatched call is already in the content and is left alone.
 */
function withNativeToolCalls(content: string, toolUses: ChatMessage['toolUses']): string {
  if (!toolUses || toolUses.length === 0) return content;
  // Parse the calls the content actually carries. A tool name quoted in prose is not a call,
  // and a text call stays the same call whatever its formatting or key order.
  const present = new Set(
    extractBareToolJsonObjects(content).map((call) => (call as { tool?: unknown }).tool),
  );
  const missing = toolUses.filter((use) => !present.has(use.name));
  if (missing.length === 0) return content;
  const calls = missing.map(
    (use) => `\`\`\`json\n${JSON.stringify({ tool: use.name, args: use.input ?? {} })}\n\`\`\``,
  );
  return [content.trim(), ...calls].filter(Boolean).join('\n');
}

function isImage(attachment: { type: string }): boolean {
  return attachment.type === 'image';
}
