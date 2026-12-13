import { copyFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
await mkdir(new URL('../dist/renderer/', import.meta.url), { recursive: true });
await build({
  absWorkingDir: root,
  entryPoints: ['src/desktop/renderer/app.jsx'],
  outfile: 'dist/renderer/app.js',
  bundle: true,
  jsx: 'automatic',
  platform: 'browser',
  target: 'chrome140',
  assetNames: 'assets/[name]-[hash]',
  loader: { '.png': 'file', '.woff2': 'file', '.woff': 'file', '.ttf': 'file' },
  define: { 'process.env.NODE_ENV': '"production"' },
});
await copyFile(
  new URL('../src/desktop/renderer/index.html', import.meta.url),
  new URL('../dist/renderer/index.html', import.meta.url),
);
