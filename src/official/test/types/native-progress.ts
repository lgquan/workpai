import type { PluginRecord, Session, SessionEvent } from '@deepseek-ai/dsh-session';
import type { SessionProjectionRegistry, SessionProjectionSummaryValues } from '@deepseek-ai/dsh-session-projection';
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store';
import type { TodoItem } from '@deepseek-ai/dsh-tool-todo';
import { workerSubagentEvent, workerSubagentProjection, workerTodoProjection,
  type NativeSubagentProgress } from '../../typed/worker/native-progress.js';
import type { WorkerHistoryRow } from '../../typed/worker/worker-history.js';

declare const session: Session;
declare const projections: SessionProjectionRegistry;
declare const summary: SessionProjectionSummaryValues;
declare const record: PluginRecord;
declare const write: SessionEvent<'todo/write'>;
declare const row: Extract<WorkerHistoryRow, { type: 'subagent' }>;

projections.register(workerSubagentProjection);
projections.register(workerTodoProjection);
const progress: NativeSubagentProgress = { state: row.state, phase: row.phase, at: row.at, parentLabel: 'Review' };
appendPluginRecord(session, workerSubagentEvent, { callId: row.id, progress });
appendPluginRecord(session, workerSubagentEvent, { callId: row.id, progress: null });
const agents = workerSubagentProjection.apply(workerSubagentProjection.init(), record);
const visible: NativeSubagentProgress = workerSubagentProjection.wire.view(agents)[row.id];
const todos: TodoItem[] | null = workerTodoProjection.apply(workerTodoProjection.init(), write);
void [visible, todos];

// @ts-expect-error Subagent progress belongs to the opened session only.
void summary.workPaiWorkerSubagents;
// @ts-expect-error The todo dock is excluded from session summaries.
void summary.todos;
// @ts-expect-error A plugin record must identify the target tool call.
appendPluginRecord(session, workerSubagentEvent, { progress });
// @ts-expect-error An arbitrary string cannot name a child phase.
appendPluginRecord(session, workerSubagentEvent, { callId: 'a', progress: { ...progress, phase: 'queued' } });
// @ts-expect-error A stored event needs a timestamp even if the child is still running.
appendPluginRecord(session, workerSubagentEvent, { callId: 'a', progress: { state: 'running' } });
// @ts-expect-error Native todo statuses exclude Worker deletion operations.
workerTodoProjection.wire.view([{ content: 'old', status: 'deleted' }]);
