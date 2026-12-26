import { z } from 'zod';
import type { WorkerCompletion } from './worker-completion.js';

// JSON is the common denominator of Electron and the separately shipped Node runtime.
// The gateway and browser adapters validate their own application-specific payloads.
const headers = z.array(z.tuple([z.string(), z.string()]));
const id = z.string();
const message = z.string();
const failure = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('carrier'), message }),
  z.object({ kind: z.literal('remote'), message, code: z.string(), details: z.unknown().optional() }),
]);
const fetchRequest = z.object({ url: z.string(), method: z.string(), headers, hasBody: z.boolean() });
const fetchResponse = z.object({ status: z.number(), statusText: z.string(), headers, body: z.boolean() });

export const toHost = z.discriminatedUnion('type', [
  z.object({ type: z.literal('shutdown') }),
  z.object({ type: z.literal('host-ping'), id: z.number() }),
  z.object({ type: z.literal('desktop-idle-result'), id, idle: z.boolean() }),
  z.object({ type: z.literal('crypto-response'), cryptoId: id, value: z.string().optional(),
    error: z.string().optional(), code: z.string().optional() }),
  z.object({ type: z.literal('browser-check-response'), id, result: z.unknown().optional(), error: z.string().optional() }),
  z.object({ type: z.literal('browser-check-approval'), id, approvalId: id, details: z.unknown().optional() }),
  z.object({ type: z.literal('boot'), id }),
  z.object({ type: z.literal('fetch'), id, request: fetchRequest }),
  z.object({ type: z.literal('stream'), id, endpoint: z.string(), payload: z.unknown().optional(), hasUplink: z.boolean() }),
  z.object({ type: z.literal('request-chunk'), id, bytes: z.string() }),
  z.object({ type: z.literal('request-error'), id, message }),
  z.object({ type: z.literal('uplink'), id, value: z.unknown().optional() }),
  z.object({ type: z.enum(['cancel', 'pull', 'request-end', 'uplink-end']), id }),
]);

export const toDesktop = z.discriminatedUnion('type', [
  z.object({ type: z.literal('host-pong'), id: z.number() }),
  z.object({ type: z.literal('desktop-idle-watch'), id, enabled: z.boolean() }),
  z.object({ type: z.literal('project-followup'), text: z.string() }),
  z.object({ type: z.literal('worker-completed'), notice: z.object({
    conversationId: z.string().min(1).max(256), title: z.string().max(128).optional(), preview: z.string().max(320).optional(),
  }) }),
  z.object({ type: z.literal('crypto-request'), cryptoId: id, operation: z.string(), value: z.unknown().optional() }),
  z.object({ type: z.literal('browser-check-request'), id, request: z.unknown() }),
  z.object({ type: z.literal('browser-check-cancel'), id }),
  z.object({ type: z.literal('browser-check-decision'), id, approvalId: id, allowed: z.boolean() }),
  z.object({ type: z.literal('boot'), id, injections: z.array(z.unknown()) }),
  z.object({ type: z.literal('response'), id, response: fetchResponse }),
  z.object({ type: z.literal('item'), id, value: z.unknown().optional() }),
  z.object({ type: z.literal('error'), id, failure }),
  z.object({ type: z.enum(['request-pull', 'opened', 'ready', 'end']), id }),
]);

export type HostMessage = z.infer<typeof toHost>;
export type DesktopMessage = z.infer<typeof toDesktop>;
export type Failure = z.infer<typeof failure>;
export type Frame =
  | { type: 'item'; value: unknown; failure?: undefined }
  | { type: 'end'; value?: undefined; failure?: undefined }
  | { type: 'error'; value?: undefined; failure: Failure };
export interface CredentialCrypto {
  encrypt(value: string): Promise<string>;
  decrypt(value: string): Promise<string>;
}
export type SystemPaths = Partial<Record<'desktop' | 'downloads' | 'documents' | 'pictures' | 'videos' | 'music', string>>;
export type BrowserApproval = (details: unknown, signal: AbortSignal) => Promise<boolean>;
export type BrowserRequest = (request: unknown, signal: AbortSignal, approve?: BrowserApproval) => Promise<unknown>;

export interface DesktopNotifications {
  notifyProject(text: string): void;
  notifyCompletion(notice: WorkerCompletion): void;
}

export interface HostOptions extends DesktopNotifications {
  dataRoot: string;
  desktopPath?: string;
  systemPaths: SystemPaths;
  watchIdle(id: string, enabled: boolean): void;
  credentialCrypto: CredentialCrypto;
  checkBrowser: BrowserRequest;
  controlBrowser: BrowserRequest;
  captureTestWindow?: BrowserRequest;
}
export interface HostRuntime {
  boot(): unknown[] | Promise<unknown[]>;
  idleResult(id: string, idle: boolean): void | Promise<void>;
  close(): Promise<void>;
  fetch(request: Request): Promise<Response>;
  openStream(endpoint: string, payload: unknown, uplink: ReadableStream<unknown> | undefined, signal: AbortSignal):
    StreamSource | Promise<StreamSource>;
  streamFailure(error: unknown): { code: string; message: string; details?: unknown };
}
export type StreamSource = AsyncIterable<unknown> | AsyncIterator<unknown>;

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
