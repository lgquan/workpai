import { EventEmitter } from 'node:events';
import { attachVoiceSocket } from 'voice/voice-web';

const maxFrameBytes = 65536;
const socketOpen = 1;
const socketClosed = 3;

export function openVoiceStream(ctx, sessionId, uplink, signal, { allowScreenSharing = true, retain } = {}) {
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
      await attachVoiceSocket(ctx, socket, sessionId, { closeOnDisconnect: true, allowScreenSharing });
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
