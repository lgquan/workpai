import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { createMarinaModels } from './marina-models.mjs';
import { planDesktopStep } from './marina-control-planner.mjs';

const signal = AbortSignal.timeout(10000);
const delta = (text, index) => ({ type: 'response.output_text.delta', output_index: index, delta: text });
const item = (text, phase) => ({ type: 'message', phase, content: [{ type: 'output_text', text }] });
const complete = (...output) => ({
  type: 'response.completed',
  response: { status: 'completed', model: 'gpt-6.1-terra', reasoning: { effort: 'medium' }, output,
    usage: { input_tokens: 372, output_tokens: 28, output_tokens_details: { reasoning_tokens: 7 } } },
});
const stream = (...events) => new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('') + 'data: [DONE]\n\n');
const frame = { width: 2, height: 2, data: Buffer.alloc(16) };
const beforeFrame = { width: 4, height: 2, data: Buffer.alloc(32, 255) };
const arkRoute = {
  model: 'deepseek-v4-1-flash-261214', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
  protocol: 'openai-completions', routeId: 'd'.repeat(64), acceptsImages: true, apiKey: 'ark-test',
};
const terraRoute = {
  model: 'gpt-6.1-terra', baseUrl: 'https://responses.example/v1',
  protocol: 'openai-responses', routeId: 'e'.repeat(64), acceptsImages: true, apiKey: 'responses-test',
};
function selection(configuredRoute) {
  return { decisionModel: 'configured:' + configuredRoute.routeId, configuredRoute };
}

const arkReply = (reply, reasoning = 0) => stream({
  model: 'deepseek-v4-1-flash-261214',
  choices: [{ delta: { content: JSON.stringify(reply) }, finish_reason: 'stop' }],
  usage: { completion_tokens_details: { reasoning_tokens: reasoning } },
});

test('desktop decisions require a configured route, including after an upgrade from a built-in selection', () => {
  for (const decisionModel of [undefined, 'terra', 'deepseek', 'other', null, '', ['deepseek'], 'configured:' + 'a'.repeat(64)]) {
    assert.throws(() => createMarinaModels({ decisionModel }), /决策模型/);
    assert.throws(() => createMarinaModels({ decisionModel, configuredRoute: arkRoute }), /决策模型/);
  }
});

for (const protocol of ['openai-completions', 'openai-responses', 'anthropic-messages']) {
  test(protocol + ' uses the selected vision route for ordered frames and independent audits', async () => {
    const route = { protocol, model: 'private-model', apiKey: 'private-key', acceptsImages: true,
      baseUrl: 'https://private.example/v1', routeId: 'b'.repeat(64), maxTokens: 2000 };
    const decisionModel = 'configured:' + route.routeId;
    const messages = protocol === 'anthropic-messages';
    const responses = protocol === 'openai-responses';
    if (messages) route.baseUrl = 'https://private.example';
    const suffix = messages ? '/messages' : responses ? '/responses' : '/chat/completions';
    if (!messages) route.baseUrl += suffix;
    let reply = { points: [{ x: 600, y: 999 }] };
    let identity = route.model;
    const calls = [], traces = [];
    const { decide, auditAction } = createMarinaModels({
      decisionModel, configuredRoute: route, trace: (_, data) => traces.push(data),
      fetchImpl: async (url, init) => {
        calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
        const text = JSON.stringify(reply);
        if (responses) {
          const event = complete(item(text));
          event.response.model = identity;
          return stream(event);
        }
        if (messages) return Response.json({ type: 'message', model: identity,
          content: [{ type: 'thinking', thinking: 'discard' }, { type: 'text', text }], stop_reason: 'end_turn' });
        return stream({ model: identity, choices: [{ delta: { content: text }, finish_reason: 'stop' }] });
      },
    });
    const proposalId = 'desktop-step-correlation';
    const args = { signal, frame, beforeFrame, instructions: 'pixels', normalizedInstructions: 'normalized',
      context: { stage: 'verify' }, schema: { type: 'object' }, proposalId };
    assert.deepEqual((await decide(args)).points, [{ x: 1, y: 1 }]);
    reply = { result: 'match', evidence: '已显示' };
    assert.deepEqual(await auditAction({ signal, frame, goal: { text: '打开' }, proposalId }), reply);
    assert.equal(calls.length, 2);
    for (const { url, headers, body } of calls) {
      assert.equal(url, 'https://private.example/v1' + suffix);
      assert.equal(headers.Authorization, messages ? undefined : 'Bearer private-key');
      assert.equal(headers['x-api-key'], messages ? 'private-key' : undefined);
      assert.equal(body.model, route.model);
      assert.equal(body.max_tokens ?? body.max_output_tokens, 2000);
    }
    const { body } = calls[0];
    assert.match(body.instructions ?? body.system ?? body.messages[0].content, /normalized.*操作前/su);
    const content = (body.input ?? body.messages).at(-1).content;
    const widths = await Promise.all(content.slice(1).map(async image => {
      const bytes = image.source?.data ?? (image.image_url.url ?? image.image_url).split(',')[1];
      return (await sharp(Buffer.from(bytes, 'base64')).metadata()).width;
    }));
    assert.deepEqual(widths, [4, 2]);
    assert.deepEqual(traces.filter(row => row.source !== decisionModel), []);
    assert.ok(traces.length > 0 && traces.every(row => row.proposalId === proposalId));
    assert.equal(JSON.stringify(calls).includes(proposalId), false);
    assert.doesNotMatch(JSON.stringify(traces), /private|已显示|data:image/u);
    identity = route.model + '-2026-12-20';
    assert.deepEqual(await auditAction({ signal, frame, goal: { text: '打开' } }), reply);
    identity = 'unexpected';
    await assert.rejects(decide(args), { code: 'DESKTOP_MODEL_MISMATCH' });
    assert.throws(() => createMarinaModels({ decisionModel: 'terra', configuredRoute: route }), /不匹配/u);
  });
}

