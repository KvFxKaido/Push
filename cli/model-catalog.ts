/**
 * Curated model lists per provider.
 * Free-text input is always accepted — these are suggestions, not constraints.
 */
import {
  CLOUDFLARE_DEFAULT_MODEL,
  CLOUDFLARE_MODELS,
  FIREWORKS_MODELS,
  OLLAMA_MODELS,
  OPENROUTER_MODELS,
  SAKANA_MODELS,
  SHARED_PROVIDER_DEFAULT_MODELS,
  SHARED_PROVIDER_MODEL_CATALOG,
  ZEN_MODELS,
  type SharedProviderModelId,
} from '../lib/provider-models.ts';
import {
  cloudflareModelHasFunctionCalling,
  cloudflareSelectableModelIds,
  type CloudflareCatalogEntry,
} from '../lib/cloudflare-models.ts';
import { ACCOUNT_PLACEHOLDER } from '../lib/provider-definition.ts';

export { FIREWORKS_MODELS, OLLAMA_MODELS, OPENROUTER_MODELS, SAKANA_MODELS, ZEN_MODELS };

// Workers AI isn't in the shared catalog: on the web it is a Worker binding, not a keyed provider.
export type ProviderId = SharedProviderModelId | 'cloudflare';

const CATALOG: Record<ProviderId, readonly string[]> = {
  ...SHARED_PROVIDER_MODEL_CATALOG,
  cloudflare: CLOUDFLARE_MODELS,
};

/** Default model per provider — provider.ts reads the same shared registry data. */
export const DEFAULT_MODELS: Record<ProviderId, string> = {
  ...SHARED_PROVIDER_DEFAULT_MODELS,
  cloudflare: CLOUDFLARE_DEFAULT_MODEL,
};

/**
 * Return the curated model list for a provider.
 * Unknown providers return an empty array.
 */
export function getCuratedModels(providerId: string): readonly string[] {
  return CATALOG[providerId as ProviderId] || [];
}

/**
 * Derive the /models endpoint from a provider streaming URL.
 * Works for OpenAI-compatible `/chat/completions` providers and direct
 * OpenAI's `/responses` endpoint.
 */
function deriveModelsUrl(chatUrl: string): string {
  return chatUrl.replace(/\/(?:chat\/completions|responses)\/?$/, '/models');
}

// Workers AI's OpenAI-compatible surface has no `/models` (it answers 405); the
// account catalog lives at `/ai/models/search`, filtered here to text models.
const WORKERS_AI_CHAT_PATH = /\/client\/v4\/accounts\/([^/{}]+)\/ai\/v1\/chat\/completions\/?$/;

function workersAiCatalogUrl(chatUrl: string): string | null {
  if (chatUrl.includes(ACCOUNT_PLACEHOLDER)) return null;
  let url: URL;
  try {
    url = new URL(chatUrl);
  } catch {
    return null;
  }
  if (url.hostname !== 'api.cloudflare.com' || !WORKERS_AI_CHAT_PATH.test(url.pathname))
    return null;
  url.pathname = url.pathname.replace(/\/ai\/v1\/chat\/completions\/?$/, '/ai/models/search');
  url.searchParams.set('task', 'Text Generation');
  url.searchParams.set('hide_experimental', 'true');
  url.searchParams.set('per_page', '1000');
  return url.toString();
}

interface ProviderConfig {
  id: string;
  url: string;
}

interface FetchModelsOptions {
  timeoutMs?: number;
}

interface FetchModelsResult {
  models: string[];
  source: 'live' | 'curated';
  error?: string;
  /** Models the live catalog says support native tool calls, when it says (Workers AI). */
  toolCalling?: string[];
}

interface ModelEntry {
  id?: string;
  name?: string;
  model?: string;
}

interface ModelsPayload {
  data?: ModelEntry[];
  models?: ModelEntry[];
  /** Cloudflare API envelope (Workers AI `/ai/models/search`). */
  result?: CloudflareCatalogEntry[];
}

/**
 * Fetch live model list from a provider's /models endpoint.
 * Returns { models: string[], source: 'live' | 'curated', error?: string }.
 * Falls back to curated list on any failure.
 */
