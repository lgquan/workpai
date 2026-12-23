import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import SystemPrompt, { renderContextSections } from '@deepseek-ai/dsh-system-prompt';
import WebSocket from 'ws';
import { CallActivityTracker, CALL_REASONING_LIMIT, CALL_TOOL_LIMIT } from '../lib/call-activity.js';
import { apply } from '../lib/index.js';
import { VoiceRuntime } from '../lib/voice-runtime.js';
import { apply as applyWeb, attachVoiceSocket } from '../lib/voice-web.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
function trackerFixture(interval = 80) {
  const events = [];
  const tracker = new CallActivityTracker((voiceId, activity) => events.push({ voiceId, activity }), interval);
  tracker.bind('session', 'voice');
  const latest = () => events.at(-1)?.activity;
  const start = (id = 'request', turn = 1) => { tracker.queue('session', 'voice', id); tracker.claim('session', 'voice', id, turn); };
  const event = (type, data) => tracker.event('session', { type, data });
  return { tracker, events, latest, start, event };
}

test('call activity follows real multi-step reasoning, tool preparation and execution until turn/end', () => {
  const { tracker, latest, start, event } = trackerFixture();
  start();
  const stream = tracker.stream('session', 'voice');
  for (const text of [...'**思考**\n```js\nsecret()\n```\n保留 `inline`']) stream.push({ type: 'reasoning-delta', index: 0, text });
  stream.push({ type: 'text-delta', text: '先查一下。' });
  stream.push({ type: 'tool-call-delta', id: 'a', name: 'read' });
  stream.finish();
  assert.equal(latest().reasoning, '**思考**\n\n保留 `inline`');
  assert.equal(latest().phase, 'tool');
  assert.match(latest().detail, /准备调用 read/);
  event('tool/call', { turn: 1, step: 1, callId: 'a', name: 'read', arguments: 'secret arguments' });
  event('tool/call', { turn: 1, step: 1, callId: 'b', name: 'web_search' });
  event('tool/result', { turn: 1, step: 1, message: { toolCallId: 'a', isError: false, content: [{ text: 'private result' }] } });
  assert.equal(latest().phase, 'tool');
  assert.deepEqual(latest().tools.map(tool => tool.status), ['completed', 'running']);
  event('tool/result', { turn: 1, step: 1, message: { toolCallId: 'b' } });
  assert.equal(latest().phase, 'thinking');
  assert.equal(JSON.stringify(latest()).includes('secret arguments'), false);
  assert.equal(JSON.stringify(latest()).includes('private result'), false);
  event('step/end', { turn: 1, step: 1 });
  event('step/start', { turn: 1, step: 2 });
  const next = tracker.stream('session', 'voice');
  next.push({ type: 'reasoning-delta', text: '继续分析' });
  next.push({ type: 'text-delta', text: '回答。' });
  next.push({ type: 'finish', reason: { kind: 'stop' } });
  next.finish();
  assert.equal(latest().phase, 'responding');
  assert.equal(latest().reasoning, '**思考**\n\n保留 `inline`\n\n继续分析');
  event('turn/end', { turn: 1, reason: { kind: 'completed' } });
  assert.equal(latest().phase, 'completed');
  next.push({ type: 'reasoning-delta', text: '迟到内容' });
  assert.equal(latest().reasoning.includes('迟到内容'), false);
  tracker.clear();
});

test('activity snapshots are coalesced, bounded, explicit about truncation and independent copies', async () => {
  const { tracker, events, latest, start, event } = trackerFixture(12);
  start();
  const stream = tracker.stream('session', 'voice');
  const count = events.length;
  for (let i = 0; i < 500; i++) stream.push({ type: 'reasoning-delta', text: '分析' });
  assert.equal(events.length, count);
  await new Promise(resolve => setTimeout(resolve, 22));
  assert.equal(events.length, count + 1);
  stream.push({ type: 'reasoning-delta', text: 'x'.repeat(CALL_REASONING_LIMIT * 2) });
  stream.finish();
  assert.ok(latest().reasoning.length <= CALL_REASONING_LIMIT);
  assert.match(latest().reasoning, /后续内容已省略/);
  for (let i = 0; i < CALL_TOOL_LIMIT + 2; i++) event('tool/call', { turn: 1, step: 1, callId: `tool-${i}`, name: 'read' });
  assert.equal(latest().tools.length, CALL_TOOL_LIMIT);
  assert.match(latest().detail, /仅展示前 64 项/);
  const earlier = latest();
  event('tool/result', { turn: 1, step: 1, message: { toolCallId: 'tool-0' } });
  assert.equal(earlier.tools[0].status, 'running');
  assert.equal(latest().tools[0].status, 'completed');
  tracker.clear();
});

test('queued input cannot replace a running turn and discarded or rejected queues cannot stay busy', () => {
  const { tracker, latest, start, event } = trackerFixture();
  start();
  tracker.queue('session', 'voice', 'next');
  assert.equal(latest().id, 'request');
  tracker.queue('session', 'voice', 'discarded');
  tracker.reject('discarded', '排队消息已取消', 'interrupted');
  assert.equal(latest().id, 'request');
  tracker.reject('request'); // Already claimed: only turn/end can stop it.
  assert.equal(latest().phase, 'thinking');
  event('turn/end', { turn: 1, reason: { kind: 'completed' } });
  assert.equal(latest().id, 'next');
  assert.equal(latest().phase, 'queued');
  tracker.reject('next');
  assert.equal(latest().phase, 'failed');
  tracker.queue('session', 'voice', 'canceled');
  tracker.reject('canceled', '排队消息已取消', 'interrupted');
  assert.equal(latest().phase, 'interrupted');
  tracker.clear();
});

