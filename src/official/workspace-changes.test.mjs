import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createWorkspaceChanges } from './generated/workspace-changes.js';

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workpai-panel-')));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const directory = join(root, 'project');
  await mkdir(directory);
  const scope = { directory, sessionId: 'registered' };
  const git = (...args) => execFileSync('git', ['-C', directory, '-c', 'user.name=Panel',
    '-c', 'user.email=panel@example.invalid', '-c', 'commit.gpgSign=false', ...args],
    { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/iu.test(key))) }).trim();
  git('init', '-b', 'panel-probe');
  git('config', 'core.autocrlf', 'false');
  const write = (name, value) => writeFile(join(directory, name), value);
  const commit = () => { git('add', '-A'); git('commit', '-m', 'test'); };
  const handle = createWorkspaceChanges();
  const api = async (op = 'summary', query = {}, options = {}, expected = 200) => {
    const source = { ...scope, ...options };
    const params = new URLSearchParams({ sessionId: source.sessionId, ...query });
    const response = await handle(new Request('http://localhost/api/workspace/changes/' + op + '?' + params), source);
    const data = await response.json();
    assert.equal(response.status, expected, JSON.stringify(data));
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return data;
  };
  return { root, directory, scope, git, write, commit, api, handle };
}

// Model a remote-tracking ref without contacting a server. The upstream intentionally
// differs from both the default remote and the local branch name.
function trackUpstream(git) {
  git('remote', 'add', 'team', '../offline');
  git('update-ref', 'refs/remotes/team/integration', 'HEAD');
  git('branch', '--set-upstream-to=team/integration');
}

test('all changes include unpushed commits and final edits once, with separate uncommitted files and patches', async t => {
  const { api, git, write, commit } = await fixture(t);
  await write('shared', 'base\nbefore\n');
  commit();
  trackUpstream(git);
  await write('shared', 'base\ncommitted\nstays\n');
  await write('pushed-later', 'only in commit\n');
  commit();
  await write('shared', 'base\nfinal\nstays\n');
  await write('new', 'new\nextra');
  const [all, local] = await Promise.all([api(), api('summary', { range: 'uncommitted' })]);
  assert.deepEqual([all.range, all.upstream, all.fileCount, all.additions, all.deletions],
    ['all', 'team/integration', 3, 5, 1]);
  assert.deepEqual([local.range, local.upstream, local.fileCount, local.additions, local.deletions],
    ['uncommitted', undefined, 2, 3, 1]);
  assert.notEqual(all.revision, local.revision);
  const check = async ({ revision, range }, expected) => {
    const { files } = await api('files', { revision, range });
    assert.deepEqual(files.map(row => [row.path, row.additions, row.deletions]), expected);
    const fileId = files.find(row => row.path === 'shared').id;
    return api('diff', { revision, range, fileId });
  };
  const full = await check(all, [['pushed-later', 1, 0], ['shared', 2, 1], ['new', 2, 0]]);
  const pending = await check(local, [['shared', 1, 1], ['new', 2, 0]]);
  assert.match(full.patch, /-before\n\+final\n\+stays/u);
  assert.match(pending.patch, /-committed\n\+final\n stays/u);
  await api('files', { range: local.range, revision: all.revision }, {}, 409);
  await api('diff', { revision: local.revision, fileId: pending.fileId }, {}, 409);
  git('update-ref', 'refs/remotes/team/integration', 'HEAD');
  await api('files', { revision: all.revision }, {}, 409);
  await api('diff', { revision: all.revision, fileId: full.fileId }, {}, 409);
  const synced = await api('summary', { range: 'all' });
  assert.deepEqual([synced.fileCount, synced.additions, synced.deletions], [2, 3, 1]);
});

