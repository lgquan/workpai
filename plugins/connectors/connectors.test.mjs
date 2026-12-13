import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { apply } from './index.mjs';

test('connected HTTP tools are available in every valid project and stop working when disconnected', async t => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'workpai-connectors-'));
  const secrets = new Map();
  const credentials = {
    set: (ref, value) => secrets.set(ref, value),
    resolve: ref => ({ value: secrets.get(ref) }),
    unset: ref => secrets.delete(ref),
  };
  const projects = [{ id: 'a', sessionIds: ['chat-a'] }, { id: 'b', sessionIds: ['chat-b'] }];
  const registry = { get: id => projects.find(project => project.id === id), archivedSessionIds: [] };
  let plugin, dispose, calls = 0;
  const ctx = { get: key => key === 'credentials' ? credentials : registry,
    provide: (_, value) => { plugin = value; }, effect: setup => { dispose = setup(); } };
  const endpoint = '/mcp?actor=fixture&scope=read%3Anews';
  let gate = Promise.withResolvers();
  let offline = false;
  let handshakes = 0;
  const remote = createServer(async (request, response) => {
    if (request.url !== endpoint) return response.writeHead(404).end();
    if (request.method !== 'POST') return response.writeHead(405).end();
    if (request.headers.authorization !== 'Bearer fixture-secret') return response.writeHead(401).end();
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)));
    if (body.method === 'initialize') {
      handshakes++;
      await gate.promise;
      if (offline) return response.writeHead(503).end();
    }
    const schema = { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] };
    const handlers = {
      initialize: () => ({ protocolVersion: body.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } }),
      'tools/list': () => ({ tools: [{ name: 'find_issue', inputSchema: schema }, { name: 'find_pr', inputSchema: schema }] }),
      'tools/call': () => { calls++; return { content: [{ type: 'text', text: body.params.arguments.query }] }; },
    };
    if (body.id === undefined) return response.writeHead(202).end();
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: handlers[body.method]() }));
  });
  remote.listen(0, '127.0.0.1');
  await once(remote, 'listening');
  t.after(async () => { remote.closeAllConnections(); remote.close(); await dispose(); await rm(dataRoot, { recursive: true, force: true }); });
  const url = 'http://127.0.0.1:' + remote.address().port + endpoint;
  await apply(ctx, { dataRoot });
  async function action(input, status = 200) {
    const response = await plugin.fetch(new Request('http://localhost/api/connectors', input
      ? { method: 'POST', headers: { 'x-workpai-connectors': '1' }, body: JSON.stringify(input) } : undefined), '/api/connectors');
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    return data;
  }
  const local = async () => (await action()).entries.find(row => row.name === 'local');
  async function settled() {
    for (let i = 0; i < 200; i++) {
      const item = await local();
      if (!item?.connecting) return item;
      await delay(10, undefined, { signal: t.signal });
    }
    assert.fail('Timed out waiting for connector discovery');
  }
  const mixed = await action({ action: 'import', text: JSON.stringify({ servers: {
    local: { type: 'http', url, headers: { Authorization: 'Bearer fixture-secret' } },
    unsupported: { type: 'websocket', url },
  } }) });
  assert.deepEqual(mixed.result.map(item => Boolean(item.imported)), [true, false]);
  const entry = await local();
  assert.equal(entry.connecting, true);
  assert.notEqual(entry.id, 'github');
  assert.equal(entry.installed, true);
  assert.equal(entry.connected, false);
  assert.equal(entry.url, url);
  const path = join(dataRoot, 'connectors', 'connections.json');
  assert.ok(!(await readFile(path, 'utf8')).includes('fixture-secret'));
  assert.equal(plugin.openWorker('a', 'chat-a', t.signal), undefined);
  await action({ action: 'probe', id: entry.id }, 409);
  gate.resolve();
  assert.equal((await settled()).connected, true);
  assert.equal(handshakes, 1);
  assert.equal(calls, 0);
  assert.ok(plugin.openWorker('b', 'chat-b', t.signal));
  assert.equal(plugin.openWorker('a', 'chat-b', t.signal), undefined);
  const worker = plugin.openWorker('a', 'chat-a', t.signal);
  const [server] = Object.values(worker.servers);
  const [direct, peer] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1' });
  await server.instance.connect(peer);
  await client.connect(direct);
  t.after(() => client.close());
  const { tools } = await client.listTools();
  assert.equal(tools.length, 2);
  assert.ok(tools.some(tool => tool.description.startsWith('local · find_pr\n')));
  assert.equal((await client.callTool({ name: tools[0].name, arguments: { query: 'issue 1' } })).content[0].text, 'issue 1');
  const paused = await action({ action: 'set-enabled', id: entry.id, enabled: false });
  assert.equal(paused.connected, true);
  assert.equal(paused.enabled, false);
  assert.equal(plugin.openWorker('b', 'chat-b', t.signal), undefined);
  assert.equal((await client.callTool({ name: tools[0].name, arguments: { query: 'paused' } })).isError, true);
  await action({ action: 'set-enabled', id: entry.id, enabled: true });
  assert.ok(plugin.openWorker('b', 'chat-b', t.signal));
  registry.archivedSessionIds.push('chat-a');
  assert.equal((await client.callTool({ name: tools[0].name, arguments: { query: 'archived' } })).isError, true);
  registry.archivedSessionIds.pop();
  await action({ action: 'disconnect', id: entry.id });
  assert.equal((await client.callTool({ name: tools[0].name, arguments: { query: 'issue 2' } })).isError, true);
  assert.equal(plugin.openWorker('b', 'chat-b', t.signal), undefined);
  assert.equal(calls, 1);
  await dispose();
  await apply(ctx, { dataRoot });
  assert.equal((await local()).connecting, false);
  assert.equal((await local()).connected, false);
  await action({ action: 'probe', id: entry.id });
  await dispose();
  const beforeUpgrade = JSON.parse(await readFile(path, 'utf8'));
  delete beforeUpgrade.find(row => row.id === entry.id).autoConnect;
  Object.assign(beforeUpgrade.find(row => row.id === entry.id), {
    enabled: false, projects: ['a'], selected: [], selectionSet: true,
  });
  await writeFile(path, JSON.stringify(beforeUpgrade));
  offline = true;
  await apply(ctx, { dataRoot });
  assert.equal(plugin.openWorker('b', 'chat-b', t.signal), undefined);
  const failed = await settled();
  assert.equal(failed.connected, false);
  assert.deepEqual(failed.tools, []);
  assert.match(failed.lastTest.error, /MCP 请求失败/);
  await dispose();
  offline = false;
  await apply(ctx, { dataRoot });
  assert.equal((await settled()).connected, true);
  assert.ok(plugin.openWorker('b', 'chat-b', t.signal));
  const migrated = JSON.parse(await readFile(path, 'utf8')).find(row => row.id === entry.id);
  assert.deepEqual(migrated.tools.map(item => item.name), ['find_issue', 'find_pr']);
  for (const key of ['enabled', 'projects', 'selected', 'selectionSet']) assert.ok(!Object.hasOwn(migrated, key));
  const edited = await action({ action: 'edit-json', id: entry.id, text: JSON.stringify({ local: {
    type: 'http', url, headers: { Authorization: null }, includeTools: ['find_*'], excludeTools: ['find_pr'],
    supports_parallel_tool_calls: true,
  } }) });
  assert.equal(edited.connecting, true);
  assert.equal((await settled()).connected, true);
  assert.equal(edited.url, url);
  assert.equal(edited.supportsParallelToolCalls, true);
  assert.deepEqual(edited.headers, [{ name: 'Authorization' }]);
  const filtered = [...plugin.openWorker('a', 'chat-a', t.signal).tools.values()];
  assert.deepEqual(filtered.map(({ tool }) => tool.name), ['find_issue']);
  await action({ action: 'set-enabled', id: entry.id, enabled: false });
  await dispose();
  await apply(ctx, { dataRoot });
  assert.equal((await local()).connecting, false);
  assert.equal((await local()).enabled, false);
  gate = Promise.withResolvers();
  const enabling = await action({ action: 'set-enabled', id: entry.id, enabled: true });
  assert.equal(enabling.connecting, true);
  await action({ action: 'disconnect', id: entry.id });
  gate.resolve();
  assert.equal((await local()).autoConnect, false);
  assert.equal((await local()).connected, false);
  await action({ action: 'delete', id: entry.id });
  assert.equal(secrets.size, 0);
});

