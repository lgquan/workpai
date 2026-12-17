import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store';

const client = readFileSync(new URL('./client.js', import.meta.url), 'utf8');

function mount(t, state) {
  const menus = new Map();
  const notices = [];
  const posts = [];
  let language = 'zh';
  const window = {
    workPaiGlobalRouterId: 'marina', isWorkPaiGlobalRouter: id => id === 'marina', officialDesktop: {},
    dispatchEvent() {},
    __ModuleLoader__: { load: ({ factory }) => factory(() => ({ createSnapshotStore })) },
  };
  const document = { documentElement: { hasAttribute: () => false, style: { removeProperty() {} } } };
  async function fetch(url, { method, body, signal }) {
    if (url === '/api/personal-profile') return Response.json({ avatars: [] });
    signal.throwIfAborted();
    if (method !== 'POST') {
      const id = new URL(url, 'https://workpai.test').searchParams.get('conversationId');
      assert.ok(['session-1', 'workpai-claude-view'].includes(id));
      return Response.json(state);
    }
    posts.push(JSON.parse(body));
    return Response.json(state, { status: state.code ? 409 : 200 });
  }
  const plugin = runInNewContext(client, { window, document, fetch, location: { hash: '' }, Event, AbortController, URLSearchParams });
  const workspaces = createSnapshotStore({ archivedSessionIds: [] });
  t.after(plugin.apply({
    locale: { resolveText: text => text[language], subscribe: () => () => {} },
    slots: { inject: () => () => {} },
    workspaces: { list: workspaces },
    contextMenus: {
      register(menu) {
        if (menu.id === 'workpai.session.followup') menus.set(menu.target, menu);
        return () => {};
      },
      notify: (text, success) => notices.push({ text, success }),
    },
  }));
  return {
    workspaces, posts, notices,
    setLanguage(value) { language = value; },
    async open(target = 'session', sessionId = 'session-1') {
      const [action] = await menus.get(target).resolve({ sessionId }, new AbortController().signal);
      return action;
    },
  };
}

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
