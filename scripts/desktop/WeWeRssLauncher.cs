using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Net.NetworkInformation;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

namespace WeWeRssDesktop
{
    internal static class NativeMethods
    {
        public const int SW_RESTORE = 9;
        public const int SW_SHOW = 5;

        public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern bool SetProcessDPIAware();

        [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
        public static extern int SetCurrentProcessExplicitAppUserModelID(string appId);

        [DllImport("user32.dll")]
        public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern bool IsWindowVisible(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern bool IsIconic(IntPtr hWnd);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

        [DllImport("user32.dll")]
        public static extern int GetWindowTextLength(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

        [DllImport("user32.dll")]
        public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        public static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern bool AllowSetForegroundWindow(int dwProcessId);

        [DllImport("user32.dll")]
        public static extern IntPtr GetForegroundWindow();

        [DllImport("user32.dll")]
        public static extern bool BringWindowToTop(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

        [DllImport("kernel32.dll")]
        public static extern uint GetCurrentThreadId();

        [DllImport("user32.dll")]
        public static extern IntPtr GetThreadDesktop(uint threadId);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern bool GetUserObjectInformation(IntPtr hObj, int nIndex, StringBuilder pvInfo, int nLength, out int lpnLengthNeeded);

        public static string GetCurrentDesktopName()
        {
            try
            {
                IntPtr hDesk = GetThreadDesktop(GetCurrentThreadId());
                if (hDesk == IntPtr.Zero) return "Default";
                StringBuilder sb = new StringBuilder(256);
                int needed;
                if (GetUserObjectInformation(hDesk, 2, sb, sb.Capacity, out needed) && sb.Length > 0)
                {
                    return sb.ToString();
                }
            }
            catch
            {
            }
            return "Default";
        }
    }

    internal sealed class DesktopConfig
    {
        public string RepoRoot;
        public string ServerDir;
        public string RuntimeDir;
        public string CompileCacheDir;
        public string BrowserProfileDir;
        public string LogFilePath;
        public string PidFilePath;
        public string Host;
        public int Port;
        public int Wechat2RssPort;
        public string BaseUrl;
        public string DefaultDashUrl;
        public string XhsDashUrl;
        public string DatabaseUrlFromEnvFile;
        public string InstanceHash;

        public static DesktopConfig Load(string[] args)
        {
            string explicitRoot = null;
            for (int i = 0; i < args.Length - 1; i++)
            {
                if (string.Equals(args[i], "--root", StringComparison.OrdinalIgnoreCase))
                {
                    explicitRoot = args[i + 1];
                    break;
                }
            }

            string repoRoot = ResolveRepoRoot(explicitRoot);
            string serverDir = Path.Combine(repoRoot, "apps", "server");
            string runtimeDir = Path.Combine(repoRoot, ".desktop-runtime");

            string host = "127.0.0.1";
            int port = 4000;
            int wechat2RssPort = 18080;

            Dictionary<string, string> envMap = ReadEnvFiles(serverDir);
            string envHost;
            if (envMap.TryGetValue("HOST", out envHost) && !string.IsNullOrEmpty(envHost))
            {
                if (envHost == "0.0.0.0" || envHost == "::")
                {
                    host = "127.0.0.1";
                }
                else
                {
                    host = envHost;
                }
            }

            string envPort;
            int parsedPort;
            if (envMap.TryGetValue("PORT", out envPort) && int.TryParse(envPort, out parsedPort) && parsedPort > 0 && parsedPort <= 65535)
            {
                port = parsedPort;
            }

            string wechatUrl;
            if (envMap.TryGetValue("WECHAT2RSS_BASE_URL", out wechatUrl) && !string.IsNullOrEmpty(wechatUrl))
            {
                try
                {
                    Uri uri = new Uri(wechatUrl);
                    if (uri.Port > 0) wechat2RssPort = uri.Port;
                }
                catch
                {
                }
            }

            string baseUrl = string.Format("http://{0}:{1}", host, port);
            DesktopConfig cfg = new DesktopConfig();
            cfg.RepoRoot = repoRoot;
            cfg.ServerDir = serverDir;
            cfg.RuntimeDir = runtimeDir;
            cfg.CompileCacheDir = Path.Combine(runtimeDir, "compile-cache");
            cfg.BrowserProfileDir = Path.Combine(runtimeDir, "browser-profile");
            cfg.LogFilePath = Path.Combine(runtimeDir, "server.log");
            cfg.PidFilePath = Path.Combine(runtimeDir, "server.pid");
            cfg.Host = host;
            cfg.Port = port;
            cfg.Wechat2RssPort = wechat2RssPort;
            string envDbUrl;
            envMap.TryGetValue("DATABASE_URL", out envDbUrl);

            cfg.BaseUrl = baseUrl;
            cfg.DefaultDashUrl = baseUrl + "/dash";
            cfg.XhsDashUrl = baseUrl + "/dash/xiaohongshu";
            cfg.DatabaseUrlFromEnvFile = envDbUrl;
            cfg.InstanceHash = ComputeShortHash(
                repoRoot.ToLowerInvariant() + "|" + NativeMethods.GetCurrentDesktopName().ToLowerInvariant()
            );
            return cfg;
        }

        private static string ResolveRepoRoot(string explicitRoot)
        {
            List<string> candidates = new List<string>();
            if (!string.IsNullOrEmpty(explicitRoot))
            {
                candidates.Add(explicitRoot);
            }
            string envRoot = Environment.GetEnvironmentVariable("WEWE_ROOT");
            if (!string.IsNullOrEmpty(envRoot))
            {
                candidates.Add(envRoot);
            }

            string exeDir = AppDomain.CurrentDomain.BaseDirectory;
            candidates.Add(exeDir);
            DirectoryInfo dir = new DirectoryInfo(exeDir);
            for (int depth = 0; depth < 4 && dir != null; depth++)
            {
                candidates.Add(dir.FullName);
                dir = dir.Parent;
            }
            candidates.Add(Environment.CurrentDirectory);

            foreach (string raw in candidates)
            {
                try
                {
                    string full = Path.GetFullPath(raw);
                    if (File.Exists(Path.Combine(full, "apps", "server", "package.json")))
                    {
                        return full;
                    }
                }
                catch
                {
                }
            }

            throw new InvalidOperationException("找不到 WeWe-RSS 项目目录（缺少 apps\\server\\package.json），请重新运行“一键安装WeWe-RSS.bat”。");
        }

        private static Dictionary<string, string> ReadEnvFiles(string serverDir)
        {
            Dictionary<string, string> map = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            string[] files = new string[]
            {
                Path.Combine(serverDir, ".env"),
                Path.Combine(serverDir, ".env.local")
            };
            foreach (string file in files)
            {
                if (!File.Exists(file)) continue;
                try
                {
                    string[] lines = File.ReadAllLines(file, Encoding.UTF8);
                    foreach (string rawLine in lines)
                    {
                        string line = rawLine.Trim();
                        if (line.Length == 0 || line.StartsWith("#")) continue;
                        int eq = line.IndexOf('=');
                        if (eq <= 0) continue;
                        string key = line.Substring(0, eq).Trim();
                        string val = line.Substring(eq + 1).Trim();
                        if (val.Length >= 2 && ((val[0] == '"' && val[val.Length - 1] == '"') || (val[0] == '\'' && val[val.Length - 1] == '\'')))
                        {
                            val = val.Substring(1, val.Length - 2);
                        }
                        map[key] = val;
                    }
                }
                catch
                {
                }
            }
            return map;
        }

        private static string ComputeShortHash(string input)
        {
            using (SHA256 sha = SHA256.Create())
            {
                byte[] bytes = sha.ComputeHash(Encoding.UTF8.GetBytes(input));
                StringBuilder sb = new StringBuilder(16);
                for (int i = 0; i < 8; i++)
                {
                    sb.Append(bytes[i].ToString("x2"));
                }
                return sb.ToString();
            }
        }
    }

    internal sealed class WeWeAppContext : ApplicationContext
    {
        private readonly DesktopConfig _config;
        private readonly EventWaitHandle _activateEvent;
        private readonly EventWaitHandle _stopEvent;
        private readonly NotifyIcon _trayIcon;
        private readonly SynchronizationContext _uiContext;
        private readonly object _serverLock = new object();
        private readonly object _logLock = new object();

        private Process _serverProcess;
        private bool _ownsServer;
        private volatile bool _exiting;
        private volatile bool _starting;

        public WeWeAppContext(DesktopConfig config, EventWaitHandle activateEvent, EventWaitHandle stopEvent, bool noWindow)
        {
            _config = config;
            _activateEvent = activateEvent;
            _stopEvent = stopEvent;
            _uiContext = SynchronizationContext.Current ?? new WindowsFormsSynchronizationContext();

            Directory.CreateDirectory(_config.RuntimeDir);
            Directory.CreateDirectory(_config.CompileCacheDir);
            Directory.CreateDirectory(_config.BrowserProfileDir);

            // Start backend bootstrap immediately before WinForms tray setup so Node boots in parallel.
            ThreadPool.QueueUserWorkItem(delegate
            {
                BootstrapAndOpen(!noWindow);
            });

            ThreadPool.QueueUserWorkItem(delegate
            {
                EnsureWechat2RssInBackground();
            });

            _trayIcon = CreateTrayIcon();
            SystemEvents.SessionEnding += OnSessionEnding;

            StartSignalListener(_activateEvent, delegate
            {
                _uiContext.Post(delegate { OpenOrFocusAppWindow(_config.DefaultDashUrl, true); }, null);
            });

            StartSignalListener(_stopEvent, delegate
            {
                _uiContext.Post(delegate { ExitApplication(); }, null);
            });
        }

        private NotifyIcon CreateTrayIcon()
        {
            ContextMenuStrip menu = new ContextMenuStrip();

            ToolStripMenuItem openMain = new ToolStripMenuItem("打开 WeWe-RSS");
            openMain.Font = new Font(openMain.Font, FontStyle.Bold);
            openMain.Click += delegate { OpenOrFocusAppWindow(_config.DefaultDashUrl, true); };
            menu.Items.Add(openMain);

            ToolStripMenuItem openXhs = new ToolStripMenuItem("打开小红书管理");
            openXhs.Click += delegate { OpenAppWindow(_config.XhsDashUrl); };
            menu.Items.Add(openXhs);

            ToolStripMenuItem openBrowser = new ToolStripMenuItem("在默认浏览器中打开");
            openBrowser.Click += delegate { OpenInDefaultBrowser(_config.DefaultDashUrl); };
            menu.Items.Add(openBrowser);

            menu.Items.Add(new ToolStripSeparator());

            ToolStripMenuItem restartItem = new ToolStripMenuItem("重启后台服务");
            restartItem.Click += delegate
            {
                ThreadPool.QueueUserWorkItem(delegate { RestartServer(); });
            };
            menu.Items.Add(restartItem);

            ToolStripMenuItem viewLog = new ToolStripMenuItem("查看运行日志");
            viewLog.Click += delegate { OpenLogFile(); };
            menu.Items.Add(viewLog);

            menu.Items.Add(new ToolStripSeparator());

            ToolStripMenuItem exitItem = new ToolStripMenuItem("退出 WeWe-RSS");
            exitItem.Click += delegate { ExitApplication(); };
            menu.Items.Add(exitItem);

            Icon icon = LoadAppIcon();
            NotifyIcon tray = new NotifyIcon();
            tray.Icon = icon;
            tray.Text = string.Format("WeWe-RSS ({0}:{1})", _config.Host, _config.Port);
            tray.ContextMenuStrip = menu;
            tray.Visible = true;
            tray.MouseUp += delegate(object sender, MouseEventArgs e)
            {
                if (e.Button == MouseButtons.Left)
                {
                    OpenOrFocusAppWindow(_config.DefaultDashUrl, true);
                }
            };
            return tray;
        }

        private Icon LoadAppIcon()
        {
            try
            {
                string icoPath = Path.Combine(_config.RepoRoot, "assets", "wewe-rss.ico");
                if (File.Exists(icoPath))
                {
                    return new Icon(icoPath);
                }
            }
            catch
            {
            }
            try
            {
                Icon assoc = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
                if (assoc != null) return assoc;
            }
            catch
            {
            }
            return SystemIcons.Application;
        }

        private void StartSignalListener(EventWaitHandle handle, Action callback)
        {
            Thread t = new Thread(delegate()
            {
                while (!_exiting)
                {
                    try
                    {
                        if (handle.WaitOne(500))
                        {
                            if (_exiting) break;
                            callback();
                        }
                    }
                    catch
                    {
                        break;
                    }
                }
            });
            t.IsBackground = true;
            t.Start();
        }

        private void BootstrapAndOpen(bool openWindow)
        {
            Stopwatch sw = Stopwatch.StartNew();
            if (IsPortListening(_config.Port))
            {
                WriteLog(string.Format("[desktop] Detected running server on port {0} in {1} ms", _config.Port, sw.ElapsedMilliseconds));
                if (openWindow)
                {
                    OpenOrFocusAppWindow(_config.DefaultDashUrl, true);
                }
                return;
            }

            string error = StartServerProcessAndWait(sw);
            if (error != null)
            {
                WriteLog("[desktop] Startup failed: " + error);
                _uiContext.Post(delegate
                {
                    MessageBox.Show(
                        error + "\n\n日志位置：" + _config.LogFilePath,
                        "WeWe-RSS 启动失败",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Error
                    );
                    ExitApplication();
                }, null);
                return;
            }

            WriteLog(string.Format("[desktop] Server ready on {0} in {1} ms", _config.BaseUrl, sw.ElapsedMilliseconds));
            if (openWindow && !_exiting)
            {
                OpenAppWindow(_config.DefaultDashUrl);
            }
        }

        private string StartServerProcessAndWait(Stopwatch sw)
        {
            lock (_serverLock)
            {
                if (_starting) return null;
                _starting = true;
            }

            try
            {
                if (IsPortListening(_config.Port))
                {
                    return null;
                }

                string nodeExe = ResolveNodeExecutable();
                if (string.IsNullOrEmpty(nodeExe))
                {
                    return "未找到 Node.js，请先安装 Node.js 20+ 后重新运行“一键安装WeWe-RSS.bat”。";
                }

                string bundleEntry = Path.Combine(_config.ServerDir, "dist", "server.bundle.cjs");
                string legacyEntry = Path.Combine(_config.ServerDir, "dist", "apps", "server", "src", "main.js");
                string entryScript = File.Exists(bundleEntry) ? bundleEntry : legacyEntry;
                if (!File.Exists(entryScript))
                {
                    return "未找到后端构建产物，请先运行“一键安装WeWe-RSS.bat”。";
                }

                RotateLogIfTooLarge();
                WriteLog(string.Format("[desktop] Launching {0} ({1})", Path.GetFileName(entryScript), DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss")));

                ProcessStartInfo psi = new ProcessStartInfo();
                psi.FileName = nodeExe;
                psi.Arguments = QuoteArg(entryScript);
                psi.WorkingDirectory = _config.ServerDir;
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.RedirectStandardOutput = true;
                psi.RedirectStandardError = true;
                psi.StandardOutputEncoding = Encoding.UTF8;
                psi.StandardErrorEncoding = Encoding.UTF8;

                psi.EnvironmentVariables["NODE_ENV"] = "production";
                psi.EnvironmentVariables["HOST"] = _config.Host;
                psi.EnvironmentVariables["PORT"] = _config.Port.ToString();
                psi.EnvironmentVariables["NODE_COMPILE_CACHE"] = _config.CompileCacheDir;
                psi.EnvironmentVariables["WEWE_DESKTOP_MANAGED"] = "1";
                psi.EnvironmentVariables["WEWE_DESKTOP_HELPER"] = Application.ExecutablePath;
                psi.EnvironmentVariables["WEWE_DESKTOP_CMDLINE"] = QuoteArg(nodeExe) + " " + QuoteArg(entryScript);

                if (string.IsNullOrEmpty(psi.EnvironmentVariables["DATABASE_URL"]))
                {
                    if (!string.IsNullOrEmpty(_config.DatabaseUrlFromEnvFile))
                    {
                        string dbUrl = _config.DatabaseUrlFromEnvFile;
                        if (dbUrl.StartsWith("file:", StringComparison.OrdinalIgnoreCase))
                        {
                            string rest = dbUrl.Substring(5);
                            string query = string.Empty;
                            int qIdx = rest.IndexOf('?');
                            if (qIdx >= 0)
                            {
                                query = rest.Substring(qIdx);
                                rest = rest.Substring(0, qIdx);
                            }
                            if (!Path.IsPathRooted(rest))
                            {
                                string absPath = Path.GetFullPath(Path.Combine(Path.Combine(_config.ServerDir, "prisma"), rest));
                                dbUrl = "file:" + absPath.Replace('\\', '/') + query;
                            }
                        }
                        psi.EnvironmentVariables["DATABASE_URL"] = dbUrl;
                    }
                    else
                    {
                        string dbPath = Path.Combine(_config.ServerDir, "data", "wewe-rss.db").Replace('\\', '/');
                        psi.EnvironmentVariables["DATABASE_URL"] = "file:" + dbPath;
                    }
                }

                Process proc = new Process();
                proc.StartInfo = psi;
                proc.EnableRaisingEvents = true;
                proc.OutputDataReceived += delegate(object s, DataReceivedEventArgs e)
                {
                    if (e.Data != null) WriteLog(e.Data);
                };
                proc.ErrorDataReceived += delegate(object s, DataReceivedEventArgs e)
                {
                    if (e.Data != null) WriteLog("[stderr] " + e.Data);
                };

                proc.Start();
                proc.BeginOutputReadLine();
                proc.BeginErrorReadLine();

                lock (_serverLock)
                {
                    _serverProcess = proc;
                    _ownsServer = true;
                }

                try
                {
                    File.WriteAllText(_config.PidFilePath, proc.Id.ToString(), Encoding.ASCII);
                }
                catch
                {
                }

                DateTime deadline = DateTime.UtcNow.AddSeconds(30);
                while (DateTime.UtcNow < deadline && !_exiting)
                {
                    if (IsPortListening(_config.Port))
                    {
                        return null;
                    }
                    if (proc.HasExited)
                    {
                        return string.Format("WeWe-RSS 后台服务意外退出（退出码 {0}）。", proc.ExitCode);
                    }
                    Thread.Sleep(30);
                }

                if (_exiting) return null;
                return "WeWe-RSS 后台服务启动超时（超过 30 秒仍未监听端口 " + _config.Port + "）。";
            }
            catch (Exception ex)
            {
                return "启动后台服务时出错：" + ex.Message;
            }
            finally
            {
                lock (_serverLock)
                {
                    _starting = false;
                }
            }
        }

        private void RestartServer()
        {
            WriteLog("[desktop] Restarting server by user request...");
            StopManagedServer();
            Stopwatch sw = Stopwatch.StartNew();
            string err = StartServerProcessAndWait(sw);
            if (err != null)
            {
                _uiContext.Post(delegate
                {
                    _trayIcon.ShowBalloonTip(4000, "WeWe-RSS 重启失败", err, ToolTipIcon.Error);
                }, null);
                return;
            }
            WriteLog(string.Format("[desktop] Server restarted in {0} ms", sw.ElapsedMilliseconds));
            _uiContext.Post(delegate
            {
                _trayIcon.ShowBalloonTip(2500, "WeWe-RSS", "后台服务已重启就绪", ToolTipIcon.Info);
                OpenOrFocusAppWindow(_config.DefaultDashUrl, true);
            }, null);
        }

        private void StopManagedServer()
        {
            Process proc = null;
            bool owns = false;
            lock (_serverLock)
            {
                proc = _serverProcess;
                owns = _ownsServer;
                _serverProcess = null;
                _ownsServer = false;
            }

            if (owns && proc != null)
            {
                try
                {
                    if (!proc.HasExited)
                    {
                        KillProcessTree(proc.Id);
                        proc.WaitForExit(3000);
                    }
                }
                catch
                {
                }
                try { proc.Dispose(); } catch { }
            }

            try
            {
                if (File.Exists(_config.PidFilePath)) File.Delete(_config.PidFilePath);
            }
            catch
            {
            }
        }

        private static void KillProcessTree(int pid)
        {
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo();
                psi.FileName = "taskkill.exe";
                psi.Arguments = string.Format("/PID {0} /T /F", pid);
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                using (Process killer = Process.Start(psi))
                {
                    if (killer != null) killer.WaitForExit(3000);
                }
            }
            catch
            {
                try
                {
                    Process p = Process.GetProcessById(pid);
                    p.Kill();
                }
                catch
                {
                }
            }
        }

        private void EnsureWechat2RssInBackground()
        {
            try
            {
                if (IsPortListening(_config.Wechat2RssPort))
                {
                    return;
                }
                string composeFile = Path.Combine(_config.RepoRoot, "docker-compose.wechat2rss.yml");
                if (!File.Exists(composeFile))
                {
                    return;
                }
                WriteLog("[desktop] Wechat2RSS not listening on " + _config.Wechat2RssPort + ", starting docker compose in background...");
                ProcessStartInfo psi = new ProcessStartInfo();
                psi.FileName = "docker";
                psi.Arguments = "compose -f docker-compose.wechat2rss.yml up -d";
                psi.WorkingDirectory = _config.RepoRoot;
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                using (Process p = Process.Start(psi))
                {
                    if (p != null) p.WaitForExit(20000);
                }
            }
            catch
            {
                // Docker may not be running; do not interrupt desktop UI.
            }
        }

        private void OpenOrFocusAppWindow(string url, bool tryFocusExisting)
        {
            if (!IsPortListening(_config.Port))
            {
                ThreadPool.QueueUserWorkItem(delegate { BootstrapAndOpen(true); });
                return;
            }

            if (tryFocusExisting && TryFocusExistingWeWeWindow())
            {
                return;
            }

            OpenAppWindow(url);
        }

        private bool TryFocusExistingWeWeWindow()
        {
            IntPtr found = IntPtr.Zero;
            NativeMethods.EnumWindows(delegate(IntPtr hWnd, IntPtr lParam)
            {
                if (!NativeMethods.IsWindowVisible(hWnd)) return true;
                int len = NativeMethods.GetWindowTextLength(hWnd);
                if (len <= 0 || len > 200) return true;
                StringBuilder sb = new StringBuilder(len + 1);
                NativeMethods.GetWindowText(hWnd, sb, sb.Capacity);
                string title = sb.ToString();
                if (title.IndexOf("WeWe RSS", StringComparison.OrdinalIgnoreCase) < 0) return true;

                uint pid;
                NativeMethods.GetWindowThreadProcessId(hWnd, out pid);
                try
                {
                    using (Process p = Process.GetProcessById((int)pid))
                    {
                        string name = p.ProcessName.ToLowerInvariant();
                        if (name == "msedge" || name == "chrome")
                        {
                            // Only match standalone app window (title does not end with " - Google Chrome" or " - Microsoft Edge")
                            if (title.IndexOf("Google Chrome", StringComparison.OrdinalIgnoreCase) < 0 &&
                                title.IndexOf("Microsoft\u200b Edge", StringComparison.OrdinalIgnoreCase) < 0 &&
                                title.IndexOf("Microsoft Edge", StringComparison.OrdinalIgnoreCase) < 0)
                            {
                                found = hWnd;
                                return false;
                            }
                        }
                    }
                }
                catch
                {
                }
                return true;
            }, IntPtr.Zero);

            if (found != IntPtr.Zero)
            {
                IntPtr fg = NativeMethods.GetForegroundWindow();
                uint fgThread = 0;
                uint curThread = NativeMethods.GetCurrentThreadId();
                uint dummyPid;
                if (fg != IntPtr.Zero)
                {
                    fgThread = NativeMethods.GetWindowThreadProcessId(fg, out dummyPid);
                }

                bool attached = false;
                if (fgThread != 0 && fgThread != curThread)
                {
                    attached = NativeMethods.AttachThreadInput(curThread, fgThread, true);
                }
                try
                {
                    if (NativeMethods.IsIconic(found))
                    {
                        NativeMethods.ShowWindow(found, NativeMethods.SW_RESTORE);
                    }
                    else
                    {
                        NativeMethods.ShowWindow(found, NativeMethods.SW_SHOW);
                    }
                    NativeMethods.BringWindowToTop(found);
                    NativeMethods.SetForegroundWindow(found);
                }
                finally
                {
                    if (attached)
                    {
                        NativeMethods.AttachThreadInput(curThread, fgThread, false);
                    }
                }
                WriteLog("[desktop] Brought existing WeWe-RSS window to foreground.");
                return true;
            }
            return false;
        }

        private void OpenAppWindow(string url)
        {
            string browser = FindAppModeBrowser();
            if (!string.IsNullOrEmpty(browser))
            {
                try
                {
                    WriteLog(string.Format("[desktop] Opening app window via {0}: {1}", Path.GetFileName(browser), url));
                    ProcessStartInfo psi = new ProcessStartInfo();
                    psi.FileName = browser;
                    psi.Arguments = string.Format(
                        "--app={0} --user-data-dir={1} --window-size=1360,860 --no-first-run --no-default-browser-check --disable-features=msEdgeSidebarV2",
                        QuoteArg(url),
                        QuoteArg(_config.BrowserProfileDir)
                    );
                    psi.UseShellExecute = false;
                    psi.WindowStyle = ProcessWindowStyle.Normal;
                    Process.Start(psi);
                    return;
                }
                catch (Exception ex)
                {
                    WriteLog("[desktop] Failed to open app-mode browser, falling back to default browser: " + ex.Message);
                }
            }

            OpenInDefaultBrowser(url);
        }

        private static string FindAppModeBrowser()
        {
            string programFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            string programFilesX86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
            string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);

            string[] candidates = new string[]
            {
                Path.Combine(programFilesX86, "Microsoft", "Edge", "Application", "msedge.exe"),
                Path.Combine(programFiles, "Microsoft", "Edge", "Application", "msedge.exe"),
                Path.Combine(programFiles, "Google", "Chrome", "Application", "chrome.exe"),
                Path.Combine(programFilesX86, "Google", "Chrome", "Application", "chrome.exe"),
                Path.Combine(localAppData, "Google", "Chrome", "Application", "chrome.exe")
            };

            foreach (string path in candidates)
            {
                if (!string.IsNullOrEmpty(path) && File.Exists(path))
                {
                    return path;
                }
            }
            return null;
        }

        private static string ResolveNodeExecutable()
        {
            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? string.Empty;
            string[] dirs = pathEnv.Split(new char[] { ';' }, StringSplitOptions.RemoveEmptyEntries);
            foreach (string dir in dirs)
            {
                try
                {
                    string candidate = Path.Combine(dir.Trim(), "node.exe");
                    if (File.Exists(candidate)) return candidate;
                }
                catch
                {
                }
            }

            string programFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            string fallback = Path.Combine(programFiles, "nodejs", "node.exe");
            return File.Exists(fallback) ? fallback : null;
        }

        private static void OpenInDefaultBrowser(string url)
        {
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo();
                psi.FileName = url;
                psi.UseShellExecute = true;
                Process.Start(psi);
            }
            catch
            {
            }
        }

        private void OpenLogFile()
        {
            try
            {
                if (!File.Exists(_config.LogFilePath))
                {
                    File.WriteAllText(_config.LogFilePath, "[desktop] 暂无日志记录。\r\n", Encoding.UTF8);
                }
                Process.Start("notepad.exe", QuoteArg(_config.LogFilePath));
            }
            catch
            {
            }
        }

        private static bool IsPortListening(int port)
        {
            try
            {
                IPEndPoint[] listeners = IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpListeners();
                for (int i = 0; i < listeners.Length; i++)
                {
                    if (listeners[i].Port == port)
                    {
                        return true;
                    }
                }
            }
            catch
            {
            }
            return false;
        }

        private void RotateLogIfTooLarge()
        {
            lock (_logLock)
            {
                try
                {
                    FileInfo fi = new FileInfo(_config.LogFilePath);
                    if (fi.Exists && fi.Length > 2 * 1024 * 1024)
                    {
                        string backup = _config.LogFilePath + ".old";
                        if (File.Exists(backup)) File.Delete(backup);
                        fi.MoveTo(backup);
                    }
                }
                catch
                {
                }
            }
        }

        private void WriteLog(string line)
        {
            lock (_logLock)
            {
                try
                {
                    File.AppendAllText(_config.LogFilePath, line + Environment.NewLine, Encoding.UTF8);
                }
                catch
                {
                }
            }
        }

        private static string QuoteArg(string arg)
        {
            if (string.IsNullOrEmpty(arg)) return "\"\"";
            if (arg.IndexOf(' ') < 0 && arg.IndexOf('\t') < 0 && arg.IndexOf('"') < 0) return arg;
            return "\"" + arg.Replace("\"", "\\\"") + "\"";
        }

        private void OnSessionEnding(object sender, SessionEndingEventArgs e)
        {
            ExitApplication();
        }

        private void ExitApplication()
        {
            if (_exiting) return;
            _exiting = true;

            try { SystemEvents.SessionEnding -= OnSessionEnding; } catch { }
            try
            {
                _trayIcon.Visible = false;
                _trayIcon.Dispose();
            }
            catch
            {
            }

            StopManagedServer();

            try { _activateEvent.Set(); } catch { }
            try { _stopEvent.Set(); } catch { }

            ExitThread();
        }
    }

    internal static class Program
    {
        [STAThread]
        private static void Main(string[] args)
        {
            // Ultra-fast helper mode used by project-writer-gate.cjs to avoid spawning PowerShell/WMI (~2.2s saved).
            if (args.Length >= 2 && string.Equals(args[0], "--pid-start", StringComparison.OrdinalIgnoreCase))
            {
                int targetPid;
                if (int.TryParse(args[1], out targetPid) && targetPid > 0)
                {
                    try
                    {
                        using (Process p = Process.GetProcessById(targetPid))
                        {
                            Console.Out.Write(p.StartTime.ToUniversalTime().ToString("o"));
                        }
                    }
                    catch
                    {
                    }
                }
                return;
            }

            try { NativeMethods.SetProcessDPIAware(); } catch { }
            try { NativeMethods.SetCurrentProcessExplicitAppUserModelID("WeWeRSS.Desktop.App"); } catch { }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            bool stopRequested = false;
            bool noWindow = false;
            for (int i = 0; i < args.Length; i++)
            {
                if (string.Equals(args[i], "--stop", StringComparison.OrdinalIgnoreCase)) stopRequested = true;
                if (string.Equals(args[i], "--no-window", StringComparison.OrdinalIgnoreCase)) noWindow = true;
            }

            DesktopConfig config;
            try
            {
                config = DesktopConfig.Load(args);
            }
            catch (Exception ex)
            {
                if (!stopRequested)
                {
                    MessageBox.Show(ex.Message, "WeWe-RSS", MessageBoxButtons.OK, MessageBoxIcon.Error);
                }
                return;
            }

            string mutexName = "Local\\WeWeRssDesktopMutex_" + config.InstanceHash;
            string activateName = "Local\\WeWeRssDesktopActivate_" + config.InstanceHash;
            string stopName = "Local\\WeWeRssDesktopStop_" + config.InstanceHash;

            bool createdNew;
            using (Mutex mutex = new Mutex(true, mutexName, out createdNew))
            using (EventWaitHandle activateEvent = new EventWaitHandle(false, EventResetMode.AutoReset, activateName))
            using (EventWaitHandle stopEvent = new EventWaitHandle(false, EventResetMode.AutoReset, stopName))
            {
                if (stopRequested)
                {
                    if (!createdNew)
                    {
                        stopEvent.Set();
                        // Wait briefly for the primary instance to release the mutex and exit.
                        try
                        {
                            if (mutex.WaitOne(5000))
                            {
                                mutex.ReleaseMutex();
                            }
                        }
                        catch (AbandonedMutexException)
                        {
                        }
                    }
                    return;
                }

                if (!createdNew)
                {
                    try { NativeMethods.AllowSetForegroundWindow(-1); } catch { }
                    activateEvent.Set();
                    return;
                }

                Application.Run(new WeWeAppContext(config, activateEvent, stopEvent, noWindow));
            }
        }
    }
}
