import assert from 'node:assert/strict';
import test from 'node:test';
import { convertResponsesResponse } from '../generated/worker/gateway-responses-stream.js';

const model = 'fixed-model';
const message = text => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
const completed = (output, extra) => ({ status: 'completed', output, ...extra });

test('Responses converts a complete answer and attributes cached and reasoning tokens only once', async () => {
  const json = completed([message('完成')], { id: 'bad response id', model: 'remote', usage: {
    input_tokens: 1200, input_tokens_details: { cached_tokens: 300 },
    output_tokens: 200, output_tokens_details: { reasoning_tokens: 80 }, cost_usd: 0.02,
  } });
  let reported;
  const answer = await convertResponsesResponse({ json }, { model, request: {},
    reportUsage: (usage, finished) => { reported = { usage, finished }; } });
  assert.match(answer.id, /^msg_[a-f0-9]{32}$/u);
  assert.equal(answer.model, model);
  assert.equal(answer.stop_reason, 'end_turn');
  assert.deepEqual(answer.content, [{ type: 'text', text: '完成' }]);
  assert.deepEqual(answer.usage, { input_tokens: 900, cache_read_input_tokens: 300, output_tokens: 200 });
  assert.deepEqual(reported, { finished: true, usage: { inputTokens: 1200, cacheReadTokens: 300,
    outputTokens: 200, reasoningTokens: 80, reportedPrice: { amount: 0.02, currency: 'USD' } } });
});

const tool = (id, name = 'Read', args = '{}') =>
  ({ type: 'function_call', id: 'fc_' + id, call_id: id, name, arguments: args });
const request = { tools: [{ type: 'function', name: 'Read' }, { type: 'function', name: 'Write' }] };

test('Responses submits an authorized, unique group of tool calls only after sanitized replay is ready', async () => {
  const output = [
    { ...message('A'), phase: 'commentary', debug: 'internal' },
    tool('first', 'Read', '{"name":"file"}'), tool('second'), message('B'),
  ];
  let replay;
  const answer = await convertResponsesResponse({ json: completed(output) }, { model, request,
    beforeDelivery: (_reply, items) => { replay = items; } });
  assert.equal(answer.stop_reason, 'tool_use');
  assert.deepEqual(answer.content, [{ type: 'text', text: 'A' },
    { type: 'tool_use', id: 'first', name: 'Read', input: { name: 'file' } },
    { type: 'tool_use', id: 'second', name: 'Read', input: {} }, { type: 'text', text: 'B' }]);
  assert.deepEqual(replay.map(item => item.type), ['message', 'function_call', 'function_call', 'message']);
  assert.equal(replay[0].phase, 'commentary');
  assert.equal(replay[0].debug, undefined);
  for (const [extra, items] of [
    [{ tool_choice: 'none' }, [tool('first')]],
    [{ tool_choice: 'required' }, [message('A')]],
    [{ tool_choice: { type: 'function', name: 'Write' } }, [tool('first')]],
    [{ parallel_tool_calls: false }, [tool('first'), tool('second')]],
    [{ input: [tool('first')] }, [tool('first')]],
    [{}, [tool('first'), tool('first')]], [{}, [tool('first'), tool('second', 'Shell')]],
    [{}, [tool('first'), tool('second', 'Read', '[]')]],
    [{}, [tool('first'), tool('second', 'Read', '')]],
    [{}, [tool('bad id')]], [{}, [tool('first'), { type: 'computer_call' }]],
  ]) {
    let offered = false;
    await assert.rejects(() => convertResponsesResponse({ json: completed(items) }, { model, request: { ...request, ...extra },
      beforeDelivery: () => { offered = true; } }));
    assert.equal(offered, false);
  }
});

