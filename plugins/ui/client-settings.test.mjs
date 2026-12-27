import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { createSnapshotStore } from '@deepseek-ai/dsh-client-store';

async function clientFixture({ react = React, primitives = {}, globals = {}, skillFile, onOpenConversation, conversationView } = {}) {
  const chunks = [];
  const registrations = new Set();
  function register(entry) {
    const record = { entry };
    registrations.add(record);
    return () => assert.equal(registrations.delete(record), true);
  }
  let onRestart;
  let reconnections = 0;
  const window = {
    setInterval, clearInterval,
    officialDesktop: { skillFile, onOpenConversation, conversationView,
      onHostRestarted(listener) { onRestart = listener; return () => { onRestart = undefined; }; } },
  };
  const require = name => {
    if (name === 'react') return react;
    if (name === '@deepseek-ai/dsh-client-store') return { createSnapshotStore };
    if (name === 'react-dom') return { createPortal: () => null };
    assert.equal(name, '@deepseek-ai/dsh-client-ui-primitives');
    return new Proxy(primitives, { get: (target, key) => target[key] ?? (() => null) });
  };
  async function load(file) {
    const source = await readFile(new URL('./generated/' + file, import.meta.url), 'utf8');
    let result;
    window.__ModuleLoader__ = { load({ id, chunk, factory }) {
      assert.equal(id, 'ui');
      assert.equal(chunk, file === 'client.js' ? undefined : file);
      result = factory(require);
    } };
    runInNewContext(source, { window, URLSearchParams, location: { hash: '' }, ...globals });
    return result;
  }
  require.async = async path => {
    assert.ok(path.startsWith('./client.'));
    chunks.push(path.slice(2));
    return load(path.slice(2));
  };
  const module = await load('client.js');
  // The Cordis host owns the lifetime of injected services and their effects.
  const effects = [];
  const plugin = { ...module, async apply(ctx) {
    const stop = await module.apply(ctx);
    return () => {
      stop();
      for (const dispose of effects.splice(0).reverse()) dispose();
    };
  } };
  const context = {
    inject(names, fn) { if (names.every(name => this[name])) fn(this); },
    effect(setup) { effects.push(setup()); },
    sidebarRightTabs: { register },
    sessionPanelActivities: { register },
    slots: { inject: (_name, fn) => fn(), register: (meta, component) => register({ meta, component }),
      entriesOfSlot: () => [], subscribe: register },
    locale: { resolveText: text => text.zh, bind: () => () => '' },
    inputTriggers: { registerSource: register }, commandUi: { register, decorate: register },
    workspaces: { list: createSnapshotStore([]) },
    layout: { panelInfo: createSnapshotStore({ activePanelId: null }) },
    sidebarRight: { mounted: createSnapshotStore('fixture'), openTabs: createSnapshotStore([]) },
    uiConversation: { events: { register, entries: () => [], subscribe: register } },
    connection: { generation: createSnapshotStore(0), reconnect() { reconnections++; } },
  };
  return { plugin, context, window, chunks, registrations, load, restart() { onRestart?.(); }, count: () => reconnections };
}

async function skillMarketFixture(t, { skills = [], systemSkills = [], instructions = {}, externalSources,
  respond, startTrial, skillFile, clipboard }) {
  const state = new Map();
  const buttons = new Map();
  function button(props, ...children) {
    const label = props?.['aria-label'] ?? children.filter(item => typeof item === 'string').join('');
    if (label && !props?.disabled) buttons.set(label, props?.onClick);
    return React.createElement('button', props, ...children);
  }
  let loadMarket;
  let loadDetails;
  const { plugin, context, registrations } = await clientFixture({
    react: {
      ...React, useSyncExternalStore: () => 'zh',
      createElement: (type, ...args) => type === 'button' ? button(...args) : React.createElement(type, ...args),
      useState(initial) {
        // Preserve each control's state when a catalog update adds or removes siblings.
        const key = React.useId();
        if (!state.has(key)) state.set(key, initial);
        return [state.get(key), value => state.set(key, value)];
      },
      useEffect(effect, deps) {
        if (!deps.length) loadMarket = effect;
        else if (deps[0] && Object.hasOwn(instructions, deps[0])) loadDetails = effect;
      },
    },
    skillFile,
    globals: { AbortController, File, navigator: { clipboard }, fetch: async (path, options) => {
      if (respond && (path === '/api/worker' || options.method !== 'GET')) {
        return respond(path, options.method, options.body && JSON.parse(options.body));
      }
      if (path.startsWith('/api/worker/skill-market/details?')) {
        return Response.json({ markdown: instructions[new URL(path, 'https://workpai.test/').searchParams.get('id')] });
      }
      assert.equal(path, '/api/worker/skill-market');
      return Response.json({ skills, systemSkills, externalSources });
    } },
    primitives: {
      Modal: ({ children }) => children,
      Menu: ({ open, anchor, items, onSelect }) => React.createElement(React.Fragment, null, anchor, open &&
        items.map(item => button({ key: item.id, role: 'menuitem', disabled: item.disabled, onClick: () => onSelect(item.id) }, item.label))),
      Button: ({ children, ...props }) => button(props, children),
      Switch: ({ label, checked, disabled, onChange }) => button({
        role: 'switch', 'aria-label': label, 'aria-checked': checked, disabled, onClick: () => onChange(!checked),
      }),
      MarkdownText: ({ text }) => text,
      IconWarningOutlineRegular: () => 'warning-icon',
      IconCheckOutlineRegular: () => 'check-icon',
    },
  });
  t.after(await plugin.apply(context));
  const { meta, component } = [...registrations].find(({ entry }) => entry.meta?.name === 'main' && entry.meta.key === 'skill-market').entry;
  const injected = meta.inject();
  const { catalog } = injected;
  const open = new Map();
  let tabs;
  const view = { ...catalog, Catalog(props) {
    tabs = props.view;
    return React.createElement(catalog.Catalog, props);
  }, CatalogCard(props) {
    open.set(props.item.id, props.onOpen);
    return React.createElement(catalog.CatalogCard, props);
  } };
  function render() {
    buttons.clear();
    return renderToStaticMarkup(React.createElement(component, { ...injected, catalog: view, startTrial }));
  }
  render();
  t.after(loadMarket());
  await new Promise(resolve => setImmediate(resolve));
  const { codec } = [...registrations].find(({ entry }) => entry.name === 'workpai-skill').entry;
  return { render, open, tabs, locale: context.locale, codec, async click(label) {
    assert.ok(buttons.get(label), 'Expected an enabled button: ' + label);
    await buttons.get(label)();
    await new Promise(resolve => setImmediate(resolve));
    return render();
  }, async details(id) {
    open.get(id)();
    render();
    t.after(loadDetails());
    await new Promise(resolve => setImmediate(resolve));
    return render();
  } };
}

