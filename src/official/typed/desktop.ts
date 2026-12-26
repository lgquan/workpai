import { app, Notification, BrowserWindow, desktopCapturer, dialog, globalShortcut, ipcMain, Menu, nativeImage, nativeTheme, powerMonitor, protocol, safeStorage, screen, session, shell } from 'electron';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { readFile, stat, writeFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IpcMainEvent, IpcMainInvokeEvent, Tray, WebContents } from 'electron';
import { z } from 'zod';
import { superviseHost, type HealthState } from './host-health.js';
import { errorMessage, type CredentialCrypto, type SystemPaths } from './host-protocol.js';
import { startHostProcess, type DesktopStream } from './process-bridge.js';
import type { DesktopBindings, Feedback, VoiceCall } from './desktop-bindings.js';
import { createSidebarBrowserHistory, registerBrowserHistory } from './sidebar-browser-history.js';
import { createShellTray, shellIcon } from './shell-icons.js';
import { browserPreviewScheme, createBrowserPreview } from './browser-preview.js';
import { createDocumentPreviews, documentPreviewScheme } from './document-preview.js';
import { officialDataDirectory, prepareWorkerDataDirectory } from './data-directory.js';
import { createDiagnostics } from './diagnostics.js';
import { registerSkillFile } from './desktop-skill-file.js';
import { createCompletionBadge, createDesktopCompletionNotifier } from './desktop-completion.js';
import { taskbarIconBitmap } from './taskbar-icon.js';

const applicationInfo = z.object({ version: z.string(), runtime: z.string().optional(), launcher: z.number().optional() });
const browserRequest = z.object({ workspace: z.string(), input: z.unknown(), fingerprint: z.string() });
const savedWindow = z.object({
  bounds: z.object({ x: z.int(), y: z.int(), width: z.int(), height: z.int() }).optional().catch(undefined),
  maximized: z.boolean().optional().catch(undefined),
  session: z.string().optional().catch(undefined),
});

function field(value: unknown, key: string): unknown {
  return value && typeof value === 'object' ? Reflect.get(value, key) : undefined;
}

function isClearAction(control: unknown) {
  const kind = field(field(control, 'input'), 'kind');
  return kind === 'clear' || kind === 'clearPreview';
}

