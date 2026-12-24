import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectMcp as connect } from '../test/mcp-fixture.mjs';
import { createAihotServer } from './aihot.mjs';
import { createClockServer } from './clock.mjs';
import { createHandoffServer } from './handoff.mjs';

test('AIHOT enforces the skill switch, allowed origin and 128 KiB byte limit', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workpai-aihot-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let available = false;
  const client = await connect(t, createAihotServer(t.signal, root, () => available));
  const read = path => client.callTool({ name: 'read', arguments: { path } });
  const endpoint = '/api/v1/agent/latest';
  const exact = '测'.repeat(43_690) + 'ok';
  let payload = exact;
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url.href, 'https://aihot.news' + endpoint);
    assert.equal(options.redirect, 'error');
    return new Response(payload);
  });
  assert.equal((await read(endpoint)).isError, true);
  available = true;
  assert.equal((await read('https://example.org' + endpoint)).isError, true);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal((await read(endpoint)).content[0].text, exact);
  payload += '!';
  const long = await read(endpoint);
  assert.equal(long.isError, true);
  assert.match(long.content[0].text, /过长/u);
  assert.equal(fetch.mock.callCount(), 2);
});

test('the read-only MCP clock reports the host time zone and local time for the same UTC instant', async t => {
  const client = await connect(t, createClockServer());
  const [clock] = (await client.listTools()).tools;
  assert.equal(clock.name, 'current_time');
  assert.equal(clock.annotations.readOnlyHint, true);
  assert.equal(clock.annotations.openWorldHint, false);
  const before = Date.now();
  const reply = await client.callTool({ name: clock.name, arguments: {} });
  const after = Date.now();
  assert.equal(reply.content.length, 1);
  assert.equal(reply.content[0].type, 'text');
  const result = JSON.parse(reply.content[0].text);
  const instant = new Date(result.utc);
  assert.ok(before <= instant.getTime() && instant.getTime() <= after);
  const local = new Intl.DateTimeFormat('en-CA', { dateStyle: 'short', timeStyle: 'medium', hourCycle: 'h23' });
  assert.deepEqual(result, {
    localTime: local.format(instant), timeZone: local.resolvedOptions().timeZone, utc: instant.toISOString(),
  });
});

test('planning handoff requires a valid draft and reports whether the host accepted it', async t => {
  const submissions = [];
  const client = await connect(t, createHandoffServer(value => {
    submissions.push(value);
    return submissions.length === 1;
  }, { projectPlanning: true }));
  const submit = args => client.callTool({ name: 'submit', arguments: args });
  const evidence = { verification: [{ check: 'Tests', outcome: 'passed' }] };
  assert.equal((await submit(evidence)).isError, true);
  assert.equal((await submit({ projectPlan: { summary: 'Review', criteria: ['OK', ' OK '] } })).isError, true);
  assert.deepEqual(submissions, []);
  const draft = { projectPlan: { summary: 'Review', criteria: ['Check output'] } };
  const accepted = await submit({ projectPlan: { summary: ' Review ', criteria: [' Check output '] } });
  assert.ok(!accepted.isError);
  assert.deepEqual(submissions, [draft]);
  assert.equal((await submit(draft)).isError, true);
  assert.deepEqual(submissions, [draft, draft]);
});
