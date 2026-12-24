import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const plugin = new URL('../plugins/ui/', import.meta.url);
const compiler = createRequire(import.meta.url).resolve('typescript/bin/tsc');

async function buildEditor(output) {
  const bundle = await build({
    absWorkingDir: root,
    entryPoints: ['plugins/ui/typed/knowledge-editor.ts'],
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
  await writeFile(new URL(chunk, output), [
    '/*!\n' + notices.join('\n\n').replaceAll('*/', '* /') + '\n*/',
    'window.__ModuleLoader__.load({ id: "ui", chunk: ' + JSON.stringify(chunk) + ',',
    'factory: () => { const module = { exports: {} };',
    body,
    'return module.exports; }});',
  ].join('\n'));
  return chunk;
}

async function buildClient(output) {
  execFileSync(process.execPath, [compiler, '-p', 'tsconfig.json', '--outDir', fileURLToPath(output)], {
    cwd: plugin, stdio: 'inherit',
  });
  const chunk = await buildEditor(output);
  const entries = ['session-controls', 'about', 'diagnostics', 'composer-menu', 'catalog', 'wechat', 'connectors', 'project-tasks', 'memory'];
  const chunks = entries.map(name => 'client.' + name + '.js');
  // The loader evaluates a script, not a native ES module. Bundle local code
  // only. React, the DSH store and primitives must all come from the factory.
  const scripts = await build({
    absWorkingDir: fileURLToPath(plugin),
    entryPoints: ['typed/client.ts', ...entries.map(name => 'typed/client.' + name + '.ts')],
    platform: 'browser', target: 'chrome140', format: 'iife', charset: 'utf8',
    outdir: fileURLToPath(output), bundle: true, metafile: true,
  });
  const external = Object.keys(scripts.metafile.inputs).find(path => !path.startsWith('typed/'));
  if (external) throw new Error('UI bundled a dependency instead of using DSH injection: ' + external);
  const client = await readFile(new URL('client.js', output), 'utf8');
  for (const file of chunks) {
    if (!client.includes('./' + file)) throw new Error('Unused UI chunk: ' + file);
    const body = await readFile(new URL(file, output), 'utf8');
    if (!body.includes(file)) throw new Error('Missing UI chunk registration: ' + file);
  }
  // The main UI bundle may come from the compatibility `views.js` adapter,
  // which already contains a content-hashed editor reference. Normalize both
  // the old logical name and a stale hash to the chunk built in this run.
  const editorImport = /"\.\/client\.knowledge-editor(?:-[a-f0-9]{12})?\.js"/gu;
  if (!editorImport.test(client)) throw new Error('Expected one knowledge editor reference');
  editorImport.lastIndex = 0;
  const rewritten = client.replace(editorImport, JSON.stringify('./' + chunk));
  await writeFile(new URL('client.js', output), rewritten);
}

const staging = await mkdtemp(new URL('.build-', plugin));
const output = new URL('generated/', plugin);
const next = pathToFileURL(resolve(staging, 'next') + '/');
const previous = resolve(staging, 'previous');
try {
  await buildClient(next);
  await rename(output, previous).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  try {
    await rename(next, output);
  } catch (error) {
    await rename(previous, output).catch(restore => {
      if (restore.code !== 'ENOENT') throw restore;
    });
    throw error;
  }
} finally {
  await rm(staging, { recursive: true, force: true });
}
