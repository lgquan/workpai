using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;

internal static class Updater {
    [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern void SHChangeNotify(int change, uint flags, string path, IntPtr unused);

    static void RefreshIcons(string root) {
        const int updateItem = 0x00002000;
        const uint pathW = 0x0005;
        var launcher = Path.GetFullPath(Path.Combine(root, @"..\..\..\..\WorkPai.exe"));
        SHChangeNotify(updateItem, pathW, launcher, IntPtr.Zero);
        foreach (var folder in new[] { Environment.SpecialFolder.DesktopDirectory, Environment.SpecialFolder.CommonDesktopDirectory,
                Environment.SpecialFolder.Programs, Environment.SpecialFolder.CommonPrograms }) {
            var directory = Environment.GetFolderPath(folder);
            if (directory.Length == 0) continue;
            var shortcut = Path.Combine(directory, "WorkPai.lnk");
            if (File.Exists(shortcut)) SHChangeNotify(updateItem, pathW, shortcut, IntPtr.Zero);
        }
    }

    [ComImport, Guid("DCB00008-570F-4A9B-8D69-199FDBA5723B"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface INetworkCostManager {
        void GetCost(out uint cost, IntPtr destination);
    }

    static int Cost() {
        var manager = (INetworkCostManager)Activator.CreateInstance(Type.GetTypeFromCLSID(
            new Guid("DCB00C01-570F-4A9B-8D69-199FDBA5723B")));
        uint cost;
        manager.GetCost(out cost, IntPtr.Zero);
        return (cost & 0x000F0006) == 0 ? 0 : 1;
    }

    static int Run(ProcessStartInfo info) {
        using (var process = Process.Start(info)) {
            process.WaitForExit();
            return process.ExitCode;
        }
    }

    static int Main(string[] args) {
        try {
            if (args.Length == 1 && args[0] == "cost") return Cost();
            var root = AppDomain.CurrentDomain.BaseDirectory;
            if (args.Length == 1 && args[0] == "refresh-icons") {
                RefreshIcons(root);
                return 0;
            }
            if (args.Length != 1 || !Regex.IsMatch(args[0], @"\A[a-f0-9]{32}\z")) return 2;
            var node = Path.GetFullPath(Path.Combine(root, @"..\node\node.exe"));
            // The privileged child only receives a random pipe ID. No caller-selected paths or commands.
            var start = new ProcessStartInfo(node, "--no-addons apply.mjs " + args[0]) {
                UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = root
            };
            start.EnvironmentVariables.Clear();
            start.EnvironmentVariables["SystemRoot"] = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
            start.EnvironmentVariables["PATH"] = Environment.SystemDirectory;
            var result = Run(start);
            if (result != 5) return result;
            if (new System.Security.Principal.WindowsPrincipal(System.Security.Principal.WindowsIdentity.GetCurrent())
                .IsInRole(System.Security.Principal.WindowsBuiltInRole.Administrator)) return result;
            return Run(new ProcessStartInfo(Path.Combine(root, "WorkPaiUpdater.exe"), args[0]) {
                UseShellExecute = true, Verb = "runas", WorkingDirectory = root
            });
        } catch { return 2; }
    }
}
