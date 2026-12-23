import assert from 'node:assert/strict';
import test from 'node:test';
import { SessionId } from '@deepseek-ai/dsh-session';
import { createTestSession } from '../../../src/official/test/session-fixture.mjs';
import { apply, CallTurnTracker, ensureCallAgent } from '../lib/index.js';

async function callHost(t, initialSelection) {
  const hooks = new Map();
  const requests = [];
  const observations = [];
  const speech = [];
  const speechResets = [];
  let selection = initialSelection;
  let driver;
  let complete;
  let failure;
  const agent = {
    id: 'session-1',
    model: {
      current: () => selection,
      select() { assert.fail('voice plugin must not change the live session model'); },
    },
  };
  const dispose = await apply({
    on(name, handler) { hooks.set(name, handler); return () => hooks.delete(name); },
    agents: { get: () => agent },
    agentDefaultModel: { currentSelection() { assert.fail('a live session must keep its own model selection'); } },
    sessionController: {
      async prompt(request) {
        requests.push(request);
        if (failure) throw failure;
      },
    },
    screenVoice: {
      registerDriver(value) { driver = value; return () => {}; },
      completeTaskCommand(_sessionId, _callId, result) { complete(result); },
      appendTaskObservation(_id, observation) { observations.push(observation); },
      appendTaskSpeechText(voiceId, taskId, text) {
        speech.push({ voiceId, taskId, text });
      },
      resetTaskSpeech(voiceId, taskId) { speechResets.push({ voiceId, taskId }); },
      reportError() {},
    },
  }, { env: { WORKPAI_FFMPEG_PATH: 'unused-ffmpeg' } });
  t.after(dispose);
  const session = { id: 'voice-1', agentSessionId: agent.id };
  return {
    agent, hooks, requests, observations, speech, speechResets, session, driver,
    select(value) { selection = value; },
    failWith(error) { failure = error; },
    async send(type = 'send_task_message') {
      const done = new Promise((resolve) => { complete = resolve; });
      driver.event(session, {
        type: 'task.command',
        call: { id: 'command-1', command: { type, message: '你好', input: '你好' } },
      });
      return done;
    },
    claim(request, turn) {
      hooks.get('agent/inbox/claimed')({ agent, message: { source: { rpcId: request.requestId } }, turn });
    },
  };
}

test('voice follows Off, High, provider defaults and custom efforts across reopen', async (t) => {
  const host = await callHost(t, { provider: 'custom', model: 'high-only', reasoningEffort: 'high' });
  const selections = [
    { provider: 'custom', model: 'high-only', reasoningEffort: 'high' },
    { provider: 'custom', model: 'off-model', reasoningEffort: 'off' },
    { provider: 'new-api', model: 'without-reasoning-metadata' },
    { provider: 'new-api', model: 'custom-effort', reasoningEffort: 'provider-special' },
  ];
  for (const [index, selection] of selections.entries()) {
    host.select(selection);
    host.driver.opened(host.session);
    const admitted = await host.send('route_transcription');
    const request = host.requests.at(-1);
    assert.deepEqual(admitted, { kind: 'accepted', taskId: request.requestId });
    assert.deepEqual(request, {
      requestId: request.requestId,
      sessionId: 'session-1', mode: 'queue', content: [{ type: 'text', text: '你好' }],
    });
    // Voice bridge must preserve the model selected in the hosted session.
    const changed = { provider: 'switched', model: 'other', reasoningEffort: 'high' };
    host.select(changed);
    host.claim(request, index + 1);
    assert.equal(host.hooks.has('system-prompt/assemble'), false);
    const stream = host.hooks.get('llm/stream')({ sessionId: 'session-1' }, async function* () {
      yield { type: 'text-delta', text: '听到了。' };
    });
    for await (const _chunk of stream) { /* consume */ }
    host.hooks.get('session/event')(host.agent, { type: 'assistant/message', data: {
      turn: index + 1, step: 1, message: { content: [{ type: 'text', text: '最终结果。' }] },
    } });
    host.hooks.get('session/event')({ id: 'session-1' }, { type: 'turn/end', data: { turn: index + 1 } });
    assert.equal(host.observations.at(-1).voiceMessage.text, '最终结果。');
    host.driver.closed(host.session);
    host.driver.opened(host.session);
    assert.strictEqual(host.agent.model.current(), changed);
    host.driver.closed(host.session);
  }
});

