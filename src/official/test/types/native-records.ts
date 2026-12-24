import type { Session, SessionEvent } from '@deepseek-ai/dsh-session';
import type { SessionProjectionRegistry, SessionProjectionSummaryValues } from '@deepseek-ai/dsh-session-projection';
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store';
import { projectResumeProjection, syncProjectResume, syncProjectTasks } from '../../typed/worker/native-conversation.js';
import { syncWorkerMetrics, workerContextProjection, workerPerformanceProjection } from '../../typed/worker/native-metrics.js';
import { recordTrajectoryTiming, workerTrajectoryTimingProjection } from '../../typed/worker/native-trajectory.js';

declare const session: Session;
declare const projections: SessionProjectionRegistry;
declare const reply: SessionEvent<'assistant/message'>;
declare const summary: SessionProjectionSummaryValues;

projections.register(workerTrajectoryTimingProjection);
projections.register(projectResumeProjection);
projections.register(workerContextProjection);
projections.register(workerPerformanceProjection);
// @ts-expect-error Worker timing is visible only in an opened conversation.
summary.workPaiWorkerTrajectoryTiming;

const sample = { startedAt: 1, finishedAt: 2 };
appendPluginRecord(session, 'plugin:workpai-worker/trajectory-timing', { seq: reply.seq, sample });
// @ts-expect-error A misspelled event must not enter the plugin catalog.
appendPluginRecord(session, 'plugin:workpai-worker/trajectory-time', { seq: reply.seq, sample });
// @ts-expect-error The stored clock is epoch milliseconds, not a string.
appendPluginRecord(session, 'plugin:workpai-worker/trajectory-timing', { seq: 1, sample: { startedAt: '2026-12-01' } });
recordTrajectoryTiming(session, reply, '2026-12-01T10:00:00Z');
// @ts-expect-error Source clocks must be parsed from Worker timestamps before writing.
recordTrajectoryTiming(session, reply, 1);

syncProjectResume({ session }, 'task-a');
appendPluginRecord(session, 'plugin:workpai/project-resume', { taskId: null });
// @ts-expect-error Resumption is cleared by null and selected by a string ID.
appendPluginRecord(session, 'plugin:workpai/project-resume', { taskId: 1 });
const view = { session, history: { turnForTask: () => ({ turn: 1 }) }, publishedTasks: new Set<string>() };
const task = { id: 'a', prompt: 'Read', title: 'Review', projectWorker: true };
syncProjectTasks(view, [task], 'WorkPai Worker');
// @ts-expect-error Worker task cards must carry their original prompt.
syncProjectTasks(view, [{ id: 'a', title: 'Review', projectWorker: true }], 'WorkPai Worker');
// @ts-expect-error The task card record requires an anchor turn and a direct project task.
appendPluginRecord(session, 'plugin:workpai-worker/task', task);

const contextUsage = { usedTokens: 25, contextWindow: 100_000 };
const performance = { llmMs: 2000, toolMs: 0, ttftMs: 500, ttftSteps: 1, decodeMs: 1500, decodeTokens: 12 };
syncWorkerMetrics({ session }, { contextUsage, performance });
appendPluginRecord(session, 'plugin:workpai-worker/context-usage', { sample: null });
// @ts-expect-error The optional context breakdown must include all three categories when present.
syncWorkerMetrics({ session }, { contextUsage: { ...contextUsage, breakdown: { systemTokens: 5 } } });
// @ts-expect-error Performance counters cannot be strings.
appendPluginRecord(session, 'plugin:workpai-worker/session-performance', { ...performance, decodeTokens: '12' });
