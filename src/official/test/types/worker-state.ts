import { openWorkerState, readLegacyWorkerState, type StoredTask, type TaskScope } from '../../typed/worker/worker-state.js';

const scope = { workerId: 'worker', conversationId: 'chat', workspace: 'project' } satisfies TaskScope;
const store = await openWorkerState('data', path => readLegacyWorkerState(path, []));
const latest: StoredTask | undefined = store.tasks.latest(scope);
const draft = store.editTasks();
const task = draft.get(latest?.id);
if (task) task.status = 'running';
draft.put({ ...scope, id: 'next', status: 'queued', extraField: { context: 42 } });
draft.remove('previous');
const filtered: StoredTask[] = draft.select({ ...scope, needsTitle: true, statuses: ['queued', 'running'] });
const changes = draft.changes();
store.stage(changes);
store.commit(store.settings, changes);
const first: number | undefined = store.usageHistory(0).at(0)?.position;
void [filtered, first];

// @ts-expect-error SQL row positions are numbers, not conversation IDs.
store.usageHistory('chat');
// @ts-expect-error A missing task must be handled before its fields can be read.
store.tasks.get('missing').id;
// @ts-expect-error Selecting a single session requires the workspace in addition to its two IDs.
store.tasks.latest({ conversationId: 'chat', workerId: 'worker' });
// @ts-expect-error A task query cannot filter by the status of a local service.
draft.select({ statuses: ['ready'] });
// @ts-expect-error The store cannot stage a task without an identity.
draft.put({ status: 'queued' });
// @ts-expect-error A row index is not an ID.
draft.remove(2);
// @ts-expect-error Changes must be serialized by the draft before committing.
store.commit(store.settings, new Map([['task', { task: { id: 'task' }, position: 1 }]]));
// @ts-expect-error Only the draft permits writing a task.
store.tasks.put({ id: 'new' });
// @ts-expect-error Legacy defaults must be a list of worker records.
void readLegacyWorkerState('state.json', ['worker']);
store.close();
