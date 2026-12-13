import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

test('WorkPai client requests the DSH session model catalog namespace used by memory settings', async () => {
  const client = await readFile(new URL('./client.js', import.meta.url), 'utf8');
  const pluginStart = client.indexOf("return {\n      inject:");
  assert.notEqual(pluginStart, -1);
  const pluginInject = client.slice(pluginStart, client.indexOf('\n      async apply(ctx)', pluginStart));
  assert.match(pluginInject, /'remote\.session'/);
});

test('memory settings keep rendering when the model catalog namespace is unavailable', async () => {
  const client = await readFile(new URL('./client.memory.js', import.meta.url), 'utf8');
  assert.match(client, /Promise\.resolve\(\)\s*\.then\(\(\) => ctx\.remote\.session\.modelCatalog\(\)\)\s*\.catch\(\(\) => null\)/u);
  assert.doesNotMatch(client, /Map\.groupBy/u);
});

test('the memory settings slot catches a component render error and presents it in the page', async () => {
  const client = await readFile(new URL('./client.js', import.meta.url), 'utf8');
  const memory = await readFile(new URL('./client.memory.js', import.meta.url), 'utf8');
  assert.match(client, /MemorySettingsBoundary, null, h\(MemorySettings, \{ ctx \}\)/u);
  assert.match(memory, /记忆设置暂时无法显示/u);
});
