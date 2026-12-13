import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { unzipSync } from 'fflate';
import { officialDataDirectory, prepareWorkerDataDirectory } from '../src/official/data-directory.mjs';
import catalog from '../src/official/worker/matt-pocock-catalog.json' with { type: 'json' };

const { repository, revision, sha256 } = catalog;
const prefix = 'skills-' + revision + '/skills/';

const archive = await readFile(process.argv[2] ?? new URL('../skill-market/matt-pocock.zip', import.meta.url));
if (createHash('sha256').update(archive).digest('hex') !== sha256) throw new Error('技能归档校验失败。');
const contents = unzipSync(archive);
const license = contents['skills-' + revision + '/LICENSE'];
const packages = new Map();
for (const [path, bytes] of Object.entries(contents)) {
  if (!path.startsWith(prefix) || path.endsWith('/')) continue;
  const [group, id, ...parts] = path.slice(prefix.length).split('/');
  if (!['engineering', 'productivity', 'in-progress', 'misc'].includes(group)
      || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id) || !parts.length
      || parts.some(part => !/^[\w.-]+$/.test(part) || part === '.' || part === '..')) continue;
  if (!packages.has(id)) packages.set(id, { group, files: [] });
  if (packages.get(id).group !== group) throw new Error('重复技能标识 ' + id);
  packages.get(id).files.push([parts.join('/'), bytes]);
}

const root = join(await prepareWorkerDataDirectory(officialDataDirectory()), 'claude', 'skills');
await mkdir(root, { recursive: true });
if (!(await lstat(root)).isDirectory()) throw new Error('技能目录不可用。');
let installed = 0;
let existing = 0;
for (const [id, { group, files }] of packages) {
  const manifest = files.find(([path]) => path === 'SKILL.md');
  if (!manifest) continue;
  const target = join(root, id);
  const provenance = { repository, revision, group };
  const previous = await lstat(target).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (previous) {
    const marker = previous.isDirectory() && await readFile(join(target, '.workpai-source.json'), 'utf8').catch(() => '');
    if (marker && JSON.parse(marker).revision === revision) {
      if (!(await lstat(join(target, 'SKILL.md')).catch(() => undefined))) {
        await writeFile(join(target, 'SKILL.md'), manifest[1], { flag: 'wx' });
        installed++;
        continue;
      }
      existing++;
      continue;
    }
    console.error('保留已有目录 ' + id);
    process.exitCode = 1;
    continue;
  }

  const staging = join(root, '.matt-skill-' + randomUUID());
  const stagedFiles = [...files, ['LICENSE', license], ['.workpai-source.json', JSON.stringify(provenance)]];
  const directories = new Set([staging]);
  const written = [];
  await mkdir(staging);
  try {
    for (const [relativePath, bytes] of stagedFiles) {
      const file = join(staging, relativePath);
      for (let folder = dirname(file); folder !== staging; folder = dirname(folder)) directories.add(folder);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, bytes, { flag: 'wx' });
      written.push(file);
    }
    await rename(staging, target);
    installed++;
  } catch (error) {
    for (const path of written) await unlink(path).catch(() => {});
    for (const path of [...directories].sort((left, right) => right.length - left.length)) await rmdir(path).catch(() => {});
    throw error;
  }
}
console.log(JSON.stringify({ installed, existing, root }));
