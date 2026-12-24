import type { AttachmentStore, FileAttachmentRef, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment';
import type { FileUploadReceiptId, FileUploads } from '@deepseek-ai/dsh-client-file-upload';
import type { Session } from '@deepseek-ai/dsh-session';
import type { SessionProjectionRegistry, SessionProjectionSummaryValues } from '@deepseek-ai/dsh-session-projection';
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store';
import { fileChunks, healthEvent, modelRetryProjection, readPrompt, retryEvent, runHealthProjection } from '../../typed/worker/native-input.js';

declare const session: Session;
declare const registry: SessionProjectionRegistry;
declare const summary: SessionProjectionSummaryValues;

registry.register(runHealthProjection);
registry.register(modelRetryProjection);
// @ts-expect-error Run health belongs to the opened session only.
summary.workPaiRunHealth;
// @ts-expect-error Model retries are excluded from sidebar summaries.
summary.workPaiModelRetry;
appendPluginRecord(session, healthEvent, { code: 'background' });
appendPluginRecord(session, healthEvent, { code: null });
appendPluginRecord(session, retryEvent, { reason: 'connection-failed' });
appendPluginRecord(session, retryEvent, { reason: null });
// @ts-expect-error Health codes must be strings or the explicit reset.
appendPluginRecord(session, healthEvent, { code: 404 });
// @ts-expect-error Retry events only carry reasons accepted by the projection.
appendPluginRecord(session, retryEvent, { reason: 'network' });

declare const request: Request;
declare const attachments: AttachmentStore;
declare const fileUploads: FileUploads;
declare const content: unknown;
const view = { agent: { session }, direct: true, uploads: new Map<string, FileAttachmentRef>() };
const services = { attachments, fileUploads };
const chunks: AsyncIterable<Uint8Array> = fileChunks(request);
// @ts-expect-error Upload cancellation must remain connected to the incoming request.
fileChunks({ body: request.body });
const prompt = await readPrompt(content, view, services);
const receipts: FileUploadReceiptId[] = prompt.imageReceipts;
const images: ImageAttachmentRef[] | undefined = prompt.imageAttachments;
const files: FileAttachmentRef[] | undefined = prompt.fileAttachments;
// @ts-expect-error The file cache cannot contain staged images.
readPrompt(content, { ...view, uploads: new Map<string, ImageAttachmentRef>() }, services);
// @ts-expect-error A direct prompt needs a session-scoped receipt resolver.
readPrompt(content, view, { attachments });
// @ts-expect-error Admission must classify attachment refusals separately from unexpected errors.
readPrompt(content, view, { fileUploads, attachments: { admitPromptContent: attachments.admitPromptContent } });
// @ts-expect-error Only a verified image receipt can enter DSH prompt binding.
receipts.push('raw-receipt-id');