test('all changes never reverse upstream-only commits when behind or diverged', async t => {
  const { api, git, write, commit } = await fixture(t);
  await write('shared', 'base\n');
  commit();
  trackUpstream(git);
  git('switch', '-c', 'server');
  await write('remote-only', 'from server\n');
  commit();
  git('update-ref', 'refs/remotes/team/integration', 'HEAD');
  git('switch', 'panel-probe');
  const behind = await api();
  assert.deepEqual([behind.upstream, behind.fileCount], ['team/integration', 0]);
  await write('local-only', 'from local\n');
  commit();
  const diverged = await api();
  assert.deepEqual([diverged.upstream, diverged.additions, diverged.deletions], ['team/integration', 1, 0]);
  const { files } = await api('files', { revision: diverged.revision });
  assert.deepEqual(files.map(row => row.path), ['local-only']);
  git('update-ref', '-d', 'refs/remotes/team/integration');
  const gone = await api();
  assert.deepEqual([gone.range, gone.upstream, gone.fileCount], ['all', undefined, 0]);
  git('branch', '--set-upstream-to=server');
  const local = await api();
  assert.deepEqual([local.upstream, local.fileCount], [undefined, 0]);
});

test('only the two supported change ranges are accepted on every endpoint', async t => {
  const { api } = await fixture(t);
  for (const op of ['summary', 'files', 'diff']) await api(op, { range: 'HEAD~1' }, {}, 400);
});

test('without an upstream the panel uses HEAD, leaves Git state intact, and rejects stale or foreign file ids', async t => {
  const { directory, api, git, write, commit } = await fixture(t);
  const path = '中 文.txt';
  await write(path, 'keep\nold\n');
  commit();
  await write(path, 'keep\nfirst\n');
  git('add', '--', path);
  await write(path, 'keep\nnew\nmore\n');
  const state = git('status', '--porcelain');
  const index = await readFile(join(directory, '.git', 'index'));
  const summary = await api();
  assert.deepEqual(summary, { available: true, range: 'all', revision: summary.revision, directory, repository: 'project',
    branch: 'panel-probe', detached: false, scoped: false, staged: true, fileCount: 1, additions: 2, deletions: 1, partial: false });
  const { revision } = summary;
  const local = await api('summary', { range: 'uncommitted' });
  assert.notEqual(local.revision, revision, 'ranges remain isolated even with identical baselines');
  const { files: [row] } = await api('files', { revision });
  assert.equal(row.status, 'modified');
  assert.equal(row.path, path);
  const { patch } = await api('diff', { revision, fileId: row.id });
  assert.match(patch, /-old\n\+new\n\+more/u);
  assert.deepEqual(await readFile(join(directory, '.git', 'index')), index);
  assert.equal(git('status', '--porcelain'), state);
  const other = { sessionId: 'another' };
  const fresh = await api('summary', {}, other);
  assert.notEqual(fresh.revision, revision);
  await api('diff', { revision: fresh.revision, fileId: row.id }, other, 409);
  await api('diff', { revision, fileId: '../outside' }, {}, 409);
  await write(path, 'keep\nnow\nmore\n');
  await api('files', { revision }, {}, 409);
  await api('diff', { revision, fileId: row.id }, {}, 409);
  commit();
  assert.equal((await api()).fileCount, 0);
  git('switch', '--detach');
  const detached = await api();
  assert.ok(detached.detached && git('rev-parse', 'HEAD').startsWith(detached.branch));
});

test('unborn, ignored, untracked, binary, large, final partial line and staged net zero', async t => {
  const { api, git, write, commit } = await fixture(t);
  await write('.gitignore', 'ignored\n');
  await write('a', 'one\n');
  git('add', 'a', '.gitignore');
  await write('ignored', 'not included\n');
  await write('new', 'first\nlast');
  await write('binary', Buffer.from([0, 1, 2]));
  await write('huge', 'x'.repeat(1_048_577));
  const summary = await api();
  assert.equal(summary.branch, 'panel-probe');
  assert.equal(summary.additions, 4);
  assert.equal(summary.fileCount, 5);
  assert.ok(summary.partial);
  const { revision } = summary;
  const { files } = await api('files', { revision });
  assert.equal(files.find(row => row.path === 'binary').reason, 'binary');
  assert.equal(files.find(row => row.path === 'huge').reason, 'too-large');
  const fileId = files.find(row => row.path === 'new').id;
  assert.match((await api('diff', { revision, fileId })).patch, /\+first\n\+last\n\\ No newline/u);
  commit();
  await write('a', 'two\n');
  git('add', 'a');
  await write('a', 'one\n');
  const canceled = await api();
  assert.deepEqual([canceled.staged, canceled.additions, canceled.deletions], [true, 0, 0]);
  assert.equal((await api('files', canceled)).files[0].reason, 'staged');
});

