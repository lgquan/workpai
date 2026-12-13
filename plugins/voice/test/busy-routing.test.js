import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import test from 'node:test';
import { apply } from '../lib/index.js';

const TIMEOUT = { timeout: 5_000 };

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function callHost(t) {
  const hooks = new Map();
  const requests = [];
  const classifications = [];
  const replies = [];
  const observations = [];
  const completions = new Map();
  const nextTurn = [];
  const sessionEvents = [];
  const agent = {
    id: 'session-1',
    status: 'idle',
    session: { id: 'session-1' },
    inbox: { nextTurn },
    model: { current: () => ({ provider: 'dsh', model: 'test' }) },
  };
  let session = { id: 'voice-1', agentSessionId: agent.id };
  let driver;
  let classify;
  let reply = output => output.kind === 'fixed' ? output.text : '这句话由语音模型生成。';
  let accept = () => {};
  let promptQueues = true;
  let turnOutline = [];
  const dispose = await apply({
    on(name, handler) {
      hooks.set(name, handler);
      return () => hooks.delete(name);
    },
    agents: {
      get: id => id === agent.id ? agent : undefined,
      turnBoundaryOf(session) {
        assert.equal(session, agent.session);
        const boundary = sessionEvents.findLast(event => event.type === 'turn/start' || event.type === 'turn/end');
        return {
          openTurnStartSeq: boundary?.type === 'turn/start' ? boundary.seq : null,
          lastTurn: boundary?.data.turn ?? 0,
        };
      },
    },
    sessionController: {
      async projections(request, signal) {
        assert.deepEqual(request, { sessionId: agent.id });
        assert.ok(signal instanceof AbortSignal);
        return { values: { turnOutline } };
      },
      async prompt(request) {
        requests.push(request);
        await accept(request);
        if (promptQueues) nextTurn.push({ source: { rpcId: request.requestId } });
        return { accepted: true };
      },
    },
    screenVoice: {
      registerDriver(value) { driver = value; return () => {}; },
      completeTaskCommand(voiceId, commandId, result) {
        assert.equal(voiceId, session.id);
        assert.ok(completions.has(commandId), 'completes each submitted command once');
        const completion = completions.get(commandId);
        completions.delete(commandId);
        completion.resolve(result);
      },
      async classifyBusyInput(voiceId, input, signal) {
        assert.equal(voiceId, session.id);
        classifications.push(structuredClone(input));
        return classify(input, signal);
      },
      async replyToBusyInput(voiceId, output, signal) {
        assert.equal(voiceId, session.id);
        replies.push({ output: structuredClone(output), signal });
        return reply(output, signal);
      },
      appendTaskObservation(voiceId, observation) {
        assert.equal(voiceId, session.id);
        observations.push(structuredClone(observation));
      },
      reportError() {},
    },
  }, { env: { WORKPAI_FFMPEG_PATH: 'unused-ffmpeg' } });
  t.after(dispose);
  driver.opened(session);

  function event(type, data) {
    const entry = { seq: sessionEvents.length + 1, type, data };
    sessionEvents.push(entry);
    hooks.get('session/event')?.(agent, entry);
  }

  return {
    agent, requests, classifications, replies, observations, event,
    setClassifier(value) { classify = value; },
    setResponder(value) { reply = value; },
    setPromptGate(value) { accept = value; },
    setPromptQueues(value) { promptQueues = value; },
    setTurnOutline(value) { turnOutline = value; },
    send(id, input) {
      const completion = deferred();
      completions.set(id, completion);
      driver.event(session, {
        type: 'task.command',
        call: { id, command: { type: 'route_transcription', input } },
      });
      return completion.promise;
    },
    start(turn, request) {
      agent.status = 'running';
      hooks.get('agent/status')?.({ agent, status: 'running' });
      event('turn/start', { turn });
      if (!request) return;
      const index = nextTurn.findIndex(message => message.source.rpcId === request.taskId);
      assert.notEqual(index, -1);
      const [message] = nextTurn.splice(index, 1);
      hooks.get('agent/inbox/claimed')({ agent, message, turn });
    },
    finish(turn, reason = 'completed', status = 'idle') {
      event('turn/end', { turn, reason: { kind: reason } });
      agent.status = status;
      if (status === 'idle') hooks.get('agent/status')?.({ agent, status });
    },
    close() { driver.closed(session); },
    reopen(id) {
      session = { id, agentSessionId: agent.id };
      driver.opened(session);
    },
  };
}

