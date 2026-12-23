import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { Context } from '@deepseek-ai/cordis';
import { VoiceRuntime } from 'voice/voice-runtime';
import { marinaVoiceOperations, openVoiceStream } from './voice-host.mjs';

const desktopModels = {
  async listDesktop() {
    return ['a', 'b'].map(id => ({
      routeId: id.repeat(64), provider: 'lab', model: 'vision-' + id,
      label: 'Vision ' + id, providerLabel: 'Lab', protocol: 'openai-completions',
    }));
  },
  async resolveDesktop(binding) {
    return { ...binding, baseUrl: 'https://desktop.example/v1', apiKey: 'desktop-test-key', acceptsImages: true };
  },
};

async function setup(t, {
  desktopOnly = false, worker = false, supported = true, handshake, unavailableCredential, workerModels = desktopModels,
  selectedModel = { provider: 'lab', model: 'vision-a' },
} = {}) {
  const sessionId = worker ? 'worker' : 'marina';
  const voice = new VoiceRuntime(new Context());
  const calls = [], microphones = [], connections = [], prompts = [], frames = [], actions = [];
  const lifetime = new AbortController();
  const router = {
    activeSessionId: () => 'marina', acceptsInput: () => !lifetime.signal.aborted,
    currentModel: async () => selectedModel,
  };
  const credentialReads = [];
  const credentials = {
    async resolve(ref) {
      credentialReads.push(ref);
      if (ref === unavailableCredential) throw new Error('private-credential-error');
      if (ref === 'DASHSCOPE_API_KEY') return { value: 'ordinary-test-key' };
      throw new Error('Unexpected credential lookup');
    },
  };
  const ctx = {
    screenVoice: voice, logger: console,
    get: service => service === 'credentials' ? credentials : undefined,
    get agents() { throw new Error('desktop control attempted to open the chat agent'); },
    get llm() { throw new Error('desktop control attempted to select another model'); },
  };
  voice.registerDriver({ event: (_, event) => {
    if (event.type === 'task.command') prompts.push(event.call.command);
  } });
  if (worker) voice.registerWorkerTarget({ isWorker: () => true, submit: async () => ({ status: 'completed' }) });
  voice.registerProvider({
    id: 'bailian', available: () => true,
    async connect({ emit, transcriptionOnly }) {
      const call = { emit, closed: false, audio: [], speaker: true };
      if (transcriptionOnly) microphones.push(call);
      else {
        calls.push(call);
        actions.push('open chat');
      }
      return {
        audio: { inputSampleRate: 16000, outputSampleRate: 24000, format: 'pcm_s16le' },
        interactionMode: 'frontend-agent',
        interruptResponse() {},
        setSpeakerEnabled(enabled) { call.speaker = enabled; },
        appendAudio(pcm) { call.audio.push(pcm); },
        commitAudio() {},
        async close() { call.closed = true; if (!transcriptionOnly) actions.push('close chat'); },
      };
    },
  });
  const operations = marinaVoiceOperations(ctx, router, sessionId, {
    supported, development: false, workerModels,
    async openControl(input) {
      const client = {
        ...input,
        transcripts: [], texts: [], closed: false,
        transcript(update) { this.transcripts.push(update); },
        text(text) { this.texts.push(text); },
        pause() { actions.push('pause'); },
        resume() { actions.push('resume'); },
        async close() { this.closed = true; actions.push('close desktop'); },
      };
      actions.push('open desktop');
      connections.push(client);
      await handshake?.(client, connections.length);
      return client;
    },
  });
  if (desktopOnly) operations.callAvailable = async () => false;
  const uplink = new TransformStream();
  const writer = uplink.writable.getWriter();
  const stream = openVoiceStream(ctx, sessionId, uplink.readable, lifetime.signal, { operations, allowScreenSharing: !worker });
  const reader = stream.getReader();
  const ready = JSON.parse((await reader.read()).value.text);
  const consume = (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      frames.push(value.text ? JSON.parse(value.text) : value);
    }
  })();
  t.after(async () => {
    lifetime.abort();
    await consume;
    assert.ok(credentialReads.every(ref => ref === 'DASHSCOPE_API_KEY'));
    assert.doesNotMatch(JSON.stringify([ready, ...frames]), /ark-test-key|desktop-test-key|ordinary-test-key|private-/);
  });
  const send = async frame => {
    await writer.write(frame);
    await flush();
  };
  const message = frame => send({ text: JSON.stringify(frame) });
  const control = (action, options) => message({ type: 'operation.control', action, ...options });
  const begin = () => control('desktop', { id: 'desktop', language: 'en' });
  const audio = () => send({ audio: 'AQI=' });
  const last = type => frames.findLast(frame => frame.type === type);
  return { voice, calls, microphones, connections, prompts, frames, actions, lifetime, ready, operations, message, control, begin, audio, last };
}

