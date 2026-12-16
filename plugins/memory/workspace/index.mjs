import { isAbsolute, relative } from 'node:path';

export function createWorkspaceMemoryScope({ workspaceRegistry, sessionQuery, isProjectSession, readHistory }) {
  function get(workspaceId) {
    const workspace = workspaceRegistry.get(workspaceId);
    if (!workspace) return;
    // Archiving disables new turns. The conversation remains a source until it leaves the workspace.
    return { id: workspace.id, title: workspace.title, path: workspace.path, conversationIds: [...workspace.sessionIds] };
  }

  async function read(workspaceId, conversationId, signal) {
    const scope = get(workspaceId);
    if (!scope?.conversationIds.includes(conversationId)) return;
    signal?.throwIfAborted();
    using observation = await sessionQuery.observeSession(conversationId, { projectionMode: 'none', signal });
    const { header, events, inheritedEventCount = 0 } = observation;
    if (header.origin === 'subagent' || typeof header.cwd !== 'string' || !isAbsolute(header.cwd)
        || relative(scope.path, header.cwd) !== '' || !isProjectSession({ events: events.slice(inheritedEventCount) })) return;
    const data = await readHistory(conversationId, scope.path, signal);
    signal?.throwIfAborted();
    const current = get(workspaceId);
    if (!data || current?.path !== scope.path || !current.conversationIds.includes(conversationId)) return;
    const entries = data.entries.filter(row => !row.inherited && !row.partial && row.text?.trim()
      && (row.type === 'user' || row.type === 'assistant')).map(row => ({
      id: row.id, role: row.type, occurredAt: row.at, text: row.text,
    }));
    const byId = new Map(entries.map(row => [row.id, row]));
    const turns = (data.turns ?? []).map(turn => ({ ...turn,
      entries: turn.entries.map(row => byId.get(row.id)).filter(Boolean),
    })).filter(turn => turn.entries.some(row => row.role === 'user'));
    return { complete: data.complete, entries, turns };
  }

  function forConversation(conversationId) {
    const workspace = workspaceRegistry.list().find(item => item.sessionIds.includes(conversationId));
    const scope = workspace && get(workspace.id);
    if (scope?.conversationIds.includes(conversationId)) return scope;
  }

  return { get, read, forConversation, workspaceIds: () => workspaceRegistry.list().map(workspace => workspace.id) };
}