function recordAnswer(host, turn, text) {
  host.event('assistant/message', { turn, step: 1, message: {
    content: [{ type: 'text', text }],
  } });
}

function finishedAnswers(host) {
  return host.observations.filter(observation => observation.type === 'result')
    .map(observation => [observation.taskId, observation.status, observation.voiceMessage?.text]);
}

test('typed and spoken busy inputs answer confirmed progress without creating DSH tasks', TIMEOUT, async t => {
  const host = await callHost(t);
  host.setClassifier(() => 'status');
  const first = await host.send('typed:task', '查一下北京的资料。');
  assert.equal(first.kind, 'accepted');
  assert.deepEqual(host.classifications, []);
  host.setTurnOutline([{ turn: 1, seq: 1, prompt: '宿主加工后的任务问题。', response: '' }]);
  host.start(1, first);
  host.event('tool/call', { turn: 1, step: 1, callId: 'search-1', name: 'web_search' });

  assert.equal((await host.send('typed:status', '搜好了吗？')).kind, 'handled');
  assert.equal((await host.send('speech:status', '现在搜好了吗？')).kind, 'handled');
  await tick();
  assert.equal(host.requests.length, 1);
  assert.equal(host.classifications.length, 2);
  for (const input of host.classifications) {
    assert.equal(input.hasChatHistory, false);
    assert.match(input.task.detail, /查询|搜索|查/);
    assert.equal(input.task.question, '查一下北京的资料。');
  }
  assert.equal(Object.hasOwn(host.classifications[0], 'interactions'), false);
  assert.deepEqual(host.classifications[1].interactions, [
    { intent: 'status', user: '搜好了吗？', assistant: '这句话由语音模型生成。' },
  ]);
  assert.equal(host.replies.length, 2);
  assert.notEqual(host.replies[0].output.utteranceId, host.replies[1].output.utteranceId);
  assert.deepEqual(host.replies.map(({ output }) => output.taskId), [first.taskId, first.taskId]);
  assert.deepEqual(host.replies.map(({ output }) => [output.kind, output.text, output.fact]), [
    ['grounded', '搜好了吗？', { type: 'status', phase: 'searching', taskQuestion: '查一下北京的资料。' }],
    ['grounded', '现在搜好了吗？', { type: 'status', phase: 'searching', taskQuestion: '查一下北京的资料。' }],
  ]);

  host.event('tool/result', { turn: 1, step: 1, message: { toolCallId: 'search-1' } });
  host.event('approval/asked', { id: 'approval-1', toolName: 'write' });
  assert.equal((await host.send('typed:approval', '进度如何？')).kind, 'handled');
  await tick();
  assert.deepEqual(host.replies.at(-1).output.fact, { type: 'status', phase: 'approval', taskQuestion: '查一下北京的资料。' });
  assert.equal(host.requests.length, 1);
});

test('busy classification reads the active Web task and at most two earlier formal exchanges', TIMEOUT, async t => {
  const host = await callHost(t);
  const longQuestion = `2：${'问'.repeat(130)}`;
  const longAnswer = `2：${'答'.repeat(130)}`;
  host.setTurnOutline([
    { turn: 1, seq: 1, prompt: '查旧版日志。', response: '发现在启动时报错。' },
    { turn: 2, seq: 2, prompt: longQuestion, response: longAnswer },
    { turn: 3, seq: 3, prompt: '查看安装步骤。', response: '安装可以直接运行。' },
    { turn: 4, seq: 4, prompt: '验证当前安装包。', response: '' },
  ]);
  host.start(4);
  host.setClassifier(() => 'status');

  assert.equal((await host.send('speech:web-status', '装上了么？')).kind, 'handled');
  assert.equal(host.classifications.length, 1);
  const [input] = host.classifications;
  assert.equal(input.task.question, '验证当前安装包。');
  assert.deepEqual(input.recentTurns, [
    { user: longQuestion.slice(0, 120), assistant: longAnswer.slice(0, 120) },
    { user: '查看安装步骤。', assistant: '安装可以直接运行。' },
  ]);
  assert.equal(input.hasChatHistory, false);
  assert.equal(Object.hasOwn(input, 'interactions'), false);
  assert.deepEqual(host.requests, []);
});

