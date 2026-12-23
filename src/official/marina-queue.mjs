import { fullyConsumed, intentSnapshot, parseIntent, tailSnapshot } from './marina-intent.mjs';

const recentLimit = 10;
const summaryLimit = 24;
const summaryBudget = 2400;
const active = goal => goal.status === 'ready' || goal.status === 'held';
const same = (a, b) => a && b && a.id === b.id && a.version === b.version;

function excerpt(value, limit) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  const characters = Array.from(text.replace(/\s+/gu, ' ').trim());
  if (characters.length <= limit) return characters.join('');
  return characters.slice(0, limit - 1).join('') + '…';
}

function invalidate(goals, ids) {
  // A dependent may have been promoted ahead of its prerequisites.
  for (const id of ids) {
    for (const goal of goals) {
      if (active(goal) && goal.requires.includes(id)) ids.add(goal.id);
    }
  }
  for (const goal of goals) {
    if (!ids.has(goal.id)) continue;
    goal.version++;
    delete goal.waitingFor;
  }
}

// Correcting a result must not erase the old receipt or reopen an already
// completed action. Only pending consumers follow the replacement.
function redirectCorrections(goals, edits) {
  const replacements = new Map();
  for (const goal of goals) {
    if (!goal.corrects || goal.status === 'cancelled') continue;
    if (replacements.has(goal.corrects)) throw new Error('同一个已完成目标只能有一个后续纠正。');
    replacements.set(goal.corrects, goal.id);
  }
  if (!replacements.size) return;
  // Cancellation alone leaves consumers blocked. If the user later corrects
  // the same completed result again, those consumers still refer to the
  // cancelled correction. Follow its new sibling, never the outdated value.
  for (const goal of goals) {
    if (goal.status === 'cancelled' && replacements.has(goal.corrects)) {
      replacements.set(goal.id, replacements.get(goal.corrects));
    }
  }
  const completed = new Map(goals.filter(goal => goal.status === 'done').map(goal => [goal.id, goal]));
  const changes = new Map();
  function latest(id) {
    while (replacements.has(id)) id = replacements.get(id);
    return id;
  }
  // An old read may already have been used for a write. Preserve that write
  // as history but require its consumers to check the corrected value too.
  function changedSources(id) {
    if (changes.has(id)) return changes.get(id);
    const goal = completed.get(id);
    const changed = new Set();
    changes.set(id, changed);
    for (const source of goal?.requires ?? []) {
      if (source === goal.corrects || goal.recheckSources?.includes(source)) continue;
      if (replacements.has(source)) changed.add(latest(source));
      else for (const upstream of changedSources(source)) changed.add(upstream);
    }
    return changed;
  }
  for (const goal of goals) {
    if (!active(goal)) continue;
    const resolve = id => id === goal.corrects ? id : latest(id);
    const required = new Set(goal.requires.map(resolve));
    const facts = goal.factSources && new Set(goal.factSources.map(resolve));
    const recheck = [];
    for (const id of required) {
      if (id === goal.corrects) continue;
      const changed = changedSources(id);
      if (!changed.size) continue;
      recheck.push(id);
      const needsValue = facts?.delete(id);
      for (const upstream of changed) {
        // A correction may itself need the earlier write as evidence.
        // Keep its receipt for reconciliation, never depend on ourselves.
        if (upstream === goal.id) continue;
        required.add(upstream);
        if (needsValue) facts.add(upstream);
      }
    }
    if (goal.requires.some(id => !required.has(id)) || required.size !== goal.requires.length ||
        recheck.length !== (goal.recheckSources?.length ?? 0) ||
        recheck.some(id => !goal.recheckSources?.includes(id))) edits.add(goal.id);
    goal.requires = [...required];
    if (recheck.length) goal.recheckSources = recheck;
    else delete goal.recheckSources;
    if (facts) goal.factSources = [...facts];
  }
}

function validateDependencies(goals) {
  const byId = new Map(goals.map(goal => [goal.id, goal]));
  const path = new Set(), checked = new Set();
  function visit(id) {
    if (path.has(id)) throw new Error('前置目标不能形成循环。');
    const goal = byId.get(id);
    if (!goal) throw new Error('请核对前置目标编号。');
    if (!active(goal) || checked.has(id)) return;
    path.add(id);
    goal.requires.forEach(visit);
    path.delete(id);
    checked.add(id);
  }
  for (const goal of goals) visit(goal.id);
}

