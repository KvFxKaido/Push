import { describe, expect, it } from 'vitest';
import { coderContextCharsForWindow, coderContextSizeLimit } from './context-budget';

describe('coderContextSizeLimit', () => {
  it('keeps the old 120K for a model with no known window', () => {
    expect(coderContextSizeLimit('ollama', 'some-unknown-model')).toBe(120_000);
    expect(coderContextSizeLimit(undefined, undefined)).toBe(120_000);
  });

  it('scales to a quarter of the window at four chars a token', () => {
    // glm resolves to a 262,144-token window.
    expect(coderContextSizeLimit('cloudflare', '@cf/zai-org/glm-5.3')).toBe(262_144);
  });

  it('stays near the old limit for a 128K-token model', () => {
    expect(coderContextSizeLimit('cloudflare', '@cf/openai/gpt-oss-120b')).toBe(128_000);
  });

  it('stays inside a small known window instead of lifting it to the old 120K', () => {
    // A 32K-token window gets 32K chars: about 8-21K tokens depending on the content.
    expect(coderContextCharsForWindow(32_000)).toBe(32_000);
    // A tiny window still keeps a working minimum.
    expect(coderContextCharsForWindow(8_000)).toBe(16_000);
  });

  it('treats a missing window as unknown', () => {
    expect(coderContextCharsForWindow(null)).toBe(120_000);
    expect(coderContextCharsForWindow(0)).toBe(120_000);
  });

  it('caps 1M-token models at 400K so every round does not resend megabytes', () => {
    expect(coderContextSizeLimit('cloudflare', '@cf/deepseek-ai/deepseek-v4.1-flash-1214')).toBe(
      400_000,
    );
    expect(coderContextSizeLimit('anthropic', 'claude-sonnet-4-6')).toBe(400_000);
  });
});
