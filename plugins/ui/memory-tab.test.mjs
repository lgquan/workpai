import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { Script } from 'node:vm';
import { memoryTabAdapter, memoryTabStatusSlot, memoryView } from './memory-tab.mjs';

test('the installed DSH conversation bundle exposes the warning slot only on the memory tab', async () => {
  const moduleId = '@deepseek-ai/dsh-client-ui-conversation';
  const source = await readFile(new URL(import.meta.resolve(`${moduleId}/client`)), 'utf8');
  const adapter = memoryTabAdapter(`${moduleId}/client.js`);
  const patched = adapter(source);
  assert.doesNotThrow(() => new Script(patched));
  assert.ok(patched.includes(`viewTab.id===${JSON.stringify(memoryView)}`));
  assert.ok(patched.includes(`renderSlot(${JSON.stringify(memoryTabStatusSlot)},{})`));
  assert.ok(patched.includes(`"${memoryTabStatusSlot}":{kind:\`single\`,scope:\`root\`}`));
  assert.equal(memoryTabAdapter('other/client.js'), undefined);
});
