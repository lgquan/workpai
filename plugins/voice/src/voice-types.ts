type SessionId = string;

export type VoiceSessionId = string

/** A single PNG for the current, revocable sharing period. */
export type VoiceScreenCapture = (signal: AbortSignal) => Promise<Uint8Array>

export type VoiceTaskId = string

export type VoiceUtteranceId = string

export type VoiceResponseId = string

export type VoiceCommandCallId = string

export type VoiceTaskMessageId = string

export type VoiceInteractionMode = 'speech-shell' | 'frontend-agent'

export type VoiceTtsFailureCode = 'FREE_TIER_ONLY' | 'NO_AUDIO' | 'UNAVAILABLE' | 'NOT_CONFIGURED'

export interface VoiceConversationItem {
  readonly role: 'user' | 'assistant'
  readonly text: string
}

export interface VoiceConversationMemory {
  readonly items: readonly VoiceConversationItem[]
}

export interface VoiceAudioProfile {
  readonly inputSampleRate: number
  readonly outputSampleRate: number
  readonly format: 'pcm_s16le'
  readonly playbackRate?: number
}

export type VoiceResponsePolicy = { readonly kind: 'automatic' }

export type TaskCommand =
  | { readonly type: 'route_transcription'; readonly input: string; readonly continuationOf?: VoiceUtteranceId; readonly continuationFallback?: boolean; readonly committed?: true }
  | { readonly type: 'send_task_message'; readonly taskId: VoiceTaskId; readonly message: string }
  | { readonly type: 'cancel_task'; readonly taskId: VoiceTaskId }

export interface TaskCommandCall {
  readonly id: VoiceCommandCallId
  readonly command: TaskCommand
}

export type TaskCommandResult =
  | { readonly kind: 'accepted'; readonly taskId: VoiceTaskId }
  | { readonly kind: 'handled' }
  | {
    readonly kind: 'rejected'
    readonly code: 'invalid_command' | 'task_active' | 'task_not_found' | 'task_not_active' | 'backend_unavailable' | 'capacity_exceeded'
    readonly message: string
  }

export const MAX_BUSY_INTERACTIONS = 12

export interface BusyVoiceInput {
  readonly text: string
  readonly project?: true
  readonly task: { readonly detail: string; readonly question?: string }
  readonly hasChatHistory: boolean
  readonly interactions?: readonly BusyVoiceInteraction[]
  readonly recentTurns?: BusyVoiceHistory
}

export type BusyVoiceIntent = 'status' | 'task' | 'chat' | 'clarify' | 'current-task' | 'stop-speech' | 'stop-task'

export interface BusyVoiceInteraction {
  readonly intent: BusyVoiceIntent
  readonly user: string
  readonly assistant: string
}

export type BusyVoiceHistory = readonly { readonly user: string; readonly assistant: string }[]

export type BusyVoiceStatus = 'approval' | 'thinking' | 'responding' | 'searching' | 'tool' | 'running' | 'ended' | 'unknown'

export type BusyVoiceFact =
  | { readonly type: 'status'; readonly phase: BusyVoiceStatus | ProjectVoiceActivity['phase']; readonly taskQuestion?: string; readonly searchResultReceived?: true }
  | { readonly type: 'receipt'; readonly queued: boolean }
  | { readonly type: 'clarify' }
  | { readonly type: 'current-task' }

export type BusyVoiceReply = { readonly utteranceId: VoiceUtteranceId; readonly userNickname?: string } & (
  | { readonly kind: 'fixed'; readonly text: string }
  | { readonly kind: 'grounded'; readonly text: string; readonly fact: BusyVoiceFact; readonly history?: BusyVoiceHistory; readonly taskId?: VoiceTaskId }
  | { readonly kind: 'chat'; readonly text: string; readonly history: BusyVoiceHistory; readonly taskId?: VoiceTaskId }
)

export interface VoiceTaskMessage {
  readonly id: VoiceTaskMessageId
  readonly text: string
  /** Current user question provided as background for the spoken answer. */
  readonly question?: string
}

export interface VoiceUtteranceStart {
  readonly utteranceId: VoiceUtteranceId
  readonly role: 'user' | 'assistant'
  readonly responseId?: VoiceResponseId
}

export interface VoiceUtteranceEnd {
  readonly utteranceId: VoiceUtteranceId
  readonly role: 'user' | 'assistant'
  readonly text: string
  readonly state: 'completed' | 'interrupted'
  readonly responseId?: VoiceResponseId
}

export interface VoiceTaskDelegated {
  readonly taskId: VoiceTaskId
  readonly taskSessionId: SessionId
  readonly input: string
}

export interface VoiceTaskSessionBound {
  readonly taskSessionId: SessionId
}

export type VoiceTaskStatus = 'accepted' | 'queued' | 'running' | 'waiting-user' | 'completed' | 'failed' | 'cancelled' | 'interrupted'

