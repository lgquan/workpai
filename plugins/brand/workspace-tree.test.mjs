import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { Script } from 'node:vm';
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store';
import { withPinnedWorkspaceTree, withProjectDialog } from './workspace-tree.mjs';

test('favorites keep project sessions together and allow standalone chats to be saved separately', async t => {
  const client = await readFile(new URL('./generated/client.js', import.meta.url), 'utf8');
  const menus = new Map();
  const key = 'workpai.workspace-pins';
  const storage = new Map([[key, JSON.stringify({
    favoriteSessions: ['one', 'two', 'chat'], favoriteSessionPins: ['one'], ids: ['project'],
  })]]);
  const window = {
    workPaiWorkspaceTreeReady: true,
    localStorage: { getItem: id => storage.get(id), setItem: (id, value) => storage.set(id, value) },
    dispatchEvent() {},
    __ModuleLoader__: { load: ({ factory }) => factory(() => ({ createSnapshotStore })) },
  };
  const document = { documentElement: { hasAttribute: () => false, style: { removeProperty() {} } } };
  const plugin = new Script(client).runInNewContext({
    window, document, location: { hash: '' }, Event, AbortController, URLSearchParams,
  });
  t.after(plugin.apply({
    locale: { resolveText: ({ en }) => en, subscribe: () => () => {} },
    slots: { inject: () => () => {} },
    contextMenus: { register(menu) { menus.set(menu.id, menu); return () => {}; } },
    sessions: { list: createSnapshotStore({ byId: { one: {}, two: {}, chat: {}, blank: { blank: true }, archived: {} } }) },
    workspaces: { list: createSnapshotStore({
      phase: 'ready', archivedSessionIds: ['archived'], items: [
        { workspaceId: 'project', sessionIds: ['one', 'two'] },
        { workspaceId: 'standalone', sessionIds: ['chat', 'blank', 'archived'] },
      ],
    }) },
  }));
  const pins = window.workPaiWorkspacePins;
  const sessionAction = sessionId => menus.get('workpai.session.favorite').resolve({ sessionId })[0];
  const projectAction = () => menus.get('workpai.workspace.pin').resolve({ workspaceId: 'project' })
    .find(action => action.id === 'favorite');
  pins.syncChats(['standalone']);
  const saved = JSON.parse(storage.get(key));
  assert.deepEqual(saved.favoriteProjects, ['project']);
  assert.deepEqual(saved.favoriteSessions, ['chat']);
  assert.deepEqual(saved.favoriteSessionPins, ['one']);
  assert.deepEqual(saved.ids, ['project']);
  for (const id of ['one', 'two', 'blank', 'archived', 'unknown']) assert.equal(sessionAction(id), undefined);
  pins.setActiveColumn('favorites');
  assert.equal(sessionAction('one'), undefined);
  assert.equal(projectAction().label, 'Remove from favorites');
  projectAction().run();
  pins.syncChats(['standalone']);
  assert.equal(projectAction().label, 'Add to favorites');
  assert.equal(sessionAction('chat').label, 'Remove from favorites');
  sessionAction('chat').run();
  pins.setActiveColumn('chats');
  assert.equal(sessionAction('chat').label, 'Add to favorites');
  sessionAction('chat').run();
  assert.deepEqual(JSON.parse(storage.get(key)).favoriteSessions, ['chat']);
});

