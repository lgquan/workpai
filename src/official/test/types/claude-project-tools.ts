import type { McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk';
import { bindProjectTools, createMemoryAgentTools, isProjectTool, type ProjectToolOptions } from '../../typed/worker/claude-project-tools.js';
import { jsonToolResult, toolError, toolSignal } from '../../typed/worker/claude-tool-result.js';

declare const schemas: Parameters<typeof bindProjectTools>[0];
declare const context: unknown;
const signal = toolSignal(context) ?? new AbortController().signal;
const createProjectTools = bindProjectTools(schemas);
const ledger: NonNullable<ProjectToolOptions['projectLedger']> = {
  read: input => input.overview,
  write(change) {
    if (change.action === 'createGroup') return { group: { id: 'g', name: change.name, revision: 'a' } };
    return { task: { id: 't', revision: 'b', planId: 'p', title: 'Test', status: 'pending' } };
  },
};
const project = createProjectTools({
  lookupKnowledge: ({ query, scope }) => ({ query, scope }),
  readKnowledge: ({ action }) => action,
  manageKnowledge: ({ name }) => name,
  projectLedger: ledger,
  lookupMemory: input => input.source ? { original: null } : { decisions: [], messages: [] },
});
if (ledger.write) {
  void ledger.write({ action: 'createTask', fields: { title: 'Review' }, evidence: [] });
  // @ts-expect-error Revising a task plan needs the reason for changing it.
  void ledger.write({ action: 'revisePlan', taskId: 't', planId: 'p', expectedRevision: '1', fields: { title: 'Review' }, evidence: [] });
}
const readOnly = createProjectTools({ projectLedger: { ...ledger, write: false } });
const permission: 'read' | 'write' | undefined = readOnly.access.get('tool');
const memory = createMemoryAgentTools(async () => ({
  records: [{ kind: 'segment', id: 's', revision: 1, title: 't', text: 'summary' }],
}), taskId => ({ taskId }), signal);
const server: McpSdkServerConfigWithInstance = memory.mcpServers.workpai_memory;
const handler = jsonToolResult(({ id }: { id: number }) => id, signal);
const text: string = (await handler({ id: 1 })).content[0].text;
const error: true = toolError(context).isError;
void [permission, project, server, isProjectTool(memory.allowedTools[0]), text, error];

// @ts-expect-error A validated numeric identifier cannot be a string.
void handler({ id: '1' });
// @ts-expect-error Project tools require the knowledge validator shape, not just a tool name.
bindProjectTools({ knowledgeTool: 'search' });
// @ts-expect-error A memory search needs the message list as well as the matching decisions.
createProjectTools({ lookupMemory: () => ({ decisions: [] }) });
// @ts-expect-error Only the background organizer accepts a verified records list.
createProjectTools({ lookupMemory: () => ({ records: [] }) });
// @ts-expect-error The organizer does not return project decision history.
createMemoryAgentTools(() => ({ versions: [] }), undefined, signal);
// @ts-expect-error An absent original is explicit null, not a missing text field.
createMemoryAgentTools(() => ({ original: {} }), undefined, signal);
// @ts-expect-error A ledger mutation must identify the resulting group or task.
createProjectTools({ projectLedger: { ...ledger, write: () => ({ ok: true }) } });
// @ts-expect-error A read-only registration cannot grant an unknown permission.
readOnly.access.set('tool', 'allow');
// @ts-expect-error The memory agent receives a cancellation signal, not the entire controller.
createMemoryAgentTools(undefined, undefined, new AbortController());
