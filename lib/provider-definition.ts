/**
 * Shared provider definitions.
 *
 * `ALL_PROVIDERS` in provider-contract.ts owns the id vocabulary. This module
 * owns provider metadata that should not be re-keyed by hand across web, CLI,
 * and Worker surfaces: display names, native wire shape, and fallback policy.
 *
 * Some provider behavior is still intentionally imperative. Stream factories
 * live next to their concrete adapters, and model-dependent transport splits
 * (Zen Go Anthropic routes) stay behind the capability/profile gates that can
 * inspect the selected model.
 */

import { ALL_PROVIDERS, type AIProviderType } from './provider-contract.ts';
import {
  ANTHROPIC_DEFAULT_MODEL,
  ANTHROPIC_MODELS,
  CLOUDFLARE_DEFAULT_MODEL,
  CLOUDFLARE_MODELS,
  CLOUDFLARE_GATEWAY_DEFAULT_MODEL,
  CLOUDFLARE_GATEWAY_MODELS,
  DEEPSEEK_DEFAULT_MODEL,
  DEEPSEEK_MODELS,
  FIREWORKS_DEFAULT_MODEL,
  FIREWORKS_MODELS,
  GOOGLE_DEFAULT_MODEL,
  GOOGLE_MODELS,
  OLLAMA_DEFAULT_MODEL,
  OLLAMA_MODELS,
  OPENAI_DEFAULT_MODEL,
  OPENAI_MODELS,
  OPENROUTER_DEFAULT_MODEL,
  OPENROUTER_MODELS,
  SAKANA_DEFAULT_MODEL,
  SAKANA_MODELS,
  XAI_DEFAULT_MODEL,
  XAI_MODELS,
  ZAI_DEFAULT_MODEL,
  ZAI_MODELS,
  KIMI_DEFAULT_MODEL,
  KIMI_MODELS,
  HUGGINGFACE_DEFAULT_MODEL,
  HUGGINGFACE_MODELS,
  ZEN_DEFAULT_MODEL,
  ZEN_MODELS,
} from './provider-models.ts';

/**
 * Wire shape for streaming + request bodies.
 *
 * - `openai-compat`: OpenAI Chat Completions schema; consume via
 *   `lib/openai-sse-pump.ts`. Used by OpenAI-compatible providers
 *   (OpenRouter, Zen, etc.).
 * - `openai-responses`: OpenAI Responses schema; consume via
 *   `lib/openai-responses-sse-pump.ts`.
 * - `anthropic`: Anthropic Messages API (`/v1/messages`); translate via
 *   `lib/anthropic-bridge.ts`. Signed reasoning blocks must round-trip with
 *   signatures intact when extended thinking is used.
 * - `gemini`: Google Generative Language API
 *   (`/v1beta/models/{model}:streamGenerateContent`). Distinct request body
 *   (`contents[].parts[]`, `systemInstruction` field) and auth shape.
 */
export type ProviderStreamShape = 'openai-compat' | 'openai-responses' | 'anthropic' | 'gemini';

export type RealProviderId = Exclude<AIProviderType, 'demo'>;
export type DirectProviderId = Extract<RealProviderId, 'openai' | 'anthropic' | 'google'>;

export type ProviderToolNamingFamily = 'kimi-k3' | 'search-replace-edit-file';

export interface ProviderToolNamingDefinition {
  /** Stable family handle for tests and telemetry. */
  readonly family: ProviderToolNamingFamily;
  /** Model ids are matched after lower-casing; aggregator prefixes are retained. */
  readonly modelPattern: RegExp;
  /** Model-visible name for the exact search/replace edit primitive. */
  readonly searchReplacePublicName: string;
}

/**
 * Provider/model-family naming for the exact search/replace primitive.
 *
 * This registry is model-driven rather than provider-id-only because Kimi,
 * DeepSeek, and GLM are also served through aggregators such as OpenRouter,
 * Ollama, Zen, and Workers AI. Runtime dispatch remains canonical; only the
 * advertised native-function name changes to match the family's trained
 * vocabulary.
 */
export const PROVIDER_TOOL_NAMING_DEFINITIONS: readonly ProviderToolNamingDefinition[] = [
  {
    family: 'kimi-k3',
    modelPattern: /\bkimi[-_.]?k3\b/i,
    searchReplacePublicName: 'Edit',
  },
  {
    family: 'search-replace-edit-file',
    modelPattern: /(?:\bdeepseek\b|\bglm[-_.]?5(?:\b|[._-]))/i,
    searchReplacePublicName: 'edit_file',
  },
];

export function getProviderToolNamingFamily(
  _provider: AIProviderType | string | null | undefined,
  model: string | null | undefined,
): ProviderToolNamingFamily | null {
  const normalizedModel = model?.trim().toLowerCase() ?? '';
  if (!normalizedModel) return null;
  return (
    PROVIDER_TOOL_NAMING_DEFINITIONS.find((definition) =>
      definition.modelPattern.test(normalizedModel),
    )?.family ?? null
  );
}

