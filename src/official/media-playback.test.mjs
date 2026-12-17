import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { startMediaWatch } from './media-playback.mjs';

const windows = { skip: process.platform !== 'win32', timeout: 15_000 };

test('the hidden Windows media probe reads only a playback flag and exits on parent EOF', windows, async t => {
  const launch = t.mock.method(childProcess, 'spawn');
  const stop = startMediaWatch(() => {});
  t.after(stop);
  const [{ arguments: [, args, options], result: child }] = launch.mock.calls;
  assert.equal(options.windowsHide, true);
  assert.doesNotMatch(args.at(-1), /MediaProperties|Title|SourceAppUserModelId/u);
  const closed = once(child, 'close', { signal: t.signal });
  const [sample] = await once(child.stdout, 'data', { signal: t.signal });
  assert.match(sample.toString(), /^[01]+$/u);
  child.stdin.end();
  assert.equal((await closed)[0], 0);
});

test('one watcher notices a secondary video and an unknown source, then stops reporting after playback', windows, async t => {
  // Exercise the same PowerShell filter without changing the user's playback.
  const sessions = `
function Session($state, $kind) {
  $item = [pscustomobject]@{ PlaybackStatus = $state; PlaybackType = $kind }
  $item | Add-Member ScriptMethod GetPlaybackInfo { return $this }
  return $item
}
$manager = [pscustomobject]@{ Step = 0 }
$manager | Add-Member ScriptMethod GetSessions {
  $this.Step++
  Session Playing Music
  switch ($this.Step) {
    1 { Session Paused Video }
    2 { Session Playing Video }
    3 { Session Playing $null }
    4 { Session Stopped Video }
  }
}
`;
  const { spawn } = childProcess;
  const launch = t.mock.method(childProcess, 'spawn', (shell, args, options) => {
    const script = args.at(-1).replace('$manager = $task.Result', sessions);
    return spawn(shell, [...args.slice(0, -1), script], options);
  });
  let observed = false;
  const stop = startMediaWatch(() => { observed = true; });
  t.after(stop);
  const child = launch.mock.calls[0].result;
  let flags = '';
  child.stdout.on('data', data => {
    flags += data;
    if (flags.length >= 4) stop();
  });
  await once(child, 'close', { signal: t.signal });
  assert.equal(flags.slice(0, 4), '0110');
  assert.equal(observed, true);
  assert.equal(launch.mock.callCount(), 1);
  assert.equal(child.killed, true);
});
