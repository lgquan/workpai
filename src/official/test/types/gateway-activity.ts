import type { ModelActivityEvent } from '../../typed/worker/execution-status.js';
import {
  beginGatewayActivity, type GatewayActivity, type GatewayRequestSample, type GatewayUsageReceipt,
} from '../../typed/worker/gateway-activity.js';
import type { WorkerUsage } from '../../typed/worker/usage.js';

const events: ModelActivityEvent[] = [];
const requests: GatewayRequestSample[] = [];
const receipts: GatewayUsageReceipt[] = [];
const activity: GatewayActivity | undefined = beginGatewayActivity({
  onModelActivity(event) { events.push(event); },
  onRequest(sample) { requests.push(sample); },
  onReceipt(receipt) { receipts.push(receipt); },
  body: { messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-1' }] }] },
  upstreamBody: { messages: [] },
});
activity?.retry();
activity?.headers(200);
activity?.stopReason('end_turn');
activity?.failure(new Error('closed'), true);
activity?.assistant('assistant:1');
activity?.toolCall({ type: 'tool_use', id: 'tool-1' });
activity?.output(1, 'reasoning');
activity?.report({ inputTokens: 10, outputTokens: 3 }, true);
activity?.end(200);
const partial: WorkerUsage = { inputTokens: 10, complete: false };
void [events, requests, receipts, partial];

// @ts-expect-error Activity output kinds are a closed set.
activity?.output(2, 'thinking');
// @ts-expect-error Usage counters must be numbers.
activity?.report({ inputTokens: '10' }, true);
// @ts-expect-error A gateway request report needs its completion timestamp.
requests.push({ requestId: 'r', startedAt: 'now', usage: { complete: true } });
// @ts-expect-error Receipts carry numeric epoch time.
receipts.push({ requestId: 'r', startedAt: 'now', success: true });
