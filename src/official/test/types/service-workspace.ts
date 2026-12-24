import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment';
import type { WorkerImage } from '../../typed/worker/claude-inputs.js';
import { createWorkerWorkspace, pruneKnowledgeGrants, type WorkerWorkspaceDependencies } from '../../typed/worker/service-workspace.js';

declare const dependencies: WorkerWorkspaceDependencies;
declare const images: readonly ImageAttachmentRef[];
const worker = createWorkerWorkspace(dependencies);
const signal = new AbortController().signal;
const cwd = 'D:/workspace';
void worker.bindBrowser('session', { id: 'message' }, signal);
void worker.usableWorkspace(cwd);
void worker.validateWorkspace({ path: cwd });
void worker.projectWorkerWorkspace(cwd);
void worker.taskRoute({ model: null });
const blocks: Promise<WorkerImage[]> = worker.taskImages(images, { acceptsImages: true }, signal);
void blocks;
const sessions = worker.workspaceMethods.legacyConversationIds();
void worker.workspaceMethods.stopLegacyWork(sessions);
void worker.workspaceMethods.retireLegacyWork(sessions);
void worker.workspaceMethods.knowledgeProjects('library');
void worker.workspaceMethods.updateKnowledgeProjects('library', ['project']);
pruneKnowledgeGrants(dependencies.getState(), id => id === 'library', dependencies.workspaceRegistry);

// @ts-expect-error a browser capture must bind to an input ID
void worker.bindBrowser('session', { manualCompact: true });
// @ts-expect-error image input requires stored attachment references
void worker.taskImages(['file.png'], { acceptsImages: true }, signal);
// @ts-expect-error a task route needs a saved model binding, including its protocol
void worker.taskRoute({ model: { model: 'known', provider: 'local' } });
// @ts-expect-error legacy cleanup requires a set of conversation IDs
void worker.workspaceMethods.retireLegacyWork(['session']);
// @ts-expect-error the knowledge filter must return a decision
pruneKnowledgeGrants(dependencies.getState(), id => id, dependencies.workspaceRegistry);
