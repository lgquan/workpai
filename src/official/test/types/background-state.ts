import type { BackgroundEvent } from '../../typed/worker/claude-background.js';
import type { LocalServiceEvent } from '../../typed/worker/claude-services.js';
import {
  interruptBackground, recordBackground, type BackgroundDraft, type BackgroundOwner, type BackgroundTask,
} from '../../typed/worker/background-state.js';

type Owner = BackgroundOwner & { id: string; conversationId: string };
const owner: Owner = { id: 'run', status: 'running', conversationId: 'main' };
const draft: BackgroundDraft<Owner> = { tasks: new Map([[owner.id, owner]]) };
const service: LocalServiceEvent = {
  type: 'background', taskType: 'local_service', taskId: 'server', runId: owner.id,
  status: 'ready', description: '127.0.0.1:8080',
};
const event: Extract<BackgroundEvent, { type: 'background' }> = {
  type: 'background', taskType: 'local_agent', taskId: 'child', runId: 'attempt',
  parentTaskId: 'parent', toolUseId: 'tool', status: 'running',
};
const result = recordBackground(draft, owner.id, event);
const conversation: string | undefined = result?.conversationId;
const row: BackgroundTask | undefined = recordBackground(draft, owner.id, service)?.backgroundTasks?.[0];
const runs: string[] | undefined = draft.activeServiceRuns;
interruptBackground(owner, 'end', true);
void [conversation, row, runs];

// @ts-expect-error Only local services can become ready.
recordBackground(draft, owner.id, { ...event, status: 'ready' });
// @ts-expect-error A task ID without a run ID cannot identify a background attempt.
recordBackground(draft, owner.id, { type: 'background', taskType: 'mcp_task', taskId: 'child', status: 'running' });
// @ts-expect-error Watchdog activity carries no task state.
recordBackground(draft, owner.id, { type: 'watchdog-activity' });
// @ts-expect-error A service cannot report a generic SDK completion.
recordBackground(draft, owner.id, { ...service, status: 'completed' });
// @ts-expect-error The shutdown timestamp is persisted as text.
interruptBackground(owner, Date.now());
// @ts-expect-error Including ready services requires an explicit boolean flag.
interruptBackground(owner, 'end', 'all');
