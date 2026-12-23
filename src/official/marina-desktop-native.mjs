import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { desktopInputGuard, desktopInputSource, glidePointer, traceDrag } from './marina-desktop-input.mjs';
import { inputSize, inputText, keyboardBatch, partialReleases, pointerBatch, releaseButton } from './marina-desktop-batches.mjs';
import { desktopActivity, desktopUnlocked, foregroundApplication, hasApplicationWindow } from './windows-target.mjs';

let native;
function windows() {
  if (native) return native;
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Windows x64 is required.');
  const koffi = createRequire(import.meta.url)('koffi');
  const user = koffi.load('user32.dll');
  const gdi = koffi.load('gdi32.dll');
  const kernel = koffi.load('kernel32.dll');
  const point = koffi.struct({ x: 'int32_t', y: 'int32_t' });
  native = {
    dpi: user.func('intptr_t __stdcall SetThreadDpiAwarenessContext(intptr_t)'),
    metric: user.func('int __stdcall GetSystemMetrics(int)'),
    screen: user.func('uintptr_t __stdcall GetDC(uintptr_t)'),
    release: user.func('int __stdcall ReleaseDC(uintptr_t, uintptr_t)'),
    createDC: gdi.func('uintptr_t __stdcall CreateCompatibleDC(uintptr_t)'),
    deleteDC: gdi.func('int __stdcall DeleteDC(uintptr_t)'),
    bitmap: gdi.func('uintptr_t __stdcall CreateCompatibleBitmap(uintptr_t, int, int)'),
    select: gdi.func('uintptr_t __stdcall SelectObject(uintptr_t, uintptr_t)'),
    remove: gdi.func('int __stdcall DeleteObject(uintptr_t)'),
    stretchMode: gdi.func('int __stdcall SetStretchBltMode(uintptr_t, int)'),
    stretch: gdi.func('int __stdcall StretchBlt(uintptr_t, int, int, int, int, uintptr_t, int, int, int, int, uint32_t)'),
    copy: gdi.func('int __stdcall GetDIBits(uintptr_t, uintptr_t, uint32_t, uint32_t, void *, void *, uint32_t)'),
    monitor: user.func('__stdcall', 'MonitorFromPoint', 'uintptr_t', [point, 'uint32_t']),
    window: user.func('__stdcall', 'WindowFromPoint', 'uintptr_t', [point]),
    cursor: user.func('__stdcall', 'GetPhysicalCursorPos', 'int', [koffi.out(koffi.pointer(point))]),
    ancestor: user.func('uintptr_t __stdcall GetAncestor(uintptr_t, uint32_t)'),
    owner: user.func('uint32_t __stdcall GetWindowThreadProcessId(uintptr_t, _Out_ uint32_t *)'),
    affinity: user.func('int __stdcall GetWindowDisplayAffinity(uintptr_t, _Out_ uint32_t *)'),
    style: user.func('long __stdcall GetWindowLongW(uintptr_t, int)'),
    className: user.func('int __stdcall GetClassNameW(uintptr_t, void *, int)'),
    threadInfo: user.func('int __stdcall GetGUIThreadInfo(uint32_t, void *)'),
    title: user.func('int __stdcall GetWindowTextW(uintptr_t, void *, int)'),
    clip: user.func('int __stdcall GetClipCursor(void *)'),
    inputSource: desktopInputSource(user),
    movePoints: user.func('int __stdcall GetMouseMovePointsEx(uint32_t, const void *, void *, int, uint32_t)'),
    rect: user.func('int __stdcall GetWindowRect(uintptr_t, void *)'),
    tick: kernel.func('uint32_t __stdcall GetTickCount(void)'),
    send: user.func('uint32_t __stdcall SendInput(uint32_t, const void *, int)'),
  };
  return native;
}

// Coordinates in the voice host are physical pixels, including negative origins.
// Never change DPI awareness process-wide or across an async boundary.
function physical(api, run) {
  const previous = api.dpi(-4); // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
  if (!previous) throw new Error('无法读取桌面物理坐标。');
  try {
    return run();
  } finally {
    api.dpi(previous);
  }
}

function virtualScreen(api) {
  const bounds = { x: api.metric(76), y: api.metric(77), width: api.metric(78), height: api.metric(79) };
  if (bounds.width < 1 || bounds.height < 1) throw new Error('无法获取显示器范围。');
  return bounds;
}

