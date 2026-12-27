import {
  createWorkerModels, resolveWorkerReasoning, type WorkerModelBinding, type WorkerModelSelection,
} from '../../typed/worker/models.js';

declare const models: ReturnType<typeof createWorkerModels>;
declare const selection: WorkerModelSelection;
declare const binding: WorkerModelBinding;

models.list();
models.listDesktop(selection);
models.select({ ...selection, reasoningEffort: 'high' });
resolveWorkerReasoning({ protocol: 'openai-responses', reasoningEfforts: { off: 'none', high: 'high' } }, 'high');
models.select(selection).then(model => {
  const protocol: 'anthropic-messages' | 'openai-completions' | 'openai-responses' = model.protocol;
  void protocol;
});
models.resolve(binding).then(route => {
  const endpoint: string = route.baseUrl;
  const secret: string = route.apiKey;
  void [endpoint, secret];
});
models.resolveDesktop(binding);
resolveWorkerReasoning({ protocol: 'openai-completions', model: 'example', baseUrl: 'https://api.example/v1' }, 'high');

// @ts-expect-error A model selection needs both a provider and model ID.
models.select({ provider: 'chat' });
// @ts-expect-error Saved model choices only accept string effort identifiers.
models.select({ ...selection, reasoningEffort: true });
// @ts-expect-error A binding cannot claim an unsupported protocol.
const malformedBinding: WorkerModelBinding = { ...binding, protocol: 'unknown' };
// @ts-expect-error Reasoning levels are selected by string IDs, not booleans.
resolveWorkerReasoning({ protocol: 'anthropic-messages', reasoningEfforts: { high: true } });
void malformedBinding;
