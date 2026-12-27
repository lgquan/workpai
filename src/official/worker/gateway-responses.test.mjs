import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { startWorkerGateway } from './gateway.mjs';
import { createExecutionStatus } from './execution-status.mjs';
import { createResponsesReplay } from '../generated/worker/gateway-responses-replay.js';
import { listenFetchCompatiblePort } from '../fetch-port.mjs';

const user = { role: 'user', content: '你好' };
const text = (value = '蓝色') => ({ type: 'message', role: 'assistant', status: 'completed',
  content: [{ type: 'output_text', text: value, annotations: [] }] });
const complete = (...output) => ({ id: 'resp_test', status: 'completed', output,
  usage: { input_tokens: 1200, input_tokens_details: { cached_tokens: 300 },
    output_tokens: 200, output_tokens_details: { reasoning_tokens: 80 } } });
const event = (type, fields) => `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
const reader = { name: 'Read', input_schema: { type: 'object', properties: { path: { type: 'string' } } } };
const call = (id = 'call_42') => ({ id: `fc_${id}`, type: 'function_call', call_id: id, name: 'Read', arguments: '{"path":"a"}' });

async function fixture(t, output, options = {}) {
  const requests = [], samples = [], usages = [], receipts = [], reasoning = [], ended = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks));
    requests.push({ url: req.url, auth: req.headers.authorization, input });
    if (typeof output === 'function') return output(res, input, requests.length);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(output));
  });
  const port = await listenFetchCompatiblePort(server, '127.0.0.1');
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  const gateway = await startWorkerGateway({
    protocol: 'openai-responses', apiKey: 'fixture-key', model: 'fixed', maxTokens: 512,
    baseUrl: `http://127.0.0.1:${port}/proxy/v1/responses/`,
    onRequest: row => samples.push(row), onUsage: row => usages.push(row), onReceipt: row => receipts.push(row),
    onReasoning: row => reasoning.push(row), onReasoningEnd: row => ended.push(row), ...options,
  });
  t.after(() => gateway.close());
  const send = (body = {}, key = gateway.apiKey, path = '/v1/messages') => fetch(gateway.baseUrl + path, {
    method: 'POST', headers: { 'x-api-key': key, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'ignored', max_tokens: 900, messages: [user], ...body }),
    signal: AbortSignal.timeout(6000),
  });
  return { gateway, send, endpoint: `http://127.0.0.1:${port}`, requests, samples, usages, receipts, reasoning, ended };
}

test('Responses route uses the selected endpoint and returns a Messages answer with exactly one usage receipt', async t => {
  const f = await fixture(t, complete(text()), { reasoning: { effort: 'high' } });
  assert.equal((await f.send({}, 'bad')).status, 401);
  assert.equal((await f.send({}, undefined, '/v1/messages/count_tokens')).status, 404);
  const reply = await f.send();
  assert.equal(reply.status, 200);
  const answer = await reply.json();
  assert.equal(f.requests.length, 1);
  const { url, auth, input } = f.requests[0];
  assert.equal(url, '/proxy/v1/responses');
  assert.equal(auth, 'Bearer fixture-key');
  assert.equal(input.model, 'fixed');
  assert.equal(input.store, false);
  assert.equal(input.max_output_tokens, 512);
  assert.equal(input.reasoning.effort, 'high');
  assert.equal(input.messages, undefined);
  assert.equal(answer.stop_reason, 'end_turn');
  assert.deepEqual(answer.content, [{ type: 'text', text: '蓝色' }]);
  assert.equal(answer.usage.input_tokens, 900);
  assert.equal(answer.usage.cache_read_input_tokens, 300);
  assert.equal(f.samples[0].assistantId, answer.id);
  assert.equal(f.samples[0].context.usedTokens, 1200);
  assert.equal(f.receipts.length, 1);
  assert.equal(f.receipts[0].success, true);
  assert.deepEqual(f.usages, [{ inputTokens: 1200, outputTokens: 200, cacheReadTokens: 300, reasoningTokens: 80, complete: true }]);
});

