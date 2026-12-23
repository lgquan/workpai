import assert from 'node:assert/strict';
import test from 'node:test';
import { planDesktopStep } from './marina-control-planner.mjs';

const proposal = {
  kind: 'click', effect: 'navigate', previous: 'none', evidence: '可见入口', expect: '菜单出现',
  control: 'c1', points: [], dx: 0, dy: 0, value: '', retain: '', pending: '',
};
function plan(overrides, options = {}) {
  return planDesktopStep({
    decide: () => ({ ...proposal, ...overrides }),
    goal: { kind: 'navigate', confirmed: true },
    view: { frame: { width: 1200, height: 800 }, controls: [{ id: 'c1' }, { id: 'c2', enabled: false }] },
    ...options,
  });
}

test('binds choices to controls from this scene and keeps raw pixels off the structural path', async () => {
  const result = await plan({}, {
    decide({ schema, frame }) {
      assert.equal(frame, undefined);
      assert.deepEqual(schema.properties.control.enum, ['', 'c1']);
      assert.equal(schema.properties.points.maxItems, 0);
      return proposal;
    },
  });
  assert.deepEqual(result.action, { kind: 'click', controlId: 'c1' });
  for (const control of ['c2', 'c99', 'c1: Menu', '']) await assert.rejects(plan({ control }));
  await assert.rejects(plan({ points: [{ x: 2, y: 1 }] }));
  await assert.rejects(plan({ control: '', points: [{ x: 240, y: 120 }] }));
});

test('navigation limits the effect schema and separates a current clause from the full correction', async () => {
  const goal = { kind: 'navigate', id: 'G2', text: '展开目录', source: '展开目录，',
    original: ['展开目录，然后打开文档。等等，改为向下翻页，别打开文档。'], confirmed: true };
  await plan({}, {
    goal,
    decide({ context, schema }) {
      assert.deepEqual(schema.properties.effect.enum, ['read', 'navigate']);
      assert.deepEqual(context.goal.original, goal.original);
      assert.deepEqual(context.currentTask, { id: goal.id, text: goal.text });
      return proposal;
    },
  });
  for (const effect of ['edit', 'commit']) {
    await assert.rejects(plan({ effect }, { goal }), { reason: 'invalid-combination' });
  }
  await plan({}, {
    goal: { ...goal, kind: 'act', original: [goal.source] },
    decide({ context, schema }) {
      assert.ok(schema.properties.effect.enum.includes('edit'));
      assert.equal(context.currentTask, undefined);
      return { ...proposal, effect: 'edit' };
    },
  });
});

test('panel readback uses current inputs instead of the prediction made before the last press', async () => {
  const receipt = { step: 3, effect: 'edit', action: { kind: 'click', role: 'Button', name: '甲' }, expect: '预期显示甲甲' };
  const memory = { observation: { pending: '还要输入甲' }, retained: { text: '分两段' } };
  const dispatchedButtons = ['甲', '换列', '甲'];
  for (const feedback of [undefined, { reason: '先检查上一个输入' }]) {
    await plan({}, {
      goal: { kind: 'act', confirmed: true }, receipt, memory, dispatchedButtons, feedback,
      decide({ context }) {
        assert.deepEqual(context.dispatchedButtons, dispatchedButtons);
        assert.equal(context.receipt.action.name, '甲');
        assert.equal(context.memory.retained.text, '分两段');
        assert.equal(context.memory.progress, undefined);
        assert.equal(context.receipt.expect, feedback ? receipt.expect : undefined);
        assert.equal(context.memory.observation, feedback ? memory.observation : undefined);
        if (feedback) assert.equal(context.feedback, feedback);
        return { ...proposal, previous: 'applied' };
      },
    });
  }
  assert.equal(receipt.expect, '预期显示甲甲');
  assert.equal(memory.observation.pending, '还要输入甲');
});

