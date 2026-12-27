import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join, relative } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
export const fileLimit = 1024 * 1024;
export const readLimit = 8 * fileLimit;
const maxFiles = 1000;
const maxUntracked = 100;
export type ChangesRange = 'all' | 'uncommitted';
export type Status = 'added' | 'modified' | 'deleted' | 'renamed' | 'untracked' | 'conflict' | 'staged' | 'mode' | 'submodule';
export type Reason = 'binary' | 'too-large' | 'conflict' | 'restricted' | 'staged' | 'mode' | 'submodule';
export interface Change {
  path: string;
  oldPath?: string;
  status: Status;
  additions: number;
  deletions: number;
  reason?: Reason;
  // Only for a staged deletion followed by an untracked replacement at the same path.
  replacedBlob?: string;
}

export function codeOf(error: unknown) {
  return (error as NodeJS.ErrnoException)?.code;
}

function gitRunner(directory: string, signal: AbortSignal) {
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/iu.test(key))),
    LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_ALLOW_PROTOCOL: '',
    GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1',
  };
  const common = ['-C', directory, '--no-pager', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false',
    '-c', 'color.ui=false', '-c', 'core.quotePath=false'];
  const git = async (args: string[], maxBuffer = readLimit, cancel = signal) => {
    cancel.throwIfAborted();
    const { stdout } = await run('git', [...common, ...args], { env, windowsHide: true, signal: cancel, maxBuffer, encoding: 'buffer' });
    return stdout;
  };
  // Only the child process sees these overrides. Even 'status' may run a repository filter.
  async function disableFilters() {
    const keys = await git(['config', '--null', '--name-only', '--get-regexp', '^filter\\.'], 64 * 1024)
      .catch(error => { if (error.code !== 1) throw error; return Buffer.alloc(0); });
    const drivers = new Set<string>();
    for (const key of keys.toString().split('\0')) {
      if (/\.(?:clean|process)$/u.test(key)) drivers.add(key.slice(0, key.lastIndexOf('.')));
    }
    for (const driver of drivers) {
      common.push('-c', driver + '.clean=', '-c', driver + '.process=', '-c', driver + '.required=false');
    }
  }
  return { git, disableFilters };
}

function safePath(path: string) {
  return path.length > 0 && !path.includes('\uFFFD') && !path.split('/').some(part =>
    !part || part === '.' || part === '..' || part.toLowerCase() === '.git' || (process.platform === 'win32' && /[:\\]/u.test(part)));
}

function parseStatus(data: string, prefix: string) {
  const untracked = new Set<string>();
  const staged = new Set<string>();
  const conflicts = new Set<string>();
  const parents = new Set<string>();
  let oid = '', branch = '', hasUpstream = false;
  for (const line of data.split('\0')) {
    if (line.startsWith('# branch.oid ')) oid = line.slice(13);
    else if (line.startsWith('# branch.head ')) branch = line.slice(14);
    else if (line.startsWith('# branch.upstream ')) hasUpstream = true;
    else {
      // --porcelain=v2 --no-renames uses repository-root paths, including in a subdirectory.
      const fields = line.startsWith('1 ') ? 8 : line.startsWith('u ') ? 10 : line.startsWith('? ') ? 1 : 0;
      if (!fields) continue;
      const name = line.split(' ').slice(fields).join(' ');
      if (!name.startsWith(prefix) || name.endsWith('/')) continue;
      const path = name.slice(prefix.length);
      if (!safePath(path)) throw new Error('Unsupported path');
      const lastSlash = path.lastIndexOf('/');
      if (lastSlash >= 0) parents.add(path.slice(0, lastSlash));
      if (fields === 1) untracked.add(path);
      else if (fields === 10) conflicts.add(path);
      else if (line[2] !== '.') staged.add(path);
    }
  }
  if (!branch || !/^(?:\(initial\)|[0-9a-f]{40}|[0-9a-f]{64})$/u.test(oid)) throw new Error('Missing Git branch');
  return { oid, branch, hasUpstream, untracked, staged, conflicts, parents };
}

// Resolve only Git's configured remote-tracking ref. A shortened status label can
// also be a local branch or tag, so never pass it back to Git as a revision.
async function trackingRef(git: ReturnType<typeof gitRunner>['git'], signal: AbortSignal) {
  const result = await git(['rev-parse', '--revs-only', '@{upstream}', '--symbolic-full-name', '@{upstream}'],
    64 * 1024, signal);
  const [oid, ref] = result.toString().split('\n');
  if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(oid) && ref?.startsWith('refs/remotes/')) {
    return { oid, name: ref.slice('refs/remotes/'.length) };
  }
}

