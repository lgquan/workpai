import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  buildNativeUrl,
  CallApprovalNotifier,
  CallTurnTracker,
  callPromptContent,
  approvalActionLabel,
  ensureCallAgent,
  handleVoiceSettings,
  inject,
  submitCallTurn,
  webMessageRequestAllowed,
} from '../lib/index.js';
import { attachVoiceSocket } from '../lib/voice-web.js';
import { VoiceOperations } from '../lib/voice-operations.js';
import { buildCaptureArgs } from '../lib/capture.js';
import { defineToolCompat } from '../lib/define-tool.js';
import {
  AUDIO_REALTIME_MODEL, BAILIAN_REALTIME_MODELS, DASHSCOPE_API_KEY_REF, DEFAULT_AUDIO_REALTIME_VOICE,
  MAX_HOTWORDS, REALTIME_VOICES, SETTINGS_SCHEMA_VERSION, buildRealtimeWebSocketUrl,
  normalizeCallSettings, readCallSettings, writeCallSettings,
} from '../lib/settings.js';
import { DEFAULT_TTS_VOICE, TTS_MODEL, TTS_VOICES } from '../lib/tts-voices.js';

const MODELGO_URL = 'wss://api.modelgo.ai/api-ws/v1/realtime';
const BAILIAN_URL = 'wss://workspace-test.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime';
const OLD_OMNI_MODEL = 'qwen3.8-omni-flash-realtime';
const vision = { id: 'configured:' + 'a'.repeat(64), label: 'Vision', providerLabel: 'A' };

test('declares the host services used by the plugin', () => {
  assert.deepEqual(inject, ['attachments', 'sessionController', 'screenVoice', 'agents', 'agentDefaultModel', 'systemPrompt']);
});

test('desktop voice settings use the same validation and storage as web settings', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'workpai-screen-voice-desktop-settings-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env = { DSH_HOME: directory };
  const url = 'http://127.0.0.1/screen-voice/settings';
  const unmarked = await handleVoiceSettings(new Request(url, { method: 'POST' }), env);
  assert.equal(unmarked.status, 403);
  const headers = { 'x-workpai-screen-voice': '1' };
  const tooLarge = await handleVoiceSettings(new Request(url, { method: 'POST', headers, body: 'a'.repeat(65537) }), env);
  assert.equal(tooLarge.status, 413);
  const setReadAloud = enabled => handleVoiceSettings(new Request(url, {
    method: 'POST', headers, body: JSON.stringify({ autoReadReplies: enabled }),
  }), env);
  assert.equal((await setReadAloud(true)).status, 200);
  assert.equal((await readCallSettings(env)).autoReadReplies, true);
  assert.equal((await readCallSettings(env)).websocketUrl, '');
  const saved = await handleVoiceSettings(new Request(url, {
    method: 'POST', headers, body: JSON.stringify({ websocketUrl: BAILIAN_URL, hotwords: ['DeepSeek'] }),
  }), env);
  assert.equal(saved.status, 200);
  assert.equal(saved.headers.get('cache-control'), 'no-store');
  const snapshot = await handleVoiceSettings(new Request(url), env);
  const settings = await snapshot.json();
  assert.deepEqual(settings, await saved.json());
  assert.deepEqual(settings.hotwords, ['DeepSeek']);
  assert.equal(settings.autoReadReplies, true);
  assert.equal((await readCallSettings(env)).websocketUrl, BAILIAN_URL);
  assert.equal((await setReadAloud(true)).status, 200);
  assert.deepEqual(await readCallSettings(env), { ...normalizeCallSettings(settings), autoReadReplies: true });
});

test('desktop voice carrier transports frames and ends the provider when its window disconnects', async () => {
  const sent = [];
  const observed = [];
  let publish;
  const socket = Object.assign(new EventEmitter(), {
    readyState: 1,
    send(data, options) { sent.push([data, options]); },
    close() { this.emit('close'); },
  });
  const audio = { inputSampleRate: 16000, outputSampleRate: 24000, format: 'pcm_s16le' };
  const screenVoice = {
    async open(sessionId) { observed.push(['open', sessionId]); return { id: 'voice-1', audio }; },
    subscribe(_id, listener) { publish = listener; return () => observed.push(['unsubscribe']); },
    isSpeakerEnabled: () => true,
    isScreenSharing: () => false,
    isManualSubmitEnabled: () => false,
    currentCallActivity: () => undefined,
    currentCallResult: () => undefined,
    pendingSpokenTaskIds: () => [],
    appendAudio(id, value) { observed.push(['audio', id, value]); },
    setScreenSharing(id, enabled) { observed.push(['screen', id, enabled]); },
    submitText(id, value) { observed.push(['text', id, value]); },
    async close(id) { observed.push(['close', id]); },
  };
  await attachVoiceSocket({ screenVoice }, socket, 'session-1', { closeOnDisconnect: true, allowScreenSharing: false });
  const ready = JSON.parse(sent[0][0]);
  assert.equal(ready.type, 'ready');
  assert.equal(ready.allowScreenSharing, false);
  assert.deepEqual(ready.audio, audio);
  const pcm = Buffer.from([1, 2]);
  socket.emit('message', pcm, true);
  socket.emit('message', Buffer.from('{"type":"screen-sharing.set","enabled":true}'), false);
  socket.emit('message', Buffer.from('{"type":"text.submit","text":"你好"}'), false);
  publish({ type: 'output_audio.delta', audio: pcm });
  assert.deepEqual(sent[1], [pcm, { binary: true }]);
  socket.close();
  assert.deepEqual(observed, [
    ['open', 'session-1'], ['audio', 'voice-1', pcm], ['text', 'voice-1', '你好'], ['unsubscribe'], ['close', 'voice-1'],
  ]);
});

