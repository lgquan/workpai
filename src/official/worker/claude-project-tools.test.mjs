import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connectMcp as connect } from '../test/mcp-fixture.mjs';
import { createMemoryAgentTools, createPlanTools, createProjectTools, createTaskTools, jsonToolResult } from './claude-project-tools.mjs';

test('memory organizer accepts verified records without exposing source details or falling back to originals', async t => {
  const decision = { kind: 'decision', id: 'd', revision: 2, title: '范围', text: '验收' };
  const segment = { kind: 'segment', id: 's', revision: 1, title: '摘要', text: '段'.repeat(651) };
  const { mcpServers } = createMemoryAgentTools(input => {
    if (input.source) return { original: null };
    return { records: input.query === '验收' ? [{ ...decision, sources: ['private'] }, segment] : [] };
  }, undefined, t.signal);
  const client = await connect(t, mcpServers.workpai_memory);
  const lookup = async args => {
    const reply = await client.callTool({ name: 'search_project_memory', arguments: args });
    assert.ok(!reply.isError, reply.content[0].text);
    return JSON.parse(reply.content[0].text);
  };
  assert.deepEqual(await lookup({ query: '未匹配' }), { records: [] });
  assert.deepEqual(await lookup({ query: '验收' }), {
    records: [decision, { ...segment, text: '段'.repeat(650), truncated: true }],
  });
  assert.deepEqual(await lookup({ source: { conversationId: 'c', messageId: 'm' } }), { original: null });
});

test('project memory requires one selector and limits decision versions, text and sources', async t => {
  const decisionId = 'c91e4386-f905-41a3-88eb-178753738662';
  const sourceRefs = Array.from({ length: 4 }, (_, i) => ({ conversationId: 'c', messageId: String(i) }));
  const versions = Array.from({ length: 7 }, (_, index) => ({
    state: 'active', body: '文'.repeat(index ? 1000 : 1001), sourceRefs, revision: 7 - index,
  }));
  const calls = [];
  const { servers } = createProjectTools({ lookupMemory(input) { calls.push(input); return { versions }; } });
  const client = await connect(t, servers.workpai_memory);
  const lookup = args => client.callTool({ name: 'search_project_memory', arguments: args });
  for (const args of [{}, { decisionId, query: 'release' }]) {
    const invalid = await lookup(args);
    assert.equal(invalid.isError, true);
    assert.match(invalid.content[0].text, /请提供一项/u);
  }
  const result = await lookup({ decisionId });
  assert.deepEqual(calls, [{ decisionId }]);
  const entries = JSON.parse(result.content[0].text).versions;
  assert.deepEqual(entries.map(entry => entry.revision), [7, 6, 5, 4, 3, 2]);
  assert.deepEqual(entries[0], {
    revision: 7, state: 'active', current: true, text: '文'.repeat(1000), truncated: true, sourceRefs: sourceRefs.slice(0, 3),
  });
  assert.equal(entries[1].current, false);
  assert.equal(entries[1].truncated, undefined);
});

test('ledger write access follows registration and task results omit internal fields', async t => {
  const read = () => ({ total: 0 });
  const readonly = createProjectTools({ projectLedger: { read } });
  const reader = await connect(t, readonly.servers.workpai_project_ledger);
  assert.deepEqual((await reader.listTools()).tools.map(tool => tool.name), ['read_project_ledger']);
  assert.deepEqual([...readonly.access], [['mcp__workpai_project_ledger__read_project_ledger', 'read']]);

  const changes = [];
  const task = { id: 't', revision: 'r', planId: 'p', title: 'Review', status: 'pending' };
  const { servers, access } = createProjectTools({ projectLedger: {
    read, write(change) { changes.push(change); return { task: { ...task, notes: 'internal' } }; },
  } });
  assert.equal(access.get('mcp__workpai_project_ledger__update_project_ledger'), 'write');
  const writer = await connect(t, servers.workpai_project_ledger);
  const submit = title => writer.callTool({
    name: 'update_project_ledger', arguments: { change: { action: 'createTask', fields: { title } } },
  });
  assert.equal((await submit('  ')).isError, true);
  const result = await submit(' Review ');
  assert.deepEqual(changes, [{ action: 'createTask', fields: { title: 'Review' }, evidence: [] }]);
  assert.deepEqual(JSON.parse(result.content[0].text), { task });
});

