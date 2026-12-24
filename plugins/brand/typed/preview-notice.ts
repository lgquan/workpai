import type { ComponentType } from 'react';
import type { BrandPrimitives } from './contracts.js';

interface Welcome {
  createElement: typeof import('react').createElement;
  Modal: ComponentType<{ title: string; focusTitle: boolean }>;
  Button: BrandPrimitives['Button'];
  props: {
    copy: typeof welcomeCopy.zh;
    controller: { acknowledge(): Promise<boolean> };
    openSection(section: 'models'): void;
    t(key: string): string;
  };
  state: { status: string; error: unknown };
  finish(): void;
}

const welcomeCopy = {
  zh: {
    title: '欢迎使用 WorkPai',
    intro: '在「设置 → 模型」中添加提供商并填写 API 密钥，然后在会话输入框右上角选择模型。',
    entries: [
      ['Marina', '点击首页或左上角的海獭，让你的个人助理跟进各个项目，向你汇报进展。'],
      ['项目', '添加本地文件夹，和 AI 一起写文档、改代码。'],
      ['聊天', '点击这一栏右上角的「新会话」，就能提问或发文件。'],
    ],
    note: '内容由 AI 生成，请仔细甄别。',
    later: '稍后设置',
    configure: '配置模型',
  },
  en: {
    title: 'Welcome to WorkPai',
    intro: 'Add a provider and your API key in Settings → Models, then choose a model at the top right of the message box.',
    entries: [
      ['Marina', 'Click the otter on the home screen or at the top left. Your personal assistant can follow up on tasks and report progress across projects.'],
      ['Projects', 'Add a local folder to write documents and code with AI.'],
      ['Chats', 'Click New session at the top right to ask a question or share a file.'],
    ],
    note: 'Please review AI-generated content carefully.',
    later: 'Set up later',
    configure: 'Set up a model',
  },
};

// Runs inside the models client. The host still owns focus, acknowledgement and dismissal.
function renderWelcome({ createElement: h, Modal, Button, props, state, finish }: Welcome) {
  const { copy, controller, openSection, t } = props;
  const disabled = state.status === 'saving';
  async function acknowledge(configure: boolean) {
    if (!await controller.acknowledge()) return;
    finish();
    if (configure) openSection('models');
    window.dispatchEvent(new Event('workpai:welcome-complete'));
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

export function previewNoticeAdapter(bundle: string) {
  if (!bundle.includes('@deepseek-ai/dsh-client-ui-settings-models/client.js')) return;
  return (source: string) => {
    // The main window owns onboarding. In the voice window an invisible modal
    // would make the entire call UI inert.
    const desktopGuard = 'if(!nativeShell)';
    const registration = desktopGuard + 'ctx.slots.inject(`settings.onboarding`,()=>ctx.slots.register({name:`settings.onboarding`,id:`welcome-notice`';
    if (source.split(registration).length !== 2) throw new Error('DSH preview notice registration anchor changed.');
    const injection = 'const welcomeInjected=()=>({controller:welcomeController,hooks:{welcome:welcomeController.store},t';
    const start = source.indexOf('const paragraphs=t(`welcomeBody`).split(');
    const end = source.indexOf('}const WELCOME_NOTICE_SETTINGS_NAMESPACE=', start);
    if (source.split(injection).length !== 2 || start < 0 || end < 0) throw new Error('DSH preview notice render contract changed.');
    const render = `return (${renderWelcome.toString()})({createElement:react.createElement,Modal:OnboardingModal,`
      + 'Button:_deepseek_ai_dsh_client_ui_primitives_client.Button,props,state,finish})';
    const copy = `${JSON.stringify(welcomeCopy)}[ctx.locale.resolveText({zh:"zh",en:"en"})]`;
    return (source.slice(0, start) + render + source.slice(end))
      .replace(injection, () => `${injection},copy:${copy}`)
      .replace(registration, () => registration.replace(desktopGuard, 'if(!globalThis.screenVoiceNative)'));
  };
}
