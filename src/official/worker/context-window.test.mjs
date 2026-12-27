import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { listenFetchCompatiblePort } from '../fetch-port.mjs';
import { createTestSession } from '../test/session-fixture.mjs';
import { createNativeWorkerHistory } from './native-history.mjs';
import { createWorkerService, projectWorkerId } from './service.mjs';
import { inspectWorkerState } from './worker-state-fixture.mjs';

for (const standalone of [false, true]) {
  test(`${standalone ? 'standalone' : 'project'} chat uses the edited window immediately and after restart`, { timeout: 10_000 }, async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'workpai-context-')));
    let service;
    t.after(async () => {
      await service?.close();
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    });
    const cwd = join(root, 'work');
    await mkdir(cwd);
    const scope = { conversationId: 'current', workerId: projectWorkerId, cwd };
    const model = { provider: 'fixture', model: 'meter', routeId: 'fixture-route' };
    const sample = { usedTokens: 311_888, contextWindow: 1_000_000,
      breakdown: { systemTokens: 9_000, toolsTokens: 2_000, messageTokens: 300_888 } };
    let current = sample.contextWindow;
    let requests = 0;
    const options = {
      dataRoot: join(root, 'data'), workerOnly: true, isStandalone: () => standalone,
      workspaceRegistry: { list: () => [{ id: 'work', path: cwd, sessionIds: [scope.conversationId] }] },
      models: { select: async () => model, resolve: async () => model, contextWindow: async () => current },
      readTranscript: async () => [],
      async run({ onEvent, promptId }) {
        requests++;
        const sessionId = randomUUID();
        await onEvent({ type: 'started', sessionId });
        await onEvent({ type: 'chat-input', id: promptId });
        await onEvent({ type: 'usage', complete: true, contextUsage: sample });
        await onEvent({ type: 'chat-turn', inputIds: [promptId], status: 'completed', output: 'Done' });
        return { sessionId, text: 'Done' };
      },
    };
    service = await createWorkerService(options);
    const result = await service.runProjectWorker({ ...scope, id: randomUUID(), text: 'Hello', resolveModel: () => model });
    assert.equal(result.status, 'completed', result.error);
    const meter = async () => (await service.readWorkerSession(scope)).contextUsage;
    assert.deepEqual(await meter(), sample);
    current = 272_000;
    assert.deepEqual(await meter(), { ...sample, contextWindow: current });
    await service.close();
    const stored = await inspectWorkerState(options.dataRoot);
    assert.equal(stored.tasks[0].contextUsage.contextWindow, sample.contextWindow);
    service = await createWorkerService(options);
    assert.deepEqual(await meter(), { ...sample, contextWindow: current });
    current = undefined;
    assert.deepEqual(await meter(), sample);
    assert.equal(requests, 1);
  });
}