test('Responses stops tools on refusal, truncation or failure, even when partial tool JSON was received', async () => {
  const partial = tool('partial', 'Read', '{');
  const denied = { type: 'message', content: [{ type: 'refusal', refusal: '不能执行' }] };
  const options = { model, request: { ...request, tool_choice: 'required' } };
  const refusal = await convertResponsesResponse({ json: completed([partial, denied]) }, options);
  assert.equal(refusal.stop_reason, 'refusal');
  assert.deepEqual(refusal.content, [{ type: 'text', text: '不能执行' }]);
  const limited = await convertResponsesResponse({ json: { status: 'incomplete', output: [partial],
    incomplete_details: { reason: 'max_output_tokens' } } }, options);
  assert.equal(limited.stop_reason, 'max_tokens');
  assert.deepEqual(limited.content, []);
  const error = { code: 'invalid_value', param: 'reasoning.effort', message: 'do-not-echo' };
  let failure;
  let reported;
  await assert.rejects(() => convertResponsesResponse({ json: { status: 'failed', error,
    usage: { input_tokens: 120, output_tokens: -1, input_tokens_details: { cached_tokens: 150 } } } }, {
    ...options, onError: reason => { failure = reason; }, reportUsage: (usage, finished) => { reported = { usage, finished }; },
  }), error => !error.message.includes('do-not-echo'));
  assert.equal(failure, error);
  assert.deepEqual(reported, { usage: { inputTokens: 120 }, finished: false });
  for (const json of [null, {}, completed([]), completed([{ ...tool('a'), status: 'incomplete' }]),
    { status: 'incomplete', incomplete_details: { reason: 'content_filter' }, output: [tool('a')] },
    { status: 'cancelled', output: [tool('a')] }, completed([message('A')], { error })]) {
    await assert.rejects(() => convertResponsesResponse({ json }, { model, request }));
  }
});

const frame = value => Buffer.from('data: ' + JSON.stringify(value) + '\n\n');
const finish = (output, extra) => ({ type: 'response.completed', response: completed(output, extra) });
const delta = (text, index = 0, sequence_number) => ({
  type: 'response.output_text.delta', output_index: index, content_index: 0, delta: text, sequence_number,
});

test('Responses accepts a split CRLF followed by the LF ending the first event', async () => {
  const stream = (async function* () {
    yield Buffer.from('data: {"type":"response.created","response":{"id":"r"}}\r');
    yield Buffer.from('\n');
    yield Buffer.concat([Buffer.from('\n'), frame(delta('你好'))]);
    yield frame(finish([message('你好')], { id: 'r' }));
  })();
  const events = [];
  const answer = await convertResponsesResponse({ stream }, { model, request, send: type => events.push(type) });
  assert.deepEqual(answer.content, [{ type: 'text', text: '你好' }]);
  assert.deepEqual(events, ['message_start', 'content_block_start', 'content_block_delta',
    'content_block_stop', 'message_delta', 'message_stop']);
});

test('Responses yields the first UTF-8 fragments before the next packet and emits only the missing suffix', async () => {
  const events = [];
  const text = () => events.flatMap(([, fields]) => fields?.delta?.text ?? []).join('');
  const stream = (async function* () {
    const data = Buffer.from(': server\r\nevent: response.output_text.delta\r\ndata: {"output_index":0,\r\ndata: "content_index":0,"delta":"半句","sequence_number":1}\r\n\r\n');
    for (const byte of data) yield Uint8Array.of(byte);
    assert.equal(text(), '半句');
    yield Buffer.concat([frame(delta('好', 0, 2)), frame(delta('好', 0, 2)), frame(delta('好', 0, 3)),
      frame({ type: 'response.output_text.done', output_index: 0, content_index: 0, text: '半句好好。' })]);
    assert.equal(text(), '半句好好。');
    yield frame(finish([message('半句好好。')]));
    throw new Error('Do not wait for EOF after a terminal event.');
  })();
  const answer = await convertResponsesResponse({ stream }, { model, request, send: (...event) => events.push(event) });
  assert.equal(text(), '半句好好。');
  assert.equal(events[0][1].message.id, answer.id);
  assert.deepEqual(events.map(([type]) => type), [
    'message_start', 'content_block_start', 'content_block_delta', 'content_block_delta', 'content_block_delta',
    'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop',
  ]);
});

const argument = (index, id, fragment) => ({
  type: 'response.function_call_arguments.delta', output_index: index, item_id: 'fc_' + id, delta: fragment,
});
const outputEvent = (index, item, done = false) => ({
  type: done ? 'response.output_item.done' : 'response.output_item.added', output_index: index, item,
});
const fromEvents = (...events) => (async function* () { for (const event of events) yield frame(event); })();