export interface VoiceAgentBindingState {
  readonly voiceConversationId: SessionId
  readonly agentSessionId: SessionId
  readonly workspacePath?: string
  readonly lastTaskId?: VoiceTaskId
  readonly lastUsedAt: number
  readonly status: 'idle' | VoiceTaskStatus
}

export type VoiceTaskEventType = 'progress' | 'result' | 'warning' | 'error' | 'question'

export interface ToolProgressContext {
  readonly toolName: string
  readonly action: 'mutate' | 'execute' | 'search' | 'inspect' | 'other'
}

export interface TaskObservation {
  readonly taskId: VoiceTaskId
  readonly status: VoiceTaskStatus
  readonly taskTurn?: number
  readonly type?: VoiceTaskEventType
  readonly detail?: string
  readonly channel?: 'STATUS' | 'COMPLETE'
  readonly voiceMessage?: VoiceTaskMessage
  readonly spokenPending?: boolean
  readonly displayOriginal?: true
  readonly showOriginalWhilePending?: true
  readonly announcement?: string
  readonly progressContext?: ToolProgressContext
  readonly reason?: string
}

export type CallActivityPhase = 'queued' | 'thinking' | 'responding' | 'tool' | 'approval' | 'completed' | 'interrupted' | 'failed'

export interface CallToolActivity {
  id: string
  name: string
  status: 'running' | 'completed' | 'failed' | 'interrupted'
}

/** Display-only host progress. Never submitted to speech synthesis. */
export interface CallActivity {
  id: string
  turn?: number
  replyId?: string
  phase: CallActivityPhase
  /** Request start time in Unix milliseconds; optional for older clients/events. */
  startedAt?: number
  reasoning: string
  tools: CallToolActivity[]
  detail?: string
}

export type VoiceProviderEvent =
  | { readonly type: 'audio.manual_submit'; readonly enabled: boolean }
  | { readonly type: 'transcription.started'; readonly utteranceId: VoiceUtteranceId }
  | { readonly type: 'transcription.continued'; readonly previousUtteranceId: VoiceUtteranceId; readonly utteranceId: VoiceUtteranceId; readonly withdraw?: true }
  | { readonly type: 'transcription.updated'; readonly utteranceId: VoiceUtteranceId; readonly text: string; readonly provisional?: string }
  | { readonly type: 'transcription.completed'; readonly utteranceId: VoiceUtteranceId; readonly text: string }
  | { readonly type: 'transcription.discarded'; readonly utteranceId: VoiceUtteranceId }
  | { readonly type: 'transcription.failed'; readonly utteranceId: VoiceUtteranceId; readonly message: string }
  | { readonly type: 'output_text.started'; readonly utteranceId: VoiceUtteranceId; readonly responseId: VoiceResponseId }
  | { readonly type: 'output_text.delta'; readonly utteranceId: VoiceUtteranceId; readonly responseId: VoiceResponseId; readonly text: string }
  | { readonly type: 'output_text.done'; readonly utteranceId: VoiceUtteranceId; readonly responseId: VoiceResponseId; readonly text: string }
  | { readonly type: 'output_audio.started'; readonly responseId: VoiceResponseId }
  | { readonly type: 'output_audio.delta'; readonly responseId: VoiceResponseId; readonly audio: Uint8Array }
  | { readonly type: 'output_audio.done'; readonly responseId: VoiceResponseId }
  | { readonly type: 'response.interrupted'; readonly responseId?: VoiceResponseId }
  | { readonly type: 'task.command'; readonly call: TaskCommandCall }
  | { readonly type: 'task.spoken'; readonly taskId: VoiceTaskId; readonly text: string }
  | { readonly type: 'task.spoken.updated'; readonly taskId: VoiceTaskId; readonly text: string }
  | { readonly type: 'task.spoken.failed'; readonly taskId: VoiceTaskId }
  | { readonly type: 'error'; readonly message: string; readonly recoverable?: true; readonly ttsCode?: VoiceTtsFailureCode }
  | { readonly type: 'closed'; readonly reason?: string }

