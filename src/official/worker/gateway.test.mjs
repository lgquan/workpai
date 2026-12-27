import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { reasoningRejectionMessage, startWorkerGateway } from './gateway.mjs';
import { measureRequestContext } from './context-usage.mjs';
import { listenFetchCompatiblePort } from '../fetch-port.mjs';
import { chatUsage, fromChatResponse, providerReportedPrice, streamChatResponse, toChatRequest } from './gateway-chat.mjs';

test('Chat response conversion narrows unknown replies and preserves message, tool, stop and usage behavior', () => {
  const answer = fromChatResponse({
    choices: [{ message: { content: 'Checking files.' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 12, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 3, cache_write_tokens: 2 } },
  }, 'fixed-model');
  assert.match(answer.id, /^msg_[a-f0-9]{32}$/u);
  assert.equal(answer.model, 'fixed-model');
  assert.deepEqual(answer.content, [{ type: 'text', text: 'Checking files.' }]);
  assert.equal(answer.stop_reason, 'end_turn');
  assert.deepEqual(answer.usage, {
    input_tokens: 7, output_tokens: 5, cache_read_input_tokens: 3, cache_creation_input_tokens: 2,
  });

  const toolAnswer = fromChatResponse({ choices: [{ finish_reason: 'tool_calls', message: {
    content: null,
    tool_calls: [{ id: 'call_read', function: { name: 'Read', arguments: '{"file_path":"README.md"}' } }],
  } }] }, 'fixed-model');
  assert.equal(toolAnswer.stop_reason, 'tool_use');
  assert.deepEqual(toolAnswer.content, [{ type: 'tool_use', id: 'call_read', name: 'Read', input: { file_path: 'README.md' } }]);

  const refused = fromChatResponse({ choices: [{ finish_reason: 'stop', message: { refusal: 'Cannot help.' } }] }, 'fixed-model');
  assert.equal(refused.stop_reason, 'refusal');
  assert.deepEqual(refused.content, [{ type: 'text', text: 'Cannot help.' }]);
  const limited = fromChatResponse({ choices: [{ finish_reason: 'length', message: { content: 'Partial' } }] }, 'fixed-model');
  assert.equal(limited.stop_reason, 'max_tokens');

  for (const invalid of [null, {}, { choices: 'invalid' }, { choices: [{ message: null }] }]) {
    assert.throws(() => fromChatResponse(invalid, 'fixed-model'), /Invalid model response\./u);
  }
  assert.throws(() => fromChatResponse({ choices: [{ message: { content: 4 } }] }, 'fixed-model'), /Invalid model response text\./u);
  assert.throws(() => fromChatResponse({ choices: [{ finish_reason: 'tool_calls', message: {} }] }, 'fixed-model'), /did not include its tool call/u);
  assert.throws(() => fromChatResponse({ choices: [{ message: { tool_calls: [{ id: 'call' }] } }] }, 'fixed-model'), /Invalid tool call\./u);
  assert.throws(() => fromChatResponse({ choices: [{ message: { tool_calls: [{ id: 'call', function: { name: 'Read', arguments: '[]' } }] } }] }, 'fixed-model'), /Invalid tool arguments\./u);
});

async function fixture(t, reply, options = {}) {
  const requests = [];
  const usages = [];
  const telemetry = [];
  const receipts = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const record = {
      url: request.url,
      headers: request.headers,
      body: JSON.parse(Buffer.concat(chunks)),
    };
    requests.push(record);
    await reply(response, record);
  });
  await listenFetchCompatiblePort(server, '127.0.0.1');
  t.after(() => {
    const stopped = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    return stopped;
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const gateway = await startWorkerGateway({
    baseUrl: `${origin}${options.path ?? '/v1'}`,
    apiKey: 'fixture-upstream-key',
    model: 'fixed-model',
    maxTokens: 123,
    acceptsImages: options.acceptsImages,
    signal: options.signal,
    protocol: options.protocol,
    captureNativeUsage: options.captureNativeUsage,
    reasoning: options.reasoning,
    excludedTools: options.excludedTools,
    onUsage: record => usages.push(record),
    onModelActivity: options.onModelActivity,
    onReasoning: options.onReasoning,
    onReasoningEnd: options.onReasoningEnd,
    onReasoningRejection: options.onReasoningRejection,
    onRequest: sample => telemetry.push(sample),
    onReceipt: receipt => receipts.push(receipt),
  });
  t.after(gateway.close);
  return { origin, gateway, requests, usages, telemetry, receipts };
}

test('a billing response reaches the worker without forwarding the provider error body', async t => {
  for (const protocol of ['anthropic-messages', 'openai-completions']) {
    const activity = [];
    const { gateway } = await fixture(t, response => {
      response.writeHead(402, { 'Content-Type': 'application/json' }).end('{"message":"provider detail"}');
    }, { protocol, onModelActivity: event => activity.push(event) });
    const response = await send(gateway);
    assert.equal(response.status, 402);
    assert.doesNotMatch(await response.text(), /provider detail/u);
    assert.equal(activity.at(-1).httpStatus, 402);
  }
});

test('forwards native Messages to the fixed endpoint and refuses cross-origin redirects', async t => {
  let redirectedRequests = 0;
  const other = createServer((_request, response) => { redirectedRequests++; response.end(); });
  await listenFetchCompatiblePort(other, '127.0.0.1');
  t.after(() => new Promise(resolve => other.close(resolve)));
  const stream = 'event: message_stop\ndata: {"type":"message_stop"}\n\n';
  const { gateway, usages } = await fixture(t, (response, request) => {
    assert.equal(request.headers['x-api-key'], 'fixture-upstream-key');
    assert.equal(request.headers.authorization, undefined);
    assert.equal(request.headers['anthropic-version'], '2023-06-01');
    assert.equal(request.body.model, 'fixed-model');
    if (request.body.messages[0].content === 'redirect') {
      response.writeHead(307, { location: `http://127.0.0.1:${other.address().port}/capture` }).end();
      return;
    }
    assert.equal(request.url, '/custom/v1/messages?beta=true');
    assert.equal(request.body.max_tokens, 123);
    response.writeHead(200, { 'content-type': 'text/event-stream' }).end(stream);
  }, { path: '/custom', protocol: 'anthropic-messages' });
  function messages(content) {
    return fetch(`${gateway.baseUrl}/v1/messages?beta=true`, {
      method: 'POST',
      headers: { 'x-api-key': gateway.apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'another-model', max_tokens: 500, stream: true, messages: [{ role: 'user', content }] }),
    });
  }
  const ok = await messages('answer');
  assert.equal(await ok.text(), stream);
  const refused = await messages('redirect');
  assert.equal(refused.status, 400);
  assert.match(await refused.text(), /重定向/);
  assert.equal(redirectedRequests, 0);
  assert.deepEqual(usages, []);
});

test('Chat records cache creation separately from missing reads and counts each write once', () => {
  const usage = { prompt_tokens: 8465, prompt_tokens_details: { cache_creation_tokens: 8464 } };
  assert.deepEqual(chatUsage(usage), { inputTokens: 8465, cacheWriteTokens: 8464 });
  usage.prompt_tokens_details.cache_write_tokens = 0;
  assert.deepEqual(chatUsage(usage), { inputTokens: 8465, cacheWriteTokens: 0 });
});

test('exposes only provider-returned prices and exact token usage for both gateway protocols', async t => {
  const openAi = await fixture(t, response => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
    choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 100, completion_tokens: 20,
      prompt_tokens_details: { cached_tokens: 30, cache_write_tokens: 10 }, cost_usd: 0.0025 },
  })));
  await (await send(openAi.gateway, { body: JSON.stringify({ model: 'fixed-model', max_tokens: 80,
    stream: false, messages: [{ role: 'user', content: 'hello' }] }) })).text();
  assert.deepEqual(openAi.usages, [{ inputTokens: 100, outputTokens: 20, cacheReadTokens: 30,
    cacheWriteTokens: 10, reportedPrice: { amount: 0.0025, currency: 'USD' }, complete: true }]);

  const anthropic = await fixture(t, response => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
    id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'done' }],
    stop_reason: 'end_turn', usage: { input_tokens: 60, output_tokens: 20,
      cache_read_input_tokens: 30, cache_creation_input_tokens: 10, cost: { amount: 0.003, currency: 'USD' } },
  })), { protocol: 'anthropic-messages', captureNativeUsage: true });
  await (await send(anthropic.gateway, { body: JSON.stringify({ model: 'fixed-model', max_tokens: 80,
    stream: false, messages: [{ role: 'user', content: 'hello' }] }) })).text();
  assert.deepEqual(anthropic.usages, [{ inputTokens: 100, outputTokens: 20, cacheReadTokens: 30,
    cacheWriteTokens: 10, reasoningTokens: undefined, complete: true,
    reportedPrice: { amount: 0.003, currency: 'USD' } }]);
  for (const { telemetry, receipts } of [openAi, anthropic]) {
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].requestId, telemetry[0].requestId);
    assert.equal(receipts[0].usage.inputTokens + receipts[0].usage.outputTokens, 120);
    assert.deepEqual(telemetry[0].context, { usedTokens: 100, breakdown: { systemTokens: 0, toolsTokens: 0, messageTokens: 100 } });
  }
  assert.deepEqual(providerReportedPrice({ cost: '0.25', currency: 'CNY' }), { amount: 0.25, currency: 'CNY' });
  assert.equal(providerReportedPrice({ input_tokens: 5, output_tokens: 2 }), undefined);
});

function send(gateway, { body, token = gateway.apiKey, path = '/v1/messages?beta=true', bearer = false, signal } = {}) {
  return fetch(`${gateway.baseUrl}${path}`, {
    method: 'POST',
    headers: {
      ...(bearer ? { Authorization: `Bearer ${token}` } : { 'x-api-key': token }),
      'content-type': 'application/json',
      'anthropic-beta': 'fixture-beta',
    },
    body: body ?? JSON.stringify({ model: 'caller-model', max_tokens: 500, stream: true, messages: [{ role: 'user', content: 'hello' }] }),
    signal,
  });
}