test('Responses keeps A, interleaved calls and C ordered, awaiting validated replay before any tool block', async () => {
  const events = [];
  const delivered = () => events.flatMap(([type, value]) => type === 'content_block_start'
    ? [value.content_block.id ?? 'text'] : []);
  const a = tool('a', 'Read', '{"x":1}');
  const b = tool('b');
  const output = [message('A'), a, b, message('C')];
  let saved = false;
  const stream = (async function* () {
    yield frame({ type: 'response.created', response: { id: 'resp_1', status: 'in_progress' } });
    assert.equal(events[0][0], 'message_start');
    yield frame(delta('A'));
    yield frame(outputEvent(0, message('A'), true));
    yield frame(outputEvent(1, { ...a, arguments: '' }));
    yield frame(outputEvent(2, { ...b, arguments: '' }));
    yield frame(argument(1, 'a', '{"x":'));
    yield frame(argument(2, 'b', '{}'));
    yield frame(outputEvent(2, b, true));
    yield frame(delta('C', 3));
    yield frame(argument(1, 'a', '1}'));
    yield frame({ type: 'response.function_call_arguments.done', item_id: a.id, output_index: 1, arguments: a.arguments });
    assert.deepEqual(delivered(), ['text']);
    yield frame(finish(output));
  })();
  const answer = await convertResponsesResponse({ stream }, { model, request,
    send: (...event) => {
      if (event[1]?.content_block?.type === 'tool_use') assert.equal(saved, true);
      events.push(event);
    },
    beforeDelivery: async (result, replay) => {
      assert.deepEqual(delivered(), ['text']);
      assert.deepEqual(replay.map(item => item.call_id ?? 'text'), ['text', 'a', 'b', 'text']);
      assert.equal(result.id, events[0][1].message.id);
      await Promise.resolve();
      saved = true;
    },
  });
  assert.equal(answer.stop_reason, 'tool_use');
  assert.deepEqual(delivered(), ['text', 'a', 'b', 'text']);
  assert.deepEqual(events.flatMap(([, value]) => value?.delta?.partial_json ?? value?.delta?.text ?? []), ['A', '{"x":1}', '{}', 'C']);
  assert.deepEqual(events.filter(([type]) => type === 'content_block_stop').map(([, e]) => e.index), [0, 1, 2, 3]);
});

test('Responses rejects conflicting snapshots, call identity and invalid termination before handing off any tool', async () => {
  const a = tool('a');
  const done = finish([a]);
  const start = outputEvent(0, { ...a, arguments: '' });
  for (const events of [
    [start, argument(0, 'a', '{"foo":'), done], [start, argument(0, 'b', '{}'), done],
    [start, finish([{ ...a, name: 'Write' }])], [start, finish([{ ...a, call_id: 'changed' }])],
    [start, finish([{ ...a, id: 'other' }])], [start, finish([message('A')])],
    [start, outputEvent(0, a, true), argument(0, 'a', '{}'), done],
    [delta('foo'), finish([message('bar'), a])], [delta('x', 2), done],
    [start, outputEvent(1, { type: 'computer_call' }), done],
    [start, { type: 'error', code: 'bad' }, done],
    [start, { type: 'response.failed', response: { status: 'failed' } }, done],
    [start, { type: 'response.completed', response: { status: 'in_progress', output: [a] } }],
    [start, { type: 'response.incomplete', response: completed([a]) }],
    [start, outputEvent(0, a, true)], [],
  ]) {
    const delivered = [];
    await assert.rejects(() => convertResponsesResponse({ stream: fromEvents(...events) }, { model, request,
      send: (type, value) => { if (type === 'message_stop' || value?.content_block?.type === 'tool_use') delivered.push(type); },
    }));
    assert.deepEqual(delivered, []);
  }
});

