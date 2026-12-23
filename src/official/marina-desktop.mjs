import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { checkView, controlIdentities, documentIdentity, prepareInput } from './marina-desktop-agent.mjs';
import { createControlLookup, describeControls } from './marina-desktop-apps.mjs';
import { inputText, normalizeLineBreaks } from './marina-desktop-batches.mjs';
import {
  actionChanges, changedDuringPlanning, cropFrame, frameHistory, sampleInBackground, sameBounds,
  sameSurface, sameVisibleContent, stableLanding, zoomBounds,
} from './marina-desktop-frames.mjs';
import { createDesktopNative } from './marina-desktop-native.mjs';

// Typing can legitimately rename an unsaved document or tab. Track its
// runtime identity rather than the changing title between text batches.
function editorDocuments(items) {
  return documentIdentity(items.map(item => ({
    ...item, description: { ...item.description, name: undefined },
  })));
}

function matchesInsertion(before, after, prefix) {
  if (after.selection || after.selectionTruncated) return false;
  // TextPattern can expose a scrolling viewport rather than a document.
  // Compare only when we have complete, matching views of the prefix.
  if (before.selectionTruncated || before.valueTruncated || after.valueTruncated ||
      !Number.isInteger(before.selectionStart) || !Number.isInteger(after.selectionStart) ||
      typeof before.value !== 'string' || typeof after.value !== 'string') return true;
  // UIA offsets address the original strings, before CRLF is collapsed.
  const start = normalizeLineBreaks(before.value.slice(0, before.selectionStart));
  const current = normalizeLineBreaks(after.value.slice(0, after.selectionStart));
  return current === start + prefix;
}

function changedAcrossScan(before, after, controls) {
  if (!controls.length || before.data.equals(after.data)) return false;
  if (changedDuringPlanning(before, after, after)) return true;
  // A small selection or label may fall between the coarse overlay samples.
  return controls.some(({ description: item }) => {
    if (!item.focused && !item.patterns?.length && !item.expansion && item.selected == null) return false;
    return !stableLanding(before, after, {
      x: item.x + Math.floor(item.width / 2), y: item.y + Math.floor(item.height / 2),
    });
  });
}

// Summarise a group of captures rather than logging every full-screen read.
function captureMetrics(trace) {
  let samples = 0, misses = 0, captureMs = 0, first, last;
  return {
    add(start, frame) {
      captureMs += performance.now() - start;
      if (!frame) {
        misses++;
        return;
      }
      first ??= frame.at;
      last = frame.at;
      samples++;
    },
    report(frame, status) {
      trace?.('capture', {
        frame, status, samples, misses,
        timing: {
          captureMs, frameAgeMs: last == null ? undefined : performance.now() - last,
          sampleIntervalMs: samples > 1 ? (last - first) / (samples - 1) : undefined,
        },
      });
    },
  };
}

