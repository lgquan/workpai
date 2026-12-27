import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { ProjectReadAloud } from '../lib/read-aloud.js';
import { normalizeCallSettings } from '../lib/settings.js';
import { startVoiceTts } from '../lib/voice-tts.js';

function setup({ serviceFailure = false } = {}) {
  const settings = normalizeCallSettings({ autoReadReplies: true,
    websocketUrl: 'wss://workspace-test.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime' });
  const synthesis = [];
  let call;
  let apiKey = 'fixture-key';
  let failures = 0;
  const reader = new ProjectReadAloud(async () => apiKey, () => call, async () => settings, options => {
    const record = { chunks: [], finished: false, options };
    synthesis.push(record);
    const settled = Promise.withResolvers();
    if (serviceFailure) settled.reject(new Error('fixture service unavailable'));
    options.signal.addEventListener('abort', settled.resolve, { once: true });
    return {
      appendText(text) { record.chunks.push(text); },
      finish() { record.finished = true; settled.resolve(); },
      done: settled.promise,
    };
  }, () => { failures++; });
  const event = (type, data = {}, conversationId = 'project') => reader.update(conversationId, { type, requestId: 'request', ...data });
  const reply = (text, partial = true) => event('text', { id: 'assistant', text, partial });
  return { settings, synthesis, reader, event, reply, setCall(value) { call = value; },
    setKey(value) { apiKey = value; }, get failures() { return failures; } };
}

test('reads the first complete sentence before the reply finishes and skips fenced code and repeated snapshots', async () => {
  const { reader, event, reply, synthesis } = setup();
  const lifetime = new AbortController();
  const stream = reader.open('project', 'worker', lifetime.signal).getReader();
  try {
    reply('这是之前的历史。');
    event('start', {}, 'another-project');
    reply('也是历史。');
    event('start');
    reply('第一');
    await setImmediate();
    assert.equal(synthesis.length, 0);
    reply('第一句话。\n``');
    await setImmediate();
    assert.deepEqual(synthesis[0].chunks, ['第一句话。\n']);
    assert.equal(synthesis[0].finished, false);
    const { playbackId, ...ready } = (await stream.read()).value;
    assert.ok(playbackId);
    assert.deepEqual(ready, { type: 'ready', rate: 1, messageId: 'assistant' });
    synthesis[0].options.onAudio(Uint8Array.of(0, 4));
    assert.deepEqual((await stream.read()).value, { type: 'audio', audio: 'AAQ=' });
    const final = '第一句话。\n```js\nthrow new Error();\n```\n~~~~\n~~~\nsecret code\n~~~~\n最后半句';
    reply(final);
    reply(final, false);
    reply(final, false);
    event('finish');
    assert.deepEqual((await stream.read()).value, { type: 'text-finished', playbackId });
    assert.deepEqual((await stream.read()).value, { type: 'flush' });
    assert.deepEqual(synthesis[0].chunks, ['第一句话。\n', '最后半句']);
    assert.equal(synthesis[0].finished, true);
  } finally { lifetime.abort(); }
});

test('stopping one automatic reply discards its remaining text and leaves the next reply enabled', async () => {
  const { reader, event, reply, synthesis } = setup();
  const lifetime = new AbortController();
  const stream = reader.open('project', 'worker', lifetime.signal).getReader();
  try {
    event('start');
    reply('第一句。');
    const first = (await stream.read()).value;
    reader.stopMessage('different-project', first.playbackId);
    assert.equal(synthesis[0].options.signal.aborted, false);
    reader.stopMessage('project', first.playbackId);
    assert.equal(synthesis[0].options.signal.aborted, true);
    synthesis[0].options.onAudio(Uint8Array.of(0, 4));
    reply('第一句。后续保持静音。', false);
    event('finish');
    assert.deepEqual((await stream.read()).value, { type: 'flush' });
    assert.deepEqual(synthesis[0].chunks, ['第一句。']);

    event('start', { requestId: 'next' });
    event('text', { requestId: 'next', id: 'next-assistant', text: '下一条照常朗读。', partial: false });
    const next = (await stream.read()).value;
    assert.equal(next.messageId, 'next-assistant');
    assert.notEqual(next.playbackId, first.playbackId);
    reader.stopMessage('project', first.playbackId);
    assert.equal(synthesis[1].options.signal.aborted, false);
    assert.deepEqual(synthesis[1].chunks, ['下一条照常朗读。']);
  } finally { lifetime.abort(); }
});