test('busy classification skips a host projection that has moved past the observed task', TIMEOUT, async t => {
  const host = await callHost(t);
  host.setTurnOutline([
    { turn: 1, seq: 1, prompt: '验证当前安装包。', response: '安装可以直接运行。' },
    { turn: 2, seq: 2, prompt: '核对发布设置。', response: '' },
  ]);
  host.start(1);
  host.setClassifier(() => 'status');

  assert.equal((await host.send('speech:status-overlap', '装上了么？')).kind, 'handled');
  const [input] = host.classifications;
  assert.equal(Object.hasOwn(input.task, 'question'), false);
  assert.equal(Object.hasOwn(input, 'recentTurns'), false);
  assert.deepEqual(host.requests, []);
});

test('status replies use the latest tool phase after intent classification', TIMEOUT, async t => {
  const host = await callHost(t);
  const first = await host.send('typed:task', '查一下北京的资料。');
  host.start(1, first);
  host.event('tool/call', { turn: 1, step: 1, callId: 'search-1', name: 'web_search' });
  const entered = deferred();
  const classified = deferred();
  host.setClassifier(input => {
    entered.resolve(input);
    return classified.promise;
  });

  const result = host.send('typed:status', '搜好了吗？');
  assert.match((await entered.promise).task.detail, /查询|搜索|查/);
  host.event('tool/result', { turn: 1, step: 1, message: { toolCallId: 'search-1' } });
  host.event('approval/asked', { id: 'approval-1', toolName: 'write' });
  classified.resolve('status');
  assert.equal((await result).kind, 'handled');
  await tick();
  assert.deepEqual(host.replies.at(-1).output.fact, { type: 'status', phase: 'approval', taskQuestion: '查一下北京的资料。' });
  assert.equal(host.requests.length, 1);
});

test('a progress question receives the same-turn search milestone while the Agent analyzes the results', TIMEOUT, async t => {
  const host = await callHost(t);
  const first = await host.send('typed:task', '查一下北京的资料。');
  host.start(1, first);
  host.event('tool/call', { turn: 1, step: 1, callId: 'search', name: 'web_search' });
  host.event('tool/result', { turn: 1, step: 1, message: { toolCallId: 'search', isError: false } });
  host.event('tool/call', { turn: 1, step: 2, callId: 'read', name: 'read_page' });
  const entered = deferred();
  const classified = deferred();
  host.setClassifier(input => {
    entered.resolve(input);
    return classified.promise;
  });

  const reply = host.send('speech:status', '搜到了吗？');
  assert.equal((await entered.promise).task.question, '查一下北京的资料。');
  host.event('tool/result', { turn: 1, step: 2, message: { toolCallId: 'read', isError: false } });
  host.event('step/start', { turn: 1, step: 3 });
  classified.resolve('status');
  assert.equal((await reply).kind, 'handled');

  const { output } = host.replies.at(-1);
  assert.equal(output.kind, 'grounded');
  assert.equal(output.text, '搜到了吗？');
  assert.deepEqual(output.fact, {
    type: 'status', phase: 'thinking', taskQuestion: '查一下北京的资料。', searchResultReceived: true,
  });
  assert.equal(host.requests.length, 1);

  host.finish(1);
  host.start(2, await host.send('typed:next', '查一下上海的资料。'));
  host.setClassifier(() => 'status');
  assert.equal((await host.send('speech:next-status', '搜到了吗？')).kind, 'handled');
  assert.deepEqual(host.replies.at(-1).output.fact, {
    type: 'status', phase: 'thinking', taskQuestion: '查一下上海的资料。',
  });
});

test('a failed search does not yield a received-results milestone', TIMEOUT, async t => {
  const host = await callHost(t);
  const task = await host.send('typed:task', '查一下北京的资料。');
  host.start(1, task);
  host.event('tool/call', { turn: 1, step: 1, callId: 'search', name: 'web_search' });
  host.event('tool/result', { turn: 1, step: 1, message: { toolCallId: 'search', isError: true } });
  host.setClassifier(() => 'status');

  assert.equal((await host.send('speech:status', '搜到了吗？')).kind, 'handled');
  assert.deepEqual(host.replies.at(-1).output.fact, {
    type: 'status', phase: 'thinking', taskQuestion: '查一下北京的资料。',
  });
});