test('renames count once, staged deletion and same-path recreation compare final content', async t => {
  const { api, git, write, commit } = await fixture(t);
  await write('old', 'a\nb\nc\nd\n');
  await write('again', 'one\ntwo\n');
  await write('gone', 'gone\n');
  commit();
  git('mv', 'old', 'new');
  git('rm', 'again', 'gone');
  await write('again', 'one\nthree\n');
  const summary = await api();
  assert.deepEqual([summary.fileCount, summary.additions, summary.deletions], [3, 1, 2]);
  const { revision } = summary;
  const { files } = await api('files', { revision });
  assert.equal(files.find(row => row.path === 'new').oldPath, 'old');
  assert.equal(files.find(row => row.path === 'gone').status, 'deleted');
  const fileId = files.find(row => row.path === 'again').id;
  assert.match((await api('diff', { revision, fileId })).patch, /-two\n\+three/u);
});

test('scope is the requested subdirectory or worktree, excludes other folders, links and non-repositories', async t => {
  const { root, directory, api, git, write, commit } = await fixture(t);
  const sub = join(directory, 'scope');
  await mkdir(sub);
  await mkdir(join(sub, 'tracked'));
  await write('scope/tracked/file', 'base\n');
  await write('scope/in', 'base\n');
  await write('out', 'secret\n');
  commit();
  const tree = join(root, 'tree');
  git('worktree', 'add', '-b', 'other', tree);
  await writeFile(join(tree, 'out'), 'worktree\n');
  const treeScope = { directory: tree, projectName: 'project', projectDirectory: directory };
  const linked = await api('summary', {}, treeScope);
  assert.equal(linked.repository, 'project');
  assert.equal(linked.branch, 'other');
  assert.equal(linked.directory, tree);
  const linkedRows = await api('files', { revision: linked.revision }, treeScope);
  const linkedFile = linkedRows.files.find(row => row.path === 'out');
  const linkedDiff = await api('diff', { revision: linked.revision, fileId: linkedFile.id }, treeScope);
  assert.match(linkedDiff.patch, /-secret\n\+worktree/u);
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(git('-C', tree, 'status', '--porcelain'), 'M out');
  await write('out', 'do not read\n');
  await write('scope/in', 'target\n');
  await write('scope/new', 'new\n');
  const scoped = { directory: sub };
  const { revision, additions, deletions, scoped: limited } = await api('summary', {}, scoped);
  assert.deepEqual([limited, additions, deletions], [true, 2, 1]);
  const { files } = await api('files', { revision }, scoped);
  assert.deepEqual(files.map(row => row.path).sort(), ['in', 'new']);
  const outside = join(root, 'elsewhere');
  await mkdir(outside);
  await writeFile(join(outside, 'data'), 'external\n');
  await writeFile(join(outside, 'file'), 'external\nexternal\nexternal\n');
  assert.deepEqual(await api('summary', {}, { directory: outside }), { available: false });
  await symlink(outside, join(sub, 'link'), 'junction');
  await rm(join(sub, 'tracked'), { recursive: true });
  await symlink(outside, join(sub, 'tracked'), 'junction');
  const next = await api('summary', {}, scoped);
  const rows = (await api('files', next, scoped)).files;
  assert.ok(rows.every(row => !row.path.startsWith('link/') && !row.path.startsWith('tracked/')));
  assert.ok(next.partial);
  assert.equal(next.additions, 2);
  await rename(tree, join(root, 'moved'));
  await api('summary', {}, treeScope, 409);
});

