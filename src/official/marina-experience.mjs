import { createHash } from 'node:crypto';
import { navigationTransition } from './marina-prediction.mjs';

// The only reusable data is a small vocabulary of structural transitions.
// Neither the labels used to locate a row nor its control identity is learned.
function transition(kind, controls, item) {
  const change = navigationTransition(item);
  if (!change) return;
  const rows = controls.filter(row => row.role === item.role && row.name === item.name);
  const repeated = rows.length > 1;
  if (repeated && (!item.context || rows.some(row => row !== item && row.context === item.context))) return;
  const [property, from, to] = change;
  return { kind, role: item.role, relation: repeated ? 'row' : 'named', action: 'click', property, from, to };
}

function eligible(goal) {
  return goal.confirmed && !goal.applicationOnly && (goal.kind === 'navigate' || goal.kind === 'act');
}

function usable(view) {
  return view?.document && !view.uia?.truncated && !view.frame.menu;
}

// This fingerprint lives for the pending action only. A matching label on
// a replacement control is not evidence that the earlier click succeeded.
function fingerprint(view, item) {
  const identity = view.identities?.[item.id];
  return createHash('sha256').update(JSON.stringify([identity, item.name, item.role, item.context])).digest('hex');
}

export function createDesktopExperience(trace) {
  const learned = new Map();
  const trials = new Map();

  function report(goal, status, reason) {
    trace('experience', { task: goal.id, version: goal.version, status, reason });
  }

  function suggest(goal, view) {
    if (!eligible(goal) || !usable(view) || !learned.size) return;
    const trial = trials.get(goal.id);
    if (trial?.pending || trial?.failed) return;
    const matches = new Set();
    for (const item of view.controls) {
      const method = transition(goal.kind, view.controls, item);
      if (!method) continue;
      const key = JSON.stringify(method);
      if (learned.has(key)) matches.add(key);
    }
    if (matches.size !== 1) return;
    const [key] = matches;
    report(goal, 'suggested');
    return { ...JSON.parse(key), count: learned.get(key) };
  }

  function invalidate(goal, trial, reason) {
    trial.failed = true;
    if (learned.delete(trial.pending.key)) report(goal, 'invalidated', reason);
    trial.pending = undefined;
  }

  function checkResult(trial, { goal, view, receipt, verified, decision }, document) {
    const before = trial.pending;
    if (!before) return;
    // A pre-dispatch rejection leaves the previous receipt in place.
    if (receipt?.step !== before.step || receipt.version !== goal.version || receipt.goal !== goal.id) {
      trial.pending = undefined;
      return;
    }
    if (receipt.status !== 'dispatched' || receipt.effect !== 'navigate' || decision.previous === 'absent') {
      invalidate(goal, trial, 'receipt');
      return;
    }
    if (!verified || decision.previous !== 'applied') return;
    const { action } = receipt;
    const { role, property, to } = JSON.parse(before.key);
    const targets = view.controls.filter(row => row.role === role && row.name === action.name &&
      row.context === action.context);
    if (!usable(view) || before.document !== document || before.frame === view.frame.id) {
      return invalidate(goal, trial, 'surface');
    }
    if (action.kind !== 'click' || action.role !== role || targets.length !== 1 ||
        fingerprint(view, targets[0]) !== before.fingerprint) return invalidate(goal, trial, 'identity');
    if (targets[0][property] !== to) return invalidate(goal, trial, 'condition');
    trial.verified.add(before.key);
    trial.pending = undefined;
  }

  function observe(input, document, suggestion) {
    const { goal, view, decision, receipt, complete } = input;
    if (!view || !eligible(goal)) return;
    let trial = trials.get(goal.id);
    if (!trial || trial.version !== goal.version) {
      trial = { version: goal.version, verified: new Set() };
      trials.set(goal.id, trial);
    }
    checkResult(trial, input, document);
    if (receipt?.status === 'unknown' || decision.previous === 'absent') trial.failed = true;
    if (suggestion && !decision.action) report(goal, 'rejected');
    if (complete) {
      trials.delete(goal.id);
      if (trial.failed || trial.pending || !input.verified || decision.kind !== 'done' ||
          receipt?.goal !== goal.id || receipt.version !== goal.version || receipt.status !== 'dispatched') return;
      for (const key of trial.verified) {
        const count = learned.get(key) ?? 0;
        learned.delete(key);
        learned.set(key, count + 1);
        if (learned.size > 16) learned.delete(learned.keys().next().value);
        report(goal, 'learned');
      }
      return;
    }
    const action = decision.action;
    if (!action) return;
    if (trial.pending) invalidate(goal, trial, 'receipt');
    const item = !trial.failed && usable(view) && action.kind === 'click' && decision.effect === 'navigate' &&
      view.controls.find(row => row.id === action.controlId);
    const method = item && transition(goal.kind, view.controls, item);
    if (suggestion) {
      const adopted = method && Object.keys(method).every(key => method[key] === suggestion[key]);
      report(goal, adopted ? 'adopted' : 'rejected');
    }
    if (method) {
      trial.pending = { key: JSON.stringify(method), document, step: (receipt?.step ?? 0) + 1,
        frame: view.frame.id, fingerprint: fingerprint(view, item) };
    }
  }

  function sync(goals) {
    for (const [id, trial] of trials) {
      if (goals.get(id)?.version !== trial.version) trials.delete(id);
    }
  }

  return {
    suggest, observe, sync,
    pause: () => trials.clear(),
    close() {
      trials.clear();
      learned.clear();
    },
  };
}
