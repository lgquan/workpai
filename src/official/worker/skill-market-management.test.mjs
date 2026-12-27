import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { zipSync } from 'fflate';
import { createWorkerService } from './service.mjs';
import { marketEntries, marketSkill } from './skill-market.mjs';
import { hasInstallCommand, marketInstallTargets } from '../generated/worker/skill-authoring.js';
import { marketAliases } from '../generated/worker/skill-market-aliases.js';

async function fixture(t, beforeSave) {
  const dataRoot = await mkdtemp(join(tmpdir(), 'workpai-market-tools-'));
  const start = () => createWorkerService({ dataRoot, workspaceRegistry: { list: () => [] },
    models: { list: async () => [] }, beforeSave });
  let service = await start();
  t.after(async () => { await service.close(); await rm(dataRoot, { recursive: true, force: true }); });
  const root = join(dataRoot, 'workers', 'claude', 'skills');
  const manage = (request, input, options = {}) => service.manageSkills(input,
    { request, signal: new AbortController().signal, ...options });
  return {
    root, manage, get service() { return service; },
    restart: async () => { await service.close(); service = await start(); },
    list: (query, paging) => manage('查看技能市场', { action: 'list', scope: 'market', query, ...paging }),
    install: (id, request = '安装市场里的 ' + id) => manage(request, { action: 'install', scope: 'market', id }),
    batch: (ids, request = '从市场安装 ' + ids.join('、'), options) =>
      manage(request, { action: 'install', scope: 'market', ids }, options),
  };
}

test('every shipped ID and localized name resolves to exactly its own market installation target', () => {
  const ids = [marketSkill, ...marketEntries].map(skill => skill.id);
  assert.deepEqual(new Set(Object.keys(marketAliases)), new Set(ids));
  for (const id of ids) {
    for (const value of [id, ...marketAliases[id]]) {
      assert.deepEqual([...marketInstallTargets('安装市场里的 ' + value)], [id], value);
    }
  }
  assert.deepEqual([...marketInstallTargets('从市场安装 ' + ids.join('、'))], ids);
});

test('market batches accept terminal periods and explicit marketplace suffixes, not filenames or other sources', async t => {
  const f = await fixture(t);
  const ids = ['code-review', 'tdd'];
  for (const request of ['Install code-review and tdd.', 'Install code-review and tdd from the marketplace.',
    'Please install code-review, TDD from the WorkPai marketplace.', '从市场安装 代码审查 和 tdd。', '请安装 code-review、tdd.']) {
    assert.deepEqual([...marketInstallTargets(request)], ids, request);
  }
  assert.deepEqual([...marketInstallTargets('Install code-review, tdd, and retro.')], [...ids, 'retro']);
  for (const request of ['Install tdd.zip', 'Install tdd.md.', 'Install tdd from https://example.org/tdd.zip.',
    'Install tddand code-review.', 'Install code-review and tdd-tools.', 'Install code-review and tdd from the marketplace?',
    'Install code-review and tdd.zip.', 'Install code-review and tdd from GitHub.', 'Install code-review and tdd from the marketplace.zip',
    'Install code-review and tdd. Never mind.', 'Install code-review and tdd from the marketplace. Instead, just install tdd.',
    '不要安装 code-review 和 tdd。', '安装 code-review 和 tdd。改成只装 tdd。']) {
    assert.deepEqual([...marketInstallTargets(request)], [], request);
    await assert.rejects(f.batch(ids, request), { status: 403 }, request);
  }
  const request = 'Install code-review and tdd from the marketplace.';
  await assert.rejects(f.batch([...ids, 'prototype'], request), { status: 403 });
  await assert.rejects(f.manage(request, { action: 'install', source: 'tdd.zip' }), { status: 403 });
  assert.deepEqual(await readdir(f.root), []);
  const installed = await f.batch(ids, request);
  assert.deepEqual(installed.results.map(row => [row.id, row.status]), ids.map(id => [id, 'installed']));
});

