import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { operateWindowTool } from '../../../plugins/playwright-check/tools.mjs';
import { clockToolName } from './clock.mjs';
import { anySearchInput, anySearchTool } from './anysearch.mjs';
import { aihotInput, aihotTool } from './aihot.mjs';
import { assistantEntryId } from './worker-session.mjs';
import { WorkerError } from './errors.mjs';
import { maxSkillSearchFieldLength } from './skill-authoring.mjs';
import { normalizeWorkerQuestions } from './user-questions.mjs';

const sessionIdPattern = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu;
const messageIdPattern = /^[\w.:-]{1,160}$/u;
const workPaiMcpTool = /^mcp__(?:workpai|we_?hive)(?:_[a-z][a-z0-9_]*)?__[a-z][a-z0-9_]*$/u;
const fileTools = new Set(['Read', 'Write', 'Edit', 'Glob', 'Grep']);
const shellTools = new Set(['Bash', 'PowerShell', 'mcp__workpai_workspace__bash', 'mcp__workpai_workspace__pwsh']);
const traceTools = new Set(['Agent', 'Task', 'Skill', 'MultiEdit', 'NotebookEdit', 'AskUserQuestion', 'TodoWrite',
  'TaskCreate', 'TaskUpdate', 'WebFetch', 'WebSearch', clockToolName, anySearchTool, aihotTool]);
const maxBranchTranscriptBytes = 32 * 1024 * 1024;
const maxLineBytes = 2 * 1024 * 1024;
const maxMessageChars = 30_000;
const maxToolChars = 4_000;
const traceArgumentKeys = {
  Agent: ['description', 'subagent_type'], Task: ['description', 'subagent_type'], Skill: ['skill'],
  Read: ['offset', 'limit', 'pages'], Glob: ['pattern'], Grep: ['pattern', 'glob'],
  mcp__workpai_skill_author__manage_skills: ['action', 'scope', 'query', 'nextStep', 'id', 'ids', 'offset', 'limit'],
  mcp__workpai_help__lookup_workpai_help: ['query', 'topic'],
  mcp__workpai_workspace__save_from_history: ['action', 'ref', 'kind', 'language', 'block', 'path', 'offset'],
  mcp__workpai_workspace__office_render: ['input', 'pages', 'sheet', 'range'],
  mcp__workpai_workspace__office_convert: ['input', 'output', 'format', 'sheet'],
  mcp__workpai_workspace__office_recalculate: ['input', 'output', 'format'],
  mcp__workpai_native_skills__load_office_skill: ['name'],
  mcp__workpai_native_skills__read_skill_resource: ['name', 'path'],
  mcp__workpai_native_skills__diagnose_windows_sandbox_acl: ['path'],
};

// Map archived tool calls only when projecting them into the conversation.
export function displayToolName(name) {
  if (/^subagent_we_?hive$/u.test(name)) return 'subagent_workpai';
  if (/^mcp__we_?hive_skill_author__manage_wehive_skills$/u.test(name)) return 'mcp__workpai_skill_author__manage_skills';
  return name.replace(/^mcp__we_?hive(?=_)/u, 'mcp__workpai');
}

// Match the fixed Claude SDK's local project key, including long Windows paths.
function projectKey(workspace) {
  const key = workspace.replace(/[^a-zA-Z0-9]/g, '-');
  if (key.length <= 200) return key;
  let hash = 0;
  for (let index = 0; index < workspace.length; index++) hash = (Math.imul(hash, 31) + workspace.charCodeAt(index)) | 0;
  return `${key.slice(0, 200)}-${Math.abs(hash).toString(36)}`;
}

function isId(value) {
  return typeof value === 'string' && messageIdPattern.test(value);
}

function timestamp(value) {
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}

function cleanText(value, limit) {
  if (typeof value !== 'string') return undefined;
  const text = value.slice(0, limit * 2)
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, '')
    .replace(/\r\n?/gu, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, '')
    .trim();
  if (!text) return undefined;
  return text.length > limit || value.length > limit * 2 ? `${text.slice(0, limit - 1)}…` : text;
}

