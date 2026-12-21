import { describe, expect, it } from 'vitest';
import { coderContextSizeLimit } from './coder-agent';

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

  it('never goes below 120K', () => {
    // deepseek (non-v4) resolves to 128,000 tokens; anything under 120,000 chars is lifted to it.
    expect(coderContextSizeLimit('deepseek', 'deepseek-chat')).toBeGreaterThanOrEqual(120_000);
  });

  it('caps 1M-token models at 400K so every round does not resend megabytes', () => {
    expect(coderContextSizeLimit('cloudflare', '@cf/deepseek-ai/deepseek-v4.1-flash-1214')).toBe(
      400_000,
    );
    expect(coderContextSizeLimit('anthropic', 'claude-sonnet-4-6')).toBe(400_000);
  });
});
