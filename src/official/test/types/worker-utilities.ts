import type { McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk';
import { createClockServer, readClock, type HostTime } from '../../typed/worker/clock.js';
import { bindHandoff } from '../../typed/worker/handoff.js';

const clock: McpSdkServerConfigWithInstance = createClockServer();
const now: HostTime = readClock();
const { createHandoffServer, parseWorkerHandoff } = bindHandoff(12);
declare const payload: unknown;
const handoff = parseWorkerHandoff(payload);
const plan: McpSdkServerConfigWithInstance = createHandoffServer(value =>
  Boolean(value.projectPlan?.criteria.length), { projectPlanning: true });
const outcome: 'passed' | 'failed' | 'not_run' | undefined = handoff?.verification?.[0]?.outcome;
void [clock, now, plan, outcome];

// @ts-expect-error UTC time is an ISO string.
const timestamp: number = now.utc;
// @ts-expect-error The project coordinator supplies a numeric maximum.
bindHandoff('12');
// @ts-expect-error Rejected input has no handoff payload.
void handoff.artifacts;
// @ts-expect-error Host acceptance is a synchronous decision.
createHandoffServer(async () => true);
// @ts-expect-error Review mode is an explicit boolean.
createHandoffServer(() => true, { projectReview: 'auto' });
