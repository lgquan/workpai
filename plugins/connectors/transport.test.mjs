import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { discoverTools, withTransport } from './transport.mjs';
import { oauthBrowser, oauthProvider } from './oauth.mjs';

test('discovers tools from stdio and legacy SSE', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'workpai-mcp-stdio-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const fixture = join(folder, 'server.cjs');
  await writeFile(fixture, `
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, method, params } = JSON.parse(line);
      if (id === undefined) return;
      const result = method === 'initialize'
        ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: {name:'fixture',version:'1'} }
        : { tools: [{ name: process.env.FIXTURE_TOOL, inputSchema: {type:'object'} }] };
      process.stdout.write(JSON.stringify({ jsonrpc:'2.0', id, result }) + '\\n');
    });
  `);
  const stdio = await withTransport({ transportType: 'stdio', command: process.execPath, args: [fixture],
    env: { FIXTURE_TOOL: 'test_stdio' } }, t.signal, discoverTools);
  assert.deepEqual(stdio.map(tool => tool.name), ['test_stdio']);

  let session;
  const server = createServer(async (request, response) => {
    if (request.method === 'GET') {
      session = new SSEServerTransport('/messages', response);
      const mcp = new Server({ name: 'SSE fixture', version: '1' }, { capabilities: { tools: {} } });
      mcp.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [{ name: 'test_sse', inputSchema: { type: 'object' } }] }));
      await mcp.connect(session);
    } else await session.handlePostMessage(request, response);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const sse = await withTransport({ transportType: 'sse', url: 'http://127.0.0.1:' + server.address().port + '/sse',
    headers: new Headers() }, t.signal, discoverTools);
  assert.deepEqual(sse.map(tool => tool.name), ['test_sse']);
});

test('uses OAuth metadata, browser callback, PKCE and saved tokens for HTTP tools', async t => {
  let base;
  let challenge;
  let toolsRequested = 0;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, base);
    const json = data => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    if (url.pathname === '/.well-known/oauth-protected-resource/mcp') return json({ resource: base + '/mcp', authorization_servers: [base] });
    if (url.pathname === '/.well-known/oauth-authorization-server') return json({
      issuer: base, authorization_endpoint: base + '/authorize', token_endpoint: base + '/token',
      registration_endpoint: base + '/register', response_types_supported: ['code'], code_challenge_methods_supported: ['S256'],
    });
    if (url.pathname === '/register') {
      const metadata = JSON.parse(Buffer.concat(await Array.fromAsync(req)));
      return json({ ...metadata, client_id: 'fixture-client' });
    }
    if (url.pathname === '/token') {
      const params = new URLSearchParams(Buffer.concat(await Array.fromAsync(req)).toString());
      assert.equal(params.get('code'), 'fixture-code');
      challenge = params.get('code_verifier');
      return json({ access_token: 'fixture-access', token_type: 'Bearer', refresh_token: 'fixture-refresh' });
    }
    if (url.pathname !== '/mcp') return res.writeHead(404).end();
    if (req.headers.authorization !== 'Bearer fixture-access') return res.writeHead(401, {
      'WWW-Authenticate': 'Bearer resource_metadata="' + base + '/.well-known/oauth-protected-resource/mcp"',
    }).end();
    if (req.method !== 'POST') return res.writeHead(405).end();
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)));
    if (body.id === undefined) return res.writeHead(202).end();
    const result = body.method === 'initialize'
      ? { protocolVersion: body.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
      : { tools: [{ name: 'test_oauth', inputSchema: { type: 'object' } }] };
    if (body.method === 'tools/list') toolsRequested++;
    return json({ jsonrpc: '2.0', id: body.id, result });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = 'http://127.0.0.1:' + server.address().port;
  t.after(() => { server.closeAllConnections(); server.close(); });
  const config = { transportType: 'http', url: base + '/mcp', headers: new Headers() };
  const signal = AbortSignal.any([t.signal, AbortSignal.timeout(5000)]);
  const saved = new Map();
  const credentials = { resolve: ref => ({ value: saved.get(ref) }), set: (ref, value) => saved.set(ref, value) };
  let callback;
  await oauthBrowser(signal, url => {
    callback = (async () => {
      const auth = new URL(url);
      assert.equal(auth.searchParams.get('code_challenge_method'), 'S256');
      const redirect = new URL(auth.searchParams.get('redirect_uri'));
      redirect.searchParams.set('code', 'fixture-code');
      redirect.searchParams.set('state', 'incorrect');
      assert.equal((await fetch(redirect)).status, 404);
      redirect.searchParams.set('state', auth.searchParams.get('state'));
      assert.equal((await fetch(redirect)).status, 200);
    })();
  }, async browser => {
    const provider = oauthProvider(credentials, 'test', signal, browser);
    await assert.rejects(withTransport(config, signal, discoverTools, provider), { authRejected: true });
    const tools = await withTransport(config, signal, discoverTools, provider, await browser.code);
    assert.deepEqual(tools.map(tool => tool.name), ['test_oauth']);
  });
  await callback;
  assert.ok(challenge?.length >= 43);
  await withTransport(config, signal, discoverTools, oauthProvider(credentials, 'test', signal));
  assert.equal(toolsRequested, 2);
});
