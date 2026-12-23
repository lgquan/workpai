import { createRequire } from 'node:module';
import { release } from 'node:os';
import { fileURLToPath } from 'node:url';
import { annotationLifetime, annotationShapes } from './marina-annotation.mjs';

const pauseShortcut = 'Control+Alt+Space';
const stopShortcut = 'Escape';
const displayEvents = ['display-added', 'display-removed', 'display-metrics-changed'];
const pointerLifetime = 1150;
const overlayPage = fileURLToPath(new URL('./marina-overlay.html', import.meta.url));
const overlayPreload = fileURLToPath(new URL('./marina-overlay.cjs', import.meta.url));

function parseMessage(text) {
  if (typeof text !== 'string') return;
  try { return JSON.parse(text); }
  catch { /* The voice host validates the original frame independently. */ }
}

function windowsFeedback() {
  const koffi = createRequire(import.meta.url)('koffi');
  const user = koffi.load('user32.dll');
  const key = user.func('int16_t __stdcall GetAsyncKeyState(int)');
  const affinity = user.func('int __stdcall GetWindowDisplayAffinity(uintptr_t, _Out_ uint32_t *)');
  return {
    shortcutHeld: () => [17, 18, 32].some(code => key(code) < 0),
    excluded(browser) {
      const value = [0];
      return affinity(browser.getNativeWindowHandle().readBigUInt64LE(), value) && value[0] === 0x11;
    },
  };
}

// The only inputs are state, observed pointer events and annotations. The layers have
// no voice stream, microphone or control IPC capabilities.
function createGlow({ screen, BrowserWindow }, native) {
  const layers = new Map();
  let state;
  let pointing, timeout, annotated = false;

  const canPoint = mode => mode === 'waiting' || mode === 'thinking';

  function clearPointer() {
    if (!pointing) return;
    clearTimeout(timeout);
    send(pointing, { kind: 'clear' });
    pointing = undefined;
    annotated = false;
  }

  function dispose() {
    clearPointer();
    for (const event of displayEvents) screen.off(event, refresh);
    for (const layer of layers.values()) layer.browser.destroy();
    layers.clear();
    state = undefined;
  }

  function send(layer, message) {
    if (layer.ready && !layer.browser.isDestroyed()) layer.browser.webContents.send('marina:glow', message);
  }

  async function add(display) {
    // An exact fullscreen layer can demote the floating call behind Chrome
    // when Pause is clicked on Windows. Keep the bottom edge one DIP inside.
    const bounds = { ...display.bounds, height: Math.max(1, display.bounds.height - 1) };
    const browser = new BrowserWindow({
      ...bounds, show: false, frame: false, transparent: true, hasShadow: false, skipTaskbar: true,
      focusable: false, resizable: false, movable: false, fullscreenable: false, alwaysOnTop: true,
      webPreferences: { preload: overlayPreload, nodeIntegration: false, sandbox: true, contextIsolation: true },
    });
    const layer = { browser, bounds, ready: false };
    layers.set(display.id, layer);
    browser.setIgnoreMouseEvents(true);
    function dropLayer() {
      layer.ready = false;
      if (pointing === layer) clearPointer();
      if (!browser.isDestroyed()) browser.destroy();
    }
    browser.webContents.on('render-process-gone', dropLayer);
    browser.on('unresponsive', dropLayer);
    browser.on('hide', () => {
      if (pointing === layer) clearPointer();
    });
    browser.on('closed', () => {
      if (pointing === layer) clearPointer();
      if (layers.get(display.id) === layer) layers.delete(display.id);
    });
    try {
      browser.setContentProtection(true);
      await browser.loadFile(overlayPage);
      if (browser.isDestroyed()) return;
      browser.setBounds(bounds);
      browser.showInactive();
      // Chromium applies display affinity after showing the HWND. A black
      // capture would hide the whole target, so require WDA_EXCLUDEFROMCAPTURE.
      for (let attempt = 0; !native.excluded(browser); attempt++) {
        if (attempt >= 24) return browser.destroy();
        await new Promise(resolve => setTimeout(resolve, 20));
        if (browser.isDestroyed()) return;
      }
      layer.ready = true;
      send(layer, { state });
    } catch {
      if (!browser.isDestroyed()) browser.destroy();
    }
  }

  function refresh() {
    clearPointer();
    for (const layer of layers.values()) layer.browser.destroy();
    layers.clear();
    for (const display of screen.getAllDisplays()) void add(display).catch(() => dispose());
  }

  function update(next) {
    if (state === next) return;
    if (!canPoint(next)) clearPointer();
    if (!state && next !== 'paused') {
      state = next;
      for (const event of displayEvents) screen.on(event, refresh);
      refresh();
    } else if (state) {
      state = next;
      for (const layer of layers.values()) send(layer, { state });
    }
  }

  function pointer({ kind, x, y, shape, width, height, label }) {
    if (!canPoint(state)) return;
    if (kind === 'clear') return clearPointer();
    const annotation = kind === 'annotation';
    if (annotation) {
      if (shape === 'clear') {
        if (annotated) clearPointer();
        return;
      }
      if (!annotationShapes.includes(shape) || !Number.isInteger(width) || !Number.isInteger(height) ||
          width < 1 || height < 1 || typeof label !== 'string' || Array.from(label).length > 48 ||
          (shape === 'label') !== Boolean(label)) return;
    } else if (!['target', 'move', 'click', 'scroll'].includes(kind)) return;
    if (!Number.isInteger(x) || !Number.isInteger(y)) return clearPointer();
    const target = screen.screenToDipPoint({ x, y });
    const display = screen.getDisplayNearestPoint(target);
    const layer = layers.get(display.id);
    if (!layer?.ready || layer.browser.isDestroyed() || !layer.browser.isVisible()) return clearPointer();
    const left = target.x - layer.bounds.x;
    const top = target.y - layer.bounds.y;
    if (left < 0 || left >= layer.bounds.width || top < 0 || top >= layer.bounds.height) return clearPointer();

    if (pointing && pointing !== layer) send(pointing, { kind: 'clear' });
    pointing = layer;
    annotated = annotation;
    clearTimeout(timeout);
    timeout = setTimeout(clearPointer, annotation ? annotationLifetime : pointerLifetime);
    if (annotation) {
      send(layer, {
        kind, x: left, y: top, shape, label,
        width: Math.round(width / display.scaleFactor), height: Math.round(height / display.scaleFactor),
      });
      return;
    }
    send(layer, { kind, x: left, y: top, arrow: kind === 'target' });
  }

  return { update, pointer, dispose };
}