test('ordinary navigation prefers equivalent UIA controls, respecting physical requests and fresh fallback', async () => {
  const goal = { kind: 'navigate', confirmed: true, source: '打开预览' };
  const button = { id: 'c1', role: 'Hyperlink', name: '预览', patterns: ['invoke'] };
  const view = { frame: {}, uia: { status: 'available' }, controls: [button] };
  const options = { goal, view, features: { native: true } };
  const physical = { kind: 'click', controlId: 'c1' };
  assert.deepEqual((await plan({ native: '' }, options)).action, { ...physical, native: 'invoke' });
  for (const changes of [{ goal: { ...goal, original: ['请用鼠标点击预览'] } },
    { goal: { ...goal, clarification: { source: '请用鼠标点击' } } },
    { goal: { ...goal, clarification: { source: '点击', original: ['请用鼠标\n点击'] } } },
    { goal: { ...goal, source: '打开其他链接' } }, { feedback: { status: 'rejected' } },
    { view: { ...view, uia: { ...view.uia, truncated: true } } }, { features: {} }]) {
    assert.deepEqual((await plan({}, { ...options, ...changes })).action, physical);
  }
});

test('an edit-labelled disclosure click preserves its effect and uses the visible state, never a generic edit', async () => {
  const goal = { kind: 'act', confirmed: true, source: '展开目录' };
  const button = { id: 'c1', role: 'Button', name: '目录', expansion: 'Collapsed', patterns: ['expand'] };
  const view = { frame: {}, uia: { status: 'available' }, controls: [button] };
  const options = { goal, view, features: { native: true } };
  for (const native of ['', 'expand']) {
    const result = await plan({ native, effect: 'edit' }, options);
    assert.equal(result.effect, 'edit');
    assert.equal(result.action.native, 'expand');
  }
  assert.equal((await plan({ native: '', effect: 'commit' }, options)).action.native, undefined);
  await assert.rejects(plan({ native: 'expand', effect: 'commit' }, options));
  button.toggle = 'Off';
  assert.equal((await plan({ native: '', effect: 'edit' }, options)).action.native, undefined);
  await assert.rejects(plan({ native: 'expand', effect: 'edit' }, options));
});

test('the system pointer uses visible image pixels, independent of AI targets and monitor origin', async () => {
  const frame = { width: 100, height: 60, bounds: { x: -180, y: 30, width: 100, height: 60 } };
  for (const x of [-181, -180, -81, -80]) {
    await plan({}, {
      view: { frame, controls: [{ id: 'c1' }] }, systemPointer: { x, y: 40 }, image: true,
      decide({ context }) {
        assert.deepEqual(context.scene.systemPointer,
          x >= -180 && x < -80 ? { x: x + 180, y: 10, unit: 'pixel' } : undefined);
        return proposal;
      },
    });
  }
});

test('native edits bind to an explicit target, a desired binary state or a literal whole-field replacement', async () => {
  const box = { id: 'c1', name: '高对比度', role: 'CheckBox', toggle: 'Off', patterns: ['toggle'] };
  const edit = { id: 'c2', name: '标题', role: 'Edit', value: '旧标题', focused: true, patterns: ['setValue'] };
  const options = {
    goal: { kind: 'act', confirmed: true, source: '开启高对比度，把标题整段替换为周报' },
    features: { native: true },
    view: { frame: {}, uia: { status: 'available' }, controls: [box, edit], focus: edit },
  };
  const toggle = { native: 'toggleOn', effect: 'edit' };
  assert.equal((await plan(toggle, options)).action.native, 'toggle');
  await assert.rejects(plan({ ...toggle, native: 'toggleOff' }, options));
  const replace = { native: 'replaceAll', kind: 'type', control: 'c2', effect: 'edit', value: '周报' };
  assert.equal((await plan(replace, options)).action.native, 'setValue');
  await assert.rejects(plan({ ...replace, value: '月报' }, options));
  for (const view of [{ ...options.view, frame: { menu: true } },
    { ...options.view, uia: { status: 'available', modal: true } }]) {
    await assert.rejects(plan(toggle, { ...options, view }));
  }
  await assert.rejects(plan(toggle, { ...options, goal: { ...options.goal, original: ['请用鼠标'] } }));
});

