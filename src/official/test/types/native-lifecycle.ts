import type { NativeConversations, NativeLifecycleWorkers } from '../../typed/worker/native-lifecycle.js';

declare const native: NativeConversations;
declare const workers: NativeLifecycleWorkers;

native.prepare({ conversationId: 'session', workerId: 'worker', cwd: 'C:/workspace', direct: true });
native.readAloudMessage('session', 'message');
native.projectVoice.stop('session', 'task', new AbortController().signal);
native.disposeConversation('session');
native.close();
workers.listTasks('session', 'C:/workspace');
workers.readWorkerSession({ conversationId: 'session', workerId: 'worker', cwd: 'C:/workspace', metadataOnly: true });

// @ts-expect-error Native views require their complete Worker scope.
native.prepare({ conversationId: 'session' });
// @ts-expect-error Message IDs are strings.
native.readAloudMessage('session', 7);
// @ts-expect-error Native project voice commands require a signal.
native.projectVoice.stop('session', 'task', 'signal');
// @ts-expect-error Disposal requires the owning conversation ID.
native.disposeConversation(7);
// @ts-expect-error Worker task listing requires a conversation ID and working directory.
workers.listTasks(7, 'C:/workspace');
// @ts-expect-error Metadata-only reads are boolean flags.
workers.readWorkerSession({ conversationId: 'session', workerId: 'worker', cwd: 'C:/workspace', metadataOnly: 'yes' });
