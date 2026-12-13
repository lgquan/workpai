import assert from 'node:assert/strict';
import test from 'node:test';
import { cleanBusyContextText, loadBusyTaskContext } from '../lib/busy-context.js';

function outlineController(turnOutline) {
  return { projections: async () => ({ kind: 'sequenced', values: { turnOutline } }) };
}

test('busy context includes the current question and the last two earlier text exchanges', async () => {
  const backdrop = [
    { turn: 1, prompt: 'Beyond the limit', response: 'Old reply' },
    { turn: 2, prompt: '第一项', response: '第一个结论' },
    { turn: 3, prompt: '没做完', response: '' },
    { turn: 4, prompt: '第二项 ![截图](private.png)', response: '第二个结论 ' + '```sh private command' },
    { turn: 5, prompt: '正在做什么 <img src="private.png">', response: '' },
  ];
  const signal = new AbortController().signal;
  const projection = outlineController(backdrop);
  const context = await loadBusyTaskContext({
    async projections(request, lookupSignal) {
      assert.deepEqual(request, { sessionId: 'session-1' });
      assert.equal(lookupSignal.aborted, false);
      return projection.projections();
    },
  }, 'session-1', 5, signal);

  assert.deepEqual(context, {
    question: '正在做什么',
    recentTurns: [
      { user: '第一项', assistant: '第一个结论' },
      { user: '第二项', assistant: '第二个结论' },
    ],
  });
});

test('busy context falls back if host history is missing, invalid, stale or ended', async () => {
  const signal = new AbortController().signal;
  const read = controller => loadBusyTaskContext(controller, 'session-1', 2, signal);
  assert.equal(await read({}), undefined);
  assert.equal(await read(outlineController('invalid')), undefined);
  assert.equal(await read(outlineController([{ turn: 2, prompt: '内容错误', response: {} }])), undefined);
  assert.equal(await read(outlineController([{ turn: 3, prompt: '下一轮', response: '' }])), undefined);
  assert.equal(await read(outlineController([{ turn: 2, prompt: '已完成', response: '答案' }])), undefined);
  assert.equal(await read({ projections: async () => { throw new Error('Unavailable'); } }), undefined);
});

test('busy context resolves promptly when the caller cancels or the projection stops responding', { timeout: 1_000 }, async () => {
  let lookupSignal;
  const controller = {
    projections(_request, signal) {
      lookupSignal = signal;
      return new Promise(() => {});
    },
  };

  const lifetime = new AbortController();
  const pending = loadBusyTaskContext(controller, 'session-1', 2, lifetime.signal);
  lifetime.abort();
  assert.equal(await pending, undefined);
  assert.equal(lookupSignal.aborted, true);

  const anotherInput = new AbortController();
  assert.equal(await loadBusyTaskContext(controller, 'session-1', 2, anotherInput.signal), undefined);
  assert.equal(lookupSignal.aborted, true);
  assert.equal(anotherInput.signal.aborted, false);
});

test('busy context strips formatted code and avoids splitting a Unicode character at the limit', () => {
  assert.equal(cleanBusyContextText('说明 `secret` ~~~js private ~~~ <pre>private</pre> 完毕'), '说明 完毕');
  assert.equal(cleanBusyContextText('文字🙂后文', 3), '文字');
});
