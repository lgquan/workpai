import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import sharp from 'sharp';

// Windows samples are BGRA. Convert only the copy used for model input.
export function desktopPicture({ width, height, data }) {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1 ||
      !(data instanceof Uint8Array) || data.byteLength !== width * height * 4) throw new Error('Invalid frame');
  return sharp(data, { raw: { width, height, channels: 4 } })
    .removeAlpha().recomb([[0, 0, 1], [0, 1, 0], [1, 0, 0]]);
}

// One request at a time. While the encoder is busy there is no backlog of
// screen captures. Only this worker reads pixels outside the host thread.
export function sampleInBackground() {
  const worker = new Worker(new URL('./marina-desktop-sampler.mjs', import.meta.url), { execArgv: [] });
  let pending, failure;
  function fail(error) {
    failure = error;
    pending?.reject(error);
    pending = undefined;
  }
  worker.on('message', sample => {
    if (!pending) return;
    if (sample) sample.data = Buffer.from(sample.data.buffer, sample.data.byteOffset, sample.data.byteLength);
    pending.resolve(sample);
    pending = undefined;
  });
  worker.on('error', fail);
  worker.on('exit', () => fail(new Error('桌面采样已停止。')));
  return {
    read() {
      if (failure) throw failure;
      if (!pending) {
        worker.postMessage('sample');
        pending = Promise.withResolvers();
      }
      return pending.promise;
    },
    close() {
      fail(new Error('桌面采样已停止。'));
      void worker.terminate();
    },
  };
}

export function sameBounds(a, b) {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

export function sameSurface(a, b) {
  return a.foreground === b.foreground && a.width === b.width && a.height === b.height &&
    sameBounds(a.bounds, b.bounds) && sameBounds(a.desktopBounds ?? a.bounds, b.desktopBounds ?? b.bounds);
}

export const targetRadius = { x: 56, y: 28 };

export function colorDelta(a, b, offset) {
  return Math.abs(a.data[offset] - b.data[offset]) +
    Math.abs(a.data[offset + 1] - b.data[offset + 1]) +
    Math.abs(a.data[offset + 2] - b.data[offset + 2]);
}

// Evidence for the planner only. A hover can change the target, and opening
// a panel can leave it unchanged. Neither observation establishes success.
export function actionChanges(before, after, point) {
  const changes = {
    surfaceChanged: !sameSurface(before, after),
    focusChanged: before.focus !== after.focus,
    caretChanged: before.caret !== after.caret,
  };
  if (changes.surfaceChanged) return changes;
  if (point) changes.localChanged = !stableLanding(before, after, point, undefined, targetRadius);
  const dx = Math.max(1, Math.floor(before.width / 96));
  const dy = Math.max(1, Math.floor(before.height / 64));
  changes.remoteChanged = false;
  let firstX;
  for (let y = Math.floor(dy / 2); y < before.height; y += dy) {
    for (let x = Math.floor(dx / 2); x < before.width; x += dx) {
      if (point && Math.abs(x - point.x) <= targetRadius.x && Math.abs(y - point.y) <= targetRadius.y) continue;
      if (colorDelta(before, after, 4 * (y * before.width + x)) < 90) continue;
      firstX ??= x;
      if (Math.abs(x - firstX) > 3) {
        changes.remoteChanged = true;
        return changes;
      }
    }
  }
  return changes;
}

// While a model is thinking, look for a *settled* replacement of the last
// target or a new contiguous panel. Comparing consecutive samples excludes
// transient paints. The final per-action checks still use live full pixels.
export function changedDuringPlanning(before, previous, current, point) {
  if (!previous) return;
  const { width, height } = before;
  function replaced(x, y) {
    const index = (y * width + x) * 4;
    return colorDelta(before, current, index) >= 90 && colorDelta(previous, current, index) < 18;
  }
  if (point && stableLanding(previous, current, point)) {
    let firstX;
    for (let y = Math.max(0, point.y - targetRadius.y); y <= Math.min(height - 1, point.y + targetRadius.y); y++) {
      for (let x = Math.max(0, point.x - targetRadius.x); x <= Math.min(width - 1, point.x + targetRadius.x); x++) {
        if (!replaced(x, y)) continue;
        firstX ??= x;
        if (Math.abs(x - firstX) > 3) return 'target';
      }
    }
  }
  // Avoid peripheral status strips and sparse text changes. A compact grid
  // detects an obscuring layer even when the UIA tree has stayed the same.
  const dx = Math.max(1, Math.ceil(width / 96));
  const dy = Math.max(1, Math.ceil(height / 64));
  const streak = new Uint8Array(96);
  for (let y = Math.floor(height / 8); y < height * 7 / 8; y += dy) {
    let run = 0;
    for (let x = Math.floor(width / 8), col = 0; x < width * 7 / 8; x += dx, col++) {
      streak[col] = replaced(x, y) ? streak[col] + 1 : 0;
      run = streak[col] >= 4 ? run + 1 : 0;
      if (run >= 4) return 'overlay';
    }
  }
}

// A nearby clock or unrelated video may change. Only compare pixels at the
// actual landing point and its label, allowing small rendering differences.
export function stableLanding(a, b, point, hover, radius = { x: 28, y: 14 }) {
  if (!sameSurface(a, b)) return false;
  const { x, y } = point;
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= a.width || y >= a.height) return false;
  if (a.data === b.data) return true;
  let changed = 0;
  for (let row = Math.max(0, y - radius.y); row <= Math.min(a.height - 1, y + radius.y); row++) {
    for (let col = Math.max(0, x - radius.x); col <= Math.min(a.width - 1, x + radius.x); col++) {
      const index = (row * a.width + col) * 4;
      if (hover && Math.abs(row - hover.start.y) <= 4 && Math.abs(col - hover.start.x) <= 4) {
        if (hover.preview.data.readUInt32LE(index) !== b.data.readUInt32LE(index)) return false;
        continue;
      }
      if (Math.abs(a.data[index] - b.data[index]) < 6 &&
          Math.abs(a.data[index + 1] - b.data[index + 1]) < 6 &&
          Math.abs(a.data[index + 2] - b.data[index + 2]) < 6) continue;
      changed++;
      if (hover || changed > 6 || (Math.abs(row - y) <= 4 && Math.abs(col - x) <= 4)) return false;
    }
  }
  return true;
}

