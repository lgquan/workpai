import type { UUID } from 'node:crypto';

export interface ChatInputMessage {
  id: UUID;
  text: string;
  replyGuidance?: string;
}

export interface ChatInput extends AsyncIterable<ChatInputMessage> {
  readonly open: boolean;
  push(input: ChatInputMessage): void;
  settle(ids: Iterable<string>): void;
  close(): void;
}

export function createChatInput(
  initial: Pick<ChatInputMessage, 'id'> | undefined, pending: readonly ChatInputMessage[], signal: AbortSignal,
): ChatInput {
  const queue = [...pending];
  const outstanding = new Set<string>(pending.map(input => input.id));
  if (initial) outstanding.add(initial.id);
  let wake: (() => void) | undefined;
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
          const next = queue.shift();
          if (next) {
            const { id, text, replyGuidance } = next;
            yield { id, text, ...(replyGuidance && { replyGuidance }) };
          } else {
            const ready = Promise.withResolvers<void>();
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
