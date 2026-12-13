export function createChatInput(initial, pending, signal) {
  const queue = [...pending];
  const outstanding = new Set([initial, ...pending].filter(Boolean).map(input => input.id));
  let wake;
  let open = true;

  function close() {
    open = false;
    wake?.();
  }

  return {
    get open() { return open && !signal.aborted; },
    push(input) {
      outstanding.add(input.id);
      queue.push(input);
      wake?.();
    },
    settle(ids) {
      for (const id of ids) outstanding.delete(id);
      if (!outstanding.size) close();
    },
    close,
    async *[Symbol.asyncIterator]() {
      signal.addEventListener('abort', close, { once: true });
      try {
        while (open && !signal.aborted) {
          if (queue.length) {
            const { id, text, replyGuidance } = queue.shift();
            yield { id, text, ...(replyGuidance && { replyGuidance }) };
          } else {
            const ready = Promise.withResolvers();
            wake = ready.resolve;
            await ready.promise;
            wake = undefined;
          }
        }
      } finally {
        signal.removeEventListener('abort', close);
      }
    },
  };
}
