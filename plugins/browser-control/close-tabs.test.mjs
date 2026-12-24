import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { createBrowserControl } from './desktop.mjs';
import { isSidebarBrowserTool } from './tools.mjs';

test('closing browser tabs uses the native session inventory and leaves active operations intact', async () => {
  const first = { id: 'first', kind: 'browser', title: 'Result A', lease: 'lease-a', url: 'https://example.com/a' };
  const second = { id: 'second', kind: 'browser', title: 'Result B', lease: 'lease-b', url: 'https://example.com/b' };
  const restored = { id: 'restored', kind: 'browser', title: 'Restored page' };
  const file = { id: 'file', kind: 'file', title: 'Notes' };
  const other = { id: 'other', kind: 'browser', title: 'Other conversation' };
  const tabs = new Map([['current', [first, second, restored, file]], ['other', [other]]]);
  const sidebar = {
    mounted: { getSnapshot: () => 'current' },
    tabsIn: id => tabs.get(id),
    close: id => tabs.set('current', tabs.get('current').filter(tab => tab.id !== id)),
  };
  let receive;
  const { handle, rendererResult } = createBrowserControl({
    send: (_channel, request) => receive(request),
  }, () => ({
    isDestroyed: () => false,
    getURL: () => first.url,
    isLoadingMainFrame: () => false,
    executeJavaScriptInIsolatedWorld: async () => ({ status: 'needs_user', url: first.url }),
  }));
  const client = await readFile(new URL(import.meta.resolve('browser-control/client')), 'utf8');
  runInNewContext(client, {
    CSS: { escape: value => value },
    document: {
      querySelector(selector) {
        const id = selector.match(/data-sidebar-right-tab="([^"]+)"/u)?.[1];
        const tab = tabs.get('current').find(tab => tab.id === id);
        if (selector.startsWith('span')) return tab && { textContent: tab.title };
        return tab?.lease && { getAttribute: () => tab.lease, getURL: () => tab.url };
      },
    },
    window: {
      officialDesktop: { onBrowserControl: listener => { receive = listener; }, browserControlResult: rendererResult },
      __ModuleLoader__: { load: ({ factory }) => factory().apply({ sidebarRight: sidebar }) },
    },
  });
  const signal = new AbortController().signal;
  const close = (target, extras) => handle({
    operation: 'close', sessionId: 'current', runId: 'close-run', input: { target }, ...extras,
  }, signal);
  assert.equal(isSidebarBrowserTool('mcp__workpai_sidebar_browser__close_tabs'), true);
  assert.equal((await close({ kind: 'matching', query: 'Result' })).status, 'ambiguous');
  assert.equal(tabs.get('current').length, 4);
  assert.equal((await close({ kind: 'matching', query: second.url })).closed, 1);
  assert.deepEqual(tabs.get('current'), [first, restored, file]);
  await assert.rejects(close({ kind: 'all' }, { sessionId: 'other', runId: 'other-run' }), /请打开本条会话/u);

  const handoff = await handle({ operation: 'handoff', sessionId: 'current', runId: 'read-run', input: {},
    target: { lease: first.lease } }, signal);
  assert.deepEqual(await close({ kind: 'all' }), { status: 'partial', closed: 1, skipped: 1 });
  assert.deepEqual(tabs.get('current'), [first, file]);
  assert.deepEqual(tabs.get('other'), [other]);

  await handle({ operation: 'cancel_handoff', runId: 'read-run', input: { tab: first.lease, id: handoff.id } }, signal);
  assert.equal((await close({ kind: 'current' }, { runId: 'read-run' })).closed, 1);
  assert.deepEqual(tabs.get('current'), [file]);
  await assert.rejects(close({ kind: 'tab', tab: first.lease }), /本轮没有绑定/u);
});
