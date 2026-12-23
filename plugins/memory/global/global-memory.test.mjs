import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Context } from '@deepseek-ai/cordis';
import { searchTokens } from '../../../src/official/search-text.mjs';
import * as plugin from '../cordis.mjs';
import { createGlobalMemory } from './index.mjs';
import { createProfileOrganizer } from './profile.mjs';
import { readGlobalMessages } from './sources.mjs';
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
    inputs, diagnostics, root, sources,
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
    segment(id) {
      memory.carry(source, id);
      source = conversation(id);
      sources.set(id, source);
      memory.open(source);
      return source;
    },
    async restart(editStore) {
      await memory.close();
      if (editStore) {
        const store = openGlobalMemoryStore(root, searchTokens);
        try { await editStore(store); } finally { store.close(); }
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

test('short batches span multiple restarts and segments with distinct transcript references', async t => {
  const setup = await fixture(t);
  const { source, inputs, request } = setup;
  setup.memory.open(source);
  source.addTurns(2, '第一段');
  source.turn('未完成', 'aborted');
  assert.equal(setup.memory.canSegment(source, true), true);
  setup.memory.carry(source, 'second');
  await setup.restart(store => {
    assert.equal(store.carried('second').length, 2);
    assert.doesNotMatch(JSON.stringify(store.carried('second')), /第一段|未完成|text/u);
  });
  const second = setup.segment('second'); // Replay an interrupted switch from the same old segment.
  second.addTurns(3, '第二段');
  const third = setup.segment('third');
  third.addTurns(4, '第三段');
  await setup.restart(store => {
    assert.equal(store.carried('third').length, 5);
    assert.deepEqual(store.carried('second'), []);
  });
  assert.equal(inputs.length, 0);
  assert.equal(setup.memory.canSegment(third), false);
  assert.equal(setup.memory.canSegment(third, true), true);
  third.turn('第十轮');
  assert.equal(setup.memory.canSegment(third, true), false);
  setup.memory.turnEnded(third);
  const entry = await until(async () => (await request('list')).summaries[0]);
  assert.equal(inputs.length, 1);
  assert.equal(JSON.parse(inputs[0]).length, 10);
  assert.match(inputs[0], /第一段 1.*第一段 2.*第二段 1.*第二段 3.*第三段 1.*第十轮/u);
  assert.doesNotMatch(inputs[0], /sessionId|originalSeq|未完成|private|synthetic/u);
  assert.equal(new Set(entry.sources.map(ref => ref.seq)).size, 20);
  await setup.restart(store => assert.deepEqual(store.carried('third'), []));
  for (const [index, text] of [[0, '第一段 1'], [4, '第二段 1'], [10, '第三段 1']]) {
    const ref = entry.sources[index];
    assert.equal(ref.originalSeq, 1);
    const { original } = await request('original', { id: entry.id, seq: ref.seq });
    assert.equal(original.text, text);
    assert.equal(original.seq, ref.seq);
  }
  third.addTurns(10, '完整新批次');
  setup.memory.turnEnded(third);
  await until(async () => (await request('list')).summaries.length === 2);
  assert.equal(inputs.length, 2);
  assert.doesNotMatch(inputs[1], /第一段|第二段|第三段|第十轮/u);
  setup.memory.retire(source.id);
  assert.equal((await request('original', { id: entry.id, seq: 0 })).original, null);
  assert.equal(setup.memory.sourceFor(entry.id), undefined);
});

test('Cordis reads nine carried turns from a single observation and still supports individual transcript reads', async t => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'workpai-carried-turns-'));
  const ctx = new Context();
  t.after(async () => {
    await ctx.fiber.dispose();
    await rm(dataRoot, { recursive: true, force: true });
  });
  const log = [];
  const source = conversation('prior');
  const next = conversation('current');
  ctx.provide('workspaceRegistry', { list: () => [] });
  ctx.provide('sessions', { flush: async () => true });
  ctx.provide('sessionQuery', {
    async observeSession(id, { projectionMode, signal }) {
      log.push(['open', id, projectionMode, signal instanceof AbortSignal]);
      return {
        get events() { log.push(['events']); return source.events; },
        [Symbol.dispose]() { log.push(['close', id]); },
      };
    },
    async readEvent({ sessionId, seq }) {
      log.push(['read', sessionId, seq]);
      return { target: source.events[seq] };
    },
  });
  const runner = {
    async model() { return {}; }, async discard() {}, async prune() {},
    async run({ prompt }) {
      log.push(['run', JSON.parse(prompt).length]);
      return { text: JSON.stringify({ title: '标题', summary: '跨段摘要', tags: [] }) };
    },
  };
  await ctx.plugin(plugin, { dataRoot, tokenize: searchTokens, runner, globalRunner: runner });
  const { global } = ctx.get('workPaiMemory');
  global.open(source);
  source.addTurns(9, '旧段');
  global.carry(source, next.id);
  global.open(next);
  next.turn('新段');
  global.turnEnded(next);
  const entry = await until(() => global.lookup({ query: '跨段摘要' }).summaries[0]);
  assert.deepEqual(log, [['open', source.id, 'none', true], ['events'], ['close', source.id], ['run', 10]]);
  const pathname = '/api/workpai-global-memory/original';
  const response = await global.fetch(new Request(`http://localhost${pathname}`, {
    method: 'POST', headers: { 'x-workpai-memory': '1' }, body: JSON.stringify({ id: entry.id, seq: 0 }),
  }), pathname);
  assert.equal((await response.json()).original.text, '旧段 1');
  assert.deepEqual(log.at(-1), ['read', source.id, 1]);
});

