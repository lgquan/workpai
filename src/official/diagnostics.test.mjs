import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { mkdtemp, readFile, readdir, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unzipSync, strFromU8 } from 'fflate';
import { test } from 'node:test';
import { connectCordisLogger, connectDesktopDiagnostics, createDiagnostics } from './diagnostics.mjs';
import { recordDesktopEvent } from './marina-control.mjs';

test('disabled desktop tracing still logs fixed rejection codes until the host stops', () => {
  const events = [];
  const stop = connectDesktopDiagnostics({ write: (...args) => events.push(args) }, false);
  const trace = channel('workpai.marina.desktop');
  try {
    trace.publish({ event: 'capture', frame: randomUUID(), at: 8.2 });
    trace.publish({ event: 'usage', input: 500, output: 24 });
    recordDesktopEvent('request', { requestId: randomUUID() });
    recordDesktopEvent('model-error', { reason: 'selection' });
    trace.publish({ event: 'parse', kind: 'invalid-json' });
    trace.publish({ event: 'decision', kind: 'click', frame: 'private' });
    trace.publish({ event: 'result', kind: 'click', status: 'sent' });
    trace.publish({ event: 'result', kind: 'click', status: 'foreground', message: 'private', x: 80 });
    trace.publish({ event: 'reject', kind: 'next', status: 'click-mismatch', utterance: 'private' });
    trace.publish({ event: 'reject', kind: 'clickText', status: 'unmatched', text: 'private' });
    trace.publish({ event: 'reject', kind: 'clickAt', status: 'missing-frame', x: 40, y: 90 });
    trace.publish({ event: 'result', kind: 'private', status: 'private' });
  } finally {
    stop();
  }
  trace.publish({ event: 'result', kind: 'click', status: 'foreground' });
  assert.deepEqual(events, [
    ['info', 'app.marina.desktop.blocked', { category: 'feature', stage: 'click', outcome: 'foreground' }],
    ['info', 'app.marina.desktop.blocked', { category: 'feature', stage: 'next', outcome: 'click-mismatch' }],
    ['info', 'app.marina.desktop.blocked', { category: 'feature', stage: 'clickText', outcome: 'unmatched' }],
    ['info', 'app.marina.desktop.blocked', { category: 'feature', stage: 'clickAt', outcome: 'missing-frame' }],
  ]);
});

test('desktop evidence and disposition share identifiers but do not expose model contents', () => {
  const rows = [];
  const stop = connectDesktopDiagnostics({ write: (_, __, row) => rows.push(row) }, true);
  const proposalId = randomUUID();
  try {
    recordDesktopEvent('evidence', { proposalId, status: 'detail', observation: 2 });
    recordDesktopEvent('proposal', { proposalId, previous: 'absent', prerequisite: 'independent' });
    recordDesktopEvent('resolution', { proposalId, status: 'dependency', misses: 1, priorStep: 1 });
    recordDesktopEvent('resolution', { proposalId: 'private-title', status: 'private-value',
      previous: 'private-message', prerequisite: 'private-target' });
    recordDesktopEvent('blocked', { proposalId, reason: 'invalid-control' });
    recordDesktopEvent('receipt', { proposalId, dispatchedAt: 31.2, completedAt: 34.6,
      response: { arrived: true, localChanged: false, remoteChanged: true, firstChangeMs: 75, private: 'private-content' } });
  } finally {
    stop();
  }
  assert.deepEqual(rows.slice(0, 3).map(row => row.proposalId), [proposalId, proposalId, proposalId]);
  assert.equal(rows[0].outcome, 'detail');
  assert.equal(rows[1].prerequisite, 'independent');
  assert.equal(rows[1].previous, 'absent');
  assert.equal(rows[2].outcome, 'dependency');
  assert.equal(rows[2].misses, 1);
  assert.equal(rows[4].outcome, 'invalid-control');
  assert.deepEqual(
    [rows[5].nativeDispatchMs, rows[5].nativeCompleteMs, rows[5].pointerArrived, rows[5].localChanged,
      rows[5].remoteChanged, rows[5].firstChangeMs, rows[5].response],
    [31, 35, 1, 0, 1, 75, undefined],
  );
  assert.doesNotMatch(JSON.stringify(rows), /private-/);
});

