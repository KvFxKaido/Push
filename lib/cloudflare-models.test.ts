import { describe, expect, it } from 'vitest';
import {
  cloudflareModelHasFunctionCalling,
  cloudflareSelectableModelIds,
  isCloudflareModelRetired,
  isCloudflareTextGenerationModel,
} from './cloudflare-models';

const text = { id: 'c329a1f9-uuid', name: 'Text Generation' };
const NOW = Date.parse('2026-12-20T00:00:00Z');

describe('Workers AI catalog rules', () => {
  it('recognises text generation by task name or by a text-generation task id', () => {
    expect(isCloudflareTextGenerationModel({ task: text })).toBe(true);
    expect(isCloudflareTextGenerationModel({ task: { id: 'text-generation' } })).toBe(true);
    expect(
      isCloudflareTextGenerationModel({ task: { name: 'Automatic Speech Recognition' } }),
    ).toBe(false);
    expect(isCloudflareTextGenerationModel({})).toBe(false);
  });

  it('reads function_calling from the properties array', () => {
    const fc = (value: unknown) => ({ properties: [{ property_id: 'function_calling', value }] });
    expect(cloudflareModelHasFunctionCalling(fc('true'))).toBe(true);
    expect(cloudflareModelHasFunctionCalling(fc(' TRUE '))).toBe(true);
    expect(cloudflareModelHasFunctionCalling(fc(true))).toBe(true);
    expect(cloudflareModelHasFunctionCalling(fc('false'))).toBe(false);
    expect(cloudflareModelHasFunctionCalling({})).toBe(false);
  });

  it('treats a passed planned_deprecation_date as retired, and a future one as live', () => {
    const dated = (value: unknown) => ({
      properties: [{ property_id: 'planned_deprecation_date', value }],
    });
    expect(isCloudflareModelRetired(dated('2026-11-20'), NOW)).toBe(true);
    expect(isCloudflareModelRetired(dated('2026-12-28'), NOW)).toBe(false);
    expect(isCloudflareModelRetired(dated('not a date'), NOW)).toBe(false);
    expect(isCloudflareModelRetired({}, NOW)).toBe(false);
  });

  it('selects named, unretired text models', () => {
    expect(
      cloudflareSelectableModelIds(
        [
          { name: ' @cf/zai-org/glm-5.3 ', task: text },
          { name: '@cf/openai/whisper', task: { name: 'Automatic Speech Recognition' } },
          {
            name: '@cf/qwen/qwen3-30b-a3b-fp8',
            task: text,
            properties: [{ property_id: 'planned_deprecation_date', value: '2026-11-20' }],
          },
          { task: text },
        ],
        NOW,
      ),
    ).toEqual(['@cf/zai-org/glm-5.3']);
  });
});
