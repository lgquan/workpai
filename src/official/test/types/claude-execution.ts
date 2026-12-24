import type { Query, SDKMessage, SDKResultSuccess } from '@anthropic-ai/claude-agent-sdk';
import { createClaudeExecution, type ClaudeExecutionOptions } from '../../typed/worker/claude-execution.js';

declare const query: Query;
declare const messages: AsyncIterable<SDKMessage>;
const options: ClaudeExecutionOptions = {
  signal: new AbortController().signal, projectWorker: true, manualCompact: false,
  nativeSkills: [{ name: 'example' }], submitted: new Set(['input']), assistantIds: new Set<string>(),
  progress: { async observe(message) { void message.type; } },
  isClaudeNoResponseMarker: () => false,
  async settle(complete) { const ready: boolean = complete; void ready; },
  onEvent(event) {
    if (event.type === 'usage') {
      const tokens: number | undefined = event.contextUsage?.usedTokens;
      void tokens;
      // @ts-expect-error A failed or intermediate result may lack a context sample.
      event.contextUsage.usedTokens;
    }
  },
};
const execution = createClaudeExecution(options);
const finished: boolean = await execution.consume(query);
const usage: SDKResultSuccess['usage'] = execution.outcome().usage;
void [finished, usage];

// @ts-expect-error A background run must allow the SDK task to be stopped.
void execution.consume(messages);
// @ts-expect-error Context usage is keyed by assistant message ID.
createClaudeExecution({ ...options, requestContexts: new Map([[1, { usedTokens: 12 }]]) });
// @ts-expect-error Delivery must settle asynchronously before the transcript is closed.
createClaudeExecution({ ...options, settle: () => {} });
// @ts-expect-error Only the proposed Markdown text can be returned with a completed reply.
execution.outcome({ markdown: 'plan' });