test('Responses keeps the thumbnail before changing text and locates only on the latest full-size frame', async () => {
  const route = { ...terraRoute, model: 'deepseek-v4.1-flash' };
  const requests = [], counts = [];
  const { decide } = createMarinaModels({
    ...selection(route),
    trace: (stage, stats) => { if (stage === 'request') counts.push(stats.imageCount); },
    fetchImpl: async (_, init) => {
      requests.push(JSON.parse(init.body));
      const event = complete(item('{"points":[{"x":500,"y":500}]}'));
      event.response.model = route.model;
      return stream(event);
    },
  });
  const screen = shade => ({
    width: 1200, height: 600, data: Buffer.alloc(1200 * 600 * 4, Buffer.from([shade, shade, shade, 255])),
  });
  const args = { signal, instructions: '定位', keyFrame: screen(32), beforeFrame: screen(128), frame: screen(224) };
  const reply = await decide({ ...args, context: { step: 3 } });
  assert.deepEqual(reply.points, [{ x: 600, y: 300 }]);
  const [request] = requests;
  assert.match(request.instructions, /关键帧.*操作前.*当前画面.*定位.*最后一张/u);
  const content = request.input[0].content;
  assert.deepEqual(content.map(part => part.type), ['input_image', 'input_text', 'input_image', 'input_image']);
  assert.deepEqual(JSON.parse(content[1].text), { step: 3 });
  const images = content.filter(part => part.type === 'input_image');
  const sizes = await Promise.all(images.map(async (part, index) => {
    const bytes = Buffer.from(part.image_url.split(',')[1], 'base64');
    const { data, info } = await sharp(bytes).raw().toBuffer({ resolveWithObject: true });
    assert.ok(Math.abs(data[0] - [32, 128, 224][index]) <= 2, 'JPEG shade identifies frame order');
    return [info.width, info.height];
  }));
  assert.deepEqual(sizes, [[960, 480], [1200, 600], [1200, 600]]);

  await decide({ ...args, context: { step: 4 }, beforeFrame: args.frame, frame: screen(64) });
  const next = requests[1].input[0].content;
  assert.deepEqual(next[0], content[0]);
  assert.deepEqual(JSON.parse(next[1].text), { step: 4 });
  assert.deepEqual(next[2], content[3]);
  assert.deepEqual(counts, [3, 3]);
});

test('recovery encodes pre-input, magnified same-frame inset and desktop in order, and traces only local correlation IDs', async () => {
  const requests = [], traces = [], evidence = [];
  const finding = { result: 'match', evidence: '已选中' };
  const { decide, auditAction, verify } = createMarinaModels({
    ...selection(arkRoute),
    trace: (stage, stats) => { if (stage === 'request') traces.push(stats); },
    fetchImpl: async (_, init) => {
      requests.push(JSON.parse(init.body));
      return arkReply(requests.length === 1 ? { points: [{ x: 750, y: 500 }] } : finding);
    },
  });
  const desktop = shade => ({
    width: 800, height: 600, data: Buffer.alloc(800 * 600 * 4, Buffer.from([shade, shade, shade, 255])),
    bounds: { x: -850, y: 30, width: 800, height: 600 }, foreground: '42',
  });
  const proposalId = 'only-in-local-traces';
  const view = { frame: desktop(220), controls: [] };
  const prior = desktop(110);
  const action = { kind: 'click', unit: 'pixel', x: 400, y: 300 };
  const reply = await planDesktopStep({
    image: true, view, receipt: { action }, reference: prior, recovering: true, refresh: true,
    goal: { kind: 'navigate', confirmed: true }, signal, proposalId, onEvidence: item => evidence.push(item),
    async decide(args) {
      const { points } = await decide(args);
      return {
        points, previous: 'absent', prerequisite: 'independent', evidence: '仍未选中', expect: '高亮出现',
        kind: 'click', effect: 'navigate', control: '', dx: 0, dy: 0, value: '', retain: '', pending: '',
      };
    },
  });
  assert.deepEqual(reply.action, { kind: 'click', unit: 'pixel', x: 600, y: 300 });
  assert.equal(evidence.length, 1);
  const observation = evidence[0];
  assert.equal(observation.beforeFrame, prior);
  assert.equal(observation.frame, view.frame);
  assert.equal(observation.keyFrame, undefined);
  assert.equal(observation.cropped, false);
  const [body] = requests;
  assert.match(body.messages[0].content, /操作前.*局部细节.*最后一张全屏/su);
  const [text, ...images] = body.messages[1].content;
  assert.deepEqual(JSON.parse(text.text).scene.inset, { x: 160, y: 120, width: 480, height: 360, scale: 2 });
  const sizes = await Promise.all(images.map(async part => {
    const bytes = Buffer.from(part.image_url.url.split(',')[1], 'base64');
    const { data, info } = await sharp(bytes).raw().toBuffer({ resolveWithObject: true });
    return [info.width, info.height, data[0]];
  }));
  const expected = [observation.beforeFrame, observation.detail, observation.frame].map(({ width, height, data }, index) => {
    const scale = index === 1 ? 2 : 1;
    return [width * scale, height * scale, data[0]];
  });
  assert.deepEqual(sizes, expected);
  await auditAction({ ...observation, signal, goal: { text: '选中' }, finalClaim: '已选中', proposalId });
  const auditImages = requests[1].messages[1].content.slice(1);
  assert.equal(auditImages.length, 2);
  assert.deepEqual(auditImages[1], images[2]);
  const auditDetail = Buffer.from(auditImages[0].image_url.url.split(',')[1], 'base64');
  const { width, height } = await sharp(auditDetail).metadata();
  assert.deepEqual([width, height], [observation.detail.width, observation.detail.height]);
  await verify({ frame, signal, claim: '已选中', proposalId });
  assert.deepEqual(traces.map(stats => [stats.kind, stats.proposalId, stats.imageCount]), [
    ['decision', proposalId, 3], ['audit', proposalId, 2], ['verification', proposalId, 1],
  ]);
  assert.equal(JSON.stringify(requests).includes(proposalId), false);
});

