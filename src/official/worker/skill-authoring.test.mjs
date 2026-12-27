import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { zipSync } from 'fflate';
import { forwardedSkillRequest, publishPersonalSkill, requestedSkillActions } from './skill-authoring.mjs';
import { installedSkillInfo, rankWorkerSkills } from './skill-market.mjs';
import { stageSkillResources } from './skill-files.mjs';
import { createWorkerService } from './service.mjs';
import { setTimeout as delay } from 'node:timers/promises';

test('skill publishing is admitted only for an explicit current user request', () => {
  const message = text => ({ source: { kind: 'user', rpcId: 'request' }, content: [{ type: 'text', text }] });
  assert.ok(forwardedSkillRequest(message('帮我创建一个技能，教用户如何制作幻灯片。')));
  assert.ok(requestedSkillActions('帮我写技能').includes('create'));
  assert.ok(requestedSkillActions('你知道我有几个技能吗？').includes('list'));
  assert.ok(requestedSkillActions('把发布检查技能改成按环境分别复核').includes('edit'));
  assert.deepEqual(requestedSkillActions('请改写技能'), ['list', 'read', 'edit']);
  assert.ok(requestedSkillActions('就是技能我们能装吗？如果这个技能对UI页面优化有好处的话，我希望装一下').includes('install'));
  assert.deepEqual(requestedSkillActions('我想安装插件，看看这里面插件'), []);
  assert.deepEqual(requestedSkillActions('删除知识库里的笔记并查看技能'), ['list', 'read']);
  assert.deepEqual(requestedSkillActions('不要去查看并删除技能'), []);
  assert.ok(requestedSkillActions('把知识库操作流程做成技能').includes('create'));
  for (const text of ['请问怎么创建技能？', '先不要创建这个技能。', '帮我创建一个技能创建专家。']) {
    assert.equal(forwardedSkillRequest(message(text)), '', text);
  }
  assert.equal(forwardedSkillRequest({ ...message('给我做个技能'), source: { kind: 'user', rpcId: 'screen-voice-123' } }), '');
});

test('save as a skill admits explicit Chinese and English requests but not file saves or withdrawals', () => {
  for (const text of ['把周报流程和模板保存为技能', '请帮我把这个流程保存为一个技能。', '请把周报总结流程保存为技能。',
    '把更新检查流程保存为技能，保留这份模板。', 'Save the build and deploy workflow as a skill.',
    'Save this weekly report workflow as a skill and include the template.', 'Please save it as a skill.']) {
    assert.deepEqual(requestedSkillActions(text), ['list', 'read', 'create'], text);
  }
  for (const text of ['不要把周报保存为技能', '把周报保存为技能。算了，先不保存。', '如何把这个流程保存为技能？',
    '把流程保存为技能说明.md', '把这个技能保存为文件', '请解释“把周报保存为技能”', '保存为 SKILL.md',
    'Save this skill as a file.', 'Save it as a skill.md', 'Save the report as a skill?', 'Do not save it as a skill.',
    '把周报生成流程保存为技能。算了，先不保存。', 'Save this build workflow as a skill.md',
    'Save this build workflow as a skill. Never mind.', 'The example says: Save it as a skill.']) {
    assert.equal(requestedSkillActions(text).includes('create'), false, text);
  }
});

