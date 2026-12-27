import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createWorkerService } from './service.mjs';

test('a real SDK recovers from a failed first BeatAPI event when non-streaming requests would return HTTP 400',
  { timeout: 25_000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workpai-responses-retry-')));
  const workspace = join(root, 'work');
  await mkdir(workspace);
  const route = { provider: 'beatapi', model: 'deepseek-v4.1-flash', protocol: 'openai-responses',
    routeId: 'fixture-retry', baseUrl: 'https://api.beatapi.io/v1', apiKey: 'fixture-key', maxTokens: 2048 };
  const modes = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(String(url), route.baseUrl + '/responses');
    const body = JSON.parse(init.body);
    modes.push(body.stream);
    const sse = packet => new Response('data: ' + JSON.stringify(packet) + '\n\n',
      { headers: { 'content-type': 'text/event-stream' } });
    if (!body.stream || modes.length >= 4) return Response.json({ error: { message: 'private details' } }, { status: 400 });
    if (modes.length === 1) return sse({ type: 'response.failed', response: {
      status: 'failed', error: { code: 'server_error', message: 'private details' },
    } });
    const response = { id: 'resp_' + modes.length, status: 'completed',
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '正常回答' }] }],
      usage: { input_tokens: 218, output_tokens: 5 } };
    return sse({ type: 'response.completed', response });
  });
  const service = await createWorkerService({
    dataRoot: join(root, 'data'), workspaceRegistry: { list: () => [{ id: 'work', path: workspace }] },
    models: { select: async () => route, resolve: async () => route },
  });
  t.after(async () => {
    await service.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  for (const submissionId of ['first', 'next', 'rejected']) {
    const reasons = new Set();
    const task = await service.dispatch({ workerName: '开发专家', conversationId: 'fixture-retry', workspace,
      prompt: submissionId, submissionId, modelSelection: route });
    let result = service.getTask(task.id);
    while (['queued', 'running'].includes(result.status)) {
      if (result.execution?.stage === 'retrying-model') reasons.add(result.execution.retryReason);
      await delay(20, undefined, { signal: t.signal });
      result = service.getTask(task.id);
    }
    assert.deepEqual([...reasons], submissionId === 'first' ? ['retry'] : []);
    assert.doesNotMatch(JSON.stringify(result), /private details|responseFailure/);
    if (submissionId === 'rejected') {
      assert.equal(result.status, 'failed');
      assert.match(result.error, /Responses.*HTTP 400/);
      assert.doesNotMatch(result.error, /账户|密钥/);
      continue;
    }
    assert.equal(result.status, 'completed', JSON.stringify({ error: result.error, modes }));
    assert.equal(result.result, '正常回答');
    assert.equal(result.usage.inputTokens, 218);
  }
  assert.deepEqual(modes, [true, true, true, true]);
});

test('a real SDK Worker reads a file through Responses, restores the tool exchange after restart and counts each request once',
  { timeout: 45_000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workpai-responses-')));
  let service;
  t.after(async () => {
    await service?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const workspace = join(root, 'work');
  await mkdir(workspace);
  const file = join(workspace, 'sample.txt');
  await writeFile(file, 'fixture read by the SDK');
  const route = {
    provider: 'fixture', model: 'deepseek-v4.1-flash', protocol: 'openai-responses', routeId: 'fixture-responses',
    baseUrl: 'https://fixture.invalid/v1', apiKey: 'fixture-key', maxTokens: 2048, contextWindow: 272_000,
    reasoningEfforts: { high: 'high' },
  };
  const requests = [];
  const privateData = 'fixture-opaque-reasoning';
  const summary = '查阅示例文件。';
  const answer = '文件已读取。';
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(String(url), route.baseUrl + '/responses');
    requests.push(JSON.parse(init.body));
    const first = requests.length === 1;
    const output = first ? [
      { type: 'reasoning', id: 'rs_test', summary: [{ type: 'summary_text', text: summary }], encrypted_content: privateData },
      { type: 'function_call', name: 'Read', id: 'fc_test', call_id: 'call_read', arguments: JSON.stringify({ file_path: file }) },
    ] : [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: answer }] }];
    const response = { id: 'resp_' + requests.length, status: 'completed', output,
      usage: { input_tokens: first ? 21000 : 28016, output_tokens: 11,
        input_tokens_details: { cached_tokens: 4000 }, output_tokens_details: { reasoning_tokens: 6 } } };
    return new Response('data: ' + JSON.stringify({ type: 'response.completed', response }) + '\n\n',
      { headers: { 'content-type': 'text/event-stream' } });
  });
  const options = {
    dataRoot: join(root, 'data'),
    workspaceRegistry: { list: () => [{ id: 'work', path: workspace }] },
    models: { select: async () => route, resolve: async () => route },
  };
  service = await createWorkerService(options);
  const conversationId = 'fixture-responses';
  async function run(prompt, submissionId) {
    const task = await service.dispatch({ workerName: '开发专家', conversationId, workspace, prompt,
      submissionId, modelSelection: { ...route, reasoningEffort: 'high' } });
    let result = service.getTask(task.id);
    while (['queued', 'running'].includes(result.status)) {
      await delay(20, undefined, { signal: t.signal });
      result = service.getTask(task.id);
    }
    assert.equal(result.status, 'completed', result.error);
    assert.equal(result.result, answer);
    assert.ok(!JSON.stringify(result).includes(privateData));
    return result;
  }

  const task = await run('Read sample.txt.', 'first-read');
  assert.equal(requests.length, 2);
  assert.ok(requests[0].tools.some(tool => tool.name === 'Read'));
  assert.equal(requests[0].reasoning.effort, 'high');
  assert.equal(task.usage.inputTokens, 49_016);
  assert.equal(task.usage.outputTokens, 22);
  assert.equal(task.usage.cacheReadTokens, 8000);
  assert.equal(task.usage.reasoningTokens, 12);
  await service.close();
  service = await createWorkerService(options);
  const session = await service.readWorkerSession({ conversationId, workerId: task.workerId, cwd: workspace });
  assert.equal(session.contextUsage.usedTokens, 28_016);
  assert.equal(session.contextUsage.contextWindow, 272_000);
  assert.ok(session.entries.some(entry => entry.text === answer));
  assert.ok(session.entries.some(entry => entry.reasoning === summary));
  assert.ok(!JSON.stringify(session).includes(privateData));
  const resumed = await run('Review the previous read.', 'review');
  assert.equal(resumed.sessionId, task.sessionId);
  assert.equal(requests.length, 3);
  for (const { input } of requests.slice(1)) {
    const calls = input.filter(item => item.type === 'function_call');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].call_id, 'call_read');
    const result = input.find(item => item.type === 'function_call_output');
    assert.equal(result.call_id, 'call_read');
    assert.match(JSON.stringify(result.output), /fixture read by the SDK/);
    const replay = input.filter(item => item.type === 'reasoning');
    assert.equal(replay.length, 1);
    assert.ok(input.indexOf(replay[0]) < input.indexOf(calls[0]));
    assert.equal(replay[0].encrypted_content, privateData);
  }
});