test('Responses rejects an unsupported reasoning.effort explicitly without leaking upstream data', async t => {
  const rejections = [];
  const f = await fixture(t, res => res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({
    error: { param: 'reasoning.effort', code: 'unsupported_value', message: 'do not expose private text' },
  })), { reasoning: { effort: 'high' }, onReasoningRejection: () => rejections.push(true) });
  const reply = await f.send();
  assert.equal(reply.status, 400);
  assert.match((await reply.json()).error.message, /推理档位/u);
  assert.equal(rejections.length, 1);
  assert.equal(f.requests.length, 1);
  assert.equal(f.receipts[0].success, false);
});

test('Responses SSE flushes partial text and retains a sanitized failure without starting a tool', async t => {
  const frontier = Promise.withResolvers();
  t.after(() => frontier.resolve());
  const f = await fixture(t, async res => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(event('response.output_text.delta', { output_index: 0, content_index: 0, item_id: 'msg_1', delta: '前半句' }));
    await frontier.promise;
    res.end(event('response.failed', { response: { status: 'failed',
      error: { code: 'context_length_exceeded', message: 'never expose fixture text' } } }));
  });
  const result = await f.send({ stream: true });
  const reader = result.body.pipeThrough(new TextDecoderStream()).getReader();
  let wire = '';
  while (!wire.includes('前半句')) {
    const { value, done } = await reader.read();
    assert.equal(done, false);
    wire += value;
  }
  frontier.resolve();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    wire += value;
  }
  assert.match(wire, /event: error/);
  assert.match(wire, /Prompt is too long/);
  assert.doesNotMatch(wire, /message_stop|never expose|tool_use/);
  assert.equal(f.receipts[0].success, false);
});

test('a dropped Responses socket after the first fragment retains the interrupted-reply warning', async t => {
  const runtime = {};
  const status = createExecutionStatus({ runtime, signal: t.signal, publish() {} });
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  const f = await fixture(t, async res => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(event('response.output_text.delta', { output_index: 0, content_index: 0, delta: '断开前' }));
    await release.promise;
    res.destroy();
  }, { onModelActivity: status.onModelActivity });
  const reply = await f.send({ stream: true });
  let wire = '';
  for await (const chunk of reply.body.pipeThrough(new TextDecoderStream())) {
    wire += chunk;
    if (wire.includes('断开前')) release.resolve();
  }
  assert.match(wire, /断开前[\s\S]*event: error/);
  assert.doesNotMatch(wire, /message_stop/);
  assert.deepEqual(f.usages[0].responseFailure, { stage: 'stream', stream: true, upstreamStatus: 200, gatewayStatus: 200, hadOutput: true });
  status.onExecution({ type: 'execution', stage: 'retrying-model' });
  assert.equal(runtime.execution.retryReason, 'stream-interrupted');
  assert.equal(status.retryCandidate(), undefined);
});

test('Responses keeps the failed first attempt separate from a successful retry and never records raw events', async t => {
  const f = await fixture(t, (res, _, attempt) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (attempt === 1) return res.end(event('error', { error: { message: 'private upstream detail' } }));
    res.end(event('response.completed', { response: complete(text()) }));
  });
  const first = await f.send({ stream: true });
  assert.equal(first.status, 502);
  assert.doesNotMatch(await first.text(), /private upstream detail/);
  const retry = await f.send({ stream: true });
  assert.match(await retry.text(), /message_stop/);
  assert.equal(f.requests.length, 2);
  assert.deepEqual(f.usages[0], { complete: false, responseFailure: {
    stage: 'upstream-event', stream: true, upstreamStatus: 200, gatewayStatus: 502, hadOutput: false, event: 'error', category: 'unknown',
  } });
  assert.equal(f.usages[1].responseFailure, undefined);
  assert.equal(f.usages[1].inputTokens, 1200);
  assert.deepEqual(f.receipts.map(row => row.success), [false, true]);
  assert.doesNotMatch(JSON.stringify([f.usages, f.samples, f.receipts]), /private upstream detail/);
});

