import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createReadStream, createWriteStream } from 'node:fs';
import { rename, rm, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { createGunzip } from 'node:zlib';
import { compareVersions, sha256 } from './updates.mjs';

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

export async function cleanDownloads(directory, version) {
  for (const file of await readdir(directory).catch(() => [])) {
    const match = /^WorkPai-(?:Update|Setup)-(\d{1,9}\.\d{1,9}\.\d{1,9})-x64\.(?:tar(?:\.gz)?|exe)(?:\.part)?$/.exec(file);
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
  const signal = AbortSignal.timeout(160000);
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
