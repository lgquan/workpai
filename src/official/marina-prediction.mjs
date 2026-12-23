import { z } from 'zod';
import { namedControls } from './marina-desktop-coverage.mjs';

const state = z.strictObject({
  property: z.enum(['expansion', 'selected']),
  equals: z.union([z.enum(['Expanded', 'Collapsed']), z.boolean()]),
});

export const predictedClick = z.strictObject({
  after: state,
  target: z.strictObject({ role: z.string().max(40), name: z.string().min(1).max(160), context: z.string().max(300) }),
  before: state,
  kind: z.literal('click'),
  effect: z.literal('navigate'),
  expect: z.string().trim().min(1).max(300),
});

// Exclude tabs, menus and ordinary buttons. A selection that clears other
// choices or changes data isn't a reversible navigation shortcut.
export function navigationTransition(control) {
  if (!control?.name?.trim() || control.enabled === false || control.toggle) return;
  if (control.role === 'TreeItem' && typeof control.selected === 'boolean' &&
      ['Expanded', 'Collapsed'].includes(control.expansion)) return;
  if (['Button', 'Group', 'TreeItem'].includes(control.role)) {
    if (control.expansion === 'Collapsed') return ['expansion', 'Collapsed', 'Expanded'];
    if (control.expansion === 'Expanded') return ['expansion', 'Expanded', 'Collapsed'];
  }
  if (['ListItem', 'TreeItem'].includes(control.role) && control.selected === false &&
      control.patterns?.includes('select')) return ['selected', false, true];
}

function unique(view, target) {
  const matches = view.controls.filter(row => row.role === target.role && row.name === target.name &&
    (row.context ?? '') === (target.context ?? ''));
  if (matches.length !== 1) return;
  const item = matches[0];
  const identity = view.identities?.[item.id];
  if (!identity?.key || !identity.path) return;
  if (typeof item.selected === 'boolean' && !identity.selectionContainer) return;
  return { item, identity };
}

function eligible(view) {
  return view?.document && !view.uia?.truncated && view.uia?.status === 'available' &&
    !view.uia.modal && !view.frame.menu && !view.focus?.selection && !view.focus?.selectionTruncated;
}

// Chromium can move focus between controls without changing the native HWND.
// Compare the UIA identity as well, never the transient cN label.
function focusIdentity(view) {
  const identity = view.identities?.[view.focus?.id];
  return JSON.stringify([view.frame.focus, view.frame.caret, identity?.key, identity?.path,
    view.focus?.role, view.focus?.selectionStart]);
}

function expectedFocus(view, previous) {
  if (!view.focus || view.frame.caret) return false;
  const identity = view.identities?.[view.focus.id];
  if (!identity) return false;
  if (identity.key === previous.key && identity.path === previous.path) return true;
  // An expander exposes the state on its group and puts focus on the header.
  return previous.role === 'Group' && view.focus.role === 'Button' && view.focus.name === previous.name &&
    identity.path === previous.path + '/' + previous.key;
}

export function predictionLimit(view, goal, limit) {
  if (!limit || !goal.confirmed || goal.applicationOnly || !['navigate', 'act'].includes(goal.kind) ||
      !eligible(view)) return 0;
  const candidates = view.controls.filter(item => navigationTransition(item) && unique(view, item));
  return Math.max(0, Math.min(limit, candidates.length) - 1);
}

function matches(condition, property, value) {
  return condition.property === property && condition.equals === value;
}

// Store only the smallest immutable binding. Frame pixels, local cN labels
// and geometry must never be reused after a real input.
function bind(view, control) {
  const match = control && unique(view, control);
  const change = match && navigationTransition(match.item);
  if (!change) return;
  const { name, role, context } = match.item;
  const [property, before, after] = change;
  const { key, path, selectionContainer } = match.identity;
  return { name, role, context, key, path, selectionContainer, property, before, after };
}

// IDs are scoped to this observation. Only the descriptive part travels to
// the model. The same private binding is checked again before every input.
export function navigationChoices(view, source) {
  if (!eligible(view) || !view.frame.focus || view.frame.focus === '0' ||
      view.frame.caret || view.focus?.role === 'Edit') return;
  const choices = [];
  for (const control of namedControls(view, source)) {
    if (!navigationTransition(control)) return;
    const bound = bind(view, control);
    if (!bound || control.name.length >= 160 || control.context?.length >= 300 ||
        control.role === 'Group' && !view.identities[control.id].header) return;
    const { name, role, context = '', property, before, after } = bound;
    choices.push({ id: 'n' + (choices.length + 1), name, role, context, property, before, after });
    if (choices.length > 12) return;
  }
  if (choices.length) return choices;
}

