const updateInterval = 100;

// Each field owns one deadline. Read the latest accumulated text when it fires,
// even if no more fragments arrive. Empty updates don't delay the first text.
export function createStreamRefresh(publish: () => boolean) {
  let nextUpdate = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function cancel() {
    clearTimeout(timer);
    timer = undefined;
  }

  function refresh() {
    cancel();
    if (publish()) nextUpdate = performance.now() + updateInterval;
  }

  return {
    update() {
      const remaining = nextUpdate - performance.now();
      if (remaining <= 0) return refresh();
      if (timer) return;
      timer = setTimeout(refresh, Math.ceil(remaining));
      timer.unref?.();
    },
    flush() {
      if (timer) refresh();
    },
    cancel,
  };
}
