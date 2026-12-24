import { randomUUID } from 'node:crypto';
import { relative } from 'node:path';
import { WorkerError } from './worker/errors.mjs';

const pending = task => !task?.routerSnapshot && (task?.status === 'queued' || task?.status === 'running');
const open = execution => execution.status === 'active' || execution.status === 'paused';
const sameDirectory = (left, right) => relative(left, right) === '';
const latestPlan = execution => execution.plans.at(-1);
const latestAttempt = execution => execution.attempts.findLast(attempt => attempt.version === latestPlan(execution).version);
const automaticReworkLimit = 1;
export const maxProjectCriteria = 12;

function checklist(plan) {
  return plan.checklist ?? [{ id: `v${plan.version}-1`, label: plan.criteria }];
}

function executionTask(state, attempt) {
  return attempt && state.tasks.get(attempt.taskId);
}

function delivery(task) {
  const result = task?.routerSnapshot ?? task;
  return result?.status === 'completed' && Boolean(result.handoff || result.result?.trim());
}

function progress(state, execution) {
  if (execution.attempts.some(attempt => pending(executionTask(state, attempt)))) return 'running';
  const attempt = latestAttempt(execution);
  if (!attempt) return 'development';
  if (!delivery(executionTask(state, attempt))) return 'retry';
  return attempt.stage === 'development' ? 'review' : 'acceptance';
}

function reviewChecklist(plan, task) {
  const items = checklist(plan);
  const rows = (task?.routerSnapshot ?? task)?.handoff?.projectReview?.criteria ?? [];
  const byId = new Map(rows.map(row => [row.id, row]));
  const valid = byId.size === rows.length && rows.every(row => items.some(item => item.id === row.id));
  return { valid, items: items.map(item => {
    const row = valid ? byId.get(item.id) : undefined;
    return { ...item, outcome: row?.evidence && row.outcome !== 'not_run' ? row.outcome : 'pending', evidence: row?.evidence };
  }) };
}

function reviewDecision(plan, task) {
  const handoff = (task?.routerSnapshot ?? task)?.handoff;
  const review = handoff?.projectReview;
  const { valid, items } = reviewChecklist(plan, task);
  if (review?.outcome === 'blocked') return { reason: review.evidence };
  if (!valid) return { reason: '复核包含未知或重复的验收项，请重新复核。' };
  if (review?.outcome === 'rework' && !handoff.question) {
    const failed = items.filter(item => item.outcome === 'failed');
    if (failed.length) return { action: 'rework', evidence: [review.evidence,
      ...failed.map(item => `${item.label}：${item.evidence}`)].join('\n') };
  }
  if (review?.outcome === 'passed' && !handoff.remaining && !handoff.question
    && items.every(item => item.outcome === 'passed')) {
    return { action: 'accept', evidence: review.evidence, checklist: items };
  }
  const missing = items.filter(item => item.outcome === 'pending').length;
  return { reason: missing ? `有 ${missing} 项验收条件缺少有效证据。` : '复核缺少可用于自动验收的结论，请核对阶段交付。' };
}

function automaticTransition(state, execution, next) {
  if (execution.status !== 'active' || execution.mode !== 'automatic' || execution.automationError) return {};
  next ??= progress(state, execution);
  if (next === 'development' || next === 'review') return { action: next };
  if (next !== 'acceptance') return {};
  const decision = reviewDecision(latestPlan(execution), executionTask(state, latestAttempt(execution)));
  const reworks = execution.attempts.filter(attempt => attempt.version === latestPlan(execution).version && attempt.automaticRework);
  if (decision.action === 'rework' && reworks.length >= automaticReworkLimit) {
    return { reason: '已自动返工一次，请根据复核结果决定下一步。' };
  }
  return decision;
}

export function nextAutomaticProject(state) {
  return state.projectExecutions?.find(execution => {
    const { action, reason } = automaticTransition(state, execution);
    return action || reason && !hasRecordedWait(execution, reason);
  });
}

function hasRecordedWait(execution, reason) {
  const taskId = latestAttempt(execution)?.taskId;
  return execution.events?.some(event => event.kind === 'waiting' && event.taskId === taskId && event.reason === reason);
}

function recordEvent(execution, at, kind, fields = {}) {
  (execution.events ??= []).push({ at, kind, version: latestPlan(execution).version, ...fields });
}

