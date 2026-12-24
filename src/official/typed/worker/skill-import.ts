import { createHash, randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { lstat, mkdir, open, readdir, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { get, type RequestOptions } from 'node:https';
import { BlockList, type TcpNetConnectOpts } from 'node:net';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { unzipSync } from 'fflate';
import { z } from 'zod';
import { WorkerError } from './errors.js';
import { hasSkillFileError, maxSkillBytes, maxSkillFiles as fileLimit, maxSkillPackageBytes as archiveLimit,
  maxSkillResourceBytes as resourceLimit, portableSkillPath as portableParts, readSkillMarkdown, skillFile } from './skill-files.js';
import { validNewSkillId } from './skill-authoring.js';

export type SkillPackageFile = [name: string, data: Uint8Array];
export interface SkillPackage { id: string; files: SkillPackageFile[] }
interface ImportOptions { request: string; configDir: string; workspace?: string }

const gitTree = z.object({
  truncated: z.boolean().optional(),
  tree: z.array(z.discriminatedUnion('type', [
    z.object({ type: z.literal('blob'), mode: z.string(), sha: z.string(), path: z.string(), size: z.number().int().nonnegative() }),
    z.object({ type: z.enum(['tree', 'commit']) }),
  ])),
});

const importMarker = '.workpai-imported';
const privateAddresses = new BlockList();
for (const [prefix, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]] as const) {
  privateAddresses.addSubnet(prefix, bits);
}

async function download(url: URL, signal: AbortSignal, limit = archiveLimit, accept?: string) {
  for (let redirects = 0; redirects < 5; redirects++) {
    if (url.protocol !== 'https:' || url.username || url.password) throw new WorkerError('在线安装需要公开的 HTTPS 下载地址。');
    signal.throwIfAborted();
    const addresses = (await lookup(url.hostname, { family: 4, all: true })).filter(item => !privateAddresses.check(item.address));
    if (!addresses.length) throw new WorkerError('技能下载地址需要指向公网。');
    const response = await new Promise<IncomingMessage>((resolveResponse, reject) => {
      const request: RequestOptions & Pick<TcpNetConnectOpts, 'autoSelectFamily'> = {
        agent: false, signal, autoSelectFamily: true,
        lookup: (_name, options, callback) => {
          if (options.all) callback(null, addresses);
          else callback(null, addresses[0].address, 4);
        },
        headers: { 'User-Agent': 'WorkPai-Skill-Installer', ...(accept && { Accept: accept }) },
      };
      get(url, request, resolveResponse).on('error', reject);
    });
    if ([301, 302, 303, 307, 308].includes(response.statusCode ?? 0) && response.headers.location) {
      url = new URL(response.headers.location, url);
      response.destroy();
      continue;
    }
    if (response.statusCode !== 200) {
      response.destroy();
      throw new WorkerError(`技能下载失败，HTTP ${response.statusCode}。`, 502);
    }
    const chunks: Uint8Array[] = [];
    const stream: AsyncIterable<unknown> = response;
    let bytes = 0;
    for await (const chunk of stream) {
      if (!(chunk instanceof Uint8Array)) throw new WorkerError('技能下载未返回文件数据。', 502);
      bytes += chunk.length;
      if (bytes > limit) throw new WorkerError(limit === archiveLimit ? '技能下载不能超过 8 MB。' : '技能文件超过大小上限。');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }
  throw new WorkerError('技能下载链接重定向次数过多。');
}

function archiveFiles(bytes: Uint8Array, repositoryFolder?: string): SkillPackageFile[] {
  let entries = 0;
  let size = 0;
  const files = unzipSync(bytes, { filter(entry) {
    if (!portableParts(entry.name)) return false;
    if (repositoryFolder !== undefined && !entry.name.slice(entry.name.indexOf('/') + 1).startsWith(repositoryFolder)) return false;
    entries++;
    size += entry.originalSize;
    if (entries > fileLimit || size > archiveLimit || entry.originalSize > resourceLimit) throw new WorkerError('技能包超过文件数量或大小上限。');
    return true;
  } });
  const roots = Object.keys(files).filter(name => /(?:^|\/)SKILL\.md$/u.test(name));
  if (roots.length !== 1) throw new WorkerError('技能包需要指定一个包含 SKILL.md 的技能目录。');
  const prefix = roots[0].slice(0, -'SKILL.md'.length);
  return Object.entries(files).filter(([name]) => name.startsWith(prefix))
    .map(([name, data]) => [name.slice(prefix.length), data]);
}

async function readFileBounded(path: string, limit: number) {
  const info = await lstat(path);
  if (!info.isFile() || info.nlink !== 1 || info.size > limit) throw new WorkerError('技能来源文件不可用或超过大小上限。');
  await using file = await open(path, 'r');
  const buffer = Buffer.alloc(limit + 1);
  const { bytesRead } = await file.read({ buffer });
  if (bytesRead > limit) throw new WorkerError('技能来源文件超过大小上限。');
  return buffer.subarray(0, bytesRead);
}

function within(root: string, path: string) {
  const rest = relative(root, path);
  return !isAbsolute(rest) && rest !== '..' && !rest.startsWith('..' + sep);
}

async function localFiles(source: string, { workspace, request, configDir }: ImportOptions): Promise<SkillPackageFile[]> {
  if (!isAbsolute(source) && !workspace) throw new WorkerError('请提供技能的本地绝对路径。');
  const path = resolve(workspace ?? configDir, source);
  const comparable = (value: string) => value.replaceAll('\\', '/').toLowerCase();
  const named = isAbsolute(source) && comparable(request).includes(comparable(source));
  if (!named && (!workspace || !within(workspace, path))) throw new WorkerError('请在消息中给出技能路径，或使用当前工作区文件。');
  const actual = await realpath(path);
  if (comparable(actual) !== comparable(path) || within(configDir, actual)) throw new WorkerError('请选择实际的本地技能文件或目录。');
  if (!(await lstat(actual)).isDirectory()) {
    if (/\.zip$/iu.test(actual)) return archiveFiles(await readFileBounded(actual, archiveLimit));
    if (!/\.md$/iu.test(actual)) throw new WorkerError('请选择 Markdown、ZIP 或包含 SKILL.md 的目录。');
    return [['SKILL.md', await readFileBounded(actual, maxSkillBytes)]];
  }
  const files: SkillPackageFile[] = [['SKILL.md', await readFileBounded(join(actual, 'SKILL.md'), maxSkillBytes)]];
  const visit = async (dir: string, prefix = ''): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const name = prefix + entry.name;
      if (!portableParts(name) || name === 'SKILL.md') continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await visit(path, name + '/');
      if (!entry.isFile()) continue;
      if (files.length >= fileLimit) throw new WorkerError('技能包文件过多。');
      files.push([name, await readFileBounded(path, resourceLimit)]);
    }
  };
  await visit(actual);
  return files;
}

