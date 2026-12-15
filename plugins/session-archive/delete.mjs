import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { executorSessionId, isExecutorChild, isStandardExecutor, standardExecutorSessionId } from '../../src/official/executor-identity.mjs';
import { WorkerError } from '../../src/official/worker/errors.mjs';

const deletePath = '/api/session-archive/';
const stagedName = /^([a-f0-9]{64})(-executor|-standard-executor|-child-[a-f0-9]{64})?$/u;
const manifestName = /^([a-f0-9]{64})-children\.json$/u;
const executors = [
  { suffix: '-executor', sessionId: executorSessionId },
  { suffix: '-standard-executor', sessionId: standardExecutorSessionId },
];
const stagingKey = id => createHash('sha256').update(id, 'utf16le').digest('hex');

class DeletionError extends Error {
  constructor(message, status = 409) {
    super(message);
    this.status = status;
  }
}

async function entryAt(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

async function requireDirectory(path) {
  if (!(await lstat(path)).isDirectory() || relative(path, await realpath(path)) !== '') {
    throw new DeletionError('会话存储路径无法安全识别。');
  }
}

function sessionIdFrom(pathname) {
  try {
    const encoded = pathname.slice(deletePath.length);
    if (encoded.includes('/')) throw new Error();
    const id = decodeURIComponent(encoded);
    if (!id || id.length > 256 || /[\u0000-\u001f\u007f]/u.test(id)) throw new Error();
    return id;
  } catch {
    throw new DeletionError('会话标识无效。', 400);
  }
}

export function createArchiveDeletion(ctx, home, workers, disposeWorkerViews, releaseIdleAgent, removeEmptyChat) {
  const registry = ctx.workspaceRegistry;
  const persistence = ctx.sessionPersistence;
  const root = join(home, 'sessions');
  const staging = join(home, 'deleted-session-staging');
  const operations = new Map();
  const confirmedDeletion = new AsyncLocalStorage();
  const stagedParents = new Set();
  const stages = new Map([['', stagedParents], ...executors.map(({ suffix }) => [suffix, new Set()])]);
  const manifests = new Map();
  const manifestPath = key => join(staging, `${key}-children.json`);
  const childSuffix = id => `-child-${stagingKey(id)}`;

  function stageSet(suffix) {
    if (!stages.has(suffix)) stages.set(suffix, new Set());
    return stages.get(suffix);
  }

  function childrenFor(id, key) {
    return [...executors.map(({ suffix, sessionId }) => ({ id: sessionId(id), parentId: id, suffix, executor: true })),
      ...(manifests.get(key)?.children ?? []).map(child => ({ ...child, suffix: childSuffix(child.id) }))]
      .map(child => ({ ...child, staged: stages.get(child.suffix)?.has(key) }));
  }

  async function clearMetadata(id) {
    await ctx.storageDomain.get('session_projcache')?.table('sessions').delete(id);
    for (const workspace of registry.list()) {
      await workspace.detachSession(id);
    }
    ctx.emit('api-session/removed', id);
  }

  async function requireIdle(id, children, releaseHeld = false) {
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

  async function verifiedLog(id, child) {
    const saved = await persistence.stat(id);
    if (!saved) {
      // The configured JSONL backend can report a malformed header as missing.
      // Its generation lookup distinguishes a stale archive entry from a log it could not verify.
      if (persistence.name !== 'session-persistence-jsonl' || await persistence.findLog(id)) {
        throw new DeletionError('无法验证此会话的日志，已保留归档记录。');
      }
      return;
    }
    if (!child && isExecutorChild(saved.header)) {
      throw new DeletionError('这是旧版会话的执行记录。请归档并删除它所属的主会话。');
    }
    const matches = saved.header.id === id && (!child
      ? saved.header.origin !== 'subagent' && !isStandardExecutor(saved.header)
      : child.executor ? isExecutorChild(saved.header, child.parentId)
        : saved.header.origin === 'subagent' && saved.header.parentSession === child.parentId);
    if (!matches || saved.location?.kind !== 'jsonl') {
      throw new DeletionError('此会话的存储格式或归属不支持删除。');
    }
    const path = saved.location.path;
    const directory = dirname(path);
    const within = relative(root, directory);
    if (isAbsolute(within) || within.startsWith(`..${sep}`) || within.split(sep).length !== 2) {
      throw new DeletionError('会话存储路径不在本应用的会话目录中。');
    }
    await requireDirectory(root);
    await requireDirectory(dirname(directory));
    await requireDirectory(directory);
    const file = await lstat(path);
    if (!file.isFile() || file.nlink !== 1) throw new DeletionError('会话日志不是独立的本地文件。');
    return directory;
  }

  async function discoverChildren(id, key) {
    const found = new Map((manifests.get(key)?.children ?? []).map(child => [child.id, child]));
    const seen = new Set([id, ...childrenFor(id, key).map(child => child.id)]);
    const byParent = new Map();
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

  async function saveManifest(key, id, children) {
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

  async function stageSession(id, key) {
    const parentDirectory = await verifiedLog(id);
    const known = childrenFor(id, key);
    const descendants = await discoverChildren(id, key);
    const children = [...known.filter(child => child.executor), ...descendants.map(child => ({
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
        if (await verifiedLog(log.id, log.id === id ? undefined : log) !== log.directory) {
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

  async function moveDirectories(key, parentDirectory, children) {
    await mkdir(staging, { recursive: true, mode: 0o700 });
    await requireDirectory(staging);
    // Stage the parent last so recovery can identify a fully staged deletion.
    const logs = [...children, { suffix: '', directory: parentDirectory }];
    for (const log of logs) {
      log.target = join(staging, key + log.suffix);
      if (log.staged) await requireDirectory(log.target);
      else if (await entryAt(log.target)) throw new DeletionError('会话删除暂存路径已存在，请重开 WorkPai 后重试。');
    }
    const moved = [];
    try {
      for (const log of logs) {
        if (!log.directory) continue;
        await rename(log.directory, log.target);
        stageSet(log.suffix).add(key);
        moved.push(log);
      }
    } catch (error) {
      await Promise.allSettled(moved.reverse().map(async log => {
        if (await entryAt(log.directory)) return;
        await rename(log.target, log.directory);
        stages.get(log.suffix).delete(key);
      }));
      throw error;
    }
  }

  async function removeArchived(id) {
    const owner = removeEmptyChat && registry.list().find(row => row.sessionIds.includes(id));
    const deletion = { id, entered: false, error: undefined };
    try {
      await confirmedDeletion.run(deletion, () => registry.unarchiveSession(id));
    } catch (error) {
      throw deletion.error ?? error;
    }
    if (!deletion.entered) throw new DeletionError('只能删除已归档的会话。');
    // Registry mutations queue behind unarchiveSession. Release its lock first.
    if (owner) await removeEmptyChat(owner.id);
    const key = stagingKey(id);
    try {
      await clearChildArchives(id, key);
      await purge(key);
    } catch (error) {
      ctx.logger.warn('Unable to clear staged logs for a deleted session: %s', error);
      throw new DeletionError('会话已从列表移除，日志清理将在重开 WorkPai 后继续。', 500);
    }
  }

  async function clearChildArchives(id, key) {
    for (const child of childrenFor(id, key)) {
      if (child.staged && registry.archivedSessionIds.includes(child.id)) await registry.unarchiveSession(child.id);
    }
  }

  function requireChildManifest(key) {
    const known = new Set((manifests.get(key)?.children ?? []).map(({ id }) => childSuffix(id)));
    for (const [suffix, entries] of stages) {
      if (suffix.startsWith('-child-') && entries.has(key) && !known.has(suffix)) {
        throw new DeletionError('无法验证暂存子会话的归属，已保留删除暂存。');
      }
    }
  }

  async function purge(key) {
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
    async deleteConfirmed(id) {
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
          const value = JSON.parse(await readFile(join(staging, entry.name), 'utf8'));
          if (typeof value.id !== 'string' || stagingKey(value.id) !== manifest[1] || !Array.isArray(value.children)
              || value.children.some(child => typeof child?.id !== 'string' || typeof child.parentId !== 'string')) {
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
          if (child?.id !== id || !isExecutorChild(child)) continue;
          const parent = (await persistence.stat(child.parentSession))?.header;
          if (parent?.id !== child.parentSession || parent.origin === 'subagent' || isExecutorChild(parent)) continue;
          await registry.unarchiveSession(id);
        } catch (error) {
          ctx.logger.warn('Unable to remove a stray executor archive entry: %s', error);
        }
      }
    },
    async handle(request, pathname) {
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
        if (error.name === 'SessionAlreadyOwnedError') {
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
