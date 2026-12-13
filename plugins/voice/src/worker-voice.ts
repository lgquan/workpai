import { randomUUID } from 'node:crypto';
import { CALL_ANSWER_STYLE, CALL_CODE_FORMAT } from './call-answer.js';
import { SpeechTagParser } from './call-text.js';
import { createProjectVoiceRouting } from './project-voice-routing.js';
import type { TaskCommandResult, TaskObservation, VoiceDriver, VoiceSessionInfo, WorkerSpeechUpdate, WorkerVoiceTarget } from './voice-types.js';
import type VoiceRuntime from './voice-runtime.js';

type VoicePort = Pick<VoiceRuntime, 'completeTaskCommand' | 'reportCallActivity' | 'appendTaskObservation'
  | 'classifyBusyInput' | 'replyToBusyInput' | 'interruptResponse' | 'resolveContinuation' | 'appendTaskSpeechText' | 'resetTaskSpeech'>
  & Partial<Pick<VoiceRuntime, 'screenSharingSignal'>>;
const replyGuidance = [
  ...CALL_ANSWER_STYLE,
  '按用户要求完成必要的核实或工具操作，再用口语说清结论、交付物或限制。用户问了几个点，每个都简短回应。',
  CALL_CODE_FORMAT,
  '默认避免表格和完整 URL。用户明确需要的链接或其他内容正常提供。后续文字消息按各自要求回复。',
].join('\n');
const projectReplyGuidance = [
  ...CALL_ANSWER_STYLE,
  '口语和篇幅要求只适用于本轮口播正文。按用户要求、项目约定和已授权的范围完整执行、核实与验证，完整交付文档、代码、数据及其他产物。',
  '用口语简短交代结论、关键验证、产物位置或需要用户决定的事项。交付物和按要求在屏幕展示的详细内容按原要求保留。',
  CALL_CODE_FORMAT,
  '口播里默认省略复杂表格和完整 URL。用户要求的表格、链接或固定格式在屏幕上完整提供。后续文字轮次按各自的要求回复。',
].join('\n');

interface WorkerCall {
  lifetime: AbortController;
  announced: Set<string>;
  pending: number;
  activity?: { id: string; startedAt: number };
  routing?: ReturnType<typeof createProjectVoiceRouting>;
  admission?: Promise<void>;
  inputs: Map<string, VoiceSubmission>;
}

interface VoiceSubmission {
  controller: AbortController;
  requestId?: string;
  handled?: boolean;
  withdrawal?: Promise<boolean>;
}