test('market cards flag incomplete skills and details never offer an ordinary install over missing files', async t => {
  const skills = [
    { id: 'anysearch', name: 'AnySearch', issue: '入口缺失', missing: ['SKILL.md'], repairable: true },
    { id: 'edited', name: 'Edited', issue: '文件已修改' },
    { id: 'fresh', name: 'Fresh' },
    { id: 'ready', name: 'Ready', installed: true, enabled: true },
  ].map(item => ({ marketplace: true, category: '专项工具', ...item }));
  const { render, open } = await skillMarketFixture(t, { skills });
  const market = render();
  open.get('anysearch')();
  const missing = render();
  assert.match(missing, /入口缺失 SKILL\.md.*补齐官方文件/u);
  assert.doesNotMatch(missing, /workpai-skill-dialog-footer|>安装<\/button>/u);
  open.get('edited')();
  assert.doesNotMatch(render(), /workpai-skill-dialog-footer|补齐官方文件/u);
  open.get('fresh')();
  assert.match(render(), /workpai-skill-dialog-footer.*>安装<\/button>/u);
  open.get('ready')();
  assert.match(render(), /workpai-skill-dialog-footer.*>删除<\/button>.*试用/u);
  assert.equal(market.match(/data-warning="true"[^>]*aria-label="需检查">warning-icon/gu)?.length, 2);
  assert.match(market, /aria-label="已安装">check-icon/u);
  assert.match(market, /aria-label="安装 Fresh"/u);
});

test('Installed lets users find and enable external skills by source without a dependency report', async t => {
  const skills = [
    { id: 'mine', name: 'mine', installed: true },
    { id: 'external-3bc1', name: 'chart-helper', installed: true, enabled: false, description: 'Draw a graph',
      external: { source: 'C:/Users/A/.agents/skills', path: 'C:/Users/A/.agents/skills/chart-helper', status: 'ready' } },
  ];
  const { render, tabs, locale } = await skillMarketFixture(t, { skills });
  assert.doesNotMatch(render(), /外部技能|chart-helper/u);
  tabs.selectTab('installed');
  const installed = render();
  assert.match(installed, /外部技能.*>mine<.*>chart-helper</u);
  assert.match(installed, /\.agents\/skills/u);
  assert.doesNotMatch(installed, /缺少|依赖/u);
  assert.match(installed, /aria-label="启用 chart-helper" aria-checked="false"><\/button>/u);
  assert.doesNotMatch(installed, /external-3bc1/u);
  tabs.setCategory('external');
  tabs.setSearch('.agents');
  locale.resolveText = text => text.en;
  const external = render();
  assert.match(external, /External skills.*chart-helper/u);
  assert.doesNotMatch(external, />mine<|Missing|Dependencies/iu);
});

test('External skill details open and reveal by ID and copy the full original Markdown', async t => {
  const markdown = '---\r\nname: graph\r\ndescription: Diagrams\r\n---\r\n# Create a graph\r\n';
  const files = [];
  let copied;
  const { render, tabs, details, click, locale } = await skillMarketFixture(t, {
    skills: [{ id: 'ext-graph', name: 'graph', installed: true, enabled: false,
      external: { source: 'C:/tools', path: 'D:/graph', revision: 'r1', status: 'ready' } }],
    instructions: { 'ext-graph': markdown },
    skillFile: async (...args) => { files.push(args); },
    clipboard: { async writeText(text) { copied = text; } },
  });
  tabs.selectTab('installed');
  render();
  await details('ext-graph');
  assert.match(await click('详情更多操作'), />打开<.*>在文件资源管理器中显示<.*>复制 Markdown</u);
  await click('打开');
  await click('详情更多操作');
  await click('在文件资源管理器中显示');
  assert.deepEqual(files, [['ext-graph', 'open', 'r1'], ['ext-graph', 'reveal', 'r1']]);
  locale.resolveText = text => text.en;
  render();
  assert.match(await click('More options'), />Open<.*>Show in File Explorer<.*>Copy Markdown</u);
  assert.match(await click('Copy Markdown'), /Markdown copied/u);
  assert.equal(copied, markdown);
});

test('External skill details disable all file actions when the source is unavailable', async t => {
  const { render, tabs, open, click } = await skillMarketFixture(t, {
    skills: [{ id: 'offline', name: 'offline', installed: true, enabled: true,
      external: { source: 'C:/tools', path: 'D:/offline', status: 'unavailable' } }],
  });
  tabs.selectTab('installed');
  render();
  open.get('offline')();
  assert.match(render(), /来源不可用.*无法读取技能/u);
  const menu = await click('详情更多操作');
  assert.deepEqual([...menu.matchAll(/role="menuitem" disabled="">([^<]+)</gu)].map(match => match[1]),
    ['打开', '在文件资源管理器中显示', '复制 Markdown']);
  assert.doesNotMatch(menu, />依赖</u);
});

test('External skills prompt for review after a change of source or instructions', async t => {
  const { render, tabs, details } = await skillMarketFixture(t, { skills: [{
    id: 'ext-changed', name: 'draw', installed: true, enabled: false,
    external: { source: 'D:/tools', path: 'D:/tools/draw', status: 'ready', changed: true },
  }], instructions: { 'ext-changed': 'Updated instructions.' } });
  tabs.selectTab('installed');
  assert.match(render(), /变更待确认/u);
  assert.match(await details('ext-changed'), /请核对后重新启用.*Updated instructions/u);
});

