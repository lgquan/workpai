import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isMap, isScalar } from 'yaml';
import { z } from 'zod';
import { WorkerError } from './errors.js';
import { maxSkillBytes, maxSkillFiles, maxSkillPackageBytes, maxSkillResourceBytes,
  parseSkillMarkdown, portableSkillPath, readSkillMarkdown, skillFrontmatter } from './skill-files.js';

export type SkillPackageFile = [name: string, data: Uint8Array];
export interface SkillPackage { id: string; files: SkillPackageFile[] }

export function validNewSkillId(id: unknown): id is string {
  return typeof id === 'string' && id.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(id)
    && !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9]|anysearch|aihot)$/u.test(id);
}

function referencedFiles(body: string, previousBody = '') {
  // Code samples and external links are documentation, not files that must be mounted.
  const text = body.replace(/^ {0,3}(\x60{3,}|~{3,})[^\n]*\n[\s\S]*?^ {0,3}\1\s*$/gmu, '');
  const placeholder = /\[(?:TODO|待填(?:写)?)(?:[:：\] ]|$)|\{\{\s*(?:TODO|待填(?:写)?)\s*\}\}|^ *TODO[:：]/imu;
  if (placeholder.test(text) && !placeholder.test(previousBody)) {
    throw new WorkerError('SKILL.md 含未填写的占位符，请补充实际内容。');
  }
  const references = new Set<string>();
  const check = (value: string) => {
    if (/^(?:https?:|mailto:|data:|#)/iu.test(value) || previousBody.includes(value)) return;
    let name: string;
    try {
      name = decodeURIComponent(value.split(/[?#]/u, 1)[0]).replaceAll('\\', '/').replace(/^(?:\.\/)+/u, '');
    } catch { throw new WorkerError('SKILL.md 文件引用编码无效：' + value); }
    if (!portableSkillPath(name)) throw new WorkerError('SKILL.md 引用了包外或无效路径：' + value);
    references.add(name);
  };
  for (const match of text.matchAll(/\x60((?:\.\/)?(?:assets|references|scripts)\/[^\x60\r\n ]+)\x60/gu)) check(match[1]);
  const prose = text.replace(/\x60[^\x60\r\n]*\x60/gu, '');
  for (const match of prose.matchAll(/(?:\]\(\s*|^ {0,3}\[[^\]\n]+\]:\s*)(?:<([^>\r\n]+)>|([^\s)]+))/gmu)) {
    check(match[1] ?? match[2]);
  }
  for (const match of prose.matchAll(/(?:^|[\s“‘「、，])((?:\.\/)?(?:assets|references|scripts)\/[\w./-]+\.[\w-]+)(?=$|[\s.,，。、”’」])/gmu)) {
    check(match[1]);
  }
  return references;
}

function checkEntry(markdown: string, expectedId?: string) {
  if (Buffer.byteLength(markdown) > maxSkillBytes) throw new WorkerError('SKILL.md 不能超过 64 KB。');
  const { name, description, body } = parseSkillMarkdown(markdown);
  if (!validNewSkillId(name) || (expectedId !== undefined && expectedId !== name)) {
    throw new WorkerError('SKILL.md 的 name 须为有效的技能 ID 并与目标目录一致。');
  }
  if (!description || !body.trim()) throw new WorkerError('请填写 SKILL.md 的 description 和技能正文。');
  if (expectedId !== undefined) {
    if (skillFrontmatter(markdown)?.document.errors.length) throw new WorkerError('SKILL.md 的 YAML 文件头无效。');
    if (description.length > 500 || /\p{Cc}/u.test(description)) throw new WorkerError('SKILL.md 的 description 须为单行，最多 500 字。');
  }
  return { id: name, description, body };
}

export function checkedSkillPackage(files: SkillPackageFile[], expectedId?: string) {
  if (files.length > maxSkillFiles) throw new WorkerError('技能包最多包含 128 个文件。');
  let total = 0;
  const names = new Set<string>();
  for (const [name, data] of files) {
    total += data.byteLength;
    const key = name.toLowerCase();
    if (!portableSkillPath(name) || names.has(key) || data.byteLength > maxSkillResourceBytes || total > maxSkillPackageBytes) {
      throw new WorkerError('技能包包含冲突文件或超过大小上限：' + name);
    }
    names.add(key);
  }
  const entry = files.find(([name]) => name === 'SKILL.md');
  if (!entry) throw new WorkerError('技能包缺少 SKILL.md。');
  const { id, description, body } = checkEntry(Buffer.from(entry[1]).toString('utf8'), expectedId);
  // New drafts must be complete. Existing imports retain their own documentation and legacy syntax.
  const warnings: string[] = [];
  if (expectedId !== undefined) {
    const resources = new Set(files.map(([name]) => name));
    const referenced = referencedFiles(body);
    for (const name of referenced) {
      if (!resources.has(name)) throw new WorkerError('SKILL.md 引用了未列出的文件，请检查资源清单：' + name);
    }
    const unused = [...resources].filter(name => name !== 'SKILL.md' && !referenced.has(name) && !body.includes(name));
    if (unused.length) warnings.push('正文未提及以下资源，请核对用途：' + unused.join('、'));
    if (body.length > 4000) warnings.push('正文较长，可把低频步骤移到 references 目录。');
  }
  return { id, description, files, warnings };
}

async function packageFile(root: string, name: string, limit: number) {
  const path = join(root, name);
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.nlink !== 1 || info.size > limit || await realpath(path) !== path) throw new WorkerError('文件不可用。');
    await using file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = await file.stat();
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== info.dev || opened.ino !== info.ino || opened.size !== info.size) {
      throw new WorkerError('文件已改变。');
    }
    const buffer = Buffer.alloc(info.size + 1);
    const { bytesRead } = await file.read({ buffer });
    if (bytesRead !== info.size) throw new WorkerError('文件已改变。');
    return buffer.subarray(0, bytesRead);
  } catch {
    throw new WorkerError('请检查文件是否存在、是否为链接或超出大小上限：' + name);
  }
}

