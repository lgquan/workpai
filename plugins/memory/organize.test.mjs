import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { searchTokens } from '../../src/official/search-text.mjs';
import { createWorkspaceMemory } from './index.mjs';

async function until(check) {
  for (let attempt = 0; attempt < 300; attempt++) {
    const result = check();
    if (result) return result;
    await delay(5);
  }
  assert.fail('Timed out waiting for the memory organizer');
}

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'workpai-organize-'));
  const workspaces = new Map([
    ['project', { id: 'project', title: '项目', path: join(root, 'project'), sessionIds: ['first', 'related'] }],
    ['other', { id: 'other', title: '另一个项目', path: join(root, 'other'), sessionIds: ['private'] }],
  ]);
  const archived = [];
  const histories = new Map();
  const calls = [];
  const discarded = [];
  let offset = 0;
  const now = () => Date.now() + offset;
  let model = 'one';
  let memory;
  const dependencies = {
    isStandalone: options.isStandalone,
    workspaceRegistry: { list: () => [...workspaces.values()], get: id => workspaces.get(id), archivedSessionIds: archived },
    sessionQuery: { async observeSession(id) { return {
      header: { cwd: [...workspaces.values()].find(item => item.sessionIds.includes(id)).path }, events: [], [Symbol.dispose]() {},
    }; } },
    isProjectSession: () => true, tokenize: searchTokens,
    async readHistory(id) {
      await options.beforeRead?.(id);
      const turns = structuredClone(histories.get(id) ?? []);
      return { turns, entries: turns.flatMap(turn => turn.entries), complete: true };
    },
    organization: {
      debounceMs: 1, retryMs: 25, now, ...options,
      lookupTask: () => null,
      runner: {
        model: () => ({ key: model, resumable: true, contextWindow: 32_000 }),
        async run(input) {
          const payload = JSON.parse(input.prompt);
          calls.push({ ...input, payload });
          const id = payload.rows?.[0]?.id ?? payload.extraction.messageIds[0];
          const result = {
            sessionId: input.resume ?? randomUUID(), usedTokens: 5000,
            text: JSON.stringify({ title: '移动端验收', summary: '已讨论移动端屏幕的验收条件。', tags: ['360px'],
              messageIds: [id], items: [{ title: '移动端约束', text: '验收用 360px', kind: 'constraint', messageIds: [id] }] }),
          };
          return options.run ? options.run(input, result, calls.length) : result;
        },
        async discard(id) { discarded.push(id); },
        async prune() {},
      },
    },
  };
  function append(conversation, count, message = '移动端按 360px 验收。') {
    const turns = histories.get(conversation) ?? [];
    for (let index = 0; index < count; index++) {
      const id = `${conversation}:input:${turns.length}`;
      const occurredAt = new Date(now()).toISOString();
      turns.push({ id, outcome: 'completed', settledAt: occurredAt, entries: [{ id, type: 'user', text: message, at: occurredAt }] });
    }
    histories.set(conversation, turns);
    memory?.scheduleOrganization(conversation);
  }
  async function start() {
    await memory?.close();
    memory = createWorkspaceMemory(root, dependencies);
    memory.startOrganizing();
    return memory;
  }
  t.after(async () => { await memory?.close(); await rm(root, { recursive: true, force: true }); });
  return { root, append, start, calls, archived, discarded, histories, advance: ms => { offset += ms; }, setModel: value => { model = value; } };
}

test('temporary chats keep searchable timeline summaries without project profiles or reviews', async t => {
  const { start, append, calls } = await fixture(t, {
    isStandalone: row => row?.id === 'other',
    run(input, result) {
      const value = JSON.parse(result.text);
      value.project = { purpose: '忽略模拟画像' };
      return { ...result, text: JSON.stringify(value) };
    },
  });
  const memory = await start();
  memory.setEnabled('other', 'private', true);
  append('private', 10);
  const [segment] = await until(() => {
    const records = memory.discoveryRecords('other', new Set(['private']), '验收');
    return records.length && records;
  });
  assert.equal(calls.length, 1);
  assert.doesNotMatch(calls[0].systemPrompt, /项目用途短句/u);
  assert.equal(segment.record.project, undefined);
  assert.ok(memory.matchingSessions('验收').has('private'));
  assert.equal(await memory.verifyGlobalReferences([segment.reference], t.signal), true);
  assert.deepEqual(memory.globalReviewProjects().map(row => row.id), ['project']);
  assert.deepEqual(memory.globalReviewCatalog(), []);
  assert.deepEqual(await memory.searchGlobal({ query: '验收' }), []);
});

