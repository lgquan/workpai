import type { Context } from '@deepseek-ai/cordis';
import { randomUUID } from 'node:crypto';
import WebSocket, { type ClientOptions } from 'ws';
import { buildRealtimeWebSocketUrl, readCallSettings } from './settings.js';
import { readBailianApiKey } from './voice-tts.js';

type CreateSocket = (url: string, options: ClientOptions) => WebSocket;

export function bailianTranscriptionSettings(hotwords: readonly string[] = []) {
  const corpus = hotwords.length ? { vocabulary: Object.fromEntries(hotwords.map(word => [word, 5])) } : undefined;
  return { model: 'fun-asr', ...(corpus && { corpus }) };
}

export async function prepareBailianTranscription(ctx: Context) {
  const settings = await readCallSettings();
  if (!settings.websocketUrl) return;
  const apiKey = await readBailianApiKey(ctx);
  if (!apiKey) return;
  const url = buildRealtimeWebSocketUrl(settings.websocketUrl);
  return (pcm: Uint8Array, signal: AbortSignal) =>
    transcribeBailianPcm(url, apiKey, settings.hotwords, pcm, signal);
}

/** Submit one complete 16 kHz PCM16 mono clip over a dedicated ASR socket. */
export function transcribeBailianPcm(url: string, key: string, hotwords: readonly string[], pcm: Uint8Array,
  signal: AbortSignal, createSocket: CreateSocket = (address, options) => new WebSocket(address, options)): Promise<string> {
  signal.throwIfAborted();
  if (!pcm.length || pcm.length % 2 !== 0 || pcm.length > 16_000 * 2 * 65) {
    throw new Error('invalid-transcription-audio');
  }
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(25_000)]);
  const socket = createSocket(url, {
    headers: { Authorization: 'Bearer ' + key }, followRedirects: false,
    maxPayload: 1024 * 1024, handshakeTimeout: 10_000,
  });
  return new Promise((resolve, reject) => {
    let settled = false;
    let configuring = false;
    let sent = false;
    function finish(error?: unknown, text = '') {
      if (settled) return;
      settled = true;
      deadline.removeEventListener('abort', abort);
      if (socket.readyState !== WebSocket.CLOSED) socket.terminate();
      if (error) reject(error);
      else resolve(text);
    }
    const abort = () => finish(deadline.reason);
    const send = (payload: object) => socket.send(JSON.stringify(payload));
    socket.on('message', raw => {
      if (settled) return;
      try {
        const event = JSON.parse(raw.toString());
        if (event.type === 'session.created' && !configuring) {
          configuring = true;
          send({ type: 'session.update', session: { modalities: ['text'], turn_detection: null,
            input_audio_format: 'pcm', input_audio_transcription: bailianTranscriptionSettings(hotwords) } });
        } else if (event.type === 'session.updated' && configuring && !sent) {
          sent = true;
          for (let offset = 0; offset < pcm.length; offset += 16_000) {
            send({ type: 'input_audio_buffer.append', audio: Buffer.from(pcm.subarray(offset, offset + 16_000)).toString('base64') });
          }
          send({ type: 'input_audio_buffer.commit', event_id: randomUUID() });
        } else if (sent && event.type === 'conversation.item.input_audio_transcription.completed') {
          finish(undefined, typeof event.transcript === 'string' ? event.transcript.trim() : '');
        } else if (event.type === 'error' || event.type === 'conversation.item.input_audio_transcription.failed') {
          finish(new Error('bailian-transcription-failed'));
        }
      } catch (error) { finish(error); }
    });
    socket.on('error', () => finish(new Error('bailian-transcription-connection-failed')));
    socket.once('close', () => finish(new Error('bailian-transcription-connection-closed')));
    deadline.addEventListener('abort', abort, { once: true });
    if (deadline.aborted) abort();
  });
}