test('JSON tools return ordinary errors but propagate cancellation before and during execution', async () => {
  const fail = jsonToolResult(async () => { throw new Error('lookup failed'); });
  assert.deepEqual(await fail(), { isError: true, content: [{ type: 'text', text: 'lookup failed' }] });
  const scope = new AbortController();
  const stopped = new Error('worker stopped');
  let calls = 0;
  const run = jsonToolResult(async () => {
    calls++;
    scope.abort(stopped);
    throw new Error('late failure');
  }, scope.signal);
  await assert.rejects(run(), error => error === stopped);
  await assert.rejects(run(), error => error === stopped);
  assert.equal(calls, 1);
});

test('task tools keep source history and image access separate and validate parallel jobs before dispatch', async t => {
  const continuation = { history: offset => ({ text: String(offset), nextOffset: offset + 10 }) };
  const readOnly = await connect(t, createTaskTools({ continuation }).workpai_source_chat);
  assert.deepEqual((await readOnly.listTools()).tools.map(tool => tool.name), ['read_history']);
  const history = await readOnly.callTool({ name: 'read_history', arguments: {} });
  assert.deepEqual(JSON.parse(history.content[0].text), { text: '0', nextOffset: 10 });

  const calls = [];
  const servers = createTaskTools({
    continuation: { ...continuation, image: async id => {
      if (id !== 1) throw new Error('missing image');
      return { data: 'YWJj', media_type: 'image/png' };
    } },
    startParallelWork(jobs, signal) {
      assert.ok(signal instanceof AbortSignal);
      calls.push(jobs);
      return { count: jobs.length };
    },
  });
  const source = await connect(t, servers.workpai_source_chat);
  const image = id => source.callTool({ name: 'read_image', arguments: { id } });
  assert.deepEqual((await image(1)).content, [{ type: 'image', data: 'YWJj', mimeType: 'image/png' }]);
  assert.equal((await image(2)).isError, true);
  const parallel = await connect(t, servers.workpai_parallel);
  const start = jobs => parallel.callTool({ name: 'start_work', arguments: { jobs } });
  const job = { title: ' Check ', task: ' Run tests ' };
  assert.equal((await start(Array(7).fill(job))).isError, true);
  const accepted = await start([job]);
  assert.deepEqual(JSON.parse(accepted.content[0].text), { count: 1 });
  assert.deepEqual(calls, [[{ title: 'Check', task: 'Run tests' }]]);
});

test('plan and project instruction tools send only validated input to their own callbacks', async t => {
  const calls = [];
  const plan = await connect(t, createPlanTools(text => calls.push(text)).workpai_planning);
  const submit = markdown => plan.callTool({ name: 'submit_plan', arguments: { markdown } });
  assert.equal((await submit('   ')).isError, true);
  assert.ok(!(await submit(' # Plan ')).isError);
  const recordMutation = path => calls.push(path);
  const setup = await connect(t, createTaskTools({
    recordMutation,
    proposeProjectInstructions(patch, beforeSave) {
      assert.equal(beforeSave, recordMutation);
      calls.push(patch);
      return { status: 'preview' };
    },
  }).workpai_project_setup);
  const propose = patch => setup.callTool({ name: 'propose_project_instructions', arguments: { patch } });
  assert.equal((await propose('x'.repeat(48_001))).isError, true);
  assert.deepEqual(JSON.parse((await propose('patch')).content[0].text), { status: 'preview' });
  assert.deepEqual(calls, ['# Plan', 'patch']);
});
