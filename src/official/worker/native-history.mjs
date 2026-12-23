import { AssistantStreamAccumulator, createToolResultMessage } from '@deepseek-ai/dsh-llm';
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { parseSpeechTags, SpeechTagParser } from 'voice/call-text';
import { anySearchTool } from './anysearch.mjs';
import { aihotTool } from './aihot.mjs';
import { workerSubagentEvent, workerSubagentTool } from './native-progress.mjs';
import { displayToolName } from './transcript.mjs';
import { recordTrajectoryTiming } from './native-trajectory.mjs';
import { appendFileChanges } from '../file-changes.mjs';

const activeStatuses = new Set(['queued', 'starting', 'running']);
const appendSurface = { surfaceOp: 'append' };
const billedFields = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'];
const usageFields = [...billedFields, 'reasoningTokens'];
const assistantFields = [['reasoning', 'reasoningPartial'], ['text', 'partial']];
const toolNames = {
  Read: 'read', Write: 'write', Edit: 'edit', MultiEdit: 'edit', Glob: 'glob', Grep: 'grep', [anySearchTool]: 'AnySearch', [aihotTool]: 'AIHOT',
};
const fileTools = new Set(['read', 'write', 'edit']);
const checklistTools = new Set(['TodoWrite', 'TaskCreate', 'TaskUpdate']);

function scopedId(sessionId, id) {
  return id && JSON.stringify([sessionId, id]);
}

function nativeTodos(items) {
  const counts = new Map();
  for (const { content } of items) counts.set(content, (counts.get(content) ?? 0) + 1);
  // DSH's todo panel and history use the title to identify an item.
  return items.map(({ id, content, status }) => ({
    content: counts.get(content) > 1 ? `${content}（${id}）` : content,
    status,
  }));
}

function turnEnd(task) {
  switch (task?.status) {
    case 'cancelled': return { kind: 'aborted', reason: { kind: 'user' } };
    case 'interrupted': return { kind: 'interrupted' };
    case 'failed': return {
      kind: 'error', error: { code: task.errorCode ?? 'UNKNOWN', message: task.error || '任务执行失败。' },
    };
    default: return { kind: 'completed' };
  }
}

function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function tokenSample(usage) {
  const input = count(usage?.inputTokens);
  const output = count(usage?.outputTokens);
  if (input === undefined || output === undefined) return undefined;
  const cacheReadTokens = count(usage.cacheReadTokens);
  const cacheWriteTokens = count(usage.cacheWriteTokens);
  const reasoningTokens = count(usage.reasoningTokens);
  const cached = (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0);
  if (cached > input) return undefined;
  return withTotal({
    inputTokens: input - cached, outputTokens: output,
    ...(cacheReadTokens !== undefined && { cacheReadTokens }),
    ...(cacheWriteTokens !== undefined && { cacheWriteTokens }),
    ...(reasoningTokens !== undefined && reasoningTokens <= output && { reasoningTokens }),
  });
}

function withTotal(usage) {
  const totalTokens = count(billedFields.reduce((total, key) => total + (usage[key] ?? 0), 0));
  return {
    ...usage,
    ...(totalTokens !== undefined && { totalTokens }),
  };
}

function addUsage(previous, sample) {
  return Object.fromEntries(usageFields.map(key => [key, (previous?.[key] ?? 0) + (sample[key] ?? 0)]));
}

function unrecordedUsage(sample, recorded) {
  if (!sample || !recorded) return sample;
  const delta = Object.fromEntries(billedFields.map(key => [key, (sample[key] ?? 0) - recorded[key]]));
  // A stale or inconsistent aggregate is not extra accounting.
  if (billedFields.some(key => delta[key] < 0)) return undefined;
  for (const key of ['cacheReadTokens', 'cacheWriteTokens']) if (sample[key] === undefined) delete delta[key];
  if (sample.reasoningTokens !== undefined) {
    const reasoning = sample.reasoningTokens - recorded.reasoningTokens;
    if (reasoning >= 0 && reasoning <= delta.outputTokens) delta.reasoningTokens = reasoning;
  }
  return withTotal(delta);
}

function hasTokens(sample) {
  return sample && billedFields.some(key => sample[key] > 0);
}

function sameAssistant(id, candidate) {
  return candidate && (id === candidate || id.startsWith(`assistant:${candidate}:`));
}

function assistantKeys(id) {
  const end = id.lastIndexOf(':');
  return id.startsWith('assistant:') && end >= 'assistant:'.length ? [id, id.slice('assistant:'.length, end)] : [id];
}

