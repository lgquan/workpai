import assert from 'node:assert/strict';
import test from 'node:test';
import { AttachmentId } from '@deepseek-ai/dsh-attachment';
import { attachmentReadInput, taskFileAccess } from './attachments.mjs';

test('the worker reads only assigned attachment IDs and can page a verified file', async () => {
  const text = 'a'.repeat(15_000) + '合同附件末尾';
  const attachment = { attachmentId: AttachmentId(`sha256:${'a'.repeat(64)}`), name: '合同.txt', bytes: Buffer.byteLength(text) };
  let reads = 0;
  const controller = new AbortController();
  const storage = {
    async *readFileStream(ref, signal) {
      assert.equal(ref, attachment);
      assert.equal(signal, controller.signal);
      reads++;
      yield Buffer.from(text);
    },
  };
  const access = taskFileAccess(storage, [attachment], controller.signal);
  assert.deepEqual(access.files, [{ id: '1', name: attachment.name, bytes: attachment.bytes }]);
  assert.equal(attachmentReadInput({ attachment: '1', offset: -1 }), undefined);
  assert.match((await access.read('C:/private.txt', 0)).error, /没有这个附件/u);
  assert.equal(reads, 0);
  const first = await access.read('1', 0);
  const last = await access.read('1', first.nextOffset);
  assert.equal(first.text + last.text, text);
  assert.equal(last.nextOffset, undefined);
  assert.equal(reads, 1);
  controller.abort();
  await assert.rejects(access.read('1', 0), { name: 'AbortError' });
});

test('an integrity failure after streaming produces no attachment text', async () => {
  const storage = { async *readFileStream() { yield Buffer.from('unverified bytes'); throw new Error('checksum'); } };
  const access = taskFileAccess(storage, [
    { attachmentId: AttachmentId(`sha256:${'b'.repeat(64)}`), name: 'test.txt', bytes: 16 },
  ], new AbortController().signal);
  const result = await access.read('1', 0);
  assert.match(result.error, /校验失败/u);
  assert.equal(result.text, undefined);
});