test('External skill details show the source and read-only instructions without a tool checklist in either language', async t => {
  const skills = [{
    id: 'ext-demo', name: 'draw', installed: true, enabled: false,
    external: { source: 'C:/Users/A/.agents/skills', path: 'D:/bundles/draw', status: 'ready' },
  }];
  const { render, tabs, details, locale } = await skillMarketFixture(t, {
    skills, instructions: { 'ext-demo': '---\nname: draw\nrequires: {bins: [dot]}\n---\nRun `dot graph`. <img src="remote">' },
  });
  tabs.selectTab('installed');
  assert.match(render(), /aria-label="启用 draw" aria-checked="false"><\/button>/u);
  const detail = await details('ext-demo');
  assert.match(detail, /来源.*C:\/Users\/A\/\.agents\/skills.*实际目录.*D:\/bundles\/draw/u);
  assert.match(detail, /Run `dot graph`.*解除引用.*disabled[^>]*>试用/u);
  assert.doesNotMatch(detail, /编辑|删除|<img|<textarea|name: draw|ext-demo|依赖|缺少|requires/u);
  locale.resolveText = text => text.en;
  const english = render();
  assert.match(english, /Source.*Skill folder.*Run `dot graph`.*Unlink.*Try/u);
  assert.doesNotMatch(english, /dependencies|missing|unverified/iu);
});

test('External skills can be enabled, tried by reference, disabled and unlinked while retaining the original', async t => {
  const skill = {
    id: 'ext-cfc1', name: 'design', installed: true, enabled: false,
    external: { source: 'D:/tools', path: 'D:/tools/design', revision: 'checked-source', status: 'ready' },
  };
  let trial;
  const { render, tabs, click, details, codec } = await skillMarketFixture(t, {
    skills: [skill], instructions: { 'ext-cfc1': 'Read this.' },
    startTrial: (_workspaces, reference) => { trial = reference; },
    respond(path, method, body) {
      if (path === '/api/worker') return Response.json({ workspaces: [] });
      assert.equal(path, '/api/worker/skill-market?id=ext-cfc1');
      if (method === 'DELETE') return Response.json({ skills: [] });
      assert.equal(method, 'PUT');
      assert.deepEqual(body, body.enabled ? { enabled: true, revision: 'checked-source' } : { enabled: false });
      skill.enabled = body.enabled;
      return Response.json({ skills: [skill] });
    },
  });
  tabs.selectTab('installed');
  render();
  assert.match(await click('启用 design'), /aria-checked="true"/u);
  await details(skill.id);
  await click('试用');
  assert.equal(trial.ref, 'ext-cfc1');
  assert.equal(trial.label, 'design');
  assert.equal(trial.clipboardText, '@design');
  assert.equal(codec.clipboardText(trial.ref), '@design');
  assert.equal(await codec.serialize(trial.ref), ' @技能:ext-cfc1 ');
  skill.external.status = 'unavailable';
  await assert.rejects(codec.serialize(trial.ref), /来源不可用/u);
  skill.external.status = 'ready';
  assert.match(await click('启用 design'), /aria-checked="false"/u);
  await assert.rejects(codec.serialize(trial.ref), /不可用/u);
  await details(skill.id);
  const confirmation = await click('解除引用');
  assert.match(confirmation, /不会删除源文件/u);
  assert.doesNotMatch(confirmation, />删除<|管理来源/u);
  assert.doesNotMatch(await click('解除引用'), /design/u);
});

// Render the installed DSH components against the compiled UI plugin, replacing only styles and primitives.
async function nativeRenderer(source, copied) {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(import.meta.resolve(source))],
    format: 'cjs', jsx: 'automatic', bundle: true, write: false, packages: 'external', external: ['*.css'],
  });
  const native = { exports: {} };
  const require = createRequire(import.meta.url);
  runInNewContext(outputFiles[0].text, { module: native, require(name) {
    if (name.endsWith('.css')) return {};
    if (name === '@deepseek-ai/dsh-client-ui-primitives/client') return {
      Tooltip: ({ children }) => children, IconCopyOutlineRegular: () => null, IconQueueOutlineRegular: () => null,
      IconEditOutlineRegular: () => null, IconTrashOutlineRegular: () => null, IconSendOutlineRegular: () => null,
      TextShimmer: ({ children }) => children, IconBrowseOutlineRegular: () => null,
      IconThinkOutlineRegular: () => null, IconChevronDownOutlineRegular: () => null,
      useClipboardCopy(text) { copied.push(text); return {}; },
    };
    return require(name);
  } });
  return native.exports;
}

test('an explicit permission choice saves even the current level and refreshes only the selected chat', async t => {
  let sessionId, menu;
  const calls = [];
  const access = new Map([['other', 'read-only'], ['current', 'full-access']]);
  const { plugin, context, registrations } = await clientFixture({
    react: { ...React, useContext: () => ({ sessionId }), useSyncExternalStore(subscribe, read) {
      const snapshot = read();
      if (snapshot.loaded === false) t.after(subscribe(() => {}));
      return snapshot;
    } },
    primitives: { Menu(props) { menu = props; return null; } },
    globals: { AbortController, File, queueMicrotask, document: new EventTarget(),
      async fetch(path, { method, body }) {
        calls.push([method, path, body && JSON.parse(body)]);
        if (method === 'PATCH') {
          access.set(path.split('/').at(-2), JSON.parse(body).access);
          return Response.json({});
        }
        const id = new URL(path, 'https://workpai.test/').searchParams.get('conversationId');
        return Response.json({ workspace: { id: 'project' }, projectWorker: { id: 'worker', access: access.get(id) } });
      },
    },
  });
  context.locale.getSnapshot = () => ({ active: 'zh' });
  t.after(await plugin.apply(context));
  const { component } = [...registrations].find(({ entry }) => entry.meta?.name === 'conversation.input.permission').entry;
  function render(id) {
    sessionId = id;
    renderToStaticMarkup(React.createElement(component));
  }
  render('other');
  render('current');
  await new Promise(resolve => setImmediate(resolve));
  calls.length = 0;
  render('current');
  assert.equal(menu.selectedId, 'full-access');
  for (const next of ['full-access', 'workspace-write']) {
    menu.onSelect(next);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls.splice(0), [
      ['PATCH', '/api/worker/conversations/current/worker', { access: next }],
      ['GET', '/api/worker?conversationId=current', undefined],
    ]);
    render('current');
    assert.equal(menu.selectedId, next);
  }
  render('other');
  assert.equal(menu.selectedId, 'read-only');
});

