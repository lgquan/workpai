import { app, BrowserWindow, ipcMain, nativeTheme, screen, shell, type IpcMainEvent, type Rectangle } from 'electron';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { initialBounds, layoutBounds } from './window-geometry.cjs';

const APP_NAME = 'DSH 屏幕语音通话';
interface CallTarget {
  url: URL;
  sessionId: string;
}

interface CallWindow {
  browser: BrowserWindow;
  compact: boolean;
  origin: string;
  sessionId: string;
}

type Reply =
  | { event: 'ready'; nonce: string }
  | { event: 'window-closed' }
  | { id: number; ok: true }
  | { id: number; ok: false; reason: string };
type SendReply = (message: Reply) => void;

let currentWindow: CallWindow | null = null;

function webUrl(value: unknown) {
  if (typeof value !== 'string') return null;
  const url = URL.parse(value);
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
  return url;
}

function callTarget(value: unknown): CallTarget | null {
  const url = webUrl(value);
  const fragment = new URLSearchParams(url?.hash.slice(1));
  const sessionId = fragment.get('screenVoiceSession')?.trim();
  return url && fragment.get('screenVoiceNative') === '1' && sessionId ? { url, sessionId } : null;
}

function trustedWindow(event: IpcMainEvent): CallWindow | null {
  if (!currentWindow || event.sender !== currentWindow.browser.webContents) return null;
  const frame = event.senderFrame;
  if (!frame || frame !== event.sender.mainFrame || webUrl(frame.url)?.origin !== currentWindow.origin) return null;
  return currentWindow;
}

function setCompact(window: CallWindow, compact: boolean) {
  if (window.compact === compact) return;
  const { browser } = window;
  const bounds = browser.getBounds();
  const workArea = screen.getDisplayMatching(bounds).workArea;
  browser.setBounds(layoutBounds(bounds, workArea, compact));
  window.compact = compact;
  browser.webContents.send('screen-voice:layout', compact);
}

function closeWindow() {
  const previous = currentWindow;
  currentWindow = null;
  previous?.browser.destroy();
}

function openInBrowser(value: string) {
  const url = webUrl(value);
  if (url) void shell.openExternal(url.href).catch(() => {});
}

function setPagePolicy(window: CallWindow) {
  const contents = window.browser.webContents;
  const fromCallOrigin = (value: string) => webUrl(value)?.origin === window.origin;
  contents.session.setPermissionCheckHandler((sender, permission, origin, details) => (
    sender === contents && permission === 'media' && details.isMainFrame &&
    details.mediaType === 'audio' && fromCallOrigin(origin)
  ));
  contents.session.setPermissionRequestHandler((sender, permission, callback, details) => {
    const mediaTypes = 'mediaTypes' in details ? details.mediaTypes : undefined;
    callback(sender === contents && permission === 'media' && details.isMainFrame &&
      fromCallOrigin(details.requestingUrl) && mediaTypes?.length === 1 && mediaTypes[0] === 'audio');
  });
  contents.on('will-navigate', (event) => {
    if (fromCallOrigin(event.url)) return;
    event.preventDefault();
    openInBrowser(event.url);
  });
  contents.on('will-redirect', (event) => {
    if (event.isMainFrame && !fromCallOrigin(event.url)) event.preventDefault();
  });
  contents.setWindowOpenHandler(({ url }) => {
    openInBrowser(url);
    return { action: 'deny' };
  });
}

function createWindow(target: CallTarget, bounds: Rectangle, send: SendReply) {
  const browser = new BrowserWindow({
    ...bounds,
    title: APP_NAME,
    show: false,
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      autoplayPolicy: 'no-user-gesture-required',
      backgroundThrottling: false,
      devTools: false,
      partition: 'screen-voice-call',
    },
  });
  const window: CallWindow = { browser, compact: false, origin: target.url.origin, sessionId: target.sessionId };
  browser.setContentProtection(true);
  browser.on('page-title-updated', (event) => event.preventDefault());
  browser.on('closed', () => {
    if (currentWindow !== window) return;
    currentWindow = null;
    send({ event: 'window-closed' });
  });
  browser.webContents.on('render-process-gone', () => {
    if (currentWindow === window && browser.isVisible()) browser.destroy();
  });
  setPagePolicy(window);
  return window;
}

async function openWindow(target: CallTarget, send: SendReply) {
  const workArea = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  const bounds = initialBounds(workArea);
  let window = currentWindow;
  if (window?.origin !== target.url.origin || window.sessionId !== target.sessionId) {
    closeWindow();
    window = createWindow(target, bounds, send);
    currentWindow = window;
    try {
      await window.browser.loadURL(target.url.href);
    } catch (error) {
      if (currentWindow === window) closeWindow();
      throw error;
    }
  }
  setCompact(window, false);
  window.browser.setBounds(bounds);
  window.browser.show();
  window.browser.focus();
}

function parseCommand(line: string) {
  try {
    const command: unknown = JSON.parse(line);
    if (!command || typeof command !== 'object' || !('id' in command) ||
        typeof command.id !== 'number' || !Number.isSafeInteger(command.id)) return null;
    return {
      id: command.id,
      action: 'action' in command ? command.action : undefined,
      url: 'url' in command ? command.url : undefined,
    };
  } catch {
    // Only complete, correlated commands from the parent can be acknowledged.
    return null;
  }
}

async function run() {
  const pipe = process.env.WORKPAI_SCREEN_VOICE_REALTIME_PIPE;
  const nonce = process.env.WORKPAI_SCREEN_VOICE_REALTIME_NONCE;
  delete process.env.WORKPAI_SCREEN_VOICE_REALTIME_NONCE;
  if (!pipe || !nonce) throw new Error('Missing DSH window connection');
  const connection = createConnection(pipe);
  connection.on('error', () => app.exit(1));
  connection.on('close', () => app.exit(0));
  await app.whenReady();
  nativeTheme.themeSource = 'light';
  ipcMain.on('screen-voice:set-compact', (event, compact: unknown) => {
    const window = trustedWindow(event);
    if (window && typeof compact === 'boolean') setCompact(window, compact);
  });
  ipcMain.on('screen-voice:close', (event) => {
    trustedWindow(event)?.browser.close();
  });
  const commands = createInterface({ input: connection, crlfDelay: Infinity });
  const send: SendReply = (message) => { connection.write(`${JSON.stringify(message)}\n`); };
  send({ event: 'ready', nonce });
  for await (const line of commands) {
    const command = parseCommand(line);
    if (!command) continue;
    const { id, action, url } = command;
    if (action === 'close') {
      closeWindow();
      send({ id, ok: true });
      continue;
    }
    const target = action === 'open' ? callTarget(url) : null;
    if (!target) {
      send({ id, ok: false, reason: '悬浮窗地址或命令无效。' });
      continue;
    }
    try {
      await openWindow(target, send);
      send({ id, ok: true });
    } catch (error) {
      // Electron navigation errors can include the authenticated URL.
      const code = error instanceof Error && 'code' in error && typeof error.code === 'string' && /^ERR_[A-Z_]+$/.test(error.code)
        ? ` (${error.code})`
        : '';
      send({ id, ok: false, reason: `无法加载 DSH 通话页面${code}。` });
    }
  }
}

app.setName(APP_NAME);
app.on('window-all-closed', () => {});
run().catch(() => app.exit(1));
