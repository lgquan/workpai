import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { setImmediate as tick } from 'node:timers/promises';
import test from 'node:test';
import { apply } from '../lib/index.js';

const TIMEOUT = { timeout: 5_000 };

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function stubCapture(t) {
  let count = 0;
  const spawn = t.mock.method(childProcess, 'spawn', (command, args) => {
    assert.equal(command, 'continuation-fixture-ffmpeg');
    const child = new EventEmitter();
    const image = Buffer.from(`captured-image-${++count}`);
    queueMicrotask(() => {
      writeFileSync(args.at(-1), image);
      child.emit('close', 0);
    });
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { spawn.mock.restore(); syncBuiltinESMExports(); });
  return 'continuation-fixture-ffmpeg';
}

async function callHost(t, { ffmpegPath = 'unused-ffmpeg', desktop = false } = {}) {
  const hooks = new Map();
  const requests = [];
  const queue = [];
  const removed = [];
  const cancels = [];
  const discardedOutput = [];
  const observations = [];
  const classifications = [];
  const replies = [];
  const completions = new Map();
  const sessionEvents = [];
  const offloads = [];
  const projected = new Map();
  let publishing = false;
  const session = { id: 'voice-1', agentSessionId: 'session-1' };
  const hostSession = {
    id: session.agentSessionId,
    surface: { nodes: [] },
    eventAt: seq => sessionEvents[seq - 1],
    deriveEventMessage: event => projected.get(event.seq) ?? event.data,
    append(type, data) {
      assert.equal(type, 'image/offload');
      assert.equal(publishing, false, 'the host forbids appending to a session while publishing its current event');
      for (const { seq, imageIndexes } of data.targets) {
        assert.ok(this.surface.nodes.includes(seq), 'only current model-surface images can be offloaded');
        const current = this.deriveEventMessage(this.eventAt(seq));
        let nextImage = 0;
        const content = current.content.map(block => {
          if (block.type !== 'image' || !imageIndexes.includes(nextImage++)) return block;
          assert.notEqual(block.offloaded, true, 'the same image cannot be offloaded twice');
          return { ...block, offloaded: true };
        });
        projected.set(seq, { ...current, content });
      }
      offloads.push(structuredClone(data.targets));
      return event(type, data);
    },
  };
  let classify = () => 'task';
  let admit = () => {};
  let sharing;
  let driver;
  let active;
  const agent = {
    id: hostSession.id,
    status: 'idle',
    session: hostSession,
    model: { current: () => ({ provider: 'dsh', model: 'test' }) },
    inbox: {
      nextTurn: queue,
      remove(id) {
        removed.push(id);
        const index = queue.findIndex(message => message.id === id);
        if (index < 0) return false;
        const [message] = queue.splice(index, 1);
        hooks.get('agent/inbox/discarded')({ message });
        return true;
      },
    },
    cancel(cause, options) { cancels.push({ active, cause, options }); },
  };
  const dispose = await apply({
    on(name, handler) { hooks.set(name, handler); return () => hooks.delete(name); },
    agents: {
      get: id => id === agent.id ? agent : undefined,
      turnBoundaryOf(session) {
        assert.equal(session, hostSession);
        const boundary = sessionEvents.findLast(event => event.type === 'turn/start' || event.type === 'turn/end');
        return {
          openTurnStartSeq: boundary?.type === 'turn/start' ? boundary.seq : null,
          lastTurn: boundary?.data.turn ?? 0,
        };
      },
    },
    sessionController: {
      async prompt(request, signal) {
        requests.push(request);
        await admit(request, signal);
        queue.push({
          id: `host-message-${requests.length}`,
          role: 'user',
          source: { kind: 'user', rpcId: request.requestId },
          content: request.content,
        });
        return { accepted: true };
      },
    },
    screenVoice: {
      registerDriver(value) { driver = value; return () => {}; },
      screenSharingSignal() { return sharing?.signal; },
      completeTaskCommand(_voiceId, id, result) {
        const completion = completions.get(id);
        assert.ok(completion, `completes ${id} once`);
        completions.delete(id);
        completion.resolve(result);
      },
      appendTaskObservation(_id, observation) { observations.push(observation); },
      discardTaskOutput(_id, taskId) { discardedOutput.push(taskId); },
      async classifyBusyInput(_id, input, signal) {
        classifications.push(input.text);
        return classify(input, signal);
      },
      async replyToBusyInput(_id, output) {
        replies.push(output);
        return output.text;
      },
    },
  }, { env: { WORKPAI_FFMPEG_PATH: ffmpegPath }, desktop });
  t.after(dispose);
  driver.opened(session);

  function event(type, data) {
    const entry = { seq: sessionEvents.length + 1, type, data };
    sessionEvents.push(entry);
    if (type === 'user/message') hostSession.surface.nodes.push(entry.seq);
    publishing = true;
    try { hooks.get('session/event')?.(hostSession, entry); }
    finally { publishing = false; }
    return entry;
  }

  return {
    requests, queue, removed, cancels, discardedOutput, observations, classifications, replies, offloads,
    project(entry) { return hostSession.deriveEventMessage(entry); },
    addUserMessage(input, content) {
      return event('user/message', { role: 'user', source: { kind: 'user', rpcId: input }, content });
    },
    setSharing(enabled) {
      if (enabled) sharing ??= new AbortController();
      else { sharing?.abort(); sharing = undefined; }
    },
    setClassifier(value) { classify = value; },
    setPromptGate(value) { admit = value; },
    send(id, input, continuationOf, continuationFallback = false, committed = false) {
      const completion = deferred();
      completions.set(id, completion);
      driver.event(session, {
        type: 'task.command',
        call: { id, command: {
          type: 'route_transcription', input, ...(committed && { committed: true }),
          ...(continuationOf ? { continuationOf } : {}), ...(continuationFallback ? { continuationFallback } : {}),
        } },
      });
      return completion.promise;
    },
    continue(previousUtteranceId, utteranceId) {
      driver.event(session, { type: 'transcription.continued', previousUtteranceId, utteranceId });
    },
    start(turn, requestId) {
      agent.status = 'running';
      active = { turn, requestId };
      event('turn/start', { turn });
      if (!requestId) return;
      const index = queue.findIndex(message => message.source.rpcId === requestId);
      assert.notEqual(index, -1);
      const [message] = queue.splice(index, 1);
      hooks.get('agent/inbox/claimed')({ agent, message, turn });
      return event('user/message', message);
    },
    finish(reason = 'completed', status = 'idle') {
      assert.ok(active);
      event('turn/end', { turn: active.turn, reason: { kind: reason } });
      active = undefined;
      agent.status = status;
      if (status === 'idle') hooks.get('agent/status')?.({ agent, status });
    },
  };
}

test('desktop queues a committed worker command even when the busy classifier is unavailable', TIMEOUT, async t => {
  const host = await callHost(t, { desktop: true });
  host.start(1);
  host.setClassifier(() => undefined);
  const result = await host.send('speech:full', '把质量专家拉进来待命', undefined, false, true);
  assert.equal(result.kind, 'accepted');
  assert.match(result.taskId, /^screen-voice-committed-/);
  assert.equal(host.queue.length, 1);
  assert.deepEqual(host.queue[0].content, [{ type: 'text', text: '把质量专家拉进来待命' }]);
});

test('continuation stops the exact active voice turn on speech onset and sends only the merged user text next', TIMEOUT, async t => {
  const host = await callHost(t);
  const first = await host.send('speech:first', '那你前面说的。');
  host.start(1, first.taskId);

  host.continue('speech:first', 'speech:rest');
  await tick();
  assert.deepEqual(host.cancels, [{
    active: { turn: 1, requestId: first.taskId }, cause: { kind: 'user' }, options: { keepInbox: true },
  }]);
  assert.deepEqual(host.discardedOutput, [first.taskId]);
  assert.equal(host.requests.length, 1, 'no replacement is sent before the resumed words finish');

  host.setClassifier(() => assert.fail('an already delegated request is replaced without reclassifying it'));
  const merged = '那你前面说的。它是对外讲的原理版本对吧？';
  const submitted = await host.send('speech:rest', merged, 'speech:first');
  assert.equal(submitted.kind, 'accepted');
  assert.deepEqual(host.classifications, []);
  assert.deepEqual(host.requests.map(request => request.content), [
    [{ type: 'text', text: '那你前面说的。' }],
    [{ type: 'text', text: merged }],
  ]);
  assert.notEqual(submitted.taskId, first.taskId);
  host.finish('aborted');
  assert.equal(host.observations.some(observation => observation.taskId === first.taskId && observation.type === 'result'), false);
});

test('continuation retracts only the matching queued host message and leaves the active task alone', TIMEOUT, async t => {
  const host = await callHost(t);
  host.start(1);
  const first = await host.send('speech:queued', '帮我查一个');
  const neighbor = await host.send('typed:neighbor', '再帮我整理日志。');
  assert.equal(host.queue.length, 2);

  host.continue('speech:queued', 'speech:more');
  await tick();
  assert.deepEqual(host.removed, ['host-message-1']);
  assert.deepEqual(host.cancels, []);
  assert.deepEqual(host.queue.map(message => message.source.rpcId), [neighbor.taskId]);

  const merged = await host.send('speech:more', '帮我查一个实时语音接口。', 'speech:queued');
  assert.equal(merged.kind, 'accepted');
  assert.deepEqual(host.queue.map(message => message.source.rpcId), [neighbor.taskId, merged.taskId]);
  assert.deepEqual(host.classifications, ['帮我查一个', '再帮我整理日志。']);
  assert.notEqual(merged.taskId, first.taskId);
});

test('continuation leaves a later unrelated Agent turn alone after the original request finishes', TIMEOUT, async t => {
  const host = await callHost(t);
  const first = await host.send('speech:old', '帮我看看');
  host.start(1, first.taskId);
  host.finish('completed', 'running');
  host.start(2);

  host.continue('speech:old', 'speech:full');
  const merged = await host.send('speech:full', '帮我看看项目文档。', 'speech:old');
  assert.equal(merged.kind, 'accepted');
  assert.deepEqual(host.cancels, []);
  assert.deepEqual(host.removed, []);
  assert.deepEqual(host.requests.at(-1).content, [{ type: 'text', text: '帮我看看项目文档。' }]);
});

test('continuation withdraws the original request if the host admits it after speech resumes', TIMEOUT, async t => {
  const host = await callHost(t);
  const entered = deferred();
  const allow = deferred();
  host.setPromptGate(request => {
    if (request.content[0].text !== '我想问一下') return;
    entered.resolve(request);
    return allow.promise;
  });

  const first = host.send('speech:admitting', '我想问一下');
  const admitting = await entered.promise;
  host.continue('speech:admitting', 'speech:done');
  assert.deepEqual(host.queue, []);
  const merged = host.send('speech:done', '我想问一下这个项目的许可证。', 'speech:admitting');
  allow.resolve();

  await first;
  const result = await merged;
  assert.equal(result.kind, 'accepted');
  assert.deepEqual(host.removed, ['host-message-1']);
  assert.notEqual(result.taskId, admitting.requestId);
  assert.deepEqual(host.queue.map(message => message.source.rpcId), [result.taskId]);
});

test('an empty continuation retries the first words only if their original request was withdrawn', TIMEOUT, async t => {
  const host = await callHost(t);
  const first = await host.send('speech:first', '请看看这个。');
  host.start(1, first.taskId);
  host.continue('speech:first', 'speech:empty');
  host.finish('aborted');

  const retry = await host.send('speech:empty', '请看看这个。', 'speech:first', true);
  assert.equal(retry.kind, 'accepted');
  assert.notEqual(retry.taskId, first.taskId);
  host.start(2, retry.taskId);
  host.finish();

  host.continue('speech:empty', 'speech:silent');
  const ignored = await host.send('speech:silent', '请看看这个。', 'speech:empty', true);
  assert.equal(ignored.kind, 'handled');
  assert.equal(host.requests.length, 2);
  assert.equal(host.cancels.length, 1);
});

test('a third fragment replaces the original formal request even when the middle fragment was never submitted', TIMEOUT, async t => {
  const host = await callHost(t);
  const first = await host.send('speech:first', '第一个');
  host.start(1, first.taskId);
  host.continue('speech:first', 'speech:middle');
  host.continue('speech:middle', 'speech:third');
  host.setClassifier(() => assert.fail('the canceled formal request keeps its route through the continuation chain'));

  const input = '第一个 第二个 第三个';
  const merged = await host.send('speech:third', input, 'speech:middle');
  assert.equal(merged.kind, 'accepted');
  assert.equal(host.cancels.length, 1);
  assert.deepEqual(host.requests.map(request => request.content[0].text), ['第一个', input]);
  assert.deepEqual(host.classifications, []);
});

test('continuations keep the latest screenshot on the model surface and leave unrelated images intact', TIMEOUT, async t => {
  const host = await callHost(t, { ffmpegPath: stubCapture(t) });
  host.setSharing(true);
  const unrelated = host.addUserMessage('web-request-1', [
    { type: 'text', text: '网页独立问题' }, { type: 'image', attachmentId: 'unrelated' },
  ]);
  const first = await host.send('speech:first', '帮我看看');
  const firstEvent = host.start(1, first.taskId);
  host.continue('speech:first', 'speech:second');
  host.finish('aborted');
  assert.deepEqual(host.offloads, [], 'an earlier image remains available during a pending continuation');

  const second = await host.send('speech:second', '帮我看看这个日志', 'speech:first');
  const secondEvent = host.start(2, second.taskId);
  host.continue('speech:second', 'speech:third');
  host.finish('aborted');
  const third = await host.send('speech:third', '帮我看看这个日志的失败原因', 'speech:second');
  const thirdEvent = host.start(3, third.taskId);

  assert.deepEqual(host.offloads, [[{ seq: firstEvent.seq, imageIndexes: [0] }], [{ seq: secondEvent.seq, imageIndexes: [0] }]]);
  const images = [unrelated, firstEvent, secondEvent, thirdEvent].map(entry => host.project(entry).content[1]);
  assert.deepEqual(images.map(image => image.offloaded === true), [false, true, true, false]);
  assert.deepEqual(images.slice(1).map(image => Buffer.from(image.data, 'base64').toString()), [
    'captured-image-1', 'captured-image-2', 'captured-image-3',
  ]);
  assert.equal(firstEvent.data.content[1].offloaded, undefined, 'the original attachment event stays intact');
  assert.deepEqual(thirdEvent.data.content[0], { type: 'text', text: '帮我看看这个日志的失败原因' });
});

test('a continued prompt without a fresh screenshot preserves the last screenshot in model context', TIMEOUT, async t => {
  const host = await callHost(t, { ffmpegPath: stubCapture(t) });
  host.setSharing(true);
  const first = await host.send('speech:first', '帮我看看');
  const firstEvent = host.start(1, first.taskId);
  host.continue('speech:first', 'speech:second');
  host.finish('aborted');
  host.setSharing(false);

  const result = await host.send('speech:second', '帮我看看这个日志', 'speech:first');
  const latest = host.start(2, result.taskId);
  assert.deepEqual(latest.data.content, [{ type: 'text', text: '帮我看看这个日志' }]);
  assert.deepEqual(host.offloads, []);
  assert.equal(host.project(firstEvent).content[1].offloaded, undefined);

  host.continue('speech:second', 'speech:third');
  host.finish('aborted');
  host.setSharing(true);
  const fresh = await host.send('speech:third', '帮我看看这个日志的退出码', 'speech:second');
  const freshEvent = host.start(3, fresh.taskId);
  assert.deepEqual(host.offloads, [[{ seq: firstEvent.seq, imageIndexes: [0] }]]);
  assert.equal(host.project(freshEvent).content[1].offloaded, undefined);
});

test('resumed speech invalidates an in-flight local classification before it can answer', TIMEOUT, async t => {
  const host = await callHost(t);
  host.start(1);
  const classifier = deferred();
  const entered = deferred();
  host.setClassifier((input, signal) => {
    if (input.text === '那你前面说的。') {
      entered.resolve(signal);
      return classifier.promise;
    }
    return 'task';
  });
  const first = host.send('speech:part', '那你前面说的。');
  const signal = await entered.promise;

  host.continue('speech:part', 'speech:whole');
  assert.equal(signal.aborted, true);
  classifier.resolve('clarify');
  assert.equal((await first).kind, 'handled');

  const merged = '那你前面说的。就是开放的版本吗？';
  const result = await host.send('speech:whole', merged, 'speech:part');
  assert.equal(result.kind, 'accepted');
  assert.deepEqual(host.classifications, ['那你前面说的。', merged]);
  assert.deepEqual(host.requests.map(request => request.content), [[{ type: 'text', text: merged }]]);
  assert.deepEqual(host.cancels, []);
  assert.equal(host.replies.some(reply => /当前任务|闲聊/.test(reply.text)), false);
});
