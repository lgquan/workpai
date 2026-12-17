import assert from 'node:assert/strict';
import { readFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Script, runInNewContext } from 'node:vm';
import { createGlobalMemory } from '../memory/global/index.mjs';
import { openGlobalMemoryStore } from '../memory/global/store.mjs';
import { searchTokens } from '../../src/official/search-text.mjs';
import { test } from 'node:test';
import { globalRouterClientAdapter } from './native-client.mjs';
import { createGlobalRouter, globalRouterId } from './index.mjs';
import { historyIndex, historyPage, segmentBoundary } from './history.mjs';
import { workerComposerAdapter } from '../../src/official/worker/native-composer.mjs';

function log(count) {
  const events = [];
  function append(type, data) { events.push({ type, data, seq: events.length, time: events.length }); }
  append('model/selection', { provider: 'local', model: 'demo' });
  for (let turn = 1; turn <= count; turn++) {
    append('turn/start', { turn });
    append('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'question ' + turn }] });
    append('assistant/message', { message: { content: [{ type: 'text', text: 'answer ' + turn }] } });
    append('turn/end', { turn, reason: { kind: 'completed' } });
  }
  return events;
}

test('only complete idle boundaries can carry context and model selection', () => {
  assert.equal(segmentBoundary(log(999)), undefined);
  const events = log(1000);
  const { context, model } = segmentBoundary(events);
  assert.equal(model.model, 'demo');
  assert.equal(JSON.parse(context).messages.at(-1).text, 'answer 1000');
  assert.equal(JSON.parse(context).messages.length, 16);
  for (const event of [{ type: 'turn/start' }, { type: 'compaction/start' },
    { type: 'agent/inbox/spliced', data: { inserted: [{}] } },
    { type: 'turn/end', data: { reason: { kind: 'interrupted' } } }]) {
    assert.equal(segmentBoundary([...events, event]), undefined);
  }
});

test('backward pages cross segments once, never crossing a project permission reset', async () => {
  const logs = new Map([['new', log(31)], ['old', log(43)]]);
  const history = [...logs].map(([sessionId, events]) => ({ sessionId, length: events.length }));
  history.push({ sessionId: 'different-scope' });
  const entries = [];
  for (;;) {
    const page = await historyPage(history, entries[0]?.event.seq ?? 0, row => logs.get(row.sessionId));
    entries.unshift(...page.entries);
    if (!page.hasMore) break;
    assert.equal(page.entries[0].event.type, 'turn/start');
  }
  assert.equal(entries.length, 74 * 4 + 2);
  entries.forEach(({ event }, index) => assert.equal(event.seq, index - entries.length));
  assert.equal(new Set(entries.filter(x => x.event.type === 'turn/start').map(x => x.event.data.turn)).size, 74);
  assert.equal(logs.get('new')[0].seq, 0);
});

test('restored follow-ups reach the active segment only across uninterrupted natural history', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const active = globalRouterId + '-11111111-1111-4111-8111-111111111111';
  const intermediate = globalRouterId + '-22222222-2222-4222-8222-222222222222';
  for (const scenario of ['rotated', 'cleared', 'resetting', 'permission', 'rebound']) {
    const state = { sessionId: active, history: [
      { sessionId: intermediate, length: 4100 }, { sessionId: globalRouterId, length: 4000 },
    ] };
    if (scenario === 'cleared') state.history = [];
    if (scenario === 'resetting') state.retiringId = intermediate;
    if (scenario === 'permission') delete state.history[0].length;
    const stored = new Map([['current', state], ['active', [
      { runId: 'run', workspaceId: 'workspace', directory: '/project', conversationId: 'chat',
        origin: globalRouterId, destination: 'original' },
    ]]]);
    const ctx = {
      storageDomain: { open: async () => ({ table: () => ({ get: key => stored.get(key), put: (key, rows) => stored.set(key, rows) }) }) },
      workspaceRegistry: { get: () => ({ path: '/project', sessionIds: ['chat'] }) },
      on: () => () => {}, logger: console,
    };
    const memory = { projectUses: () => [] };
    const projects = { onGlobalChange: () => () => {}, globalReferencesCurrent: () => true, accessibleConversationIds: () => ['chat'] };
    const deliveries = [];
    const router = await createGlobalRouter(ctx, tmpdir(), undefined, memory, projects, undefined, undefined, {
      projectRun: () => ({ status: 'completed', reply: 'done' }),
      followups: {
        accepts: target => target === 'original' && scenario !== 'rebound',
        send(target, _text, _key, valid, item) {
          deliveries.push([target, item.origin, valid()]);
          return 'sent';
        },
      },
    });
    try {
      t.mock.timers.tick(120);
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(deliveries, scenario === 'rotated' ? [['original', active, true]] : [], scenario);
      assert.deepEqual(stored.get('active'), [], scenario);
    } finally { await router.close(); }
  }
});