test('reopening a Worker turn shows its recorded duration in the native process label', async t => {
  const { TurnProcessNodeView } = await nativeRenderer('@deepseek-ai/dsh-client-ui-chat/src/client/chat/TurnProcessNodeView.tsx');
  const process = { options: { key: 'turn-process' }, component: TurnProcessNodeView };
  const { plugin, context } = await clientFixture();
  context.slots.entriesOfSlot = slot => slot === 'conversation.chat.node' ? [process] : [];
  t.after(await plugin.apply(context));
  const timing = { startedAt: 1000, finishedAt: 53821 };
  function render(workPaiTiming, subagentCount = 0, reason = 'completed') {
    const start = Object.freeze({ time: 90000 });
    const end = Object.freeze({ time: 90005, data: { reason: { kind: reason }, workPaiTiming } });
    const turn = Object.freeze({ status: 'closed', start, end });
    const node = { kind: 'turn-process', data: { turn: 1, subagentCount }, location: { kind: 'turn', turn } };
    const html = renderToStaticMarkup(React.createElement(process.component, {
      node, turnProcess: { foldable: false, hasContent: true },
      t: key => ({ 'message.turnProcess.took': '用时', 'duration.secondUnit': '秒' })[key] ?? key,
    }));
    return html.replace(/<[^>]+>/gu, '');
  }
  assert.match(render(timing), /用时52秒/u);
  assert.match(render(timing, 2), /用时52秒/u);
  assert.match(render(undefined), /用时1秒/u);
  assert.doesNotMatch(render(null), /用时/u);
  assert.doesNotMatch(render(timing, 0, 'interrupted'), /用时/u);
});

test('automatic compaction replaces Processing and folds with the completed turn between tool calls', async t => {
  const { ChatFlow } = await nativeRenderer('@deepseek-ai/dsh-client-ui-chat/src/client/chat/ChatFlow.tsx');
  const { compactionDefinition } = await nativeRenderer('@deepseek-ai/dsh-client-ui-chat/src/client/conversation-nodes/compaction.ts');
  const { ProcessState } = await nativeRenderer('@deepseek-ai/dsh-client-ui-chat/src/client/conversation-nodes/process-groups.ts');
  const original = compactionDefinition.buildViewNode;
  const flow = { options: {}, component: ChatFlow };
  const marker = { options: { key: 'compaction' }, component: () => 'native' };
  const { plugin, context } = await clientFixture({ react: {
    ...React, useSyncExternalStore: (subscribe, read) => React.useSyncExternalStore(subscribe, read, read),
  } });
  context.locale.getSnapshot = () => ({ active: 'zh' });
  context.slots.entriesOfSlot = slot => ({
    'conversation.chat.flow': [flow], 'conversation.chat.node': [marker],
  })[slot] ?? [];
  context.uiConversation.events.entries = () => [compactionDefinition];
  const dispose = await plugin.apply(context);
  t.after(() => { dispose(); assert.equal(compactionDefinition.buildViewNode, original); });
  function render(ended, closed, { health = null, expanded = false } = {}) {
    const turn = { turn: 1, start: { time: 100 }, status: closed ? 'closed' : 'open',
      end: closed ? { data: { reason: { kind: 'completed' } } } : undefined };
    const location = { kind: 'turn', turn };
    const data = { turn: 1, compactionId: 'workpai-auto-compact:1' };
    const start = { event: { type: 'compaction/start', seq: 2, data }, location };
    const end = { event: { type: 'compaction/end', seq: 3, data }, location };
    const options = { key: 'auto', id: data.compactionId, start, matches: ended ? [start, end] : [start] };
    const node = compactionDefinition.buildViewNode(options);
    assert.equal(compactionDefinition.buildViewNode({ ...options, id: 'other' }).groupTree, undefined);
    const tool = (key, anchorSeq) => ({ key, kind: 'tool-call', anchorSeq, location,
      data: { root: { kind: 'tool-result', callId: key, call: { name: 'read' }, subCalls: [] } } });
    const nodes = new Map([['before', tool('before', 1)], [node.key, node]]);
    if (ended) nodes.set('after', tool('after', 4));
    if (closed) nodes.set('reply', { key: 'reply', kind: 'assistant-step', anchorSeq: 5, location,
      data: { step: 3, blocks: [{ kind: 'text', text: 'reply' }] } });
    const order = [...nodes.keys()];
    const state = new ProcessState();
    state.accept({
      kind: 'replace', order, timeline: { turns: new Map([[1, turn]]) },
      readTurn: () => order, readNode: key => nodes.get(key),
      readPosition(key) {
        const index = order.indexOf(key);
        return { turn: 1, previous: order[index - 1], next: order[index + 1] };
      },
    });
    const { entries, groups } = state.output();
    const sessionId = 'workpai-claude-test';
    const process = { turn: 1, turnClosed: closed, turnStarted: true,
      spec: { turn: 1, processStartSeq: 1, answerAnchorSeq: 5, answerStep: 3 } };
    return renderToStaticMarkup(React.createElement(flow.component, {
      sessionId, entries, pendingInputs: [], t: key => key,
      useSession: select => select({ running: !closed }), useConnectionState: select => select('connected'),
      useChat: select => select({ nodes, navigation: { items: () => [{ anchorKey: node.key }] } }),
      useChatNode: (key, select = value => value) => select(nodes.get(key)),
      useChatNodeBottom: () => false, useChatNodeProcess: () => process,
      useChatGroup: (key, select) => select(groups.snapshots.find(group => group.key === key)),
      useGroupAction: () => ({ current: null }), useGroupHeaderAction: () => {},
      useStore: select => select({ turnProcesses: expanded ? [{ turn: 1, answerStep: 3 }] : [] }),
      usePresentation: select => select({ foldCompletedTurns: true, stepGrouping: 'collapsed' }),
      useProjection: key => key === 'workPaiRunHealth' ? health : null,
      renderSlot: (_name, props) => props.node.kind === 'compaction'
        ? React.createElement(marker.component, { ...props, sessionId }) : props.node.key,
    }));
  }
  const running = render(false, false);
  assert.match(running, /正在压缩上下文/u);
  assert.doesNotMatch(running, /data-turn-process-hidden|Processing/u);
  assert.match(render(false, false, { health: 'compacting' }), /压缩长时间没有新进展/u);
  assert.match(render(true, false), /上下文已自动压缩.*>after<.*Processing/u);
  const closed = render(true, true);
  assert.match(closed, /data-chat-flow-kind="compaction"[^>]*data-turn-process-hidden="true"/u);
  assert.doesNotMatch(closed, /data-chat-flow-kind="assistant-step"[^>]*data-turn-process-hidden|Processing/u);
  const expanded = render(true, true, { expanded: true });
  assert.match(expanded, />before<.*上下文已自动压缩.*>after<.*>reply</u);
  assert.doesNotMatch(expanded, /data-turn-process-hidden|Processing/u);
});

