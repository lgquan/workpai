export type ChangesRange = 'all' | 'uncommitted';
export type ChangesSummary = { available: false } | {
  available: true; revision: string; branch: string; repository: string; directory: string;
  range: ChangesRange; upstream?: string;
  detached: boolean; scoped: boolean; staged: boolean; partial: boolean;
  fileCount: number; additions: number; deletions: number;
};
interface Snapshot { range: ChangesRange; loading: boolean; summary?: ChangesSummary; error?: string; paused?: boolean }
type Listener = () => void;
export interface ChangesStore {
  observe(id: string): { getSnapshot(): Snapshot; subscribe(fn: Listener): () => void; setRange(range: ChangesRange): void };
  refresh(id: string): void;
}
interface EventSource {
  subscribe(fn: Listener): () => void;
  getSnapshot(): { change: { kind: string; entries?: readonly { type: string; event?: { type: string } }[] } };
}

// One channel per registered main conversation. The tab can outlive its panel or
// even the current Worker binding, so a subscription alone cannot start Git.
export function createChangesStore(doc: Document, win: Window, read: typeof fetch = fetch) {
  const sources = new Map<string, ReturnType<typeof channel>>();
  // Keep the user's choice across remounts, never the contents of a checkout.
  const uncommittedOnly = new Set<string>();
  let active: { id: string; events: EventSource } | undefined;

  function channel(id: string) {
    const listeners = new Set<Listener>();
    let state: Snapshot = { range: uncommittedOnly.has(id) ? 'uncommitted' : 'all', loading: false };
    let stop: (() => void) | undefined;
    let manual: ((range?: ChangesRange) => void) | undefined;
    const publish = (next: Snapshot) => {
      state = next;
      for (const fn of listeners) fn();
    };
    function start(events: EventSource) {
      let controller: AbortController | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let dirty = false;
      let focused = doc.hasFocus();
      let failures = 0;
      const visible = () => focused && !doc.hidden;
      function cancel() {
        clearTimeout(timer);
        timer = undefined;
        controller?.abort();
        controller = undefined;
        dirty = false;
      }
      function schedule(ms: number) {
        clearTimeout(timer);
        if (visible()) timer = setTimeout(scan, ms);
      }
      function scan(range = state.range) {
        const switching = range !== state.range;
        if (switching) {
          cancel();
          failures = 0;
          if (!visible()) return publish({ range, loading: false, paused: true });
        }
        if (!visible()) return;
        clearTimeout(timer);
        timer = undefined;
        if (controller) { dirty = true; return; }
        controller = new AbortController();
        const { signal } = controller;
        publish({ ...(switching ? { range } : state), loading: true, paused: false });
        const params = new URLSearchParams({ sessionId: id, range });
        void read('/api/workspace/changes/summary?' + params, {
          signal, cache: 'no-store',
        }).then(async response => {
          if (!response.ok) throw new Error(String(response.status));
          const summary = await response.json() as ChangesSummary;
          if (!signal.aborted) {
            if (summary.available && summary.range !== range) throw new Error('Mismatched change range');
            failures = 0;
            publish({ range, loading: false, summary });
          }
        }).catch(() => {
          if (signal.aborted) return;
          failures++;
          publish({ range, loading: false, error: 'unavailable' });
        }).finally(() => {
          if (signal.aborted) return;
          controller = undefined;
          if (dirty && !failures) { dirty = false; scan(); }
          else {
            dirty = false;
            // A tool may have finished just before this response. Preserve its pending debounce.
            if (failures || timer === undefined) schedule(Math.min(60_000, 10_000 * (1 + failures)));
          }
        });
      }
      const unwatch = events.subscribe(() => {
        if (!visible() || failures) return;
        // Never materialize the full event window. A text delta, token counter
        // or progress tick is not a reason to run another Git process.
        const { change } = events.getSnapshot();
        if (change.kind === 'append' && change.entries?.some(row => row.type === 'event'
            && (row.event?.type === 'tool/result' || row.event?.type === 'turn/end'))) schedule(300);
      });
      const resume = () => {
        if (focused && controller) return;
        focused = true;
        scan();
      };
      const blur = () => {
        focused = false;
        cancel();
        if (!state.paused) publish({ ...state, loading: false, paused: true });
      };
      const visibility = () => {
        if (doc.hidden) blur();
        else if (doc.hasFocus()) resume();
      };
      doc.addEventListener('visibilitychange', visibility);
      win.addEventListener('focus', resume);
      win.addEventListener('blur', blur);
      manual = scan;
      scan();
      return () => {
        manual = undefined;
        unwatch();
        win.removeEventListener('focus', resume);
        win.removeEventListener('blur', blur);
        doc.removeEventListener('visibilitychange', visibility);
        cancel();
        publish({ range: state.range, loading: false });
      };
    }
    function sync() {
      if (listeners.size && active?.id === id) stop ??= start(active.events);
      else {
        const previous = stop;
        stop = undefined;
        previous?.();
        if (!listeners.size && active?.id !== id && sources.get(id) === source) sources.delete(id);
      }
    }
    const source = {
      sync, refresh: () => manual?.(), getSnapshot: () => state,
      setRange(range: ChangesRange) {
        if (!manual || range === state.range) return;
        if (range === 'uncommitted') uncommittedOnly.add(id);
        else uncommittedOnly.delete(id);
        manual(range);
      },
      subscribe(fn: Listener) {
        listeners.add(fn);
        sources.set(id, source);
        sync();
        return () => { listeners.delete(fn); sync(); };
      },
    };
    return source;
  }
  return {
    observe(id: string) {
      let source = sources.get(id);
      if (!source) sources.set(id, source = channel(id));
      return source;
    },
    refresh(id: string) { sources.get(id)?.refresh(); },
    activate(id: string, events: EventSource) {
      const previous = active;
      active = undefined;
      if (previous) sources.get(previous.id)?.sync();
      const session = { id, events };
      active = session;
      sources.get(id)?.sync();
      return () => {
        if (active !== session) return;
        active = undefined;
        sources.get(id)?.sync();
      };
    },
  };
}
