import { execFileSync } from 'node:child_process';
import { access, copyFile, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
const dist = join(root, 'dist');
const compiler = createRequire(import.meta.url).resolve('typescript/bin/tsc');

// The classic UI runs in development only. Replace its Node and browser outputs
// together so a failed build cannot pair a stale preload with a new renderer.
async function install(staging) {
  const undo = [];
  try {
    for (const [source, name] of [['typed', 'desktop'], ['bundle', 'renderer']]) {
      const next = join(staging, source);
      const current = join(dist, name);
      const previous = join(staging, 'previous-' + name);
      try {
        await rename(current, previous);
        undo.push(() => rename(previous, current));
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      await rename(next, current);
      undo.push(() => rename(current, next));
    }
  } catch (error) {
    for (const rollback of undo.reverse()) await rollback();
    throw error;
  }
}

await mkdir(dist, { recursive: true });
const staging = await mkdtemp(join(dist, '.classic-build-'));
const bundle = join(staging, 'bundle');
try {
  execFileSync(process.execPath, [compiler, '-p', 'src/desktop', '--outDir', staging], {
    cwd: root, stdio: 'inherit',
  });
  await build({
    absWorkingDir: root,
    entryPoints: ['src/desktop/renderer/app.tsx'],
    outfile: join(bundle, 'app.js'),
    // DSH 0.3 publishes client types under /client but its executable bundles
    // need DSH's module loader. Bundle the corresponding React sources here.
    alias: {
      '@deepseek-ai/dsh-client-ui-primitives/client': '@deepseek-ai/dsh-client-ui-primitives/src/client/index.ts',
      '@deepseek-ai/dsh-client-ui-slots/client': '@deepseek-ai/dsh-client-ui-slots/src/client/index.ts',
    },
    bundle: true,
    jsx: 'automatic',
    platform: 'browser',
    target: 'chrome140',
    assetNames: 'assets/[name]-[hash]',
    loader: { '.png': 'file', '.woff2': 'file', '.woff': 'file', '.ttf': 'file' },
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  await copyFile(join(root, 'src/desktop/renderer/index.html'), join(bundle, 'index.html'));
  for (const file of ['typed/main.js', 'typed/contract.js', 'typed/runtime.js', 'typed/preload.cjs', 'bundle/app.js', 'bundle/app.css']) {
    await access(join(staging, file));
  }
  await install(staging);
} finally {
  await rm(staging, { recursive: true, force: true });
}
