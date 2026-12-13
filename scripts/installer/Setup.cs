using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Reflection;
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
    readonly bool online;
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
        online = args[5] == "1";
        maxPath = int.Parse(args[3]);
        string[] config = File.ReadAllLines(Local("location.txt"), Encoding.Unicode);
        initial = config[0];
        registered = config[1];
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
        Get<TextBlock>("Version").Text = "Windows x64  ·  " + args[4];
        shortcut.Content = Text("创建桌面快捷方式", "Desktop shortcut");
        shortcut.IsChecked = config[3] == "1";
        var scope = Get<Button>("Scope");
        if (config[4] == "choose") {
            scope.Content = Text("仅自己  ▾", "Just me  ▾");
            var menu = new ContextMenu();
            var current = new MenuItem { Header = Text("仅自己", "Just me"), IsChecked = true };
            var all = new MenuItem { Header = Text("为所有用户安装…", "Install for everyone…") };
            all.Click += delegate { Reply("elevate"); window.Close(); };
            menu.Items.Add(current);
            menu.Items.Add(all);
            scope.Click += delegate { menu.PlacementTarget = scope; menu.IsOpen = true; };
        } else {
            scope.Visibility = Visibility.Collapsed;
            if (config[4] == "all") heading.Text = Text("安装位置 · 所有用户", "Install for everyone");
        }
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
        Preview(true);
        primary.Content = Text("开始安装", "Install");
        primary.Click += delegate { Start(); };
        dismiss.Click += delegate { window.Close(); };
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
    string Inspect(string input) {
        string path = Destination(input);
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
            string path = Inspect(folder.Text);
            if (commit) { folder.Text = path; RevealEnd(); }
            primary.IsEnabled = true;
        } catch (Exception error) { hint.Text = error.Message; primary.IsEnabled = false; }
    }
    string Validate(string input) {
        string path = Inspect(input);
        var target = new DirectoryInfo(path);
        if (target.Exists && ((target.Attributes & FileAttributes.ReparsePoint) != 0 ||
            (!path.Equals(registered, StringComparison.OrdinalIgnoreCase) && target.EnumerateFileSystemInfos().Any())))
            throw new IOException(Text("请选择空目录，避免覆盖已有文件", "Select an empty application directory"));
        DirectoryInfo parent = target;
        while (!parent.Exists) {
            if (File.Exists(parent.FullName)) throw new IOException(Text("路径被文件占用", "A file occupies this path"));
            parent = parent.Parent;
        }
        using (File.Create(Path.Combine(parent.FullName, Path.GetRandomFileName()), 4096, FileOptions.DeleteOnClose)) { }
        return path;
    }
    static void Reply(string result) {
        File.WriteAllText(Local("choice.tmp"), result, new UnicodeEncoding(false, false));
        File.Move(Local("choice.tmp"), Local("choice.txt"));
    }
    void Start() {
        if (complete) { File.WriteAllText(Local("open"), ""); window.Close(); return; }
        if (running) return;
        try {
            string path = Validate(folder.Text);
            Reply((shortcut.IsChecked == true ? "1" : "0") + path);
            running = true;
            elapsed.Start();
            dismiss.Visibility = primary.Visibility = Get<Border>("Field").Visibility = Get<StackPanel>("Options").Visibility = Visibility.Collapsed;
            Get<TextBlock>("Version").Visibility = Get<Border>("Track").Visibility = Visibility.Visible;
            hint.Text = path;
            Progress(0);
        } catch (Exception error) { hint.Text = error.Message; }
    }
    void Update() {
        if (installer.HasExited) {
            timer.Stop();
            if (running) MessageBox.Show(window, Text("安装未完成，请检查磁盘空间、目录权限和正在运行的 WorkPai。", "Setup stopped. Check disk space, directory access and running WorkPai windows."), "WorkPai");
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
        last = value;
        metric.Text = value + "%";
        if (value < 5 && online) heading.Text = Text("正在下载并校验组件", "Downloading and verifying components");
        else if (value < 5) heading.Text = Text("正在准备安装", "Preparing installation");
        else if (value < 90) heading.Text = Text("正在解压应用文件", "Extracting files");
        else if (value < 98) heading.Text = Text("正在校验文件", "Checking files");
        else heading.Text = Text("正在完成安装", "Finishing installation");
        var fill = Get<Border>("Fill");
        double width = Get<Border>("Track").ActualWidth * value / 100;
        var animation = new DoubleAnimation(fill.Width, width, TimeSpan.FromMilliseconds(155));
        fill.BeginAnimation(FrameworkElement.WidthProperty, animation);
        if (value == 100) {
            elapsed.Stop();
            complete = true;
            running = false;
            heading.Text = Text("安装完成", "Installation complete");
            dismiss.Visibility = primary.Visibility = Visibility.Visible;
            primary.Content = Text("打开 WorkPai", "Open WorkPai");
        }
    }
}
