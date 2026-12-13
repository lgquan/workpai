import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createWorkerService } from './worker/service.mjs';

async function fixture(t, run, { useStarterWorkers = false } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workpai-project-')));
  const workspace = join(root, 'workspace');
  await mkdir(workspace);
  const archivedSessionIds = ['archived'];
  const model = { provider: 'test', model: 'test', protocol: 'anthropic-messages' };
  const options = {
    dataRoot: join(root, 'data'),
    workspaceRegistry: { list: () => [{ id: 'workspace', path: workspace }], archivedSessionIds },
    models: { list: async () => [], select: async () => model, resolve: async () => model },
    resolveProjectModel: async () => model,
    run,
  };
  let service = await createWorkerService(options);
  t.after(async () => {
    await service.close();
    await rm(root, { recursive: true, force: true });
  });

  const developer = useStarterWorkers ? service.listWorkers().find(worker => worker.id === 'default-development')
    : await service.saveWorker('default-development', { name: '开发', role: '开发', access: 'full-access' });
  const reviewer = useStarterWorkers ? service.listWorkers().find(worker => worker.id === 'default-quality')
    : await service.saveWorker('default-quality', { name: '质量', role: '审核测试', access: 'full-access', description: '', tags: [] });
  const plan = {
    summary: '修改报告中的交付状态。',
    criteria: '文件内容准确，质量专家独立读取。',
  };
  async function post(input, conversationId = 'main') {
    if (conversationId === 'subagent') return Response.json({ error: '请从工作区主会话推进项目。' }, { status: 403 });
    try {
      return Response.json(await service.updateProjectExecution({ conversationId, cwd: workspace, input,
        resolveModel: () => model, isArchived: id => archivedSessionIds.includes(id) }));
    } catch (error) {
      if (!error.status) throw error;
      return Response.json({ error: error.message }, { status: error.status });
    }
  }

  async function snapshot() {
    return (await service.snapshot('main', workspace)).projectExecution;
  }

  async function details(id, conversationId = 'main') {
    try {
      return Response.json(service.projectExecutionDetails(conversationId, workspace, id));
    } catch (error) {
      if (!error.status) throw error;
      return Response.json({ error: error.message }, { status: error.status });
    }
  }

  return {
    plan, post, workspace, snapshot, details, developer, reviewer,
    roster: () => service.listWorkers(),
    removeWorker: id => service.removeWorker(id),
    saveWorker: (id, input) => service.saveWorker(id, input),
    action: (current, action, fields) => post({ id: current.id, revision: current.revision, action, ...fields }),
    pending: () => service.hasPendingConversationWork('main'),
    tasks: () => service.listTasks('main'),
    prepare: (input, requestId) => service.prepareProjectStart({ conversationId: 'main', cwd: workspace, requestId, input }),
    assignPlanner: (input, requestId = 'plan-request') => service.requestProjectPlanning({
      conversationId: 'main', cwd: workspace, requestId, modelSelection: model, turn: 1, ...input,
    }),
    archive: () => archivedSessionIds.push('main'),
    unarchive: () => archivedSessionIds.pop(),
    async restart() {
      await service.close();
      service = await createWorkerService(options);
      service.recoverFollowUps();
    },
  };
}

async function waitFor(fixture, next) {
  for (let attempt = 0; attempt < 300; attempt++) {
    const { current } = await fixture.snapshot();
    if (current?.next === next) return current;
    await delay(10);
  }
  assert.fail(`Project did not reach ${next}`);
}