test('Responses separates stream decoding, missing termination and successful answers with missing usage', async t => {
  const packets = ['data: secret junk\n\n', 'event: error\ndata: {"type":"response.failed"}\n\n', '',
    event('response.completed', { response: { ...complete(text()), usage: undefined } })];
  const f = await fixture(t, res => res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(packets.shift()));
  for (const stage of ['malformed-frame', 'event-type', 'missing-terminal']) {
    const reply = await f.send({ stream: true });
    assert.equal(reply.status, 502);
    assert.deepEqual(f.usages.at(-1).responseFailure, { stage, stream: true, upstreamStatus: 200, gatewayStatus: 502, hadOutput: false });
    assert.doesNotMatch(await reply.text(), /secret junk/);
  }
  assert.match(await (await f.send({ stream: true })).text(), /message_stop/);
  assert.deepEqual(f.usages.at(-1), { complete: false });
  assert.equal(f.receipts.at(-1).success, true);
});

test('Responses maps explicit errors before the first event to their HTTP equivalent without exposing provider strings', async t => {
  for (const [code, expected, category] of [
    ['invalid_request_error', 400, 'request'], ['invalid_api_key', 401, 'auth'],
    ['insufficient_quota', 402, 'quota'], ['rate_limit_exceeded', 429, 'rate-limit'], ['server_error', 502, 'server'],
    ['private-provider-code', 502, 'unknown'],
  ]) {
    const error = { code, message: 'never persist' };
    const f = await fixture(t, res => res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      .end(event('response.failed', { response: { status: 'failed', error } })));
    const reply = await f.send({ stream: true });
    assert.equal(reply.status, expected, code);
    assert.deepEqual(f.usages[0].responseFailure, {
      stage: 'upstream-event', stream: true, upstreamStatus: 200, gatewayStatus: expected, hadOutput: false, event: 'response.failed', category,
    });
    assert.doesNotMatch(JSON.stringify([await reply.text(), f.usages, f.samples]), /private-provider-code|never persist/);
  }
});

test('BeatAPI Flash forwards identical streaming retries unchanged and accepts a provider JSON response', async t => {
  const local = globalThis.fetch;
  const seen = [];
  t.mock.method(globalThis, 'fetch', (url, init) => {
    if (new URL(url).hostname === '127.0.0.1') return local(url, init);
    assert.equal(String(url), 'https://api.beatapi.io/v1/responses');
    const body = JSON.parse(init.body);
    seen.push({ body, accept: init.headers.Accept });
    if (seen.length === 1) return new Response(event('response.failed', { response: {
      status: 'failed', error: { code: 'server_error' },
    } }), { headers: { 'content-type': 'text/event-stream' } });
    return Response.json(complete(text('第二次正常')));
  });
  const f = await fixture(t, {}, { baseUrl: 'https://api.beatapi.io/v1', model: 'deepseek-v4.1-flash' });
  const input = { stream: true, tools: [reader] };
  assert.equal((await f.send(input)).status, 502);
  assert.equal(seen.length, 1);
  const retry = await f.send(input);
  assert.equal(retry.status, 200);
  assert.match(retry.headers.get('content-type'), /text\/event-stream/);
  const wire = await retry.text();
  assert.match(wire, /第二次正常/);
  assert.equal(wire.match(/event: message_stop/g)?.length, 1);
  assert.equal(seen[0].body.stream, true);
  assert.equal(seen[0].accept, 'text/event-stream');
  assert.deepEqual(seen[1], seen[0]);
  const manual = await f.send({ ...input, stream: false });
  assert.equal((await manual.json()).content[0].text, '第二次正常');
  assert.deepEqual(seen[2], { body: { ...seen[0].body, stream: false }, accept: 'application/json' });
  assert.deepEqual(f.receipts.map(row => row.success), [false, true, true]);
  assert.equal(f.usages[1].responseFailure, undefined);
});

