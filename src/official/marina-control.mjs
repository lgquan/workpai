import { createHash, randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { setTimeout as wait } from 'node:timers/promises';
import { createMarinaDesktop } from './marina-desktop.mjs';
import { createAnnotationLayer } from './marina-annotation.mjs';
import { sameBounds, sameSurface, targetRadius } from './marina-desktop-frames.mjs';
import {
  changedWorkspace, earlierImage, editDetail, previousImage, rememberVisual, replacedLanding, sameClick, visualEvidence,
} from './marina-control-vision.mjs';
import { createMarinaQueue } from './marina-queue.mjs';
import { planDesktopStep, preferNativeClick } from './marina-control-planner.mjs';
import { createDesktopBlackboard } from './marina-blackboard.mjs';
import {
  bindPrediction, navigationChoices, navigationReverted, pickedNavigation, predictionLimit, rebindPrediction,
} from './marina-prediction.mjs';
import { chooseNavigation, predictNavigation, withNavigation } from './marina-navigation.mjs';
import { desktopCoverage, dispatchedButtons, focusedEditorAtClick, locationSource } from './marina-desktop-coverage.mjs';

const diagnostic = channel('workpai.marina.desktop');
const stallLimit = { ms: 90_000, observations: 12, inputs: 6 };

function desktopFeatures(value, fastNavigation) {
  // Enable only the measured short protocol on the tested route. Predictions
  // attached to a full decision still require the explicit two/three flag.
  const defaults = 'coverage,board,graph,native';
  value ??= fastNavigation ? defaults + ',adaptive,compact,fused,continuation' : defaults;
  const enabled = new Set(value.split(',').map(name => name.trim()));
  const has = name => enabled.has('all') || enabled.has(name);
  const shadow = enabled.has('shadow');
  const steps = has('three') ? 3 : shadow || has('two') ? 2 : 0;
  return {
    steps, shadow, navigationSteps: steps || (has('continuation') ? 3 : 0),
    coverage: has('coverage'), board: has('board') || has('experience'),
    graph: has('graph'), native: has('native'), experience: has('experience'),
    adaptive: has('adaptive'), compact: has('compact'), fused: has('fused'),
    prefetch: has('prefetch') || has('fused'),
  };
}

function canLeave(view, prior, run) {
  return view?.uia?.status === 'available' && !view.uia.truncated && !view.uia.modal && !view.frame.menu &&
    !view.frame.caret && !run.strictFinal && !run.edited && !run.audit && !run.recheck &&
    (!prior || prior.status === 'dispatched' && prior.effect === 'navigate' && prior.action.kind !== 'drag') &&
    !view.controls.some(row => row.selection || row.selectionTruncated || row.role === 'Window' && view.uia.modal === undefined ||
      row.focused && row.role === 'Edit');
}

function resetStall(run) {
  run.stall = { ms: 0, observations: 0, inputs: 0 };
}

// Notes describe a past observation, never permission to act. Replace the
// snapshot so an in-flight decision cannot see changes made after its request.
function recordObservation(run, decision) {
  const { previous, evidence, pending, retain } = decision;
  const source = { version: run.version, step: run.steps };
  const observation = { ...source, previous, evidence: excerpt(evidence), pending };
  const memory = { ...run.memory, observation };
  if (retain) memory.retained = { ...source, text: retain };
  // A later image can overturn the initial assessment from controls alone.
  if (memory.setbacks?.at(-1)?.step === run.steps) {
    memory.setbacks = memory.setbacks.slice(0, -1);
  }
  if (previous === 'absent' && run.verified !== run.steps) {
    const failed = { ...source, expected: excerpt(run.receipt.expect), evidence: observation.evidence };
    memory.setbacks = [...(memory.setbacks ?? []).slice(-2), failed];
  }
  run.memory = memory;
}

function excerpt(text) {
  const characters = Array.from(text.trim());
  return characters.length > 240 ? characters.slice(0, 239).join('') + '…' : text.trim();
}

// Compare the landing site across UIA and image proposals. Retain the
// original control reference for execution and its live native checks.
function clickSite(action, control, header) {
  if (!control) return action;
  if (header && action.kind === 'click') return { kind: 'click', unit: 'pixel', ...header };
  return {
    kind: action.kind, unit: 'pixel',
    x: control.x + Math.floor(control.width / 2),
    y: control.y + Math.floor(control.height / 2),
  };
}

export function recordDesktopEvent(event, {
  kind, status, step, elapsed, duration, requestId, task, frame, source, reason, controls, version, targets,
  proposalId, observation, priorStep, previous, prerequisite, misses, samples, remainingInputs, remainingObservations,
  dispatchedAt, completedAt, response, parentProposalId, sequenceIndex, native, visited, truncated, timing,
  inputTokens, cachedInputTokens, outputTokens, imageTokens, imageCount, reasoningTokens, model, requested, effort,
} = {}) {
  diagnostic.publish({
    event, at: performance.now(), kind, status, step, task, frame, source, reason, model, requested, effort,
    request: requestId, input: inputTokens, cachedInput: cachedInputTokens, output: outputTokens,
    proposalId, observation, priorStep, previous, prerequisite, misses, samples, remainingInputs, remainingObservations,
    dispatchedAt, completedAt, response, parentProposalId, sequenceIndex, native, visited, truncated, timing,
    image: imageTokens, imageCount, controls, version, targets,
    reasoning: reasoningTokens, duration: elapsed ?? duration,
  });
}

function sameGoal(a, b) {
  return a && b && a.id === b.id && a.version === b.version;
}

// Only use a complete executable stem or window title as supporting evidence.
// Avoid treating a shorter name inside another product as a match.
function namesApplication(goal, application) {
  if (!application) return false;
  const name = application.toLowerCase();
  const mentions = text => {
    const index = text.toLowerCase().indexOf(name);
    return index >= 0 && !/[a-z0-9_]/iu.test(text.charAt(index - 1) + text.charAt(index + name.length));
  };
  return mentions(goal.source) && mentions(goal.text);
}

function visibleState(view) {
  return view.controls.map(({ id, ...control }) => JSON.stringify(control));
}

function difference(before, after) {
  const existing = new Set(after);
  return before.filter(item => !existing.has(item)).slice(0, 20).map(item => JSON.parse(item));
}

// A document can scroll without exposing any of its children through UIA.
// Sample its interior, avoiding the edges where system clocks usually live.
function viewportSample({ width, height, data }) {
  const sample = Buffer.alloc(64 * 48 * 3);
  let at = 0;
  for (let row = 0; row < 48; row++) {
    const y = Math.floor((row + 8) * height / 64);
    for (let col = 0; col < 64; col++) {
      const x = Math.floor((col + 8) * width / 80);
      const offset = (y * width + x) * 4;
      sample[at++] = data[offset];
      sample[at++] = data[offset + 1];
      sample[at++] = data[offset + 2];
    }
  }
  return sample;
}

function hashRegion(key, frame, { x, y }, radius) {
  const left = Math.max(0, x - radius.x);
  const right = Math.min(frame.width, x + radius.x + 1);
  const bottom = Math.min(frame.height, y + radius.y + 1);
  for (let row = Math.max(0, y - radius.y); row < bottom; row++) {
    const offset = row * frame.width;
    key.update(frame.data.subarray((offset + left) * 4, (offset + right) * 4));
  }
}

// Compare the same region across observations. For a drag, sample along
// the path as well as its endpoints, including closed and two-point paths.
function targetKey(frame, action) {
  if (action.unit !== 'pixel' || !frame.data) return;
  const points = action.points ?? [action];
  if (points.some(p => p.x >= frame.width || p.y >= frame.height)) return;
  const key = createHash('sha256');
  if (action.kind !== 'drag') {
    hashRegion(key, frame, points.at(-1), targetRadius);
    return key.digest('hex');
  }
  const radius = { x: 2, y: 2 };
  hashRegion(key, frame, points[0], radius);
  for (let i = 1; i < points.length; i++) {
    const start = points[i - 1];
    const dx = points[i].x - start.x, dy = points[i].y - start.y;
    const count = Math.min(64, Math.max(1, Math.ceil(Math.hypot(dx, dy) / 8)));
    for (let j = 1; j <= count; j++) {
      const x = Math.round(start.x + dx * j / count);
      const y = Math.round(start.y + dy * j / count);
      hashRegion(key, frame, { x, y }, radius);
    }
  }
  return key.digest('hex');
}

function pagingAction(action) {
  return action.kind === 'scroll' || (action.kind === 'key' && /^page(up|down)$/iu.test(action.key));
}

const scrollRetry = '滚动落点不可用，未执行。勿重复该中心，改选滚动区域内明确可用的空白处。若焦点正确、符合翻页目标且用户允许键盘，可改用 PageDown 或 PageUp。';

// Compare the same action's surroundings across observations. Frame IDs,
// control numbering, a focus ring and unrelated desktop pixels are volatile.
function sceneKey(view, action, target) {
  const { frame, controls, title } = view;
  const keyboard = ['type', 'key', 'hotkey'].includes(action.kind);
  const paging = pagingAction(action);
  // Some providers expose document text and selection only while the
  // document owns focus. Clicking a button hides those fields by itself.
  const rows = controls.map(item => JSON.stringify([
    item.role, item.name, item.context, item.enabled, item.selected, item.toggle, item.expansion,
    (keyboard || item.role === 'Edit') && item.value,
    keyboard && [item.focused, item.selection, item.selectionStart],
    paging && [item.x, item.y],
  ]));
  const key = createHash('sha256');
  const scene = JSON.stringify([frame.foreground, title, rows.sort()]);
  key.update(scene.replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/gu, '<time>'));
  if (paging && frame.data) {
    key.update(viewportSample(frame));
  } else if (target) {
    key.update(target);
  }
  return key.digest('hex');
}

