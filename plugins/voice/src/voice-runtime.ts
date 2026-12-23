type VoiceSessionId = import('./voice-types.js').VoiceSessionId;
type VoiceTaskId = import('./voice-types.js').VoiceTaskId;
type VoiceUtteranceId = import('./voice-types.js').VoiceUtteranceId;
type VoiceResponseId = import('./voice-types.js').VoiceResponseId;
type VoiceCommandCallId = import('./voice-types.js').VoiceCommandCallId;
type VoiceTaskMessageId = import('./voice-types.js').VoiceTaskMessageId;
import type { CallActivity, VoiceInteractionMode, VoiceConversationItem, VoiceConversationMemory, VoiceAudioProfile, VoiceResponsePolicy, TaskCommand, TaskCommandCall, TaskCommandResult, VoiceTaskMessage, VoiceUtteranceStart, VoiceUtteranceEnd, VoiceTaskDelegated, VoiceTaskSessionBound, VoiceTaskStatus, VoiceAgentBindingState, VoiceTaskEventType, TaskObservation, VoiceProviderEvent, VoiceEvent, VoiceProviderSession, VoiceProvider, VoiceSessionInfo, Approval, VoiceDriver, WorkerVoiceTarget } from './voice-types.js';
import type { Context } from '@deepseek-ai/cordis';
import type { BusyVoiceInput, BusyVoiceReply, VoiceScreenCapture } from './voice-types.js';
type SessionId = string;
import { randomUUID } from "node:crypto";
import { Service } from "@deepseek-ai/cordis";
import z from "@deepseek-ai/schemastery";
import { createWorkerVoiceDriver } from './worker-voice.js';
import { ProjectReadAloud } from './read-aloud.js';
import { readBailianApiKey } from './voice-tts.js';

const SPOKEN_REPLY_WAIT_MS = 45_000;
//#region packages/voice/src/types.ts
/**
* Brand a raw id as a voice-session identity.
* @param value - raw identity.
* @returns branded identity.
*/
function VoiceSessionId(value: string): VoiceSessionId {
	return value;
}
/**
* Brand a raw id as a voice-task identity.
* @param value - raw identity.
* @returns branded identity.
*/
function VoiceTaskId(value: string): VoiceTaskId {
	return value;
}
/**
* Brand a raw id as a voice-utterance identity.
* @param value - provider or locally minted utterance identity.
* @returns branded identity.
*/
function VoiceUtteranceId(value: string): VoiceUtteranceId {
	return value;
}
/**
* Brand a raw id as a voice-response identity.
* @param value - provider response identity.
* @returns branded identity.
*/
function VoiceResponseId(value: string): VoiceResponseId {
	return value;
}
/**
* Brand a raw id as a frontend command-call identity.
* @param value - provider call identity.
* @returns branded identity.
*/
function VoiceCommandCallId(value: string): VoiceCommandCallId {
	return value;
}
/**
* Brand a raw id as a backend voice-message identity.
* @param value - raw identity.
* @returns branded identity.
*/
function VoiceTaskMessageId(value: string): VoiceTaskMessageId {
	return value;
}
//#endregion
//#region packages/voice/src/index.ts
/** Provider-neutral realtime voice session capability seam. @module @flowingspring/voice */
/** Provider registry and connected-session coordinator. */
class VoiceRuntime extends Service {

