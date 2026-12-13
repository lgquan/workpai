import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createWorkerService } from './service.mjs';

test('a worker can complete after more than 32 model requests without a host execution deadline', { timeout: 30_000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workpai-worker-limits-')));
  const workspace = join(root, 'work');
  await mkdir(workspace);
  const file = join(workspace, 'sample.txt');
  await writeFile(file, 'A sample for the local SDK fixture.');

  let count = 0;
  const server = createServer(async (request, response) => {
    if (request.url !== '/v1/chat/completions') {
      response.writeHead(404).end();
      return;
    }
    for await (const _chunk of request) {}
    count++;
    const keepReading = count <= 33;
    const delta = keepReading ? {
      tool_calls: [{
        index: 0, id: 'read-' + count, type: 'function',
        function: { name: 'Read', arguments: JSON.stringify({ file_path: file }) },
      }],
    } : { content: 'Finished 33 fixture reads.' };
    const frame = JSON.stringify({
      id: 'fixture-' + count, object: 'chat.completion.chunk', model: 'fixture-model',
      choices: [{ index: 0, delta, finish_reason: keepReading ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: 20, completion_tokens: 5 },
    });
    response.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: ' + frame + '\n\ndata: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  const route = {
    provider: 'fixture', model: 'fixture-model', protocol: 'openai-completions',
    baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1', apiKey: 'fixture-key',
  };
  let service;
  try {
    service = await createWorkerService({
      dataRoot: join(root, 'data'),
      workspaceRegistry: { list: () => [{ id: 'work', path: workspace }] },
      models: { select: async () => route, resolve: async () => route },
    });
    const deadlines = [];
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    t.mock.method(AbortSignal, 'timeout', milliseconds => {
      deadlines.push(milliseconds);
      return timeout(milliseconds);
    });
    const task = await service.dispatch({
      workerName: '开发专家', conversationId: 'conversation', workspace,
      prompt: 'Read sample.txt as requested by the fixture.', submissionId: 'fixture-submission', modelSelection: route,
    });
    let final = service.getTask(task.id);
    while (['queued', 'running'].includes(final.status)) {
      await delay(10, undefined, { signal: t.signal });
      final = service.getTask(task.id);
    }

    assert.equal(final.status, 'completed', final.error);
    assert.equal(final.result, 'Finished 33 fixture reads.');
    assert.equal(count, 34);
    assert.ok(!deadlines.includes(600_000), 'WorkPai should not schedule a ten-minute task abort');
  } finally {
    await service?.close();
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await closed;
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