// Browser chrome can expose controls even when the document is a single
// drawing surface. Require a substantial transition beyond the click area.
function replacedView(before, frame) {
  const prior = viewportSample(before);
  const current = viewportSample(frame);
  let changed = 0;
  for (let i = 0; i < current.length; i += 3) {
    const delta = Math.abs(prior[i] - current[i]) + Math.abs(prior[i + 1] - current[i + 1]) +
      Math.abs(prior[i + 2] - current[i + 2]);
    if (delta >= 90) changed++;
  }
  const samples = current.length / 3;
  return changed >= samples * 0.25;
}

// A routine navigation can finish in the decision that read the new state.
// The receipt alone, a local hover or an old partial view is not sufficient.
function navigationConfirmed(run, decision, changes, before, view) {
  const receipt = run.receipt;
  if (!before || receipt?.status !== 'dispatched' || receipt.effect !== 'navigate' ||
      decision.previous !== 'applied' || decision.detail ||
      run.audit || run.feedback || run.waits || run.misses || run.recheck) return false;
  const target = receipt.action;
  if (!['click', 'double_click', 'right_click', 'scroll'].includes(target.kind)) return false;
  if (!changes?.targetChanged || !replacedLanding(before, view.frame, target)) return false;
  // Focus, selection ranges and geometry change on hover or layout alone.
  const content = ({ role, name, value, selected, toggle, expansion }) =>
    JSON.stringify([role, name, value, selected, toggle, expansion]).replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/gu, '<time>');
  const prior = new Set(changes.disappeared.map(content));
  return changes.appeared.some(item => !prior.has(content(item))) || replacedView(before, view.frame);
}

// The planner has just seen the full desktop and confirmed the direct
// effect. A closed owned dialog or a changed document is enough for an
// action-only request, but cannot attest to the stored contents. A transient
// foreground gap requests a fresh view without disputing the receipt.
function localActionConfirmed(goal, run, decision, view, goals) {
  const receipt = run.receipt;
  if (!goal.confirmed || receipt.goal !== goal.id || receipt.version !== goal.version ||
      receipt.status !== 'dispatched' || !receipt.accepted || receipt.verificationPending ||
      decision.previous !== 'applied' || decision.detail || run.audit || run.feedback ||
      view.frame.menu || view.uia?.modal || !view.frame.foreground) return false;
  if (goals.some(item => (item.status === 'ready' || item.status === 'held') && item.requires.includes(goal.id))) return false;
  if (view.frame.foreground !== run.origin) return view.frame.foreground === run.commitOwner;
  return (run.commitModal && view.uia?.modal === false) ||
    Boolean(view.title && receipt.title && view.title !== receipt.title);
}

function confirmationSurface(view, run) {
  if (!view || !run.commitOwner || run.commitOwner === '0' || view.rootOwner !== run.commitOwner ||
      view.frame.foreground === run.origin || view.frame.menu ||
      view.uia?.status !== 'available' || view.uia.truncated || !view.uia.modal ||
      !view.controls.some(item => item.role === 'Button' && item.enabled !== false) ||
      !view.controls.some(item => item.role === 'Text' && item.name)) return;
  const rows = view.controls.map(({ role, name, context, enabled, value }) =>
    JSON.stringify([role, name, context, enabled, value])).sort();
  return JSON.stringify([view.frame.foreground, view.rootOwner, view.document, view.title, rows]);
}

async function waitForChange(desktop, frame, signal) {
  const end = performance.now() + 1800;
  do {
    await wait(180, undefined, { signal });
    let fresh;
    try {
      fresh = await desktop.sample();
    } catch (error) {
      // A switch during sampling is itself a change. Inspect the new view.
      if (error.code === 'STALE_FOREGROUND') return;
      throw error;
    }
    if (fresh.foreground !== frame.foreground || fresh.focus !== frame.focus || !fresh.data.equals(frame.data)) return;
  } while (performance.now() < end);
}

