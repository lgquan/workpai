import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { openMarinaControl } from './marina-control.mjs';
import { createMarinaQueue } from './marina-queue.mjs';
import { sameVisibleContent } from './marina-desktop-frames.mjs';

const decisionModel = 'configured:' + 'b'.repeat(64);
const add = (quote, kind = 'navigate', requires = []) => ({ op: 'add', kind, requires, quote, task: quote });
const click = {
  kind: 'click', effect: 'navigate', control: 'c1', points: [], dx: 0, dy: 0,
  previous: 'none', evidence: '可见入口', retain: '', pending: '', value: '', expect: '面板出现',
};
function done(value, previous = 'none') {
  return { ...click, kind: 'done', effect: 'read', value, previous, evidence: value, control: '', expect: '' };
}

async function until(predicate, attempts = 200) {
  for (let i = 0; i < attempts; i++) {
    if (predicate()) return;
    await wait(5);
  }
  assert.fail('Desktop control did not reach expected state');
}

function fixture(t, options = {}) {
  const events = [], inputs = [], traces = [], requests = [], words = [];
  let controls = [{ id: 'c1', role: 'Button', name: '入口' }];
  let hooks, serial = 0;
  const abort = new AbortController();
  const client = openMarinaControl({
    signal: abort.signal, valid: () => true, emit: event => events.push(event),
    trace: (key, value) => traces.push({ key, value }),
    createQueue: args => createMarinaQueue({ ...args, debounceMs: 0 }),
    review: !!options.verify,
    featureSet: options.featureSet,
    models: {
      decisionModel,
      fastNavigation: options.fastNavigation,
      quotaDelay: options.quotaDelay,
      supportsDeliberation: options.supportsDeliberation ?? false,
      verify: options.verify,
      auditAction: options.auditAction,
      propose({ messages, schema }) {
        if (schema.properties.verdict) {
          const input = JSON.parse(messages[1].content);
          return options.verdict?.(input) ?? { verdict: 'clear' };
        }
        const input = JSON.parse(messages[1].content).未处理原话;
        words.push(input);
        return options.propose?.(input, schema) ?? { changes: options.changes?.(input) ?? [add(input)] };
      },
      decide(args) {
        requests.push(args);
        return options.decide(args, requests.length);
      },
    },
    createDesktop(settings) {
      hooks = settings;
      return {
        pause() {}, resume() {}, close() {},
        cursor: options.cursor,
        current: options.current ?? (id => id === serial),
        watch: options.watch,
        hasApplicationWindow: options.hasApplicationWindow,
        sample: options.sample ?? (() => ({ foreground: 'new frame' })),
        inspect() {
          const frame = { id: ++serial, width: 100, height: 100, bounds: { x: 0, y: 0, width: 100, height: 100 } };
          return { frame, controls, title: '窗口', ...options.view?.(inputs.length, frame) };
        },
        async execute(action, id, signal, before, dispatch) {
          before();
          dispatch();
          inputs.push(action);
          controls = [{ id: 'c1', role: 'Text', name: '面板' }];
          return options.after?.(signal) ?? { status: 'dispatched', changed: true };
        },
      };
    },
  });
  t.after(() => abort.abort());
  const answers = () => events.filter(event => event.type === 'output_text.done').map(event => event.text);
  return { client, abort, hooks, answers, words, inputs, traces, requests, events };
}

function page(number) {
  return { controls: [
    { id: 'c1', role: 'Button', name: '下一步' },
    { id: 'c2', role: 'Text', name: '进度 ' + number },
  ] };
}

test('two readings follow fact dependencies across windows while only the method reaches a new task', async t => {
  const facts = [
    { subject: 'first', field: 'Label', value: 'Apple', control: 'c2' },
    { subject: 'first', field: 'Number', value: 'R789', control: 'c3' },
  ];
  const replies = [click, done('finished', 'applied'), done('read'), click, done('new', 'applied')];
  const lab = fixture(t, {
    featureSet: 'board,experience,graph',
    changes: input => input === 'open,read' ? [add('open'), add('read', 'screen', ['fact:G1'])] : [add(input)],
    view(_, frame) {
      const first = frame.id <= 2;
      const title = first ? 'A' : frame.id === 3 ? 'B' : 'C';
      const expansion = [2, 5].includes(frame.id) ? 'Expanded' : 'Collapsed';
      const controls = [{ id: 'c1', role: 'Button', name: title, expansion }];
      if (first) {
        for (const { control, field, value } of facts) controls.push({ id: control, role: 'Edit', name: field, value });
      }
      return { title, document: title, frame: { ...frame, foreground: title }, controls, uia: { status: 'available' } };
    },
    decide: (_, i) => ({ ...replies[i - 1], facts: i === 2 ? facts : [] }),
  });
  lab.client.text('open,read');
  await until(() => lab.answers().length);
  assert.deepEqual(lab.answers(), ['read']);
  assert.deepEqual(lab.requests[2].context.blackboard.facts.map(fact => fact.value), ['R789', 'Apple']);
  assert.equal(lab.requests[2].context.experience, undefined);
  lab.client.text('again');
  await until(() => lab.answers().length === 2);
  assert.equal(lab.requests[3].context.experience.from, 'Collapsed');
  assert.equal(lab.requests[3].context.blackboard, undefined);
  assert.deepEqual(lab.traces.filter(row => row.key === 'experience').map(row => row.value.status),
    ['learned', 'suggested', 'adopted', 'learned']);
});

const follow = name => ({
  kind: 'click', effect: 'navigate', expect: name + '展开',
  after: { property: 'expansion', equals: 'Expanded' },
  target: { role: 'Button', name, context: '菜单' },
  before: { property: 'expansion', equals: 'Collapsed' },
});

function panels(count, frame) {
  const identities = {};
  const controls = ['甲', '乙', '丙'].map((name, i) => {
    const id = 'c' + (i + 1 + count);
    identities[id] = { key: 'secret-' + i, path: '/private' };
    return { id, role: 'Button', name, context: '菜单', x: 10, y: 30 * i, width: 30, height: 20,
      expansion: i < count ? 'Expanded' : 'Collapsed', patterns: [i < count ? 'collapse' : 'expand'] };
  });
  return { frame: { focus: 'app', ...frame, foreground: 'app', at: 100 + count }, controls, document: 'private', identities,
    uia: { status: 'available', truncated: false } };
}

test('short picks are local to one observation, with no private IDs or unfinished actions', async t => {
  for (const reply of [{ pick: 'n1' }, { pick: null }, { pick: 'n4' }, { pick: 'n1', extra: 1 }]) {
    const lab = fixture(t, {
      featureSet: 'compact,native,adaptive', view: panels,
      decide({ context, schema }, i) {
        if (i === 1) {
          assert.ok(schema.properties.pick);
          assert.doesNotMatch(JSON.stringify(context), /secret-|private|controlId|c1/u);
          return reply;
        }
        return context.receipt ? done('已展开', 'applied') : done('重新查看');
      },
    });
    lab.client.text('展开甲');
    await until(() => lab.answers().length);
    assert.equal(lab.hooks.adaptive, true);
    assert.deepEqual(lab.inputs, reply.pick === 'n1' && !reply.extra ?
      [{ kind: 'click', controlId: 'c1', native: 'expand' }] : []);
    lab.client.close();
  }
});

test('a committed semantic pick can start before the suffix arrives, then rebind both clicks', async t => {
  const remaining = Promise.withResolvers();
  const lab = fixture(t, {
    fastNavigation: true, view: panels,
    propose(input, schema) {
      assert.ok(schema.properties.pick);
      return { changes: [add(input)], pick: 'n1' };
    },
    decide({ context, schema }) {
      if (context.first) {
        assert.equal(context.first, 'n1');
        assert.deepEqual(schema.properties.next.items.enum, ['n2', 'n3']);
        return remaining.promise;
      }
      assert.equal(context.receipt.step, 3);
      assert.equal(schema.properties.next, undefined);
      return { ...done('完成', 'applied'), facts: [] };
    },
  });
  lab.client.text('用鼠标依次展开甲、乙、丙');
  await until(() => lab.inputs.length);
  assert.equal(lab.inputs.length, 1);
  assert.equal(lab.inputs[0].native, undefined);
  remaining.resolve({ next: ['n2', 'n3'] });
  await until(() => lab.answers().length);
  assert.deepEqual(lab.inputs.map(item => item.controlId), ['c1', 'c3', 'c5']);
  assert.equal(lab.requests.length, 2);
});

test('interrupted or invalid continuations preserve only one real prefix receipt', async t => {
  for (const value of [null, ['n1'], ['n2', 'n2'], ['n2', 'n3', 'n4']]) {
    const lab = fixture(t, {
      featureSet: 'compact,three', view: panels,
      decide({ context, schema }) {
        if (schema.properties.pick) return { pick: 'n1' };
        if (context.first) {
          if (!value) throw Object.assign(new Error('stream ended'), { code: 'REOBSERVE_DECISION' });
          return { next: value };
        }
        assert.equal(context.receipt.step, 1);
        return { ...done('完成', 'applied'), next: [] };
      },
    });
    lab.client.text('逐一展开甲、乙、丙');
    await until(() => lab.answers().length);
    assert.equal(lab.inputs.length, 1);
    lab.client.close();
  }
});

test('a fused reference never survives a bad patch, lost screen or a changed utterance', async t => {
  for (const reason of ['patch', 'screen', 'rewrite']) {
    const pending = Promise.withResolvers();
    const lab = fixture(t, {
      featureSet: 'fused', view: panels,
      current: () => reason !== 'screen' || !lab.words.length,
      propose(input, schema) {
        if (lab.words.length === 1 && schema.properties.pick) return pending.promise;
        return { changes: [add(input)] };
      },
      decide: () => done('重新查看'),
    });
    const speech = { id: 'a', revision: 1, text: '展开甲' };
    lab.client.transcript(speech);
    await until(() => lab.words.length);
    if (reason === 'rewrite') lab.client.transcript({ ...speech, revision: 2, text: '展开乙', final: true });
    pending.resolve({ changes: [add(reason === 'patch' ? '错误' : speech.text)], pick: 'n1' });
    await until(() => lab.requests.length);
    assert.deepEqual(lab.inputs, []);
    lab.client.close();
  }
});

test('the normal controller uses direct UIA, and reports a separate current system pointer', async t => {
  const lab = fixture(t, {
    view: panels, cursor: () => ({ x: 91, y: 95 }),
    decide({ context }, i) {
      assert.deepEqual(context.scene.systemPointer, { x: 91, y: 95, unit: 'pixel' });
      return { ...(i === 1 ? click : done('已展开', 'applied')), native: '', facts: [] };
    },
  });
  assert.equal(lab.hooks.nativeControls, true);
  lab.client.text('展开甲');
  await until(() => lab.answers().length);
  assert.deepEqual(lab.inputs, [{ kind: 'click', controlId: 'c1', native: 'expand' }]);
});

test('user input cancels a stale proposal, then observes anew without a manual resume', async t => {
  const late = Promise.withResolvers();
  const lab = fixture(t, {
    decide: (_, i) => i === 1 ? late.promise : done('已由用户打开'),
  });
  lab.client.text('打开面板');
  await until(() => lab.requests.length);
  lab.hooks.onYield(true, 'activity');
  assert.equal(lab.events.at(-1).activity, 'interacting');
  assert.ok(lab.requests[0].signal.aborted);
  late.resolve(click);
  await until(() => lab.traces.some(row => row.key === 'resolution'));
  assert.equal(lab.requests.length, 1);
  lab.hooks.onYield(false, 'activity');
  await until(() => lab.answers().length);
  assert.notEqual(lab.requests[0].context.scene.id, lab.requests[1].context.scene.id);
  assert.deepEqual(lab.inputs, []);
  assert.ok(!lab.events.some(event => event.mode === 'paused'));
});

test('a late end of user activity cannot override explicit pause or Esc', async t => {
  const lab = fixture(t);
  lab.hooks.onYield(true, 'shortcut');
  lab.client.pause();
  lab.hooks.onYield(false, 'activity');
  assert.equal(lab.events.at(-1).mode, 'paused');
  assert.equal(lab.events.at(-1).activity, undefined);
  lab.client.resume();
  lab.hooks.onYield(true, 'activity');
  lab.hooks.onTakeover('escape');
  lab.hooks.onYield(false, 'activity');
  assert.equal(lab.events.at(-1).type, 'stopped');
});

test('predicted clicks rebind each target and precondition after controls renumber, then read the result', async t => {
  const lab = fixture(t, {
    featureSet: 'three,board,native,graph',
    view(count, frame) {
      const view = panels(count, frame);
      if (count) {
        view.focus = view.controls[count - 1];
        view.focus.focused = true;
        view.frame.focus = 'button-' + count;
      }
      return view;
    },
    decide({ context, schema }, index) {
      assert.doesNotMatch(JSON.stringify(context), /secret-|private/u);
      assert.equal(schema.properties.native, undefined);
      if (index === 1) {
        assert.equal(schema.properties.next.maxItems, 2);
        return { ...click, next: [follow('乙'), follow('丙')], facts: [] };
      }
      return { ...done('三项展开', 'applied'), facts: [], next: [] };
    },
  });
  lab.client.text('用鼠标逐一展开三个菜单');
  await until(() => lab.answers().length);
  assert.deepEqual(lab.inputs.map(item => item.controlId), ['c1', 'c3', 'c5']);
  assert.deepEqual(lab.inputs.slice(1).map(item => item.preconditions.map(row => row.controlId)),
    [['c2'], ['c3', 'c4']]);
  assert.equal(lab.requests.length, 2);
  assert.equal(lab.requests[1].context.receipt.step, 3);
  assert.deepEqual(lab.requests[1].context.recent.map(item => item.action.name), ['甲', '乙']);
  const rows = lab.traces.filter(row => row.key === 'dispatch').map(row => row.value);
  assert.equal(new Set(rows.map(row => row.proposalId)).size, 3);
  assert.ok(rows.slice(1).every(row => row.parentProposalId === rows[0].proposalId));
});

test('a fresh decision can restore a verified navigation that reverted during the next movement', async t => {
  for (const change of ['reverted', 'replaced', 'document', 'ambiguous']) {
    let attempts = 0;
    const lab = fixture(t, {
      featureSet: 'two',
      view(count, frame) {
        const view = panels(count >= 2 ? count - 2 : count, frame);
        if (count === 2) {
          if (change === 'replaced') view.identities.c1.key = 'new-object';
          if (change === 'document') view.document = 'other';
          if (change === 'ambiguous') view.uia.truncated = true;
        }
        return view;
      },
      after() {
        if (++attempts === 2) return { status: 'rejected' };
        return { status: 'dispatched', changed: true };
      },
      decide({ schema }, i) {
        if (i === 1) return { ...click, next: [follow('乙')] };
        if (i === 2) return { ...click, previous: 'absent', evidence: '甲已重新折叠', prerequisite: 'independent' };
        const reply = { ...done('请确认', 'unclear'), kind: 'ask' };
        if (schema.properties.next) reply.next = [];
        return reply;
      },
    });
    lab.client.text('逐一展开菜单');
    await until(() => lab.answers().length);
    const restored = change === 'reverted';
    assert.deepEqual(lab.inputs.map(item => item.controlId), restored ? ['c1', 'c3', 'c1'] : ['c1', 'c3'], change);
    assert.equal(lab.traces.some(row => row.key === 'blocked' && row.value.reason === 'unconfirmed-repeat'), !restored);
    lab.client.close();
  }
});