function projectTimeline(execution, plan, attempts, taskById, acceptance) {
  const events = (execution.events ?? []).filter(event => event.version === plan.version);
  if (plan.approvedAt) events.push({ at: plan.approvedAt, kind: plan.version === 1 ? 'start' : 'revise' });
  for (const attempt of attempts) {
    const task = taskById.get(attempt.taskId);
    const result = task?.routerSnapshot ?? task;
    const sourceTaskId = attempt.sourceTaskId ?? task?.sourceEvidence?.taskId;
    if (attempt.approvedAt) events.push({ kind: 'dispatch', at: attempt.approvedAt,
      stage: attempt.stage, taskId: attempt.taskId, sourceTaskId, automatic: attempt.automatic ?? attempt.automaticRework,
      operation: attempt.operation, worker: task?.workerName, title: task?.title, reason: attempt.reason });
    if (result?.updatedAt && ['completed', 'failed', 'cancelled', 'interrupted'].includes(result.status)) {
      events.push({ kind: 'delivery', at: result.updatedAt, stage: attempt.stage, taskId: attempt.taskId,
        title: task.title, worker: task.workerName, outcome: delivery(task) ? 'completed' : result.status === 'completed' ? 'undelivered' : result.status,
        reason: result.error || result.handoff?.projectReview?.evidence || result.handoff?.conclusion || result.result?.trim().slice(0, 300) });
    }
  }
  if (acceptance?.at) events.push({ kind: 'accept', at: acceptance.at, automatic: acceptance.automatic === true,
    taskId: acceptance.taskId, reason: acceptance.evidence });
  return events.sort((left, right) => right.at.localeCompare(left.at));
}

export function projectExecutionDetails(state, conversationId, workspace, id) {
  const execution = workspace && state.projectExecutions?.find(record => record.id === id
    && record.conversationId === conversationId && sameDirectory(record.workspace, workspace));
  if (!execution) throw new WorkerError('找不到这次项目执行。', 404);
  const taskById = new Map(execution.attempts.map(attempt => [attempt.taskId, state.tasks.get(attempt.taskId)]));
  const currentVersion = latestPlan(execution).version;
  return {
    status: execution.status, currentVersion,
    versions: execution.plans.map(plan => {
      const attempts = execution.attempts.filter(attempt => attempt.version === plan.version);
      const last = attempts.at(-1);
      const latest = plan.version === currentVersion;
      const acceptance = latest ? execution.acceptance : undefined;
      const review = last?.stage === 'review' ? taskById.get(last.taskId) : undefined;
      const stages = attempts.map(attempt => {
        const task = taskById.get(attempt.taskId);
        const result = task?.routerSnapshot ?? task;
        const status = result?.status === 'completed' && !delivery(task) ? 'undelivered' : result?.status ?? 'unknown';
        return { stage: attempt.stage, title: task?.title, taskId: task?.id, status, error: result?.error };
      });
      if (!last) stages.push({ stage: 'development', status: 'pending' });
      if (last?.stage !== 'review') stages.push({ stage: 'review', status: 'pending' });
      const blocked = latest && (execution.automationError || automaticTransition(state, { ...execution, status: 'active' }).reason);
      stages.push({ stage: 'acceptance', status: acceptance ? 'completed'
        : latest && open(execution) && delivery(review) ? (blocked ? 'blocked' : 'ready') : 'pending' });
      return { version: plan.version, summary: plan.summary, approvedAt: plan.approvedAt, stages,
        ...(plan.planningTaskId && { planningTaskId: plan.planningTaskId }),
        checklist: acceptance?.checklist ?? reviewChecklist(plan, review).items, acceptanceEvidence: acceptance?.evidence,
        timeline: projectTimeline(execution, plan, attempts, taskById, acceptance) };
    }).reverse(),
  };
}

