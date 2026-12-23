import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDesktopNative } from './marina-desktop-native.mjs';

// Exercise the real dispatcher and Win64 INPUT layout without injecting input
// into the developer's desktop. The test display spans physical x=-64..63.
function display(t) {
  const state = { tick: 1, foreground: '1', focus: 10n, target: 1 };
  const point = { x: -60, y: 10 };
  const packets = [], markers = [], takeovers = [];
  let now = 10;
  const api = {
    dpi: () => 1,
    metric: code => [-64, 0, 128, 128][code - 76],
    screen: () => 1, createDC: () => 1, bitmap: () => 1, select: () => 1,
    stretch: () => 1, copy: () => 128, release() {}, remove() {}, deleteDC() {}, stretchMode() {},
    monitor: () => 1, window: () => state.target, rect: () => 1,
    ancestor: hwnd => Number(hwnd) >= 10 ? 1 : hwnd,
    owner(hwnd, pid) {
      pid[0] = state.self ? process.pid : state.pid ?? process.pid + 4000;
      return 4;
    },
    affinity(hwnd, out) {
      out[0] = state.affinity;
      return state.affinity !== undefined;
    },
    style: (hwnd, index) => index === -16 ? state.editStyle : state.style,
    className(hwnd, buffer, length) {
      assert.equal(hwnd, state.focus);
      return buffer.write((state.className ?? '').slice(0, length - 1), 'utf16le') / 2;
    },
    threadInfo(thread, info) {
      assert.equal(info.readUInt32LE(), 72);
      info.writeUInt32LE(state.flags ?? 0, 4);
      info.writeBigUInt64LE(state.focus, 16);
      if (state.caret) {
        info.writeBigUInt64LE(state.caret.owner, 48);
        state.caret.rect.forEach((value, index) => info.writeInt32LE(value, 56 + index * 4));
      }
      return 1;
    },
    cursor(out) {
      Object.assign(out, point);
      return 1;
    },
    clip(out) {
      out.writeInt32LE(-64);
      out.writeInt32LE(64, 8);
      out.writeInt32LE(128, 12);
      return 1;
    },
    inputSource: () => ({ poll: () => state.input, close() {} }),
    movePoints: () => 0,
    tick: () => now,
    send(count, data, size) {
      assert.equal(size, 40);
      assert.equal(data.length, size * count);
      now++;
      const accepted = state.limit ?? count;
      state.limit = undefined;
      const batch = [];
      for (let i = 0; i < accepted; i++) {
        const item = data.subarray(i * size);
        if (item.readUInt32LE() === 1) {
          batch.push({ key: item.readUInt16LE(8), char: item.readUInt16LE(10), flags: item.readUInt32LE(12) });
          state.tick = item.readUInt32LE(16);
          assert.ok(item.readUInt32LE(24));
        } else {
          const flags = item.readUInt32LE(20);
          if (flags === 0xc001) {
            point.x = Math.floor(item.readInt32LE(8) / 512) - 64;
            point.y = Math.floor(item.readInt32LE(12) / 512);
          }
          if (flags === 2 || flags === 4) state.clicking = flags === 2;
          batch.push({ flags, delta: item.readInt32LE(16), ...point });
          state.tick = item.readUInt32LE(24);
          assert.ok(item.readUInt32LE(32));
        }
      }
      packets.push(batch);
      return accepted;
    },
  };
  const native = createDesktopNative({
    api, activity: () => state, unlocked: () => true,
    onPointer: marker => markers.push(marker), onTakeover: reason => takeovers.push(reason),
  });
  t.after(native.close);
  assert.equal(native.capture().focus, '10');
  return { native, state, api, packets, markers, takeovers };
}

const start = { x: -22, y: 4 };
const end = { x: 60, y: 102 };
const flags = batch => batch.map(item => item.flags);

test('capture preserves full physical resolution and opaque BGRA before encoding', t => {
  const { native, api } = display(t);
  api.metric = code => [-2200, -40, 3200, 128][code - 76];
  const frame = native.capture();
  assert.deepEqual(frame.bounds, { x: -2200, y: -40, width: 3200, height: 128 });
  assert.equal(frame.width, 3200);
  assert.equal(frame.height, 128);
  assert.equal(frame.data.length, 3200 * 128 * 4);
  assert.equal(frame.data.at(-1), 255);
});

