import { createHash } from 'node:crypto';
import { parsePatch } from '@deepseek-ai/dsh-fs-patch';

const workspacePrefix = 'mcp__workpai_workspace__';
const fileTools = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const shells = new Set(['Bash', 'PowerShell', workspacePrefix + 'pwsh', workspacePrefix + 'bash']);
const homeFile = /(?:^|\/)(?:home(?:page)?|首页)\.(?:html?|tsx?|jsx?|vue|svelte|astro|php)$|^(?:(?:src\/|public\/)?index\.(?:html?|php)|(?:src\/)?(?:app\/page|pages\/index)\.(?:[jt]sx?|vue|astro|svelte))$/iu;
const englishFile = /(?:^|\/)(?:en(?:[-_](?:us|gb|au|ca))?|english)(?:\.(?:json|[jt]sx?|ya?ml|toml|html?|po|properties)|\/[^/]+)$/iu;

function relativeFile(path) {
  if (typeof path !== 'string' || path.length > 240) return;
  const normalized = path.replaceAll('\\', '/').replace(/^\.\//u, '');
  if (/^[\p{L}\p{N}_./() -]+$/u.test(normalized) && normalized.split('/').every(part => part && part !== '..' && part !== '.')) {
    return normalized;
  }
}

function textReceipt(response) {
  const content = Array.isArray(response) ? response : response?.content;
  if (content?.length === 1 && content[0]?.type === 'text' && typeof content[0].text === 'string') return content[0].text;
}

function jsonReceipt(response) {
  const text = textReceipt(response);
  if (!text || text.length > 1024 * 1024) return;
  try { return JSON.parse(text); } catch {}
}

// Accept a single, directly invoked test runner. A shell pipeline, echo, or
// unrelated command returning a convincing-looking report proves nothing.
function testCommand(command) {
  if (typeof command !== 'string' || !/^[\w.=@:/ -]+$/u.test(command)) return false;
  if (/(?:^| )--?(?:h|help|version|list\w*|collect-only|dry-run|passWithNoTests|watch\w*)(?: |$|=)/iu.test(command)) return false;
  return /^(?:(?:npm|pnpm|yarn|bun)(?:\.cmd)? (?:run )?test(?::[\w-]+)?|node --test|(?:python3? -m )?pytest|(?:npx )?(?:vitest run|jest|playwright test)|(?:go|cargo|dotnet) test)(?: |$)/iu.test(command.trim());
}

function passingReport(output) {
  const text = output.replace(/\u001b\[[0-9;]*m/gu, '');
  if (/(?:\b[1-9]\d* failed\b|^(?:FAIL\b|not ok\b)|\bfail [1-9]\d*\b)/imu.test(text)) return false;
  const lines = text.split('\n').map(line => line.trim());
  const count = /^([#ℹ]) tests ([1-9]\d*)$/mu.exec(text);
  if (count) return lines.includes(count[1] + ' pass ' + count[2]) && lines.includes(count[1] + ' fail 0');
  return lines.some(line => /^Tests:?\s+([1-9]\d*) passed(?:, \1 total| \(\1\))$/iu.test(line)
    || /^=*\s*[1-9]\d* passed in [\d.]+s\s*=*$/iu.test(line));
}

// The SDK can reject an Edit before PreToolUse (for example a missing search
// string). Correlate only top-level tool results for which no hook took over.
export function createEditPreflight() {
  const pending = new Map();
  const seen = new Set();
  function handled(id) {
    pending.delete(id);
    seen.add(id);
    if (seen.size > 128) seen.delete(seen.values().next().value);
  }
  async function observe(message, emit) {
    if (message.parent_tool_use_id || !['assistant', 'user'].includes(message.type)) return;
    const blocks = message.message?.content;
    if (!Array.isArray(blocks)) return;
    for (const block of blocks) {
      if (message.type === 'assistant' && block.type === 'tool_use' && fileTools.has(block.name)
          && block.id && block.input && !seen.has(block.id)) {
        const hash = createHash('sha256').update(JSON.stringify(block.input)).digest('hex');
        pending.set(block.id, { name: block.name, hash });
        if (pending.size > 128) pending.delete(pending.keys().next().value);
      }
      if (message.type !== 'user' || block.type !== 'tool_result') continue;
      const id = block.tool_use_id;
      const edit = pending.get(id);
      if (!edit) continue;
      handled(id);
      const error = typeof block.content === 'string' ? block.content : textReceipt(block.content);
      if (block.is_error && error?.includes('<tool_use_error>')) {
        const attempt = toolAttempt(edit.name, { hash: edit.hash }, undefined, 'failed', error);
        await emit({ type: 'watchdog-rejection', id, attempt });
      }
    }
  }
  return { handled, observe };
}

// Observe only edits and one-shot build/test commands. A failed read, search,
// listing, readiness check or arbitrary shell expression can be normal polling.
export function toolAttempt(name, input, response, state, error) {
  if (!input) return;
  let result = response;
  let kind = 'write';
  if (shells.has(name)) {
    const command = input.command;
    if (testCommand(command)) kind = 'test';
    else if (/^(?:(?:npm|pnpm|yarn|bun)(?:\.cmd)? (?:run )?(?:build|lint|typecheck)|(?:cargo|go|dotnet) build|(?:npx )?tsc)(?: [\w.=@:/ -]+)?$/iu.test(command)
        && !/--watch\b/iu.test(command)) kind = 'build';
    else return;
    if (name.startsWith(workspacePrefix)) result = jsonReceipt(response);
  } else if (!fileTools.has(name) && name !== workspacePrefix + 'apply_patch'
      && !(name === workspacePrefix + 'save_from_history' && input.action === 'save')) return;
  if (state === 'interrupted' || result?.interrupted || result?.backgroundTaskId) return { kind };
  const code = Number.isInteger(result?.exitCode) ? result.exitCode : undefined;
  if (state !== 'failed' && !response?.isError && !code && !result?.timedOut) return { kind };
  const detail = error || result?.stderr || result?.stdout || textReceipt(response) || '';
  const normalized = String(detail).slice(0, 8192)
    .replace(/\u001b\[[0-9;]*m/gu, '')
    .replace(/\.tmp\.\d+\.[a-f\d]{12}\b/giu, '.tmp')
    .replace(/\b\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?Z?|\b\d\d:\d\d:\d\d(?:\.\d+)?/gu, '')
    .replace(/\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b|\b(?:request|trace)[ _-]?id[=: ]+[\w-]+/giu, '')
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|seconds?|s)\b/giu, '')
    .replace(/\s+/gu, ' ').trim();
  if (!normalized && code === undefined && !result?.timedOut) return { kind };
  // The diagnostic and tool arguments never enter the run record or notification.
  const keys = Object.keys(input).filter(key => !['description', 'justification'].includes(key)).sort();
  const args = keys.map(key => [key, input[key]]);
  const failure = createHash('sha256').update(JSON.stringify([name, args, code, result?.timedOut, normalized])).digest('hex');
  return { kind, failure };
}

function testReceipt(name, response, status) {
  const result = name.startsWith(workspacePrefix) ? jsonReceipt(response) : response;
  if (status === 'interrupted' || result?.interrupted || result?.timedOut || result?.sandbox?.denied) return 'unknown';
  if (status === 'failed' || response?.isError) return 'failed';
  if (status !== 'completed' || !result || result.backgroundTaskId) return 'unknown';
  if (!Number.isInteger(result.exitCode)) return 'unknown';
  if (result.exitCode !== 0) return 'failed';
  if (result.truncated) return 'exited';
  const output = [result.stdout, result.stderr].filter(part => typeof part === 'string').join('\n').replaceAll('\r\n', '\n');
  return passingReport(output) ? 'passed' : 'exited';
}

// Convert SDK hook receipts before the truncated preview is built. Raw command
// lines, file contents and output must stay out of the delivery summary.
export function toolDeliveryEvidence(name, input, response, status) {
  if (shells.has(name) && testCommand(input?.command)) {
    const suite = createHash('sha256').update(JSON.stringify([input.workdir, input.command.trim()])).digest('hex');
    return { tests: testReceipt(name, response, status), suite };
  }
  if (status !== 'completed' || response?.isError) return;
  if (name === workspacePrefix + 'apply_patch') {
    const receipt = textReceipt(response)?.replaceAll('\r\n', '\n');
    if (!receipt?.startsWith('Success. Updated the following files:\n') || typeof input?.input !== 'string') return;
    try {
      const changes = [];
      const acknowledged = new Set(receipt.split('\n').slice(1));
      for (const operation of parsePatch(input.input)) {
        const code = { add: 'A', update: 'M', delete: 'D' }[operation.kind];
        if (!acknowledged.has(code + ' ' + (operation.moveTo ?? operation.path))) return;
        if (operation.kind === 'delete' || operation.moveTo) changes.push({ path: relativeFile(operation.path), removed: true });
        if (operation.kind !== 'delete') changes.push({ path: relativeFile(operation.moveTo ?? operation.path) });
      }
      return { changes };
    } catch { return; }
  }
  if (name === workspacePrefix + 'save_from_history') {
    const result = jsonReceipt(response);
    const path = relativeFile(result?.path);
    if (result?.saved === true && path && input?.action === 'save' && path === relativeFile(input.path)) return { changes: [{ path }] };
  }
  if (name === workspacePrefix + 'office_convert' || name === workspacePrefix + 'office_recalculate') {
    const path = relativeFile(input?.output);
    if (path && textReceipt(response)?.startsWith('Saved and presented ' + path + '.')) return { changes: [{ path }] };
  }
  if (name === 'mcp__workpai_project_ledger__update_project_ledger') {
    const task = jsonReceipt(response)?.task;
    if (typeof task?.id === 'string' && typeof task.status === 'string') return { ledger: { id: task.id, status: task.status } };
  }
}

function requested(prompt) {
  const text = prompt.replace(/\x60{3}[\s\S]*?\x60{3}/gu, ' ');
  if (/(?:先别|不要)(?:动|做|实施|修改|执行)[，, ]*(?:先|只)(?:评估|分析|讨论)/u.test(text)) return {};
  const negative = /不要|不用|不需|无需|无须|别再|先别|不必|暂不|不想|没必要|(?:别|不)(?:改|跑|运行|执行|更新|保存|做|写|添加|生成|创建)|\b(?:never|skip|don['’]t|not|without|no need|avoid)\b/iu;
  const inquiry = /如何|怎么|为什么|是否|比如|假设|[?？]|[吗呢]\s*$|(?:只|先)(?:评估|分析|讨论)|\b(?:how|why|whether|explain|example)\b/iu;
  const past = /^(?:刚才|刚刚|之前|我已经|我已)|(?:测试|首页|项目记录)(?:也)?(?:已经|通过|完成|改好)?了\s*$/u;
  const instructions = text.split(/[，。；,;\n]|\.\s+|但是?|不过|然而|\bbut\b|(?=\bwithout\b)/iu)
    .filter(part => !negative.test(part) && !inquiry.test(part) && !past.test(part.trim()))
    .join('\n');
  const home = /(?:改|优化|调整|做|更新|开发|设计|实现).{0,12}首页|首页.{0,8}(?:改版|优化|调整)|\b(?:update|edit|change|fix|build|redesign|create) (?:the )?home ?page\b/iu.test(instructions);
  const english = /(?:适配|支持|补全|新增|添加|完成|改好|做|更新).{0,6}英文|英文(?:适配|支持|本地化)|\b(?:add|support|implement|update) (?:the )?english\b|\blocalize .{0,25}english\b/iu.test(instructions);
  const tests = /(?:跑|执行|运行)(?!了|过).{0,10}测试|(?:运行|执行|跑|\brun)\s*(?:npm test|node --test|pytest)|\b(?:run|rerun|execute) (?:the |all )?(?:(?:unit|integration|regression|e2e) )?tests?\b/iu.test(instructions);
  const ledger = /(?:更新|记录|写入|同步).{0,6}(?:任务表|项目记录)|\bupdate (?:the )?project ledger\b/iu.test(instructions);
  const file = /保存(?!了|过|的|在哪|位置|路径|时间)|写入文件|(?:新建|创建|生成|导出).{0,6}(?:文件|报告|文档)|\b(?:save|write to|create (?:a |the )?file)\b/iu.test(instructions);
  const names = instructions.replace(/(?:保存|生成|创建|新建)(?:为|成|到)?/gu, ' ');
  const paths = file ? Array.from(names.matchAll(/[\p{L}\p{N}_.\\/-]{1,240}\.[a-z][\w-]{0,11}\b/giu), match => relativeFile(match[0])) : [];
  return { home, english, tests, ledger, file, paths };
}

const testMessages = {
  passed: '测试报告显示通过，命令退出码为 0',
  failed: '测试命令执行失败',
  exited: '测试命令退出码为 0，测试结果待验证',
  stale: '测试后文件有改动，需重新验证',
  unknown: '测试待验证',
};

// One instance per execution. An assistant claim or a checked-off plan can
// never promote missing tool evidence to a successful delivery.
export function createDeliveryEvidence(task, resumedPrompt) {
  const primary = task.chatInputs?.find(row => row.id === task.attemptInputId);
  const goals = requested(resumedPrompt ?? primary?.text ?? task.followUp ?? task.prompt ?? '');
  if (!goals.home && !goals.english && !goals.tests && !goals.ledger && !goals.file) return { observe() {}, summary() {} };
  const files = new Set();
  const pending = new Set();
  const tests = new Map();
  const started = new Map();
  const ledger = new Map();
  let version = 0;
  let settled = false;

  function observe(event) {
    if (settled) return;
    if (event.type === 'chat-turn' && event.inputIds?.includes(task.attemptInputId) && event.status === 'completed') {
      settled = true;
      return;
    }
    if (event.type === 'checklist' && !event.readOnly) {
      if (event.operation === 'snapshot') pending.clear();
      for (const item of event.items ?? [event.item]) {
        if (item?.status === 'pending' || item?.status === 'in_progress') pending.add(item.id);
        if (item?.status === 'completed' || item?.status === 'deleted') pending.delete(item.id);
      }
      return;
    }
    if (event.type !== 'activity') return;
    if (event.state === 'running') {
      if (shells.has(event.tool)) started.set(event.id, version);
      return;
    }
    const evidence = event.evidence;
    if (evidence?.tests) tests.set(evidence.suite, { status: evidence.tests, version: started.get(event.id) ?? version });
    started.delete(event.id);
    if (event.tool === workspacePrefix + 'apply_patch' && !evidence?.changes) {
      // A stopped multi-file patch can leave a committed prefix of operations.
      version++;
      files.clear();
    }
    if (event.state !== 'completed') return;
    if (evidence?.ledger) ledger.set(evidence.ledger.id, evidence.ledger.status);
    const changes = fileTools.has(event.tool) ? [{ path: event.target }] : evidence?.changes;
    if (!changes?.length) return;
    version++;
    for (const change of changes) {
      const path = relativeFile(change.path);
      if (!path) continue;
      if (change.removed) files.delete(path);
      else files.add(path);
    }
  }

  function summary() {
    const facts = [];
    const written = [...files];
    const home = goals.home && written.find(path => homeFile.test(path));
    const english = goals.english && written.find(path => englishFile.test(path));
    if (goals.home) facts.push(home ? '已写入首页文件 ' + home : '首页修改待验证');
    if (goals.english) facts.push(english ? '已写入英文资源 ' + english : '英文适配待验证');
    if (goals.file) {
      const saved = goals.paths.length ? goals.paths.every(path => files.has(path)) : files.size > 0;
      facts.push(saved ? '文件已写入 ' + (goals.paths[0] ?? written.at(-1)) : '文件写入待验证');
    }
    if (goals.tests) {
      const outcomes = new Set([...tests.values()].map(row => row.version === version ? row.status : 'stale'));
      const status = ['failed', 'stale', 'unknown', 'exited', 'passed'].find(key => outcomes.has(key));
      facts.push(testMessages[status] ?? testMessages.unknown);
    }
    if (goals.ledger) facts.push(ledger.size ? '项目记录已更新' : '项目记录更新待验证');
    if (!facts.length) return;
    const states = new Set(ledger.values());
    if (states.has('blocked')) facts.push('项目记录中仍有阻塞');
    if (states.has('in_review')) facts.push('项目记录待验收');
    if (pending.size) facts.push('本轮清单仍有未完成项');
    return facts.join('，') + '。';
  }
  return { observe, summary };
}