test('Responses streams public summaries apart from ordinary content, replay and private reasoning', async () => {
  const events = [];
  const summaries = [];
  const efforts = [];
  const reasoning = { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: '先看' }],
    encrypted_content: 'opaque', content: [{ type: 'reasoning_text', text: 'private' }] };
  const msg = { ...message('第一段'), id: 'msg_2' };
  const second = { type: 'output_text', text: '第二段' };
  const output = [reasoning, { ...msg, content: [...msg.content, second] }, tool('a')];
  let replay;
  const stream = (async function* () {
    yield frame(outputEvent(0, { type: 'reasoning', id: 'rs_1', summary: [] }));
    yield frame({ type: 'response.reasoning_text.delta', output_index: 0, delta: 'private' });
    yield frame({ type: 'response.reasoning_summary_text.delta', item_id: 'rs_1', output_index: 0, summary_index: 0, delta: '先' });
    assert.equal(summaries.map(e => e[1]).join(''), '先');
    yield frame({ type: 'response.reasoning_summary_text.done', item_id: 'rs_1', output_index: 0, summary_index: 0, text: '先看' });
    yield frame(outputEvent(0, reasoning, true));
    yield frame({ type: 'response.content_part.added', output_index: 1, content_index: 0, item_id: 'msg_2',
      part: { type: 'output_text', text: '' } });
    yield frame(delta('第一段', 1));
    yield frame({ type: 'response.content_part.done', output_index: 1, content_index: 0, item_id: 'msg_2', part: msg.content[0] });
    yield frame({ type: 'response.content_part.done', output_index: 1, content_index: 1, item_id: 'msg_2', part: second });
    assert.deepEqual(events.flatMap(([, e]) => e?.delta?.text ?? []), ['第一段', '第二段']);
    yield frame(finish(output, { reasoning: { effort: 'high' } }));
  })();
  const answer = await convertResponsesResponse({ stream }, { model, request,
    send: (...event) => events.push(event), onReasoning: (...args) => summaries.push(args), onEffort: value => efforts.push(value),
    beforeDelivery: (_, records) => { replay = records; } });
  assert.deepEqual(efforts, ['high']);
  assert.deepEqual(summaries, [[answer.id, '先'], [answer.id, '看']]);
  assert.deepEqual(replay[0], { type: 'reasoning', id: 'rs_1', summary: reasoning.summary, encrypted_content: 'opaque' });
  assert.doesNotMatch(JSON.stringify({ answer, events, summaries }), /private|opaque/u);
  assert.deepEqual(events.flatMap(([, e]) => e?.delta?.text ?? []), ['第一段', '第二段']);
});

test('Responses pings only on fresh buffered progress, including public summaries interleaved with tools', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const pings = [];
  const summaries = [];
  const progress = [];
  const stream = (async function* () {
    yield frame({ type: 'response.created', response: {} });
    yield frame(argument(0, 'a', '{'));
    now = 14_999;
    yield frame({ type: 'response.reasoning_summary_text.delta', output_index: 1, summary_index: 0, delta: '进' });
    assert.deepEqual(summaries, ['进']);
    now = 15_000;
    yield frame(argument(0, 'a', '}'));
    now = 35_000;
    yield Buffer.from(': keep-alive\n\n');
    yield frame({ type: 'response.in_progress', response: {} });
    assert.deepEqual(pings, [15_000]);
    yield frame({ type: 'response.reasoning_summary_text.delta', output_index: 1, summary_index: 0, delta: '度' });
    now = 55_000;
    yield frame({ type: 'response.reasoning_summary_text.delta', output_index: 1, summary_index: 0, delta: '' });
    yield frame(finish([tool('a'), { type: 'reasoning', id: 'rs', summary: [{ type: 'summary_text', text: '进度' }] }]));
  })();
  await convertResponsesResponse({ stream }, { model, request,
    send: type => { if (type === 'ping') pings.push(now); },
    onReasoning: (_, text) => summaries.push(text), onOutput: (_, kind) => progress.push(kind),
  });
  assert.deepEqual(pings, [15_000, 35_000]);
  assert.deepEqual(summaries, ['进', '度']);
  assert.deepEqual(progress, ['tool', 'reasoning', 'tool', 'reasoning']);
});

test('Responses keeps confirmed usage on interruption and cannot combine different response identifiers', async () => {
  const started = { type: 'response.created', response: { id: 'one' } };
  const counted = { type: 'response.in_progress', response: { id: 'one', usage: { input_tokens: 91 } } };
  for (const stream of [
    fromEvents(started, counted, delta('A')),
    fromEvents(started, counted, finish([tool('a')], { id: 'two' })),
    (async function* () { yield frame(counted); yield Buffer.from('data: [DONE]\n\n'); })(),
    (async function* () { yield frame(counted); yield Buffer.from('data: {"secret":"do-not-echo"\n\n'); })(),
  ]) {
    let report;
    const delivered = [];
    await assert.rejects(() => convertResponsesResponse({ stream }, { model, request,
      reportUsage: (usage, finished) => { report = { usage, finished }; },
      send: (type, value) => { if (type === 'message_stop' || value?.content_block?.type === 'tool_use') delivered.push(type); },
    }), error => !error.message.includes('do-not-echo'));
    assert.deepEqual(delivered, []);
    assert.deepEqual(report, { usage: { inputTokens: 91 }, finished: false });
  }
});

