import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { persistentGithub } from './github-oauth.mjs';
import { githubClientId, githubDeviceUrl, githubMcpUrl } from './github-oauth-config.mjs';

test('device flow respects polling intervals, saves and rotates credentials without a server or client secret', async t => {
  const records = new Map();
  const credentials = {
    resolve: name => records.has(name) ? { value: records.get(name), source: 'file' } : undefined,
    set: async (name, value) => records.set(name, value),
    unset: async name => records.delete(name),
  };
  let browserCount = 0;
  let refreshCount = 0;
  let polls = 0;
  let expected = 'fixture-access';
  let rejected = false;
  let transientFailures = 0;
  const intervals = [];
  const config = {
    credentials, lifetime: t.signal,
    async wait(ms, _, { signal }) {
      intervals.push(ms);
      signal.throwIfAborted();
    },
    async request(url, options) {
      assert.equal(options.body.get('client_id'), githubClientId);
      assert.equal(options.body.has('client_secret'), false);
      assert.equal(options.redirect, 'error');
      if (url === 'https://github.com/login/device/code') {
        browserCount++;
        return Response.json({ device_code: 'fixture-device', user_code: 'ABCD-1234',
          verification_uri: githubDeviceUrl, expires_in: 900, interval: 5 });
      }
      assert.equal(url, 'https://github.com/login/oauth/access_token');
      if (options.body.get('grant_type') === 'refresh_token') {
        refreshCount++;
        assert.equal(options.body.get('refresh_token'), 'fixture-refresh');
        expected = 'fixture-rotated';
        return Response.json({ access_token: expected, refresh_token: 'fixture-next-refresh',
          token_type: 'bearer', expires_in: 28800, refresh_token_expires_in: 100000 });
      }
      assert.equal(options.body.get('device_code'), 'fixture-device');
      if (++polls === 1) return Response.json({ error: 'authorization_pending' });
      if (polls === 2) return Response.json({ error: 'slow_down', interval: 10 });
      return Response.json({ access_token: expected, refresh_token: 'fixture-refresh',
        token_type: 'bearer', expires_in: 28800, refresh_token_expires_in: 100000 });
    },
    async mcp(url, headers, signal, execute) {
      assert.equal(url, githubMcpUrl);
      assert.equal(headers.Authorization, 'Bearer ' + expected);
      signal.throwIfAborted();
      if (transientFailures > 0) { transientFailures--; throw new Error('Temporary network failure'); }
      if (rejected) throw Object.assign(new Error('Invalid grant'), { authRejected: true });
      return execute({
        callTool: async () => ({ content: [{ type: 'text', text: '{}' }] }),
        listTools: async () => ({ tools: [{ name: 'get_me', inputSchema: { type: 'object' } }] }),
      }, signal);
    },
    async acceptTools(tools) { assert.deepEqual(tools.map(tool => tool.name), ['get_me']); },
  };
  async function waitFor(auth, status) {
    for (let index = 0; index < 400; index++) {
      if (auth.state().status === status) return;
      await delay(5, undefined, { signal: t.signal });
    }
    assert.fail('Unexpected OAuth state: ' + auth.state().status);
  }
  let auth = persistentGithub(config);
  t.after(() => auth.cancel());
  auth.restore();
  await waitFor(auth, 'idle');
  auth.start();
  await waitFor(auth, 'connected');
  assert.equal(browserCount, 1);
  assert.equal(records.size, 1);
  assert.deepEqual(intervals, [5000, 5000, 10000]);
  await auth.cancel();
  auth = persistentGithub(config);
  transientFailures = 1;
  auth.restore();
  await waitFor(auth, 'connected');
  assert.equal(browserCount, 1);
  await auth.cancel();
  const [key, raw] = [...records.entries()][0];
  records.set(key, JSON.stringify({ ...JSON.parse(raw), expiresAt: 0 }));
  auth = persistentGithub(config);
  auth.restore();
  await waitFor(auth, 'connected');
  assert.equal(refreshCount, 1);
  assert.ok(records.get(key).includes('fixture-next-refresh'));
  assert.equal(browserCount, 1);
  await Promise.all([auth.use(t.signal, async () => 'ok'), auth.use(t.signal, async () => 'ok')]);
  assert.equal(refreshCount, 1);
  rejected = true;
  await assert.rejects(auth.use(t.signal, async () => 'ok'));
  assert.equal(auth.state().status, 'failed');
  assert.equal(records.size, 0);
  await auth.disconnect();
});
