import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { installCatalogSkill, installedSkillInfo, installMarketSkill, marketEntries, marketSkillComplete,
  rankWorkerSkills, uninstallMarketSkill } from './skill-market.mjs';
import mattCatalog from './matt-pocock-catalog.json' with { type: 'json' };

test('every built-in skill installs from bundled files without fetching', async t => {
  const config = await mkdtemp(join(tmpdir(), 'workpai-bundled-skills-'));
  t.after(() => rm(config, { recursive: true, force: true }));
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('Network disabled'); });
  const root = join(config, 'skills');
  await mkdir(root);

  for (const { id } of marketEntries) {
    await installCatalogSkill(config, id);
    assert.ok((await installedSkillInfo(config, id))?.marketplace, id);
    assert.ok((await readFile(join(root, id, 'LICENSE'))).length, id);
  }
  await installMarketSkill(config);
  assert.ok(await marketSkillComplete(config));
  assert.equal(fetch.mock.callCount(), 0);
});

test('bundled skills can restore missing files without overwriting existing files', async t => {
  const config = await mkdtemp(join(tmpdir(), 'workpai-bundled-repair-'));
  t.after(() => rm(config, { recursive: true, force: true }));
  const legacy = join(config, 'skills', 'prototype');
  await mkdir(legacy, { recursive: true });
  await writeFile(join(legacy, '.workpai-source.json'), JSON.stringify({
    repository: mattCatalog.repository, revision: mattCatalog.revision, group: 'engineering',
  }));
  await writeFile(join(legacy, 'LOGIC.md'), 'User notes');
  await installCatalogSkill(config, 'prototype');
  assert.equal(await readFile(join(legacy, 'LOGIC.md'), 'utf8'), 'User notes');
  assert.ok((await readFile(join(legacy, 'UI.md'))).length);
  assert.ok(await installedSkillInfo(config, 'prototype'));

  const anysearch = join(config, 'skills', 'anysearch');
  await mkdir(anysearch);
  await writeFile(join(anysearch, 'SKILL.md'), 'Existing instructions');
  await installMarketSkill(config);
  assert.equal(await readFile(join(anysearch, 'SKILL.md'), 'utf8'), 'Existing instructions');
  await unlink(join(anysearch, 'scripts', 'anysearch_cli.js'));
  assert.equal(await marketSkillComplete(config), false);
  await installMarketSkill(config);
  assert.ok(await marketSkillComplete(config));
  await uninstallMarketSkill(config);
  assert.equal(await installedSkillInfo(config, 'anysearch'), undefined);
  await installMarketSkill(config);
  assert.ok(await marketSkillComplete(config));
});

test('the installed skill catalog reads YAML block descriptions', async t => {
  const config = await mkdtemp(join(tmpdir(), 'workpai-skill-catalog-'));
  t.after(() => rm(config, { recursive: true, force: true }));
  const examples = [
    { id: 'folded', yaml: ['>-', '  Review Vue components.', '  Check responsive layouts.'],
      expected: 'Review Vue components. Check responsive layouts.' },
    { id: 'literal', yaml: ['|-', '  Record failures.', '  Capture successful workarounds.'],
      expected: 'Record failures.\nCapture successful workarounds.' },
    { id: 'inline', yaml: ['"Review: use \\"safe defaults\\"."'], expected: 'Review: use "safe defaults".' },
    { id: 'legacy', yaml: ['Review: old metadata.'], expected: 'Review: old metadata.' },
  ];
  for (const { id, yaml, expected } of examples) {
    const directory = join(config, 'skills', id);
    await mkdir(directory, { recursive: true });
    const [opening, ...lines] = yaml;
    await writeFile(join(directory, 'SKILL.md'), ['\uFEFF---', `name: ${id}`, `description: ${opening}`, ...lines,
      'description_zh: Separate metadata', '---', 'Skill body.'].join('\r\n'), 'utf8');
    const skill = await installedSkillInfo(config, id);
    assert.equal(skill.description, expected, id);
  }
});

test('skill suggestions are capped, use category as a preference, and can cross categories', () => {
  const distractors = Array.from({ length: 6 }, (_, index) => ({
    id: `office-${index}`, name: '公式检查', category: '开发与架构', description: '表格技能',
  }));
  const exact = { id: 'excel-check', name: 'Excel 公式检查', category: '专项工具', description: '核对公式与汇总口径' };
  const categoryOnly = { id: 'architecture', name: '架构建模', category: '开发与架构', description: '规划模块边界' };
  const skills = [categoryOnly, ...distractors, exact];

  const options = { category: '技术开发' };
  assert.deepEqual(rankWorkerSkills(skills, '核对 Excel 公式', options), [exact, ...distractors.slice(0, 4)]);
  assert.deepEqual(rankWorkerSkills([categoryOnly], '开发一个字幕编辑器', options), []);
  const outside = { ...distractors[0], id: 'alternate-office', category: '专项工具' };
  assert.deepEqual(rankWorkerSkills([outside, distractors[0]], '核对公式', options), [distractors[0], outside]);
  assert.deepEqual(rankWorkerSkills([outside, distractors[0]], '核对公式', { ...options, rankCategory: false }), [outside, distractors[0]]);
});