test('only tool-free Agent streams feed narration before the final answer is confirmed', async (t) => {
  const host = await callHost(t, { provider: 'custom', model: 'plain-model' });
  host.driver.opened(host.session);
  const { taskId } = await host.send('route_transcription');
  host.claim(host.requests[0], 1);
  const signal = new AbortController().signal;
  const stream = (options, source) => host.hooks.get('llm/stream')({ sessionId: 'session-1', signal, ...options }, source);
  const sessionEvent = host.hooks.get('session/event');
  const assistant = (step, text, extra = []) => sessionEvent(host.agent, { type: 'assistant/message', data: {
    turn: 1, step, message: { id: 'assistant-' + step, content: [{ type: 'text', text }, ...extra] },
  } });

  for await (const _ of stream({ toolHistory: { tools: [], updates: [{ additions: [{ name: 'search' }] }] } }, async function* () {
    yield { type: 'text-delta', index: 0, text: '我先查一下。' };
    yield { type: 'tool-call-delta', index: 1, name: 'search' };
    yield { type: 'finish', reason: { kind: 'tool-calls' } };
  })) {}
  assistant(1, '我先查一下。', [{ type: 'tool-call' }]);
  assert.deepEqual(host.speech, []);

  for await (const _ of stream({ toolHistory: { tools: [], updates: [] } }, async function* () {
    yield { type: 'text-delta', index: 0, text: '查到了。' };
    assert.deepEqual(host.speech, [{ voiceId: host.session.id, taskId, text: '查到了。' }]);
    yield { type: 'text-delta', index: 0, text: ' 这段稍后补齐' };
    yield { type: 'finish', reason: { kind: 'stop' } };
  })) {}
  const final = '查到了。 这段稍后补齐\n' + String.fromCharCode(96).repeat(3) + 'js\nconst result = 1;';
  assistant(2, final);
  host.hooks.get('agent/turn-stopping')({ agent: host.agent, turn: 1, signal });
  host.hooks.get('agent/turn-stopping')({ agent: host.agent, turn: 1, signal });
  assert.deepEqual(host.speech.map(({ text }) => text), ['查到了。', final.slice('查到了。'.length)]);
  sessionEvent(host.agent, { type: 'turn/end', data: { turn: 1 } });
  assert.equal(host.observations.at(-1).voiceMessage.text, final);
});

test('a failed tool-free Agent attempt clears partial narration before the confirmed reply', async (t) => {
  const host = await callHost(t, { provider: 'custom', model: 'plain-model' });
  host.driver.opened(host.session);
  const { taskId } = await host.send('route_transcription');
  host.claim(host.requests[0], 1);
  const signal = new AbortController().signal;
  const options = { sessionId: 'session-1', signal, toolHistory: { tools: [], updates: [] } };
  for await (const _ of host.hooks.get('llm/stream')(options, async function* () {
    yield { type: 'text-delta', index: 0, text: '[giggles]这段随后失败了。' };
    yield { type: 'finish', reason: { kind: 'error' } };
  })) {}
  assert.deepEqual(host.speechResets, [{ voiceId: host.session.id, taskId }]);
  host.hooks.get('session/event')(host.agent, { type: 'assistant/message', data: {
    turn: 1, step: 1, message: { id: 'final', content: [{ type: 'text', text: '确认为这一句。' }] },
  } });
  host.hooks.get('agent/turn-stopping')({ agent: host.agent, turn: 1, signal });
  assert.deepEqual(host.speech.map(({ text }) => text), ['[giggles]这段随后失败了。', '确认为这一句。']);
  host.hooks.get('session/event')(host.agent, { type: 'turn/end', data: { turn: 1 } });
  assert.equal(host.observations.at(-1).voiceMessage.text, '确认为这一句。');
});

