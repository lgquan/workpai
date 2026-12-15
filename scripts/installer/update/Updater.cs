using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.Serialization;
using System.Runtime.Serialization.Json;
using System.Text.RegularExpressions;
using Microsoft.Win32;

internal static class Updater {
    [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern void SHChangeNotify(int change, uint flags, string path, IntPtr unused);

    static void RefreshIcons(string install) {
        const int updateItem = 0x00002000;
        const uint pathW = 0x0005;
        SHChangeNotify(updateItem, pathW, Path.Combine(install, "WorkPai.exe"), IntPtr.Zero);
        SHChangeNotify(updateItem, pathW, Path.Combine(install, "uninstallerIcon.ico"), IntPtr.Zero);
        foreach (var folder in new[] { Environment.SpecialFolder.DesktopDirectory, Environment.SpecialFolder.CommonDesktopDirectory,
                Environment.SpecialFolder.Programs, Environment.SpecialFolder.CommonPrograms }) {
            var directory = Environment.GetFolderPath(folder);
            if (directory.Length == 0) continue;
            var shortcut = Path.Combine(directory, "WorkPai.lnk");
            if (File.Exists(shortcut)) SHChangeNotify(updateItem, pathW, shortcut, IntPtr.Zero);
        }
    }

    // electron-builder's uninstall key for com.workpai.desktop (Windows x64).
    const string UninstallKey = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\56849b9e-21fa-54b3-b1c3-b17348ee2d45";

    [DataContract]
    class Package {
        [DataMember(Name = "version")] public string Version { get; set; }
        [DataMember(Name = "name")] public string Name { get; set; }
    }

    static bool Matches(RegistryKey key, string command) {
        return key != null && String.Equals(key.GetValue("UninstallString") as string, command, StringComparison.OrdinalIgnoreCase);
    }

    static void SyncRegistration(RegistryKey hive, string install, string version) {
        var scope = hive == Registry.LocalMachine ? "/allusers" : "/currentuser";
        var command = "\"" + Path.Combine(install, "Uninstall WorkPai.exe") + "\" " + scope;
        var name = "WorkPai " + version;
        var icon = Path.Combine(install, "uninstallerIcon.ico");
        if (!File.Exists(icon)) icon = Path.Combine(install, "WorkPai.exe") + ",0";
        using (var key = hive.OpenSubKey(UninstallKey)) {
            if (!Matches(key, command)) return;
            if (key.GetValue("DisplayName") as string == name && key.GetValue("DisplayVersion") as string == version &&
                key.GetValue("DisplayIcon") as string == icon) return;
        }
        using (var key = hive.OpenSubKey(UninstallKey, true)) {
            if (!Matches(key, command)) return;
            key.SetValue("DisplayIcon", icon);
            key.SetValue("DisplayName", name);
            key.SetValue("DisplayVersion", version);
        }
    }

    static int SyncInstall(string root, bool machineOnly) {
        var install = Path.GetFullPath(Path.Combine(root, @"..\..\..\.."));
        var active = File.ReadAllText(Path.Combine(install, "current")).Trim();
        const string numeric = @"\A[0-9]{1,9}\.[0-9]{1,9}\.[0-9]{1,9}\z";
        if (!Regex.IsMatch(active, numeric) || !String.Equals(root.TrimEnd('\\'),
            Path.Combine(install, "r", active, @"resources\app"), StringComparison.OrdinalIgnoreCase)) return 2;
        Package pkg;
        using (var file = File.OpenRead(Path.Combine(root, "package.json"))) {
            pkg = (Package)new DataContractJsonSerializer(typeof(Package)).ReadObject(file);
        }
        if (pkg.Name != "workpai" || !Regex.IsMatch(pkg.Version, numeric) ||
            !File.Exists(Path.Combine(root, "v", pkg.Version, "package.json"))) return 2;
        if (!machineOnly) {
            RefreshIcons(install);
            SyncRegistration(Registry.CurrentUser, install, pkg.Version);
        }
        try {
            SyncRegistration(Registry.LocalMachine, install, pkg.Version);
            return 0;
        } catch (UnauthorizedAccessException) {
            // The registry write was denied.
        } catch (System.Security.SecurityException) {
            // .NET Framework can also deny opening the key for write access.
        }
        // A writable custom install can still have a machine-wide uninstall key.
        return machineOnly ? 5 : Elevate(root, "sync-machine");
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

    static int Elevate(string root, string command) {
        if (new System.Security.Principal.WindowsPrincipal(System.Security.Principal.WindowsIdentity.GetCurrent())
            .IsInRole(System.Security.Principal.WindowsBuiltInRole.Administrator)) return 5;
        return Run(new ProcessStartInfo(Path.Combine(root, "WorkPaiUpdater.exe"), command) {
            UseShellExecute = true, Verb = "runas", WorkingDirectory = root
        });
    }

    static int Main(string[] args) {
        try {
            if (args.Length == 1 && args[0] == "cost") return Cost();
            var root = AppDomain.CurrentDomain.BaseDirectory;
            if (args.Length == 1 && args[0] == "sync-install") return SyncInstall(root, false);
            if (args.Length == 1 && args[0] == "sync-machine") return SyncInstall(root, true);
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
            return Elevate(root, args[0]);
        } catch { return 2; }
    }
}
