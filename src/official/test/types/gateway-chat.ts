import {
  chatUsage, providerReportedPrice, type ReportedProviderPrice, type WorkerChatUsage,
} from '../../typed/worker/gateway-chat.js';

declare const untrustedUsage: unknown;
const usage: WorkerChatUsage = chatUsage(untrustedUsage);
const inputTokens: number | undefined = usage.inputTokens;
const reportedPrice: ReportedProviderPrice | undefined = providerReportedPrice(untrustedUsage, { cost_usd: '0.004' });
const amount: number | undefined = reportedPrice?.amount;
void [inputTokens, amount];

// @ts-expect-error Provider counters are normalized to numbers before they leave the adapter.
const invalidUsage: WorkerChatUsage = { inputTokens: '128' };
// @ts-expect-error A reported price always has a numeric amount.
const invalidPrice: ReportedProviderPrice = { amount: '0.004' };
void [invalidUsage, invalidPrice];
