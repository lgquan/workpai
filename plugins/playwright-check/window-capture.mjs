import { normalizeWindowScreenshot, resolveScreenshotRegion } from './regions.mjs';

// Capture a single identified window. The first enumeration requests no pixels.
export async function captureOpenWindow(getSources, captureFrame, input, signal, approve) {
  const { expectedHwnd, ...request } = input ?? {};
  const options = normalizeWindowScreenshot(request);
  if (!options) throw new Error('请提供测试窗口的准确标题及有效的截图区域。');
  const { title, region } = options;
  signal.throwIfAborted();
  const listOptions = { types: ['window'], thumbnailSize: { width: 0, height: 0 } };
  const windows = await getSources(listOptions);
  signal.throwIfAborted();
  const targets = windows.filter(source => source.name === title);
  if (targets.length !== 1) throw new Error(targets.length ? '有多个同名窗口，请给测试窗口使用独立的标题。' : '找不到指定的测试窗口，请确认标题并打开窗口。');
  const { id } = targets[0];
  if (expectedHwnd !== undefined && id.split(':')[1] !== String(expectedHwnd)) throw new Error('测试窗口与已批准的目标不一致。');
  if (!await approve({ title, region })) return { status: 'skipped', reason: '本次测试窗口截图未获批准或已取消。' };
  signal.throwIfAborted();
  const sources = await getSources(listOptions);
  signal.throwIfAborted();
  const current = sources.filter(item => item.name === title);
  const source = current.length === 1 && current[0].id === id && current[0];
  if (!source) throw new Error('窗口已变更或无法捕获。请还原测试窗口并重试。');
  const screenshot = await captureFrame(source, region, signal);
  signal.throwIfAborted();
  return { status: 'completed', title, ...screenshot };
}

const captureUrl = 'dsh-app://window-capture/';

export function createWindowFrameCapture(BrowserWindow, session) {
  const partition = session.fromPartition('workpai-window-capture');
  const targets = new Map();
  partition.protocol.handle('dsh-app', request => request.url === captureUrl
    ? new Response('<!doctype html><meta charset="utf-8">', { headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': "default-src 'none'",
    } })
    : new Response(null, { status: 404 }));
  partition.setDisplayMediaRequestHandler((request, callback) => {
    const source = targets.get(request.frame);
    callback(source && request.frame.url === captureUrl && request.videoRequested && !request.audioRequested
      ? { video: source } : {});
  });

  return async (source, region, signal) => {
    signal.throwIfAborted();
    const timeout = AbortSignal.timeout(8_000);
    const captureSignal = AbortSignal.any([signal, timeout]);
    const window = new BrowserWindow({ show: false, webPreferences: {
      session: partition, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
    } });
    const destroy = () => { if (!window.isDestroyed()) window.destroy(); };
    captureSignal.addEventListener('abort', destroy, { once: true });
    let frame;
    try {
      await window.loadURL(captureUrl);
      captureSignal.throwIfAborted();
      frame = window.webContents.mainFrame;
      targets.set(frame, source);
      const screenshot = await window.webContents.executeJavaScript(
        `(${readFrame})(${JSON.stringify(region ?? null)}, ${resolveScreenshotRegion})`, true);
      captureSignal.throwIfAborted();
      return screenshot;
    } catch (error) {
      signal.throwIfAborted();
      if (timeout.aborted) throw new Error('等待窗口画面超时。请还原测试窗口并重试。');
      throw error;
    } finally {
      targets.delete(frame);
      captureSignal.removeEventListener('abort', destroy);
      destroy();
    }
  };
}

// Runs inside the dedicated capture renderer. Crop at the video frame's native size.
async function readFrame(region, resolveRegion) {
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
  } catch {
    throw new Error('无法获取测试窗口画面。请还原测试窗口并重试。');
  }
  try {
    const video = document.createElement('video');
    video.srcObject = stream;
    await video.play();
    await new Promise(resolve => video.requestVideoFrameCallback(resolve));
    const frame = { width: video.videoWidth, height: video.videoHeight };
    const { x, y, width, height } = region ? resolveRegion(region, frame) : { x: 0, y: 0, ...frame };
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    canvas.getContext('2d').drawImage(video, x, y, width, height, 0, 0, width, height);
    const png = canvas.toDataURL('image/png').split(',')[1];
    if (!png) throw new Error('无法取得指定区域的截图。');
    if (png.length > Math.ceil(8 * 1024 * 1024 / 3) * 4) throw new Error('截图体积过大，请缩小截图区域后再试。');
    return { frame, width, height, png };
  } finally {
    for (const track of stream.getTracks()) track.stop();
  }
}