function captureScreen(api, bounds) {
  // Preserve the native pixel grid used by the local host and visual model.
  const { width, height } = bounds;
  const screen = api.screen(0);
  let memory, bitmap;
  try {
    if (!screen) throw new Error('无法读取当前桌面。');
    memory = api.createDC(screen);
    bitmap = api.bitmap(screen, width, height);
    if (!memory || !bitmap) throw new Error('无法创建桌面画面。');
    const previous = api.select(memory, bitmap);
    if (!previous) throw new Error('无法选择桌面位图。');
    api.stretchMode(memory, 3); // COLORONCOLOR
    const copied = api.stretch(memory, 0, 0, width, height, screen,
      bounds.x, bounds.y, bounds.width, bounds.height, 0x40cc0020); // SRCCOPY | CAPTUREBLT
    api.select(memory, previous);
    const header = Buffer.alloc(40); // BITMAPINFOHEADER, top-down 32-bit BI_RGB
    header.writeUInt32LE(header.length);
    header.writeInt32LE(width, 4);
    header.writeInt32LE(-height, 8);
    header.writeUInt16LE(1, 12);
    header.writeUInt16LE(32, 14);
    const data = Buffer.alloc(width * height * 4);
    if (!copied || api.copy(screen, bitmap, 0, height, data, header, 0) !== height) {
      throw new Error('无法捕获桌面画面。');
    }
    // The high byte of BI_RGB is undefined. Publish an opaque BGRA image.
    for (let i = 3; i < data.length; i += 4) data[i] = 255;
    return { data, width, height, bounds };
  } finally {
    if (memory) api.deleteDC(memory);
    if (bitmap) api.remove(bitmap);
    if (screen) api.release(0, screen);
  }
}

function external(api, hwnd) {
  const pid = [0];
  if (!hwnd || !api.owner(hwnd, pid) || pid[0] === process.pid) return false;
  if (pid[0] !== process.ppid) return true;
  // Electron also owns the main application and embedded web page. Only
  // ordinary visible windows may be targeted. The call and glow have capture
  // protection and must never receive input meant for the pixels behind them.
  const affinity = [0];
  if (api.affinity(hwnd, affinity)) return affinity[0] === 0;
  // Windows can omit affinity on a normal non-layered window. A transparent
  // or topmost surface must never fall through to this exception.
  const style = api.style(hwnd, -20); // GWL_EXSTYLE
  return Boolean(style) && !(style & 0x80008); // WS_EX_LAYERED | WS_EX_TOPMOST
}

function atPoint(api, x, y) {
  if (!Number.isInteger(x) || !Number.isInteger(y) || !api.monitor({ x, y }, 0)) return '0';
  const hwnd = api.ancestor(api.window({ x, y }), 2); // GA_ROOT
  return external(api, hwnd) ? String(hwnd) : '0';
}

function keyboardTarget(api, foreground) {
  const info = Buffer.alloc(72); // GUITHREADINFO x64
  info.writeUInt32LE(info.length);
  if (!api.threadInfo(0, info)) return {};
  const flags = info.readUInt32LE(4);
  if (flags & 2) return {}; // GUI_INMOVESIZE
  const hwnd = info.readBigUInt64LE(16);
  if (!hwnd || String(api.ancestor(hwnd, 2)) !== foreground) return {};
  // A single host HWND can contain multiple editors. Use the native caret's
  // owner and client rectangle when supplied. GUI_CARETBLINKING is transient.
  const owner = info.readBigUInt64LE(48);
  if (owner && owner !== hwnd && String(api.ancestor(owner, 2)) !== foreground) return {};
  const caret = owner ? [owner, info.readInt32LE(56), info.readInt32LE(60),
    info.readInt32LE(64), info.readInt32LE(68)].join('/') : undefined;
  return { focus: String(hwnd), caret, menu: Boolean(flags & 0x1c) };
}

