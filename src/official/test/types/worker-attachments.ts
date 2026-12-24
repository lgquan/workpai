import { AttachmentId, type FileAttachmentRef } from '@deepseek-ai/dsh-attachment';
import {
  attachmentReadInput, createAttachmentServer, extractText, taskFileAccess,
  type AttachmentReadInput, type AttachmentReadResult, type TaskFileAccess,
} from '../../typed/worker/attachments.js';

const ref: FileAttachmentRef = { attachmentId: AttachmentId(`sha256:${'a'.repeat(64)}`), name: 'note.txt', bytes: 4 };
const storage = {
  async *readFileStream(file: FileAttachmentRef, signal?: AbortSignal): AsyncIterable<Uint8Array> {
    void [file, signal];
    yield new Uint8Array();
  },
};
const access: TaskFileAccess = taskFileAccess(storage, [ref], new AbortController().signal);
const input: AttachmentReadInput | undefined = attachmentReadInput({ attachment: '1', offset: 0 });
const result: Promise<AttachmentReadResult> = access.read('1', 0);
const server = createAttachmentServer(access);
const text: Promise<string> = extractText('note.txt', new Uint8Array(), new AbortController().signal);
void [input, result, server, text];

// @ts-expect-error Attachments must be verified DSH file references.
taskFileAccess(storage, [{ name: 'note.txt', bytes: 4 }], new AbortController().signal);
// @ts-expect-error File streams yield bytes rather than unverified strings.
taskFileAccess({ async *readFileStream() { yield 'text'; } }, [ref], new AbortController().signal);
// @ts-expect-error Tool offsets must be numbers.
access.read('1', '0');
// @ts-expect-error A parsed read input must keep the attachment identifier as a string.
const invalidInput: AttachmentReadInput = { attachment: 1 };
// @ts-expect-error Results cannot claim both an error and successful text.
const invalidResult: AttachmentReadResult = { error: 'failed', name: 'note.txt', text: '', truncated: false };
void [invalidInput, invalidResult];
