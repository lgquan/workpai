import assert from 'node:assert/strict';
import test from 'node:test';
import { describeControls } from './marina-desktop-apps.mjs';
import { desktopCoverage, dispatchedButtons, focusedEditorAtClick, locationSource } from './marina-desktop-coverage.mjs';

const button = { role: 'Button', name: '展开详情', x: 220, y: 170, width: 80, height: 24 };
const document = { role: 'Document', name: '正文', x: 10, y: 100, width: 650, height: 480, key: '123' };
const goal = { kind: 'navigate', text: '点击展开详情' };

function inspect(items, scale = 1) {
  const bounds = { x: -1600, y: -300, width: 2400, height: 1200 };
  const frame = { id: 'v1', foreground: '42', width: bounds.width, height: bounds.height, bounds };
  const rows = describeControls(items.map((item, index) => ({
    enabled: true, key: 'item' + index, path: '/root', ...item,
    x: item.x * scale + bounds.x, y: item.y * scale + bounds.y,
    width: item.width * scale, height: item.height * scale,
  })), frame, { target: () => frame.foreground });
  const controls = rows.map(row => row.description);
  return {
    frame, title: '当前窗口', controls, focus: controls.find(item => item.focused),
    uia: { status: 'available', truncated: false, visited: items.length },
    identities: Object.fromEntries(rows.map(({ key, path, description }) => [description.id, { key, path }])),
  };
}

function click(evidence, x = 225, y = 172) {
  return { kind: 'click', evidence, action: { kind: 'click', x, y, unit: 'pixel' } };
}

test('a toolbar and system focus do not hide an opaque document or give it an unrelated target', () => {
  const view = inspect([
    { ...button, y: 5, name: '返回' },
    { ...button, y: 40, role: 'Edit', name: '地址', value: '首页', focused: true },
    document, { ...button, role: 'Image', path: '/root/123', name: '展开详情' },
  ]);
  assert.equal(desktopCoverage(view, goal), 'canvas');
  assert.equal(desktopCoverage(view, { ...goal, text: '点击返回' }), 'structured');
  assert.equal(locationSource(view, click('展开详情')), 'visual');
  assert.equal(desktopCoverage(view, goal, { action: click('').action, observation: { localChanged: true } }), 'changed');
});

test('a unique interactive label and several independently named expanders can use structure alone', () => {
  const view = inspect([document, { ...button, path: '/root/123' },
    { ...button, role: 'Group', name: '摘要', expansion: 'Collapsed', y: 230, path: '/root/123/9' }]);
  assert.equal(desktopCoverage(view, goal), 'structured');
  assert.equal(desktopCoverage(view, { ...goal, text: '展开详情和摘要' }), 'structured');
  assert.equal(desktopCoverage(view, { ...goal, text: '点绿色的' }), 'unknown');
  assert.equal(desktopCoverage(inspect([{ ...button, name: 'Edit' }]), { ...goal, text: 'Click credit' }), 'unknown');
  assert.equal(desktopCoverage(inspect([{ ...button, name: 'Ｅｄｉｔ' }]), { ...goal, text: 'Click Edit' }), 'structured');
});

test('a named group of expanders has structural coverage even when the document text is clipped', () => {
  const view = inspect([{ ...document, focused: true, valueTruncated: true },
    { ...document, role: 'Group', name: '明细区', key: 'group', path: '/root/123' },
    { ...button, expansion: 'Collapsed', path: '/root/123/group' },
    { ...button, expansion: 'Expanded', name: '配送', y: 222, path: '/root/123/group' }]);
  const expand = { ...goal, text: '打开明细区中所有项目' };
  assert.equal(desktopCoverage(view, expand), 'structured');
  view.controls.at(-1).expansion = undefined;
  assert.equal(desktopCoverage(view, expand), 'incomplete');
});

test('only a new focus in the uniquely named editor at the actual click can corroborate an unchanged pixel patch', () => {
  const editor = { ...button, name: '编号', role: 'Edit', focused: true };
  const view = inspect([editor]);
  const requested = { version: 3, text: '将编号填写到右侧窗口' };
  const receipt = { action: click('').action, status: 'dispatched', effect: 'navigate', version: 3,
    observation: { arrived: true, focusChanged: true } };
  assert.ok(focusedEditorAtClick(view, requested, receipt));
  assert.equal(focusedEditorAtClick(view, { ...requested, version: 4 }, receipt), false);
  assert.equal(focusedEditorAtClick(view, requested, { ...receipt, status: 'unknown' }), false);
  for (const list of [[editor, { ...editor, y: 290, focused: false }], [{ ...editor, x: 70 }],
    [{ ...editor, name: '备注' }], [{ ...editor, valueTruncated: true }], [editor, button]]) {
    assert.equal(focusedEditorAtClick(inspect(list), requested, receipt), false);
  }
});