test('market queries are offline, searchable in Chinese, paged and independent of the personal library', async t => {
  const f = await fixture(t);
  const network = t.mock.method(globalThis, 'fetch', () => { throw new Error('Network disabled'); });
  await mkdir(join(f.root, 'personal'));
  await writeFile(join(f.root, 'personal', 'SKILL.md'), '---\nname: personal\ndescription: 代码审查\n---\nLocal');
  const page = await f.list('', { limit: 1 });
  assert.equal(page.scope, 'market');
  assert.equal(page.total, marketEntries.length + 1);
  assert.equal(page.hasMore, true);
  assert.equal(page.nextOffset, 1);
  assert.equal(page.skills[0].id, 'anysearch');
  assert.equal(page.skills[0].installed, false);
  const rest = await f.list(undefined, { offset: page.nextOffset, limit: 100 });
  assert.equal(rest.hasMore, false);
  assert.ok(!rest.skills.some(row => row.id === 'personal' || row.id === 'anysearch'));
  const [review] = (await f.list('代码审查')).skills;
  assert.equal(review.id, 'code-review');
  assert.equal(review.source, 'mattpocock/skills');
  assert.ok(review.category && review.name && review.description);
  assert.equal((await f.list('测试驱动开发')).skills[0].id, 'tdd');
  assert.equal((await f.list('Liquid Glass')).skills[0].id, 'liquid-glass');
  assert.ok((await f.list('审查与测试')).skills.length >= 3);
  assert.equal((await f.list('no-such-item')).total, 0);
  await assert.rejects(f.list('', { offset: -1 }));
  assert.deepEqual(await readdir(f.root), ['personal']);
  const batch = await f.batch(['code-review', 'liquid-glass', 'anysearch', 'code-review']);
  assert.deepEqual(batch.results.map(row => row.id), ['code-review', 'liquid-glass', 'anysearch']);
  assert.ok(batch.results.every(row => row.status === 'installed' && row.verified && row.enabled));
  assert.equal((await f.list('代码审查')).skills[0].installed, true);
  assert.equal((await f.service.marketSkills()).filter(row => row.installed).length, 4);
  assert.equal((await f.install('代码审查')).status, 'already_installed');
  assert.equal(network.mock.callCount(), 0);
});

test('a market batch rejects extra targets, ambiguous sources and delegated batches before its first write', async t => {
  const f = await fixture(t);
  for (const request of ['用 TDD 开发', '怎么安装市场里的 tdd', '先不安装市场里的 tdd', '安装市场里的 code-review']) {
    await assert.rejects(f.install('tdd', request), request);
  }
  await assert.rejects(f.batch(['tdd', 'code-review'], '安装市场里的 tdd'));
  await assert.rejects(f.batch(['tdd', 'code-review'], undefined, { skillTarget: 'tdd' }));
  await assert.rejects(f.batch(['tdd', '../x']));
  for (const extra of [{ ids: [] }, { id: 'tdd', source: 'other.zip' }, { id: 'tdd', ids: ['tdd'] }]) {
    await assert.rejects(f.manage('安装市场里的 tdd', { action: 'install', scope: 'market', ...extra }));
  }
  await assert.rejects(f.manage('安装市场里的 tdd', { action: 'install', source: 'other.zip' }), /市场/u);
  await assert.rejects(f.manage('安装技能市场中最适合写代码的技能', { action: 'install', source: 'other.zip' }), /市场/u);
  assert.deepEqual(await readdir(f.root), []);
  assert.equal((await f.install('tdd')).status, 'installed');
  const concurrent = await Promise.all([f.install('code-review'), f.install('code-review')]);
  assert.deepEqual(concurrent.map(row => row.status).sort(), ['already_installed', 'installed']);
});

test('withdrawing or changing an installation request invalidates earlier market targets', async t => {
  const f = await fixture(t);
  for (const request of ['安装 tdd。取消安装。', '安装 tdd。不要安装 tdd。', '安装 tdd、code-review。改成只装 code-review。',
    '安装 tdd、code-review。只装 code-review。', '安装 tdd。算了，先不装。', '从市场安装 tdd。等我确认。', 'Install tdd! Never mind.',
    '安装技能的步骤有哪些', '列出我已安装的技能', '安装市场里的 tdd，是否需要联网？']) {
    assert.equal(hasInstallCommand(request), false, request);
    await assert.rejects(f.install('tdd', request), request);
  }
  assert.equal(hasInstallCommand('请帮我装个能做测试的技能'), true);
  assert.deepEqual(await readdir(f.root), []);
});