test('batch reads preserve interleaved source order and release a cancelled observation', async () => {
  const reads = [];
  const controller = new AbortController();
  const refs = ['first', 'second', 'first'].map((sessionId, seq) => ({
    sessionId, seq, originalSeq: seq === 2 ? 8 : 1, role: 'user',
  }));
  const reader = {
    async observeSession(id) {
      const source = conversation(id);
      source.addTurns(2, id);
      reads.push(id);
      return { events: source.events, [Symbol.dispose]() { reads.push('released'); } };
    },
  };
  const messages = await readGlobalMessages(refs, reader, controller.signal);
  assert.deepEqual(messages.map(item => item.text), ['first 1', 'second 1', 'first 2']);
  assert.deepEqual(reads, ['first', 'released', 'second', 'released']);
  const pending = readGlobalMessages(refs, reader, controller.signal);
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.deepEqual(reads.slice(4), ['first', 'released']);
});

test('failed handoff, missing source and failed summary write preserve the same ten turns for retry', async t => {
  const setup = await fixture(t);
  const { source, inputs, request } = setup;
  setup.memory.open(source);
  source.addTurns(8, '跨段');
  const db = new DatabaseSync(join(setup.root, 'memory', 'global.sqlite'));
  try {
    db.exec(`CREATE TRIGGER fail_handoff BEFORE UPDATE OF cursor ON progress
       BEGIN SELECT RAISE(ABORT, 'failed handoff'); END`);
    assert.throws(() => setup.memory.carry(source, 'next'), /failed handoff/u);
    db.exec('DROP TRIGGER fail_handoff');
    assert.equal(db.prepare('SELECT count(*) AS n FROM pending_turns').get().n, 0);
    const next = setup.segment('next');
    const event = source.events[1];
    const time = event.time;
    event.time++;
    next.addTurns(2, '末尾');
    setup.memory.turnEnded(next);
    await until(async () => (await request('status')).failed);
    assert.equal(inputs.length, 0);
    assert.equal(setup.memory.canSegment(next, true), false);
    event.time = time;
    db.exec(`CREATE TRIGGER fail_save BEFORE DELETE ON pending_turns
       BEGIN SELECT RAISE(ABORT, 'failed save'); END`);
    await request('retry');
    await until(async () => (await request('status')).failed);
    db.exec('DROP TRIGGER fail_save');
    assert.equal((await request('list')).summaries.length, 0);
    await setup.restart(store => assert.equal(store.carried(next.id).length, 8));
    next.turn('下一批首轮');
    await request('retry');
    await until(async () => (await request('list')).summaries.length === 1);
    assert.equal(new Set(inputs).size, 1);
    assert.doesNotMatch(inputs[0], /下一批首轮/u);
  } finally { db.close(); }
});

