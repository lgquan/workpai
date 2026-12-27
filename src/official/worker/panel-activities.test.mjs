import assert from 'node:assert/strict';
import { test } from 'node:test';
import { panelActivities, workerPanelActivitiesProjection } from '../generated/worker/panel-activities.js';

const start = '2026-12-01T10:00:00.000Z';
const end = '2026-12-01T10:00:05.000Z';
const next = '2026-12-01T10:01:00.000Z';
const serviceEnd = '2026-12-01T10:01:01.000Z';
const task = { id: 'parent', createdAt: start, status: 'running' };
const agent = { id: 'row-1', agentId: 'agent', runId: 'one', label: 'Review', at: start, state: 'running' };
const job = { taskId: 'agent', runId: 'one', status: 'running', taskType: 'local_agent', startedAt: start, updatedAt: start };

test('panel uses stable Worker rows, matches agents by run or unambiguous tool, and keeps independent runs', () => {
  const nested = { ...agent, id: 'row-2', agentId: 'child', parentId: 'agent', runId: undefined, toolUseId: 'read',
    state: 'completed', finishedAt: end, lastTool: 'Read', toolCount: 2, summary: 'OK' };
  const source = { ...task, subagents: [agent, nested], backgroundTasks: [
    job, { ...job, runId: 'two', toolUseId: 'read' }, { ...job, runId: 'three' }, { ...job, runId: 'four' },
  ] };
  const rows = panelActivities([source]);
  assert.equal(rows.length, 4);
  assert.equal(new Set(rows.map(row => row.id)).size, 4);
  assert.deepEqual(rows.filter(row => row.kind === 'subagent').map(row => row.id), ['row-1', 'row-2']);
  const child = rows.find(row => row.id === 'row-2');
  assert.equal(child.parentLabel, 'Review');
  assert.equal(child.toolCount, 2);
  assert.equal(child.tool, 'Read');
  assert.equal(child.summary, 'OK');
  assert.equal(child.time, Date.parse(end));
  assert.equal(workerPanelActivitiesProjection.wire.summary, false);
  assert.deepEqual(workerPanelActivitiesProjection.stateSchema.parse(rows), rows);
  const linked = { ...source, subagents: [agent, { ...nested, runId: 'two' }] };
  assert.deepEqual(panelActivities([linked]), rows);
  assert.equal(panelActivities([{ ...linked, backgroundTasks: [{ ...job, runId: 'unknown', toolUseId: 'read' }] }]).length, 3);
});

test('active services survive new turns, settle in that turn, then disappear on the following turn', () => {
  const service = { ...job, taskType: 'local_service', status: 'ready', address: '127.0.0.1:8123' };
  const previous = { ...task, status: 'completed', backgroundTasks: [service], subagents: [{ ...agent, state: 'completed', finishedAt: end }] };
  const current = { ...task, id: 'later', createdAt: next };
  const results = panelActivities([previous, current]);
  assert.equal(results.length, 1);
  assert.equal(results[0].address, service.address);
  assert.equal(results[0].time, null);
  service.status = 'stopped';
  service.updatedAt = serviceEnd;
  assert.equal(panelActivities([previous, current])[0].state, 'stopped');
  assert.equal(panelActivities([previous, current, { ...current, id: 'third', createdAt: '2026-12-01T10:02:00.000Z' }]).length, 0);
});

test('each panel keeps only five recent results plus live rows and never copies full command arguments or outputs', () => {
  const subagents = Array.from({ length: 8 }, (_, i) => ({ ...agent, id: 'row-' + i, agentId: 'agent-' + i,
    state: 'completed', finishedAt: new Date(Date.parse(end) + i * 100).toISOString() }));
  const source = { ...task, subagents: [...subagents, { ...agent, id: 'live' }], backgroundTasks: [
    { ...job, taskType: 'local_bash', toolUseId: 'shell' }, { ...job, runId: 'no-title', taskType: 'local_workflow' },
  ], activity: [{ id: 'shell', tool: 'Bash', displayArgs: { command: 'npm run dev --private=hidden', extra: 'private' }, resultPreview: 'secret' }] };
  const rows = panelActivities([source]);
  assert.equal(rows.length, 8);
  assert.deepEqual(rows.filter(row => row.state === 'completed').map(row => row.id), ['row-7', 'row-6', 'row-5', 'row-4', 'row-3']);
  assert.equal(rows.find(row => row.kind === 'local_bash').label, 'npm run dev');
  assert.doesNotMatch(JSON.stringify(rows), /secret|private|hidden|displayArgs/u);
  assert.deepEqual(panelActivities([]), []);
  const stale = panelActivities([{ ...task, status: 'failed', subagents: [agent], backgroundTasks: [{ ...job, taskType: 'local_bash' }] }]);
  assert.deepEqual(stale.map(row => row.state), ['interrupted', 'interrupted']);
});
