# Keep one non-inheritable job handle in this hidden Windows x64 launcher.
# The service and its descendants inherit membership before they can run.
$ErrorActionPreference = 'Stop'
$parent = [Diagnostics.Process]::GetProcessById([int]$env:WORKPAI_SERVICE_PARENT)
[void]$parent.Handle
Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;

public static class WorkPaiJob {
    [DllImport("kernel32.dll")]
    static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll")]
    static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimit limits, int size);
    [DllImport("kernel32.dll")]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")]
    static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool member);

    // JOBOBJECT_EXTENDED_LIMIT_INFORMATION, Windows x64. Only LimitFlags is set.
    [StructLayout(LayoutKind.Explicit, Size = 144)]
    struct ExtendedLimit {
        [FieldOffset(16)] public uint LimitFlags;
    }

    static readonly IntPtr job = CreateJobObject(IntPtr.Zero, null);
    public static void Attach(IntPtr process) {
        const uint killOnJobClose = 0x2000;
        const int extendedLimitClass = 9;
        var limits = new ExtendedLimit { LimitFlags = killOnJobClose };
        if (job == IntPtr.Zero ||
            !SetInformationJobObject(job, extendedLimitClass, ref limits, Marshal.SizeOf(limits)) ||
            !AssignProcessToJobObject(job, process)) {
            throw new InvalidOperationException("Could not own the service process tree.");
        }
    }

    public static bool Owns(int id) {
        bool member;
        using (var process = Process.GetProcessById(id)) {
            return IsProcessInJob(process.Handle, job, out member) && member;
        }
    }
}
'@
if ($parent.HasExited) { exit 1 }

if ($env:WORKPAI_CLAUDE_PROCESS) {
    # Hold an open process handle while checking that this is the precise CLI
    # spawned by our host, before it can start a background shell.
    $cli = [Diagnostics.Process]::GetProcessById([int]$env:WORKPAI_CLAUDE_PROCESS)
    $handle = $cli.Handle
    $info = Get-CimInstance Win32_Process -Filter "ProcessId=$($cli.Id)"
    if ($info.ParentProcessId -ne $parent.Id -or $cli.StartTime -gt [Diagnostics.Process]::GetCurrentProcess().StartTime) { exit 1 }
    [WorkPaiJob]::Attach($handle)
    [Console]::WriteLine('ready')
    while (!$parent.HasExited -and !$cli.WaitForExit(500)) {}
    exit 0
}

$port = [int]$env:WORKPAI_SERVICE_PORT
$network = [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties()
if ($network.GetActiveTcpListeners().Port -contains $port) {
    [Console]::WriteLine('occupied')
    exit 1
}
[WorkPaiJob]::Attach([Diagnostics.Process]::GetCurrentProcess().Handle)

# Reserve stdout for the launcher's readiness result. The service command is
# data passed only to its own PowerShell process, never part of this script.
$info = [Diagnostics.ProcessStartInfo]::new()
$info.FileName = [Diagnostics.Process]::GetCurrentProcess().MainModule.FileName
$info.Arguments = '-NoLogo -NoProfile -NonInteractive -Command "$command = $env:WORKPAI_SERVICE_COMMAND; Remove-Item Env:WORKPAI_SERVICE_COMMAND; & ([ScriptBlock]::Create($command))"'
$info.UseShellExecute = $false
$info.CreateNoWindow = $true
$info.RedirectStandardOutput = $true
$info.RedirectStandardError = $true
$info.RedirectStandardInput = $true
$service = [Diagnostics.Process]::Start($info)
$service.StandardInput.Close()
$service.BeginOutputReadLine()
$service.BeginErrorReadLine()

$ready = $false
while (!$parent.HasExited -and !$service.HasExited) {
    if (!$ready) {
        $listener = Get-NetTCPConnection -State Listen -LocalAddress 127.0.0.1 -LocalPort $port -ErrorAction SilentlyContinue
        if ($listener) {
            if (![WorkPaiJob]::Owns($listener.OwningProcess)) { exit 1 }
            [Console]::WriteLine('ready')
            $ready = $true
        }
    }
    [void]$service.WaitForExit(500)
}
