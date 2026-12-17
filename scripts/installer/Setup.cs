using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Markup;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Media.Imaging;
using System.Windows.Threading;
using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;
using Path = System.IO.Path;

internal sealed class Setup {
    static readonly Assembly Assembly = Assembly.GetExecutingAssembly();
    static readonly string Root = AppDomain.CurrentDomain.BaseDirectory;
    static readonly bool Chinese = System.Globalization.CultureInfo.CurrentUICulture.TwoLetterISOLanguageName == "zh";
    static string Text(string zh, string en) { return Chinese ? zh : en; }
    static string Local(string name) { return Path.Combine(Root, name); }
    static string Resource(string name) {
        using (var reader = new StreamReader(Assembly.GetManifestResourceStream(name))) return reader.ReadToEnd();
    }

    readonly Window window = (Window)XamlReader.Parse(Resource("Window.xaml"));
    readonly DispatcherTimer timer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(80) };
    readonly Process installer;
    readonly string registered;
    readonly bool exact;
    readonly bool perUser;
    DirectoryInfo upgradeTemp;
    readonly string version;
    string timingFile;
    readonly string initial;
    readonly long required;
    readonly int maxPath;
    readonly TextBox folder;
    readonly TextBlock hint, metric, heading;
    readonly Button primary, dismiss;
    readonly CheckBox shortcut;
    bool running, complete;
    int last = -1;
    readonly Stopwatch elapsed = new Stopwatch();
    T Get<T>(string name) { return (T)window.FindName(name); }

    [STAThread]
    static int Main(string[] args) {
        try {
            var setup = new Setup(args);
            if (args[0] == "check") {
                string path = setup.Validate(setup.folder.Text);
                if (!string.Equals(path, setup.initial.TrimEnd('\\'), StringComparison.OrdinalIgnoreCase)) return 1;
                return 0;
            }
            setup.window.ShowDialog();
            return 0;
        } catch (Exception error) {
            if (args.Length > 0 && args[0] == "show") MessageBox.Show(error.Message, "WorkPai");
            return 1;
        }
    }

    Setup(string[] args) {
        installer = Process.GetProcessById(int.Parse(args[1]));
        required = long.Parse(args[2]);
        version = args[4];
        maxPath = int.Parse(args[3]);
        string[] config = File.ReadAllLines(Local("location.txt"), Encoding.Unicode);
        initial = config[0];
        registered = config[1].TrimEnd('\\');
        perUser = config[4] == "current";
        exact = args[0] == "check" || config[2] == "1";
        folder = Get<TextBox>("Folder");
        hint = Get<TextBlock>("Hint");
        metric = Get<TextBlock>("Metric");
        heading = Get<TextBlock>("Heading");
        primary = Get<Button>("Primary");
        dismiss = Get<Button>("Dismiss");
        shortcut = Get<CheckBox>("Shortcut");
        SetTheme();
        window.Title = Get<TextBlock>("Caption").Text = Text("WorkPai 安装程序", "WorkPai Setup");
        heading.Text = Text("安装位置", "Install location");
        metric.Text = Text("预计占用 ", "Requires ") + Size(required);
        Get<TextBlock>("Version").Text = "Windows x64  ·  " + version;
        shortcut.Content = Text("创建桌面快捷方式", "Desktop shortcut");
        shortcut.IsChecked = config[3] == "1";
        var browse = Get<Button>("Browse");
        browse.Content = Text("更改", "Change");
        browse.Click += delegate {
            using (var picker = new System.Windows.Forms.FolderBrowserDialog()) {
                picker.Description = Text("选择安装目录", "Select install location");
                picker.SelectedPath = folder.Text;
                if (picker.ShowDialog() == System.Windows.Forms.DialogResult.OK) {
                    folder.Text = picker.SelectedPath;
                    Preview(true);
                }
            }
        };
        folder.TextChanged += delegate { Preview(false); };
        folder.LostKeyboardFocus += delegate { Preview(true); };
        folder.Text = initial;
        window.ContentRendered += delegate { RevealEnd(); };
        if (args[0] != "check") Preview(true);
        primary.Content = Text("开始安装", "Install");
        primary.Click += delegate { Start(); };
        dismiss.Click += delegate { window.Close(); };
        window.Closed += delegate { FinishPreparation(); };
        window.Closing += (sender, e) => { e.Cancel = running && !installer.HasExited; };
        window.PreviewKeyDown += (sender, e) => { if (e.Key == System.Windows.Input.Key.Escape) window.Close(); };
        Get<Grid>("Header").MouseLeftButtonDown += (sender, e) => { if (e.ButtonState == System.Windows.Input.MouseButtonState.Pressed) window.DragMove(); };
        timer.Tick += delegate { Update(); };
        timer.Start();
    }

    static string Size(long bytes) { return (bytes / 1073741824.0).ToString("0.00") + " GiB"; }
    static Color ColorOf(string value) { return (Color)ColorConverter.ConvertFromString(value); }
    void SetTheme() {
        bool dark = (int)Registry.GetValue(@"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize", "AppsUseLightTheme", 1) == 0;
        var colors = window.Resources;
        colors["Ink"] = new SolidColorBrush(ColorOf(dark ? "#F4F5F7" : "#1B1E22"));
        colors["Muted"] = new SolidColorBrush(ColorOf(dark ? "#AFB5BD" : "#626974"));
        colors["Line"] = new SolidColorBrush(ColorOf(dark ? "#20FFFFFF" : "#22171F2C"));
        colors["Pane"] = new SolidColorBrush(ColorOf(dark ? "#0BFFFFFF" : "#A0FFFFFF"));
        colors["Chip"] = new SolidColorBrush(ColorOf(dark ? "#26282D" : "#F7F8FA"));
        colors["Accent"] = new SolidColorBrush(ColorOf(dark ? "#70DBC4" : "#127562"));
        colors["Surface"] = new LinearGradientBrush(ColorOf(dark ? "#282B30" : "#FFFFFF"), ColorOf(dark ? "#17191C" : "#E9EEF3"), 65);
        using (var stream = Assembly.GetManifestResourceStream(dark ? "Dark.png" : "Light.png")) {
            Get<Image>("Logo").Source = BitmapFrame.Create(stream, BitmapCreateOptions.None, BitmapCacheOption.OnLoad);
        }
    }

    static bool Trusted(SecurityIdentifier sid, SecurityIdentifier user) {
        return sid.Equals(user) || sid.IsWellKnown(WellKnownSidType.LocalSystemSid) ||
            sid.IsWellKnown(WellKnownSidType.BuiltinAdministratorsSid);
    }
    static void CheckUpgradeTemp(DirectoryInfo dir) {
        if ((dir.Attributes & FileAttributes.ReparsePoint) != 0) throw new IOException();
        var acl = dir.GetAccessControl();
        using (var identity = WindowsIdentity.GetCurrent()) {
            var owner = (SecurityIdentifier)acl.GetOwner(typeof(SecurityIdentifier));
            if (!Trusted(owner, identity.User) || (!identity.Owner.Equals(owner) && !identity.User.Equals(owner)))
                throw new UnauthorizedAccessException();
            var unsafeRights = FileSystemRights.Delete | FileSystemRights.DeleteSubdirectoriesAndFiles |
                FileSystemRights.ChangePermissions | FileSystemRights.TakeOwnership | FileSystemRights.Write;
            foreach (FileSystemAccessRule rule in acl.GetAccessRules(true, true, typeof(SecurityIdentifier))) {
                if (rule.AccessControlType == AccessControlType.Allow && (rule.FileSystemRights & unsafeRights) != 0 &&
                    (rule.PropagationFlags & PropagationFlags.InheritOnly) == 0 &&
                    !Trusted((SecurityIdentifier)rule.IdentityReference, identity.User)) throw new UnauthorizedAccessException();
            }
        }
        if (dir.EnumerateFileSystemInfos().Any()) throw new IOException();
    }
    static void CreatePrivateFolder(DirectoryInfo dir) {
        var acl = new DirectorySecurity();
        acl.SetAccessRuleProtection(true, false);
        using (var identity = WindowsIdentity.GetCurrent()) {
            foreach (var sid in new[] { identity.User, new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null),
                new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null) }) {
                acl.AddAccessRule(new FileSystemAccessRule(sid, FileSystemRights.FullControl,
                    InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
            }
        }
        dir.Create(acl);
        dir.Refresh();
    }
    internal static string Normalize(string input, string registered, bool exact) {
        string value = input.Trim().Replace('/', '\\');
        if (!Regex.IsMatch(value, @"^[a-zA-Z]:\\") || value.Substring(2).IndexOfAny("<>:\"|?*'".ToCharArray()) >= 0)
            throw new IOException(Text("请输入有效的本地安装路径", "Enter a valid local path"));
        foreach (var part in value.Substring(3).Split('\\')) {
            if (part.EndsWith(".") || part.EndsWith(" ") || Regex.IsMatch(part, @"^(con|prn|aux|nul|com\d|lpt\d)(\.|$)", RegexOptions.IgnoreCase))
                throw new IOException(Text("目录名无效", "Invalid folder name"));
        }
        value = Path.GetFullPath(value).TrimEnd('\\');
        if (!exact && !value.Equals(registered, StringComparison.OrdinalIgnoreCase) && !string.Equals(Path.GetFileName(value), "WorkPai", StringComparison.OrdinalIgnoreCase))
            value += @"\WorkPai";
        if (value.Length < 4) throw new IOException(Text("请选择独立的安装目录", "Use a dedicated application directory"));
        return value;
    }
    string Destination(string input) { return Normalize(input, registered, exact && input == initial); }
    static bool Under(string path, Environment.SpecialFolder folder) {
        string root = Environment.GetFolderPath(folder);
        return root.Length > 0 && (path.Equals(root, StringComparison.OrdinalIgnoreCase) ||
            path.StartsWith(root + @"\", StringComparison.OrdinalIgnoreCase));
    }
    static IOException LocationDenied() {
        return new IOException(Text("该目录需要管理员权限，请选择其他安装位置。", "Choose a folder you can write to without admin rights."));
    }
    string Inspect(string input) {
        string path = Destination(input);
        if (perUser && !path.Equals(registered, StringComparison.OrdinalIgnoreCase) &&
            (Under(path, Environment.SpecialFolder.ProgramFiles) ||
            Under(path, Environment.SpecialFolder.ProgramFilesX86))) throw LocationDenied();
        if (path.Length > maxPath) throw new IOException(Text("路径过长，请选择更短的目录", "Choose a shorter installation path"));
        var drive = new DriveInfo(path.Substring(0, 3));
        if (drive.AvailableFreeSpace < required) throw new IOException(Text("安装磁盘空间不足", "Not enough disk space"));
        hint.Text = input == path ? path[0] + Text(" 盘可用空间  ", ": free space  ") + Size(drive.AvailableFreeSpace) : Text("将安装到 ", "Install to ") + path;
        hint.ToolTip = path;
        return path;
    }
    void RevealEnd() {
        folder.CaretIndex = folder.Text.Length;
        folder.UpdateLayout();
        folder.ScrollToHorizontalOffset(folder.ExtentWidth);
        folder.ToolTip = folder.Text;
    }
    void Preview(bool commit) {
        try {
            string path = commit ? Validate(folder.Text) : Inspect(folder.Text);
            if (commit) { folder.Text = path; RevealEnd(); }
            primary.IsEnabled = true;
        } catch (Exception error) { ShowError(error); }
    }
    void ShowError(Exception error) {
        hint.Text = error.Message;
        hint.ToolTip = error.Message;
        primary.IsEnabled = false;
    }

    [DllImport("advapi32.dll")]
    static extern bool GetTokenInformation(IntPtr token, int info, out int value, int size, out int length);
    [DllImport("advapi32.dll")]
    static extern bool GetTokenInformation(IntPtr token, int info, out SafeAccessTokenHandle value, int size, out int length);

    // A manually elevated setup must test new personal locations with the same
    // user's ordinary rights, as used by subsequent updates.
    static void CheckUserLocation(string path) {
        const int tokenElevationType = 18, tokenLinkedToken = 19, elevationFull = 2;
        using (var identity = WindowsIdentity.GetCurrent()) {
            int elevation, length;
            if (!GetTokenInformation(identity.Token, tokenElevationType, out elevation, sizeof(int), out length))
                throw LocationDenied();
            if (elevation == elevationFull) {
                SafeAccessTokenHandle limited;
                if (!GetTokenInformation(identity.Token, tokenLinkedToken, out limited, IntPtr.Size, out length))
                    throw LocationDenied();
                using (limited) WindowsIdentity.RunImpersonated(limited, () => CheckDirectory(path, false));
                return;
            }
        }
        CheckDirectory(path, false);
    }
    string Validate(string input) {
        try {
            string path = Inspect(input);
            bool existingInstall = path.Equals(registered, StringComparison.OrdinalIgnoreCase);
            if (perUser && !existingInstall) CheckUserLocation(path);
            else CheckDirectory(path, existingInstall);
            return path;
        } catch (UnauthorizedAccessException) { throw LocationDenied(); }
          catch (System.Security.SecurityException) { throw LocationDenied(); }
    }
    static DirectoryInfo ExistingParent(DirectoryInfo target) {
        // DirectoryInfo.Exists also returns false for access denied.
        for (var dir = target; dir != null; dir = dir.Parent) {
            FileAttributes attributes;
            try { attributes = File.GetAttributes(dir.FullName); }
            catch (DirectoryNotFoundException) { continue; }
            catch (FileNotFoundException) { continue; }
            if ((attributes & FileAttributes.Directory) == 0)
                throw new IOException(Text("路径被文件占用", "A file occupies this path"));
            return dir;
        }
        throw LocationDenied();
    }
    static void ProbeFile(DirectoryInfo directory) {
        string file = Path.Combine(directory.FullName, Path.GetRandomFileName());
        using (new FileStream(file, FileMode.CreateNew, FileAccess.Write, FileShare.None, 4096, FileOptions.DeleteOnClose)) { }
    }
    static void CheckDirectory(string path, bool existingInstall) {
        var target = new DirectoryInfo(path);
        var parent = ExistingParent(target);
        if (parent == target) {
            if ((target.Attributes & FileAttributes.ReparsePoint) != 0 ||
                (!existingInstall && target.EnumerateFileSystemInfos().Any()))
                throw new IOException(Text("请选择空目录，避免覆盖已有文件", "Select an empty application directory"));
            ProbeFile(target);
        }
        // Check subdirectory creation separately. A drive root may allow only folders.
        var probe = parent.CreateSubdirectory(Path.GetRandomFileName());
        try { ProbeFile(probe); }
        finally { probe.Delete(); }
    }
    static void Reply(string result) {
        File.WriteAllText(Local("choice.tmp"), result, new UnicodeEncoding(false, false));
        File.Move(Local("choice.tmp"), Local("choice.txt"));
    }
    // The old NSIS uninstaller moves every file into its own temporary directory before deletion.
    // Limit this optimization to an existing per-user installation on another fixed drive.
    internal static DirectoryInfo UpgradeTemp(string registered, string temp, int maxPath) {
        if (string.IsNullOrEmpty(registered) || !Regex.IsMatch(registered, @"^[a-zA-Z]:\\")) return null;
        var install = new DirectoryInfo(registered);
        if (!install.Exists || install.Parent == null || !File.Exists(Path.Combine(install.FullName, "WorkPai.exe")) ||
            string.Equals(install.Root.FullName, Path.GetPathRoot(temp), StringComparison.OrdinalIgnoreCase) ||
            new DriveInfo(install.Root.FullName).DriveType != DriveType.Fixed ||
            (install.Attributes & FileAttributes.ReparsePoint) != 0 || (install.Parent.Attributes & FileAttributes.ReparsePoint) != 0) return null;
        var dir = new DirectoryInfo(Path.Combine(install.Parent.FullName, Path.GetRandomFileName()));
        // Allow room for the NSIS plugin directory and old-install subdirectory.
        if (dir.FullName.Length + 26 > maxPath || dir.Exists) return null;
        CreatePrivateFolder(dir);
        return dir;
    }
    void PrepareUpgradeTemp() {
        if (!perUser || upgradeTemp != null) return;
        try {
            upgradeTemp = UpgradeTemp(registered, Path.GetTempPath(), maxPath);
            if (upgradeTemp == null) return;
            CheckUpgradeTemp(upgradeTemp);
            File.WriteAllText(Local("upgrade-temp.tmp"), upgradeTemp.FullName, new UnicodeEncoding(false, false));
            File.Move(Local("upgrade-temp.tmp"), Local("upgrade-temp.txt"));
        } catch (IOException) { }
          catch (UnauthorizedAccessException) { }
          catch (System.Security.SecurityException) { }
          catch (ArgumentException) { }
          catch (NotSupportedException) { }
    }
    void FinishPreparation() {
        if (upgradeTemp == null) return;
        // Never remove a nonempty directory: a failed uninstall may still need its rollback files.
        try { Directory.Delete(upgradeTemp.FullName); }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
        catch (System.Security.SecurityException) { }
        upgradeTemp = null;
    }
    void ShowPhase(string title) {
        if (heading.Text == title) return;
        heading.Text = title;
        try {
            if (last == 0) {
                timingFile = Path.Combine(Path.GetTempPath(), "WorkPai-Setup-" + Guid.NewGuid().ToString("N") + ".log");
                File.WriteAllText(timingFile, "WorkPai " + version + Environment.NewLine);
            }
            if (timingFile != null) File.AppendAllText(timingFile, elapsed.ElapsedMilliseconds + " ms | " + heading.Text + Environment.NewLine);
        } catch (IOException) { timingFile = null; }
          catch (UnauthorizedAccessException) { timingFile = null; }
          catch (System.Security.SecurityException) { timingFile = null; }
    }
    void Start() {
        if (complete) { File.WriteAllText(Local("open"), ""); window.Close(); return; }
        if (running) return;
        try {
            string path = Validate(folder.Text);
            PrepareUpgradeTemp();
            Reply((shortcut.IsChecked == true ? "1" : "0") + path);
            running = true;
            elapsed.Start();
            dismiss.Visibility = primary.Visibility = Get<Border>("Field").Visibility = shortcut.Visibility = Visibility.Collapsed;
            var track = Get<Border>("Track");
            Get<TextBlock>("Version").Visibility = track.Visibility = Visibility.Visible;
            track.UpdateLayout();
            // Only opacity pulses while the installer cannot measure remaining work.
            var activity = new DoubleAnimation(1, 0.45, TimeSpan.FromMilliseconds(850)) {
                AutoReverse = true, RepeatBehavior = RepeatBehavior.Forever
            };
            Get<Border>("Fill").BeginAnimation(UIElement.OpacityProperty, activity);
            hint.Text = path;
            Progress(0);
        } catch (Exception error) { ShowError(error); }
    }
    void Update() {
        if (installer.HasExited) {
            timer.Stop();
            if (running) {
                ShowPhase(Text("安装中断", "Installation stopped"));
                MessageBox.Show(window, Text("安装未完成，请检查磁盘空间、目录权限和正在运行的 WorkPai。", "Setup stopped. Check disk space, directory access and running WorkPai windows."), "WorkPai");
            }
            window.Close();
            return;
        }
        if (!running) return;
        Get<TextBlock>("Version").Text = Text("已用时  ", "Elapsed  ") + elapsed.Elapsed.ToString(@"mm\:ss");
        try {
            int value;
            if (int.TryParse(File.ReadAllText(Local("progress")), out value)) Progress(value);
        } catch (IOException) { /* NSIS is writing the next sample. */ }
    }
    void Progress(int value) {
        if (value <= last || value > 100) return;
        int previous = last;
        last = value;
        if (value >= 4 && previous < 4) FinishPreparation();
        if (previous == 3) hint.Text = folder.Text;
        var fill = Get<Border>("Fill");
        double width = Get<Border>("Track").ActualWidth * Math.Max(1, value) / 100;
        var animation = new DoubleAnimation(fill.Width, width, TimeSpan.FromMilliseconds(155));
        fill.BeginAnimation(FrameworkElement.WidthProperty, animation);
        if (value < 5) {
            metric.Text = "";
            switch (value) {
                case 1: ShowPhase(Text("正在检查运行中的应用", "Checking for running apps")); break;
                case 2: ShowPhase(Text("正在下载并校验组件", "Downloading and verifying components")); break;
                case 3:
                    ShowPhase(Text("正在清理旧版本", "Removing the previous version"));
                    hint.Text = Text("正在处理旧版程序文件，可能需要几分钟。", "Processing existing files. This may take a few minutes.");
                    break;
                case 4: ShowPhase(Text("正在准备安装文件", "Preparing installation files")); break;
                default: ShowPhase(Text("正在准备安装", "Preparing installation")); break;
            }
            return;
        }
        if (previous < 5) {
            fill.BeginAnimation(UIElement.OpacityProperty, null);
        }
        metric.Text = value + "%";
        if (value < 90) ShowPhase(Text("正在解压应用文件", "Extracting files"));
        else if (value < 98) ShowPhase(Text("正在校验文件", "Checking files"));
        else if (value < 100) ShowPhase(Text("正在完成安装", "Finishing installation"));
        else {
            elapsed.Stop();
            complete = true;
            running = false;
            ShowPhase(Text("安装完成", "Installation complete"));
            dismiss.Visibility = primary.Visibility = Visibility.Visible;
            primary.Content = Text("打开 WorkPai", "Open WorkPai");
        }
    }
}
