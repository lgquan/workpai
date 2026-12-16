import { build } from 'esbuild';

await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: `
      export { GlassTabs } from './scripts/liquid-glass/glass-tabs';
      export { GlassLayer, followGlass } from './scripts/liquid-glass/glass-layer';
    `,
  },
  outfile: 'plugins/brand/glass-tabs.bundle.js',
  bundle: true,
  format: 'iife',
  globalName: 'WorkPaiGlassTabs',
  platform: 'browser',
  target: 'chrome140',
  jsx: 'automatic',
  // Resolve React and its JSX runtime through the workspace factory's module loader.
  external: ['react'],
  minify: true,
  define: { 'process.env.NODE_ENV': '"production"' },
  legalComments: 'inline',
});