test('the installed DSH workspace factory still accepts all of the desktop grouping changes', async () => {
  const url = new URL(import.meta.resolve('@deepseek-ai/dsh-client-ui-workspace/client'));
  const original = await readFile(url, 'utf8');
  const otherFactory = 'window.__ModuleLoader__.load({id:`another-plugin`,factory:()=>({})});';
  const patched = withPinnedWorkspaceTree(`${otherFactory}\n${original}`);

  assert.ok(patched.startsWith(otherFactory));
  assert.match(patched, /window\.workPaiWorkspaceTreeReady = true/);
  assert.match(patched, /WorkPaiGlassTabs\.GlassTabs/u);
  assert.match(patched, /activeColumn === 'favorites'/u);
  assert.match(patched, /activeColumn === 'archive' \? 'only' : 'default'/u);
  assert.match(patched, /value: 'archive', label: preferences.archiveLabel/u);
  assert.doesNotMatch(patched, /notifyArchivedNotOpenable\(\);return/u);
  assert.doesNotMatch(patched, /\bonArchivedFilterPick\b|\buseContextMenuTarget\b|\b_deepseek_ai_dsh_client_ui_primitives\b/u);
  assert.match(patched, /session\.origin===`subagent`\|\|session\.origin===`side`/u);
  assert.match(patched, /this\.recentViews\.show\(reference\.sessionId\);previous\?\.release\(\)/u);
  assert.match(patched, /react.createElement\(WorkspaceColumnTabs, /u);
  assert.match(patched, /await createWorkspace\(project\)/);
  assert.match(patched, /并删除项目助手的对话记录/u);
  assert.match(patched, /react.createElement\(window.workPaiWorkspaceNote, \{ workspaceId \}\)/);
  assert.match(patched, /hoverPath,children:cwd.*?workPaiWorkspaceNote.*?hoverTime/su);
  assert.match(patched, /return react.createElement\(WorkspaceDialogs, \{\s+request: \{ action: 'edit-note'/u);
  assert.doesNotMatch(patched, /label:t\(`groupBy.flat`\)|id===`flat`\)onGroupPick/u);
  assert.match(patched, /savedGroupBy === 'workspace-tree' \? 'workspace-tree' : 'workspace'/u);
  assert.match(patched, /if \(savedGroupBy !== groupBy\) actions.setGroupBy\(groupBy\)/u);
  assert.match(patched, /of groupByWorkspace\([^)]*\)\)\{if\(g.workspaceId===void 0\)continue/u);
  assert.doesNotMatch(patched, /\/\/# sourceMappingURL=/);
  assert.match(patched, /deriveFlat\(list, orderedFlatSessionIds\.filter\(id => ids\.has\(id\)\)/u);
  assert.match(patched, /sessionRowDrag\(node, group\.key\)/u);
  assert.match(patched, /drag: sessionRowDrag\(node, FLAT_SESSION_ORDER_KEY\)/u);
  assert.match(patched, /sessionDragOrder\(orderedFlatSessionIds, standalone, activeDrag, over\)/u);
  assert.doesNotThrow(() => new Script(patched));
  assert.equal(withPinnedWorkspaceTree(otherFactory), otherFactory);
  assert.throws(() => withPinnedWorkspaceTree(original.replace('const groupRows=', 'const changedRows=')), /DSH workspace tree anchor changed/);
});

test('the native picker still registers all three surfaces with the project dialog', async () => {
  const url = new URL(import.meta.resolve('@deepseek-ai/dsh-client-ui-directory-picker-native/client'));
  const original = await readFile(url, 'utf8');
  const patched = withProjectDialog(original);
  assert.match(patched, /await onPicked\(\{ path, title: title.trim\(\), note: note.trim\(\) \}\)/);
  let picker;
  const loader = { load({ factory }) { picker = factory(() => ({})); } };
  new Script(patched).runInNewContext({ window: { __ModuleLoader__: loader } });
  assert.ok(picker.inject.includes('locale'));
  let grant;
  const surfaces = new Map();
  const factories = new Map();
  picker.apply({
    locale: { resolveText: ({ zh }) => zh },
    uiWorkspace: { pickDirectory: () => 'C:/project' },
    remoteAccess: { whenAccess(action, install) {
      assert.equal(action, 'directoryPicker/pick');
      grant = install;
    } },
    slots: {
      registerFactory({ name, inject }, component) {
        factories.set(name, { inject, component });
        return () => factories.delete(name);
      },
      inject: (_name, register) => register(),
      register({ name }, outlet) {
        surfaces.set(name, outlet);
        return () => surfaces.delete(name);
      },
    },
  });
  assert.equal(surfaces.size, 0);
  const disposers = [...grant()];
  assert.deepEqual([...surfaces.keys()].sort(), [
    'conversation.hero.workspace.directoryFlow', 'sidebar.workspaces.directoryFlow', 'workspace.picker.directoryFlow',
  ]);
  const onPicked = () => {};
  for (const outlet of surfaces.values()) {
    const result = outlet({
      open: true, busy: false, onPicked,
      renderFactorySlot(name, owner) {
        assert.equal(owner.onPicked, onPicked);
        return factories.get(name);
      },
    });
    assert.equal(result.component.name, 'NativeDirectoryFlow');
    assert.equal(result.inject().pick(), 'C:/project');
    assert.equal(result.inject().text('创建项目', 'Create project'), '创建项目');
  }
  for (const dispose of disposers.reverse()) dispose();
  assert.equal(surfaces.size, 0);
  assert.equal(factories.size, 0);
  assert.throws(() => withProjectDialog(original.replace('function NativeDirectoryFlow(', 'function OldFlow(')), /anchors changed/);
});