test('status follows the host turn boundary and exposes only the matching call activity', () => {
  const { tracker, start, event } = trackerFixture();
  const agent = { id: 'session', session: { id: 'session' }, status: 'running' };
  let boundary = { openTurnStartSeq: 0, lastTurn: 1 };
  const agents = {
    get: id => id === 'session' ? agent : undefined,
    turnBoundaryOf: session => {
      assert.equal(session, agent.session);
      return boundary;
    },
  };
  const snapshot = () => tracker.snapshot('session', 'voice', agents);

  assert.deepEqual(snapshot(), { state: 'running', turn: 1 });
  start('request', 1);
  event('tool/call', { turn: 1, step: 1, callId: 'search', name: 'web_search' });
  assert.deepEqual(snapshot(), { state: 'running', turn: 1, phase: 'tool', runningTools: ['web_search'] });

  boundary = { openTurnStartSeq: null, lastTurn: 1 };
  assert.deepEqual(snapshot(), { state: 'running' });
  boundary = { openTurnStartSeq: 10, lastTurn: 2 };
  assert.deepEqual(snapshot(), { state: 'running', turn: 2 });
  agent.status = 'idle';
  assert.deepEqual(snapshot(), { state: 'idle' });
  assert.deepEqual(tracker.snapshot('session', 'old-voice', agents), { state: 'unknown' });
  tracker.clear();
});

test('activity start time survives queue claims, phase changes and promotion while new requests reset it', t => {
  let now = 1_000;
  t.mock.method(Date, 'now', () => now);
  const { tracker, latest, event } = trackerFixture();
  tracker.queue('session', 'voice', 'first');
  assert.equal(latest().startedAt, 1_000);
  now = 3_000;
  tracker.claim('session', 'voice', 'first', 1);
  assert.equal(latest().startedAt, 1_000);
  now = 4_000;
  event('tool/call', { turn: 1, step: 1, callId: 'a', name: 'web_search' });
  event('tool/result', { turn: 1, step: 1, message: { toolCallId: 'a' } });
  event('llm/retry', { turn: 1, step: 2 });
  const stream = tracker.stream('session', 'voice');
  stream.push({ type: 'text-delta', text: '回答。' });
  stream.finish();
  assert.equal(latest().startedAt, 1_000);
  now = 6_000;
  tracker.queue('session', 'voice', 'next');
  assert.equal(latest().id, 'first');
  now = 9_000;
  event('turn/end', { turn: 1, reason: { kind: 'completed' } });
  assert.equal(latest().id, 'next');
  assert.equal(latest().startedAt, 6_000);
  now = 10_000;
  tracker.claim('session', 'voice', 'next', 2);
  assert.equal(latest().startedAt, 6_000);
  event('turn/end', { turn: 2, reason: { kind: 'completed' } });
  assert.equal(latest().startedAt, 6_000);
  now = 15_000;
  tracker.queue('session', 'voice', 'third');
  assert.equal(latest().startedAt, 15_000);
  tracker.clear();
});

test('approval, retry, failures, cancellation and agent disposal keep truthful terminal states', () => {
  const { tracker, latest, start, event } = trackerFixture();
  start();
  event('tool/call', { turn: 1, step: 1, callId: 'a', name: 'write' });
  event('approval/asked', { id: 'approval', toolName: 'write' });
  assert.equal(latest().phase, 'approval');
  tracker.stream('session', 'voice').push({ type: 'text-delta', text: '晚到文字' });
  assert.equal(latest().phase, 'approval');
  event('approval/decided', { id: 'approval', outcome: 'allow' });
  assert.equal(latest().phase, 'tool');
  event('tool/result', { turn: 1, step: 1, message: { toolCallId: 'a', isError: true }, error: { code: 'NOT_FOUND' } });
  assert.equal(latest().tools[0].status, 'failed');
  event('llm/retry', { turn: 1, step: 2 });
  assert.match(latest().detail, /重试/);
  event('llm/retry-started', { turn: 1, step: 2 });
  assert.equal(latest().detail, undefined);
  event('turn/end', { turn: 1, reason: { kind: 'error' } });
  assert.equal(latest().phase, 'failed');
  start('second', 2);
  event('tool/call', { turn: 2, step: 1, callId: 'b', name: 'run' });
  event('tool/result', { turn: 2, step: 1, message: { toolCallId: 'b', isError: true }, error: { code: 'ABORTED' } });
  assert.equal(latest().tools[0].status, 'interrupted');
  event('turn/end', { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } });
  assert.equal(latest().phase, 'interrupted');
  start('third', 3);
  tracker.disposed('session');
  assert.equal(latest().phase, 'interrupted');
  assert.equal(tracker.stream('session', 'voice'), undefined);
  tracker.clear();
});

test('old streams, wrong turns and closed or replaced calls cannot pollute the current activity', () => {
  const { tracker, events, latest, start, event } = trackerFixture();
  start();
  const old = tracker.stream('session', 'voice');
  old.push({ type: 'reasoning-delta', text: '旧内容' });
  const current = tracker.stream('session', 'voice');
  const count = events.length;
  old.push({ type: 'text-delta', text: '旧回复' }); old.finish();
  tracker.event('other-session', { type: 'turn/end', data: { turn: 1 } });
  event('tool/call', { turn: 99, step: 1, callId: 'wrong', name: 'wrong' });
  event('turn/end', { turn: 99 });
  event('approval/decided', { id: 'stale-approval', outcome: 'allow' });
  event('tool/result', { turn: 1, step: 1, message: { toolCallId: 'unknown-call' } });
  assert.equal(events.length, count);
  current.push({ type: 'reasoning-delta', text: '新内容' }); current.finish();
  tracker.unbind('session', 'voice');
  tracker.bind('session', 'replacement');
  tracker.queue('session', 'replacement', 'new');
  tracker.claim('session', 'replacement', 'new', 2);
  current.push({ type: 'reasoning-delta', text: '不得出现' }); current.finish();
  tracker.unbind('session', 'voice'); // A stale close must not unbind the replacement.
  assert.equal(latest().id, 'new');
  assert.equal(latest().reasoning, '');
  assert.ok(tracker.stream('session', 'replacement'));
  tracker.clear();
});

function registerFakeProvider(voice, observations = [], onInterrupt = () => {}) {
  voice.registerProvider({ id: 'fake', available: () => true, async connect({ emit }) {
    return {
      audio: { inputSampleRate: 16000, outputSampleRate: 24000, format: 'pcm_s16le' }, interactionMode: 'frontend-agent',
      beginManualUtterance() {}, appendAudio() {}, commitAudio() {}, interruptResponse() { onInterrupt(emit); },
      playbackEnded() {}, appendTaskObservation(event) { observations.push(event); },
      requestResponse() {}, completeTaskCommand() {}, async close() {},
    };
  } });
}