test('desktop usage preserves request-level cache hits, explicit misses and unknown counts separately', async () => {
  for (const [protocol, usage, expected] of [
    ['openai-responses', { input_tokens_details: { cached_tokens: 96, image_tokens: 80 } }, 96],
    ['openai-responses', { input_tokens_details: { image_tokens: 80 } }, undefined],
    ['openai-completions', { prompt_tokens_details: { cached_tokens: 0 }, prompt_cache_hit_tokens: 20 }, 0],
    ['openai-completions', { prompt_cache_hit_tokens: 32 }, 32],
    ['openai-completions', { prompt_cache_hit_tokens: -1 }, undefined],
    ['anthropic-messages', { cache_read_input_tokens: 64, cache_creation_input_tokens: 80 }, 64],
  ]) {
    const route = { ...terraRoute, protocol, model: 'deepseek-v4.1-flash' };
    const traces = [];
    const { decide } = createMarinaModels({
      ...selection(route), trace: (_, data) => traces.push(data),
      fetchImpl: async () => {
        const model = route.model;
        if (protocol === 'openai-responses') {
          return stream({ type: 'response.completed', response: { status: 'completed', model, usage, output: [item('{}')] } });
        }
        if (protocol === 'anthropic-messages') {
          return Response.json({ type: 'message', model, usage, content: [{ type: 'text', text: '{}' }], stop_reason: 'end_turn' });
        }
        return stream({ model, choices: [{ delta: { content: '{}' }, finish_reason: 'stop' }] }, { model, choices: [], usage });
      },
    });
    await decide({ signal, instructions: '判断', context: {}, schema: {} });
    assert.equal(traces.at(-1).cachedInputTokens, expected);
    assert.equal(traces.at(-1).imageTokens, usage.input_tokens_details?.image_tokens);
  }
});

test('BeatAPI desktop decisions and audits request low for Terra and disable thinking for DeepSeek', async () => {
  const baseUrl = 'https://api.beatapi.io/v1';
  for (const [model, address, requested, tokens] of [
    ['deepseek-v4.1-flash', baseUrl, 'none', 0],
    ['gpt-6.1-terra', baseUrl + '/chat/completions', 'low', 24],
  ]) {
    const route = { ...arkRoute, model, baseUrl: address, reasoningEfforts: { off: 'none' } };
    const calls = [], responses = [];
    const models = createMarinaModels({
      ...selection(route),
      trace(event, stats) {
        if (event === 'response') responses.push([stats.kind, stats.requested, stats.reasoningTokens]);
      },
      fetchImpl: async (url, init) => {
        assert.equal(url, baseUrl + '/chat/completions');
        calls.push(JSON.parse(init.body));
        const reply = calls.length === 1 ? { points: [] } : { result: 'match', evidence: '目标已显示' };
        return stream({ model, choices: [{ delta: { content: JSON.stringify(reply) }, finish_reason: 'stop' }],
          usage: { completion_tokens_details: { reasoning_tokens: tokens } } });
      },
    });
    assert.equal(models.supportsDeliberation, false);
    await models.decide({ signal, instructions: '选择操作', context: {}, schema: {} });
    await models.auditAction({ signal, frame, goal: { text: '打开' } });
    for (const body of calls) {
      assert.equal(body.model, model);
      if (model === 'deepseek-v4.1-flash') {
        assert.deepEqual(body.thinking, { type: 'disabled' });
        assert.equal(body.reasoning_effort, undefined);
      } else {
        assert.equal(body.reasoning_effort, 'low');
        assert.equal(body.thinking, undefined);
      }
    }
    assert.deepEqual(responses, [['decision', requested, tokens], ['audit', requested, tokens]]);
  }
});

