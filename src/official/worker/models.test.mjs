import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createWorkerModels, resolveWorkerReasoning } from './models.mjs';

function fixture() {
  const chat = {
    api: 'openai-completions', apiKeyEnv: 'CHAT_API_KEY', baseURL: 'https://chat.example/ai/v1/',
    defaultInput: ['text'], headers: {}, compat: { chatTemplateKwargs: {}, chatTemplateArgs: {} },
    models: [{ id: 'shared-model', name: '兼容模型', input: [], maxTokens: 8192 }],
  };
  const anthropic = {
    ...chat, api: 'anthropic-messages', apiKeyEnv: 'ANTHROPIC_TEST_KEY', baseURL: 'https://claude.example/api/v1/messages',
  };
  const providers = {
    chat, anthropic,
    responses: { ...chat, api: 'openai-responses' },
    headers: { ...chat, headers: { 'x-proxy-token': 'private-header' } },
    images: { ...chat, models: [{ ...chat.models[0], input: ['image'] }] },
    noKey: { ...chat, apiKeyEnv: '' },
  };
  const keys = new Map([['CHAT_API_KEY', 'mock-chat-key'], ['ANTHROPIC_TEST_KEY', 'mock-anthropic-key']]);
  const keyReads = [];
  const directory = [...Object.keys(providers), 'builtIn'].map(provider => ({
    provider, displayName: `${provider} 提供商`, settingsNs: 'fixture-settings',
    settingsPath: ['adapter', 'providers', provider], declared: provider !== 'builtIn',
  }));
  const ctx = {
    llm: {
      listConfigurableProviders: () => directory,
      async resolveModelInfo(provider, model) {
        return { id: model, name: providers[provider].models[0].name, inputModalities: ['text'] };
      },
    },
    modelController: {
      async catalog() {
        return { groups: directory.map(entry => ({
          id: entry.provider, name: entry.displayName,
          models: [{ id: 'shared-model', name: '兼容模型' }, { id: 'undeclared-model', name: '未配置的模型' }],
        })) };
      },
    },
    settings: {
      describe(options) {
        assert.deepEqual(options, { redactSecrets: true });
        return [{ ns: 'fixture-settings', value: { adapter: { providers } } }];
      },
    },
    credentials: {
      async describe(ref) { return { configured: keys.has(ref) }; },
      async resolve(ref) {
        keyReads.push(ref);
        return { value: keys.get(ref) };
      },
    },
  };
  return { ctx, providers, keys, keyReads };
}

const chatSelection = { provider: 'chat', model: 'shared-model' };

function presetFixture() {
  const minimax = { provider: 'minimax', model: 'MiniMax-M2.7' };
  const openai = { provider: 'openai', model: 'gpt-5' };
  const profiles = { minimax: { apiKeyEnv: 'MINIMAX_API_KEY' }, openai: { apiKeyEnv: 'OPENAI_API_KEY' } };
  const providers = [
    { provider: 'minimax', model: minimax.model, defaultBaseURL: 'https://api.minimax.io/anthropic' },
    { provider: 'openai', model: openai.model, defaultBaseURL: 'https://api.openai.com/v1' },
    { provider: 'anthropic', model: 'claude-sonnet-4-6', defaultBaseURL: 'https://api.anthropic.com' },
  ];
  const modelKey = 'mock-provider-key';
  const ctx = {
    llm: {
      listConfigurableProviders: () => providers.map(row => ({ ...row, declared: row.declared ?? false, displayName: row.provider,
        settingsNs: 'llm-pi-ai', settingsPath: ['providers', row.provider] })),
      async resolveModelInfo(provider, id) { return { name: id, inputModalities: ['text'] }; },
    },
    modelController: { async catalog() {
      return { groups: providers.map(row => ({ id: row.provider, name: row.provider, models: [{ id: row.model, name: row.model }] })) };
    } },
    settings: { describe: () => [{ ns: 'llm-pi-ai', revision: 5, value: { providers: profiles } }] },
    credentials: {
      async describe() { return { configured: true }; },
      async resolve() { return { value: modelKey }; },
    },
  };
  return { ctx, profiles, providerList: providers, minimax, openai };
}

