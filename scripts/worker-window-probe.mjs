// Opt-in local UIA checks. Never pass a window title, application path or user
// document to this command. Every target must belong to this particular run.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import koffi from 'koffi';
import { createWindowCheck } from '../src/official/worker/window-check.mjs';
import { checkWindow, desktopUnlocked, listWindows, windowAppId } from '../src/official/windows-target.mjs';

const forms = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
[Windows.Forms.Application]::EnableVisualStyles()
if ($env:PROBE_CASE -in @('picker', 'picker-cancel')) {
  $owner = [Windows.Forms.Form]::new()
  $owner.Text = 'Parent-' + $env:PROBE_TITLE
  $owner.Show()
  $dialog = [Windows.Forms.OpenFileDialog]::new()
  # The modern dialog can omit its bottom buttons from the provider tree.
  # Exercise IDCANCEL on the classic Windows common dialog separately.
  $dialog.AutoUpgradeEnabled = $env:PROBE_CASE -ne 'picker-cancel'
  $dialog.Title = $env:PROBE_TITLE
  $dialog.InitialDirectory = $env:PROBE_ROOT
  $dialog.Filter = 'Probe files|*.txt'
  $dialog.RestoreDirectory = $true
  if ($dialog.ShowDialog($owner) -eq 'Cancel') { exit 0 }
  exit 2
}
$form = [Windows.Forms.Form]::new()
$form.Text = $env:PROBE_TITLE
$form.ClientSize = [Drawing.Size]::new(460, 300)
$form.StartPosition = 'CenterScreen'
$edit = [Windows.Forms.TextBox]::new()
$edit.AccessibleName = 'ProbeText'
$edit.SetBounds(18,18,200,30)
if ($env:PROBE_CASE -eq 'sensitive') { $edit.UseSystemPasswordChar = $true }
$button = [Windows.Forms.Button]::new()
$button.Text = 'ProbeInvoke'
$button.SetBounds(235,16,160,30)
if ($env:PROBE_CASE -eq 'editor') {
  $edit.Text = 'Original'
  $button.Text = 'SelectWord'
  $button.Add_Click({ [void]$edit.Focus(); $edit.Select(2, 6) })
  $save = [Windows.Forms.Button]::new()
  $save.Text = 'SaveDocument'
  $save.SetBounds(235,62,160,30)
  $state = [Windows.Forms.Label]::new()
  $state.Text = 'NotSaved'
  $state.SetBounds(18,62,200,30)
  $save.Add_Click({
    [IO.File]::WriteAllText((Join-Path $env:PROBE_ROOT 'saved.txt'), $edit.Text)
    $state.Text = 'Saved'
  })
  $form.Controls.AddRange(@($edit,$button,$save,$state))
  [Windows.Forms.Application]::Run($form)
  exit 0
}
if ($env:PROBE_CASE -eq 'lifecycle') {
  $form.Controls.Add($edit)
  $timer = [Windows.Forms.Timer]::new()
  $timer.Interval = 100
  $timer.Add_Tick({
    foreach ($event in @('move','minimize','restore','reopen')) {
      $request = Join-Path $env:PROBE_ROOT $event
      if (![IO.File]::Exists($request)) { continue }
      switch ($event) {
        'move' { $form.Left += 30; $edit.Text = 'Moved' }
        'minimize' { $form.WindowState = 'Minimized' }
        'restore' { $form.WindowState = 'Normal'; $edit.Text = 'Restored' }
        'reopen' { $timer.Stop(); $form.Close() }
      }
      [IO.File]::Delete($request)
    }
  })
  $timer.Start()
  [Windows.Forms.Application]::Run($form)
  if ($timer.Enabled) { exit 0 }
  $replacement = [Windows.Forms.Form]::new()
  $replacement.Text = $env:PROBE_TITLE
  $field = [Windows.Forms.TextBox]::new()
  $field.AccessibleName = 'ProbeText'
  $field.Text = 'Replacement'
  $replacement.Controls.Add($field)
  [Windows.Forms.Application]::Run($replacement)
  exit 0
}
$button.Add_Click({$edit.Text = 'Result_' + $edit.Text})
$close = [Windows.Forms.Button]::new()
$close.Text = 'ProbeClose'
$close.SetBounds(235,263,160,30)
$close.Add_Click({$form.Close()})
$list = [Windows.Forms.ListBox]::new()
$list.AccessibleName = 'ProbeList'
$list.SetBounds(18,62,377,200)
1..60 | ForEach-Object { [void]$list.Items.Add("ProbeItem$_") }
$form.Controls.AddRange(@($edit,$button,$list,$close))
$timer = [Windows.Forms.Timer]::new()
$timer.Interval = 100
$timer.Add_Tick({
  if ($list.TopIndex -gt 0) {
    [IO.File]::WriteAllText((Join-Path $env:PROBE_ROOT 'scrolled'), $list.TopIndex)
    $timer.Stop()
  }
})
$timer.Start()
[Windows.Forms.Application]::Run($form)
`;

async function waitFor(get, reason) {
  for (let i = 0; i < 80; i++) {
    const result = get();
    if (result) return result;
    await delay(125);
  }
  throw new Error(reason);
}

const shell = join(process.env.SystemRoot || '', 'System32/WindowsPowerShell/v1.0/powershell.exe');
// Launch through the OS so a packaged Calculator gets its application identity.
// The activation result (never a title search) identifies the process we own.
const activateCalculator = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class ProbeCalculator {
  [ComImport, Guid("45BA127D-10A8-46EA-8AB7-56EA9078943C")]
  class Manager {}
  [ComImport, Guid("2E941141-7F97-4756-BA1D-9DECDE894A3D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface Activation {
    uint ActivateApplication([MarshalAs(UnmanagedType.LPWStr)] string id, [MarshalAs(UnmanagedType.LPWStr)] string args, uint flags);
  }
  public static uint Start() {
    return ((Activation)new Manager()).ActivateApplication("Microsoft.WindowsCalculator_8wekyb3d8bbwe!App", null, 0);
  }
}
'@
if (Get-Process -Name CalculatorApp,Calculator -ErrorAction SilentlyContinue) { throw 'Calculator already running' }
[ProbeCalculator]::Start()
`;
const notepad3Path = String.raw`
$ErrorActionPreference = 'Stop'
if (Get-Process -Name Notepad3 -ErrorAction SilentlyContinue) { throw 'Notepad3 already running.' }
$key = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Image File Execution Options\notepad.exe'
$debugger = (Get-ItemProperty -LiteralPath $key -Name Debugger).Debugger
if ($debugger -notmatch '^"([A-Z]:\\[^"]+\\Notepad3\.exe)"\s+/z$') { throw 'Notepad3 replacement not found.' }
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$Matches[1]
`;

