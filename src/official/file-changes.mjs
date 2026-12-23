import { randomUUID } from 'node:crypto';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store';
import { apply as applyRecorder, Config as recorderConfig } from '@deepseek-ai/dsh-workspace-changes';
import { workspacePath } from './worker/workspace-path.mjs';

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
  return { summary: { cwd: summary.cwd, files, total: counts.total, added: counts.added, deleted: counts.deleted }, diffs };
}

// Adapt Claude's hooks to DSH's recorder without registering a second Agent or running a model.
export function createExternalFileRecorder(ctx) {
  const listeners = new Map();
  // Each synthetic session spans a single Worker turn, scoped to the actual
  // execution directory (including Git worktrees), outside the Host's registry.
  const workingDirectory = { get: session => session.header.cwd };
  let service;
  let dispose;
  applyRecorder({
    get: name => name === 'workingDirectory' ? workingDirectory : undefined,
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

// DSH's changes.open uses the recorder's in-memory summary. Worker turns
// replay a saved copy, so resolve the same coordinates against that copy.
async function openSavedChange(ctx, request, params, session, summary, index) {
  const action = params.get('action') ?? 'open';
  if (index === undefined || !['open', 'reveal'].includes(action)) return new Response(null, { status: 400 });
  const file = summary.files?.[index];
  const root = session.header.cwd;
  if (typeof root !== 'string' || !isAbsolute(root) || typeof summary.cwd !== 'string' || !isAbsolute(summary.cwd)
    || typeof file?.path !== 'string' || !within(summary.cwd, file.path)) return new Response(null, { status: 404 });
  const { signal } = request;
  try {
    signal.throwIfAborted();
    if (!ctx.desktopFiles.hostDesktop().available) return new Response(null, { status: 409 });
    const target = await workspacePath(root, resolve(summary.cwd, file.path), { directory: false });
    if (!target) return new Response(null, { status: 404 });
    const scope = { sessionId: session.id, workspaceRoot: summary.cwd };
    const { absolutePath: path } = await ctx.workspaceFiles.stat(scope, file.path, signal);
    if (path !== target) return new Response(null, { status: 422 });
    // Both desktopFiles methods verify the Host filesystem mapping before handoff.
    if (request.method === 'GET') {
      return Response.json(await ctx.desktopFiles.applications({ path }, signal), { headers: { 'cache-control': 'no-store' } });
    }
    const application = params.get('application');
    const options = { path };
    if (action === 'reveal') options.action = action;
    else if (application !== null) options.application = application;
    await ctx.desktopFiles.open(options, signal);
    return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
  } catch (error) {
    signal.throwIfAborted();
    const missing = ['workspace-file/not-found', 'workspace-file/not-regular-file', 'ENOENT', 'ENOTDIR'].includes(error?.code);
    return new Response(null, { status: missing ? 404 : 500 });
  }
}

export async function serveFileChanges(ctx, request, pathname, params) {
  const open = pathname === '/api/changes.open';
  if (!open && !['/api/changes.summary', '/api/changes.diff'].includes(pathname)) return;
  if (request.method !== 'GET' && !(open && request.method === 'POST')) return;
  if (request.headers.get('sec-fetch-site')?.toLowerCase() === 'cross-site') return new Response(null, { status: 403 });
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
  // Pre-0.3 transcripts carry relative paths without the turn directory.
  // Their replay session is already bound to the Worker execution directory.
  const summary = { turn: record.turn, ...record.summary, cwd: record.summary.cwd ?? live.header.cwd };
  if (open) return openSavedChange(ctx, request, params, live, summary, coordinate('index'));
  const value = pathname === '/api/changes.summary' ? summary : record.diffs?.[coordinate('index')];
  return value ? Response.json(value, { headers: { 'cache-control': 'no-store' } }) : new Response(null, { status: 404 });
}
