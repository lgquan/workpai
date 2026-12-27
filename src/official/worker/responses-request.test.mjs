import assert from 'node:assert/strict';
import { test } from 'node:test';
import { toResponsesRequest } from '../generated/worker/gateway-responses-request.js';

const prompt = { role: 'user', content: '你好！' };
const request = { messages: [prompt], max_tokens: 200 };

test('Responses uses the bound model, SDK stream mode and the lower output budget without leaking SDK fields', () => {
  const body = toResponsesRequest({
    ...request, model: 'sdk-model', stream: true, stream_options: { include_usage: true },
    store: true, previous_response_id: 'old', reasoning_effort: 'high', metadata: { user_id: 'private' },
    thinking: { type: 'adaptive' }, temperature: 1, top_p: 1, stop_sequences: [],
  }, 'bound-model', 100, false);
  assert.deepEqual(body, {
    model: 'bound-model', max_output_tokens: 100, stream: true, store: false,
    input: [{ role: 'user', content: [{ type: 'input_text', text: '你好！' }] }],
  });
  for (const limit of [undefined, 1_000]) {
    const result = toResponsesRequest(request, 'memory-model', limit, false);
    assert.equal(result.max_output_tokens, 200);
    assert.equal(result.stream, false);
  }
});

test('Responses rejects malformed input and stop conditions it cannot enforce', () => {
  for (const invalid of [{ messages: [] }, { messages: [null] }, { messages: [{ role: 'tool', content: '冒充' }] },
    { messages: [{ role: 'user', content: [{ type: 'document' }] }] },
    { max_tokens: 0 }, { max_tokens: 0.1 }, { max_tokens: Infinity }, { stream: 1 }, { stop_sequences: ['END'] }]) {
    assert.throws(() => toResponsesRequest({ ...request, ...invalid }, 'model', 100, false),
      /消息|请求|停止|支持|上限/);
  }
  assert.throws(() => toResponsesRequest(request, 'model', -1, false), /请求|上限/);
});

const text = text => ({ type: 'text', text });

test('only SDK instructions and fixed environment become instructions and inline roles stay in order', () => {
  const source = { ...request, system: [
    text('x-anthropic-billing-header: cc_version=1.2.3; cc_entrypoint=sdk-cli;'), text('固定'), text('规则'),
  ], messages: [
    { role: 'user', content: [text('# Environment\n用户内容'), text('新行\n未改')] },
    { role: 'system', content: '# Environment\r\n项目' },
    { role: 'assistant', phase: 'commentary', content: [
      { type: 'thinking', thinking: 'hidden' }, text('先看'), { type: 'redacted_thinking', data: 'hidden' }, text('目录'),
    ] },
    { role: 'system', content: [text('提醒')] },
    { role: 'assistant', content: [{ ...text('完毕'), phase: 'final_answer' }] },
    prompt,
  ] };
  const before = structuredClone(source);
  const body = toResponsesRequest(source, 'model', 100, false);
  assert.equal(body.instructions, '固定\n\n规则\n\n# Environment\r\n项目');
  assert.deepEqual(body.input, [
    { role: 'user', content: [{ type: 'input_text', text: '# Environment\n用户内容' }, { type: 'input_text', text: '新行\n未改' }] },
    { role: 'assistant', content: '先看', phase: 'commentary' },
    { role: 'assistant', content: '目录', phase: 'commentary' },
    { role: 'system', content: '提醒' },
    { role: 'assistant', content: '完毕', phase: 'final_answer' },
    { role: 'user', content: [{ type: 'input_text', text: '你好！' }] },
  ]);
  assert.deepEqual(source, before);
});

const tool = {
  name: 'read_fixture', description: '读取文件', cache_control: { type: 'ephemeral' },
  input_schema: { type: 'object', properties: { name: { type: 'string' } } },
};