test('cold rotation never resolves the old agent, restores after restart and clears all segments', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'workpai-marina-history-'));
  const state = new Map();
  const agents = new Map();
  let archived;
  const events = log(1000);
  events.at(-2).data.message.id = 'last-reply';
  const removed = [];
  const ctx = {
    storageDomain: { open: async () => ({ table: () => ({ get: key => state.get(key), put: (key, value) => state.set(key, value) }) }) },
    sessionPersistence: { stat: async id => id === globalRouterId ? archived : undefined,
      open: async id => { assert.equal(id, globalRouterId); return { read: async () => ({ events }), close() {} }; } },
    sessions: { get: id => agents.get(id)?.session, flush: async () => true },
    agents, on: () => () => {}, logger: { warn: console.warn },
    sessionTitle: { get: session => session.title, rename: (session, title) => { session.title = { title, source: { kind: 'user' } }; } },
    sessionController: {
      async create({ sessionId, cwd, agentPreset }) {
        let model;
        agents.set(sessionId, { session: { id: sessionId, header: { cwd, agentPreset }, seq: 0 },
          status: 'idle', inbox: { hasPending: false }, whenIdle: async () => {},
          model: { current: () => model, select(value) { model = value; } } });
        return { sessionId };
      },
      async resolveAgent(id) { return { agent: agents.get(id) }; },
    },
  };
  const create = () => createGlobalRouter(ctx, directory, async id => removed.push(id));
  let router = await create();
  t.after(async () => {
    await router.close();
    await rm(directory, { recursive: true, force: true });
  });
  async function request(action, body) {
    const path = '/api/global-router/' + action;
    const response = await router.handle(new Request('http://localhost' + path, { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), path);
    assert.equal(response.status, 200);
    return response.json();
  }
  await request('open');
  archived = agents.get(globalRouterId).session;
  agents.clear();
  const { sessionId } = await request('open');
  assert.notEqual(sessionId, globalRouterId);
  assert.equal(agents.get(sessionId).model.current().model, 'demo');
  assert.equal(router.acceptsInput(globalRouterId), false);
  await router.close();
  router = await create();
  assert.equal((await request('open')).sessionId, sessionId);
  assert.equal(await router.previousReply(sessionId, 'last-reply', new AbortController().signal), 'answer 1000');
  assert.equal((await request('history', { sessionId, before: 0 })).entries.at(-1).event.data.turn, Number.MAX_SAFE_INTEGER - events.length + 1000);
  const index = historyIndex(join(directory, 'global-router'), ctx.sessionPersistence, () => true);
  try {
    const hits = await index.search(state.get('current').history, { query: 'answer', from: 0, to: 5000 }, 0, 1, undefined, () => {});
    assert.equal(hits[0].text, 'answer 1000');
  } finally { index.close(); }
  const fresh = await request('reset', { sessionId });
  const cleared = new DatabaseSync(join(directory, 'global-router', 'history.sqlite'));
  try {
    assert.equal(cleared.prepare('SELECT count(*) AS n FROM blocks').get().n, 0);
    assert.equal(cleared.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name GLOB 'chat_*'").get().n, 0);
  } finally { cleared.close(); }
  assert.deepEqual(removed, [sessionId, globalRouterId]);
  assert.equal(state.get('current').continuation, undefined);
  assert.equal(await router.previousReply(fresh.sessionId, 'last-reply', new AbortController().signal), '');
  assert.equal((await request('history', { ...fresh, before: 0 })).entries.length, 0);
});