// Git for Windows can enumerate children of junctions even in --porcelain output.
// Reject their names before building a diff, including tracked files below a replaced directory.
async function excludedParents(directory: string, status: ReturnType<typeof parseStatus>, signal: AbortSignal) {
  const excluded = new Set<string>();
  const checked = new Set<string>();
  for (const parent of status.parents) {
    let path = '';
    for (const component of parent.split('/')) {
      path = path ? path + '/' + component : component;
      if (excluded.has(path)) break;
      if (checked.has(path)) continue;
      signal.throwIfAborted();
      const unsafe = await lstat(join(directory, path)).then(info => info.isSymbolicLink(),
        error => error.code !== 'ENOENT' && error.code !== 'ENOTDIR');
      checked.add(path);
      if (!unsafe) continue;
      excluded.add(path);
      for (const names of [status.untracked, status.conflicts, status.staged]) {
        for (const name of names) if (name.startsWith(path + '/')) names.delete(name);
      }
      break;
    }
  }
  return Array.from(excluded, path => ':(exclude,literal)' + path);
}

// --raw and --numstat are produced by one comparison. Both streams are NUL-delimited;
// renamed paths occupy two fields. Never split the file names on tabs or spaces.
function changesFromGit(raw: string, status: ReturnType<typeof parseStatus>) {
  const rows = new Map<string, Change>();
  const stagedOnly = new Set(status.staged);
  const fields = raw.split('\0');
  let i = 0;
  while (fields[i]?.startsWith(':')) {
    const [before, after, blob, , kind] = fields[i++].slice(1).split(' ');
    const oldPath = kind.startsWith('R') ? fields[i++] : undefined;
    const path = fields[i++];
    if (!safePath(path) || (oldPath && !safePath(oldPath))) throw new Error('Unsupported path');
    const entry: Change = { path, status: oldPath ? 'renamed' : kind === 'A' ? 'added' : kind === 'D' ? 'deleted' : 'modified',
      additions: 0, deletions: 0 };
    if (oldPath) {
      entry.oldPath = oldPath;
      stagedOnly.delete(oldPath);
    }
    if (before === '160000' || after === '160000') entry.status = entry.reason = 'submodule';
    else if (before === '120000' || after === '120000') entry.reason = 'restricted';
    else if (kind === 'D' && status.untracked.has(path)) entry.replacedBlob = blob;
    else if (kind === 'M' && before !== after) entry.status = 'mode';
    stagedOnly.delete(path);
    rows.set(path, entry);
  }
  while (fields[i]) {
    const stat = fields[i++];
    const [add, del] = stat.split('\t', 2);
    let path = stat.slice(add.length + del.length + 2);
    if (!path) {
      i++; // old name
      path = fields[i++];
    }
    const row = rows.get(path);
    if (!row || row.reason || row.replacedBlob) continue;
    if (add === '-' || del === '-') row.reason = 'binary';
    else {
      row.additions = Number(add);
      row.deletions = Number(del);
      if (row.status === 'mode') {
        if (row.additions || row.deletions) row.status = 'modified';
        else row.reason = 'mode';
      }
    }
  }
  for (const path of stagedOnly) rows.set(path, { path, status: 'staged', reason: 'staged', additions: 0, deletions: 0 });
  for (const path of status.conflicts) rows.set(path, { path, status: 'conflict', reason: 'conflict', additions: 0, deletions: 0 });
  let count = 0;
  for (const path of status.untracked) {
    if (rows.has(path)) continue;
    if (++count > maxUntracked) break;
    rows.set(path, { path, status: 'untracked', additions: 0, deletions: 0 });
  }
  return { entries: Array.from(rows.values()).slice(0, maxFiles), truncated: count > maxUntracked || rows.size > maxFiles };
}

const identify = ['rev-parse', '--show-toplevel', '--show-prefix', '--show-object-format',
  '--path-format=absolute', '--git-common-dir', '--absolute-git-dir'];

