import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const plugin = new URL('../plugins/ui/', import.meta.url);
const output = new URL('generated/', plugin);
const bundle = await build({
  absWorkingDir: root,
  entryPoints: ['plugins/ui/knowledge-editor.mjs'],
  platform: 'browser',
  target: 'chrome140',
  format: 'cjs',
  bundle: true,
  minify: true,
  write: false,
  metafile: true,
});
const packages = new Set(Object.keys(bundle.metafile.inputs)
  .map(input => input.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//u)?.[1]).filter(Boolean));
const notices = await Promise.all([...packages].sort().map(async entry =>
  entry + '\n' + (await readFile(resolve(root, entry, 'LICENSE'), 'utf8')).trim()));
const body = bundle.outputFiles[0].text;
const revision = createHash('sha256').update(body).update(notices.join('\n')).digest('hex').slice(0, 12);
const chunk = 'client.knowledge-editor-' + revision + '.js';
await mkdir(output, { recursive: true });
await writeFile(new URL(chunk, output), [
  '/*!\n' + notices.join('\n\n').replaceAll('*/', '* /') + '\n*/',
  'window.__ModuleLoader__.load({ id: "ui", chunk: ' + JSON.stringify(chunk) + ',',
  'factory: () => { const module = { exports: {} };',
  body,
  'return module.exports; }});',
].join('\n'));
for (const filename of ['client.session-controls.js', 'client.memory.js', 'client.project-tasks.js', 'client.diagnostics.js', 'client.catalog.js', 'client.connectors.js', 'client.composer-menu.js', 'client.wechat.js', 'client.about.js']) {
  await copyFile(new URL(filename, plugin), new URL(filename, output));
}
const client = await readFile(new URL('client.js', plugin), 'utf8');
const editorImport = "'./client.knowledge-editor.js'";
if (!client.includes(editorImport)) throw new Error('Missing knowledge editor chunk reference');
await writeFile(new URL('client.js', output), client.replace(editorImport, JSON.stringify('./' + chunk)));
const previousChunks = (await readdir(output)).filter(name => name === 'client.project-execution.js'
  || name === 'client.assistant-presets.js'
  || (name !== chunk && /^client\.knowledge-editor-[a-f0-9]{12}\.js$/u.test(name)));
await Promise.all(previousChunks.map(name => unlink(new URL(name, output))));