test('accepts only exact in-frame physical pixel coordinates and supported input parameters', async () => {
  const point = { x: 1199, y: 799 };
  assert.deepEqual((await plan({ control: '', points: [point] }, { image: true })).action,
    { kind: 'click', unit: 'pixel', ...point });
  for (const x of [1200, -1, 0.3]) {
    await assert.rejects(plan({ control: '', points: [{ x, y: 0 }] }, { image: true }));
  }
  await assert.rejects(plan({ kind: 'hotkey', value: 'Ctrl+Alt+Space' }));
  await assert.rejects(plan({ kind: 'type', value: '\0' }));
  await assert.rejects(plan({ kind: 'scroll', dy: -11 }));
  await assert.rejects(plan({ kind: 'drag', control: '', points: [point] }, { image: true }));
  await assert.rejects(plan({ kind: 'click', extra: 'opaque' }));
  await assert.rejects(plan({ retain: '字'.repeat(301) }));
  await assert.rejects(plan({ pending: '字'.repeat(301) }));
});

test('invalid proposals provide bounded diagnostic codes and actionable feedback without quoting model output', async () => {
  const checks = [
    [{ expect: undefined }, {}, 'missing-field', /expect/u],
    [{ kind: 'ask' }, {}, 'missing-field', /具体问题/u],
    [{ control: 'opaque-control' }, {}, 'invalid-control', /当前可用控件/u],
    [{ points: [{ x: 2, y: 1 }] }, { image: true }, 'invalid-combination', /只能选一种/u],
    [{ control: '', points: [{ x: -1, y: 0 }] }, { image: true }, 'invalid-coordinate', /附图范围/u],
    [{ previous: 'applied' }, {}, 'invalid-prerequisite', /previous 必须为 none/u],
    [{ prerequisite: 'opaque-dependency' }, { recovering: true }, 'invalid-prerequisite', /independent、dependent 或 observe/u],
    [{ kind: 'hotkey', value: 'Ctrl+Alt+Space', control: '' }, {}, 'invalid-input', /保留快捷键/u],
    [{ 'opaque-field': 'opaque-content' }, {}, 'invalid-schema', /移除多余字段/u],
  ];
  for (const [reply, options, reason, message] of checks) {
    await assert.rejects(plan(reply, options), error => {
      assert.equal(error.code, 'INVALID_STEP');
      assert.equal(error.reason, reason);
      assert.match(error.message, message);
      assert.doesNotMatch(error.message, /opaque/u);
      return true;
    });
  }
});

test('questions, unconfirmed edits and unknown prior effects cannot cause native input', async () => {
  for (const kind of ['answer', 'history', 'screen']) {
    await assert.rejects(plan({}, { goal: { kind, confirmed: true } }));
  }
  await assert.rejects(plan({ effect: 'commit' }, { goal: { kind: 'navigate', confirmed: false } }));
  await assert.rejects(plan({ effect: 'commit' }));
  await assert.rejects(plan({ effect: 'edit' }));
  await assert.rejects(plan({ kind: 'type', value: '123' }, { goal: { kind: 'navigate', confirmed: false } }));
  await assert.rejects(plan({ previous: 'unclear' }, { receipt: { status: 'unknown' } }));
  await assert.rejects(plan({ kind: 'done', value: '已完成' }, { receipt: { status: 'dispatched' } }));
  await assert.rejects(plan({ kind: 'done', value: '已完成', evidence: '' }));
  await assert.rejects(plan({ kind: 'done', value: '已完成', previous: 'applied', pending: '等待结果' },
    { receipt: { status: 'dispatched' } }));
});

