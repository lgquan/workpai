import { colorDelta, cropFrame, sameSurface } from './marina-desktop-frames.mjs';

const visualBudget = 64 * 1024 * 1024;

// Supplement the full current view for the final audit only. The inset is
// unmarked and never used to derive an input coordinate.
export function editDetail(frame, paths) {
  if (!frame.bounds || !paths?.length) return;
  const points = paths.flatMap(item => item.action.points);
  const xs = points.map(point => point.x);
  const ys = points.map(point => point.y);
  const left = Math.min(...xs), top = Math.min(...ys);
  const right = Math.max(...xs), bottom = Math.max(...ys);
  const margin = Math.max(48, Math.ceil(Math.max(right - left, bottom - top) / 4));
  const x = Math.max(0, left - margin), y = Math.max(0, top - margin);
  const width = Math.min(frame.width, right + margin + 1) - x;
  const height = Math.min(frame.height, bottom + margin + 1) - y;
  if (width * height >= frame.width * frame.height * 0.75) return;
  return cropFrame(frame, { x: x + frame.bounds.x, y: y + frame.bounds.y, width, height });
}

function sameView(a, b) {
  if (a.bounds && b.bounds) return sameSurface(a, b);
  return !a.bounds && !b.bounds && a.foreground === b.foreground && a.width === b.width && a.height === b.height;
}

function samePixels(a, b) {
  return a.data === b.data || Buffer.compare(a.data, b.data) === 0;
}

// Keep the exact pre-input frame for the latest receipt. Only the extra
// reference rotates, and neither frame links to an older receipt or image.
export function rememberVisual(reference, goal, receipt, frame) {
  if (!frame?.data?.byteLength || frame.data.byteLength !== frame.width * frame.height * 4 ||
      frame.data.byteLength > visualBudget ||
      receipt.goal !== goal.id || receipt.version !== goal.version) return;
  const next = { goal, receipt, frame };
  if (!reference || reference.goal.id !== goal.id || reference.goal.version !== goal.version ||
      reference.receipt.step + 1 !== receipt.step) return next;
  const before = previousImage(reference, reference.receipt, frame);
  if (!before || before.data.byteLength + frame.data.byteLength > visualBudget) return next;

  // Preserve the starting layout of consecutive edits. Navigation rolls
  // forward to the most recent distinct screen, including after a reversal.
  const editing = receipt.effect === 'edit' && reference.receipt.effect === 'edit';
  const unchanged = samePixels(before, frame);
  if (unchanged && !reference.keyFrame) return next;
  if (unchanged || (editing && reference.editBaseline && !samePixels(reference.keyFrame, frame))) {
    next.keyFrame = reference.keyFrame;
    next.editBaseline = editing && reference.editBaseline;
  } else {
    next.keyFrame = before;
    next.editBaseline = editing;
  }
  return next;
}

export function previousImage(reference, receipt, frame) {
  if (!reference || reference.receipt !== receipt || reference.goal.id !== receipt.goal ||
      reference.goal.version !== receipt.version || !sameView(reference.frame, frame)) return;
  return reference.frame;
}

export function earlierImage(reference, receipt, frame) {
  const key = reference?.keyFrame;
  if (!key || !frame?.data || !previousImage(reference, receipt, frame) || !sameView(key, frame) || samePixels(key, frame)) return;
  return key;
}

export function sameClick(previous, action, missed = false) {
  if (!['click', 'double_click', 'right_click'].includes(previous.kind) ||
      previous.kind !== action?.kind || action.unit !== 'pixel') return false;
  return Math.hypot(previous.x - action.x, previous.y - action.y) <= (missed ? 40 : 14);
}

// A new object may occupy the previous destination. A focus ring, hover
// change or blinking caret beside the pointer is insufficient evidence.
export function replacedLanding(before, current, point) {
  if (!before) return false;
  const { x, y } = point;
  let changed = 0, samples = 0;
  for (let row = Math.max(0, y - 12); row <= Math.min(current.height - 1, y + 12); row++) {
    for (let col = Math.max(0, x - 12); col <= Math.min(current.width - 1, x + 12); col++) {
      const offset = (row * current.width + col) * 4;
      samples++;
      if (colorDelta(before, current, offset) >= 90) changed++;
    }
  }
  return samples > 0 && changed / samples > 0.2;
}

