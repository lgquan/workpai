import type { PluginRecord, Session, SessionEvent } from '@deepseek-ai/dsh-session';
import type { ProjectionDefinition, SessionProjectionSummaryExcluded } from '@deepseek-ai/dsh-session-projection';
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store';
import { z } from 'zod';

export const workerContextEvent = 'plugin:workpai-worker/context-usage';
export const workerPerformanceEvent = 'plugin:workpai-worker/session-performance';
export const workerPerformanceKey = 'workPaiWorkerPerformance';

export const workerContextSample = z.object({
  usedTokens: z.number().int().nonnegative(),
  contextWindow: z.number().int().positive(),
  breakdown: z.object({
    systemTokens: z.number().int().nonnegative(),
    toolsTokens: z.number().int().nonnegative(),
    messageTokens: z.number().int().nonnegative(),
  }).strict().optional(),
}).strict();
const contextState = workerContextSample.nullable();
const contextRecord = z.object({ sample: contextState });
export type ContextSample = z.infer<typeof workerContextSample>;

const performanceSample = z.object({
  llmMs: z.number().nonnegative(),
  toolMs: z.number().nonnegative(),
  ttftMs: z.number().nonnegative(),
  ttftSteps: z.number().int().nonnegative(),
  decodeMs: z.number().nonnegative(),
  decodeTokens: z.number().int().nonnegative(),
});
const performanceState = performanceSample.nullable();
type PerformanceSample = z.infer<typeof performanceSample>;

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    [workerContextEvent]: z.infer<typeof contextRecord>;
    [workerPerformanceEvent]: PerformanceSample;
  }
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    workPaiWorkerContext: SessionProjectionSummaryExcluded<ContextSample> | null;
    [workerPerformanceKey]: SessionProjectionSummaryExcluded<PerformanceSample> | null;
  }
}

export const workerContextProjection = {
  key: 'workPaiWorkerContext',
  stateVersion: 2,
  stateSchema: contextState,
  init: () => null,
  apply: (state, event: SessionEvent | PluginRecord) =>
    event.type === workerContextEvent ? contextRecord.parse(event.data).sample : state,
  wire: { viewSchema: contextState, view: state => state, summary: false },
} satisfies ProjectionDefinition<'workPaiWorkerContext', ContextSample | null>;

export const workerPerformanceProjection = {
  key: workerPerformanceKey,
  stateVersion: 2,
  stateSchema: performanceState,
  init: () => null,
  apply: (state, event: SessionEvent | PluginRecord) =>
    event.type === workerPerformanceEvent ? performanceSample.parse(event.data) : state,
  wire: { viewSchema: performanceState, view: state => state, summary: false },
} satisfies ProjectionDefinition<typeof workerPerformanceKey, PerformanceSample | null>;

interface MetricsView {
  session: Session;
  context?: ContextSample;
  performance?: PerformanceSample;
}

export function syncWorkerMetrics(view: MetricsView, snapshot: { contextUsage?: ContextSample; performance?: PerformanceSample }) {
  const context = snapshot.contextUsage;
  if (view.context?.usedTokens !== context?.usedTokens || view.context?.contextWindow !== context?.contextWindow
      || JSON.stringify(view.context?.breakdown) !== JSON.stringify(context?.breakdown)) {
    appendPluginRecord(view.session, workerContextEvent, { sample: context ?? null });
    view.context = context;
  }
  const performance = snapshot.performance;
  const previous: Readonly<Record<string, number>> | undefined = view.performance;
  if (performance && Object.entries(performance).some(([key, value]) => value !== previous?.[key])) {
    appendPluginRecord(view.session, workerPerformanceEvent, performance);
    view.performance = performance;
  }
}