test('a fresh profile can plan, develop and independently review with the starter workers', async t => {
  const plannerStarted = Promise.withResolvers();
  const releasePlanner = Promise.withResolvers();
  t.after(() => releasePlanner.resolve());
  const plan = { summary: '改版任务页的搜索结果。', criteria: ['可以检索失败任务。'] };
  const sourceRequests = [{ id: 'request', text: '这个产品需求请推进到验收，用户要能找回以前失败的任务。' }];
  const runs = [];
  const fixtureState = await fixture(t, async input => {
    runs.push(input);
    if (input.projectPlanning) {
      plannerStarted.resolve(input);
      await releasePlanner.promise;
      await input.onEvent({ type: 'chat-turn', inputIds: [input.promptId], status: 'completed',
        output: '方案已准备。', handoff: { projectPlan: plan } });
    }
    return { text: '阶段交付。' };
  }, { useStarterWorkers: true });

  const { assignPlanner, tasks, post, snapshot, restart, roster, developer, reviewer } = fixtureState;
  assert.deepEqual(roster().filter(worker => !worker.builtin).map(({ name, access, model }) => [name, access, model]), [
    ['开发专家', 'workspace-write', null], ['产品经理', 'read-only', null], ['质量专家', 'read-only', null],
  ]);
  const planner = roster().find(worker => worker.id === 'default-product');
  const pending = await assignPlanner({ sourceRequests });
  const planningRun = await plannerStarted.promise;
  assert.equal(planningRun.access, 'read-only');
  assert.equal(planningRun.requestFileApproval, undefined);
  assert.match(planningRun.prompt, /用户要能找回以前失败的任务/u);
  assert.match(planningRun.prompt, /作为本次项目负责人.*准备开工草稿/u);
  assert.equal(pending.workerId, planner.id);
  assert.equal((await assignPlanner({ sourceRequests })).id, pending.id);
  assert.equal(tasks().length, 1);
  assert.equal((await snapshot()).current, undefined);
  assert.equal((await snapshot()).draft, undefined);
  releasePlanner.resolve();
  for (let attempt = 0; attempt < 300 && !(await snapshot()).draft; attempt++) await delay(10);
  const draft = (await snapshot()).draft;
  assert.equal(draft.planningTaskId, pending.id);
  assert.equal(draft.summary, plan.summary);
  assert.equal(draft.criteria, plan.criteria[0]);
  assert.equal(runs.length, 1);
  await restart();
  assert.deepEqual((await snapshot()).draft, draft);
  const approvedCriteria = '可以用关键词检索失败任务。';
  assert.equal((await post({ action: 'start', mode: 'stepwise', draftId: draft.id, summary: draft.summary, criteria: approvedCriteria })).status, 200);
  const development = await waitFor(fixtureState, 'review');
  assert.equal(development.plan.planningTaskId, pending.id);
  assert.equal(tasks().find(task => task.id === development.taskId).workerId, developer.id);
  assert.equal((await fixtureState.action(development, 'review')).status, 200);
  const review = await waitFor(fixtureState, 'acceptance');
  assert.equal(tasks().find(task => task.id === review.taskId).workerId, reviewer.id);
  assert.equal(runs[1].access, 'workspace-write');
  assert.equal(runs[2].access, 'read-only');
  assert.equal(runs.length, 3);
  for (const input of runs.slice(1)) {
    assert.match(input.prompt, /第 1 版/u);
    assert.ok(input.prompt.includes(approvedCriteria));
  }
  await fixtureState.removeWorker(planner.id);
  await restart();
  assert.equal(roster().some(worker => worker.id === planner.id), false);
});

test('late planning results do not replace an updated draft and prose alone cannot create a draft', async t => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  let completePlan = true;
  const fixtureState = await fixture(t, async input => {
    if (completePlan) {
      started.resolve();
      await release.promise;
      await input.onEvent({ type: 'chat-turn', inputIds: [input.promptId], status: 'completed', output: '已经整理。',
        handoff: { projectPlan: { summary: '晚到的方案。', criteria: ['核对旧方案。'] } } });
    }
    return { text: '已经整理。' };
  });
  const request = { sourceRequests: [{ id: 'one', text: '准备方案并推进。' }] };
  const first = await fixtureState.assignPlanner(request);
  await started.promise;
  await fixtureState.prepare({ summary: '更新后的草稿。', criteria: '核对新目标。' }, 'edited');
  const edited = (await fixtureState.snapshot()).draft;
  release.resolve();
  for (let attempt = 0; attempt < 300 && fixtureState.tasks().find(task => task.id === first.id)?.status !== 'completed'; attempt++) await delay(10);
  assert.equal(fixtureState.tasks().find(task => task.id === first.id).progress, '项目状态已更新，方案保留在专家交付中。');
  assert.deepEqual((await fixtureState.snapshot()).draft, edited);
  completePlan = false;
  const second = await fixtureState.assignPlanner(request, 'second');
  for (let attempt = 0; attempt < 300 && fixtureState.tasks().find(task => task.id === second.id)?.status !== 'failed'; attempt++) await delay(10);
  assert.equal(fixtureState.tasks().find(task => task.id === second.id).status, 'failed');
  assert.deepEqual((await fixtureState.snapshot()).draft, edited);
});

