const welcomeCopy = {
  zh: {
    title: '欢迎使用 WorkPai',
    intro: '使用 AI 前，请在「设置 → 模型」中添加模型提供商，填入自己的 API 密钥。',
    entries: [
      ['临时会话', '切到「临时会话」，点击右上角的新建按钮，直接发文件、提问题。'],
      ['项目', '添加本地文件夹，在项目里和 AI 一起写文档、改代码、跟进任务。'],
      ['Marina', '点击首页或左上角的海獭，请她跨项目查进度、跟进任务并汇报结果。'],
    ],
    note: '内容由 AI 生成，请仔细甄别。',
    later: '稍后设置',
    configure: '配置模型',
  },
  en: {
    title: 'Welcome to WorkPai',
    intro: 'Add a model provider with your API key. You can change it later in Settings → Models.',
    entries: [
      ['Temporary chats', 'Select Chats and click the new chat button at the top right to ask a question or share a file.'],
      ['Projects', 'Add a local folder to work with AI on documents, code and tasks.'],
      ['Marina', 'Click the otter on the home screen or at the top left to ask Marina to check project progress and follow up on tasks.'],
    ],
    note: 'Please review AI-generated content carefully.',
    later: 'Set up later',
    configure: 'Set up a model',
  },
};

// Runs inside the models client. The host still owns focus, acknowledgement and dismissal.
function renderWelcome({ createElement: h, Modal, Button, props, state, finish }) {
  const { copy, controller, openSection, t } = props;
  const disabled = state.status === 'saving';
  async function acknowledge(configure) {
    if (!await controller.acknowledge()) return;
    finish();
    if (configure) openSection('models');
  }
  return h(Modal, { title: copy.title, focusTitle: true },
    h('div', { className: 'workpai-welcome' },
      h('p', null, copy.intro),
      h('dl', null, copy.entries.map(([label, description]) =>
        h('div', { key: label }, h('dt', null, label), h('dd', null, description)))),
      h('p', { className: 'workpai-welcome-note' }, copy.note),
      state.error !== null && h('p', { role: 'alert' }, t('welcomeError')),
      h('div', { className: 'workpai-welcome-actions' },
        h(Button, { variant: 'ghost', disabled, onClick: () => acknowledge(false) }, copy.later),
        h(Button, { variant: 'primary', disabled, onClick: () => acknowledge(true) }, copy.configure))));
}

export function previewNoticeAdapter(bundle) {
  if (!bundle.includes('@deepseek-ai/dsh-client-ui-settings-models/client.js')) return;
  return source => {
    // The main window owns onboarding. In the voice window an invisible modal
    // would make the entire call UI inert.
    const desktopGuard = 'if(!(`dshDesktop`in globalThis))';
    const registration = desktopGuard + 'ctx.slots.inject(`settings.onboarding`,()=>ctx.slots.register({name:`settings.onboarding`,id:`welcome-notice`';
    if (source.split(registration).length !== 2) throw new Error('DSH preview notice registration anchor changed.');
    const injection = 'const welcomeInjected=()=>({controller:welcomeController,hooks:{welcome:welcomeController.store},t';
    const start = source.indexOf('const acknowledge=async()=>{if(await controller.acknowledge())finish()}');
    const end = source.indexOf('}const WELCOME_NOTICE_SETTINGS_NAMESPACE=', start);
    if (source.split(injection).length !== 2 || start < 0 || end < 0) throw new Error('DSH preview notice render contract changed.');
    const render = `return (${renderWelcome.toString()})({createElement:react.createElement,Modal:OnboardingModal,`
      + 'Button:_deepseek_ai_dsh_client_ui_primitives.Button,props,state,finish})';
    const copy = `${JSON.stringify(welcomeCopy)}[ctx.locale.resolveText({zh:"zh",en:"en"})]`;
    return (source.slice(0, start) + render + source.slice(end))
      .replace(injection, () => `${injection},copy:${copy}`)
      .replace(registration, () => registration.replace(desktopGuard, 'if(!globalThis.screenVoiceNative)'));
  };
}
