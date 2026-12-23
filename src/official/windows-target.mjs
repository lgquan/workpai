import { createRequire } from 'node:module';
import { desktopInputSource } from './marina-desktop-input.mjs';

function windowPropertyReader(koffi) {
  const shell = koffi.load('shell32.dll');
  const ole = koffi.load('ole32.dll');
  const initialize = ole.func('uint32_t __stdcall CoInitializeEx(void *, uint32_t)');
  const uninitialize = ole.func('void __stdcall CoUninitialize(void)');
  const clear = ole.func('long __stdcall PropVariantClear(void *)');
  const propertyStore = shell.func('long __stdcall SHGetPropertyStoreForWindow(uintptr_t, void *, _Out_ void **)');
  const release = koffi.proto('uint32_t __stdcall WorkPaiRelease(void *)');
  const getValue = koffi.proto('long __stdcall WorkPaiGetValue(void *, void *, void *)');
  // Windows encodes the first three GUID fields little-endian.
  // IID_IPropertyStore = 886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99
  const iid = Buffer.from('eb8e6d88f28c46448d02cdba1dbdcf99', 'hex');
  // PKEY_AppUserModel_ID = 9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3, PID 5
  const key = Buffer.from('55284c9f799f394ba8d0e1d42de1d5f305000000', 'hex');
  return handle => {
    const status = initialize(null, 2); // COINIT_APARTMENTTHREADED
    // RPC_E_CHANGED_MODE means this thread already belongs to another apartment.
    if (status > 1 && status !== 0x80010106) return;
    try {
      const store = [null];
      if (propertyStore(handle, iid, store) !== 0 || !store[0]) return;
      const table = koffi.decode(store[0], 'void *');
      const methods = koffi.decode(table, 'void *', 6);
      const value = Buffer.alloc(24); // PROPVARIANT, initialized to VT_EMPTY
      try {
        if (koffi.call(methods[5], getValue, store[0], key, value) === 0 && value.readUInt16LE() === 31) {
          return koffi.decode(value, 8, 'const char16_t *'); // VT_LPWSTR
        }
      } finally {
        clear(value);
        koffi.call(methods[2], release, store[0]);
      }
    } finally {
      if (status <= 1) uninitialize();
    }
  };
}

let native;
function windows() {
  if (native) return native;
  if (process.platform !== 'win32') throw new Error('Windows is required.');
  const koffi = createRequire(import.meta.url)('koffi');
  const user = koffi.load('user32.dll');
  const kernel = koffi.load('kernel32.dll');
  const sessions = koffi.load('wtsapi32.dll');
  const callback = koffi.proto('int __stdcall WorkPaiWindowProc(uintptr_t, intptr_t)');
  native = {
    readWindowAppId: windowPropertyReader(koffi),
    info: sessions.func('int __stdcall WTSQuerySessionInformationW(void *, uint32_t, uint32_t, _Out_ void **, _Out_ uint32_t *)'),
    free: sessions.func('void __stdcall WTSFreeMemory(void *)'),
    decode: koffi.decode,
    each: user.func('__stdcall', 'EnumWindows', 'int', [koffi.pointer(callback), 'intptr_t']),
    visible: user.func('int __stdcall IsWindowVisible(uintptr_t)'),
    minimized: user.func('int __stdcall IsIconic(uintptr_t)'),
    title: user.func('int __stdcall GetWindowTextW(uintptr_t, void *, int)'),
    owner: user.func('uint32_t __stdcall GetWindowThreadProcessId(uintptr_t, _Out_ uint32_t *)'),
    foreground: user.func('uintptr_t __stdcall GetForegroundWindow(void)'),
    activate: user.func('int __stdcall SetForegroundWindow(uintptr_t)'),
    ancestor: user.func('uintptr_t __stdcall GetAncestor(uintptr_t, uint32_t)'),
    keyState: user.func('int16_t __stdcall GetAsyncKeyState(int)'),
    lastInput: user.func('int __stdcall GetLastInputInfo(void *)'),
    approvalInput: desktopInputSource(user),
    open: kernel.func('uintptr_t __stdcall OpenProcess(uint32_t, int, uint32_t)'),
    path: kernel.func('int __stdcall QueryFullProcessImageNameW(uintptr_t, uint32_t, void *, _Inout_ uint32_t *)'),
    times: kernel.func('int __stdcall GetProcessTimes(uintptr_t, void *, void *, void *, void *)'),
    appId: kernel.func('long __stdcall GetApplicationUserModelId(uintptr_t, _Inout_ uint32_t *, void *)'),
    close: kernel.func('int __stdcall CloseHandle(uintptr_t)'),
  };
  return native;
}