test('delegated installs complete only with an actual receipt for the user-selected skill', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workpai-skill-install-receipt-')));
  const workspace = join(root, 'workspace');
  await mkdir(workspace);
  await writeFile(join(workspace, 'impeccable.md'), '---\nname: impeccable\ndescription: Test layout\n---\nTest layout.');
  await writeFile(join(workspace, 'other.md'), '---\nname: other\ndescription: Other skill\n---\nTest layout.');
  const runs = [];
  const service = await createWorkerService({ dataRoot: join(root, 'data'),
    workspaceRegistry: { list: () => [{ id: 'test', path: workspace }] },
    models: { select: async model => model, resolve: async model => model },
    async run({ prompt, skillManager }) {
      runs.push(prompt);
      assert.equal(typeof skillManager, 'function');
      if (runs.length === 2) {
        await assert.rejects(skillManager({ action: 'install', source: 'other.md' }), /来源技能 ID/u);
        await skillManager({ action: 'install', source: 'impeccable.md' });
      }
      return { text: '专家称安装完成。' };
    } });
  t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true }); });
  const admin = service.listWorkers().find(worker => worker.role === '技能管理');
  const text = '请在 WorkPai 技能库安装 impeccable 技能。';
  const request = { workerName: admin.name, workerId: admin.id, conversationId: 'project', workspace,
    modelSelection: { provider: 'example', model: 'fixture' }, skillTarget: 'impeccable', skillRequest: text,
    prompt: '仅安装用户已确认的技能。', sourceRequests: [{ id: 'owner-input', text }] };

  async function dispatch(submissionId) {
    const task = await service.dispatch({ ...request, submissionId });
    for (let i = 0; i < 100; i++) {
      const result = service.getTask(task.id);
      if (result.status === 'failed' || result.status === 'completed') return result;
      await delay(10);
    }
    assert.fail('The dispatch did not finish');
  }
  const missing = await dispatch('missing-receipt');
  assert.equal(missing.status, 'failed');
  assert.match(missing.error, /未取得技能安装回执/u);
  assert.match(runs[0], /请在 WorkPai 技能库安装 impeccable 技能/u);
  const installed = await dispatch('installed');
  assert.equal(installed.status, 'completed');
  assert.match(installed.result, /安装回执.*"id":"impeccable"/u);
  assert.equal((await service.marketSkills()).some(skill => skill.id === 'other'), false);
});

test('skill management imports, edits, toggles, and uninstalls a package through the shared catalog', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workpai-skill-manager-')));
  const workspace = join(root, 'workspace');
  const dataRoot = join(root, 'data');
  await Promise.all([mkdir(workspace), mkdir(dataRoot)]);
  const service = await createWorkerService({ dataRoot, workspaceRegistry: { list: () => [{ id: 'test', path: workspace }] },
    models: { list: async () => [] } });
  t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true }); });
  const manage = (request, input) => service.manageSkills(input, { request, workspace, signal: new AbortController().signal });
  const id = 'release-review';
  const source = 'release.zip';
  const original = '---\nname: release-review\ndescription: 核对发布清单\n---\n\n请检查交付。';
  const markdown = original.replace('请检查交付。', '请检查交付与验证记录。');
  await writeFile(join(workspace, source), zipSync({
    'release-review/SKILL.md': Buffer.from(original),
    'release-review/references/checklist.md': Buffer.from('Checklist'),
    'release-review/../../escaped.md': Buffer.from('ignore'),
  }));
  assert.deepEqual(await manage('帮我安装 release.zip 技能', { action: 'install', source }), { id, action: 'install', enabled: true });
  const dir = join(dataRoot, 'workers', 'claude', 'skills', id);
  assert.ok((await stat(join(dir, 'references', 'checklist.md'))).isFile());
  await assert.rejects(stat(join(dataRoot, 'workers', 'claude', 'escaped.md')), { code: 'ENOENT' });
  await assert.rejects(manage('查看这个技能', { action: 'remove', id }), /未授权/u);
  await manage('修改这个技能', { action: 'edit', id, markdown });
  assert.deepEqual(await service.marketSkillDetails(id), { markdown });
  await manage('停用这个技能', { action: 'disable', id });
  assert.equal((await service.marketSkills()).find(skill => skill.id === id).enabled, false);
  await manage('启用这个技能', { action: 'enable', id });
  assert.equal((await service.marketSkills()).find(skill => skill.id === id).enabled, true);
  await manage('卸载这个技能', { action: 'remove', id });
  await assert.rejects(stat(dir), { code: 'ENOENT' });
  assert.ok(!(await service.marketSkills()).some(skill => skill.id === id));
  await assert.rejects(manage('重新安装这个技能', { action: 'install', source }), /来源/u);
  assert.deepEqual(await manage('重新安装 release.zip 技能', { action: 'install', source }), { id, action: 'install', enabled: true });
});