function sourceText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text).join('\n\n');
}

function textContent(content, limit, kind = 'text') {
  if (kind === 'text' && typeof content === 'string') return cleanText(content, limit);
  if (!Array.isArray(content)) return undefined;
  const pieces = [];
  let length = 0;
  for (const block of content) {
    if (block?.type !== kind || typeof block[kind] !== 'string' || !block[kind]) continue;
    const piece = block[kind].slice(0, limit + 1 - length);
    pieces.push(piece);
    length += piece.length;
    if (length > limit) break;
  }
  return cleanText(pieces.join('\n\n'), limit);
}

export function recordedToolPreview(name, response) {
  if (name === operateWindowTool) return;
  if (name === 'Read' && response?.type === 'text') return cleanText(response.file?.content, maxToolChars);
  if (workPaiMcpTool.test(name)) {
    const content = Array.isArray(response) ? response : response?.content;
    if (Array.isArray(content)) return textContent(content, maxToolChars);
  }
}

function toolTarget(workspace, tool, input) {
  if (tool === anySearchTool) return anySearchInput(input)?.query ?? null;
  if (tool === aihotTool) return aihotInput(input)?.path ?? null;
  if (!fileTools.has(tool)) return undefined;
  const search = tool === 'Glob' || tool === 'Grep';
  const value = search ? input?.path : input?.file_path;
  if (value === undefined) return search ? undefined : null;
  if (typeof value !== 'string' || !value || /[\p{Cc}\p{Cf}]/u.test(value)) return null;
  const path = relative(workspace, resolve(workspace, value));
  if (path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path)) return null;
  if (!path) return search ? undefined : null;
  return path.length <= 240 ? path.split(sep).join('/') : undefined;
}

function isTraceTool(name, input) {
  return fileTools.has(name) || traceTools.has(name)
    || (/^(?:Bash|PowerShell)$/u.test(name) && typeof input?.command === 'string' && input.command.length > 0)
    || workPaiMcpTool.test(name);
}

export function displayToolArguments(name, input) {
  name = displayToolName(name);
  // Preserve the exact command, including multiline scripts, outside the short field previews.
  if (shellTools.has(name)) return typeof input?.command === 'string' && input.command ? { command: input.command } : undefined;
  if (!Object.hasOwn(traceArgumentKeys, name) || !input || typeof input !== 'object') return undefined;
  const selected = {};
  for (const key of traceArgumentKeys[name]) {
    const value = input[key];
    if (Number.isFinite(value)) selected[key] = value;
    else if (typeof value === 'string') {
      const limit = name === 'mcp__workpai_skill_author__manage_skills' && input.action === 'search'
        && (key === 'query' || key === 'nextStep') ? maxSkillSearchFieldLength : 240;
      const displayed = cleanText(value, limit);
      if (displayed) selected[key] = displayed;
    }
    else if (key === 'pages' && Array.isArray(value) && value.length <= 4 && value.every(Number.isSafeInteger)) selected[key] = value;
  }
  return Object.keys(selected).length ? selected : undefined;
}

export function isClaudeNoResponseMarker(message) {
  const content = message?.content;
  return message?.model === '<synthetic>' && Array.isArray(content) && content.length === 1
    && content[0]?.type === 'text' && content[0].text === 'No response requested.';
}

function conversationEntry(row, sessionId, workspace) {
  return (row?.type === 'user' || row?.type === 'assistant') && row.message?.role === row.type
    && isId(row.uuid) && row.sessionId === sessionId && typeof row.cwd === 'string' && isAbsolute(row.cwd)
    && relative(workspace, row.cwd) === '' && !row.isSidechain && !row.isMeta && !row.isCompactSummary
    && !(row.type === 'user' && row.origin?.kind === 'task-notification')
    && !row.isVisibleInTranscriptOnly && !row.isApiErrorMessage && !row.parentToolUseId;
}