function applyChanges(goals, nextId, proposal, blockedBefore) {
  const draft = goals.map(goal => ({ ...goal }));
  const edits = new Set(), front = [], used = [];
  // Freeze input on an interim withdrawal without pausing transcription
  // reconciliation. The final phrase may narrow a pause to a local edit.
  // Stop remains terminal even before the utterance is final.
  const changes = proposal.map(change =>
    !change.confirmed && (change.corrects || ['hold', 'cancel', 'pause'].includes(change.op))
      ? { ...change, op: 'block' } : change);
  // Keep the entire positive instruction and its possible negation together
  // until reconciliation. Consuming just the old action leaves an orphaned
  // correction which the model could apply to an unrelated earlier task.
  const gap = changes.findIndex(change => change.op === 'wait');
  const blocked = changes.some(change => change.op === 'block') ||
    (gap >= 0 && (changes[gap].confirmed || changes.slice(gap + 1).some(change =>
      ['add', 'prepend', 'revise', 'approve', 'continue', 'resume'].includes(change.op)))) ||
    (blockedBefore && changes.some(change => !change.confirmed || change.op === 'wait'));
  let control, incomplete = false, deferredGoal = false;
  for (const { op, id, task, quote, kind: intent, requires, ranges, confirmed, truncated,
    independent, corrects, factSources } of changes) {
    const applicationOnly = intent === 'launch';
    const actionOnly = intent === 'apply';
    const kind = applicationOnly ? 'navigate' : actionOnly ? 'act' : intent;
    const add = op === 'add' || op === 'prepend';
    const incompleteEdit = !confirmed && (kind !== 'navigate' || truncated);
    const pendingRevision = op === 'revise' && incompleteEdit;
    if (blocked && !pendingRevision && !['stop', 'pause', 'hold', 'cancel', 'block', 'wait'].includes(op)) continue;
    // Keep an incomplete non-navigation span for the final pass even when
    // the provider incorrectly returned it as actionable in a partial.
    // A provisional filler can be the beginning of a qualifier. Never
    // consume just that prefix and reinterpret the rest as an instruction.
    // Numbering is relative to the complete batch. A skipped addition must
    // never transfer its id to a later task or redirect a dependency.
    if (add && incompleteEdit) deferredGoal = true;
    const defer = (deferredGoal && (add || op === 'revise')) ||
      (!confirmed && ['continue', 'resume', 'ignore'].includes(op)) ||
      (op === 'approve' && (!confirmed || truncated));
    if (op === 'wait' || op === 'block' || defer) {
      if (confirmed) incomplete = true;
      continue;
    }
    let target = id;
    if (add) {
      target = 'G' + nextId++;
      draft.push({ id: target, version: 1, status: 'ready' });
    } else if (id) {
      if (edits.has(id)) throw new Error('同一个目标只能提交一条最终变更。');
      edits.add(id);
    }
    if (target) {
      const goal = draft.find(row => row.id === target);
      if (!goal || !active(goal)) throw new Error('目标已结束，请核对最新清单。');
      // Only a reply to an actual planner question carries the original
      // request into the revision. A user hold or ASR rewrite is not a question.
      if (op !== 'approve') delete goal.approved;
      if (!['reorder', 'approve'].includes(op) && (op !== 'revise' || goal.status !== 'held')) delete goal.clarification;
      if (pendingRevision) {
        // Keep both the prior task and all the correcting words. The prior
        // action must stay suspended even if the final patch only says wait.
        if (!goal.userHold) {
          goal.status = 'held';
          goal.reason = '等待完整修订。';
        }
        continue;
      }
      if (add || op === 'revise') {
        if (requires.some(key => !draft.some(row => row.id === key && row.status !== 'cancelled'))) {
          throw new Error('只能依赖已有或本批较早新增的有效目标。');
        }
        if (op === 'revise') goal.previous = goal.text;
        if (corrects) goal.corrects = corrects;
        if (independent) goal.independent = true;
        else delete goal.independent;
        if (factSources) goal.factSources = factSources;
        else delete goal.factSources;
        Object.assign(goal, { text: task, kind, requires, source: quote, ranges });
        if (goal.corrects && !requires.includes(goal.corrects)) goal.requires = [...requires, goal.corrects];
        if (applicationOnly) goal.applicationOnly = true;
        else delete goal.applicationOnly;
        if (actionOnly) goal.actionOnly = true;
        else delete goal.actionOnly;
        if (!goal.userHold) {
          goal.status = 'ready';
          delete goal.reason;
        }
      } else if (op === 'approve') {
        if (goal.status !== 'held' || !goal.clarification?.approval || goal.userHold) {
          throw new Error('只能同意正在等待明确确认的原操作。');
        }
        Object.assign(goal, { status: 'ready', approved: true, source: quote, ranges });
        delete goal.reason;
      } else if (op === 'hold') {
        goal.status = 'held';
        goal.userHold = true;
        goal.reason = '按要求暂缓。';
      } else if (op === 'continue') {
        goal.status = 'ready';
        delete goal.reason;
        delete goal.userHold;
      } else if (op === 'cancel') {
        goal.status = 'cancelled';
        delete goal.reason;
      }
      if (op === 'reorder' || op === 'prepend' || corrects) front.push(goal);
    } else if (op !== 'ignore') {
      if (control) throw new Error('请只保留最后一个全局控制要求。');
      control = op;
    }
    for (const range of ranges) used.push({ ...range, target, added: add, ignored: op === 'ignore' });
  }
  if (draft.filter(active).length > 64) throw new Error('待办已满，未处理原话已保留，请取消或合并任务。');
  redirectCorrections(draft, edits);
  validateDependencies(draft);
  invalidate(draft, edits);
  return {
    goals: [...front, ...draft.filter(goal => !front.includes(goal))],
    nextId, control, blocked, incomplete, used,
  };
}