test('external skill names are visible and copyable on the first local and inbox echoes before history arrives', async t => {
  const copied = [];
  const { ChatFlow } = await nativeRenderer('@deepseek-ai/dsh-client-ui-chat/src/client/chat/ChatFlow.tsx', copied);
  const flow = { options: {}, component: ChatFlow };
  const name = 'Ego-Browser-' + 'A'.repeat(40);
  const skills = ['a', 'b'].map(key => ({
    id: 'ext_' + key.repeat(16) + '-' + name.toLowerCase().slice(0, 43), name,
    installed: true, enabled: true, external: { status: 'ready' },
  }));
  const { plugin, context, registrations } = await clientFixture({
    react: { ...React, useSyncExternalStore: (subscribe, read) => React.useSyncExternalStore(subscribe, read, read) },
    globals: { File, fetch: async () => Response.json({ skills }) },
  });
  context.slots.entriesOfSlot = slot => slot === 'conversation.chat.flow' ? [flow] : [];
  t.after(await plugin.apply(context));
  // A restored draft can be sent without opening the market in this renderer.
  const { codec } = [...registrations].find(({ entry }) => entry.name === 'workpai-skill').entry;
  const [first, second] = await Promise.all(skills.map(skill => codec.serialize(skill.id)));
  assert.equal(first, ' @技能:' + skills[0].id + ' ');
  assert.equal(second, ' @技能:' + skills[1].id + ' ');
  const file = { name: 'input.txt' };
  const prompt = first + 'run' + second + '@技能:anysearch';
  const inbox = Object.freeze({ type: 'text', text: second });
  const submission = Object.freeze({ requestId: 'local', placement: 'transcript', text: prompt,
    attachments: [{ type: 'file', value: file }] });
  const pendingInputs = [submission, { id: 'inbox', content: [inbox, { type: 'file', attachment: file }] }];
  const markup = renderToStaticMarkup(React.createElement(flow.component, {
    sessionId: 'workpai-claude-test', entries: [], pendingInputs, useProjection: () => null,
    useSession: select => select({ running: false }), useConnectionState: select => select('connected'),
    useChat: select => select({ nodes: new Map(), navigation: { items: () => [] } }),
    useChatNode: (_key, select) => select(), t: key => key,
    renderFactorySlot(slot, { content }) {
      assert.equal(slot, 'conversation.chat.user.content');
      assert.equal(content.attachments[0].file, file);
      return React.createElement('p', null, content.text);
    },
  }));
  const label = ' @技能:' + name + ' ';
  assert.match(markup, /data-submission-echo="true"/u);
  assert.match(markup, /data-pending-steering="true"/u);
  assert.deepEqual([...markup.matchAll(/<p>(.*?)<\/p>/gu)].map(match => match[1]), [label + 'run' + label + '@技能:anysearch', label]);
  assert.deepEqual(copied, [label + 'run' + label + '@技能:anysearch', label]);
  assert.equal(codec.clipboardText(skills[0].id), '@' + name);
  assert.equal(pendingInputs[0].text, prompt);
  assert.equal(pendingInputs[1].content[0].text, second);
});

test('external skill queue previews keep the original ID available for editing and execution', async t => {
  const { QueueDock } = await nativeRenderer('@deepseek-ai/dsh-client-ui-conversation/src/client/queue/QueueDock.tsx');
  const queue = { options: { id: 'queue' }, component: QueueDock };
  const { plugin, context } = await clientFixture();
  context.slots.entriesOfSlot = slot => slot === 'conversation.input.dock' ? [queue] : [];
  t.after(await plugin.apply(context));
  const text = '@技能:ext_0123456789abcdef-ego-browser run';
  const submission = Object.freeze({ requestId: 'local', placement: 'queued', text, attachments: [] });
  const block = Object.freeze({ type: 'text', text });
  const row = { id: 'queued', source: { kind: 'user', rpcId: 'local' }, content: [block] };
  for (const admitted of [false, true]) {
    const markup = renderToStaticMarkup(React.createElement(queue.component, {
      sessionId: 'workpai-claude-test', t: key => key, useProjection: () => ({ 'next-turn': admitted ? [row] : [] }),
      useSession: select => select({ pendingSubmissions: [submission], subagent: null }),
      renderFactorySlot: (_name, props) => props.text,
    }));
    assert.match(markup, /@技能:ego-browser run/u);
    assert.match(markup, /aria-label="queue.edit"/u);
    assert.doesNotMatch(markup, /ext_/u);
    assert.equal(submission.text, text);
    assert.equal(row.content[0].text, text);
  }
});

test('Installed keeps search but has no manual refresh or source manager in either language', async t => {
  const { render, tabs, locale } = await skillMarketFixture(t, {
    externalSources: { defaultDirectory: 'C:/Users/A/.agents/skills', detached: [] },
  });
  tabs.selectTab('installed');
  assert.match(render(), /搜索技能/u);
  assert.doesNotMatch(render(), /管理来源|刷新技能|已解除引用/u);
  tabs.setCategory('external');
  locale.resolveText = text => text.en;
  assert.match(render(), /Search Skills/u);
  assert.doesNotMatch(render(), /Manage sources|Refresh skills|Unlinked skills/u);
});