function displayRows(bytes, sessionId, workspace, signal, messagesOnly, state) {
  const { rows, seen, shownBlocks, manualCompactions, autoCompactions } = state;
  let offset = 0;
  while (offset < bytes.length) {
    signal?.throwIfAborted();
    const start = offset;
    const newline = bytes.indexOf(10, offset);
    const end = newline === -1 ? bytes.length : newline;
    offset = end + 1;
    if (end - start > maxLineBytes) {
      if (state.forSource) throw new WorkerError('会话包含超长记录，无法确认原文完整。', 409);
      continue;
    }
    let row;
    try { row = JSON.parse(bytes.toString('utf8', start, end)); } catch { continue; }
    if ((manualCompactions || autoCompactions) && row?.type === 'system' && row.subtype === 'compact_boundary'
        && row.sessionId === sessionId && typeof row.cwd === 'string' && isAbsolute(row.cwd)
        && relative(workspace, row.cwd) === '' && !row.isSidechain && !row.parentToolUseId) {
      const { trigger, postTokens, durationMs } = row.compactMetadata ?? {};
      const finishedAt = timestamp(row.timestamp);
      if (!finishedAt) continue;
      if (trigger === 'manual' && Number.isSafeInteger(postTokens) && postTokens >= 0) {
        manualCompactions?.push({ at: finishedAt, usedTokens: postTokens });
      } else if (autoCompactions && trigger === 'auto' && isId(row.uuid)) {
        const end = Date.parse(finishedAt);
        const at = Number.isSafeInteger(durationMs) && durationMs > 0 && durationMs <= end
          ? new Date(end - durationMs).toISOString() : finishedAt;
        autoCompactions.set(row.uuid, { id: row.uuid, at, finishedAt });
      }
      continue;
    }
    if (!conversationEntry(row, sessionId, workspace) || seen.has(row.uuid)) continue;
    const at = timestamp(row.timestamp);
    if (!at) continue;
    seen.add(row.uuid);
    const { message, type } = row;
    if (type === 'assistant' && isClaudeNoResponseMarker(message)) continue;
    const blocks = Array.isArray(message.content) ? message.content : [];
    // WorkPai records the stopped turn itself. The SDK also writes a synthetic user row.
    if (type === 'user' && row.rowSource === 'harness' && blocks.length === 1 && blocks[0]?.type === 'text'
        && (blocks[0].text === '[Request interrupted by user]' || blocks[0].text === '[Request interrupted by user for tool use]')) continue;
    const providerId = type === 'assistant' && isId(message.id) ? message.id : row.uuid;
    const original = state.forSource && type === 'assistant';
    const possibleText = original ? sourceText(message.content) : textContent(type === 'user' && Array.isArray(message.content)
      ? blocks.filter(block => block?.type !== 'text' || !/^<skill_content name="[a-z0-9-]+">\n[\s\S]*\n<\/skill_content>$/u.test(block.text))
      : message.content, maxMessageChars);
    // The app reconstructs /compact from its own command lifecycle.
    if (type === 'user' && row.rowSource === 'local' && (possibleText?.includes('<command-name>/compact</command-name>')
      || /^<local-command-stdout>\s*Compacted\s*<\/local-command-stdout>$/u.test(possibleText ?? ''))) continue;
    const text = type === 'user' && blocks.some(block => block?.type === 'tool_result') ? undefined : possibleText;
    const reasoning = !messagesOnly && type === 'assistant' ? textContent(blocks, Infinity, 'thinking') : undefined;
    const id = `${type}:${providerId}`;
    const blockIndex = Number.isSafeInteger(row.apiBlockIndex) ? row.apiBlockIndex : row.uuid;
    for (const [field, value] of Object.entries({ reasoning, text })) {
      const blockId = `${id}:${blockIndex}:${field}`;
      if (!value || shownBlocks.has(blockId)) continue;
      shownBlocks.add(blockId);
      const previous = rows.get(id);
      if (previous) {
        const combined = previous[field] ? `${previous[field]}\n\n${value}` : value;
        previous[field] = original || !previous[field] ? combined : cleanText(combined, field === 'reasoning' ? Infinity : maxMessageChars);
      } else rows.set(id, { id, type, [field]: value, at });
    }
    if (messagesOnly) continue;
    for (const block of blocks) {
      if (type === 'assistant' && block?.type === 'tool_use' && isId(block.id) && isTraceTool(block.name, block.input)) {
        const id = `tool:${block.id}`;
        const target = toolTarget(workspace, block.name, block.input);
        const displayArgs = displayToolArguments(block.name, block.input);
        const questions = block.name === 'AskUserQuestion' ? normalizeWorkerQuestions(block.input?.questions) : undefined;
        if (target !== null && !rows.has(id)) rows.set(id, { id, type: 'tool', tool: block.name, assistantId: assistantEntryId(providerId, sessionId),
          ...(target && { target }), ...(displayArgs && { displayArgs }), ...(questions && { questions }), state: 'interrupted', at });
      } else if (type === 'user' && block?.type === 'tool_result' && isId(block.tool_use_id)) {
        const entry = rows.get(`tool:${block.tool_use_id}`);
        if (entry?.state !== 'interrupted') continue;
        entry.state = block.is_error === true ? 'failed' : 'completed';
        entry.finishedAt = at;
        // Raw UIA results can contain entered values. Preserve the host activity summary on merge.
        if (displayToolName(entry.tool) === operateWindowTool) continue;
        const output = textContent(block.content, maxToolChars);
        if (output) entry.text = output;
      }
    }
  }
}