test('an external import requires an affirmative instruction naming the actual source before reading it', async t => {
  const f = await fixture(t);
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'workpai-named-source-')));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const source = 'other.md';
  const text = '---\nname: personal\ndescription: Authorized test\n---\nTest procedure.';
  await writeFile(join(workspace, source), text);
  const install = (request, path = source) => f.manage(request, { action: 'install', source: path }, { workspace,
    executionDirectory: workspace });
  for (const request of ['列出我已安装的技能', '这个技能要怎么安装？', '文档说“安装 tdd 技能”，请总结',
    '请安装技能 A.zip', '请帮我安装一个做测试的技能', '我要安装技能 another.md', '安装技能 dir/other.md',
    '怎么安装技能 other.md', '我已安装技能 other.md', '安装技能 other.md。取消安装。', '安装技能 other.md 的步骤是什么？']) {
    await assert.rejects(install(request), { status: 403 }, request);
  }
  const lookup = t.mock.method(dns, 'lookup', () => { throw new Error('Unapproved lookup'); });
  syncBuiltinESMExports();
  t.after(() => { lookup.mock.restore(); syncBuiltinESMExports(); });
  for (const url of ['https://example.org/other.md', 'https://example.org/a.md', 'https://example.org/a.md?v=1']) {
    await assert.rejects(install('安装技能 https://example.org/a.md?v=10', url), { status: 403 });
  }
  await assert.rejects(f.manage('请在 WorkPai 技能库安装 personal 技能。', {
    action: 'install', source: 'https://example.org/other.md',
  }, { workspace, executionDirectory: workspace, skillTarget: 'personal' }), { status: 403 });
  assert.equal(lookup.mock.callCount(), 0);
  assert.deepEqual(await readdir(f.root), []);
  assert.equal((await install('请帮我安装项目里的 ./other.md 技能', join(workspace, source))).id, 'personal');
});

test('mixed market results preserve namesakes, modified files, disabled state and missing resources across restart', async t => {
  const f = await fixture(t);
  await f.service.setMarketSkill(true, 'tdd');
  await f.service.setMarketSkill(false, 'tdd');
  await f.service.setMarketSkill(true, 'liquid-glass');
  await unlink(join(f.root, 'liquid-glass', 'references', 'layout.md'));
  await f.service.setMarketSkill(true, 'prototype');
  await writeFile(join(f.root, 'prototype', 'UI.md'), 'my version');
  await f.service.setMarketSkill(true, 'research');
  const source = join(f.root, 'research', '.workpai-source.json');
  await writeFile(source, JSON.stringify({ ...JSON.parse(await readFile(source)), revision: 'previous' }));
  await mkdir(join(f.root, 'code-review'));
  await writeFile(join(f.root, 'code-review', 'SKILL.md'), 'my instructions');
  await f.service.setMarketSkill(true, 'grilling');
  await writeFile(join(f.root, 'grilling', 'added.md'), 'personal addition');
  const ids = ['code-review', 'tdd', 'liquid-glass', 'prototype', 'research', 'grilling', 'retro'];
  const { results } = await f.batch(ids);
  assert.deepEqual(results.map(row => row.status), ['conflict', 'disabled', 'needs_repair', 'conflict', 'version_mismatch', 'conflict', 'installed']);
  assert.equal(results[1].enabled, false);
  assert.deepEqual(results[2].missing, ['references/layout.md']);
  assert.equal(await readFile(join(f.root, 'code-review', 'SKILL.md'), 'utf8'), 'my instructions');
  assert.equal(await readFile(join(f.root, 'prototype', 'UI.md'), 'utf8'), 'my version');
  assert.equal(await readFile(join(f.root, 'grilling', 'added.md'), 'utf8'), 'personal addition');
  await assert.rejects(readFile(join(f.root, 'liquid-glass', 'references', 'layout.md')), { code: 'ENOENT' });
  assert.equal((await f.service.marketSkills()).find(row => row.id === 'liquid-glass').complete, false);
  await f.restart();
  const retried = await f.batch(ids);
  assert.deepEqual(retried.results.map(row => row.status), [...results.slice(0, -1).map(row => row.status), 'already_installed']);
});

test('cancellation keeps published items and marks unattempted targets without auto-resume', async t => {
  const controller = new AbortController();
  let cancel = false;
  const f = await fixture(t, () => { if (cancel) controller.abort(); });
  cancel = true;
  const ids = ['code-review', 'tdd', 'liquid-glass'];
  const { results } = await f.batch(ids, undefined, { signal: controller.signal });
  cancel = false;
  assert.deepEqual(results.map(row => row.status), ['installed', 'cancelled', 'cancelled']);
  await f.restart();
  assert.deepEqual(await readdir(f.root), ['code-review']);
  assert.deepEqual((await f.batch(ids)).results.map(row => row.status), ['already_installed', 'installed', 'installed']);
});