test('focus jumping to an unrelated editor or a new caret invalidates a prediction in the same window', async t => {
  for (const change of ['uia', 'caret', 'native']) {
    const lab = fixture(t, {
      featureSet: 'two',
      view(count, frame) {
        const view = panels(count, frame);
        const editor = { id: 'c9', role: 'Edit', name: '查找', selection: '', selectionStart: 0 };
        view.controls.push(editor);
        view.identities.c9 = { key: 'search', path: '/private' };
        view.frame.focus = count && change === 'native' ? '22' : '11';
        if (count && change === 'uia') {
          editor.focused = true;
          view.focus = editor;
        }
        if (count && change === 'caret') view.frame.caret = '11/7/18/7/22';
        return view;
      },
      decide: (_, i) => i === 1 ? { ...click, next: [follow('乙')] }
        : { ...done('请确认', 'unclear'), kind: 'ask', next: [] },
    });
    lab.client.text('逐一展开菜单');
    await until(() => lab.answers().length);
    assert.equal(lab.inputs.length, 1, change);
    assert.ok(lab.traces.some(row => row.key === 'prediction' && row.value.reason === 'focus'));
    lab.client.close();
  }
});

test('a native sequence stays on its chosen lane, revoking the suffix if the original prefix folds back', async t => {
  for (const reset of [true, false]) {
    const lab = fixture(t, {
      featureSet: 'native,three',
      view(count, frame) {
        const view = panels(count, frame);
        if (count === 2 && reset) view.controls[0].expansion = 'Collapsed';
        return view;
      },
      decide(_, i) {
        if (i === 1) return { ...click, native: 'expand', next: [follow('乙'), follow('丙')] };
        const reply = reset ? { ...done('状态变化', 'unclear'), kind: 'ask' } : done('已展开', 'applied');
        return { ...reply, native: '', next: [] };
      },
    });
    lab.client.text('逐一展开三个菜单');
    await until(() => lab.answers().length);
    assert.deepEqual(lab.inputs.map(item => item.native), Array(reset ? 2 : 3).fill('expand'));
    assert.equal(lab.requests.length, 2);
    lab.client.close();
  }
});

test('takeover before the first receipt cancels a real prediction even if the late receipt says dispatched', async t => {
  const late = Promise.withResolvers();
  const lab = fixture(t, {
    featureSet: 'three', view: panels, after: () => late.promise,
    decide: (_, i) => i === 1 ? { ...click, next: [follow('乙'), follow('丙')] }
      : { ...done('请确认', 'unclear'), kind: 'ask', next: [] },
  });
  lab.client.text('展开菜单');
  await until(() => lab.inputs.length);
  lab.hooks.onTakeover('takeover');
  late.resolve({ status: 'dispatched' });
  lab.client.resume();
  await until(() => lab.answers().length);
  assert.equal(lab.inputs.length, 1);
  assert.equal(lab.requests[1].context.receipt.status, 'dispatched');
  assert.equal(lab.traces.some(row => row.key === 'prediction' && row.value.status === 'derived'), false);
});

test('one prediction cannot replace its own selection inside a single-select container', async t => {
  const lab = fixture(t, {
    featureSet: 'two,native',
    view(count, frame) {
      const view = panels(count, frame);
      for (const [index, item] of view.controls.entries()) {
        delete item.expansion;
        item.role = 'ListItem';
        item.selected = count > 0 && !index;
        item.patterns = item.selected ? [] : ['select'];
        view.identities[item.id].selectionContainer = 'one-list';
      }
      return view;
    },
    decide(_, i) {
      if (i > 1) return { ...done('请确认', 'unclear'), kind: 'ask', next: [], native: '' };
      return { ...click, native: 'select', next: [{
        ...follow('乙'), target: { role: 'ListItem', name: '乙', context: '菜单' },
        after: { property: 'selected', equals: true }, before: { property: 'selected', equals: false },
      }] };
    },
  });
  lab.client.text('依次查看两项');
  await until(() => lab.answers().length);
  assert.equal(lab.inputs.length, 1);
  assert.equal(lab.requests[1].context.receipt.step, 1);
  assert.ok(lab.traces.some(row => row.key === 'prediction' && row.value.status === 'discarded'));
});

test('shadow, stale conditions, new identities, truncation and window switches all return to a live decision', async t => {
  for (const change of ['shadow', 'condition', 'identity', 'truncated', 'surface']) {
    const lab = fixture(t, {
      featureSet: change === 'shadow' ? 'shadow' : 'two',
      view(count, frame) {
        const view = panels(count, frame);
        if (count && change === 'condition') view.controls[0].expansion = 'Collapsed';
        if (count && change === 'identity') view.identities.c3.key = 'replacement';
        if (count && change === 'truncated') view.uia.truncated = true;
        if (count && change === 'surface') view.document = 'new';
        return view;
      },
      decide({ schema }, i) {
        if (i === 1) return { ...click, next: [follow('乙')] };
        const reply = { ...done('请确认', 'unclear'), kind: 'ask' };
        return schema.properties.next ? { ...reply, next: [] } : reply;
      },
    });
    lab.client.text('逐一展开菜单');
    await until(() => lab.answers().length);
    assert.equal(lab.inputs.length, 1, change);
    assert.equal(lab.requests[1].context.receipt.step, 1);
    assert.ok(lab.traces.some(row => row.key === 'prediction' &&
      row.value.status === (change === 'shadow' ? 'eligible' : 'discarded')));
    lab.client.close();
  }
});

test('an invalid or interrupted extended proposal cannot dispatch its prefix, subsequent requests use the base protocol', async t => {
  for (const invalid of ['extra', 'stream', 'disabled']) {
    const lab = fixture(t, {
      featureSet: 'three',
      view: panels,
      decide({ schema }, i) {
        if (i !== 1) return i === 2 ? click : done('已打开', 'applied');
        if (invalid === 'stream') throw Object.assign(new Error('interrupted'), { code: 'REOBSERVE_DECISION' });
        if (invalid === 'disabled') throw Object.assign(new Error('unsupported schema'), { code: 'DESKTOP_MODEL_ERROR' });
        return { ...click, next: [{ ...follow('乙'), control: 'c2' }] };
      },
    });
    lab.client.text('展开菜单');
    await until(() => lab.answers().length);
    assert.equal(lab.requests[1].schema.properties.next, undefined);
    assert.equal(lab.requests[1].context.receipt, undefined);
    assert.equal(lab.inputs.length, 1);
    lab.client.close();
  }
});

test('a base-protocol replan can still dispatch a fresh equivalent UIA click without moving the mouse', async t => {
  const lab = fixture(t, {
    featureSet: 'board,native',
    view: panels,
    decide({ schema }, i) {
      if (i === 1) {
        assert.ok(schema.properties.native);
        return { ...click, native: 'invoke', facts: [] };
      }
      assert.equal(schema.properties.native, undefined);
      assert.equal(schema.properties.facts, undefined);
      return i === 2 ? click : done('已打开', 'applied');
    },
  });
  lab.client.text('展开菜单');
  await until(() => lab.answers().length);
  assert.notEqual(lab.requests[0].context.scene.id, lab.requests[1].context.scene.id);
  assert.equal(lab.requests[1].context.receipt, undefined);
  assert.deepEqual(lab.inputs, [{ kind: 'click', controlId: 'c1', native: 'expand' }]);
});

test('an uncertain native operation is never replayed through the pointer lane', async t => {
  const lab = fixture(t, {
    featureSet: 'native',
    view: panels,
    after: () => ({ status: 'unknown', native: 'expand' }),
    decide(_, i) {
      if (i === 1) return { ...click, native: 'expand' };
      if (i === 2) return { ...click, previous: 'absent', prerequisite: 'dependent' };
      return { ...done('请确认', 'unclear'), kind: 'ask', prerequisite: 'observe' };
    },
  });
  lab.client.text('展开菜单');
  await until(() => lab.answers().length);
  assert.deepEqual(lab.inputs, [{ kind: 'click', controlId: 'c1', native: 'expand' }]);
  assert.equal(lab.requests[1].context.receipt.native, 'expand');
});

test('only an explicitly independent task can use an idle desktop and the waiting goal resumes with its condition', async t => {
  const lab = fixture(t, {
    featureSet: 'graph',
    view: panels,
    changes: () => [add('等显示结果', 'act'), { ...add('先回答问题', 'answer'), op: 'independent' }],
    decide({ context, schema }, i) {
      if (i === 1) {
        assert.ok(schema.properties.canYield);
        return { ...done(''), kind: 'wait', pending: '等显示结果', canYield: true, evidence: '加载中' };
      }
      return done(context.goal.id === 'G2' ? '已回答' : '出现结果');
    },
  });
  lab.client.text('等显示结果，先回答问题');
  await until(() => lab.answers().length === 2, 600);
  assert.deepEqual(lab.answers(), ['已回答', '出现结果']);
  assert.equal(lab.requests.at(-1).context.goal.waitingFor, '等显示结果');
  assert.equal(lab.inputs.length, 0);
});

test('waiting before the first input shows the changed surface once even when the target now has UIA', async t => {
  const lab = fixture(t, {
    featureSet: 'coverage',
    view(_, frame) {
      const view = panels(0, frame);
      if (frame.id === 1) view.controls[0].name = '加载中';
      return view;
    },
    decide: (_, i) => i <= 2 ? { ...done(''), kind: 'wait', pending: '等甲加载' } : done('甲已就绪'),
  });
  lab.client.text('等待甲加载');
  await until(() => lab.answers().length);
  assert.deepEqual(lab.requests.map(request => request.context.scene.image), [true, true, false]);
  assert.equal(lab.inputs.length, 0);
});

test('launch decisions see the full desktop and can verify a live app despite unrelated pixels', async t => {
  const lab = fixture(t, {
    changes: input => [add(input, 'launch')],
    view: count => ({ application: count ? 'Example' : 'Launcher' }),
    hasApplicationWindow: matches => matches('Example'),
    decide({ context, frame }) {
      assert.equal(context.goal.kind, 'navigate');
      assert.equal(context.scene.detail, false);
      assert.equal(context.scene.hasOpenWindow, context.receipt ? undefined : true);
      assert.equal(frame.width, 100);
      return context.scene.application === 'Example' ? done('已打开', 'applied') : click;
    },
    current: (_, mode) => mode === 'application',
    auditAction: () => assert.fail('the native app identity and fresh decision agree'),
  });
  lab.client.text('帮我打开电脑上的example');
  await until(() => lab.answers().length);
  assert.deepEqual(lab.answers(), ['已打开']);
  assert.equal(lab.inputs.length, 1);
});

test('a hosted app in another window is distinguished from the current foreground by its title', async t => {
  const lab = fixture(t, {
    changes: input => [add(input, 'launch')],
    view: count => ({ application: count ? 'SharedHost' : 'WorkPai', title: count ? '示例工具' : 'WorkPai' }),
    hasApplicationWindow: matches => matches('SharedHost', '示例工具'),
    decide({ context }) {
      if (context.receipt) {
        assert.equal(context.scene.hasOpenWindow, undefined);
        return done('已打开', 'applied');
      }
      assert.equal(context.scene.hasOpenWindow, true);
      return click;
    },
    auditAction: () => ({ result: 'match', evidence: '工具已激活' }),
  });
  lab.client.text('打开示例工具');
  await until(() => lab.answers().length || lab.requests.length > 2);
  assert.deepEqual(lab.answers(), ['已打开']);
  assert.equal(lab.inputs.length, 1);
});

test('a hosted app already in front can complete a launch after visual confirmation despite background animation', async t => {
  const lab = fixture(t, {
    changes: input => [add(input, 'launch')],
    view: () => ({ application: 'SharedHost', title: '示例工具' }),
    decide: () => done('已打开'),
    auditAction: () => ({ result: 'match', evidence: '工具主界面已显示' }),
    current: (_, mode) => mode === 'application',
  });
  lab.client.text('打开示例工具');
  await until(() => lab.answers().length || lab.requests.length > 1);
  assert.deepEqual(lab.answers(), ['已打开']);
  assert.equal(lab.traces.filter(row => row.key === 'audit').length, 1);
  assert.equal(lab.inputs.length, 0);
});

test('changing search suggestions cannot cause endless re-entry of an app name', async t => {
  const lab = fixture(t, {
    changes: input => [add(input, 'launch')],
    view: count => ({ ...page(count), application: 'Launcher' }),
    decide({ context }, index) {
      const previous = context.receipt ? 'applied' : 'none';
      if (context.feedback?.replan) return { ...done('检查任务栏', previous), kind: 'wait' };
      return index % 2 ? { ...click, kind: 'type', control: '', value: 'Example', previous } : { ...click, previous };
    },
  });
  lab.client.text('打开Example');
  await until(() => lab.requests.at(-1)?.context.feedback?.replan);
  assert.equal(lab.inputs.filter(input => input.kind === 'type').length, 2);
  assert.ok(!lab.events.some(event => event.mode === 'paused'));
});

test('a search result, partial executable name or ordinary navigation cannot use app-only verification', async t => {
  for (const [intent, application] of [['launch', 'Search'], ['launch', 'Exam'], ['navigate', 'Example']]) {
    const lab = fixture(t, {
      changes: input => [add(input, intent)],
      view: () => ({ application, title: 'Example', controls: [] }),
      decide: () => done('已打开'),
      auditAction: () => ({ result: 'mismatch', evidence: '仍然只能看到搜索结果' }),
    });
    lab.client.text('打开Example');
    await until(() => lab.requests.at(-1)?.context.feedback?.replan);
    assert.equal(lab.traces.some(row => row.key === 'commit'), false);
    assert.equal(lab.inputs.length, 0);
  }
});

