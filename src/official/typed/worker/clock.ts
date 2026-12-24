import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';

export const clockServerName = 'workpai';
const clockName = 'current_time';
export const clockToolName = `mcp__${clockServerName}__${clockName}`;
const localClock = new Intl.DateTimeFormat('en-CA', {
  dateStyle: 'short', timeStyle: 'medium', hourCycle: 'h23',
});

export interface HostTime {
  localTime: string;
  timeZone: string;
  utc: string;
}

export function readClock(): HostTime {
  const now = new Date();
  return { localTime: localClock.format(now), timeZone: localClock.resolvedOptions().timeZone, utc: now.toISOString() };
}

export function createClockServer() {
  return createSdkMcpServer({
    name: clockServerName,
    alwaysLoad: true,
    tools: [tool(clockName, 'Read the current local date, time and time zone on the WorkPai host. Call when asked for the current time or date.',
      {}, async () => {
        const text = JSON.stringify(readClock());
        return { content: [{ type: 'text', text }] };
      }, { annotations: { readOnlyHint: true, openWorldHint: false } })],
  });
}
