import { createRuntime, type UiContext } from './runtime.js';
import { createViews } from './views.js';

window.__ModuleLoader__.load({
  id: 'ui',
  factory: require => {
    const runtime = createRuntime(require, window);
    const views = createViews(require, window, runtime);
    return {
      inject: ['slots', 'uiConversation', 'conversation', 'uiWorkspace', 'workspaces', 'sessions', 'sidebarRight',
        'commandUi', 'inputTriggers', 'locale', 'remote', 'remote.models', 'connection'],
      async apply(ctx: UiContext) {
        runtime.setLocale(ctx.locale);
        if (new URLSearchParams(location.hash.slice(1)).has('screenVoiceNative')) return;
        globalThis.workPaiModelProviderOrder?.setLocaleResolver?.(copy => ctx.locale.resolveText(copy));
        const disposeViews = views.mount(ctx, await runtime.loadChunks());
        const stopReconnect = window.officialDesktop?.onHostRestarted?.(() => {
          if (!ctx.connection.generation.getSnapshot()) ctx.connection.reconnect();
        });
        return () => {
          stopReconnect?.();
          disposeViews();
        };
      },
    };
  },
});
