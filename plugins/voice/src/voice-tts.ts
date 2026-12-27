import { randomUUID } from 'node:crypto';
import type { Context } from '@deepseek-ai/cordis';
import { credentialRef } from '@deepseek-ai/dsh-credentials';
import WebSocket, { type ClientOptions, type RawData } from 'ws';
import { DASHSCOPE_API_KEY_REF, normalizeRealtimeWebSocketUrl } from './settings.js';
import { TTS_MODEL } from './tts-voices.js';
import type { VoiceTtsFailureCode } from './voice-types.js';

const START_TIMEOUT_MS = 10_000;
const RESPONSE_TIMEOUT_MS = 20_000;
const MAX_TEXT_CHUNK = 20_000;
const MAX_TASK_TEXT = 200_000;
const DEFAULT_SPEAKING_INSTRUCTION = '保持原文语言、措辞和顺序。用自然、清楚的语调朗读。按标点自然停顿，语调随内容轻微变化。';

const failureMessages: Record<VoiceTtsFailureCode, string> = {
  FREE_TIER_ONLY: '百炼语音合成的免费额度已用完。请在百炼控制台查看「免费额度用完即停」设置。',
  NO_AUDIO: '百炼语音合成未返回音频，请重试。',
  UNAVAILABLE: '语音朗读暂不可用，请稍后重试。',
  NOT_CONFIGURED: '请先在「设置 → 语音」中配置百炼地址和 API Key。',
};

/** Only fixed, local classifications may reach the client and shareable diagnostics. */
export class VoiceTtsError extends Error {
  constructor(readonly code: VoiceTtsFailureCode) {
    super(failureMessages[code]);
    this.name = 'VoiceTtsError';
  }
}

export function voiceTtsFailure(error: unknown): VoiceTtsError {
  return error instanceof VoiceTtsError ? error : new VoiceTtsError('UNAVAILABLE');
}

export interface VoiceTtsOptions {
  websocketUrl: string;
  apiKey: string;
  voice: string;
  styleInstruction?: string;
  onAudio(pcm: Uint8Array): void;
  signal?: AbortSignal;
  createSocket?: (url: string, options: ClientOptions) => WebSocket;
}

export interface VoiceTtsStream {
  appendText(text: string): void;
  finish(): void;
  cancel(): void;
  readonly done: Promise<void>;
}

export async function readBailianApiKey(ctx: Context): Promise<string> {
  return (await ctx.get('credentials')?.resolve(credentialRef(DASHSCOPE_API_KEY_REF)))?.value?.trim()
    || process.env[DASHSCOPE_API_KEY_REF] || '';
}

type Action = 'run-task' | 'continue-task' | 'finish-task';

function bytes(data: RawData): Buffer {
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.isBuffer(data) ? data : Buffer.from(data);
}