test('project stages require confirmation and keep the same dispatch across restart and duplicate requests', async t => {
  let runCount = 0;
  const fixtureState = await fixture(t, async ({ access, cwd, prompt }) => {
    runCount++;
    const file = join(cwd, 'report.txt');
    if (access === 'workspace-write') {
      await writeFile(file, 'done');
      return { text: '已更新 report.txt。' };
    }
    assert.equal(access, 'read-only');
    assert.match(prompt, /已更新 report\.txt/u);
    assert.equal(await readFile(file, 'utf8'), 'done');
    return { text: '已独立读取 report.txt，内容符合。' };
  });

  const { plan, post, action, snapshot, restart, tasks } = fixtureState;
  assert.equal((await post({ action: 'start', ...plan }, 'archived')).status, 409);
  assert.equal((await post({ action: 'start', ...plan }, 'subagent')).status, 403);
  const created = await Promise.all([post({ action: 'start', ...plan }), post({ action: 'start', ...plan }, 'other')]);
  assert.deepEqual(created.map(response => response.status), [200, 409]);
  const development = await waitFor(fixtureState, 'review');
  assert.equal(runCount, 1);
  await restart();
  assert.equal((await snapshot()).current.taskId, development.taskId);
  const reviewed = await Promise.all([action(development, 'review'), action(development, 'review')]);
  assert.deepEqual(reviewed.map(response => response.status), [200, 409]);
  const quality = await waitFor(fixtureState, 'acceptance');
  assert.equal(tasks().find(task => task.id === quality.taskId).sourceTaskId, development.taskId);
  assert.equal((await action(quality, 'accept')).status, 400);

  assert.equal((await action(quality, 'rework', { evidence: '补核对额外细节。' })).status, 200);
  const rework = await waitFor(fixtureState, 'review');
  assert.equal(tasks().find(task => task.id === rework.taskId).sourceTaskId, quality.taskId);
  assert.equal((await action(rework, 'review')).status, 200);
  const checked = await waitFor(fixtureState, 'acceptance');
  assert.equal((await action(checked, 'accept', { evidence: '本地读取并确认 report.txt 内容为 done。' })).status, 200);
  await restart();
  assert.equal((await snapshot()).history[0].status, 'accepted');
  assert.match((await snapshot()).history[0].evidence, /report\.txt/u);
  assert.equal(tasks().length, 4);
});

test('paused execution retains the directory and revised or interrupted work requires a fresh confirmation', async t => {
  let blocked = true;
  const entered = Promise.withResolvers();
  const fixtureState = await fixture(t, async ({ signal }) => {
    if (blocked) {
      entered.resolve();
      await delay(60_000, undefined, { signal });
    }
    return { text: '已交付当前版本。' };
  });
  const { plan, post, action, snapshot, restart, tasks, pending } = fixtureState;
  assert.equal((await post({ action: 'start', ...plan })).status, 200);
  await entered.promise;
  assert.equal(pending(), true);
  assert.equal((await action((await snapshot()).current, 'pause')).status, 200);
  assert.equal((await post({ action: 'start', ...plan }, 'other')).status, 409);
  const paused = (await snapshot()).current;
  assert.equal((await action(paused, 'revise', { ...plan, criteria: '只验证 Windows。' })).status, 200);
  const revised = await waitFor(fixtureState, 'development');
  assert.equal(revised.status, 'paused');
  assert.equal(revised.plan.version, 2);
  assert.equal(revised.taskId, undefined);
  assert.equal((await action(revised, 'develop')).status, 409);
  assert.equal((await action(revised, 'resume')).status, 200);
  assert.equal((await action((await snapshot()).current, 'develop')).status, 200);
  await restart();
  const interrupted = await waitFor(fixtureState, 'retry');
  assert.equal(tasks().find(task => task.id === interrupted.taskId).status, 'interrupted');
  blocked = false;
  assert.equal((await action(interrupted, 'retry', { evidence: '已核对工作目录，可以重跑。' })).status, 200);
  const completed = await waitFor(fixtureState, 'review');
  assert.equal(completed.plan.version, 2);
  assert.equal((await action(completed, 'end')).status, 200);
  assert.equal((await snapshot()).history[0].status, 'ended');
  assert.equal((await post({ action: 'start', ...plan }, 'other')).status, 200);
});