test('a moving hand defers just the physical glide and keeps it cancellable', async t => {
  const { native, state, packets } = display(t);
  const grant = new AbortController();
  state.input = { moved: true };
  const attempt = native.glide(start, { foreground: '1', target: '1', signal: grant.signal });
  assert.equal(native.yielding, false);
  assert.equal(native.canEdit('1'), true);
  grant.abort();
  await assert.rejects(attempt, { name: 'AbortError' });
  assert.deepEqual(packets, []);
});

test('hand motion between the glide and landing invalidates the physical move', t => {
  const { native, state, packets } = display(t);
  state.input = { moved: true };
  assert.throws(() => native.land(start, '1', '1'), { code: 'STALE_FOREGROUND' });
  assert.deepEqual(packets, []);
  assert.equal(native.yielding, false);
});

test('double click, context click and both wheel axes only operate at the verified cursor', t => {
  const { native, packets, markers } = display(t);
  assert.throws(() => native.send({ kind: 'click', ...start }, '1', '1'), { code: 'STALE_FOREGROUND' });
  assert.equal(packets.length, 0);
  native.land(start, '1', '1');
  native.send({ kind: 'double_click', ...start }, '1', '1');
  native.land(end, '1', '1');
  native.send({ kind: 'right_click', ...end }, '1', '1');
  native.land(start, '1', '1');
  native.send({ kind: 'scroll', dx: -3, dy: 5, ...start }, '1', '1');
  native.land(end, '1', '1');
  native.send({ kind: 'scroll', delta: -120, ...end }, '1', '1');
  assert.deepEqual(packets.map(flags), [
    [0xc001], [2, 4, 2, 4], [0xc001], [8, 16], [0xc001], [2048, 4096], [0xc001], [2048],
  ]);
  assert.deepEqual(packets[5].map(item => item.delta), [600, -360]);
  assert.equal(packets[7][0].delta, -120);
  assert.equal(packets[0][0].x, start.x);
  assert.deepEqual(native.cursor(), end);
  assert.deepEqual(markers.map(marker => marker.kind), ['move', 'click', 'move', 'click', 'move', 'scroll', 'move', 'scroll']);
});

test('physical target checks reject screen gaps, clips, obscured points and display changes', t => {
  const { native, api, state, packets } = display(t);
  const click = { kind: 'click', ...start };
  assert.throws(() => native.send({ ...click, x: -65 }, '1', '1'), /范围/u);
  assert.throws(() => native.send(click, '1', '3'), { code: 'STALE_FOREGROUND' });
  state.self = true;
  assert.throws(() => native.send(click, '1', '1'), { code: 'STALE_FOREGROUND' });
  state.self = false;
  api.monitor = () => 0;
  assert.throws(() => native.send(click, '1', '1'), { code: 'STALE_FOREGROUND' });
  api.clip = () => 0;
  assert.throws(() => native.send(click, '1', '1'), /可达/u);
  api.metric = () => 256;
  assert.throws(() => native.send(click, '1', '1'), { code: 'STALE_FOREGROUND' });
  assert.deepEqual(packets, []);
});

test('the host can target the visible parent application but never its protected control surfaces', t => {
  const { native, state, packets } = display(t);
  const click = { kind: 'click', ...start };
  state.pid = process.ppid;
  for (const affinity of [undefined, 0x11, 1]) {
    state.affinity = affinity;
    assert.throws(() => native.send(click, '1', '1'), { code: 'STALE_FOREGROUND' });
    assert.throws(() => native.send({ kind: 'key', key: 'Enter' }, '1'), { code: 'STALE_FOREGROUND' });
  }
  state.affinity = undefined;
  state.style = 0x80008;
  assert.throws(() => native.send(click, '1', '1'), { code: 'STALE_FOREGROUND' });
  state.style = 0x100;
  native.land(start, '1', '1');
  native.send(click, '1', '1');
  state.affinity = 0;
  native.send(click, '1', '1');
  assert.equal(packets.length, 3);
});

