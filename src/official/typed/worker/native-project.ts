/// <reference lib="es2023.array" />
import { ToolCallId, type LlmRuntime } from '@deepseek-ai/dsh-llm';
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session';
import type {} from '@deepseek-ai/dsh-session-title';
import type { AskUserQuestionAnswer, AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions';
import { WorkerError } from './errors.js';
import type { WorkerModelSelection } from './models.js';
import type { NativeHistorySnapshot } from './native-history.js';

type ActivityRow = NativeHistorySnapshot['entries'][number] & { inherited?: boolean };
export type PromptRow = Extract<ActivityRow, { type: 'user' }>;
type TitleEvent = SessionEvent<'session/title'>;
type SidebarAgent = { session: Session; status: string };
type TitleModel = Pick<LlmRuntime, 'prepareCall'>;

export interface ProjectPlanReview {
  id: string;
  markdown: string;
  callId?: string;
}

export interface ProjectActivityView {
  scope: { conversationId: string; workerId: string; cwd: string };
  direct: boolean;
  agent: { id: string; session: Session; model: { current(): (WorkerModelSelection & { reasoningEffort?: string }) | undefined } };
  controller: AbortController;
  disposed?: boolean;
  planReview?: { id: string; lifetime: AbortController };
  awaitingFirstPrompt?: boolean;
  projectActivityAt?: number;
  titleTask?: Promise<void>;
}

export interface ProjectActivityContext {
  llm: TitleModel;
  sessions: { get(id: Session['id']): Session | undefined; flush(session: Session): Promise<boolean> };
  workspaceRegistry: { archivedSessionIds: readonly string[] };
  sessionController: { resolveAgent(id: string): Promise<{ agent?: SidebarAgent | null } | { error: unknown }> };
  userQuestions: {
    ask(request: {
      agent: ProjectActivityView['agent']; signal: AbortSignal; questions: AskUserQuestionItem[];
    }): Promise<AskUserQuestionAnswer>;
  };
  logger: { warn(message: string, detail: string): void };
  emit(event: 'api-session/activity', id: string, at: number): void;
  emit(event: 'api-session/error', id: string, message: string): void;
}

export interface ProjectActivityWorkers {
  changeProjectPlan(request: ProjectActivityView['scope'] & {
    action: 'approve' | 'revise'; reviewId: string; signal: AbortSignal;
  }): Promise<unknown>;
}

export interface ProjectActivityBindings {
  initialConversationTitle(row: PromptRow): { title: string; prompt?: string };
  appendConversationTitle(session: Session, title: string): TitleEvent;
  generateConversationTitle(llm: TitleModel, model: (WorkerModelSelection & { reasoningEffort?: string }) | undefined, prompt: string, signal: AbortSignal): Promise<string | undefined>;
  publishProjectChat(ctx: ProjectActivityContext, agent: SidebarAgent, updatedAt?: number): void;
}

export interface ProjectActivityOptions<View extends ProjectActivityView = ProjectActivityView> extends ProjectActivityBindings {
  ctx: ProjectActivityContext;
  workers: ProjectActivityWorkers;
  controller: AbortController;
  organizerModel(): (WorkerModelSelection & { reasoningEffort?: string }) | null | undefined;
  schedule(view: View): void;
}

export function createProjectActivity<View extends ProjectActivityView>({
  ctx, workers, controller, organizerModel, schedule,
  initialConversationTitle, appendConversationTitle, generateConversationTitle, publishProjectChat,
}: ProjectActivityOptions<View>) {
  function synchronizePlanReview(view: View, review?: ProjectPlanReview) {
    if (view.planReview?.id === review?.id) return;
    view.planReview?.lifetime.abort();
    view.planReview = undefined;
    if (!review) return;
    const lifetime = new AbortController();
    const signal = AbortSignal.any([lifetime.signal, view.controller.signal, controller.signal]);
    const pending = { id: review.id, lifetime };
    view.planReview = pending;
    const approve = 'Approve plan';
    let decided = false;
    const ask = async () => {
      let action: 'approve' | 'revise' | undefined;
      try {
        const answer = await ctx.userQuestions.ask({
          agent: view.agent, signal, questions: [{
            id: 'plan-review', header: '计划审核', question: '审核本次方案',
            detail: review.markdown, options: [{ label: approve }],
            intent: { kind: 'plan-review', approve, ...(review.callId && { callId: ToolCallId(review.callId) }) },
          }],
        });
        const item = answer.answers.find(entry => entry.id === 'plan-review');
        if (item?.selected.length === 1 && item.selected[0] === approve && item.custom === undefined) action = 'approve';
      } catch (error) {
        if (signal.aborted) return;
        const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
        if (code === 'ASK_CANCELLED') action = 'revise';
        else if (code !== 'NO_PROVIDER') throw error;
      }
      if (action && !signal.aborted) {
        try {
          await workers.changeProjectPlan({ ...view.scope, action, reviewId: review.id, signal });
          decided = true;
        } catch (error) {
          if (signal.aborted) return;
          ctx.emit('api-session/error', view.agent.id, error instanceof WorkerError ? error.message : '暂时无法处理计划审核。');
          schedule(view);
        }
      }
    };
    void ask().catch(error => {
      if (!signal.aborted) ctx.logger.warn('Unable to present project plan review: %s', String(error));
    }).finally(() => {
      if (!decided && view.planReview === pending) view.planReview = undefined;
    });
  }

  async function updateTitle(view: View, agent: SidebarAgent, fallback: TitleEvent, prompt: string) {
    const { session } = agent;
    const signal = AbortSignal.any([controller.signal, view.controller.signal, AbortSignal.timeout(60_000)]);
    const isCurrent = (expected: TitleEvent) => !signal.aborted && ctx.sessions.get(session.id) === session
      && !ctx.workspaceRegistry.archivedSessionIds.includes(session.id)
      && session.snapshotEvents().findLast(event => event.type === 'session/title')?.seq === expected.seq;
    if (!isCurrent(fallback)) return;
    const model = organizerModel() ?? view.agent.model.current();
    if (!model) return;
    const result = await generateConversationTitle(ctx.llm, model, prompt, signal);
    // Compare event sequences so a manual rename to the same text still wins.
    if (!result || result === fallback.data.title || !isCurrent(fallback)) return;
    const accepted = appendConversationTitle(session, result);
    if (!await ctx.sessions.flush(session)) throw new Error('Could not persist conversation title');
    if (isCurrent(accepted)) publishProjectChat(ctx, agent, view.projectActivityAt);
  }

  async function publishProjectActivity(view: View, entries: readonly ActivityRow[]) {
    const conversationId = view.scope.conversationId;
    const isArchived = () => ctx.workspaceRegistry?.archivedSessionIds?.includes(conversationId);
    const isPrompt = (row: ActivityRow): row is PromptRow => row.type === 'user' && !row.inherited && row.state !== 'cancelled';
    const updatedAt = Date.parse(entries.findLast(row => isPrompt(row) || row.type === 'resume')?.at ?? '');
    if (isArchived() || view.disposed || (view.projectActivityAt !== undefined && updatedAt <= view.projectActivityAt)) return;
    if (!Number.isFinite(updatedAt)) {
      // Only a transition from an empty chat may start a paid title request.
      view.awaitingFirstPrompt = true;
      return;
    }

    if (view.projectActivityAt === undefined) {
      const resolved = await ctx.sessionController.resolveAgent(conversationId);
      const agent = 'error' in resolved ? undefined : resolved.agent;
      const session = agent?.session;
      if (!session || isArchived() || view.disposed) return;
      const first = entries.find(isPrompt);
      let fallback: TitleEvent | undefined;
      let prompt: string | undefined;
      const titles = session.snapshotEvents().filter(event => event.type === 'session/title');
      // Only repair a single old automatic excerpt. Any later event, even a rename to the same text, wins.
      const repair = first?.displayText && titles.length === 1 && titles[0].data.title.includes('@技能:ext_')
        && titles[0].data.title === initialConversationTitle(first).title;
      if (first && (!titles.length || repair)) {
        const initial = initialConversationTitle(first.displayText ? { ...first, text: first.displayText } : first);
        fallback = appendConversationTitle(session, initial.title);
        if (!titles.length && view.awaitingFirstPrompt) prompt = initial.prompt;
      }
      if (!await ctx.sessions.flush(session)) throw new Error('项目会话标题尚未保存。');
      if (isArchived() || view.disposed) return;
      // The sidebar is keyed by the registered session, while Claude owns the actual turn.
      publishProjectChat(ctx, agent, updatedAt);
      if (prompt && fallback) {
        view.titleTask = updateTitle(view, agent, fallback, prompt).catch((error: unknown) => {
          if (!controller.signal.aborted && !view.disposed) {
            const name = error && typeof error === 'object' && 'name' in error ? String(error.name) : 'Error';
            ctx.logger.warn('Conversation title unavailable: %s', name);
          }
        });
      }
    }
    ctx.emit('api-session/activity', conversationId, updatedAt);
    view.projectActivityAt = updatedAt;
  }

  return { publishProjectActivity, synchronizePlanReview };
}