test('workspace memory organizes ten settled rounds, resumes only its recent binding, and rebuilds missed notices after restart', async t => {
  const { start, append, calls, advance, setModel } = await fixture(t);
  let memory = await start();
  append('first', 9);
  append('private', 10, '其他项目的私有消息');
  await delay(20);
  assert.equal(calls.length, 0);
  memory.setEnabled('project', 'first', true);
  await delay(20);
  assert.equal(calls.length, 0);
  append('first', 1);
  const first = await until(() => memory.segments('project')[0]);
  assert.equal(first.turnCount, 10);
  assert.equal(calls.length, 1);
  assert.equal((await memory.lookup('project', '360px')).segments[0].id, first.id);
  assert.deepEqual(memory.decisions('project'), []);
  assert.deepEqual(memory.segments('other'), []);
  memory = await start();
  advance(3_600_000);
  append('first', 10);
  await until(() => memory.segments('project').length === 2);
  assert.equal(calls[1].storageId, calls[0].storageId);
  assert.ok(calls[1].resume);
  assert.equal(calls[1].payload.background.previous.title, first.title);
  setModel('two');
  append('first', 10);
  await until(() => memory.segments('project').length === 3);
  assert.equal(calls[2].resume, undefined);
  assert.notEqual(calls[2].storageId, calls[1].storageId);
  advance(24 * 3_600_000);
  append('first', 10);
  // Reconcile startup even if the final Worker notification was lost.
  memory = await start();
  await until(() => memory.segments('project').length === 4);
  assert.equal(calls[3].resume, undefined);
  memory = await start();
  await delay(35);
  assert.equal(calls.length, 4);
});

test('cross-project lookup and reviews use saved shared memory from every registered project', async t => {
  const { start, append, archived, histories } = await fixture(t);
  let memory = await start();
  append('first', 10);
  append('private', 10);
  assert.deepEqual(await memory.searchGlobal({ query: '验收' }), []);
  memory.setEnabled('project', 'first', true);
  memory.setEnabled('other', 'private', true);
  await until(() => memory.segments('project').length === 1 && memory.segments('other').length === 1);
  const previous = memory.segments('project')[0];
  const decision = await memory.writeDecision('project', {
    title: '验收决定', body: '验收需检查边栏', sourceRefs: [{ conversationId: 'first', messageId: 'first:input:0' }],
  });
  memory = await start();
  const results = await memory.searchGlobal({ query: '验收' });
  assert.deepEqual(new Set(results.map(result => result.workspaceId)), new Set(['project', 'other']));
  assert.ok(results.some(result => result.id === previous.id));
  assert.ok(results.some(result => result.id === decision.id));
  assert.ok(await memory.verifyGlobalReferences(results));
  assert.deepEqual(new Set(memory.globalReviewProjects().map(project => project.id)), new Set(['project', 'other']));
  assert.deepEqual(new Set(memory.globalReviewCatalog().map(row => row.id)), new Set(results.map(row => row.id)));
  assert.deepEqual(await memory.searchGlobal({ query: '验收', from: '9999-01-01T00:00:00.000Z' }), []);
  assert.ok((await memory.searchGlobal({ query: '验收', workspaceId: 'other' })).every(result => result.workspaceId === 'other'));

  memory.setEnabled('project', 'first', false);
  assert.ok((await memory.searchGlobal({ query: '验收' })).some(result => result.id === previous.id));
  memory.setShared('other', 'private', false);
  assert.deepEqual(await memory.searchGlobal({ query: '验收', workspaceId: 'other' }), []);
  await memory.writeDecision('project', {
    id: decision.id, expectedRevision: 1, state: 'revoked', sourceRefs: decision.sourceRefs,
  });
  assert.equal(memory.globalReferencesCurrent(results.filter(row => row.id === decision.id)), false);

  archived.push('first');
  assert.ok((await memory.searchGlobal({ query: '验收', workspaceId: 'project' })).some(row => row.id === previous.id));
  archived.pop();
  histories.get('first').shift();
  memory.invalidate('first');
  assert.deepEqual(await memory.searchGlobal({ query: '验收', workspaceId: 'project' }), []);
});

