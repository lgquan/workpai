// This supervisor stays in the user's session so the new desktop never inherits UAC elevation.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as wait } from 'node:timers/promises';

const root = import.meta.dirname;
const desktop = resolve(root, '../../WorkPai.exe');
const id = randomBytes(16).toString('hex');
const server = createServer();
const timeout = AbortSignal.timeout(150000);
let connection;
let trial;
let restarting = false;

async function prepare({ archive, update }) {
  server.listen('\\\\.\\pipe\\workpai-' + id);
  await once(server, 'listening');
  const incoming = once(server, 'connection', { signal: timeout });
  const helper = spawn(join(root, 'WorkPaiUpdater.exe'), [id], { windowsHide: true, cwd: root, stdio: 'ignore' });
  const exited = once(helper, 'exit').then(() => null);
  const accepted = await Promise.race([incoming, exited]);
  if (!accepted) throw new Error('Authorization or staging failed');
  [connection] = accepted;
  server.close();
  connection.on('error', () => connection.destroy());
  const messages = createInterface({ input: connection });
  const lines = messages[Symbol.asyncIterator]();
  const header = Buffer.from(JSON.stringify(update));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(header.length);
  connection.write(length);
  connection.write(header);
  connection.write(await readFile(archive));
  if ((await lines.next()).value !== 'staged') throw new Error('Staging failed');
  return lines;
}

function launch(args) {
  const child = spawn(desktop, [...args, '--workpai-restore'], { cwd: dirname(desktop), detached: true, stdio: 'ignore' });
  child.unref();
  return child;
}

async function run(job) {
  const lines = await prepare(job);
  const disconnected = once(process, 'disconnect', { signal: timeout });
  const decision = Promise.race([once(process, 'message', { signal: timeout }), disconnected]);
  process.send('staged');
  if ((await decision)[0] !== 'restart') return;
  if (process.connected) await disconnected;
  restarting = true;
  // Wait for the previous Electron singleton to release its lock.
  for (let i = 0; i < 300; i++) {
    try { process.kill(job.pid, 0); } catch { break; }
    await wait(100);
  }
  if (!connection.writable) throw new Error('Updater stopped');
  const marker = join(dirname(job.archive), 'ready-' + id);
  trial = launch(['--workpai-trial=' + job.update.version, '--workpai-health=' + id]);
  await once(trial, 'spawn');
  for (let i = 0; i < 600 && trial.exitCode === null; i++) {
    const ready = await readFile(marker, 'utf8').catch(() => '');
    if (ready === job.update.version) {
      await rm(marker, { force: true });
      connection.write(Buffer.from([1]));
      if ((await lines.next()).value !== 'committed') throw new Error('Commit failed');
      await rm(job.archive, { force: true }).catch(() => {});
      return;
    }
    await wait(100);
  }
  throw new Error('Startup check failed');
}

const [job] = await once(process, 'message');
try {
  await run(job);
} catch {
  if (restarting) {
    const current = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
    if (current.version !== job.update.version) {
      if (trial?.pid && trial.exitCode === null) {
        const stopped = once(trial, 'exit');
        trial.kill();
        await stopped;
      }
      await writeFile(join(dirname(job.archive), 'failed-version'), job.update.version).catch(() => {});
      launch(['--workpai-rollback']);
    }
  } else if (process.connected) process.send('failed');
  process.exitCode = 1;
} finally {
  connection?.destroy();
  server.close();
  if (process.connected) process.disconnect();
}