test('Responses converts terminal-only items to streaming blocks and reports real progress without exposing replay', async () => {
  for (const source of [
    { json: completed([message('A'), tool('t')]) },
    { stream: fromEvents(outputEvent(0, message('A'), true), finish([message('A'), tool('t')])) },
  ]) {
    const kinds = [], streamed = [];
    const answer = await convertResponsesResponse(source, { model, request, onOutput: (_, kind) => kinds.push(kind),
      send: (type, fields) => streamed.push({ type, ...fields }) });
    assert.deepEqual(kinds, ['text', 'tool']);
    assert.equal(streamed[0].message.id, answer.id);
    assert.deepEqual(streamed.flatMap(value => value.delta?.text ?? value.delta?.partial_json ?? []), ['A', '{}']);
    assert.equal(streamed.at(-1).type, 'message_stop');
  }
  const events = [];
  await assert.rejects(() => convertResponsesResponse({ json: completed([tool('t')]) }, { model, request,
    send: type => events.push(type), beforeDelivery: async () => { throw new Error('Persistence failed.'); },
  }), /Persistence failed/u);
  assert.ok(!events.includes('content_block_start'));
  assert.ok(!events.includes('message_stop'));
});

test('Responses preserves necessary earlier item metadata when the final snapshot omits it', async () => {
  const reasoning = { type: 'reasoning', id: 'rs1', summary: [{ type: 'summary_text', text: '查看' }], encrypted_content: 'opaque' };
  const msg = { ...message('👀'), phase: 'commentary' };
  const stream = fromEvents(outputEvent(0, reasoning, true), outputEvent(1, msg, true),
    finish([{ type: 'reasoning' }, message('👀'), tool('t')]));
  let replay;
  const answer = await convertResponsesResponse({ stream }, { model, request, beforeDelivery: (_, output) => { replay = output; } });
  assert.deepEqual(replay[0], reasoning);
  assert.equal(replay[1].phase, 'commentary');
  assert.equal(answer.content[0].text, '👀');
  assert.ok(!JSON.stringify(answer).includes('opaque'));
});

test('Responses stops unsafe or oversized groups before exposing even their first tool to the SDK', async () => {
  const valid = tool('valid');
  const args = '{"n":' + '['.repeat(15000) + '1' + ']'.repeat(15000) + '}';
  const max = 8 * 1024 * 1024;
  for (const source of [
    { json: completed([valid, tool('large', 'Read', '{"a":"' + 'x'.repeat(max) + '"}')]) },
    { json: completed([valid, tool('deep', 'Read', args)]) },
    { json: completed([valid, tool('nonfinite', 'Read', '{"n":1e9999}')]) },
    { json: completed(Array.from({ length: 129 }, (_, index) => tool('a' + index))) },
    { stream: fromEvents({ type: 'response.web_search_call.in_progress', output_index: 0 }, finish([valid])) },
    { stream: fromEvents(delta('x', 1024), finish([valid])) },
    { stream: fromEvents(delta('x'.repeat(max)), finish([valid])) },
  ]) {
    const tools = [];
    await assert.rejects(() => convertResponsesResponse(source, { model, request,
      send: (_, fields) => { if (fields?.content_block?.type === 'tool_use') tools.push(fields.content_block); },
    }));
    assert.deepEqual(tools, []);
  }
});

test('Responses recognizes a single omitted content index and a known item ID without guessing a tool owner', async () => {
  const part = { type: 'response.output_text.delta', output_index: 0, delta: '好🙂' };
  const msg = message(part.delta);
  const a = tool('a');
  const bytes = frame(part);
  const offset = bytes.indexOf(Buffer.from('🙂')) + 1;
  const stream = (async function* () {
    yield bytes.subarray(0, offset);
    yield bytes.subarray(offset);
    yield frame(outputEvent(1, { ...a, arguments: '' }));
    yield frame({ type: 'response.function_call_arguments.delta', item_id: a.id, delta: '{}' });
    yield frame({ type: 'response.completed', response: { output: [msg, a] } });
  })();
  const answer = await convertResponsesResponse({ stream }, { model, request });
  assert.equal(answer.content[0].text, '好🙂');
  assert.equal(answer.content[1].id, 'a');
  const unknown = fromEvents({ type: 'response.function_call_arguments.delta', item_id: 'fc_other', delta: '{}' }, finish([a]));
  await assert.rejects(() => convertResponsesResponse({ stream: unknown }, { model, request }));
});

