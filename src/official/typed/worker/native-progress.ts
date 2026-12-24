import type { PluginRecord, SessionEvent } from '@deepseek-ai/dsh-session';
import type { ProjectionDefinition, SessionProjectionSummaryExcluded } from '@deepseek-ai/dsh-session-projection';
import type { TodoItem } from '@deepseek-ai/dsh-tool-todo';
import { z } from 'zod';
import { workerSubagentPhases } from './worker-progress.js';

export const workerSubagentEvent = 'plugin:workpai-worker/subagent-progress';
export const workerSubagentKey = 'workPaiWorkerSubagents';
export const workerSubagentTool = 'subagent_workpai';

const progressSchema = z.object({
  state: z.enum(['running', 'completed', 'failed', 'interrupted']),
  label: z.string().optional(),
  agentType: z.string().optional(),
  parentLabel: z.string().optional(),
  lastTool: z.string().optional(),
  toolCount: z.number().int().nonnegative().optional(),
  durationMs: z.number().nonnegative().optional(),
  phase: z.enum(workerSubagentPhases).optional(),
  phaseSince: z.string().optional(),
  lastActivityAt: z.string().optional(),
  activeTool: z.string().optional(),
  toolTarget: z.string().optional(),
  toolState: z.enum(['running', 'completed', 'failed', 'interrupted']).optional(),
  retryAttempt: z.number().int().nonnegative().optional(),
  retryLimit: z.number().int().nonnegative().optional(),
  summary: z.string().optional(),
  at: z.string(),
  finishedAt: z.string().optional(),
});
const updateSchema = z.object({ callId: z.string(), progress: progressSchema.nullable() });
const stateSchema = z.record(z.string(), progressSchema);

export type NativeSubagentProgress = z.infer<typeof progressSchema>;
type SubagentState = z.infer<typeof stateSchema>;

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    [workerSubagentEvent]: z.infer<typeof updateSchema>;
  }
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    [workerSubagentKey]: SessionProjectionSummaryExcluded<SubagentState>;
  }
}

export const workerSubagentProjection = {
  key: workerSubagentKey,
  stateVersion: 2,
  stateSchema,
  init: () => ({}),
  apply(state, event: SessionEvent | PluginRecord) {
    if (event.type !== workerSubagentEvent) return state;
    const { callId, progress } = updateSchema.parse(event.data);
    const next = { ...state };
    if (progress) next[callId] = progress;
    else delete next[callId];
    return next;
  },
  wire: { viewSchema: stateSchema, view: state => state, summary: false },
} satisfies ProjectionDefinition<typeof workerSubagentKey, SubagentState>;

const todosSchema = z.array(z.object({
  content: z.string(), status: z.enum(['pending', 'in_progress', 'completed']),
})).nullable();

// The desktop profile has no native todo Tool preset, so install its projection for the stock dock.
export const workerTodoProjection = {
  key: 'todos',
  stateVersion: 2,
  stateSchema: todosSchema,
  init: () => null,
  apply(state, event: SessionEvent | PluginRecord) {
    if (event.type === 'todo/write') return todosSchema.parse(event.data.todos);
    if (event.type === 'turn/start') return null;
    return state;
  },
  wire: { viewSchema: todosSchema, view: state => state, summary: false },
} satisfies ProjectionDefinition<'todos', TodoItem[] | null>;
