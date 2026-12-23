import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import { LocalAttachmentStore } from '@deepseek-ai/dsh-attachment-local';
import sharp from 'sharp';
import { createWorkerDelivery, officeToolNames, runOfficeTool } from './office.mjs';

const signal = new AbortController().signal;

async function workspaceFixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workpai-worker-office-test-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  await mkdir(workspace);
  return { root, workspace };
}

test('Office exposure follows workspace access and model image capability', () => {
  const officeKit = {};
  const presentFiles = true;
  assert.deepEqual(officeToolNames({ officeKit, presentFiles, access: 'read-only', acceptsImages: true }), ['office_render', 'present']);
  assert.deepEqual(officeToolNames({ officeKit, presentFiles, access: 'read-only' }), ['present']);
  for (const access of ['workspace-write', 'full-access']) {
    assert.deepEqual(officeToolNames({ officeKit, presentFiles, access, acceptsImages: true }),
      ['office_render', 'office_convert', 'office_recalculate', 'present']);
  }
  assert.deepEqual(officeToolNames({ presentFiles, access: 'workspace-write', acceptsImages: true }), ['present']);
});

test('present keeps file cards and adds native DSH previews after explicitly selected screenshots', async t => {
  const { root, workspace } = await workspaceFixture(t);
  const attachments = new LocalAttachmentStore(new Context(), { dshHome: root });
  const delivery = createWorkerDelivery(attachments);
  const context = { workspace, signal, ...delivery };
  const files = ['first.PNG', 'second.jpeg', 'third.webp', 'fourth.gif', 'copy.jpg', 'notes.txt'].map(path => ({ path }));
  const image = sharp({ create: { width: 20, height: 10, channels: 3, background: 'blue' } });
  const [png, jpeg, webp, gif] = await Promise.all(['png', 'jpeg', 'webp', 'gif']
    .map(format => image.clone().toFormat(format).toBuffer()));
  const data = [png, jpeg, webp, gif, jpeg, 'notes'];
  for (const [index, file] of files.entries()) await writeFile(join(workspace, file.path), data[index]);
  const result = await runOfficeTool('present', { files }, context);
  assert.deepEqual(result.content.map(block => block.type), ['text']);
  const description = 'Updated';
  await runOfficeTool('present', { files: [{ ...files[0], description }] }, context);
  const selected = await attachments.saveImage({ data: webp, name: 'selected.webp', mediaType: 'image/webp' });
  const settled = await delivery.settle(true, [selected], signal);
  assert.deepEqual(settled.presentedFiles, [{ ...files[0], description }, ...files.slice(1)]);
  assert.deepEqual(settled.replyImages.map(ref => ref.name), ['selected.webp', 'first.PNG', 'second.jpeg', 'fourth.gif']);
  assert.deepEqual(structuredClone(settled), settled);
  for (const ref of settled.replyImages) assert.deepEqual((await attachments.readImage(ref)).ref, ref);
  assert.deepEqual(await delivery.settle(true, [], signal), {});
});

test('invalid, replaced or newly linked images fall back to file cards without leaking other files', async t => {
  const { root, workspace } = await workspaceFixture(t);
  const attachments = new LocalAttachmentStore(new Context(), { dshHome: root });
  const delivery = createWorkerDelivery(attachments);
  const context = { workspace, signal, ...delivery };
  const png = await sharp({ create: { width: 10, height: 10, channels: 3, background: 'red' } }).png().toBuffer();
  const files = ['broken.png', 'wrong.jpg', 'changed.png', 'linked.png', 'other.svg'].map(path => ({ path }));
  for (const file of files) await writeFile(join(workspace, file.path), file.path === 'wrong.jpg' ? png : 'invalid');
  await writeFile(join(workspace, 'linked.png'), png);
  await runOfficeTool('present', { files }, context);
  await writeFile(join(workspace, 'changed.png'), png);
  await link(join(workspace, 'linked.png'), join(root, 'outside.png'));
  assert.deepEqual(await delivery.settle(true, [], signal), { presentedFiles: files });
  await assert.rejects(runOfficeTool('present', { files: [{ path: 'changed.png' }, { path: '../outside.png' }] }, context),
    /超出工作区/);
  assert.deepEqual(await delivery.settle(true, [], signal), {});
});