export function projectExecutionSnapshot(state, conversationId, workspace) {
  if (!workspace) return undefined;
  const records = (state.projectExecutions ?? []).filter(execution => sameDirectory(execution.workspace, workspace));
  const occupied = records.find(execution => open(execution) || progress(state, execution) === 'running');
  const own = records.filter(execution => execution.conversationId === conversationId);
  const history = own.filter(execution => !open(execution)).map(execution => ({
    id: execution.id, status: execution.status, summary: latestPlan(execution).summary,
    version: latestPlan(execution).version, criteria: latestPlan(execution).criteria, mode: execution.mode,
    evidence: execution.acceptance?.evidence, automatic: execution.acceptance?.automatic, checklist: execution.acceptance?.checklist,
    taskId: execution.acceptance?.taskId, updatedAt: execution.updatedAt,
  })).reverse();
  if (occupied && occupied.conversationId !== conversationId) {
    return { owner: occupied.conversationId, history };
  }
  if (!occupied) {
    const pendingDraft = projectDraft(state, conversationId, workspace);
    const draft = pendingDraft && { id: pendingDraft.id, summary: pendingDraft.summary, criteria: pendingDraft.criteria, mode: pendingDraft.mode,
      ...(pendingDraft.planningTaskId && { planningTaskId: pendingDraft.planningTaskId }) };
    return { history, ...(draft && { draft }) };
  }
  const next = progress(state, occupied);
  const attempt = latestAttempt(occupied);
  const automation = automaticTransition(state, occupied, next);
  const showAutomaticPreview = open(occupied) && (occupied.status === 'paused' || occupied.mode === 'stepwise');
  const { action, reason } = showAutomaticPreview
    ? automaticTransition(state, { ...occupied, status: 'active', mode: 'automatic', automationError: undefined }, next) : {};
  return {
    current: {
      id: occupied.id, revision: occupied.revision, mode: occupied.mode, status: occupied.status,
      plan: structuredClone(latestPlan(occupied)), next,
      checklist: reviewChecklist(latestPlan(occupied), attempt?.stage === 'review' ? executionTask(state, attempt) : undefined).items,
      ...(automation.action && { automaticNext: automation.action }),
      ...(automation.reason && { waitingReason: automation.reason }),
      ...(showAutomaticPreview && { automaticPreview: { action, reason } }),
      ...(occupied.automationError && { automationError: occupied.automationError }),
      taskId: occupied.attempts.findLast(attempt => pending(executionTask(state, attempt)))?.taskId ?? latestAttempt(occupied)?.taskId,
    },
    history,
  };
}

function text(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
    throw new WorkerError(`${label}须为 1 至 ${max} 个字符。`);
  }
  return value.trim();
}

const projectDraft = (state, conversationId, workspace) => state.projectDrafts?.find(record =>
  record.conversationId === conversationId && sameDirectory(record.workspace, workspace));

export function prepareProjectDraft(state, { conversationId, workspace, requestId, input, planningTaskId }) {
  const { owner, current } = projectExecutionSnapshot(state, conversationId, workspace);
  if (owner || current) throw new WorkerError('该工作区已有项目在推进，请在原项目推进面板处理。', 409);
  const existing = projectDraft(state, conversationId, workspace);
  if (existing?.requestId === requestId) return;
  const plan = makePlan(input, 1);
  state.projectDrafts = (state.projectDrafts ?? []).filter(record => record !== existing);
  state.projectDrafts.push({ id: randomUUID(), conversationId, workspace, requestId, mode: 'automatic',
    summary: plan.summary, criteria: plan.criteria, ...(planningTaskId && { planningTaskId }) });
}

function makePlan(input, version, now) {
  const labels = text(input.criteria, '验收条件', 4000).split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
  if (labels.length > maxProjectCriteria) throw new WorkerError(`每版方案最多填写 ${maxProjectCriteria} 条验收条件。`);
  if (new Set(labels).size !== labels.length) throw new WorkerError('请合并重复的验收条件。');
  return {
    version, summary: text(input.summary, '实施方案', 6000), criteria: labels.join('\n'),
    checklist: labels.map((label, index) => ({ id: `v${version}-${index + 1}`, label })),
    approvedAt: now, developmentAccess: 'workspace-write', reviewAccess: 'read-only',
  };
}