test('the native carrier enforces text-only desktop replies and safely reports changed configuration on retry', async () => {
  const sent = [], changes = [];
  const socket = Object.assign(new EventEmitter(), {
    readyState: 1,
    send(data, options) { sent.push(options?.binary ? data : JSON.parse(data)); },
    close() { this.emit('close'); },
  });
  let emit, unavailable, failed = false;
  const operations = async options => {
    if (failed) throw new Error('private provider response');
    emit = options.emit;
    return { setSpeakerEnabled: enabled => changes.push(enabled), close() {} };
  };
  operations.callAvailable = async () => false;
  const checks = [];
  operations.unavailable = async options => { checks.push(options?.checkCredentials); return unavailable; };
  const screenVoice = { reserveAudio: () => () => {} };
  await attachVoiceSocket({ screenVoice }, socket, 'marina', { closeOnDisconnect: true, operations });
  assert.equal(sent[0].allowDesktopControl, true);
  const send = async frame => {
    socket.emit('message', Buffer.from(JSON.stringify(frame)), false);
    await new Promise(resolve => setImmediate(resolve));
  };
  assert.deepEqual(checks, [undefined]);
  const begin = { type: 'operation.control', action: 'desktop', id: 'desktop' };
  await send(begin);
  await send({ type: 'speaker.set', enabled: true });
  assert.deepEqual(changes, []);
  assert.deepEqual(sent.at(-1), { type: 'speaker.updated', enabled: false });
  emit({ type: 'output_audio.started', responseId: 'ignored' });
  emit({ type: 'output_audio.delta', responseId: 'ignored', audio: Buffer.from([1, 2]) });
  assert.equal(sent.at(-1).type, 'speaker.updated');
  emit({ type: 'output_text.done', utteranceId: 'read', text: '文字答复' });
  assert.equal(sent.at(-1).text, '文字答复');
  await send({ type: 'operation.control', action: 'exit' });
  unavailable = '请检查所选模型配置。';
  failed = true;
  await send(begin);
  assert.equal(sent.at(-1).desktop.mode, 'disconnected');
  assert.equal(sent.at(-1).message, unavailable);
  assert.deepEqual(checks, [undefined, true]);
  assert.doesNotMatch(JSON.stringify(sent), /private provider response/u);
  socket.close();
});

test('the carrier starts with the host-bound Marina model and does not expose model selections', async () => {
  for (const fail of [false, true]) {
    const sent = [], selected = [];
    const socket = Object.assign(new EventEmitter(), {
      readyState: 1,
      send(data) { sent.push(JSON.parse(data)); },
      close() { this.emit('close'); },
    });
    const operations = async () => {
      selected.push('started');
      return { close() {} };
    };
    operations.callAvailable = async () => false;
    operations.unavailable = async () => fail ? 'Marina 当前模型不可用。' : undefined;
    const screenVoice = { reserveAudio: () => () => {} };
    await attachVoiceSocket({ screenVoice }, socket, 'marina', { closeOnDisconnect: true, operations });
    assert.equal(sent[0].allowDesktopControl, !fail);
    assert.equal(sent[0].desktopOnly, true);
    assert.equal('decisionModels' in sent[0], false);
    const start = async () => {
      const command = { type: 'operation.control', action: 'desktop', id: 'desktop' };
      socket.emit('message', Buffer.from(JSON.stringify(command)), false);
      await new Promise(resolve => setImmediate(resolve));
    };
    await start();
    assert.deepEqual(selected, fail ? [] : ['started']);
    if (fail) {
      assert.equal(sent.at(-1).type, 'operation.state');
      assert.equal(sent.at(-1).active, false);
      assert.match(sent.at(-1).message, /Marina 当前模型不可用/u);
    } else assert.equal(sent.at(-1).active, true);
    assert.doesNotMatch(JSON.stringify(sent), /private/u);
    socket.close();
  }
});

test('an unavailable Marina model preserves ordinary microphone input after a stale desktop start', async () => {
  const sent = [], recorded = [];
  const socket = Object.assign(new EventEmitter(), {
    readyState: 1,
    send(data) { sent.push(JSON.parse(data)); },
    close() { this.readyState = 3; this.emit('close'); },
  });
  const screenVoice = {
    async open() { return { id: 'call' }; },
    subscribe() { return () => {}; },
    isSpeakerEnabled: () => true,
    isScreenSharing: () => false,
    isManualSubmitEnabled: () => false,
    currentCallActivity: () => undefined,
    currentCallResult: () => undefined,
    pendingSpokenTaskIds: () => [],
    appendAudio(id, bytes) { recorded.push([id, bytes]); },
    async close() {},
  };
  const operations = async () => assert.fail('a missing model cannot start control');
  operations.unavailable = async () => 'Marina 当前模型不支持桌面控制。';
  await attachVoiceSocket({ screenVoice }, socket, 'marina', { closeOnDisconnect: true, operations });
  assert.equal(sent[0].desktopOnly, false);
  assert.equal(sent[0].allowDesktopControl, false);
  const oldStart = { type: 'operation.control', action: 'desktop', id: 'desktop' };
  socket.emit('message', Buffer.from(JSON.stringify(oldStart)), false);
  assert.equal(sent.at(-1).type, 'operation.state');
  assert.equal(sent.at(-1).active, false);
  assert.match(sent.at(-1).message, /Marina 当前模型不支持桌面控制/u);
  assert.equal(socket.readyState, 1);
  const pcm = Buffer.from([1, 2]);
  socket.emit('message', pcm, true);
  assert.deepEqual(recorded, [['call', pcm]]);
  socket.close();
});

