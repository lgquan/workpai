import { appendPluginRecord } from '@deepseek-ai/dsh-session-store';
import { z } from 'zod';
import { WorkerError } from './worker/errors.mjs';

export const projectChatEvent = 'plugin:workpai/project-chat';
export const worktreeProjectionEvent = 'plugin:workpai/worktree-directory';
const worktreeSchema = z.string().nullable();
export const projectWorktreeProjection = {
  key: 'workPaiWorktreeDirectory', stateVersion: 1, stateSchema: worktreeSchema, init: () => null,
  apply: (state, event) => [projectChatEvent, worktreeProjectionEvent].includes(event.type)
    ? worktreeSchema.parse(event.data.worktree ?? null) : state,
  wire: { viewSchema: worktreeSchema, view: state => state, summary: false },
};

function eventsFrom(view) {
  return view?.snapshotEvents?.() ?? view?.events ?? [];
}

export function isProjectChat(view) {
  return eventsFrom(view).some(event => event.type === projectChatEvent);
}

export function isDirectProjectChat(view) {
  return eventsFrom(view).some(event => event.type === projectChatEvent && event.data?.version === 2);
}

export function rememberProjectModel(agent, previousSelection) {
  if (eventsFrom(agent.session).some(event => event.type === 'model/selection' || event.type === 'request/header')) return false;
  const selection = previousSelection?.() ?? agent.model.current();
  if (!selection?.provider || !selection.model) return false;
  agent.model.select(selection);
  return true;
}

export function publishProjectChat(ctx, agent, updatedAt) {
  const { session } = agent;
  ctx.emit('api-session/added', {
    sessionId: session.header.id, cwd: session.header.cwd, updatedAt,
    agentAvailable: true, running: agent.status === 'running', blank: false, formatStatus: 'current',
    projections: { kind: 'sequenced', ...ctx.sessionProjections.snapshot(session, ['title']) },
  });
}

export function reconcileProjectChatActivity(items, workspaces, archivedSessionIds, latestActivityAt) {
  const archived = new Set(archivedSessionIds);
  const workspaceBySession = new Map(workspaces.flatMap(workspace => workspace.sessionIds
    .map(sessionId => [sessionId, workspace.path])));
  let changed = false;
  for (const item of items) {
    const workspace = workspaceBySession.get(item.sessionId);
    if (!workspace || archived.has(item.sessionId)) continue;
    const updatedAt = latestActivityAt(item.sessionId, workspace);
    if (Number.isFinite(updatedAt) && (!Number.isFinite(item.updatedAt) || updatedAt > item.updatedAt)) {
      item.updatedAt = updatedAt;
      changed = true;
    }
  }
  if (changed) items.sort((left, right) => right.updatedAt - left.updatedAt);
  return changed;
}

export async function enableProjectChat(ctx, workers, sessionId, worktree) {
  const resolved = await ctx.sessionController.resolveAgent(sessionId);
  if ('error' in resolved) return false;
  const { session } = resolved.agent;
  if (session.header.origin === 'subagent' || ctx.workspaceRegistry.archivedSessionIds.includes(sessionId)
      || !workers.projectWorkerWorkspace(session.header.cwd)) return false;
  if (isDirectProjectChat(session)) return true;
  if (isProjectChat(session) || eventsFrom(session).some(event => event.type === 'user/message')) return false;
  appendPluginRecord(session, projectChatEvent, { version: 2, ...(worktree && { worktree }) });
  if (worktree) session.append('workspace-root/change', { cwd: worktree });
  rememberProjectModel(resolved.agent);
  if (!await ctx.sessions.flush(session)) throw new WorkerError('项目会话的接话设置尚未保存。', 503);
  return true;
}
