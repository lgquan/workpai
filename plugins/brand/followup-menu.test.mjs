import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store';

const client = readFileSync(new URL('./generated/client.js', import.meta.url), 'utf8');

function mount(t, state, draft) {
  const menus = new Map();
  const notices = [];
  const posts = [];
  const calls = [];
  const icons = new Map();
  let shortcut, callMenu, openMarina;
  let language = 'zh';
  const window = {
    workPaiGlobalRouterId: 'marina', isWorkPaiGlobalRouter: id => id === 'marina',
    officialDesktop: {
      onMarinaVoice(listener) { shortcut = listener; return () => { shortcut = undefined; }; },
      openVoice(id, source) { calls.push({ id, source: source && { ...source } }); },
    },
    localStorage: { getItem: key => key === 'dsh.conversation.marina' ? JSON.stringify({ draft }) : null },
    dispatchEvent() {},
    __ModuleLoader__: { load: ({ factory }) => factory(name => name === 'react'
      ? { createElement: (type, props, ...children) => ({ type, props, children }) }
      : { createSnapshotStore }) },
  };
  const document = { documentElement: { hasAttribute: () => false, style: { removeProperty() {} } } };
  async function fetch(url, { method, body, signal, headers }) {
    if (url === '/api/personal-profile') return Response.json({ avatars: [] });
    signal.throwIfAborted();
    if (url === '/api/global-router/open') return Response.json({ sessionId: 'marina' });
    if (url === '/api/global-router/status') {
      posts.push({ ...headers, body });
      return Response.json({});
    }
    if (method !== 'POST') {
      const id = new URL(url, 'https://workpai.test').searchParams.get('conversationId');
      assert.ok(['session-1', 'workpai-claude-view'].includes(id));
      return Response.json(state);
    }
    posts.push(JSON.parse(body));
    return Response.json(state, { status: state.code ? 409 : 200 });
  }
  const plugin = runInNewContext(client, { window, document, fetch, location: { hash: '' }, Event, AbortController, AbortSignal, URLSearchParams });
  const workspaces = createSnapshotStore({ archivedSessionIds: [], items: [{ sessionIds: ['session-1', 'session-2'] }] });
  const panelInfo = createSnapshotStore({ activePanelId: null });
  const mounted = createSnapshotStore('session-1');
  t.after(plugin.apply({
    locale: { resolveText: text => text[language], subscribe: () => () => {} },
    layout: { panelInfo, beginNavigation: () => new AbortController().signal },
    sidebarRight: { mounted },
    uiWorkspace: { openSession(id) { mounted.set(id); } },
    slots: {
      inject(name, register) { return ['sidebar.brand.mark', 'contextMenu.icon'].includes(name) ? register() : () => {}; },
      register(slot, component) {
        if (slot.name === 'contextMenu.icon') icons.set(slot.key, component);
        if (slot.inject) openMarina = slot.inject().openGlobal;
        return () => {};
      },
    },
    workspaces: { list: workspaces },
    contextMenus: {
      register(menu) {
        if (menu.id === 'workpai.session.followup') menus.set(menu.target, menu);
        if (menu.id === 'workpai.session.marina-voice') callMenu = menu;
        return () => {};
      },
      notify: (text, success) => notices.push({ text, success }),
    },
  }));
  return {
    workspaces, posts, notices, icons,
    mounted, panelInfo, calls, shortcut, callMenu, openMarina, origin: window.workPaiMarinaOrigin,
    setLanguage(value) { language = value; },
    async open(target = 'session', sessionId = 'session-1') {
      const [action] = await menus.get(target).resolve({ sessionId }, new AbortController().signal);
      return action;
    },
  };
}

