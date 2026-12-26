import type { DesktopContext, HostBindings, HostService } from './host-services.js';
import { hasText, objectRecord } from './worker/gateway-values.js';

export type WorkerCompletion = { conversationId: string; title?: string; preview?: string };
type ReplySource = Pick<HostService<'createWorkerService'>, 'projectRun'> & Pick<HostBindings, 'parseSpeechTags'>;

function replyPreview(source: ReplySource, directory: string, conversationId: string, runId: string) {
  try {
    // The next queued turn may have started. Only read the committed result of this run.
    const run = source.projectRun(directory, conversationId, runId);
    if (run?.status !== 'completed' || !run.reply) return;
    const lines = source.parseSpeechTags(run.reply).text.split(/[\r\n\u2028\u2029]+/u)
      .map(line => line.replace(/[\s\p{Cc}]+/gu, ' ').trim()
        .replace(/^#{1,6} /u, '').replace(/!?\[([^\]]*)\]\([^)]*\)/gu, '$1')
        .replace(/\*\*([^*]+)\*\*|`([^`]+)`/gu, '$1$2').trim())
      .filter(Boolean).slice(0, 2);
    const text = lines.join('\n');
    const chars = Array.from(text);
    return chars.length > 160 ? chars.slice(0, 159).join('').trimEnd() + '…' : text;
  } catch {
    // Missing result data must not suppress the completion notice or its taskbar badge.
    return;
  }
}

export function createWorkerCompletions(
  ctx: Pick<DesktopContext, 'workspaceRegistry' | 'sessions' | 'sessionQuery'>,
  notify: (notice: WorkerCompletion) => void,
  source: ReplySource,
) {
  // Only live submissions can produce a notification. A queued turn has its
  // own receipt even if the conversation stays busy after the preceding turn.
  const pending = new Map<string, { conversationId: string; directory: string }>();
  const recent = new Set<string>();
  function available(id: string) {
    return !ctx.workspaceRegistry.archivedSessionIds.includes(id)
      && ctx.workspaceRegistry.list().some(row => row.sessionIds.includes(id));
  }
  async function changed(conversationId: string, running: boolean, event?: unknown) {
    const receipt = objectRecord(event);
    const runId = receipt?.runId;
    if (receipt?.type === 'submitted') {
      if (receipt.desktop === true && hasText(receipt.directory) && hasText(runId) && !recent.has(runId)) {
        pending.set(runId, { conversationId, directory: receipt.directory });
      }
      return;
    }
    if (event !== undefined && (receipt?.type !== 'completed' || !hasText(receipt.messageId) || !hasText(runId))) return;
    const completed = hasText(runId) && pending.get(runId);
    if (!running && pending.size) {
      // Failure and cancellation also publish the idle state, without a success receipt.
      for (const [id, session] of pending) if (session.conversationId === conversationId) pending.delete(id);
    }
    if (!completed || completed.conversationId !== conversationId) return;
    pending.delete(runId);
    if (!available(conversationId)) return;
    // A follow-up may also deliver a report to Marina after this receipt.
    // Keep only recent IDs, never the prompts or replies.
    recent.add(runId);
    if (recent.size > 256) recent.delete(recent.values().next().value!);
    const preview = replyPreview(source, completed.directory, conversationId, runId);
    const session = ctx.sessions.get(conversationId);
    let name = session?.snapshotEvents().findLast(event => event.type === 'session/title')?.data.title;
    if (!session) {
      // Background sessions may already have left the live session cache.
      try {
        using saved = await ctx.sessionQuery.observeSession(conversationId, {
          projectionMode: 'none', signal: AbortSignal.timeout(1000),
        });
        name = saved.events.findLast(event => event.type === 'session/title')?.data.title;
      } catch { /* Keep the notification usable without a saved title. */ }
      if (!available(conversationId)) return;
    }
    const title = name?.replace(/[\s\p{Cc}]+/gu, ' ').trim();
    notify({ conversationId, ...(title && { title: Array.from(title).slice(0, 64).join('') }), ...(preview && { preview }) });
  }
  return { changed, handled: (runId: string) => recent.has(runId) };
}
