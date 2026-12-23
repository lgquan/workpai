import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { createScreenshotSelection, screenshotSelection, verifyWindowScreenshot } from './screenshots.mjs';
import { createVisualToolResults, windowCheckInput } from './tools.mjs';

const block = (width, height, background) => ({ create: { width, height, channels: 3, background } });

test('a valid title bar does not mask an empty window body, but a flat crop is allowed', async () => {
  const frame = sharp(block(632, 348, '#fff'));
  const title = { input: block(632, 44, '#557'), top: 0, left: 0 };
  const blank = await frame.clone().composite([title]).png().toBuffer();
  await assert.rejects(verifyWindowScreenshot(blank, 632, 348), /正文为纯色/);
  await verifyWindowScreenshot(blank, 632, 348, { x: 0, y: 0, width: 632, height: 348 });
  await assert.rejects(verifyWindowScreenshot(blank, 632, 348, { x: 0, y: 0, width: 260, height: 100 }), /批准的区域/);
  const app = await frame.composite([title, { input: block(100, 30, '#eee'), left: 100, top: 120 }]).png().toBuffer();
  await verifyWindowScreenshot(app, 632, 348);
  await assert.rejects(verifyWindowScreenshot(app, 632, 340), /尺寸/);
  await assert.rejects(verifyWindowScreenshot(Buffer.from('not PNG'), 632, 348));
});

test('screenshots are selected by turn-local handles and missing images fail without replacing an earlier selection', async t => {
  const first = { attachmentId: 'original-1', width: 120, height: 80 };
  const second = { ...first, attachmentId: 'original-2' };
  let missing;
  const results = createVisualToolResults(false, {
    async readImage(ref) { if (ref === missing) throw new Error('Missing image'); },
    saveImage: () => assert.fail('Do not copy the originals'),
  }, t.signal);
  const frames = [first, second].map(attachment => ({ attachment }));
  const capture = results.imageHandler(async () => ({ status: 'completed', frames }), input => input, 'Window');
  const output = await capture({});
  assert.equal(output.content.length, 1);
  assert.doesNotMatch(output.content[0].text, /original-/);
  const { screenshots } = JSON.parse(output.content[0].text);
  const images = screenshots.map(({ id }) => ({ id })).reverse();
  const select = results.screenshots;
  assert.deepEqual(results.takeResult(output).images, [first, second]);
  assert.equal(screenshotSelection({ images: [{ id: 'original-1' }] }), undefined);
  assert.equal(screenshotSelection({ images: [{ id: images[0].id, path: 'image.png' }] }), undefined);
  await assert.rejects(select.present({ images: [images[0], images[0]] }), /重复/);
  await select.present(screenshotSelection({ images }));
  missing = first;
  await assert.rejects(select.present({ images: [images[1]] }), /Missing/);
  assert.deepEqual(select.settle(), [second, first]);
  await assert.rejects(select.present({ images }), /本轮/);
  assert.deepEqual(select.settle(), []);
});

test('revoking window shots preserves browser frames and rejects stale galleries and grids', async t => {
  const data = await sharp(block(20, 10, 'white')).png().toBuffer();
  const browser = { attachmentId: 'browser', width: 20, height: 10 };
  const window = { attachmentId: 'window', width: 20, height: 10 };
  let pending;
  const selection = createScreenshotSelection({
    async readImage() { await pending?.promise; return { data }; },
    async saveImage() { return { attachmentId: 'grid' }; },
  }, t.signal);
  let [page] = selection.register([{ attachment: browser }]);
  const [shot] = selection.register([{ attachment: window }], 'window');
  const images = [page, shot];
  await selection.present({ images });
  selection.revoke('window');
  assert.deepEqual(selection.current(), [browser]);
  await assert.rejects(selection.present({ images }), /本轮/u);
  assert.throws(() => selection.register([{ attachment: window }], 'window'), /失效/u);
  assert.deepEqual(selection.settle(), [browser]);
  [page] = selection.register([{ attachment: browser }]);
  const [again] = selection.register([{ attachment: window }], 'window');
  await selection.present({ images: [page, again], layout: 'grid' });
  assert.equal(selection.current()[0].attachmentId, 'grid');
  selection.revoke('window');
  assert.deepEqual(selection.settle(), []);
  [page] = selection.register([{ attachment: browser }]);
  await selection.present({ images: [page] });
  const [late] = selection.register([{ attachment: window }], 'window');
  pending = Promise.withResolvers();
  const presenting = selection.present({ images: [page, late] });
  selection.revoke('window');
  pending.resolve();
  await assert.rejects(presenting, /过期/u);
  assert.deepEqual(selection.settle(), [browser]);
});

test('the 3 × 3 overview preserves order, fits screenshots and escapes user-facing captions', async t => {
  const count = 9;
  const red = await sharp(block(200, 80, '#f00')).png().toBuffer();
  const blue = await sharp(block(80, 200, '#00f')).png().toBuffer();
  const originals = Array.from({ length: count }, (_, index) => ({ attachment: { attachmentId: index } }));
  const selection = createScreenshotSelection({
    async readImage({ attachmentId }) { return { data: attachmentId === 8 ? red : blue }; },
    async saveImage({ mediaType, name }) { return { attachmentId: 'grid', mediaType, name }; },
  }, t.signal);
  const images = selection.register(originals).reverse().map(({ id }, index) => ({ id, label: '<测试 & ' + index + '>' }));
  assert.equal(screenshotSelection({ images: [...images, images[0]] }), undefined);
  const output = await selection.present(screenshotSelection({ images, layout: 'grid' }));
  const [tile] = output.frames;
  assert.deepEqual(selection.settle(), [tile.attachment]);
  assert.equal(tile.attachment.mediaType, 'image/jpeg');
  const grid = sharp(tile.data);
  const { width, height } = await grid.metadata();
  assert.deepEqual([width, height], [1800, 1245]);
  const pixel = (left, top) => grid.clone().extract({ left, top, width: 1, height: 1 }).raw().toBuffer();
  assert.ok((await pixel(300, 180))[0] > 230);
  assert.ok((await pixel(900, 180))[0] < 30);
  assert.ok((await pixel(300, 10))[1] > 230);
});

test('window tool accepts only named controls and the parameters required by the operation', () => {
  const title = 'Test app';
  assert.ok(windowCheckInput({ title, action: 'inspect' }));
  assert.ok(windowCheckInput({ title, action: 'setValue', target: 'query', value: '' }));
  assert.ok(windowCheckInput({ title, action: 'scroll', target: 'main', direction: 'down' }));
  for (const invalid of [{ action: 'inspect', target: 'button' }, { action: 'invoke', value: 'write' },
    { action: 'invoke' }, { action: 'select', target: 'button', x: 2 }, { action: 'scroll', target: 'main' },
    { action: 'setValue', target: 'query' }, { action: 'shell', code: 'open' }]) {
    assert.equal(windowCheckInput({ title, ...invalid }), undefined);
  }
});
