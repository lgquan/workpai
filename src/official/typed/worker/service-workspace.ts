import { realpath, stat } from 'node:fs/promises';
import { basename, isAbsolute, relative } from 'node:path';
import type { AttachmentStore, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment';
import type { ProjectPermissions } from './access.js';
import type { WorkerImage } from './claude-inputs.js';
import { WorkerError } from './errors.js';
import type { createWorkerModels, ResolvedWorkerModel, WorkerModelBinding } from './models.js';
import { inside } from './service-values.js';
import { pendingStatuses, projectWorkerId, unsharedSessionIds, type WorkerSessionRecord } from './worker-session.js';

const maxWorkerImageBytes = 6 * 1024 * 1024;
const legacyCredentialRef = 'DSH_EXPERT_ANTHROPIC_API_KEY';

type LegacyRoute = { protocol: 'anthropic-messages'; apiKey: string; acceptsImages?: undefined };
type BrowserTarget = { lease: string; origin: string };
type Project = { id: string; path: string; title: string; sessionIds?: readonly string[] };
type WorkspaceRegistry = { list(): readonly Project[]; get(id: string): { id: string } | undefined };
type KnowledgeGrants = { projectKnowledge?: Record<string, string[]> };
type Conversation = { conversationId: string };
type LegacyTask = WorkerSessionRecord & Conversation;
type State = KnowledgeGrants & ProjectPermissions & {
  tasks: { select(scope?: { conversationId: string }): LegacyTask[] };
  workers: { id: string }[];
  members: Conversation[];
  reports: Conversation[];
  overrides: { workerId: string }[];
  workerGroups?: { id: string }[];
  projectExecutions?: Conversation[];
  projectDrafts?: Conversation[];
  projectSkills?: Record<string, string[]>;
  projectPlans?: Record<string, { id: string; workspace: string }>;
};
type Draft = State & { tasks: { remove(id: string): void } };

export interface WorkerWorkspaceDependencies {
  getState(): State;
  workspaceRegistry: WorkspaceRegistry;
  dataDirectory: string;
  configDir: string;
  controlBrowser?(request: { operation: 'capture'; sessionId: string }, signal: AbortSignal): Promise<BrowserTarget | undefined>;
  browserTargets: Map<string, BrowserTarget>;
  models: Pick<ReturnType<typeof createWorkerModels>, 'resolve'>;
  credentials: { resolve(ref: string): Promise<{ value?: string } | undefined> };
  attachments: Pick<AttachmentStore, 'readImageRequest'>;
  knowledge: { detail(id: string): unknown; list(): readonly { id: string; name: string }[] };
  transaction<T>(change: (draft: Draft) => T | Promise<T>, committed?: (value: T) => void): Promise<T>;
  finishInputs(task: LegacyTask): void;
  store: { discardBackup(): Promise<void> };
  deleteHistory(configDir: string, sessionIds: Set<string>): Promise<void>;
  stopRevokedAccess(): void;
  startDrain(): void;
}

export function pruneKnowledgeGrants(draft: KnowledgeGrants, keepLibrary: (id: string) => boolean,
  workspaceRegistry: Pick<WorkspaceRegistry, 'list'>) {
  if (!draft.projectKnowledge) return;
  const registered = new Set(workspaceRegistry.list().map(project => project.id));
  for (const [libraryId, ids] of Object.entries(draft.projectKnowledge)) {
    const retained = keepLibrary(libraryId) ? ids.filter(id => registered.has(id)) : [];
    if (retained.length) draft.projectKnowledge[libraryId] = retained;
    else delete draft.projectKnowledge[libraryId];
  }
}

export function createWorkerWorkspace(deps: WorkerWorkspaceDependencies) {
  const {
    getState, workspaceRegistry, dataDirectory, configDir, controlBrowser, browserTargets,
    models, credentials, attachments, knowledge, transaction, finishInputs, store, deleteHistory,
    stopRevokedAccess, startDrain,
  } = deps;

  async function bindBrowser(conversationId: string, input: { id: string; manualCompact?: boolean }, signal?: AbortSignal) {
    if (!controlBrowser || input.manualCompact) return;
    const lifetime = AbortSignal.any([signal, AbortSignal.timeout(850)].filter(value => value !== undefined));
    const target = await controlBrowser({ operation: 'capture', sessionId: conversationId }, lifetime).catch(() => undefined);
    if (target) {
      browserTargets.set(input.id, target);
      if (browserTargets.size > 256) {
        const oldest = browserTargets.keys().next();
        if (!oldest.done) browserTargets.delete(oldest.value);
      }
    }
  }

  function workspaces() {
    return workspaceRegistry.list().map(({ id, path, title }) => ({ id, path, name: title }));
  }

  function registeredWorkspace(path?: string) {
    return typeof path === 'string' && isAbsolute(path)
      ? workspaces().find(item => relative(item.path, path) === '') : undefined;
  }

  function projectKnowledgeIds(workspaceId: string) {
    return Object.entries(getState().projectKnowledge ?? {}).filter(([, projects]) => projects.includes(workspaceId))
      .map(([libraryId]) => libraryId);
  }

  function projectWorkerWorkspace(cwd?: string) {
    const workspace = registeredWorkspace(cwd);
    return workspace && !inside(dataDirectory, workspace.path) && !inside(workspace.path, dataDirectory) ? workspace : undefined;
  }

  async function usableWorkspace(path: string) {
    const registered = registeredWorkspace(path);
    if (!registered) {
      throw new WorkerError('请打开已添加的工作区中的项目会话。');
    }
    return validateWorkspace(registered);
  }

  async function validateWorkspace(registered: { path: string }) {
    const canonical = await realpath(registered.path).catch(() => '');
    const details = canonical ? await stat(canonical).catch(() => undefined) : undefined;
    if (!details?.isDirectory() || relative(registered.path, canonical) !== '') {
      throw new WorkerError('工作区已移动或无法访问。请重新添加该工作区。');
    }
    if (inside(dataDirectory, canonical) || inside(canonical, dataDirectory)) {
      throw new WorkerError('此工作区与应用数据目录重叠，请选择更具体的项目目录。');
    }
    return canonical;
  }

  async function taskRoute(task: { model?: WorkerModelBinding | null }): Promise<ResolvedWorkerModel | LegacyRoute> {
    if (task.model) return models.resolve(task.model);
    const credential = await credentials.resolve(legacyCredentialRef);
    const apiKey = credential?.value?.trim();
    if (!apiKey) throw new WorkerError('旧任务的 API 密钥已不可用，请从模型页选择模型后新建任务。');
    return { protocol: 'anthropic-messages', apiKey };
  }

  async function taskImages(refs: readonly ImageAttachmentRef[] | undefined, route: { acceptsImages?: boolean }, signal: AbortSignal) {
    if (!refs?.length) return [];
    if (!route.acceptsImages) throw new WorkerError('当前模型未启用图片输入，请切换到支持图片的模型。');
    const maxBytes = Math.min(2 * 1024 * 1024, Math.floor(maxWorkerImageBytes / refs.length));
    // DSH checks both limits before projection. Older attachment adapters still read maxBytes.
    const target = { width: 2048, height: 2048, maxBytes, maxImageBytes: maxBytes, imageTargetBytes: maxBytes };
    const images: WorkerImage[] = [];
    let bytes = 0;
    for (const ref of refs) {
      const image = await attachments.readImageRequest(ref, target, signal).catch(() => {
        signal.throwIfAborted();
        throw new WorkerError('无法读取这张会话图片，请重新上传。');
      });
      bytes += image.data.byteLength;
      if (bytes > maxWorkerImageBytes) throw new WorkerError('图片总大小超过单次任务的上限，请分批发送。');
      images.push({ type: 'image', source: {
        type: 'base64', media_type: image.mediaType, data: Buffer.from(image.data).toString('base64'),
      } });
    }
    return images;
  }

  const workspaceMethods = {
    legacyConversationIds() {
      return new Set([
        ...getState().tasks.select().filter(task => task.workerId !== projectWorkerId).map(task => task.conversationId),
        ...getState().reports.map(report => report.conversationId),
        ...getState().members.map(member => member.conversationId),
        ...(getState().projectExecutions ?? []).map(project => project.conversationId),
        ...(getState().projectDrafts ?? []).map(project => project.conversationId),
      ].filter(id => typeof id === 'string'));
    },
    async stopLegacyWork(conversationIds: ReadonlySet<string>) {
      await transaction(draft => {
        for (const task of draft.tasks.select()) {
          if (!conversationIds.has(task.conversationId)) continue;
          if (pendingStatuses.has(task.status)) task.status = 'interrupted';
          finishInputs(task);
        }
        draft.reports = draft.reports.filter(report => !conversationIds.has(report.conversationId));
      });
    },
    async retireLegacyWork(conversationIds: ReadonlySet<string>) {
      await transaction(async draft => {
        const all = draft.tasks.select();
        const targets = all.filter(task => conversationIds.has(task.conversationId) || task.workerId !== projectWorkerId);
        const retained = all.filter(task => !targets.includes(task));
        if (targets.length) await store.discardBackup();
        await deleteHistory(configDir, unsharedSessionIds(targets, retained));
        for (const task of targets) draft.tasks.remove(task.id);
        draft.workers = [];
        draft.members = [];
        draft.reports = [];
        draft.overrides = draft.overrides.filter(override => override.workerId === projectWorkerId);
        for (const key of ['workerGroups', 'projectExecutions', 'projectDrafts'] as const) delete draft[key];
        for (const id of conversationIds) {
          if (draft.projectSkills) delete draft.projectSkills[id];
          if (draft.projectPlans) delete draft.projectPlans[id];
        }
      });
    },
    knowledgeProjects(libraryId: string) {
      knowledge.detail(libraryId);
      return workspaceRegistry.list().map(({ id, title, path }) => ({
        id, name: title || basename(path), selected: getState().projectKnowledge?.[libraryId]?.includes(id) ?? false,
      }));
    },
    projectKnowledgeLibraries(cwd: string) {
      const workspace = registeredWorkspace(cwd);
      if (!workspace) throw new WorkerError('当前项目已不可用。', 404);
      const ids = new Set(projectKnowledgeIds(workspace.id));
      return knowledge?.list().filter(library => ids.has(library.id)) ?? [];
    },
    updateKnowledgeProjects(libraryId: string, projectIds: unknown) {
      return transaction(draft => {
        knowledge.detail(libraryId);
        if (!Array.isArray(projectIds) || !projectIds.every((id: unknown): id is string =>
            typeof id === 'string' && Boolean(workspaceRegistry.get(id)))) {
          throw new WorkerError('所选项目已不可用。', 404);
        }
        const selected = [...new Set(projectIds)];
        draft.projectKnowledge = { ...draft.projectKnowledge, [libraryId]: selected };
        return { projectIds: selected };
      });
    },
    initializeProjectPermission(conversationId: string, reuseBlank = false) {
      return transaction(draft => {
        // Explicit New may reuse a blank ID. A retry or a restored conversation
        // must never replace the permission on a conversation with messages.
        if (Object.hasOwn(draft.conversationPermissions, conversationId)
            && (!reuseBlank || draft.tasks.select({ conversationId }).length)) return;
        draft.conversationPermissions[conversationId] = draft.lastProjectPermission;
      });
    },
    pruneProjectPermissions() {
      return transaction(draft => {
        const registered = new Set(workspaceRegistry.list().flatMap(workspace => workspace.sessionIds ?? []));
        for (const id of Object.keys(draft.conversationPermissions)) {
          if (!registered.has(id)) delete draft.conversationPermissions[id];
        }
      }, stopRevokedAccess);
    },
    pruneKnowledgeProjects(removedLibraryId: string) {
      return transaction(draft => pruneKnowledgeGrants(draft, id => id !== removedLibraryId, workspaceRegistry));
    },
    recoverFollowUps: startDrain,
  };

  return {
    bindBrowser, workspaces, registeredWorkspace, projectKnowledgeIds, projectWorkerWorkspace, usableWorkspace,
    validateWorkspace, taskRoute, taskImages, workspaceMethods,
  };
}
