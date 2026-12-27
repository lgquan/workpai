import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createChangesStore } from './generated/session-panel-store.js';
import { registerChangesSection } from './generated/session-panel.js';

const summary = { available: true, range: 'all', upstream: 'origin/main', repository: 'repo', branch: 'main', revision: '1', fileCount: 1,
  additions: 2, deletions: 1, scoped: false, staged: false, detached: false, partial: false };
function fixture(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const doc = Object.assign(new EventTarget(), { hidden: false, hasFocus: () => true });
  const win = new EventTarget();
  const calls = [];
  const store = createChangesStore(doc, win, (url, { signal }) => new Promise(resolve => {
    calls.push({ url, signal, reply(value = summary, status = 200) { resolve(Response.json(value, { status })); } });
  }));
  let change;
  const listeners = new Set();
  const events = { subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }, getSnapshot() { return { change }; } };
  function append(type) {
    change = { kind: 'append', entries: [{ type: 'event', event: { type } }] };
    for (const fn of listeners) fn();
  }
  return { doc, win, calls, store, events, append, listeners };
}

test('the panel and the changes tab share one query, ignore streaming, and coalesce tool results and turn end', async t => {
  const { calls, store, events, append, listeners } = fixture(t);
  const close = store.activate('a', events);
  assert.equal(calls.length, 0);
  const view = store.observe('a');
  const release = view.subscribe(() => {});
  const releaseTab = store.observe('a').subscribe(() => {});
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /summary\?sessionId=a&range=all$/);
  calls[0].reply();
  await setImmediate();
  assert.deepEqual(view.getSnapshot().summary, summary);
  append('assistant/message');
  t.mock.timers.tick(1000);
  assert.equal(calls.length, 1);
  append('tool/result');
  append('turn/end');
  t.mock.timers.tick(300);
  assert.equal(calls.length, 2);
  append('tool/result');
  append('tool/result');
  t.mock.timers.tick(350);
  assert.equal(calls.length, 2);
  calls[1].reply();
  await setImmediate();
  assert.equal(calls.length, 3);
  releaseTab();
  assert.equal(calls[2].signal.aborted, false);
  release();
  assert.equal(calls[2].signal.aborted, true);
  assert.equal(listeners.size, 0);
  close();
});

test('switching ranges cancels the shared scan, clears totals and remembers only the choice for this session', async t => {
  const { calls, store, events, win } = fixture(t);
  const close = store.activate('a', events);
  const panel = store.observe('a');
  const release = panel.subscribe(() => {});
  const tab = store.observe('a');
  calls[0].reply();
  await setImmediate();
  store.refresh('a');
  tab.setRange('uncommitted');
  assert.equal(panel.getSnapshot().summary, undefined);
  assert.equal(panel.getSnapshot().range, 'uncommitted');
  assert.ok(calls[1].signal.aborted);
  assert.match(calls[2].url, /range=uncommitted$/);
  const local = { ...summary, range: 'uncommitted', upstream: undefined, additions: 1 };
  calls[2].reply(local);
  await setImmediate();
  calls[1].reply();
  await setImmediate();
  assert.equal(panel.getSnapshot().summary.additions, 1);
  tab.setRange('uncommitted');
  win.dispatchEvent(new Event('blur'));
  t.mock.timers.tick(30_000);
  assert.equal(calls.length, 3);
  win.dispatchEvent(new Event('focus'));
  assert.match(calls[3].url, /range=uncommitted$/);
  release();
  close();
  assert.equal(store.observe('b').getSnapshot().range, 'all');
  const back = store.activate('a', events);
  const stop = store.observe('a').subscribe(() => {});
  assert.match(calls[4].url, /range=uncommitted$/);
  stop();
  back();
});

test('the panel describes the actual range, including the fallback when the upstream is unavailable', () => {
  let section, current = summary;
  const ctx = { effect: create => create(), slots: {
    inject: (_name, register) => register(), register(_spec, body) { section = body; },
  } };
  const runtime = {
    uiText: (zh, _en, ...values) => zh.replace(/\{(\d+)\}/gu, (_, i) => values[i]), useUiLocale: () => 'zh',
  };
  const require = name => name === 'react'
    ? { ...React, useSyncExternalStore: () => ({ summary: current }) }
    : new Proxy({}, { get: () => () => null });
  const project = React.createContext({ workspaceId: 'w', sessionId: 's', viewId: 's' });
  registerChangesSection(ctx, runtime, require, project, { observe: () => ({}) }, () => {});
  const render = () => renderToStaticMarkup(React.createElement(section, { sessionId: 's' }));
  assert.match(render(), /全部更改.*origin\/main.*\+2 −1/u);
  current = { ...summary, upstream: undefined };
  assert.match(render(), /仅显示未提交更改/u);
  current = { ...current, range: 'uncommitted', additions: 0, deletions: 0, fileCount: 0 };
  assert.match(render(), /无未提交更改/u);
  assert.doesNotMatch(render(), /全部更改|origin\/main|仅显示未提交更改/u);
});

test('a fast scan cannot discard a pending turn-end refresh and failed reads back off during tool activity', async t => {
  const { calls, store, events, append } = fixture(t);
  const close = store.activate('a', events);
  const release = store.observe('a').subscribe(() => {});
  append('turn/end');
  t.mock.timers.tick(100);
  calls[0].reply();
  await setImmediate();
  t.mock.timers.tick(200);
  assert.equal(calls.length, 2);
  calls[1].reply({}, 504);
  await setImmediate();
  append('tool/result');
  t.mock.timers.tick(1000);
  assert.equal(calls.length, 2);
  t.mock.timers.tick(19_000);
  assert.equal(calls.length, 3);
  release();
  close();
});

test('stale requests cannot leak between projects or restored worktrees, even for the same registered ID', async t => {
  const { store, calls, events } = fixture(t);
  const a = store.observe('a');
  const b = store.observe('b');
  const stopA = a.subscribe(() => {});
  const stopB = b.subscribe(() => {});
  const leave = store.activate('a', events);
  leave();
  const other = store.activate('b', events);
  calls[0].reply();
  calls[1].reply({ ...summary, branch: 'other' });
  await setImmediate();
  assert.equal(a.getSnapshot().summary, undefined);
  assert.equal(b.getSnapshot().summary.branch, 'other');
  other();
  const back = store.activate('a', events);
  calls[2].reply({ available: false });
  await setImmediate();
  assert.equal(a.getSnapshot().summary.available, false);
  assert.equal(b.getSnapshot().summary, undefined);
  back();
  stopA();
  stopB();
});

test('invisible windows suspend scans and resume once, failed queries clear old numbers', async t => {
  const { store, calls, events, doc, win } = fixture(t);
  const close = store.activate('project', events);
  const view = store.observe('project');
  const release = view.subscribe(() => {});
  calls[0].reply();
  await setImmediate();
  doc.hidden = true;
  doc.dispatchEvent(new Event('visibilitychange'));
  t.mock.timers.tick(30_000);
  assert.equal(calls.length, 1);
  doc.hidden = false;
  doc.dispatchEvent(new Event('visibilitychange'));
  win.dispatchEvent(new Event('focus'));
  assert.equal(calls.length, 2);
  calls[1].reply({ error: 'unavailable' }, 503);
  await setImmediate();
  assert.equal(view.getSnapshot().summary, undefined);
  assert.ok(view.getSnapshot().error);
  store.refresh('project');
  calls[2].reply();
  await setImmediate();
  assert.equal(view.getSnapshot().error, undefined);
  release();
  close();
});
