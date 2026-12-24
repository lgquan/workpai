import type { DesktopApi, WorkerReply, WorkerRequest } from '../../typed/contract.js';
import type { SettingsProps, Slots, UsageProps } from '../../renderer/slots.js';
import { createRuntime } from '../../typed/runtime.js';

declare const bridge: DesktopApi;
declare const registry: Slots;
declare const settingsPanel: (props: SettingsProps) => null;
declare const usageMeter: (props: UsageProps) => null;
declare function send(request: WorkerRequest): void;
declare function receive(reply: WorkerReply): void;

bridge.send({ text: 'hello', conversationId: null });
bridge.saveSettings({ model: 'model', workspace: 'workspace', endpoint: '', apiKey: '' });
bridge.load().then(state => {
  state.settings.hasApiKey satisfies boolean;
  // @ts-expect-error Encrypted credentials stay in the main process.
  state.settings.key;
});
// @ts-expect-error New conversations use an explicit null ID.
bridge.send({ text: 'hello' });
// @ts-expect-error A missing key field is different from an intentionally empty one.
bridge.saveSettings({ model: 'model', workspace: 'workspace', endpoint: '' });
// @ts-expect-error Only string chunks reach a subscription.
bridge.onReply((chunk: number) => chunk);

registry.register('conversation.composer.dock', 'meter', 0, usageMeter);
registry.register('settings.section', 'general', 1, settingsPanel);
// @ts-expect-error A settings panel cannot render without the settings slot props.
registry.register('conversation.composer.dock', 'wrong', 0, settingsPanel);
// @ts-expect-error Unregistered child slots do not have an owner.
registry.register('settings.other', 'invalid', 1, settingsPanel);

send({ type: 'send', text: 'hello', settings: { model: 'model', workspace: 'workspace' } });
// @ts-expect-error Only configured requests may cross the Node worker boundary.
send({ type: 'send', text: 'hello' });
receive({ type: 'result', result: { text: 'ok', sessionId: 'id', usage: { outputTokens: 0 } } });
// @ts-expect-error A completed reply must identify the SDK session.
receive({ type: 'result', result: { text: 'ok' } });
const runtime = createRuntime({ dataRoot: 'temporary' });
runtime.send({ text: 'question', settings: {} }, text => text.toUpperCase());
// @ts-expect-error Session ids must be strings.
runtime.send({ text: 'question', sessionId: 1, settings: {} });