test('a new busy request queues once and acknowledges after host acceptance', TIMEOUT, async t => {
  const host = await callHost(t);
  host.start(1);
  host.setClassifier(() => 'task');
  const entered = deferred();
  const accepted = deferred();
  host.setPromptGate(request => {
    entered.resolve(request);
    return accepted.promise;
  });

  const result = host.send('typed:next', '查完再帮我看看日志。');
  const request = await entered.promise;
  assert.equal(request.mode, 'queue');
  assert.deepEqual(request.content, [{ type: 'text', text: '查完再帮我看看日志。' }]);
  assert.equal(host.replies.length, 0);
  accepted.resolve();
  assert.deepEqual(await result, { kind: 'accepted', taskId: request.requestId });
  await tick();
  assert.equal(host.requests.length, 1);
  assert.equal(host.replies.length, 1);
  assert.equal(host.replies[0].output.kind, 'grounded');
  assert.equal(host.replies[0].output.text, '查完再帮我看看日志。');
  assert.deepEqual(host.replies[0].output.fact, { type: 'receipt', queued: true });

  host.setClassifier(() => 'current-task');
  assert.equal((await host.send('speech:correct', '刚才那个只查，先别改文件。')).kind, 'handled');
  await tick();
  assert.equal(host.requests.length, 1);
  assert.equal(host.replies.at(-1).output.kind, 'grounded');
  assert.equal(host.replies.at(-1).output.text, '刚才那个只查，先别改文件。');
  assert.deepEqual(host.replies.at(-1).output.fact, { type: 'current-task' });

  host.setClassifier(() => 'clarify');
  assert.equal((await host.send('speech:vague', '刚才那一下？')).kind, 'handled');
  await tick();
  assert.equal(host.requests.length, 1);
  assert.equal(host.replies.at(-1).output.kind, 'grounded');
  assert.equal(host.replies.at(-1).output.text, '刚才那一下？');
  assert.deepEqual(host.replies.at(-1).output.fact, { type: 'clarify' });
});

test('spoken stop requests direct the user to DSH while preserving the active task and its queue', TIMEOUT, async t => {
  const host = await callHost(t);
  host.start(1);
  host.setClassifier(() => 'current-task');
  const queued = { source: { rpcId: 'existing-request' } };
  host.agent.inbox.nextTurn.push(queued);
  const cancellations = [];
  host.agent.cancel = (...args) => cancellations.push(args);
  const phrases = ['你帮我把这个任务停掉吧，我不不看了。', '停掉停掉。'];

  for (const [index, input] of phrases.entries()) {
    assert.equal((await host.send(`speech:stop-${index}`, input)).kind, 'handled');
  }
  await tick();

  assert.deepEqual(host.classifications.map(({ text }) => text), phrases);
  assert.deepEqual(host.replies.map(({ output }) => [output.kind, output.text, output.fact]), [
    ['grounded', phrases[0], { type: 'current-task' }],
    ['grounded', phrases[1], { type: 'current-task' }],
  ]);
  assert.deepEqual(cancellations, []);
  assert.equal(host.agent.status, 'running');
  assert.deepEqual(host.requests, []);
  assert.deepEqual(host.agent.inbox.nextTurn, [queued]);
});

