import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { patternProbe } from './marina-desktop-patterns.mjs';

// Read the foreground accessibility tree in a separate, cancellable process.
// UIA reports physical pixels, including Chromium documents exposed by Windows.
// No commands or model strings are evaluated in the probe.
const controlProbe = nativeControls => `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase
$cache = [System.Windows.Automation.CacheRequest]::new()
$cache.TreeScope = [System.Windows.Automation.TreeScope]::Subtree
$cache.TreeFilter = [System.Windows.Automation.Automation]::ControlViewCondition
foreach ($property in @(
  [System.Windows.Automation.AutomationElement]::RuntimeIdProperty,
  [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
  [System.Windows.Automation.AutomationElement]::NameProperty,
  [System.Windows.Automation.AutomationElement]::BoundingRectangleProperty,
  [System.Windows.Automation.AutomationElement]::IsEnabledProperty,
  [System.Windows.Automation.AutomationElement]::IsOffscreenProperty,
  [System.Windows.Automation.AutomationElement]::IsPasswordProperty,
  [System.Windows.Automation.AutomationElement]::HasKeyboardFocusProperty,
  [System.Windows.Automation.WindowPattern]::IsModalProperty,
  [System.Windows.Automation.SelectionItemPattern]::IsSelectedProperty,
  [System.Windows.Automation.TogglePattern]::ToggleStateProperty,
  [System.Windows.Automation.ExpandCollapsePattern]::ExpandCollapseStateProperty
)) { $cache.Add($property) }
$patterns = ${nativeControls ? '$true' : '$false'}
${nativeControls ? patternProbe : ''}
${editorProbe}
${readControls}
`;

export const editorProbe = `
function Read-Editor($element, $item) {
  $pattern = $null
  try {
    if ($element.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$pattern)) {
      $ranges = $pattern.GetVisibleRanges()
      if ($ranges.Count) {
        $text = $ranges[0].GetText(513)
        if ($text.Length -gt 512 -or $ranges.Count -gt 1) { $item.valueTruncated = $true }
        $item.value = $text.Substring(0, [Math]::Min(512, $text.Length))
      }
      if ($item.focused) {
        $start = [System.Windows.Automation.Text.TextPatternRangeEndpoint]::Start
        $end = [System.Windows.Automation.Text.TextPatternRangeEndpoint]::End
        if ($ranges.Count) {
          $visible = $ranges[0]
          # A single short viewport may cover just the last line after scrolling.
          # Compare endpoints only. Never read the document's off-screen text.
          if (!$item.valueTruncated) {
            try {
              $document = $pattern.DocumentRange
              if ($visible.CompareEndpoints($start, $document, $start) -ne 0 -or
                  $visible.CompareEndpoints($end, $document, $end) -ne 0) { $item.valueTruncated = $true }
            } catch { $item.valueTruncated = $true }
          }
        }
        $selection = $pattern.GetSelection()
        if ($selection.Count) {
          $text = $selection[0].GetText(257)
          if ($text.Length -gt 256 -or $selection.Count -gt 1) { $item.selectionTruncated = $true }
          $item.selection = $text.Substring(0, [Math]::Min(256, $text.Length))
        }
        if ($selection.Count -eq 1 -and $ranges.Count) {
          if ($visible.CompareEndpoints($start, $selection[0], $start) -le 0 -and
              $visible.CompareEndpoints($end, $selection[0], $end) -ge 0) {
            $prefix = $visible.Clone()
            $prefix.MoveEndpointByRange($end, $selection[0], $start)
            $offset = $prefix.GetText(513).Length
            if ($offset -le 512) { $item.selectionStart = $offset }
          }
        }
      }
    } elseif ($element.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pattern)) {
      $value = $pattern.Current.Value
      if ($value.Length -le 512) { $item.value = $value } else { $item.valueTruncated = $true }
    }
  } catch {}
}
`;

