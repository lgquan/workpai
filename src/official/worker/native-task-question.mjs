import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { appendPluginRecord, Session } from '@deepseek-ai/dsh-session-store';
import { snapshotSubagentDescriptor } from '@deepseek-ai/dsh-subagent';
import { transientSessionData, prepareTransientSession } from './transient-session.mjs';
import { WorkerError } from './errors.mjs';
import { createNativeWorkerHistory } from './native-history.mjs';
import { answerTaskQuestion, readTaskQuestionProjects } from './task-question.mjs';
import { mergeWorkerUsage } from './usage.mjs';

const prefix = 'workpai-task-question-';
const workspacePrefix = 'workspace:';
const taskQuestionReferences = 'plugin:workpai/task-question-references';

function openProjectAssistantHistory(dataRoot) {
  const directory = join(dataRoot, 'project-assistant');
  const path = join(directory, 'history.sqlite');
  const legacy = join(dataRoot, 'task-questions.sqlite');
  mkdirSync(directory, { recursive: true });
  if (lstatSync(legacy, { throwIfNoEntry: false })) {
    if (lstatSync(path, { throwIfNoEntry: false })) {
      throw new Error(`无法迁移项目助手的历史。两个数据库均已存在（${legacy}、${path}）。`);
    }
    {
      // Checkpoint a WAL and close the connection before moving the main file.
      using source = new DatabaseSync(legacy, { timeout: 5000 });
      if (source.prepare('PRAGMA journal_mode = DELETE').get().journal_mode !== 'delete') {
        throw new Error('暂时无法迁移项目助手的历史，请关闭正在使用旧数据库的程序。');
      }
      if (source.prepare('PRAGMA quick_check(1)').get().quick_check !== 'ok') {
        throw new Error('项目助手的旧数据库未通过完整性检查。');
      }
    }
    renameSync(legacy, path);
  }
  return new DatabaseSync(path, { timeout: 5000 });
}