test('one goal can navigate through changing pages past the former step, time and observation caps', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const lab = fixture(t, {
    view: page,
    decide({ context }) {
      now += 6000;
      const step = context.receipt?.step ?? 0;
      if (step === 26) return done('全部完成', 'applied');
      return { ...click, previous: step ? 'applied' : 'none', evidence: '进度 ' + step };
    },
  });
  lab.client.text('依次翻到第 26 页');
  await until(() => lab.answers().length);
  assert.deepEqual(lab.answers(), ['全部完成']);
  assert.equal(lab.inputs.length, 26);
  assert.equal(lab.traces.filter(row => row.key === 'progress').length, 26);
  assert.deepEqual(lab.requests.at(-1).context.recent.map(item => item.step), [17, 18, 19, 20, 21, 22, 23, 24, 25]);
  await wait(20);
  assert.equal(lab.requests.length, 27);
});

test('a task can use a disappearing fact after the original view and ten receipts have rolled out', async t => {
  const lab = fixture(t, {
    view(count) {
      const view = page(count);
      if (!count) view.controls.push({ id: 'c3', role: 'Text', name: '批次 7351' });
      return view;
    },
    decide({ context }) {
      if (!context.receipt) return { ...click, retain: context.scene.controls[2].name, pending: '待翻页核对' };
      if (context.receipt.step === 14) return done(context.memory.retained.text, 'applied');
      return { ...click, previous: 'applied', evidence: context.scene.controls[1].name };
    },
  });
  lab.client.text('翻到底并核对最初的批次');
  await until(() => lab.answers().length);
  assert.deepEqual(lab.answers(), ['批次 7351']);
  assert.equal(lab.words.length, 1);
  assert.equal(lab.requests.length, 15);
  const second = lab.requests[1].context;
  assert.equal(second.memory.observation.pending, '待翻页核对');
  assert.equal(second.memory.progress, undefined);
  const { memory, ...rest } = lab.requests.at(-1).context;
  assert.doesNotMatch(JSON.stringify(rest), /7351/);
  assert.deepEqual(memory.retained, { version: 1, step: 0, text: '批次 7351' });
  assert.deepEqual(memory.progress, { version: 1, step: 13, evidence: '进度 13' });
  assert.doesNotMatch(JSON.stringify(lab.traces), /7351/);
});

test('one visual decision checks the last input, keeps a useful earlier screen, and completes routine navigation inline', async t => {
  const lab = fixture(t, {
    view(count, frame) {
      frame.data = Buffer.alloc(40000, count * 90);
      return { controls: [] };
    },
    auditAction: () => assert.fail('routine navigation should not send a second request'),
    decide({ context }, i) {
      if (i === 3) return done('目标页面已显示', 'applied');
      return { ...click, control: '', points: [{ x: 25 * i, y: 30 }], retain: '起始页面编号 37',
        previous: context.receipt ? 'applied' : 'none' };
    },
  });
  lab.client.text('依次进入两层菜单');
  await until(() => lab.answers().length);
  assert.deepEqual(lab.answers(), ['目标页面已显示']);
  assert.equal(lab.inputs.length, 2);
  assert.equal(lab.requests.length, 3);
  const { keyFrame, beforeFrame, frame } = lab.requests[2];
  assert.deepEqual([keyFrame.id, beforeFrame.id, frame.id], [1, 2, 3]);
  assert.equal(lab.traces.filter(row => row.key === 'progress').length, 2);
});

test('a page transition in a visual document can finish even with unchanged browser controls', async t => {
  const lab = fixture(t, {
    current: (_, mode) => mode === 'effect',
    view(count, frame) {
      frame.data = Buffer.alloc(40000, count * 100);
      return { controls: [{ id: 'c1', role: 'Button', name: '返回' }] };
    },
    decide({ context, frame }) {
      if (!frame) return { ...click, kind: 'image', effect: 'read', control: '' };
      if (context.receipt) return done('已到目录', 'applied');
      return { ...click, control: '', points: [{ x: 30, y: 45 }] };
    },
    auditAction: () => assert.fail('the visual transition and final decision suffice'),
  });
  lab.client.text('打开目录');
  await until(() => lab.answers().length);
  assert.deepEqual(lab.answers(), ['已到目录']);
  assert.equal(lab.inputs.length, 1);
  assert.equal(lab.requests.length, 3);
});

test('weak evidence, uncertain input and edits still get independent checks', async t => {
  for (const reason of ['unrelated', 'focus', 'unknown', 'edit', 'commit']) {
    let checks = 0;
    const lab = fixture(t, {
      changes: text => [add(text, ['edit', 'commit'].includes(reason) ? 'act' : 'navigate')],
      view(count, frame) {
        frame.data = Buffer.alloc(40000, reason === 'unrelated' ? 0 : count * 100);
        frame.data[0] = count;
        if (reason === 'focus') {
          frame.data.fill(0);
          for (let y = 58; y <= 82; y++) frame.data.fill(count * 100, (100 * y + 58) * 4, (100 * y + 83) * 4);
          return { controls: [{ id: 'c1', role: 'Button', name: '现在 09:0' + count, focused: count > 0 }] };
        }
        return { controls: [] };
      },
      after: () => ({ status: reason === 'unknown' ? 'unknown' : 'dispatched', changed: true }),
      auditAction() {
        checks++;
        return { result: 'mismatch', evidence: '结果未出现' };
      },
      decide({ frame, context }) {
        if (!frame) return { ...click, kind: 'image', effect: 'read', control: '' };
        if (!context.receipt) return { ...click, control: '', points: [{ x: 70, y: 70 }],
          effect: ['commit', 'edit'].includes(reason) ? reason : 'navigate' };
        if (!context.feedback) return done('已完成', 'applied');
        return { ...click, kind: 'ask', previous: 'unclear', value: '请确认结果' };
      },
    });
    lab.client.text('在面板处理这项操作');
    await until(() => lab.answers().length);
    assert.equal(checks, 1, reason);
    assert.deepEqual(lab.answers(), ['请确认结果']);
    assert.equal(lab.inputs.length, 1);
  }
});

test('an observed control change can finish during animation, but a screen answer needs a current view', async t => {
  const checks = [];
  const lab = fixture(t, {
    changes: () => [add('启动计时', 'act'), add('告诉我当前读数', 'screen', ['G1'])],
    view: count => ({ controls: [{ id: 'c1', role: 'Button', name: count ? '计时中' : '启动' }] }),
    decide({ context }) {
      if (context.goal.kind === 'screen') return done(context.feedback ? '读数 12' : '读数 10');
      return context.receipt ? done('计时已开始', 'applied') : { ...click, expect: '开始计时' };
    },
    current(id, mode) {
      checks.push(mode);
      return mode === 'effect' || checks.length === 3;
    },
    auditAction: () => assert.fail('the fresh control state confirms the action'),
  });
  lab.client.text('启动计时，告诉我当前读数');
  await until(() => lab.answers().length);
  assert.deepEqual(lab.answers(), ['读数 12']);
  assert.deepEqual(checks, ['effect', 'pixels', 'pixels']);
  assert.equal(lab.inputs.length, 1);
});

test('an audited action can finish on a repainting surface only after a fresh match', async t => {
  const checks = [];
  const lab = fixture(t, {
    changes: text => [add(text, 'act')],
    decide({ context }) {
      return context.receipt ? done('已保存', 'applied') : { ...click, effect: 'commit', expect: '保存成功' };
    },
    auditAction({ frame }) {
      checks.push(frame.id);
      return checks.length === 1 ? { result: 'unknown', evidence: '尚在保存中' } :
        { result: 'match', evidence: '已显示保存成功' };
    },
    current: (id, mode) => mode === 'effect' && id === checks.at(-1),
  });
  lab.client.text('保存这份草稿');
  await until(() => lab.answers().length);
  assert.deepEqual(lab.answers(), ['已保存']);
  assert.deepEqual(checks, [3, 5]);
  assert.equal(lab.inputs.length, 1);
});

test('a read-only answer on a repainting page needs two fresh matching reads in the same window', async t => {
  const lab = fixture(t, {
    changes: text => [add(text, 'screen')],
    view(_, frame) {
      frame.foreground = frame.id === 1 ? 'first' : 'second';
      return { controls: [] };
    },
    current: (_, mode) => mode === 'effect',
    decide: () => done('读数 72'),
  });
  lab.client.text('看一下现在的读数');
  await until(() => lab.answers().length);
  assert.deepEqual(lab.answers(), ['读数 72']);
  assert.equal(lab.requests.length, 3);
  assert.equal(lab.inputs.length, 0);
  assert.doesNotMatch(JSON.stringify(lab.requests[2].context), /读数 72/u);
});

test('reading an already visible result needs matching live fields and two audited observations when pixels drift', async t => {
  const lab = fixture(t, {
    featureSet: 'coverage',
    changes: text => [add(text, 'act')],
    view(_, frame) {
      frame.foreground = 'tool';
      return { controls: [{ id: 'value', role: 'Text', name: frame.id === 1 ? '加载中' : '编号 72' }],
        uia: { status: 'available' } };
    },
    current: (_, mode) => mode === 'effect',
    decide: () => done('编号 72'),
    auditAction: () => ({ result: 'match', evidence: '已显示结果' }),
  });
  lab.client.text('在工具里查一下刚才的编号');
  await until(() => lab.answers().length || lab.requests.length > 3);
  assert.deepEqual(lab.answers(), ['编号 72']);
  assert.equal(lab.requests.length, 3);
  assert.equal(lab.inputs.length, 0);
  assert.equal(lab.traces.filter(row => row.key === 'audit').length, 3);
});

test('a transfer can compare the destination with an observation before switching windows', async t => {
  const checks = [];
  const lab = fixture(t, {
    changes: text => [add(text, 'act')],
    view(count, frame) {
      frame.foreground = count ? 'destination' : 'source';
      frame.data = Buffer.alloc(40000, count);
      return { controls: [], title: frame.foreground };
    },
    decide(_, i) {
      if (i === 1) return { ...click, control: '', points: [{ x: 75, y: 65 }],
        evidence: '来源可见 726', retain: '原始值 726' };
      if (i === 2) return { ...click, kind: 'type', control: '', value: '726', effect: 'edit', previous: 'applied' };
      return done('已填入', 'applied');
    },
    auditAction(args) {
      checks.push(args);
      return { result: 'match', evidence: '已填入' };
    },
  });
  lab.client.text('把左边的编号填到右边');
  await until(() => lab.answers().length);
  const final = checks.at(-1);
  assert.deepEqual(final.sourceEvidence, { step: 1, observation: '来源可见 726', retained: '原始值 726' });
  assert.equal(final.beforeFrame, undefined);
  assert.equal(final.frame.foreground, 'destination');
  assert.doesNotMatch(JSON.stringify(lab.traces), /来源可见|原始值/u);
});

test('a verified outgoing message completes once while the reply continues streaming', async t => {
  let latest;
  const lab = fixture(t, {
    changes: input => [add(input, 'send')],
    view(count, frame) {
      frame.foreground = 'chat';
      frame.bounds = { x: 0, y: 0, width: 100, height: 100 };
      frame.data = Buffer.alloc(40000);
      if (count) frame.data.fill(255, 5000, 5100);
      latest = frame;
      return { controls: [{ id: 'c1', role: count ? 'Text' : 'Button', name: count ? '现在几点了' : '发送' }] };
    },
    decide({ context }) {
      if (!context.receipt) return { ...click, effect: 'commit', expect: '发出的消息出现在对话中' };
      return done('已发送', 'applied');
    },
    auditAction({ beforeFrame, frame }) {
      assert.equal(beforeFrame.id, 1);
      assert.ok(frame.id > lab.requests.at(-1).frame.id);
      return { result: 'match', evidence: '右侧已显示发出的消息「现在几点了」，对方正在回复' };
    },
    current(id, mode) {
      const live = { ...latest, data: Buffer.from(latest.data) };
      live.data.fill(255, 24000, 24400);
      return id === latest.id && (mode === 'effect' || sameVisibleContent(latest, live, { target: () => 'chat' }));
    },
  });
  lab.client.text('给会话里面发条消息，问下现在几点了');
  await until(() => lab.answers().length);
  assert.equal(lab.inputs.length, 1);
  assert.deepEqual(lab.answers(), ['已发送']);
  assert.equal(lab.traces.filter(row => row.key === 'audit').length, 1);
  assert.ok(lab.requests.at(-1).frame);
});

test('a disputed send stays read-only even when the planner tries another submit method', async t => {
  const lab = fixture(t, {
    changes: input => [add(input, 'send')],
    view(_, frame) {
      frame.bounds = { x: 0, y: 0, width: 100, height: 100 };
      return { controls: [] };
    },
    decide({ context }) {
      if (!context.receipt) return { ...click, kind: 'key', control: '', value: 'Enter', effect: 'commit' };
      if (!context.feedback) return done('已发送', 'applied');
      return { ...click, points: [{ x: 70, y: 70 }], control: '', previous: 'absent', effect: 'commit' };
    },
    auditAction: () => ({ result: 'mismatch', evidence: '消息旁显示发送失败' }),
  });
  lab.client.text('发一条消息');
  await until(() => lab.answers().length);
  assert.deepEqual(lab.inputs, [{ kind: 'key', key: 'Enter' }]);
  assert.equal(lab.traces.some(row => row.key === 'commit'), false);
  assert.match(lab.answers()[0], /发送结果/);
});

test('a draft or an old message cannot confirm a new send without a submission receipt', async t => {
  const lab = fixture(t, {
    changes: input => [add(input, 'send')],
    decide({ context }) {
      if (!context.receipt) return { ...click, kind: 'type', control: '', value: '测试', effect: 'edit' };
      if (!context.feedback) return done('已发送', 'applied');
      return { ...click, kind: 'ask', previous: 'unclear', value: '请检查草稿' };
    },
    auditAction: () => assert.fail('there is no send to audit'),
  });
  lab.client.text('发一条测试消息');
  await until(() => lab.answers().length);
  assert.deepEqual(lab.answers(), ['请检查草稿']);
  assert.equal(lab.traces.some(row => row.key === 'commit'), false);
});

test('final checks receive only actual inputs for the current goal, excluding typed values', async t => {
  const lab = fixture(t, {
    changes: () => [add('打开面板'), add('填好后提交', 'act', ['G1'])],
    decide({ context }) {
      if (context.goal.id === 'G1') return context.receipt ? done('已打开', 'applied') : click;
      if (!context.receipt) return { ...click, kind: 'type', control: '', value: 'private text', effect: 'edit' };
      if (context.receipt.step === 1) return { ...click, previous: 'applied', effect: 'commit' };
      return done('已提交', 'applied');
    },
    auditAction({ inputs }) {
      assert.deepEqual(inputs, [
        { step: 1, kind: 'type', title: '窗口', control: undefined, status: 'dispatched' },
        { step: 2, kind: 'click', title: '窗口', control: '面板', status: 'dispatched' },
      ]);
      return { result: 'match', evidence: '已提交' };
    },
  });
  lab.client.text('打开面板，填好后提交');
  await until(() => lab.answers().length >= 2);
  assert.deepEqual(lab.answers(), ['已打开', '已提交']);
  assert.equal(lab.traces.filter(row => row.key === 'audit').length, 1);
});

