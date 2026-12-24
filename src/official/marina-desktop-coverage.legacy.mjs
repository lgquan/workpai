// The probe clips controls to the captured surface and describeControls
// converts their physical pixels to frame-relative coordinates. The planner
// makes the same conversion for a cropped image before returning an action.
const interactiveRoles = new Set([
  'Button', 'CheckBox', 'ComboBox', 'DataItem', 'Edit', 'HeaderItem', 'Hyperlink', 'ListItem',
  'MenuItem', 'RadioButton', 'ScrollBar', 'Slider', 'Spinner', 'SplitButton', 'TabItem', 'TreeItem',
]);
const containers = new Set(['Document', 'Pane', 'Group', 'Custom', 'Image', 'Window']);

function interactive(item) {
  return interactiveRoles.has(item.role) || item.expansion === 'Collapsed' || item.expansion === 'Expanded';
}

function label(text) {
  return text?.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase() ?? '';
}

function mentions(text, name) {
  if (!name) return false;
  for (let index = text.indexOf(name); index >= 0; index = text.indexOf(name, index + 1)) {
    // A short label inside another word or number cannot identify a target.
    if (/[a-z0-9_]/u.test(name[0]) && /[a-z0-9_]/u.test(text.charAt(index - 1))) continue;
    if (/[a-z0-9_]/u.test(name.at(-1)) && /[a-z0-9_]/u.test(text.charAt(index + name.length))) continue;
    return true;
  }
  return false;
}

function contains(item, point) {
  return point.x >= item.x && point.x < item.x + item.width &&
    point.y >= item.y && point.y < item.y + item.height;
}

function descendant(view, item, parent) {
  const identity = view.identities?.[parent.id];
  const path = view.identities?.[item.id]?.path;
  if (!identity?.key || !path) return false;
  const ancestor = identity.path + '/' + identity.key;
  return path === ancestor || path.startsWith(ancestor + '/');
}

function clipped(item) {
  return item?.name?.length >= 160 || item?.valueTruncated || item?.selectionTruncated;
}

function mentionedTargets(targets, text) {
  const names = new Map();
  for (const item of targets) {
    const name = label(item.name);
    if (!mentions(text, name)) continue;
    if (!names.has(name)) names.set(name, []);
    names.get(name).push(item);
  }
  return names;
}

// Different rows can have identical buttons. Require a distinguishing
// ownership label rather than using order, distance or a shared ancestor.
function namedTarget(items, text) {
  if (items.length === 1) return items[0];
  const matches = items.filter(item => item.context?.split(' / ').some(part => {
    const owner = label(part);
    return mentions(text, owner) && !items.some(other => other !== item &&
      other.context?.split(' / ').some(value => label(value) === owner));
  }));
  if (matches.length === 1) return matches[0];
}

function conflict(view, target, point) {
  if (target.enabled === false || target.password) return true;
  return view.controls.some(item => {
    if (item === target) return false;
    // A child window may be modal even if the underlying button is visible.
    if (item.role === 'Window' && !descendant(view, target, item) &&
        (view.uia.modal !== false || contains(item, point))) return true;
    if (!contains(item, point)) return false;
    if (interactive(item)) return true;
    return containers.has(item.role) && !descendant(view, target, item) && !descendant(view, item, target);
  });
}

// Activating an editor in another window may change only the caret. A
// stationary patch of pixels cannot disprove the actual UIA focus change.
export function focusedEditorAtClick(view, goal, receipt) {
  const { focus, uia, frame } = view;
  const { action, observation } = receipt;
  if (receipt.status !== 'dispatched' || receipt.effect !== 'navigate' ||
      receipt.version !== goal.version || action.kind !== 'click' || action.unit !== 'pixel' ||
      !observation?.arrived || !observation.focusChanged ||
      uia?.status !== 'available' || uia.truncated || uia.modal || frame.menu) return false;
  if (focus?.role !== 'Edit' || !focus.focused || !focus.enabled || !focus.name || clipped(focus) ||
      !contains(focus, action) || conflict(view, focus, action)) return false;
  const fields = view.controls.filter(row => row.role === 'Edit' && label(row.name) === label(focus.name));
  const text = label(goal.text);
  return mentions(text, label(focus.name)) && namedTarget(fields, text) === focus;
}

// A compact record of consecutive presses survives replanning without
// reusing old positions or control IDs. A dispatch is not proof of success.
export function dispatchedButtons(view, goal, prior, origin, recent) {
  if (goal.kind !== 'act' || !prior || !view?.title || origin !== view.frame.foreground ||
      recent.at(-1) !== prior) return;
  const names = [];
  for (let index = recent.length - 1; index >= 0; index--) {
    const item = recent[index];
    const { action } = item;
    if (item.goal !== goal.id || item.version !== goal.version || item.title !== view.title ||
        item.step !== prior.step - names.length || item.status !== 'dispatched' || item.observation?.surfaceChanged ||
        action.kind !== 'click' || action.role !== 'Button' || !action.name) break;
    names.push(action.name);
  }
  if (names.length < 2 || prior.effect !== 'edit' || !prior.observation?.arrived) return;

  // Some panels show the previous segment and the current value in
  // separate fields. Check the focused key, not the top-level UIA window.
  const { action } = prior;
  const focused = view.controls.filter(row => row.focused && interactive(row));
  const [key] = focused;
  if (focused.length !== 1 || key.role !== 'Button' || key.name !== action.name ||
      key.context !== action.context || !key.enabled || key.password || clipped(key)) return;
  const fields = view.controls.filter(row => row.role === 'Text' && row.name);
  if (fields.length >= 2 && !fields.some(clipped)) return names.reverse();
}

