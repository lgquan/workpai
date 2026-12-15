window.__ModuleLoader__.load({
  id: 'ui', chunk: 'client.about.js',
  factory: require => {
    const { createElement: h, useEffect, useState, useSyncExternalStore } = require('react');
    const { Button, Switch } = require('@deepseek-ai/dsh-client-ui-primitives');
    const channel = window.officialDesktop?.settings;

    function registerUpdatePrompt(ctx) {
      if (!channel) return () => {};
      let closed = false;
      let timer;
      let card;
      let started = false;
      let reopen = false;
      let ready = false;
      let requesting = false;
      const launcher = '[data-slot="sidebar"] [data-slot="settings.launcher"] > button';
      const badge = () => document.documentElement.hasAttribute('data-workpai-update-available');
      const text = (zh, en) => ctx.locale.getSnapshot().active.startsWith('zh') ? zh : en;
      const dismiss = () => { card?.remove(); card = undefined; };
      function schedule(delay = 0) {
        clearTimeout(timer);
        if (!closed) timer = setTimeout(check, delay);
      }
      function show(state) {
        dismiss();
        const panel = document.createElement('section');
        card = panel;
        panel.className = 'wp-update-card';
        panel.setAttribute('role', 'region');
        panel.setAttribute('aria-label', text('软件更新', 'Software update'));
        function item(tag, label, action) {
          const element = document.createElement(tag);
          element.textContent = label;
          if (action) {
            element.type = 'button';
            element.addEventListener('click', action);
          }
          panel.append(element);
          return element;
        }
        const status = item('strong', text('新版本已准备就绪', 'Update ready'));
        item('button', '×', dismiss).setAttribute('aria-label', text('稍后', 'Later'));
        item('span', 'WorkPai ' + state.latest);
        const notes = item('button', text('查看更新内容', 'Release notes'), () => void channel('open', 'releases'));
        const restart = item('button', state.quick ? text('立即重启', 'Restart now') : text('立即安装', 'Install now'), async () => {
          restart.disabled = true;
          try {
            let result = await channel('install', ctx.sidebarRight.mounted.getSnapshot());
            while (panel.isConnected && result.phase === 'verifying') {
              status.textContent = text('正在准备更新…', 'Preparing update…');
              await new Promise(resolve => setTimeout(resolve, 400));
              result = await channel('read');
            }
            if (result.phase === 'busy') status.textContent = text('请先结束任务或通话', 'Finish tasks or calls first');
            else if (result.phase === 'installError') status.textContent = text('更新未完成，可重试', 'Update incomplete. Retry.');
            else dismiss();
          } catch { status.textContent = text('更新失败，请重试', 'Update failed. Retry.'); }
          finally { restart.disabled = false; }
        });
        notes.className = 'wp-update-notes';
        restart.className = 'wp-update-primary';
        document.body.append(panel);
        localStorage.setItem('workpai.update.shown', state.latest);
      }
      async function check() {
        if (closed || requesting) return;
        if (!document.querySelector(launcher)) return schedule(500);
        requesting = true;
        try {
          if (!started) {
            const session = await channel('surface');
            started = true;
            if (session && session !== ctx.sidebarRight.mounted.getSnapshot()) ctx.uiWorkspace.openSession(session);
          }
          if (!badge()) return dismiss();
          const state = await channel('read');
          ready = ['ready', 'busy', 'installError'].includes(state.phase);
          if (!ready) return dismiss();
          if (!reopen && localStorage.getItem('workpai.update.shown') === state.latest) return;
          if (document.hidden || document.querySelector('[data-shortcut-modal]') || !await channel('idle')) return schedule(4000);
          if (!closed && badge()) show(state);
          reopen = false;
        } catch { schedule(5000); }
        finally { requesting = false; }
      }
      function handleClick(event) {
        if (card && !card.contains(event.target)) dismiss();
        const button = event.target.closest?.(launcher);
        if (!button || !badge()) return;
        const gear = button.querySelector('[data-slot="settings.trigger"] svg')?.getBoundingClientRect();
        if (!gear || Math.hypot(event.clientX - gear.right, event.clientY - gear.top) > 7) return;
        if (!ready) return;
        event.preventDefault();
        event.stopPropagation();
        reopen = true;
        schedule();
      }
      const refresh = () => schedule();
      const keydown = event => { if (event.key === 'Escape') dismiss(); };
      window.addEventListener('workpai-update-changed', refresh);
      document.addEventListener('click', handleClick, true);
      document.addEventListener('keydown', keydown);
      const unsubscribe = ctx.locale.subscribe(() => {
        if (card) { reopen = true; schedule(); }
      });
      schedule();
      return () => {
        closed = true;
        clearTimeout(timer);
        dismiss();
        unsubscribe();
        window.removeEventListener('workpai-update-changed', refresh);
        document.removeEventListener('click', handleClick, true);
        document.removeEventListener('keydown', keydown);
      };
    }

    function useDesktop(ctx) {
      const [state, setState] = useState(null);
      const [error, setError] = useState(false);
      const locale = useSyncExternalStore(fn => ctx.locale.subscribe(fn), () => ctx.locale.getSnapshot());
      const text = (zh, en) => locale.active.startsWith('zh') ? zh : en;
      const busy = ['checking', 'downloading', 'preparing', 'verifying', 'restarting'].includes(state?.phase);
      async function send(action, name, value) {
        try {
          const reply = await channel(action, action === 'install' ? ctx.sidebarRight.mounted.getSnapshot() : name, value);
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
        h(Switch, { label: title, checked: state[name], disabled, onChange: value => void send('set', name, value) }));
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
      const { state, text, send, busy, alert } = useDesktop(ctx);
      const [document, setDocument] = useState(null);
      if (!state) return alert;
      const { version, latest, phase, canDownload, received, size } = state;
      const provider = state.mirror === 'gitcode' ? 'GitCode' : 'GitHub';
      const source = state.mirror ? ' · ' + provider : '';
      const percent = size ? Math.floor(received * 100 / size) : 0;
      const status = {
        idle: '', current: text('当前已是最新版本', 'You’re up to date'),
        checking: text('正在检查更新…', 'Checking for updates…'),
        available: text(`发现新版本 ${latest}`, `Version ${latest} is available`),
        preparing: text('正在解压更新…', 'Unpacking update…'),
        restarting: text('正在重启…', 'Restarting…'),
        metered: text('已暂停自动下载，请检查网络或手动下载。', 'Automatic download paused. Check your network or download manually.'),
        rolledBack: text('新版未能正常启动，已恢复旧版。可尝试完整安装。', 'The previous version was restored. Try the full installer.'),
        ready: text(`版本 ${latest} 已准备就绪`, `Version ${latest} is ready`),
        verifying: text('正在验证并准备更新…', 'Verifying and preparing update…'),
        downloading: text(`正在下载 ${latest} · ${percent}%${source}`, `Downloading ${latest} · ${percent}%${source}`),
        busy: text('任务或通话进行中，结束后可再次安装。', 'Finish active tasks or calls before installing.'),
        checkError: text('暂时无法获取正式版本，请稍后重试。', 'Release unavailable. Try again later.'),
        spaceError: text('更新空间不足，请清理缓存盘和安装盘后重试。', 'Free up space on the download and installation drives, then retry.'),
        downloadError: text('下载或校验失败，请重试。', 'Download or verification failed. Try again.'),
        installError: text('更新未完成，请重试。', 'Update incomplete. Try again.'),
      }[phase];
      const button = (label, action, arg) => h(Button, { onClick: () => void send(action, arg) }, label);
      function actionButton() {
        if (phase === 'downloading' || phase === 'preparing') return button(text('取消下载', 'Cancel download'), 'cancel');
        if (busy) return null;
        if (['ready', 'installError', 'busy'].includes(phase)) return button(state.quick ? text('立即重启', 'Restart now') : text('退出并安装', 'Quit and install'), 'install');
        if (phase === 'rolledBack') return button(text('下载完整安装包', 'Download full installer'), 'full');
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
          state.quick && phase === 'installError' && button(text('下载完整安装包', 'Download full installer'), 'full'),
          latest && !busy && h('button', { type: 'button', onClick: () => void send('check') }, text('重新检查', 'Check again')),
          alert),
        state.notes && h('details', { className: 'wh-about-group' }, h('summary', null, text('新版内容', 'What’s new')), h('pre', null, state.notes)),
        h('div', { className: 'wh-about-group' },
          link('releases', text('更新日志', 'Release notes')), link('github', 'GitHub'),
          link('license', text('开源许可', 'License'), true), link('notices', text('第三方软件声明', 'Third-party notices'), true)),
        h('small', { className: 'wh-about-credit' }, '© 2026 WorkPai'));
    }
    return { Startup, About, registerUpdatePrompt };
  },
});