/** Resolve a model-facing schema name without changing canonical dispatch. */
export function getProviderToolPublicName(
  provider: AIProviderType | string | null | undefined,
  model: string | null | undefined,
  defaultPublicName: string,
): string {
  if (defaultPublicName !== 'replace' && defaultPublicName !== 'edit_file') {
    return defaultPublicName;
  }
  const family = getProviderToolNamingFamily(provider, model);
  return (
    PROVIDER_TOOL_NAMING_DEFINITIONS.find((definition) => definition.family === family)
      ?.searchReplacePublicName ?? defaultPublicName
  );
}

/** Stands for the account id in a per-account CLI `defaultUrl` until one is set. */
export const ACCOUNT_PLACEHOLDER = '{account}';

export interface ProviderCliDefinition {
  /** CLI/provider picker declaration order. */
  readonly order: number;
  /** Default upstream URL for the CLI when no URL env override is present. */
  readonly defaultUrl: string;
  /** Env vars checked live, in order, for URL overrides. */
  readonly urlEnvVars: readonly string[];
  /** Env var checked live for the model override. */
  readonly modelEnvVar: string;
  /** Optional CLI-only key aliases layered over the shared provider aliases. */
  readonly apiKeyEnvVars?: readonly string[];
  /** Env vars checked live, in order, for the account id that fills `{account}`
   *  in `defaultUrl`. Only for providers whose endpoint is per-account. */
  readonly accountEnvVars?: readonly string[];
}

export interface ProviderIconDefinition {
  /** Small provider mark used by app settings and provider pickers. */
  readonly src: string;
  readonly alt: string;
  /** Text fallback when the remote logo cannot load. */
  readonly fallbackText: string;
}

export interface ProviderSettingsDefinition {
  /** Provider description shown in app settings and provider summaries. */
  readonly description: string;
  /** User-facing env var name for BYOK/setup copy. */
  readonly envKey: string;
  /** User-facing setup URL or deployment hint. */
  readonly envUrl: string;
  /** Context window used by the role-model summaries in Settings. */
  readonly modelContextWindow: number;
  /** Local storage key for user-entered API keys, when the provider uses one. */
  readonly keyStorageKey?: string;
  /** Local storage key for the selected model. */
  readonly modelStorageKey?: string;
  /** Built-in key settings order. Omitted for separate/private settings panels. */
  readonly builtInOrder?: number;
  readonly keyPlaceholder?: string;
  readonly keySaveLabel?: string;
  readonly keyHint?: string;
  /**
   * Present when gateway BYOK covers this provider only PARTIALLY: some model
   * families authenticate in a way the AI Gateway cannot inject for a custom
   * provider (injection sets `Authorization` only). Settings must then keep
   * offering the key input alongside the "Key in gateway" state instead of
   * declaring a local key unused — the note explains which models still need
   * it. Consumer: `ProviderKeySection` via `BUILT_IN_SETTINGS_PROVIDER_META`.
   */
  readonly byokPartialNote?: string;
}

export interface ProviderDefinition {
  /** Stable provider id from `ALL_PROVIDERS`, excluding the non-network demo mode. */
  readonly id: RealProviderId;
  /** Human-readable Settings UI name. */
  readonly displayName: string;
  /** Optional legacy/runtime name where timeout copy historically differed. */
  readonly timeoutDisplayName?: string;
  /** SSE/request translator selector for the provider's default/native route. */
  readonly streamShape: ProviderStreamShape;
  /** Eligible for the initial automatic "first configured provider" pick. */
  readonly initialFallbackEligible: boolean;
  /** Eligible as a same-wire-shape backup after a provider fails mid-turn. */
  readonly failoverEligible: boolean;
  /** Uses a native PushStream adapter and outer iteration timeout/telemetry wrap. */
  readonly adapterRouted: boolean;
  /** Provider route consumes neutral content blocks by default. */
  readonly contentBlocksByDefault?: boolean;
  /** Provider route carries signed reasoning blocks by default. */
  readonly reasoningBlocksByDefault?: boolean;
  /**
   * Base URL for direct/shared adapters that have a stable upstream endpoint.
   * Private/external endpoint providers can leave this undefined because their
   * runtime base is user-configured or Worker-bound.
   */
  readonly baseUrl?: string;
  /** Default model for static catalog-backed providers. MUST appear in `models`. */
  readonly defaultModel?: string;
  /** Curated model id list for UI dropdowns. Free-text entry still allowed. */
  readonly models?: readonly string[];
  /**
   * Environment variable names to try, in order. The CLI consumes this from
   * `process.env`; the Worker consumes the first matching secret it supports.
   */
  readonly apiKeyEnvVars?: readonly string[];
  /** Worker proxy chat path used by the web app, e.g. `/api/openai/chat`. */
  readonly webProxyPath?: string;
  /** Worker proxy models path used by the web app, e.g. `/api/openai/models`. */
  readonly modelsProxyPath?: string;
  /** CLI runtime config when this provider ships in the local binary. */
  readonly cli?: ProviderCliDefinition;
  /** App/provider-picker icon metadata. */
  readonly icon: ProviderIconDefinition;
  /** App settings metadata shared with provider summaries and storage helpers. */
  readonly settings: ProviderSettingsDefinition;
}

/**
 * Registry order is policy order, not the raw id-vocabulary order. It preserves
 * the existing failover ordering.
 */
