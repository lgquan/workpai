import { dirname, parse, relative, sep } from 'node:path';
import { z } from 'zod';

export const browseInput = z.strictObject({
  action: z.enum(['drives', 'list', 'search', 'info']),
  path: z.string().min(1).optional().describe('除 drives 外，传用户指定或从上一页选中的完整本机路径。'),
  type: z.enum(['directory', 'file', 'all']).optional().describe('list/search 默认只列目录。'),
  query: z.string().trim().min(1).max(255).optional().describe('search 必填，按名称包含匹配。'),
  offset: z.number().int().min(0).max(10000).optional(),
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
