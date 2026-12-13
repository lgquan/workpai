import assert from 'node:assert/strict';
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
