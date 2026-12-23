import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { inputText, keyboardBatch, pointerBatch } from './marina-desktop-batches.mjs';
import { physicalPoint, sameSurface, stableLanding, targetRadius } from './marina-desktop-frames.mjs';

const pointerKinds = new Set(['move', 'click', 'double_click', 'right_click', 'scroll', 'mouse_down', 'mouse_up', 'drag', 'drag_path']);
const keyboardKinds = new Set(['type', 'key', 'hotkey']);
const singleTarget = new Set(['click', 'double_click', 'right_click', 'move', 'scroll']);

function relative(frame, point) {
  return { x: point.x - frame.bounds.x, y: point.y - frame.bounds.y };
}

function center({ x, y, width, height }) {
  return { x: x + Math.floor(width / 2), y: y + Math.floor(height / 2) };
}

function requireUnobstructedTree(frame, uia) {
  if (frame.menu || uia?.status !== 'available' || uia.truncated || uia.modal) {
    throw new Error('控件树不完整，或当前有菜单、模态窗口。请重新观察。');
  }
}

export function checkView({ frame, origin }, fresh, native) {
  const status = native.status(fresh.foreground);
  if (!sameSurface(frame, fresh) || frame.focus !== fresh.focus || frame.menu !== fresh.menu ||
      status?.owner !== origin?.owner || status?.surface !== origin?.surface || status?.title !== origin?.title) {
    throw new Error('当前窗口或焦点已变化，请重新观察。');
  }
}

function sameControl(expected, actual) {
  if (!actual || actual.key !== expected.key || actual.path !== expected.path) return false;
  const before = expected.description, after = actual.description;
  return ['name', 'role', 'context', 'x', 'y', 'width', 'height', 'enabled', 'selected',
    'focused', 'value', 'valueTruncated', 'selection', 'selectionTruncated', 'selectionStart', 'toggle', 'expansion']
    .every(key => before[key] === after[key]);
}

function resolveControl(action, sample) {
  if (action.controlId == null) return;
  if (!singleTarget.has(action.kind) && !(action.kind === 'type' && action.native === 'setValue')) {
    throw new Error('当前操作不支持控件编号。');
  }
  const candidate = sample.controls?.find(item => item.description.id === action.controlId);
  if (!candidate?.box.enabled) throw new Error('控件不可用或已过期。');
  return candidate;
}

// Some expanders expose their state on a group and the clickable header
// on a child button. Clicking the centre of an expanded group may instead
// hit an unrelated control in its body. Require a unique, matching header.
function expansionHeader(group, controls) {
  const { role, expansion, name, x, y, width, height } = group.box;
  if (role !== 'Group' || !name || name.length >= 160 || !['Collapsed', 'Expanded'].includes(expansion)) return;
  const children = controls.filter(item => item.path === group.path + '/' + group.key &&
    item.box.role === 'Button' && item.box.name === name);
  if (children.length !== 1) return;
  const [header] = children;
  const button = header.box;
  if (button.enabled && button.toggle === (expansion === 'Expanded' ? 'On' : 'Off') &&
      button.x >= x && button.y >= y && button.x + button.width <= x + width &&
      button.y + button.height <= y + height) return header;
}

export function controlIdentities(frame, controls, uia) {
  return Object.fromEntries(controls.map(item => {
    const identity = { key: item.key, path: item.path };
    if (item.selectionContainer) identity.selectionContainer = item.selectionContainer;
    const header = !uia.truncated && expansionHeader(item, controls);
    if (header) identity.header = relative(frame, center(header.box));
    return [item.description.id, identity];
  }));
}

export function documentIdentity(items) {
  const documents = items.filter(({ description }) =>
    description.role === 'Document' || (description.role === 'TabItem' && description.selected));
  if (!documents.length) return;
  return JSON.stringify(documents.map(({ key, path, description }) =>
    [key, path, description.name]).sort());
}

function priorControls(action, sample, target) {
  if (!action.preconditions) return;
  if (!target || action.kind !== 'click' || !action.preconditions.length) {
    throw new Error('当前操作的前提无效。');
  }
  if (typeof target.description.selected === 'boolean' &&
      (!target.selectionContainer || !target.description.patterns?.includes('select'))) {
    throw new Error('无法确认目标仍可单选。');
  }
  return action.preconditions.map(({ controlId, property, equals }) => {
    const prior = sample.controls.find(item => item.description.id === controlId);
    const valid = property === 'selected' && typeof equals === 'boolean' ||
      property === 'expansion' && ['Expanded', 'Collapsed'].includes(equals);
    if (!valid || !prior || prior.description[property] !== equals) {
      throw new Error('先前步骤的状态不符合当前操作的前提。');
    }
    if (property === 'selected' && (!prior.selectionContainer || prior.selectionContainer === target.selectionContainer)) {
      throw new Error('无法确认先前步骤的独立单选容器。');
    }
    return { prior, property, equals };
  });
}