test('key chords release in reverse order, Unicode text preserves pairs and no pointer marker leaks', t => {
  const { native, packets, markers } = display(t);
  native.send({ kind: 'hotkey', keys: ['Ctrl', 'Shift', 'ArrowLeft'] }, '1', undefined, { focus: '10' });
  native.send({ kind: 'key', key: 'Win' }, '1', undefined, { focus: '10' });
  native.send({ kind: 'type', text: '甲📝\r\nB' }, '1');
  assert.deepEqual(packets[0].map(item => item.key), [17, 16, 37, 37, 16, 17]);
  assert.deepEqual(flags(packets[0]), [0, 0, 1, 3, 2, 2]);
  assert.deepEqual(flags(packets[1]), [1, 3]);
  assert.deepEqual(flags(packets[2]), [4, 6, 4, 6, 4, 6, 4, 6, 4, 6]);
  const chars = packets[2].filter(item => item.flags === 4).map(item => item.char);
  assert.equal(String.fromCharCode(...chars), '甲📝\rB');
  assert.deepEqual(markers, []);
});

test('a keyboard batch can span system ticks, including a 32-bit clock rollover', t => {
  const { native, api, state, takeovers } = display(t);
  const send = api.send;
  const select = { kind: 'hotkey', keys: ['Ctrl', 'A'] };
  for (const [action, startTick, applied, endTick] of [
    [select, 483682390, 483682390, 483682406],
    [{ kind: 'type', text: '正文' }, 483682412, 483682428, 483682443],
    [select, 0xfffffff8, 8, 23],
  ]) {
    let clock = startTick;
    api.tick = () => clock;
    api.send = (...args) => {
      const count = send(...args);
      state.tick = applied;
      clock = endTick;
      return count;
    };
    native.send(action, '1');
    assert.equal(native.check(), '1');
  }
  assert.deepEqual(takeovers, []);
});

test('a keyboard batch cannot absorb physical input or a later last-input tick', t => {
  for (const mode of ['physical', 'after-send', 'later-poll']) {
    const { native, state, api, takeovers } = display(t);
    const send = api.send;
    let clock = 100;
    api.tick = () => clock;
    api.send = (...args) => {
      const count = send(...args);
      state.tick = 100;
      clock = 116;
      if (mode === 'physical') state.input = { keyboard: true };
      return count;
    };
    native.send({ kind: 'hotkey', keys: ['Ctrl', 'A'] }, '1', undefined, {
      onDispatch() {
        if (mode === 'after-send') state.tick = clock = 132;
      },
    });
    if (mode === 'later-poll') state.tick = 116;
    assert.throws(native.check);
    assert.deepEqual(takeovers, ['activity'], mode);
  }
});

test('stale focus, unavailable foreground and reserved or malformed keys are rejected', t => {
  const { native, state, packets } = display(t);
  for (const keys of [['Ctrl', 'Alt', 'Space'], ['Ctrl', 'Ctrl', 'X'], ['A', 'X'], ['Alt', 'Escape'], ['Win'], [, 'K']]) {
    assert.throws(() => native.send({ kind: 'hotkey', keys }, '1'));
  }
  const key = { kind: 'key', key: 'enter' };
  assert.throws(() => native.send(key, '1', undefined, { focus: undefined }), { code: 'STALE_FOREGROUND' });
  state.focus = 11n;
  assert.throws(() => native.send(key, '1', undefined, { focus: '10' }), { code: 'STALE_FOREGROUND' });
  state.self = true;
  assert.throws(() => native.send(key, '1', undefined, { focus: '11' }), { code: 'STALE_FOREGROUND' });
  state.foreground = '2';
  assert.throws(() => native.send(key, '1'), { code: 'STALE_FOREGROUND' });
  assert.deepEqual(packets, []);
});

test('the same focus HWND can change fields, lose its caret or open a menu before dispatch', t => {
  const { native, state, packets } = display(t);
  const before = native.capture();
  const text = { kind: 'type', text: 'hello' };
  const send = ({ focus, caret }) => native.send(text, '1', undefined, { focus, caret });
  state.caret = { owner: 10n, rect: [-1, 20, 0, 32] };
  assert.throws(() => send(before), { code: 'STALE_FOREGROUND' });
  const frame = native.capture();
  assert.equal(frame.caret, '10/-1/20/0/32');
  state.flags = 1; // The blinking phase alone does not move the target.
  send(frame);
  for (const flags of [2, 4, 8, 16]) {
    state.flags = flags;
    assert.throws(() => send(frame), { code: 'STALE_FOREGROUND' });
  }
  state.flags = 0;
  state.caret.rect = [-1, 90, 0, 102];
  assert.throws(() => send(frame), { code: 'STALE_FOREGROUND' });
  assert.throws(() => native.send({ kind: 'key', key: 'Enter' }, '1', undefined,
    { focus: frame.focus, caret: frame.caret }), { code: 'STALE_FOREGROUND' });
  state.caret = undefined;
  assert.throws(() => send(frame), { code: 'STALE_FOREGROUND' });
  assert.equal(packets.length, 1);
});

