import assert from 'node:assert/strict';
import test from 'node:test';

import { classifyDecisionModel } from '../lib/decision-model.js';

const BEIJING_WS_URL = 'wss://test-workspace.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime';
const SINGAPORE_WS_URL = 'wss://test-workspace.ap-southeast-1.maas.aliyuncs.com/api-ws/v1/realtime';
const API_KEY = 'test-key';
const INPUT = { text: '查到哪了？', task: { detail: '正在查询资料' }, hasChatHistory: false };
const LABELS = ['status', 'task', 'chat', 'clarify', 'current-task'];
const HIGH_MARGIN = { status: 0.85, task: 0.0625, chat: 0.0375, clarify: 0.0375, 'current-task': 0.0125 };

function answer(choice = 'status', probabilities = HIGH_MARGIN) {
  return Response.json({ answers: { intent: { type: 'choice', choice, probabilities } } });
}

test('posts the five labels and current task context to the official model endpoint', async () => {
  const earlierStatus = { intent: 'status', user: '等多久', assistant: '还在处理' };
  const previousChat = { intent: 'chat', user: '等的时候讲个笑话', assistant: '有个程序员走进一家咖啡店' };
  const earlierReceipt = { intent: 'task', user: '查完帮我看更新日志', assistant: '已排队' };
  const previousClarification = { intent: 'clarify', user: '也看一下另一个的日志', assistant: '是哪个项目的日志？' };
  const interactions = [
    ...Array.from({ length: 10 }, (_, index) => ({ ...earlierStatus, user: `问进度 ${index}` })),
    earlierReceipt, previousChat, previousClarification,
  ];
  const previousFormal = { user: '什么是语音预录', assistant: '开口前保留一段音频' };
  const input = {
    ...INPUT,
    task: { ...INPUT.task, question: '排查断线' },
    hasChatHistory: true,
    interactions,
    recentTurns: [previousFormal],
  };
  const result = await classifyDecisionModel(BEIJING_WS_URL + '?model=qwen-audio-3.1-realtime-flash', API_KEY, input, undefined, async (url, request) => {
    assert.equal(String(url), 'https://test-workspace.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/systemone');
    assert.equal(request.method, 'POST');
    assert.equal(request.redirect, 'error');
    const headers = new Headers(request.headers);
    assert.equal(headers.get('authorization'), 'Bearer ' + API_KEY);
    assert.equal(headers.get('content-type'), 'application/json');
    const body = JSON.parse(request.body);
    assert.equal(body.model, 'decision-model');
    assert.deepEqual(body.state, {
      text: input.text, task: input.task, hasChatHistory: true,
      conversation: interactions.slice(1), recentTurns: [previousFormal],
    });
    assert.equal(body.questions.intent.type, 'choice');
    assert.deepEqual(Object.keys(body.questions.intent.criteria), LABELS);
    return answer();
  });
  assert.equal(result, 'status');
});

test('uses the configured Singapore workspace, omitting optional context if absent', async () => {
  const result = await classifyDecisionModel(SINGAPORE_WS_URL, API_KEY, INPUT, undefined, async (url, request) => {
    assert.equal(String(url), 'https://test-workspace.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/systemone');
    assert.deepEqual(JSON.parse(request.body).state, INPUT);
    return answer();
  });
  assert.equal(result, 'status');
});

test('project voice distinguishes explicit speech and task stops and keeps low-confidence control requests in clarification', async () => {
  const probabilities = { status: 0, task: 0, chat: 0, clarify: 0.04, 'current-task': 0.01, 'stop-speech': 0.05, 'stop-task': 0.9 };
  const classify = scores => classifyDecisionModel(BEIJING_WS_URL, API_KEY, { ...INPUT, project: true }, undefined, async (_url, request) => {
    const { questions, state } = JSON.parse(request.body);
    assert.deepEqual(Object.keys(questions.intent.criteria), [...LABELS, 'stop-speech', 'stop-task']);
    assert.deepEqual(state, INPUT);
    return answer('stop-task', scores);
  });
  assert.equal(await classify(probabilities), 'stop-task');
  assert.equal(await classify({ ...probabilities, 'stop-task': 0.5, 'stop-speech': 0.45 }), 'clarify');
});

test('rejects nonofficial addresses and an already-cancelled input before sending credentials', async () => {
  let attempted = 0;
  const request = async () => { attempted++; return answer(); };
  for (const url of [
    'wss://example.com/api-ws/v1/realtime',
    'wss://test-workspace.cn-beijing.maas.aliyuncs.com.example.com/api-ws/v1/realtime',
    'wss://test-workspace.cn-beijing.maas.aliyuncs.com/wrong-path',
    'https://test-workspace.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime',
  ]) {
    assert.equal(await classifyDecisionModel(url, API_KEY, INPUT, undefined, request), undefined);
  }
  assert.equal(await classifyDecisionModel(BEIJING_WS_URL, API_KEY, INPUT, AbortSignal.abort(), request), undefined);
  assert.equal(attempted, 0);
});

test('uses a 25 point margin and accepts a margin of exactly 25 points', async () => {
  const classify = probabilities => classifyDecisionModel(BEIJING_WS_URL, API_KEY, INPUT, undefined, async () => answer('status', probabilities));
  assert.equal(await classify({ status: 0.49, task: 0.25, chat: 0.1, clarify: 0.1, 'current-task': 0.06 }), 'clarify');
  assert.equal(await classify({ status: 0.5, task: 0.25, chat: 0.125, clarify: 0.0625, 'current-task': 0.0625 }), 'status');
  assert.equal(await classify({ status: 0.4, task: 0.4, chat: 0.125, clarify: 0.0625, 'current-task': 0.0125 }), 'clarify');
});

test('returns no label for transport failures or malformed intent results', async () => {
  const responses = [
    () => new Response('Unauthorized', { status: 401 }),
    () => new Response('bad json'),
    () => Response.json({ answers: { intent: { type: 'choice', choice: 'task' } } }),
    () => answer('status', { ...HIGH_MARGIN, chat: '0.0375' }),
    () => answer('status', { ...HIGH_MARGIN, status: 0.95 }),
    () => answer('task'),
    () => answer('agent'),
    () => { throw new Error('network failure'); },
  ];
  for (const request of responses) {
    assert.equal(await classifyDecisionModel(BEIJING_WS_URL, API_KEY, INPUT, undefined, request), undefined);
  }
});

function waitForCancellation(signal) {
  return new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

test('sets a deadline and forwards caller cancellation to the active request', async () => {
  let timedOutSignal;
  const timedOut = await classifyDecisionModel(BEIJING_WS_URL, API_KEY, INPUT, undefined, (_, request) => {
    timedOutSignal = request.signal;
    return waitForCancellation(timedOutSignal);
  }, 20);
  assert.equal(timedOut, undefined);
  assert.equal(timedOutSignal.aborted, true);

  const caller = new AbortController();
  let cancelledSignal;
  const cancelled = classifyDecisionModel(BEIJING_WS_URL, API_KEY, INPUT, caller.signal, (_, request) => {
    cancelledSignal = request.signal;
    return waitForCancellation(cancelledSignal);
  });
  caller.abort();
  assert.equal(await cancelled, undefined);
  assert.equal(cancelledSignal.aborted, true);
});
