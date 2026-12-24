import type { CanUseTool, HookCallback, Options, PostToolUseFailureHookInput, PostToolUseHookInput,
  PreToolUseHookSpecificOutput } from '@anthropic-ai/claude-agent-sdk';
import type { BigIntStats } from 'node:fs';

export const writeTools = ['Edit', 'Write', 'NotebookEdit'];
export const askUserQuestionTool = 'AskUserQuestion';
export const fileApprovalTimeoutSeconds = 600;
export const toolIdentifier = /^[-\w.:]{1,128}$/u;
const denied = '只能使用本次任务授权的工具和技能。';
const questionUnavailable = '用户未回答本次问题。请根据现有信息继续，或说明还需要确认的内容。不要重复提交同一组问题。';

type ToolInput = Record<string, unknown>;
type Interaction = { toolUseId: string; agentId?: string; signal: AbortSignal };
type ReserveWrite = (signal: AbortSignal) => Promise<void>;
type Target = {
  field: 'file_path' | 'notebook_path';
  path: string;
  relativePath: string;
  entry?: BigIntStats;
  workspaceEntry: BigIntStats;
};
type FileApproval = {
  targetFor(name: string, input: ToolInput): Promise<Target | undefined>;
  request(input: Interaction & { tool: string; path: string; overwrite?: boolean }): Promise<boolean>;
};
type Question = { question: string; header: string; options: { label: string; description: string }[]; multiSelect: boolean };
type Questions = {
  normalizeWorkerQuestions(value: unknown): Question[] | undefined;
  normalizeWorkerAnswers(value: unknown, questions: Question[]): { selected: string[]; custom?: string }[] | undefined;
  request(input: Interaction & { questions: Question[] }): Promise<unknown>;
};

export type ToolPolicy = {
  signal: AbortSignal;
  files?: FileApproval;
  questions?: Questions;
  reserveWrite?: ReserveWrite;
  beforeSkillShell?: (signal: AbortSignal) => Promise<void>;
  onProgress(): void;
  onStart(id: string): void;
  decide(name: string, input: ToolInput): Promise<ToolInput | false | undefined>;
  beforeTool(name: string, input: ToolInput, id: string, agentId: string | undefined, signal: AbortSignal): Promise<string | undefined>;
  onSuccess(input: PostToolUseHookInput): Promise<void>;
  onFailure(input: PostToolUseFailureHookInput, state: 'failed' | 'interrupted'): Promise<void>;
};

function toolInput(value: unknown): value is ToolInput {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function approveFileTool({ targetFor, request }: FileApproval, reserveWrite: ReserveWrite | undefined,
  name: string, input: ToolInput, id: string, agentId: string | undefined, signal: AbortSignal) {
  try {
    const target = await targetFor(name, input);
    if (!target || signal.aborted) return undefined;
    const allowed = await request({
      toolUseId: id, tool: name, path: target.relativePath, signal,
      ...(typeof agentId === 'string' && toolIdentifier.test(agentId) && { agentId }),
      ...(name === 'Write' && { overwrite: Boolean(target.entry) }),
    });
    if (allowed !== true || signal.aborted) return undefined;
    await reserveWrite?.(signal);
    const current = await targetFor(name, input);
    if (!current || current.path !== target.path || signal.aborted
      || current.workspaceEntry.dev !== target.workspaceEntry.dev || current.workspaceEntry.ino !== target.workspaceEntry.ino) return undefined;
    if (current.entry || target.entry) {
      if (!current.entry || !target.entry || current.entry.dev !== target.entry.dev || current.entry.ino !== target.entry.ino
        || current.entry.mtimeNs !== target.entry.mtimeNs || current.entry.size !== target.entry.size) return undefined;
    }
    return { ...input, [current.field]: current.path };
  } catch {
    return undefined;
  }
}

async function askUserQuestions({ normalizeWorkerQuestions, normalizeWorkerAnswers, request }: Questions,
  input: ToolInput, { toolUseID, agentID }: Parameters<CanUseTool>[2], signal: AbortSignal) {
  const questions = normalizeWorkerQuestions(input.questions);
  if (!questions) return undefined;
  try {
    const responses = await request({ toolUseId: toolUseID, questions, signal,
      ...(typeof agentID === 'string' && toolIdentifier.test(agentID) && { agentId: agentID }),
    });
    const normalized = normalizeWorkerAnswers(responses, questions);
    if (!normalized || signal.aborted) return undefined;
    const answers = normalized.flatMap(({ selected, custom }, index) => {
      const values = custom ? [...selected, custom] : selected;
      return values.length ? [[questions[index].question, values.join(', ')]] : [];
    });
    return { questions, answers: Object.fromEntries(answers) };
  } catch {
    return undefined;
  }
}

function preDecision(permissionDecision: 'ask' | 'deny', permissionDecisionReason?: string) {
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision,
    ...(permissionDecisionReason && { permissionDecisionReason }) } satisfies PreToolUseHookSpecificOutput };
}