// One revocable native input lane. Speech analysis stays independent of the
// planner. Only a fresh, still-authorized goal can acquire the input lane.
export function openMarinaControl({
  models, signal, emit, valid, language, trace = recordDesktopEvent,
  createDesktop = createMarinaDesktop, createQueue = createMarinaQueue, review = false,
  featureSet = process.env.WORKPAI_DESKTOP_FEATURES,
}) {
  signal.throwIfAborted();
  const english = language === 'en';
  const annotations = createAnnotationLayer(emit);
  const { decisionModel, supportsDeliberation } = models;
  const recent = [], runs = new Map();
  const features = desktopFeatures(featureSet, models.fastNavigation);
  const board = features.board ? createDesktopBlackboard({
    experience: features.experience,
    trace: (event, data) => trace(event, { ...data, task: runs.get(data.task)?.task }),
  }) : undefined;
  let prediction, legacyProtocol = false;
  function discardPrediction(reason) {
    if (!prediction) return;
    trace('prediction', { status: 'discarded', reason, parentProposalId: prediction.proposalId,
      targets: prediction.chain.length - prediction.index, sequenceIndex: prediction.index + 1 });
    prediction = undefined;
  }
  // Only the active goal may hold the bounded pre-input and reference images.
  let reference;
  let paused = false, closed = false, scheduled = false;
  let yielding;
  let flight, desktop, preview, previewed, reading, combined;
  const allowed = () => !closed && !signal.aborted && valid();
  const active = () => allowed() && !paused && !yielding;
  const queue = createQueue({
    propose: models.propose, signal, onChange: changed, onNotice: display, taskGraph: features.graph,
    prepareNavigation: features.fused ? prepareNavigation : undefined,
    canRestate: id => !runs.get(id)?.attemptedInput,
    trace: (event, data) => trace(event, data?.id ? { ...data, task: runs.get(data.id)?.task } : data),
    onControl(action) {
      if (action === 'stop') stop();
      else if (action === 'pause') pause();
      else if (action === 'resume') resume();
    },
    onError(message) { pause('semantic', message); },
  });

  function status(activity, message) {
    if (!allowed()) return;
    const pending = queue.summary().filter(item => item.status === 'ready' || item.status === 'held');
    const target = queue.next() ?? pending[0];
    const label = english ? 'Listening' : '正在聆听';
    if (!paused && runs.get(target?.id)?.awaitingForeground) {
      activity = 'waiting';
      message = english ? 'Waiting for a visible window. Control will resume automatically.'
        : '正在等待可用的前台窗口，切回工作画面后自动继续。';
    }
    if (yielding === 'interacting') message = english ? 'Waiting for you to finish' : '等你操作完再继续';
    if (yielding === 'yielding') message = english ? 'Checking shortcut' : '正在确认快捷键';
    emit({
      type: 'status', mode: paused ? 'paused' : 'desktop', target: target?.text,
      pending: Math.max(0, pending.length - (target ? 1 : 0)), activity: yielding ?? activity,
      message: message ?? (activity === 'thinking' ? (english ? 'Working…' : '正在处理…')
        : activity === 'waiting' ? (english ? 'Checking the result…' : '正在核对结果…')
        : target?.reason || label),
    });
  }

  function display(text) {
    if (!allowed()) return;
    const id = randomUUID();
    const fields = { responseId: id, utteranceId: id };
    emit({ type: 'output_text.started', ...fields });
    emit({ type: 'output_text.done', ...fields, text });
  }

  function pause(reason = 'pause', message) {
    if (closed || paused) return;
    paused = true;
    annotations.clear();
    yielding = undefined;
    discardPrediction('authority');
    board?.pause();
    reference = undefined;
    cancelPreview();
    flight?.abort.abort();
    desktop.pause();
    queue.pause();
    trace('revoke', { reason });
    status(undefined, message ?? (english ? 'Paused' : '已暂停'));
    if (message) display(message);
  }

  function resume() {
    if (!allowed() || !paused) return;
    desktop.resume();
    paused = false;
    for (const run of runs.values()) {
      run.misses = 0;
      run.readback = undefined;
      run.rejectedScroll = undefined;
      if (!run.exhausted) continue;
      resetStall(run);
      run.visits.clear();
      run.exhausted = false;
    }
    queue.resume();
    if (queue.pending()) prefetch();
    trace('connect', { source: decisionModel });
    changed();
  }

  function close() {
    if (closed) return;
    closed = true;
    annotations.clear();
    discardPrediction('authority');
    board?.close();
    reference = undefined;
    cancelPreview();
    signal.removeEventListener('abort', close);
    flight?.abort.abort();
    desktop?.close();
    queue.close();
    runs.clear();
    recent.length = 0;
    trace('stop');
  }

  function stop() {
    close();
    emit({ type: 'stopped' });
  }

  function changed() {
    if (!allowed()) return close();
    if (reading && !queue.pending() && !queue.next()) cancelPreview();
    if (prediction && !queue.valid(prediction.goal)) discardPrediction('authority');
    if (reference && !sameGoal(queue.next(), reference.goal)) reference = undefined;
    if (paused) return;
    if (flight) {
      // Start checking a changed provisional suffix during planning. A
      // possible withdrawal can revoke this flight, but it does not block a
      // stable low-impact prefix while the suffix check is in flight.
      const current = sameGoal(queue.next(), flight.goal);
      const ready = current && queue.canDispatch(flight.goal);
      if (!current || (flight.executing && !ready)) flight.abort.abort();
    }
    status(flight ? 'thinking' : undefined);
    if (scheduled || flight || yielding) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (!active() || flight) return;
      const goal = queue.next();
      if (goal && queue.valid(goal)) void advance(goal);
    });
  }

  function stats(goal) {
    let run = runs.get(goal.id);
    if (!run) {
      run = { task: randomUUID(), steps: 0, observations: 0, misses: 0, visits: new Map() };
      resetStall(run);
      runs.set(goal.id, run);
    }
    if (run.version !== goal.version) {
      // Hold, continue and reorder also bump the dispatch version. Only a
      // revised instruction or dependency invalidates the plan itself.
      const dependencies = queue.summary().filter(item => goal.requires.includes(item.id))
        .map(item => [item.id, item.version]);
      const scope = JSON.stringify([goal.ranges, goal.text, goal.kind, goal.actionOnly, dependencies]);
      if (run.scope !== scope) {
        if (run.memory) {
          const { retained, progress } = run.memory;
          run.memory = { retained, progress };
        }
        run.retryAt = undefined;
        run.retries = 0;
        run.awaitingForeground = false;
      }
      run.scope = scope;
      run.version = goal.version;
      run.rejectedScroll = undefined;
      run.interruptedTransition = undefined;
      run.waitingScene = undefined;
      reference = undefined;
      run.recheck = false;
      run.readback = undefined;
      run.sourceEvidence = undefined;
      run.waits = 0;
      run.full = false;
      run.audit = undefined;
      run.image = false;
      run.feedback = undefined;
      run.reviewed = false;
    }
    return run;
  }

  function unconfirmedWindow() {
    pause('blocked', english ? 'Could not confirm the app window. Bring it to the front and resume.'
      : '还没确认应用窗口已打开。若已打开，请切到该窗口后继续。');
  }

  function canReplan(goal, receipt) {
    return goal?.confirmed && ['navigate', 'act', 'send'].includes(goal.kind) &&
      receipt?.status !== 'unknown' && receipt?.effect !== 'commit';
  }

  function replan(run) {
    run.image = run.full = run.recheck = true;
    run.retries = (run.retries ?? 0) + 1;
    run.retryAt = performance.now() + Math.min(30_000, 250 * 2 ** (run.retries - 1));
  }

  function note(run, feedback) {
    run.feedback = typeof feedback === 'string' ? { reason: feedback } : feedback;
    run.misses++;
    if (canReplan(queue.next(), run.receipt)) {
      run.image = run.full = run.recheck = true;
      if (run.misses % 3 === 0) replan(run);
      return;
    }
    if (run.misses >= 3) {
      if (queue.next()?.kind === 'send' && run.receipt?.effect === 'commit') {
        return pause('blocked', english ? 'Could not verify the send. Check the conversation. No retry was sent.'
          : '暂时无法核实发送结果，请查看会话。已暂停，未重复发送。');
      }
      if (queue.next()?.applicationOnly) return unconfirmedWindow();
      if (run.audit || run.receipt?.status === 'unknown' || run.receipt?.effect === 'commit') {
        const step = run.memory?.progress?.step;
        const last = step ? (english ? 'Last verified step ' + step + '. ' : '上次确认到第 ' + step + ' 步。') : '';
        const issue = run.receipt.status === 'unknown' || run.receipt.effect === 'commit'
          ? (run.receipt.accepted
            ? (english
              ? 'The previous action was delivered, but its final result is still unconfirmed. Check the current state before continuing.'
              : '上一步操作已送达，但最终结果仍待确认，请检查当前状态后继续。')
            : (english ? 'Check if the last input took effect before resuming.' : '上次输入结果不明，请检查是否已生效后继续。'))
          : (english ? 'Check the current target or selection, then resume.' : '当前目标或选中状态仍不明确，请检查后继续。');
        return pause('blocked', last + issue);
      }
      pause('blocked', english ? 'The target could not be verified. Check the screen and resume.'
        : '多次未能核实目标，已暂停。请检查画面后继续。');
    }
  }

  function remember(item) {
    recent.push(item);
    if (recent.length > 10) recent.shift();
  }

  function cancelPreview() {
    preview?.controller.abort();
    preview = undefined;
    reading?.controller.abort();
    reading = combined = undefined;
  }

  // A speculative UIA scan must yield to the real inspection/input lane.
  // Cache one observation at most, never reuse it as a screen answer.
  function prefetch() {
    if (!features.prefetch || !active() || flight || reading || preview ||
        queue.summary().some(item => item.status === 'ready' || item.status === 'held')) return;
    const controller = new AbortController();
    const started = performance.now();
    const pending = AbortSignal.any([controller.signal, AbortSignal.timeout(3500)]);
    pending.addEventListener('abort', () => {
      if (reading?.controller === controller) reading = combined = undefined;
    }, { once: true });
    const result = Promise.resolve().then(() => desktop.inspect(pending)).then(view => {
      if (pending.aborted) return;
      trace('prepare', { status: 'ready', duration: performance.now() - started, frame: view.frame.id });
      return view;
    }).catch(() => undefined);
    reading = { controller, result };
  }

  async function prepareNavigation(snapshot, pending) {
    prefetch();
    const source = reading;
    if (!source || snapshot.pending.length > 512 || legacyProtocol) return;
    // A typed submission resumes a cold UIA helper. Speech already has
    // the ASR coalescing interval; never hold another partial that long.
    const allowance = snapshot.typed ? 650 : 120;
    const view = await Promise.race([source.result, wait(allowance, undefined, { signal: pending })]);
    if (!view || reading !== source || !active() || flight || pending.aborted ||
        desktopCoverage(view, { text: snapshot.pending }) !== 'structured') return;
    const choices = navigationChoices(view, snapshot.pending);
    if (!choices || !desktop.current(view.frame.id)) return;
    const request = withNavigation(snapshot, choices);
    const { proposalId } = request;
    source.offered = true;
    trace('shortcut', { status: 'offered', targets: choices.length, frame: view.frame.id, proposalId });
    return {
      request,
      commit(goal, pick) {
        if (!goal || reading !== source || !active() || goal.kind !== 'navigate' || goal.requires.length ||
            goal.version !== 1 || goal.source !== snapshot.pending || goal.original[0] !== snapshot.pending ||
            desktopCoverage(view, goal) !== 'structured') {
          trace('shortcut', { status: 'discarded', reason: 'authority', proposalId });
          return;
        }
        const decision = pickedNavigation(view, choices, pick);
        if (decision) combined = { goal, decision, view, choices, proposalId };
        else trace('shortcut', { status: 'missed', reason: pick === null ? 'unsupported' : 'invalid', proposalId });
      },
    };
  }

  // An ASR clause boundary is a chance to prepare, never permission to act.
  // At most one read-only, structural preview per utterance. Spend nothing
  // on images, and never put provisional words on the task list.
  function prepare(update) {
    const text = update.text + (update.tail ?? '');
    if (preview && (preview.id !== update.id || !text.startsWith(preview.quote))) cancelPreview();
    prefetch();
    if (features.fused) return;
    if (!active() || update.final || !update.tail || flight || previewed === update.id ||
        queue.summary().some(item => item.status === 'ready' || item.status === 'held')) return;
    const end = text.search(/[，。！？；,!?;\n]/u);
    const clause = end > 0 && text.slice(end + 1).trim();
    if (!clause && (!features.prefetch || !update.text.trim())) return;
    const quote = (clause ? text.slice(0, end) : update.text).trim();
    if (!quote) return;
    previewed = update.id;
    const controller = new AbortController();
    const pending = AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]);
    pending.addEventListener('abort', () => {
      if (preview?.controller === controller) preview = undefined;
    }, { once: true });
    const goal = { text: quote, kind: 'navigate', confirmed: false, source: quote, original: [text], requires: [] };
    async function readOnly() {
      const view = reading ? await reading.result : await desktop.inspect(pending);
      if (!view) return;
      if (!view.controls.length || pending.aborted) return;
      if (features.coverage && desktopCoverage(view, goal) !== 'structured') return;
      trace('preview', { frame: view.frame.id, source: 'uia', proposalId });
      const decision = await planDesktopStep({
        proposalId, decide: models.decide, goal, view, image: false, signal: pending, history: queue.summary(),
        systemPointer: desktop.cursor?.(),
        recent: recent.filter(item => item.action.kind !== 'drag'),
        historySummary: queue.historySummary(),
      });
      if (decision.action?.controlId && !pending.aborted) return { decision, view, proposalId };
    }
    const proposalId = randomUUID();
    preview = { id: update.id, quote, controller, result: readOnly().catch(() => undefined) };
  }

  async function takePreview(goal, signal) {
    if (combined) {
      const result = combined;
      cancelPreview();
      const fresh = sameGoal(goal, result.goal) && goal.authority === result.goal.authority &&
        goal.original[0] === result.goal.original[0] && desktop.current(result.view.frame.id);
      trace('shortcut', { status: fresh ? 'picked' : 'stale', frame: result.view.frame.id, proposalId: result.proposalId });
      if (fresh) return result;
      return;
    }
    const candidate = preview;
    if (!candidate) {
      const source = reading;
      if (!source) return;
      cancelPreview();
      if (goal.kind !== 'navigate' || goal.applicationOnly || goal.version !== 1 || goal.requires.length) return;
      const view = await source.result;
      if (view && !signal.aborted && desktop.current(view.frame.id)) return { view, offered: source.offered };
      return;
    }
    const range = goal.ranges[0];
    if (goal.applicationOnly || goal.kind !== 'navigate' || goal.version !== 1 || goal.requires.length || goal.ranges.length !== 1 ||
        range.id !== candidate.id || range.start !== 0 || !goal.original[0]?.startsWith(candidate.quote) ||
        goal.source.replace(/[，。！？；,!?;\s]+$/u, '') !== candidate.quote) {
      cancelPreview();
      return;
    }
    signal.addEventListener('abort', cancelPreview, { once: true });
    try {
      const prepared = await candidate.result;
      if (candidate === preview && prepared && desktop.current(prepared.view.frame.id)) return prepared;
    } finally {
      signal.removeEventListener('abort', cancelPreview);
      cancelPreview();
    }
  }

  async function checkVisual({ goal, view, beforeFrame, paths, receipt, decision, repeatedWait, selecting, signal,
    proposalId, onEvidence, sourceEvidence }) {
    const { action, expect, pending, message, kind } = decision;
    const frames = selecting ? visualEvidence(view, receipt, beforeFrame, { refresh: true }) : { frame: view.frame, beforeFrame };
    const point = frames.bounds ? {
      x: action.x + view.frame.bounds.x - frames.bounds.x,
      y: action.y + view.frame.bounds.y - frames.bounds.y,
    } : action;
    // The final screen cannot show how the user asked us to get there.
    // Send only actual inputs for this version, never proposal text or keys.
    const inputs = kind === 'done' ? recent
      .filter(item => item.goal === goal.id && item.version === goal.version)
      .map(({ step, action, title, status }) => ({ step, kind: action.kind, title, control: action.name, status }))
      : undefined;
    const detail = kind === 'done' ? editDetail(view.frame, paths) : undefined;
    onEvidence({ ...frames, beforeFrame: detail ? undefined : frames.beforeFrame, detail, cropped: Boolean(frames.bounds) });
    return models.auditAction({
      frame: frames.frame, beforeFrame: frames.beforeFrame, goal, signal, inputs, application: view.application,
      sourceEvidence: inputs?.some(item => item.kind === 'type') ? sourceEvidence : undefined,
      receipt: frames.prevPoint ? { ...receipt, action: { ...receipt.action, ...frames.prevPoint } } : receipt,
      finalClaim: kind === 'done' ? message : undefined,
      detail, proposalId,
      waitingFor: repeatedWait ? expect || pending : undefined,
      selection: selecting ? { expect, point } : undefined,
    });
  }

  async function advance(goal) {
    const run = stats(goal);
    const stall = run.stall;
    let start = performance.now();
    const request = { goal, abort: new AbortController() };
    let continuation;
    let proposalId = randomUUID();
    let parentProposalId, sequenceIndex, extended = false;
    const priorStep = run.receipt?.step;
    let outcome = 'cancelled';
    let observed = false;
    let inspected = false;
    function report(event, fields) {
      trace(event, { task: run.task, version: goal.version, proposalId, parentProposalId, sequenceIndex,
        priorStep, observation: run.observations, ...fields });
    }
    function onEvidence({ frame, beforeFrame, keyFrame, detail, cropped, markers, controls }) {
      if (keyFrame) report('evidence', { status: 'reference', frame: keyFrame.id });
      if (beforeFrame) report('evidence', { status: 'before', frame: beforeFrame.id });
      if (detail) report('evidence', { status: 'detail', frame: detail.id ?? frame.id });
      if (frame) report('evidence', { status: cropped ? 'crop' : 'full', frame: frame.id, controls, targets: markers?.length });
    }
    flight = request;
    queue.canDispatch(goal);
    const remaining = stallLimit.ms - stall.ms;
    const budget = new AbortController();
    let timer;
    const pending = AbortSignal.any([request.abort.signal, budget.signal]);
    const owned = () => !pending.aborted && active() && sameGoal(goal, queue.next()) &&
      (request.executing ? queue.canDispatch(goal) : queue.valid(goal));
    function guard() {
      if (!owned()) throw new DOMException('Control changed', 'AbortError');
    }
    // Monitoring has its own lifetime. A screen change invalidates the
    // proposal, not the user's goal or the last real input receipt.
    async function monitor(view, prior, call, finalEffect = false) {
      if (!view || !desktop.watch) return call(pending);
      const invalidated = new AbortController();
      const watching = AbortSignal.any([pending, invalidated.signal]);
      const stopWatch = desktop.watch(view.frame.id, watching, reason => {
        const pixels = reason === 'target' || reason === 'overlay';
        // Avoid starving the planner on a perpetually animated surface.
        // Even then native preflight must check the actual proposed target.
        if (pixels && (finalEffect || (reason === 'overlay' && stall.replannedOverlay))) return false;
        if (reason === 'overlay') stall.replannedOverlay = true;
        invalidated.abort(reason);
      }, prior?.action);
      try {
        return await call(watching);
      } finally {
        const { samples, reason } = stopWatch();
        report('watch', { frame: view.frame.id, samples, status: reason ?? 'stable' });
        if (invalidated.signal.aborted && owned()) {
          throw Object.assign(new Error('Proposal expired'), { code: 'STALE_PROPOSAL', reason });
        }
      }
    }
    async function waitForAuthority() {
      // An append may arrive during planning or optional review. The queue
      // checks the suffix in parallel and revokes this proposal only when the
      // latest words actually carry a withdrawal or correction.
      const since = performance.now();
      while (!queue.canDispatch(goal) && sameGoal(goal, queue.next()) && queue.pending()) {
        await wait(30, undefined, { signal: pending });
      }
      guard();
      report('authority', { status: 'ready', duration: performance.now() - since });
    }
    async function waitForQuota(delay) {
      clearTimeout(timer);
      const since = performance.now();
      status('waiting', english ? 'Waiting for model quota…' : '正在等待模型请求额度…');
      try {
        while (delay > 0) {
          await wait(delay, undefined, { signal: pending });
          guard();
          delay = models.quotaDelay();
        }
      } finally {
        const duration = performance.now() - since;
        start += duration;
        report('quota-wait', { duration });
      }
      const left = stallLimit.ms - run.stall.ms - (performance.now() - start);
      if (left <= 0) budget.abort();
      guard();
      timer = setTimeout(() => budget.abort(), Math.ceil(left));
    }
    function exhausted() {
      outcome = 'budget';
      if (canReplan(goal, run.receipt)) {
        run.feedback = { ...run.feedback, reason: '连续观察仍无进展。重新阅读原目标和最新全屏，改走其他可见路径，只执行当前前提成立的一步。' };
        replan(run);
        resetStall(run);
        start = performance.now();
        report('replan', { reason: 'budget' });
        return;
      }
      run.exhausted = true;
      if (goal.applicationOnly) return unconfirmedWindow();
      pause('budget', english ? 'No confirmed progress. Paused. Resume to recheck the screen.'
        : '持续未能确认进展，已暂停。继续后会重新核对画面。');
    }
    try {
      if (remaining <= 0 || stall.observations >= stallLimit.observations) return exhausted();
      if (run.retryAt) {
        status('waiting', english ? 'Rechecking the screen and trying another route…' : '正在重新看屏并尝试其他路径…');
        await wait(Math.max(0, run.retryAt - performance.now()), undefined, { signal: pending });
        guard();
        run.retryAt = undefined;
        // A spoken navigation can become final without changing goal version.
        // Let the scheduler take the confirmed snapshot before planning.
        if (!goal.confirmed && queue.next().confirmed) return;
        start = performance.now();
      }
      // Wait before capturing a decision frame. User takeover and revisions
      // still abort this flight while the provider's window is full.
      timer = setTimeout(() => budget.abort(), Math.ceil(remaining));
      const plan = prediction;
      prediction = undefined;
      run.observations++;
      observed = true;
      const question = ['history', 'screen', 'answer'].includes(goal.kind);
      const prior = question ? undefined : run.receipt;
      const checkingSend = goal.kind === 'send' && prior?.effect === 'commit';
      const checkingLocal = goal.actionOnly && prior?.effect === 'commit';
      const recovering = Boolean(prior && (run.recheck || run.audit && !run.audit.waiting ||
        run.feedback?.avoidRepeat || prior.status === 'unknown'));
      status(prior ? 'waiting' : 'thinking');
      const historyOnly = goal.kind === 'history' || (goal.kind === 'answer' && !goal.requires?.length);
      let early = !plan && await takePreview(goal, pending);
      const delay = !plan && !early?.decision && models.quotaDelay?.();
      if (delay) {
        await waitForQuota(delay);
        early = undefined;
      }
      const prepared = early?.decision;
      guard();
      if (early) {
        if (early.proposalId) proposalId = early.proposalId;
        report('early', { source: 'uia', frame: early.view.frame.id });
      }
      let view = historyOnly && !run.image ? undefined : early?.view ?? await desktop.inspect(pending, goal.applicationOnly);
      guard();
      let derived, suffix;
      if (plan) {
        const rebound = rebindPrediction(plan, goal, view, prior);
        const usable = rebound.decision && !features.shadow && queue.canDispatch(goal);
        report('prediction', { status: usable ? 'derived' : rebound.decision ? 'eligible' : 'discarded',
          reason: rebound.reason ?? (features.shadow ? 'shadow' : usable ? undefined : 'authority'),
          parentProposalId: plan.proposalId, sequenceIndex: plan.index + 1, frame: view.frame.id,
          targets: plan.chain.length - plan.index });
        if (usable) {
          parentProposalId = plan.proposalId;
          sequenceIndex = plan.index + 1;
          derived = rebound.decision;
          suffix = rebound.suffix;
        } else {
          const delay = models.quotaDelay?.();
          if (delay) {
            await waitForQuota(delay);
            view = await desktop.inspect(pending, goal.applicationOnly);
            guard();
          }
        }
      }
      inspected = true;
      const recoveredForeground = run.awaitingForeground;
      if (recoveredForeground) {
        run.awaitingForeground = false;
        status(prior ? 'waiting' : 'thinking');
      }
      if (goal.applicationOnly && !namesApplication(goal, view.application) && !namesApplication(goal, view.title)) {
        view.hasOpenWindow = desktop.hasApplicationWindow?.((name, title) =>
          namesApplication(goal, name) || namesApplication(goal, title));
      }
      const presses = dispatchedButtons(view, goal, prior, run.origin, recent);
      const coverage = view && desktopCoverage(view, goal, prior, run.origin, presses);
      if (view) report('coverage', { status: coverage, frame: view.frame.id, controls: view.controls.length });
      // When a loading placeholder becomes a named control we have no input
      // receipt to compare against. Show the changed surface once on wake.
      const waitingChanged = view && !prior && run.waitingScene &&
        run.waitingScene !== sceneKey(view, { kind: 'wait' });
      const needsImage = features.coverage ? coverage !== 'structured' :
        view && !view.controls.some(item => !['Pane', 'Document', 'Window', 'Group'].includes(item.role));
      const image = Boolean(view && !prepared && !derived && (goal.applicationOnly || checkingSend || checkingLocal || recovering ||
        goal.kind === 'screen' || goal.kind === 'answer' || run.image || needsImage || waitingChanged));
      const localPrompt = checkingLocal && image && prior.status === 'dispatched' && prior.accepted && !prior.verificationPending
        ? confirmationSurface(view, run) : undefined;
      const approval = Boolean(run.confirmation && run.confirmation.step === prior?.step && goal.approved);
      const approvedPrompt = approval && localPrompt === run.confirmation.surface;
      if (approval && !approvedPrompt) {
        outcome = 'window-changed';
        const message = english ? 'The confirmation dialog changed. Check the screen before continuing.'
          : '确认窗口已经变化。请先检查当前操作对象。';
        if (queue.hold(goal, message)) display(message);
        return;
      }
      const frame = view?.frame;
      // Preserve a bounded read from the source window, never its controls
      // or coordinates. The destination may completely cover that window.
      const observation = run.memory?.observation;
      if (prior?.version === goal.version && goal.kind === 'act' && prior.status === 'dispatched' &&
          prior.effect === 'navigate' && run.origin !== frame?.foreground &&
          observation?.step === prior.step - 1 && observation.version === goal.version) {
        run.sourceEvidence = { step: prior.step, observation: observation.evidence,
          retained: run.memory.retained?.version === goal.version ? run.memory.retained.text : undefined };
      }
      const beforeFrame = image && prior ? previousImage(reference, prior, frame) : undefined;
      if (!beforeFrame) reference = undefined;
      const paths = reference?.paths;
      const visual = image && !question && prior?.action.unit === 'pixel';
      if (view) report('observe', {
        frame: frame.id,
        source: image ? decisionModel : 'uia', step: run.observations,
      });
      const goals = queue.summary();
      const history = goals.filter(item => item.status !== 'ready' || goal.requires.includes(item.id));
      const shared = !prepared && !derived ? board?.context({ goal, goals, view, memory: run.memory }) : undefined;
      const canYield = features.graph && !legacyProtocol && canLeave(view, prior, run) && queue.canDefer(goal);
      const after = prior && run.before && view && visibleState(view);
      const changes = after ? { appeared: difference(after, run.before), disappeared: difference(run.before, after) } : undefined;
      const previousTarget = prior && targetKey(frame, prior.action);
      if (previousTarget && run.beforeTarget) changes.targetChanged = previousTarget !== run.beforeTarget;
      // A second failed plan or a stalled interaction can justify a slower
      // decision. A fresh fast audit gets the first chance to resolve a conflict.
      const stalled = run.misses >= 2 || run.waits >= 3 || (stall.inputs >= 2 && changes?.targetChanged === false);
      const deliberate = supportsDeliberation && image && !question && goal.confirmed && !stall.reasoned && stalled;
      if (deliberate) stall.reasoned = true;
      const previousSteps = paths ? paths.slice(0, -1) :
        recent.filter(item => item !== prior && item.action.kind !== 'drag');
      const refresh = visual && Boolean(run.audit || run.waits > 0 || run.recheck);
      const keyFrame = beforeFrame && !refresh && (prior.effect === 'edit' || stalled || run.memory?.retained ||
        run.memory?.observation?.pending || changes?.targetChanged === false)
        ? earlierImage(reference, prior, frame) : undefined;
      const feedback = (run.retries || recoveredForeground) && canReplan(goal, prior)
        ? { ...run.feedback, replan: true } : run.feedback;
      let choices = early?.choices;
      let shortcut = prepared;
      if (features.compact && !early?.offered && !shortcut && !derived && !prior && !feedback && !image && !legacyProtocol &&
          goal.original.length === 1 && goal.original[0] === goal.source && !goal.clarification &&
          !goal.applicationOnly && goal.kind === 'navigate' && goal.version === 1 && !goal.requires.length &&
          coverage === 'structured' && run.observations === 1) {
        choices = navigationChoices(view, goal.source);
        if (choices) {
          report('shortcut', { status: 'offered', frame: frame.id, targets: choices.length });
          extended = true;
          shortcut = await monitor(view, prior, signal => chooseNavigation({
            decide: models.decide, signal, proposalId, view, choices, goal,
          }));
          extended = false;
          report('shortcut', { status: shortcut ? 'picked' : 'missed', frame: frame.id });
          if (!shortcut) {
            proposalId = randomUUID();
            choices = undefined;
            guard();
          }
        }
      }
      const decision = derived ?? shortcut ?? await monitor(view, prior, signal => planDesktopStep({
        proposalId, onEvidence, recovering, systemPointer: view && desktop.cursor?.(), nativeControls: features.native,
        ...shared, features: legacyProtocol ? {} : features, canYield, onExtension: () => { extended = true; },
        decide: models.decide, goal, view, image, signal, history, historySummary: queue.historySummary(),
        receipt: prior, changes, recent: previousSteps, feedback, memory: run.memory,
        confirmation: approvedPrompt ? 'approved' : localPrompt ? 'visible' : undefined,
        dispatchedButtons: coverage === 'structured' ? presses : undefined,
        reference: beforeFrame, keyFrame, deliberate, full: goal.applicationOnly || checkingSend || checkingLocal || run.full, refresh, stalled: visual && stalled,
      }));
      extended = false;
      await waitForAuthority();
      if (!queue.canDispatch(goal)) return;
      if (shortcut && features.native) {
        decision.action = preferNativeClick(decision.action, decision.effect, view, goal);
      }
      const { action, message, previous, evidence, effect, expect, kind } = decision;
      if (action) report('locate', { status: locationSource(view, decision), frame: frame.id, native: action.native });
      report('proposal', { kind, frame: frame?.id, step: run.observations, previous, prerequisite: decision.prerequisite });
      const missed = previous === 'absent' && changes?.targetChanged === false && expect === prior?.expect;
      const control = action?.controlId && view.controls.find(item => item.id === action.controlId);
      const site = clickSite(action, control, view?.identities?.[control?.id]?.header);
      const repeat = action && prior && frame.foreground === run.origin &&
        sameBounds(frame.bounds, run.bounds) && sameClick(run.landing, site, missed);
      const repeatedWait = kind === 'wait' && run.waits > 0;
      const final = kind === 'done';
      if (final && goal.kind === 'send' && (!checkingSend || !models.auditAction)) {
        outcome = 'missing-receipt';
        return note(run, '缺少本次发送的完整证据。请核对现状，无法确认时请用户检查。');
      }
      const observedKey = prior && sceneKey(view, prior.action, previousTarget);
      const confirming = approvedPrompt && kind === 'click' && effect === 'commit' &&
        previous === 'applied' && !decision.detail && control?.role === 'Button';
      const needsReconciliation = action && prior && (prior.status === 'unknown' || prior.effect === 'commit');
      const anotherCommit = effect === 'commit' && prior?.effect === 'commit';
      const unresolvedWrite = prior?.action.kind === 'type' && previous === 'absent' && effect !== 'navigate';
      if (action && !confirming && (localPrompt || anotherCommit || unresolvedWrite ||
          (needsReconciliation && (previous !== 'applied' || !models.auditAction)))) {
        outcome = 'uncertain-input';
        run.image = run.full = true;
        return note(run, { reason: '上次输入可能已生效。核对已发出的输入和当前结果，达成则完成，无法确认请用户检查。禁止更换方式重复写入或提交。' });
      }
      const freshEvidence = run.audit && run.audit.key !== observedKey;
      const unsettled = run.audit && !run.audit.waiting && run.audit.result !== 'match';
      // A fresh reversible gesture needs its own evidence, even if the
      // previous action's visible effect could not be determined.
      const independent = decision.prerequisite === 'independent' && prior?.status === 'dispatched' &&
        effect === 'navigate' && !repeat && !decision.detail &&
        (prior.effect === 'navigate' || prior.effect === 'edit');
      const focused = features.coverage && kind === 'type' && effect === 'edit' && visual &&
        sameBounds(frame.bounds, run.bounds) && focusedEditorAtClick(view, goal, prior);
      const conflict = repeat || repeatedWait || (action && !independent && previous === 'applied' &&
        (changes?.targetChanged === false && !focused || unsettled));
      // Checking a wait or a previous edit cannot authorize a new selection.
      // Ask once about this new action, even if an earlier check was positive.
      const selecting = visual && repeat && !control && goal.confirmed && kind === 'click' && previous === 'applied' &&
        prior.status === 'dispatched' && prior.effect === 'edit' && effect === 'navigate' &&
        prior.expect !== expect && replacedLanding(beforeFrame, frame, action);
      const needsSelection = selecting && !run.audit?.selection && run.audit?.result === 'match';
      let reselected = false;
      let workspace;
      // A launch needs a visible application, not pixel equality across the
      // desktop. Only narrow the final freshness check after the model saw
      // the full screen and the native program name agrees with the request.
      const appReady = final && goal.applicationOnly && image && !decision.detail &&
        namesApplication(goal, view.application);
      const inline = final && image && goal.kind === 'navigate' &&
        (appReady || (!goal.applicationOnly && navigationConfirmed(run, decision, changes, beforeFrame, view)));
      const localEffect = final && checkingLocal && image && localActionConfirmed(goal, run, decision, view, queue.summary());
      const finalAudit = final && !question && !localEffect && (run.strictFinal || (image && !inline));
      let finalVerified = !finalAudit;
      // An audit can be the first call of a new quota window. Refresh its
      // evidence without ever extending the lifetime of an input proposal.
      let delivery = view;
      async function refreshReview(refreshEffect = false) {
        const delay = models.quotaDelay?.();
        if (!delay && !refreshEffect) return true;
        if (delay) await waitForQuota(delay);
        await waitForAuthority();
        if (!final) {
          outcome = 'quota-refresh';
          return false;
        }
        delivery = await desktop.inspect(pending, goal.applicationOnly);
        guard();
        if (delivery.title === view.title && frame.focus === delivery.frame.focus && sameSurface(frame, delivery.frame)) return true;
        reference = undefined;
        outcome = 'window-changed';
        note(run, '等待核验时当前窗口发生变化。请先重新观察现场。');
        return false;
      }
      const verifyPrevious = !confirming && (needsReconciliation || (visual && conflict && (!run.audit || freshEvidence)));
      if (models.auditAction && (finalAudit || verifyPrevious || needsSelection)) {
        if (!await refreshReview(final && Boolean(prior))) return;
        const check = await monitor(delivery, prior, signal => checkVisual({
          proposalId, onEvidence, sourceEvidence: run.sourceEvidence,
          goal, view: delivery, beforeFrame, paths, receipt: prior, decision, repeatedWait, selecting, signal,
        }), final && Boolean(prior));
        await waitForAuthority();
        reselected = selecting && check.result === 'match';
        report('audit', { status: check.result, frame: delivery.frame.id, step: prior?.step });
        if (final && check.result !== 'match') {
          outcome = 'final-disputed';
          run.full = true;
          return note(run, { ...check, reason: '整个目标的终态未确认。重新观察未完成部分，继续操作或等待。' });
        }
        if (final) finalVerified = true;
        if (check.result === 'match' && !repeat && !repeatedWait && previous === 'applied' &&
            changes?.targetChanged === false && observedKey === run.beforeKey) {
          workspace = changedWorkspace(view, beforeFrame, prior.action);
        }
        if (!final && !reselected) {
          // A wait checks readiness, not whether the disputed input worked.
          if (!repeatedWait || !unsettled) {
            run.audit = { result: check.result, key: observedKey, waiting: repeatedWait, selection: selecting };
          }
          run.feedback = { ...check, avoidRepeat: repeat, reason: '请按最新画面核对实际状态。未见选中或焦点时先恢复前提。若上步落空，可独立选择其他可用入口，勿重放未确认的操作。' };
          if (repeat || repeatedWait || check.result !== 'match') {
            outcome = repeatedWait ? 'wait' : 'audit-recheck';
            if (repeatedWait) {
              run.waits++;
              run.full = check.result !== 'match';
            } else {
              // Reviewing the same click is evidence gathering, not a
              // second failed action. Charge only an exhausted recovery.
              run.full = true;
              if (recovering && check.result !== 'match') note(run, run.feedback);
            }
            return;
          }
        }
      }
      if (!question && !action && kind !== 'done') recordObservation(run, decision);
      // Only a fresh inspection plus an explicit verification can extend the
      // run. Rechecking the same receipt must never keep a stalled task alive.
      // An unrelated row or repaint may change the key. It can justify a
      // new audit, but cannot resolve a disagreement about an input.
      const disputed = run.audit && !run.audit.waiting && run.audit.result !== 'match';
      const progressed = prior && previous === 'applied' && run.verified !== prior.step &&
        (observedKey !== run.beforeKey || workspace) && !disputed;
      const rememberFacts = (complete = false, verified = Boolean(progressed || prior && run.verified === prior.step)) =>
        board?.observe({ goal, view, decision, receipt: prior, image, verified, complete });
      if (!action && !final) rememberFacts();
      if (progressed && kind !== 'done') {
        run.verified = prior.step;
        run.memory = { ...run.memory, progress: { version: prior.version, step: prior.step, evidence: excerpt(evidence) } };
        resetStall(run);
        run.misses = 0;
        run.retries = 0;
        start = performance.now();
        clearTimeout(timer);
        timer = setTimeout(() => budget.abort(), stallLimit.ms);
        report('progress', { step: prior.step, frame: frame.id });
      }
      if (kind === 'image') {
        outcome = 'image';
        if (beforeFrame && !run.full) {
          run.full = true;
          return;
        }
        if (image) return note(run, '最新原图已提供。请依据可见内容判断，证据不足时向用户澄清。');
        run.image = true;
        return;
      }
      if (kind === 'ask') {
        outcome = 'ask';
        const prompt = localPrompt && !decision.detail && effect === 'commit' && previous === 'applied';
        if (queue.hold(goal, message, Boolean(prompt))) {
          run.confirmation = prompt ? { step: prior.step, surface: localPrompt } : undefined;
          display(message);
        }
        return;
      }
      if (kind === 'wait') {
        run.waits++;
        run.waitingScene = features.coverage && view && !prior ? sceneKey(view, decision) : undefined;
        if (canYield && decision.canYield && (!prior || previous === 'applied' && run.verified === prior.step) &&
            desktop.current(frame.id, 'effect') &&
            queue.defer(goal, decision.pending || evidence, Math.min(5000, 1500 * run.waits))) {
          outcome = 'wait';
          return;
        }
        if (run.audit?.waiting && run.audit.result === 'match') {
          run.feedback = { ...run.feedback, reason: '等待条件已满足，重新读取当前可操作对象。只有明确的新阻塞状态才需继续等待。' };
        }
        status('waiting');
        if (frame) await waitForChange(desktop, frame, pending);
        else await wait(500, undefined, { signal: pending });
        outcome = 'wait';
        return;
      }
      if (kind === 'done') {
        if (review && image && prior?.goal === goal.id && !run.reviewed) {
          if (!await refreshReview()) return;
          onEvidence({ frame: delivery.frame });
          const check = await monitor(delivery, prior, signal =>
            models.verify({ frame: delivery.frame, claim: evidence, signal, proposalId }), Boolean(prior));
          await waitForAuthority();
          report('audit', { status: check.result, frame: delivery.frame.id });
          if (check.result !== 'match') {
            outcome = 'final-disputed';
            run.feedback = check;
            run.reviewed = true;
            run.image = true;
            return;
          }
        }
        // A confirmed effect occurred on the observed surface. A later repaint
        // cannot undo that observation or authorize another input. Live
        // answers still depend on the displayed pixels.
        const observedEffect = prior?.version === goal.version && previous === 'applied' && finalVerified;
        // A shared Windows host can own a window whose title is the app name.
        // Require independent visual confirmation before relying on its identity.
        const hostedApp = !prior && goal.applicationOnly && finalAudit && finalVerified && delivery.application &&
          !decision.detail && namesApplication(goal, delivery.title);
        const freshness = appReady || hostedApp ? 'application' : observedEffect ? 'effect' : 'pixels';
        let current = !delivery || desktop.current(delivery.frame.id, freshness);
        if (!current && image && !decision.annotation) {
          // A follow-up may ask for a result already on screen. Require
          // matching live controls as well as independent visual audits.
          const readResult = !prior && goal.kind === 'act' && finalAudit && finalVerified && !decision.detail &&
            delivery.uia?.status === 'available' && !delivery.uia.truncated && !delivery.uia.modal &&
            !delivery.frame.menu && delivery.controls.some(item => item.role === 'Text' && item.name);
          if (question || readResult) {
            // Confirm an answer only, never authorize dispatch.
            const { id, foreground, bounds, focus } = delivery.frame;
            const key = JSON.stringify([foreground, bounds, focus, delivery.title, message,
              readResult ? visibleState(delivery) : undefined]);
            current = run.readback?.key === key && run.readback.id !== id &&
              run.readback.observation === run.observations - 1 && desktop.current(id, 'effect');
            run.readback = { key, id, observation: run.observations };
          }
        }
        if (!current) {
          outcome = 'stale';
          report('blocked', { frame: delivery.frame.id, reason: 'stale' });
          return note(run, '现场已变化，请根据新观察核实。');
        }
        guard();
        if (!queue.complete(goal, message)) return;
        if (decision.annotation) {
          annotations.show(desktop, delivery.frame, decision.annotation, signal);
          report('annotation', { status: decision.annotation.shape, frame: delivery.frame.id });
        }
        rememberFacts(true, observedEffect);
        outcome = 'done';
        if (progressed) report('progress', { step: prior.step, frame: frame.id });
        const next = queue.next();
        const answering = next && ['answer', 'history', 'screen'].includes(next.kind) &&
          next.ranges.some(span => goal.ranges.some(source => span.id === source.id));
        // Keep the action's verified fact for the following answer. The
        // final answer owns the visible reply for that same request.
        if (question || !answering) display(message);
        reference = undefined;
        runs.delete(goal.id);
        report('commit', { frame: delivery?.frame.id });
        return;
      }

      if (run.stall.inputs >= stallLimit.inputs) return exhausted();
      // A rejected re-selection does not invalidate an already verified
      // placement. A fresh navigation can select a different object.
      const anotherSelection = run.audit?.selection && run.verified === prior?.step && effect === 'navigate';
      if (disputed && !repeat && !anotherSelection && !independent) {
        outcome = 'dependency';
        return note(run, { ...run.feedback, reason: '上步受到质疑。请先独立重建选择或焦点，换其他可行入口。只有可逆且不依赖上步成功的指针导航可用 independent。' });
      }
      if (prior && previous === 'absent' && !image && prior.effect !== 'navigate') {
        outcome = 'image';
        recordObservation(run, decision);
        run.image = true;
        run.feedback = { reason: '上次操作可能已生效。请在新图明确证明未生效后再考虑重试。' };
        return;
      }
      const input = control ? { kind, name: control.name, role: control.role, context: control.context,
        text: action.text,
        dx: action.dx, dy: action.dy } : action;
      const signature = JSON.stringify(input);
      const target = targetKey(frame, input);
      const beforeKey = sceneKey(view, input, target);
      // UIA IDs can change on every observation. A rejected hit test does
      // not consume an input step or make that same site safe to retry.
      const scrollSite = kind === 'scroll' && Number.isFinite(site.x) && Number.isFinite(site.y)
        ? JSON.stringify([beforeKey, frame.bounds, site.x, site.y]) : undefined;
      if (scrollSite && run.rejectedScroll === scrollSite) {
        outcome = 'rejected-scroll';
        report('blocked', { frame: frame.id, reason: outcome });
        run.image = true;
        return note(run, { status: 'rejected', kind, attempts: run.misses + 1, reason: scrollRetry });
      }
      const repeatedWrite = kind === 'type' && prior?.action.kind === 'type' &&
        (prior.native === 'setValue' || action.native === 'setValue') &&
        frame.foreground === run.origin && prior.action.text === action.text &&
        view.focus?.name === run.editor?.name && view.focus?.context === run.editor?.context;
      const duplicate = prior && !reselected && (repeat || repeatedWrite || signature === JSON.stringify(prior.action));
      const protectedInput = previous === 'applied' || run.verified === prior?.step ||
        (run.audit && (run.audit.waiting || run.audit.result !== 'mismatch'));
      const navigation = effect === 'navigate' && prior?.effect === 'navigate' && kind !== 'type';
      const restoring = duplicate && navigation && kind === 'click' && previous === 'absent' &&
        prior.status === 'dispatched' && run.verified === prior.step && !run.audit &&
        prior.native === action.native && navigationReverted(view, control, run.interruptedTransition);
      if (duplicate && !restoring && ((protectedInput && (!navigation || observedKey === run.beforeKey || disputed)) ||
          (repeat && (changes?.targetChanged === false || disputed)))) {
        outcome = 'unconfirmed-repeat';
        report('blocked', { frame: frame.id, reason: 'unconfirmed-repeat' });
        run.image = true;
        return note(run, {
          status: 'rejected', attempts: run.misses + 1, avoidRepeat: repeat,
          reason: '重复输入被拦截，没有再次派发。请按最新截图重新判断上一次输入的真实效果。若先前的选中或焦点已消失，先恢复操作前提或选用其他对象。禁止重发相同操作或仅微调坐标。',
        });
      }
      // Two visits can be legitimate. Before a third pass through the same
      // state and action, keep the goal active and ask for a different route.
      // Launcher animations and changing search suggestions must not make
      // repeated entry of the same app name look like new progress.
      const visit = goal.applicationOnly && kind === 'type'
        ? createHash('sha256').update(input.text.toLowerCase()).digest('hex')
        : createHash('sha256').update(beforeKey).update(signature).update(workspace ?? '').digest('hex');
      const visits = run.visits.get(visit) ?? 0;
      if (visits >= 2) {
        outcome = 'loop';
        note(run, { avoidRepeat: true, reason: '该画面和操作已反复出现，本次没有派发。请换一个可见入口，不要继续这一循环。' });
        if (canReplan(goal, prior) && !run.retryAt) replan(run);
        return;
      }
      request.executing = true;
      guard();
      recordObservation(run, decision);
      rememberFacts();
      const step = run.steps + 1;
      const limit = choices && predictionLimit(view, goal, Math.min(choices.length, features.navigationSteps));
      let predicted;
      if (limit && !models.quotaDelay?.() && !queue.pending()) {
        continuation = new AbortController();
        const signal = AbortSignal.any([pending, continuation.signal, AbortSignal.timeout(1800)]);
        predicted = predictNavigation({
          decide: models.decide, signal, proposalId, view, choices, goal, decision, step, limit, report,
        }).catch(() => undefined);
      }
      if (decision.next?.length) {
        suffix = bindPrediction({ view, goal, decision, proposalId, step });
        report('prediction', { status: suffix ? 'proposed' : 'discarded', reason: suffix ? undefined : 'invalid',
          sequenceIndex: 1, targets: decision.next.length, frame: frame.id });
      }
      annotations.clear();
      run.attemptedInput = true;
      const result = await desktop.execute(action, frame.id, pending, guard, guard);
      outcome = result.status;
      if (result.status === 'dispatched' || result.dispatchedAt !== undefined) {
        report('dispatch', { frame: frame.id, step, kind, dispatchedAt: result.dispatchedAt });
      }
      report('receipt', { step, kind, status: result.status, frame: result.frameId, native: result.native, reason: result.failure,
        accepted: result.accepted ?? result.status === 'dispatched',
        verificationPending: result.verificationPending ?? result.status === 'unknown',
        dispatchedAt: result.dispatchedAt, completedAt: result.completedAt, response: result.observation,
        samples: result.observation?.samples, duration: result.observation?.elapsedMs });
      // Keep late receipts as facts, even if a revision cancelled the goal.
      // No callback here can mark an old version complete or send more input.
      if (closed) return;
      if (suffix) {
        if (result.status === 'dispatched' && owned()) prediction = suffix;
        else report('prediction', { status: 'discarded', reason: 'receipt', parentProposalId: suffix.proposalId,
          targets: suffix.chain.length - suffix.index });
      }
      if (result.status === 'dispatched' || result.status === 'unknown') {
        run.rejectedScroll = undefined;
        run.confirmation = undefined;
        run.interruptedTransition = undefined;
        run.waitingScene = undefined;
        run.origin = frame.foreground;
        run.commitOwner = view.rootOwner;
        run.commitModal = view.uia?.modal;
        run.bounds = frame.bounds;
        run.landing = result.point && kind === 'click' ? {
          kind, unit: 'pixel', x: result.point.x - frame.bounds.x, y: result.point.y - frame.bounds.y,
        } : site;
        run.editor = kind === 'type' && view.focus ? { name: view.focus.name, context: view.focus.context } : undefined;
        run.before = visibleState(view);
        run.beforeKey = beforeKey;
        run.beforeTarget = target;
        run.visits.delete(visit);
        run.visits.set(visit, visits + 1);
        if (run.visits.size > 64) run.visits.delete(run.visits.keys().next().value);
        run.steps++;
        if (effect === 'edit' || effect === 'commit') run.edited = true;
        if (effect === 'commit' || result.status === 'unknown' || (image && effect === 'edit')) run.strictFinal = true;
        run.stall.inputs++;
        run.receipt = {
          goal: goal.id, version: goal.version, step, action: input, effect, expect, title: view.title,
          status: result.status, changed: result.changed, at: result.dispatchedAt, frame: result.frameId,
          completedAt: result.completedAt, native: result.native,
          accepted: result.accepted ?? result.status === 'dispatched',
          verificationPending: result.verificationPending ?? result.status === 'unknown',
          textProgress: result.textProgress,
          observation: result.observation,
          fromMarker: decision.fromMarker || undefined,
        };
        remember(run.receipt);
        const preserveSend = goal.kind === 'send' && effect === 'commit';
        const visualPage = image && effect === 'navigate' && pagingAction(input);
        reference = owned() && (preserveSend || visualPage || (image && input.unit === 'pixel'))
          ? rememberVisual(reference, goal, run.receipt, frame) : undefined;
        if (reference && input.kind === 'drag' && effect === 'edit' && result.status === 'dispatched') {
          reference.paths = [...(paths ?? []).slice(-9), run.receipt];
        }
        run.waits = 0;
        run.recheck = false;
        run.full = false;
        run.audit = undefined;
        run.reviewed = false;
        run.feedback = undefined;
        run.image = Boolean(visualPage || (image && !control) || result.status === 'unknown');
        run.misses = 0;
        if (predicted && result.status === 'dispatched' && owned()) {
          // Commit the actual receipt first. An optional proposal must not
          // strand the input lane when a provider ignores cancellation.
          const grace = wait(450, undefined, { signal: pending, ref: false }).catch(() => undefined);
          const plan = await Promise.race([predicted, grace]);
          if (plan && owned()) prediction = plan;
          report('prediction', { status: prediction ? 'proposed' : 'discarded', frame: frame.id,
            sequenceIndex: 1, targets: prediction ? prediction.chain.length - 1 : 0 });
        }
      } else if (owned()) {
        if (derived && result.status === 'rejected') {
          run.interruptedTransition = { document: plan.document, target: plan.chain[plan.index - 1] };
        }
        run.image = true;
        const feedback = { status: 'rejected', skipped: excerpt(expect), kind, attempts: run.misses + 1,
          reason: '派发前检查未通过，未执行本次操作。按最新画面重新定位。' + (result.reason ?? '') };
        const missedSite = result.status === 'rejected' && result.failure === 'identity';
        if (scrollSite && missedSite) run.rejectedScroll = scrollSite;
        if (kind === 'scroll' && (missedSite || run.recheck)) feedback.reason += scrollRetry;
        // The native guard can reject a stale proposal before any input.
        // Reobserve once without charging a decision failure to the model.
        if (!run.recheck) {
          run.recheck = true;
          run.full = true;
          run.feedback = feedback;
        } else note(run, feedback);
      }
    } catch (error) {
      if (request.abort.signal.aborted || !active()) return;
      if (budget.signal.aborted && sameGoal(goal, queue.next())) return exhausted();
      if (!owned()) return;
      if (error.code === 'STALE_PROPOSAL') {
        outcome = 'stale';
        report('replan', { reason: error.reason });
        if (error.reason === 'surface') reference = undefined;
        run.full = true;
        run.recheck = true;
        run.feedback = { ...run.feedback, reason: '推理期间现场已变化，旧提案未执行。重新核对当前目标和上次真实输入。' };
        return;
      }
      if (extended && ['INVALID_STEP', 'REOBSERVE_DECISION', 'DESKTOP_MODEL_ERROR'].includes(error.code)) {
        legacyProtocol = true;
        outcome = 'invalid-proposal';
        if (error.code === 'INVALID_STEP') report('blocked', { reason: error.reason ?? 'invalid-proposal' });
        report('prediction', { status: 'fallback', reason: error.code === 'INVALID_STEP' ? 'invalid' : 'unsupported' });
        return;
      }
      outcome = 'unavailable';
      if (error.code === 'DESKTOP_QUOTA_PENDING' || error.code === 'DESKTOP_RATE_LIMIT') outcome = 'quota-refresh';
      if (error.code === 'DESKTOP_QUOTA_PENDING') return;
      if (error.code === 'DESKTOP_RATE_LIMIT' && error.retryAfterQuota && !stall.waitedForServer) {
        // The gateway's rolling window may lag behind the local one. Keep
        // the receipt and replan once after the provider's cooldown.
        stall.waitedForServer = true;
        return;
      }
      if (error.code === 'DELIBERATION_LIMIT') {
        outcome = 'interrupted';
        run.feedback = { ...run.feedback, reason: '本次推理未完成，没有执行。重新观察现场，仅选择一个有明确依据的步骤。' };
        return;
      }
      if (error.code === 'REOBSERVE_DECISION' && !stall.reobserved) {
        outcome = 'interrupted';
        report('blocked', { reason: 'interrupted' });
        stall.reobserved = true;
        run.feedback ??= { reason: '上一条决策响应未完成，未执行。重新观察当前现场，核对原有回执。' };
        return;
      }
      if (error.code === 'INVALID_STEP') {
        outcome = 'invalid-proposal';
        report('blocked', { reason: error.reason ?? 'invalid-proposal' });
        if (goal.kind === 'act' || goal.kind === 'navigate' || goal.kind === 'send') {
          run.image = true;
          run.full = true;
        }
        return note(run, { ...run.feedback, status: 'rejected', reason: error.message });
      }
      if (error.code === 'NO_FOREGROUND') {
        outcome = 'foreground';
        // Waiting for a usable window is read-only. Keep listening for the
        // final transcript and preserve evidence for any outstanding input.
        run.awaitingForeground = true;
        run.retryAt = performance.now() + 500;
        run.image = run.full = run.recheck = true;
        return;
      }
      report('blocked', { reason: 'unavailable' });
      if (error.code === 'DESKTOP_RATE_LIMIT') {
        return pause('unavailable', english ? 'Model rate limit reached. Resume in a moment.' : '模型服务限流，任务已保留，请稍后继续。');
      }
      if (error.code === 'DESKTOP_MODEL_MISMATCH') {
        return pause('unavailable', english ? 'The provider returned a different model. Check the model ID in Settings.'
          : '服务返回的模型与选择不一致，请在「设置 → 模型」核对模型 ID。');
      }
      if (error.code === 'DESKTOP_MODEL_ERROR' || error.code === 'REOBSERVE_DECISION') {
        return pause('unavailable', english ? 'No valid desktop decision. Check the model connection, image input and JSON output.'
          : '所选模型未返回有效决策，请检查连接、图片输入和 JSON 输出能力。');
      }
      pause('unavailable', english ? 'Could not verify the desktop or decision. Resume to retry.'
        : '暂时无法核实桌面或模型决策，任务已保留。请检查后继续。');
    } finally {
      clearTimeout(timer);
      continuation?.abort();
      // An unavailable first view consumed no model call or action. Charge
      // a later failure during delivery review to the normal progress budget.
      if (observed && !request.abort.signal.aborted && (outcome !== 'foreground' || inspected)) {
        run.stall.ms += performance.now() - start;
        if (run.stall === stall) stall.observations++;
      }
      if (observed) report('resolution', {
        status: outcome, misses: run.misses, duration: performance.now() - start,
        remainingInputs: Math.max(0, stallLimit.inputs - run.stall.inputs),
        remainingObservations: Math.max(0, stallLimit.observations - run.stall.observations),
      });
      flight = undefined;
      if (!closed) {
        const retained = new Set(queue.summary().filter(item => item.status === 'ready' || item.status === 'held').map(item => item.id));
        for (const id of runs.keys()) if (!retained.has(id)) runs.delete(id);
        changed();
      }
    }
  }

  try {
    desktop = createDesktop({
      valid: allowed, uia: true, trace, nativeControls: features.native, adaptive: features.adaptive,
      onTakeover: reason => reason === 'escape' ? stop() : pause(reason),
      onYield(value, reason) {
        if (paused || closed) return;
        yielding = value ? (reason === 'activity' ? 'interacting' : 'yielding') : undefined;
        if (value) {
          for (const run of runs.values()) run.rejectedScroll = undefined;
          annotations.clear();
          discardPrediction('authority');
          board?.pause();
          reference = undefined;
          cancelPreview();
          flight?.abort.abort();
        }
        trace('yield', { status: value ? 'activity' : 'resume' });
        changed();
      },
      onPointer: pointer => emit({ type: 'desktop.pointer', ...pointer }),
    });
    signal.addEventListener('abort', close, { once: true });
    trace('connect', { source: decisionModel });
    status();
  } catch (error) {
    close();
    throw error;
  }
  return {
    transcript(update) {
      if (!allowed()) return close();
      trace(update.final ? 'transcribed' : 'speech', { step: update.revision });
      if (queue.transcript(update)) prepare(update);
    },
    text(text) {
      if (!allowed()) return close();
      trace('text');
      cancelPreview();
      queue.text(text);
      prefetch();
    },
    pause, resume, close,
  };
}
