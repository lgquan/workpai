import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { link, lstat, mkdir, readFile, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { unzipSync } from 'fflate';
import { z } from 'zod';
import { WorkerError } from './errors.js';
import { escapeRegExp } from './regexp.js';
import { hasSkillFileError, parseSkillMarkdown, readSkillMarkdown, skillFile } from './skill-files.js';
import { installPersonalSkill, type SkillPackageFile } from './skill-import.js';

// The generated module sits one directory deeper than the original JS entry.
// The shared catalog and bundled archives retain their installed locations.
const marketAssets = new URL('../../../../skill-market/', import.meta.url);
const catalog: unknown = JSON.parse(readFileSync(new URL('../../worker/matt-pocock-catalog.json', import.meta.url), 'utf8'));
const mattCatalog = z.object({
  repository: z.string(), revision: z.string(), sha256: z.string(),
  skills: z.array(z.object({ id: z.string(), group: z.string(), description: z.string() })),
}).parse(catalog);
const sourceInfo = z.object({ repository: z.string(), revision: z.string().optional(), group: z.string().optional() });

export interface SkillSummary { id: string; name: string; category: string; description: string }
interface CatalogSkill extends SkillSummary {
  group?: string;
  marketplace: true;
  bundle: { repository: string; revision: string; sha256: string; archive: string };
}
export interface SkillRanking {
  category?: string; rankCategory?: boolean; maxDescriptionMatches?: number; limit?: number;
}

export const marketSkill = {
  id: 'anysearch',
  name: 'AnySearch',
  category: '搜索与调研',
  description: 'Real-time search engine supporting web search, vertical domain search, parallel batch search, and URL content extraction.',
  version: '3.1.1',
};

const skillGroups = {
  '需求与规划': ['grill-with-docs', 'to-spec', 'to-tickets', 'triage', 'wayfinder', 'setup-matt-pocock-skills'],
  '开发与架构': ['codebase-design', 'domain-modeling', 'implement', 'implement-spec', 'improve-codebase-architecture', 'prototype', 'wizard'],
  '审查与测试': ['code-review', 'diagnosing-bugs', 'pr', 'retro', 'tdd'],
  '搜索与调研': ['research'],
};
const engineeringCategories = new Map(Object.entries(skillGroups).flatMap(([category, ids]) => ids.map(id => [id, category] as const)));
const upstreamCategories = new Map([
  ['productivity', '协作与写作'], ['in-progress', '开发中'], ['misc', '专项工具'],
]);
const mattCategory = (id: string, group: string) => upstreamCategories.get(group) ?? engineeringCategories.get(id) ?? '协作与写作';
const mattBundle = { ...mattCatalog, archive: 'matt-pocock.zip' };
const catalogSkills = new Map<string, CatalogSkill>(mattCatalog.skills.map(({ id, group, description }) => [id, {
  id, name: id, group, description, category: mattCategory(id, group), marketplace: true, bundle: mattBundle,
}]));
catalogSkills.set('liquid-glass', {
  id: 'liquid-glass', name: 'liquid-glass', category: '开发与架构', marketplace: true,
  description: 'Build React interfaces with Liquid Glass UI. Includes a component reference and layout guide for glass controls, menus and dialogs.',
  bundle: {
    repository: 'bilalgursen/liquid-glass', archive: 'liquid-glass.zip',
    revision: 'eb79ea775ff7f099145a2731c4468dc756337fbf',
    sha256: '392f2610c520241862570b1fec0a3a7b4a12b5d8f8f61b89fc7935cc9fd3bdea',
  },
});
export const marketEntries = [...catalogSkills.values()].map(({ group, bundle, ...skill }) => skill);

async function catalogSource(folder: string) {
  if (!(await entry(folder))?.isDirectory()) return;
  return readFile(join(folder, '.workpai-source.json'), 'utf8').then(text => {
    const source: unknown = JSON.parse(text);
    return sourceInfo.safeParse(source).data;
  }).catch(() => undefined);
}

export async function installedSkillInfo(configDir: string, id: string) {
  const path = await skillFile(configDir, id);
  if (!path) return undefined;
  if (id === marketSkill.id) return marketSkill;
  const { name, description } = parseSkillMarkdown(await readSkillMarkdown(path));
  const source = await catalogSource(dirname(path));
  const preset = catalogSkills.get(id);
  const marketplace = Boolean(preset && source?.repository === preset.bundle.repository && source.group === preset.group);
  return { id, name: name || id, category: marketplace && preset ? preset.category : '本地技能',
    description: description ?? '', marketplace };
}

export async function installCatalogSkill(configDir: string, id: string) {
  const skill = catalogSkills.get(id);
  if (!skill) throw new WorkerError('该技能尚未安装。', 404);
  const { repository, revision, archive: filename, sha256 } = skill.bundle;
  const folder = join(configDir, 'skills', id);
  const source = await catalogSource(folder);
  let files: SkillPackageFile[];
  try {
    const archive = await readFile(new URL(filename, marketAssets));
    if (digest(archive) !== sha256) throw new Error('Archive checksum mismatch');
    const root = repository.split('/')[1] + '-' + revision + '/';
    const prefix = root + 'skills/' + (skill.group ? skill.group + '/' : '') + id + '/';
    const contents = unzipSync(archive, { filter: file => !file.name.endsWith('/') &&
      (file.name.startsWith(prefix) || file.name === root + 'LICENSE') });
    if (!contents[prefix + 'SKILL.md'] || !contents[root + 'LICENSE']) throw new Error('Package missing');
    files = Object.entries(contents).map(([name, data]) => [name.startsWith(prefix) ? name.slice(prefix.length) : 'LICENSE', data]);
  } catch {
    throw new WorkerError('应用内置的技能包缺失或损坏。', 500);
  }
  if (source?.repository === repository && source.revision === revision && source.group === skill.group) {
    // Older installations can leave supporting files after uninstall.
    await restorePackageFiles(configDir, id, files);
    return;
  }
  const provenance = Buffer.from(JSON.stringify({ repository, revision, group: skill.group }));
  await installPersonalSkill(configDir, { id, files: [...files, ['.workpai-source.json', provenance]] });
}

const skillSegmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const genericSkillTerms = new Set(`worker specialist assistant create help check work project task use using provide support file files
review analysis test testing skill default output result report process 请 帮我 创建 新建 专家 负责 项目 任务 工作 检查 分析 建议 修改
问题 使用 可以 验收 技能 结果 交付 处理 内容 功能 提供 支持 常用 工具 流程 本地 测试 复核 审查 需要 生成 给出 工作区 分类`.split(/\s+/u));

function skillTerms(text: string) {
  return new Set([...skillSegmenter.segment(text.normalize('NFKC').toLowerCase().replace(/[-_]/gu, ' '))]
    .filter(({ segment, isWordLike }) => isWordLike && !genericSkillTerms.has(segment)
      && (/\p{Script=Han}/u.test(segment) ? segment.length >= 2 : /^[a-z][a-z0-9]{2,}$/u.test(segment)))
    .map(({ segment }) => segment));
}

export function rankWorkerSkills(
  skills: readonly SkillSummary[], query: string,
  { category, rankCategory = true, maxDescriptionMatches = 4, limit = 5 }: SkillRanking = {},
) {
  const terms = skillTerms(query);
  const categoryTerms = skillTerms(category ?? '');
  const normalized = query.normalize('NFKC').toLowerCase();
  const overlaps = (text: string) => [...skillTerms(text)].filter(term => terms.has(term)).length;
  return skills.flatMap(({ id, name, category: skillCategory, description }) => {
    const direct = new RegExp(`(?<![a-z0-9_-])${escapeRegExp(id.toLowerCase())}(?![a-z0-9_-])`, 'u').test(normalized);
    const title = overlaps(`${id} ${name}`);
    const purpose = overlaps(description);
    if (!direct && !title && purpose < 2) return [];
    const categoryMatch = rankCategory && (category === skillCategory
      || [...skillTerms(skillCategory)].some(term => categoryTerms.has(term) || terms.has(term)));
    const candidate = { id, name: name.slice(0, 80), category: skillCategory, description: description.replace(/\s+/gu, ' ').slice(0, 200) };
    return [{ candidate, score: (direct ? 12 : 0) + title * 4 + Math.min(purpose, maxDescriptionMatches) * 2 + Number(categoryMatch) }];
  }).sort((left, right) => right.score - left.score || left.candidate.id.localeCompare(right.candidate.id))
    .slice(0, limit).map(({ candidate }) => candidate);
}

const revision = '15b7ea5039983c9dee328be8c7c609f3eb86058e';
const archivePrefix = 'anysearch-skill-' + revision + '/';
const files = new Map([
  ['.env.example', '38ba2a57290ff77882cb28ce5496722d86c0eb4e5176628bc280eb798d4ffbca'],
  ['.gitattributes', '1d5d71dcc6ccd28ab46a335349ecc74742ca4b81f4fcad212f8d134f70f1f13e'],
  ['.github/workflows/ci.yml', 'ab3eee97b7114e044d96fb59539ccae425f9393426c7c41a06418a7fd612ad5b'],
  ['.gitignore', 'c46c6f288d3ec1733bd66ec8f2649cde63acef481c92c5f7e6926b4f0186a462'],
  ['LICENSE', '07a854e52ab475b19ac2bed1bb1e014da7be2e9613aa27a86808f07dba531d94'],
  ['NOTICE', '5eab122dbb6c1198640222c32c15e57cee925c884619edfb133b3f210b24c9b2'],
  ['README.md', 'a090f413a5c48dfbb03364862439e08aa8506d069ccf57f2b45e98faef4a2602'],
  ['README_zh.md', 'eecb62f19a1a7dfe5c64780f2b1849d9df4bdf5950d9e864774c827e27976c69'],
  ['SECURITY.md', '37bb52a2b58e86b950bce1bc905d454ca977c166094d9da9edfd8c7b58bb150a'],
  ['SHA256SUMS.txt', '8d24f50e4a929a93ec20d3ea612aa43c75ce0801799021b2c8b244700a7d3465'],
  ['SKILL.md', '54702f6066dc76cb2b3c04ba556404e6113b1cdcf0f63120ef3306343f9ab25e'],
  ['requirements.txt', 'e6f639fef7f09e79c31bb68bf232e83a09e832c8fc9e1d1818514ca9b20d4713'],
  ['scripts/anysearch_cli.js', 'c11c32aecbe3e330385850fbf88696a4188dc23b0dadbeb3f7a9297b57f23e5c'],
  ['scripts/anysearch_cli.ps1', '7c8cfcdb174ccd988970c739d51b93b1450a5adb496109a63c0f177153f7d2a1'],
  ['scripts/anysearch_cli.py', '4045623cc09f3289a17ddb83dd91c0039bb85d37eb809ebaa4e8dd8777ebcaae'],
  ['scripts/anysearch_cli.sh', '7f1002271640d97f14b1bdd317b55ddcc20dfa0bcd21f3a276f05764c2337e33'],
  ['scripts/generate.py', '8313494e60b6c3ff55d93cf0d2cbe49da5d63df02c158657d4df95b9eee628ac'],
  ['scripts/shared/constants.json', '8464aa5b51181ff76438c9275852e73d29216471d1b91d94682a270305869d20'],
  ['scripts/shared/doc_spec.md', '3fe372d6d5efd02324c073500d904b2209943ba5be9ee7e077cb1efeb9532f85'],
  ['scripts/test_cli.py', '93e9112dd80d34d136e9f92e23f0c8e7525da03490d9a3481ef2c5e8f8cfc51a'],
]);

async function entry(path: string) {
  return lstat(path).catch(error => {
    if (!hasSkillFileError(error, 'ENOENT')) throw error;
    return undefined;
  });
}

async function packageFile(configDir: string, id: string, relativePath: string, create = false) {
  let folder = join(configDir, 'skills');
  const parts = relativePath.split('/');
  const filename = parts.pop();
  if (!filename) return undefined;
  for (const part of [id, ...parts]) {
    folder = join(folder, part);
    let info = await entry(folder);
    if (!info && create) {
      await mkdir(folder).catch(error => { if (!hasSkillFileError(error, 'EEXIST')) throw error; });
      info = await lstat(folder);
    }
    if (!info?.isDirectory()) return undefined;
  }
  return join(folder, filename);
}

const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

export async function marketSkillComplete(configDir: string) {
  const checks = await Promise.all([...files.keys()].map(async relativePath => {
    const path = await packageFile(configDir, marketSkill.id, relativePath);
    return path && (await entry(path))?.isFile();
  }));
  return checks.every(Boolean);
}

async function readAnySearchPackage(): Promise<SkillPackageFile[]> {
  try {
    const bytes = await readFile(new URL('anysearch.zip', marketAssets));
    if (digest(bytes) !== '14b72e60acfa52f8bb7b3b9bdc99ef8ee3f00fa82ed4184293ff2956f9046c58') {
      throw new Error('Archive checksum mismatch');
    }
    const extracted = unzipSync(bytes, {
      filter: file => file.originalSize <= 64 * 1024 && file.name.startsWith(archivePrefix)
        && files.has(file.name.slice(archivePrefix.length)),
    });
    return [...files].map(([path, hash]) => {
      const content = extracted[archivePrefix + path];
      if (!content || digest(content) !== hash) throw new Error('AnySearch package file mismatch');
      return [path, content];
    });
  } catch {
    throw new WorkerError('应用内置的 AnySearch 技能包缺失或损坏。', 500);
  }
}

export async function installMarketSkill(configDir: string) {
  const root = join(configDir, 'skills');
  if (!(await entry(root))?.isDirectory()) throw new WorkerError('技能安装目录不可用。', 409);
  if (await marketSkillComplete(configDir)) return;

  await restorePackageFiles(configDir, marketSkill.id, await readAnySearchPackage());
}

async function restorePackageFiles(configDir: string, id: string, files: readonly SkillPackageFile[]) {
  // Publish the manifest last so interrupted installs can be retried from the market.
  const ordered = [...files].sort(([left], [right]) => Number(left === 'SKILL.md') - Number(right === 'SKILL.md'));
  for (const [relativePath, bytes] of ordered) {
    const path = await packageFile(configDir, id, relativePath, true);
    if (!path) throw new WorkerError('技能安装目录不可用。', 409);
    const existing = await entry(path);
    if (existing?.isFile()) continue;
    if (existing) throw new WorkerError('技能安装位置存在无法覆盖的文件。', 409);
    const temporary = join(dirname(path), '.skill-' + randomUUID());
    try {
      await writeFile(temporary, bytes, { flag: 'wx', mode: 0o644 });
      await link(temporary, path).catch(async error => {
        if (!hasSkillFileError(error, 'EEXIST') || !(await entry(path))?.isFile()) throw error;
      });
    } finally {
      await rm(temporary, { force: true });
    }
  }
}

export async function uninstallMarketSkill(configDir: string) {
  if (!(await entry(join(configDir, 'skills')))?.isDirectory()) return;
  const directories = new Set<string>();
  for (const [relativePath, hash] of files) {
    const path = await packageFile(configDir, marketSkill.id, relativePath);
    if (!path) continue;
    directories.add(dirname(path));
    const info = await entry(path);
    if (info?.isFile() && info.size <= 64 * 1024
        && (relativePath === 'SKILL.md' || digest(await readFile(path)) === hash)) await unlink(path);
  }
  for (const path of [...directories].sort((a, b) => b.length - a.length)) {
    await rmdir(path).catch(error => {
      if (!hasSkillFileError(error, 'ENOENT', 'ENOTEMPTY')) throw error;
    });
  }
}
