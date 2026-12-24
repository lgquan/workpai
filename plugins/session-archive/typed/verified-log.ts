import { lstat, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, sep } from 'node:path';
import type { SessionHeader, SessionId } from '@deepseek-ai/dsh-session';
import type { JsonlSessionPersistence } from '@deepseek-ai/dsh-session-persistence-jsonl';

type Snapshot = NonNullable<Awaited<ReturnType<JsonlSessionPersistence['stat']>>>;
type Header = Pick<SessionHeader, 'id' | 'parentSession' | 'origin' | 'agentPreset' | 'isSeeded'>;
type Child = { parentId: SessionId; executor?: boolean };
type IsExecutor = (header: Header, parentId?: SessionId) => boolean;

export interface ArchiveLogs {
  stat(id: SessionId): Promise<{ header: Header; location?: Snapshot['location'] } | undefined>;
  hasStoredJsonl?: JsonlSessionPersistence['hasStoredJsonl'];
}

export class DeletionError extends Error {
  constructor(message: string, readonly status = 409) {
    super(message);
  }
}

export async function requireDirectory(path: string) {
  if (!(await lstat(path)).isDirectory() || relative(path, await realpath(path)) !== '') {
    throw new DeletionError('会话存储路径无法安全识别。');
  }
}

export function createLogVerifier(persistence: ArchiveLogs, root: string, isExecutorChild: IsExecutor, isStandardExecutor: IsExecutor) {
  return async function verifiedLog(id: SessionId, child?: Child): Promise<string | undefined> {
    const saved = await persistence.stat(id);
    if (!saved) {
      // stat() can also miss a malformed header. Only skip a confirmed absence.
      if (typeof persistence.hasStoredJsonl !== 'function' || await persistence.hasStoredJsonl(id) !== false) {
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
  };
}