test('temporary screen annotations resolve current controls or image bounds without an input action', async () => {
  const view = {
    frame: { width: 1100, height: 720, bounds: { x: -1200, y: -60, width: 1100, height: 720 } },
    controls: [{ id: 'c1', x: 30, y: 40, width: 140, height: 32 }],
  };
  const goal = { kind: 'screen', confirmed: true, text: '圈出入口' };
  const options = { view, image: true, goal };
  const annotation = { effect: 'read', kind: 'circle', value: '左上角的入口' };
  const result = await plan(annotation, {
    ...options,
    decide({ schema, instructions }) {
      assert.equal(schema.properties.points.maxItems, 2);
      assert.ok(schema.properties.kind.enum.includes('circle'));
      assert.ok(!schema.properties.kind.enum.includes('click'));
      assert.match(instructions, /临时屏幕标注/u);
      return { ...proposal, ...annotation };
    },
  });
  assert.equal(result.kind, 'done');
  assert.equal(result.action, undefined);
  assert.equal(result.message, annotation.value);
  assert.deepEqual(result.annotation, {
    kind: 'annotation', shape: 'circle', x: -1100, y: -4, width: 140, height: 32, label: '',
  });
  const pixels = { ...annotation, kind: 'box', control: '', points: [{ x: 140, y: 70 }, { x: 41, y: 31 }] };
  assert.deepEqual((await plan(pixels, options)).annotation, {
    kind: 'annotation', shape: 'box', x: -1109, y: -9, width: 100, height: 40, label: '',
  });
  const label = { ...pixels, kind: 'label', points: [{ x: 0, y: 0 }] };
  assert.equal((await plan(label, options)).annotation.label, annotation.value);
  assert.equal((await plan({ ...label, kind: 'point' }, options)).annotation.x, -1200);
  assert.deepEqual((await plan({ ...annotation, kind: 'clear', control: '' }, options)).annotation,
    { kind: 'annotation', shape: 'clear' });
  assert.equal((await plan({ ...annotation, kind: 'done' }, options)).annotation, undefined);
  for (const change of [
    { control: 'c9' }, { effect: 'edit' }, { kind: 'clear' }, { points: pixels.points },
    { ...label, value: 'a'.repeat(49) }, { ...label, points: [{ x: 1100, y: 0 }] },
    { ...pixels, points: [{ x: -1, y: 1 }, { x: 2, y: 3 }] },
  ]) await assert.rejects(plan({ ...annotation, ...change }, options));
  for (const change of [{ image: false }, { goal: { ...goal, confirmed: false } },
    { goal: { ...goal, kind: 'act' } }, { goal: { ...goal, kind: 'answer' } }]) {
    await assert.rejects(plan(annotation, { ...options, ...change }));
  }
});

test('only a local marker retry constrains clicks, while full recovery allows current controls and other points', async () => {
  const width = 800, height = 600;
  const bounds = { x: 40, y: -600, width, height };
  const frame = { width, height, bounds, data: Buffer.alloc(width * height * 4) };
  const reference = { ...frame, data: Buffer.from(frame.data) };
  function putSquare(picture, x) {
    for (let row = 200; row < 230; row++) {
      const offset = (row * width + x) * 4;
      picture.data.fill(180, offset, offset + 120);
    }
  }
  putSquare(reference, 240);
  putSquare(frame, 360);
  const options = {
    view: { frame, controls: [{ role: 'Custom', x: 180, y: 150, width: 350, height: 300 }] },
    image: true, reference, recent: [], receipt: { action: { kind: 'click', unit: 'pixel', x: 470, y: 287 } },
    feedback: { avoidRepeat: true },
  };
  const selection = { ...proposal, control: '', previous: 'applied' };
  const result = await plan({}, {
    ...options,
    decide({ schema, markers }) {
      assert.equal(markers.length, 1);
      const kind = 'click_' + markers[0].id;
      assert.ok(schema.properties.kind.enum.includes(kind));
      return { ...selection, kind };
    },
  });
  assert.equal(result.action.kind, 'click');
  assert.equal(result.fromMarker, true);
  assert.ok(Math.abs(result.action.x - 375) <= 3);
  await assert.rejects(plan({ ...selection, kind: 'click_d99' }, options));
  await assert.rejects(plan({ ...selection, points: [{ x: 8, y: 121 }] },
    { ...options, feedback: undefined }), /超出操作区域/u);

  options.view.controls.push({ id: 'c3', role: 'Button' });
  const observed = [];
  const recover = {
    ...options, recovering: true, refresh: true, onEvidence: item => observed.push(item),
    memory: { progress: { step: 2 }, setbacks: [{ step: 3 }] },
  };
  const newPoint = { x: 740, y: 20 };
  const next = { ...selection, previous: 'absent', prerequisite: 'independent' };
  const elsewhere = await plan({}, {
    ...recover,
    decide({ schema, context, markers }) {
      assert.ok(schema.required.includes('prerequisite'));
      assert.equal(schema.properties.points.maxItems, 128);
      assert.equal(context.scene.detail, false);
      assert.equal(context.scene.inset.scale, 2);
      assert.equal(context.memory.progress.step, 2);
      assert.equal(context.memory.setbacks[0].step, 3);
      assert.ok(Math.abs(markers[0].x - 375) <= 3);
      return { ...next, points: [newPoint] };
    },
  });
  assert.deepEqual(elsewhere.action, { kind: 'click', unit: 'pixel', ...newPoint });
  assert.equal(elsewhere.prerequisite, 'independent');
  assert.equal(observed[0].cropped, false);
  assert.equal(observed[0].frame, frame);
  assert.equal(observed[0].beforeFrame, reference);
  assert.equal(observed[0].controls, 2);
  const marked = await plan({ ...next, control: 'd1' }, recover);
  assert.deepEqual(marked.action, result.action);
  assert.equal((await plan({ ...next, control: 'c3' }, recover)).action.controlId, 'c3');
  await assert.rejects(plan({ ...next, control: 'stale' }, recover), /当前可用控件/u);
});