test('profile reset excludes earlier segments and earlier turns in a later mixed summary', async t => {
  const setup = await fixture(t);
  const { source, request, sources } = setup;
  setup.memory.open(source);
  source.addTurns(5, '先前偏好');
  const second = setup.segment('second');
  second.addTurns(2, '清空前');
  await request('profile-clear');
  second.addTurns(2, '新偏好');
  const third = setup.segment('third');
  third.turn('最后的偏好');
  setup.memory.turnEnded(third);
  const entry = await until(async () => (await request('list')).summaries[0]);
  const seen = [];
  const reads = [];
  await setup.restart(async store => {
    const organize = createProfileOrganizer(store, {
      now: Date.now, modelSession: () => third.id,
      async observeSession(id) {
        reads.push(id);
        return { events: sources.get(id).events, [Symbol.dispose]() { reads.push('released'); } };
      },
      runner: {
        async model() { return {}; },
        async run({ prompt }) {
          const { users } = JSON.parse(prompt);
          seen.push(...users);
          return { text: JSON.stringify({ candidates: users.map(({ text, seq }) =>
            ({ text, seq, scope: 'general', quote: text })) }) };
        },
        async discard() {},
      },
    });
    await organize(entry.endedAt + 1, new AbortController().signal);
  });
  assert.deepEqual(reads, [second.id, 'released', third.id, 'released']);
  assert.deepEqual(seen.map(item => item.text), ['新偏好 1', '新偏好 2', '最后的偏好']);
  const { entries } = await request('profile');
  assert.equal(entries.length, 3);
  for (const item of entries) {
    const ref = item.source;
    const { original } = await request('original', { id: ref.summaryId, seq: ref.seq });
    assert.equal(original.text, item.text);
    assert.equal(ref.sessionId, item.text === '最后的偏好' ? third.id : second.id);
  }
});

test('clearing, disabling, fencing or deleting a conversation releases its pending turns', async t => {
  const setup = await fixture(t);
  const { request, inputs } = setup;
  setup.memory.open(setup.source);
  for (const action of ['clear', 'disable', 'fence', 'delete']) {
    setup.source.addTurns(6, '作废轮次');
    const next = setup.segment(action);
    if (action === 'disable') {
      await request('settings', { enabled: false });
      await request('settings', { enabled: true });
    } else if (action === 'clear') await request('clear');
    else if (action === 'fence') {
      setup.memory.discardCarry(next.id);
      setup.memory.open(next);
    } else setup.rotate();
    await setup.restart(store => assert.deepEqual(store.carried(next.id), []));
  }
  setup.source.addTurns(10, '新数据');
  setup.memory.turnEnded(setup.source);
  await until(async () => (await request('list')).summaries.length === 1);
  assert.equal(inputs.length, 1);
  assert.doesNotMatch(inputs[0], /作废轮次/u);
});

test('retiring the source of a running mixed batch aborts its write and keeps the newer turns', async t => {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const setup = await fixture(t, ({ signal }) => {
    started.resolve(signal);
    return finish.promise;
  });
  const { memory, source, inputs, request } = setup;
  memory.open(source);
  source.addTurns(5, '已删除来源');
  const next = setup.segment('next');
  next.addTurns(5, '保留轮次');
  memory.turnEnded(next);
  const signal = await started.promise;
  memory.retire(source.id);
  finish.resolve({ text: JSON.stringify({ title: '结果', summary: '摘要', tags: [] }) });
  assert.equal(signal.aborted, true);
  await until(() => memory.canSegment(next, true));
  assert.equal((await request('list')).summaries.length, 0);
  next.addTurns(5, '新增轮次');
  memory.turnEnded(next);
  await until(async () => (await request('list')).summaries.length === 1);
  assert.match(inputs[1], /保留轮次.*新增轮次/u);
  assert.doesNotMatch(inputs[1], /已删除来源/u);
});
