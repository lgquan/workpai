import { createDesktopExperience } from './marina-experience.mjs';

const capacity = 64;
const contextLimit = 8;
const characterLimit = 2000;

// Keep native window/document identifiers out of the model's context.
// An evicted identity gets a new number if seen again, never a recycled one.
function identities() {
  const keys = new Map();
  let serial = 0;
  return {
    id(key) {
      if (!keys.has(key)) {
        keys.set(key, ++serial);
        if (keys.size > capacity * 2) keys.delete(keys.keys().next().value);
      }
      return keys.get(key);
    },
    clear: () => keys.clear(),
  };
}

function visibleValue(item, value) {
  // The Windows probe can return a clipped name, visible text or selection.
  // Never treat a matching prefix as the entire field.
  return item.name === value && item.role !== 'Edit' && item.value == null && value.length < 160 ||
    item.value === value && !item.valueTruncated && value.length < 512 ||
    item.selection === value && !item.selectionTruncated && value.length < 256;
}

function label(text) {
  return text?.normalize('NFKC').trim().replace(/:$/u, '').trimEnd().toLowerCase() ?? '';
}

// A value may be visible even when the model guessed its field or row.
// In particular, Text.name usually contains the reading, not its label.
function attribution(item, reading) {
  const field = label(reading.field), subject = label(reading.subject);
  const context = label(item.context);
  const parts = context.split(' / ').filter(Boolean);
  const name = (item.role === 'Edit' || item.name !== reading.value) && label(item.name);
  if (name && field !== name) return 'conflict';
  const ownerMatches = !subject || context === subject || parts.includes(subject);
  if (!ownerMatches && parts.some(part => part !== field)) return 'conflict';
  const fieldMatches = name || parts.includes(field) || reading.legacy && field === label(item.role);
  return ownerMatches && fieldMatches ? 'observed' : 'unverified';
}

function sourceOf(reading, view, image) {
  const { control, value, legacy } = reading;
  const matches = view.controls.filter(row => (!control || row.id === control) &&
    (row.name === value || row.value === value || row.selection === value));
  if (matches.length === 1 && !matches[0].password && visibleValue(matches[0], value)) {
    const item = matches[0];
    const state = attribution(item, reading);
    if (state === 'conflict') return { channel: 'model', state: 'unverified' };
    const identity = view.identities?.[item.id];
    return { channel: 'uia', state, instance: JSON.stringify([identity, item.role, item.context]) };
  }
  // An omitted control id cannot turn a conflicting UIA reading into a
  // corroborated image fact by repeating the claim on two different frames.
  const visual = image && !legacy && !control && !matches.length && !view.controls.some(item =>
    item.value != null && !item.password && !item.valueTruncated && attribution(item, reading) === 'observed');
  return { channel: visual ? 'image' : 'model', state: 'unverified' };
}

// Legacy single-step responses have no facts array. Only retain readings the
// model explicitly asked to keep; do not copy all visible fields into history.
function readings(decision, view) {
  if (decision.facts?.length) return decision.facts;
  const text = decision.retain;
  if (!text) return [];
  const result = [];
  for (const row of view.controls) {
    if (row.password) continue;
    const value = row.value || (row.role === 'Text' && row.name);
    if (!value || !text.includes(value) || !visibleValue(row, value)) continue;
    result.push({ subject: row.context ?? '', field: row.value ? row.name : row.role,
      value, control: row.id, legacy: true });
    if (result.length === 4) break;
  }
  return result.length ? result : [{ subject: '', field: 'retain', value: text, legacy: true }];
}

function active(goal) {
  return goal.status === 'ready' || goal.status === 'held';
}

// Walking every "requires" edge would pull a superseded value back into a
// corrected action via its historical receipt. Keep the receipt on the queue.
function dependencies(goal, goals) {
  const required = new Set();
  const explicit = new Set();
  const pending = new Set([goal]);
  let incomplete = false;
  for (const consumer of pending) {
    for (const id of consumer.factSources ?? consumer.requires) {
      if (consumer.corrects === id || consumer.recheckSources?.includes(id)) continue;
      const source = goals.get(id);
      const version = consumer.requiredVersions?.[id];
      if (source?.status !== 'done' || version !== undefined && source.version !== version) {
        incomplete = true;
        continue;
      }
      required.add(id);
      if (consumer.factSources) explicit.add(id);
      pending.add(source);
    }
  }
  return { required, explicit, incomplete };
}

