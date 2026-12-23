import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import WebSocket from 'ws';
import { apply as applyPlugin } from '../lib/index.js';
import { VoiceRuntime } from '../lib/voice-runtime.js';
import { apply as applyWeb } from '../lib/voice-web.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZP2sAAAAASUVORK5CYII=', 'base64');

test('the voice socket orders screen sharing changes and discards a revoked capture', { timeout: 5_000 }, async t => {
  const captures = [];
  const captureStarted = new EventEmitter();
  let finishPendingCapture;
  const spawn = t.mock.method(childProcess, 'spawn', (command, args) => {
    assert.equal(command, 'fixture-ffmpeg');
    captures.push(args);
    const child = new EventEmitter();
    const finish = () => {
      finishPendingCapture = undefined;
      writeFileSync(args.at(-1), PNG);
      child.emit('close', 0);
    };
    if (captures.length === 2) {
      finishPendingCapture = finish;
      captureStarted.emit('pending', finish);
    } else queueMicrotask(finish);
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { finishPendingCapture?.(); spawn.mock.restore(); syncBuiltinESMExports(); });

  const voice = new VoiceRuntime(new Context());
  const hostRequests = [];
  const providerChanges = [];
  const completions = new EventEmitter();
  const pcm = Buffer.from([1, 2, 3, 4]);
  let commandCount = 0;
  voice.registerProvider({
    id: 'bailian',
    available: () => true,
    async connect({ emit }) {
      const submit = input => emit({
        type: 'task.command', call: { id: `command-${++commandCount}`, command: { type: 'route_transcription', input } },
      });
      return {
        audio: { inputSampleRate: 16_000, outputSampleRate: 24_000, format: 'pcm_s16le' },
        interactionMode: 'frontend-agent',
        setScreenSharing(enabled) {
          providerChanges.push(enabled);
          completions.emit('sharing', enabled);
        },
        appendAudio(audio) {
          assert.deepEqual(Buffer.from(audio), pcm);
          submit('语音提问');
        },
        submitText: submit,
        completeTaskCommand(_id, result) { completions.emit('result', result); },
        interruptResponse() {},
        async close() {},
      };
    },
  });
  const agent = { id: 'session', status: 'idle', model: { current: () => ({ provider: 'fixture', model: 'fixture-model' }) } };
  const cleanupPlugin = await applyPlugin({
    screenVoice: voice,
    on() { return () => {}; },
    agents: { get: id => id === agent.id ? agent : undefined },
    sessionController: {
      async prompt(request) { hostRequests.push(request); return { accepted: true }; },
    },
  }, { env: { WORKPAI_FFMPEG_PATH: 'fixture-ffmpeg' } });

  const server = createServer();
  const webCleanups = [];
  applyWeb({
    screenVoice: voice,
    logger: { warn() {} },
    effect(fn) { webCleanups.push(fn()); },
    webServer: { registerUpgrade(route) { server.on('upgrade', route.handler); return () => server.off('upgrade', route.handler); } },
  });
  let socket;
  t.after(async () => {
    socket?.terminate();
    for (const cleanup of webCleanups.reverse()) await cleanup?.();
    for (const id of voice.sessions.keys()) await voice.close(id);
    cleanupPlugin();
    await new Promise(resolve => server.close(resolve));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  socket = new WebSocket(`ws://127.0.0.1:${server.address().port}/screen-voice/voice?sessionId=${agent.id}`);
  const [ready] = await once(socket, 'message', { signal: AbortSignal.timeout(1_000) });

  const spoken = once(completions, 'result', { signal: AbortSignal.timeout(1_000) });
  socket.send(JSON.stringify({ type: 'screen-sharing.set', enabled: true }));
  socket.send(pcm);
  assert.equal((await spoken)[0].kind, 'accepted');
  assert.equal(JSON.parse(ready).screenSharing, false);
  const [text, image] = hostRequests[0].content;
  assert.equal(hostRequests[0].content.length, 2);
  assert.deepEqual(text, { type: 'text', text: '语音提问' });
  assert.equal(image.type, 'image');
  assert.equal(image.mediaType, 'image/png');
  assert.deepEqual(Buffer.from(image.data, 'base64'), PNG);

  const typed = once(completions, 'result', { signal: AbortSignal.timeout(1_000) });
  socket.send(JSON.stringify({ type: 'screen-sharing.set', enabled: false }));
  socket.send(JSON.stringify({ type: 'text.submit', text: '文字提问' }));
  assert.equal((await typed)[0].kind, 'accepted');
  assert.deepEqual(hostRequests[1].content, [{ type: 'text', text: '文字提问' }]);
  assert.deepEqual(providerChanges, [true, false]);
  assert.equal(captures.length, 1);

  const pending = once(captureStarted, 'pending', { signal: AbortSignal.timeout(1_000) });
  const afterCapture = once(completions, 'result', { signal: AbortSignal.timeout(1_000) });
  socket.send(JSON.stringify({ type: 'screen-sharing.set', enabled: true }));
  socket.send(JSON.stringify({ type: 'text.submit', text: '截取中的提问' }));
  const [finishCapture] = await pending;
  const disabled = once(completions, 'sharing', { signal: AbortSignal.timeout(1_000) });
  socket.send(JSON.stringify({ type: 'screen-sharing.set', enabled: false }));
  assert.deepEqual(await disabled, [false]);
  const reenabled = once(completions, 'sharing', { signal: AbortSignal.timeout(1_000) });
  socket.send(JSON.stringify({ type: 'screen-sharing.set', enabled: true }));
  assert.deepEqual(await reenabled, [true]);
  finishCapture();
  assert.equal((await afterCapture)[0].kind, 'accepted');
  assert.deepEqual(hostRequests[2].content, [{ type: 'text', text: '截取中的提问' }]);
  assert.deepEqual(providerChanges, [true, false, true, false, true]);
  assert.equal(captures.length, 2);

  // A native host can supply its own single-frame capture for this call.
  const { voiceSessionId } = JSON.parse(ready);
  voice.setScreenSharing(voiceSessionId, false);
  const nativeCapture = t.mock.fn(async () => PNG);
  voice.setScreenSharing(voiceSessionId, true, nativeCapture);
  const nativeReply = once(completions, 'result', { signal: AbortSignal.timeout(1_000) });
  socket.send(pcm);
  assert.equal((await nativeReply)[0].kind, 'accepted');
  assert.equal(nativeCapture.mock.callCount(), 1);
  assert.equal(captures.length, 2, 'native sharing bypasses FFmpeg');
  assert.deepEqual(hostRequests[3].content[0], { type: 'text', text: '语音提问' });
  assert.equal(hostRequests[3].content[1].data, PNG.toString('base64'));
});
