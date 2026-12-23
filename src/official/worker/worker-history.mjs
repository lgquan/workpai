import { WorkerError } from './errors.mjs';
import { interruptedProjectTurn, nativeSessionIds, pendingStatuses, projectWorkerId, trackedTask } from './worker-session.mjs';

const submitPlanTool = 'mcp__workpai_planning__submit_plan';
const maxContinuationBytes = 4 * 1024 * 1024;
export const inheritedRowId = (row, index) => `inherited:${index}:${row.id}`;

export function planMarkdown(markdown) {
  return /^#\s+\S/u.test(markdown.trim()) ? markdown : `# 实施方案\n\n${markdown}`;
}

// A user input belongs to WorkPai. Tool and assistant IDs are local to one native session.
const entryId = (row, sessionId) => row.type === 'user' ? row.id : `${row.id}:${sessionId}`;

// readTranscript owns the engine's storage format. Merge its rows with a snapshot of
// live output and WorkPai's receipts without mutating cached transcript objects.
export async function readWorkerEntries(records, { readTranscript, configDir, workspace, signal, live, runtime,
  view = 'chat', compactRecovery, transcriptCache }) {
  const forMemory = view === 'memory';
  const forSource = view === 'source';
  const messagesOnly = forMemory || forSource || view === 'branch';
  const liveEntries = forMemory || forSource ? [] : [...(runtime?.entries.values() ?? [])];
  const liveSession = runtime?.sessionId ?? live?.sessionId ?? live?.id;
  const rows = new Map();
  const histories = new Map();
  for (const sessionId of nativeSessionIds(records)) {
    const onManualCompact = compactRecovery?.sessionId === sessionId && (sample => {
      if (sample.at >= compactRecovery.attemptCreatedAt && sample.at <= compactRecovery.updatedAt) {
        compactRecovery.usedTokens = sample.usedTokens;
      }
    });
    const history = await readTranscript({ configDir, workspace, sessionId, signal, onManualCompact, messagesOnly, forMemory, forSource,
      cache: transcriptCache });
    histories.set(sessionId, history);
    for (const row of history) {
      const id = entryId(row, sessionId);
      rows.set(id, { ...row, id, ...(row.type === 'tool' && { toolUseId: row.id.slice('tool:'.length), sessionId }) });
    }
  }
  for (const task of records) mergeTask(rows, task, histories.get(task.sessionId) ?? [], live);
  for (const row of liveEntries) mergeLiveEntry(rows, row, liveSession);
  if (!forMemory && !forSource) {
    for (const task of records) {
      for (const metric of task.turnMetrics ?? []) {
        if (!metric.replyImages?.length || metric.outcome !== 'completed') continue;
        const reply = rows.get(metric.assistantId) ?? rows.get('result:' + metric.inputIds.at(-1));
        if (reply?.type === 'assistant' && !reply.partial) reply.imageAttachments = metric.replyImages;
      }
    }
  }
  if (!messagesOnly) attachReviews(rows, records, live, liveSession);
  const ordinary = [];
  const progress = [];
  for (const row of rows.values()) {
    (row.type === 'subagent' || row.type === 'checklist' ? progress : ordinary).push(row);
  }
  const byTime = (left, right) => left.at.localeCompare(right.at);
  if (messagesOnly) {
    return ordinary.filter(row => (row.type === 'user' && row.state === 'accepted') || (row.type === 'assistant' && row.text)).sort(byTime);
  }
  // Keep the complete projected log. DSH loads its event window from the tail and pages older events as needed.
  return [...ordinary, ...progress].sort(byTime);
}