test('all speech segments from a planning turn are marked before the text finishes', async () => {
  const { reader, event, reply } = setup();
  const lifetime = new AbortController();
  const stream = reader.open('project', 'worker', lifetime.signal).getReader();
  try {
    event('start', { planning: true });
    reply('第一段衔接话。');
    const first = (await stream.read()).value;
    assert.equal(first.planning, true);
    assert.equal(first.textFinished, undefined);
    event('text', { id: 'continued', text: '第二段衔接话。', partial: false });
    reply('第一段衔接话。', false);
    assert.deepEqual((await stream.read()).value, { type: 'text-finished', playbackId: first.playbackId });
    assert.deepEqual((await stream.read()).value, { type: 'flush' });
    const second = (await stream.read()).value;
    assert.equal(second.messageId, 'continued');
    assert.equal(second.planning, true);
    assert.equal(second.textFinished, true);
  } finally { lifetime.abort(); }
});

test('manual replay works with automatic read-aloud off and yields to calls', async () => {
  const { reader, settings, synthesis, setCall } = setup();
  settings.autoReadReplies = false;
  const { signal } = new AbortController();
  const first = reader.playMessage('worker', '可以重听。\n```js\ncode();\n```\n结尾', signal).getReader();
  assert.deepEqual((await first.read()).value, { type: 'ready', rate: 1 });
  assert.equal((await first.read()).done, true);
  assert.deepEqual(synthesis[0].chunks, ['可以重听。\n结尾']);
  const second = reader.playMessage('worker', '同一条可以再播。', signal).getReader();
  assert.deepEqual((await second.read()).value, { type: 'ready', rate: 1 });
  assert.equal((await second.read()).done, true);
  assert.deepEqual(synthesis[1].chunks, ['同一条可以再播。']);
  setCall(null);
  assert.equal((await reader.playMessage('worker', '通话期间停用。', signal).getReader().read()).done, true);
  assert.equal(synthesis.length, 2);
});

test('manual replay explains the free tier limit while automatic playback only records a safe diagnostic', async () => {
  const { settings } = setup();
  const failures = [];
  const createSocket = () => Object.assign(new EventEmitter(), {
    readyState: 1,
    send(data) {
      const { header: { task_id, action } } = JSON.parse(data);
      if (action === 'continue-task') return;
      const header = action === 'run-task' ? { task_id, event: 'task-started' } : {
        task_id, event: 'task-failed', error_code: 'AllocationQuota.FreeTierOnly', error_message: 'private-provider-detail',
      };
      queueMicrotask(() => this.emit('message', Buffer.from(JSON.stringify({ header })), false));
    },
    close() { this.readyState = 3; },
  });
  const reader = new ProjectReadAloud(async () => 'fixture-key', () => undefined, async () => settings,
    options => startVoiceTts({ ...options, createSocket }), error => failures.push(error));
  const { signal } = new AbortController();
  const frames = await Array.fromAsync(reader.playMessage('worker', '你好。', signal));
  assert.deepEqual(frames, [{ type: 'ready', rate: 1 }, { type: 'error', code: 'FREE_TIER_ONLY' }]);
  const automatic = reader.open('project', 'worker', signal).getReader();
  reader.update('project', { type: 'start', requestId: 'turn' });
  reader.update('project', { type: 'text', requestId: 'turn', id: 'reply', text: '你好。', partial: false });
  reader.update('project', { type: 'finish', requestId: 'turn' });
  assert.equal((await automatic.read()).value.type, 'ready');
  assert.deepEqual((await automatic.read()).value, { type: 'flush' });
  await automatic.cancel();
  assert.deepEqual(failures.map(failure => failure.code), ['FREE_TIER_ONLY', 'FREE_TIER_ONLY']);
  for (const failure of failures) {
    assert.ok(failure instanceof Error);
    assert.doesNotMatch(String(failure), /private-provider-detail|fixture-key/);
  }
});

