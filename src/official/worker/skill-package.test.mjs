import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createWorkerService } from './service.mjs';
import { publishPersonalSkill } from './skill-authoring.mjs';
import * as skillFiles from './skill-files.mjs';
import { bindClaudeSkills } from '../generated/worker/claude-skills.js';

const id = 'weekly-report';
const source = 'drafts/' + id;
const resources = ['assets/weekly.docx', 'references/fields.md', 'scripts/summarize.py'];
const draft = { action: 'create', id, source, resources };
const markdown = '---\nname: weekly-report\ndescription: 生成周报\nmetadata:\n  owner: team\n---\n\n按[模板](assets/weekly.docx)和 `references/fields.md` 生成周报。';
const template = Buffer.from([80, 75, 3, 4, 0, 255, 254]);

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workpai-create-package-')));
  const dataRoot = join(root, 'data');
  const workspace = join(root, 'workspace');
  const config = join(dataRoot, 'workers', 'claude');
  const folder = join(config, 'skills', id);
  const from = join(workspace, source);
  for (const dir of ['references', 'scripts', 'assets']) await mkdir(join(from, dir), { recursive: true });
  await writeFile(join(from, 'SKILL.md'), markdown);
  await writeFile(join(from, resources[0]), template);
  await writeFile(join(from, resources[1]), '日期、进度、风险');
  await writeFile(join(from, resources[2]), 'raise RuntimeError("never run")');
  await writeFile(join(from, 'personal.txt'), 'not selected');
  const start = () => createWorkerService({ dataRoot, workspaceRegistry: { list: () => [{ id: 'test', path: workspace }] },
    models: { list: async () => [] } });
  let service = await start();
  t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true }); });
  const manage = (request, input) => service.manageSkills(input, { request, workspace, signal: new AbortController().signal });
  return { root, workspace, config, folder, from, manage,
    restart: async () => { await service.close(); service = await start(); },
    create: () => manage('帮我创建周报技能', draft),
    remove: () => manage('卸载周报技能', { action: 'remove', id }),
    lookup: async () => (await service.marketSkills()).find(skill => skill.id === id) };
}

test('save as a skill authorizes only the requested package creation and template in an isolated library', async t => {
  const { folder, manage } = await fixture(t);
  const input = { ...draft, resources: resources.slice(0, 2) };
  const request = 'Save this weekly report workflow as a skill and include the template.';
  await assert.rejects(manage(request + ' Never mind.', input), { status: 403 });
  await assert.rejects(manage('把周报流程和模板保存为技能。先别保存。', input), { status: 403 });
  await assert.rejects(stat(folder), { code: 'ENOENT' });
  const receipt = await manage(request, input);
  assert.equal(receipt.verified, true);
  assert.deepEqual(receipt.resources, input.resources);
  assert.deepEqual(await readFile(join(folder, resources[0])), template);
  await assert.rejects(stat(join(folder, resources[2])), { code: 'ENOENT' });
  await assert.rejects(stat(join(folder, 'personal.txt')), { code: 'ENOENT' });
});

test('a created package keeps only the declared resources, mounts after restart and supports a clean uninstall', async t => {
  const { config, folder, from, create, manage, restart, lookup, remove } = await fixture(t);
  const receipt = await create();
  assert.equal(receipt.id, id);
  assert.equal(receipt.verified, true);
  assert.deepEqual(receipt.resources, resources);
  assert.equal(receipt.tested, false);
  assert.match(receipt.warnings.join(' '), /summarize\.py/u);
  assert.equal(receipt.enabled, true);
  await assert.rejects(create(), /已存在|已有同 ID/u);
  await assert.rejects(stat(join(folder, '.workpai-imported')), { code: 'ENOENT' });
  assert.equal((await lookup()).installed, true);
  const edited = markdown.replace('metadata:\n  owner: team\n', '').replace('生成周报。', '按部门生成周报。');
  await manage('修改周报技能', { action: 'edit', id, markdown: edited });
  const saved = (await manage('查看周报技能', { action: 'read', id })).markdown;
  assert.match(saved, /按部门生成周报。/u);
  assert.match(saved, /owner: team/u);
  await assert.rejects(manage('修改周报技能', { action: 'edit', id, markdown: edited + '\n[坏链接](assets/missing.docx)' }), /missing/u);
  assert.equal(await readFile(join(folder, 'SKILL.md'), 'utf8'), saved);
  await manage('禁用周报技能', { action: 'disable', id });
  await restart();
  assert.equal((await lookup()).enabled, false);
  await manage('启用周报技能', { action: 'enable', id });
  assert.equal((await lookup()).enabled, true);
  const session = bindClaudeSkills(skillFiles).createClaudeSkills({ configRoot: config, skills: [id],
    signal: new AbortController().signal, reloadSkills: () => undefined });
  try {
    const { plugin } = await session.mount();
    const staged = join(plugin, 'skills', id);
    assert.deepEqual((await readdir(staged)).sort(), ['SKILL.md', 'assets', 'references', 'scripts']);
    assert.deepEqual(await readFile(join(staged, resources[0])), template);
    assert.equal(await readFile(join(staged, resources[1]), 'utf8'), '日期、进度、风险');
  } finally { await session.close(); }
  await remove();
  assert.equal(await lookup(), undefined);
  await assert.rejects(stat(folder), { code: 'ENOENT' });
  assert.deepEqual(await readFile(join(from, resources[0])), template);
});