// A host window or a single-line field can interpret Enter as a submit.
// Only use VK_RETURN for writable native multiline fields that need it.
// RichEdit may discard Unicode CR even when ES_WANTRETURN is absent.
function paragraphEnter(api, focus) {
  if (!focus) return false;
  const hwnd = BigInt(focus);
  const style = api.style(hwnd, -16); // GWL_STYLE
  const unavailable = 0x08000000 | 0x800 | 0x20; // WS_DISABLED | ES_READONLY | ES_PASSWORD
  if (!(style & 4) || (style & unavailable)) return false; // ES_MULTILINE
  const buffer = Buffer.alloc(512);
  const size = api.className(hwnd, buffer, buffer.length / 2);
  if (!size || size >= buffer.length / 2 - 1) return false;
  const name = buffer.toString('utf16le', 0, size * 2);
  const type = /^WindowsForms[\d.]+\.([^.]+)\.app\./iu.exec(name)?.[1] ?? name;
  return /^RichEdit(?:20[AW]|50W)?$/iu.test(type) ||
    (/^Edit$/iu.test(type) && Boolean(style & 0x1000)); // ES_WANTRETURN
}

function verifyKeyboardTarget(api, hwnd, kind, options, continuing) {
  const current = keyboardTarget(api, hwnd);
  if (!external(api, BigInt(hwnd)) || !current.focus || (kind === 'type' && current.menu) ||
      (Object.hasOwn(options, 'focus') && options.focus !== current.focus)) stale('输入焦点已变化。');
  if (!Object.hasOwn(options, 'caret') || current.caret === options.caret) return;
  // After the first batch, wrapping and scrolling can legitimately move the
  // insertion point. It must still belong to the same caret window.
  if (continuing && current.caret && current.caret.split('/')[0] === options.caret?.split('/')[0]) return;
  stale('输入位置已变化。');
}

function stale(message) {
  const error = new Error(message);
  error.code = 'STALE_FOREGROUND';
  throw error;
}

function pointerTarget(api, { x, y }, bounds) {
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < bounds.x || x >= bounds.x + bounds.width ||
      y < bounds.y || y >= bounds.y + bounds.height) throw new Error('目标不在桌面范围内。');
  const clip = Buffer.alloc(16);
  if (!api.clip(clip) || x < clip.readInt32LE(0) || y < clip.readInt32LE(4) ||
      x >= clip.readInt32LE(8) || y >= clip.readInt32LE(12)) throw new Error('目标超出鼠标可达范围。');
  const target = atPoint(api, x, y);
  if (target === '0') stale('鼠标目标不可用。');
  return target;
}

// A sampling worker reads pixels only. The voice host alone monitors activity
// and owns the final synchronous observation immediately before a gesture.
export function sampleDesktop() {
  return captureFrame(windows(), desktopActivity, desktopUnlocked);
}

// One cancellation point per batch. Keep accents, emoji joiners and regional
// indicators together, while limiting the number of UTF-16 packets per call.
function textBatches(text) {
  const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  const batches = [];
  let start = 0, count = 0;
  for (const { index, segment } of graphemes.segment(text)) {
    if (segment.length > 128) throw new Error('单个组合字符过长，无法分段输入。');
    if (count === 64 || index + segment.length - start > 128) {
      batches.push(text.slice(start, index));
      start = index;
      count = 0;
    }
    count++;
  }
  batches.push(text.slice(start));
  return batches;
}

function captureFrame(api, activity, unlocked) {
  if (!unlocked()) throw new Error('当前桌面不可用。');
  const foreground = activity().foreground;
  const { focus, caret, menu } = keyboardTarget(api, foreground);
  const frame = physical(api, () => captureScreen(api, virtualScreen(api)));
  const after = keyboardTarget(api, foreground);
  if (activity().foreground !== foreground || after.focus !== focus || after.caret !== caret ||
      after.menu !== menu || !unlocked()) return;
  return { ...frame, foreground, focus, caret, menu };
}

