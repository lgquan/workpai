import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Script } from 'node:vm';
import test from 'node:test';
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

  const combinedBundle = packages.map(name => `${name}/client.js`).join(',');
  const combined = adaptModelProviderOrderClient(combinedBundle)(`${settings}\n${model}`);
  assert.doesNotThrow(() => new Script(combined));
  assert.match(combined, /IconChevronUpOutlineRegular/u);
  assert.match(combined, /providerOrder\.sort\(state\.groups,group=>group\.id/u);

  const styles = await readFile(new URL('../../plugins/ui/model-provider-order.css', import.meta.url), 'utf8');
  assert.match(styles, /\.workpai-provider-order-row:hover \.workpai-provider-order-actions/u);
  assert.match(styles, /\.workpai-provider-order-row:focus-within \.workpai-provider-order-actions/u);
});
