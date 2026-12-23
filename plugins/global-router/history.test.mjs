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

test('display pages cross natural and isolated segments once while keeping scope boundaries intact', async () => {
  const logs = new Map([['new', log(31)], ['isolated', log(43)], ['old', log(14)]]);
  const history = [...logs].map(([sessionId, events]) => ({ sessionId, length: events.length }));
  delete history[1].length;
  const entries = [];
  for (;;) {
    const page = await historyPage(history, entries[0]?.event.seq ?? 0, row => logs.get(row.sessionId));
    entries.unshift(...page.entries);
    if (!page.hasMore) break;
    assert.equal(page.entries[0].event.type, 'turn/start');
  }
  assert.equal(entries.length, 88 * 4 + 3);
  entries.forEach(({ event }, index) => assert.equal(event.seq, index - entries.length));
  assert.equal(new Set(entries.filter(x => x.event.type === 'turn/start').map(x => x.event.data.turn)).size, 88);
  assert.equal(history[1].length, undefined);
  assert.equal(logs.get('new')[0].seq, 0);
});

test('legacy scope resets page from disk past empty or missing logs and reuse the display index', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'workpai-legacy-marina-'));
  const old = log(175);
  const history = [{ sessionId: 'empty' }, { sessionId: 'missing' }, { sessionId: 'old' }];
  let reads = 0;
  const persistence = {
    async open(id) {
      if (id === 'missing') throw Object.assign(new Error('missing'), { name: 'SessionPersistenceNotFoundError' });
      if (id === 'old') reads++;
      const events = id === 'old' ? old : [{ type: 'session/title', seq: 0, data: { title: 'Marina' } }];
      return { read: async () => ({ events }), close() {} };
    },
  };
  const create = () => historyIndex(directory, persistence, () => true);
  let archive = create();
  t.after(async () => {
    archive.close();
    await rm(directory, { recursive: true, force: true });
  });
  assert.deepEqual(await archive.page(history.slice(0, 2), 0), { entries: [], hasMore: false });
  const first = await archive.page(history, 0);
  assert.equal(first.entries.at(-2).event.data.message.content[0].text, 'answer 175');
  assert.equal(first.entries.length, 100);
  archive.close();
  archive = create();
  const entries = [...first.entries];
  let more = first.hasMore;
  while (more) {
    const page = await archive.page(history, entries[0].event.seq);
    entries.unshift(...page.entries);
    more = page.hasMore;
  }
  assert.equal(reads, 1);
  assert.equal(entries.length, old.length);
  assert.deepEqual(entries.map(item => item.event.seq), old.map(event => event.seq - old.length));
  assert.ok(history.every(row => row.length === undefined));
});

test('a late display read cannot rebuild a cleared Marina archive', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'workpai-clear-marina-'));
  const pending = Promise.withResolvers();
  let current = true;
  const archive = historyIndex(directory, {
    open: async () => ({ read: () => pending.promise, close() {} }),
  }, () => current);
  t.after(async () => {
    archive.close();
    await rm(directory, { recursive: true, force: true });
  });
  const page = archive.page([{ sessionId: 'old' }], 0);
  current = false;
  archive.clear();
  pending.resolve({ events: log(5) });
  await assert.rejects(page, /archive changed/);
  const db = new DatabaseSync(join(directory, 'history.sqlite'));
  try { assert.equal(db.prepare('SELECT count(*) AS n FROM blocks').get().n, 0); }
  finally { db.close(); }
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