test('manual replay reports missing settings and service failure without reporting cancellation', async () => {
  const fixture = setup({ serviceFailure: true });
  const { reader, setKey, settings } = fixture;
  const play = () => Array.fromAsync(reader.playMessage('worker', '你好。', new AbortController().signal));
  const missing = [{ type: 'error', code: 'NOT_CONFIGURED' }];
  const endpoint = settings.websocketUrl;
  settings.websocketUrl = '';
  assert.deepEqual(await play(), missing);
  settings.websocketUrl = endpoint;
  setKey('');
  assert.deepEqual(await play(), missing);
  setKey('fixture-key');
  assert.deepEqual(await play(), [{ type: 'ready', rate: 1 }, { type: 'error', code: 'UNAVAILABLE' }]);
  const stopped = play();
  reader.stopStandalone();
  assert.deepEqual(await stopped, []);
  assert.equal(fixture.failures, 3);
});

test('enabled read-aloud skips missing configuration and keeps service failures out of chat', async () => {
  const fixture = setup({ serviceFailure: true });
  const { reader, event, reply, settings, synthesis, setKey } = fixture;
  const lifetime = new AbortController();
  const stream = reader.open('project', 'worker', lifetime.signal).getReader();
  try {
    const endpoint = settings.websocketUrl;
    settings.websocketUrl = '';
    event('start');
    reply('缺少地址。', false);
    event('finish');
    await setImmediate();
    settings.websocketUrl = endpoint;
    setKey('');
    event('start');
    reply('缺少凭据。', false);
    event('finish');
    await setImmediate();
    assert.equal(synthesis.length, 0);
    assert.equal(fixture.failures, 0);
    setKey('fixture-key');
    event('start');
    reply('恢复配置后下一轮可以合成。', false);
    event('finish');
    await setImmediate();
    assert.equal(synthesis.length, 1);
    assert.equal(fixture.failures, 1);
    const { playbackId, ...ready } = (await stream.read()).value;
    assert.ok(playbackId);
    assert.deepEqual(ready, { type: 'ready', rate: 1, messageId: 'assistant', textFinished: true });
    assert.deepEqual((await stream.read()).value, { type: 'flush' });
  } finally { lifetime.abort(); }
});

test('a call owns text playback, and mute, interruption and session changes do not fall back to the main speaker', async () => {
  const { reader, event, reply, synthesis, setCall } = setup();
  const lifetime = new AbortController();
  reader.open('project', 'worker', lifetime.signal);
  const audible = [];
  let speaker = true;
  let cancelled = 0;
  setCall({
    begin: () => speaker ? { append: text => audible.push(text), finish: () => audible.push('finished') } : undefined,
    cancel: () => { cancelled++; },
  });
  event('start');
  reply('浮窗同一队列。');
  await setImmediate();
  assert.deepEqual(audible, ['浮窗同一队列。']);
  event('finish');
  await setImmediate();
  assert.deepEqual(audible, ['浮窗同一队列。', 'finished']);
  speaker = false;
  event('start');
  reply('扬声器已关闭。', false);
  event('finish');
  await setImmediate();
  setCall(null);
  event('start');
  reply('另一会话正在通话。');
  event('finish');
  lifetime.abort();
  assert.equal(cancelled, 1);
  assert.equal(synthesis.length, 0);
  assert.deepEqual(audible, ['浮窗同一队列。', 'finished']);
});

test('shares the saved preference across sessions and stops ongoing synthesis when disabled', async () => {
  const { reader, settings, event, reply, synthesis } = setup();
  settings.autoReadReplies = false;
  const lifetime = new AbortController();
  reader.open('project', 'worker', lifetime.signal);
  event('start');
  reply('默认关闭。', false);
  event('finish');
  await setImmediate();
  assert.equal(synthesis.length, 0);
  settings.autoReadReplies = true;
  reader.open('second-project', 'second-worker', lifetime.signal);
  event('start');
  reply('开始。');
  event('start', {}, 'second-project');
  event('text', { id: 'assistant', text: '另一个会话。', partial: true }, 'second-project');
  await setImmediate();
  assert.equal(synthesis.length, 2);
  settings.autoReadReplies = false;
  reader.stopAll();
  reply('开始。关闭之后。', false);
  event('finish');
  assert.equal(synthesis[0].options.signal.aborted, true);
  assert.equal(synthesis[1].options.signal.aborted, true);
  assert.deepEqual(synthesis[0].chunks, ['开始。']);
  reader.open('new-project', 'new-worker', lifetime.signal);
  event('start', {}, 'new-project');
  event('text', { id: 'assistant', text: '新会话保持关闭。', partial: false }, 'new-project');
  event('finish', {}, 'new-project');
  await setImmediate();
  assert.equal(synthesis.length, 2);
  lifetime.abort();
});
