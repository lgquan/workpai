import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { test } from 'node:test';
import { defaultSkillDirectory, discoverExternalSkills, isExternalSkillId, readExternalSkill } from '../generated/worker/external-skills.js';

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workpai-external-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function writeSkill(entry, name) {
  const markdown = `---\nname: ${name}\ndescription: >-\n  处理本地\n  报表\n---\n按模板填写。\n`;
  await mkdir(entry, { recursive: true });
  await writeFile(join(entry, 'SKILL.md'), markdown);
  return markdown;
}

test('the installed list discovers the declared skill name in the default directory layout', async t => {
  assert.equal(defaultSkillDirectory(), join(homedir(), '.agents', 'skills'));
  const root = await fixture(t);
  const source = join(root, '.agents', 'skills');
  const entry = join(source, 'my-folder');
  const markdown = await writeSkill(entry, 'report-builder');
  const rows = await discoverExternalSkills(source);
  assert.equal(rows.length, 1);
  assert.match(rows[0].id, /^ext_[a-f0-9]{16}-report-builder$/u);
  assert.deepEqual(rows[0], { id: rows[0].id, name: 'report-builder', description: '处理本地 报表',
    source, entry, path: entry, markdown });
});

test('linked and direct entries for the same skill appear once, distinct skills sharing a name remain selectable', async t => {
  const root = await fixture(t);
  const source = join(root, '.agents', 'skills');
  const entry = join(source, 'alias');
  const path = join(root, 'tool', 'versions', 'v1');
  const other = join(source, 'custom');
  const markdown = await writeSkill(path, 'reports');
  await writeSkill(other, 'reports');
  await symlink(path, entry, 'junction');
  await symlink(other, join(source, 'duplicate'), 'junction');
  const rows = await discoverExternalSkills(source);
  assert.deepEqual(rows.map(row => [row.source, row.entry, row.path]), [[source, entry, path], [source, other, other]]);
  assert.notEqual(rows[0].id, rows[1].id);
  const latest = markdown + '追加说明';
  await writeFile(join(path, 'SKILL.md'), latest);
  const reread = await readExternalSkill(entry);
  assert.equal(reread.id, rows[0].id);
  assert.equal(reread.markdown, latest);
});

test('the Worker keeps the original display name and selects external skills by stable, bounded ids', async t => {
  const entry = await fixture(t);
  const name = 'My_Report-' + 'X'.repeat(54);
  await writeSkill(entry, name);
  const skill = await readExternalSkill(entry);
  assert.equal(skill.name, name);
  assert.match(skill.id, /^ext_[a-f0-9]{16}-my_report-x{33}$/u);
  assert.equal(isExternalSkillId(skill.id), true);
  for (const invalid of ['external-demo', skill.id + 'x', skill.id.toUpperCase(), 'ext-123456789abcdefg-topic']) {
    assert.equal(isExternalSkillId(invalid), false);
  }
  const alias = process.platform === 'win32' ? entry.toUpperCase() : entry + '/';
  assert.equal((await readExternalSkill(alias)).id, skill.id);
  await writeSkill(entry, name.slice(0, -1) + 'Y');
  assert.notEqual((await readExternalSkill(entry)).id, skill.id);
});

test('external skill discovery reads local agents/openai.yaml as text without launching code or changing skill files', async t => {
  const entry = await fixture(t);
  await writeSkill(entry, 'report');
  const yaml = 'dependencies:\n  tools:\n    - type: mcp\n      value: test-reports\n';
  await mkdir(join(entry, 'agents'));
  await writeFile(join(entry, 'agents', 'openai.yaml'), yaml);
  await writeFile(join(entry, 'run.cjs'), 'require("node:fs").writeFileSync(__dirname + "/ran", "ran");');
  const [skill] = await discoverExternalSkills(entry);
  assert.equal(skill.openaiYaml, yaml);
  assert.deepEqual((await readdir(entry)).sort(), ['SKILL.md', 'agents', 'run.cjs']);
});

test('a linked skill directory grants no access through linked files or an agents junction', async t => {
  const root = await fixture(t);
  const source = join(root, 'external');
  const outside = join(root, 'outside');
  const entry = join(source, 'valid');
  await writeSkill(outside, 'outside');
  await writeFile(join(outside, 'openai.yaml'), 'secret data');
  await writeSkill(entry, 'valid');
  await symlink(outside, join(entry, 'agents'), 'junction');
  const linked = join(source, 'linked');
  await mkdir(linked);
  await link(join(outside, 'SKILL.md'), join(linked, 'SKILL.md'));
  const rows = await discoverExternalSkills(source);
  assert.deepEqual(rows.map(skill => [skill.name, skill.openaiYaml]), [['valid', undefined]]);
  assert.equal(await readExternalSkill(linked), undefined);
});

test('only local absolute entries are eligible, malformed and unavailable directories do not break discovery', async t => {
  const root = await fixture(t);
  const entry = join(root, 'reports');
  await writeSkill(entry, 'reports');
  const malformed = [root, 'unexpected', '..', 'reports'].join(sep);
  const missing = join(root, 'missing');
  const bad = [malformed, missing, 'relative/path', 'file:///external', entry + '\0'];
  if (process.platform === 'win32') bad.push('\\\\?\\' + entry);
  assert.equal(await readExternalSkill(malformed), undefined);
  for (const directory of bad) assert.deepEqual(await discoverExternalSkills(directory), []);
  assert.equal((await discoverExternalSkills(entry))[0].name, 'reports');
});

test('invalid or oversized entries are skipped without hiding a valid skill with oversized optional metadata', async t => {
  const root = await fixture(t);
  const bad = ['---\nname: headers-only\ndescription: no body\n---\n  ', 'no metadata',
    '---\nname: ../bad\ndescription: bad\n---\ntext', '---\nname: big\ndescription: large\n---\n' + '大'.repeat(22000)];
  for (const [index, markdown] of bad.entries()) {
    const folder = join(root, String(index));
    await mkdir(folder);
    await writeFile(join(folder, 'SKILL.md'), markdown);
  }
  const entry = join(root, 'valid');
  await writeSkill(entry, 'report');
  await mkdir(join(entry, 'agents'));
  await writeFile(join(entry, 'agents', 'openai.yaml'), Buffer.alloc(65537));
  const rows = await discoverExternalSkills(root);
  assert.deepEqual(rows.map(row => [row.name, row.openaiYaml]), [['report', undefined]]);
});

test('discovery reads only direct children and bounds the list to 256 skills in entry order', async t => {
  const root = await fixture(t);
  const first = join(root, 'first');
  await writeSkill(first, 'preferred');
  await writeSkill(join(root, 'a', 'nested'), 'nested');
  await Promise.all(Array.from({ length: 256 }, (_, index) => {
    const name = 'skill-' + String(index).padStart(3, '0');
    return writeSkill(join(root, name), name);
  }));
  const rows = await discoverExternalSkills(root);
  assert.equal(rows.length, 256);
  assert.equal(rows[0].name, 'preferred');
  assert.equal(rows[1].name, 'skill-000');
  assert.equal(rows.at(-1).name, 'skill-254');
});
