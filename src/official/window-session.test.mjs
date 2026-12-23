import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { createWindowPixels } from './window-pixels.mjs';
import { createWindowSession, matchControl, readWindowSnapshot } from './window-session.mjs';

function observation(...lines) {
  return readWindowSnapshot([
    { type: 'text', text: 'Provider status' },
    { type: 'text', text: JSON.stringify(lines.join('\n')) + '\n' },
  ]);
}

test('Windows UIA fields keep quoted names, UTF-16 ranges and action patterns separate', () => {
  const snapshot = observation(
    '- [42/19] Window "Test"',
    '  - [4/-1/19] Edit focused valueWritable=true "名称 \\"x\\"" = "A🌐中文" automationId="Title" selection=[1,2] patterns=["Value", "Text"]',
    '  - [42/13] Edit = "valueWritable=true" patterns=["Value"]',
    '  - [42/14] Button "patterns=[\\"Invoke\\"]"',
    '  - [42/15] Edit password valueWritable=true "secret" = "hidden" patterns=["Value"]',
    '  - [42/16] Edit isPassword=true "login" = "hidden"',
    '  - [42/17] Button disabled "Remove" patterns=["Invoke"]',
    '  - [42/18] Edit enabled=false "Disabled" patterns=["Value"]',
  );
  const controls = [...snapshot.rows.keys()];
  assert.equal(controls.length, 4);
  assert.equal(snapshot.truncated, false);
  assert.equal(controls[1].selectedText, '🌐');
  assert.equal(controls[1].name, '名称 "x"');
  assert.equal(controls[2].name, '');
  assert.deepEqual(controls[3].actions, []);
  assert.equal(matchControl(controls, { action: 'setValue', target: 'title' }).id, '4/-1/19');
  assert.throws(() => matchControl(controls, { action: 'invoke', target: 'Remove' }));
});

test('Windows selections away from the beginning preserve offset and length without copying partial text', () => {
  const snapshot = observation(
    '- [1] Edit "Field" = "The WorkPaiTest42 Sample" selection=[4,13] selectedText="WorkPaiTest42" patterns=["Text"]',
    '- [2] Edit = "The WorkPaiTest42 Sample" selection=[4,7] patterns=["Text"]',
    '- [3] Document "Page" selection=[9801,4] selectedText="🌐中文" patterns=["Text"]',
    '- [4] Edit = "abc" selection=[2,4] patterns=["Text"]',
    '- [5] Edit = "a🌐" selection=[1,1] patterns=["Text"]',
    '- [6] Edit = "example" selection=[2,4] selectedText="mp" patterns=["Text"]',
  );
  assert.deepEqual([...snapshot.rows.keys()].map(row => row.selectedText), [
    'WorkPaiTest42', 'WorkPai', '🌐中文', undefined, undefined, undefined,
  ]);
});

test('Windows scroll resolves a unique document and declines ambiguous controls or duplicate ids', () => {
  const snapshot = observation(
    '- [42/1] Document "Page" patterns=["Scroll"]',
    '- [42/2] List "Tabs" patterns=["Scroll"]',
    '- [42/3] Button "Add" patterns=["Invoke"]',
    '- [42/4] Button "Add" patterns=["Invoke"]',
    '[truncated: maxElements=4, maxDepth=30]',
  );
  const controls = [...snapshot.rows.keys()];
  assert.equal(snapshot.truncated, true);
  assert.equal(matchControl(controls, { action: 'scroll' }).name, 'Page');
  assert.equal(matchControl(controls, { action: 'scroll', target: 'Tabs' }).id, '42/2');
  assert.throws(() => matchControl(controls, { action: 'invoke', target: 'add' }));
  assert.throws(() => observation('- [42/5] Button "A"', '- [42/5] Button "B"'));
  assert.throws(() => readWindowSnapshot([{ type: 'text', text: 'not a snapshot' }]));
});

const inspectWindow = { action: 'inspect' };
const press = { action: 'invoke', target: 'Run' };
const controlledTree = [
  '- [2] Button "Run" automationId="Start" patterns=["Invoke"]',
  '- [3] Edit valueWritable=true "Label" = "prior" selection=[0,5] patterns=["Value"]',
  '- [4] ListItem selected=true "Row" patterns=["SelectionItem"]',
  '- [5] List "Items" patterns=["Scroll"]',
].join('\n');