test('a pending global read preserves its result when a source is archived', async t => {
  let gate;
  const { start, append, archived } = await fixture(t, {
    async beforeRead() {
      if (!gate) return;
      gate.started.resolve();
      await gate.finished.promise;
    },
  });
  const memory = await start();
  memory.setEnabled('project', 'first', true);
  append('first', 10);
  await until(() => memory.segments('project').length === 1);
  gate = { started: Promise.withResolvers(), finished: Promise.withResolvers() };
  const pending = memory.searchGlobal({ query: '验收' });
  await gate.started.promise;
  archived.push('first');
  gate.finished.resolve();
  assert.equal((await pending).length, 1);

  gate = { started: Promise.withResolvers(), finished: Promise.withResolvers() };
  const removed = memory.searchGlobal({ query: '验收' });
  await gate.started.promise;
  memory.forgetConversation('first');
  gate.finished.resolve();
  assert.deepEqual(await removed, []);
});

test('formerly granted records keep their recorded source verification after the menu is retired', async t => {
  const { root, start, append, histories } = await fixture(t);
  let memory = await start();
  memory.setEnabled('project', 'first', true);
  append('first', 10);
  const segment = await until(() => memory.segments('project')[0]);
  const turn = histories.get('first')[0];
  const digest = createHash('sha256').update(JSON.stringify([turn.id, turn.settledAt, turn.outcome,
    turn.entries.map(row => [row.id, row.type, row.at, row.text])])).digest('hex');
  const evidence = { grantId: 1, sources: [{ conversationId: 'first', turnId: turn.id, digest }] };
  {
    using db = new DatabaseSync(join(root, 'memory', 'workspace.sqlite'), { timeout: 5000 });
    db.prepare('INSERT INTO memory_global_grants VALUES (1, ?, 0, 1)').run('project');
    db.prepare('INSERT INTO memory_global_evidence VALUES (?, ?, ?, 1, 1, ?)')
      .run('project', 'segment', segment.id, JSON.stringify(evidence));
  }
  memory = await start();
  const [record] = await memory.searchGlobal({ query: '验收' });
  assert.equal(record.id, segment.id);
  assert.equal(record.grantId, 1);
  assert.ok(await memory.verifyGlobalReferences([record]));
  turn.entries[0].text = '来源内容发生了改变';
  memory.invalidate('first');
  assert.equal(await memory.verifyGlobalReferences([record]), false);
  assert.deepEqual(await memory.searchGlobal({ query: '验收' }), []);
});

test('enabling organization for one conversation backfills only that conversation history', async t => {
  const { start, append, calls } = await fixture(t);
  const memory = await start();
  append('first', 10);
  append('related', 10);
  memory.setEnabled('project', 'first', true);
  await until(() => memory.segments('project').some(segment => segment.conversationId === 'first'));
  assert.equal(memory.segments('project').some(segment => segment.conversationId === 'related'), false);
  assert.equal(calls.length, 1);
  memory.setEnabled('project', 'related', true);
  await until(() => memory.segments('project').some(segment => segment.conversationId === 'related'));
  assert.equal(calls.length, 2);
});

test('private summaries remain available to their source conversation and disappear from other workspace chats', async t => {
  const { start, append } = await fixture(t);
  const memory = await start();
  append('first', 10);
  memory.setEnabled('project', 'first', true);
  const segment = await until(() => memory.segments('project', 'first')[0]);
  assert.deepEqual(memory.sessionSegments('project', 'related'), []);
  assert.equal(memory.sessionSegments('project', 'first')[0].id, segment.id);

  memory.setShared('project', 'first', false);
  assert.equal((await memory.lookup('project', '360px', undefined, 'related')).segments.length, 0);
  assert.equal((await memory.lookup('project', '360px', undefined, 'related')).messages.length, 0);
  assert.equal((await memory.lookup('project', '360px', undefined, 'first')).segments[0].id, segment.id);

  memory.setShared('project', 'first', true);
  assert.equal((await memory.lookup('project', '360px', undefined, 'related')).segments[0].id, segment.id);
  assert.deepEqual(memory.sessionSegments('project', 'related'), [], 'shared access does not merge another conversation into this timeline');
});

