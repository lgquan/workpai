import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session';

type History = { header: SessionHeader; events: readonly SessionEvent[]; inheritedEventCount: number };
type ReadEvents = (id: SessionId, history: History, signal: AbortSignal) => Promise<readonly SessionEvent[]>;
interface DiscoveryContext {
  workspaceRegistry: { archivedSessionIds: readonly SessionId[] };
  sessions: { get(id: SessionId): { header: SessionHeader; snapshotEvents(): readonly SessionEvent[] } | undefined };
  sessionPersistence: {
    open(id: SessionId, access: 'read', options: { signal: AbortSignal }): Promise<{
      header: SessionHeader;
      read(from: number, to: undefined, options: { signal: AbortSignal }): Promise<Pick<History, 'events'>>;
      close(): Promise<void>;
    }>;
  };
  sessionQuery: { listSessions(signal: AbortSignal): Promise<readonly Pick<History, 'header'>[]> };
  logger: { warn(message: string, error: unknown): void };
}

const archivePath = '/api/session-archive';
const searchPath = `${archivePath}/search`;
const metadataPath = `${archivePath}/metadata`;
const maxQueryLength = 200;

function reply(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
}

function chatContent(event: SessionEvent) {
  if (event.type === 'assistant/message') return event.data.message.content;
  if (event.type === 'user/message'
      && ['user', 'workpai-expert-delivery'].includes(event.data.source.kind)) return event.data.content;
}

function matches(events: readonly SessionEvent[], query: string, signal: AbortSignal) {
  for (const event of events) {
    signal.throwIfAborted();
    const content = chatContent(event);
    if (!content) continue;
    const text = content.filter(block => block.type === 'text').map(block => block.text).join('\n');
    if (text.toLocaleLowerCase().includes(query)) return true;
  }
  return false;
}

export function createArchiveDiscovery(ctx: DiscoveryContext, include: (id: SessionId) => boolean = () => true, readEvents?: ReadEvents) {
  let searchTail = Promise.resolve();

  async function matchSession(id: SessionId, query: string, signal: AbortSignal) {
    const live = ctx.sessions.get(id);
    if (live) return live.header.origin !== 'subagent' && await matchEvents(live.header, live.snapshotEvents(), query, signal);

    // Search the durable transcript so prompts retained for display after compaction are still findable.
    const handle = await ctx.sessionPersistence.open(id, 'read', { signal });
    try {
      if (handle.header.origin === 'subagent') return false;
      const { events } = await handle.read(0, undefined, { signal });
      return await matchEvents(handle.header, events, query, signal);
    } finally {
      await handle.close();
    }
  }

  async function matchEvents(header: SessionHeader, events: readonly SessionEvent[], query: string, signal: AbortSignal) {
    const source = readEvents ? await readEvents(header.id, { header, events, inheritedEventCount: 0 }, signal) : events;
    return matches(source, query, signal);
  }

  async function search(query: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const ids: SessionId[] = [];
    let partial = false;
    for (const id of ctx.workspaceRegistry.archivedSessionIds) {
      signal.throwIfAborted();
      if (!include(id)) continue;
      try {
        if (await matchSession(id, query, signal)) ids.push(id);
      } catch {
        signal.throwIfAborted();
        if (ctx.workspaceRegistry.archivedSessionIds.includes(id)) partial = true;
      }
    }
    const archived = new Set(ctx.workspaceRegistry.archivedSessionIds);
    return { ids: ids.filter(id => archived.has(id)), ...(partial && { partial }) };
  }

  async function handle(request: Request, pathname: string) {
    const { signal } = request;
    if (pathname === searchPath) {
      const query = new URL(request.url).searchParams.get('q')?.trim() ?? '';
      if (!query) return reply({ ids: [] });
      if (query.length > maxQueryLength) return reply({ error: '搜索词最长为 200 个字符。' }, 400);
      // DSH may decode the complete log even for a bounded read. Keep only one scan active in this host.
      const result = searchTail.then(() => search(query.toLocaleLowerCase(), signal));
      searchTail = result.then(() => {}, () => {});
      return reply(await result);
    }
    const records = await ctx.sessionQuery.listSessions(signal);
    const archived = new Set(ctx.workspaceRegistry.archivedSessionIds);
    const createdAt = Object.fromEntries(records.filter(({ header }) => header.origin !== 'subagent'
      && include(header.id) && archived.has(header.id)).map(({ header }) => [header.id, header.createdAt]));
    return reply({ createdAt });
  }

  return async (request: Request, pathname: string) => {
    if (request.method !== 'GET' || (pathname !== searchPath && pathname !== metadataPath)) return;
    try {
      return await handle(request, pathname);
    } catch (error) {
      if (request.signal.aborted) throw error;
      ctx.logger.warn('Unable to read archive discovery data: %s', error);
      return reply({ error: '暂时无法读取会话归档。' }, 500);
    }
  };
}
