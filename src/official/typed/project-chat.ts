import { appendPluginRecord } from '@deepseek-ai/dsh-session-store';
import { z } from 'zod';
import { WorkerError } from './worker/errors.js';
import type {} from '@deepseek-ai/dsh-working-directory';
import type { PluginRecord, Session, SessionEvent } from '@deepseek-ai/dsh-session';
import type { ProjectionDefinition, SessionProjectionSummaryExcluded } from '@deepseek-ai/dsh-session-projection';
import type { DesktopContext, Workspace } from './host-services.js';
import type { Selection } from './worker/service-task.js';

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    [projectChatEvent]: { version: 2; worktree?: string };
  }
}
declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    workPaiWorktreeDirectory: SessionProjectionSummaryExcluded<string> | null;
  }
}

type EventView = { events?: readonly EventRow[]; snapshotEvents?(): readonly EventRow[] };
type EventRow = { type: string; data?: unknown };
type ProjectAgent = { session: Session; status?: string; model: { current(): Selection | undefined; select(selection: Selection): void } };
export interface ProjectPublisher {
  emit(name: 'api-session/added', summary: {
    sessionId: string; cwd?: string; updatedAt: number; agentAvailable: boolean; running: boolean;
    blank: boolean; formatStatus: 'current'; projections: { kind: 'sequenced' };
  }): void;
  sessionProjections: { snapshot(session: Session, keys: string[]): object };
}
type SessionItem = { sessionId: string; updatedAt?: number };
type Context = Pick<DesktopContext, 'workspaceRegistry' | 'sessions' | 'sessionController'>;

export const projectChatEvent = 'plugin:workpai/project-chat';
export const worktreeProjectionEvent = 'plugin:workpai/worktree-directory';
const worktreeSchema = z.string().nullable();
const worktreeRecord = z.object({ worktree: worktreeSchema.optional() });
export const projectWorktreeProjection = {
  key: 'workPaiWorktreeDirectory', stateVersion: 1, stateSchema: worktreeSchema, init: () => null,
  apply: (state, event: SessionEvent | PluginRecord) => event.type === projectChatEvent || event.type === worktreeProjectionEvent
    ? worktreeRecord.parse(event.data).worktree ?? null : state,
  wire: { viewSchema: worktreeSchema, view: state => state, summary: false },
} satisfies ProjectionDefinition<'workPaiWorktreeDirectory', string | null>;

function eventsFrom(view: EventView | undefined) {
  return view?.snapshotEvents?.() ?? view?.events ?? [];
}

export function isProjectChat(view: EventView | undefined) {
  return eventsFrom(view).some(event => event.type === projectChatEvent);
}

export function isDirectProjectChat(view: EventView | undefined) {
  return eventsFrom(view).some(event => event.type === projectChatEvent && typeof event.data === 'object'
    && event.data !== null && 'version' in event.data && event.data.version === 2);
}

export function rememberProjectModel(agent: ProjectAgent, previousSelection?: () => Selection | undefined) {
  if (eventsFrom(agent.session).some(event => event.type === 'model/selection' || event.type === 'request/header')) return false;
  const selection = previousSelection?.() ?? agent.model.current();
  if (!selection?.provider || !selection.model) return false;
  agent.model.select(selection);
  return true;
}

export function publishProjectChat(ctx: ProjectPublisher, agent: ProjectAgent, updatedAt: number) {
  const { session } = agent;
  ctx.emit('api-session/added', {
    sessionId: session.header.id, cwd: session.header.cwd, updatedAt,
    agentAvailable: true, running: agent.status === 'running', blank: false, formatStatus: 'current',
    projections: { kind: 'sequenced', ...ctx.sessionProjections.snapshot(session, ['title']) },
  });
}

export function reconcileProjectChatActivity(
  items: SessionItem[], workspaces: readonly Pick<Workspace, 'path' | 'sessionIds'>[], archivedSessionIds: readonly string[],
  latestActivityAt: (id: string, workspace: string) => number | undefined,
) {
  const archived = new Set(archivedSessionIds);
  const workspaceBySession = new Map(workspaces.flatMap(workspace => workspace.sessionIds
    .map(sessionId => [sessionId, workspace.path] as const)));
  let changed = false;
  for (const item of items) {
    const workspace = workspaceBySession.get(item.sessionId);
    if (!workspace || archived.has(item.sessionId)) continue;
    const updatedAt = latestActivityAt(item.sessionId, workspace);
    if (typeof updatedAt === 'number' && Number.isFinite(updatedAt) && (item.updatedAt === undefined || !Number.isFinite(item.updatedAt) || updatedAt > item.updatedAt)) {
      item.updatedAt = updatedAt;
      changed = true;
    }
  }
  if (changed) items.sort((left, right) => Number(right.updatedAt) - Number(left.updatedAt));
  return changed;
}

export async function enableProjectChat(
  ctx: Context, workers: { projectWorkerWorkspace(cwd: string): Workspace | undefined }, sessionId: string, worktree?: string,
) {
  const resolved = await ctx.sessionController.resolveAgent(sessionId);
  if ('error' in resolved) return false;
  const { session } = resolved.agent;
  if (!session.header.cwd || session.header.origin === 'subagent' || ctx.workspaceRegistry.archivedSessionIds.includes(sessionId)
      || !workers.projectWorkerWorkspace(session.header.cwd)) return false;
  if (isDirectProjectChat(session)) return true;
  if (isProjectChat(session) || eventsFrom(session).some(event => event.type === 'user/message')) return false;
  appendPluginRecord(session, projectChatEvent, { version: 2, ...(worktree && { worktree }) });
  if (worktree) session.append('workspace-root/change', { cwd: worktree });
  rememberProjectModel(resolved.agent);
  if (!await ctx.sessions.flush(session)) throw new WorkerError('项目会话的接话设置尚未保存。', 503);
  return true;
}
