import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';

import { NativeWindow } from '../lib/native-window.js';

async function fakeElectron(t, { sendWrongNonce = false } = {}) {
  const pluginRoot = await mkdtemp(join(tmpdir(), 'screen-voice electron '));
  const desktop = join(pluginRoot, 'desktop');
  const eventsPath = join(pluginRoot, 'events.jsonl');
  const nativeWindow = new NativeWindow(pluginRoot, {
    ...process.env,
    WORKPAI_SCREEN_VOICE_REALTIME_ELECTRON: process.execPath,
    SCREEN_VOICE_TEST_EVENTS: eventsPath,
  });
  t.after(async () => {
    nativeWindow.dispose();
    await rm(pluginRoot, { recursive: true, force: true, maxRetries: 5 });
  });
  await mkdir(desktop);
  await writeFile(eventsPath, '');
  await writeFile(join(desktop, 'package.json'), JSON.stringify({ main: 'fake.cjs' }));
  await writeFile(join(desktop, 'fake.cjs'), [
    "const { appendFileSync } = require('node:fs');",
    "const { createConnection } = require('node:net');",
    "const { createInterface } = require('node:readline');",
    "const record = (event) => appendFileSync(process.env.SCREEN_VOICE_TEST_EVENTS, JSON.stringify({ pid: process.pid, ...event }) + '\\n');",
    "const pipe = process.env.WORKPAI_SCREEN_VOICE_REALTIME_PIPE;",
    "const start = () => {",
    "  const socket = createConnection(pipe);",
    "  const reply = (event) => socket.write(JSON.stringify(event) + '\\n');",
    "  record({ action: 'start', args: process.argv.slice(2) });",
    "  const lines = createInterface({ input: socket });",
    "  lines.on('line', (line) => {",
    "    const command = JSON.parse(line);",
    "    record(command);",
    "    if (command.url === 'crash') process.exit(7);",
    "    if (command.url === 'reject') reply({id: command.id, ok: false, reason: 'could not load'});",
    "    else reply({id: command.id, ok: true});",
    "  });",
    "  lines.on('close', () => record({ action: 'eof' }));",
    "  reply({event: 'ready', nonce: process.env.WORKPAI_SCREEN_VOICE_REALTIME_NONCE});",
    "};",
    ...(sendWrongNonce ? [
      "const wrong = createConnection(pipe);",
      "wrong.write(JSON.stringify({ event: 'ready', nonce: 'wrong nonce' }) + '\\n');",
      "wrong.on('data', () => { record({ action: 'unauthenticated-data' }); wrong.destroy(); });",
      "wrong.on('close', () => { record({ action: 'unauthenticated-close' }); start(); });",
    ] : ["start();"]),
  ].join('\n'));
  const events = async (expectedCount) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const contents = await readFile(eventsPath, 'utf8');
      const recorded = contents.split('\n').slice(0, -1).map((line) => JSON.parse(line));
      if (recorded.length >= expectedCount) return recorded;
      await wait(20);
    }
    assert.fail('Electron commands or connection closure were not received');
  };
  return { nativeWindow, events };
}

test('native window reuses the child, then closes it and starts a fresh process', async (t) => {
  const { nativeWindow, events } = await fakeElectron(t);
  await nativeWindow.close();
  await Promise.all([nativeWindow.open('first', 'first URL'), nativeWindow.open('second', 'second URL')]);
  await nativeWindow.close('first');
  await nativeWindow.close('second');
  const firstProcess = await events(5);
  assert.deepEqual(firstProcess.map(({ action }) => action), ['start', 'open', 'open', 'close', 'eof']);
  assert.equal(new Set(firstProcess.map(({ pid }) => pid)).size, 1);
  assert.deepEqual(firstProcess[0].args, []);
  assert.equal(firstProcess[1].url, 'first URL');
  assert.equal(firstProcess[2].url, 'second URL');

  await nativeWindow.open('third', 'third URL');
  nativeWindow.dispose();
  const afterReopen = await events(8);
  assert.deepEqual(afterReopen.slice(5).map(({ action }) => action), ['start', 'open', 'eof']);
  assert.notEqual(afterReopen[5].pid, firstProcess[0].pid);
});

test('native window can retry after a rejected command and a child process crash', async (t) => {
  const { nativeWindow, events } = await fakeElectron(t);
  await assert.rejects(nativeWindow.open('first', 'reject'), /could not load/);
  await events(3);
  await assert.rejects(nativeWindow.open('first', 'crash'), /已退出（7）|连接已断开/);
  await nativeWindow.open('first', 'recovered');
  await nativeWindow.close();
  const recorded = await events(9);
  assert.equal(recorded.find(({ url }) => url === 'recovered')?.action, 'open');
  assert.equal(recorded.filter(({ action }) => action === 'start').length, 3);
});

test('native window sends the authenticated URL only after verifying the child nonce', async (t) => {
  const { nativeWindow, events } = await fakeElectron(t, { sendWrongNonce: true });
  await nativeWindow.open('first', 'http://localhost/?token=test');
  await nativeWindow.close('first');
  const recorded = await events(5);
  assert.deepEqual(recorded.map(({ action }) => action), ['unauthenticated-close', 'start', 'open', 'close', 'eof']);
  assert.equal(recorded[2].url, 'http://localhost/?token=test');
});
