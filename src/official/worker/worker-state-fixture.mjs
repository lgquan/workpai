import { workerDataDirectory } from '../data-directory.mjs';
import { openWorkerState } from './worker-state.mjs';

export async function inspectWorkerState(dataRoot, change) {
  const store = await openWorkerState(workerDataDirectory(dataRoot), () => {
    throw new Error('Expected an initialized Worker database');
  });
  try {
    const records = store.editTasks();
    const state = { ...store.settings, tasks: records.select() };
    if (change) {
      change(state);
      const { tasks, ...settings } = state;
      const retained = new Set(tasks.map(task => task.id));
      for (const task of records.select()) if (!retained.has(task.id)) records.remove(task.id);
      for (const task of tasks) records.put(task);
      store.commit(settings, records.changes());
    }
    return state;
  } finally {
    store.close();
  }
}
