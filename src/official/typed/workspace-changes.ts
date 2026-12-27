import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { formatPatch, structuredPatch } from 'diff';
import { codeOf, fileLimit, inspectCheckout, readLimit, type Change, type ChangesRange, type Reason } from './workspace-changes-git.js';

export function changesRange(params: URLSearchParams): ChangesRange | undefined {
  const values = params.getAll('range');
  if (!values.length) return 'all';
  if (values.length === 1 && (values[0] === 'all' || values[0] === 'uncommitted')) return values[0];
}

interface Scope {
  sessionId: string;
  /** Verified by the host for this registered conversation, including its worktree binding. */
  directory: string;
  projectName?: string;
  /** Supplied only for a managed linked worktree, never read from query parameters. */
  projectDirectory?: string;
}

type Checkout = NonNullable<Awaited<ReturnType<typeof inspectCheckout>>>;
type Entry = { row: Change; fingerprint: string; replacementPatch?: string; text?: string };
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const response = (data: object, status = 200) => Response.json(data, { status, headers: { 'cache-control': 'no-store' } });
const stale = () => response({ error: '工作目录已变化，请刷新后重试。' }, 409);

function textOf(content: Buffer) {
  if (content.subarray(0, 8000).includes(0)) return;
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(content);
  } catch {
    return;
  }
}

// Never follow directory junctions or symlinks. Check the opened file's identity before reading
// and cap the bytes on the handle itself, even when the file grows between stat and read.
async function inspectFile(directory: string, row: Change, signal: AbortSignal) {
  signal.throwIfAborted();
  const path = join(directory, row.path);
  const info = await lstat(path, { bigint: true }).catch(error => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return;
    throw error;
  });
  const fingerprint = info ? [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join('/') : 'missing';
  if (!info) return { fingerprint, reason: row.status === 'deleted' || row.status === 'staged' ? undefined : 'restricted' as const };
  if (row.reason || (row.status === 'deleted' && !row.replacedBlob)) return { fingerprint };
  if (!info.isFile() || relative(await realpath(path), path)) return { fingerprint, reason: 'restricted' as const };
  if (info.size > fileLimit) return { fingerprint, reason: 'too-large' as const };
  return {
    fingerprint, size: Number(info.size),
    async read() {
      signal.throwIfAborted();
      const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const opened = await file.stat({ bigint: true });
        if (opened.dev !== info.dev || opened.ino !== info.ino || !opened.isFile() || relative(await realpath(path), path)) return;
        const buffer = Buffer.alloc(Number(info.size) + 1);
        let offset = 0;
        while (offset < buffer.length) {
          signal.throwIfAborted();
          const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
          if (!bytesRead) break;
          offset += bytesRead;
        }
        if (offset === Number(info.size)) return buffer.subarray(0, offset);
      } finally {
        await file.close();
      }
    },
  };
}

async function replacement(checkout: Checkout, entry: Entry, content: string, oid: string) {
  const { row } = entry;
  const before = textOf(await checkout.blob(oid));
  row.status = 'modified';
  if (before === undefined) { row.reason = 'binary'; return; }
  const patch = structuredPatch('a/' + row.path, 'b/' + row.path, before, content, '', '',
    { timeout: 50, maxEditLength: 10_000, context: 3, stripTrailingCr: true });
  if (!patch) { row.reason = 'too-large'; return; }
  for (const hunk of patch.hunks) {
    for (const line of hunk.lines) {
      if (line.startsWith('+')) row.additions++;
      if (line.startsWith('-')) row.deletions++;
    }
  }
  if (!patch.hunks.length) row.status = row.reason = 'staged';
  else entry.replacementPatch = formatPatch(patch);
}

async function scan({ directory, projectDirectory }: Scope, range: ChangesRange, signal: AbortSignal) {
  const checkout = await inspectCheckout(directory, signal, range, projectDirectory);
  if (!checkout) return checkout;
  const entries: Entry[] = [];
  let remaining = readLimit;
  // Batches cap open handles. Assign the byte budget in Git order so identical requests
  // produce the same revision even when reads finish out of order.
  for (let start = 0; start < checkout.entries.length; start += 12) {
    const rows = checkout.entries.slice(start, start + 12);
    const files = await Promise.all(rows.map(row => inspectFile(directory, row, signal).catch(() => undefined)));
    const batch = await Promise.all(rows.map(async (row, index) => {
      const file = files[index];
      const entry: Entry = { row, fingerprint: file?.fingerprint ?? 'unavailable' };
      if (!file) row.reason = 'restricted';
      else if (file.reason) row.reason = file.reason;
      if (!file?.read || file.size === undefined || row.reason) return entry;
      if (file.size > remaining) {
        row.reason = 'too-large';
        return entry;
      }
      remaining -= file.size;
      try {
        const content = await file.read();
        if (!content) { row.reason = 'restricted'; return entry; }
        entry.fingerprint += ':' + digest(content);
        if (row.status === 'untracked' || row.replacedBlob) {
          const text = textOf(content);
          if (text === undefined) row.reason = 'binary';
          else if (row.replacedBlob) await replacement(checkout, entry, text, row.replacedBlob);
          else {
            entry.text = text;
            let lines = 0;
            for (const byte of content) if (byte === 10) lines++;
            row.additions = lines + Number(content.length > 0 && content.at(-1) !== 10);
          }
        }
      } catch (error) {
        signal.throwIfAborted();
        row.reason = codeOf(error) === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'too-large' : 'restricted';
      }
      return entry;
    }));
    entries.push(...batch);
  }
  signal.throwIfAborted();
  const partial = checkout.truncated || entries.some(({ row }) =>
    row.reason === 'too-large' || row.reason === 'restricted' || row.reason === 'conflict');
  return { checkout, entries, partial };
}