test('the installed DSH controller accepts archived pages then continues receiving live messages', async () => {
  const bundle = '@deepseek-ai/dsh-api-session-controller/client.js';
  const source = await readFile(new URL(import.meta.resolve('@deepseek-ai/dsh-api-session-controller/client')), 'utf8');
  const patched = globalRouterClientAdapter(bundle)(workerComposerAdapter(bundle)(source));
  new Script(patched);
  const code = patched.slice(patched.indexOf('var Session=class'), patched.indexOf('function scheduleFrame('));
  const events = log(51);
  const Session = runInNewContext(code + ';Session', { window: { isWorkPaiGlobalRouter: () => true },
    fetch: async (_, request) => ({ ok: true, json: () => historyPage([{ length: events.length }],
      JSON.parse(request.body).before, () => events) }), console, SessionLogOffset: value => value });
  const entries = [];
  const session = Object.assign(Object.create(Session.prototype), { sessionId: globalRouterId,
    events: {}, openState: 'open', openGeneration: 0, historyLoadStatus: 'idle', olderRequest: null,
    pendingHistory: null, notifier: { markDirty() {} }, assistantStream: { replace: items => items },
    eventSource: { replace() {}, prepend(items) { entries.unshift(...items); }, append(item) { entries.push(item); } },
    submissionSettlements: new Map() });
  session.installWindow([], false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(session.blankBit, false);
  assert.equal(entries.length, 100);
  await session.loadOlder({ deferConsumption: true });
  assert.equal(session.consumeOlder(), true);
  await session.loadOlder();
  assert.equal(session.hasMore, false);
  assert.equal(entries.length, events.length);
  session.appendLive({ type: 'event', event: { seq: 0, type: 'turn/start', data: { turn: 1 } } });
  assert.equal(entries.at(-1).event.seq, 0);
});

async function recallFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'workpai-recall-'));
  await mkdir(join(directory, 'global-router'));
  const old = log(1000);
  old[2].data.content[0].text = '海獭的发布计划 ' + '长文本'.repeat(2100) + ' WorkPai "v1"';
  old[3].data.message.content.push({ type: 'thinking', text: '内部推理' });
  old[6].data.source.kind = 'injected';
  old[6].data.content[0].text = '内部消息';
  old[7].data.interrupted = true;
  old[7].data.message.content[0].text = '内部中断';
  old.push({ type: 'tool/result', seq: old.length, data: { text: '内部工具' } });
  const logs = new Map([['middle', log(2)], ['old', old]]);
  const state = { sessionId: globalRouterId, history: [...logs].map(([sessionId, events]) => ({ sessionId, length: events.length })) };
  const live = log(2);
  live.push({ ...old[1], seq: live.length }, { ...old[2], seq: live.length + 1 });
  const session = { id: globalRouterId, get seq() { return live.length; }, snapshotEvents: (a, b) => live.slice(a, b) };
  const store = openGlobalMemoryStore(directory, searchTokens);
  store.setEnabled(false);
  store.initialize('old', old.length);
  store.save('old', old.length, { title: '海獭发布', summary: '海獭发布计划', tags: [], startedAt: 2, endedAt: 3,
    organizedAt: 10, turnCount: 1, sources: [{ seq: 2, time: 2, role: 'user' }, { seq: 3, time: 3, role: 'assistant' }] });
  store.close();
  const memory = createGlobalMemory(directory, { tokenize: searchTokens, runner: {} });
  let created;
  let router;
  const tools = new Map();
  const ctx = {
    storageDomain: { open: async () => ({ table: () => ({ get: () => state }) }) },
    on(name, handler) { if (name === 'agent/created') created = handler; return () => {}; },
    sessionPersistence: { open: async id => ({ read: async () => ({ events: logs.get(id) }), close() {} }) },
  };
  async function restart() {
    await router?.close();
    router = await createGlobalRouter(ctx, directory, undefined, memory);
    created({ agent: { id: session.id, session, ctx: {
      systemPrompt: { section() {}, getSectionOrder() {}, suppressRuntimeContext() {}, context() {}, getContextOrder() {} },
      tools: { register: tool => tools.set(tool.name, tool), restrict() {}, setExecutor() {} },
    } } });
  }
  t.after(async () => {
    await router?.close();
    await memory.close();
    await rm(directory, { recursive: true, force: true });
  });
  await restart();
  const run = (name, input, signal = new AbortController().signal) => tools.get(name).execute(input, { signal });
  return { logs, live, state, restart, memory, directory, run,
    search: (input, signal) => run('search_global_chat', input, signal),
    read: input => run('read_global_memory_source', input) };
}