	static Config: z<Config> = z.object({
		provider: z.string(),
		maxCommandCalls: z.natural().min(1).default(256),
		reconnectGraceMs: z.natural().min(1).default(6e4)
	});
	providers = /* @__PURE__ */ new Map();
	sessions = /* @__PURE__ */ new Map();
	memory: { source: VoiceMemorySource | undefined } = { source: void 0 };
	configuredProvider: string | undefined;
	maxCommandCalls: number;
	reconnectGraceMs: number;
	driver: VoiceDriver | undefined;
	private workerTarget?: { target: WorkerVoiceTarget; driver: VoiceDriver };
	private audioReservations = 0;
	readonly readAloud: ProjectReadAloud;
	constructor(ctx: Context, config: Config = {}) {
		super(ctx, "screenVoice");
		this.configuredProvider = config.provider;
		this.maxCommandCalls = config.maxCommandCalls ?? 256;
		this.reconnectGraceMs = config.reconnectGraceMs ?? 6e4;
		this.readAloud = new ProjectReadAloud(() => readBailianApiKey(ctx), sessionId => {
			const call = [...this.sessions.values()].find((live: LiveSession) => live.attached);
			if (!call) return this.audioReservations ? null : undefined;
			if (call.info.agentSessionId !== sessionId || !call.provider.beginReadAloud) return null;
			return {
				begin: id => call.attached && call.speakerEnabled ? call.provider.beginReadAloud?.(id) : undefined,
				cancel: () => call.provider.cancelReadAloud?.(),
			};
		}, undefined, undefined, () => ctx.logger.warn('Automatic reply synthesis unavailable.'));
		ctx.effect(() => async () => {
			this.readAloud.close();
			const settled = await Promise.allSettled([...this.sessions.keys()].map((id) => this.close(id)));
			const failures = [];
			for (const result of settled) if (result.status === "rejected") failures.push(result.reason);
			if (failures.length > 0) throw new AggregateError(failures, "failed to close voice provider sessions");
		}, "voice provider sessions");
	}
	/**
	* Register one provider.
	* @param provider - provider implementation.
	* @returns disposer removing it.
	*/
	registerProvider(provider: VoiceProvider): () => void {
		if (this.providers.has(provider.id)) throw new Error(`voice provider "${provider.id}" is already registered`);
		this.providers.set(provider.id, provider);
		return () => {
			this.providers.delete(provider.id);
		};
	}
	registerDriver(driver: VoiceDriver) {
		if (this.driver !== void 0) throw new Error("screen chat voice driver is already registered");
		this.driver = driver;
		return () => {
			if (this.driver === driver) this.driver = void 0;
		};
	}
	registerWorkerTarget(target: WorkerVoiceTarget): () => void {
		if (this.workerTarget) throw new Error('worker voice target is already registered');
		const registration = { target, driver: createWorkerVoiceDriver(this, target) };
		this.workerTarget = registration;
		return () => {
			if (this.workerTarget === registration) this.workerTarget = undefined;
		};
	}
	/**
	* Register the sole durable conversation-memory source.
	* @param source - loader keyed by the durable source Agent session.
	* @returns disposer removing it when still current.
	*/
	registerMemorySource(source: VoiceMemorySource): () => void {
		if (this.memory.source !== void 0) throw new Error("voice conversation memory source is already registered");
		this.memory.source = source;
		return () => {
			if (this.memory.source === source) this.memory.source = void 0;
		};
	}
	/** Keep standalone TTS out of the gap between providers and out of desktop control. */
	reserveAudio(): () => void {
		this.audioReservations++;
		this.readAloud.stopStandalone();
		return () => { this.audioReservations--; };
	}
	/** A desktop microphone has no conversation, driver, worker or read-aloud target. */
	openTranscription(agentSessionId: SessionId, signal: AbortSignal, emit: (event: VoiceProviderEvent) => void) {
		signal.throwIfAborted();
		return this.resolveProvider().connect({
			voiceSessionId: VoiceSessionId(randomUUID()), agentSessionId, signal, emit, transcriptionOnly: true,
		});
	}
	/**
	* Open or reattach a voice transport for an Agent session.
	* @param agentSessionId - durable Agent identity.
	* @param signal - cancellation while opening the transport.
	* @returns connected session metadata.
	*/
	async open(agentSessionId: SessionId, signal?: AbortSignal, router?: WorkerVoiceTarget['submit']): Promise<VoiceSessionInfo> {
		const release = this.reserveAudio();
		try {
			return await this.openCall(agentSessionId, signal, router);
		} finally {
			release();
		}
	}
	private async openCall(agentSessionId: SessionId, signal?: AbortSignal, router?: WorkerVoiceTarget['submit']): Promise<VoiceSessionInfo> {
		signal?.throwIfAborted();
		const detached = [...this.sessions.values()].find((live) => !live.attached && !live.router && !router
			&& live.info.agentSessionId === agentSessionId);
		if (detached !== void 0) {
			clearTimeout(detached.detachTimer);
			delete detached.detachTimer;
			detached.attached = true;
			this.ctx.emit("screen-voice/session-opened", detached.info);
			(detached.workerDriver ?? this.driver)?.opened?.(detached.info);
			return detached.info;
		}
		const id = VoiceSessionId(randomUUID());
		const provider = this.resolveProvider();
		const workerDriver = router ? createWorkerVoiceDriver(this, { submit: router }, '项目助手')
			: this.workerTarget?.target.isWorker(agentSessionId) ? this.workerTarget.driver : undefined;
		const projectBusyRouting = !router && this.workerTarget?.target.project?.matches(agentSessionId);
		const memory = workerDriver ? undefined : await this.memory.source?.(agentSessionId);
		signal?.throwIfAborted();
		const holder: { live?: LiveSession } = {};
		const connected = await provider.connect({
			voiceSessionId: id,
			agentSessionId,
			...(workerDriver && { worker: true }),
			...(projectBusyRouting && { projectBusyRouting: true }),
			signal,
			...memory !== void 0 && memory.items.length > 0 ? { memory } : {},
			emit: (event) => {
				const live = holder.live;
				if (live === void 0 || this.sessions.get(id) !== live) return;
				this.acceptProviderEvent(live, event);
			}
		});
		if (signal?.aborted) {
			try {
				await connected.close();
			} catch (error) {
				this.ctx.logger.warn(error instanceof Error ? error : new Error(String(error)));
			}
			signal.throwIfAborted();
		}
		const info = {
			id,
			agentSessionId,
			...(workerDriver && { worker: true as const }),
			audio: connected.audio,
			interactionMode: connected.interactionMode
		};
		const live: LiveSession = {
			info,
			provider: connected,
			workerDriver,
			router: router !== undefined,
			listeners: /* @__PURE__ */ new Set(),
			commands: /* @__PURE__ */ new Map(),
			pendingSpoken: new Map(),
			attached: true,
			speakerEnabled: true
		};
		holder.live = live;
		this.sessions.set(id, live);
		this.ctx.emit("screen-voice/session-opened", info);
		(live.workerDriver ?? this.driver)?.opened?.(info);
		return info;
	}
	/**
	* Subscribe to one session's events; a failing listener is logged without starving later listeners.
	* @param id - voice session.
	* @param listener - event receiver.
	* @returns disposer.
	*/
	subscribe(id: VoiceSessionId, listener: (event: VoiceEvent) => void): () => void {
		const live = this.requireAttachedSession(id);
		live.listeners.add(listener);
		return () => {
			live.listeners.delete(listener);
		};
	}
	/**
	* Forward microphone PCM.
	* @param id - voice session.
	* @param audio - PCM bytes.
	*/
	appendAudio(id: VoiceSessionId, audio: Uint8Array): void {
		const live = this.requireAttachedSession(id);
		live.provider.appendAudio(audio);
	}
	/** Begin a manually committed push-to-talk utterance. */
	beginManualUtterance(id: VoiceSessionId): void {
		this.requireAttachedSession(id).provider.beginManualUtterance();
	}
	/**
	* Commit current microphone input.
	* @param id - voice session.
	*/
	commitAudio(id: VoiceSessionId): void {
		this.requireAttachedSession(id).provider.commitAudio();
	}
	/** Complete an utterance after the manual-submit control becomes available. */
	finishAudio(id: VoiceSessionId): void {
		this.requireAttachedSession(id).provider.finishAudio?.();
	}
	resolveContinuation(id: VoiceSessionId, utteranceId: VoiceUtteranceId, withdrawn: boolean): void {
		this.sessions.get(id)?.provider.resolveContinuation?.(utteranceId, withdrawn);
	}
	isManualSubmitEnabled(id: VoiceSessionId): boolean {
		return this.requireAttachedSession(id).provider.isManualSubmitEnabled?.() ?? false;
	}
	/**
	* Cancel current provider speech.
	* @param id - voice session.
	*/
	interruptResponse(id: VoiceSessionId, options: { source?: 'frontend' } = {}): void {
		const live = this.requireAttachedSession(id);
		if (options.source === "frontend") {
			this.publish(live, { type: "response.interrupt.requested", source: "frontend" });
		}
		live.provider.interruptResponse();
	}
	/**
	* Report local playback completion.
	* @param id - voice session.
	*/
	playbackEnded(id: VoiceSessionId): void {
		this.requireAttachedSession(id).provider.playbackEnded();
	}
	appendTaskSpeechText(id: VoiceSessionId, taskId: VoiceTaskId, text: string, bySentence?: boolean): void {
		const live = this.sessions.get(id);
		if (live?.attached) live.provider.appendTaskSpeechText?.(taskId, text, bySentence);
	}
	resetTaskSpeech(id: VoiceSessionId, taskId: VoiceTaskId): void {
		this.sessions.get(id)?.provider.resetTaskSpeech?.(taskId);
	}
	/**
	* Append model-independent task state.
	* @param id - voice session.
	* @param event - observation.
	*/
	appendTaskObservation(id: VoiceSessionId, event: TaskObservation): void {
		const live = this.requireSession(id);
		const message = event.voiceMessage;
		const observation = message?.question !== undefined
			? { ...event, voiceMessage: { id: message.id, text: message.text } }
			: event;
		const waiting = observation.spokenPending === true && live.attached;
		const showOriginalWhilePending = waiting && live.provider.isTaskNarrationBlocked?.(event.taskId);
		const display: TaskObservation = showOriginalWhilePending
			? { ...observation, showOriginalWhilePending: true }
			: observation.spokenPending && !waiting ? { ...observation, spokenPending: false } : observation;
		if (display.status === 'completed' && display.voiceMessage) {
			live.result = display;
			live.spokenResult = undefined;
			if (waiting) {
				const timeout = setTimeout(() => this.finishSpokenResult(live, event.taskId), SPOKEN_REPLY_WAIT_MS);
				timeout.unref();
				live.pendingSpoken.set(event.taskId, { observation: display, timeout });
			}
		}
		this.publish(live, { type: 'task.observation', observation: this.resultForDisplay(display) });
		if (live.attached) live.provider.appendTaskObservation(event);
		else if (event.spokenPending) this.publish(live, { type: 'task.spoken.failed', taskId: event.taskId });
	}
	private hideOriginal(observation: TaskObservation): TaskObservation {
		const { voiceMessage: _original, ...pending } = observation;
		return pending;
	}
	private resultForDisplay(observation: TaskObservation): TaskObservation {
		return observation.spokenPending && !observation.displayOriginal && !observation.showOriginalWhilePending
			? this.hideOriginal(observation) : observation;
	}
	discardTaskOutput(id: VoiceSessionId, taskId: VoiceTaskId): void {
		this.requireSession(id).provider.discardTaskOutput?.(taskId);
	}
	private finishSpokenResult(live: LiveSession, taskId: VoiceTaskId, spoken?: string): void {
		const entry = live.pendingSpoken.get(taskId);
		if (!entry) return;
		clearTimeout(entry.timeout);
		live.pendingSpoken.delete(taskId);
		const { showOriginalWhilePending: _showOriginal, ...observation } = entry.observation;
		const fallback = { ...observation, spokenPending: false };
		if (live.result?.taskId === taskId) {
			live.result = spoken && !fallback.displayOriginal ? this.hideOriginal(fallback) : fallback;
			live.spokenResult = spoken;
		}
		if (spoken) {
			this.publish(live, { type: 'task.spoken', taskId, text: spoken });
		} else {
			this.publish(live, { type: 'task.spoken.failed', taskId });
			this.publish(live, { type: 'task.observation', observation: fallback });
		}
	}
	/** Toggle speaker playback without stopping text output or microphone capture. */
	setSpeakerEnabled(id: VoiceSessionId, enabled: boolean): void {
		const live = this.requireAttachedSession(id);
		live.provider.setSpeakerEnabled?.(enabled);
		live.speakerEnabled = enabled;
		this.publish(live, { type: 'speaker.updated', enabled });
	}
	isSpeakerEnabled(id: VoiceSessionId): boolean {
		return this.requireAttachedSession(id).speakerEnabled;
	}
	setScreenSharing(id: VoiceSessionId, enabled: boolean, capture?: VoiceScreenCapture): void {
		const live = this.requireAttachedSession(id);
		if (live.info.worker && (live.router || !this.workerTarget?.target.allowsScreenSharing?.(live.info.agentSessionId))) return;
		live.provider.setScreenSharing?.(enabled);
		if (enabled) live.screenSharing ??= { lifetime: new AbortController(), capture };
		else {
			live.screenSharing?.lifetime.abort();
			delete live.screenSharing;
		}
		this.publish(live, { type: 'screen-sharing.updated', enabled });
	}
	isScreenSharing(id: VoiceSessionId): boolean {
		return this.screenSharingSignal(id) !== undefined;
	}
	screenSharingSignal(id: VoiceSessionId): AbortSignal | undefined {
		return this.requireSession(id).screenSharing?.lifetime.signal;
	}
	captureSharedScreen(id: VoiceSessionId): Promise<Uint8Array> | undefined {
		const sharing = this.requireSession(id).screenSharing;
		return sharing?.capture?.(sharing.lifetime.signal);
	}
	/** Retain display-only progress while detached so a reconnect receives its latest state. */
	reportCallActivity(id: VoiceSessionId, activity: CallActivity): void {
		const live = this.requireSession(id);
		live.activity = { ...activity, tools: activity.tools.map(tool => ({ ...tool })) };
		this.publish(live, { type: 'call.activity', activity: live.activity });
	}
	currentCallActivity(id: VoiceSessionId): CallActivity | undefined {
		const activity = this.requireSession(id).activity;
		return activity && { ...activity, tools: activity.tools.map(tool => ({ ...tool })) };
	}
	currentCallResult(id: VoiceSessionId) {
		const { result, spokenResult } = this.requireSession(id);
		return result && {
			observation: this.resultForDisplay(result),
			spoken: spokenResult,
		};
	}
	pendingSpokenTaskIds(id: VoiceSessionId): readonly VoiceTaskId[] {
		return [...this.requireSession(id).pendingSpoken.keys()];
	}
	/**
	* Ask the provider to speak pending observations.
	* @param id - voice session.
	* @param policy - response policy.
	*/
	requestResponse(id: VoiceSessionId, policy: VoiceResponsePolicy): void {
		this.requireAttachedSession(id).provider.requestResponse(policy);
	}
	async classifyBusyInput(id: VoiceSessionId, input: BusyVoiceInput, signal?: AbortSignal) {
		const live = this.requireSession(id);
		if (!live.attached) return;
		const response = await live.provider.classifyBusyInput?.(input, signal);
		if (live.attached) return response;
	}
	async replyToBusyInput(id: VoiceSessionId, reply: BusyVoiceReply, signal?: AbortSignal) {
		const live = this.requireSession(id);
		if (!live.attached) return;
		const userNickname = this.workerTarget?.target.userNickname?.();
		const response = await live.provider.replyToBusyInput?.(userNickname ? { ...reply, userNickname } : reply, signal);
		if (live.attached) return response;
	}
	/**
	* Complete one admitted frontend command exactly once.
	* @param id - voice session.
	* @param callId - provider command call.
	* @param result - typed bridge result.
	*/
	completeTaskCommand(id: VoiceSessionId, callId: VoiceCommandCallId, result: TaskCommandResult): void {
		const live = this.requireSession(id);
		const record = live.commands.get(callId);
		if (record === void 0) throw new Error(`voice command call "${callId}" is not pending`);
		if (record.result !== void 0) throw new Error(`voice command call "${callId}" is already completed`);
		live.provider.completeTaskCommand(callId, result);
		record.result = result;
	}
	/** Submit one validated command from a non-provider frontend control. */
	submitTaskCommand(id: VoiceSessionId, call: TaskCommandCall): void {
		this.acceptTaskCommand(this.requireAttachedSession(id), call);
	}
	/** Route browser-typed text through the same transcript and task path as recognized speech. */
	submitText(id: VoiceSessionId, text: string): void {
		const value = text.trim();
		if (value === "") throw new Error("voice text submission requires non-empty text");
		const live = this.requireAttachedSession(id);
		if (live.provider.submitText) {
			live.provider.submitText(value);
			return;
		}
		const utteranceId = VoiceUtteranceId(`typed:${randomUUID()}`);
		live.provider.interruptResponse();
		this.publish(live, {
			type: "transcription.started",
			utteranceId
		});
		this.publish(live, {
			type: "transcription.completed",
			utteranceId,
			text: value
		});
		this.acceptTaskCommand(live, {
			id: VoiceCommandCallId(`typed:${randomUUID()}`),
			command: {
				type: "route_transcription",
				input: value
			}
		});
	}
	/**
	* Detach the browser while retaining the provider conversation for bounded reconnection.
	* @param id - voice session.
	*/
	detach(id: VoiceSessionId): void {
		const live = this.sessions.get(id);
		if (live === void 0 || !live.attached) return;
		live.attached = false;
		live.listeners.clear();
		for (const taskId of live.pendingSpoken.keys()) this.finishSpokenResult(live, taskId);
		this.ctx.emit("screen-voice/session-detached", live.info);
		try {
			live.provider.detachAudio?.();
			live.provider.interruptResponse();
		} catch (error) {
			this.ctx.logger.warn(error instanceof Error ? error : new Error(String(error)));
		}
		live.detachTimer = setTimeout(() => {
			delete live.detachTimer;
			this.close(id).catch((error) => {
				this.ctx.logger.warn(error instanceof Error ? error : new Error(String(error)));
			});
		}, this.reconnectGraceMs);
		live.detachTimer.unref();
	}
	/**
	* Final-close one provider conversation without disposing its Agent.
	* @param id - voice session.
	*/
	async close(id: VoiceSessionId, { source }: { source?: 'frontend' } = {}): Promise<void> {
		const live = this.sessions.get(id);
		if (live === void 0) return;
		if (source === 'frontend' && live.attached) {
			try {
				live.provider.interruptResponse();
			} catch (error) {
				this.ctx.logger.warn(error instanceof Error ? error : new Error(String(error)));
			}
		}
		if (!this.sessions.delete(id)) return;
		live.screenSharing?.lifetime.abort();
		if (live.detachTimer !== void 0) clearTimeout(live.detachTimer);
		for (const entry of live.pendingSpoken.values()) clearTimeout(entry.timeout);
		live.pendingSpoken.clear();
		live.attached = false;
		live.listeners.clear();
		this.ctx.emit("screen-voice/session-closed", live.info);
		(live.workerDriver ?? this.driver)?.closed?.(live.info);
		await live.provider.close();
	}
	publish(live: LiveSession, event: VoiceEvent): void {
		this.ctx.emit("screen-voice/session-event", live.info, event);
		(live.workerDriver ?? this.driver)?.event?.(live.info, event);
		for (const listener of live.listeners) try {
			listener(event);
		} catch (error) {
			this.ctx.logger.warn(error instanceof Error ? error : new Error(String(error)));
		}
	}
	reportError(id: VoiceSessionId, message: string) {
		this.publish(this.requireAttachedSession(id), { type: "error", message });
	}
	reportApprovalRequired(id: VoiceSessionId, approval: Approval) {
		this.publish(this.requireAttachedSession(id), {
			type: "approval.required",
			approval
		});
	}
	reportApprovalResolved(id: VoiceSessionId, approvalId: string, outcome?: string) {
		this.publish(this.requireAttachedSession(id), {
			type: "approval.resolved",
			approvalId,
			outcome
		});
	}
	acceptProviderEvent(live: LiveSession, event: VoiceProviderEvent): void {
		if (event.type === "closed") {
			for (const taskId of live.pendingSpoken.keys()) this.finishSpokenResult(live, taskId);
			this.publish(live, event);
			this.close(live.info.id).catch((error) => {
				this.ctx.logger.warn(error instanceof Error ? error : new Error(String(error)));
			});
			return;
		}
		if (!live.attached && event.type !== "task.command") return;
		if (event.type === 'task.spoken.updated') {
			if (!live.pendingSpoken.has(event.taskId) || !event.text.trim()) return;
			if (live.result?.taskId === event.taskId) live.spokenResult = event.text;
			this.publish(live, event);
			return;
		}
		if (event.type === 'task.spoken' || event.type === 'task.spoken.failed') {
			this.finishSpokenResult(live, event.taskId, event.type === 'task.spoken' ? event.text.trim() : undefined);
			return;
		}
		if (event.type !== "task.command") {
			if (event.type === 'output_audio.started') {
				this.publish(live, { type: 'speech.turn.started', enabled: live.speakerEnabled });
			}
			this.publish(live, event);
			return;
		}
		this.acceptTaskCommand(live, event.call);
	}
	acceptTaskCommand(live: LiveSession, call: TaskCommandCall): void {
		const fingerprint = commandFingerprint(call);
		const existing = live.commands.get(call.id);
		if (existing === void 0) {
			if (live.commands.size >= this.maxCommandCalls) {
				for (const [id, record] of live.commands) {
					if (record.result === undefined) continue;
					live.commands.delete(id);
					break;
				}
			}
			if (live.commands.size >= this.maxCommandCalls) {
				live.provider.completeTaskCommand(call.id, {
					kind: "rejected",
					code: "capacity_exceeded",
					message: `voice session already tracks ${String(this.maxCommandCalls)} command calls`
				});
				this.publish(live, { type: "error", message: "等待提交的语音消息过多，请稍候重试。" });
				return;
			}
			const record: CommandRecord = { fingerprint };
			live.commands.set(call.id, record);
			this.publish(live, {
				type: "task.command",
				call
			});
			return;
		}
		if (existing.fingerprint !== fingerprint) {
			this.publish(live, {
				type: "error",
				message: `voice command call "${call.id}" was reused with different arguments`
			});
			return;
		}
		if (existing.result !== void 0) live.provider.completeTaskCommand(call.id, existing.result);
	}
	requireSession(id: VoiceSessionId): LiveSession {
		const live = this.sessions.get(id);
		if (live === void 0) throw new Error(`voice session "${id}" is not open`);
		return live;
	}
	requireAttachedSession(id: VoiceSessionId): LiveSession {
		const live = this.requireSession(id);
		if (!live.attached) throw new Error(`voice session "${id}" is detached`);
		return live;
	}
	resolveProvider(): VoiceProvider {
		if (this.configuredProvider !== void 0) {
			const provider = this.providers.get(this.configuredProvider);
			if (provider === void 0) throw new Error(`configured voice provider "${this.configuredProvider}" is not registered`);
			if (!provider.available()) throw new Error(`configured voice provider "${this.configuredProvider}" is unavailable`);
			return provider;
		}
		const available = [...this.providers.values()].filter((provider) => provider.available());
		if (available.length !== 1) throw new Error(available.length === 0 ? "no usable voice provider is registered" : "multiple usable voice providers are registered; configure one explicitly");
		return available[0];
	}
};
function commandFingerprint(call: TaskCommandCall): string {
	const command = call.command;
	switch (command.type) {
		case "route_transcription": return JSON.stringify([command.type, command.input, command.continuationOf, command.continuationFallback, command.committed]);
		case "send_task_message": return JSON.stringify([
			command.type,
			command.taskId,
			command.message
		]);
		case "cancel_task": return JSON.stringify([command.type, command.taskId]);
		/* v8 ignore next -- closed-union exhaustiveness guard */
		default: return assertNever(command);
	}
}
/* v8 ignore next -- only reachable through the closed-union guard */
function assertNever(value: never): never {
	throw new Error(`unexpected task command: ${JSON.stringify(value)}`);
}
//#endregion
export { VoiceCommandCallId, VoiceResponseId, VoiceRuntime, VoiceRuntime as default, VoiceSessionId, VoiceTaskId, VoiceTaskMessageId, VoiceUtteranceId };

export type VoiceMemorySource = (agentSessionId: SessionId) => Promise<VoiceConversationMemory | undefined>

export interface Config {
  /** Provider id to use; defaults to the sole available registered provider. */
  readonly provider?: string
  /** Maximum pending and replayable frontend command calls retained per voice session. */
  readonly maxCommandCalls?: number
  /** Milliseconds a detached browser may reconnect to the same provider conversation. */
  readonly reconnectGraceMs?: number
}

interface LiveSession {
  readonly info: VoiceSessionInfo
  readonly workerDriver?: VoiceDriver
	readonly router: boolean
  readonly provider: VoiceProviderSession
  readonly listeners: Set<(event: VoiceEvent) => void>
  readonly commands: Map<VoiceCommandCallId, CommandRecord>
  attached: boolean
  speakerEnabled: boolean
	screenSharing?: { lifetime: AbortController; capture?: VoiceScreenCapture }
  activity?: CallActivity
  result?: TaskObservation
  spokenResult?: string
  readonly pendingSpoken: Map<VoiceTaskId, { observation: TaskObservation; timeout: NodeJS.Timeout }>
  detachTimer?: ReturnType<typeof setTimeout>
}

interface CommandRecord {
  readonly fingerprint: string
  result?: TaskCommandResult
}
