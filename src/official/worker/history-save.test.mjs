import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runHistorySave } from './history-save.mjs';
import { createWorkerService, projectWorkerId } from './service.mjs';
import { completedReplies } from './worker-history.mjs';
import { historySaveTool } from './workspace-mcp.mjs';

async function fixture(t, replies = []) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workpai-history-')));
  const workspace = join(root, 'work');
  await mkdir(workspace);
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  return { root, workspace, signal: t.signal, read: () => replies, checkAccess() {}, beforeMutation() {} };
}

test('selects earlier replies and exact fenced blocks, leaving ambiguous files unwritten', async t => {
  const html = '  <html>你好</html>  \r\n\r\n';
  const markdown = '```js\nlet x = 1;\n```\n';
  const text = '示例\r\n~~~HTML demo\r\n' + html + '~~~\r\n````md\n' + markdown + '````';
  const replies = [{ id: 'answer', text }, { id: 'older', text: '# Older\n  ' }];
  const context = await fixture(t, replies);
  const save = input => runHistorySave({ action: 'save', ...input }, context);
  const choices = await save({ path: 'example.html' });
  assert.equal(choices.saved, false);
  assert.deepEqual(choices.results.map(item => item.language), ['html', 'md']);
  assert.deepEqual(await readdir(context.workspace), []);
  await save({ path: 'example.html', language: 'html' });
  await save({ path: 'sample.md', block: 2 });
  await save({ path: 'all.md', kind: 'body' });
  const list = await runHistorySave({ action: 'list', kind: 'body' }, context);
  const ref = list.results[1].ref;
  replies.unshift({ id: 'new', text: 'A new answer' });
  await save({ path: 'old.txt', ref });
  const read = file => readFile(join(context.workspace, file), 'utf8');
  assert.equal(await read('example.html'), html);
  assert.equal(await read('sample.md'), markdown);
  assert.equal(await read('all.md'), text);
  assert.equal(await read('old.txt'), replies[2].text);
  assert.equal((await save({ ref: 'unknown', path: 'bad.md' })).saved, false);
});