test('a project Router call routes transcription to its selected recipient and plays the matching reply', async t => {
  const voice = new VoiceRuntime(new Context());
  const observations = [];
  const submissions = [];
  registerFakeProvider(voice, observations);
  voice.registerDriver({ event() { assert.fail('Project Router call reached the normal session driver'); } });
  const call = await voice.open('project-chat', undefined, async (sessionId, request) => {
    submissions.push({ sessionId, request });
    return { status: 'completed', text: '小蜜已核对项目记录。', replyId: 'router-reply' };
  });
  t.after(() => voice.close(call.id));
  voice.submitTaskCommand(call.id, { id: 'mic-turn', command: { type: 'route_transcription', input: '核对项目记录', committed: true } });
  await tick();
  assert.equal(submissions.length, 1);
  assert.equal(submissions[0].sessionId, 'project-chat');
  assert.equal(submissions[0].request.text, '核对项目记录');
  assert.deepEqual(observations.map(event => [event.voiceMessage?.text, event.spokenPending]), [['小蜜已核对项目记录。', true]]);
});

test('WorkPai Worker project voice keeps busy replies local and acknowledges durable messages before their results', async t => {
  const voice = new VoiceRuntime(new Context());
  const queuedReply = Promise.withResolvers();
  const classifications = [], replies = [], receipts = [], submissions = [], stopped = [], observations = [], speech = [];
  let activity = { id: 'first-run', phase: 'tool', question: '整理项目资料' };
  let nickname = '林乔';
  let interruptCount = 0;
  const intents = new Map([
    ['做到哪了？', 'status'], ['讲个笑话', 'chat'], ['做完再测手机端', 'task'], ['停一下', 'current-task'],
    ['还在处理吗？', 'status'], ['刚才那轮完成了吗？', 'status'],
    ['别念了', 'stop-speech'], ['取消当前任务', 'stop-task'],
  ]);
  voice.registerProvider({ id: 'fake', available: () => true, async connect(input) {
    assert.equal(input.worker, true);
    assert.equal(input.projectBusyRouting, true);
    return {
      audio: { inputSampleRate: 16000, outputSampleRate: 24000, format: 'pcm_s16le' }, interactionMode: 'frontend-agent',
      interruptResponse() { interruptCount++; }, async close() {},
      async classifyBusyInput(input) {
        classifications.push(input);
        if (input.text === '刚才那轮完成了吗？') activity = { id: 'next-run', phase: 'tool', question: '另一个任务' };
        return intents.get(input.text);
      },
      async replyToBusyInput(reply) {
        replies.push(reply);
        if (reply.utteranceId === 'progress') return '我还在整理项目资料。';
        return reply.kind === 'chat' ? '笑话' : reply.text;
      },
      completeTaskCommand(id, result) { receipts.push({ id, ...result }); },
      appendTaskObservation(event) { observations.push(event); },
      appendTaskSpeechText(id, text, bySentence) { speech.push({ id, text, bySentence }); },
      resetTaskSpeech(id) { speech.push({ id, reset: true }); },
    };
  } });
  voice.registerWorkerTarget({
    isWorker: () => true,
    userNickname: () => nickname,
    project: {
      matches: id => id === 'workpai-claude-test',
      async readActivity() { return activity; },
      async stop(id, taskId) { stopped.push([id, taskId]); return true; },
    },
    submit(_id, input) {
      submissions.push(input.text);
      assert.match(input.replyGuidance, /只适用于本轮口播正文/u);
      assert.match(input.replyGuidance, /完整交付文档、代码、数据及其他产物/u);
      assert.match(input.replyGuidance, /表格、链接或固定格式在屏幕上完整提供/u);
      for (const limit of [100, 200, 300]) assert.match(input.replyGuidance, new RegExp(`${limit} 个中文字`, 'u'));
      assert.doesNotMatch(input.replyGuidance, /专家|小蜜/u);
      if (input.text === '模拟提交失败') throw new Error('fixture failure');
      input.onAccepted(input.text === '做完再测手机端');
      if (input.text === '做完再测手机端') {
        input.onSpeech({ type: 'text', id: 'before-tool', text: '先看一下。' });
        input.onSpeech({ type: 'reset' });
        input.onSpeech({ type: 'text', id: 'before-tool', text: '先看一下。稍等。' });
        input.onSpeech({ type: 'text', id: 'answer', text: '手机端测' });
        input.onSpeech({ type: 'text', id: 'answer', text: '手机端测试完成。' });
        input.onSpeech({ type: 'text', id: 'answer', text: '手机端测试完成。' });
      }
      return input.text === '做完再测手机端' ? queuedReply.promise
        : Promise.resolve({ status: 'completed', text: '收到空闲时的请求。' });
    },
  });
  const call = await voice.open('workpai-claude-test');
  t.after(() => voice.close(call.id));

  const say = (id, input) => voice.submitTaskCommand(call.id, {
    id, command: { type: 'route_transcription', input, committed: true },
  });
  for (const [id, text] of [
    ['progress', '做到哪了？'], ['chat', '讲个笑话'], ['queue', '做完再测手机端'],
    ['ambiguous', '停一下'], ['speaker', '别念了'], ['unavailable', '又发来一句'],
  ]) say(id, text);
  await tick();
  assert.deepEqual(submissions, ['做完再测手机端']);
  assert.deepEqual(receipts.map(({ id, kind }) => [id, kind]), [
    ['progress', 'handled'], ['chat', 'handled'], ['queue', 'accepted'],
    ['ambiguous', 'handled'], ['speaker', 'handled'], ['unavailable', 'handled'],
  ]);
  assert.equal(observations.length, 0);
  const speechId = receipts.find(row => row.id === 'queue').taskId;
  assert.deepEqual(speech, [
    { id: speechId, text: '先看一下。', bySentence: true },
    { id: speechId, reset: true },
    { id: speechId, text: '手机端测', bySentence: true },
    { id: speechId, text: '试完成。', bySentence: true },
  ]);
  assert.deepEqual(stopped, []);
  assert.equal(interruptCount, 1);
  assert.deepEqual(classifications[0].task, { detail: '正在执行工具。', question: '整理项目资料' });
  assert.equal(classifications[2].hasChatHistory, true);
  assert.deepEqual(replies.find(reply => reply.utteranceId === 'progress'), {
    kind: 'grounded', utteranceId: 'progress', text: '做到哪了？', userNickname: '林乔',
    fact: { type: 'status', phase: 'tool', taskQuestion: '整理项目资料' },
  });
  assert.ok(replies.some(reply => reply.text.startsWith('已排队')));
  assert.ok(replies.some(reply => reply.text.includes('还是停止正在执行的任务')));
  assert.ok(replies.some(reply => reply.text.includes('请再说一次')));

  say('stop', '取消当前任务');
  await tick();
  assert.deepEqual(stopped, [['workpai-claude-test', 'first-run']]);
  activity.phase = 'approval';
  nickname = '小林';
  say('progress-again', '还在处理吗？');
  await tick();
  const followUp = replies.find(reply => reply.utteranceId === 'progress-again');
  assert.equal(followUp.userNickname, '小林');
  assert.deepEqual(followUp.fact, { type: 'status', phase: 'approval', taskQuestion: '整理项目资料' });
  assert.deepEqual(followUp.history, [{ user: '做到哪了？', assistant: '我还在整理项目资料。' }]);
  say('ended', '刚才那轮完成了吗？');
  await tick();
  assert.deepEqual(replies.find(reply => reply.utteranceId === 'ended').fact,
    { type: 'status', phase: 'ended', taskQuestion: '整理项目资料' });
  queuedReply.resolve({ status: 'completed', text: '手机端测试完成。' });
  await tick();
  assert.equal(receipts.filter(row => row.id === 'queue').length, 1);
  assert.equal(observations[0].voiceMessage.text, '手机端测试完成。');

  activity = undefined;
  say('idle', '另一个问题');
  await tick();
  assert.deepEqual(submissions, ['做完再测手机端', '另一个问题']);
  assert.equal(classifications.length, 9);

  say('failed', '模拟提交失败');
  await tick();
  assert.equal(receipts.find(row => row.id === 'failed').message, 'WorkPai Worker暂时无法回复，请在会话中查看状态。');
});

