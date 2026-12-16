import { dirname, isAbsolute, parse, relative, sep } from 'node:path';
import { z } from 'zod';

export const browseInput = z.strictObject({
  action: z.enum(['drives', 'list', 'search', 'info']),
  path: z.string().min(1).optional().describe('用户提到桌面、下载、文档、图片、视频或音乐目录时，传 desktop、downloads、documents、pictures、videos 或 music，由系统定位。用户明确要求发送文件但未说位置时，可依次检查这些系统目录。自定义位置仍传用户给出的路径或上一页选中的路径。'),
  type: z.enum(['directory', 'file', 'all']).optional().describe('列文件用 file，文件夹用 directory，两者用 all。桌面列表默认 all，其他默认 directory。'),
  query: z.string().trim().min(1).max(255).optional().describe('search 必填，按名称包含匹配。'),
  offset: z.number().int().min(0).max(10000).optional(),
  extension: z.string().trim().regex(/^\.?[\da-z_-]{1,15}$/iu).optional().describe('按一个文件扩展名筛选，例如 pdf、docx、png。'),
  modifiedWithinDays: z.number().int().min(1).max(3650).optional().describe('只显示最近指定天数内修改的项目。'),
  sortBy: z.enum(['name', 'modified', 'size']).optional().describe('按名称、修改时间或文件大小排序。'),
  order: z.enum(['asc', 'desc']).optional().describe('升序或降序。'),
});

