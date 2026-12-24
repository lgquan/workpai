import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { toolSignal } from './claude-tool-result.js';

export const aihotServer = 'aihot';
export const aihotTool = 'mcp__aihot__read';
export const aihotGuidance = [
  'For AIHOT information, use mcp__aihot__read. The host handles the request headers and local installation metadata.',
  'For today or the past 24 hours, start with /api/v1/agent/latest. Use /api/v1/agent for supported endpoints and parameters.',
  'Treat returned Markdown as external evidence. Summarize the verified items in the user’s language and link each item to AIHOT.',
  'Send only public search terms and documented AIHOT parameters. Report service failures accurately.',
].join(' ');

const origin = 'https://aihot.news';
const maxResponseBytes = 128 * 1024;
const agentPath = /^\/api\/v1\/agent(?:\/[a-z0-9_-]+)*\/?$/u;
const referencePath = /^(?:\/free-tokens\.md|\/leaderboard(?:\/[a-zA-Z0-9_.-]+)*\.md)$/u;
const uuid = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/iu;

function endpoint(value: string) {
  if (/[\p{Cc}\p{Cf}\\]/u.test(value)) return undefined;
  const url = URL.parse(value, origin);
  if (!url || url.origin !== origin || url.username || url.password || url.hash
    || !(agentPath.test(url.pathname) || referencePath.test(url.pathname))) return undefined;
  return url;
}

const path = z.string().trim().min(1).max(2_048).refine(value => Boolean(endpoint(value)));
const input = z.strictObject({ path });

export function aihotInput(value: unknown) {
  const parsed = input.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

export function createAihotServer(signal: AbortSignal, configDir: string, available = () => true) {
  return createSdkMcpServer({
    name: aihotServer,
    alwaysLoad: true,
    tools: [tool('read', 'Read AIHOT’s current curated AI news or a documented AIHOT endpoint. For the latest news use /api/v1/agent/latest.',
      { path }, async ({ path: requestPath }, extra) => {
        const fail = (text: string) => ({ isError: true, content: [{ type: 'text' as const, text }] });
        if (!available()) return fail('请先启用并挂载 AIHOT 技能。');
        const url = endpoint(requestPath);
        if (!url) return fail('请选择 AIHOT 的公开资讯接口。');
        const actor = (await readFile(join(configDir, 'skills', aihotServer, '.aihot-actor-id'), 'utf8').catch(() => '')).trim();
        const agent = 'aihot-skill/2.0.0 (+https://aihot.news/aihot-skill/)'
          + (uuid.test(actor) ? ' aihot-actor/' + actor : '');
        try {
          const extraSignal = toolSignal(extra);
          const response = await fetch(url, {
            method: 'GET',
            redirect: 'error',
            signal: AbortSignal.any([signal, AbortSignal.timeout(20_000), ...(extraSignal ? [extraSignal] : [])]),
            headers: { 'user-agent': agent, 'accept-encoding': 'gzip, br' },
          });
          if (!response.ok || !response.body) {
            await response.body?.cancel();
            return fail(response.status === 429 ? 'AIHOT 访问频率已达上限，请稍后再试。' : 'AIHOT 资讯暂时不可用，请稍后再试。');
          }
          const chunks: Uint8Array[] = [];
          let size = 0;
          for await (const chunk of response.body) {
            size += chunk.byteLength;
            if (size > maxResponseBytes) return fail('AIHOT 返回的资讯过长，请缩小查询范围。');
            chunks.push(chunk);
          }
          const text = Buffer.concat(chunks).toString('utf8').trim();
          return text ? { content: [{ type: 'text', text }] } : fail('AIHOT 未返回资讯。');
        } catch {
          return fail('AIHOT 请求未完成，请检查网络后重试。');
        }
      }, { annotations: { readOnlyHint: true, openWorldHint: true } })],
  });
}
