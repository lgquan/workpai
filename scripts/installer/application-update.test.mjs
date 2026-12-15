import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');

// Run the same post-commit entry point used by the original slot updater.
test('only the committed runtime may replace the fixed Windows launcher', { skip: process.platform !== 'win32' }, async t => {
  const install = await mkdtemp(join(tmpdir(), 'WorkPai launcher '));
  t.after(() => rm(install, { recursive: true, force: true, maxRetries: 3 }));
  const root = join(install, 'r/1.0.1/resources/app');
  const target = join(install, 'WorkPai.exe');
  const source = join(root, 'WorkPaiLauncher.exe');
  const current = join(install, 'current');
  const cleanup = () => promisify(execFile)(process.execPath, ['--no-addons', 'apply.mjs', 'cleanup'], { cwd: root });
  await mkdir(root, { recursive: true });
  await copyFile(new URL('./update/apply.mjs', import.meta.url), join(root, 'apply.mjs'));
  await copyFile(new URL('../../src/official/updates.mjs', import.meta.url), join(root, 'updates.mjs'));
  await writeFile(join(root, 'package.json'), JSON.stringify({ launcher: 1, launcherHash: digest('new') }));
  await writeFile(target, 'old');
  await writeFile(source, 'new');
  await writeFile(current, '1.0.0');
  await cleanup();
  assert.equal(await readFile(target, 'utf8'), 'old');

  await writeFile(current, '1.0.1');
  await writeFile(source, 'damaged');
  await cleanup();
  assert.equal(await readFile(target, 'utf8'), 'old');

  await writeFile(source, 'new');
  const lock = createServer();
  lock.listen('\\\\.\\pipe\\workpai-installer-' + digest(install.toLowerCase()));
  await once(lock, 'listening');
  try {
    const pending = cleanup();
    await wait(400);
    assert.equal(await readFile(target, 'utf8'), 'old');
    lock.close();
    await pending;
  } finally {
    if (lock.listening) lock.close();
  }
  assert.equal(await readFile(target, 'utf8'), 'new');
  await cleanup();
  assert.deepEqual((await readdir(install)).sort(), ['WorkPai.exe', 'current', 'r']);
});

test('committed updates refresh only the matching Windows installation', { skip: process.platform !== 'win32' }, async t => {
  const install = await mkdtemp(join(tmpdir(), 'WorkPai registration '));
  t.after(() => rm(install, { recursive: true, force: true, maxRetries: 3 }));
  const root = join(install, 'r/1.0.1/resources/app');
  const current = join(install, 'current');
  const icon = join(install, 'uninstallerIcon.ico');
  const command = `"${join(install, 'Uninstall WorkPai.exe')}" /currentuser`;
  const run = promisify(execFile);
  const cleanup = () => run(process.execPath, ['--no-addons', 'apply.mjs', 'cleanup'], { cwd: root });
  await mkdir(root, { recursive: true });
  await copyFile(new URL('./update/apply.mjs', import.meta.url), join(root, 'apply.mjs'));
  await copyFile(new URL('../../src/official/updates.mjs', import.meta.url), join(root, 'updates.mjs'));
  await writeFile(join(install, 'WorkPai.exe'), 'launcher');
  await writeFile(icon, 'old');

  // Compile against a unique HKCU test key outside the Windows uninstall list.
  const key = 'Software\\WorkPaiTest-' + randomUUID();
  const source = await readFile(new URL('./update/Updater.cs', import.meta.url), 'utf8');
  const testSource = source.replace(/const string UninstallKey = @"[^"]+";/, `const string UninstallKey = @"${key}";`);
  assert.notEqual(testSource, source);
  await writeFile(join(root, 'Updater.cs'), testSource);
  const compiler = join(process.env.WINDIR, 'Microsoft.NET/Framework/v4.0.30319/csc.exe');
  await run(compiler, ['/nologo', '/target:winexe', '/platform:x64', '/out:WorkPaiUpdater.exe', 'Updater.cs'], { cwd: root });
  const reg = (...args) => run(join(process.env.WINDIR, 'System32/reg.exe'), [args[0], 'HKCU\\' + key, ...args.slice(1), '/reg:64']);
  const set = (name, value) => reg('add', '/v', name, '/d', value, '/f');
  const get = async name => (await reg('query', '/v', name)).stdout.split('REG_SZ').at(-1).trim();
  await set('DisplayVersion', '1.0.0');
  t.after(() => reg('delete', '/f'));
  await set('UninstallString', command);
  const asset = fileURLToPath(new URL('../../assets/branding/workpai/WorkPai-App.ico', import.meta.url));
  async function commitApp(version) {
    const payload = join(root, 'v', version);
    const assets = join(payload, 'assets/branding/workpai');
    await mkdir(assets, { recursive: true });
    await copyFile(asset, join(assets, 'WorkPai-App.ico'));
    const pkg = JSON.stringify({ name: 'workpai', version, launcher: 1, launcherHash: digest('launcher') });
    await writeFile(join(payload, 'package.json'), pkg);
    await writeFile(join(root, 'package.json'), pkg);
  }

  await commitApp('1.0.1');
  await writeFile(current, '1.0.0');
  await cleanup();
  assert.equal(await get('DisplayVersion'), '1.0.0');
  assert.equal(await readFile(icon, 'utf8'), 'old');

  await writeFile(current, '1.0.1');
  await cleanup();
  assert.equal(await get('DisplayName'), 'WorkPai 1.0.1');
  assert.equal(await get('DisplayVersion'), '1.0.1');
  assert.equal(await get('DisplayIcon'), icon);
  assert.deepEqual(await readFile(icon), await readFile(asset));

  await commitApp('1.0.3');
  await set('UninstallString', command.replace('Uninstall WorkPai.exe', 'Other.exe'));
  await cleanup();
  assert.equal(await get('DisplayVersion'), '1.0.1');
  await set('UninstallString', command);
  await rm(icon);
  await cleanup();
  await cleanup();
  assert.equal(await get('DisplayVersion'), '1.0.3');
  assert.equal(await get('DisplayName'), 'WorkPai 1.0.3');
  assert.equal(await get('UninstallString'), command);
  assert.deepEqual(await readFile(icon), await readFile(asset));
  assert.equal(await readFile(current, 'utf8'), '1.0.1');
});