test('desktop ASR owns PCM, versions snapshots and freezes an interrupted utterance before resuming the same queue', async () => {
  const sent = [], operationsSeen = [], microphones = [];
  const socket = Object.assign(new EventEmitter(), {
    readyState: 1,
    send(data) { sent.push(JSON.parse(data)); },
    close() { this.emit('close'); },
  });
  let ordinary, pendingHandshake, reserved = 0, calls = 0, speaker = false;
  const screenVoice = {
    async open() { calls++; return { id: 'voice-' + calls }; },
    subscribe(id, emit) { ordinary = emit; return () => {}; },
    reserveAudio() { reserved++; return () => { reserved--; }; },
    async openTranscription(id, signal, emit) {
      const mic = {
        signal, emit, frames: [], commits: 0,
        appendAudio(frame) { this.frames.push(frame); },
        commitAudio() { this.commits++; },
        async close() { this.closed = true; },
      };
      microphones.push(mic);
      await pendingHandshake;
      return mic;
    },
    isSpeakerEnabled: () => speaker,
    setSpeakerEnabled(id, enabled) { speaker = enabled; },
    isScreenSharing: () => false,
    isManualSubmitEnabled: () => false,
    currentCallActivity: () => undefined,
    currentCallResult: () => undefined,
    pendingSpokenTaskIds: () => [],
    async close() { speaker = true; },
  };
  const operations = async () => ({
    transcript(update) { operationsSeen.push(update); },
    text(text) { operationsSeen.push(text); },
    pause() { operationsSeen.push('pause'); },
    resume() { operationsSeen.push('resume'); },
    close() { operationsSeen.push('close'); },
  });
  await attachVoiceSocket({ screenVoice }, socket, 'marina', { closeOnDisconnect: true, operations });
  const control = async (action, text) => {
    socket.emit('message', Buffer.from(JSON.stringify({ type: 'operation.control', id: 'desktop', action, text })), false);
    await new Promise(resolve => setImmediate(resolve));
  };
  await control('desktop');
  assert.equal(reserved, 1);
  const mic = microphones[0];
  const frame = Buffer.from([1, 2]);
  socket.emit('message', frame, true);
  socket.emit('message', Buffer.from('{"type":"audio.commit"}'), false);
  assert.deepEqual(mic.frames, [frame]);
  assert.equal(mic.commits, 1);
  ordinary({ type: 'output_audio.delta', audio: frame });
  mic.emit({ type: 'task.command' });
  mic.emit({ type: 'transcription.started', utteranceId: 'u1' });
  mic.emit({ type: 'transcription.updated', utteranceId: 'u1', text: '打开', provisional: '设' });
  mic.emit({ type: 'transcription.completed', utteranceId: 'u1', text: '打开设置' });
  mic.emit({ type: 'transcription.started', utteranceId: 'u2' });
  mic.emit({ type: 'transcription.updated', utteranceId: 'u2', text: '先别' });
  mic.emit({ type: 'closed', reason: 'sensitive reason' });
  assert.equal(mic.signal.aborted, true);
  assert.equal(mic.closed, true);
  assert.equal(sent.findLast(event => event.type === 'operation.state').desktop.mode, 'paused');
  assert.doesNotMatch(JSON.stringify(sent), /sensitive reason|task.command/u);
  socket.emit('message', frame, true);
  assert.equal(mic.frames.length, 1);
  let ready;
  pendingHandshake = new Promise(resolve => { ready = resolve; });
  await control('desktopText', '只看标题');
  await control('resume');
  assert.equal(operationsSeen.at(-1), '只看标题', 'a duplicate resume cannot bypass ASR startup');
  ready();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(microphones.length, 2);
  mic.emit({ type: 'transcription.completed', utteranceId: 'u2', text: '保存' });
  assert.deepEqual(operationsSeen, [
    { id: 'u1', revision: 1, text: '', tail: '', final: false },
    { id: 'u1', revision: 2, text: '打开', tail: '设', final: false },
    { id: 'u1', revision: 3, text: '打开设置', tail: '', final: true },
    { id: 'u2', revision: 1, text: '', tail: '', final: false },
    { id: 'u2', revision: 2, text: '先别', tail: '', final: false },
    'pause', { id: 'u2', revision: 3, text: '', tail: '', final: true },
    '只看标题', 'resume',
  ]);
  await control('exit');
  assert.equal(calls, 2);
  assert.equal(speaker, false);
  assert.equal(microphones[1].closed, true);
  assert.equal(reserved, 0);
  assert.equal(operationsSeen.at(-1), 'close');
  socket.close();
});

test('resume drains the new opening before old work, rejects stale receipts and restores after microphone teardown', async () => {
  const sent = [], seen = [];
  const socket = Object.assign(new EventEmitter(), {
    readyState: 1,
    send(data) { sent.push(JSON.parse(data)); },
    close() { this.emit('close'); },
  });
  let detection, closing, failAsr = false, failCall = false;
  const screenVoice = {
    async open() {
      if (failCall) throw new Error('ordinary provider offline');
      seen.push('call');
      return { id: 'voice' };
    },
    subscribe() { return () => {}; },
    reserveAudio() { return () => {}; },
    async openTranscription(id, signal, emit) {
      if (failAsr) throw new Error('unavailable');
      return {
        appendAudio(frame) { seen.push([...frame]); },
        async drainAudio() {
          if (!detection) return;
          await detection;
          emit({ type: 'transcription.started', utteranceId: 'correction' });
        },
        async close() { await closing; },
      };
    },
    isSpeakerEnabled: () => true,
    isScreenSharing: () => false,
    isManualSubmitEnabled: () => false,
    currentCallActivity: () => undefined,
    currentCallResult: () => undefined,
    pendingSpokenTaskIds: () => [],
    async close() {},
  };
  const operations = async () => ({
    transcript(update) { seen.push(update.id); },
    pause() { seen.push('pause'); },
    resume() { seen.push('resume'); },
    close() { seen.push('close'); },
  });
  await attachVoiceSocket({ screenVoice }, socket, 'marina', { closeOnDisconnect: true, operations });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const send = async frame => {
    socket.emit('message', Buffer.from(JSON.stringify(frame)), false);
    await flush();
  };
  const control = action => send({ type: 'operation.control', id: 'desktop', action, buffering: true });
  const state = () => sent.findLast(frame => frame.type === 'operation.state');
  await control('desktop');
  await control('pause');
  await control('resume');
  const stale = state().desktop.openingAudio;
  assert.equal(state().mode, 'hold');
  await control('pause');
  await control('resume');
  const revision = state().desktop.openingAudio;
  assert.ok(revision > stale);
  await send({ type: 'audio.ready', revision: stale });
  assert.equal(seen.at(-1), 'pause');
  socket.emit('message', Buffer.from([1, 2]), true);
  let detected;
  detection = new Promise(resolve => { detected = resolve; });
  await send({ type: 'audio.ready', revision });
  assert.deepEqual(seen.at(-1), [1, 2]);
  detected();
  await flush();
  await send({ type: 'audio.ready', revision });
  assert.deepEqual(seen.slice(-3), [[1, 2], 'correction', 'resume']);
  assert.equal(state().mode, 'continuous');
  await control('pause');
  detection = undefined;
  failAsr = true;
  await control('resume');
  assert.equal(state().desktop.mode, 'paused', 'lost correction keeps the existing queue frozen');
  failAsr = false;
  await control('resume');
  await send({ type: 'audio.ready', revision: state().desktop.openingAudio });
  let closed;
  closing = new Promise(resolve => { closed = resolve; });
  await control('exit');
  assert.equal(seen.at(-1), 'close');
  closed();
  await flush();
  assert.equal(seen.at(-1), 'call');
  failCall = true;
  await control('desktop');
  await control('exit');
  assert.equal(sent.at(-1).desktopOnly, true);
  failCall = false;
  await control('desktop');
  await control('exit');
  assert.equal(sent.at(-1).desktopOnly, false, 'a one-off call failure cannot disable later restores');
  socket.close();
});

