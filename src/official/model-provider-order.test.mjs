import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Script } from 'node:vm';
import test from 'node:test';
import { previewNoticeAdapter } from '../../plugins/brand/preview-notice.mjs';
import { modelSettingsAdapter } from '../../plugins/ui/model-settings.mjs';
import { workerComposerAdapter } from './worker/native-composer.mjs';
import {
  adaptModelProviderOrderClient, createModelProviderOrder, modelProviderOrderEndpoint, moveProvider, sortProviders,
} from './model-provider-order.mjs';

const row = id => ({ entry: { provider: id } });

test('sorts settings rows and model groups with one saved order and stable fallback', () => {
  const providers = ['openai', 'anthropic', 'gemini'].map(row);
  assert.deepEqual(sortProviders(providers, value => value.entry.provider, []), providers);
  assert.deepEqual(sortProviders(providers, value => value.entry.provider, ['gemini', 'anthropic']),
    ['gemini', 'anthropic', 'openai'].map(row));
  assert.deepEqual(sortProviders(['openai', 'anthropic', 'gemini'], value => value, ['gemini', 'anthropic']),
    ['gemini', 'anthropic', 'openai']);
});

test('moves one provider at a time and rejects moves beyond list boundaries', () => {
  assert.deepEqual(moveProvider(['openai', 'anthropic', 'gemini'], 'anthropic', -1), ['anthropic', 'openai', 'gemini']);
  assert.deepEqual(moveProvider(['openai', 'anthropic', 'gemini'], 'anthropic', 1), ['openai', 'gemini', 'anthropic']);
  assert.equal(moveProvider(['openai', 'anthropic'], 'openai', -1), undefined);
  assert.equal(moveProvider(['openai', 'anthropic'], 'anthropic', 1), undefined);
  assert.equal(moveProvider(['openai', 'openai'], 'openai', 1), undefined);
});

test('persists one global order through the provider-order endpoint', async () => {
  let saved = { providerIds: [] };
  const domain = { global: { get: () => saved, async set(value) { saved = value; } }, async close() {} };
  const ctx = { storageDomain: { open: async spec => { assert.equal(spec.name, 'workpai_model_provider_order'); return domain; } } };
  const order = await createModelProviderOrder(ctx);
  assert.match(order.injection().text, /workPaiModelProviderOrder/u);
  const response = await order.handle(new Request('http://127.0.0.1/api/model-provider-order', {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ providerIds: ['anthropic', 'openai'] }),
  }), '/api/model-provider-order');
  assert.equal(response.status, 200);
  assert.deepEqual(saved, { providerIds: ['anthropic', 'openai'] });
  const models = [{ provider: 'openai', id: 'a' }, { provider: 'openai', id: 'b' }, { provider: 'anthropic', id: 'c' }];
  assert.deepEqual(order.sortModels(models).map(model => model.id), ['c', 'a', 'b']);
  assert.equal((await order.handle(new Request('http://127.0.0.1/api/model-provider-order', {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ providerIds: ['openai', 'openai'] }),
  }), '/api/model-provider-order')).status, 400);
  assert.equal((await order.handle(new Request('http://127.0.0.1/api/model-provider-order', {
    method: 'PUT', headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' },
    body: JSON.stringify({ providerIds: ['openai'] }),
  }), '/api/model-provider-order')).status, 403);
});

test('runs the injected order client with no server-side module references', async () => {
  const saved = { providerIds: ['gemini', 'anthropic'] };
  const domain = { global: { get: () => saved, async set(value) { Object.assign(saved, value); } }, async close() {} };
  const ctx = { storageDomain: { open: async () => domain } };
  const order = await createModelProviderOrder(ctx);
  const requests = [];
  const context = {
    document: { documentElement: { lang: 'en' } },
    navigator: { language: 'en' },
    fetch: async (url, options) => {
      requests.push({ url, options });
      return { ok: true, json: async () => JSON.parse(options.body) };
    },
  };

  new Script(order.injection().text).runInNewContext(context);
  const client = context.workPaiModelProviderOrder;
  assert.equal(JSON.stringify(client.sort(['openai', 'anthropic', 'gemini'], value => value)),
    JSON.stringify(['gemini', 'anthropic', 'openai']));
  assert.equal(await client.ensure(['gemini', 'anthropic', 'openai']), true);
  assert.equal(JSON.stringify(client.getSnapshot().providerIds), JSON.stringify(['gemini', 'anthropic', 'openai']));
  assert.equal(await client.ensure(['openai', 'gemini']), true);
  assert.equal(JSON.stringify(client.getSnapshot().providerIds), JSON.stringify(['gemini', 'openai']));
  assert.equal(await client.move(['gemini', 'openai'], 'openai', -1), true);
  assert.equal(JSON.stringify(client.getSnapshot().providerIds), JSON.stringify(['openai', 'gemini']));
  assert.equal(requests.length, 3);
  assert.equal(requests[0].url, modelProviderOrderEndpoint);
});