test('both protocols reject malformed JSON and non-object requests before starting model activity', async t => {
  for (const protocol of ['openai-completions', 'anthropic-messages']) {
    const activity = [];
    const { gateway, requests, usages, telemetry, receipts } = await fixture(t, response => response.end(), {
      protocol, captureNativeUsage: true, onModelActivity: event => activity.push(event),
    });
    for (const body of ['{"messages":', '[]']) {
      const response = await send(gateway, { body });
      assert.equal(response.status, 400);
      assert.equal((await response.json()).error.type, 'invalid_request_error');
    }
    for (const records of [requests, activity, usages, telemetry, receipts]) assert.deepEqual(records, []);
  }
});

test('omits stale Office tool definitions in both protocols while preserving tool history', async t => {
  const excluded = 'mcp__workpai_workspace__office_convert';
  const available = 'mcp__workpai_workspace__office_render';
  const tools = [excluded, available].map(name => ({ name, input_schema: { type: 'object' } }));
  const messages = [
    { role: 'user', content: 'Convert a document.' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_office', name: excluded, input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_office', content: 'Converted.' }] },
  ];
  for (const protocol of ['openai-completions', 'anthropic-messages']) {
    await t.test(protocol, async t => {
      const { gateway, requests } = await fixture(t, response => response.writeHead(400).end('{}'),
        { protocol, excludedTools: new Set([excluded]) });
      const body = JSON.stringify({ model: 'fixed-model', max_tokens: 80, stream: false, messages, tools });
      const paths = protocol === 'anthropic-messages' ? ['/v1/messages', '/v1/messages/count_tokens'] : ['/v1/messages'];
      for (const path of paths) {
        await (await send(gateway, { body, path })).text();
        const request = requests.at(-1).body;
        assert.deepEqual(request.tools.map(tool => tool.name ?? tool.function.name), [available]);
        assert.match(JSON.stringify(request.messages), /toolu_office/);
      }
    });
  }
});

test('model requests drop stale SDK skill listings on resume without changing user text or tool history', async t => {
  const reminder = rows => '<system-reminder>\nThe following skills are available for use with the Skill tool:\n\n'
    + rows.join('\n') + '\n</system-reminder>';
  const text = value => ({ type: 'text', text: value });
  const quoted = reminder(['- example: User supplied example']);
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aW1hZ2U=' } };
  const voice = text('<voice-reply-guidance>\nSay it briefly.\n</voice-reply-guidance>');
  const instructions = text('<skill_content name="office">\nOffice instructions.\n</skill_content>');
  const messages = [
    { role: 'user', content: [
      text(reminder(['- run: Check an app', '- update-config: Old SDK command\nNever show this continuation.',
        '- worker-skills:review: Personal review', '- worker-skills:removed: Removed plugin'])),
      text('Continue the task.'),
    ] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_old', name: 'Skill', input: { skill: 'old-skill' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_old', content: 'Prior result.' },
      text(reminder(['- worker-skills:gone: Old attachment']))] },
    { role: 'assistant', content: 'Ready.' },
    { role: 'user', content: [text(quoted)] },
    { role: 'assistant', content: 'Send the screenshot.' },
    { role: 'user', content: [text(quoted), image] },
    { role: 'assistant', content: 'Go ahead.' },
    { role: 'user', content: [text(quoted), voice] },
    { role: 'assistant', content: 'Next.' },
    { role: 'user', content: [text(reminder(['- update-config: Old listing'])), text(quoted), image, instructions, voice] },
  ];
  for (const protocol of ['openai-completions', 'anthropic-messages']) {
    const { gateway, requests } = await fixture(t, response => response.writeHead(400).end('{}'), { protocol, acceptsImages: true });
    gateway.setSkillFilter(name => ['run', 'worker-skills:review'].includes(name));
    const body = JSON.stringify({ model: 'fixed-model', max_tokens: 80, messages });
    await (await send(gateway, { body })).text();
    const outgoing = JSON.stringify(requests.at(-1).body.messages);
    assert.match(outgoing, /run: Check an app/u);
    assert.match(outgoing, /worker-skills:review: Personal review/u);
    assert.doesNotMatch(outgoing, /update-config|Never show|Removed plugin|Old attachment/u);
    assert.equal(outgoing.split('User supplied example').length - 1, 4, protocol);
    assert.match(outgoing, /Office instructions/u);
    assert.match(outgoing, /Say it briefly/u);
    assert.match(outgoing, /old-skill/u);
    assert.match(outgoing, /Prior result/u);
  }
});

test('only explicit model context failures reach Claude as a sanitized prompt-length rejection', async t => {
  for (const protocol of ['openai-completions', 'anthropic-messages']) {
    await t.test(protocol, async t => {
      const { gateway } = await fixture(t, (response, request) => {
        const content = request.body.messages[0].content;
        const text = typeof content === 'string' ? content : content[0].text;
        const error = { message: 'Fixture data that must not leave the gateway.' };
        let status = 400;
        if (text === 'code') error.code = 'InvalidParameter.ContextWindowExceeded';
        else if (text === 'message') error.message = 'This model has a maximum context length of 8192 tokens. Fixture private data.';
        else if (text === 'upload') status = 413;
        else if (text === 'large') {
          error.code = 'context_length_exceeded';
          error.message = 'x'.repeat(32_000);
        }
        response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ error }));
      }, { protocol });
      const request = (text, path) => send(gateway, {
        path, body: JSON.stringify({ model: 'fixed-model', max_tokens: 80, stream: false, messages: [{ role: 'user', content: text }] }),
      });
      for (const text of ['code', 'message']) {
        const response = await request(text);
        assert.equal(response.status, 400);
        assert.deepEqual(await response.json(), {
          type: 'error', error: { type: 'invalid_request_error', message: 'Prompt is too long' },
        });
      }
      for (const [text, status, type] of [['ordinary', 400, 'invalid_request_error'], ['upload', 413, 'request_too_large'],
        ['large', 400, 'invalid_request_error']]) {
        const response = await request(text);
        const body = await response.json();
        assert.equal(response.status, status);
        assert.equal(body.error.type, type);
        assert.doesNotMatch(body.error.message, /Fixture|Prompt is too long|x{8}/u);
      }
      if (protocol === 'anthropic-messages') {
        const tokenCount = await request('code', '/v1/messages/count_tokens');
        assert.doesNotMatch((await tokenCount.json()).error.message, /Prompt is too long/u);
      }
    });
  }
});

function chatChunk(delta, reason = null) {
  return { choices: [{ index: 0, delta, finish_reason: reason }] };
}

test('worker requests leave Ark thinking to the provider when no effort is chosen', () => {
  const model = 'deepseek-v4-1-flash-economy-261017';
  const input = {
    messages: [{ role: 'user', content: 'Write a project file.' }],
    max_tokens: 32000, stream: true, thinking: { type: 'adaptive' }, output_config: { effort: 'high' },
    tools: [{ name: 'Write', input_schema: { type: 'object' } }],
  };
  const endpoint = new URL('https://ark.cn-beijing.volces.com/api/v3/chat/completions');
  const request = toChatRequest(input, model, endpoint);
  assert.equal(request.thinking, undefined);
  assert.equal(request.reasoning_effort, undefined);
  assert.equal(request.max_tokens, input.max_tokens);
  assert.equal(request.tools[0].function.name, 'Write');
  assert.equal(toChatRequest(input, 'unknown-model', endpoint).thinking, undefined);
  assert.equal(toChatRequest(input, model, new URL('https://proxy.example.com/v1/chat/completions')).thinking, undefined);
});

test('Ark reasoning choices apply only to the verified route and reject conflicting replay aliases', () => {
  const model = 'deepseek-v4-1-flash-economy-261017';
  const endpoint = new URL('https://ark.cn-beijing.volces.com/api/v3/chat/completions');
  const messages = [
    { role: 'user', content: 'Read two files.' },
    { role: 'assistant', content: ['read-1', 'read-2'].map(id => ({ type: 'tool_use', id, name: 'Read', input: {} })) },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'read-1', content: 'first' }] },
  ];
  const input = { messages, max_tokens: 32000, stream: true };
  const reasoningReplay = new Map([['read-1', 'first thought'], ['read-2', 'second thought']]);
  for (const reasoning of ['low', 'high', 'max']) {
    const request = toChatRequest(input, model, endpoint, undefined, false, { reasoning, reasoningReplay: new Map([['read-2', 'shared']]) });
    assert.deepEqual(request.thinking, { type: 'enabled' });
    assert.equal(request.reasoning_effort, reasoning);
    assert.equal(request.messages[1].reasoning_content, 'shared');
    assert.throws(() => toChatRequest(input, model, endpoint, undefined, false, { reasoning, reasoningReplay }), /推理历史/u);
  }
  const off = toChatRequest(input, model, endpoint, undefined, false, { reasoning: 'off', reasoningReplay });
  assert.deepEqual(off.thinking, { type: 'disabled' });
  assert.equal(off.reasoning_effort, undefined);
  assert.equal(off.messages[1].reasoning_content, undefined);
  const providerDefault = toChatRequest(input, model, endpoint, undefined, false, {
    reasoning: 'default', reasoningReplay: new Map([['read-2', 'shared']]),
  });
  assert.equal(providerDefault.thinking, undefined);
  assert.equal(providerDefault.reasoning_effort, undefined);
  assert.equal(providerDefault.messages[1].reasoning_content, 'shared');
  const unrelated = toChatRequest(input, 'unknown-model', endpoint, undefined, false, { reasoning: 'max', reasoningReplay });
  assert.equal(unrelated.thinking, undefined);
  assert.equal(unrelated.reasoning_effort, undefined);
  assert.equal(unrelated.messages[1].reasoning_content, undefined);
  const proxy = toChatRequest(input, model, new URL('https://proxy.example.com/v1/chat/completions'), undefined, false, { reasoning: 'max' });
  assert.equal(proxy.thinking, undefined);
  assert.equal(proxy.reasoning_effort, undefined);
  const official = toChatRequest(input, model, new URL('https://api.deepseek.com/chat/completions'), undefined, false, { reasoning: 'max' });
  assert.deepEqual(official.thinking, { type: 'disabled' });
  assert.equal(official.reasoning_effort, undefined);
});

