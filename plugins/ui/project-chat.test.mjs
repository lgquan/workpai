import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { chromium } from 'playwright-core';
import { historyPage } from '../global-router/history.mjs';

import { createRuntime } from './generated/runtime.js';
import { createViews } from './generated/views.js';

function projectChatViews(workPaiUnattendedEnabled, createElement = React.createElement) {
  const window = { workPaiUnattendedEnabled, isWorkPaiGlobalRouter: id => id === 'marina' };
  const require = name => name === 'react' ? { ...React, createElement,
    useSyncExternalStore: (subscribe, read) => React.useSyncExternalStore(subscribe, read, read),
  } : new Proxy({}, {
    get: (_target, key) => {
      if (key === 'createSnapshotStore') return createSnapshotStore;
      return key === 'MarkdownText' ? ({ text }) => text : () => null;
    },
  });
  const runtime = createRuntime(require, window);
  const views = createViews(require, window, runtime);
  return {
    ...runtime, ...views,
    approvalCard(approval, locale, renderFactorySlot) {
      runtime.setLocale({ getSnapshot: () => ({ active: locale }), resolveText: text => text[locale] });
      return React.createElement(views.WorkerApprovalCard, { sessionId: 'fixture', approval, renderFactorySlot });
    },
  };
}

test('Worker approval cards mount the native slot for window actions, handoff and file writes', () => {
  const { approvalCard } = projectChatViews();
  function render(approval, locale) {
    let props;
    const markup = renderToStaticMarkup(approvalCard({ id: 'check', ...approval }, locale, (name, options) => {
      assert.equal(name, 'conversation.approval.card');
      props = options;
      return options.title;
    }));
    assert.match(markup, /data-worker-approval-id="check"/u);
    assert.equal(props.requestKey, 'check');
    assert.equal(typeof props.onAllow, 'function');
    assert.equal(typeof props.onReject, 'function');
    return props;
  }
  const approval = { tool: 'WindowOperation', path: 'Sample', scope: 'editor.exe', windowAction: 'inspect' };
  for (const [locale, consent, transfer] of [['zh', '单独询问', '我来处理'], ['en', 'separate approval', 'I’ll take over']]) {
    const read = render(approval, locale);
    assert.ok(read.description.includes(consent));
    const preview = { role: 'Edit', name: 'Description', automationId: 'textField', value: 'sample\ninput' };
    const edit = render({ ...approval, windowAction: 'setValue', preview }, locale);
    for (const text of ['Sample', 'editor.exe', 'Description', 'textField', JSON.stringify(preview.value)]) {
      assert.ok(edit.description.includes(text));
    }
    const handoff = render({ ...approval, tool: 'WindowHandoff', preview, uncertain: true }, locale);
    assert.equal(handoff.allowLabel, transfer);
    assert.doesNotMatch(handoff.description, /textField|sample/);
    assert.match(handoff.title, /可能已执行|may have run/);
    for (const tool of ['Write', 'Edit', 'NotebookEdit']) {
      const file = render({ tool, path: 'sample.txt' }, locale);
      assert.equal(file.description, 'sample.txt');
      assert.doesNotMatch(file.title, /undefined|Write|Edit/u);
    }
  }
});