// Execute the same code sent to the isolated DSH provider, with a simulated
// desktop, approval host and connection. No test needs global input.
function windowFixture(t, { controlled = true, title = 'Example', desktop } = {}) {
  const observed = {};
  const state = {
    tree: controlledTree, reads: 0, calls: [], revoked: 0, disposed: 0,
    desktop: desktop ?? { foreground: '42', foregroundPid: 999, tick: 1 },
    capabilities: { sessionLocked: false, systemInput: false },
  };
  function dispatch(...args) {
    state.calls.push(structuredClone(args));
    state.onDispatch?.();
    return { dispatched: true };
  }
  const session = createWindowSession({
    window: { title, hwnd: '42' }, controlled, onRevoke() { state.revoked++; },
  }, {
    validate() { if (state.replaced) throw new Error('Changed window'); },
    unlocked: () => !state.locked,
    activity: () => ({ ...state.desktop }),
    reviewInput() {
      if (!state.packets) return;
      return { poll: () => state.packets, close() { state.stoppedReview = true; } };
    },
    async open(_, signal, disconnect) {
      state.disconnect = disconnect;
      await state.onOpen?.(signal);
      return {
        async dispose() { state.disposed++; await state.cleanup; },
        async program(code, live) {
          live.throwIfAborted();
          const blocks = [];
          await runInNewContext('(async () => ' + code + ')()', {
            observed,
            cua: { getCapabilities: () => state.capabilities },
            win: {
              getAccessibilityTree() { state.reads++; return state.tree; },
              invoke: dispatch, performAction: dispatch,
            },
            inspect(text) { if (!state.lostReply) blocks.push({ type: 'text', text: text + '\n' }); },
          });
          live.throwIfAborted();
          return blocks;
        },
      };
    },
  });
  t.after(session.close);
  return { session, state, run: session.run };
}

test('controlled UIA exposes only four fixed, individually reviewed actions and reads back their state', async t => {
  const { session, state, run } = windowFixture(t);
  assert.deepEqual(Object.keys(session).sort(), ['close', 'run', 'withApproval']);
  const view = await run(inspectWindow);
  view.controls[0].name = 'Unreviewed';
  await assert.rejects(run({ ...press, target: 'Unreviewed' }, t.signal, () => true), { dispatched: false });
  await assert.rejects(run(press), { dispatched: false });
  assert.equal(state.calls.length, 0);
  const before = [];
  function approve(control, signal) {
    assert.ok(!signal.aborted);
    state.desktop = { foreground: '10', foregroundPid: process.ppid, tick: state.desktop.tick + 1, clicking: true };
    assert.equal('selectedText' in control, false);
    before.push(control);
    return true;
  }
  const value = '"; win.invoke("2"); //';
  for (const step of [press, { action: 'setValue', target: 'Label', value },
    { action: 'select', target: 'Row' }, { action: 'scroll', target: 'Items', direction: 'up' }]) {
    const result = await run(step, t.signal, approve);
    assert.equal(result.dispatched, true);
    assert.equal(result.controls.length, 4);
  }
  assert.deepEqual(state.calls, [['2'], ['3', 'Value.SetValue', value], ['4', 'SelectionItem.Select'],
    ['5', 'Scroll.Scroll', { horizontalAmount: 'NoAmount', verticalAmount: 'LargeDecrement' }]]);
  assert.equal(before[0].automationId, 'Start');
  assert.equal(before[1].value, 'prior');
  assert.equal(before[2].selected, true);
  assert.equal(state.reads, 9);
});

test('controlled inspection rejects sensitive, empty or partial trees before returning their contents', async t => {
  assert.throws(() => windowFixture(t, { title: '账号登录' }), { code: 'WINDOW_HANDOFF_REQUIRED' });
  for (const row of ['Edit password "Name"', 'Edit isPassword=true', 'Edit sensitive',
    'Edit disabled "验证码"', 'Edit automationId="txtPassword"',
    'Edit focused valueWritable=true "ProbeText" = unavailable automationId="4720388" patterns=["Value"]']) {
    const { state, session, run } = windowFixture(t);
    state.tree += '\n- [6] ' + row;
    await assert.rejects(run(inspectWindow), { code: 'WINDOW_HANDOFF_REQUIRED', dispatched: false });
    await session.close();
    assert.equal(state.disposed, 1);
    assert.equal(state.revoked, 1);
  }
  for (const tree of ['', controlledTree + '\n[truncated: maxElements]', 'unparseable']) {
    const { state, session, run } = windowFixture(t);
    state.tree = tree;
    await assert.rejects(run(inspectWindow), { dispatched: false });
    await session.close();
  }
  const { state, run } = windowFixture(t);
  state.tree = '- [1] Edit valueWritable=true "Label" = "unavailable" patterns=["Value"]';
  assert.equal((await run(inspectWindow)).controls[0].value, 'unavailable');
});