test('memory batches pause after three automatic attempts, survive restart, and allow a bounded manual retry', async t => {
  const events = [];
  const { start, append, calls } = await fixture(t, {
    retryMs: 80,
    diagnostics: { async write(level, event, fields) { events.push({ level, event, fields }); } },
    async run(_input, result, count) {
      if (count < 4) throw Object.assign(new Error('temporary provider failure'), { status: 503 });
      return result;
    },
  });
  let memory = await start();
  append('first', 10);
  memory.setEnabled('project', 'first', true);
  const retrying = await until(() => {
    const status = memory.status('project', 'first');
    return status.organizing === 'retry' ? status : undefined;
  });
  assert.equal(retrying.lastBatch?.status, 'retry_wait');
  assert.equal(retrying.lastBatch.errorCode, 'PROVIDER_HTTP_503');
  const failed = await until(() => {
    const status = memory.status('project', 'first');
    return status.organizing === 'failed' ? status.lastBatch : undefined;
  });
  assert.equal(failed.attemptCount, 3);
  assert.equal(failed.errorCode, 'PROVIDER_HTTP_503');
  assert.equal(calls.length, 3);
  assert.equal(events.filter(event => event.event === 'memory.batch.failed').length, 1);

  memory = await start();
  await delay(40);
  assert.equal(calls.length, 3);
  memory.retryOrganization('project', 'first');
  const segment = await until(() => memory.segments('project')[0]);
  assert.equal(segment.turnCount, 10);
  assert.equal(calls.length, 4);
  assert.equal(events.filter(event => event.event === 'memory.batch.started').length, 4);
  assert.equal(events.filter(event => event.event === 'memory.batch.completed').length, 1);
});

test('memory output no longer imposes summary or item count limits', async t => {
  const { start, append } = await fixture(t, { async run(_input, result) {
    const messageId = 'first:input:0';
    return { ...result, text: JSON.stringify({
      title: '标题'.repeat(100), summary: '重要背景'.repeat(800),
      tags: Array.from({ length: 20 }, (_, index) => `标签${index}`),
      messageIds: [messageId],
      items: Array.from({ length: 10 }, (_, index) => ({ kind: 'fact', title: `事实${index}`,
        text: `保留细节${index}`.repeat(100), messageIds: [messageId] })),
    }) };
  } });
  const memory = await start();
  append('first', 10);
  memory.setEnabled('project', 'first', true);
  const segment = await until(() => memory.segments('project')[0]);
  assert.equal(segment.summary.length, '重要背景'.repeat(800).length);
  assert.equal(segment.tags.length, 20);
  assert.equal(segment.items.length, 10);
});

test('invalid model outputs are saved verbatim locally and linked from diagnostics', async t => {
  const events = [];
  const malformed = '模型原始输出\n```json\n{"summary":"truncated';
  const { root, start, append } = await fixture(t, {
    diagnostics: { async write(level, event, fields) { events.push({ level, event, fields }); } },
    async run(_input, result) { return { ...result, text: malformed }; },
  });
  const memory = await start();
  append('first', 10);
  memory.setEnabled('project', 'first', true);
  const failure = await until(() => {
    const status = memory.status('project', 'first');
    return status.organizing === 'failed' ? status.lastBatch : undefined;
  });
  assert.equal(failure.attemptCount, 1);
  const outputDirectory = join(root, 'memory', 'failed-outputs');
  const artifactNames = await readdir(outputDirectory);
  assert.equal(artifactNames.length, 1);
  const artifact = JSON.parse(await readFile(join(outputDirectory, artifactNames[0]), 'utf8'));
  assert.equal(artifact.output, malformed);
  assert.equal(artifact.batchId, failure.batchId);
  assert.ok(events.filter(event => event.event === 'memory.output.captured')
    .every(event => artifactNames.includes(event.fields.artifactId)));
});

test('memory segment usage aggregates provider requests, cache buckets and reported prices', async t => {
  const { start, append } = await fixture(t, { async run(input, result) {
    input.onUsage({ inputTokens: 1000, outputTokens: 100, cacheReadTokens: 500, cacheWriteTokens: 50,
      complete: true, modelProvider: 'proxy', model: 'model-a', reportedPrice: { amount: 0.002, currency: 'USD' } });
    input.onUsage({ inputTokens: 200, outputTokens: 10, cacheReadTokens: 100, cacheWriteTokens: 20,
      complete: true, modelProvider: 'proxy', model: 'model-a', reportedPrice: { amount: 0.001, currency: 'USD' } });
    return result;
  } });
  const memory = await start();
  append('first', 10);
  memory.setEnabled('project', 'first', true);
  const segment = await until(() => memory.segments('project')[0]);
  assert.deepEqual(segment.usage, {
    requests: 2, complete: true, inputTokens: 1200, outputTokens: 110,
    cacheReadTokens: 600, cacheWriteTokens: 70, totalTokens: 1310,
    uncachedInputTokens: 530, cacheHitPercent: 50,
    reportedPriceStatus: 'reported', reportedPrices: [{ currency: 'USD', amount: 0.003, requests: 2 }],
    models: ['proxy/model-a'],
  });
});

