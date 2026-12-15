import { createHash } from 'node:crypto';
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain';
import { z } from 'zod';

const watch = z.object({
  workspaceId: z.string(), directory: z.string(), conversationId: z.string(), runId: z.string(),
  title: z.string().max(180).optional(), origin: z.string(), destination: z.string(), lastEvent: z.string().optional(),
});
const domain = defineDomain({ name: 'workpai_project_monitor', version: 1,
  tables: { watches: domainTable(z.array(watch)) } });

function eventKey(run) {
  if (run.phase === 'question') return 'question:' + run.questions.map(item => item.id).join(',');
  if (run.phase === 'approval') return 'approval:' + run.approvalIds.join(',');
  if (['completed', 'failed', 'cancelled', 'interrupted'].includes(run.status)) return run.status;
}

// Worker SQLite owns run state. Persist only the subscriptions and delivery cursors.
export async function createTaskMonitor(ctx, { read, deliver }) {
  const table = (await ctx.storageDomain.open(domain)).table('watches');
  let watches = table.get('active') ?? [];
  let closed = false;
  let tail = Promise.resolve();
  let scheduled;
  const sending = new Map();

  function edit(change) {
    const operation = tail.then(async () => {
      const next = change(watches);
      await table.put('active', next);
      watches = next;
    });
    tail = operation.catch(() => {});
    return operation;
  }

  async function check(item) {
    const current = () => !closed && watches.includes(item);
    const remove = () => edit(rows => rows.filter(row => row !== item));
    const run = read(item);
    if (!run) return remove();
    const key = eventKey(run);
    if (!key || key === item.lastEvent) return;
    const clientId = createHash('sha256').update(JSON.stringify([item.destination, item.runId, key])).digest('hex');
    const valid = () => current() && eventKey(read(item) ?? {}) === key;
    const outcome = await deliver(item, run, clientId, valid);
    if (!current() || outcome === 'retry') return;
    if (outcome === 'expired' || !key.includes(':')) return remove();
    await edit(rows => rows.map(row => row === item ? { ...row, lastEvent: key } : row));
  }

  function refresh(conversationId) {
    if (closed || !watches.some(row => !conversationId || row.conversationId === conversationId) || scheduled) return;
    scheduled = setTimeout(() => {
      scheduled = undefined;
      for (const row of watches) {
        if (sending.has(row)) continue;
        const job = check(row).catch(error => ctx.logger.warn('Marina follow-up deferred: %s', error.name))
          .finally(() => sending.delete(row));
        sending.set(row, job);
      }
    }, 120);
    scheduled.unref();
  }

  const dispose = [ctx.on('workpai/project-worker-changed', id => refresh(id)),
    ctx.on('workpai/session-deleted', id => refresh(id)), ctx.on('workpai/workspaces-changed', () => refresh())];
  // Recover missed wakeups, including a worker interrupted while the host was closed.
  const retry = setInterval(refresh, 30_000);
  retry.unref();
  refresh();
  return {
    refresh,
    isFollowing(workspace, conversationId) {
      return watches.some(item => item.workspaceId === workspace.id && item.directory === workspace.path
        && item.conversationId === conversationId);
    },
    async follow(input) {
      const item = watch.parse(input);
      await edit(rows => rows.some(row => row.runId === item.runId && row.destination === item.destination)
        ? rows : [...rows, item]);
      refresh();
    },
    async cancel(runId, destination) {
      await edit(rows => rows.filter(row => row.runId !== runId || row.destination !== destination));
    },
    async close() {
      closed = true;
      clearInterval(retry);
      clearTimeout(scheduled);
      for (const stop of dispose) stop();
      await Promise.allSettled([...sending.values(), tail]);
    },
  };
}