export const PROVIDER_DEFINITIONS: readonly ProviderDefinition[] = [
  {
    id: 'ollama',
    displayName: 'Ollama',
    timeoutDisplayName: 'Ollama Cloud',
    streamShape: 'openai-compat',
    initialFallbackEligible: true,
    failoverEligible: true,
    adapterRouted: true,
    defaultModel: OLLAMA_DEFAULT_MODEL,
    models: OLLAMA_MODELS,
    apiKeyEnvVars: ['PUSH_OLLAMA_API_KEY', 'OLLAMA_API_KEY', 'VITE_OLLAMA_API_KEY'],
    webProxyPath: '/api/ollama/chat',
    modelsProxyPath: '/api/ollama/models',
    icon: {
      src: 'https://models.dev/logos/ollama-cloud.svg',
      alt: 'Ollama logo',
      fallbackText: 'O',
    },
    settings: {
      description: 'Ollama — run open models locally or on cloud GPUs (OpenAI-compatible)',
      envKey: 'VITE_OLLAMA_API_KEY',
      envUrl: 'http://localhost:11434',
      modelContextWindow: 131_072,
      keyStorageKey: 'ollama_api_key',
      modelStorageKey: 'ollama_model',
      builtInOrder: 10,
      keyPlaceholder: 'Ollama API key',
      keySaveLabel: 'Save Ollama key',
      keyHint: 'Ollama API key (local or cloud).',
    },
    cli: {
      order: 10,
      defaultUrl: 'https://ollama.com/v1/chat/completions',
      urlEnvVars: ['PUSH_OLLAMA_URL', 'OLLAMA_API_URL'],
      modelEnvVar: 'PUSH_OLLAMA_MODEL',
    },
  },
  {
    id: 'openrouter',
    displayName: 'OpenRouter',
    streamShape: 'openai-responses',
    initialFallbackEligible: true,
    failoverEligible: true,
    adapterRouted: true,
    baseUrl: 'https://openrouter.ai/api/v1/responses',
    defaultModel: OPENROUTER_DEFAULT_MODEL,
    models: OPENROUTER_MODELS,
    apiKeyEnvVars: ['PUSH_OPENROUTER_API_KEY', 'OPENROUTER_API_KEY', 'VITE_OPENROUTER_API_KEY'],
    webProxyPath: '/api/openrouter/chat',
    modelsProxyPath: '/api/openrouter/models',
    icon: {
      src: 'https://models.dev/logos/openrouter.svg',
      alt: 'OpenRouter logo',
      fallbackText: 'OR',
    },
    settings: {
      description:
        'OpenRouter — Access 50+ models including Claude, GPT-4, Gemini, with optional BYOK routing via your OpenRouter account',
      envKey: 'VITE_OPENROUTER_API_KEY',
      envUrl: 'https://openrouter.ai',
      modelContextWindow: 200_000,
      keyStorageKey: 'openrouter_api_key',
      modelStorageKey: 'openrouter_model',
      builtInOrder: 20,
      keyPlaceholder: 'OpenRouter API key',
      keySaveLabel: 'Save OpenRouter key',
      keyHint:
        'OpenRouter API key from openrouter.ai. BYOK works too: keep provider-native keys in your OpenRouter account, then use your OpenRouter key here.',
    },
    cli: {
      order: 20,
      defaultUrl: 'https://openrouter.ai/api/v1/responses',
      urlEnvVars: ['PUSH_OPENROUTER_URL'],
      modelEnvVar: 'PUSH_OPENROUTER_MODEL',
    },
  },
  {
    id: 'zai',
    displayName: 'Z.ai',
    streamShape: 'openai-compat',
    initialFallbackEligible: true,
    failoverEligible: true,
    adapterRouted: true,
    baseUrl: 'https://api.z.ai/api/paas/v4/chat/completions',
    defaultModel: ZAI_DEFAULT_MODEL,
    models: ZAI_MODELS,
    apiKeyEnvVars: ['PUSH_ZAI_API_KEY', 'ZAI_API_KEY', 'VITE_ZAI_API_KEY'],
    webProxyPath: '/api/zai/chat',
    modelsProxyPath: '/api/zai/models',
    icon: {
      src: 'https://docs.z.ai/favicon.ico',
      alt: 'Z.ai logo',
      fallbackText: 'Z',
    },
    settings: {
      description:
        'Z.ai direct - GLM coding and agent models through the OpenAI-compatible Chat Completions API',
      envKey: 'VITE_ZAI_API_KEY',
      envUrl: 'https://api.z.ai/api/paas/v4',
      modelContextWindow: 1_000_000,
      keyStorageKey: 'zai_api_key',
      modelStorageKey: 'zai_model',
      builtInOrder: 25,
      keyPlaceholder: 'Z.ai API key',
      keySaveLabel: 'Save Z.ai key',
      keyHint: 'Z.ai API key from the Z.ai Open Platform.',
    },
    cli: {
      order: 25,
      defaultUrl: 'https://api.z.ai/api/paas/v4/chat/completions',
      urlEnvVars: ['PUSH_ZAI_URL', 'ZAI_API_URL'],
      modelEnvVar: 'PUSH_ZAI_MODEL',
    },
  },
  {
    id: 'kimi',
    displayName: 'Kimi',
    streamShape: 'openai-compat',
    initialFallbackEligible: true,
    failoverEligible: true,
    adapterRouted: true,
    baseUrl: 'https://api.moonshot.ai/v1/chat/completions',
    defaultModel: KIMI_DEFAULT_MODEL,
    models: KIMI_MODELS,
    apiKeyEnvVars: ['PUSH_KIMI_API_KEY', 'MOONSHOT_API_KEY', 'KIMI_API_KEY', 'VITE_KIMI_API_KEY'],
    webProxyPath: '/api/kimi/chat',
    modelsProxyPath: '/api/kimi/models',
    icon: {
      src: 'https://platform.kimi.ai/favicon.ico',
      alt: 'Kimi logo',
      fallbackText: 'K',
    },
    settings: {
      description:
        'Kimi direct - K2 coding and agent models through the OpenAI-compatible Chat Completions API',
      envKey: 'VITE_KIMI_API_KEY',
      envUrl: 'https://platform.kimi.ai',
      modelContextWindow: 262_144,
      keyStorageKey: 'kimi_api_key',
      modelStorageKey: 'kimi_model',
      builtInOrder: 24,
      keyPlaceholder: 'Kimi API key',
      keySaveLabel: 'Save Kimi key',
      keyHint: 'Kimi API key from the Kimi Developer Platform.',
    },
    cli: {
      order: 24,
      defaultUrl: 'https://api.moonshot.ai/v1/chat/completions',
      urlEnvVars: ['PUSH_KIMI_URL', 'KIMI_API_URL'],
      modelEnvVar: 'PUSH_KIMI_MODEL',
    },
  },
  {
    id: 'huggingface',
    displayName: 'Hugging Face',
    streamShape: 'openai-compat',
    initialFallbackEligible: true,
    failoverEligible: true,
    adapterRouted: true,
    baseUrl: 'https://router.huggingface.co/v1/chat/completions',
    defaultModel: HUGGINGFACE_DEFAULT_MODEL,
    models: HUGGINGFACE_MODELS,
    apiKeyEnvVars: [
      'PUSH_HUGGINGFACE_API_KEY',
      'HF_TOKEN',
      'HUGGINGFACE_API_KEY',
      'VITE_HUGGINGFACE_API_KEY',
    ],
    webProxyPath: '/api/huggingface/chat',
    modelsProxyPath: '/api/huggingface/models',
    icon: {
      src: 'https://huggingface.co/favicon.ico',
      alt: 'Hugging Face logo',
      fallbackText: 'HF',
    },
    settings: {
      description:
        'Hugging Face Inference Providers - open-weight models from many hosts through the OpenAI-compatible router',
      envKey: 'VITE_HUGGINGFACE_API_KEY',
      envUrl: 'https://router.huggingface.co/v1',
      modelContextWindow: 262_144,
      keyStorageKey: 'huggingface_api_key',
      modelStorageKey: 'huggingface_model',
      builtInOrder: 26,
      keyPlaceholder: 'Hugging Face token (hf_...)',
      keySaveLabel: 'Save Hugging Face token',
      keyHint:
        'Hugging Face access token with Inference Providers permission (hf.co/settings/tokens).',
    },
    cli: {
      order: 26,
      defaultUrl: 'https://router.huggingface.co/v1/chat/completions',
      urlEnvVars: ['PUSH_HUGGINGFACE_URL', 'HUGGINGFACE_API_URL'],
      modelEnvVar: 'PUSH_HUGGINGFACE_MODEL',
    },
  },
  {
    id: 'cloudflare',
    displayName: 'Cloudflare Workers AI',
    streamShape: 'openai-compat',
    initialFallbackEligible: true,
    failoverEligible: true,
    adapterRouted: true,
    defaultModel: CLOUDFLARE_DEFAULT_MODEL,
    models: CLOUDFLARE_MODELS,
    webProxyPath: '/api/cloudflare/chat',
    modelsProxyPath: '/api/cloudflare/models',
    icon: {
      src: 'https://models.dev/logos/cloudflare.svg',
      alt: 'Cloudflare logo',
      fallbackText: 'CF',
    },
    settings: {
      description:
        'Cloudflare Workers AI via native Worker binding (`env.AI`) with no browser API key',
      envKey: 'CLOUDFLARE_WORKERS_AI_BINDING',
      envUrl: 'Worker binding',
      modelContextWindow: 131_072,
      modelStorageKey: 'cloudflare_model',
    },
    // The CLI has no Worker binding, so it calls Workers AI's OpenAI-compatible
    // REST endpoint with a Cloudflare API token (Workers AI permission). The
    // gateway can't inject that token: Workers AI isn't a BYOK provider.
    cli: {
      order: 125,
      defaultUrl: 'https://api.cloudflare.com/client/v4/accounts/{account}/ai/v1/chat/completions',
      urlEnvVars: ['PUSH_CLOUDFLARE_URL'],
      modelEnvVar: 'PUSH_CLOUDFLARE_MODEL',
      apiKeyEnvVars: ['PUSH_CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_API_TOKEN'],
      accountEnvVars: [
        'PUSH_CLOUDFLARE_ACCOUNT_ID',
        'CLOUDFLARE_ACCOUNT_ID',
        'CF_AI_GATEWAY_ACCOUNT_ID',
      ],
    },
  },
  {
    // Cloudflare AI Gateway unified `/compat` endpoint (AIG v2 Path 2 spike):
    // a dedicated compat credential routes `{gateway-provider}/{model}` ids to
    // OpenAI / Anthropic / Google / Workers AI upstreams with gateway BYOK or
    // unified billing. Gateway-hop authentication remains a separate
    // `CF_AI_GATEWAY_TOKEN`. Deliberately NOT fallback/failover eligible: routing a round
    // here changes who gets billed, so the provider is only ever an explicit
    // user pick. Web-only for now — the compat URL embeds the account id and
    // gateway slug, which the CLI has no config surface for yet.
    id: 'cloudflare-gateway',
    displayName: 'Cloudflare AI Gateway',
    streamShape: 'openai-compat',
    initialFallbackEligible: false,
    failoverEligible: false,
    adapterRouted: true,
    defaultModel: CLOUDFLARE_GATEWAY_DEFAULT_MODEL,
    models: CLOUDFLARE_GATEWAY_MODELS,
    apiKeyEnvVars: ['CF_AI_GATEWAY_COMPAT_TOKEN', 'VITE_CLOUDFLARE_GATEWAY_COMPAT_TOKEN'],
    webProxyPath: '/api/cloudflare-gateway/chat',
    modelsProxyPath: '/api/cloudflare-gateway/models',
    icon: {
      src: 'https://models.dev/logos/cloudflare.svg',
      alt: 'Cloudflare AI Gateway logo',
      fallbackText: 'CG',
    },
    settings: {
      description:
        'Cloudflare AI Gateway unified catalog — a dedicated /compat credential routes OpenAI, Anthropic, Google, and Workers AI models through stored BYOK keys or unified billing; gateway authentication is configured separately',
      envKey: 'VITE_CLOUDFLARE_GATEWAY_COMPAT_TOKEN',
      envUrl: 'https://gateway.ai.cloudflare.com',
      modelContextWindow: 200_000,
      keyStorageKey: 'cloudflare-gateway_api_key',
      modelStorageKey: 'cloudflare-gateway_model',
      builtInOrder: 130,
      keyPlaceholder: 'Cloudflare /compat API token (AI Gateway Run permission)',
      keySaveLabel: 'Save Cloudflare /compat token',
      keyHint:
        'Cloudflare API token used as the /compat Authorization credential. Authenticated gateways also need the separate CF_AI_GATEWAY_TOKEN secret for cf-aig-authorization. Provider keys stay in the gateway (BYOK) or bill through prepaid Gateway credits.',
    },
  },
  {
    id: 'zen',
    displayName: 'OpenCode Zen',
    streamShape: 'openai-compat',
    initialFallbackEligible: true,
    failoverEligible: true,
    adapterRouted: true,
    defaultModel: ZEN_DEFAULT_MODEL,
    models: ZEN_MODELS,
    apiKeyEnvVars: ['PUSH_ZEN_API_KEY', 'ZEN_API_KEY', 'VITE_ZEN_API_KEY'],
    webProxyPath: '/api/zen/chat',
    modelsProxyPath: '/api/zen/models',
    icon: {
      src: 'https://models.dev/logos/opencode.svg',
      alt: 'OpenCode Zen logo',
      fallbackText: 'Z',
    },
    settings: {
      description: 'OpenCode Zen routing API (Chat Completions, Messages and Responses per model)',
      envKey: 'VITE_ZEN_API_KEY',
      envUrl: 'https://opencode.ai/zen',
      modelContextWindow: 200_000,
      keyStorageKey: 'zen_api_key',
      modelStorageKey: 'zen_model',
      builtInOrder: 80,
      keyPlaceholder: 'Zen API key',
      keySaveLabel: 'Save OpenCode Zen key',
      keyHint: 'OpenCode Zen API key for https://opencode.ai/zen.',
      // Go is a SEPARATE OpenCode service (subscription pool) from
      // pay-as-you-go Zen — don't consolidate them in copy. Its MiniMax/Qwen
      // families are published under @ai-sdk/anthropic and authenticate via
      // `x-api-key` on /zen/go/v1/messages — which gateway BYOK cannot inject
      // (Authorization only). Those models keep using the caller's key; do
      // NOT treat a saved OpenCode key as redundant just because the gateway
      // holds one.
      byokPartialNote:
        'Go — OpenCode’s separate subscription service — includes MiniMax and Qwen models that authenticate with x-api-key, which the gateway cannot inject. The server covers them when deployed with the Secrets Store binding; a key saved here takes precedence.',
    },
    cli: {
      order: 30,
      defaultUrl: 'https://opencode.ai/zen/v1/chat/completions',
      urlEnvVars: ['PUSH_ZEN_URL'],
      modelEnvVar: 'PUSH_ZEN_MODEL',
      apiKeyEnvVars: [
        'PUSH_ZEN_API_KEY',
        'ZEN_API_KEY',
        'OPENCODE_API_KEY',
        'VITE_ZEN_API_KEY',
        'VITE_OPENCODE_API_KEY',
      ],
    },
  },
  {
    id: 'fireworks',
    displayName: 'Fireworks AI',
    streamShape: 'openai-responses',
    initialFallbackEligible: true,
    failoverEligible: true,
    adapterRouted: true,
    baseUrl: 'https://api.fireworks.ai/inference/v1/responses',
    defaultModel: FIREWORKS_DEFAULT_MODEL,
    models: FIREWORKS_MODELS,
    apiKeyEnvVars: ['PUSH_FIREWORKS_API_KEY', 'FIREWORKS_API_KEY', 'VITE_FIREWORKS_API_KEY'],
    webProxyPath: '/api/fireworks/chat',
    modelsProxyPath: '/api/fireworks/models',
    icon: {
      src: 'https://fireworks.ai/favicon.ico',
      alt: 'Fireworks AI logo',
      fallbackText: 'FW',
    },
    settings: {
      description: 'Fireworks AI — OpenAI Responses-native serverless inference API',
      envKey: 'VITE_FIREWORKS_API_KEY',
      envUrl: 'https://api.fireworks.ai/inference/v1',
      modelContextWindow: 128_000,
      keyStorageKey: 'fireworks_api_key',
      modelStorageKey: 'fireworks_model',
      builtInOrder: 110,
      keyPlaceholder: 'Fireworks AI API key',
      keySaveLabel: 'Save Fireworks AI key',
      keyHint:
        'Fireworks AI API key from fireworks.ai. Direct /v1/responses with MCP-style tool support.',
    },
    cli: {
      order: 60,
      defaultUrl: 'https://api.fireworks.ai/inference/v1/responses',
      urlEnvVars: ['PUSH_FIREWORKS_URL'],
      modelEnvVar: 'PUSH_FIREWORKS_MODEL',
    },
  },
  {
    id: 'deepseek',
    displayName: 'DeepSeek',
    streamShape: 'anthropic',
    initialFallbackEligible: true,
    failoverEligible: true,
    adapterRouted: true,
    contentBlocksByDefault: true,
    reasoningBlocksByDefault: true,
    baseUrl: 'https://api.deepseek.com/anthropic/v1/messages',
    defaultModel: DEEPSEEK_DEFAULT_MODEL,
    models: DEEPSEEK_MODELS,
    apiKeyEnvVars: ['PUSH_DEEPSEEK_API_KEY', 'DEEPSEEK_API_KEY', 'VITE_DEEPSEEK_API_KEY'],
    webProxyPath: '/api/deepseek/chat',
    modelsProxyPath: '/api/deepseek/models',
    icon: {
      src: 'https://models.dev/logos/deepseek.svg',
      alt: 'DeepSeek logo',
      fallbackText: 'DS',
    },
    settings: {
      description:
        'DeepSeek direct — OpenAI-compatible api.deepseek.com with V4 reasoning models and thinking mode',
      envKey: 'VITE_DEEPSEEK_API_KEY',
      envUrl: 'https://api.deepseek.com',
      modelContextWindow: 1_000_000,
      keyStorageKey: 'deepseek_api_key',
      modelStorageKey: 'deepseek_model',
      builtInOrder: 60,
      keyPlaceholder: 'DeepSeek API key',
      keySaveLabel: 'Save DeepSeek key',
      keyHint:
        'DeepSeek API key from platform.deepseek.com. Direct api.deepseek.com — OpenAI-compatible with V4 reasoning models.',
    },
    cli: {
      order: 90,
      defaultUrl: 'https://api.deepseek.com/anthropic/v1/messages',
      urlEnvVars: ['PUSH_DEEPSEEK_URL'],
      modelEnvVar: 'PUSH_DEEPSEEK_MODEL',
    },
  },
  {
    id: 'sakana',
    displayName: 'Sakana AI',
    streamShape: 'openai-responses',
    initialFallbackEligible: true,
    failoverEligible: true,
    adapterRouted: true,
    baseUrl: 'https://api.sakana.ai/v1/responses',
    defaultModel: SAKANA_DEFAULT_MODEL,
    models: SAKANA_MODELS,
    apiKeyEnvVars: ['PUSH_SAKANA_API_KEY', 'SAKANA_API_KEY', 'VITE_SAKANA_API_KEY'],
    webProxyPath: '/api/sakana/chat',
    modelsProxyPath: '/api/sakana/models',
    icon: {
      src: 'https://sakana.ai/favicon.ico',
      alt: 'Sakana AI logo',
      fallbackText: 'Sk',
    },
    settings: {
      description:
        'Sakana AI — Fugu multi-agent orchestration over frontier models (OpenAI-compatible)',
      envKey: 'VITE_SAKANA_API_KEY',
      envUrl: 'https://api.sakana.ai/v1',
      modelContextWindow: 1_000_000,
      keyStorageKey: 'sakana_api_key',
      modelStorageKey: 'sakana_model',
      builtInOrder: 120,
      keyPlaceholder: 'Sakana AI API key',
      keySaveLabel: 'Save Sakana AI key',
      keyHint: 'Sakana AI API key from console.sakana.ai. Fugu multi-agent orchestration.',
    },
    cli: {
      order: 100,
      defaultUrl: 'https://api.sakana.ai/v1/responses',
      urlEnvVars: ['PUSH_SAKANA_URL'],
      modelEnvVar: 'PUSH_SAKANA_MODEL',
    },
  },
  {
    id: 'anthropic',
    displayName: 'Anthropic',
    streamShape: 'anthropic',
    initialFallbackEligible: true,
    failoverEligible: true,
    adapterRouted: true,
    contentBlocksByDefault: true,
    reasoningBlocksByDefault: true,
    baseUrl: 'https://api.anthropic.com/v1/messages',
    defaultModel: ANTHROPIC_DEFAULT_MODEL,
    models: ANTHROPIC_MODELS,
    apiKeyEnvVars: ['PUSH_ANTHROPIC_API_KEY', 'ANTHROPIC_API_KEY', 'VITE_ANTHROPIC_API_KEY'],
    webProxyPath: '/api/anthropic/chat',
    modelsProxyPath: '/api/anthropic/models',
    icon: {
      src: 'https://models.dev/logos/anthropic.svg',
      alt: 'Anthropic logo',
      fallbackText: 'A',
    },
    settings: {
      description:
        'Anthropic Claude direct — native /v1/messages API with prompt caching and extended thinking',
      envKey: 'VITE_ANTHROPIC_API_KEY',
      envUrl: 'https://api.anthropic.com',
      modelContextWindow: 200_000,
      keyStorageKey: 'anthropic_api_key',
      modelStorageKey: 'anthropic_model',
      builtInOrder: 30,
      keyPlaceholder: 'Anthropic API key (sk-ant-…)',
      keySaveLabel: 'Save Anthropic key',
      keyHint:
        'Anthropic API key from console.anthropic.com. Direct /v1/messages with prompt caching and extended thinking.',
    },
    cli: {
      order: 120,
      defaultUrl: 'https://api.anthropic.com/v1/messages',
      urlEnvVars: ['PUSH_ANTHROPIC_URL'],
      modelEnvVar: 'PUSH_ANTHROPIC_MODEL',
    },
  },
  {
    id: 'openai',
    displayName: 'OpenAI',
    streamShape: 'openai-responses',
    initialFallbackEligible: true,
    failoverEligible: true,
    adapterRouted: true,
    baseUrl: 'https://api.openai.com/v1/responses',
    defaultModel: OPENAI_DEFAULT_MODEL,
    models: OPENAI_MODELS,
    apiKeyEnvVars: ['PUSH_OPENAI_API_KEY', 'OPENAI_API_KEY', 'VITE_OPENAI_API_KEY'],
    webProxyPath: '/api/openai/chat',
    modelsProxyPath: '/api/openai/models',
    icon: {
      src: 'https://models.dev/logos/openai.svg',
      alt: 'OpenAI logo',
      fallbackText: 'GPT',
    },
    settings: {
      description: 'OpenAI direct — GPT models with automatic prefix-based prompt caching',
      envKey: 'VITE_OPENAI_API_KEY',
      envUrl: 'https://api.openai.com',
      modelContextWindow: 200_000,
      keyStorageKey: 'openai_api_key',
      modelStorageKey: 'openai_model',
      builtInOrder: 40,
      keyPlaceholder: 'OpenAI API key (sk-…)',
      keySaveLabel: 'Save OpenAI key',
      keyHint:
        'OpenAI API key from platform.openai.com. Direct /v1/responses with automatic prefix-based prompt caching.',
    },
    cli: {
      order: 110,
      defaultUrl: 'https://api.openai.com/v1/responses',
      urlEnvVars: ['PUSH_OPENAI_URL'],
      modelEnvVar: 'PUSH_OPENAI_MODEL',
    },
  },
  {
    id: 'xai',
    displayName: 'xAI',
    streamShape: 'openai-responses',
    initialFallbackEligible: true,
    failoverEligible: true,
    adapterRouted: true,
    baseUrl: 'https://api.x.ai/v1/responses',
    defaultModel: XAI_DEFAULT_MODEL,
    models: XAI_MODELS,
    apiKeyEnvVars: ['PUSH_XAI_API_KEY', 'XAI_API_KEY', 'VITE_XAI_API_KEY'],
    webProxyPath: '/api/xai/chat',
    modelsProxyPath: '/api/xai/models',
    icon: {
      src: 'https://x.ai/favicon.ico',
      alt: 'xAI logo',
      fallbackText: 'xAI',
    },
    settings: {
      description: 'xAI direct — Grok models via the OpenAI-compatible Responses API',
      envKey: 'VITE_XAI_API_KEY',
      envUrl: 'https://api.x.ai',
      modelContextWindow: 500_000,
      keyStorageKey: 'xai_api_key',
      modelStorageKey: 'xai_model',
      builtInOrder: 45,
      keyPlaceholder: 'xAI API key',
      keySaveLabel: 'Save xAI key',
      keyHint: 'xAI API key from console.x.ai. Direct /v1/responses with Grok models.',
    },
    cli: {
      order: 115,
      defaultUrl: 'https://api.x.ai/v1/responses',
      urlEnvVars: ['PUSH_XAI_URL'],
      modelEnvVar: 'PUSH_XAI_MODEL',
    },
  },
  {
    id: 'google',
    displayName: 'Google Gemini',
    streamShape: 'gemini',
    initialFallbackEligible: true,
    failoverEligible: true,
    adapterRouted: true,
    contentBlocksByDefault: true,
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    defaultModel: GOOGLE_DEFAULT_MODEL,
    models: GOOGLE_MODELS,
    apiKeyEnvVars: [
      'PUSH_GOOGLE_API_KEY',
      'GOOGLE_API_KEY',
      'GEMINI_API_KEY',
      'VITE_GOOGLE_API_KEY',
    ],
    webProxyPath: '/api/google/chat',
    modelsProxyPath: '/api/google/models',
    icon: {
      src: 'https://models.dev/logos/google.svg',
      alt: 'Google Gemini logo',
      fallbackText: 'Gm',
    },
    settings: {
      description:
        'Google Gemini direct — native generativelanguage.googleapis.com API with a plain API key (distinct from Vertex)',
      envKey: 'VITE_GOOGLE_API_KEY',
      envUrl: 'https://generativelanguage.googleapis.com',
      modelContextWindow: 1_000_000,
      keyStorageKey: 'google_api_key',
      modelStorageKey: 'google_model',
      builtInOrder: 50,
      keyPlaceholder: 'Google Gemini API key',
      keySaveLabel: 'Save Google key',
      keyHint:
        'Google Gemini API key from aistudio.google.com. Direct generativelanguage.googleapis.com — distinct from Vertex.',
    },
    cli: {
      order: 130,
      defaultUrl: 'https://generativelanguage.googleapis.com/v1beta',
      urlEnvVars: ['PUSH_GOOGLE_URL'],
      modelEnvVar: 'PUSH_GOOGLE_MODEL',
    },
  },
];