test('a changed window during quota wait discards the completion claim before audit', async t => {
  let limited = false;
  const lab = fixture(t, {
    quotaDelay() {
      if (!limited) return 0;
      limited = false;
      return 5;
    },
    view(_, frame) {
      frame.data = Buffer.alloc(40000);
      frame.bounds = { x: 0, y: 0, width: 100, height: 100 };
      frame.foreground = frame.id === 1 ? 'first' : 'second';
      return { controls: [] };
    },
    decide({ context }) {
      if (context.feedback) return { ...click, kind: 'ask', value: '请确认新窗口' };
      limited = true;
      return done('面板已显示');
    },
    auditAction: () => assert.fail('the old claim cannot be verified against a different window'),
  });
  lab.client.text('打开面板');
  await until(() => lab.answers().length);
  assert.equal(lab.traces.filter(row => row.key === 'quota-wait').length, 1);
  assert.deepEqual(lab.requests.map(call => call.frame.id), [1, 3]);
  assert.equal(lab.inputs.length, 0);
  assert.deepEqual(lab.answers(), ['请确认新窗口']);
});

test('new observations distinguish missed actions from confirmed progress while waiting and replanning', async t => {
  const lab = fixture(t, {
    view: count => page(Math.max(0, count - 1)),
    decide(_, i) {
      return [
        click,
        { ...click, kind: 'wait', previous: 'unclear', evidence: '尚在加载', pending: '等选项出现' },
        { ...click, previous: 'absent', evidence: '原入口未展开', control: 'c2' },
        { ...click, previous: 'applied', evidence: '可见新内容', retain: '当前对象甲' },
        done('完成', 'applied'),
      ][i - 1];
    },
  });
  lab.client.text('打开并找到最新信息');
  await until(() => lab.answers().length);
  const waiting = lab.requests[2].context.memory;
  assert.equal(waiting.observation.pending, '等选项出现');
  assert.equal(waiting.progress, undefined);
  assert.equal(lab.requests[3].context.memory.progress, undefined);
  const { memory } = lab.requests[4].context;
  assert.equal(memory.progress.step, 2);
  assert.equal(memory.setbacks[0].evidence, '原入口未展开');
  assert.equal(memory.retained.text, '当前对象甲');
  assert.equal(lab.inputs.length, 3);
});

test('a correction drops the pending plan and late notes but keeps the version of past observations', async t => {
  const late = Promise.withResolvers();
  const lab = fixture(t, {
    changes: input => input === '查看甲' ? [add(input)] : [{ ...add(input), op: 'revise:G1' }],
    decide(_, i) {
      if (i === 1) return { ...click, retain: '原对象甲', pending: '等甲出现' };
      if (i === 2) return late.promise;
      return done('已看到乙', 'applied');
    },
  });
  lab.client.text('查看甲');
  await until(() => lab.requests.length === 2);
  lab.client.text('改看乙');
  await until(() => lab.requests[1].signal.aborted);
  late.resolve({ ...click, previous: 'applied', retain: '迟到的结论' });
  await until(() => lab.answers().length);
  const context = lab.requests[2].context;
  assert.equal(context.goal.version, 2);
  assert.equal(context.memory.observation, undefined);
  assert.deepEqual(context.memory.retained, { step: 0, version: 1, text: '原对象甲' });
  assert.equal(context.receipt.version, 1);
  assert.equal(lab.inputs.length, 1);
});

test('holding and continuing the same goal preserves what it was waiting for', async t => {
  const late = Promise.withResolvers();
  const lab = fixture(t, {
    changes: input => input === '查看' ? [add(input)] : [{
      op: input === '暂缓' ? 'hold:G1' : 'continue:G1', kind: 'none', quote: input, task: '', requires: [],
    }],
    decide(_, i) {
      if (i === 1) return { ...click, pending: '等进度显示完成' };
      return i === 2 ? late.promise : done('已完成', 'applied');
    },
  });
  lab.client.text('查看');
  await until(() => lab.requests.length === 2);
  lab.client.text('暂缓');
  await until(() => lab.requests[1].signal.aborted);
  late.resolve(click);
  lab.client.text('继续');
  await until(() => lab.answers().length);
  const { goal, memory } = lab.requests[2].context;
  assert.equal(goal.version, 3);
  assert.equal(memory.observation.pending, '等进度显示完成');
  assert.equal(lab.inputs.length, 1);
});

test('new visual evidence can overturn a missed edit without replaying it', async t => {
  const lab = fixture(t, {
    changes: text => [add(text, 'act')],
    view: page,
    decide(_, i) {
      const write = { ...click, effect: 'edit' };
      return [
        write, { ...write, previous: 'absent' },
        { ...click, previous: 'applied', evidence: '已看见目标内容', control: 'c2' },
        done('已核对', 'applied'),
      ][i - 1];
    },
  });
  lab.client.text('编辑后预览');
  await until(() => lab.answers().length);
  assert.equal(lab.requests[2].frame.id, 3);
  assert.equal(lab.requests[2].context.memory.setbacks[0].step, 1);
  assert.deepEqual(lab.requests[3].context.memory.setbacks, []);
  assert.equal(lab.requests[3].context.memory.progress.step, 1);
  assert.equal(lab.inputs.length, 2);
});

test('visual feedback compares the original landing area, independently of remote animation', async t => {
  const lab = fixture(t, {
    view(count, frame) {
      frame.data = Buffer.alloc(40000);
      frame.data[0] = count;
      if (count === 2) frame.data[4 * (70 * 100 + 20)] = 255;
      return { controls: [] };
    },
    decide(_, i) {
      if (i === 3) return done('已选中', 'applied');
      const point = i === 1 ? { x: 70, y: 70 } : { x: 20, y: 70 };
      return { ...click, previous: i === 1 ? 'none' : 'absent', control: '', points: [point] };
    },
  });
  lab.client.text('选中目标');
  await until(() => lab.answers().length);
  assert.equal(lab.requests[1].context.changes.targetChanged, false);
  assert.equal(lab.requests[2].context.changes.targetChanged, true);
  assert.equal(lab.requests[2].context.memory.setbacks[0].step, 1);
  assert.deepEqual(lab.traces.filter(row => row.key === 'progress').map(row => row.value.step), [2]);
});

test('a missed visual action can recover from a false positive instead of repeating the same input', async t => {
  const lab = fixture(t, {
    supportsDeliberation: true,
    view(count, frame) {
      frame.data = Buffer.alloc(40000);
      // Selection disappears far from the missed destination. Its pixels stay unchanged.
      if (!count) frame.data.fill(255, 0, 4000);
      if (count === 2) frame.data.fill(255, 30000);
      return { controls: [] };
    },
    decide({ context, beforeFrame, deliberate }, i) {
      if (context.receipt?.step === 2) return done('已移动', 'applied');
      const recovery = beforeFrame?.id === 1 && deliberate && context.feedback;
      return {
        ...click, control: '', points: [{ x: recovery ? 25 : 75, y: 80 }],
        previous: i === 1 ? 'none' : recovery ? 'absent' : 'applied',
        evidence: recovery ? '选中标记消失，原对象还在' : '目标已选中', expect: '对象移动',
      };
    },
  });
  lab.client.text('完成移动');
  await until(() => lab.answers().length);
  assert.deepEqual(lab.inputs.map(action => action.x), [75, 25]);
  assert.deepEqual(lab.answers(), ['已移动']);
});

test('repeated waiting obtains fresh independent evidence and visual completion needs the whole goal', async t => {
  const checks = [];
  const lab = fixture(t, {
    view(count, frame) {
      frame.data = Buffer.alloc(40000, count);
      return { controls: [] };
    },
    auditAction({ beforeFrame, frame, finalClaim }) {
      checks.push({ before: beforeFrame?.id, after: frame.id, final: Boolean(finalClaim) });
      if (checks.length === 2) return { result: 'mismatch', evidence: '还有未处理对象' };
      return { result: 'match', evidence: '页面已就绪' };
    },
    decide({ context }, i) {
      const select = { ...click, control: '', points: [{ x: 23, y: 52 }] };
      if (i === 1) return select;
      if (i <= 3) return { ...click, kind: 'wait', previous: 'applied', pending: '等页面就绪' };
      if (i === 5) return { ...select, points: [{ x: 42, y: 31 }], previous: 'applied' };
      return done(context.receipt.step === 1 ? '提前完成' : '全部完成', 'applied');
    },
  });
  lab.client.text('处理全部对象');
  await until(() => lab.answers().length);
  assert.deepEqual(lab.answers(), ['全部完成']);
  assert.equal(lab.requests[3].context.feedback.evidence, '页面已就绪');
  assert.equal(lab.requests[4].context.feedback.evidence, '还有未处理对象');
  assert.deepEqual(checks.map(check => check.final), [false, true, true]);
  assert.equal(checks.at(-1).before, lab.requests[4].frame.id);
  assert.ok(checks.at(-1).after > lab.requests.at(-1).frame.id);
});

test('working detail maps current change markers and local pixels back to desktop pixels only once', async t => {
  const lab = fixture(t, {
    view(count, frame) {
      frame.width = 1200;
      frame.height = 800;
      frame.bounds = { x: -100, y: 42, width: 1200, height: 800 };
      frame.data = Buffer.alloc(1200 * 800 * 4);
      if (count) {
        for (let y = 300; y < 320; y++) {
          const row = (y * 1200 + 720) * 4;
          frame.data.fill(255, row, row + 80);
        }
      }
      return { controls: [{ id: 'surface', role: 'Image', x: 400, y: 150, width: 400, height: 500 }] };
    },
    decide({ context }, i) {
      if (i === 1) return { ...click, kind: 'image' };
      if (i === 2) return { ...click, control: '', points: [{ x: 515, y: 410 }] };
      if (i === 3) return { ...click, control: context.scene.markers?.[0]?.id ?? 'missing', previous: 'applied' };
      if (i === 4) return { ...click, control: '', points: [{ x: 70, y: 81 }], previous: 'applied' };
      return done('已核实', 'applied');
    },
  });
  lab.client.text('选择对象后确认');
  await until(() => lab.answers().length);
  assert.equal(lab.inputs.length, 3);
  const { frame, beforeFrame } = lab.requests[2];
  assert.ok(frame.width < 1200);
  assert.deepEqual(frame.bounds, beforeFrame.bounds);
  assert.ok(Math.abs(lab.inputs[1].x - 730) < 5 && Math.abs(lab.inputs[1].y - 310) < 5);
  assert.equal(lab.inputs[2].x, 70 + frame.bounds.x + 100);
  assert.equal(lab.inputs[2].y, 81 + frame.bounds.y - 42);
});

test('a repeated navigation cycle replans on the latest screen before releasing a queued goal', async t => {
  const lab = fixture(t, {
    view(count) {
      const view = page(count === 5 ? 5 : count % 2);
      view.controls.push({ id: 'c3', role: 'Button', name: '目录' });
      return view;
    },
    changes: () => [add('翻页'), add('读屏', 'screen', ['G1'])],
    decide({ context }) {
      if (context.goal.id === 'G2') return done('第 5 页');
      if (context.receipt?.step === 5) return done('已到第五页', 'applied');
      if (context.feedback?.replan) return { ...click, control: 'c3', previous: 'applied', prerequisite: 'independent' };
      return { ...click, previous: context.receipt ? 'applied' : 'none' };
    },
    auditAction: () => ({ result: 'match', evidence: '第五页可见' }),
  });
  lab.client.text('翻页读屏');
  await until(() => lab.answers().includes('第 5 页'));
  const recovery = lab.requests.find(request => request.context.feedback?.replan);
  assert.equal(recovery.context.receipt.step, 4);
  assert.ok(recovery.frame);
  assert.ok(!lab.events.some(event => event.mode === 'paused'));
  assert.equal(lab.answers().at(-1), '第 5 页');
  assert.deepEqual(lab.inputs.map(input => input.controlId), ['c1', 'c1', 'c1', 'c1', 'c3']);
});

test('a longer cycle cannot keep extending the task by bouncing between seven screens', async t => {
  const lab = fixture(t, {
    view: count => page(count % 7),
    decide({ context }) {
      if (context.receipt?.step > 14) return done('意外越过循环', 'applied');
      return { ...click, previous: context.receipt ? 'applied' : 'none' };
    },
  });
  lab.client.text('逐页浏览');
  await until(() => lab.traces.filter(row => row.key === 'resolution' && row.value.status === 'loop').length >= 2);
  assert.equal(lab.inputs.length, 14);
  assert.ok(!lab.events.some(event => event.mode === 'paused'));
  const requests = lab.requests.length;
  lab.hooks.onTakeover('escape');
  await wait(550);
  assert.ok(lab.events.some(event => event.type === 'stopped'));
  assert.equal(lab.requests.length, requests);
  assert.equal(lab.inputs.length, 14);
});

test('a rejected scroll site cannot be retried by renumbering a control on the same page', async t => {
  let attempts = 0;
  const lab = fixture(t, {
    view(count, frame) {
      frame.data = Buffer.alloc(40000, count > 1 ? 90 : 0);
      return { controls: [{ id: 'c' + frame.id, role: 'Document', name: '页面', x: 0, y: 0, width: 90, height: 90 }] };
    },
    decide({ context, frame }, i) {
      if (context.receipt) return done('已翻页', 'applied');
      return i <= 2 ? { ...click, kind: 'scroll', dy: -3, control: 'c' + frame.id }
        : { ...click, kind: 'key', control: '', value: 'PageDown' };
    },
    after: () => ++attempts === 1 ? { status: 'rejected', failure: 'identity' } : { status: 'dispatched' },
  });
  lab.client.text('向下翻页');
  await until(() => lab.answers().length);
  assert.deepEqual(lab.inputs.map(a => a.kind), ['scroll', 'key']);
  assert.match(lab.requests[1].context.feedback.reason, /落点/u);
  assert.equal(lab.requests[2].context.receipt, undefined);
  assert.equal(lab.requests[3].context.receipt.step, 1);
  assert.ok(lab.traces.some(row => row.key === 'blocked' && row.value.reason === 'rejected-scroll'));
});

