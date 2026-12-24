import type { McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk';
import { aihotInput, createAihotServer } from '../../typed/worker/aihot.js';
import {
  anySearchInput, anySearchQuery, createAnySearchServer, isQuickNewsRequest, searchAnySearch,
} from '../../typed/worker/anysearch.js';

declare const raw: unknown;
declare const signal: AbortSignal;
const search: McpSdkServerConfigWithInstance = createAnySearchServer(signal, 'config', () => isQuickNewsRequest('今日 AI 新闻'));
const hot: McpSdkServerConfigWithInstance = createAihotServer(signal, 'config', () => true);
const request = anySearchInput(raw);
if (request) {
  const { query } = anySearchQuery.parse(request);
  const { sources } = await searchAnySearch('config', query, signal);
  const url: string = sources[0].url;
  const snippet: string | undefined = sources[0].snippet;
  // @ts-expect-error An upstream item can have a valid URL but no title.
  const title: string = sources[0].title;
  void [url, snippet, title];
}
const path: string | undefined = aihotInput(raw)?.path;
void [search, hot, path];

// @ts-expect-error The search executor accepts the parsed query string only.
void searchAnySearch('config', raw, signal);
// @ts-expect-error The quick-search budget is decided by a callback on each call.
createAnySearchServer(signal, 'config', true);
// @ts-expect-error AIHOT takes an AbortSignal, not the host controller.
createAihotServer(new AbortController(), 'config');
// @ts-expect-error Skill availability must be checked synchronously.
createAihotServer(signal, 'config', async () => true);
// @ts-expect-error A path alone is not a validated AnySearch query.
isQuickNewsRequest(aihotInput(raw));