test('publishing saves a discoverable personal skill and preserves existing content', async t => {
  const configDir = await mkdtemp(join(tmpdir(), 'workpai-authoring-'));
  t.after(() => rm(configDir, { recursive: true, force: true }));
  await mkdir(join(configDir, 'skills'));
  const input = { id: 'release-review', description: '核查发布说明与版本变更', body: '# 核查\n确认发布说明列出了变更。' };
  const { id, description } = input;
  assert.deepEqual(await publishPersonalSkill(configDir, input), { id, description });
  assert.deepEqual(await publishPersonalSkill(configDir, input), { id, description, existing: true });
  await assert.rejects(publishPersonalSkill(configDir, { ...input, body: '覆盖' }), /已有同 ID/u);
  await assert.rejects(publishPersonalSkill(configDir, { ...input, id: '../elsewhere' }), /技能 ID/u);
  await assert.rejects(publishPersonalSkill(configDir, { ...input, id: 'anysearch' }), /系统保留/u);
  await assert.rejects(publishPersonalSkill(configDir, { ...input, id: 'too-long', body: '字'.repeat(22_000) }), /64 KB/u);
  const installed = await installedSkillInfo(configDir, id);
  assert.equal(installed.description, description);
  assert.deepEqual(rankWorkerSkills([installed], '请核查发布说明和版本变更').map(skill => skill.id), [id]);
});

test('market catalog keeps categorized skills after uninstall and excludes personal skills', async t => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'workpai-market-catalog-'));
  const service = await createWorkerService({ dataRoot, workspaceRegistry: { list: () => [] },
    models: { list: async () => [] } });
  t.after(async () => { await service.close(); await rm(dataRoot, { recursive: true, force: true }); });
  const config = join(dataRoot, 'workers', 'claude', 'skills');
  const skillFolder = join(config, 'prototype');
  const localFolder = join(config, 'my-skill');
  await Promise.all([mkdir(skillFolder), mkdir(localFolder)]);
  await Promise.all([
    writeFile(join(skillFolder, 'SKILL.md'), '---\nname: prototype\ndescription: Installed copy\n---\n'),
    writeFile(join(skillFolder, '.workpai-source.json'), JSON.stringify({ repository: 'mattpocock/skills', group: 'engineering' })),
    writeFile(join(localFolder, 'SKILL.md'), '---\nname: my-skill\ndescription: Created locally\n---\n'),
  ]);
  const view = await service.marketSkills();
  assert.equal(view.filter(skill => skill.marketplace).length, 42);
  assert.equal(view.filter(skill => skill.id === 'prototype').length, 1);
  assert.ok(view.some(skill => skill.id === 'prototype' && skill.marketplace && skill.installed && skill.category === '开发与架构'));
  assert.ok(view.some(skill => skill.id === 'my-skill' && skill.installed && !skill.marketplace));
  const glass = view.find(skill => skill.id === 'liquid-glass');
  assert.ok(glass.marketplace && !glass.installed && glass.category === '开发与架构');
  const installed = await service.setMarketSkill(true, glass.id);
  const entry = installed.find(skill => skill.id === glass.id);
  assert.ok(entry.marketplace && entry.enabled && entry.installed && entry.category === glass.category);
  const staging = join(dataRoot, 'staged');
  await stageSkillResources(await realpath(join(config, glass.id)), staging);
  assert.match(await readFile(join(staging, 'references', 'components.md'), 'utf8'), /^# GlassTabs$/m);
  assert.match(await readFile(join(staging, 'references', 'layout.md'), 'utf8'), /^# Building a screen$/m);
  const removed = await service.removeMarketSkill(glass.id);
  assert.deepEqual(removed.find(skill => skill.id === glass.id), glass);
  await assert.rejects(stat(join(config, glass.id)), { code: 'ENOENT' });
  await service.setMarketSkill(true, glass.id);
  assert.match((await service.marketSkillDetails(glass.id)).markdown, /^# Liquid Glass UI$/m);

  const after = await service.removeMarketSkill('prototype');
  assert.ok(after.some(skill => skill.id === 'prototype' && skill.marketplace && !skill.installed));
  assert.ok(after.some(skill => skill.id === 'my-skill' && skill.installed));
});
