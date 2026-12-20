import type { ReactNode } from 'react';
import type { PreferredProvider } from '@/lib/providers';
import type { AIProviderType } from '@/types';

export const MODEL_LOCKED_MESSAGE = 'Finish or stop the current run to switch models.';
export const CHAT_PROVIDER_UNAVAILABLE_MESSAGE =
  'Chat provider unavailable. Reconnect it or switch models before sending.';

export const ZEN_FREE_TIER_MESSAGE =
  'Free Zen models only work inside OpenCode. Pick another model before sending.';

interface ComposerModelControlBase {
  provider: PreferredProvider;
  value: string;
  isLocked: boolean;
  lockedMessage?: string;
}

export interface ComposerPickerModelControl extends ComposerModelControlBase {
  kind: 'picker';
  options: string[];
  onChange: (model: string) => void;
  loading?: boolean;
  error?: string | null;
  updatedAt?: number | null;
  refreshModels?: () => void;
  ariaLabel: string;
  loadingLabel?: string;
  emptyLabel?: string;
  footer?: string;
  allowCustom?: boolean;
  customPlaceholder?: string;
  triggerLabel?: ReactNode;
  triggerTrailing?: ReactNode;
}

export type ComposerModelControl = ComposerPickerModelControl;

export interface ComposerProviderControls {
  selectedProvider: PreferredProvider | null;
  availableProviders: readonly (readonly [PreferredProvider, string, boolean])[];
  isProviderLocked: boolean;
  lockedProvider: AIProviderType | null;
  lockedModel: string | null;
  onSelectBackend: (provider: PreferredProvider) => void;
  modelControls: Partial<Record<PreferredProvider, ComposerModelControl>>;
}