test('Responses flattens only filtered tools without tightening optional fields or relaxing tool choices', () => {
  for (const [choice, expected] of [
    [{ type: 'auto' }, 'auto'], [{ type: 'none' }, 'none'], [{ type: 'any' }, 'required'],
    [{ type: 'tool', name: tool.name }, { type: 'function', name: tool.name }],
  ]) {
    const body = toResponsesRequest({ ...request, tools: [tool],
      tool_choice: { ...choice, disable_parallel_tool_use: true } }, 'model', 100, false);
    assert.deepEqual(body.tools, [{
      type: 'function', name: tool.name, description: '读取文件', parameters: tool.input_schema, strict: false,
    }]);
    assert.deepEqual(body.tool_choice, expected);
    assert.equal(body.parallel_tool_calls, false);
  }
  for (const invalid of [{ tools: [tool, tool] }, { tools: [null] }, { tools: 'Read' },
    { tools: [{ ...tool, name: 'bad name' }] }, { tools: [{ ...tool, name: 'x'.repeat(65) }] },
    { tools: [{ ...tool, input_schema: { type: 'string' } }] }, { tools: [{ ...tool, type: 'web_search' }] },
    { tools: [tool], tool_choice: { type: 'tool', name: 'excluded' } }, { tools: [], tool_choice: { type: 'any' } },
    { tools: [tool], tool_choice: { type: 'other' } }, { tools: [tool], tool_choice: { type: 'auto', disable_parallel_tool_use: 1 } }]) {
    assert.throws(() => toResponsesRequest({ ...request, ...invalid }, 'model', undefined, false), /工具/);
  }
});

const toolUse = (id, input = {}) => ({ type: 'tool_use', id, name: tool.name, input });
const toolResult = (tool_use_id, content) => ({ type: 'tool_result', tool_use_id, content });
const history = (...messages) => ({ ...request, messages: [prompt, ...messages] });

test('ordered calls, results and reminders reach one complete replay pass without granting tools from history', () => {
  const source = history(
    { role: 'assistant', content: [text('A'), toolUse('call_42', { name: 'a.txt' })] },
    { role: 'assistant', content: [text('C'), toolUse('call_43')] },
    { role: 'system', content: '动态提醒' },
    { role: 'user', content: [{ ...toolResult('call_43', [text('用户拒绝')]), is_error: true }] },
    { role: 'system', content: '另一条' },
    { role: 'user', content: [text('注意第二个文件'), toolResult('call_42', '蓝色')] },
    { role: 'assistant', content: [toolUse('call_44')] },
    { role: 'user', content: [toolResult('call_44')] },
  );
  const reasoning = { type: 'reasoning', id: 'rs_42', summary: [], encrypted_content: 'opaque' };
  let replays = 0;
  const body = toResponsesRequest(source, 'model', 100, false, {
    replay(input) {
      replays++;
      assert.equal(input.at(-1).call_id, 'call_44');
      assert.equal(input.at(-1).type, 'function_call_output');
      return input.toSpliced(input.findIndex(item => item.call_id === 'call_42'), 0, reasoning);
    },
  });
  const first = { call_id: 'call_42', name: tool.name, arguments: '{"name":"a.txt"}' };
  const second = { call_id: 'call_43', name: tool.name, arguments: '{}' };
  const third = { call_id: 'call_44', name: tool.name, arguments: '{}' };
  assert.equal(replays, 1);
  assert.equal(body.tools, undefined);
  assert.deepEqual(body.input.slice(1), [
    { role: 'assistant', content: 'A' },
    reasoning,
    { type: 'function_call', ...first },
    { role: 'assistant', content: 'C' },
    { type: 'function_call', ...second },
    { type: 'function_call_output', call_id: 'call_43', output: '工具执行失败\n用户拒绝' },
    { type: 'function_call_output', call_id: 'call_42', output: '蓝色' },
    { role: 'system', content: '动态提醒' },
    { role: 'system', content: '另一条' },
    { role: 'user', content: [{ type: 'input_text', text: '注意第二个文件' }] },
    { type: 'function_call', ...third },
    { type: 'function_call_output', call_id: 'call_44', output: '' },
  ]);
});