export function createNativeTaskQuestions(ctx, workers, resolveModel, generate, dataRoot, projectRouter) {
  const db = openProjectAssistantHistory(dataRoot);
  const records = prepareRecords(db);
  const views = new Map();
  const byParent = new Map();
  const projectionCache = ctx.get?.('sessionProjectionCache');
  const originalCheckpoint = projectionCache?.write;
  if (projectionCache) {
    // These DSH sessions are rebuilt from SQLite on every open after restart.
    projectionCache.write = function (session) {
      if (session.id.startsWith(prefix)) return Promise.resolve();
      return originalCheckpoint.call(this, session);
    };
  }

  function requireWorkspace(conversationId, cwd, workspaceId) {
    if (workspaceId !== undefined) {
      const workspace = ctx.workspaceRegistry.get(workspaceId);
      if (!workspace || workspace.path !== cwd || !workers.projectWorkerWorkspace(cwd)) {
        throw new WorkerError('工作区当前不可用。', 409);
      }
    } else if (!workers.hasWorkerWorkspace(cwd) || ctx.workspaceRegistry.archivedSessionIds.includes(conversationId)) {
      throw new WorkerError('请从未归档的项目主会话打开项目助手。', 409);
    }
  }

  function assistantModel(conversationId, workspaceId) {
    return workspaceId === undefined ? resolveModel(conversationId) : ctx.agentDefaultModel.currentSelection();
  }

  function disposeConversation(conversationId) {
    const view = byParent.get(conversationId);
    if (!view) return;
    byParent.delete(conversationId);
    views.delete(view.session.id);
    view.dispose();
  }

  function deleteConversation(conversationId) {
    records.clear.run(conversationId);
    disposeConversation(conversationId);
  }

  function setModel(view, model) {
    view.model = model;
    if (model?.provider && model.model && (view.selection?.provider !== model.provider || view.selection.model !== model.model)) {
      view.selection = { provider: model.provider, model: model.model };
      view.session.append('model/selection', view.selection);
    }
  }

  function beginTurn(view, turn) {
    const entries = [{ id: `user:${turn.requestId}`, type: 'user', text: turn.question, at: turn.askedAt }];
    view.history.sync({ entries, session: { status: 'running' } });
  }

  function recordActivity(view, turn, event) {
    const assistantId = `assistant:${turn.requestId}:round-${event.round}`;
    const id = event.type === 'model' ? assistantId : `tool:${turn.requestId}:${event.round}:${event.id}`;
    const previous = turn.activity.get(id);
    const now = new Date().toISOString();
    const at = previous?.at ?? now;
    const row = event.type === 'model'
      ? { id, at, type: 'assistant', reasoning: event.reasoning, reasoningPartial: event.active }
      : { id, at, type: 'tool', assistantId, tool: event.name, displayArgs: event.args,
        state: event.state, text: event.text, ...(event.state !== 'running' && { finishedAt: now }) };
    turn.activity.set(id, row);
    view.history.sync({ entries: [row], session: { status: 'running' } });
  }

  function endTurn(view, turn) {
    const entries = [...(turn.activity?.values() ?? [])];
    if (turn.answer) {
      const last = entries.at(-1);
      if (last?.type === 'assistant') entries[entries.length - 1] = { ...last, text: turn.answer };
      else entries.push({ id: `assistant:${turn.requestId}`, type: 'assistant', text: turn.answer, at: turn.answeredAt });
    }
    view.history.sync({ entries, task: { status: turn.status, error: turn.failure }, usage: view.usage });
    if (turn.references?.length) appendPluginRecord(view.session, taskQuestionReferences,
      { id: turn.requestId, references: turn.references });
  }

  function restoreHistory(id, model, turns) {
    const session = Session.fromData(transientSessionData(ctx, id), { mode: 'create' });
    session.append('subagent/descriptor', snapshotSubagentDescriptor({ mode: 'continuable', provider: 'workpai-task-question', label: '项目助手' }));
    const view = { session, history: createNativeWorkerHistory({ session, model }) };
    const times = [turns.length ? Date.parse(turns[0].askedAt) : Date.now()];
    for (const turn of turns) {
      const askedAt = Date.parse(turn.askedAt);
      beginTurn(view, turn);
      while (times.length < session.seq) times.push(askedAt);
      if (turn.usage) view.usage = mergeWorkerUsage(view.usage, JSON.parse(turn.usage));
      endTurn(view, { ...turn, status: turn.status === 'running' ? 'interrupted' : turn.status,
        references: JSON.parse(turn.references), activity: JSON.parse(turn.activity ?? '[]') });
      const answeredAt = turn.answeredAt ? Date.parse(turn.answeredAt) : askedAt;
      while (times.length < session.seq) times.push(answeredAt);
    }
    return { events: session.snapshotEvents().map((event, index) => ({ ...event, time: times[index] })), usage: view.usage };
  }

  return {
    deleteConversation,
    clearLegacyConversations() {
      records.clearLegacy.run();
    },
    reconcileProjects() {
      const absent = key => key.startsWith(workspacePrefix) && !ctx.workspaceRegistry.get(key.slice(workspacePrefix.length));
      for (const { conversationId } of records.projectKeys.all()) {
        if (absent(conversationId)) deleteConversation(conversationId);
      }
      for (const key of byParent.keys()) {
        if (absent(key)) disposeConversation(key);
      }
    },
    async removeStaleProjections() {
      const table = ctx.storageDomain.get('session_projcache')?.table('sessions');
      if (!table) return;
      for (const id of table.keys()) {
        if (id.startsWith(prefix)) await table.delete(id);
      }
    },
    clearProject(workspaceId) {
      requireWorkspace(undefined, ctx.workspaceRegistry.get(workspaceId)?.path, workspaceId);
      deleteConversation(workspacePrefix + workspaceId);
    },
    prepareProject(workspaceId, signal) {
      return this.prepare(undefined, ctx.workspaceRegistry.get(workspaceId)?.path, signal, workspaceId);
    },
    verifyVoice(id) {
      if (typeof id === 'string' && id.startsWith(prefix)) throw new Error('项目助手仅接收文字问题。');
    },
    async prepare(conversationId, cwd, signal, workspaceId) {
      requireWorkspace(conversationId, cwd, workspaceId);
      const model = await assistantModel(conversationId, workspaceId);
      signal.throwIfAborted();
      requireWorkspace(conversationId, cwd, workspaceId);
      const key = workspaceId === undefined ? conversationId : workspacePrefix + workspaceId;
      let view = byParent.get(key);
      if (view && view.cwd !== cwd) {
        disposeConversation(key);
        view = undefined;
      }
      if (!view) {
        const id = prefix + randomUUID();
        const turns = records.list.all(key);
        const { events: seed, usage } = restoreHistory(id, model, turns);
        const session = prepareTransientSession(ctx, id, { seed, meta: workspaceId === undefined
          ? { cwd, origin: 'subagent', parentSession: conversationId, createdAt: seed[0].time, delegationDepth: 1 }
          : { cwd, createdAt: seed[0].time } });
        const detach = ctx.sessions.enter(session);
        let detachAgent;
        try {
          view = { session, conversationId, cwd, model, workspaceId, key, usage };
          const agent = { id, session, ctx, options: {}, model: { current: () => view.model }, inbox: { nextTurn: [], nextStep: [] },
            get status() { return view.pending ? 'running' : 'idle'; },
            whenIdle: () => view.pending?.done ?? Promise.resolve(), cancel: () => view.pending?.controller.abort() };
          view.agent = agent;
          detachAgent = ctx.agents.enter(agent);
          ctx.sessions.announce(session);
          view.history = createNativeWorkerHistory({ session, model: () => view.model, initialTurn: turns.length,
            initialUsage: usage, initialUsageStep: seed.filter(event => event.type === 'assistant/attempt' && event.data.turn === 0).length,
            publishAssistantStream: frame => ctx.emit('agent/assistant-stream', { agent, frame }) });
          view.dispose = () => {
            view.disposed = true;
            agent.cancel();
            view.history.close();
            detachAgent();
            ctx.emit('agent/disposed', { agent });
            detach();
          };
          byParent.set(key, view);
          views.set(id, view);
        } catch (error) {
          detachAgent?.();
          detach();
          throw error;
        }
      }
      if (!view.pending) {
        view.conversationId = conversationId;
        setModel(view, model);
      }
      return { sessionId: view.session.id };
    },
    async handleRequest(request) {
      if (request.method !== 'POST') return;
      const url = new URL(request.url);
      const method = url.pathname.slice('/api/'.length);
      if (method === 'session/uploadFileBinary' && url.searchParams.get('sessionId')?.startsWith(prefix)) return new Response(null, { status: 403 });
      if (!['subagents/prompt', 'subagents/interruptByUser', 'session/prompt', 'session/cancel'].includes(method)) return;
      const envelope = await request.clone().json().catch(() => undefined);
      const args = envelope?.payload?.args;
      const input = args?.request ?? args;
      const id = method.startsWith('session/') ? input?.sessionId : input?.childSessionId;
      if (typeof id !== 'string' || !id.startsWith(prefix)) return;
      if (envelope.type !== 'client-request' || envelope.method !== method || typeof envelope.rpcId !== 'string'
          || request.headers.get('sec-fetch-site')?.toLowerCase() === 'cross-site') return new Response(null, { status: 400 });
      const reply = result => Response.json({ type: 'server-response', rpcId: envelope.rpcId, result });
      try {
        const view = views.get(id);
        if (!view) {
          throw new WorkerError('请重新打开项目助手。', 404);
        }
        requireWorkspace(view.conversationId, view.cwd, view.workspaceId);
        if (method === 'subagents/interruptByUser' || method === 'session/cancel') {
          view.agent.cancel();
          return reply({ ok: true, value: { accepted: true } });
        }
        const mode = method === 'session/prompt' ? input.mode : input.delivery;
        if (mode !== 'queue' && mode !== 'steer') throw new WorkerError('消息的发送方式无效。');
        const requestId = input.requestId;
        const parts = input.content;
        if (typeof requestId !== 'string' || !/^[\w-]{1,128}$/u.test(requestId) || !Array.isArray(parts)
            || parts.some(part => part?.type !== 'text' || typeof part.text !== 'string')) {
          throw new WorkerError('项目助手仅接收文字问题。');
        }
        const question = parts.map(part => part.text).join('\n').trim();
        const limit = view.workspaceId === undefined ? 800 : 8_000;
        if (!question || question.length > limit) throw new WorkerError(`请输入 1 至 ${limit} 字的问题。`);
        const messageId = `user:${requestId}`;
        if (!records.has.get(view.key, requestId)) {
          if (view.pending) throw new WorkerError('请等项目助手回答完这条问题。', 409);
          const turn = { requestId, question, askedAt: new Date().toISOString(), activity: new Map() };
          const history = records.history.all(view.key).map(({ question, answer, status }) =>
            answer === null ? { question, status: status === 'running' ? 'interrupted' : status } : { question, answer });
          records.add.run(view.key, requestId, question, turn.askedAt);
          const controller = new AbortController();
          view.pending = { controller };
          view.pending.done = respond(view, controller, turn, history).catch(error =>
            ctx.logger.warn('Could not complete a task question: %s', error.message));
        }
        return reply({ ok: true, value: method === 'session/prompt' ? { accepted: true } : { messageId } });
      } catch (error) {
        return reply({ ok: false, error: { code: 'gateway/bad-request',
          message: error instanceof WorkerError ? error.message : '项目助手暂时无法接收消息。', details: {} } });
      }
    },
    close() {
      try {
        for (const conversationId of byParent.keys()) disposeConversation(conversationId);
      } finally {
        try { db.close(); }
        finally { if (projectionCache) projectionCache.write = originalCheckpoint; }
      }
    },
  };

  async function respond(view, controller, turn, history) {
    const { conversationId, cwd, workspaceId } = view;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(90_000)]);
    try {
      beginTurn(view, turn);
      ctx.emit('agent/status', { agent: view.agent, status: 'running' });
      const model = await assistantModel(conversationId, workspaceId);
      signal.throwIfAborted();
      requireWorkspace(conversationId, cwd, workspaceId);
      setModel(view, model);
      const result = workspaceId !== undefined
        ? { answer: await projectRouter.answer({ workspaceId, cwd, question: turn.question, signal,
          history,
          onUsage: usage => {
            // The DSH router reports uncached input. Worker history stores input including both cache counters.
            const inputTokens = usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
            turn.usage = mergeWorkerUsage(turn.usage, { ...usage, inputTokens, requests: 1, complete: true });
          },
          onActivity: event => { if (!view.disposed) recordActivity(view, turn, event); },
        }) }
        : await answerTaskQuestion({ question: turn.question, tasks: workers.listTasks(conversationId, cwd),
        history, readProjects: () => readTaskQuestionProjects(workers, conversationId, cwd),
        generate: (...args) => generate(model, signal, ...args) });
      signal.throwIfAborted();
      requireWorkspace(conversationId, cwd, workspaceId);
      Object.assign(turn, result, { status: 'completed', answeredAt: new Date().toISOString() });
    } catch (error) {
      turn.status = controller.signal.aborted ? 'cancelled' : 'failed';
      turn.failure = error instanceof WorkerError ? error.message : '暂时无法查询任务，请重试。';
    } finally {
      view.pending = undefined;
      if (!view.disposed) {
        turn.answeredAt ??= new Date().toISOString();
        try {
          records.finish.run(turn.status, turn.answer ?? null, turn.answeredAt ?? null, turn.failure ?? null,
            JSON.stringify(turn.references ?? []), turn.usage ? JSON.stringify(turn.usage) : null,
            turn.activity.size ? JSON.stringify([...turn.activity.values()]) : null, view.key, turn.requestId);
          if (turn.usage) view.usage = mergeWorkerUsage(view.usage, turn.usage);
        } catch (error) {
          ctx.logger.warn('Could not save a task question reply: %s', error.message);
          turn = { status: 'failed', failure: '无法保存问答，请重试。' };
        }
        try { endTurn(view, turn); }
        finally { ctx.emit('agent/status', { agent: view.agent, status: 'idle' }); }
      }
    }
  }
}