test('a changed page, a new scroll site or manual intervention permits a fresh native hit test', async t => {
  for (const change of ['page', 'site', 'manual']) {
    let attempts = 0;
    const lab = fixture(t, {
      view(count, frame) {
        frame.data = Buffer.alloc(40000, change === 'page' && count ? 90 : 0);
        return { controls: [{ id: 'c1', role: 'Document', name: '页面',
          x: 0, y: 0, width: change === 'site' && count ? 60 : 90, height: 90 }] };
      },
      decide({ context }, i) {
        if (i === 2 && change === 'manual') {
          lab.hooks.onYield(true, 'activity');
          lab.hooks.onYield(false, 'activity');
        }
        if (context.receipt) return done('已翻页', 'applied');
        return i <= 3 ? { ...click, kind: 'scroll', dy: -3 }
          : { ...click, kind: 'key', control: '', value: 'PageDown' };
      },
      after: () => ++attempts === 1 ? { status: 'rejected', failure: 'identity' } : { status: 'dispatched' },
    });
    lab.client.text('向下翻页');
    await until(() => lab.answers().length);
    assert.deepEqual(lab.inputs.map(a => a.kind), ['scroll', 'scroll'], change);
    assert.ok(!lab.traces.some(row => row.key === 'blocked' && row.value.reason === 'rejected-scroll'));
  }
});

test('visual page navigation keeps the pre-input frame for verification even without a pixel target', async t => {
  for (const action of [{ kind: 'scroll', dy: -3 }, { kind: 'key', control: '', value: 'PageDown' }]) {
    const audits = [];
    const lab = fixture(t, {
      view(count, frame) {
        frame.data = Buffer.alloc(40000, count * 90);
        return { controls: [{ id: 'c1', role: 'Document', name: '页面' }] };
      },
      decide: ({ context }) => context.receipt ? done('已翻页', 'applied') : { ...click, ...action },
      auditAction({ beforeFrame, frame }) {
        audits.push([beforeFrame?.id, frame.id]);
        return { result: 'match', evidence: '已看到下一页' };
      },
    });
    lab.client.text('翻一页');
    await until(() => lab.answers().length);
    assert.equal(lab.inputs.length, 1);
    assert.equal(lab.requests[1].beforeFrame?.id, 1);
    assert.equal(audits.length, 1);
    assert.equal(audits[0][0], 1);
    assert.ok(audits[0][1] > 1);
  }
});

test('scrolling and PageDown can advance a document with no accessible children', async t => {
  for (const action of [{ kind: 'scroll', dy: -3 }, { kind: 'key', control: '', value: 'PageDown' }]) {
    const lab = fixture(t, {
      view(count, frame) {
        frame.data = Buffer.alloc(40000, count * 30);
        return { controls: [{ id: 'c1', role: 'Document', name: '页面' }] };
      },
      decide({ context }) {
        if (context.receipt?.step === 4) return done('到底', 'applied');
        return { ...click, ...action, previous: context.receipt ? 'applied' : 'none' };
      },
    });
    lab.client.text('逐页向下');
    await until(() => lab.answers().length);
    assert.deepEqual(lab.answers(), ['到底']);
    assert.equal(lab.inputs.length, 4);
  }
});

test('control renumbering, clocks, focus and unrelated pixels do not qualify as navigation progress', async t => {
  const lab = fixture(t, {
    view(_, frame) {
      frame.data = Buffer.alloc(40000, frame.id);
      return { controls: [
        { id: 'c' + frame.id, name: '入口', role: 'Button', focused: frame.id > 1 },
        { id: 'doc', name: '页面', role: 'Document', focused: frame.id === 1,
          value: frame.id === 1 ? '入口' : undefined },
        { id: 'clock', name: '09:42:' + String(frame.id % 60).padStart(2, '0'), role: 'Text' },
      ] };
    },
    decide({ context }) {
      return { ...click, control: context.scene.controls[0].id, previous: context.receipt ? 'applied' : 'none' };
    },
  });
  lab.client.text('打开');
  await until(() => lab.requests.at(-1)?.context.feedback?.replan);
  assert.equal(lab.inputs.length, 1);
  assert.ok(!lab.traces.some(row => row.key === 'progress'));
});

test('six unconfirmed inputs trigger a fresh plan and leave the goal active', async t => {
  const lab = fixture(t, {
    view() {
      return { controls: Array.from({ length: 10 }, (_, n) =>
        ({ id: 'c' + n, role: 'Button', name: '选项' + n })) };
    },
    decide(_, i) {
      return i === 8 ? { ...done('等待现场变化', 'unclear'), kind: 'wait' }
        : { ...click, control: 'c' + i, previous: i === 1 ? 'none' : 'absent' };
    },
  });
  lab.client.text('找到目标');
  await until(() => lab.requests.at(-1)?.context.feedback?.replan);
  assert.equal(lab.inputs.length, 6);
  assert.ok(lab.traces.some(row => row.key === 'replan' && row.value.reason === 'budget'));
  assert.ok(!lab.events.some(event => event.mode === 'paused'));
  assert.ok(!lab.traces.some(row => row.key === 'progress'));
});

test('a temporarily missing foreground is re-observed before any input', async t => {
  let scans = 0;
  const lab = fixture(t, {
    view(count) {
      if (++scans === 1) throw Object.assign(new Error('switch'), { code: 'NO_FOREGROUND' });
      return page(count);
    },
    auditAction: () => ({ result: 'match', evidence: '面板已出现' }),
    decide({ context }) {
      if (context.receipt) return done('已展开', 'applied');
      assert.equal(context.feedback.replan, true);
      assert.ok(context.scene.image);
      return click;
    },
  });
  lab.client.text('展开面板');
  await until(() => lab.answers().length);
  assert.deepEqual(lab.answers(), ['已展开']);
  assert.equal(lab.inputs.length, 1);
  assert.ok(!lab.events.some(event => event.mode === 'paused'));
  assert.deepEqual(lab.traces.filter(row => row.key === 'resolution').map(row => row.value.status),
    ['foreground', 'dispatched', 'done']);
});

test('after yielding, a spoken launch keeps listening while the foreground is unavailable', async t => {
  const lab = fixture(t, {
    changes: input => [add(input, 'launch')],
    view(count, frame) {
      if (frame.id === 1) throw Object.assign(new Error('switch'), { code: 'NO_FOREGROUND' });
      return { application: count ? 'Example' : 'Search' };
    },
    decide: ({ context }) => context.receipt ? done('已打开', 'applied') : click,
  });
  lab.hooks.onYield(true, 'activity');
  lab.client.transcript({ id: 'a', revision: 1, text: '打开Example' });
  await until(() => lab.events.at(-1)?.target === '打开Example');
  assert.equal(lab.events.at(-1).activity, 'interacting');
  lab.hooks.onYield(false, 'activity');
  await until(() => lab.events.at(-1)?.activity === 'waiting');
  assert.match(lab.events.at(-1).message, /前台窗口.*自动继续/);
  assert.equal(lab.requests.length, 0);
  lab.client.transcript({ id: 'a', revision: 2, text: '打开Example', final: true });
  await until(() => lab.answers().length);
  assert.deepEqual(lab.answers(), ['已打开']);
  assert.equal(lab.requests[0].context.goal.confirmed, true);
  assert.equal(lab.inputs.length, 1);
  assert.ok(!lab.events.some(event => event.mode === 'paused'));
});

test('a foreground gap preserves the previous input and its image for reconciliation', async t => {
  for (const [status, kind] of [['unknown', 'launch'], ['dispatched', 'send']]) {
    const sending = kind === 'send';
    const lab = fixture(t, {
      changes: input => [add(input, kind)],
      view(count, frame) {
        if (frame.id === 2) throw Object.assign(new Error('switch'), { code: 'NO_FOREGROUND' });
        frame.foreground = 'app';
        frame.data = Buffer.alloc(40000, count);
        return { controls: [] };
      },
      after: () => ({ status }),
      decide: ({ context }) => context.receipt ? done('已完成', 'applied')
        : { ...click, control: '', points: [{ x: 30, y: 30 }], effect: sending ? 'commit' : 'navigate' },
      auditAction({ beforeFrame, receipt }) {
        assert.equal(beforeFrame.id, 1);
        assert.equal(receipt.status, status);
        return { result: 'match', evidence: '目标已出现' };
      },
    });
    lab.client.text(sending ? '发送这条消息' : '打开Example');
    await until(() => lab.answers().length);
    assert.deepEqual(lab.answers(), ['已完成']);
    assert.equal(lab.inputs.length, 1);
    assert.equal(lab.traces.filter(row => row.key === 'audit').length, 1);
    assert.ok(!lab.events.some(event => event.mode === 'paused'));
  }
});

test('Esc cancels foreground polling without planning or sending input', async t => {
  let scans = 0;
  const lab = fixture(t, {
    view() {
      scans++;
      throw Object.assign(new Error('switch'), { code: 'NO_FOREGROUND' });
    },
  });
  lab.client.transcript({ id: 'a', revision: 1, text: '展开面板' });
  await until(() => scans === 2);
  lab.hooks.onTakeover('escape');
  await wait(550);
  assert.equal(lab.events.at(-1).type, 'stopped');
  assert.equal(scans, 2);
  assert.equal(lab.requests.length, 0);
  assert.equal(lab.inputs.length, 0);
});

test('an applied edit cannot be replayed even on a changed screen', async t => {
  const lab = fixture(t, {
    changes: input => [add(input, 'act')],
    decide: (_, i) => ({
      ...click, kind: 'type', value: '内容', effect: 'edit', control: '', previous: i === 1 ? 'none' : 'applied',
      retain: i === 1 ? '原文' : '来自重复提案',
    }),
  });
  lab.client.text('输入内容');
  await until(() => lab.requests.at(-1)?.context.feedback?.replan);
  assert.deepEqual(lab.inputs, [{ kind: 'type', text: '内容' }]);
  assert.ok(lab.requests[2].frame);
  assert.equal(lab.requests[2].context.feedback.attempts, 1);
  assert.equal(lab.requests[2].context.memory.retained.text, '原文');
  assert.ok(lab.traces.filter(row => row.value?.reason === 'unconfirmed-repeat').length >= 3);
});

test('a receipt can extend time only once, even when later checks keep reporting it as applied', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const lab = fixture(t, {
    view: page,
    decide(_, i) {
      now += 25000;
      if (i === 1) return click;
      if (i === 2) return { ...click, kind: 'image', previous: 'applied' };
      return { ...click, kind: 'wait', previous: 'applied' };
    },
  });
  lab.client.text('翻页');
  await until(() => lab.traces.some(row => row.key === 'replan' && row.value.reason === 'budget'));
  assert.equal(lab.traces.filter(row => row.key === 'progress').length, 1);
  assert.equal(lab.inputs.length, 1);
});

test('a foreground switch while waiting rechecks the pending input without dispatching twice', async t => {
  const lab = fixture(t, {
    sample() { throw Object.assign(new Error('switch'), { code: 'STALE_FOREGROUND' }); },
    decide({ context }, step) {
      if (!context.receipt) return click;
      if (step === 2) return { ...click, kind: 'wait', previous: 'unclear' };
      return done('已打开', 'applied');
    },
  });
  lab.client.text('打开应用');
  await until(() => lab.answers().length);
  assert.deepEqual(lab.answers(), ['已打开']);
  assert.equal(lab.inputs.length, 1);
  assert.equal(lab.requests.at(-1).context.receipt.step, 1);
  assert.equal(lab.requests.at(-1).context.scene.id, 3);
});

test('waiting on a single receipt replans after twelve fruitless observations and takes a fresh check', async t => {
  const lab = fixture(t, {
    view: page,
    decide({ context }) {
      if (!context.receipt) return click;
      if (context.feedback?.replan) return done('已加载', 'applied');
      return { ...click, kind: 'wait', previous: 'applied' };
    },
  });
  lab.client.text('翻页等到加载结束');
  await until(() => lab.answers().length, 1000);
  assert.deepEqual(lab.answers(), ['已加载']);
  assert.ok(lab.traces.some(row => row.key === 'replan' && row.value.reason === 'budget'));
  assert.ok(!lab.events.some(event => event.mode === 'paused'));
  assert.equal(lab.requests.at(-1).context.scene.id, 15);
  assert.equal(lab.requests.at(-1).context.receipt.step, 1);
  assert.equal(lab.inputs.length, 1);
});

test('the decision model can recall compacted results while the idle queue stays silent', async t => {
  const lab = fixture(t, {
    changes: input => [add(input, 'history')],
    decide: (_, i) => done('结果' + i),
  });
  for (let i = 1; i <= 12; i++) {
    lab.client.text('回顾' + i);
    await until(() => lab.answers().length === i);
  }
  const { history, historySummary } = lab.requests.at(-1).context;
  assert.deepEqual(historySummary, [{ id: 'G1', text: '回顾1', fact: '结果1' }]);
  assert.equal(history.length, 10);
  assert.equal(history.at(-1).fact, '结果11');
  await wait(20);
  assert.equal(lab.requests.length, 12);
});

test('one utterance completes dependent work and a fresh screen answer without more semantic calls', async t => {
  const lab = fixture(t, {
    changes: () => [add('进入'), add('读屏', 'screen', ['G1'])],
    decide: (_, i) => [click, done('面板已出现', 'applied'), done('结果 7654')][i - 1],
  });
  lab.client.text('进入读屏');
  await until(() => lab.answers().length);
  assert.deepEqual(lab.answers(), ['结果 7654']);
  assert.deepEqual(lab.words, ['进入读屏']);
  assert.equal(lab.inputs.length, 1);
  assert.deepEqual(lab.requests.map(request => request.context.stage), ['start', 'verify', 'answer']);
  assert.equal(lab.requests[0].frame, undefined);
  const observed = lab.requests[1].context;
  assert.equal(observed.receipt.action.name, '入口');
  assert.equal(observed.changes.appeared[0].name, '面板');
  assert.equal(observed.changes.disappeared[0].name, '入口');
  assert.equal(lab.requests[2].frame.id, 3);
  assert.equal(lab.requests[2].context.receipt, undefined);
  assert.equal(lab.requests[2].context.history[0].fact, '面板已出现');
  assert.deepEqual(lab.traces.filter(row => row.key === 'observe').map(row => row.value.source), ['uia', 'uia', decisionModel]);
  assert.ok(lab.events.every(event => !event.type.includes('audio')));
});

test('a provisional structural proposal needs an exact stable clause and semantic approval', async t => {
  const lab = fixture(t, { decide: (_, i) => i === 1 ? click : done('已展开', 'applied') });
  lab.client.transcript({ id: 'a', revision: 1, text: '', tail: '展开，接着' });
  await until(() => lab.requests.length === 1);
  assert.deepEqual(lab.words, []);
  assert.equal(lab.inputs.length, 0);
  lab.client.transcript({ id: 'a', revision: 2, text: '展开', tail: '，接着' });
  await until(() => lab.answers().length);
  assert.equal(lab.inputs.length, 1);
  assert.equal(lab.requests.length, 2);
  assert.ok(lab.traces.some(row => row.key === 'early'));
});