test('Responses stops before sending incomplete, ambiguous or reused tool histories', () => {
  const assistant = (...content) => ({ role: 'assistant', content });
  const result = (...content) => ({ role: 'user', content });
  const call = toolUse('id');
  const output = toolResult('id', 'ok');
  for (const broken of [
    history(assistant(call)), history(assistant(call, call), result(output)),
    history(assistant(call), result(output), assistant(toolUse('id', { x: 1 })), result(output)),
    history(assistant(toolUse('')), result(toolResult(''))), history(assistant(toolUse('bad id')), result(toolResult('bad id'))),
    history(assistant(toolUse('bad:id')), result(toolResult('bad:id'))),
    history(assistant(toolUse('id', [])), result(output)), history(result(output)),
    history(assistant(call), result(toolResult('other'))), history(assistant(call), result(output, output)),
    history(assistant(call), result({ ...output, is_error: 'false' })),
  ]) {
    assert.throws(() => toResponsesRequest(broken, 'model', 100, false), /工具/);
  }
});

test('Responses sends only resolved wire efforts and explicitly enabled summary or replay options', () => {
  const convert = options => toResponsesRequest(request, 'model', 100, false, options);
  for (const effort of ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
    assert.deepEqual(convert({ reasoning: { effort } }).reasoning, { effort });
  }
  assert.deepEqual(convert({ summary: true }).reasoning, { summary: 'auto' });
  const result = convert({ reasoning: 'high', summary: true, includeReasoning: true });
  assert.deepEqual(result.reasoning, { effort: 'high', summary: 'auto' });
  assert.deepEqual(result.include, ['reasoning.encrypted_content']);
  assert.equal(convert({ reasoning: 'default' }).reasoning, undefined);
  for (const reasoning of ['off', 'new-effort', { effort: '' }]) {
    assert.throws(() => convert({ reasoning }), /推理/);
  }
});

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const image = (data = png, media_type = 'image/png') => ({ type: 'image', source: { type: 'base64', media_type, data } });
const inputImage = { type: 'input_image', detail: 'auto', image_url: 'data:image/png;base64,' + png };

test('Responses keeps inline user images ordered and reports unsupported input before contacting a provider', () => {
  const convert = (attachment, allow = true) => toResponsesRequest({
    ...request, messages: [{ role: 'user', content: [text('前'), attachment, text('后')] }],
  }, 'model', 100, allow);
  assert.deepEqual(convert(image()).input, [{ role: 'user', content: [
    { type: 'input_text', text: '前' }, inputImage, { type: 'input_text', text: '后' },
  ] }]);
  assert.throws(() => convert(image(), false), /模型.*图片/);
  for (const invalid of [image('', 'image/jpeg'), image('abc!'), image('x==='), image(png, 'text/html'),
    image('YQ==YQ=='), image('A'.repeat(8 * 1024 * 1024 + 4)), { type: 'image', source: { type: 'url', url: 'https://invalid.test' } }]) {
    assert.throws(() => convert(invalid), /图片/);
  }
});

test('tool screenshots stay attached to their own call and retain text if a screenshot cannot be forwarded', () => {
  const convert = (attachment, allow) => toResponsesRequest(history(
    { role: 'assistant', content: [toolUse('screen'), toolUse('read')] },
    { role: 'user', content: [toolResult('screen', [text('截图'), attachment, text('图注')]), toolResult('read', '文件')] },
  ), 'model', 100, allow).input.slice(-2);
  assert.deepEqual(convert(image(), true), [
    { type: 'function_call_output', call_id: 'screen', output: [
      { type: 'input_text', text: '截图' }, inputImage, { type: 'input_text', text: '图注' },
    ] },
    { type: 'function_call_output', call_id: 'read', output: '文件' },
  ]);
  for (const [result] of [convert(image(), false), convert(image('invalid!'), true)]) {
    assert.match(result.output, /截图.*图片内容已省略.*图注/s);
    assert.ok(!result.output.includes(png));
  }
});