test('lists configured Messages and Responses presets and keeps dormant providers out of execution', async () => {
  const { ctx, profiles, minimax, openai } = presetFixture();
  const models = createWorkerModels(ctx);
  const preset = await models.select({ ...openai, reasoningEffort: 'high' });
  assert.deepEqual(await models.list(), [
    { ...minimax, label: minimax.model, providerLabel: 'minimax', protocol: 'anthropic-messages' },
    { ...openai, label: openai.model, providerLabel: 'openai', protocol: 'openai-responses',
      reasoning: { efforts: ['minimal', 'low', 'medium', 'high'], defaultEffort: 'default', routeId: preset.routeId } },
  ]);
  const binding = await models.select(minimax);
  const route = await models.resolve(binding);
  assert.equal(route.baseUrl, 'https://api.minimax.io/anthropic');
  assert.ok(route.maxTokens > 0);
  assert.match(route.routeId, /^[a-f0-9]{64}$/u);
  const responses = await models.resolve(preset);
  assert.equal(responses.protocol, 'openai-responses');
  assert.equal(responses.baseUrl, 'https://api.openai.com/v1');
  assert.deepEqual(resolveWorkerReasoning(responses, 'high').gateway, { effort: 'high' });
  assert.equal(resolveWorkerReasoning(responses).gateway, undefined);
  await assert.rejects(models.select({ ...openai, reasoningEffort: 'off' }), /推理档位/u);
  profiles.openai.modelOverrides = { [openai.model]: { reasoningEfforts: false } };
  assert.equal((await models.list()).find(row => row.provider === openai.provider).reasoning, undefined);
  await assert.rejects(models.select({ ...openai, reasoningEffort: 'high' }), /推理档位/u);
  await assert.rejects(models.select({ provider: 'anthropic', model: 'claude-sonnet-4-6' }), /模型/u);
  profiles.anthropic = {};
  assert.ok(!(await models.list()).some(model => model.provider === 'anthropic'));
});

test('Responses offers only mapped levels and validates an existing session choice before saving or sending', async () => {
  const { ctx, providers, keyReads } = fixture();
  const choice = { provider: 'responses', model: 'gpt-6.1-terra' };
  const saved = { ...choice, reasoningEffort: 'high' };
  const profile = providers.responses;
  const reasoning = { efforts: [
    { id: 'off', name: 'Off' }, { id: 'minimal', name: 'Minimal' }, { id: 'high', name: 'High' },
    { id: 'max', name: 'Max' },
  ], defaultEffort: 'high' };
  const mapping = { off: null, minimal: 'low', high: 'high', max: 'invalid' };
  profile.models = [{ id: choice.model, reasoningEfforts: mapping }];
  ctx.modelController.catalog = async () => ({ groups: [{ id: choice.provider, models: [{ id: choice.model, reasoning }] }] });
  ctx.llm.resolveModelInfo = async () => ({ name: choice.model, inputModalities: ['text'], reasoning });
  const models = createWorkerModels(ctx);
  const binding = await models.select(saved);
  assert.deepEqual((await models.list())[0].reasoning, {
    efforts: ['minimal', 'high'], labels: { minimal: 'Minimal', high: 'High' },
    defaultEffort: 'high', sessionDefaultEffort: 'high', routeId: binding.routeId,
  });
  assert.deepEqual(keyReads, []);
  const resolved = await models.resolve(JSON.parse(JSON.stringify(binding)));
  assert.deepEqual(resolveWorkerReasoning(resolved).gateway, { effort: 'high' });
  assert.deepEqual(resolveWorkerReasoning(resolved, 'minimal').gateway, { effort: 'low' });
  assert.equal(resolveWorkerReasoning(resolved, 'provider-default').gateway, undefined);
  assert.equal(resolveWorkerReasoning(resolved, 'off').gateway, undefined);
  assert.equal(resolveWorkerReasoning(resolved, 'off').acceptsLegacyEffort, true);
  assert.equal(resolveWorkerReasoning(resolved, 'max').gateway, undefined, 'A stale explicit choice must not become High');
  await assert.rejects(models.select({ ...choice, reasoningEffort: 'max' }), /推理档位.*重新选择/u);
  mapping.off = 'none';
  mapping.max = 'xhigh';
  const updated = await models.resolve(binding);
  assert.deepEqual(resolveWorkerReasoning(updated, 'off').gateway, { effort: 'none' });
  assert.deepEqual(resolveWorkerReasoning(updated, 'max').gateway, { effort: 'xhigh' });
  delete mapping.high;
  assert.equal((await models.list())[0].reasoning.sessionDefaultEffort, undefined);
  assert.equal(resolveWorkerReasoning(await models.resolve(binding)).gateway, undefined);
  await assert.rejects(models.select(saved), /推理档位.*重新选择/u);
  delete profile.models[0].reasoningEfforts;
  assert.equal((await models.list())[0].reasoning, undefined);
  await assert.rejects(models.select(saved), /推理档位.*重新选择/u);
  assert.equal((await models.select(choice)).routeId, binding.routeId);
});

