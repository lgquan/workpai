import { EventEmitter } from 'node:events';
import { attachVoiceSocket, readBailianApiKey } from 'voice/voice-web';
import { openMarinaControl, recordDesktopEvent } from './marina-control.mjs';
import { desktopPicture, sampleInBackground } from './marina-desktop-frames.mjs';
import { createMarinaModels } from './marina-models.mjs';

const maxFrameBytes = 65536;
const socketOpen = 1;
const socketClosed = 3;
const modelUnavailable = 'Marina 当前会话模型无法用于桌面控制。请检查图片输入和模型配置后重新打开浮窗。';

// The native host pins the Marina identity, providers and destinations.
export function marinaVoiceOperations(ctx, router, sessionId, {
  openControl = openMarinaControl, supported = process.platform === 'win32' && process.arch === 'x64',
  workerModels,
} = {}) {
  const valid = () => router.activeSessionId() === sessionId && router.acceptsInput(sessionId);
  async function configuration(checkCredentials) {
    if (!supported) return { error: '桌面控制需要 Windows x64。' };
    if (!valid()) return { error: '请重新打开 Marina。' };
    try {
      const selection = await router.currentModel();
      if (!selection?.provider || !selection.model || !workerModels) return { error: modelUnavailable };
      const routes = await workerModels.listDesktop(selection);
      const matches = routes.filter(route => route.provider === selection.provider && route.model === selection.model);
      if (!valid()) return { error: '请重新打开 Marina。' };
      if (matches.length !== 1) return { error: modelUnavailable };
      // Opening an ordinary call only needs the catalog's credential availability.
      if (!checkCredentials) return {};
      const [binding] = matches;
      const configuredRoute = await workerModels.resolveDesktop(binding);
      if (!configuredRoute?.acceptsImages || configuredRoute.routeId !== binding.routeId) return { error: modelUnavailable };
      return { configuredRoute };
    } catch {
      // Never forward catalog or provider errors to the voice transport.
      return { error: modelUnavailable };
    }
  }
  async function start({ signal, emit, language }) {
    signal.throwIfAborted();
    const settings = await configuration(true);
    signal.throwIfAborted();
    if (settings.error || !valid()) throw new Error(settings.error ?? '请重新打开 Marina。');
    const models = createMarinaModels({
      ...settings, decisionModel: 'configured:' + settings.configuredRoute.routeId, trace: recordDesktopEvent,
    });
    return openControl({ models, sessionId, signal, emit, language, valid,
      review: process.env.WORKPAI_DESKTOP_VERIFY === '1' });
  }
  start.unavailable = async ({ checkCredentials = false } = {}) => (await configuration(checkCredentials)).error;
  start.callAvailable = async () => Boolean((await readBailianApiKey(ctx).catch(() => '')).trim());
  if (supported) {
    start.captureScreen = async signal => {
      signal.throwIfAborted();
      if (!valid()) throw new Error('请重新打开 Marina。');
      const sampler = sampleInBackground();
      try {
        // The sampler can discard a frame if focus changed during capture.
        let frame = await sampler.read();
        signal.throwIfAborted();
        if (!frame) frame = await sampler.read();
        signal.throwIfAborted();
        if (!frame || !valid()) throw new Error('屏幕正在切换，请稍后重试。');
        return desktopPicture(frame).png().toBuffer();
      } finally {
        sampler.close();
      }
    };
  }
  return start;
}

export function openVoiceStream(ctx, sessionId, uplink, signal, { allowScreenSharing = true, retain, operations } = {}) {
  if (!uplink || typeof sessionId !== 'string' || !sessionId || sessionId.length > 128) {
    throw new Error('语音会话请求无效。');
  }
  signal.throwIfAborted();

  const socket = new EventEmitter();
  const input = uplink.getReader();
  const release = retain?.();
  socket.readyState = socketOpen;
  let output;
  const stop = () => {
    if (socket.readyState === socketClosed) return;
    socket.readyState = socketClosed;
    signal.removeEventListener('abort', socket.close);
    input.releaseLock();
    socket.emit('close');
    release?.();
  };
  socket.close = () => {
    if (socket.readyState === socketClosed) return;
    stop();
    output.close();
  };
  socket.send = (data, options) => {
    if (socket.readyState !== socketOpen) return;
    if (output.desiredSize <= 0) {
      socket.close();
      return;
    }
    output.enqueue(options?.binary ? { audio: Buffer.from(data).toString('base64') } : { text: String(data) });
  };

  const response = new ReadableStream({
    start(controller) { output = controller; },
    cancel: stop,
  }, { highWaterMark: 256 });
  signal.addEventListener('abort', socket.close, { once: true });

  async function receive() {
    try {
      await attachVoiceSocket(ctx, socket, sessionId, { closeOnDisconnect: true, allowScreenSharing, operations });
      while (socket.readyState === socketOpen) {
        const { done, value: frame } = await input.read();
        if (done || socket.readyState === socketClosed) break;
        const binary = typeof frame?.audio === 'string';
        const value = binary ? frame.audio : frame?.text;
        if (typeof value !== 'string' || value.length > Math.ceil(maxFrameBytes / 3) * 4) break;
        const bytes = Buffer.from(value, binary ? 'base64' : 'utf8');
        if (bytes.length > maxFrameBytes) break;
        socket.emit('message', bytes, binary);
      }
    } catch (error) {
      socket.send(JSON.stringify({ type: 'error', message: error.message }));
    } finally {
      socket.close();
    }
  }
  void receive();
  return response;
}