export type OperationMode = 'hold' | 'continuous'
export type DesktopPointer = {
  type: 'desktop.pointer'
  kind: 'target' | 'move' | 'click' | 'scroll' | 'clear'
  x?: number
  y?: number
  landing?: { x: number; y: number }
} | {
  type: 'desktop.pointer'
  kind: 'annotation'
  shape: 'point' | 'circle' | 'box' | 'label'
  x: number
  y: number
  width: number
  height: number
  label: string
} | {
  type: 'desktop.pointer'
  kind: 'annotation'
  shape: 'clear'
}
export interface DesktopControlState {
  mode: 'desktop' | 'paused' | 'disconnected'
  activity?: 'thinking' | 'yielding' | 'interacting' | 'waiting'
  waitUntil?: number
  pending?: number
  transcriptionUnavailable?: true
  needsCorrection?: true
  openingAudio?: number
}
export type OperationState = {
  type: 'operation.state'
  active: boolean
  mode: OperationMode
  message: string
  target?: string
  stopped?: boolean
  desktop?: DesktopControlState
}
export type VoiceEvent = VoiceProviderEvent | OperationState | DesktopPointer
  | { type: 'call.availability'; desktopOnly: boolean; message?: string }
  | { type: 'call.activity'; activity: CallActivity }
  | { type: 'speaker.updated'; enabled: boolean }
  | { type: 'screen-sharing.updated'; enabled: boolean }
  | { type: 'speech.turn.started'; enabled: boolean }
  | { type: 'approval.required'; approval: Approval }
  | { type: 'approval.resolved'; approvalId: string; outcome?: string }
  | { type: 'response.interrupt.requested'; source: 'frontend' }
  | { readonly type: 'task.observation'; readonly observation: TaskObservation }

export interface VoiceProviderSession {
  readonly audio: VoiceAudioProfile
  readonly interactionMode: VoiceInteractionMode
  /** Begin a manually committed push-to-talk utterance. */
  beginManualUtterance(): void
  appendAudio(audio: Uint8Array): void
  /** Drain detection for audio already received, without finishing a live utterance. */
  drainAudio?(): Promise<void>
  submitText?(text: string): void
  commitAudio(onEmpty?: () => void): void
  finishAudio?(): void
  resolveContinuation?(utteranceId: VoiceUtteranceId, withdrawn: boolean): void
  detachAudio?(): void
  isManualSubmitEnabled?(): boolean
  interruptResponse(): void
  setSpeakerEnabled?(enabled: boolean): void
  setScreenSharing?(enabled: boolean): void
  playbackEnded(): void
  isTaskNarrationBlocked?(taskId: VoiceTaskId): boolean
  appendTaskSpeechText?(taskId: VoiceTaskId, text: string, bySentence?: boolean): void
  resetTaskSpeech?(taskId: VoiceTaskId): void
  beginReadAloud?(taskId: string): ReadAloudOutput | undefined
  cancelReadAloud?(): void
  appendTaskObservation(event: TaskObservation): void
  discardTaskOutput?(taskId: VoiceTaskId): void
  classifyBusyInput?(input: BusyVoiceInput, signal?: AbortSignal): Promise<BusyVoiceIntent | undefined>
  replyToBusyInput?(reply: BusyVoiceReply, signal?: AbortSignal): Promise<string | undefined>
  requestResponse(policy: VoiceResponsePolicy): void
  completeTaskCommand(callId: VoiceCommandCallId, result: TaskCommandResult): void
  close(): Promise<void>
}

export interface VoiceProvider {
  readonly id: string
  available(): boolean
  connect(input: {
    readonly voiceSessionId: VoiceSessionId
    readonly agentSessionId: SessionId
    readonly worker?: true
    readonly transcriptionOnly?: true
    readonly projectBusyRouting?: true
    readonly signal?: AbortSignal
    readonly memory?: VoiceConversationMemory
    readonly emit: (event: VoiceProviderEvent) => void
  }): Promise<VoiceProviderSession>
}

export interface VoiceSessionInfo {
  readonly id: VoiceSessionId
  readonly agentSessionId: SessionId
  readonly worker?: true
  readonly audio: VoiceAudioProfile
  readonly interactionMode: VoiceInteractionMode
}
export interface Approval { id: string; action: string }

export interface VoiceDriver { opened?(session: VoiceSessionInfo): void; closed?(session: VoiceSessionInfo): void; event?(session: VoiceSessionInfo, event: VoiceEvent): void }

export type WorkerSpeechUpdate = { type: 'text'; id: string; text: string } | { type: 'reset' }

export interface ReadAloudOutput {
  append(text: string): void
  finish(): void
}

export interface WorkerVoiceTarget {
  isWorker(sessionId: string): boolean
  userNickname?(): string
  allowsScreenSharing?(sessionId: string): boolean
  project?: {
    matches(sessionId: string): boolean
    readActivity(sessionId: string): Promise<ProjectVoiceActivity | undefined>
    stop(sessionId: string, taskId: string, signal: AbortSignal): Promise<boolean>
    withdraw?(sessionId: string, taskId: string, signal: AbortSignal): Promise<boolean>
  }
  submit(sessionId: string, request: { id: string; text: string; replyGuidance: string; signal: AbortSignal;
    captureSignal?: AbortSignal; onAccepted?: (queued: boolean) => void; onSpeech?: (update: WorkerSpeechUpdate) => void }): Promise<{
    status: 'completed' | 'failed'; text?: string; replyId?: string; message?: string
  }>
}

export interface ProjectVoiceActivity {
  id: string
  phase: 'queued' | 'approval' | 'question' | 'tool' | 'model' | 'stopping' | 'running' | 'waiting-workspace-write'
  question?: string
}