test('a frame whose insertion point moved during capture cannot authorize an action', t => {
  const { native, api, state } = display(t);
  state.caret = { owner: 10n, rect: [6, 10, 7, 30] };
  api.stretch = () => {
    state.caret.rect = [6, 70, 7, 90];
    return 1;
  };
  assert.throws(native.capture, { code: 'STALE_FOREGROUND' });
  assert.equal(native.capture().caret, '10/6/70/7/90');
});

test('own text can advance the caret but cannot continue in a different caret owner under one HWND', async t => {
  const { native, state, packets } = display(t);
  const action = { kind: 'type', text: 'X'.repeat(70) };
  const signal = new AbortController().signal;
  state.caret = { owner: 10n, rect: [1, 3, 2, 10] };
  const send = () => {
    const { focus, caret } = native.capture();
    return native.send(action, '1', undefined, { focus, caret, signal });
  };
  const first = send();
  state.caret.rect = [3, 14, 4, 21];
  await first;
  const second = send();
  state.caret.owner = 11n;
  await assert.rejects(second, { code: 'STALE_FOREGROUND' });
  assert.deepEqual(packets.map(batch => batch.length), [128, 12, 128]);
});

test('the input poll remembers an intervening foreground even after it closes', t => {
  const { native, state } = display(t);
  const before = native.foregroundRevision;
  state.foreground = '2';
  native.check();
  state.foreground = '1';
  native.check();
  native.check();
  assert.equal(native.foregroundRevision, before + 2);
});

test('the last character in a batch includes its accents, joiners and flag pair', async t => {
  const { native, packets } = display(t);
  const clusters = ['e\u0301', '👩🏽‍💻', '🇨🇳'];
  const chunks = clusters.map(cluster => '中'.repeat(63) + cluster);
  const text = chunks.join('') + '\r\n尾';
  const prefixes = [];
  const options = {
    signal: new AbortController().signal, focus: '10',
    checkText: prefix => prefixes.push(prefix),
    textProgress: { sent: 0, possible: 0, batches: 0 },
  };
  await native.send({ kind: 'type', text }, '1', undefined, options);
  const typed = packets.map(batch => batch.map(item => {
    if (item.flags === 4) return String.fromCharCode(item.char);
    return '';
  }).join(''));
  assert.deepEqual(typed, [...chunks, '\r尾']);
  assert.deepEqual(prefixes, chunks.map((_, i) => chunks.slice(0, i + 1).join('')));
  assert.deepEqual(options.textProgress, { sent: text.length - 1, possible: text.length - 1, batches: 4 });
});

test('text never sends a physical Enter to unknown, single-line or non-editable controls', t => {
  const { native, state, packets } = display(t);
  for (const [className, editStyle] of [
    ['Chrome_RenderWidgetHostHWND', 0x1004], ['Button', 0x1004], ['Edit', 0x1000],
    ['WindowsForms10.EDIT.app.0.abc', 4], ['RichEdit20W', 0], ['RichEdit20W', 0x804],
    ['RichEdit20W', 0x24], ['RichEdit20W', 0x08000004], ['', 4],
  ]) {
    Object.assign(state, { className, editStyle });
    native.send({ kind: 'type', text: '\r\n' }, '1');
    assert.deepEqual(packets.at(-1), [{ key: 0, char: 13, flags: 4 }, { key: 0, char: 13, flags: 6 }], className);
  }
  native.send({ kind: 'key', key: 'Enter' }, '1');
  assert.deepEqual(flags(packets.at(-1)), [0, 2]);
});