test('External skills only show the unlinked list when needed and restore the original reference disabled', async t => {
  const detached = { id: 'ext-875d', name: 'writer', path: 'D:/tools/writer' };
  const externalSources = { defaultDirectory: 'D:/tools', detached: [detached] };
  const { render, tabs, click } = await skillMarketFixture(t, {
    externalSources,
    respond(path, method, body) {
      assert.equal(path, '/api/worker/skill-market/sources');
      assert.equal(method, 'POST');
      assert.deepEqual(body, { action: 'restore', id: 'ext-875d' });
      return Response.json({ skills: [{
        id: 'ext-875d', name: 'writer', enabled: false, installed: true,
        external: { source: 'D:/tools', path: detached.path, status: 'ready' },
      }], externalSources: { ...externalSources, detached: [] } });
    },
  });
  tabs.selectTab('installed');
  assert.doesNotMatch(render(), /已解除引用|管理来源/u);
  tabs.setCategory('external');
  assert.match(render(), /<details[^>]*><summary>已解除引用.*writer.*D:\/tools\/writer.*>恢复引用</u);
  const restored = await click('恢复引用 writer');
  assert.doesNotMatch(restored, /已解除引用|ext-875d/u);
  assert.match(restored, /aria-label="启用 writer" aria-checked="false"><\/button>/u);
});

test('Entering Installed discovers changes to external skills automatically and keeps the search text', async t => {
  const skills = [];
  const { render, tabs, click } = await skillMarketFixture(t, { skills });
  tabs.setSearch('draw');
  render();
  assert.doesNotMatch(await click('已安装'), /启用 draw/u);
  await click('系统');
  skills.push({ id: 'ext-aa', name: 'draw', installed: true, enabled: false,
    external: { source: 'D:/tools', path: 'D:/tools/draw', status: 'ready' } });
  const result = await click('已安装');
  assert.match(result, /value="draw".*aria-label="启用 draw" aria-checked="false"><\/button>/u);
  await click('市场');
  skills.pop();
  assert.doesNotMatch(await click('已安装'), /启用 draw/u);
});

test('System shows loaded WorkPai skills and available SDK skills with read-only details in both languages', async t => {
  const ids = ['skill-creator', 'skill-installer', 'office', 'diagnose-windows-sandbox-acl',
    'computer-use', 'workpai-help', 'task-settings', 'independent-review'];
  const sdk = ['run', 'dataviz', 'code-review', 'simplify'];
  const systemSkills = [...ids, ...sdk].map(id => ({
    id, name: '旧名称', description: id + ' 说明', markdown: id + ' instructions',
    ...(sdk.includes(id) && { source: 'claude-sdk' }),
    // Older catalogs marked two skills as optional.
    onDemand: id === 'task-settings' || id === 'independent-review',
  }));
  const skills = [{ id: 'code-review', name: 'Personal reviewer', enabled: true, installed: true }];
  const { render, open, tabs, locale, click } = await skillMarketFixture(t, { systemSkills, skills });
  tabs.setSearch('no-match');
  tabs.selectTab('system');
  const system = render();
  assert.match(system, /市场.*已安装<span class="workpai-connector-count">1<.*系统<span class="workpai-connector-count">12</u);
  assert.deepEqual([...system.matchAll(/<strong[^>]*>([^<]+)<\/strong>/gu)].map(match => match[1]), [...ids, ...sdk]);
  assert.equal(system.match(/data-available="true">默认加载</gu)?.length, 8);
  assert.equal(system.match(/data-available="true">默认可用</gu)?.length, 4);
  assert.match(system, /无需安装/u);
  assert.doesNotMatch(system, /按需加载|旧名称|workpai-connector-subtitle|type="search"|workpai-connector-categories|workpai-connector-card-action/u);
  open.get('independent-review')();
  const details = render();
  assert.match(details, /independent-review <span>WorkPai<\/span>.*技能说明.*independent-review instructions/u);
  assert.doesNotMatch(details, /workpai-skill-dialog-footer|workpai-connector-switch/u);
  await click('关闭详情');
  open.get('code-review')();
  const sdkDetails = render();
  assert.match(sdkDetails, /code-review <span>Claude Agent SDK<\/span>.*技能说明.*code-review instructions/u);
  assert.doesNotMatch(sdkDetails, /Personal reviewer|workpai-skill-dialog-footer|role="switch"/u);
  locale.resolveText = text => text.en;
  const english = render();
  assert.equal(english.match(/data-available="true">Auto-loaded</gu)?.length, 8);
  assert.equal(english.match(/data-available="true">Available</gu)?.length, 4);
  assert.match(english, /Claude Agent SDK.*Skill instructions/u);
  assert.doesNotMatch(english, /旧名称|说明|默认加载|默认可用/u);
  await click('Close details');
  open.get('independent-review')();
  assert.match(render(), /Skill instructions.*independent-review instructions/u);
});