test('Marina shares a single frame on demand and revokes capture when switching to desktop control', async t => {
  const call = await setup(t);
  const id = call.ready.voiceSessionId;
  assert.equal(call.ready.allowScreenSharing, true);
  assert.equal(call.ready.screenSharing, false);
  assert.equal(typeof call.operations.captureScreen, 'function');
  const captured = [];
  call.operations.captureScreen = async signal => { captured.push(signal); return Buffer.from('frame'); };
  assert.equal(call.voice.captureSharedScreen(id), undefined);
  await call.message({ type: 'screen-sharing.set', enabled: true });
  assert.equal(captured.length, 0);
  assert.equal(call.connections.length, 0);
  assert.deepEqual(await call.voice.captureSharedScreen(id), Buffer.from('frame'));
  await call.message({ type: 'screen-sharing.set', enabled: false });
  assert.equal(captured[0].aborted, true);
  assert.equal(call.voice.captureSharedScreen(id), undefined);
  await call.message({ type: 'screen-sharing.set', enabled: true });
  const sharing = call.voice.screenSharingSignal(id);
  await call.begin();
  assert.equal(sharing.aborted, true);
  await call.control('exit');
  assert.equal(call.last('call.availability').desktopOnly, false);
  const [restoredId] = call.voice.sessions.keys();
  assert.equal(call.voice.isScreenSharing(restoredId), false);
});