test('configured Chat reasoning sends the declared wire value without forwarding SDK thinking flags', async t => {
  const endpoint = new URL('https://api.siliconflow.cn/v1/chat/completions');
  const model = 'XingChenAGI/Xing4.1-Preview';
  const input = {
    messages: [{ role: 'user', content: 'Read a file.' }],
    max_tokens: 32000,
    thinking: { type: 'adaptive' },
    output_config: { effort: 'max' },
    enable_thinking: true,
    reasoning_effort: 'caller-effort',
  };
  const configure = (reasoning, target = endpoint, upstreamModel = model) =>
    toChatRequest(input, upstreamModel, target, undefined, false, { reasoning });
  const mapped = configure({ effort: 'medium' });
  assert.equal(mapped.reasoning_effort, 'medium');
  assert.equal(mapped.enable_thinking, undefined);
  assert.equal(mapped.thinking, undefined);
  assert.equal(mapped.output_config, undefined);
  assert.equal(configure({ effort: 'none' }).reasoning_effort, 'none');
  assert.equal(configure({}).reasoning_effort, undefined);
  assert.equal(configure({}).enable_thinking, undefined);
  for (const target of ['https://api.deepseek.com/chat/completions', 'https://ark.cn-beijing.volces.com/api/v3/chat/completions']) {
    const request = configure({ effort: 'high' }, new URL(target), 'deepseek-v4-1-flash-economy-261017');
    assert.deepEqual(request.thinking, target.startsWith('https://api.deepseek.com') ? { type: 'disabled' } : undefined);
    assert.equal(request.reasoning_effort, undefined);
    assert.equal(request.enable_thinking, undefined);
  }

  const { gateway, requests } = await fixture(t, response => {
    response.writeHead(200, { 'content-type': 'text/event-stream' }).end(
      frame(chatChunk({ reasoning_content: 'Fixture thought.' }))
      + frame(chatChunk({ content: 'Fixture result.' }, 'stop')) + frame('[DONE]'));
  }, { reasoning: { effort: 'provider-floor' } });
  const response = await send(gateway, { body: JSON.stringify({ ...input, stream: true }) });
  const raw = await response.text();
  assert.equal(requests[0].body.reasoning_effort, 'provider-floor');
  assert.equal(requests[0].body.enable_thinking, undefined);
  assert.match(raw, /Fixture result/u);
  assert.doesNotMatch(raw, /Fixture thought/u);
});

test('Chat Completions keeps a tool image from blocking the current turn or resumed history', async t => {
  const { gateway, requests } = await fixture(t, response => {
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      choices: [{ message: { content: '继续处理。' }, finish_reason: 'stop' }],
    }));
  });
  const messages = [
    { role: 'user', content: '列出项目文件' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'read_image', name: 'Read', input: { file_path: 'image.png' } }] },
    { role: 'user', content: [{
      type: 'tool_result', tool_use_id: 'read_image',
      content: [
        { type: 'text', text: 'image.png' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aW1hZ2U=' } },
      ],
    }] },
  ];
  const request = history => send(gateway, { body: JSON.stringify({ messages: history, max_tokens: 80, stream: false }) });

  for (const history of [messages, [...messages, { role: 'assistant', content: '文件清单已完成。' }, { role: 'user', content: '你好' }]]) {
    const response = await request(history);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).content[0].text, '继续处理。');
  }
  for (const { body } of requests) {
    const result = body.messages.find(message => message.role === 'tool');
    assert.equal(result.tool_call_id, 'read_image');
    assert.match(result.content, /^image\.png\n\n.*图片内容已省略/u);
    assert.doesNotMatch(JSON.stringify(body), /aW1hZ2U=/u);
  }
  assert.deepEqual(requests[1].body.messages.at(-1), { role: 'user', content: '你好' });
});

test('Chat preserves the initial environment and the full history prefix when SDK reminders recur', () => {
  const environment = { role: 'system', content: '# Environment\nProject settings' };
  const reminder = { role: 'system', content: 'Check the remaining tasks.' };
  const messages = [{ role: 'user', content: 'Start' }, environment];
  const input = { system: 'Fixed instructions', max_tokens: 128, messages };
  const convert = () => toChatRequest(input, 'fixed-model', new URL('https://example.test')).messages;
  let previous = convert();
  assert.deepEqual(previous, [{ role: 'system', content: 'Fixed instructions\n\n# Environment\nProject settings' }, messages[0]]);
  for (const content of ['First step', 'Second step']) {
    const answer = { role: 'assistant', content };
    messages.push(answer, { role: 'system', content: [
      { type: 'text', text: 'x-anthropic-billing-header: cc_version=1.2.3;' },
      { type: 'text', text: reminder.content },
    ] });
    const next = convert();
    assert.deepEqual(next, [...previous, answer, reminder]);
    previous = next;
  }
});

test('Chat retries only explicit system placement rejections and remembers the compatible format per gateway', async t => {
  const { gateway, requests, usages, telemetry, receipts } = await fixture(t, (response, record) => {
    const first = record.body.messages[0].content;
    if (first === 'Invalid' || first === 'Fixed') {
      const message = first === 'Invalid' ? 'Invalid tool message' : 'Only one system message is allowed at the beginning.';
      response.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message } }));
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      choices: [{ message: { content: 'Done' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 1 },
    }));
  });
  const history = [{ role: 'user', content: 'Start' }, { role: 'assistant', content: 'Working' }];
  const messages = [...history, { role: 'system', content: 'Reminder' }];
  const request = system => send(gateway, { body: JSON.stringify({ system, messages, max_tokens: 80 }) });
  assert.equal((await request('Invalid')).status, 400);
  assert.equal(requests.length, 1);
  for (let i = 0; i < 2; i++) assert.equal((await request('Fixed')).status, 200);
  assert.equal(requests.length, 4);
  assert.deepEqual(receipts.map(row => row.success), [false, false, true, true]);
  assert.equal(new Set(receipts.map(row => row.requestId)).size, 4);
  assert.deepEqual(requests[1].body.messages, [{ role: 'system', content: 'Fixed' }, ...messages]);
  assert.deepEqual(requests[2].body.messages, [{ role: 'system', content: 'Fixed\n\nReminder' }, ...history]);
  assert.deepEqual(requests[3].body, requests[2].body);
  assert.deepEqual(telemetry[1].context, measureRequestContext(requests[2].body, 10));
  assert.deepEqual(telemetry[2].context, telemetry[1].context);
  assert.equal(usages.filter(usage => usage.complete).length, 2);
});

test('Chat limits a rejected final system message to one retry and keeps the next request independent', async t => {
  const { gateway, requests } = await fixture(t, response => {
    response.writeHead(422, { 'content-type': 'application/json' }).end(JSON.stringify({
      error: { message: 'The last message must be a user message.' },
    }));
  });
  const messages = [{ role: 'user', content: 'Start' }, { role: 'system', content: 'Reminder' }];
  const request = () => send(gateway, { body: JSON.stringify({ messages, max_tokens: 80 }) });
  assert.equal((await request()).status, 422);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1].body.messages, [messages[1], messages[0]]);
  messages.push({ role: 'assistant', content: 'Follow-up' });
  assert.equal((await request()).status, 422);
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[2].body.messages, messages);
});

test('Chat Completions sends tool images after all parallel tool results for image-capable models', async t => {
  const { gateway, requests } = await fixture(t, response => {
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      choices: [{ message: { content: '看到了。' }, finish_reason: 'stop' }],
    }));
  }, { acceptsImages: true });
  const messages = [
    { role: 'user', content: '看图并读说明' },
    { role: 'assistant', content: ['read_image', 'read_notes'].map(id => ({ type: 'tool_use', id, name: 'Read', input: {} })) },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'read_image', content: [
      { type: 'text', text: 'image.png' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aW1hZ2U=' } },
    ] }] },
    { role: 'system', content: 'Inspect both results.' },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'read_notes', content: '项目说明。' }] },
    { role: 'user', content: '请汇总。' },
  ];
  const response = await send(gateway, { body: JSON.stringify({ messages, max_tokens: 80 }) });
  assert.equal(response.status, 200);
  const [imageTool, notesTool, attachment, reminder, followup] = requests[0].body.messages.slice(2);
  assert.equal(imageTool.role, 'tool');
  assert.equal(imageTool.tool_call_id, 'read_image');
  assert.match(imageTool.content, /^image\.png\n\n.*图片已附在/u);
  assert.deepEqual(notesTool, { role: 'tool', tool_call_id: 'read_notes', content: '项目说明。' });
  assert.equal(attachment.role, 'user');
  assert.match(attachment.content[0].text, /read_image/u);
  assert.deepEqual(attachment.content[1], {
    type: 'image_url', image_url: { url: 'data:image/png;base64,aW1hZ2U=' },
  });
  assert.deepEqual(reminder, { role: 'system', content: 'Inspect both results.' });
  assert.deepEqual(followup, { role: 'user', content: '请汇总。' });
});

function frame(value) {
  return `data: ${typeof value === 'string' ? value : JSON.stringify(value)}\r\n\r\n`;
}

function messageEvents(raw) {
  return raw.trim().split('\n\n').map(event => {
    const [type, data] = event.split('\n');
    const parsed = JSON.parse(data.slice('data: '.length));
    assert.equal(type, `event: ${parsed.type}`);
    return parsed;
  });
}