test('mixed busy interactions record completed replies and prompt admission in order', TIMEOUT, async t => {
  const host = await callHost(t);
  host.start(1);
  const status = { intent: 'status', user: '查到哪了？', assistant: '找到了一份日志。' };
  const chat = { intent: 'chat', user: '等待时讲个笑话。', assistant: '有个程序员点了取消。' };
  const clarify = { intent: 'clarify', user: '再看那个。', assistant: '你指哪份文件？' };
  const currentTask = { intent: 'current-task', user: '刚才那个只查，先别改。', assistant: '可以在 DSH 调整当前任务。' };
  const queued = { intent: 'task', user: '查完后看看安装日志。', assistant: 'DSH 已接收，正在排队等待执行。' };
  const rejected = { intent: 'task', user: '再查一份更新日志。', assistant: 'DSH 未能接收该任务。' };
  const accepted = { intent: 'task', user: '帮我找打包记录。', assistant: 'DSH 已接收该任务。' };
  const exchanges = [status, chat, clarify, queued, currentTask, rejected, accepted];
  const byInput = new Map(exchanges.map(exchange => [exchange.user, exchange]));
  const receiptStarted = deferred();
  const receipt = deferred();
  t.after(() => receipt.resolve('已排队。'));
  host.setClassifier(input => byInput.get(input.text)?.intent ?? 'status');
  host.setResponder(output => {
    if (output.kind === 'grounded' && output.fact.type === 'receipt' && output.text === queued.user) {
      receiptStarted.resolve();
      return receipt.promise;
    }
    return byInput.get(output.text)?.assistant ?? '原任务仍在处理。';
  });

  for (const [index, exchange] of [status, chat, clarify].entries()) {
    assert.equal((await host.send(`speech:local-${index}`, exchange.user)).kind, 'handled');
  }
  assert.equal((await host.send('typed:queued', queued.user)).kind, 'accepted');
  await receiptStarted.promise;
  assert.equal((await host.send('speech:adjust', currentTask.user)).kind, 'handled');
  assert.deepEqual(host.classifications.at(-1).interactions, [status, chat, clarify, queued]);
  receipt.resolve('已排队。');

  host.setPromptGate(() => { throw new Error('host unavailable'); });
  assert.equal((await host.send('typed:rejected', rejected.user)).kind, 'rejected');
  host.setPromptGate(() => {});
  host.setPromptQueues(false);
  assert.equal((await host.send('typed:accepted', accepted.user)).kind, 'accepted');
  assert.equal((await host.send('speech:probe', '现在到哪了？')).kind, 'handled');
  assert.deepEqual(host.classifications.at(-1).interactions, exchanges);
  assert.equal(host.requests.length, 3);
});

test('a busy request rejected by the host has no success acknowledgement', TIMEOUT, async t => {
  const host = await callHost(t);
  host.start(1);
  host.setClassifier(() => 'task');
  host.setPromptGate(() => { throw new Error('host unavailable'); });
  const result = await host.send('typed:rejected', '帮我看看日志。');
  await tick();

  assert.equal(result.kind, 'rejected');
  assert.equal(host.requests.length, 1);
  assert.equal(host.agent.inbox.nextTurn.length, 0);
  assert.equal(host.replies.some(({ output }) => output.kind === 'grounded' && output.fact.type === 'receipt'), false);
});

test('an unavailable busy classification asks the user to retry without queueing their message', TIMEOUT, async t => {
  const host = await callHost(t);
  host.start(1);
  host.setClassifier(() => { throw new Error('classifier unavailable'); });
  assert.equal((await host.send('typed:retry', '查完了吗？')).kind, 'handled');
  await tick();

  assert.deepEqual(host.requests, []);
  assert.equal(host.replies.length, 1);
  assert.equal(host.replies[0].output.kind, 'fixed');
  assert.match(host.replies[0].output.text, /再说|重新发送|重试/);

  host.setClassifier(() => 'status');
  assert.equal((await host.send('speech:after-retry', '现在查好了吗？')).kind, 'handled');
  assert.equal(Object.hasOwn(host.classifications.at(-1), 'interactions'), false);
});

test('temporary chats share history across input modes and release it at the active task boundary', TIMEOUT, async t => {
  const host = await callHost(t);
  host.start(1);
  host.setClassifier(() => 'chat');
  host.setResponder(output => output.text === '讲个笑话。' ? '从前有个程序员。' : '后来他修好了。');
  assert.equal((await host.send('typed:chat', '讲个笑话。')).kind, 'handled');
  assert.equal((await host.send('speech:continue', '然后呢？')).kind, 'handled');
  const firstExchange = [{ user: '讲个笑话。', assistant: '从前有个程序员。' }];
  assert.equal(host.classifications[0].hasChatHistory, false);
  assert.equal(Object.hasOwn(host.classifications[0], 'interactions'), false);
  assert.equal(host.classifications[1].hasChatHistory, true);
  assert.deepEqual(host.classifications[1].interactions, [{ intent: 'chat', ...firstExchange[0] }]);
  assert.deepEqual(host.replies[1].output.history, firstExchange);

  host.finish(1, 'completed', 'running');
  host.start(2);
  assert.equal((await host.send('typed:new-chat', '再讲个故事。')).kind, 'handled');
  assert.equal(host.classifications.at(-1).hasChatHistory, false);
  assert.equal(Object.hasOwn(host.classifications.at(-1), 'interactions'), false);
  assert.deepEqual(host.replies.at(-1).output.history, []);
  assert.deepEqual(host.requests, []);
});

