using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Text.RegularExpressions;

[assembly: AssemblyProduct("WorkPai")]
[assembly: AssemblyTitle("WorkPai")]

// The shell, shortcuts and Windows login entry always target this fixed executable.
internal static class Launcher {
    static string Quote(string value) {
        return "\"" + Regex.Replace(value, @"(\\*)(""|$)", match => {
            string slashes = match.Groups[1].Value;
            return slashes + slashes + (match.Groups[2].Length == 0 ? "" : "\\\"");
        }) + "\"";
    }

    static int Main(string[] args) {
        try {
            var root = AppDomain.CurrentDomain.BaseDirectory;
            var slot = File.ReadAllText(Path.Combine(root, "current")).Trim();
            if (!Regex.IsMatch(slot, @"\A\d{1,9}\.\d{1,9}\.\d{1,9}\z")) return 2;
            var app = Path.Combine(root, "r", slot, "WorkPai.exe");
            var info = new ProcessStartInfo(app, string.Join(" ", Array.ConvertAll(args, Quote))) {
                UseShellExecute = false, WorkingDirectory = Path.GetDirectoryName(app)
            };
            using (var child = Process.Start(info)) return child == null ? 2 : 0;
        } catch { return 2; }
    }
}
