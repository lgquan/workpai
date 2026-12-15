// Runs inside the active installation. The caller supplies a pipe ID, never a target path.
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import { access, lstat, mkdtemp, readFile, readdir, rename, rm, statfs, writeFile } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { basename, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';
import { compareVersions, runtimeDigest, sha256, verifyUpdate } from './updates.mjs';

const root = import.meta.dirname;
const slot = resolve(root, '../..');
const install = resolve(slot, '../..');
const slots = join(install, 'r');
const pointer = join(install, 'current');
const entry = join(root, 'package.json');
const readJson = async file => JSON.parse(await readFile(file, 'utf8'));
const readSlot = async () => (await readFile(pointer, 'utf8')).trim();
const numericSlot = /^\d{1,9}\.\d{1,9}\.\d{1,9}$/;

function packetReader(socket) {
  const stream = socket[Symbol.asyncIterator]();
  let pending = Buffer.alloc(0);
  return async size => {
    const bytes = Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < size) {
      if (!pending.length) {
        const chunk = await stream.next();
        if (chunk.done) throw new Error('Updater disconnected');
        pending = chunk.value;
      }
      const copied = pending.copy(bytes, offset);
      pending = pending.subarray(copied);
      offset += copied;
    }
    return bytes;
  };
}

// Keep the verified archive inside the private staging directory. The unprivileged
// cache may change between the user's click and approval of the Windows prompt.
async function extract(receive, update, staging) {
  const disk = await statfs(staging);
  if (disk.bavail * disk.bsize < 2 * update.rawSize + 128 * 1024 ** 2) throw new Error('Insufficient installation space');
  const archive = join(staging, '.payload.tar');
  const hash = createHash('sha256');
  async function* packets() {
    let remaining = update.rawSize;
    while (remaining) {
      const chunk = await receive(Math.min(remaining, 1024 ** 2));
      remaining -= chunk.length;
      hash.update(chunk);
      yield chunk;
    }
  }
  await pipeline(packets(), createWriteStream(archive, { flags: 'wx' }));
  if (hash.digest('hex') !== update.rawHash) throw new Error('Invalid payload');
  const tar = join(process.env.SystemRoot, 'System32', 'tar.exe');
  await promisify(execFile)(tar, ['-xf', archive, '-C', staging], { windowsHide: true, timeout: 300000 });
  await rm(archive);
}

async function launcherBytes(app, pkg) {
  const source = join(app, 'WorkPaiLauncher.exe');
  if (pkg.launcher !== 1 || !(await lstat(source)).isFile()) throw new Error('Missing launcher');
  const bytes = await readFile(source);
  if (createHash('sha256').update(bytes).digest('hex') !== pkg.launcherHash) throw new Error('Invalid launcher');
  return bytes;
}

async function validate(staging, update, current, key) {
  let payload = staging;
  if (update.kind === 'runtime') {
    await access(join(staging, 'WorkPai.exe'));
    await access(join(staging, 'resources/node/node.exe'));
    const app = join(staging, 'resources/app');
    const pkg = await readJson(join(app, 'package.json'));
    if (pkg.version !== update.version || pkg.name !== current.name || pkg.runtime !== update.runtime ||
        pkg.launcher !== 1 || !(await readFile(join(app, 'update-public.pem'))).equals(key)) {
      throw new Error('Wrong runtime');
    }
    await launcherBytes(app, pkg);
    payload = join(app, 'v', update.version);
  }
  const pkg = await readJson(join(payload, 'package.json'));
  if (pkg.version !== update.version || pkg.name !== current.name) throw new Error('Wrong application');
  await access(join(payload, 'src/main.mjs'));
}

async function usePrepared(work, update) {
  const ready = join(slots, '.ready-' + update.version);
  const info = await lstat(ready).catch(() => null);
  if (!info?.isDirectory()) return false;
  // Claim the prepared directory under the installation lock, then verify the
  // signed paths and bytes again. A partial or modified tree must never launch.
  await rm(work, { recursive: true });
  await rename(ready, work);
  if (runtimeDigest(work) !== update.treeHash) throw new Error('Invalid prepared runtime');
  return true;
}

async function apply(socket, work) {
  const receive = packetReader(socket);
  const current = await readJson(entry);
  const active = basename(slot);
  if (current.launcher !== 1 || !numericSlot.test(active) || await readSlot() !== active) throw new Error('Inactive installation');
  const length = (await receive(4)).readUInt32BE();
  if (!length || length > 4096) throw new Error('Invalid metadata');
  const update = JSON.parse(await receive(length));
  const key = await readFile(join(root, 'update-public.pem'));
  if (typeof update.version !== 'string' || compareVersions(update.version, current.version) <= 0) {
    throw new Error('Expected newer version');
  }
  const complete = update.kind === 'runtime';
  if (complete) verifyUpdate(update, key, update.version, update.runtime, 'runtime');
  else verifyUpdate(update, key, update.version, current.runtime);

  const target = join(complete ? slots : join(root, 'v'), update.version);
  if (!complete || !await usePrepared(work, update)) {
    socket.write('send\n');
    await extract(receive, update, work);
  }
  await validate(work, update, current, key);
  if (socket.destroyed) throw new Error('Trial canceled');
  // The version is signed, strictly newer, and the installation-wide lock is held.
  await rm(target, { recursive: true, force: true, maxRetries: 2 });
  await rename(work, target);
  const destination = complete ? pointer : entry;
  const temporary = destination + '.next';
  try {
    socket.write('staged\n');
    if ((await receive(1))[0] !== 1) throw new Error('Trial canceled');
    if (await readSlot() !== active || (await readJson(entry)).version !== current.version) throw new Error('Installation changed');
    const next = complete ? update.version : JSON.stringify({ ...current, version: update.version });
    await writeFile(temporary, next + '\n', { flush: true });
    await rename(temporary, destination);
  } catch (error) {
    await rm(target, { recursive: true, force: true, maxRetries: 2 }).catch(() => {});
    throw error;
  }
  socket.end('committed\n');
  if (complete) {
    // Run from the committed slot so the old helper and its supervisor can exit
    // before Windows releases the old binaries. Only fixed installation paths.
    const cleanup = spawn(join(target, 'resources/node/node.exe'), ['--no-addons', 'apply.mjs', 'cleanup'], {
      cwd: join(target, 'resources/app'), windowsHide: true, stdio: 'ignore', detached: true,
    });
    cleanup.on('error', () => {});
    cleanup.unref();
  } else {
    await rm(join(root, 'v', current.version), { recursive: true, force: true, maxRetries: 2 }).catch(() => {});
    await prune(active);
  }
}