test('denial, takeover, lock, expired consent and changed controls stop before dispatch', async t => {
  for (const change of [
    state => { state.desktop.escape = true; },
    state => { state.desktop.tick++; },
    state => { state.desktop.foreground = '55'; },
    state => { state.replaced = true; },
    state => { state.locked = true; },
    state => { state.capabilities.systemInput = true; },
    state => { state.capabilities.sessionLocked = true; },
    state => { state.tree += '\n- [6] Text "Different status"'; },
    state => { state.tree += '\n[truncated: maxElements]'; },
    (_, controller) => controller.abort(),
    state => state.disconnect(),
  ]) {
    const { state, run, session } = windowFixture(t);
    const controller = new AbortController();
    await run(inspectWindow);
    await assert.rejects(run(press, controller.signal, () => { change(state, controller); return true; }), { dispatched: false });
    assert.deepEqual(state.calls, []);
    await session.close();
    assert.equal(state.disposed, 1);
    assert.equal(state.revoked, 1);
  }
  const { state, run } = windowFixture(t);
  await run(inspectWindow);
  assert.deepEqual(await run(press, t.signal, () => 'yes'), { status: 'skipped' });
  assert.equal(state.reads, 1);
  assert.equal(state.disposed, 1);
  assert.deepEqual(state.calls, []);
});

test('the idle monitor cancels an open approval before a late answer, even after the desktop is restored', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
  for (const [reason, interrupt] of [
    ['Alt+Tab', state => { state.desktop = { foreground: '99', tick: 2, switching: true }; }],
    ['target click', state => { state.packets.buttons = true; }],
    ['Esc on the approval card', state => {
      state.desktop = { foreground: '10', foregroundPid: process.ppid, tick: 2, escape: true };
    }],
    ['locked desktop', state => { state.locked = true; }],
    ['minimized or closed window', state => { state.replaced = true; }],
  ]) {
    const { state, session, run } = windowFixture(t);
    state.packets = {};
    await run(inspectWindow);
    const pending = Promise.withResolvers();
    const answer = Promise.withResolvers();
    const result = run(press, t.signal, (_, signal) => {
      pending.resolve(signal);
      return answer.promise;
    });
    const consent = await pending.promise;
    assert.equal(consent.aborted, false, reason);
    const original = state.desktop;
    interrupt(state);
    t.mock.timers.tick(1000);
    assert.equal(consent.aborted, true, reason);
    assert.equal(state.stoppedReview, true, reason);
    Object.assign(state, { desktop: original, packets: {}, locked: false, replaced: false });
    answer.resolve(true);
    await assert.rejects(result, { dispatched: false });
    await assert.rejects(run(inspectWindow));
    await assert.rejects(session.withApproval(assert.fail, t.signal));
    await session.close();
    assert.deepEqual(state.calls, [], reason);
    assert.equal(state.disposed, 1, reason);
    assert.equal(state.revoked, 1, reason);
  }
});

test('a missing receipt, failed read-back or lost connection cannot replay an uncertain write', async t => {
  for (const fail of [state => { state.lostReply = true; }, state => { state.tree = ''; }, state => state.disconnect()]) {
    const { state, session, run } = windowFixture(t);
    await run(inspectWindow);
    state.onDispatch = () => fail(state);
    await assert.rejects(run(press, t.signal, () => true), error => error.dispatched !== false && /结果不明/u.test(error.message));
    await assert.rejects(run(press, t.signal, () => true));
    await assert.rejects(run(inspectWindow));
    await session.close();
    assert.deepEqual(state.calls, [['2']]);
    assert.equal(state.disposed, 1);
  }
});