async function recordReview(input, outcome, checkOutcome, checks) {
  assert.equal(input.access, 'read-only');
  assert.equal(input.projectReview, true);
  const evidence = '实际读取了 report.txt。';
  const text = '质量复核已完成。';
  await input.onEvent({
    type: 'chat-turn', status: 'completed', inputIds: [input.promptId], output: text,
    handoff: { projectReview: { outcome, evidence, criteria: checks ?? [{ id: 'v1-1', outcome: checkOutcome, evidence }] },
      verification: [{ check: '文件内容', outcome: checkOutcome, evidence }] },
  });
  return { text };
}

test('automatic project uses the approved stages, repairs once, and persists acceptance without replaying work', async t => {
  const runs = [];
  const fixtureState = await fixture(t, async input => {
    const file = join(input.cwd, 'report.txt');
    runs.push(input.access);
    if (input.access === 'workspace-write') {
      assert.equal(input.projectReview, false);
      const rework = runs.length > 1;
      if (rework) assert.match(input.prompt, /实际读取了 report\.txt/u);
      await writeFile(file, rework ? 'done' : 'draft');
      return { text: '已修改 report.txt。' };
    }
    const passed = await readFile(file, 'utf8') === 'done';
    return recordReview(input, passed ? 'passed' : 'rework', passed ? 'passed' : 'failed');
  });
  const { plan, post, snapshot, restart, tasks, details } = fixtureState;
  assert.equal((await post({ action: 'start', mode: 'invalid', ...plan })).status, 400);
  assert.equal((await post({ action: 'start', mode: 'automatic', ...plan })).status, 200);
  for (let attempt = 0; attempt < 300 && !(await snapshot()).history.length; attempt++) await delay(10);
  const [accepted] = (await snapshot()).history;
  assert.equal(accepted.status, 'accepted');
  assert.equal(accepted.automatic, true);
  assert.deepEqual(accepted.checklist, [{ id: 'v1-1', label: plan.criteria, outcome: 'passed', evidence: '实际读取了 report.txt。' }]);
  assert.deepEqual(runs, ['workspace-write', 'read-only', 'workspace-write', 'read-only']);
  const chain = tasks().slice().reverse();
  assert.equal(chain.length, 4);
  for (let index = 1; index < chain.length; index++) assert.equal(chain[index].sourceTaskId, chain[index - 1].id);
  await restart();
  const { timeline } = (await (await details(accepted.id)).json()).versions[0];
  assert.equal(timeline.filter(event => event.kind === 'dispatch').length, 4);
  assert.equal(timeline.filter(event => event.kind === 'delivery' && event.outcome === 'completed').length, 4);
  const rework = timeline.find(event => event.operation === 'rework');
  assert.equal(rework.automatic, true);
  assert.equal(rework.sourceTaskId, chain[1].id);
  assert.match(rework.reason, /实际读取了 report\.txt/u);
  assert.equal(timeline.find(event => event.kind === 'accept').taskId, accepted.taskId);
  assert.equal((await snapshot()).history[0].taskId, accepted.taskId);
  assert.equal(tasks().length, 4);
});

