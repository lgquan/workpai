import type { PostToolUseHookInput, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { ModelActivityEvent } from './execution-status.js';

type ToolResult = Pick<PostToolUseHookInput, 'tool_name' | 'tool_response' | 'tool_input' | 'tool_use_id' | 'agent_id' | 'prompt_id'>;
type Origin = { inputIds?: string[]; inferredInputIds?: true };
type ChecklistStatus = 'pending' | 'in_progress' | 'completed';
type ChecklistItem = { id: string; content: string; status: ChecklistStatus };
type ChecklistChange =
  | { operation: 'create'; item: ChecklistItem }
  | { operation: 'update'; item: { id: string; status?: ChecklistStatus | 'deleted'; content?: string }; readOnly?: true }
  | { operation: 'snapshot'; items: ChecklistItem[]; readOnly?: true };

type TerminalState = 'completed' | 'failed' | 'interrupted';
type ChildTool = { id: string; tool: string; target?: string; agentId?: string };
type AgentPhase = 'waiting-model' | 'reasoning' | 'receiving-text' | 'preparing-tool' | 'running-tool' | 'retrying-model' | 'waiting-next';
interface Agent extends Origin {
  id: string;
  runId?: string;
  toolUseId?: string;
  parentId?: string;
  label?: string;
  agentType?: string;
  state: 'running' | TerminalState;
  phase: AgentPhase;
  phaseSince: string;
  lastActivityAt: string;
  lastTool?: string;
  activeTool?: string;
  toolTarget?: string;
  toolState?: 'running' | TerminalState;
  retryAttempt?: number;
  retryLimit?: number;
  summary?: string;
  toolCount?: number;
  durationMs?: number;
}

export type ClaudeProgressEvent =
  | ({ type: 'subagent' } & Agent)
  | ({ type: 'checklist' } & ChecklistChange & Origin);

const terminalAgentStates = new Map<string, TerminalState>([
  ['completed', 'completed'], ['failed', 'failed'], ['killed', 'interrupted'], ['stopped', 'interrupted'],
]);
const outputPhases: Partial<Record<string, AgentPhase>> = {
  reasoning: 'reasoning', text: 'receiving-text', tool: 'preparing-tool',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

function isList(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

function isChecklistStatus(value: unknown): value is ChecklistStatus {
  return value === 'pending' || value === 'in_progress' || value === 'completed';
}

function textBlock(value: unknown): value is { type: 'text'; text: string } {
  return isRecord(value) && value.type === 'text' && typeof value.text === 'string';
}

function identifier(value: unknown) {
  return typeof value === 'string' && /^[-\w.:]{1,128}$/u.test(value) ? value : undefined;
}

function displayText(value: unknown, limit: number) {
  if (typeof value !== 'string') return undefined;
  return value.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim().slice(0, limit) || undefined;
}

function finiteCount(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function usageFields(toolUses: unknown, duration: unknown) {
  const toolCount = finiteCount(toolUses);
  const durationMs = finiteCount(duration);
  return { ...(toolCount !== undefined && { toolCount }), ...(durationMs !== undefined && { durationMs }) };
}

function checklistItem(value: unknown, overrides: { id?: string; content?: unknown; status?: unknown } = {}): ChecklistItem | undefined {
  const task = isRecord(value) ? value : undefined;
  const { id = identifier(task?.id), content = task?.subject, status = task?.status } = overrides;
  const label = displayText(content, 300);
  return id && label && isChecklistStatus(status) ? { id, content: label, status } : undefined;
}

function checklistChange({ tool_name: name, tool_response: response, tool_input }: ToolResult): ChecklistChange | undefined {
  if (!isRecord(response)) return;
  const input = isRecord(tool_input) ? tool_input : undefined;
  switch (name) {
    case 'TaskCreate': {
      const item = checklistItem(response.task, { status: 'pending' });
      return item && { operation: 'create', item };
    }
    case 'TaskGet': {
      const item = checklistItem(response.task);
      return item && { operation: 'update', item, readOnly: true };
    }
    case 'TaskUpdate': {
      const id = identifier(response.taskId);
      if (!id || response.success !== true) return undefined;
      const updatedFields = isList(response.updatedFields) ? response.updatedFields : [];
      const next = isRecord(response.statusChange) ? response.statusChange.to : undefined;
      const status = next ?? (updatedFields.includes('status') ? input?.status : undefined);
      const state = status === 'deleted' || isChecklistStatus(status) ? status : undefined;
      const content = updatedFields.includes('subject') ? displayText(input?.subject, 300) : undefined;
      return (state || content) ? { operation: 'update', item: { id, ...(state && { status: state }), ...(content && { content }) } }
        : undefined;
    }
    case 'TaskList': {
      if (!isList(response.tasks)) return undefined;
      const items = response.tasks.map(task => checklistItem(task));
      return items.every(item => item !== undefined) ? { operation: 'snapshot', items, readOnly: true } : undefined;
    }
    case 'TodoWrite': {
      if (!isList(response.newTodos)) return undefined;
      const items = response.newTodos.map((todo, index) => checklistItem(todo, {
        id: `todo:${index}`, content: isRecord(todo) ? todo.content : undefined,
      }));
      return items.every(item => item !== undefined) ? { operation: 'snapshot', items } : undefined;
    }
    default: return undefined;
  }
}

function changed<T extends object>(current: T, fields: Partial<T>) {
  for (const key in fields) {
    if (Object.hasOwn(fields, key) && current[key] !== fields[key]) return true;
  }
  return false;
}

export function createClaudeProgress(submitted: ReadonlySet<string>, emit: (event: ClaudeProgressEvent) => void | Promise<void>) {
  const agents = new Map<string, Agent>();
  const activeTools = new WeakMap<Agent, Map<string, string>>();
  const toolOwners = new Map<string, Agent | null>();
  const modelOwners = new Map<string, Agent>();
  const notificationSummaries = new WeakSet<Agent>();
  const inputsByTool = new Map<string, { ids: string[]; inferred: boolean }>();
  let turnInputIds: string[] = [];

  function inputIds(message: SDKMessage) {
    // Task frames can include input IDs that the SDK only declares on assistant and result frames.
    const ids = 'user_message_uuids' in message && isList(message.user_message_uuids) ? message.user_message_uuids : [];
    const single = 'user_message_uuid' in message ? message.user_message_uuid : undefined;
    return [...new Set([...ids, single])].filter((id): id is string => typeof id === 'string' && submitted.has(id));
  }

  function observeTurn(message: SDKMessage) {
    if ('parent_tool_use_id' in message && message.parent_tool_use_id) return;
    if (message.type === 'result') {
      turnInputIds = [];
      inputsByTool.clear();
    } else if (message.type === 'assistant' || message.type === 'stream_event') {
      const observed = inputIds(message);
      if (observed.length) turnInputIds = observed;
      const blocks = message.type === 'assistant' ? message.message?.content ?? []
        : message.event && typeof message.event === 'object' && 'content_block' in message.event ? [message.event.content_block] : [];
      for (const block of blocks) {
        if (block?.type === 'tool_use' && identifier(block.id) && turnInputIds.length) {
          const previous = inputsByTool.get(block.id);
          if (!previous || (previous.inferred && observed.length)) {
            inputsByTool.set(block.id, { ids: turnInputIds, inferred: !observed.length });
          }
        }
      }
    }
  }

  async function publishAgent(agent: Agent, fields?: Partial<Agent>) {
    if (fields) {
      if (!changed(agent, fields)) return;
      Object.assign(agent, fields);
    }
    await emit({ type: 'subagent', ...agent });
  }

  async function setActivity(agent: Agent | undefined, phase: AgentPhase, fields: Partial<Agent> = {}, force = false) {
    if (agent?.state !== 'running') return;
    const time = Date.now();
    const at = new Date(time).toISOString();
    if (!force && agent.phase === phase && time - Date.parse(agent.lastActivityAt) < 5000
      && !changed(agent, fields)) return;
    await publishAgent(agent, { phase, phaseSince: agent.phase === phase ? agent.phaseSince : at, lastActivityAt: at, ...fields });
  }

  function rememberToolOwner(id: string, agent: Agent) {
    if (!toolOwners.has(id)) {
      if (toolOwners.size >= 512) {
        const oldest = toolOwners.keys().next();
        if (!oldest.done) toolOwners.delete(oldest.value);
      }
      toolOwners.set(id, agent);
    } else if (toolOwners.get(id) !== agent) toolOwners.set(id, null);
  }

  async function modelActivity(event: ModelActivityEvent) {
    const { type, requestId } = event;
    if (type === 'start') {
      const owners = new Set((event.toolResultIds ?? []).map(id => toolOwners.get(id)).filter(owner => owner !== undefined));
      if (owners.size !== 1) return;
      const [agent] = owners;
      if (agent?.state !== 'running') return;
      for (const [key, owner] of modelOwners) if (owner === agent) modelOwners.delete(key);
      modelOwners.set(requestId, agent);
      await setActivity(agent, 'waiting-model', {}, true);
      return;
    }
    const agent = modelOwners.get(requestId);
    if (type === 'tool-call') {
      // Keep the request linked when the SDK rejects a call before running a tool hook.
      if (agent?.state === 'running') rememberToolOwner(event.toolUseId, agent);
      return;
    }
    if (type === 'end') {
      modelOwners.delete(requestId);
      if (agent?.state === 'running' && !activeTools.get(agent)?.size && agent.phase !== 'retrying-model') {
        await setActivity(agent, 'waiting-next');
      }
      return;
    }
    if (type !== 'output' || agent?.state !== 'running' || activeTools.get(agent)?.size) return;
    const phase = event.outputKind && outputPhases[event.outputKind];
    if (phase) await setActivity(agent, phase);
  }

  async function beginChildTool({ id, tool, target, agentId }: ChildTool) {
    if (agentId === undefined) return;
    const agent = agents.get(agentId);
    if (agent?.state !== 'running') return;
    const calls = activeTools.get(agent) ?? new Map<string, string>();
    calls.set(id, tool);
    rememberToolOwner(id, agent);
    activeTools.set(agent, calls);
    await setActivity(agent, 'running-tool', { activeTool: tool, lastTool: tool, toolTarget: target, toolState: 'running' }, true);
  }

  async function settleChildTool({ id, tool, target, agentId, state }: ChildTool & { state: TerminalState }) {
    if (agentId === undefined) return;
    const agent = agents.get(agentId);
    const calls = agent && activeTools.get(agent);
    if (!calls?.delete(id)) return;
    const activeTool = [...calls.values()].at(-1);
    await setActivity(agent, activeTool ? 'running-tool' : 'waiting-model',
      { activeTool, lastTool: tool, toolTarget: target, toolState: state }, true);
  }

  async function observe(message: SDKMessage) {
    observeTurn(message);
    if (message.type === 'tool_progress' && message.subagent_retry) {
      const { agent_id, attempt, max_retries } = message.subagent_retry;
      await setActivity(agents.get(agent_id), 'retrying-model', { retryAttempt: finiteCount(attempt), retryLimit: finiteCount(max_retries) });
      return;
    }
    if (message.type !== 'system' || !('task_id' in message)) return;
    const id = identifier(message.task_id);
    if (!id) return;
    const runId = identifier('run_id' in message ? message.run_id : undefined);
    const existing = agents.get(id);
    if (message.subtype === 'task_started') {
      if (message.task_type !== 'local_agent' || message.ambient || message.skip_transcript
          || (message.is_backgrounded && !runId)) return;
      if (existing && (!runId || (existing.runId && runId <= existing.runId))) return;
      const toolUseId = identifier(message.tool_use_id);
      const parentId = identifier(message.parent_task_id);
      const label = displayText(message.description, 180);
      const agentType = displayText(message.subagent_type, 80);
      const ids = inputIds(message);
      const toolInput = toolUseId ? inputsByTool.get(toolUseId) : undefined;
      const parent = parentId ? agents.get(parentId) : undefined;
      const inheritedIds = toolInput?.ids ?? parent?.inputIds;
      const originating = ids.length ? ids : inheritedIds ?? turnInputIds;
      const inferred = !ids.length && (toolInput?.inferred ?? parent?.inferredInputIds ?? !inheritedIds);
      const at = new Date().toISOString();
      const agent: Agent = { id, ...(runId && { runId }), ...(toolUseId && { toolUseId }), ...(parentId && { parentId }),
        ...(label && { label }), ...(agentType && { agentType }),
        ...(originating.length && { inputIds: originating, ...(inferred && { inferredInputIds: true }) }),
        state: 'running', phase: 'waiting-model', phaseSince: at, lastActivityAt: at };
      agents.set(id, agent);
      await publishAgent(agent);
      return;
    }
    if (!existing || (runId && existing.runId && runId !== existing.runId)) return;
    if (message.subtype === 'task_progress' && existing.state === 'running') {
      const lastTool = displayText(message.last_tool_name, 80);
      const description = displayText(message.description, 180);
      const summary = displayText(message.summary, 600) ?? (description === existing.label ? undefined : description);
      await publishAgent(existing, {
        ...(lastTool && lastTool !== existing.lastTool && { lastTool, toolTarget: undefined, toolState: undefined }),
        ...(summary && { summary }),
        ...usageFields(message.usage?.tool_uses, message.usage?.duration_ms),
      });
    } else if (message.subtype === 'task_updated' || message.subtype === 'task_notification') {
      const patch = 'patch' in message && isRecord(message.patch) ? message.patch : undefined;
      const status = patch?.status ?? ('status' in message ? message.status : undefined);
      const state = typeof status === 'string' ? terminalAgentStates.get(status) : undefined;
      const summary = displayText(('summary' in message ? message.summary : undefined) ?? patch?.error, 600);
      const usage = 'usage' in message && isRecord(message.usage) ? message.usage : undefined;
      if (!state || (existing.state !== 'running' && existing.state !== state)) return;
      if (summary && message.subtype === 'task_notification') notificationSummaries.add(existing);
      await publishAgent(existing, {
        state, ...(summary && { summary }), ...usageFields(usage?.tool_uses, usage?.duration_ms),
      });
    }
  }

  async function finishTool(hook: ToolResult) {
    const { tool_name: name, tool_response: response } = hook;
    if (name === 'Agent' || name === 'Task') {
      if (!isRecord(response)) return;
      const id = identifier(response.agentId);
      const agent = id ? agents.get(id) : undefined;
      if (!agent || (agent.toolUseId && hook.tool_use_id !== agent.toolUseId) || response.status !== 'completed'
        || (agent.state !== 'running' && agent.state !== 'completed')) return;
      // The SDK's tool result can add tool metadata around the child's reply.
      const blocks = isList(response.content) ? response.content : [];
      const summary = !notificationSummaries.has(agent) && displayText(blocks
        .filter(textBlock)
        .map(block => block.text.replace(/^<tools-used-before-summary>[\s\S]*?<\/tools-used-before-summary>\s*/u, '').slice(0, 600))
        .join(' '), 600);
      await publishAgent(agent, {
        state: 'completed', ...(summary && { summary }), ...usageFields(response.totalToolUseCount, response.totalDurationMs),
      });
    } else if (!hook.agent_id) {
      const change = checklistChange(hook);
      if (!change) return;
      const toolInput = inputsByTool.get(hook.tool_use_id);
      const ids = toolInput?.ids ?? (hook.prompt_id !== undefined && submitted.has(hook.prompt_id) ? [hook.prompt_id] : turnInputIds);
      await emit({ type: 'checklist', ...change,
        ...(ids.length && { inputIds: ids, ...((!toolInput || toolInput.inferred) && { inferredInputIds: true }) }) });
    }
  }

  return { observe, finishTool, beginChildTool, settleChildTool, modelActivity };
}
