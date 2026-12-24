import type { UiServices } from './contracts.js';
import type { CatalogProps, CardProps } from './client.catalog.js';

interface Mask { name: string }
interface Entry {
  id: string; name: string; description: string; enabled: boolean; installed: boolean;
  connected: boolean; connecting?: boolean; autoConnect?: boolean;
  transportType?: string; command?: string; args?: string[]; env?: Mask[];
  url?: string; auth?: string; headers: Mask[]; toolFilter?: string[]; supportsParallelToolCalls?: boolean;
  oauth?: { status: string; url?: string; error?: string };
  lastTest?: { at: string; ok: boolean; error?: string };
  tools: { name: string; description?: string }[];
}
interface Auth { status: string; phase?: string; url?: string; userCode?: string }
interface Snapshot { entries: Entry[]; githubAuth: Auth }
interface Imported { imported: boolean; name: string; error?: string }
type Dialog = { type: 'edit'; id?: string } | { type: 'detail' | 'github'; id: string }
  | { type: 'remove'; id: string; returnToDetail?: boolean };
type Action = { action: 'github-cancel' | 'github-authorize' }
  | { action: 'oauth-start' | 'oauth-cancel' | 'probe' | 'disconnect' | 'delete'; id: string }
  | { action: 'set-enabled'; id: string; enabled: boolean }
  | { action: 'import'; text: string } | { action: 'edit-json'; id: string; text: string };
type Reply<A extends Action> = A extends { action: 'github-authorize' } ? Auth :
  A extends { action: 'import' } ? { result: Imported[] } : A extends { action: 'edit-json' } ? { id: string } : unknown;
type Reference = { source: string; ref: string; label: string; clipboardText: string };
interface ConnectorProps {
  catalog: {
    Catalog: React.ComponentType<CatalogProps<Entry>>;
    CatalogCard: React.ComponentType<CardProps>;
    useCatalogView(): CatalogProps<Entry>['view'];
  };
  startTrial(workspaces: { id: string; path: string }[], reference: Reference): Promise<void>;
}
interface InputTriggers {
  registerSource(source: {
    trigger: '/'; name: string; order: number; showGroupTitle: boolean; composerOnly: boolean;
    candidates(session: object, options: { signal: AbortSignal }): Promise<{name: string; value: string}[]>;
    onPick(args: { candidate: { name: string; value: string } }): { insert: Reference };
    codec: { clipboardText(ref: string): string; serialize(ref: string, signal: AbortSignal): Promise<string> };
  }): () => void;
}

