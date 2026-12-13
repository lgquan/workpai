import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createArchiveDiscovery } from './discovery.mjs';

const text = value => ({ type: 'text', text: value });
const prompt = (value, kind = 'user') => ({ type: 'user/message', data: { content: [text(value)], source: { kind } } });
const reply = (...content) => ({ type: 'assistant/message', data: { message: { content } } });

function fixture(readEvents) {
  const archives = ['cold', 'live', 'missing', 'child'];
  const closed = [];
  const opened = [];
  const header = (id, createdAt, origin) => ({ id, createdAt, origin });
  const handles = new Map([
    ['cold', { header: header('cold', 30), events: [
      prompt('旧对话里的 Midnight 梅花'), prompt('隐藏注入 hidden', 'instructions'),
      { type: 'tool/result', data: { content: [text('internal tool')] } },
      reply({ type: 'reasoning', text: 'internal reasoning' }, { type: 'image', text: 'internal image' }, text('看得到的 answer')),
    ] }],
    ['child', { header: header('child', 40, 'subagent'), events: [prompt('Midnight 梅花')] }],
    ['active', { header: header('active', 50), events: [prompt('Midnight 梅花')] }],
  ]);
  const live = { header: header('live', 20), snapshotEvents: () => [prompt('专家交付 Midnight 梅花', 'workpai-expert-delivery')] };
  const ctx = {
    workspaceRegistry: { archivedSessionIds: archives },
    sessions: { get: id => id === 'live' ? live : undefined },
    sessionPersistence: {
      async open(id, access) {
        assert.equal(access, 'read');
        opened.push(id);
        const session = handles.get(id);
        if (!session) throw new Error('missing test log');
        return {
          header: session.header,
          read: async () => ({ events: session.events }),
          close: async () => closed.push(id),
        };
      },
    },
    sessionQuery: {
      async listSessions() { return [...handles.values(), live]; },
    },
    logger: { warn() {} },
  };
  const discover = createArchiveDiscovery(ctx, undefined, readEvents);
  async function fetch(path, options) {
    const url = new URL(`/api/session-archive/${path}`, 'http://127.0.0.1');
    return discover(new Request(url, options), url.pathname);
  }
  const search = async value => (await fetch(`search?${new URLSearchParams({ q: value })}`)).json();
  return { archives, ctx, opened, closed, fetch, search };
}

test('searches visible archived chat text without activating cold sessions', async () => {
  const { closed, opened, search } = fixture();
  assert.deepEqual(await search('  mIDnight 梅花 '), { ids: ['cold', 'live'], partial: true });
  assert.deepEqual(closed, ['cold', 'child']);
  assert.deepEqual(opened, ['cold', 'missing', 'child']);
  assert.deepEqual(await search('answer'), { ids: ['cold'], partial: true });
  assert.deepEqual(await search('internal'), { ids: [], partial: true });
  assert.deepEqual(await search('hidden'), { ids: [], partial: true });
});

test('searches externally owned conversation text through its archive record', async () => {
  const { search, closed } = fixture((id, observation) => id === 'cold'
    ? [prompt('Claude 会话的验收要求')]
    : observation.events);
  assert.deepEqual(await search('Claude 会话'), { ids: ['cold'], partial: true });
  assert.deepEqual(closed, ['cold', 'child']);
});

test('only returns creation times for archived main sessions and accepts bounded search input', async () => {
  const { fetch, search, opened } = fixture();
  assert.deepEqual(await (await fetch('metadata')).json(), { createdAt: { cold: 30, live: 20 } });
  assert.equal(await fetch('metadata', { method: 'DELETE' }), undefined);
  assert.equal(await fetch('unrecognized'), undefined);
  assert.deepEqual(await search(' '), { ids: [] });
  assert.equal((await fetch(`search?q=${'x'.repeat(201)}`)).status, 400);
  assert.deepEqual(opened, []);
});

test('an aborted scan releases its read handle before the next scan starts', async () => {
  const { ctx, archives, fetch, search } = fixture();
  archives.splice(1);
  const reading = Promise.withResolvers();
  const unfinished = Promise.withResolvers();
  const originalOpen = ctx.sessionPersistence.open;
  let closed = false;
  ctx.sessionPersistence.open = async (id, mode, { signal }) => {
    if (closed) return originalOpen(id, mode);
    return {
      header: { id },
      read() {
        signal.addEventListener('abort', () => unfinished.reject(signal.reason), { once: true });
        reading.resolve();
        return unfinished.promise;
      },
      close: async () => { closed = true; },
    };
  };
  const controller = new AbortController();
  const aborted = assert.rejects(fetch('search?q=first', { signal: controller.signal }), { name: 'AbortError' });
  await reading.promise;
  const later = search('answer');
  controller.abort();
  await aborted;
  assert.deepEqual(await later, { ids: ['cold'] });
});