test('desktop trace links predicted actions to their parent and limits UIA, memory and scheduling metadata', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workpai-desktop-predictions-'));
  const diagnostics = createDiagnostics(root, 'host');
  t.after(async () => { await diagnostics.close(); await rm(root, { recursive: true, force: true }); });
  const stop = connectDesktopDiagnostics(diagnostics, true);
  const trace = channel('workpai.marina.desktop');
  const proposalId = randomUUID(), parentProposalId = randomUUID();
  const hidden = { name: 'private value', text: 'private task', method: 'private method', condition: 'private condition',
    identities: ['private identity'], facts: [{ value: 'private content' }], url: 'private url' };
  const cases = {
    prediction: ['proposed', 'eligible', 'derived', 'discarded', 'fallback'],
    coverage: ['structured', 'ambiguous', 'incomplete', 'canvas', 'unknown', 'changed'],
    locate: ['structured', 'visual', 'fused', 'ambiguous', 'marker', 'native'],
    blackboard: ['partial', 'complete'],
    experience: ['learned', 'suggested', 'adopted', 'rejected', 'invalidated'],
    'goal-wait': ['wait', 'resume', 'cancelled'],
  };
  const stages = Object.entries(cases).flatMap(([event, statuses]) => statuses.map(status => [event, status]));
  const patterns = ['expand', 'collapse', 'select', 'toggle', 'invoke', 'setValue'];
  try {
    for (const [event, status] of stages) trace.publish({ event, status, ...hidden });
    recordDesktopEvent('prediction', { status: 'discarded', reason: 'identity', step: 7,
      proposalId, parentProposalId, sequenceIndex: 2, samples: 8, targets: 3, ...hidden });
    recordDesktopEvent('prediction', { status: 'discarded', reason: 'focus', ...hidden });
    for (const kind of ['tree', 'hit-test']) {
      recordDesktopEvent('uia', { kind, status: 'available', controls: 25, visited: 140,
        truncated: kind === 'tree', duration: 7.8, ...hidden });
    }
    for (const native of patterns) recordDesktopEvent('uia', { native, status: 'accepted', ...hidden });
    trace.publish({ event: 'uia', status: 'private status', native: 'private operation', kind: 'private query',
      parentProposalId: 'prefix:' + parentProposalId, sequenceIndex: -1, reason: 'private error',
      truncated: 'yes', visited: 1.2, ...hidden });
    await diagnostics.write('info', 'app.marina.desktop.trace', { category: 'feature', stage: 'prediction',
      native: 'private action', reason: 'private error', uiaKind: 'private value', parentProposalId: 'private id' });
  } finally {
    stop();
  }
  await diagnostics.flush();
  const [filename] = await readdir(join(root, 'logs'));
  const saved = await readFile(join(root, 'logs', filename), 'utf8');
  assert.doesNotMatch(saved, /private|prefix:/u);
  const rows = saved.trim().split('\n').map(JSON.parse);
  assert.deepEqual(rows.slice(0, stages.length).map(row => [row.stage, row.outcome]), stages);
  const [child, focus, tree, hit, ...rest] = rows.slice(stages.length);
  assert.equal(focus.reason, 'focus');
  assert.deepEqual([child.proposalId, child.parentProposalId, child.sequenceIndex, child.reason, child.attempt,
    child.samples, child.targetCount], [proposalId, parentProposalId, 2, 'identity', 7, 8, 3]);
  assert.deepEqual([tree.uiaKind, tree.controlCount, tree.visited, tree.truncated, tree.durationMs],
    ['tree', 25, 140, 1, 8]);
  assert.equal(hit.uiaKind, 'hit-test');
  assert.equal(hit.truncated, 0);
  assert.deepEqual(rest.slice(0, patterns.length).map(row => row.native), patterns);
  for (const invalid of rest.slice(patterns.length)) {
    assert.deepEqual(Object.keys(invalid).sort(), ['category', 'component', 'event', 'level', 'stage', 'timestamp']);
  }
});