const credentials = /(?:^|\/)(?:id_(?:rsa|dsa|ecdsa|ed25519)|(?:credentials?|secrets?|api[_-]?key|passwords?|tokens?)(?:\.[^/]+)?|[^/]+\.(?:pem|pfx|p12|key|kdbx|env))$/iu;

export async function collectCreatedSkill(
  configDir: string, workspace: string | undefined, id: string, source?: string, resources?: readonly string[], signal?: AbortSignal,
) {
  const draft = typeof source === 'string' ? source.replaceAll('\\', '/').replace(/^\.\//u, '').replace(/\/$/u, '') : '';
  if (!workspace || !draft || draft.split('/').some(part => !part || part.startsWith('.') || /[:\p{Cc}]/u.test(part))) {
    throw new WorkerError('source 须是当前工作区内的独立草稿目录，请提供相对路径。');
  }
  if (!Array.isArray(resources) || !resources.length || resources.length >= maxSkillFiles) {
    throw new WorkerError('请用 resources 逐项指定 1 至 127 个相对文件名。纯文字技能请使用 description 和 body。');
  }
  const folder = resolve(await realpath(workspace), draft);
  const fromConfig = relative(await realpath(configDir), folder);
  if ((!isAbsolute(fromConfig) && fromConfig !== '..' && !fromConfig.startsWith('..' + sep))
      || await realpath(folder).catch(() => undefined) !== folder) {
    throw new WorkerError('请选择当前工作区内实际存在的独立草稿目录，不能使用链接或个人配置目录。');
  }
  const names = new Set(['skill.md']);
  for (const name of resources) {
    if (typeof name !== 'string' || name.length > 4096 || !portableSkillPath(name) || names.has(name.toLowerCase())
        || /(?:^|\/)skill\.md$/iu.test(name) || credentials.test(name)) {
      throw new WorkerError('请移除重复、不安全或含凭据的资源路径：' + name);
    }
    names.add(name.toLowerCase());
  }
  const files: SkillPackageFile[] = [];
  let remaining = maxSkillPackageBytes;
  for (const name of ['SKILL.md', ...resources]) {
    signal?.throwIfAborted();
    const limit = name === 'SKILL.md' ? maxSkillBytes : maxSkillResourceBytes;
    const data = await packageFile(folder, name, Math.min(remaining, limit));
    if (/-----BEGIN (?:[\w ]+ )?PRIVATE KEY-----/u.test(data.toString('utf8'))) throw new WorkerError('请先移除私钥：' + name);
    remaining -= data.length;
    files.push([name, data]);
  }
  return checkedSkillPackage(files, id);
}

// Keep ownership distinct from .workpai-imported, which legacy clients delete recursively.
const ownerFile = '.workpai-created';
const manifestFile = '.workpai-manifest.json';
const manifestSchema = z.object({
  version: z.literal(1), files: z.array(z.tuple([z.string().max(4096), z.string().regex(/^[a-f0-9]{64}$/u)])).min(2).max(maxSkillFiles),
});
const digest = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
const manifest = (files: SkillPackageFile[]) =>
  JSON.stringify({ version: 1, files: files.map(([name, data]) => [name, digest(data)]) });

export async function markCreatedSkill(folder: string, files: SkillPackageFile[]) {
  await writeFile(join(folder, ownerFile), '', { flag: 'wx' });
  await writeFile(join(folder, manifestFile), manifest(files), { flag: 'wx' });
}

function changed(name: string): never {
  throw new WorkerError('技能包内容与保存清单不一致，已保留原目录，请先核对：' + name, 409);
}

export async function verifyCreatedSkill(directory: string, signal?: AbortSignal) {
  const folder = await realpath(directory);
  const entries = await readdir(folder);
  if (!entries.includes(ownerFile) && !entries.includes(manifestFile)) return;
  await packageFile(folder, ownerFile, 0).catch(() => changed(ownerFile));
  const raw = await packageFile(folder, manifestFile, maxSkillResourceBytes).catch(() => changed(manifestFile));
  let parsed: z.infer<typeof manifestSchema>;
  try {
    parsed = manifestSchema.parse(JSON.parse(raw.toString('utf8')));
  } catch { return changed(manifestFile); }
  const expected = new Set([ownerFile, manifestFile]);
  const files: SkillPackageFile[] = [];
  let remaining = maxSkillPackageBytes;
  for (const [name, hash] of parsed.files) {
    signal?.throwIfAborted();
    if (!portableSkillPath(name) || expected.has(name)) changed(manifestFile);
    const limit = name === 'SKILL.md' ? maxSkillBytes : maxSkillResourceBytes;
    const data = await packageFile(folder, name, Math.min(remaining, limit)).catch(() => changed(name));
    if (digest(data) !== hash) changed(name);
    remaining -= data.length;
    files.push([name, data]);
    expected.add(name);
    const parts = name.split('/');
    while (parts.length > 1) {
      parts.pop();
      expected.add(parts.join('/'));
    }
  }
  if (!expected.has('SKILL.md')) changed(manifestFile);
  async function checkTree(prefix = ''): Promise<void> {
    for (const entry of await readdir(join(folder, prefix), { withFileTypes: true })) {
      const name = prefix + entry.name;
      if (!expected.has(name) || entry.isSymbolicLink()) changed(name);
      if (entry.isDirectory()) await checkTree(name + '/');
    }
  }
  await checkTree();
  return files;
}

function preserveMetadata(before: string, after: string) {
  const original = skillFrontmatter(before);
  const next = skillFrontmatter(after);
  if (!next || next.document.errors.length || !isMap(next.document.contents)) throw new WorkerError('请保留 SKILL.md 有效的 YAML 文件头。');
  if (!original || original.document.errors.length || !isMap(original.document.contents)) return after;
  let changed = false;
  for (const item of original.document.contents.items) {
    if (!isScalar(item.key) || typeof item.key.value !== 'string' || ['name', 'description'].includes(item.key.value)
        || next.document.has(item.key.value)) continue;
    next.document.add(item);
    changed = true;
  }
  return changed ? '---\n' + next.document.toString() + '---\n' + next.body : after;
}

export async function writeSkillEdit(target: string, id: string, input: string, signal?: AbortSignal) {
  const folder = dirname(target);
  const files = await verifyCreatedSkill(folder, signal);
  const before = await readSkillMarkdown(target);
  const markdown = preserveMetadata(before, input);
  const updated = Buffer.from(markdown);
  if (files) {
    const entry = files.find(([name]) => name === 'SKILL.md');
    if (!entry || !Buffer.from(entry[1]).equals(Buffer.from(before))) changed('SKILL.md');
    entry[1] = updated;
    checkedSkillPackage(files, id);
  } else {
    // Older entries may have a display name unrelated to their folder and multi-line descriptions.
    const old = parseSkillMarkdown(before);
    const { name, description, body } = parseSkillMarkdown(markdown);
    if (name !== old.name && name !== id) throw new WorkerError('请保留 SKILL.md 的原有 name 或使用技能 ID。');
    if (old.description && !description) throw new WorkerError('请保留 SKILL.md 的 description。');
    if (!body.trim() || updated.length > maxSkillBytes) throw new WorkerError('SKILL.md 须有正文，最多 64 KB。');
    for (const name of referencedFiles(body, old.body)) {
      await packageFile(folder, name, maxSkillResourceBytes).catch(() => {
        throw new WorkerError('SKILL.md 引用的文件不存在或无法挂载：' + name);
      });
    }
  }
  const temp = join(folder, '.' + randomUUID() + '.tmp');
  const nextManifest = temp + '.json';
  try {
    await writeFile(temp, updated, { flag: 'wx', mode: 0o600 });
    if (files) await writeFile(nextManifest, manifest(files), { flag: 'wx', mode: 0o600 });
    if (await readSkillMarkdown(target) !== before) changed('SKILL.md');
    signal?.throwIfAborted();
    await rename(temp, target);
    if (files) {
      try {
        await rename(nextManifest, join(folder, manifestFile));
      } catch (error) {
        await writeFile(temp, before, { flag: 'wx', mode: 0o600 });
        await rename(temp, target);
        throw error;
      }
    }
  } finally {
    await Promise.all([rm(temp, { force: true }), rm(nextManifest, { force: true })]);
  }
}