function drawingSurface(controls, point) {
  if (point?.unit !== 'pixel' || !['click', 'double_click'].includes(point.kind)) return;
  return controls.filter(item => ['Image', 'Custom'].includes(item.role) &&
    item.width >= 240 && item.height >= 240 &&
    point.x >= item.x && point.x < item.x + item.width &&
    point.y >= item.y && point.y < item.y + item.height)
    .sort((a, b) => a.width * a.height - b.width * b.height)[0];
}

// Only a fresh independent check can attribute a distant change to the input.
// Ignore isolated pixels. The coarse sample identifies recurring canvas states.
export function changedWorkspace({ frame, controls }, before, action) {
  if (!before || !['click', 'double_click'].includes(action.kind)) return;
  // A canvas without an accessible name may expose only a document
  // underneath the click and unrelated controls in the surrounding chrome.
  // Only use this fallback after a separate audit confirmed the input.
  const underPoint = controls.filter(item => action.x >= item.x && action.x < item.x + item.width &&
    action.y >= item.y && action.y < item.y + item.height);
  const surface = drawingSurface(underPoint, action);
  if (!surface && underPoint.some(item => !['Pane', 'Window', 'Group', 'Document'].includes(item.role))) return;
  const area = surface ?? underPoint.find(item => item.role === 'Document');
  const { x, y, width, height } = area ?? { x: 0, y: 0, width: frame.width, height: frame.height };
  const sample = Buffer.alloc(64 * 48);
  let changed = 0;
  for (let row = 0; row < 48; row++) {
    const py = y + Math.floor((row + 0.5) * height / 48);
    if (py < 0 || py >= frame.height) continue;
    for (let col = 0; col < 64; col++) {
      const px = x + Math.floor((col + 0.5) * width / 64);
      if (px < 0 || px >= frame.width) continue;
      const i = (py * frame.width + px) * 4;
      if (colorDelta(before, frame, i) >= 90) changed++;
      sample[row * 64 + col] = (frame.data[i] & 224) | ((frame.data[i + 1] >> 3) & 28) | (frame.data[i + 2] >> 6);
    }
  }
  if (changed >= 12) return sample;
}

// Only reuse a surface the last pointer action actually landed on. Keep a
// margin for status indicators. A request for the full view exits detail mode.
function detailBounds({ frame, controls }, point) {
  if (!frame.bounds) return;
  const area = drawingSurface(controls, point);
  if (!area) return;
  const margin = Math.ceil(Math.min(area.width, area.height) / 8);
  const x = Math.max(0, area.x - margin), y = Math.max(0, area.y - margin);
  const width = Math.min(frame.width, area.x + area.width + margin) - x;
  const height = Math.min(frame.height, area.y + area.height + margin) - y;
  if (width * height > frame.width * frame.height * 0.8) return;
  return {
    bounds: { x: x + frame.bounds.x, y: y + frame.bounds.y, width, height },
    area: { x: area.x - x, y: area.y - y, width: area.width, height: area.height },
  };
}

// A failed click may be on a canvas with no accessible children. Keep the
// neighbourhood for inspection even if UIA supplies no useful rectangle.
function landingBounds(frame, action) {
  if (!frame.bounds || action.unit !== 'pixel' || !['click', 'double_click', 'right_click'].includes(action.kind)) return;
  const width = Math.min(frame.width, 480), height = Math.min(frame.height, 360);
  if (width * height > frame.width * frame.height * 0.8) return;
  return {
    bounds: {
      x: frame.bounds.x + Math.max(0, Math.min(action.x - Math.floor(width / 2), frame.width - width)),
      y: frame.bounds.y + Math.max(0, Math.min(action.y - Math.floor(height / 2), frame.height - height)),
      width, height,
    },
  };
}

// A disappearing handle also produces a difference. Prefer changes that
// stand out from the surrounding surface over those that blend back into it.
function standsOut(before, current, left, top, right, bottom) {
  const background = [0, 0, 0];
  let count = 0;
  const { width } = current;
  for (let x = left; x < right; x += 2) {
    for (const y of [top - 2, bottom + 2]) {
      if (y < 0 || y >= current.height) continue;
      const start = 4 * (y * width + x);
      if (colorDelta(before, current, start) >= 60) continue;
      for (let channel = 0; channel < 3; channel++) background[channel] += current.data[start + channel];
      count++;
    }
  }
  if (!count) return false;
  let gain = 0;
  for (let y = top; y < bottom; y += 2) {
    for (let x = left; x < right; x += 2) {
      const start = 4 * (y * width + x);
      for (let channel = 0; channel < 3; channel++) {
        const color = background[channel] / count;
        gain += Math.abs(current.data[start + channel] - color) - Math.abs(before.data[start + channel] - color);
      }
    }
  }
  return gain > 0;
}

