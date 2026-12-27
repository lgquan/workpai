import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { bindClaudeSkills } from '../generated/worker/claude-skills.js';
import { createServiceSkills } from '../generated/worker/service-skills.js';
import * as skillFiles from './skill-files.mjs';

async function fixture(t) {
  const configDir = await mkdtemp(join(tmpdir(), 'workpai-catalog-'));
  t.after(() => rm(configDir, { recursive: true, force: true }));
  const personal = join(configDir, 'skills');
  const external = join(configDir, 'external');
  const state = { workers: [], tasks: { select: () => [] } };
  const service = createServiceSkills({
    configDir, externalSkillDirectory: external, getState: () => state, requireOpen() {},
    transaction: change => change(state), listClaudeWorkerSkills: bindClaudeSkills(skillFiles).listClaudeWorkerSkills,
  });
  async function install(root, id, description) {
    await mkdir(join(root, id), { recursive: true });
    await writeFile(join(root, id, 'SKILL.md'), `---\nname: ${id}\ndescription: ${description}\n---\nBody only for ${id}.`);
  }
  return { service, personal, external, install, catalog: (signal = new AbortController().signal) => service.availableWorkerSkills(signal) };
}

test('the entire personal catalog remains available beyond management page and description limits', async t => {
  const { personal, install, catalog } = await fixture(t);
  const expected = [];
  for (let i = 0; i < 300; i++) {
    const id = 'sample-' + i;
    const description = 'A'.repeat(1100) + '-end-' + i;
    await install(personal, id, description);
    expected.push({ id, name: id, source: 'personal', description });
  }
  const rows = await catalog();
  assert.equal(rows.length, expected.length);
  assert.deepEqual(new Set(rows), new Set(expected));
});

test('same-name external skills appear only while the exact revision is authorized', async t => {
  const { service, personal, external, install, catalog } = await fixture(t);
  await install(personal, 'report', 'Local report');
  await install(external, 'report', 'Shared report');
  const local = { id: 'report', name: 'report', source: 'personal', description: 'Local report' };
  assert.deepEqual(await catalog(), [local]);
  const item = (await service.marketSkills()).find(row => row.external);
  await service.setMarketSkill(true, item.id, item.external.revision);
  assert.deepEqual(new Set(await catalog()), new Set([
    local, { id: item.id, name: 'report', source: 'external', description: 'Shared report' },
  ]));
  await install(external, 'report', 'Changed report');
  assert.deepEqual(await catalog(), [local]);
  await service.removeMarketSkill(item.id);
  await install(external, 'report', 'Shared report');
  assert.deepEqual(await catalog(), [local]);
});

test('catalog cancellation propagates without returning an empty or partial result', async t => {
  const { personal, install, catalog } = await fixture(t);
  await install(personal, 'report', 'A report');
  const controller = new AbortController();
  const reading = catalog(controller.signal);
  controller.abort();
  await assert.rejects(reading, { name: 'AbortError' });
  await assert.rejects(catalog(controller.signal), { name: 'AbortError' });
});

test('a missing library is empty while an inaccessible catalog reports the failure', async t => {
  const { personal, catalog } = await fixture(t);
  assert.deepEqual(await catalog(), []);
  await writeFile(personal, 'Not a skill directory');
  await assert.rejects(catalog(), { code: 'ENOTDIR' });
});

test('disabled, missing and oversized entries cannot hide a valid legacy skill or leak its body', async t => {
  const { service, personal, install, catalog } = await fixture(t);
  await install(personal, 'disabled', 'Disabled');
  await service.setMarketSkill(false, 'disabled');
  await install(personal, 'anysearch', 'Managed separately');
  await service.setMarketSkill(false, 'anysearch');
  await install(personal, 'oversized', 'X'.repeat(skillFiles.maxSkillBytes));
  await mkdir(join(personal, 'missing'));
  await mkdir(join(personal, 'legacy'));
  await writeFile(join(personal, 'legacy', 'SKILL.md'), 'Only instructions, no heading or metadata.');
  assert.deepEqual(await catalog(), [{ id: 'legacy', name: 'legacy', description: '', source: 'personal' }]);
});