test('Agent output keeps split native speech tags in session history and passes them to narration', async t => {
  const host = await callHost(t, { provider: 'custom', model: 'plain-model' });
  host.driver.opened(host.session);
  const { taskId } = await host.send('route_transcription');
  host.claim(host.requests[0], 1);
  const signal = new AbortController().signal;
  const options = { sessionId: 'session-1', signal, toolHistory: { tools: [], updates: [] } };
  const taggedSecondSentence = '[giggles][very slowly]后面这句[sighing]用很慢的语速。';
  const original = '[giggles]这个冷笑话有点意思。' + taggedSecondSentence;
  const rawBlock = Object.freeze({ type: 'text', text: original });
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: '内部分析' },
    { type: 'block-start', index: 1, blockType: 'text' },
    { type: 'text-delta', index: 1, text: '[gi' },
    { type: 'text-delta', index: 1, text: 'ggles]这个冷笑话有点意思。' },
    { type: 'text-delta', index: 1, text: '[giggles][very slowly]后面这句[si' },
    { type: 'text-delta', index: 1, text: 'ghing]用很慢的语速。' },
    { type: 'block-end', index: 1, block: rawBlock },
    { type: 'finish', reason: { kind: 'stop' } },
  ];
  const received = [];
  const stream = host.hooks.get('llm/stream');
  for await (const chunk of stream(options, async function* () { yield* chunks; })) received.push(chunk);
  assert.deepEqual(received, chunks);
  const block = received.find(chunk => chunk.type === 'block-end').block;
  assert.equal(block.text, original);
  assert.deepEqual(host.speech, [
    { voiceId: host.session.id, taskId, text: '[giggles]这个冷笑话有点意思。' },
    { voiceId: host.session.id, taskId, text: taggedSecondSentence },
  ]);
  const event = host.hooks.get('session/event');
  const session = createTestSession(SessionId(host.agent.id));
  const committed = session.append('assistant/message', {
    turn: 1, step: 1,
    message: { id: 'assistant-1', role: 'assistant', source: { kind: 'model', ...host.agent.model.current() }, content: [block] },
  }, { surfaceOp: 'append' });
  assert.equal(session.deriveMessages().at(-1).content[0].text, original);
  event(session, committed);
  host.hooks.get('agent/turn-stopping')({ agent: host.agent, turn: 1, signal });
  event(host.agent, { type: 'turn/end', data: { turn: 1 } });
  assert.deepEqual(host.speechResets, []);
  assert.equal(host.speech.length, 2);
  assert.deepEqual(host.observations.at(-1).voiceMessage, { id: taskId, text: original });

  const ordinary = [];
  for await (const chunk of stream(options, async function* () { yield* chunks; })) ordinary.push(chunk);
  assert.deepEqual(ordinary, chunks);
});

