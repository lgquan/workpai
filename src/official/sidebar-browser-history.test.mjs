import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store';
import { createSidebarBrowserHistory, registerBrowserHistory } from './sidebar-browser-history.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'workpai-browser-history-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return {
    root,
    path: join(root, 'browser', 'history.json'),
    legacyPath: join(root, 'browser-history.json'),
  };
}

test('browser history migrates the root-level file into its browser directory on first read', async t => {
  const { path, legacyPath } = await fixture(t);
  const saved = [{ url: 'https://example.com', title: 'Example', visitedAt: 123 }];
  await writeFile(legacyPath, JSON.stringify(saved));

  const history = createSidebarBrowserHistory(path, legacyPath);
  assert.deepEqual(await history.list(), saved);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), saved);
  await assert.rejects(readFile(legacyPath), { code: 'ENOENT' });
});

test('browser history creates its directory and does not overwrite a newer destination', async t => {
  const { path, legacyPath, root } = await fixture(t);
  const current = [{ url: 'https://new.example', title: 'New', visitedAt: 456 }];
  const legacy = [{ url: 'https://old.example', title: 'Old', visitedAt: 123 }];
  await mkdir(join(root, 'browser'), { recursive: true });
  await writeFile(path, JSON.stringify(current));
  await writeFile(legacyPath, JSON.stringify(legacy));

  const history = createSidebarBrowserHistory(path, legacyPath);
  assert.deepEqual(await history.list(), current);
  assert.deepEqual(JSON.parse(await readFile(legacyPath, 'utf8')), legacy);
});

test('browser history persists and removes entries in the new location', async t => {
  const { path, legacyPath } = await fixture(t);
  const history = createSidebarBrowserHistory(path, legacyPath);
  history.record('https://example.com', 'Example');
  await history.flush();
  assert.equal((await history.list()).length, 1);
  await history.remove('https://example.com');
  assert.deepEqual(await history.list(), []);
  assert.deepEqual(await readdir(join(path, '..')), ['history.json']);
});

test('reading older or unrecognized browser history never rewrites the file', async t => {
  const { path } = await fixture(t);
  await mkdir(join(path, '..'));
  const legacy = [{ url: 'https://old.example/', extra: 'preserve' }, null, { title: 'No URL' }];
  for (const saved of [legacy, { entries: legacy }, Array.from({ length: 205 }, (_, i) => ({ url: `https://test.example/${i}` }))]) {
    const raw = JSON.stringify(saved, null, 2);
    await writeFile(path, raw);
    const history = createSidebarBrowserHistory(path);
    assert.deepEqual(await history.list(), Array.isArray(saved) ? saved.slice(0, 200) : []);
    assert.equal(await readFile(path, 'utf8'), raw);
  }
});

test('queued visits and removals preserve order, deduplicate URLs and survive restart', async t => {
  const { path } = await fixture(t);
  const history = createSidebarBrowserHistory(path);
  const a = 'https://a.example/';
  const b = 'https://b.example/';
  const c = 'https://c.example/';
  history.record(a, 'A');
  history.record(b, 'B');
  const removal = history.remove(b);
  history.record(c, 'C');
  history.record(a, 'Updated');
  const list = history.list();
  assert.deepEqual((await removal).map(item => item.url), [a]);
  const saved = await list;
  assert.deepEqual(saved.map(({ url, title }) => [url, title]), [[a, 'Updated'], [c, 'C']]);
  assert.ok(saved.every(item => Number.isSafeInteger(item.visitedAt)));
  await history.flush();
  assert.deepEqual(await createSidebarBrowserHistory(path).list(), saved);
  assert.deepEqual(await readdir(join(path, '..')), ['history.json']);
});

async function preload(invoke, { isMainFrame = true, hash = '' } = {}) {
  const window = { location: { hash } };
  const contextBridge = { exposeInMainWorld(key, methods) { window[key] = methods; } };
  const source = await readFile(new URL('./generated/preload.cjs', import.meta.url), 'utf8');
  runInNewContext(source, {
    window, exports: {}, process: { isMainFrame }, URLSearchParams,
    require(name) {
      assert.equal(name, 'electron');
      return { contextBridge, ipcRenderer: { invoke, on() {} } };
    },
  });
  return window.officialDesktop;
}

test('only the main desktop preload exposes the two browser history operations', async () => {
  const calls = [];
  const invoke = async (...args) => { calls.push(args); return []; };
  const bridge = await preload(invoke);
  const url = 'https://example.com/';
  assert.deepEqual(await bridge.browserHistory(), []);
  assert.deepEqual(await bridge.removeBrowserHistory(url), []);
  assert.deepEqual(calls, [['official:browser-history'], ['official:browser-history-remove', url]]);
  assert.equal(bridge.invoke, undefined);
  assert.equal(await preload(invoke, { isMainFrame: false }), undefined);
  const voice = await preload(invoke, { hash: '#screenVoiceNative=1' });
  assert.equal(voice.browserHistory, undefined);
  assert.equal(voice.removeBrowserHistory, undefined);
});

function historyIpc(history) {
  const handlers = new Map();
  const main = {};
  registerBrowserHistory({ handle: (name, handler) => handlers.set(name, handler) }, event => event === main, history);
  assert.deepEqual([...handlers.keys()], ['official:browser-history', 'official:browser-history-remove']);
  return {
    invoke: async (name, ...args) => handlers.get(name)(main, ...args),
    fromOtherWindow: async (name, ...args) => handlers.get(name)({}, ...args),
  };
}

