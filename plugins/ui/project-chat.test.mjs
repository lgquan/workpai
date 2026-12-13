import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import * as React from 'react';

function projectChatViews() {
  const client = readFileSync(new URL('./client.js', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const registration = "    return {\n      inject: ['slots', 'uiConversation'";
  assert.ok(client.includes(registration));
  const window = {
    __ModuleLoader__: {
      load({ factory }) {
        factory(name => name === 'react' ? React : new Proxy({}, {
          get: (_target, key) => key === 'MarkdownText' ? ({ text }) => text : () => null,
        }));
      },
    },
  };
  runInNewContext(client.replace(registration,
    `    window.views = { workerTaskDefinition, groupRouterTurnRows };\n${registration}`),
  { window });
  return window.views;
}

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