test('rejects incomplete sources, risky paths, cancelled saves and lost write permission', async t => {
  const row = { id: 'reply', text: '```js\nunfinished' };
  const context = await fixture(t, [row]);
  const save = path => runHistorySave({ action: 'save', path }, context);
  await assert.rejects(save('bad.js'), /未闭合/u);
  row.text = '```js\nlet x;\n```';
  await assert.rejects(save('../outside.js'), /工作区/u);
  await assert.rejects(save('.git/config'), /工作区/u);
  await writeFile(join(context.workspace, 'existing.js'), 'original');
  await assert.rejects(save('existing.js'), /已存在/u);
  assert.equal(await readFile(join(context.workspace, 'existing.js'), 'utf8'), 'original');
  const race = await Promise.allSettled([save('same.js'), save('same.js')]);
  assert.equal(race.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(await readFile(join(context.workspace, 'same.js'), 'utf8'), 'let x;\n');
  let writable = true;
  context.checkAccess = () => {
    if (!writable) throw new Error('read-only');
  };
  context.beforeMutation = () => { writable = false; };
  await assert.rejects(save('lost.js'), /read-only/u);
  const stop = new AbortController();
  context.signal = stop.signal;
  context.checkAccess = () => {};
  context.beforeMutation = () => stop.abort();
  await assert.rejects(save('cancelled.js'), { name: 'AbortError' });
  assert.deepEqual((await readdir(context.workspace)).sort(), ['existing.js', 'same.js']);
});

test('keeps a missing or truncated latest answer from falling back to older content', () => {
  const records = [{ id: 'task', status: 'completed', turnMetrics: [
    { inputIds: ['a'], assistantId: 'answer', settledAt: '2' },
    { inputIds: ['b'], assistantId: 'missing', settledAt: '4' },
  ] }];
  const rows = [{ id: 'user:a', type: 'user', at: '1' }, { id: 'answer', type: 'assistant', at: '2', text: 'old' },
    { id: 'user:b', type: 'user', at: '3' }];
  const inherited = [{ id: 'inherited', type: 'assistant', at: '0', text: 'x'.repeat(30_000) }];
  assert.deepEqual(completedReplies(records, rows, inherited).map(row => row.text), [undefined, 'old', undefined]);
});

test('only this conversation supplies previous answers and read-only chat has no save tool', async t => {
  const { root, workspace } = await fixture(t);
  const model = { provider: 'fixture', model: 'history-test' };
  const sessions = new Map();
  const service = await createWorkerService({ dataRoot: join(root, 'data'), workerOnly: true,
    workspaceRegistry: { list: () => [{ id: 'work', path: workspace, sessionIds: ['first', 'second'] }] },
    models: { select: async () => model, resolve: async () => model },
    async run(input) {
      const sessionId = input.sessionId ?? randomUUID();
      const past = await input.historySource?.read(input.signal);
      sessions.set(input.prompt, past?.map(row => row.text));
      await input.onEvent({ type: 'started', sessionId });
      await input.onEvent({ type: 'chat-turn', inputIds: [input.promptId], status: 'completed', output: input.prompt });
      return { sessionId, text: input.prompt };
    },
  });
  try {
    async function ask(conversationId, text) {
      const result = await service.runProjectWorker({ conversationId, cwd: workspace, text, id: randomUUID(), resolveModel: () => model });
      assert.equal(result.status, 'completed', result.error);
    }
    await ask('first', 'older');
    await ask('second', 'other chat');
    await ask('first', 'follow-up');
    assert.deepEqual(sessions.get('other chat'), []);
    assert.deepEqual(sessions.get('follow-up'), ['older']);
    await service.saveSessionWorker('first', projectWorkerId, workspace, { access: 'read-only' }, true);
    await ask('first', 'read-only');
    assert.equal(sessions.get('read-only'), undefined);
  } finally {
    await service.close();
  }
});

test('project chat saves a long previous answer through the SDK and presents it once', { timeout: 45_000 }, async t => {
  const { root, workspace } = await fixture(t);
  const source = '  <div>' + 'x'.repeat(35_000) + '</div>  \n';
  const route = { provider: 'fixture', model: 'history-test', protocol: 'openai-completions', routeId: 'history',
    baseUrl: 'https://fixture.invalid/v1', apiKey: 'fixture-key', maxTokens: 20_000 };
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    requests.push(body);
    const call = { index: 0, id: 'save-test', type: 'function', function: { name: historySaveTool,
      arguments: JSON.stringify({ action: 'save', path: 'page.html' }) } };
    const frame = requests.length === 2 ? { delta: { tool_calls: [call] }, finish_reason: 'tool_calls' }
      : { delta: { content: requests.length === 1 ? 'Page\n```html\n' + source + '```' : 'Done' }, finish_reason: 'stop' };
    const chunk = JSON.stringify({ choices: [{ index: 0, ...frame }] });
    return new Response('data: ' + chunk + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  });
  const service = await createWorkerService({ dataRoot: join(root, 'data'), presentFiles: true,
    workspaceRegistry: { list: () => [{ id: 'work', path: workspace, sessionIds: ['main', 'other'] }] },
    models: { select: async () => route, resolve: async () => route } });
  try {
    const scope = { conversationId: 'main', cwd: workspace, resolveModel: () => route, signal: t.signal };
    const ask = text => service.runProjectWorker({ ...scope, id: randomUUID(), text });
    const first = await ask('Create a page.');
    assert.equal(first.status, 'completed', first.error);
    const saved = await ask('保存到本地');
    assert.equal(saved.status, 'completed', saved.error);
    assert.ok(requests[1].tools.some(item => item.function.name === historySaveTool));
    const receipt = requests[2].messages.find(item => item.role === 'tool' && item.tool_call_id === 'save-test');
    assert.match(receipt.content, /page\.html/u);
    assert.ok(receipt.content.length < 400);
    assert.equal(await readFile(join(workspace, 'page.html'), 'utf8'), source);
    const session = await service.readWorkerSession({ ...scope, workerId: projectWorkerId });
    assert.deepEqual(session.turnMetrics.at(-1).presentedFiles, [{ path: 'page.html' }]);
  } finally {
    await service.close();
  }
});