test('lost corrections require replacement speech or text before the old queue may resume', async t => {
  let microphone;
  const frames = [], queue = [];
  const operations = new VoiceOperations('marina', async () => ({
    transcript(update) { if (update.final) queue.push(update.text); },
    text(text) { queue.push(text); },
    pause() { queue.push('pause'); },
    resume() { queue.push('review'); },
    close() {},
  }), event => frames.push(event), async () => {}, async () => {},
  async (signal, emit) => {
    microphone = emit;
    return { appendAudio() {}, commitAudio() {}, async close() {} };
  }, [vision]);
  t.after(() => operations.close());
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const state = () => frames.findLast(frame => frame.type === 'operation.state');
  const action = async (action, extra) => {
    operations.control({ type: 'operation.control', action, ...extra });
    await flush();
  };
  const replay = async () => {
    await action('resume', { buffering: true });
    operations.control({ type: 'audio.ready', revision: state().desktop.openingAudio });
    await flush();
    assert.equal(state().mode, 'continuous');
    assert.match(state().message, /任务仍暂停/u);
    assert.equal(state().desktop.needsCorrection, true);
  };
  const say = (utteranceId, type, text) => microphone({ type: 'transcription.' + type, utteranceId, text });
  await action('desktop', { id: 'desktop' });
  say('original', 'completed', '保存文件');
  say('change', 'updated', '先别保存');
  const stale = microphone;
  say('change', 'failed');
  assert.equal(state().desktop.mode, 'paused');
  assert.equal(state().desktop.needsCorrection, true);
  await replay();
  stale({ type: 'transcription.completed', utteranceId: 'change', text: '保存' });
  await action('resume');
  say('noise', 'started');
  say('noise', 'discarded');
  say('retry', 'updated', '别保存');
  await flush();
  assert.deepEqual(queue, ['保存文件', 'pause', '', '']);
  say('retry', 'completed', '先别保存');
  await flush();
  assert.deepEqual(queue.slice(-2), ['先别保存', 'review']);
  microphone({ type: 'closed' });
  await replay();
  await action('pause');
  await replay();
  await action('desktopText', { text: '取消保存' });
  assert.deepEqual(queue.slice(-4), ['pause', 'pause', '取消保存', 'review']);
  say('truncated', 'updated', '不要');
  say('truncated', 'discarded');
  assert.equal(state().desktop.mode, 'paused');
  await replay();
  await action('desktopText', { text: '只读标题' });
  assert.deepEqual(queue.slice(-2), ['只读标题', 'review']);
  await action('pause', { openingLost: true });
  await replay();
  say('again', 'completed', '继续读标题');
  await flush();
  assert.deepEqual(queue.slice(-2), ['继续读标题', 'review']);
  await action('pause');
  await action('resume');
  assert.deepEqual(queue.slice(-2), ['pause', 'review'], 'manual pause alone requires no replacement');
});

test('approval reminders identify the action and clear after a decision', () => {
  const events = [];
  const voice = {
    reportApprovalRequired(id, approval) { events.push(['required', id, approval]); },
    reportApprovalResolved(id, approvalId, outcome) { events.push(['resolved', id, approvalId, outcome]); },
  };
  const notifier = new CallApprovalNotifier(voice);

  assert.equal(approvalActionLabel('exec_command'), '运行命令');
  assert.equal(approvalActionLabel('apply_patch'), '修改文件');
  assert.equal(approvalActionLabel('screen_now'), '读取内容');
  assert.equal(notifier.asked('session-1', 'voice-1', { id: 'approval-1', toolName: 'exec_command' }), true);
  assert.equal(notifier.asked('session-1', 'voice-1', { id: 'approval-1', toolName: 'exec_command' }), false);
  assert.deepEqual(events, [[
    'required',
    'voice-1',
    { id: 'approval-1', action: '运行命令' },
  ]]);
  assert.equal(notifier.decided('session-1', 'voice-1', { id: 'approval-1', outcome: 'approved' }), true);
  assert.equal(notifier.decided('session-1', 'voice-1', { id: 'approval-1', outcome: 'approved' }), false);
  assert.deepEqual(events[1], ['resolved', 'voice-1', 'approval-1', 'approved']);
});

test('only an explicit frontend interrupt is marked as a user-requested speech stop', async () => {
  const [runtime, web] = await Promise.all([
    readFile(new URL('../lib/voice-runtime.js', import.meta.url), 'utf8'),
    readFile(new URL('../lib/voice-web.js', import.meta.url), 'utf8'),
  ]);
  assert.match(web, /interruptResponse\(session\.id, \{ source: "frontend" \}\)/);
  assert.match(runtime, /type: "response\.interrupt\.requested", source: "frontend"/);
});

test('a cold call session resumes with its recorded model selection', async () => {
  const calls = [];
  const liveAgent = { id: 'session-1' };
  let active = false;
  const agents = { get: () => (active ? liveAgent : undefined) };
  const sessionController = {
    async projections(request, signal) {
      calls.push(['projections', request, signal]);
      return {
        kind: 'sequenced',
        asOfSeq: 10,
        values: {
          modelSelection: {
            pending: null,
            lastUsed: { provider: 'teamorouter', model: 'deepseek-flash', reasoningEffort: 'high' },
          },
        },
      };
    },
    async selectModel(request) {
      calls.push(['selectModel', request]);
      active = true;
      return { selected: request };
    },
  };
  const signal = new AbortController().signal;
  assert.equal(await ensureCallAgent(agents, sessionController, 'session-1', signal), liveAgent);
  assert.deepEqual(calls, [
    ['projections', { sessionId: 'session-1' }, signal],
    ['selectModel', {
      sessionId: 'session-1',
      provider: 'teamorouter',
      model: 'deepseek-flash',
      reasoningEffort: 'high',
    }],
  ]);
});

test('call tracking never changes reasoning selected by the user', () => {
  const selected = [];
  let current = { provider: 'teamorouter', model: 'deepseek-flash', reasoningEffort: 'high' };
  const agent = {
    id: 'session-1',
    model: {
      current: () => ({ ...current }),
      select(selection) { current = { ...selection }; selected.push({ ...selection }); },
    },
  };
  const tracker = new CallTurnTracker();
  tracker.mark('call-1', 'session-1', current);

  assert.equal(tracker.claim(agent, {
    source: { kind: 'user', rpcId: 'web-1' },
  }, 1), false);
  assert.equal(selected.length, 0);

  assert.equal(tracker.claim(agent, {
    source: { kind: 'user', rpcId: 'call-1' },
  }, 2), true);
  assert.equal(tracker.isActive('session-1'), true);
  assert.deepEqual(current, { provider: 'teamorouter', model: 'deepseek-flash', reasoningEffort: 'high' });

  assert.equal(tracker.finish(agent, 2), true);
  assert.equal(tracker.isActive('session-1'), false);
  assert.deepEqual(current, { provider: 'teamorouter', model: 'deepseek-flash', reasoningEffort: 'high' });
  assert.deepEqual(selected, []);
});

