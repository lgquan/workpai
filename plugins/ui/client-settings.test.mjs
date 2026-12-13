import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

test('WorkPai client requests the DSH session model catalog namespace used by memory settings', async () => {
  const client = await readFile(new URL('./client.js', import.meta.url), 'utf8');
  const pluginStart = client.indexOf("return {\n      inject:");
  assert.notEqual(pluginStart, -1);
  const pluginInject = client.slice(pluginStart, client.indexOf('\n      async apply(ctx)', pluginStart));
  assert.match(pluginInject, /'remote\.session'/);
});

test('memory settings keep rendering when the model catalog namespace is unavailable', async () => {
  const client = await readFile(new URL('./client.memory.js', import.meta.url), 'utf8');
  assert.match(client, /Promise\.resolve\(\)\s*\.then\(\(\) => ctx\.remote\.session\.modelCatalog\(\)\)\s*\.catch\(\(\) => null\)/u);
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
