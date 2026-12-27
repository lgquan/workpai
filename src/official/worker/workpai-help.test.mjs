import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { stageWorkPaiHelp, verifyWorkPaiHelp } from '../../../scripts/build-workpai-help.mjs';
import { lookupWorkPaiHelp } from './workpai-help.mjs';

const root = resolve(import.meta.dirname, '../../..');
const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const publicRoot = existsSync(join(root, 'release/public')) ? join(root, 'release/public') : root;
const published = await readFile(join(publicRoot, 'docs/guide.md'), 'utf8');

test('offline help finds versioned product topics without a private workspace', () => {
  for (const [query, topic, evidence] of [
    ['模型在哪里配？', 'models', '添加模型提供商'],
    ['怎么给项目加知识库？', 'knowledge', '项目授权'],
    ['怎样设置项目权限？', 'permissions', '工作区内修改'],
    ['怎么退出计划模式？', 'planning', '/plan off'],
    ['我装过 tdd，为什么没用上？', 'skills', '已安装'],
    ['为什么连接器显示未连接？', 'connectors', '可用'],
    ['windows 权限诊断', 'windows', '批准'],
    ['Office 编辑失败', 'office', 'Python'],
    ['where is the API key configured?', 'models', '密钥'],
    ['更新版本', 'updates', '设置 → 关于'],
    ['怎么查看上下文占用？', 'usage', '/compact'],
    ['会话面板怎么看 Git 分支和增删行数？', 'conversations', '未提交'],
    ['全部更改包含未推送的提交吗？', 'conversations', '已提交但未推送'],
    ['如何让它独立审查交付物？', 'assistants', '独立审查'],
    ['how to disable installed skills', 'skills', '停用'],
  ]) {
    const result = lookupWorkPaiHelp({ query });
    assert.equal(result.status, 'matched', query);
    assert.equal(result.version, version);
    assert.equal(result.sections[0].topic, topic, query);
    const section = lookupWorkPaiHelp({ topic }).sections[0];
    assert.ok(section.title && section.text.includes(evidence), query);
    assert.ok(result.sections.length <= 3);
    assert.ok(result.sections.reduce((sum, item) => sum + item.text.length, 0) <= 2400);
  }
  assert.equal(lookupWorkPaiHelp({ query: '给我的项目写一份使用手册' }).status, 'no_match');
  assert.equal(lookupWorkPaiHelp({ query: 'password' }).status, 'no_match');
  assert.equal(lookupWorkPaiHelp({ topic: 'unknown-topic' }).status, 'no_match');
  for (const input of [{}, null, { topic: 'skills', query: '技能' }, { query: '连接器', path: 'file' },
    { topic: '../README' }, { query: 'https://example.test/guide' }, { query: '../skills' }, { query: 'C:\\private' },
    { query: '    ' }, { query: 'a'.repeat(1500) }]) {
    const result = lookupWorkPaiHelp(input);
    assert.equal(result.status, 'invalid_input');
    assert.deepEqual(result.sections, []);
  }
});

test('host and published layouts generate the same app asset; packaging checks contents and version', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'workpai-guide-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const files = [];
  for (const layout of ['maintainer', 'public']) {
    const workspace = join(temp, layout);
    const source = layout === 'public' ? workspace : join(workspace, 'release/public');
    const generated = join(workspace, 'src/official/generated');
    await mkdir(join(source, 'docs'), { recursive: true });
    await mkdir(generated, { recursive: true });
    await writeFile(join(workspace, 'package.json'), JSON.stringify({ version }));
    for (const file of ['README_zh-CN.md', 'CONTRIBUTING.md']) {
      await copyFile(join(publicRoot, file), join(source, file));
    }
    await writeFile(join(source, 'docs/guide.md'), published);
    if (source !== workspace) {
      await mkdir(join(workspace, 'docs'));
      await writeFile(join(workspace, 'docs/guide.md'), 'private notes');
    }
    await stageWorkPaiHelp(workspace, generated);
    await verifyWorkPaiHelp(workspace, workspace);
    const output = join(generated, 'workpai-help.json');
    files.push(await readFile(output, 'utf8'));
    assert.ok(!files.at(-1).includes('private notes'));
    await writeFile(output, '{}');
    await assert.rejects(verifyWorkPaiHelp(workspace, workspace));
    await stageWorkPaiHelp(workspace, generated);
    await writeFile(join(workspace, 'package.json'), JSON.stringify({ version: '0.0.0-test' }));
    await assert.rejects(verifyWorkPaiHelp(workspace, workspace));
    for (const invalid of [
      published.replace('help:skills ', 'help:models '),
      published.replace('help:skills ', 'help:renamed '),
      published.replace('#连接模型)', '#missing)'),
      published + '\n[notes](../../private.md)\n',
    ]) {
      assert.notEqual(invalid, published);
      await writeFile(join(source, 'docs/guide.md'), invalid);
      await assert.rejects(stageWorkPaiHelp(workspace, generated));
    }
    await rm(join(source, 'docs/guide.md'));
    await assert.rejects(stageWorkPaiHelp(workspace, generated));
  }
  assert.equal(files[0], files[1]);
});

test('missing, corrupt or outdated guides degrade without preventing the runtime from loading', async t => {
  // Keep the mock application under this checkout so its isolated JS can resolve the same runtime dependencies.
  const app = await mkdtemp(join(import.meta.dirname, '.build-help-'));
  t.after(() => rm(app, { recursive: true, force: true }));
  const folder = join(app, 'src/official/generated');
  await mkdir(join(folder, 'worker'), { recursive: true });
  const entry = join(folder, 'worker/workpai-help.js');
  await copyFile(join(root, 'src/official/generated/worker/workpai-help.js'), entry);
  await writeFile(join(app, 'package.json'), JSON.stringify({ type: 'module', version }));
  const { lookupWorkPaiHelp: lookup } = await import(pathToFileURL(entry).href);
  const index = JSON.parse(await readFile(join(root, 'src/official/generated/workpai-help.json'), 'utf8'));
  for (const raw of [null, '{', '{}', JSON.stringify({ ...index, version: '0.0.0-test' })]) {
    if (raw !== null) await writeFile(join(folder, 'workpai-help.json'), raw);
    const result = lookup({ query: '计划模式' });
    assert.equal(result.status, 'unavailable');
    assert.deepEqual(result.sections, []);
  }
  const sections = index.sections.slice(0, 4).map(section => ({ ...section, keywords: ['fixture'], text: 'a'.repeat(1000) }));
  await writeFile(join(folder, 'workpai-help.json'), JSON.stringify({ ...index, sections }));
  const { sections: hits } = lookup({ query: 'fixture' });
  assert.equal(hits.length, 3);
  assert.equal(hits[2].truncated, true);
  assert.equal(hits[2].text.length, 400);
  assert.equal(lookup({ topic: hits[2].topic }).sections[0].text.length, 1000);
});