test('an actual HTTP rejection on a streaming retry stays terminal and gives a safe reason without blaming credentials', async t => {
  const local = globalThis.fetch;
  const seen = [];
  let param;
  t.mock.method(globalThis, 'fetch', (url, init) => {
    if (new URL(url).hostname === '127.0.0.1') return local(url, init);
    seen.push(JSON.parse(init.body).stream);
    if (seen.length === 2) return Response.json({ error: { code: 'invalid_request_error', param, message: 'private upstream details' } },
      { status: 400 });
    return new Response(event('error', { code: 'server_error' }), { headers: { 'content-type': 'text/event-stream' } });
  });
  for (param of [undefined, 'stream', 'tools', 'private-field']) {
    const status = createExecutionStatus({ runtime: {}, signal: t.signal, publish() {} });
    const f = await fixture(t, {}, { baseUrl: 'https://api.beatapi.io/v1', model: 'deepseek-v4.1-flash',
      onModelActivity: status.onModelActivity, onReasoningRejection: status.onReasoningRejection });
    const first = await f.send({ stream: true });
    assert.equal(first.status, 502);
    const retry = await f.send({ stream: true });
    assert.equal(retry.status, 400);
    assert.deepEqual(seen, [true, true]);
    assert.equal(status.retryCandidate(), undefined);
    const message = status.failure(new Error())?.error ?? '';
    assert.match(message, param === 'tools' ? /工具定义/ : param === 'stream' ? /stream/ : /Responses.*HTTP 400/);
    assert.doesNotMatch(JSON.stringify([message, await retry.text(), f.usages]), /账户|密钥|private/);
    const failure = f.usages[1].responseFailure;
    assert.equal(failure.stage, 'http');
    assert.equal(failure.stream, true);
    assert.equal(failure.category, 'request');
    assert.equal(failure.rejection, param === 'stream' || param === 'tools' ? param : undefined);
    assert.equal(failure.upstreamStatus, 400);
    assert.equal(failure.gatewayStatus, 400);
    assert.equal(failure.hadOutput, false);
    seen.length = 0;
  }
});

test('a rejected SDK fallback keeps the original failure and records the transport actually requested', async t => {
  const status = createExecutionStatus({ runtime: {}, signal: t.signal, publish() {} });
  const f = await fixture(t, (res, input) => {
    if (input.stream) return res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      .end(event('error', { code: 'server_error' }));
    res.writeHead(400, { 'Content-Type': 'application/json' }).end('{}');
  }, { onModelActivity: status.onModelActivity, onReasoningRejection: status.onReasoningRejection });
  assert.equal((await f.send({ stream: true })).status, 502);
  assert.equal((await f.send({ stream: false })).status, 400);
  assert.equal(status.failure(new Error()).diagnostic, 'stream-interrupted');
  assert.deepEqual(f.usages.map(row => row.responseFailure.stream), [true, false]);
});

