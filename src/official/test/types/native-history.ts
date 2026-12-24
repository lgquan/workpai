import type { AssistantStreamFrame } from '@deepseek-ai/dsh-agent';
import type { Session } from '@deepseek-ai/dsh-session';
import { createNativeWorkerHistory, omitPresentedFileChanges, type NativeHistorySnapshot } from '../../typed/worker/native-history.js';
import type { WorkerHistoryRow } from '../../typed/worker/worker-history.js';

declare const session: Session;
declare const entries: readonly WorkerHistoryRow[];
declare const snapshot: NativeHistorySnapshot;
const frames: AssistantStreamFrame[] = [];
declare const speech: Pick<Parameters<typeof createNativeWorkerHistory>[1], 'SpeechTagParser' | 'parseSpeechTags'>;
const history = createNativeWorkerHistory({
  session, model: () => ({ provider: 'fixture', model: 'selected' }),
  publishAssistantStream: frame => frames.push(frame),
  initialTurn: 3, initialUsageStep: 1, initialUsage: { inputTokens: 15, outputTokens: 6 }, projectQueue: true,
}, {
  ...speech, displayToolName: name => name,
  appendFileChanges(target, turn, changes) {
    if (changes?.summary.total) target.append('workspace/changes', { turn });
  },
});
history.sync({ entries: [], session: null });
history.sync({ entries, task: { status: 'running' }, activeRequests: [{ assistantId: 'a', startedAt: 'now' }] });
history.sync({ entries: [{ type: 'assistant', at: 'now', id: 'a', reasoning: 'partial', reasoningPartial: true }],
  session: { status: 'starting' } });
history.sync({ ...snapshot, turnMetrics: [{ inputIds: ['input'], presentedFiles: [{ path: 'result.md' }] }] });
const reply: string | undefined = history.turnForTask('task')?.reply?.messageId;
const anchor: number | undefined = history.turnForMessage('a')?.turn;
void [reply, anchor];
omitPresentedFileChanges(undefined, [{ path: 'output.md' }]);
// @ts-expect-error The history needs a DSH session, not its ID.
createNativeWorkerHistory({ session: 'id' }, { ...speech, displayToolName: name => name, appendFileChanges() {} });
// @ts-expect-error The event stream needs a revision assigned by the history.
frames.push({ type: 'start', attemptId: frames[0].attemptId, turn: 1, step: 1 });
// @ts-expect-error Each incremental snapshot must identify its new or replayed rows.
history.sync({ task: { status: 'running' } });
// @ts-expect-error Background service status cannot close a Worker turn.
history.sync({ entries, task: { status: 'ready' } });
// @ts-expect-error An assistant model must provide its provider as well as its name.
history.sync({ entries: [{ type: 'assistant', id: 'a', at: 'now', model: { model: 'name' } }] });
// @ts-expect-error A legacy tool screenshot needs an image attachment, not a local path.
history.sync({ entries: [{ type: 'tool', id: 't', at: 'now', tool: 'Read', state: 'completed', resultImage: 'shot.png' }] });
// @ts-expect-error A metric without input IDs cannot claim a turn.
history.sync({ entries, turnMetrics: [{ assistantId: 'a' }] });
// @ts-expect-error A deliverable needs a file path.
omitPresentedFileChanges(undefined, [{ description: 'output' }]);
// @ts-expect-error A reply anchor is absent until the task has been admitted and settled.
const missing: string = history.turnForTask('missing')?.reply?.messageId;
void missing;
history.close();