test('queued call turns remain tracked after the user switches models', () => {
  let current = { provider: 'volcengine', model: 'glm-flash', reasoningEffort: 'max' };
  const agent = {
    id: 'session-1',
    model: {
      current: () => ({ ...current }),
      select(selection) { current = { ...selection }; },
    },
  };
  const tracker = new CallTurnTracker();
  tracker.mark('call-1', 'session-1', current);
  current = { provider: 'new-provider', model: 'new-model' };

  assert.equal(tracker.claim(agent, { source: { kind: 'user', rpcId: 'call-1' } }, 2), true);
  assert.equal(tracker.isActive('session-1'), true);
  assert.deepEqual(current, { provider: 'new-provider', model: 'new-model' });
  assert.equal(tracker.finish(agent, 2), true);
  assert.deepEqual(current, { provider: 'new-provider', model: 'new-model' });
});

test('call turn cleanup preserves a model selection changed by the user mid-turn', () => {
  let current = { provider: 'teamorouter', model: 'deepseek-flash', reasoningEffort: 'high' };
  const agent = {
    id: 'session-1',
    model: {
      current: () => ({ ...current }),
      select(selection) { current = { ...selection }; },
    },
  };
  const tracker = new CallTurnTracker();
  tracker.mark('call-1', 'session-1', current);
  tracker.claim(agent, { source: { kind: 'user', rpcId: 'call-1' } }, 3);

  current = { provider: 'teamorouter', model: 'deepseek-flash', reasoningEffort: 'low' };
  tracker.finish(agent, 3);
  assert.deepEqual(current, { provider: 'teamorouter', model: 'deepseek-flash', reasoningEffort: 'low' });
});

test('call messages only attach a screenshot while sharing is enabled', () => {
  assert.deepEqual(callPromptContent('你好'), [{ type: 'text', text: '你好' }]);
  const shared = callPromptContent('这里是什么', Buffer.from('screen'));
  assert.equal(shared[1].type, 'image');
  assert.equal(shared[1].data, Buffer.from('screen').toString('base64'));
});

test('voice call creates a normal visible user prompt instead of steering an execution', async () => {
  const content = callPromptContent('听得到吗');
  const calls = [];
  const sessionController = {
    prompt(request, signal) {
      calls.push([request, signal]);
      return Promise.resolve({ accepted: true });
    },
  };
  const signal = new AbortController().signal;

  const result = await submitCallTurn(sessionController, 'session-1', content, {
    requestId: 'request-1',
    signal,
  });

  assert.deepEqual(result, { accepted: true });
  assert.deepEqual(calls, [[{
    requestId: 'request-1',
    sessionId: 'session-1',
    mode: 'queue',
    content,
  }, signal]]);
});

test('screen sharing submits the original text and one image in the same visible prompt', () => {
  const content = callPromptContent('这个报错是什么意思', Buffer.from('png-bytes'), {
    imageName: 'screen.png',
  });
  assert.deepEqual(content, [
    { type: 'text', text: '这个报错是什么意思' },
    { type: 'image', mediaType: 'image/png', data: Buffer.from('png-bytes').toString('base64'), name: 'screen.png' },
  ]);
});

test('Audio 3.1 Flash is the only realtime model and has the expected defaults', () => {
  const settings = normalizeCallSettings();
  assert.deepEqual(
    { model: settings.model, voice: settings.voice, rateMultiplier: settings.rateMultiplier },
    { model: AUDIO_REALTIME_MODEL, voice: DEFAULT_AUDIO_REALTIME_VOICE, rateMultiplier: 1 },
  );
  assert.deepEqual(BAILIAN_REALTIME_MODELS, [{ id: AUDIO_REALTIME_MODEL, defaultVoice: DEFAULT_AUDIO_REALTIME_VOICE }]);
  assert.equal(REALTIME_VOICES.some(voice => voice.id.startsWith('qwen-omni-vc-')), false);
  assert.equal(settings.schemaVersion, SETTINGS_SCHEMA_VERSION);
  assert.equal(settings.ttsModel, TTS_MODEL);
  assert.equal(settings.ttsVoice, DEFAULT_TTS_VOICE);
  assert.equal(TTS_VOICES[0].id, 'longfeifei_v3.1');
  assert.equal(settings.websocketUrl, '');
  assert.equal(DASHSCOPE_API_KEY_REF, 'DASHSCOPE_API_KEY');
  assert.equal(normalizeCallSettings({ rateMultiplier: 3 }).rateMultiplier, 2);
  assert.equal(normalizeCallSettings({ rateMultiplier: 0.2 }).rateMultiplier, 0.5);
  assert.throws(() => normalizeCallSettings({ websocketUrl: BAILIAN_URL, model: OLD_OMNI_MODEL }, { strict: true }), /须使用 Audio 3.1 Flash/);
  assert.throws(() => normalizeCallSettings({ websocketUrl: BAILIAN_URL, voice: 'Tina\nRyan' }, { strict: true }), /音色 ID 无效/);
});

test('settings and runtime only accept official Bailian WebSocket endpoints', () => {
  const strict = { strict: true };
  assert.throws(() => normalizeCallSettings({}, strict), /请填写阿里云百炼业务空间/);
  for (const websocketUrl of [
    MODELGO_URL,
    'wss://example.com/api-ws/v1/realtime',
    BAILIAN_URL.replace('wss:', 'ws:'),
    BAILIAN_URL.replace('wss://', 'wss://account@'),
    BAILIAN_URL.replace('.com/', '.com:2222/'),
    BAILIAN_URL.replace('.com/', '.com.example.com/'),
    BAILIAN_URL + '?api_key=test',
    BAILIAN_URL + '#untrusted',
  ]) {
    assert.throws(() => normalizeCallSettings({ websocketUrl }, strict), /阿里云百炼的官方/);
    assert.throws(() => buildRealtimeWebSocketUrl(websocketUrl), /阿里云百炼的官方/);
  }
  assert.equal(buildRealtimeWebSocketUrl(BAILIAN_URL + '?model=old'), BAILIAN_URL + '?model=' + AUDIO_REALTIME_MODEL);
});