// For answers about the visible screen, don't accept an old document after a
// page update. Tolerate a blinking insertion caret and small status indicators
// in the desktop corners outside the foreground window.
export function sameVisibleContent(before, after, native) {
  if (!sameSurface(before, after) || before.caret !== after.caret) return false;
  if (before.data.equals(after.data)) return true;
  const { width, height, bounds } = before;
  const corners = new Map();
  let left = width, top = height, right = -1, bottom = -1;
  for (let i = 0; i < before.data.length; i += 4) {
    if (before.data.readUInt32LE(i) === after.data.readUInt32LE(i)) continue;
    const x = (i / 4) % width;
    const y = Math.floor(i / 4 / width);
    if (Math.min(x, width - x) < Math.min(width / 12, 180) &&
        Math.min(y, height - y) < Math.min(height / 16, 86)) {
      const area = Math.floor(x / 32) + '/' + Math.floor(y / 16);
      if (!corners.has(area)) corners.set(area, native.target(bounds.x + x, bounds.y + y));
      if (corners.get(area) !== before.foreground && corners.size <= 16) continue;
    }
    left = Math.min(left, x);
    right = Math.max(right, x);
    top = Math.min(top, y);
    bottom = Math.max(bottom, y);
    if (right - left > 3 || bottom - top > 96) return false;
  }
  return right < 0 || bottom - top >= 7;
}

function unit(value) {
  return Number.isInteger(value) && value >= 0 && value <= 999;
}

// The model sees the entire encoded rectangle. Map the two axes independently,
// including the last pixel at 999 even on a high-DPI or left-hand monitor.
export function physicalPoint({ bounds }, point, unitName = 'normalized') {
  if (unitName === 'pixel') {
    if (!Number.isInteger(point?.x) || !Number.isInteger(point?.y) ||
        point.x < 0 || point.x >= bounds.width || point.y < 0 || point.y >= bounds.height) return;
    return { x: bounds.x + point.x, y: bounds.y + point.y };
  }
  if (unitName !== 'normalized') return;
  if (!point || !unit(point.x) || !unit(point.y)) return;
  return {
    x: bounds.x + Math.round(point.x * (bounds.width - 1) / 999),
    y: bounds.y + Math.round(point.y * (bounds.height - 1) / 999),
  };
}

export function zoomBounds(frame, { x, y, width, height }) {
  if (!unit(x) || !unit(y) || !Number.isInteger(width) || !Number.isInteger(height) ||
      width < 1 || height < 1 || x + width > 1000 || y + height > 1000) return;
  const { bounds } = frame;
  const left = Math.floor(x * bounds.width / 1000);
  const top = Math.floor(y * bounds.height / 1000);
  return {
    x: bounds.x + left,
    y: bounds.y + top,
    width: Math.ceil((x + width) * bounds.width / 1000) - left,
    height: Math.ceil((y + height) * bounds.height / 1000) - top,
  };
}

export function cropFrame(frame, bounds) {
  if (!bounds) return frame;
  const { width, height } = bounds;
  const left = bounds.x - frame.bounds.x, top = bounds.y - frame.bounds.y;
  if (left < 0 || top < 0 || left + width > frame.width || top + height > frame.height) {
    throw new Error('屏幕范围已变化，请重新观察全屏。');
  }
  const stride = width * 4;
  const data = Buffer.allocUnsafe(stride * height);
  for (let row = 0; row < height; row++) {
    const offset = ((top + row) * frame.width + left) * 4;
    frame.data.copy(data, row * stride, offset, offset + stride);
  }
  return { ...frame, bounds, data, width, height, desktopBounds: frame.bounds };
}

// References are short-lived and local. Never keep an entire video in RAM.
// Identical consecutive frames share one pixel buffer without sharing IDs.
export function frameHistory() {
  const history = new Map();
  // A decision can use the full 45 seconds. Every dispatch rechecks the live surface
  // and its target independently of the retention deadline.
  const maxAge = 45_000;
  const maxBytes = 192 * 1024 * 1024;
  let size = 0, latest;

  function trim() {
    const before = performance.now() - maxAge;
    for (const [id, item] of history) {
      if (history.size <= 128 && (size <= maxBytes || history.size === 1) && item.frame.at >= before) break;
      history.delete(id);
      if (--item.pixels.references === 0) size -= item.frame.data.length;
    }
    if (!history.size) latest = undefined;
  }

  return {
    add(sample, origin, id = randomUUID()) {
      const frame = { ...sample, id };
      let pixels = latest?.pixels;
      if (pixels && latest.frame.data.equals(frame.data)) frame.data = latest.frame.data;
      else {
        size += frame.data.length;
        pixels = { references: 0 };
      }
      pixels.references++;
      latest = { frame, origin, pixels };
      history.set(frame.id, latest);
      trim();
      return frame;
    },
    get(id) {
      trim();
      return history.get(id);
    },
    clear() {
      history.clear();
      size = 0;
      latest = undefined;
    },
  };
}
