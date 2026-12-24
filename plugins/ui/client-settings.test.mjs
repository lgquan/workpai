import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { chromium } from 'playwright-core';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { createSnapshotStore } from '@deepseek-ai/dsh-client-store';

async function clientFixture() {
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
    officialDesktop: { onHostRestarted(listener) { onRestart = listener; return () => { onRestart = undefined; }; } },
  };
  const require = name => {
    if (name === 'react') return React;
    if (name === '@deepseek-ai/dsh-client-store') return { createSnapshotStore };
    if (name === 'react-dom') return { createPortal: () => null };
    assert.equal(name, '@deepseek-ai/dsh-client-ui-primitives');
    return new Proxy({}, { get: () => () => null });
  };
  async function load(file) {
    const source = await readFile(new URL('./generated/' + file, import.meta.url), 'utf8');
    let result;
    window.__ModuleLoader__ = { load({ id, chunk, factory }) {
      assert.equal(id, 'ui');
      assert.equal(chunk, file === 'client.js' ? undefined : file);
      result = factory(require);
    } };
    runInNewContext(source, { window, URLSearchParams, location: { hash: '' } });
    return result;
  }
  require.async = async path => {
    assert.ok(path.startsWith('./client.'));
    chunks.push(path.slice(2));
    return load(path.slice(2));
  };
  const plugin = await load('client.js');
  const context = {
    slots: { inject: (_name, fn) => fn(), register: (meta, component) => register({ meta, component }),
      entriesOfSlot: () => [], subscribe: register },
    locale: { resolveText: text => text.zh, bind: () => () => '' },
    inputTriggers: { registerSource: register }, commandUi: { register, decorate: register },
    workspaces: { list: createSnapshotStore([]) },
    sidebarRight: { mounted: createSnapshotStore('fixture'), openTabs: createSnapshotStore([]) },
    uiConversation: { events: { register } },
    connection: { generation: createSnapshotStore(0), reconnect() { reconnections++; } },
  };
  return { plugin, context, chunks, registrations, restart() { onRestart?.(); }, count: () => reconnections };
}

test('built UI requests the model catalog, loads the registered chunks in order and detaches all slots', async () => {
  const fixture = await clientFixture();
  const { plugin, context, chunks, registrations } = fixture;
  assert.ok(plugin.inject.includes('remote.models'));
  const dispose = await plugin.apply(context);
  assert.deepEqual(chunks, ['session-controls', 'catalog', 'composer-menu', 'connectors', 'memory', 'project-tasks',
    'wechat', 'about', 'diagnostics'].map(name => 'client.' + name + '.js'));
  assert.ok([...registrations].some(({ entry }) => entry.meta?.id === 'workpai-robots'));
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
