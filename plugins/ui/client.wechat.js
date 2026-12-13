window.__ModuleLoader__.load({
  id: 'ui', chunk: 'client.wechat.js',
  factory: require => {
    const { createElement: h, useEffect, useState } = require('react');
    const { Button, Switch } = require('@deepseek-ai/dsh-client-ui-primitives');
    const labels = {
      unbound: '未绑定', disabled: '已停用', connecting: '连接中', connected: '已连接',
      reconnecting: '重连中', expired: '授权已过期',
    };

    async function request(action, body, signal) {
      const response = await fetch('/api/workpai-wechat/' + action, {
        method: 'POST', cache: 'no-store', signal,
        headers: { 'x-workpai-wechat': '1', 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok || !result) throw new Error(result?.error || '无法读取微信连接状态，请重试。');
      return result;
    }

    function lastMessage(time) {
      if (!time) return '暂无消息';
      const minutes = Math.max(0, Math.floor((Date.now() - time) / 60_000));
      if (minutes < 1) return '刚刚收到消息';
      if (minutes < 60) return minutes + ' 分钟前收到消息';
      if (minutes < 1440) return Math.floor(minutes / 60) + ' 小时前收到消息';
      return new Date(time).toLocaleString('zh-CN') + ' 收到消息';
    }

    function WechatSettings() {
      const [status, setStatus] = useState(null);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      const [test, setTest] = useState('');
      useEffect(() => {
        if (busy) return;
        const controller = new AbortController();
        let timer;
        async function refresh() {
          try {
            const result = await request('status', undefined, controller.signal);
            if (!controller.signal.aborted) {
              setStatus(result);
              setError('');
            }
          } catch (failure) {
            if (!controller.signal.aborted) setError(failure.message);
          } finally {
            if (!controller.signal.aborted) timer = setTimeout(refresh, 1500);
          }
        }
        void refresh();
        return () => { controller.abort(); clearTimeout(timer); };
      }, [busy]);

      async function change(action, body) {
        setBusy(true);
        setError('');
        setTest('');
        try {
          const result = await request(action, body);
          setStatus(result);
          if (action === 'test') setTest(result.test ? '微信连接正常。' : '微信暂未连通，请检查状态后重试。');
        } catch (failure) {
          setError(failure.message);
        } finally {
          setBusy(false);
        }
      }

      return h('section', { className: 'workpai-wechat-settings', 'aria-label': '微信机器人' },
        h('h2', null, '机器人'),
        h('header', { className: 'workpai-wechat-heading' },
          h('span', { className: 'workpai-wechat-icon', 'aria-hidden': true }),
          h('div', { className: 'workpai-wechat-identity' },
            h('div', { className: 'workpai-wechat-title' },
              h('h3', null, '微信'),
              status && h('span', { className: 'workpai-wechat-state', 'data-state': status.state }, labels[status.state])),
            h('p', null, '扫码绑定微信，直接在微信里和 Marina 聊天。')),
          status?.accountId && h('div', { className: 'workpai-wechat-switch' },
            h('span', null, '启用'),
            h(Switch, { checked: status.enabled, label: '启用微信机器人', disabled: busy,
              onChange: enabled => void change('enabled', { enabled }) }))),
        status && h('div', { className: 'workpai-wechat-connection' },
          h('h3', null, '连接'),
          h('div', { className: 'workpai-wechat-card' },
            h('div', { className: 'workpai-wechat-row' },
              h('div', null, h('div', null, '账号 ID'),
                h('p', { className: 'workpai-wechat-account' }, status.accountId || '尚未绑定')),
              h(Button, { variant: 'outline', disabled: busy || !!status.qr, onClick: () => void change('qr') },
                status.accountId ? '扫码添加或重新连接' : '扫码绑定微信')),
            status.accountId && h('div', { className: 'workpai-wechat-row' },
              h('div', null, h('div', null, '最近消息'),
                h('p', null, lastMessage(status.lastReceived))),
              h(Button, { variant: 'outline', disabled: busy || !status.enabled, onClick: () => void change('test') }, '测试连通性')))),
        status?.qr && h('div', { className: 'workpai-wechat-qr' },
          h('img', { src: status.qr.image, width: 220, height: 220, alt: '微信机器人绑定二维码' }),
          h('p', { role: 'status' }, status.qr.scanned ? '已扫码，请在手机微信上确认。' : '打开手机微信扫一扫，然后确认绑定。'),
          h(Button, { variant: 'outline', disabled: busy, onClick: () => void change('cancel') }, '取消扫码')),
        (error || status?.error) && h('p', { className: 'workpai-wechat-error', role: 'alert' }, error || status.error),
        test && h('p', { role: 'status' }, test),
        status?.accountId && h('div', { className: 'workpai-wechat-unbind' },
          h(Button, { variant: 'outline', disabled: busy, onClick: () => {
            if (window.confirm('解除微信绑定后，Marina 会停止在微信收发消息。确定解除绑定吗？')) void change('unbind');
          } }, '解除绑定')));
    }

    return { WechatSettings };
  },
});