test('worker calls submit committed text only to their Worker and speak each matching reply once', async t => {
  const voice = new VoiceRuntime(new Context());
  const connections = [], memory = [], routerCalls = [], submissions = [], observations = [], receipts = [];
  voice.registerProvider({ id: 'fake', available: () => true, async connect(input) {
    connections.push({ sessionId: input.agentSessionId, worker: input.worker });
    return {
      audio: { inputSampleRate: 16000, outputSampleRate: 24000, format: 'pcm_s16le' }, interactionMode: 'frontend-agent',
      interruptResponse() {}, appendTaskObservation(event) { observations.push(event); },
      completeTaskCommand(id, result) { receipts.push({ id, ...result }); }, async close() {},
    };
  } });
  voice.registerMemorySource(async sessionId => { memory.push(sessionId); });
  voice.registerDriver({ event(session, event) {
    if (event.type === 'task.command') routerCalls.push([session.agentSessionId, event.call.command.input]);
  } });
  voice.registerWorkerTarget({
    isWorker: sessionId => sessionId.startsWith('worker-'),
    submit(sessionId, request) {
      const result = Promise.withResolvers();
      submissions.push({ sessionId, request, result });
      return result.promise;
    },
  });
  const worker = await voice.open('worker-shadow');
  const router = await voice.open('router');
  t.after(() => Promise.all([voice.close(worker.id), voice.close(router.id)]));
  voice.setScreenSharing(worker.id, true);
  assert.equal(voice.isScreenSharing(worker.id), false);
  assert.deepEqual(connections, [{ sessionId: 'worker-shadow', worker: true }, { sessionId: 'router', worker: undefined }]);
  assert.deepEqual(memory, ['router']);

  voice.submitText(router.id, '普通主会话');
  const utterance = { id: 'speech-1', command: { type: 'route_transcription', input: ' 给专家的语音。 ' } };
  voice.submitTaskCommand(worker.id, utterance);
  voice.submitTaskCommand(worker.id, utterance);
  voice.submitText(worker.id, '给同一专家的补充文字。');
  assert.deepEqual(routerCalls, [['router', '普通主会话']]);
  assert.deepEqual(submissions.map(({ sessionId, request }) => [sessionId, request.text]), [
    ['worker-shadow', '给专家的语音。'], ['worker-shadow', '给同一专家的补充文字。'],
  ]);
  assert.match(submissions[0].request.id, /^[a-f0-9-]{36}$/u);
  assert.notEqual(submissions[0].request.id, submissions[1].request.id);
  for (const { request } of submissions) {
    assert.match(request.replyGuidance, /像面对面聊天一样/u);
    assert.match(request.replyGuidance, /按用户要求完成必要的核实或工具操作/u);
    assert.match(request.replyGuidance, /代码仅在屏幕显示/u);
  }
  assert.equal(voice.currentCallActivity(worker.id).phase, 'queued');
  assert.deepEqual(observations, []);

  const reply = { status: 'completed', replyId: 'merged-worker-turn', text: '专家的真实回复。' };
  submissions[0].result.resolve(reply);
  await tick();
  assert.equal(voice.currentCallActivity(worker.id).phase, 'queued');
  submissions[1].result.resolve(reply);
  await tick();
  assert.equal(voice.currentCallActivity(worker.id).phase, 'completed');
  assert.equal(voice.currentCallActivity(worker.id).replyId, reply.replyId);
  assert.equal(voice.currentCallResult(worker.id).observation.voiceMessage.text, reply.text);
  assert.deepEqual(observations.map(event => [event.taskId, event.voiceMessage?.text, event.spokenPending]), [
    ['merged-worker-turn', '专家的真实回复。', true],
  ]);
  assert.equal(receipts.filter(receipt => receipt.kind === 'accepted').length, 2);

  voice.submitText(worker.id, '关闭前的后续。');
  await voice.close(worker.id);
  assert.equal(submissions[2].request.signal.aborted, true);
  submissions[2].result.resolve({ status: 'completed', text: '这句在挂断后到达。' });
  await tick();
  assert.equal(observations.length, 1);
});