test('automatic project resumes after a paused delivery and waits for missing or failed evidence', async t => {
  const entered = Promise.withResolvers();
  const delivered = Promise.withResolvers();
  t.after(delivered.resolve);
  let developmentCount = 0;
  const fixtureState = await fixture(t, async input => {
    if (input.access === 'read-only') return recordReview(input, 'passed', 'not_run');
    developmentCount++;
    entered.resolve();
    await delivered.promise;
    return { text: '已开发。' };
  });
  const { plan, post, action, snapshot, restart, tasks, details } = fixtureState;
  assert.equal((await post({ action: 'start', mode: 'automatic', ...plan })).status, 200);
  await entered.promise;
  assert.equal((await action((await snapshot()).current, 'pause')).status, 200);
  delivered.resolve();
  await waitFor(fixtureState, 'review');
  await restart();
  assert.equal(tasks().length, 1);
  const paused = (await snapshot()).current;
  assert.equal(paused.automaticPreview.action, 'review');
  assert.equal((await action(paused, 'resume', { next: 'running' })).status, 409);
  assert.equal((await action(paused, 'resume', { next: paused.next })).status, 200);
  const waiting = await waitFor(fixtureState, 'acceptance');
  assert.match(waiting.waitingReason, /缺少.*证据/u);
  assert.equal(waiting.automaticNext, undefined);
  assert.equal(tasks().length, 2);
  assert.equal(developmentCount, 1);
  await restart();
  assert.equal((await snapshot()).current.taskId, waiting.taskId);
  assert.equal(tasks().length, 2);
  await action((await snapshot()).current, 'pause');
  const pausedAgain = (await snapshot()).current;
  await action(pausedAgain, 'resume', { next: pausedAgain.next });
  const { timeline, stages } = (await (await details(waiting.id)).json()).versions[0];
  assert.equal(stages.find(stage => stage.stage === 'acceptance').status, 'blocked');
  assert.equal(timeline.filter(event => event.kind === 'pause').length, 2);
  assert.equal(timeline.filter(event => event.kind === 'resume').length, 2);
  const stops = timeline.filter(event => event.kind === 'waiting');
  assert.equal(stops.length, 1);
  assert.equal(stops[0].taskId, waiting.taskId);
  assert.equal(stops[0].reason, '有 1 项验收条件缺少有效证据。');
});

test('switching project mode keeps the running task and resumes the approved plan exactly once', async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(release.resolve);
  const state = await fixture(t, async input => {
    if (input.access === 'read-only') return recordReview(input, 'passed', 'passed');
    entered.resolve();
    await release.promise;
    return { text: '已交付。' };
  });
  const { plan, post, action, snapshot, restart, tasks } = state;
  assert.equal((await post({ action: 'start', mode: 'automatic', ...plan })).status, 200);
  await entered.promise;
  const running = (await snapshot()).current;
  assert.equal((await action(running, 'set-mode', { mode: 'stepwise' })).status, 200);
  const stepwise = (await snapshot()).current;
  assert.equal(stepwise.taskId, running.taskId);
  assert.equal(stepwise.next, 'running');
  release.resolve();
  const review = await waitFor(state, 'review');
  assert.equal((await action(stepwise, 'set-mode', { mode: 'automatic', next: stepwise.next })).status, 409);
  assert.equal(review.mode, 'stepwise');
  assert.equal(tasks().length, 1);
  assert.equal((await action(review, 'pause')).status, 200);
  assert.equal((await action((await snapshot()).current, 'set-mode', { mode: 'automatic' })).status, 200);
  await restart();
  const paused = (await snapshot()).current;
  assert.equal(paused.mode, 'automatic');
  assert.equal(paused.status, 'paused');
  assert.equal(paused.taskId, running.taskId);
  assert.equal(paused.automaticPreview.action, 'review');
  assert.equal(tasks().length, 1);
  const resumed = await Promise.all([action(paused, 'resume', { next: paused.next }), action(paused, 'resume', { next: paused.next })]);
  assert.deepEqual(resumed.map(response => response.status), [200, 409]);
  for (let attempt = 0; attempt < 300 && !(await snapshot()).history.length; attempt++) await delay(10);
  assert.equal((await snapshot()).history[0].automatic, true);
  assert.equal(tasks().length, 2);
  assert.equal(tasks().find(task => task.sourceTaskId)?.sourceTaskId, running.taskId);
});

