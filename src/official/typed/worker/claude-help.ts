import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { jsonToolResult } from './claude-tool-result.js';
import { lookupWorkPaiHelp, workPaiHelpInput } from './workpai-help.js';

const server = 'workpai_help';
const name = 'lookup_workpai_help';
export const helpTool = `mcp__${server}__${name}`;

export function helpInput(input: unknown) {
  const parsed = workPaiHelpInput.safeParse(input).data;
  return parsed && Boolean(parsed.query) !== Boolean(parsed.topic) ? parsed : undefined;
}

export function createHelpServer(onHelpLookup?: (matched: boolean) => void) {
  return { [server]: createSdkMcpServer({
    name: server, alwaysLoad: true,
    tools: [tool(name, '查本版 WorkPai 使用指南。query 和 topic 只填一项。',
      workPaiHelpInput.shape, jsonToolResult((input: unknown) => {
        const result = lookupWorkPaiHelp(input);
        onHelpLookup?.(result.status === 'matched');
        return result;
      }),
      { annotations: { readOnlyHint: true, openWorldHint: false } })],
  }) };
}