function prepareRecords(db) {
  try {
    db.exec(`
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS task_question_turns (
        conversationId TEXT NOT NULL,
        requestId TEXT NOT NULL,
        question TEXT NOT NULL,
        askedAt TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'running',
        answer TEXT,
        answeredAt TEXT,
        failure TEXT,
        usage TEXT,
        activity TEXT,
        "references" TEXT NOT NULL DEFAULT '[]',
        PRIMARY KEY (conversationId, requestId)
      );
    `);
    const columns = db.prepare('PRAGMA table_info(task_question_turns)').all();
    if (!columns.some(column => column.name === 'usage')) {
      db.exec('ALTER TABLE task_question_turns ADD COLUMN usage TEXT');
    }
    if (!columns.some(column => column.name === 'activity')) {
      db.exec('ALTER TABLE task_question_turns ADD COLUMN activity TEXT');
    }
    return {
      list: db.prepare('SELECT * FROM task_question_turns WHERE conversationId = ? ORDER BY rowid'),
      history: db.prepare('SELECT question, answer, status FROM task_question_turns WHERE conversationId = ? ORDER BY rowid'),
      has: db.prepare('SELECT 1 FROM task_question_turns WHERE conversationId = ? AND requestId = ?'),
      add: db.prepare('INSERT INTO task_question_turns (conversationId, requestId, question, askedAt) VALUES (?, ?, ?, ?)'),
      finish: db.prepare('UPDATE task_question_turns SET status = ?, answer = ?, answeredAt = ?, failure = ?, "references" = ?, usage = ?, activity = ? WHERE conversationId = ? AND requestId = ?'),
      clear: db.prepare('DELETE FROM task_question_turns WHERE conversationId = ?'),
      clearLegacy: db.prepare("DELETE FROM task_question_turns WHERE conversationId NOT GLOB 'workspace:*'"),
      projectKeys: db.prepare("SELECT DISTINCT conversationId FROM task_question_turns WHERE conversationId GLOB 'workspace:*'"),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
