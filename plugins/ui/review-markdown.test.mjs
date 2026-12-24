import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createMarkdownLabels, reviewMarkdown } from './generated/markdown.js';

async function loadPrimitives() {
  const require = createRequire(import.meta.url);
  const chunks = new Map();
  const load = ({ chunk, factory }) => {
    chunks.set(chunk, factory(name => name.startsWith('./') ? chunks.get(name.slice(2)) : require(name)));
  };
  const file = new URL(import.meta.resolve('@deepseek-ai/dsh-client-ui-primitives/client'));
  runInNewContext(await readFile(file, 'utf8'), {
    window: { __ModuleLoader__: { load }, addEventListener() {} },
    document: { compatMode: 'CSS1Compat', addEventListener() {}, createElement() { return {}; } },
    TextEncoder, TextDecoder, URL, URLSearchParams, console, setTimeout, clearTimeout,
  });
  return chunks.get(undefined);
}

test('Marina review code blocks and footnotes render with the installed DSH client in both languages', async () => {
  const { MarkdownText } = await loadPrimitives();
  const body = ['~~~', 'hello', '~~~', '', 'note[^1]', '', '[^1]: referenced'].join('\n');
  let english = false;
  const labels = createMarkdownLabels((zh, en) => english ? en : zh);
  const render = () => renderToStaticMarkup(React.createElement(MarkdownText, reviewMarkdown(body, labels)));
  assert.match(render(), /hello.*脚注.*referenced/su);
  english = true;
  assert.match(render(), /hello.*Footnotes.*referenced/su);
});