test('image preview work respects DSH limits and discards cancelled and failed turns', async t => {
  const { workspace } = await workspaceFixture(t);
  const files = ['large.jpg', 'one.jpg', 'two.jpg', 'three.jpg'].map(path => ({ path }));
  for (const file of files) await writeFile(join(workspace, file.path), file.path === 'large.jpg' ? '12345' : '12');
  const calls = [];
  const controller = new AbortController();
  const imageLimits = { maxImageBytes: 4, maxImagesPerMessage: 3, maxMessageImageBytes: 6 };
  const delivery = createWorkerDelivery({ imageLimits, async saveImage({ name }) {
    calls.push(name);
    if (name === 'three.jpg') controller.abort();
    return { attachmentId: name, bytes: 3 };
  } });
  const present = files => runOfficeTool('present', { files }, { workspace, signal, ...delivery });
  const selected = { attachmentId: 'selection', bytes: 2 };
  await present(files);
  assert.equal(await delivery.settle(false, [selected], signal), undefined);
  assert.deepEqual(calls, []);
  await present(files);
  assert.deepEqual(await delivery.settle(true, [selected], signal), {
    presentedFiles: files, replyImages: [selected, { attachmentId: 'one.jpg', bytes: 3 }],
  });
  assert.deepEqual(calls, ['one.jpg']);
  imageLimits.maxMessageImageBytes = 20;
  await present(files);
  assert.equal((await delivery.settle(true, [selected], signal)).replyImages.length, 3);
  assert.deepEqual(calls, ['one.jpg', 'one.jpg', 'two.jpg']);
  await present([files.at(-1)]);
  await assert.rejects(delivery.settle(true, [], controller.signal), { name: 'AbortError' });
  assert.deepEqual(await delivery.settle(true, [], signal), {});
});

test('Office preview returns native MCP images and rechecks deferred workspace reads', async t => {
  const { workspace } = await workspaceFixture(t);
  const input = 'report.docx';
  const source = join(workspace, input);
  const png = Buffer.from('iVBORw0KGgo=', 'base64');
  await writeFile(source, 'snapshot');
  const output = await runOfficeTool('office_render', { input, pages: [2] }, {
    workspace, signal, kit: { async renderImages(request, operationSignal) {
      assert.deepEqual(request.pages, [2]);
      assert.equal(request.extension, 'docx');
      assert.equal((await request.source.read(operationSignal, 8)).bytes.toString(), 'snapshot');
      await assert.rejects(request.source.read(operationSignal, 7), /大小限制/);
      await writeFile(source, 'replaced snapshot');
      await assert.rejects(request.source.read(operationSignal, 64), /源文件发生变化/);
      return { images: [{ page: 2, png }], missingFonts: [] };
    } },
  });
  assert.deepEqual(output.content.at(-1), { type: 'image', mimeType: 'image/png', data: png.toString('base64') });
});

test('Office outputs are recorded and delivered without overwriting files or escaping the workspace', async t => {
  const { root, workspace } = await workspaceFixture(t);
  const privateOutput = join(root, 'converted.pdf');
  await writeFile(privateOutput, '%PDF-test');
  await writeFile(join(workspace, 'source.docx'), 'source');
  const files = [];
  const mutations = [];
  let conversions = 0;
  const context = {
    workspace, signal, beforeMutation: path => mutations.push(path), addFiles: added => files.push(...added),
    kit: { async convertTo(request) {
      assert.equal(request.format, 'pdf');
      conversions++;
      return { path: privateOutput };
    } },
  };
  const convert = output => runOfficeTool('office_convert', { input: 'source.docx', output, format: 'pdf' }, context);
  await convert('converted.pdf');
  await assert.rejects(convert('converted.pdf'), /已存在/);
  await assert.rejects(convert('../outside.pdf'), /工作区/);
  await assert.rejects(convert('.git/unsafe.pdf'), /工作区/);
  assert.equal(conversions, 1);
  assert.equal(await readFile(join(workspace, 'converted.pdf'), 'utf8'), '%PDF-test');
  assert.equal(await readFile(join(workspace, 'source.docx'), 'utf8'), 'source');
  assert.deepEqual(mutations, [join(workspace, 'converted.pdf')]);
  assert.deepEqual(files, [{ path: 'converted.pdf' }]);
  const competing = { ...context, beforeMutation: path => writeFile(path, 'another task') };
  await assert.rejects(runOfficeTool('office_convert', { input: 'source.docx', output: 'race.pdf', format: 'pdf' }, competing), /已存在/);
  assert.equal(await readFile(join(workspace, 'race.pdf'), 'utf8'), 'another task');

  await link(privateOutput, join(workspace, 'linked.pdf'));
  for (const path of ['linked.pdf', '../converted.pdf']) {
    await assert.rejects(runOfficeTool('present', { files: [{ path }] }, context), /超出工作区/);
  }
  await runOfficeTool('present', { files: [{ path: 'source.docx', description: 'Original' }] }, context);
  assert.deepEqual(files.at(-1), { path: 'source.docx', description: 'Original' });
});
