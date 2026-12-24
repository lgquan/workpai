import type { SDKResultSuccess } from '@anthropic-ai/claude-agent-sdk';
import { bindClaudeWorker, type ClaudeWorkerBindings, type ClaudeWorkerOptions } from '../../typed/worker/claude-worker.js';

declare const bindings: ClaudeWorkerBindings;
const { listClaudeWorkerSkills, runClaudeWorker } = bindClaudeWorker(bindings);
const options: ClaudeWorkerOptions = {
  prompt: 'Check the fixture', cwd: 'work', configDir: 'config', apiKey: 'fixture', model: 'test',
  projectWorker: true, access: 'read-only', signal: new AbortController().signal,
  promptId: '00000000-0000-0000-0000-000000000001',
  skills: await listClaudeWorkerSkills('config'),
  async requestFileApproval({ signal, path, tool }) { return !signal.aborted && path === 'out.txt' && tool === 'Write'; },
  onEvent(event) {
    if (event.type === 'chat-turn') {
      const names = event.presentedFiles?.map(file => file.path);
      const images = event.replyImages?.map(image => image.attachmentId);
      void [names, images, event.fileChanges?.summary.total];
    }
    if (event.type === 'subagent') {
      const id: string = event.id;
      void id;
      // @ts-expect-error Only a main chat turn can publish the selected images.
      event.replyImages;
    }
  },
};
const result = await runClaudeWorker(options);
const usage: SDKResultSuccess['usage'] = result.usage;
const text: string = result.text;
void [usage, text];

// @ts-expect-error The host must explicitly choose a configured model.
void runClaudeWorker({ ...options, model: undefined });
// @ts-expect-error The SDK expects a UUID for the submitted input.
void runClaudeWorker({ ...options, promptId: 'not-a-uuid' });
// @ts-expect-error A write approval must resolve to a boolean.
void runClaudeWorker({ ...options, requestFileApproval: async () => 'allow' });
// @ts-expect-error History is read from an authorized source, never from a loose path.
void runClaudeWorker({ ...options, historySource: 'history.json' });
// @ts-expect-error The native SDK takes image blocks, never local file paths.
void runClaudeWorker({ ...options, images: ['fixture.png'] });
// @ts-expect-error The project skill registry must support mounting as well as checking availability.
void runClaudeWorker({ ...options, projectSkills: { enabled: () => true } });
// @ts-expect-error A plugin must return a validated window screenshot target.
bindClaudeWorker({ ...bindings, normalizeWindowScreenshot: () => ({ title: 7 }) });