test('project continuation withdraws only its own submitted phrase or cancels its pending classification', async t => {
  const voice = new VoiceRuntime(new Context());
  const first = Promise.withResolvers();
  const classified = Promise.withResolvers();
  const notifications = [], submissions = [], observations = [], withdrawals = [];
  let emit;
  let busy = false;
  voice.registerProvider({ id: 'fake', available: () => true, async connect(input) {
    emit = input.emit;
    return {
      audio: { inputSampleRate: 16000, outputSampleRate: 24000, format: 'pcm_s16le' }, interactionMode: 'frontend-agent',
      interruptResponse() {}, async close() {}, completeTaskCommand() {},
      appendTaskObservation(event) { observations.push(event); },
      resolveContinuation(id, withdrawn) { notifications.push([id, withdrawn]); },
      async classifyBusyInput(_input, signal) {
        classified.resolve();
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        return 'stop-task';
      },
    };
  } });
  voice.registerWorkerTarget({
    isWorker: () => true,
    project: {
      matches: () => true,
      async readActivity() { return busy ? { id: 'unrelated', phase: 'tool' } : undefined; },
      async stop() { assert.fail('A superseded classification must never stop the active task'); },
      async withdraw(sessionId, taskId) {
        withdrawals.push([sessionId, taskId]);
        first.resolve({ status: 'failed', message: 'cancelled' });
        return true;
      },
    },
    submit(_sessionId, input) {
      submissions.push(input);
      input.onAccepted(false);
      return first.promise;
    },
  });
  const session = await voice.open('project');
  t.after(() => voice.close(session.id));
  const speak = (id, input) => emit({ type: 'task.command', call: { id, command: { type: 'route_transcription', input } } });
  const resume = (previousUtteranceId, utteranceId) => emit({
    type: 'transcription.continued', previousUtteranceId, utteranceId, withdraw: true,
  });
  speak('first', '检查配置');
  await tick();
  resume('first', 'second');
  await tick();
  assert.deepEqual(withdrawals, [['project', submissions[0].id]]);
  assert.deepEqual(notifications, [['second', true]]);
  assert.deepEqual(observations, []);

  busy = true;
  speak('classifying', '正在等待分类的半句话');
  await classified.promise;
  resume('classifying', 'rest');
  await tick();
  assert.deepEqual(notifications, [['second', true], ['rest', true]]);
  assert.equal(submissions.length, 1);
});

async function spokenAnswerFixture(t, desktop = false) {
  const voice = new VoiceRuntime(new Context());
  registerFakeProvider(voice);
  const hooks = new Map(), requests = [];
  const agent = { id: 'session', model: { current: () => ({ provider: 'fake', model: 'fake' }) } };
  let context;
  const dispose = await apply({ screenVoice: voice,
    on(name, handler) { hooks.set(name, handler); return () => {}; }, agents: { get: () => agent },
    sessionController: { async prompt(request) { requests.push(request); } },
    systemPrompt: { context(spec) { context = spec; return () => { context = undefined; }; } },
  }, { env: { WORKPAI_FFMPEG_PATH: 'unused' }, desktop });
  const info = await voice.open('session');
  t.after(async () => {
    await voice.close(info.id);
    dispose();
    assert.equal(context, undefined);
  });

  assert.equal(context.name, 'screen-voice:answer-length');
  assert.equal(context.order, 220);
  assert.equal(context.required, true);
  const claim = (requestId, turn) => hooks.get('agent/inbox/claimed')({ agent, message: { source: { rpcId: requestId } }, turn });
  const sessionEvent = (type, data) => hooks.get('session/event')(agent, { type, data });
  const turnContext = { agent, signal: new AbortController().signal };
  return { voice, info, context, requests, claim, sessionEvent, turnContext };
}

test('Agent spoken answer guidance is scoped to a claimed voice turn', async t => {
  const { voice, info, context, requests, claim, sessionEvent, turnContext } = await spokenAnswerFixture(t);
  const question = '请检查实时语音配置。';
  voice.submitText(info.id, question); await tick();
  assert.deepEqual(requests[0].content, [{ type: 'text', text: question }]);
  assert.equal(context.text(turnContext), '');

  claim(requests[0].requestId, 1);
  const guidance = context.text(turnContext);
  assert.match(guidance, /第一句回应用户最关心的问题。一句说一件事/);
  assert.match(guidance, /一句能说清就用一句[^。]*不超过 100 个中文字/);
  assert.match(guidance, /中文闲聊可以偶尔用“对”“行”“是啊”自然接话，和语境相合就用/);
  assert.match(guidance, /少用“嗯”“啊”这类填充词/);
  assert.match(guidance, /需要解释或核实单个问题时[^。]*不超过 200 个中文字/);
  assert.match(guidance, /一次问多个相关问题[^。]*可用到 300 个中文字/);
  assert.match(guidance, /用户问了几个点，每个都简短回应/);
  assert.match(guidance, /使用三个反引号包裹代码块[^。]*。代码块不计入口语正文长度/);
  assert.match(guidance, /必须先使用项目搜索、文件读取或终端/);
  assert.match(guidance, /不要再次调用 screen_now/);
  const unrelated = { ...turnContext, agent: { id: 'other-session' } };
  assert.equal(context.text(unrelated), '');
  sessionEvent('tool/call', { turn: 1, step: 1, callId: 'read', name: 'read' });
  sessionEvent('tool/result', { turn: 1, step: 1, message: { toolCallId: 'read' } });
  sessionEvent('step/start', { turn: 1, step: 2 });
  assert.equal(context.text(turnContext), guidance);

  sessionEvent('turn/end', { turn: 1, reason: { kind: 'completed' } });
  claim('ordinary-web-request', 2);
  const webContext = { ...turnContext, signal: new AbortController().signal };
  assert.equal(context.text(webContext), '');
});