test('stepwise review records evidence for a later switch to automatic acceptance', async t => {
  const state = await fixture(t, async input => input.access === 'read-only'
    ? recordReview(input, 'passed', 'passed') : { text: '已开发。' });
  const { plan, post, action, snapshot, tasks } = state;
  assert.equal((await post({ action: 'start', ...plan })).status, 200);
  assert.equal((await action(await waitFor(state, 'review'), 'review')).status, 200);
  const acceptance = await waitFor(state, 'acceptance');
  assert.equal((await snapshot()).history.length, 0);
  assert.equal(acceptance.automaticPreview.action, 'accept');
  assert.equal((await action(acceptance, 'set-mode', { mode: 'automatic', next: acceptance.next })).status, 200);
  for (let attempt = 0; attempt < 300 && !(await snapshot()).history.length; attempt++) await delay(10);
  assert.equal((await snapshot()).history[0].taskId, acceptance.taskId);
  assert.equal((await snapshot()).history[0].automatic, true);
  assert.equal(tasks().length, 2);
});

test('project details retain each approved plan and its own stages across restart and acceptance', async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(release.resolve);
  const state = await fixture(t, async input => {
    if (input.access === 'read-only') return { text: '已独立复核。' };
    if (input.prompt.includes('第 3 版')) {
      entered.resolve();
      await release.promise;
    }
    return { text: '已完成开发。' };
  });
  const { plan, post, action, snapshot, details, restart } = state;
  async function revise(summary, criteria) {
    assert.equal((await action((await snapshot()).current, 'revise', { summary, criteria })).status, 200);
  }
  assert.equal((await post({ action: 'start', ...plan })).status, 200);
  const first = await waitFor(state, 'review');
  await revise('第二版方案', '第二版条件');
  await revise('第三版方案', '第三版条件');
  assert.equal((await details(first.id, 'other')).status, 404);
  await restart();
  const saved = await (await details(first.id)).json();
  assert.equal(saved.currentVersion, 3);
  assert.deepEqual(saved.versions.map(item => [item.version, item.summary, item.checklist[0].label]), [
    [3, '第三版方案', '第三版条件'], [2, '第二版方案', '第二版条件'], [1, plan.summary, plan.criteria],
  ]);
  assert.ok(saved.versions.every(item => item.approvedAt));
  assert.deepEqual(saved.versions[1].stages.map(item => item.status), ['pending', 'pending', 'pending']);
  assert.deepEqual(saved.versions[2].stages.map(item => item.status), ['completed', 'pending', 'pending']);
  assert.equal(saved.versions[2].stages[0].taskId, first.taskId);
  assert.equal((await action((await snapshot()).current, 'develop')).status, 200);
  await entered.promise;
  assert.deepEqual((await (await details(first.id)).json()).versions[0].stages.map(item => item.status), ['running', 'pending', 'pending']);
  release.resolve();
  assert.equal((await action(await waitFor(state, 'review'), 'review')).status, 200);
  const reviewed = await waitFor(state, 'acceptance');
  assert.deepEqual((await (await details(first.id)).json()).versions[0].stages.map(item => item.status), ['completed', 'completed', 'ready']);
  assert.equal((await action(reviewed, 'accept', { evidence: '现场核对通过。' })).status, 200);
  const accepted = await (await details(first.id)).json();
  assert.equal(accepted.versions[0].acceptanceEvidence, '现场核对通过。');
  assert.deepEqual(accepted.versions[0].stages.map(item => item.status), ['completed', 'completed', 'completed']);
});

test('automatic projects stop if the same plan still fails after the automatic rework', async t => {
  const fixtureState = await fixture(t, async input => input.access === 'read-only'
    ? recordReview(input, 'rework', 'failed')
    : { text: '已尝试修改。' });
  const { plan, post, snapshot, tasks } = fixtureState;
  assert.equal((await post({ action: 'start', mode: 'automatic', ...plan })).status, 200);
  for (let attempt = 0; attempt < 300 && !(await snapshot()).current?.waitingReason; attempt++) await delay(10);
  assert.match((await snapshot()).current.waitingReason, /已自动返工一次/u);
  assert.equal(tasks().length, 4);
});