test('workspace command approvals show the full command and wait for a deliberate decision in both locales', async t => {
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (url, { method, body }) => {
    sent.push([url, method, JSON.parse(body)]);
    return Response.json({});
  });
  let capture;
  const { approvalCard } = projectChatViews(false, (tag, props, ...children) => {
    if (props?.['data-worker-approval-id']) capture = props.onKeyDownCapture;
    return React.createElement(tag, props, ...children);
  });
  const command = "Write-Output '{0}'\n  Write-Output '" + 'x'.repeat(1000) + "'";
  const path = 'C:\\Work folder';
  const justification = 'Check a local client blocked by the sandbox.';
  for (const [locale, consent, reason, label, decision] of [
    ['zh', '仅此一次', '申请理由', '执行命令', 'deny'], ['en', 'once', 'Reason', 'Command', 'allow'],
  ]) {
    const id = 'terminal-' + locale;
    let card;
    renderToStaticMarkup(approvalCard({ id, tool: 'WorkspaceCommand', command, path, justification }, locale, (slot, options) => {
      assert.equal(slot, 'conversation.approval.card');
      card = options;
      return options.title;
    }));
    assert.match(card.title, /沙箱外|outside the sandbox/u);
    for (const text of [path, consent, reason, label, justification]) assert.ok(card.description.includes(text), text);
    assert.ok(card.description.endsWith(command));
    assert.equal(card.remember, undefined);
    // The native detail pane is focusable. Its Enter shortcut must not approve a shell command.
    let prevented = false;
    capture({ key: 'Enter', target: { closest: () => null }, preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
    capture({ key: 'Enter', target: { closest: () => ({}) }, preventDefault: assert.fail });
    assert.deepEqual(sent, []);
    await (decision === 'allow' ? card.onAllow() : card.onReject());
    assert.deepEqual(sent.splice(0), [['/api/worker/approvals/' + id, 'POST', { decision, conversationId: 'fixture' }]]);
  }
});

test('Worker chat labels automatic context compaction without claiming success for interruption or errors', t => {
  const { installAssistantInspection, setLocale } = projectChatViews();
  const original = () => 'native';
  const entry = { options: { key: 'compaction' }, component: original };
  const manual = { options: { key: 'manual-compaction' }, component: original };
  t.after(installAssistantInspection({ slots: {
    entriesOfSlot: name => name === 'conversation.chat.node' ? [entry, manual] : [],
    subscribe: () => () => {},
  } }));
  for (const [locale, running, completed] of [
    ['zh', '正在压缩上下文', '上下文已自动压缩'], ['en', 'Compacting context', 'Context automatically compacted'],
  ]) {
    setLocale({ getSnapshot: () => ({ active: locale }), resolveText: text => text[locale] });
    const render = (data, sessionId = 'workpai-claude-test', id = 'workpai-auto-compact:1') => renderToStaticMarkup(React.createElement(entry.component, {
      sessionId, node: { kind: 'compaction', id, data: { kind: 'compaction-progress', ...data } },
    }));
    assert.ok(render({ status: 'running' }).includes(running));
    assert.ok(render({ status: 'ended' }).includes(completed));
    assert.equal(render({ status: 'interrupted' }), 'native');
    assert.equal(render({ status: 'ended', error: 'failed' }), 'native');
    assert.equal(render({ kind: 'compaction' }), 'native');
    assert.equal(render({ status: 'ended' }, 'workpai-claude-test', 'other'), 'native');
    assert.equal(render({ status: 'running' }, 'marina'), 'native');
    assert.equal(manual.component, original);
  }
});

test('Worker trace names compaction and uses original times when replaying the session', t => {
  const { installAssistantInspection, setLocale } = projectChatViews();
  let snapshot;
  const entry = { options: { id: 'trajectory' }, component(props) {
    snapshot = props.useTrajectory(value => value);
    return [props.t('layout.compacting'), props.t('layout.compacted'), props.t('layout.compactionFailed')].join('|');
  } };
  t.after(installAssistantInspection({ slots: {
    entriesOfSlot: name => name === 'conversation.view' ? [entry] : [],
    subscribe: () => () => {},
  } }));
  const running = Object.freeze({ purpose: 'compaction', status: 'running', startSeq: 17, startedAt: 9000, completedAt: null });
  const complete = Object.freeze({ ...running, status: 'complete', startSeq: 4, completedAt: 9001 });
  const input = {
    requests: [complete, running],
    eventNodes: [{ kind: 'compaction', request: complete }, { kind: 'compaction', seq: 5 }],
  };
  const render = sessionId => renderToStaticMarkup(React.createElement(entry.component, {
    sessionId, useTrajectory: select => select(input), t: key => key,
    useProjection: key => key === 'workPaiWorkerTrajectoryTiming' && {
      4: { startedAt: 1000, finishedAt: 41000 }, 17: { startedAt: 42000 },
    },
  }));
  for (const [locale, text] of [
    ['zh', '正在压缩上下文|上下文已自动压缩'], ['en', 'Compacting context|Context automatically compacted'],
  ]) {
    setLocale({ getSnapshot: () => ({ active: locale }), resolveText: text => text[locale] });
    assert.equal(render('workpai-claude-test'), text + '|layout.compactionFailed');
    assert.deepEqual(snapshot.requests[0], { ...complete, startedAt: 1000, completedAt: 41000 });
    assert.deepEqual(snapshot.eventNodes[0].request, snapshot.requests[0]);
    assert.equal(snapshot.eventNodes[1], input.eventNodes[1]);
    assert.deepEqual(snapshot.requests[1], { ...running, startedAt: 42000 });
    assert.equal(render('marina'), 'layout.compacting|layout.compacted|layout.compactionFailed');
    assert.equal(snapshot, input);
  }
});

test('Marina adds only the last successful selection to the native closing reply, including archived turns', async t => {
  const { installAssistantInspection } = projectChatViews();
  let rendered;
  const Assistant = props => { rendered = props; return null; };
  const entry = { options: { key: 'assistant-step' }, component: Assistant };
  const dispose = installAssistantInspection({ slots: {
    entriesOfSlot: name => name === 'conversation.chat.node' ? [entry] : [],
    subscribe: () => () => {},
  } });
  t.after(() => { dispose(); assert.equal(entry.component, Assistant); });
  const [first, second, old] = ['a', 'b', 'c'].map(key => ({
    attachmentId: key.repeat(64), mediaType: 'image/png', bytes: 42, width: 40, height: 20,
  }));
  const events = [
    { type: 'turn/start' },
    { type: 'tool/result', meta: { workPaiReplyImages: [old] } },
    { type: 'tool/result', meta: { workPaiReplyImages: [second, first] } },
    { type: 'assistant/message' },
    { type: 'turn/end', reason: { kind: 'completed' } },
  ].map(({ type, ...data }, seq) => ({ type, seq, data: { turn: 1, ...data } }));
  const page = await historyPage([{ sessionId: 'earlier', length: events.length }], 0, () => events);
  for (const [start, previous, selected, answer, end] of [events, page.entries.map(entry => entry.event)]) {
    const turn = start.data.turn;
    const finalNode = Object.freeze({ seq: answer.seq, messageId: 'answer' });
    const blocks = Object.freeze([{ kind: 'text', text: 'Screenshots' }]);
    const data = Object.freeze({ turn, status: 'settled', finalNode, blocks });
    const location = { status: 'closed', end, data: new Map([['turn-tail', { closing: data }]]) };
    const node = Object.freeze({ kind: 'assistant-step', data, location: { kind: 'step', turn: location } });
    const tool = (event, extra) => ({ kind: 'tool-call', data: { root: {
      kind: 'tool-result', name: 'browser_present_screenshots', seq: event.seq, meta: event.data.meta, ...extra,
    } } });
    const nodes = new Map([
      ['selection', tool(selected)], ['earlier', tool(previous)],
      ['preparing', { kind: 'tool-call', data: { root: undefined } }],
      ['failed', tool(selected, { isError: true, meta: previous.data.meta })],
      ['capture', tool(selected, { name: 'browser_capture', meta: previous.data.meta })],
      ['later', tool(previous, { seq: end.seq })],
    ]);
    const snapshot = { timeline: { turns: new Map([[turn, location]]) }, nodes,
      locations: { getTurn(id) { assert.equal(id, turn); return [...nodes.keys()]; } } };
    const render = (overrides = {}) => {
      renderToStaticMarkup(React.createElement(entry.component, {
        sessionId: 'marina', node, useChat: select => select(snapshot), ...overrides,
      }));
      return rendered.node;
    };
    const reply = render({ groupPart: 'response' });
    assert.deepEqual(Array.from(reply.data.blocks, block => block.kind), ['text', 'image', 'image']);
    assert.equal(reply.data.blocks[1].attachment, second);
    assert.equal(reply.data.blocks[2].attachment, first);
    assert.equal(reply.data.finalNode, finalNode);
    assert.equal(data.blocks.length, 1);
    assert.equal(render({ sessionId: 'workpai-claude-test' }), node);
    assert.equal(render({ groupPart: 'reasoning' }), node);
    for (const change of [{ status: 'running' }, { status: 'interrupted' }, { finalNode: { seq: previous.seq } },
      { blocks: [...blocks, { kind: 'tool-call' }] }]) {
      const partial = { ...node, data: { ...data, ...change } };
      assert.equal(render({ node: partial }), partial);
    }
    location.end = { data: { reason: { kind: 'error' } } };
    assert.equal(render(), node);
    location.end = end;
    nodes.delete('selection');
    nodes.delete('earlier');
    assert.equal(render(), node);
  }
});

test('Worker message clocks use original times without changing DSH events or other sessions', () => {
  const { withWorkerMessageTime } = projectChatViews();
  for (const time of [8000, 9000]) {
    for (const kind of ['user', 'steering']) {
      const original = { kind, data: { time, source: { kind: 'user', workPaiTime: 1000 } } };
      assert.equal(withWorkerMessageTime(original).data.time, 1000);
      assert.equal(original.data.time, time);
    }
    const tail = { kind: 'turn-tail', data: { time, closing: { time } },
      location: { turn: { end: { data: { workPaiReplyTime: 2000 } } } } };
    const display = withWorkerMessageTime(tail);
    assert.equal(display.data.closing.time, 2000);
    assert.equal(display.data.time, time);
    assert.equal(tail.data.closing.time, time);
  }
  const other = { kind: 'user', data: { time: 3000, source: { kind: 'user' } } };
  assert.equal(withWorkerMessageTime(other), other);
});

test('project chat tolerates late registration and releases listeners on a fast switch', async () => {
  const { retainRegisteredSession } = projectChatViews();
  const listeners = new Set();
  const byId = {};
  const retained = [];
  const sessions = {
    list: {
      getSnapshot: () => ({ byId }),
      subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    },
    async refresh() {},
    retain(id, options) {
      assert.equal(options.facets?.conversation, true);
      if (!byId[id]) throw new Error(`sessions.retain: unknown session ${id}`);
      retained.push(id);
      return { sessionId: id };
    },
  };
  const previous = new AbortController();
  const old = retainRegisteredSession(sessions, 'old', previous.signal);
  previous.abort();
  await assert.rejects(old, { name: 'AbortError' });
  assert.equal(listeners.size, 0);
  const current = retainRegisteredSession(sessions, 'new', new AbortController().signal);
  await new Promise(resolve => setImmediate(resolve));
  byId.new = {};
  for (const notify of listeners) notify();
  assert.equal((await current).sessionId, 'new');
  assert.deepEqual(retained, ['new']);
  assert.equal(listeners.size, 0);
});

test('project task cards are visible during a Worker turn and ignore old worker dispatches', () => {
  const { workerTaskDefinition } = projectChatViews();
  const location = { kind: 'step', turn: { turn: 1, status: 'open' } };
  const event = { seq: 5, ignorable: true, data: { taskId: 'fixture', workerName: 'Worker', prompt: 'Check', turn: 1 } };
  const match = workerTaskDefinition.match['plugin:workpai-worker/task'];
  assert.equal(match(event), null);
  event.data.direct = true;
  event.data.projectWorker = true;
  assert.equal(match(event).role, 'start');
  const node = workerTaskDefinition.buildViewNode({ start: { event, location }, state: event.data });
  assert.equal(node.location.kind,'session');
  assert.equal(node.anchorSeq,5);
});

test('restored task cards keep their original turn position when appended after newer conversation events', () => {
  const { workerTaskDefinition } = projectChatViews();
  const event = { seq: 200, ignorable: true, data: { taskId: 'fixture', workerName: 'Worker', prompt: 'Check',
    turn: 4, direct: true, projectWorker: true, anchorSeq: 80.2 } };
  const location = { kind: 'step', turn: { turn: 9, status: 'closed', end: { seq: 190 } } };

  const node = workerTaskDefinition.buildViewNode({ start: { event, location }, state: event.data });

  assert.equal(node.anchorSeq, 80.2);
});

test('the live clock follows a resumed process without requiring another user message', () => {
  const { hasCurrentTurn } = projectChatViews();
  function row(kind, status, time) {
    const turn = { status, start: { time } };
    const nodeStore = new Map([[kind, { kind, location: { turn } }]]);
    return { props: { nodeKey: kind, nodeStore } };
  }
  const previous = row('turn-process', 'closed', 100);
  const resumed = row('turn-process', 'open', 200);
  assert.equal(hasCurrentTurn([previous], 100), false);
  assert.equal(hasCurrentTurn([previous, resumed], 200), true);
  assert.equal(hasCurrentTurn([previous, resumed], 100), false);
  assert.equal(hasCurrentTurn([resumed], undefined), false);
  assert.equal(hasCurrentTurn([row('user', 'open', 300)], 300), true);
});

test('Worker read tracking follows startup, settings and bot availability without applying stale refreshes', async () => {
  assert.equal(projectChatViews().unattendedReminders.getSnapshot(), false);
  const { unattendedReminders } = projectChatViews(true);
  assert.equal(unattendedReminders.getSnapshot(), true);
  let request;
  let status;
  const window = { __ModuleLoader__: { load({ factory }) {
    ({ request } = factory(() => ({}))({ unattendedReminders }));
  } } };
  const client = readFileSync(new URL('./generated/client.wechat.js', import.meta.url), 'utf8');
  runInNewContext(client, {
    window, fetch: async () => Response.json(status),
  });
  status = { state: 'connected', enabled: true, unattended: false };
  await request('unattended');
  assert.equal(unattendedReminders.getSnapshot(), false);
  status = { state: 'connected', enabled: true, unattended: true };
  await request('status', undefined, AbortSignal.abort());
  assert.equal(unattendedReminders.getSnapshot(), false);
  await request('unattended');
  assert.equal(unattendedReminders.getSnapshot(), true);
  status = { state: 'connected', enabled: false, unattended: true };
  await request('status');
  assert.equal(unattendedReminders.getSnapshot(), false);
});

test('a read receipt identifies only the latest completed Worker response after a resume or steering', () => {
  const { completedProjectReply } = projectChatViews();
  const finalNode = { messageId: 'assistant:final' };
  const turn = { status: 'closed', end: { data: { reason: { kind: 'completed' } } },
    data: new Map([['turn-tail', { closing: { finalNode } }]]) };
  const nodeStore = new Map();
  function row(nodeKey, kind, data) {
    nodeStore.set(nodeKey, { kind, location: { turn }, data });
    return { props: { nodeStore, nodeKey } };
  }
  const rows = [row('control', 'turn-process'), row('previous', 'assistant-step', { finalNode: { messageId: 'other' } }),
    row('steered', 'steering'), row('answer', 'assistant-step', { finalNode }), row('tail', 'turn-tail')];
  assert.equal(completedProjectReply(rows).nodeKey, 'answer');
  assert.equal(completedProjectReply([rows[0], ...rows.slice(-2)]).messageId, finalNode.messageId);
  assert.equal(completedProjectReply([...rows, { key: 'running' }]), undefined);
  assert.equal(completedProjectReply(rows.slice(0, 3)), undefined);
  turn.end.data.reason.kind = 'error';
  assert.equal(completedProjectReply(rows), undefined);
});

test('only a foreground user gesture with the final reply visible acknowledges it, including very long replies',
  { skip: process.env.WORKPAI_TEST_EDGE !== '1', timeout: 15_000 }, async t => {
    const { observeProjectReply } = projectChatViews();
    const browser = await chromium.launch({ channel: 'msedge' });
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.clock.install();
    await page.setContent(`<div data-project-session="chat"><main data-conversation-scroll style="height:300px;overflow:auto">
      <div data-workpai-worker-turn data-chat-turn="1">
        <div data-chat-node-key="answer" data-chat-group-part="reasoning" style="height:500px">Process</div>
        <div data-chat-node-key="answer" data-chat-group-part="response" style="height:2000px">Answer</div>
      </div></main></div>`);
    await page.addScriptTag({ content: observeProjectReply.toString() });
    await page.evaluate(() => {
      window.receipts = [];
      window.fetch = async (url, options) => {
        window.receipts.push({ url, ...JSON.parse(options.body) });
        return { ok: true };
      };
      const read = new Map();
      window.openChat = () => window.observeProjectReply('chat', { nodeKey: 'answer', messageId: 'assistant:final' }, read);
      window.openChat();
    });
    const receipts = () => page.evaluate(() => window.receipts);
    await page.mouse.move(100, 100);
    await page.clock.runFor(200);
    assert.deepEqual(await receipts(), []);
    await page.locator('main').evaluate(element => { element.scrollTop = 1000; });
    await page.dispatchEvent('main', 'pointerdown');
    await page.clock.runFor(180_000);
    assert.deepEqual(await receipts(), []);
    await page.evaluate(() => Object.defineProperty(document, 'hidden', { value: true, configurable: true }));
    await page.mouse.move(140, 140);
    await page.clock.runFor(200);
    await page.evaluate(() => {
      delete document.hidden;
      document.hasFocus = () => false;
    });
    await page.keyboard.press('Shift');
    await page.clock.runFor(200);
    assert.deepEqual(await receipts(), []);
    await page.evaluate(() => { delete document.hasFocus; });
    await page.mouse.click(200, 200);
    await page.clock.runFor(200);
    await page.evaluate(() => window.openChat());
    await page.keyboard.press('Shift');
    await page.clock.runFor(200);
    assert.deepEqual(await receipts(), [{ url: '/api/workpai-wechat/unattended-read', conversationId: 'chat', messageId: 'assistant:final' }]);
  });

test('the first live clock belongs to the next Worker reply before its turn is recorded', () => {
  const { groupRouterTurnRows } = projectChatViews();
  const previousTurn = {
    kind: 'turn-process', location: { kind: 'step', turn: { turn: 1, status: 'closed', end: { data: { reason: { kind: 'completed' } } } } },
  };
  const history = React.createElement('div', { key: 'history', nodeKey: 'history',
    nodeStore: new Map([['history', previousTurn]]) });
  const clock = React.createElement('div', { key: 'running' });
  const [previous, waiting] = groupRouterTurnRows([history, clock], true);
  assert.deepEqual(Array.from(previous.props.children[0].props.children), [history]);
  assert.equal(previous.props['data-workpai-turn-completed'], true);
  assert.equal(waiting.props['data-workpai-worker-turn'], true);
  assert.equal(waiting.props['data-workpai-turn-completed'], undefined);
  assert.deepEqual(Array.from(waiting.props.children[0].props.children), [clock]);

  const holding = React.createElement('div', { key: 'running', holding: true });
  assert.equal(groupRouterTurnRows([history, holding], true)[1], holding);
  assert.equal(groupRouterTurnRows([clock])[0].props['data-workpai-worker-turn'], undefined);
  assert.equal(groupRouterTurnRows([history])[0].props['data-workpai-turn-completed'], true);
  previousTurn.location.turn.end.data.reason.kind = 'error';
  assert.equal(groupRouterTurnRows([history], true)[0].props['data-workpai-turn-completed'], undefined);
  assert.equal(groupRouterTurnRows([history])[0].props['data-workpai-turn-completed'], undefined);
});

test('accepted steering starts a new project bubble and moves the only clock, control and actions to the tail', () => {
  const { workerTaskDefinition, groupRouterTurnRows } = projectChatViews();
  const turn = { turn: 2, status: 'open' };
  const location = { kind: 'step', turn };
  const row = (kind, groupTree, data) => React.createElement('div', { key: kind, nodeKey: kind,
    nodeStore: new Map([[kind, { kind, groupTree, location, data }]]) });
  const control = row('turn-process', 'turn');
  const first = React.createElement('div', { key: 'first', groupKey: 'first' });
  const steering = row('steering', 'input');
  const extra = row('user', 'input');
  const second = React.createElement('div', { key: 'second', groupKey: 'second' });
  const reply = row('assistant-step', 'reply');
  const task = row(workerTaskDefinition.kind, 'turn', { projectWorker: true, turn: turn.turn });
  const clock = React.createElement('div', { key: 'running' });
  const rows = [control, first, steering, extra];
  const members = bubble => Array.from(bubble.props.children[0].props.children);
  const waiting = groupRouterTurnRows([...rows, clock], true);
  assert.equal(waiting.length, 4);
  assert.deepEqual(members(waiting[0]), [first]);
  assert.equal(waiting[1], steering);
  assert.equal(waiting[2], extra);
  assert.deepEqual(members(waiting[3]), [control, clock]);
  for (const running of [true, false]) {
    if (!running) Object.assign(turn, { status: 'closed', end: { data: { reason: { kind: 'completed' } } } });
    const actions = [];
    const status = running ? [clock] : [];
    const groups = groupRouterTurnRows([...rows, second, task, reply, ...status], true, id => actions.push(id));
    assert.equal(groups.length, 4);
    assert.deepEqual(actions, [2]);
    assert.deepEqual(members(groups[0]), [first]);
    assert.equal(groups[0].props['data-chat-turn'], undefined);
    assert.equal(groups[0].props.children[1], undefined);
    assert.deepEqual(members(groups[3]), [control, second, reply, ...status]);
    assert.equal(groups[3].props['data-chat-turn'], 2);
    assert.deepEqual(Array.from(groups[3].props.children[1]), [task]);
  }
});

test('a failed Worker turn shows the original input and tool steps, including after a continuation', () => {
  const { groupRouterTurnRows } = projectChatViews();
  const turn = { turn: 1, status: 'closed', end: { data: { reason: { kind: 'error' } } } };
  const followup = { turn: 2, status: 'closed', end: { data: { reason: { kind: 'completed' } } } };
  const nodeStore = new Map();
  function row(owner, kind, groupTree, text) {
    const key = owner.turn + ':' + kind;
    nodeStore.set(key, { kind, groupTree, location: { turn: owner } });
    return React.createElement(() => React.createElement('div', null, text), { key, nodeKey: key, nodeStore });
  }
  function steps(key, text) {
    function Group({ usePresentation }) {
      return usePresentation(policy => policy.stepGrouping === 'none') ? text : 'Process summary';
    }
    return React.createElement(Group, { key, groupKey: key, usePresentation: select => select({ stepGrouping: 'history' }) });
  }
  const failed = [row(turn, 'user', 'input', 'Check the report'), row(turn, 'turn-process', 'turn', 'Failed'),
    steps('read', 'Read report.txt'), row(turn, 'assistant-step', 'reply', 'Partial reply'),
    row(turn, 'turn-error', 'turn', 'Request failed')];
  const resumed = [row(followup, 'turn-process', 'turn', 'Done'), steps('write', 'Write result.txt'),
    row(followup, 'assistant-step', 'reply', 'Finished')];
  const render = (rows, direct = true) => renderToStaticMarkup(groupRouterTurnRows(rows, direct)).replace(/<[^>]+>/gu, ' ');
  for (const rows of [failed, [...failed, ...resumed]]) {
    const text = render(rows);
    assert.match(text, /Check the report.*Read report\.txt.*Partial reply.*Request failed/u);
    assert.equal(text.match(/Check the report/gu).length, 1);
    assert.doesNotMatch(text, /Write result\.txt/u);
  }
  assert.match(render([...failed, ...resumed]), /Process summary.*Finished/u);
  assert.match(render(failed, false), /Process summary/u);
});

test('only the last successful project bubble folds its own steps after steering', () => {
  const { groupRouterTurnRows } = projectChatViews();
  const turn = { turn: 1, status: 'closed', end: { data: { reason: { kind: 'completed' } } } };
  const spec = { answerStep: 3 };
  const process = { spec, turnClosed: true, hasInterleavedInput: true, hasExternalProcess: true, hasNonReplyProcess: true };
  const useChatNodeProcess = () => process;
  const nodeStore = new Map();
  function row(kind, groupTree, data) {
    nodeStore.set(kind, { kind, groupTree, location: { turn }, data });
    return React.createElement('div', { key: kind, nodeKey: kind, nodeStore, useChatNodeProcess });
  }
  const tools = key => React.createElement('div', { key, groupKey: key, nodeStore, useChatNodeProcess });
  const control = row('turn-process', 'turn', spec);
  const input = row('steering', 'input');
  const reply = row('assistant-step', 'reply', { step: 3 });
  const opening = [control, tools('Shanghai'), input];
  const members = bubble => bubble.props.children[0].props.children;
  const [first, , last] = groupRouterTurnRows([...opening, tools('Ningbo'), reply], true);
  assert.equal(members(first)[0].props.useChatNodeProcess(), process);
  for (const seat of members(last)) {
    const local = seat.props.useChatNodeProcess(seat.props.nodeKey);
    assert.equal(local.hasInterleavedInput, false);
    assert.equal(local.hasNonReplyProcess, true);
    assert.equal(local.spec, spec);
  }
  assert.equal(process.hasInterleavedInput, true);
  const plain = groupRouterTurnRows([...opening, reply], true).at(-1);
  assert.equal(members(plain)[0].props.useChatNodeProcess().hasExternalProcess, false);
  const marker = row('compaction', 'process', { kind: 'compaction-progress', status: 'ended' });
  nodeStore.get('compaction').id = 'workpai-auto-compact:1';
  const compacted = groupRouterTurnRows([...opening, marker, reply], true).at(-1);
  assert.deepEqual(members(compacted).map(seat => seat.key), ['turn-process', 'compaction', 'assistant-step']);
  assert.equal(members(compacted)[0].props.useChatNodeProcess().hasExternalProcess, true);
  assert.equal(members(compacted)[1].props.useChatNodeProcess().hasNonReplyProcess, true);
  const noAnswer = groupRouterTurnRows([...opening, tools('unfinished')], true).at(-1);
  assert.equal(members(noAnswer)[1].props.useChatNodeProcess(), process);
  turn.end.data.reason.kind = 'error';
  const failed = groupRouterTurnRows([...opening, tools('failed'), reply], true).at(-1);
  assert.equal(members(failed)[1].props.useChatNodeProcess(), process);
});

test('Marina task notifications align with the reply column when collapsed and expanded',
  { skip: process.env.WORKPAI_TEST_EDGE !== '1', timeout: 15_000 }, async t => {
    const browser = await chromium.launch({ channel: 'msedge' });
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent(`<main data-workpai-main-chat data-workpai-global-bubbles>
      <div data-conversation-scroll><div data-chat-flow><div data-slot="conversation.chat.flow">
        <div data-chat-flow-kind="turn-trigger"><div data-slot="conversation.chat.node">
          <section data-turn-trigger><button>收到任务消息</button>
            <div hidden style="overflow-wrap:anywhere">${'report'.repeat(70)}</div>
          </section>
        </div></div>
        <div class="workpai-router-turn"><div class="workpai-router-bubble">
          <div data-chat-flow-kind="assistant-step"><div data-slot="conversation.chat.node">
            <div>${'Marina reply '.repeat(30)}</div>
          </div></div>
        </div></div>
      </div></div></div>
    </main>`);
    await page.addStyleTag({ content: readFileSync(new URL('./chat.css', import.meta.url), 'utf8') });
    const edges = locator => locator.evaluate(el => {
      const { left, right } = el.getBoundingClientRect();
      return [left, right];
    });
    const card = page.locator('[data-turn-trigger]');
    for (const width of [720, 360]) {
      await page.setViewportSize({ width, height: 800 });
      for (const expanded of [false, true]) {
        await card.locator('div').evaluate((el, open) => { el.hidden = !open; }, expanded);
        assert.deepEqual(await edges(card), await edges(page.locator('.workpai-router-bubble')));
      }
    }
  });

test('chat avatars flank the message column inside the DSH conversation frame',
  { skip: process.env.WORKPAI_TEST_EDGE !== '1', timeout: 15_000 }, async t => {
    const browser = await chromium.launch({ channel: 'msedge' });
    t.after(() => browser.close());
    const page = await browser.newPage();
    const user = `<div data-chat-flow-kind="user"><div data-slot="conversation.chat.node">
      <div class="user-row"><div data-slot-factory="conversation.chat.user.content" style="display:contents">
        <div class="user-stack"><div data-message-bubble>Hello</div></div>
      </div></div>
    </div></div>`;
    const frame = marina => `<main ${marina ? 'data-workpai-main-chat data-workpai-global-bubbles' : 'data-workpai-direct-chat'}>
      <div data-slot-children="conversation.hero.frame" style="display:contents">
        <div data-conversation-scroll><div data-chat-flow><div data-slot="conversation.chat.flow">
          ${user}
          <div class="workpai-router-turn" ${marina ? '' : 'data-workpai-worker-turn'}>
            <div class="workpai-router-bubble"><div data-chat-running data-holding>1s</div></div>
          </div>
          <aside data-native-worker-session><div data-conversation-scroll><div data-chat-flow>${user}</div></div></aside>
        </div></div></div>
      </div>
    </main>`;
    await page.setContent(frame(false) + frame(true));
    await page.addStyleTag({ content: readFileSync(new URL('./chat.css', import.meta.url), 'utf8') });
    const avatar = (row, pseudo) => row.evaluate((el, pseudo) => {
      const style = getComputedStyle(el, pseudo);
      return { size: [style.width, style.height], content: style.content, image: style.backgroundImage,
        inset: pseudo === '::before' ? style.insetInlineStart : style.insetInlineEnd,
        padding: getComputedStyle(el).paddingInline };
    }, pseudo);
    for (const chat of await page.locator('main').all()) {
      const turn = chat.locator('.workpai-router-turn');
      const sender = await avatar(chat.locator('.user-row').first(), '::after');
      assert.equal(sender.content, '"我"');
      assert.deepEqual(sender.size, ['32px', '32px']);
      assert.equal(sender.inset, '0px');
      assert.equal(sender.padding, '42px');
      assert.equal(await chat.locator('.user-stack').first().evaluate(el => getComputedStyle(el).maxWidth), '100%');
      assert.equal((await avatar(turn, '::before')).content, 'none');
      await chat.locator('[data-chat-running]').evaluate(el => el.removeAttribute('data-holding'));
      const waiting = await avatar(turn, '::before');
      assert.match(waiting.image, /workpai-logo/u);
      assert.deepEqual(waiting.size, sender.size);
      assert.equal(waiting.inset, '0px');
      assert.equal(waiting.padding, sender.padding);
      await chat.locator('.workpai-router-bubble').evaluate(el => {
        el.innerHTML = `<div data-chat-flow-kind="assistant-step"><div data-slot="conversation.chat.node">
          <div class="assistant-row"><div><p>Reply</p></div></div>
        </div></div>`;
      });
      assert.deepEqual(await avatar(turn, '::before'), waiting);
      assert.equal((await avatar(turn.locator('.assistant-row'), '::before')).content, 'none');
      const embedded = await avatar(chat.locator('aside .user-row'), '::after');
      assert.equal(embedded.content, 'none');
      assert.equal(embedded.padding, '0px');
    }
    const userRow = page.locator('.user-row').first();
    await page.evaluate(() => { document.documentElement.lang = 'en'; });
    assert.equal((await avatar(userRow, '::after')).content, '"Me"');
    await page.evaluate(() => {
      document.documentElement.style.setProperty('--workpai-user-avatar', 'url("/profile.png")');
      document.documentElement.style.setProperty('--workpai-user-avatar-text', "''");
    });
    const profile = await avatar(userRow, '::after');
    assert.equal(profile.content, '""');
    assert.match(profile.image, /profile\.png/u);
    assert.deepEqual(profile.size, ['32px', '32px']);
  });

test('long failed replies leave the prompt, initial work and error visible together at the end of the chat',
  { skip: process.env.WORKPAI_TEST_EDGE !== '1', timeout: 15_000 }, async t => {
    const { groupRouterTurnRows } = projectChatViews();
    const browser = await chromium.launch({ channel: 'msedge' });
    t.after(() => browser.close());
    const page = await browser.newPage();
    const turn = { turn: 1, status: 'closed', end: { data: { reason: { kind: 'error' } } } };
    function row(kind, groupTree, content) {
      const node = { kind, groupTree, location: { turn } };
      const seat = () => React.createElement('div', { 'data-chat-flow-kind': kind }, content);
      return React.createElement(seat, { key: kind, nodeKey: kind, nodeStore: new Map([[kind, node]]) });
    }
    const rows = [row('user', 'input', 'Find this file'), row('turn-process', 'turn', 'Failed'),
      row('tool-call', 'process', 'Read file'), row('assistant-step', 'reply',
        React.createElement('div', { style: { paddingTop: 3200 } }, React.createElement('span', null, 'Reply end'))),
      row('turn-error', 'turn', 'Network error')];
    const render = () => renderToStaticMarkup(groupRouterTurnRows(rows, true));
    await page.setContent(`<main data-workpai-direct-chat><div data-conversation-scroll>
      <section data-chat-flow>${render()}</section><footer>Composer</footer>
    </div></main>`);
    await page.addStyleTag({ content: readFileSync(new URL('./chat.css', import.meta.url), 'utf8') });
    await page.addStyleTag({ content: `
      [data-conversation-scroll] { height: var(--dsh-conversation-viewport-height); overflow: auto;
        --dsh-conversation-viewport-height: calc(100dvh - 124px); --dsh-composer-height: 120px; }
      [data-chat-flow] { --dsh-conversation-viewport-height: initial; --dsh-composer-height: initial;
        padding-top: 800px; line-height: 26px; }
      [data-chat-flow-kind=user] { height: 80px; }
      [data-chat-flow-kind=turn-error] { height: 88px; }
      footer { height: var(--dsh-composer-height); }
    ` });
    const chat = page.locator('[data-conversation-scroll]');
    for (const [width, height] of [[1240, 820], [680, 640]]) {
      await page.setViewportSize({ width, height });
      await chat.evaluate(el => { el.scrollTop = el.scrollHeight; });
      const top = (await chat.boundingBox()).y;
      const bottom = (await page.locator('footer').boundingBox()).y;
      for (const text of ['Find this file', 'Read file', 'Network error']) {
        const box = await page.getByText(text, { exact: true }).boundingBox();
        assert.ok(box.y >= top && box.y + box.height <= bottom, text + ' must remain in view');
      }
    }
    const bubble = chat.locator('.workpai-router-bubble');
    await bubble.evaluate(el => { el.scrollTop = el.scrollHeight; });
    const end = await page.getByText('Reply end').boundingBox();
    const box = await bubble.boundingBox();
    assert.ok(end.y >= box.y && end.y + end.height <= box.y + box.height);
    turn.end.data.reason.kind = 'completed';
    await chat.locator('section').evaluate((el, html) => { el.innerHTML = html; }, render());
    assert.ok((await bubble.boundingBox()).height > 3200);
  });

test('the final steered reply reveals elapsed time on hover while a manually opened reply stays expanded',
  { skip: process.env.WORKPAI_TEST_EDGE !== '1', timeout: 15_000 }, async t => {
    const { groupRouterTurnRows } = projectChatViews();
    const browser = await chromium.launch({ channel: 'msedge' });
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.addStyleTag({ content: readFileSync(new URL('./chat.css', import.meta.url), 'utf8') });
    const turn = { turn: 1, status: 'closed', end: { data: { reason: { kind: 'completed' } } } };
    function row(kind, groupTree, content) {
      const node = { kind, groupTree, location: { turn } };
      const seat = () => React.createElement('div', { 'data-chat-flow-kind': kind }, content);
      return React.createElement(seat, { key: kind, nodeKey: kind, nodeStore: new Map([[kind, node]]) });
    }
    const render = (steered, disabled = false) => {
      const button = React.createElement('button', { 'data-turn-process': 1, 'data-open': true, disabled }, '25 s');
      const rows = [row('turn-process', 'turn', button)];
      if (steered) rows.push(row('tool', 'process', 'Shanghai'), row('steering', 'input', 'Ningbo'));
      rows.push(row('next-tool', 'process', React.createElement('button', null, 'Tool details')));
      rows.push(row('assistant-step', 'reply', 'Ningbo weather'));
      return renderToStaticMarkup(groupRouterTurnRows(rows, true));
    };
    const replies = render(true, true) + render(true) + render(false);
    await page.locator('body').evaluate((body, html) => { body.innerHTML = html; }, replies);
    const titles = page.locator('[data-chat-flow-kind="turn-process"]');
    const clipped = () => titles.evaluateAll(rows => rows.map(row => getComputedStyle(row).clipPath !== 'none'));
    assert.deepEqual(await clipped(), [true, false, false]);
    await page.getByText('Ningbo weather').first().hover();
    assert.deepEqual(await clipped(), [false, false, false]);
    await page.mouse.move(0, 0);
    assert.deepEqual(await clipped(), [true, false, false]);
    await page.keyboard.press('Tab');
    assert.deepEqual(await clipped(), [false, false, false]);
  });

test('a Worker task stays below its reply and the running clock stays inside the same bubble', () => {
  const { workerTaskDefinition, groupRouterTurnRows } = projectChatViews();
  function flowRow(key, node) {
    return React.createElement('div', { key, nodeKey: key, nodeStore: new Map([[key, node]]) });
  }
  const kind = 'turn-process';
  const worker = (turn, status) => ({ kind, groupTree: 'process', data: { worker: true },
    location: { kind: 'step', turn: { turn, status } } });
  const taskRow = turn => flowRow(`task-${turn}`, {
    kind: workerTaskDefinition.kind, groupTree: 'turn', location: { kind: 'session' }, data: { turn, projectWorker: true },
  });
  const history = flowRow('history', worker(1, 'closed'));
  const active = worker(2, 'open');
  const current = flowRow('current', active);
  const reply = flowRow('reply', { kind: 'assistant-step', groupTree: 'reply', location: active.location });
  const tools = React.createElement('div', { key: 'tools', groupKey: 'tool-group' });
  const clock = React.createElement('div', { key: 'running' });
  const queuedInput = React.createElement('div', { key: 'queued-input' });
  const olderTask = taskRow(1);
  const task = taskRow(2);
  const replyActions = React.createElement('div', { key: 'reply-actions' });
  const [historyGroup, workerGroup, inputRow, ...rest] = groupRouterTurnRows([
    history, olderTask, current, task, tools, reply, queuedInput, clock,
  ], true, turn => turn === 2 ? replyActions : null);
  assert.equal(inputRow, queuedInput);
  assert.equal(rest.length, 0);
  const [historyBubble, historyTasks] = historyGroup.props.children;
  assert.deepEqual(Array.from(historyTasks), [olderTask]);
  assert.deepEqual(Array.from(historyBubble.props.children), [history]);
  const [workerBubble, workerTasks, workerActions] = workerGroup.props.children;
  assert.deepEqual(Array.from(workerTasks), [task]);
  assert.deepEqual(Array.from(workerBubble.props.children), [current, tools, reply, clock]);
  assert.equal(workerActions, replyActions);
  const [completedGroup] = groupRouterTurnRows([current, reply, task], true);
  const [completedBubble, completedTasks] = completedGroup.props.children;
  assert.deepEqual(Array.from(completedTasks), [task]);
  assert.deepEqual(Array.from(completedBubble.props.children), [current, reply]);
  assert.equal(groupRouterTurnRows([task])[0], task);
});