test('bulk discovery limits concurrent probes and discards obsolete configurations', async t => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'workpai-bulk-'));
  const gate = Promise.withResolvers();
  const requests = [];
  const remote = createServer(async (request, response) => {
    if (request.method !== 'POST') return response.writeHead(405).end();
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)));
    if (body.id === undefined) return response.writeHead(202).end();
    if (body.method === 'initialize') {
      requests.push(request.url);
      await gate.promise;
    }
    const result = body.method === 'initialize'
      ? { protocolVersion: body.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'bulk', version: '1' } }
      : { tools: [{ name: request.url.slice(1), inputSchema: { type: 'object' } }] };
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
  });
  remote.listen(0, '127.0.0.1');
  await once(remote, 'listening');
  const url = 'http://127.0.0.1:' + remote.address().port;
  let plugin, dispose;
  t.after(async () => {
    gate.resolve();
    await dispose?.();
    remote.closeAllConnections();
    remote.close();
    await rm(dataRoot, { recursive: true, force: true });
  });
  await apply({ get: () => ({ resolve: () => undefined }), provide: (_, value) => { plugin = value; },
    effect: setup => { dispose = setup(); } }, { dataRoot });
  async function api(input) {
    const response = await plugin.fetch(new Request('http://localhost/api/connectors', input && {
      method: 'POST', headers: { 'x-workpai-connectors': '1' }, body: JSON.stringify(input),
    }), '/api/connectors');
    assert.equal(response.status, 200);
    return response.json();
  }
  const services = Object.fromEntries(['one', 'two', 'three', 'four', 'five', 'six'].map(name => [name, { url: url + '/' + name }]));
  services.account = { url: url + '/oauth', auth: 'oauth' };
  await api({ action: 'import', text: JSON.stringify(services) });
  const { entries } = await api();
  const byName = name => entries.find(item => item.name === name);
  assert.equal(entries.filter(item => item.connecting).length, 6);
  assert.equal(byName('account').connecting, false);
  for (let i = 0; i < 200 && requests.length < 4; i++) await delay(10, undefined, { signal: t.signal });
  assert.deepEqual(requests.slice().sort(), ['/four', '/one', '/three', '/two']);
  await api({ action: 'delete', id: byName('six').id });
  await api({ action: 'delete', id: byName('two').id });
  await api({ action: 'edit-json', id: byName('one').id, text: JSON.stringify({ one: { url: url + '/changed' } }) });
  gate.resolve();
  let final;
  for (let i = 0; i < 200; i++) {
    final = (await api()).entries;
    if (!final.some(item => item.connecting)) break;
    await delay(10, undefined, { signal: t.signal });
  }
  assert.deepEqual(final.filter(item => item.connected).flatMap(item => item.tools.map(tool => tool.name)).sort(),
    ['changed', 'five', 'four', 'three']);
  assert.ok(!final.some(item => item.name === 'two' || item.name === 'six'));
  assert.ok(!requests.includes('/six') && !requests.includes('/oauth'));
});