test('desktop routing traces retain only safe UIA, semantic and planner metadata in files and exports', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workpai-desktop-route-'));
  const diagnostics = createDiagnostics(root, 'host');
  t.after(async () => { await diagnostics.close(); await rm(root, { recursive: true, force: true }); });
  const stop = connectDesktopDiagnostics(diagnostics, true);
  const requestId = randomUUID();
  const sensitive = {
    url: 'https://private-address', apiKey: 'private-key', headers: { Authorization: 'Bearer private-key' },
    instruction: 'private-text', target: 'private-target', reasoning_content: 'private-thought',
    frame: 'private-frame', data: 'private-screen', coordinates: [345, 678], text: 'private-output',
  };
  try {
    recordDesktopEvent('locate', { source: 'uia', status: 'miss', duration: 4.6, ...sensitive });
    recordDesktopEvent('early', { source: 'deepseek', ...sensitive });
    recordDesktopEvent('request', { source: 'deepseek', kind: 'decision', requestId, ...sensitive });
    recordDesktopEvent('first', { source: 'deepseek', requestId, status: 200, elapsed: 281.2, ...sensitive });
    recordDesktopEvent('response', {
      source: 'deepseek', requestId, status: 200, elapsed: 711.9, kind: 'click', inputTokens: 1047, outputTokens: 120,
      imageTokens: 578, imageCount: 2, cachedInputTokens: 256, reasoningTokens: 64, ...sensitive,
      timing: { encodeMs: 5.8, frameAgeMs: 10, firstContentMs: 281.2, validatedMs: 710, imageBytes: 21000,
        requestBytes: 32500, streamed: 1, quotaWaitMs: 0, ...sensitive },
    });
    recordDesktopEvent('receipt', { source: 'deepseek', status: 'dispatched', ...sensitive });
    recordDesktopEvent('model-error', { source: 'deepseek', status: 429, reason: 'unavailable', ...sensitive });
    const source = 'configured:' + '1'.repeat(64);
    recordDesktopEvent('request', { source, ...sensitive });
    recordDesktopEvent('response', { source, kind: 'message', requested: 'low', effort: 'medium', cachedInputTokens: 0, ...sensitive });
    recordDesktopEvent('model-error', { source, reason: 'selection', ...sensitive });
    recordDesktopEvent('request', { source, model: 'private-model', kind: 'audit', ...sensitive });
    recordDesktopEvent('uia', { source: 'uia', status: 'available', controls: 13, ...sensitive });
    channel('workpai.marina.desktop').publish({
      event: 'locate', status: 123456, source: 'private-source', reason: 'private-reason',
      request: 'private-id', duration: -0.2, input: 'private-count', cachedInput: 'private-count', reasoning: 'private-thought',
      timing: { encodeMs: -1, firstContentMs: Number.NaN, requestBytes: 'private-count', imageBytes: -2 }, ...sensitive,
    });
  } finally {
    stop();
  }
  await diagnostics.flush();
  const [filename] = await readdir(join(root, 'logs'));
  const saved = await readFile(join(root, 'logs', filename), 'utf8');
  const rows = saved.trim().split('\n').map(JSON.parse);
  assert.doesNotMatch(saved, /private-|Authorization|coordinates/u);
  const invalid = rows.pop();
  assert.deepEqual(Object.keys(invalid).sort(), ['category', 'component', 'event', 'level', 'stage', 'timestamp']);
  assert.deepEqual(rows.map(row => [row.stage, row.modelProvider, row.outcome]), [
    ['locate', 'uia', 'miss'], ['early', 'deepseek', undefined], ['request', 'deepseek', 'decision'],
    ['first', 'deepseek', undefined], ['response', 'deepseek', 'click'],
    ['receipt', 'deepseek', 'dispatched'], ['model-error', 'deepseek', 'unavailable'],
    ['request', 'configured', undefined], ['response', 'configured', 'message'], ['model-error', 'configured', 'selection'],
    ['request', 'configured', 'audit'],
    ['uia', 'uia', 'available'],
  ]);
  assert.equal(rows.at(-1).controlCount, 13);
  assert.equal(rows.at(-2).modelRouteId, '1'.repeat(64));
  assert.equal(rows[0].durationMs, 5);
  assert.equal(rows[8].requestedEffort, 'low');
  assert.equal(rows[8].actualEffort, 'medium');
  assert.equal(rows[8].cachedInputTokens, 0);
  assert.ok(!('cachedInputTokens' in rows[3]));
  assert.equal(rows[3].durationMs, 281);
  assert.equal(rows[6].httpStatus, 429);
  const result = rows[4];
  assert.equal(result.batchId, requestId);
  assert.equal(result.httpStatus, 200);
  assert.equal(result.durationMs, 712);
  assert.deepEqual([result.encodeMs, result.frameAgeMs, result.firstContentMs, result.validatedMs, result.quotaWaitMs],
    [6, 10, 281, 710, 0]);
  assert.deepEqual([result.imageBytes, result.requestBytes, result.streamed], [21000, 32500, 1]);
  assert.equal(result.cachedInputTokens, 256);
  assert.equal(result.imageCount, 2);
  assert.deepEqual([result.inputTokens, result.outputTokens, result.imageTokens, result.reasoningTokens], [1047, 120, 578, 64]);
  const response = await diagnostics.handleRequest(new Request('http://local/api/workpai-diagnostics/export', {
    method: 'POST', headers: { 'x-workpai-diagnostics': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ range: 'all', categories: ['feature'] }),
  }));
  const files = unzipSync(new Uint8Array(await response.arrayBuffer()));
  const exported = strFromU8(files['logs/events.jsonl']);
  assert.equal(exported.trim(), saved.trim());
});

