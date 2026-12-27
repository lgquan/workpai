import { createRuntime, type UiContext } from './runtime.js';
import { createViews } from './views.js';
import { createChangesStore } from './session-panel-store.js';
import { registerChangesSection } from './session-panel.js';
import { registerChangesTab } from './workspace-changes-tab.js';
import { registerPanelActivities } from './session-panel-activities.js';

function registerConversationNavigation(ctx: UiContext) {
  const onOpen = window.officialDesktop?.onOpenConversation;
  if (!onOpen) return;
  const list = ctx.workspaces.list;
  const view = window.officialDesktop?.conversationView;
  const mounted = ctx.sidebarRight.mounted;
  let available: Set<string> | undefined;
  let last: string | null | undefined;
  function sync(removed: string[] = []) {
    if (!view || !available) return;
    const current = mounted.getSnapshot();
    const id = ctx.layout.panelInfo.getSnapshot().activePanelId === null && available.has(current) ? current : null;
    if (id === last && !removed.length) return;
    last = id;
    view(id, removed);
  }
  function updateSessions() {
    const { phase, items, archivedSessionIds } = list.getSnapshot();
    if (phase !== 'ready') return;
    const next = new Set<string>(items.flatMap(row => row.sessionIds));
    for (const id of archivedSessionIds) next.delete(id);
    const removed = available ? [...available].filter(id => !next.has(id)) : [];
    available = next;
    sync(removed);
  }
  const stops: Array<() => void> = [];
  let stopOpening: (() => void) | undefined;
  function connect() {
    if (list.getSnapshot().phase !== 'ready') return;
    stopWaiting();
    stopOpening = onOpen((id: string) => {
      // Main cleared its selection before focusing the window. Reconfirm even
      // when the target is already open or no longer exists.
      last = undefined;
      const { items, archivedSessionIds } = list.getSnapshot();
      if (archivedSessionIds.includes(id) || !items.some(row => row.sessionIds.includes(id))) return sync();
      const pins = window.workPaiWorkspacePins;
      pins?.setActiveColumn(pins.chatWorkspace(id) ? 'chats' : 'projects');
      ctx.uiWorkspace.openSession(id);
      if (mounted.getSnapshot() === id) sync();
    });
    if (view) {
      stops.push(mounted.subscribe(sync), ctx.layout.panelInfo.subscribe(sync), list.subscribe(updateSessions));
      updateSessions();
    }
  }
  const stopWaiting = list.subscribe(connect);
  connect();
  return () => {
    stopWaiting();
    stopOpening?.();
    for (const stop of stops) stop();
    view?.(null);
  };
}

window.__ModuleLoader__.load({
  id: 'ui',
  factory: require => {
    const runtime = createRuntime(require, window);
    const changes = createChangesStore(window.document, window, (url, options) => window.fetch(url, options));
    const views = createViews(require, window, runtime, changes);
    return {
      inject: ['slots', 'uiConversation', 'conversation', 'uiWorkspace', 'workspaces', 'sessions', 'sidebarRight', 'layout',
        'commandUi', 'inputTriggers', 'locale', 'remote', 'remote.models', 'connection'],
      async apply(ctx: UiContext) {
        runtime.setLocale(ctx.locale);
        if (new URLSearchParams(location.hash.slice(1)).has('screenVoiceNative')) return;
        globalThis.workPaiModelProviderOrder?.setLocaleResolver?.(copy => ctx.locale.resolveText(copy));
        const disposeViews = views.mount(ctx, await runtime.loadChunks());
        ctx.inject(['sidebarRightTabs'], (scope: UiContext) => {
          const openChanges = registerChangesTab(scope, runtime, require, changes);
          registerChangesSection(scope, runtime, require, views.DirectProjectContext, changes, openChanges);
        });
        registerPanelActivities(ctx, runtime, require);
        const stopNavigation = registerConversationNavigation(ctx);
        const stopReconnect = window.officialDesktop?.onHostRestarted?.(() => {
          if (!ctx.connection.generation.getSnapshot()) ctx.connection.reconnect();
        });
        return () => {
          stopNavigation?.();
          stopReconnect?.();
          disposeViews();
        };
      },
    };
  },
});
