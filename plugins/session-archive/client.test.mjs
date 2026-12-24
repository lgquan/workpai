import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import * as React from 'react';

const source = await readFile(new URL(import.meta.resolve('session-archive/client')), 'utf8');

function mount() {
  let plugin;
  let menu;
  const slots = new Map();
  const calls = [];
  const window = { __ModuleLoader__: { load(value) { plugin = value; } } };
  runInNewContext(source, {
    window,
    async fetch(path, options) {
      calls.push([options.method, path]);
      return { status: 204 };
    },
  });
  assert.equal(plugin.id, 'session-archive');
  const primitives = { Button: 'button', Menu: 'menu', Modal: 'dialog', IconChevronDownOutlineRegular: 'i', IconTrashOutlineRegular: 'i' };
  const modules = {
    react: {
      ...React,
      useCallback: callback => callback,
      useEffect: () => {},
      useState: value => [value, () => {}],
      useSyncExternalStore: (_, snapshot) => snapshot(),
    },
    '@deepseek-ai/dsh-client-ui-primitives': primitives,
    '@deepseek-ai/dsh-client-store': {
      createSnapshotStore: value => ({ getSnapshot: () => value, set: next => { value = next; } }),
    },
  };
  const client = plugin.factory(name => {
    assert.ok(Object.hasOwn(modules, name));
    return modules[name];
  });
  assert.deepEqual([...client.inject], ['locale', 'slots', 'workspaces', 'uiWorkspace', 'contextMenus']);
  const dispose = client.apply({
    locale: { resolveText: text => text.en, getSnapshot: () => ({ active: 'en' }) },
    slots: {
      inject: (_, run) => run(),
      register({ name }, component) { slots.set(name, component); return () => slots.delete(name); },
    },
    contextMenus: { register(value) { menu = value; return () => { menu = undefined; }; } },
    workspaces: { list: { getSnapshot: () => ({ archivedSessionIds: ['archived/id'] }) } },
    uiWorkspace: { closeArchivePreview(id) { calls.push(['close', id]); } },
  });
  return { window, slots, calls, dispose, menu: () => menu };
}

test('archive client requires confirmation, closes the preview before DELETE, and releases all contributions', async () => {
  const { window, menu, slots, calls, dispose } = mount();
  assert.equal(menu().id, 'workpai.archive.delete');
  assert.equal(menu().resolve({ sessionId: 'active' }).length, 0);
  const [remove] = menu().resolve({ sessionId: 'archived/id', displayTitle: 'Title' });
  assert.equal(remove.label, 'Delete permanently');
  const dialog = slots.get('shell.overlay');
  assert.equal(dialog(), null);
  remove.run();
  const first = dialog();
  assert.equal(first.props.confirmation.targets[0].title, 'Title');
  first.props.closeConfirmation();
  await first.props.deleteSessions();
  assert.deepEqual(calls, []);
  remove.run();
  const confirm = dialog().props.deleteSessions;
  await Promise.all([confirm(), confirm()]);
  assert.deepEqual(calls, [['close', 'archived/id'], ['DELETE', '/api/session-archive/archived%2Fid']]);
  assert.equal(dialog(), null);
  dispose();
  assert.equal(slots.size, 0);
  assert.equal(menu(), undefined);
  assert.equal(window.workPaiArchive, undefined);
});

test('archive list hands native rows back in the requested order and keeps the source order', () => {
  const { window, dispose } = mount();
  assert.deepEqual([...window.workPaiArchive.sorts].map(item => item.id), ['archived', 'updated', 'created', 'title']);
  const nodes = [
    { id: 'a', title: 'Chat 10', updatedAt: 1 },
    { id: 'b', title: 'Chat 2', updatedAt: 2 },
  ];
  for (const sort of ['title', 'updated', 'archived']) {
    let rows;
    const list = window.workPaiArchive.List({
      groups: [{ key: 'chats', title: 'Chats', nodes }],
      archiveIds: ['a', 'b'], query: '', ready: true, sort,
      renderRows: options => { rows = options; return null; },
    });
    list.type(list.props);
    assert.deepEqual([...rows.groups[0].nodes].map(node => node.id), sort === 'archived' ? ['a', 'b'] : ['b', 'a']);
    assert.equal(nodes[0].id, 'a');
    assert.equal(rows.expanded('archive:chats', false), false);
    const calls = [];
    rows.toggle('archive:chats', true, (...args) => calls.push(args));
    assert.deepEqual(calls, [['archive:chats', true]]);
  }
  dispose();
});