test('shows a localized message when persisting a provider move fails', async () => {
  const domain = { global: { get: () => ({ providerIds: [] }), async set() {} }, async close() {} };
  const order = await createModelProviderOrder({ storageDomain: { open: async () => domain } });
  const context = {
    document: { documentElement: { lang: 'zh-CN' } },
    navigator: { language: 'zh-CN' },
    fetch: async () => ({ ok: false }),
  };

  new Script(order.injection().text).runInNewContext(context);
  assert.equal(await context.workPaiModelProviderOrder.ensure(['openai']), false);
  assert.equal(context.workPaiModelProviderOrder.getSnapshot().error, '无法保存供应商顺序，请重试。');
});

test('adapts both installed DSH lists and keeps the manual provider order reactive', async () => {
  const packages = [
    '@deepseek-ai/dsh-client-ui-settings-models',
    '@deepseek-ai/dsh-client-ui-model-selection',
  ];
  for (const name of packages) {
    const bundle = `${name}/client.js`;
    const source = await readFile(new URL(import.meta.resolve(`${name}/client`)), 'utf8');
    const adapted = adaptModelProviderOrderClient(bundle)(source);
    assert.doesNotThrow(() => new Script(adapted), name);
    assert.match(adapted, /workPaiModelProviderOrder/u, name);
    assert.match(adapted, /subscribe/u, name);
  }

  const settingsName = packages[0];
  const settings = await readFile(new URL(import.meta.resolve(`${settingsName}/client`)), 'utf8');
  const configured = adaptModelProviderOrderClient(`${settingsName}/client.js`)(settings);
  assert.match(configured, /IconChevronUpOutlineRegular/u);
  assert.match(configured, /IconChevronDownOutlineRegular/u);
  assert.match(configured, /orderIndex===0/u);
  assert.match(configured, /orderIndex===configuredIds\.length-1/u);
  assert.match(configured, /aria-label/u);
  assert.match(configured, /workpai-provider-order-row/u);
  assert.doesNotMatch(configured, /title:providerOrder\.label/u);
  const reconcileHook = configured.indexOf('providerOrder.ensure(initialConfiguredIds)');
  const loadingBranch = configured.indexOf('if(state.status===`idle`)');
  assert.ok(reconcileHook >= 0 && loadingBranch >= 0 && reconcileHook < loadingBranch,
    'the provider reconciliation hook must run before loading and error early returns');

  const modelName = packages[1];
  const model = await readFile(new URL(import.meta.resolve(`${modelName}/client`)), 'utf8');
  const selected = adaptModelProviderOrderClient(`${modelName}/client.js`)(model);
  assert.match(selected, /providerOrderSnapshot/);
  assert.match(selected, /providerOrder\.sort\(state\.groups,group=>group\.id/);
  assert.ok(selected.includes('choices.length===0&&(function renderModelSetup('));
  assert.ok(selected.includes('t(choices.length===0?`empty.models`:`search.empty`)'));
  assert.ok(selected.includes("settings.openSection('models')"));
  const shell = await readFile(new URL(import.meta.resolve('@deepseek-ai/dsh-client-ui-settings-general/client')), 'utf8');
  assert.ok(shell.includes('name:`sidebar.settings`,locale:NS,store:shellStore'));
  assert.ok(shell.includes('shellStore={...shellHandle,create:()=>shellInstance}'),
    'the model setup action needs the same settings instance as the sidebar');

  const combinedBundle = packages.map(name => `${name}/client.js`).join(',');
  const combined = [previewNoticeAdapter, modelSettingsAdapter, adaptModelProviderOrderClient]
    .reduce((source, adapter) => adapter(combinedBundle)(source), `${settings}\n${model}`);
  assert.doesNotThrow(() => new Script(combined));
  assert.ok(combined.includes('if(!globalThis.screenVoiceNative)ctx.slots.inject(`settings.onboarding`'));
  assert.ok(combined.includes('workpai:welcome-complete'));
  assert.ok(combined.includes('在会话输入框右上角选择模型'));
  assert.ok(combined.includes('const initial=customEnabled?`custom`:`catalog`'));
  const bindings = new Set(combined.match(/\b_deepseek_ai_dsh_client_ui_primitives\w*(?=\.)/gu));
  for (const binding of bindings) {
    assert.ok(settings.includes(binding + '=require(') && model.includes(binding + '=require('),
      `unknown DSH primitives binding ${binding}`);
  }
  assert.match(combined, /IconChevronUpOutlineRegular/u);
  assert.match(combined, /providerOrder\.sort\(state\.groups,group=>group\.id/u);

  const styles = await readFile(new URL('../../plugins/ui/model-provider-order.css', import.meta.url), 'utf8');
  assert.match(styles, /\.workpai-provider-order-row:hover \.workpai-provider-order-actions/u);
  assert.match(styles, /\.workpai-provider-order-row:focus-within \.workpai-provider-order-actions/u);
});

test('composer checks the visible selection before handing the draft or its attachments to DSH', async () => {
  const name = '@deepseek-ai/dsh-client-ui-conversation';
  const bundle = name + '/client.js';
  const source = await readFile(new URL(import.meta.resolve(name + '/client')), 'utf8');
  const adapted = modelSettingsAdapter(bundle)(workerComposerAdapter(bundle)(source));
  assert.doesNotThrow(() => new Script(adapted));
  const method = adapted.slice(adapted.indexOf('async sink('), adapted.indexOf('async steerQueue('));
  const input = new Script(`({${method}})`).runInNewContext();
  const state = { routable: false, groups: [], failures: [] };
  const directory = { store: { getSnapshot: () => state }, load: async () => ({ ...state, routable: true }) };
  const services = { sessions: { subagentAddress() {} }, modelDirectories: { directoryFor: () => directory } };
  input.rootCtx = { get: key => services[key], locale: { resolveText: copy => copy.zh } };
  const sent = [];
  input.conversation = () => ({ sendSession: (...args) => { sent.push(args); return { kind: 'success' }; } });
  const args = [{ sessionId: 'session-workpai-global-router-test' }, 'hello', ['file'], 'queue', new AbortController().signal];
  assert.match((await input.sink(...args)).text, /添加提供商/u);
  state.groups.push({ id: 'local', models: [{ id: 'demo' }] });
  assert.match((await input.sink(...args)).text, /选择模型/u);
  assert.equal(sent.length, 0);
  state.routable = null;
  assert.equal((await input.sink(...args)).kind, 'success');
  assert.deepEqual(sent[0].slice(0, args.length), args);
  state.routable = true;
  state.pending = { provider: 'local', model: 'new-choice' };
  assert.equal((await input.sink(...args)).kind, 'error');
  assert.equal(sent.length, 1);
});

test('task creation, reactivation and manual runs check the linked selection before the default', async () => {
  const name = '@deepseek-ai/dsh-client-ui-schedule';
  const source = await readFile(new URL(import.meta.resolve(name + '/client')), 'utf8');
  const adapted = modelSettingsAdapter(name + '/client.js')(source);
  assert.doesNotThrow(() => new Script(adapted));
  const settle = adapted.slice(adapted.indexOf('async function settle(call)'), adapted.indexOf('function inputCorrection('));
  const detail = adapted.slice(adapted.indexOf('const taskModelFailure ='), adapted.indexOf('const taskBindings='));
  const create = adapted.slice(adapted.indexOf('onCreateTask:async request=>{'), adapted.indexOf('})},TaskManagerPage)'));
  const valid = { provider: 'local', model: 'demo' };
  const unavailable = { provider: 'other', model: 'demo' };
  const catalog = { groups: [{ id: 'local', models: [{ id: 'demo' }] }], default: unavailable, failures: [] };
  const target = { kind: 'session', sessionId: 'linked' };
  const manager = { hooks: { catalog: { getSnapshot: () => ({ records: [{ id: 'task', target }] }) } }, retainCreated() {} };
  const ok = value => ({ ok: true, value });
  let selected = valid;
  const calls = [];
  const remote = {
    models: { catalog: () => ok(catalog) },
    session: { projections: ({ sessionId }) => {
      assert.equal(sessionId, 'linked');
      return ok({ values: { modelSelection: { next: selected } } });
    } },
    schedule: Object.fromEntries(['create', 'edit', 'run'].map(key => [key, () => {
      calls.push(key);
      return ok({});
    }])),
  };
  const actions = new Script(`${settle}${detail}({ ...detail.hostActions, ${create}})`).runInNewContext({
    ctx: { remote }, manager, reportedDelete() {}, openSession() {}, refresh() {},
  });
  assert.equal((await actions.onCreateTask({ target: { kind: 'new' } })).failed, 'host.chooseModel');
  assert.equal((await actions.onCreateTask({ target: { kind: 'new_once' } })).failed, 'host.chooseModel');
  assert.equal(await actions.run('task'), 'queued');
  selected = unavailable;
  catalog.default = valid;
  assert.equal((await actions.run('task')).failed, 'host.chooseLinkedModel');
  assert.equal((await actions.edit({ id: 'task', patch: { active: true } })).failed, 'host.chooseLinkedModel');
  assert.equal(await actions.edit({ id: 'task', patch: { active: false } }), 'saved');
  assert.ok((await actions.onCreateTask({ target: { kind: 'new' } })).created);
  catalog.groups = [];
  assert.equal((await actions.onCreateTask({ target: { kind: 'new' } })).failed, 'host.configureModel');
  remote.models.catalog = () => { throw new Error('offline'); };
  assert.equal((await actions.run('task')).failed, 'host.modelCheckFailed');
  assert.deepEqual(calls, ['run', 'edit', 'create']);
});
