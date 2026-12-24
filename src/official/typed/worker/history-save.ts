import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { z } from 'zod';
import { workspacePath } from './workspace-path.js';

export const historySaveInput = z.strictObject({
  action: z.enum(['list', 'save']),
  path: z.string().min(1).max(4096).optional().describe('New workspace-relative filename for save.'),
  ref: z.string().min(1).max(64).optional().describe('Reply reference from list. Save defaults to the latest completed reply.'),
  kind: z.enum(['code', 'body']).optional().describe('body includes the entire Markdown reply. code extracts a fenced block.'),
  language: z.string().trim().min(1).max(80).optional(),
  block: z.number().int().positive().optional().describe('1-based block within the reply, before language filtering.'),
  offset: z.number().int().nonnegative().optional().describe('Use nextOffset for older list results.'),
});

export type HistoryInput = z.infer<typeof historySaveInput>;
interface Reply {
  id: string;
  at: string;
  text?: string;
}
export interface HistorySource {
  read(signal: AbortSignal): Promise<readonly Reply[]> | readonly Reply[];
  checkAccess(): void;
}
interface HistoryContext extends HistorySource {
  signal: AbortSignal;
  workspace: string;
  beforeMutation(path: string): void | Promise<void>;
  addFiles?(files: { path: string }[]): void;
}
type CodeBlock = { block: number; language: string; text?: string };
type Candidate = { ref: string; at: string } & (
  | { kind: 'body'; text?: string; language?: never }
  | { kind: 'code' } & CodeBlock
);

// Keep the original line endings and indentation between the two fence lines.
function* codeBlocks(text: string): Generator<CodeBlock, void> {
  let fence: { marker: string; start: number; language: string } | undefined;
  let block = 0;
  for (const match of text.matchAll(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)(?:\r\n|\r|\n|$)/gmu)) {
    const [, marker, info] = match;
    if (!fence) {
      if (marker[0] === '`' && info.includes('`')) continue;
      fence = { marker, start: match.index + match[0].length, language: info.trim().split(/\s/u, 1)[0].toLowerCase() };
    } else if (marker[0] === fence.marker[0] && marker.length >= fence.marker.length && !info.trim()) {
      yield { block: ++block, language: fence.language, text: text.slice(fence.start, match.index) };
      fence = undefined;
    }
  }
  if (fence) yield { block: ++block, language: fence.language };
}

function* candidates(
  replies: readonly Reply[], { action, ref, kind, language, block }: HistoryInput,
): Generator<Candidate, void> {
  const wantsCode = kind === 'code' || language || block;
  const scope = action === 'save' && !ref ? replies.slice(0, 1) : replies;
  for (const reply of scope) {
    const id = createHash('sha256').update(reply.id).update('\0').update(reply.text ?? '').digest('hex').slice(0, 16);
    if (ref && ref !== id) continue;
    const source = { ref: id, at: reply.at };
    const body: Candidate = { ...source, kind: 'body', text: reply.text };
    if (!reply.text) {
      yield body;
      continue;
    }
    if (kind === 'body' || (action === 'list' && !wantsCode)) yield body;
    if (kind === 'body') continue;
    let hasCode = false;
    for (const item of codeBlocks(reply.text)) {
      hasCode = true;
      if (block && item.block !== block) continue;
      if (language && item.language !== language.toLowerCase()) continue;
      yield { ...source, kind: 'code', ...item };
    }
    if (action === 'save' && !wantsCode && !hasCode) yield body;
  }
}

async function saveFile(path: string, text: string, { workspace, beforeMutation, signal, checkAccess }: HistoryContext) {
  if (isAbsolute(path) || /[\p{Cc}\p{Cf}]/u.test(path)) throw new Error('请使用工作区相对路径。');
  async function destination() {
    const target = await workspacePath(workspace, path, { directory: false, create: true, writing: true });
    if (!target || await realpath(dirname(target)).catch(() => undefined) !== dirname(target)) {
      throw new Error('请选择工作区内已有的目录和有效的文件名。');
    }
    return target;
  }
  const target = await destination();
  checkAccess();
  await beforeMutation(target);
  await destination();
  checkAccess();
  signal.throwIfAborted();
  const staging = join(dirname(target), '.workpai-' + randomUUID());
  try {
    await writeFile(staging, text, { flag: 'wx', signal });
    await destination();
    checkAccess();
    signal.throwIfAborted();
    await copyFile(staging, target, constants.COPYFILE_EXCL);
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST') throw new Error('目标文件已存在，请换用新文件名。');
    throw error;
  } finally {
    await rm(staging, { force: true });
  }
  return relative(workspace, target).split(sep).join('/');
}

function preview({ text, ...item }: Candidate) {
  return { ...item, language: item.language?.slice(0, 80),
    ...(text ? { length: text.length, preview: text.slice(0, 120) } : { unavailable: true as const }) };
}

type HistoryResult =
  | { saved: false; results: ReturnType<typeof preview>[]; nextOffset: number | null }
  | { saved: true; path: string; length: number; presented: boolean };

export async function runHistorySave(input: HistoryInput, context: HistoryContext): Promise<HistoryResult> {
  const { action, path, kind, language, block, offset = 0 } = input;
  if (kind === 'body' && (block || language)) throw new Error('保存整条回复时请省略代码块序号和语言。');
  if (action === 'save' && (!path || offset)) throw new Error('保存时请填写 path，分页仅用于 list。');
  context.signal.throwIfAborted();
  const replies = await context.read(context.signal);
  context.signal.throwIfAborted();
  const items: Candidate[] = [];
  let nextOffset: number | null = null;
  let index = 0;
  for (const item of candidates(replies, input)) {
    if (index++ < offset) continue;
    if (items.length === 10) {
      nextOffset = offset + items.length;
      break;
    }
    items.push(item);
  }
  if (action === 'list' || !path || items.length !== 1) {
    return { saved: false, results: items.map(preview), nextOffset };
  }
  const [item] = items;
  if (!item.text) throw new Error('原文缺失、被截断或代码块未闭合，无法完整保存。');
  if (item.kind === 'body' && !/\.(?:md|markdown|txt)$/iu.test(path)) {
    throw new Error('整条回复请保存为 Markdown 或 TXT。保存代码时请用 list 确认代码块。');
  }
  const file = await saveFile(path, item.text, context);
  context.addFiles?.([{ path: file }]);
  return { saved: true, path: file, length: item.text.length, presented: Boolean(context.addFiles) };
}
