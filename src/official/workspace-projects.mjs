import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { basename, parse } from 'node:path';
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain';
import { realpathNormalize } from '@deepseek-ai/dsh-workspace';
import { z } from 'zod';

const inputSchema = z.object({
  path: z.string().min(1),
  title: z.string().trim().max(200).default(''),
  note: z.string().trim().min(1).max(4000),
});
const projectDomain = defineDomain({
  name: 'workpai_projects',
  version: 1,
  tables: { notes: domainTable(z.object({
    path: z.string(), note: inputSchema.shape.note, workspaceId: z.string().optional(),
  })) },
});
const keyOf = path => createHash('sha256').update(path).digest('hex');
const failure = (code, message) => ({ ok: false, error: { code, message, details: {} } });
const success = value => ({ ok: true, value });
const notesPath = '/api/workspace/project-notes';
const noteResponse = (data, status = 200) => Response.json(data, { status, headers: { 'cache-control': 'no-store' } });

function createdWorkspace({ id, path, title, sessionIds, createdAt, updatedAt }, created) {
  return success({ workspace: { workspaceId: id, path, title, sessionIds: [...sessionIds], createdAt, updatedAt }, created });
}

export async function createWorkspaceProjects(ctx, reconcileProjectAssistants = () => {}, reviews) {
  const registry = ctx.workspaceRegistry;
  const notes = (await ctx.storageDomain.open(projectDomain)).table('notes');
  let tail = Promise.resolve();

  async function reconcileNotes() {
    const idsByPath = new Map(registry.list().map(workspace => [workspace.path, workspace.id]));
    for (const [key, record] of notes.entries()) {
      const id = idsByPath.get(record.path);
      if (!id || (record.workspaceId && record.workspaceId !== id)) await notes.delete(key);
      else if (!record.workspaceId) await notes.put(key, { ...record, workspaceId: id });
    }
  }

  await reconcileNotes();

  function enqueue(run) {
    const result = tail.then(run);
    tail = result.catch(() => {});
    return result;
  }

  function findNote({ id, path }) {
    const saved = notes.get(keyOf(path));
    return saved && (!saved.workspaceId || saved.workspaceId === id) ? saved.note : '';
  }

  async function handleNotes(request) {
    const id = new URL(request.url).searchParams.get('workspaceId');
    if (request.method === 'GET') {
      if (id !== null) {
        const workspace = registry.get(id);
        return workspace ? noteResponse({ note: findNote(workspace) }) : noteResponse({ error: '找不到该项目。' }, 404);
      }
      const projects = registry.list().flatMap(workspace => {
        const note = findNote(workspace);
        return note ? [{ workspaceId: workspace.id, note }] : [];
      });
      return noteResponse({ notes: projects });
    }
    if (request.method !== 'PUT') return new Response(null, { status: 405, headers: { allow: 'GET, PUT' } });
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return noteResponse({ error: '请求格式无效。' }, 415);
    }
    const input = await request.json().catch(() => null);
    const parsed = inputSchema.shape.note.safeParse(input?.note);
    if (!parsed.success) return noteResponse({ error: '请填写备注，最多 4000 字。' }, 400);
    return enqueue(async () => {
      request.signal.throwIfAborted();
      const workspace = registry.get(id);
      if (!workspace) return noteResponse({ error: '找不到该项目。' }, 404);
      const { path } = workspace;
      try {
        await notes.put(keyOf(path), { path, workspaceId: id, note: parsed.data });
        return noteResponse({ note: parsed.data });
      } catch (error) {
        ctx.logger.warn('Could not save project note: %s', error);
        return noteResponse({ error: '无法保存备注，请重试。' }, 500);
      }
    });
  }

  async function create(input) {
    const parsed = inputSchema.safeParse(input);
    if (!parsed.success) {
      return failure('gateway/bad-request', '请选择项目文件夹并填写备注。备注最多 4000 字，项目名称最多 200 字。');
    }
    const { path, title, note } = parsed.data;
    let canonical;
    try {
      canonical = await realpathNormalize(path);
      if (!(await stat(canonical)).isDirectory()) throw new Error('Expected a directory');
    } catch {
      return failure('workspace/invalid-path', '无法打开所选文件夹，请重新选择。');
    }

    const key = keyOf(canonical);
    const name = title || basename(path) || parse(path).root;
    const workspaces = registry.list();
    const existing = workspaces.find(workspace => workspace.path === canonical);
    if (existing) {
      const saved = notes.get(key);
      if (saved?.workspaceId === existing.id && saved.note === note && existing.title === name) {
        return createdWorkspace(existing, false);
      }
      return failure('workspace/name-conflict', '这个文件夹已经添加为项目。');
    }
    if (title && workspaces.some(workspace => workspace.title === title)) {
      return failure('workspace/name-conflict', '这个项目名称已被使用。');
    }

    // Write the note first so a stopped process cannot leave a project without one.
    // Reconciliation either binds the pending note to the created project or removes it.
    await notes.put(key, { path: canonical, note });
    let workspace;
    try {
      workspace = await registry.create(canonical, name);
    } catch (error) {
      await reconcileNotes();
      throw error;
    }
    try {
      await notes.put(key, { path: canonical, note, workspaceId: workspace.id });
    } catch (error) {
      ctx.logger.warn('Project created with a pending note link: %s', error);
    }
    return createdWorkspace(workspace, true);
  }

  return {
    note: findNote,
    handle(request, pathname, forward) {
      if (pathname === notesPath) return handleNotes(request);
      if (request.method !== 'POST' || !['/api/workspace/create', '/api/workspace/delete', '/api/workspace/initializeDefault'].includes(pathname)) return;
      return (async () => {
        const envelope = await request.clone().json().catch(() => undefined);
        if (envelope?.type !== 'client-request' || envelope.method !== pathname.slice('/api/'.length)
            || typeof envelope.rpcId !== 'string') return new Response(null, { status: 400 });
        const reply = result => Response.json({ type: 'server-response', rpcId: envelope.rpcId, result });
        if (pathname === '/api/workspace/initializeDefault') return reply(success(undefined));
        return enqueue(async () => {
          request.signal.throwIfAborted();
          if (pathname === '/api/workspace/delete') {
            const id = envelope.payload?.args?.request?.workspaceId;
            if (typeof id === 'string' && registry.get(id)) {
              try { await reviews?.stageReviewArchive(id, request.signal); }
              catch (error) {
                if (request.signal.aborted) return new Response(null, { status: 499 });
                ctx.logger.warn('Could not preserve project reviews before removing the workspace: %s', error.name);
                return reply(failure('workspace/invalid-path', '暂时无法保留项目回顾，请重试。'));
              }
            }
            try { return await forward(request); }
            finally {
              try { if (typeof id === 'string') reviews?.settleReviewArchive(id); }
              catch (error) { ctx.logger.warn('Could not finalize project review history: %s', error.name); }
              try { await reconcileProjectAssistants(); }
              catch (error) { ctx.logger.warn('Could not clean up project assistants after deletion: %s', error); }
              try { await reconcileNotes(); }
              catch (error) { ctx.logger.warn('Could not reconcile project notes after deletion: %s', error); }
            }
          }
          try {
            await reconcileNotes();
            return reply(await create(envelope.payload?.args?.request));
          } catch (error) {
            ctx.logger.warn('Could not create a desktop project: %s', error);
            return reply(failure('workspace/invalid-path', '无法保存项目，请重试。'));
          }
        });
      })();
    },
    async close() { await tail; },
  };
}
