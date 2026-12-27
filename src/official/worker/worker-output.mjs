import { mergeWorkerUsage } from './usage.mjs';
import { assistantEntryId, sameModel } from './worker-session.mjs';

export function workerTurnMetrics(event, requests, sessionId, translated) {
  const assistantIds = new Set(event.assistantIds ?? []);
  const matched = [];
  for (const [id, request] of requests) {
    if (!request.assistantId || !assistantIds.has(request.assistantId)) continue;
    matched.push(request);
    requests.delete(id);
  }
  const matchedAssistantIds = new Set(matched.map(request => request.assistantId));
  const gatewayUsage = matchedAssistantIds.size === assistantIds.size
    ? matched.reduce((total, request) => mergeWorkerUsage(total, request.usage), undefined) : undefined;
  const usage = translated ? gatewayUsage : event.usage;
  const assistantId = event.assistantId && sessionId && assistantEntryId(event.assistantId, sessionId);
  if (!assistantId && !matched.length && !event.fileChanges && !event.presentedFiles?.length && !event.memoryTurn) return undefined;
  return {
    inputIds: event.inputIds, ...(assistantId && { assistantId }),
    ...(event.memoryTurn && { settledAt: event.memoryTurn, outcome: event.status }),
    ...(usage?.complete === true && { usage }),
    ...(matched.length && { requests: matched }),
    ...(event.fileChanges && { fileChanges: event.fileChanges }),
    ...(event.presentedFiles?.length && { presentedFiles: event.presentedFiles }),
    ...(assistantId && event.status === 'completed' && event.replyImages?.length && { replyImages: event.replyImages }),
  };
}

// Persist receipts and their turn in one host transaction before settling the queue.
export function recordChatEvent(record, runtime, event, ids, turnMetrics) {
  if (event.type === 'chat-turn') {
    const at = new Date().toISOString();
    for (const checklist of record.checklists ?? []) {
      if (checklist.inputIds.some(id => ids.includes(id))) checklist.finishedAt ??= at;
    }
    if (ids.includes(runtime.promptId)) runtime.primaryOutcome.activity = structuredClone(record.activity ?? []);
  }
  if (turnMetrics) {
    record.turnMetrics ??= [];
    record.turnMetrics.push(turnMetrics);
  }
  for (const input of record.chatInputs ?? []) {
    if (!ids.includes(input.id) || input.state !== 'queued') continue;
    input.state = 'accepted';
    if (input.steered && event.admittedAt) {
      input.admittedAt = event.admittedAt;
      if (event.sameTurnAs) input.steeredAfter = event.sameTurnAs;
    }
  }
}

export function saveGatewayReasoning(task, sessionId, rows, replay) {
  task.gatewayReasoning ??= [];
  let history = task.gatewayReasoning.find(item => item.sessionId === sessionId);
  if (!history) {
    history = { sessionId, rows: [], replay: [] };
    task.gatewayReasoning.push(history);
  }
  const entries = new Map(history.rows.map(row => [row.id, row]));
  for (const row of rows) entries.set(row.id, row);
  history.rows = [...entries.values()].slice(-240);
  if (replay.size) {
    const groups = new Map();
    for (const [id, text] of replay) {
      if (!groups.has(text)) groups.set(text, []);
      groups.get(text).push(id);
    }
    history.replay.push(...[...groups].map(([text, ids]) => ({ ids, text })));
  }
}

// One output accumulator per running task. The service owns the transaction and queue.
export function createWorkerOutput({ runtime, signal, publish, onText, saveReasoning }) {
  const reasoningReplay = new Map();
  const recordedReplay = new Map();
  const pendingReasoning = new Map();
  const pendingReplay = new Map();

  function restoreReplay(records, model, sessionId) {
    for (const record of records) {
      if (!sameModel(record.model, model)) continue;
      const replay = record.gatewayReasoning?.find(item => item.sessionId === sessionId)?.replay ?? [];
      for (const { ids, text } of replay) {
        for (const id of ids) reasoningReplay.set(id, text);
      }
    }
    for (const [id, text] of reasoningReplay) recordedReplay.set(id, text);
  }

  function resetReplay() {
    reasoningReplay.clear();
    recordedReplay.clear();
    pendingReplay.clear();
  }

  function updateAssistantEntry({ id: messageId, text, partial }, field) {
    if (typeof messageId !== 'string' || typeof text !== 'string') return;
    const id = `assistant:${messageId}`;
    const previous = runtime.entries.get(id);
    const row = { id, type: 'assistant', text: '', ...previous, at: previous?.at ?? new Date().toISOString(), [field]: text };
    if (row.streamInterrupted) delete row.streamInterrupted;
    row[field === 'text' ? 'partial' : 'reasoningPartial'] = partial === true;
    runtime.entries.set(id, row);
    publish();
    return row;
  }

  function onMessage(event) {
    if (signal.aborted) return;
    if (event.type === 'chat-interrupted') {
      const id = `assistant:${event.id}`;
      const row = runtime.entries.get(id);
      if (row?.partial || row?.reasoningPartial) {
        runtime.entries.set(id, { ...row, streamInterrupted: true });
        publish();
      }
      return;
    }
    const isText = event.type === 'chat-text';
    const row = updateAssistantEntry(event, isText ? 'text' : 'reasoning');
    if (isText && row) onText?.(event, row);
  }

  function onActivity(row) {
    const { tool, target, state, startedAt, updatedAt, agentId, resultPreview, resultImages, resultImagesOnlySaved, displayArgs, durationMs } = row;
    const id = `tool:${row.id}`;
    runtime.entries.set(id, { id, type: 'tool', tool, target, state, at: startedAt, toolUseId: row.id,
      ...(row.assistantId && { assistantId: row.assistantId }),
      ...(resultPreview && { text: resultPreview }), ...(resultImages && { resultImages, resultImagesOnlySaved }), ...(displayArgs && { displayArgs }),
      ...(durationMs !== undefined && { durationMs }),
      ...(state !== 'running' && { finishedAt: updatedAt }), ...(agentId && { agentId }) });
  }

  function onGatewayReasoning(event, partial = true) {
    if (signal.aborted || !event.text) return;
    const row = updateAssistantEntry({ ...event, partial }, 'reasoning');
    if (row) pendingReasoning.set(row.id, { id: row.id, reasoning: row.reasoning, at: row.at,
      ...(partial && { reasoningInterrupted: true }),
    });
  }

  async function onReasoningEnd(event) {
    if (signal.aborted) return;
    onGatewayReasoning(event, false);
    for (const [id, text] of event.replay ?? []) {
      if (recordedReplay.get(id) === text) continue;
      recordedReplay.set(id, text);
      pendingReplay.set(id, text);
    }
    await persistReasoning(runtime.sessionId);
  }

  async function persistReasoning(sessionId) {
    if (!sessionId || (!pendingReasoning.size && !pendingReplay.size)) return;
    const rows = [...pendingReasoning.values()];
    const replay = new Map(pendingReplay);
    pendingReasoning.clear();
    pendingReplay.clear();
    try {
      await saveReasoning(sessionId, rows, replay);
    } catch (error) {
      for (const row of rows) if (!pendingReasoning.has(row.id)) pendingReasoning.set(row.id, row);
      for (const [id, text] of replay) if (!pendingReplay.has(id)) pendingReplay.set(id, text);
      throw error;
    }
  }

  return { onMessage, onActivity, onGatewayReasoning, onReasoningEnd, persistReasoning, reasoningReplay, restoreReplay, resetReplay };
}
