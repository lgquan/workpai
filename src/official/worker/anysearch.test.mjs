import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAnySearchServer, isQuickNewsRequest, searchAnySearch } from './anysearch.mjs';

async function connectSearch(t, configDir, isQuickSearch) {
  const { instance } = createAnySearchServer(new AbortController().signal, configDir, isQuickSearch);
  const pending = new Map();
  let sequence = 0;
  const transport = {
    async start() {},
    async close() {},
    async send({ id, result, error }) {
      const request = pending.get(id);
      if (error) request?.reject(new Error(error.message));
      else request?.resolve(result);
      pending.delete(id);
    },
  };
  await instance.connect(transport);
  t.after(() => instance.close());

  function request(method, params) {
    const id = ++sequence;
    const response = Promise.withResolvers();
    pending.set(id, response);
    transport.onmessage({ jsonrpc: '2.0', id, method, params });
    return response.promise;
  }
  await request('initialize', { protocolVersion: '2024-11-05', clientInfo: { name: 'test', version: '1' }, capabilities: {} });
  transport.onmessage({ jsonrpc: '2.0', method: 'notifications/initialized' });
  return query => request('tools/call', { name: 'search', arguments: { query } });
}

test('brief AI news lookups share a parallel limit and research can search beyond it', async t => {
  const configDir = await mkdtemp(join(tmpdir(), 'workpai-anysearch-test-'));
  t.after(() => rm(configDir, { recursive: true, force: true }));
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({
    code: 0, data: { results: [{ url: 'https://example.com/news', title: 'AI news', snippet: 'Example source' }] },
  }));
  let currentRequest = '今天有没有什么AI新闻？';
  assert.equal(isQuickNewsRequest(currentRequest), true);
  const search = await connectSearch(t, configDir, () => isQuickNewsRequest(currentRequest));
  const results = await Promise.all(Array.from({ length: 12 }, (_, index) => search(`AI news query ${index + 1}`)));
  assert.equal(fetch.mock.callCount(), 8);
  assert.equal(results.filter(result => !result.isError).length, 8);
  for (const result of results.filter(result => result.isError)) {
    assert.match(result.content[0].text, /搜索次数已达上限.*已有结果/);
  }

  currentRequest = '今天有什么 AI 新闻？请调研主要事件并用多家独立来源交叉核实。';
  assert.equal(isQuickNewsRequest(currentRequest), false);
  assert.equal((await search('follow-up research')).isError, undefined);

  const research = await connectSearch(t, configDir, () => isQuickNewsRequest(currentRequest));
  const researchResults = await Promise.all(Array.from({ length: 12 }, (_, index) => research(`AI news verification ${index + 1}`)));
  assert.equal(researchResults.filter(result => !result.isError).length, 12);

  const nextSearch = await connectSearch(t, configDir, () => isQuickNewsRequest('查一下今日 AI 新闻'));
  assert.equal((await nextSearch('new brief news request')).isError, undefined);
  assert.equal(fetch.mock.callCount(), 22);
});

test('the shared search sends only the query and uses local credentials without returning them', async t => {
  const configDir = await mkdtemp(join(tmpdir(), 'workpai-anysearch-shared-'));
  t.after(() => rm(configDir, { recursive: true, force: true }));
  const skills = join(configDir, 'skills', 'anysearch');
  await mkdir(skills, { recursive: true });
  const key = 'fixture-anysearch-token';
  await writeFile(join(skills, '.env'), `ANYSEARCH_API_KEY=${key}\n`);
  const fetch = t.mock.method(globalThis, 'fetch', async (url, request) => {
    assert.equal(url, 'https://api.anysearch.com/v1/search');
    assert.equal(request.headers.authorization, `Bearer ${key}`);
    assert.deepEqual(JSON.parse(request.body), { query: 'SQLite WAL documentation', max_results: 5 });
    return Response.json({ code: 0, data: { results: [
      { url: 'https://www.sqlite.org/wal.html', title: 'SQLite WAL', snippet: `Example ${key}` },
      { url: `https://example.com/?key=${key}`, title: 'Invalid source' },
    ] } });
  });
  const turn = new AbortController();
  assert.deepEqual(await searchAnySearch(configDir, 'SQLite WAL documentation', turn.signal), {
    sources: [{ url: 'https://www.sqlite.org/wal.html', title: 'SQLite WAL', snippet: 'Example [已隐藏]' }],
  });
  turn.abort();
  await assert.rejects(searchAnySearch(configDir, 'SQLite WAL documentation', turn.signal), { name: 'AbortError' });
  assert.equal(fetch.mock.callCount(), 1);
});
