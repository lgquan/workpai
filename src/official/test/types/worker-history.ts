import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment';
import type { HistorySource } from '../../typed/worker/history-save.js';
import {
  completedReplies, inheritedRowId, planMarkdown, projectMemoryHistory, readWorkerEntries, snapshotHistory,
  type TranscriptRow, type WorkerHistoryOptions, type WorkerHistoryRecord, type WorkerHistoryRow, type WorkerMessageRow,
} from '../../typed/worker/worker-history.js';
import { projectWorkerId } from '../../typed/worker/worker-session.js';

declare const image: ImageAttachmentRef;
const task: WorkerHistoryRecord = {
  id: 'request', workerId: projectWorkerId, origin: 'direct', prompt: 'question', sessionId: 'native',
  createdAt: 'start', updatedAt: 'end', status: 'completed',
  chatInputs: [{ id: 'request', at: 'start', text: 'question', state: 'accepted' }],
  activity: [{ id: 'read', tool: 'Read', startedAt: 'start', updatedAt: 'end', state: 'completed', resultImage: image }],
  turnMetrics: [{ inputIds: ['request'], assistantId: 'assistant:a:native', outcome: 'completed', replyImages: [image] }],
  gatewayReasoning: [{ sessionId: 'native', rows: [{ id: 'assistant:a', at: 'start', reasoning: 'thinking' }] }],
};

const options: WorkerHistoryOptions<Map<string, readonly TranscriptRow[]>> = {
  configDir: 'config', workspace: 'work', transcriptCache: new Map(),
  compactRecovery: { sessionId: 'native', attemptCreatedAt: 'start', updatedAt: 'end' },
  async readTranscript({ sessionId, onManualCompact, onAutoCompact, cache }) {
    if (onManualCompact) onManualCompact({ at: 'end', usedTokens: 4 });
    onAutoCompact?.({ id: 'boundary', at: 'start', finishedAt: 'end' });
    return cache?.get(sessionId) ?? [
      { type: 'user', id: 'user:request', at: 'start', text: 'question' },
      { type: 'assistant', id: 'assistant:a', at: 'start', reasoning: 'thinking' },
      { type: 'tool', id: 'tool:read', at: 'start', tool: 'Read', state: 'interrupted' },
    ];
  },
};
const chat: WorkerHistoryRow[] = await readWorkerEntries([task], options);
for (const row of chat) {
  switch (row.type) {
    case 'user': void row.turnOutcome?.status; break;
    case 'assistant': void row.reasoningPartial; break;
    case 'tool': void [row.toolUseId, row.questionStatus, row.planMarkdown, row.resultImages]; break;
    case 'command': void row.finishedAt; break;
    case 'compaction':
      void row.finishedAt;
      // @ts-expect-error Compaction progress carries no summary or model output.
      void row.text;
      break;
    case 'resume':
      // @ts-expect-error A continuation hides the SDK's internal prompt.
      void row.text;
      break;
    case 'subagent': void row.agentId; break;
    case 'checklist': void row.items[0].content; break;
    default: row satisfies never;
  }
}
const memory = await readWorkerEntries([task], { ...options, view: 'memory' });
const result = projectMemoryHistory([task], memory);
const text: string = result.turns[0].entries[0].text;
const branch = await readWorkerEntries([task], { ...options, view: 'branch' });
const snapshot = snapshotHistory([], branch, 'assistant:a:native');
const id: string = inheritedRowId(snapshot[0], 0);
const source: WorkerMessageRow[] = await readWorkerEntries([task], { ...options, view: 'source' });
const read: HistorySource['read'] = () => completedReplies([task], source, snapshot);
void [planMarkdown(text), id, read];

// @ts-expect-error Chat can include tools and commands, which are not memory messages.
projectMemoryHistory([task], chat);
// @ts-expect-error A reasoning-only assistant row cannot enter a branch without text.
snapshotHistory([], [{ type: 'assistant', id: 'a', at: 'start', reasoning: 'thinking' }]);
// @ts-expect-error Snapshots exclude internal reasoning and live state.
void snapshot[0].reasoning;
// @ts-expect-error A command is reconstructed by the host, never supplied by native transcript rows.
const command: TranscriptRow = { type: 'command', name: 'compact', id: 'compact', at: 'start', status: 'completed' };
// @ts-expect-error The tool state is distinct from the user input receipt state.
const tool: WorkerHistoryRow = { type: 'tool', id: 't', at: 'start', tool: 'Read', state: 'accepted' };
// @ts-expect-error Answered questions must include the recorded answers.
task.userQuestions = [{ toolUseId: 'ask', questions: [], status: 'answered' }];
// @ts-expect-error A turn cannot be linked to a numeric input ID.
task.turnMetrics = [{ inputIds: [12], outcome: 'completed' }];
// @ts-expect-error Accepted views are chat, memory, branch and source.
void readWorkerEntries([task], { ...options, view: 'raw' });
// @ts-expect-error Plan markdown comes from text, never a tool result object.
planMarkdown({ text: 'title' });