test('Responses route validation accepts full proxy paths and rejects mismatched APIs before a send', async () => {
  const { ctx, providers, keyReads } = fixture();
  const models = createWorkerModels(ctx);
  const profile = providers.responses;
  const choice = { provider: 'responses', model: 'deepseek-v4.1-flash' };
  profile.models = [{ id: choice.model }];
  for (const suffix of ['/chat/completions/', '/messages']) {
    profile.baseURL = 'https://proxy.example/bridge/v1' + suffix;
    await assert.rejects(models.select(choice), /Responses.*地址/u);
  }
  for (const api of [undefined, 'unsupported']) {
    profile.api = api;
    await assert.rejects(models.select(choice), /设置 → 模型.*协议.*Responses/u);
  }
  assert.deepEqual(keyReads, []);
  profile.api = 'openai-responses';
  profile.baseURL = 'https://proxy.example/bridge/v1/responses/';
  const saved = await models.select(choice);
  profile.baseURL = 'https://proxy.example/bridge/v1/responses';
  const route = await models.resolve(JSON.parse(JSON.stringify(saved)));
  assert.equal(route.baseUrl, profile.baseURL);
  assert.equal(route.auth, 'bearer');
  profile.api = 'openai-completions';
  await assert.rejects(models.resolve(saved), { status: 409 });
  assert.deepEqual(keyReads, ['CHAT_API_KEY']);
});

test('model routes prefer explicit API, then a matching preset or a single shared protocol', async () => {
  const { ctx, profiles, providerList } = presetFixture();
  const preset = { provider: 'opencode', model: 'gpt-5' };
  profiles.opencode = { apiKeyEnv: 'OPENCODE_TEST', baseURL: 'https://proxy.example/v1' };
  providerList.push(preset);
  const models = createWorkerModels(ctx);
  assert.equal((await models.select(preset)).protocol, 'openai-responses');
  profiles.opencode.api = 'openai-completions';
  const override = await models.select(preset);
  assert.equal(override.protocol, 'openai-completions');
  assert.equal((await models.resolve(override)).reasoningEfforts, undefined);
  delete profiles.opencode.api;
  for (const provider of ['openai', 'opencode']) profiles[provider].models = [{ id: 'my-new-model' }];
  assert.equal((await models.select({ provider: 'openai', model: 'my-new-model' })).protocol, 'openai-responses');
  await assert.rejects(models.select({ provider: 'opencode', model: 'my-new-model' }), /协议/u);
});

test('Responses verifies credentials and current text capability during both selection and execution', async () => {
  const { ctx, providers, keyReads, keys } = fixture();
  const models = createWorkerModels(ctx);
  const choice = { provider: 'responses', model: 'shared-model' };
  const binding = await models.select(choice);
  keys.delete('CHAT_API_KEY');
  assert.ok(!(await models.list()).some(entry => entry.provider === choice.provider));
  await assert.rejects(models.select(choice), /API Key/u);
  assert.deepEqual(keyReads, []);
  await assert.rejects(models.resolve(binding), /API Key/u);
  keys.set('CHAT_API_KEY', 'restored-key');
  ctx.llm.resolveModelInfo = async () => ({ name: 'Image only', inputModalities: ['image'] });
  await assert.rejects(models.select(choice), /文本输入/u);
  await assert.rejects(models.resolve(binding), /文本输入/u);
  ctx.llm.resolveModelInfo = async () => { throw new Error('Removed'); };
  await assert.rejects(models.resolve(binding), /模型暂不可用/u);
  providers.responses.models = [];
  await assert.rejects(models.select(choice), /已移除/u);
  await assert.rejects(models.resolve(binding), { status: 409 });
});

test('desktop catalog respects image overrides on installed Responses presets', async () => {
  const { ctx, profiles, openai } = presetFixture();
  ctx.llm.resolveModelInfo = async () => ({ inputModalities: ['text', 'image'] });
  const models = createWorkerModels(ctx);
  const binding = (await models.listDesktop()).find(row => row.provider === openai.provider);
  assert.equal(binding.protocol, 'openai-responses');
  const desktop = await models.resolveDesktop(binding);
  assert.equal(desktop.baseUrl, 'https://api.openai.com/v1');
  assert.equal(desktop.reasoningEfforts, undefined, 'Worker preset levels must not alter Marina defaults');
  profiles.openai.modelOverrides = { [openai.model]: { input: ['text'] } };
  assert.ok(!(await models.listDesktop()).some(row => row.provider === openai.provider));
  await assert.rejects(models.resolveDesktop(binding), { status: 409 });
});

test('keeps supported preset Chat execution without offering a mismatched generic reasoning field', async () => {
  const { ctx, profiles, providerList } = presetFixture();
  const selection = { provider: 'moonshotai-cn', model: 'kimi-k2.6' };
  profiles[selection.provider] = { apiKeyEnv: 'MOONSHOT_API_KEY',
    modelOverrides: { [selection.model]: { reasoningEfforts: { high: 'high' } } } };
  providerList.push(selection);
  const models = createWorkerModels(ctx);
  const option = (await models.list()).find(entry => entry.provider === selection.provider);
  assert.equal(option.protocol, 'openai-completions');
  assert.equal(option.reasoning, undefined);
  const route = await models.resolve(await models.select(selection));
  assert.equal(route.baseUrl, 'https://api.moonshot.cn/v1');
  assert.equal(resolveWorkerReasoning(route, 'high').gateway, undefined);
});

