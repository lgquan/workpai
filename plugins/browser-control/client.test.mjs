import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const source = await readFile(new URL(import.meta.resolve('browser-control/client')), 'utf8');

test('browser-control client registers, reports only the mounted guest, and unregisters', () => {
  let plugin;
  let listener;
  let expanded = false;
  let visible = false;
  const results = [];
  const calls = [];
  const window = {
    __ModuleLoader__: { load(value) { plugin = value; } },
    officialDesktop: {
      onBrowserControl(callback) { listener = callback; return () => { listener = undefined; }; },
      browserControlResult(id, value) { results.push({ id, ...value }); },
    },
  };
  const guest = {
    getAttribute: () => 'lease',
    checkVisibility: () => visible,
    closest: () => ({ getAttribute: () => 'tab' }),
  };
  runInNewContext(source, {
    window, CSS: { escape: value => value }, document: { querySelector: () => guest },
  });
  assert.equal(plugin.id, 'browser-control');
  const module = plugin.factory();
  assert.deepEqual([...module.inject], ['sidebarRight']);
  const dispose = module.apply({ sidebarRight: {
    mounted: { getSnapshot: () => 'current' },
    active: () => ({ id: 'tab', kind: 'browser' }),
    focus(id) { calls.push(['focus', id]); },
    isExpanded: () => expanded,
    toggleExpanded() { expanded = !expanded; },
    tabsIn() { calls.push(['inventory']); return []; },
    close(id) { calls.push(['close', id]); },
  } });
  const send = (kind, details = {}) => {
    listener({ id: 'request', kind, sessionId: 'current', ...details });
    assert.equal(results.length, 1);
    return results.pop();
  };
  assert.deepEqual(send('capture', { sessionId: 'other' }), { id: 'request' });
  assert.equal(send('voice').lease, undefined);
  assert.equal(send('reveal', { lease: 'lease' }).lease, 'lease');
  assert.equal(expanded, true);
  assert.equal(send('voice').lease, undefined);
  visible = true;
  assert.equal(send('voice').lease, 'lease');
  assert.equal(send('capture').lease, 'lease');
  assert.deepEqual(send('close', { target: { kind: 'all' } }), { id: 'request' });
  assert.deepEqual(send('close', { target: { kind: 'matching', query: ' ' }, protectedLeases: [] }), { id: 'request' });
  assert.deepEqual(send('close', { target: { kind: 'tab', tab: 'other' }, lease: 'lease', protectedLeases: [] }), { id: 'request' });
  assert.deepEqual(calls, [['focus', 'tab']]);
  dispose();
  assert.equal(listener, undefined);
});