test('desktop spoken answer guidance survives context suppression for only the claimed call turn', async t => {
  const { voice, info, context, requests, claim, sessionEvent, turnContext } = await spokenAnswerFixture(t, true);
  const host = new Context();
  const { SessionDataService } = await import('@deepseek-ai/dsh-session-data');
  const { SessionProjectionRegistry } = await import('@deepseek-ai/dsh-session-projection');
  await host.plugin(SessionDataService, {});
  await host.plugin(SessionProjectionRegistry, {});
  const dispose = await host.plugin(SystemPrompt, {});
  t.after(() => dispose.dispose());
  host.systemPrompt.context(context);
  host.systemPrompt.suppressRuntimeContext();
  const sections = async () => renderContextSections(await host.systemPrompt.assemble(turnContext));
  claim('ordinary-desktop-request', 1);
  assert.deepEqual(await sections(), []);

  const question = '我刚问你什么了？';
  voice.submitText(info.id, question); await tick();
  assert.deepEqual(requests[0].content, [{ type: 'text', text: question }]);
  claim(requests[0].requestId, 2);
  const [{ text: guidance }] = await sections();
  assert.match(guidance, /按本轮实际提供的工具处理/);
  assert.match(guidance, /只能确认工具回执中实际完成的操作/);
  assert.match(guidance, /用户实际发出的上一条消息/);
  assert.match(guidance, /文字和语音输入都属于会话历史/);
  assert.match(guidance, /跳过运行时插入的系统提示和助手回复/);
  assert.match(guidance, /\[giggles\]/);
  assert.match(guidance, /直接结合图片回答/);
  assert.doesNotMatch(guidance, /专家工具|项目搜索、文件读取或终端|必须先联网检索|screen_now/);
  sessionEvent('turn/end', { turn: 2, reason: { kind: 'completed' } });
  assert.deepEqual(await sections(), []);
});

test('host integration sends only committed final text to Bailian and retains truthful task progress', async t => {
  const observations = [];
  const voice = new VoiceRuntime(new Context());
  registerFakeProvider(voice, observations);
  const hooks = new Map(), requests = [], events = [];
  const agent = { id: 'session', model: { current: () => ({ provider: 'fake', model: 'fake' }) } };
  const dispose = await apply({ screenVoice: voice,
    on(name, handler) { hooks.set(name, handler); return () => {}; }, agents: { get: () => agent },
    sessionController: { async prompt(request) { requests.push(request); } },
  }, { env: { WORKPAI_FFMPEG_PATH: 'unused' } });
  const info = await voice.open('session');
  voice.subscribe(info.id, event => events.push(event));
  t.after(async () => { await voice.close(info.id); dispose(); });
  const question = '查一下项目里如何配置语音。';
  voice.submitText(info.id, question); await tick();
  assert.equal(voice.currentCallActivity(info.id).phase, 'queued');
  hooks.get('agent/inbox/claimed')({ agent, message: { source: { rpcId: requests[0].requestId } }, turn: 1 });
  const chunks = [{ type: 'reasoning-delta', text: '不能朗读的思考' }, { type: 'text-delta', text: '可以朗读的正文。' }, { type: 'finish', reason: { kind: 'stop' } }];
  const received = [];
  for await (const chunk of hooks.get('llm/stream')({ sessionId: 'session' }, async function* () { yield* chunks; })) received.push(chunk);
  assert.deepEqual(received, chunks);
  received.forEach((chunk, i) => assert.strictEqual(chunk, chunks[i]));
  assert.equal(observations.some(event => event.voiceMessage), false);
  assert.equal(voice.currentCallActivity(info.id).reasoning, '不能朗读的思考');
  const count = events.filter(event => event.type === 'call.activity').length;
  for await (const _ of hooks.get('llm/stream')({ sessionId: 'session', purpose: 'title' }, async function* () { yield { type: 'reasoning-delta', text: '标题' }; })) {}
  assert.equal(events.filter(event => event.type === 'call.activity').length, count);
  voice.interruptResponse(info.id, { source: 'frontend' });
  assert.equal(voice.currentCallActivity(info.id).phase, 'responding');
  hooks.get('session/event')(agent, { type: 'tool/call', data: { turn: 1, step: 1, callId: 'search', name: 'web_search' } });
  assert.equal(observations.at(-1).detail, '正在联网查询');
  assert.equal(observations.some(event => event.progressContext), false);
  const execute = hooks.get('tools/execute');
  const search = { agent, callId: 'search', name: 'web_search', signal: new AbortController().signal };
  const canceled = new AbortController();
  canceled.abort();
  await execute({ ...search, callId: 'canceled', signal: canceled.signal }, async () => {});
  assert.equal(observations.some(event => event.progressContext), false);
  const canceledOnDispatch = new AbortController();
  await execute({ ...search, callId: 'canceled-on-dispatch', signal: canceledOnDispatch.signal }, async () => {
    canceledOnDispatch.abort();
  });
  assert.equal(observations.some(event => event.progressContext), false);

  let finishSearch;
  const runningSearch = execute(search, () => new Promise(resolve => { finishSearch = resolve; }));
  const progress = observations.filter(event => event.progressContext);
  assert.equal(progress.length, 1);
  assert.equal(progress[0].taskId, requests[0].requestId);
  assert.equal(progress[0].status, 'running');
  assert.deepEqual(progress[0].progressContext, { toolName: 'web_search', action: 'search' });
  assert.equal(await execute({ ...search, callId: 'read', name: 'read' }, async () => 'read result'), 'read result');
  finishSearch('search result');
  assert.equal(await runningSearch, 'search result');
  assert.equal(observations.filter(event => event.progressContext).length, 1);
  assert.equal(observations.some(event => event.announcement), false);
  hooks.get('session/event')(agent, { type: 'assistant/message', data: {
    turn: 1, step: 1, message: { content: [{ type: 'text', text: '我要查一下。' }] },
  } });
  hooks.get('session/event')(agent, { type: 'assistant/message', data: {
    turn: 1, step: 2, message: { content: [{ type: 'reasoning', text: '不外发的推理' }, { type: 'text', text: '**最终答案**。' }] },
  } });
  const followUp = '那第二种音色呢？';
  voice.submitText(info.id, followUp); await tick();
  assert.equal(voice.currentCallActivity(info.id).id, requests[0].requestId);
  hooks.get('session/event')(agent, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  assert.equal(voice.currentCallActivity(info.id).id, requests[1].requestId);
  assert.equal(voice.currentCallActivity(info.id).phase, 'queued');
  hooks.get('agent/inbox/claimed')({ agent, message: { source: { rpcId: requests[1].requestId } }, turn: 2 });
  hooks.get('session/event')(agent, { type: 'assistant/message', data: {
    turn: 2, step: 1, message: { content: [{ type: 'text', text: '第二种音色是龙安灵心。' }] },
  } });
  hooks.get('session/event')(agent, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } });
  assert.equal(voice.currentCallActivity(info.id).phase, 'completed');
  assert.deepEqual(observations.flatMap(event => event.voiceMessage ? [event.voiceMessage] : []), [
    { id: requests[0].requestId, text: '**最终答案**。' },
    { id: requests[1].requestId, text: '第二种音色是龙安灵心。' },
  ]);
  assert.equal(JSON.stringify(observations).includes('不外发的推理'), false);
  voice.submitText(info.id, '取消排队'); await tick();
  hooks.get('agent/inbox/discarded')({ message: { source: { rpcId: requests[2].requestId } } });
  assert.equal(voice.currentCallActivity(info.id).phase, 'interrupted');
});

