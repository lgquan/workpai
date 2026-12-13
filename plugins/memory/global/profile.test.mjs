import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { searchTokens } from '../../../src/official/search-text.mjs';
import { openGlobalMemoryStore } from './store.mjs';
import { createProfileOrganizer, findProfile } from './profile.mjs';

test('profile saves only user-evidenced candidates and preserves manual edits and deletions', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workpai-profile-'));
  const store = openGlobalMemoryStore(root, searchTokens);
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  store.initialize('fixture', 0);
  const now = Date.now();
  const addSummary = () => store.save('fixture', 9, {
    title: '不作为画像输入', summary: '项目资料不作为画像输入', tags: [], startedAt: now, endedAt: now, organizedAt: now,
    turnCount: 1, sources: [{ role: 'user', seq: 1 }, { role: 'assistant', seq: 2 }],
  });
  addSummary();
  const access = [];
  const organize = createProfileOrganizer(store, {
    modelSession: () => 'fixture', now: () => now, logger: { warn() {} },
    readEvent(_session, seq) {
      access.push(seq);
      return { seq, time: now, type: 'user/message', data: { source: { kind: 'user' },
        content: [{ type: 'text', text: '以后请先说结论。' }] } };
    },
    runner: {
      async model() { return {}; },
      async run({ prompt }) {
        assert.doesNotMatch(prompt, /项目资料|不作为画像输入/u);
        return { text: JSON.stringify({ candidates: [
          { text: '先说结论', scope: 'communication', seq: 1, quote: '先说结论' },
          { text: '其他消息', scope: 'general', seq: 2, quote: '先说结论' },
          { text: '编造偏好', scope: 'workflow', seq: 1, quote: '从未说过' },
        ] }) };
      },
      async discard() {},
    },
  });
  const run = () => organize(now + 1, new AbortController().signal);
  assert.equal(await run(), true);
  assert.deepEqual(access, [1]);
  const [entry] = store.profile.list();
  assert.equal(entry.state, 'candidate');
  assert.deepEqual(findProfile(store.profile.confirmed(), '结论', searchTokens), []);
  const fixed = store.profile.edit({ id: entry.id, revision: 1, operation: 'save', scope: 'communication',
    text: '总结时先说结论' }, now);
  assert.equal(fixed.state, 'confirmed');
  assert.equal(findProfile(store.profile.confirmed(), '结论', searchTokens)[0].text, '总结时先说结论');
  assert.throws(() => store.profile.edit({ id: entry.id, revision: 1, operation: 'delete' }, now), /已变化/u);
  store.profile.edit({ id: entry.id, revision: 2, operation: 'delete' }, now);
  addSummary();
  await run();
  assert.deepEqual(store.profile.list(), []);
  store.profile.edit({ operation: 'add', scope: 'general', text: '主动保存的偏好' }, now);
  store.retire('fixture');
  assert.equal(store.profile.list().length, 1);
  for (let index = 0; index < 151; index++) {
    store.profile.edit({ operation: 'add', scope: 'general', text: `其他条目 ${index}` }, now + index + 1);
  }
  assert.ok(store.profile.list().some(entry => entry.text === '主动保存的偏好'));
  assert.equal(findProfile(store.profile.confirmed(), '主动保存', searchTokens)[0]?.text, '主动保存的偏好');
  store.clear('fixture', 9);
  assert.equal(store.profile.list().length, 152);
  store.profile.clear('fixture', 9);
  assert.deepEqual(store.profile.list(), []);
});

test('clearing a profile fences old summaries, mixed turns and late organizer results across restart', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workpai-profile-reset-'));
  let store = openGlobalMemoryStore(root, searchTokens);
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  store.initialize('fixture', 0);
  const addSummary = seqs => store.save('fixture', 20, {
    title: '聊天', summary: '偏好', tags: [], startedAt: 1, endedAt: 2, organizedAt: 3,
    turnCount: seqs.length, sources: seqs.map(seq => ({ role: 'user', seq })),
  });
  addSummary([1]);
  addSummary([3]);
  const reads = [];
  const run = () => createProfileOrganizer(store, {
    modelSession: () => 'fixture', now: () => 10,
    readEvent(_session, seq) {
      reads.push(seq);
      return { seq, time: 1, type: 'user/message', data: { source: { kind: 'user' },
        content: [{ type: 'text', text: '偏好' + seq }] } };
    },
    runner: {
      async model() { return {}; },
      async run({ prompt }) {
        const { users } = JSON.parse(prompt);
        if (users[0].seq === 1) store.profile.clear('fixture', 10);
        const candidates = users.map(({ text, seq }) => ({ text, seq, quote: text, scope: 'general' }));
        return { text: JSON.stringify({ candidates }) };
      },
      async discard() {},
    },
  })(20, new AbortController().signal);
  assert.equal(await run(), true);
  assert.deepEqual(store.profile.list(), []);
  store.close();
  store = openGlobalMemoryStore(root, searchTokens);
  assert.equal(await run(), false);
  assert.equal(store.list(null, 10).length, 2);
  addSummary([5, 10]);
  assert.equal(await run(), true);
  assert.deepEqual(reads, [1, 10]);
  const [candidate] = store.profile.list();
  assert.equal(candidate.text, '偏好10');
  store.remove(candidate.source.summaryId);
  assert.deepEqual(store.profile.list(), [candidate]);
  store.clear('fixture', 20);
  assert.deepEqual(store.profile.list(), [candidate]);
});
