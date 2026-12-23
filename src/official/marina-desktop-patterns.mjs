// Loaded when native controls are enabled. The UIA helper owns the
// AutomationElement and Pattern objects. Only structured data crosses its
// pipes, and only the immediately preceding hit test can arm an operation.
export const patternProbe = String.raw`
# The standalone .NET client can see stock Win32 controls as plain panes.
# Initialize UIA before registering its built-in legacy control providers.
try {
  Add-Type -AssemblyName UIAutomationClientsideProviders
  $null = [System.Windows.Automation.AutomationElement]::RootElement
  $providers = [UIAutomationClientsideProviders.UIAutomationClientSideProviders]::ClientSideProviderDescriptionTable
  [System.Windows.Automation.ClientSettings]::RegisterClientSideProviders($providers)
} catch {}
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class DesktopPattern {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int key);
  [DllImport("user32.dll")] public static extern int GetWindowLongW(IntPtr hwnd, int index);
}
'@
foreach ($property in @(
  [System.Windows.Automation.AutomationElement]::ClassNameProperty,
  [System.Windows.Automation.AutomationElement]::FrameworkIdProperty,
  [System.Windows.Automation.AutomationElement]::NativeWindowHandleProperty,
  [System.Windows.Automation.AutomationElement]::IsInvokePatternAvailableProperty,
  [System.Windows.Automation.SelectionPattern]::CanSelectMultipleProperty
)) { $cache.Add($property) }

function Test-BinaryToggle($state) {
  # On/Off by itself cannot distinguish a three-state checkbox.
  if (!$state.NativeWindowHandle -or $state.ClassName -notmatch '^(Button$|WindowsForms[0-9.]+\.BUTTON\.)') { return $false }
  $style = [DesktopPattern]::GetWindowLongW([IntPtr]$state.NativeWindowHandle, -16)
  return ($style -band 15) -in 2,3
}

function Test-PlainField($element, $item) {
  if (!$item.focused -or $item.selection -cne '' -or $null -eq $item.selectionStart -or
      $item.selectionTruncated -or $null -eq $item.value -or $item.valueTruncated) {
    return $false
  }
  if ($element.Cached.ClassName -notmatch '^(Edit$|TextBox$|input$|WindowsForms[0-9.]+\.EDIT\.)') { return $false }
  $pattern = $null
  if (!$element.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pattern)) { return $false }
  return !$pattern.Current.IsReadOnly -and $pattern.Current.Value -ceq $item.value -and $item.value -notmatch '[\r\n\t]'
}

function Get-SingleSelection($element, $key, $selected) {
  $pattern = $element.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern)
  $container = $pattern.Current.SelectionContainer
  if (!$key -or ($container.GetRuntimeId() -join '.') -cne $key -or $pattern.Current.IsSelected -ne $selected) {
    throw 'selection'
  }
  $selection = $container.GetCurrentPattern([System.Windows.Automation.SelectionPattern]::Pattern)
  if ($selection.Current.CanSelectMultiple) { throw 'multiple' }
  return $pattern
}

function Read-Patterns($element, $item, $selectionContainer) {
  if (!$item.enabled) { return }
  # WinForms tree/list proxies can change UIA state without notifying the
  # application. Keep their geometry and state available for real clicks.
  if ($element.Cached.FrameworkId -eq 'WinForm' -and $item.role -in 'TreeItem','ListItem') { return }
  if ($selectionContainer -and $item.selected -is [bool]) {
    # Bind the nearest cached single-select owner, and check the provider's
    # actual owner only on the freshly hit item, not every row in the tree.
    if ($item.hit) { $null = Get-SingleSelection $element $selectionContainer $item.selected }
    $item.selectionContainer = $selectionContainer
  }
  if ($item.expansion -eq 'Collapsed') { $item.patterns = @('expand') }
  elseif ($item.expansion -eq 'Expanded') { $item.patterns = @('collapse') }
  elseif ($item.selectionContainer -and !$item.selected) { $item.patterns = @('select') }
  elseif ($item.role -eq 'CheckBox' -and $item.toggle -in 'On','Off' -and (Test-BinaryToggle $element.Cached)) {
    $item.patterns = @('toggle')
  } elseif ($item.role -eq 'Edit' -and (Test-PlainField $element $item)) { $item.patterns = @('setValue') }
  elseif ($item.role -in 'Button','MenuItem','Hyperlink' -and !$item.toggle -and
      (!$item.expansion -or $item.expansion -eq 'LeafNode') -and $null -eq $item.selected) {
    # Browser links and menu commands can expose the same Invoke contract as
    # a button. Never infer it from the role or override a stateful control.
    $available = $element.GetCachedPropertyValue([System.Windows.Automation.AutomationElement]::IsInvokePatternAvailableProperty)
    if ($available -is [bool] -and $available) { $item.patterns = @('invoke') }
  }
}

function Test-CurrentElement($element) {
  $live = $element.Current
  $state = $element.Cached
  return $live.IsEnabled -and !$live.IsOffscreen -and !$live.IsPassword -and
    $live.FrameworkId -eq $state.FrameworkId -and
    $live.Name -ceq $state.Name -and $live.ControlType -eq $state.ControlType -and
    $live.HasKeyboardFocus -eq $state.HasKeyboardFocus -and $live.BoundingRectangle.Equals($state.BoundingRectangle)
}

function Get-PreparedPattern($armed, $request) {
  $command = $armed.command
  $element = $armed.element
  $item = $armed.item
  if (!$element -or !$command -or $request.commit -cne $command.id -or $command.operation -cnotin $item.patterns) { throw 'stale' }
  foreach ($prior in $command.prior) {
    $previous = $armed.previous[$prior.key]
    if (!$previous -or !(Test-CurrentElement $previous)) { throw 'prior' }
    if ($prior.property -eq 'expansion') {
      $state = $previous.GetCurrentPropertyValue([System.Windows.Automation.ExpandCollapsePattern]::ExpandCollapseStateProperty, $true)
      if ([string]$state -cne $prior.equals) { throw 'expansion' }
    } elseif ($prior.property -eq 'selected') {
      $null = Get-SingleSelection $previous $prior.selectionContainer $prior.equals
    } else { throw 'unsupported condition' }
  }
  switch -CaseSensitive ($command.operation) {
    { $_ -in 'expand','collapse' } {
      $pattern = $element.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern)
      if ([string]$pattern.Current.ExpandCollapseState -cne $item.expansion) { throw 'state' }
    }
    'select' {
      $pattern = Get-SingleSelection $element $command.selectionContainer $false
    }
    'toggle' {
      $pattern = $element.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern)
      if ([string]$pattern.Current.ToggleState -cne $item.toggle -or !(Test-BinaryToggle $element.Current)) { throw 'toggle' }
    }
    'invoke' {
      $pattern = $element.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
      $expanded = $element.GetCurrentPropertyValue([System.Windows.Automation.ExpandCollapsePattern]::ExpandCollapseStateProperty, $true)
      if (($expanded -is [System.Windows.Automation.ExpandCollapseState] -and [string]$expanded -ne 'LeafNode') -or
          $element.GetCurrentPropertyValue([System.Windows.Automation.TogglePattern]::ToggleStateProperty, $true) -is [System.Windows.Automation.ToggleState] -or
          $element.GetCurrentPropertyValue([System.Windows.Automation.SelectionItemPattern]::IsSelectedProperty, $true) -is [bool]) {
        throw 'stateful'
      }
    }
    'setValue' {
      if (!$request.text -or $request.text.Length -gt 512 -or $request.text -match '[\r\n\t]') { throw 'text' }
      $pattern = $element.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
      $check = @{ focused = $element.Current.HasKeyboardFocus }
      Read-Editor $element $check
      if ($check.value -cne $item.value -or $check.selectionStart -ne $item.selectionStart -or
          !(Test-PlainField $element $check)) { throw 'value' }
    }
    default { throw 'unsupported' }
  }
  if (!(Test-CurrentElement $element) -or ($element.GetRuntimeId() -join '.') -cne $command.key) { throw 'target' }
  return $pattern
}

function Invoke-Prepared($armed, $request) {
  $command = $armed.command
  $null = Get-PreparedPattern $armed $request
  # A provider lookup can block for seconds. Obtain a fresh grant from
  # the desktop owner after the lookup and before initiating the action.
  [Console]::WriteLine('ready')
  if ([Console]::ReadLine() -cne $command.id) { throw 'cancelled' }
  $pattern = Get-PreparedPattern $armed $request
  if ([DesktopPattern]::GetForegroundWindow() -ne [IntPtr][Int64]$armed.hwnd -or
      [DesktopPattern]::GetAsyncKeyState(27) -lt 0) { throw 'revoked' }
  [Console]::WriteLine('calling')
  try {
    switch -CaseSensitive ($command.operation) {
      'expand'   { $pattern.Expand() }
      'collapse' { $pattern.Collapse() }
      'select'   { $pattern.Select() }
      'toggle'   { $pattern.Toggle() }
      'invoke'   { $pattern.Invoke() }
      'setValue' { $pattern.SetValue([string]$request.text) }
    }
    [Console]::WriteLine('dispatched')
  } catch { [Console]::WriteLine('unknown') }
}
`;
