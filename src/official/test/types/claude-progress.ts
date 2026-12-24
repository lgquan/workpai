import type { PostToolUseHookInput, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { createClaudeProgress, type ClaudeProgressEvent } from '../../typed/worker/claude-progress.js';
import type { ModelActivityEvent } from '../../typed/worker/execution-status.js';

declare const submitted: ReadonlySet<string>;
declare const frame: SDKMessage;
declare const hook: PostToolUseHookInput;
declare const activity: ModelActivityEvent;
declare const raw: unknown;

const events: ClaudeProgressEvent[] = [];
const progress = createClaudeProgress(submitted, async event => {
  events.push(event);
  const inputs: string[] | undefined = event.inputIds;
  if (event.type === 'subagent') {
    const timestamp: string = event.lastActivityAt;
    const state: 'running' | 'completed' | 'failed' | 'interrupted' = event.state;
    void [timestamp, state];
    // @ts-expect-error Subagent activity has no checklist operation.
    void event.operation;
  } else if (event.operation === 'snapshot') {
    const statuses: ('pending' | 'in_progress' | 'completed')[] = event.items.map(item => item.status);
    void statuses;
    // @ts-expect-error A snapshot cannot represent deleted items.
    event.items[0].status = 'deleted';
  } else if (event.operation === 'update') {
    const content: string | undefined = event.item.content;
    if (event.item.status === 'deleted') void event.item.id;
    void content;
  } else {
    const content: string = event.item.content;
    void content;
  }
  void inputs;
});

const observed: Promise<void> = progress.observe(frame);
const started = { id: 'read-1', tool: 'Read', target: 'notes.txt', agentId: 'child' };
void progress.beginChildTool(started);
void progress.settleChildTool({ ...started, state: 'completed' });
void progress.finishTool(hook);
void progress.finishTool({ tool_name: 'TaskUpdate', tool_use_id: 'change', tool_input: raw, tool_response: raw });
void progress.modelActivity(activity);
void observed;

// @ts-expect-error An unvalidated object cannot substitute for an SDK frame.
void progress.observe(raw);
// @ts-expect-error Every successful SDK tool hook carries its tool use ID.
void progress.finishTool({ tool_name: 'TaskList', tool_input: {}, tool_response: raw });
// @ts-expect-error A model tool call must carry its tool use ID.
void progress.modelActivity({ type: 'tool-call', requestId: 'one', at: 'now' });
// @ts-expect-error A running tool cannot be settled as running.
void progress.settleChildTool({ ...started, state: 'running' });
// @ts-expect-error Input IDs use SDK string identifiers.
createClaudeProgress(new Set([1]), () => {});
// @ts-expect-error Only updates can remove a checklist item.
events.push({ type: 'checklist', operation: 'create', item: { id: 'id', content: 'review', status: 'deleted' } });