function mergeTask(rows, task, history, live) {
  if (task.recovery?.attemptId) rows.delete('user:' + task.recovery.attemptId);
  const sessionKey = task.sessionId ?? task.id;
  const inputs = task.chatInputs ?? [];
  const compact = inputs.find(input => input.manualCompact === true);
  const assignmentText = task.sourceRequests?.length && !task.projectPlanning && !task.projectExecutionId
    ? task.sourceRequests.map(request => request.text).join('\n\n') : task.prompt;
  const assignment = trackedTask(task) && {
    taskId: task.id,
    ...(task.imageAttachments?.length && { imageAttachments: task.imageAttachments }),
    ...(task.fileAttachments?.length && { fileAttachments: task.fileAttachments }),
  };
  for (const { sessionId, rows: storedRows } of task.gatewayReasoning ?? []) {
    for (const row of storedRows) {
      const id = entryId({ ...row, type: 'assistant' }, sessionId);
      const previous = rows.get(id);
      rows.set(id, { type: 'assistant', text: '', ...previous, ...row, id });
    }
  }
  for (const input of inputs) {
    const id = `user:${input.id}`;
    if (input === compact) {
      rows.set(id, { id, type: 'command', name: 'compact', at: input.at, status: task.status,
        ...(task.error && { error: task.error }),
        ...(!pendingStatuses.has(task.status) && { finishedAt: task.updatedAt }),
      });
      continue;
    }
    // The SDK transcript can contain only the last message of a batch. Use the
    // live receipt and reinsert the batch in submission order for timestamp ties.
    if (input.steered && (task === live || input.admittedAt)) rows.delete(id);
    const state = rows.has(id) ? 'accepted' : input.state;
    const isAssignment = input === inputs[0] && input.text === task.prompt;
    // Replace the SDK's internal resume prompt, including receipts saved by earlier versions.
    const entry = input.resumeFrom ? { type: 'resume' } : { type: 'user', text: isAssignment ? assignmentText : input.text };
    // A queued prompt may have been written long before the step that first used it.
    rows.set(id, { id, ...entry, state, at: input.admittedAt ?? input.at, ...(isAssignment && assignment),
      ...(input.admittedAt && { submittedAt: input.at }),
      ...(input.id === task.attemptInputId && interruptedProjectTurn(task) && {
        turnOutcome: { status: task.status, error: task.error, errorCode: task.errorCode },
      }),
      ...(input.steeredAfter && { steeredAfter: input.steeredAfter }),
      ...(state === 'queued' && task.queuedBehindWork === false && { queuedBehindWork: false }),
      ...(state === 'queued' && input.steered && { steered: true }),
      ...(input.imageAttachments && { imageAttachments: input.imageAttachments }),
      ...(input.fileAttachments && { fileAttachments: input.fileAttachments }),
    });
  }
  if (!inputs.some(input => input.text === task.prompt)) {
    const original = history.find(row => row.type === 'user' && row.text === task.prompt);
    const id = original?.id ?? `prompt:${task.id}`;
    rows.set(id, { id, type: 'user', text: assignmentText, at: original?.at ?? task.createdAt, ...assignment });
  }
  for (const activity of task.activity ?? []) {
    const id = `tool:${activity.id}:${sessionKey}`;
    const previous = rows.get(id);
    const resultImages = activity.resultImages ?? (activity.resultImage ? [activity.resultImage] : undefined);
    rows.set(id, { id, type: 'tool', tool: activity.tool, target: activity.target, at: activity.startedAt,
      ...(activity.assistantId && { assistantId: activity.assistantId }),
      ...(activity.displayArgs && { displayArgs: activity.displayArgs }),
      ...(activity.resultPreview && !resultImages && { text: activity.resultPreview }),
      ...(activity.durationMs !== undefined && { durationMs: activity.durationMs }),
      ...(activity.state !== 'running' && { finishedAt: activity.updatedAt }),
      ...previous, ...(resultImages && { resultImages, resultImagesOnlySaved: activity.resultImagesOnlySaved, text: activity.resultPreview }),
      state: previous?.finishedAt ? previous.state : activity.state,
      toolUseId: activity.id, sessionId: sessionKey, ...(activity.agentId && { agentId: activity.agentId }) });
  }
  for (const entry of [...(task.subagents ?? []), ...(task.checklists ?? [])]) rows.set(entry.id, entry);
  if (!compact && task.status === 'completed' && task.result && !history.some(row => row.type === 'assistant'
    && row.text
    && row.at >= (task.attemptCreatedAt ?? task.createdAt) && row.at <= task.updatedAt)) {
    const id = `result:${task.attemptInputId ?? task.id}`;
    rows.set(id, { id, type: 'assistant', text: task.result, at: task.updatedAt });
  }
}

function mergeLiveEntry(rows, row, liveSession) {
  const id = entryId(row, liveSession);
  const previous = rows.get(id);
  const merged = { ...previous, ...row, id, at: previous?.at ?? row.at };
  if (row.type === 'tool') merged.sessionId = liveSession;
  if (row.type === 'assistant') {
    if (!row.text || (row.partial && previous?.text?.length >= row.text.length)) {
      merged.text = previous?.text ?? '';
      merged.partial = false;
    }
    if (row.reasoningPartial && previous?.reasoning?.length > row.reasoning.length) {
      merged.reasoning = previous.reasoning;
      merged.reasoningPartial = false;
    }
  }
  rows.set(id, merged);
}

function attachReviews(rows, records, live, liveSession) {
  for (const task of records) {
    const sessionId = task.sessionId ?? task.id;
    if (task.workerId === projectWorkerId) {
      for (const entry of task.userQuestions ?? []) {
        const callId = `tool:${entry.toolUseId}:${sessionId}`;
        const call = rows.get(callId);
        if (call?.tool !== 'AskUserQuestion') continue;
        rows.set(callId, { ...call, questions: entry.questions, questionStatus: entry.status,
          ...(entry.status === 'answered' && { answers: entry.answers }) });
      }
    }
    if (!task.planProposal) continue;
    const call = task.activity?.findLast(row => row.tool === submitPlanTool && row.state === 'completed');
    if (call) {
      const id = `tool:${call.id}:${sessionId}`;
      const row = rows.get(id);
      if (row) rows.set(id, { ...row, planReviewId: task.id, planMarkdown: planMarkdown(task.planProposal) });
    }
  }
  // Publish the final plan invocation with its saved Markdown once the planning turn settles.
  if (live?.chatInputs?.[0]?.planModeId) {
    for (const [id, row] of rows) {
      if (row.tool === submitPlanTool && row.sessionId === liveSession && row.at >= (live.attemptCreatedAt ?? live.createdAt)) {
        rows.delete(id);
      }
    }
  }
}