test('shows Xiaomi worker thinking choices only for explicitly configured levels', async () => {
  const { ctx, profiles, providerList } = presetFixture();
  const model = 'mimo-v2.6-flash';
  profiles.xiaomi = { apiKeyEnv: 'XIAOMI_API_KEY' };
  profiles['xiaomi-test'] = { apiKeyEnv: 'XIAOMI_API_KEY', api: 'openai-completions',
    baseURL: 'https://api.xiaomimimo.com/v1', models: [{ id: model }] };
  providerList.push({ provider: 'xiaomi', model }, { provider: 'xiaomi-test', model, declared: true });
  const models = createWorkerModels(ctx);
  for (const provider of ['xiaomi', 'xiaomi-test']) {
    const selection = { provider, model };
    const entry = (await models.list()).find(row => row.provider === provider);
    assert.equal(entry.reasoning, undefined);
    const route = await models.resolve(await models.select(selection));
    assert.equal(route.baseUrl, 'https://api.xiaomimimo.com/v1');
    assert.equal(resolveWorkerReasoning(route, 'provider-default').gateway, 'default');
    for (const previouslyOffered of ['off', 'high']) {
      const fallback = resolveWorkerReasoning(route, previouslyOffered);
      assert.equal(fallback.gateway, 'default');
      assert.equal(fallback.acceptsLegacyEffort, true);
    }
    assert.equal(resolveWorkerReasoning(route, 'low').acceptsLegacyEffort, undefined);
  }
  const manual = { off: null, low: 'low', medium: 'medium', high: 'high' };
  profiles.xiaomi.modelOverrides = { [model]: { reasoningEfforts: manual } };
  profiles['xiaomi-test'].models[0].reasoningEfforts = manual;
  for (const provider of ['xiaomi', 'xiaomi-test']) {
    const entry = (await models.list()).find(row => row.provider === provider);
    assert.deepEqual(entry.reasoning.efforts, ['off', 'high']);
    const route = await models.resolve(await models.select({ provider, model }));
    assert.equal(resolveWorkerReasoning(route, 'high').gateway, 'high');
    assert.equal(resolveWorkerReasoning(route, 'off').gateway, 'off');
    assert.equal(resolveWorkerReasoning(route, 'low').gateway, 'default');
    assert.equal(resolveWorkerReasoning(route, 'low').acceptsLegacyEffort, undefined);
  }
  const presetRoute = { ...await models.resolve(await models.select({ provider: 'xiaomi', model })), reasoningEfforts: undefined,
    modelReasoning: { efforts: [{ id: 'off' }, { id: 'high' }] } };
  assert.equal(resolveWorkerReasoning(presetRoute, 'off', { followModel: true }).gateway, 'off');
  assert.equal(resolveWorkerReasoning(presetRoute, 'high').gateway, 'default');
  profiles['xiaomi-test'].models[0].reasoningEfforts = false;
  const disabled = await models.resolve(await models.select({ provider: 'xiaomi-test', model }));
  assert.deepEqual(resolveWorkerReasoning(disabled, 'provider-default'), {
    efforts: [], defaultEffort: 'default', effort: 'default', gateway: 'default',
  });
});

test('reads saved reasoning overrides without narrowing the preset catalog', async () => {
  const { ctx, profiles, providerList } = presetFixture();
  const selection = { provider: 'anthropic', model: 'claude-sonnet-4-6' };
  const sibling = 'claude-opus-4-6';
  profiles.anthropic = { apiKeyEnv: 'ANTHROPIC_API_KEY', models: [], modelOverrides: { [sibling]: { maxTokens: 4096 } } };
  providerList.push({ provider: 'anthropic', model: sibling });
  const models = createWorkerModels(ctx);
  const binding = await models.select(selection);
  const reasoningEfforts = { low: 'low', high: 'high' };
  profiles.anthropic.modelOverrides[selection.model] = { reasoningEfforts };
  const listed = await models.list();
  assert.ok(listed.some(model => model.model === sibling));
  assert.deepEqual(listed.find(model => model.model === selection.model).reasoning.efforts, ['low', 'high']);
  assert.deepEqual((await models.resolve(binding)).reasoningEfforts, reasoningEfforts);
  assert.equal((await models.select(selection)).routeId, binding.routeId);
});

test('lists only supported configured models and keeps endpoints and credential references private', async () => {
  const { ctx, keyReads } = fixture();
  const models = createWorkerModels(ctx);
  assert.deepEqual(await models.list(), [
    { ...chatSelection, label: '兼容模型', providerLabel: 'chat 提供商', protocol: 'openai-completions' },
    { ...chatSelection, provider: 'anthropic', label: '兼容模型', providerLabel: 'anthropic 提供商',
      protocol: 'anthropic-messages' },
    { ...chatSelection, provider: 'responses', label: '兼容模型', providerLabel: 'responses 提供商',
      protocol: 'openai-responses' },
  ]);
  const binding = await models.select(chatSelection);
  assert.deepEqual(Object.keys(binding).sort(), ['label', 'model', 'protocol', 'provider', 'providerLabel', 'routeId']);
  assert.match(binding.routeId, /^[a-f0-9]{64}$/u);
  assert.deepEqual(keyReads, []);
  const resolved = await models.resolve(JSON.parse(JSON.stringify(binding)));
  assert.deepEqual(resolved, {
    ...binding, auth: 'bearer', baseUrl: 'https://chat.example/ai/v1', apiKey: 'mock-chat-key', maxTokens: 8192,
  });
  assert.deepEqual(keyReads, ['CHAT_API_KEY']);
});

