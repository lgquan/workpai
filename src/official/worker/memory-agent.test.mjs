import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createProjectMemoryRunner } from './memory-agent.mjs';

test('memory organizer uses the configured global model and otherwise follows the source session', async () => {
  const fallback = { provider: 'source-provider', model: 'source-model' };
  const configured = { provider: 'memory-provider', model: 'memory-model' };
  let override;
  const models = {
    async select(selection) { return selection; },
    async resolve(selection) { return { ...selection, routeId: `${selection.provider}:${selection.model}`, protocol: 'anthropic-messages' }; },
  };
  const runner = createProjectMemoryRunner({ dataRoot: 'unused', models,
    resolveModel: async () => fallback, organizerModel: () => override });

  assert.equal((await runner.model('chat')).route.routeId, 'source-provider:source-model');
  override = configured;
  const selected = await runner.model('chat');
  assert.equal(selected.route.routeId, 'memory-provider:memory-model');
  assert.equal(selected.resumable, true);
});

test('project and global memory organize via Responses with the configured or source model and count each attempt once',
  { timeout: 60_000 }, async t => {
    const dataRoot = await realpath(await mkdtemp(join(tmpdir(), 'workpai-memory-responses-')));
    t.after(() => rm(dataRoot, { recursive: true, force: true, maxRetries: 3 }));
    const source = { provider: 'session', model: 'deepseek-v4.1-flash' };
    const configured = { provider: 'organizer', model: 'gpt-6.1-terra' };
    const models = {
      select: async selection => selection,
      resolve: async selection => ({ ...selection, protocol: 'openai-responses', routeId: selection.provider,
        baseUrl: 'https://fixture.invalid/v1', apiKey: 'fixture-key', maxTokens: 1, contextWindow: 272_000 }),
    };
    const requests = [];
    let rejectNext = false;
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      requests.push({ url: String(url), body: JSON.parse(init.body) });
      if (rejectNext) {
        rejectNext = false;
        return Response.json({ error: { message: 'private upstream detail' } }, { status: 400 });
      }
      return Response.json({ id: 'resp_memory_' + requests.length, status: 'completed',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '已整理。' }] }],
        usage: { input_tokens: 1200, output_tokens: 200, input_tokens_details: { cached_tokens: 300 },
          output_tokens_details: { reasoning_tokens: 80 } } });
    });
    for (const storage of ['memory/organizer', 'memory/global-organizer']) {
      const receipts = [];
      let override;
      const runner = createProjectMemoryRunner({ dataRoot, storage, models,
        resolveModel: async () => source, organizerModel: () => override, onReceipt: entry => receipts.push(entry) });
      for (const choice of [source, configured]) {
        override = choice === configured ? configured : undefined;
        const model = await runner.model('source-chat');
        assert.equal(model.resumable, false);
        assert.equal(model.key, choice.provider);
        assert.equal(model.contextWindow, 272_000);
        const usage = [];
        const storageId = randomUUID();
        const run = () => runner.run({ model, storageId, persist: false, signal: t.signal,
          systemPrompt: 'Local test.', prompt: 'Summarize.', onUsage: sample => usage.push(sample) });
        if (override) {
          rejectNext = true;
          await assert.rejects(run(), error => !error.message.includes('private upstream detail'));
          assert.equal(receipts.at(-1).success, false);
          assert.equal(usage.length, 1);
          assert.equal(usage.pop().complete, false);
        }
        assert.equal((await run()).text, '已整理。');
        assert.equal(receipts.at(-1).success, true);
        assert.deepEqual(usage, [{ modelProvider: choice.provider, model: choice.model, inputTokens: 1200,
          outputTokens: 200, cacheReadTokens: 300, reasoningTokens: 80, complete: true }]);
        const { url, body } = requests.at(-1);
        assert.equal(url, 'https://fixture.invalid/v1/responses');
        assert.equal(body.model, choice.model);
        assert.equal(body.store, false);
        assert.ok(body.max_output_tokens > 1, 'Memory uses its own SDK output budget');
        assert.ok(!body.tools?.some(tool => ['Read', 'Bash', 'Write'].includes(tool.name)));
        await runner.discard(storageId);
      }
      assert.equal(receipts.length, 3);
    }
    assert.equal(requests.length, 6);
  });
