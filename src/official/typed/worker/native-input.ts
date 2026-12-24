import type { AttachmentAdmissionPart, AttachmentStore, FileAttachmentRef, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment';
import type { FileUploadReceiptId, FileUploads, StagedAttachment } from '@deepseek-ai/dsh-client-file-upload';
import type { PluginRecord, SessionEvent } from '@deepseek-ai/dsh-session';
import type { ProjectionDefinition, SessionProjectionSummaryExcluded } from '@deepseek-ai/dsh-session-projection';
import { z } from 'zod';
import { maxFileBytes } from '../../attachment-constraints.mjs';
import { WorkerError } from './errors.js';

export const retryEvent = 'plugin:workpai/model-retry';
export const healthEvent = 'plugin:workpai/run-health';
const healthSchema = z.string().nullable();
const healthRecord = z.object({ code: healthSchema });
const retrySchema = z.enum([
  'retry', 'headers-timeout', 'idle-timeout', 'connection-failed', 'stream-interrupted', 'output-limit',
]).nullable();
const retryRecord = z.object({ reason: retrySchema });
export type RetryReason = z.infer<typeof retrySchema>;

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    [healthEvent]: z.infer<typeof healthRecord>;
    [retryEvent]: z.infer<typeof retryRecord>;
  }
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    workPaiRunHealth: SessionProjectionSummaryExcluded<string> | null;
    workPaiModelRetry: SessionProjectionSummaryExcluded<NonNullable<RetryReason>> | null;
  }
}

export const runHealthProjection = {
  key: 'workPaiRunHealth', stateVersion: 1, stateSchema: healthSchema, init: () => null,
  apply(state, event: SessionEvent | PluginRecord) {
    if (event.type === 'turn/start' || event.type === 'turn/end') return null;
    return event.type === healthEvent ? healthRecord.parse(event.data).code : state;
  },
  wire: { viewSchema: healthSchema, view: state => state, summary: false },
} satisfies ProjectionDefinition<'workPaiRunHealth', string | null>;

export const modelRetryProjection = {
  key: 'workPaiModelRetry', stateVersion: 1, stateSchema: retrySchema, init: () => null,
  apply: (state, event: SessionEvent | PluginRecord) =>
    event.type === retryEvent ? retryRecord.parse(event.data).reason : state,
  wire: { viewSchema: retrySchema, view: state => state, summary: false },
} satisfies ProjectionDefinition<'workPaiModelRetry', RetryReason>;

export async function* fileChunks(request: Pick<Request, 'body' | 'signal'>): AsyncGenerator<Uint8Array> {
  let bytes = 0;
  if (!request.body) throw new WorkerError('请选择要发送的文件。');
  for await (const chunk of request.body) {
    request.signal.throwIfAborted();
    bytes += chunk.byteLength;
    if (bytes > maxFileBytes) throw new WorkerError('单个附件超过 24 MiB，请拆分后重新上传。');
    yield chunk;
  }
}

type InlineImage = { type: 'image'; data: string; mediaType: string };
type PromptPart = { type: 'text'; text: string } | InlineImage | { type: 'file'; receiptId: string };
type PromptAgent = Pick<Parameters<FileUploads['resolve']>[0], 'session'>;

interface PromptView {
  direct: boolean;
  agent: PromptAgent;
  uploads: ReadonlyMap<string, FileAttachmentRef>;
}

interface PromptServices {
  // DSH checks the claimed media type during admission, after all parts and receipts have been read.
  attachments: {
    admitPromptContent(parts: readonly (AttachmentAdmissionPart | InlineImage)[]): ReturnType<AttachmentStore['admitPromptContent']>;
    isAttachmentError(error: unknown): boolean;
  };
  // The transient Worker agent owns the exact Session used as the DSH receipt key.
  fileUploads: { resolve(agent: PromptAgent, receiptId: string): StagedAttachment | undefined };
}

function isPromptPart(value: unknown): value is PromptPart {
  if (!value || typeof value !== 'object' || !('type' in value)) return false;
  if (value.type === 'text') return 'text' in value && typeof value.text === 'string';
  if (value.type === 'image') return 'data' in value && typeof value.data === 'string'
    && 'mediaType' in value && typeof value.mediaType === 'string';
  return value.type === 'file' && 'receiptId' in value && typeof value.receiptId === 'string';
}

export async function readPrompt(content: unknown, view: PromptView, { attachments, fileUploads }: PromptServices) {
  if (!Array.isArray(content) || !content.length) throw new WorkerError('请输入消息或添加附件。');
  const parts: unknown[] = content;
  const text: string[] = [];
  const images: (InlineImage | Extract<StagedAttachment, { type: 'image' }>)[] = [];
  const files: FileAttachmentRef[] = [];
  const imageReceipts = new Set<FileUploadReceiptId>();
  for (const part of parts) {
    if (!isPromptPart(part)) throw new WorkerError('消息包含无效的附件或格式。');
    if (part.type === 'text') text.push(part.text);
    else if (part.type === 'image') images.push(part);
    else {
      const file = view.uploads.get(part.receiptId);
      if (file) files.push(file);
      else {
        const staged = view.direct ? fileUploads.resolve(view.agent, part.receiptId) : undefined;
        if (staged?.type !== 'image') throw new WorkerError('找不到当前会话的附件，请重新添加。');
        images.push(staged);
        // Only DSH's successful lookup establishes ownership of the untrusted wire ID.
        imageReceipts.add(part.receiptId as FileUploadReceiptId);
      }
    }
  }
  const admitted: ImageAttachmentRef[] = [];
  if (images.length) {
    try {
      for (const part of await attachments.admitPromptContent(images)) {
        if (part.type !== 'image') throw new Error('Expected an admitted image.');
        admitted.push(part.attachment);
      }
    } catch (error) {
      if (!attachments.isAttachmentError(error)) throw error;
      throw new WorkerError('图片无法上传，请检查格式和大小后重新添加。');
    }
  }
  return { imageReceipts: [...imageReceipts], text: text.join('\n'),
    ...(admitted.length && { imageAttachments: admitted }),
    ...(files.length && { fileAttachments: files }),
  };
}
