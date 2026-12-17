import childProcess from 'node:child_process';
import { join } from 'node:path';

// Windows PowerShell can read WinRT sessions but cannot subscribe to their
// events. Reuse one manager for the pending reminders and report only a bit.
const probe = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$type = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager,Windows.Media.Control,ContentType=WindowsRuntime]
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetGenericArguments().Count -eq 1 -and $_.GetParameters().Count -eq 1
} | Select-Object -First 1
$task = $asTask.MakeGenericMethod($type).Invoke($null, @($type::RequestAsync()))
if (-not $task.Wait(5000)) { exit 1 }
$manager = $task.Result

# EOF also ends the helper if WorkPai exits unexpectedly.
$closed = [IO.StreamReader]::new([Console]::OpenStandardInput()).ReadLineAsync()
do {
  $playing = '0'
  foreach ($session in $manager.GetSessions()) {
    try { $info = $session.GetPlaybackInfo() } catch { continue }
    if ($info.PlaybackStatus -eq 'Playing' -and $info.PlaybackType -notin 'Music','Image') {
      $playing = '1'
      break
    }
  }
  [Console]::Write($playing)
} until ($closed.Wait(1000))
`;

export function startMediaWatch(onPlaying) {
  if (process.platform !== 'win32' || !process.env.SystemRoot) return () => {};
  const shell = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const child = childProcess.spawn(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', probe], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  });
  let stopped = false;
  child.on('error', () => { stopped = true; });
  child.stdout.on('data', data => {
    if (!stopped && data.includes('1')) onPlaying();
  });
  return () => {
    if (stopped) return;
    stopped = true;
    child.kill();
  };
}