function query(script) {
  return execFileSync(shell, ['-NoProfile', '-NonInteractive', '-Command', script],
    { encoding: 'utf8', windowsHide: true }).trim();
}

async function launch(which, root, token) {
  if (which === 'calculator') {
    const pid = Number(query(activateCalculator));
    return { app: { pid, exitCode: null } };
  }
  if (which === 'paint' || which === 'notepad3') {
    const paint = which === 'paint';
    const executable = paint ? join(query(`
      if (Get-Process -Name mspaint -ErrorAction SilentlyContinue) { throw 'Paint already running.' }
      (Get-AppxPackage Microsoft.Paint -ErrorAction Stop).InstallLocation
    `), 'PaintApp/mspaint.exe') : query(notepad3Path);
    assert.ok(/^[A-Z]:\\/iu.test(executable) && existsSync(executable), 'Missing application');
    const file = join(root, token + (paint ? '.png' : '.txt'));
    await writeFile(file, paint
      ? Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
      : 'Synthetic ProbeText');
    const args = paint ? [file] : ['/n', '/f0', '/m', 'ProbeText', file];
    return { executable, app: spawn(executable, args, { cwd: root, stdio: 'ignore' }) };
  }
  const app = spawn(shell, [
    '-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', Buffer.from(forms, 'utf16le').toString('base64'),
  ], { env: { ...process.env, PROBE_TITLE: token, PROBE_ROOT: root, PROBE_CASE: which },
    cwd: root, stdio: 'ignore' });
  return { app };
}