export function createDesktopNative({ onTakeover, onYield, onPointer,
  api = windows(), activity = desktopActivity, unlocked = desktopUnlocked } = {}) {
  if (!unlocked()) throw new Error('当前桌面不可用。');
  function cursor() {
    // Both the polling timer and the send preflight must compare coordinates
    // in the same DPI context, even when called from a DPI-unaware Node host.
    return physical(api, () => {
      const point = {};
      if (!api.cursor(point)) throw new Error('无法读取鼠标位置。');
      return point;
    });
  }
  function movementTime(position, tick) {
    // GetMouseMovePointsEx expects negative display coordinates wrapped
    // into the unsigned 16-bit coordinate space.
    const search = Buffer.alloc(24);
    const result = Buffer.alloc(24);
    search.writeInt32LE(position.x & 0xffff);
    search.writeInt32LE(position.y & 0xffff, 4);
    search.writeUInt32LE(tick, 8);
    return physical(api, () => api.movePoints(24, search, result, 1, 1) === 1 && result.readUInt32LE(8) === tick);
  }
  function surface(foreground) {
    return physical(api, () => {
      const rect = Buffer.alloc(16);
      const pid = [0];
      const hwnd = BigInt(foreground);
      const thread = api.owner(hwnd, pid);
      if (!thread || !api.rect(hwnd, rect)) return;
      const { x, y, width, height } = virtualScreen(api);
      return [foreground, thread, pid[0], rect.toString('hex'), x, y, width, height].join('/');
    });
  }
  const first = activity();
  let foreground = first.foreground;
  let foregroundRevision = 0;
  const guard = desktopInputGuard({ point: cursor(), tick: first.tick, onYield, onPointer });
  const tag = randomBytes(4).readUInt32LE() || 1;
  const source = api.inputSource(tag);
  let checkedAt = Date.now();
  let closed = false;
  let lastBounds;
  let held;

  // Retry only outstanding key/button ups. Replaying the original batch
  // could insert text twice or deliver another click.
  function releaseInputs(bytes) {
    const count = bytes.length / inputSize;
    if (!count) return true;
    const accepted = api.send(count, bytes, inputSize);
    if (accepted === count) return true;
    const remaining = count - accepted;
    return api.send(remaining, bytes.subarray(accepted * inputSize), inputSize) === remaining;
  }

  // Release at the current cursor position, even if the old foreground or
  // coordinates are already invalid. An old command may never release a
  // button subsequently held by another command.
  function releaseHeld(signal) {
    if (!held || (signal && held.signal !== signal)) return;
    const pending = held;
    forgetHold();
    const time = (api.tick() - 1) >>> 0 || 1;
    if (!releaseInputs(releaseButton(time, tag))) {
      if (!closed) {
        close();
        onTakeover?.('unavailable');
      }
      return;
    }
    guard.sent({ kind: 'mouse_up', ...pending.position }, time);
  }

  function forgetHold() {
    held.signal?.removeEventListener('abort', held.abort);
    clearTimeout(held.timeout);
    held = undefined;
  }

  function hold(position, signal) {
    const pending = { position, signal };
    pending.abort = () => { if (held === pending) releaseHeld(); };
    pending.timeout = setTimeout(pending.abort, 10_000);
    pending.timeout.unref();
    held = pending;
    signal?.addEventListener('abort', pending.abort, { once: true });
  }

  function close() {
    if (closed) return;
    closed = true;
    clearInterval(watch);
    try {
      releaseHeld();
    } finally {
      source?.close();
    }
  }

  function takeover(reason) {
    close();
    onTakeover?.(reason);
    throw new Error('已停止桌面操作。');
  }

  function check() {
    if (closed) throw new Error('桌面操作已结束。');
    const now = Date.now();
    // Drop the original grant after sleep or a stalled host, even if the
    // desktop is already unlocked by the time the timer runs again.
    if (now - checkedAt > 5000 || now < checkedAt) takeover('unavailable');
    checkedAt = now;
    const current = activity({ wholeDesktop: true });
    // Preserve transitions observed by the input watch even if a transient
    // window closed before the next (less frequent) pixel sample.
    if (foreground !== current.foreground) {
      foreground = current.foreground;
      foregroundRevision++;
    }
    if (current.escape) takeover('escape');
    if (!unlocked()) takeover('locked');
    const reason = guard.observe({
      position: cursor(), activity: current, input: source?.poll() ?? {}, movementTime,
    });
    if (reason) takeover(reason);
    if (guard.yielding) releaseHeld();
    if (closed) throw new Error('桌面操作已结束。');
    return current.foreground;
  }

  function canEdit(hwnd) {
    return !guard.yielding && check() === hwnd && !guard.yielding;
  }

  function preflight(expectedForeground) {
    if (canEdit(expectedForeground) && expectedForeground !== '0') return;
    if (guard.yielding) {
      const error = new Error('正在确认控制快捷键。');
      error.code = 'DESKTOP_YIELD';
      throw error;
    }
    stale('前台窗口已切换。');
  }

  function screenBounds() {
    const bounds = virtualScreen(api);
    if (!lastBounds || Object.keys(bounds).some(key => bounds[key] !== lastBounds[key])) {
      stale('桌面范围已变化。');
    }
    return bounds;
  }

  function dispatch(action, hwnd, target, options, continuing = false) {
    const { signal } = options;
    options.guard?.();
    signal?.throwIfAborted();
    physical(api, () => {
      preflight(hwnd);
      const { kind, x, y } = action;
      if (held && (held.signal !== signal || (kind !== 'mouse_up' && kind !== 'move'))) {
        throw new Error('请先松开鼠标。');
      }
      if (!held && kind === 'mouse_up') throw new Error('鼠标已经松开。');
      const keyboard = kind === 'type' || kind === 'key' || kind === 'hotkey';
      const time = (api.tick() - 1) >>> 0 || 1;
      let bytes;
      if (keyboard) {
        const multiline = kind === 'type' && /[\r\n]/u.test(action.text);
        if (multiline && !Object.hasOwn(options, 'focus')) {
          options = { ...options, focus: keyboardTarget(api, hwnd).focus };
        }
        bytes = keyboardBatch(action, time, tag, multiline && paragraphEnter(api, options.focus));
      } else {
        const bounds = screenBounds();
        if (pointerTarget(api, action, bounds) !== target) stale('鼠标目标已变化。');
        bytes = pointerBatch(action, bounds, time, tag);
      }
      preflight(hwnd);
      signal?.throwIfAborted();
      if (kind === 'move' && !held && guard.moving) stale('用户正在移动鼠标，请重新观察。');
      if (keyboard) verifyKeyboardTarget(api, hwnd, kind, options, continuing);
      else if (kind !== 'move') {
        const actual = cursor();
        if (actual.x !== x || actual.y !== y || atPoint(api, x, y) !== target) {
          stale('鼠标已离开目标，请重新观察。');
        }
      }
      options.guard?.();
      const count = bytes.length / inputSize;
      const started = api.tick();
      const accepted = api.send(count, bytes, inputSize);
      const returned = api.tick();
      if (kind === 'type' && options.textProgress && accepted) {
        // A key-down alone may have inserted its UTF-16 unit. This bounds
        // what reached Windows, without making a claim about the editor.
        const progress = options.textProgress;
        progress.batches++;
        progress.possible = progress.sent + Math.ceil(accepted / 2);
        if (accepted === count) progress.sent = progress.possible;
      }
      if (accepted) options.onDispatch?.();
      if (accepted !== count) {
        releaseInputs(partialReleases(bytes, accepted));
        takeover('unavailable');
      }
      if (kind === 'mouse_down') hold({ x, y }, signal);
      else if (kind === 'mouse_up') forgetHold();
      else if (held) held.position = { x, y };
      // Windows may stamp keys at any point during SendInput. Keep the
      // exact observed tick, never a grace period for later polls. Unsigned
      // differences handle a DWORD rollover during the call.
      try {
        const applied = activity().tick;
        const duringSend = ((applied - started) >>> 0) <= ((returned - started) >>> 0);
        guard.sent(action, time, duringSend ? applied : undefined);
        if (kind === 'move' && !action.landing) {
          const actual = cursor();
          if (actual.x !== x || actual.y !== y) stale('鼠标未到达指定位置。');
        }
      } catch (error) {
        releaseHeld(signal);
        throw error;
      }
    });
  }

  async function typeText(text, hwnd, options) {
    // Validate and normalize once before the first SendInput.
    const value = inputText(text);
    let offset = 0;
    for (const part of textBatches(value)) {
      if (offset) {
        await wait(12, undefined, { signal: options.signal });
        if (options.checkText) await options.checkText(value.slice(0, offset));
      }
      dispatch({ kind: 'type', text: part }, hwnd, undefined, options, offset > 0);
      offset += part.length;
    }
  }

  async function drag(points, hwnd, target, options) {
    if (!Array.isArray(points) || points.length < 2 || points.length > 128) throw new Error('拖动路径无效。');
    const targets = physical(api, () => {
      const bounds = screenBounds();
      return Array.from(points, p => pointerTarget(api, p, bounds));
    });
    const start = points[0], end = points.at(-1);
    if (points.every(p => p.x === start.x && p.y === start.y)) throw new Error('拖动路径没有位移。');
    if (targets[0] !== target) stale('拖动起点已变化。');
    dispatch({ kind: 'mouse_down', x: start.x, y: start.y }, hwnd, target, options);
    const grip = held;
    if (!grip) throw new Error('拖动已中止。');
    try {
      await traceDrag(points, options.signal, move => {
        if (held !== grip) throw new Error('拖动已中止。');
        // Clicking a visible background window can activate it. Never follow
        // a different foreground change or an obscured destination.
        if (activity().foreground === target) hwnd = target;
        const under = physical(api, () => {
          if (atPoint(api, end.x, end.y) !== targets.at(-1)) stale('拖动目标已变化。');
          return atPoint(api, move.x, move.y);
        });
        dispatch(move, hwnd, under, options);
      });
      if (held !== grip) throw new Error('拖动已中止。');
      dispatch({ kind: 'mouse_up', x: end.x, y: end.y }, hwnd, targets.at(-1), options);
    } finally {
      if (held === grip) releaseHeld();
    }
  }

  const watch = setInterval(() => {
    try {
      check();
    } catch {
      if (!closed) {
        close();
        onTakeover?.('unavailable');
      }
    }
  }, 30);
  watch.unref();

  return {
    check, close, cursor, canEdit, releaseHeld,
    get yielding() { return guard.yielding; },
    get holding() { return !!held; },
    get foregroundRevision() { return foregroundRevision; },
    foreground: () => activity().foreground,
    application: foregroundApplication,
    hasApplicationWindow,
    // Ordinary input checks only need the foreground window's identity.
    status(hwnd) {
      const handle = BigInt(hwnd);
      if (!external(api, handle)) return;
      const pid = [0];
      const thread = api.owner(handle, pid);
      const text = Buffer.alloc(4096);
      const count = api.title(handle, text, text.length / 2);
      if (!thread || count === text.length / 2 - 1) return;
      return {
        owner: pid[0] + '/' + thread, surface: surface(hwnd), title: text.toString('utf16le', 0, count * 2),
        rootOwner: String(api.ancestor(handle, 3)), // GA_ROOTOWNER includes owned dialogs.
      };
    },
    target: (x, y) => physical(api, () => atPoint(api, x, y)),
    land(point, foreground, target, options = {}) {
      dispatch({ kind: 'move', x: point.x, y: point.y }, foreground, target, options);
    },
    async glide(landing, { foreground, target, signal, guard: authorize, avoid }) {
      // Only a physical gesture needs a quiet cursor. Skip intermediate
      // samples during hand motion and recheck the scene before landing.
      const available = () => {
        authorize?.();
        preflight(foreground);
        if (this.target(landing.x, landing.y) !== target) {
          stale('移动期间目标窗口已切换。');
        }
        return !guard.moving;
      };
      if (available()) await glidePointer(cursor(), landing, signal, action => {
        if (!available()) return;
        // Skip gaps between monitors and our own floating panel. Only the
        // destination may receive a click, after the host rechecks its pixels.
        const under = this.target(action.x, action.y);
        if (under !== '0') this.send(action, foreground, under);
      }, avoid);
      while (!available()) await wait(30, undefined, { signal });
    },
    capture() {
      const foreground = check();
      const frame = captureFrame(api, activity, unlocked);
      if (check() !== foreground || frame?.foreground !== foreground) {
        stale('前台窗口已切换，请重新观察。');
      }
      lastBounds = { ...frame.bounds };
      return frame;
    },
    send(action, hwnd, target, options = {}) {
      if (action.kind === 'drag' || action.kind === 'drag_path') return drag(action.points, hwnd, target, options);
      if (action.kind === 'type' && options.signal && action.text?.length > 64) {
        return typeText(action.text, hwnd, options);
      }
      try {
        dispatch(action, hwnd, target, options);
      } catch (error) {
        if (held && held.signal === options.signal) releaseHeld();
        throw error;
      }
    },
  };
}
