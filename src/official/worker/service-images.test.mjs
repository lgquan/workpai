import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import { LocalAttachmentStore } from '@deepseek-ai/dsh-attachment-local';
import sharp from 'sharp';
import { createWorkerService } from './service.mjs';

async function imageFixture(t) {
  const tmp = await realpath(tmpdir());
  const root = await mkdtemp(join(tmp, 'workpai-worker-images-'));
  const cwd = join(root, 'project');
  const conversationId = 'image-session';
  const project = { id: 'work', path: cwd, sessionIds: [conversationId] };
  const model = { provider: 'fixture', model: 'image-input' };
  const store = new LocalAttachmentStore(new Context(), { dshHome: root });
  const targets = [];
  const calls = [];
  let service;
  t.after(async () => {
    await service?.close();
    assert.equal(dirname(root), tmp);
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(cwd);
  service = await createWorkerService({
    dataRoot: join(root, 'data'), workerOnly: true,
    workspaceRegistry: { list: () => [project], get: id => id === project.id ? project : undefined },
    models: { select: async () => model, resolve: async () => ({ ...model, acceptsImages: true }) },
    attachments: {
      readImageRequest(ref, target, signal) {
        targets.push({ ...target });
        return store.readImageRequest(ref, target, signal);
      },
    },
    async run({ promptId, images, onEvent }) {
      calls.push(images);
      const sessionId = randomUUID();
      await onEvent({ type: 'started', sessionId });
      await onEvent({ type: 'chat-turn', inputIds: [promptId], status: 'completed', output: 'ok' });
      return { text: 'ok', sessionId };
    },
  });
  return {
    store, targets, calls,
    submit: imageAttachments => service.runProjectWorker({ cwd, conversationId, id: randomUUID(),
      text: '查看附件', imageAttachments, signal: t.signal, resolveModel: () => model }),
  };
}

for (const count of [1, 4]) {
  test(`Worker projects ${count} stored PNG attachment(s) within the DSH image budget`, async t => {
    const { store, targets, calls, submit } = await imageFixture(t);
    const refs = [];
    const expected = [];
    for (let index = 0; index < count; index++) {
      const data = await sharp({ create: { width: 24 + index, height: 12, channels: 3, background: 'blue' } }).png().toBuffer();
      const ref = await store.saveImage({ data, mediaType: 'image/png', name: `test-${index}.png` });
      refs.push(ref);
      const stored = await store.readImage(ref);
      expected.push({ type: 'image', source: { type: 'base64', media_type: ref.mediaType,
        data: Buffer.from(stored.data).toString('base64') } });
    }
    const result = await submit(refs);
    assert.equal(result.status, 'completed', result.message);
    assert.deepEqual(calls, [expected]);
    const maxBytes = (count === 1 ? 2 : 1.5) * 1024 * 1024;
    assert.deepEqual(targets, refs.map(() => ({
      width: 2048, height: 2048, maxBytes, maxImageBytes: maxBytes, imageTargetBytes: maxBytes,
    })));
  });
}