test('Responses preserves SDK streaming after cancellation, reported usage, partial output and other errors', async t => {
  const local = globalThis.fetch;
  let packet;
  const seen = [];
  t.mock.method(globalThis, 'fetch', (url, init) => {
    if (new URL(url).hostname === '127.0.0.1') return local(url, init);
    seen.push(JSON.parse(init.body).stream);
    return typeof packet === 'string' ? new Response(packet, { headers: { 'content-type': 'text/event-stream' } })
      : Response.json(packet);
  });
  const transient = event('error', { code: 'server_error' });
  for (const [wire, first, second, model = 'deepseek-v4.1-flash'] of [
    [event('response.created', {}) + transient],
    [event('response.output_text.delta', { output_index: 0, content_index: 0, delta: '已输出' }) + transient],
    [event('response.failed', { response: { status: 'failed', usage: { input_tokens: 20 }, error: { code: 'server_error' } } })],
    [event('error', { code: 'server_error', usage: { input_tokens: 20 } })],
    [event('error', { error: { code: 'server_error', usage: { output_tokens: 1 } } })],
    [event('error', { code: 'server_error', usage: { total_tokens: 20 } })],
    [event('error', { code: 'server_error', cost_usd: 0.005 })],
    [event('error', { code: 'rate_limit_exceeded' })],
    [event('response.cancelled', { response: { status: 'cancelled' } })],
    [event('response.failed', { response: { status: 'cancelled', error: { code: 'server_error' } } })],
    [{ status: 'cancelled', error: { code: 'server_error' } }],
    [{ status: 'failed', error: { code: 'server_error' } }],
    [transient, {}, { messages: [{ role: 'user', content: '另一条' }] }],
    [transient, { messages: [user, { role: 'assistant', content: '回答' }, user] }],
    [transient, {}, {}, 'gpt-6.1-terra'],
  ]) {
    const f = await fixture(t, {}, { baseUrl: 'https://api.beatapi.io/v1', model });
    packet = wire;
    await (await f.send({ stream: true, ...first })).text();
    assert.equal(f.receipts[0].success, false);
    packet = event('response.completed', { response: complete(text()) });
    await (await f.send({ stream: true, ...(second ?? first) })).text();
    assert.deepEqual(seen.splice(0), [true, true]);
  }
});

test('Responses keeps cancellation and reported costs on failed events without treating either as an answer', async t => {
  for (const [packet, expected] of [
    [event('response.failed', { response: { status: 'cancelled', error: { code: 'server_error' } } }),
      { event: 'response.cancelled' }],
    [{ status: 'cancelled' }, { event: 'response.cancelled' }],
    [event('error', { error: { code: 'server_error', usage: { output_tokens: 1 } }, usage: { input_tokens: 20 },
      cost_usd: 0.005 }), { event: 'error', inputTokens: 20, outputTokens: 1, reportedPrice: { amount: 0.005, currency: 'USD' } }],
  ]) {
    const f = await fixture(t, typeof packet === 'string' ? res => res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      .end(packet) : packet);
    const reply = await f.send({ stream: true });
    assert.equal(reply.status, 502);
    const { responseFailure, ...usage } = f.usages[0];
    assert.deepEqual({ event: responseFailure.event, ...usage }, { ...expected, complete: false });
    assert.equal(f.receipts[0].success, false);
  }
});

test('Responses diagnostics record only validated reasoning effort values when the service disagrees', async t => {
  for (const effort of ['low', 'arbitrary upstream text']) {
    const f = await fixture(t, { ...complete(text()), reasoning: { effort } }, { reasoning: { effort: 'high' } });
    assert.equal((await f.send()).status, 200);
    assert.deepEqual(f.samples[0].reasoningEffort, effort === 'low' ? { requested: 'high', reported: 'low' } : undefined);
    assert.doesNotMatch(JSON.stringify(f.samples), /arbitrary upstream/);
  }
});

const sealed = value => ({ type: 'reasoning', id: 'rs_test', summary: [], encrypted_content: value });
const result = (tool_use_id, content) => ({ type: 'tool_result', tool_use_id, content });