test('native Marina releases chat before desktop control and restores the speaker preference only after desktop teardown', async t => {
  const call = await setup(t);
  assert.equal(call.ready.allowDesktopControl, true);
  assert.equal(call.ready.desktopOnly, false);
  const [chat] = call.calls;
  await call.message({ type: 'speaker.set', enabled: false });
  await call.audio();
  assert.equal(chat.audio.length, 1);
  await call.begin();
  assert.deepEqual(call.actions, ['open chat', 'close chat', 'open desktop']);
  const [desktop] = call.connections;
  assert.equal(typeof desktop.models.decide, 'function');
  assert.equal(typeof desktop.models.propose, 'function');
  assert.equal('decisionModel' in call.last('operation.state').desktop, false);
  assert.equal(desktop.language, 'en');
  assert.equal(desktop.sessionId, 'marina');
  assert.equal(desktop.valid(), true);
  assert.equal(call.last('operation.state').mode, 'continuous');
  await call.audio();
  const [mic] = call.microphones;
  assert.deepEqual(mic.audio, [Buffer.from([1, 2])]);
  mic.emit({ type: 'transcription.updated', utteranceId: 's1', text: '打开', provisional: '窗' });
  mic.emit({ type: 'transcription.completed', utteranceId: 's1', text: '打开窗口' });
  assert.deepEqual(desktop.transcripts, [
    { id: 's1', revision: 1, text: '打开', tail: '窗', final: false },
    { id: 's1', revision: 2, text: '打开窗口', tail: '', final: true },
  ]);
  assert.equal(chat.audio.length, 1);
  await call.message({ type: 'text.submit', text: 'late chat draft' });
  await call.message({ type: 'audio.commit' });
  const command = { type: 'task.command', call: { id: 'old', command: { type: 'route_transcription', input: 'late' } } };
  chat.emit(command);
  desktop.emit(command);
  desktop.emit({ type: 'status', mode: 'desktop', message: 'Reading', pending: 3, target: 'Document' });
  desktop.emit({ type: 'output_text.done', utteranceId: 'answer', text: 'Done' });
  desktop.emit({ type: 'desktop.pointer', kind: 'click', x: 1, y: 2 });
  desktop.emit({ type: 'output_audio.delta', audio: Buffer.from([1, 2]) });
  await flush();
  assert.deepEqual(call.prompts, []);
  assert.equal(call.last('task.command'), undefined);
  assert.equal(call.last('operation.state').desktop.pending, 3);
  assert.equal(call.last('output_text.done').text, 'Done');
  assert.equal(call.last('desktop.pointer').kind, 'click');
  assert.equal(call.frames.some(frame => frame.audio), false);
  await call.message({ type: 'speaker.set', enabled: true });
  desktop.emit({ type: 'output_audio.started', responseId: 'r' });
  desktop.emit({ type: 'output_audio.delta', audio: Buffer.from([3, 4]) });
  await call.message({ type: 'playback.ended' });
  assert.equal(call.last('speech.turn.started'), undefined);
  assert.equal(call.frames.some(frame => frame.audio), false);
  assert.equal(call.last('speaker.updated').enabled, false);
  await call.control('exit');
  assert.equal(mic.closed, true);
  assert.equal(desktop.signal.aborted, true);
  assert.deepEqual(call.actions.slice(-2), ['close desktop', 'open chat']);
  assert.equal(call.calls[1].speaker, false);
  assert.equal(call.last('speaker.updated').enabled, false);
  assert.equal(call.last('operation.state').active, false);
  assert.equal(call.last('call.availability').desktopOnly, false);
  desktop.emit({ type: 'status', mode: 'desktop', message: 'late' });
  await call.message({ type: 'text.submit', text: 'new chat' });
  assert.equal(call.last('operation.state').active, false);
  assert.equal(call.prompts[0].input, 'new chat');
});

test('Text-only installation starts on demand, supports typed resume, then returns to idle without opening Bailian', async t => {
  const call = await setup(t, { desktopOnly: true, unavailableCredential: 'DASHSCOPE_API_KEY' });
  assert.equal(call.ready.desktopOnly, true);
  assert.equal(call.ready.allowDesktopControl, true);
  await call.audio();
  assert.deepEqual(call.actions, []);
  await call.begin();
  const [desktop] = call.connections;
  assert.equal(call.microphones.length, 0);
  await call.control('pause');
  await call.audio();
  assert.equal(desktop.transcripts.length, 0);
  assert.equal(call.last('operation.state').desktop.mode, 'paused');
  for (const text of ['', null, ' ', 'x'.repeat(4001)]) await call.control('desktopText', { text });
  await call.control('desktopText', { text: '  选择第二行  ' });
  assert.deepEqual(desktop.texts, ['选择第二行']);
  assert.deepEqual(call.actions, ['open desktop', 'pause', 'resume']);
  await call.audio();
  assert.equal(desktop.transcripts.length, 0);
  desktop.emit({ type: 'stopped' });
  await flush();
  assert.equal(call.last('operation.state').active, false);
  assert.equal(call.last('call.availability').desktopOnly, true);
  assert.equal(desktop.closed, true);
  assert.equal(call.calls.length, 0);
});

test('only the host selects providers and keeps their credentials separate from the renderer', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url, ...options });
    return new Response('', { status: 403 });
  });
  const call = await setup(t);
  await call.control('desktop', {
    id: 'desktop',
    sessionId: 'worker', apiKey: 'private-key', url: 'https://private-url',
  });
  const [desktop] = call.connections;
  assert.equal(desktop.sessionId, 'marina');
  assert.doesNotMatch(JSON.stringify(desktop), /test-key|private-/);
  assert.equal(requests.length, 0);
  await assert.rejects(desktop.models.propose({ messages: [], schema: {}, signal: desktop.signal }));
  await assert.rejects(desktop.models.decide({ context: {}, schema: {}, signal: desktop.signal }));
  assert.deepEqual(requests.map(request => request.url), [
    'https://desktop.example/v1/chat/completions', 'https://desktop.example/v1/chat/completions',
  ]);
  assert.deepEqual(requests.map(request => request.headers.Authorization), ['Bearer desktop-test-key', 'Bearer desktop-test-key']);
  for (const request of requests) {
    assert.equal(request.redirect, 'error');
    assert.doesNotMatch(request.body, /test-key|private-/);
  }
});

