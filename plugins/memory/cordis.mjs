import { relative } from 'node:path';
import { handleWorkspaceMemory } from './api.mjs';
import { createWorkspaceMemory } from './index.mjs';
import { createGlobalMemory } from './global/index.mjs';

export const name = 'memory';
export const inject = ['workspaceRegistry', 'sessionQuery', 'sessions'];

export function apply(ctx, { dataRoot, tokenize, isProjectSession, readHistory, listTasks, projectNote, isStandalone, runner,
  globalRunner, reviewModelSession, isIdle, validateOrganizerModel, listOrganizerModels, locateSource, diagnostics }) {
  const { workspaceRegistry, sessionQuery, logger } = ctx;
  const memory = createWorkspaceMemory(dataRoot, {
    workspaceRegistry, sessionQuery, isProjectSession, readHistory, tokenize, isStandalone, shareWorkspace: true,
    validateOrganizerModel,
    listOrganizerModels,
    organization: {
      runner, projectNote, log: logger, diagnostics,
      lookupTask(conversationId, cwd, taskId) {
        const task = listTasks(conversationId, cwd).find(item => item.id === taskId && item.projectWorker);
        if (!task || !['completed', 'failed', 'cancelled', 'interrupted'].includes(task.status)) return;
        return { title: task.title, status: task.status, updatedAt: task.updatedAt,
          result: task.result?.slice(0, 1200), error: task.error?.slice(0, 400) };
      },
    },
  });
  ctx.effect(() => () => memory.close());
  const global = globalRunner && createGlobalMemory(dataRoot, {
    tokenize, runner: globalRunner, logger, diagnostics, flush: session => ctx.sessions.flush(session),
    readEvent: async (sessionId, seq, signal) => (await sessionQuery.readEvent({ sessionId, seq }, signal)).target,
    observeSession: (id, signal) => sessionQuery.observeSession(id, { projectionMode: 'none', signal }),
    reviews: reviewModelSession && { projects: memory, modelSession: reviewModelSession, canRun: isIdle },
  });
  if (global) {
    ctx.effect(() => () => global.close());
    ctx.effect(() => memory.onGlobalChange(global.refreshReviews));
    ctx.inject(['workPaiDesktopReady'], global.startReviews);
    ctx.on('session/event', (session, event) => {
      if (event.type === 'turn/end') global.turnEnded(session);
    });
  }

  async function isProjectChat(conversationId, signal) {
    using observation = await sessionQuery.observeSession(conversationId, { projectionMode: 'none', signal });
    return observation.header.origin !== 'subagent' && isProjectSession({
      events: observation.events.slice(observation.inheritedEventCount),
    });
  }

  ctx.provide('workPaiMemory', {
    memory,
    global,
    fetch: (request, pathname) => handleWorkspaceMemory(memory, request, pathname, isProjectChat, logger, locateSource),
    async lookup(conversationId, cwd, input, signal) {
      const workspace = memory.workspaceFor(conversationId);
      if (!workspace || relative(workspace.path, cwd) !== '') throw new Error('当前会话的工作区记忆不可用。');
      const result = input.decisionId ? { versions: memory.decisionHistory(workspace.id, input.decisionId, conversationId) }
        : input.source ? { original: await memory.readOriginal(workspace.id, input.source, signal, conversationId) ?? null }
          : await memory.lookup(workspace.id, input.query, signal, conversationId);
      if (memory.workspaceFor(conversationId)?.id !== workspace.id) throw new Error('当前会话的工作区已变化。');
      return result;
    },
  });

  try { memory.reconcileWorkspaces(); }
  catch (error) { logger.warn('Could not reconcile workspace memory at startup: %s', error.message); }
  ctx.inject(['workPaiDesktopReady'], memory.startOrganizing);
  ctx.on('workpai/workspaces-changed', memory.reconcileWorkspaces);
  ctx.on('workpai/session-deleted', id => {
    memory.forgetConversation(id);
    global?.forgetReviewArchiveSource(id);
  });
  ctx.on('workpai/project-worker-changed', (conversationId, running) => {
    memory.invalidate(conversationId);
    if (!running) memory.scheduleOrganization(conversationId);
  });
}