test('single-file skills reject incomplete edits and missing references without replacing the original', async t => {
  const { folder, manage } = await fixture(t);
  await manage('请创建周报技能', { action: 'create', id, description: '生成周报', body: '请生成周报' });
  const path = join(folder, 'SKILL.md');
  const original = await readFile(path, 'utf8');
  for (const markdown of [original + '\n[模板](assets/missing.docx)', original.replace(/description: .*\n/u, ''),
    original + '\n[TODO: 内容]', original + '\n`references/missing.md`']) {
    await assert.rejects(manage('修改周报技能', { action: 'edit', id, markdown }), /SKILL\.md/u);
    assert.equal(await readFile(path, 'utf8'), original);
  }
});

test('created packages reject invalid headers, conflicting inputs and unsafe or missing files before publishing', async t => {
  const { root, config, workspace, from, create, manage } = await fixture(t);
  const publish = change => publishPersonalSkill(config, { ...draft, ...change }, undefined, workspace);
  await assert.rejects(manage('只查看周报技能', draft), /未授权/u);
  await assert.rejects(publishPersonalSkill(config, draft, undefined), /工作区/u);
  await assert.rejects(publishPersonalSkill(config, draft, AbortSignal.abort(), workspace), { name: 'AbortError' });
  await assert.rejects(publish({ body: '冲突', description: '冲突' }), /互斥|混用/u);
  await assert.rejects(publish({ resources: Array.from({ length: 128 }, (_, i) => 'example-' + i) }), /127/u);
  for (const path of ['.', '..', from, '../workspace/' + source, 'https://example.test/skill']) {
    await assert.rejects(publish({ source: path }), /相对|工作区/u);
  }
  await link(join(from, resources[1]), join(from, 'hardlink'));
  await assert.rejects(publish({}), /fields.md/u);
  await unlink(join(from, 'hardlink'));
  await symlink(join(from, 'assets'), join(from, 'linked'), 'junction');
  await writeFile(join(from, 'large'), Buffer.alloc(1024 * 1024 + 1));
  await writeFile(join(from, 'credentials.json'), '{}');
  await writeFile(join(from, 'raw.txt'), '-----BEGIN PRIVATE KEY-----\nSample');
  for (const name of ['ASSETS/WEEKLY.DOCX', 'SKILL.md', '.workpai-imported', 'credentials.json', '../outside',
    'linked/weekly.docx', 'large', 'missing', '.env', 'raw.txt', 'assets/SKILL.md']) {
    await assert.rejects(publish({ resources: [...resources, name] }), error => error.message.includes(name), name);
  }
  for (const change of [markdown.replace(id, 'another'), markdown.replace('生成周报\n', '["invalid"\n'),
    markdown + '\n[TODO: 请填写]', markdown + '\n[缺失](references/missing.md)',
    markdown + '\n请读取 references/missing.md。', markdown + '\n[越界](../escape.md)', markdown + '\n[越界](%2e%2e/escape.md)']) {
    await writeFile(join(from, 'SKILL.md'), change);
    await assert.rejects(create(), /SKILL\.md/u);
  }
  await assert.rejects(publishPersonalSkill(config, { id, description: '周报', body: '[模板](assets/absent.docx)' }), /absent/u);
  assert.deepEqual(await readdir(join(config, 'skills')), []);
  await writeFile(join(from, 'SKILL.md'), markdown + '\n[外链](https://example.test/)\n```text\n[举例](missing.md)\n```');
  await create();
  assert.equal((await readdir(root)).includes('escape.md'), false);
});

test('uninstall preserves the full created package on additions, changes or a lost ownership manifest', async t => {
  const { folder, create, lookup, remove } = await fixture(t);
  await create();
  await writeFile(join(folder, 'notes.txt'), 'keep');
  await assert.rejects(remove(), /notes.txt/u);
  assert.equal(await readFile(join(folder, 'notes.txt'), 'utf8'), 'keep');
  await unlink(join(folder, 'notes.txt'));
  await writeFile(join(folder, resources[0]), 'changed');
  await assert.rejects(remove(), /weekly.docx/u);
  assert.equal(await readFile(join(folder, resources[0]), 'utf8'), 'changed');
  await writeFile(join(folder, resources[0]), template);
  await unlink(join(folder, '.workpai-manifest.json'));
  await assert.rejects(remove(), /清单/u);
  assert.equal((await lookup()).enabled, true);
  assert.equal(await readFile(join(folder, 'SKILL.md'), 'utf8'), markdown);
});
