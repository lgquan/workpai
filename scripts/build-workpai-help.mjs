import { existsSync } from 'node:fs';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const required = ['start', 'models', 'conversations', 'usage', 'updates', 'permissions', 'planning', 'skills',
  'assistants', 'knowledge', 'connectors', 'marina', 'office', 'windows'];
const filename = 'workpai-help.json';

async function versionOf(root) {
  const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  if (!version || typeof version !== 'string') throw new Error('Missing WorkPai version');
  return version;
}

// Only the public guide supplies text. Other published pages are used to verify links, never indexed.
async function buildIndex(root) {
  const base = existsSync(join(root, 'release/public')) ? join(root, 'release/public') : root;
  const guide = join(base, 'docs/guide.md');
  if (!(await lstat(guide)).isFile()) throw new Error('Missing public guide');
  const source = (await readFile(guide, 'utf8')).replaceAll('\r\n', '\n');
  const headings = [...source.matchAll(/^(#{2,3}) (.+)$/gm)];
  const sections = [];
  let parent;
  for (const [i, heading] of headings.entries()) {
    const [, hashes, title] = heading;
    const body = source.slice(heading.index + heading[0].length, headings[i + 1]?.index).trim();
    const marker = /^<!-- help:([a-z][a-z0-9-]{0,47}) \| (.+) -->\n/.exec(body);
    if (!marker) throw new Error('Missing help metadata for ' + title);
    const [, topic, aliases] = marker;
    if (sections.some(item => item.topic === topic)) throw new Error('Duplicate help topic ' + topic);
    const keywords = aliases.split('|').map(word => word.trim());
    const text = body.slice(marker[0].length).trim();
    if (!text || text.length > 2400 || text.includes('<!-- help:') || keywords.some(word => !word)) {
      throw new Error('Invalid or oversized help section ' + topic);
    }
    if (hashes === '##') parent = title;
    else if (!parent) throw new Error('Missing parent for ' + title);
    sections.push({ topic, title, ...(hashes === '###' && { parent }), keywords, text });
  }
  for (const topic of required) {
    if (!sections.some(item => item.topic === topic)) throw new Error('Missing help topic ' + topic);
  }
  const pages = new Map([['', source]]);
  for (const [, href] of source.matchAll(/\[[^\]\n]*\]\(([^)\n]+)\)/g)) {
    if (href.startsWith('https://')) continue;
    const [page, hash] = href.split('#');
    if (!pages.has(page)) {
      if (!['../README_zh-CN.md', '../CONTRIBUTING.md'].includes(page)) throw new Error('Unsupported guide link ' + href);
      pages.set(page, await readFile(join(base, 'docs', page), 'utf8'));
    }
    if (hash && ![...pages.get(page).matchAll(/^#{1,6} (.+)$/gm)].some(([, title]) =>
      title.toLowerCase().replace(/[^\p{L}\p{N}_ -]/gu, '').replaceAll(' ', '-') === decodeURIComponent(hash))) {
      throw new Error('Broken guide link ' + href);
    }
  }
  return JSON.stringify({ version: await versionOf(root), sections });
}

export async function stageWorkPaiHelp(root, output) {
  await writeFile(join(output, filename), await buildIndex(root));
}

export async function verifyWorkPaiHelp(root, staged) {
  const file = join(staged, 'src/official/generated', filename);
  if (await versionOf(root) !== await versionOf(staged) || await readFile(file, 'utf8') !== await buildIndex(root)) {
    throw new Error('Stale WorkPai guide. Run npm run build:host.');
  }
}