const PROVIDER_DEFINITION_BY_ID: ReadonlyMap<RealProviderId, ProviderDefinition> = new Map(
  PROVIDER_DEFINITIONS.map((def) => [def.id, def]),
);

export const REAL_PROVIDERS: readonly RealProviderId[] = PROVIDER_DEFINITIONS.map((def) => def.id);

export function isRealProviderId(id: string): id is RealProviderId {
  return PROVIDER_DEFINITION_BY_ID.has(id as RealProviderId);
}

export function getProviderDefinition(id: RealProviderId): ProviderDefinition {
  const def = PROVIDER_DEFINITION_BY_ID.get(id);
  if (!def) {
    throw new Error(`No ProviderDefinition for id "${id}"`);
  }
  return def;
}

export function findProviderDefinition(id: string): ProviderDefinition | undefined {
  return PROVIDER_DEFINITION_BY_ID.get(id as RealProviderId);
}

export function getProviderDisplayName(id: AIProviderType | string): string {
  if (id === 'demo') return 'Demo';
  return findProviderDefinition(id)?.displayName ?? id;
}

export function getProviderTimeoutDisplayName(id: AIProviderType | string): string {
  if (id === 'demo') return 'Demo';
  const def = findProviderDefinition(id);
  return def?.timeoutDisplayName ?? def?.displayName ?? id;
}