export function createWorkerVoiceDriver(voice: VoicePort, target: Pick<WorkerVoiceTarget, 'submit' | 'project'>, name = 'Worker'): VoiceDriver {
  const calls = new Map<string, WorkerCall>();

  function submit(session: VoiceSessionInfo, call: WorkerCall, id: string, text: string, announceReceipt = false,
    admitted?: () => void, input?: VoiceSubmission) {
    const { announced, lifetime: { signal } } = call;
    const failureMessage = `${call.routing ? 'WorkPai Worker' : name}暂时无法回复，请在会话中查看状态。`;
    const requestId = randomUUID();
    if (input) input.requestId = requestId;
    let speechMessage: string | undefined;
    let interruptedMessage: string | undefined;
    let speechSource = '';
    let speechTags = new SpeechTagParser();
    const resetSpeech = () => {
      if (speechMessage) voice.resetTaskSpeech(session.id, requestId);
      speechMessage = undefined;
      speechSource = '';
      speechTags = new SpeechTagParser();
    };
    const onSpeech = (update: WorkerSpeechUpdate) => {
      if (signal.aborted) return;
      if (update.type === 'reset') {
        interruptedMessage = speechMessage ?? interruptedMessage;
        resetSpeech();
        return;
      }
      if (update.id === interruptedMessage) return;
      const text = update.text.trim();
      if (update.id !== speechMessage || !text.startsWith(speechSource)) resetSpeech();
      speechMessage = update.id;
      const { speech } = speechTags.push(text.slice(speechSource.length));
      speechSource = text;
      if (speech) voice.appendTaskSpeechText(session.id, requestId, speech, true);
    };
    let accepted = false;
    const onAccepted = (queued: boolean) => {
      if (signal.aborted || accepted) return;
      voice.completeTaskCommand(session.id, id, { kind: 'accepted', taskId: requestId });
      accepted = true;
      if (call.routing && !queued && call.activity?.id === requestId) {
        voice.reportCallActivity(session.id, { ...call.activity, phase: 'thinking', reasoning: '', tools: [] });
      }
      admitted?.();
      if (!input?.withdrawal && (announceReceipt || queued)) void call.routing?.accepted(id, text, queued).catch(() => {});
    };
    call.pending += 1;
    if (!call.activity) {
      call.activity = { id: requestId, startedAt: Date.now() };
      voice.reportCallActivity(session.id, { ...call.activity, phase: 'queued', reasoning: '', tools: [] });
    }
    const activity = call.activity;
    const result = async (outcome: TaskCommandResult, observation: TaskObservation) => {
      if (signal.aborted) return;
      if (!accepted) voice.completeTaskCommand(session.id, id, outcome);
      admitted?.();
      const withdrawn = await input?.withdrawal;
      if (signal.aborted) return;
      call.pending -= 1;
      if (call.pending === 0) {
        call.activity = undefined;
        voice.reportCallActivity(session.id, {
          ...activity, phase: withdrawn ? 'interrupted' : observation.status === 'completed' ? 'completed' : 'failed', reasoning: '', tools: [],
          ...(!withdrawn && observation.voiceMessage && { replyId: observation.taskId }),
          ...(!withdrawn && observation.detail && { detail: observation.detail }),
        });
      }
      if (withdrawn) return;
      if (observation.voiceMessage) {
        if (announced.has(observation.taskId)) return;
        announced.add(observation.taskId);
        if (announced.size > 128) {
          const oldest = announced.values().next().value;
          if (oldest) announced.delete(oldest);
        }
      }
      voice.appendTaskObservation(session.id, observation);
    };

    void (async () => {
      let reply;
      try {
        const captureSignal = voice.screenSharingSignal?.(session.id);
        reply = await target.submit(String(session.agentSessionId), {
          id: requestId, text, replyGuidance: call.routing ? projectReplyGuidance : replyGuidance,
          signal, captureSignal, ...(call.routing && { onAccepted, onSpeech }),
        });
      } catch {
        resetSpeech();
        await result({ kind: 'rejected', code: 'backend_unavailable', message: failureMessage }, {
          taskId: requestId, status: 'failed', type: 'error', channel: 'COMPLETE', detail: failureMessage,
        });
        return;
      }
      const taskId = reply.replyId ?? requestId;
      const spoken = reply.status === 'completed' && reply.text?.trim();
      if (!spoken || taskId !== requestId) resetSpeech();
      await result({ kind: 'accepted', taskId: requestId }, {
        taskId, status: reply.status, type: 'result', channel: 'COMPLETE',
        ...(spoken ? {
          voiceMessage: { id: taskId, text: spoken }, spokenPending: true, displayOriginal: true,
        } : reply.status === 'failed' ? { detail: reply.message || failureMessage } : {}),
      });
    })().finally(() => admitted?.()).catch(() => {});
  }

  return {
    opened(session) {
      if (calls.has(session.id)) return;
      const lifetime = new AbortController();
      const project = target.project;
      const sessionId = String(session.agentSessionId);
      const routing = project?.matches(sessionId) ? createProjectVoiceRouting(voice, project, session.id, sessionId, lifetime.signal) : undefined;
      calls.set(session.id, { lifetime, announced: new Set(), pending: 0, routing, inputs: new Map() });
    },
    closed(session) {
      calls.get(session.id)?.lifetime.abort();
      calls.delete(session.id);
    },
    event(session, event) {
      const call = calls.get(session.id);
      if (!call || call.lifetime.signal.aborted) return;
      const { routing, lifetime: { signal } } = call;
      if (event.type === 'transcription.continued' && event.withdraw && routing) {
        const input = call.inputs.get(event.previousUtteranceId);
        const requestId = input?.requestId;
        let withdrawn = Promise.resolve(false);
        const withdraw = target.project?.withdraw;
        if (input && requestId && withdraw) {
          withdrawn = (call.admission ?? Promise.resolve()).then(() =>
            signal.aborted ? false : withdraw(String(session.agentSessionId), requestId, signal)).catch(() => false);
          input.withdrawal = withdrawn;
        } else if (input && !input.handled && !requestId) {
          input.controller.abort();
          withdrawn = Promise.resolve(true);
        }
        void withdrawn.then(value => voice.resolveContinuation(session.id, event.utteranceId, value)).catch(() => {});
        return;
      }
      if (event.type !== 'task.command') return;
      const { command, id } = event.call;
      const text = command.type === 'route_transcription' ? command.input
        : command.type === 'send_task_message' ? command.message : '';
      if (!text.trim()) {
        voice.completeTaskCommand(session.id, id, {
          kind: 'rejected', code: 'invalid_command', message: `${call.routing ? 'WorkPai Worker' : name}通话只接收文字和已确认的语音消息。`,
        });
        return;
      }
      if (!routing) {
        submit(session, call, id, text.trim());
        return;
      }
      const input: VoiceSubmission = { controller: new AbortController() };
      call.inputs.set(id, input);
      if (call.inputs.size > 32) call.inputs.delete(call.inputs.keys().next().value!);
      const inputSignal = AbortSignal.any([signal, input.controller.signal]);
      const activity = command.type === 'route_transcription' ? routing.readActivity() : undefined;
      call.admission = Promise.all([call.admission, activity]).then(async ([, observed]) => {
        if (signal.aborted) return;
        const route = command.type === 'route_transcription'
          ? await routing.classify(id, text, observed, inputSignal, () => { input.handled = true; }) : 'direct';
        if (signal.aborted) return;
        if (route === 'handled') {
          voice.completeTaskCommand(session.id, id, { kind: 'handled' });
          return;
        }
        await new Promise<void>(admitted => submit(session, call, id, text, route === 'enqueue', admitted, input));
      }).catch(() => {
        if (!signal.aborted) voice.completeTaskCommand(session.id, id, {
          kind: 'rejected', code: 'backend_unavailable', message: '暂时无法处理这条语音，请重试。',
        });
      });
    },
  };
}