function textBlock(text) {
  return { type: 'text', text };
}

function isPartial(row) {
  return row?.partial === true || row?.reasoningPartial === true;
}

function userMessage(row) {
  const rpcId = row.id.startsWith('user:') ? row.id.slice(5) : undefined;
  const submittedAt = Date.parse(row.submittedAt ?? row.at);
  const content = [textBlock(row.text)];
  for (const attachment of row.imageAttachments ?? []) content.push({ type: 'image', attachment });
  for (const attachment of row.fileAttachments ?? []) content.push({ type: 'file', attachment });
  return {
    id: row.id, role: 'user', content,
    source: { kind: 'user', ...(rpcId && { rpcId }), ...(Number.isFinite(submittedAt) && { workPaiTime: submittedAt }) },
  };
}

function rowTime(row) {
  const time = Date.parse(row.at);
  return Number.isSafeInteger(time) ? time : Date.now();
}

function fileKey(path, cwd) {
  if (typeof path !== 'string' || !path) return undefined;
  const candidate = cwd ? relative(cwd, resolve(cwd, path)) : path;
  const normalized = candidate === '..' || candidate.startsWith(`..${sep}`) || isAbsolute(candidate)
    ? path.replaceAll('\\', '/').replace(/^\.\//u, '')
    : candidate.split(sep).join('/').replace(/^\.\//u, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function omitPresentedFileChanges(changes, presentedFiles, cwd) {
  const changedFiles = changes?.summary?.files;
  if (!Array.isArray(changedFiles) || !Array.isArray(presentedFiles) || !presentedFiles.length) return changes;
  const delivered = new Set(presentedFiles.map(file => fileKey(file.path, cwd)).filter(Boolean));
  if (!delivered.size) return changes;
  const kept = changedFiles.map((file, index) => ({ file, index }))
    .filter(({ file }) => !delivered.has(fileKey(file.path, cwd)));
  if (kept.length === changedFiles.length) return changes;
  if (kept.length === 0) return undefined;
  const files = kept.map(({ file }) => file);
  return {
    ...changes,
    summary: {
      ...changes.summary,
      files,
      total: files.length,
      added: files.reduce((sum, file) => sum + (Number.isSafeInteger(file.added) ? file.added : 0), 0),
      deleted: files.reduce((sum, file) => sum + (Number.isSafeInteger(file.deleted) ? file.deleted : 0), 0),
    },
    ...(Array.isArray(changes.diffs) && { diffs: kept.map(({ index }) => changes.diffs[index]) }),
  };
}

/** Materialize the Worker-owned transcript in an attached DSH Session for the official Chat view. */
export function createNativeWorkerHistory({ session, publishAssistantStream, model, initialTurn = 0, initialUsage, initialUsageStep = 0,
  projectQueue = false }) {
  const seen = new Set();
  const runningCommands = new Set();
  const pendingTools = new Map();
  const pendingSubagents = new Map();
  const taskTurns = new Map();
  const inputTurns = new Map();
  const replyTurns = new Map();
  let turn = initialTurn;
  let current;
  let attempt;
  let revision = 0;
  let recordedUsage = tokenSample(initialUsage);
  let supplementalUsageStep = initialUsageStep;
  let metricsByInput = new Map();
  let metricsByAssistant = new Map();
  let activeRequestsByAssistant = new Map();
  let progressRows = new Map();
  let progressAgents = new Map();
  let delegationCalls = new Map();
  let currentTodos = '[]';
  const turnQueue = [];
  const stepQueue = [];
  let closed = false;

  function emit(frame) {
    publishAssistantStream?.({ ...frame, revision: ++revision });
  }

  function openTurn(row) {
    if (!current) {
      session.append('turn/start', { turn: ++turn });
      currentTodos = '[]';
      current = { at: row.at, turn, step: 0, inputIds: new Set(), taskAnchors: [], checklists: new Map() };
    }
  }

  function openStep(row) {
    openTurn(row);
    if (current.location) return current.location;
    const location = { turn, step: ++current.step };
    session.append('step/start', location);
    current.location = location;
    current.stepHasTool = false;
    return location;
  }

  function push(chunk, time = Date.now()) {
    const frame = attempt.stream.push({ time, chunk });
    if (attempt.live) emit({
      type: 'chunk', attemptId: attempt.attemptId, index: attempt.index++, ...frame,
    });
  }

  function updateAssistant(row, live, route) {
    if (attempt?.id !== row.id) {
      if (attempt) closeStep();
      const location = openStep(row);
      const attemptId = `${session.id}:worker:${location.turn}:${location.step}`;
      const sourceModel = route ?? (typeof model === 'function' ? model() : model);
      attempt = {
        id: row.id, attemptId, live, location, index: 0, blocks: new Map(), calls: new Map(), row,
        model: { provider: sourceModel?.provider ?? 'claude', model: sourceModel?.model ?? 'claude' },
        stream: new AssistantStreamAccumulator(),
      };
      if (live) emit({ type: 'start', attemptId, ...location });
    }
    const previous = attempt.row;
    const next = { ...row };
    for (const [type, partialField] of assistantFields) {
      const text = row[type];
      if (!text || (previous[type] && !previous[partialField] && row[partialField])) {
        next[type] = previous[type];
        next[partialField] = previous[partialField];
        continue;
      }
      let block = attempt.blocks.get(type);
      if (!block) {
        block = { index: attempt.blocks.size, text: '' };
        attempt.blocks.set(type, block);
        push({ type: 'block-start', index: block.index, blockType: type }, rowTime(row));
      }
      if (!text.startsWith(block.text) || text === block.text) continue;
      let delta = text.slice(block.text.length);
      if (type === 'text') {
        block.parser ??= new SpeechTagParser();
        delta = block.parser.push(delta).text;
        if (!row.partial) delta += block.parser.finish().text;
      }
      if (delta) push({ type: `${type}-delta`, index: block.index, text: delta }, attempt.live ? Date.now() : rowTime(row));
      block.text = text;
    }
    attempt.row = next;
  }

  function currentMetric() {
    for (const id of current?.inputIds ?? []) {
      const metric = metricsByInput.get(id);
      if (metric) return metric;
    }
    return undefined;
  }

  function requestForAssistant(row, metric, keys = assistantKeys(row.id)) {
    return metric?.requests?.find(item => sameAssistant(row.id, item.assistantId))
      ?? keys.map(key => activeRequestsByAssistant.get(key)).find(Boolean);
  }

  function usageForAssistant(row) {
    if (isPartial(row)) return undefined;
    const keys = assistantKeys(row.id);
    const metric = keys.map(key => metricsByAssistant.get(key)).find(Boolean) ?? currentMetric();
    const sample = metric?.usage?.complete === true ? tokenSample(metric.usage) : undefined;
    if (sample && (sameAssistant(row.id, metric.assistantId)
      || (!metric.assistantId && current.step === 1 && current.finalizing))) {
      return unrecordedUsage(sample, current.usage);
    }
    if (!sample && current.finalizing) return undefined;
    const request = requestForAssistant(row, metric, keys);
    if (request?.usage?.complete !== true) return undefined;
    const requestSample = tokenSample(request.usage);
    if (!sample) return requestSample;
    const rest = unrecordedUsage(sample, current.usage);
    return requestSample && rest && billedFields.every(key => (requestSample[key] ?? 0) <= (rest[key] ?? 0))
      ? requestSample : undefined;
  }

  function settleAssistant() {
    if (!attempt) return;
    const { id, attemptId, live, location, row, stream } = attempt;
    // A corrected or final snapshot can replace a rendered prefix at settlement.
    const content = [];
    for (const [type, { index }] of attempt.blocks) {
      const block = { type, text: type === 'text' ? parseSpeechTags(row.text).text : row[type] };
      push({ type: 'block-end', index, block });
      content.push(block);
    }
    const images = !isPartial(row) && !attempt.calls.size ? row.imageAttachments ?? [] : [];
    for (const block of [...attempt.calls.values(), ...images.map(attachment => ({ type: 'image', attachment }))]) {
      const index = content.length;
      push({ type: 'block-start', index, blockType: block.type });
      push({ type: 'block-end', index, block });
      content.push(block);
    }
    const usage = usageForAssistant(row);
    // Both official token meters can read the durable stream's usage sample.
    // Leaving the envelope's optional usage unset keeps projection delays
    // from appearing as model decode time in the stock performance stats.
    if (usage) push({ type: 'usage', usage });
    const interrupted = isPartial(row) || row.reasoningInterrupted === true;
    const reason = interrupted
      ? { kind: 'aborted', failure: { code: 'ABORTED', message: '回复已中断。' } }
      : { kind: attempt.calls.size ? 'tool-calls' : 'stop' };
    push({ type: 'finish', reason });
    const event = session.append('assistant/message', {
      ...location, stream: [...stream.snapshot()],
      message: { id, role: 'assistant', source: { kind: 'model', ...attempt.model }, content },
      ...(interrupted && { interrupted: true }),
    }, appendSurface);
    const metric = assistantKeys(row.id).map(key => metricsByAssistant.get(key)).find(Boolean) ?? currentMetric();
    const request = requestForAssistant(row, metric);
    if (request) recordTrajectoryTiming(session, event, request.startedAt, request.finishedAt, request.firstOutputAt);
    // DSH renders one footer for the last text reply, even after several steering steps.
    if (content.some(block => block.type === 'text' && block.text.trim())) {
      const settledAt = sameAssistant(id, metric?.assistantId) ? metric.settledAt : undefined;
      current.replyTime = Date.parse(request?.finishedAt ?? settledAt ?? row.at);
    }
    if (!interrupted && row.text) {
      current.lastReply = { step: location.step, seq: event.seq, messageId: id };
      replyTurns.set(row.id, { ...current.lastReply, turn: location.turn });
      if (sameAssistant(id, currentMetric()?.assistantId)) current.finalReply = current.lastReply;
    }
    if (live) emit({
      type: 'end', attemptId, index: attempt.index,
      outcome: { kind: 'committed', eventType: event.type, seq: event.seq },
    });
    if (usage) {
      current.usage = addUsage(current.usage, usage);
      recordedUsage = addUsage(recordedUsage, usage);
    }
    seen.add(id);
    attempt = undefined;
  }

  function closeStep() {
    if (!current?.location) return;
    settleAssistant();
    session.append('step/end', current.location);
    current.location = undefined;
  }

  function closeTurn(task) {
    if (!current) return;
    current.finalizing = true;
    showOwnedProgress();
    for (const [id, tool] of pendingSubagents) {
      if (tool.location.turn === current.turn) settleSubagent(id, tool);
    }
    for (const row of current.checklists.values()) recordChecklist(row);
    closeStep();
    const reply = current.finalReply ?? current.lastReply;
    if (reply) {
      for (const anchor of current.taskAnchors) anchor.reply = reply;
    }
    const metric = currentMetric();
    const files = metric?.presentedFiles;
    appendFileChanges(session, current.turn,
      omitPresentedFileChanges(metric?.fileChanges, files, session.header.cwd));
    if (files?.length) session.append('deliverables/presented', {
      turn: current.turn, callId: `workpai:${current.turn}`, files,
    });
    session.append('turn/end', {
      turn: current.turn, reason: turnEnd(current.turnOutcome ?? task),
      ...(Number.isFinite(current.replyTime) && { workPaiReplyTime: current.replyTime }),
    });
    current = undefined;
  }

  function updateCommand(row) {
    const commandId = row.id;
    if (!runningCommands.has(commandId)) {
      closeTurn();
      session.append('command/run', { commandId, name: row.name, source: { kind: 'user' } });
      runningCommands.add(commandId);
    }
    if (activeStatuses.has(row.status)) return;
    const seconds = Math.max(0, Math.round((Date.parse(row.finishedAt) - rowTime(row)) / 1000));
    const elapsed = Number.isFinite(seconds) ? ` 用时 ${seconds} 秒。` : '';
    const complete = row.status === 'completed';
    const outcome = complete ? '会话已压缩。' : row.error || (row.status === 'cancelled' ? '已取消压缩。' : '会话压缩已中断。');
    session.append('command/done', { commandId, kind: complete ? 'success' : 'error', text: `${outcome}${elapsed}` });
    runningCommands.delete(commandId);
    seen.add(commandId);
  }

  function admitInput(row, sameTurn = false) {
    if (!sameTurn) closeTurn();
    openStep(row);
    current.inputIds.add(row.id);
    if (row.turnOutcome) current.turnOutcome = row.turnOutcome;
    seen.add(row.id);
    // Resume owns a step and its usage, but has no user message or bubble.
    if (row.type === 'resume') return;
    const event = session.append('user/message', userMessage(row), appendSurface);
    const anchor = { turn: current.turn, seq: event.seq, messageId: event.data.id };
    inputTurns.set(row.id, anchor);
    if (row.taskId) taskTurns.set(row.taskId, anchor);
    current.taskAnchors.push(anchor);
  }

  function discardUnadmitted(row) {
    const target = 'next-turn';
    // A cancelled inbox receipt retires the composer echo without inventing
    // an input accepted by Claude. The batch leaves no editable queue row.
    session.append([
      ['agent/inbox/spliced', { target, start: 0, inserted: [userMessage(row)] }],
      ['agent/inbox/spliced', { target, start: 0, inserted: [], removedCount: 1, outcome: 'canceled' }],
    ]);
    seen.add(row.id);
  }

  function syncQueue(entries) {
    const nextTurn = [];
    const nextStep = [];
    const state = new Map();
    for (const row of entries) {
      if (row.type !== 'user') continue;
      state.set(row.id, row.state);
      if (row.state !== 'queued') continue;
      if (row.steered) nextStep.push(userMessage(row));
      else if (row.queuedBehindWork !== false) nextTurn.push(userMessage(row));
    }
    syncInbox('next-turn', turnQueue, nextTurn, state);
    syncInbox('next-step', stepQueue, nextStep, state);
  }

  function syncInbox(target, queue, pending, state) {
    const pendingIds = new Set(pending.map(row => row.id));
    for (let index = queue.length - 1; index >= 0; index--) {
      const row = queue[index];
      if (pendingIds.has(row.id)) continue;
      const cancelled = state.get(row.id) === 'not-delivered';
      session.append('agent/inbox/spliced', { target, start: index, removedCount: 1, inserted: [],
        ...(cancelled && { outcome: 'canceled' }) });
      if (cancelled) seen.add(row.id);
      queue.splice(index, 1);
    }
    for (const [index, row] of pending.entries()) {
      if (JSON.stringify(row) === JSON.stringify(queue[index])) continue;
      const replacing = row.id === queue[index]?.id;
      session.append('agent/inbox/spliced', { target, start: index, ...(replacing && { removedCount: 1 }), inserted: [row] });
      queue.splice(index, replacing ? 1 : 0, row);
    }
  }

  function registerTool(row, name, args, live, assistantId, parent) {
    if (!parent && assistantId && !seen.has(assistantId) && attempt?.id !== assistantId) {
      updateAssistant({ id: assistantId, at: row.at }, live);
    }
    const location = parent?.location ?? openStep(row);
    const argumentsJson = JSON.stringify(args);
    const child = parent && { rootCallId: parent.id, parentCallId: parent.id, subCallId: row.id, name, arguments: args };
    if (child) session.append('tool/ptc-dispatch-start', child);
    else {
      current.stepHasTool = true;
      session.append('tool/call', { ...location, callId: row.id, name, arguments: argumentsJson });
      if (attempt?.id === assistantId && attempt?.location === location) attempt.calls.set(row.id,
        { type: 'tool-call', name, id: row.id, arguments: argumentsJson });
    }
    return { location, ...(child && { child }) };
  }

  function recordedToolTiming(row) {
    const finishedAt = Date.parse(row.finishedAt);
    const startedAt = Number.isFinite(row.durationMs) && row.durationMs >= 0 ? finishedAt - row.durationMs : Date.parse(row.at);
    return Number.isFinite(startedAt) && finishedAt >= startedAt ? { workPaiTiming: { startedAt, finishedAt } } : undefined;
  }

  function settleTool(tool, row) {
    const failed = row.state === 'failed';
    const interrupted = row.state === 'interrupted';
    const answers = tool.questions && row.answers?.map((answer, index) => ({ ...answer, id: String(index) }));
    const result = answers && !failed && !interrupted ? JSON.stringify({ answers }) : row.text;
    const content = result ? [textBlock(result)] : [];
    const images = row.resultImages ?? (row.resultImage ? [row.resultImage] : []);
    for (const attachment of images) content.push({ type: 'image', attachment });
    const isError = failed || interrupted;
    const error = tool.questions && failed && row.questionStatus === 'cancelled'
      ? { name: 'UserQuestionError', code: 'ASK_CANCELLED' }
      : interrupted ? { name: 'Interrupted', code: tool.questions ? 'ASK_ABORTED' : 'ABORTED', reason: '工具调用已中断。' } : undefined;
    const meta = { ...recordedToolTiming(row), ...(row.resultImagesOnlySaved && { workPaiImagesOnlySaved: true }),
      ...(answers && { workPaiQuestionInProcess: true }) };
    const outcome = { ...(error && { error }), ...(Object.keys(meta).length && { meta }) };
    if (tool.child) session.append('tool/ptc-dispatch', { ...tool.child, ...outcome, isError, content });
    else session.append('tool/result', {
      ...tool.location, ...outcome, message: createToolResultMessage({ callId: row.id, isError, content }),
    }, appendSurface);
    pendingTools.delete(row.id);
    seen.add(row.id);
  }

  function updateTool(row, live, parent) {
    // AskUserQuestion has no live activity hook. The transcript marks a call
    // without its result as interrupted even while Claude is still waiting.
    if (live && row.tool === 'AskUserQuestion' && row.state === 'interrupted' && !row.finishedAt) {
      row = { ...row, state: 'running' };
    }
    let tool = pendingTools.get(row.id);
    if (!tool) {
      const questions = projectQueue && row.tool === 'AskUserQuestion' && row.questions?.length
        ? row.questions.map(({ multiSelect, ...question }, index) => ({ ...question, id: String(index), multi_select: multiSelect === true }))
        : undefined;
      const name = row.planMarkdown ? 'exit_plan_mode'
        : questions ? 'ask_user_question'
          : Object.hasOwn(toolNames, row.tool) ? toolNames[row.tool] : displayToolName(row.tool || 'tool');
      const targetKey = row.tool === anySearchTool ? 'query' : fileTools.has(name) ? 'file_path' : 'path';
      const args = row.planMarkdown ? { plan: row.planMarkdown }
        : questions ? { questions } : { ...row.displayArgs, ...(row.target && { [targetKey]: row.target }) };
      tool = { ...registerTool(row, name, args, live, row.assistantId, parent), row, questions };
      pendingTools.set(row.id, tool);
    }
    tool.row = row;
    // The SDK can report completion before its transcript includes the displayable result.
    if (row.state !== 'running' && (!live || row.text || row.resultImages?.length || row.resultImage || row.state === 'interrupted')) settleTool(tool, row);
  }

  function updateSubagent(row, agents) {
    let tool = pendingSubagents.get(row.id);
    if (!tool) {
      const delegation = delegationCalls.get(scopedId(row.sessionId, row.toolUseId));
      const assistantId = row.parentId ? undefined : delegation?.assistantId;
      tool = registerTool(row, workerSubagentTool, row.label ? { description: row.label } : {}, false, assistantId);
      pendingSubagents.set(row.id, tool);
    }
    const parent = agents.get(scopedId(row.sessionId, row.parentId));
    const progress = { state: row.state, at: row.at };
    for (const key of ['label', 'agentType', 'toolCount', 'durationMs', 'summary', 'finishedAt',
      'phase', 'phaseSince', 'lastActivityAt', 'toolTarget', 'toolState', 'retryAttempt', 'retryLimit']) {
      if (row[key] !== undefined) progress[key] = row[key];
    }
    for (const key of ['activeTool', 'lastTool']) {
      if (typeof row[key] === 'string') progress[key] = displayToolName(row[key]);
    }
    if (parent) progress.parentLabel = parent.label ?? parent.agentType ?? '子 Agent';
    const serialized = JSON.stringify(progress);
    if (tool.serialized === serialized) return;
    Object.assign(tool, { progress, serialized });
    appendPluginRecord(session, workerSubagentEvent, { callId: row.id, progress });
  }

  function settleSubagent(callId, { location, progress }) {
    const result = progress.state === 'running'
      ? { ...progress, state: 'interrupted' } : progress;
    session.append('tool/result', {
      ...location,
      message: createToolResultMessage({ callId, isError: result.state !== 'completed',
        content: result.summary ? [textBlock(result.summary)] : [] }),
      meta: { ...result, ...recordedToolTiming(result) },
    }, appendSurface);
    appendPluginRecord(session, workerSubagentEvent, { callId, progress: null });
    pendingSubagents.delete(callId);
    seen.add(callId);
  }

  function writeTodos(todos) {
    const serialized = JSON.stringify(todos);
    if (serialized === currentTodos) return;
    session.append('todo/write', { todos });
    currentTodos = serialized;
  }

  function recordChecklist(row) {
    const location = openStep(row);
    const todos = nativeTodos(row.items);
    session.append('tool/call', { ...location, callId: row.id, name: 'todo_write', arguments: JSON.stringify({ todos }) });
    writeTodos(todos);
    session.append('tool/result', {
      ...location, message: createToolResultMessage({ callId: row.id, isError: false, content: [] }),
    }, appendSurface);
    current.checklists.delete(row.id);
    seen.add(row.id);
  }

  function updateChecklist(row, live) {
    openTurn(row);
    if (!live) recordChecklist(row);
    else {
      current.checklists.set(row.id, row);
      writeTodos(nativeTodos(row.items));
    }
  }

  function ownsProgress(row) {
    return row.inputIds?.some(id => current?.inputIds.has(`user:${id}`) || current?.inputIds.has(id));
  }

  function showProgress(row, live) {
    progressRows.delete(row.id);
    if (row.type === 'subagent') updateSubagent(row, progressAgents);
    if (row.type === 'checklist') updateChecklist(row, live);
  }

  function showOwnedProgress() {
    if (!current) return;
    for (const { row, live } of progressRows.values()) {
      if (ownsProgress(row)) showProgress(row, live && !current.finalizing);
    }
  }

  function recordUsage(usage) {
    const sample = unrecordedUsage(tokenSample(usage), recordedUsage);
    if (!hasTokens(sample)) return;
    // Old transcripts have only thread totals. Record only the unattributed
    // remainder, in separate slots the turn-level panel cannot mistake for replies.
    session.append('assistant/attempt', {
      turn: 0, step: supplementalUsageStep++,
      stream: [{ type: 'chunk', time: Date.now(), chunk: { type: 'usage', usage: sample } }],
    });
    recordedUsage = addUsage(recordedUsage, sample);
  }

  function finishPendingTools() {
    for (const tool of pendingTools.values()) {
      const row = tool.row;
      settleTool(tool, row.state === 'running' ? { ...row, state: 'interrupted' } : row);
    }
  }

  return {
    sync(snapshot) {
      if (closed) return;
      const { entries, task, usage, turnMetrics, activeRequests = [], checklist } = snapshot;
      if (projectQueue) syncQueue(entries);
      const running = activeStatuses.has(snapshot.session?.status ?? task?.status);
      const activeSince = task?.attemptCreatedAt ?? task?.createdAt;
      progressAgents = new Map();
      progressRows = new Map();
      const representedInputs = new Set();
      const agentCalls = new Set();
      const checklistSessions = new Set();
      delegationCalls = new Map();
      for (const row of entries) {
        if (row.type === 'user' || row.type === 'resume') {
          representedInputs.add(row.id);
          if (row.turnOutcome && current?.inputIds.has(row.id)) current.turnOutcome = row.turnOutcome;
          if (row.taskId && inputTurns.has(row.id)) taskTurns.set(row.taskId, inputTurns.get(row.id));
        }
        if (row.type === 'subagent') {
          progressAgents.set(scopedId(row.sessionId, row.agentId), row);
          if (row.toolUseId) agentCalls.add(scopedId(row.sessionId, row.toolUseId));
        }
        if (row.type === 'checklist') checklistSessions.add(row.sessionId);
        if (row.type === 'tool' && (row.tool === 'Agent' || row.tool === 'Task') && row.toolUseId) {
          delegationCalls.set(scopedId(row.sessionId, row.toolUseId), row);
        }
        if (['subagent', 'checklist'].includes(row.type) && !seen.has(row.id)) {
          const live = running && (!activeSince || row.at >= activeSince) && !row.finishedAt;
          progressRows.set(row.id, { row, live });
        }
      }
      for (const row of entries) {
        if (row.type === 'subagent' && pendingSubagents.has(row.id)) updateSubagent(row, progressAgents);
        if (row.type === 'checklist' && current?.checklists.has(row.id)) current.checklists.set(row.id, row);
      }
      metricsByInput = new Map();
      metricsByAssistant = new Map();
      activeRequestsByAssistant = new Map(activeRequests.filter(request => request.assistantId)
        .map(request => [request.assistantId, request]));
      for (const metric of turnMetrics ?? []) {
        for (const id of metric.inputIds) metricsByInput.set(`user:${id}`, metric);
        if (metric.assistantId) metricsByAssistant.set(metric.assistantId, metric);
        for (const request of metric.requests ?? []) if (request.assistantId) metricsByAssistant.set(request.assistantId, metric);
      }
      // A follow-up keeps its enqueue timestamp when Claude accepts it. Refresh
      // the open response first even if the new input sorts ahead of that row.
      const latestAttempt = attempt && entries.find(row => row.id === attempt.id);
      if (latestAttempt?.text || latestAttempt?.reasoning) updateAssistant(latestAttempt, attempt.live);
      const assistantRows = new Map(entries.filter(row => row.type === 'assistant')
        .flatMap(row => assistantKeys(row.id).map(key => [key, row])));
      const awaitsFinal = metric => {
        const final = assistantRows.get(metric?.assistantId);
        return final && !seen.has(final.id) && (attempt?.id !== final.id || isPartial(attempt.row));
      };
      const deferredUsers = [];
      const deferredTools = [];
      let discarded;
      for (const row of entries) {
        if (seen.has(row.id)) continue;
        if (row.type === 'command') {
          updateCommand(row);
          continue;
        }
        const currentRow = !activeSince || row.at >= activeSince;
        if (row.type === 'user' || row.type === 'resume') {
          if (row.state === 'not-delivered' && row.type === 'user') {
            discardUnadmitted(row);
            if (currentRow) discarded = row;
          } else if (row.state !== 'queued') {
            const metric = metricsByInput.get(row.id);
            const ongoing = currentMetric();
            const joinedStep = row.steeredAfter && current?.inputIds.has(`user:${row.steeredAfter}`);
            if (joinedStep || (metric && metric === ongoing)) {
              if (joinedStep && (attempt || current.stepHasTool)) closeStep();
              admitInput(row, true);
            } else if (awaitsFinal(ongoing)) {
              deferredUsers.push(row);
            } else {
              if (running && (isPartial(attempt?.row) || (!ongoing && turnMetrics && attempt))) break;
              admitInput(row);
            }
          }
        }
        if (row.type === 'assistant' && (row.text || row.reasoning)) {
          if (row.text && row.id.startsWith('result:') && attempt?.row.text === row.text) {
            updateAssistant({ ...row, id: attempt.id, reasoning: row.reasoning ?? attempt.row.reasoning }, attempt.live);
            seen.add(row.id);
          } else {
            if (running && isPartial(attempt?.row) && attempt.id !== row.id) break;
            updateAssistant(row, isPartial(row) || (running && currentRow), row.model ?? snapshot.model ?? task?.model);
          }
          const metric = currentMetric();
          if (!isPartial(row) && deferredUsers.length && sameAssistant(row.id, metric?.assistantId)) {
            while (deferredUsers.length) {
              const user = deferredUsers[0];
              const next = metricsByInput.get(user.id);
              const ongoing = currentMetric();
              const sameTurn = next !== undefined && next === ongoing;
              if (!sameTurn && awaitsFinal(ongoing)) break;
              deferredUsers.shift();
              admitInput(user, sameTurn);
            }
          }
        }
        const progress = progressRows.get(row.id);
        if (progress && (ownsProgress(row) || !row.inputIds?.some(id => representedInputs.has(`user:${id}`)
          || representedInputs.has(id)))) showProgress(row, progress.live);
        if (row.type === 'tool') {
          const live = running && currentRow;
          const delegation = row.tool === 'Agent' || row.tool === 'Task';
          if (delegation && (live || agentCalls.has(scopedId(row.sessionId, row.toolUseId)))) continue;
          const owner = progressAgents.get(scopedId(row.sessionId, row.agentId));
          if (owner) {
            const parent = pendingSubagents.get(owner.id);
            if (parent) updateTool(row, live, { ...parent, id: owner.id });
            else deferredTools.push({ row, live, owner });
            continue;
          }
          if (checklistTools.has(row.tool) && (live || checklistSessions.has(row.sessionId))) continue;
          updateTool(row, live);
        }
      }
      showOwnedProgress();
      for (const { row, live, owner } of deferredTools) {
        const parent = pendingSubagents.get(owner.id);
        if (parent) updateTool(row, live, { ...parent, id: owner.id });
      }
      if (!running || (current && activeSince && current.at < activeSince)) {
        finishPendingTools();
        if (!running && discarded && (!current || (activeSince && current.at < activeSince))) {
          closeTurn();
          openTurn(discarded);
        }
        closeTurn(running ? undefined : task);
      }
      if (checklist) writeTodos(nativeTodos(checklist));
      if (!running) recordUsage(usage);
    },
    turnForTask: id => taskTurns.get(id),
    turnForMessage: id => inputTurns.get(id) ?? replyTurns.get(id),
    close() {
      if (closed) return;
      finishPendingTools();
      closeTurn({ status: 'interrupted' });
      for (const commandId of runningCommands) {
        session.append('command/done', { commandId, kind: 'error', text: '会话压缩已中断。' });
      }
      runningCommands.clear();
      closed = true;
    },
  };
}
