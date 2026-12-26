import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { parseDocument } from 'yaml';
import { WorkerError } from './errors.js';

export const maxSkillBytes = 64 * 1024;
export const maxSkillResourceBytes = 1024 * 1024;
export const maxSkillPackageBytes = 8 * 1024 * 1024;
export const maxSkillFiles = 128;

export function hasSkillFileError(error: unknown, ...codes: string[]): boolean {
  return typeof error === 'object' && error !== null && 'code' in error
    && typeof error.code === 'string' && codes.includes(error.code);
}

export function sensitiveSkillResource(path: string) {
  return /(?:^|\/)(?:id_(?:rsa|dsa|ecdsa|ed25519)|(?:credentials?|secrets?|api[_-]?key|passwords?|tokens?)(?:\.[^/]+)?|[^/]+\.(?:pem|pfx|p12|key|kdbx|env))$/iu.test(path);
}

export function portableSkillPath(path: string) {
  return path.split('/').every(part => /^[\w-][\w.-]{0,119}$/u.test(part) && !part.endsWith('.')
    && !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/iu.test(part));
}

export async function skillFile(configDir: string, name: string | undefined) {
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name)) return undefined;
  const root = join(configDir, 'skills');
  const folder = join(root, name);
  const path = join(folder, 'SKILL.md');
  try {
    const [rootEntry, folderEntry, fileEntry] = await Promise.all([lstat(root), lstat(folder), lstat(path)]);
    if (rootEntry.isDirectory() && folderEntry.isDirectory() && fileEntry.isFile()
        && fileEntry.nlink === 1 && fileEntry.size <= maxSkillBytes) return path;
  } catch (error) {
    if (!hasSkillFileError(error, 'ENOENT', 'ENOTDIR')) throw error;
  }
}

export async function readSkillMarkdown(path: string) {
  await using file = await open(path, 'r');
  const buffer = Buffer.alloc(maxSkillBytes + 1);
  const { bytesRead } = await file.read({ buffer });
  if (bytesRead > maxSkillBytes) throw new WorkerError('技能文件不能超过 64 KB。');
  return buffer.toString('utf8', 0, bytesRead);
}

export function skillFrontmatter(markdown: string) {
  const source = markdown.replace(/^\uFEFF/u, '');
  const frontmatter = /^---[ \t]*\r?\n([\s\S]*?)(?<=\n)---[ \t]*(?:\r?\n|$)/u.exec(source);
  if (!frontmatter) return;
  const metadata = frontmatter[1];
  const document = parseDocument(metadata, { schema: 'failsafe' });
  return { metadata, document, body: source.slice(frontmatter[0].length) };
}

export function parseSkillMarkdown(markdown: string): { name?: string; description?: string; body: string } {
  const parsed = skillFrontmatter(markdown);
  if (!parsed) return { body: markdown.replace(/^\uFEFF/u, '') };
  const { metadata, document, body } = parsed;
  function field(key: 'name' | 'description') {
    if (!document.errors.length) {
      const value = document.get(key);
      return typeof value === 'string' ? value.trim() : undefined;
    }
    // Preserve single-line metadata from legacy skill files with invalid YAML.
    const line = metadata.match(new RegExp('^' + key + ':[ \\t]*([^\\r\\n]+)', 'mu'))?.[1].trim();
    return line && !/^[|>]/u.test(line) ? line.replace(/^(['"])(.*?)\1$/u, '$2').replaceAll('\\"', '"') : undefined;
  }
  return { name: field('name'), description: field('description'), body };
}

export async function stageSkillResources(source: string, target: string, signal?: AbortSignal, external = false) {
  const resources: string[] = [];
  let count = 1;
  let total = 0;

  async function visit(relativeDirectory = ''): Promise<void> {
    const directory = resolve(source, relativeDirectory);
    if (await realpath(directory) !== directory) throw new WorkerError('技能包目录发生变化，请重新加载。');
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      signal?.throwIfAborted();
      const relativePath = relativeDirectory + entry.name;
      if (external) {
        if (!relativeDirectory && (!entry.isDirectory() || !['assets', 'references', 'scripts'].includes(entry.name))) continue;
        if (sensitiveSkillResource(relativePath)) continue;
      }
      if (relativePath === 'SKILL.md' || !portableSkillPath(relativePath)) continue;
      if (entry.isDirectory()) {
        await visit(relativePath + '/');
        continue;
      }
      if (!entry.isFile()) continue;
      const path = join(source, relativePath);
      const link = await lstat(path);
      if (!link.isFile() || link.nlink !== 1 || await realpath(path) !== path) continue;
      await using file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      const info = await file.stat();
      if (!info.isFile() || info.nlink !== 1 || info.dev !== link.dev || info.ino !== link.ino) continue;
      if (++count > maxSkillFiles || info.size > maxSkillResourceBytes || total + info.size > maxSkillPackageBytes) {
        throw new WorkerError('技能配套文件超过包大小或文件数量上限。');
      }
      const buffer = Buffer.alloc(info.size + 1);
      const { bytesRead } = await file.read({ buffer });
      if (bytesRead > info.size) throw new WorkerError('技能配套文件在加载时发生变化，请重试。');
      total += bytesRead;
      const destination = join(target, relativePath);
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, buffer.subarray(0, bytesRead), { flag: 'wx', mode: 0o600 | (info.mode & 0o100) });
      resources.push(relativePath);
    }
  }

  await visit();
  return resources;
}