test('a focus change while checking multiline support blocks both text and Enter', t => {
  const { native, state, api, packets } = display(t);
  state.className = 'RichEdit50W';
  state.editStyle = 4;
  const readName = api.className;
  api.className = (...args) => {
    const size = readName(...args);
    state.focus = 11n;
    return size;
  };
  assert.throws(() => native.send({ kind: 'type', text: '正文\n' }, '1'), { code: 'STALE_FOREGROUND' });
  assert.equal(packets.length, 0);
});

test('multiline text sends Enter key events and releases an interrupted Enter', async t => {
  const { native, state, packets } = display(t);
  state.className = 'WindowsForms10.RichEdit20W.app.0.2579194_r8_ad1';
  state.editStyle = 0x56010044;
  const progress = { sent: 0, possible: 0, batches: 0 };
  await native.send({ kind: 'type', text: '第一行\r\n第二行' }, '1', undefined, { textProgress: progress });
  assert.deepEqual(packets[0].map(({ key, char, flags }) => ({ key, char, flags })), [
    { key: 0, char: 0x7b2c, flags: 4 }, { key: 0, char: 0x7b2c, flags: 6 },
    { key: 0, char: 0x4e00, flags: 4 }, { key: 0, char: 0x4e00, flags: 6 },
    { key: 0, char: 0x884c, flags: 4 }, { key: 0, char: 0x884c, flags: 6 },
    { key: 13, char: 0, flags: 0 }, { key: 13, char: 0, flags: 2 },
    { key: 0, char: 0x7b2c, flags: 4 }, { key: 0, char: 0x7b2c, flags: 6 },
    { key: 0, char: 0x4e8c, flags: 4 }, { key: 0, char: 0x4e8c, flags: 6 },
    { key: 0, char: 0x884c, flags: 4 }, { key: 0, char: 0x884c, flags: 6 },
  ]);
  assert.deepEqual(progress, { sent: 7, possible: 7, batches: 1 });

  const partial = display(t);
  partial.state.className = 'Edit';
  partial.state.editStyle = 0x1004;
  partial.state.limit = 1;
  assert.throws(() => partial.native.send({ kind: 'type', text: '\n' }, '1', undefined,
    { textProgress: { sent: 0, possible: 0, batches: 0 } }), /已停止桌面操作/u);
  assert.deepEqual(flags(partial.packets[0]), [0]);
  assert.deepEqual(flags(partial.packets[1]), [2]);
});

test('a grapheme larger than the packet budget fails before writing any prefix', async t => {
  const { native, packets } = display(t);
  const text = 'a'.repeat(70) + 'e' + '\u0301'.repeat(128);
  await assert.rejects(native.send({ kind: 'type', text }, '1', undefined,
    { signal: new AbortController().signal }), /组合字符/u);
  assert.equal(packets.length, 0);
});

test('interrupted text reports an exact batch boundary and a possible partial key-down', async t => {
  const { native, state, packets } = display(t);
  const options = {
    signal: new AbortController().signal, focus: '10',
    checkText: () => { state.limit = 3; },
    textProgress: { sent: 0, possible: 0, batches: 0 },
  };
  await assert.rejects(native.send({ kind: 'type', text: 'y'.repeat(75) }, '1', undefined, options));
  assert.deepEqual(options.textProgress, { sent: 64, possible: 66, batches: 2 });
  assert.deepEqual(packets.map(batch => batch.length), [128, 3, 1]);
  assert.deepEqual(flags(packets[2]), [6]);
});

test('a cancellation during the editor recheck prevents its remaining text from being sent', async t => {
  const { native, packets } = display(t);
  const halt = new AbortController();
  const options = {
    signal: halt.signal, checkText: () => halt.abort(),
    textProgress: { sent: 0, possible: 0, batches: 0 },
  };
  await assert.rejects(native.send({ kind: 'type', text: 'y'.repeat(101) }, '1', undefined, options),
    { name: 'AbortError' });
  assert.deepEqual(options.textProgress, { sent: 64, possible: 64, batches: 1 });
  assert.equal(packets.length, 1);
});

