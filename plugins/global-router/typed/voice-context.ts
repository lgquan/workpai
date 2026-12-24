import { loadLegacy } from './legacy-loader.js';

type PageReference = { nearby: boolean; excerpt?: boolean } | undefined;
type FollowupChannel = 'desktop' | 'wechat';
interface VoiceContext {
  bind(input: unknown): unknown;
  claim(sessionId: string, requestId: string, text: string): unknown;
  endCall(callId: string): void;
  close(): void;
}
interface LegacyModule {
  voiceRequestPrefix: string;
  voicePageReference(text: string): PageReference;
  shouldAttachVoiceScreenshot(text: string): boolean;
  voiceGuidance: string;
  createVoiceContext(current: (sessionId: string) => unknown, workspaceFor: (conversationId: string) => unknown): VoiceContext;
}
const legacy = await loadLegacy<LegacyModule>('../voice-context.legacy.mjs');
export const voiceRequestPrefix = legacy.voiceRequestPrefix;
export const voicePageReference = legacy.voicePageReference;
export const shouldAttachVoiceScreenshot = legacy.shouldAttachVoiceScreenshot;
export const voiceGuidance = legacy.voiceGuidance;
export const createVoiceContext = legacy.createVoiceContext;
export type { FollowupChannel, PageReference, VoiceContext };
