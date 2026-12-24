import type {
  Avatar, Branch, BrandContext, Column, Heatmap, Home, Layout, Origin, PinGroup,
  Preferences, ProfileState, SearchProps, SearchResult, Store, UpdateProfile,
} from './contracts.js';
import type { ChangeEvent, ComponentType, FormEvent, ReactNode } from 'react';

window.__ModuleLoader__.load({
  id: 'brand',
  factory: require => {
    const { createElement: h, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } = require('react');
    let uiLocale: BrandContext['locale'];
    const subscribeLanguage = (notify: () => void) => uiLocale.subscribe(notify);
    const currentLanguage = () => uiLocale.getSnapshot().active;
    const useUiLocale = () => useSyncExternalStore(subscribeLanguage, currentLanguage);
    function uiText(zh: string, en: string, ...values: unknown[]) {
      const text = uiLocale.resolveText({ zh, en });
      return values.length ? text.replace(/\{(\d+)\}/gu, (_, index) => String(values[Number(index)])) : text;
    }
    const { createSnapshotStore } = require('@deepseek-ai/dsh-client-store');
    const { Switch, Button, IconAlarmClockOutlineRegular, IconBranchOutlineRegular, IconCheckOutlineRegular,
      IconCloseOutlineRegular, IconEditOutlineRegular, IconFolderOpenOutlineRegular, IconGlobeOutlineRegular, IconListPenOutlineRegular, IconNewChatOutlineRegular, IconPanelLeftOutlineRegular,
      IconSearchOutlineRegular, IconTrashOutlineRegular, IconUploadOutlineRegular, IconUserOutlineRegular, LinkIconMedium, Modal, Tooltip } = require('@deepseek-ai/dsh-client-ui-primitives');
    const homePanel = 'workpai-home';
    const newChatIcon = 'workpai.chat.new';
    const worktreeUrl = '/api/workspace/worktree-conversation';
    const feedbackSection = { id: 'workpai-feedback', order: 1000 };
    const profileSection = { id: 'workpai-personal-profile', order: 5 };
    const profilePath = '/api/personal-profile';
    const uploadTypes = 'image/png,image/jpeg,image/webp';
    const avatarDate = { zh: new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }), en: new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short' }) };
    const feedbackTitle = () => uiText('反馈', 'Feedback');
    const feedbackEmail = 'workpai@qq.com';
    const feedbackRepository = 'lgquan/workpai';
    const feedbackGitHub = `https://github.com/${feedbackRepository}`;
    const expandedSidebar = '.hHd-Xa_root:has([data-sidebar-scrollport])';
    const railButtons = '.hHd-Xa_panelList button.hHd-Xa_panelRow';

    const projectNotesUrl = '/api/workspace/project-notes';
    const projectNoteUrl = (id: string) => `${projectNotesUrl}?workspaceId=${encodeURIComponent(id)}`;
    const guideSearchSlot = 'workpai.sidebar.guide-search';

    function guideAddress(query: string) {
      if (/\s/u.test(query)) return;
      const local = /^(?:localhost|127\.\d+\.\d+\.\d+|\[::1\])(?=[:/?#]|$)/iu.test(query);
      if (!local && !/^https?:\/\//iu.test(query)) return;
      const url = URL.parse(local ? `http://${query}` : query);
      if (url && !url.username && !url.password) return url.href;
    }

    function bingSearchUrl(query: string) {
      const url = new URL('https://www.bing.com/search');
      url.searchParams.set('q', query);
      return url.href;
    }

    function SidebarGuideSearch({ sessionId, useTabInfo, searchFiles }: SearchProps) {
      useUiLocale();
      const { tab } = useTabInfo();
      const { actions } = tab;
      const [value, setValue] = useState('');
      const [cleared, setCleared] = useState('');
      const [answer, setAnswer] = useState<SearchResult>();
      const [expanded, setExpanded] = useState(false);
      const [history, setHistory] = useState<{ title: string; url: string }[]>([]);
      const [historyError, setHistoryError] = useState(false);
      const [selected, setSelected] = useState<string>();
      const resultsId = useId();
      const input = useRef<HTMLInputElement>(null);
      const pendingSubmit = useRef<string | null>(null);
      const query = value.trim();
      const address = guideAddress(query);
      const result = answer?.query === query ? answer : undefined;
      const files = result?.files ?? [];
      const { officialDesktop: bridge } = window;

      useEffect(() => {
        if (!expanded || !bridge?.browserHistory) return;
        let current = true;
        void bridge.browserHistory().then(entries => {
          if (current) { setHistory(entries); setHistoryError(false); }
        }, () => { if (current) setHistoryError(true); });
        return () => { current = false; };
      }, [expanded, bridge]);

      useEffect(() => {
        if (!query || address) return;
        const controller = new AbortController();
        const { signal } = controller;
        const finish = (data: Partial<SearchResult>) => { if (!signal.aborted) setAnswer({ query, files: [], ...data }); };
        const timer = setTimeout(async () => {
          try {
            const reply = await searchFiles(sessionId, { query, excludedPaths: [], includeHidden: false, respectGitignore: true }, signal);
            if (!reply.ok) { finish({ error: true }); return; }
            finish({ files: reply.value.matches.filter(match => match.type === 'file').slice(0, 12) });
          } catch {
            finish({ error: true });
          }
        }, 160);
        return () => { clearTimeout(timer); controller.abort(); };
      }, [sessionId, query, address, searchFiles]);

      const openFile = useCallback((path: string) => {
        const encoded = path.split('/').map(segment => encodeURIComponent(segment)).join('/');
        actions.openResource(`dsh-resource://file/session/${encodeURIComponent(sessionId)}/${encoded}`, { replaceTab: true });
        actions.close();
      }, [actions, sessionId]);

      const openPage = useCallback((url: string) => {
        actions.openTab('browser', { params: { url }, replaceTab: true });
        actions.close();
      }, [actions]);

      const openSearchResult = useCallback(({ query, files, error }: SearchResult) => {
        if (error) return;
        if (files.length) openFile(files[0].path);
        else openPage(bingSearchUrl(query));
      }, [openFile, openPage]);

      useEffect(() => {
        if (!result || pendingSubmit.current !== query) return;
        pendingSubmit.current = null;
        openSearchResult(result);
      }, [query, result, openSearchResult]);

      function clear() {
        pendingSubmit.current = null;
        setCleared(value);
        setValue('');
        setAnswer(undefined);
        setSelected(undefined);
        setExpanded(true);
        input.current?.focus();
      }

      const term = query.toLowerCase();
      type Suggestion = { id: string; title: string; icon: typeof IconGlobeOutlineRegular; detail?: string }
        & ({ url: string; path?: never; history?: boolean } | { path: string; url?: never; history?: never });
      const suggestions: Suggestion[] = [
        ...(address ? [{ id: 'address', icon: IconGlobeOutlineRegular, title: uiText('打开网址', 'Open URL'), detail: address, url: address }] : []),
        ...files.map(({ path }) => ({ id: `file:${path}`, icon: IconFolderOpenOutlineRegular, title: path, path })),
        ...history.filter(({ title, url }) => url !== address && (!term || title.toLowerCase().includes(term) || url.toLowerCase().includes(term)))
          .slice(0, 8).map(({ title, url }) => ({
            id: `history:${url}`, icon: IconGlobeOutlineRegular, title: title || url, detail: title ? url.replace(/^https?:\/\//u, '') : '',
            url, history: true,
          })),
        ...(query && !address ? [{ id: 'web-search', icon: IconSearchOutlineRegular, title: uiText('用 Bing 搜索「{0}」', 'Search Bing for “{0}”', query), url: bingSearchUrl(query) }] : []),
      ];
      const selectedIndex = suggestions.findIndex(item => item.id === selected);
      const showResults = expanded && (suggestions.length > 0 || result?.error || historyError);
      const selectSuggestion = (item: Suggestion) => item.path !== undefined ? openFile(item.path) : openPage(item.url);

      /** @param {string} url */
      async function removeHistory(url: string) {
        if (!bridge?.removeBrowserHistory) return;
        input.current?.focus();
        try {
          setHistory(await bridge.removeBrowserHistory(url));
          setSelected(undefined);
          setHistoryError(false);
        } catch { setHistoryError(true); }
      }

      return h('form', {
        className: 'workpai-guide-search', role: 'search',
        onBlur(event) {
          if (!event.currentTarget.contains(event.relatedTarget)) {
            pendingSubmit.current = null;
            setExpanded(false);
            setSelected(undefined);
          }
        },
        onSubmit(event) {
          event.preventDefault();
          if (showResults && selectedIndex >= 0) return selectSuggestion(suggestions[selectedIndex]);
          if (!query) return;
          if (address) openPage(address);
          else if (result) {
            pendingSubmit.current = null;
            openSearchResult(result);
          } else pendingSubmit.current = query;
        },
      }, h('div', { className: 'workpai-guide-search-field' },
        h(IconSearchOutlineRegular, { size: 16, 'aria-hidden': true }),
        h('input', { ref: input, type: 'text', role: 'combobox', 'aria-autocomplete': 'list',
          'aria-expanded': Boolean(showResults), 'aria-controls': showResults ? resultsId : undefined,
          'aria-activedescendant': showResults && selectedIndex >= 0 ? `${resultsId}-${selectedIndex}` : undefined,
          value, autoComplete: 'off', spellCheck: false, maxLength: 16384,
          placeholder: uiText('搜索文件或输入 URL', 'Search files or enter a URL'), 'aria-label': uiText('搜索文件或输入 URL', 'Search files or enter a URL'),
          onFocus: () => setExpanded(true),
          onClick: () => setExpanded(true),
          onChange: event => {
            const next = event.target.value;
            setCleared('');
            setExpanded(true);
            setSelected(undefined);
            if (next.trim() !== query) {
              pendingSubmit.current = null;
              setAnswer(undefined);
            }
            setValue(next);
          },
          onKeyDown(event) {
            if (event.nativeEvent.isComposing) {
              if (event.key === 'Enter') event.preventDefault();
              return;
            }
            if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && suggestions.length) {
              event.preventDefault();
              const next = event.key === 'ArrowDown' ? (selectedIndex + 1) % suggestions.length
                : (selectedIndex <= 0 ? suggestions.length - 1 : selectedIndex - 1);
              setExpanded(true);
              setSelected(suggestions[next].id);
              requestAnimationFrame(() => document.getElementById(`${resultsId}-${next}`)?.scrollIntoView({ block: 'nearest' }));
              return;
            }
            if (event.key === 'Escape' && showResults) {
              event.preventDefault();
              event.stopPropagation();
              pendingSubmit.current = null;
              setExpanded(false);
              setSelected(undefined);
              return;
            }
            if (value && event.key === 'Escape' && !event.nativeEvent.isComposing) {
              event.stopPropagation();
              clear();
            }
          },
        }),
        cleared && h('span', { className: 'workpai-guide-search-clearing', 'aria-hidden': true,
          onAnimationEnd: () => setCleared('') }, cleared),
        value && h('button', { type: 'button', className: 'workpai-guide-search-clear', 'aria-label': uiText('清空搜索', 'Clear search'), onClick: clear },
          h(IconCloseOutlineRegular, { size: 15, 'aria-hidden': true }))),
      showResults && h('div', { className: 'workpai-guide-search-results' },
        h('div', { id: resultsId, role: 'listbox', 'aria-label': uiText('搜索建议', 'Suggestions') },
          suggestions.map((item, index) => h('div', {
            className: 'workpai-guide-search-row', key: item.id, role: 'presentation',
          }, h('button', {
            id: `${resultsId}-${index}`, type: 'button', role: 'option', tabIndex: -1,
            'aria-selected': index === selectedIndex, title: item.url ?? item.path,
            onMouseDown: event => event.preventDefault(), onClick: () => selectSuggestion(item),
          }, h(item.icon, { size: 16, 'aria-hidden': true }),
          h('span', null, item.title), item.detail && h('small', null, item.detail)),
          item.history && bridge?.removeBrowserHistory && h('button', {
            type: 'button', className: 'workpai-guide-history-remove', 'aria-label': uiText('移除浏览记录 {0}', 'Remove history entry for {0}', item.title),
            title: uiText('移除浏览记录', 'Remove from history'), onClick: () => void removeHistory(item.url),
          }, h(IconCloseOutlineRegular, { size: 12, 'aria-hidden': true }))))),
        result?.error && h('p', { role: 'status' }, uiText('暂时无法搜索工作区。', 'Workspace search is temporarily unavailable.')),
        historyError && h('p', { role: 'status' }, uiText('暂时无法更新浏览历史。', 'Could not update browsing history.'))));
    }

    // Native DSH stores drafts under the session ID, including before the
    // conversation is mounted. Tell the host only whether that ID is in use.
    function hasMarinaDraft(id?: string) {
      try {
        const draft = JSON.parse(window.localStorage.getItem('dsh.conversation.' + id) ?? 'null')?.draft;
        if (typeof draft === 'string') return Boolean(draft);
        return Boolean(draft?.text || draft?.references?.length || draft?.quotes?.length);
      } catch { return false; }
    }

    function installGlobalHistoryReset(ctx: BrandContext) {
      const pending = createSnapshotStore<{ sessionId: string; deleting?: boolean; error?: string } | null>(null);
      const label = () => uiText('删除所有聊天记录', 'Delete all chat history');
      const icon = 'workpai.global-history-reset';
      function close() {
        if (!pending.getSnapshot()?.deleting) pending.set(null);
      }
      async function confirm() {
        const target = pending.getSnapshot();
        if (!target || target.deleting) return;
        pending.set({ ...target, deleting: true, error: undefined });
        try {
          const response = await fetch('/api/global-router/reset', {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: target.sessionId }),
          });
          const result = await response.json();
          if (!response.ok || !window.isWorkPaiGlobalRouter?.(result.sessionId)) throw new Error(result.error || uiText('暂时无法删除聊天记录，请重试。', 'Could not delete chat history. Try again.'));
          ctx.uiWorkspace.openSession(result.sessionId);
          pending.set(null);
        } catch (error) {
          pending.set({ ...target, deleting: false, error: (error instanceof Error ? error.message : String(error)) });
        }
      }
      const stopIcon = ctx.slots.inject('contextMenu.icon', () => ctx.slots.register({
        name: 'contextMenu.icon', key: icon,
      }, IconTrashOutlineRegular));
      const stopMenu = ctx.contextMenus.register({
        id: icon, target: 'sessionHeader', order: 500,
        resolve: ({ sessionId }) => window.isWorkPaiGlobalRouter?.(sessionId) ? [
          { id: 'delete', label: label(), icon: { key: icon }, danger: true, separatorBefore: true,
            async run() {
              const response = await fetch('/api/global-router/status', { method: 'POST' });
              const data = await response.json();
              if (response.ok && !data.pending) pending.set({ sessionId: data.sessionId });
            } },
        ] : [],
      });
      const stopDialog = ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay', id: icon,
      }, function GlobalHistoryResetDialog() {
        const target = useSyncExternalStore(pending.subscribe, pending.getSnapshot);
        return h(Modal, {
          open: target !== null, onClose: close, title: uiText('{0}？', '{0}?', label()), closeLabel: uiText('关闭', 'Close'), tone: 'warning',
          description: uiText('Marina 的聊天历史将永久删除，Token 统计从零开始。已保存的 Marina 记忆会保留。', 'This permanently deletes Marina’s chat history and resets token usage. Saved memories are kept.'),
          footer: h('div', { className: 'workpai-global-reset-actions' },
            h(Button, { variant: 'outline', onClick: close, disabled: target?.deleting, 'data-modal-autofocus': '' }, uiText('取消', 'Cancel')),
            h(Button, { variant: 'primary', onClick: confirm, disabled: target?.deleting }, target?.deleting ? uiText('正在删除…', 'Deleting…') : label())),
        }, target?.error && h('p', { role: 'alert' }, target.error));
      }));
      return () => { stopDialog(); stopMenu(); stopIcon(); };
    }

    function installFollowupMenu(ctx: BrandContext, lifetime: AbortSignal) {
      const id = 'workpai.session.followup';
      const endpoint = '/api/workpai-followup';
      const checkIcon = id + '.selected';
      const stopIcon = ctx.slots.inject('contextMenu.icon', () => ctx.slots.register({
        name: 'contextMenu.icon', key: id,
      }, IconAlarmClockOutlineRegular));
      const stopCheck = ctx.slots.inject('contextMenu.icon', () => ctx.slots.register({
        name: 'contextMenu.icon', key: checkIcon,
      }, IconCheckOutlineRegular));
      const unavailable = () => ctx.contextMenus.notify(uiText(
        '请在「设置 → 机器人」检查微信绑定，从微信给 Marina 发一条消息后重新打开菜单。',
        'Check your WeChat link in Settings → Bots, message Marina on WeChat, then reopen this menu.'), false);

      async function resolve({ sessionId }: { sessionId: string }, signal: AbortSignal) {
        if (window.isWorkPaiGlobalRouter?.(sessionId)) return [];
        const response = await fetch(`${endpoint}?conversationId=${encodeURIComponent(sessionId)}`, { signal, cache: 'no-store' });
        if (!response.ok) return [];
        // The header uses a projected session ID. Keep the resolved owner and run fixed until selection.
        const { conversationId, runId, channel, wechatAvailable, bindingVersion } = await response.json();
        if (!runId || !conversationId || ctx.workspaces.list.getSnapshot().archivedSessionIds.includes(conversationId)) return [];

        async function change(next: string, notice: string) {
          if (next === 'wechat' && !wechatAvailable) return unavailable();
          const result = await fetch(endpoint, {
            method: 'POST', headers: { 'content-type': 'application/json' }, signal: lifetime,
            body: JSON.stringify({ conversationId, runId, channel: next, ...(next === 'wechat' && { bindingVersion }) }),
          });
          const data = await result.json();
          if (lifetime.aborted) return;
          if (!result.ok) {
            if (data.code === 'wechat_unavailable') return unavailable();
            if (data.code === 'run_unavailable') return ctx.contextMenus.notify(uiText(
              '本轮任务已结束或发生变化，请重新打开菜单。', 'This run ended or changed. Reopen the menu.'), false);
            throw new Error('Could not change follow-up');
          }
          ctx.contextMenus.notify(notice, true);
        }

        function action(next: string, label: string, notice: string) {
          const selected = next === channel;
          return { id: next, label, disabled: selected, icon: selected ? { key: checkIcon } : undefined,
            separatorBefore: next === 'cancel', run: () => change(next, notice),
            failureLabel: uiText('无法更新本轮跟进，请重试。', 'Could not update this follow-up. Try again.') };
        }
        const children = [
          action('desktop', uiText('在桌面提醒我', 'Notify me on desktop'),
            uiText('Marina 将在桌面提醒你', 'Marina will notify you on desktop')),
          action('wechat', uiText('通过微信提醒我', 'Notify me on WeChat'),
            uiText('Marina 将通过微信提醒你', 'Marina will notify you on WeChat')),
        ];
        if (channel) children.push(action('cancel', uiText('取消跟进', 'Cancel follow-up'),
          uiText('已取消本轮跟进', 'Follow-up canceled for this run')));
        return [{ id: 'follow', label: uiText('交给 Marina 跟进', 'Ask Marina to follow up'), icon: { key: id }, children }];
      }

      const menus = ['session', 'sessionHeader'].map(target => ctx.contextMenus.register({
        id, target, order: 275, observe: () => [ctx.locale], resolve,
      }));
      return () => {
        for (const stop of menus) stop();
        stopCheck();
        stopIcon();
      };
    }

    async function canCreateWorktree(workspaceId: string, signal: AbortSignal) {
      try {
        const response = await fetch(`${worktreeUrl}?workspaceId=${encodeURIComponent(workspaceId)}`, { signal, cache: 'no-store' });
        return response.ok && (await response.json()).available === true;
      } catch { return false; }
    }

    function LocalChatIcon({ size = 16 }: { size?: number }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 16 16', fill: 'none',
        stroke: 'currentColor', strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
      h('rect', { x: 2.5, y: 3.5, width: 11, height: 7.5, rx: 1 }),
      h('path', { d: 'M2.5 11 1 13h14l-1.5-2M6.75 13h2.5' }));
    }

    function installChatBranches(ctx: BrandContext) {
      const id = 'workpai.session.chat-branch';
      const localChatIcon = `${id}.local`;
      const label = () => uiText('创建聊天分支', 'Branch chat');
      const worktreeLabel = () => uiText('在新工作树中创建聊天分支', 'Branch chat in a new worktree');
      const state = createSnapshotStore<Branch | null>(null);
      const lifetime = new AbortController();
      const endpoint = (sessionId: string) => `/api/workspace/chat-branch?sessionId=${encodeURIComponent(sessionId)}`;
      const projectOf = (id: string) => ctx.workspaces.list.getSnapshot().items.find(project => project.sessionIds.includes(id));
      async function request(sessionId: string, options?: RequestInit) {
        const response = await fetch(endpoint(sessionId), { cache: 'no-store', signal: lifetime.signal, ...options });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || uiText('无法创建聊天分支。', 'Could not branch this chat.'));
        return result;
      }
      async function branch(sessionId: string, input: { mode: 'chat'; messageId?: string } | { mode: 'worktree'; head: string; acknowledged: boolean }) {
        const result = await request(sessionId, { method: 'POST',
          headers: { 'content-type': 'application/json', 'x-workpai-chat-branch': '1' }, body: JSON.stringify(input),
        });
        if (result.standaloneId) window.workPaiWorkspacePins?.registerChat(result.standaloneId);
        if (!lifetime.signal.aborted) ctx.uiWorkspace.openSession(result.sessionId);
        return result.sessionId;
      }
      function close() {
        if (!state.getSnapshot()?.running) state.set(null);
      }
      async function create(target: Branch) {
        const running = { ...target, running: true, error: '' };
        state.set(running);
        try {
          await branch(target.sessionId, { mode: 'worktree', head: target.head, acknowledged: Boolean(target.dirty || target.isolatedSource) });
          state.set(null);
        } catch (error) {
          if (!lifetime.signal.aborted) state.set({ ...target, running: false, error: (error instanceof Error ? error.message : String(error)) });
        }
      }
      const stopIcon = ctx.slots.inject('contextMenu.icon', () => ctx.slots.register({ name: 'contextMenu.icon', key: id }, IconBranchOutlineRegular));
      const stopChatIcon = ctx.slots.inject('contextMenu.icon', () => ctx.slots.register({ name: 'contextMenu.icon', key: newChatIcon }, IconNewChatOutlineRegular));
      const stopLocalIcon = ctx.slots.inject('contextMenu.icon', () => ctx.slots.register({ name: 'contextMenu.icon', key: localChatIcon }, LocalChatIcon));
      window.workPaiCreateChatBranch = (sessionId, messageId) => projectOf(sessionId)
        ? branch(sessionId, { mode: 'chat', messageId }) : undefined;
      window.workPaiChatBranchMenu = ({ sessionId }, signal) => {
        const project = projectOf(sessionId);
        if (!project) return;
        const chat = { id: 'chat', label: label(), icon: { key: localChatIcon }, commandId: 'session.fork',
          failureLabel: uiText('无法创建聊天分支。', 'Could not branch this chat.'), run: () => branch(sessionId, { mode: 'chat' }) };
        const worktree = { id: 'worktree', label: worktreeLabel(), icon: { key: id }, failureLabel: uiText('无法创建工作树聊天分支。', 'Could not branch this chat in a worktree.'),
          async run() {
            if (state.getSnapshot()?.running) return;
            try {
              const preview = await request(sessionId);
              if (lifetime.signal.aborted) return;
              const target = { sessionId, ...preview };
              if (preview.dirty || preview.isolatedSource) state.set(target);
              else await create(target);
            } catch (error) {
              if (!lifetime.signal.aborted) ctx.contextMenus.notify((error instanceof Error ? error.message : String(error)) || uiText('无法创建工作树聊天分支。', 'Could not branch this chat in a worktree.'), false);
            }
          },
        };
        return canCreateWorktree(project.workspaceId, signal).then(available => available
          ? [{ id, label: label(), icon: { key: id }, children: [chat, worktree] }]
          : [{ ...chat, icon: { key: id } }]);
      };
      const stopDialog = ctx.slots.inject('shell.overlay', () => ctx.slots.register({ name: 'shell.overlay', id }, function WorktreeContinuationDialog() {
        const target = useSyncExternalStore(state.subscribe, state.getSnapshot);
        if (!target) return null;
        const warning = target.isolatedSource ? uiText('来源会话使用另一个工作树。新会话从原项目已提交版本开始。',
          'The source chat uses another worktree. The new chat starts from the original project’s committed version.')
          : target.dirty ? uiText('原项目有未提交的改动，这些文件改动会留在原目录。', 'Uncommitted changes will stay in the original project folder.') : '';
        return h(Modal, { open: true, title: worktreeLabel(), closeLabel: uiText('关闭', 'Close'), onClose: close,
          description: uiText('新工作树从项目提交 {0} 开始。{1}', 'The new worktree starts at commit {0}. {1}', target.head.slice(0, 10), warning),
          footer: h('div', { className: 'workpai-global-reset-actions' },
            h(Button, { variant: 'outline', onClick: close, disabled: target.running }, uiText('关闭', 'Close')),
            !target.error && h(Button, { variant: 'primary', onClick: () => void create(target), disabled: target.running },
              target.running ? uiText('正在创建…', 'Creating…') : uiText('创建并续接', 'Create and continue'))),
        }, target.error && h('p', { role: 'alert' }, target.error));
      }));
      return () => {
        lifetime.abort();
        delete window.workPaiChatBranchMenu;
        delete window.workPaiCreateChatBranch;
        stopLocalIcon(); stopChatIcon(); stopDialog(); stopIcon();
      };
    }

    function installProjectNotes(ctx: BrandContext) {
      const notes = createSnapshotStore(new Map<string, string>());
      const editing = createSnapshotStore<{ id: string; note: string } | null>(null);
      const lifetime = new AbortController();
      const text = (zh: string, en: string) => ctx.locale.resolveText({ zh, en });
      let refresh: AbortController | undefined;
      let workspaceIds: string | undefined;

      function refreshNotes() {
        refresh?.abort();
        refresh = new AbortController();
        const { signal } = refresh;
        void fetch(projectNotesUrl, { signal }).then(async response => {
          if (!response.ok) return;
          const data = await response.json();
          if (signal.aborted) return;
          window.workPaiWorkspacePins?.syncChats(data.standaloneIds ?? []);
          notes.set(new Map(data.notes.map((row: { workspaceId: string; note: string }) => [row.workspaceId, row.note])));
        }).catch(() => {});
      }

      function watchWorkspaces() {
        const current = ctx.workspaces.list.getSnapshot();
        if (current.phase !== 'ready') return;
        const ids = JSON.stringify(current.items.map(row => row.workspaceId).sort());
        if (ids === workspaceIds) return;
        workspaceIds = ids;
        refreshNotes();
      }

      async function save(id: string, note: string) {
        const response = await fetch(projectNoteUrl(id), {
          method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ note }), signal: lifetime.signal,
        }).catch(() => undefined);
        if (!response?.ok) throw new Error(text('无法保存备注，请重试。', 'Could not save the note. Try again.'));
        const saved = await response.json();
        if (lifetime.signal.aborted) return;
        notes.set(new Map(notes.getSnapshot()).set(id, saved.note));
        refreshNotes();
      }

      function WorkspaceNote({ workspaceId }: { workspaceId: string }) {
        const note = useSyncExternalStore(notes.subscribe, notes.getSnapshot).get(workspaceId);
        return note ? h('div', { className: 'workpai-workspace-note' }, note) : null;
      }

      const stopList = ctx.workspaces.list.subscribe(watchWorkspaces);
      watchWorkspaces();
      window.workPaiWorkspaceNote = WorkspaceNote;
      const stopIcon = ctx.slots.inject('contextMenu.icon', () => ctx.slots.register({
        name: 'contextMenu.icon', key: 'workpai.workspace.edit-note',
      }, IconListPenOutlineRegular));
      const stopMenu = ctx.contextMenus.register({
        id: 'workpai.workspace.edit-note', target: 'workspace', order: 150,
        observe: () => [ctx.locale],
        resolve: ({ workspaceId }) => window.workPaiProjectNoteDialog ? [{
          id: 'edit-note', label: text('修改备注', 'Edit project note'), icon: { key: 'workpai.workspace.edit-note' },
          failureLabel: text('无法读取项目备注。', 'Could not read the project note.'),
          async run() {
            const response = await fetch(projectNoteUrl(workspaceId), { signal: lifetime.signal });
            if (!response.ok) throw new Error('Could not read project note');
            const { note } = await response.json();
            if (!lifetime.signal.aborted) editing.set({ id: workspaceId, note });
          },
        }] : [],
      });
      const stopDialog = ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay', id: 'workpai-workspace-edit-note',
      }, function WorkspaceNoteOverlay() {
        const project = useSyncExternalStore(editing.subscribe, editing.getSnapshot);
        return project && window.workPaiProjectNoteDialog && h(window.workPaiProjectNoteDialog, { key: project.id, project, close: () => editing.set(null), save, text });
      }));

      return () => {
        lifetime.abort();
        refresh?.abort();
        stopDialog();
        stopMenu();
        stopIcon();
        stopList();
        if (window.workPaiWorkspaceNote === WorkspaceNote) delete window.workPaiWorkspaceNote;
      };
    }

    function installWorkspacePins(ctx: BrandContext) {
      const storageKey = 'workpai.workspace-pins';
      const readyEvent = 'workpai-workspace-pins-ready';
      const listeners = new Set<() => void>();
      let saved: Partial<Record<PinGroup, unknown> & Pick<Preferences, 'activeColumn' | 'archiveVisible'>> | undefined;
      try {
        saved = JSON.parse(window.localStorage.getItem(storageKey) ?? 'null');
      } catch {
        // The local preference may be unavailable or unreadable.
      }
      const columns = ['favorites', 'projects', 'chats', 'archive'];
      const archiveVisible = saved?.archiveVisible !== false;
      const savedColumn = saved?.activeColumn && columns.includes(saved.activeColumn) ? saved.activeColumn : 'projects';
      const readIds = (values: unknown) => new Set<string>(Array.isArray(values) ? values.filter(id => typeof id === 'string') : []);
      function sectionLabels() {
        return {
          favoritesLabel: uiText('收藏', 'Favorites'),
          projectsLabel: uiText('项目', 'Projects'),
          chatsLabel: uiText('聊天', 'Chats'),
          archiveLabel: uiText('归档', 'Archive'),
          ungroupedLabel: uiText('未分组会话', 'Ungrouped chats'),
          columnsLabel: uiText('会话栏目', 'Workspace sections'),
          emptyLabels: {
            favorites: uiText('右键项目或「聊天」中的会话，选择「添加到收藏」。', 'Right-click a project or a conversation in Chats and choose Add to favorites.'),
            projects: uiText('还没有项目', 'No projects yet'),
            chats: uiText('还没有聊天记录', 'No chats yet'),
            archive: uiText('暂无已归档的会话', 'No archived chats yet'),
          },
          addProjectLabel: uiText('添加项目', 'Add project'),
        };
      }
      let snapshot: Preferences & ReturnType<typeof sectionLabels> = {
        standaloneIds: new Set(window.workPaiStandaloneIds),
        ids: readIds(saved?.ids),
        favoriteProjects: readIds(saved?.favoriteProjects),
        favoriteSessions: readIds(saved?.favoriteSessions),
        favoriteProjectPins: readIds(saved?.favoriteProjectPins),
        favoriteSessionPins: readIds(saved?.favoriteSessionPins),
        archiveVisible,
        activeColumn: !archiveVisible && savedColumn === 'archive' ? 'projects' : savedColumn,
        ...sectionLabels(),
      };

      function update(next: typeof snapshot) {
        snapshot = next;
        try {
          window.localStorage.setItem(storageKey, JSON.stringify({
            ids: [...next.ids], activeColumn: next.activeColumn, archiveVisible: next.archiveVisible,
            favoriteProjects: [...next.favoriteProjects], favoriteSessions: [...next.favoriteSessions],
            favoriteProjectPins: [...next.favoriteProjectPins], favoriteSessionPins: [...next.favoriteSessionPins],
          }));
        } catch {
          // Keep the preference available for this window if storage is unavailable.
        }
        for (const listener of listeners) listener();
      }

      let creating: Promise<void> | undefined;
      async function startChat(options?: unknown, beforeOpen?: () => void) {
        const navigation = ctx.layout.beginNavigation();
        const { items, archivedSessionIds } = ctx.workspaces.list.getSnapshot();
        const { byId } = ctx.sessions.list.getSnapshot();
        const reusableIds = items.filter(row => snapshot.standaloneIds.has(row.workspaceId)
          && row.sessionIds.every(id => byId[id]?.blank && !archivedSessionIds.includes(id)))
          .map(row => row.workspaceId);
        const row = await ctx.workspaces.create({ kind: 'standalone', reusableIds });
        pins.registerChat(row.workspaceId);
        if (navigation.aborted) return;
        pins.setActiveColumn('chats');
        if (!options || beforeOpen) return ctx.uiWorkspace.openWorkspace(row.workspaceId, beforeOpen);
        ctx.uiWorkspace.startSession(row.workspaceId, options);
      }
      const pins = {
        newChat(options?: unknown, beforeOpen?: () => void) {
          if (creating) return creating;
          creating = startChat(options, beforeOpen).catch(() => {
            ctx.contextMenus.notify(uiText('无法新建会话，请检查工作目录。', 'Could not create a chat. Check the workspace folder.'), false);
          }).finally(() => { creating = undefined; });
          return creating;
        },
        registerChat(id: string) {
          if (!snapshot.standaloneIds.has(id)) update({ ...snapshot, standaloneIds: new Set([...snapshot.standaloneIds, id]) });
        },
        syncChats(ids: string[]) {
          const standaloneIds = new Set(ids);
          // Resolve older individual favorites only after the host identifies standalone workspaces.
          const favoriteSessions = new Set(snapshot.favoriteSessions);
          const favoriteProjects = new Set(snapshot.favoriteProjects);
          if (favoriteSessions.size) {
            for (const { workspaceId, sessionIds } of ctx.workspaces.list.getSnapshot().items) {
              if (standaloneIds.has(workspaceId)) continue;
              for (const id of sessionIds) {
                if (favoriteSessions.delete(id)) favoriteProjects.add(workspaceId);
              }
            }
          }
          if (favoriteSessions.size !== snapshot.favoriteSessions.size ||
              standaloneIds.size !== snapshot.standaloneIds.size || ids.some(id => !snapshot.standaloneIds.has(id))) {
            update({ ...snapshot, standaloneIds, favoriteSessions, favoriteProjects });
          }
        },
        chatWorkspace(sessionId: string) {
          const row = ctx.workspaces.list.getSnapshot().items.find(item => item.sessionIds.includes(sessionId));
          return row && snapshot.standaloneIds.has(row.workspaceId) ? row : undefined;
        },
        getSnapshot: () => snapshot,
        subscribe(listener: () => void) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        setActiveColumn(column: Column) {
          if (!columns.includes(column) || snapshot.activeColumn === column) return;
          // The archive toast can navigate directly to a hidden column.
          update({ ...snapshot, activeColumn: column, archiveVisible: column === 'archive' || snapshot.archiveVisible });
        },
        setArchiveVisible(visible: boolean) {
          if (snapshot.archiveVisible === visible) return;
          const activeColumn = !visible && snapshot.activeColumn === 'archive' ? 'projects' : snapshot.activeColumn;
          update({ ...snapshot, activeColumn, archiveVisible: visible });
        },
        pinFavorite(id: string, pinned: boolean) {
          if (snapshot.activeColumn !== 'favorites') return false;
          if (snapshot.favoriteSessionPins.has(id) !== pinned) pins.toggle('favoriteSessionPins', id);
          return true;
        },
        toggle(field: PinGroup, id: string) {
          const values = new Set(snapshot[field]);
          if (!values.delete(id)) values.add(id);
          update({ ...snapshot, [field]: values });
        },
      };

      function favoriteAction(field: PinGroup, id: string) {
        const favorite = snapshot[field].has(id);
        return {
          id: 'favorite',
          label: favorite ? uiText('从收藏中移除', 'Remove from favorites') : uiText('添加到收藏', 'Add to favorites'),
          icon: { key: 'workpai.favorite' },
          run: () => pins.toggle(field, id),
        };
      }
      const stopIcon = ctx.slots.inject('contextMenu.icon', () => ctx.slots.register({
        name: 'contextMenu.icon', key: 'workpai.favorite',
      }, function FavoriteIcon({ size = 16 }: { size?: number }) {
        return h('svg', { width: size, height: size, viewBox: '0 0 24 24', 'aria-hidden': true, fill: 'none',
          stroke: 'currentColor', strokeWidth: 1.8, strokeLinejoin: 'round' },
        h('path', { d: 'm12 3 2.9 5.9 6.5.95-4.7 4.58 1.1 6.47L12 17.84 6.2 20.9l1.1-6.47-4.7-4.58 6.5-.95Z' }));
      }));
      const observe = () => [pins, ctx.locale, ctx.workspaces.list];
      const stopMenu = ctx.contextMenus.register({
        id: 'workpai.workspace.pin', target: 'workspace', order: 200, observe,
        resolve({ workspaceId }) {
          if (!window.workPaiWorkspaceTreeReady || snapshot.standaloneIds.has(workspaceId)) return [];
          const current = ctx.workspaces.list.getSnapshot();
          if (current.phase === 'ready' && !current.items.some(row => row.workspaceId === workspaceId)) return [];
          const pinKey = snapshot.activeColumn === 'favorites' ? 'favoriteProjectPins' : 'ids';
          const pinned = snapshot[pinKey].has(workspaceId);
          return [{
            id: 'pin', label: pinned ? uiText('取消置顶', 'Unpin workspace') : uiText('置顶', 'Pin'),
            icon: { key: pinned ? 'workspace.unpin' : 'workspace.pin' },
            run: () => pins.toggle(pinKey, workspaceId),
          }, favoriteAction('favoriteProjects', workspaceId)];
        },
      });
      const stopSessionMenu = ctx.contextMenus.register({
        id: 'workpai.session.favorite', target: 'session', order: 150, observe,
        resolve({ sessionId }) {
          if (!window.workPaiWorkspaceTreeReady || window.isWorkPaiGlobalRouter?.(sessionId) || !pins.chatWorkspace(sessionId)) return [];
          const session = ctx.sessions.list.getSnapshot().byId[sessionId];
          if (!session || session.blank || ctx.workspaces.list.getSnapshot().archivedSessionIds.includes(sessionId)) return [];
          return [favoriteAction('favoriteSessions', sessionId)];
        },
      });
      const stopLocale = ctx.locale.subscribe(() => update({ ...snapshot, ...sectionLabels() }));
      window.workPaiWorkspacePins = pins;
      window.dispatchEvent(new Event(readyEvent));
      return () => {
        stopLocale();
        stopMenu();
        stopSessionMenu();
        stopIcon();
        if (window.workPaiWorkspacePins === pins) {
          delete window.workPaiWorkspacePins;
          window.dispatchEvent(new Event(readyEvent));
        }
        listeners.clear();
      };
    }

    function enhanceSidebar(wordmark: HTMLElement | null, layout: Layout) {
      const sidebar = wordmark?.closest<HTMLElement>(expandedSidebar);
      const frame = sidebar?.closest<HTMLElement>('.pI_x6G_frame');
      if (!frame || !sidebar || document.documentElement.matches('[data-platform="darwin"]')) return;

      function isExpanded() {
        return !frame?.matches('[data-sidebar-collapsed], [data-sidebar-drawer]');
      }

      function setDefaultWidth() {
        // The DSH frame owns the resize handle and restores 280px on each reopen.
        if (isExpanded() && frame?.style.gridTemplateColumns.startsWith('280px ')) {
          layout.panels?.setSidebar?.(360);
        }
      }

      const tooltip = document.createElement('span');
      tooltip.className = 'workpai-rail-tooltip';
      tooltip.setAttribute('role', 'tooltip');
      let timer: ReturnType<typeof setTimeout> | undefined;

      function hideTooltip() {
        clearTimeout(timer);
        tooltip.remove();
      }

      function showTooltip(event: PointerEvent | FocusEvent) {
        const button = event.target instanceof Element && event.target.closest(railButtons);
        if (!button || !isExpanded() || (event.relatedTarget instanceof Node && button.contains(event.relatedTarget)) || ('pointerType' in event && event.pointerType === 'touch')) return;
        if (event.type === 'focusin' && !button.matches(':focus-visible')) return;
        hideTooltip();
        timer = setTimeout(() => {
          if (!isExpanded() || !button.isConnected) return;
          const label = button.getAttribute('aria-label');
          if (!label) return;
          const rect = button.getBoundingClientRect();
          tooltip.textContent = label;
          tooltip.style.left = `${rect.right + 10}px`;
          tooltip.style.top = `${rect.top + rect.height / 2}px`;
          document.body.append(tooltip);
        }, event.type === 'focusin' ? 0 : 500);
      }

      function leaveButton(event: PointerEvent | FocusEvent) {
        const button = event.target instanceof Element && event.target.closest(railButtons);
        if (button && !(event.relatedTarget instanceof Node && button.contains(event.relatedTarget))) hideTooltip();
      }

      const observer = new MutationObserver(() => {
        hideTooltip();
        setDefaultWidth();
      });
      observer.observe(frame, { attributes: true, attributeFilter: ['data-sidebar-collapsed', 'data-sidebar-drawer'] });
      setDefaultWidth();

      const listeners = new AbortController();
      const options = { signal: listeners.signal };
      sidebar.addEventListener('pointerover', showTooltip, options);
      sidebar.addEventListener('pointerout', leaveButton, options);
      sidebar.addEventListener('focusin', showTooltip, options);
      sidebar.addEventListener('focusout', leaveButton, options);
      sidebar.addEventListener('pointerdown', hideTooltip, options);
      window.addEventListener('resize', hideTooltip, options);
      window.addEventListener('keydown', event => { if (event.key === 'Escape') hideTooltip(); }, options);

      return () => {
        listeners.abort();
        observer.disconnect();
        hideTooltip();
      };
    }

    function bindHomeButton(button: Element | null | undefined, openHome: () => void, label: string) {
      if (button) {
        const previousLabel = button.getAttribute('aria-label');
        const previousShortcut = button.getAttribute('aria-keyshortcuts');
        const activate = (event: Event) => {
          event.stopPropagation();
          openHome();
        };
        button.setAttribute('aria-label', label);
        button.removeAttribute('aria-keyshortcuts');
        button.addEventListener('click', activate, true);
        return () => {
          button.removeEventListener('click', activate, true);
          if (previousLabel === null) button.removeAttribute('aria-label');
          else button.setAttribute('aria-label', previousLabel);
          if (previousShortcut !== null) button.setAttribute('aria-keyshortcuts', previousShortcut);
        };
      }
    }

    function BrandMark({ size, wide, openGlobal, globalLabel }: Home & { size: number; wide: boolean }) {
      const language = useUiLocale();
      const mark = useRef<HTMLImageElement>(null);
      useLayoutEffect(() => {
        // The titlebar owns sidebar toggling on Windows, including when the rail is collapsed.
        if (openGlobal && !wide && document.documentElement.hasAttribute('data-workpai-titlebar')) {
          return bindHomeButton(mark.current?.closest('[data-sidebar-toggle]'), openGlobal, globalLabel ?? uiText('WorkPai 首页', 'WorkPai home'));
        }
      }, [wide, openGlobal, globalLabel, language]);
      const markSize = size === 24 ? 28 : size;
      const image = h('img', {
        ref: mark, className: 'workpai-brand-mark',
        src: '/workpai-small.svg',
        alt: '', width: markSize, height: markSize,
        draggable: globalLabel ? false : undefined,
      });
      if (!wide || !globalLabel) return image;
      return h(MarinaButton, { openGlobal, globalLabel }, image);
    }

    function MarinaButton({ openGlobal, globalLabel, side = 'bottom', disabledTooltip, children }: Home & { side?: 'top' | 'bottom'; disabledTooltip?: boolean; children?: ReactNode }) {
      useUiLocale();
      const label = uiText('{0} · 个人助理', '{0} · Personal assistant', globalLabel);
      return h(Tooltip, { label, side, disabled: disabledTooltip, delayMs: 500, portal: true },
        h('button', { type: 'button', className: 'workpai-brand-action', 'aria-label': globalLabel, onClick: openGlobal }, children));
    }

    function BrandName({ layout, openHome, globalLabel }: { layout: Layout; openHome(): void; globalLabel?: string }) {
      const language = useUiLocale();
      const wordmark = useRef<HTMLElement>(null);
      useLayoutEffect(() => {
        const stopSidebar = enhanceSidebar(wordmark.current, layout);
        const stopHome = globalLabel ? undefined : bindHomeButton(wordmark.current?.closest('button'), openHome, uiText('WorkPai 首页', 'WorkPai home'));
        return () => {
          stopHome?.();
          stopSidebar?.();
        };
      }, [layout, openHome, globalLabel, language]);
      return globalLabel ? h('button', {
        type: 'button', className: 'workpai-brand-action workpai-brand-name', ref: wordmark, onClick: openHome,
      }, 'WorkPai') : h('span', { className: 'workpai-brand-name', ref: wordmark }, 'WorkPai');
    }

    // Only a successful first-run acknowledgement opts a profile in. Existing
    // profiles have no pending hint, even if they predate this preference.
    const marinaHintKey = 'workpai.home.marinaHintPending';
    const marinaHint = createSnapshotStore(false);
    function setMarinaHint(pending: boolean) {
      if (marinaHint.getSnapshot() === pending) return;
      marinaHint.set(pending);
      try {
        if (pending) window.localStorage.setItem(marinaHintKey, '1');
        else window.localStorage.removeItem(marinaHintKey);
      } catch { /* Session only. */ }
    }

    function MarinaHint() {
      useUiLocale();
      return h('aside', { className: 'workpai-marina-hint' },
        h('strong', null, uiText('我是 Marina，你的个人助理', 'I’m Marina, your personal assistant')),
        h('span', { className: 'workpai-hint-wide' }, uiText('点我聊聊，也可以点左上角的海獭。', 'Click me or the otter at the top left to chat.')),
        h('span', { className: 'workpai-hint-drawer' }, uiText('点我聊聊，也可以展开侧栏找我。', 'Click me or the otter in the sidebar to chat.')),
        h('button', {
          type: 'button', 'aria-label': uiText('关闭 Marina 提示', 'Dismiss Marina tip'),
          onClick: () => setMarinaHint(false),
        }, h(IconCloseOutlineRegular, { size: 14, 'aria-hidden': true })));
    }

    const heatmapPreference = 'workpai.home.usageHeatmap';
    const heatmapVisible = createSnapshotStore(true);
    try { heatmapVisible.set(window.localStorage.getItem(heatmapPreference) !== '0'); } catch { /* Storage unavailable. */ }
    function HeatmapSetting() {
      useUiLocale();
      const visible = useSyncExternalStore(heatmapVisible.subscribe, heatmapVisible.getSnapshot);
      const title = uiText('用量热力图统计', 'Usage heatmap');
      function toggle(enabled: boolean) {
        heatmapVisible.set(enabled);
        try { window.localStorage.setItem(heatmapPreference, enabled ? '1' : '0'); } catch { /* Session only. */ }
      }
      return h('div', { className: 'wp-heat-setting' },
        h('div', null, h('div', { className: 'wp-heat_title' }, title),
          h('div', { className: 'wp-heat_desc' }, uiText('在首页显示每日 Token 用量和模型请求次数', 'Show daily token usage and model requests on the home page.'))),
        h(Switch, { label: title, checked: visible, onChange: toggle }));
    }

    function HomeUsage() {
      const language = useUiLocale();
      const [chart, setChart] = useState<Heatmap['UsageHeatmap'] | null>();
      useEffect(() => {
        let active = true;
        void require.async('./client.heatmap.js').then(module => {
          if (active) setChart(() => module.UsageHeatmap);
        }, () => { if (active) setChart(null); });
        return () => { active = false; };
      }, []);
      if (!chart) return h('div', { className: 'wp-heat-status' }, chart === null && uiText('暂时无法读取用量', 'Usage unavailable'));
      return h(chart, { language });
    }

    function HomePanel({ error, openGlobal, globalLabel }: Home & { error: Store<string> }) {
      const visible = useSyncExternalStore(heatmapVisible.subscribe, heatmapVisible.getSnapshot);
      const showHint = useSyncExternalStore(marinaHint.subscribe, marinaHint.getSnapshot);
      const message = useSyncExternalStore(error.subscribe, error.getSnapshot);
      return h('section', { className: 'workpai-home', 'aria-labelledby': 'workpai-home-title' },
        h('div', { className: 'workpai-home-heading' },
          h('div', { className: 'workpai-home-logo' },
            h('h1', { id: 'workpai-home-title' },
              h('img', { src: '/workpai-light.svg', alt: 'WorkPai', draggable: false }),
              h('img', { src: '/workpai-dark.svg', alt: 'WorkPai', draggable: false })),
            globalLabel && h(MarinaButton, { openGlobal, globalLabel, side: 'top', disabledTooltip: showHint }),
            globalLabel && showHint && h(MarinaHint)),
          h('p', { className: 'workpai-home-tagline', lang: 'en' }, 'Personal AI for Work.'),
          message && h('p', { role: 'alert' }, message),
          visible && h(HomeUsage)));
    }

    function ProfileAvatar({ url, large }: { url?: string; large?: boolean }) {
      return h('span', { className: 'workpai-profile-avatar', 'data-large': large || undefined, 'aria-hidden': true },
        url ? h('img', { src: url, alt: '', draggable: false }) : uiText('我', 'Me'));
    }

    function ChangeProfileAvatar({ history, update, onClose }: { history: Avatar[]; update: UpdateProfile; onClose(): void }) {
      const [selection, setSelection] = useState<({ file: File; url?: never } | (Avatar & { file?: never })) | null>(null);
      const [preview, setPreview] = useState('');
      const [confirmDelete, setConfirmDelete] = useState(false);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      const picker = useRef<HTMLInputElement>(null);
      const file = selection?.file;
      useEffect(() => {
        if (!file) { setPreview(''); return; }
        const url = URL.createObjectURL(file);
        setPreview(url);
        return () => URL.revokeObjectURL(url);
      }, [file]);
      async function perform(action: () => Promise<unknown>, done: () => void) {
        setError('');
        setBusy(true);
        try { await action(); done(); }
        catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
        finally { setBusy(false); }
      }
      function selectFile(event: ChangeEvent<HTMLInputElement>) {
        const selected = event.target.files?.[0];
        event.target.value = '';
        if (!selected) return;
        setError('');
        if (selected.size > 5 * 1024 * 1024) { setError(uiText('头像不能超过 5 MB。', 'Choose an image up to 5 MB.')); return; }
        if (!selected.size || (selected.type && !uploadTypes.split(',').includes(selected.type))) {
          setError(uiText('请选择 PNG、JPEG 或 WebP 图片。', 'Choose a PNG, JPEG or WebP image.')); return;
        }
        void perform(async () => {
          const decoded = await createImageBitmap(selected).catch(() => { throw new Error(uiText('无法打开这张图片，请换一张。', 'Could not open this image. Choose another one.')); });
          decoded.close();
        }, () => setSelection({ file: selected }));
      }
      function backToHistory() {
        setSelection(null);
        setConfirmDelete(false);
        setError('');
      }
      function useAvatar() {
        if (!selection) return;
        if (!file) { void perform(() => update(selection.url, 'PUT'), onClose); return; }
        const form = new FormData();
        form.set('avatar', file);
        void perform(() => update(profilePath, 'PUT', form), onClose);
      }
      const back = h(Button, { variant: 'outline', disabled: busy, onClick: backToHistory }, uiText('返回', 'Back'));
      let footer;
      if (confirmDelete && selection) {
        footer = h('div', { className: 'workpai-profile-actions' },
          h(Button, { variant: 'outline', disabled: busy, onClick: () => { setConfirmDelete(false); setError(''); } }, uiText('取消', 'Cancel')),
          h(Button, { className: 'workpai-profile-danger', variant: 'outline', disabled: busy,
            onClick: () => void perform(() => update(selection.url, 'DELETE'), backToHistory) }, uiText('永久删除', 'Delete permanently')));
      } else if (selection) {
        footer = h('div', { className: 'workpai-profile-actions' }, back,
          !file && h(Button, { className: 'workpai-profile-danger', variant: 'ghost', disabled: busy,
            onClick: () => { setConfirmDelete(true); setError(''); } }, h(IconTrashOutlineRegular, { size: 16, 'aria-hidden': true }), uiText('删除头像', 'Delete avatar')),
          h(Button, { variant: 'primary', disabled: busy || (file && !preview), onClick: useAvatar }, uiText('设为主头像', 'Use as avatar')));
      }
      const title = confirmDelete ? uiText('永久删除这张头像？', 'Permanently delete this avatar?') : file ? uiText('预览新头像', 'Preview new avatar') : selection ? uiText('查看历史头像', 'View past avatar') : uiText('更换头像', 'Change avatar');
      return h(Modal, { open: true, title, closeLabel: uiText('关闭', 'Close'), footer, contentClassName: 'workpai-avatar-dialog',
        description: confirmDelete ? uiText('图片将从本机删除，删除后无法恢复。', 'This permanently deletes the image from this device.') : undefined,
        onClose: () => { if (!busy) onClose(); },
      }, !selection && h('div', { className: 'workpai-avatar-chooser' },
        h('div', { className: 'workpai-profile-upload' },
          h('input', { ref: picker, type: 'file', accept: uploadTypes, hidden: true, onChange: selectFile, 'aria-label': uiText('头像图片', 'Avatar image') }),
          h(Button, { variant: 'outline', disabled: busy, onClick: () => picker.current?.click() },
            h(IconUploadOutlineRegular, { size: 16, 'aria-hidden': true }), uiText('从本地选择', 'Choose from device')),
          h('span', null, uiText('PNG、JPEG 或 WebP，最大 5 MB', 'PNG, JPEG or WebP, up to 5 MB'))),
        h('section', { className: 'workpai-profile-history', 'aria-label': uiText('历史头像', 'Past avatars') },
          h('h3', null, uiText('历史头像', 'Past avatars')),
          history.length ? h('ul', { className: 'workpai-profile-list' }, history.map(avatar => {
            const date = avatarDate[uiText('zh', 'en') === 'zh' ? 'zh' : 'en'].format(new Date(avatar.createdAt));
            return h('li', { key: avatar.id },
              h('button', { type: 'button', className: 'workpai-profile-thumbnail', disabled: busy,
                onClick: () => { setError(''); setSelection(avatar); }, 'aria-label': uiText('查看头像，{0}', 'View avatar from {0}', date) },
              h(ProfileAvatar, { url: avatar.url }), h('time', { dateTime: avatar.createdAt }, date)));
          })) : h('p', { className: 'workpai-profile-empty' }, uiText('暂无历史头像', 'No past avatars')))),
      selection && !confirmDelete && (file ? preview : selection.url) && h('img', { className: 'workpai-profile-preview',
        src: file ? preview : selection.url, alt: file ? uiText('新头像预览', 'New avatar preview') : uiText('历史头像预览', 'Past avatar preview'), draggable: false }),
      error && h('p', { className: 'workpai-profile-error', role: 'alert' }, error));
    }

    function PersonalProfile({ store, load, update }: { store: Store<ProfileState>; load(): void; update: UpdateProfile }) {
      useUiLocale();
      const { profile, loadError } = useSyncExternalStore(store.subscribe, store.getSnapshot);
      const [editing, setEditing] = useState(false);
      const [changingAvatar, setChangingAvatar] = useState(false);
      const [nickname, setNickname] = useState('');
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      const nicknameInput = useRef<HTMLInputElement>(null);
      useEffect(() => {
        if (editing) nicknameInput.current?.focus();
      }, [editing]);
      const current = profile?.avatars.find(avatar => avatar.id === profile.avatarId);
      const history = profile?.avatars.filter(avatar => avatar.id !== profile.avatarId) ?? [];
      async function saveEdit(event: FormEvent) {
        event.preventDefault();
        if (busy) return;
        const form = new FormData();
        form.set('nickname', nickname.trim());
        setError('');
        setBusy(true);
        try { await update(profilePath, 'PUT', form); setEditing(false); }
        catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
        finally { setBusy(false); }
      }
      return h('section', { className: 'workpai-profile', 'aria-labelledby': 'workpai-profile-title' },
        h('h2', { id: 'workpai-profile-title' }, uiText('个人资料', 'Profile')),
        !profile && (loadError
          ? h('div', { role: 'alert', className: 'workpai-profile-empty' }, loadError,
            h(Button, { variant: 'outline', onClick: load }, uiText('重试', 'Retry')))
          : h('p', { role: 'status', className: 'workpai-profile-empty' }, uiText('正在读取个人资料…', 'Loading profile…'))),
        profile && h('div', { className: 'workpai-profile-identity' },
          h('div', { className: 'workpai-profile-summary' },
            h(ProfileAvatar, { url: current?.url, large: true }),
            h('div', { className: 'workpai-profile-name' },
              h('strong', null, profile.nickname || uiText('未设置昵称', 'No nickname set')),
              h('p', null, uiText('WorkPai 的 AI 会在对话中知道你的昵称。', 'WorkPai’s AI can use your nickname in chats.'))),
            h('div', { className: 'workpai-profile-actions' },
              h(Button, { variant: 'outline', disabled: busy, onClick: () => setChangingAvatar(true) }, uiText('更换头像', 'Change avatar')),
              !editing && h(Button, { variant: 'outline', onClick() {
                setNickname(profile.nickname);
                setError('');
                setEditing(true);
              } }, h(IconEditOutlineRegular, { size: 16, 'aria-hidden': true }), uiText('编辑昵称', 'Edit nickname')))),
          editing && h('form', { className: 'workpai-profile-edit', onSubmit: saveEdit },
            h('label', { className: 'workpai-profile-field' }, uiText('昵称', 'Nickname'),
              h('input', { ref: nicknameInput, value: nickname, maxLength: 40, disabled: busy, placeholder: uiText('输入你的昵称', 'Enter your nickname'),
                onChange: event => setNickname(event.target.value) })),
            error && h('p', { className: 'workpai-profile-error', role: 'alert' }, error),
            h('div', { className: 'workpai-profile-actions' },
              h(Button, { type: 'button', variant: 'outline', disabled: busy, onClick: () => { setEditing(false); setError(''); } }, uiText('取消', 'Cancel')),
              h(Button, { type: 'submit', variant: 'primary', disabled: busy || nickname.trim() === profile.nickname }, busy ? uiText('保存中…', 'Saving…') : uiText('保存', 'Save'))))),
        changingAvatar && h(ChangeProfileAvatar, { history, update, onClose: () => setChangingAvatar(false) }));
    }

    function FeedbackSection() {
      useUiLocale();
      return h('section', { className: 'workpai-feedback', 'aria-labelledby': 'workpai-feedback-title' },
        h('h2', { id: 'workpai-feedback-title' }, feedbackTitle()),
        h('p', null, uiText('使用 WorkPai 时遇到问题，或者有想改进的地方，欢迎通过邮件联系我。', 'Have a question or suggestion about WorkPai? Get in touch by email.')),
        h('dl', null,
          h('dt', null, uiText('邮箱', 'Email')),
          h('dd', null, feedbackEmail),
          h('dt', null, 'GitHub'),
          h('dd', null,
            h('a', { className: 'workpai-feedback-repository', href: feedbackGitHub, target: '_blank', rel: 'noopener noreferrer' },
              h(LinkIconMedium, { kind: 'url', href: feedbackGitHub }),
              h('span', null, feedbackRepository)))),
        h('p', null, uiText('谢谢你使用 WorkPai，也感谢你愿意花时间留下反馈。', 'Thanks for using WorkPai and taking the time to share your feedback.')));
    }

    function TitlebarToggle({ layout, label }: { layout: Layout; label(key: string): string }) {
      const button = useRef<HTMLButtonElement>(null);
      const [collapsed, setCollapsed] = useState(false);
      useLayoutEffect(() => {
        const frame = button.current?.closest('.pI_x6G_frame');
        if (!frame) return;
        const sync = () => setCollapsed(frame.hasAttribute('data-sidebar-collapsed'));
        const observer = new MutationObserver(sync);
        observer.observe(frame, { attributes: true, attributeFilter: ['data-sidebar-collapsed'] });
        sync();
        return () => observer.disconnect();
      }, []);
      const text = label(collapsed ? 'toggle.open' : 'toggle.collapse');
      return h(Tooltip, { label: text, side: 'bottom', delayMs: 500, portal: true },
        h('button', {
          ref: button, className: 'workpai-titlebar-toggle', type: 'button',
          'aria-label': text, 'aria-expanded': !collapsed, 'data-sidebar-opener': '',
          onClick: () => layout.toggleSidebar(),
        }, h(IconPanelLeftOutlineRegular, { size: 16, 'aria-hidden': true })));
    }

    function BlankDraftHeroMark() {
      return h('span', { 'data-workpai-draft-hero': '', hidden: true });
    }

    return {
      inject: ['slots', 'layout', 'contextMenus', 'locale', 'sessions', 'workspaces', 'uiWorkspace', 'sidebarRight', 'remote', 'remote.workspaceFiles'],
      apply(ctx: BrandContext) {
        uiLocale = ctx.locale;
        if (new URLSearchParams(location.hash.slice(1)).has('screenVoiceNative')) return;

        const stopWorkspacePins = installWorkspacePins(ctx);
        const searchFiles: SearchProps['searchFiles'] = (sessionId, query, signal) => ctx.remote.workspaceFiles.search(sessionId, query, signal);
        const stopGuideSearch = ctx.slots.inject(guideSearchSlot, () => ctx.slots.register({
          name: guideSearchSlot, id: 'workpai-guide-search', inject: () => ({ searchFiles }),
        }, SidebarGuideSearch));
        const desktop = window.officialDesktop;
        const globalId = window.workPaiGlobalRouterId;
        const homeError = createSnapshotStore('');
        const globalLabel = window.workPaiGlobalRouterName;
        const lifetime = new AbortController();
        if (globalId && globalLabel) {
          try { marinaHint.set(window.localStorage.getItem(marinaHintKey) === '1'); } catch { /* Storage unavailable. */ }
          window.addEventListener('workpai:welcome-complete', () => setMarinaHint(true), { signal: lifetime.signal });
        }
        const draftHeaders = { 'x-workpai-marina': globalId ?? '', 'x-workpai-composer': 'busy' };
        if (globalId && hasMarinaDraft(globalId)) {
          void fetch('/api/global-router/status', { method: 'POST', signal: lifetime.signal, headers: draftHeaders }).catch(() => {});
        }
        const profileStore = createSnapshotStore<ProfileState>({ profile: null, loadError: '' });
        const rootStyle = document.documentElement.style;
        async function updateProfile(path = profilePath, method = 'GET', body?: FormData) {
          const response = await fetch(path, { method, body, cache: 'no-store', signal: lifetime.signal });
          const profile = await response.json();
          if (!response.ok) throw new Error(profile.error || uiText('暂时无法保存个人资料。', 'Could not save your profile.'));
          const avatar = profile.avatars.find((item: Avatar) => item.id === profile.avatarId);
          if (avatar) {
            rootStyle.setProperty('--workpai-user-avatar', `url(${JSON.stringify(avatar.url)})`);
            rootStyle.setProperty('--workpai-user-avatar-text', "''");
          } else {
            rootStyle.removeProperty('--workpai-user-avatar');
            rootStyle.removeProperty('--workpai-user-avatar-text');
          }
          profileStore.set({ profile, loadError: '' });
        }
        function loadProfile() {
          profileStore.set({ profile: null, loadError: '' });
          void updateProfile().catch(() => {
            if (!lifetime.signal.aborted) profileStore.set({ profile: null, loadError: uiText('无法读取个人资料。', 'Could not load your profile.') });
          });
        }
        if (desktop) loadProfile();
        const openHome = () => {
          homeError.set('');
          ctx.layout.selectPanel(homePanel);
        };
        async function marinaSession(signal: AbortSignal) {
          // A click can reach the host before the initial draft notification.
          const headers = hasMarinaDraft(globalId) ? draftHeaders : undefined;
          const response = await fetch('/api/global-router/open', { method: 'POST', signal, headers });
          const { sessionId } = await response.json();
          if (!response.ok || !window.isWorkPaiGlobalRouter?.(sessionId)) throw new Error('Global conversation unavailable');
          return sessionId;
        }
        function foregroundConversation() {
          if (ctx.layout.panelInfo.getSnapshot().activePanelId !== null) return;
          // The mounted sidebar belongs to the work conversation, even inside a projected Worker view.
          const id = ctx.sidebarRight.mounted.getSnapshot();
          if (!id || window.isWorkPaiGlobalRouter?.(id)) return;
          const { items, archivedSessionIds } = ctx.workspaces.list.getSnapshot();
          if (!archivedSessionIds.includes(id) && items.some(row => row.sessionIds.includes(id))) return id;
        }
        let marinaOrigin: Origin | undefined;
        const openGlobal = globalId ? () => {
          const signal = AbortSignal.any([ctx.layout.beginNavigation(), lifetime.signal]);
          const source = desktop?.onMarinaVoice && foregroundConversation();
          homeError.set('');
          void marinaSession(signal).then(sessionId => {
            if (signal.aborted) return;
            ctx.uiWorkspace.openSession(sessionId);
            marinaOrigin = source ? { sessionId, originConversationId: source, originInForeground: false } : undefined;
            setMarinaHint(false);
          }).catch(() => {
            if (signal.aborted) return;
            homeError.set(uiText('暂时无法打开 Marina，请再点一次 Logo 重试。', 'Could not open Marina. Click the logo to retry.'));
            ctx.layout.selectPanel(homePanel);
          });
        } : openHome;
        if (globalId && desktop?.onMarinaVoice) {
          const forgetOrigin = () => {
            const mounted = ctx.sidebarRight.mounted.getSnapshot();
            if (ctx.layout.panelInfo.getSnapshot().activePanelId !== null
                || (mounted && mounted !== marinaOrigin?.sessionId)) marinaOrigin = undefined;
          };
          window.workPaiMarinaOrigin = sessionId => {
            forgetOrigin();
            if (marinaOrigin?.sessionId === sessionId && sessionId === ctx.sidebarRight.mounted.getSnapshot()) return marinaOrigin;
          };
          let opening = false;
          async function summon(foreground: boolean) {
            if (opening) return;
            opening = true;
            try {
              const originConversationId = foreground ? foregroundConversation() : undefined;
              const sessionId = await marinaSession(lifetime.signal);
              if (lifetime.signal.aborted) return;
              let source;
              if (originConversationId) {
                source = { originConversationId, originInForeground: originConversationId === foregroundConversation() };
              } else if (foreground) source = window.workPaiMarinaOrigin?.(sessionId);
              if (await desktop?.openVoice(sessionId, source) === 'active-call') {
                ctx.contextMenus.notify(uiText('请先结束当前通话。', 'End the current call first.'), false);
              }
            } catch {
              if (!lifetime.signal.aborted) ctx.contextMenus.notify(uiText('暂时无法发起 Marina 语音通话。', 'Could not start a Marina voice call.'), false);
            } finally { opening = false; }
          }
          const offShortcut = desktop.onMarinaVoice(summon);
          const offPanel = ctx.layout.panelInfo.subscribe(forgetOrigin);
          const offSession = ctx.sidebarRight.mounted.subscribe(forgetOrigin);
          const voiceMenuIcon = 'workpai.session.marina-voice';
          const stopVoiceIcon = ctx.slots.inject('contextMenu.icon', () => ctx.slots.register({
            name: 'contextMenu.icon', key: voiceMenuIcon,
          }, function MarinaVoiceMenuIcon({ size = 16 }: { size?: number }) {
            const mask = 'url("/workpai-small.svg")';
            return h('span', {
              'aria-hidden': true,
              style: {
                display: 'inline-block', width: size, height: size, backgroundColor: 'currentColor',
                maskImage: mask, maskMode: 'alpha', maskRepeat: 'no-repeat', maskPosition: 'center', maskSize: 'contain',
                WebkitMaskImage: mask, WebkitMaskRepeat: 'no-repeat', WebkitMaskPosition: 'center', WebkitMaskSize: 'contain',
              },
            });
          }));
          const offMenu = ctx.contextMenus.register({
            id: voiceMenuIcon, target: 'sessionHeader', order: 245,
            observe: () => [ctx.locale, ctx.sidebarRight.mounted, ctx.workspaces.list],
            resolve() {
              const source = foregroundConversation();
              if (!source) return [];
              return [{
                id: 'call', label: uiText('语音唤起 Marina', 'Call Marina'), icon: { key: voiceMenuIcon },
                run: () => { if (foregroundConversation() === source) return summon(true); },
              }];
            },
          });
          lifetime.signal.addEventListener('abort', () => {
            offShortcut();
            offPanel();
            offSession();
            offMenu();
            stopVoiceIcon();
            delete window.workPaiMarinaOrigin;
          }, { once: true });
        }
        const stopGlobalHistory = globalId ? installGlobalHistoryReset(ctx) : undefined;
        const stopFollowups = desktop && globalId ? installFollowupMenu(ctx, lifetime.signal) : undefined;
        const stopProjectNotes = desktop && installProjectNotes(ctx);
        const stopChatBranches = desktop && installChatBranches(ctx);
        const stopWorkspaceFolderIcon = ctx.slots.inject('contextMenu.icon', () => ctx.slots.register({
          name: 'contextMenu.icon', key: 'workpai.workspace.open-folder',
        }, IconFolderOpenOutlineRegular));
        const stopWorkspaceFolder = ctx.contextMenus.register({
          id: 'workpai.workspace.open-folder',
          target: 'workspace',
          order: 250,
          observe: () => [ctx.locale],
          resolve({ workspaceId }) {
            if (!desktop?.openWorkspaceFolder) return [];
            return [{
              id: 'open-folder',
              label: ctx.locale.resolveText({ zh: '在文件夹中打开', en: 'Open in folder' }),
              icon: { key: 'workpai.workspace.open-folder' },
              failureLabel: ctx.locale.resolveText({ zh: '无法打开项目文件夹。', en: 'Could not open the project folder.' }),
              run: () => desktop.openWorkspaceFolder(workspaceId),
            }];
          },
        });
        const stopChatFolder = ctx.contextMenus.register({
          id: 'workpai.session.open-folder', target: 'session', order: 250,
          observe: () => [ctx.locale, ctx.workspaces.list],
          resolve({ sessionId }) {
            const row = window.workPaiWorkspacePins?.chatWorkspace(sessionId);
            if (!desktop?.openWorkspaceFolder || !row) return [];
            return [{
              id: 'open-folder', label: uiText('在文件夹中打开', 'Open in folder'),
              icon: { key: 'workpai.workspace.open-folder' },
              failureLabel: uiText('无法打开会话文件夹。', 'Could not open the chat folder.'),
              run: () => desktop.openWorkspaceFolder(row.workspaceId),
            }];
          },
        });
        const stopWorktreeConversation = desktop && ctx.contextMenus.register({
          id: 'workpai.workspace.new-worktree-conversation',
          target: 'workspace',
          order: 240,
          observe: () => [ctx.locale],
          async resolve({ workspaceId }, signal) {
            if (!await canCreateWorktree(workspaceId, signal)) return [];
            return [{
              id: 'new-worktree-conversation',
              label: ctx.locale.resolveText({ zh: '新建 Git 工作树会话', en: 'New Git worktree chat' }),
              icon: { key: newChatIcon },
              failureLabel: ctx.locale.resolveText({ zh: '无法新建 Git 工作树会话。', en: 'Could not create a Git worktree chat.' }),
              async run() {
                const response = await fetch(worktreeUrl, {
                  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ workspaceId }),
                });
                const result = await response.json();
                if (!response.ok) {
                  ctx.contextMenus.notify(result.error || uiText('无法新建 Git 工作树会话。', 'Could not create a Git worktree chat.'), false);
                  return;
                }
                ctx.uiWorkspace.openSession(result.sessionId);
              },
            }];
          },
        });
        const stopTitlebar = document.documentElement.hasAttribute('data-workpai-titlebar')
          ? ctx.slots.inject('shell.overlay', () => ctx.slots.register({
            name: 'shell.overlay', id: 'workpai-titlebar-toggle', locale: 'sidebar',
            inject: () => ({ layout: ctx.layout }),
          }, ({ layout, t }: { layout: Layout; t(key: string): string }) => h(TitlebarToggle, { layout, label: t })))
          : undefined;
        const stopHome = ctx.slots.inject('main', function* () {
          yield ctx.slots.register({ name: 'main', key: homePanel, inject: () => ({ error: homeError, openGlobal, globalLabel }) }, HomePanel);
          if (ctx.layout.panelInfo.getSnapshot().activePanelId === null) ctx.layout.selectPanel(homePanel);
        });
        const stopBrandMark = ctx.slots.inject('sidebar.brand.mark', () => ctx.slots.register({
          name: 'sidebar.brand.mark', priority: -10, inject: () => ({ openGlobal, globalLabel }),
        }, BrandMark));
        const stopBrandName = ctx.slots.inject('sidebar.brand.name', () => ctx.slots.register({
          name: 'sidebar.brand.name', priority: -10, inject: () => ({ layout: ctx.layout, openHome, globalLabel }),
        }, BrandName));
        const stopDraftHero = ctx.slots.inject('conversation.hero.brand.mark', () => ctx.slots.register({
          name: 'conversation.hero.brand.mark', priority: -10,
        }, BlankDraftHeroMark));
        const stopHeatmap = ctx.slots.inject('settings.general.group.display.item', () => ctx.slots.register({
          name: 'settings.general.group.display.item', id: 'workpai-usage-heatmap', order: 30.5,
        }, HeatmapSetting));
        const stopFeedback = ctx.slots.inject('settings.section', () => ctx.slots.register({
          ...feedbackSection, name: 'settings.section', label: feedbackTitle,
        }, FeedbackSection));
        const stopFeedbackIcon = ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
          ...feedbackSection, name: 'settings.section.icon',
        }, ({ size }: { size: number }) => h(IconListPenOutlineRegular, { size, 'aria-hidden': true })));
        const stopProfile = desktop && ctx.slots.inject('settings.section', () => ctx.slots.register({
          ...profileSection, name: 'settings.section', label: () => uiText('个人资料', 'Profile'),
          inject: () => ({ store: profileStore, load: loadProfile, update: updateProfile }),
        }, PersonalProfile));
        const stopProfileIcon = desktop && ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
          ...profileSection, name: 'settings.section.icon',
        }, ({ size }: { size: number }) => h(IconUserOutlineRegular, { size, 'aria-hidden': true })));
        return () => {
          lifetime.abort();
          rootStyle.removeProperty('--workpai-user-avatar');
          rootStyle.removeProperty('--workpai-user-avatar-text');
          stopHeatmap();
          stopProfileIcon?.();
          stopProfile?.();
          stopFollowups?.();
          stopGlobalHistory?.();
          stopFeedbackIcon();
          stopFeedback();
          stopTitlebar?.();
          stopChatFolder();
          stopWorkspaceFolder();
          stopWorktreeConversation?.();
          stopChatBranches?.();
          stopWorkspaceFolderIcon();
          stopProjectNotes?.();
          stopWorkspacePins();
          stopGuideSearch();
          stopDraftHero();
          stopBrandName();
          stopBrandMark();
          stopHome();
        };
      },
    };
  },
});
