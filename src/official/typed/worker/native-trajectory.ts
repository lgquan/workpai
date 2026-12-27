import type { PluginRecord, Session, SessionEvent } from '@deepseek-ai/dsh-session';
import type { ProjectionDefinition, SessionProjectionSummaryExcluded } from '@deepseek-ai/dsh-session-projection';
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store';
import { z } from 'zod';

const timingEvent = 'plugin:workpai-worker/trajectory-timing';
const timing = z.object({ startedAt: z.number(), firstOutputAt: z.number().optional(), finishedAt: z.number().optional() });
const timingRecord = z.object({ seq: z.number().int().nonnegative(), sample: timing });
const records = z.record(z.string(), timing);
type Timings = z.infer<typeof records>;

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    [timingEvent]: z.infer<typeof timingRecord>;
  }
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    workPaiWorkerTrajectoryTiming: SessionProjectionSummaryExcluded<Timings>;
  }
}

export const workerTrajectoryTimingProjection = {
  key: 'workPaiWorkerTrajectoryTiming',
  stateVersion: 1,
  stateSchema: records,
  init: () => ({}),
  // Plugin records are outside SessionEventMap. Restored payloads remain unknown until parsed.
  apply(state, event: SessionEvent | PluginRecord) {
    if (event.type !== timingEvent) return state;
    const { seq, sample } = timingRecord.parse(event.data);
    return { ...state, [seq]: sample };
  },
  wire: { viewSchema: records, view: state => state, summary: false },
} satisfies ProjectionDefinition<'workPaiWorkerTrajectoryTiming', Timings>;

export function recordTrajectoryTiming(
  session: Session, event: SessionEvent<'assistant/message' | 'compaction/start'>, started?: string, finished?: string, firstOutput?: string,
) {
  const startedAt = Date.parse(started ?? '');
  if (!Number.isFinite(startedAt)) return;
  const finishedAt = Date.parse(finished ?? '');
  const firstOutputAt = Date.parse(firstOutput ?? '');
  appendPluginRecord(session, timingEvent, { seq: event.seq, sample: {
    startedAt,
    ...(finishedAt >= startedAt && { finishedAt }),
    ...(firstOutputAt >= startedAt && firstOutputAt <= finishedAt && { firstOutputAt }),
  } });
}
