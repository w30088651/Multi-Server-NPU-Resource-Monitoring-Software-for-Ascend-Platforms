using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

internal static class DashboardLauncher
{
    internal static string Root;
    internal static string LogPath;
    internal static string PortFile;
    internal static string SettingsFile;

    private static int Main(string[] args)
    {
        Root = Path.GetDirectoryName(Application.ExecutablePath);
        LogPath = Path.Combine(Root, @"app-v2\data\dashboard-launch.log");
        PortFile = Path.Combine(Root, @"app-v2\data\dashboard-port.txt");
        SettingsFile = Path.Combine(Root, @"app-v2\data\settings.json");
        Directory.CreateDirectory(Path.GetDirectoryName(LogPath));

        int port = 7100;
        bool autoStart = false;
        bool stop = Path.GetFileNameWithoutExtension(Application.ExecutablePath).IndexOf("关闭", StringComparison.Ordinal) >= 0;
        for (int index = 0; index < args.Length; index++)
        {
            int requested;
            if (args[index] == "--port" && index + 1 < args.Length &&
                int.TryParse(args[index + 1], out requested) && requested >= 1 && requested <= 65535)
                port = requested;
            if (args[index] == "--autostart") autoStart = true;
            if (args[index] == "--stop") stop = true;
        }

        if (stop) return HeadlessStop(port);
        if (autoStart)
        {
            try { return HeadlessStart(port); }
            catch (Exception ex)
            {
                Console.Error.WriteLine(ex.Message);
                return 1;
            }
        }

        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Application.Run(new DashboardForm(port));
        return 0;
    }

    private static int HeadlessStart(int port)
    {
        if (IsReady(port)) return 0;
        Process process = StartNode(port);
        for (int attempt = 0; attempt < 120; attempt++)
        {
            if (IsReady(port))
            {
                WritePort(port);
                return 0;
            }
            if (process.HasExited)
                throw new InvalidOperationException("看板后台启动失败，请查看 " + LogPath);
            Thread.Sleep(500);
        }
        KillProcessTree(process);
        throw new TimeoutException("等待看板后台就绪超时");
    }

    private static int HeadlessStop(int port)
    {
        try
        {
            if (IsReady(port)) SendShutdown(port);
        }
        catch { }
        return 0;
    }

    internal static Process StartNode(int port)
    {
        string node = Path.Combine(Root, @"runtime\node\node.exe");
        string server = Path.Combine(Root, @"app-v2\server.mjs");
        if (!File.Exists(node) || !File.Exists(server))
            throw new FileNotFoundException("便携运行文件不完整，请完整解压 ZIP 后再运行");
        if (!IsPortFree(port))
            throw new InvalidOperationException("端口 " + port + " 已被占用，请更换端口");

        File.WriteAllText(LogPath, "Starting dashboard at " + DateTime.Now.ToString("s") +
            " on port " + port + Environment.NewLine, new UTF8Encoding(false));
        string command = Quote(node) + " " + Quote(server) + " --host 127.0.0.1 --port " + port +
            " >> " + Quote(LogPath) + " 2>&1";
        var start = new ProcessStartInfo
        {
            FileName = Environment.GetEnvironmentVariable("ComSpec") ?? "cmd.exe",
            Arguments = "/d /s /c \"" + command + "\"",
            WorkingDirectory = Root,
            UseShellExecute = false,
            CreateNoWindow = true,
            WindowStyle = ProcessWindowStyle.Hidden,
        };
        start.EnvironmentVariables["PYTHONUTF8"] = "1";
        start.EnvironmentVariables["PYTHONDONTWRITEBYTECODE"] = "1";
        start.EnvironmentVariables["PATH"] = Path.Combine(Root, @"runtime\node") + ";" +
            Path.Combine(Root, @"runtime\python") + ";" +
            Path.Combine(Root, @"runtime\python\Scripts") + ";" +
            Environment.GetFolderPath(Environment.SpecialFolder.System) + ";" +
            Environment.GetEnvironmentVariable("SystemRoot");
        return Process.Start(start);
    }