test('busy classification keeps 12 interactions and chat replies use the latest three chat pairs', TIMEOUT, async t => {
  const host = await callHost(t);
  host.start(1);
  host.setClassifier(() => 'chat');
  host.setResponder(output => `${output.text[0]}${'答'.repeat(500)}`);

  for (const exchange of 'ABCDEFGHIJKLMNO') {
    assert.equal((await host.send(`typed:chat-${exchange}`, `${exchange}${'问'.repeat(500)}`)).kind, 'handled');
  }

  const { interactions } = host.classifications.at(-1);
  assert.deepEqual(interactions.map(item => item.intent), Array(12).fill('chat'));
  assert.deepEqual(interactions.map(item => item.user[0]), [...'CDEFGHIJKLMN']);
  assert.ok(interactions.every(item => item.user.length === 400 && item.assistant.length === 400));
  const history = host.replies.at(-1).output.history;
  assert.deepEqual(history.map(item => item.user[0]), ['L', 'M', 'N']);
  assert.deepEqual(history.map(item => [item.user.length, item.assistant.length]), [[400, 400], [400, 400], [400, 400]]);

  host.setClassifier(() => 'status');
  for (let exchange = 1; exchange <= 12; exchange++) {
    assert.equal((await host.send(`speech:status-${exchange}`, `第 ${exchange} 次问进度。`)).kind, 'handled');
  }
  host.setClassifier(() => 'chat');
  assert.equal((await host.send('typed:chat-after-progress', '继续讲。')).kind, 'handled');
  assert.deepEqual(host.classifications.at(-1).interactions.map(item => item.intent), Array(12).fill('status'));
  assert.equal(host.classifications.at(-1).hasChatHistory, true);
  assert.deepEqual(host.replies.at(-1).output.history.map(item => item.user[0]), ['M', 'N', 'O']);
  assert.equal(host.requests.length, 0);
});

test('a new call starts without interactions from the previous call during the same DSH task', TIMEOUT, async t => {
  const host = await callHost(t);
  host.start(1);
  host.setClassifier(() => 'chat');
  assert.equal((await host.send('typed:before-hangup', '先讲个笑话。')).kind, 'handled');
  assert.equal((await host.send('typed:verify-history', '再来一个。')).kind, 'handled');
  assert.equal(host.classifications.at(-1).interactions.length, 1);

  host.close();
  host.reopen('voice-2');
  assert.equal((await host.send('speech:after-redial', '说句话。')).kind, 'handled');
  assert.equal(host.classifications.at(-1).hasChatHistory, false);
  assert.equal(Object.hasOwn(host.classifications.at(-1), 'interactions'), false);
  assert.deepEqual(host.replies.at(-1).output.history, []);
});

test('a late chat result cannot restore history after its task ends', TIMEOUT, async t => {
  const host = await callHost(t);
  host.start(1);
  host.setClassifier(() => 'chat');
  const started = deferred();
  const late = deferred();
  host.setResponder((output, signal) => {
    if (output.text !== '讲个长故事。') return '换一个故事。';
    started.resolve(signal);
    return late.promise;
  });
  const old = host.send('speech:late', '讲个长故事。');
  const signal = await started.promise;
  host.finish(1, 'aborted', 'running');
  host.start(2);
  assert.equal(signal?.aborted, false);
  late.resolve('迟到的上一轮闲聊。');
  await old;
  assert.equal((await host.send('typed:later', '现在来个故事。')).kind, 'handled');
  assert.equal(host.classifications.at(-1).hasChatHistory, false);
  assert.equal(Object.hasOwn(host.classifications.at(-1), 'interactions'), false);
  assert.deepEqual(host.replies.at(-1).output.history, []);
  assert.deepEqual(host.requests, []);
});