async function remoteFiles(url: URL, signal: AbortSignal): Promise<SkillPackageFile[]> {
  const [, owner, repo, kind, ref, ...path] = url.pathname.split('/');
  const github = url.hostname === 'github.com' && owner && repo && ref;
  if (github && kind === 'blob') url = new URL(`https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${path.join('/')}`);
  if (github && kind === 'tree') {
    const repository = `https://api.github.com/repos/${owner}/${repo}`;
    const tree = new URL(`${repository}/git/trees/${ref}?recursive=1`);
    const folder = path.length ? path.map(decodeURIComponent).join('/') + '/' : '';
    const bytes = await download(tree, signal).catch((error: unknown) => {
      if (signal.aborted || !(error instanceof Error) || error.message !== '技能下载失败，HTTP 403。') throw error;
    });
    if (!bytes) {
      const archive = new URL(`https://codeload.github.com/${owner}/${repo}/zip/${ref}`);
      return archiveFiles(await download(archive, signal), folder);
    }
    const payload: unknown = JSON.parse(bytes.toString('utf8'));
    const { data: response } = gitTree.safeParse(payload);
    if (!response || response.truncated) throw new WorkerError('无法列出完整的 GitHub 技能目录，请使用技能包 ZIP。');
    const entries = response.tree.filter(entry => entry.type === 'blob')
      .filter(entry => entry.mode !== '120000' && /^[a-f0-9]{40}$/u.test(entry.sha)
      && entry.path.startsWith(folder) && portableParts(entry.path.slice(folder.length)));
    if (!entries.some(entry => entry.path === folder + 'SKILL.md')) throw new WorkerError('请提供直接包含 SKILL.md 的 GitHub 目录。');
    if (entries.length > fileLimit || entries.some(entry => entry.size > resourceLimit)
        || entries.reduce((size, entry) => size + entry.size, 0) > archiveLimit) throw new WorkerError('技能包超过文件数量或大小上限。');
    const files: SkillPackageFile[] = [];
    for (let index = 0; index < entries.length; index += 8) {
      files.push(...await Promise.all(entries.slice(index, index + 8).map(async (entry): Promise<SkillPackageFile> => {
        const blob = new URL(`${repository}/git/blobs/${entry.sha}`);
        const path = entry.path.split('/').map(encodeURIComponent).join('/');
        const raw = new URL(`https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${path}`);
        const data = await download(raw, AbortSignal.any([signal, AbortSignal.timeout(10_000)]), resourceLimit)
          .catch(() => download(blob, signal, resourceLimit, 'application/vnd.github.raw+json'));
        const hash = createHash('sha1').update(`blob ${data.length}\0`).update(data).digest('hex');
        if (hash !== entry.sha) throw new WorkerError('下载期间 GitHub 技能内容发生变化，请重试。');
        return [entry.path.slice(folder.length), data];
      })));
    }
    return files;
  }
  const data = await download(url, signal);
  return data[0] === 0x50 && data[1] === 0x4b ? archiveFiles(data) : [['SKILL.md', data]];
}