test('Ark worker gateway preserves streamed file tool calls with thinking disabled', async t => {
  const fetchFromGateway = globalThis.fetch;
  const calls = [];
  const endpoint = 'https://ark.cn-beijing.volces.com/api/v3/chat/completions';
  t.mock.method(globalThis, 'fetch', (url, options) => {
    if (String(url) !== endpoint) return fetchFromGateway(url, options);
    calls.push(JSON.parse(options.body));
    const call = { index: 0, id: 'write-1', function: { name: 'Write', arguments: '{"file_path":"report.txt","content":"ready"}' } };
    return Promise.resolve(new Response(frame(chatChunk({ tool_calls: [call] }, 'tool_calls')) + frame('[DONE]'),
      { headers: { 'content-type': 'text/event-stream' } }));
  });
  const gateway = await startWorkerGateway({
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', apiKey: 'fixture-upstream-key',
    model: 'deepseek-v4-1-flash-economy-261017', protocol: 'openai-completions', reasoning: 'off',
  });
  t.after(gateway.close);

  const body = JSON.stringify({
    messages: [{ role: 'user', content: 'Write a project file.' }], max_tokens: 32000, stream: true,
    tools: [{ name: 'Write', input_schema: { type: 'object' } }],
  });
  const response = await send(gateway, { body });
  const events = messageEvents(await response.text());
  assert.deepEqual(calls.map(request => request.thinking), [{ type: 'disabled' }]);
  assert.equal(events.find(event => event.type === 'content_block_start').content_block.name, 'Write');
  assert.deepEqual(JSON.parse(events.find(event => event.type === 'content_block_delta').delta.partial_json),
    { file_path: 'report.txt', content: 'ready' });
});

test('Ark default preserves full parallel tool reasoning and can resume it with Max', { timeout: 5000 }, async t => {
  const fetchFromGateway = globalThis.fetch;
  const requests = [];
  const endpoint = 'https://ark.cn-beijing.volces.com/api/v3/chat/completions';
  const settings = {
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', apiKey: 'fixture-upstream-key',
    model: 'deepseek-v4-1-flash-economy-261017',
  };
  const opening = 'Check both paths. ';
  const tail = 'x'.repeat(17_000);
  const calls = ['first-call', 'second-call'].map((id, index) => ({
    index, id, function: { name: 'Read', arguments: JSON.stringify({ file_path: `file-${index}.txt` }) },
  }));
  t.mock.method(globalThis, 'fetch', (url, options) => {
    if (String(url) !== endpoint) return fetchFromGateway(url, options);
    const request = JSON.parse(options.body);
    requests.push(request);
    if (!request.stream) {
      return Promise.resolve(Response.json({
        choices: [{ message: { content: 'Finished.', reasoning: 'The files are present.' }, finish_reason: 'stop' }],
      }));
    }
    const stream = frame(chatChunk({ reasoning_content: opening }))
      + frame(chatChunk({ reasoning_content: tail }))
      + frame(chatChunk({ tool_calls: calls }, 'tool_calls')) + frame('[DONE]');
    return Promise.resolve(new Response(stream, { headers: { 'content-type': 'text/event-stream' } }));
  });
  const persistenceEntered = Promise.withResolvers();
  const persistenceRelease = Promise.withResolvers();
  t.after(persistenceRelease.resolve);
  const updates = [];
  const cache = new Map();
  const gateway = await startWorkerGateway({
    ...settings, reasoningReplay: cache, onReasoning: update => updates.push(update),
    async onReasoningEnd(completed) {
      persistenceEntered.resolve(completed);
      await persistenceRelease.promise;
    },
  });
  t.after(gateway.close);
  const messages = [{ role: 'user', content: 'Read both files.' }];
  const body = JSON.stringify({ messages, max_tokens: 32000, stream: true });
  const response = await send(gateway, { body });
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let raw = (await reader.read()).value;
  const complete = await persistenceEntered.promise;
  assert.match(raw, /message_start/u);
  assert.doesNotMatch(raw, /tool_use|Check both paths/u);
  assert.equal(cache.size, 0);
  assert.equal(complete.id, messageEvents(raw)[0].message.id);
  assert.equal(updates[0].text, opening);
  assert.equal(complete.text, opening + tail);
  assert.deepEqual(updates.at(-1), { id: complete.id, text: complete.text });
  assert.deepEqual([...complete.replay], calls.map(({ id }) => [id, opening + tail]));
  persistenceRelease.resolve();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    raw += value;
  }
  assert.doesNotMatch(raw, /Check both paths/u);
  const tools = messageEvents(raw).filter(event => event.type === 'content_block_start').map(event => event.content_block);
  assert.deepEqual(tools.map(tool => tool.id), calls.map(call => call.id));
  assert.deepEqual([...cache], [...complete.replay]);
  const continuedMessages = [...messages, { role: 'assistant', content: tools }, {
    role: 'user', content: tools.map(tool => ({ type: 'tool_result', tool_use_id: tool.id, content: 'File contents.' })),
  }];
  const followUp = (activeGateway, stream) =>
    send(activeGateway, { body: JSON.stringify({ max_tokens: 32000, stream, messages: continuedMessages }) });
  const continuation = await followUp(gateway, false);
  assert.deepEqual((await continuation.json()).content, [{ type: 'text', text: 'Finished.' }]);
  await gateway.close();
  const finished = [];
  const restarted = await startWorkerGateway({
    ...settings, reasoning: 'max', reasoningReplay: new Map(complete.replay), onReasoningEnd: record => finished.push(record),
  });
  t.after(restarted.close);
  const resumed = await followUp(restarted, false);
  const answer = await resumed.json();
  assert.deepEqual(answer.content, [{ type: 'text', text: 'Finished.' }]);
  assert.equal(requests.length, 3);
  for (const request of requests.slice(0, 2)) {
    assert.equal(request.thinking, undefined);
    assert.equal(request.reasoning_effort, undefined);
  }
  assert.deepEqual(requests[2].thinking, { type: 'enabled' });
  assert.equal(requests[2].reasoning_effort, 'max');
  for (const request of requests.slice(1)) {
    assert.equal(request.messages[1].reasoning_content, opening + tail);
    assert.deepEqual(request.messages.slice(2).map(message => message.tool_call_id), tools.map(tool => tool.id));
  }
  assert.deepEqual(finished, [{ id: answer.id, text: 'The files are present.' }]);
  const reusedId = await (await followUp(restarted, true)).text();
  assert.match(reusedId, /event: error/u);
  assert.doesNotMatch(reusedId, /tool_use|Check both paths/u);
  assert.equal(finished.length, 1);
});

test('Xiaomi MiMo matches official Chat routes and uses a thinking switch and completion limit', () => {
  const body = { messages: [{ role: 'user', content: 'Read a file.' }], max_tokens: 300 };
  const endpoint = new URL('https://api.xiaomimimo.com/v1');
  for (const model of ['mimo-v2.6-flash', 'mimo-v2.6-pro', 'mimo-v2.6-pro-ultraspeed']) {
    for (const [reasoning, type] of [['default', undefined], ['high', 'enabled'], ['off', 'disabled']]) {
      const request = toChatRequest(body, model, endpoint, 256, false, { reasoning });
      assert.equal(request.max_completion_tokens, 256);
      assert.equal(request.max_tokens, undefined);
      assert.deepEqual(request.thinking, type && { type });
      assert.equal(request.reasoning_effort, undefined);
    }
  }
  for (const [model, url] of [
    ['mimo-v2.6-flash', 'https://api.xiaomimimo.com.example/v1'],
    ['mimo-v2.6-flash', 'https://api.xiaomimimo.com:8443/v1'],
    ['mimo-v2.6-flash', 'https://api.xiaomimimo.com/other/v1'],
    ['unknown-model', endpoint.href],
  ]) {
    const request = toChatRequest(body, model, new URL(url), 256, false, { reasoning: { effort: 'high' } });
    assert.equal(request.max_tokens, 256);
    assert.equal(request.thinking, undefined);
    assert.equal(request.reasoning_effort, 'high');
  }
});

test('Xiaomi MiMo replays exact streamed thinking for matching tools at provider default', async t => {
  const endpoint = 'https://api.xiaomimimo.com/v1/chat/completions';
  const fetchFromGateway = globalThis.fetch;
  const requests = [];
  const cache = new Map();
  const completed = [];
  const thought = 'Read both files. ';
  const tail = 'x'.repeat(17_000);
  const toolCalls = ['read-one', 'read-two'].map((id, index) => ({
    index, id, function: { name: 'Read', arguments: '{}' },
  }));
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (String(url) !== endpoint) {
      assert.equal(new URL(url).hostname, '127.0.0.1');
      return fetchFromGateway(url, options);
    }
    const request = JSON.parse(options.body);
    requests.push(request);
    if (!request.stream) return Response.json({ choices: [{ message: { content: 'Done.' }, finish_reason: 'stop' }] });
    return new Response(frame(chatChunk({ reasoning_content: thought })) + frame(chatChunk({ reasoning_content: tail }))
      + frame(chatChunk({ tool_calls: toolCalls }, 'tool_calls')) + frame('[DONE]'),
    { headers: { 'content-type': 'text/event-stream' } });
  });
  const settings = { baseUrl: endpoint, model: 'mimo-v2.6-flash', apiKey: 'fixture-upstream-key' };
  const gateway = await startWorkerGateway({ ...settings, reasoningReplay: cache, onReasoningEnd: event => completed.push(event) });
  t.after(gateway.close);
  const messages = [{ role: 'user', content: 'Read both files.' }];
  const userRequest = (target, frames, stream) => send(target, { body: JSON.stringify({ messages: frames, max_tokens: 32000, stream }) });
  const response = await userRequest(gateway, messages, true);
  const raw = await response.text();
  const tools = messageEvents(raw).filter(event => event.type === 'content_block_start').map(event => event.content_block);
  assert.deepEqual(tools.map(tool => tool.id), toolCalls.map(tool => tool.id));
  assert.doesNotMatch(raw, /Read both files/u);
  assert.deepEqual([...cache.keys()], toolCalls.map(tool => tool.id));
  assert.ok([...cache.values()].every(text => text === thought + tail));
  assert.equal(completed[0].text, thought + tail);
  const continued = [...messages, { role: 'assistant', content: tools }, {
    role: 'user', content: tools.map(tool => ({ type: 'tool_result', tool_use_id: tool.id, content: 'File contents.' })),
  }];
  await gateway.close();
  const resumedGateway = await startWorkerGateway({ ...settings, reasoningReplay: new Map(completed[0].replay) });
  t.after(resumedGateway.close);
  const followUp = await userRequest(resumedGateway, continued, false);
  assert.deepEqual((await followUp.json()).content, [{ type: 'text', text: 'Done.' }]);
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.equal(request.max_completion_tokens, 32000);
    assert.equal(request.max_tokens, undefined);
    assert.equal(request.thinking, undefined);
    assert.equal(request.reasoning_effort, undefined);
  }
  assert.equal(requests[1].messages[1].reasoning_content, thought + tail);
  assert.deepEqual(requests[1].messages.slice(2).map(message => message.tool_call_id), tools.map(tool => tool.id));
});