test('Responses uses the same session route for organizing text, vision and a rate-limit retry', async () => {
  const selected = { ...terraRoute, provider: 'beat', baseUrl: 'https://api.beatapi.io/v1' };
  const calls = [];
  const models = createMarinaModels({
    ...selection(selected),
    async fetchImpl(url, init) {
      const body = JSON.parse(init.body);
      assert.equal(url, selected.baseUrl + '/responses');
      calls.push([body.model, body.reasoning.effort, body.text.format.name, init.headers.Authorization]);
      if (calls.length === 2) return new Response('', { status: 429, headers: { 'retry-after': '0' } });
      if (calls.length === 1) assert.equal(body.input[0].content.length, 1);
      const event = complete(item('{"points":[]}'));
      event.response.model = body.model;
      return stream(event);
    },
  });
  await models.propose({ messages: [{ content: '整理任务' }, { content: '下一步' }], signal, schema: {} });
  await models.decide({ frame, signal, context: {}, schema: {} });
  assert.deepEqual(calls, [
    [selected.model, 'low', 'task_patch', 'Bearer responses-test'],
    ...Array(2).fill([selected.model, 'low', 'desktop_step', 'Bearer responses-test']),
  ]);
});

test('desktop defaults to disabled thinking on DeepSeek and respects explicit Responses mappings', async () => {
  for (const [protocol, model, reasoningEfforts, expected] of [
    ['openai-completions', 'deepseek-v4.1-flash', undefined, { thinking: { type: 'disabled' } }],
    ['openai-completions', 'provider/deepseek-v4.1-flash', { off: null }, {}],
    ['openai-responses', 'deepseek-v4.1-flash', undefined, { reasoning: { effort: 'none' } }],
    ['openai-responses', 'gpt-custom', { off: 'none' }, { reasoning: { effort: 'none' } }],
    ['openai-responses', 'other', undefined, {}],
  ]) {
    const route = { ...terraRoute, model, protocol, reasoningEfforts };
    const requests = [];
    const models = createMarinaModels({
      ...selection(route),
      async fetchImpl(_, { body }) {
        const request = JSON.parse(body);
        requests.push(Object.fromEntries(Object.entries(request).filter(([key]) =>
          ['thinking', 'reasoning', 'reasoning_effort'].includes(key))));
        if (protocol === 'openai-completions') {
          return stream({ model, choices: [{ delta: { content: '{}' }, finish_reason: 'stop' }] });
        }
        const event = complete(item('{}'));
        event.response.model = model;
        return stream(event);
      },
    });
    await models.propose({ messages: [], schema: {}, signal });
    await models.decide({ signal, instructions: '选择操作', context: {}, frame, schema: {} });
    assert.deepEqual(requests, [expected, expected]);
  }
});

test('other providers and other BeatAPI models retain their own Chat reasoning mapping', async () => {
  for (const [model, baseUrl] of [
    ['deepseek-v4.1-flash', 'https://other.example/v1'],
    ['gpt-6.1-terra', 'https://other.example/v1'],
    ['other-model', 'https://api.beatapi.io/v1'],
  ]) {
    const route = { ...arkRoute, model, baseUrl, reasoningEfforts: { off: 'none' } };
    let body;
    const models = createMarinaModels({
      ...selection(route),
      fetchImpl: async (_, init) => {
        body = JSON.parse(init.body);
        return stream({ model, choices: [{ delta: { content: '{}' }, finish_reason: 'stop' }] });
      },
    });
    await models.decide({ signal, instructions: '选择操作', context: {}, schema: {} });
    assert.equal(body.reasoning_effort, 'none');
    assert.equal(body.thinking, undefined);
  }
});

test('selecting the same Ark model from Settings keeps its decision format but uses the configured key', async () => {
  const configuredRoute = { ...arkRoute, apiKey: 'selected-key' };
  const calls = [];
  const models = createMarinaModels({
    configuredRoute, decisionModel: 'configured:' + configuredRoute.routeId,
    fetchImpl: async (_, init) => {
      calls.push({ key: init.headers.Authorization, body: JSON.parse(init.body) });
      return arkReply(calls.length === 3 ? { result: 'match', evidence: '已完成' } : { points: [] });
    },
  });
  assert.equal(models.supportsDeliberation, true);
  assert.equal(models.fastNavigation, false);
  await models.propose({ messages: [], schema: {}, signal });
  await models.decide({ frame, schema: {}, context: {}, signal });
  assert.equal((await models.verify({ frame, claim: '已完成', signal })).result, 'match');
  assert.deepEqual(calls.map(call => call.key), Array(3).fill('Bearer selected-key'));
  assert.equal(calls[1].body.response_format.json_schema.name, 'desktop_step');
  assert.equal(calls[1].body.thinking.type, 'disabled');
  assert.equal(calls[1].body.reasoning_effort, 'none');
});