const readControls = `
function Read-Controls($query, $armed) {
  $window = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr][Int64]$query.hwnd)
  $root = $window.GetUpdatedCache($cache)
  $hits = @{}
  if ($query.point) {
    $point = [System.Windows.Point]::new($query.point.x, $query.point.y)
    $hit = [System.Windows.Automation.AutomationElement]::FromPoint($point)
    # An expander exposes its header button and content as child controls.
    # Only a direct native expand/collapse can target that exact ancestor.
    $ancestor = $patterns -and $query.prepare.operation -in 'expand','collapse'
    for ($depth = 0; $hit -and $depth -lt 6; $depth++) {
      $key = $hit.GetRuntimeId() -join '.'
      $hits[$key] = $true
      if ($ancestor -and $key -ceq $query.prepare.key) { break }
      if (!$ancestor -and $hit.Current.ControlType -notin @(
        [System.Windows.Automation.ControlType]::Text,
        [System.Windows.Automation.ControlType]::Image
      )) { break }
      $hit = [System.Windows.Automation.TreeWalker]::ControlViewWalker.GetParent($hit)
    }
  }
  $bounds = $query.bounds
  $stack = [Collections.Stack]::new()
  $stack.Push(@{ element = $root; context = ''; path = '' })
  $items = [Collections.Generic.List[object]]::new()
  $truncated = $false
  $modal = $false
  for ($visited = 0; $stack.Count -and $visited -lt 1000; $visited++) {
    $node = $stack.Pop()
    $element = $node.element
    $state = $element.Cached
    if ($state.IsPassword) { continue }
    $key = $element.GetCachedPropertyValue([System.Windows.Automation.AutomationElement]::RuntimeIdProperty) -join '.'
    $role = $state.ControlType.ProgrammaticName.Split('.')[-1]
    $name = [string]$state.Name
    if ($name.Length -gt 160) { $name = $name.Substring(0,160) }
    $rect = $state.BoundingRectangle
    $visible = !$state.IsOffscreen -and !$rect.IsEmpty -and $rect.Width -gt 0 -and $rect.Height -gt 0
    if ($visible -and $role -eq 'Window') {
      $dialog = $element.GetCachedPropertyValue([System.Windows.Automation.WindowPattern]::IsModalProperty, $true)
      if ($dialog -is [bool] -and $dialog) { $modal = $true }
    }
    $children = $element.CachedChildren
    if ($children) {
      $selectionContainer = $node.selectionContainer
      if ($patterns) {
        $multiple = $element.GetCachedPropertyValue([System.Windows.Automation.SelectionPattern]::CanSelectMultipleProperty, $true)
        if ($multiple -is [bool]) { $selectionContainer = if (!$multiple) { $key } }
      }
      $context = $node.context
      if ($visible -and $name -and $node.path) {
        $context = ($context + ' / ' + $name).Trim(' /'.ToCharArray())
        if ($context.Length -gt 120) { $context = $context.Substring($context.Length - 120) }
      }
      $path = $node.path + '/' + $key
      for ($i = $children.Count - 1; $i -ge 0; $i--) {
        $stack.Push(@{ element = $children[$i]; context = $context; path = $path; selectionContainer = $selectionContainer })
      }
    }
    if (!$visible -or !$key -or !$node.path) { continue }
    if (!$name -and !$state.HasKeyboardFocus -and $role -in 'Group','Pane','Text','Custom','Image') { continue }
    $left = [Math]::Max([double]$bounds.x, [Math]::Ceiling($rect.Left))
    $top = [Math]::Max([double]$bounds.y, [Math]::Ceiling($rect.Top))
    $right = [Math]::Min([double]($bounds.x + $bounds.width), [Math]::Floor($rect.Right))
    $bottom = [Math]::Min([double]($bounds.y + $bounds.height), [Math]::Floor($rect.Bottom))
    if ($left -ge $right -or $top -ge $bottom) { continue }
    if ($items.Count -ge 160 -and !$state.HasKeyboardFocus) {
      $truncated = $true
      continue
    }
    $item = @{
      key = $key; role = $role; name = $name; enabled = $state.IsEnabled
      x = $left; y = $top; width = $right - $left; height = $bottom - $top
      path = $node.path; context = $node.context; hit = $hits.ContainsKey($key)
    }
    if ($state.HasKeyboardFocus) { $item.focused = $true }
    $selected = $element.GetCachedPropertyValue([System.Windows.Automation.SelectionItemPattern]::IsSelectedProperty, $true)
    if ($selected -is [bool]) { $item.selected = $selected }
    $toggle = $element.GetCachedPropertyValue([System.Windows.Automation.TogglePattern]::ToggleStateProperty, $true)
    if ($toggle -is [System.Windows.Automation.ToggleState]) { $item.toggle = [string]$toggle }
    $expanded = $element.GetCachedPropertyValue([System.Windows.Automation.ExpandCollapsePattern]::ExpandCollapseStateProperty, $true)
    if ($expanded -is [System.Windows.Automation.ExpandCollapseState]) { $item.expansion = [string]$expanded }
    # Legacy native editors can expose a focused Pane instead of Edit.
    if ($role -eq 'Edit' -or ($state.HasKeyboardFocus -and $role -in 'Document','Pane','Custom')) {
      Read-Editor $element $item
    }
    if ($patterns) {
      try { Read-Patterns $element $item $node.selectionContainer } catch {}
      $command = $query.prepare
      if ($command -and $item.hit -and $key -ceq $command.key -and $node.path -ceq $command.path) {
        $armed.hwnd = $query.hwnd
        $armed.element = $element
        $armed.command = $command
        $armed.item = $item
      }
      foreach ($prior in $command.prior) {
        if ($key -ceq $prior.key -and $node.path -ceq $prior.path) {
          $armed.previous[$key] = $element
        }
      }
    }
    $items.Add($item)
  }
  return @{ items = $items.ToArray(); visited = $visited; modal = $modal; truncated = ($truncated -or $stack.Count -gt 0) }
}
while ($null -ne ($line = [Console]::ReadLine())) {
  try {
    $request = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($line)) | ConvertFrom-Json
    if ($patterns -and $request.commit) {
      try { Invoke-Prepared $armed $request } catch { [Console]::WriteLine('rejected') }
      $armed = $null
      continue
    }
    $armed = @{ previous = @{} }
    $result = Read-Controls $request $armed
    $data = ConvertTo-Json -InputObject $result -Depth 4 -Compress
    [Console]::WriteLine([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($data)))
  } catch { [Console]::WriteLine('unavailable') }
}
`;

