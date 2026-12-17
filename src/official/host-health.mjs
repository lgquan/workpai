const probeInterval = 15_000;

// IPC disconnect can precede process exit. Only a confirmed close releases
// the previous host's ownership of its data directory.
export function superviseHost({ start, canRestart, onChange, onRestart }) {
  let active;
  let usedRestart = false;
  let closing;
  let state = 'connected';

  function publish(next) {
    if (closing || state === 'disconnected' || state === next) return;
    state = next;
    onChange(next);
  }

  function launch() {
    let disconnected = false;
    const bridge = start(next => {
      if (closing || disconnected || bridge !== active) return;
      if (next !== 'disconnected') return publish(next);
      disconnected = true;
      if (usedRestart || !canRestart()) return publish('disconnected');
      usedRestart = true;
      publish('recovering');
      void recover(bridge).catch(() => publish('disconnected'));
    });
    return bridge;
  }

  async function recover(previous) {
    let timer;
    const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(false), 30_000).unref(); });
    const exited = await Promise.race([previous.closed.then(() => true), timeout]);
    clearTimeout(timer);
    if (closing) return;
    if (!exited || !canRestart()) return publish('disconnected');
    active = launch();
    // The original requests have already failed. A new connection generation
    // will resubscribe to views without replaying mutations or reloading drafts.
    // An IPC pong only proves the event loop is alive, including during a
    // stalled initialization. Leave the candidate alone and signal the wait.
    const warning = setTimeout(() => publish('unresponsive'), 60_000).unref();
    try { await active.boot(); }
    finally { clearTimeout(warning); }
    if (closing || state === 'disconnected') return;
    publish('connected');
    onRestart();
  }

  active = launch();
  return {
    boot: () => active.boot(),
    fetch: request => active.fetch(request),
    openStream: (...args) => active.openStream(...args),
    close() {
      closing ??= Promise.resolve().then(() => active.close());
      return closing;
    },
  };
}

// This runs in Electron, independently of the Harness event loop. A missing
// reply identifies an unresponsive host, never permission to terminate it.
export function watchHost({ probe, onChange, powerMonitor }) {
  let state = 'connected';
  let sequence = 0;
  let pending;
  let suspended = false;
  let lastCheck = Date.now();
  let stopped = false;

  function publish(next) {
    if (state === next) return;
    state = next;
    onChange(next);
  }

  function check() {
    if (stopped || suspended) return;
    const now = Date.now();
    const elapsed = now - lastCheck;
    lastCheck = now;
    // Also cover sleep without a power event and wall-clock changes.
    if (elapsed < 0 || elapsed > 3 * probeInterval) pending = undefined;
    if (pending) {
      if (now - pending.sentAt >= 3 * probeInterval) publish('unresponsive');
      return;
    }
    pending = { id: ++sequence, sentAt: now };
    try { probe(pending.id); }
    catch { disconnect(); }
  }

  function suspend() {
    suspended = true;
    pending = undefined;
  }

  function resume() {
    suspended = false;
    pending = undefined;
    check();
  }

  const timer = setInterval(check, probeInterval).unref();
  powerMonitor?.on('suspend', suspend);
  powerMonitor?.on('resume', resume);

  function close() {
    stopped = true;
    pending = undefined;
    clearInterval(timer);
    powerMonitor?.off('suspend', suspend);
    powerMonitor?.off('resume', resume);
  }

  function disconnect() {
    if (stopped) return;
    close();
    publish('disconnected');
  }

  return {
    close, disconnect,
    acknowledge(id) {
      if (!pending || pending.id !== id) return;
      pending = undefined;
      publish('connected');
    },
  };
}