test('Ark Flash Economy keeps thinking disabled throughout desktop control, even on a stalled decision', async () => {
  const route = { ...arkRoute, model: 'deepseek-v4-1-flash-economy-261214', reasoningEfforts: { off: null } };
  const formats = [];
  let reasoning = 0;
  const models = createMarinaModels({
    ...selection(route),
    fetchImpl: async (_, init) => {
      const body = JSON.parse(init.body);
      assert.equal(body.model, route.model);
      assert.equal(body.thinking.type, 'disabled');
      assert.equal(body.reasoning_effort, 'none');
      formats.push(body.response_format.json_schema.name);
      return stream({
        model: route.model,
        choices: [{ delta: { content: JSON.stringify({ result: 'match', evidence: '目标可见' }) }, finish_reason: 'stop' }],
        usage: { completion_tokens_details: { reasoning_tokens: reasoning } },
      });
    },
  });
  assert.equal(models.supportsDeliberation, false);
  assert.equal(models.fastNavigation, true);
  assert.equal(models.quotaDelay, undefined);
  await models.propose({ schema: {}, signal });
  await models.decide({ frame, schema: {}, context: {}, deliberate: true, signal });
  await models.auditAction({ frame, goal: { text: '检查目标' }, signal });
  await models.verify({ frame, claim: '目标可见', signal });
  assert.deepEqual(formats, ['task_patch', 'desktop_step', 'desktop_audit', 'desktop_check']);
  reasoning = 1;
  await assert.rejects(models.decide({ frame, schema: {}, context: {}, signal }), { code: 'DESKTOP_MODEL_ERROR' });
});

test('DeepSeek decisions bind controls without a screenshot and project only attached-image points', async () => {
  const events = [], requests = [];
  const proposal = {
    kind: 'click', effect: 'navigate', control: 'c1', points: [], dx: 0, dy: 0,
    previous: 'none', evidence: '可见入口', retain: '', pending: '', value: '', expect: '面板出现',
  };
  const { decide, verify } = createMarinaModels({
    ...selection(arkRoute), trace: (key, stats) => events.push([key, stats]),
    fetchImpl: async (url, init) => {
      requests.push({ url, authorization: init.headers.Authorization, body: JSON.parse(init.body) });
      if (requests.length === 1) return arkReply(proposal);
      if (requests.length === 2) return arkReply({
        ...proposal, kind: 'drag', control: '', points: [{ x: 0, y: 0 }, { x: 731, y: 500 }, { x: 999, y: 999 }],
      });
      return arkReply({ result: 'match', evidence: '可见面板' });
    },
  });
  const view = {
    frame: { width: 80, height: 50, data: Buffer.alloc(80 * 50 * 4), bounds: { x: -80, y: 12 } },
    controls: [{ id: 'c1', x: 50, y: 30, enabled: true }, { id: 'c2', enabled: false }],
  };
  const args = { decide, goal: { kind: 'navigate', confirmed: true }, view, signal };
  assert.deepEqual((await planDesktopStep(args)).action, { kind: 'click', controlId: 'c1' });
  assert.deepEqual((await planDesktopStep({ ...args, image: true })).action, {
    kind: 'drag', points: [{ x: 0, y: 0 }, { x: 58, y: 25 }, { x: 79, y: 49 }], unit: 'pixel',
  });
  assert.equal((await verify({ frame: view.frame, claim: '可见面板', signal })).result, 'match');
  for (const { url, authorization, body } of requests) {
    assert.equal(url, 'https://ark.cn-beijing.volces.com/api/v3/chat/completions');
    assert.equal(authorization, 'Bearer ark-test');
    assert.equal(body.model, 'deepseek-v4-1-flash-261214');
    assert.equal(body.thinking.type, 'disabled');
    assert.equal(body.reasoning_effort, 'none');
    assert.equal(body.response_format.json_schema.strict, true);
  }
  const [structural, visual] = requests.map(request => request.body);
  assert.equal(structural.messages[1].content.length, 1);
  assert.deepEqual(structural.response_format.json_schema.schema.properties.control.enum, ['', 'c1']);
  assert.match(visual.messages[0].content, /归一化/);
  assert.doesNotMatch(visual.messages[0].content, /原图像素落点/);
  assert.equal(JSON.parse(visual.messages[1].content[0].text).scene.controls[0].x, 50);
  assert.match(visual.messages[1].content[1].image_url.url, /^data:image\/jpeg;base64,/);
  assert.deepEqual(events.filter(([key]) => key === 'response').map(([, row]) => [row.source, row.kind]),
    [[selection(arkRoute).decisionModel, 'decision'], [selection(arkRoute).decisionModel, 'decision'], [selection(arkRoute).decisionModel, 'verification']]);
  assert.doesNotMatch(JSON.stringify(events), /image_url|ark-test|可见/);
});