test('desktop control follows the current Marina session model for task planning and desktop decisions', async t => {
  const binding = {
    routeId: 'a'.repeat(64), provider: 'private-provider', model: 'gpt-6.1-terra',
    label: 'Vision', providerLabel: 'Lab', protocol: 'openai-completions',
  };
  const decisionModel = 'configured:' + binding.routeId;
  let removed = false;
  const workerModels = {
    listDesktop: async () => [
      { ...binding, model: 'deepseek-v4.1-flash', routeId: 'b'.repeat(64) },
      { ...binding, provider: 'other', routeId: 'c'.repeat(64) },
      binding,
    ],
    async resolveDesktop(selection) {
      assert.deepEqual(selection, binding);
      if (removed) throw new Error('private-route-error');
      return { ...binding, baseUrl: 'https://private-url.example/v1', apiKey: 'private-key', acceptsImages: true };
    },
  };
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body);
    requests.push([url, options.headers.Authorization, body.model]);
    const reply = requests.length === 1 ? { changes: [] } : { kind: 'wait' };
    return Response.json({ model: body.model, choices: [{ message: { content: JSON.stringify(reply) }, finish_reason: 'stop' }] });
  });
  const call = await setup(t, { desktopOnly: true, workerModels,
    selectedModel: { provider: binding.provider, model: binding.model } });
  assert.equal('decisionModels' in call.ready, false);
  await call.control('desktop', { id: 'desktop', decisionModel: 'configured:' + 'f'.repeat(64), apiKey: 'ignored', url: 'https://ignored.example' });
  const [desktop] = call.connections;
  assert.equal(desktop.models.decisionModel, decisionModel);
  assert.doesNotMatch(JSON.stringify(desktop), /private-/u);
  await desktop.models.propose({ messages: [], schema: {}, signal: desktop.signal });
  await desktop.models.decide({ instructions: '判断', context: {}, schema: {}, signal: desktop.signal });
  assert.deepEqual(requests, [
    ['https://private-url.example/v1/chat/completions', 'Bearer private-key', 'gpt-6.1-terra'],
    ['https://private-url.example/v1/chat/completions', 'Bearer private-key', 'gpt-6.1-terra'],
  ]);
  removed = true;
  desktop.emit({ type: 'closed' });
  await flush();
  await call.control('resume', { decisionModel: 'deepseek' });
  assert.equal(call.connections.length, 1);
  assert.match(call.last('operation.state').message, /Marina 当前会话模型/u);
});

test('desktop and ordinary calls work without a separate organizer key', async t => {
  const call = await setup(t, { unavailableCredential: 'WORKPAI_ARK_API_KEY' });
  assert.equal(call.ready.allowDesktopControl, true);
  assert.equal(call.ready.desktopUnavailable, undefined);
  await call.audio();
  assert.equal(call.calls[0].audio.length, 1);
  assert.deepEqual(call.actions, ['open chat']);
});