test('Xiaomi MiMo can enable thinking after a tool turn returned no reasoning, and identifies missing legacy history', async t => {
  const endpoint = 'https://api.xiaomimimo.com/v1/chat/completions';
  const fetchFromGateway = globalThis.fetch;
  const requests = [];
  const toolId = 'read-without-thinking';
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (String(url) !== endpoint) {
      assert.equal(new URL(url).hostname, '127.0.0.1');
      return fetchFromGateway(url, options);
    }
    const request = JSON.parse(options.body);
    requests.push(request);
    const choice = request.thinking.type === 'disabled'
      ? { message: { tool_calls: [{ id: toolId, function: { name: 'Read', arguments: '{}' } }] }, finish_reason: 'tool_calls' }
      : { message: { content: 'Done.' }, finish_reason: 'stop' };
    return Response.json({ choices: [choice] });
  });
  const settings = { baseUrl: endpoint, model: 'mimo-v2.6-flash', apiKey: 'fixture-upstream-key' };
  const replay = new Map([['earlier-read', 'Prior exact thought.']]);
  const off = await startWorkerGateway({ ...settings, reasoningReplay: replay, reasoning: 'off' });
  t.after(off.close);
  const messages = [
    { role: 'user', content: 'Read a file.' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'earlier-read', name: 'Read', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'earlier-read', content: 'First file.' }] },
  ];
  const sendMessages = (gateway, frames) => send(gateway, { body: JSON.stringify({ messages: frames, max_tokens: 256 }) });
  const answer = await (await sendMessages(off, messages)).json();
  assert.equal(answer.stop_reason, 'tool_use');
  assert.equal(requests[0].messages[1].reasoning_content, 'Prior exact thought.');
  assert.equal(replay.get(toolId), '');
  const high = await startWorkerGateway({ ...settings, reasoningReplay: replay, reasoning: 'high' });
  t.after(high.close);
  const continued = [...messages, { role: 'assistant', content: answer.content },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: 'Second file.' }] }];
  const reply = await (await sendMessages(high, continued)).json();
  assert.deepEqual(reply.content, [{ type: 'text', text: 'Done.' }]);
  assert.equal(requests[1].messages[1].reasoning_content, 'Prior exact thought.');
  assert.equal(requests[1].messages[3].reasoning_content, '');
  const rejections = [];
  const legacy = await startWorkerGateway({ ...settings, reasoning: 'default', onReasoningRejection: message => rejections.push(message) });
  t.after(legacy.close);
  const missing = await sendMessages(legacy, continued);
  assert.equal(missing.status, 400);
  const { error } = await missing.json();
  assert.match(error.message, /缺少小米工具调用的推理历史/u);
  assert.deepEqual(rejections, [error.message]);
  assert.equal(requests.length, 2);
});

test('Ark Max reports upstream rejection without retrying at a different effort', async t => {
  const fetchFromGateway = globalThis.fetch;
  const requests = [];
  let rejections = 0;
  const endpoint = 'https://ark.cn-beijing.volces.com/api/v3/chat/completions';
  t.mock.method(globalThis, 'fetch', (url, options) => {
    if (String(url) !== endpoint) return fetchFromGateway(url, options);
    requests.push(JSON.parse(options.body));
    return Promise.resolve(Response.json({
      error: { code: 'InvalidParameter', message: 'Invalid reasoning_effort max for fixture upstream account' },
    }, { status: 400 }));
  });
  const gateway = await startWorkerGateway({
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', apiKey: 'fixture-upstream-key',
    model: 'deepseek-v4-1-flash-economy-261017', reasoning: 'max',
    onReasoningRejection() { rejections++; },
  });
  t.after(gateway.close);

  const response = await send(gateway);
  assert.equal(response.status, 400);
  const result = await response.json();
  assert.equal(result.error.type, 'invalid_request_error');
  assert.equal(result.error.message, reasoningRejectionMessage);
  assert.equal(rejections, 1);
  assert.deepEqual(requests.map(request => request.reasoning_effort), ['max']);
});

test('only explicit rejected effort gets the reasoning diagnostic in native Messages', async t => {
  let rejections = 0;
  const { gateway } = await fixture(t, (response, request) => {
    const scenario = request.body.messages[0].content;
    const error = {
      text: { message: 'output_config.effort is not supported for this model. Private fixture data.' },
      structured: { param: 'output_config.effort', message: 'Private fixture data.' },
      context: { code: 'context_length_exceeded', param: 'output_config.effort', message: 'Private fixture data.' },
      unrelated: { param: 'tools', message: 'Request sent output_config.effort; unsupported tool type. Private fixture data.' },
    }[scenario];
    response.writeHead(422, { 'content-type': 'application/json' }).end(JSON.stringify({ error }));
  }, { protocol: 'anthropic-messages', onReasoningRejection() { rejections++; } });
  const request = (content, effort = 'high', path) => send(gateway, { path, body: JSON.stringify({
    messages: [{ role: 'user', content }], max_tokens: 40, stream: false, output_config: { effort },
  }) });
  for (const scenario of ['text', 'structured']) {
    const response = await request(scenario);
    assert.equal(response.status, 422);
    assert.equal((await response.json()).error.message, reasoningRejectionMessage);
  }
  for (const response of [await request('unrelated'), await request('text', null), await request('text', 'high', '/v1/messages/count_tokens')]) {
    const { error } = await response.json();
    assert.doesNotMatch(error.message, /当前推理档位|Private fixture data/u);
  }
  assert.equal((await (await request('context')).json()).error.message, 'Prompt is too long');
  assert.equal(rejections, 2);
});

test('Chat flushes a reasoning burst while the provider is still silent', { timeout: 5000 }, async t => {
  const completion = Promise.withResolvers();
  t.after(completion.resolve);
  const updates = [];
  const endings = [];
  const { gateway } = await fixture(t, async response => {
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.write(['先检查', '当前', '状态。'].map(reasoning_content => frame(chatChunk({ reasoning_content }))).join(''));
    await completion.promise;
    response.end(frame(chatChunk({ content: '完成。' }, 'stop')) + frame('[DONE]'));
  }, {
    onReasoning: event => updates.push(event),
    onReasoningEnd: event => endings.push(event),
  });

  const response = await send(gateway);
  await t.waitFor(() => assert.equal(updates.at(-1)?.text, '先检查当前状态。'), { timeout: 750 });
  assert.equal(updates[0].text, '先检查');
  assert.deepEqual(endings, []);
  completion.resolve();
  const raw = await response.text();
  assert.match(raw, /完成。/u);
  assert.doesNotMatch(raw, /先检查/u);
  const id = messageEvents(raw)[0].message.id;
  assert.deepEqual(updates, [{ id, text: '先检查' }, { id, text: '先检查当前状态。' }]);
  assert.deepEqual(endings, [{ id, text: '先检查当前状态。' }]);
});

test('Chat flushes pending reasoning before announcing text or tool output', async t => {
  for (const [kind, delta, stop] of [
    ['text', { content: '完成。' }, 'stop'],
    ['tool', { tool_calls: [{ index: 0, id: 'read', function: { name: 'Read', arguments: '{}' } }] }, 'tool_calls'],
  ]) {
    const observed = [];
    const { gateway } = await fixture(t, response => {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(
        frame(chatChunk({ reasoning_content: '先检查' })) +
        frame(chatChunk({ reasoning_content: '状态。', ...delta }, stop)) +
        frame('[DONE]'));
    }, {
      onReasoning: event => observed.push(event.text),
      onModelActivity(event) {
        if (event.outputKind === kind) observed.push(kind);
      },
      onReasoningEnd: event => observed.push(['end', event.text]),
    });

    await (await send(gateway)).text();
    assert.deepEqual(observed, ['先检查', '先检查状态。', kind, ['end', '先检查状态。']]);
  }
});

test('Chat cannot publish delayed reasoning after an upstream failure or cancellation', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const task = new AbortController();
  const updates = [];
  const endings = [];
  const { gateway, requests } = await fixture(t, response => {
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const opening = requests.length === 1 ? '初次请求' : '重试请求';
    response.write(frame(chatChunk({ reasoning_content: opening })) + frame(chatChunk({ reasoning_content: '后续' })));
    if (requests.length === 1) response.end(frame({ error: 'interrupted' }));
  }, {
    signal: task.signal,
    onReasoning: event => updates.push(event.text),
    onReasoningEnd: event => endings.push(event),
  });

  assert.match(await (await send(gateway)).text(), /event: error/u);
  assert.equal(updates[0], '初次请求');
  const afterFailure = [...updates];
  t.mock.timers.tick(500);
  assert.deepEqual(updates, afterFailure);
  const retry = await send(gateway);
  assert.equal(retry.status, 200);
  assert.equal(updates.at(-1), '重试请求');
  const beforeAbort = [...updates];
  task.abort();
  await gateway.close();
  t.mock.timers.tick(500);
  assert.deepEqual(updates, beforeAbort);
  assert.deepEqual(endings, []);
});

