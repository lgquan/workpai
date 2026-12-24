import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SessionId } from '@deepseek-ai/dsh-session';
import type { SessionHeader } from '@deepseek-ai/dsh-session';
import { z } from 'zod';
import { createLogVerifier, DeletionError, requireDirectory } from './verified-log.js';
import type { ArchiveLogs } from './verified-log.js';

type ExecutorTest = Parameters<typeof createLogVerifier>[2];
interface HostBindings {
  executorSessionId(parent: SessionId): string;
  standardExecutorSessionId(parent: SessionId): string;
  isExecutorChild: ExecutorTest;
  isStandardExecutor: ExecutorTest;
  WorkerError: new (message: string, status?: number) => Error & { status: number };
}
interface ArchiveContext {
  workspaceRegistry: {
    archivedSessionIds: readonly SessionId[];
    list(): readonly { id: string; sessionIds: readonly SessionId[]; detachSession(id: SessionId): unknown }[];
    archiveSession(id: SessionId): Promise<unknown>;
    unarchiveSession(id: SessionId): Promise<unknown>;
  };
  sessionPersistence: ArchiveLogs & {
    list(): Promise<readonly { header: Pick<SessionHeader, 'origin' | 'id' | 'parentSession'> }[]>;
    open(id: SessionId, mode: 'write'): Promise<{ close(): Promise<void> }>;
  };
  storageDomain: { get(name: 'session_projcache'): { table(name: 'sessions'): { delete(id: SessionId): unknown } } | undefined };
  screenVoice: { sessions: { values(): Iterable<{ info: { agentSessionId: SessionId; worker?: unknown } }> } };
  sessions: { get(id: SessionId): { header: Pick<SessionHeader, 'parentSession'> } | undefined };
  agents: { get(id: SessionId): unknown };
  on(name: 'workspace/session-unarchiving', handler: (event: { sessionId: SessionId }) => Promise<void>): () => void;
  emit(name: 'api-session/removed', id: SessionId): void;
  waterfall(name: 'workspace/session-activity', request: { sessionId: SessionId }, fallback: () => Promise<never[]>): Promise<readonly unknown[]>;
  logger: { warn(message: string, error: unknown): void };
}

type Workers = { hasPendingConversationWork(id: SessionId): boolean; deleteConversation(id: SessionId): Promise<unknown> };
type Cleanup = (id: SessionId) => Promise<unknown>;
type Deletion = { id: SessionId; entered: boolean; error?: unknown };
const sessionId = z.string().transform(id => SessionId(id));
const manifestSchema = z.object({
  id: sessionId, children: z.array(z.object({ id: sessionId, parentId: sessionId })),
});
type Manifest = z.infer<typeof manifestSchema>;
type Child = Manifest['children'][number];
type Stage = { suffix: string; directory?: string; staged?: boolean };
type ChildStage = Stage & Child & { executor?: boolean };
type Executor = { suffix: string; sessionId(parent: SessionId): string };

const deletePath = '/api/session-archive/';
const stagedName = /^([a-f0-9]{64})(-executor|-standard-executor|-child-[a-f0-9]{64})?$/u;
const manifestName = /^([a-f0-9]{64})-children\.json$/u;
const stagingKey = (id: SessionId) => createHash('sha256').update(id, 'utf16le').digest('hex');

async function entryAt(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
}

function sessionIdFrom(pathname: string) {
  try {
    const encoded = pathname.slice(deletePath.length);
    if (encoded.includes('/')) throw new Error();
    const id = decodeURIComponent(encoded);
    if (!id || id.length > 256 || /[\u0000-\u001f\u007f]/u.test(id)) throw new Error();
    return SessionId(id);
  } catch {
    throw new DeletionError('会话标识无效。', 400);
  }
}

export function bindArchiveDeletion(bindings: HostBindings) {
  const executors = [
    { suffix: '-executor', sessionId: bindings.executorSessionId },
    { suffix: '-standard-executor', sessionId: bindings.standardExecutorSessionId },
  ];
  return (
    ctx: ArchiveContext, home: string, workers: Workers, disposeWorkerViews?: Cleanup,
    releaseIdleAgent?: Cleanup, removeEmptyChat?: (workspace: string) => Promise<unknown>,
  ) => createArchiveDeletion(bindings, executors, ctx, home, workers, disposeWorkerViews, releaseIdleAgent, removeEmptyChat);
}