test('a different repository at the very same linked worktree path cannot reuse the binding', async t => {
  const { root, directory, write, git, api, commit } = await fixture(t);
  await write('file', 'first\n');
  commit();
  const tree = join(root, 'linked');
  git('worktree', 'add', '-b', 'topic', tree);
  await writeFile(join(tree, 'file'), 'second\n');
  const scope = { directory: tree, projectName: 'project', projectDirectory: directory };
  const { revision, repository, branch } = await api('summary', {}, scope);
  assert.equal(repository, 'project');
  assert.equal(branch, 'topic');
  const { files: [{ id: fileId }] } = await api('files', { revision }, scope);
  await rename(tree, join(root, 'old-linked'));
  const another = join(root, 'different');
  git('init', '-b', 'main', another);
  git('-C', another, 'commit', '--allow-empty', '-m', 'empty');
  git('-C', another, 'worktree', 'add', '-b', 'topic', tree);
  await writeFile(join(tree, 'file'), 'other repository\n');
  await api('summary', {}, scope, 409);
  await api('files', { revision }, scope, 409);
  await api('diff', { revision, fileId }, scope, 409);
  const valid = await api('summary', {}, { directory: tree, projectName: 'different', projectDirectory: another });
  assert.equal(valid.repository, 'different');
  assert.equal(valid.additions, 1);
});

test('conflicts stay visible without invented totals; concurrent scans use safe Git settings', async t => {
  const { api, git, write, commit, directory } = await fixture(t);
  await write('both', 'base\n');
  await write('probe', 'original\n');
  await write('.gitattributes', 'probe filter=example diff=driver\n');
  commit();
  git('switch', '-c', 'other');
  await write('both', 'other\n');
  commit();
  git('switch', 'panel-probe');
  await write('both', 'ours\n');
  commit();
  assert.throws(() => git('merge', 'other'));
  await write('probe', 'sample\n');
  git('config', 'filter.example.clean', 'echo called > called.txt; cat');
  git('config', 'filter.example.required', 'true');
  git('config', 'diff.external', 'echo called > called.txt');
  git('config', 'diff.driver.textconv', 'echo called > called.txt');
  git('config', 'core.fsmonitor', 'echo called > called.txt');
  const [first, second] = await Promise.all([api(), api()]);
  assert.deepEqual(first, second);
  assert.ok(first.partial);
  const { files } = await api('files', first);
  assert.equal(files.find(row => row.path === 'both').reason, 'conflict');
  const fileId = files.find(row => row.path === 'probe').id;
  const detail = await api('diff', { revision: first.revision, fileId });
  assert.match(detail.patch, /-original\n\+sample/u);
  await assert.rejects(readFile(join(directory, 'called.txt')), { code: 'ENOENT' });
});

test('caps untracked files, handles missing HEAD, refuses non-local requests and cancels without affecting others', async t => {
  const { directory, api, handle, scope, write } = await fixture(t);
  const blank = await api();
  assert.equal(blank.branch, 'panel-probe');
  assert.equal(blank.fileCount, 0);
  await Promise.all(Array.from({ length: 101 }, (_, index) => write('entry-' + index, 'one\n')));
  const url = 'http://localhost/api/workspace/changes/summary?sessionId=registered';
  const cross = await handle(new Request(url, { headers: { 'sec-fetch-site': 'cross-site' } }), scope);
  assert.equal(cross.status, 403);
  const controller = new AbortController();
  const attempt = handle(new Request(url, { signal: controller.signal }), scope);
  const next = api();
  setImmediate(() => controller.abort());
  assert.equal((await attempt).status, 499);
  const summary = await next;
  assert.equal(summary.partial, true);
  assert.equal(summary.fileCount, 100);
  assert.equal(summary.additions, 100);
  const aliases = join(directory, 'nested');
  await mkdir(aliases);
  const other = await api('summary', {}, { directory: aliases });
  assert.equal(other.fileCount, 0);
});

test('missing Git hides the section, and a branch change invalidates a file response even with identical contents', async t => {
  const { directory, api, write, git, commit } = await fixture(t);
  const original = process.env.PATH;
  try {
    process.env.PATH = directory;
    assert.deepEqual(await api(), { available: false });
  } finally {
    process.env.PATH = original;
  }
  await write('file', '1\n');
  commit();
  await write('file', '2\n');
  const { revision } = await api();
  const { files: [{ id: fileId }] } = await api('files', { revision });
  git('switch', '-c', 'new-branch');
  await api('diff', { revision, fileId }, {}, 409);
  assert.equal((await api()).branch, 'new-branch');
});