export function startVoiceTts(options: VoiceTtsOptions): VoiceTtsStream {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const done = new Promise<void>((succeed, fail) => { resolve = succeed; reject = fail; });
  // Consumers can attach their completion handler after starting the stream.
  void done.catch(() => {});
  const { signal } = options;
  const taskId = randomUUID();
  const pending: string[] = [];
  let taskState: 'connecting' | 'starting' | 'streaming' | 'ended' = 'connecting';
  let socket: WebSocket | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let acceptedLength = 0;
  let audioBytes = 0;
  let finishing = false;
  let finishSent = false;

  function settle(error?: Error, cancelUpstream = false) {
    if (taskState === 'ended') return;
    const canCancel = taskState !== 'connecting' && socket?.readyState === WebSocket.OPEN;
    taskState = 'ended';
    pending.length = 0;
    clearTimeout(timeout);
    signal?.removeEventListener('abort', cancel);
    if (cancelUpstream && canCancel) send('finish-task', { input: { directive: 'cancel' } });
    if (socket?.readyState === WebSocket.OPEN) socket.close();
    else if (socket?.readyState === WebSocket.CONNECTING) socket.terminate();
    if (error) reject(error);
    else resolve();
  }

  function resetDeadline(ms: number, message: string) {
    clearTimeout(timeout);
    timeout = setTimeout(() => settle(new Error(message)), ms);
    timeout.unref();
  }

  function send(action: Action, payload: Record<string, unknown>) {
    if (socket?.readyState !== WebSocket.OPEN) {
      settle(new Error('语音合成连接已断开。'));
      return;
    }
    try {
      socket.send(JSON.stringify({
        header: { action, task_id: taskId, streaming: 'duplex' },
        payload,
      }));
    } catch {
      settle(new Error('无法发送语音合成请求。'));
    }
  }

  function sendText(text: string) {
    resetDeadline(RESPONSE_TIMEOUT_MS, '语音合成等待响应超时。');
    send('continue-task', { input: { text } });
  }

  function sendFinish() {
    if (!finishing || finishSent || taskState !== 'streaming') return;
    finishSent = true;
    resetDeadline(RESPONSE_TIMEOUT_MS, '等待语音合成结束超时。');
    send('finish-task', { input: {} });
  }

  function openTask() {
    if (taskState !== 'connecting') return;
    taskState = 'starting';
    resetDeadline(START_TIMEOUT_MS, '启动语音合成超时。');
    send('run-task', {
      task_group: 'audio',
      task: 'tts',
      function: 'SpeechSynthesizer',
      model: TTS_MODEL,
      input: {},
      parameters: {
        text_type: 'PlainText',
        voice: options.voice,
        format: 'pcm',
        sample_rate: 24_000,
        enable_ssml: false,
        instruction: DEFAULT_SPEAKING_INSTRUCTION + (options.styleInstruction ?? ''),
      },
    });
  }

  function receive(data: RawData, isBinary: boolean) {
    if (taskState === 'ended') return;
    if (isBinary) {
      if (taskState !== 'streaming') return;
      resetDeadline(RESPONSE_TIMEOUT_MS, '语音合成等待响应超时。');
      try {
        const pcm = bytes(data);
        if (!pcm.byteLength) return;
        audioBytes += pcm.byteLength;
        options.onAudio(pcm);
      } catch {
        settle(new Error('无法接收语音合成音频。'));
      }
      return;
    }

    let header: { task_id?: string; event?: string; error_code?: string } | undefined;
    try {
      header = JSON.parse(bytes(data).toString('utf8'))?.header;
    } catch {
      settle(new Error('语音合成服务返回了无效响应。'));
      return;
    }
    if (!header || (header.task_id && header.task_id !== taskId)) return;
    switch (header.event) {
      case 'task-started':
        if (taskState !== 'starting') return;
        taskState = 'streaming';
        resetDeadline(RESPONSE_TIMEOUT_MS, '等待语音合成文本超时。');
        for (const text of pending.splice(0)) {
          if (socket?.readyState !== WebSocket.OPEN) break;
          sendText(text);
        }
        sendFinish();
        return;
      case 'task-finished':
        if (!finishSent) settle(new Error('语音合成服务提前结束了任务。'));
        else if (audioBytes < 2) settle(new VoiceTtsError('NO_AUDIO'));
        else settle();
        return;
      case 'task-failed':
        settle(new VoiceTtsError(header.error_code === 'AllocationQuota.FreeTierOnly' ? 'FREE_TIER_ONLY' : 'UNAVAILABLE'));
        return;
    }
  }

  function appendText(text: string) {
    if (taskState === 'ended' || finishing || !text) return;
    if (acceptedLength + text.length > MAX_TASK_TEXT) {
      settle(new Error('语音合成文本过长。'), true);
      return;
    }
    acceptedLength += text.length;
    for (let offset = 0; offset < text.length && socket?.readyState !== WebSocket.CLOSING && socket?.readyState !== WebSocket.CLOSED;) {
      let end = Math.min(offset + MAX_TEXT_CHUNK, text.length);
      // Keep a surrogate pair in the same JSON message.
      if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
      const chunk = text.slice(offset, end);
      if (taskState === 'streaming') sendText(chunk);
      else pending.push(chunk);
      offset = end;
    }
  }

  function finish() {
    if (taskState === 'ended' || finishing) return;
    if (!acceptedLength) {
      settle(undefined, true);
      return;
    }
    finishing = true;
    sendFinish();
  }

  function cancel() {
    settle(new DOMException('语音合成已取消。', 'AbortError'), true);
  }

  const stream = { appendText, finish, cancel, done };
  if (signal?.aborted) {
    cancel();
    return stream;
  }
  try {
    const endpoint = new URL(normalizeRealtimeWebSocketUrl(options.websocketUrl, { strict: true }));
    const key = options.apiKey.trim();
    if (!key) throw new Error('缺少百炼 API Key。');
    endpoint.pathname = '/api-ws/v1/inference';
    const createSocket = options.createSocket ?? ((url, config) => new WebSocket(url, config));
    socket = createSocket(endpoint.href, {
      headers: { Authorization: 'Bearer ' + key },
      followRedirects: false,
      handshakeTimeout: START_TIMEOUT_MS,
      maxPayload: 1024 * 1024,
    });
    socket.on('error', () => settle(new Error('语音合成连接出错。')));
    socket.on('close', () => settle(new Error('语音合成连接已断开。')));
    socket.on('message', receive);
    socket.once('open', openTask);
    signal?.addEventListener('abort', cancel, { once: true });
    resetDeadline(START_TIMEOUT_MS, '连接语音合成服务超时。');
    if (signal?.aborted) cancel();
    else if (socket.readyState === WebSocket.OPEN) openTask();
  } catch {
    settle(new Error('无法连接语音合成服务，请检查百炼设置。'));
  }
  return stream;
}
