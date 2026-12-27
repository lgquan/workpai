import { basename, relative } from 'node:path';
import type { DesktopContext, HostService } from './host-services.js';
import { projectChatEvent } from './project-chat.js';
import { changesRange, type createWorkspaceChanges } from './workspace-changes.js';

const unavailable = (status: number) => Response.json({ error: '此项目会话的工作目录不可用。' },
  { status, headers: { 'cache-control': 'no-store' } });

export async function serveProjectChanges(request: Request,
  ctx: Pick<DesktopContext, 'workspaceRegistry' | 'sessions' | 'sessionQuery' | 'typert'>,
  projects: Pick<HostService<'createWorkspaceProjects'>, 'isStandalone'>,
  trees: Pick<HostService<'createProjectWorktrees'>, 'executionDirectory' | 'has'>,
  query: ReturnType<typeof createWorkspaceChanges>) {
  if (request.method !== 'GET') return unavailable(405);
  if (request.headers.get('sec-fetch-site') === 'cross-site') return unavailable(403);
  const { pathname, searchParams } = new URL(request.url);
  const allowed = pathname.endsWith('/summary') ? ['sessionId'] :
    pathname.endsWith('/files') ? ['sessionId', 'revision'] : ['sessionId', 'revision', 'fileId'];
  if (searchParams.has('range')) allowed.push('range');
  if (searchParams.size !== allowed.length || !allowed.every(key => searchParams.get(key)) || !changesRange(searchParams)) {
    return unavailable(400);
  }
  const id = searchParams.get('sessionId')!;
  const { workspaceRegistry } = ctx;
  const workspace = workspaceRegistry.list().find(item => item.sessionIds.includes(id));
  const valid = () => workspace && !workspaceRegistry.archivedSessionIds.includes(id)
    && !projects.isStandalone(workspace) && workspaceRegistry.list().some(item =>
      item.id === workspace.id && item.path === workspace.path && item.sessionIds.includes(id));
  if (!workspace || !valid()) return unavailable(404);
  try {
    // The registered chat is the authority, never the transient Claude view or a path on the wire.
    const live = ctx.sessions.get(id);
    using stored = live ? undefined : await ctx.sessionQuery.observeSession(id, { projectionMode: 'none', signal: request.signal });
    const events: readonly { type: string; data: unknown }[] = live?.snapshotEvents() ?? stored?.events ?? [];
    const marker = events.findLast(row => row.type === projectChatEvent)?.data;
    if (!marker || typeof marker !== 'object' || !('version' in marker) || marker.version !== 2) return unavailable(404);
    const expected = 'worktree' in marker ? marker.worktree : undefined;
    const directory = await trees.executionDirectory(id, workspace.path);
    if (trees.has(id) !== Boolean(expected) || (expected && (typeof expected !== 'string' || relative(expected, directory)))) {
      return unavailable(409);
    }
    const scope = await ctx.typert.lookups.get('workspaceFileScope')?.resolve(id);
    if (!scope?.workspaceRoot || relative(directory, scope.workspaceRoot) || !valid()) return unavailable(409);
    const result = await query(request, { sessionId: id, directory,
      ...(expected ? { projectName: basename(workspace.path), projectDirectory: workspace.path } : {}) });
    if (!valid() || relative(directory, await trees.executionDirectory(id, workspace.path))) return unavailable(409);
    return result;
  } catch {
    return unavailable(request.signal.aborted ? 499 : 409);
  }
}