async function dispatchStage(state, execution, dispatch, stage, now, { sourceTaskId, notes, reason = notes, operation, automatic = false } = {}) {
  const automaticRework = automatic && operation === 'rework';
  const plan = latestPlan(execution);
  const workerId = stage === 'development' ? plan.developerId : plan.reviewerId;
  const access = stage === 'development' ? plan.developmentAccess : plan.reviewAccess;
  const attempts = execution.attempts.filter(attempt => attempt.version === plan.version);
  const projectStaffing = workerId ? undefined : {
    stage, focus: stage === 'development' ? plan.summary : plan.criteria,
    preferredId: executionTask(state, attempts.findLast(attempt => attempt.stage === stage))?.workerId,
    excludedIds: attempts.filter(attempt => attempt.stage !== stage)
      .map(attempt => executionTask(state, attempt)?.workerId).filter(Boolean),
  };
  const purpose = stage === 'development'
    ? '在已授权的工作区内按方案实施。交付时列出实际改动、验证证据和仍需用户执行的测试。'
    : '以只读权限独立核对当前产物。按验收条件逐项说明通过、需返工或缺少证据，并给出核对依据。';
  const title = stage === 'review' ? '项目质量复核' : sourceTaskId ? '项目开发返工' : '项目开发';
  const submissionId = `project-${execution.id}-${execution.attempts.length + 1}`;
  const prompt = [
    purpose, `已确认方案（第 ${plan.version} 版）\n${plan.summary}`,
    ['验收条件', ...checklist(plan).map(item => `[${item.id}] ${item.label}`)].join('\n'),
    stage === 'review' &&
      '复核结束前调用 mcp__workpai_handoff__submit。在 projectReview.criteria 中逐项填写原样验收 ID、结果和实际证据。未核验的条目标为 not_run。命令测试只有拿到实际结果才可判为 passed，证据注明命令及退出状态。所有条目通过才提交整体 passed，可在本版方案内修复的问题提交 rework，缺证据或需人工决定时提交 blocked。',
    notes && `${automaticRework ? '复核结论，仅在已确认方案和权限范围内修复' : '用户确认的补充说明'}\n${notes}`,
  ].filter(Boolean).join('\n\n');
  const task = await dispatch({ workerId, projectStaffing, access, submissionId, prompt, title, sourceTaskId,
    projectReview: stage === 'review' }, execution.id);
  execution.attempts.push({ stage, version: plan.version, submissionId, taskId: task.id, approvedAt: now,
    automatic, operation, sourceTaskId, reason,
    ...(automaticRework && { automaticRework: true }) });
  return { task };
}

function accept(execution, task, evidence, now, verifiedChecklist) {
  execution.acceptance = { evidence, at: now, taskId: task.id,
    ...(verifiedChecklist && { automatic: true, checklist: verifiedChecklist }) };
  execution.status = 'accepted';
}

export async function advanceAutomaticProject(state, execution, dispatch, isArchived) {
  const transition = automaticTransition(state, execution);
  const now = new Date().toISOString();
  const task = executionTask(state, latestAttempt(execution));
  if (!transition.action) {
    if (transition.reason && !hasRecordedWait(execution, transition.reason)) {
      recordEvent(execution, now, 'waiting', { automatic: true, taskId: task?.id, reason: transition.reason });
    }
    return {};
  }
  let result = {};
  try {
    if (isArchived(execution.conversationId)) throw new WorkerError('请先恢复归档会话再推进项目。', 409);
    if (transition.action === 'accept') accept(execution, task, transition.evidence, now, transition.checklist);
    else if (transition.action === 'review') result = await dispatchStage(state, execution, dispatch, 'review', now, {
      sourceTaskId: task.id, automatic: true, reason: '开发已交付，按已确认的验收条件安排独立复核。',
    });
    else if (transition.action === 'rework') result = await dispatchStage(state, execution, dispatch, 'development', now, {
      sourceTaskId: task.id, notes: transition.evidence.slice(0, 3000), operation: 'rework', automatic: true,
    });
    else result = await dispatchStage(state, execution, dispatch, 'development', now, {
      automatic: true, reason: '按已确认的方案派发开发。',
    });
  } catch (error) {
    execution.automationError = error instanceof WorkerError ? error.message : '无法继续自动推进，请检查项目和模型设置后重试。';
    recordEvent(execution, now, 'automation-error', { automatic: true, taskId: task?.id, reason: execution.automationError });
  }
  execution.revision++;
  execution.updatedAt = now;
  return result;
}