export async function collectSkillImport(source: string | undefined, options: ImportOptions, signal: AbortSignal): Promise<SkillPackage> {
  if (typeof source !== 'string' || !source.trim()) throw new WorkerError('请提供技能下载链接或本地路径。');
  const url = URL.parse(source);
  const files = url && !isAbsolute(source) ? await remoteFiles(url, AbortSignal.any([signal, AbortSignal.timeout(60_000)]))
    : await localFiles(source, options);
  const markdown = files.find(([name]) => name === 'SKILL.md')?.[1];
  const text = markdown && Buffer.from(markdown).toString('utf8');
  const header = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(text ?? '')?.[1];
  const id = header?.match(/^name:[ \t]*['"]?([a-z0-9-]+)['"]?[ \t]*\r?$/mu)?.[1];
  if (!markdown || !header || !validNewSkillId(id) || !/^description:\s*\S/mu.test(header) || markdown.byteLength > maxSkillBytes) {
    throw new WorkerError('SKILL.md 须包含有效的 name 和 description，文件不能超过 64 KB。');
  }
  let total = 0;
  const names = new Set<string>();
  for (const [name, data] of files) {
    total += data.byteLength;
    const key = name.toLowerCase();
    if (!portableParts(name) || names.has(key) || total > archiveLimit) throw new WorkerError('技能包包含冲突文件或超过大小上限。');
    names.add(key);
  }
  return { id, files };
}

export async function installPersonalSkill(
  configDir: string, { id, files }: SkillPackage, signal?: AbortSignal,
): Promise<{ id: string; existing?: true }> {
  const root = join(configDir, 'skills');
  if (!(await lstat(root)).isDirectory()) throw new WorkerError('个人技能库不可用。');
  const target = join(root, id);
  const existing = await lstat(target).catch(error => { if (!hasSkillFileError(error, 'ENOENT')) throw error; return undefined; });
  if (existing) {
    if (files.length === 1 && await skillFile(configDir, id)
        && await readSkillMarkdown(join(target, 'SKILL.md')) === Buffer.from(files[0][1]).toString('utf8')) return { id, existing: true };
    if (!existing.isDirectory() || (await readdir(target)).length) {
      throw new WorkerError('技能目录已存在。可编辑已有技能，或卸载后重新安装。', 409);
    }
  }
  const staging = join(root, `.${randomUUID()}.tmp`);
  try {
    await mkdir(staging);
    for (const [name, data] of files) {
      const path = join(staging, ...name.split('/'));
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, data, { flag: 'wx' });
    }
    await writeFile(join(staging, importMarker), '');
    signal?.throwIfAborted();
    if (existing) await rmdir(target);
    await rename(staging, target);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return { id };
}

export async function removeImportedSkill(path: string) {
  const folder = dirname(path);
  const marker = await lstat(join(folder, importMarker)).catch(error => { if (!hasSkillFileError(error, 'ENOENT')) throw error; return undefined; });
  if (!marker?.isFile()) return false;
  const trash = join(dirname(folder), `.${randomUUID()}.removed`);
  await rename(folder, trash);
  await rm(trash, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 });
  return true;
}