test('a progress request made during a task stays local when the task ends before routing', TIMEOUT, async t => {
  const host = await callHost(t);
  host.start(1);
  const started = deferred();
  const first = deferred();
  host.setClassifier(input => {
    if (input.text === '讲个长故事。') {
      started.resolve();
      return first.promise;
    }
    return 'status';
  });

  const firstReply = host.send('typed:chat', '讲个长故事。');
  await started.promise;
  const status = host.send('speech:status', '搜好了吗？');
  host.finish(1);
  first.resolve('chat');
  assert.equal((await firstReply).kind, 'handled');
  assert.equal((await status).kind, 'handled');
  await tick();
  assert.equal(host.replies.at(-1).output.kind, 'grounded');
  assert.equal(host.replies.at(-1).output.fact.type, 'status');
  assert.equal(host.replies.at(-1).output.fact.phase, 'ended');
  assert.deepEqual(host.requests, []);
});

for (const [intent, input] of [['status', '搜好了吗？'], ['chat', '讲个笑话。'], ['task', '然后再查一下上海。']]) {
  test(`a task completion sends its formal answer while ${intent} classification is pending`, TIMEOUT, async t => {
    const host = await callHost(t);
    const task = await host.send('typed:search', '查一下北京的资料。');
    host.start(1, task);
    const started = deferred();
    const classify = deferred();
    host.setClassifier(heard => { started.resolve(heard); return classify.promise; });

    const question = host.send(`speech:${intent}`, input);
    await started.promise;
    recordAnswer(host, 1, '北京的资料已经查好。');
    host.finish(1);
    const answer = [[task.taskId, 'completed', '北京的资料已经查好。']];
    assert.deepEqual(finishedAnswers(host), answer);
    classify.resolve(intent);

    assert.equal((await question).kind, intent === 'task' ? 'accepted' : 'handled');
    await tick();
    assert.deepEqual(finishedAnswers(host), answer);
    if (intent === 'task') {
      assert.deepEqual(host.requests[1].content, [{ type: 'text', text: input }]);
      assert.deepEqual(host.replies.map(({ output }) => output.fact), [{ type: 'receipt', queued: true }]);
    } else {
      assert.equal(host.requests.length, 1);
      assert.deepEqual(host.replies, [], 'the result takes the place of the stale local reply');
    }
  });
}

test('a task completion emits the formal answer once without interrupting in-flight chat', TIMEOUT, async t => {
  const host = await callHost(t);
  const task = await host.send('typed:search', '查一下北京的资料。');
  host.start(1, task);
  host.setClassifier(() => 'chat');
  const started = deferred();
  const chat = deferred();
  host.setResponder((_output, signal) => { started.resolve(signal); return chat.promise; });

  const chatCommand = host.send('speech:chat', '讲个笑话。');
  const signal = await started.promise;
  assert.equal(host.replies[0].output.taskId, task.taskId);
  assert.equal(signal.aborted, false);
  recordAnswer(host, 1, '北京的资料已经查好。');
  host.finish(1);
  assert.equal(signal.aborted, false);
  assert.deepEqual(finishedAnswers(host), [[task.taskId, 'completed', '北京的资料已经查好。']]);
  chat.resolve('迟到的闲聊');

  assert.equal((await chatCommand).kind, 'handled');
  await tick();
  assert.deepEqual(finishedAnswers(host), [[task.taskId, 'completed', '北京的资料已经查好。']]);
  assert.equal(host.requests.length, 1);
});

test('closing the call invalidates classifications still in flight', TIMEOUT, async t => {
  const host = await callHost(t);
  host.start(1);
  const started = deferred();
  const late = deferred();
  host.setClassifier((_input, signal) => {
    started.resolve(signal);
    return late.promise;
  });

  void host.send('typed:closing', '查完再看看日志。');
  const signal = await started.promise;
  host.close();
  assert.equal(signal?.aborted, true);
  late.resolve('task');
  await tick();
  assert.deepEqual(host.requests, []);
  assert.deepEqual(host.replies, []);
});