test('a tool-capable Agent narration uses speech tags from the confirmed final step only', async t => {
  const host = await callHost(t, { provider: 'custom', model: 'plain-model' });
  host.driver.opened(host.session);
  const { taskId } = await host.send('route_transcription');
  host.claim(host.requests[0], 1);
  const signal = new AbortController().signal;
  const options = { sessionId: 'session-1', signal, tools: [{ name: 'search' }] };
  const event = host.hooks.get('session/event');
  const observeStep = async (step, text, endReason, extra = []) => {
    const chunks = [];
    for await (const chunk of host.hooks.get('llm/stream')(options, async function* () {
      yield { type: 'block-end', index: 0, block: { type: 'text', text } };
      yield { type: 'finish', reason: { kind: endReason } };
    })) chunks.push(chunk);
    const [block] = chunks;
    event(host.agent, { type: 'assistant/message', data: { turn: 1, step, message: { content: [block.block, ...extra] } } });
    return block.block.text;
  };
  assert.equal(await observeStep(1, '[excited]我搜一下。', 'tool-calls', [{ type: 'tool-call' }]), '[excited]我搜一下。');
  assert.equal(await observeStep(2, '[serious]记得保存。', 'stop'), '[serious]记得保存。');
  assert.deepEqual(host.speech, []);
  host.hooks.get('agent/turn-stopping')({ agent: host.agent, turn: 1, signal });
  event(host.agent, { type: 'turn/end', data: { turn: 1 } });
  assert.deepEqual(host.speech, [{ voiceId: host.session.id, taskId, text: '[serious]记得保存。' }]);
  assert.deepEqual(host.observations.at(-1).voiceMessage, { id: taskId, text: '[serious]记得保存。' });
});

test('failed and discarded submissions do not produce a result to summarize', async (t) => {
  const host = await callHost(t, { provider: 'custom', model: 'plain-model' });
  host.driver.opened(host.session);
  host.failWith(new Error('provider unavailable'));
  assert.deepEqual(await host.send(), {
    kind: 'rejected', code: 'backend_unavailable', message: 'provider unavailable',
  });
  host.claim(host.requests.at(-1), 1);
  assert.equal(host.observations.at(-1).status, 'failed');
  host.failWith(null);
  assert.equal((await host.send()).kind, 'accepted');
  const request = host.requests.at(-1);
  host.hooks.get('agent/inbox/discarded')({ message: { source: { rpcId: request.requestId } } });
  host.claim(request, 2);
  assert.equal(host.observations.at(-1).status, 'interrupted');
  assert.equal(host.observations.some(event => event.voiceMessage), false);
});

test('tracker cleanup and session matching do not access model controls', () => {
  const tracker = new CallTurnTracker();
  const agent = { id: 'session-1', get model() { assert.fail('tracker must not read model state'); } };
  tracker.mark('request-1', agent.id);
  assert.equal(tracker.claim({ id: 'other' }, { source: { rpcId: 'request-1' } }, 1), false);
  assert.equal(tracker.claim(agent, { source: { rpcId: 'request-1' } }, 1), true);
  assert.equal(tracker.finish(agent, 0), false);
  assert.equal(tracker.isActive(agent.id), true);
  tracker.dispose(agent);
  assert.equal(tracker.isActive(agent.id), false);
  tracker.mark('request-2', agent.id);
  tracker.claim(agent, { source: { rpcId: 'request-2' } }, 2);
  tracker.mark('request-3', agent.id);
  tracker.clear();
  assert.equal(tracker.isActive(agent.id), false);
  assert.equal(tracker.pending.size, 0);
});

test('cold sessions preserve saved selection and only read the host default for an unconfigured session', async () => {
  const cases = [
    { pending: { provider: 'custom', model: 'new', reasoningEffort: 'off' }, lastUsed: { provider: 'old', model: 'old' } },
    { lastUsed: { provider: 'custom', model: 'saved', reasoningEffort: 'high' } },
    { lastUsed: { provider: 'custom', model: 'default-effort' } },
    {},
  ];
  for (const state of cases) {
    let agent;
    let defaultReads = 0;
    const fallback = { provider: 'fallback', model: 'default' };
    const agentDefaultModel = { currentSelection() { defaultReads += 1; return fallback; } };
    const expected = state.pending ?? state.lastUsed ?? fallback;
    const controller = {
      async projections() { return { values: { modelSelection: state } }; },
      async selectModel(request) {
        assert.deepEqual(request, { sessionId: 'session-1', ...expected });
        agent = { id: 'session-1' };
      },
    };
    assert.equal(await ensureCallAgent({ get: () => agent }, controller, 'session-1', undefined, agentDefaultModel), agent);
    assert.equal(defaultReads, state.pending || state.lastUsed ? 0 : 1);
  }
});
