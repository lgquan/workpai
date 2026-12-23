import { createHash } from 'node:crypto';
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain';
import { z } from 'zod';

const watch = z.object({
  workspaceId: z.string(), directory: z.string(), conversationId: z.string(), runId: z.string(),
  title: z.string().max(180).optional(), origin: z.string(), destination: z.string(), lastEvent: z.string().optional(),
  lastAlert: z.string().optional(), fallbackEvent: z.string().optional(),
});
const domain = defineDomain({ name: 'workpai_project_monitor', version: 1,
  tables: { watches: domainTable(z.array(watch)) } });

function eventKey(run) {
  if (['completed', 'failed', 'cancelled', 'interrupted'].includes(run.status)) return run.status;
  if (run.phase === 'question') return 'question:' + run.questions.map(item => item.id).join(',');
  if (run.phase === 'approval') return 'approval:' + run.approvalIds.join(',');
  if (run.health?.alertId) return 'health:' + run.health.alertId;
}

// Worker SQLite owns run state. Persist only the subscriptions and delivery cursors.
export async function createTaskMonitor(ctx, { read, deliver, onChoice }) {
  const table = (await ctx.storageDomain.open(domain)).table('watches');
  let watches = table.get('active') ?? [];
  let closed = false;
  let tail = Promise.resolve();
  let scheduled;
  const sending = new Map();
  const preparing = new Set();
  const deferred = new WeakMap();
  const acknowledged = new WeakMap();

  function edit(change) {
    const operation = tail.then(async () => {
      const next = change(watches);
      if (next === watches) return;
      await table.put('active', next);
      watches = next;
      for (const [item, job] of sending) {
        if (job.valid && !watches.includes(item)) job.controller.abort('invalidated');
      }
    });
    tail = operation.catch(() => {});
    return operation;
  }

  // An acknowledged notification must not run again because its cursor write
  // failed. Match the original object so a later subscription is independent.
  async function persistDelivery(item, next) {
    acknowledged.set(item, next);
    await edit(rows => {
      if (!rows.includes(item)) return rows;
      return next ? rows.map(row => row === item ? next : row) : rows.filter(row => row !== item);
    });
    acknowledged.delete(item);
    if (next && watches.includes(next)) refresh(next.conversationId);
  }

  async function check(item, job) {
    if (acknowledged.has(item)) return persistDelivery(item, acknowledged.get(item));
    const { signal } = job.controller;
    const current = () => !closed && !signal.aborted && watches.includes(item);
    const run = read(item);
    if (!run) return edit(rows => rows.filter(row => row !== item));
    const key = eventKey(run);
    if (!key || key === item.lastEvent || key === item.lastAlert) return;
    if (deferred.get(item) === key) return;
    const clientId = createHash('sha256').update(JSON.stringify([item.destination, item.runId, key])).digest('hex');
    const valid = () => current() && eventKey(read(item) ?? {}) === key;
    job.valid = valid;
    let outcome;
    try {
      outcome = await deliver(item, run, clientId, valid, signal);
    } finally {
      job.valid = undefined;
      if (current() && (!outcome || outcome === 'retry')) deferred.set(item, key);
    }
    if (!current() || !outcome || outcome === 'retry') return;
    if (outcome === 'retry-fallback') {
      if (item.fallbackEvent === clientId) {
        deferred.set(item, key);
      } else {
        const pending = { ...item, fallbackEvent: clientId };
        deferred.set(pending, key);
        await persistDelivery(item, pending);
      }
      return;
    }
    if (outcome === 'expired' || !key.includes(':')) return persistDelivery(item, null);
    const cursor = key.startsWith('health:') ? 'lastAlert' : 'lastEvent';
    await persistDelivery(item, { ...item, [cursor]: key });
  }

  async function subscribe(input, reserve, validate) {
    const item = watch.parse(input);
    // Cover the gap before the serialized storage write makes this watch visible.
    preparing.add(item);
    await edit(rows => {
      if (closed) throw new Error('Marina 跟进服务已关闭。');
      validate?.();
      onChoice?.(item.runId);
      const sameRun = row => row.runId === item.runId && row.conversationId === item.conversationId;
      const existing = rows.find(row => sameRun(row) && row.destination === item.destination
        && (reserve || read(row)));
      if (reserve) return existing ? rows : [...rows, item];
      // Swap channels in one write. Retain the cursor when reselecting the same
      // destination, including when older data holds more than one subscription.
      const retained = rows.filter(row => !sameRun(row) || row === existing);
      if (!existing) return [...retained, item];
      return retained.length === rows.length ? rows : retained;
    }).finally(() => {
      if (!reserve || !watches.includes(item)) preparing.delete(item);
    });
    refresh();
    return () => {
      if (preparing.delete(item)) refresh();
      return watches.some(row => row.runId === item.runId && row.destination === item.destination);
    };
  }

  function refresh(conversationId, retryDeferred = false) {
    if (retryDeferred) {
      for (const row of watches) {
        if (!conversationId || row.conversationId === conversationId) deferred.delete(row);
      }
    }
    if (closed || !watches.some(row => !conversationId || row.conversationId === conversationId) || scheduled) return;
    scheduled = setTimeout(() => {
      scheduled = undefined;
      for (const row of watches) {
        if (preparing.has(row)) continue;
        const active = sending.get(row);
        if (active) {
          try {
            if (active.valid && !active.valid()) active.controller.abort('invalidated');
          } catch (error) { ctx.logger.warn('Marina follow-up check deferred: %s', error.name); }
          continue;
        }
        const job = { controller: new AbortController() };
        sending.set(row, job);
        job.done = check(row, job).catch(error => {
          if (!job.controller.signal.aborted) ctx.logger.warn('Marina follow-up deferred: %s', error.name);
        }).finally(() => {
          sending.delete(row);
          if (job.controller.signal.aborted && watches.includes(row)) refresh();
        });
      }
    }, 120);
    scheduled.unref();
  }

  const dispose = [ctx.on('workpai/project-worker-changed', id => refresh(id)),
    ctx.on('workpai/session-deleted', id => refresh(id)), ctx.on('workpai/workspaces-changed', () => refresh())];
  // Recover missed wakeups, including a worker interrupted while the host was closed.
  const retry = setInterval(() => refresh(undefined, true), 30_000);
  retry.unref();
  refresh();
  return {
    refresh: conversationId => refresh(conversationId, true),
    hasPending(matchesOrigin) {
      for (const item of preparing) {
        if (matchesOrigin(item.origin)) return true;
      }
      // Active watches include questions, approvals and reports awaiting delivery or retry.
      return watches.some(item => matchesOrigin(item.origin));
    },
    isFollowing(workspace, conversationId) {
      return watches.some(item => item.workspaceId === workspace.id && item.directory === workspace.path
        && item.conversationId === conversationId);
    },
    // Reserve before submitting to Worker SQLite. On restart an unused reservation
    // is dropped by the ordinary missing-run check, without creating any work.
    reserve: input => subscribe(input, true),
    destination(runId, channel) {
      return watches.find(row => row.runId === runId
        && (!channel || (row.destination === 'desktop' ? 'desktop' : 'wechat') === channel) && read(row))?.destination;
    },
    async follow(input, validate) { await subscribe(input, false, validate); },
    async cancel(runId, destination) {
      onChoice?.(runId);
      await edit(rows => rows.filter(row => row.runId !== runId || (destination !== undefined && row.destination !== destination)));
    },
    async close() {
      closed = true;
      clearInterval(retry);
      clearTimeout(scheduled);
      for (const stop of dispose) stop();
      const jobs = [...sending.values()];
      for (const job of jobs) job.controller.abort('closing');
      await Promise.allSettled([...jobs.map(job => job.done), tail]);
    },
  };
}
