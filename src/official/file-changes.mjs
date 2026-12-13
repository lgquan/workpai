import { randomUUID } from 'node:crypto';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { appendPluginRecord } from '@deepseek-ai/dsh-session';
import { apply as applyRecorder, Config as recorderConfig } from '@deepseek-ai/dsh-workspace-changes';

export const fileChangesEvent = 'plugin:workpai/file-changes';
const diffBudget = 256 * 1024;

function within(cwd, path) {
  const local = relative(cwd, resolve(cwd, path));
  return local !== '' && !isAbsolute(local) && local !== '..' && !local.startsWith(`..${sep}`);
}

export async function readFileChanges(service, id, seq, signal, cwd) {
  const summary = service?.summary(id, seq);
  if (!summary?.total) return;
  const files = [];
  const diffs = [];
  let budget = diffBudget;
  for (const [index, file] of summary.files.entries()) {
    if (cwd && !within(cwd, file.path)) continue;
    files.push(file);
    // Keep the summary even when a full comparison cannot fit in the transcript.
    let diff;
    if (budget > 0) {
      try { diff = await service.diff(id, seq, index, signal); }
      catch { signal.throwIfAborted(); }
    }
    const bytes = diff ? Buffer.byteLength(JSON.stringify(diff)) : 0;
    if (bytes > budget) diff = { kind: 'oversized', path: file.path, display: file.display };
    else budget -= bytes;
    diffs.push(diff ?? null);
  }
  if (!files.length) return;
  const counts = files.length === summary.files.length ? summary : {
    total: files.length,
    added: files.reduce((sum, file) => sum + file.added, 0),
    deleted: files.reduce((sum, file) => sum + file.deleted, 0),
  };
  return { summary: { files, total: counts.total, added: counts.added, deleted: counts.deleted }, diffs };
}

// Adapt Claude's hooks to DSH's recorder without registering a second Agent or running a model.
export function createExternalFileRecorder(ctx) {
  const listeners = new Map();
  let service;
  let dispose;
  applyRecorder({
    subprocess: ctx.subprocess, logger: ctx.logger, fs: { processPath: path => path },
    on: (type, listener) => listeners.set(type, listener),
    provide: (_name, value) => { service = value; },
    effect: callback => { dispose = callback(); },
  }, recorderConfig({}));
  const call = (type, ...args) => listeners.get(type)(...args);
  const next = async () => {};
  return {
    begin(cwd) {
      const id = randomUUID();
      const actor = {};
      let seq = 0;
      let lastRecord;
      const session = { id, header: { cwd }, append() { lastRecord = ++seq; return { seq }; } };
      const agent = { session };
      actor.agent = agent;
      const turn = 1;
      call('session/event', session, { type: 'turn/start', data: { turn } });
      return {
        async beforeMutation(path) {
          await call('tools/pre-execute', actor, next);
          if (path && within(cwd, path)) await call('fs/write-intent', path, actor, next);
        },
        settledTool() {
          call('session/event', session, { type: 'tool/result', seq: ++seq, data: { turn } });
        },
        async finish(signal) {
          await call('agent/turn-stopping', { agent, turn });
          if (lastRecord !== undefined) return readFileChanges(service, id, lastRecord, signal, cwd);
        },
        close: () => call('session/disposed', session),
      };
    },
    close: () => dispose(),
  };
}

export function appendFileChanges(session, turn, changes, { announce = true, reportId } = {}) {
  if (!changes?.summary?.total) return;
  const record = appendPluginRecord(session, fileChangesEvent, { turn, ...changes, ...(reportId && { reportId }) });
  if (announce) session.append('workspace/changes', { turn });
  return record;
}

function savedChanges(events, seq) {
  const event = events.find(item => item.seq === seq);
  if (event?.type === fileChangesEvent && event.ignorable) return event.data;
  if (event?.type === 'workspace/changes') {
    return events.findLast(item => item.type === fileChangesEvent && item.ignorable
      && !item.data.reportId && item.data.turn === event.data.turn)?.data;
  }
}

export async function serveFileChanges(ctx, request, pathname, params) {
  if (request.method !== 'GET' || !['/api/changes.summary', '/api/changes.diff'].includes(pathname)) return;
  const id = params.get('sessionId');
  const coordinate = key => /^\d+$/u.test(params.get(key) ?? '') && Number.isSafeInteger(Number(params.get(key)))
    ? Number(params.get(key)) : undefined;
  const seq = coordinate('seq');
  if (!id || seq === undefined) return;
  const live = ctx.sessions.get(id);
  // Native reviews are opened from a retained chat. Its replay is already available in the Host.
  if (!live) return;
  const record = savedChanges(live.snapshotEvents(), seq);
  if (!record?.summary) return;
  const value = pathname === '/api/changes.summary' ? { turn: record.turn, ...record.summary } : record.diffs?.[coordinate('index')];
  return value ? Response.json(value, { headers: { 'cache-control': 'no-store' } }) : new Response(null, { status: 404 });
}