test('connectors omit the system tab and the skill catalog shares card dimensions across tabs', async () => {
  const { load } = await clientFixture();
  const catalog = await load('client.catalog.js');
  const { Catalog } = catalog({ uiText: zh => zh });
  const connectors = renderToStaticMarkup(React.createElement(Catalog, {
    id: 'workpai-connector', label: '连接器', ready: true, market: [], installed: [], categories: [],
    view: { tab: 'market', category: 'all', search: '' },
  }));
  assert.doesNotMatch(connectors, /系统/u);
  assert.match(connectors, /type="search"/u);
  const css = await readFile(new URL('./connectors.css', import.meta.url), 'utf8');
  assert.match(css, /\.workpai-connector-grid\s*\{[\s\S]*grid-template-columns: repeat\(3, minmax\(0, 1fr\)/u);
  assert.match(css, /\.workpai-connector-main\s*\{[\s\S]*min-height: 102px/u);
  assert.doesNotMatch(css, /:has\(> \[data-view=system\]/u);
  assert.doesNotMatch(css, /\.workpai-connector-card\[data-view=system\]/u);
});

test('clicking a completion notification opens its conversation even while the desktop is loading', async () => {
  const ipcRenderer = new EventEmitter();
  const views = [];
  ipcRenderer.send = (channel, id) => {
    assert.equal(channel, 'official:conversation-view');
    views.push(id);
  };
  const window = { location: { hash: '' } };
  const contextBridge = { exposeInMainWorld(name, value) { window[name] = value; } };
  const preload = await readFile(new URL('../../src/official/generated/preload.cjs', import.meta.url), 'utf8');
  runInNewContext(preload, {
    window, URLSearchParams, process: { isMainFrame: true, platform: 'win32' }, exports: {},
    require: () => ({ ipcRenderer, contextBridge }),
  });
  const click = id => ipcRenderer.emit('official:open-conversation', {}, id);
  click('finished');
  const { plugin, context, window: ui } = await clientFixture(window.officialDesktop);
  const columns = [];
  ui.workPaiWorkspacePins = {
    chatWorkspace: id => id === 'finished' ? { workspaceId: 'temporary' } : undefined,
    setActiveColumn: name => columns.push(name),
  };
  const current = context.sidebarRight.mounted;
  context.uiWorkspace = { openSession(id) { current.set(id); } };
  context.workspaces.list.set({ phase: 'pending', items: [], archivedSessionIds: [] });
  const dispose = await plugin.apply(context);
  assert.equal(current.getSnapshot(), 'fixture');
  context.workspaces.list.set({ phase: 'ready', items: [
    { workspaceId: 'temporary', sessionIds: ['finished'] }, { workspaceId: 'project', sessionIds: ['other'] },
  ], archivedSessionIds: [] });
  assert.equal(current.getSnapshot(), 'finished');
  assert.deepEqual(columns, ['chats']);
  assert.deepEqual(views.filter(Boolean), ['finished']);
  click('finished');
  assert.deepEqual(views.filter(Boolean), ['finished', 'finished'], 'a click can refocus the already mounted session');
  click('other');
  assert.equal(current.getSnapshot(), 'other');
  assert.deepEqual(columns, ['chats', 'chats', 'projects']);
  assert.equal(views.at(-1), 'other');
  dispose();
  assert.equal(views.at(-1), null);
  const sent = views.length;
  click('finished');
  assert.equal(current.getSnapshot(), 'other');
  current.set('finished');
  assert.equal(views.length, sent);
});

test('the taskbar badge follows visible sessions, ignoring covered sessions and incomplete workspace lists', async () => {
  const views = [];
  const { plugin, context } = await clientFixture({
    onOpenConversation() { return () => {}; },
    conversationView(id, removed = []) { views.push([id, ...removed]); },
  });
  const list = context.workspaces.list;
  const panel = context.layout.panelInfo;
  const items = [{ sessionIds: ['a', 'b', 'c'] }];
  context.sidebarRight.mounted.set('a');
  list.set({ phase: 'ready', items, archivedSessionIds: [] });
  const dispose = await plugin.apply(context);
  assert.deepEqual(views, [['a']]);
  panel.set({ activePanelId: 'settings' });
  context.sidebarRight.mounted.set('b');
  assert.deepEqual(views, [['a'], [null]]);
  panel.set({ activePanelId: null });
  assert.equal(views.at(-1)[0], 'b');
  list.set({ phase: 'pending', items: [], archivedSessionIds: [] });
  list.set({ phase: 'ready', items, archivedSessionIds: ['a'] });
  list.set({ phase: 'ready', items: [{ sessionIds: ['b'] }], archivedSessionIds: [] });
  assert.deepEqual(views.filter(row => row.length > 1), [['b', 'a'], ['b', 'c']]);
  dispose();
  const sent = views.length;
  panel.set({ activePanelId: 'home' });
  list.set({ phase: 'ready', items: [], archivedSessionIds: [] });
  assert.equal(views.length, sent);
});

test('a stale completion notification leaves the current conversation open after archive or deletion', async t => {
  let click;
  const views = [];
  const { plugin, context } = await clientFixture({
    onOpenConversation(listener) { click = listener; },
    conversationView(id) { views.push(id); },
  });
  const current = context.sidebarRight.mounted;
  context.uiWorkspace = { openSession(id) { current.set(id); } };
  const list = context.workspaces.list;
  const items = [{ sessionIds: ['finished', 'fixture'] }];
  list.set({ phase: 'ready', items, archivedSessionIds: [] });
  t.after(await plugin.apply(context));
  list.set({ phase: 'ready', items, archivedSessionIds: ['finished'] });
  views.length = 0;
  click('finished');
  assert.equal(current.getSnapshot(), 'fixture');
  assert.deepEqual(views, ['fixture'], 'the desktop still knows which session is visible on the next focus');
  list.set({ phase: 'ready', items: [{ sessionIds: ['fixture'] }], archivedSessionIds: [] });
  views.length = 0;
  click('finished');
  assert.equal(current.getSnapshot(), 'fixture');
  assert.deepEqual(views, ['fixture']);
});

test('built UI requests the model catalog, loads the registered chunks in order and detaches all slots', async () => {
  const fixture = await clientFixture();
  const { plugin, context, chunks, registrations } = fixture;
  assert.ok(plugin.inject.includes('remote.models'));
  const dispose = await plugin.apply(context);
  assert.deepEqual(chunks, ['session-controls', 'catalog', 'composer-menu', 'connectors', 'memory', 'project-tasks',
    'wechat', 'about', 'diagnostics'].map(name => 'client.' + name + '.js'));
  assert.ok([...registrations].some(({ entry }) => entry.meta?.id === 'workpai-robots'));
  for (const id of ['workpai-changes', 'workpai.workspace-changes', 'workpai-subagents', 'workpai-background']) {
    assert.ok([...registrations].some(({ entry }) => (entry.meta?.id ?? entry.id) === id), id);
  }
  fixture.restart();
  assert.equal(fixture.count(), 1);
  context.connection.generation.set(1);
  fixture.restart();
  assert.equal(fixture.count(), 1);
  dispose();
  context.connection.generation.set(0);
  fixture.restart();
  assert.equal(fixture.count(), 1);
  assert.equal(registrations.size, 0);
});

test('memory settings keep rendering when the model catalog namespace is unavailable', async () => {
  const client = await readFile(new URL('./generated/client.memory.js', import.meta.url), 'utf8');
  assert.match(client, /Promise\.resolve\(\)\s*\.then\(\(\) => ctx\.remote\.models\.catalog\(\)\)\s*\.catch\(\(\) => null\)/u);
  assert.doesNotMatch(client, /Map\.groupBy/u);
});

test('the memory settings slot catches a component render error and presents it in the page', async () => {
  const { plugin, context, registrations } = await clientFixture();
  const dispose = await plugin.apply(context);
  const slot = [...registrations].find(({ entry }) => entry.meta?.name === 'settings.section' && entry.meta.id === 'workpai-memory-settings').entry;
  const element = slot.component();
  assert.equal(element.props.children.props.ctx, context);
  const boundary = new element.type(element.props);
  boundary.state = element.type.getDerivedStateFromError(new Error('fixture'));
  assert.match(renderToStaticMarkup(boundary.render()), /记忆设置暂时无法显示.*fixture/u);
  dispose();
});

test('project controls and views follow language changes in the same session', async () => {
  let active = 'zh';
  const components = {};
  const primitives = new Proxy({ Button: ({ children }) => children }, { get: (target, key) => target[key] ?? (() => null) });
  const modules = {
    react: { ...React, useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot() },
    '@deepseek-ai/dsh-client-store': { createSnapshotStore: value => ({ getSnapshot: () => value }) },
    '@deepseek-ai/dsh-client-ui-primitives': primitives,
  };
  const window = {
    __ModuleLoader__: {
      load({ factory }) {
        const create = factory(name => modules[name]);
        Object.assign(components, create({
          useUiLocale: () => active,
          uiText: (zh, en, ...args) => (active === 'zh' ? zh : en).replace(/\{(\d+)\}/gu, (_, index) => args[index]),
        }));
      },
    },
  };
  for (const file of ['./generated/client.memory.js', './generated/client.project-tasks.js']) {
    runInNewContext(await readFile(new URL(file, import.meta.url), 'utf8'), { window });
  }
  const props = { sessionId: 'session-1', workspaceId: 'workspace-1' };
  const render = component => renderToStaticMarkup(React.createElement(component, props));
  for (active of ['zh', 'en', 'zh']) {
    const markup = [components.MemoryToggle, components.ProjectManagementToggle, components.MemoryPage,
      components.ProjectTaskBoard].map(render).join('');
    if (active === 'en') {
      assert.match(markup, />Memory<.*>Project tracking<.*Chat memory.*Search memories and chats.*Entire project/u);
      assert.match(markup, /Project tasks.*New task.*In progress.*Manage groups.*Progress.*Next step.*Notes/u);
      assert.doesNotMatch(markup, /\p{Script=Han}|\{\d+\}/u);
    } else {
      assert.match(markup, />记忆<.*>项目记录<.*会话记忆.*搜索记忆与对话.*整个项目/u);
      assert.match(markup, /项目任务.*新建事项.*进行中.*管理分组.*当前进展.*下一步.*备注/u);
    }
  }
});

test('a ready update prompts once per window and leaves the entire Settings button clickable',
  { skip: process.env.WORKPAI_TEST_EDGE !== '1', timeout: 15_000 }, async t => {
    const browser = await chromium.launch({ channel: 'msedge' });
    t.after(() => browser.close());
    const context = await browser.newContext();
    const script = await readFile(new URL('./generated/client.about.js', import.meta.url), 'utf8');
    const css = await readFile(new URL('./settings.css', import.meta.url), 'utf8');
    await context.route('https://workpai.test/', route => route.fulfill({
      contentType: 'text/html',
      body: `<div data-slot="sidebar" style="position: fixed; bottom: 8px"><div data-slot="settings.launcher">
        <button><span data-slot="settings.trigger"><svg width="20" height="20"></svg></span></button>
      </div></div>`,
    }));
    async function openWindow() {
      const page = await context.newPage();
      await page.goto('https://workpai.test/');
      await page.addStyleTag({ content: css });
      await page.evaluate(() => {
        window.officialDesktop = { settings: async action => {
          if (action === 'read') return { phase: 'ready', latest: '1.2.3', quick: true };
          if (action === 'idle') return true;
        } };
        window.__ModuleLoader__ = { load({ factory }) {
          factory(() => ({})).registerUpdatePrompt({
            locale: { getSnapshot: () => ({ active: 'en' }), subscribe: () => () => {} },
          });
        } };
      });
      await page.addScriptTag({ content: script });
      await page.getByRole('button', { name: 'Restart now' }).waitFor();
      return page;
    }
    const page = await openWindow();
    await page.getByRole('button', { name: 'Later' }).click();
    await page.evaluate(() => {
      // Exercise both former badge selectors even if an older host sets its availability flag.
      document.documentElement.setAttribute('data-workpai-update-available', '');
      document.body.insertAdjacentHTML('beforeend',
        '<div data-shortcut-modal="settings"><nav><button><svg class="workpai-about-icon"></svg></button></nav></div>');
    });
    const about = page.locator('nav button');
    assert.equal(await about.evaluate(button => getComputedStyle(button, '::after').content), 'none');
    await page.locator('[data-shortcut-modal]').evaluate(modal => modal.remove());
    const clicked = await page.locator('[data-slot="sidebar"] button').evaluate(button => {
      const gear = button.querySelector('svg').getBoundingClientRect();
      if (getComputedStyle(button, '::after').content !== 'none') return false;
      return button.dispatchEvent(new MouseEvent('click', {
        bubbles: true, cancelable: true, clientX: gear.right, clientY: gear.top,
      }));
    });
    assert.equal(clicked, true);
    await page.evaluate(() => {
      window.dispatchEvent(new Event('workpai-update-changed'));
      return new Promise(resolve => setTimeout(resolve, 0));
    });
    assert.equal(await page.locator('.wp-update-card').count(), 0);
    await page.close();
    await openWindow();
  });