test('only consecutive dispatched buttons for the current goal and window are retained in order', () => {
  const view = inspect([{ ...button, name: '甲', focused: true }, { ...button, role: 'Text', y: 30 },
    { ...button, role: 'Text', y: 65 }]);
  const goal = { id: 'G2', version: 3, kind: 'act' };
  const press = (step, name) => ({
    goal: goal.id, version: 3, step, title: view.title, status: 'dispatched',
    effect: 'edit', observation: { arrived: true }, action: { kind: 'click', role: 'Button', name },
  });
  const recent = [press(4, '甲'), press(5, '换列'), press(6, '甲')];
  const prior = recent.at(-1);
  for (const boundary of [{ version: 2 }, { title: '另一窗口' }, { status: 'unknown' }, { goal: 'G1' },
    { step: 1 }, { action: { kind: 'type', text: '内容' } }, { observation: { surfaceChanged: true } }]) {
    const records = [{ ...press(3, '旧'), ...boundary }, ...recent];
    assert.deepEqual(dispatchedButtons(view, goal, prior, '42', records), ['甲', '换列', '甲']);
  }
  assert.equal(dispatchedButtons(view, goal, prior, '41', recent), undefined);
  assert.equal(dispatchedButtons(view, goal, prior, '42', [prior]), undefined);
});

test('a panel with separate readouts can verify a button sequence from focus and live controls', () => {
  const key = { ...button, name: '甲', context: '面板', focused: true };
  const fields = [{ ...button, role: 'Text', name: '上一项 甲', y: 30 },
    { ...button, role: 'Text', name: '当前项 甲', y: 65 }];
  const view = inspect([key, ...fields]);
  const edit = { id: 'G2', version: 3, kind: 'act', text: '输入两段相同的内容' };
  const prior = { goal: 'G2', version: 3, step: 2, title: view.title, status: 'dispatched', effect: 'edit',
    action: { kind: 'click', role: 'Button', name: '甲', context: '面板' }, observation: { arrived: true } };
  const check = (panel, last = prior) => {
    const presses = dispatchedButtons(panel, edit, last, '42', [{ ...prior, step: 1 }, last]);
    return desktopCoverage(panel, edit, last, '42', presses);
  };
  assert.equal(check(view), 'structured');
  assert.equal(desktopCoverage(view, edit, prior, '42'), 'unknown');
  for (const change of [{ status: 'unknown' }, { effect: 'commit' }, { observation: {} }]) {
    assert.notEqual(check(view, { ...prior, ...change }), 'structured');
  }
  for (const change of [{ context: '其他面板' }, { name: '乙' }, { focused: false }, { enabled: false }]) {
    assert.notEqual(check(inspect([{ ...key, ...change }, ...fields])), 'structured');
  }
  assert.notEqual(check(inspect([key, { ...key, y: 225 }, ...fields])), 'structured');
  assert.notEqual(check(inspect([key, ...fields, document])), 'structured');
  assert.notEqual(check(inspect([key, fields[0], { ...fields[1], valueTruncated: true }])), 'structured');
  assert.equal(check({ ...view, uia: { ...view.uia, modal: true } }), 'ambiguous');
  assert.equal(check({ ...view, uia: { ...view.uia, truncated: true } }), 'incomplete');
});

test('requests about the screen, application launch and changed surfaces get a fresh image', () => {
  const view = inspect([button]);
  assert.equal(desktopCoverage(view, { ...goal, kind: 'screen' }), 'unknown');
  assert.equal(desktopCoverage(view, { ...goal, applicationOnly: true }), 'unknown');
  assert.equal(desktopCoverage(view, goal, undefined, '41'), 'changed');
  for (const prior of [{ title: '其他窗口' }, { action: { role: 'TabItem' } }, { observation: { surfaceChanged: true } }]) {
    assert.equal(desktopCoverage(view, goal, prior, '42'), 'changed');
  }
  view.frame.menu = true;
  assert.equal(desktopCoverage(view, goal), 'ambiguous');
  assert.equal(locationSource(view, click('展开详情')), 'ambiguous');
});