export function projectMemoryHistory(records, rows) {
  const pending = records.filter(record => pendingStatuses.has(record.status));
  const cutoff = pending.map(record => record.attemptCreatedAt ?? record.createdAt).sort()[0];
  // A resumed answer belongs to the original user input, even after multiple interruptions.
  const resumedInputs = new Map();
  for (const record of records) {
    const source = record.chatInputs?.[0]?.resumeFrom;
    if (source) resumedInputs.set(record.id, resumedInputs.get(source) ?? source);
  }
  const metrics = records.flatMap(record => (record.turnMetrics?.length ? record.turnMetrics : record.status === 'completed'
    ? [{ inputIds: [record.attemptInputId ?? record.id], settledAt: record.updatedAt, outcome: record.status }] : [])
    .map(metric => ({ ...metric, inputIds: metric.inputIds.map(id => resumedInputs.get(id) ?? id),
      ...(trackedTask(record) && { taskId: record.id }) })));
  const explicitReplies = new Set(metrics.map(metric => metric.assistantId).filter(Boolean));
  const inputsById = new Map(metrics.map(metric => [`user:${metric.inputIds.at(-1)}`, metric]));
  const rowById = new Map(rows.map(row => [row.id, row]));
  const included = new Set();
  const replyAfter = new Map();
  let preceding;
  for (const row of rows) {
    if (cutoff && row.at >= cutoff) break;
    if (row.type === 'user') {
      included.add(row.id);
      preceding = row.id;
    } else if (preceding && !explicitReplies.has(row.id)
      && (row.id.startsWith('result:') || !inputsById.get(preceding)?.assistantId)) {
      replyAfter.set(preceding, row);
    }
  }
  for (const reply of replyAfter.values()) included.add(reply.id);
  const turns = new Map();
  for (const [id, metric] of inputsById) {
    const inputs = metric.inputIds.map(id => rowById.get(`user:${id}`)).filter(Boolean);
    if (inputs.length !== metric.inputIds.length) continue;
    const answer = rowById.get(metric.assistantId) ?? replyAfter.get(id);
    if (!metric.settledAt && !answer) continue;
    const entries = [...inputs, ...(answer ? [answer] : [])];
    for (const entry of entries) included.add(entry.id);
    turns.set(id, { id, entries, settledAt: metric.settledAt ?? answer.at, outcome: metric.outcome ?? 'completed', taskId: metric.taskId });
  }
  return { entries: rows.filter(row => included.has(row.id)),
    turns: [...turns.values()].sort((a, b) => a.settledAt.localeCompare(b.settledAt)), complete: pending.length === 0 };
}

// A missing final reply occupies its turn, so a request for the last answer cannot silently save an older one.
export function completedReplies(records, rows, inherited = []) {
  const replies = [];
  function fromSnapshot({ id, at, text }) {
    // Display snapshots and stored task results may have been cut off at 30,000 characters.
    return { id, at, text: text?.length < 30_000 ? text : undefined };
  }
  let last;
  for (const row of inherited) {
    if (row.type === 'user') {
      if (last) replies.push(last);
      last = undefined;
    } else if (row.type === 'assistant') last = fromSnapshot(row);
  }
  if (last) replies.push(last);
  const { turns } = projectMemoryHistory(records, rows);
  for (const turn of turns) {
    if (turn.outcome !== 'completed') continue;
    const answer = turn.entries.find(row => row.type === 'assistant');
    if (!answer) replies.push({ id: turn.id, at: turn.settledAt });
    else if (answer.id.startsWith('result:')) replies.push(fromSnapshot(answer));
    else replies.push({ id: answer.id, at: answer.at, text: answer.text });
  }
  return replies.reverse();
}

export function snapshotHistory(inherited, entries, messageId) {
  const history = [...inherited, ...entries];
  const end = messageId === undefined ? history.length : history.findIndex((row, index) => row.type === 'assistant'
    && (index < inherited.length ? inheritedRowId(row, index) : row.id) === messageId) + 1;
  if (messageId !== undefined && end === 0) throw new WorkerError('找不到要分支的回复，请重新打开会话后再试。', 404);
  const rows = history.slice(0, end).map(({ id, at, type, text, imageAttachments, fileAttachments }) => ({
    id, at, type, text, imageAttachments, fileAttachments,
  }));
  if (!rows.length) throw new WorkerError('当前会话还没有可续接的历史。', 409);
  if (Buffer.byteLength(JSON.stringify(rows)) > maxContinuationBytes) {
    throw new WorkerError('这条会话的历史过大，请将需要续接的内容整理为附件后新建工作树会话。', 409);
  }
  return rows;
}
