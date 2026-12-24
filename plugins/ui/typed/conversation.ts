import type { UiText } from './contracts.js';

type Listener = () => void;
interface ConversationData {
  workerQuestions?: Record<string, { id: string }[]>;
  workspace?: { id: string };
  projectWorkerId?: string;
  skills?: unknown[];
  tasks?: unknown[];
  models?: unknown[];
  [key: string]: unknown;
}
type Snapshot = {
  data: ConversationData;
  loaded: boolean;
  error: string;
  observedAt?: number;
};
interface ConversationStore {
  getSnapshot(): Snapshot;
  interactionAnchors(): Map<string, number>;
  anchorInteraction(id: string): () => void;
  questionDraft(id: string): { subscribe(listener: Listener): () => void; getSnapshot(): unknown; replace(next: unknown): void };
  refresh(ensureFresh?: boolean): Promise<void> | undefined;
  subscribe(listener: Listener): () => void;
}

function isConversation(value: unknown): value is Snapshot['data'] {
  if (!value || typeof value !== 'object') return false;
  if (!('workerQuestions' in value) || value.workerQuestions == null) return true;
  return typeof value.workerQuestions === 'object' && Object.values(value.workerQuestions).every((items: unknown) =>
    Array.isArray(items) && items.every((item: unknown) => item && typeof item === 'object' && 'id' in item && typeof item.id === 'string'));
}

export function createConversationState(uiText: UiText, useSyncExternalStore: typeof import('react').useSyncExternalStore) {
  const route = '/api/worker';
  const emptySnapshot = { skills: [], tasks: [], models: [] };
  const emptyConversation: Snapshot = { data: emptySnapshot, loaded: false, error: '' };

  // The DSH HTTP surface is extensible and each route has its own payload.
  // Callers validate the fields they consume at the route boundary.
  async function request(path = '', method = 'GET', body?: unknown, signal?: AbortSignal): Promise<unknown> {
    const options: RequestInit = { method, cache: 'no-store', signal };
    if (method !== 'GET') options.headers = { 'x-workpai-worker': '1' };
    if (body instanceof File) {
      options.headers = { ...options.headers, 'content-type': 'application/octet-stream' };
      options.body = body;
    } else if (body !== undefined) {
      options.headers = { ...options.headers, 'content-type': 'application/json' };
      options.body = JSON.stringify(body);
    }
    const response = await fetch(`${route}${path}`, options);
    const payload: unknown = await response.json().catch(() => null);
    if (!response.ok) throw new Error((payload !== null && typeof payload === 'object' && 'error' in payload && typeof payload.error === 'string' && payload.error) || uiText('暂时无法完成此操作，请重试。', 'Could not complete this action. Try again.'));
    return payload;
  }

  const conversationStores = new Map<string, ConversationStore>();
  const emptyConversationStore = { subscribe: () => () => {}, getSnapshot: () => emptyConversation };
  const emptyInteractionAnchors = new Map<string, number>();
  function createQuestionDraft() {
    const listeners = new Set<Listener>();
    let progress: unknown;
    return {
      subscribe(listener: Listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      getSnapshot: () => progress,
      replace(next: unknown) {
        progress = next;
        for (const listener of listeners) listener();
      },
    };
  }

  function conversationStore(sessionId: string): ConversationStore {
    const existing = conversationStores.get(sessionId);
    if (existing) return existing;

    const listeners = new Set<Listener>();
    const controller = new AbortController();
    const questionDrafts = new Map<string, ReturnType<typeof createQuestionDraft>>();
    let interactionAnchors = emptyInteractionAnchors;
    let current = emptyConversation;
    let pending: Promise<void> | undefined;
    let interval: number | undefined;

    function publish(next: Snapshot) {
      if (controller.signal.aborted) return;
      if (next.data !== current.data && questionDrafts.size) {
        const live = new Set(Object.values(next.data.workerQuestions ?? {}).flat().map((question: any) => question.id));
        for (const id of questionDrafts.keys()) if (!live.has(id)) questionDrafts.delete(id);
      }
      current = next;
      for (const listener of listeners) listener();
    }

    function refresh(ensureFresh = false): Promise<void> | undefined {
      if (controller.signal.aborted) return;
      if (pending) return ensureFresh ? pending.then(() => refresh()) : pending;
      pending = request(`?conversationId=${encodeURIComponent(sessionId)}`, 'GET', undefined, controller.signal)
        .then(data => {
          if (!isConversation(data)) throw new Error(uiText('无法读取会话状态。', 'Invalid conversation snapshot.'));
          publish({ ...current, data, loaded: true, error: '', observedAt: Date.now() });
        }).catch((error: unknown) => publish({ ...current, error: error instanceof Error ? error.message : String(error) }))
        .finally(() => { pending = undefined; });
      return pending;
    }

    function refreshWhenVisible() {
      if (!document.hidden) void refresh();
    }

    function disposeUnused() {
      if (listeners.size !== 0 || controller.signal.aborted) return;
      controller.abort();
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', refreshWhenVisible);
      conversationStores.delete(sessionId);
    }

    function changeAnchor(id: string, delta: 1 | -1) {
      interactionAnchors = new Map(interactionAnchors);
      const count = (interactionAnchors.get(id) ?? 0) + delta;
      if (count > 0) interactionAnchors.set(id, count);
      else interactionAnchors.delete(id);
      for (const listener of listeners) listener();
    }

    const store = {
      getSnapshot: () => current,
      interactionAnchors: () => interactionAnchors,
      anchorInteraction(id: string) {
        changeAnchor(id, 1);
        return () => changeAnchor(id, -1);
      },
      questionDraft(id: string) {
        let draft = questionDrafts.get(id);
        if (!draft) {
          draft = createQuestionDraft();
          questionDrafts.set(id, draft);
        }
        return draft;
      },
      refresh,
      subscribe(listener: Listener) {
        listeners.add(listener);
        if (interval === undefined) {
          refreshWhenVisible();
          interval = window.setInterval(refreshWhenVisible, 1800);
          document.addEventListener('visibilitychange', refreshWhenVisible);
        }
        return () => {
          listeners.delete(listener);
          queueMicrotask(disposeUnused);
        };
      },
    };
    conversationStores.set(sessionId, store);
    return store;
  }

  function useConversationSnapshot(sessionId?: string) {
    const store = sessionId ? conversationStore(sessionId) : emptyConversationStore;
    return useSyncExternalStore(store.subscribe, store.getSnapshot);
  }

  function refreshConversationSnapshot(sessionId: string) {
    return conversationStores.get(sessionId)?.refresh(true);
  }

  return { request, conversationStores, conversationStore, useConversationSnapshot, refreshConversationSnapshot };
}
