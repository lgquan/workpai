import { app, BrowserWindow, dialog, ipcMain, Menu, safeStorage, shell } from 'electron';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRuntime, defaultModel } from './runtime.js';
import { savedState, sendInput, settingsInput } from './contract.js';
import type { SavedState, SentState, VisibleState } from './contract.js';

interface DesktopShell {
  shellIcon(): string;
  createShellTray(window: BrowserWindow): Electron.Tray;
}

const dataRoot = resolve(process.env.WORKPAI_DATA_DIR || join(homedir(), '.workpai'), 'desktop');
const chromiumData = join(dataRoot, 'chromium');
const officialEndpoint = 'https://api.deepseek.com';
const stateFile = join(dataRoot, 'state.json');
const rendererPath = fileURLToPath(new URL('../../dist/renderer/index.html', import.meta.url));
const rendererUrl = pathToFileURL(rendererPath).href;
const runtime = createRuntime({ dataRoot });
let window: BrowserWindow;
let tray: Electron.Tray | undefined;
let quitting = false;
let activeTurn: Promise<SentState> | undefined;
let writes: Promise<unknown> = Promise.resolve();
let state: SavedState = {
  settings: { model: defaultModel, endpoint: '', workspace: join(dataRoot, 'workspace') },
  conversations: [],
};

