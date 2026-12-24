import type { ClientRequire, DesktopContext } from './contracts.js';
import { createMarkdownLabels } from './markdown.js';
import { createConversationState } from './conversation.js';
import { completedProjectReply, hasCurrentTurn, marinaReplyImages, observeProjectReply,
  withSessionRegistry, withWorkerMessageTime } from './chat.js';

type Translation = { zh: string; en: string };
export interface UiContext extends DesktopContext {
  locale: DesktopContext['locale'] & { resolveText(copy: Translation): string };
  connection: { generation: { getSnapshot(): number }; reconnect(): void };
}
declare global {
  var workPaiModelProviderOrder: { setLocaleResolver?(resolve: (copy: Translation) => string): void } | undefined;
}

export function createRuntime(require: ClientRequire, window: Window) {
  const { createElement: h, useSyncExternalStore } = require('react');
  const { createSnapshotStore } = require('@deepseek-ai/dsh-client-store');
  const unattendedReminders = createSnapshotStore(window.workPaiUnattendedEnabled === true);
  let uiLocale: UiContext['locale'];
  const subscribeLanguage = (notify: () => void) => uiLocale.subscribe(notify);
  const currentLanguage = () => uiLocale.getSnapshot().active;
  const useUiLocale = () => useSyncExternalStore(subscribeLanguage, currentLanguage);
  function uiText(zh: string, en: string, ...values: unknown[]) {
    const text = uiLocale.resolveText({ zh, en });
    return values.length ? text.replace(/\{(\d+)\}/gu, (_, index) => String(values[Number(index)])) : text;
  }

  async function loadChunks() {
    const services = { uiText, useUiLocale };
    const permission = (await require.async('./client.session-controls.js'))(services);
    const catalog = (await require.async('./client.catalog.js'))(services);
    const composer = (await require.async('./client.composer-menu.js'))(services);
    const connectors = (await require.async('./client.connectors.js'))(services);
    const memory = (await require.async('./client.memory.js'))(services);
    const tasks = (await require.async('./client.project-tasks.js'))(services);
    const WechatSettings = await require.async('./client.wechat.js')
      .then(create => create({ ...services, unattendedReminders }).WechatSettings)
      .catch(error => {
        console.error('WorkPai WeChat settings failed to load', error);
        return () => h('p', { role: 'alert' }, uiText('机器人设置暂时无法加载，请重启 WorkPai。', 'Could not load bot settings. Restart WorkPai.'));
      });
    const about = await require.async('./client.about.js');
    const DiagnosticsSettings = await require.async('./client.diagnostics.js')
      .then(create => create(services).DiagnosticsSettings)
      .catch(error => {
        console.error('WorkPai diagnostics settings failed to load', error);
        return () => null;
      });
    return { ...permission, catalog, ...composer, ...connectors, ...memory, ...tasks, WechatSettings, ...about, DiagnosticsSettings };
  }

  return {
    uiText, useUiLocale, unattendedReminders, loadChunks, markdownLabels: createMarkdownLabels(uiText),
    setLocale(locale: UiContext['locale']) { uiLocale = locale; },
    ...createConversationState(uiText, useSyncExternalStore),
    retainRegisteredSession: withSessionRegistry(uiText),
    completedProjectReply, hasCurrentTurn, marinaReplyImages, observeProjectReply, withWorkerMessageTime,
  };
}

export type UiRuntime = ReturnType<typeof createRuntime>;
