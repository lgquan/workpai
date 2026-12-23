import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { chromium } from 'playwright-core';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

test('WorkPai requests the global model catalog namespace used by memory settings', async () => {
  const client = (await readFile(new URL('./client.js', import.meta.url), 'utf8')).replaceAll('\r\n', '\n');
  const pluginStart = client.indexOf("return {\n      inject:");
  assert.notEqual(pluginStart, -1);
  const pluginInject = client.slice(pluginStart, client.indexOf('\n      async apply(ctx)', pluginStart));
  assert.match(pluginInject, /'remote\.models'/);
});

test('memory settings keep rendering when the model catalog namespace is unavailable', async () => {
  const client = await readFile(new URL('./client.memory.js', import.meta.url), 'utf8');
  assert.match(client, /Promise\.resolve\(\)\s*\.then\(\(\) => ctx\.remote\.models\.catalog\(\)\)\s*\.catch\(\(\) => null\)/u);
  assert.doesNotMatch(client, /Map\.groupBy/u);
});

test('the memory settings slot catches a component render error and presents it in the page', async () => {
  const client = await readFile(new URL('./client.js', import.meta.url), 'utf8');
  const memory = await readFile(new URL('./client.memory.js', import.meta.url), 'utf8');
  assert.match(client, /MemorySettingsBoundary, null, h\(MemorySettings, \{ ctx \}\)/u);
  assert.match(memory, /记忆设置暂时无法显示/u);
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
  for (const file of ['./client.memory.js', './client.project-tasks.js']) {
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
    const script = await readFile(new URL('./client.about.js', import.meta.url), 'utf8');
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
