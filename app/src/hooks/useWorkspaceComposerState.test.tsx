import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { makeDaemonModelCatalogStub } from '@/test-utils/model-catalog-test-stubs';
import type { ModelCatalog } from './useModelCatalog';
import { useWorkspaceComposerState } from './useWorkspaceComposerState';

const { toastError } = vi.hoisted(() => ({ toastError: vi.fn() }));
vi.mock('sonner', () => ({ toast: { error: toastError } }));

vi.mock('@/hooks/useSetting', () => ({
  useSetting: (_key: string, initial: unknown) => [initial, vi.fn()],
}));

function mountComposer(modelSwitchBlocked: boolean, openRouterModel = 'another') {
  const createNewChat = vi.fn(() => 'new');
  const setChatModel = vi.fn();
  const catalog = makeDaemonModelCatalogStub({ cloudflareModel: 'default' });
  catalog.openRouter.model = openRouterModel;
  let composer!: ReturnType<typeof useWorkspaceComposerState>;
  function Probe() {
    composer = useWorkspaceComposerState({
      catalog: catalog as unknown as ModelCatalog,
      activeChatId: 'existing',
      conversations: {
        existing: {
          id: 'existing',
          title: 'Keep me',
          createdAt: 1,
          lastMessageAt: 2,
          messages: [{ id: 'question', role: 'user', content: 'Hello', timestamp: 1 }],
          provider: 'cloudflare',
          model: 'current',
        },
      },
      setChatModel,
      modelSwitchBlocked,
      createNewChat,
      switchChat: vi.fn(),
      sendMessage: vi.fn(),
    });
    return null;
  }
  renderToStaticMarkup(<Probe />);
  return { composer, createNewChat, setChatModel, catalog };
}

describe('workspace model picker', () => {
  it('changes the current chat without opening another one or writing Settings defaults', () => {
    const { composer, createNewChat, setChatModel, catalog } = mountComposer(false);
    composer.handleSelectCloudflareModelFromChat('replacement');
    composer.handleSelectBackend('openrouter');
    expect(setChatModel.mock.calls).toEqual([
      ['existing', 'cloudflare', 'replacement'],
      ['existing', 'openrouter', 'another'],
    ]);
    expect(createNewChat).not.toHaveBeenCalled();
    expect(catalog.setActiveBackend).not.toHaveBeenCalled();
    expect(catalog.cloudflare.setModel).not.toHaveBeenCalled();
  });

  it('says why a backend switch did nothing when that provider has no model', () => {
    toastError.mockClear();
    const { composer, setChatModel } = mountComposer(false, '');
    composer.handleSelectBackend('openrouter');
    expect(setChatModel).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledWith(expect.stringContaining('openrouter'));
  });

  it('rejects both actions while the run owns the conversation', () => {
    const { composer, createNewChat, setChatModel } = mountComposer(true);
    composer.handleSelectBackend('openrouter');
    composer.handleSelectCloudflareModelFromChat('replacement');
    expect(setChatModel).not.toHaveBeenCalled();
    expect(createNewChat).not.toHaveBeenCalled();
  });
});
