/**
 * Workers AI model-catalog rules shared by the Worker (`env.AI.models()`) and
 * the CLI (the REST `/ai/models/search` endpoint). Both return the same model
 * objects: `name` is the `@cf/...` id runs take, `id` is an internal UUID, and
 * capabilities arrive as a `properties` array of `{ property_id, value }`.
 */

export interface CloudflareCatalogEntry {
  name?: string;
  task?: { id?: string; name?: string };
  properties?: Array<{ property_id?: string; value?: unknown }>;
}

function readProperty(model: CloudflareCatalogEntry, propertyId: string): unknown {
  if (!Array.isArray(model.properties)) return undefined;
  return model.properties.find((prop) => prop?.property_id === propertyId)?.value;
}

export function isCloudflareTextGenerationModel(model: CloudflareCatalogEntry): boolean {
  const taskId = model.task?.id?.toLowerCase() ?? '';
  const taskName = model.task?.name?.toLowerCase() ?? '';
  return taskId.includes('text-generation') || taskName.includes('text generation');
}

/**
 * Whether the model card advertises `function_calling`. Workers AI reports the
 * value as a string (`"true"`); accept the common truthy spellings.
 */
export function cloudflareModelHasFunctionCalling(model: CloudflareCatalogEntry): boolean {
  const raw = readProperty(model, 'function_calling');
  const text = typeof raw === 'string' ? raw.trim().toLowerCase() : raw;
  return text === true || text === 'true' || text === '1' || text === 'yes';
}

/**
 * Whether the model's `planned_deprecation_date` has passed. Workers AI answers
 * 410 for a retired model, and the catalog can list one until it is removed.
 */
export function isCloudflareModelRetired(model: CloudflareCatalogEntry, now = Date.now()): boolean {
  const raw = readProperty(model, 'planned_deprecation_date');
  if (typeof raw !== 'string' || !raw.trim()) return false;
  const at = Date.parse(raw.trim());
  return Number.isFinite(at) && at <= now;
}

/** The selectable `@cf/...` ids in a catalog: text generation, named, not retired. */
export function cloudflareSelectableModelIds(
  models: readonly CloudflareCatalogEntry[],
  now = Date.now(),
): string[] {
  return models
    .filter(isCloudflareTextGenerationModel)
    .filter((model) => !isCloudflareModelRetired(model, now))
    .map((model) => (typeof model.name === 'string' ? model.name.trim() : ''))
    .filter(Boolean);
}