export function getProviderStreamShape(id: RealProviderId): ProviderStreamShape {
  return getProviderDefinition(id).streamShape;
}

export function getProviderIconDefinition(id: RealProviderId): ProviderIconDefinition {
  return getProviderDefinition(id).icon;
}

export function getProviderSettingsDefinition(id: RealProviderId): ProviderSettingsDefinition {
  return getProviderDefinition(id).settings;
}

export function getBuiltInSettingsProviderDefinitions(): readonly ProviderDefinition[] {
  return PROVIDER_DEFINITIONS.filter((def) => def.settings.builtInOrder !== undefined).sort(
    (a, b) => (a.settings.builtInOrder ?? 0) - (b.settings.builtInOrder ?? 0),
  );
}

export function getProviderApiKeyStorageKey(id: RealProviderId): string | undefined {
  return getProviderDefinition(id).settings.keyStorageKey;
}

export function getProviderModelStorageKey(id: RealProviderId): string | undefined {
  return getProviderDefinition(id).settings.modelStorageKey;
}

export function providerForApiKeyStorageKey(storageKey: string): RealProviderId | null {
  for (const def of PROVIDER_DEFINITIONS) {
    if (def.settings.keyStorageKey === storageKey) return def.id;
  }
  return null;
}

export function getInitialFallbackProviderOrder(): readonly RealProviderId[] {
  return PROVIDER_DEFINITIONS.filter((def) => def.initialFallbackEligible).map((def) => def.id);
}

