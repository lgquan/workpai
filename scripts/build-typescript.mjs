import { execFileSync } from 'node:child_process';
import { access, glob, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { Script } from 'node:vm';
import { stageWorkPaiHelp, verifyWorkPaiHelp } from './build-workpai-help.mjs';

const compiler = createRequire(import.meta.url).resolve('typescript/bin/tsc');
const projects = new Map([
  ['host', 'src/official'],
  ['brand', 'plugins/brand'],
  ['browser-control', 'plugins/browser-control'],
  ['archive', 'plugins/session-archive'],
  ['global-router', 'plugins/global-router'],
  ['memory', 'plugins/memory'],
  ['project-tasks', 'plugins/project-tasks'],
  ['connectors', 'plugins/connectors'],
]);

export const typescriptProjects = Object.freeze(
  [...projects.entries()].map(([name, directory]) => Object.freeze({ name, directory })),
);

async function verifyOutput(source, output) {
  for await (const file of glob('**/*.{ts,cts}', { cwd: join(source, 'typed'), exclude: ['**/*.d.ts'] })) {
    try {
      await access(join(output, file.replace(/\.(c?)ts$/, '.$1js')));
    } catch (cause) {
      throw new Error(`Missing compiled module for ${join(source, 'typed', file)}. Run npm run build.`, { cause });
    }
  }
}

export async function verifyStagedModules(root, directory) {
  for (const project of projects.values()) {
    await verifyOutput(join(root, project), join(directory, project, 'generated'));
  }
  await verifyWorkPaiHelp(root, directory);
}

async function buildProject(root, project) {
  const source = join(root, project);
  const staging = await mkdtemp(join(source, '.build-'));
  const output = join(source, 'generated');
  const next = join(staging, 'next');
  const previous = join(staging, 'previous');
  try {
    execFileSync(process.execPath, [compiler, '-p', source, '--outDir', next], { stdio: 'inherit' });
    // DSH factories and the Electron bootstrap run as classic scripts. NodeNext
    // emits an empty module marker even for files with only type imports.
    for await (const file of glob('{client,client.*,voice-composer}.js', { cwd: next })) {
      const path = join(next, file);
      const script = (await readFile(path, 'utf8')).replace(/^export \{\};\s*$/mu, '');
      new Script(script, { filename: path });
      await writeFile(path, script);
    }
    if (project === projects.get('host')) await stageWorkPaiHelp(root, next);
    await verifyOutput(source, next);
    // Replace the whole tree so deleted or renamed modules never survive a successful build.
    await rename(output, previous).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    try {
      await rename(next, output);
    } catch (error) {
      await rename(previous, output).catch(() => {});
      throw error;
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const project = projects.get(process.argv[2]);
  if (!project) throw new Error('Expected a TypeScript project name: ' + [...projects.keys()].join(', '));
  await buildProject(join(import.meta.dirname, '..'), project);
}
