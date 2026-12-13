window.__ModuleLoader__.load({
  id: 'ui', chunk: 'client.about.js',
  factory: require => {
    const { createElement: h, useEffect, useState, useSyncExternalStore } = require('react');
    const { Button, Switch } = require('@deepseek-ai/dsh-client-ui-primitives');
    const channel = window.officialDesktop?.settings;

    function useDesktop(ctx) {
      const [state, setState] = useState(null);
      const [error, setError] = useState(false);
      const locale = useSyncExternalStore(fn => ctx.locale.subscribe(fn), () => ctx.locale.getSnapshot());
      const text = (zh, en) => locale.active.startsWith('zh') ? zh : en;
      const busy = ['checking', 'downloading', 'verifying'].includes(state?.phase);
      async function send(action, name, value) {
        try {
          const reply = await channel(action, name, value);
          if (action !== 'open') setState(reply);
          if (action !== 'read') setError(false);
          return reply;
        } catch { setError(true); }
      }
      useEffect(() => {
        if (!channel) return;
        void send('read');
        const timer = setInterval(() => void send('read'), busy ? 400 : 3500);
        return () => clearInterval(timer);
      }, [busy]);
      const toggle = (name, title, disabled, detail) => h('div', { className: 'wh-option' },
        h('div', null, title, detail && h('small', null, detail)),
        h(Switch, { label: title, checked: name === 'autoCheck' ? state.packaged && state.autoCheck : state[name], disabled, onChange: value => void send('set', name, value) }));
      const alert = error && h('p', { role: 'alert' }, text('操作失败，请重试。', 'Could not complete this action. Try again.'));
      return { state, text, toggle, send, busy, alert };
    }

    function Startup({ ctx }) {
      const { state, text, toggle, alert } = useDesktop(ctx);
      if (!state) return alert;
      return h('div', { className: 'wh-startup' },
        toggle('login', text('开机自动启动', 'Start WorkPai at login'), !state.packaged,
          !state.packaged && text('安装 Windows 版后可用', 'Available in the Windows installer build')),
        state.login && toggle('quiet', text('启动时最小化到托盘', 'Start in the system tray'), false,
          text('仅在登录 Windows 时生效', 'Only when signing in to Windows')),
        toggle('tray', text('关闭窗口时最小化到托盘', 'Minimize to tray on close'), false,
          text('让微信机器人和自动化任务在后台继续运行', 'Keep WeChat and automations running in the background')),
        alert);
    }

    function About({ ctx }) {
      const { state, text, toggle, send, busy, alert } = useDesktop(ctx);
      const [document, setDocument] = useState(null);
      if (!state) return alert;
      const { version, latest, phase, canDownload, packaged, received, size } = state;
      const provider = state.mirror === 'gitcode' ? 'GitCode' : 'GitHub';
      const source = state.mirror ? ' · ' + provider : '';
      const percent = size ? Math.floor(received * 100 / size) : 0;
      const status = {
        idle: '', current: text('当前已是最新版本', 'You’re up to date'),
        checking: text('正在检查更新…', 'Checking for updates…'),
        available: text(`发现新版本 ${latest}`, `Version ${latest} is available`),
        ready: text(`版本 ${latest} 已下载`, `Version ${latest} is ready`),
        verifying: text('正在核验安装包…', 'Verifying installer…'),
        downloading: text(`正在下载 ${latest} · ${percent}%${source}`, `Downloading ${latest} · ${percent}%${source}`),
        busy: text('任务或通话进行中，结束后可再次安装。', 'Finish active tasks or calls before installing.'),
        checkError: text('暂时无法获取正式版本，请稍后重试。', 'Release unavailable. Try again later.'),
        downloadError: text('下载或校验失败，请重试。', 'Download or verification failed. Try again.'),
        installError: text('无法打开安装器，请重试。', 'Could not open the installer. Try again.'),
      }[phase];
      const button = (label, action, arg) => h(Button, { onClick: () => void send(action, arg) }, label);
      function actionButton() {
        if (phase === 'downloading') return button(text('取消下载', 'Cancel download'), 'cancel');
        if (busy) return null;
        if (['ready', 'installError', 'busy'].includes(phase)) return button(text('退出并安装', 'Quit and install'), 'install');
        if (latest && canDownload) return button(text('下载更新', 'Download update'), 'download');
        if (latest) return button(text('前往发行页', 'View release'), 'open', 'releases');
        return button(text('检查更新', 'Check for updates'), 'check');
      }
      function link(item, label, local = false) {
        return h('button', { className: 'wh-about-link', type: 'button', onClick: async () => {
          const content = await send('open', item);
          if (local && content) setDocument({ label, content });
        } }, label, h('span', { 'aria-hidden': true }, local ? '›' : '↗'));
      }
      if (document) return h('section', { className: 'wh-about' },
        h('button', { type: 'button', onClick: () => setDocument(null) }, text('‹ 返回关于', '‹ Back to About')),
        h('h2', null, document.label), h('pre', { tabIndex: 0 }, document.content));
      return h('section', { className: 'wh-about' },
        h('h2', null, text('关于', 'About')),
        h('div', { className: 'wh-about-header' },
          h('img', { src: '/workpai-logo.png', width: 62, height: 62, alt: '' }),
          h('strong', null, 'WorkPai'), h('small', null, text('版本 ', 'Version ') + version),
          status && h('span', { role: 'status' }, status),
          phase === 'downloading' && h('progress', { max: size, value: received, 'aria-label': status }),
          actionButton(),
          latest && !busy && h('button', { type: 'button', onClick: () => void send('check') }, text('重新检查', 'Check again')),
          alert),
        state.notes && h('details', { className: 'wh-about-group' }, h('summary', null, text('新版内容', 'What’s new')), h('pre', null, state.notes)),
        h('div', { className: 'wh-about-group' },
          toggle('autoCheck', text('自动检查更新', 'Automatically check for updates'), !packaged,
            !packaged && text('源码运行时可手动检查版本', 'Source builds support manual checks')),
          toggle('autoDownload', text('自动下载更新', 'Automatically download updates'), !canDownload || !state.autoCheck,
            packaged && !canDownload && text('此版本仅支持从发行页下载', 'Download from the release page for this build'))),
        h('div', { className: 'wh-about-group' },
          link('releases', text('更新日志', 'Release notes')), link('github', 'GitHub'),
          link('license', text('开源许可', 'License'), true), link('notices', text('第三方软件声明', 'Third-party notices'), true)),
        h('small', { className: 'wh-about-credit' }, '© 2026 WorkPai'));
    }
    return { Startup, About };
  },
});