test('a screenshot must pass both checks against the original snapshot, without refreshing write permission', async t => {
  for (const when of ['before', 'after', 'missing', 'sensitive']) {
    const { state, session, run } = windowFixture(t);
    await run(inspectWindow);
    await assert.rejects(session.withApproval(async (_, verify) => {
      if (when === 'before') state.tree += '\n- [6] Text "New"';
      if (when === 'sensitive') state.tree += '\n- [6] Edit password';
      if (when !== 'missing') {
        // Desktop approval IPC converts pre-capture validation errors into a
        // boolean refusal. A mandatory handoff must survive this conversion.
        try { await verify(); } catch { return { status: 'skipped' }; }
      }
      if (when === 'after') state.tree += '\n- [6] Text "Updated"';
      return { png: 'frame' };
    }, t.signal), when === 'sensitive' ? { code: 'WINDOW_HANDOFF_REQUIRED' } : /窗口|截图/u);
    await assert.rejects(run(press, t.signal, () => true));
    assert.deepEqual(state.calls, []);
    await session.close();
  }
  const { state, session, run } = windowFixture(t);
  await run(inspectWindow);
  assert.deepEqual(await session.withApproval(async (_, verify) => {
    state.tree = state.tree.replace('Button', 'Button focused');
    await verify();
    return { png: 'frame' };
  }, t.signal), { png: 'frame' });
  assert.equal(state.reads, 3);
  await run(press, t.signal, () => true);
  assert.equal(state.reads, 5);
  await session.withApproval(() => ({ status: 'skipped' }), t.signal);
  assert.equal(state.reads, 5);
});

test('a timed-out connection is cancelled and a late provider cannot observe the target', async t => {
  const { state, session, run } = windowFixture(t);
  const controller = new AbortController();
  const connecting = Promise.withResolvers();
  const opened = Promise.withResolvers();
  state.onOpen = signal => { connecting.resolve(signal); return opened.promise; };
  const pending = run(inspectWindow, controller.signal);
  const provider = await connecting.promise;
  controller.abort(new DOMException('Expired', 'TimeoutError'));
  assert.equal(provider.aborted, true);
  opened.resolve();
  await assert.rejects(pending, { name: 'TimeoutError', dispatched: false });
  await session.close();
  assert.equal(state.disposed, 1);
  assert.equal(state.reads, 0);
});

test('only confirmed motion can reach the approval card while the target is foreground', async t => {
  for (const extra of [{ keyboard: true }, { buttons: true }, { unknown: true }, {}]) {
    const { state, session, run } = windowFixture(t);
    state.packets = { moved: true, ...extra };
    await run(inspectWindow);
    const action = run(press, t.signal, () => { state.desktop.tick++; return true; });
    if (Object.keys(extra).length) {
      await assert.rejects(action, { dispatched: false });
      assert.deepEqual(state.calls, []);
    } else {
      await action;
      assert.deepEqual(state.calls, [['2']]);
    }
    assert.equal(state.stoppedReview, true);
    await session.close();
  }
});

test('exclusive control lasts through cleanup and the approval host has no input exemption outside approval', async t => {
  const { state, session, run } = windowFixture(t, { desktop: { foreground: '100', foregroundPid: process.ppid, tick: 1 } });
  const cleanup = Promise.withResolvers();
  state.cleanup = cleanup.promise;
  await run(inspectWindow);
  assert.throws(() => windowFixture(t), /已有窗口/u);
  assert.throws(() => windowFixture(t, { controlled: false }), /已有窗口/u);
  state.desktop.tick++;
  await assert.rejects(run(inspectWindow));
  const closing = session.close();
  assert.throws(() => windowFixture(t), /已有窗口/u);
  cleanup.resolve();
  await closing;
  assert.equal(state.disposed, 1);
  const legacy = windowFixture(t, { controlled: false });
  assert.equal(typeof legacy.session.clickPoint, 'function');
  await legacy.run(inspectWindow);
  await legacy.run(press);
  assert.deepEqual(legacy.state.calls, [['2']]);
});

test('CUA may bring the approved window to the foreground on the first read, even without physical input', async t => {
  const { state, run } = windowFixture(t, { desktop: { foreground: '100', foregroundPid: process.ppid, tick: 1 } });
  state.onOpen = () => { state.desktop.foreground = '42'; };
  await run(inspectWindow);
  assert.equal(state.revoked, 0);
});

