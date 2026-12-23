import { appendPluginRecord } from '@deepseek-ai/dsh-session-store';
import { z } from 'zod';

const timingEvent = 'plugin:workpai-worker/trajectory-timing';
const timing = z.object({ startedAt: z.number(), firstOutputAt: z.number().optional(), finishedAt: z.number().optional() });
const records = z.record(z.string(), timing);

export const workerTrajectoryTimingProjection = {
  key: 'workPaiWorkerTrajectoryTiming',
  stateVersion: 1,
  stateSchema: records,
  init: () => ({}),
  apply(state, event) {
    if (event.type !== timingEvent) return state;
    const { seq, sample } = z.object({ seq: z.number().int().nonnegative(), sample: timing }).parse(event.data);
    return { ...state, [seq]: sample };
  },
  wire: { viewSchema: records, view: state => state, summary: false },
};

export function recordTrajectoryTiming(session, event, started, finished, firstOutput) {
  const startedAt = Date.parse(started);
  if (!Number.isFinite(startedAt)) return;
  const finishedAt = Date.parse(finished);
  const firstOutputAt = Date.parse(firstOutput);
  appendPluginRecord(session, timingEvent, { seq: event.seq, sample: {
    startedAt,
    ...(finishedAt >= startedAt && { finishedAt }),
    ...(firstOutputAt >= startedAt && firstOutputAt <= finishedAt && { firstOutputAt }),
  } });
}