test('Chat activity starts before output and sees reasoning-only streaming without leaking content', { timeout: 5000 }, async t => {
  let time = 1_000;
  t.mock.method(performance, 'now', () => time);
  const { promise: reasoning, resolve: releaseReasoning } = Promise.withResolvers();
  const { promise: moreReasoning, resolve: releaseMoreReasoning } = Promise.withResolvers();
  const { promise: observedLongReasoning, resolve: noteLongReasoning } = Promise.withResolvers();
  const { promise: completion, resolve: releaseCompletion } = Promise.withResolvers();
  const { promise: observedOutput, resolve: noteOutput } = Promise.withResolvers();
  t.after(releaseReasoning);
  t.after(releaseMoreReasoning);
  t.after(releaseCompletion);
  const activity = [];
  const thinking = [];
  const opening = '这里是内部推理';
  const tail = '继续检查。'.repeat(7_000);
  const { gateway, telemetry } = await fixture(t, async response => {
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.write(': keep-alive\r\n\r\n' + frame(chatChunk({ role: 'assistant', reasoning_content: '' })));
    await reasoning;
    response.write(frame(chatChunk({ reasoning_content: opening })));
    await moreReasoning;
    response.write(frame(chatChunk({ reasoning_content: tail })));
    await completion;
    response.end(frame(chatChunk({ content: '交付结果。' }, 'stop')) + frame({ choices: [], usage: {
      prompt_tokens: 5, completion_tokens: 6, completion_tokens_details: { reasoning_tokens: 2 },
    } }) + frame('[DONE]'));
  }, {
    onReasoning(event) {
      thinking.push(event);
      if (thinking.length === 2) noteLongReasoning(event.text);
    },
    onModelActivity(event) {
      activity.push(event);
      if (event.type === 'output') noteOutput();
    },
  });

  const response = await send(gateway, { body: JSON.stringify({
    model: 'caller-model', stream: true, max_tokens: 500,
    messages: [
      { role: 'user', content: 'Check the page' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'older-tool', name: 'Read', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'older-tool', content: 'Earlier result' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'child-read', name: 'Read', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'child-read', content: 'Private file content' }] },
    ],
  }) });
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let raw = (await reader.read()).value;
  assert.match(raw, /message_start/u);
  assert.deepEqual(activity.map(event => event.type), ['start']);
  assert.deepEqual(activity[0].toolResultIds, ['child-read']);
  time += 200;
  releaseReasoning();
  await observedOutput;
  assert.deepEqual(activity.map(event => event.type), ['start', 'output']);
  time += 150;
  releaseMoreReasoning();
  assert.equal((await observedLongReasoning).length, opening.length + tail.length);
  assert.deepEqual(activity.map(event => event.type), ['start', 'output']);
  time += 350;
  releaseCompletion();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    raw += value;
  }
  assert.match(raw, /交付结果/u);
  assert.doesNotMatch(raw, /内部推理/u);
  assert.deepEqual(activity.map(event => [event.type, event.outputKind]), [
    ['start', undefined], ['output', 'reasoning'], ['output', 'text'], ['end', undefined],
  ]);
  assert.equal(new Set(activity.map(event => event.requestId)).size, 1);
  for (const event of activity) {
    assert.deepEqual(Object.keys(event).sort(), event.type === 'output' ? ['at', 'outputKind', 'requestId', 'type']
      : event.type === 'start' ? ['at', 'requestId', 'toolResultIds', 'type'] : ['at', 'requestId', 'type']);
    assert.ok(event.requestId);
    assert.equal(new Date(event.at).toISOString(), event.at);
  }
  const [sample] = telemetry;
  const start = messageEvents(raw)[0];
  assert.deepEqual(thinking, [{ id: start.message.id, text: opening }, { id: start.message.id, text: opening + tail }]);
  assert.equal(telemetry.length, 1);
  assert.equal(sample.assistantId, start.message.id);
  assert.equal(sample.requestId, activity[0].requestId);
  assert.equal(Date.parse(sample.firstOutputAt) - Date.parse(sample.startedAt), 200);
  assert.equal(Date.parse(sample.lastOutputAt) - Date.parse(sample.firstOutputAt), 500);
  assert.equal(sample.outputDurationMs, 500);
  assert.equal(sample.outputTokensPerSecond, 12);
  assert.deepEqual(sample.usage, { inputTokens: 5, outputTokens: 6, reasoningTokens: 2, complete: true });
  assert.doesNotMatch(JSON.stringify(telemetry), /内部推理|交付结果/u);
});

test('Chat pings the SDK only for ongoing buffered output and emits each tool once', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const events = [];
  async function* chunks() {
    yield Buffer.from(frame(chatChunk({ reasoning_content: 'private reasoning' })));
    for (now = 5_000; now <= 315_000; now += 5_000) {
      yield Buffer.from(frame(chatChunk({ reasoning_content: 'more' })));
    }
    assert.equal(events.filter(event => event.type === 'ping').length, 21);
    now = 330_000;
    yield Buffer.from(frame(chatChunk({ content: 'Writing' })));
    now += 1_000;
    yield Buffer.from(frame(chatChunk({ tool_calls: [
      { index: 0, id: 'call_write', function: { name: 'Write', arguments: '{"content":"' } },
    ] })));
    now += 14_000;
    yield Buffer.from(frame(chatChunk({ tool_calls: [{ index: 0, function: { arguments: 'page"}' } }] })));
    assert.deepEqual(events.at(-1), { type: 'ping', at: 345_000 });
    now += 30_000;
    yield Buffer.from(': keep-alive\n\n' + frame(chatChunk({})) + frame(chatChunk({}, 'tool_calls')) + frame('[DONE]'));
  }
  await streamChatResponse(chunks(), 'test-model', (type, fields) => {
    events.push({ type, at: now, ...fields });
  }, () => {});
  assert.equal(events.filter(event => event.type === 'ping').length, 22);
  assert.doesNotMatch(JSON.stringify(events), /private reasoning/u);
  const tools = events.filter(event => event.content_block?.type === 'tool_use');
  assert.deepEqual(tools.map(event => event.content_block.id), ['call_write']);
  assert.equal(events.map(event => event.delta?.partial_json).join(''), '{"content":"page"}');
  assert.equal(events.at(-1).type, 'message_stop');
});

test('native Messages observes JSON through 64 KiB inclusive and relays every byte above the limit', async t => {
  const message = Buffer.from(JSON.stringify({
    type: 'message', id: 'msg_native', role: 'assistant', stop_reason: 'tool_use',
    content: [{ type: 'tool_use', id: 'call_read', name: 'Read', input: { file_path: '文档.md' } }],
    usage: { input_tokens: 9, output_tokens: 4 },
  }));
  for (const extra of [0, 1]) {
    // Trailing spaces keep both payloads valid JSON and shorter than 64 KiB when measured in characters.
    const upstream = Buffer.concat([message, Buffer.alloc(64 * 1024 + extra - message.length, 0x20)]);
    const activity = [];
    const { gateway, usages, telemetry, receipts } = await fixture(t, response => {
      response.writeHead(200, { 'content-type': 'application/json' }).end(upstream);
    }, { protocol: 'anthropic-messages', captureNativeUsage: true, onModelActivity: event => activity.push(event) });
    const response = await send(gateway, { body: JSON.stringify({ stream: false, messages: [{ role: 'user', content: 'read' }] }) });
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), upstream);
    assert.deepEqual(activity.map(event => event.type), extra ? ['start', 'end'] : ['start', 'tool-call', 'end']);
    assert.equal(activity[1].toolUseId, extra ? undefined : 'call_read');
    assert.equal(telemetry[0].assistantId, extra ? undefined : 'msg_native');
    assert.equal(receipts[0].success, extra === 0);
    assert.deepEqual(usages, [telemetry[0].usage]);
    assert.equal(usages[0].complete, extra === 0);
    assert.equal(usages[0].inputTokens, extra ? undefined : 9);
    assert.equal(usages[0].outputTokens, extra ? undefined : 4);
  }
});

test('native Messages observes streamed tool arguments while relaying bytes unchanged and ignoring token counts', { timeout: 5000 }, async t => {
  const { promise: firstArguments, resolve: releaseArguments } = Promise.withResolvers();
  const { promise: lastEvent, resolve: releaseLastEvent } = Promise.withResolvers();
  t.after(releaseArguments);
  t.after(releaseLastEvent);
  const activity = [];
  const header = ': heartbeat\r\n\r\nevent: content_block_start\r\ndata: {"type":"content_block_start","content_block":{"type":"tool_use","id":"call_read","name":"Read","input":{}}}\r\n\r\n';
  const input = 'event: content_block_delta\r\ndata: {"type":"content_block_delta",\r\ndata: "delta":{"type":"input_json_delta","partial_json":"模型传来的参数"}}\r\n\r\n';
  const end = 'event: message_stop\r\ndata: {"type":"message_stop"}\r\n\r\n';
  const { gateway } = await fixture(t, async (response, request) => {
    if (request.url.endsWith('/count_tokens')) {
      response.writeHead(200, { 'Content-Type': 'application/json' }).end('{"input_tokens":10}');
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' }).write(header);
    await firstArguments;
    const bytes = Buffer.from(input);
    const split = bytes.indexOf(Buffer.from('传')) + 1;
    response.write(bytes.subarray(0, split));
    response.write(bytes.subarray(split, -1));
    response.write(bytes.subarray(-1));
    await lastEvent;
    response.end(end);
  }, { protocol: 'anthropic-messages', onModelActivity: event => activity.push(event) });

  const count = await send(gateway, { path: '/v1/messages/count_tokens' });
  assert.deepEqual(await count.json(), { input_tokens: 10 });
  assert.deepEqual(activity, []);
  const response = await send(gateway);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let raw = '';
  while (raw.length < header.length) raw += (await reader.read()).value;
  assert.equal(raw, header);
  assert.deepEqual(activity.map(event => event.type), ['start', 'tool-call']);
  assert.equal(activity[1].toolUseId, 'call_read');
  releaseArguments();
  while (raw.length < header.length + input.length) raw += (await reader.read()).value;
  assert.equal(raw, header + input);
  assert.deepEqual(activity.map(event => event.type), ['start', 'tool-call', 'output']);
  releaseLastEvent();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    raw += value;
  }
  assert.equal(raw, header + input + end);
  assert.deepEqual(activity.map(event => event.type), ['start', 'tool-call', 'output', 'end']);
  assert.equal(new Set(activity.map(event => event.requestId)).size, 1);
});

