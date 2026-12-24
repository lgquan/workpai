import type { SDKAssistantMessage } from '@anthropic-ai/claude-agent-sdk';
import { mergeWorkerUsage, sdkTurnUsage, workerMessageId } from '../../typed/worker/usage.js';

declare const assistant: SDKAssistantMessage;
const id: string | undefined = workerMessageId(assistant.message.id);
const first = sdkTurnUsage(assistant.message.usage, true);
const partial = sdkTurnUsage({ input_tokens: 0, output_tokens_details: { thinking_tokens: 2 } }, false);
const complete: boolean = mergeWorkerUsage(first, partial).complete;
mergeWorkerUsage(undefined, { ...first, requests: 1 });
// @ts-expect-error An invalid ID may be discarded.
const requiredId: string = workerMessageId(id);
// @ts-expect-error SDK counts arrive in snake_case, before translation.
sdkTurnUsage({ inputTokens: 7 }, true);
// @ts-expect-error The gateway breakdown must contain numeric counts.
sdkTurnUsage({ output_tokens_details: { thinking_tokens: '2' } }, false);
// @ts-expect-error Worker totals cannot accept unconverted SDK counts.
mergeWorkerUsage(first, { output_tokens: 4 });
// @ts-expect-error Completion is a boolean, never a status string.
mergeWorkerUsage(undefined, { complete: 'done' });