function systemDirectory() {
  const kernel = createRequire(import.meta.url)('koffi').load('kernel32.dll');
  const read = kernel.func('uint32_t __stdcall GetSystemWindowsDirectoryW(void *, uint32_t)');
  const path = Buffer.alloc(1024);
  const length = read(path, path.length / 2);
  if (!length || length >= path.length / 2) return;
  return path.toString('utf16le', 0, length * 2);
}

function startProbe(nativeControls) {
  if (process.platform !== 'win32') return;
  const root = systemDirectory();
  if (!root) return;
  const shell = join(root, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  return spawn(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', controlProbe(nativeControls)], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], env: { SystemRoot: root, WINDIR: root },
  });
}

function parseControls(value) {
  try {
    const { items, visited, truncated, modal } = JSON.parse(Buffer.from(value, 'base64').toString('utf8'));
    if (!Array.isArray(items)) return;
    if (Number.isInteger(visited)) Object.assign(items, { visited, truncated: truncated === true });
    if (typeof modal === 'boolean') items.modal = modal;
    return items;
  } catch {
    // A provider can disappear when a tab or window closes during the scan.
  }
}

// Keep opaque identities in the host. A recycled row may have the same UIA
// runtime ID, label and location, so bind it to its neighbouring text too.
export function describeControls(items, frame, native) {
  const visible = items.filter(item => {
    const { x, y, width, height } = item;
    if (![x, y, width, height].every(Number.isInteger) || width <= 0 || height <= 0) return false;
    return native.target(x + Math.floor(width / 2), y + Math.floor(height / 2)) === frame.foreground;
  });
  return visible.map((item, index) => {
    const { key, path, selectionContainer, hit, x, y, ...state } = item;
    const midpoint = y + item.height / 2;
    const neighbours = visible.filter(other => other !== item && other.name && other.x < x &&
      other.y <= midpoint && midpoint < other.y + other.height && other.height <= item.height * 2);
    const label = neighbours.sort((a, b) => b.x - a.x)[0]?.name;
    if (label && label !== item.name && !state.context?.includes(label)) {
      state.context = [state.context, label].filter(Boolean).join(' / ');
    }
    if (!state.context) delete state.context;
    const description = { id: 'c' + (index + 1), ...state, x: x - frame.bounds.x, y: y - frame.bounds.y };
    return { key, path, selectionContainer, hit, box: item, description };
  });
}

