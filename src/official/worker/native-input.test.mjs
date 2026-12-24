import assert from 'node:assert/strict';
import { test } from 'node:test';
import { maxFileBytes } from '../attachment-constraints.mjs';
import { fileChunks, healthEvent, modelRetryProjection, readPrompt, retryEvent, runHealthProjection } from '../generated/worker/native-input.js';
import { WorkerError } from './errors.mjs';

test('project retry state stays independent of turn-scoped health', () => {
  const events = [
    { type: healthEvent, data: { code: 'background' } },
    { type: retryEvent, data: { reason: 'idle-timeout' } },
    { type: 'turn/end' },
    { type: retryEvent, data: { reason: null } },
  ];
  const states = projection => {
    let state = projection.init();
    return events.map(event => {
      state = projection.apply(state, event);
      return projection.wire.view(state);
    });
  };
  assert.deepEqual(states(runHealthProjection), ['background', 'background', null, null]);
  assert.deepEqual(states(modelRetryProjection), [null, 'idle-timeout', 'idle-timeout', null]);
});

test('image receipts bind once while the admitted images retain all occurrences in their original order', async () => {
  const staged = { type: 'image', attachment: { attachmentId: 'staged' }, encodedBytes: 9 };
  const inline = { type: 'image', mediaType: 'image/png', data: 'fixture' };
  const uploaded = { attachmentId: 'inline' };
  const receipt = { type: 'file', receiptId: 'pending' };
  const view = { direct: true, agent: { session: {} }, uploads: new Map() };
  const services = {
    fileUploads: { resolve(agent, receiptId) {
      assert.equal(agent, view.agent);
      assert.equal(receiptId, receipt.receiptId);
      return staged;
    } },
    attachments: { async admitPromptContent(parts) {
      assert.deepEqual(parts, [staged, inline, staged]);
      return [staged, { type: 'image', attachment: uploaded }, staged];
    } },
  };
  const prompt = await readPrompt([receipt, inline, receipt], view, services);
  assert.deepEqual(prompt, { text: '', imageReceipts: ['pending'], imageAttachments: [staged.attachment, uploaded, staged.attachment] });
  await assert.rejects(readPrompt([receipt], { ...view, direct: false }, services), /找不到当前会话的附件/u);
});

test('file uploads stop at the first chunk over the shared byte limit and propagate cancellation', async () => {
  const controller = new AbortController();
  const chunk = new Uint8Array(maxFileBytes / 2);
  const request = () => ({
    signal: controller.signal,
    body: new ReadableStream({ start(stream) {
      stream.enqueue(chunk);
      stream.enqueue(chunk);
      stream.enqueue(new Uint8Array(1));
      stream.close();
    } }),
  });
  const chunks = fileChunks(request());
  assert.equal((await chunks.next()).value, chunk);
  assert.equal((await chunks.next()).value, chunk);
  await assert.rejects(chunks.next(), error => error instanceof WorkerError && /24 MiB/u.test(error.message));
  const reason = new Error('cancelled');
  controller.abort(reason);
  await assert.rejects(fileChunks(request()).next(), error => error === reason);
});