async function historyFixture(t, events, enableMemory = false) {
  const directory = await mkdtemp(join(tmpdir(), 'workpai-marina-history-'));
  const state = new Map();
  const agents = new Map();
  let archived;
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
        agents.set(sessionId, { session: { id: sessionId, header: { cwd, agentPreset }, seq: 0, snapshotEvents: () => [] },
          status: 'idle', inbox: { hasPending: false }, whenIdle: async () => {},
          model: { current: () => model, select(value) { model = value; } } });
        return { sessionId };
      },
      async resolveAgent(id) { return { agent: agents.get(id) }; },
    },
  };
  const memory = enableMemory ? createGlobalMemory(directory, { tokenize: searchTokens, runner: {}, logger: console }) : undefined;
  const create = () => createGlobalRouter(ctx, directory, async id => removed.push(id), memory);
  let router = await create();
  t.after(async () => {
    await router.close();
    if (memory) await memory.close();
    await rm(directory, { recursive: true, force: true });
  });
  async function request(action, body, headers) {
    const path = '/api/global-router/' + action;
    const response = await router.handle(new Request('http://localhost' + path, { method: 'POST',
      headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }), path);
    assert.equal(response.status, 200);
    return response.json();
  }
  await request('open');
  archived = agents.get(globalRouterId).session;
  archived.seq = events.length;
  archived.snapshotEvents = (start, end) => events.slice(start, end);
  return { agents, ctx, directory, removed, request, state,
    get router() { return router; },
    async restart() {
      await router.close();
      router = await create();
      await router.recover();
    },
  };
}

