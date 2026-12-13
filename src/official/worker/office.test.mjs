import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { officeToolNames, runOfficeTool } from './office.mjs';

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