export function sdkPermissions(policy: ToolPolicy) {
  const { signal, files, questions, reserveWrite, beforeSkillShell } = policy;
  // A retried callback must not consume a previous approval or open another prompt for the same call.
  const interactions = new Set<string>();
  function claim(id: string) {
    if (typeof id !== 'string' || !toolIdentifier.test(id) || interactions.has(id)) return false;
    interactions.add(id);
    return true;
  }

  const canUseTool: CanUseTool = async (name, input, options) => {
    policy.onProgress();
    const live = AbortSignal.any([signal, options.signal]);
    const asking = name === askUserQuestionTool;
    const message = asking ? questionUnavailable : denied;
    // Read-only write exceptions are granted only by the file-specific PreToolUse hook.
    if (live.aborted || !toolInput(input) || (files && writeTools.includes(name))) return { behavior: 'deny', message };
    const updatedInput = asking
      ? questions && claim(options.toolUseID) && await askUserQuestions(questions, input, options, live)
      : await policy.decide(name, input);
    return toolInput(updatedInput) && !live.aborted
      ? { behavior: 'allow', updatedInput } : { behavior: 'deny', message };
  };

  const preToolUse: HookCallback = async (event, _id, hook) => {
    const live = AbortSignal.any([signal, hook.signal]);
    if (event.hook_event_name !== 'PreToolUse' || live.aborted) return preDecision('deny', denied);
    const { tool_name: name, tool_input: input, tool_use_id: id, agent_id: agentId } = event;
    policy.onStart(id);
    policy.onProgress();
    if (!toolInput(input)) return preDecision('deny', denied);
    if (name === askUserQuestionTool) return questions ? preDecision('ask') : preDecision('deny', questionUnavailable);
    const updatedInput = files && writeTools.includes(name)
      ? claim(id) && await approveFileTool(files, reserveWrite, name, input, id, agentId, live)
      : await policy.decide(name, input);
    if (!toolInput(updatedInput) || live.aborted) return preDecision('deny', denied);
    const blocked = await policy.beforeTool(name, updatedInput, id, agentId, live);
    if (blocked || live.aborted) return preDecision('deny', blocked || denied);
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput } };
  };

  const postToolUse: HookCallback = async input => {
    if (input.hook_event_name === 'PostToolUse') await policy.onSuccess(input);
    return {};
  };
  const postToolUseFailure: HookCallback = async input => {
    if (input.hook_event_name === 'PostToolUseFailure') await policy.onFailure(input, input.is_interrupt ? 'interrupted' : 'failed');
    return {};
  };
  const hooks: NonNullable<Options['hooks']> = {
    PreToolUse: [{
      ...((files || reserveWrite) && { timeout: fileApprovalTimeoutSeconds, onFailure: 'block' }),
      hooks: [preToolUse],
    }],
    PostToolUse: [{ hooks: [postToolUse] }],
    PostToolUseFailure: [{ hooks: [postToolUseFailure] }],
  };
  if (beforeSkillShell) hooks.PreSkillShellCommand = [{
    timeout: fileApprovalTimeoutSeconds, onFailure: 'block',
    hooks: [async (_input, _id, hook) => {
      await beforeSkillShell(AbortSignal.any([signal, hook.signal]));
      return {};
    }],
  }];
  return { canUseTool, hooks } satisfies Pick<Options, 'canUseTool' | 'hooks'>;
}
