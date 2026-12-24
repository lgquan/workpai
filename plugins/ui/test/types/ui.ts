import type { ClientRequire, ModuleLoader, SettingsChannel, UiServices } from '../../typed/contracts.js';
import type { PermissionProps } from '../../typed/client.session-controls.js';
import type { ComposerContext } from '../../typed/client.composer-menu.js';
import type { EditorOptions } from '../../typed/knowledge-editor.js';
import { createRuntime } from '../../typed/runtime.js';
import { observeProjectReply, withSessionRegistry } from '../../typed/chat.js';

declare const require: ClientRequire;
declare const services: UiServices;
declare const loader: ModuleLoader;
declare const settings: SettingsChannel;
declare const composer: ComposerContext;
declare const permission: PermissionProps;
declare const editor: EditorOptions;

const runtime = createRuntime(require, window);
loader.load({ id: 'ui', chunk: 'client.memory.js', factory: () => runtime });
require('react').createElement('div');
(await require.async('./client.wechat.js'))({ ...services, unattendedReminders: runtime.unattendedReminders });
(await require.async('./client.knowledge-editor.js')).mountKnowledgeEditor(document.body, editor);
permission.onSelect('workspace-write');
(await settings('read')).phase;
const idle: boolean = await settings('idle');
composer.slots.inject('conversation.input.overlay', () => () => {});
const retain = withSessionRegistry(services.uiText);
declare const registry: Parameters<typeof retain>[0];
await retain(registry, 'session', new AbortController().signal);
observeProjectReply('session', { messageId: 'answer', nodeKey: 'step' }, new Map<string, string>(), idle);

// @ts-expect-error The UI loader cannot register a second plugin.
loader.load({ id: 'brand', factory: () => runtime });
// @ts-expect-error This chunk has no registration in the plugin.
loader.load({ id: 'ui', chunk: 'client.unknown.js', factory: () => runtime });
// @ts-expect-error Only modules supplied by the DSH factory can be loaded.
require('react-dom/client');
// @ts-expect-error The WeChat chunk depends on the reminder store.
(await require.async('./client.wechat.js'))(services);
// @ts-expect-error The editor caches an EditorState, not plain source text.
editor.cached.state = 'source';
// @ts-expect-error Permission controls accept a closed set of WorkPai modes.
permission.onSelect('allow');
// @ts-expect-error This action does not have an update snapshot.
(await settings('idle')).phase;
// @ts-expect-error Desktop settings accept boolean switches.
await settings('set', 'tray', 'true');
// @ts-expect-error The composer menu may only inject the input overlay.
composer.slots.inject('settings.section', () => () => {});
// @ts-expect-error Child sessions require a parent.
await retain(registry, { mode: 'continuable', childSessionId: 'child' }, new AbortController().signal);
// @ts-expect-error A read acknowledgement needs both final message and DOM node identity.
observeProjectReply('session', { messageId: 'answer' }, new Map());