export function createDesktopFeedback({ screen, BrowserWindow, globalShortcut, control, notify,
  native, canExclude = Number(release().split('.')[2]) >= 19041 }) {
  let glow;
  let registered;
  let mode;
  let held;
  let resuming = false;
  const suspended = () => mode === 'paused' || mode === 'disconnected';

  function dispose() {
    clearInterval(held);
    held = undefined;
    resuming = false;
    mode = undefined;
    if (registered?.pause) globalShortcut.unregister(pauseShortcut);
    if (registered?.stop) globalShortcut.unregister(stopShortcut);
    registered = undefined;
    glow?.dispose();
    glow = undefined;
  }

  function sendControl(action) {
    if (!registered) return;
    try { control(action); }
    catch { return dispose(); } // The host may have exited before the stream's terminal frame.
    if (action === 'stop') dispose();
  }

  function toggle() {
    if (held || !registered) return;
    resuming = suspended();
    // Never reopen the native controller while Ctrl/Alt are still held, and
    // coalesce repeated WM_HOTKEY events from the same physical press.
    held = setInterval(() => {
      if (native.shortcutHeld()) return;
      clearInterval(held);
      held = undefined;
      if (resuming && suspended()) notify('resume');
      resuming = false;
    }, 30);
    if (!resuming) sendControl('pause');
  }

  function register(key, callback) {
    try { return globalShortcut.register(key, callback); }
    catch { return false; }
  }

  function request(text) {
    const message = parseMessage(text);
    if (message?.type !== 'operation.control' || message.action !== 'desktop') return;
    if (registered) return;
    try { native ??= windowsFeedback(); }
    catch { /* Keep voice, Esc and the floating controls available without native APIs. */ }
    if (native && canExclude) glow = createGlow({ screen, BrowserWindow }, native);
    registered = { stop: register(stopShortcut, () => sendControl('stop')), pause: !!native && register(pauseShortcut, toggle) };
    notify('shortcuts', registered);
    glow?.update('connecting');
  }

  function receive(text) {
    if (!registered) return;
    const message = parseMessage(text);
    if (message?.type === 'desktop.pointer') return glow?.pointer(message);
    if (message?.type !== 'operation.state') return;
    mode = message.desktop?.mode;
    if (!message.active || message.stopped || (!suspended() && mode !== 'desktop')) return dispose();
    // A retry uses resume within the same control session. Keep Esc and the
    // pause shortcut registered while disconnected, with the glow hidden.
    if (suspended()) return glow?.update('paused');
    resuming = false;
    if (message.mode === 'hold') glow?.update('connecting');
    else glow?.update(message.desktop.activity || 'waiting');
  }

  return { request, receive, dispose };
}
