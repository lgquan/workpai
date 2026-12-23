import type * as React from 'react';
import type { Approval, CallActivity, OperationState, VoiceAudioProfile, VoiceEvent } from './voice-types.js';
import type { CallSettings } from './settings-types.js';

declare global {
  interface ClientMarkdownProps {
    text: string;
    streaming?: boolean;
    variant?: 'body' | 'compact';
    omitHtml?: boolean;
    labels: {
      code: {
        copyLabel: string;
        copiedLabel: string;
        toolbarLabels: { codeLabel: string; wrapLabel: string; unwrapLabel: string };
      };
      footnotes: string;
    };
  }
  interface ClientModuleRequire {
    (id: 'react'): typeof React;
    (id: '@deepseek-ai/dsh-client-ui-primitives'): {
      MarkdownText: React.ComponentType<ClientMarkdownProps>;
      Tooltip: React.ComponentType<{ label: string; side: 'bottom'; children?: React.ReactElement }>;
      IconCopyOutlineRegular: React.ComponentType;
      IconCheckOutlineRegular: React.ComponentType;
      useClipboardCopy(text: string): { copied: boolean; onCopy(): void };
      Switch: React.ComponentType<{ label: string; checked: boolean; disabled?: boolean; className?: string; onChange(checked: boolean): void }>;
    };
  }
  type ClientVoiceSocket = Pick<WebSocket, 'binaryType' | 'readyState' | 'addEventListener' | 'removeEventListener' | 'send' | 'close'>;
  interface Window {
    screenVoiceNative?: { readonly logoUrl?: string; setCompact(compact: boolean): void; setOperating?(active: boolean, returnFocus?: boolean, paused?: boolean): void; close(): void };
    isWorkPaiGlobalRouter?(sessionId: string): boolean;
    screenVoiceDesktop?: {
      open(sessionId: string): Promise<void | 'active-call'>;
      openSocket(sessionId: string): ClientVoiceSocket;
      readAloud?(sessionId: string, signal: AbortSignal): AsyncIterable<import('./read-aloud.js').ReadAloudFrame>;
      readMessage?(sessionId: string, messageId: string, signal: AbortSignal): AsyncIterable<import('./read-aloud.js').ReadAloudFrame>;
      onCallChanged?(listener: (sessionId: string | null) => void): () => void;
    };
    __ModuleLoader__: { load(definition: { id: string; factory(require: ClientModuleRequire): ClientPlugin }): void };
  }
  interface ClientPlugin { inject: string[]; apply(ctx: ClientContext): () => void }
  interface ClientChatBlock { readonly kind: string; readonly text?: string }
  interface ClientChatNode {
    readonly kind: string;
    readonly data: {
      readonly status?: string;
      readonly step?: number;
      readonly blocks?: readonly ClientChatBlock[];
      readonly finalNode?: { readonly messageId?: string };
      readonly closing?: { readonly blocks?: readonly ClientChatBlock[]; readonly finalNode?: { readonly messageId?: string } } | null;
    };
  }
  interface LiveReplyActionsProps {
    sessionId: string;
    turn: number;
    useChat<T>(select: (snapshot: {
      locations: { getTurn(turn: number): readonly string[] };
      nodes: { values(): readonly ClientChatNode[]; get(key: string): ClientChatNode | undefined };
    }) => T): T;
  }
  type ClientChatRenderer = React.ComponentType<{ node: ClientChatNode }>;
  interface ClientChatEntry { component: ClientChatRenderer; readonly options: { readonly key?: string } }
  interface ClientContext {
    locale: {
      getSnapshot(): { active: string };
      subscribe(notify: () => void): () => void;
      resolveText(text: { zh: string; en: string }): string;
    };
    contextMenus?: {
      register(contribution: {
        id: string;
        target: 'sessionHeader';
        order: number;
        resolve(target: { sessionId: string }, signal: AbortSignal): Promise<readonly {
          id: string; label: string; icon?: { key: string }; run(): Promise<void>; failureLabel?: string;
        }[]>;
      }): () => void;
    };
    uiWorkspace: { openSession(id: string): void };
    sessions: { scope(id: string): unknown };
    conversation: { input: { for(scope: unknown): { notify(kind: 'error', message: string): void } } };
    slots: {
      entriesOfSlot?(name: 'conversation.chat.node'): readonly ClientChatEntry[];
      subscribe?(name: 'conversation.chat.node', update: () => void): () => void;
      inject(name: string, register: () => () => void): () => void;
      registerFactory?(options: { name: 'workPai.voice.liveReplyActions'; scope: 'root' }, component: React.ComponentType<LiveReplyActionsProps>): () => void;
      register(options: { name: 'contextMenu.icon'; key: string }, component: () => React.ReactNode): () => void;
      register(options: { name: 'settings.section.icon'; id: string; order: number }, component: (props: { size: number; active: boolean }) => React.ReactNode): () => void;
      register(options: { name: 'conversation.chat.assistant-actions'; id: string; order: number },
        component: (props: { sessionId?: string; messageId: string }) => React.ReactNode): () => void;
      register(options: { name: string; id: string; order: number; label?: () => string }, component: (props: { sessionId?: string }) => React.ReactNode): () => void;
    };
    remote: { credentials: {
      describe(refs: string[]): Promise<{ ok: boolean; value?: Record<string, { configured?: boolean }> }>;
      set(ref: string, value: string): Promise<{ ok: boolean }>;
    } };
  }
  interface ClientCaptionPart {
    text: string;
    provisional?: string;
  }
  interface ClientMessage {
    id: string;
    role: 'user' | 'assistant';
    text: string;
    live: boolean;
    captionParts?: ClientCaptionPart[];
    activityId?: string;
    spoken?: true;
    originalWhilePending?: true;
    displayOriginal?: true;
  }
  type ClientCallActivity = CallActivity;
  interface ClientSnapshot {
    state: 'off' | 'connecting' | 'listening' | 'speaking' | 'error';
    worker?: boolean;
    muted: boolean;
    microphoneUnavailable?: boolean;
    speakerEnabled: boolean;
    allowScreenSharing?: boolean;
    allowOperations?: boolean;
    allowDesktopControl?: boolean;
    desktopOnly?: boolean;
    desktopUnavailable?: string;
    callUnavailable?: string;
    operation?: OperationState;
    screenSharing: boolean;
    manualSubmitEnabled: boolean;
    spokenPendingTaskIds: readonly string[];
    messages: ClientMessage[];
    activities: ClientCallActivity[];
    approvals: Approval[];
    error: string | null;
  }
  interface ClientReady {
    type: 'ready';
    worker?: boolean;
    audio: VoiceAudioProfile;
    speakerEnabled?: boolean;
    allowScreenSharing?: boolean;
    allowOperations?: boolean;
    allowDesktopControl?: boolean;
    desktopOnly?: boolean;
    desktopUnavailable?: string;
    message?: string;
    screenSharing?: boolean;
    manualSubmitEnabled?: boolean;
    activity?: CallActivity;
    result?: { observation: import('./voice-types.js').TaskObservation; spoken?: string };
    spokenPendingTaskIds?: readonly string[];
  }
  type ClientVoiceEvent = VoiceEvent;
  type ClientSettings = CallSettings;
  interface ClientApiResult { ok: boolean; reason?: string }
}