test('a provisional suffix denial before physical dispatch revokes the pending navigation', async t => {
  const verdict = Promise.withResolvers();
  const decision = Promise.withResolvers();
  const reviewStarted = Promise.withResolvers();
  const lab = fixture(t, {
    verdict(input) {
      reviewStarted.resolve(input.暂定尾部);
      return verdict.promise;
    },
    decide: () => decision.promise,
  });
  lab.client.transcript({ id: 'a', revision: 1, text: '打开计算器' });
  await until(() => lab.requests.length === 1);
  lab.client.transcript({ id: 'a', revision: 2, text: '打开计算器', tail: '，等等别打开' });
  assert.equal(await reviewStarted.promise, '，等等别打开');
  verdict.resolve({ verdict: 'block' });
  await until(() => lab.requests[0].signal.aborted);
  decision.resolve(click);
  await wait(20);
  assert.deepEqual(lab.inputs, []);
  assert.equal(lab.traces.some(row => row.key === 'receipt'), false);
});

test('navigation can dispatch during suffix review and a late denial preserves the receipt and stops further input', async t => {
  for (const status of ['dispatched', 'unknown']) {
    const verdict = Promise.withResolvers();
    const decision = Promise.withResolvers();
    const receipt = Promise.withResolvers();
    const reviewStarted = Promise.withResolvers();
    const lab = fixture(t, {
      verdict(input) {
        reviewStarted.resolve(input.暂定尾部);
        return verdict.promise;
      },
      after: () => receipt.promise,
      decide: () => decision.promise,
    });
    lab.client.transcript({ id: 'a', revision: 1, text: '打开计算器' });
    await until(() => lab.requests.length === 1);
    lab.client.transcript({ id: 'a', revision: 2, text: '打开计算器', tail: '，等等别打开' });
    assert.equal(await reviewStarted.promise, '，等等别打开');
    decision.resolve(click);
    await until(() => lab.inputs.length === 1);
    verdict.resolve({ verdict: 'block' });
    await until(() => lab.requests[0].signal.aborted);
    receipt.resolve({ status, accepted: true, dispatchedAt: 100, completedAt: 101 });
    await until(() => lab.traces.some(row => row.key === 'receipt' && row.value.status === status));
    await wait(20);
    assert.equal(lab.inputs.length, 1, status);
    assert.equal(lab.traces.filter(row => row.key === 'receipt').length, 1, status);
    lab.client.close();
  }
});

test('a preview can use an equivalent native pattern once its exact clause is confirmed', async t => {
  const lab = fixture(t, {
    featureSet: 'native', view: panels, changes: () => [add('展开甲')],
    decide: (_, i) => i === 1 ? click : { ...done('已展开', 'applied'), native: '' },
  });
  lab.client.transcript({ id: 'a', revision: 1, text: '', tail: '展开甲，接着' });
  await until(() => lab.requests.length === 1);
  assert.equal(lab.inputs.length, 0);
  lab.client.transcript({ id: 'a', revision: 2, text: '展开甲', final: true });
  await until(() => lab.inputs.length);
  assert.ok(lab.traces.some(row => row.key === 'early'));
  assert.deepEqual(lab.inputs, [{ kind: 'click', controlId: 'c1', native: 'expand' }]);
});

test('an ASR rewrite cancels a preview and pure history never borrows a screen', async t => {
  const lab = fixture(t, {
    changes: input => [add(input, 'history')],
    decide: (_, i) => i === 1 ? click : done('尚未操作'),
  });
  lab.client.transcript({ id: 'a', revision: 1, text: '', tail: '展开，接着' });
  await until(() => lab.requests.length === 1);
  lab.client.transcript({ id: 'a', revision: 2, text: '刚才做了什么', final: true });
  await until(() => lab.answers().length);
  assert.ok(lab.requests[0].signal.aborted);
  assert.equal(lab.requests[1].context.scene, undefined);
  assert.deepEqual(lab.answers(), ['尚未操作']);
  assert.deepEqual(lab.inputs, []);
});

test('a correction during planning drops an old response even if the request ignores abort', async t => {
  const slow = Promise.withResolvers();
  const lab = fixture(t, {
    changes: input => input === '打开' ? [add(input)] : [{ ...add(input, 'screen'), op: 'revise:G1' }],
    decide: (_, i) => i === 1 ? slow.promise : done('仅查看'),
  });
  lab.client.text('打开');
  await until(() => lab.requests.length === 1);
  lab.client.text('改为只看');
  await until(() => lab.requests[0].signal.aborted);
  slow.resolve(click);
  await until(() => lab.answers().length);
  assert.deepEqual(lab.answers(), ['仅查看']);
  assert.equal(lab.inputs.length, 0);
});

test('takeover during dispatch preserves a partial receipt, and resume verifies before any new input', async t => {
  const late = Promise.withResolvers();
  const lab = fixture(t, {
    decide: (_, i) => i === 1 ? click : done('已打开', 'applied'),
    after: () => late.promise,
  });
  lab.client.text('打开');
  await until(() => lab.inputs.length);
  lab.hooks.onTakeover('takeover');
  late.resolve({ status: 'unknown' });
  await wait(10);
  assert.equal(lab.requests.length, 1);
  lab.client.resume();
  await until(() => lab.answers().length);
  assert.equal(lab.requests[1].context.receipt.status, 'unknown');
  assert.equal(lab.inputs.length, 1);
  assert.equal(lab.requests[1].context.scene.id, 2);
});

test('a preempting task does not inherit or clear another target’s outstanding input', async t => {
  const late = Promise.withResolvers();
  const lab = fixture(t, {
    changes: input => input === '进入' ? [add(input)] : [{ ...add(input), op: 'prepend' }],
    decide({ context }, i) {
      if (i === 1) return { ...click, retain: '原目标的现场' };
      if (i === 2) return late.promise;
      if (context.goal.id === 'G2') return done('已经展开');
      return done('已进入', 'applied');
    },
  });
  lab.client.text('进入');
  await until(() => lab.requests.length === 2);
  lab.client.text('先展开');
  await until(() => lab.requests[1].signal.aborted);
  late.resolve(click);
  await until(() => lab.answers().length === 2);
  assert.equal(lab.requests[2].context.receipt, undefined);
  assert.equal(lab.requests[2].context.memory, undefined);
  assert.equal(lab.requests[3].context.receipt.goal, 'G1');
  assert.equal(lab.requests[3].context.memory.retained.text, '原目标的现场');
  assert.equal(lab.inputs.length, 1);
});

test('a new independent request queues while the decision model is busy and does not invalidate the first', async t => {
  const slow = Promise.withResolvers();
  const lab = fixture(t, {
    changes: input => [add(input, 'screen')],
    decide: (_, i) => i === 1 ? slow.promise : done('第二项'),
  });
  lab.client.text('看顶部');
  await until(() => lab.requests.length === 1);
  lab.client.text('再看下方');
  await until(() => lab.events.some(event => event.pending === 1));
  assert.equal(lab.requests[0].signal.aborted, false);
  slow.resolve(done('第一项'));
  await until(() => lab.answers().length === 2);
  assert.deepEqual(lab.answers(), ['第一项', '第二项']);
});

test('invalid plans and a disputed image result cause a fresh observation, without duplicating input', async t => {
  const lab = fixture(t, {
    decide: (_, i) => [
      { ...click, kind: 'scroll' }, { ...click, kind: 'image' },
      { ...click, control: '', points: [{ x: 34, y: 45 }] }, done('已完成', 'applied'), done('重新确认', 'applied'),
    ][i - 1],
    verify: () => ({ result: 'mismatch', evidence: '无法看到' }),
  });
  lab.client.text('操作');
  await until(() => lab.answers().length);
  assert.equal(lab.inputs.length, 1);
  assert.equal(lab.requests[1].context.feedback.status, 'rejected');
  assert.equal(lab.requests[4].context.feedback.result, 'mismatch');
  assert.deepEqual(lab.answers(), ['重新确认']);
});

test('one broken decision reobserves the current receipt, consecutive failures pause without replay', async t => {
  for (const repeated of [false, true]) {
    const lab = fixture(t, {
      decide(_, i) {
        if (i === 1) return click;
        if (i === 2 || repeated) throw Object.assign(new Error('中断'), { code: 'REOBSERVE_DECISION' });
        return done('已打开', 'applied');
      },
    });
    lab.client.text('打开面板');
    await until(() => lab.answers().length);
    assert.equal(lab.inputs.length, 1);
    assert.equal(lab.requests.length, 3);
    assert.equal(lab.requests[2].context.receipt.step, 1);
    assert.equal(lab.requests[2].context.scene.id, 3);
    assert.equal(lab.answers()[0] === '已打开', !repeated);
    assert.equal(lab.events.some(event => event.mode === 'paused'), repeated);
  }
});

test('an unavailable decision retains its task, and stop cancels a late retry', async t => {
  const retry = Promise.withResolvers();
  const lab = fixture(t, {
    decide(_, i) {
      if (i === 1) throw new Error('offline');
      return retry.promise;
    },
  });
  lab.client.text('打开');
  await until(() => lab.events.some(event => event.mode === 'paused'));
  lab.client.resume();
  await until(() => lab.requests.length === 2);
  assert.equal(lab.requests[1].context.goal.id, 'G1');
  lab.hooks.onTakeover('escape');
  retry.resolve(click);
  await wait(10);
  assert.ok(lab.events.some(event => event.type === 'stopped'));
  assert.equal(lab.inputs.length, 0);
});

test('new speech during independent verification cannot publish a premature answer or lose a receipt', async t => {
  const gate = Promise.withResolvers();
  const patch = Promise.withResolvers();
  let verifying = 0;
  const lab = fixture(t, {
    propose: input => input === '打开' ? { changes: [add(input)] } : patch.promise,
    decide({ context }, i) {
      if (i === 1) return { ...click, kind: 'image' };
      if (!context.receipt) return { ...click, control: '', points: [{ x: 30, y: 30 }] };
      return done('面板已打开', 'applied');
    },
    verify() {
      verifying++;
      return gate.promise;
    },
  });
  lab.client.transcript({ id: 'a', revision: 1, text: '打开' });
  await until(() => verifying);
  lab.client.transcript({ id: 'a', revision: 2, text: '打开，然后输入' });
  await until(() => lab.words.length === 2);
  gate.resolve({ result: 'match', evidence: '可见面板' });
  await wait(10);
  assert.deepEqual(lab.answers(), []);
  patch.resolve({ changes: [{ op: 'wait', kind: 'none', task: '', requires: [], quote: '，然后输入' }] });
  await until(() => lab.answers().length);
  assert.equal(lab.inputs.length, 1);
  assert.deepEqual(lab.answers(), ['面板已打开']);
});

test('an independent match prevents a visual edit replay when the planner insists it failed', async t => {
  const lab = fixture(t, {
    supportsDeliberation: true,
    changes: text => [add(text, 'act')],
    view(count, frame) {
      frame.data = Buffer.alloc(40000, count);
      return { controls: [] };
    },
    auditAction: () => ({ result: 'match', evidence: '已新增一行' }),
    decide(_, i) {
      if (i > 3) return { ...click, kind: 'ask', previous: 'unclear', value: '请确认行数' };
      return {
        ...click, control: '', points: [{ x: 35, y: 35 }], effect: 'edit',
        previous: i === 1 ? 'none' : 'absent', expect: '新增一行',
      };
    },
  });
  lab.client.text('只新增一行');
  await until(() => lab.answers().length);
  assert.ok(lab.traces.some(row => row.key === 'audit' && row.value.status === 'match'));
  assert.equal(lab.inputs.length, 1);
});

test('a destination can be selected as a new source only after visual change and an independent selection check', async t => {
  for (const verdict of ['match', 'unknown', 'unchanged']) {
    let selections = 0;
    const lab = fixture(t, {
      changes: text => [add(text, 'act')],
      view(count, frame) {
        frame.data = Buffer.alloc(40000, count && verdict !== 'unchanged' ? 255 : 0);
        return { controls: [] };
      },
      auditAction({ selection }) {
        if (selection) selections++;
        return { result: verdict === 'unknown' ? 'unknown' : 'match', evidence: '当前位置可见对象' };
      },
      decide(_, i) {
        const pick = { ...click, control: '', points: [{ x: 55, y: 50 }] };
        if (i === 1) return { ...pick, effect: 'edit', expect: '移入新对象' };
        if (i === 2) return { ...pick, previous: 'applied', expect: '仅选中刚放置的对象' };
        return { ...click, kind: 'ask', value: '检查当前位置', previous: 'unclear' };
      },
    });
    lab.client.text('将对象放入框中并重新选中');
    await until(() => lab.answers().length);
    assert.equal(selections, verdict === 'unchanged' ? 0 : 1);
    assert.equal(lab.inputs.length, verdict === 'match' ? 2 : 1);
  }
});

test('a selection audit uses the proposed point and the original receipt in the same cropped view', async t => {
  let checked;
  const lab = fixture(t, {
    changes: text => [add(text, 'act')],
    view(count, frame) {
      const bounds = { x: -800, y: 60, width: 800, height: 600 };
      Object.assign(frame, { width: 800, height: 600, bounds, data: Buffer.alloc(800 * 600 * 4, count * 100) });
      return { controls: [{ role: 'Image', id: 'c1', x: 300, y: 100, width: 320, height: 320 }] };
    },
    auditAction({ receipt, selection }) {
      checked = { receipt, selection };
      return { result: 'match', evidence: '新位置上可见对象' };
    },
    decide(_, i) {
      if (i === 1) return { ...click, kind: 'image' };
      if (i === 2) return { ...click, control: '', points: [{ x: 400, y: 220 }], effect: 'edit', expect: '放入' };
      if (i === 3) return { ...click, control: '', points: [{ x: 148, y: 164 }], previous: 'applied', expect: '选中' };
      return { ...click, kind: 'ask', previous: 'unclear', value: '已选中，接下来呢？' };
    },
  });
  lab.client.text('放入后再选中');
  await until(() => lab.answers().length);
  assert.ok(checked);
  assert.equal(checked.receipt.action.x, 140);
  assert.equal(checked.receipt.action.y, 160);
  assert.deepEqual(checked.selection.point, { x: 148, y: 164 });
  assert.deepEqual(lab.inputs.map(({ x, y }) => [x, y]), [[400, 220], [408, 224]]);
});

test('a completed wait is not a selection verdict for the object that just appeared', async t => {
  const checks = [];
  const lab = fixture(t, {
    changes: text => [add(text, 'act')],
    view(count, frame) {
      frame.data = Buffer.alloc(40000, count ? 255 : 0);
      return { controls: [] };
    },
    auditAction({ waitingFor, selection }) {
      checks.push(waitingFor ? 'wait' : selection ? 'select' : 'other');
      return { result: 'match', evidence: '可见已放入的对象' };
    },
    decide(_, i) {
      const pick = { ...click, control: '', points: [{ x: 24, y: 60 }] };
      if (i === 1) return { ...pick, effect: 'edit', expect: '放入新对象' };
      if (i <= 3) return { ...click, kind: 'wait', previous: 'applied', pending: '等待加载' };
      if (i === 4) return { ...pick, previous: 'applied', expect: '选中加载后的新对象' };
      return { ...click, kind: 'ask', previous: 'unclear', value: '确认下一步' };
    },
  });
  lab.client.text('放入后等待加载，再选中刚放入的对象');
  await until(() => lab.answers().length);
  assert.deepEqual(checks, ['wait', 'select']);
  assert.equal(lab.inputs.length, 2);
});

