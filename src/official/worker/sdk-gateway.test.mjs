import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createWorkerService } from './service.mjs';
import { inspectWorkerState } from './worker-state-fixture.mjs';

test('the Claude SDK replays Xiaomi tool reasoning before and after restart', { timeout: 30_000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workpai-xiaomi-sdk-')));
  let service;
  t.after(async () => {
    await service?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const workspace = join(root, 'work');
  await mkdir(workspace);
  const file = join(workspace, 'sample.txt');
  const sample = 'Read from the fixture file by the Claude SDK.';
  await writeFile(file, sample);
  const thought = ['I need to read the ', 'local fixture file.'];
  const result = 'The fixture read is complete.';
  const toolCall = { index: 0, id: 'fixture-read', type: 'function',
    function: { name: 'Read', arguments: JSON.stringify({ file_path: file }) } };
  const route = {
    provider: 'xiaomi-test', model: 'mimo-v2.6-flash', protocol: 'openai-completions', routeId: 'sdk-xiaomi-fixture',
    baseUrl: 'https://api.xiaomimimo.com/v1', apiKey: 'fixture-key', maxTokens: 2048,
  };
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(String(url), `${route.baseUrl}/chat/completions`);
    requests.push(JSON.parse(init.body));
    const frames = requests.length === 1 ? [
      ...thought.map(reasoning_content => ({ delta: { reasoning_content }, finish_reason: null })),
      { delta: { tool_calls: [toolCall] }, finish_reason: 'tool_calls' },
    ] : [{ delta: { content: result }, finish_reason: 'stop' }];
    const stream = frames.map(frame => `data: ${JSON.stringify({ choices: [{ index: 0, ...frame }] })}\n\n`).join('');
    const usage = { prompt_tokens: requests.length === 1 ? 21_000 : 28_016, completion_tokens: 11 };
    const counts = 'data: ' + JSON.stringify({ choices: [], usage }) + '\n\n';
    return new Response(`${stream}${counts}data: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
  });

  const options = {
    dataRoot: join(root, 'data'),
    workspaceRegistry: { list: () => [{ id: 'work', path: workspace }] },
    models: { select: async () => route, resolve: async () => route },
  };
  service = await createWorkerService(options);
  const conversationId = 'xiaomi-sdk-fixture';
  async function dispatch(prompt, submissionId, modelSelection, status = 'completed') {
    const task = await service.dispatch({ workerName: '开发专家', conversationId, workspace, prompt, submissionId, modelSelection });
    let finished = service.getTask(task.id);
    while (['queued', 'running'].includes(finished.status)) {
      await delay(10, undefined, { signal: t.signal });
      finished = service.getTask(task.id);
    }
    assert.equal(finished.status, status, finished.error);
    if (status === 'completed') assert.equal(finished.result, result);
    return finished;
  }

  function assertReplay(request) {
    const assistant = request.messages.find(message => message.tool_calls?.some(call => call.id === 'fixture-read'));
    const tool = request.messages.find(message => message.role === 'tool' && message.tool_call_id === 'fixture-read');
    assert.equal(assistant?.reasoning_content, thought.join(''));
    assert.ok(tool?.content.includes(sample));
  }

  const task = await dispatch('Read sample.txt.', 'first-message', route);
  assert.equal(requests.length, 2);
  const [first, continuation] = requests;
  assertReplay(continuation);
  for (const request of [first, continuation]) {
    assert.equal(request.max_completion_tokens, 2048);
    assert.equal(request.max_tokens, undefined);
    assert.equal(request.thinking, undefined);
    assert.equal(request.reasoning_effort, undefined);
  }

  await service.close();
  service = await createWorkerService(options);
  const { entries, contextUsage, usage } = await service.readWorkerSession({ conversationId, workerId: task.workerId, cwd: workspace });
  assert.equal(usage.inputTokens, 49_016);
  assert.equal(contextUsage.usedTokens, 28_016);
  const { systemTokens, toolsTokens, messageTokens } = contextUsage.breakdown;
  assert.ok(systemTokens > 0 && toolsTokens > 0 && messageTokens > 0);
  assert.equal(systemTokens + toolsTokens + messageTokens, contextUsage.usedTokens);
  assert.ok(entries.some(entry => entry.reasoning === thought.join('')));
  assert.ok(entries.some(entry => entry.text === result));

  const resumed = await dispatch('Review the previous read.', 'old-effort-message', { ...route, reasoningEffort: 'high' });
  assert.equal(resumed.sessionId, task.sessionId);
  assert.equal(requests.length, 3);
  assert.equal(requests[2].thinking, undefined);
  assert.equal(requests[2].reasoning_effort, undefined);
  assertReplay(requests[2]);

  route.reasoningEfforts = { off: null, high: 'high' };
  await dispatch('Review with the configured level.', 'explicit-high', { ...route, reasoningEffort: 'high' });
  assert.deepEqual(requests[3].thinking, { type: 'enabled' });
  assert.equal(requests[3].reasoning_effort, undefined);
  assertReplay(requests[3]);

  // Emulate a conversation created before this route saved complete replay data.
  await service.close();
  await inspectWorkerState(options.dataRoot, state => {
    for (const task of state.tasks) {
      for (const history of task.gatewayReasoning ?? []) history.replay = [];
    }
  });
  service = await createWorkerService(options);
  const legacy = await dispatch('Continue this older session.', 'legacy-message', route, 'failed');
  assert.match(legacy.error, /缺少小米工具调用的推理历史.*模型菜单提供 Off/u);
  assert.equal(requests.length, 4);

  await dispatch('Continue with thinking off.', 'legacy-off', { ...route, reasoningEffort: 'off' });
  assert.deepEqual(requests[4].thinking, { type: 'disabled' });
});