test('hotword settings trim lines, preserve phrases and enforce the unique word limit', () => {
  const strict = { strict: true };
  const normalize = (hotwords, options) => normalizeCallSettings({ websocketUrl: BAILIAN_URL, hotwords }, options).hotwords;
  const words = ['  百炼  ', ' ', '百炼', 'DeepSeek', 'deepseek', '  open  source  '];
  assert.deepEqual(normalize(words, strict), [
    '百炼', 'DeepSeek', 'deepseek', 'open  source',
  ]);

  const limit = Array.from({ length: MAX_HOTWORDS }, (_, index) => `热词 ${index}`);
  assert.deepEqual(normalize([...limit, limit[0], ' '], strict), limit);
  assert.throws(() => normalize([...limit, '超出上限'], strict), /最多保留 2000 条/);
  assert.deepEqual(normalize([...limit, '超出上限']), limit);

  assert.throws(() => normalize('百炼', strict), /须为字符串列表/);
  assert.throws(() => normalize([1], strict), /每个热词须为字符串/);
  for (const separator of ['\n', '\r\n', '\u2028', '\u2029']) {
    const wordsWithNewline = [`百炼${separator}千问`];
    assert.throws(() => normalize(wordsWithNewline, strict), /每个热词只能占一行/);
    assert.deepEqual(normalize(wordsWithNewline), []);
  }
  assert.deepEqual(normalize(null), []);
  assert.deepEqual(normalize([1, ' 千问 ']), ['千问']);
});

test('Bailian Audio settings validate catalog voices and their regions', () => {
  const strict = { strict: true };
  const input = { websocketUrl: BAILIAN_URL, model: AUDIO_REALTIME_MODEL };
  const defaults = normalizeCallSettings(input, strict);
  assert.equal(defaults.voice, DEFAULT_AUDIO_REALTIME_VOICE);
  for (const voice of ['Tina', 'qwen-omni-vc-example', 'longfeifei_v3.1', 'longjing_v3.1']) {
    assert.equal(normalizeCallSettings({ ...input, voice }).voice, DEFAULT_AUDIO_REALTIME_VOICE);
    assert.throws(() => normalizeCallSettings({ ...input, voice }, strict), /与 Audio 3.1 Flash 不兼容/);
  }
  const configured = normalizeCallSettings({ ...input, voice: 'anyuqing_v3.1' }, strict);
  assert.equal(configured.voice, 'anyuqing_v3.1');
  assert.deepEqual(normalizeCallSettings(configured, strict), configured);

  const singapore = {
    ...input,
    websocketUrl: 'wss://workspace-test.ap-southeast-1.maas.aliyuncs.com/api-ws/v1/realtime',
  };
  for (const voice of ['longanlingxin', 'longanlufeng']) {
    assert.equal(normalizeCallSettings({ ...input, voice }, strict).voice, voice);
    assert.throws(() => normalizeCallSettings({ ...singapore, voice }, strict), /仅支持百炼北京地域/);
  }
  assert.throws(() => normalizeCallSettings({ ...singapore, voice: 'anyuqing_v3.1' }, strict), /仅支持百炼北京地域/);
  assert.equal(normalizeCallSettings({ ...singapore, voice: 'longanlingxin_v3.1' }, strict).voice, 'longanlingxin_v3.1');
});

test('TTS uses a fixed Flash model and validates its own catalog by region', () => {
  const strict = { strict: true };
  const beijing = { websocketUrl: BAILIAN_URL, voice: 'anyuqing_v3.1' };
  const singapore = { websocketUrl: BAILIAN_URL.replace('cn-beijing', 'ap-southeast-1') };
  const selected = normalizeCallSettings({ ...beijing, ttsVoice: 'longfeifei_v3.1' }, strict);
  assert.equal(selected.voice, beijing.voice);
  assert.equal(selected.ttsVoice, 'longfeifei_v3.1');
  assert.equal(TTS_VOICES.find(voice => voice.id === selected.ttsVoice).region, 'cn-beijing');
  assert.throws(() => normalizeCallSettings({ ...beijing, ttsModel: 'qwen-audio-3.1-tts-plus' }, strict), /朗读模型须使用/);
  assert.throws(() => normalizeCallSettings({ ...beijing, ttsVoice: 'longanqian_v3.1' }, strict), /TTS 音色.*不兼容/);
  assert.throws(() => normalizeCallSettings({ ...singapore, ttsVoice: selected.ttsVoice }, strict), /TTS 音色仅支持百炼北京地域/);
  assert.equal(normalizeCallSettings(singapore, strict).ttsVoice, 'longanlingxin_v3.1');
  assert.equal(normalizeCallSettings({ ...singapore, ttsVoice: selected.ttsVoice }).ttsVoice, 'longanlingxin_v3.1');
});

test('legacy single-address settings retain Bailian values and ignore ModelGo selections', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'voice-legacy-settings-'));
  const env = { DSH_HOME: directory };
  const target = join(directory, 'screen-voice-realtime.settings.json');
  const oldValues = { schemaVersion: 5, model: 'custom-bailian-model', voice: 'Eliška', rateMultiplier: 1.4 };
  try {
    await writeFile(target, JSON.stringify({ ...oldValues, websocketUrl: BAILIAN_URL }));
    const bailian = await readCallSettings(env);
    assert.equal(bailian.websocketUrl, BAILIAN_URL);
    assert.equal(bailian.model, AUDIO_REALTIME_MODEL);
    assert.equal(bailian.voice, DEFAULT_AUDIO_REALTIME_VOICE);
    assert.equal(bailian.rateMultiplier, oldValues.rateMultiplier);
    assert.deepEqual(bailian.hotwords, []);

    await writeFile(target, JSON.stringify({ ...oldValues, websocketUrl: MODELGO_URL }));
    const modelgo = await readCallSettings(env);
    assert.equal(modelgo.websocketUrl, '');
    assert.equal(modelgo.model, AUDIO_REALTIME_MODEL);
    assert.equal(modelgo.voice, DEFAULT_AUDIO_REALTIME_VOICE);
    assert.equal(modelgo.rateMultiplier, oldValues.rateMultiplier);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('removed platform settings migrate the saved Bailian slot and preserve shared preferences', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'voice-multi-platform-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env = { DSH_HOME: directory };
  const target = join(directory, 'screen-voice-realtime.settings.json');
  const oldSettings = {
    schemaVersion: 7,
    platform: 'modelgo',
    websocketUrl: MODELGO_URL,
    websocketUrls: { modelgo: MODELGO_URL, bailian: BAILIAN_URL },
    model: 'modelgo-only',
    voice: 'ModelGo Voice',
    bailian: {
      model: AUDIO_REALTIME_MODEL,
      voices: { [AUDIO_REALTIME_MODEL]: 'anyuqing_v3.1', [OLD_OMNI_MODEL]: 'Tina' },
    },
    rateMultiplier: 1.4,
    hotwords: ['DeepSeek'],
  };
  await writeFile(target, JSON.stringify(oldSettings));
  const migrated = await readCallSettings(env);
  assert.equal(migrated.websocketUrl, BAILIAN_URL);
  assert.equal(migrated.model, AUDIO_REALTIME_MODEL);
  assert.equal(migrated.voice, 'anyuqing_v3.1');
  assert.equal(migrated.rateMultiplier, 1.4);
  assert.deepEqual(migrated.hotwords, ['DeepSeek']);
  assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), oldSettings);
  assert.deepEqual(await writeCallSettings(migrated, env), migrated);
  assert.deepEqual(await readCallSettings(env), migrated);

  await writeFile(target, JSON.stringify({ ...oldSettings, platform: 'bailian', websocketUrl: BAILIAN_URL, model: OLD_OMNI_MODEL, voice: 'Eliška' }));
  const active = await readCallSettings(env);
  assert.equal(active.model, AUDIO_REALTIME_MODEL);
  assert.equal(active.voice, 'anyuqing_v3.1');

  await writeFile(target, JSON.stringify({
    ...oldSettings,
    websocketUrls: { modelgo: MODELGO_URL, bailian: '' },
    bailian: { model: oldSettings.model, voices: { [oldSettings.model]: oldSettings.voice } },
  }));
  const modelgoOnly = await readCallSettings(env);
  assert.equal(modelgoOnly.websocketUrl, '');
  assert.equal(modelgoOnly.model, AUDIO_REALTIME_MODEL);
  assert.equal(modelgoOnly.voice, DEFAULT_AUDIO_REALTIME_VOICE);
  assert.deepEqual(modelgoOnly.hotwords, oldSettings.hotwords);
});

