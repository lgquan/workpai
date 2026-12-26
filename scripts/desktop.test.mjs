import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { NtExecutable, NtExecutableResource, Resource } from 'resedit';
import { developmentExecutable } from './desktop.mjs';

test('Windows taskbar and toast shortcut use the WorkPai Dev name and every WorkPai icon size', {
  skip: process.platform !== 'win32',
}, async t => {
  const local = await mkdtemp(join(tmpdir(), 'workpai dev identity '));
  t.after(() => rm(local, { recursive: true, force: true, maxRetries: 5 }));
  const project = join(local, 'test project');
  const assets = join(project, 'assets/branding/workpai');
  await mkdir(assets, { recursive: true });
  const icon = join(assets, 'WorkPai-App.ico');
  await copyFile(new URL('../assets/branding/workpai/WorkPai-App.ico', import.meta.url), icon);
  await writeFile(join(project, 'package.json'), JSON.stringify({ name: 'workpai', productName: 'WorkPai', version: '0.3.1', main: 'main.mjs' }));
  const exe = await developmentExecutable(local, project);
  const firstBuild = await stat(exe);
  assert.equal(await developmentExecutable(local, project), exe);
  assert.equal((await stat(exe)).mtimeMs, firstBuild.mtimeMs);
  const { entries } = NtExecutableResource.from(NtExecutable.from(await readFile(exe)));
  const [info] = Resource.VersionInfo.fromEntries(entries);
  const [lang] = info.getAllLanguagesForStringValues();
  const values = info.getStringValues(lang);
  assert.equal(values.ProductName, 'WorkPai Dev');
  assert.equal(values.FileDescription, 'WorkPai Dev');
  assert.equal(basename(exe), 'electron.exe', 'keep development mode separate from the installed application');
  const ico = await readFile(icon);
  const [group] = Resource.IconGroupEntry.fromEntries(entries);
  assert.equal(group.icons.length, ico.readUInt16LE(4));
  for (const [i, { iconID }] of group.icons.entries()) {
    const offset = ico.readUInt32LE(6 + 16 * i + 12);
    const size = ico.readUInt32LE(6 + 16 * i + 8);
    const frame = entries.find(row => row.type === 3 && row.id === iconID && row.lang === group.lang);
    assert.deepEqual(Buffer.from(frame.bin), ico.subarray(offset, offset + size));
  }
  // Windows launches the notification shortcut without the project argument.
  await writeFile(join(project, 'main.mjs'), `
    import { app } from 'electron';
    import { writeFileSync } from 'node:fs';
    writeFileSync(new URL('started.json', import.meta.url), JSON.stringify({
      name: app.getName(), version: app.getVersion(), path: app.getAppPath(), packaged: app.isPackaged,
      cwd: process.cwd(), node: process.env.WORKPAI_NODE_PATH, development: process.env.WORKPAI_DEVELOPMENT,
    }));
    app.exit(0);
  `);
  const env = { ...process.env, APPDATA: local, LOCALAPPDATA: local, USERPROFILE: local, HOME: local };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.WORKPAI_NODE_PATH;
  delete env.WORKPAI_DEVELOPMENT;
  await promisify(execFile)(exe, [], { env, cwd: local, timeout: 15000, windowsHide: true });
  const started = JSON.parse(await readFile(join(project, 'started.json'), 'utf8'));
  assert.deepEqual(started, {
    name: 'WorkPai', version: '0.3.1', path: project, packaged: false,
    cwd: project, node: process.execPath, development: '1',
  });
});
