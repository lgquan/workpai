import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { searchTokens } from '../../../src/official/search-text.mjs';
import { createGlobalMemory } from './index.mjs';
import { openGlobalMemoryStore } from './store.mjs';

function conversation(id) {
  const events = [];
  let number = 0;
  const append = (type, data) => events.push({ type, data, seq: events.length, time: Date.now() });
  return {
    id, events,
    get seq() { return events.length; },
    snapshotEvents: (start, end) => events.slice(start, end),
    start(text) {
      append('turn/start', { turn: ++number });
      append('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text }, { type: 'file', attachment: { name: 'private-file' } }] });
      append('user/message', { source: { kind: 'injected' }, content: [{ type: 'text', text: 'synthetic' }] });
      append('assistant/message', { message: { content: [{ type: 'reasoning', text: 'private-reasoning' },
        { type: 'tool-call', name: 'private-tool-call' }] } });
    },
    end(kind = 'completed') {
      append('tool/result', { data: 'private-tool-output' });
      append('assistant/message', { message: { content: [{ type: 'text', text: 'Marina 已查到结果' }] } });
      append('turn/end', { turn: number, reason: { kind } });
    },
    turn(text, kind = 'completed') {
      this.start(text);
      this.end(kind);
    },
    addTurns(count, text) {
      for (let i = 0; i < count; i++) this.turn(`${text} ${i + 1}`);
    },
  };
}

async function until(read) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const result = await read();
    if (result) return result;
    await delay(5);
  }
  assert.fail('Global memory operation did not finish');
}

async function fixture(t, run, flush = async () => true, now = Date.now) {
  const root = await mkdtemp(join(tmpdir(), 'workpai-global-memory-'));
  let source = conversation('test-initial');
  const sources = new Map([[source.id, source]]);
  const inputs = [];
  const diagnostics = [];
  const warnings = [];
  const make = () => createGlobalMemory(root, {
    tokenize: searchTokens, retryMs: 3, now,
    flush,
    readEvent: async (id, seq) => sources.get(id).events[seq],
    logger: { warn: (...args) => warnings.push(args) },
    diagnostics: { write: async (...args) => diagnostics.push(args) },
    runner: {
      async model() { return { route: { model: 'fixture' } }; },
      async run({ prompt, signal }) {
        inputs.push(prompt);
        return run ? run({ prompt, signal }) : {
          text: JSON.stringify({ title: '活动报名页', summary: JSON.parse(prompt)[0].messages[0].text, tags: ['设计'] }),
        };
      },
      async discard() {},
    },
  });
  let memory = make();
  t.after(async () => {
    await memory.close();
    await rm(root, { recursive: true, force: true });
    assert.deepEqual(warnings, []);
  });
  return {
    get memory() { return memory; },
    get source() { return source; },
    inputs, diagnostics,
    async request(action, input = {}, header = true) {
      const pathname = `/api/workpai-global-memory/${action}`;
      const response = await memory.fetch(new Request(`http://localhost${pathname}`, {
        method: 'POST', headers: header ? { 'x-workpai-memory': '1' } : {}, body: JSON.stringify(input),
      }), pathname, async () => ({ id: source.id, seq: source.seq }));
      return response.ok ? response.json() : response.status;
    },
    rotate() {
      memory.retire(source.id);
      source = conversation('test-replacement');
      sources.set(source.id, source);
      memory.open(source);
    },
    async restart(editStore) {
      await memory.close();
      if (editStore) {
        const store = openGlobalMemoryStore(root, searchTokens);
        try { editStore(store); } finally { store.close(); }
      }
      memory = make();
      memory.open(source);
    },
  };
}

test('global memory keeps only eligible chat text and survives restart, rotation and deletion', async t => {
  const setup = await fixture(t);
  const { request, source, inputs } = setup;
  source.turn('旧历史');
  setup.memory.open(source);
  source.turn('取消对话', 'aborted');
  source.turn('海报设计需要留出报名二维码');
  source.addTurns(9, '后续消息');
  setup.memory.turnEnded(source);
  const [{ id, sources }] = await until(async () => {
    const page = await request('list');
    return page.summaries.length && page.summaries;
  });
  assert.equal(inputs.length, 1);
  assert.equal(JSON.parse(inputs[0]).length, 10);
  assert.doesNotMatch(inputs[0], /旧历史|取消对话|synthetic|private-file|private-tool-output/u);
  assert.equal((await request('original', { id, seq: sources[0].seq })).original.text, '海报设计需要留出报名二维码');
  assert.equal((await request('original', { id, seq: 0 })).original, null);
  assert.equal(await request('list', {}, false), 403);
  await setup.restart();
  assert.equal(setup.memory.lookup({ query: '报名二维码' }).summaries.length, 1);
  assert.equal(setup.memory.lookup({ query: '二维码', from: Date.now() + 10_000 }).summaries.length, 0);
  assert.deepEqual(setup.memory.sourceFor(id), { sessionId: source.id, sources });
  setup.rotate();
  assert.equal(setup.memory.sourceFor(id), undefined);
  assert.equal((await request('list')).summaries[0].sourceDeleted, true);
  assert.equal((await request('original', { id, seq: sources[0].seq })).original, null);
  assert.deepEqual(await request('delete', { id }), {});
  assert.equal(setup.memory.lookup({ query: '二维码' }).summaries.length, 0);
  await setup.restart();
  assert.equal((await request('list')).summaries.length, 0);
  assert.equal(inputs.length, 1);
});