test('v8 settings migrate the current or remembered Audio voice with safe fallbacks', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'voice-v8-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env = { DSH_HOME: directory };
  const target = join(directory, 'screen-voice-realtime.settings.json');
  const oldSettings = {
    schemaVersion: 8,
    websocketUrl: BAILIAN_URL,
    modelVoices: { [AUDIO_REALTIME_MODEL]: 'longanlingxin_v3.1', [OLD_OMNI_MODEL]: 'Tina' },
    rateMultiplier: 1.4,
    hotwords: ['DeepSeek'],
  };
  for (const [model, voice, expected] of [
    [AUDIO_REALTIME_MODEL, 'anyuqing_v3.1', 'anyuqing_v3.1'],
    [OLD_OMNI_MODEL, 'Tina', 'longanlingxin_v3.1'],
    [AUDIO_REALTIME_MODEL, 'longfeifei_v3.1', DEFAULT_AUDIO_REALTIME_VOICE],
  ]) {
    await writeFile(target, JSON.stringify({ ...oldSettings, model, voice }));
    assert.deepEqual(await readCallSettings(env), {
      schemaVersion: SETTINGS_SCHEMA_VERSION,
      websocketUrl: BAILIAN_URL,
      model: AUDIO_REALTIME_MODEL,
      voice: expected,
      ttsModel: TTS_MODEL,
      ttsVoice: DEFAULT_TTS_VOICE,
      rateMultiplier: 1.4,
      hotwords: ['DeepSeek'],
      autoReadReplies: false,
    });
  }
});

