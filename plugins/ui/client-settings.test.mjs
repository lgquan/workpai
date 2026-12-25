import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { chromium } from 'playwright-core';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { createSnapshotStore } from '@deepseek-ai/dsh-client-store';

async function clientFixture({ react = React, primitives = {}, globals = {} } = {}) {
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
  return { plugin, context, chunks, registrations, load, restart() { onRestart?.(); }, count: () => reconnections };
}

async function skillMarketFixture(t, { skills = [], systemSkills = [] }) {
  const state = [];
  let index = 0;
  let loadMarket;
  const { plugin, context, registrations } = await clientFixture({
    react: {
      ...React, useSyncExternalStore: () => 'zh',
      useState(initial) {
        const key = index++;
        if (!(key in state)) state[key] = initial;
        return [state[key], value => { state[key] = value; }];
      },
      useEffect(effect, deps) { if (!deps.length) loadMarket = effect; },
    },
    globals: { AbortController, File, fetch: async path => {
      assert.equal(path, '/api/worker/skill-market');
      return Response.json({ skills, systemSkills });
    } },
    primitives: {
      Modal: ({ children }) => children,
      MarkdownText: ({ text }) => text,
      IconWarningOutlineRegular: () => 'warning-icon',
      IconCheckOutlineRegular: () => 'check-icon',
    },
  });
  t.after(await plugin.apply(context));
  const { meta, component } = [...registrations].find(({ entry }) => entry.meta?.name === 'main' && entry.meta.key === 'skill-market').entry;
  const { catalog } = meta.inject();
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
    index = 0;
    return renderToStaticMarkup(React.createElement(component, { catalog: view }));
  }
  render();
  t.after(loadMarket());
  await new Promise(resolve => setImmediate(resolve));
  return { render, open, tabs, locale: context.locale };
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

test('all eight system skills show as auto-loaded in both languages with read-only instructions', async t => {
  const ids = ['skill-creator', 'skill-installer', 'office', 'diagnose-windows-sandbox-acl',
    'computer-use', 'workpai-help', 'task-settings', 'independent-review'];
  const systemSkills = ids.map(id => ({
    id, name: '旧名称', description: id + ' 说明', markdown: id + ' instructions',
    // Older catalogs marked two skills as optional.
    onDemand: id === 'task-settings' || id === 'independent-review',
  }));
  const { render, open, tabs, locale } = await skillMarketFixture(t, { systemSkills });
  tabs.setSearch('no-match');
  tabs.selectTab('system');
  const system = render();
  assert.match(system, /市场.*已安装.*系统<span class="workpai-connector-count">8</u);
  assert.deepEqual([...system.matchAll(/<strong[^>]*>([^<]+)<\/strong>/gu)].map(match => match[1]), ids);
  assert.equal(system.match(/data-available="true">默认加载</gu)?.length, 8);
  assert.doesNotMatch(system, /按需加载|旧名称|workpai-connector-subtitle|type="search"|workpai-connector-categories|workpai-connector-card-action/u);
  open.get('independent-review')();
  const details = render();
  assert.match(details, /技能说明.*independent-review instructions/u);
  assert.doesNotMatch(details, /workpai-skill-dialog-footer|workpai-connector-switch/u);
  locale.resolveText = text => text.en;
  const english = render();
  assert.equal(english.match(/data-available="true">Auto-loaded</gu)?.length, 8);
  assert.match(english, /Skill instructions.*independent-review instructions/u);
  assert.doesNotMatch(english, /on demand/iu);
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
