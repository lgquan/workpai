import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createNativeSidebarBrowser } from './native-tools.mjs';

function fixture(t) {
  const listeners = new Map();
  const tools = new Map();
  const saved = [];
  let allowed = true;
  const agent = { id: 'marina', ctx: { tools: { register: tool => tools.set(tool.name, tool) } } };
  const ctx = {
    on(name, listener) { listeners.set(name, listener); return () => listeners.delete(name); },
    llm: { async resolveModelInfo(_provider, model) {
      return { inputModalities: model === 'vision' ? ['text', 'image'] : ['text'] };
    } },
    attachments: {
      async saveImage({ data, mediaType, name }) {
        assert.equal(data.toString(), 'frame');
        const attachment = { attachmentId: 'ref-' + saved.length, mediaType, name, width: 100, height: 80 };
        saved.push(attachment);
        return attachment;
      },
      async readImage(attachment) { assert.ok(saved.includes(attachment)); },
    },
  };
  const browser = createNativeSidebarBrowser(ctx, async ({ operation }) => {
    if (operation === 'screenshot') return { tab: 'active', image: {
      data: Buffer.from('frame').toString('base64'), mimeType: 'image/jpeg',
    } };
  }, id => allowed && id === agent.id);
  t.after(() => browser.close());
  browser.register(agent);
  const capture = tools.get('browser_capture_screenshot');
  const present = tools.get('browser_present_screenshots');
  return {
    saved,
    prepare(turn, model = 'text') {
      return listeners.get('agent/pre-step')({ agent, turn, signal: t.signal, modelSelection: { provider: 'local', model } }, () => {});
    },
    end(turn) { listeners.get('session/event')(agent, { type: 'turn/end', data: { turn } }); },
    revoke() { allowed = false; },
    async capture() {
      const value = await capture.execute({}, { signal: t.signal });
      const meta = capture.output.presentationMeta({}, value);
      assert.deepEqual(meta, value.attachment ? {} : { workPaiImagesOnlySaved: true, workPaiSavedImage: saved.at(-1) });
      return capture.output.render({}, value);
    },
    async select(images, signal = t.signal) {
      const value = await present.execute({ images }, { signal });
      return { content: present.output.render({}, value), meta: present.output.presentationMeta({}, value) };
    },
  };
}

test('Marina selects sidebar captures for the native gallery without sending pixels to a text model', async t => {
  const f = fixture(t);
  await f.prepare(1);
  const [first, second] = [await f.capture(), await f.capture()];
  for (const result of [first, second]) {
    assert.deepEqual(result.map(block => block.type), ['text']);
    assert.doesNotMatch(result[0].text, /ref-|attachment|base64/u);
    assert.match(result[0].text, /当前模型不支持图像输入/u);
  }
  const images = [second, first].map(([block]) => ({ id: JSON.parse(block.text).screenshots[0].id }));
  await f.prepare(1);
  const result = await f.select(images);
  assert.deepEqual(result.meta.workPaiReplyImages, f.saved.toReversed());
  assert.deepEqual(result.content.map(block => block.type), ['text']);
  assert.doesNotMatch(result.content[0].text, /ref-|attachment|base64/u);
  assert.deepEqual((await f.select([images[1]])).meta.workPaiReplyImages, [f.saved[0]]);
  await assert.rejects(f.select([images[0], images[0]]), /重复/u);
  await assert.rejects(f.select(images, AbortSignal.abort()), { name: 'AbortError' });
  f.end(1);
  await assert.rejects(f.select(images), /当前 Marina 会话/u);
  await f.prepare(2);
  await assert.rejects(f.select(images), /本轮/u);
});

test('Marina vision tools retain the image block and reject selection after losing access', async t => {
  const f = fixture(t);
  await f.prepare(1, 'vision');
  const [text, image] = await f.capture();
  assert.deepEqual(image, { type: 'image', attachment: f.saved[0] });
  const { id } = JSON.parse(text.text).screenshots[0];
  assert.match(id, /^shot_[a-f0-9]{16}$/u);
  await assert.rejects(f.select([{ id, path: 'example.jpg' }]));
  f.revoke();
  await assert.rejects(f.select([{ id }]), /当前 Marina 会话/u);
  await assert.rejects(f.capture(), /当前 Marina 会话/u);
});