test('history IPC rejects other windows and malformed arguments before touching the store', async () => {
  const { invoke, fromOtherWindow } = historyIpc({
    list() { assert.fail('unexpected history read'); },
    remove() { assert.fail('unexpected history removal'); },
  });
  await assert.rejects(fromOtherWindow('official:browser-history'), /浏览器请求来源无效/u);
  await assert.rejects(fromOtherWindow('official:browser-history-remove', 'https://a.example/'), /浏览器历史请求无效/u);
  await assert.rejects(invoke('official:browser-history', 'unexpected'), /浏览器历史请求无效/u);
  for (const args of [[], [null], [12], [{}], ['x'.repeat(4097)], ['https://a.example/', 'extra']]) {
    await assert.rejects(invoke('official:browser-history-remove', ...args), /浏览器历史请求无效/u);
  }
});

test('preload and IPC remove exactly one selected URL without rewriting unrelated legacy records', async t => {
  const { path } = await fixture(t);
  const selected = 'https://selected.example/'.padEnd(4096, '0');
  const before = { url: 'https://before.example/', extra: 'preserve' };
  const current = { url: selected, title: 'Selected', visitedAt: 123 };
  const after = { url: 'https://after.example/', title: 'After', visitedAt: 'unknown' };
  const old = [before, null, current, { title: 'No URL' }, after];
  const raw = JSON.stringify(old, null, 2);
  await mkdir(join(path, '..'));
  await writeFile(path, raw);

  const bridge = await preload(historyIpc(createSidebarBrowserHistory(path)).invoke);
  const seenBefore = { url: before.url, title: '' };
  const seenAfter = { url: after.url, title: after.title };
  assert.deepEqual(await bridge.browserHistory(), [seenBefore, current, seenAfter]);
  assert.equal(await readFile(path, 'utf8'), raw);
  await assert.rejects(bridge.removeBrowserHistory(null), /浏览器历史请求无效/u);
  assert.equal(await readFile(path, 'utf8'), raw);
  assert.deepEqual(await bridge.removeBrowserHistory(selected), [seenBefore, seenAfter]);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), [before, null, { title: 'No URL' }, after]);
  const restarted = await preload(historyIpc(createSidebarBrowserHistory(path)).invoke);
  assert.deepEqual(await restarted.browserHistory(), [seenBefore, seenAfter]);
});

test('the brand search menu reads and removes history through the actual preload and registered handlers', async t => {
  const { path } = await fixture(t);
  const history = createSidebarBrowserHistory(path);
  history.record('https://keep.example/', 'Keep');
  history.record('https://remove.example/', 'Remove');
  const { invoke } = historyIpc(history);
  let pending;
  const officialDesktop = await preload((...args) => pending = invoke(...args));

  // Mount only the guide-search slot. Keep state across focus, list and removal renders.
  const state = [];
  let index, input, buttons, guide;
  const react = {
    createElement(type, props) {
      if (type === 'input') input = props;
      if (props?.className === 'workpai-guide-history-remove') buttons.push(props);
    },
    useState(initial) {
      const key = index++;
      if (!(key in state)) state[key] = initial;
      return [state[key], value => { state[key] = value; }];
    },
    useEffect(effect, deps) {
      const key = index++;
      if (!state[key] || deps.some((value, i) => value !== state[key][i])) effect();
      state[key] = deps;
    },
    useRef: current => ({ current }), useCallback: fn => fn, useId: () => 'guide', useSyncExternalStore() {},
  };
  const window = {
    officialDesktop, dispatchEvent() {},
    __ModuleLoader__: { load: ({ factory }) => factory(name => name === 'react' ? react : { createSnapshotStore }) },
  };
  const source = await readFile(new URL('../../plugins/brand/generated/client.js', import.meta.url), 'utf8');
  const plugin = runInNewContext(source, {
    window, Event, AbortController, URLSearchParams, location: { hash: '' },
    document: { documentElement: { hasAttribute: () => false, style: { removeProperty() {} } } },
    fetch: async () => Response.json({ avatars: [] }),
  });
  t.after(plugin.apply({
    locale: { resolveText: text => text.en, subscribe: () => () => {} }, workspaces: { list: createSnapshotStore({ items: [] }) },
    contextMenus: { register: () => () => {} },
    slots: {
      inject: (name, register) => name === 'workpai.sidebar.guide-search' ? register() : () => {},
      register(slot, component) { guide = component; return () => {}; },
    },
  }));
  function render() {
    index = 0;
    buttons = [];
    guide({ useTabInfo: () => ({ tab: { actions: {} } }) });
    return buttons.map(button => button['aria-label']);
  }
  assert.deepEqual(render(), []);
  input.onFocus();
  render();
  await pending;
  assert.deepEqual(render(), ['Remove history entry for Remove', 'Remove history entry for Keep']);
  buttons[0].onClick();
  await pending;
  // The vm's async click handler adopts the outer promise before updating React state.
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(render(), ['Remove history entry for Keep']);
  assert.deepEqual((await createSidebarBrowserHistory(path).list()).map(item => item.url), ['https://keep.example/']);
});