function patternRequest(action, control, priors) {
  const operation = action.native;
  const target = control?.description;
  if (!Array.isArray(target?.patterns) || !target.patterns.includes(operation)) {
    throw new Error('当前控件不支持这项原生操作。');
  }
  if (operation === 'select' && (!control.selectionContainer || target.selected !== false)) {
    throw new Error('无法确认可用的单选容器。');
  }
  if (operation === 'setValue') {
    inputText(action.text);
    if (action.kind !== 'type' || target.role !== 'Edit' || !target.focused || target.selection !== '' ||
        !Number.isInteger(target.selectionStart) || target.selectionStart < 0 ||
        target.selectionTruncated || typeof target.value !== 'string' || target.valueTruncated ||
        target.selectionStart > target.value.length || target.value.length > 512 ||
        action.text.length > 512 || /[\r\n\t]/u.test(action.text)) {
      throw new Error('无法确认可完整替换的普通文本框。');
    }
  } else if (action.kind !== 'click' || !['expand', 'collapse', 'select', 'toggle', 'invoke'].includes(operation)) {
    throw new Error('原生操作和目标控件不匹配。');
  }
  return {
    id: randomUUID(), key: control.key, path: control.path, operation,
    selectionContainer: control.selectionContainer,
    prior: priors?.map(({ prior, property, equals }) => ({
      key: prior.key, path: prior.path, selectionContainer: prior.selectionContainer, property, equals,
    })),
  };
}

function controlAtPoint(controls, { x, y }) {
  // If a visual target has a corresponding small, named UIA control, it can
  // also confirm a harmless hover highlight. A canvas doesn't provide this.
  return controls?.filter(({ box }) =>
    box.name && box.enabled && !['Pane', 'Group', 'Window', 'Custom', 'Document'].includes(box.role) &&
    x >= box.x && x < box.x + box.width && y >= box.y && y < box.y + box.height)
    .sort((a, b) => a.box.width * a.box.height - b.box.width * b.box.height)[0];
}

