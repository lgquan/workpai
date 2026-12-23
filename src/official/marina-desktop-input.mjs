import { setTimeout as wait } from 'node:timers/promises';

// Raw input is delivered only while the desktop session owns this hidden
// window. A keyboard activity header is sufficient. Never read key data.
const wmInput = 0xff;
const deviceBytes = 16;
const headerBytes = 24;
const mouseBytes = headerBytes + 24; // RAWINPUTHEADER and RAWMOUSE on x64

export function desktopInputSource(user) {
  const registered = user.func('uint32_t __stdcall GetRegisteredRawInputDevices(void *, _Inout_ uint32_t *, uint32_t)');
  const register = user.func('int __stdcall RegisterRawInputDevices(const void *, uint32_t, uint32_t)');
  const create = user.func('uintptr_t __stdcall CreateWindowExW(uint32_t, const char16_t *, const char16_t *, uint32_t, int, int, int, int, intptr_t, uintptr_t, uintptr_t, void *)');
  const destroy = user.func('int __stdcall DestroyWindow(uintptr_t)');
  const peek = user.func('int __stdcall PeekMessageW(void *, uintptr_t, uint32_t, uint32_t, uint32_t)');
  const extraInfo = user.func('intptr_t __stdcall GetMessageExtraInfo(void)');
  const release = user.func('intptr_t __stdcall DefWindowProcW(uintptr_t, uint32_t, uintptr_t, intptr_t)');
  const read = user.func('uint32_t __stdcall GetRawInputData(uintptr_t, uint32_t, void *, _Inout_ uint32_t *, uint32_t)');

  return tag => {
    // Registration is per process. Never take an existing consumer's device.
    const count = [0];
    if (registered(null, count, deviceBytes) !== 0 || count[0]) return;
    const hwnd = create(0, 'STATIC', '', 0, 0, 0, 0, 0, -3, 0, 0, null); // HWND_MESSAGE
    if (!hwnd) return;
    function subscribe(flags, target) {
      const devices = Buffer.alloc(2 * deviceBytes);
      for (const [offset, usage] of [[0, 2], [deviceBytes, 6]]) {
        devices.writeUInt16LE(1, offset); // HID generic desktop
        devices.writeUInt16LE(usage, offset + 2);
        devices.writeUInt32LE(flags, offset + 4);
        devices.writeBigUInt64LE(BigInt(target), offset + 8);
      }
      return register(devices, 2, deviceBytes);
    }
    if (!subscribe(0x100, hwnd)) { // RIDEV_INPUTSINK
      destroy(hwnd);
      return;
    }
    const message = Buffer.alloc(48); // MSG
    const input = Buffer.alloc(mouseBytes);
    const size = [0];
    return {
      close() {
        subscribe(1, 0); // RIDEV_REMOVE
        destroy(hwnd);
      },
      poll() {
        let moved = false;
        let keyboard = false;
        let buttons = false;
        let packets = 0;
        while (peek(message, hwnd, wmInput, wmInput, 1)) {
          if (message.readUInt32LE(8) !== wmInput) return { unknown: true };
          const handle = message.readBigUInt64LE(24);
          try {
            // Return control to the host even if the input queue is flooded.
            if (++packets > 1024) return { unknown: true };
            size[0] = headerBytes;
            if (read(handle, 0x10000005, input, size, headerBytes) !== headerBytes) return { unknown: true }; // RID_HEADER
            const type = input.readUInt32LE();
            if (type === 1) {
              // SendInput can also emit WM_INPUT for a virtual key. Require
              // both an absent device and this session's exact message tag.
              // Any physical or unrecognised event still takes control.
              if (input.readBigUInt64LE(8) === 0n && extraInfo() === tag) continue;
              keyboard = true;
              continue;
            }
            size[0] = mouseBytes;
            if (type !== 0 || read(handle, 0x10000003, input, size, headerBytes) !== mouseBytes) {
              return { unknown: true };
            }
            if (input.readUInt32LE(44) === tag) continue;
            // Includes button up/down, vertical and horizontal wheel events.
            if (input.readUInt16LE(28)) buttons = true;
            if (input.readInt32LE(36) || input.readInt32LE(40)) moved = true;
          } finally {
            release(hwnd, wmInput, message.readBigUInt64LE(16), handle);
          }
        }
        return { moved, keyboard, buttons };
      },
    };
  };
}