test('recovery requires explicit independence for a reversible pointer step under uncertainty', async () => {
  const receipt = { status: 'dispatched', effect: 'navigate', action: { kind: 'click' } };
  const options = { recovering: true, receipt };
  const independent = { previous: 'unclear', prerequisite: 'independent' };
  assert.equal((await plan(independent, options)).action.controlId, 'c1');
  assert.equal((await plan({ previous: 'absent' }, options)).prerequisite, 'dependent');
  assert.equal((await plan({ previous: 'unclear', kind: 'wait' }, options)).prerequisite, 'observe');
  await assert.rejects(plan({ previous: 'unclear' }, options));
  await assert.rejects(plan({ ...independent, kind: 'key', value: 'Enter' }, options));
  await assert.rejects(plan({ ...independent, effect: 'edit' }, options));
  await assert.rejects(plan({ ...independent, prerequisite: 'observe' }, options));
  await assert.rejects(plan(independent, { ...options, receipt: { ...receipt, status: 'unknown' } }));
  await assert.rejects(plan(independent, { ...options, receipt: { ...receipt, effect: 'commit' } }));
});

test('a prior revision cannot provide stale pictures or pixel locations for recovery', async () => {
  const action = { kind: 'click', unit: 'pixel', x: 35, y: 35 };
  const observation = { arrived: true, remoteChanged: true, localChanged: false };
  const receipt = { goal: 'G', version: 1, status: 'dispatched', action, observation };
  await plan({}, {
    recovering: true, image: true, reference: { width: 1200, height: 800 },
    goal: { id: 'G', version: 2, kind: 'navigate', confirmed: true }, receipt,
    decide({ beforeFrame, detail, context }) {
      assert.equal(beforeFrame, undefined);
      assert.equal(detail, undefined);
      assert.deepEqual(context.receipt.action, { kind: 'click' });
      assert.deepEqual(context.receipt.observation, observation);
      return { ...proposal, kind: 'wait', previous: 'unclear', prerequisite: 'observe' };
    },
  });
});

test('a fresh plan retains verified progress and omits old frames and waiting assumptions', async () => {
  const frame = { id: 3, width: 100, height: 100 };
  const progress = { step: 1, evidence: '已打开面板' };
  await plan({}, {
    goal: { id: 'G', version: 2, kind: 'act', confirmed: true },
    view: { frame, controls: [{ id: 'c1', role: 'Button' }] }, image: true, recovering: true,
    receipt: { goal: 'G', version: 2, status: 'dispatched', effect: 'edit', action: { kind: 'click', unit: 'pixel', x: 20, y: 30 } },
    reference: { ...frame, id: 2 }, memory: { progress, observation: { pending: '等待旧面板' } },
    feedback: { replan: true },
    decide({ frame: current, beforeFrame, context }) {
      assert.equal(current, frame);
      assert.equal(beforeFrame, undefined);
      assert.equal(context.memory.progress, progress);
      assert.equal(context.memory.observation, undefined);
      assert.deepEqual(context.receipt.action, { kind: 'click' });
      return { ...proposal, previous: 'unclear', prerequisite: 'independent' };
    },
  });
});
