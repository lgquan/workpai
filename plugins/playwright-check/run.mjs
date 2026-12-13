import { addAbortListener } from 'node:events';
import { localSiteUrl, openLocalProxy } from './local-proxy.mjs';
import { resolveScreenshotRegion } from './regions.mjs';

function locate(page, { by, value, name }) {
  switch (by) {
    case 'role': return page.getByRole(value, { name, exact: true });
    case 'text': return page.getByText(value, { exact: true });
    case 'label': return page.getByLabel(value, { exact: true });
    case 'test_id': return page.getByTestId(value);
  }
}

async function runStep(page, { action, target, text, key }) {
  const locator = locate(page, target);
  switch (action) {
    case 'click': return locator.click();
    case 'fill': return locator.fill(text);
    case 'press': return locator.press(key);
    case 'wait_for': return locator.waitFor({ state: 'visible' });
  }
}

export async function runPlaywrightCheck({ url, viewports, steps, screenshot }, signal, saveImage) {
  const site = localSiteUrl(url);
  if (!site) throw new Error('请使用带端口的本机项目网址。');
  signal.throwIfAborted();
  const { chromium } = await import('playwright-core');
  const proxy = await openLocalProxy(site, signal);
  let browser;
  try {
    signal.throwIfAborted();
    try {
      browser = await chromium.launch({ channel: 'msedge', headless: true, chromiumSandbox: true, timeout: 12_000,
        proxy: { server: proxy.server, bypass: '<-loopback>' },
        args: ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp'] });
    } catch (error) {
      if (error.message.includes('Executable doesn\'t exist') || error.message.includes('distribution \'msedge\' is not found')) {
        throw new Error('未找到 Microsoft Edge。安装 Edge 后可使用后台网页验收。');
      }
      throw new Error('Microsoft Edge 无头启动失败。', { cause: error });
    }
    using abort = addAbortListener(signal, () => { void browser.close().catch(() => {}); });
    const results = [];
    const frames = [];
    for (const viewport of viewports) {
      signal.throwIfAborted();
      const context = await browser.newContext({ viewport, serviceWorkers: 'block', acceptDownloads: false });
      try {
        await context.route('**/*', route => new URL(route.request().url()).origin === site.origin
          ? route.continue() : route.abort());
        await context.routeWebSocket('**/*', socket => socket.close());
        const page = await context.newPage();
        page.setDefaultTimeout(5000);
        let stage = '打开网页';
        let receivedPage = false;
        let result = { ...viewport };
        try {
          const response = await page.goto(site.href, { waitUntil: 'domcontentloaded', timeout: 10_000 });
          receivedPage = true;
          if (!response?.ok()) throw new Error(response?.headers()['x-workpai-proxy-error'] ? '本机服务无法连通，请先启动项目。' : `HTTP ${response?.status() ?? '未知'}`);
          for (const [index, step] of steps.entries()) {
            signal.throwIfAborted();
            stage = `第 ${index + 1} 步 ${step.action}`;
            await runStep(page, step);
          }
          stage = '检查布局';
          const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
          result = { ...result, ok: true, overflow, title: (await page.title()).slice(0, 200) };
        } catch (error) {
          signal.throwIfAborted();
          result = { ...result, ok: false, issue: failure(stage, error) };
        }
        if (screenshot && receivedPage && new URL(page.url()).origin === site.origin) {
          try {
            const options = { type: 'jpeg', quality: 85, timeout: 5000, scale: 'css' };
            const clip = screenshot.region && resolveScreenshotRegion(screenshot.region, viewport);
            const data = screenshot.target ? await locate(page, screenshot.target).screenshot(options)
              : await page.screenshot({ ...options, ...(clip && { clip }) });
            signal.throwIfAborted();
            const mediaType = 'image/jpeg';
            const attachment = await saveImage({ data, mediaType, name: `网页验收-${viewport.width}x${viewport.height}.jpg` });
            frames.push({ data, mediaType, attachment });
          } catch (error) {
            signal.throwIfAborted();
            result = { ...result, ok: false, issue: [result.issue, failure('保存截图', error)].filter(Boolean).join(' · ') };
          }
        }
        results.push(result);
      } finally {
        await context.close().catch(() => {});
      }
    }
    signal.throwIfAborted();
    return { status: results.every(viewport => viewport.ok) ? 'completed' : 'failed', viewports: results, frames };
  } finally {
    await proxy.close();
    await browser?.close().catch(() => {});
  }
}

function failure(stage, error) {
  return `${stage}失败 · ${error.message.split('\n')[0].slice(0, 240)}`;
}