test('an archived conversation cannot automatically launch another project stage', async t => {
  const entered = Promise.withResolvers();
  const delivered = Promise.withResolvers();
  t.after(delivered.resolve);
  const fixtureState = await fixture(t, async input => {
    if (input.access === 'read-only') return recordReview(input, 'passed', 'passed');
    entered.resolve();
    await delivered.promise;
    return { text: '已开发。' };
  });
  const { plan, post, action, snapshot, tasks, archive, unarchive } = fixtureState;
  assert.equal((await post({ action: 'start', mode: 'automatic', ...plan })).status, 200);
  await entered.promise;
  archive();
  delivered.resolve();
  for (let attempt = 0; attempt < 300 && !(await snapshot()).current?.automationError; attempt++) await delay(10);
  const blocked = (await snapshot()).current;
  assert.match(blocked.automationError, /归档/u);
  assert.equal(tasks().length, 1);
  assert.equal((await action(blocked, 'retry-automation')).status, 409);
  unarchive();
  assert.equal((await action(blocked, 'retry-automation')).status, 200);
  for (let attempt = 0; attempt < 300 && !(await snapshot()).history.length; attempt++) await delay(10);
  assert.equal((await snapshot()).history[0].automatic, true);
  assert.equal(tasks().length, 2);
});

test('project staffing matches the plan and criteria, filters permissions and keeps review independent', async t => {
  const fixtureState = await fixture(t, async () => ({ text: '阶段已交付。' }));
  const { plan, post, action, tasks, developer, reviewer, saveWorker } = fixtureState;
  await saveWorker(developer.id, { ...developer, role: '开发与测试', tags: ['React', '无障碍'] });
  const frontEnd = await saveWorker(undefined, {
    name: 'React 前端开发', role: '开发', access: 'workspace-write', tags: ['React', '前端', '布局'],
  });
  await saveWorker(undefined, {
    name: 'React 前端开发顾问', role: '开发', access: 'read-only', tags: ['React', '前端', '布局', 'CSS'],
  });
  const qa = await saveWorker(undefined, {
    name: '无障碍复核', role: '质量验收', access: 'read-only', tags: ['无障碍', '键盘操作'],
  });
  assert.equal((await post({ action: 'start', ...plan, developerId: reviewer.id, reviewerId: frontEnd.id,
    summary: '修复 React 前端布局和 CSS。', criteria: '检查无障碍和键盘操作。' })).status, 200);
  const development = await waitFor(fixtureState, 'review');
  assert.equal(tasks().find(task => task.id === development.taskId).workerId, frontEnd.id);
  assert.equal((await action(development, 'review')).status, 200);
  const review = await waitFor(fixtureState, 'acceptance');
  assert.equal(tasks().find(task => task.id === review.taskId).workerId, qa.id);
  assert.equal((await action(review, 'rework', { evidence: '补一项布局处理。' })).status, 200);
  const rework = await waitFor(fixtureState, 'review');
  assert.equal(tasks().find(task => task.id === rework.taskId).workerId, frontEnd.id);
});

test('project requires existing write authorization and waits for a separate reviewer', async t => {
  const fixtureState = await fixture(t, async () => ({ text: '阶段已交付。' }));
  const { plan, post, action, snapshot, tasks, developer, reviewer, saveWorker } = fixtureState;
  await saveWorker(developer.id, { ...developer, access: 'read-only' });
  await saveWorker(reviewer.id, { ...reviewer, access: 'read-only' });
  const denied = await post({ action: 'start', mode: 'automatic', ...plan });
  assert.equal(denied.status, 409);
  assert.match((await denied.json()).error, /工作区内修改/u);
  assert.equal(tasks().length, 0);

  await saveWorker(developer.id, { ...developer, access: 'workspace-write', tags: ['质量', '复核'] });
  await saveWorker(reviewer.id, { ...reviewer, name: '翻译', role: '翻译', access: 'read-only' });
  assert.equal((await post({ action: 'start', mode: 'automatic', ...plan })).status, 200);
  for (let attempt = 0; attempt < 300 && !(await snapshot()).current?.automationError; attempt++) await delay(10);
  const blocked = (await snapshot()).current;
  assert.match(blocked.automationError, /独立复核专家/u);
  assert.equal(tasks().length, 1);
  await saveWorker(reviewer.id, { ...reviewer, access: 'read-only' });
  assert.equal((await action(blocked, 'retry-automation')).status, 200);
  const reviewed = await waitFor(fixtureState, 'acceptance');
  assert.equal(tasks().find(task => task.id === reviewed.taskId).workerId, reviewer.id);
  assert.equal(tasks().length, 2);
});