test('Responses binds replay to one gateway and one complete group even when parallel tool results arrive in reverse', async t => {
  const runs = await Promise.all(['one', 'two'].map(async name => {
    const f = await fixture(t, (res, _, index) => {
      const first = complete(sealed(name), { ...text('开始'), phase: 'commentary' }, call('a'), call('b'));
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(index === 1 ? first : complete(text())));
    });
    const first = await (await f.send({ tools: [reader] })).json();
    assert.equal(first.stop_reason, 'tool_use');
    assert.deepEqual(first.content.slice(1).map(block => block.id), ['a', 'b']);
    const messages = [user, { role: 'assistant', content: first.content },
      { role: 'user', content: [result('b', '第二个'), result('a', '第一个')] }];
    const reply = await f.send({ tools: [reader], messages });
    assert.equal(reply.status, 200);
    const input = f.requests[1].input.input;
    assert.deepEqual(input.filter(item => item.type === 'reasoning'), [sealed(name)]);
    assert.deepEqual(input.map(row => row.type ?? row.role),
      ['user', 'reasoning', 'assistant', 'function_call', 'function_call', 'function_call_output', 'function_call_output']);
    assert.equal(input[2].phase, 'commentary');
    assert.deepEqual(input.slice(-2).map(row => [row.call_id, row.output]), [['b', '第二个'], ['a', '第一个']]);
    first.content[1].input.path = 'substituted';
    const conflict = await f.send({ tools: [reader], messages });
    assert.equal(conflict.status, 400);
    assert.match((await conflict.json()).error.message, /无法恢复/);
    assert.equal(f.requests.length, 2);
    return { first, samples: f.samples, receipts: f.receipts };
  }));
  assert.doesNotMatch(JSON.stringify(runs), /encrypted_content|rs_test|fc_a|fixture-key/);
});

test('Responses refuses unavailable tools and filters the SDK skill listing before sending', async t => {
  const f = await fixture(t, complete(text()), { excludedTools: new Set(['Write']) });
  f.gateway.setSkillFilter(name => name === 'enabled');
  const tools = [reader, { ...reader, name: 'Write' }];
  const bad = await f.send({ tools, tool_choice: { type: 'tool', name: 'Write' } });
  assert.equal(bad.status, 400);
  assert.equal(f.requests.length, 0);
  const reminder = '<system-reminder>\nThe following skills are available for use with the Skill tool:\n\n- enabled: first\n- unavailable: other\n</system-reminder>';
  const good = await f.send({ tools, messages: [{ role: 'user', content: [
    { type: 'text', text: reminder }, { type: 'text', text: '继续' },
  ] }] });
  assert.equal(good.status, 200);
  assert.deepEqual(f.requests[0].input.tools.map(tool => tool.name), ['Read']);
  assert.match(JSON.stringify(f.requests[0].input), /enabled: first/);
  assert.doesNotMatch(JSON.stringify(f.requests[0].input), /unavailable/);
});

test('Responses cancellation closes an unfinished upstream tool stream without delivering the call', async t => {
  const closed = Promise.withResolvers();
  const controller = new AbortController();
  const f = await fixture(t, res => {
    res.once('close', closed.resolve);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(event('response.output_item.added', { output_index: 0, item: call() }));
  }, { signal: controller.signal });
  const reply = await f.send({ tools: [reader], stream: true });
  const stream = reply.body.getReader();
  const { value } = await stream.read();
  assert.doesNotMatch(Buffer.from(value).toString(), /tool_use|message_stop/);
  controller.abort();
  await f.gateway.close();
  await closed.promise;
  assert.equal(f.receipts.length, 1);
  assert.equal(f.receipts[0].success, false);
  assert.equal(f.usages[0].complete, false);
});

test('Responses identifies rejected history and function definitions in HTTP and streamed errors without raw details', async t => {
  for (const [param, message] of [['input[2].encrypted_content', /无法恢复/], ['tools[0].parameters', /工具定义/]]) {
    for (const stream of [false, true]) {
      const errors = [];
      const f = await fixture(t, res => {
        const error = { code: 'invalid_request_error', param, message: 'private upstream details' };
        if (stream) res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          .end(event('response.created', {}) + event('response.failed', { response: { status: 'failed', error } }));
        else res.writeHead(422, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error }));
      }, { onReasoningRejection: error => errors.push(error) });
      const reply = await f.send({ tools: [reader], stream });
      const wire = await reply.text();
      assert.match(wire, message);
      assert.match(errors[0], message);
      assert.doesNotMatch(wire, /private upstream details|message_stop/);
      assert.equal(f.receipts[0].success, false);
    }
  }
});