function changedRegions(before, current) {
  const { width, height } = current;
  const tile = Math.max(6, Math.ceil(Math.max(width, height) / 200));
  const columns = Math.ceil(width / tile) + 2;
  const grid = new Uint8Array(columns * (Math.ceil(height / tile) + 2));
  for (let y = 0; y < height; y += 2) {
    for (let x = 0; x < width; x += 2) {
      const i = (y * width + x) * 4;
      if (colorDelta(before, current, i) < 60) continue;
      const index = (Math.floor(y / tile) + 1) * columns + Math.floor(x / tile) + 1;
      if (grid[index] < 2) grid[index]++;
    }
  }
  const regions = [];
  for (let start = 0; start < grid.length; start++) {
    if (grid[start] < 2) continue;
    const cells = [start];
    grid[start] = 0;
    let left = width, top = height, right = 0, bottom = 0;
    for (const cell of cells) {
      const x = (cell % columns - 1) * tile, y = (Math.floor(cell / columns) - 1) * tile;
      left = Math.min(left, x);
      top = Math.min(top, y);
      right = Math.max(right, Math.min(width, x + tile));
      bottom = Math.max(bottom, Math.min(height, y + tile));
      for (const offset of [-columns, 0, columns]) {
        for (let j = cell + offset - 1; j <= cell + offset + 1; j++) {
          if (grid[j] < 2) continue;
          cells.push(j);
          grid[j] = 0;
        }
      }
    }
    if (cells.length < 3 || right - left > width / 3 || bottom - top > height / 3) continue;
    if (!standsOut(before, current, left, top, right, bottom)) continue;
    regions.push({
      id: 'd' + (regions.length + 1), x: Math.floor((left + right) / 2), y: Math.floor((top + bottom) / 2),
      width: right - left, height: bottom - top,
    });
    // A page transition or a busy video is not a set of distinct hints.
    if (regions.length > 24) return [];
  }
  return regions;
}

function landingMarkers(beforeFrame, current, area, prevPoint) {
  return changedRegions(beforeFrame, current).filter(marker =>
    marker.width >= 15 && marker.height >= 15 &&
    marker.x >= area.x && marker.x < area.x + area.width && marker.y >= area.y && marker.y < area.y + area.height &&
    (Math.abs(marker.x - prevPoint.x) > marker.width / 2 || Math.abs(marker.y - prevPoint.y) > marker.height / 2));
}

export function visualEvidence(view, receipt, reference, { full, avoidRepeat, refresh, keyFrame, recovering } = {}) {
  const { frame } = view;
  if (!reference || !sameView(reference, frame)) return { frame };
  if (refresh || recovering || (keyFrame && !sameView(keyFrame, frame))) keyFrame = undefined;
  let detail = full && !recovering ? undefined : detailBounds(view, receipt.action);
  if (recovering) detail ??= landingBounds(frame, receipt.action);
  if (!detail) return { frame, beforeFrame: reference, keyFrame };
  const { bounds, area } = detail;
  const current = cropFrame(frame, bounds);
  const x = bounds.x - frame.bounds.x, y = bounds.y - frame.bounds.y;
  const prevPoint = { x: receipt.action.x - x, y: receipt.action.y - y };
  // Recovery keeps the desktop as the sole coordinate frame. The inset is
  // read-only and markers are hints, even after a previous click was rejected.
  if (recovering) {
    const scale = bounds.width <= 640 && bounds.height <= 480 ? 2 : 1;
    const inset = { x, y, width: bounds.width, height: bounds.height, scale };
    const evidence = { frame, beforeFrame: reference, detail: current, inset };
    if (area && !receipt.fromMarker) {
      const markers = landingMarkers(cropFrame(reference, bounds), current, area, prevPoint);
      evidence.markers = markers.map(marker => ({ ...marker, x: marker.x + x, y: marker.y + y }));
    }
    return evidence;
  }
  const beforeFrame = cropFrame(reference, bounds);
  if (keyFrame) {
    keyFrame = cropFrame(keyFrame, bounds);
    if (samePixels(keyFrame, beforeFrame) || samePixels(keyFrame, current)) keyFrame = undefined;
  }
  const evidence = { frame: current, beforeFrame, keyFrame, bounds, area, prevPoint };
  if (receipt.fromMarker || (refresh && !avoidRepeat)) return evidence;
  const markers = landingMarkers(beforeFrame, current, area, prevPoint);
  const chooseMarker = Boolean(avoidRepeat && markers.length);
  return { ...evidence, markers, chooseMarker };
}
