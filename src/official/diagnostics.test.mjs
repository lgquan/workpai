import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unzipSync, strFromU8 } from 'fflate';
import { test } from 'node:test';
import { connectCordisLogger, createDiagnostics } from './diagnostics.mjs';

test('diagnostic logs keep allowlisted metadata and export the selected time and categories', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workpai-diagnostics-'));
  let time = Date.parse('2026-12-08T12:00:00.000Z');
  const errors = [];
  const diagnostics = createDiagnostics(root, 'host', { pid: 1234, now: () => time,
    log: { error: (...args) => errors.push(args) } });
  t.after(async () => { await diagnostics.close(); await rm(root, { recursive: true, force: true }); });

  await diagnostics.write('info', 'memory.batch.started', {
    category: 'feature', operationId: 'operation-1', sessionId: 'session-1', workspaceId: 'workspace-1',
    turnCount: 10, prompt: 'sensitive user text', apiKey: 'secret',
  });
  time += 60_000;
  await diagnostics.write('error', 'memory.batch.failed', {
    category: 'error', operationId: 'operation-1', sessionId: 'session-1',
    errorCode: 'OUTPUT_JSON', errorCategory: 'model_output', stage: 'output_validation',
  });

  const dir = join(root, 'logs');
  const [filename] = await readdir(dir);
  const path = join(dir, filename);
  // The export prefilter also checks filesystem timestamps.
  await utimes(path, new Date(time), new Date(time));
  const saved = await readFile(path, 'utf8');
  assert.equal(saved.includes('sensitive user text'), false);
  assert.equal(saved.includes('secret'), false);
  assert.match(saved, /"operationId":"operation-1"/u);

  const summaryRequest = new Request('http://local/api/workpai-diagnostics/summary', {
    method: 'POST', headers: { 'x-workpai-diagnostics': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ range: 'all', categories: ['error'] }),
  });
  const summary = await (await diagnostics.handleRequest(summaryRequest)).json();
  assert.equal(summary.eventCount, 1);
  assert.equal(summary.counts.error, 1);
  assert.equal(summary.counts.feature, 0);

  const exportRequest = new Request('http://local/api/workpai-diagnostics/export', {
    method: 'POST', headers: { 'x-workpai-diagnostics': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ range: 'all', categories: ['error'] }),
  });
  const response = await diagnostics.handleRequest(exportRequest);
  assert.equal(response.headers.get('content-disposition'), 'attachment; filename="workpai-diagnostics-20261208.zip"');
  const archive = unzipSync(new Uint8Array(await response.arrayBuffer()));
  const exported = strFromU8(archive['logs/events.jsonl']);
  assert.match(exported, /memory\.batch\.failed/u);
  assert.equal(exported.includes('memory.batch.started'), false);
  assert.equal(exported.includes('sensitive user text'), false);
  assert.deepEqual(errors, []);
});

test('diagnostic endpoints reject cross-site requests and invalid time ranges', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workpai-diagnostics-security-'));
  const diagnostics = createDiagnostics(root, 'host', { log: { error() {} } });
  t.after(async () => { await diagnostics.close(); await rm(root, { recursive: true, force: true }); });

  const denied = await diagnostics.handleRequest(new Request('http://local/api/workpai-diagnostics/summary', {
    method: 'POST', headers: { 'x-workpai-diagnostics': '1', 'sec-fetch-site': 'cross-site', 'content-type': 'application/json' },
    body: JSON.stringify({ range: '24h' }),
  }));
  assert.equal(denied.status, 403);
  const invalid = await diagnostics.handleRequest(new Request('http://local/api/workpai-diagnostics/summary', {
    method: 'POST', headers: { 'x-workpai-diagnostics': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ range: 'custom', categories: ['error'] }),
  }));
  assert.equal(invalid.status, 400);
});

test('Cordis logger integration retains module and error metadata without saving log messages', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workpai-diagnostics-cordis-'));
  const diagnostics = createDiagnostics(root, 'host', { pid: 7788, log: { error() {} } });
  let exporter;
  const ctx = { logger: { exporter(value) { exporter = value; return () => { exporter = undefined; }; } } };
  const dispose = connectCordisLogger(ctx, diagnostics);
  t.after(async () => { dispose(); await diagnostics.close(); await rm(root, { recursive: true, force: true }); });

  const failure = Object.assign(new Error('contains a private prompt'), { code: 'ECONNRESET' });
  exporter.export({ type: 'warn', name: 'workspace-memory', sn: 8, args: ['private prompt content', failure] });
  await diagnostics.flush();
  const [filename] = await readdir(join(root, 'logs'));
  const stored = await readFile(join(root, 'logs', filename), 'utf8');
  assert.match(stored, /"loggerName":"workspace-memory"/u);
  assert.match(stored, /"errorCode":"ECONNRESET"/u);
  assert.equal(stored.includes('private prompt'), false);
});

test('diagnostic export includes selected session content only after a separate preview request', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workpai-diagnostics-session-'));
  const diagnostics = createDiagnostics(root, 'host', { pid: 7790, log: { error() {} } });
  t.after(async () => { await diagnostics.close(); await rm(root, { recursive: true, force: true }); });
  await diagnostics.write('info', 'worker.turn.completed', { category: 'feature', sessionId: 'session-1' });
  const selection = { range: 'all', categories: ['app', 'feature', 'model', 'error'],
    sessionIds: ['session-1'], includeConversation: true, includeTools: true };
  const readSession = async () => [
    { id: 'user:1', timestamp: '2026-12-08T12:00:00.000Z', role: 'user', text: '请检查这段错误。' },
    { id: 'tool:1', timestamp: '2026-12-08T12:00:01.000Z', role: 'tool', tool: 'Read', text: '工具返回摘要。' },
  ];
  const preview = await diagnostics.handleRequest(new Request('http://local/api/workpai-diagnostics/preview', {
    method: 'POST', headers: { 'x-workpai-diagnostics': '1', 'content-type': 'application/json' },
    body: JSON.stringify(selection),
  }), { readSession });
  assert.equal(preview.status, 200);
  assert.equal((await preview.json()).rows.length, 2);

  const response = await diagnostics.handleRequest(new Request('http://local/api/workpai-diagnostics/export', {
    method: 'POST', headers: { 'x-workpai-diagnostics': '1', 'content-type': 'application/json' },
    body: JSON.stringify(selection),
  }), { readSession });
  const files = unzipSync(new Uint8Array(await response.arrayBuffer()));
  assert.ok(files['sessions/session-1.jsonl']);
  assert.match(strFromU8(files['sessions/session-1.jsonl']), /工具返回摘要/u);
});
