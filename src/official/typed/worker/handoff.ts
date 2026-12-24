import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';

export const handoffServerName = 'workpai_handoff';
const handoffName = 'submit';
export const handoffToolName = `mcp__${handoffServerName}__${handoffName}`;

const line = (max: number) => z.string().trim().min(1).max(max).refine(value => !/[\p{Cc}\p{Cf}]/u.test(value));
const reference = line(400).refine(value => {
  const url = URL.parse(value);
  if (url) return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password;
  return !value.startsWith('/') && !/[:\\?#*<>|"]/u.test(value)
    && value.split('/').every(part => part && part !== '.' && part !== '..' && !/[. ]$/u.test(part));
});
const evidenceFields = {
  verification: z.array(z.strictObject({
    check: line(160), outcome: z.enum(['passed', 'failed', 'not_run']), evidence: line(180).optional(),
  })).max(4).optional().describe('Checks actually performed and relevant checks that were not run.'),
  artifacts: z.array(z.strictObject({
    label: line(100), ref: reference,
  })).max(4).optional().describe('Relevant workspace-relative paths using / or HTTP(S) source links.'),
};

export const handoffGuidance = [
  'For the initial delegated assignment, write the user-facing delivery once as your final reply. This same reply is posted under your name in the group.',
  'When a deliverable is saved as an artifact, give its location and key takeaway in your reply.',
  `When relevant, use ${handoffToolName} once to record verification or artifact references for later reviews. Skip it when there is no evidence to record.`,
].join(' ');

export function bindHandoff(maxProjectCriteria: number) {
  const projectReviewField = {
    projectReview: z.strictObject({
      outcome: z.enum(['passed', 'rework', 'blocked']),
      evidence: line(600),
      criteria: z.array(z.strictObject({
        id: z.string().regex(/^v[1-9]\d*-([1-9]\d*)$/u).max(30),
        outcome: z.enum(['passed', 'failed', 'not_run']),
        evidence: line(600).optional(),
      })).max(maxProjectCriteria).optional(),
    }).optional().describe('Overall decision on the approved project acceptance criteria, with the basis for that decision.'),
  };
  const projectPlanField = {
    projectPlan: z.strictObject({
      summary: z.string().trim().min(1).max(6000),
      criteria: z.array(line(4000)).min(1).max(maxProjectCriteria)
        .refine(items => new Set(items).size === items.length && items.join('\n').length <= 4000),
    }).optional().describe('Draft project scope and implementation plan, with one independently verifiable acceptance condition per item.'),
  };
  const input = z.strictObject({
    ...evidenceFields, ...projectReviewField, ...projectPlanField,
    conclusion: line(600).optional(),
    remaining: line(400).optional().describe('Unfinished work or a blocker, when applicable.'),
    question: line(400).optional().describe('One concrete decision that the user needs to make, if applicable.'),
  });

  type WorkerHandoff = z.infer<typeof input>;
  function parseWorkerHandoff(value: unknown): WorkerHandoff | undefined {
    const parsed = input.safeParse(value);
    if (!parsed.success) return undefined;
    const { conclusion, verification, artifacts, projectReview, projectPlan } = parsed.data;
    if (conclusion || verification?.length || artifacts?.length || projectReview || projectPlan) return parsed.data;
  }

  function createHandoffServer(
    submit: (value: WorkerHandoff) => boolean,
    { projectReview = false, projectPlanning = false }: { projectReview?: boolean; projectPlanning?: boolean } = {},
  ) {
    return createSdkMcpServer({
      name: handoffServerName,
      alwaysLoad: true,
      tools: [tool(handoffName, projectPlanning ? 'Submit the draft plan and acceptance conditions for user confirmation.'
        : 'Record verification and artifact references for later review of the current assignment.',
        { ...evidenceFields, ...(projectReview && projectReviewField), ...(projectPlanning && projectPlanField) }, async value => {
          const handoff = parseWorkerHandoff(value);
          const accepted = handoff && (!projectPlanning || handoff.projectPlan) && submit(handoff);
          return accepted
            ? { content: [{ type: 'text', text: projectPlanning ? 'Draft recorded for this assignment.' : 'Evidence recorded.' }] }
            : { isError: true, content: [{ type: 'text', text: 'Handoff unavailable or invalid for this assignment.' }] };
        }, { annotations: { idempotentHint: true, openWorldHint: false } })],
    });
  }

  return { createHandoffServer, parseWorkerHandoff };
}
