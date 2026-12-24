import type { SessionEvent } from '@deepseek-ai/dsh-session';
import type { NativeHistorySnapshot } from '../../typed/worker/native-history.js';
import { createProjectActivity, type ProjectActivityOptions, type ProjectActivityView,
  type ProjectPlanReview } from '../../typed/worker/native-project.js';

interface View extends ProjectActivityView {
  dirty: boolean;
}

declare const view: View;
declare const options: ProjectActivityOptions<View>;
declare const snapshot: NativeHistorySnapshot;
declare const title: SessionEvent<'session/title'>;
const review: ProjectPlanReview = { id: 'plan', markdown: '# Plan', callId: 'tool:submit:session' };
const { publishProjectActivity, synchronizePlanReview } = createProjectActivity({
  ...options,
  organizerModel: () => null,
  schedule(target: View) { target.dirty = true; },
  appendConversationTitle(session, text) {
    return session.append('session/title', { title: text, source: { kind: 'user' }, messageSeqs: [] });
  },
  initialConversationTitle(row) { return { title: row.text, prompt: row.text }; },
  async generateConversationTitle(llm, model, prompt, signal) {
    signal.throwIfAborted();
    if (!model) return;
    void [llm.prepareCall, model.provider, model.model, prompt];
    return title.data.title;
  },
});
synchronizePlanReview(view, review);
synchronizePlanReview(view);
const pending: Promise<void> = publishProjectActivity(view, snapshot.entries);
await publishProjectActivity(view, [{ type: 'user', id: 'user:one', at: 'now', text: 'source', inherited: true }]);
await Promise.all([pending, view.titleTask]);
const signal = view.controller.signal;
await options.workers.changeProjectPlan({ ...view.scope, action: 'revise', reviewId: review.id, signal });
options.ctx.emit('api-session/activity', view.scope.conversationId, Date.now());
options.ctx.emit('api-session/error', view.agent.id, 'expired');

// @ts-expect-error The scheduled view includes the caller's synchronization state.
synchronizePlanReview({ ...view, dirty: 1 }, review);
// @ts-expect-error A pending plan must include the markdown the user is reviewing.
synchronizePlanReview(view, { id: 'plan' });
// @ts-expect-error A worker tool reference must be a string.
synchronizePlanReview(view, { ...review, callId: 12 });
// @ts-expect-error A prompt used as activity must retain its timestamp.
void publishProjectActivity(view, [{ type: 'user', id: 'user:one', text: 'question' }]);
// @ts-expect-error Only explicit approval or revision may settle a review.
void options.workers.changeProjectPlan({ ...view.scope, action: 'accept', reviewId: review.id, signal });
// @ts-expect-error The conversation title must be backed by a sequenced DSH event.
options.appendConversationTitle = () => ({ title: 'untracked' });
// @ts-expect-error Activity timestamps are epoch milliseconds.
options.ctx.emit('api-session/activity', view.scope.conversationId, 'now');
// @ts-expect-error A title model must include its provider and model.
options.organizerModel = () => ({ model: 'model' });
