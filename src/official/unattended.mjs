import { createHash } from 'node:crypto';
import { relative } from 'node:path';
import { parseSpeechTags } from 'voice/call-text';
import { isDirectProjectChat } from './project-chat.mjs';

function preview(title, run) {
  const text = parseSpeechTags(run.reply ?? '').text.trim();
  const characters = Array.from(text);
  const excerpt = characters.length > 500 ? characters.slice(0, 500).join('') + '…' : text;
  return ['Marina · ' + (title?.trim().slice(0, 180) || 'WorkPai'), run.verification, excerpt].filter(Boolean).join('\n');
}

// A desktop submission can opt in once. Removing it is final, including when
// a manual follow-up is later cancelled. History and restarts never enroll it.
export function createUnattendedReminders(ctx, { workers, projects, wechat, watchIdle }) {
  const candidates = new Map();

  function discard(runId) {
    const item = candidates.get(runId);
    if (!item) return;
    candidates.delete(runId);
    item.controller?.abort();
    if (item.messageId) watchIdle(runId, false);
  }

  function reset() {
    for (const runId of candidates.keys()) discard(runId);
  }

  function available(item) {
    const { conversationId, directory, workspaceId, destination } = item;
    const workspace = ctx.workspaceRegistry.get(workspaceId);
    return destination === wechat.unattendedDestination()
      && workspace?.path === directory && workspace.sessionIds.includes(conversationId)
      && !ctx.workspaceRegistry.archivedSessionIds.includes(conversationId)
      && projects.accessibleConversationIds(workspaceId).includes(conversationId);
  }

  function changed(conversationId, running, event) {
    if (event?.type === 'submitted') {
      for (const [id, item] of candidates) {
        if (item.conversationId === conversationId && item.messageId) discard(id);
      }
      const destination = event.desktop && wechat.unattendedDestination();
      if (!destination || !watchIdle) return;
      const workspace = projects.workspaceFor(conversationId);
      if (!workspace || relative(workspace.path, event.directory)) return;
      const item = { conversationId, directory: workspace.path, workspaceId: workspace.id, destination };
      if (available(item)) candidates.set(event.runId, item);
      return;
    }
    if (running && !event) return;
    // Keep queued submissions independent. Only the completion that drains
    // the queue may start a wait, even if an earlier run finished successfully.
    for (const [id, item] of candidates) {
      if (item.conversationId !== conversationId || item.messageId) continue;
      if (event?.type === 'completed' && event.runId === id && !running && available(item)) {
        item.messageId = event.messageId;
        item.finishedAt = Date.now();
        watchIdle(id, true);
      } else if (!running || event?.runId === id) {
        discard(id);
      }
    }
  }

  async function idleResult(runId, idle) {
    const item = candidates.get(runId);
    if (!item?.messageId) return;
    if (!idle) return discard(runId);
    if (item.controller) return;
    const { conversationId, directory, destination } = item;
    item.controller = new AbortController();
    const { signal } = item.controller;
    function valid() {
      const age = Date.now() - item.finishedAt;
      return !signal.aborted && age >= 180_000 && age <= 195_000 && available(item)
        && !workers.projectWorkerRunning(conversationId);
    }
    try {
      if (!valid()) return;
      using observation = await ctx.sessionQuery.observeSession(conversationId, { projectionMode: 'none', signal });
      const { header, events, inheritedEventCount = 0 } = observation;
      if (!valid() || header.origin === 'subagent' || relative(directory, header.cwd)
          || !isDirectProjectChat({ events: events.slice(inheritedEventCount) })) return;
      const run = workers.projectRun(directory, conversationId, runId);
      if (run?.status !== 'completed' || !run.reply?.trim()) return;
      const title = events.findLast(event => event.type === 'session/title')?.data.title;
      const key = createHash('sha256').update(JSON.stringify([destination, runId, 'completed'])).digest('hex');
      await wechat.sendFollowup(destination, preview(title, run), key, valid, signal);
    } catch (error) {
      if (!signal.aborted) ctx.logger.warn('Unattended reminder unavailable: %s', error.name);
    } finally {
      discard(runId);
    }
  }

  function read(conversationId, messageId) {
    for (const [id, item] of candidates) {
      if (item.conversationId === conversationId && item.messageId === messageId) discard(id);
    }
  }

  const stop = ctx.on('domain/changed', change => {
    if (change.domain !== 'workspace' || !candidates.size) return;
    // Storage publishes the committed value before the registry refreshes its cache.
    for (const [id, item] of candidates) {
      if (change.table === '' && change.value?.archivedSessionIds?.includes(item.conversationId)) discard(id);
      if (change.table === 'workspaces' && change.key === item.workspaceId
          && (change.operation === 'deleted' || change.value?.path !== item.directory
            || !change.value.sessionIds.includes(item.conversationId))) discard(id);
    }
  });
  return { changed, read, discard, reset, idleResult, close() { stop(); reset(); } };
}