test('native Messages relays malformed and oversized observation events and resumes observing the stream', async t => {
  const activity = [];
  const malformed = 'event: message_start\r\ndata: {invalid-json}\r\n\r\n';
  const oversized = `event: content_block_delta\r\ndata: ${JSON.stringify({
    type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: 'x'.repeat(70 * 1024) },
  })}\r\n\r\n`;
  const visible = frame({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'visible' } });
  const terminal = frame({ type: 'message_stop' });
  const upstream = malformed + oversized + visible + terminal;
  const { gateway } = await fixture(t, response => {
    response.writeHead(200, { 'content-type': 'text/event-stream' }).end(upstream);
  }, { protocol: 'anthropic-messages', onModelActivity: event => activity.push(event) });

  const response = await send(gateway);
  assert.equal(await response.text(), upstream);
  assert.deepEqual(activity.map(event => event.type), ['start', 'output', 'end']);
  assert.equal(activity[1].outputKind, 'text');
  assert.equal(activity.some(event => event.assistantId || event.toolUseId), false);
});

test('native Messages reports safe usage and speed before relaying the terminal event', { timeout: 5000 }, async t => {
  let time = 1_000;
  t.mock.method(performance, 'now', () => time);
  const { promise: lastPart, resolve: release } = Promise.withResolvers();
  t.after(release);
  const first = frame({ type: 'message_start', message: { id: 'msg_native', usage: {
    input_tokens: 7, output_tokens: 1, cache_read_input_tokens: 8, cache_creation_input_tokens: 2,
  } } }) + frame({ type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'hidden sample' } });
  const last = frame({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'Visible text' } })
    + frame({ type: 'message_delta', usage: { output_tokens: 12, output_tokens_details: { thinking_tokens: 5 } } })
    + frame({ type: 'message_stop' });
  const { gateway, telemetry, usages } = await fixture(t, async (response, request) => {
    if (request.url.endsWith('/count_tokens')) {
      response.writeHead(200, { 'Content-Type': 'application/json' }).end('{"input_tokens":10}');
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.write(first);
    await lastPart;
    response.end(last);
  }, { protocol: 'anthropic-messages' });
  await (await send(gateway, { path: '/v1/messages/count_tokens' })).json();
  assert.deepEqual(telemetry, []);
  const reader = (await send(gateway)).body.pipeThrough(new TextDecoderStream()).getReader();
  let raw = '';
  while (raw.length < first.length) raw += (await reader.read()).value;
  assert.equal(raw, first);
  assert.deepEqual(telemetry, []);
  time += 300;
  release();
  while (raw.length < first.length + last.length) raw += (await reader.read()).value;
  assert.equal(raw, first + last);
  assert.equal(telemetry.length, 1);
  const [sample] = telemetry;
  assert.equal(sample.assistantId, 'msg_native');
  assert.equal(sample.context.usedTokens, 17);
  assert.equal(sample.outputDurationMs, 300);
  assert.equal(sample.outputTokensPerSecond, 40);
  assert.deepEqual(sample.usage, { inputTokens: 17, outputTokens: 12, cacheReadTokens: 8, cacheWriteTokens: 2,
    reasoningTokens: 5, complete: true });
  assert.deepEqual(usages, []);
  assert.doesNotMatch(JSON.stringify(telemetry), /hidden sample|Visible text/u);
  assert.equal((await reader.read()).done, true);
});

test('active streaming refreshes output at a bounded cadence even if the observer fails', { timeout: 5000 }, async t => {
  let clock = 1_000;
  t.mock.method(performance, 'now', () => clock);
  const { promise: nextPart, resolve: releaseNext } = Promise.withResolvers();
  const { promise: lastPart, resolve: releaseLast } = Promise.withResolvers();
  t.after(releaseNext);
  t.after(releaseLast);
  const activity = [];
  const { gateway } = await fixture(t, async response => {
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.write(frame(chatChunk({ content: '第一部分。' })));
    await nextPart;
    response.write(frame(chatChunk({ content: '第二部分。' })));
    await lastPart;
    response.end(frame(chatChunk({ content: '第三部分。' }, 'stop')) + frame('[DONE]'));
  }, {
    async onModelActivity(event) {
      activity.push(event.type);
      throw new Error('The observer could not persist activity');
    },
  });

  const response = await send(gateway);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let raw = '';
  while (!raw.includes('第一部分。')) raw += (await reader.read()).value;
  assert.deepEqual(activity, ['start', 'output']);
  clock += 100;
  releaseNext();
  while (!raw.includes('第二部分。')) raw += (await reader.read()).value;
  assert.deepEqual(activity, ['start', 'output']);
  clock += 5_000;
  releaseLast();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    raw += value;
  }
  assert.match(raw, /第三部分。/u);
  assert.deepEqual(activity, ['start', 'output', 'output', 'end']);
});

test('translates streamed text, interleaved tools, round-trip history and terminal usage', { timeout: 5000 }, async t => {
  const { promise: allowMore, resolve: release } = Promise.withResolvers();
  t.after(release);
  const { gateway, requests, usages } = await fixture(t, async response => {
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const initial = Buffer.from(frame(chatChunk({ content: '你好' })));
    const split = initial.indexOf(Buffer.from('好')) + 1;
    response.write(initial.subarray(0, split));
    response.write(initial.subarray(split));
    await allowMore;
    response.end([
      frame(chatChunk({ tool_calls: [
        { index: 0, id: 'call_read', function: { name: 'Read', arguments: '{"file_' } },
        { index: 1, id: 'call_glob', function: { name: 'Glob', arguments: '{"pattern":"' } },
      ] })),
      frame(chatChunk({ tool_calls: [{ index: 1, function: { arguments: '*.md"}' } }] })),
      frame(chatChunk({ tool_calls: [{ index: 0, function: { arguments: 'path":"README.md"}' } }] })),
      frame(chatChunk({}, 'tool_calls')),
      frame({ choices: [], usage: {
        prompt_tokens: 21, completion_tokens: 13,
        prompt_tokens_details: { cached_tokens: 4, cache_write_tokens: 2 },
        completion_tokens_details: { reasoning_tokens: 3 },
      } }),
      frame('[DONE]'),
    ].join(''));
  });

  const response = await send(gateway, { bearer: true, body: JSON.stringify({
    model: 'caller-model', max_tokens: 500, stream: true,
    system: [
      { type: 'text', text: 'x-anthropic-billing-header: cc_version=1.2.3; cc_entrypoint=sdk-cli;' },
      { type: 'text', text: 'Review this workspace.' },
    ],
    messages: [
      { role: 'user', content: 'Check README.md' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'earlier_call', name: 'Read', input: { file_path: 'README.md' } }] },
      { role: 'user', content: [
        { type: 'text', text: 'Continue.' },
        { type: 'tool_result', tool_use_id: 'earlier_call', content: [{ type: 'text', text: 'Project text' }] },
      ] },
      { role: 'system', content: 'Claude SDK inline instruction.' },
    ],
    tools: [{ name: 'Read', description: 'Read a workspace file', input_schema: { type: 'object' }, cache_control: { type: 'ephemeral' } }],
    tool_choice: { type: 'tool', name: 'Read' },
  }) });
  assert.equal(response.status, 200);
  const decoder = new TextDecoderStream();
  const reader = response.body.pipeThrough(decoder).getReader();
  let raw = '';
  while (!raw.includes('你好')) {
    const { value, done } = await reader.read();
    assert.equal(done, false);
    raw += value;
  }
  release();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    raw += value;
  }

  assert.equal(requests.length, 1);
  const [upstream] = requests;
  assert.equal(upstream.url, '/v1/chat/completions');
  assert.equal(upstream.headers.authorization, 'Bearer fixture-upstream-key');
  assert.equal(upstream.headers['x-api-key'], undefined);
  assert.equal(upstream.headers['anthropic-beta'], undefined);
  assert.equal(upstream.body.model, 'fixed-model');
  assert.equal(upstream.body.max_tokens, 123);
  assert.deepEqual(upstream.body.stream_options, { include_usage: true });
  assert.deepEqual(upstream.body.messages, [
    { role: 'system', content: 'Review this workspace.' },
    { role: 'user', content: 'Check README.md' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'earlier_call', type: 'function', function: { name: 'Read', arguments: '{"file_path":"README.md"}' } }] },
    { role: 'tool', tool_call_id: 'earlier_call', content: 'Project text' },
    { role: 'user', content: 'Continue.' },
    { role: 'system', content: 'Claude SDK inline instruction.' },
  ]);
  assert.deepEqual(upstream.body.tools, [{ type: 'function', function: { name: 'Read', description: 'Read a workspace file', parameters: { type: 'object' } } }]);
  assert.deepEqual(upstream.body.tool_choice, { type: 'function', function: { name: 'Read' } });

  const events = messageEvents(raw);
  const sequence = events.map(event => event.type);
  assert.deepEqual(sequence, [
    'message_start', 'content_block_start', 'content_block_delta', 'content_block_stop',
    'content_block_start', 'content_block_delta', 'content_block_delta', 'content_block_stop',
    'content_block_start', 'content_block_delta', 'content_block_delta', 'content_block_stop',
    'message_delta', 'message_stop',
  ]);
  assert.equal(events[0].message.model, 'fixed-model');
  assert.equal(events[4].content_block.id, 'call_read');
  assert.equal(events[8].content_block.id, 'call_glob');
  assert.deepEqual(JSON.parse(events[5].delta.partial_json + events[6].delta.partial_json), { file_path: 'README.md' });
  assert.deepEqual(JSON.parse(events[9].delta.partial_json + events[10].delta.partial_json), { pattern: '*.md' });
  assert.equal(events[12].delta.stop_reason, 'tool_use');
  assert.deepEqual(events[12].usage, { input_tokens: 15, output_tokens: 13, cache_read_input_tokens: 4, cache_creation_input_tokens: 2 });
  assert.deepEqual(usages, [{ inputTokens: 21, outputTokens: 13, cacheReadTokens: 4, cacheWriteTokens: 2, reasoningTokens: 3, complete: true }]);
});