test('the real Worker SDK compacts on the next send after reducing a live model window', { timeout: 60_000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workpai-resume-window-')));
  const cwd = join(root, 'work');
  const scope = { conversationId: 'current', workerId: projectWorkerId, cwd };
  const model = { provider: 'fixture', model: 'custom-model', routeId: 'fixture-route', protocol: 'openai-completions' };
  const native = createTestSession('auto-compact');
  const history = createNativeWorkerHistory({ session: native, model, projectQueue: true });
  const stages = () => native.snapshotEvents().filter(event => event.type.startsWith('compaction/'));
  const compactRows = snapshot => snapshot.entries.filter(row => row.type === 'compaction');
  const requests = [];
  const prompts = [];
  let capacity = 1_000_000;
  let inputTokens;
  let service;
  const upstream = createServer(async (request, response) => {
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)).toString('utf8'));
    const messages = JSON.stringify(body.messages);
    // The SDK summarizes the old history before sending the new prompt with the summary.
    const replying = messages.includes(prompts.at(-1));
    const content = replying ? 'Answer ' + prompts.length : '<summary>fixture-summary-' + prompts.length + '</summary>';
    // Hold each response until the Worker has projected the corresponding SDK
    // signal. HTTP and SDK notifications arrive through separate channels.
    let snapshot;
    if (!replying || requests.length) {
      for (let attempt = 0; attempt < 80; attempt++) {
        snapshot = await service.readWorkerSession(scope);
        const last = snapshot.entries.at(-1);
        if (last?.type === 'compaction' && Boolean(last.finishedAt) === replying
          && (!replying || snapshot.contextUsage?.usedTokens < capacity)) break;
        await delay(25);
      }
    }
    requests.push({ replying, messages, snapshot });
    const usage = { prompt_tokens: replying ? inputTokens : 700, completion_tokens: 8 };
    const message = { role: 'assistant', reasoning_content: replying ? 'ordinary' : 'internal', content };
    if (!body.stream) {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        choices: [{ message, finish_reason: 'stop' }], usage,
      }));
      return;
    }
    const frames = [{ choices: [{ index: 0, delta: message, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage }];
    response.writeHead(200, { 'content-type': 'text/event-stream' })
      .end(frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join('') + 'data: [DONE]\n\n');
  });
  t.after(async () => {
    await service?.close();
    upstream.closeAllConnections();
    upstream.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  await mkdir(cwd);
  await listenFetchCompatiblePort(upstream, '127.0.0.1');
  const baseUrl = 'http://127.0.0.1:' + upstream.address().port;
  service = await createWorkerService({
    dataRoot: join(root, 'data'), workerOnly: true,
    workspaceRegistry: { list: () => [{ id: 'work', path: cwd, sessionIds: [scope.conversationId] }] },
    models: { select: async () => model, contextWindow: async () => capacity,
      resolve: async () => ({ ...model, apiKey: 'fixture-key', baseUrl, contextWindow: capacity }) },
  });
  async function send(usedTokens, compact = false) {
    requests.length = 0;
    inputTokens = usedTokens;
    const text = 'fixture-request-' + randomUUID();
    prompts.push(text);
    const result = await service.runProjectWorker({ ...scope, id: randomUUID(), text, signal: t.signal, resolveModel: () => model });
    assert.equal(result.status, 'completed', result.error);
    assert.deepEqual(requests.map(request => request.replying), compact ? [false, true] : [true]);
    const reply = requests.at(-1).messages;
    if (compact) {
      assert.ok(reply.includes('fixture-summary-' + prompts.length));
      const before = stages().length;
      const [during, after] = requests.map(request => request.snapshot);
      history.sync(during);
      assert.deepEqual(stages().slice(before).map(event => event.type), ['compaction/start']);
      history.sync(after);
      const [start, end] = stages().slice(before);
      assert.equal(end.type, 'compaction/end');
      assert.deepEqual(end.data, start.data);
      assert.ok(after.contextUsage.usedTokens > 0 && after.contextUsage.usedTokens < capacity);
    }
    assert.equal(reply.split(text).length, 2);
    const snapshot = await service.readWorkerSession(scope);
    history.sync(snapshot);
    assert.equal(stages().length, compactRows(snapshot).length * 2);
    assert.deepEqual(snapshot.entries.filter(row => row.reasoning).map(row => row.reasoning), prompts.map(() => 'ordinary'));
    assert.equal(snapshot.contextUsage.usedTokens, usedTokens);
    assert.equal(snapshot.contextUsage.contextWindow, capacity);
    assert.deepEqual(snapshot.entries.filter(row => row.type === 'user').map(row => row.text), prompts);
    assert.equal(snapshot.entries.at(-1).text, 'Answer ' + prompts.length);
    return snapshot.session.sessionId;
  }
  const session = await send(1200);
  assert.ok(session);
  assert.equal(await send(311_888), session);
  capacity = 272_000;
  assert.equal(await send(1200, true), session);
  assert.equal(await send(28_000), session);
  capacity = 32_768;
  assert.equal(await send(1200, true), session);
  const reopened = createTestSession('auto-compact-replay');
  createNativeWorkerHistory({ session: reopened, model, projectQueue: true }).sync(await service.readWorkerSession(scope));
  assert.deepEqual(reopened.snapshotEvents().filter(event => event.type === 'compaction/end')
    .map(event => event.data.turn), [3, 5]);
});