export function bindDesktop({
  desktopSettings,
  sources,
  isMetered, restartWithUpdate,
  bindSidebarBrowser,
  createBrowserControl,
  captureOpenWindow, createWindowFrameCapture,
  createDesktopIdleWatch,
  trackVoiceFocus,
  createDesktopFeedback,
}: DesktopBindings) {
  const require = createRequire(import.meta.url);
  const origin = 'dsh-app://app';
  const mainUrl = `${origin}/`;
  const preload = fileURLToPath(new URL('./preload.cjs', import.meta.url));
  const voiceEndpoint = 'screen-voice/session';
  const marinaShortcut = 'CommandOrControl+Alt+M';
  let marinaShortcutRegistered = false;
  // BrowserWindow bounds use device-independent pixels, like the call overlay CSS.
  const fullCall = { width: 280, height: 420, margin: 22 };
  const compactCall = { width: 232, height: 40, margin: 12 };
  const dataRoot = officialDataDirectory();
  const diagnostics = createDiagnostics(dataRoot, 'desktop');
  const productName = app.getName();
  const applicationRoot = fileURLToPath(new URL('../../../', import.meta.url));
  const updateDirectory = join(dataRoot, 'updates');
  const restoreFile = join(updateDirectory, 'restore.json');
  let restore: z.infer<typeof savedWindow> | undefined;
  let currentSession: string | undefined;
  let currentVersion: string;
  let windowReady = false;
  const windowsTitlebarHeight = 32;
  const titleBarOverlay = (dark: boolean) => ({ height: windowsTitlebarHeight, color: '#00000000', symbolColor: dark ? '#f0f0f0' : '#24262b' });
  const branding = fileURLToPath(new URL('../../../assets/branding/workpai/', import.meta.url));
  const logoFile = join(branding, 'WorkPai-App.png');
  const logoPath = '/workpai-logo.png';
  const brandAssets = new Map([
    [logoPath, logoFile],
    ['/workpai-light.svg', join(branding, 'WorkPai-Light.svg')],
    ['/workpai-dark.svg', join(branding, 'WorkPai-Dark.svg')],
    ['/workpai-small.svg', join(branding, 'WorkPai-Small.svg')],
  ]);
  const dist = join(dirname(require.resolve('@deepseek-ai/dsh-web-frontend/package.json')), 'dist');
  const mime = new Map([
    ['.css', 'text/css'], ['.html', 'text/html'], ['.js', 'text/javascript'], ['.json', 'application/json'],
    ['.map', 'application/json'], ['.png', 'image/png'], ['.svg', 'image/svg+xml'], ['.webmanifest', 'application/manifest+json'],
    ['.woff', 'font/woff'], ['.woff2', 'font/woff2'], ['.ttf', 'font/ttf'],
  ]);
  const streams = new Map<string, { stream: DesktopStream; sender: WebContents; feedback?: Feedback }>();
  const documentPreviews = createDocumentPreviews();
  let host: ReturnType<typeof superviseHost>;
  let hostNotice: Notification | undefined;
  let desktopLanguage: string | undefined;
  const language = () => desktopLanguage || app.getPreferredSystemLanguages()[0] || app.getSystemLocale();
  let completionBadge: ReturnType<typeof createCompletionBadge> | undefined;
  let window: BrowserWindow;
  let sidebarBrowser: ReturnType<typeof bindSidebarBrowser>;
  const sidebarBrowserHistory = createSidebarBrowserHistory(join(dataRoot, 'browser', 'history.json'),
    join(dataRoot, 'browser-history.json'));
  let browserControl: ReturnType<typeof createBrowserControl>;
  let voiceCall: VoiceCall | undefined;
  let tray: Tray;
  let quitting = false;
  let installing = false;
  let mayQuit = false;
  let settings: ReturnType<typeof desktopSettings>;
  let manualLaunch = false;

  const credentialCrypto: CredentialCrypto = {
    async encrypt(value) {
      if (!await safeStorage.isAsyncEncryptionAvailable()) throw new Error('系统凭据加密不可用。');
      return (await safeStorage.encryptStringAsync(value)).toString('base64');
    },
    async decrypt(value) {
      return (await safeStorage.decryptStringAsync(Buffer.from(value, 'base64'))).result;
    },
  };

  function senderWindow(event: IpcMainEvent | IpcMainInvokeEvent) {
    const frame = event.senderFrame;
    if (quitting || !frame || frame.parent) return undefined;
    if (window && !window.isDestroyed() && event.sender === window.webContents && frame.url === mainUrl) return window;
    if (voiceCall && !voiceCall.browser.isDestroyed() && event.sender === voiceCall.browser.webContents
        && frame.url === voiceCall.url) return voiceCall.browser;
  }

  async function openAboutItem(item: string, web: string) {
    if (Object.hasOwn(sources, item)) return shell.openExternal(sources[item].web);
    if (item === 'releases') return shell.openExternal(web + '/releases');
    if (item === 'license' || item === 'notices') {
      const name = item === 'license' ? 'LICENSE' : 'THIRD_PARTY_NOTICES.md';
      return readFile(join(applicationRoot, name), 'utf8');
    }
    throw new Error('Unknown about item');
  }

  async function confirmInstall(language: string) {
    const zh = language.startsWith('zh');
    const choice = await dialog.showMessageBox(window, {
      type: 'question', title: productName, cancelId: 0, defaultId: 0,
      message: zh ? `退出 ${productName} 并打开更新安装向导？` : `Quit ${productName} and open the update installer?`,
      buttons: zh ? ['稍后', '退出并安装'] : ['Later', 'Quit and install'],
    });
    return choice.response === 1 && !quitting;
  }

  async function updateIdle() {
    if (!host || quitting || voiceCall) return false;
    const response = await host.fetch(new Request('http://127.0.0.1/desktop/update-idle'));
    return response.ok && field(await response.json(), 'idle') === true && !voiceCall && !quitting;
  }

  async function installUpdate(file: string) {
    installing = true;
    try {
      if (!await updateIdle()) return 'busy';
      const failure = await shell.openPath(file);
      if (failure) return 'installError';
      app.quit();
      return 'ready';
    } finally { installing = false; }
  }

  async function restartApplication(archive: string, update: unknown) {
    const state = { bounds: window.getNormalBounds(), maximized: window.isMaximized(), session: currentSession };
    installing = true;
    try {
      await writeFile(restoreFile, JSON.stringify(state));
      return await restartWithUpdate({ root: app.getAppPath(), archive, update, idle: updateIdle, quit: () => app.quit() });
    } finally { installing = false; }
  }

  async function surfaceReady() {
    if (windowReady) return;
    const token = process.argv.find(arg => /^--workpai-health=[a-f0-9]{32}$/.test(arg));
    if (token && process.argv.includes('--workpai-trial=' + currentVersion)) {
      await writeFile(join(updateDirectory, 'ready-' + token.split('=')[1]), currentVersion);
    }
    windowReady = true;
    if (restore) await rm(restoreFile, { force: true }).catch(() => {});
    return restore?.session;
  }

  function reportHostHealth(state: HealthState) {
    if (quitting) return;
    const healthy = state === 'connected';
    void diagnostics.write(healthy ? 'info' : 'warn', 'app.desktop.host-health', { category: 'app', outcome: state });
    try {
      hostNotice?.close();
      hostNotice = undefined;
      if (healthy || state === 'recovering' || !Notification.isSupported()) return;
      const zh = language().startsWith('zh');
      const body = state === 'unresponsive'
        ? (zh ? '本地服务暂时没有响应，正在等待恢复。' : 'Waiting for the local service to respond.')
        : (zh ? '本地服务已断开，请重新启动 WorkPai。' : 'The local service disconnected. Please restart WorkPai.');
      hostNotice = new Notification({ title: productName, body });
      hostNotice.on('click', showWindow);
      hostNotice.show();
    } catch {
      void diagnostics.write('warn', 'app.desktop.host-notice', { category: 'app', outcome: 'failed' });
    }
  }

  function registerIpc() {
    const conversationId = (id: unknown): id is string => typeof id === 'string' && id.length > 0 && id.length <= 256;
    ipcMain.on('official:conversation-view', (event, id: unknown, removed: unknown = []) => {
      if (!completionBadge || senderWindow(event) !== window || (id !== null && !conversationId(id))
          || !Array.isArray(removed) || removed.length > 512 || !removed.every(conversationId)) return;
      completionBadge.view(id, removed);
    });
    ipcMain.handle('official:desktop-settings', async (event, action: unknown, arg: unknown, value: unknown) => {
      if (!window || senderWindow(event) !== window) throw new Error('Invalid settings request');
      if (action === 'surface') return surfaceReady();
      if (action === 'idle') return updateIdle();
      if (action === 'locale' && typeof arg === 'string') desktopLanguage = arg;
      if (action === 'install') currentSession = typeof arg === 'string' && arg.length < 256 ? arg : undefined;
      return settings.command(action, arg, value);
    });
    ipcMain.handle('official:document-preview-publish', (event, html: unknown, interactive: unknown) => {
      if (!window || senderWindow(event) !== window) throw new Error('预览请求来源无效。');
      if (typeof html !== 'string' || typeof interactive !== 'boolean') throw new TypeError('HTML 预览内容无效。');
      return documentPreviews.publish(html, interactive);
    });
    ipcMain.on('official:document-preview-release', (event, url: unknown) => {
      if (window && senderWindow(event) === window && typeof url === 'string') documentPreviews.release(url);
    });
    ipcMain.on('official:titlebar-theme', (event, dark: unknown) => {
      if (process.platform === 'win32' && window && senderWindow(event) === window && typeof dark === 'boolean') {
        window.setTitleBarOverlay(titleBarOverlay(dark));
      }
    });
    ipcMain.handle('official:boot', async event => {
      if (!senderWindow(event)) throw new Error('请求来源无效。');
      const systemLanguage = app.getPreferredSystemLanguages()[0] || app.getSystemLocale();
      return { ...await host.boot(), systemLanguage };
    });
    ipcMain.handle('official:pick-workspace', async event => {
      const browser = senderWindow(event);
      if (!browser) throw new Error('请求来源无效。');
      const result = await dialog.showOpenDialog(browser, { properties: ['openDirectory'] });
      return result.filePaths[0];
    });
    ipcMain.handle('official:browser-acquire', (event, workspace: unknown) => {
      if (!sidebarBrowser || senderWindow(event) !== window) throw new Error('浏览器请求来源无效。');
      return sidebarBrowser.acquire(workspace);
    });
    ipcMain.handle('official:browser-release', (event, lease: unknown) => {
      if (!sidebarBrowser || senderWindow(event) !== window) throw new Error('浏览器请求来源无效。');
      return sidebarBrowser.release(lease);
    });
    registerBrowserHistory(ipcMain, event => Boolean(window) && senderWindow(event) === window, sidebarBrowserHistory);
    ipcMain.on('official:browser-control-result', (event, id: unknown, result: unknown) => {
      if (window && senderWindow(event) === window) browserControl?.rendererResult(id, result);
    });
    ipcMain.handle('official:open-workspace-folder', async (event, workspaceId: unknown) => {
      if (!window || senderWindow(event) !== window || typeof workspaceId !== 'string' || !workspaceId
          || workspaceId.length > 128) throw new Error('项目文件夹请求无效。');
      const url = new URL('http://127.0.0.1/desktop/workspace-directory');
      url.searchParams.set('id', workspaceId);
      const response = await host.fetch(new Request(url));
      if (!response.ok) throw new Error('找不到项目。');
      const path: unknown = await response.json();
      if (typeof path !== 'string' || !isAbsolute(path) || !(await stat(path)).isDirectory()) {
        throw new Error('找不到项目文件夹。');
      }
      if (await shell.openPath(path)) throw new Error('无法打开项目文件夹。');
    });
    registerSkillFile(ipcMain, event => Boolean(window) && senderWindow(event) === window, host.fetch, shell);
    ipcMain.handle('official:open-knowledge-folder', async (event, library: unknown, kind: unknown, id: unknown) => {
      if (!window || senderWindow(event) !== window || typeof library !== 'string' || typeof kind !== 'string'
          || (id !== null && typeof id !== 'string')) throw new Error('知识库文件夹请求无效。');
      const url = new URL('http://127.0.0.1/desktop/knowledge-directory');
      url.searchParams.set('library', library);
      url.searchParams.set('kind', kind);
      if (id !== null) url.searchParams.set('id', id);
      const response = await host.fetch(new Request(url, { method: 'POST' }));
      const result: unknown = await response.json();
      if (!response.ok) throw new Error(String(field(result, 'error')));
      const file = field(result, 'file');
      const directory = field(result, 'directory');
      if (typeof file === 'string' && file) shell.showItemInFolder(file);
      else if (typeof directory !== 'string' || await shell.openPath(directory)) throw new Error('无法打开知识库文件夹。');
    });
    ipcMain.handle('official:voice-open', (event, sessionId: unknown, source: unknown) => {
      if (!window || senderWindow(event) !== window || typeof sessionId !== 'string'
          || !sessionId || sessionId.length > 128 || sessionId.trim() !== sessionId) throw new Error('语音通话请求无效。');
      const originId = field(source, 'originConversationId');
      const originConversationId = window.isFocused() && typeof originId === 'string'
          && /^session-[\w-]{1,120}$/.test(originId) ? originId : undefined;
      return openVoiceWindow(sessionId, originConversationId, Boolean(originConversationId && field(source, 'originInForeground') === true));
    });
    ipcMain.handle('official:voice-session', event => {
      if (!window || senderWindow(event) !== window) throw new Error('请求来源无效。');
      return voiceCall?.sessionId ?? null;
    });
    ipcMain.on('screen-voice:set-compact', (event, compact: unknown) => {
      if (voiceCall && senderWindow(event) === voiceCall.browser && typeof compact === 'boolean') {
        setVoiceCompact(voiceCall, compact);
      }
    });
    ipcMain.on('screen-voice:operating', (event, active: unknown, returnFocus: unknown, paused: unknown) => {
      if (voiceCall && senderWindow(event) === voiceCall.browser && typeof active === 'boolean') {
        voiceCall.operating = active;
        voiceCall.paused = active && paused === true;
        if (active) setVoiceCompact(voiceCall, false);
        if (active && returnFocus === true) {
          const outcome = voiceCall.focus?.restore() ?? 'unavailable';
          void diagnostics.write('info', 'app.marina.desktop.focus', { category: 'feature', stage: 'handoff', outcome });
        }
      }
    });
    ipcMain.on('screen-voice:close', event => {
      if (voiceCall && senderWindow(event) === voiceCall.browser) voiceCall.browser.close();
    });
    ipcMain.handle('official:stream-open', async (event, id: unknown, endpoint: unknown, payload: unknown, hasUplink: unknown) => {
      const browser = senderWindow(event);
      if (!browser || typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id) || streams.has(id)
          || typeof endpoint !== 'string' || !/^[\w$.-]+(?:\/[\w$.-]+)*$/.test(endpoint)
          || typeof hasUplink !== 'boolean') throw new Error('事件流请求无效。');
      if (endpoint === voiceEndpoint && (!voiceCall || browser !== voiceCall.browser
          || !hasUplink || field(payload, 'sessionId') !== voiceCall.sessionId)) throw new Error('语音事件流请求无效。');
      if (['screen-voice/read-aloud', 'screen-voice/read-message'].includes(endpoint) && (browser !== window || hasUplink)) {
        throw new Error('朗读事件流请求无效。');
      }
      if (endpoint === 'screen-voice/read-message' && voiceCall) throw new Error('请先结束语音通话。');
      const sender = event.sender;
      const input = endpoint === voiceEndpoint && voiceCall ? {
        sessionId: voiceCall.sessionId, originConversationId: voiceCall.originConversationId,
        originInForeground: voiceCall.originInForeground,
      } : payload;
      const stream = host.openStream(endpoint, input, hasUplink, frame => {
        if (streams.get(id)?.stream !== stream) return;
        if (frame.type !== 'item') {
          feedback?.dispose();
          streams.delete(id);
        } else feedback?.receive(field(frame.value, 'text'));
        if (senderWindow(event)) sender.send('official:stream-event', { id, ...frame });
      });
      const feedback = endpoint === voiceEndpoint && process.platform === 'win32' && process.arch === 'x64'
        && voiceCall?.sessionId.startsWith('session-workpai-global-router')
        ? createDesktopFeedback({
          screen, BrowserWindow, globalShortcut,
          control: action => stream.uplink({ text: JSON.stringify({ type: 'operation.control', action }) }),
          notify: (name, data) => {
            if (!sender.isDestroyed()) sender.send('screen-voice:' + name, data);
          },
        }) : undefined;
      streams.set(id, { stream, sender, feedback });
      try {
        await stream.opened;
      } catch (error) {
        if (streams.get(id)?.stream !== stream) return;
        feedback?.dispose();
        streams.delete(id);
        throw error;
      }
    });

    const actions: Record<string, (stream: DesktopStream, id: string, value: unknown) => void> = {
      next: stream => stream.pull(),
      send: (stream, _id, value) => stream.uplink(value),
      end: stream => stream.endUplink(),
      close: (stream, id) => { streams.delete(id); stream.close(); },
    };
    for (const [action, handle] of Object.entries(actions)) {
      ipcMain.on(`official:stream-${action}`, (event, id: unknown, value: unknown) => {
        if (typeof id !== 'string' || !senderWindow(event)) return;
        const entry = streams.get(id);
        if (entry?.sender !== event.sender) return;
        if (action === 'close' || action === 'end') entry.feedback?.dispose();
        if (action === 'send') entry.feedback?.request(field(value, 'text'));
        handle(entry.stream, id, value);
      });
    }
  }

  function clearStreams(sender?: WebContents) {
    for (const [id, entry] of streams) {
      if (sender && entry.sender !== sender) continue;
      entry.feedback?.dispose();
      streams.delete(id);
      entry.stream.close();
    }
  }

  function documentHeaders(nonce: string) {
    return {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': [
        // Cordis evaluates trusted profile expressions in the stock browser entry.
        "default-src 'none'", `script-src 'self' 'nonce-${nonce}' 'unsafe-eval'`, "style-src 'self' 'unsafe-inline'",
        "connect-src 'self' blob:", "img-src 'self' data: blob:", "font-src 'self' data:",
        "media-src 'self' blob:", "worker-src 'self' blob:", "base-uri 'none'", "form-action 'none'",
        `frame-src ${documentPreviewScheme}://document`, "frame-ancestors 'none'", "object-src 'none'",
      ].join('; '),
    };
  }

  async function protocolHandler(request: Request) {
    const url = new URL(request.url);
    if (url.host !== 'app' || url.username || url.password) return new Response(null, { status: 404 });
    const path = decodeURIComponent(url.pathname);
    if (path === '/api' || path.startsWith('/api/') || path === '/plugins' || path.startsWith('/plugins/')
        || path === '/screen-voice/settings' || path === '/screen-voice/read-aloud/stop') {
      if (quitting || !host) return new Response(null, { status: 503 });
      const source = request.headers.get('origin');
      if ((source && source !== origin) || request.headers.get('sec-fetch-site') === 'cross-site') {
        return new Response(null, { status: 403 });
      }
      const local = new URL('http://127.0.0.1');
      local.pathname = url.pathname;
      local.search = url.search;
      // Constructing this Request only selects a path inside the IPC responder.
      // There is no net.fetch() or socket dial for the synthetic address.
      return host.fetch(new Request(local, request));
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 });
    if (path === '/workpai/bridge.js') {
      const body = await readFile(new URL('./client.js', import.meta.url));
      return new Response(request.method === 'HEAD' ? null : body, { headers: { 'content-type': 'text/javascript' } });
    }
    const brandAsset = brandAssets.get(path);
    if (brandAsset) {
      return new Response(request.method === 'HEAD' ? null : await readFile(brandAsset), {
        headers: { 'content-type': mime.get(extname(brandAsset)) ?? 'application/octet-stream', 'cache-control': 'no-cache' },
      });
    }

    const asset = resolve(dist, path === '/' ? 'index.html' : `.${path}`);
    if (!asset.startsWith(`${dist}${sep}`)) return new Response(null, { status: 404 });
    const contentType = mime.get(extname(asset));
    if (!contentType) return new Response(null, { status: 404 });
    const bytes = await readFile(asset);
    if (path === '/') {
      const nonce = randomBytes(18).toString('base64');
      const html = bytes.toString('utf8');
      const bootPage = html.replace('<head>', [
        '<head>',
        `<link rel="preload" as="image" href="${logoPath}" />`,
        '<link rel="preload" as="image" href="/workpai-small.svg" />',
        `<style>
          [data-dsh-boot] img {
            box-sizing: border-box;
            padding: 3.5px;
            content: url("/workpai-small.svg");
          }
          body[data-ds-dark-theme] [data-dsh-boot] img {
            content: normal;
            padding: 2px;
            background: #fffefc;
            border-radius: 50%;
            corner-shape: round;
          }
        </style>`,
        `<script nonce="${nonce}" src="/workpai/bridge.js"></script>`,
      ].join('\n'));
      if (bootPage === html) throw new Error('官方页面缺少启动入口。');
      const body = bootPage
        .replace(/<title>[^<]*<\/title>/u, `<title>${productName}</title>`)
        .replace(/<link rel="manifest"[^>]*\/>/u, '')
        .replace(/<meta name="apple-mobile-web-app-title"[^>]*\/>/u, '')
        .replace(/<link rel="(?:apple-touch-icon|icon)"[^>]*\/>/gu, '')
        .replace('</head>', `<link rel="icon" type="image/png" href="${logoPath}" /></head>`);
      return new Response(request.method === 'HEAD' ? null : body, { headers: documentHeaders(nonce) });
    }
    if (extname(asset) === '.html') return new Response(null, { status: 404 });
    return new Response(request.method === 'HEAD' ? null : bytes, { headers: { 'content-type': contentType } });
  }

  function showWindow() {
    if (!window || window.isDestroyed() || quitting) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  }

  function configureContents(browser: BrowserWindow, documentUrl: string) {
    const contents = browser.webContents;
    contents.on('context-menu', (_event, { isEditable, frame, editFlags, x, y, menuSourceType }) => {
      if (!isEditable || frame !== contents.mainFrame || frame?.url !== documentUrl) return;
      Menu.buildFromTemplate([
        { role: 'cut', label: '剪切', enabled: editFlags.canCut },
        { role: 'copy', label: '复制', enabled: editFlags.canCopy },
        { role: 'paste', label: '粘贴', enabled: editFlags.canPaste },
      ]).popup({ window: browser, x, y, sourceType: menuSourceType });
    });
    contents.setWindowOpenHandler(({ url }) => {
      const link = URL.parse(url);
      if (link && ['https:', 'http:'].includes(link.protocol) && !link.username && !link.password) {
        void shell.openExternal(link.href).catch(error => console.error(errorMessage(error)));
      }
      return { action: 'deny' };
    });
    contents.on('will-navigate', event => event.preventDefault());
    contents.on('will-redirect', event => event.preventDefault());
    contents.on('did-start-navigation', event => {
      if (event.isMainFrame && !event.isSameDocument) clearStreams(contents);
    });
    contents.on('render-process-gone', () => clearStreams(contents));
    contents.once('destroyed', () => clearStreams(contents));
  }

  function createWindow(hidden: boolean) {
    window = new BrowserWindow({
      show: !hidden, title: productName, icon: shellIcon(), width: 1240, height: 820, minWidth: 720, minHeight: 520,
      backgroundColor: '#f7f8fc', autoHideMenuBar: true,
      ...(process.platform === 'win32' && {
        titleBarStyle: 'hidden', titleBarOverlay: titleBarOverlay(nativeTheme.shouldUseDarkColors),
      }),
      webPreferences: { preload, sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: true,
        autoplayPolicy: 'no-user-gesture-required' },
    });
    if (process.platform === 'win32') {
      completionBadge = createCompletionBadge(window,
        count => nativeImage.createFromBitmap(taskbarIconBitmap(count), { width: 16, height: 16 }),
        language, () => void diagnostics.write('warn', 'app.desktop.completion-badge', { category: 'app', outcome: 'failed' }));
    }
    if (restore?.bounds) {
      const bounds = restore.bounds;
      if (bounds.width >= 720 && bounds.height >= 520 && screen.getAllDisplays().some(({ workArea }) =>
        bounds.x + 100 < workArea.x + workArea.width && bounds.x + bounds.width > workArea.x + 100 &&
        bounds.y >= workArea.y && bounds.y < workArea.y + workArea.height - 40)) window.setBounds(bounds);
      if (restore.maximized) window.maximize();
    }
    sidebarBrowser = bindSidebarBrowser(window.webContents, sidebarBrowserHistory);
    browserControl = createBrowserControl(window.webContents, sidebarBrowser.guest);
    window.on('page-title-updated', event => event.preventDefault());
    configureContents(window, mainUrl);
    window.webContents.on('before-input-event', onVoiceKey);
    window.webContents.on('did-attach-webview', (_event, guest) => guest.on('before-input-event', onVoiceKey));
    function resetDocument() {
      completionBadge?.view(null);
      documentPreviews.clear();
    }
    window.webContents.on('did-start-navigation', event => {
      if (event.isMainFrame && !event.isSameDocument) resetDocument();
    });
    window.webContents.on('did-finish-load', () => sendUpdateStatus(settings.updateAvailable));
    window.webContents.on('render-process-gone', resetDocument);
    window.webContents.once('destroyed', documentPreviews.clear);
    window.on('close', event => {
      if (quitting) return;
      if (!settings.preferences.tray || !tray) {
        event.preventDefault();
        app.quit();
        return;
      }
      event.preventDefault();
      window.hide();
    });
    return window.loadURL(mainUrl);
  }

  function sendWindowState(channel: string, value?: unknown) {
    if (!quitting && window && !window.isDestroyed() && !window.webContents.isCrashed()) {
      window.webContents.send(channel, value);
    }
  }

  function sendUpdateStatus(available: boolean) {
    sendWindowState('official:update-available', available);
  }

  function notifyVoiceSession() {
    sendWindowState('official:voice-state', voiceCall?.sessionId ?? null);
  }

  function summonMarina() {
    if (quitting || !windowReady || !window || window.isDestroyed()) return;
    if (voiceCall) {
      setVoiceCompact(voiceCall, false);
      // A repeated shortcut must not take the foreground away from the
      // current operation. Only starting or resuming hands focus back.
      if (voiceCall.operating && !voiceCall.paused && voiceCall.focus) {
        voiceCall.browser.showInactive();
        voiceCall.browser.moveTop();
        return;
      }
      voiceCall.focus?.remember();
      voiceCall.browser.show();
      voiceCall.browser.focus();
      if (voiceCall.paused) voiceCall.browser.webContents.send('screen-voice:command');
      return;
    }
    sendWindowState('official:marina-voice', window.isFocused());
  }

  function onVoiceKey(event: Electron.Event, input: Electron.Input) {
    if (input.type !== 'keyDown' || input.isAutoRepeat || input.isComposing) return;
    if (input.key === 'Escape' && voiceCall?.operating) {
      event.preventDefault();
      voiceCall.browser.webContents.send('screen-voice:stop');
    }
    const command = process.platform === 'darwin' ? input.meta : input.control;
    if (!marinaShortcutRegistered && input.code === 'KeyM' && command && input.alt && !input.shift) {
      event.preventDefault();
      summonMarina();
    }
  }

  function registerVoiceShortcut() {
    try { marinaShortcutRegistered = globalShortcut.register(marinaShortcut, summonMarina); }
    catch { /* The same command remains available from the active window and the conversation menu. */ }
    const revoke = () => {
      if (voiceCall?.operating) voiceCall.browser.destroy();
    };
    powerMonitor.on('lock-screen', revoke);
    powerMonitor.on('suspend', revoke);
  }

  function setVoiceCompact(call: VoiceCall, compact: boolean) {
    if (call.compact === compact || (compact && call.operating)) return;
    const current = call.browser.getBounds();
    const area = screen.getDisplayMatching(current).workArea;
    const layout = compact ? compactCall : fullCall;
    const previous = compact ? fullCall : compactCall;
    const width = layout.width + 2 * layout.margin;
    const height = layout.height + 2 * layout.margin;
    const right = Math.min(current.x + current.width - previous.margin, area.x + area.width);
    call.browser.setBounds({
      x: Math.max(area.x - layout.margin, right - width + layout.margin),
      y: Math.max(area.y, Math.min(current.y, area.y + area.height - height)),
      width,
      height,
    });
    call.compact = compact;
    call.browser.webContents.send('screen-voice:layout', compact);
  }

  async function openVoiceWindow(sessionId: string, originConversationId: string | undefined, originInForeground: boolean) {
    if (voiceCall) {
      const current = voiceCall;
      if (current.sessionId !== sessionId) return 'active-call';
      await current.loading;
      if (voiceCall === current) {
        current.focus?.remember();
        current.browser.focus();
      }
      return;
    }
    const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    const width = fullCall.width + 2 * fullCall.margin;
    const height = fullCall.height + 2 * fullCall.margin;
    const bounds = {
      x: Math.max(area.x - fullCall.margin, area.x + area.width - fullCall.width - 8 - fullCall.margin),
      y: Math.max(area.y, Math.min(area.y + 50, area.y + area.height - height)),
      width, height,
    };
    const browser = new BrowserWindow({
      ...bounds, title: `${productName} 语音通话`, icon: logoFile,
      show: false, frame: false, transparent: true, hasShadow: false, resizable: false,
      maximizable: false, minimizable: false, fullscreenable: false, skipTaskbar: true, alwaysOnTop: true,
      webPreferences: {
        preload, sandbox: true, contextIsolation: true, nodeIntegration: false,
        autoplayPolicy: 'no-user-gesture-required', backgroundThrottling: false,
      },
    });
    const fragment = new URLSearchParams({ screenVoiceNative: '1', screenVoiceSession: sessionId });
    const call: VoiceCall = { browser, sessionId, originConversationId, originInForeground,
      url: `${mainUrl}#${fragment}`, compact: false, operating: false };
    voiceCall = call;
    configureContents(browser, call.url);
    browser.setContentProtection(true);
    browser.on('page-title-updated', event => event.preventDefault());
    browser.on('closed', () => {
      if (voiceCall !== call) return;
      voiceCall = undefined;
      notifyVoiceSession();
    });
    browser.webContents.on('render-process-gone', () => {
      if (!browser.isDestroyed()) browser.destroy();
    });
    notifyVoiceSession();
    try {
      call.loading = browser.loadURL(call.url);
      await call.loading;
      if (voiceCall === call) {
        browser.setBounds(bounds);
        if (process.platform === 'win32' && process.arch === 'x64' && sessionId.startsWith('session-workpai-global-router')) {
          call.focus = trackVoiceFocus(browser, { mainWindow: window });
        }
        // Keep the current work window active when Marina is summoned.
        // Clicking the panel still records the actual window at that instant.
        if (call.focus?.remember()) browser.showInactive();
        else {
          browser.show();
          browser.focus();
        }
      }
    } catch (error) {
      if (!browser.isDestroyed()) browser.destroy();
      throw error;
    }
  }

  function registerPermissions() {
    function isOwnedDocument(sender: WebContents | null, details: { isMainFrame: boolean }) {
      if (quitting || !sender || sender.isDestroyed() || !details.isMainFrame) return false;
      const expected = voiceCall && sender === voiceCall.browser.webContents
        ? voiceCall.url : sender === window?.webContents ? mainUrl : undefined;
      return expected !== undefined && sender.getURL() === expected;
    }
    function isVoiceDocument(sender: WebContents | null, details: { isMainFrame: boolean }) {
      return isOwnedDocument(sender, details) && voiceCall && sender === voiceCall.browser.webContents;
    }
    session.defaultSession.setPermissionCheckHandler((sender, permission, requestingOrigin, details) => {
      if (requestingOrigin !== origin) return false;
      if (permission === 'clipboard-sanitized-write') return isOwnedDocument(sender, details);
      return permission === 'media' && details.mediaType === 'audio' && Boolean(isVoiceDocument(sender, details));
    });
    session.defaultSession.setPermissionRequestHandler((sender, permission, callback, details) => {
      if (permission === 'clipboard-sanitized-write') {
        callback(isOwnedDocument(sender, details));
        return;
      }
      callback(permission === 'media' && 'mediaTypes' in details && details.mediaTypes?.length === 1 && details.mediaTypes[0] === 'audio'
        && Boolean(isVoiceDocument(sender, details)));
    });
  }

  function startOfficialDesktop() {
    process.on('uncaughtExceptionMonitor', error => {
      void diagnostics.write('error', 'app.desktop.uncaught-exception', {
        category: 'error', errorName: field(error, 'name'), errorCode: field(error, 'code'),
      });
    });
    protocol.registerSchemesAsPrivileged([{
      scheme: 'dsh-app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
    }, {
      scheme: browserPreviewScheme, privileges: { standard: true, secure: true, stream: true },
    }, {
      scheme: documentPreviewScheme, privileges: { standard: true, secure: true, stream: true },
    }]);
    app.on('before-quit', event => {
      if (mayQuit) return;
      event.preventDefault();
      if (quitting) return;
      quitting = true;
      if (marinaShortcutRegistered) globalShortcut.unregister(marinaShortcut);
      hostNotice?.close();
      settings?.close();
      voiceCall?.browser.destroy();
      if (window && !window.isDestroyed()) window.destroy();
      clearStreams();
      void Promise.allSettled([host?.close(), sidebarBrowserHistory.flush(), diagnostics.write('info', 'app.desktop.stopping', {
        category: 'app', outcome: 'stopping',
      }).then(() => diagnostics.flush())]).then(results => {
        for (const result of results) if (result.status === 'rejected') console.error(result.reason?.message);
        mayQuit = true;
        app.quit();
      });
    });
    app.on('activate', showWindow);
    app.on('second-instance', (_event, argv) => {
      if (argv.includes('--workpai-login')) return;
      manualLaunch = true;
      showWindow();
    });
    app.on('window-all-closed', () => { if (!quitting) app.quit(); });
    process.on('SIGINT', () => app.quit());
    void start();
  }

  async function start() {
    try {
      const chromiumData = join(dataRoot, 'chromium');
      mkdirSync(chromiumData, { recursive: true });
      app.setPath('userData', chromiumData);
      if (!app.requestSingleInstanceLock()) return app.exit(0);
      await app.whenReady();
      currentVersion = app.isPackaged ? applicationInfo.parse(JSON.parse(await readFile(join(applicationRoot, 'package.json'), 'utf8'))).version : app.getVersion();
      if (process.argv.includes('--workpai-restore')) {
        try { restore = savedWindow.parse(JSON.parse(await readFile(restoreFile, 'utf8'))); } catch { /* Use default layout. */ }
      }
      await diagnostics.write('info', 'app.desktop.started', {
        category: 'app', outcome: 'started', appVersion: currentVersion, runtimeVersion: process.versions.electron,
        platform: process.platform,
      });
      await prepareWorkerDataDirectory(dataRoot);
      const bundledNode = app.isPackaged ? join(process.resourcesPath, 'node', 'node.exe') : undefined;
      const officeRuntime = app.isPackaged && process.env.DSH_PRIMARY_RUNTIME === undefined
        ? join(process.resourcesPath, 'primary-runtime') : undefined;
      if (officeRuntime && existsSync(join(officeRuntime, 'runtime.json'))) process.env.DSH_PRIMARY_RUNTIME = officeRuntime;
      const checkBrowser = createBrowserPreview();
      const captureFrame = process.platform === 'win32' && createWindowFrameCapture(BrowserWindow, session);
      const systemPaths: SystemPaths = {};
      for (const name of ['desktop', 'downloads', 'documents', 'pictures', 'videos', 'music'] as const) {
        try { systemPaths[name] = app.getPath(name); } catch { /* Unsupported system folders remain unavailable. */ }
      }
      const handleBrowser: NonNullable<Parameters<typeof startHostProcess>[4]> = (request, signal, confirmAction) => {
        const windowScreenshot = field(request, 'windowScreenshot');
        const control = field(request, 'control');
        if (windowScreenshot && captureFrame) {
          return captureOpenWindow(options => desktopCapturer.getSources(options), captureFrame,
            windowScreenshot, signal, confirmAction);
        }
        if (!control) return checkBrowser(browserRequest.parse(request), signal);
        if (!browserControl) throw new Error('右侧浏览器当前不可用。');
        if (field(control, 'operation') === 'voice' && !isClearAction(control)
            && (!voiceCall?.operating || !window || window.isDestroyed() || !window.isVisible() || window.isMinimized())) {
          return { status: 'unavailable' };
        }
        return browserControl.handle(control, signal, confirmAction);
      };
      const notifyProject = (text: string) => {
        if (!Notification.isSupported()) return;
        const notice = new Notification({ title: 'WorkPai · Marina', body: text.slice(0, 240) });
        notice.on('click', showWindow);
        notice.show();
      };
      const notifyCompletion = createDesktopCompletionNotifier({
        Notification, language,
        get badge() { return completionBadge; },
        mainWindow: () => quitting || installing ? undefined : window,
        voiceFocused: () => voiceCall?.browser.isFocused() === true,
        open(conversationId) {
          showWindow();
          sendWindowState('official:open-conversation', conversationId);
        },
        failed: () => void diagnostics.write('warn', 'app.desktop.completion-notice', { category: 'app', outcome: 'failed' }),
      });
      host = superviseHost({
        start: onChange => startHostProcess(createDesktopIdleWatch, dataRoot, credentialCrypto, bundledNode, handleBrowser,
          { notifyProject, notifyCompletion }, systemPaths, { powerMonitor, onChange }),
        canRestart: () => windowReady && !quitting && !installing && !voiceCall,
        onChange: reportHostHealth,
        onRestart: () => sendWindowState('official:host-restarted'),
      });
      const keyFile = join(app.getAppPath(), 'update-public.pem');
      const key = app.isPackaged && existsSync(keyFile) ? await readFile(keyFile, 'utf8') : undefined;
      const entry = app.isPackaged ? applicationInfo.parse(JSON.parse(await readFile(join(app.getAppPath(), 'package.json'), 'utf8'))) : undefined;
      const runtime = entry?.runtime;
      const installRoot = entry?.launcher === 1 ? join(app.getAppPath(), '../../../..') : undefined;
      settings = desktopSettings({ app, dataRoot, key, open: openAboutItem, confirmInstall, install: installUpdate,
        version: currentVersion, runtime, installRoot, restart: restartApplication, onUpdateChange: sendUpdateStatus,
        metered: () => runtime ? isMetered(app.getAppPath()) : true });
      registerIpc();
      registerPermissions();
      protocol.handle(documentPreviewScheme, documentPreviews.serve);
      protocol.handle('dsh-app', async request => {
        try {
          return await protocolHandler(request);
        } catch (error) {
          if (field(error, 'code') === 'ENOENT') return new Response(null, { status: 404 });
          console.error(errorMessage(error));
          return new Response(null, { status: 500 });
        }
      });
      const hidden = app.isPackaged && !manualLaunch && process.argv.includes('--workpai-login') && settings.preferences.quiet;
      await createWindow(hidden);
      registerVoiceShortcut();
      tray = createShellTray(window);
      tray.setToolTip(productName);
      tray.setContextMenu(Menu.buildFromTemplate([
        { label: `打开 ${productName}`, click: showWindow },
        { label: '退出', click: () => app.quit() },
      ]));
      tray.on('click', showWindow);
    } catch (error) {
      await diagnostics.write('error', 'app.desktop.start-failed', {
        category: 'error', errorName: field(error, 'name'), errorCode: field(error, 'code'),
      });
      if (!process.argv.some(arg => arg.startsWith('--workpai-trial='))) dialog.showErrorBox('启动失败', errorMessage(error));
      app.quit();
    }
  }

  return startOfficialDesktop;
}