function describe(handle, expectedTitle, allowCurrentProcess = false) {
  const api = windows();
  if (!api.visible(handle) || api.minimized(handle)) return;
  const text = Buffer.alloc(4096);
  const count = api.title(handle, text, text.length / 2);
  if (!count || count === text.length / 2 - 1) return;
  const title = text.toString('utf16le', 0, count * 2);
  if (expectedTitle !== undefined && expectedTitle !== title) return;
  const pid = [0];
  const thread = api.owner(handle, pid);
  if (!thread || pid[0] === process.ppid || (pid[0] === process.pid && !allowCurrentProcess)) return;
  const owner = api.open(0x1000, 0, pid[0]); // PROCESS_QUERY_LIMITED_INFORMATION
  if (!owner) return;
  try {
    const length = [text.length / 2];
    if (!api.path(owner, 0, text, length)) return;
    const path = text.toString('utf16le', 0, length[0] * 2);
    const started = Buffer.alloc(8);
    if (!api.times(owner, started, Buffer.alloc(8), Buffer.alloc(8), Buffer.alloc(8))) return;
    length[0] = text.length / 2;
    const appId = api.appId(owner, length, text) === 0 && length[0] > 1
      ? text.toString('utf16le', 0, (length[0] - 1) * 2) : undefined;
    return { hwnd: String(handle), title, pid: pid[0], thread, path, started: started.toString('hex'), appId };
  } finally {
    api.close(owner);
  }
}

function executableName(target) {
  return target.path.slice(target.path.lastIndexOf('\\') + 1).replace(/\.exe$/iu, '');
}

// Keep paths, other window titles and process identities local.
export function foregroundApplication(hwnd) {
  const target = describe(BigInt(hwnd));
  if (!target) return;
  return { name: executableName(target), started: target.started };
}

export function hasApplicationWindow(matches) {
  return listWindows().some(target => matches(executableName(target), target.title));
}

// Only pass titles and opaque picker tokens to the voice renderer. An HWND alone
// can be recycled, including while an approval dialog is open.
export function listWindows(title) {
  const result = [];
  windows().each(handle => {
    const window = describe(handle, title);
    if (window) result.push(window);
    return 1;
  }, 0);
  return result;
}

export function resolveWindow(title) {
  if (typeof title !== 'string' || !title.trim()) throw new Error('请指定完整的测试窗口标题。');
  const matches = listWindows(title);
  if (matches.length !== 1) throw new Error('找不到唯一可用的目标窗口，请核对标题和窗口状态。');
  return matches[0];
}

function sameOwner(target, actual) {
  return actual && actual.hwnd === target.hwnd && actual.pid === target.pid && actual.started === target.started &&
    actual.thread === target.thread && actual.path === target.path && actual.appId === target.appId;
}

export function checkWindow(target) {
  if (!sameOwner(target, describe(BigInt(target.hwnd), target.title))) {
    throw new Error('目标窗口已变化，请重新选择。');
  }
}

let focusApi;
function voiceFocusWindows() {
  if (focusApi) return focusApi;
  const api = windows();
  const koffi = createRequire(import.meta.url)('koffi');
  const user = koffi.load('user32.dll');
  const callback = koffi.pointer(koffi.proto(
    'void __stdcall WorkPaiForegroundProc(uintptr_t, uint32_t, uintptr_t, int32_t, int32_t, uint32_t, uint32_t)'));
  const watch = user.func('__stdcall', 'SetWinEventHook', 'uintptr_t',
    ['uint32_t', 'uint32_t', 'uintptr_t', callback, 'uint32_t', 'uint32_t', 'uint32_t']);
  const unwatch = user.func('int __stdcall UnhookWinEvent(uintptr_t)');
  const foregroundEvent = 3; // EVENT_SYSTEM_FOREGROUND, delivered on the main thread.
  const root = hwnd => BigInt((hwnd && api.ancestor(hwnd, 2)) || hwnd); // GA_ROOT
  focusApi = {
    foreground: () => root(api.foreground()),
    inspect: hwnd => describe(hwnd, undefined, true),
    activate: api.activate,
    observe(listener) {
      const handler = koffi.register((_hook, _event, hwnd) => listener?.(root(hwnd)), callback);
      let hook;
      try {
        hook = watch(foregroundEvent, foregroundEvent, 0, handler, 0, 0, 0);
      } finally {
        if (!hook) koffi.unregister(handler);
      }
      if (!hook) return;
      return () => {
        // If Windows still owns the callback, keep its slot alive but inert.
        listener = undefined;
        if (unwatch(hook)) koffi.unregister(handler);
      };
    },
  };
  return focusApi;
}

