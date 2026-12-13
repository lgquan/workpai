import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

test('worker subagent rows retain SDK progress when DSH closes an intermediate tool step', () => {
  const client = readFileSync(new URL('./client.js', import.meta.url), 'utf8');
  const nextDefinition = '    const workerTaskDefinition = {';
  assert.ok(client.includes(nextDefinition));
  let active = 'zh';
  const window = {
    locale: { getSnapshot: () => ({ active }), resolveText: labels => labels[active] },
    __ModuleLoader__: {
      load({ factory }) {
        factory(name => name === 'react'
          ? { ...React, useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot() }
          : new Proxy({}, { get: () => () => null }));
      },
    },
  };
  runInNewContext(client.replace(nextDefinition, `    uiLocale = window.locale;\n    window.WorkerSubagent = WorkerSubagent;\n${nextDefinition}`), { window });

  const callId = 'subagent:css';
  const at = '2026-12-04T11:07:52.222Z';
  const syntheticResult = { isError: true, error: { name: 'Interrupted', code: 'interrupted' } };
  function render(progress, block = syntheticResult) {
    const source = { subscribe: () => () => {}, getSnapshot: () => progress ? { [callId]: progress } : {} };
    return renderToStaticMarkup(React.createElement(window.WorkerSubagent, { source, callId, phase: 'result', block }));
  }

  const running = { state: 'running', at, label: '检查 CSS 横向溢出', lastTool: 'Grep', toolCount: 7 };
  const complete = { ...running, state: 'completed', summary: '已完成源码检查。' };
  assert.match(render(running), /data-state="running".*检查 CSS 横向溢出.*最近工具 Grep/u);
  assert.match(render(complete), /data-state="completed".*已完成源码检查。/u);
  assert.match(render(running, { isError: true, meta: { ...running, state: 'failed', summary: 'HTTP 403' } }),
    /data-state="failed".*HTTP 403/u);
  assert.match(render(undefined, { isError: false, meta: complete }), /data-state="completed".*已完成源码检查。/u);
  assert.match(render(undefined), /data-state="interrupted"/u);
  assert.match(render({ ...running, phase: 'reasoning', phaseSince: at, lastActivityAt: at }),
    /正在推理.*当前阶段持续.*最近活动/u);
  assert.match(render({ ...running, phase: 'waiting-model', toolTarget: 'workpai-v2.html', toolState: 'completed' }),
    /等待模型输出.*最近工具 Grep · workpai-v2.html · 已完成/u);
  assert.match(render({ ...running, phase: 'retrying-model', retryAttempt: 1, retryLimit: 2 }),
    /正在重试模型.*重试 1 \/ 2/u);
  active = 'en';
  assert.match(render(running), /检查 CSS 横向溢出.*Last tool: Grep/u);
  assert.match(render({ ...running, phase: 'reasoning', phaseSince: at }), /Reasoning.*Current stage/u);
});