test('desktop tracing records stage order, fixed outcomes and metering without command or screen data', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workpai-desktop-trace-'));
  const diagnostics = createDiagnostics(root, 'host', { now: () => Date.parse('2026-12-19T08:00:00.000Z') });
  const stop = connectDesktopDiagnostics(diagnostics, true);
  t.after(async () => { await diagnostics.close(); await rm(root, { recursive: true, force: true }); });
  const task = 'speech:' + randomUUID();
  const request = 'observation:' + randomUUID();
  const prefix = 'prefix:' + randomUUID();
  const frame = randomUUID();
  const trace = channel('workpai.marina.desktop');
  const stages = [
    ['connect'], ['preview'], ['preview-result', 'ready', { ready: true }],
    ['preview-result', 'missed', { ready: false }], ['preview-result', undefined, { ready: 'private' }], ['preview-missed'],
    ['utterance-start', 'native'], ['speech'], ['frame'], ['upload', 'audio'], ['early', 'scroll'],
    ['interrupt', 'local', { kind: 'local', request: prefix }], ['utterance-end', 'native'], ['transcribed'], ['text'],
    ['capture'], ['observe'], ['upload', 'audit'], ['commit', 'observation'], ['parse', 'invalid-json'],
    ['recheck', 'target-or-focus-changed', { status: 'target-or-focus-changed' }],
    ['response', 'drag_path'], ['proposal', 'drag_path'],
    ['dispatch', 'drag_path', { kind: 'drag_path', step: 2 }], ['sent', 'drag_path', { kind: 'drag_path', step: 2 }],
    ['audit', 'ask'], ['usage', 'observation', { kind: 'observation', input: 321, output: 0, audio: 23, image: 245 }],
    ['usage', 'video', { kind: 'video', duration: 2000 }], ['receipt', 'rejected'], ['dispatch', 'dispatched'],
    ['task-result', 'paused', { status: 'paused' }], ['segment'], ['disconnect'], ['yield'],
    ['progress', undefined, { step: 13 }], ['revoke', 'loop', { reason: 'loop' }],
    ['blocked', 'timeout', { status: 'timeout' }], ['revoke', 'takeover', { reason: 'takeover' }], ['stop'],
    ['capture', 'tree', { status: 'tree', timing: { captureMs: 31.7, sampleIntervalMs: 134.2 } }],
    ['authority'], ['prepare', 'ready'], ['shortcut', 'picked'], ['annotation', 'circle'], ['prediction', 'started'],
    ['blocked', 'rejected-scroll', { reason: 'rejected-scroll' }],
  ];
  try {
    for (const [index, [event, outcome, fields = { kind: outcome }]] of stages.entries()) {
      trace.publish({
        event, task, frame, request, at: index + 0.7, ...fields,
        text: 'private command', title: 'private window', jpeg: 'private frame', x: 40, y: 90,
      });
    }
    trace.publish({ event: 'private-event', kind: 'click' });
    trace.publish({
      event: 'usage', kind: 'private kind', status: 'private status', reason: 'private reason',
      task: 'private:' + randomUUID(), request: 'speech:private', frame: frame + ' private',
      input: '100', output: -1, audio: 1.25, image: Number.MAX_SAFE_INTEGER + 1, step: 'private', at: '123',
    });
  } finally {
    stop();
  }
  trace.publish({ event: 'capture', task, frame });
  await diagnostics.flush();
  const [filename] = await readdir(join(root, 'logs'));
  const stored = await readFile(join(root, 'logs', filename), 'utf8');
  assert.doesNotMatch(stored, /private/u);
  const rows = stored.trim().split('\n').map(JSON.parse);
  const invalid = rows.pop();
  assert.deepEqual(Object.keys(invalid).sort(), ['category', 'component', 'event', 'level', 'stage', 'timestamp']);
  assert.equal(invalid.stage, 'usage');
  assert.deepEqual(rows.map(row => [row.stage, row.outcome]), stages.map(([stage, outcome]) => [stage, outcome]));
  for (const [index, row] of rows.entries()) {
    assert.equal(row.event, 'app.marina.desktop.trace');
    assert.equal(row.category, 'feature');
    assert.equal(row.operationId, task);
    assert.equal(row.batchId, row.stage === 'interrupt' ? prefix : request);
    assert.equal(row.artifactId, frame);
    assert.equal(row.monotonicMs, index + 1);
    assert.equal(row.attempt, stages[index][2]?.step);
    assert.ok(!('x' in row || 'y' in row));
  }
  const usage = rows.find(row => row.stage === 'usage');
  const sample = rows.find(row => row.stage === 'capture' && row.outcome === 'tree');
  assert.deepEqual([sample.captureMs, sample.sampleIntervalMs], [32, 134]);
  assert.equal(rows.find(row => row.outcome === 'video').durationMs, 2000);
  assert.deepEqual([usage.inputTokens, usage.outputTokens, usage.audioTokens, usage.imageTokens], [321, 0, 23, 245]);
});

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
    { id: 'tool:1', timestamp: '2026-12-08T12:00:01.000Z', role: 'tool', tool: 'Read', arguments: { limit: 50 }, text: '工具返回摘要。' },
    { id: 'tool:2', timestamp: '2026-12-08T12:00:02.000Z', role: 'tool', tool: 'Bash',
      arguments: { command: 'echo local-command-only' }, text: '命令结果。' },
  ];
  const preview = await diagnostics.handleRequest(new Request('http://local/api/workpai-diagnostics/preview', {
    method: 'POST', headers: { 'x-workpai-diagnostics': '1', 'content-type': 'application/json' },
    body: JSON.stringify(selection),
  }), { readSession });
  assert.equal(preview.status, 200);
  const { rows } = await preview.json();
  assert.equal(rows.length, 3);
  assert.deepEqual(JSON.parse(rows[1].arguments), { limit: 50 });
  assert.doesNotMatch(JSON.stringify(rows), /local-command-only/u);

  const response = await diagnostics.handleRequest(new Request('http://local/api/workpai-diagnostics/export', {
    method: 'POST', headers: { 'x-workpai-diagnostics': '1', 'content-type': 'application/json' },
    body: JSON.stringify(selection),
  }), { readSession });
  const files = unzipSync(new Uint8Array(await response.arrayBuffer()));
  assert.ok(files['sessions/session-1.jsonl']);
  const transcript = strFromU8(files['sessions/session-1.jsonl']);
  assert.match(transcript, /工具返回摘要/u);
  assert.match(transcript, /命令结果/u);
  assert.match(transcript, /"limit":50/u);
  assert.doesNotMatch(transcript, /local-command-only/u);
});
