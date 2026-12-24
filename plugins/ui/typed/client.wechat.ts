import type { UiServices, ReminderSource } from './contracts.js';

type Action = 'enabled' | 'unattended' | 'status' | 'test' | 'unbind' | 'qr' | 'cancel';
type Changes = { bindingVersion?: string; enabled?: boolean; unattended?: boolean };
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

window.__ModuleLoader__.load({
  id: 'ui', chunk: 'client.wechat.js',
  factory: require => ({ uiText, useUiLocale, unattendedReminders }: UiServices & { unattendedReminders: ReminderSource }) => {
    const { createElement: h, useEffect, useState } = require('react');
    const { Button, Switch } = require('@deepseek-ai/dsh-client-ui-primitives');
    const labels = {
      get unbound() { return uiText('未绑定', 'Not linked'); },
      get disabled() { return uiText('已停用', 'Disabled'); },
      get connecting() { return uiText('连接中', 'Connecting'); },
      get connected() { return uiText('已连接', 'Connected'); },
      get reconnecting() { return uiText('重连中', 'Reconnecting'); },
      get expired() { return uiText('授权已过期', 'Authorization expired'); },
    };

    interface Status {
      state: keyof typeof labels;
      enabled: boolean;
      unattended: boolean;
      bindingVersion?: string;
      accountId?: string;
      lastReceived?: number;
      hasPrivateChat?: boolean;
      error?: string;
      test?: boolean;
      qr?: { image: string; scanned?: boolean };
    }
    function isStatus(value: unknown): value is Status {
      return isObject(value) && typeof value.state === 'string' && Object.hasOwn(labels, value.state)
        && typeof value.enabled === 'boolean' && typeof value.unattended === 'boolean'
        && (value.qr == null || (isObject(value.qr) && typeof value.qr.image === 'string'));
    }

    async function request(action: Action, body?: Changes, signal?: AbortSignal) {
      const response = await fetch('/api/workpai-wechat/' + action, {
        method: 'POST', cache: 'no-store', signal,
        headers: { 'x-workpai-wechat': '1', 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      });
      const result: unknown = await response.json().catch(() => null);
      if (!response.ok || !isStatus(result)) throw new Error((isObject(result) && typeof result.error === 'string' && result.error) || uiText('无法读取微信连接状态，请重试。', 'Could not load WeChat connection status. Try again.'));
      if (!signal?.aborted) unattendedReminders.set(result.enabled === true && result.unattended === true);
      return result;
    }

    function lastMessage(time?: number) {
      if (!time) return uiText('暂无消息', 'No messages yet');
      const minutes = Math.max(0, Math.floor((Date.now() - time) / 60_000));
      if (minutes < 1) return uiText('刚刚收到消息', 'Just now');
      if (minutes < 60) return minutes + uiText(' 分钟前收到消息', ' min ago');
      if (minutes < 1440) return Math.floor(minutes / 60) + uiText(' 小时前收到消息', ' hr ago');
      return new Date(time).toLocaleString(uiText('zh-CN', 'en-US')) + uiText(' 收到消息', '');
    }

    function WechatSettings() {
      useUiLocale();
      const [status, setStatus] = useState<Status | null>(null);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      const [test, setTest] = useState('');
      const reminderLabel = uiText('无人值守提醒', 'Reminders while away');
      useEffect(() => {
        if (busy) return;
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        async function refresh() {
          try {
            const result = await request('status', undefined, controller.signal);
            if (!controller.signal.aborted) {
              setStatus(result);
              setError('');
            }
          } catch (failure) {
            if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : String(failure));
          } finally {
            if (!controller.signal.aborted) timer = setTimeout(refresh, 1500);
          }
        }
        void refresh();
        return () => { controller.abort(); clearTimeout(timer); };
      }, [busy]);

      async function change(action: Action, body?: Changes) {
        setBusy(true);
        setError('');
        setTest('');
        try {
          const result = await request(action, body);
          setStatus(result);
          if (action === 'test') setTest(result.test ? uiText('微信连接正常。', 'WeChat is connected.') : uiText('微信暂未连通，请检查状态后重试。', 'WeChat is offline. Check the connection and try again.'));
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : String(failure));
        } finally {
          setBusy(false);
        }
      }

      return h('section', { className: 'workpai-wechat-settings', 'aria-label': uiText('微信机器人', 'WeChat bot') },
        h('h2', null, uiText('机器人', 'Bots')),
        h('header', { className: 'workpai-wechat-heading' },
          h('span', { className: 'workpai-wechat-icon', 'aria-hidden': true }),
          h('div', { className: 'workpai-wechat-identity' },
            h('div', { className: 'workpai-wechat-title' },
              h('h3', null, uiText('微信', 'WeChat')),
              status && h('span', { className: 'workpai-wechat-state', 'data-state': status.state }, labels[status.state])),
            h('p', null, uiText('扫码绑定微信，直接在微信里和 Marina 聊天。', 'Scan the QR code to link WeChat and chat with Marina.'))),
          status?.accountId && h('div', { className: 'workpai-wechat-switch' },
            h('span', null, uiText('启用', 'Enable')),
            h(Switch, { checked: status.enabled, label: uiText('启用微信机器人', 'Enable WeChat bot'), disabled: busy,
              onChange: enabled => void change('enabled', { enabled, bindingVersion: status.bindingVersion }) }))),
        status && h('div', { className: 'workpai-wechat-connection' },
          h('h3', null, uiText('连接', 'Connection')),
          h('div', { className: 'workpai-wechat-card' },
            h('div', { className: 'workpai-wechat-row' },
              h('div', null, h('div', null, uiText('账号 ID', 'Account ID')),
                h('p', { className: 'workpai-wechat-account' }, status.accountId || uiText('尚未绑定', 'Not linked yet'))),
              h(Button, { variant: 'outline', disabled: busy || !!status.qr, onClick: () => void change('qr') },
                status.accountId ? uiText('扫码添加或重新连接', 'Scan to link or reconnect') : uiText('扫码绑定微信', 'Scan to link WeChat'))),
            status.accountId && h('div', { className: 'workpai-wechat-row' },
              h('div', null, h('div', null, uiText('最近消息', 'Last message')),
                h('p', null, lastMessage(status.lastReceived))),
              h(Button, { variant: 'outline', disabled: busy || !status.enabled, onClick: () => void change('test') }, uiText('测试连通性', 'Test connection'))),
            status.accountId && h('div', { className: 'workpai-wechat-row' },
              h('div', { className: 'workpai-wechat-reminder' },
                h('div', null, reminderLabel),
                h('p', null, uiText('任务完成后，若电脑持续空闲 3 分钟且你尚未查看结果，Marina 会把会话名和回复预览发到微信。',
                  'If your computer stays idle for 3 minutes after a task finishes and you haven’t seen the result, Marina will send the chat title and a reply preview to WeChat.')),
                status.unattended && status.enabled && !status.hasPrivateChat && h('p', null,
                  uiText('请先在微信里给 Marina 发一条私聊消息。', 'Send Marina a private message on WeChat first.'))),
              h('div', { className: 'workpai-wechat-switch' },
                h(Switch, { checked: status.unattended, label: reminderLabel, disabled: busy || !!status.qr || !status.enabled,
                  onChange: unattended => void change('unattended', { unattended, bindingVersion: status.bindingVersion }) }))))),
        status?.qr && h('div', { className: 'workpai-wechat-qr' },
          h('img', { src: status.qr.image, width: 220, height: 220, alt: uiText('微信机器人绑定二维码', 'WeChat bot QR code') }),
          h('p', { role: 'status' }, status.qr.scanned ? uiText('已扫码，请在手机微信上确认。', 'QR code scanned. Confirm in WeChat on your phone.') : uiText('打开手机微信扫一扫，然后确认绑定。', 'Scan with WeChat on your phone and confirm to link your account.')),
          h(Button, { variant: 'outline', disabled: busy, onClick: () => void change('cancel') }, uiText('取消扫码', 'Cancel scan'))),
        (error || status?.error) && h('p', { className: 'workpai-wechat-error', role: 'alert' }, error || status?.error),
        test && h('p', { role: 'status' }, test),
        status?.accountId && h('div', { className: 'workpai-wechat-unbind' },
          h(Button, { variant: 'outline', disabled: busy, onClick: () => {
            if (window.confirm(uiText('解除微信绑定后，Marina 会停止在微信收发消息。确定解除绑定吗？', 'Unlink WeChat? Marina will stop sending and receiving messages on WeChat.'))) void change('unbind');
          } }, uiText('解除绑定', 'Unlink'))));
    }

    return { WechatSettings, request };
  },
});