test('Responses stops incomplete generation with max_tokens even if the terminal item drops unfinished calls', async () => {
  const reasoning = { type: 'reasoning', id: 'r', summary: [{ type: 'summary_text', text: '准备' }] };
  for (const prefix of [[reasoning], [message('部分')]]) {
    const stream = fromEvents(outputEvent(0, prefix[0], true), argument(1, 'a', '{"partial":'),
      { type: 'response.incomplete', response: {
        status: 'incomplete', output: prefix, incomplete_details: { reason: 'max_output_tokens' },
        usage: { input_tokens: 11, output_tokens: 100, output_tokens_details: { reasoning_tokens: 100 } },
      } });
    const blocks = [];
    const answer = await convertResponsesResponse({ stream }, { model, request,
      send: (type, fields) => { if (type === 'content_block_start') blocks.push(fields.content_block.type); } });
    assert.equal(answer.stop_reason, 'max_tokens');
    assert.equal(answer.usage.output_tokens, 100);
    assert.deepEqual(blocks, prefix[0] === reasoning ? [] : ['text']);
  }
});

test('Responses accepts only assistant output and rejects contradictory item completion before invoking tools', async () => {
  const a = tool('a');
  for (const stream of [
    fromEvents(finish([{ ...message('A'), role: 'system' }, a])),
    fromEvents(outputEvent(0, { ...a, status: 'failed' }, true), finish([a])),
    fromEvents({ type: 'response.in_progress', response: { status: 'failed', error: { code: 'failed' } } }, finish([a])),
    fromEvents(finish([a], { incomplete_details: { reason: 'max_output_tokens' } })),
  ]) {
    const calls = [];
    await assert.rejects(() => convertResponsesResponse({ stream }, { model, request,
      send: (_, fields) => { if (fields?.content_block?.type === 'tool_use') calls.push(fields.content_block); },
    }));
    assert.deepEqual(calls, []);
  }
});

test('Responses gives a streamed refusal priority over incomplete tools without duplicating text', async () => {
  const part = { type: 'refusal', refusal: '拒绝执行' };
  const msg = { type: 'message', content: [part] };
  const stream = fromEvents({ type: 'response.refusal.delta', output_index: 0, content_index: 0, delta: '拒绝' },
    { type: 'response.refusal.done', output_index: 0, content_index: 0, refusal: part.refusal },
    finish([msg, { ...tool('a'), arguments: '{', status: 'incomplete' }]));
  const events = [];
  const answer = await convertResponsesResponse({ stream }, { model, request, send: (...event) => events.push(event) });
  assert.equal(answer.stop_reason, 'refusal');
  assert.equal(events.flatMap(([, e]) => e?.delta?.text ?? []).join(''), '拒绝执行');
  assert.ok(!events.some(([, e]) => e?.content_block?.type === 'tool_use'));
});

test('Responses accepts empty part placeholders before real summary and text deltas, never a missing delta', async () => {
  const part = { type: 'summary_text' };
  const events = [
    { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: 'rs_test', summary: [] } },
    { type: 'response.reasoning_summary_part.added', output_index: 0, summary_index: 0, part },
    { type: 'response.reasoning_summary_text.delta', output_index: 0, summary_index: 0, delta: '摘要' },
    { type: 'response.content_part.added', output_index: 1, content_index: 0, part: { type: 'output_text' } },
    delta('回复', 1),
    { type: 'response.output_text.done', output_index: 1, content_index: 0, text: '回复' },
    { type: 'response.content_part.done', output_index: 1, content_index: 0 },
    finish([{ type: 'reasoning', summary: [{ ...part, text: '摘要' }] }, message('回复')]),
  ];
  const fragments = [];
  const answer = await convertResponsesResponse({ stream: events.map(frame) }, {
    model, request, onReasoning: (_id, fragment) => fragments.push(fragment),
  });
  assert.equal(answer.content[0].text, '回复');
  assert.deepEqual(fragments, ['摘要']);
  delete events[2].delta;
  await assert.rejects(() => convertResponsesResponse({ stream: events.map(frame) }, { model, request }));
});