// Exercise the exact, fixed CUA programs without granting desktop access.
async function pixelFixture(format = 'png', blank = false) {
  const { default: sharp } = await import('sharp');
  const frame = { width: 240, height: 180, attachmentId: 'first' };
  const image = sharp({ create: { width: frame.width, height: frame.height, channels: 3, background: 'white' } })
    .composite([{ top: blank ? 0 : 90, left: 16, input: {
      create: { width: 60, height: 30, channels: 3, background: 'green' },
    } }]);
  const data = await image.toFormat(format).toBuffer();
  const block = { type: 'image', mimeType: 'image/' + format, data: data.toString('base64') };
  const capabilities = { sessionLocked: false, systemInput: false, coordinateSpace: 'screenshot-pixels' };
  const target = { title: 'Color', windowId: '42', isOnScreen: true, bounds: { x: 80, y: 50, width: 300, height: 225 } };
  const clicks = [];
  const observed = {};
  const signal = new AbortController().signal;
  const pixels = createWindowPixels();
  async function program(code, live) {
    live.throwIfAborted();
    const blocks = [{ type: 'text', text: 'Provider status' }];
    await runInNewContext(`(async () => ${code})()`, {
      observed,
      subject: { hwnd: '42', title: 'Color' },
      cua: { getCapabilities: () => capabilities },
      app: { getWindows: () => [target] },
      win: {
        getScreenshot: () => frame,
        click(point) {
          clicks.push([...point]);
          return { dispatched: true };
        },
      },
      inspect(value) { blocks.push(value === frame ? block : { type: 'text', text: value + '\n' }); },
    });
    return blocks;
  }
  return {
    block, frame, target, capabilities, clicks, clear: pixels.clear,
    capture: () => pixels.capture(program, signal),
    click: (x = 0, y = 179) => pixels.clickPoint(program, { x, y }, signal),
  };
}

test('a single reviewed image allows one exact screenshot-pixel click', async () => {
  for (const format of ['png', 'jpeg', 'webp']) {
    const fixture = await pixelFixture(format);
    const { data, ...info } = await fixture.capture();
    assert.ok(Buffer.isBuffer(data));
    assert.deepEqual(info, { width: 240, height: 180, mediaType: format === 'png' ? 'image/png' : 'image/jpeg' });
    assert.deepEqual(await fixture.click(), { dispatched: true });
    await assert.rejects(fixture.click());
    assert.deepEqual(fixture.clicks, [[0, 179]]);
  }
});

test('changed, expired, invalidated and out-of-frame pixel requests fail closed', async t => {
  const fixture = await pixelFixture();
  await assert.rejects(fixture.click());
  for (const [x, y] of [[-1, 0], [240, 0], [0, 180], [1.5, 1], ['1', 1]]) {
    await fixture.capture();
    await assert.rejects(fixture.click(x, y));
    await assert.rejects(fixture.click());
  }
  await fixture.capture();
  fixture.clear();
  await assert.rejects(fixture.click());
  await fixture.capture();
  fixture.frame.attachmentId = 'updated';
  await assert.rejects(fixture.click(), /STALE_PREVIEW/u);
  await fixture.capture();
  fixture.target.bounds.width += 20;
  await assert.rejects(fixture.click(), /STALE_PREVIEW/u);
  await fixture.capture();
  fixture.capabilities.sessionLocked = true;
  await assert.rejects(fixture.click(), /UNAVAILABLE/u);
  fixture.capabilities.sessionLocked = false;
  await fixture.capture();
  fixture.target.title = 'Other';
  await assert.rejects(fixture.click(), /STALE_WINDOW/u);
  fixture.target.title = 'Color';
  await fixture.capture();
  const late = Date.now() + 30_000;
  t.mock.method(Date, 'now', () => late);
  await assert.rejects(fixture.click());
  assert.deepEqual(fixture.clicks, []);
});

test('a title bar, incorrect dimensions or an unexpected image encoding cannot create a preview', async () => {
  const blank = await pixelFixture('png', true);
  await assert.rejects(blank.capture(), /正文为空/u);
  const fixture = await pixelFixture();
  fixture.frame.width++;
  await assert.rejects(fixture.capture(), /尺寸/u);
  fixture.frame.width--;
  fixture.block.mimeType = 'image/jpeg';
  await assert.rejects(fixture.capture());
  fixture.block.data = '';
  await assert.rejects(fixture.capture());
  await assert.rejects(fixture.click());
  assert.deepEqual(fixture.clicks, []);
});