// Keep positioning and dispatch inside the same revocable step. The host
// accepts one action against an identified view, never a queue of coordinates.
export function createMarinaDesktop({
  onTakeover, onYield, onPointer, trace, uia = false, nativeControls = false, adaptive = false, driver, valid = () => true,
} = {}) {
  const history = frameHistory();
  let controls;
  let native, sampler, pending, active, anchor, crop, lastForeground, feedbackFrame;
  let control, revision = 0, closed = false;
  let lastInputAt = 0;

  function invalidate() {
    revision++;
    feedbackFrame = undefined;
    history.clear();
  }

  function cancel() {
    invalidate();
    crop = anchor = lastForeground = undefined;
    control?.abort();
    native?.releaseHeld();
    control = new AbortController();
  }

  function pause() {
    if (!native) return;
    cancel();
    sampler?.close();
    sampler = pending = undefined;
    controls?.close?.();
    controls = undefined;
    native?.close();
    native = undefined;
    onPointer?.({ kind: 'clear' });
  }

  function resume() {
    if (closed || native) return;
    lastInputAt = 0;
    control = new AbortController();
    const current = (driver?.createDesktopNative ?? createDesktopNative)({
      onTakeover(reason) {
        if (current !== native) return;
        pause();
        onTakeover?.(reason);
      },
      onYield(yielding, reason) {
        if (current !== native) return;
        cancel();
        if (yielding) onPointer?.({ kind: 'clear' });
        onYield?.(yielding, reason);
      },
      onPointer,
    });
    native = current;
    if (uia) controls = driver ?? createControlLookup(undefined, nativeControls);
  }

  function check() {
    if (closed || !native || !valid()) throw new Error('桌面操作已暂停或结束。');
  }

  function currentView(frame) {
    if (crop && !sameBounds(crop.desktop, frame.bounds)) {
      // A removed monitor can leave the old rectangle inside the new span
      // while changing every underlying pixel. Return to full view first.
      crop = anchor = undefined;
      invalidate();
    }
    return cropFrame(frame, crop?.bounds);
  }

  function read(metrics) {
    check();
    const at = performance.now();
    let pixels;
    try {
      pixels = currentView({ ...native.capture(), at });
      return pixels;
    } finally {
      metrics?.add(at, pixels);
    }
  }

  function remember(frame, origin = native.status(frame.foreground), id) {
    const saved = history.add(frame, origin, id);
    if (adaptive) {
      const sample = history.get(saved.id);
      if (sample) sample.foregroundRevision = native.foregroundRevision;
    }
    return saved;
  }

  function capture() {
    return remember(read());
  }

  async function sampleView(current, worker) {
    const view = revision;
    // A window may take focus during BitBlt. Retry without blocking the
    // voice socket or treating a normal app switch as a connection failure.
    for (let attempt = 0; attempt < 3; attempt++) {
      const frame = await worker.read();
      check();
      if (current !== native) throw new Error('采样会话已切换。');
      const foreground = current.check();
      if (view !== revision) break;
      if (frame && frame.at >= lastInputAt && frame.foreground === foreground) return remember(currentView(frame));
    }
    return capture();
  }

  function samplingWorker() {
    sampler ??= driver?.createDesktopNative ? driver.sampleInBackground?.() : sampleInBackground();
    return sampler;
  }

  async function sample() {
    check();
    if (pending) return pending;
    if (!samplingWorker()) return capture();
    const next = sampleView(native, sampler);
    pending = next;
    try {
      return await next;
    } finally {
      if (pending === next) pending = undefined;
    }
  }

  // An observation belongs to one request and one desktop lease. Do not put
  // these samples into frameHistory: they would evict the model's reference
  // while it was still reasoning, especially on large multi-monitor setups.
  function watch(frameId, signal, onChange, action) {
    const sample = history.get(frameId);
    const metrics = captureMetrics(trace);
    const stats = { samples: 0 };
    const stop = new AbortController();
    const watching = AbortSignal.any([control.signal, stop.signal, signal].filter(Boolean));
    const view = revision;
    const live = () => !watching.aborted && view === revision && valid();
    function report(reason) {
      if (!live()) return;
      if (onChange(reason) === false) return false;
      stats.reason = reason;
    }
    async function poll() {
      if (!sample) return 'surface';
      const { frame, origin } = sample;
      let point;
      if (action?.unit === 'pixel') point = action.points?.at(-1) ?? action;
      else if (anchor?.target === frame.foreground && ['click', 'double_click'].includes(action?.kind)) {
        point = { x: anchor.point.x - frame.bounds.x, y: anchor.point.y - frame.bounds.y };
      }
      let baseline = frame, previous, candidate;
      let delay = adaptive ? 65 : 140;
      while (live()) {
        await wait(delay, undefined, { signal: watching });
        if (!live()) return;
        if (native.check() !== frame.foreground) return 'surface';
        if (adaptive && native.foregroundRevision !== sample.foregroundRevision) return 'surface';
        const worker = samplingWorker();
        const started = performance.now();
        const pixels = worker ? await worker.read() : read();
        if (!live()) return;
        if (!pixels || pixels.at <= (previous ?? frame).at) {
          metrics.add(started);
          continue;
        }
        metrics.add(started, pixels);
        stats.samples++;
        if (adaptive && native.foregroundRevision !== sample.foregroundRevision) return 'surface';
        if (worker && crop && !sameBounds(crop.desktop, pixels.bounds)) return 'surface';
        const latest = worker && crop ? cropFrame(pixels, crop.bounds) : pixels;
        const status = native.status(latest.foreground);
        if (!sameSurface(frame, latest) || status?.owner !== origin?.owner ||
            status?.surface !== origin?.surface || status?.title !== origin?.title) return 'surface';
        if (frame.focus !== latest.focus || frame.caret !== latest.caret || frame.menu !== latest.menu) return 'focus';
        const reason = changedDuringPlanning(baseline, previous, latest, point);
        if (reason) {
          if (report(reason) !== false) return;
          // The planner deliberately tolerated this paint. Compare later
          // pixels to it once, but keep checking the original window/focus.
          baseline = latest;
        }
        if (adaptive) {
          // Recheck a new panel quickly. Unrelated animation stays at a
          // moderate rate. A stationary screen backs off to a bounded poll.
          const possible = changedDuringPlanning(baseline, latest, latest, point);
          if (possible && possible !== candidate) {
            delay = 45;
            trace?.('frame', { frame: frameId, status: possible });
          } else if ((previous ?? baseline).data.equals(latest.data)) {
            delay = Math.min(300, delay * 2);
          } else {
            delay = 120;
          }
          candidate = possible;
        }
        previous = latest;
      }
    }
    // A failed background sample cannot authorize or reject input. The
    // synchronous preflight remains mandatory even when monitoring stops.
    void poll().then(reason => {
      if (reason) report(reason);
    }, error => {
      if (error.code === 'STALE_FOREGROUND') report('surface');
    });
    return () => {
      if (!stop.signal.aborted) metrics.report(frameId, stats.reason ?? 'stable');
      stop.abort();
      return stats;
    };
  }

  async function scan(frame, signal, point, priority = false, prepare) {
    signal.throwIfAborted();
    if (!controls || (adaptive && active && !priority) || !native.status(frame.foreground)) {
      return { controls: [], uia: { status: 'unavailable', duration: 0, truncated: false, visited: 0 } };
    }
    const start = performance.now();
    const rows = await controls.listControls(frame.foreground, signal, frame.bounds, point, priority, prepare);
    signal.throwIfAborted();
    check();
    const candidates = Array.isArray(rows) ? describeControls(rows, frame, native) : [];
    const status = rows?.timeout ? 'timeout' : !Array.isArray(rows) ? 'unavailable'
      : candidates.length ? 'available' : 'empty';
    const uia = { status, duration: performance.now() - start, visited: rows?.visited ?? 0, truncated: rows?.truncated === true };
    if (typeof rows?.modal === 'boolean') uia.modal = rows.modal;
    trace?.('uia', {
      frame: frame.id, source: 'uia', kind: point ? 'hit-test' : 'tree',
      controls: candidates.length, ...uia,
    });
    return { controls: candidates, uia };
  }

  function continueInsertion(sample, signal, guard) {
    const { frame, origin, controls: initial = [] } = sample;
    const focused = initial.find(item => item.description.focused);
    const documents = editorDocuments(initial);
    const revision = native.foregroundRevision;
    return async prefix => {
      guard();
      if (native.check() !== frame.foreground || revision !== native.foregroundRevision) {
        throw new Error('输入窗口已切换。');
      }
      if (focused || documents) {
        const current = await scan(frame, signal, undefined, true);
        guard();
        const target = current.controls.find(item => item.description.focused);
        if (documents !== editorDocuments(current.controls) || focused?.key !== target?.key ||
            focused?.path !== target?.path || current.uia.modal !== sample.uia.modal ||
            (focused && (!target?.box.enabled || focused.description.role !== target.description.role ||
              !matchesInsertion(focused.description, target.description, prefix)))) {
          throw new Error('输入控件或选区已变化，请核对已输入部分。');
        }
      }
      const status = native.status(frame.foreground);
      if (!status || status.owner !== origin.owner || status.surface !== origin.surface ||
          revision !== native.foregroundRevision || (!documents && !focused && status.title !== origin.title)) {
        throw new Error('输入目标已变化，请核对已输入部分。');
      }
    };
  }

  function previousResponse() {
    if (!feedbackFrame) return;
    const sample = history.get(feedbackFrame);
    feedbackFrame = undefined;
    if (!sample || performance.now() - sample.frame.at > 160 || native.check() !== sample.frame.foreground ||
        sample.foregroundRevision !== native.foregroundRevision) return;
    const status = native.status(sample.frame.foreground);
    if (status && status.owner === sample.origin?.owner && status.surface === sample.origin.surface &&
        status.title === sample.origin.title) return sample.frame;
  }

  async function inspectOnce(signal, attempt, applicationOnly, metrics, feedback) {
    // A recent response can seed the UIA scan. Every returned inspection
    // still uses a new, synchronously checked post-scan image.
    const before = { ...(feedback ?? read(metrics)), id: randomUUID() };
    const foregroundRevision = native.foregroundRevision;
    if (!before.foreground || before.foreground === '0') return;
    const origin = native.status(before.foreground);
    if (!origin) {
      throw Object.assign(new Error('当前没有可确认的前台窗口，请切回工作画面后继续。'),
        { code: 'NO_FOREGROUND' });
    }
    let { controls: candidates, uia } = await scan(before, signal);
    signal.throwIfAborted();
    // A newly active window can still show the previous app's pixels before
    // its first paint. Give it time to populate UIA, then allow visual-only apps.
    if (attempt < 2 && lastForeground && before.foreground !== lastForeground && !candidates.length) return;
    const after = read(metrics);
    if (!sameSurface(before, after) || before.focus !== after.focus || before.caret !== after.caret ||
        before.menu !== after.menu) return;
    if (adaptive && foregroundRevision !== native.foregroundRevision) return;
    const status = native.status(after.foreground);
    if (!status || origin.owner !== status.owner || origin.surface !== status.surface || origin.title !== status.title) return;
    if (adaptive && changedAcrossScan(before, after, candidates)) {
      // A moving canvas must not indefinitely starve the planner. Rescan
      // once, then show the latest pixels without an inconsistent tree.
      trace?.('frame', { frame: before.id, status: 'discarded' });
      if (attempt === 0) return;
      candidates = [];
      uia = { ...uia, status: 'unavailable' };
    }
    const frame = remember(after, status, before.id);
    const view = history.get(frame.id);
    if (!view) return;
    view.controls = candidates;
    view.uia = { ...uia };
    if (applicationOnly) view.application = native.application(frame.foreground);
    lastForeground = frame.foreground;
    const descriptions = candidates.map(item => item.description);
    const inspection = { frame, title: status.title ?? '', application: view.application?.name,
      focus: descriptions.find(item => item.focused), controls: descriptions, uia };
    // Keep UIA runtime IDs, native handles and process identity out of any
    // serialization. Host-side predictions compare them across observations.
    const document = JSON.stringify([status.owner, status.surface, frame.foreground, status.title, documentIdentity(candidates)]);
    const identities = controlIdentities(frame, candidates, uia);
    return Object.defineProperties(inspection, {
      document: { value: document }, identities: { value: identities }, rootOwner: { value: status.rootOwner },
    });
  }

  async function inspect(signal, applicationOnly = false) {
    check();
    const inspection = signal ? AbortSignal.any([control.signal, signal]) : control.signal;
    // Windows can switch focus during either capture or the UIA query.
    // Retry only the observation, under the original task and desktop lease.
    const delays = [0, 60, 120, 240];
    for (const [attempt, delay] of delays.entries()) {
      if (delay) await wait(delay, undefined, { signal: inspection });
      inspection.throwIfAborted();
      check();
      const metrics = captureMetrics(trace);
      const feedback = previousResponse();
      let view;
      try {
        view = await inspectOnce(inspection, attempt, applicationOnly, metrics, feedback);
        if (view) return view;
      } catch (error) {
        if (error.code !== 'STALE_FOREGROUND') throw error;
      } finally {
        metrics.report(view?.frame.id, view ? (feedback ? 'hit' : 'tree') : 'discarded');
      }
    }
    throw Object.assign(new Error('前台窗口或输入位置正在变化。'), { code: 'NO_FOREGROUND' });
  }

  function current(frameId, freshness = 'pixels') {
    const sample = history.get(frameId);
    if (!sample) return false;
    try {
      const fresh = read();
      if (adaptive && sample.foregroundRevision !== native.foregroundRevision) return false;
      checkView(sample, fresh, native);
      // Completion only. Input proposals and live screen answers never use
      // the relaxed pixel check for an already observed action.
      if (freshness === 'effect') return Boolean(sample.origin && native.check() === fresh.foreground);
      if (freshness === 'application') {
        const app = native.application(fresh.foreground);
        return Boolean(app && sample.application && app.name === sample.application.name &&
          app.started === sample.application.started && native.check() === fresh.foreground);
      }
      return sameVisibleContent(sample.frame, fresh, native);
    } catch {
      return false;
    }
  }

  async function observe(action, sample, guard, signal) {
    if (action.kind === 'wait') {
      const ms = action.ms ?? 250;
      if (!Number.isInteger(ms) || ms < 0 || ms > 5000) throw new Error('等待时长无效。');
      await wait(ms, undefined, { signal });
      guard();
    } else {
      let nextCrop;
      if (action.kind === 'zoom') {
        if (!sample) throw new Error('局部画面已过期，请重新观察。');
        checkView(sample, read(), native);
        const region = zoomBounds(sample.frame, action);
        if (!region) throw new Error('放大范围超出当前视图。');
        nextCrop = { desktop: sample.frame.desktopBounds ?? sample.frame.bounds, bounds: region };
      }
      invalidate();
      crop = nextCrop;
    }
    const frame = capture();
    return { status: 'observed', frameId: frame.id, at: frame.at };
  }

  async function readResponse(before, input, completedAt, guard, signal) {
    const landing = input.points?.at(-1) ?? input;
    const point = Number.isInteger(landing.x)
      ? { x: landing.x - before.bounds.x, y: landing.y - before.bounds.y } : undefined;
    const observation = { samples: 0 };
    const metrics = captureMetrics(trace);
    if (point && input.kind !== 'move' && !input.native) observation.arrived = true;
    let previous, after, changed, changes;
    // Stop on an immediate focus/surface transition. Allow a short extra
    // look for delayed feedback or hover effects, never a full model round.
    const delays = adaptive ? [40, 45, 80] : [65, 60, 80];
    for (const [attempt, delay] of delays.entries()) {
      await wait(delay, undefined, { signal });
      guard();
      try {
        after = read(metrics);
      } catch (error) {
        guard();
        if (error.code !== 'STALE_FOREGROUND') throw error;
        // Activation can straddle BitBlt. Retry the read, never the input,
        // and never retain a pre-transition frame as evidence of the result.
        observation.elapsedMs = Math.round(performance.now() - completedAt);
        if (attempt + 1 < delays.length && observation.elapsedMs < 200) continue;
        metrics.report(before.id, 'discarded');
        return { observation: { ...observation, surfaceChanged: true, stable: false }, changed: true };
      }
      guard();
      observation.samples++;
      changes = actionChanges(before, after, point);
      changed = changes.surfaceChanged || changes.focusChanged || changes.caretChanged || !before.data.equals(after.data);
      if (adaptive && attempt === 0 && !changed) delays[1] = 85;
      if (changed) observation.firstChangeMs ??= Math.round(after.at - completedAt);
      if (changes.surfaceChanged || changes.focusChanged || changes.caretChanged ||
          input.kind === 'move' || native.holding) break;
      if (previous) {
        const delta = actionChanges(previous, after, point);
        observation.stable = point ? !delta.localChanged : !delta.remoteChanged;
        if (observation.stable) break;
      }
      if (performance.now() - completedAt >= 200) break;
      previous = after;
    }
    observation.elapsedMs = Math.round(performance.now() - completedAt);
    const frame = remember(after);
    if (adaptive) feedbackFrame = frame.id;
    metrics.report(frame.id, 'observation');
    return { frameId: frame.id, at: frame.at, changed, observation: { ...observation, ...changes } };
  }

  async function execute(action, frameId, signal, beforeInput, beforeDispatch) {
    if (active) return {
      status: 'rejected', accepted: false, verificationPending: false,
      reason: '正在执行上一步，请重新观察后再操作。',
    };
    const current = native;
    const task = control;
    const guard = () => {
      signal?.throwIfAborted();
      task.signal.throwIfAborted();
      check();
      if (current !== native || native.yielding) throw new Error('桌面控制权已变化。');
    };
    const interrupt = () => { if (task === control) cancel(); };
    const route = {};
    active = task;
    let dispatchedAt;
    let completedAt;
    try {
      guard();
      signal?.addEventListener('abort', interrupt, { once: true });
      const sample = history.get(frameId);
      if (['observe', 'zoom', 'wait'].includes(action?.kind)) {
        return {
          ...(await observe(action, sample, guard, task.signal)),
          accepted: false,
          verificationPending: false,
        };
      }
      if (!sample) throw new Error('画面已失效，请重新观察。');
      function verifyProposal() {
        guard();
        if (history.get(frameId) !== sample || (adaptive && sample.foregroundRevision !== native.foregroundRevision)) {
          throw new Error('定位已过期，请重新观察。');
        }
      }
      if (action.native && (!nativeControls || !controls?.invokePrepared)) {
        throw new Error('原生控件操作不可用。');
      }
      const { input, options, target, point, prepare, authorize } = await prepareInput(action, sample, {
        native, read, scan, beforeInput,
        guard: verifyProposal, signal: task.signal, anchor,
      });
      verifyProposal();
      if (point) {
        route.source = action.controlId ? 'uia' : 'pixel';
        route.kind = input.kind;
        route.point = point;
      }
      // A drag or long insertion may be interrupted after its first native
      // batch. Distinguish that from a rejection before Windows saw input.
      options.guard = guard;
      options.onDispatch = () => { dispatchedAt ??= performance.now(); };
      // The glide can span a speech revision. Only commit the action after
      // the last pixel check, immediately before native dispatch.
      if (prepare) {
        route.native = prepare.operation;
        const start = performance.now();
        const report = status => trace?.('uia', { frame: frameId, source: 'uia', native: route.native,
          status, duration: performance.now() - start });
        report('prepare');
        const status = await controls.invokePrepared(prepare.id, action.text, task.signal, () => {
          authorize();
          beforeDispatch?.(input.kind);
        }, () => {
          options.onDispatch();
          report('dispatched');
        });
        report(status === 'dispatched' ? 'accepted' : status);
        if (status !== 'dispatched') {
          throw new Error(dispatchedAt === undefined ? '原生控件复查未通过。' : '原生操作结果待核实。');
        }
      } else {
        if (input.kind === 'type' && input.text.length > 64) {
          route.textProgress = { total: inputText(input.text).length, sent: 0, possible: 0, batches: 0 };
          options.textProgress = route.textProgress;
          options.checkText = continueInsertion(sample, task.signal, guard);
        }
        beforeDispatch?.(input.kind);
        await native.send(input, sample.frame.foreground, target, options);
      }
      completedAt = performance.now();
      dispatchedAt ??= completedAt;
      guard();
      // UIA acts on the control itself. The overlay marks its verified
      // location only after provider acknowledgement, independent of the OS cursor.
      if (prepare) onPointer?.({ kind: 'target', x: point.x, y: point.y });
      if (point && !prepare && ['click', 'double_click'].includes(input.kind)) anchor = { point, target };
      else if (input.kind !== 'move') anchor = undefined;
      // A concurrent capture may have started before the gesture ended.
      // Invalidate all preceding frames, including ones still in flight.
      lastInputAt = completedAt;
      invalidate();
      const response = await readResponse(sample.frame, input, completedAt, guard, task.signal);
      return {
        ...route,
        status: 'dispatched',
        accepted: true,
        verificationPending: false,
        dispatchedAt,
        completedAt,
        ...response,
      };
    } catch (error) {
      if (task === control) {
        if (dispatchedAt !== undefined || current?.holding) {
          lastInputAt = performance.now();
          invalidate();
        }
        current?.releaseHeld();
      }
      const accepted = dispatchedAt !== undefined;
      return {
        ...route,
        status: accepted ? 'unknown' : 'rejected',
        accepted,
        verificationPending: accepted,
        reason: error.message,
        failure: error.failure,
        dispatchedAt,
        completedAt,
      };
    } finally {
      signal?.removeEventListener('abort', interrupt);
      active = undefined;
    }
  }

  resume();
  return {
    sample, capture, inspect, current, watch, execute, cancel, pause, resume,
    cursor: () => native?.cursor(),
    hasApplicationWindow: matches => native?.hasApplicationWindow?.(matches),
    close() {
      if (closed) return;
      closed = true;
      pause();
    },
  };
}