async function probe(which, root) {
  const token = 'WorkPai-' + randomUUID();
  const calculator = which === 'calculator';
  const { executable, app } = await launch(which, root, token);
  const fixture = !executable && !calculator;
  const exited = !calculator && once(app, 'exit');
  const user = koffi.load('user32.dll');
  const dpi = user.func('uint32_t __stdcall GetDpiForWindow(uintptr_t)');
  const closeWindow = user.func('int __stdcall PostMessageW(uintptr_t, uint32_t, uintptr_t, intptr_t)');
  const child = user.func('uintptr_t __stdcall FindWindowExW(uintptr_t, uintptr_t, void *, void *)');
  const owner = user.func('uint32_t __stdcall GetWindowThreadProcessId(uintptr_t, _Out_ uint32_t *)');
  function ownsWindow(row) {
    if (app.exitCode !== null) return false;
    if (fixture) return row.pid === app.pid && row.title === token;
    if (!calculator) return row.pid === app.pid && row.path.toLowerCase() === executable.toLowerCase() && row.title.includes(token);
    if (!/^(计算器|Calculator)$/iu.test(row.title) || windowAppId(row) !== 'Microsoft.WindowsCalculator_8wekyb3d8bbwe!App') return false;
    if (row.pid === app.pid && row.appId === 'Microsoft.WindowsCalculator_8wekyb3d8bbwe!App') return true;
    // UWP apps can have a top-level ApplicationFrameHost rather than their own HWND.
    if (row.path.toLowerCase() !== join(process.env.SystemRoot, 'System32/ApplicationFrameHost.exe').toLowerCase()) return false;
    for (let id = child(BigInt(row.hwnd), 0, null, null); id; id = child(BigInt(row.hwnd), id, null, null)) {
      const pid = [0];
      owner(id, pid);
      if (pid[0] === app.pid) return true;
    }
    return false;
  }
  let target;
  let deny = false;
  assert.ok(app.pid);
  let handoffs = 0;
  const connect = () => createWindowCheck({
    controlled: true,
    handoff: async () => { handoffs++; },
    record: (_, action, status) => console.log(which, action, status),
    signal: AbortSignal.timeout(45_000),
    driver: () => import('../src/official/window-session.mjs'),
    approve(row, signal, step, control) {
      return !deny && !signal.aborted && ownsWindow(row) && target.hwnd === row.hwnd && row.title === target.title &&
        (step.action === 'inspect' || [control?.name, control?.automationId].includes(step.target));
    },
  });
  let worker = connect();
  try {
    if (!fixture) await delay(1900);
    target = await waitFor(() => {
      if (app.exitCode !== null) throw new Error('Probe window failed: ' + app.exitCode);
      return listWindows(fixture ? token : undefined).find(ownsWindow);
    }, 'No probe window');
    await delay(1100);
    const { title } = target;
    console.log(which, 'DPI', dpi(BigInt(target.hwnd)));
    async function run(action, targetName, extra = {}) {
      checkWindow(target);
      assert.ok(ownsWindow(target));
      const result = await worker.run({ title, action, ...(targetName && { target: targetName }), ...extra });
      assert.equal(result.status, 'completed');
      const rows = result.controls;
      if (action !== 'inspect') assert.equal(result.dispatched, true);
      assert.equal(result.truncated, false);
      return rows;
    }
    if (which === 'sensitive') {
      const observed = await worker.run({ title, action: 'inspect' });
      assert.equal(observed.status, 'handoff');
      assert.equal(handoffs, 1);
      assert.equal(observed.controls, undefined);
      await assert.rejects(worker.run({ title, action: 'inspect' }));
      return;
    }
    const initial = await run('inspect');
    if (which === 'controls') {
      const value = await run('setValue', 'ProbeText', { value: 'Worker' });
      assert.ok(value.some(row => row.name === 'ProbeText' && row.value === 'Worker'));
      const changed = await run('invoke', 'ProbeInvoke');
      assert.ok(changed.some(row => row.name === 'ProbeText' && row.value === 'Result_Worker'));
      await delay(300);
      await run('inspect');
      const selected = await run('select', 'ProbeItem2');
      assert.ok(selected.some(row => row.name === 'ProbeItem2' && row.selected));
      await run('scroll', 'ProbeList', { direction: 'down' });
      await waitFor(() => existsSync(join(root, 'scrolled')), 'ListBox.TopIndex did not move');
      await delay(350);
      await run('inspect');
      const closed = await worker.run({ title, action: 'invoke', target: 'ProbeClose' });
      assert.equal(closed.status, 'unknown');
      await waitFor(() => app.exitCode !== null, 'Fixture remained open');
      assert.equal(app.exitCode, 0);
      await assert.rejects(worker.run({ title, action: 'inspect' }));
    } else if (which === 'editor') {
      const field = rows => rows.find(r => r.name === 'ProbeText');
      const value = '嗨 Worker 世界';
      const file = join(root, 'saved.txt');
      assert.equal(field(initial)?.value, 'Original');
      assert.equal(field(await run('setValue', 'ProbeText', { value }))?.value, value);
      assert.equal(field(await run('invoke', 'SelectWord'))?.selectedText, 'Worker');
      assert.equal(existsSync(file), false);
      const saved = await run('invoke', 'SaveDocument');
      assert.ok(saved.some(r => r.name === 'Saved'));
      assert.equal(field(saved)?.value, value);
      assert.equal(await readFile(file, 'utf8'), value);
    } else if (which === 'lifecycle') {
      const rect = user.func('int __stdcall GetWindowRect(uintptr_t, void *)');
      function windowLeft() {
        checkWindow(target);
        const bounds = Buffer.alloc(16);
        assert.ok(rect(BigInt(target.hwnd), bounds), 'Missing fixture window bounds');
        return bounds.readInt32LE();
      }
      async function change(event) {
        const request = join(root, event);
        await writeFile(request, '');
        await waitFor(() => !existsSync(request), 'Missing fixture event ' + event);
      }
      async function reconnect(value) {
        await waitFor(() => worker.revoked, 'Stale session still active');
        assert.throws(() => worker.screenshotTarget(title));
        await assert.rejects(worker.run({ title, action: 'setValue', target: 'ProbeText', value: 'Stale' }));
        await worker.close();
        worker = connect();
        const rows = await run('inspect');
        assert.ok(rows.some(r => r.name === 'ProbeText' && r.value === value));
      }
      const left = windowLeft();
      await change('move');
      assert.ok(windowLeft() > left, 'Window did not move to the right');
      assert.ok((await run('inspect')).some(r => r.name === 'ProbeText' && r.value === 'Moved'));
      await change('minimize');
      await waitFor(() => worker.revoked, 'Minimized window still authorized');
      assert.throws(() => checkWindow(target));
      await change('restore');
      await waitFor(() => listWindows(title).some(ownsWindow), 'Window was not restored');
      await reconnect('Restored');
      const previous = target;
      await change('reopen');
      target = await waitFor(() => listWindows(title).find(row => ownsWindow(row) && row.hwnd !== previous.hwnd),
        'Missing same-title replacement');
      assert.throws(() => checkWindow(previous));
      await reconnect('Replacement');
    } else if (which === 'calculator') {
      const result = row => row.automationId === 'CalculatorResults';
      assert.ok(/0$/u.test(initial.find(result)?.name));
      for (const id of ['num1Button', 'plusButton', 'num2Button', 'equalButton']) {
        await run('invoke', id);
        await delay(300);
        const state = await run('inspect');
        if (id === 'equalButton') assert.ok(/(?:^|\D)3$/u.test(state.find(result)?.name));
      }
    } else if (which === 'notepad3') {
      assert.ok(initial.some(r => r.role === 'Button' && /^(查找|Find)/iu.test(r.name) && r.actions.includes('invoke')));
      // Scintilla may not expose document text, selection or Value.SetValue.
      console.log('Notepad3 UIA', {
        readable: initial.some(r => r.value?.includes('ProbeText')),
        selected: initial.some(r => r.selectedText === 'ProbeText'),
        writableControls: initial.filter(r => r.actions.includes('setValue')).length,
      });
    } else if (which === 'paint') {
      const menu = initial.find(r => r.role === 'MenuItem' && /^(查看|View)/u.test(r.name) && r.actions.includes('invoke'));
      assert.ok(menu);
      // Paint exposes the popup as an unnamed Menu in a new Window, without
      // child command names. A replacement ID alone is not evidence of opening.
      const popup = rows => rows.filter(row => row.role === 'Menu' || row.role === 'Window');
      const original = popup(initial);
      const added = rows => popup(rows).filter(row => !original.some(old => old.id === row.id));
      await run('invoke', menu.name);
      await delay(800);
      const opened = await run('inspect');
      assert.equal(popup(opened).length, original.length + 2, 'View popup did not appear');
      assert.deepEqual(added(opened).map(row => row.role).sort(), ['Menu', 'Window']);
      await run('invoke', menu.name);
      await delay(800);
      const closed = await run('inspect');
      assert.equal(popup(closed).length, original.length);
      assert.equal(added(closed).length, 0, 'View menu remained open');
      const selection = closed.find(r => r.role === 'RadioButton' && /^(选择|Select)/u.test(r.name) && r.actions.includes('select'));
      assert.ok(selection);
      const selected = await run('select', selection.name);
      assert.ok(selected.some(r => r.name === selection.name && r.role === selection.role && r.selected));
    } else if (which === 'picker-cancel') {
      const cancel = initial.find(r => r.role === 'Button' && r.automationId === '2' && r.actions.includes('invoke'));
      assert.ok(cancel, 'Missing IDCANCEL');
      const closed = await worker.run({ title, action: 'invoke', target: cancel.automationId });
      assert.equal(closed.status, 'unknown', 'Closing a dialog invalidates the authorized window');
      await waitFor(() => app.exitCode !== null, 'Picker remained open');
      assert.equal(app.exitCode, 0, 'OpenFileDialog did not report Cancel');
      await assert.rejects(worker.run({ title, action: 'inspect' }));
      console.log('picker-cancel native IDCANCEL verified');
    } else {
      await delay(500);
      await run('inspect');
      const item = initial.find(r => /^ProbeItem02(\.txt)?$/u.test(r.name) && r.actions.includes('select'));
      assert.ok(item);
      const selected = await run('select', item.name);
      assert.ok(selected.some(r => r.name === item.name && r.selected));
      await delay(400);
      await run('inspect');
      const scroller = selected.find(r => r.role === 'List' && r.actions.includes('scroll'));
      assert.ok(scroller?.name);
      const scrolled = await run('scroll', scroller.name, { direction: 'down' });
      assert.ok(scrolled.some(r => /^ProbeItem\d+(\.txt)?$/u.test(r.name) && !selected.some(old => old.name === r.name)));
      // Some builds omit the bottom row of dialog buttons in their UIA tree.
      // Reject the next operation, check the session is gone, then dismiss
      // only our own modal dialog as fixture cleanup.
      deny = true;
      const cancel = await worker.run({ title, action: 'scroll', target: scroller.name, direction: 'up' });
      assert.equal(cancel.status, 'skipped');
      await assert.rejects(worker.run({ title, action: 'inspect' }));
      checkWindow(target);
      assert.ok(closeWindow(BigInt(target.hwnd), 0x10, 0, 0));
      await waitFor(() => app.exitCode !== null, 'Picker remained open');
      assert.equal(app.exitCode, 0, 'OpenFileDialog did not report Cancel');
      console.log('picker dialog result Cancel');
    }
  } finally {
    try {
      await worker.close();
      if (target && app.exitCode === null && listWindows(target.title).some(row => row.hwnd === target.hwnd && ownsWindow(row))) {
        checkWindow(target);
        assert.ok(closeWindow(BigInt(target.hwnd), 0x10, 0, 0), 'Could not close the probe window');
      }
      if (target && !fixture) {
        // A minimized window disappears from listWindows but still owns the
        // document. Check the original HWND independently of visibility.
        await waitFor(() => {
          const pid = [0];
          return owner(BigInt(target.hwnd), pid) !== target.thread || pid[0] !== target.pid;
        }, 'Probe window still open after cleanup');
      }
    } finally {
      if (!calculator && app.exitCode === null) {
        await Promise.race([exited, delay(1500, undefined, { ref: false })]);
        if (app.exitCode === null && fixture) {
          assert.ok(app.kill(), 'Could not stop the probe fixture');
          await exited;
        }
        if (app.exitCode === null && !fixture) app.unref();
      }
    }
  }
}

const which = process.argv[2];
const cases = ['controls', 'sensitive', 'editor', 'lifecycle', 'picker', 'picker-cancel', 'calculator', 'paint', 'notepad3'];
if (process.platform !== 'win32' || process.arch !== 'x64' || process.argv.length !== 3 ||
    !cases.includes(which)) {
  console.log('Windows x64: node scripts/worker-window-probe.mjs ' + cases.join('|'));
  process.exitCode = 2;
} else {
  assert.ok(desktopUnlocked(), 'Unlock Windows before running a probe.');
  const temp = await mkdtemp(join(tmpdir(), 'workpai-window-probe-'));
  try {
    const root = join(temp, 'files');
    await mkdir(root);
    for (const key of ['TEMP', 'TMP', 'HOME', 'USERPROFILE', 'WORKPAI_DATA_DIR']) process.env[key] = temp;
    if (which === 'picker') {
      for (let n = 1; n <= 35; n++) await writeFile(join(root, 'ProbeItem' + String(n).padStart(2, '0') + '.txt'), '');
    }
    await probe(which, root);
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}