test('DeepSeek rejects invalid visual coordinates before execution and never switches providers', async () => {
  let reply;
  const endpoints = new Set();
  const { decide } = createMarinaModels({
    ...selection(arkRoute),
    fetchImpl: async url => { endpoints.add(url); return reply; },
  });
  for (const point of [null, { x: 1000, y: 0 }, { x: 20, y: -1 }, { x: 4.5, y: 0 }, { x: 0, y: '50' }]) {
    reply = arkReply({ points: [point] });
    await assert.rejects(decide({ signal, frame }), { code: 'INVALID_STEP', reason: 'invalid-coordinate' });
  }
  reply = arkReply({ points: [{ x: 120, y: 500 }] });
  await assert.rejects(decide({ signal }), { code: 'INVALID_STEP', reason: 'invalid-combination' });
  reply = arkReply({ kind: 'click', points: [] }, 1);
  await assert.rejects(decide({ signal }), { code: 'DESKTOP_MODEL_ERROR' });
  reply = new Response('', { status: 403 });
  await assert.rejects(decide({ signal }), { code: 'DESKTOP_MODEL_ERROR' });
  assert.deepEqual([...endpoints], ['https://ark.cn-beijing.volces.com/api/v3/chat/completions']);
});

for (const route of [arkRoute, terraRoute]) {
  test(route.model + ' compares ordered frames and uses only the current image for locations', async () => {
    const requests = [];
    const { decide } = createMarinaModels({
      ...selection(route),
      fetchImpl: async (_, init) => {
        requests.push(JSON.parse(init.body));
        if (route === terraRoute) return stream(complete(item('{"kind":"wait"}')));
        return arkReply({ points: [{ x: 500, y: 500 }] });
      },
    });
    const reply = await decide({ signal, frame, beforeFrame, instructions: '检查对象', context: {} });
    if (route === arkRoute) assert.deepEqual(reply.points, [{ x: 1, y: 1 }]);
    const body = requests[0];
    const content = body.messages?.[1].content ?? body.input[0].content;
    const images = content.filter(part => part.image_url);
    assert.equal(images.length, 2);
    const widths = await Promise.all(images.map(async part => {
      const url = part.image_url.url ?? part.image_url;
      return (await sharp(Buffer.from(url.split(',')[1], 'base64')).metadata()).width;
    }));
    assert.deepEqual(widths, [beforeFrame.width, frame.width]);
    assert.match(body.instructions ?? body.messages[0].content, /操作前.*当前/u);
  });

  test(route.model + ' audits the expected result independently and refuses extra action fields', async () => {
    const requests = [], traces = [];
    const finding = { result: 'mismatch', evidence: '未出现预期面板，焦点已丢失' };
    const { auditAction } = createMarinaModels({
      ...selection(route),
      trace: (_, stats) => traces.push(stats),
      fetchImpl: async (url, init) => {
        requests.push({ url, body: JSON.parse(init.body) });
        const reply = requests.length === 1 ? finding : { ...finding, action: 'click' };
        return route === arkRoute ? arkReply(reply) : stream(complete(item(JSON.stringify(reply))));
      },
    });
    const args = {
      signal, frame, beforeFrame, goal: { text: '转移对象', original: ['无关原话'] },
      receipt: { action: { kind: 'click', x: 1, y: 1 }, expect: '新面板可见', status: 'dispatched', title: '无关窗口' },
    };
    assert.deepEqual(await auditAction(args), finding);
    await assert.rejects(auditAction({ ...args, finalClaim: '全部步骤完成' }), /核验/u);
    const finalBody = requests[1].body;
    const finalContent = finalBody.messages?.[1].content ?? finalBody.input[0].content;
    assert.equal(JSON.parse(finalContent[0].text).finalClaim, '全部步骤完成');
    const { url, body } = requests[0];
    if (route === arkRoute) {
      assert.match(url, /volces\.com/u);
      assert.equal(body.thinking.type, 'disabled');
      assert.equal(body.reasoning_effort, 'none');
    } else {
      assert.equal(url, terraRoute.baseUrl + '/responses');
      assert.equal(body.reasoning.effort, 'low');
    }
    const format = body.response_format?.json_schema ?? body.text.format;
    assert.deepEqual(format.schema.required, ['result', 'evidence']);
    assert.equal(format.strict, true);
    const content = body.messages?.[1].content ?? body.input[0].content;
    assert.equal(JSON.parse(content[0].text).receipt.expect, '新面板可见');
    assert.doesNotMatch(content[0].text, /无关/u);
    assert.equal(content.filter(part => part.image_url).length, 2);
    assert.equal(traces.at(-1).kind, 'audit');
    assert.doesNotMatch(JSON.stringify(traces), /image_url|新面板|焦点|转移对象/u);
  });
}

test('only deliberate DeepSeek decisions accept reasoning and only final content is returned', async () => {
  const bodies = [], traces = [];
  const model = 'deepseek-v4-1-flash-261214';
  const { decide, propose } = createMarinaModels({
    ...selection(arkRoute),
    trace: (_, stats) => traces.push(stats),
    fetchImpl: async (_, init) => {
      bodies.push(JSON.parse(init.body));
      return stream(
        { model, choices: [{ delta: { reasoning_content: '{"kind":"click"}' } }] },
        { model, choices: [{ delta: { content: '{"kind":"wait"}' }, finish_reason: 'stop' }],
          usage: { completion_tokens_details: { reasoning_tokens: 37 } } },
      );
    },
  });
  assert.deepEqual(await decide({ signal, frame, deliberate: true }), { kind: 'wait' });
  assert.equal(bodies[0].thinking.type, 'enabled');
  assert.equal(bodies[0].reasoning_effort, 'low');
  assert.equal(traces.at(-1).requested, 'low');
  assert.equal(traces.at(-1).reasoningTokens, 37);
  assert.doesNotMatch(JSON.stringify(traces), /click|wait|reasoning_content/u);
  await assert.rejects(decide({ signal, frame }), { code: 'DESKTOP_MODEL_ERROR' });
  await assert.rejects(propose({ signal, deliberate: true }), { code: 'DESKTOP_MODEL_ERROR' });
  assert.deepEqual(bodies.slice(1).map(body => body.thinking.type), ['disabled', 'disabled']);
});