window.__ModuleLoader__.load({
  id: 'ui', chunk: 'client.connectors.js',
  factory: require => ({ uiText, useUiLocale }: UiServices) => {
    const { createElement: h, useEffect, useRef, useState } = require('react');
    const { Button, IconChevronDownOutlineRegular, IconCloseOutlineRegular,
      IconLinkOutlineRegular,
      IconPlusOutlineRegular, IconSearchOutlineRegular, Modal } =
      require('@deepseek-ai/dsh-client-ui-primitives');
    const githubLogo = 'M12 .75a11.25 11.25 0 0 0-3.56 21.92c.56.11.77-.24.77-.54l-.02-2.1c-3.13.68-3.79-1.33-3.79-1.33-.51-1.3-1.25-1.65-1.25-1.65-1.02-.7.08-.68.08-.68 1.13.08 1.72 1.16 1.72 1.16 1.01 1.72 2.64 1.22 3.28.93.1-.73.4-1.23.72-1.51-2.5-.28-5.13-1.25-5.13-5.56 0-1.23.44-2.23 1.16-3.02-.12-.29-.5-1.43.11-2.98 0 0 .95-.3 3.09 1.16a10.8 10.8 0 0 1 5.63 0c2.15-1.46 3.09-1.16 3.09-1.16.61 1.55.23 2.69.11 2.98.72.79 1.16 1.79 1.16 3.02 0 4.32-2.63 5.27-5.14 5.55.4.35.76 1.03.76 2.08l-.01 3.1c0 .3.2.65.78.54A11.25 11.25 0 0 0 12 .75Z';
    const connectorBrands = new Map([['github', GitHubMark]]);
    const jsonExample = `{
  "mcpServers": {
    "my-server": {
      "command": "npx",
      "args": ["-y", "my-mcp-server"],
      "env": { "API_KEY": "your-key" }
    },
    "remote-server": {
      "type": "http",
      "url": "https://example.com/mcp"
    }
  }
}`;
    const marketCategories = [{ id: 'development', get label() { return uiText('开发工具', 'Developer tools'); }, connectors: ['github'] }];
    const connectorDescription = (item: Entry) => item.id === 'github'
      ? uiText(item.description, 'Search repositories and code, view commits, and manage issues, pull requests and comments.')
      : item.description;
    const categoryOf = (item: Entry) => marketCategories.find(category => category.connectors.includes(item.id))?.id ?? 'custom';

    function editableJson(entry: Entry) {
      const masked = (rows: Mask[]) => Object.fromEntries(rows.map(({ name }) => [name, null]));
      const config = entry.transportType === 'stdio'
        ? { command: entry.command, args: entry.args, env: masked(entry.env ?? []) }
        : { type: entry.transportType ?? 'http', url: entry.url, auth: entry.auth, headers: masked(entry.headers) };
      return JSON.stringify({ mcpServers: { [entry.name]: { description: entry.description, ...config,
        toolFilter: entry.toolFilter, supportsParallelToolCalls: entry.supportsParallelToolCalls } } }, null, 2);
    }

    const connectorReferenceSource = 'workpai-connector';

    function connectorReference(item: Pick<Entry, 'id' | 'name'>) {
      return { source: connectorReferenceSource, ref: item.id, label: item.name, clipboardText: '@' + item.name };
    }

    function registerConnectorReferences(inputTriggers: InputTriggers) {
      return inputTriggers.registerSource({
        trigger: '/', name: connectorReferenceSource, order: 20, showGroupTitle: false, composerOnly: true,
        async candidates(_session, { signal }) {
          const { entries, githubAuth } = await request(undefined, signal);
          return entries.filter(item => item.installed).map(item => {
            const { available, status } = connectorAvailability(item, githubAuth);
            return {
              name: item.name, icon: connectorIcon(item.id), disabled: !available,
              status, description: connectorDescription(item), section: uiText('连接器', 'Connectors'), value: item.id,
            };
          });
        },
        onPick({ candidate }) {
          return { insert: connectorReference({ id: candidate.value, name: candidate.name }) };
        },
        codec: {
          clipboardText: ref => '@' + ref,
          async serialize(ref, signal) {
            const { entries, githubAuth } = await request(undefined, signal);
            const item = entries.find(entry => entry.id === ref && entry.installed && connectorAvailability(entry, githubAuth).available);
            if (!item) throw new Error(uiText('此连接器当前不可用，请重新连接、启用或移除标签后再发送。', 'This connector is unavailable. Reconnect or enable it, or remove its tag before sending.'));
            return connectorReference(item).clipboardText;
          },
        },
      });
    }

    function connectorAvailability(entry: Entry, githubAuth: Auth | undefined, testing = false) {
      const pending = testing || entry.connecting || entry.oauth?.status === 'pending'
        || (entry.id === 'github' && githubAuth?.status === 'pending');
      let status = entry.connected ? uiText('可用', 'Available') : uiText('未连接', 'Disconnected');
      if (pending) status = uiText('连接中', 'Connecting');
      else if (!entry.enabled) status = uiText('已停用', 'Disabled');
      else if (entry.lastTest?.ok === false && !entry.connected) status = uiText('连接失败', 'Connection failed');
      return { pending, status, available: entry.connected && entry.enabled && !pending };
    }

    async function request(input: undefined, signal?: AbortSignal): Promise<Snapshot>;
    async function request<A extends Action>(input: A, signal?: AbortSignal): Promise<Reply<A>>;
    async function request(input: Action | undefined, signal?: AbortSignal): Promise<unknown> {
      const response = await fetch('/api/connectors', input ? { method: 'POST', signal,
        headers: { 'content-type': 'application/json', 'x-workpai-connectors': '1' }, body: JSON.stringify(input) } : { signal, cache: 'no-store' });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || uiText('连接器操作失败。', 'Connector action failed.'));
      return data;
    }

    function GitHubMark() {
      return h('span', { className: 'workpai-connector-mark', 'data-brand': 'github', 'aria-hidden': true },
        h('svg', { viewBox: '0 0 24 24', width: 24, height: 24, fill: 'currentColor' }, h('path', { d: githubLogo })));
    }

    function DefaultConnectorMark() {
      return h('span', { className: 'workpai-connector-mark', 'aria-hidden': true },
        h(IconLinkOutlineRegular, { size: 22 }));
    }

    function connectorIcon(id: string) {
      return connectorBrands.get(id) ?? DefaultConnectorMark;
    }

    function ConnectorTools({ entry }: { entry: Entry }) {
      const [expanded, setExpanded] = useState(false);
      const [query, setQuery] = useState('');
      const needle = query.trim().toLowerCase();
      const visible = expanded ? entry.tools.filter(tool => (tool.name + ' ' + tool.description).toLowerCase().includes(needle)) : [];
      return h('section', { className: 'workpai-connector-tool-section' },
        h('button', { type: 'button', className: 'workpai-connector-tools-toggle', 'aria-expanded': expanded,
          'aria-controls': 'workpai-connector-tool-list', onClick: () => setExpanded(value => !value) },
          h('span', null, uiText('工具', 'Tools')), h('span', { className: 'workpai-connector-count' }, entry.tools.length),
          h(IconChevronDownOutlineRegular, { size: 16 })),
        h('div', { id: 'workpai-connector-tool-list', className: 'workpai-connector-tool-content', hidden: !expanded },
          expanded && (entry.tools.length
            ? h('div', null,
              h('label', { className: 'workpai-connector-search workpai-connector-tool-search' },
                h(IconSearchOutlineRegular, { size: 16 }),
                h('input', { type: 'search', 'aria-label': uiText('搜索工具', 'Search tools'), placeholder: uiText('搜索名称或说明', 'Search names or descriptions'), value: query,
                  onChange: event => setQuery(event.target.value) })),
              visible.length
                ? h('ul', { className: 'workpai-connector-tools' }, visible.map(tool =>
                  h('li', { key: tool.name }, h('strong', null, tool.name), tool.description && h('small', null, tool.description))))
                : h('p', { className: 'workpai-connector-tools-empty' }, uiText('没有匹配的工具。', 'No matching tools.')))
            : h('p', { className: 'workpai-connector-tools-empty' },
              entry.connected ? uiText('此连接器未提供工具。', 'This connector has no tools.') : uiText('连接成功后会加载工具列表。', 'Tools will appear once connected.')))));
    }

    function ConnectorPanel({ startTrial, catalog }: ConnectorProps) {
      useUiLocale();
      const { Catalog, CatalogCard, useCatalogView } = catalog;
      const view = useCatalogView();
      const [data, setData] = useState<Snapshot | null>(null);
      const [dialog, setDialog] = useState<Dialog | null>(null);
      const [json, setJson] = useState('');
      const [error, setError] = useState('');
      const [imported, setImported] = useState<Imported[] | null>(null);
      const [busy, setBusy] = useState(false);
      const [connecting, setConnecting] = useState<string | null>(null);
      const [authorizationPhase, setAuthorizationPhase] = useState<string | null>(null);
      const authorizing = Boolean(authorizationPhase);
      const openedAuthorization = useRef<string | null>(null);
      function openAuthorization(auth: Auth) {
        if (auth.url !== 'https://github.com/login/device' || !auth.userCode ||
            openedAuthorization.current === auth.userCode) return;
        openedAuthorization.current = auth.userCode;
        window.open(auth.url, '_blank', 'noopener');
      }
      const refresh = async (signal?: AbortSignal) => {
        const next = await request(undefined, signal);
        if (!signal?.aborted) setData(next);
      };
      useEffect(() => {
        const controller = new AbortController();
        request(undefined, controller.signal).then(next => {
          setData(next);
          if (next.githubAuth.status === 'pending') {
            if (next.githubAuth.phase !== 'restoring') setDialog({ type: 'github', id: 'github' });
            setAuthorizationPhase(next.githubAuth.phase ?? 'preparing');
            openAuthorization(next.githubAuth);
          }
        }).catch(error => { if (!controller.signal.aborted) setError(error instanceof Error ? error.message : String(error)); });
        return () => controller.abort();
      }, []);
      useEffect(() => {
        if (!authorizing) return;
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout>;
        async function poll() {
          try {
            const next = await request(undefined, controller.signal);
            if (controller.signal.aborted) return;
            if (next.githubAuth.status !== 'pending') {
              setData(next);
              setAuthorizationPhase(null);
              setError(next.githubAuth.status === 'failed' ? uiText('GitHub 授权或连接未完成，请重试。', 'GitHub authorization or connection incomplete. Try again.') : '');
              if (next.githubAuth.status === 'connected') setDialog(previous => previous?.type === 'github'
                ? { type: 'detail', id: 'github' } : previous);
              return;
            }
            setData(next);
            setAuthorizationPhase(next.githubAuth.phase ?? 'preparing');
            openAuthorization(next.githubAuth);
          } catch { /* Keep waiting until the host reports an outcome. */ }
          if (!controller.signal.aborted) timer = setTimeout(poll, 1600);
        }
        timer = setTimeout(poll, 1600);
        return () => { clearTimeout(timer); controller.abort(); };
      }, [authorizing]);
      const entry = data?.entries.find(item => item.id === dialog?.id);
      const pendingCustom = data?.entries.some(item => item.connecting || item.oauth?.status === 'pending');
      useEffect(() => {
        if (!pendingCustom || busy || authorizing) return;
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout>;
        async function poll() {
          try { await refresh(controller.signal); }
          catch { /* Retry while the host is still connecting. */ }
          if (!controller.signal.aborted) timer = setTimeout(poll, 750);
        }
        timer = setTimeout(poll, 750);
        return () => { clearTimeout(timer); controller.abort(); };
      }, [pendingCustom, busy, authorizing]);
      const oauthUrl = entry?.oauth?.url;
      useEffect(() => {
        if (dialog?.type === 'detail' && oauthUrl) window.open(oauthUrl, '_blank', 'noopener');
      }, [dialog?.type, oauthUrl]);
      const close = () => { if (!busy && (!authorizing || authorizationPhase === 'restoring')) { setDialog(null); setError(''); } };
      function detail(id: string) { setError(''); setDialog({ type: 'detail', id }); }
      function edit(entry?: Entry) {
        setJson(entry ? editableJson(entry) : '');
        setImported(null); setError(''); setDialog({ type: 'edit', id: entry?.id });
      }
      async function run<A extends Action>(action: A, after?: (value: Reply<A>) => void) {
        if (busy) return;
        setBusy(true); setError('');
        if (action.action === 'probe') setConnecting(action.id);
        try { const value = await request(action); await refresh(); after?.(value); }
        catch (error) {
          if (action.action === 'probe') await refresh().catch(() => {});
          setError(error instanceof Error ? error.message : String(error));
        }
        finally { setBusy(false); setConnecting(null); }
      }
      function connect(item: Entry) {
        if (item.auth === 'oauth') return run({ action: 'oauth-start', id: item.id });
        if (item.id !== 'github' || item.connected) return run({ action: 'probe', id: item.id }, () => detail(item.id));
        setError(''); setDialog({ type: 'github', id: 'github' });
        void startGithub();
      }
      async function startGithub() {
        await run({ action: 'github-authorize' }, value => {
          if (value.status === 'pending') setAuthorizationPhase(value.phase ?? 'preparing');
          else if (value.status === 'connected') detail('github');
          else setError(uiText('无法开始 GitHub 浏览器授权，请重试。', 'Could not start GitHub authorization. Try again.'));
        });
      }
      async function menuAction(action: string, item: Entry) {
        setError('');
        if (action === 'delete') {
          setDialog({ type: 'remove', id: item.id });
          return;
        }
        try {
          const response = await fetch('/api/worker', { cache: 'no-store' });
          if (!response.ok) throw new Error(uiText('无法读取项目列表，请重试。', 'Could not load projects. Try again.'));
          const { workspaces } = await response.json();
          await startTrial(workspaces, connectorReference(item));
        } catch (error) { setError(error instanceof Error ? error.message : String(error)); }
      }
      function card(item: Entry) {
        const { pending, available, status } = connectorAvailability(item, data?.githubAuth, connecting === item.id);
        return h(CatalogCard, { key: item.id, item, view: view.tab,
          mark: h(connectorIcon(item.id)), description: connectorDescription(item) || item.url || item.command,
          pending, available, status, disabled: busy, marketStatus: item.connected ? uiText('已连接', 'Connected') : undefined,
          marketAction: item.installed ? uiText('连接', 'Connect') : uiText('安装', 'Install'),
          onOpen: () => detail(item.id), onMarketAction: () => connect(item),
          onToggle: enabled => run({ action: 'set-enabled', id: item.id, enabled }),
          onMenu: action => menuAction(action, item),
        });
      }
      function saveJson() {
        if (dialog?.id) return run({ action: 'edit-json', id: dialog.id, text: json }, item => detail(item.id));
        return run({ action: 'import', text: json }, ({ result }) => {
          if (result.some(item => item.imported)) view.reset('installed');
          if (result.every(item => item.imported)) setDialog(null);
          else setImported(result);
        });
      }
      const errorView = error && h('p', { role: 'alert', className: 'workpai-connector-error' }, error);
      const market = data?.entries.filter(item => categoryOf(item) !== 'custom') ?? [];
      const installed = data?.entries.filter(item => item.installed) ?? [];

      return h('div', { className: 'workpai-catalog-page' },
        h(Catalog, { id: 'workpai-connector', label: uiText('连接器', 'Connectors'), description: uiText('连接外部工具与数据，扩展智能体能力', 'Connect the agent to external tools and data'),
          view, market, installed, categories: marketCategories, categoryOf, ready: Boolean(data), error: !dialog && errorView,
          searchFields: item => [item.name, connectorDescription(item), item.url, item.command], renderCard: card,
          headerAction: h('button', { type: 'button', className: 'workpai-connector-add', onClick: () => edit(), disabled: !data },
            h(IconPlusOutlineRegular, { size: 17 }), uiText('添加连接器', 'Add connector')) }),
        dialog?.type === 'edit' && h(Modal, { open: true, headless: true, onClose: close,
          className: 'workpai-glass-dialog workpai-connector-json-modal', title: dialog.id ? uiText('编辑 MCP 服务', 'Edit MCP server') : uiText('添加 MCP 服务', 'Add MCP server') },
          h('header', { className: 'workpai-connector-json-header' },
            h('h2', { tabIndex: -1, 'data-modal-autofocus': true }, dialog.id ? uiText('编辑 MCP 服务', 'Edit MCP server') : uiText('添加 MCP 服务', 'Add MCP server')), h('span', null, 'JSON')),
          h('div', { className: 'workpai-connector-json-body' },
            h('label', { htmlFor: 'workpai-connector-json-input' }, dialog.id
              ? uiText('保存后会重新测试自动连接的服务。请求头或环境变量的值填 null 可沿用原值。', 'Auto-connect servers will be tested again after saving. Use null to keep existing header or environment variable values.')
              : uiText('粘贴 JSON，可在 mcpServers 下批量添加。导入后自动连接，本地服务会运行配置中的命令。OAuth 服务需手动登录。',
                'Paste JSON. Add multiple servers under mcpServers. Imported servers connect automatically. Local servers run the configured commands. OAuth requires manual sign-in.')),
            h('textarea', { id: 'workpai-connector-json-input', value: json, spellCheck: false, disabled: busy,
              placeholder: jsonExample,
              onChange: (event: React.ChangeEvent<HTMLTextAreaElement>) => { setJson(event.target.value); setImported(null); setError(''); } }),
            imported && h('ul', { role: 'status', className: 'workpai-connector-results' }, imported.map(({ name, error }, index) =>
              h('li', { key: index }, name, ' · ', error ?? uiText('已导入', 'Imported')))), errorView),
          h('footer', { className: 'workpai-connector-json-footer' },
            h('button', { type: 'button', onClick: close, disabled: busy }, uiText('取消', 'Cancel')),
            h('button', { type: 'button', onClick: saveJson, disabled: busy || !json.trim() },
              dialog.id ? uiText('保存', 'Save') : uiText('导入', 'Import')))),
        dialog?.type === 'github' && h(Modal, { open: true, className: 'workpai-glass-dialog', onClose: close, title: uiText('连接 GitHub', 'Connect GitHub'), closeLabel: uiText('关闭', 'Close') },
          h('div', { className: 'workpai-connector-dialog' },
            authorizing ? h('div', { className: 'workpai-connector-fields' },
              h('p', { role: 'status' }, authorizationPhase === 'restoring' ? uiText('正在恢复 GitHub 连接…', 'Restoring GitHub connection…') : authorizationPhase === 'browser'
                ? uiText('在 GitHub 网页粘贴此验证码并确认授权。', 'Paste this code on GitHub and authorize access.') : uiText('正在连接 GitHub…', 'Connecting to GitHub…')),
              data?.githubAuth.userCode && h('div', { className: 'workpai-connector-code' },
                h('code', null, data.githubAuth.userCode),
                h(Button, { onClick: () => {
                  void navigator.clipboard.writeText(data.githubAuth.userCode!).then(
                    () => setError(''), () => setError(uiText('复制失败，请选中验证码手动复制。', 'Copy failed. Select and copy the code manually.')));
                } }, uiText('复制验证码', 'Copy code')),
                h(Button, { onClick: () => {
                  openedAuthorization.current = null;
                  openAuthorization(data.githubAuth);
                } }, uiText('打开 GitHub 授权页', 'Open GitHub authorization'))),
              h(Button, { disabled: busy, onClick: () => run({ action: 'github-cancel' }, () => setAuthorizationPhase(null)) }, uiText('取消授权', 'Cancel authorization')))
              : h(Button, { disabled: busy, onClick: startGithub }, uiText('使用浏览器授权', 'Authorize in browser')), errorView)),
        dialog?.type === 'detail' && entry && h(Modal, { key: entry.id, open: true, headless: true, onClose: close,
          title: entry.name, className: 'workpai-glass-dialog workpai-connector-detail-modal' },
          h('header', { className: 'workpai-connector-detail-header' },
            h(connectorIcon(entry.id)),
            h('div', { className: 'workpai-connector-detail-heading' },
              h('h2', null, entry.name), entry.description && h('p', null, connectorDescription(entry))),
            h(Button, { type: 'button', size: 'sm', className: 'workpai-connector-detail-close',
              'aria-label': uiText('关闭详情', 'Close details'), disabled: busy, onClick: close }, h(IconCloseOutlineRegular, { size: 16 }))),
          h('div', { className: 'workpai-connector-detail-body', tabIndex: 0, role: 'region', 'aria-label': uiText('连接器详情内容', 'Connector details') },
            h('div', { className: 'workpai-connector-detail-state' },
              h('span', { className: 'workpai-connector-status', role: 'status', 'data-available': entry.connected && !busy },
                busy ? uiText('正在处理…', 'Working…') : entry.connecting ? uiText('连接中', 'Connecting') : entry.connected ? uiText('已连接', 'Connected')
                  : entry.lastTest?.ok === false ? uiText('连接失败', 'Connection failed') : uiText('未连接', 'Disconnected')),
              !entry.connecting && entry.lastTest && h('small', null, uiText('最近测试 · ', 'Last test · '), entry.lastTest.ok ? uiText('成功', 'Success') : uiText('失败', 'Failed'), ' · ',
                new Date(entry.lastTest.at).toLocaleString(uiText('zh-CN', 'en-US')))),
            h('p', { className: 'workpai-connector-endpoint' }, entry.url || entry.command), errorView,
            !error && !busy && !entry.connecting && entry.lastTest?.error &&
              h('p', { className: 'workpai-connector-error', role: 'alert' }, entry.lastTest.error),
            h('div', { className: 'workpai-connector-row' },
              h(Button, { variant: 'outline', size: 'sm', disabled: busy || entry.connecting || entry.oauth?.status === 'pending', onClick: () => connect(entry) },
                entry.connected ? uiText('重新测试连接', 'Test again') : entry.auth === 'oauth' ? uiText('OAuth 登录', 'Sign in with OAuth') : entry.lastTest?.ok === false ? uiText('重试连接', 'Retry connection') : uiText('连接', 'Connect')),
              entry.id === 'github' && h('a', {
                href: 'https://github.com/apps/wehive-connector/installations/new', target: '_blank', rel: 'noopener noreferrer',
              }, uiText('管理仓库授权', 'Manage repository access')),
              entry.id !== 'github' && h(Button, { size: 'sm', disabled: busy, onClick: () => edit(entry) }, uiText('编辑配置', 'Edit configuration')),
              (entry.connected || entry.connecting || entry.autoConnect) && h(Button, { size: 'sm', disabled: busy,
                onClick: () => run({ action: 'disconnect', id: entry.id }) },
                entry.connecting ? uiText('取消连接', 'Cancel connection') : entry.connected ? uiText('断开连接', 'Disconnect') : uiText('停止自动连接', 'Stop auto-connect')),
              entry.id !== 'github' && h(Button, { size: 'sm', disabled: busy, onClick: () => setDialog({ type: 'remove', id: entry.id, returnToDetail: true }) }, uiText('移除', 'Remove'))),
            entry.oauth?.status === 'pending' && h('div', { className: 'workpai-connector-row', role: 'status' },
              uiText('正在等待 OAuth 授权…', 'Waiting for OAuth authorization…'),
              oauthUrl && h('a', { href: oauthUrl, target: '_blank', rel: 'noopener noreferrer' }, uiText('打开授权页', 'Open authorization page')),
              h(Button, { disabled: busy, onClick: () => run({ action: 'oauth-cancel', id: entry.id }) }, uiText('取消授权', 'Cancel authorization'))),
            entry.oauth?.error && h('p', { className: 'workpai-connector-error', role: 'alert' }, entry.oauth.error),
            h(ConnectorTools, { entry }))),
        dialog?.type === 'remove' && entry && h(Modal, { open: true, className: 'workpai-glass-dialog', onClose: close, title: uiText('删除连接器？', 'Delete connector?'), closeLabel: uiText('关闭', 'Close') },
          h('div', { className: 'workpai-connector-dialog' }, h('p', null, entry.name + uiText(' 将从已安装列表和可用工具中移除。', ' will be removed from installed connectors and available tools.')), errorView,
            h('footer', null, h(Button, { disabled: busy, onClick: () => dialog.returnToDetail ? detail(entry.id) : close() }, uiText('取消', 'Cancel')),
              h(Button, { disabled: busy, onClick: () => run({ action: 'delete', id: entry.id }, () => setDialog(null)) }, uiText('删除', 'Delete'))))));
    }
    return { ConnectorPanel, registerConnectorReferences };
  },
});
