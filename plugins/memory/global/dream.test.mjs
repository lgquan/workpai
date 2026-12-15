import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { searchTokens } from '../../../src/official/search-text.mjs';
import { openGlobalMemoryStore } from './store.mjs';
import { completedDayBoundary, createDream } from './dream.mjs';

const time = (day, clock = '12:00:00') => new Date(`${day}T${clock}`).getTime();
const later = (...values) => Math.max(...values);

async function until(predicate) {
  for (let attempt = 0; attempt < 250; attempt += 1) {
    const value = predicate();
    if (value) return value;
    await delay(5);
  }
  assert.fail('Review work did not settle');
}

async function fixture(t, handle, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'workpai-dream-'));
  const store = openGlobalMemoryStore(root, searchTokens);
  store.initialize('global', 0);
  const calls = [];
  const projects = new Map();
  const observations = [];
  let now = time('2026-12-08', '04:00:00');
  let idle = true;
  let dream;
  const runner = {
    async model(id) { return { route: { model: id } }; },
    async run({ prompt, signal }) {
      const input = JSON.parse(prompt);
      calls.push(input);
      if (handle) await handle({ input, signal });
      return { text: JSON.stringify({ title: input.scope + input.type, body: input.materials.map(item => item.text).join('\n') }) };
    },
    async discard() {},
  };
  const access = {
    globalReviewCatalog: () => [...projects.values()].map(({ reference }) => reference),
    globalReviewProjects: () => [...projects.values()].map(({ reference }) => ({ id: reference.workspaceId, title: reference.project })),
    globalReferencesCurrent: references => references.every(reference => projects.get(reference.id)?.reference.grantId === reference.grantId),
    async verifyGlobalReferences(references) { return this.globalReferencesCurrent(references); },
    globalReviewSource: reference => projects.get(reference.id)?.source,
    workspaceName: id => [...projects.values()].find(({ reference }) => reference.workspaceId === id)?.reference.project,
  };
  async function start() {
    await dream?.close();
    dream = createDream(store, { runner, projects: access, interval: 8, retryDelay: 7, now: () => now, canRun: () => idle,
      ...options, modelSession: () => 'fixture-review-model', diagnostics: { async write(...args) { observations.push(args); } },
      logger: { warn(message, error) { observations.push(['warn', message, error]); } } });
    dream.start();
    return dream;
  }
  t.after(async () => { await dream?.close(); store.close(); await rm(root, { recursive: true, force: true }); });
  return {
    store, calls, observations, projects, start, access,
    setIdle(value) { idle = value; },
    setTime(value) { now = value; },
    personal(day, title) {
      store.save('global', 1, { title, summary: title, tags: [], startedAt: time(day), endedAt: time(day),
        organizedAt: later(time(day), now), turnCount: 1, sources: [] });
    },
    project(scope, day, title) {
      projects.set(title, { reference: { workspaceId: scope, project: scope, kind: 'segment', id: title, revision: 1,
        grantId: 1, startedAt: time(day), sourceAt: time(day), sourceSessions: [scope + '-session'] }, source: { title, text: title } });
    },
  };
}

test('historical temporary reviews disappear immediately and are retired on the next review pass', async t => {
  const f = await fixture(t);
  f.project('temp', '2026-12-07', '临时采购');
  const dream = await f.start();
  const list = () => dream.list({ period: 'day', project: true }).reviews;
  await until(() => list().length === 1);
  f.access.isStandalone = id => id === 'temp';
  f.access.globalReviewCatalog = () => [];
  assert.deepEqual(list(), []);
  assert.deepEqual(dream.search('采购', { project: true, from: '2026-01-01', to: '2026-12-31' }), []);
  dream.changed();
  await until(() => !f.store.reviews.inventory().length);
  assert.equal(f.calls.length, 1);
});

test('reviews use local 03:00, catch up dates and keep projects separate from the assistant and each other', async t => {
  const f = await fixture(t);
  f.setIdle(false);
  f.setTime(time('2026-12-08', '02:59:59'));
  assert.equal(completedDayBoundary(time('2026-12-08', '02:59:59')), '2026-12-07');
  assert.equal(completedDayBoundary(time('2026-12-08', '03:00:00')), '2026-12-08');
  f.personal('2026-11-28', '旧阅读计划');
  f.personal('2026-12-06', '准备陶艺课');
  f.personal('2026-12-07', '昨天跑了五公里');
  f.project('活动报名页', '2026-12-06', '报名渠道完成');
  f.project('海报设计', '2026-12-06', '海报初稿交付');
  const dream = await f.start();
  await delay(30);
  assert.deepEqual(f.calls, []);
  f.setIdle(true);
  const personal = period => dream.list({ period, project: false }).reviews;
  const project = scope => dream.list({ period: 'day', project: true, scope }).reviews;
  await until(() => personal('week').length === 2 && personal('month').length === 1
    && project('活动报名页').length === 1 && project('海报设计').length === 1);
  assert.deepEqual(personal('day').map(row => row.day), ['2026-12-06', '2026-11-28']);
  assert.equal(personal('month')[0].day, '2026-11-01');
  assert.doesNotMatch(JSON.stringify(personal('day')), /报名渠道|海报初稿/u);
  assert.doesNotMatch(JSON.stringify(project('活动报名页')), /陶艺课|海报初稿/u);
  assert.doesNotMatch(JSON.stringify(project('海报设计')), /陶艺课|报名渠道/u);
  assert.equal(dream.search('陶艺课', { project: false, from: '2026-01-01', to: '2026-12-31' }).length, 2);
  f.setTime(time('2026-12-08', '04:00:00'));
  await until(() => personal('day').length === 3);
  await until(() => f.calls.filter(row => row.type === '周小结' && row.scope === '海报设计').length === 1);
  await dream.close();
  const calls = f.calls.length;
  const restarted = await f.start();
  await delay(35);
  assert.equal(f.calls.length, calls);
  assert.equal(restarted.list({ project: false, period: 'day' }).reviews.length, 3);
});