test('authenticates local requests and accepts a configured full Chat Completions URL', async t => {
  const { gateway, requests, usages } = await fixture(t, response => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'Hello.' } }] }));
  }, { path: '/custom/chat/completions/' });
  assert.match(gateway.baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal((await send(gateway, { token: 'wrong' })).status, 401);
  assert.equal((await send(gateway, { token: 'fixture-upstream-key' })).status, 401);
  assert.equal((await send(gateway, { path: '/v1/messages/count_tokens' })).status, 404);
  assert.equal((await send(gateway, { body: '{' })).status, 400);
  assert.deepEqual(requests, []);
  assert.deepEqual(usages, []);

  const response = await send(gateway, { body: JSON.stringify({ max_tokens: 25, messages: [{ role: 'user', content: 'Hello.' }] }) });
  assert.equal(response.status, 200);
  const message = await response.json();
  assert.deepEqual(message.content, [{ type: 'text', text: 'Hello.' }]);
  assert.equal(message.stop_reason, 'end_turn');
  assert.equal(requests[0].url, '/custom/chat/completions');
  assert.equal(requests[0].body.max_tokens, 25);
  assert.equal(requests[0].body.stream, false);
  assert.deepEqual(usages, [{ complete: false }]);
});

test('closing a task cancels the upstream stream and keeps reported partial usage', { timeout: 5000 }, async t => {
  const task = new AbortController();
  const activity = [];
  const { resolve: closed, promise: upstreamClosed } = Promise.withResolvers();
  const { gateway, usages, telemetry } = await fixture(t, response => {
    response.once('close', closed);
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.write(frame({ choices: [], usage: { prompt_tokens: 10 } }));
    response.write(frame(chatChunk({ content: 'Working…' })));
  }, { signal: task.signal, onModelActivity: event => activity.push(event) });
  const response = await send(gateway);
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  assert.equal((await reader.read()).done, false);
  task.abort();
  await gateway.close();
  await upstreamClosed;
  assert.equal(activity.at(-1).diagnostic, undefined);
  assert.deepEqual(usages, [{ inputTokens: 10, complete: false }]);
  assert.equal(telemetry.length, 1);
  assert.deepEqual(telemetry[0].usage, usages[0]);
  assert.equal(telemetry[0].outputTokensPerSecond, undefined);
  assert.deepEqual(activity.map(event => event.type), ['start', 'output', 'end']);
  assert.equal(activity[0].requestId, activity[2].requestId);
  await assert.rejects(() => send(gateway));
});

test('closing a native stream twice waits for a single incomplete usage receipt', { timeout: 5000 }, async t => {
  const { promise: upstreamClosed, resolve: closed } = Promise.withResolvers();
  const activity = [];
  const { gateway, usages, telemetry, receipts } = await fixture(t, response => {
    response.once('close', closed);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(frame({ type: 'message_start', message: { id: 'msg_partial', usage: { input_tokens: 9 } } }));
  }, { protocol: 'anthropic-messages', captureNativeUsage: true, onModelActivity: event => activity.push(event) });
  const response = await send(gateway);
  const reader = response.body.getReader();
  assert.equal((await reader.read()).done, false);
  const closing = gateway.close();
  assert.equal(gateway.close(), closing);
  await closing;
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].success, false);
  assert.equal(telemetry.length, 1);
  assert.equal(telemetry[0].assistantId, 'msg_partial');
  assert.deepEqual(usages, [telemetry[0].usage]);
  assert.equal(usages[0].inputTokens, 9);
  assert.equal(usages[0].complete, false);
  assert.deepEqual(activity.map(event => event.type), ['start', 'end']);
  assert.equal(activity.at(-1).diagnostic, undefined);
  await upstreamClosed;
});

test('classifies transport failures without exposing provider data', async t => {
  const fetchGateway = globalThis.fetch;
  let failure;
  t.mock.method(globalThis, 'fetch', (url, options) => {
    if (url.hostname !== 'model.invalid') return fetchGateway(url, options);
    assert.ok(options.dispatcher);
    const cause = Object.assign(new Error('private detail'), { code: failure });
    if (failure === 'UND_ERR_BODY_TIMEOUT') {
      return new Response(new ReadableStream({ start(controller) { controller.error(cause); } }));
    }
    throw new TypeError('private detail', { cause });
  });
  for (const protocol of ['openai-completions', 'anthropic-messages']) {
    const activity = [];
    const gateway = await startWorkerGateway({ baseUrl: 'https://model.invalid', model: 'mock', apiKey: 'private',
      protocol, onModelActivity: event => activity.push(event) });
    t.after(gateway.close);
    for (const [code, diagnostic] of [['UND_ERR_HEADERS_TIMEOUT', 'headers-timeout'], ['ECONNREFUSED', 'connection-failed'],
      ['UND_ERR_BODY_TIMEOUT', 'idle-timeout']]) {
      failure = code;
      try {
        const response = await send(gateway);
        assert.doesNotMatch(await response.text(), /private/u);
      } catch (error) {
        // A native response pipeline closes the downstream socket on a body read failure.
        assert.equal(protocol, 'anthropic-messages');
        assert.equal(code, 'UND_ERR_BODY_TIMEOUT');
        assert.equal(error.cause?.code, 'UND_ERR_SOCKET');
      }
      assert.equal(activity.at(-1).diagnostic, diagnostic);
      assert.doesNotMatch(JSON.stringify(activity), /private/u);
    }
  }
});

test('both protocols distinguish length limits from a successful follow-up', async t => {
  for (const protocol of ['openai-completions', 'anthropic-messages']) {
    const activity = [];
    let limited = true;
    const { gateway } = await fixture(t, (response, { body }) => {
      const native = protocol === 'anthropic-messages';
      const stop = limited ? 'max_tokens' : 'end_turn';
      const finish = limited ? 'length' : 'stop';
      if (!body.stream) {
        const message = { type: 'message', id: 'example', content: [], stop_reason: stop };
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(native ? message : { choices: [{ message: { content: 'ok' }, finish_reason: finish }] }));
        return;
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(native ? frame({ type: 'message_delta', delta: { stop_reason: stop } }) + frame({ type: 'message_stop' })
        : frame(chatChunk({ content: 'ok' }, finish)) + frame('[DONE]'));
    }, { protocol, onModelActivity: event => activity.push(event) });
    for (const stream of [true, false]) {
      for (limited of [true, false]) {
        const body = JSON.stringify({ stream, messages: [{ role: 'user', content: 'hello' }], max_tokens: 100 });
        const response = await send(gateway, { body });
        assert.equal(response.status, 200);
        await response.text();
        assert.equal(activity.at(-1).type, 'end');
        assert.equal(activity.at(-1).diagnostic, limited ? 'output-limit' : undefined);
      }
    }
  }
});

test('returns sanitized errors and refuses remote redirects', async t => {
  const activity = [];
  const { gateway, origin, requests, usages } = await fixture(t, (response, { body }) => {
    if (body.messages[0].content === 'redirect') {
      response.writeHead(302, { Location: `${origin}/internal` });
      response.end('upstream-redirect-body');
    } else {
      response.writeHead(401, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: { message: 'fixture-upstream-key supplied by caller' } }));
    }
  }, { onModelActivity: event => activity.push(event) });
  const rejected = await send(gateway);
  assert.equal(rejected.status, 401);
  const apiError = await rejected.json();
  assert.equal(apiError.error.type, 'authentication_error');
  assert.ok(!apiError.error.message.includes('fixture-upstream-key'));

  const redirected = await send(gateway, { body: JSON.stringify({ max_tokens: 50, messages: [{ role: 'user', content: 'redirect' }] }) });
  assert.equal(redirected.status, 502);
  await redirected.text();
  assert.deepEqual(requests.map(request => request.url), ['/v1/chat/completions', '/v1/chat/completions']);
  assert.deepEqual(usages, [{ complete: false }, { complete: false }]);
  assert.deepEqual(activity.map(event => event.type), ['start', 'end', 'start', 'end']);
  assert.equal(activity[0].requestId, activity[1].requestId);
  assert.equal(activity[2].requestId, activity[3].requestId);
  assert.notEqual(activity[0].requestId, activity[2].requestId);
});

test('ends a truncated SSE stream with an Anthropic error event', async t => {
  const activity = [];
  const { gateway, usages } = await fixture(t, response => {
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.end(frame(chatChunk({ content: 'First fragment' })));
  }, { onModelActivity: event => activity.push(event) });
  const response = await send(gateway);
  assert.equal(response.status, 200);
  const events = messageEvents(await response.text());
  assert.equal(events.at(-1).type, 'error');
  assert.equal(events.at(-1).error.type, 'api_error');
  assert.equal(activity.at(-1).diagnostic, 'stream-interrupted');
  assert.deepEqual(usages, [{ complete: false }]);
});

test('local gateway port allocation skips ports blocked by Fetch', async () => {
  const { EventEmitter } = await import('node:events');
  const ports = [6667, 45_321];
  class Server extends EventEmitter {
    address() { return { port: ports[0] }; }
    listen() {
      const port = ports.shift();
      this.currentPort = port;
      this.address = () => ({ port });
      queueMicrotask(() => this.emit('listening'));
    }
    close(callback) {
      this.address = () => ({ port: 0 });
      callback();
    }
  }
  const server = new Server();
  assert.equal(await listenFetchCompatiblePort(server, '127.0.0.1', () => server.listen()), 45_321);
  assert.equal(server.currentPort, 45_321);
});
