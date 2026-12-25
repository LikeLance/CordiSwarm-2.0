using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

[assembly: AssemblyTitle("CordiSwarm")]
[assembly: AssemblyProduct("CordiSwarm")]
[assembly: AssemblyCompany("LikeLance")]

sealed class Workbench : Form
{
    const string Instance = @"Local\CordiSwarm.Workbench";
    readonly string home = Environment.GetEnvironmentVariable("CORDISWARM_DESKTOP_HOME") ??
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "CordiSwarm");
    readonly string token = Guid.NewGuid().ToString("N");
    readonly WebView2 view = new WebView2();
    readonly Process runtime = new Process();
    readonly TaskCompletionSource<string> ready = new TaskCompletionSource<string>();
    readonly Label loading = new Label();
    bool closing;
    bool started;
    Rectangle windowBounds;
    FormWindowState windowState;

    [STAThread]
    static void Main()
    {
        bool first;
        using (var mutex = new Mutex(true, Instance, out first))
        using (var show = new EventWaitHandle(false, EventResetMode.AutoReset, Instance + ".Show")) {
            if (!first) { show.Set(); return; }
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            using (var window = new Workbench()) {
                var timer = new System.Windows.Forms.Timer { Interval = 350 };
                timer.Tick += delegate {
                    if (!show.WaitOne(0)) return;
                    if (window.WindowState == FormWindowState.Minimized) window.WindowState = FormWindowState.Normal;
                    window.Activate();
                };
                timer.Start();
                Application.Run(window);
                timer.Dispose();
            }
        }
    }

    Workbench()
    {
        Text = "CordiSwarm 2.0";
        Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        StartPosition = FormStartPosition.CenterScreen;
        AutoScaleMode = AutoScaleMode.Dpi;
        AutoScaleDimensions = new SizeF(96, 96);
        MinimumSize = new Size(720, 520);
        Size = new Size(1440, 920);
        BackColor = Color.FromArgb(11, 20, 38);
        loading.Dock = DockStyle.Fill;
        loading.TextAlign = ContentAlignment.MiddleCenter;
        loading.ForeColor = Color.FromArgb(111, 225, 250);
        loading.Font = new Font("Segoe UI", 17, FontStyle.Bold);
        loading.Text = "CordiSwarm   ·   正在启动工作台";
        view.Dock = DockStyle.Fill;
        view.DefaultBackgroundColor = BackColor;
        Controls.Add(view);
        Controls.Add(loading);
        loading.BringToFront();
    }

    void StartRuntime()
    {
        string app = Path.Combine(Application.StartupPath, "app");
        var info = new ProcessStartInfo(Path.Combine(app, "node.exe"), "host.mjs") {
            WorkingDirectory = app, UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8
        };
        info.EnvironmentVariables["CORDISWARM_DESKTOP_HOME"] = home;
        runtime.StartInfo = info;
        runtime.OutputDataReceived += (s, e) => {
            if (e.Data != null && e.Data.StartsWith("CORDI_READY ")) ready.TrySetResult(e.Data);
        };
        runtime.ErrorDataReceived += (s, e) => {
            if (e.Data == null || ready.Task.IsCompleted) return;
            try { File.AppendAllText(Path.Combine(home, "startup.log"), e.Data + Environment.NewLine); }
            catch (IOException) { }
        };
        runtime.EnableRaisingEvents = true;
        runtime.Exited += delegate {
            if (closing) return;
            if (ready.TrySetException(new Exception("本地服务启动失败。请检查 " + Path.Combine(home, "startup.log")))) return;
            BeginInvoke(new Action(() => {
                if (!closing) {
                    MessageBox.Show(this, "本地服务已关闭，请重新启动 CordiSwarm。", Text);
                    Close();
                }
            }));
        };
        runtime.Start();
        started = true;
        runtime.BeginOutputReadLine();
        runtime.BeginErrorReadLine();
        runtime.StandardInput.WriteLine(token);
        runtime.StandardInput.Flush();
    }

    static void OpenLink(Uri uri)
    {
        if (uri.Scheme == "https" || uri.Scheme == "http")
            Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true });
    }

    void SetContentFullScreen(bool enabled)
    {
        if (closing || enabled == (FormBorderStyle == FormBorderStyle.None)) return;
        if (enabled) {
            var display = Screen.FromControl(this);
            windowState = WindowState;
            windowBounds = WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;
            WindowState = FormWindowState.Normal;
            FormBorderStyle = FormBorderStyle.None;
            Bounds = display.Bounds;
        } else {
            FormBorderStyle = FormBorderStyle.Sizable;
            Bounds = windowBounds;
            WindowState = windowState;
        }
    }

    protected override async void OnShown(EventArgs args)
    {
        base.OnShown(args);
        try {
            Directory.CreateDirectory(home);
            StartRuntime();
            var env = await CoreWebView2Environment.CreateAsync(null, Path.Combine(home, "WebView"));
            if (closing) return;
            await view.EnsureCoreWebView2Async(env);
            if (await Task.WhenAny(ready.Task, Task.Delay(30000)) != ready.Task)
                throw new TimeoutException("启动超时，请关闭并重试。");
            string[] startup = (await ready.Task).Split(' ');
            if (closing) return;
            var origin = new Uri("http://127.0.0.1:" + int.Parse(startup[1]) + "/");
            var web = view.CoreWebView2;
            web.WebMessageReceived += (s, e) => {
                if (!origin.IsBaseOf(new Uri(e.Source))) return;
                switch (e.TryGetWebMessageAsString()) {
                    case "topology.enterFullscreen": SetContentFullScreen(true); break;
                    case "topology.exitFullscreen": SetContentFullScreen(false); break;
                }
            };
            web.ContentLoading += (s, e) => SetContentFullScreen(false);
            web.Settings.IsPasswordAutosaveEnabled = false;
            web.Settings.IsGeneralAutofillEnabled = false;
            web.Settings.AreHostObjectsAllowed = false;
            web.Settings.IsStatusBarEnabled = false;
            web.PermissionRequested += (sender, e) => {
                Uri requested;
                if (e.PermissionKind == CoreWebView2PermissionKind.Microphone && Uri.TryCreate(e.Uri, UriKind.Absolute, out requested) && requested.Authority == origin.Authority)
                    e.State = CoreWebView2PermissionState.Default;
            };
            web.AddWebResourceRequestedFilter(origin.AbsoluteUri + "*", CoreWebView2WebResourceContext.All);
            web.WebResourceRequested += (s, e) => {
                if (origin.IsBaseOf(new Uri(e.Request.Uri))) e.Request.Headers.SetHeader("X-CordiSwarm-Desktop", token);
            };
            web.NavigationStarting += (s, e) => {
                var uri = new Uri(e.Uri);
                if (origin.IsBaseOf(uri)) return;
                e.Cancel = true;
                if (e.IsUserInitiated) OpenLink(uri);
            };
            web.NewWindowRequested += (s, e) => {
                e.Handled = true;
                if (e.IsUserInitiated) OpenLink(new Uri(e.Uri));
            };
            web.NavigationCompleted += (s, e) => {
                loading.Visible = false;
                view.Focus();
            };
            web.Navigate(origin.AbsoluteUri + "?desktop=" + startup[2]);
        } catch (Exception error) {
            if (closing) return;
            string message = error is WebView2RuntimeNotFoundException
                ? "需要 Microsoft Edge WebView2 运行时。请联网后重新运行安装包。"
                : error.Message;
            MessageBox.Show(this, message, Text, MessageBoxButtons.OK, MessageBoxIcon.Error);
            Close();
        }
    }

    protected override void OnFormClosing(FormClosingEventArgs args)
    {
        closing = true;
        view.Dispose();
        if (started && !runtime.HasExited) {
            runtime.StandardInput.Close();
            if (!runtime.WaitForExit(8000) && !runtime.HasExited) runtime.Kill();
        }
        runtime.Dispose();
        base.OnFormClosing(args);
    }
}
