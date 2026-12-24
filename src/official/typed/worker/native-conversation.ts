import type { PluginRecord, Session, SessionEvent } from '@deepseek-ai/dsh-session';
import type { ProjectionDefinition, SessionProjectionSummaryExcluded } from '@deepseek-ai/dsh-session-projection';
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store';
import { z } from 'zod';

const resumeEvent = 'plugin:workpai/project-resume';
const resumeSchema = z.string().nullable();
const resumeRecord = z.object({ taskId: resumeSchema });
const taskEvent = 'plugin:workpai-worker/task';

interface ProjectTask {
  id: string;
  title: string;
  prompt: string;
  projectWorker?: boolean;
}

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    [resumeEvent]: z.infer<typeof resumeRecord>;
    [taskEvent]: ProjectTask & {
      taskId: string;
      workerName: string;
      turn: number;
      anchorSeq?: number;
      projectWorker: true;
      direct: true;
    };
  }
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    workPaiProjectResume: SessionProjectionSummaryExcluded<string> | null;
  }
}

export const projectResumeProjection = {
  key: 'workPaiProjectResume', stateVersion: 1, stateSchema: resumeSchema, init: () => null,
  apply: (state, event: SessionEvent | PluginRecord) =>
    event.type === resumeEvent ? resumeRecord.parse(event.data).taskId : state,
  wire: { viewSchema: resumeSchema, view: state => state, summary: false },
} satisfies ProjectionDefinition<'workPaiProjectResume', string | null>;

export function syncProjectResume(view: { session: Session; resumeTaskId?: string }, resumeTaskId?: string) {
  if (resumeTaskId === view.resumeTaskId) return;
  view.resumeTaskId = resumeTaskId;
  appendPluginRecord(view.session, resumeEvent, { taskId: resumeTaskId ?? null });
}

interface TaskView {
  session: Session;
  publishedTasks: Set<string>;
  history: { turnForTask(id: string): { turn: number } | undefined };
}

export function syncProjectTasks(view: TaskView, tasks: readonly ProjectTask[], workerName: string) {
  const newTasks = tasks.filter(task => task.projectWorker && !view.publishedTasks.has(task.id));
  if (!newTasks.length) return;
  const turnEndSequences = new Map(view.session.snapshotEvents()
    .filter(event => event.type === 'turn/end').map(event => [event.data.turn, event.seq]));
  for (const task of newTasks) {
    const anchor = view.history.turnForTask(task.id);
    if (!anchor) continue;
    const turnEndSeq = turnEndSequences.get(anchor.turn);
    appendPluginRecord(view.session, taskEvent, {
      id: task.id, taskId: task.id, workerName, title: task.title, prompt: task.prompt,
      turn: anchor.turn, ...(turnEndSeq !== undefined && Number.isFinite(turnEndSeq) && { anchorSeq: turnEndSeq + 0.2 }),
      projectWorker: true, direct: true,
    });
    view.publishedTasks.add(task.id);
  }
}
