import { randomUUID } from 'node:crypto';
import { linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { applyHunks, parsePatch } from '@deepseek-ai/dsh-fs-patch';
import { WorkerError } from './errors.mjs';

export const initializeProjectInstructions = '/init-project';
export const projectInstructionsServer = 'workpai_project_setup';
export const projectInstructionsTool = 'propose_project_instructions';
export const projectInstructionsToolId = `mcp__${projectInstructionsServer}__${projectInstructionsTool}`;
export const maxProjectInstructionsPatch = 48_000;
const paths = ['AGENTS.md', 'CLAUDE.md', '.claude/CLAUDE.md', 'docs/ARCHITECTURE.md'];

export const projectSetupGuidance = [
  '本轮初始化项目约定。先只读检查已有约定、README、目录、依赖清单、锁文件、构建脚本、CI 和测试配置。',
  '用证据确定实际的模块边界、命令、工作目录和验收步骤。配置和历史说明存在冲突时指出差异。仅向用户询问会改变项目约定的缺失信息，可用 AskUserQuestion。',
  '根目录 AGENTS.md 记录协作约束、可执行的命令和交付要求，并链接现有架构文档。缺少现有架构文档且项目需要单独的模块、依赖或数据流说明时，可建议 docs/ARCHITECTURE.md。',
  '优先补充已有的适用约定文件，保留用户原文。只有 Claude 专属约定需要单独存放时才用 CLAUDE.md。空项目记录已确认的目标与约束，未确定的工具链、命令和验证标记为待确定。',
  '先说明依据和准备改哪些文件。用 propose_project_instructions 逐份提交 Codex apply_patch 格式的差异，由宿主展示并等待确认。无需改动时直接说明。用宿主回执确认实际写入，区分从配置查到的命令和实际运行的命令。',
].join('\n');

function regularEntry(path, directory) {
  try {
    const entry = lstatSync(path);
    if (entry.isSymbolicLink() || (directory ? !entry.isDirectory() : !entry.isFile() || entry.nlink !== 1)) {
      throw new WorkerError('项目约定路径不是可用的常规文件或目录。', 409);
    }
    return entry;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  }
}

function readTarget(workspace, name) {
  if (realpathSync(workspace) !== workspace) throw new WorkerError('项目目录已变化，请重新打开。', 409);
  const path = join(workspace, name);
  const parent = dirname(path);
  if (parent !== workspace && !regularEntry(parent, true)) return { path, parent };
  const entry = regularEntry(path, false);
  if (entry?.size > 128 * 1024) throw new WorkerError('现有项目约定超过 128 KiB。', 409);
  return { path, parent, mode: entry?.mode, text: entry && readFileSync(path, 'utf8') };
}

export function prepareProjectInstructions(workspace, patch) {
  if (typeof patch !== 'string' || !patch.trim() || patch.length > maxProjectInstructionsPatch || patch.includes('\0')) {
    throw new WorkerError('请提供有效的项目约定差异。');
  }
  const changes = parsePatch(patch);
  const [change] = changes;
  if (changes.length !== 1 || !paths.includes(change.path) || change.kind === 'delete' || change.moveTo) {
    throw new WorkerError('每份提案只允许新建或更新一个项目约定文件。');
  }
  const { text } = readTarget(workspace, change.path);
  if ((change.kind === 'add') !== (text === undefined)) {
    throw new WorkerError('文件已存在或已移除，请重新读取后提交差异。', 409);
  }
  const crlf = text?.includes('\r\n') && !text.replaceAll('\r\n', '').includes('\n');
  const applied = change.kind === 'add' ? { ok: true, after: change.content }
    : applyHunks(text.replaceAll('\r\n', '\n'), change.hunks);
  if (!applied.ok) throw new WorkerError('差异与原文件内容不匹配，请重新读取。', 409);
  const after = crlf ? applied.after.replaceAll('\n', '\r\n') : applied.after;
  if (Buffer.byteLength(after) > 128 * 1024 || !after.trim()) throw new WorkerError('项目约定必须包含正文且不超过 128 KiB。');
  return {
    name: change.path, create: change.kind === 'add', unchanged: text === after,
    save() {
      const target = readTarget(workspace, change.path);
      if (target.text !== text) throw new WorkerError('审阅期间文件已变化，请重新读取并提交差异。', 409);
      if (target.parent !== workspace && !regularEntry(target.parent, true)) mkdirSync(target.parent);
      const staging = join(target.parent, `.project-instructions-${randomUUID()}.tmp`);
      try {
        writeFileSync(staging, after, { flag: 'wx', mode: target.mode });
        if (text === undefined) linkSync(staging, target.path);
        else {
          if (readTarget(workspace, change.path).text !== text) throw new WorkerError('审阅期间文件已变化，请重新提交差异。', 409);
          renameSync(staging, target.path);
        }
      } finally {
        rmSync(staging, { force: true });
      }
    },
  };
}