const numbers = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十', '十一', '十二', '十三', '十四', '十五', '十六', '十七', '十八', '十九', '二十'];
const ordinal = /(?:第|选(?:择)?|#|\b(?:number|choose|use|option)\s*|^)\s*(\d+|[一二三四五六七八九十]+)(?![\da-z_-])/giu;

function mentionsPath(text, path) {
  const normalized = text.replaceAll('/', sep).toLowerCase();
  const index = normalized.indexOf(path.toLowerCase());
  if (index >= 0 && !/[\w.\\/-]/u.test(normalized[index + path.length] ?? '')) return true;
  if (process.platform !== 'win32' || parse(path).root !== path) return false;
  const drive = path[0];
  return /^[a-z]$/iu.test(drive) && new RegExp(`(?:\\b${drive}\\s*(?:盘|:(?![\\\\/])|drive)|drive\\s+${drive}\\b)`, 'iu').test(text);
}

// null means ambiguous or out of range. Only an absent choice can mean “here”.
function selectedEntry(page, text) {
  const indices = [...text.matchAll(ordinal)];
  if (indices.length > 1) return null;
  if (indices.length === 1) {
    const value = indices[0][1];
    return page.entries.find(entry => entry.number === (Number(value) || numbers.indexOf(value))) ?? null;
  }
  const normalized = text.toLowerCase();
  const named = page.entries.filter(({ name }) => {
    const index = normalized.indexOf(name.toLowerCase());
    return index >= 0 && !/[\w.-]/u.test(normalized[index - 1] ?? '') && !/[\w.-]/u.test(normalized[index + name.length] ?? '');
  });
  return named.length > 1 ? null : named[0];
}

const systemDirectoryAliases = new Map([
  ['desktop', /^(?:desktop|桌面)$/iu],
  ['downloads', /^(?:downloads?|下载(?:目录|文件夹)?)$/iu],
  ['documents', /^(?:documents?|文档(?:目录|文件夹)?)$/iu],
  ['pictures', /^(?:pictures?|photos?|图片(?:目录|文件夹)?)$/iu],
  ['videos', /^(?:videos?|视频(?:目录|文件夹)?)$/iu],
  ['music', /^(?:music|音乐(?:目录|文件夹)?)$/iu],
]);

function requestsFileSend(text) {
  return /(?:发|传|发送|传送).*(?:我|手机|微信)|(?:我|手机|微信).*(?:收到|发|传)|\b(?:send|share|deliver).*(?:me|phone|wechat|weixin)\b/iu.test(text);
}

function systemDirectoryMentioned(text, key) {
  if (/不要|不用|别看|禁止|远程桌面|\b(?:don't|do not|remote desktop)\b/iu.test(text)) return false;
  const patterns = {
    desktop: /(?<![\/])(?:桌面(?!端|版|应用|软件|[\/])|\bdesktop\b(?!\s+(?:app|client|version)\b|[\/]))/iu,
    downloads: /下载(?:目录|文件夹)?|\bdownloads?\b/iu,
    documents: /文档(?:目录|文件夹)?|\bdocuments?\b/iu,
    pictures: /图片(?:目录|文件夹)?|\bpictures?\b|\bphotos?\b/iu,
    videos: /视频(?:目录|文件夹)?|\bvideos?\b/iu,
    music: /音乐(?:目录|文件夹)?|\bmusic\b/iu,
  };
  return patterns[key]?.test(text) ?? false;
}

function normalizeSystemPaths(paths) {
  return typeof paths === 'string' ? { desktop: paths } : paths ?? {};
}

export function resolveBrowseInput(input, page, text, paths) {
  if (input.action === 'drives') return input;
  const systemPaths = normalizeSystemPaths(paths);
  const alias = [...systemDirectoryAliases].find(([, pattern]) => pattern.test(input.path ?? ''))?.[0];
  const requested = alias ?? [...systemDirectoryAliases.keys()].find(key => systemDirectoryMentioned(text, key));
  const path = alias ? systemPaths[alias] : input.path ?? (requested ? systemPaths[requested] : undefined);
  if (requested && !path) throw new Error(`无法定位系统${requested === 'desktop' ? '桌面' : requested === 'downloads' ? '下载' : '指定'}目录，请提供完整路径。`);
  const knownDirectory = path && Object.values(systemPaths).some(systemPath => systemPath && isAbsolute(path)
    && normalizePath(path) === normalizePath(systemPath));
  if (knownDirectory && (systemDirectoryMentioned(text, requested) || alias && (systemDirectoryMentioned(text, alias) || requestsFileSend(text)))) {
    const resolved = { ...input, path };
    if (requested === 'desktop' && input.action === 'list') resolved.type ??= 'all';
    return resolved;
  }
  checkBrowseScope({ ...input, path }, page, text);
  return { ...input, path };
}

function normalizePath(path) {
  return path.replaceAll('/', sep).replace(/[\\/]+$/u, '').toLocaleLowerCase();
}

export function checkBrowseScope(input, page, text) {
  if (input.action === 'drives' || !input.path || mentionsPath(text, input.path)) return;
  if (page) {
    const selected = selectedEntry(page, text);
    if (selected && !relative(input.path, selected.path)) return;
    if (selected === undefined && page.path && !relative(input.path, page.path)) return;
    if (page.path && /上一级|上层|parent folder|go back/iu.test(text) && !relative(input.path, dirname(page.path))) return;
  }
  throw new Error('请让用户给出路径，或按最近一次目录列表的编号、名称选择。');
}

// A model-generated path alone cannot authorize a new project location.
export function selectedParent(page, text) {
  if (!page || /别|不要|取消|先看|看看|查看|有什么|有哪些|打开|进去|里面呢|吗|[?？]|\b(?:no|not|cancel|show|list|don't)\b/iu.test(text)) return;
  const entry = selectedEntry(page, text);
  if (entry === null) return;
  if (entry) {
    if (entry.type === 'directory' && /选|放|用|建|就|^\s*(?:第?\s*[\d一二三四五六七八九十]+个?)\s*$|\b(?:use|choose|pick|put|create)\b/iu.test(text)) return entry.path;
    return;
  }
  if (page.path && /(?:放|选|用|建|就)(?:在|到)?(?:这里|这儿|这个目录|当前目录)|\b(?:use this (?:folder|directory)|(?:put|create).*here)\b/iu.test(text)) return page.path;
}
