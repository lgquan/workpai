const previewNoticeBody = {
  zh: '欢迎使用 WorkPai 预览版。你可以和 WorkPai Worker 一起开发项目，向项目助手查阅过往决定，也可以和 Marina 聊天。她的中文名是玛瑞娜，你也可以叫她娜娜。\n\n'
    + '你正在与 AI 交互。回复可能有误、不完整或过时，请独立核实重要事实后再采信。\n\n'
    + '首次使用请在「设置 → 模型」添加模型提供商。如有建议，欢迎通过「设置 → 反馈」联系我们。',
  en: 'Welcome to the WorkPai preview. Build with WorkPai Worker, ask the project assistant about past decisions, or chat with Marina.\n\n'
    + 'You are interacting with AI. Replies can be inaccurate, incomplete, or out of date. Independently verify important facts before relying on them.\n\n'
    + 'To get started, add a provider in Settings → Models. You can reach us through Settings → Feedback.',
};

export function previewNoticeAdapter(bundle) {
  if (!bundle.includes('@deepseek-ai/dsh-client-ui-settings-models/client.js')) return;
  return source => {
    // The main window owns onboarding. In the voice window an invisible modal
    // would make the entire call UI inert.
    const desktopGuard = 'if(!(`dshDesktop`in globalThis))';
    const registration = desktopGuard + 'ctx.slots.inject(`settings.onboarding`,()=>ctx.slots.register({name:`settings.onboarding`,id:`welcome-notice`';
    if (source.split(registration).length !== 2) throw new Error('DSH preview notice registration anchor changed.');
    const injection = 'const welcomeInjected=()=>({controller:welcomeController,hooks:{welcome:welcomeController.store}';
    const anchor = `${injection},t});`;
    if (source.split(anchor).length !== 2) throw new Error('DSH preview notice translation anchor changed.');
    const translation = 't:(key,...args)=>key===`welcomeBody`?ctx.locale.resolveText('
      + JSON.stringify(previewNoticeBody) + '):t(key,...args)';
    return source.replace(anchor, () => `${injection},${translation}});`)
      .replace(registration, () => registration.replace(desktopGuard, 'if(!globalThis.screenVoiceNative)'));
  };
}