function createArchiveDeletion(
  { isExecutorChild, isStandardExecutor, WorkerError }: HostBindings, executors: readonly Executor[],
  ctx: ArchiveContext, home: string, workers: Workers, disposeWorkerViews?: Cleanup,
  releaseIdleAgent?: Cleanup, removeEmptyChat?: (workspace: string) => Promise<unknown>,
) {
  const registry = ctx.workspaceRegistry;
  const persistence = ctx.sessionPersistence;
  const root = join(home, 'sessions');
  const verifiedLog = createLogVerifier(persistence, root, isExecutorChild, isStandardExecutor);
  const staging = join(home, 'deleted-session-staging');
  const operations = new Map<SessionId, Promise<void>>();
  const confirmedDeletion = new AsyncLocalStorage<Deletion>();
  const stagedParents = new Set<string>();
  const stages = new Map<string, Set<string>>([['', stagedParents]]);
  for (const { suffix } of executors) stages.set(suffix, new Set());
  const manifests = new Map<string, Manifest>();
  const manifestPath = (key: string) => join(staging, `${key}-children.json`);
  const childSuffix = (id: SessionId) => `-child-${stagingKey(id)}`;

  function stageSet(suffix: string) {
    const set = stages.get(suffix) ?? new Set<string>();
    stages.set(suffix, set);
    return set;
  }

  function childrenFor(id: SessionId, key: string): ChildStage[] {
    return [...executors.map(({ suffix, sessionId }) => ({ id: SessionId(sessionId(id)), parentId: id, suffix, executor: true })),
      ...(manifests.get(key)?.children ?? []).map(child => ({ ...child, suffix: childSuffix(child.id) }))]
      .map(child => ({ ...child, staged: stages.get(child.suffix)?.has(key) }));
  }

  async function clearMetadata(id: SessionId) {
    await ctx.storageDomain.get('session_projcache')?.table('sessions').delete(id);
    for (const workspace of registry.list()) {
      await workspace.detachSession(id);
    }
    ctx.emit('api-session/removed', id);
  }

  async function requireIdle(id: SessionId, children: Child[], releaseHeld = false) {
    const sessionIds = new Set([id, ...children.map(child => child.id)]);
    const activity = [];
    for (const sessionId of sessionIds) activity.push(...await ctx.waterfall('workspace/session-activity', { sessionId }, async () => []));
    const voiceActive = [...ctx.screenVoice.sessions.values()].some(({ info }) => sessionIds.has(info.agentSessionId)
      || (info.worker && ctx.sessions.get(info.agentSessionId)?.header.parentSession === id));
    if (activity.length || workers.hasPendingConversationWork(id) || voiceActive) {
      throw new DeletionError('这条会话仍有任务、回报或通话，请结束后再删除。');
    }
    if (releaseHeld && releaseIdleAgent) {
      for (const sessionId of sessionIds) await releaseIdleAgent(sessionId);
    }
    if ([...sessionIds].some(sessionId => ctx.sessions.get(sessionId) || ctx.agents.get(sessionId))) {
      throw new DeletionError('这条会话仍由运行时持有。请从托盘退出 WorkPai，重开后直接在设置中删除。');
    }
  }

  async function discoverChildren(id: SessionId, key: string) {
    const found = new Map((manifests.get(key)?.children ?? []).map(child => [child.id, child]));
    const seen = new Set([id, ...childrenFor(id, key).map(child => child.id)]);
    const byParent = new Map<SessionId, SessionId[]>();
    for (const { header } of await persistence.list()) {
      if (header.origin !== 'subagent' || !header.parentSession) continue;
      const siblings = byParent.get(header.parentSession) ?? [];
      siblings.push(header.id);
      byParent.set(header.parentSession, siblings);
    }
    for (const parentId of seen) {
      for (const childId of byParent.get(parentId) ?? []) {
        if (!childId || typeof childId !== 'string') throw new DeletionError('无法验证子会话归属。');
        if (seen.has(childId)) continue;
        seen.add(childId);
        found.set(childId, { id: childId, parentId });
      }
    }
    return [...found.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  async function saveManifest(key: string, id: SessionId, children: Child[]) {
    await mkdir(staging, { recursive: true, mode: 0o700 });
    await requireDirectory(staging);
    const manifest = { id, children };
    const path = manifestPath(key);
    const update = path + '.tmp';
    await rm(update, { force: true });
    await writeFile(update, JSON.stringify(manifest), { flag: 'wx', mode: 0o600 });
    await rename(update, path);
    manifests.set(key, manifest);
  }

  async function stageSession(id: SessionId, key: string) {
    const parentDirectory = await verifiedLog(id);
    const known = childrenFor(id, key);
    const descendants = await discoverChildren(id, key);
    const children: ChildStage[] = [...known.filter(child => child.executor), ...descendants.map(child => ({
      ...child, suffix: childSuffix(child.id), staged: stages.get(childSuffix(child.id))?.has(key),
    }))];
    await requireIdle(id, children, Boolean(parentDirectory));
    if (!parentDirectory) {
      for (const child of children) {
        if (child.staged || await verifiedLog(child.id, child)) {
          throw new DeletionError('无法验证主会话，已保留子会话。');
        }
      }
      return;
    }

    const writers = [await persistence.open(id, 'write')];
    try {
      for (const child of children) {
        child.directory = await verifiedLog(child.id, child);
        if (!child.directory) continue;
        if (child.staged) throw new DeletionError('执行者会话同时存在于会话目录和暂存区。');
        writers.push(await persistence.open(child.id, 'write'));
      }
      const logs = [{ id, directory: parentDirectory }, ...children];
      for (const log of logs) {
        if (await verifiedLog(log.id, 'parentId' in log ? log : undefined) !== log.directory) {
          throw new DeletionError('会话日志位置刚发生变化，请重试。');
        }
      }
      await requireIdle(id, children);
      const current = await discoverChildren(id, key);
      if (JSON.stringify(current) !== JSON.stringify(descendants)) throw new DeletionError('子会话刚发生变化，请重试。');
      await saveManifest(key, id, descendants);
      await moveDirectories(key, parentDirectory, children);
    } finally {
      await Promise.all(writers.reverse().map(writer => writer.close()));
    }
  }

  async function moveDirectories(key: string, parentDirectory: string, children: ChildStage[]) {
    await mkdir(staging, { recursive: true, mode: 0o700 });
    await requireDirectory(staging);
    // Stage the parent last so recovery can identify a fully staged deletion.
    const entries: Stage[] = [...children, { suffix: '', directory: parentDirectory }];
    const logs = entries.map(log => ({ ...log, target: join(staging, key + log.suffix) }));
    for (const log of logs) {
      if (log.staged) await requireDirectory(log.target);
      else if (await entryAt(log.target)) throw new DeletionError('会话删除暂存路径已存在，请重开 WorkPai 后重试。');
    }
    const moved: { directory: string; target: string; suffix: string }[] = [];
    try {
      for (const log of logs) {
        if (!log.directory) continue;
        await rename(log.directory, log.target);
        stageSet(log.suffix).add(key);
        moved.push({ ...log, directory: log.directory });
      }
    } catch (error) {
      await Promise.allSettled(moved.reverse().map(async log => {
        if (await entryAt(log.directory)) return;
        await rename(log.target, log.directory);
        stages.get(log.suffix)?.delete(key);
      }));
      throw error;
    }
  }

  async function removeArchived(id: SessionId) {
    const owner = removeEmptyChat && registry.list().find(row => row.sessionIds.includes(id));
    const deletion: Deletion = { id, entered: false };
    try {
      await confirmedDeletion.run(deletion, () => registry.unarchiveSession(id));
    } catch (error) {
      throw deletion.error ?? error;
    }
    if (!deletion.entered) throw new DeletionError('只能删除已归档的会话。');
    // Registry mutations queue behind unarchiveSession. Release its lock first.
    if (owner && removeEmptyChat) await removeEmptyChat(owner.id);
    const key = stagingKey(id);
    try {
      await clearChildArchives(id, key);
      await purge(key);
    } catch (error) {
      ctx.logger.warn('Unable to clear staged logs for a deleted session: %s', error);
      throw new DeletionError('会话已从列表移除，日志清理将在重开 WorkPai 后继续。', 500);
    }
  }

  async function clearChildArchives(id: SessionId, key: string) {
    for (const child of childrenFor(id, key)) {
      if (child.staged && registry.archivedSessionIds.includes(child.id)) await registry.unarchiveSession(child.id);
    }
  }

  function requireChildManifest(key: string) {
    const known = new Set((manifests.get(key)?.children ?? []).map(({ id }) => childSuffix(id)));
    for (const [suffix, entries] of stages) {
      if (suffix.startsWith('-child-') && entries.has(key) && !known.has(suffix)) {
        throw new DeletionError('无法验证暂存子会话的归属，已保留删除暂存。');
      }
    }
  }

  async function purge(key: string) {
    for (const [suffix, entries] of [...stages].reverse()) {
      if (!entries.has(key)) continue;
      const path = join(staging, key + suffix);
      await requireDirectory(staging);
      if (await entryAt(path)) {
        await requireDirectory(path);
        await rm(path, { recursive: true, maxRetries: 3, retryDelay: 100 });
      }
      entries.delete(key);
      if (suffix.startsWith('-child-') && entries.size === 0) stages.delete(suffix);
    }
    if (manifests.has(key)) {
      await rm(manifestPath(key), { force: true });
      await rm(manifestPath(key) + '.tmp', { force: true });
      manifests.delete(key);
    }
  }

  // Use DSH's own archive queue so a concurrent restore cannot race the rename.
  const stop = ctx.on('workspace/session-unarchiving', async ({ sessionId: id }) => {
    const key = stagingKey(id);
    const deletion = confirmedDeletion.getStore();
    if (deletion?.id !== id) {
      if (manifests.has(key) || [...stages.values()].some(entries => entries.has(key))) {
        throw new DeletionError('此会话的删除尚未结束，请从设置页重试。');
      }
      return;
    }
    deletion.entered = true;
    try {
      requireChildManifest(key);
      if (stagedParents.has(key)) await requireDirectory(join(staging, key));
      else await stageSession(id, key);
      await workers.deleteConversation(id);
      await disposeWorkerViews?.(id);
      for (const child of childrenFor(id, key)) {
        if (child.staged) await clearMetadata(child.id);
      }
      await clearMetadata(id);
    } catch (error) {
      deletion.error = error;
      throw error;
    }
  });

  return {
    async deleteConfirmed(id: SessionId) {
      if (registry.archivedSessionIds.includes(id)) return removeArchived(id);
      if (await verifiedLog(id)) {
        await registry.archiveSession(id);
        return removeArchived(id);
      }
      const key = stagingKey(id);
      requireChildManifest(key);
      await clearChildArchives(id, key);
      await purge(key);
      await workers.deleteConversation(id);
      await disposeWorkerViews?.(id);
      await clearMetadata(id);
    },
    async recover() {
      let entries;
      try {
        if (!await entryAt(staging)) return;
        await requireDirectory(staging);
        entries = await readdir(staging, { withFileTypes: true });
      } catch (error) {
        ctx.logger.warn('Unable to inspect the archived session deletion staging area: %s', error);
        return;
      }
      const archived = new Map(registry.archivedSessionIds.map(id => [stagingKey(id), id]));
      for (const entry of entries) {
        const match = entry.isDirectory() && stagedName.exec(entry.name);
        if (match) stageSet(match[2] ?? '').add(match[1]);
        const manifest = entry.isFile() && manifestName.exec(entry.name);
        if (!manifest) continue;
        try {
          const raw: unknown = JSON.parse(await readFile(join(staging, entry.name), 'utf8'));
          const value = manifestSchema.parse(raw);
          if (stagingKey(value.id) !== manifest[1]) {
            throw new Error('Invalid child-session manifest');
          }
          manifests.set(manifest[1], value);
        } catch (error) {
          ctx.logger.warn('Unable to read the child session deletion manifest: %s', error);
        }
      }
      for (const key of new Set([...manifests.keys(), ...[...stages.values()].flatMap(values => [...values])])) {
        const id = archived.get(key);
        try {
          if (id !== undefined) await removeArchived(id);
          // A child-only stage with no archived parent cannot be matched to a
          // confirmed deletion. Keep it until the archived parent is available.
          else if (stagedParents.has(key)) {
            requireChildManifest(key);
            const manifest = manifests.get(key);
            if (manifest) await clearChildArchives(manifest.id, key);
            await purge(key);
          }
        } catch (error) {
          ctx.logger.warn('Unable to finish deletion of an archived session: %s', error);
        }
      }
    },
    async repairExecutorArchives() {
      for (const id of registry.archivedSessionIds) {
        if (!/^workpai-(?:standard-)?executor-[a-f0-9]{32}$/u.test(id)) continue;
        try {
          const child = (await persistence.stat(id))?.header;
          if (child?.id !== id || !child.parentSession || !isExecutorChild(child)) continue;
          const parent = (await persistence.stat(child.parentSession))?.header;
          if (parent?.id !== child.parentSession || parent.origin === 'subagent' || isExecutorChild(parent)) continue;
          await registry.unarchiveSession(id);
        } catch (error) {
          ctx.logger.warn('Unable to remove a stray executor archive entry: %s', error);
        }
      }
    },
    async handle(request: Request, pathname: string) {
      if (!pathname.startsWith(deletePath)) return;
      if (request.method !== 'DELETE') return new Response(null, { status: 405, headers: { allow: 'DELETE' } });
      try {
        const id = sessionIdFrom(pathname);
        if (operations.has(id)) throw new DeletionError('这条会话正在删除。');
        request.signal.throwIfAborted();
        const operation = removeArchived(id);
        operations.set(id, operation);
        try {
          await operation;
        } finally {
          operations.delete(id);
        }
        return new Response(null, { status: 204 });
      } catch (error) {
        if (error instanceof Error && error.name === 'SessionAlreadyOwnedError') {
          error = new DeletionError('会话日志正在写入，请稍后重试。');
        }
        if (error instanceof WorkerError) error = new DeletionError(error.message, error.status);
        if (!(error instanceof DeletionError)) ctx.logger.warn('Unable to delete an archived session: %s', error);
        return Response.json({ error: error instanceof DeletionError ? error.message : '无法完成会话删除，请重试。' }, {
          status: error instanceof DeletionError ? error.status : 500,
          headers: { 'cache-control': 'no-store' },
        });
      }
    },
    async close() {
      await Promise.allSettled(operations.values());
      stop();
    },
  };
}
