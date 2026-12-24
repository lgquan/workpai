import type { WebviewTag } from 'electron';

interface BrowserTab { id: string; title?: string; kind: string }
interface Sidebar {
  tabsIn(sessionId: string): readonly BrowserTab[];
  mounted: { getSnapshot(): string | undefined };
  active(): BrowserTab | undefined;
  close(id: string): void;
  focus(id: string): void;
  isExpanded(): boolean;
  toggleExpanded(): void;
  openTab(kind: 'browser', options: { params: { url: string }; revealIfOpened: false }): void;
}

type CloseTarget = { kind: 'all' } | { kind: 'current' } | { kind: 'tab'; tab: string }
  | { kind: 'matching'; query: string };

export type BrowserCommand = { id: string; sessionId: string } & (
  | { kind: 'open'; url: string }
  | { kind: 'reveal'; lease: string }
  | { kind: 'capture' | 'voice' }
  | { kind: 'close'; target: CloseTarget; lease?: string; protectedLeases: readonly string[] }
);

type CloseResult =
  | { status: 'ambiguous'; closed: 0; matches: { title: string; url?: string }[] }
  | { status: 'not_found'; closed: 0 }
  | { status: 'partial' | 'closed'; closed: number; skipped: number; closedLeases: string[] };

declare global {
  interface Window {
    __ModuleLoader__: {
      load(plugin: {
        id: 'browser-control';
        factory(): { inject: ['sidebarRight']; apply(ctx: { sidebarRight: Sidebar }): (() => void) | undefined };
      }): void;
    };
    officialDesktop?: {
      onBrowserControl(listener: (request: unknown) => void): () => void;
      browserControlResult(id: string, result: CloseResult | { lease?: string | null }): void;
    };
  }
}

