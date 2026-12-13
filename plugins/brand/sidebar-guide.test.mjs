import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { Script } from 'node:vm';
import { sidebarGuideAdapter } from './sidebar-guide.mjs';

test('the right sidebar guide title uses the live sidebar locale even for restored tabs', async () => {
  const name = '@deepseek-ai/dsh-client-ui-sidebar-right/client';
  const source = await readFile(new URL(import.meta.resolve(name)), 'utf8');
  const adapted = sidebarGuideAdapter(`${name}.js`)(source);
  assert.doesNotThrow(() => new Script(adapted));
  assert.ok(adapted.includes('name:`sidebar.right.pane.tab.title`,key:GUIDE_ID,locale:NS},GuideTitle'));
  assert.ok(adapted.includes('GuideBody_module_css_default.titleIcon}),t(`tab.guide.title`)'));
  assert.ok(adapted.includes('workpai.sidebar.guide-search'));
});