function newFilePatch(path: string, content: string, lines: number) {
  if (!content) return '';
  const ended = content.endsWith('\n');
  const body = (ended ? content.slice(0, -1) : content).replaceAll('\n', '\n+');
  return '--- /dev/null\n+++ b/' + path + '\n@@ -0,0 +1,' + lines + ' @@\n+' + body
    + (ended ? '\n' : '\n\\ No newline at end of file\n');
}

async function readPatch(checkout: Checkout, entry: Entry, signal: AbortSignal): Promise<{ patch: string; reason?: Reason }> {
  const { row } = entry;
  if (row.reason) return { patch: '', reason: row.reason };
  try {
    const patch = entry.replacementPatch ?? (entry.text === undefined
      ? textOf(await checkout.patch(row, signal)) : newFilePatch(row.path, entry.text, row.additions));
    if (patch === undefined) return { patch: '', reason: 'binary' };
    return Buffer.byteLength(patch) <= fileLimit ? { patch } : { patch: '', reason: 'too-large' };
  } catch (error) {
    if (codeOf(error) === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return { patch: '', reason: 'too-large' };
    throw error;
  }
}

type Flight = { controller: AbortController; users: number; work: ReturnType<typeof scan> };

export function createWorkspaceChanges() {
  // Share only live scans. The next request always reconstructs the snapshot from the checkout.
  // No revision, file ID, or path supplied by a client can select an arbitrary file.
  const scans = new Map<string, Flight>();
  async function snapshot(scope: Scope, range: ChangesRange, signal: AbortSignal) {
    const key = JSON.stringify([scope.directory, scope.projectDirectory, range]);
    let flight = scans.get(key);
    if (!flight || flight.controller.signal.aborted) {
      const controller = new AbortController();
      const work = scan(scope, range, AbortSignal.any([controller.signal, AbortSignal.timeout(5000)])).finally(() => {
        if (scans.get(key)?.controller === controller) scans.delete(key);
      });
      flight = { controller, users: 0, work };
      scans.set(key, flight);
    }
    const current = flight;
    current.users++;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (--current.users === 0 && scans.get(key) === current) current.controller.abort();
    };
    signal.addEventListener('abort', release, { once: true });
    try {
      return await current.work;
    } finally {
      signal.removeEventListener('abort', release);
      release();
    }
  }

  return async (request: Request, scope: Scope): Promise<Response> => {
    const { pathname, searchParams } = new URL(request.url);
    const operation = /^\/api\/workspace\/changes\/(summary|files|diff)$/u.exec(pathname)?.[1];
    if (!operation || request.method !== 'GET' || !scope.sessionId || searchParams.get('sessionId') !== scope.sessionId
      || request.headers.get('sec-fetch-site') === 'cross-site') return response({ error: '无权读取此会话。' }, 403);
    const range = changesRange(searchParams);
    if (!range) return response({ error: '无效的更改范围。' }, 400);
    const { directory, sessionId } = scope;
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(5000)]);
    try {
      if (!isAbsolute(directory) || relative(directory, await realpath(directory))) return stale();
      signal.throwIfAborted();
      const current = await snapshot(scope, range, signal);
      signal.throwIfAborted();
      if (current === null) return stale();
      if (!current) return operation === 'summary' ? response({ available: false }) : stale();
      const { checkout, entries, partial } = current;
      if (operation !== 'diff' && !await checkout.stillBound(signal)) return stale();
      const revision = digest(JSON.stringify([sessionId, directory, checkout.fingerprint,
        entries.map(({ row, fingerprint }) => [row.path, row.reason, fingerprint])]));
      if (operation === 'summary') {
        const { repository, branch, detached, scoped, staged, upstream } = checkout;
        return response({ available: true, revision, range, upstream, directory, repository: scope.projectName || repository, branch, detached,
          scoped, staged, fileCount: entries.length, partial,
          additions: entries.reduce((sum, { row }) => sum + row.additions, 0),
          deletions: entries.reduce((sum, { row }) => sum + row.deletions, 0) });
      }
      if (revision !== searchParams.get('revision')) return stale();
      const fileId = (row: Change) => digest(revision + '\0' + row.path);
      if (operation === 'files') {
        const files = entries.map(({ row: { replacedBlob, ...row } }) => ({ id: fileId(row), ...row }));
        return response({ revision, files, partial });
      }
      const id = searchParams.get('fileId');
      const entry = entries.find(({ row }) => fileId(row) === id);
      if (!entry) return stale();
      const result = await readPatch(checkout, entry, signal);
      // The detail request may have outlived its original checkout or selected file.
      if (!await checkout.unchanged(signal) || !await checkout.stillBound(signal)) return stale();
      const after = await inspectFile(directory, entry.row, signal);
      const [metadata, fingerprint] = entry.fingerprint.split(':');
      if (metadata !== after.fingerprint) return stale();
      if (fingerprint && !entry.row.reason) {
        const content = await after.read?.();
        if (!content || digest(content) !== fingerprint) return stale();
      }
      return response({ revision, fileId: id, ...result });
    } catch (error) {
      if (request.signal.aborted) return response({ error: '请求已取消。' }, 499);
      if (codeOf(error) === 'ENOENT' || codeOf(error) === 'ENOTDIR') return stale();
      if (signal.aborted || codeOf(error) === 'ABORT_ERR') return response({ error: '读取更改超时，请重试。' }, 504);
      return response({ error: '无法读取此工作目录的更改。' }, 503);
    }
  };
}