window.__ModuleLoader__.load({
  id: 'browser-control',
  factory: () => ({
    inject: ['sidebarRight'],
    apply(ctx) {
      const bridge = window.officialDesktop;
      if (!bridge?.onBrowserControl) return;
      const sidebar = ctx.sidebarRight;
      function record(value: unknown): value is Record<string, unknown> {
        return !!value && typeof value === 'object';
      }

      function validCommand(value: unknown): value is BrowserCommand {
        if (!record(value) || typeof value.id !== 'string' || typeof value.sessionId !== 'string') return false;
        switch (value.kind) {
          case 'open': return typeof value.url === 'string';
          case 'reveal': return typeof value.lease === 'string';
          case 'capture':
          case 'voice': return true;
          case 'close': {
            const target = value.target;
            if (!record(target) || !Array.isArray(value.protectedLeases)
              || !value.protectedLeases.every(lease => typeof lease === 'string')) return false;
            if (target.kind === 'matching') return typeof target.query === 'string' && !!target.query.trim();
            if (target.kind === 'all') return true;
            return typeof value.lease === 'string' && !!value.lease && (target.kind === 'current'
              || (target.kind === 'tab' && target.tab === value.lease));
          }
          default: return false;
        }
      }

      function closeTabs({ sessionId, target, lease, protectedLeases }: Extract<BrowserCommand, { kind: 'close' }>): CloseResult {
        const tabs = sidebar.tabsIn(sessionId).filter(tab => tab.kind === 'browser').map(tab => {
          const selector = `[data-sidebar-right-tab="${CSS.escape(tab.id)}"]`;
          const webview = document.querySelector<WebviewTag>(`${selector} webview[data-sidebar-browser-frame=webview]`);
          const title = document.querySelector(`span${selector}`)?.textContent?.trim() || tab.title || (document.documentElement.lang.startsWith('zh') ? '浏览器' : 'Browser');
          let url: string | undefined;
          try { url = webview?.getURL(); } catch { /* A restored or loading tab may not have a guest. */ }
          return { id: tab.id, lease: webview?.getAttribute('name'), title,
            url: /^https?:\/\//iu.test(url ?? '') ? url : undefined };
        });
        let selected = tabs;
        if (target.kind === 'matching') {
          const query = target.query.trim();
          const name = query.toLowerCase();
          const exact = tabs.filter(tab => tab.title.toLowerCase() === name || tab.url === query);
          selected = exact.length ? exact : tabs.filter(tab => tab.title.toLowerCase().includes(name) || tab.url?.includes(query));
          if (selected.length > 1) return { status: 'ambiguous', closed: 0,
            matches: selected.slice(0, 12).map(({ title, url }) => ({ title: title.slice(0, 180), url })) };
        } else if (target.kind !== 'all') {
          selected = tabs.filter(tab => tab.lease === lease);
        }
        if (target.kind !== 'all' && !selected.length) return { status: 'not_found', closed: 0 };
        const attempted = selected.filter(tab => !tab.lease || !protectedLeases.includes(tab.lease));
        for (const tab of attempted) {
          if (sidebar.mounted.getSnapshot() !== sessionId) break;
          try { sidebar.close(tab.id); } catch { /* The native close handler can leave a tab open. */ }
        }
        const remaining = new Set(sidebar.tabsIn(sessionId).map(tab => tab.id));
        const closed = attempted.filter(tab => !remaining.has(tab.id));
        const skipped = selected.length - closed.length;
        return { status: skipped ? 'partial' : 'closed', closed: closed.length, skipped,
          closedLeases: closed.map(tab => tab.lease).filter((lease): lease is string => !!lease) };
      }

      return bridge.onBrowserControl(request => {
        if (!validCommand(request)) {
          if (record(request) && typeof request.id === 'string') bridge.browserControlResult(request.id, {});
          return;
        }
        const { id, kind, sessionId } = request;
        if (sidebar.mounted.getSnapshot() !== sessionId) {
          bridge.browserControlResult(id, {});
          return;
        }
        try {
          if (kind === 'close') {
            bridge.browserControlResult(id, closeTabs(request));
            return;
          }
          if (kind === 'reveal') {
            const { lease } = request;
            const webview = document.querySelector(`webview[data-sidebar-browser-frame=webview][name="${CSS.escape(lease)}"]`);
            const tabId = webview?.closest('[data-sidebar-right-tab]')?.getAttribute('data-sidebar-right-tab');
            if (tabId) {
              sidebar.focus(tabId);
              if (!sidebar.isExpanded()) sidebar.toggleExpanded();
            }
            bridge.browserControlResult(id, { lease: tabId ? lease : undefined });
            return;
          }
          const previous = sidebar.active()?.id;
          if (kind === 'open') sidebar.openTab('browser', { params: { url: request.url }, revealIfOpened: false });
          const tab = sidebar.active();
          if (tab?.kind !== 'browser' || (kind === 'open' && tab.id === previous)) {
            bridge.browserControlResult(id, {});
            return;
          }
          const viewport = `[data-sidebar-right-tab="${CSS.escape(tab.id)}"] webview[data-sidebar-browser-frame=webview]`;
          if (kind === 'capture' || kind === 'voice') {
            const webview = document.querySelector(viewport);
            if (kind === 'voice' && (!sidebar.isExpanded() || !webview?.checkVisibility({ checkVisibilityCSS: true }))) {
              bridge.browserControlResult(id, {});
              return;
            }
            bridge.browserControlResult(id, { lease: webview?.getAttribute('name') });
            return;
          }
          const deadline = Date.now() + 8000;
          const waitForGuest = () => {
            if (sidebar.mounted.getSnapshot() !== sessionId) return bridge.browserControlResult(id, {});
            const lease = document.querySelector(viewport)?.getAttribute('name');
            if (lease || Date.now() >= deadline) return bridge.browserControlResult(id, { lease });
            window.setTimeout(waitForGuest, 50);
          };
          waitForGuest();
        } catch {
          bridge.browserControlResult(id, {});
        }
      });
    },
  }),
});