// A click in Chromium's child window can activate the panel without sending
// WM_MOUSEACTIVATE to the BrowserWindow. Track only the last actual foreground.
export function trackVoiceFocus(browser, { mainWindow, api } = {}) {
  const overlay = browser.getNativeWindowHandle().readBigUInt64LE();
  let previous, settling;
  function isMain(hwnd) {
    return mainWindow && !mainWindow.isDestroyed() &&
      mainWindow.getNativeWindowHandle().readBigUInt64LE() === hwnd;
  }
  function inspect(hwnd) {
    try {
      if (!hwnd || hwnd === overlay) return;
      const target = api.inspect(hwnd);
      // The main window shares Electron's PID with the panel and glow.
      // Only hand back to the exact live main window within this process.
      if (target?.pid === process.pid && !isMain(hwnd)) return;
      return target;
    } catch { return undefined; }
  }
  function remember() {
    const active = api.foreground();
    if (active === overlay) return;
    previous = inspect(active);
    return Boolean(previous);
  }
  function changed(hwnd) {
    clearTimeout(settling);
    if (hwnd === overlay) return;
    // A delayed foreground notification cannot nominate a background window.
    previous = hwnd === api.foreground() ? inspect(hwnd) : undefined;
    // A modal window may be visible only after its activation event. Retry
    // observation once while it is still the actual foreground.
    if (!previous && api.foreground() !== overlay) {
      settling = setTimeout(() => {
        if (hwnd === api.foreground()) previous = inspect(hwnd);
      }, 80);
    }
  }
  try {
    api ??= voiceFocusWindows();
    const dispose = api.observe(changed);
    if (!dispose) return;
    browser.once('closed', () => {
      clearTimeout(settling);
      dispose();
    });
  } catch { return; } // Ordinary voice calls can run without the native bridge.
  browser.hookWindowMessage(0x0021, remember);
  // The foreground hook can run during a transition and miss the main
  // window. WM_ACTIVATE identifies the window yielding to this mouse click.
  browser.hookWindowMessage(0x0006, (state, other) => {
    if (state.readUInt16LE() !== 2) return; // WA_CLICKACTIVE
    const hwnd = other.readBigUInt64LE();
    if (isMain(hwnd) && api.foreground() === overlay) previous = inspect(hwnd);
  });
  browser.on('blur', () => {
    previous = undefined;
    remember();
  });
  browser.on('focus', () => {
    if (!previous) return;
    // A tab or its progress can change while the browser is in front. Pin
    // the title at panel activation, then require it to match at handoff.
    const current = inspect(BigInt(previous.hwnd));
    previous = sameOwner(previous, current) ? current : undefined;
  });
  return {
    remember,
    restore() {
      const active = api.foreground();
      if (active !== overlay) return active ? 'already-away' : 'no-foreground';
      if (!previous) return 'no-target';
      const target = previous;
      previous = undefined;
      const hwnd = BigInt(target.hwnd);
      const current = inspect(hwnd);
      if (!sameOwner(target, current) || current.title !== target.title) return 'changed';
      if (api.foreground() !== overlay) return 'switched';
      api.activate(hwnd);
      return api.foreground() === hwnd ? 'restored' : 'denied';
    },
  };
}

// Edge and other multi-profile apps can identify each window separately.
// Only query the selected HWND when connecting, never during the focus poll.
export function windowAppId(target) {
  checkWindow(target);
  return windows().readWindowAppId(BigInt(target.hwnd)) || target.appId;
}

// Worker sessions can outlive the voice UI. Check the current interactive
// session independently, including while no command is being dispatched.
export function desktopUnlocked(api = windows()) {
  const data = [null], size = [0];
  if (!api.info(null, 0xffffffff, 25, data, size)) return false; // WTSSessionInfoEx
  try {
    // A disconnected remote desktop can still report UNLOCK. Require both
    // SessionState == WTSActive and SessionFlags == WTS_SESSIONSTATE_UNLOCK.
    return size[0] >= 20 && api.decode(data[0], 'uint32_t') === 1 &&
      api.decode(data[0], 12, 'int32_t') === 0 && api.decode(data[0], 16, 'int32_t') === 1;
  } finally {
    api.free(data[0]);
  }
}

// No injection tag is exempt here. If another consumer owns the devices this
// returns undefined, and the window session treats any input as intervention.
export function watchApprovalInput() {
  return windows().approvalInput();
}

// Detect a user's intervention without recording keys, pointer positions or text.
export function desktopActivity({ wholeDesktop = false, includeOwner = false } = {}, api = windows()) {
  const input = Buffer.alloc(8);
  input.writeUInt32LE(input.length);
  if (!api.lastInput(input)) throw new Error('无法判断桌面接管状态。');
  const foreground = api.foreground();
  // UIA can transiently make the editor child the foreground HWND during scroll.
  const root = foreground && api.ancestor(foreground, 2); // GA_ROOT
  const alt = api.keyState(18) < 0;
  const state = { tick: input.readUInt32LE(4), foreground: String(root || foreground),
    escape: api.keyState(27) < 0, clicking: api.keyState(1) < 0 || api.keyState(2) < 0,
    switching: api.keyState(91) < 0 || api.keyState(92) < 0 };
  if (includeOwner) {
    const pid = [0];
    if (foreground && api.owner(root || foreground, pid)) state.foregroundPid = pid[0];
  }
  if (!wholeDesktop) return { ...state, switching: alt || state.switching };
  // Ctrl and Alt alone freeze input until the pause shortcut is resolved.
  // Shift, Tab, the Windows keys and additional mouse buttons are takeovers.
  state.modifier = alt || api.keyState(17) < 0;
  state.switching ||= api.keyState(16) < 0 || api.keyState(9) < 0;
  state.clicking ||= [4, 5, 6].some(key => api.keyState(key) < 0);
  return state;
}
