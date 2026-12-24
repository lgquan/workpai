import { BrowserWindow, session } from 'electron';
import { randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { realpath } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute } from 'node:path';
import { browserFingerprint, browserRelativePath, normalizeBrowserCheck, readBrowserResource } from './worker/browser-check.js';
import { workspacePath } from './worker/workspace-path.js';

export const browserPreviewScheme = 'workpai-preview';
const resourceTypes = new Map([
  ['.css', 'text/css; charset=utf-8'], ['.js', 'text/javascript; charset=utf-8'], ['.mjs', 'text/javascript; charset=utf-8'],
  ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.webp', 'image/webp'],
  ['.gif', 'image/gif'], ['.svg', 'image/svg+xml'], ['.ico', 'image/x-icon'], ['.avif', 'image/avif'],
  ['.woff', 'font/woff'], ['.woff2', 'font/woff2'], ['.ttf', 'font/ttf'],
]);
const contentPolicy = [
  "default-src 'none'", "script-src 'self' 'unsafe-inline'", "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:", "font-src 'self' data:", "base-uri 'none'", "form-action 'none'",
].join('; ');

async function layoutProbe() {
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const root = document.documentElement;
  const body = document.body;
  return {
    viewportWidth: root.clientWidth,
    pageWidth: Math.max(root.scrollWidth, body?.scrollWidth ?? 0),
    horizontalOverflow: Math.max(root.scrollWidth, body?.scrollWidth ?? 0) > root.clientWidth + 1,
    missingImages: [...document.images].filter(image => image.complete && !image.naturalWidth).length,
  };
}

export function createBrowserPreview() {
  const jobs = new Map<string, { name: string; directory: string; html: Uint8Array<ArrayBuffer>; signal: AbortSignal; contentsId: number }>();
  let previewSession: Electron.Session | undefined;

  function getSession() {
    if (previewSession) return previewSession;
    previewSession = session.fromPartition('workpai-browser-check', { cache: false });
    previewSession.setPermissionCheckHandler(() => false);
    previewSession.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
    previewSession.on('will-download', event => event.preventDefault());
    previewSession.webRequest.onBeforeRequest((details, respond) => {
      const url = new URL(details.url);
      const job = jobs.get(url.hostname);
      respond({ cancel: url.protocol !== `${browserPreviewScheme}:` || !job
        || details.webContentsId !== job.contentsId });
    });
    previewSession.protocol.handle(browserPreviewScheme, async request => {
      const url = new URL(request.url);
      const job = jobs.get(url.hostname);
      if (!job || request.method !== 'GET') return new Response(null, { status: 404 });
      try {
        const path = decodeURIComponent(url.pathname.slice(1));
        if (!browserRelativePath(path)) return new Response(null, { status: 404 });
        const main = path === job.name;
        const type = main ? 'text/html; charset=utf-8' : resourceTypes.get(extname(path).toLowerCase());
        if (!type) return new Response(null, { status: 404 });
        const bytes = main ? job.html : await readBrowserResource(job.directory, path, job.signal);
        return new Response(bytes, { headers: {
          'Content-Type': type, 'Content-Security-Policy': contentPolicy, 'X-Content-Type-Options': 'nosniff',
        } });
      } catch {
        return new Response(null, { status: 404 });
      }
    });
    return previewSession;
  }

  return async ({ workspace, input, fingerprint }: { workspace: string; input: unknown; fingerprint: string }, signal: AbortSignal) => {
    const check = normalizeBrowserCheck(input);
    if (!check || typeof workspace !== 'string' || !isAbsolute(workspace) || await realpath(workspace) !== workspace) {
      throw new Error('浏览器检查需要工作区内的 HTML 文件。');
    }
    const target = await workspacePath(workspace, check.path, { directory: false });
    if (!target) throw new Error('待检查页面已移除或移出工作区。');
    const directory = dirname(target);
    const name = basename(target);
    const html = await readBrowserResource(workspace, check.path, signal);
    if (fingerprint !== browserFingerprint(html)) throw new Error('页面在审批期间已修改，请重新确认。');
    const browser = new BrowserWindow({
      show: false, useContentSize: true, width: check.widths[0], height: 900,
      webPreferences: {
        session: getSession(), sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
      },
    });
    const contents = browser.webContents;
    const jobId = randomUUID();
    const destroy = () => { if (!browser.isDestroyed()) browser.destroy(); };
    using abort = addAbortListener(signal, destroy);
    try {
      signal.throwIfAborted();
      jobs.set(jobId, { directory, name, html, signal, contentsId: contents.id });
      contents.setWindowOpenHandler(() => ({ action: 'deny' }));
      contents.on('will-frame-navigate', event => event.preventDefault());
      contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
      const url = `${browserPreviewScheme}://${jobId}/${encodeURIComponent(name)}`;
      const checks = [];
      const frames = [];
      for (const width of check.widths) {
        signal.throwIfAborted();
        browser.setContentSize(width, 900);
        await contents.loadURL(url);
        const layout: Awaited<ReturnType<typeof layoutProbe>> = await contents.executeJavaScriptInIsolatedWorld(1001, [{ code: `(${layoutProbe})()` }]);
        const image = await contents.capturePage();
        if (image.isEmpty()) throw new Error('浏览器没有返回截图。');
        const viewportImage = image.resize({ width, height: 900, quality: 'best' });
        frames.push({ width, base64: viewportImage.toJPEG(85).toString('base64') });
        checks.push({ width, ...layout });
      }
      signal.throwIfAborted();
      return { status: 'checked', path: check.path, checks, frames };
    } finally {
      jobs.delete(jobId);
      destroy();
    }
  };
}