test('desktop and Worker share Responses routes while only desktop requires images', async () => {
  const { ctx, providers, keys, keyReads } = fixture();
  const models = createWorkerModels(ctx);
  assert.deepEqual(await models.listDesktop(), []);
  for (const profile of Object.values(providers)) profile.defaultInput = ['text', 'image'];
  ctx.llm.resolveModelInfo = async provider => ({ inputModalities: providers[provider].defaultInput });
  const entries = await models.listDesktop();
  assert.deepEqual(entries.map(({ provider, protocol }) => [provider, protocol]), [
    ['chat', 'openai-completions'], ['anthropic', 'anthropic-messages'], ['responses', 'openai-responses'],
  ]);
  for (const binding of entries) {
    assert.deepEqual(Object.keys(binding).sort(), ['label', 'model', 'protocol', 'provider', 'providerLabel', 'routeId']);
    assert.equal(binding.providerLabel, binding.provider + ' 提供商');
    assert.equal(binding.label, '兼容模型');
  }
  assert.equal(new Set(entries.map(row => row.routeId)).size, 3);
  assert.deepEqual(keyReads, []);
  const [chat, anthropic, responses] = entries;
  assert.deepEqual(await models.listDesktop({ provider: responses.provider, model: responses.model }), [responses]);
  assert.deepEqual(await models.listDesktop({ provider: chat.provider, model: 'missing' }), []);
  assert.deepEqual(keyReads, []);
  assert.deepEqual(await models.resolveDesktop(chat), await models.resolve(chat));
  assert.deepEqual(await models.resolveDesktop(anthropic), await models.resolve(anthropic));
  assert.deepEqual(await models.resolveDesktop(responses), {
    ...responses, auth: 'bearer', apiKey: 'mock-chat-key', baseUrl: 'https://chat.example/ai/v1',
    maxTokens: 8192, acceptsImages: true,
  });
  assert.deepEqual(await models.resolve(responses), await models.resolveDesktop(responses));
  assert.deepEqual((await models.list()).map(row => row.provider), ['chat', 'anthropic', 'responses']);
  keys.delete('CHAT_API_KEY');
  assert.deepEqual(await models.listDesktop(), [anthropic]);
  await assert.rejects(models.resolveDesktop(chat), /API Key/u);
});

test('desktop routes recheck both configured image input and resolved capabilities before use', async () => {
  const { ctx, providers, keyReads } = fixture();
  const models = createWorkerModels(ctx);
  providers.chat.models = [{ ...providers.chat.models[0], input: ['text', 'image'] }];
  assert.deepEqual(await models.listDesktop(), []);
  ctx.llm.resolveModelInfo = async () => ({ inputModalities: ['text', 'image'] });
  const [binding] = await models.listDesktop();
  providers.chat.models[0].input = ['text'];
  await assert.rejects(models.resolveDesktop(binding), { status: 409 });
  providers.chat.models[0].input = ['text', 'image'];
  providers.chat.baseURL = 'https://different.example/v1';
  await assert.rejects(models.resolveDesktop(binding), { status: 409 });
  assert.deepEqual(keyReads, []);
  providers.chat.baseURL = 'https://chat.example/ai/v1';
  ctx.llm.resolveModelInfo = async () => ({ inputModalities: ['image'] });
  await assert.rejects(models.resolveDesktop(binding), /文本和图片/u);
  ctx.llm.resolveModelInfo = async () => undefined;
  await assert.rejects(models.resolveDesktop(binding), /文本和图片/u);
  ctx.llm.resolveModelInfo = async () => {
    providers.chat.apiKeyEnv = 'ANTHROPIC_TEST_KEY';
    return { inputModalities: ['text', 'image'] };
  };
  await assert.rejects(models.resolveDesktop(binding), { status: 409 });
});