test('late inputs update the dates and source withdrawal hides stored reviews and cancels a pending write', async t => {
  let gate;
  const f = await fixture(t, async ({ input, signal }) => {
    if (!gate || input.scope !== '活动报名页') return;
    gate.resolve(signal);
    if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
  });
  f.personal('2026-12-06', '原始计划');
  f.project('活动报名页', '2026-12-06', '授权项目资料');
  const dream = await f.start();
  const daily = project => dream.list({ project, period: 'day' }).reviews;
  await until(() => daily(false).length && daily(true).length);
  const existing = daily(true)[0];
  assert.equal(dream.getSource(existing, 0).text, '授权项目资料');
  f.personal('2026-12-06', '晚到记录');
  dream.changed();
  await until(() => daily(false)[0]?.revision === 2);
  assert.match(daily(false)[0].body, /晚到记录/u);
  await until(() => dream.list({ project: false, period: 'week' }).reviews[0]?.body.includes('晚到记录'));
  gate = Promise.withResolvers();
  f.project('活动报名页', '2026-12-06', '第二份项目资料');
  const signal = await gate.promise;
  f.projects.clear();
  dream.changed();
  assert.ok(signal.aborted);
  assert.deepEqual(daily(true), []);
  assert.equal(dream.getSource(existing, 0), undefined);
  f.store.clear('global', 1);
  assert.deepEqual(daily(false), []);
});

test('review jobs stop retrying after three requests and retain progress across restart', async t => {
  const f = await fixture(t, () => { throw Error('temporary failure'); });
  f.personal('2026-12-06', '准备陶艺课');
  await f.start();
  const retry = f.store.reviews.job('', 'day', '2026-12-06');
  assert.equal(retry, undefined);
  for (let n = 1; n <= 3; n += 1) {
    await until(() => f.store.reviews.job('', 'day', '2026-12-06')?.attempts === n);
    f.setTime(time('2026-12-08', '04:00:00') + n * 10_000);
  }
  await f.start();
  await delay(35);
  assert.equal(f.calls.length, 3);
  assert.equal(f.store.reviews.job('', 'day', '2026-12-06').failure, 'review-error');
});

test('a final attempt interrupted by a crash is visible and can be retried', async t => {
  const f = await fixture(t);
  f.personal('2026-12-06', '准备陶艺课');
  const scope = ['', 'day', '2026-12-06'];
  const signature = createHash('sha256').update(JSON.stringify([['', 'personal', f.store.reviewCatalog()[0].id, 1, 0]])).digest('hex');
  for (let attempt = 0; attempt < 3; attempt++) f.store.reviews.begin(...scope, signature);
  const dream = await f.start();
  assert.equal(dream.failedCount(), 1);
  dream.retry();
  await until(() => dream.list({ project: false, period: 'day' }).reviews.length);
  assert.equal(dream.failedCount(), 0);
  assert.equal(f.calls.filter(call => call.type === '日记').length, 1);
});

test('timeouts count toward the failure limit, an intentional close leaves work pending', async t => {
  const f = await fixture(t, ({ signal }) =>
    new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })), { timeout: 30 });
  f.personal('2026-12-06', '准备陶艺课');
  const dream = await f.start();
  await until(() => f.calls.length);
  await dream.close();
  const scope = ['', 'day', '2026-12-06'];
  assert.equal(f.store.reviews.job(...scope)?.attempts ?? 0, 0);
  const restarted = await f.start();
  for (let attempt = 1; attempt <= 3; attempt++) {
    await until(() => f.store.reviews.job(...scope)?.failure === 'review-timeout'
      && f.store.reviews.job(...scope).attempts === attempt);
    f.setTime(time('2026-12-08', '04:00:00') + attempt * 10_000);
  }
  assert.equal(restarted.failedCount(), 1);
});

test('explicit project removal preserves verified snapshots across restart without exposing current progress', async t => {
  const f = await fixture(t);
  f.project('活动报名页', '2026-12-06', '验收已经完成');
  const dream = await f.start();
  await until(() => dream.list({ period: 'week', project: true }).reviews.length);
  await dream.stageArchive('活动报名页');
  f.projects.clear();
  const restarted = await f.start();
  const history = restarted.list({ period: 'day', project: true, historical: true });
  assert.equal(history.reviews.length, 1);
  assert.match(history.reviews[0].body, /验收已经完成/u);
  assert.equal(restarted.getSource(history.reviews[0], 0), undefined);
  assert.deepEqual(restarted.search('验收', { project: true, from: '2026-01-01', to: '2026-12-31' }), []);
  restarted.forgetArchiveSource('活动报名页-session');
  assert.deepEqual(restarted.list({ period: 'day', project: true, historical: true }).reviews, []);
  assert.deepEqual(restarted.list({ period: 'week', project: true, historical: true }).reviews, []);
});