test('DeepSeek never uses a truncated reasoning response or a tool call as a decision', async () => {
  for (const choice of [
    { delta: { content: '{"kind":"click"}' }, finish_reason: 'length' },
    { delta: { content: '{"kind":"click"}', tool_calls: [{}] }, finish_reason: 'stop' },
    { delta: { reasoning_content: '{"kind":"click"}' }, finish_reason: 'stop' },
  ]) {
    const { decide } = createMarinaModels({
      ...selection(arkRoute),
      fetchImpl: async () => stream({ model: 'deepseek-v4-1-flash-261214', choices: [choice] }),
    });
    await assert.rejects(decide({ signal, frame, deliberate: true }), error => {
      assert.equal(error.code, choice.finish_reason === 'length' ? 'DELIBERATION_LIMIT' : 'DESKTOP_MODEL_ERROR');
      return true;
    });
  }
});

test('deliberation limits distinguish an expired reasoning request from user cancellation', async t => {
  const { decide } = createMarinaModels({
    ...selection(arkRoute),
    fetchImpl: async () => arkReply({ value: 'x'.repeat(32768) }),
  });
  await assert.rejects(decide({ signal, deliberate: true }), { code: 'DELIBERATION_LIMIT' });
  t.mock.method(AbortSignal, 'timeout', ms => {
    assert.equal(ms, 36_000);
    return AbortSignal.abort(new DOMException('Timed out', 'TimeoutError'));
  });
  await assert.rejects(decide({ signal, deliberate: true }), { code: 'DELIBERATION_LIMIT' });
  await assert.rejects(decide({ signal: AbortSignal.abort(), deliberate: true }), { name: 'AbortError' });
});

test('only the final Terra message can authorize a step, preserving requested and reported effort', async () => {
  const events = [];
  const { decide } = createMarinaModels({
    ...selection(terraRoute),
    trace: (key, stats) => events.push([key, stats]),
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      assert.equal(body.store, false);
      assert.equal(body.reasoning.effort, 'low');
      assert.equal(body.input[0].content[1].detail, 'original');
      assert.equal(init.redirect, 'error');
      return stream(delta('{"kind":"click"}', 0), delta('{"kind":"', 2), delta('wait"}', 2),
        complete(item('{"kind":"click"}', 'commentary'), { type: 'reasoning' }, item('{"kind":"wait"}', 'final_answer')));
    },
  });
  assert.deepEqual(await decide({ signal, frame }), { kind: 'wait' });
  assert.equal(events.at(-1)[1].requested, 'low');
  assert.equal(events.at(-1)[1].effort, 'medium');
  assert.equal(events.at(-1)[1].reasoningTokens, 7);
  assert.equal(events.at(-1)[1].kind, 'decision');
  assert.doesNotMatch(JSON.stringify(events), /image_url|click/);
});

test('rejects unfinished streams, ambiguous finals, inconsistent deltas, or the wrong model', async () => {
  const wrong = complete(item('{}'));
  wrong.response.model = 'other';
  for (const events of [
    [delta('{}', 0)], [complete(item('{}', 'commentary'))], [complete(item('{}'), item('{}'))],
    [delta('{"x":3}', 0), complete(item('{"x":4}'))], [wrong],
  ]) {
    const { decide } = createMarinaModels({ ...selection(terraRoute), fetchImpl: async () => stream(...events) });
    await assert.rejects(decide({ signal }));
  }
});

test('desktop choices reject duplicate JSON names even across deltas and escape sequences', async () => {
  let reply;
  const models = createMarinaModels({
    ...selection(arkRoute),
    fetchImpl: async () => stream(
      { model: arkRoute.model, choices: [{ delta: { content: reply.slice(0, 8) } }] },
      { model: arkRoute.model, choices: [{ delta: { content: reply.slice(8) }, finish_reason: 'stop' }] },
    ),
  });
  for (reply of ['{"pick":"n1","pick":"n2"}', '{"pick":null,"\\u0070ick":"n1"}',
    '{"picks":[{"id":1, "id" :1}]}']) {
    await assert.rejects(models.decide({ signal }), { code: 'REOBSERVE_DECISION' });
    await assert.rejects(models.propose({ signal }), { code: 'DESKTOP_MODEL_ERROR' });
  }
  const valid = { rows: [{ pick: 'n1' }, { pick: 'n2' }], text: '{"pick":"n3","pick":null}' };
  reply = JSON.stringify(valid);
  assert.deepEqual(await models.decide({ signal }), valid);
});