test('a rejected re-selection can give way to a different object after a verified placement', async t => {
  const lab = fixture(t, {
    changes: text => [add(text, 'act')],
    view(count, frame) {
      frame.data = Buffer.alloc(40000, count ? 255 : 0);
      return { controls: [] };
    },
    auditAction: () => ({ result: 'mismatch', evidence: '原处无法选中' }),
    decide(_, i) {
      const pick = { ...click, control: '', points: [{ x: 24, y: 60 }] };
      if (i === 1) return { ...pick, effect: 'edit', expect: '放入新对象' };
      if (i === 2) return { ...click, kind: 'wait', previous: 'applied', pending: '等待下一步' };
      if (i === 3) return { ...pick, previous: 'applied', expect: '选中这个对象' };
      if (i === 4) return { ...pick, previous: 'applied', points: [{ x: 82, y: 60 }], expect: '选择另一对象' };
      return { ...click, kind: 'ask', previous: 'unclear', value: '确认放置位置' };
    },
  });
  lab.client.text('放好后继续选择下一项');
  await until(() => lab.answers().length);
  assert.deepEqual(lab.inputs.map(input => input.x), [24, 82]);
  assert.equal(lab.traces.filter(event => event.key === 'progress').length, 1);
});

test('alternating canvas inputs can advance a distant panel only with independently verified changes', async t => {
  for (const mode of ['confirmed', 'disputed', 'speck']) {
    const lab = fixture(t, {
      view(count, frame) {
        frame.data = Buffer.alloc(40000);
        if (mode === 'speck') frame.data.fill(255, 30000 + count * 4, 30004 + count * 4);
        else frame.data.fill(255, 72 * 400, (72 + count * 3) * 400);
        return { controls: [] };
      },
      auditAction: () => ({ result: mode === 'disputed' ? 'mismatch' : 'match', evidence: '查看下方进度' }),
      decide({ context }) {
        const step = context.receipt?.step ?? 0;
        if (step === 8) return done('八步已完成', 'applied');
        return { ...click, control: '', points: [{ x: step % 2 ? 82 : 11, y: 35 }],
          previous: step ? 'applied' : 'none', expect: '底部进度增加' };
      },
    });
    lab.client.text('交替切换直到底部填满八格');
    if (mode === 'confirmed') {
      await until(() => lab.answers().length);
      assert.equal(lab.inputs.length, 8);
      assert.deepEqual(lab.answers(), ['八步已完成']);
      assert.equal(lab.traces.filter(event => event.key === 'progress').length, 8);
    } else {
      await until(() => lab.requests.some(request => request.context.feedback?.replan));
      assert.ok(lab.inputs.length <= 4);
      assert.ok(!lab.traces.some(event => event.key === 'progress'));
      assert.ok(!lab.events.some(event => event.mode === 'paused'));
    }
  }
});

test('an independent mismatch prevents a false progress reset on the same visual evidence', async t => {
  const lab = fixture(t, {
    supportsDeliberation: true,
    view(count, frame) {
      frame.data = Buffer.alloc(40000, count);
      return { controls: [] };
    },
    auditAction: () => ({ result: 'mismatch', evidence: '只有高亮变化，面板没有打开' }),
    decide(_, i) {
      if (i > 3) return { ...click, kind: 'ask', previous: 'unclear', value: '请确认当前面板' };
      return {
        ...click, control: '', points: [{ x: 35, y: 35 }], previous: i === 1 ? 'none' : 'applied',
      };
    },
  });
  lab.client.text('打开面板');
  await until(() => lab.answers().length);
  assert.ok(lab.traces.some(row => row.key === 'audit' && row.value.status === 'mismatch'));
  assert.ok(!lab.traces.some(row => row.key === 'progress'));
  assert.ok(lab.requests.every(request => !request.context.memory?.progress));
});

test('a disputed click needs a new premise before editing but allows a fresh independent selection', async t => {
  const pick = { ...click, control: '', points: [{ x: 18, y: 50 }] };
  const lab = fixture(t, {
    changes: text => [add(text, 'act')],
    view(count, frame) {
      frame.data = Buffer.alloc(40000, count >= 2 ? 255 : 0);
      return { controls: [] };
    },
    auditAction: ({ finalClaim }) => finalClaim
      ? { result: 'match', evidence: '选中状态可见' }
      : { result: 'mismatch', evidence: '未见选中状态' },
    decide({ context }, i) {
      if (i === 1) return pick;
      if (context.receipt?.step === 2) return done('已选好', 'applied');
      if (i > 4) return { ...done('请检查', 'unclear'), kind: 'ask' };
      return { ...pick, previous: 'applied', points: [{ x: 80, y: 55 }],
        effect: i === 4 ? 'navigate' : 'edit',
        ...(i === 3 && { prerequisite: 'dependent' }),
        ...(i === 4 && { prerequisite: 'independent', expect: '重新选中候选项' }) };
    },
  });
  lab.client.text('选择一个可用对象');
  await until(() => lab.answers().length);
  const resolutions = lab.traces.filter(row => row.key === 'resolution').map(row => row.value);
  assert.deepEqual(resolutions.map(item => item.status), ['dispatched', 'audit-recheck', 'dependency', 'dispatched', 'done']);
  assert.deepEqual(resolutions.slice(1, 3).map(item => item.misses), [0, 1]);
  assert.equal(new Set(resolutions.map(item => item.proposalId)).size, resolutions.length);
  for (const proposal of lab.traces.filter(row => row.key === 'proposal')) {
    assert.equal(resolutions.filter(row => row.proposalId === proposal.value.proposalId).length, 1);
  }
  assert.deepEqual(lab.inputs.map(input => input.x), [18, 80]);
  assert.deepEqual(lab.traces.filter(row => row.key === 'progress').map(row => row.value.step), [2]);
  assert.deepEqual(lab.answers(), ['已选好']);
});

test('ordinary rejected proposals do not end the task and an inconclusive audit allows a new selection', async t => {
  const pick = { ...click, control: '', points: [{ x: 18, y: 50 }] };
  const lab = fixture(t, {
    changes: text => [add(text, 'act')],
    view(count, frame) {
      frame.data = Buffer.alloc(40000, count >= 2 ? 255 : 0);
      return { controls: [] };
    },
    auditAction: ({ finalClaim }) => finalClaim
      ? { result: 'match', evidence: '新的选择可见' }
      : { result: 'unknown', evidence: '无法确定上次修改的直接效果' },
    decide({ context }, i) {
      if (i === 1) return { ...pick, effect: 'edit' };
      if (context.receipt.step === 2) return done('已重新选好', 'applied');
      if (i < 6) return { ...pick, effect: 'edit', previous: 'applied', points: [{ x: 70, y: 25 }] };
      assert.equal(context.feedback.replan, true);
      return { ...pick, prerequisite: 'independent', previous: 'unclear', evidence: '当前可见另一项，尚未选中',
        points: [{ x: 82, y: 72 }], expect: '选中另一项' };
    },
  });
  lab.client.text('完成修改后准备下一个对象');
  await until(() => lab.answers().length);
  assert.deepEqual(lab.inputs.map(input => input.x), [18, 82]);
  assert.deepEqual(lab.answers(), ['已重新选好']);
  assert.ok(!lab.events.some(event => event.mode === 'paused'));
  assert.equal(lab.traces.filter(row => row.key === 'resolution' && row.value.status === 'dependency').length, 3);
  assert.ok(!lab.traces.some(row => row.key === 'progress' && row.value.step === 1));
});

test('a change during planning retires the stale candidate even if cancellation is ignored', async t => {
  const first = Promise.withResolvers();
  const watches = [];
  const lab = fixture(t, {
    watch(id, signal, changed) {
      const entry = { id, signal, changed, stopped: false };
      watches.push(entry);
      return () => {
        entry.stopped = true;
        return { samples: 2, reason: signal.reason };
      };
    },
    view: () => ({ controls: [] }),
    decide({ context }, i) {
      if (i === 1) return first.promise;
      if (context.receipt) return done('已展开', 'applied');
      return { ...click, control: '', points: [{ x: 70, y: 50 }] };
    },
  });
  lab.client.text('展开面板');
  await until(() => watches.length > 0);
  watches[0].changed('overlay');
  assert.equal(watches[0].signal.aborted, true);
  first.resolve({ ...click, control: '', points: [{ x: 20, y: 50 }] });
  await until(() => lab.answers().length);
  assert.deepEqual(lab.inputs.map(action => action.x), [70]);
  assert.equal(watches.length, 3);
  assert.ok(watches.every(entry => entry.stopped));
  assert.deepEqual(lab.traces.filter(row => row.key === 'resolution').map(row => row.value.status),
    ['stale', 'dispatched', 'done']);
});

test('a disputed input survives unrelated controls and cannot be replayed through the control tree', async t => {
  let observations = 0;
  const old = { ...click, control: '', points: [{ x: 20, y: 30 }] };
  const lab = fixture(t, {
    changes: text => [add(text, 'act')],
    view(_, frame) {
      frame.data = Buffer.alloc(40000);
      const controls = ++observations <= 2 ? [] : [
        { id: 'c1', role: 'Button', name: '同一位置', x: 10, y: 20, width: 20, height: 20 },
        { id: 'c2', role: 'Text', name: '无关计数 ' + observations },
      ];
      return { controls };
    },
    auditAction: () => ({ result: 'mismatch', evidence: '未选中' }),
    decide(_, i) {
      if (i === 1) return old;
      const edit = { ...old, effect: 'edit', previous: 'applied', points: [{ x: 80, y: 70 }] };
      if (i === 2) return edit;
      if (i === 3) return { ...edit, previous: 'absent', prerequisite: 'dependent' };
      if (i === 4) return { ...click, previous: 'absent', prerequisite: 'independent' };
      return { ...done('请检查选择', 'unclear'), kind: 'ask' };
    },
  });
  lab.client.text('选中对象后修改');
  await until(() => lab.answers().length);
  assert.equal(lab.inputs.length, 1);
  const outcomes = lab.traces.filter(row => row.key === 'resolution').map(row => row.value.status);
  assert.deepEqual(outcomes.slice(0, 3), ['dispatched', 'audit-recheck', 'dependency']);
  assert.ok(['audit-recheck', 'unconfirmed-repeat'].includes(outcomes[3]));
});

test('a completed commit is not repeated just because the next proposal uses a different input', async t => {
  const lab = fixture(t, {
    changes: text => [add(text, 'act')],
    view: page,
    auditAction: () => ({ result: 'match', evidence: '已登记当前修改' }),
    decide(_, i) {
      if (i === 1) return { ...click, effect: 'commit' };
      if (i === 2) return { ...click, effect: 'commit', previous: 'applied', kind: 'hotkey', control: '', value: 'Ctrl+S' };
      return done('已登记', 'applied');
    },
  });
  lab.client.text('登记这次修改');
  await until(() => lab.answers().length);
  assert.equal(lab.inputs.length, 1);
  assert.deepEqual(lab.answers(), ['已登记']);
  assert.ok(lab.traces.some(row => row.key === 'resolution' && row.value.status === 'uncertain-input'));
});

test('a contradicted edit can give way to an independent selection without counting as progress', async t => {
  const pick = { ...click, control: '', points: [{ x: 20, y: 45 }] };
  const lab = fixture(t, {
    changes: text => [add(text, 'act')],
    view(count, frame) {
      frame.data = Buffer.alloc(40000);
      return { controls: [] };
    },
    auditAction: () => ({ result: 'mismatch', evidence: '新状态未出现' }),
    decide(_, i) {
      if (i === 1) return { ...pick, effect: 'edit' };
      if (i === 2) return { ...pick, effect: 'edit', previous: 'applied', points: [{ x: 82, y: 45 }] };
      if (i === 3) return { ...pick, prerequisite: 'independent', previous: 'applied',
        points: [{ x: 68, y: 45 }], expect: '选中新的对象' };
      return { ...done('确认继续操作', 'unclear'), kind: 'ask' };
    },
  });
  lab.client.text('放置后选取下一项');
  await until(() => lab.answers().length);
  assert.deepEqual(lab.inputs.map(input => input.x), [20, 68]);
  assert.ok(lab.traces.some(row => row.key === 'resolution' && row.value.status === 'audit-recheck'));
  assert.ok(!lab.traces.some(row => row.key === 'progress'));
});

test('the watch still rejects a focus change after ignoring another broad repaint', async t => {
  let changed;
  const lab = fixture(t, {
    view: () => ({ controls: [] }),
    watch(id, signal, callback) {
      changed = callback;
      return () => ({ samples: 2, reason: signal.reason });
    },
    decide({ context }, i) {
      if (i === 1) changed('overlay');
      if (i === 2) {
        assert.equal(changed('overlay'), false);
        changed('focus');
      }
      if (context.receipt) return done('已选中', 'applied');
      return { ...click, control: '', points: [{ x: 20 * i, y: 50 }] };
    },
  });
  lab.client.text('选中当前对象');
  await until(() => lab.answers().length);
  assert.deepEqual(lab.inputs.map(input => input.x), [60]);
  assert.deepEqual(lab.traces.filter(row => row.key === 'replan').map(row => row.value.reason), ['overlay', 'focus']);
});

test('a late visual audit cannot authorize stale input and is rechecked on a new scene', async t => {
  const audit = Promise.withResolvers();
  let pending;
  const lab = fixture(t, {
    watch(id, signal, changed) {
      pending = { signal, changed };
      return () => ({ samples: 1, reason: signal.reason });
    },
    view(count, frame) {
      frame.data = Buffer.alloc(40000);
      return { controls: [] };
    },
    decide(_, i) {
      if (i > 2) return { ...done('请确认目标', 'unclear'), kind: 'ask' };
      return { ...click, control: '', points: [{ x: i === 1 ? 10 : 70, y: 40 }], previous: i === 1 ? 'none' : 'applied' };
    },
    auditAction() {
      pending.changed('focus');
      return audit.promise;
    },
  });
  lab.client.text('依次打开面板');
  await until(() => pending?.signal.aborted);
  audit.resolve({ result: 'match', evidence: '已打开' });
  await until(() => lab.answers().length);
  assert.equal(lab.inputs.length, 1);
  assert.equal(lab.requests[2].context.receipt.step, 1);
  assert.ok(!lab.traces.some(t => t.key === 'progress'));
});