test('global memory waits for ten completed turns through long idle, restart and legacy short batches', async t => {
  const setup = await fixture(t, undefined, undefined, () => Date.now() + 24 * 60 * 60_000);
  const { source, request, inputs } = setup;
  setup.memory.open(source);
  source.addTurns(8, '待整理');
  setup.memory.turnEnded(source);
  await delay(20);
  assert.equal(inputs.length, 0);
  await setup.restart(store => {
    store.begin(source.id, source.seq);
    store.failed(source.id, 'organizer-failed', null);
  });
  await until(async () => !(await request('status')).failed);
  assert.equal(inputs.length, 0);
  source.turn('第九轮');
  source.turn('中断的回复', 'aborted');
  setup.memory.turnEnded(source);
  await delay(20);
  assert.equal(inputs.length, 0);
  source.turn('第十轮');
  source.addTurns(10, '下一批');
  source.turn('留到下一次');
  setup.memory.turnEnded(source);
  await until(async () => (await request('list')).summaries.length === 2);
  assert.deepEqual(inputs.map(prompt => JSON.parse(prompt).length), [10, 10]);
  assert.match(inputs[0], /待整理 1.*第九轮.*第十轮/u);
  assert.doesNotMatch(inputs.join(''), /中断的回复|留到下一次/u);
  await setup.restart();
  await delay(20);
  assert.equal(inputs.length, 2);
});

test('disable and clear cancel in-flight output and advance past the old source', async t => {
  let started = Promise.withResolvers();
  const setup = await fixture(t, ({ signal }) => {
    started.resolve(signal);
    return new Promise(resolve => signal.addEventListener('abort', () => {
      resolve({ text: JSON.stringify({ title: '禁止写回', summary: '取消数据', tags: [] }) });
    }, { once: true }));
  });
  const { source, request, inputs } = setup;
  setup.memory.open(source);
  source.addTurns(10, '准备停用');
  setup.memory.turnEnded(source);
  const first = await started.promise;
  assert.equal((await request('settings', { enabled: false })).enabled, false);
  assert.equal(first.aborted, true);
  source.turn('暂停期间');
  setup.memory.turnEnded(source);
  assert.equal((await request('settings', { enabled: true })).enabled, true);
  started = Promise.withResolvers();
  source.addTurns(10, '准备清除');
  setup.memory.turnEnded(source);
  const second = await started.promise;
  assert.equal(await request('clear').then(result => Object.keys(result).length), 0);
  assert.equal(second.aborted, true);
  await setup.restart();
  assert.equal((await request('list')).summaries.length, 0);
  assert.equal(inputs.length, 2);
  assert.doesNotMatch(inputs[1], /暂停期间|准备停用/u);
});

test('temporary errors stop after three attempts and invalid output pauses immediately', async t => {
  let invalid = false;
  const setup = await fixture(t, async () => {
    if (invalid) return { text: 'not JSON' };
    throw new Error('temporary failure');
  });
  const { source, request, inputs, diagnostics } = setup;
  setup.memory.open(source);
  source.addTurns(10, '准备测试重试');
  setup.memory.turnEnded(source);
  await until(async () => (await request('status')).failed);
  assert.equal(inputs.length, 3);
  await setup.restart();
  await delay(12);
  assert.equal(inputs.length, 3);
  invalid = true;
  await request('retry');
  await until(async () => (await request('status')).failed && inputs.length === 4);
  assert.equal(diagnostics.at(-1)[2].errorCode, 'invalid-output');
  assert.doesNotMatch(JSON.stringify(diagnostics), /准备测试重试/u);
});

