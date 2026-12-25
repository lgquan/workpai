import { readFileSync } from 'node:fs';
import { z } from 'zod';

const topicId = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/);
const characterLimit = 2400;
export const workPaiHelpInput = z.strictObject({
  query: z.string().trim().min(1).max(240).optional(),
  topic: topicId.optional(),
});
const indexSchema = z.strictObject({
  version: z.string().min(1),
  sections: z.array(z.strictObject({
    topic: topicId,
    title: z.string().min(1),
    parent: z.string().min(1).optional(),
    keywords: z.array(z.string().min(1)).min(1),
    text: z.string().min(1).max(characterLimit),
  })).min(1),
});

type Section = z.infer<typeof indexSchema>['sections'][number];
type Result = {
  status: 'matched' | 'no_match' | 'invalid_input' | 'unavailable';
  version?: string;
  source: 'WorkPai 使用指南';
  sections: (Omit<Section, 'keywords'> & { truncated?: boolean })[];
  message?: string;
};

function normalize(text: string) {
  return text.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
}

function score(section: Section, query: string) {
  const title = normalize(section.title);
  if (title === query || section.topic === query) return 1000;
  let best = 0;
  for (const word of [title, ...section.keywords.map(normalize)]) {
    if (word === query) return 500;
    const position = query.indexOf(word);
    if (position === -1) continue;
    // A keyword like Word must not match an unrelated substring such as password.
    if (/^[a-z]/u.test(word) && /[a-z]/u.test(query.charAt(position - 1))) continue;
    if (/[a-z]$/u.test(word) && /[a-z]/u.test(query.charAt(position + word.length))) continue;
    best = Math.max(best, word.length);
  }
  return best;
}

// Both entry points use the same fixed application assets. Never resolve a path from tool arguments.
export function lookupWorkPaiHelp(input: unknown): Result {
  const result: Result = { status: 'invalid_input', source: 'WorkPai 使用指南', sections: [] };
  const parsed = workPaiHelpInput.safeParse(input);
  const query = normalize(parsed.data?.query ?? '');
  const topic = parsed.data?.topic;
  if (!parsed.success || Boolean(query) === Boolean(topic)
    || /(?:\\|:\/\/|\.\.\/|[a-z]:\/|\/(?!plan\b|office\b|compact\b|diagnose-windows-sandbox-acl\b))/u.test(query)) {
    return { ...result, message: '请提供简短的 WorkPai 使用问题或单个主题编号。' };
  }

  try {
    const manifest: unknown = JSON.parse(readFileSync(new URL('../../../../package.json', import.meta.url), 'utf8'));
    result.version = z.object({ version: z.string().min(1) }).parse(manifest).version;
    const index = indexSchema.parse(JSON.parse(readFileSync(new URL('../workpai-help.json', import.meta.url), 'utf8')));
    if (index.version !== result.version || new Set(index.sections.map(item => item.topic)).size !== index.sections.length) {
      throw new Error('Invalid guide');
    }
    const matches = topic ? index.sections.filter(item => item.topic === topic)
      : index.sections.map(item => ({ item, rank: score(item, query) })).filter(row => row.rank > 0)
        .sort((a, b) => b.rank - a.rank).map(row => row.item);
    let remaining = characterLimit;
    for (const { keywords: _, ...section } of matches.slice(0, 3)) {
      if (!remaining) break;
      const truncated = section.text.length > remaining;
      const text = truncated ? section.text.slice(0, remaining) : section.text;
      result.sections.push({ ...section, text, ...(truncated && { truncated }) });
      remaining -= text.length;
    }
  } catch {
    return { ...result, status: 'unavailable', message: '本版使用指南暂不可用。请说明无法核实的内容。' };
  }
  return result.sections.length ? { ...result, status: 'matched' }
    : { ...result, status: 'no_match', message: '未找到匹配章节，请改用具体的功能名称查询。' };
}
