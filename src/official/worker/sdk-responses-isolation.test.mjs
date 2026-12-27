import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { listenFetchCompatiblePort } from '../fetch-port.mjs';
import { runClaudeWorker } from './claude.mjs';
import { startWorkerGateway } from './gateway.mjs';
import { createWorkerService, projectWorkerId } from './service.mjs';
import { inspectWorkerState } from './worker-state-fixture.mjs';

const call = (call_id, name, args) => ({ type: 'function_call', id: 'fc_' + call_id,
  call_id, name, arguments: JSON.stringify(args) });
const ans = text => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
const children = ['amber', 'blue'];
const agent = name => call('toolu_' + name, 'Agent', {
  description: 'Check ' + name, prompt: 'Isolation fixture ' + name, subagent_type: 'general-purpose',
  run_in_background: false,
  });
const reason = name => ({ type: 'reasoning', id: 'rs_' + name, encrypted_content: 'sealed-' + name,
  summary: [{ type: 'summary_text', text: 'summary-' + name }] });

async function listen(t, handler) {
  let failed;
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.url, '/v1/responses');
      assert.equal(req.headers['x-claude-code-agent-id'], undefined);
      assert.equal(req.headers['x-claude-code-session-id'], undefined);
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)).toString('utf8'));
      await handler(body, res);
    } catch (error) {
      failed ??= error;
      if (!res.headersSent) res.writeHead(400);
      res.end();
    }
  });
  const port = await listenFetchCompatiblePort(server, '127.0.0.1');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    if (failed) throw failed;
  });
  return 'http://127.0.0.1:' + port;
}

test('the real SDK keeps parallel Responses subagent tool round trips, summaries and usage separate',
  { timeout: 35_000 }, async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'workpai-responses-children-')));
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
    const cwd = join(root, 'work');
    await mkdir(cwd);
    const file = join(cwd, 'shared.txt');
    await writeFile(file, 'read-by-both-children');
    // Both children deliberately reuse the same call ID and arguments. Only the SDK agent ID distinguishes them.
    const gate = Promise.withResolvers();
    t.after(() => gate.resolve());
    const records = [];
    const usage = [], replies = [], summaries = [], events = [], receipts = [], partials = [];
    const requestContexts = new Map();
    let mainContext;
    const endpoint = await listen(t, async (body, res) => {
      const child = children.find(name => JSON.stringify(body.input[0]).includes('Isolation fixture ' + name));
      const owner = child ?? 'parent';
      const results = body.input.filter(row => row.type === 'function_call_output');
      const index = records.length;
      const output = results.length ? [ans('done-' + owner)] : [reason(owner),
        ...(child ? [call('toolu_shared', 'Read', { file_path: file })] : children.map(agent))];
      records.push({ owner, results, replay: body.input.filter(row => row.type === 'reasoning') });
      if (child && !results.length) {
        if (children.every(name => records.some(row => row.owner === name))) gate.resolve();
        await gate.promise;
      }
      const response = { status: 'completed', id: 'resp_' + index, output,
        usage: { input_tokens: 11_000 + index, output_tokens: 12, output_tokens_details: { reasoning_tokens: 3 } } };
      res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(
        'data: ' + JSON.stringify({ type: 'response.completed', response }) + '\n\n');
    });
    const gateway = await startWorkerGateway({ baseUrl: endpoint + '/v1', model: 'fixed', apiKey: 'fixture-key',
      protocol: 'openai-responses', signal: t.signal, onUsage: row => usage.push(row),
      onRequest(row) {
        replies.push(row);
        if (row.assistantId && row.context) requestContexts.set(row.assistantId, row.context);
      },
      onReceipt: row => receipts.push(row), onReasoning: row => partials.push(row),
      onReasoningEnd: row => summaries.push(row),
    });
    t.after(gateway.close);
    // Observe only the two routing fields on this test's local SDK transport. Never forward them upstream.
    const seen = [];
    const requests = channel('http.server.request.start');
    const localPort = Number(new URL(gateway.baseUrl).port);
    const observe = ({ request }) => {
      if (request.socket.localPort !== localPort || request.url?.split('?', 1)[0] !== '/v1/messages') return;
      seen.push({ owner: request.headers['x-claude-code-agent-id'], session: request.headers['x-claude-code-session-id'] });
    };
    requests.subscribe(observe);
    t.after(() => requests.unsubscribe(observe));
    const result = await runClaudeWorker({ prompt: 'Run two checks.', systemPrompt: 'Use only fixture instructions.',
      cwd, configDir: join(root, 'claude'), model: 'claude-sonnet-4-6', apiKey: gateway.apiKey,
      baseUrl: gateway.baseUrl, gatewayMode: true, access: 'read-only', signal: t.signal,
      promptId: randomUUID(), contextWindow: 272_000, requestContexts,
      onEvent(event) {
        if (event.type === 'subagent') events.push(event);
        if (event.type === 'usage') mainContext = event.contextUsage;
      },
    });
    assert.equal(result.text, 'done-parent');
    assert.equal(records.length, 6);
    assert.equal(seen.length, 6);
    assert.ok(result.sessionId && seen.every(row => row.session === result.sessionId));
    assert.equal(seen.filter(row => !row.owner).length, 2);
    const agents = Object.groupBy(seen.filter(row => row.owner), row => row.owner);
    assert.deepEqual(Object.values(agents).map(group => group.length), [2, 2]);
    assert.deepEqual(replies.flatMap(row => row.context?.usedTokens ?? []), [11_000, 11_005]);
    assert.equal(mainContext?.usedTokens, 11_005);
    assert.equal(mainContext?.contextWindow, 272_000);
    for (const owner of ['parent', ...children]) {
      const [first, second] = records.filter(record => record.owner === owner);
      assert.deepEqual(first.replay, []);
      assert.deepEqual(second.replay, [reason(owner)]);
      if (owner === 'parent') {
        assert.deepEqual(second.results.map(row => row.call_id).sort(), ['toolu_amber', 'toolu_blue']);
        for (const name of children) {
          const handoff = second.results.find(row => row.call_id === 'toolu_' + name);
          assert.ok(JSON.stringify(handoff.output).includes('done-' + name));
        }
      } else {
        assert.equal(second.results.length, 1);
        assert.equal(second.results[0].call_id, 'toolu_shared');
        assert.match(JSON.stringify(second.results[0].output), /read-by-both-children/u);
      }
    }
    assert.deepEqual(partials.map(row => row.text), ['summary-parent']);
    assert.deepEqual(summaries.map(row => row.text), ['summary-parent']);
    assert.equal(receipts.length, 6);
    assert.equal(new Set(receipts.map(row => row.requestId)).size, 6);
    assert.ok(receipts.every(row => row.success));
    assert.equal(usage.length, 6);
    assert.ok(usage.every(row => row.complete));
    assert.equal(usage.reduce((sum, row) => sum + row.inputTokens, 0), 66_015);
    assert.equal(usage.reduce((sum, row) => sum + row.outputTokens, 0), 72);
    assert.equal(usage.reduce((sum, row) => sum + row.reasoningTokens, 0), 18);
    const completed = events.filter(row => row.state === 'completed');
    assert.deepEqual([...new Set(completed.map(row => row.toolUseId))].sort(), ['toolu_amber', 'toolu_blue']);
    assert.ok(!JSON.stringify({ events, usage, replies, summaries, partials, receipts, result }).includes('sealed-'));
  });