test('failed host submission releases queued activity without treating it as a claimed turn', async t => {
  const voice = new VoiceRuntime(new Context());
  registerFakeProvider(voice);
  const hooks = new Map();
  const agent = { id: 'session', model: { current: () => ({ provider: 'fake', model: 'fake' }) } };
  const dispose = await apply({ screenVoice: voice,
    on(name, handler) { hooks.set(name, handler); return () => {}; }, agents: { get: () => agent },
    sessionController: { async prompt() { throw new Error('rejected by host'); } },
  }, { env: { WORKPAI_FFMPEG_PATH: 'unused' } });
  const info = await voice.open('session');
  t.after(async () => { await voice.close(info.id); dispose(); });
  voice.submitText(info.id, '提交失败'); await tick();
  assert.equal(voice.currentCallActivity(info.id).phase, 'failed');
  const count = voice.currentCallActivity(info.id).id;
  for await (const _ of hooks.get('llm/stream')({ sessionId: 'session' }, async function* () { yield { type: 'reasoning-delta', text: '不是通话发起的任务' }; })) {}
  assert.equal(voice.currentCallActivity(info.id).id, count);
  assert.equal(voice.currentCallActivity(info.id).reasoning, '');
});

test('popup receives no original while a spoken result is pending, then can recover it on failure', async t => {
  const results = [], events = [];
  const voice = new VoiceRuntime(new Context());
  let emit;
  voice.registerProvider({ id: 'fake', available: () => true, async connect(input) {
    emit = input.emit;
    return {
      audio: { inputSampleRate: 16000, outputSampleRate: 24000, format: 'pcm_s16le' },
      interactionMode: 'frontend-agent', appendTaskObservation(event) { results.push(event); }, async close() {},
    };
  } });
  const info = await voice.open('session');
  t.after(() => voice.close(info.id));
  voice.subscribe(info.id, event => events.push(event));
  const voiceMessage = { id: 'task', text: '| 文件 |\n| --- |\n| 示例 |' };
  const result = { taskId: 'task', status: 'completed', spokenPending: true, voiceMessage: { ...voiceMessage, question: '有哪些文件？' } };
  voice.appendTaskObservation(info.id, result);
  assert.deepEqual(results[0].voiceMessage, result.voiceMessage);
  assert.equal(events[0].observation.spokenPending, true);
  assert.equal(events[0].observation.voiceMessage, undefined);
  assert.equal(voice.currentCallResult(info.id).observation.voiceMessage, undefined);
  emit({ type: 'task.spoken.updated', taskId: 'other', text: '别轮的字幕' });
  assert.equal(events.length, 1);
  emit({ type: 'task.spoken.updated', taskId: 'task', text: '找到几个' });
  assert.deepEqual(events.at(-1), { type: 'task.spoken.updated', taskId: 'task', text: '找到几个' });
  assert.equal(voice.currentCallResult(info.id).spoken, '找到几个');
  assert.equal(voice.currentCallResult(info.id).observation.spokenPending, true);
  emit({ type: 'task.spoken.failed', taskId: 'other' });
  assert.equal(events.filter(event => event.type === 'task.observation').length, 1);
  emit({ type: 'task.spoken.failed', taskId: 'task' });
  const fallback = { ...result, voiceMessage, spokenPending: false };
  assert.deepEqual(events.filter(event => event.type === 'task.observation').at(-1).observation, fallback);
  assert.deepEqual(voice.currentCallResult(info.id).observation, fallback);
  assert.equal(voice.currentCallResult(info.id).spoken, undefined);
  const afterFailure = events.length;
  emit({ type: 'task.spoken.updated', taskId: 'task', text: '逾期更新' });
  assert.equal(events.length, afterFailure);

  const next = { ...result, taskId: 'next', voiceMessage: { ...result.voiceMessage, id: 'next' } };
  voice.appendTaskObservation(info.id, next);
  const closed = { type: 'closed', reason: '实时语音服务未确认清理会话上下文，请重新通话。' };
  emit(closed);
  assert.deepEqual(events.slice(-3), [
    { type: 'task.spoken.failed', taskId: 'next' },
    { type: 'task.observation', observation: {
      ...next, voiceMessage: { ...voiceMessage, id: 'next' }, spokenPending: false,
    } },
    closed,
  ]);
});

test('a completed result blocked by earlier playback exposes its original while awaiting speech', async t => {
  const voice = new VoiceRuntime(new Context());
  const events = [];
  let emit;
  voice.registerProvider({ id: 'fake', available: () => true, async connect(input) {
    emit = input.emit;
    return {
      audio: { inputSampleRate: 16000, outputSampleRate: 24000, format: 'pcm_s16le' },
      interactionMode: 'frontend-agent',
      isTaskNarrationBlocked: taskId => taskId === 'next',
      appendTaskObservation() {},
      async close() {},
    };
  } });
  const info = await voice.open('session');
  t.after(() => voice.close(info.id));
  voice.subscribe(info.id, event => events.push(event));
  const raw = { id: 'next', text: '第二个任务已经完成。' };
  voice.appendTaskObservation(info.id, { taskId: 'next', status: 'completed', spokenPending: true,
    voiceMessage: { ...raw, question: '第二个问题？' } });
  assert.deepEqual(events[0].observation.voiceMessage, raw);
  assert.equal(events[0].observation.showOriginalWhilePending, true);
  assert.deepEqual(voice.currentCallResult(info.id).observation.voiceMessage, raw);
  emit({ type: 'task.spoken', taskId: 'next', text: '第二项完成。' });
  assert.equal(voice.currentCallResult(info.id).spoken, '第二项完成。');
  assert.deepEqual(voice.pendingSpokenTaskIds(info.id), []);
});

