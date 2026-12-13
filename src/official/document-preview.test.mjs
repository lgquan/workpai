import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { Script } from 'node:vm';
import { adaptDocumentPreviewClient, createDocumentPreviews, documentPreviewScheme, packDocumentImages } from './document-preview.mjs';

test('serves only published documents with an isolated policy and releases them independently', async () => {
  const previews = createDocumentPreviews();
  const first = previews.publish('<h1>Preview one</h1>', true);
  const second = previews.publish('<h1>Preview two</h1>', false);
  assert.notEqual(first, second);
  assert.equal(new URL(first).protocol, `${documentPreviewScheme}:`);

  const response = previews.serve(new Request(first));
  assert.equal(await response.text(), '<h1>Preview one</h1>');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const policy = response.headers.get('content-security-policy');
  assert.match(policy, /default-src 'none'/u);
  assert.match(policy, /frame-ancestors dsh-app:\/\/app/u);
  assert.match(policy, /sandbox allow-scripts$/u);
  const staticPolicy = previews.serve(new Request(second)).headers.get('content-security-policy');
  assert.match(staticPolicy, /script-src 'none'/u);
  assert.match(staticPolicy, /style-src 'unsafe-inline' data:/u);
  assert.match(staticPolicy, /; sandbox$/u);
  assert.equal(previews.serve(new Request(first, { method: 'POST' })).status, 404);
  assert.equal(previews.serve(new Request(`${first}/other.html`)).status, 404);

  previews.release(first);
  assert.equal(previews.serve(new Request(first)).status, 404);
  assert.equal(await previews.serve(new Request(second)).text(), '<h1>Preview two</h1>');
  previews.clear();
  assert.equal(previews.serve(new Request(second)).status, 404);
});

test('adapts both DSH preview modes and skips packing scripts in static mode', async () => {
  const name = '@deepseek-ai/dsh-client-ui-sidebar-documentpreview';
  const source = await readFile(new URL(import.meta.resolve(`${name}/client`)), 'utf8');
  const result = adaptDocumentPreviewClient(`${name}/client.js`)(source);
  assert.doesNotThrow(() => new Script(result));
  assert.match(result, /await globalThis\.officialDesktop\.publishDocumentPreview\(html,interactive\)/u);
  assert.match(result, /controller\.signal\.aborted\|\|signal\.aborted\)\{globalThis\.officialDesktop\.releaseDocumentPreview\(url\)/u);
  assert.match(result, /sandbox:interactive\?`allow-scripts`:``/u);
  assert.match(result, /await packDocumentImages\(template,readRelative,signal,assets,/u);
  assert.match(result, /asset\.data\.toBase64\(\)/u);
  assert.match(result, /if\(script&&!interactive\)continue;/u);
  assert.match(result, /interactivePreview:globalThis\.workPaiHtmlPreviewPreference/u);
  assert.match(result, /createStaticPreviewDocument\(bundle,purify_default\.sanitize,decodeText\)/u);
});

test('packs bounded local image references and tolerates missing images', async () => {
  const references = [
    ['img', 'https://example.com/remote.svg'], ['img', '/absolute.png'], ['img', 'missing.png'],
    ['img', 'too-large.webp'], ['img', 'assets/logo.svg?v=2'], ['img', 'assets/logo.svg?v=2'],
    ['link', 'assets/favicon.ico'], ['img', 'over-count.png'],
  ];
  const template = {
    content: {
      querySelectorAll: () => references.map(([localName, url]) => ({ localName, getAttribute: () => url })),
    },
  };
  const reads = [];
  const assets = [];
  await packDocumentImages(template, async reference => {
    reads.push(reference);
    if (reference === 'missing.png') throw new Error('File missing');
    return { data: new Uint8Array(reference === 'too-large.webp' ? 9 : 3) };
  }, new AbortController().signal, assets, { count: 4, bytes: 8, assetBytes: 4 });

  assert.deepEqual(reads, ['missing.png', 'too-large.webp', 'assets/logo.svg?v=2', 'assets/favicon.ico']);
  assert.deepEqual(assets.map(({ reference, mediaType }) => ({ reference, mediaType })), [
    { reference: 'assets/logo.svg?v=2', mediaType: 'image/svg+xml' },
    { reference: 'assets/favicon.ico', mediaType: 'image/x-icon' },
  ]);
});
