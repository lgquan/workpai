import { z } from 'zod';

const configuration = z.object({ model: z.string(), endpoint: z.string(), workspace: z.string() });
export const settingsInput = configuration.extend({ apiKey: z.string() });
export const sendInput = z.object({ text: z.string(), conversationId: z.string().nullable() });
const usage = z.object({
  inputTokens: z.int().nonnegative().optional(),
  outputTokens: z.int().nonnegative().optional(),
  cacheReadTokens: z.int().nonnegative().optional(),
  cacheWriteTokens: z.int().nonnegative().optional(),
});
const message = z.looseObject({
  role: z.enum(['user', 'assistant']), text: z.string(), usage: usage.optional(),
});
export const savedState = z.looseObject({
  settings: configuration.extend({ key: z.string().optional(), keyOrigin: z.string().optional() }),
  conversations: z.array(z.looseObject({
    id: z.string(), sessionId: z.string(), title: z.string(), updatedAt: z.number().optional(),
    messages: z.array(message),
  })),
});

export type Usage = z.infer<typeof usage>;
export type SavedState = z.infer<typeof savedState>;
export type SettingsInput = z.infer<typeof settingsInput>;
export type SendInput = z.infer<typeof sendInput>;
export type VisibleState = {
  settings: z.infer<typeof configuration> & { hasApiKey: boolean };
  conversations: SavedState['conversations'];
};
export type SentState = VisibleState & { conversationId: string };

export interface DesktopApi {
  load(): Promise<VisibleState>;
  saveSettings(input: SettingsInput): Promise<VisibleState>;
  pickWorkspace(): Promise<string | undefined>;
  send(input: SendInput): Promise<SentState>;
  openLink(href: string): Promise<void>;
  onReply(listener: (chunk: string) => void): () => void;
}

// These schemas describe only the JSON messages on the Node IPC channel.
const launch = configuration.extend({
  endpoint: z.string().optional(),
  apiKey: z.string().optional(),
  searchEndpoint: z.string().optional(),
  searchApiKey: z.string().optional(),
});
const result = z.object({ sessionId: z.string(), text: z.string(), usage: usage.optional() });
export const workerRequest = z.discriminatedUnion('type', [
  z.object({ type: z.literal('close') }),
  z.object({ type: z.literal('send'), text: z.string(), sessionId: z.string().optional(), settings: launch }),
]);
export const workerReply = z.discriminatedUnion('type', [
  z.object({ type: z.literal('chunk'), text: z.string() }),
  z.object({ type: z.literal('error'), message: z.string() }),
  z.object({ type: z.literal('result'), result }),
]);

export type LaunchSettings = z.infer<typeof launch>;
export type WorkerRequest = z.infer<typeof workerRequest>;
export type WorkerReply = z.infer<typeof workerReply>;
export type RuntimeResult = z.infer<typeof result>;
export type OnChunk = (chunk: string) => void;

export interface Runtime<Settings = LaunchSettings> {
  send(request: { text: string; sessionId?: string; settings: Settings }, onChunk?: OnChunk): Promise<RuntimeResult>;
  close(): Promise<void>;
}