test('a cancelled desktop connection cannot replace a newer call binding', async t => {
  const ctx = new Context();
  const voice = new VoiceRuntime(ctx);
  const providerAttempts = [];
  const driverEvents = [];
  const notifications = [];
  const closedProviders = [];
  ctx.on('screen-voice/session-opened', info => notifications.push(info.id));
  voice.registerDriver({ opened(info) { driverEvents.push(['opened', info.id]); }, closed(info) { driverEvents.push(['closed', info.id]); } });
  voice.registerProvider({ id: 'fake', available: () => true, connect(input) {
    const pending = Promise.withResolvers();
    providerAttempts.push({ ...input, ready: () => pending.resolve({
      audio: { inputSampleRate: 16000, outputSampleRate: 24000, format: 'pcm_s16le' },
      interactionMode: 'frontend-agent', async close() { closedProviders.push(input.voiceSessionId); },
    }) });
    return pending.promise;
  } });
  const createSocket = () => Object.assign(new EventEmitter(), {
    readyState: WebSocket.OPEN, sent: [], send(frame) { this.sent.push(JSON.parse(frame)); },
    close() { this.readyState = WebSocket.CLOSED; this.emit('close'); },
  });
  const first = createSocket();
  const second = createSocket();
  t.after(() => second.close());
  const attached = { screenVoice: voice, logger: ctx.logger };
  const firstOpen = attachVoiceSocket(attached, first, 'session', { closeOnDisconnect: true });
  await tick();
  assert.equal(providerAttempts.length, 1);
  first.close();
  assert.equal(providerAttempts[0].signal.aborted, true);
  const secondOpen = attachVoiceSocket(attached, second, 'session', { closeOnDisconnect: true });
  await tick();
  assert.equal(providerAttempts.length, 2);
  providerAttempts[1].ready();
  await secondOpen;
  providerAttempts[0].ready();
  await firstOpen;
  const currentId = second.sent[0].voiceSessionId;
  assert.deepEqual(driverEvents, [['opened', currentId]]);
  assert.deepEqual(notifications, [currentId]);
  assert.deepEqual(closedProviders, [providerAttempts[0].voiceSessionId]);
  assert.deepEqual([...voice.sessions.keys()], [currentId]);
  assert.deepEqual(first.sent, []);
});

test('activity reconnect ready restores the latest display snapshot without speech or stale final-close state', async t => {
  const speech = [], voice = new VoiceRuntime(new Context());
  const saved = [];
  const caption = { taskId: 'visible', text: '已经显示的部分。' };
  let visibleCaption;
  registerFakeProvider(voice, speech, emit => {
    if (visibleCaption) emit({ type: 'task.spoken', ...visibleCaption });
  });
  voice.registerDriver({
    event(_session, event) { if (event.type === 'task.spoken') saved.push(event); },
    closed() { saved.push('closed'); },
  });
  const server = createServer(), cleanups = [];
  applyWeb({ screenVoice: voice, logger: { warn() {} }, effect(fn) { cleanups.push(fn()); },
    webServer: { registerUpgrade(route) { server.on('upgrade', route.handler); return () => server.off('upgrade', route.handler); } },
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  let socket;
  t.after(async () => {
    socket?.terminate(); for (const cleanup of cleanups.reverse()) await cleanup?.();
    for (const id of [...voice.sessions.keys()]) await voice.close(id);
    await new Promise(resolve => server.close(resolve));
  });
  const url = `ws://127.0.0.1:${server.address().port}/screen-voice/voice?sessionId=session`;
  socket = new WebSocket(url);
  let [data] = await once(socket, 'message');
  const ready = JSON.parse(data), id = ready.voiceSessionId;
  assert.equal(ready.activity, undefined);
  const activity = { id: 'request', turn: 1, phase: 'thinking', startedAt: Date.now() - 5_000, reasoning: '已收到的思考', tools: [] };
  const update = once(socket, 'message'); voice.reportCallActivity(id, activity);
  assert.equal(JSON.parse((await update)[0]).type, 'call.activity');
  activity.reasoning = '外部修改不得污染快照';
  assert.equal(voice.currentCallActivity(id).reasoning, '已收到的思考');
  let closed = once(socket, 'close'); socket.close(); await closed;
  for (let retry = 0; retry < 30 && voice.sessions.get(id)?.attached; retry++) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(voice.sessions.get(id)?.attached, false);
  voice.reportCallActivity(id, { ...activity, reasoning: '断线期间更新', phase: 'tool', tools: [{ id: 'a', name: 'read', status: 'running' }] });
  const observation = { taskId: 'request', status: 'completed', voiceMessage: { id: 'request', text: '断线期间完成。' } };
  voice.appendTaskObservation(id, { ...observation, voiceMessage: { ...observation.voiceMessage, question: '任务完成了吗？' } });
  socket = new WebSocket(url); [data] = await once(socket, 'message');
  assert.equal(JSON.parse(data).voiceSessionId, id);
  assert.equal(JSON.parse(data).activity.reasoning, '断线期间更新');
  assert.equal(JSON.parse(data).activity.tools[0].name, 'read');
  assert.equal(JSON.parse(data).activity.startedAt, activity.startedAt);
  assert.deepEqual(JSON.parse(data).result, { observation });
  assert.deepEqual(speech, []);
  const pending = once(socket, 'message');
  voice.appendTaskObservation(id, { taskId: caption.taskId, status: 'completed', spokenPending: true,
    voiceMessage: { id: caption.taskId, text: '完整的 Agent 原文。' },
  });
  assert.equal(JSON.parse((await pending)[0]).observation.spokenPending, true);
  visibleCaption = caption;
  closed = once(socket, 'close'); socket.send(JSON.stringify({ type: 'session.close' })); await closed; await tick();
  assert.deepEqual(saved, [{ type: 'task.spoken', ...caption }, 'closed']);
  visibleCaption = undefined;
  assert.throws(() => voice.reportCallActivity(id, activity), /not open/);
  socket = new WebSocket(url); [data] = await once(socket, 'message');
  assert.notEqual(JSON.parse(data).voiceSessionId, id);
  assert.equal(JSON.parse(data).activity, undefined);
});