test('Marina voice binds only the foreground work conversation and keeps it visible', async t => {
  const app = mount(t, {});
  const [action] = app.callMenu.resolve();
  assert.equal(action.label, '语音唤起 Marina');
  assert.equal(action.icon.key, 'workpai.session.marina-voice');
  const otterIcon = app.icons.get(action.icon.key)({ size: 16 });
  assert.equal(otterIcon.type, 'span');
  assert.equal(otterIcon.props.style.backgroundColor, 'currentColor');
  assert.equal(otterIcon.props.style.maskImage, 'url("/workpai-small.svg")');
  assert.equal(otterIcon.props.style.maskMode, 'alpha');
  app.setLanguage('en');
  assert.equal(app.callMenu.resolve()[0].label, 'Call Marina');
  app.setLanguage('zh');
  await action.run();
  assert.equal(app.mounted.getSnapshot(), 'session-1');
  assert.deepEqual(app.calls[0], { id: 'marina', source: { originConversationId: 'session-1', originInForeground: true } });
  const pending = app.shortcut(true);
  app.mounted.set('session-2');
  await pending;
  assert.deepEqual(app.calls[1].source, { originConversationId: 'session-1', originInForeground: false });
  await action.run();
  assert.equal(app.calls.length, 2, 'a stale menu cannot target another session');
  await app.shortcut(false);
  assert.equal(app.calls[2].source, undefined);
  app.panelInfo.set({ activePanelId: 'workpai-home' });
  await app.shortcut(true);
  assert.equal(app.calls[3].source, undefined);
  app.panelInfo.set({ activePanelId: null });
  app.workspaces.set({ ...app.workspaces.getSnapshot(), archivedSessionIds: ['session-2'] });
  assert.equal(app.callMenu.resolve().length, 0);
  await app.shortcut(true);
  assert.equal(app.calls[4].source, undefined);
});

test('opening Marina via the logo captures the original conversation only until leaving Marina', async t => {
  const app = mount(t, {});
  app.openMarina();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(app.mounted.getSnapshot(), 'marina');
  assert.equal(app.origin('marina').originConversationId, 'session-1');
  assert.equal(app.origin('marina').originInForeground, false);
  assert.equal(app.origin('session-2'), undefined);
  app.panelInfo.set({ activePanelId: 'workpai-home' });
  app.panelInfo.set({ activePanelId: null });
  assert.equal(app.origin('marina'), undefined);
});

test('startup protects legacy and structured Marina drafts without sending their content', t => {
  for (const draft of ['unsent', { text: 'unsent' }, { text: '', references: [{}] }, { quotes: [{}] }]) {
    assert.deepEqual(mount(t, {}, draft).posts, [
      { 'x-workpai-marina': 'marina', 'x-workpai-composer': 'busy', body: undefined },
    ]);
  }
  assert.deepEqual(mount(t, {}, { text: '', references: [], quotes: [] }).posts, []);
});

test('the header pins the resolved conversation, run and WeChat binding at menu open', async t => {
  const state = { conversationId: 'session-1', runId: 'run-1', wechatAvailable: true, bindingVersion: 'first' };
  const menu = mount(t, state);
  const action = await menu.open('sessionHeader', 'workpai-claude-view');
  assert.equal(action.label, '交给 Marina 跟进');
  assert.deepEqual(Array.from(action.children, row => row.label), ['在桌面提醒我', '通过微信提醒我']);
  Object.assign(state, { bindingVersion: 'second', code: 'wechat_unavailable' });
  await action.children[1].run();
  assert.deepEqual(menu.posts[0], { conversationId: 'session-1', runId: 'run-1', channel: 'wechat', bindingVersion: 'first' });
  assert.match(menu.notices.at(-1).text, /检查微信绑定/u);
  Object.assign(state, { runId: 'run-2', code: 'run_unavailable' });
  await action.children[0].run();
  assert.deepEqual(menu.posts[1], { conversationId: 'session-1', runId: 'run-1', channel: 'desktop' });
  assert.match(menu.notices.at(-1).text, /本轮任务已结束/u);
});

test('the sidebar marks the active channel, allows cancellation and explains unavailable WeChat', async t => {
  const state = { conversationId: 'session-1', runId: 'run-1', channel: 'desktop', wechatAvailable: false };
  const menu = mount(t, state);
  menu.setLanguage('en');
  const action = await menu.open();
  assert.deepEqual(Array.from(action.children, row => row.label), ['Notify me on desktop', 'Notify me on WeChat', 'Cancel follow-up']);
  assert.ok(action.children[0].disabled && action.children[0].icon);
  await action.children[1].run();
  assert.equal(menu.posts.length, 0);
  assert.match(menu.notices.at(-1).text, /Settings → Bots/u);
  await action.children[2].run();
  assert.deepEqual(menu.posts[0], { conversationId: 'session-1', runId: 'run-1', channel: 'cancel' });
  assert.equal(menu.notices.at(-1).success, true);
  assert.equal(await menu.open('sessionHeader', 'marina'), undefined);
  menu.workspaces.set({ archivedSessionIds: ['session-1'] });
  assert.equal(await menu.open(), undefined);
  menu.workspaces.set({ archivedSessionIds: [] });
  delete state.runId;
  assert.equal(await menu.open(), undefined);
});