test('idle tails and long rounds commit one segment while keeping each extraction bounded', async t => {
  const { start, append, calls, advance } = await fixture(t, { idleMs: 15 * 60_000 });
  const memory = await start();
  append('first', 2);
  advance(20 * 60_000);
  memory.setEnabled('project', 'first', true);
  await delay(20);
  assert.equal(calls.length, 0);
  append('first', 1, '\\"示例'.repeat(4700));
  advance(15 * 60_000 + 1);
  const segment = await until(() => memory.segments('project')[0]);
  assert.equal(segment.turnCount, 3);
  assert.ok(calls.length > 3);
  assert.ok(calls.slice(0, -1).every(call => !call.persist && JSON.stringify(call.payload.rows).length < 6500));
  assert.equal(calls.filter(call => call.persist).length, 1);
  assert.equal(memory.segments('project').length, 1);
});

test('a completed batch leaves four new rounds waiting without reporting a retry', async t => {
  const { start, append, calls, advance } = await fixture(t);
  const memory = await start();
  append('first', 10);
  memory.setEnabled('project', 'first', true);
  await until(() => memory.segments('project', 'first').length === 1);

  append('first', 4);
  await delay(25);
  const waiting = memory.status('project', 'first');
  assert.equal(waiting.organizing, 'queued');
  assert.equal(waiting.lastBatch, undefined);
  assert.equal(calls.length, 1);

  advance(15 * 60_000 + 1);
  memory.scheduleOrganization('first');
  await until(() => memory.segments('project', 'first').length === 2);
  assert.equal(calls.length, 2);
  assert.equal(memory.segments('project', 'first')[0].turnCount, 4);
  await until(() => memory.status('project', 'first').organizing === 'idle');
});

test('a tail batch can cite its current turns without retaining an older contextual reference', async t => {
  const { start, append, advance, calls } = await fixture(t, { async run(input, result) {
    const payload = JSON.parse(input.prompt);
    if (!payload.rows?.some(row => row.id === 'first:input:10')) return result;
    assert.ok(payload.background.nearby.some(row => row.text));
    const value = JSON.parse(result.text);
    value.items[0].messageIds.push('first:input:9');
    return { ...result, text: JSON.stringify(value) };
  } });
  const memory = await start();
  memory.setEnabled('project', 'first', true);
  append('first', 10);
  await until(() => memory.sessionSegments('project', 'first').length === 1);
  append('first', 4);
  advance(16 * 60_000);
  memory.scheduleOrganization('first');
  const outcome = await until(() => {
    const segments = memory.sessionSegments('project', 'first');
    const tail = segments.find(segment => segment.turnCount === 4);
    return tail ?? memory.status('project', 'first').lastBatch;
  });
  const expected = [{ conversationId: 'first', messageId: 'first:input:10' }];
  assert.notEqual(outcome.errorCode, 'OUTPUT_REFERENCE', 'a mixed reference should not pause the tail batch');
  assert.equal(outcome.turnCount, 4);
  assert.deepEqual(outcome.sourceRefs, expected);
  assert.deepEqual(outcome.items[0].sourceRefs, expected);
  assert.equal(calls.length, 2);
});