test('normalizes a Messages endpoint for the SDK and rejects unsupported model or auth settings', async () => {
  const { ctx, keys } = fixture();
  const models = createWorkerModels(ctx);
  const selection = { ...chatSelection, provider: 'anthropic' };
  const binding = await models.select(selection);
  assert.deepEqual(await models.resolve(binding), {
    ...binding, auth: 'api-key', baseUrl: 'https://claude.example/api', apiKey: 'mock-anthropic-key', maxTokens: 8192,
  });
  keys.set('ANTHROPIC_TEST_KEY', 'mock-sk-ant-oat-oauth-token');
  await assert.rejects(models.resolve(binding), /需要 API Key/u);
  assert.equal((await models.select({ ...chatSelection, provider: 'responses' })).protocol, 'openai-responses');
  await assert.rejects(models.select({ ...chatSelection, provider: 'headers' }), /请求头/u);
  await assert.rejects(models.select({ ...chatSelection, provider: 'images' }), /文本输入/u);
  await assert.rejects(models.select({ ...chatSelection, provider: 'noKey' }), /配置 API Key/u);
  await assert.rejects(models.select({ ...chatSelection, model: 'undeclared-model' }), /已移除/u);
});

test('offers verified native Claude levels and respects the resolved model catalog', async () => {
  const { ctx, providers } = fixture();
  const provider = 'anthropic';
  const model = 'claude-sonnet-4-6';
  const reasoning = { efforts: [{ id: 'off' }, { id: 'low' }, { id: 'high' }, { id: 'xhigh' }], defaultEffort: 'high' };
  providers[provider].baseURL = 'https://api.anthropic.com/v1/messages';
  providers[provider].models = [{ ...providers[provider].models[0], id: model }];
  ctx.modelController.catalog = async () => ({ groups: [{ id: provider, models: [{ id: model, reasoning }] }] });
  const resolveModelInfo = ctx.llm.resolveModelInfo;
  ctx.llm.resolveModelInfo = async (...args) => ({ ...await resolveModelInfo(...args), reasoning });
  const models = createWorkerModels(ctx);
  const binding = await models.select({ provider, model });
  const resolved = await models.resolve(binding);
  const listed = await models.list();
  assert.deepEqual(listed[0].reasoning, {
    efforts: ['off', 'low', 'high'], defaultEffort: 'high', sessionDefaultEffort: 'high', routeId: binding.routeId,
  });
  assert.deepEqual(resolveWorkerReasoning(resolved, 'low'), {
    efforts: ['off', 'low', 'high'], defaultEffort: 'high', effort: 'low',
    claude: { thinking: { type: 'adaptive' }, effort: 'low' },
  });
  assert.equal(resolveWorkerReasoning(resolved).claude.effort, 'high');
  assert.deepEqual(resolveWorkerReasoning(resolved, 'off').claude, { thinking: { type: 'disabled' } });
  assert.equal(resolveWorkerReasoning(resolved, 'xhigh').effort, 'high');
  assert.equal(resolveWorkerReasoning({ ...resolved, baseUrl: 'https://claude.example/v1' }, 'low').claude, undefined);
  assert.equal(resolveWorkerReasoning({ ...resolved, model: 'sonnet' }, 'low').claude, undefined);
  providers[provider].models[0].reasoningEfforts = false;
  assert.equal((await models.list())[0].reasoning, undefined);
  assert.equal(resolveWorkerReasoning(await models.resolve(binding), 'low').claude, undefined);
});