// Keep the UIA runtime warm for one desktop session. Each request queries
// a fresh, scoped tree. Kill a stalled provider before accepting another
// request, so its late result can never resolve the next action.
export function createControlLookup(start = startProbe, nativeControls = false) {
  let child, pending, closed = false;
  let warmingUntil = 0;

  function stop(worker, result) {
    if (!worker || worker !== child) return;
    child = undefined;
    pending?.finish(result);
    worker.kill();
  }

  function launch() {
    try {
      child = start(nativeControls);
    } catch {
      return;
    }
    if (!child) return;
    // Load PowerShell and the automation assemblies while the voice session
    // connects. Only an immediate first lookup shares this startup budget.
    warmingUntil = performance.now() + (nativeControls ? 1100 : 500);
    const worker = child;
    const failed = () => stop(worker);
    worker.on('error', failed);
    worker.on('exit', failed);
    worker.stdin.on('error', failed);
    const replies = createInterface({ input: worker.stdout, crlfDelay: Infinity });
    replies.on('error', failed);
    replies.on('line', line => {
      if (worker === child) pending?.receive(line);
    });
  }

  function request(signal, payload, priority, receive) {
    const worker = child;
    const message = Buffer.from(JSON.stringify(payload)).toString('base64');
    const abort = () => stop(worker);
    const startup = Math.max(0, warmingUntil - performance.now());
    warmingUntil = 0;
    const timer = setTimeout(() => stop(worker, { timeout: true }), 900 + startup);
    signal.addEventListener('abort', abort, { once: true });
    const { promise, resolve } = Promise.withResolvers();
    pending = {
      priority, done: promise,
      receive(line) {
        if (receive) receive(line, worker, pending.finish);
        else pending.finish(parseControls(line));
      },
      finish(value) {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        pending = undefined;
        resolve(value);
      },
    };
    worker.stdin.write(message + '\n');
    return promise;
  }

  launch();
  return {
    async listControls(hwnd, signal, bounds, point, priority = false, prepare) {
      signal.throwIfAborted();
      // An in-flight preview may finish, but may not turn a dispatch-time
      // identity check into a spurious "no controls" reply.
      if (priority && pending && !pending.priority) {
        await pending.done;
        signal.throwIfAborted();
      }
      if (closed || pending) return;
      if (!child) launch();
      if (!child) return;
      const result = await request(signal, { hwnd, bounds, point, prepare }, priority);
      signal.throwIfAborted();
      return result;
    },
    async invokePrepared(id, text, signal, authorize, onDispatch) {
      signal.throwIfAborted();
      if (!nativeControls || !child || closed || pending) return 'rejected';
      let granted = false, calling = false;
      const result = await request(signal, { commit: id, text }, true, (line, worker, finish) => {
        if (line === 'ready' && !granted) {
          try {
            authorize();
            signal.throwIfAborted();
            granted = true;
            worker.stdin.write(id + '\n');
          } catch {
            stop(worker);
          }
        } else if (line === 'calling' && granted && !calling) {
          calling = true;
          onDispatch();
        } else if (line === 'rejected' && !calling) finish('rejected');
        else if (line === 'dispatched' && calling) finish('dispatched');
        else stop(worker);
      });
      if (result === 'dispatched' || result === 'rejected') return result;
      // The helper may have entered a blocking provider call without
      // returning the 'calling' line. Never reissue a possibly sent input.
      if (granted && !calling) onDispatch();
      if (result?.timeout) return 'timeout';
      return granted ? 'unknown' : 'rejected';
    },
    close() {
      closed = true;
      stop(child);
    },
  };
}