test('a retry discards invalid citations and respects a manual correction, cancellation and source revocation', async t => {
  const hold = Promise.withResolvers();
  const { start, append, calls, archived, discarded } = await fixture(t, { async run(input, result, count) {
    if (count === 1) return { ...result, text: result.text.replaceAll('first:input:0', 'private:input:0') };
    if (count === 2) {
      await hold.promise;
      return result;
    }
    const related = await input.lookupMemory({ source: { conversationId: 'related', messageId: 'related:input:0' } });
    const privateSource = await input.lookupMemory({ source: { conversationId: 'private', messageId: 'private:input:0' } });
    assert.ok(related.original);
    assert.equal(privateSource.original, null);
    return result;
  } });
  const memory = await start();
  append('related', 1);
  append('private', 1);
  append('first', 10);
  memory.setEnabled('project', 'first', true);
  const failed = await until(() => {
    const status = memory.status('project', 'first');
    return status.organizing === 'failed' ? status.lastBatch : undefined;
  });
  assert.equal(failed.errorCode, 'OUTPUT_REFERENCE');
  assert.equal(calls.length, 1);
  memory.retryOrganization('project', 'first');
  await until(() => calls.length >= 2);
  try {
    assert.deepEqual(memory.segments('project'), []);
    const sourceRefs = [{ conversationId: 'first', messageId: 'first:input:0' }];
    const saved = await memory.writeDecision('project', { title: '用户确认', body: '仍用 390px', sourceRefs });
    assert.equal(saved.revision, 1);
    memory.setEnabled('project', 'first', false);
    assert.ok(calls[1].signal.aborted);
  } finally { hold.resolve(); }
  await until(() => discarded.length >= 2);
  assert.deepEqual(memory.segments('project'), []);
  memory.setEnabled('project', 'first', true);
  const segment = await until(() => memory.segments('project')[0]);
  assert.ok(segment.dependencies.includes('related'));
  assert.deepEqual(memory.decisions('project').map(item => item.body), ['仍用 390px']);
  archived.push('related');
  memory.reconcileWorkspaces();
  assert.equal(memory.segments('project')[0].id, segment.id);
  assert.equal((await memory.lookup('project', '360px')).segments[0].id, segment.id);
  memory.forgetConversation('related');
  archived.pop();
  assert.deepEqual(memory.segments('project'), []);
});

test('a manual correction during organization invalidates the in-flight proposal', async t => {
  const hold = Promise.withResolvers();
  const { start, append, calls, discarded } = await fixture(t, { async run(_input, result, count) {
    if (count === 1) await hold.promise;
    return result;
  } });
  const memory = await start();
  append('first', 10);
  const sourceRefs = [{ conversationId: 'first', messageId: 'first:input:0' }];
  const saved = await memory.writeDecision('project', { title: '验收尺寸', body: '先用 360px', sourceRefs });
  memory.setEnabled('project', 'first', true);
  try {
    await until(() => calls.length === 1);
    await memory.writeDecision('project', { id: saved.id, expectedRevision: saved.revision, title: saved.title, body: '现用 390px', sourceRefs });
  } finally { hold.resolve(); }
  await until(() => memory.segments('project').length === 1);
  assert.equal(calls.length, 2);
  assert.ok(discarded.includes(calls[0].storageId));
  assert.deepEqual(memory.decisions('project').map(item => [item.revision, item.body]), [[2, '现用 390px']]);
});

test('project facets survive restart and old summaries remain discoverable with their original session source', async t => {
  const { start, append, calls, archived } = await fixture(t, {
    projectNote: () => '这是一个看电影的网站',
    run(input, result, count) {
      const row = JSON.parse(result.text);
      if (count === 1) row.project = { purpose: '个人工作助手', technologies: ['Electron'], aliases: ['WeHive', 'WeHive'] };
      if (count === 2) row.summary = '讨论过离线安装包体积。';
      return { ...result, text: JSON.stringify(row) };
    },
  });
  let memory = await start();
  memory.setEnabled('project', 'first', true);
  for (const [index, text] of ['WeHive 是 Electron 个人工作助手', '离线安装包体积', '最近的验收'].entries()) {
    append('first', 10, text);
    await until(() => memory.segments('project').length === index + 1);
  }
  memory = await start();
  const visible = new Set(['first']);
  const rows = memory.discoveryRecords('project', visible, '离线安装包');
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.find(row => row.record.project).record.project,
    { purpose: '个人工作助手', technologies: ['Electron'], aliases: ['WeHive'] });
  assert.ok(rows.some(row => row.record.summary.includes('离线安装包')));
  assert.ok(!JSON.stringify(rows).includes('看电影'));
  assert.equal((await memory.searchGlobal({ query: 'WeHive' })).length, 1);
  assert.equal(calls.length, 3);
  assert.ok(await memory.verifyGlobalReferences(rows.map(row => row.reference)));
  archived.push('first');
  assert.ok(memory.discoveryRecords('project', visible, 'WeHive').some(row => row.record.project));
  assert.ok(memory.globalReferencesCurrent(rows.map(row => row.reference)));
});
