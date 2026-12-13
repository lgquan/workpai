import { addAbortListener } from 'node:events';
import { z } from 'zod';

export const workspaceWriteWaitEvent = 'plugin:workpai/workspace-write-wait';
export const workspaceWriteWaitProjection = {
  key: 'workPaiWorkspaceWriteWait', stateVersion: 1, stateSchema: z.boolean(), init: () => false,
  apply: (state, event) => event.type === workspaceWriteWaitEvent ? event.data.waiting === true : state,
  wire: { viewSchema: z.boolean(), view: state => state, summary: false },
};

export function createWorkspaceWrites() {
  const queues = new Map();
  return function reserve(directory, signal, onWait) {
    signal.throwIfAborted();
    const key = process.platform === 'win32' ? directory.toLowerCase() : directory;
    const queue = queues.get(key) ?? [];
    queues.set(key, queue);
    const slot = Promise.withResolvers();

    function remove() {
      const index = queue.indexOf(slot);
      if (index < 0) return;
      queue.splice(index, 1);
      if (!queue.length) queues.delete(key);
      else if (index === 0) queue[0].enter();
    }

    let listener;
    slot.enter = () => {
      listener?.[Symbol.dispose]();
      slot.resolve(remove);
    };
    queue.push(slot);
    if (queue.length === 1) slot.enter();
    else {
      listener = addAbortListener(signal, () => {
        remove();
        slot.reject(signal.reason);
      });
      onWait();
    }
    return slot.promise;
  };
}
