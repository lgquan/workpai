import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { createDesktopCompletionNotifier, createCompletionBadge } from './generated/desktop-completion.js';

function fixture() {
  const notices = [], opened = [], failures = [];
  const state = { visible: true, minimized: false, focused: false, language: 'zh-CN', supported: true };
  const overlays = [];
  const main = Object.assign(new EventEmitter(), {
    isDestroyed: () => Boolean(state.destroyed),
    isVisible: () => state.visible,
    isMinimized: () => state.minimized,
    isFocused: () => state.focused,
    setOverlayIcon(image, label) { overlays.push({ image, label }); },
  });
  class Notification extends EventEmitter {
    static isSupported() { return state.supported; }
    constructor(options) {
      super();
      if (state.error === 'create') throw new Error('unavailable');
      this.options = options;
    }
    show() {
      if (state.error === 'show') throw new Error('cannot show');
      notices.push(this);
    }
  }
  const badge = createCompletionBadge(main, count => String(count), () => state.language, () => failures.push('badge'));
  const notify = createDesktopCompletionNotifier({
    badge,
    Notification, language: () => state.language,
    mainWindow: () => state.quitting ? undefined : main,
    voiceFocused: () => state.voiceFocused === true,
    open: id => opened.push(id), failed: (...args) => failures.push(args),
  });
  return { notify, notices, opened, state, failures, main, overlays, badge };
}

test('a Windows completion notice shows the conversation title and the two-line final reply preview', () => {
  const { notify, notices } = fixture();
  notify({ conversationId: 'session-main', title: '核对月报', preview: '核对完成。\n数据一致。' });
  assert.deepEqual(notices[0].options, {
    title: '核对月报', body: '核对完成。\n数据一致。', silent: false,
  });
});

test('the taskbar counts distinct background conversations even if Windows notifications are unavailable', () => {
  const { notify, state, overlays } = fixture();
  state.focused = true;
  notify({ conversationId: 'foreground' });
  assert.deepEqual(overlays, []);
  state.focused = false;
  state.supported = false;
  notify({ conversationId: 'a' });
  assert.equal(overlays.at(-1).image, '1');
  notify({ conversationId: 'a' });
  assert.equal(overlays.at(-1).image, '1');
  state.minimized = true;
  notify({ conversationId: 'b' });
  assert.deepEqual(overlays.at(-1), { image: '2', label: '2 个会话已完成，待查看' });
});

test('only viewing a completed conversation in the foreground reduces the badge, and the last read removes it', () => {
  const { notify, main, state, overlays, badge } = fixture();
  badge.view('a');
  notify({ conversationId: 'a' });
  notify({ conversationId: 'b' });
  badge.view('a');
  assert.equal(overlays.at(-1).image, '2');
  badge.view(null);
  state.focused = true;
  main.emit('focus');
  badge.view('other');
  assert.equal(overlays.at(-1).image, '2');
  badge.view('b');
  assert.equal(overlays.at(-1).image, '1');
  badge.view('a');
  assert.deepEqual(overlays.at(-1), { image: null, label: '' });
  state.focused = false;
  notify({ conversationId: 'a' });
  state.focused = true;
  main.emit('focus');
  assert.deepEqual(overlays.at(-1), { image: null, label: '' });
});

test('opening a notification does not mark the previously selected conversation as viewed on focus', () => {
  const { notify, main, state, overlays, badge, notices } = fixture();
  badge.view('a');
  notify({ conversationId: 'a' });
  notify({ conversationId: 'b' });
  notices[1].emit('click');
  state.focused = true;
  main.emit('focus');
  badge.view('b');
  assert.equal(overlays.at(-1).image, '1');
  badge.view('a');
  assert.equal(overlays.at(-1).image, null);
});

test('restoring a hidden taskbar button reapplies its count and unavailable conversations no longer count', () => {
  const { notify, main, state, overlays, badge } = fixture();
  state.visible = false;
  state.language = 'en-US';
  notify({ conversationId: 'a' });
  notify({ conversationId: 'b' });
  overlays.length = 0;
  state.visible = true;
  main.emit('show');
  assert.equal(overlays.at(-1).image, '2');
  badge.view(null, ['a']);
  assert.deepEqual(overlays.at(-1), { image: '1', label: '1 completed conversation to review' });
  badge.view(null, ['b']);
  assert.equal(overlays.at(-1).image, null);
});

test('a focused WorkPai window suppresses completion notices, as do exit and unsupported desktops', () => {
  const { notify, notices, state, overlays } = fixture();
  for (const flags of [{ focused: true }, { focused: false, voiceFocused: true }, { voiceFocused: false, destroyed: true },
    { destroyed: false, quitting: true }]) {
    Object.assign(state, flags);
    notify({ conversationId: 'session-main' });
  }
  assert.deepEqual(overlays, []);
  Object.assign(state, { quitting: false, supported: false });
  notify({ conversationId: 'session-main' });
  assert.equal(overlays.at(-1).image, '1');
  assert.deepEqual(notices, []);
});

test('a failed overlay still allows the completion notification and recovers on restore', () => {
  const { main, notify, failures, notices, overlays } = fixture();
  const paint = main.setOverlayIcon;
  main.setOverlayIcon = () => { throw new Error('taskbar unavailable'); };
  notify({ conversationId: 'session-main' });
  assert.equal(notices.length, 1);
  assert.deepEqual(failures, ['badge']);
  main.setOverlayIcon = paint;
  main.emit('restore');
  assert.equal(overlays.at(-1).image, '1');
});

test('background, minimized and tray completions use the system sound and open only on the matching click', () => {
  const { notify, notices, opened, state } = fixture();
  notify({ conversationId: 'session-a', title: '项目进度' });
  Object.assign(state, { focused: true, minimized: true });
  notify({ conversationId: 'session-b' });
  Object.assign(state, { minimized: false, visible: false, language: 'en-US' });
  notify({ conversationId: 'session-c' });
  assert.equal(notices.length, 3);
  assert.deepEqual(opened, []);
  assert.deepEqual(notices[0].options, {
    title: '项目进度', body: '点击查看会话', silent: false,
  });
  assert.equal(notices[1].options.body, '点击查看会话');
  assert.equal(notices[2].options.title, 'WorkPai · Task completed');
  assert.equal(notices[2].options.body, 'Click to open the conversation');
  notices[1].emit('close', { reason: 'timedOut' });
  notices[1].emit('click');
  notices[1].emit('click');
  notices[0].emit('click');
  state.quitting = true;
  notices[2].emit('click');
  assert.deepEqual(opened, ['session-b', 'session-a']);
});

test('native notification failures are isolated and diagnostics omit conversation text', () => {
  const { notify, notices, failures, state } = fixture();
  for (const error of ['create', 'show', undefined]) {
    state.error = error;
    notify({ conversationId: 'session-main', title: 'private' });
  }
  notices[0].emit('failed', {}, 'private');
  assert.deepEqual(failures, [[], [], []]);
});