test('response timing separates image preparation and individual attempts from complete, validated output', async () => {
  const events = [];
  const calls = [];
  const { decide } = createMarinaModels({
    ...selection(arkRoute), trace: (name, stats) => events.push({ name, ...stats }),
    fetchImpl: async (_, init) => {
      calls.push(init.body);
      if (calls.length === 1) return Response.json({}, { status: 429, headers: { 'Retry-After': '0' } });
      return stream(
        { model: arkRoute.model, choices: [{ delta: { content: '{"pick":' } }] },
        { model: arkRoute.model, choices: [{ delta: { content: '"n1"}' }, finish_reason: 'stop' }] },
        { choices: [], usage: { completion_tokens: 4 } },
      );
    },
  });
  const sampled = { ...frame, at: performance.now(), id: 'sample' };
  assert.deepEqual(await decide({ signal, frame: sampled }), { pick: 'n1' });
  const [initial, retry, second, first, response] = events;
  assert.deepEqual(events.map(row => row.name), ['request', 'retry', 'request', 'first', 'response']);
  assert.equal(retry.status, 429);
  assert.equal(second.status, undefined);
  assert.equal(second.timing.headersMs, undefined);
  assert.ok(first.timing.firstContentMs >= first.timing.headersMs);
  assert.equal(first.timing.bodyCompleteMs, undefined);
  assert.equal(first.timing.validatedMs, undefined);
  assert.equal(initial.requestId, response.requestId);
  assert.equal(response.step, 2);
  assert.equal(response.frame, sampled.id);
  const { timing } = response;
  assert.equal(timing.streamed, 1);
  assert.equal(timing.requestBytes, Buffer.byteLength(calls[1]));
  const image = JSON.parse(calls[1]).messages[1].content[1].image_url.url.split(',')[1];
  assert.equal(timing.imageBytes, Buffer.byteLength(image, 'base64'));
  assert.ok(timing.frameAgeMs >= timing.encodeMs && timing.encodeMs >= 0);
  assert.ok(timing.headersMs <= timing.firstContentMs && timing.firstContentMs <= timing.bodyCompleteMs);
  assert.ok(timing.bodyCompleteMs <= timing.finishMs && timing.finishMs <= timing.validatedMs);
  assert.doesNotMatch(JSON.stringify(events), /n1|base64|ark-test/u);
});

test('a buffered JSON response does not invent a streamed first token', async () => {
  const events = [];
  const { decide } = createMarinaModels({
    ...selection(arkRoute), trace: (name, stats) => events.push({ name, ...stats }),
    fetchImpl: async () => Response.json({
      model: arkRoute.model, choices: [{ message: { content: '{}' }, finish_reason: 'stop' }],
    }),
  });
  await decide({ signal });
  assert.deepEqual(events.map(row => row.name), ['request', 'response']);
  const { timing } = events.at(-1);
  assert.equal(timing.streamed, 0);
  assert.equal(timing.firstContentMs, undefined);
  assert.equal(timing.bodyCompleteMs, undefined);
  assert.equal(timing.imageBytes, 0);
  assert.ok(timing.finishMs <= timing.validatedMs);
});

test('a broken decision stream permits a new observation, never a model change or an audit bypass', async () => {
  let packets = [delta('{"kind":"click"}', 0)];
  const { decide, auditAction } = createMarinaModels({ ...selection(terraRoute), fetchImpl: async () => stream(...packets) });
  await assert.rejects(decide({ signal }), { code: 'REOBSERVE_DECISION' });
  await assert.rejects(auditAction({ frame, goal: { text: '打开' }, signal }), error => error.code !== 'REOBSERVE_DECISION');
  packets = [delta('{"kind":"click"}', 0), { type: 'response.failed' }];
  await assert.rejects(decide({ signal }), { code: 'REOBSERVE_DECISION' });
  packets = [complete(item('{}'))];
  packets[0].response.model = 'other';
  await assert.rejects(decide({ signal }), error => error.code !== 'REOBSERVE_DECISION');
});

test('only ModelNotOpen is retried and an abort cancels the backoff', async () => {
  let calls = 0;
  const missing = () => Response.json({ error: { code: 'ModelNotOpen' } }, { status: 404 });
  const { propose } = createMarinaModels({ ...selection(arkRoute), fetchImpl: async (url, init) => {
    const body = JSON.parse(init.body);
    assert.deepEqual(body.thinking, { type: 'disabled' });
    assert.equal(body.reasoning_effort, 'none');
    if (!calls++) return missing();
    return stream({ model: body.model, choices: [{ delta: { content: '{"changes":[]}' }, finish_reason: 'stop' }] });
  } });
  assert.deepEqual(await propose({ signal }), { changes: [] });
  assert.equal(calls, 2);
  const controller = new AbortController();
  const attempt = createMarinaModels({
    ...selection(arkRoute),
    trace: key => { if (key === 'retry') controller.abort(); },
    fetchImpl: async () => { calls++; return missing(); },
  });
  await assert.rejects(attempt.propose({ signal: controller.signal }), { name: 'AbortError' });
  assert.equal(calls, 3);
  const denied = createMarinaModels({ ...selection(terraRoute), fetchImpl: async () => { calls++; return new Response('', { status: 403 }); } });
  await assert.rejects(denied.propose({ signal }));
  assert.equal(calls, 4);
});