export async function applyProjectAction(state, { conversationId, workspace, input, dispatch }) {
  const now = new Date().toISOString();
  state.projectExecutions ??= [];
  const snapshot = projectExecutionSnapshot(state, conversationId, workspace);
  const { action } = input;
  if (action === 'start') {
    if (snapshot.current || snapshot.owner) throw new WorkerError('同一工作目录已有进行中的项目执行。', 409);
    const mode = input.mode === undefined ? 'stepwise' : input.mode;
    if (!['stepwise', 'automatic'].includes(mode)) throw new WorkerError('请选择项目推进方式。');
    if (input.draftId !== undefined && input.draftId !== snapshot.draft?.id) {
      throw new WorkerError('开工草稿已更新，请重新打开后确认。', 409);
    }
    const execution = {
      id: randomUUID(), conversationId, workspace, mode, revision: 1, status: 'active',
      plans: [makePlan(input, 1, now)], attempts: [], updatedAt: now,
    };
    if (input.draftId && snapshot.draft?.planningTaskId) execution.plans[0].planningTaskId = snapshot.draft.planningTaskId;
    const result = await dispatchStage(state, execution, dispatch, 'development', now);
    state.projectExecutions.push(execution);
    if (snapshot.draft) state.projectDrafts = state.projectDrafts.filter(record => record.id !== snapshot.draft.id);
    return result;
  }

  const execution = state.projectExecutions.find(record => record.id === input.id && record.conversationId === conversationId
    && sameDirectory(record.workspace, workspace));
  if (!execution || !open(execution) || execution.revision !== input.revision) {
    throw new WorkerError('项目进度已更新，请查看当前阶段后再操作。', 409);
  }
  const next = progress(state, execution);
  const attempt = latestAttempt(execution);
  const task = executionTask(state, attempt);
  let result = {};
  const switchingToAutomatic = action === 'set-mode' && input.mode === 'automatic' && execution.status === 'active';
  const resumingAutomatically = action === 'resume' && execution.mode === 'automatic' && input.next !== undefined;
  if ((switchingToAutomatic || resumingAutomatically) && input.next !== next) {
    throw new WorkerError('阶段已更新，请重新打开窗口确认接下来要执行的步骤。', 409);
  }
  if (action === 'pause' && execution.status === 'active') {
    execution.status = 'paused';
    recordEvent(execution, now, action);
  } else if (action === 'resume' && execution.status === 'paused') {
    execution.status = 'active';
    recordEvent(execution, now, action, { mode: execution.mode });
  } else if (action === 'set-mode') {
    if (!['stepwise', 'automatic'].includes(input.mode)) throw new WorkerError('请选择项目推进方式。');
    if (execution.mode === input.mode) return result;
    execution.mode = input.mode;
    recordEvent(execution, now, action, { mode: execution.mode });
  } else if (action === 'end' || action === 'revise') {
    if (action === 'end') {
      execution.status = 'ended';
      recordEvent(execution, now, action);
    }
    else execution.plans.push(makePlan(input, latestPlan(execution).version + 1, now));
    result = { cancel: execution.attempts.map(attempt => executionTask(state, attempt)).filter(pending) };
  } else if (execution.status === 'active') {
    if (action === 'retry-automation' && execution.automationError) {
      recordEvent(execution, now, action, { reason: execution.automationError });
      delete execution.automationError;
    } else if (action === 'develop' && next === 'development') {
      result = await dispatchStage(state, execution, dispatch, 'development', now);
    } else if (action === 'review' && next === 'review') {
      result = await dispatchStage(state, execution, dispatch, 'review', now, { sourceTaskId: task.id });
    } else if (action === 'retry' && next === 'retry') {
      const previousDevelopment = execution.attempts.findLast(row => row.version === attempt.version && row.stage === 'development');
      result = await dispatchStage(state, execution, dispatch, attempt.stage, now, {
        sourceTaskId: attempt.stage === 'review' ? previousDevelopment.taskId : undefined,
        notes: text(input.evidence, '重跑说明', 3000), operation: action,
      });
    } else if (action === 'recheck' && next === 'acceptance' && execution.mode === 'automatic') {
      const development = execution.attempts.findLast(row => row.version === attempt.version && row.stage === 'development');
      result = await dispatchStage(state, execution, dispatch, 'review', now, {
        sourceTaskId: development.taskId, notes: text(input.evidence, '复核补充说明', 3000), operation: action,
      });
    } else if (action === 'rework' && next === 'acceptance') {
      result = await dispatchStage(state, execution, dispatch, 'development', now, {
        sourceTaskId: task.id, notes: text(input.evidence, '返工说明', 3000), operation: action,
      });
    } else if (action === 'accept' && next === 'acceptance') {
      accept(execution, task, text(input.evidence, '验收证据', 3000), now);
    } else {
      throw new WorkerError('当前阶段无法执行这项操作。', 409);
    }
  } else {
    throw new WorkerError('项目已暂停，请先继续。', 409);
  }
  delete execution.automationError;
  execution.revision++;
  execution.updatedAt = now;
  return result;
}
