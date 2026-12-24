import { spawnSync } from 'node:child_process';
import { glob } from 'node:fs/promises';
import { resolve } from 'node:path';
import { typescriptProjects, verifyStagedModules } from './build-typescript.mjs';

const root = resolve(import.meta.dirname, '..');
const excluded = [
  '**/node_modules/**',
  '**/generated/**',
  '**/.build-*/**',
  '**/dist/**',
  '**/test/types/**',
];

async function collectRuntimeTests() {
  const files = new Set();
  for (const pattern of ['**/*.test.mjs', '**/*.test.js']) {
    for await (const file of glob(pattern, { cwd: root, exclude: excluded })) files.add(file);
  }
  return [...files].sort((left, right) => left.localeCompare(right));
}

async function collectTypeTests() {
  const files = [];
  for (const project of typescriptProjects) {
    for await (const file of glob('test/types/**/*.{ts,tsx}', { cwd: resolve(root, project.directory) })) {
      files.push(`${project.directory}/${file}`);
    }
  }
  return files.sort((left, right) => left.localeCompare(right));
}

function printManifest(runtimeTests, typeTests) {
  console.log(`运行时测试文件：${runtimeTests.length}`);
  for (const file of runtimeTests) console.log(`  ${file}`);
  console.log(`静态类型用例：${typeTests.length}（由 npm run typecheck 执行，不传给 node --test）`);
  console.log(`严格 TS 工程：${typescriptProjects.length}`);
  for (const project of typescriptProjects) {
    console.log(`  ${project.directory}/typed/**/*.ts -> ${project.directory}/generated/**/*.js`);
  }
}

async function ensureCompiledOutputs() {
  try {
    await verifyStagedModules(root, root);
  } catch (cause) {
    throw new Error('找不到完整的 TypeScript 生成物，请先运行 npm run build 再执行 npm test。', { cause });
  }
}

const runtimeTests = await collectRuntimeTests();
const typeTests = await collectTypeTests();
if (!runtimeTests.length) throw new Error('未找到运行时测试文件。');

if (process.argv.slice(2).includes('--list')) {
  printManifest(runtimeTests, typeTests);
  process.exit(0);
}

await ensureCompiledOutputs();
const result = spawnSync(process.execPath, [
  '--test',
  '--test-concurrency=4',
  '--test-reporter=spec',
  ...runtimeTests,
], { cwd: root, env: process.env, stdio: 'inherit' });

if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