test('applies the Ark route rule without assuming capability on other Chat endpoints', () => {
  const route = { protocol: 'openai-completions', model: 'deepseek-v4-1-flash-economy-261017',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3' };
  assert.deepEqual(resolveWorkerReasoning(route), { efforts: ['off', 'low', 'medium', 'high', 'max'], defaultEffort: 'default', effort: 'default', gateway: 'default' });
  assert.equal(resolveWorkerReasoning(route, 'medium').gateway, 'high');
  assert.equal(resolveWorkerReasoning(route, 'high').gateway, 'high');
  assert.equal(resolveWorkerReasoning(route, 'max').gateway, 'max');
  assert.equal(resolveWorkerReasoning(route, 'provider-default').gateway, 'default');
  assert.equal(resolveWorkerReasoning(route, 'off').gateway, 'off');
  assert.deepEqual(resolveWorkerReasoning({ ...route, reasoningDisabled: true }), {
    efforts: [], defaultEffort: 'default', effort: 'default', gateway: 'default',
  });
  assert.equal(resolveWorkerReasoning({ ...route, baseUrl: 'https://api.siliconflow.cn/v1' }, 'high').gateway, undefined);
  assert.equal(resolveWorkerReasoning({ ...route, model: 'other' }, 'high').gateway, undefined);
  assert.equal(resolveWorkerReasoning({ ...route, protocol: 'anthropic-messages' }, 'high').gateway, undefined);
});

test('preserves adopted native Claude adaptive reasoning while the saved mapping matches', async t => {
  const { ctx, providers } = fixture();
  const dataRoot = await mkdtemp(join(tmpdir(), 'workpai-reasoning-settings-'));
  t.after(() => rm(dataRoot, { recursive: true, force: true }));
  const selection = { provider: 'anthropic', model: 'shared-model' };
  providers.anthropic.baseURL = 'https://api.anthropic.com/v1';
  const efforts = { off: null, low: 'low', max: 'max' };
  providers.anthropic.models[0].reasoningEfforts = efforts;
  const binding = await createWorkerModels(ctx).select(selection);
  const directory = join(dataRoot, 'workers');
  await mkdir(directory);
  await writeFile(join(directory, 'reasoning-evidence.json'), JSON.stringify([[binding.routeId, {
    stamp: JSON.stringify([Object.entries(efforts).sort(), undefined]), capability: { mode: 'adaptive' },
  }]]));

  const models = createWorkerModels(ctx, { dataRoot });
  const route = (await models.list()).find(model => model.provider === selection.provider);
  assert.deepEqual(route.reasoning.efforts, ['off', 'low', 'max']);
  assert.deepEqual(resolveWorkerReasoning(await models.resolve(binding), 'max').claude,
    { thinking: { type: 'adaptive' }, effort: 'max' });
  providers.anthropic.models[0].reasoningEfforts = { high: 'high' };
  assert.equal((await models.resolve(binding)).adaptiveReasoning, undefined);
});

test('keeps Ark replay compatible when a declared label maps to a different wire level', () => {
  const route = { protocol: 'openai-completions', model: 'deepseek-v4-1-flash-economy-261017',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    reasoningEfforts: { off: null, low: 'low', medium: 'medium', high: 'high' },
    modelReasoning: { defaultEffort: 'medium' },
  };
  assert.deepEqual(resolveWorkerReasoning(route, 'default'), {
    efforts: ['off', 'low', 'medium', 'high'], defaultEffort: 'medium', effort: 'medium', gateway: 'high',
  });
});

test('uses declared compatible route effort values and its DSH default without exposing wire mappings', async () => {
  const { ctx, providers } = fixture();
  const provider = 'chat';
  const model = 'deepseek-ai/DeepSeek-V4-Flash';
  const reasoning = { efforts: [{ id: 'off', name: 'Off' }, { id: 'minimal', name: 'Minimal' }, { id: 'high', name: 'High' }], defaultEffort: 'high' };
  providers[provider].baseURL = 'https://api.siliconflow.cn/v1';
  providers[provider].models[0] = {
    ...providers[provider].models[0], id: model, reasoningEfforts: { off: null, minimal: 'low', high: 'max' },
  };
  ctx.modelController.catalog = async () => ({ groups: [{ id: provider, models: [{ id: model, reasoning }] }] });
  const resolveModelInfo = ctx.llm.resolveModelInfo;
  ctx.llm.resolveModelInfo = async (...args) => ({ ...await resolveModelInfo(...args), reasoning });
  const models = createWorkerModels(ctx);
  const binding = await models.select({ provider, model });
  assert.deepEqual((await models.list())[0].reasoning, {
    efforts: ['off', 'minimal', 'high'], defaultEffort: 'high', sessionDefaultEffort: 'high', routeId: binding.routeId,
    labels: { off: 'Off', minimal: 'Minimal', high: 'High' },
  });
  const resolved = await models.resolve(binding);
  assert.deepEqual(resolveWorkerReasoning(resolved).gateway, { effort: 'max' });
  assert.deepEqual(resolveWorkerReasoning(resolved, 'minimal').gateway, { effort: 'low' });
  assert.equal(resolveWorkerReasoning(resolved, 'off').gateway, undefined);
  assert.deepEqual(resolveWorkerReasoning({ ...resolved, baseUrl: 'https://api.deepseek.com' }, 'high'), {
    efforts: [], defaultEffort: 'default', effort: 'default',
  });
  const withExplicitOff = { ...resolved, reasoningEfforts: { ...resolved.reasoningEfforts, off: 'none' } };
  assert.deepEqual(resolveWorkerReasoning(withExplicitOff, 'off').gateway, { effort: 'none' });
  assert.deepEqual(resolveWorkerReasoning({ ...withExplicitOff, modelReasoning: { defaultEffort: 'off' } }).gateway, { effort: 'none' });
  assert.equal(resolveWorkerReasoning({ ...withExplicitOff, modelReasoning: undefined }).gateway, undefined);
  delete providers[provider].models[0].reasoningEfforts;
  assert.equal((await models.list())[0].reasoning, undefined);
  assert.deepEqual(resolveWorkerReasoning(await models.resolve(binding), 'high'), {
    efforts: [], defaultEffort: 'default', effort: 'default',
  });
});

test('resolves context capacity and configured image input without changing persisted model bindings', async () => {
  const { ctx, providers } = fixture();
  const resolveModelInfo = ctx.llm.resolveModelInfo;
  ctx.llm.resolveModelInfo = async (...args) => ({
    ...await resolveModelInfo(...args), context: { contextWindow: 131_072 },
    inputModalities: providers.chat.models[0].input.length ? providers.chat.models[0].input : providers.chat.defaultInput,
  });
  const models = createWorkerModels(ctx);
  const binding = await models.select(chatSelection);
  assert.equal(binding.contextWindow, undefined);
  assert.equal(binding.acceptsImages, undefined);
  assert.equal((await models.resolve(binding)).contextWindow, 131_072);
  assert.equal((await models.resolve(binding)).acceptsImages, undefined);
  providers.chat.models[0].input = ['text', 'image'];
  assert.equal((await models.resolve(binding)).acceptsImages, true);
});

test('reading the meter uses the current capacity only for the original route without fetching the key', async () => {
  const { ctx, providers, keyReads } = fixture();
  let contextWindow = 1_000_000;
  ctx.llm.resolveModelInfo = async () => ({ name: 'Shared', context: { contextWindow } });
  const models = createWorkerModels(ctx);
  const binding = await models.select(chatSelection);
  contextWindow = 272_000;
  assert.equal(await models.contextWindow(binding, 1_000_000), 272_000);
  assert.equal(await models.contextWindow(chatSelection, 1_000_000), undefined);
  for (contextWindow of [0, NaN, 0.5, undefined]) {
    assert.equal(await models.contextWindow(binding, 1_000_000), undefined);
  }
  contextWindow = 128_000;
  providers.chat.baseURL = 'https://changed.example/v1';
  assert.equal(await models.contextWindow(binding, 1_000_000), undefined);
  assert.deepEqual(keyReads, []);
});

test('streaming meter updates recheck changed routes only once per settings revision', async t => {
  const { ctx, providers } = fixture();
  const listeners = new Map();
  ctx.on = (event, listener) => listeners.set(event, listener);
  ctx.llm.resolveModelInfo = async () => ({ name: 'Shared', context: { contextWindow: 272_000 } });
  const models = createWorkerModels(ctx);
  const binding = await models.select(chatSelection);
  const settings = t.mock.method(ctx.settings, 'describe');
  assert.equal(await models.contextWindow(binding, 272_000), 272_000);
  assert.equal(settings.mock.callCount(), 0);
  for (let index = 0; index < 5; index++) {
    assert.equal(await models.contextWindow(binding, 1_000_000), 272_000);
  }
  assert.equal(settings.mock.callCount(), 1);
  providers.chat.baseURL = 'https://changed.example/v1';
  listeners.get('settings/document-updated')('fixture-settings', 1);
  assert.equal(await models.contextWindow(binding, 1_000_000), undefined);
  assert.equal(settings.mock.callCount(), 2);
});

test('validates secure routes while accepting local HTTP development endpoints', async () => {
  const { ctx, providers } = fixture();
  const models = createWorkerModels(ctx);
  for (const baseURL of [
    'http://127.remote.test/v1', 'http://192.168.0.2/v1', 'https://user:password@host.test/v1',
    'https://host.test/v1?key=secret', 'https://host.test/v1#frag', 'ftp://host.test/v1',
  ]) {
    providers.chat.baseURL = baseURL;
    await assert.rejects(models.select(chatSelection), error => !error.message.includes(baseURL) && /HTTPS/u.test(error.message));
  }
  for (const baseURL of ['http://127.0.0.1:1234/v1', 'http://localhost:1234/v1', 'http://[::1]:1234/v1']) {
    providers.chat.baseURL = baseURL;
    const binding = await models.select(chatSelection);
    assert.equal((await models.resolve(binding)).baseUrl, baseURL);
  }
});

test('allows key rotation but blocks a changed endpoint or reference before using credentials', async () => {
  const { ctx, providers, keys, keyReads } = fixture();
  const models = createWorkerModels(ctx);
  const binding = await models.select(chatSelection);
  keys.set('CHAT_API_KEY', ' rotated-key ');
  assert.equal((await models.resolve(binding)).apiKey, 'rotated-key');
  providers.chat.baseURL = 'https://different.example/v1';
  await assert.rejects(models.resolve(binding), { status: 409 });
  providers.chat.baseURL = 'https://chat.example/ai/v1';
  providers.chat.apiKeyEnv = 'ANTHROPIC_TEST_KEY';
  await assert.rejects(models.resolve(binding), { status: 409 });
  assert.deepEqual(keyReads, ['CHAT_API_KEY']);
});

test('checks the binding again after an asynchronous credential read', async () => {
  for (const [field, value] of [
    ['baseURL', 'https://different.example/v1'], ['apiKeyEnv', 'ANTHROPIC_TEST_KEY'], ['api', 'openai-responses'],
  ]) {
    const { ctx, providers } = fixture();
    const keyRead = Promise.withResolvers();
    const release = Promise.withResolvers();
    ctx.credentials.resolve = async ref => {
      keyRead.resolve(ref);
      return release.promise;
    };
    const models = createWorkerModels(ctx);
    const binding = await models.select(chatSelection);
    const resolution = models.resolve(binding);
    assert.equal(await keyRead.promise, 'CHAT_API_KEY');
    providers.chat[field] = value;
    release.resolve({ value: 'unused-secret' });
    await assert.rejects(resolution, { status: 409 });
  }
});