async function scanTranscript(file, size, sessionId, cwd, signal, messagesOnly, state) {
  let { remainder, skipping } = state;
  signal?.throwIfAborted();
  if (state.offset === size) return;
  // Let the iterator close the stream. Aborting both the stream and its consumer
  // can emit a stream error while the application is disposing the file handle.
  for await (const chunk of file.createReadStream({ start: state.offset, end: size - 1, autoClose: false })) {
    signal?.throwIfAborted();
    state.offset += chunk.length;
    const start = skipping ? chunk.indexOf(10) + 1 : 0;
    if (skipping && start === 0) continue;
    skipping = false;
    const complete = chunk.lastIndexOf(10);
    if (complete >= start) {
      const lines = Buffer.concat([remainder, chunk.subarray(start, complete + 1)]);
      displayRows(lines, sessionId, cwd, signal, messagesOnly, state);
    }
    remainder = complete >= start ? chunk.subarray(complete + 1) : Buffer.concat([remainder, chunk.subarray(start)]);
    if (remainder.length > maxLineBytes) {
      if (state.forSource) throw new WorkerError('会话包含超长记录，无法确认原文完整。', 409);
      remainder = Buffer.alloc(0);
      skipping = true;
    }
  }
  state.remainder = remainder;
  state.skipping = skipping;
}

// The last submitted UUID is usually near EOF. Base64 images alone can take 8 MiB
// in a user row, so the display line limit cannot establish whether it was saved.
async function recoveryReceipt(file, size, sessionId, cwd, inputId, signal) {
  const uncertain = () => new WorkerError('无法确认上次请求是否已写入会话，请检查后继续。', 409);
  let remainder = Buffer.alloc(0);
  let position = size;
  while (position > 0) {
    signal?.throwIfAborted();
    const chunk = Buffer.allocUnsafe(Math.min(position, 1024 * 1024));
    position -= chunk.length;
    const { bytesRead } = await file.read(chunk, 0, chunk.length, position);
    if (bytesRead !== chunk.length) throw uncertain();
    const bytes = remainder.length ? Buffer.concat([chunk, remainder]) : chunk;
    let end = bytes.length;
    while (end > 0) {
      const start = bytes.lastIndexOf(10, end - 1) + 1;
      if (!start && position) break;
      const line = bytes.subarray(start, end);
      end = start - 1;
      if (!line.includes(inputId)) continue;
      let row;
      try { row = JSON.parse(line.toString('utf8')); } catch { throw uncertain(); }
      if (row?.type === 'user' && row.uuid === inputId && conversationEntry(row, sessionId, cwd)) {
        return [{ type: 'user', id: 'user:' + inputId }];
      }
    }
    if (end > 12 * 1024 * 1024) throw uncertain();
    remainder = bytes.subarray(0, Math.max(0, end));
  }
  return [];
}

