import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rmdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, parse } from 'node:path';
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain';
import { realpathNormalize } from '@deepseek-ai/dsh-workspace';
import { z } from 'zod';

const inputSchema = z.object({
  path: z.string().min(1),
  title: z.string().trim().max(200).default(''),
  note: z.string().trim().min(1).max(4000),
});
const workspaceIdentity = z.object({ path: z.string(), workspaceId: z.string().optional() });
const projectDomain = defineDomain({
  name: 'workpai_projects',
  version: 1,
  tables: { notes: domainTable(z.union([
    workspaceIdentity.extend({ note: inputSchema.shape.note }),
    workspaceIdentity.extend({ kind: z.literal('standalone') }),
  ])) },
});
const keyOf = path => createHash('sha256').update(path).digest('hex');
const failure = (code, message) => ({ ok: false, error: { code, message, details: {} } });
const success = value => ({ ok: true, value });
const notesPath = '/api/workspace/project-notes';
const noteResponse = (data, status = 200) => Response.json(data, { status, headers: { 'cache-control': 'no-store' } });

function createdWorkspace({ id, path, title, sessionIds, createdAt, updatedAt }, created) {
  return success({ workspace: { workspaceId: id, path, title, sessionIds: [...sessionIds], createdAt, updatedAt }, created });
}

export async function createWorkspaceProjects(ctx, reconcileProjectAssistants = () => {}, reviews,
  { chatsRoot = join(homedir(), 'WorkPai', 'Chats'), hasHistory = () => true } = {}) {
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

  function isStandalone(workspace) {
    if (!workspace) return false;
    const record = notes.get(keyOf(workspace.path));
    return record?.kind === 'standalone' && (!record.workspaceId || record.workspaceId === workspace.id);
  }

  function standaloneIds() {
    return registry.list().filter(isStandalone).map(workspace => workspace.id);
  }

  function findNote({ id, path }) {
    const saved = notes.get(keyOf(path));
    return saved?.note && (!saved.workspaceId || saved.workspaceId === id) ? saved.note : '';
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
      const ids = standaloneIds();
      return noteResponse({ notes: projects, ...(ids.length && { standaloneIds: ids }) });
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
      if (!workspace || isStandalone(workspace)) return noteResponse({ error: '找不到该项目。' }, 404);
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

  async function createStandalone(reusableIds = []) {
    // DSH needs an existing cwd even for an empty composer. Only reuse a client
    // blank after checking the Worker history and the live registry as well.
    for (const id of reusableIds) {
      const workspace = registry.get(id);
      if (!isStandalone(workspace) || workspace.sessionIds.length > 1) continue;
      const [session] = workspace.sessionIds;
      if (session && (registry.archivedSessionIds.includes(session) || hasHistory(session))) continue;
      const path = await realpathNormalize(workspace.path).catch(() => undefined);
      if (path === workspace.path && (await stat(path).catch(() => undefined))?.isDirectory()) {
        return createdWorkspace(workspace, false);
      }
    }
    const now = new Date();
    const local = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString();
    const name = [local.slice(0, 10), local.slice(11, 19).replaceAll(':', ''), randomUUID().slice(0, 8)].join('_');
    const monthDirectory = join(chatsRoot, local.slice(0, 4), local.slice(5, 7));
    await mkdir(monthDirectory, { recursive: true });
    const directory = join(monthDirectory, name);
    await mkdir(directory);
    try {
      return await registerWorkspace(await realpathNormalize(directory), name, { kind: 'standalone' });
    } catch (error) {
      // Remove only the empty directory created by this failed attempt.
      await rmdir(directory).catch(() => {});
      throw error;
    }
  }

  async function create(input) {
    if (input?.kind === 'standalone') {
      const ids = z.array(z.string()).safeParse(input.reusableIds ?? []);
      return createStandalone(ids.success ? ids.data : []);
    }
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

    return registerWorkspace(canonical, name, { note });
  }

  async function registerWorkspace(canonical, name, metadata) {
    // Persist the type before DSH publishes the new workspace to subscribers.
    const key = keyOf(canonical);
    const record = { path: canonical, ...metadata };
    await notes.put(key, record);
    let workspace;
    try {
      workspace = await registry.create(canonical, name);
    } catch (error) {
      await reconcileNotes();
      throw error;
    }
    try {
      await notes.put(key, { ...record, workspaceId: workspace.id });
    } catch (error) {
      ctx.logger.warn('Project created with a pending note link: %s', error);
    }
    return createdWorkspace(workspace, true);
  }

  return {
    note: findNote, isStandalone, standaloneIds,
    createStandalone() {
      return enqueue(async () => {
        const result = await createStandalone();
        return registry.get(result.value.workspace.workspaceId);
      });
    },
    createDelegatedChat(sessionId, check) {
      return enqueue(async () => {
        check();
        // Retries use the same inbox-derived session ID, including after a restart.
        const existing = registry.list().find(row => row.sessionIds.includes(sessionId));
        if (existing) {
          if (!isStandalone(existing) || existing.sessionIds.length !== 1 || registry.archivedSessionIds.includes(sessionId)) {
            throw new Error('本次交办的会话已变化，请重新确认。');
          }
          return existing;
        }
        const result = await createStandalone();
        const { workspaceId, path } = result.value.workspace;
        try {
          check();
          const created = await ctx.sessionController.create({ workspaceId, sessionId });
          if (created.sessionId !== sessionId) throw new Error('创建临时会话失败。');
          return registry.get(workspaceId);
        } catch (error) {
          if (registry.get(workspaceId)?.sessionIds.length === 0) {
            await registry.delete(workspaceId);
            await notes.delete(keyOf(path));
            await rmdir(path).catch(() => {});
          }
          throw error;
        }
      });
    },
    createChatSession(workspace, envelope, forward) {
      // Serialize the check and attachment so overlapping requests cannot turn a
      // single-chat workspace into a shared one.
      return enqueue(async () => {
        const { sessionId } = envelope.payload.args.request;
        if (workspace.sessionIds.length && (!workspace.sessionIds.includes(sessionId)
            || registry.archivedSessionIds.includes(sessionId) || hasHistory(sessionId))) {
          return Response.json({ type: 'server-response', rpcId: envelope.rpcId,
            result: failure('gateway/bad-request', '请新建临时会话。') });
        }
        return forward();
      });
    },
    removeEmptyChat(id) {
      return enqueue(async () => {
        const workspace = registry.get(id);
        if (!isStandalone(workspace) || workspace.sessionIds.length) return;
        await registry.delete(id);
        await notes.delete(keyOf(workspace.path));
        await reconcileProjectAssistants();
      });
    },
    register(input) {
      return enqueue(async () => {
        await reconcileNotes();
        const result = await create(input);
        if (!result.ok) throw new Error(result.error.message);
        return registry.get(result.value.workspace.workspaceId);
      });
    },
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
            if (isStandalone(registry.get(id))) return reply(failure('gateway/bad-request', '请从会话菜单归档会话。'));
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
