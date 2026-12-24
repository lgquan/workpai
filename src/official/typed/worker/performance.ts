type ActivityTime = { state: string; startedAt: string; updatedAt: string };
type RequestTime = {
  startedAt: string; finishedAt?: string; firstOutputAt?: string;
  usage?: { outputTokens?: number; complete?: boolean }; outputDurationMs?: number;
};

function elapsed(startedAt: string, finishedAt?: string) {
  if (finishedAt === undefined) return undefined;
  const duration = Date.parse(finishedAt) - Date.parse(startedAt);
  return Number.isFinite(duration) && duration >= 0 ? duration : undefined;
}

export function measuredWorkerToolTime(activities: readonly ActivityTime[] = []) {
  return activities.reduce((sum, activity) => ['completed', 'failed'].includes(activity.state)
    ? sum + (elapsed(activity.startedAt, activity.updatedAt) ?? 0) : sum, 0);
}

export function measuredWorkerPerformance(requests: Iterable<RequestTime>, toolMs: number) {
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
    if (request.usage?.complete === true && output !== undefined && Number.isSafeInteger(output) && output > 0
      && duration !== undefined && Number.isFinite(duration) && duration > 0) {
      stats.decodeTokens += output;
      stats.decodeMs += duration;
    }
  }
  return stats;
}