test('GitHub browser authorization immediately exposes all tools and can be canceled or disconnected', async t => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'workpai-github-'));
  const directory = join(dataRoot, 'connectors');
  const project = { id: 'project', title: 'Fixture', sessionIds: ['chat'] };
  const another = { id: 'other', title: 'Other', sessionIds: ['second-chat'] };
  const registry = { get: id => [project, another].find(item => item.id === id) };
  const records = new Map();
  const credentials = {
    resolve: key => records.has(key) ? { value: records.get(key), source: 'file' } : undefined,
    set: async (key, value) => records.set(key, value),
    unset: t.mock.fn(async key => records.delete(key)),
  };
  let plugin, dispose, opened = 0;
  const prepared = Promise.withResolvers();
  const waiting = Promise.withResolvers();
  const ctx = {
    get: key => key === 'credentials' ? credentials : registry,
    provide: (_, value) => { plugin = value; },
    effect: setup => { dispose = setup(); },
  };
  const saved = join(directory, 'connections.json');
  await mkdir(directory);
  await writeFile(saved, JSON.stringify([{ id: 'github', url: 'https://api.githubcopilot.com/mcp/readonly',
    headers: [{ name: 'Authorization', ref: 'legacy-ref' }], connected: true, enabled: true,
    projects: [project.id], tools: [], selected: ['issue_read'], selectionSet: true }]));
  const options = { dataRoot, githubOAuthDependencies: {
    wait: async (_, __, { signal }) => signal.throwIfAborted(),
    async request(url, { body, signal }) {
      if (url.endsWith('/device/code')) {
        opened++;
        if (opened === 1) await prepared.promise;
        return Response.json({ device_code: 'fixture-device', user_code: 'ABCD-1234',
          verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5 });
      }
      assert.equal(body.get('device_code'), 'fixture-device');
      if (opened === 1) {
        waiting.resolve(signal);
        await delay(60_000, undefined, { signal });
      }
      if (opened === 2) return Response.json({ error: 'access_denied' });
      return Response.json({ access_token: 'fixture-access', token_type: 'bearer', expires_in: 28800 });
    },
    async mcp(url, headers, signal, execute) {
      return execute({
      async callTool({ name, arguments: args }, _, { signal }) {
        if (name === 'issue_read') {
          return { content: [{ type: 'text', text: 'Issue ' + args.number }] };
        }
        assert.equal(name, 'get_me');
        return { structuredContent: { login: 'fixture' }, content: [{ type: 'text', text: '{"login":"fixture"}' }] };
      },
      async listTools() {
        return { tools: [{ name: 'issue_read', inputSchema: { type: 'object' } },
          { name: 'pull_request_read', inputSchema: { type: 'object' } }] };
      },
      }, signal);
    },
  } };
  t.after(async () => {
    prepared.resolve();
    await dispose?.();
    await rm(dataRoot, { recursive: true, force: true });
  });

  async function api(action, fields = {}, expectedStatus = 200) {
    const request = new Request('http://localhost/api/connectors', action && {
      method: 'POST', headers: { 'x-workpai-connectors': '1' }, body: JSON.stringify({ action, id: 'github', ...fields }),
    });
    const response = await plugin.fetch(request, '/api/connectors');
    const result = await response.json();
    assert.equal(response.status, expectedStatus, JSON.stringify(result));
    return result;
  }
  async function status(value) {
    for (let attempt = 0; attempt < 100; attempt++) {
      const snapshot = await api();
      if (snapshot.githubAuth.status === value) return snapshot.entries[0];
      await delay(10, undefined, { signal: t.signal });
    }
    assert.fail('GitHub authorization did not reach ' + value);
  }

  await apply(ctx, options);
  const available = await status('idle');
  assert.equal(available.connected, false);
  assert.equal(available.installed, false);
  await api('set-enabled', { enabled: true }, 400);
  assert.deepEqual(credentials.unset.mock.calls[0].arguments, ['legacy-ref']);
  assert.equal(plugin.openWorker(project.id, 'chat', t.signal), undefined);
  await api('github-token', { token: 'unused' }, 400);
  assert.deepEqual(await api('github-authorize'), { status: 'pending', phase: 'preparing' });
  assert.deepEqual((await api()).githubAuth, { status: 'pending', phase: 'preparing' });
  prepared.resolve();
  const signal = await waiting.promise;
  assert.deepEqual((await api()).githubAuth, { status: 'pending', phase: 'browser',
    url: 'https://github.com/login/device', userCode: 'ABCD-1234' });
  await api('github-cancel');
  assert.equal(signal.aborted, true);
  await status('idle');
  await api('github-authorize');
  await status('failed');
  await api('github-authorize');
  const entry = await status('connected');
  assert.equal(entry.connected, true);
  assert.equal(entry.installed, true);
  assert.equal(entry.enabled, true);
  assert.deepEqual(entry.tools.map(item => item.name), ['issue_read', 'pull_request_read']);
  assert.ok(plugin.openWorker(another.id, 'second-chat', t.signal));
  const worker = plugin.openWorker(project.id, 'chat', t.signal);
  const [server] = Object.values(worker.servers);
  const [direct, peer] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1' });
  await server.instance.connect(peer);
  await client.connect(direct);
  t.after(() => client.close());
  const { tools } = await client.listTools();
  assert.equal(tools.length, 2);
  const issue = await client.callTool({ name: tools.find(tool => tool.description.startsWith('GitHub · issue_read\n')).name,
    arguments: { number: 42 } });
  assert.equal(issue.content[0].text, 'Issue 42');
  assert.equal(plugin.openWorker(project.id, 'unrelated-chat', t.signal), undefined);
  assert.ok(!(await readFile(saved, 'utf8')).includes('legacy-ref'));
  const paused = await api('set-enabled', { enabled: false });
  assert.equal(paused.connected, true);
  assert.equal(paused.enabled, false);
  assert.equal(plugin.openWorker(another.id, 'second-chat', t.signal), undefined);
  assert.equal((await client.callTool({ name: tools[0].name, arguments: { number: 43 } })).isError, true);
  await dispose();
  await apply(ctx, options);
  const restored = await status('connected');
  assert.equal(restored.connected, true);
  assert.equal(opened, 3);
  assert.equal(restored.installed, true);
  assert.equal(restored.enabled, false);
  assert.deepEqual(restored.tools, entry.tools);
  assert.equal(plugin.openWorker(project.id, 'chat', t.signal), undefined);
  await api('set-enabled', { enabled: true });
  assert.ok(plugin.openWorker(another.id, 'second-chat', t.signal));
  await api('disconnect');
  assert.equal(records.size, 0);
  const disconnected = await status('idle');
  assert.equal(disconnected.connected, false);
  assert.equal(disconnected.installed, true);
  await api('github-authorize');
  assert.equal((await status('connected')).installed, true);
  assert.ok(records.size > 0);
  await api('delete');
  const deleted = await status('idle');
  assert.equal(deleted.connected, false);
  assert.equal(deleted.installed, false);
  assert.equal(deleted.tools.length, 0);
  assert.equal(records.size, 0);
  assert.equal(plugin.openWorker(project.id, 'chat', t.signal), undefined);
  await dispose();
  await apply(ctx, options);
  assert.equal((await status('idle')).installed, false);
});