test('Marina reads only cited originals, pages long text and checks deletion and access again', async t => {
  const { logs, read, run, state, directory, search } = await recallFixture(t);
  const [{ id }] = run('search_global_memory', { query: '海獭' }).summaries;
  const first = await read({ id });
  assert.equal(first.messages[0].text.length, 6000);
  const rest = await read({ id, cursor: first.nextCursor });
  assert.equal(first.messages[0].text + rest.messages[0].text, logs.get('old')[2].data.content[0].text);
  assert.equal(rest.messages[1].text, 'answer 1');
  assert.equal(rest.nextCursor, null);
  state.history.splice(1, 0, { sessionId: 'scope-reset' });
  assert.equal((await read({ id })).status, 'unavailable');
  state.history.splice(1, 1);
  const pending = read({ id });
  // Commit the deletion before the pending block read resumes.
  const store = openGlobalMemoryStore(directory, searchTokens);
  try { store.remove(id); } finally { store.close(); }
  assert.equal((await pending).status, 'unavailable');
  assert.equal((await read({ id })).status, 'unavailable');
  assert.equal((await search({ query: '海獭' })).messages.length, 1);
  assert.equal(run('search_global_memory', { query: '海獭' }).summaries.length, 0);
});

test('a memory in the live segment reads its exact message until the timeline is cleared', async t => {
  const { memory, directory, live, read, search } = await recallFixture(t);
  const store = openGlobalMemoryStore(directory, searchTokens);
  let id;
  try {
    store.initialize(globalRouterId, 0);
    id = store.remember(globalRouterId, { seq: 2, time: 2, role: 'user' }, 'question', 3).id;
  } finally { store.close(); }
  assert.equal((await read({ id })).messages[0].text, 'question 1');
  const path = '/api/workpai-global-memory/clear';
  const response = await memory.fetch(new Request('http://localhost' + path, { method: 'POST',
    headers: { 'x-workpai-memory': '1' }, body: '{}' }), path, async () => ({ id: globalRouterId, seq: live.length }));
  assert.equal(response.status, 200);
  assert.equal((await read({ id })).status, 'unavailable');
  assert.equal((await search({ query: 'question 1' })).messages[0].sessionId, globalRouterId);
  assert.equal((await search({ query: '海獭' })).messages[0].sessionId, 'old');
});

test('Marina searches prior live turns and archived text across restart, ignoring hidden content and isolated scopes', async t => {
  const { logs, live, search, state, restart } = await recallFixture(t);
  const [hits, concurrent] = await Promise.all([search({ query: '海獭' }), search({ query: 'workpai "v1"' })]);
  assert.deepEqual(hits.messages.map(m => m.sessionId), ['old']);
  assert.match(concurrent.messages[0].text, /WorkPai "v1"/u);
  assert.deepEqual((await search({ query: '内部' })).messages, []);
  assert.equal((await search({ query: '海獭的发布', from: 2, to: 2 })).messages.length, 1);
  assert.equal((await search({ query: '海獭', from: 3 })).messages.length, 0);
  const page = await search({ query: 'question' });
  assert.equal(page.nextOffset, 6);
  assert.deepEqual(page.messages.map(m => m.text), ['question 2', 'question 1', 'question 1000', 'question 999', 'question 998', 'question 997']);
  assert.equal((await search({ query: 'question', offset: page.nextOffset })).messages[0].text, 'question 996');
  logs.clear();
  await restart();
  assert.deepEqual(await search({ query: '海獭' }), hits);
  live.push({ type: 'turn/end', seq: live.length, time: 10000 });
  assert.equal((await search({ query: '海獭' })).messages.length, 2);
  state.history.splice(1, 0, { sessionId: 'scope-reset' });
  assert.deepEqual((await search({ query: '海獭' })).messages.map(m => m.sessionId), [globalRouterId]);
  state.retiringId = globalRouterId;
  await assert.rejects(search({ query: '海獭' }), /访问范围/u);
});

test('interrupted indexing resumes without duplicating messages', async t => {
  const { search, restart, directory } = await recallFixture(t);
  const controller = new AbortController();
  const pending = search({ query: 'question' }, controller.signal);
  setImmediate(() => controller.abort());
  await assert.rejects(pending, { name: 'AbortError' });
  await restart();
  assert.equal((await search({ query: '海獭' })).messages.length, 1);
  const db = new DatabaseSync(join(directory, 'global-router', 'history.sqlite'));
  try {
    assert.equal(db.prepare('SELECT count(*) AS n FROM chat_text').get().n, 2002);
  } finally { db.close(); }
});