// A .git file at the expected location is not sufficient. A different repository's
// linked checkout can replace a moved worktree without changing the registered path.
async function sameProject(project: string, common: string, checkout: string, signal: AbortSignal) {
  try {
    if (!isAbsolute(project) || relative(project, await realpath(project))) return false;
    const origin = await gitRunner(project, signal).git(identify);
    const [top, prefix, , originalCommon, originalCheckout] = origin.toString().split('\n');
    if (prefix || relative(project, top) || !isAbsolute(originalCommon) || !isAbsolute(originalCheckout)) return false;
    const [source, target, original, linked] = await Promise.all(
      [originalCommon, common, originalCheckout, checkout].map(path => realpath(path)));
    return !relative(source, target) && !!relative(target, linked) && !!relative(original, linked);
  } catch {
    signal.throwIfAborted();
    return false;
  }
}

export async function inspectCheckout(directory: string, signal: AbortSignal, range: ChangesRange, projectDirectory?: string) {
  const { git, disableFilters } = gitRunner(directory, signal);
  const root = await git(identify)
    .catch(error => {
      if (error.code === 'ENOENT') return;
      if (projectDirectory) {
        signal.throwIfAborted();
        return null;
      }
      if (/not a git repository|must be run in a work tree/iu.test(error.stderr)) return;
      throw error;
    });
  if (!root) return root;
  const [top, prefix, format, common, checkout] = root.toString().split('\n');
  if (relative(top + '/' + prefix, directory) || !['sha1', 'sha256'].includes(format)
    || !isAbsolute(common) || !isAbsolute(checkout)) return null;
  if (projectDirectory && (prefix || !await sameProject(projectDirectory, common, checkout, signal))) return null;
  await disableFilters();
  const readStatus = (cancel: AbortSignal) => git(['status', '--porcelain=v2', '--branch', '-z', '--no-renames',
    '--no-ahead-behind', '--ignore-submodules=dirty', '--untracked-files=all', '--', '.'], readLimit, cancel);
  const statusData = await readStatus(signal);
  const status = parseStatus(statusData.toString(), prefix);
  const detached = status.branch === '(detached)';
  const readUpstream = (cancel: AbortSignal) => range === 'all' && status.hasUpstream && !detached && status.oid !== '(initial)'
    ? trackingRef(git, cancel) : undefined;
  const [excluded, tracking] = await Promise.all([excludedParents(directory, status, signal), readUpstream(signal)]);
  let base = status.oid === '(initial)' ? createHash(format).update('tree 0\0').digest('hex') : status.oid;
  let upstream: string | undefined;
  if (tracking) {
    // Compare the final checkout once. A direct diff against a newer upstream
    // would count remote-only edits as local reversions.
    const ancestor = tracking.oid === status.oid ? status.oid :
      await git(['merge-base', status.oid, tracking.oid]).then(result => result.toString().trim())
        .catch(error => { if (error.code !== 1) throw error; }); // No shared history, e.g. a shallow checkout.
    if (ancestor) {
      base = ancestor;
      upstream = tracking.name;
    }
  }
  const diff = ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--submodule=short', '--ignore-submodules=dirty',
    '--relative', '-M', '--src-prefix=a/', '--dst-prefix=b/'];
  const raw = await git([...diff, '--raw', '--no-abbrev', '--numstat', '-z', base, '--', '.', ...excluded]);
  const { entries, truncated } = changesFromGit(raw.toString(), status);
  return {
    entries, upstream, truncated: truncated || excluded.length > 0,
    fingerprint: createHash('sha256').update(root).update(statusData).update(raw)
      .update(JSON.stringify([range, base, tracking])).digest('hex'),
    stillBound: async (cancel: AbortSignal) => {
      const current = await readUpstream(cancel);
      return current?.oid === tracking?.oid && current?.name === tracking?.name
        && (!projectDirectory || root.equals(await git(identify, readLimit, cancel)));
    },
    repository: basename(top), branch: detached ? status.oid.slice(0, 8) : status.branch, detached,
    scoped: Boolean(prefix), staged: status.staged.size > 0,
    blob: (oid: string) => git(['cat-file', 'blob', oid], fileLimit),
    unchanged: async (cancel: AbortSignal) => statusData.equals(await readStatus(cancel)),
    patch: (entry: Change, cancel: AbortSignal) => git([...diff, '--patch', '--unified=3', base, '--',
      ...(entry.oldPath ? [':(literal)' + entry.oldPath] : []), ':(literal)' + entry.path], fileLimit, cancel),
  };
}