// Limit speculative choices to the named objects or a named group's
// complete set of independent children, never every expander on the page.
export function namedControls(view, source, targets = view.controls.filter(interactive)) {
  const text = label(source);
  const names = mentionedTargets(targets, text);
  if (!names.size) {
    const groups = view.controls.filter(row => row.role === 'Group' && !clipped(row) && mentions(text, label(row.name)));
    if (groups.length === 1) {
      const members = view.controls.filter(row => descendant(view, row, groups[0]));
      const children = members.filter(interactive);
      if (children.length > 1 && children.every(row => row.name && ['Expanded', 'Collapsed'].includes(row.expansion)) &&
          !members.some(row => containers.has(row.role) && !interactive(row))) {
        for (const row of children) names.set(label(row.name), targets.filter(item => label(item.name) === label(row.name)));
      }
    }
  }
  return Array.from(names.values(), items => namedTarget(items, text));
}

// Only select the evidence to send. This never grants input authority.
export function desktopCoverage(view, goal, prior, origin, presses) {
  if (!view) return 'unknown';
  const { frame, uia, focus } = view;
  if (!uia) {
    return view.controls.some(item => !['Pane', 'Document', 'Window', 'Group'].includes(item.role))
      ? 'structured' : 'unknown';
  }
  if ((origin != null && origin !== frame.foreground) || prior?.observation?.surfaceChanged ||
      (prior?.title != null && prior.title !== view.title) || prior?.action?.role === 'TabItem') return 'changed';
  if (uia.status !== 'available' || uia.truncated || focus?.role !== 'Document' && clipped(focus)) return 'incomplete';
  if (goal.applicationOnly || goal.kind === 'screen' || goal.kind === 'answer') return 'unknown';
  if (frame.menu || uia.modal || prior?.status === 'unknown') return 'ambiguous';

  const targets = view.controls.filter(interactive);
  const action = prior?.action;
  if (action?.unit === 'pixel' && prior.observation?.localChanged) {
    const point = action.points?.at(-1) ?? action;
    if (!targets.some(item => contains(item, point))) return 'changed';
  }
  const named = namedControls(view, goal.text ?? goal.source, targets);
  for (const target of named) {
    if (!target) return 'ambiguous';
    if (clipped(target)) return 'incomplete';
    const point = { x: target.x + Math.floor(target.width / 2), y: target.y + Math.floor(target.height / 2) };
    if (conflict(view, target, point)) return 'ambiguous';
  }
  if (named.length) return 'structured';
  if (clipped(focus)) return 'incomplete';

  // An activated editor is useful after a verified navigation. An unrelated
  // focused address bar alone says nothing about the document below it.
  if (focus?.role === 'Edit' && focus.enabled && focus.name && action?.role === focus.role && action.name === focus.name &&
      action.context === focus.context && prior.status === 'dispatched' && typeof focus.value === 'string') {
    return 'structured';
  }
  const regions = view.controls.filter(item => containers.has(item.role) && !interactive(item));
  if (regions.some(region => !targets.some(item => descendant(view, item, region)))) return 'canvas';
  if (presses) return 'structured';
  return 'unknown';
}

// A visual proposal remains a pixel action. Classify corroboration without
// snapping the point to a centre or substituting a UIA/native operation.
export function locationSource(view, decision) {
  const { action, fromMarker, evidence } = decision;
  if (fromMarker) return 'marker';
  if (action?.native) return 'native';
  if (action?.controlId || !action?.unit) return 'structured';
  if (action.unit !== 'pixel' || action.points || action.kind === 'scroll' ||
      view?.uia?.status !== 'available' || view.uia.truncated) return 'visual';
  const targets = view.controls.filter(interactive);
  const hits = targets.filter(item => contains(item, action));
  if (!hits.length) return 'visual';
  const [target] = hits;
  if (hits.length !== 1 || clipped(target) || view.frame.menu || conflict(view, target, action)) return 'ambiguous';
  // Evidence can describe the previous target as well as the next one.
  // A point alone cannot tell which part of that description it refers to.
  const text = label(evidence);
  const names = mentionedTargets(targets, text);
  const matches = names.get(label(target.name));
  if (names.size !== 1 || !matches) return 'ambiguous';
  return namedTarget(matches, text) === target ? 'fused' : 'ambiguous';
}