test('an uncertain submission cannot be retried by proposing a different input path', async t => {
  for (const status of ['dispatched', 'unknown']) {
    const observation = { samples: 2, arrived: true, localChanged: false, remoteChanged: true };
    const lab = fixture(t, {
      view: page,
      changes: text => [add(text, 'act')],
      after: () => ({ status, accepted: true, verificationPending: status === 'unknown', observation }),
      decide(_, i) {
        if (i === 1) return { ...click, effect: 'commit', expect: '保存成功' };
        if (i === 2) return { ...click, effect: 'commit', previous: 'absent', kind: 'hotkey', control: '', value: 'Ctrl+S' };
        return { ...done('请检查保存结果', 'unclear'), kind: 'ask' };
      },
    });
    lab.client.text('保存本次修改');
    await until(() => lab.answers().length);
    assert.equal(lab.inputs.length, 1);
    assert.deepEqual(lab.requests[1].context.receipt.observation, observation);
    assert.ok(lab.traces.some(row => row.key === 'resolution' && row.value.status === 'uncertain-input'));
  }
});

test('a delivered final action can finish after the dialog closes without a second proof of persistence', async t => {
  const lab = fixture(t, {
    changes: text => [add(text, 'apply')],
    view(count, frame) {
      frame.foreground = count === 1 ? 'dialog' : 'editor';
      return count === 1
        ? { rootOwner: 'editor', title: '另存为', controls: [{ id: 'c1', role: 'Button', name: '保存' }] }
        : { title: '草稿', controls: [{ id: 'c1', role: 'Edit', name: '正文' }] };
    },
    decide(_, i) {
      if (i === 1) return { ...click, kind: 'hotkey', control: '', value: 'Ctrl+S', expect: '另存为' };
      if (i === 2) return { ...click, previous: 'applied', effect: 'commit', expect: '保存成功' };
      return { ...done('已执行保存操作。', 'applied'), evidence: '目标为桌面，保存对话框已关闭，返回正文' };
    },
    auditAction: () => ({ result: 'unknown', evidence: '对话框已关闭，画面无法证明落盘' }),
  });
  lab.client.text('然后给我保存到桌面');
  await until(() => lab.answers().length);
  assert.deepEqual(lab.answers(), ['已执行保存操作。']);
  assert.equal(lab.inputs.length, 2);
  assert.ok(lab.requests[2].frame);
  assert.ok(!lab.traces.some(row => row.key === 'audit'));
  assert.ok(!lab.events.some(event => event.mode === 'paused'));
});

test('a reply to the local confirmation advances the current dialog without replaying the original save', async t => {
  const question = '桌面上已有草稿.txt。是否替换它？';
  const lab = fixture(t, {
    changes: text => text === '替换它' ? [{ ...add(text, 'none'), op: 'approve:G1', task: '' }]
      : [add(text, 'apply')],
    view(count, frame) {
      frame.foreground = ['save-dialog', 'confirmation-dialog', 'editor'][count];
      return { rootOwner: 'editor', title: frame.foreground, uia: { status: 'available', modal: count < 2 },
        controls: count === 0 ? [{ id: 'c1', role: 'Button', name: '保存' }] : count === 1 ? [
          { id: 'c1', role: 'Button', name: '是' }, { id: 'c2', role: 'Button', name: '否' },
          { id: 'c3', role: 'Text', name: '草稿.txt已存在。' },
        ] : [] };
    },
    decide({ context, schema }) {
      const fields = schema.properties.facts ? { facts: [] } : {};
      if (!context.receipt) return { ...click, effect: 'commit', expect: '保存', ...fields };
      if (context.scene.title === 'editor') return { ...done('已替换草稿.txt', 'applied'), ...fields };
      if (context.goal.clarification) return { ...click, effect: 'commit', previous: 'applied', expect: '确认框关闭', ...fields };
      return { ...done(question, 'applied'), kind: 'ask', effect: 'commit', ...fields };
    },
    auditAction: () => ({ result: 'unknown', evidence: '未见落盘证据' }),
  });
  lab.client.text('保存到桌面');
  await until(() => lab.answers().length);
  assert.deepEqual(lab.answers(), [question]);
  assert.equal(lab.inputs.length, 1);
  lab.client.text('替换它');
  await until(() => lab.answers().length > 1 || lab.events.some(event => event.mode === 'paused'));
  assert.deepEqual(lab.answers(), [question, '已替换草稿.txt']);
  assert.equal(lab.inputs.length, 2);
  assert.ok(!lab.events.some(event => event.mode === 'paused'));
  assert.ok(!lab.traces.some(row => row.key === 'audit'));
});

test('a new target or a plain revision cannot use the previous confirmation to submit', async t => {
  for (const changed of [true, false]) {
    const question = '是否替换草稿.txt？';
    let changedTarget = false;
    const lab = fixture(t, {
      changes(text) {
        if (text === '保存到桌面') return [add(text, 'apply')];
        return changed ? [{ ...add(text, 'none'), op: 'approve:G1', task: '' }]
          : [{ ...add(text, 'apply'), op: 'revise:G1', task: '另存为副本.txt' }];
      },
      view(count, frame) {
        frame.foreground = count ? 'confirmation-dialog' : 'save-dialog';
        return { rootOwner: 'editor', uia: { status: 'available', modal: true },
          controls: count ? [{ id: 'c1', role: 'Button', name: '是' },
            { id: 'c2', role: 'Text', name: changedTarget ? '报告.txt已存在。' : '草稿.txt已存在。' }]
            : [{ id: 'c1', role: 'Button', name: '保存' }] };
      },
      decide({ context, schema }) {
        const fields = schema.properties.facts ? { facts: [] } : {};
        if (!context.receipt) return { ...click, effect: 'commit', ...fields };
        if (context.goal.clarification) return { ...click, effect: 'commit', previous: 'applied', ...fields };
        return { ...done(question, 'applied'), kind: 'ask', effect: 'commit', ...fields };
      },
      auditAction: () => ({ result: 'unknown', evidence: '未见落盘证据' }),
    });
    lab.client.text('保存到桌面');
    await until(() => lab.answers().length);
    assert.deepEqual(lab.answers(), [question]);
    changedTarget = changed;
    lab.client.text(changed ? '替换它' : '别替换，另存为副本.txt');
    await until(() => lab.answers().length > 1);
    assert.equal(lab.inputs.length, 1);
    if (changed) assert.match(lab.answers()[1], /确认窗口已经变化/u);
  }
});

test('applying a local preference can finish on the same window after its modal closes', async t => {
  const lab = fixture(t, {
    changes: text => [add(text, 'apply')],
    view(count, frame) {
      frame.foreground = 'editor';
      return { uia: { modal: !count } };
    },
    decide: (_, i) => i === 1 ? { ...click, effect: 'commit', facts: [] } : { ...done('已应用设置', 'applied'), facts: [] },
    auditAction: () => ({ result: 'unknown', evidence: '无法回读配置' }),
  });
  lab.client.text('应用当前设置');
  await until(() => lab.answers().length);
  assert.deepEqual(lab.answers(), ['已应用设置']);
  assert.equal(lab.inputs.length, 1);
  assert.ok(!lab.traces.some(row => row.key === 'audit'));
});

test('a foreground gap while closing an owned dialog waits for a fresh view without repeating the commit', async t => {
  const lab = fixture(t, {
    changes: text => [add(text, 'apply')],
    view(count, frame) {
      if (frame.id === 2) throw Object.assign(new Error('switch'), { code: 'NO_FOREGROUND' });
      frame.foreground = count ? 'editor' : 'dialog';
      return { rootOwner: 'editor' };
    },
    decide: ({ context }) => context.receipt ? done('已执行保存操作', 'applied') : { ...click, effect: 'commit' },
    auditAction: () => ({ result: 'unknown', evidence: '画面无法证明落盘' }),
  });
  lab.client.text('保存副本');
  await until(() => lab.answers().length);
  assert.deepEqual(lab.answers(), ['已执行保存操作']);
  assert.equal(lab.inputs.length, 1);
  assert.ok(lab.requests[1].frame);
  assert.ok(!lab.traces.some(row => row.key === 'audit'));
});

test('a local commit does not skip checks on ambiguous delivery, blockers or required results', async t => {
  for (const reason of ['unknown', 'pending', 'unrelated', 'modal', 'menu', 'unchanged', 'verify', 'dependency']) {
    let audits = 0;
    const lab = fixture(t, {
      changes: text => reason === 'dependency' ? [add('保存', 'apply'), add('再打开', 'act', ['G1'])]
        : [add(text, reason === 'verify' ? 'act' : 'apply')],
      view(count, frame) {
        frame.foreground = count && reason !== 'unchanged' ? 'editor' : 'dialog';
        frame.menu = count && reason === 'menu';
        return { rootOwner: reason === 'unrelated' ? 'other' : 'editor', uia: { modal: reason === 'modal' } };
      },
      after: () => ({ status: reason === 'unknown' ? 'unknown' : 'dispatched', accepted: true,
        verificationPending: reason === 'pending' || reason === 'unknown' }),
      decide({ context, schema }) {
        const fields = schema.properties.facts ? { facts: [] } : {};
        if (!context.receipt) return { ...click, effect: 'commit', ...fields };
        if (!context.feedback) return { ...done('已操作', 'applied'), ...fields };
        return { ...click, kind: 'ask', previous: 'unclear', value: '请确认当前结果', ...fields };
      },
      auditAction() {
        audits++;
        return { result: 'mismatch', evidence: '当前状态有冲突' };
      },
    });
    lab.client.text(reason === 'dependency' ? '保存再打开' : '保存');
    await until(() => lab.answers().length);
    assert.equal(audits, 1, reason);
    assert.equal(lab.inputs.length, 1, reason);
    assert.deepEqual(lab.answers(), ['请确认当前结果'], reason);
  }
});

test('an accepted but unconfirmed commit explains that delivery is pending without replaying it', async t => {
  const lab = fixture(t, {
    view: page,
    changes: text => [add(text, 'act')],
    after: () => ({ status: 'unknown', accepted: true, verificationPending: true,
      observation: { samples: 1, arrived: true } }),
    decide: (_, i) => ({ ...click, effect: 'commit', previous: i === 1 ? 'none' : 'absent', expect: '保存成功' }),
  });
  lab.client.text('保存本次修改');
  await until(() => lab.events.some(event => event.type === 'status' && event.mode === 'paused'));
  assert.equal(lab.inputs.length, 1);
  assert.ok(lab.requests[1].context.receipt.accepted);
  assert.equal(lab.requests[1].context.receipt.verificationPending, true);
  const message = lab.answers().at(-1);
  assert.match(message, /已送达/);
  assert.match(message, /待确认/);
  assert.doesNotMatch(message, /上次输入结果不明/);
  assert.ok(lab.traces.some(row => row.key === 'resolution' && row.value.status === 'uncertain-input'));
});

test('a deliberation limit after repeated misses allows one fresh fast observation before pausing', async t => {
  let limitedFrame;
  const lab = fixture(t, {
    supportsDeliberation: true,
    view(count, frame) {
      frame.data = Buffer.alloc(40000, count >= 2 ? 255 : 0);
      return { controls: [] };
    },
    auditAction: ({ finalClaim }) => finalClaim
      ? { result: 'match', evidence: '面板已打开' }
      : { result: 'mismatch', evidence: '当前仍在首页' },
    decide({ frame, context, deliberate }, i) {
      if (i > 8) return { ...click, kind: 'ask', previous: 'unclear', value: '请确认是否继续' };
      if (deliberate) {
        limitedFrame = frame.id;
        throw Object.assign(new Error('超过推理预算'), { code: 'DELIBERATION_LIMIT' });
      }
      if (context.receipt?.step === 2) return done('面板已打开', 'applied');
      const retry = limitedFrame && frame.id !== limitedFrame;
      return {
        ...click, control: '', points: [{ x: retry ? 80 : 35, y: 35 }],
        ...(retry && { prerequisite: 'independent' }),
        previous: context.receipt ? 'absent' : 'none',
      };
    },
  });
  lab.client.text('打开面板');
  await until(() => lab.answers().length);
  assert.equal(lab.requests.filter(request => request.deliberate).length, 1);
  assert.deepEqual(lab.inputs.map(action => action.x), [35, 80]);
  assert.deepEqual(lab.answers(), ['面板已打开']);
});

test('a requested screen annotation follows its live target without dispatching any desktop input', async t => {
  let invalidate, stopped = 0;
  const lab = fixture(t, {
    changes: text => [add(text, 'screen')],
    decide: () => ({ ...done('入口在左侧'), kind: 'circle', points: [{ x: 10, y: 20 }, { x: 49, y: 59 }] }),
    watch(id, signal, changed, target) {
      if (!target) return () => ({ samples: 0 });
      assert.deepEqual(target, { unit: 'pixel', x: 30, y: 40 });
      invalidate = changed;
      return () => { stopped++; };
    },
  });
  const marks = () => lab.events.filter(event => event.type === 'desktop.pointer');
  lab.client.text('临时圈出左侧入口');
  await until(() => lab.answers().length);
  assert.deepEqual(lab.answers(), ['入口在左侧']);
  assert.deepEqual(marks(), [{ type: 'desktop.pointer', kind: 'annotation', shape: 'circle',
    x: 30, y: 40, width: 40, height: 40, label: '' }]);
  invalidate('focus');
  assert.equal(stopped, 1);
  assert.equal(marks().at(-1).shape, 'clear');
  lab.client.text('再帮我圈一次入口');
  await until(() => lab.answers().length === 2);
  lab.hooks.onYield(true, 'activity');
  assert.equal(stopped, 2);
  assert.equal(marks().at(-1).shape, 'clear');
  assert.deepEqual(lab.inputs, []);
});

test('annotation requires current pixels even when two stale readings agree, and plain answers do not annotate', async t => {
  const checks = [];
  const lab = fixture(t, {
    changes: text => [add(text, 'screen')],
    decide: ({ frame }) => frame.id <= 3
      ? { ...done('入口在左侧'), kind: 'point', points: [{ x: frame.id, y: 4 }] }
      : done('看到两个入口'),
    current(id, mode) {
      checks.push(mode);
      return mode === 'effect' || id >= 3;
    },
  });
  lab.client.text('临时指一下入口');
  await until(() => lab.answers().length);
  assert.deepEqual(checks, ['pixels', 'pixels', 'pixels']);
  lab.client.pause();
  lab.client.resume();
  lab.client.text('能看到几个入口？');
  await until(() => lab.answers().length === 2);
  const marks = lab.events.filter(event => event.type === 'desktop.pointer');
  assert.deepEqual(marks.map(event => event.shape), ['point', 'clear']);
  assert.equal(marks[0].x, 3);
  assert.deepEqual(lab.inputs, []);
});
