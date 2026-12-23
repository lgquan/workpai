/** Structural ports for the host services this plugin actually consumes. */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import type { VoiceRuntime } from './voice-runtime.js';
import type { VoiceEvent, VoiceSessionInfo } from './voice-types.js';

export type Disposer = () => void;
export interface ModelSelection { provider: string; model: string; reasoningEffort?: string }
interface HostContentBlock { readonly type: string; readonly offloaded?: boolean }
export interface HostUserMessageEvent {
  readonly type: 'user/message';
  readonly seq: number;
  readonly data: { readonly source?: { readonly rpcId?: string }; readonly content: readonly HostContentBlock[] };
}
export interface HostSession {
  readonly id: string;
  readonly surface?: { readonly nodes: readonly number[] };
  deriveEventMessage?(event: HostUserMessageEvent): { readonly content: readonly HostContentBlock[] } | null;
  append?(type: 'image/offload', data: { targets: { seq: number; imageIndexes: number[] }[] }): unknown;
}
export type AgentStatus = 'idle' | 'running';
export interface Agent {
  readonly id: string;
  readonly session?: HostSession;
  readonly status?: AgentStatus;
  readonly inbox?: {
    readonly nextTurn: readonly InboxMessage[];
    remove?(messageId: string): boolean;
  };
  cancel?(cause: { readonly kind: 'user' }, options: { readonly keepInbox: true }): void;
  model?: { current?(): ModelSelection | undefined };
}
export interface AgentsPort {
  get?(id: string): Agent | undefined;
  turnBoundaryOf?(session: HostSession): { readonly openTurnStartSeq: number | null; readonly lastTurn: number };
}
export interface InboxMessage { readonly id?: string; source?: { rpcId?: string }; readonly content?: readonly HostContentBlock[] }
export type PromptContent = ({ type: 'text'; text: string } | { type: 'image'; mediaType: 'image/png'; data: string; name: string })[];
export interface SessionControllerPort {
  prompt(request: { requestId: string; sessionId: string; mode: 'queue'; content: PromptContent }, signal: AbortSignal): Promise<unknown>;
  projections?(request: { sessionId: string }, signal: AbortSignal): Promise<{
    kind?: 'sequenced' | 'migration-required';
    values?: {
      modelSelection?: { pending?: ModelSelection; lastUsed?: ModelSelection };
      turnOutline?: unknown;
    };
  } | null>;
  selectModel?(request: ModelSelection & { sessionId: string }): Promise<unknown>;
}
export interface WebServerPort {
  getOrigin(): string;
  register(route: { kind: 'exact'; path: string; handler(req: IncomingMessage, res: ServerResponse): void | Promise<void> }): Disposer;
  registerUpgrade(route: { path: string; handler(request: IncomingMessage, socket: Duplex, head: Buffer): void }): Disposer;
}
export interface ConnectionPort {
  requestRejection?(request: IncomingMessage): number | undefined;
  admit?(request: IncomingMessage): { rejection: number } | { peer: { principal: { kind: string } } };
  authenticatedUrl(url: string): string;
}
export interface HostServices {
  attachments: { saveImage(input: { data: Uint8Array; mediaType: string; name: string }): Promise<AttachmentRef> };
  agents: AgentsPort;
  agentDefaultModel: { currentSelection(): ModelSelection };
  sessionController: SessionControllerPort;
  systemPrompt: {
    context(contribution: {
      name: string;
      order: number;
      required?: boolean;
      text(context: { agent?: Agent; signal?: AbortSignal }): string;
    }): Disposer;
  };
  screenVoice: VoiceRuntime;
  connection: ConnectionPort;
  webServer: WebServerPort;
  tools: { register(tool: unknown): Disposer };
}
export interface AttachmentRef { attachmentId: string; [key: string]: unknown }
export interface ToolRun { agent?: { session?: { id?: string; header?: { id?: string; delegationDepth?: number } } } }
export interface ApprovalRequest { id?: string; toolName?: string; callId?: string }
export interface ApprovalDecision { id?: string; outcome?: string }
export type SessionEvent =
  | HostUserMessageEvent
  | { type: 'approval/asked'; data: ApprovalRequest }
  | { type: 'approval/decided'; data: ApprovalDecision }
  | { type: 'step/start' | 'step/end'; data: { turn: number; step: number } }
  | { type: 'tool/call'; data: { turn: number; step: number; callId: string; name: string } }
  | { type: 'tool/result'; data: { turn: number; step: number; message: { toolCallId: string; isError?: boolean }; error?: { code?: string; reason?: string } } }
  | { type: 'assistant/message'; data: { turn: number; step: number; message: { id?: string; content: readonly { type: string; text?: string }[] }; interrupted?: boolean } }
  | { type: 'llm/retry' | 'llm/retry-started'; data: { turn: number; step: number } }
  | { type: 'turn/end'; data?: { turn?: number; reason?: { kind: string } }; turn?: number };
export interface LlmChunk { type: string; text?: string; name?: string; id?: string; index?: number; blockType?: string; block?: { type: string; text?: string }; reason?: { kind: string } | string }
export interface HostHooks {
  'agent/status': (event: { agent: Agent; status: AgentStatus }) => void;
  'agent/inbox/claimed': (event: { agent: Agent; message: InboxMessage; turn: number }) => void;
  'agent/inbox/discarded': (event: { message: InboxMessage }) => void;
  'agent/disposed': (event: { agent: Agent }) => void;
  'agent/turn-stopping': (event: { agent: Agent; turn: number; signal: AbortSignal }) => void;
  'session/event': (session: HostSession, event: SessionEvent) => void;
  'screen-voice/session-opened': (session: VoiceSessionInfo) => void;
  'screen-voice/session-closed': (session: VoiceSessionInfo) => void;
  'screen-voice/session-event': (session: VoiceSessionInfo, event: VoiceEvent) => void;
  'system-prompt/assemble': (assembly: { sections: { name: string; text: string }[] }, context: { agent?: Agent }, next: () => unknown) => unknown;
  'llm/stream': (options: {
    sessionId?: string;
    purpose?: unknown;
    signal?: AbortSignal;
    tools?: readonly unknown[];
    toolHistory?: {
      tools: readonly unknown[];
      updates: readonly { additions: readonly unknown[] }[];
    };
  }, next: () => AsyncIterable<LlmChunk>) => AsyncIterable<LlmChunk>;
  'tools/execute': (execution: { agent: Agent; name: string; signal: AbortSignal }, next: () => Promise<unknown>) => Promise<unknown>;
}
export interface PluginContext extends Partial<HostServices> {
  get?<K extends keyof HostServices>(name: K): HostServices[K] | undefined;
  on?<K extends keyof HostHooks>(name: K, handler: HostHooks[K]): Disposer;
  logger?: { info?(message: string): void };
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    screenVoice: VoiceRuntime;
    webServer: WebServerPort;
    connection?: ConnectionPort;
    settings: { configure(config: { auto: boolean }, fiber: unknown): Disposer };
  }
  interface Events {
    'screen-voice/session-opened'(session: VoiceSessionInfo): void;
    'screen-voice/session-closed'(session: VoiceSessionInfo): void;
    'screen-voice/session-detached'(session: VoiceSessionInfo): void;
    'screen-voice/session-event'(session: VoiceSessionInfo, event: VoiceEvent): void;
  }
}