    internal static bool IsPortFree(int port)
    {
        TcpListener listener = null;
        try
        {
            listener = new TcpListener(IPAddress.Loopback, port);
            listener.Start();
            return true;
        }
        catch (SocketException) { return false; }
        finally { if (listener != null) listener.Stop(); }
    }

    internal static bool IsReady(int port)
    {
        try
        {
            var request = (HttpWebRequest)WebRequest.Create(Url(port) + "api/servers");
            request.Method = "GET";
            request.Proxy = null;
            request.Timeout = 500;
            request.ReadWriteTimeout = 500;
            using (var response = (HttpWebResponse)request.GetResponse())
                return response.StatusCode == HttpStatusCode.OK;
        }
        catch { return false; }
    }

    internal static void SendShutdown(int port)
    {
        var request = (HttpWebRequest)WebRequest.Create(Url(port) + "api/shutdown");
        request.Method = "POST";
        request.Proxy = null;
        request.Timeout = 8000;
        request.ReadWriteTimeout = 8000;
        request.ContentType = "application/json";
        request.Headers["X-Dashboard-Command"] = "shutdown";
        byte[] body = Encoding.UTF8.GetBytes("{}");
        request.ContentLength = body.Length;
        using (Stream stream = request.GetRequestStream()) stream.Write(body, 0, body.Length);
        using (var response = (HttpWebResponse)request.GetResponse()) { }
    }

    internal static void SaveSystemSettings(int port, int maxServers, string windowState, int pollIntervalSeconds)
    {
        if (IsReady(port))
        {
            SendSettings(port, maxServers, windowState, pollIntervalSeconds);
            return;
        }
        var settings = ReadSettings();
        settings["maxMonitorServers"] = maxServers;
        settings["sshDaemonWindow"] = windowState;
        settings["npuPollIntervalSeconds"] = pollIntervalSeconds;
        WriteSettings(settings);
    }

    private static void SendSettings(int port, int maxServers, string windowState, int pollIntervalSeconds)
    {
        try
        {
            var request = (HttpWebRequest)WebRequest.Create(Url(port) + "api/settings");
            request.Method = "PUT";
            request.Proxy = null;
            request.Timeout = 8000;
            request.ReadWriteTimeout = 8000;
            request.ContentType = "application/json";
            byte[] body = Encoding.UTF8.GetBytes(new JavaScriptSerializer().Serialize(new Dictionary<string, object>
            {
                {"maxMonitorServers", maxServers}, {"sshDaemonWindow", windowState},
                {"npuPollIntervalSeconds", pollIntervalSeconds},
            }));
            request.ContentLength = body.Length;
            using (Stream stream = request.GetRequestStream()) stream.Write(body, 0, body.Length);
            using (var response = (HttpWebResponse)request.GetResponse()) { }
        }
        catch (WebException ex)
        {
            string message = "运行中的看板拒绝了系统参数，请查看日志";
            try
            {
                if (ex.Response != null)
                {
                    string text = new StreamReader(ex.Response.GetResponseStream(), Encoding.UTF8).ReadToEnd();
                    var result = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(text);
                    if (result != null && result.ContainsKey("error")) message = Convert.ToString(result["error"]);
                    ex.Response.Close();
                }
            }
            catch { }
            throw new InvalidOperationException(message, ex);
        }
    }

    internal static void OpenBrowser(int port)
    {
        Process.Start(new ProcessStartInfo { FileName = Url(port), UseShellExecute = true });
    }

    internal static void WritePort(int port)
    {
        var settings = ReadSettings();
        settings["lastPort"] = port;
        WriteSettings(settings);
    }

    internal static int ReadSavedPort()
    {
        var settings = ReadSettings();
        if (settings.ContainsKey("lastPort"))
        {
            try
            {
                int saved = Convert.ToInt32(settings["lastPort"]);
                if (saved >= 1 && saved <= 65535) return saved;
            }
            catch { }
        }
        return 0;
    }

    internal static int ReadMaxMonitorServers()
    {
        try
        {
            int value = Convert.ToInt32(ReadSettings()["maxMonitorServers"]);
            return value >= 1 && value <= 128 ? value : 8;
        }
        catch { return 8; }
    }