test('cold rotation never resolves the old agent, restores after restart and clears all segments', async t => {
  const events = log(1000);
  events.at(-2).data.message.id = 'last-reply';
  const fixture = await historyFixture(t, events);
  const { agents, ctx, directory, removed, request, state } = fixture;
  agents.clear();
  const { sessionId } = await request('open');
  assert.notEqual(sessionId, globalRouterId);
  assert.equal(agents.get(sessionId).model.current().model, 'demo');
  assert.equal(fixture.router.acceptsInput(globalRouterId), false);
  await fixture.restart();
  const { router } = fixture;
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

function idleLog() {
  const events = log(1);
  events.at(-1).time = Date.now() - 25 * 60 * 60 * 1000;
  events.at(-2).data.turn = 1;
  events.at(-2).data.usage = { inputTokens: 278, cacheReadTokens: 46080 };
  return events;
}

test('startup and a fast logo click preserve a saved draft even at the log size limit', async t => {
  const events = log(1000);
  const setup = await historyFixture(t, events, true);
  const store = openGlobalMemoryStore(setup.directory, searchTokens);
  try { store.resetProgress(globalRouterId, events.length); } finally { store.close(); }
  const recovered = Promise.withResolvers();
  setup.ctx.sessions.flush = async () => {
    recovered.resolve();
    return true;
  };
  await setup.restart();
  await recovered.promise;
  const draft = { 'x-workpai-marina': globalRouterId, 'x-workpai-composer': 'busy' };
  assert.equal((await setup.request('open', undefined, draft)).sessionId, globalRouterId);
  assert.equal((await setup.request('open')).sessionId, globalRouterId);
  await setup.request('status', undefined, { ...draft, 'x-workpai-composer': 'idle' });
  assert.notEqual((await setup.request('open')).sessionId, globalRouterId);
});

test('the desktop keeps a draft, call or queued message in place, then rotates an idle open view once', async t => {
  const { router, request, state, agents, directory } = await historyFixture(t, idleLog(), true);
  const poll = composer => request('status', undefined, { 'x-workpai-marina': globalRouterId, 'x-workpai-composer': composer });
  await poll('busy');
  assert.equal((await request('open')).sessionId, globalRouterId);
  const release = router.trackVoice(globalRouterId);
  assert.equal((await poll('idle')).sessionId, globalRouterId);
  release();
  const old = agents.get(globalRouterId);
  old.inbox.hasPending = true;
  assert.equal((await request('open')).sessionId, globalRouterId);
  old.inbox.hasPending = false;
  await poll('busy');
  const [{ sessionId }, reopened] = await Promise.all([poll('idle'), request('open')]);
  assert.notEqual(sessionId, globalRouterId);
  assert.equal(reopened.sessionId, sessionId);
  assert.equal(state.get('current').history.length, 1);
  assert.match(state.get('current').continuation, /question 1.*answer 1/);
  const store = openGlobalMemoryStore(directory, searchTokens);
  try { assert.equal(store.carried(sessionId).length, 1); } finally { store.close(); }
});

test('WeChat uploads and submits to the same fresh segment, even after a cold switch was interrupted', async t => {
  const setup = await historyFixture(t, idleLog(), true);
  const { ctx, state, agents, directory } = setup;
  agents.clear();
  const create = ctx.sessionController.create;
  ctx.sessionController.create = async () => { throw new Error('interrupted creation'); };
  const signal = new AbortController().signal;
  await assert.rejects(setup.router.submitWechat('incoming', 'hi', signal), /interrupted creation/);
  const { sessionId, retiringId } = state.get('current');
  assert.equal(retiringId, globalRouterId);
  assert.notEqual(sessionId, globalRouterId);
  ctx.sessionController.create = create;
  await setup.restart();
  const store = openGlobalMemoryStore(directory, searchTokens);
  try { assert.equal(store.carried(sessionId).length, 1); } finally { store.close(); }
  const uploads = [];
  const prompts = [];
  ctx.fileUploads = { uploadStream: async upload => {
    uploads.push(upload.sessionId);
    return { receiptId: 'receipt' };
  } };
  ctx.sessionController.prompt = async request => { prompts.push(request); return { accepted: true }; };
  const file = { type: 'file', name: 'test.txt', data: Buffer.from('test') };
  await setup.router.submitWechat('incoming', 'hi', signal, [file]);
  assert.deepEqual(uploads, [sessionId]);
  assert.deepEqual(prompts, [{ sessionId, requestId: 'incoming', mode: 'queue',
    content: [{ type: 'text', text: 'hi' }, { type: 'file', receiptId: 'receipt' }] }]);
});

test('a mounted view recovers an interrupted idle switch on its next poll', async t => {
  const { ctx, router, request, state } = await historyFixture(t, idleLog());
  const create = ctx.sessionController.create;
  ctx.logger.warn = () => {};
  ctx.sessionController.create = async () => { throw new Error('temporary error'); };
  const path = '/api/global-router/status';
  const headers = { 'x-workpai-marina': globalRouterId, 'x-workpai-composer': 'idle' };
  const failed = await router.handle(new Request('http://localhost' + path, { method: 'POST', headers }), path);
  assert.equal(failed.status, 500);
  const { sessionId } = state.get('current');
  ctx.sessionController.create = create;
  const recovered = await request('status', undefined, headers);
  assert.equal(recovered.pending, false);
  assert.equal(recovered.sessionId, sessionId);
  assert.equal(recovered.history.length, 1);
});

async function installMarinaHistory(fetch) {
  const bundle = '@deepseek-ai/dsh-api-session-controller/client.js';
  const source = await readFile(new URL(import.meta.resolve('@deepseek-ai/dsh-api-session-controller/client')), 'utf8');
  const patched = globalRouterClientAdapter(bundle)(workerComposerAdapter(bundle)(source));
  new Script(patched);
  const code = patched.slice(patched.indexOf('var Session=class'), patched.indexOf('function scheduleFrame('));
  const Session = runInNewContext(code + ';Session', { window: { isWorkPaiGlobalRouter: () => true },
    fetch, console, SessionLogOffset: value => value });
  const initial = Array.from({ length: 6 }, (_, seq) => ({
    type: 'event', event: { seq, type: 'session/title', data: { title: 'Marina' } },
  }));
  const entries = [];
  const session = Object.assign(Object.create(Session.prototype), { sessionId: globalRouterId,
    events: {}, openState: 'open', openGeneration: 0, historyLoadStatus: 'idle', olderRequest: null,
    pendingHistory: null, blankBit: true, projections: { values: () => ({}) },
    notifier: { markDirty() {} }, assistantStream: { replace: items => items },
    eventSource: { replace(items) { entries.splice(0, entries.length, ...items); },
      prepend(items) { entries.unshift(...items); }, append(item) { entries.push(item); } },
    submissionSettlements: new Map() });
  session.installWindow(initial, false);
  await new Promise(resolve => setImmediate(resolve));
  session.handleBlank(true);
  return { session, entries, initial };
}

test('the installed DSH controller accepts archived pages then continues receiving live messages', async () => {
  const events = log(51);
  const { session, entries, initial } = await installMarinaHistory(async (_, request) => ({
    ok: true, json: () => historyPage([{ sessionId: 'old' }], JSON.parse(request.body).before, () => events),
  }));
  assert.equal(session.blankBit, false);
  assert.equal(entries.length, 100 + initial.length);
  await session.loadOlder({ deferConsumption: true });
  assert.equal(session.consumeOlder(), true);
  await session.loadOlder();
  assert.equal(session.hasMore, false);
  assert.equal(entries.length, events.length + initial.length);
  session.appendLive({ type: 'event', event: { seq: initial.length, type: 'turn/start', data: { turn: 1 } } });
  entries.forEach(({ event }, index) => assert.equal(event.seq, index - events.length));
});

test('an empty live segment exposes native retry until the first archive page resolves', async () => {
  for (const events of [log(3), []]) {
    let attempts = 0;
    const { session, entries, initial } = await installMarinaHistory(async () => ({
      ok: ++attempts > 1, json: () => historyPage([{ sessionId: 'old' }], 0, () => events),
    }));
    const failed = session.buildSnapshot();
    assert.equal(failed.historyLoadStatus, 'error');
    assert.equal(failed.hasMore, true);
    assert.equal(failed.blank, false);
    await session.loadOlder();
    session.handleBlank(true);
    const restored = session.buildSnapshot();
    assert.equal(restored.historyLoadStatus, 'idle');
    assert.equal(restored.hasMore, false);
    assert.equal(restored.blank, events.length === 0);
    assert.equal(entries.length, events.length + initial.length);
  }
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
      tools: { register: tool => tools.set(tool.name, tool), restrict() {}, setRoot() {} },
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
    async page() {
      const path = '/api/global-router/history';
      const response = await router.handle(new Request('http://localhost' + path, { method: 'POST',
        body: JSON.stringify({ sessionId: state.sessionId, before: 0 }) }), path);
      assert.equal(response.status, 200);
      return response.json();
    },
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

test('a restored isolated segment is visible to the desktop but never expands model recall', async t => {
  const { state, page, search, read, restart, run } = await recallFixture(t);
  delete state.history[1].length;
  const [{ id }] = run('search_global_memory', { query: '海獭' }).summaries;
  await restart();
  const { entries } = await page();
  assert.ok(entries.some(({ event }) => event.type === 'assistant/message' && event.data.message.content[0].text === 'answer 1000'));
  assert.equal(state.history[1].length, undefined);
  assert.deepEqual((await search({ query: '海獭' })).messages, []);
  assert.equal((await read({ id })).status, 'unavailable');
});

test('a mixed memory resolves each original event in its own segment and checks all sources before paging', async t => {
  const { logs, live, state, read, directory, run } = await recallFixture(t);
  logs.get('middle')[3].data.message.content[0].text = 'middle reply';
  live[3].data.message.content[0].text = 'live reply';
  const store = openGlobalMemoryStore(directory, searchTokens);
  try {
    store.initialize('middle', 0);
    store.initialize(globalRouterId, 0);
    store.save(globalRouterId, 4, { title: '跨段', summary: '跨段', tags: [], startedAt: 1, endedAt: 3,
      organizedAt: 10, turnCount: 3, sources: ['old', 'middle', globalRouterId].map((sessionId, seq) =>
        ({ sessionId, originalSeq: 3, seq, time: 3, role: 'assistant' })) });
  } finally { store.close(); }
  const [{ id }] = run('search_global_memory', { query: '跨段' }).summaries;
  const page = await read({ id });
  assert.deepEqual(page.messages.map(message => message.text), ['answer 1', 'middle reply', 'live reply']);
  assert.deepEqual(page.messages.map(message => message.seq), [0, 1, 2]);
  delete state.history[1].length;
  assert.equal((await read({ id, cursor: { index: 2, offset: 0 } })).status, 'unavailable');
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
