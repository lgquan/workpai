import type {
  PostToolUseHookInput, Query, SDKMessage, SDKResultError, SDKResultSuccess, SDKTaskStartedMessage,
} from '@anthropic-ai/claude-agent-sdk';
import {
  createClaudeBackground, type BackgroundEvent, type BackgroundRun,
} from '../../typed/worker/claude-background.js';

declare const query: Query;
declare const message: SDKMessage;
declare const result: SDKResultSuccess | SDKResultError;
declare const run: BackgroundRun;
declare const completedTool: PostToolUseHookInput;
const events: BackgroundEvent[] = [];
const background = createClaudeBackground(event => { events.push(event); });
background.observe(message);
background.result(result);
background.finishTool({ tool_name: 'Bash', tool_use_id: 'call', tool_response: {} });
background.finishTool(completedTool);
background.stop(run);
background.close(run);
async function collect() {
  for await (const item of background.messages(query)) {
    const current: SDKMessage = item;
    void current;
  }
}
void collect();

const started = {
  type: 'system',
  subtype: 'task_started',
  task_id: 'task',
  run_id: 'run',
  task_type: 'local_agent',
  description: 'work',
  uuid: '00000000-0000-0000-0000-000000000000',
  session_id: 'session',
} satisfies SDKTaskStartedMessage;
void background.observe(started);

// @ts-expect-error A background event cannot claim an unsupported task type.
events.push({ type: 'background', taskId: 'task', runId: 'run', taskType: 'remote_agent', status: 'running' });
// @ts-expect-error A terminal result must retain the SDK result shape.
background.result({ type: 'result', subtype: 'success', result: 'done' });
// @ts-expect-error Tool callbacks require the SDK's tool name, id and response shape.
background.finishTool({ tool_name: 'Bash', tool_response: {} });
// @ts-expect-error The background stream must expose Query.stopTask for cancellation.
background.stop({ [Symbol.asyncIterator]: async function* () { yield message; } });
