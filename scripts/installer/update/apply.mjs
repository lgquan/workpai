// Runs from the installed application, with elevation only for protected locations.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { once } from 'node:events';
import { join } from 'node:path';
import { compareVersions, verifyUpdate } from './updates.mjs';

const root = import.meta.dirname;
const versions = join(root, 'v');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const pointer = join(root, 'package.json');
const readJson = async file => JSON.parse(await readFile(file, 'utf8'));

function packetReader(socket) {
  const stream = socket[Symbol.asyncIterator]();
  let pending = Buffer.alloc(0);
  return async size => {
    const bytes = Buffer.alloc(size);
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

async function apply(socket, staging) {
  const receive = packetReader(socket);
  const current = await readJson(pointer);
  const length = (await receive(4)).readUInt32BE();
  if (!length || length > 4096) throw new Error('Invalid metadata');
  const update = JSON.parse(await receive(length));
  const key = await readFile(join(root, 'update-public.pem'));
  if (typeof update.version !== 'string' || compareVersions(update.version, current.version) <= 0) {
    throw new Error('Expected newer version');
  }
  verifyUpdate(update, key, update.version, current.runtime);
  // Verify the exact bytes passed to tar, never trust a writable staging directory.
  const bytes = await receive(update.rawSize);
  if (digest(bytes) !== update.rawHash) throw new Error('Invalid payload');
  const tar = join(process.env.SystemRoot, 'System32', 'tar.exe');
  const extraction = spawnSync(tar, ['-xf', '-', '-C', staging], { input: bytes, windowsHide: true, timeout: 90000 });
  if (extraction.status !== 0) throw new Error('Extraction failed');
  const pkg = await readJson(join(staging, 'package.json'));
  if (pkg.version !== update.version || pkg.name !== current.name) throw new Error('Wrong application');
  const target = join(versions, update.version);
  // Only an interrupted, uncommitted trial can already occupy this newer slot.
  await rm(target, { recursive: true, force: true });
  await rename(staging, target);
  socket.write('staged\n');
  try {
    if ((await receive(1))[0] !== 1) throw new Error('Trial canceled');
  } catch (error) {
    await rm(target, { recursive: true, force: true, maxRetries: 2 });
    throw error;
  }
  if ((await readJson(pointer)).version !== current.version) throw new Error('Installation changed');
  const next = { ...current, version: update.version };
  const temporary = pointer + '.next';
  await writeFile(temporary, JSON.stringify(next) + '\n', { flush: true });
  await rename(temporary, pointer);
  socket.end('committed\n');
  // Only version slots created by this updater are eligible for cleanup.
  const previous = join(versions, current.version);
  await rm(previous, { recursive: true, force: true, maxRetries: 2 }).catch(() => {});
}

async function main() {
  const id = process.argv[2];
  if (!/^[a-f0-9]{32}$/.test(id)) return 2;
  let staging;
  try {
    await mkdir(versions, { recursive: true });
    staging = await mkdtemp(join(versions, '.prepare-'));
  } catch (error) {
    return ['EACCES', 'EPERM'].includes(error.code) ? 5 : 2;
  }
  const channel = '\\\\.\\pipe\\workpai-';
  const lock = createServer(client => client.destroy());
  let socket;
  try {
    lock.listen(channel + 'installer-' + digest(root.toLowerCase()));
    await once(lock, 'listening');
    socket = connect(channel + id);
    socket.setTimeout(150000, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    await once(socket, 'connect');
    await apply(socket, staging);
    return 0;
  } finally {
    socket?.end();
    lock.close();
    await rm(staging, { recursive: true, force: true });
  }
}

process.exitCode = await main().catch(() => 2);