export async function fetchModels(
  providerConfig: ProviderConfig,
  apiKey: string | undefined,
  { timeoutMs = 10_000 }: FetchModelsOptions = {},
): Promise<FetchModelsResult> {
  const providerId = providerConfig.id;
  const curated = getCuratedModels(providerId) as string[];

  const workersAiUrl = providerId === 'cloudflare' ? workersAiCatalogUrl(providerConfig.url) : null;
  if (providerId === 'cloudflare' && !workersAiUrl) {
    return { models: curated, source: 'curated' };
  }
  const modelsUrl = workersAiUrl ?? deriveModelsUrl(providerConfig.url);
  // If URL didn't change (no /chat/completions to replace), skip live fetch
  if (modelsUrl === providerConfig.url) {
    return { models: curated, source: 'curated' };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    if (providerId === 'openrouter') {
      headers['HTTP-Referer'] = process.env.PUSH_OPENROUTER_REFERER || 'https://push.local';
    }
    const response = await fetch(modelsUrl, { method: 'GET', headers, signal: controller.signal });
    if (!response.ok) {
      return { models: curated, source: 'curated', error: `HTTP ${response.status}` };
    }

    const payload: ModelsPayload = await response.json();

    // OpenAI-compatible: { data: [{ id: "model-name" }, ...] }
    // Ollama native: { models: [{ name: "model-name" }, ...] }
    let ids: string[] = [];
    let toolCalling: string[] | undefined;
    if (workersAiUrl) {
      const catalog = Array.isArray(payload.result) ? payload.result : [];
      ids = cloudflareSelectableModelIds(catalog);
      toolCalling = cloudflareSelectableModelIds(catalog.filter(cloudflareModelHasFunctionCalling));
    } else if (Array.isArray(payload.data)) {
      ids = payload.data.map((m: ModelEntry) => m.id || m.name || '').filter(Boolean);
    } else if (Array.isArray(payload.models)) {
      ids = payload.models.map((m: ModelEntry) => m.name || m.id || m.model || '').filter(Boolean);
    }

    if (ids.length === 0) {
      return { models: curated, source: 'curated', error: 'empty response' };
    }

    // De-duplicate while preserving first occurrence.
    ids = [...new Set(ids)];

    // Sort: put curated models first (in their original order), then remaining
    const curatedSet = new Set(curated);
    const extra = ids.filter((id: string) => !curatedSet.has(id)).sort();
    // Keep curated order for known models, append discovered ones. Fireworks /v1/models returns
    // only the account's narrow subset, so surface the full curated list (every slug verified
    // callable) — union, not intersect. Other providers' /models already return their full catalog,
    // so keep the intersect (curated entries they no longer serve stay hidden).
    const orderedCurated =
      providerId === 'fireworks' ? curated : curated.filter((id: string) => ids.includes(id));
    const merged = [
      ...orderedCurated,
      ...extra.filter((id: string) => !orderedCurated.includes(id)),
    ];

    return toolCalling
      ? { models: merged, source: 'live', toolCalling }
      : { models: merged, source: 'live' };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof Error && err.name === 'AbortError') {
      return { models: curated, source: 'curated', error: 'timeout' };
    }
    return { models: curated, source: 'curated', error: message };
  } finally {
    clearTimeout(timeout);
  }
}

// Providers whose curated list is a poor stand-in for what the account can run,
// so the pickers show the live list once it has been fetched.
const LIVE_MODEL_PROVIDERS = new Set(['cloudflare']);
/** How long a failed live fetch is left alone before the next prime tries again. */
export const LIVE_MODELS_RETRY_MS = 60_000;
/**
 * How long a prime waits on the catalog unless the caller says otherwise. A
 * caller that joins a prime already in flight inherits that prime's timeout, so
 * this is also the longest a turn can be held (`awaitLiveModelsForTurn`).
 */
export const LIVE_MODELS_PRIME_TIMEOUT_MS = 5_000;
const liveModels = new Map<string, readonly string[]>();
const liveToolCalling = new Map<string, ReadonlySet<string>>();
const pendingLiveModels = new Map<string, Promise<void>>();
/** When each provider's last live fetch failed; cleared by a successful one. */
const liveModelsFailedAt = new Map<string, number>();