test('desktop control is unavailable when the active Marina model has no matching image route', async t => {
  const [binding] = await desktopModels.listDesktop();
  for (const options of [
    { selectedModel: null },
    { selectedModel: { provider: 'other', model: binding.model } },
    { selectedModel: { provider: binding.provider, model: 'text-only' } },
    { workerModels: null },
    { workerModels: { listDesktop: async () => [] } },
    { workerModels: { listDesktop: async () => [binding, binding] } },
    { workerModels: { async listDesktop() { throw new Error('private-catalog-error'); } } },
  ]) {
    const call = await setup(t, options);
    assert.equal(call.ready.type, 'ready');
    assert.equal(call.ready.allowDesktopControl, false);
    assert.match(call.ready.desktopUnavailable, /Marina 当前会话模型/u);
    assert.equal('decisionModels' in call.ready, false);
    await call.control('desktop', { id: 'desktop', decisionModel: 'deepseek' });
    assert.equal(call.last('operation.state').active, false);
    assert.match(call.last('operation.state').message, /Marina 当前会话模型/u);
    await call.audio();
    assert.equal(call.calls[0].audio.length, 1);
    assert.deepEqual(call.actions, ['open chat']);
  }
});

test('an ordinary call checks capabilities but resolves the selected model key only on desktop entry', async t => {
  let reads = 0;
  const workerModels = {
    ...desktopModels,
    async resolveDesktop(binding) {
      reads++;
      return desktopModels.resolveDesktop(binding);
    },
  };
  const { operations, lifetime, connections } = await setup(t, { workerModels });
  assert.equal(await operations.unavailable(), undefined);
  const signal = lifetime.signal;
  assert.equal(reads, 0);
  await operations({ signal, language: 'zh', emit() {} });
  assert.equal(reads, 1);
  assert.equal(connections.length, 1);
  assert.equal(connections[0].models.decisionModel, 'configured:' + 'a'.repeat(64));
});

test('a new desktop control uses the model currently selected in the Marina session', async t => {
  const selectedModel = { provider: 'lab', model: 'vision-a' };
  const call = await setup(t, { selectedModel });
  await call.control('desktop', { id: 'desktop' });
  assert.equal(call.connections[0].models.decisionModel, 'configured:' + 'a'.repeat(64));
  await call.control('exit');

  selectedModel.model = 'vision-b';
  await call.control('desktop', { id: 'desktop', decisionModel: 'configured:' + 'a'.repeat(64) });
  assert.equal(call.connections[1].models.decisionModel, 'configured:' + 'b'.repeat(64));
});

test('pause keeps the live route and reconnect reads the current Marina model again', async t => {
  const selectedModel = { provider: 'lab', model: 'vision-a' };
  const call = await setup(t, { selectedModel });
  await call.control('desktop', { id: 'desktop', profile: 'continuous' });
  assert.equal('profile' in call.connections[0], false);
  assert.equal(call.last('operation.state').mode, 'continuous');
  await call.control('pause');
  selectedModel.model = 'vision-b';
  await call.control('desktop', { id: 'desktop' });
  await call.control('resume', { decisionModel: 'deepseek' });
  assert.equal(call.connections.length, 1);
  assert.equal(call.connections[0].models.decisionModel, 'configured:' + 'a'.repeat(64));
  assert.equal('decisionModel' in call.last('operation.state').desktop, false);
  call.connections[0].emit({ type: 'closed' });
  await flush();
  assert.equal(call.last('operation.state').desktop.mode, 'disconnected');
  await call.control('resume', { decisionModel: 'deepseek' });
  assert.equal('profile' in call.connections[1], false);
  assert.equal(call.frames.some(frame => frame.desktop && 'profile' in frame.desktop), false);
  assert.equal(call.connections[1].models.decisionModel, 'configured:' + 'b'.repeat(64));
  await call.control('exit');
  selectedModel.model = 'vision-a';
  await call.control('desktop', { id: 'desktop', decisionModel: 'terra' });
  assert.equal(call.connections[2].models.decisionModel, 'configured:' + 'a'.repeat(64));
  assert.equal('decisionModel' in call.last('operation.state').desktop, false);
  assert.equal(call.connections[1].closed, true);
});