export function pickedNavigation(view, choices, pick) {
  const choice = choices.find(row => row.id === pick);
  const current = choice && unique(view, choice);
  if (!current || current.item[choice.property] !== choice.before) return;
  const { name, property, before, after } = choice;
  return {
    kind: 'click', effect: 'navigate', previous: 'none', retain: '', pending: '',
    action: { kind: 'click', controlId: current.item.id },
    evidence: name + ' ' + property + '=' + before, expect: name + ' ' + property + '=' + after,
  };
}

function nativeTransition(bound) {
  if (bound.property === 'selected') return 'select';
  return bound.after === 'Expanded' ? 'expand' : 'collapse';
}

// A successor can be rejected while the pointer moves. The previous
// transition was already observed by rebindPrediction. A fresh decision
// may restore it only if the very same object reverted to its initial state.
export function navigationReverted(view, control, transition) {
  if (!transition || !control || !eligible(view) || transition.document !== view.document) return false;
  const { target } = transition;
  const current = bind(view, control);
  return current?.key === target.key && current.path === target.path &&
    current.role === target.role && current.name === target.name && current.context === target.context &&
    current.selectionContainer === target.selectionContainer &&
    current.property === target.property && current.before === target.before && current.after === target.after;
}

export function bindPrediction({ view, goal, decision, proposalId, step }) {
  if (!decision.next?.length || decision.kind !== 'click' || decision.effect !== 'navigate' ||
      !['none', 'applied'].includes(decision.previous) || !eligible(view)) return;
  const first = bind(view, view.controls.find(row => row.id === decision.action.controlId));
  const native = decision.action.native;
  if (!first || native && native !== nativeTransition(first)) return;
  const chain = [first];
  for (const { target, before, after, expect } of decision.next) {
    const last = chain.at(-1);
    const next = bind(view, target);
    if (!matches(after, last.property, last.after) || !next ||
        !matches(before, next.property, next.before) || chain.some(row => row.key === next.key ||
          next.selectionContainer && row.selectionContainer === next.selectionContainer)) return;
    chain.push({ ...next, expect });
  }
  return { chain, goal, proposalId, step, native, document: view.document, frame: view.frame.id,
    focus: focusIdentity(view), index: 1 };
}

export function rebindPrediction(plan, goal, view, receipt) {
  if (plan.goal.id !== goal.id || plan.goal.version !== goal.version || plan.goal.authority !== goal.authority ||
      JSON.stringify(plan.goal.requiredVersions) !== JSON.stringify(goal.requiredVersions)) return { reason: 'authority' };
  if (receipt?.status !== 'dispatched' || receipt.step !== plan.step || receipt.goal !== goal.id ||
      receipt.version !== goal.version || receipt.effect !== 'navigate') return { reason: 'receipt' };
  if (!eligible(view) || plan.document !== view.document || view.frame.id === plan.frame ||
      view.frame.at < receipt.completedAt) return { reason: 'surface' };
  const last = plan.chain[plan.index - 1], next = plan.chain[plan.index];
  const focus = focusIdentity(view);
  if (focus !== plan.focus && !expectedFocus(view, last)) return { reason: 'focus' };
  function resolve(bound) {
    const match = unique(view, bound);
    if (match?.identity.key === bound.key && match.identity.path === bound.path &&
        match.identity.selectionContainer === bound.selectionContainer) return match.item;
  }
  const preconditions = [];
  for (const bound of plan.chain.slice(0, plan.index)) {
    const previous = resolve(bound);
    if (!previous) return { reason: 'identity' };
    if (previous[bound.property] !== bound.after) return { reason: 'condition' };
    preconditions.push({ controlId: previous.id, property: bound.property, equals: bound.after });
  }
  const current = resolve(next);
  if (!current) return { reason: 'identity' };
  if (current[next.property] !== next.before ||
      navigationTransition(current)?.[0] !== next.property) return { reason: 'condition' };
  const action = { kind: 'click', controlId: current.id, preconditions };
  if (plan.native) {
    action.native = nativeTransition(next);
    if (!current.patterns?.includes(action.native)) return { reason: 'condition' };
  }
  const decision = {
    kind: 'click', effect: 'navigate', previous: 'applied', expect: next.expect,
    evidence: last.name + ' ' + last.property + '=' + last.after, retain: '', pending: '', action,
  };
  const suffix = plan.index + 1 < plan.chain.length
    ? { ...plan, index: plan.index + 1, frame: view.frame.id, focus, step: plan.step + 1 } : undefined;
  return { decision, suffix };
}