// The host owns the only mutable copy. Each network request sees a snapshot
// and can propose a patch, but cannot mark a result verified.
export function createMarinaQueue({
  propose, onChange = () => {}, onControl = () => {}, onError = () => {}, onNotice = () => {},
  trace = () => {}, signal, debounceMs = 150, taskGraph = true, prepareNavigation, canRestate,
}) {
  const utterances = new Map(), finalIds = new Set();
  const originals = new Map();
  // Keep completion order even if a prerequisite stays pinned for many turns.
  // A null value means the full record is still in goals.
  const ended = new Map();
  let qualifier;
  let goals = [], nextId = 1, textId = 0, authority = 0;
  let paused = false, closed = false, blocked = false, failed = false;
  let due = Infinity, queuedAt, timer, request, reviewingTail = false, blockedTail;
  let deferred, wake;

  function historySummary() {
    return [...ended.values()].filter(Boolean).map(row => ({ ...row }));
  }

  function trim() {
    const byId = new Map(), required = new Set();
    for (const goal of goals) {
      byId.set(goal.id, goal);
      if (active(goal)) required.add(goal.id);
      else if (!ended.has(goal.id)) ended.set(goal.id, null);
    }
    // Visit dependencies transitively, independently of queue ordering.
    for (const id of required) {
      for (const dependency of byId.get(id)?.requires ?? []) required.add(dependency);
    }

    let count = 0, characters = 1;
    for (const id of [...ended.keys()].slice(0, -recentLimit).reverse()) {
      const goal = byId.get(id);
      if (goal && required.has(id)) continue;
      byId.delete(id);
      if (goal?.status === 'cancelled') {
        ended.delete(id);
        continue;
      }
      const summary = ended.get(id) ?? { id, text: excerpt(goal.text, 64), fact: excerpt(goal.fact, 128) };
      characters += JSON.stringify(summary).length + 1;
      count++;
      if (count > summaryLimit || characters > summaryBudget) ended.delete(id);
      else ended.set(id, summary);
    }
    goals = [...byId.values()];
    const retained = new Set(goals.filter(active).flatMap(goal => goal.ranges.map(range => range.id)));
    for (const id of originals.keys()) if (!retained.has(id)) originals.delete(id);
  }

  function requiredVersions(goal) {
    return Object.fromEntries(goals.filter(row => goal.requires.includes(row.id))
      .map(row => [row.id, row.version]));
  }

  function describe(goal) {
    const result = { ...structuredClone(goal), authority, confirmed: goal.ranges.every(range => finalIds.has(range.id)) };
    if (taskGraph && active(goal) && goal.requires.length) {
      result.requiredVersions = requiredVersions(goal);
    }
    if (goal.status === 'ready' && goal.requires.some(id => goals.some(row => row.id === id && row.status === 'cancelled'))) {
      result.reason = '前置任务已取消，请确认后续要求。';
    }
    return result;
  }

  function runnable(goal) {
    return goal.status === 'ready' &&
      goal.requires.every(id => goals.some(row => row.id === id && row.status === 'done')) &&
      (goal.kind === 'navigate' || goal.ranges.every(range => finalIds.has(range.id)));
  }

  function selected() {
    if (closed || paused || failed || blocked || blockedTail) return;
    const first = goals.find(runnable);
    if (!same(first, deferred)) return first;
    return goals.find(goal => goal.id === deferred.assigned && runnable(goal));
  }

  function independentGoal() {
    return goals.find(goal => goal.independent && runnable(goal) &&
      goal.ranges.every(range => finalIds.has(range.id)));
  }

  function canDefer(goal) {
    if (!taskGraph || deferred || pending() || !valid(goal)) return false;
    const current = selected();
    return !current.independent && ['act', 'navigate'].includes(current.kind) &&
      current.ranges.every(range => finalIds.has(range.id)) && Boolean(independentGoal());
  }

  function defer(goal, condition, delayMs = 1500) {
    if (!canDefer(goal) || typeof condition !== 'string' || !condition.trim() ||
        !Number.isFinite(delayMs) || delayMs < 0 || delayMs > 30_000) return false;
    const assigned = independentGoal().id;
    selected().waitingFor = excerpt(condition, 300);
    deferred = { id: goal.id, version: goal.version, assigned, started: performance.now(), delayMs };
    authority++;
    trace('goal-wait', { id: goal.id, status: 'wait', version: goal.version, duration: delayMs });
    onChange();
    return true;
  }

  // Never take focus from an in-progress independent goal because a timer
  // expired. Re-evaluate the deadline only at a goal boundary or revision.
  function updateWait() {
    if (!deferred) return;
    clearTimeout(wake);
    const current = same(goals.find(runnable), deferred);
    const elapsed = performance.now() - deferred.started;
    if (current) {
      if (goals.some(goal => goal.id === deferred.assigned && goal.independent && runnable(goal))) return;
      if (elapsed < deferred.delayMs) {
        deferred.assigned = independentGoal()?.id;
        if (!paused && !deferred.assigned) {
          wake = setTimeout(() => {
            updateWait();
            onChange();
          }, Math.ceil(deferred.delayMs - elapsed));
        }
        return;
      }
    }
    trace('goal-wait', { id: deferred.id, status: current ? 'resume' : 'cancelled', version: deferred.version, duration: elapsed });
    deferred = undefined;
    authority++;
  }

  function next() {
    const goal = selected();
    if (!goal) return null;
    const sources = new Set(goal.ranges.map(range => range.id));
    const original = [...sources].map(id => {
      const entry = utterances.get(id);
      return entry ? originalText(entry) : originals.get(id);
    });
    return { ...describe(goal), original };
  }

  function uncheckedTail(goal) {
    if (goal?.kind !== 'navigate') return;
    const entry = utterances.get(goal.ranges.at(-1).id);
    if (entry && !entry.final && entry.tail.trim() && entry.tail !== entry.checkedTail) return entry;
  }

  function pending() {
    return Boolean(request || due !== Infinity || failed || blocked || blockedTail || uncheckedTail(selected()) ||
      [...utterances.values()].some(entry => !entry.final && (!entry.text || !fullyConsumed(entry))));
  }

  function valid(goal) {
    const current = selected();
    if (!same(current, goal) || goal.authority !== authority) return false;
    if (!pending()) return true;
    // Only the already understood low-impact prefix of this same utterance
    // can keep moving while another snapshot is being classified.
    const source = current.ranges.at(-1).id;
    return current.kind === 'navigate' && !finalIds.has(source) &&
      [...utterances.keys()].every(id => id === source);
  }

  // Let a stable low-impact prefix start immediately. A provisional suffix
  // is checked in parallel and can revoke the still-running flight, but it no
  // longer blocks the prefix while the check is in flight.
  function canDispatch(goal) {
    if (due !== Infinity || !valid(goal)) return false;
    if (request) return reviewingTail;
    const entry = uncheckedTail(goal);
    if (entry) void analyze(entry);
    return !failed;
  }

  function settle(goal, status, value, approval = false) {
    if (!canDispatch(goal) || !value) return false;
    const current = selected();
    current.status = status;
    delete current.approved;
    delete current.waitingFor;
    if (status === 'done') {
      delete current.clarification;
      current.fact = structuredClone(value);
      if (taskGraph && current.requires.length) current.requiredVersions = requiredVersions(current);
    } else {
      current.reason = String(value);
      // The short quote may omit a restriction across a speech boundary.
      // Keep that original for this goal only, including a second question.
      current.clarification ??= { source: current.source };
      current.clarification.question = current.reason;
      if (approval) current.clarification.approval = true;
      else delete current.clarification.approval;
      if (goal.original?.length && goal.original.join('\n') !== current.source) {
        current.clarification.original = goal.original;
      }
      invalidate(goals, new Set([current.id]));
    }
    trace('goal-result', { id: goal.id, version: goal.version, status });
    trim();
    updateWait();
    onChange();
    return true;
  }

  function abort() {
    clearTimeout(timer);
    timer = undefined;
    due = Infinity;
    queuedAt = undefined;
    request?.abort();
    request = undefined;
    reviewingTail = false;
  }

  function schedule(delay) {
    if (closed || paused) return;
    queuedAt ??= performance.now();
    const deadline = performance.now() + delay;
    if (timer && due <= deadline) return;
    due = Math.min(due, deadline);
    if (request) return;
    clearTimeout(timer);
    timer = setTimeout(analyze, Math.max(0, due - performance.now()));
  }

  function originalText(entry) {
    return entry.qualifier ? entry.qualifier + '\n' + entry.text : entry.text;
  }

  function consume(patch, spans) {
    goals = patch.goals;
    nextId = patch.nextId;
    blocked = patch.blocked;
    failed = false;
    for (const range of patch.used) utterances.get(range.id).used.push(range);
    if (blocked) {
      for (const span of spans) {
        const entry = utterances.get(span.id);
        if (span.final || !entry) continue;
        entry.disputed = true;
        // The final transcript may already be queued behind this reply.
        // Regroup the same unsent prefix without aborting that next pass.
        if (entry.final) restateUnsent(entry);
      }
    }
    for (const entry of utterances.values()) {
      if (qualifier) {
        if (!entry.typed) entry.qualifier = qualifier;
        qualifier = undefined;
      }
      entry.used.sort((a, b) => a.start - b.start);
      if (entry.final && fullyConsumed(entry)) {
        originals.set(entry.id, originalText(entry));
        if (!entry.typed && entry.used.length && entry.used.every(range => range.ignored)) {
          qualifier = entry.text.slice(-512);
        }
        utterances.delete(entry.id);
      }
    }
    trim();
    updateWait();
    trace('intent-applied', { targets: goals.filter(active).length, blocked,
      status: patch.control ?? (blocked || blockedTail ? 'blocked' : 'accepted') });
    for (const goal of goals.filter(active)) {
      const status = goal.status === 'held' ? 'held' : runnable(goal) ? 'ready' : 'pending';
      trace('intent-goal', { id: goal.id, version: goal.version, status, step: Number(goal.id.slice(1)),
        reason: status === 'pending' && goal.requires.length ? 'dependency' : undefined });
    }
    if (patch.incomplete) onNotice('还有未说完整的要求，请继续补充。');
    if (patch.control === 'pause') pause();
    if (patch.control === 'stop') close();
    if (patch.control) onControl(patch.control);
  }

  async function analyze(tailEntry) {
    const queued = queuedAt;
    queuedAt = undefined;
    timer = undefined;
    due = Infinity;
    if (paused || closed) return;
    const current = new AbortController();
    const tail = tailEntry?.tail;
    request = current;
    let correction;
    try {
      if (tailEntry) {
        reviewingTail = true;
        trace('intent-tail', { characters: tail.length });
        const reply = await propose({ ...tailSnapshot(tailEntry, goals), signal: current.signal });
        if (current.signal.aborted || tailEntry.tail !== tail) return;
        if (reply?.verdict === 'clear' && Object.keys(reply).length === 1) {
          tailEntry.checkedTail = tail;
        } else {
          // Only a new reading of this utterance can lift its withdrawal.
          // A different utterance may finish first.
          blockedTail = tailEntry;
          tailEntry.disputed = true;
        }
        return;
      }
      for (let attempt = 0; attempt < 2; attempt++) {
        const snapshot = intentSnapshot(utterances.values(), goals, nextId, correction, historySummary(), taskGraph);
        if (!snapshot) {
          failed = blocked = false;
          return;
        }
        const versions = goals.map(({ id, version, status }) => ({ id, version, status }));
        const { messages, schema } = snapshot;
        trace('intent-snapshot', { step: attempt + 1, characters: snapshot.pending.length, spans: snapshot.spans.length,
          duration: !attempt && queued !== undefined ? performance.now() - queued : undefined });
        let prepared;
        const [span] = snapshot.spans;
        if (prepareNavigation && !attempt && !blocked && !blockedTail && !goals.some(active) &&
            snapshot.spans.length === 1 && span.start === 0 && !utterances.get(span.id)?.qualifier) {
          prepared = await prepareNavigation({ ...snapshot, typed: utterances.get(span.id)?.typed }, current.signal);
          if (current.signal.aborted) return;
        }
        let reply;
        try {
          reply = await propose({ ...(prepared?.request ?? { messages, schema }), signal: current.signal });
        } catch (error) {
          if (!prepared || current.signal.aborted || error.code !== 'DESKTOP_MODEL_ERROR') throw error;
          // A provider may not support the optional field. Retry the plain
          // patch without consuming any of the original words.
          continue;
        }
        if (current.signal.aborted) return;
        if (versions.some(old => !goals.some(goal => same(goal, old) && old.status === goal.status))) {
          due = 0;
          return;
        }
        let patch;
        try {
          const patchReply = prepared && Object.hasOwn(reply ?? {}, 'pick') &&
            Object.keys(reply).length === 2 ? { changes: reply.changes } : reply;
          const changes = parseIntent(snapshot, patchReply, utterances);
          patch = applyChanges(goals, nextId, changes, blocked);
        } catch (error) {
          correction = error.message;
          if (error.code === 'QUOTE_MISMATCH' && attempt === 1) {
            correction = '有部分原话未能准确对应到任务。请继续重试，或分句补充要求。';
          }
          if (due !== Infinity) return; // the next request already has fresher evidence
          continue;
        }
        const boundary = snapshot.boundary;
        const entry = boundary && utterances.get(boundary.id);
        if (entry && entry.text === boundary.text && entry.tail === boundary.tail &&
            snapshot.spans.some(span => span.id === entry.id)) {
          entry.checkedTail = boundary.tail;
          if (blockedTail === entry) blockedTail = undefined;
        }
        consume(patch, snapshot.spans);
        if (prepared && reply.changes.length === 1 && reply.changes[0].op === 'add' &&
            reply.changes[0].kind === 'navigate') prepared.commit(next(), reply.pick);
        return;
      }
      failed = true;
      onError('任务清单待核对，原话已保留。' + correction);
    } catch (error) {
      if (!current.signal.aborted && tailEntry?.tail === tail) {
        failed = true;
        onError(error?.code === 'DESKTOP_RATE_LIMIT'
          ? '整理任务时遇到模型限流，原话已保留，请稍后继续。'
          : '暂时无法整理任务，原话已保留，请恢复后重试。');
      }
    } finally {
      if (request === current) {
        request = undefined;
        reviewingTail = false;
        if (due !== Infinity) schedule(0);
        onChange();
      }
    }
  }

  function overwrite(entry, text, discard) {
    abort();
    let common = 0;
    while (common < text.length && entry.text[common] === text[common]) common++;
    const replaced = new Set();
    for (const range of entry.used) {
      if (range.end <= common) continue;
      const goal = goals.find(row => row.id === range.target);
      if (!goal || !active(goal) || !goal.ranges.some(ref => ref.id === entry.id)) continue;
      goal.status = discard ? 'cancelled' : 'held';
      delete goal.clarification;
      delete goal.approved;
      goal.reason = discard ? '转写未确认。' : '原话改写，请核对。';
      replaced.add(goal.id);
    }
    invalidate(goals, replaced);
    updateWait();
    entry.used = entry.used.filter(range => range.end <= common);
    trace('intent-rewrite', { replaced: replaced.size, discard });
  }

  // A disputed suffix can refer to an ordinal in the entire sentence. If
  // none of its provisional goals ever reached the input lane, let the final
  // transcript replace them together. Never recycle IDs or erase a receipt.
  function restateUnsent(entry) {
    if (!canRestate || !entry.disputed || !entry.used.length || utterances.size !== 1) return;
    const added = new Set(entry.used.filter(range => range.added).map(range => range.target));
    if (entry.used.some(range => !added.has(range.target))) return;
    const provisional = goals.filter(goal => added.has(goal.id));
    if (provisional.length !== added.size || provisional.some(goal =>
      goal.status !== 'ready' || goal.kind !== 'navigate' || !canRestate(goal.id) ||
      goal.ranges.some(range => range.id !== entry.id)) ||
      goals.some(goal => !added.has(goal.id) && goal.requires.some(id => added.has(id)))) return;
    goals = goals.filter(goal => !added.has(goal.id));
    entry.used = [];
    trace('intent-rewrite', { status: 'replay', targets: added.size });
    return true;
  }

  function transcript({ id, revision, text, tail = '', final = false }, typed = false) {
    if (closed || !id || finalIds.has(id) || !Number.isSafeInteger(revision) ||
        typeof text !== 'string' || typeof tail !== 'string') return false;
    const entry = utterances.get(id) ?? { id, revision: -1, text: '', used: [], typed };
    if (revision <= entry.revision) return false;
    const retained = [...utterances.values()].reduce((total, item) => total + item.text.length, 0);
    if (retained - entry.text.length + text.length > 32768 || (!utterances.has(id) && utterances.size >= 128)) {
      failed = true;
      abort();
      onError('未处理的话段已满，最新一段未接收。请先处理积压的要求，再重说最后一段。');
      return false;
    }
    const discard = final && !text.trim();
    if (final && !discard && restateUnsent(entry)) abort();
    const last = entry.used.at(-1);
    const extended = last?.target && text.startsWith(entry.text) && last.end === entry.text.length && text.length > last.end &&
      !/[\s，。！？、；：,.!?;:]/u.test(text.slice(last.end - 1, last.end + 1)) &&
      goals.some(goal => goal.id === last.target && active(goal));
    const rewrite = discard || !text.startsWith(entry.text) || extended;
    const updated = text !== entry.text;
    if ((updated || final) && reviewingTail) abort();
    if (updated || tail !== entry.tail) delete entry.checkedTail;
    if (final && blockedTail === entry) blockedTail = undefined;
    if (rewrite) overwrite(entry, extended ? text.slice(0, last.start) : text, discard);
    if (final) finalIds.add(id);
    if (!utterances.has(id)) {
      if (!typed) entry.qualifier = qualifier;
      qualifier = undefined;
    }
    Object.assign(entry, { revision, text, tail, final });
    utterances.set(id, entry);
    if (discard || (final && fullyConsumed(entry))) {
      if (!discard) originals.set(id, originalText(entry));
      utterances.delete(id);
      trim();
    }
    trace('intent-input', { revision, final, characters: text.length, tentative: tail.length });
    if (updated || final) schedule(final || rewrite ? 0 : debounceMs);
    onChange();
    return true;
  }

  function text(input) {
    if (typeof input !== 'string' || !input.trim()) return false;
    return transcript({ id: 'text:' + ++textId, revision: 1, text: input, final: true }, true);
  }

  function pause() {
    if (closed || paused) return;
    paused = true;
    authority++;
    clearTimeout(wake);
    abort();
    onChange();
  }

  function resume() {
    if (closed) return;
    paused = false;
    updateWait();
    schedule(0);
    onChange();
  }

  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(wake);
    deferred = undefined;
    abort();
    blockedTail = undefined;
    utterances.clear();
    originals.clear();
    ended.clear();
    qualifier = undefined;
    finalIds.clear();
    goals = [];
    signal?.removeEventListener('abort', close);
  }

  if (signal?.aborted) close();
  else signal?.addEventListener('abort', close, { once: true });
  return {
    transcript, text, next, valid, canDispatch, canDefer, defer, pending, pause, resume, close,
    summary: () => goals.map(describe), historySummary,
    complete: (goal, fact) => settle(goal, 'done', fact),
    hold: (goal, reason, approval) => settle(goal, 'held', reason, approval),
  };
}
