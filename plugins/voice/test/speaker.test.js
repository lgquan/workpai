import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import WebSocket from 'ws';
import { VoiceRuntime } from '../lib/voice-runtime.js';
import { apply as applyWeb } from '../lib/voice-web.js';

async function callServer(t, connect) {
  const voice = new VoiceRuntime(new Context());
  voice.registerProvider({
    id: 'bailian',
    available: () => true,
    async connect(provider) {
      return {
        audio: { inputSampleRate: 16000, outputSampleRate: 24000, format: 'pcm_s16le' },
        interactionMode: 'frontend-agent',
        interruptResponse() {},
        async close() {},
        ...connect(provider, voice),
      };
    },
  });
  const server = createServer();
  const cleanups = [];
  applyWeb({ screenVoice: voice, logger: { warn() {} },
    effect(fn) { cleanups.push(fn()); },
    webServer: { registerUpgrade(route) { server.on('upgrade', route.handler); return () => server.off('upgrade', route.handler); } },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const sockets = new Set();
  t.after(async () => {
    for (const socket of sockets) socket.terminate();
    for (const cleanup of cleanups.reverse()) await cleanup?.();
    for (const id of [...voice.sessions.keys()]) await voice.close(id);
    await new Promise(resolve => server.close(resolve));
  });
  return {
    voice,
    async open(sessionId = 'test') {
      const socket = new WebSocket(`ws://127.0.0.1:${server.address().port}/screen-voice/voice?sessionId=${sessionId}`);
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      const [data] = await once(socket, 'message');
      return { socket, ready: JSON.parse(data) };
    },
  };
}

test('WebSocket forwards continuation markers and retains speaker state after reconnect', async t => {
  const speakerChanges = [];
  let emit;
  const host = await callServer(t, provider => {
    emit = provider.emit;
    return { setSpeakerEnabled(enabled) { speakerChanges.push(enabled); } };
  });
  let { socket, ready } = await host.open();
  assert.equal(ready.speakerEnabled, true);
  const next = once(socket, 'message', { signal: AbortSignal.timeout(1_000) });
  const continuation = { type: 'transcription.continued', previousUtteranceId: 'first', utteranceId: 'second' };
  emit(continuation);
  const [marker] = await next;
  assert.deepEqual(JSON.parse(marker), continuation);
  const updated = new Promise(resolve => {
    const listen = data => {
      const event = JSON.parse(data);
      if (event.type === 'speaker.updated') { socket.off('message', listen); resolve(event); }
    };
    socket.on('message', listen);
  });
  socket.send(JSON.stringify({ type: 'speaker.set', enabled: false }));
  assert.deepEqual(await updated, { type: 'speaker.updated', enabled: false });
  assert.deepEqual(speakerChanges, [false]);
  const closed = once(socket, 'close');
  socket.close();
  await closed;
  ({ socket, ready } = await host.open());
  assert.equal(ready.speakerEnabled, false);
  const rejected = once(socket, 'close');
  socket.send(JSON.stringify({ type: 'speaker.set', enabled: 'yes' }));
  const [code] = await rejected;
  assert.equal(code, 1008);
});

test('WebSocket applies screen sharing before following media, acknowledges updates, and retains state after reconnect', async t => {
  const states = [];
  const providerChanges = [];
  let submitted;
  const receivedText = new Promise(resolve => { submitted = resolve; });
  const host = await callServer(t, ({ voiceSessionId }, voice) => ({
    setScreenSharing(enabled) { providerChanges.push(enabled); },
    appendAudio(audio) { states.push({ audio: [...audio], enabled: voice.isScreenSharing(voiceSessionId) }); },
    submitText(text) {
      states.push({ text, enabled: voice.isScreenSharing(voiceSessionId) });
      submitted();
    },
  }));
  let { socket, ready } = await host.open();
  const voiceId = ready.voiceSessionId;
  assert.equal(ready.screenSharing, false);

  const updates = [];
  socket.on('message', data => updates.push(JSON.parse(data)));
  const enabled = once(socket, 'message');
  socket.send(JSON.stringify({ type: 'screen-sharing.set', enabled: true }));
  socket.send(Buffer.from([3, 0]));
  socket.send(JSON.stringify({ type: 'screen-sharing.set', enabled: false }));
  socket.send(JSON.stringify({ type: 'text.submit', text: 'check' }));
  await receivedText;
  await enabled;
  assert.deepEqual(states, [{ audio: [3, 0], enabled: true }, { text: 'check', enabled: false }]);

  const reenabled = once(socket, 'message');
  socket.send(JSON.stringify({ type: 'screen-sharing.set', enabled: true }));
  // Both earlier acknowledgements and the third update arrive in wire order.
  await reenabled;
  while (updates.length < 3) await once(socket, 'message');
  assert.deepEqual(updates, [true, false, true].map(value => ({ type: 'screen-sharing.updated', enabled: value })));
  assert.deepEqual(providerChanges, [true, false, true]);

  const disconnected = once(socket, 'close');
  socket.close();
  await disconnected;
  assert.equal(host.voice.isScreenSharing(voiceId), true);
  ({ socket, ready } = await host.open());
  assert.equal(ready.voiceSessionId, voiceId);
  assert.equal(ready.screenSharing, true);

  const rejected = once(socket, 'close');
  socket.send(JSON.stringify({ type: 'screen-sharing.set', enabled: 1 }));
  const [code, reason] = await rejected;
  assert.equal(code, 1008);
  assert.match(String(reason), /boolean/);
  assert.deepEqual(providerChanges, [true, false, true]);
  const fresh = await host.open();
  assert.notEqual(fresh.ready.voiceSessionId, voiceId);
  assert.equal(fresh.ready.screenSharing, false);
});
