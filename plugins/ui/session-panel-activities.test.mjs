import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { registerPanelActivities } from './generated/session-panel-activities.js';

function store(value) {
  const listeners = new Set();
  return {
    getSnapshot: () => value,
    subscribe(callback) { listeners.add(callback); return () => listeners.delete(callback); },
    set(next) { value = next; for (const listener of [...listeners]) listener(); },
    size: () => listeners.size,
  };
}

function setup() {
  const activities = new Map(), slots = new Map(), bindings = new Map(), cleanup = [];
  const generation = store(1), locale = store('zh'), retained = store(1);
  const scope = {
    effect: action => cleanup.push(action()),
    sessionPanelActivities: {
      register(activity) { activities.set(activity.id, activity); return () => activities.delete(activity.id); },
    },
  };
  const ctx = {
    connection: { generation }, locale,
    sessions: { binding: id => bindings.get(id), retainInfo: () => retained },
    inject(keys, use) { assert.deepEqual(keys, ['sessionPanelActivities']); use(scope); },
    slots: {
      inject: (_name, run) => run(),
      register({ name, key }, render) {
        slots.set(name + '/' + key, render);
        return () => slots.delete(name + '/' + key);
      },
    },
  };
  const require = name => name === 'react' ? React : { IconUsersOutlineRegular: 'span', IconTerminalOutlineRegular: 'span' };
  const uiText = (zh, en, ...values) => (locale.getSnapshot() === 'zh' ? zh : en).replace(/\{(\d+)\}/gu, (_, i) => String(values[i]));
  registerPanelActivities(ctx, { uiText }, require);
  function bind(id, rows) {
    const source = store(rows);
    bindings.set(id, { session: { projections: { faceOf(key) { assert.equal(key, 'workPaiPanelActivities'); return source; } } } });
    retained.set(retained.getSnapshot() + 1);
    return source;
  }
  function expand(key, sessionId, itemId) {
    const component = slots.get('conversation.session.panel.activity.item.content/' + key);
    return renderToStaticMarkup(React.createElement(component, { sessionId, itemId }));
  }
  return { activities, slots, generation, locale, retained, bind, expand, dispose() { for (const off of cleanup.reverse()) off(); } };
}

test('panel sections share one live projection, render expandable localized details and never stop the parent turn', () => {
  const { activities, slots, generation, locale, retained, bind, expand, dispose } = setup();
  const agent = { id: 'a', kind: 'subagent', state: 'running', time: 23, label: '检查 CSS', parentLabel: '排查样式',
    toolCount: 2, tool: 'Grep', phase: 'reasoning' };
  const ready = { id: 's', kind: 'local_service', state: 'ready', address: '127.0.0.1:8080', time: null };
  const source = bind('main', [agent, ready]);
  assert.deepEqual([...activities.values()].map(item => [item.title(), item.order]), [['子智能体', 200], ['后台任务', 300]]);
  const agents = activities.get('workpai-subagents').observe('main');
  const jobs = activities.get('workpai-background').observe('main');
  assert.equal(source.size(), 0);
  const offA = agents.subscribe(() => {}), offB = jobs.subscribe(() => {});
  assert.equal(source.size(), 1);
  assert.equal(locale.size(), 1);
  assert.equal(agents.getSnapshot(), agents.getSnapshot());
  const [a] = agents.getSnapshot(), [s] = jobs.getSnapshot();
  assert.deepEqual([a.id, a.text, a.status, a.time], ['a', '检查 CSS', 'running', 23]);
  assert.deepEqual([s.id, s.status, s.time, s.details.statusText], ['s', 'waiting', null, '已就绪']);
  assert.match(s.text, /本地服务.*已就绪/u);
  assert.ok(s.icon);
  for (const item of [a, s]) {
    assert.deepEqual(item.action, { kind: 'expand' });
    assert.equal(item.onStop, undefined);
  }
  assert.match(expand('workpai-subagents', 'main', 'a'), /正在推理.*排查样式.*2.*Grep/u);
  assert.doesNotMatch(expand('workpai-subagents', 'main', 'a'), /子智能体/u);
  assert.match(expand('workpai-background', 'main', 's'), /本机地址 127\.0\.0\.1:8080/u);
  assert.doesNotMatch(expand('workpai-background', 'main', 's'), /已就绪/u);
  source.set([{ ...ready, id: 'shell', kind: 'local_bash', state: 'running', label: 'npm run dev', address: undefined }]);
  assert.match(expand('workpai-background', 'main', 'shell'), /后台命令 · 运行中/u);
  source.set([{ ...agent, state: 'completed', summary: '检查完成', time: 44 }, { ...ready, state: 'stopped', time: 45 }]);
  assert.equal(agents.getSnapshot()[0].status, 'done');
  assert.match(expand('workpai-subagents', 'main', 'a'), /已完成.*检查完成/u);
  assert.equal(jobs.getSnapshot()[0].status, 'canceled');
  assert.equal(jobs.getSnapshot()[0].details.statusText, '已停止');
  locale.set('en');
  assert.equal(activities.get('workpai-background').title(), 'Background tasks');
  assert.equal(jobs.getSnapshot()[0].details.statusText, 'Stopped');
  offA();
  assert.equal(source.size(), 1);
  offB();
  for (const value of [source, locale, generation, retained]) assert.equal(value.size(), 0);
  dispose();
  assert.equal(slots.size, 0);
  assert.equal(activities.size, 0);
});

test('panel activity follows delayed bindings and connection changes without mixing sessions', () => {
  const { activities, generation, bind, dispose } = setup();
  const background = activities.get('workpai-background');
  const jobs = background.observe('main'), other = background.observe('other');
  let changes = 0;
  const stop = jobs.subscribe(() => { changes++; }), off = other.subscribe(() => {});
  assert.deepEqual(jobs.getSnapshot(), []);
  const previous = bind('main', [{ id: 'job', kind: 'local_bash', state: 'running', time: null }]);
  assert.equal(jobs.getSnapshot()[0].text, '后台命令');
  assert.deepEqual(other.getSnapshot(), []);
  generation.set(undefined);
  assert.deepEqual(jobs.getSnapshot(), []);
  assert.equal(previous.size(), 0);
  const next = bind('main', [{ id: 'job', kind: 'local_workflow', state: 'interrupted', time: 4 },
    { id: 'm', kind: 'mcp_task', state: 'failed', time: 5 }]);
  assert.deepEqual(jobs.getSnapshot(), []);
  generation.set(2);
  previous.set([]);
  assert.deepEqual(jobs.getSnapshot().map(item => [item.text, item.status, item.details.statusText]),
    [['后台工作流', 'canceled', '已中断'], ['MCP 任务', 'failed', '失败']]);
  assert.ok(changes >= 3);
  next.set([]);
  assert.deepEqual(jobs.getSnapshot(), []);
  stop();
  off();
  dispose();
});
