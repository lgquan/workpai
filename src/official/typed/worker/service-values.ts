import { isAbsolute, relative, sep } from 'node:path';
import { ClaudeWorkerError, WorkerError } from './errors.js';

export function requiredText(value: unknown, limit: number, label: string) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > limit) {
    throw new WorkerError(`${label}须为 1 至 ${limit} 个字符。`);
  }
  return value.trim();
}

export function optionalText(value: unknown, limit: number, label: string) {
  return value === undefined || (typeof value === 'string' && !value.trim()) ? '' : requiredText(value, limit, label);
}

export function boundedText(value: unknown, limit: number) {
  return typeof value === 'string' ? value.trim().slice(0, limit) : '';
}

export function taskTitle(title: unknown, prompt: unknown) {
  const clean = (value: unknown) => typeof value === 'string'
    ? value.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim().replace(/^[#>*\s]+|[。！？!?]+$/gu, '').trim()
    : '';
  let name = clean(title);
  if (!name) {
    const clauses = clean(prompt).split(/[。！？!?；;]|(?<!\d)[，,](?!\d)/u)
      .map(clause => clause.trim().replace(/^(?:(?:请|麻烦|帮我|你先|先|给我|可以|能不能|能否)\s*)+/u, ''))
      .filter(Boolean);
    const action = /^(?:复核|审核|测试|验证|检查|查看|梳理|整理|分析|调研|搜索|查询|修复|修改|更新|实现|添加|创建|读取|总结|对比|确认|生成|运行|安装|审查|review\b|check\b|test\b|fix\b|update\b|add\b|create\b|read\b|summarize\b)/iu;
    name = clauses.find(clause => action.test(clause)) || clauses[0] || 'Worker 任务';
  }
  const characters = Array.from(name);
  return characters.length > 40 ? characters.slice(0, 39).join('').trimEnd() + '…' : name;
}

export function executionMessage(error: unknown) {
  if (error instanceof WorkerError || error instanceof ClaudeWorkerError) return error.message;
  return '未能完成任务，请检查 API Key、网络或所选技能后重试。';
}

export function inside(root: string, candidate: string) {
  const path = relative(root, candidate);
  return path === '' || (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

export function chatInput<Id extends string>(id: Id, text: string, at = new Date().toISOString()) {
  return { id, text, at, state: 'queued' as const };
}