test('a failed handshake stays isolated, retry has a new owner, and old callbacks cannot touch it', async t => {
  const call = await setup(t, { handshake(client, attempt) {
    if (attempt === 1) throw new Error('private-error');
  } });
  await call.begin();
  assert.equal(call.last('operation.state').desktop.mode, 'disconnected');
  await call.audio();
  await call.message({ type: 'text.submit', text: 'not a chat' });
  assert.deepEqual(call.prompts, []);
  assert.equal(call.calls.length, 1);
  await call.control('resume');
  const [old, current] = call.connections;
  assert.equal(old.signal.aborted, true);
  old.emit({ type: 'stopped' });
  await call.audio();
  assert.equal(call.microphones.at(-1).audio.length, 1);
  call.lifetime.abort();
  assert.equal(current.signal.aborted, true);
  assert.equal(current.closed, true);
  assert.equal(call.calls.length, 1);
});

test('stop during setup cancels the pending client and ignores its late readiness', async t => {
  const opening = Promise.withResolvers();
  const call = await setup(t, { handshake: () => opening.promise });
  await call.begin();
  const [desktop] = call.connections;
  assert.equal(call.last('operation.state').mode, 'hold');
  await call.audio();
  assert.equal(desktop.transcripts.length, 0);
  await call.control('stop');
  assert.equal(desktop.signal.aborted, true);
  opening.resolve();
  await flush();
  assert.equal(desktop.closed, true);
  assert.equal(call.last('operation.state').active, false);
  assert.equal(call.calls.length, 2);
});

test('pause during setup cancels the first connection and keeps a new typed command on the resumed one', async t => {
  const opening = Promise.withResolvers();
  const call = await setup(t, { handshake: (_client, attempt) => attempt === 1 ? opening.promise : undefined });
  await call.begin();
  const [old] = call.connections;
  old.emit({ type: 'status', mode: 'desktop', message: 'Preparing' });
  await call.control('pause');
  assert.equal(old.signal.aborted, true);
  assert.equal(call.last('operation.state').desktop.mode, 'paused');
  await call.control('desktopText', { text: '选择第一行' });
  assert.equal(call.connections.length, 1, 'wait for the first owner to release its devices');
  opening.resolve();
  await flush();
  assert.equal(old.closed, true);
  assert.deepEqual(old.texts, []);
  assert.deepEqual(call.connections[1].texts, ['选择第一行']);
  assert.deepEqual(call.actions, ['open chat', 'close chat', 'open desktop', 'close desktop', 'open desktop']);
});

test('re-entry while desktop teardown is pending cannot revive an ordinary call', async t => {
  const releasing = Promise.withResolvers();
  const call = await setup(t);
  await call.begin();
  call.connections[0].close = () => releasing.promise;
  await call.control('exit');
  assert.equal(call.last('operation.state').active, false);
  await call.begin();
  await call.audio();
  assert.equal(call.connections.length, 1);
  releasing.resolve();
  await flush();
  assert.equal(call.calls.length, 1);
  assert.equal(call.connections.length, 2);
  assert.equal(call.last('operation.state').mode, 'continuous');
});

test('legacy model-selection and window-picker frames cannot change the host-bound route', async t => {
  const call = await setup(t);
  for (const id of [undefined, 'omni', 'moss', 'other']) {
    await call.control('desktop', { id, decisionModel: 'configured:' + 'f'.repeat(64) });
  }
  assert.equal(call.connections.length, 0);
  await call.control('desktop', { id: 'desktop', decisionModel: 'terra' });
  assert.equal(call.connections.length, 1);
  assert.equal(call.connections[0].models.decisionModel, 'configured:' + 'a'.repeat(64));
  await call.control('resume', { decisionModel: 'deepseek' });
  assert.equal(call.connections.length, 1);
  await call.control('windows');
  await call.control('start', { mode: 'hold' });
  await call.control('desktopText', { text: 'old command' });
  assert.deepEqual(call.actions, ['open chat', 'close chat', 'open desktop']);
  assert.deepEqual(call.prompts, []);
});

test('workers and unsupported hosts keep ordinary calls without a desktop grant', async t => {
  for (const settings of [{ worker: true }, { supported: false }]) {
    const call = await setup(t, settings);
    assert.ok(!call.ready.allowDesktopControl);
    await call.audio();
    assert.equal(call.calls[0].audio.length, 1);
    await call.begin();
    assert.deepEqual(call.connections, []);
  }
});