function modelUrl(endpoint: string) {
  const url = URL.parse(endpoint || process.env.DEEPSEEK_BASE_URL || officialEndpoint);
  if (url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url;
}

function credentialOrigin(settings: SavedState['settings']) {
  return settings.keyOrigin ?? URL.parse(settings.endpoint || officialEndpoint)?.origin;
}

function environmentKey(endpoint: string) {
  const origin = modelUrl(endpoint)?.origin;
  return origin && origin === modelUrl('')?.origin ? process.env.DEEPSEEK_API_KEY : undefined;
}

function storedKey(settings: SavedState['settings']) {
  const origin = modelUrl(settings.endpoint)?.origin;
  if (origin && credentialOrigin(settings) === origin) return settings.key;
}

function visibleState(): VisibleState {
  const { key, keyOrigin, ...settings } = state.settings;
  const hasApiKey = Boolean(storedKey(state.settings) || environmentKey(settings.endpoint));
  return { settings: { ...settings, hasApiKey }, conversations: state.conversations };
}

function changeState(update: (current: SavedState) => SavedState) {
  const result = writes.then(async () => {
    const next = update(state);
    const temporary = join(dataRoot, `state-${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, JSON.stringify(next), { mode: 0o600 });
      await rename(temporary, stateFile);
      state = next;
    } finally {
      await rm(temporary, { force: true }).catch(() => {});
    }
    return visibleState();
  });
  writes = result.catch(() => {});
  return result;
}

function addHandler(name: 'load' | 'settings' | 'workspace' | 'send' | 'open-link', handler: (value: unknown) => unknown) {
  ipcMain.handle(`workpai:${name}`, async (event, value: unknown) => {
    const frame = event.senderFrame;
    if (event.sender !== window?.webContents || frame?.url !== rendererUrl || frame.parent) {
      throw new Error('请求来源无效。');
    }
    if (quitting) throw new Error('应用正在退出。');
    return handler(value);
  });
}

async function saveSettings(input: unknown) {
  const parsed = settingsInput.safeParse(input);
  if (!parsed.success) throw new Error('设置值无效。');
  const { model, workspace, apiKey } = parsed.data;
  const endpoint = parsed.data.endpoint.trim();
  if (!model.trim()) throw new Error('请输入模型名称。');
  const url = modelUrl(endpoint);
  if (!url) throw new Error('请输入有效的 HTTP 或 HTTPS 模型端点。');
  if (!isAbsolute(workspace) || !(await stat(workspace).catch(() => null))?.isDirectory()) {
    throw new Error('请选择一个存在的工作目录。');
  }
  let key: string | undefined;
  if (apiKey.trim()) {
    if (!await safeStorage.isAsyncEncryptionAvailable()) throw new Error('系统凭据加密不可用。');
    key = (await safeStorage.encryptStringAsync(apiKey.trim())).toString('base64');
  }
  return changeState(current => {
    if (!key && current.settings.key && credentialOrigin(current.settings) !== url.origin) {
      throw new Error('更改 API 地址后，请填写新端点的 API Key。');
    }
    const stored = key ?? current.settings.key;
    return {
      ...current,
      settings: { model: model.trim(), endpoint, workspace, key: stored, keyOrigin: stored ? url.origin : undefined },
    };
  });
}

async function send(input: unknown) {
  if (activeTurn) throw new Error('上一条消息仍在处理中。');
  const parsed = sendInput.safeParse(input);
  if (!parsed.success || !parsed.data.text.trim()) throw new Error('消息无效。');
  const { text, conversationId } = parsed.data;
  const existing = state.conversations.find(conversation => conversation.id === conversationId);
  if (conversationId && !existing) throw new Error('找不到该会话。');
  const id = existing?.id ?? randomUUID();
  const { model, endpoint, workspace } = state.settings;
  const key = storedKey(state.settings);
  const turn = (async () => {
    const apiKey = key
      ? (await safeStorage.decryptStringAsync(Buffer.from(key, 'base64'))).result
      : environmentKey(endpoint) || '';
    return runtime.send({
      text: text.trim(), sessionId: existing?.sessionId, settings: { model, endpoint, workspace, apiKey },
    }, chunk => {
      if (window && !window.isDestroyed()) window.webContents.send('workpai:reply', chunk);
    });
  })().then(result => changeState(current => {
    const timestamp = Date.now();
    const conversation: SavedState['conversations'][number] = {
      id,
      sessionId: result.sessionId,
      title: existing?.title ?? text.trim().replace(/\s+/g, ' ').slice(0, 48),
      updatedAt: timestamp,
      messages: [
        ...(existing?.messages ?? []),
        { role: 'user', text: text.trim() },
        { role: 'assistant', text: result.text, usage: result.usage },
      ],
    };
    return { ...current, conversations: [conversation, ...current.conversations.filter(entry => entry.id !== id)] };
  })).then(result => ({ ...result, conversationId: id }));
  activeTurn = turn;
  try {
    return await turn;
  } finally {
    activeTurn = undefined;
  }
}

function showWindow() {
  if (!window || window.isDestroyed() || quitting) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

function createWindow(icon: string) {
  window = new BrowserWindow({
    title: 'WorkPai',
    icon,
    width: 1160,
    height: 780,
    minWidth: 620,
    minHeight: 520,
    backgroundColor: '#f7f8fc',
    autoHideMenuBar: true,
    webPreferences: {
      preload: fileURLToPath(new URL('./preload.cjs', import.meta.url)),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.on('close', event => {
    if (quitting || !tray) return;
    event.preventDefault();
    window.hide();
  });
  return window.loadFile(rendererPath);
}

app.on('before-quit', event => {
  if (quitting) return;
  event.preventDefault();
  quitting = true;
  void runtime.close().catch(error => console.error(error.message)).then(async () => {
    await activeTurn?.catch(() => {});
    await writes;
    app.quit();
  });
});
app.on('activate', showWindow);
app.on('window-all-closed', () => app.quit());
app.on('second-instance', showWindow);
process.on('SIGINT', () => app.quit());

async function start({ shellIcon, createShellTray }: DesktopShell) {
  try {
    mkdirSync(chromiumData, { recursive: true });
    app.setPath('userData', chromiumData);
    if (!app.requestSingleInstanceLock()) {
      app.exit(0);
      return;
    }
    await app.whenReady();
    await mkdir(state.settings.workspace, { recursive: true });
    try {
      const raw: unknown = JSON.parse(await readFile(stateFile, 'utf8'));
      const parsed = savedState.safeParse(raw);
      if (!parsed.success) throw new Error('无法读取备用界面的会话记录。');
      state = parsed.data;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }
    addHandler('load', visibleState);
    addHandler('settings', saveSettings);
    addHandler('workspace', async () => {
      const selection = await dialog.showOpenDialog(window, { properties: ['openDirectory'] });
      return selection.filePaths[0];
    });
    addHandler('send', send);
    addHandler('open-link', href => {
      const url = typeof href === 'string' ? URL.parse(href) : null;
      if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
        throw new Error('只能打开 HTTP 或 HTTPS 链接。');
      }
      return shell.openExternal(url.href);
    });
    await createWindow(shellIcon());
    tray = createShellTray(window);
    tray.setToolTip('WorkPai');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '打开 WorkPai', click: showWindow },
      { label: '退出', click: () => app.quit() },
    ]));
    tray.on('click', showWindow);
  } catch (error) {
    dialog.showErrorBox('启动失败', error instanceof Error ? error.message : String(error));
    app.quit();
  }
}

export function startClassicDesktop(shell: DesktopShell) {
  // Electron waits for the entry module to finish before emitting ready.
  void start(shell);
}
