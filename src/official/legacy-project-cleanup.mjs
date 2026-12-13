import { writeFile } from 'node:fs/promises';
import { prepareStartupMarker } from './data-directory.mjs';
import { isExecutorChild } from './executor-identity.mjs';
import { isDirectProjectChat, isProjectChat } from './project-chat.mjs';
import { isGlobalRouter } from '../../plugins/global-router/index.mjs';

export async function retireLegacyProjectChats(ctx, workers, archiveDeletion, taskChats, dataRoot) {
  const { path, completed } = await prepareStartupMarker(dataRoot, 'legacy-project-chat-retired');
  if (completed) return;
  const records = await ctx.sessionPersistence.list();
  const projects = ctx.workspaceRegistry.list();
  const projectIds = new Set(projects.flatMap(project => [...project.sessionIds]));
  const projectPaths = new Set(projects.map(project => project.path));
  const knownLegacy = workers.legacyConversationIds();
  const targets = new Set([...knownLegacy].filter(id => !isGlobalRouter(id)));
  for (const { header } of records) {
    const { id, origin } = header;
    if (isGlobalRouter(id) || origin === 'subagent' || isExecutorChild(header)) {
      targets.delete(id);
      continue;
    }
    const { events } = await ctx.sessionQuery.readSession(id);
    if (isDirectProjectChat({ events })) targets.delete(id);
    else if (projectIds.has(id) || isProjectChat({ events })
      || (projectPaths.has(header.cwd) && events.some(event => event.type === 'plugin:workpai/assistant-input-mode'))) targets.add(id);
  }
  await workers.stopLegacyWork(targets);
  for (const id of targets) await archiveDeletion.deleteConfirmed(id);
  await workers.retireLegacyWork(targets);
  taskChats.clearLegacyConversations();
  await writeFile(path, `${targets.size}\n`, { flag: 'wx' });
}