test('legacy AnySearch installation preserves a disabled copy, missing files require explicit repair', async t => {
  const f = await fixture(t);
  const legacy = () => f.manage('安装 AnySearch 技能', { action: 'install', id: 'anysearch' });
  assert.equal((await legacy()).enabled, true);
  await f.service.setMarketSkill(false, 'anysearch');
  assert.equal((await legacy()).enabled, false);
  const missing = join(f.root, 'anysearch', 'scripts', 'anysearch_cli.js');
  await unlink(missing);
  assert.equal((await f.install('anysearch')).status, 'needs_repair');
  await assert.rejects(readFile(missing), { code: 'ENOENT' });
  await f.service.repairMarketSkill();
  assert.ok((await readFile(missing)).length);
  assert.equal((await f.install('anysearch')).status, 'disabled');
  await f.manage('启用 AnySearch 技能', { action: 'enable', id: 'anysearch' });
  assert.equal((await f.install('anysearch')).status, 'already_installed');
});

test('a missing entry can still be diagnosed and only a recognized AnySearch installation can be restored', async t => {
  const f = await fixture(t);
  const snapshot = async id => (await f.service.marketSkills()).find(row => row.id === id);
  const anysearch = join(f.root, 'anysearch');
  await mkdir(anysearch);
  await writeFile(join(anysearch, 'notes.txt'), 'User notes');
  assert.equal((await f.install('anysearch')).status, 'conflict');
  assert.equal((await snapshot('anysearch')).repairable, false);
  await assert.rejects(f.service.repairMarketSkill());
  assert.deepEqual(await readdir(anysearch), ['notes.txt']);
  await unlink(join(anysearch, 'notes.txt'));
  await writeFile(join(anysearch, '.env'), 'Local configuration');
  await f.batch(['anysearch', 'prototype']);
  for (const id of ['anysearch', 'prototype']) {
    await unlink(join(f.root, id, 'SKILL.md'));
    const state = await snapshot(id);
    assert.equal(state.installed, false);
    assert.equal(state.status, 'needs_repair');
    assert.deepEqual(state.missing, ['SKILL.md']);
    assert.equal(Boolean(state.repairable), id === 'anysearch');
  }
  await f.service.repairMarketSkill();
  assert.equal((await snapshot('anysearch')).complete, true);
  assert.equal(await readFile(join(anysearch, '.env'), 'utf8'), 'Local configuration');
  assert.equal((await snapshot('prototype')).status, 'needs_repair');
});

test('external Markdown, directories and selected GitHub subdirectories still import without using the market', async t => {
  const f = await fixture(t);
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'workpai-skill-sources-')));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const entry = id => Buffer.from('---\nname: ' + id + '\ndescription: Test\n---\nTest procedure.');
  const install = source => f.manage('安装技能 ' + source, { action: 'install', source });
  const markdown = join(workspace, 'local.md');
  await writeFile(markdown, entry('local-file'));
  assert.equal((await install(markdown)).id, 'local-file');
  const folder = join(workspace, 'local folder');
  await mkdir(folder);
  await writeFile(join(folder, 'SKILL.md'), entry('local-folder'));
  await writeFile(join(folder, 'template.txt'), 'Local template');
  assert.equal((await f.manage('请从“' + folder + '”导入技能', { action: 'install', source: folder })).id, 'local-folder');
  assert.equal(await readFile(join(f.root, 'local-folder', 'template.txt'), 'utf8'), 'Local template');

  // Simulate the GitHub API rate limit and archive fallback, without a network connection.
  const archive = zipSync({
    'demo-main/skills/selected/SKILL.md': entry('selected'),
    'demo-main/skills/selected/template.txt': Buffer.from('Selected template'),
    'demo-main/skills/other/SKILL.md': entry('other'),
  });
  const lookup = t.mock.method(dns, 'lookup', async () => [{ address: '192.0.2.1', family: 4 }]);
  const get = t.mock.method(https, 'get', (url, options, receive) => {
    const api = url.hostname === 'api.github.com';
    assert.equal(url.href, api ? 'https://api.github.com/repos/example/demo/git/trees/main?recursive=1'
      : 'https://codeload.github.com/example/demo/zip/main');
    const response = Readable.from(api ? [] : [archive]);
    response.statusCode = api ? 403 : 200;
    receive(response);
    return response;
  });
  syncBuiltinESMExports();
  t.after(() => { get.mock.restore(); lookup.mock.restore(); syncBuiltinESMExports(); });
  assert.equal((await install('https://github.com/example/demo/tree/main/skills/selected')).id, 'selected');
  assert.equal(get.mock.callCount(), 2);
  assert.equal(await readFile(join(f.root, 'selected', 'template.txt'), 'utf8'), 'Selected template');
  assert.deepEqual((await readdir(f.root)).sort(), ['local-file', 'local-folder', 'selected']);
});