async function boundary(file, offset) {
  const length = Math.min(offset, 64);
  const bytes = Buffer.alloc(length);
  const { bytesRead } = await file.read(bytes, 0, length, offset - length);
  return bytes.subarray(0, bytesRead);
}

export async function readClaudeTranscript({ configDir, workspace, sessionId, signal, onManualCompact, onAutoCompact,
  messagesOnly = false, forMemory, forSource, cache, recoveryInputId }) {
  signal?.throwIfAborted();
  if (forSource) messagesOnly = true;
  if (typeof sessionId !== 'string' || !sessionIdPattern.test(sessionId)
    || typeof configDir !== 'string' || !isAbsolute(configDir)
    || typeof workspace !== 'string' || !isAbsolute(workspace)) return [];
  try {
    const [config, cwd] = await Promise.all([realpath(configDir), realpath(workspace)]);
    const projects = join(config, 'projects');
    const project = join(projects, projectKey(cwd));
    const path = join(project, `${sessionId}.jsonl`);
    const [projectsEntry, projectEntry, fileEntry] = await Promise.all([lstat(projects), lstat(project), lstat(path)]);
    if (!projectsEntry.isDirectory() || !projectEntry.isDirectory() || !fileEntry.isFile() || fileEntry.nlink !== 1
      || relative(path, await realpath(path)) !== '') return [];
    signal?.throwIfAborted();
    await using file = await open(path, 'r');
    const entry = await file.stat();
    if (!entry.isFile() || entry.nlink !== 1 || entry.dev !== fileEntry.dev || entry.ino !== fileEntry.ino) return [];
    if (recoveryInputId) return await recoveryReceipt(file, entry.size, sessionId, cwd, recoveryInputId, signal);
    if (messagesOnly && !forMemory && !forSource && entry.size > maxBranchTranscriptBytes) {
      throw new WorkerError('来源会话的运行日志过大，请将需要续接的内容整理为附件后新建工作树会话。', 409);
    }
    // A projection owns and serializes its cache. Only reuse a verified append to the same log.
    const views = !messagesOnly && !forMemory && !forSource ? cache : undefined;
    const previous = views?.get(path);
    views?.delete(path);
    const matches = previous && previous.dev === entry.dev && previous.ino === entry.ino
      && previous.birthtimeMs === entry.birthtimeMs && previous.offset <= entry.size
      && (previous.offset < entry.size || previous.mtimeMs === entry.mtimeMs)
      && (await boundary(file, previous.offset)).equals(previous.boundary);
    const state = matches ? previous : { forSource, offset: 0, rows: new Map(), seen: new Set(), shownBlocks: new Set(),
      remainder: Buffer.alloc(0), skipping: false, manualCompactions: views || onManualCompact ? [] : undefined,
      autoCompactions: views || onAutoCompact ? new Map() : undefined };
    await scanTranscript(file, entry.size, sessionId, cwd, signal, messagesOnly || forMemory, state);
    signal?.throwIfAborted();
    // Claude normally appends complete newline-terminated records. Preserve the
    // old behavior for a complete final record without a newline, without caching it twice.
    let completeLastRow = false;
    if (state.remainder.length) {
      try { JSON.parse(state.remainder.toString('utf8')); completeLastRow = true; } catch {}
      if (completeLastRow) displayRows(state.remainder, sessionId, cwd, signal, messagesOnly || forMemory, state);
    }
    if (views && !completeLastRow && state.offset === entry.size) {
      Object.assign(state, { dev: entry.dev, ino: entry.ino, birthtimeMs: entry.birthtimeMs, mtimeMs: entry.mtimeMs,
        boundary: await boundary(file, state.offset) });
      signal?.throwIfAborted();
      views.set(path, state);
    }
    if (!forMemory && onManualCompact) for (const sample of state.manualCompactions) onManualCompact(sample);
    if (!messagesOnly && !forMemory && onAutoCompact) for (const sample of state.autoCompactions.values()) onAutoCompact(sample);
    return [...state.rows.values()];
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error?.code)) return [];
    throw error;
  }
}