test('a project Worker compacts Responses history, then resumes without restoring discarded tool reasoning',
  { timeout: 45_000 }, async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'workpai-responses-compact-')));
    let service;
    t.after(async () => {
      await service?.close();
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    });
    const cwd = join(root, 'work');
    const file = join(cwd, 'prior.txt');
    await mkdir(cwd);
    await writeFile(file, 'fixture compact read');
    let phase = 'initial';
    const observed = [];
    const endpoint = await listen(t, (body, res) => {
      const index = observed.length;
      observed.push({ phase, input: body.input });
      const output = !index ? [reason('initial'), call('toolu_old', 'Read', { file_path: file })]
        : phase === 'compacting' ? [reason('internal'), ans('<summary>Finished reading fixture prior.txt.</summary>')]
        : [ans('done-' + phase)];
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        status: 'completed', id: 'resp_' + index, output, usage: { input_tokens: 12_000 + index, output_tokens: 25 },
      }));
    });
    const route = { provider: 'fixture', model: 'fixed', protocol: 'openai-responses', routeId: 'fixture-compact',
      baseUrl: endpoint + '/v1', apiKey: 'fixture-key', maxTokens: 4096, contextWindow: 272_000 };
    const conversationId = 'compact-test';
    const registry = { id: 'work', path: cwd, sessionIds: [conversationId] };
    const options = { workerOnly: true, dataRoot: join(root, 'data'), externalSkillDirectory: join(root, 'external'),
      workspaceRegistry: { list: () => [registry], get: () => registry, archivedSessionIds: [] },
      models: { list: async () => [route], select: async () => route, resolve: async () => route } };
    service = await createWorkerService(options);
    async function send(text) {
      const result = await service.runProjectWorker({ conversationId, cwd, id: randomUUID(), text,
        fromProjectComposer: true, resolveModel: () => route });
      assert.equal(result.status, 'completed', result.error);
    }
    await send('Read prior.txt');
    assert.equal(observed.length, 2);
    assert.ok(observed[1].input.some(row => row.encrypted_content === 'sealed-initial'));
    const before = await inspectWorkerState(options.dataRoot);
    const initial = before.tasks.find(record => record.conversationId === conversationId && record.responsesReplay);
    assert.ok(initial?.sessionId);
    assert.ok(JSON.stringify(initial.responsesReplay).includes('sealed-initial'));
    phase = 'compacting';
    await send('/compact');
    assert.ok(observed.some(record => record.phase === 'compacting'));
    await service.close();
    service = await createWorkerService(options);
    phase = 'resumed';
    await send('Continue from the compressed conversation');
    const resumed = observed.at(-1);
    assert.equal(resumed.phase, 'resumed');
    assert.ok(JSON.stringify(resumed.input).includes('Finished reading fixture prior.txt.'));
    assert.ok(!JSON.stringify(resumed.input).includes('sealed-initial'));
    assert.ok(!resumed.input.some(row => row.call_id === 'toolu_old'));
    const session = await service.readWorkerSession({ conversationId, cwd, workerId: projectWorkerId });
    assert.ok(!/summary-internal|sealed-/u.test(JSON.stringify(session)));
    assert.ok(session.entries.some(entry => entry.text === 'done-resumed'));
    await service.close();
    service = undefined;
    const after = await inspectWorkerState(options.dataRoot);
    const records = after.tasks.filter(row => row.conversationId === conversationId);
    assert.ok(records.length >= 3);
    assert.ok(records.every(row => row.sessionId === initial.sessionId));
    assert.ok(!JSON.stringify(records.map(row => row.responsesReplay)).includes('sealed-initial'));
  });
