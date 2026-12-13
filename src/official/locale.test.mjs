import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { adaptLocaleClient } from './locale.mjs';

const moduleName = '@deepseek-ai/dsh-client-locale/client';
const source = await readFile(new URL(import.meta.resolve(moduleName)), 'utf8');
const adapted = adaptLocaleClient(`${moduleName}.js`)(source);

async function loadLocale(language, preference) {
  let plugin;
  let locale;
  const window = {
    __ModuleLoader__: {
      load({ factory }) {
        plugin = factory(() => ({ defineStore: definition => definition }));
      },
    },
  };
  const settings = {
    getSnapshot: () => ({ value: { preference } }),
    subscribe: () => () => {},
    set(field, value) {
      assert.equal(field, 'preference');
      preference = value;
    },
  };
  runInNewContext(adapted, {
    window,
    __DSH_LOCALE__: { read: () => ({ languages: [language], preference: null }), onChange() {} },
  });
  await plugin.apply({
    fiber: { uid: 1 }, configForms: { get: () => settings },
    effect: run => run(), emit() {}, on() {},
    slots: { installLocale() {}, inject() {} },
    provide(name, value) { if (name === 'locale') locale = value; },
  });
  return { locale, saved: () => preference };
}

test('the desktop locale catalog offers only Chinese and English on first launch and upgrade', async () => {
  for (const [system, saved, expected] of [
    ['zh-Hans-CN', undefined, 'zh'], ['zh-TW', undefined, 'zh'], ['ja-JP', undefined, 'en'],
    ['zh-CN', 'ja', 'zh'], ['fr-FR', 'fr', 'en'], ['zh-CN', 'en', 'en'], ['en-US', 'zh', 'zh'],
  ]) {
    const { locale } = await loadLocale(system, saved);
    const { active, locales } = locale.getSnapshot();
    assert.equal(active, expected);
    assert.deepEqual(Array.from(locales, item => item.id), ['zh', 'en']);
  }
});

test('manual language selection replaces the old preference and survives a change of system language', async () => {
  const { locale, saved } = await loadLocale('de-DE', 'de');
  assert.throws(() => locale.setLocale('de'), /not registered/u);
  locale.setLocale('zh');
  assert.equal(saved(), 'zh');
  const next = await loadLocale('en-US', saved());
  assert.equal(next.locale.getSnapshot().active, 'zh');
  next.locale.setLocale('en');
  assert.equal(next.saved(), 'en');
});
