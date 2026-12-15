import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, rename, rm, readdir, stat, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { createGunzip } from 'node:zlib';
import { compareVersions, runtimeName, sha256, updateName } from './updates.mjs';

export async function checkUpdateSpace(cache, install, update) {
  await mkdir(cache, { recursive: true });
  const file = join(cache, update.kind === 'runtime' ? runtimeName(update.version) : updateName(update.version));
  const [cacheDisk, installDisk, cacheDir, installDir, partial, cached] = await Promise.all([
    statfs(cache), statfs(install), stat(cache), stat(install), stat(file + '.part').catch(() => null), stat(file).catch(() => null),
  ]);
  // Both the private verified tar and the extracted slot exist during staging.
  const staging = 2 * update.rawSize + 128 * 1024 ** 2;
  const existing = cached?.size === update.size ? update.size : (partial?.size ?? 0);
  const pending = Math.max(0, update.size - existing);
  const required = pending + update.rawSize + (cacheDir.dev === installDir.dev ? staging : 0);
  if (cacheDisk.bavail * cacheDisk.bsize < required || installDisk.bavail * installDisk.bsize < staging) {
    throw Object.assign(new Error('Insufficient update space'), { code: 'ENOSPC' });
  }
}

export async function unpackApplication(file, update, signal) {
  const archive = file.slice(0, -3);
  const temporary = archive + '.part';
  try {
    let bytes = 0;
    await pipeline(createReadStream(file), createGunzip(), async function* (stream) {
      for await (const chunk of stream) {
        bytes += chunk.length;
        if (bytes > update.rawSize) throw new Error('Unexpected application size');
        yield chunk;
      }
    }, createWriteStream(temporary), { signal });
    if (bytes !== update.rawSize || await sha256(temporary) !== update.rawHash) throw new Error('Invalid application');
    await rename(temporary, archive);
    return archive;
  } finally {
    await rm(temporary, { force: true });
  }
}

// A writable installation can expand the runtime before showing the prompt. For
// Program Files the verified tar stays in the user cache until Windows approves.
export async function prepareRuntime(install, archive, update, signal) {
  const slots = join(install, 'r');
  const ready = join(slots, '.ready-' + update.version);
  let staging;
  try {
    staging = await mkdtemp(join(slots, '.expand-'));
  } catch (error) {
    if (['EPERM', 'EACCES'].includes(error.code)) return;
    throw error;
  }
  try {
    const tar = join(process.env.SystemRoot, 'System32', 'tar.exe');
    await promisify(execFile)(tar, ['-xf', archive, '-C', staging], { windowsHide: true, timeout: 300000, signal });
    signal.throwIfAborted();
    await rm(ready, { recursive: true, force: true });
    await rename(staging, ready);
  } finally {
    await rm(staging, { recursive: true, force: true, maxRetries: 2 });
  }
}

export async function cleanDownloads(directory, version) {
  for (const file of await readdir(directory).catch(() => [])) {
    const match = /^WorkPai-(?:Update|Runtime|Setup)-(\d{1,9}\.\d{1,9}\.\d{1,9})-x64\.(?:tar(?:\.gz)?|exe)(?:\.part)?$/.exec(file);
    if (match && compareVersions(match[1], version) <= 0) await rm(join(directory, file), { force: true }).catch(() => {});
  }
}

export async function isMetered(root) {
  try {
    await promisify(execFile)(join(root, 'WorkPaiUpdater.exe'), ['cost'], { windowsHide: true, timeout: 5000 });
    return false;
  } catch { return true; }
}

export async function restartWithUpdate({ root, archive, update, idle, quit }) {
  if (!await idle()) return 'busy';
  const child = spawn(join(root, '../node/node.exe'), [join(root, 'restart.mjs')], {
    cwd: root, detached: true, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  let accepted = false;
  const send = message => new Promise((resolve, reject) => {
    child.send(message, error => error ? reject(error) : resolve());
  });
  const signal = AbortSignal.timeout(490000);
  try {
    const result = Promise.race([once(child, 'message', { signal }), once(child, 'exit', { signal })]);
    const [response] = await Promise.all([result, send({ archive, update, pid: process.pid })]);
    if (response[0] !== 'staged') return 'installError';
    // Authorization can take time. Work started in the meantime must not be interrupted.
    if (!await idle()) return 'busy';
    await send('restart');
    accepted = true;
    child.unref();
    child.channel.unref();
    quit();
    return 'restarting';
  } finally {
    if (!accepted && child.connected) child.disconnect();
  }
}