test('only BeatAPI restores a public summary item without encrypted content before its function call', async t => {
  const local = globalThis.fetch;
  const summary = { type: 'reasoning', id: 'rs_public', summary: [{ type: 'summary_text', text: '查阅文件' }] };
  for (const host of ['api.beatapi.io', 'other.invalid']) {
    const seen = [];
    const mock = t.mock.method(globalThis, 'fetch', (url, init) => {
      if (new URL(url).hostname === '127.0.0.1') return local(url, init);
      assert.equal(String(url), 'https://' + host + '/v1/responses');
      seen.push(JSON.parse(init.body));
      return Response.json(seen.length === 1 ? complete({ ...summary, content: 'never-forward' }, call()) : complete(text()));
    });
    try {
      const f = await fixture(t, {}, { baseUrl: 'https://' + host + '/v1' });
      const first = await (await f.send({ tools: [reader] })).json();
      const last = await f.send({ tools: [reader], messages: [user, { role: 'assistant', content: first.content },
        { role: 'user', content: [result('call_42', '7319')] }] });
      assert.equal(last.status, 200);
      assert.deepEqual(seen[1].input.filter(item => item.type === 'reasoning'), host === 'api.beatapi.io' ? [summary] : []);
      assert.doesNotMatch(JSON.stringify(seen), /never-forward/);
      assert.equal(f.samples[0].protocol, 'openai-responses');
      assert.equal(f.samples[0].model, 'fixed');
      assert.equal(f.samples[0].httpStatus, 200);
      assert.equal(f.samples[0].stopReason, 'tool_use');
      assert.equal(f.samples[0].toolCalls, 1);
    } finally { mock.mock.restore(); }
  }
});

test('Responses declines a tool if its protocol data cannot be saved and ignores damaged data only after a fresh session', async t => {
  const replay = createResponsesReplay([], async () => { throw new Error('fixture-storage-details'); });
  const f = await fixture(t, complete(sealed('opaque-storage'), call()), { responsesReplay: replay });
  const failure = await f.send({ stream: true, tools: [reader] });
  const wire = await failure.text();
  assert.match(wire, /无法恢复/);
  assert.doesNotMatch(wire, /tool_use|storage-details|opaque-storage/);
  assert.equal(f.receipts[0].success, false);
  for (const record of [{ version: 1, groups: [{}] }, { version: 2, groups: [] }]) {
    const broken = createResponsesReplay([record]);
    assert.throws(() => broken.apply([call()]), /无法恢复/);
    await assert.rejects(async () => broken.capture('assistant', [sealed('abc'), call()], t.signal), /无法恢复/);
    broken.reset();
    assert.deepEqual(broken.apply([call()]), [call()]);
  }
});

test('Responses enforces replay size limits and keeps live calls through partial compaction', async t => {
  const replay = createResponsesReplay();
  await replay.capture('first', [sealed('first'), call('a')], t.signal);
  await replay.capture('second', [sealed('second'), call('b')], t.signal);
  await replay.compact(t.signal);
  await replay.prune([call('b')], t.signal);
  assert.deepEqual(replay.apply([call('a'), call('b')]), [call('a'), sealed('second'), call('b')]);
  await assert.rejects(async () => replay.capture('large', [sealed('x'.repeat(4 * 1024 * 1024)), call('c')], t.signal), /无法恢复/);
});

test('Responses will not follow a redirect with credentials or forward an oversized SDK request', async t => {
  const target = await fixture(t, complete(text()));
  const f = await fixture(t, res => res.writeHead(307, { Location: target.endpoint + '/responses' }).end());
  const oversized = await f.send({ messages: [{ role: 'user', content: 'a'.repeat(16 * 1024 * 1024) }] });
  assert.equal(oversized.status, 413);
  assert.equal(f.requests.length, 0);
  assert.equal((await f.send()).status, 502);
  assert.equal(f.requests.length, 1);
  assert.equal(target.requests.length, 0);
  assert.equal(f.receipts.length, 1);
});