test('settings persist the canonical fields and exclude API keys and voice catalog', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'voice-settings-'));
  const env = { DSH_HOME: directory };
  try {
    const settings = await writeCallSettings({
      websocketUrl: BAILIAN_URL,
      model: AUDIO_REALTIME_MODEL,
      voice: 'longanlingxin_v3.1',
      ttsVoice: 'longjing_v3.1',
      rateMultiplier: 1.4,
      hotwords: ['  百炼  ', 'DeepSeek', '百炼'],
      autoReadReplies: true,
      apiKey: 'server-secret',
      MODELGO_API_KEY: 'server-secret',
      DASHSCOPE_API_KEY: 'bailian-secret',
    }, env);
    const saved = await readFile(join(directory, 'screen-voice-realtime.settings.json'), 'utf8');
    assert.doesNotMatch(saved, /apiKey|MODELGO_API_KEY|DASHSCOPE_API_KEY|server-secret|bailian-secret/);
    assert.deepEqual(Object.keys(JSON.parse(saved)).sort(), [
      'autoReadReplies', 'hotwords', 'model', 'rateMultiplier', 'schemaVersion', 'ttsModel', 'ttsVoice', 'voice', 'websocketUrl',
    ]);
    assert.equal(settings.rateMultiplier, 1.4);
    assert.deepEqual(settings.hotwords, ['百炼', 'DeepSeek']);
    assert.equal(settings.websocketUrl, BAILIAN_URL);
    assert.equal(settings.model, AUDIO_REALTIME_MODEL);
    assert.equal(settings.voice, 'longanlingxin_v3.1');
    assert.equal(settings.ttsModel, TTS_MODEL);
    assert.equal(settings.ttsVoice, 'longjing_v3.1');
    assert.equal(settings.autoReadReplies, true);
    assert.deepEqual(await readCallSettings(env), settings);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('browser playback decodes Bailian PCM at the negotiated sample rate', async () => {
  const client = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
  assert.match(client, /view\.getInt16\(index \* 2, true\) \/ 32768/);
  assert.match(client, /this\.outputAudio\.outputSampleRate/);
});

test('native call surface keeps the existing dimensions and Electron drag regions', async () => {
  const client = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
  assert.match(client, /background:transparent!important/);
  assert.match(client, /你好，有什么想聊的？/);
  assert.doesNotMatch(client, /可以听见，有什么想聊的？/);
  assert.match(client, /\.dsc-control\{[^}]*width:24px;height:24px/);
  assert.match(client, /backdrop-filter:blur\(28px\)/);
  assert.match(client, /className: 'dsc-approval'/);
  assert.match(client, /event\.type === 'approval\.required'/);
  assert.match(client, /event\.type === 'approval\.resolved'/);
  assert.match(client, /snapshot\.state === 'speaking' && React\.createElement\('button', \{ type: 'button', className: 'dsc-interrupt'/);
  assert.match(client, /className: 'dsc-control-group'/);
  assert.match(client, /type: 'response\.interrupt'/);
  assert.match(client, /\.dsc-call-shell\{[^}]*width:280px;height:420px;box-shadow:/);
  assert.match(client, /\.dsc-call-shell\[data-compact="true"\]\{[^}]*width:192px;height:40px;box-shadow:/);
  assert.match(client, /\.dsc-call-head,\.dsc-window-drag\{-webkit-app-region:drag\}/);
  assert.match(client, /\.dsc-window-actions\{-webkit-app-region:no-drag\}/);
});

test('native floating palette stays light and readable over a dark DSH theme', async () => {
  const client = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
  const shell = client.match(/\.dsc-call-shell\{[^}]*background:linear-gradient\([^,]+,#([0-9a-f]{6}),#([0-9a-f]{6})\)[^}]*color:#([0-9a-f]{6})/i);
  assert.ok(shell, 'native shell must define its own fixed background and text colors');
  const foreground = [
    Number.parseInt(shell[3].slice(0, 2), 16),
    Number.parseInt(shell[3].slice(2, 4), 16),
    Number.parseInt(shell[3].slice(4, 6), 16),
  ];
  const background = [0, 2, 4].map(offset => Number.parseInt(shell[2].slice(offset, offset + 2), 16));
  const luminance = (rgb) => {
    const channels = rgb.map((channel) => {
      const value = channel / 255;
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  };
  const light = Math.max(luminance(foreground), luminance(background));
  const dark = Math.min(luminance(foreground), luminance(background));
  assert.ok((light + 0.05) / (dark + 0.05) >= 7, 'native body text must retain enhanced contrast over a dark desktop');
  assert.match(client, /html\[data-screen-voice-native="1"\]\{color-scheme:light!important/);
  assert.match(client, /\.dsc-live\{opacity:1\}/);
  assert.match(client, /\.dsc-call-empty small\{[^}]*color:#5b636e/);
  assert.match(client, /\.dsc-input::placeholder\{color:#5b636e;opacity:1\}/);
  assert.doesNotMatch(client, /#969ba[56]|\.dsc-live\{opacity:\.62\}/);
});

test('native controls retain a light copy menu without hover labels', async () => {
  const client = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
  assert.match(client, /\.dsc-context-menu\{[^}]*background:#fff;[^}]*color:#202228/);
  assert.match(client, /onContextMenu: openContextMenu/);
  assert.match(client, /className: 'dsc-context-menu'/);
  assert.match(client, /document\.execCommand\('copy'\)/);
  assert.doesNotMatch(client, /className: 'dsc-control[^']*'[^\n]*title:/);
});

test('muted microphone uses a persistent red warning state', async () => {
  const client = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
  assert.match(client, /\.dsc-control-mic\[data-muted="true"\]\{color:#d44840;background:rgba\(212,72,64,\.1\)\}/);
  assert.match(client, /'data-muted': micMuted/);
  assert.match(client, /micMuted \? icons\.muted\(\) : icons\.mic\(\)/);
});

test('native call textarea grows with its content and only scrolls at the height limit', async () => {
  const client = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
  assert.match(client, /\.dsc-input\{[^}]*font:12px\/1\.4/);
  assert.match(client, /document\.querySelector\('style\[data-plugin-css="voice"\]'\) \|\| document\.createElement\('style'\)/);
  assert.doesNotMatch(client, /if \(!document\.querySelector\('style\[data-plugin-css="voice"\]'\)\)/);
  assert.match(client, /const inputRef = React\.useRef\(null\)/);
  assert.match(client, /input\.style\.setProperty\('font-size', '12px', 'important'\)/);
  assert.match(client, /input\.style\.height = 'auto'/);
  assert.match(client, /Math\.min\(contentHeight, 92\)/);
  assert.match(client, /input\.style\.overflowY = contentHeight > 92 \? 'auto' : 'hidden'/);
  assert.match(client, /React\.useLayoutEffect\(\(\) => \{ resizeInput\(\); \}, \[draft, compact, showComposer, desktopCommand\]\)/);
  assert.match(client, /className: 'dsc-input', ref: inputRef/);
});

test('hangup signals the native window before asynchronous media cleanup', async () => {
  const client = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
  assert.match(client, /const hangup = \(\) => \{\s*void controller\.stop\(\);\s*if \(desktop\)\s*window\.screenVoiceNative\?\.close\(\);\s*else\s*void postJson\('\/screen-voice\/native\/close'/);
  const host = await readFile(new URL('../lib/index.js', import.meta.url), 'utf8');
  assert.match(host, /const NATIVE_CLOSE_PATH = '\/screen-voice\/native\/close'/);
});

test('native window URL selects the requested session before authentication', () => {
  const result = buildNativeUrl('http://127.0.0.1:3080/', 'session 1', (url) => `${url}?token=secret`);
  const parsed = new URL(result);
  assert.equal(parsed.searchParams.get('token'), 'secret');
  const fragment = new URLSearchParams(parsed.hash.slice(1));
  assert.equal(fragment.get('screenVoiceNative'), '1');
  assert.equal(fragment.get('screenVoiceSession'), 'session 1');
});

test('capture arguments honor the requested maximum width', () => {
  const args = buildCaptureArgs('frame.png', { maxWidth: 1920 });
  assert.ok(args.includes('scale=1920:-2'));
});

test('native capture preserves the desktop resolution', () => {
  const args = buildCaptureArgs('frame.png', { maxWidth: null });
  assert.equal(args.includes('-vf'), false);
  assert.equal(args.some((arg) => String(arg).startsWith('scale=')), false);
});

test('web message endpoint only accepts same-site marked POST requests', () => {
  assert.equal(webMessageRequestAllowed({
    method: 'POST',
    headers: { 'x-workpai-screen-voice': '1', 'sec-fetch-site': 'same-origin' },
  }), true);
  assert.equal(webMessageRequestAllowed({
    method: 'GET',
    headers: { 'x-workpai-screen-voice': '1' },
  }), false);
  assert.equal(webMessageRequestAllowed({
    method: 'POST',
    headers: { 'x-workpai-screen-voice': '1', 'sec-fetch-site': 'cross-site' },
  }), false);
});

test('defineTool fallback returns a registry-ready tool', async () => {
  const tool = defineToolCompat({
    name: 'example',
    parameters: {
      action: { type: 'string', required: true },
      payload: { type: 'json' },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          text: { type: 'string', required: true },
        },
      },
      render(_args, value) {
        return [{ type: 'text', text: value.text }];
      },
    },
    async execute(args) {
      return { text: args.action };
    },
  });

  assert.equal(typeof tool.execute, 'function');
  assert.equal('call' in tool, false);
  assert.deepEqual(tool.parameters, {
    type: 'object',
    properties: {
      action: { type: 'string' },
      payload: {},
    },
    required: ['action'],
  });
  assert.deepEqual(tool.output.schema, {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
  });
  assert.deepEqual(await tool.execute({ action: 'ok' }, {}), { text: 'ok' });
});
