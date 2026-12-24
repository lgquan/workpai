import type { PowerMonitor } from 'electron';

type WatchMedia = (onPlaying: () => void) => () => void;

const waitSeconds = 180;
const waitMs = waitSeconds * 1000;

// Only an opaque request id crosses the process boundary. All pending results
// share one media observer, but each has its own three-minute window.
export function createDesktopIdleWatch(
  power: PowerMonitor | undefined, report: (id: string, idle: boolean) => void, watchMedia: WatchMedia,
) {
  const waiting = new Map<string, { started: number; locked: boolean; reported?: boolean }>();
  let stopMedia: (() => void) | undefined;
  let timer: NodeJS.Timeout | undefined;
  let suspended = false;
  let closed = false;

  function cancel(id: string) {
    if (!waiting.delete(id) || waiting.size) return;
    clearTimeout(timer);
    timer = undefined;
    stopMedia?.();
    stopMedia = undefined;
  }

  function invalidate(id: string) {
    cancel(id);
    report(id, false);
  }

  function interrupt() {
    for (const id of waiting.keys()) invalidate(id);
  }

  function schedule() {
    if (timer) return;
    const first = waiting.values().next().value;
    if (!first) return;
    // Continue watching while the host reads the result and prepares WeChat.
    const delay = first.reported ? 250 : Math.min(5000, Math.max(1, first.started + waitMs - Date.now()));
    timer = setTimeout(check, delay).unref();
  }

  function check() {
    timer = undefined;
    if (!power) return;
    const now = Date.now();
    try {
      const state = power.getSystemIdleState(waitSeconds);
      const idle = power.getSystemIdleTime();
      for (const [id, entry] of waiting) {
        const elapsed = now - entry.started;
        // A lock that predates completion is sufficient even if input time
        // is unavailable on the lock screen. Unlock always ends the wait.
        const locked = entry.locked && state === 'locked';
        const stillIdle = Number.isFinite(idle) && idle >= Math.floor(elapsed / 1000);
        if (elapsed < 0 || elapsed > waitMs + 15_000 || (!locked && !stillIdle)
            || (elapsed >= waitMs && state !== 'locked' && state !== 'idle')) {
          invalidate(id);
        } else if (elapsed >= waitMs && !entry.reported) {
          entry.reported = true;
          report(id, true);
        }
      }
      schedule();
    } catch {
      interrupt();
    }
  }

  function start(id: string) {
    if (waiting.has(id)) return;
    if (closed || suspended || !power) return report(id, false);
    try {
      waiting.set(id, { started: Date.now(), locked: power.getSystemIdleState(waitSeconds) === 'locked' });
      stopMedia ??= watchMedia(interrupt);
      schedule();
    } catch {
      invalidate(id);
    }
  }

  function suspend() { suspended = true; interrupt(); }
  function resume() { suspended = false; interrupt(); }
  power?.on('suspend', suspend);
  power?.on('resume', resume);
  power?.on('unlock-screen', interrupt);

  return {
    start, cancel,
    close() {
      closed = true;
      for (const id of waiting.keys()) cancel(id);
      power?.off('suspend', suspend);
      power?.off('resume', resume);
      power?.off('unlock-screen', interrupt);
    },
  };
}
