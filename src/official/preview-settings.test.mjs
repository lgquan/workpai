import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Script } from 'node:vm';
import { prepareStartupMarker } from './data-directory.mjs';
import { adaptPreviewSettingsClient, createPreviewPreferences } from './preview-settings.mjs';

test('enables interactive preview for a fresh install and migrates an old preference only once', async t => {
  const cases = [
    { existing: false, legacy: true, expected: [true] },
    { existing: true, legacy: true, expected: [true] },
    { existing: true, legacy: false, expected: [false] },
    { existing: false, legacy: false, legacySaved: true, expected: [false] },
    { existing: true, legacy: true, previewSaved: false, expected: [] },
  ];
  for (const { existing, legacy, legacySaved, previewSaved, expected } of cases) {
    const dataRoot = await mkdtemp(join(tmpdir(), 'workpai-preview-settings-'));
    t.after(() => rm(dataRoot, { recursive: true, force: true }));
    if (existing) await writeFile((await prepareStartupMarker(dataRoot, 'chat-preferences-initialized')).path, '');
    const writes = [];
    const legacySection = { ns: 'ui-settings', value: { enabled: legacy }, user: legacySaved ? { enabled: legacy } : {} };
    let saved = previewSaved === undefined ? undefined : { enabled: previewSaved };
    const domain = {
      table: () => ({ get: () => saved, async put(_key, value) { saved = value; writes.push(value.enabled); } }),
      async close() {},
    };
    const ctx = { settings: { describe: () => [legacySection] }, storageDomain: { open: async () => domain } };
    const preferences = await createPreviewPreferences(ctx, dataRoot);
    legacySection.value.enabled = !legacy;
    await preferences.close();
    await (await createPreviewPreferences(ctx, dataRoot)).close();
    assert.deepEqual(writes, expected);
  }
});

test('registers distinct trajectory and HTML preview rows in the installed general settings client', async () => {
  const name = '@deepseek-ai/dsh-client-ui-settings-general';
  const source = await readFile(new URL(import.meta.resolve(`${name}/client`)), 'utf8');
  const result = adaptPreviewSettingsClient(`${name}/client.js`)(source);
  assert.doesNotThrow(() => new Script(result));
  assert.match(result, /ctx\.configForms\.developerTools\.setEnabled\(enabled\)/u);
  assert.match(result, /name:`settings.general.group.display.item`,id:`workpai-html-preview`/u);
  assert.match(result, /globalThis\.workPaiHtmlPreviewPreference/u);
  assert.match(result, /ctx\.locale\.resolveText\(\{"zh":"显示轨迹"/u);
  assert.match(result, /ctx\.locale\.resolveText\(\{"zh":"HTML 交互预览"/u);
  assert.doesNotMatch(result, /id:`open-document`/u);
  assert.doesNotMatch(result, /id:`current-version`/u);
});
