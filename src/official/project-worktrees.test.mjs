import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createProjectWorktrees } from './project-worktrees.mjs';

test('worktree reviews apply the approved delta, preserve local edits and keep both builds on conflict', { timeout: 20_000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workpai-review-')));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const path = join(root, 'project');
  await mkdir(path);
  const git = (...args) => execFileSync('git', ['-C', path, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  await writeFile(join(path, 'module.txt'), 'original\n');
  await writeFile(join(path, 'local.txt'), 'tracked\n');
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'base');
  const project = { id: 'registered', path };
  const bindings = new Map();
  const ctx = {
    on() {}, logger: { warn() {} }, typert: { lookups: { get() {} } },
    storageDomain: { async open() { return { table: () => ({
      get: id => bindings.get(id), put: (id, row) => bindings.set(id, row), delete: id => bindings.delete(id),
    }) }; } },
    workspaceRegistry: { get: () => project }, sessionController: { create: async ({ sessionId }) => ({ sessionId }) },
  };
  const worktrees = await createProjectWorktrees(ctx, root);
  const create = async () => (await worktrees.create(project.id, () => project, async () => true, 'session-parent')).sessionId;
  const first = await create();
  const second = await create();
  const third = await create();
  const location = id => worktrees.location(id, path);
  const review = (id, token) => worktrees.review(id, path, token);

  await writeFile(join(location(first), 'module.txt'), 'first change\n');
  const initial = await review(first);
  assert.match(initial.diff, /\+first change/u);
  await writeFile(join(location(first), 'module.txt'), 'first reviewed change\n');
  await assert.rejects(review(first, initial.token), /重新审阅/u);
  await writeFile(join(path, 'local.txt'), 'local change\n');
  git('add', 'local.txt');
  const staged = git('diff', '--cached');
  const current = await review(first);
  assert.equal((await review(first, current.token)).applied, true);
  assert.equal(await readFile(join(path, 'module.txt'), 'utf8'), 'first reviewed change\n');
  assert.equal(git('diff', '--cached'), staged);
  assert.equal((await review(first)).diff, '');

  await writeFile(join(location(second), 'second.txt'), 'independent module\n');
  assert.equal((await review(second, (await review(second)).token)).applied, true);
  assert.equal(await readFile(join(path, 'second.txt'), 'utf8'), 'independent module\n');
  await writeFile(join(location(third), 'module.txt'), 'conflicting change\n');
  await writeFile(join(location(third), 'third.txt'), 'do not partially apply\n');
  await assert.rejects(review(third, (await review(third)).token), /冲突/u);
  assert.equal(await readFile(join(path, 'module.txt'), 'utf8'), 'first reviewed change\n');
  await assert.rejects(readFile(join(path, 'third.txt')), { code: 'ENOENT' });
  assert.equal(await readFile(join(location(third), 'third.txt'), 'utf8'), 'do not partially apply\n');

  await writeFile(join(location(first), 'module.txt'), 'follow-up change\n');
  assert.equal((await review(first, (await review(first)).token)).applied, true);
  assert.equal(await readFile(join(path, 'module.txt'), 'utf8'), 'follow-up change\n');

  const status = await worktrees.continuationStatus('session-parent', path);
  assert.equal(status.dirty, true);
  assert.equal(status.isolatedSource, false);
  const rows = [{ id: 'user:initial', type: 'user', at: '2026-12-08T00:00:00.000Z', text: '确认用蓝色主题。',
    fileAttachments: [{ attachmentId: 'fixture-file', name: 'requirements.md', bytes: 8 }] }];
  const continueChat = acknowledged => worktrees.create(project.id, () => project, async () => true, 'session-parent', {
    source: 'session-parent', rows, head: status.head, acknowledged,
  });
  await assert.rejects(continueChat(false), /重新查看/u);
  const continued = await continueChat(true);
  assert.deepEqual(worktrees.continuation(continued.sessionId), { source: 'session-parent', rows });
  assert.equal(await readFile(join(location(continued.sessionId), 'module.txt'), 'utf8'), 'original\n');
  assert.equal((await worktrees.continuationStatus(continued.sessionId, path)).isolatedSource, true);

  const noGit = join(root, 'ordinary-project');
  await mkdir(noGit);
  const { sessionId: chatBranch } = await worktrees.branch({ id: 'no-git', path: noGit }, async (_id, directory) => !directory,
    { source: 'session-parent', rows });
  assert.equal(worktrees.has(chatBranch), false);
  assert.equal(worktrees.hasBinding(chatBranch), true);
  assert.equal(await worktrees.executionDirectory(chatBranch, noGit), noGit);
  assert.deepEqual(worktrees.continuation(chatBranch), { source: 'session-parent', rows });
  const other = { id: 'another-chat', path: join(root, 'standalone') };
  await mkdir(other.path);
  const branch = await worktrees.branch({ id: 'no-git', path: noGit }, async () => true,
    { source: chatBranch, rows }, async () => other);
  assert.equal(branch.standaloneId, other.id);
  assert.equal(await worktrees.executionDirectory(branch.sessionId, other.path), other.path);
  assert.deepEqual(worktrees.continuation(branch.sessionId), { source: chatBranch, rows });
  assert.equal(await worktrees.canCreate(path), true);
  assert.equal(await worktrees.canCreate(noGit), false);
  await assert.rejects(worktrees.continuationStatus('session-parent', noGit), /还没有 Git 仓库/u);
  execFileSync('git', ['-C', noGit, 'init', '-q']);
  assert.equal(await worktrees.canCreate(noGit), false);
  await assert.rejects(worktrees.continuationStatus('session-parent', noGit), /还没有可用的提交/u);

  const { sessionId: shared } = await worktrees.branch(project, async (_id, directory) => directory === location(first), { source: first, rows });
  assert.equal(await worktrees.executionDirectory(shared, path), location(first));
  assert.equal((await review(shared)).diff, '', 'chat branches sharing a worktree use the same application checkpoint');
});