export function getFailoverProviderOrder(): readonly RealProviderId[] {
  return PROVIDER_DEFINITIONS.filter((def) => def.failoverEligible).map((def) => def.id);
}

export function getAdapterRoutedProviderIds(): readonly RealProviderId[] {
  return PROVIDER_DEFINITIONS.filter((def) => def.adapterRouted).map((def) => def.id);
}

export function getCliProviderDefinitions(): readonly ProviderDefinition[] {
  return PROVIDER_DEFINITIONS.filter((def) => def.cli).sort(
    (a, b) => (a.cli?.order ?? 0) - (b.cli?.order ?? 0),
  );
}

export function providerConsumesContentBlocksByDefault(provider: string): boolean {
  return findProviderDefinition(provider)?.contentBlocksByDefault === true;
}

export function providerCarriesReasoningBlocksByDefault(provider: string): boolean {
  return findProviderDefinition(provider)?.reasoningBlocksByDefault === true;
}

export function providerDefinitionsCoverCanonicalIds(): boolean {
  const realIds = ALL_PROVIDERS.filter(
    (provider): provider is RealProviderId => provider !== 'demo',
  );
  return (
    realIds.length === PROVIDER_DEFINITIONS.length &&
    realIds.every((provider) => PROVIDER_DEFINITION_BY_ID.has(provider))
  );
}
