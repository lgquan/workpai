import assert from 'node:assert/strict';
import test from 'node:test';
import { createDesktopBlackboard } from './marina-blackboard.mjs';

const goal = {
  id: 'G1', version: 1, status: 'ready', kind: 'navigate', requires: [], confirmed: true, text: 'private user command',
};
const later = { ...goal, id: 'G2', text: 'another private command' };

function row(name, context, expansion = 'Collapsed') {
  return { name, context, expansion, role: 'Button', x: 8375, y: 8455 };
}

function page(...rows) {
  return {
    frame: { id: 1, at: 1, foreground: 'native window' }, document: 'private document',
    controls: rows.map((item, index) => ({ id: 'c' + index, ...item })),
  };
}

function attempt(board, view, task = goal) {
  const { experience } = board.context({ goal: task, goals: [task], view });
  const target = view.controls[0];
  const decision = { kind: 'click', effect: 'navigate', action: { kind: 'click', controlId: target.id } };
  board.observe({ goal: task, view, decision });
  const receipt = {
    goal: task.id, version: task.version, step: 1, status: 'dispatched', effect: 'navigate',
    action: { kind: 'click', name: target.name, role: target.role, context: target.context },
  };
  function finish(change, extra = {}) {
    const after = page({ ...target, ...change }, ...view.controls.slice(1));
    after.frame.id++;
    board.observe({ goal: task, view: after, receipt, verified: true, complete: true,
      decision: { kind: 'done', previous: 'applied' }, ...extra });
  }
  return { receipt, finish, experience };
}

test('only independent completion promotes a verified transition, without retaining private data', () => {
  const events = [];
  const board = createDesktopBlackboard({ trace: (name, args) => events.push([name, args]) });
  const first = page(row('private button', 'private row'), row('private button', 'another row'));
  const { finish, experience } = attempt(board, first);
  assert.equal(experience, undefined);
  finish({ expansion: 'Expanded' });
  const reordered = page(row('new button', 'row B'), row('new button', 'row A'));
  const next = attempt(board, reordered, later);
  assert.deepEqual(next.experience, {
    kind: 'navigate', role: 'Button', relation: 'row', property: 'expansion',
    from: 'Collapsed', to: 'Expanded', action: 'click', count: 1,
  });
  next.finish({ expansion: 'Expanded' });
  assert.deepEqual(events.map(([, detail]) => detail.status), ['learned', 'suggested', 'adopted', 'learned']);
  assert.doesNotMatch(JSON.stringify([events, next.experience]), /private|8375|8455|native window|new button|c0/);
  const check = () => board.context({ goal: later, goals: [later], view: reordered }).experience;
  assert.equal(check().count, 2);
  board.close();
  assert.equal(check(), undefined);
});

test('no learning from a stale document, missed action, unknown receipt or interrupted control', () => {
  const view = page(row('A', 'one'));
  for (const reason of ['changed', 'absent', 'unknown', 'pause', 'unverified', 'unchanged', 'disabled']) {
    const board = createDesktopBlackboard({ experience: reason !== 'disabled' });
    const { finish, receipt } = attempt(board, view);
    const extra = {};
    if (reason === 'changed') extra.view = { ...page(row('A', 'one', 'Expanded')), document: 'new document' };
    if (reason === 'absent') extra.decision = { kind: 'done', previous: 'absent' };
    if (reason === 'unknown') receipt.status = 'unknown';
    if (reason === 'pause') board.pause();
    if (reason === 'unverified') extra.verified = false;
    finish({ expansion: reason === 'unchanged' ? 'Collapsed' : 'Expanded' }, extra);
    assert.equal(board.context({ goal: later, goals: [later], view }).experience, undefined, reason);
  }
});

test('an incompatible structure gets no hint, a failed reuse invalidates the transition', () => {
  const events = [];
  const board = createDesktopBlackboard({ trace: (name, args) => events.push(args.status) });
  const view = page(row('A', 'one'));
  attempt(board, view).finish({ expansion: 'Expanded' });
  const suggest = (candidate, task = later) =>
    board.context({ goal: task, goals: [task], view: candidate }).experience;
  assert.equal(suggest(page(row('B', 'another row', 'Expanded'))), undefined);
  assert.equal(suggest(page(row('A', 'one'), row('A', 'two'))), undefined);
  assert.equal(suggest(page({ ...row('A', 'one'), role: 'user-defined' })), undefined);
  assert.equal(suggest(page({ ...row('A', 'one'), enabled: false })), undefined);
  assert.equal(suggest({ ...view, uia: { truncated: true } }), undefined);
  assert.equal(suggest({ ...view, document: undefined }), undefined);
  assert.equal(suggest(view, { ...later, confirmed: false }), undefined);
  assert.equal(suggest(view, { ...later, kind: 'screen' }), undefined);
  const reuse = attempt(board, view, later);
  assert.ok(reuse.experience);
  reuse.finish({ expansion: 'Collapsed' });
  assert.equal(events.at(-1), 'invalidated');
  assert.equal(suggest(view), undefined);
});

test('a replaced control, another target, reused frame or obsolete receipt cannot teach a method', () => {
  for (const reason of ['replacement', 'redirected', 'same-frame', 'revision', 'effect']) {
    const board = createDesktopBlackboard();
    const view = page(row('A', 'one'));
    view.identities = { c0: { key: 'first', path: 'example' } };
    const { finish, receipt } = attempt(board, view);
    const after = page(row('A', 'one', 'Expanded'));
    after.identities = structuredClone(view.identities);
    if (reason !== 'same-frame') after.frame.id++;
    if (reason === 'replacement') after.identities.c0.key = 'second';
    if (reason === 'redirected') receipt.action.name = after.controls[0].name = 'B';
    if (reason === 'revision') receipt.version++;
    if (reason === 'effect') receipt.effect = 'commit';
    finish({}, { view: after });
    assert.equal(board.context({ goal: later, goals: [later], view }).experience, undefined, reason);
  }
});

test('item selection uses a distinct method and never promotes an ambiguous row', () => {
  const board = createDesktopBlackboard();
  const item = { role: 'ListItem', name: 'row label', selected: false, patterns: ['select'] };
  attempt(board, page(item, item)).finish({ selected: true });
  assert.equal(board.context({ goal: later, goals: [later], view: page(item) }).experience, undefined);
  attempt(board, page(item)).finish({ selected: true });
  const result = board.context({ goal: later, goals: [later], view: page(item) }).experience;
  assert.equal(result.property, 'selected');
  assert.equal(result.from, false);
  assert.equal(result.to, true);
  const ambiguous = page({ ...item, patterns: [] });
  assert.equal(board.context({ goal: later, goals: [later], view: ambiguous }).experience, undefined);
});