test('an incomplete tree or clipped editor cannot support an unqualified structural decision', () => {
  for (const state of [{ status: 'timeout' }, { status: 'unavailable' }, { status: 'empty' },
    { status: 'available', truncated: true }]) {
    const view = inspect([button]);
    view.uia = state;
    assert.equal(desktopCoverage(view, goal), 'incomplete');
    assert.equal(locationSource(view, click('展开详情')), 'visual');
  }
  const field = { ...button, name: '标题', role: 'Edit', value: '开头', focused: true };
  const prior = { status: 'dispatched', action: { name: field.name, role: field.role } };
  const edit = { kind: 'act', text: '接着输入一行' };
  assert.equal(desktopCoverage(inspect([field]), edit, prior), 'structured');
  for (const key of ['selectionTruncated', 'valueTruncated']) {
    assert.equal(desktopCoverage(inspect([{ ...field, [key]: true }]), edit, prior), 'incomplete');
  }
  assert.equal(desktopCoverage(inspect([{ ...button, enabled: false }]), goal), 'ambiguous');
});

test('same-name controls need the particular row, not their common ancestor or a nearby pixel', () => {
  const view = inspect([{ ...button, context: '记录 / 甲组' }, { ...button, context: '记录 / 乙组', y: 194 }]);
  assert.equal(desktopCoverage(view, goal), 'ambiguous');
  assert.equal(desktopCoverage(view, { ...goal, text: '乙组的展开详情' }), 'structured');
  assert.equal(locationSource(view, click('记录 / 展开详情', 255, 194)), 'ambiguous');
  assert.equal(locationSource(view, click('甲组的展开详情', 255, 194)), 'ambiguous');
  assert.equal(locationSource(view, click('乙组的展开详情', 255, 194)), 'fused');
  assert.equal(locationSource(view, click('乙组的展开详情', 300, 194)), 'visual');
});

test('a visual point cannot make two different label references unambiguous or promote disabled content', () => {
  const view = inspect([button, { ...button, name: '下一项', y: 210 }]);
  assert.equal(locationSource(view, click('已展开详情，继续点下一项')), 'ambiguous');
  assert.equal(locationSource(inspect([{ ...button, enabled: false }]), click(button.name)), 'ambiguous');
  assert.equal(locationSource(view, click(button.name, 219, 171)), 'visual');
});

test('a modal, overlapping actions and a sibling with a similar runtime path never merge', () => {
  const modal = { ...document, role: 'Window', key: 'dlg' };
  for (const items of [
    [modal, button],
    [document, { ...button, path: '/root/1234' }],
    [button, { ...button, x: 224, name: '其他' }],
    [{ ...button, key: 'p', role: 'ListItem', name: '记录' }, { ...button, path: '/root/p' }],
  ]) {
    const view = inspect(items);
    assert.equal(desktopCoverage(view, goal), 'ambiguous');
    assert.equal(locationSource(view, click('展开详情')), 'ambiguous');
  }
  assert.equal(desktopCoverage(inspect([modal, { ...button, path: '/root/dlg' }]), goal), 'structured');
});

test('frame-relative points retain exact physical locations at both scales on a negative-origin desktop', () => {
  for (const scale of [1, 1.5]) {
    const view = inspect([document, { ...button, path: '/root/123' }], scale);
    const decision = click('可见展开详情按钮', 226 * scale, 172 * scale);
    const original = structuredClone(decision);
    assert.equal(locationSource(view, decision), 'fused');
    assert.deepEqual(decision, original);
    assert.equal(locationSource(view, { ...decision, evidence: '另一个入口' }), 'ambiguous');
    assert.equal(locationSource(view, { ...decision, fromMarker: true }), 'marker');
    assert.equal(locationSource(view, { action: { controlId: 'c2' } }), 'structured');
    assert.equal(locationSource(view, { action: { native: 'invoke', controlId: 'c2' } }), 'native');
    assert.equal(locationSource(view, { action: { kind: 'drag', points: [decision.action], unit: 'pixel' } }), 'visual');
  }
});

test('legacy callers retain their old first-image criterion without inferring visual corroboration', () => {
  const view = { controls: [button] };
  assert.equal(desktopCoverage(view, { ...goal, text: '其他目标' }), 'structured');
  assert.equal(locationSource(view, click('展开详情')), 'visual');
  assert.equal(desktopCoverage({ controls: [{ role: 'Pane' }, { role: 'Document' }] }, goal), 'unknown');
  assert.equal(desktopCoverage(undefined, { kind: 'history' }), 'unknown');
});