    internal static int ReadNpuPollIntervalSeconds()
    {
        try
        {
            int value = Convert.ToInt32(ReadSettings()["npuPollIntervalSeconds"]);
            return value >= 1 && value <= 3600 ? value : 2;
        }
        catch { return 2; }
    }

    internal static string ReadSshDaemonWindow()
    {
        try
        {
            string value = Convert.ToString(ReadSettings()["sshDaemonWindow"]);
            if (value == "hidden" || value == "minimized" ||
                value == "maximized" || value == "normal") return value;
        }
        catch { }
        return "minimized";
    }

    private static void WriteSettings(Dictionary<string, object> settings)
    {
        string temporary = SettingsFile + "." + Process.GetCurrentProcess().Id + ".tmp";
        File.WriteAllText(temporary,
            new JavaScriptSerializer().Serialize(settings), new UTF8Encoding(false));
        File.Copy(temporary, SettingsFile, true);
        File.Delete(temporary);
    }

    private static Dictionary<string, object> ReadSettings()
    {
        var settings = new Dictionary<string, object>
        {
            {"version", 1}, {"lastPort", 7100}, {"maxMonitorServers", 8}, {"sshDaemonWindow", "minimized"},
            {"npuPollIntervalSeconds", 2},
        };
        try
        {
            if (File.Exists(SettingsFile))
            {
                var saved = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(File.ReadAllText(SettingsFile, Encoding.UTF8));
                if (saved != null)
                    foreach (var item in saved) settings[item.Key] = item.Value;
            }
            else if (File.Exists(PortFile))
            {
                int legacyPort;
                if (int.TryParse(File.ReadAllText(PortFile).Trim(), out legacyPort) && legacyPort >= 1 && legacyPort <= 65535)
                    settings["lastPort"] = legacyPort;
            }
        }
        catch { }
        return settings;
    }

    internal static string Url(int port) { return "http://127.0.0.1:" + port + "/"; }

    internal static void KillProcessTree(Process process)
    {
        if (process == null) return;
        try
        {
            var kill = Process.Start(new ProcessStartInfo
            {
                FileName = "taskkill.exe", Arguments = "/pid " + process.Id + " /t /f",
                UseShellExecute = false, CreateNoWindow = true, WindowStyle = ProcessWindowStyle.Hidden,
            });
            if (kill != null) kill.WaitForExit(5000);
        }
        catch { }
    }

    private static string Quote(string value) { return "\"" + value.Replace("\"", "\\\"") + "\""; }
}

internal sealed class DashboardForm : Form
{
    private readonly NumericUpDown portInput = new NumericUpDown();
    private readonly Button startButton = new Button();
    private readonly Button stopButton = new Button();
    private readonly Button openButton = new Button();
    private readonly Button logButton = new Button();
    private readonly CheckBox autoOpenCheck = new CheckBox();
    private readonly NumericUpDown maxServersInput = new NumericUpDown();
    private readonly NumericUpDown pollIntervalInput = new NumericUpDown();
    private readonly ComboBox daemonWindowCombo = new ComboBox();
    private readonly Label settingsStatusLabel = new Label();
    private readonly Label statusLabel = new Label();
    private readonly LinkLabel addressLink = new LinkLabel();
    private readonly System.Windows.Forms.Timer startTimer = new System.Windows.Forms.Timer();
    private readonly System.Windows.Forms.Timer stopTimer = new System.Windows.Forms.Timer();
    private readonly System.Windows.Forms.Timer settingsSaveTimer = new System.Windows.Forms.Timer();
    private Process process;
    private int currentPort;
    private int attempts;
    private bool loadingSettings = true;
    private bool settingsSaveInProgress;
    private bool settingsSavePending;
    private bool closeInProgress;
    private bool closeAfterStop;