/** The models a picker offers: the fetched live list when there is one, else the curated list. */
export function getModelChoices(providerId: string): readonly string[] {
  return liveModels.get(providerId) ?? getCuratedModels(providerId);
}

interface PrimeLiveModelsOptions extends FetchModelsOptions {
  /** Clock override for tests. */
  now?: number;
}

/**
 * Fetch and cache the live model list for a provider that uses one, once per
 * process. Never rejects: on failure the pickers keep the curated list, and the
 * next attempt waits `LIVE_MODELS_RETRY_MS` so a caller that awaits this (the
 * daemon's `list_providers`) is not held up by an unreachable catalog each time.
 */
export function primeLiveModels(
  providerConfig: ProviderConfig,
  apiKey: string | undefined,
  options: PrimeLiveModelsOptions = {},
): Promise<void> {
  const providerId = providerConfig.id;
  if (!LIVE_MODEL_PROVIDERS.has(providerId) || liveModels.has(providerId)) {
    return Promise.resolve();
  }
  const pending = pendingLiveModels.get(providerId);
  if (pending) return pending;
  const now = options.now ?? Date.now();
  const failedAt = liveModelsFailedAt.get(providerId);
  if (failedAt !== undefined && now - failedAt < LIVE_MODELS_RETRY_MS) {
    return Promise.resolve();
  }
  const noteFailure = (error: string) => {
    liveModelsFailedAt.set(providerId, now);
    // stderr: CLI stdout is reserved for user output and --json payloads.
    console.error(
      JSON.stringify({
        level: 'warn',
        event: 'live_models_fetch_failed',
        provider: providerId,
        error,
        retryAfterMs: LIVE_MODELS_RETRY_MS,
      }),
    );
  };
  const run = fetchModels(providerConfig, apiKey, {
    timeoutMs: options.timeoutMs ?? LIVE_MODELS_PRIME_TIMEOUT_MS,
  })
    .then((result) => {
      if (result.source === 'live') {
        liveModels.set(providerId, result.models);
        if (result.toolCalling) liveToolCalling.set(providerId, new Set(result.toolCalling));
        liveModelsFailedAt.delete(providerId);
      } else if (result.error) {
        // No error means nothing was asked (no account id): not a failure.
        noteFailure(result.error);
      }
    })
    .catch((err: unknown) => noteFailure(err instanceof Error ? err.message : String(err)))
    .finally(() => pendingLiveModels.delete(providerId));
  pendingLiveModels.set(providerId, run);
  return run;
}

/**
 * Hold a turn until the provider's live catalog has settled, so the turn picks
 * its tool protocol from the catalog instead of the cold-cache denial. Joins a
 * prime already in flight (the REPL and inline TUI start one in the background)
 * or starts one; resolves at once for providers without a live catalog, when
 * the catalog is cached, and inside the retry window after a failure.
 *
 * A cancelled turn stops waiting immediately. The fetch itself is shared across
 * turns and is left running, so the next turn finds the catalog cached.
 */
export async function awaitLiveModelsForTurn(
  providerConfig: ProviderConfig,
  apiKey: string | undefined,
  signal?: AbortSignal,
): Promise<void> {
  if (!LIVE_MODEL_PROVIDERS.has(providerConfig.id) || signal?.aborted) return;
  const prime = primeLiveModels(providerConfig, apiKey);
  if (!signal) return prime;
  let onAbort: (() => void) | undefined;
  const cancelled = new Promise<'cancelled'>((resolve) => {
    onAbort = () => resolve('cancelled');
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    const outcome = await Promise.race([prime, cancelled]);
    if (outcome === 'cancelled') {
      // stderr: CLI stdout is reserved for user output and --json payloads.
      console.error(
        JSON.stringify({
          level: 'info',
          event: 'live_models_wait_cancelled',
          provider: providerConfig.id,
        }),
      );
    }
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

/** Models the fetched live catalog marks as supporting native tool calls, if it has been fetched. */
export function getLiveToolCallingModels(providerId: string): ReadonlySet<string> | undefined {
  return liveToolCalling.get(providerId);
}

export function resetLiveModelsForTests(): void {
  liveModels.clear();
  liveToolCalling.clear();
  pendingLiveModels.clear();
  liveModelsFailedAt.clear();
}