export async function prepareInput(action, sample, context) {
  const { native, read, guard, signal, anchor, beforeInput, scan } = context;
  const { frame, origin } = sample;
  const { foreground, focus, caret } = frame;
  const { kind } = action;
  const options = { signal, guard, focus, caret };
  const control = resolveControl(action, sample);
  const priors = priorControls(action, sample, control);
  if (action.native || priors) requireUnobstructedTree(frame, sample.uia);
  const header = control && kind === 'click' && !sample.uia?.truncated
    ? expansionHeader(control, sample.controls) : undefined;
  if (priors && !action.native && control.box.role === 'Group' && !header) {
    throw new Error('无法确认可点击的展开标题。');
  }
  const documents = documentIdentity(sample.controls ?? []);
  async function recheck(expected, point, prepare) {
    if (!expected && !documents) return;
    const { controls: current, uia } = await scan(frame, signal, point, true, prepare);
    guard();
    if (prepare || priors) requireUnobstructedTree(frame, uia);
    if (documents !== documentIdentity(current)) {
      throw Object.assign(new Error('当前文档或标签页已变化。'), { failure: 'surface' });
    }
    if (priors) {
      const before = sample.controls.find(item => item.description.focused);
      const after = current.find(item => item.description.focused);
      if (before ? !sameControl(before, after) : after) throw new Error('焦点已变化，请重新观察。');
      for (const { prior } of priors) {
        if (!current.some(item => sameControl(prior, item) && item.selectionContainer === prior.selectionContainer)) {
          throw new Error('先前步骤的目标或状态已变化，请重新观察。');
        }
      }
    }
    if (header) {
      const group = current.find(item => sameControl(control, item));
      const currentHeader = group && expansionHeader(group, current);
      if (uia.truncated || !currentHeader?.hit || !sameControl(header, currentHeader)) {
        throw new Error('展开控件的标题或所属面板已变化。');
      }
    }
    const match = expected && current.find(item => (!point || item.hit) && sameControl(expected, item));
    if (expected && !match) {
      const reason = point ? '鼠标下的控件或所在行已变化。' : '输入控件或选区已变化。';
      throw Object.assign(new Error(reason), { failure: point ? 'identity' : 'focus' });
    }
    if ((prepare || priors) && (expected.selectionContainer !== match.selectionContainer ||
        (expected.description.patterns?.includes('select') && !match.description.patterns?.includes('select')))) {
      throw new Error('目标的单选容器或选择能力已变化。');
    }
    if (prepare && !match.description.patterns?.includes(prepare.operation)) {
      throw new Error('当前控件的原生操作能力已变化。');
    }
  }
  if (native.holding && !['move', 'mouse_up'].includes(kind)) throw new Error('请先松开鼠标。');
  if (!native.holding && kind === 'mouse_up') throw new Error('鼠标已松开。');
  if (action.native) {
    const prepare = patternRequest(action, control, priors);
    // The accessible group owns the action, but the visible handle is the
    // target. Its body may contain other interactive controls.
    const point = center((header ?? control).box);
    beforeInput?.(kind);
    guard();
    await recheck(control, point, prepare);
    function authorize() {
      guard();
      const fresh = read();
      checkView(sample, fresh, native);
      if (!origin || native.target(point.x, point.y) !== foreground ||
          (kind === 'type' && !focus) || ((kind === 'type' || priors) && caret !== fresh.caret) ||
          !stableLanding(frame, fresh, relative(frame, point))) {
        throw new Error('原生操作目标或输入位置已变化。');
      }
      guard();
    }
    return { input: { kind, native: action.native, ...point }, options, point, prepare, authorize };
  }
  if (keyboardKinds.has(kind)) {
    if (kind === 'type') inputText(action.text);
    else keyboardBatch(action, 1, 1);
    const previous = sample.controls?.find(item => item.description.focused);
    await recheck(previous);
    const fresh = read();
    checkView(sample, fresh, native);
    if (!origin || !focus || caret !== fresh.caret) throw new Error('输入位置不可用或已变化。');
    if (kind === 'type' && !caret && previous?.description.selectionStart == null && anchor?.target === foreground &&
        !stableLanding(frame, fresh, relative(frame, anchor.point))) {
      throw new Error('上次点击的输入位置已变化。');
    }
    guard();
    beforeInput?.(kind);
    return { input: action, options };
  }

  if (!pointerKinds.has(kind)) throw new Error('未知桌面操作。');
  const drag = kind === 'drag' || kind === 'drag_path';
  if (drag && (!Array.isArray(action.points) || action.points.length < 2 || action.points.length > 128)) {
    throw new Error('拖动路径无效。');
  }
  const box = (header ?? control)?.box;
  const points = box ? [center(box)]
    : Array.from(drag ? action.points : [action], point => physicalPoint(frame, point, action.unit));
  if (points.some(point => !point)) throw new Error('坐标超出当前视图。');
  const [point] = points;
  if (!drag) pointerBatch({ ...action, ...point }, frame.bounds, 1, 1);
  if (drag && points.every(p => p.x === point.x && p.y === point.y)) throw new Error('拖动路径没有位移。');
  const targets = points.map(p => native.target(p.x, p.y));
  if (targets.some(target => !target || target === '0')) throw new Error('目标不可交互或已被遮挡。');
  const [target] = targets;
  if (box && target !== foreground) throw new Error('控件窗口已被遮挡。');

  function verify(hover, preview) {
    guard();
    const fresh = read();
    checkView(sample, fresh, native);
    if (priors && caret !== fresh.caret) throw new Error('输入位置已变化，请重新观察。');
    if (points.some((p, i) => native.target(p.x, p.y) !== targets[i] ||
        (!(hover && i === 0) && !stableLanding(frame, fresh, relative(frame, p), preview)))) {
      throw new Error('目标位置已变化，请重新观察。');
    }
  }

  // Some tools display a preview under the pointer. Require the original
  // pixels on retreat and the exact same preview on return before pressing.
  async function checkPreview(approach) {
    if (!approach || Math.hypot(point.x - approach.x, point.y - approach.y) <= 12 ||
        native.target(approach.x, approach.y) !== target) return;
    await wait(32, undefined, { signal });
    guard();
    const preview = read();
    checkView(sample, preview, native);
    const start = relative(frame, point);
    const candidate = { start, preview };
    if (stableLanding(frame, preview, start) || !stableLanding(frame, preview, start, candidate)) return;
    native.land(approach, foreground, target, options);
    await wait(38, undefined, { signal });
    verify();
    native.land(point, foreground, target, options);
    await wait(38, undefined, { signal });
    return candidate;
  }

  verify();
  beforeInput?.(kind);
  guard();
  if (native.glide && !native.holding) {
    const avoid = {
      x: Math.max(targetRadius.x, (box?.width ?? 0) / 2) + 2,
      y: Math.max(targetRadius.y, (box?.height ?? 0) / 2) + 2,
    };
    await native.glide(point, { ...options, foreground, target, avoid });
    verify();
  }
  if (kind !== 'move') {
    // Landing is reversible. Do not mark the click, drag, or wheel event
    // dispatched until the native dispatcher actually accepts that batch.
    const approach = drag && native.cursor();
    native.land(point, foreground, target, options);
    const expected = header ?? control ?? controlAtPoint(sample.controls, point);
    const preview = drag && !expected ? await checkPreview(approach) : undefined;
    await recheck(expected, point);
    const cursor = native.cursor();
    if (cursor.x !== point.x || cursor.y !== point.y) throw new Error('鼠标未到达指定位置。');
    verify(expected, preview);
  }
  const input = drag ? { kind, points } : { ...action, ...point };
  return { input, options, target, point };
}