// One board per desktop control session. The queue retains original user
// instructions and verified results; the controller owns outstanding receipts.
// Evicting a reading here must never discard those authoritative records.
export function createDesktopBlackboard({ experience = true, trace = () => {} } = {}) {
  const methods = experience ? createDesktopExperience(trace) : undefined;
  const windows = identities(), documents = identities();
  const missing = new Map();
  let records = [], pinned = new Set(), suggestion;
  let closed = false, serial = 0, observation = 0;

  function sync(goals) {
    const current = new Map(goals.filter(goal => goal.status !== 'cancelled').map(goal => [goal.id, goal]));
    const valid = ({ fact }) => current.get(fact.goal)?.version === fact.version;
    records = records.filter(valid);
    for (const [id, version] of missing) {
      if (current.get(id)?.version !== version) missing.delete(id);
    }
    pinned = new Set();
    for (const goal of current.values()) {
      if (active(goal)) pinned.add(goal.id);
    }
    for (const id of pinned) {
      for (const dependency of current.get(id)?.requires ?? []) pinned.add(dependency);
    }
    methods?.sync(current);
    return current;
  }

  function store(reading, goal, source, view, image) {
    const { subject, field, value, legacy } = reading;
    if (!value || value.length > 512 || subject?.length > 160 || !field || field.length > 160) {
      missing.set(goal.id, goal.version);
      return;
    }
    const { channel, instance, state } = sourceOf(reading, view, image);
    const key = JSON.stringify([goal.id, goal.version, source.document, label(subject), label(field)]);
    const fact = {
      id: ++serial, goal: goal.id, version: goal.version, subject, field, value,
      source: { ...source, channel }, state,
    };
    const index = records.findLastIndex(row => row.key === key);
    if (index >= 0) {
      const previous = records[index];
      const old = previous.fact;
      if (old.value === value && old.state === 'observed' && old.source.channel === 'uia' && channel !== 'uia') return;
      if (old.value === value && instance === previous.instance && channel === old.source.channel) {
        // A second view can corroborate an image-only reading, never a guess.
        if (channel === 'image' && (old.state === 'observed' || previous.frame !== view.frame.id)) {
          fact.state = 'observed';
        }
        if (old.state === 'conflict') {
          if (previous.frame === view.frame.id || fact.state !== 'observed') fact.state = 'conflict';
          else {
            for (const row of records) {
              if (row.key === key && row.fact.state === 'conflict') row.fact.state = 'superseded';
            }
          }
        }
        fact.id = old.id;
        if (old.replaces) fact.replaces = old.replaces;
        records.splice(index, 1);
      } else {
        const contested = old.value !== value && (instance !== previous.instance ||
          previous.frame === view.frame.id || fact.state !== 'observed');
        old.state = contested ? 'conflict' : 'superseded';
        if (contested) fact.state = 'conflict';
        fact.replaces = old.id;
      }
    }
    records.push({ key, fact, legacy, instance, frame: view.frame.id });
    if (records.length > capacity) {
      let victim = records.findIndex(row => !pinned.has(row.fact.goal));
      if (victim < 0) victim = records.findIndex(row => row.fact.state === 'superseded');
      const [dropped] = records.splice(victim < 0 ? 0 : victim, 1);
      missing.set(dropped.fact.goal, dropped.fact.version);
    }
  }

  function observe(input) {
    const { goal, view, decision, receipt, image } = input;
    if (closed || !view || !goal.confirmed) return;
    const window = windows.id(view.frame.foreground);
    const document = documents.id(JSON.stringify([window, view.document ?? view.title]));
    methods?.observe(input, document, suggestion);
    suggestion = undefined;
    const source = { window, document, observation: ++observation, step: receipt?.step ?? 0,
      at: Math.round(view.frame.at ?? performance.now()) };
    for (const reading of readings(decision, view)) store(reading, goal, source, view, image);
  }

  function select(goal, goals, memory) {
    const { required, explicit, incomplete } = dependencies(goal, goals);
    const selected = { facts: [] };
    if (incomplete || missing.has(goal.id)) selected.missing = true;
    for (const id of required) if (missing.has(id)) selected.missing = true;
    for (const id of explicit) {
      if (!records.some(({ fact }) => fact.goal === id && fact.state === 'observed')) selected.missing = true;
    }
    const relevant = records.filter(({ fact, legacy }) => {
      if (fact.goal !== goal.id) return required.has(fact.goal);
      // The current retained note, progress, setbacks and pending conditions
      // already travel alongside the planner's receipt. Don't send them twice.
      return !(legacy && memory?.retained?.version === goal.version && memory.retained.text.includes(fact.value));
    }).reverse();
    function rank({ fact }) {
      if (fact.state === 'superseded') return 3;
      if (goal.requires.includes(fact.goal)) return 0;
      return fact.goal === goal.id ? 1 : 2;
    }
    for (const { fact } of relevant.sort((a, b) => rank(a) - rank(b))) {
      if (selected.facts.length === contextLimit) {
        selected.missing = true;
        break;
      }
      selected.facts.push(fact);
      if (JSON.stringify({ ...selected, missing: true }).length > characterLimit) {
        selected.facts.pop();
        selected.missing = true;
      }
    }
    if (!selected.facts.length && !selected.missing) return;
    trace('blackboard', { task: goal.id, version: goal.version, targets: selected.facts.length,
      samples: JSON.stringify(selected).length, misses: relevant.filter(row => row.fact.state === 'conflict').length,
      status: selected.missing ? 'partial' : 'complete' });
    return structuredClone(selected);
  }

  function context({ goal, goals, view, memory }) {
    if (closed) return {};
    const current = sync(goals);
    suggestion = methods?.suggest(goal, view);
    return { blackboard: select(goal, current, memory), experience: suggestion };
  }

  function pause() {
    suggestion = undefined;
    methods?.pause();
    windows.clear();
    documents.clear();
  }

  function close() {
    closed = true;
    pause();
    methods?.close();
    records = [];
    missing.clear();
    pinned.clear();
  }

  return { context, observe, pause, close };
}
