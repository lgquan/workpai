export const annotationLifetime = 6000;
export const annotationShapes = ['point', 'circle', 'box', 'label', 'clear'];

// An annotation is a temporary reading of a specific view. It owns no input
// rights and must not keep the full view alive after the watcher is released.
export function createAnnotationLayer(emit) {
  let active;

  function clear() {
    if (!active) return;
    const previous = active;
    active = undefined;
    clearTimeout(previous.timer);
    previous.stop?.();
    emit({ type: 'desktop.pointer', kind: 'annotation', shape: 'clear' });
  }

  function show(desktop, frame, annotation, signal) {
    clear();
    if (signal.aborted || annotation.shape === 'clear') return;
    const target = {
      unit: 'pixel',
      x: annotation.x - frame.bounds.x,
      y: annotation.y - frame.bounds.y,
    };
    const entry = {};
    const expire = () => {
      if (active === entry) clear();
    };
    entry.stop = desktop.watch?.(frame.id, signal, expire, target);
    entry.timer = setTimeout(expire, annotationLifetime);
    entry.timer.unref?.();
    active = entry;
    emit({ type: 'desktop.pointer', ...annotation });
  }

  return { show, clear };
}