    internal DashboardForm(int requestedPort)
    {
        int saved = DashboardLauncher.ReadSavedPort();
        currentPort = saved > 0 ? saved : requestedPort;
        BuildInterface();
        portInput.Value = currentPort;
        maxServersInput.Value = DashboardLauncher.ReadMaxMonitorServers();
        pollIntervalInput.Value = DashboardLauncher.ReadNpuPollIntervalSeconds();
        daemonWindowCombo.SelectedItem = WindowStateToText(DashboardLauncher.ReadSshDaemonWindow());
        loadingSettings = false;
        startTimer.Interval = 500;
        stopTimer.Interval = 500;
        settingsSaveTimer.Interval = 400;
        startTimer.Tick += StartTimerTick;
        stopTimer.Tick += StopTimerTick;
        settingsSaveTimer.Tick += SettingsSaveTimerTick;
        FormClosing += DashboardFormClosing;
        Shown += (sender, args) =>
        {
            if (DashboardLauncher.IsReady(currentPort)) MarkRunning();
            else MarkStopped("服务未运行");
        };
    }

    private void BuildInterface()
    {
        Text = "算力资源看板控制台";
        Font = new Font("Microsoft YaHei UI", 9F);
        ClientSize = new Size(500, 440);
        FormBorderStyle = FormBorderStyle.FixedSingle;
        MaximizeBox = false;
        StartPosition = FormStartPosition.CenterScreen;

        var title = new Label { Text = "本地看板服务", Font = new Font(Font, FontStyle.Bold), AutoSize = true, Left = 24, Top = 20 };
        var portLabel = new Label { Text = "监听端口", AutoSize = true, Left = 26, Top = 61 };
        portInput.SetBounds(112, 56, 120, 28);
        portInput.Minimum = 1;
        portInput.Maximum = 65535;
        portInput.Value = 7100;

        startButton.Text = "启动服务";
        startButton.SetBounds(254, 53, 100, 34);
        startButton.Click += StartClick;
        stopButton.Text = "停止服务";
        stopButton.SetBounds(368, 53, 100, 34);
        stopButton.Click += StopClick;

        autoOpenCheck.Text = "启动成功后自动打开浏览器";
        autoOpenCheck.AutoSize = true;
        autoOpenCheck.Checked = true;
        autoOpenCheck.SetBounds(26, 103, 260, 26);

        var systemGroup = new GroupBox { Text = "系统参数", Left = 26, Top = 137, Width = 448, Height = 162 };
        var maxServersLabel = new Label { Text = "最多监控服务器", AutoSize = true, Left = 14, Top = 31 };
        maxServersInput.SetBounds(150, 25, 120, 28);
        maxServersInput.Minimum = 1;
        maxServersInput.Maximum = 128;
        maxServersInput.Value = 8;
        maxServersInput.ValueChanged += SystemSettingChanged;
        var daemonWindowLabel = new Label { Text = "SSH 守护进程窗口", AutoSize = true, Left = 14, Top = 67 };
        daemonWindowCombo.SetBounds(150, 61, 280, 28);
        daemonWindowCombo.DropDownStyle = ComboBoxStyle.DropDownList;
        daemonWindowCombo.Items.AddRange(new object[] { "隐藏", "最小化", "最大化", "正常显示" });
        daemonWindowCombo.SelectedIndexChanged += SystemSettingChanged;
        var pollIntervalLabel = new Label { Text = "npu-smi 间隔（秒）", AutoSize = true, Left = 14, Top = 103 };
        pollIntervalInput.SetBounds(150, 97, 120, 28);
        pollIntervalInput.Minimum = 1;
        pollIntervalInput.Maximum = 3600;
        pollIntervalInput.Value = 2;
        pollIntervalInput.ValueChanged += SystemSettingChanged;
        settingsStatusLabel.Text = "修改后自动保存；窗口状态在下次创建守护进程时生效";
        settingsStatusLabel.ForeColor = Color.DimGray;
        settingsStatusLabel.SetBounds(16, 130, 414, 23);
        settingsStatusLabel.AutoEllipsis = true;
        systemGroup.Controls.AddRange(new Control[] { maxServersLabel, maxServersInput,
            daemonWindowLabel, daemonWindowCombo, pollIntervalLabel, pollIntervalInput, settingsStatusLabel });

        statusLabel.Text = "正在检查服务状态…";
        statusLabel.SetBounds(26, 313, 442, 28);
        statusLabel.AutoEllipsis = true;
        addressLink.SetBounds(26, 348, 442, 25);
        addressLink.LinkClicked += (sender, args) => DashboardLauncher.OpenBrowser(currentPort);

        openButton.Text = "打开看板";
        openButton.SetBounds(26, 386, 100, 34);
        openButton.Click += (sender, args) => DashboardLauncher.OpenBrowser(currentPort);
        logButton.Text = "查看日志";
        logButton.SetBounds(140, 386, 100, 34);
        logButton.Click += (sender, args) => OpenLog();
        var hint = new Label { Text = "关闭窗口将停止服务并释放资源", ForeColor = Color.DimGray, AutoSize = true, Left = 246, Top = 396 };

        Controls.AddRange(new Control[] { title, portLabel, portInput, startButton, stopButton,
            autoOpenCheck, systemGroup, statusLabel, addressLink, openButton, logButton, hint });
    }