// Travel consists solely of moves. The caller verifies the destination again
// after landing and before sending a separate button or wheel batch.
export async function glidePointer(start, landing, signal, move, avoid) {
  const dx = landing.x - start.x, dy = landing.y - start.y;
  // Entering a control can change its style or open a menu. Finish travel
  // outside its visible fill, then let the host enter and check the target.
  const travel = avoid ? 1 - 1 / Math.max(1, Math.abs(dx) / avoid.x, Math.abs(dy) / avoid.y) : 1;
  const distance = Math.hypot(dx, dy) * travel;
  if (distance < 6) return;
  const fraction = Math.min(1, distance / 1200);
  const duration = 73 + 113 * Math.sqrt(fraction);
  const began = performance.now();
  let previous = start;
  // Use elapsed time so a busy desktop skips missed samples instead of
  // queuing them. Even a long move leaves the event loop free for takeover.
  for (;;) {
    const remaining = duration - (performance.now() - began);
    if (remaining <= 0) return;
    await wait(Math.min(14, Math.ceil(remaining)), undefined, { signal });
    signal.throwIfAborted();
    const t = (performance.now() - began) / duration;
    if (t >= 1) return;
    const progress = travel * t * t * (3 - 2 * t);
    const x = Math.round(start.x + dx * progress);
    const y = Math.round(start.y + dy * progress);
    if (x === landing.x && y === landing.y) return;
    if (x === previous.x && y === previous.y) continue;
    previous = { x, y };
    move({ kind: 'move', x, y, landing });
  }
}

// Keep every user-visible bend. Interpolate longer segments by elapsed time
// so a stalled process never replays an old sequence of queued mouse moves.
export async function traceDrag(points, signal, move) {
  const lengths = points.slice(1).map(({ x, y }, i) => Math.hypot(x - points[i].x, y - points[i].y));
  const total = lengths.reduce((sum, length) => sum + length, 0);
  if (!total) throw new Error('拖动路径没有位移。');
  const duration = Math.min(2400, 100 + total * 0.5);
  for (const [index, length] of lengths.entries()) {
    if (!length) continue;
    const from = points[index], to = points[index + 1];
    const interval = Math.max(8, duration * length / total);
    const start = performance.now();
    let progress = 0;
    do {
      await wait(Math.min(12, Math.ceil(interval * (1 - progress))), undefined, { signal });
      signal?.throwIfAborted();
      progress = Math.min(1, (performance.now() - start) / interval);
      move({
        kind: 'move',
        x: Math.round(from.x + (to.x - from.x) * progress),
        y: Math.round(from.y + (to.y - from.y) * progress),
        landing: to,
      });
    } while (progress < 1);
  }
}

// The native watch polls this guard even when no action is running. Yielding
// keeps that watch alive so Esc, lock and an explicit pause still take priority.
const inputQuietMs = 1000;
const pointerQuietMs = 160;

export function desktopInputGuard({ point, tick, onYield, onPointer }) {
  let injected;
  let earlyMotion = false;
  let yielding;
  let resumeAt = 0;
  let pointerFreeAt = 0;

  function yieldToUser(reason) {
    // A standalone driver without a scheduler cannot cancel a stale proposal.
    if (!onYield) return 'activity';
    resumeAt = performance.now() + inputQuietMs;
    if (yielding === reason) return;
    yielding = reason;
    onYield(true, reason);
  }

  return {
    get yielding() { return Boolean(yielding); },
    get moving() { return performance.now() < pointerFreeAt; },
    sent(action, time, applied) {
      injected = time;
      earlyMotion = false;
      if (action.kind === 'type' || action.kind === 'key' || action.kind === 'hotkey') {
        if (applied !== undefined) tick = applied;
        return;
      }
      point = { x: action.x, y: action.y };
      const kind = action.kind === 'move' || action.kind === 'scroll' ? action.kind : 'click';
      if (!yielding) onPointer?.({ kind, ...point, ...(action.landing && { landing: action.landing }) });
    },
    observe({ position, activity, input, movementTime }) {
      if (activity.escape) return 'escape';
      if (input.unknown) return 'activity';
      const moved = point.x !== position.x || point.y !== position.y;
      // sent() already recorded the exact physical destination. An
      // independent move only matters when we need the real cursor next.
      if (moved || input.moved) pointerFreeAt = performance.now() + pointerQuietMs;
      const changed = activity.tick !== tick && activity.tick !== injected;
      tick = activity.tick;
      // Remote desktops can coalesce moves, omit raw packets or report the
      // same location at a screen edge. A stationary, unexplained tick still
      // needs corroboration from Windows' mouse history.
      const unexplained = changed && !input.moved && !moved && !earlyMotion && !movementTime(position, tick);
      // GetLastInputInfo is sampled before the cursor and raw packets. A
      // single move can therefore update its timestamp on the next poll.
      earlyMotion = !changed && input.moved && moved;
      point = position;
      // The poll can land between our own down/up messages in SendInput.
      if (activity.modifier) return yieldToUser('shortcut');
      if (input.buttons || input.keyboard || activity.switching || unexplained ||
          (activity.clicking && activity.tick !== injected) || yielding === 'shortcut') {
        return yieldToUser('activity');
      }
      if (yielding && performance.now() >= resumeAt) {
        yielding = undefined;
        onYield(false, 'activity');
      }
    },
  };
}