test('explicit memory saves a verbatim current user excerpt even with automatic organizing paused', async t => {
  const setup = await fixture(t);
  const { source, request, inputs } = setup;
  setup.memory.open(source);
  await request('settings', { enabled: false });
  source.turn('先前聊过一段旧记录');
  source.start('请记住：周三是陶艺课');
  const signal = new AbortController().signal;
  const remember = quote => setup.memory.remember(source, { quote }, signal, () => true);
  for (const quote of ['synthetic', '小蜜答复', 'private-tool-output', '先前聊过一段旧记录', '周四是陶艺课']) {
    assert.equal((await remember(quote)).status, 'source-mismatch');
  }
  const saved = await remember('周三是陶艺课');
  assert.equal(saved.status, 'saved');
  assert.deepEqual(await remember('周三是陶艺课'), { status: 'already-saved', id: saved.id });
  const [entry] = (await request('list')).summaries;
  assert.equal(entry.kind, 'explicit');
  assert.equal(entry.summary, '周三是陶艺课');
  assert.equal(entry.sources.length, 1);
  assert.equal((await request('original', { id: saved.id, seq: entry.sources[0].seq })).original.text, '请记住：周三是陶艺课');
  assert.equal(setup.memory.lookup({ query: '陶艺课' }).summaries[0].id, saved.id);
  await request('delete', { id: saved.id });
  await setup.restart();
  assert.equal((await remember('周三是陶艺课')).status, 'deleted');
  assert.equal(setup.memory.lookup({ query: '陶艺课' }).summaries.length, 0);
  assert.equal(inputs.length, 0);
});

test('clearing memory blocks an explicit write waiting for chat persistence', async t => {
  const flushing = Promise.withResolvers();
  const setup = await fixture(t, undefined, () => flushing.promise);
  const { source, request } = setup;
  setup.memory.open(source);
  source.start('记住以后周三上陶艺课');
  const pending = setup.memory.remember(source, { quote: '周三上陶艺课' }, new AbortController().signal, () => true);
  await request('clear');
  flushing.resolve(true);
  assert.equal((await pending).status, 'unavailable');
  assert.equal((await request('list')).summaries.length, 0);
});

test('global memory organizes completed turns after project lookups through restart', async t => {
  const setup = await fixture(t);
  const { source, request, inputs } = setup;
  setup.memory.open(source);
  source.addTurns(3, 'Marina 查询前的对话');
  source.start('有临时会话吗');
  const project = { workspaceId: 'project', kind: 'progress', id: 'temporary-sessions', revision: 1, grantId: 0 };
  setup.memory.recordProjectUses(source, [project]);
  await setup.restart();
  assert.deepEqual(setup.memory.projectUses(source.id).map(row => ({ ...row })), [project]);
  source.end();
  source.addTurns(6, 'Marina 查询后的对话');
  setup.memory.turnEnded(source);
  await until(async () => (await request('list')).summaries.length === 1);
  const organizedTurns = JSON.parse(inputs[0]);
  assert.equal(organizedTurns.length, 10);
  assert.match(inputs[0], /有临时会话吗/u);
  assert.match(inputs[0], /Marina 已查到结果/u);
  assert.match(inputs[0], /Marina 查询前的对话/u);
  assert.match(inputs[0], /Marina 查询后的对话/u);
  assert.doesNotMatch(inputs[0], /private-reasoning|private-tool-call|private-tool-output|synthetic|private-file/u);
  assert.equal(inputs.length, 1);
});

test('profile and timeline clear operations are independent and persist across restart', async t => {
  const setup = await fixture(t);
  const { source, request } = setup;
  setup.memory.open(source);
  const entry = await request('profile-edit', { operation: 'add', scope: 'general', text: '优先中文' });
  await request('clear');
  await setup.restart();
  assert.deepEqual((await request('profile')).entries, [entry]);
  assert.equal(setup.memory.lookup({ query: '中文' }).profile[0].text, entry.text);
  source.addTurns(10, '绘画');
  setup.memory.turnEnded(source);
  const before = await until(async () => (await request('list')).summaries[0]);
  assert.equal(await request('profile-clear', {}, false), 403);
  assert.equal(await request('profile-clear', { id: entry.id }), 400);
  assert.deepEqual((await request('profile')).entries, [entry]);
  assert.deepEqual(await request('profile-clear'), {});
  await setup.restart();
  assert.deepEqual((await request('profile')).entries, []);
  assert.equal(setup.memory.lookup({ query: '中文' }).profile, undefined);
  assert.deepEqual((await request('list')).summaries, [before]);
});

test('Marina keeps unfinished memory batches and existing source quotes across normal segmentation', async t => {
  const setup = await fixture(t);
  const { memory, source, request } = setup;
  memory.open(source);
  source.addTurns(9, '旧段');
  assert.equal(memory.canSegment(source), false);
  source.turn('结束');
  memory.turnEnded(source);
  await until(() => memory.canSegment(source));
  const [entry] = (await request('list')).summaries;
  memory.open(conversation('new-segment'));
  const result = await request('original', { id: entry.id, seq: entry.sources[0].seq });
  assert.equal(result.original.text, '旧段 1');
});