    private void SystemSettingChanged(object sender, EventArgs args)
    {
        if (loadingSettings) return;
        settingsStatusLabel.Text = "参数已修改，正在自动保存…";
        settingsStatusLabel.ForeColor = Color.DarkOrange;
        settingsSaveTimer.Stop();
        settingsSaveTimer.Start();
    }

    private void SettingsSaveTimerTick(object sender, EventArgs args)
    {
        settingsSaveTimer.Stop();
        if (settingsSaveInProgress)
        {
            settingsSavePending = true;
            return;
        }
        SaveSystemSettings();
    }

    private void SaveSystemSettings()
    {
        settingsSaveInProgress = true;
        int port = Decimal.ToInt32(portInput.Value);
        int maxServers = Decimal.ToInt32(maxServersInput.Value);
        int pollIntervalSeconds = Decimal.ToInt32(pollIntervalInput.Value);
        string windowState = TextToWindowState(Convert.ToString(daemonWindowCombo.SelectedItem));
        currentPort = port;
        Task.Run(() => DashboardLauncher.SaveSystemSettings(port, maxServers, windowState, pollIntervalSeconds)).ContinueWith(task =>
        {
            settingsSaveInProgress = false;
            if (task.IsFaulted)
            {
                settingsStatusLabel.Text = "自动保存失败：" + task.Exception.GetBaseException().Message;
                settingsStatusLabel.ForeColor = Color.Firebrick;
            }
            else
            {
                settingsStatusLabel.Text = "系统参数已自动保存；窗口状态在下次创建守护进程时生效";
                settingsStatusLabel.ForeColor = Color.SeaGreen;
            }
            if (settingsSavePending)
            {
                settingsSavePending = false;
                settingsSaveTimer.Start();
            }
        }, TaskScheduler.FromCurrentSynchronizationContext());
    }

    private static string WindowStateToText(string state)
    {
        if (state == "hidden") return "隐藏";
        if (state == "maximized") return "最大化";
        if (state == "normal") return "正常显示";
        return "最小化";
    }

    private static string TextToWindowState(string text)
    {
        if (text == "隐藏") return "hidden";
        if (text == "最大化") return "maximized";
        if (text == "正常显示") return "normal";
        return "minimized";
    }