test('long insertions validate all text first and are interruptible between code point batches', async t => {
  const { native, state, packets } = display(t);
  const controller = new AbortController();
  const options = { signal: controller.signal, focus: '10' };
  const text = 'a'.repeat(63) + '📝' + 'b'.repeat(20);
  await assert.rejects(native.send({ kind: 'type', text: text + '\0' }, '1', undefined, options));
  assert.equal(packets.length, 0);
  const first = native.send({ kind: 'type', text }, '1', undefined, options);
  state.focus = 11n;
  await assert.rejects(first, { code: 'STALE_FOREGROUND' });
  assert.deepEqual(packets.map(batch => batch.length), [130]);
  state.focus = 10n;
  const second = native.send({ kind: 'type', text }, '1', undefined, options);
  controller.abort();
  await assert.rejects(second, { name: 'AbortError' });
  assert.deepEqual(packets.map(batch => batch.length), [130, 130]);
});

test('partial acceptance only releases the keys and buttons that Windows accepted', t => {
  const one = display(t);
  one.state.limit = 2;
  assert.throws(() => one.native.send({ kind: 'hotkey', keys: ['ctrl', 'shift', 'v'] }, '1'));
  assert.deepEqual(one.packets[1].map(item => item.key), [16, 17]);
  assert.deepEqual(flags(one.packets[1]), [2, 2]);
  assert.deepEqual(one.takeovers, ['unavailable']);
  const two = display(t);
  two.native.land(start, '1', '1');
  two.state.limit = 1;
  assert.throws(() => two.native.send({ kind: 'right_click', ...start }, '1', '1'));
  assert.deepEqual(two.packets.map(flags), [[0xc001], [8], [16]]);
});

test('a drag validates every waypoint before the down and preserves bends while held', async t => {
  const { native, state, packets } = display(t);
  const bend = { x: -15, y: 90 };
  for (const points of [[start], [start, start], [start, { x: 119, y: 10 }, end]]) {
    await assert.rejects(native.send({ kind: 'drag_path', points }, '1', '1'));
  }
  assert.deepEqual(packets, []);
  native.land(start, '1', '1');
  const drag = native.send({ kind: 'drag_path', points: [start, bend, end] }, '1', '1');
  assert.equal(native.holding, true);
  await drag;
  assert.equal(native.holding, false);
  assert.equal(state.clicking, false);
  assert.deepEqual(flags(packets[1]), [2]);
  assert.ok(packets.some(([item]) => item.x === bend.x && item.y === bend.y));
  assert.deepEqual(flags(packets.at(-1)), [4]);
  assert.deepEqual(native.cursor(), end);
});

test('aborting a drag releases in place and its late cleanup cannot release the next grip', async t => {
  const { native, packets } = display(t);
  const before = new AbortController(), after = new AbortController();
  native.land(start, '1', '1');
  const drag = native.send({ kind: 'drag', points: [start, end] }, '1', '1', { signal: before.signal });
  before.abort();
  assert.equal(native.holding, false);
  assert.deepEqual(packets.map(flags), [[0xc001], [2], [4]]);
  native.land(end, '1', '1');
  native.send({ kind: 'mouse_down', ...end }, '1', '1', { signal: after.signal });
  await assert.rejects(drag, { name: 'AbortError' });
  native.releaseHeld(before.signal);
  assert.equal(native.holding, true);
  native.send({ kind: 'move', ...start }, '1', '1', { signal: after.signal });
  native.send({ kind: 'mouse_up', ...start }, '1', '1', { signal: after.signal });
  assert.equal(native.holding, false);
  after.abort();
  assert.deepEqual(packets.map(flags).slice(3), [[0xc001], [2], [0xc001], [4]]);
});

test('an obscured drag endpoint, a takeover and a closed host each release once without moving', async t => {
  const one = display(t);
  one.native.land(start, '1', '1');
  const drag = one.native.send({ kind: 'drag', points: [start, end] }, '1', '1');
  one.state.target = 2;
  await assert.rejects(drag, { code: 'STALE_FOREGROUND' });
  assert.deepEqual(one.packets.map(flags), [[0xc001], [2], [4]]);
  for (const takeover of [true, false]) {
    const { native, packets, state, takeovers } = display(t);
    native.land(start, '1', '1');
    native.send({ kind: 'mouse_down', ...start }, '1', '1');
    if (takeover) {
      state.input = { keyboard: true };
      assert.throws(native.check);
      assert.deepEqual(takeovers, ['activity']);
    }
    native.close();
    assert.deepEqual(packets.map(flags), [[0xc001], [2], [4]]);
    assert.equal(native.holding, false);
  }
});
