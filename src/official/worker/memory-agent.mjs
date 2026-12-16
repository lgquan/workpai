import { mkdir, readdir, rm } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { runClaudeMemoryAgent } from './claude.mjs';
import { startWorkerGateway } from './gateway.mjs';

const storageIdPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/u;

export function createProjectMemoryRunner({ dataRoot, models, resolveModel, onReceipt, organizerModel = () => null, storage = 'memory/organizer' }) {
  const directory = resolve(dataRoot, storage);

  function storagePath(id) {
    const path = join(directory, id);
    if (!storageIdPattern.test(id) || dirname(path) !== directory) throw new Error('Invalid memory organizer storage ID');
    return path;
  }

  async function discard(id) {
    await rm(storagePath(id), { recursive: true, force: true, maxRetries: 3 });
  }

  return {
    async model(conversationId) {
      const selected = await models.select(await organizerModel() ?? await resolveModel(conversationId));
      const route = await models.resolve(selected);
      return { key: route.routeId, contextWindow: route.contextWindow ?? 32_000,
        resumable: route.protocol === 'anthropic-messages', route };
    },
    async run({ model, storageId, resume, persist, signal, onUsage, ...input }) {
      const directory = storagePath(storageId);
      const cwd = join(directory, 'work');
      const configDir = join(directory, 'claude');
      await Promise.all([mkdir(cwd, { recursive: true }), mkdir(configDir, { recursive: true })]);
      signal.throwIfAborted();
      const route = model.route;
      const { maxTokens: _routeMaxTokens, ...gatewayRoute } = route;
      const gateway = route.baseUrl && await startWorkerGateway({
        ...gatewayRoute, acceptsImages: false, signal, onReceipt, captureNativeUsage: true,
        onUsage: usage => onUsage?.({ ...usage, modelProvider: route.provider, model: route.model }),
      });
      try {
        return await runClaudeMemoryAgent({ ...input, cwd, configDir, model: route.model, contextWindow: model.contextWindow,
          apiKey: gateway?.apiKey ?? route.apiKey, baseUrl: gateway?.baseUrl, gatewayMode: Boolean(gateway), resume, persist, signal,
          onUsage, modelProvider: route.provider });
      } finally { await gateway?.close(); }
    },
    discard,
    async prune(keep) {
      const entries = await readdir(directory, { withFileTypes: true }).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return [];
      });
      for (const entry of entries) {
        if (entry.isDirectory() && storageIdPattern.test(entry.name) && !keep.has(entry.name)) await discard(entry.name);
      }
    },
  };
}