    private void StartClick(object sender, EventArgs args)
    {
        currentPort = Decimal.ToInt32(portInput.Value);
        if (DashboardLauncher.IsReady(currentPort))
        {
            MarkRunning();
            return;
        }
        if (!DashboardLauncher.IsPortFree(currentPort))
        {
            MarkStopped("端口 " + currentPort + " 已被占用，请更换端口", Color.Firebrick);
            MessageBox.Show(this, "端口 " + currentPort + " 已被其他程序占用，请修改后再启动。", "端口被占用",
                MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return;
        }
        try
        {
            process = DashboardLauncher.StartNode(currentPort);
            attempts = 0;
            SetBusy("正在启动服务…");
            startTimer.Start();
        }
        catch (Exception ex)
        {
            MarkStopped("启动失败：" + ex.Message, Color.Firebrick);
        }
    }

    private void StartTimerTick(object sender, EventArgs args)
    {
        if (DashboardLauncher.IsReady(currentPort))
        {
            startTimer.Stop();
            DashboardLauncher.WritePort(currentPort);
            MarkRunning();
            if (autoOpenCheck.Checked) DashboardLauncher.OpenBrowser(currentPort);
            return;
        }
        attempts++;
        if (process != null && process.HasExited)
        {
            startTimer.Stop();
            MarkStopped("后台启动失败，请查看日志", Color.Firebrick);
            return;
        }
        if (attempts >= 120)
        {
            startTimer.Stop();
            DashboardLauncher.KillProcessTree(process);
            MarkStopped("启动超时，请查看日志", Color.Firebrick);
        }
    }

    private void DashboardFormClosing(object sender, FormClosingEventArgs args)
    {
        if (closeAfterStop) return;
        if (stopTimer.Enabled)
        {
            args.Cancel = true;
            closeInProgress = true;
            statusLabel.Text = "正在停止服务并释放 SSH 连接…";
            statusLabel.ForeColor = Color.DarkOrange;
            return;
        }
        if (!DashboardLauncher.IsReady(currentPort))
        {
            startTimer.Stop();
            settingsSaveTimer.Stop();
            if (process != null && !process.HasExited)
                DashboardLauncher.KillProcessTree(process);
            return;
        }

        args.Cancel = true;
        if (closeInProgress) return;
        closeInProgress = true;
        SetBusy("正在关闭控制台并释放 SSH 连接…");
        int port = currentPort;
        Task.Run(() => DashboardLauncher.SendShutdown(port)).ContinueWith(task =>
        {
            if (task.IsFaulted)
            {
                closeInProgress = false;
                MarkRunning("关闭失败：服务未能停止，请查看日志后重试", Color.Firebrick);
                return;
            }
            attempts = 0;
            stopTimer.Start();
        }, TaskScheduler.FromCurrentSynchronizationContext());
    }

    private void StopClick(object sender, EventArgs args)
    {
        SetBusy("正在停止服务并释放 SSH 连接…");
        int port = currentPort;
        Task.Run(() => DashboardLauncher.SendShutdown(port)).ContinueWith(task =>
        {
            if (task.IsFaulted)
            {
                MarkRunning("停止失败，请查看日志", Color.Firebrick);
                return;
            }
            attempts = 0;
            stopTimer.Start();
        }, TaskScheduler.FromCurrentSynchronizationContext());
    }

    private void StopTimerTick(object sender, EventArgs args)
    {
        if (!DashboardLauncher.IsReady(currentPort))
        {
            stopTimer.Stop();
            if (closeInProgress)
            {
                closeAfterStop = true;
                Close();
            }
            else MarkStopped("服务已停止");
            return;
        }
        attempts++;
        if (attempts >= 60)
        {
            stopTimer.Stop();
            bool wasClosing = closeInProgress;
            closeInProgress = false;
            MarkRunning(wasClosing ? "关闭失败：停止超时，请查看日志" : "停止超时，请查看日志", Color.Firebrick);
        }
    }

    private void MarkRunning(string message = null, Color? color = null)
    {
        portInput.Enabled = false;
        startButton.Enabled = false;
        stopButton.Enabled = true;
        openButton.Enabled = true;
        statusLabel.Text = message ?? "服务运行中";
        statusLabel.ForeColor = color ?? Color.SeaGreen;
        addressLink.Text = DashboardLauncher.Url(currentPort);
    }

    private void MarkStopped(string message, Color? color = null)
    {
        portInput.Enabled = true;
        startButton.Enabled = true;
        stopButton.Enabled = false;
        openButton.Enabled = false;
        statusLabel.Text = message;
        statusLabel.ForeColor = color ?? Color.DimGray;
        addressLink.Text = "";
    }

    private void SetBusy(string message)
    {
        startTimer.Stop();
        stopTimer.Stop();
        portInput.Enabled = false;
        startButton.Enabled = false;
        stopButton.Enabled = false;
        openButton.Enabled = false;
        statusLabel.Text = message;
        statusLabel.ForeColor = Color.DarkOrange;
    }

    private void OpenLog()
    {
        if (File.Exists(DashboardLauncher.LogPath))
            Process.Start("notepad.exe", "\"" + DashboardLauncher.LogPath + "\"");
        else
            MessageBox.Show(this, "日志文件尚未生成。", "查看日志", MessageBoxButtons.OK, MessageBoxIcon.Information);
    }
}