test('a project draft persists without dispatch and only the current confirmation consumes it', async t => {
  const fixtureState = await fixture(t, async () => ({ text: '开发已完成。' }));
  const { plan, prepare, post, snapshot, tasks, restart } = fixtureState;
  await prepare(plan, 'first');
  const first = (await snapshot()).draft;
  assert.equal(first.mode, 'automatic');
  assert.equal(tasks().length, 0);
  await restart();
  assert.deepEqual((await snapshot()).draft, first);
  await prepare({ ...plan, summary: '重复提交不替换草稿。' }, 'first');
  assert.deepEqual((await snapshot()).draft, first);
  await prepare({ ...plan, summary: '实施方案更新。' }, 'second');
  const second = (await snapshot()).draft;
  assert.notEqual(second.id, first.id);
  assert.equal((await post({ ...plan, action: 'start', draftId: first.id })).status, 409);
  assert.equal(tasks().length, 0);
  assert.equal((await post({ ...plan, action: 'start', draftId: second.id, summary: '用户确认的编辑版本。' })).status, 200);
  const opened = await waitFor(fixtureState, 'review');
  assert.equal(opened.plan.summary, '用户确认的编辑版本。');
  assert.equal((await snapshot()).draft, undefined);
  assert.equal(tasks().length, 1);
});

test('automatic acceptance needs an evidence result for every approved criterion in the current plan', async t => {
  const first = { id: 'v1-1', outcome: 'passed', evidence: '已检查窄屏，无横向滚动。' };
  const second = { id: 'v1-2', outcome: 'passed', evidence: '已核对下载地址。' };
  const reports = [[first], [first, { ...second, id: 'v2-2' }], [first, first, second],
    [first, { ...second, evidence: undefined }], [first, second]];
  const fixtureState = await fixture(t, async input => {
    if (input.access !== 'read-only') return { text: '开发已完成。' };
    assert.match(input.prompt, /\[v1-1\] 窄屏无横向滚动/u);
    assert.match(input.prompt, /\[v1-2\] 下载地址保持原样/u);
    return recordReview(input, 'passed', 'passed', reports.shift());
  });
  const { plan, post, action, snapshot, restart } = fixtureState;
  assert.equal((await post({ ...plan, action: 'start', mode: 'automatic', criteria: '窄屏无横向滚动\n下载地址保持原样' })).status, 200);
  const initial = await waitFor(fixtureState, 'acceptance');
  assert.deepEqual(initial.checklist.map(item => item.outcome), ['passed', 'pending']);
  assert.match(initial.waitingReason, /缺少/u);
  await restart();
  for (const expected of [/未知/u, /重复/u, /缺少/u]) {
    const current = (await snapshot()).current;
    assert.equal((await action(current, 'recheck', { evidence: '补全清单并核对编号。' })).status, 200);
    const rechecked = await waitFor(fixtureState, 'acceptance');
    assert.match(rechecked.waitingReason, expected);
  }
  const waiting = (await snapshot()).current;
  assert.equal((await action(waiting, 'recheck', { evidence: '按本版两项条件复核。' })).status, 200);
  for (let attempt = 0; attempt < 300 && !(await snapshot()).history.length; attempt++) await delay(10);
  const [history] = (await snapshot()).history;
  assert.equal(history.automatic, true);
  assert.deepEqual(history.checklist.map(({ id, evidence }) => ({ id, evidence })), [
    { id: first.id, evidence: first.evidence }, { id: second.id, evidence: second.evidence },
  ]);
});
