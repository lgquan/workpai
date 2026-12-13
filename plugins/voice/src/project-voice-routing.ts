import { cleanBusyContextText } from './busy-context.js';
import { MAX_BUSY_INTERACTIONS } from './voice-types.js';
import type { BusyVoiceInteraction, ProjectVoiceActivity, VoiceSessionId, WorkerVoiceTarget } from './voice-types.js';
import type VoiceRuntime from './voice-runtime.js';

type ProjectVoicePort = Pick<VoiceRuntime, 'classifyBusyInput' | 'replyToBusyInput' | 'interruptResponse'>;
type ProjectTarget = NonNullable<WorkerVoiceTarget['project']>;

const activityText: Record<ProjectVoiceActivity['phase'], string> = {
  queued: '这条消息正在排队。',
  approval: '请在对话里确认权限。',
  question: '对话里有一个问题等你回答。',
  tool: '正在执行工具。',
  'waiting-workspace-write': 'Worker 正在等另一个会话完成对这个工作目录的修改。',
  model: '正在处理模型请求。',
  stopping: '正在停止当前任务。',
  running: '正在处理当前任务。',
};

export function createProjectVoiceRouting(
  voice: ProjectVoicePort, target: ProjectTarget, voiceId: VoiceSessionId, sessionId: string, signal: AbortSignal,
) {
  let activityId: string | undefined;
  let interactions: BusyVoiceInteraction[] = [];
  const say = (id: string, text: string) => voice.replyToBusyInput(voiceId, { kind: 'fixed', utteranceId: id, text }, signal);
  function remember(item: BusyVoiceInteraction) {
    interactions = [...interactions, { ...item, user: item.user.slice(0, 600), assistant: item.assistant.slice(0, 600) }]
      .slice(-MAX_BUSY_INTERACTIONS);
  }
  function recentReplies(intent: 'status' | 'chat') {
    return interactions.filter(item => item.intent === intent).slice(-3).map(({ user, assistant }) => ({ user, assistant }));
  }

  return {
    readActivity: () => target.readActivity(sessionId),
    async classify(id: string, text: string, activity: ProjectVoiceActivity | undefined,
      inputSignal: AbortSignal, onHandled: () => void): Promise<'direct' | 'enqueue' | 'handled'> {
      if (inputSignal.aborted) return 'handled';
      if (activityId !== activity?.id) {
        activityId = activity?.id;
        interactions = [];
      }
      if (!activity) return 'direct';

      const question = cleanBusyContextText(activity.question, 600);
      const intent = await voice.classifyBusyInput(voiceId, {
        project: true, text, task: { detail: activityText[activity.phase], ...(question && { question }) },
        hasChatHistory: interactions.some(item => item.intent === 'chat'),
        interactions,
      }, inputSignal).catch(() => undefined);
      if (inputSignal.aborted) return 'handled';
      if (intent === 'task') return 'enqueue';

      onHandled();
      let reply: Promise<string | undefined> | undefined;
      switch (intent) {
        case 'status': {
          const current = await target.readActivity(sessionId).catch(() => null);
          const phase = current === null ? 'unknown' : current?.id === activity.id ? current.phase : 'ended';
          const history = recentReplies('status');
          reply = voice.replyToBusyInput(voiceId, {
            kind: 'grounded', utteranceId: id, text,
            fact: { type: 'status', phase, ...(question && { taskQuestion: question }) },
            ...(history.length && { history }),
          }, signal);
          break;
        }
        case 'chat': {
          reply = voice.replyToBusyInput(voiceId, { kind: 'chat', utteranceId: id, text, history: recentReplies('chat') }, signal);
          break;
        }
        case 'stop-speech':
          voice.interruptResponse(voiceId);
          break;
        case 'stop-task': {
          const stopped = await target.stop(sessionId, activity.id, signal);
          reply = say(id, stopped ? '已请求停止刚才的任务。' : '刚才的任务已经结束或不在执行中。');
          break;
        }
        case 'current-task':
          reply = say(id, '你是要停止语音播报，还是停止正在执行的任务？如果要补充要求，可以说做完后接着处理什么。');
          break;
        case 'clarify':
          reply = voice.replyToBusyInput(voiceId, { kind: 'grounded', utteranceId: id, text, fact: { type: 'clarify' } }, signal);
          break;
        default:
          reply = say(id, '刚才没能判断你的意思，请再说一次。');
      }
      void reply?.then(assistant => {
        if (intent && assistant && !signal.aborted && activityId === activity.id) remember({ intent, user: text, assistant });
      }).catch(() => {});
      return 'handled';
    },
    accepted(id: string, text: string, queued: boolean) {
      const reply = queued ? '已排队，等前面的任务结束后处理。' : '已交给 WorkPai Worker。';
      remember({ intent: 'task', user: text, assistant: reply });
      return say(id, reply);
    },
  };
}