// 0.1.6 already starts cleanup from the new slot after committing current.
// Keep the fixed entry usable even when Windows temporarily locks the old EXE.
async function replaceFile(active, target, bytes) {
  const temporary = join(install, '.update-' + randomUUID() + '.tmp');
  try {
    await writeFile(temporary, bytes, { flag: 'wx', flush: true });
    for (let attempt = 0; ; attempt++) {
      if (await readSlot() !== active) return;
      try {
        await rename(temporary, target);
        break;
      } catch (error) {
        if (attempt >= 5 || !['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) throw error;
        await wait(150 * 2 ** attempt);
      }
    }
  } finally {
    await rm(temporary, { force: true });
  }
}

async function refreshLauncher(active, pkg) {
  const target = join(install, 'WorkPai.exe');
  if (!(await lstat(target)).isFile() || await sha256(target) === pkg.launcherHash) return;
  await replaceFile(active, target, await launcherBytes(root, pkg));
}

async function refreshUninstallerIcon(active, version) {
  const target = join(install, 'uninstallerIcon.ico');
  const source = join(root, 'v', version, 'assets/branding/workpai/WorkPai-App.ico');
  if (!(await lstat(source)).isFile()) return;
  const icon = await readFile(source);
  const existing = await lstat(target).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (existing && (!existing.isFile() || icon.equals(await readFile(target)))) return;
  await replaceFile(active, target, icon);
}

async function refreshInstallation(active) {
  const pkg = await readJson(entry);
  await refreshLauncher(active, pkg).catch(() => {});
  // A lightweight update advances the application version within the same runtime.
  if (!numericSlot.test(pkg.version)) return;
  await refreshUninstallerIcon(active, pkg.version).catch(() => {});
  if (await readSlot() !== active) return;
  await promisify(execFile)(join(root, 'WorkPaiUpdater.exe'), ['sync-install'], { windowsHide: true, timeout: 120000 });
}

async function prune(active) {
  if (!numericSlot.test(active) || slot !== join(slots, active) || await readSlot() !== active) return;
  // A later update, including a lightweight one, retries any deferred replacement.
  await refreshInstallation(active).catch(() => {});
  for (const name of await readdir(slots)) {
    const pending = /^\.ready-(\d+\.\d+\.\d+)$/.exec(name);
    const obsolete = numericSlot.test(name) && compareVersions(name, active) < 0;
    if (obsolete || (pending && compareVersions(pending[1], active) <= 0)) {
      await rm(join(slots, name), { recursive: true, force: true, maxRetries: 6, retryDelay: 500 }).catch(() => {});
    }
  }
}

async function main() {
  const id = process.argv[2];
  if (id !== 'cleanup' && !/^[a-f0-9]{32}$/.test(id)) return 2;
  const channel = '\\\\.\\pipe\\workpai-';
  const lock = createServer(client => client.destroy());
  let socket;
  let work;
  try {
    const address = channel + 'installer-' + createHash('sha256').update(install.toLowerCase()).digest('hex');
    // The previous updater may still hold the installation lock while exiting.
    for (let attempt = 0; ; attempt++) {
      try {
        lock.listen(address);
        await once(lock, 'listening');
        break;
      } catch (error) {
        if (id !== 'cleanup' || error.code !== 'EADDRINUSE' || attempt >= 20) throw error;
        await wait(250);
      }
    }
    if (id === 'cleanup') {
      await prune(basename(slot));
      return 0;
    }
    try {
      work = await mkdtemp(join(slots, '.prepare-'));
    } catch (error) {
      return ['EACCES', 'EPERM'].includes(error.code) ? 5 : 2;
    }
    for (const name of await readdir(slots)) {
      const abandoned = /^\.expand-[a-zA-Z0-9]{6}$/.test(name) &&
        Date.now() - (await lstat(join(slots, name)).catch(() => null))?.mtimeMs > 86400000;
      if (abandoned || /^\.prepare-[a-zA-Z0-9]{6}$/.test(name) && name !== basename(work)) {
        await rm(join(slots, name), { recursive: true, force: true }).catch(() => {});
      }
    }
    socket = connect(channel + id);
    socket.setTimeout(420000, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    await once(socket, 'connect');
    await apply(socket, work);
    return 0;
  } finally {
    socket?.end();
    if (work) await rm(work, { recursive: true, force: true, maxRetries: 2 });
    lock.close();
  }
}

process.exitCode = await main().catch(() => 2);
