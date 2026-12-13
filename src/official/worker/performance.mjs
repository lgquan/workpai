import { z } from 'zod';

export const workerPerformanceEvent = 'plugin:workpai-worker/session-performance';
export const workerPerformanceKey = 'workPaiWorkerPerformance';

const sample = z.object({
  llmMs: z.number().nonnegative(),
  toolMs: z.number().nonnegative(),
  ttftMs: z.number().nonnegative(),
  ttftSteps: z.number().int().nonnegative(),
  decodeMs: z.number().nonnegative(),
  decodeTokens: z.number().int().nonnegative(),
});
const stateSchema = sample.nullable();

export const workerPerformanceProjection = {
  key: workerPerformanceKey,
  stateVersion: 2,
  stateSchema,
  init: () => null,
  apply: (state, event) => event.type === workerPerformanceEvent ? sample.parse(event.data) : state,
  wire: { viewSchema: stateSchema, view: state => state, summary: false },
};

function elapsed(startedAt, finishedAt) {
  const duration = Date.parse(finishedAt) - Date.parse(startedAt);
  return Number.isFinite(duration) && duration >= 0 ? duration : undefined;
}

export function measuredWorkerToolTime(activities = []) {
  return activities.reduce((sum, activity) => ['completed', 'failed'].includes(activity.state)
    ? sum + (elapsed(activity.startedAt, activity.updatedAt) ?? 0) : sum, 0);
}

export function measuredWorkerPerformance(requests, toolMs) {
  const stats = { llmMs: 0, toolMs, ttftMs: 0, ttftSteps: 0, decodeMs: 0, decodeTokens: 0 };
  for (const request of requests) {
    const requestTime = elapsed(request.startedAt, request.finishedAt);
    const firstToken = elapsed(request.startedAt, request.firstOutputAt);
    stats.llmMs += requestTime ?? 0;
    if (firstToken !== undefined && requestTime !== undefined && firstToken <= requestTime) {
      stats.ttftMs += firstToken;
      stats.ttftSteps += 1;
    }
    const output = request.usage?.outputTokens;
    const duration = request.outputDurationMs;
    if (request.usage?.complete === true && Number.isSafeInteger(output) && output > 0
      && Number.isFinite(duration) && duration > 0) {
      stats.decodeTokens += output;
      stats.decodeMs += duration;
    }
  }
  return stats;
}
