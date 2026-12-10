// PDF 뷰어 - Firefox의 PDF 엔진(PDF.js)을 Windows WebView2 창에 올린 단독 실행 프로그램.
// 창 하나에 탭 여러 개(크롬식 헤더), 프로그램은 한 번만 실행(두 번째 실행은 열린 창에 탭으로 전달).
// 도구: 페이지 회전 저장(PDF.js 패치), 용량 줄이기·잠금 해제(PDF24의 Ghostscript),
//       이미지 추출·PDF→이미지/텍스트(PDF.js), PDF→Word·오피스/한글→PDF(Office·한컴 COM),
//       그림→PDF(ImagePdf.cs; 탐색기 우클릭 메뉴와 명령줄은 ShellConvert.cs)
// 빌드: src\build.ps1 (Windows에 기본 포함된 .NET Framework C# 컴파일러 사용, C# 5 문법만 사용)
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Text;
using System.IO;
using System.IO.Pipes;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace PdfViewerApp
{
    static class Program
    {
        public static int ExitCode;
        const string MutexNameBase = "Local\\PdfViewer.TaeheeKim.SingleInstance";
        const string PipeNameBase = "PdfViewer.TaeheeKim.Pipe";
        // 자체 시험은 실제로 떠 있는 뷰어 창과 섞이지 않도록 별도 이름을 쓴다
        public static string PipeName = PipeNameBase;
        static Mutex instanceMutex;

        [DllImport("user32.dll")]
        static extern bool AllowSetForegroundWindow(int dwProcessId);

        [STAThread]
        static int Main(string[] args)
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            // 실행 중에 새 버전을 설치하면 옛 실행 파일이 PdfViewer.old*.exe 로 남는다 → 다음 시작 때 치운다 (아직 쓰는 중이면 그대로 둠)
            try
            {
                foreach (string old in Directory.GetFiles(AppDomain.CurrentDomain.BaseDirectory, "PdfViewer.old*.exe"))
                {
                    try { File.Delete(old); } catch { }
                }
            }
            catch { }

            // 탐색기 우클릭 "PDF로 변환" / 명령줄 변환: 뷰어 창 없이 변환만 하고 끝낸다
            if (ShellConvert.IsCommand(args))
            {
                try { return ShellConvert.Run(args); }
                catch (Exception ex)
                {
                    Log("img2pdf FATAL " + ex);
                    return 2;
                }
            }

            var files = new List<string>();
            string selftestDir = null;
            bool newWindow = false;
            bool testClient = false;
            for (int i = 0; i < args.Length; i++)
            {
                if (args[i] == "--selftest" && i + 1 < args.Length) selftestDir = Path.GetFullPath(args[++i]);
                else if (args[i] == "--new-window") newWindow = true;
                else if (args[i] == "--selftest-client") testClient = true;
                else if (!string.IsNullOrWhiteSpace(args[i]))
                {
                    try { files.Add(Path.GetFullPath(args[i])); } catch { files.Add(args[i]); }
                }
            }
            // 자체 시험은 사용자의 데이터 폴더를 쓰지 않는다. 그렇지 않으면 시험의 저장들이 사용자의 백업(최근 40개)을 밀어내고,
            // 최근 문서·설정·브라우저 저장소(저장해 둔 서명, 문서별 보기 위치)에도 시험 흔적이 섞인다.
            if (selftestDir != null) MainForm.DataDir = Path.Combine(selftestDir, "data");
            string mutexName = MutexNameBase;
            if (selftestDir != null || testClient) { mutexName += ".selftest"; PipeName = PipeNameBase + ".selftest"; }

            bool primary = true;
            if (!newWindow)
            {
                bool created;
                instanceMutex = new Mutex(true, mutexName, out created);
                primary = created;
                if (!created && selftestDir == null)
                {
                    AllowSetForegroundWindow(-1);
                    if (ForwardToRunning(files)) return 0;
                    // 전달에 실패하면(드물게) 그냥 새 창으로 연다
                }
            }

            Util.NoRecent = selftestDir != null;
            if (selftestDir != null) Flatten.TestOverride = true;   // 자체 시험은 사용자의 설정을 읽지도 바꾸지도 않는다
            try
            {
                Application.Run(new MainForm(files, selftestDir, primary));
            }
            catch (Exception ex)
            {
                Log("FATAL " + ex);
                MessageBox.Show("프로그램 오류: " + ex.Message, MainForm.AppName, MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 1;
            }
            return ExitCode;
        }

        static bool ForwardToRunning(List<string> files)
        {
            try
            {
                using (var client = new NamedPipeClientStream(".", PipeName, PipeDirection.Out))
                {
                    client.Connect(3000);
                    var bytes = Encoding.UTF8.GetBytes(string.Join("\n", files));
                    client.Write(bytes, 0, bytes.Length);
                    client.Flush();
                }
                return true;
            }
            catch (Exception ex)
            {
                Log("forward failed: " + ex.Message);
                return false;
            }
        }

        static readonly object logLock = new object();
        public static void Log(string msg)
        {
            try
            {
                lock (logLock)
                {
                    Directory.CreateDirectory(MainForm.DataDir);
                    File.AppendAllText(Path.Combine(MainForm.DataDir, "log.txt"),
                        DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + " " + msg + Environment.NewLine, Encoding.UTF8);
                }
            }
            catch { }
        }
    }

    // ===================================================================================
    //  창: 헤더(탭·메뉴) + 문서 영역, 각 탭이 DocTab(WebView2 하나 = 문서 하나)
    // ===================================================================================
    class MainForm : Form
    {
        public const string AppName = "PDF 뷰어";
        public const string AppVersion = "1.4.1";
        public static readonly string BaseDir = AppDomain.CurrentDomain.BaseDirectory;
        // 설정·최근 문서·백업·브라우저 프로필이 놓이는 폴더. 자체 시험 때는 결과 폴더 안으로 바꾼다 (Program.Main)
        public static string DataDir = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "PDF뷰어");

        readonly List<string> startFiles;
        public readonly string SelftestDir;
        readonly bool primary;
        readonly HeaderBar header;
        readonly Panel content;
        readonly List<DocTab> docs = new List<DocTab>();
        int activeIndex = -1;
        CoreWebView2Environment env;
        Task<CoreWebView2Environment> envTask;
        Label loadingLabel;
        readonly DateTime processStart = Process.GetCurrentProcess().StartTime;

        public long SinceStartMs { get { return (long)(DateTime.Now - processStart).TotalMilliseconds; } }

        void CenterLoading()
        {
            if (loadingLabel == null) return;
            loadingLabel.Location = new Point((content.ClientSize.Width - loadingLabel.Width) / 2, (content.ClientSize.Height - loadingLabel.Height) / 2 - Scale(20));
        }

        public void HideLoading()
        {
            if (loadingLabel != null && loadingLabel.Visible)
            {
                loadingLabel.Visible = false;
                SelftestLog("FIRST PAGE SHOWN at +" + SinceStartMs + " ms");
            }
        }
        string injectScript;
        bool closingAll;
        bool forceClose;
        volatile bool pipeStop;
        int selftestPhase;

        [DllImport("user32.dll")]
        static extern bool SetForegroundWindow(IntPtr hWnd);

        public MainForm(List<string> files, string selftestDir, bool primary)
        {
            startFiles = files;
            SelftestDir = selftestDir;
            this.primary = primary;
            Text = AppName;
            BackColor = Color.White;
            try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }
            StartPosition = FormStartPosition.Manual;
            SetupBounds();

            content = new Panel();
            content.Dock = DockStyle.Fill;
            content.BackColor = Color.White;
            content.Margin = new Padding(0);
            Controls.Add(content);

            // 브라우저 엔진이 뜰 때까지 보여 줄 안내 (첫 화면이 나오면 숨김)
            loadingLabel = new Label();
            loadingLabel.Text = "불러오는 중…";
            loadingLabel.Font = new Font("Malgun Gothic", 11f);
            loadingLabel.ForeColor = Color.FromArgb(0x8A, 0x91, 0x9C);
            loadingLabel.AutoSize = true;
            loadingLabel.BackColor = Color.White;
            content.Controls.Add(loadingLabel);
            content.Resize += delegate { CenterLoading(); };
            CenterLoading();

            // 브라우저 엔진 준비는 창이 뜨기 전부터 시작해 둔다
            try
            {
                var opts = new CoreWebView2EnvironmentOptions();
                opts.Language = "ko-KR";
                Directory.CreateDirectory(DataDir);
                envTask = CoreWebView2Environment.CreateAsync(null, Path.Combine(DataDir, "WebView2"), opts);
            }
            catch (Exception ex) { Program.Log("env start failed: " + ex.Message); }

            header = new HeaderBar(this);
            header.Dock = DockStyle.Top;
            header.SetMenus(new[] { "파일", "도구", "도움말" }, new[] { BuildFileMenu(), BuildToolsMenu(), BuildHelpMenu() });
            Controls.Add(header);
            content.BringToFront();

            Load += OnLoadAsync;
        }

        // 배율: WinForms의 DeviceDpi는 app.config 없이는 96에 머무르므로 창의 실제 DPI를 직접 읽는다 (175% 화면이면 168)
        [DllImport("user32.dll")]
        static extern uint GetDpiForWindow(IntPtr hwnd);
        [DllImport("user32.dll")]
        static extern uint GetDpiForSystem();
        int dpiCache;

        public int Dpi
        {
            get
            {
                if (dpiCache <= 0)
                {
                    try { dpiCache = (int)(IsHandleCreated ? GetDpiForWindow(Handle) : GetDpiForSystem()); } catch { }
                    if (dpiCache <= 0)
                    {
                        try { using (var g = CreateGraphics()) dpiCache = (int)g.DpiX; } catch { }
                    }
                    if (dpiCache <= 0) dpiCache = 96;
                }
                return dpiCache;
            }
        }

        public int Scale(int px) { return (int)Math.Round(px * Dpi / 96.0); }
        public IList<DocTab> Docs { get { return docs; } }
        public int ActiveIndex { get { return activeIndex; } }

        protected override void WndProc(ref Message m)
        {
            base.WndProc(ref m);
            if (m.Msg == 0x02E0) // WM_DPICHANGED: 다른 배율의 모니터로 옮겨짐
            {
                dpiCache = 0;
                if (header != null) header.RefreshSize();
            }
        }

        protected override bool ShowWithoutActivation
        {
            get { return SelftestDir != null; }
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            Chrome.ApplyCaption(this, HeaderBar.Brand, Color.White);
        }

        public void ToggleMaximize()
        {
            WindowState = WindowState == FormWindowState.Maximized ? FormWindowState.Normal : FormWindowState.Maximized;
        }

        // ---------- 메뉴 ----------

        static ToolStripMenuItem MenuItemOf(string text, string shortcut, EventHandler onClick)
        {
            var mi = new ToolStripMenuItem(text);
            if (!string.IsNullOrEmpty(shortcut)) mi.ShortcutKeyDisplayString = shortcut;
            mi.Click += onClick;
            return mi;
        }

        static ContextMenuStrip NewMenu()
        {
            var m = new ContextMenuStrip();
            m.Font = new Font("Malgun Gothic", 9.5f);
            m.ShowImageMargin = false;
            m.Renderer = new MenuRenderer();
            return m;
        }

        ContextMenuStrip BuildFileMenu()
        {
            var m = NewMenu();
            m.Items.Add(MenuItemOf("열기...", "Ctrl+O", delegate { OpenDialog(); }));
            m.Items.Add(MenuItemOf("저장", "Ctrl+S", delegate { var d = ActiveDoc; if (d != null) d.RequestSave(); }));
            m.Items.Add(MenuItemOf("다른 이름으로 저장...", "Ctrl+Shift+S", delegate { var d = ActiveDoc; if (d != null) d.PostCommand("saveas"); }));
            m.Items.Add(MenuItemOf("인쇄...", "Ctrl+P", delegate { var d = ActiveDoc; if (d != null) d.PostCommand("print"); }));
            m.Items.Add(new ToolStripSeparator());
            m.Items.Add(MenuItemOf("탭 닫기", "Ctrl+W", delegate { CloseTab(ActiveDoc); }));
            m.Items.Add(MenuItemOf("끝내기", null, delegate { Close(); }));
            return m;
        }

        ContextMenuStrip BuildToolsMenu()
        {
            var m = NewMenu();
            m.ShowCheckMargin = true;   // 체크 표시가 보이려면 필요하다 (그림 여백을 꺼 두었으므로)
            m.Items.Add(MenuItemOf("글자 고치기", null, delegate { var d = ActiveDoc; if (d != null) d.PostCommand("edittool|text"); }));
            m.Items.Add(MenuItemOf("가리고 쓰기", null, delegate { var d = ActiveDoc; if (d != null) d.PostCommand("edittool|cover"); }));
            m.Items.Add(MenuItemOf("고친 것 되돌리기", null, delegate { var d = ActiveDoc; if (d != null) d.PostCommand("editundo"); }));
            m.Items.Add(new ToolStripSeparator());
            m.Items.Add(MenuItemOf("페이지 회전 저장...", null, delegate { ToolRotate(); }));
            m.Items.Add(MenuItemOf("서명·주석 박아 넣기...", null, delegate { ToolFlatten(); }));
            var autoFlatten = new ToolStripMenuItem("저장할 때 서명·그림을 자동으로 박아 넣기");
            autoFlatten.CheckOnClick = true;
            autoFlatten.Checked = Flatten.OnSave;
            autoFlatten.ToolTipText = "켜 두면 새로 넣은 서명과 그림(도장)이 저장할 때 쪽의 일부가 되어, 다른 프로그램에서 따로 집어 복사·삭제할 수 없습니다";
            autoFlatten.CheckedChanged += delegate
            {
                Flatten.OnSave = autoFlatten.Checked;
                foreach (var d in docs) d.SendFlattenSetting();
            };
            m.Items.Add(autoFlatten);
            m.Items.Add(new ToolStripSeparator());
            m.Items.Add(MenuItemOf("용량 줄이기...", null, delegate { ToolCompress(); }));
            m.Items.Add(MenuItemOf("잠금(암호) 해제...", null, delegate { ToolUnlock(); }));
            m.Items.Add(new ToolStripSeparator());
            m.Items.Add(MenuItemOf("문서 안의 이미지 추출...", null, delegate { ToolExtractImages(); }));
            m.Items.Add(MenuItemOf("PDF → 이미지(PNG/JPG)...", null, delegate { ToolPagesToImages(); }));
            m.Items.Add(MenuItemOf("PDF → 텍스트...", null, delegate { ToolExtractText(); }));
            m.Items.Add(MenuItemOf("PDF → Word(docx)...", null, delegate { ToolPdfToWord(); }));
            m.Items.Add(new ToolStripSeparator());
            m.Items.Add(MenuItemOf("그림 → PDF...", null, delegate { ToolImagesToPdf(null); }));
            m.Items.Add(MenuItemOf("오피스·한글 문서 → PDF...", null, delegate { ToolOfficeToPdf(); }));
            return m;
        }

        ContextMenuStrip BuildHelpMenu()
        {
            var m = NewMenu();
            m.ShowCheckMargin = true;   // 체크 표시가 보이려면 필요하다 (이전 판에서는 켜짐·꺼짐이 보이지 않았다)
            m.Items.Add(MenuItemOf("사용법 (README)", null, delegate { OpenReadme(); }));
            var notice = new ToolStripMenuItem("시작할 때 프로젝트 공지 받기");
            notice.CheckOnClick = true;
            notice.Checked = Notice.Enabled;
            notice.ToolTipText = "프로젝트 사이트의 notice.json 한 개만 읽습니다 (계정·추적 없음)";
            notice.CheckedChanged += delegate { Notice.Enabled = notice.Checked; };
            m.Items.Add(notice);
            m.Items.Add(new ToolStripSeparator());
            m.Items.Add(MenuItemOf("프로젝트 페이지 (GitHub)", null, delegate { Util.OpenExternal(Notice.ProjectUrl); }));
            m.Items.Add(MenuItemOf("정보", null, delegate { ShowAbout(); }));
            return m;
        }

        void OpenReadme()
        {
            string p = Path.Combine(BaseDir, "README.txt");
            if (!File.Exists(p)) { Info("README.txt 가 없습니다"); return; }
            try { var psi = new ProcessStartInfo(p); psi.UseShellExecute = true; Process.Start(psi); }
            catch (Exception ex) { Error(ex.Message); }
        }

        void ShowAbout()
        {
            string wv = "";
            try { if (env != null) wv = env.BrowserVersionString; } catch { }
            Info(AppName + " " + AppVersion + "\n\n" +
                 "PDF 엔진: PDF.js 6.4.299 (Mozilla, Apache-2.0)\n" +
                 "화면: Microsoft WebView2 " + wv + "\n" +
                 "용량 줄이기·잠금 해제: Ghostscript (PDF24 Creator에 포함된 것 또는 따로 설치한 것)" + (Tools.FindGs() != null ? "" : " — 지금은 없음") + "\n" +
                 "문서 변환: Microsoft Office, 한컴오피스 (설치된 경우)\n" +
                 "그림 → PDF: 자체 기능 (JPG는 화질 그대로, HEIC·WebP는 Windows 코덱 사용)\n\n" +
                 "라이선스: GPLv3 (WebView2 연결 예외 포함). 이름·아이콘은 제작자의 표장이며 파생작은 출처 표기를 유지해야 합니다 (NOTICE, TRADEMARK.md).\n" +
                 "공식 배포: " + Notice.ProjectUrl + "\n" +
                 "시작할 때 프로젝트 사이트의 notice.json 하나를 읽어 공지를 보여 줄 수 있습니다 (도움말 메뉴에서 끄기).\n\n" +
                 "폴더: " + BaseDir + "\n설정·백업: " + DataDir);
        }

        // ---------- 창 위치 ----------

        void SetupBounds()
        {
            var wa = Screen.PrimaryScreen.WorkingArea;
            if (SelftestDir != null)
            {
                // 자체 시험: 창의 오른쪽 아래 3픽셀만 화면 모서리에 걸치게 두어 사용자를 방해하지 않게 함
                ShowInTaskbar = false;
                TopMost = true;
                Bounds = new Rectangle(wa.Left - 1400 + 3, wa.Top - 900 + 3, 1400, 900);
                return;
            }
            int w = (int)(wa.Width * 0.85), h = (int)(wa.Height * 0.9);
            var b = new Rectangle(wa.Left + (wa.Width - w) / 2, wa.Top + (wa.Height - h) / 2, w, h);
            bool max = false;
            try
            {
                string p = Path.Combine(DataDir, "window.txt");
                if (File.Exists(p))
                {
                    var parts = File.ReadAllText(p).Split(',');
                    if (parts.Length >= 5)
                    {
                        var r = new Rectangle(int.Parse(parts[0]), int.Parse(parts[1]), int.Parse(parts[2]), int.Parse(parts[3]));
                        if (r.Width >= 400 && r.Height >= 300 && Screen.AllScreens.Any(s => s.WorkingArea.IntersectsWith(r))) b = r;
                        max = parts[4] == "1";
                    }
                }
            }
            catch { }
            Bounds = b;
            if (max) WindowState = FormWindowState.Maximized;
        }

        void SaveWindowState()
        {
            if (SelftestDir != null) return;
            try
            {
                var r = WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;
                Directory.CreateDirectory(DataDir);
                File.WriteAllText(Path.Combine(DataDir, "window.txt"),
                    string.Format("{0},{1},{2},{3},{4}", r.X, r.Y, r.Width, r.Height, WindowState == FormWindowState.Maximized ? 1 : 0));
            }
            catch { }
        }

        // ---------- 시작 ----------

        async void OnLoadAsync(object sender, EventArgs e)
        {
            try
            {
                SelftestLog("LOAD at +" + SinceStartMs + " ms");
                Directory.CreateDirectory(DataDir);
                if (envTask == null)
                {
                    var opts = new CoreWebView2EnvironmentOptions();
                    opts.Language = "ko-KR";
                    envTask = CoreWebView2Environment.CreateAsync(null, Path.Combine(DataDir, "WebView2"), opts);
                }
                env = await envTask;
                SelftestLog("ENV ready at +" + SinceStartMs + " ms");
                injectScript = File.ReadAllText(Path.Combine(BaseDir, "inject.js"), Encoding.UTF8);

                if (SelftestDir != null)
                {
                    Directory.CreateDirectory(SelftestDir);
                    var watchdog = new System.Windows.Forms.Timer();
                    watchdog.Interval = 480000;
                    watchdog.Tick += delegate { SelftestFail("timeout"); };
                    watchdog.Start();
                }
                if (primary)
                {
                    var t = new Thread(PipeLoop);
                    t.IsBackground = true;
                    t.Start();
                }
                // 프로젝트 공지는 미리 받아 둔다 (시작 화면이 열리면 바로 쓰도록)
                var noticeTask = Notice.Fetch(SelftestDir);
                SelftestLog("INIT net protocol=" + System.Net.ServicePointManager.SecurityProtocol);

                var files = new List<string>();
                foreach (var f in startFiles)
                {
                    if (File.Exists(f)) files.Add(f);
                    else MessageBox.Show(this, "파일을 찾을 수 없습니다:\n" + f, AppName, MessageBoxButtons.OK, MessageBoxIcon.Warning);
                }
                // 자체 시험: 첫 파일로 1차 시험, 둘째 파일은 두 번째 인스턴스를 거쳐 탭으로 들어오는지 본다
                if (SelftestDir != null && files.Count > 1) files = files.Take(1).ToList();
                // 그림 파일로 시작했으면(연결 프로그램 등) 빈 탭을 띄우고 PDF로 바꾸는 창을 연다
                var startImages = files.Where(ImagePdf.IsImageFile).ToList();
                var startDocs = files.Where(f => !ImagePdf.IsImageFile(f)).ToList();
                if (startDocs.Count == 0) await NewTab(null);
                else OpenPaths(startDocs);
                if (startImages.Count > 0) ToolImagesToPdf(startImages);
            }
            catch (Exception ex)
            {
                Program.Log("Init failed: " + ex);
                if (SelftestDir != null) SelftestLog("INIT FAILED " + ex);
                MessageBox.Show(this,
                    "뷰어를 시작하지 못했습니다.\n\n" + ex.Message + "\n\nWebView2 런타임(Microsoft Edge)이 설치되어 있어야 합니다.",
                    AppName, MessageBoxButtons.OK, MessageBoxIcon.Error);
                Program.ExitCode = 2;
                forceClose = true;
                Close();
            }
        }

        // 두 번째로 실행된 프로그램이 파일 경로를 보내오면 탭으로 연다
        void PipeLoop()
        {
            while (!pipeStop)
            {
                try
                {
                    using (var server = new NamedPipeServerStream(Program.PipeName, PipeDirection.In, 1, PipeTransmissionMode.Byte, PipeOptions.None))
                    {
                        server.WaitForConnection();
                        string text;
                        using (var ms = new MemoryStream())
                        {
                            server.CopyTo(ms);
                            text = Encoding.UTF8.GetString(ms.ToArray());
                        }
                        var files = text.Split(new[] { '\n' }, StringSplitOptions.RemoveEmptyEntries).Select(s => s.Trim()).Where(s => s.Length > 0).ToList();
                        BeginInvoke((Action)delegate
                        {
                            BringToFrontNow();
                            if (files.Count > 0) OpenPaths(files);
                        });
                    }
                }
                catch (Exception ex)
                {
                    if (!pipeStop) Program.Log("pipe: " + ex.Message);
                    Thread.Sleep(300);
                }
            }
        }

        void BringToFrontNow()
        {
            try
            {
                if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
                Activate();
                SetForegroundWindow(Handle);
            }
            catch { }
        }

        // ---------- 탭 관리 ----------

        public DocTab ActiveDoc
        {
            get { return (activeIndex >= 0 && activeIndex < docs.Count) ? docs[activeIndex] : null; }
        }

        public void SelectTab(DocTab doc)
        {
            int i = docs.IndexOf(doc);
            if (i < 0) return;
            activeIndex = i;
            foreach (var d in docs) d.Web.Visible = (d == doc);
            doc.Focus();
            UpdateTitle();
        }

        async Task<DocTab> NewTab(string path)
        {
            var doc = new DocTab(this);
            doc.Passive = SelftestDir != null && selftestPhase == 1;
            docs.Add(doc);
            content.Controls.Add(doc.Web);
            SelectTab(doc);
            await doc.InitAsync(env, injectScript, path);
            return doc;
        }

        public async void OpenPaths(List<string> paths)
        {
            // 그림 파일(끌어다 놓기, 두 번째 실행 등)은 열지 않고 PDF로 바꾸는 흐름으로 보낸다
            var images = paths.Where(p => !string.IsNullOrEmpty(p) && ImagePdf.IsImageFile(p) && File.Exists(p)).ToList();
            if (images.Count > 0)
            {
                paths = paths.Where(p => !images.Contains(p)).ToList();
                BeginInvoke((Action)delegate { ToolImagesToPdf(images); });
            }
            foreach (var p in paths)
            {
                if (string.IsNullOrEmpty(p)) continue;
                if (!File.Exists(p))
                {
                    MessageBox.Show(this, "파일을 찾을 수 없습니다:\n" + p, AppName, MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    continue;
                }
                // 이미 열려 있으면 그 탭으로
                var open = docs.FirstOrDefault(d => d.DocPath != null && string.Equals(d.DocPath, p, StringComparison.OrdinalIgnoreCase));
                if (open != null) { SelectTab(open); continue; }
                // 빈 탭(현재 탭 우선)이 있으면 거기에, 아니면 새 탭
                var active = ActiveDoc;
                var empty = (active != null && active.IsEmpty) ? active : docs.FirstOrDefault(d => d.IsEmpty);
                if (empty != null && empty.Core != null)
                {
                    SelectTab(empty);
                    empty.NavigateTo(p);
                }
                else
                {
                    await NewTab(p);
                }
            }
            UpdateTitle();
        }

        public void OpenDialog()
        {
            using (var dlg = new OpenFileDialog())
            {
                dlg.Title = "PDF 열기";
                dlg.Filter = "PDF 파일 (*.pdf)|*.pdf|모든 파일 (*.*)|*.*";
                dlg.Multiselect = true;
                var active = ActiveDoc;
                if (active != null && !string.IsNullOrEmpty(active.DocPath))
                {
                    try { dlg.InitialDirectory = Path.GetDirectoryName(active.DocPath); } catch { }
                }
                if (dlg.ShowDialog(this) == DialogResult.OK) OpenPaths(dlg.FileNames.ToList());
            }
        }

        public void CycleTab(int delta)
        {
            if (docs.Count < 2 || activeIndex < 0) return;
            SelectTab(docs[(activeIndex + delta + docs.Count) % docs.Count]);
        }

        // 탭 닫기: 저장 안 된 변경이 있으면 묻고, "예"면 저장이 끝난 뒤 닫는다
        public void CloseTab(DocTab doc)
        {
            if (doc == null || !docs.Contains(doc)) return;
            if (doc.Dirty && !doc.ForceClose)
            {
                SelectTab(doc);
                var r = MessageBox.Show(this, doc.DisplayName + "\n\n저장하지 않은 변경 사항이 있습니다. 저장할까요?", AppName,
                    MessageBoxButtons.YesNoCancel, MessageBoxIcon.Question);
                if (r == DialogResult.Cancel) { closingAll = false; return; }
                if (r == DialogResult.Yes)
                {
                    doc.CloseAfterSave = true;
                    doc.RequestSave();
                    return; // 저장이 끝나면 DocTab이 RemoveTab을 부른다
                }
            }
            RemoveTab(doc);
        }

        public void CancelClosing()
        {
            closingAll = false;
        }

        public void RemoveTab(DocTab doc)
        {
            int idx = docs.IndexOf(doc);
            if (idx < 0) return;
            docs.RemoveAt(idx);
            content.Controls.Remove(doc.Web);
            doc.Dispose();
            if (closingAll)
            {
                var next = docs.FirstOrDefault(d => d.Dirty);
                if (next == null) { forceClose = true; Close(); }
                else CloseTab(next);
                return;
            }
            if (docs.Count == 0) { forceClose = true; Close(); return; }
            int newIndex = activeIndex;
            if (idx < activeIndex) newIndex = activeIndex - 1;
            else if (idx == activeIndex) newIndex = Math.Min(idx, docs.Count - 1);
            SelectTab(docs[Math.Max(0, Math.Min(newIndex, docs.Count - 1))]);
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (!forceClose)
            {
                var dirtyTab = docs.FirstOrDefault(d => d.Dirty);
                if (dirtyTab != null)
                {
                    e.Cancel = true;
                    closingAll = true;
                    CloseTab(dirtyTab);
                    return;
                }
            }
            pipeStop = true;
            SaveWindowState();
            base.OnFormClosing(e);
        }

        public void ForceCloseWindow()
        {
            forceClose = true;
            Close();
        }

        // ---------- 제목 ----------

        public void UpdateTitle()
        {
            var doc = ActiveDoc;
            Text = doc == null ? AppName : doc.TabTitle + " - " + AppName;
            header.Invalidate();
        }

        // ---------- 메시지 상자 (자체 시험 중에는 기록만) ----------

        public void Info(string msg)
        {
            if (SelftestDir != null) { SelftestLog("INFO " + msg.Replace("\n", " / ")); return; }
            MessageBox.Show(this, msg, AppName, MessageBoxButtons.OK, MessageBoxIcon.Information);
        }

        public void Error(string msg)
        {
            Program.Log("error: " + msg.Replace("\n", " / "));
            if (SelftestDir != null) { SelftestLog("ERROR " + msg.Replace("\n", " / ")); return; }
            MessageBox.Show(this, msg, AppName, MessageBoxButtons.OK, MessageBoxIcon.Error);
        }

        bool Ask(string msg)
        {
            if (SelftestDir != null) { SelftestLog("ASK " + msg.Replace("\n", " / ")); return false; }
            return MessageBox.Show(this, msg, AppName, MessageBoxButtons.YesNo, MessageBoxIcon.Question) == DialogResult.Yes;
        }

        DocTab RequireDoc()
        {
            var doc = ActiveDoc;
            if (doc == null || string.IsNullOrEmpty(doc.DocPath) || doc.Core == null)
            {
                Info("먼저 PDF 문서를 열어 주세요.");
                return null;
            }
            return doc;
        }

        string AskSavePath(string basePath, string suffix, string ext, string filter, string title)
        {
            using (var dlg = new SaveFileDialog())
            {
                dlg.Title = title;
                dlg.Filter = filter;
                dlg.DefaultExt = ext.TrimStart('.');
                dlg.AddExtension = true;
                dlg.OverwritePrompt = true;
                dlg.FileName = Path.GetFileNameWithoutExtension(basePath) + suffix + ext;
                try { dlg.InitialDirectory = Path.GetDirectoryName(basePath); } catch { }
                return dlg.ShowDialog(this) == DialogResult.OK ? dlg.FileName : null;
            }
        }

        // 문서 옆에 "<이름>_<접미>" 폴더를 만든다 (안 되면 문서 폴더에)
        string MakeExportDir(string docPath, string suffix)
        {
            string name = Path.GetFileNameWithoutExtension(docPath) + suffix;
            string dir = Path.Combine(Path.GetDirectoryName(docPath), name);
            try { Directory.CreateDirectory(dir); return dir; }
            catch { }
            dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments), "PDF뷰어 내보내기", name);
            Directory.CreateDirectory(dir);
            return dir;
        }

        void ShowExportResult(int count, string folder, string what)
        {
            if (count < 0) { Info("취소했습니다."); return; }
            if (count == 0) { Info(what + " 없습니다."); return; }
            if (Ask(string.Format("{0} {1}개를 저장했습니다.\n{2}\n\n폴더를 열까요?", what, count, folder)))
            {
                try { Process.Start("explorer.exe", "\"" + folder + "\""); } catch { }
            }
        }

        // ---------- 긴 작업: 진행 창 ----------

        async Task<T> RunWithProgress<T>(string title, string message, bool cancellable, Func<CancellationToken, Task<T>> work)
        {
            if (SelftestDir != null) return await work(CancellationToken.None);
            var pf = new ProgressForm(title, message, cancellable);
            Task<T> task = null;
            pf.Shown += async delegate
            {
                try { task = work(pf.Cts.Token); await task; }
                catch { }
                pf.Finish();
            };
            pf.ShowDialog(this);
            if (task == null) throw new Exception("작업을 시작하지 못했습니다");
            return await task;
        }

        // 진행 창의 글을 작업 쪽에서 바꿀 수 있는 변형 ("3 / 20 그림.jpg" 같은 진행 표시용)
        async Task<T> RunWithProgressText<T>(string title, string message, bool cancellable, Func<CancellationToken, Action<string>, Task<T>> work)
        {
            if (SelftestDir != null) return await work(CancellationToken.None, delegate(string s) { });
            var pf = new ProgressForm(title, message, cancellable);
            Task<T> task = null;
            pf.Shown += async delegate
            {
                try { task = work(pf.Cts.Token, pf.SetMessage); await task; }
                catch { }
                pf.Finish();
            };
            pf.ShowDialog(this);
            if (task == null) throw new Exception("작업을 시작하지 못했습니다");
            return await task;
        }

        async Task RunWithProgressVoid(string title, string message, bool cancellable, Func<CancellationToken, Task> work)
        {
            await RunWithProgress<bool>(title, message, cancellable, async delegate(CancellationToken ct) { await work(ct); return true; });
        }

        // 뷰어(JS)가 하는 내보내기: 진행 메시지와 완료 신호를 메시지로 받는다
        async Task<int> RunJsExport(DocTab doc, string title, string message, string command)
        {
            var tcs = new TaskCompletionSource<int>();
            doc.ExportTcs = tcs;
            if (SelftestDir != null)
            {
                doc.PostCommand(command);
                int n = await WithTimeout(tcs.Task, 180000);
                doc.ExportTcs = null;
                return n;
            }
            var pf = new ProgressForm(title, message, true);
            doc.ExportProgress = pf;
            pf.Cts.Token.Register(delegate { try { doc.PostCommand("cancel"); } catch { } });
            pf.Shown += delegate { doc.PostCommand(command); };
            var ignored = tcs.Task.ContinueWith(delegate(Task<int> t) { pf.Finish(); });
            pf.ShowDialog(this);
            doc.ExportProgress = null;
            doc.ExportTcs = null;
            if (!tcs.Task.IsCompleted) return -1; // 취소
            return await tcs.Task;
        }

        public static async Task<T> WithTimeout<T>(Task<T> task, int ms)
        {
            var done = await Task.WhenAny(task, Task.Delay(ms));
            if (done != task) throw new TimeoutException("시간 초과 (" + (ms / 1000) + "초)");
            return await task;
        }

        // ---------- 도구 ----------

        async void ToolRotate()
        {
            var doc = RequireDoc();
            if (doc == null) return;
            string info;
            try { info = await doc.GetPageInfoAsync(); }
            catch (Exception ex) { Error(ex.Message); return; }
            var parts = info.Split('|');
            if (parts.Length < 3) { Error("문서 정보를 읽지 못했습니다"); return; }
            int page = int.Parse(parts[0]), count = int.Parse(parts[1]);
            if (parts[2] == "1")
            {
                Info("페이지 삭제·순서 변경이 아직 저장되지 않았습니다.\n먼저 Ctrl+S 로 저장한 뒤 회전해 주세요.");
                return;
            }
            List<int> pages;
            int delta;
            using (var dlg = new RotateDialog(page, count))
            {
                if (dlg.ShowDialog(this) != DialogResult.OK) return;
                pages = dlg.Pages;
                delta = dlg.Delta;
            }
            doc.Rotate(pages, delta);
        }

        // 서명·주석 박아 넣기: 고른 종류의 주석을 쪽 내용으로 옮겨 저장한다 (문서에 이미 들어 있던 것까지).
        // 박아 넣은 것은 쪽의 일부가 되어 다른 프로그램에서 주석처럼 따로 집어 옮기거나 복사·삭제할 수 없다.
        async void ToolFlatten()
        {
            var doc = RequireDoc();
            if (doc == null) return;
            string info;
            try { info = await doc.GetPageInfoAsync(); }
            catch (Exception ex) { Error(ex.Message); return; }
            var parts = info.Split('|');
            if (parts.Length >= 3 && parts[2] == "1")
            {
                Info("페이지 삭제·순서 변경이 아직 저장되지 않았습니다.\n먼저 Ctrl+S 로 저장한 뒤 다시 해 주세요.");
                return;
            }
            string kind;
            using (var dlg = new FlattenDialog(Flatten.Kind))
            {
                if (dlg.ShowDialog(this) != DialogResult.OK) return;
                kind = dlg.Kind;
            }
            Flatten.Kind = kind;
            FlattenOutcome r;
            try { r = await doc.FlattenAsync(kind); }
            catch (Exception ex) { Error("박아 넣지 못했습니다.\n\n" + ex.Message); return; }
            ShowFlattenOutcome(r);
        }

        void ShowFlattenOutcome(FlattenOutcome r)
        {
            SelftestLog("FLATTEN outcome " + r.Summary());
            if (!string.IsNullOrEmpty(r.Error)) { Error("박아 넣지 못했습니다.\n\n" + r.Error); return; }
            var sb = new StringBuilder();
            if (r.Done > 0) sb.Append(r.Done + "개를 문서에 박아 넣고 저장했습니다.");
            else if (r.Blocked > 0) sb.Append("박아 넣지 않았습니다.");
            else if (r.Skipped == 0 && r.Failed == 0) sb.Append("박아 넣을 것이 없습니다.");
            else sb.Append("박아 넣은 것이 없습니다.");
            string why = r.ReasonLines();
            if (why.Length > 0) sb.Append("\n\n다음은 박아 넣지 않고 주석으로 그대로 두었습니다.\n" + why);
            Info(sb.ToString());
        }

        // 평소 저장에서 새로 넣은 서명·그림 가운데 박아 넣지 못한 것이 있을 때 (문서마다 한 번만 창으로 알리고, 그 뒤로는 화면 아래 알림만)
        public void OnFlattenNote(DocTab doc, string arg)
        {
            FlattenOutcome r = FlattenOutcome.Parse(arg);
            SelftestLog("FLATTEN note " + r.Summary());
            string why = r.ReasonLines();
            if (why.Length == 0) return;
            string key = (doc.DocPath ?? "") + "|" + why;
            if (doc.FlattenNoteShown == key) return;
            doc.FlattenNoteShown = key;
            Info("저장은 했지만, 새로 넣은 서명·그림 가운데 박아 넣지 못해 주석으로 남은 것이 있습니다.\n" + why +
                 "\n\n주석으로 남은 것은 다른 프로그램에서 따로 집어 옮기거나 복사할 수 있습니다.");
        }

        async void ToolCompress()
        {
            var doc = RequireDoc();
            if (doc == null) return;
            string gs = Tools.FindGs();
            if (gs == null) { Error("용량 줄이기에는 Ghostscript가 필요합니다.\n\n" + Tools.GsHelp); return; }
            if (doc.Dirty) { Info("저장하지 않은 변경이 있습니다. 먼저 Ctrl+S 로 저장해 주세요."); return; }
            string preset;
            bool overwrite;
            using (var dlg = new CompressDialog())
            {
                if (dlg.ShowDialog(this) != DialogResult.OK) return;
                preset = dlg.Preset;
                overwrite = dlg.Overwrite;
            }
            string outPath = overwrite ? doc.DocPath : AskSavePath(doc.DocPath, "_압축", ".pdf", "PDF 파일 (*.pdf)|*.pdf", "줄인 파일 저장");
            if (outPath == null) return;
            long before = new FileInfo(doc.DocPath).Length;
            string tmp = null;
            try
            {
                string src = doc.DocPath;
                tmp = await RunWithProgress("용량 줄이기", "Ghostscript로 다시 쓰는 중…", true,
                    ct => Tools.GsCompressAsync(gs, src, preset, ct));
                if (overwrite) Util.WriteWithBackup(outPath, File.ReadAllBytes(tmp));
                else File.Copy(tmp, outPath, true);
            }
            catch (OperationCanceledException) { return; }
            catch (Exception ex) { Error("용량 줄이기 실패:\n" + ex.Message); return; }
            finally { if (tmp != null) { try { File.Delete(tmp); } catch { } } }
            long after = new FileInfo(outPath).Length;
            Info(string.Format("{0} → {1} ({2})\n{3}", Tools.FmtSize(before), Tools.FmtSize(after),
                after < before ? string.Format("{0}% 감소", (int)Math.Round(100.0 * (before - after) / before)) : "줄어들지 않음", outPath));
            if (overwrite) doc.NavigateTo(outPath);
            else OpenPaths(new List<string> { outPath });
        }

        async void ToolUnlock()
        {
            var doc = RequireDoc();
            if (doc == null) return;
            string gs = Tools.FindGs();
            if (gs == null) { Error("잠금 해제에는 Ghostscript가 필요합니다.\n\n" + Tools.GsHelp); return; }
            string password;
            using (var dlg = new PasswordDialog())
            {
                if (dlg.ShowDialog(this) != DialogResult.OK) return;
                password = dlg.Password;
            }
            string outPath = AskSavePath(doc.DocPath, "_잠금해제", ".pdf", "PDF 파일 (*.pdf)|*.pdf", "잠금 해제한 파일 저장");
            if (outPath == null) return;
            string tmp = null;
            try
            {
                string src = doc.DocPath;
                tmp = await RunWithProgress("잠금 해제", "Ghostscript로 다시 쓰는 중…", true,
                    ct => Tools.GsUnlockAsync(gs, src, password, ct));
                File.Copy(tmp, outPath, true);
            }
            catch (OperationCanceledException) { return; }
            catch (Exception ex) { Error("잠금 해제 실패:\n" + ex.Message); return; }
            finally { if (tmp != null) { try { File.Delete(tmp); } catch { } } }
            Info("잠금을 해제한 파일을 저장했습니다.\n" + outPath);
            OpenPaths(new List<string> { outPath });
        }

        async void ToolExtractImages()
        {
            var doc = RequireDoc();
            if (doc == null) return;
            string dir;
            try { dir = MakeExportDir(doc.DocPath, "_추출이미지"); }
            catch (Exception ex) { Error(ex.Message); return; }
            doc.ExportDir = dir;
            int n;
            try { n = await RunJsExport(doc, "이미지 추출", "문서 안의 그림을 찾는 중…", "extract"); }
            catch (Exception ex) { Error("이미지 추출 실패:\n" + ex.Message); return; }
            ShowExportResult(n, dir, "추출한 이미지");
        }

        async void ToolPagesToImages()
        {
            var doc = RequireDoc();
            if (doc == null) return;
            string info;
            try { info = await doc.GetPageInfoAsync(); }
            catch (Exception ex) { Error(ex.Message); return; }
            var parts = info.Split('|');
            int page = int.Parse(parts[0]), count = int.Parse(parts[1]);
            string json;
            using (var dlg = new PagesToImagesDialog(page, count))
            {
                if (dlg.ShowDialog(this) != DialogResult.OK) return;
                json = dlg.ToJson();
            }
            string dir;
            try { dir = MakeExportDir(doc.DocPath, "_페이지이미지"); }
            catch (Exception ex) { Error(ex.Message); return; }
            doc.ExportDir = dir;
            int n;
            try { n = await RunJsExport(doc, "PDF → 이미지", "페이지를 그리는 중…", "pages2img|" + json); }
            catch (Exception ex) { Error("변환 실패:\n" + ex.Message); return; }
            ShowExportResult(n, dir, "페이지 이미지");
        }

        async void ToolExtractText()
        {
            var doc = RequireDoc();
            if (doc == null) return;
            string outPath = AskSavePath(doc.DocPath, "", ".txt", "텍스트 파일 (*.txt)|*.txt", "텍스트 저장");
            if (outPath == null) return;
            doc.ExportTextPath = outPath;
            int n;
            try { n = await RunJsExport(doc, "PDF → 텍스트", "글자를 뽑는 중…", "text"); }
            catch (Exception ex) { Error("텍스트 추출 실패:\n" + ex.Message); return; }
            if (n < 0) return;
            if (Ask(n + "쪽의 글자를 저장했습니다.\n" + outPath + "\n\n열어 볼까요?"))
            {
                try { var psi = new ProcessStartInfo(outPath); psi.UseShellExecute = true; Process.Start(psi); } catch { }
            }
        }

        async void ToolPdfToWord()
        {
            var doc = RequireDoc();
            if (doc == null) return;
            if (!Office.IsAvailable("Word.Application")) { Error("Microsoft Word가 설치되어 있어야 합니다."); return; }
            string outPath = AskSavePath(doc.DocPath, "", ".docx", "Word 문서 (*.docx)|*.docx", "Word 문서로 저장");
            if (outPath == null) return;
            try
            {
                string src = doc.DocPath;
                await RunWithProgressVoid("PDF → Word", "Word가 변환하는 중… (문서가 길면 몇 분 걸릴 수 있습니다)", false,
                    ct => Tools.PdfToWordAsync(src, outPath));
            }
            catch (Exception ex) { Error("변환 실패:\n" + ex.Message); return; }
            if (Ask("Word 문서로 저장했습니다.\n" + outPath + "\n\nWord로 열까요?"))
            {
                try { var psi = new ProcessStartInfo(outPath); psi.UseShellExecute = true; Process.Start(psi); } catch { }
            }
        }

        public async void ToolOfficeToPdf()
        {
            List<string> files;
            using (var dlg = new OpenFileDialog())
            {
                dlg.Title = "PDF로 바꿀 문서 선택";
                dlg.Filter = "오피스·한글 문서|*.doc;*.docx;*.docm;*.rtf;*.odt;*.txt;*.xls;*.xlsx;*.xlsm;*.csv;*.ods;*.ppt;*.pptx;*.pptm;*.odp;*.hwp;*.hwpx|모든 파일 (*.*)|*.*";
                dlg.Multiselect = true;
                if (dlg.ShowDialog(this) != DialogResult.OK) return;
                files = dlg.FileNames.ToList();
            }
            var results = new List<string>();
            foreach (var src in files)
            {
                string app = Office.AppFor(src);
                if (app == null) { Error("지원하지 않는 형식입니다:\n" + src); continue; }
                if (!Office.IsAvailable(Office.ProgIdFor(src))) { Error(app + " 이(가) 설치되어 있어야 합니다:\n" + src); continue; }
                string pdf = Path.ChangeExtension(src, ".pdf");
                if (File.Exists(pdf))
                {
                    var r = MessageBox.Show(this, pdf + "\n\n이미 있습니다. 덮어쓸까요?", AppName, MessageBoxButtons.YesNoCancel, MessageBoxIcon.Question);
                    if (r == DialogResult.Cancel) break;
                    if (r == DialogResult.No) continue;
                }
                try
                {
                    string s = src, p = pdf;
                    await RunWithProgressVoid("PDF로 변환", Path.GetFileName(src) + "\n" + app + " 이(가) 변환하는 중…", false,
                        ct => Tools.ConvertToPdfAsync(s, p));
                    results.Add(pdf);
                }
                catch (Exception ex) { Error("변환 실패:\n" + src + "\n\n" + ex.Message); }
            }
            if (results.Count > 0) OpenPaths(results);
        }

        // 그림 파일(들)을 PDF로. files가 null이면 고르는 창을 띄운다 (끌어다 놓기·명령줄에서는 경로가 넘어온다).
        public async void ToolImagesToPdf(List<string> files)
        {
            if (files == null)
            {
                using (var dlg = new OpenFileDialog())
                {
                    dlg.Title = "PDF로 만들 그림 선택";
                    dlg.Filter = ImagePdf.DialogFilter;
                    dlg.Multiselect = true;
                    if (dlg.ShowDialog(this) != DialogResult.OK) return;
                    files = dlg.FileNames.ToList();
                }
            }
            PageFit fit;
            var jobs = new List<ImageJob>();
            try
            {
                files = ImagePdf.SortNatural(files.Where(File.Exists).Distinct(StringComparer.OrdinalIgnoreCase));
                if (files.Count == 0) return;

                bool merge;
                if (SelftestDir != null)
                {
                    // 자체 시험: 창을 띄우지 않고 정해진 선택으로 (설정도 건드리지 않는다)
                    fit = PageFit.Image;
                    merge = true;
                }
                else
                {
                    using (var dlg = new ImagesToPdfDialog(files))
                    {
                        if (dlg.ShowDialog(this) != DialogResult.OK) return;
                        fit = dlg.Fit;
                        merge = dlg.Merge;
                    }
                    ImagePdf.FitSetting = fit;
                    if (files.Count > 1) ImagePdf.MergeSetting = merge;
                }

                if (merge || files.Count == 1)
                {
                    string suffix = files.Count > 1 ? " 외 " + (files.Count - 1) + "장" : "";
                    string outPath = SelftestDir != null
                        ? Path.Combine(Path.GetDirectoryName(files[0]), "flow " + ImagePdf.MergedName(files))
                        : AskSavePath(files[0], suffix, ".pdf", "PDF 파일 (*.pdf)|*.pdf", "PDF로 저장");
                    if (outPath == null) return;
                    jobs.Add(new ImageJob(files, outPath));
                }
                else
                {
                    // 그림마다 하나씩: 그림 옆에 같은 이름으로 (이미 있으면 "이름 (2).pdf")
                    var taken = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                    foreach (var f in files) jobs.Add(new ImageJob(new[] { f }, ImagePdf.UniquePath(Path.ChangeExtension(f, ".pdf"), taken)));
                }
            }
            catch (Exception ex) { Error("그림을 PDF로 바꿀 준비를 하지 못했습니다:\n" + ex.Message); return; }

            ImageBatchResult res;
            try
            {
                res = await RunWithProgressText("그림 → PDF", "그림을 읽는 중…", true,
                    (ct, report) => ImagePdf.RunJobsAsync(jobs, fit, ct, report));
            }
            catch (OperationCanceledException) { return; }
            catch (Exception ex) { Error("PDF로 만들지 못했습니다:\n" + ex.Message); return; }

            if (res.Created.Count == 0)
            {
                Error("PDF로 만들지 못했습니다.\n\n" + FailList(res.Failed));
                return;
            }
            if (res.Failed.Count > 0) Info("다음 그림은 읽지 못해 빠졌습니다.\n\n" + FailList(res.Failed));
            if (res.Created.Count == 1) ShowCreatedPdf(res.Created[0]);
            else Info(string.Format("PDF {0}개를 그림 옆에 만들었습니다.", res.Created.Count));
        }

        static string FailList(List<string> failed)
        {
            var lines = failed.Take(8).ToList();
            if (failed.Count > lines.Count) lines.Add("… 외 " + (failed.Count - lines.Count) + "개");
            return string.Join("\n", lines);
        }

        // 방금 만든(또는 덮어쓴) PDF를 보여 준다: 이미 열려 있던 파일이면 그 탭을 다시 불러온다
        void ShowCreatedPdf(string path)
        {
            var open = docs.FirstOrDefault(d => d.DocPath != null && string.Equals(d.DocPath, path, StringComparison.OrdinalIgnoreCase));
            if (open != null && open.Core != null)
            {
                SelectTab(open);
                open.NavigateTo(path);
            }
            else OpenPaths(new List<string> { path });
        }

        // ---------- 자체 시험 ----------

        public void SelftestLog(string line)
        {
            if (SelftestDir == null) return;
            try
            {
                File.AppendAllText(Path.Combine(SelftestDir, "log.txt"),
                    DateTime.Now.ToString("HH:mm:ss.fff") + " " + line + Environment.NewLine, Encoding.UTF8);
            }
            catch { }
        }

        public void SelftestFail(string why)
        {
            SelftestLog("FAIL " + why);
            Program.ExitCode = 4;
            ForceCloseWindow();
        }

        public void SelftestFinish(bool ok)
        {
            if (ok && selftestPhase == 0 && startFiles.Count >= 2)
            {
                // 2차: 두 번째 인스턴스를 띄워 둘째 파일을 넘긴다 → 파이프를 거쳐 이 창의 새 탭으로 와야 한다
                selftestPhase = 1;
                SelftestLog("PHASE2 launching second instance for " + startFiles[1]);
                try
                {
                    var psi = new ProcessStartInfo(Application.ExecutablePath, "--selftest-client \"" + startFiles[1] + "\"");
                    psi.UseShellExecute = false;
                    Process.Start(psi);
                }
                catch (Exception ex) { SelftestFail("second instance: " + ex.Message); }
                return;
            }
            SelftestLog(ok ? "DONE OK" : "DONE FAIL");
            Program.ExitCode = ok ? 0 : 3;
            ForceCloseWindow();
        }

        [DllImport("user32.dll")]
        static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags);

        void CaptureWindow(string name)
        {
            try
            {
                using (var bmp = new Bitmap(ClientSize.Width, ClientSize.Height))
                {
                    DrawToBitmap(bmp, new Rectangle(0, 0, bmp.Width, bmp.Height));
                    bmp.Save(Path.Combine(SelftestDir, name), System.Drawing.Imaging.ImageFormat.Png);
                }
                SelftestLog("CAPTURED " + name);
                // 제목 표시줄까지 포함한 창 전체 (DWM 색이 보이는지 확인용)
                using (var bmp = new Bitmap(Bounds.Width, Bounds.Height))
                {
                    using (var g = Graphics.FromImage(bmp))
                    {
                        IntPtr hdc = g.GetHdc();
                        PrintWindow(Handle, hdc, 2);
                        g.ReleaseHdc(hdc);
                    }
                    bmp.Save(Path.Combine(SelftestDir, "frame_" + name), System.Drawing.Imaging.ImageFormat.Png);
                }
            }
            catch (Exception ex) { SelftestLog("capture failed: " + ex.Message); }
        }

        bool passiveFlowStarted;

        public async void OnPassiveTabReady(DocTab doc)
        {
            // 2차 시험 흐름은 한 번만 (시험 중에 더 여는 탭들도 "준비됨"을 보내오므로)
            if (passiveFlowStarted) return;
            passiveFlowStarted = true;
            try
            {
                await Task.Delay(1500);
                SelftestLog("DPI window=" + Dpi + " DeviceDpi=" + DeviceDpi + " headerHeight=" + header.Height + " bounds=" + Bounds + " cache304=" + DocTab.NotModifiedCount);
                SelftestLog("TABS " + docs.Count + " : " + string.Join(" | ", docs.Select(d => d.TabTitle)) +
                    " active=" + (ActiveDoc != null ? ActiveDoc.TabTitle : "") + " title=" + Text);
                CaptureWindow("03_window.png");
                await doc.CaptureShotPublic("04_tab2.png");
                // 빈 탭(시작 화면)도 하나 열어 찍어 본다
                var empty = await NewTab(null);
                empty.ReadyTcs = new TaskCompletionSource<bool>();
                await WithTimeout(empty.ReadyTcs.Task, 20000);
                await Task.Delay(1000);
                await empty.CaptureShotPublic("05_start.png");
                CaptureWindow("06_window_start.png");
                SelectTab(doc);
                RemoveTab(empty);
                bool ok = await SelftestTools(doc);
                SelftestLog(ok ? "DONE OK" : "DONE FAIL");
                Program.ExitCode = ok ? 0 : 5;
                ForceCloseWindow();
            }
            catch (Exception ex) { SelftestFail("phase2: " + ex); }
        }

        // 3차: 도구들을 둘째 탭(시험용 사본)에 차례로 돌려 본다
        async Task<bool> SelftestTools(DocTab doc)
        {
            bool ok = true;
            string dir = SelftestDir;
            // 결과폴더에 only-edit.txt 가 있으면 글자 고치기 시험(extra-edit)만 한다 (고치기 기능을 손볼 때 빨리 돌려 보려고)
            if (File.Exists(Path.Combine(dir, "only-edit.txt")))
            {
                bool only = await SelftestEditExtra();
                if (File.Exists(Path.Combine(dir, "only-edit-ui.txt")) && !await SelftestEditTool(doc.DocPath, dir)) only = false;
                SelftestLog("TOOLS " + (only ? "OK" : "FAIL") + " (edit only)");
                return only;
            }
            // only-ink.txt 가 있으면 그리기 시험만 한다
            if (File.Exists(Path.Combine(dir, "only-ink.txt")))
            {
                bool only = await SelftestInkTool(doc.DocPath, dir);
                SelftestLog("TOOLS " + (only ? "OK" : "FAIL") + " (ink only)");
                return only;
            }
            try
            {
                // 회전 저장 → 다시 불러옴 → 1쪽 rotate 확인
                doc.ReadyTcs = new TaskCompletionSource<bool>();
                doc.Rotate(new List<int> { 1 }, 90);
                await WithTimeout(doc.ReadyTcs.Task, 30000);
                await Task.Delay(800);
                string rot = await doc.EvalTestAsync("window.PDFViewerApplication.pdfDocument.getPage(1).then(function(p){chrome.webview.postMessage('testresult|rotate:'+p.rotate+';count='+window.PDFViewerApplication.pagesCount);});");
                SelftestLog("TOOL rotate → " + rot + " bytes=" + new FileInfo(doc.DocPath).Length);
                if (rot.IndexOf("rotate:90", StringComparison.Ordinal) < 0) ok = false;
            }
            catch (Exception ex) { SelftestLog("TOOL rotate FAILED " + ex.Message); ok = false; }

            string gs = Tools.FindGs();
            if (gs == null) SelftestLog("TOOL gs not found (PDF24/Ghostscript 없음) - compress/unlock skipped");
            else
            {
                try
                {
                    long before = new FileInfo(doc.DocPath).Length;
                    string tmp = await Tools.GsCompressAsync(gs, doc.DocPath, "/ebook", CancellationToken.None);
                    long after = new FileInfo(tmp).Length;
                    File.Copy(tmp, Path.Combine(dir, "compressed.pdf"), true);
                    File.Delete(tmp);
                    SelftestLog("TOOL compress " + before + " → " + after);
                    if (after <= 0) ok = false;
                }
                catch (Exception ex) { SelftestLog("TOOL compress FAILED " + ex.Message); ok = false; }
                try
                {
                    string enc = await Tools.GsEncryptAsync(gs, doc.DocPath, "u1", "o1", CancellationToken.None);
                    string dec = await Tools.GsUnlockAsync(gs, enc, "u1", CancellationToken.None);
                    SelftestLog("TOOL unlock enc=" + new FileInfo(enc).Length + " dec=" + new FileInfo(dec).Length);
                    string wrongMsg = "";
                    try { string bad = await Tools.GsUnlockAsync(gs, enc, "nope", CancellationToken.None); File.Delete(bad); wrongMsg = "NO ERROR (unexpected)"; ok = false; }
                    catch (Exception ex2) { wrongMsg = "rejected as expected: " + Util.Truncate(ex2.Message.Replace("\n", " "), 120); }
                    SelftestLog("TOOL unlock wrong password → " + wrongMsg);
                    File.Delete(enc); File.Delete(dec);
                }
                catch (Exception ex) { SelftestLog("TOOL unlock FAILED " + ex.Message); ok = false; }
            }

            try
            {
                doc.ExportTextPath = Path.Combine(dir, "text.txt");
                int n = await RunJsExport(doc, null, null, "text");
                long len = new FileInfo(doc.ExportTextPath).Length;
                SelftestLog("TOOL text pages=" + n + " bytes=" + len);
                if (len < 50) ok = false;
            }
            catch (Exception ex) { SelftestLog("TOOL text FAILED " + ex.Message); ok = false; }

            try
            {
                doc.ExportDir = Path.Combine(dir, "images");
                int n = await RunJsExport(doc, null, null, "extract");
                SelftestLog("TOOL images count=" + n + " files=" + (Directory.Exists(doc.ExportDir) ? Directory.GetFiles(doc.ExportDir).Length : 0));
            }
            catch (Exception ex) { SelftestLog("TOOL images FAILED " + ex.Message); ok = false; }

            try
            {
                doc.ExportDir = Path.Combine(dir, "pages");
                int n = await RunJsExport(doc, null, null, "pages2img|{\"format\":\"png\",\"dpi\":100,\"pages\":[1,2]}");
                SelftestLog("TOOL pages2img count=" + n + " files=" + string.Join(",", Directory.GetFiles(doc.ExportDir).Select(Path.GetFileName)));
                if (n != 2) ok = false;
            }
            catch (Exception ex) { SelftestLog("TOOL pages2img FAILED " + ex.Message); ok = false; }

            if (!Office.IsAvailable("Word.Application")) SelftestLog("TOOL word not installed - skipped");
            else
            {
                string docx = Path.Combine(dir, "converted.docx");
                try
                {
                    var sw = Stopwatch.StartNew();
                    await Tools.PdfToWordAsync(doc.DocPath, docx);
                    SelftestLog("TOOL pdf→word bytes=" + new FileInfo(docx).Length + " " + sw.ElapsedMilliseconds + "ms");
                }
                catch (Exception ex) { SelftestLog("TOOL pdf→word FAILED " + ex.Message); ok = false; }
                try
                {
                    var sw = Stopwatch.StartNew();
                    string back = Path.Combine(dir, "converted_back.pdf");
                    await Tools.ConvertToPdfAsync(docx, back);
                    SelftestLog("TOOL word→pdf bytes=" + new FileInfo(back).Length + " " + sw.ElapsedMilliseconds + "ms");
                }
                catch (Exception ex) { SelftestLog("TOOL word→pdf FAILED " + ex.Message); ok = false; }
            }

            // 대화상자의 선택 단추 묶음: 쪽 범위를 바꿔도 방향·형식 선택이 풀리지 않아야 한다
            try
            {
                using (var d = new RotateDialog(1, 5))
                {
                    d.TestChooseAllPages();
                    SelftestLog("DIALOG rotate all-pages → delta=" + d.Delta + " pages=" + d.Pages.Count);
                    if (d.Delta != 90 || d.Pages.Count != 5) ok = false;
                }
                using (var d = new PagesToImagesDialog(1, 5))
                {
                    d.TestChooseJpgThenAllPages();
                    string j = d.ToJson();
                    SelftestLog("DIALOG pages2img jpg+all → " + j);
                    if (j.IndexOf("\"jpeg\"", StringComparison.Ordinal) < 0 || j.IndexOf("[1,2,3,4,5]", StringComparison.Ordinal) < 0) ok = false;
                }
                using (var d = new ImagesToPdfDialog(new List<string> { "a.png", "b.png" }))
                {
                    d.TestChoose(true, false);
                    SelftestLog("DIALOG img2pdf a4+each → fit=" + d.Fit + " merge=" + d.Merge);
                    if (d.Fit != PageFit.A4 || d.Merge) ok = false;
                }
                // 대화상자 모습을 그림으로 남긴다 (화면 배율에 따른 배치를 눈으로 확인하는 용도)
                using (var d = new RotateDialog(2, 12)) SelftestCaptureDialog(d, "dlg_rotate.png");
                using (var d = new PagesToImagesDialog(2, 12)) SelftestCaptureDialog(d, "dlg_pages2img.png");
                using (var d = new CompressDialog()) SelftestCaptureDialog(d, "dlg_compress.png");
                using (var d = new ImagesToPdfDialog(new List<string> { @"C:\그림\영수증 1.jpg", @"C:\그림\영수증 2.jpg", @"C:\그림\스캔 3.png", @"C:\그림\4.png" }))
                    SelftestCaptureDialog(d, "dlg_img2pdf.png");
                using (var d = new ImagesToPdfDialog(new List<string> { @"C:\그림\그래프.png" })) SelftestCaptureDialog(d, "dlg_img2pdf_single.png");
                using (var d = new ProgressForm("PDF로 변환", "3 / 20   영수증 3.jpg", true)) SelftestCaptureDialog(d, "dlg_progress.png");
                using (var d = new FlattenDialog("sign"))
                {
                    d.TestChoose("draw");
                    SelftestLog("DIALOG flatten draw → " + d.Kind);
                    if (d.Kind != "draw") ok = false;
                }
                using (var d = new FlattenDialog("sign")) SelftestCaptureDialog(d, "dlg_flatten.png");
                SelftestCaptureMenu(BuildToolsMenu(), "menu_tools.png");
                SelftestCaptureMenu(BuildHelpMenu(), "menu_help.png");
            }
            catch (Exception ex) { SelftestLog("DIALOG check FAILED " + ex.Message); ok = false; }

            if (!await SelftestFlatten(doc)) ok = false;
            if (!await SelftestImagesToPdf(doc)) ok = false;

            SelftestLog("TOOLS " + (ok ? "OK" : "FAIL"));
            return ok;
        }

        // 대화상자를 화면 밖에서 투명하게 잠깐 띄워(포커스를 뺏지 않음) 그림으로 남긴다
        void SelftestCaptureDialog(Form dlg, string name)
        {
            try
            {
                var db = dlg as DialogBase;
                if (db != null) db.NoActivate = true;
                var pf = dlg as ProgressForm;
                if (pf != null) pf.NoActivate = true;
                dlg.StartPosition = FormStartPosition.Manual;
                dlg.Location = new Point(-6000, -6000);
                dlg.Opacity = 0;
                dlg.ShowInTaskbar = false;
                dlg.Show();
                using (var bmp = new Bitmap(dlg.Width, dlg.Height))
                {
                    dlg.DrawToBitmap(bmp, new Rectangle(0, 0, bmp.Width, bmp.Height));
                    bmp.Save(Path.Combine(SelftestDir, name), System.Drawing.Imaging.ImageFormat.Png);
                }
                dlg.Hide();
                SelftestLog("CAPTURED " + name + " size=" + dlg.Width + "x" + dlg.Height);
            }
            catch (Exception ex) { SelftestLog("dialog capture failed: " + name + " " + ex.Message); }
        }

        // 메뉴를 화면 밖에 잠깐 펼쳐 그림으로 남긴다 (체크 표시·글자 배치 확인용)
        void SelftestCaptureMenu(ContextMenuStrip menu, string name)
        {
            try
            {
                using (menu)
                {
                    menu.Show(new Point(-6000, -6000));
                    using (var bmp = new Bitmap(menu.Width, menu.Height))
                    {
                        menu.DrawToBitmap(bmp, new Rectangle(0, 0, bmp.Width, bmp.Height));
                        bmp.Save(Path.Combine(SelftestDir, name), System.Drawing.Imaging.ImageFormat.Png);
                    }
                    SelftestLog("CAPTURED " + name + " size=" + menu.Width + "x" + menu.Height);
                    menu.Close();
                }
            }
            catch (Exception ex) { SelftestLog("menu capture failed: " + name + " " + ex.Message); }
        }

        // ---------- 자체 시험: 서명·주석 박아 넣기 ----------

        // 1쪽에 서명(빨간 사각 윤곽 100×40)과 그림(파란 사각형, 두 배로 키워 놓음)을 "방금 넣은 것"으로 심는다.
        // 뷰어의 편집기를 거치지 않고 PDF.js의 저장 처리가 받는 형식 그대로 넣으므로, 저장하면 진짜 서명·그림과 같은 길로 파일에 들어간다.
        const string FlattenSeedJs = @"
(async function () {
  try {
    var st = window.PDFViewerApplication.pdfDocument.annotationStorage;
    var T = globalThis.pdfjsLib.AnnotationEditorType;
    var dy = window.__pkSeedShift || 0;   // 같은 문서에 두 번째로 심을 때는 아래로 옮겨서
    var x = 100, y = 500 - dy, w = 100, h = 40, N = NaN;
    st.setValue('pdfjs_internal_editor_9001', {
      annotationType: T.SIGNATURE, isSignature: true, areContours: true, color: [255, 0, 0], thickness: 0,
      pageIndex: 0, rect: [x, y, x + w, y + h], rotation: 0, structTreeParentId: null,
      lines: [[N, N, N, N, x, y, N, N, N, N, x + w, y, N, N, N, N, x + w, y + h, N, N, N, N, x, y + h]],
      accessibilityData: { type: 'Figure', alt: 'test signature' }
    });
    var c = new OffscreenCanvas(60, 30), g = c.getContext('2d');
    g.fillStyle = '#0000ff'; g.fillRect(0, 0, 60, 30);
    st.setValue('pdfjs_internal_editor_9002', {
      annotationType: T.STAMP, bitmapId: 'image_test_9002', bitmap: c.transferToImageBitmap(), pageIndex: 0,
      rect: [300, 500 - dy, 420, 560 - dy], rotation: 0, isSvg: false, structTreeParentId: null
    });
    chrome.webview.postMessage('testresult|seeded=' + st.size);
  } catch (e) { chrome.webview.postMessage('testresult|error:' + e); }
})();";

        // 주석으로 저장돼 있는 서명(빨간 사각형)을 100pt 아래로 옮긴 "편집"을 심는다 (뷰어에서 기존 서명을 끌어 옮긴 것과 같은 형식)
        const string FlattenMoveJs = @"
(async function () {
  try {
    var doc = window.PDFViewerApplication.pdfDocument, st = doc.annotationStorage;
    var T = globalThis.pdfjsLib.AnnotationEditorType;
    var page = await doc.getPage(1), anns = await page.getAnnotations(), target = null;
    anns.forEach(function (a) { if (a.subtype === 'Stamp' && Math.abs(a.rect[0] - 100) < 1) target = a; });
    if (!target) throw new Error('the saved signature annotation was not found');
    st.setValue('pdfjs_internal_editor_9003', {
      annotationType: T.STAMP, id: target.id, pageIndex: 0, rect: [100, 400, 200, 440], rotation: 0, isSvg: false, structTreeParentId: null
    });
    chrome.webview.postMessage('testresult|moved=' + target.id);
  } catch (e) { chrome.webview.postMessage('testresult|error:' + e); }
})();";

        // 1쪽을 주석 없이(쪽 내용만) 그렸을 때와 주석까지 그렸을 때 서명·그림 자리의 색, 남아 있는 주석 종류, 쪽 회전
        const string FlattenProbeJs = @"
(async function () {
  try {
    var page = await window.PDFViewerApplication.pdfDocument.getPage(1);
    var anns = await page.getAnnotations();
    var kinds = anns.map(function (a) { return a.subtype; }).sort().join('+');
    var vp = page.getViewport({ scale: 1 });
    async function colors(mode) {
      var c = document.createElement('canvas');
      c.width = Math.round(vp.width); c.height = Math.round(vp.height);
      var ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, c.width, c.height);
      await page.render({ canvasContext: ctx, viewport: vp, annotationMode: mode }).promise;
      function at(px, py) {
        var p = vp.convertToViewportPoint(px, py);
        var d = ctx.getImageData(Math.floor(p[0]), Math.floor(p[1]), 1, 1).data;
        return [d[0], d[1], d[2]].map(function (v) { return ('0' + v.toString(16)).slice(-2); }).join('');
      }
      return [at(150, 520), at(360, 530), at(150, 420)];
    }
    var plain = await colors(0), full = await colors(1);
    chrome.webview.postMessage('testresult|annots=' + kinds + ';sig=' + plain[0] + ';img=' + plain[1] + ';sig2=' + plain[2] +
      ';sigA=' + full[0] + ';imgA=' + full[1] + ';rot=' + page.rotate);
  } catch (e) { chrome.webview.postMessage('testresult|error:' + e); }
})();";

        static string ProbeField(string s, string key)
        {
            foreach (string part in (s ?? "").Split(';'))
                if (part.StartsWith(key + "=", StringComparison.Ordinal)) return part.Substring(key.Length + 1);
            return "";
        }

        static bool ColorNear(string hex, int r, int g, int b, int tol)
        {
            if (hex == null || hex.Length != 6) return false;
            int hr = Convert.ToInt32(hex.Substring(0, 2), 16), hg = Convert.ToInt32(hex.Substring(2, 2), 16), hb = Convert.ToInt32(hex.Substring(4, 2), 16);
            return Math.Abs(hr - r) <= tol && Math.Abs(hg - g) <= tol && Math.Abs(hb - b) <= tol;
        }

        static int StampCount(string probe)
        {
            return ProbeField(probe, "annots").Split('+').Count(k => k == "Stamp");
        }

        // 서명·그림이 주석이 아니라 쪽 내용으로 그려지는가
        static bool FlattenBaked(string probe)
        {
            return StampCount(probe) == 0 && ColorNear(ProbeField(probe, "sig"), 255, 0, 0, 8) && ColorNear(ProbeField(probe, "img"), 0, 0, 255, 16);
        }

        // 서명·그림이 주석으로 남아 있는가 (쪽 내용에는 없고, 주석까지 그리면 보인다)
        static bool FlattenStillAnnotations(string probe)
        {
            return StampCount(probe) == 2 &&
                   !ColorNear(ProbeField(probe, "sig"), 255, 0, 0, 8) && !ColorNear(ProbeField(probe, "img"), 0, 0, 255, 16) &&
                   ColorNear(ProbeField(probe, "sigA"), 255, 0, 0, 8) && ColorNear(ProbeField(probe, "imgA"), 0, 0, 255, 16);
        }

        // 글자 고치기·가리고 쓰기를 화면에서 실제 입력으로: 도구 줄 단추 → 줄 위에 마우스 → 누르기 → 입력 → Enter → Ctrl+Z / Ctrl+Y →
        // 가리고 쓰기(끌어서 네모) → 입력 → Enter → Esc → 저장 → 다시 열어 확인
        const string EditLibJs = @"
    function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
    async function until(fn, ms) { var t = Date.now(); while (Date.now() - t < ms) { if (fn()) return true; await wait(50); } return false; }
    var app = window.PDFViewerApplication;
    function st() {
      var o = window.__pkEdit.state(), s = [], v = app.pdfViewer, box = document.getElementById('viewerContainer');
      for (var k in o) s.push(k + '=' + o[k]);
      return s.join(';') + ';dirty=' + !!window.__hostDirty + ';view=' + [v.currentScaleValue, v.currentScale.toFixed(4), Math.round(box.scrollTop), Math.round(box.scrollLeft), v.currentPageNumber].join('/');
    }
    async function pageText(n) { var pg = await app.pdfDocument.getPage(n); var tc = await pg.getTextContent(); return tc.items.map(function (i) { return i.str; }).join(''); }
    function client(pv, x, y) { var v = pv.viewport.convertToViewportPoint(x, y), r = pv.div.getBoundingClientRect(); return [Math.round(r.left + pv.div.clientLeft + v[0]), Math.round(r.top + pv.div.clientTop + v[1])]; }
    function center(id) { var r = document.getElementById(id).getBoundingClientRect(); return Math.round(r.left + r.width / 2) + ',' + Math.round(r.top + r.height / 2); }
";

        static string EditJs(string body)
        {
            return "(async function () {\n  function post(s) { chrome.webview.postMessage('testresult|' + s); }\n  try {\n" + EditLibJs + body + "\n  } catch (e) { post('error:' + (e && e.stack ? e.stack : e)); }\n})();";
        }

        // 쪽을 보이게 하고 좌표들을 돌려준다: 단추 둘의 가운데, needle 이 든 줄의 가운데 점(p), needle2 가 든 줄을 덮는 네모의 두 귀(r0, r1)
        static string EditSpotsJs(int page, string needle, string needle2)
        {
            return EditJs(@"
    app.page = " + page + @";
    await wait(700);
    var pv = app.pdfViewer.getPageView(" + (page - 1) + @"), info = await window.__pkEdit.lines(" + page + @");
    function find(s) { for (var i = 0; i < info.lines.length; i++) if (info.lines[i].text.indexOf(s) >= 0) return info.lines[i]; throw new Error('no line with ' + s + ' in [' + info.lines.map(function (l) { return l.text; }).join('|') + ']'); }
    var a = find('" + needle + @"'), b = find('" + needle2 + @"');
    var p = client(pv, (a.p0[0] + a.p1[0]) / 2 + a.n[0] * a.size * 0.3, (a.p0[1] + a.p1[1]) / 2 + a.n[1] * a.size * 0.3);
    var r0 = client(pv, b.p0[0] - 3 + b.n[0] * b.size * (b.asc + 0.1), b.p0[1] + b.n[1] * b.size * (b.asc + 0.1));
    var r1 = client(pv, b.p1[0] + 3 + b.n[0] * b.size * (b.desc - 0.1), b.p1[1] + b.n[1] * b.size * (b.desc - 0.1));
    post('ok=' + info.ok + ';bt=' + center('pkEditTextButton') + ';bc=' + center('pkEditCoverButton') + ';p=' + p.join(',') + ';r0=' + r0.join(',') + ';r1=' + r1.join(',') + ';a=' + a.text + ';b=' + b.text);");
        }

        static string EditStateJs() { return EditJs("    post(st());"); }

        // 고치기가 끝나기를 기다렸다가 상태와 쪽의 글자를 돌려준다
        static string EditSettledJs(int page)
        {
            return EditJs(@"
    await until(function () { var o = window.__pkEdit.state(); return !o.busy && !o.box; }, 15000);
    await wait(400);
    post(st() + ';text=' + (await pageText(" + page + @")));");
        }

        static string EditSelectAllJs() { return EditJs("    var el = document.activeElement; if (!el || el.tagName !== 'INPUT') throw new Error('the input box has no focus'); el.select(); post('selected=' + el.value);"); }

        static async Task CdpKey(DocTab tab, string key, string code, int vk, int modifiers)
        {
            string tail = "\"key\":\"" + key + "\",\"code\":\"" + code + "\",\"windowsVirtualKeyCode\":" + vk + ",\"nativeVirtualKeyCode\":" + vk + ",\"modifiers\":" + modifiers + "}";
            await tab.Core.CallDevToolsProtocolMethodAsync("Input.dispatchKeyEvent", "{\"type\":\"rawKeyDown\"," + tail);
            await tab.Core.CallDevToolsProtocolMethodAsync("Input.dispatchKeyEvent", "{\"type\":\"keyUp\"," + tail);
            await Task.Delay(80);
        }

        static async Task CdpType(DocTab tab, string text)
        {
            var sb = new StringBuilder("{\"text\":\"");
            foreach (char c in text) sb.Append("\\u").Append(((int)c).ToString("x4"));
            sb.Append("\"}");
            await tab.Core.CallDevToolsProtocolMethodAsync("Input.insertText", sb.ToString());
            await Task.Delay(120);
        }

        // 띄어쓰기는 견주지 않는다 (글자 사이를 띄우기만 하고 빈칸 글자는 없는 문서가 있다)
        static bool HasText(string hay, string needle) { return (hay ?? "").Replace(" ", "").Contains((needle ?? "").Replace(" ", "")); }

        static bool TwoInts(string s, out int x, out int y)
        {
            x = y = 0;
            string[] parts = (s ?? "").Split(',');
            return parts.Length == 2 && int.TryParse(parts[0], out x) && int.TryParse(parts[1], out y);
        }

        async Task<bool> SelftestEditTool(string source, string dir)
        {
            DocTab tab = null;
            try
            {
                Flatten.TestOverride = true;
                tab = await FlattenTestTab(source, Path.Combine(dir, "edit.pdf"));
                const string before = "Third and last page.", typed = "Third and final page 2026.", covered = "여러 쪽 문서", wrote = "가린 뒤 새로 쓴 글 2026";
                string spots = await tab.EvalTestAsync(EditSpotsJs(3, "Third and last", covered));
                int btx, bty, bcx, bcy, px, py, r0x, r0y, r1x, r1y;
                if (!TwoInts(ProbeField(spots, "bt"), out btx, out bty) || !TwoInts(ProbeField(spots, "bc"), out bcx, out bcy) || !TwoInts(ProbeField(spots, "p"), out px, out py) ||
                    !TwoInts(ProbeField(spots, "r0"), out r0x, out r0y) || !TwoInts(ProbeField(spots, "r1"), out r1x, out r1y))
                {
                    SelftestLog("TOOL edit FAILED " + spots);
                    return false;
                }
                // (1) 도구 줄의 "글자 고치기" 단추 → 줄 위에 마우스를 올리면 테두리 → 누르면 입력 상자에 그 줄의 글자
                await CdpClick(tab, btx, bty);
                await Task.Delay(300);
                await CdpMouse(tab, "mouseMoved", px - 30, py, false);
                await CdpMouse(tab, "mouseMoved", px, py, false);
                await Task.Delay(500);
                string s1 = await tab.EvalTestAsync(EditStateJs());
                await CdpMouse(tab, "mousePressed", px, py, true);
                await CdpMouse(tab, "mouseReleased", px, py, true);
                await Task.Delay(600);
                string s2 = await tab.EvalTestAsync(EditStateJs());
                await tab.CaptureShotPublic("14_edit_text_box.png");
                // (2) 글자를 바꿔 치고 Enter → 문서에 반영, 되돌리기 목록 1, 수정됨
                await tab.EvalTestAsync(EditSelectAllJs());
                await CdpType(tab, typed);
                string s3 = await tab.EvalTestAsync(EditStateJs());
                await CdpKey(tab, "Enter", "Enter", 13, 0);
                string s4 = await tab.EvalTestAsync(EditSettledJs(3));
                await tab.CaptureShotPublic("15_edit_text_done.png");
                // (3) Ctrl+Z 로 되돌리고 Ctrl+Y 로 다시
                await CdpKey(tab, "z", "KeyZ", 90, 2);
                string s5 = await tab.EvalTestAsync(EditSettledJs(3));
                await CdpKey(tab, "y", "KeyY", 89, 2);
                string s6 = await tab.EvalTestAsync(EditSettledJs(3));
                bool textOk = ProbeField(spots, "ok") == "true" && ProbeField(s1, "mode") == "text" && ProbeField(s1, "hover") == "true" &&
                              ProbeField(s2, "box") == "text" && ProbeField(s2, "value") == before && ProbeField(s3, "value") == typed &&
                              ProbeField(s4, "undo") == "1" && ProbeField(s4, "dirty") == "true" && HasText(ProbeField(s4, "text"), typed) && !HasText(ProbeField(s4, "text"), before) &&
                              ProbeField(s5, "undo") == "0" && ProbeField(s5, "redo") == "1" && HasText(ProbeField(s5, "text"), before) && !HasText(ProbeField(s5, "text"), "final") &&
                              ProbeField(s6, "undo") == "1" && HasText(ProbeField(s6, "text"), typed) &&
                              // 고친 뒤에도 보던 자리·배율이 그대로다 (문서를 다시 열기 때문에 따로 맞춰 준다)
                              ProbeField(s2, "view").Length > 0 && ProbeField(s4, "view") == ProbeField(s2, "view") && ProbeField(s6, "view") == ProbeField(s2, "view");
                SelftestLog("TOOL edit text → " + spots + " → hover " + s1 + " → box " + s2 + " → typed " + s3 + " → entered " + s4 + " → undo " + s5 + " → redo " + s6 + (textOk ? "" : "  FAILED"));
                // (4) "가리고 쓰기" 단추 → 줄을 끌어서 네모로 가림 → 입력 상자 → 글자를 치고 Enter
                string spots2 = await tab.EvalTestAsync(EditSpotsJs(3, "Third and final", covered));
                if (!TwoInts(ProbeField(spots2, "bc"), out bcx, out bcy) || !TwoInts(ProbeField(spots2, "r0"), out r0x, out r0y) || !TwoInts(ProbeField(spots2, "r1"), out r1x, out r1y))
                {
                    SelftestLog("TOOL edit FAILED " + spots2);
                    return false;
                }
                await CdpClick(tab, bcx, bcy);
                await Task.Delay(300);
                string c0 = await tab.EvalTestAsync(EditStateJs());
                await CdpMouse(tab, "mouseMoved", r0x, r0y, false);
                await CdpMouse(tab, "mousePressed", r0x, r0y, true);
                await CdpMouse(tab, "mouseMoved", (r0x + r1x) / 2, (r0y + r1y) / 2, true);
                await CdpMouse(tab, "mouseMoved", r1x, r1y, true);
                string c1 = await tab.EvalTestAsync(EditStateJs());
                await CdpMouse(tab, "mouseReleased", r1x, r1y, true);
                await Task.Delay(700);
                string c2 = await tab.EvalTestAsync(EditStateJs());
                await CdpType(tab, wrote);
                await tab.CaptureShotPublic("16_edit_cover_box.png");
                string c3 = await tab.EvalTestAsync(EditStateJs());
                await CdpKey(tab, "Enter", "Enter", 13, 0);
                string c4 = await tab.EvalTestAsync(EditSettledJs(3));
                await tab.CaptureShotPublic("17_edit_cover_done.png");
                // (5) Esc 로 끝내고, 저장한 뒤 다시 열어도 그대로인지
                await CdpKey(tab, "Escape", "Escape", 27, 0);
                string c5 = await tab.EvalTestAsync(EditStateJs());
                await FlattenSaveAndReload(tab);
                string c6 = await tab.EvalTestAsync(EditSettledJs(3));
                bool coverOk = ProbeField(c0, "mode") == "cover" && ProbeField(c1, "drag") == "true" && ProbeField(c2, "box") == "cover" && ProbeField(c3, "value") == wrote &&
                               ProbeField(c4, "undo") == "2" && HasText(ProbeField(c4, "text"), wrote) && !HasText(ProbeField(c4, "text"), covered) && HasText(ProbeField(c4, "text"), typed) &&
                               ProbeField(c4, "view") == ProbeField(c0, "view") &&
                               ProbeField(c5, "mode") == "" && ProbeField(c6, "dirty") == "false" && HasText(ProbeField(c6, "text"), wrote) && HasText(ProbeField(c6, "text"), typed) &&
                               !HasText(ProbeField(c6, "text"), covered);
                SelftestLog("TOOL edit cover → mode " + c0 + " → dragging " + c1 + " → box " + c2 + " → typed " + c3 + " → entered " + c4 + " → Esc " + c5 + " → saved and reopened " + c6 + (coverOk ? "" : "  FAILED"));
                // (6) 서명·그림을 넣어 둔 채(아직 저장 안 함) 글자를 고치면: 넣어 둔 것은 주석으로 문서에 들어가 그대로 보이고, 저장할 때 쪽에 박힌다
                RemoveTab(tab);
                tab = await FlattenTestTab(source, Path.Combine(dir, "edit_pending.pdf"));
                string seeded = await tab.EvalTestAsync(FlattenSeedJs);
                string pend = await tab.EvalTestAsync(EditJs(@"
    var info = await window.__pkEdit.lines(3), line = null;
    for (var i = 0; i < info.lines.length; i++) if (info.lines[i].text.indexOf('Third and last') >= 0) line = info.lines[i];
    var ok = await window.__pkEdit.apply([{ type: 'text', page: 2, line: line.id, oldText: line.text, text: 'Third page, edited with stamps pending.' }]);
    post('ok=' + ok + ';' + st());"), 60000);
                string pend1 = await tab.EvalTestAsync(FlattenProbeJs);
                await FlattenSaveAndReload(tab);
                string pend2 = await tab.EvalTestAsync(FlattenProbeJs);
                string pend3 = await tab.EvalTestAsync(EditSettledJs(3));
                bool pendOk = ProbeField(pend, "ok") == "true" && ProbeField(pend1, "annots") == "Stamp+Stamp" && FlattenBaked(pend2) &&
                              HasText(ProbeField(pend3, "text"), "edited with stamps pending");
                SelftestLog("TOOL edit with unsaved stamps → " + seeded + " → " + pend + " → in memory " + pend1 + " → saved " + pend2 + (pendOk ? "" : "  FAILED"));
                // (7) 경계 상황들
                RemoveTab(tab);
                tab = await FlattenTestTab(source, Path.Combine(dir, "edit_guard.pdf"));
                string g0 = await tab.EvalTestAsync(EditSpotsJs(3, "Third and last", covered));
                if (!TwoInts(ProbeField(g0, "bt"), out btx, out bty) || !TwoInts(ProbeField(g0, "bc"), out bcx, out bcy) || !TwoInts(ProbeField(g0, "p"), out px, out py) ||
                    !TwoInts(ProbeField(g0, "r0"), out r0x, out r0y) || !TwoInts(ProbeField(g0, "r1"), out r1x, out r1y))
                {
                    SelftestLog("TOOL edit FAILED " + g0);
                    return false;
                }
                // (7-1) 글자를 쓰지 않은 네모: 다른 곳을 누르면 가리지 않고 닫힌다
                await CdpClick(tab, bcx, bcy);
                await Task.Delay(300);
                await CdpMouse(tab, "mouseMoved", r0x, r0y, false);
                await CdpMouse(tab, "mousePressed", r0x, r0y, true);
                await CdpMouse(tab, "mouseMoved", r1x, r1y, true);
                await CdpMouse(tab, "mouseReleased", r1x, r1y, true);
                await Task.Delay(700);
                string g1 = await tab.EvalTestAsync(EditStateJs());
                await CdpClick(tab, px, py);
                await Task.Delay(500);
                string g2 = await tab.EvalTestAsync(EditStateJs());
                bool emptyOk = ProbeField(g1, "box") == "cover" && ProbeField(g2, "box") == "" && ProbeField(g2, "undo") == "0" && ProbeField(g2, "edited") == "false" &&
                               ProbeField(g2, "dirty") == "false" && ProbeField(g2, "busy") == "false";
                // (7-2) 입력 상자를 연 채로 저장하면: 쳐 둔 글자를 먼저 적용하고 그 문서를 저장한다
                const string boxSaved = "Third page saved with the box open.";
                await CdpClick(tab, btx, bty);
                await Task.Delay(300);
                await CdpMouse(tab, "mouseMoved", px, py, false);
                await CdpMouse(tab, "mousePressed", px, py, true);
                await CdpMouse(tab, "mouseReleased", px, py, true);
                await Task.Delay(600);
                await tab.EvalTestAsync(EditSelectAllJs());
                await CdpType(tab, boxSaved);
                string g3 = await tab.EvalTestAsync(EditStateJs());
                await FlattenSaveAndReload(tab);
                string g4 = await tab.EvalTestAsync(EditSettledJs(3));
                bool boxOk = ProbeField(g3, "box") == "text" && ProbeField(g3, "value") == boxSaved && ProbeField(g4, "dirty") == "false" &&
                             HasText(ProbeField(g4, "text"), boxSaved) && !HasText(ProbeField(g4, "text"), "Third and last");
                // (7-3) 쪽을 지우거나 옮긴 것이 저장되지 않은 동안, 그리고 저장이 도는 동안에는 고치지 않는다 (그 상태를 흉내 낸다)
                string g5 = await tab.EvalTestAsync(EditJs(@"
    var info = await window.__pkEdit.lines(3), line = null;
    for (var i = 0; i < info.lines.length; i++) if (info.lines[i].text.indexOf('saved with the box') >= 0) line = info.lines[i];
    var edit = function (t) { return [{ type: 'text', page: 2, line: line.id, oldText: line.text, text: t }]; };
    var tv = app.pdfThumbnailViewer;
    tv.hasStructuralChanges = function () { return true; };
    tv.getStructuralChanges = function () { return { pageInfos: [1] }; };
    var m1 = window.__pkEdit.mode('text');
    var a1 = await window.__pkEdit.apply(edit('must not be applied 1'));
    delete tv.hasStructuralChanges; delete tv.getStructuralChanges;
    app._saveInProgress = true;
    var a2 = await window.__pkEdit.apply(edit('must not be applied 2'));
    app._saveInProgress = false;
    var m2 = window.__pkEdit.mode('text');
    window.__pkEdit.mode('');
    post('moved=' + (m1 || '') + '/' + a1 + ';saving=' + a2 + ';after=' + (m2 || '') + ';' + st() + ';text=' + (await pageText(3)));"), 60000);
                bool guardOk = ProbeField(g5, "moved") == "/false" && ProbeField(g5, "saving") == "false" && ProbeField(g5, "after") == "text" &&
                               ProbeField(g5, "edited") == "false" && !HasText(ProbeField(g5, "text"), "must not be applied");
                // (7-4) 고치기가 실패해도, 저장하지 않은 서명·그림이 있다는 표시(수정됨)는 남는다
                string g6 = await tab.EvalTestAsync(FlattenSeedJs);
                string g7 = await tab.EvalTestAsync(EditJs(@"
    var d0 = !!window.__hostDirty;
    var ok = await window.__pkEdit.apply([{ type: 'restore', page: 2, contents: [[987654, 0]] }]);
    post('before=' + d0 + ';ok=' + ok + ';' + st());"), 60000);
                bool dirtyOk = ProbeField(g7, "before") == "true" && ProbeField(g7, "ok") == "false" && ProbeField(g7, "dirty") == "true" && ProbeField(g7, "busy") == "false";
                // (7-5) 고치는 도중에 저장이 시작되면: 고치기가 끝난 뒤의 문서가 저장된다
                // (시험이 심은 그림은 저장소에 그대로 든 것이라 한 번 저장 처리를 거치면 못 쓰게 된다 → 다시 심는다. 뷰어에서 넣은 그림은 매번 사본을 만든다)
                await tab.EvalTestAsync(FlattenSeedJs);
                Task<string> raceSaved = ExpectSaved(tab);
                string g8 = await tab.EvalTestAsync(EditJs(@"
    var info = await window.__pkEdit.lines(3), line = null;
    for (var i = 0; i < info.lines.length; i++) if (info.lines[i].text.indexOf('saved with the box') >= 0) line = info.lines[i];
    var p1 = window.__pkEdit.apply([{ type: 'text', page: 2, line: line.id, oldText: line.text, text: 'Third page, edit and save at once.' }]);
    var busy = window.__pkEdit.state().busy;
    var p2 = app.downloadOrSave();
    var ok = await p1;
    await p2;
    post('busy=' + busy + ';ok=' + ok + ';' + st());"), 60000);
                await WithTimeout(raceSaved, 30000);
                await Task.Delay(300);
                Task<bool> raceReady = ExpectReady(tab);
                tab.NavigateTo(tab.DocPath);
                await WithTimeout(raceReady, 30000);
                await Task.Delay(500);
                string g9 = await tab.EvalTestAsync(EditSettledJs(3));
                string g10 = await tab.EvalTestAsync(FlattenProbeJs);
                bool raceOk = ProbeField(g8, "busy") == "true" && ProbeField(g8, "ok") == "true" && ProbeField(g9, "dirty") == "false" &&
                              HasText(ProbeField(g9, "text"), "edit and save at once") && FlattenBaked(g10);
                // (7-6) 입력 상자를 연 채 배율을 바꾸거나 쪽이 다시 그려져도 쳐 둔 글자가 남는다. 쳐 둔 글자가 있으면 "수정됨"이다
                const string zoomTyped = "Zoom keeps this text.";
                string z0 = await tab.EvalTestAsync(EditSpotsJs(3, "edit and save at once", covered));
                if (!TwoInts(ProbeField(z0, "bt"), out btx, out bty) || !TwoInts(ProbeField(z0, "p"), out px, out py))
                {
                    SelftestLog("TOOL edit FAILED " + z0);
                    return false;
                }
                await CdpClick(tab, btx, bty);
                await Task.Delay(300);
                await CdpMouse(tab, "mouseMoved", px, py, false);
                await CdpMouse(tab, "mousePressed", px, py, true);
                await CdpMouse(tab, "mouseReleased", px, py, true);
                await Task.Delay(600);
                string z1 = await tab.EvalTestAsync(EditStateJs());
                await tab.EvalTestAsync(EditSelectAllJs());
                await CdpType(tab, zoomTyped);
                string z2 = await tab.EvalTestAsync(EditStateJs());
                string z3 = await tab.EvalTestAsync(EditJs(@"
    app.pdfViewer.currentScaleValue = String(Math.round(app.pdfViewer.currentScale * 125) / 100);
    await wait(900);
    post(st());"));
                await CdpKey(tab, "Enter", "Enter", 13, 0);
                string z4 = await tab.EvalTestAsync(EditSettledJs(3));
                await CdpKey(tab, "Escape", "Escape", 27, 0);
                bool zoomOk = ProbeField(z1, "box") == "text" && ProbeField(z1, "dirty") == "false" &&
                              ProbeField(z2, "value") == zoomTyped && ProbeField(z2, "dirty") == "true" &&
                              ProbeField(z3, "box") == "text" && ProbeField(z3, "value") == zoomTyped && ProbeField(z3, "attached") == "true" &&
                              ProbeField(z3, "view") != ProbeField(z2, "view") &&
                              ProbeField(z4, "undo") == "1" && HasText(ProbeField(z4, "text"), zoomTyped) && ProbeField(z4, "view") == ProbeField(z3, "view");
                bool edgeOk = emptyOk && boxOk && guardOk && dirtyOk && raceOk && zoomOk;
                SelftestLog("TOOL edit box and zoom → opened " + z1 + " → typed " + z2 + " → zoomed " + z3 + " → entered " + z4 + (zoomOk ? "" : "  FAILED"));
                SelftestLog("TOOL edit edge cases → empty cover box " + g1 + " → clicked away " + g2 + (emptyOk ? "" : "  FAILED") +
                            " | save with the box open " + g3 + " → " + g4 + (boxOk ? "" : "  FAILED") +
                            " | guards " + g5 + (guardOk ? "" : "  FAILED") +
                            " | failed edit keeps dirty " + g6 + " → " + g7 + (dirtyOk ? "" : "  FAILED") +
                            " | edit and save at once " + g8 + " → reopened " + g9 + " " + g10 + (raceOk ? "" : "  FAILED"));
                // (7-7) 입력 상자의 글자를 적용할 수 없으면(어느 글꼴에도 없는 글자) 저장은 하지 않고, 하지 않았다고 호스트에 알린다
                //       (호스트는 "저장하고 닫기"를 기다리고 있을 수 있다). 파일은 그대로이고 상자도 그대로 남는다.
                string k0 = await tab.EvalTestAsync(EditSpotsJs(3, "Zoom keeps", covered));
                if (!TwoInts(ProbeField(k0, "bt"), out btx, out bty) || !TwoInts(ProbeField(k0, "p"), out px, out py))
                {
                    SelftestLog("TOOL edit FAILED " + k0);
                    return false;
                }
                byte[] beforeSkip = File.ReadAllBytes(tab.DocPath);
                await CdpClick(tab, btx, bty);
                await Task.Delay(300);
                await CdpMouse(tab, "mouseMoved", px, py, false);
                await CdpMouse(tab, "mousePressed", px, py, true);
                await CdpMouse(tab, "mouseReleased", px, py, true);
                await Task.Delay(600);
                await tab.EvalTestAsync(EditSelectAllJs());
                await CdpType(tab, "No font has this: ͸");
                var skipped = new TaskCompletionSource<string>();
                tab.SaveFailedTcs = skipped;
                tab.RequestSave();
                string skipName = await WithTimeout(skipped.Task, 30000);
                await Task.Delay(400);
                string k1 = await tab.EvalTestAsync(EditStateJs());
                bool fileSame = File.ReadAllBytes(tab.DocPath).SequenceEqual(beforeSkip);
                await CdpKey(tab, "Escape", "Escape", 27, 0);
                await CdpKey(tab, "Escape", "Escape", 27, 0);
                string k2 = await tab.EvalTestAsync(EditStateJs());
                // (7-8) 다른 저장이 도는 동안 온 저장 요청도 하지 않았다고 알린다 (그 상태를 흉내 낸다)
                var blocked = new TaskCompletionSource<string>();
                tab.SaveFailedTcs = blocked;
                await tab.Core.ExecuteScriptAsync("window.PDFViewerApplication._saveInProgress = true;");
                tab.RequestSave();
                string blockedName = await WithTimeout(blocked.Task, 30000);
                await tab.Core.ExecuteScriptAsync("window.PDFViewerApplication._saveInProgress = false;");
                bool stillSame = File.ReadAllBytes(tab.DocPath).SequenceEqual(beforeSkip);
                bool skipOk = skipName.Length > 0 && ProbeField(k1, "box") == "text" && ProbeField(k1, "busy") == "false" && ProbeField(k1, "dirty") == "true" && fileSame &&
                              ProbeField(k2, "box") == "" && ProbeField(k2, "mode") == "" && blockedName.Length > 0 && stillSame;
                SelftestLog("TOOL edit save skipped → reported for '" + skipName + "' " + k1 + " file untouched=" + fileSame + " → Esc " + k2 +
                            " | save while saving → reported for '" + blockedName + "' file untouched=" + stillSame + (skipOk ? "" : "  FAILED"));
                return textOk && coverOk && pendOk && edgeOk && skipOk;
            }
            catch (Exception ex)
            {
                SelftestLog("TOOL edit FAILED " + ex.Message);
                return false;
            }
            finally
            {
                try { if (tab != null && docs.Contains(tab)) RemoveTab(tab); } catch { }
            }
        }

        // 결과폴더\extra-edit 에 PDF와 같은 이름의 .js 를 넣어 두면, PDF를 열어 그 스크립트를 실행하고 저장한다
        // (파일 자체를 고친다; 비교용 원본은 따로 둘 것). 스크립트는 async 함수의 몸통으로, 글자 고치기·가리고 쓰기 창구
        // window.__pkEdit 을 쓴다. 돌려준 글자열이 로그의 "EDIT extra" 줄에 남는다.
        async Task<bool> SelftestEditExtra()
        {
            string extra = Path.Combine(SelftestDir, "extra-edit");
            if (!Directory.Exists(extra)) return true;
            bool ok = true;
            foreach (string pdf in Directory.GetFiles(extra, "*.pdf").OrderBy(f => f, StringComparer.OrdinalIgnoreCase))
            {
                string js = Path.ChangeExtension(pdf, ".js");
                if (!File.Exists(js)) continue;
                DocTab tab = null;
                string name = Path.GetFileName(pdf);
                try
                {
                    Flatten.TestOverride = true;
                    tab = await NewTab(pdf);
                    await WithTimeout(ExpectReady(tab), 30000);
                    await Task.Delay(400);
                    string body = File.ReadAllText(js, Encoding.UTF8);
                    string r = await tab.EvalTestAsync("(async function () { function post(s) { chrome.webview.postMessage('testresult|' + s); } try { var r = await (async function () {\n" +
                        body + "\n})(); post(String(r)); } catch (e) { post('error:' + (e && e.stack ? e.stack : e)); } })();", 90000);
                    if (r.StartsWith("error", StringComparison.Ordinal)) ok = false;
                    string saved = "";
                    if (await tab.Core.ExecuteScriptAsync("!!window.__hostDirty") == "true")
                    {
                        Task<string> done = ExpectSaved(tab);
                        tab.RequestSave();
                        await WithTimeout(done, 30000);
                        saved = "  [saved]";
                    }
                    SelftestLog("EDIT extra " + name + " → " + r.Replace("\r", " ").Replace("\n", " ") + saved);
                }
                catch (Exception ex) { SelftestLog("EDIT extra " + name + " FAILED " + ex.Message); ok = false; }
                finally { try { if (tab != null && docs.Contains(tab)) RemoveTab(tab); } catch { } }
            }
            return ok;
        }

        // ---------- 자체 시험: 그리기 (획마다 따로 된 그림, 선을 눌러 고르기) ----------

        const string InkLibJs = @"
    var ui = app.pdfViewer._layerProperties.annotationEditorUIManager;
    function ist() {
      var l = window.__pkInk.list(1), s = [];
      s.push('n=' + l.length);
      s.push('sel=' + l.filter(function (e) { return e.selected; }).map(function (e) { return e.id; }).join(','));
      s.push('strokes=' + l.map(function (e) { return e.strokes; }).join(','));
      s.push('saved=' + l.filter(function (e) { return e.saved; }).length);
      s.push('ids=' + l.map(function (e) { return e.id; }).join(','));
      for (var i = 0; i < l.length; i++) { s.push('on_' + l[i].id + '=' + (l[i].on || []).join(',')); s.push('box_' + l[i].id + '=' + l[i].box.join(',')); }
      s.push('mode=' + ui.getMode());
      s.push('dirty=' + !!window.__hostDirty);
      s.push('hot=' + window.__pkInk.hot());
      s.push('pend=' + window.__pkInk.pend());
      s.push('hooked=' + window.__pkInk.hooked());
      s.push('free=' + document.querySelectorAll('#viewer .freeTextEditor').length);
      s.push('hotcls=' + document.querySelectorAll('#viewer .inkEditor.pkInkHot').length);
      s.push('drawing=' + document.querySelectorAll('#viewer .annotationEditorLayer.drawing').length);
      // 여기서 잰 선의 자리가 화면에 그려진 선과 얼마나 어긋나는가 (가운데의 어긋남 px, 크기의 어긋남 px; 잴 수 없으면 -1)
      var devC = 0, devS = 0, meas = 0;
      l.forEach(function (e) {
        if (!e.geo || !e.svg) return;
        meas++;
        devC = Math.max(devC, Math.abs(e.geo[0] + e.geo[2] - e.svg[0] - e.svg[2]) / 2, Math.abs(e.geo[1] + e.geo[3] - e.svg[1] - e.svg[3]) / 2);
        devS = Math.max(devS, Math.abs((e.geo[2] - e.geo[0]) - (e.svg[2] - e.svg[0])), Math.abs((e.geo[3] - e.geo[1]) - (e.svg[3] - e.svg[1])));
      });
      s.push('fit=' + (meas === l.length ? devC.toFixed(2) : '-1'));
      s.push('fitsize=' + (meas === l.length ? devS.toFixed(2) : '-1'));
      // 쪽 전체나 문서 칸에 브라우저의 초점 테두리(검은 틀)가 보이는가
      var a = document.activeElement, big = !!a && !!a.matches && a.matches('.annotationEditorLayer, #viewerContainer, #viewer, .page, body');
      s.push('ring=' + (big && a.matches(':focus-visible') && getComputedStyle(a).outlineStyle !== 'none' ? 1 : 0));
      s.push('act=' + (a ? a.tagName + (a.id ? '#' + a.id : '') + '.' + String(a.className && a.className.baseVal != null ? a.className.baseVal : a.className).split(/\s+/).slice(0, 2).join('.') : '-'));
      return s.join(';');
    }
    function onLayer(x, y) { var el = document.elementFromPoint(x, y); return !!el && el.classList.contains('annotationEditorLayer'); }
    // 누를 그림: 선 위의 점이 도구 설정 창 같은 것에 가려지지 않았고, 그 점에 다른 그림의 선이 겹쳐 있지 않은 첫 그림
    // (B 의 한가운데에서는 F 가 시작한다: 두 선이 만나는 점을 누르면 어느 쪽이 골라져도 맞다 → 시험에서는 그런 점을 피한다)
    function pickable() {
      var p = null;
      window.__pkInk.list(1).forEach(function (e) {
        if (p || !e.on || !onLayer(e.on[0], e.on[1])) return;
        for (var dx = -4; dx <= 4; dx += 4) for (var dy = -4; dy <= 4; dy += 4) { var h = window.__pkInk.at(1, e.on[0] + dx, e.on[1] + dy); if (h && h !== e.id) return; }
        if (window.__pkInk.at(1, e.on[0], e.on[1]) === e.id) p = e;
      });
      return 'pick=' + (p ? p.id : '') + ';pickAt=' + (p ? p.on.join(',') : '');
    }
    function drawn(n) { var l = window.__pkInk.list(1); return l.length === n && l.every(function (e) { return e.svg; }); }
";

        static string InkJs(string body) { return EditJs(InkLibJs + body); }

        static string InkStateJs() { return InkJs("    await wait(300);\n    post(ist());"); }

        static string InkModeJs(int mode)
        {
            return InkJs(@"
    app.eventBus.dispatch('switchannotationeditormode', { source: app, mode: " + mode + @" });
    await until(function () { return ui.getMode() === " + mode + @"; }, 5000);
    await wait(700);
    post(ist());");
        }

        // 1쪽이 보이는 자리에서 시험에 쓸 기준점 (쪽의 왼쪽 위에서 조금 들어간 곳)
        static string InkBaseJs()
        {
            return InkJs(@"
    app.page = 1;
    await wait(600);
    var pv = app.pdfViewer.getPageView(0), r = pv.div.getBoundingClientRect(), box = document.getElementById('viewerContainer').getBoundingClientRect();
    var bx = Math.round(Math.max(r.left, box.left) + 90), by = Math.round(Math.max(r.top, box.top) + 110);
    var fits = bx + 340 < Math.min(r.right, box.right) && by + 240 < Math.min(r.bottom, box.bottom, innerHeight);
    post('bx=' + bx + ';by=' + by + ';fits=' + fits + ';ink=' + center('editorInkButton') + ';page=' + [r.left, r.top, r.right, r.bottom].map(Math.round).join(',') +
      ';view=' + [box.left, box.top, box.right, box.bottom, innerWidth, innerHeight].map(Math.round).join(',') + ';rot=' + app.pdfViewer.pagesRotation);");
        }

        static async Task CdpMouseMod(DocTab tab, string type, int x, int y, bool leftDown, int modifiers)
        {
            bool press = type != "mouseMoved";
            string json = "{\"type\":\"" + type + "\",\"x\":" + x + ",\"y\":" + y + ",\"modifiers\":" + modifiers + ",\"button\":\"" + (press || leftDown ? "left" : "none") + "\",\"buttons\":" +
                          (type == "mousePressed" || (type == "mouseMoved" && leftDown) ? "1" : "0") + ",\"clickCount\":" + (press ? "1" : "0") + ",\"pointerType\":\"mouse\"}";
            await tab.Core.CallDevToolsProtocolMethodAsync("Input.dispatchMouseEvent", json);
            await Task.Delay(60);
        }

        static async Task CdpClickMod(DocTab tab, int x, int y, int modifiers)
        {
            await CdpMouseMod(tab, "mouseMoved", x, y, false, modifiers);
            await CdpMouseMod(tab, "mousePressed", x, y, true, modifiers);
            await CdpMouseMod(tab, "mouseReleased", x, y, true, modifiers);
        }

        // 누른 채 점들을 차례로 지나가며 끈다 (획 긋기, 그림 옮기기)
        static async Task CdpStroke(DocTab tab, params int[] pts)
        {
            await CdpMouse(tab, "mouseMoved", pts[0], pts[1], false);
            await CdpMouse(tab, "mousePressed", pts[0], pts[1], true);
            for (int i = 2; i + 1 < pts.Length; i += 2)
            {
                int x0 = pts[i - 2], y0 = pts[i - 1], x1 = pts[i], y1 = pts[i + 1];
                int steps = Math.Max(1, Math.Max(Math.Abs(x1 - x0), Math.Abs(y1 - y0)) / 12);
                for (int s = 1; s <= steps; s++) await CdpMouse(tab, "mouseMoved", x0 + (x1 - x0) * s / steps, y0 + (y1 - y0) * s / steps, true);
            }
            await CdpMouse(tab, "mouseReleased", pts[pts.Length - 2], pts[pts.Length - 1], true);
            await Task.Delay(150);
        }

        static int InkCount(string state)
        {
            int n;
            return int.TryParse(ProbeField(state, "n"), out n) ? n : -1;
        }

        static string[] InkIds(string state)
        {
            return ProbeField(state, "ids").Split(new[] { ',' }, StringSplitOptions.RemoveEmptyEntries);
        }

        // 앞 상태에 없던 그림 (방금 그은 획)
        static string InkNew(string before, string after)
        {
            var old = new HashSet<string>(InkIds(before));
            foreach (string id in InkIds(after)) if (!old.Contains(id)) return id;
            return "";
        }

        static bool InkOn(string state, string id, out int x, out int y)
        {
            return TwoInts(ProbeField(state, "on_" + id), out x, out y);
        }

        static bool InkBox(string state, string id, out int[] box)
        {
            box = new int[4];
            string[] parts = ProbeField(state, "box_" + id).Split(',');
            if (parts.Length != 4) return false;
            for (int i = 0; i < 4; i++) if (!int.TryParse(parts[i], out box[i])) return false;
            return true;
        }

        // 여기서 잰 선의 자리가 화면에 그려진 선과 맞는가 (가운데·크기 모두 1 px 안)
        static bool InkFitOk(string state)
        {
            double c, z;
            return double.TryParse(ProbeField(state, "fit"), System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out c) &&
                   double.TryParse(ProbeField(state, "fitsize"), System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out z) &&
                   c >= 0 && c <= 1.0 && z >= 0 && z <= 1.0;
        }

        static string InkFit(string state) { return ProbeField(state, "fit") + "/" + ProbeField(state, "fitsize"); }

        static bool InkAllSingle(string state)
        {
            string[] parts = ProbeField(state, "strokes").Split(new[] { ',' }, StringSplitOptions.RemoveEmptyEntries);
            return parts.Length > 0 && parts.All(p => p == "1");
        }

        async Task<bool> SelftestInkTool(string source, string dir)
        {
            DocTab tab = null;
            try
            {
                bool ok = true;
                tab = await FlattenTestTab(source, Path.Combine(dir, "ink.pdf"));
                string b0 = await tab.EvalTestAsync(InkBaseJs());
                int bx, by, ibx, iby;
                if (ProbeField(b0, "fits") != "true" || !int.TryParse(ProbeField(b0, "bx"), out bx) || !int.TryParse(ProbeField(b0, "by"), out by) ||
                    !TwoInts(ProbeField(b0, "ink"), out ibx, out iby))
                {
                    SelftestLog("TOOL ink FAILED (no room to draw) " + b0);
                    return false;
                }
                // (1) 도구 줄의 그리기 단추 → 그리기 도구. 편집 층이 생기면서 "획마다 끝내기"가 걸려 있다
                await CdpClick(tab, ibx, iby);
                string s0 = await tab.EvalTestAsync(InkJs("    await until(function () { return ui.getMode() === 15; }, 4000);\n    await wait(700);\n    post(ist());"));
                bool byButton = ProbeField(s0, "mode") == "15";
                if (!byButton) s0 = await tab.EvalTestAsync(InkModeJs(15));
                string room = await tab.EvalTestAsync(InkJs("    post('free=' + [[" + bx + "," + by + "],[" + (bx + 330) + "," + by + "],[" + bx + "," + (by + 230) + "],[" + (bx + 330) + "," + (by + 230) +
                    "]].every(function (p) { return onLayer(p[0], p[1]); }));"));
                bool startOk = ProbeField(s0, "mode") == "15" && ProbeField(s0, "hooked") == "true" && InkCount(s0) == 0 && ProbeField(s0, "dirty") == "false" && ProbeField(room, "free") == "true";
                SelftestLog("TOOL ink start → " + b0 + " → button=" + byButton + " " + s0 + " → " + room + (startOk ? "" : "  FAILED"));
                if (!startOk) ok = false;

                // (2) 획 셋(가로줄 A, 그 아래 가로줄 B, 오른쪽에 네모 D)과 네모 안의 줄 E → 그림 넷, 저마다 획 하나, 고른 것 없음
                //     (전에는 넷이 한 그림이 되었고, 다른 그림의 네모 안에서는 그릴 수 없었다)
                await CdpStroke(tab, bx, by, bx + 120, by);
                string s1 = await tab.EvalTestAsync(InkStateJs());
                await CdpStroke(tab, bx, by + 60, bx + 120, by + 60);
                string s2 = await tab.EvalTestAsync(InkStateJs());
                await CdpStroke(tab, bx + 200, by, bx + 320, by, bx + 320, by + 100, bx + 200, by + 100, bx + 200, by + 3);
                string s3 = await tab.EvalTestAsync(InkStateJs());
                await CdpStroke(tab, bx + 230, by + 50, bx + 290, by + 50);
                string s4 = await tab.EvalTestAsync(InkStateJs());
                string idA = InkNew(s0, s1), idB = InkNew(s1, s2), idD = InkNew(s2, s3), idE = InkNew(s3, s4);
                bool drawOk = InkCount(s1) == 1 && InkCount(s2) == 2 && InkCount(s3) == 3 && InkCount(s4) == 4 && InkAllSingle(s4) && ProbeField(s4, "sel") == "" &&
                              ProbeField(s1, "dirty") == "true" && ProbeField(s4, "drawing") == "0" && idA != "" && idB != "" && idD != "" && idE != "" && InkFitOk(s4);
                SelftestLog("TOOL ink strokes → fit " + InkFit(s4) + " → " + s1 + " → " + s2 + " → " + s3 + " → " + s4 + (drawOk ? "" : "  FAILED"));
                if (!drawOk) { ok = false; return false; }
                int ax, ay, ex, ey, bX, bY;
                if (!InkOn(s4, idA, out ax, out ay) || !InkOn(s4, idE, out ex, out ey) || !InkOn(s4, idB, out bX, out bY))
                {
                    SelftestLog("TOOL ink FAILED (no point on the strokes) " + s4);
                    return false;
                }
                await tab.CaptureShotPublic("18_ink_strokes.png");

                // (3) 마우스를 A 의 선 위에 올리면 테두리 표시가 붙고, 빈 곳으로 치우면 사라진다
                await CdpMouse(tab, "mouseMoved", ax - 20, ay + 25, false);
                await CdpMouse(tab, "mouseMoved", ax, ay, false);
                await Task.Delay(300);
                string h1 = await tab.EvalTestAsync(InkStateJs());
                await tab.CaptureShotPublic("18b_ink_hover.png");
                await CdpMouse(tab, "mouseMoved", ax, ay + 30, false);
                await Task.Delay(300);
                string h2 = await tab.EvalTestAsync(InkStateJs());
                bool hoverOk = ProbeField(h1, "hot") == idA && ProbeField(h1, "hotcls") == "1" && ProbeField(h2, "hot") == "" && ProbeField(h2, "hotcls") == "0";
                // (4) A 의 선을 누른다 → A 만 골라진다 (점이 찍히지 않는다). E 의 선을 누른다(D 의 네모 안) → E 만
                await CdpClick(tab, ax, ay);
                string p1 = await tab.EvalTestAsync(InkStateJs());
                await tab.CaptureShotPublic("19_ink_selected.png");
                await CdpClick(tab, ex, ey);
                string p2 = await tab.EvalTestAsync(InkStateJs());
                // (5) 고른 채 빈 곳을 누른다 (D 의 네모 안, 선이 없는 곳) → 고른 것만 풀린다
                await CdpClick(tab, bx + 215, by + 22);
                string p3 = await tab.EvalTestAsync(InkStateJs());
                // (6) D 의 선을 눌러 고른 뒤, 그 네모 안에 있는 E 의 선을 누른다 → E 로 바뀐다
                await CdpClick(tab, bx + 260, by);
                string p4 = await tab.EvalTestAsync(InkStateJs());
                await CdpClick(tab, ex, ey);
                await Task.Delay(200);
                string p5 = await tab.EvalTestAsync(InkStateJs());
                // (7) Ctrl 을 누른 채 A 의 선 → A 와 E 둘 다. Ctrl 을 누른 채 E 의 선 → E 가 빠진다
                await CdpClickMod(tab, ax, ay, 2);
                string p6 = await tab.EvalTestAsync(InkStateJs());
                await CdpClickMod(tab, ex, ey, 2);
                await Task.Delay(200);
                string p7 = await tab.EvalTestAsync(InkStateJs());
                var both = new HashSet<string>(ProbeField(p6, "sel").Split(','));
                bool pickOk = ProbeField(p1, "sel") == idA && InkCount(p1) == 4 && ProbeField(p2, "sel") == idE && ProbeField(p3, "sel") == "" && InkCount(p3) == 4 &&
                              ProbeField(p4, "sel") == idD && ProbeField(p5, "sel") == idE && both.Count == 2 && both.Contains(idA) && both.Contains(idE) &&
                              ProbeField(p7, "sel") == idA && InkCount(p7) == 4 && ProbeField(p7, "pend") == "";
                SelftestLog("TOOL ink pick → hover " + ProbeField(h1, "hot") + "/" + ProbeField(h1, "hotcls") + " off " + ProbeField(h2, "hot") + "/" + ProbeField(h2, "hotcls") +
                    " → A " + ProbeField(p1, "sel") + " n=" + InkCount(p1) + " → E " + ProbeField(p2, "sel") + " → empty '" + ProbeField(p3, "sel") + "' n=" + InkCount(p3) +
                    " → D " + ProbeField(p4, "sel") + " → E inside D's frame " + ProbeField(p5, "sel") + " → ctrl+A " + ProbeField(p6, "sel") + " → ctrl+E " + ProbeField(p7, "sel") +
                    (hoverOk && pickOk ? "" : "  FAILED"));
                if (!hoverOk || !pickOk) ok = false;

                // (8) 고른 것을 풀고, B 의 선 위에서 끌기 시작한다 → 새 획 F 가 그어진다 (B 가 골라지지 않는다)
                await CdpClick(tab, bx + 60, by + 150);
                string d0 = await tab.EvalTestAsync(InkStateJs());
                await CdpStroke(tab, bX, bY, bX, bY + 25, bX, bY + 50);
                string d1 = await tab.EvalTestAsync(InkStateJs());
                string idF = InkNew(d0, d1);
                // (9) Ctrl+Z → F 가 빠진다, Ctrl+Y → 돌아온다
                await CdpKey(tab, "z", "KeyZ", 90, 2);
                string d2 = await tab.EvalTestAsync(InkStateJs());
                await CdpKey(tab, "y", "KeyY", 89, 2);
                string d3 = await tab.EvalTestAsync(InkStateJs());
                // (10) A 를 고르고 → 를 누른다 → A 만 오른쪽으로 조금 옮겨지고, 화면은 그대로다 (쪽이 넘어가지 않는다). Ctrl+→ → 더 크게 옮겨진다.
                //      Ctrl+Z → 제자리. Delete → A 만 지워진다, Ctrl+Z → 돌아온다
                await CdpClick(tab, ax, ay);
                string d4 = await tab.EvalTestAsync(InkStateJs());
                string scrollJs = InkJs("    var vc = document.getElementById('viewerContainer');\n    post('top=' + Math.round(vc.scrollTop) + ',left=' + Math.round(vc.scrollLeft) + ',page=' + app.page);");
                string w0 = await tab.EvalTestAsync(scrollJs);
                await CdpKey(tab, "ArrowRight", "ArrowRight", 39, 0);
                await Task.Delay(300);
                string d4a = await tab.EvalTestAsync(InkStateJs());
                string w1 = await tab.EvalTestAsync(scrollJs);
                await CdpKey(tab, "ArrowRight", "ArrowRight", 39, 2);
                await Task.Delay(300);
                string d4c = await tab.EvalTestAsync(InkStateJs());
                string w2 = await tab.EvalTestAsync(scrollJs);
                await Task.Delay(1300);      // (글쇠로 옮긴 것은 1초 뒤에야 되돌리기 목록에 들어간다)
                await CdpKey(tab, "z", "KeyZ", 90, 2);
                string d4b = await tab.EvalTestAsync(InkStateJs());
                await CdpKey(tab, "Delete", "Delete", 46, 0);
                string d5 = await tab.EvalTestAsync(InkStateJs());
                await CdpKey(tab, "z", "KeyZ", 90, 2);
                string d6 = await tab.EvalTestAsync(InkStateJs());
                int[] aBox0, aBox1, aBox2, aBox3, bBox0, bBox1;
                bool keyOk = InkBox(d4, idA, out aBox0) & InkBox(d4a, idA, out aBox1) & InkBox(d4c, idA, out aBox3) & InkBox(d4b, idA, out aBox2) & InkBox(d4, idB, out bBox0) & InkBox(d4c, idB, out bBox1);
                keyOk = keyOk && aBox1[0] - aBox0[0] >= 1 && aBox1[0] - aBox0[0] <= 3 && aBox1[1] == aBox0[1] && aBox3[0] - aBox1[0] >= 6 && aBox3[0] - aBox1[0] <= 16 && aBox3[1] == aBox0[1] &&
                        aBox2[0] == aBox0[0] && aBox2[1] == aBox0[1] && bBox1[0] == bBox0[0] && bBox1[1] == bBox0[1] && w1 == w0 && w2 == w0 && w0.Contains("page=1") &&
                        ProbeField(d4a, "sel") == idA && ProbeField(d4c, "sel") == idA && ProbeField(d4b, "sel") == idA && InkFitOk(d4a) && InkFitOk(d4c) && InkFitOk(d4b);
                bool editOk = ProbeField(d0, "sel") == "" && InkCount(d0) == 4 && InkCount(d1) == 5 && idF != "" && ProbeField(d1, "sel") == "" && InkAllSingle(d1) && InkFitOk(d1) &&
                              InkCount(d2) == 4 && !InkIds(d2).Contains(idF) && InkCount(d3) == 5 && InkIds(d3).Contains(idF) &&
                              ProbeField(d4, "sel") == idA && InkCount(d5) == 4 && !InkIds(d5).Contains(idA) && InkIds(d5).Contains(idB) && InkCount(d6) == 5 && InkIds(d6).Contains(idA);
                SelftestLog("TOOL ink edit → cleared '" + ProbeField(d0, "sel") + "' → drag from B's line n=" + InkCount(d1) + " sel='" + ProbeField(d1, "sel") + "' → undo n=" + InkCount(d2) +
                    " → redo n=" + InkCount(d3) + " → A selected " + (ProbeField(d4, "sel") == idA) + " → delete n=" + InkCount(d5) + " → undo n=" + InkCount(d6) + (editOk ? "" : "  FAILED"));
                SelftestLog("TOOL ink keys → arrow " + ProbeField(d4, "box_" + idA) + " → " + ProbeField(d4a, "box_" + idA) + " → ctrl+arrow " + ProbeField(d4c, "box_" + idA) + " → undo " + ProbeField(d4b, "box_" + idA) +
                    " view " + w0 + " → " + w1 + " → " + w2 + " fit " + InkFit(d4c) + (keyOk ? "" : "  FAILED"));
                if (!editOk || !keyOk) ok = false;

                // (11) 고른 그림은 네모 안을 잡아 끌면 옮겨진다: D 를 고르고 네모 안 빈 곳을 (30, 20) 끈다 → D 만 그만큼 옮겨진다
                //      (고른 것이 있든 없든 풀어 두려면 Esc: 고른 것이 없을 때 빈 곳을 누르면 점이 찍힌다)
                await CdpKey(tab, "Escape", "Escape", 27, 0);
                await CdpClick(tab, bx + 260, by);
                string m0 = await tab.EvalTestAsync(InkStateJs());
                // 끄는 동안 PDF.js 는 편집기의 자리만 바꾸고 선의 좌표는 놓을 때 바꾼다. 끄는 중에 선의 자리를 재어 두면(창 끝으로 끌어 화면이 굴러갈 때
                // 마우스 아래를 다시 재던 것) 놓은 뒤에도 끌기 전 자리로 알게 된다 → (가) 누른 채 굴러가도 재지 않고, (나) 끄는 중에 쟀더라도 놓은 뒤에는 다시 잰다
                await CdpMouse(tab, "mouseMoved", bx + 215, by + 22, false);
                string dk0 = await tab.EvalTestAsync(InkJs("    window.__pkInk.list(1);\n    var e = ui.getEditor('" + idD + "');\n    post('key=' + (e && e.__pkGeom ? e.__pkGeom.key : '-'));"));
                await CdpMouse(tab, "mousePressed", bx + 215, by + 22, true);
                await CdpMouse(tab, "mouseMoved", bx + 230, by + 32, true);
                await CdpMouse(tab, "mouseMoved", bx + 245, by + 42, true);
                string dk1 = await tab.EvalTestAsync(InkJs("    var e = ui.getEditor('" + idD + @"');
    document.getElementById('viewerContainer').dispatchEvent(new Event('scroll'));
    await wait(250);
    var key = e && e.__pkGeom ? e.__pkGeom.key : '-';
    window.__pkInk.list(1);
    post('key=' + key + ';xy=' + e.x + '/' + e.y + ';ob=' + Array.prototype.join.call(e._drawOutlines.box, ','));"));
                await CdpMouse(tab, "mouseReleased", bx + 245, by + 42, true);
                await Task.Delay(150);
                string m1 = await tab.EvalTestAsync(InkStateJs());
                string dk2 = await tab.EvalTestAsync(InkJs("    var e = ui.getEditor('" + idD + "');\n    post('xy=' + e.x + '/' + e.y + ';ob=' + Array.prototype.join.call(e._drawOutlines.box, ',') + ';key=' + (e.__pkGeom ? e.__pkGeom.key : '-'));"));
                bool dragQuiet = ProbeField(dk0, "key").Length > 1 && ProbeField(dk1, "key") == ProbeField(dk0, "key");        // (가)
                bool dragSame = ProbeField(dk1, "xy") != "" && ProbeField(dk1, "xy") == ProbeField(dk2, "xy");               // 놓을 때 자리 값이 한 자리도 안 바뀌었는가 (그때 옛 자리로 남던 것이다)
                // (나) 선의 좌표와 함께 바뀌는 윤곽 상자가 놓을 때 바뀌었고, 재어 둔 것의 열쇠가 그 상자를 따라간다 (자리 값이 그대로여도 다시 재게 된다)
                bool dragKey = ProbeField(dk1, "ob") != "" && ProbeField(dk2, "ob") != "" && ProbeField(dk1, "ob") != ProbeField(dk2, "ob") && ProbeField(dk2, "key").EndsWith("|" + ProbeField(dk2, "ob"));
                int[] dBox0, dBox1, eBox0, eBox1;
                bool moveOk = InkBox(m0, idD, out dBox0) & InkBox(m1, idD, out dBox1) & InkBox(m0, idE, out eBox0) & InkBox(m1, idE, out eBox1);
                moveOk = moveOk && ProbeField(m0, "sel") == idD && InkCount(m1) == 5 && Math.Abs(dBox1[0] - dBox0[0] - 30) <= 3 && Math.Abs(dBox1[1] - dBox0[1] - 20) <= 3 &&
                         eBox1[0] == eBox0[0] && eBox1[1] == eBox0[1] && InkFitOk(m1) && dragQuiet && dragKey;
                // (12) 아무것도 고르지 않은 채 빈 곳을 누르면 PDF.js 대로 점이 찍힌다 (그것도 따로 된 그림 하나) → Ctrl+Z 로 지운다
                await CdpClick(tab, bx + 60, by + 150);
                string m2 = await tab.EvalTestAsync(InkStateJs());
                await CdpClick(tab, bx + 60, by + 190);
                string m3 = await tab.EvalTestAsync(InkStateJs());
                await CdpKey(tab, "z", "KeyZ", 90, 2);
                string m4 = await tab.EvalTestAsync(InkStateJs());
                bool dotOk = InkCount(m0) == 5 && ProbeField(m2, "sel") == "" && InkCount(m2) == 5 && InkCount(m3) == 6 && InkAllSingle(m3) && ProbeField(m3, "sel") == "" && InkCount(m4) == 5;
                SelftestLog("TOOL ink move → D " + ProbeField(m0, "box_" + idD) + " → " + ProbeField(m1, "box_" + idD) + " E " + ProbeField(m0, "box_" + idE) + " → " + ProbeField(m1, "box_" + idE) +
                    " fit " + InkFit(m1) + " (measured while dragging " + !dragQuiet + ", re-measured after release " + dragKey + ", same place value " + dragSame + ") → dot n=" + InkCount(m2) + "/" + InkCount(m3) + "/" + InkCount(m4) + (moveOk && dotOk ? "" : "  FAILED"));
                if (!moveOk || !dotOk) ok = false;

                // (12-2) 선에서 끌기 시작해 첫 움직임에 바로 고른 그림의 네모 안으로 들어가도 획이 엉뚱한 데로 튀지 않는다.
                //        D 의 네모 바로 왼쪽에 짧은 획 G 를 긋고, D 를 고른 뒤, G 의 끝에서 누른 채 한 번에 D 의 네모 안으로 옮긴다 → 새 획은 그 사이에만 있다
                int[] gD;
                int dOnX = 0, dOnY = 0;
                bool hopOk = InkBox(m4, idD, out gD) && InkOn(m4, idD, out dOnX, out dOnY);
                string g0 = "", g1 = "", g2 = "", g3 = "", idG = "", idG2 = "";
                if (hopOk)
                {
                    int gy = gD[1] + 25;
                    await CdpStroke(tab, gD[0] - 30, gy, gD[0] - 18, gy, gD[0] - 6, gy);
                    g0 = await tab.EvalTestAsync(InkStateJs());
                    idG = InkNew(m4, g0);
                    await CdpClick(tab, dOnX, dOnY);
                    g1 = await tab.EvalTestAsync(InkStateJs());
                    await CdpMouse(tab, "mouseMoved", gD[0] - 8, gy, false);
                    await CdpMouse(tab, "mousePressed", gD[0] - 8, gy, true);
                    await CdpMouse(tab, "mouseMoved", gD[0] + 12, gy, true);
                    await CdpMouse(tab, "mouseMoved", gD[0] + 30, gy, true);
                    await CdpMouse(tab, "mouseReleased", gD[0] + 30, gy, true);
                    await Task.Delay(150);
                    g2 = await tab.EvalTestAsync(InkStateJs());
                    idG2 = InkNew(g1, g2);
                    await CdpKey(tab, "z", "KeyZ", 90, 2);
                    await CdpKey(tab, "z", "KeyZ", 90, 2);
                    g3 = await tab.EvalTestAsync(InkStateJs());
                    int[] g2Box;
                    hopOk = idG != "" && InkCount(g0) == 6 && ProbeField(g1, "sel") == idD && idG2 != "" && InkCount(g2) == 7 && ProbeField(g2, "sel") == "" && InkAllSingle(g2) && InkFitOk(g2) &&
                            InkBox(g2, idG2, out g2Box) && g2Box[0] >= gD[0] - 20 && g2Box[2] <= gD[0] + 42 && g2Box[1] >= gy - 12 && g2Box[3] <= gy + 12 &&
                            InkCount(g3) == 5 && !InkIds(g3).Contains(idG) && !InkIds(g3).Contains(idG2) && InkIds(g3).Contains(idD);
                }
                SelftestLog("TOOL ink hop → G n=" + InkCount(g0) + " → D selected " + (g1 != "" && ProbeField(g1, "sel") == idD) + " → stroke from G's end into D's frame n=" + InkCount(g2) +
                    " box " + (idG2 == "" ? "-" : ProbeField(g2, "box_" + idG2)) + " (D " + ProbeField(m4, "box_" + idD) + ") → undo twice n=" + InkCount(g3) + (hopOk ? "" : "  FAILED"));
                if (!hopOk) ok = false;

                // (13) 저장하고 다시 열면: 그림마다 주석 하나(획 하나씩)로 들어가 있고, 그리기 도구에서 저장된 것도 하나씩 잡힌다
                await FlattenSaveAndReload(tab);
                string v0 = await tab.EvalTestAsync(InkJs(@"
    var page = await app.pdfDocument.getPage(1), anns = (await page.getAnnotations()).filter(function (a) { return a.subtype === 'Ink'; });
    post('ink=' + anns.length + ';lists=' + anns.map(function (a) { return a.inkLists.length; }).join(',') + ';dirty=' + !!window.__hostDirty);"));
                string v1 = await tab.EvalTestAsync(InkJs(@"
    app.eventBus.dispatch('switchannotationeditormode', { source: app, mode: 15 });
    await until(function () { return ui.getMode() === 15 && window.__pkInk.list(1).length === 5; }, 8000);
    await wait(600);
    post(pickable() + ';' + ist());"));
                string idS = ProbeField(v1, "pick");
                int sx = 0, sy = 0;
                bool savedOk = ProbeField(v0, "ink") == "5" && ProbeField(v0, "lists") == "1,1,1,1,1" && ProbeField(v0, "dirty") == "false" && InkFitOk(v1) &&
                               InkCount(v1) == 5 && ProbeField(v1, "saved") == "5" && InkAllSingle(v1) && ProbeField(v1, "sel") == "" && idS != "" && TwoInts(ProbeField(v1, "pickAt"), out sx, out sy);
                string v2 = "";
                if (savedOk)
                {
                    await CdpClick(tab, sx, sy);
                    v2 = await tab.EvalTestAsync(InkStateJs());
                    savedOk = ProbeField(v2, "sel") == idS && InkCount(v2) == 5;
                }
                await tab.CaptureShotPublic("21_ink_reopened.png");
                SelftestLog("TOOL ink saved → " + v0 + " → reopened n=" + InkCount(v1) + " saved=" + ProbeField(v1, "saved") + " strokes=" + ProbeField(v1, "strokes") +
                    " → picked " + (v2 == "" ? "(skipped)" : ProbeField(v2, "sel")) + " fit " + InkFit(v1) + (savedOk ? "" : "  FAILED"));
                if (!savedOk) ok = false;

                // (13-2) 배율을 바꿔도 (137%) 선이 그려진 자리에서 잡힌다
                string z0 = await tab.EvalTestAsync(InkJs(@"
    ui.unselectAll();
    app.pdfViewer.currentScaleValue = '1.37';
    await wait(1200);
    app.page = 1;
    await until(function () { return drawn(5); }, 8000);
    await wait(600);
    post(pickable() + ';scale=' + app.pdfViewer.currentScale + ';' + ist());"));
                string idZ = ProbeField(z0, "pick"), z1 = "";
                int zx = 0, zy = 0;
                bool zoomOk = idZ != "" && TwoInts(ProbeField(z0, "pickAt"), out zx, out zy) && InkCount(z0) == 5 && InkFitOk(z0);
                if (zoomOk)
                {
                    await CdpClick(tab, zx, zy);
                    z1 = await tab.EvalTestAsync(InkStateJs());
                    zoomOk = ProbeField(z1, "sel") == idZ && InkCount(z1) == 5;
                }
                SelftestLog("TOOL ink zoomed → scale " + ProbeField(z0, "scale") + " fit " + InkFit(z0) + " → picked " + (idZ != "" && ProbeField(z1, "sel") == idZ) + " at " + ProbeField(z0, "pickAt") + (zoomOk ? "" : "  FAILED"));
                if (!zoomOk) ok = false;

                // (14) 화면을 90도 돌려도 (배율이 자동이라 함께 바뀐다) 그림이 제자리에 그려지고, 선을 눌러 고르고, 돌린 화면에서 그은 획도 그은 자리에서 잡힌다
                string r0 = await tab.EvalTestAsync(InkJs(@"
    ui.unselectAll();
    app.pdfViewer.currentScaleValue = 'auto';
    await wait(1200);
    app.pdfViewer.pagesRotation = 90;
    await wait(1500);
    app.page = 1;
    await until(function () { return drawn(5); }, 8000);
    await wait(600);
    var pv = app.pdfViewer.getPageView(0), r = pv.div.getBoundingClientRect(), box = document.getElementById('viewerContainer').getBoundingClientRect();
    // 돌린 쪽에서 선이 지나가지 않는 가로 띠를 찾는다 (새 획을 그을 자리)
    var x0 = Math.round(Math.max(r.left, box.left) + 60), spot = '';
    for (var y = Math.round(Math.max(r.top, box.top) + 40); y < Math.min(r.bottom, box.bottom, innerHeight) - 40 && !spot; y += 10) {
      var clear = true;
      for (var x = x0 - 10; x <= x0 + 110 && clear; x += 5) clear = onLayer(x, y) && window.__pkInk.at(1, x, y) === '' && window.__pkInk.at(1, x, y - 8) === '' && window.__pkInk.at(1, x, y + 8) === '';
      if (clear) spot = x0 + ',' + y;
    }
    post('spot=' + spot + ';' + pickable() + ';rot=' + app.pdfViewer.pagesRotation + ';' + ist());"));
                int rx = 0, ry = 0, qx = 0, qy = 0;
                string idP = ProbeField(r0, "pick");
                await tab.CaptureShotPublic("22_ink_rot90.png");
                bool rotOk = ProbeField(r0, "rot") == "90" && InkCount(r0) == 5 && InkFitOk(r0) && idP != "" && TwoInts(ProbeField(r0, "spot"), out rx, out ry) && TwoInts(ProbeField(r0, "pickAt"), out qx, out qy);
                string r1 = "", r2 = "", r3 = "", r4 = "", idR = "", idR2 = "";
                if (rotOk)
                {
                    await CdpClick(tab, qx, qy);
                    r1 = await tab.EvalTestAsync(InkStateJs());
                    await CdpStroke(tab, rx, ry, rx + 20, ry, rx + 40, ry);
                    r2 = await tab.EvalTestAsync(InkStateJs());
                    idR = InkNew(r1, r2);
                    await CdpClick(tab, rx + 20, ry);
                    r3 = await tab.EvalTestAsync(InkStateJs());
                    // (R 을 고른 채 빈 곳에서 끌면 고른 것이 풀리고 둘째 획 R2 가 그어진다)
                    await CdpStroke(tab, rx + 60, ry, rx + 80, ry, rx + 100, ry);
                    r4 = await tab.EvalTestAsync(InkStateJs());
                    idR2 = InkNew(r3, r4);
                    rotOk = ProbeField(r1, "sel") == idP && InkCount(r2) == 6 && idR != "" && ProbeField(r2, "sel") == "" && InkFitOk(r2) && ProbeField(r3, "sel") == idR && InkCount(r3) == 6 &&
                            InkCount(r4) == 7 && idR2 != "" && ProbeField(r4, "sel") == "" && InkAllSingle(r4) && InkFitOk(r4);
                }
                SelftestLog("TOOL ink rotated → " + ProbeField(r0, "spot") + " rot=" + ProbeField(r0, "rot") + " n=" + InkCount(r0) + " fit " + InkFit(r0) + " → picked " + (idP != "" && ProbeField(r1, "sel") == idP) + " (" + idP + " / '" + ProbeField(r1, "sel") + "') at " + ProbeField(r0, "pickAt") +
                    " → drew n=" + InkCount(r2) + " sel='" + ProbeField(r2, "sel") + "' fit " + InkFit(r2) + " → picked the new one " + (idR != "" && ProbeField(r3, "sel") == idR) + " → second stroke n=" + InkCount(r4) + " sel='" + ProbeField(r4, "sel") + "'" + (rotOk ? "" : "  FAILED"));
                if (!rotOk) ok = false;

                // (14-2) 쪽이 화면에서 멀어져 버려졌다가(편집 층도 함께) 방향이 바뀐 뒤 다시 그려져도 그림이 제자리에, 제 모양으로 그려진다
                string k0 = await tab.EvalTestAsync(InkJs(@"
    ui.unselectAll();
    app.pdfViewer.getPageView(0).destroy();
    await wait(200);
    var left = window.__pkInk.list(1).filter(function (e) { return e.svg; }).length;
    app.pdfViewer.pagesRotation = 180;
    await wait(1500);
    app.page = 1;
    app.pdfViewer.update();
    await until(function () { return drawn(7); }, 8000);
    await wait(600);
    post('left=' + left + ';rot=' + app.pdfViewer.pagesRotation + ';' + ist());"));
                await tab.CaptureShotPublic("23_ink_rot180.png");
                bool rebuiltOk = ProbeField(k0, "left") == "0" && ProbeField(k0, "rot") == "180" && InkCount(k0) == 7 && InkAllSingle(k0) && InkFitOk(k0);
                SelftestLog("TOOL ink rebuilt → drawn while the page was dropped " + ProbeField(k0, "left") + " → rot=" + ProbeField(k0, "rot") + " n=" + InkCount(k0) + " fit " + InkFit(k0) + (rebuiltOk ? "" : "  FAILED"));
                if (!rebuiltOk) ok = false;

                // (14-3) 쪽이 다시 그려졌다고 되돌리기 목록이 불어나지 않는다: 저장 뒤에 그은 것은 R, R2 둘뿐이므로
                //        Ctrl+Z 세 번 → 둘만 빠지고(셋째는 할 일이 없다), Ctrl+Y 한 번 → 먼저 그은 R 이 돌아온다 (R2 가 돌아오면 목록에 같은 것이 두 번 들어 있었던 것이다).
                //        방향을 한 번 더 돌린 뒤(270도) Ctrl+Y → R2 가 지금 방향에 맞게 그려진다
                await CdpKey(tab, "z", "KeyZ", 90, 2);
                await CdpKey(tab, "z", "KeyZ", 90, 2);
                await CdpKey(tab, "z", "KeyZ", 90, 2);
                string k1 = await tab.EvalTestAsync(InkStateJs());
                await CdpKey(tab, "y", "KeyY", 89, 2);
                string k2 = await tab.EvalTestAsync(InkStateJs());
                string k3 = await tab.EvalTestAsync(InkJs(@"
    app.pdfViewer.pagesRotation = 270;
    await wait(1500);
    app.page = 1;
    await until(function () { return drawn(6); }, 8000);
    await wait(600);
    post('rot=' + app.pdfViewer.pagesRotation + ';' + ist());"));
                await CdpKey(tab, "y", "KeyY", 89, 2);
                string k4 = await tab.EvalTestAsync(InkJs("    await until(function () { return drawn(7); }, 4000);\n    await wait(400);\n    post(ist());"));
                await tab.CaptureShotPublic("24_ink_rot270.png");
                bool undoOk = idR != "" && idR2 != "" && InkCount(k1) == 5 && !InkIds(k1).Contains(idR) && !InkIds(k1).Contains(idR2) &&
                              InkCount(k2) == 6 && InkIds(k2).Contains(idR) && !InkIds(k2).Contains(idR2) && InkFitOk(k2) &&
                              ProbeField(k3, "rot") == "270" && InkCount(k3) == 6 && InkFitOk(k3) && InkCount(k4) == 7 && InkIds(k4).Contains(idR2) && InkAllSingle(k4) && InkFitOk(k4);
                SelftestLog("TOOL ink undo list → three undos n=" + InkCount(k1) + " → redo n=" + InkCount(k2) + " first stroke back " + InkIds(k2).Contains(idR) + " second " + InkIds(k2).Contains(idR2) + " fit " + InkFit(k2) +
                    " → rot=" + ProbeField(k3, "rot") + " fit " + InkFit(k3) + " → redo n=" + InkCount(k4) + " fit " + InkFit(k4) + (undoOk ? "" : "  FAILED"));
                if (!undoOk) ok = false;

                // (15) 글자 넣기 도구: 그림의 네모 안이라도 선이 아닌 곳을 누르면 글상자가 생기고(그림이 가로채지 않는다), 선을 누르면 그 그림이 골라진다.
                //      형광펜 도구에서도 선을 누르면 골라진다
                string t0 = await tab.EvalTestAsync(InkJs(@"
    ui.unselectAll();
    app.pdfViewer.pagesRotation = 0;
    await wait(1500);
    app.page = 1;
    await until(function () { return drawn(7); }, 8000);
    app.eventBus.dispatch('switchannotationeditormode', { source: app, mode: 3 });
    await until(function () { return ui.getMode() === 3; }, 5000);
    await wait(700);
    // 네모가 가장 큰 그림(D)과, 그 네모 안에서 선이 지나가지 않는 점
    var l = window.__pkInk.list(1), big = null, spot = '';
    l.forEach(function (e) { var a = (e.box[2] - e.box[0]) * (e.box[3] - e.box[1]); if (!big || a > big.a) big = { a: a, e: e }; });
    var b = big.e.box;
    for (var y = b[1] + 14; y < b[3] - 14 && !spot; y += 6) for (var x = b[0] + 14; x < b[2] - 14 && !spot; x += 6) {
      var free = onLayer(x, y);
      for (var dx = -8; dx <= 8 && free; dx += 8) for (var dy = -8; dy <= 8 && free; dy += 8) free = window.__pkInk.at(1, x + dx, y + dy) === '';
      if (free) spot = x + ',' + y;
    }
    post('big=' + big.e.id + ';spot=' + spot + ';' + ist());"));
                string idBig = ProbeField(t0, "big");
                int tx = 0, ty = 0, lx = 0, ly = 0;
                bool textOk = ProbeField(t0, "mode") == "3" && InkCount(t0) == 7 && InkFitOk(t0) && TwoInts(ProbeField(t0, "spot"), out tx, out ty) && InkOn(t0, idBig, out lx, out ly);
                string t1 = "", t2 = "", t3 = "", t4 = "", t5 = "";
                if (textOk)
                {
                    await CdpClick(tab, tx, ty);
                    t1 = await tab.EvalTestAsync(InkStateJs());
                    await CdpKey(tab, "Escape", "Escape", 27, 0);
                    t2 = await tab.EvalTestAsync(InkStateJs());
                    await CdpClick(tab, lx, ly);
                    t3 = await tab.EvalTestAsync(InkJs("    await until(function () { return ui.getMode() === 15; }, 4000);\n    await wait(400);\n    post(ist());"));
                    t4 = await tab.EvalTestAsync(InkModeJs(9));
                    await CdpClick(tab, lx, ly);
                    t5 = await tab.EvalTestAsync(InkJs("    await until(function () { return ui.getMode() === 15; }, 4000);\n    await wait(400);\n    post(ist());"));
                    textOk = ProbeField(t1, "free") == "1" && ProbeField(t1, "sel") == "" && ProbeField(t1, "mode") == "3" && ProbeField(t2, "free") == "0" &&
                             ProbeField(t3, "sel") == idBig && ProbeField(t3, "mode") == "15" && ProbeField(t4, "mode") == "9" && ProbeField(t4, "sel") == "" &&
                             ProbeField(t5, "sel") == idBig && ProbeField(t5, "mode") == "15" && InkCount(t5) == 7;
                }
                SelftestLog("TOOL ink other tools → " + ProbeField(t0, "spot") + " in " + idBig + " → text box free=" + ProbeField(t1, "free") + " sel='" + ProbeField(t1, "sel") + "' → Esc free=" + ProbeField(t2, "free") +
                    " → line in text tool: sel=" + (ProbeField(t3, "sel") == idBig) + " mode=" + ProbeField(t3, "mode") + " → highlight tool mode=" + ProbeField(t4, "mode") +
                    " → line: sel=" + (ProbeField(t5, "sel") == idBig) + " mode=" + ProbeField(t5, "mode") + (textOk ? "" : "  FAILED"));
                if (!textOk) ok = false;
                await tab.CaptureShotPublic("20_ink_done.png");
                // (16) 어느 단계에서도 쪽 전체에 브라우저의 초점 테두리(검은 틀)가 보이지 않았다.
                //      (글쇠를 누른 뒤 그림을 골랐다가 빈 곳을 눌러 풀면 초점이 쪽 크기의 편집 층으로 간다: m2 가 그 경우다)
                var ringAt = new List<string>();
                bool ringOk = ProbeField(m2, "act").Contains("annotationEditorLayer");
                foreach (var kv in new[] { new[] { "s4", s4 }, new[] { "p1", p1 }, new[] { "p3", p3 }, new[] { "p7", p7 }, new[] { "d1", d1 }, new[] { "d2", d2 }, new[] { "d4", d4 }, new[] { "d4c", d4c }, new[] { "d5", d5 }, new[] { "d6", d6 },
                                           new[] { "m0", m0 }, new[] { "m1", m1 }, new[] { "m2", m2 }, new[] { "m4", m4 }, new[] { "v1", v1 }, new[] { "v2", v2 }, new[] { "z0", z0 }, new[] { "z1", z1 }, new[] { "r0", r0 }, new[] { "r1", r1 },
                                           new[] { "r3", r3 }, new[] { "r4", r4 }, new[] { "k0", k0 }, new[] { "k2", k2 }, new[] { "k4", k4 }, new[] { "g2", g2 }, new[] { "g3", g3 }, new[] { "t0", t0 }, new[] { "t3", t3 }, new[] { "t5", t5 } })
                {
                    if (kv[1] == "") continue;
                    if (ProbeField(kv[1], "ring") != "0") { ringOk = false; ringAt.Add(kv[0] + ":" + ProbeField(kv[1], "act")); }
                }
                SelftestLog("TOOL ink focus ring → " + (ringAt.Count == 0 ? "none" : string.Join(" ", ringAt.ToArray())) + " (after keys + deselect the focus is on " + ProbeField(m2, "act") + ")" + (ringOk ? "" : "  FAILED"));
                if (!ringOk) ok = false;
                SelftestLog("TOOL ink " + (ok ? "OK" : "FAILED"));
                return ok;
            }
            catch (Exception ex)
            {
                SelftestLog("TOOL ink FAILED " + ex.Message);
                return false;
            }
            finally { try { if (tab != null && docs.Contains(tab)) RemoveTab(tab); } catch { } }
        }

        async Task<DocTab> FlattenTestTab(string source, string target)
        {
            File.Copy(source, target, true);
            var tab = await NewTab(target);
            await WithTimeout(ExpectReady(tab), 30000);
            await Task.Delay(500);
            return tab;
        }

        // 다음 "준비됨" 신호를 기다릴 작업. 신호를 일으키는 일을 하기 전에 받아 두어야 한다 (신호가 오면 칸이 비워지므로)
        static Task<bool> ExpectReady(DocTab tab)
        {
            var tcs = new TaskCompletionSource<bool>();
            tab.ReadyTcs = tcs;
            return tcs.Task;
        }

        static Task<string> ExpectSaved(DocTab tab)
        {
            var tcs = new TaskCompletionSource<string>();
            tab.SavedTcs = tcs;
            return tcs.Task;
        }

        async Task FlattenSaveAndReload(DocTab tab)
        {
            Task<string> saved = ExpectSaved(tab);
            tab.RequestSave();
            await WithTimeout(saved, 30000);
            await Task.Delay(300);
            Task<bool> ready = ExpectReady(tab);
            tab.NavigateTo(tab.DocPath);
            await WithTimeout(ready, 30000);
            await Task.Delay(500);
        }

        async Task<string> FlattenProbeAfter(DocTab tab, Task<bool> ready)
        {
            await WithTimeout(ready, 30000);
            await Task.Delay(500);
            return await tab.EvalTestAsync(FlattenProbeJs);
        }

        async Task<bool> SelftestFlatten(DocTab back)
        {
            bool ok = true;
            string dir = Path.Combine(SelftestDir, "flatten");
            DocTab tab = null;
            try
            {
                Directory.CreateDirectory(dir);
                string source = back.DocPath;

                // (가) 자동: 저장만 해도 서명·그림이 쪽 내용이 된다
                Flatten.TestOverride = true;
                tab = await FlattenTestTab(source, Path.Combine(dir, "auto.pdf"));
                string seeded = await tab.EvalTestAsync(FlattenSeedJs);
                await FlattenSaveAndReload(tab);
                string auto = await tab.EvalTestAsync(FlattenProbeJs);
                SelftestLog("TOOL flatten auto → " + seeded + " → " + auto);
                if (!FlattenBaked(auto)) ok = false;
                int baseRotate;
                int.TryParse(ProbeField(auto, "rot"), out baseRotate);
                RemoveTab(tab);

                // (나) 자동을 끄면 주석으로 남고, 도구로 박아 넣으면 쪽 내용이 된다. 한 번 더 하면 할 것이 없고 파일도 그대로다
                Flatten.TestOverride = false;
                tab = await FlattenTestTab(source, Path.Combine(dir, "tool.pdf"));
                await tab.EvalTestAsync(FlattenSeedJs);
                await FlattenSaveAndReload(tab);
                string before = await tab.EvalTestAsync(FlattenProbeJs);
                SelftestLog("TOOL flatten off → " + before);
                if (!FlattenStillAnnotations(before)) ok = false;
                Task<bool> reloaded = ExpectReady(tab);
                FlattenOutcome first = await tab.FlattenAsync("sign");
                string after = first.Done > 0 ? await FlattenProbeAfter(tab, reloaded) : "(not reloaded)";
                SelftestLog("TOOL flatten tool → done=" + first.Done + " skipped=" + first.Skipped + " error=" + first.Error + " → " + after);
                if (first.Done != 2 || !FlattenBaked(after)) ok = false;
                long len = new FileInfo(tab.DocPath).Length;
                DateTime stamp = File.GetLastWriteTimeUtc(tab.DocPath);
                FlattenOutcome second = await tab.FlattenAsync("all");
                bool untouched = new FileInfo(tab.DocPath).Length == len && File.GetLastWriteTimeUtc(tab.DocPath) == stamp;
                SelftestLog("TOOL flatten again → done=" + second.Done + " skipped=" + second.Skipped + " file untouched=" + untouched);
                if (second.Done != 0 || !untouched) ok = false;
                RemoveTab(tab);

                // (라) 주석으로 저장돼 있던 서명을 옮겨서 저장하면 그 서명이 새 자리에 박힌다. 건드리지 않은 그림은 주석으로 남는다
                Flatten.TestOverride = false;
                tab = await FlattenTestTab(source, Path.Combine(dir, "moved.pdf"));
                await tab.EvalTestAsync(FlattenSeedJs);
                await FlattenSaveAndReload(tab);
                Flatten.TestOverride = true;
                tab.SendFlattenSetting();
                string movedId = await tab.EvalTestAsync(FlattenMoveJs);
                await FlattenSaveAndReload(tab);
                string moved = await tab.EvalTestAsync(FlattenProbeJs);
                SelftestLog("TOOL flatten moved → " + movedId + " → " + moved);
                if (StampCount(moved) != 1 || ColorNear(ProbeField(moved, "sig"), 255, 0, 0, 8) || !ColorNear(ProbeField(moved, "sig2"), 255, 0, 0, 8) ||
                    ColorNear(ProbeField(moved, "img"), 0, 0, 255, 16) || !ColorNear(ProbeField(moved, "imgA"), 0, 0, 255, 16)) ok = false;
                RemoveTab(tab);

                // (다) 회전 저장과 함께: 새로 넣은 서명·그림이 사라지지 않고, 켜져 있으면 박힌다
                Flatten.TestOverride = false;
                tab = await FlattenTestTab(source, Path.Combine(dir, "rotate_keep.pdf"));
                await tab.EvalTestAsync(FlattenSeedJs);
                reloaded = ExpectReady(tab);
                tab.Rotate(new List<int> { 1 }, 90);
                string kept = await FlattenProbeAfter(tab, reloaded);
                SelftestLog("TOOL flatten rotate (off) → " + kept);
                if (!FlattenStillAnnotations(kept) || ProbeField(kept, "rot") != ((baseRotate + 90) % 360).ToString()) ok = false;
                RemoveTab(tab);

                Flatten.TestOverride = true;
                tab = await FlattenTestTab(source, Path.Combine(dir, "rotate_bake.pdf"));
                await tab.EvalTestAsync(FlattenSeedJs);
                reloaded = ExpectReady(tab);
                tab.Rotate(new List<int> { 1 }, 90);
                string baked = await FlattenProbeAfter(tab, reloaded);
                SelftestLog("TOOL flatten rotate (on) → " + baked);
                if (!FlattenBaked(baked) || ProbeField(baked, "rot") != ((baseRotate + 90) % 360).ToString()) ok = false;
                RemoveTab(tab);
                tab = null;

                // (바) 댓글: 댓글이 달린 새 그림은 주석으로 남고(댓글 보존), 저장돼 있던 서명에 댓글만 달아도 그 서명이 박히지 않는다
                Flatten.TestOverride = true;
                tab = await FlattenTestTab(source, Path.Combine(dir, "comment.pdf"));
                await tab.EvalTestAsync(@"
(function () {
  var st = window.PDFViewerApplication.pdfDocument.annotationStorage, T = globalThis.pdfjsLib.AnnotationEditorType;
  var c = new OffscreenCanvas(60, 30), g = c.getContext('2d');
  g.fillStyle = '#0000ff'; g.fillRect(0, 0, 60, 30);
  st.setValue('pdfjs_internal_editor_9002', {
    annotationType: T.STAMP, bitmapId: 'image_test_9002', bitmap: c.transferToImageBitmap(), pageIndex: 0,
    rect: [300, 500, 420, 560], rotation: 0, isSvg: false, structTreeParentId: null,
    popup: { contents: 'KEEP-THIS-COMMENT', deleted: false, rect: [430, 440, 590, 540] }
  });
  chrome.webview.postMessage('testresult|seeded with a comment');
})();");
                await FlattenSaveAndReload(tab);
                string commented = await tab.EvalTestAsync(FlattenProbeJs);
                bool commentKept = Encoding.GetEncoding(28591).GetString(File.ReadAllBytes(tab.DocPath)).Contains("KEEP-THIS-COMMENT");
                SelftestLog("TOOL flatten comment (new) → " + commented + " comment in file=" + commentKept);
                if (StampCount(commented) != 1 || !commentKept || ColorNear(ProbeField(commented, "img"), 0, 0, 255, 16) || !ColorNear(ProbeField(commented, "imgA"), 0, 0, 255, 16)) ok = false;
                RemoveTab(tab);

                Flatten.TestOverride = false;
                tab = await FlattenTestTab(source, Path.Combine(dir, "comment_only.pdf"));
                await tab.EvalTestAsync(FlattenSeedJs);
                await FlattenSaveAndReload(tab);                      // 서명·그림이 주석으로 든 파일
                Flatten.TestOverride = true;
                tab.SendFlattenSetting();
                await tab.EvalTestAsync(@"
(async function () {
  try {
    var doc = window.PDFViewerApplication.pdfDocument, st = doc.annotationStorage, T = globalThis.pdfjsLib.AnnotationEditorType;
    var anns = await (await doc.getPage(1)).getAnnotations(), target = null;
    anns.forEach(function (a) { if (a.subtype === 'Stamp' && Math.abs(a.rect[0] - 100) < 1) target = a; });
    st.setValue('pdfjs_internal_editor_9004', {
      annotationType: T.STAMP, id: target.id, pageIndex: 0, rect: target.rect.slice(0), rotation: 0, isSvg: false, structTreeParentId: null,
      popup: { contents: 'ONLY-A-COMMENT', deleted: false, rect: [210, 440, 370, 540] }
    });
    chrome.webview.postMessage('testresult|comment only on ' + target.id);
  } catch (e) { chrome.webview.postMessage('testresult|error:' + e); }
})();");
                await FlattenSaveAndReload(tab);
                string commentOnly = await tab.EvalTestAsync(FlattenProbeJs);
                bool onlyKept = Encoding.GetEncoding(28591).GetString(File.ReadAllBytes(tab.DocPath)).Contains("ONLY-A-COMMENT");
                SelftestLog("TOOL flatten comment (only, on a saved signature) → " + commentOnly + " comment in file=" + onlyKept);
                if (StampCount(commentOnly) != 2 || !onlyKept || ColorNear(ProbeField(commentOnly, "sig"), 255, 0, 0, 8)) ok = false;
                RemoveTab(tab);

                // (사) 겹침: 주석으로 남아 있는 그림 위에 새 서명을 겹쳐 놓으면, 박을 경우 그 밑에 깔리므로 박지 않는다
                Flatten.TestOverride = false;
                tab = await FlattenTestTab(source, Path.Combine(dir, "overlap.pdf"));
                await tab.EvalTestAsync(FlattenSeedJs);
                await FlattenSaveAndReload(tab);
                Flatten.TestOverride = true;
                tab.SendFlattenSetting();
                await tab.EvalTestAsync(@"
(function () {
  var st = window.PDFViewerApplication.pdfDocument.annotationStorage, T = globalThis.pdfjsLib.AnnotationEditorType;
  var x = 340, y = 520, w = 60, h = 20, N = NaN;      // 저장돼 있는 파란 그림(300..420, 500..560) 한가운데
  st.setValue('pdfjs_internal_editor_9005', {
    annotationType: T.SIGNATURE, isSignature: true, areContours: true, color: [0, 128, 0], thickness: 0,
    pageIndex: 0, rect: [x, y, x + w, y + h], rotation: 0, structTreeParentId: null,
    lines: [[N, N, N, N, x, y, N, N, N, N, x + w, y, N, N, N, N, x + w, y + h, N, N, N, N, x, y + h]]
  });
  chrome.webview.postMessage('testresult|overlapping signature');
})();");
                await FlattenSaveAndReload(tab);
                string overlapped = await tab.EvalTestAsync(FlattenProbeJs);
                SelftestLog("TOOL flatten overlap → " + overlapped);
                // 세 개 모두 주석으로 남고, 주석까지 그리면 그림 한가운데(360,530)는 위에 놓인 초록 서명이 보인다
                if (StampCount(overlapped) != 3 || !ColorNear(ProbeField(overlapped, "imgA"), 0, 128, 0, 8) || ColorNear(ProbeField(overlapped, "img"), 0, 128, 0, 8)) ok = false;
                RemoveTab(tab);

                // (아) 쪽을 지운 채 저장(PDF.js의 다른 저장 경로): 그때도 새 서명·그림이 박혀야 한다
                Flatten.TestOverride = true;
                tab = await FlattenTestTab(source, Path.Combine(dir, "pages_edited.pdf"));
                await tab.EvalTestAsync(FlattenSeedJs);
                Task<string> pagesSaved = ExpectSaved(tab);
                Task<bool> pagesReady = ExpectReady(tab);       // 쪽 편집 저장은 끝나면 스스로 저장된 파일을 다시 불러온다
                await tab.Core.ExecuteScriptAsync("window.PDFViewerApplication.onSavePages({ data: { pageInfos: [{ document: null, includePages: [0, 1], pageIndices: [0, 1] }], copyLevels: null } });");
                await WithTimeout(pagesSaved, 30000);
                string pagesEdited = await FlattenProbeAfter(tab, pagesReady);
                string pageCount = await tab.EvalTestAsync("chrome.webview.postMessage('testresult|' + window.PDFViewerApplication.pagesCount);");
                // 다시 불러온 뒤에는 글자 고치기를 켤 수 있다 (쪽 편집이 남아 있는 동안은 막는다)
                string pagesMode = await tab.EvalTestAsync(EditJs("    var m = window.__pkEdit.mode('text'); window.__pkEdit.mode(''); post('mode=' + (m || '') + ';dirty=' + !!window.__hostDirty);"));
                SelftestLog("TOOL flatten with pages removed → pages=" + pageCount + " " + pagesEdited + " → after the automatic reload " + pagesMode);
                if (pageCount != "2" || !FlattenBaked(pagesEdited) || ProbeField(pagesMode, "mode") != "text" || ProbeField(pagesMode, "dirty") != "false") ok = false;
                RemoveTab(tab);

                // (자) 합치기처럼 문서를 다시 만들어 불러온 뒤 저장: 그 전에 넣어 둔 서명·그림이 저장할 때 박혀야 한다
                Flatten.TestOverride = true;
                tab = await FlattenTestTab(source, Path.Combine(dir, "merged.pdf"));
                await tab.EvalTestAsync(FlattenSeedJs);
                Task<bool> mergedReady = ExpectReady(tab);
                await tab.Core.ExecuteScriptAsync("window.PDFViewerApplication.eventBus.dispatch('saveandload', { source: window, data: { pageInfos: [{ document: null, includePages: [0, 1, 2], pageIndices: [0, 1, 2] }], copyLevels: null } });");
                await WithTimeout(mergedReady, 30000);
                await Task.Delay(500);
                await FlattenSaveAndReload(tab);
                string merged = await tab.EvalTestAsync(FlattenProbeJs);
                SelftestLog("TOOL flatten after a reload in memory (merge) → " + merged);
                if (!FlattenBaked(merged)) ok = false;
                RemoveTab(tab);
                tab = null;

                // (마) 수정한 내용을 PDF로 만들지 못하면 파일을 건드리지 않고 실패를 알린다
                //      (예전에는 수정이 빠진 원본을 그대로 덮어쓰고 "저장됨"이라고 했다)
                tab = await FlattenTestTab(source, Path.Combine(dir, "fail.pdf"));
                byte[] untouchedBytes = File.ReadAllBytes(tab.DocPath);
                var failed = new TaskCompletionSource<string>();
                tab.SaveFailedTcs = failed;
                await tab.EvalTestAsync(@"
(function () {
  var st = window.PDFViewerApplication.pdfDocument.annotationStorage, T = globalThis.pdfjsLib.AnnotationEditorType;
  st.setValue('pdfjs_internal_editor_9009', { annotationType: T.STAMP, pageIndex: 0, rect: [100, 100, 200, 150], rotation: 0, isSvg: false });
  chrome.webview.postMessage('testresult|broken seed');
})();");
                tab.RequestSave();
                string failName = await WithTimeout(failed.Task, 20000);
                await Task.Delay(300);
                bool same = File.ReadAllBytes(tab.DocPath).SequenceEqual(untouchedBytes);
                SelftestLog("TOOL save failure → reported for '" + failName + "', file untouched=" + same);
                if (!same) ok = false;
                RemoveTab(tab);
                tab = null;

                if (!await SelftestSignatureTool(source, dir)) ok = false;
                if (!await SelftestEditTool(source, dir)) ok = false;
                if (!await SelftestInkTool(source, dir)) ok = false;
                if (!await SelftestFlattenExtra()) ok = false;
                if (!await SelftestEditExtra()) ok = false;
            }
            catch (Exception ex)
            {
                SelftestLog("TOOL flatten FAILED " + ex.Message);
                ok = false;
                try { if (tab != null && docs.Contains(tab)) RemoveTab(tab); } catch { }
            }
            finally
            {
                Flatten.TestOverride = true;
                if (back != null && docs.Contains(back)) SelectTab(back);
            }
            return ok;
        }

        // 뷰어의 서명 도구를 실제로 거친다: 서명 모드로 바꾸고 "서명 추가" 창에서 이름을 입력해 서명을 만든 뒤, 마우스로 자리를 정한다.
        // (자체 시험은 자기만의 브라우저 프로필을 쓰므로 사용자가 저장해 둔 서명 목록은 건드리지 않는다.)
        // 마우스는 실제 마우스가 하는 대로 흉내 낸다: 그 자리에 보이는 요소에 포인터 이벤트를 보낸다.
        const string SigLibJs = @"
    function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
    async function until(fn, ms) { var t = Date.now(); while (Date.now() - t < ms) { if (fn()) return true; await wait(50); } return false; }
    var app = window.PDFViewerApplication, st = app.pdfDocument.annotationStorage;
    var box = document.getElementById('viewerContainer');
    function ui() { return app.pdfViewer._layerProperties.annotationEditorUIManager; }
    function pageDiv(n) { var all = document.querySelectorAll('#viewer .page'); for (var i = 0; i < all.length; i++) if (all[i].getAttribute('data-page-number') == n) return all[i]; return null; }
    function layerDiv(n) { var pg = pageDiv(n); return pg ? pg.querySelector('.annotationEditorLayer') : null; }
    // 화면에 보이는 n쪽 부분 안의 한 점 (fx, fy: 0~1)
    function spot(n, fx, fy) {
      var lay = layerDiv(n);
      if (!lay) throw new Error('page ' + n + ' has no editor layer');
      var c = box.getBoundingClientRect(), r = lay.getBoundingClientRect();
      var x0 = Math.max(r.left, c.left) + 6, x1 = Math.min(r.right, c.left + box.clientWidth) - 6;
      var y0 = Math.max(r.top, c.top) + 6, y1 = Math.min(r.bottom, c.top + box.clientHeight) - 6;
      if (x1 <= x0 || y1 <= y0) throw new Error('page ' + n + ' is not on screen');
      return [Math.round(x0 + (x1 - x0) * fx), Math.round(y0 + (y1 - y0) * fy)];
    }
    function fire(type, x, y, buttons) {
      var el = document.elementFromPoint(x, y) || document.documentElement;
      var init = { clientX: x, clientY: y, bubbles: true, cancelable: true, composed: true, view: window, button: 0, buttons: buttons || 0 };
      if (type === 'click') { el.dispatchEvent(new MouseEvent(type, init)); return; }
      init.pointerId = 1; init.isPrimary = true; init.pointerType = 'mouse';
      el.dispatchEvent(new PointerEvent(type, init));
    }
    // 화면에 보이는 서명(편집 상자)들
    function sigs() {
      var all = document.querySelectorAll('.annotationEditorLayer .signatureEditor'), out = [];
      for (var i = 0; i < all.length; i++) { var r = all[i].getBoundingClientRect(); if (r.width > 0 && r.height > 0) out.push(all[i]); }
      return out;
    }
    function fresh(base) { return sigs().filter(function (d) { return base.indexOf(d) < 0; }); }
    function mid(d) { var r = d.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2, r.width, r.height]; }
    function near(d, x, y, tol) { var m = mid(d); return Math.abs(m[0] - x) < tol && Math.abs(m[1] - y) < tol; }
    function pageOf(d) { var pg = d.closest('.page'); return pg ? pg.getAttribute('data-page-number') : '?'; }
    function upright(d) { var m = mid(d); return m[2] > m[3] * 1.5; }
    // 그려진 서명(SVG) 요소
    function drawEl(d) {
      var m = mid(d), all = document.querySelectorAll('#viewer .canvasWrapper svg.draw');
      for (var i = 0; i < all.length; i++) {
        var r = all[i].getBoundingClientRect();
        if (r.width > 0 && Math.abs(r.left + r.width / 2 - m[0]) < 4 && Math.abs(r.top + r.height / 2 - m[1]) < 4) return all[i];
      }
      return null;
    }
    // 문서가 수정됨 상태로 바뀐 횟수 (이 문서를 연 뒤로)
    if (!st.__testMods) {
      st.__testMods = { n: 0 };
      var os0 = st.onSetModified;
      st.onSetModified = function () { st.__testMods.n++; if (typeof os0 === 'function') return os0.apply(this, arguments); };
    }
    function mods() { return st.__testMods.n; }
    // 문서에 들어 있는(저장하면 나가는) 서명 수
    function docSigs() { var m = st.serializable.map, n = 0; if (m) m.forEach(function (v) { if (v && v.isSignature) n++; }); return n; }
    // 그려진 서명(쪽 위의 SVG)이 편집 상자와 같은 자리에 있는가
    function drawnAt(d) {
      var m = mid(d), all = document.querySelectorAll('#viewer .canvasWrapper svg.draw');
      for (var i = 0; i < all.length; i++) {
        var r = all[i].getBoundingClientRect();
        if (r.width > 0 && Math.abs(r.left + r.width / 2 - m[0]) < 4 && Math.abs(r.top + r.height / 2 - m[1]) < 4) return true;
      }
      return false;
    }
";

        static string SigJs(string body)
        {
            return "(async function () {\n  function post(s) { chrome.webview.postMessage('testresult|' + s); }\n  try {\n" + SigLibJs + body + "\n  } catch (e) { post('error:' + e); }\n})();";
        }

        // 서명 추가 창을 열어 이름을 입력해 둔 상태까지
        static string SignatureOpenJs(bool save)
        {
            return SigJs(@"
    var T = globalThis.pdfjsLib.AnnotationEditorType;
    app.eventBus.dispatch('switchannotationeditormode', { source: app, mode: T.SIGNATURE });
    await wait(400);
    window.__sigTestSize0 = st.size; window.__sigTestMods0 = mods();
    var dlg = document.getElementById('addSignatureDialog');
    if (!dlg.open) document.getElementById('editorSignatureAddSignature').click();
    if (!(await until(function () { return dlg.open; }, 6000))) throw new Error('the add-signature dialog did not open');
    await wait(200);
    document.getElementById('addSignatureSaveCheckbox').checked = " + (save ? "true" : "false") + @";
    var inp = document.getElementById('addSignatureTypeInput');
    inp.value = 'Taehee Kim';
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    await wait(300);
    post('open=' + dlg.open + ';desc=' + getComputedStyle(document.getElementById('addSignatureDescriptionContainer')).display +
      ';entries=' + (st.size - window.__sigTestSize0) + ';mods=' + (mods() - window.__sigTestMods0));");
        }

        // "추가"를 누른다: 서명이 가운데에 놓이지 않고(문서에도, 화면에도 없다) 놓을 자리를 기다려야 한다
        static string SignatureConfirmJs()
        {
            return SigJs(@"
    var n0 = sigs().length, doc0 = docSigs(), size0 = window.__sigTestSize0, mods0 = window.__sigTestMods0, dlg = document.getElementById('addSignatureDialog');
    document.getElementById('addSignatureAddButton').click();
    if (!(await until(function () { return !dlg.open && !!window.__hostPlacing; }, 6000))) throw new Error('the new signature is not waiting for a place');
    await wait(800);
    post('added=' + (docSigs() - doc0) + ';placing=' + !!window.__hostPlacing + ';shown=' + (sigs().length - n0) +
      ';left=' + (document.querySelectorAll('.annotationEditorLayer .signatureEditor').length - sigs().length) + ';entries=' + (st.size - size0) + ';mods=' + (mods() - mods0));");
        }

        // 마우스를 쪽 위로 옮긴다: 임시 서명이 마우스에 붙어 보이고(가운데가 마우스 자리), 아직 문서에는 없다. page 0 = 지금 쪽
        static string SignatureHoverJs(int page, string fx, string fy)
        {
            return SigJs(@"
    var base = sigs(), size0 = st.size, mods0 = mods(), top0 = box.scrollTop, p = spot(" + page + @" || app.page, " + fx + ", " + fy + @");
    window.__sigTestSpot = p;
    fire('pointermove', p[0] - 50, p[1] - 30);
    fire('pointermove', p[0], p[1]);
    await wait(200);
    var g = fresh(base), d = g[0];
    post('ghost=' + g.length + ';follow=' + (!!d && near(d, p[0], p[1], 2)) + ';drawn=' + (!!d && drawnAt(d)) + ';inDoc=' + (st.size - size0) + ';page=' + (d ? pageOf(d) : '') +
      ';upright=' + (!!d && upright(d)) + ';selected=' + (!!d && d.classList.contains('selectedEditor')) + ';faint=' + (!!d && !!drawEl(d) && drawEl(d).getAttribute('opacity') !== null) +
      ';mods=' + (mods() - mods0) + ';scrolled=' + Math.round(box.scrollTop - top0) + ';placing=' + !!window.__hostPlacing + ';at=' + p.join(','));");
        }

        // 도구 줄 위에서는 임시 서명이 사라지고 거기를 눌러도 놓이지 않는다. 쪽을 누르면 그 자리에 놓이고, 그 뒤에는 따라오지 않는다
        static string SignaturePlaceJs(int page, string fx, string fy)
        {
            return SigJs(@"
    var p = spot(" + page + @" || app.page, " + fx + ", " + fy + @");
    fire('pointermove', p[0], p[1]);
    await wait(150);
    var all0 = sigs(), size0 = st.size, mods0 = mods();
    var tb = document.getElementById('toolbarContainer').getBoundingClientRect();
    var q = [p[0], Math.round(tb.top + tb.height / 2)];
    var under = !!ui().findParent(q[0], q[1]);          // 쪽의 사각형은 도구 줄 밑으로도 이어져 있다
    fire('pointermove', q[0], q[1]);
    await wait(100);
    var gone = sigs().length === all0.length - 1;
    fire('pointerdown', q[0], q[1], 1); fire('pointerup', q[0], q[1]);
    await wait(100);
    var kept = !!window.__hostPlacing && st.size === size0 && sigs().length === all0.length - 1;
    fire('pointermove', p[0], p[1]);
    await wait(150);
    var back = sigs().length === all0.length;
    fire('pointerdown', p[0], p[1], 1); fire('pointerup', p[0], p[1]); fire('click', p[0], p[1]);
    await wait(400);
    var now = sigs(), d = null;
    for (var i = 0; i < now.length; i++) if (near(now[i], p[0], p[1], 3)) d = now[i];
    var solid = !!d && !!drawEl(d) && drawEl(d).getAttribute('opacity') === null, focused = !!d && document.activeElement === d, modsNow = mods() - mods0;
    fire('pointermove', p[0] + 90, p[1] + 60);
    await wait(150);
    var stays = !!d && near(d, p[0], p[1], 3) && sigs().length === now.length;
    var rect = null, page = 0;
    st.serializable.map.forEach(function (v, key) { var e = st.getRawValue(key); if (v && v.isSignature && e && e.div === d) { rect = v.rect; page = v.pageIndex + 1; } });
    post('under=' + under + ';gone=' + gone + ';kept=' + kept + ';back=' + back + ';placed=' + !!d + ';drawn=' + (!!d && drawnAt(d)) + ';stays=' + stays + ';grew=' + (st.size - size0) +
      ';count=' + (now.length - all0.length) + ';selected=' + (!!d && d.classList.contains('selectedEditor')) + ';upright=' + (!!d && upright(d)) + ';placing=' + !!window.__hostPlacing +
      ';solid=' + solid + ';focused=' + focused + ';mods=' + modsNow +
      ';descButton=' + document.querySelectorAll('.editToolbar .editDescription').length +
      ';hint=' + (document.getElementById('hostToast') ? getComputedStyle(document.getElementById('hostToast')).opacity === '0' || document.getElementById('hostToast').style.opacity === '0' ? 'off' : 'on' : 'off') + ';page=' + page +
      ';rect=' + (rect ? rect.map(function (v) { return Math.round(v * 100) / 100; }).join(',') : ''));");
        }

        // 저장해 둔 서명을 목록에서 고른다 (실제로는 마우스가 그 단추 위에 있다): 가운데에 놓이지 않고 놓을 자리를 기다려야 한다
        static string SignatureSavedJs()
        {
            return SigJs(@"
    var size0 = st.size, n0 = sigs().length;
    var b = document.querySelector('.toolbarAddSignatureButton');
    if (!b) throw new Error('no saved signature in the list');
    var r = b.getBoundingClientRect();
    fire('pointermove', Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2));
    b.click();
    await wait(600);
    post('saved=' + document.querySelectorAll('.toolbarAddSignatureButton').length + ';added=' + (st.size - size0) + ';placing=' + !!window.__hostPlacing + ';shown=' + (sigs().length - n0));");
        }

        // 자리를 정하는 중에 Esc 를 누르면 그 서명은 넣지 않는다
        static string SignatureEscJs()
        {
            return SigJs(@"
    var size0 = st.size, was = !!window.__hostPlacing, n0 = sigs().length, mods0 = mods(), p = window.__sigTestSpot;
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true, cancelable: true }));
    await wait(200);
    var keyDrop = n0 - sigs().length, sizeKey = st.size;
    fire('pointermove', p[0] + 4, p[1] + 3);
    await wait(200);
    var back = sigs().length - (n0 - keyDrop);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await wait(300);
    post('wasPlacing=' + was + ';keyDrop=' + keyDrop + ';back=' + back + ';before=' + size0 + ';afterKey=' + sizeKey + ';after=' + st.size + ';removed=' + (n0 - sigs().length) +
      ';mods=' + (mods() - mods0) + ';placing=' + !!window.__hostPlacing);");
        }

        // 놓을 자리를 기다리는 중에 다른 도구로 바꾸면 그 서명은 넣지 않는다
        static string SignatureModeJs()
        {
            return SigJs(@"
    var doc0 = docSigs(), was = !!window.__hostPlacing, n0 = sigs().length;
    var T = globalThis.pdfjsLib.AnnotationEditorType;
    app.eventBus.dispatch('switchannotationeditormode', { source: app, mode: T.NONE });
    await wait(500);
    var out = 'wasPlacing=' + was + ';removed=' + (n0 - sigs().length) + ';added=' + (docSigs() - doc0) + ';placing=' + !!window.__hostPlacing + ';mode=' + ui().getMode();
    app.eventBus.dispatch('switchannotationeditormode', { source: app, mode: T.SIGNATURE });
    await wait(500);
    post(out);");
        }

        // 놓은 서명은 실행 취소 한 번으로 빠지고, 다시 실행하면 돌아온다
        static string SignatureUndoJs()
        {
            return SigJs(@"
    var d0 = docSigs(), n0 = sigs().length;
    ui().undo();
    await wait(300);
    var d1 = docSigs(), n1 = sigs().length;
    ui().redo();
    await wait(400);
    post('undo=' + (d0 - d1) + '/' + (n0 - n1) + ';redo=' + (docSigs() - d1) + '/' + (sigs().length - n1));");
        }

        // 서명 모드로 바꾸고, 저장해 둔 서명 단추의 가운데(b)와 쪽 위의 한 점(p)을 창 좌표로 돌려준다
        static string SignatureSpotsJs(int page, string fx, string fy)
        {
            return SigJs(@"
    var T = globalThis.pdfjsLib.AnnotationEditorType;
    app.page = " + page + @";
    app.eventBus.dispatch('switchannotationeditormode', { source: app, mode: T.SIGNATURE });
    await until(function () { var b = document.querySelector('.toolbarAddSignatureButton'); return b && b.getBoundingClientRect().width > 0 && layerDiv(" + page + @"); }, 6000);
    await wait(600);
    var r = document.querySelector('.toolbarAddSignatureButton').getBoundingClientRect(), p = spot(" + page + ", " + fx + ", " + fy + @");
    post('bx=' + Math.round(r.left + r.width / 2) + ';by=' + Math.round(r.top + r.height / 2) + ';px=' + p[0] + ';py=' + p[1] + ';mode=' + ui().getMode());");
        }

        // 지금 상태: 놓을 자리를 기다리는 중인지, 보이는 서명 수, (x, y)에 서명이 있는지·선택되었는지, 문서에 든 서명 수
        static string SignatureStateJs(int x, int y)
        {
            return SigJs(@"
    var all = sigs(), d = null;
    for (var i = 0; i < all.length; i++) if (near(all[i], " + x + ", " + y + @", 3)) d = all[i];
    post('placing=' + !!window.__hostPlacing + ';shown=' + all.length + ';here=' + !!d + ';drawn=' + (!!d && drawnAt(d)) +
      ';selected=' + (!!d && d.classList.contains('selectedEditor')) + ';doc=' + docSigs());");
        }

        // 브라우저에 실제 입력으로 들어가는 마우스·글쇠 (창 좌표, CSS 픽셀). 운영체제의 마우스는 움직이지 않는다
        static async Task CdpMouse(DocTab tab, string type, int x, int y, bool leftDown)
        {
            bool press = type != "mouseMoved";
            string json = "{\"type\":\"" + type + "\",\"x\":" + x + ",\"y\":" + y + ",\"button\":\"" + (press || leftDown ? "left" : "none") + "\",\"buttons\":" +
                          (type == "mousePressed" || (type == "mouseMoved" && leftDown) ? "1" : "0") + ",\"clickCount\":" + (press ? "1" : "0") + ",\"pointerType\":\"mouse\"}";
            await tab.Core.CallDevToolsProtocolMethodAsync("Input.dispatchMouseEvent", json);
            await Task.Delay(60);
        }

        static async Task CdpClick(DocTab tab, int x, int y)
        {
            await CdpMouse(tab, "mouseMoved", x, y, false);
            await CdpMouse(tab, "mousePressed", x, y, true);
            await CdpMouse(tab, "mouseReleased", x, y, true);
        }

        static async Task CdpEscape(DocTab tab)
        {
            const string key = "\"key\":\"Escape\",\"code\":\"Escape\",\"windowsVirtualKeyCode\":27,\"nativeVirtualKeyCode\":27}";
            await tab.Core.CallDevToolsProtocolMethodAsync("Input.dispatchKeyEvent", "{\"type\":\"rawKeyDown\"," + key);
            await tab.Core.CallDevToolsProtocolMethodAsync("Input.dispatchKeyEvent", "{\"type\":\"keyUp\"," + key);
            await Task.Delay(60);
        }

        // 서명 창으로 만든 서명을 놓은 뒤: 실행 취소 두 번, 다시 실행 두 번 (PDF.js는 창의 빈 편집기를 되살리려다 오류를 내고 실행 취소 기록이 멈췄다)
        static string SignatureUndoTwiceJs()
        {
            return SigJs(@"
    var d0 = docSigs(), n0 = sigs().length;
    ui().undo(); await wait(250); ui().undo(); await wait(250);
    var d1 = docSigs();
    ui().redo(); await wait(350); ui().redo(); await wait(350);
    post('undone=' + (d0 - d1) + ';redone=' + (docSigs() - d1) + ';shown=' + (sigs().length - n0));");
        }

        static string SignatureModsJs()
        {
            return SigJs(@"
    post('mods=' + mods() + ';entries=' + st.size);");
        }

        // 임시 서명이 보기 영역 맨 위 가장자리에 걸쳐 만들어져도 화면이 굴러가지 않는다
        static string SignatureEdgeJs()
        {
            return SigJs(@"
    box.scrollTop = pageDiv(2).offsetTop + 220;
    await wait(700);
    var base = sigs(), top0 = box.scrollTop, c = box.getBoundingClientRect();
    var x = spot(2, 0.15, 0.5)[0], y = Math.round(c.top + 5);
    fire('pointermove', x, y + 60);
    fire('pointermove', x, y);
    await wait(300);
    var g = fresh(base), r = g.length ? g[0].getBoundingClientRect() : null;
    post('ghost=' + g.length + ';above=' + (r ? Math.round(c.top - r.top) : '') + ';scrolled=' + Math.round(box.scrollTop - top0) + ';placing=' + !!window.__hostPlacing);");
        }

        // 쪽에서 쪽으로: 다른 쪽으로 가면(3쪽 → 2쪽) 임시 서명이 그 쪽에 하나만 있고,
        // 방향이 다른 쪽(2쪽 → 돌려 놓은 1쪽)으로 가도 그 쪽에 맞게 만들어져 화면에서 똑바로 보인다. 1쪽을 눌러 놓는다
        static string SignatureCrossJs()
        {
            return SigJs(@"
    async function boundary(n) {
      box.scrollTop = Math.max(0, pageDiv(n).offsetTop - Math.round(box.clientHeight / 2));
      await until(function () { return layerDiv(n) && layerDiv(n - 1); }, 5000);
      await wait(600);
    }
    var base = sigs(), size0 = st.size;
    await boundary(3);
    var a3 = spot(3, 0.4, 0.5); fire('pointermove', a3[0], a3[1]); await wait(150);
    var g3 = fresh(base), on3 = g3.length === 1 && pageOf(g3[0]) === '3';     // (3쪽의 임시 서명은 다른 쪽으로 가면 없어지므로 지금 확인해 둔다)
    var a2 = spot(2, 0.4, 0.5); fire('pointermove', a2[0], a2[1]); await wait(150);
    var g2 = fresh(base);
    var moved = on3 && g2.length === 1 && pageOf(g2[0]) === '2' && near(g2[0], a2[0], a2[1], 2) && drawnAt(g2[0]);
    await boundary(2);
    var b2 = spot(2, 0.4, 0.5); fire('pointermove', b2[0], b2[1]); await wait(150);
    var h2 = fresh(base);
    var b1 = spot(1, 0.4, 0.5); fire('pointermove', b1[0], b1[1]); await wait(150);
    var h1 = fresh(base);
    var remade = h2.length === 1 && h1.length === 1 && h1[0] !== h2[0] && pageOf(h1[0]) === '1' && near(h1[0], b1[0], b1[1], 2) && drawnAt(h1[0]);
    var up = h1.length === 1 && upright(h1[0]), mid0 = st.size - size0;
    fire('pointerdown', b1[0], b1[1], 1); fire('pointerup', b1[0], b1[1]); fire('click', b1[0], b1[1]);
    await wait(400);
    var left = fresh(base), rot = [], rect = null;
    st.serializable.map.forEach(function (v, key) { var e = st.getRawValue(key); if (v && v.isSignature && e && left.length && e.div === left[0]) rect = v.rect; });
    for (var k = 0; k < 3; k++) { try { rot.push(ui().getLayer(k).viewport.rotation); } catch (e) { rot.push('?'); } }
    post('rot=' + rot.join('/') + ';moved=' + moved + ';remade=' + remade + ';upright=' + up + ';inDoc=' + mid0 + ';count=' + left.length + ';grew=' + (st.size - size0) +
      ';page=' + (left.length ? pageOf(left[0]) : '') + ';placing=' + !!window.__hostPlacing +
      ';rect=' + (rect ? rect.map(function (v) { return Math.round(v * 100) / 100; }).join(',') : ''));");
        }

        // 주어진 사각형(쪽 좌표) 안의 어두운 화소 수: 주석은 그리지 않고 쪽 내용만 그려서 센다
        static string SignatureInkJs(string page, string rect)
        {
            return @"
(async function () {
  try {
    var page = await window.PDFViewerApplication.pdfDocument.getPage(" + page + @");
    var anns = await page.getAnnotations();
    var vp = page.getViewport({ scale: 2 });
    var c = document.createElement('canvas');
    c.width = Math.round(vp.width); c.height = Math.round(vp.height);
    var ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, c.width, c.height);
    await page.render({ canvasContext: ctx, viewport: vp, annotationMode: 0 }).promise;
    var r = [" + rect + @"];
    var a = vp.convertToViewportPoint(r[0], r[1]), b = vp.convertToViewportPoint(r[2], r[3]);
    var x0 = Math.floor(Math.min(a[0], b[0])), y0 = Math.floor(Math.min(a[1], b[1]));
    var w = Math.max(1, Math.ceil(Math.abs(a[0] - b[0]))), h = Math.max(1, Math.ceil(Math.abs(a[1] - b[1])));
    var d = ctx.getImageData(x0, y0, w, h).data, dark = 0;
    for (var i = 0; i < d.length; i += 4) if (d[i] + d[i + 1] + d[i + 2] < 300) dark++;
    chrome.webview.postMessage('testresult|dark=' + dark + ';box=' + w + 'x' + h + ';annots=' + anns.map(function (x) { return x.subtype; }).sort().join('+'));
  } catch (e) { chrome.webview.postMessage('testresult|error:' + e); }
})();";
        }

        async Task<bool> SelftestSignatureTool(string source, string dir)
        {
            Flatten.TestOverride = true;
            DocTab tab = null;
            try
            {
                tab = await FlattenTestTab(source, Path.Combine(dir, "signature.pdf"));
                // (1) 새 서명: 창에 설명 칸이 없고, "추가"를 눌러도 가운데에 놓이지 않는다 (문서에도 화면에도 아직 없다)
                string opened = await tab.EvalTestAsync(SignatureOpenJs(false));
                await tab.CaptureShotPublic("08_signature_dialog.png");
                string added = opened.StartsWith("error", StringComparison.Ordinal) ? opened : await tab.EvalTestAsync(SignatureConfirmJs());
                // 창을 여는 것도, "추가"를 누르는 것도 문서를 건드리지 않는다 (저장소에 든 것 없음, "수정됨" 아님)
                bool uiOk = ProbeField(opened, "desc") == "none" && ProbeField(opened, "entries") == "0" && ProbeField(opened, "mods") == "0" &&
                            ProbeField(added, "added") == "0" && ProbeField(added, "placing") == "true" && ProbeField(added, "shown") == "0" &&
                            ProbeField(added, "left") == "0" && ProbeField(added, "entries") == "0" && ProbeField(added, "mods") == "0";
                // (2) 마우스가 쪽 위에 오면 서명이 마우스에 붙어 보인다. 아직 문서에는 없다
                string hover = await tab.EvalTestAsync(SignatureHoverJs(0, "0.30", "0.55"));
                await tab.CaptureShotPublic("09_signature_following.png");
                bool hoverOk = ProbeField(hover, "ghost") == "1" && ProbeField(hover, "follow") == "true" && ProbeField(hover, "drawn") == "true" &&
                               ProbeField(hover, "inDoc") == "0" && ProbeField(hover, "selected") == "false" && ProbeField(hover, "placing") == "true" &&
                               ProbeField(hover, "faint") == "true" && ProbeField(hover, "mods") == "0" && ProbeField(hover, "scrolled") == "0";
                // (3) 도구 줄 위에서는 사라지고 거기를 눌러도 놓이지 않는다. 쪽을 누르면 그 자리에 놓인다. 놓인 서명의 도구 줄에 설명 단추가 없다
                string place = await tab.EvalTestAsync(SignaturePlaceJs(0, "0.30", "0.55"));
                await tab.CaptureShotPublic("10_signature_placed.png");
                bool placeOk = ProbeField(place, "gone") == "true" && ProbeField(place, "kept") == "true" && ProbeField(place, "back") == "true" &&
                               ProbeField(place, "placed") == "true" && ProbeField(place, "drawn") == "true" && ProbeField(place, "stays") == "true" &&
                               ProbeField(place, "grew") == "1" && ProbeField(place, "count") == "0" && ProbeField(place, "selected") == "true" &&
                               ProbeField(place, "placing") == "false" && ProbeField(place, "descButton") == "0" && ProbeField(place, "hint") == "off" &&
                               ProbeField(place, "solid") == "true" && ProbeField(place, "focused") == "true" && ProbeField(place, "mods") == "1";
                string rect = ProbeField(place, "rect"), page = ProbeField(place, "page");
                SelftestLog("TOOL signature place → " + opened + " → " + added + " → " + hover + " → " + place + (uiOk && hoverOk && placeOk ? "" : "  FAILED"));
                if (rect.Length == 0) return false;
                string before = await tab.EvalTestAsync(SignatureInkJs(page, rect));
                await FlattenSaveAndReload(tab);
                string after = await tab.EvalTestAsync(SignatureInkJs(page, rect));
                int dark0, dark1;
                int.TryParse(ProbeField(before, "dark"), out dark0);
                int.TryParse(ProbeField(after, "dark"), out dark1);
                bool baked = dark1 > dark0 + 40 && ProbeField(after, "annots").IndexOf("Stamp", StringComparison.Ordinal) < 0;
                SelftestLog("TOOL signature tool → rect=" + rect + " → before " + before + " → saved " + after + (baked ? "" : "  NOT BAKED"));
                // (4) Esc: 자리를 정하는 중에 누르면 그 서명은 들어가지 않는다 (따라다니던 것도 사라진다)
                string opened1 = await tab.EvalTestAsync(SignatureOpenJs(false));
                string again = opened1.StartsWith("error", StringComparison.Ordinal) ? opened1 : await tab.EvalTestAsync(SignatureConfirmJs());
                string hover1 = await tab.EvalTestAsync(SignatureHoverJs(0, "0.30", "0.55"));
                string esc = await tab.EvalTestAsync(SignatureEscJs());
                bool escOk = ProbeField(hover1, "ghost") == "1" && ProbeField(esc, "wasPlacing") == "true" && ProbeField(esc, "removed") == "1" &&
                             ProbeField(esc, "keyDrop") == "1" && ProbeField(esc, "back") == "1" && ProbeField(esc, "afterKey") == "0" &&
                             ProbeField(esc, "before") == "0" && ProbeField(esc, "after") == "0" && ProbeField(esc, "mods") == "0" && ProbeField(esc, "placing") == "false";
                SelftestLog("TOOL signature cancel → " + hover1 + " → " + esc + (escOk ? "" : "  FAILED (" + again + ")"));
                // (5) 90도 돌려 놓은 1쪽에서: "서명 저장"을 켜고 새 서명을 놓는다. 돌아간 쪽에서도 마우스를 따라오고 화면에서 똑바로 보여야 한다
                await tab.EvalTestAsync("window.PDFViewerApplication.page = 1; setTimeout(function () { chrome.webview.postMessage('testresult|page=' + window.PDFViewerApplication.page); }, 800);");
                string opened2 = await tab.EvalTestAsync(SignatureOpenJs(true));
                string kept = opened2.StartsWith("error", StringComparison.Ordinal) ? opened2 : await tab.EvalTestAsync(SignatureConfirmJs());
                string hover2 = await tab.EvalTestAsync(SignatureHoverJs(1, "0.30", "0.55"));
                string place2 = await tab.EvalTestAsync(SignaturePlaceJs(1, "0.30", "0.55"));
                await tab.CaptureShotPublic("11_signature_rotated_page.png");
                bool rotOk = ProbeField(hover2, "ghost") == "1" && ProbeField(hover2, "follow") == "true" && ProbeField(hover2, "upright") == "true" &&
                             ProbeField(place2, "placed") == "true" && ProbeField(place2, "drawn") == "true" && ProbeField(place2, "upright") == "true" &&
                             ProbeField(place2, "page") == "1" && ProbeField(place2, "grew") == "1" && ProbeField(place2, "placing") == "false";
                SelftestLog("TOOL signature on the rotated page → " + kept + " → " + hover2 + " → " + place2 + (rotOk ? "" : "  FAILED"));
                // (5-1) 서명 창으로 만든 서명: 실행 취소 두 번, 다시 실행 두 번이 오류 없이 되고 서명이 돌아온다
                string undo2 = await tab.EvalTestAsync(SignatureUndoTwiceJs());
                // (5-2) 저장한 뒤(문서를 다시 열지 않은 상태): 서명 창을 열고 "추가"한 뒤 Esc 로 그만둬도 문서는 "수정됨"이 되지 않는다
                Task<string> savedOnly = ExpectSaved(tab);
                tab.RequestSave();
                await WithTimeout(savedOnly, 30000);
                await Task.Delay(500);
                string m0 = await tab.EvalTestAsync(SignatureModsJs());
                string opened3 = await tab.EvalTestAsync(SignatureOpenJs(false));
                string again3 = opened3.StartsWith("error", StringComparison.Ordinal) ? opened3 : await tab.EvalTestAsync(SignatureConfirmJs());
                string hover5 = await tab.EvalTestAsync(SignatureHoverJs(1, "0.60", "0.40"));
                string esc3 = await tab.EvalTestAsync(SignatureEscJs());
                string m1 = await tab.EvalTestAsync(SignatureModsJs());
                // (5-3) 보기 영역 맨 위 가장자리에서 임시 서명이 생겨도 화면이 튀지 않는다
                string picked0 = await tab.EvalTestAsync(SignatureSavedJs());
                string edge = await tab.EvalTestAsync(SignatureEdgeJs());
                string esc4 = await tab.EvalTestAsync(SignatureEscJs());
                await tab.EvalTestAsync("window.PDFViewerApplication.page = 1; setTimeout(function () { chrome.webview.postMessage('testresult|page=' + window.PDFViewerApplication.page); }, 800);");
                int above;
                int.TryParse(ProbeField(edge, "above"), out above);
                bool afterOk = ProbeField(undo2, "undone") == "1" && ProbeField(undo2, "redone") == "1" && ProbeField(undo2, "shown") == "0" &&
                               ProbeField(m0, "mods").Length > 0 && ProbeField(m0, "mods") == ProbeField(m1, "mods") && ProbeField(m0, "entries") == ProbeField(m1, "entries") &&
                               ProbeField(hover5, "ghost") == "1" && ProbeField(esc3, "removed") == "1" && ProbeField(esc3, "placing") == "false" &&
                               ProbeField(edge, "ghost") == "1" && above > 5 && ProbeField(edge, "scrolled") == "0" && ProbeField(esc4, "placing") == "false";
                SelftestLog("TOOL signature undo twice, saved-then-cancelled, edge of the view → " + undo2 + " → " + m0 + " → " + again3 + " → " + esc3 + " → " + m1 +
                            " → " + picked0 + " → " + edge + (afterOk ? "" : "  FAILED"));
                // (6) 저장해 둔 서명을 목록에서 고른다: 가운데에 놓이지 않고 기다린다. 쪽 위에서 보이고, Esc 로 그만둔다
                string picked = await tab.EvalTestAsync(SignatureSavedJs());
                string hover3 = await tab.EvalTestAsync(SignatureHoverJs(1, "0.55", "0.45"));
                string esc2 = await tab.EvalTestAsync(SignatureEscJs());
                bool savedOk = ProbeField(picked, "added") == "0" && ProbeField(picked, "placing") == "true" && ProbeField(picked, "shown") == "0" &&
                               ProbeField(hover3, "ghost") == "1" && ProbeField(hover3, "follow") == "true" && ProbeField(hover3, "inDoc") == "0" &&
                               ProbeField(esc2, "removed") == "1" && ProbeField(esc2, "before") == "1" && ProbeField(esc2, "after") == "1" && ProbeField(esc2, "placing") == "false";
                SelftestLog("TOOL signature from the saved list → " + picked + " → " + hover3 + " → " + esc2 + (savedOk ? "" : "  FAILED"));
                // (7) 쪽에서 쪽으로 옮겨 다니다가 놓기 (같은 꼴의 쪽 사이, 방향이 다른 쪽으로)
                string picked2 = await tab.EvalTestAsync(SignatureSavedJs());
                string cross = await tab.EvalTestAsync(SignatureCrossJs());
                await tab.CaptureShotPublic("12_signature_across_pages.png");
                string[] rots = ProbeField(cross, "rot").Split('/');
                bool crossOk = rots.Length == 3 && rots[0] != rots[1] && rots[1] == rots[2] && ProbeField(cross, "moved") == "true" && ProbeField(cross, "remade") == "true" &&
                               ProbeField(cross, "upright") == "true" && ProbeField(cross, "inDoc") == "0" && ProbeField(cross, "count") == "1" &&
                               ProbeField(cross, "grew") == "1" && ProbeField(cross, "page") == "1" && ProbeField(cross, "placing") == "false";
                SelftestLog("TOOL signature across pages → " + picked2 + " → " + cross + (crossOk ? "" : "  FAILED"));
                // (8) 놓은 서명은 실행 취소 한 번으로 빠지고 다시 실행하면 돌아온다. 기다리는 중에 다른 도구로 바꾸면 그만둔다
                string undo = await tab.EvalTestAsync(SignatureUndoJs());
                await tab.EvalTestAsync("window.PDFViewerApplication.page = 1; setTimeout(function () { chrome.webview.postMessage('testresult|page=' + window.PDFViewerApplication.page); }, 800);");
                string picked3 = await tab.EvalTestAsync(SignatureSavedJs());
                string hover4 = await tab.EvalTestAsync(SignatureHoverJs(1, "0.30", "0.55"));
                string mode = await tab.EvalTestAsync(SignatureModeJs());
                bool undoOk = ProbeField(undo, "undo") == "1/1" && ProbeField(undo, "redo") == "1/1" && ProbeField(hover4, "ghost") == "1" &&
                              ProbeField(mode, "wasPlacing") == "true" && ProbeField(mode, "removed") == "1" && ProbeField(mode, "added") == "0" && ProbeField(mode, "placing") == "false";
                SelftestLog("TOOL signature undo and tool change → " + undo + " → " + picked3 + " → " + hover4 + " → " + mode + (undoOk ? "" : "  FAILED"));
                // (9) 돌려 놓은 1쪽에 놓은 두 서명(하나는 실행 취소 뒤 다시 실행한 것)도 저장하면 쪽에 박힌다
                string rectA = ProbeField(place2, "rect"), rectB = ProbeField(cross, "rect");
                bool bakedTwo = false;
                if (rectA.Length > 0 && rectB.Length > 0)
                {
                    string a0 = await tab.EvalTestAsync(SignatureInkJs("1", rectA)), b0 = await tab.EvalTestAsync(SignatureInkJs("1", rectB));
                    await FlattenSaveAndReload(tab);
                    string a1 = await tab.EvalTestAsync(SignatureInkJs("1", rectA)), b1 = await tab.EvalTestAsync(SignatureInkJs("1", rectB));
                    int da0, da1, db0, db1;
                    int.TryParse(ProbeField(a0, "dark"), out da0); int.TryParse(ProbeField(a1, "dark"), out da1);
                    int.TryParse(ProbeField(b0, "dark"), out db0); int.TryParse(ProbeField(b1, "dark"), out db1);
                    bakedTwo = da1 > da0 + 40 && db1 > db0 + 40 && ProbeField(a1, "annots").IndexOf("Stamp", StringComparison.Ordinal) < 0;
                    SelftestLog("TOOL signature on the rotated page saved → " + rectA + " dark " + da0 + "→" + da1 + ", " + rectB + " dark " + db0 + "→" + db1 +
                                ", annots=" + ProbeField(a1, "annots") + (bakedTwo ? "" : "  NOT BAKED"));
                }
                else SelftestLog("TOOL signature on the rotated page saved → FAILED (no rect: '" + rectA + "' '" + rectB + "')");
                // (10) 브라우저에 실제 입력으로 들어가는 마우스·글쇠로 한 번 더: 목록의 서명을 눌러 고르고, 쪽으로 옮겨, 눌러 놓고, 끌어 옮기고, Esc 로 그만둔다
                bool realOk = false;
                string spots = await tab.EvalTestAsync(SignatureSpotsJs(2, "0.35", "0.60"));
                int bx, by, px, py;
                if (int.TryParse(ProbeField(spots, "bx"), out bx) && int.TryParse(ProbeField(spots, "by"), out by) &&
                    int.TryParse(ProbeField(spots, "px"), out px) && int.TryParse(ProbeField(spots, "py"), out py))
                {
                    await CdpClick(tab, bx, by);                                   // 목록에서 서명을 고른다
                    await CdpMouse(tab, "mousePressed", px, py, true);              // 곧바로 이어진 누름(두 번 누르기)은 놓는 것으로 치지 않는다
                    await CdpMouse(tab, "mouseReleased", px, py, true);
                    await CdpMouse(tab, "mouseMoved", bx, by, false);              // (마우스는 다시 목록 위에)
                    await Task.Delay(500);
                    string r1 = await tab.EvalTestAsync(SignatureStateJs(px, py));  // 기다리는 중, 아직 아무것도 안 보인다
                    await CdpMouse(tab, "mouseMoved", px - 40, py - 25, false);
                    await CdpMouse(tab, "mouseMoved", px, py, false);
                    await Task.Delay(250);
                    string r2 = await tab.EvalTestAsync(SignatureStateJs(px, py));  // 마우스 자리에 보인다, 문서에는 없다
                    await CdpMouse(tab, "mousePressed", px, py, true);              // 누른다
                    await CdpMouse(tab, "mouseReleased", px, py, true);
                    await Task.Delay(400);
                    string r3 = await tab.EvalTestAsync(SignatureStateJs(px, py));  // 그 자리에 놓였고 선택되어 있다
                    await CdpMouse(tab, "mouseMoved", px + 70, py + 45, false);     // 놓은 뒤에는 따라오지 않는다
                    await Task.Delay(200);
                    string r4 = await tab.EvalTestAsync(SignatureStateJs(px, py));
                    await CdpMouse(tab, "mouseMoved", px, py, false);               // 놓은 서명을 끌어서 옮긴다
                    await CdpMouse(tab, "mousePressed", px, py, true);
                    await CdpMouse(tab, "mouseMoved", px + 15, py + 10, true);
                    await CdpMouse(tab, "mouseMoved", px + 40, py + 25, true);
                    await CdpMouse(tab, "mouseMoved", px + 60, py + 40, true);
                    await CdpMouse(tab, "mouseReleased", px + 60, py + 40, true);
                    await Task.Delay(400);
                    string r5 = await tab.EvalTestAsync(SignatureStateJs(px + 60, py + 40));
                    await CdpClick(tab, bx, by);                                   // 다시 고르고 쪽 위로 옮긴 뒤 Esc
                    await Task.Delay(400);
                    await CdpMouse(tab, "mouseMoved", px - 30, py - 80, false);
                    await CdpMouse(tab, "mouseMoved", px, py - 70, false);
                    await Task.Delay(250);
                    string r6 = await tab.EvalTestAsync(SignatureStateJs(px, py - 70));
                    await CdpEscape(tab);
                    await Task.Delay(300);
                    string r7 = await tab.EvalTestAsync(SignatureStateJs(px, py - 70));
                    realOk = ProbeField(r1, "placing") == "true" && ProbeField(r1, "shown") == "0" && ProbeField(r1, "doc") == "0" &&
                             ProbeField(r2, "shown") == "1" && ProbeField(r2, "here") == "true" && ProbeField(r2, "drawn") == "true" && ProbeField(r2, "selected") == "false" && ProbeField(r2, "doc") == "0" &&
                             ProbeField(r3, "placing") == "false" && ProbeField(r3, "here") == "true" && ProbeField(r3, "selected") == "true" && ProbeField(r3, "doc") == "1" &&
                             ProbeField(r4, "here") == "true" && ProbeField(r4, "shown") == "1" &&
                             ProbeField(r5, "here") == "true" && ProbeField(r5, "drawn") == "true" && ProbeField(r5, "doc") == "1" &&
                             ProbeField(r6, "placing") == "true" && ProbeField(r6, "shown") == "2" && ProbeField(r6, "here") == "true" && ProbeField(r6, "doc") == "1" &&
                             ProbeField(r7, "placing") == "false" && ProbeField(r7, "shown") == "1" && ProbeField(r7, "doc") == "1";
                    await tab.CaptureShotPublic("13_signature_real_input.png");
                    SelftestLog("TOOL signature with real input → " + spots + " → picked " + r1 + " → over the page " + r2 + " → pressed " + r3 + " → moved away " + r4 +
                                " → dragged " + r5 + " → picked again " + r6 + " → Esc " + r7 + (realOk ? "" : "  FAILED"));
                }
                else SelftestLog("TOOL signature with real input → FAILED (" + spots + ")");
                return baked && uiOk && hoverOk && placeOk && escOk && rotOk && afterOk && savedOk && crossOk && undoOk && bakedTwo && realOk;
            }
            catch (Exception ex)
            {
                SelftestLog("TOOL signature tool FAILED " + ex.Message);
                return false;
            }
            finally
            {
                try { if (tab != null && docs.Contains(tab)) RemoveTab(tab); } catch { }
            }
        }

        // 결과폴더\extra-flatten 에 PDF들을 넣어 두면, 하나씩 열어 주석을 전부 박아 넣는다(파일 자체를 고친다; 비교용 원본은 따로 둘 것).
        // 이름이 seed_ 로 시작하는 파일에는 먼저 시험용 서명·그림을 주석으로 저장해 <이름>.annotated.pdf 로 남긴 뒤 박아 넣는다.
        async Task<bool> SelftestFlattenExtra()
        {
            string extra = Path.Combine(SelftestDir, "extra-flatten");
            if (!Directory.Exists(extra)) return true;
            bool ok = true;
            foreach (string pdf in Directory.GetFiles(extra, "*.pdf").Where(f => !f.EndsWith(".annotated.pdf", StringComparison.OrdinalIgnoreCase)).OrderBy(f => f, StringComparer.OrdinalIgnoreCase))
            {
                DocTab tab = null;
                string name = Path.GetFileName(pdf);
                try
                {
                    bool seed = name.StartsWith("seed_", StringComparison.OrdinalIgnoreCase);
                    Flatten.TestOverride = false;
                    tab = await NewTab(pdf);
                    await WithTimeout(ExpectReady(tab), 30000);
                    await Task.Delay(400);
                    if (seed)
                    {
                        // 이미 한 번 박아 넣은 문서(이름에 twice)에는 자리를 옮겨 한 번 더 심는다
                        if (name.IndexOf("twice", StringComparison.OrdinalIgnoreCase) >= 0)
                            await tab.Core.ExecuteScriptAsync("window.__pkSeedShift = 120;");
                        await tab.EvalTestAsync(FlattenSeedJs);
                        await FlattenSaveAndReload(tab);
                        File.Copy(pdf, Path.ChangeExtension(pdf, null) + ".annotated.pdf", true);
                    }
                    Task<bool> reloaded = ExpectReady(tab);
                    FlattenOutcome r = await tab.FlattenAsync("all");
                    if (r.Done > 0) { await WithTimeout(reloaded, 30000); await Task.Delay(300); }
                    SelftestLog("FLATTEN extra " + name + " → done=" + r.Done + " skipped=" + r.Skipped + " blocked=" + r.Blocked + " failed=" + r.Failed +
                        " why=overlap:" + r.Overlap + ",comment:" + r.Comment + ",noAppearance:" + r.NoAppearance + ",special:" + r.Special + ",content:" + r.Content + " error=" + r.Error);
                    if (!string.IsNullOrEmpty(r.Error)) ok = false;
                }
                catch (Exception ex) { SelftestLog("FLATTEN extra " + name + " FAILED " + ex.Message); ok = false; }
                finally { try { if (tab != null && docs.Contains(tab)) RemoveTab(tab); } catch { } }
            }
            Flatten.TestOverride = true;
            return ok;
        }

        // ---------- 자체 시험: 그림 → PDF ----------

        static readonly Color[] TestQuad = { Color.FromArgb(255, 0, 0), Color.FromArgb(0, 255, 0), Color.FromArgb(0, 0, 255), Color.FromArgb(255, 255, 0) };

        // 네 칸(왼쪽 위·오른쪽 위·왼쪽 아래·오른쪽 아래)을 주어진 색으로 칠한 300×200 그림
        static Bitmap TestQuadBitmap(Color tl, Color tr, Color bl, Color br, System.Drawing.Imaging.PixelFormat format)
        {
            var bmp = new Bitmap(300, 200, format);
            bmp.SetResolution(96, 96);
            using (var g = Graphics.FromImage(bmp))
            {
                g.CompositingMode = CompositingMode.SourceCopy;
                using (var b = new SolidBrush(tl)) g.FillRectangle(b, 0, 0, 150, 100);
                using (var b = new SolidBrush(tr)) g.FillRectangle(b, 150, 0, 150, 100);
                using (var b = new SolidBrush(bl)) g.FillRectangle(b, 0, 100, 150, 100);
                using (var b = new SolidBrush(br)) g.FillRectangle(b, 150, 100, 150, 100);
            }
            return bmp;
        }

        // 색 인덱스 그림(8비트 팔레트, 1비트 흑백): 네 칸에 팔레트 번호를 써넣는다
        static Bitmap TestIndexedBitmap(System.Drawing.Imaging.PixelFormat format, Color[] palette, int tl, int tr, int bl, int br)
        {
            var bmp = new Bitmap(300, 200, format);
            bmp.SetResolution(96, 96);
            var pal = bmp.Palette;
            for (int i = 0; i < palette.Length && i < pal.Entries.Length; i++) pal.Entries[i] = palette[i];
            bmp.Palette = pal;
            var data = bmp.LockBits(new Rectangle(0, 0, 300, 200), System.Drawing.Imaging.ImageLockMode.WriteOnly, format);
            try
            {
                bool oneBit = format == System.Drawing.Imaging.PixelFormat.Format1bppIndexed;
                var row = new byte[data.Stride];
                for (int y = 0; y < 200; y++)
                {
                    Array.Clear(row, 0, row.Length);
                    for (int x = 0; x < 300; x++)
                    {
                        int v = y < 100 ? (x < 150 ? tl : tr) : (x < 150 ? bl : br);
                        if (oneBit) { if (v != 0) row[x >> 3] |= (byte)(0x80 >> (x & 7)); }
                        else row[x] = (byte)v;
                    }
                    Marshal.Copy(row, 0, IntPtr.Add(data.Scan0, y * data.Stride), row.Length);
                }
            }
            finally { bmp.UnlockBits(data); }
            return bmp;
        }

        static System.Drawing.Imaging.ImageCodecInfo TestCodec(string mime)
        {
            return System.Drawing.Imaging.ImageCodecInfo.GetImageEncoders().First(c => c.MimeType == mime);
        }

        // 시험용 그림들을 만든다. 돌려주는 값: 파일 경로 목록과, 쪽마다 기대하는 "가로x세로:네 칸 색"
        List<string> SelftestMakeImages(string dir, List<string> expect)
        {
            var files = new List<string>();
            Color r = TestQuad[0], g = TestQuad[1], b = TestQuad[2], y = TestQuad[3];
            string p;

            // 1) 24비트 PNG → 압축 데이터 그대로
            p = Path.Combine(dir, "01 rgb.png");
            using (var bmp = TestQuadBitmap(r, g, b, y, System.Drawing.Imaging.PixelFormat.Format24bppRgb)) bmp.Save(p, System.Drawing.Imaging.ImageFormat.Png);
            files.Add(p); expect.Add("225x150:ff0000,00ff00,0000ff,ffff00");

            // 2) 투명한 칸이 있는 PNG → 흰 바탕에 합쳐짐
            p = Path.Combine(dir, "02 alpha.png");
            using (var bmp = TestQuadBitmap(Color.FromArgb(0, 255, 0, 0), g, b, y, System.Drawing.Imaging.PixelFormat.Format32bppArgb)) bmp.Save(p, System.Drawing.Imaging.ImageFormat.Png);
            files.Add(p); expect.Add("225x150:ffffff,00ff00,0000ff,ffff00");

            // 3) 회전 정보(EXIF 방향 6)가 있는 JPEG → 시계 방향으로 90° 돌아간 모습(세로)으로 들어가야 함
            p = Path.Combine(dir, "03 rotated.jpg");
            using (var bmp = TestQuadBitmap(r, g, b, y, System.Drawing.Imaging.PixelFormat.Format24bppRgb))
            {
                var pi = (System.Drawing.Imaging.PropertyItem)System.Runtime.Serialization.FormatterServices.GetUninitializedObject(typeof(System.Drawing.Imaging.PropertyItem));
                pi.Id = 0x0112; pi.Type = 3; pi.Len = 2; pi.Value = new byte[] { 6, 0 };
                bmp.SetPropertyItem(pi);
                var ep = new System.Drawing.Imaging.EncoderParameters(1);
                ep.Param[0] = new System.Drawing.Imaging.EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 95L);
                bmp.Save(p, TestCodec("image/jpeg"), ep);
            }
            files.Add(p); expect.Add("150x225:0000ff,ff0000,ffff00,00ff00");

            // 4) GIF, 5) BMP → 풀어서 무손실로
            p = Path.Combine(dir, "04 anim.gif");
            using (var bmp = TestQuadBitmap(r, g, b, y, System.Drawing.Imaging.PixelFormat.Format24bppRgb)) bmp.Save(p, System.Drawing.Imaging.ImageFormat.Gif);
            files.Add(p); expect.Add("225x150:ff0000,00ff00,0000ff,ffff00");
            p = Path.Combine(dir, "05 plain.bmp");
            using (var bmp = TestQuadBitmap(r, g, b, y, System.Drawing.Imaging.PixelFormat.Format24bppRgb)) bmp.Save(p, System.Drawing.Imaging.ImageFormat.Bmp);
            files.Add(p); expect.Add("225x150:ff0000,00ff00,0000ff,ffff00");

            // 6) 두 쪽짜리 TIFF → 두 장 (둘째 쪽은 좌우가 바뀐 그림)
            p = Path.Combine(dir, "06 twopage.tif");
            using (var f1 = TestQuadBitmap(r, g, b, y, System.Drawing.Imaging.PixelFormat.Format24bppRgb))
            using (var f2 = TestQuadBitmap(g, r, y, b, System.Drawing.Imaging.PixelFormat.Format24bppRgb))
            {
                var ep = new System.Drawing.Imaging.EncoderParameters(1);
                ep.Param[0] = new System.Drawing.Imaging.EncoderParameter(System.Drawing.Imaging.Encoder.SaveFlag, (long)System.Drawing.Imaging.EncoderValue.MultiFrame);
                f1.Save(p, TestCodec("image/tiff"), ep);
                ep.Param[0] = new System.Drawing.Imaging.EncoderParameter(System.Drawing.Imaging.Encoder.SaveFlag, (long)System.Drawing.Imaging.EncoderValue.FrameDimensionPage);
                f1.SaveAdd(f2, ep);
                ep.Param[0] = new System.Drawing.Imaging.EncoderParameter(System.Drawing.Imaging.Encoder.SaveFlag, (long)System.Drawing.Imaging.EncoderValue.Flush);
                f1.SaveAdd(ep);
            }
            files.Add(p); expect.Add("225x150:ff0000,00ff00,0000ff,ffff00"); expect.Add("225x150:00ff00,ff0000,ffff00,0000ff");

            // 7) 팔레트 PNG(회색 네 단계) → 팔레트째 그대로
            p = Path.Combine(dir, "07 palette.png");
            var grays = new[] { Color.FromArgb(0, 0, 0), Color.FromArgb(85, 85, 85), Color.FromArgb(170, 170, 170), Color.FromArgb(255, 255, 255) };
            using (var bmp = TestIndexedBitmap(System.Drawing.Imaging.PixelFormat.Format8bppIndexed, grays, 0, 1, 2, 3)) bmp.Save(p, System.Drawing.Imaging.ImageFormat.Png);
            files.Add(p); expect.Add("225x150:000000,555555,aaaaaa,ffffff");

            // 8) 흑백 1비트 TIFF (스캔 문서 모양)
            p = Path.Combine(dir, "08 bilevel.tif");
            using (var bmp = TestIndexedBitmap(System.Drawing.Imaging.PixelFormat.Format1bppIndexed, new[] { Color.Black, Color.White }, 0, 1, 1, 0)) bmp.Save(p, System.Drawing.Imaging.ImageFormat.Tiff);
            files.Add(p); expect.Add("225x150:000000,ffffff,ffffff,000000");
            return files;
        }

        // 뷰어에서 쪽마다 크기(pt)와 네 칸 가운데의 색을 읽어 온다: "가로x세로:색,색,색,색;..."
        const string ImageProbeJs = @"
(async function () {
  try {
    var doc = window.PDFViewerApplication.pdfDocument, out = [];
    function hex(d) { return [d[0], d[1], d[2]].map(function (v) { return ('0' + v.toString(16)).slice(-2); }).join(''); }
    for (var n = 1; n <= doc.numPages; n++) {
      var page = await doc.getPage(n);
      var vp = page.getViewport({ scale: 1 });
      var c = document.createElement('canvas');
      c.width = Math.round(vp.width); c.height = Math.round(vp.height);
      var ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.fillStyle = '#808080'; ctx.fillRect(0, 0, c.width, c.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      var pts = [[0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]];
      var cols = pts.map(function (p) { return hex(ctx.getImageData(Math.floor(c.width * p[0]), Math.floor(c.height * p[1]), 1, 1).data); });
      out.push(Math.round(vp.width) + 'x' + Math.round(vp.height) + ':' + cols.join(','));
    }
    chrome.webview.postMessage('testresult|' + out.join(';'));
  } catch (e) { chrome.webview.postMessage('testresult|error:' + e); }
})();";

        // "가로x세로:색,..." 두 개가 같은지 (색은 채널마다 tol까지 달라도 됨: JPEG는 조금 달라진다)
        static bool ProbeMatches(string actual, string expected, int tol)
        {
            string[] a = actual.Split(':'), e = expected.Split(':');
            if (a.Length != 2 || e.Length != 2 || a[0] != e[0]) return false;
            string[] ac = a[1].Split(','), ec = e[1].Split(',');
            if (ac.Length != ec.Length) return false;
            for (int i = 0; i < ac.Length; i++)
            {
                if (ac[i].Length != 6 || ec[i].Length != 6) return false;
                for (int k = 0; k < 6; k += 2)
                {
                    int x = Convert.ToInt32(ac[i].Substring(k, 2), 16), y = Convert.ToInt32(ec[i].Substring(k, 2), 16);
                    if (Math.Abs(x - y) > tol) return false;
                }
            }
            return true;
        }

        async Task<string> SelftestProbePdf(string pdf, string shotName)
        {
            var tab = await NewTab(pdf);
            tab.ReadyTcs = new TaskCompletionSource<bool>();
            await WithTimeout(tab.ReadyTcs.Task, 30000);
            await Task.Delay(500);
            string r = await tab.EvalTestAsync(ImageProbeJs);
            if (shotName != null) await tab.CaptureShotPublic(shotName);
            RemoveTab(tab);
            return r;
        }

        static int CountPdfPages(string pdf)
        {
            string text = Encoding.GetEncoding(28591).GetString(File.ReadAllBytes(pdf));
            int n = 0, i = 0;
            while ((i = text.IndexOf("/Type /Page /Parent", i, StringComparison.Ordinal)) >= 0) { n++; i += 10; }
            return n;
        }

        async Task<bool> SelftestImagesToPdf(DocTab back)
        {
            bool ok = true;
            try
            {
                string dir = Path.Combine(SelftestDir, "img2pdf");
                Directory.CreateDirectory(dir);
                var expect = new List<string>();
                var files = SelftestMakeImages(dir, expect);

                // 1) 그림 크기 그대로, PDF 하나로
                string merged = Path.Combine(dir, "merged.pdf");
                var sw = Stopwatch.StartNew();
                var res = await ImagePdf.RunJobsAsync(new List<ImageJob> { new ImageJob(files, merged) }, PageFit.Image, CancellationToken.None, null);
                SelftestLog("TOOL img2pdf pages=" + res.Pages + " failed=" + res.Failed.Count + " bytes=" + (File.Exists(merged) ? new FileInfo(merged).Length : 0) +
                    " " + sw.ElapsedMilliseconds + "ms" + (res.Failed.Count > 0 ? " : " + string.Join(" / ", res.Failed) : ""));
                if (res.Pages != expect.Count || res.Failed.Count != 0) ok = false;
                else
                {
                    string probe = await SelftestProbePdf(merged, "07_img2pdf.png");
                    string[] got = probe.Split(';');
                    SelftestLog("TOOL img2pdf view → " + probe);
                    if (got.Length != expect.Count) ok = false;
                    else
                    {
                        for (int i = 0; i < got.Length; i++)
                        {
                            if (!ProbeMatches(got[i], expect[i], 40)) { SelftestLog("TOOL img2pdf page " + (i + 1) + " MISMATCH want " + expect[i] + " got " + got[i]); ok = false; }
                        }
                    }
                }

                // 2) A4에 맞춤: 가로 그림은 가로 A4, 세로로 돌아간 사진은 세로 A4
                string a4 = Path.Combine(dir, "a4.pdf");
                var resA4 = await ImagePdf.RunJobsAsync(new List<ImageJob> { new ImageJob(new[] { files[0], files[2] }, a4) }, PageFit.A4, CancellationToken.None, null);
                if (resA4.Pages != 2) { SelftestLog("TOOL img2pdf a4 pages=" + resA4.Pages); ok = false; }
                else
                {
                    string probe = await SelftestProbePdf(a4, null);
                    SelftestLog("TOOL img2pdf a4 view → " + probe);
                    // 842×595 쪽에 3:2 그림이 꽉 차게(위아래로 17pt 남음), 595×842 쪽에 2:3 그림이 가운데(위아래로 25pt 남음)
                    string[] got = probe.Split(';');
                    if (got.Length != 2 || !ProbeMatches(got[0], "842x595:ff0000,00ff00,0000ff,ffff00", 40) || !ProbeMatches(got[1], "595x842:0000ff,ff0000,ffff00,00ff00", 40)) ok = false;
                }

                // 3) 읽을 수 없는 파일은 건너뛰고 나머지로 만든다
                string junk = Path.Combine(dir, "09 broken.png");
                File.WriteAllBytes(junk, new byte[] { 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10 });
                string partial = Path.Combine(dir, "partial.pdf");
                var resBad = await ImagePdf.RunJobsAsync(new List<ImageJob> { new ImageJob(new[] { files[0], junk }, partial) }, PageFit.Image, CancellationToken.None, null);
                SelftestLog("TOOL img2pdf broken → pages=" + resBad.Pages + " failed=" + string.Join(" / ", resBad.Failed));
                if (resBad.Pages != 1 || resBad.Failed.Count != 1) ok = false;

                // 4) 탐색기 우클릭 경로: 파일마다 따로 뜬 프로그램들이 한데 모여 PDF 하나를 만드는지 (이름 순서: 1, 2, 10)
                string cli = Path.Combine(dir, "cli");
                Directory.CreateDirectory(cli);
                string c1 = Path.Combine(cli, "그림 1.png"), c2 = Path.Combine(cli, "그림 2.jpg"), c10 = Path.Combine(cli, "그림 10.bmp");
                File.Copy(files[0], c1, true); File.Copy(files[2], c2, true); File.Copy(files[4], c10, true);
                string flags = " --queue selftest --no-open --quiet ";
                var procs = new List<Process>();
                foreach (var f in new[] { c10, c1, c2 })
                {
                    var psi = new ProcessStartInfo(Application.ExecutablePath, "--img2pdf-merge" + flags + "\"" + f + "\"");
                    psi.UseShellExecute = false;
                    procs.Add(Process.Start(psi));
                }
                await Task.Run((Action)delegate { foreach (var pr in procs) pr.WaitForExit(40000); });
                string mergedCli = Path.Combine(cli, "그림 1 외 2장.pdf");
                var pdfs = Directory.GetFiles(cli, "*.pdf").Select(Path.GetFileName).ToArray();
                SelftestLog("TOOL img2pdf shell-merge → " + string.Join(" | ", pdfs) + " exit=" + string.Join(",", procs.Select(pr => pr.HasExited ? pr.ExitCode.ToString() : "running")));
                if (pdfs.Length != 1 || !File.Exists(mergedCli) || CountPdfPages(mergedCli) != 3) ok = false;
                else
                {
                    string probe = await SelftestProbePdf(mergedCli, null);
                    SelftestLog("TOOL img2pdf shell-merge view → " + probe);
                    string[] got = probe.Split(';');
                    if (got.Length != 3 || !ProbeMatches(got[0], expect[0], 40) || !ProbeMatches(got[1], expect[2], 40) || !ProbeMatches(got[2], expect[4], 40)) ok = false;
                }

                // 5) "PDF로 변환"(그림마다 하나씩): 두 파일 → PDF 두 개, 이미 있는 이름은 비켜 감
                File.WriteAllText(Path.Combine(cli, "그림 2.pdf"), "이미 있던 파일");
                procs.Clear();
                foreach (var f in new[] { c1, c2 })
                {
                    var psi = new ProcessStartInfo(Application.ExecutablePath, "--img2pdf" + flags + "\"" + f + "\"");
                    psi.UseShellExecute = false;
                    procs.Add(Process.Start(psi));
                }
                await Task.Run((Action)delegate { foreach (var pr in procs) pr.WaitForExit(40000); });
                pdfs = Directory.GetFiles(cli, "*.pdf").Select(Path.GetFileName).OrderBy(s => s, StringComparer.Ordinal).ToArray();
                SelftestLog("TOOL img2pdf shell-each → " + string.Join(" | ", pdfs));
                if (!File.Exists(Path.Combine(cli, "그림 1.pdf")) || !File.Exists(Path.Combine(cli, "그림 2 (2).pdf")) ||
                    File.ReadAllText(Path.Combine(cli, "그림 2.pdf")) != "이미 있던 파일" || pdfs.Length != 4) ok = false;

                // 6) 명령줄용: 창 없이 준 순서대로
                string direct = Path.Combine(cli, "direct.pdf");
                var dpsi = new ProcessStartInfo(Application.ExecutablePath, "--img2pdf-out \"" + direct + "\" --a4 \"" + c2 + "\" \"" + c1 + "\"");
                dpsi.UseShellExecute = false;
                var dp = Process.Start(dpsi);
                await Task.Run((Action)delegate { dp.WaitForExit(40000); });
                SelftestLog("TOOL img2pdf direct → exit=" + (dp.HasExited ? dp.ExitCode.ToString() : "running") + " pages=" + (File.Exists(direct) ? CountPdfPages(direct) : -1));
                if (!dp.HasExited || dp.ExitCode != 0 || !File.Exists(direct) || CountPdfPages(direct) != 2) ok = false;

                // 6-2) 뷰어 안의 흐름: 그림 파일을 "열면"(끌어다 놓기·두 번째 실행과 같은 길) PDF로 바뀌어 탭으로 열려야 한다
                string flowDir = Path.Combine(dir, "flow");
                Directory.CreateDirectory(flowDir);
                string fa = Path.Combine(flowDir, "사진 1.png"), fb = Path.Combine(flowDir, "사진 2.jpg");
                File.Copy(files[0], fa, true); File.Copy(files[2], fb, true);
                string flowPdf = Path.Combine(flowDir, "flow 사진 1 외 1장.pdf");
                int tabsBefore = docs.Count;
                OpenPaths(new List<string> { fb, fa });
                DocTab flowTab = null;
                for (int i = 0; i < 150 && flowTab == null; i++)
                {
                    await Task.Delay(100);
                    flowTab = docs.FirstOrDefault(d => string.Equals(d.DocPath, flowPdf, StringComparison.OrdinalIgnoreCase));
                }
                if (flowTab == null) { SelftestLog("TOOL img2pdf in-app flow FAILED: no tab for " + flowPdf + " exists=" + File.Exists(flowPdf)); ok = false; }
                else
                {
                    // 문서가 다 열릴 때까지 기다린다 (쪽 정보를 물어서 답이 오면 열린 것)
                    for (int i = 0; i < 100; i++)
                    {
                        bool loaded = false;
                        try { await flowTab.GetPageInfoAsync(); loaded = true; } catch { }
                        if (loaded) break;
                        await Task.Delay(200);
                    }
                    await Task.Delay(700);
                    string probe = await flowTab.EvalTestAsync(ImageProbeJs);
                    SelftestLog("TOOL img2pdf in-app flow → tabs " + tabsBefore + "→" + docs.Count + " view " + probe);
                    string[] got = probe.Split(';');
                    if (got.Length != 2 || !ProbeMatches(got[0], expect[0], 40) || !ProbeMatches(got[1], expect[2], 40)) ok = false;
                    RemoveTab(flowTab);
                }

                // 7) (선택) 결과폴더\extra-images 에 그림을 넣어 두면 전부 PDF 하나로 만들고, 뷰어가 그린 쪽들을 PNG로 내보낸다.
                //    여러 형식의 그림을 원본과 픽셀 단위로 비교하는 바깥 도구(파이썬 등)를 위한 것.
                string extra = Path.Combine(SelftestDir, "extra-images");
                if (Directory.Exists(extra))
                {
                    var list = ImagePdf.SortNatural(Directory.GetFiles(extra));
                    string extraPdf = Path.Combine(SelftestDir, "extra.pdf");
                    var sw2 = Stopwatch.StartNew();
                    var r2 = await ImagePdf.RunJobsAsync(new List<ImageJob> { new ImageJob(list, extraPdf) }, PageFit.Image, CancellationToken.None, null);
                    SelftestLog("TOOL img2pdf extra images=" + list.Count + " pages=" + r2.Pages + " " + sw2.ElapsedMilliseconds + "ms failed=" + string.Join(" / ", r2.Failed));
                    File.WriteAllLines(Path.Combine(SelftestDir, "extra-order.txt"), list.Select(f => Path.GetFileName(f)).ToArray(), new UTF8Encoding(false));
                    if (r2.Pages > 0)
                    {
                        var tab = await NewTab(extraPdf);
                        tab.ReadyTcs = new TaskCompletionSource<bool>();
                        await WithTimeout(tab.ReadyTcs.Task, 60000);
                        tab.ExportDir = Path.Combine(SelftestDir, "extra-pages");
                        string pageList = string.Join(",", Enumerable.Range(1, r2.Pages).Select(i => i.ToString()));
                        int rendered = await RunJsExport(tab, null, null, "pages2img|{\"format\":\"png\",\"dpi\":96,\"pages\":[" + pageList + "]}");
                        SelftestLog("TOOL img2pdf extra rendered=" + rendered);
                        if (rendered != r2.Pages) ok = false;
                        RemoveTab(tab);
                    }
                }

                if (back != null && docs.Contains(back)) SelectTab(back);
            }
            catch (Exception ex) { SelftestLog("TOOL img2pdf FAILED " + ex); ok = false; }
            return ok;
        }
    }

    // ===================================================================================
    //  헤더: 프로그램 색 띠 위에 크롬식 탭, "+", 오른쪽에 메뉴 버튼. 빈 자리를 끌면 창이 움직인다.
    // ===================================================================================
    class HeaderBar : Control
    {
        public static readonly Color Brand = Color.FromArgb(27, 78, 145);
        static readonly Color TextDark = Color.FromArgb(0x1F, 0x23, 0x28);

        readonly MainForm form;
        readonly Font tabFont;
        readonly ToolTip tip = new ToolTip();
        string[] labels = new string[0];
        ContextMenuStrip[] menus = new ContextMenuStrip[0];
        readonly List<Rectangle> tabRects = new List<Rectangle>();
        readonly List<Rectangle> closeRects = new List<Rectangle>();
        readonly List<Rectangle> buttonRects = new List<Rectangle>();
        Rectangle plusRect;
        int hoverTab = -1, hoverButton = -1, openMenu = -1;
        bool hoverClose, hoverPlus;
        string lastTip = "";

        [DllImport("user32.dll")]
        static extern bool ReleaseCapture();
        [DllImport("user32.dll")]
        static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);

        public HeaderBar(MainForm form)
        {
            this.form = form;
            SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.UserPaint |
                     ControlStyles.ResizeRedraw | ControlStyles.StandardDoubleClick, true);
            SetStyle(ControlStyles.Selectable, false);
            BackColor = Brand;
            tabFont = new Font("Malgun Gothic", 10f);
            Height = S(46);
            tip.ShowAlways = true;
        }

        int S(int px) { return form.Scale(px); }

        public void RefreshSize()
        {
            Height = S(46);
            Invalidate();
        }

        public void SetMenus(string[] labels, ContextMenuStrip[] menus)
        {
            this.labels = labels;
            this.menus = menus;
            foreach (var m in menus) m.Closed += delegate { openMenu = -1; Invalidate(); };
        }

        // 탭·버튼 자리 계산
        void DoLayout()
        {
            var docs = form.Docs;
            int pad = S(8), top = S(7), gap = S(3);
            int tabH = Height - top;

            buttonRects.Clear();
            int x = Width - pad;
            for (int i = labels.Length - 1; i >= 0; i--)
            {
                int w = TextRenderer.MeasureText(labels[i], tabFont).Width + S(20);
                x -= w;
                buttonRects.Insert(0, new Rectangle(x, S(9), w, Height - S(18)));
                x -= S(2);
            }
            int rightLimit = (buttonRects.Count > 0 ? buttonRects[0].Left : Width) - S(14);
            int plusW = S(30);
            int avail = rightLimit - pad - plusW - S(4);
            int n = docs.Count;
            int tabW = n > 0 ? Math.Max(S(96), Math.Min(S(300), avail / n)) : 0;

            tabRects.Clear();
            closeRects.Clear();
            int tx = pad;
            for (int i = 0; i < n; i++)
            {
                var r = new Rectangle(tx, top, tabW - gap, tabH);
                tabRects.Add(r);
                int cs = S(18);
                closeRects.Add(new Rectangle(r.Right - cs - S(7), r.Y + (r.Height - cs) / 2, cs, cs));
                tx += tabW;
            }
            plusRect = new Rectangle(tx + S(2), top + (tabH - S(28)) / 2, S(28), S(28));
        }

        static GraphicsPath RoundedTop(Rectangle r, int radius)
        {
            var p = new GraphicsPath();
            int d = radius * 2;
            p.AddArc(r.X, r.Y, d, d, 180, 90);
            p.AddArc(r.Right - d, r.Y, d, d, 270, 90);
            p.AddLine(r.Right, r.Bottom, r.X, r.Bottom);
            p.CloseFigure();
            return p;
        }

        static GraphicsPath Rounded(Rectangle r, int radius)
        {
            var p = new GraphicsPath();
            int d = radius * 2;
            p.AddArc(r.X, r.Y, d, d, 180, 90);
            p.AddArc(r.Right - d, r.Y, d, d, 270, 90);
            p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
            p.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
            p.CloseFigure();
            return p;
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            DoLayout();
            var g = e.Graphics;
            g.Clear(Brand);
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.TextRenderingHint = TextRenderingHint.ClearTypeGridFit;
            var docs = form.Docs;
            int active = form.ActiveIndex;
            var white = Color.White;

            for (int i = 0; i < docs.Count && i < tabRects.Count; i++)
            {
                var doc = docs[i];
                var r = tabRects[i];
                bool isActive = i == active;
                if (isActive)
                {
                    using (var path = RoundedTop(r, S(8)))
                    using (var b = new SolidBrush(white)) g.FillPath(b, path);
                }
                else if (i == hoverTab)
                {
                    using (var path = Rounded(new Rectangle(r.X, r.Y, r.Width, r.Height - S(2)), S(8)))
                    using (var b = new SolidBrush(Color.FromArgb(34, 255, 255, 255))) g.FillPath(b, path);
                }
                // 비활성 탭 사이 구분선
                if (!isActive && i + 1 < docs.Count && i + 1 != active && i != hoverTab && i + 1 != hoverTab)
                {
                    using (var p = new Pen(Color.FromArgb(80, 255, 255, 255)))
                        g.DrawLine(p, r.Right + 1, r.Y + S(10), r.Right + 1, r.Bottom - S(10));
                }
                Color fg = isActive ? TextDark : white;
                int textLeft = r.X + S(12);
                if (doc.Dirty)
                {
                    int dot = S(7);
                    using (var b = new SolidBrush(isActive ? Brand : white))
                        g.FillEllipse(b, textLeft, r.Y + (r.Height - dot) / 2, dot, dot);
                    textLeft += dot + S(7);
                }
                var cr = closeRects[i];
                var textRect = new Rectangle(textLeft, r.Y, Math.Max(10, cr.Left - S(6) - textLeft), r.Height);
                TextRenderer.DrawText(g, doc.TitleText, tabFont, textRect, fg,
                    TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis | TextFormatFlags.NoPrefix | TextFormatFlags.SingleLine);
                // 닫기 ×
                bool ch = i == hoverTab && hoverClose;
                if (ch)
                {
                    using (var b = new SolidBrush(isActive ? Color.FromArgb(28, 0, 0, 0) : Color.FromArgb(60, 255, 255, 255)))
                        g.FillEllipse(b, cr);
                }
                int inset = S(5);
                using (var p = new Pen(isActive ? Color.FromArgb(0x55, 0x5A, 0x62) : Color.FromArgb(230, 255, 255, 255), Math.Max(1f, S(1) * 1.1f)))
                {
                    g.DrawLine(p, cr.X + inset, cr.Y + inset, cr.Right - inset, cr.Bottom - inset);
                    g.DrawLine(p, cr.X + inset, cr.Bottom - inset, cr.Right - inset, cr.Y + inset);
                }
            }

            // 새 탭 +
            if (hoverPlus)
            {
                using (var path = Rounded(plusRect, S(6)))
                using (var b = new SolidBrush(Color.FromArgb(40, 255, 255, 255))) g.FillPath(b, path);
            }
            using (var p = new Pen(Color.FromArgb(235, 255, 255, 255), Math.Max(1f, S(1) * 1.3f)))
            {
                int cx = plusRect.X + plusRect.Width / 2, cy = plusRect.Y + plusRect.Height / 2, a = S(6);
                g.DrawLine(p, cx - a, cy, cx + a, cy);
                g.DrawLine(p, cx, cy - a, cx, cy + a);
            }

            // 메뉴 버튼
            for (int i = 0; i < labels.Length && i < buttonRects.Count; i++)
            {
                var br = buttonRects[i];
                if (i == hoverButton || i == openMenu)
                {
                    using (var path = Rounded(br, S(5)))
                    using (var b = new SolidBrush(Color.FromArgb(i == openMenu ? 60 : 36, 255, 255, 255))) g.FillPath(b, path);
                }
                TextRenderer.DrawText(g, labels[i], tabFont, br, white,
                    TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPrefix | TextFormatFlags.SingleLine);
            }
        }

        int HitTab(Point pt)
        {
            for (int i = 0; i < tabRects.Count; i++) if (tabRects[i].Contains(pt)) return i;
            return -1;
        }

        int HitButton(Point pt)
        {
            for (int i = 0; i < buttonRects.Count; i++) if (buttonRects[i].Contains(pt)) return i;
            return -1;
        }

        protected override void OnMouseMove(MouseEventArgs e)
        {
            base.OnMouseMove(e);
            DoLayout();
            int t = HitTab(e.Location);
            bool c = t >= 0 && closeRects[t].Contains(e.Location);
            bool p = plusRect.Contains(e.Location);
            int b = HitButton(e.Location);
            if (t != hoverTab || c != hoverClose || p != hoverPlus || b != hoverButton)
            {
                hoverTab = t; hoverClose = c; hoverPlus = p; hoverButton = b;
                Invalidate();
            }
            string tipText = t >= 0 ? (form.Docs[t].DocPath ?? "새 탭") : (p ? "열기 (Ctrl+O)" : "");
            if (tipText != lastTip) { lastTip = tipText; tip.SetToolTip(this, tipText); }
        }

        protected override void OnMouseLeave(EventArgs e)
        {
            base.OnMouseLeave(e);
            hoverTab = -1; hoverButton = -1; hoverClose = false; hoverPlus = false;
            Invalidate();
        }

        protected override void OnMouseDown(MouseEventArgs e)
        {
            base.OnMouseDown(e);
            DoLayout();
            int t = HitTab(e.Location);
            if (e.Button == MouseButtons.Middle)
            {
                if (t >= 0) { var d = form.Docs[t]; BeginInvoke((Action)delegate { form.CloseTab(d); }); }
                return;
            }
            if (e.Button != MouseButtons.Left) return;
            if (t >= 0)
            {
                var d = form.Docs[t];
                if (closeRects[t].Contains(e.Location)) BeginInvoke((Action)delegate { form.CloseTab(d); });
                else form.SelectTab(d);
                return;
            }
            if (plusRect.Contains(e.Location)) { form.OpenDialog(); return; }
            int b = HitButton(e.Location);
            if (b >= 0) { ShowMenu(b); return; }
            // 빈 자리: 두 번 누르면 최대화/복원, 끌면 창 이동
            if (e.Clicks == 2) { form.ToggleMaximize(); return; }
            ReleaseCapture();
            SendMessage(form.Handle, 0xA1 /* WM_NCLBUTTONDOWN */, (IntPtr)2 /* HTCAPTION */, IntPtr.Zero);
        }

        void ShowMenu(int i)
        {
            if (i < 0 || i >= menus.Length) return;
            openMenu = i;
            Invalidate();
            var br = buttonRects[i];
            menus[i].Show(this, new Point(br.Left, br.Bottom + S(2)));
        }
    }

    // 드롭다운 메뉴를 단순하고 밝게
    class MenuRenderer : ToolStripProfessionalRenderer
    {
        public MenuRenderer() : base(new MenuColors()) { RoundedEdges = false; }

        // 기본 체크 그림(16픽셀)은 화면 배율을 따라 커지지 않아 175%에서는 글자에 비해 너무 작다 → 글자 크기에 맞는 체크를 직접 그린다
        protected override void OnRenderItemCheck(ToolStripItemImageRenderEventArgs e)
        {
            var item = e.Item;
            var bounds = new Rectangle(0, 0, e.ImageRectangle.Right + 4, item.Height);
            TextRenderer.DrawText(e.Graphics, "✓", item.Font, bounds,
                item.Enabled ? Color.FromArgb(0x1B, 0x4E, 0x91) : SystemColors.GrayText,
                TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPadding);
        }
    }

    class MenuColors : ProfessionalColorTable
    {
        public override Color MenuItemSelected { get { return Color.FromArgb(0xE6, 0xEC, 0xF5); } }
        public override Color MenuItemSelectedGradientBegin { get { return MenuItemSelected; } }
        public override Color MenuItemSelectedGradientEnd { get { return MenuItemSelected; } }
        public override Color MenuItemBorder { get { return Color.FromArgb(0xC9, 0xD5, 0xE8); } }
        public override Color MenuBorder { get { return Color.FromArgb(0xC8, 0xCC, 0xD2); } }
        public override Color ToolStripDropDownBackground { get { return Color.White; } }
        public override Color ImageMarginGradientBegin { get { return Color.White; } }
        public override Color ImageMarginGradientMiddle { get { return Color.White; } }
        public override Color ImageMarginGradientEnd { get { return Color.White; } }
        public override Color SeparatorDark { get { return Color.FromArgb(0xE3, 0xE6, 0xEA); } }
        public override Color SeparatorLight { get { return Color.White; } }
    }

    // 제목 표시줄 색 (Windows 11)
    static class Chrome
    {
        [DllImport("dwmapi.dll")]
        static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int value, int size);
        const int DWMWA_BORDER_COLOR = 34, DWMWA_CAPTION_COLOR = 35, DWMWA_TEXT_COLOR = 36;

        static int ColorRef(Color c) { return c.R | (c.G << 8) | (c.B << 16); }

        public static void ApplyCaption(Form f, Color bg, Color fg)
        {
            try
            {
                int c = ColorRef(bg);
                DwmSetWindowAttribute(f.Handle, DWMWA_CAPTION_COLOR, ref c, 4);
                int t = ColorRef(fg);
                DwmSetWindowAttribute(f.Handle, DWMWA_TEXT_COLOR, ref t, 4);
                int b = ColorRef(bg);
                DwmSetWindowAttribute(f.Handle, DWMWA_BORDER_COLOR, ref b, 4);
            }
            catch { }
        }
    }

    // ===================================================================================
    //  탭 하나 = 문서 하나 (WebView2 + PDF.js 뷰어, 또는 시작 화면)
    // ===================================================================================
    class DocTab
    {
        const string Host = "pdfjs.local";
        static readonly string PdfjsDir = Path.GetFullPath(Path.Combine(MainForm.BaseDir, "pdfjs"));
        static readonly string StartDir = Path.GetFullPath(Path.Combine(MainForm.BaseDir, "start"));

        public readonly MainForm Form;
        public readonly WebView2 Web;
        public CoreWebView2 Core;

        public string DocPath;       // 지금 열린 파일의 실제 경로 (없으면 null = 시작 화면)
        string docToken;             // 뷰어가 파일을 요청할 때 쓰는 1회용 토큰
        string pageTitle = "";
        public bool Dirty;           // 저장 안 된 변경이 있는지
        public bool CloseAfterSave;  // 닫기 → 저장 → 저장 끝나면 닫기
        public bool ForceClose;      // 저장 여부 묻지 않고 닫기
        public bool Passive;         // 자체 시험 2차에서 열린 탭 (1차 시험 흐름을 돌리지 않음)
        bool passiveStarted;
        int selftestStep;
        string selftestSavedPath;

        // 내보내기 (뷰어가 /export/ 로 보내는 파일의 목적지)
        public string ExportDir;
        public string ExportTextPath;
        public ProgressForm ExportProgress;
        public TaskCompletionSource<int> ExportTcs;
        public TaskCompletionSource<bool> ReadyTcs;
        public TaskCompletionSource<string> TestResultTcs;
        public TaskCompletionSource<string> FlattenTcs;
        public string FlattenNoteShown;   // "박아 넣지 못한 것이 있다"는 창을 이미 보여 준 문서·사유 (같은 것을 저장할 때마다 띄우지 않게)
        public TaskCompletionSource<string> SavedTcs;   // 자체 시험: 다음 저장이 끝나면 저장된 경로로 끝난다
        public TaskCompletionSource<string> SaveFailedTcs;   // 자체 시험: 뷰어가 저장 실패를 알려 오면 끝난다

        public DocTab(MainForm form)
        {
            Form = form;
            Web = new WebView2();
            Web.Dock = DockStyle.Fill;
            Web.DefaultBackgroundColor = Color.White;
            Web.Visible = false;
        }

        public bool IsEmpty { get { return string.IsNullOrEmpty(DocPath) && !Dirty; } }
        public string DisplayName { get { return string.IsNullOrEmpty(DocPath) ? "새 탭" : Path.GetFileName(DocPath); } }

        // 탭에 쓰는 제목: 파일 이름(확장자 없이). PDF 안의 긴 제목은 쓰지 않는다
        public string TitleText
        {
            get
            {
                if (string.IsNullOrEmpty(DocPath)) return "새 탭";
                string n = Path.GetFileNameWithoutExtension(DocPath);
                return string.IsNullOrEmpty(n) ? DisplayName : n;
            }
        }

        // 창 제목에 쓰는 제목 (수정되면 * 앞에 붙음): PDF 제목이 있으면 그것, 없으면 파일 이름
        public string TabTitle
        {
            get
            {
                string t = (pageTitle ?? "").TrimStart('*', ' ');
                if (string.IsNullOrEmpty(DocPath) || string.IsNullOrEmpty(t)) t = TitleText;
                return (Dirty ? "*" : "") + t;
            }
        }

        public void Focus()
        {
            try { if (Web.Visible) Web.Focus(); } catch { }
        }

        public void Dispose()
        {
            try { Web.Dispose(); } catch { }
        }

        public async Task InitAsync(CoreWebView2Environment env, string injectScript, string path)
        {
            await Web.EnsureCoreWebView2Async(env);
            Core = Web.CoreWebView2;

            var s = Core.Settings;
            s.AreBrowserAcceleratorKeysEnabled = false; // 새로 고침 등 브라우저 단축키 차단 (편집 내용 보호)
            s.IsZoomControlEnabled = false;             // 확대/축소는 PDF.js가 담당
            s.IsPinchZoomEnabled = false;
            s.IsStatusBarEnabled = false;
            s.IsSwipeNavigationEnabled = false;
            s.IsGeneralAutofillEnabled = false;
            s.IsPasswordAutosaveEnabled = false;
            s.AreDevToolsEnabled = true;
            // SmartScreen 평판 조회 끄기: 내부 주소(pdfjs.local)는 조회가 안 되어 페이지를 열 때마다 2초씩 기다리게 했다
            try { s.IsReputationCheckingRequired = false; } catch { }

            // https://pdfjs.local/ 로 오는 모든 요청(문서·워커 포함)을 직접 처리한다:
            //   /web/, /build/ 등 정적 파일은 pdfjs 폴더, /start/ 는 시작 화면, /doc/ 는 열린 PDF, /save/ 는 저장, /export/ 는 내보내기
            // (폴더 매핑 SetVirtualHostNameToFolderMapping 은 WebResourceRequested 보다 먼저 응답해 버려 가로챌 수 없음)
            Core.AddWebResourceRequestedFilter("https://" + Host + "/*", CoreWebView2WebResourceContext.All, CoreWebView2WebResourceRequestSourceKinds.All);
            Core.WebResourceRequested += OnWebResourceRequested;
            Core.WebMessageReceived += OnWebMessageReceived;
            Core.DocumentTitleChanged += delegate { pageTitle = Core.DocumentTitle; Form.UpdateTitle(); };
            Core.NewWindowRequested += OnNewWindowRequested;
            Core.NavigationStarting += OnNavigationStarting;
            Core.ContextMenuRequested += OnContextMenuRequested;
            Core.DownloadStarting += OnDownloadStarting;
            Core.ProcessFailed += delegate(object o, CoreWebView2ProcessFailedEventArgs pe)
            {
                Program.Log("ProcessFailed " + pe.ProcessFailedKind + " " + pe.Reason);
            };

            Web.NavigationCompleted += delegate { Form.HideLoading(); Form.SelftestLog("NAV done at +" + Form.SinceStartMs + " ms"); };
            Form.SelftestLog("CORE ready at +" + Form.SinceStartMs + " ms");
            if (Form.SelftestDir != null) await SetupConsoleCapture();
            await Core.AddScriptToExecuteOnDocumentCreatedAsync(injectScript);
            NavigateTo(path);
        }

        // ---------- 문서 열기, 뷰어에 명령 ----------

        Task<byte[]> prefetch;     // 뷰어가 뜨는 동안 PDF를 미리 읽어 두는 작업
        string prefetchToken;
        public static int NotModifiedCount; // 캐시 재사용(304) 횟수 (시험 기록용)

        public void NavigateTo(string path)
        {
            DocPath = path;
            docToken = Guid.NewGuid().ToString("N");
            Dirty = false;
            pageTitle = "";
            prefetch = null;
            string url;
            if (!string.IsNullOrEmpty(path))
            {
                string fileUrl = "https://" + Host + "/doc/" + docToken + "/" + Uri.EscapeDataString(Path.GetFileName(path));
                url = "https://" + Host + "/web/viewer.html?file=" + Uri.EscapeDataString(fileUrl);
                Util.AddToRecent(path);
                try
                {
                    long size = new FileInfo(path).Length;
                    if (size <= 256L * 1024 * 1024)
                    {
                        string p = path;
                        prefetchToken = docToken;
                        prefetch = Task.Run(new Func<byte[]>(delegate { return File.ReadAllBytes(p); }));
                    }
                }
                catch { prefetch = null; }
            }
            else
            {
                url = "https://" + Host + "/start/start.html";
            }
            Core.Navigate(url);
            Form.UpdateTitle();
        }

        public void PostCommand(string command)
        {
            if (Core != null) Core.PostWebMessageAsString(command);
        }

        public void RequestSave()
        {
            PostCommand("save");
        }

        public void Rotate(List<int> pages, int delta)
        {
            var sb = new StringBuilder("{\"pages\":[");
            for (int i = 0; i < pages.Count; i++) { if (i > 0) sb.Append(','); sb.Append(pages[i]); }
            sb.Append("],\"delta\":").Append(delta).Append('}');
            PostCommand("rotate|" + sb);
        }

        // 박아 넣기 도구: 뷰어가 저장하면서 고른 종류의 주석을 쪽 내용으로 옮긴다.
        // 끝나면 "flattendone|done=3;skipped=0;blocked=0;failed=0;" 이 오고, 박아 넣은 것이 있으면 뷰어가 다시 불러오기를 청한다.
        public async Task<FlattenOutcome> FlattenAsync(string kind)
        {
            if (Core == null) throw new Exception("뷰어가 준비되지 않았습니다");
            var tcs = new TaskCompletionSource<string>();
            FlattenTcs = tcs;
            PostCommand("flatten|" + Flatten.SubtypesJson(kind));
            string reply = await MainForm.WithTimeout(tcs.Task, 180000);
            return FlattenOutcome.Parse(reply);
        }

        // 저장할 때 서명·그림을 자동으로 박아 넣을지를 뷰어에 알린다
        public void SendFlattenSetting()
        {
            PostCommand("flattenauto|" + (Flatten.OnSave ? "1" : "0"));
        }

        // "현재쪽|전체쪽|구조변경여부(0/1)"
        public async Task<string> GetPageInfoAsync()
        {
            if (Core == null) throw new Exception("뷰어가 준비되지 않았습니다");
            string r = await Core.ExecuteScriptAsync(
                "(function(){var a=window.PDFViewerApplication;if(!a||!a.pdfDocument)return '';var s=false;" +
                "try{s=!!(a.pdfThumbnailViewer&&a.pdfThumbnailViewer.hasStructuralChanges());}catch(e){}" +
                "return a.page+'|'+a.pagesCount+'|'+(s?1:0);})()");
            if (string.IsNullOrEmpty(r) || r == "null") throw new Exception("문서가 아직 열리지 않았습니다");
            r = r.Trim('"');
            if (r.Length == 0) throw new Exception("문서가 아직 열리지 않았습니다");
            return r;
        }

        public Task<string> EvalTestAsync(string js) { return EvalTestAsync(js, 20000); }

        public async Task<string> EvalTestAsync(string js, int timeoutMs)
        {
            var tcs = new TaskCompletionSource<string>();
            TestResultTcs = tcs;
            await Core.ExecuteScriptAsync(js);
            return await MainForm.WithTimeout(tcs.Task, timeoutMs);
        }

        // ---------- 뷰어의 요청 처리: 정적 파일, 시작 화면, 문서 바이트, 저장, 내보내기 ----------

        static byte[] ReadBody(CoreWebView2WebResourceRequestedEventArgs e, out string err)
        {
            err = null;
            try
            {
                var content = e.Request.Content;
                if (content == null) return null;
                using (var ms = new MemoryStream())
                {
                    content.CopyTo(ms);
                    return ms.ToArray();
                }
            }
            catch (Exception ex) { err = ex.Message; return null; }
        }

        static void RespondJson(CoreWebView2WebResourceRequestedEventArgs e, CoreWebView2Environment env, string json)
        {
            var bytes = Encoding.UTF8.GetBytes(json);
            e.Response = env.CreateWebResourceResponse(new MemoryStream(bytes), 200, "OK",
                "Content-Type: application/json; charset=utf-8\r\nCache-Control: no-store");
        }

        void OnWebResourceRequested(object sender, CoreWebView2WebResourceRequestedEventArgs e)
        {
            Uri uri;
            try { uri = new Uri(e.Request.Uri); } catch { return; }
            var env = Core.Environment;
            if (Form.SelftestDir != null) Form.SelftestLog("REQUEST " + e.Request.Method + " " + uri.AbsolutePath);
            if (!string.Equals(uri.Host, Host, StringComparison.OrdinalIgnoreCase)) return;
            string path = uri.AbsolutePath;

            if (path == "/favicon.ico")
            {
                e.Response = env.CreateWebResourceResponse(null, 204, "No Content", "");
                return;
            }

            if (path == "/start/recent.json")
            {
                RespondJson(e, env, RecentList.ToJson());
                return;
            }
            if (path == "/start/notice.json")
            {
                // 프로젝트 공지: 시작 때 받아 둔 JSON (아직 안 왔으면 기다렸다가 응답)
                var deferral = e.GetDeferral();
                Notice.Fetch(Form.SelftestDir).ContinueWith(delegate(Task<string> t)
                {
                    Form.BeginInvoke((Action)delegate
                    {
                        string json = (t.Status == TaskStatus.RanToCompletion && t.Result != null) ? t.Result : "{}";
                        RespondJson(e, env, json);
                        deferral.Complete();
                    });
                });
                return;
            }
            if (path.StartsWith("/start/"))
            {
                ServeStatic(e, env, StartDir, path.Substring("/start/".Length));
                return;
            }

            if (path.StartsWith("/doc/"))
            {
                string[] parts = path.Split('/');
                if (parts.Length >= 3 && parts[2] == docToken && !string.IsNullOrEmpty(DocPath) && File.Exists(DocPath))
                {
                    // 뷰어가 뜨는 동안 미리 읽어 둔 바이트가 있으면 그것으로 (네트워크 드라이브에서 특히 빠름)
                    var pre = prefetch;
                    if (pre != null && prefetchToken == docToken)
                    {
                        var deferral = e.GetDeferral();
                        var self = this;
                        pre.ContinueWith(delegate(Task<byte[]> t)
                        {
                            Form.BeginInvoke((Action)delegate
                            {
                                try
                                {
                                    if (t.Status == TaskStatus.RanToCompletion && t.Result != null)
                                    {
                                        e.Response = env.CreateWebResourceResponse(new MemoryStream(t.Result), 200, "OK",
                                            "Content-Type: application/pdf\r\nContent-Length: " + t.Result.Length + "\r\nCache-Control: no-store\r\nAccept-Ranges: none");
                                    }
                                    else
                                    {
                                        self.RespondDocFromDisk(e, env);
                                    }
                                }
                                catch (Exception ex)
                                {
                                    Program.Log("doc response failed: " + ex.Message);
                                    e.Response = env.CreateWebResourceResponse(null, 500, "Error", "Content-Type: text/plain");
                                }
                                deferral.Complete();
                            });
                        });
                        return;
                    }
                    RespondDocFromDisk(e, env);
                    return;
                }
                e.Response = env.CreateWebResourceResponse(null, 404, "Not Found", "Content-Type: text/plain");
                return;
            }

            if (path.StartsWith("/fontsubset"))
            {
                // 글자 고치기: 문서의 글꼴에 없는 글자를 그릴 글꼴 조각 (설치된 글꼴에서 필요한 글자만 잘라 준다)
                string fontErr;
                byte[] fontReq = ReadBody(e, out fontErr);
                string fontJson;
                try { fontJson = FontSubset.Handle(fontReq == null ? "" : Encoding.UTF8.GetString(fontReq)); }
                catch (Exception ex) { Program.Log("fontsubset error: " + ex); fontJson = Util.JsonResult(false, null, ex.Message, false); }
                RespondJson(e, env, fontJson);
                return;
            }

            if (path.StartsWith("/save/"))
            {
                var deferral = e.GetDeferral();
                string readErr;
                byte[] data = ReadBody(e, out readErr);
                bool saveAs = uri.Query.IndexOf("saveas=1", StringComparison.Ordinal) >= 0;
                bool needBackup = uri.Query.IndexOf("needbackup=1", StringComparison.Ordinal) >= 0;
                string suggested = Uri.UnescapeDataString(path.Substring("/save/".Length));
                Form.BeginInvoke((Action)delegate
                {
                    string resultJson;
                    try { resultJson = HandleSave(data, readErr, saveAs, suggested, needBackup); }
                    catch (Exception ex) { Program.Log("save error: " + ex); resultJson = Util.JsonResult(false, null, ex.Message, false); }
                    RespondJson(e, env, resultJson);
                    deferral.Complete();
                    if (selftestSavedPath != null)
                    {
                        string t = selftestSavedPath;
                        selftestSavedPath = null;
                        Form.BeginInvoke((Action)delegate { OnSelftestSaved(t); });
                    }
                });
                return;
            }

            if (path.StartsWith("/export/"))
            {
                string readErr;
                byte[] data = ReadBody(e, out readErr);
                string name = Uri.UnescapeDataString(path.Substring("/export/".Length));
                string result;
                try
                {
                    if (data == null) throw new Exception("데이터를 받지 못했습니다" + (readErr != null ? " (" + readErr + ")" : ""));
                    string target;
                    if (name == "__text__.txt")
                    {
                        if (string.IsNullOrEmpty(ExportTextPath)) throw new Exception("저장 위치가 정해지지 않았습니다");
                        target = ExportTextPath;
                        File.WriteAllText(target, Encoding.UTF8.GetString(data), new UTF8Encoding(true));
                    }
                    else
                    {
                        if (string.IsNullOrEmpty(ExportDir)) throw new Exception("내보내기 폴더가 정해지지 않았습니다");
                        Directory.CreateDirectory(ExportDir);
                        target = Path.Combine(ExportDir, Path.GetFileName(name));
                        File.WriteAllBytes(target, data);
                    }
                    result = Util.JsonResult(true, target, null, false);
                }
                catch (Exception ex)
                {
                    Program.Log("export failed: " + name + " : " + ex.Message);
                    result = Util.JsonResult(false, null, ex.Message, false);
                }
                RespondJson(e, env, result);
                return;
            }

            ServeStatic(e, env, PdfjsDir, path);
        }

        void RespondDocFromDisk(CoreWebView2WebResourceRequestedEventArgs e, CoreWebView2Environment env)
        {
            try
            {
                var fs = new FileStream(DocPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete, 1 << 16);
                e.Response = env.CreateWebResourceResponse(fs, 200, "OK",
                    "Content-Type: application/pdf\r\nContent-Length: " + fs.Length + "\r\nCache-Control: no-store\r\nAccept-Ranges: none");
            }
            catch (Exception ex)
            {
                Program.Log("open failed: " + DocPath + " : " + ex.Message);
                e.Response = env.CreateWebResourceResponse(null, 500, "Error", "Content-Type: text/plain");
            }
        }

        // 폴더의 정적 파일(viewer.html, *.mjs, cmaps, 글꼴, wasm, 번역, 시작 화면 ...)을 돌려준다.
        // ETag를 붙이고 같은 ETag로 다시 물으면 304로 답해, 브라우저가 캐시(컴파일된 스크립트 포함)를 재사용하게 한다.
        static void ServeStatic(CoreWebView2WebResourceRequestedEventArgs e, CoreWebView2Environment env, string rootDir, string path)
        {
            try
            {
                string rel = Uri.UnescapeDataString(path).TrimStart('/').Replace('/', Path.DirectorySeparatorChar);
                string full = Path.GetFullPath(Path.Combine(rootDir, rel));
                if (!full.StartsWith(rootDir + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase) || !File.Exists(full))
                {
                    e.Response = env.CreateWebResourceResponse(null, 404, "Not Found", "Content-Type: text/plain");
                    return;
                }
                var fi = new FileInfo(full);
                string etag = "\"" + fi.Length.ToString("x") + "-" + fi.LastWriteTimeUtc.Ticks.ToString("x") + "\"";
                string ifNoneMatch = null;
                try { if (e.Request.Headers.Contains("If-None-Match")) ifNoneMatch = e.Request.Headers.GetHeader("If-None-Match"); } catch { }
                if (ifNoneMatch != null && ifNoneMatch.Trim() == etag)
                {
                    Interlocked.Increment(ref NotModifiedCount);
                    e.Response = env.CreateWebResourceResponse(null, 304, "Not Modified", "ETag: " + etag + "\r\nCache-Control: no-cache");
                    return;
                }
                byte[] bytes = File.ReadAllBytes(full);
                e.Response = env.CreateWebResourceResponse(new MemoryStream(bytes), 200, "OK",
                    "Content-Type: " + Util.MimeFor(full) + "\r\nContent-Length: " + bytes.Length + "\r\nETag: " + etag + "\r\nCache-Control: no-cache");
            }
            catch (Exception ex)
            {
                Program.Log("static failed: " + path + " : " + ex.Message);
                e.Response = env.CreateWebResourceResponse(null, 500, "Error", "Content-Type: text/plain");
            }
        }

        // needBackup: 덮어쓰기 전의 파일을 백업하지 못하면 저장하지 않는다 (되돌릴 수 없는 "박아 넣기" 도구가 쓴다)
        string HandleSave(byte[] data, string readErr, bool saveAs, string suggestedName, bool needBackup)
        {
            if (data == null || data.Length == 0)
            {
                CloseAfterSave = false; Form.CancelClosing();
                return Util.JsonResult(false, null, "저장할 데이터를 받지 못했습니다" + (readErr != null ? " (" + readErr + ")" : ""), false);
            }
            if (data.Length < 5 || data[0] != (byte)'%' || data[1] != (byte)'P' || data[2] != (byte)'D' || data[3] != (byte)'F')
            {
                CloseAfterSave = false; Form.CancelClosing();
                return Util.JsonResult(false, null, "PDF 데이터가 아닙니다", false);
            }

            // 추출/내보내기("export:" 접두)는 항상 다른 파일로 저장하고, 현재 문서 경로는 바꾸지 않는다
            bool isExport = suggestedName != null && suggestedName.StartsWith("export:");
            if (isExport) { suggestedName = suggestedName.Substring("export:".Length); saveAs = true; }

            string target = DocPath;
            if (saveAs || string.IsNullOrEmpty(target))
            {
                using (var dlg = new SaveFileDialog())
                {
                    dlg.Title = isExport ? "추출한 페이지 저장" : "다른 이름으로 저장";
                    dlg.Filter = "PDF 파일 (*.pdf)|*.pdf";
                    dlg.DefaultExt = "pdf";
                    dlg.AddExtension = true;
                    dlg.OverwritePrompt = true;
                    dlg.FileName = !string.IsNullOrEmpty(suggestedName) ? suggestedName
                        : (!string.IsNullOrEmpty(target) ? Path.GetFileName(target) : "document.pdf");
                    if (!string.IsNullOrEmpty(target))
                    {
                        try { dlg.InitialDirectory = Path.GetDirectoryName(target); } catch { }
                    }
                    if (dlg.ShowDialog(Form) != DialogResult.OK)
                    {
                        CloseAfterSave = false; Form.CancelClosing();
                        return Util.JsonResult(false, null, null, true);
                    }
                    target = dlg.FileName;
                }
            }

            try
            {
                Util.WriteWithBackup(target, data, needBackup);
            }
            catch (Exception ex)
            {
                Program.Log("save failed: " + target + " : " + ex);
                CloseAfterSave = false; Form.CancelClosing();
                return Util.JsonResult(false, target, "파일을 쓰지 못했습니다: " + ex.Message, false);
            }

            if (!isExport)
            {
                DocPath = target;
                Dirty = false;
            }
            Util.AddToRecent(target);
            Form.UpdateTitle();
            if (CloseAfterSave)
            {
                CloseAfterSave = false;
                ForceClose = true;
                Form.BeginInvoke((Action)delegate { Form.RemoveTab(this); });
            }
            if (Form.SelftestDir != null && !Passive) selftestSavedPath = target;
            var saved = SavedTcs;
            if (saved != null) { SavedTcs = null; saved.TrySetResult(target); }
            return Util.JsonResult(true, target, null, false);
        }

        // ---------- 뷰어 → 호스트 메시지 ----------

        void OnWebMessageReceived(object sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            string msg;
            try { msg = e.TryGetWebMessageAsString(); } catch { return; }
            if (msg == null) return;
            int i = msg.IndexOf('|');
            string type = i < 0 ? msg : msg.Substring(0, i);
            string arg = i < 0 ? "" : msg.Substring(i + 1);
            switch (type)
            {
                case "open":
                    Form.OpenDialog();
                    break;
                case "openpath":
                    if (!string.IsNullOrEmpty(arg)) Form.OpenPaths(new List<string> { arg });
                    break;
                case "officetopdf":
                    Form.ToolOfficeToPdf();
                    break;
                case "imagestopdf":
                    Form.ToolImagesToPdf(null);
                    break;
                case "openurl":
                    Util.OpenExternal(arg);
                    break;
                case "drop":
                    {
                        var paths = new List<string>();
                        if (e.AdditionalObjects != null)
                        {
                            foreach (var o in e.AdditionalObjects)
                            {
                                var f = o as CoreWebView2File;
                                if (f != null && !string.IsNullOrEmpty(f.Path)) paths.Add(f.Path);
                            }
                        }
                        Form.OpenPaths(paths);
                        break;
                    }
                case "close":
                    Form.CloseTab(this);
                    break;
                case "nexttab":
                    Form.CycleTab(1);
                    break;
                case "prevtab":
                    Form.CycleTab(-1);
                    break;
                case "devtools":
                    Core.OpenDevToolsWindow();
                    break;
                case "dirty":
                    Dirty = arg == "1";
                    Form.UpdateTitle();
                    break;
                case "reload":
                    if (!string.IsNullOrEmpty(DocPath)) NavigateTo(DocPath);
                    break;
                case "flattendone":
                    {
                        var t = FlattenTcs;
                        if (t != null) { FlattenTcs = null; t.TrySetResult(arg); }
                        break;
                    }
                case "flatnote":
                    Form.OnFlattenNote(this, arg);
                    break;
                case "hello":
                    // 뷰어 스크립트가 시작하면서 설정을 묻는다 (문서가 다 열리기를 기다리지 않게)
                    SendFlattenSetting();
                    break;
                case "savefailed":
                    // 뷰어가 수정 내용을 PDF로 만들지 못해 저장을 그만둔 경우: "저장하고 닫기"를 기다리던 것을 푼다
                    Program.Log("save failed in the viewer: " + arg);
                    Form.SelftestLog("SAVE FAILED in viewer: " + arg);
                    CloseAfterSave = false;
                    Form.CancelClosing();
                    {
                        var t = SaveFailedTcs;
                        if (t != null) { SaveFailedTcs = null; t.TrySetResult(arg); }
                    }
                    break;
                case "progress":
                    {
                        int bar = arg.IndexOf('|');
                        string text = bar < 0 ? arg : arg.Substring(bar + 1);
                        if (ExportProgress != null) ExportProgress.SetMessage(text);
                        break;
                    }
                case "exportdone":
                    {
                        int n;
                        int.TryParse(arg, out n);
                        var t = ExportTcs;
                        if (t != null) t.TrySetResult(n);
                        break;
                    }
                case "exporterror":
                    {
                        var t = ExportTcs;
                        if (t != null) t.TrySetException(new Exception(arg));
                        break;
                    }
                case "error":
                    Program.Log("viewer error: " + arg);
                    if (Form.SelftestDir != null && !Passive) Form.SelftestFail("viewer error: " + arg);
                    break;
                case "log":
                    Program.Log("page: " + arg);
                    Form.SelftestLog("PAGE " + arg);
                    break;
                case "ready":
                    {
                        SendFlattenSetting();
                        var r = ReadyTcs;
                        if (r != null) { ReadyTcs = null; r.TrySetResult(true); }
                        if (Form.SelftestDir != null && !string.IsNullOrEmpty(DocPath))
                        {
                            if (Passive) { if (!passiveStarted) { passiveStarted = true; Form.OnPassiveTabReady(this); } }
                            else OnSelftestReady();
                        }
                        break;
                    }
                case "testresult":
                    {
                        var t = TestResultTcs;
                        if (t != null) { TestResultTcs = null; t.TrySetResult(arg); break; }
                        if (Form.SelftestDir != null) OnSelftestResult(arg);
                        break;
                    }
            }
        }

        // ---------- 링크, 메뉴, 내려받기 ----------

        void OnNewWindowRequested(object sender, CoreWebView2NewWindowRequestedEventArgs e)
        {
            e.Handled = true;
            Util.OpenExternal(e.Uri);
        }

        void OnNavigationStarting(object sender, CoreWebView2NavigationStartingEventArgs e)
        {
            if (e.Uri.StartsWith("https://" + Host + "/", StringComparison.OrdinalIgnoreCase)) return;
            e.Cancel = true;
            Util.OpenExternal(e.Uri);
        }

        void OnContextMenuRequested(object sender, CoreWebView2ContextMenuRequestedEventArgs e)
        {
            var keep = new HashSet<string> { "copy", "cut", "paste", "selectAll", "copyImage", "copyLinkLocation" };
            var items = e.MenuItems;
            for (int i = items.Count - 1; i >= 0; i--)
            {
                if (!keep.Contains(items[i].Name)) items.RemoveAt(i);
            }
            if (items.Count == 0) e.Handled = true;
        }

        void OnDownloadStarting(object sender, CoreWebView2DownloadStartingEventArgs e)
        {
            e.Handled = true; // 기본 내려받기 창 대신 저장 대화상자
            var deferral = e.GetDeferral();
            string suggested = e.ResultFilePath;
            Form.BeginInvoke((Action)delegate
            {
                try
                {
                    using (var dlg = new SaveFileDialog())
                    {
                        dlg.Title = "저장";
                        dlg.FileName = Path.GetFileName(suggested ?? "file");
                        dlg.Filter = "모든 파일 (*.*)|*.*";
                        dlg.OverwritePrompt = true;
                        if (dlg.ShowDialog(Form) == DialogResult.OK) e.ResultFilePath = dlg.FileName;
                        else e.Cancel = true;
                    }
                }
                finally { deferral.Complete(); }
            });
        }

        // ---------- 자체 시험 1차 (--selftest 폴더 파일.pdf): 열기→형광펜→저장→다시 열기 ----------

        const string HighlightTestJs = @"
(async function () {
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  var app = window.PDFViewerApplication;
  var spans = [];
  for (var i = 0; i < 40; i++) {
    var tl = document.querySelector("".page[data-page-number='1'] .textLayer"");
    spans = tl ? Array.prototype.filter.call(tl.querySelectorAll('span'), function (s) { return s.textContent.trim().length > 3; }) : [];
    if (spans.length >= 2) break;
    await sleep(250);
  }
  if (spans.length < 2) { chrome.webview.postMessage('testresult|highlight:no-text-layer'); return; }
  var r = document.createRange(); r.setStartBefore(spans[0]); r.setEndAfter(spans[Math.min(2, spans.length - 1)]);
  var sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(r);
  await sleep(400);
  var mgr = app.pdfViewer._layerProperties.annotationEditorUIManager;
  if (!mgr) { chrome.webview.postMessage('testresult|highlight:no-uimanager'); return; }
  mgr.highlightSelection('selftest');
  await sleep(1200);
  var n = app.pdfDocument.annotationStorage.size;
  chrome.webview.postMessage('testresult|highlight:size=' + n + ';hasChanges=' + app._hasChanges() + ';dirty=' + (window.__hostDirty ? 1 : 0) + ';title=' + document.title);
})();";

        const string ReopenTestJs = @"
(async function () {
  var app = window.PDFViewerApplication;
  try {
    var p = await app.pdfDocument.getPage(1);
    var a = await p.getAnnotations();
    chrome.webview.postMessage('testresult|reopen:' + a.length + ':' + a.map(function (x) { return x.subtype; }).join(','));
  } catch (e) { chrome.webview.postMessage('testresult|reopen:error:' + e); }
})();";

        async Task SetupConsoleCapture()
        {
            await Core.CallDevToolsProtocolMethodAsync("Runtime.enable", "{}");
            await Core.CallDevToolsProtocolMethodAsync("Log.enable", "{}");
            Core.GetDevToolsProtocolEventReceiver("Runtime.exceptionThrown").DevToolsProtocolEventReceived +=
                delegate(object o, CoreWebView2DevToolsProtocolEventReceivedEventArgs ev) { Form.SelftestLog("EXCEPTION " + Util.Truncate(ev.ParameterObjectAsJson, 2000)); };
            Core.GetDevToolsProtocolEventReceiver("Runtime.consoleAPICalled").DevToolsProtocolEventReceived +=
                delegate(object o, CoreWebView2DevToolsProtocolEventReceivedEventArgs ev)
                {
                    string j = ev.ParameterObjectAsJson;
                    if (j.Contains("\"type\":\"error\"") || j.Contains("\"type\":\"warning\"")) Form.SelftestLog("CONSOLE " + Util.Truncate(j, 2000));
                };
            Core.GetDevToolsProtocolEventReceiver("Log.entryAdded").DevToolsProtocolEventReceived +=
                delegate(object o, CoreWebView2DevToolsProtocolEventReceivedEventArgs ev) { Form.SelftestLog("LOG " + Util.Truncate(ev.ParameterObjectAsJson, 2000)); };
        }

        public Task CaptureShotPublic(string name)
        {
            return CaptureShot(name);
        }

        async Task CaptureShot(string name)
        {
            using (var fs = new FileStream(Path.Combine(Form.SelftestDir, name), FileMode.Create))
            {
                await Core.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png, fs);
            }
            Form.SelftestLog("CAPTURED " + name);
        }

        async void OnSelftestReady()
        {
            try
            {
                if (selftestStep == 0)
                {
                    selftestStep = 1;
                    Form.SelftestLog("READY step1 title=" + Core.DocumentTitle);
                    await Task.Delay(1500);
                    await CaptureShot("01_open.png");
                    await Core.ExecuteScriptAsync(HighlightTestJs);
                }
                else if (selftestStep == 2)
                {
                    selftestStep = 3;
                    Form.SelftestLog("READY step3 (reopened) title=" + Core.DocumentTitle);
                    await Task.Delay(1500);
                    await CaptureShot("02_reopened.png");
                    await Core.ExecuteScriptAsync(ReopenTestJs);
                }
            }
            catch (Exception ex) { Form.SelftestFail("ready step error: " + ex); }
        }

        void OnSelftestResult(string arg)
        {
            Form.SelftestLog("RESULT " + arg);
            if (selftestStep == 1)
            {
                if (arg.StartsWith("highlight:size=") && !arg.StartsWith("highlight:size=0;"))
                    RequestSave();
                else
                    Form.SelftestFail("highlight failed: " + arg);
            }
            else if (selftestStep == 3)
            {
                bool ok = arg.StartsWith("reopen:") && !arg.StartsWith("reopen:0") && !arg.Contains("error");
                Form.SelftestFinish(ok);
            }
        }

        void OnSelftestSaved(string target)
        {
            try { Form.SelftestLog("SAVED " + target + " bytes=" + new FileInfo(target).Length + " dirty=" + Dirty); } catch { }
            selftestStep = 2;
            NavigateTo(target);
        }
    }

    // 간단한 설정: %LOCALAPPDATA%\PDF뷰어\settings.txt, 한 줄에 "키=값"
    static class Settings
    {
        static readonly object sync = new object();
        static string FilePath { get { return Path.Combine(MainForm.DataDir, "settings.txt"); } }

        static Dictionary<string, string> Load()
        {
            var d = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            try
            {
                if (File.Exists(FilePath))
                {
                    foreach (var line in File.ReadAllLines(FilePath, Encoding.UTF8))
                    {
                        int i = line.IndexOf('=');
                        if (i > 0) d[line.Substring(0, i).Trim()] = line.Substring(i + 1).Trim();
                    }
                }
            }
            catch { }
            return d;
        }

        public static string Get(string key, string fallback)
        {
            lock (sync)
            {
                string v;
                return Load().TryGetValue(key, out v) ? v : fallback;
            }
        }

        public static void Set(string key, string value)
        {
            lock (sync)
            {
                try
                {
                    var d = Load();
                    d[key] = value;
                    Directory.CreateDirectory(MainForm.DataDir);
                    File.WriteAllLines(FilePath, d.Select(kv => kv.Key + "=" + kv.Value).ToArray(), Encoding.UTF8);
                }
                catch (Exception ex) { Program.Log("settings: " + ex.Message); }
            }
        }
    }

    // 서명·주석 박아 넣기 설정
    static class Flatten
    {
        public static bool? TestOverride;   // 자체 시험용: 값이 있으면 설정 파일 대신 이것을 쓴다

        // 저장할 때 새로 넣은 서명·그림(도장)을 자동으로 박아 넣을지 (기본: 켬)
        public static bool OnSave
        {
            get { return TestOverride.HasValue ? TestOverride.Value : Settings.Get("flatten_on_save", "1") != "0"; }
            set { if (TestOverride.HasValue) TestOverride = value; else Settings.Set("flatten_on_save", value ? "1" : "0"); }
        }

        // 도구에서 마지막으로 고른 범위: sign(서명·그림) | draw(+손으로 그린 것) | all(+형광펜·밑줄·도형·글상자)
        public static string Kind
        {
            get { string k = Settings.Get("flatten_kind", "sign"); return (k == "draw" || k == "all") ? k : "sign"; }
            set { Settings.Set("flatten_kind", value); }
        }

        // PDF 주석 종류 이름의 목록 (뷰어에 넘기는 JSON 배열). 메모 쪽지(Text)·링크·양식 칸은 어떤 경우에도 넣지 않는다.
        public static string SubtypesJson(string kind)
        {
            if (kind == "all")
                return "[\"Stamp\",\"Ink\",\"FreeText\",\"Highlight\",\"Underline\",\"StrikeOut\",\"Squiggly\",\"Line\",\"Square\",\"Circle\",\"Polygon\",\"PolyLine\",\"Caret\"]";
            if (kind == "draw") return "[\"Stamp\",\"Ink\"]";
            return "[\"Stamp\"]";
        }
    }

    // 박아 넣기 결과: 뷰어가 "done=3;skipped=1;blocked=0;failedPages=0;overlap=1;...;error=...;" 꼴로 알려 준다
    class FlattenOutcome
    {
        public int Done, Skipped, Blocked, Failed;
        public int NoAppearance, Special, Comment, Overlap, Content;   // 박지 않고 둔 이유별 수 (합이 Skipped)
        public string Error;

        public static FlattenOutcome Parse(string s)
        {
            var r = new FlattenOutcome();
            foreach (string part in (s ?? "").Split(';'))
            {
                int i = part.IndexOf('=');
                if (i <= 0) continue;
                string k = part.Substring(0, i), v = part.Substring(i + 1);
                int n;
                int.TryParse(v, out n);
                if (k == "done") r.Done = n;
                else if (k == "skipped") r.Skipped = n;
                else if (k == "blocked") r.Blocked = n;
                else if (k == "failedPages") r.Failed = n;
                else if (k == "noAppearance") r.NoAppearance = n;
                else if (k == "special") r.Special = n;
                else if (k == "comment") r.Comment = n;
                else if (k == "overlap") r.Overlap = n;
                else if (k == "content") r.Content = n;
                else if (k == "error") r.Error = v;
            }
            return r;
        }

        public string Summary()
        {
            return "done=" + Done + " skipped=" + Skipped + " blocked=" + Blocked + " failed=" + Failed +
                   " (noAppearance=" + NoAppearance + " special=" + Special + " comment=" + Comment + " overlap=" + Overlap + " content=" + Content + ") error=" + Error;
        }

        // 박지 않고 주석으로 둔 것들을 이유별로 한 줄씩
        public string ReasonLines()
        {
            var sb = new StringBuilder();
            if (Blocked > 0) sb.Append("\n· " + Blocked + "개: 전자서명(또는 사용 권한 서명)이 들어 있는 문서입니다. 쪽 내용을 바꾸면 그 서명이 '서명 후 변경됨'으로 표시됩니다.");
            if (Overlap > 0) sb.Append("\n· " + Overlap + "개: 다른 주석이나 양식 칸 위에 겹쳐 있습니다. 박아 넣으면 그 밑에 깔려 가려질 수 있습니다.");
            if (Comment > 0) sb.Append("\n· " + Comment + "개: 댓글이 달려 있습니다. 박아 넣으면 댓글이 없어집니다.");
            if (NoAppearance > 0) sb.Append("\n· " + NoAppearance + "개: 모양 정보가 들어 있지 않습니다 (한글 글상자가 대표적입니다).");
            if (Special > 0) sb.Append("\n· " + Special + "개: 표시 방식이 특수해 쪽 내용으로는 똑같이 그릴 수 없습니다.");
            if (Content > 0) sb.Append("\n· " + Content + "개: 그 쪽의 내용이 온전하지 않아 덧붙일 수 없습니다.");
            int other = Skipped - (Overlap + Comment + NoAppearance + Special + Content);
            if (other > 0) sb.Append("\n· " + other + "개: 그 밖의 이유");
            if (Failed > 0 && Content == 0) sb.Append("\n· " + Failed + "쪽은 내용을 읽지 못했습니다.");
            return sb.ToString();
        }
    }

    // 프로젝트 공지: 프로젝트 사이트의 정적 파일 notice.json 하나를 시작할 때 한 번 받는다.
    //   {} 이면 아무것도 안 보임. 필드: id, text, text_ko, url(https만), label, label_ko, kind(info|update|sponsor), until(YYYY-MM-DD)
    //   계정·쿠키·식별자 없음. 4초 안에 안 오면 포기. 설정 notice=0 이면 아예 요청하지 않음. notice_url= 로 주소를 바꿀 수 있음.
    static class Notice
    {
        public const string ProjectUrl = "https://github.com/taeheekim2024-star/pikapdf";
        const string DefaultUrl = "https://taeheekim2024-star.github.io/pikapdf/notice.json";
        static Task<string> task;
        static readonly object sync = new object();

        public static bool Enabled
        {
            get { return Settings.Get("notice", "1") != "0"; }
            set { Settings.Set("notice", value ? "1" : "0"); }
        }

        public static string Url { get { return Settings.Get("notice_url", DefaultUrl); } }

        // 한 번만 요청하고 결과를 나눠 쓴다. 자체 시험에서는 시험 폴더의 notice.json 을 대신 쓴다 (네트워크 없이 화면 확인).
        public static Task<string> Fetch(string selftestDir)
        {
            lock (sync)
            {
                if (task != null) return task;
                // 이 프로그램은 대상 프레임워크 표시 없이 빌드되어 .NET 이 https 에 옛 규격(SSL 3.0·TLS 1.0)만 쓴다. 요즘 서버는(GitHub Pages 도) TLS 1.2 부터 받아서
                // 1.2~1.4.0 판은 공지를 한 번도 받지 못했다 (log.txt 에 시작할 때마다 "notice: 이 요청을 보내는 동안 오류…"). TLS 1.2 로 정한다 (3072 = Tls12)
                try { System.Net.ServicePointManager.SecurityProtocol = (System.Net.SecurityProtocolType)3072; } catch { }
                if (selftestDir != null)
                {
                    string local = Path.Combine(selftestDir, "notice.json");
                    string text = File.Exists(local) ? File.ReadAllText(local, Encoding.UTF8) : "{}";
                    task = Task.FromResult(Sanitize(text));
                    return task;
                }
                if (!Enabled)
                {
                    task = Task.FromResult("{}");
                    return task;
                }
                string url = Url;
                task = Task.Run(new Func<string>(delegate
                {
                    try
                    {
                        using (var client = new System.Net.Http.HttpClient())
                        {
                            client.Timeout = TimeSpan.FromSeconds(4);
                            client.DefaultRequestHeaders.UserAgent.ParseAdd("PdfViewer/" + MainForm.AppVersion);
                            var resp = client.GetAsync(url).Result;
                            if (!resp.IsSuccessStatusCode) return "{}";
                            var bytes = resp.Content.ReadAsByteArrayAsync().Result;
                            if (bytes.Length > 8192) return "{}";
                            return Sanitize(Encoding.UTF8.GetString(bytes));
                        }
                    }
                    catch (Exception ex)
                    {
                        Program.Log("notice: " + (ex.InnerException != null ? ex.InnerException.Message : ex.Message));
                        return "{}";
                    }
                }));
                return task;
            }
        }

        // JSON 객체처럼 생긴 것만 통과시킨다 (파싱은 시작 화면 쪽 스크립트가 한다)
        static string Sanitize(string text)
        {
            if (text == null) return "{}";
            string s = text.Trim().TrimStart('﻿');
            if (!s.StartsWith("{") || !s.EndsWith("}")) return "{}";
            return s;
        }
    }

    // 최근 문서 목록 (시작 화면용): %LOCALAPPDATA%\PDF뷰어\recent.txt, 한 줄에 "경로|시각"
    static class RecentList
    {
        static readonly object sync = new object();
        static string FilePath { get { return Path.Combine(MainForm.DataDir, "recent.txt"); } }

        public static void Add(string path)
        {
            try
            {
                lock (sync)
                {
                    var lines = new List<string>();
                    if (File.Exists(FilePath)) lines.AddRange(File.ReadAllLines(FilePath, Encoding.UTF8));
                    lines.RemoveAll(l => string.Equals(l.Split('|')[0], path, StringComparison.OrdinalIgnoreCase));
                    lines.Insert(0, path + "|" + DateTime.Now.ToString("yyyy-MM-dd HH:mm"));
                    if (lines.Count > 20) lines.RemoveRange(20, lines.Count - 20);
                    Directory.CreateDirectory(MainForm.DataDir);
                    File.WriteAllLines(FilePath, lines, Encoding.UTF8);
                }
            }
            catch (Exception ex) { Program.Log("recent: " + ex.Message); }
        }

        public static string ToJson()
        {
            var sb = new StringBuilder("[");
            try
            {
                string[] lines;
                lock (sync) { lines = File.Exists(FilePath) ? File.ReadAllLines(FilePath, Encoding.UTF8) : new string[0]; }
                int n = 0;
                foreach (var line in lines)
                {
                    var parts = line.Split('|');
                    string p = parts[0];
                    if (string.IsNullOrWhiteSpace(p) || !File.Exists(p)) continue;
                    if (n++ > 0) sb.Append(',');
                    sb.Append("{\"name\":").Append(Util.JsonStr(Path.GetFileName(p)))
                      .Append(",\"dir\":").Append(Util.JsonStr(Path.GetDirectoryName(p) ?? ""))
                      .Append(",\"path\":").Append(Util.JsonStr(p))
                      .Append(",\"when\":").Append(Util.JsonStr(parts.Length > 1 ? parts[1] : ""))
                      .Append('}');
                    if (n >= 12) break;
                }
            }
            catch (Exception ex) { Program.Log("recent json: " + ex.Message); }
            return sb.Append(']').ToString();
        }
    }

    // 창의 실제 화면 배율에 대화상자를 맞춘다.
    // 이 프로그램에서는 WinForms가 화면 배율을 100%(DeviceDpi 96)로만 알고 있어 대화상자의 칸 크기를 스스로 키우지 못하는데,
    // 글자는 실제 배율(예: 175%)로 그려져서 칸보다 커지고 잘린다. 그래서 그 차이만큼 폼과 안의 컨트롤을 직접 키운다.
    static class DpiUtil
    {
        [DllImport("user32.dll")]
        static extern uint GetDpiForWindow(IntPtr hwnd);
        [DllImport("user32.dll")]
        static extern uint GetDpiForSystem();

        public static int Of(Control c)
        {
            try
            {
                if (c != null && c.IsHandleCreated)
                {
                    int d = (int)GetDpiForWindow(c.Handle);
                    if (d > 0) return d;
                }
            }
            catch { }
            try { int d = (int)GetDpiForSystem(); if (d > 0) return d; } catch { }
            return 96;
        }

        // 폼이 뜨기 직전(OnLoad의 맨 앞)에 한 번 부른다. 글꼴은 pt 단위라 손대지 않는다.
        public static void FitForm(Form f)
        {
            int real = Of(f.Owner != null ? (Control)f.Owner : f);
            float k = real / (float)Math.Max(1, f.DeviceDpi);
            if (Math.Abs(k - 1f) < 0.02f) return;
            f.Scale(new SizeF(k, k));
        }
    }

    // ===================================================================================
    //  진행 창
    // ===================================================================================
    class ProgressForm : Form
    {
        public bool NoActivate;   // 자체 시험에서 화면 밖에 띄울 때 포커스를 가져오지 않게
        protected override bool ShowWithoutActivation { get { return NoActivate; } }

        protected override void OnLoad(EventArgs e)
        {
            DpiUtil.FitForm(this);
            base.OnLoad(e);
            if (!Modal && StartPosition == FormStartPosition.CenterScreen) CenterToScreen();
        }

        readonly Label label;
        public readonly CancellationTokenSource Cts = new CancellationTokenSource();
        bool finished;
        readonly bool canCancel;

        // 작업이 끝나기 전에 창을 닫으려 하면(Alt+F4 등): 취소할 수 있는 작업은 취소로 받아들이고, 아니면 끝날 때까지 닫지 않는다
        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (!finished && e.CloseReason == CloseReason.UserClosing)
            {
                if (canCancel) { try { Cts.Cancel(); } catch { } }
                else { e.Cancel = true; return; }
            }
            base.OnFormClosing(e);
        }

        public ProgressForm(string title, string message, bool cancellable)
        {
            canCancel = cancellable;
            AutoScaleDimensions = new SizeF(96F, 96F);
            AutoScaleMode = AutoScaleMode.Dpi;
            Font = new Font("Malgun Gothic", 9F);
            Text = title;
            FormBorderStyle = FormBorderStyle.FixedDialog;
            ControlBox = false;
            MaximizeBox = false;
            MinimizeBox = false;
            ShowInTaskbar = false;
            StartPosition = FormStartPosition.CenterParent;
            ClientSize = new Size(420, cancellable ? 130 : 96);

            label = new Label();
            label.Location = new Point(16, 14);
            label.Size = new Size(388, 40);
            label.Text = message;
            Controls.Add(label);

            var bar = new ProgressBar();
            bar.Location = new Point(16, 58);
            bar.Size = new Size(388, 18);
            bar.Style = ProgressBarStyle.Marquee;
            bar.MarqueeAnimationSpeed = 30;
            Controls.Add(bar);

            if (cancellable)
            {
                var cancel = new Button();
                cancel.Text = "취소";
                cancel.Size = new Size(84, 28);
                cancel.Location = new Point(320, 88);
                cancel.Click += delegate { cancel.Enabled = false; label.Text = "취소하는 중…"; Cts.Cancel(); };
                Controls.Add(cancel);
                CancelButton = cancel;
            }
        }

        public void SetMessage(string s)
        {
            if (IsDisposed) return;
            if (InvokeRequired) { BeginInvoke((Action)delegate { SetMessage(s); }); return; }
            label.Text = s;
        }

        public void Finish()
        {
            if (IsDisposed || finished) return;
            if (InvokeRequired) { BeginInvoke((Action)Finish); return; }
            finished = true;
            DialogResult = DialogResult.OK;
            Close();
        }
    }

    // ===================================================================================
    //  작은 대화상자들
    // ===================================================================================
    class DialogBase : Form
    {
        protected readonly Button okButton = new Button();
        protected readonly Button cancelButton = new Button();
        public bool NoActivate;   // 자체 시험에서 화면 밖에 띄울 때 포커스를 가져오지 않게
        protected override bool ShowWithoutActivation { get { return NoActivate; } }

        protected DialogBase(string title, int width, int height)
        {
            AutoScaleDimensions = new SizeF(96F, 96F);
            AutoScaleMode = AutoScaleMode.Dpi;
            Font = new Font("Malgun Gothic", 9F);
            Text = title;
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = false;
            ShowInTaskbar = false;
            StartPosition = FormStartPosition.CenterParent;
            ClientSize = new Size(width, height);
            okButton.Text = "확인";
            okButton.Size = new Size(84, 28);
            okButton.Location = new Point(width - 184, height - 40);
            okButton.DialogResult = DialogResult.OK;
            cancelButton.Text = "취소";
            cancelButton.Size = new Size(84, 28);
            cancelButton.Location = new Point(width - 94, height - 40);
            cancelButton.DialogResult = DialogResult.Cancel;
            Controls.Add(okButton);
            Controls.Add(cancelButton);
            AcceptButton = okButton;
            CancelButton = cancelButton;
        }

        protected Label AddLabel(string text, int x, int y, int w, int h, bool emphasize = false)
        {
            var l = new Label();
            l.Text = text;
            l.Location = new Point(x, y);
            l.Size = new Size(w, h);
            if (emphasize) l.ForeColor = Color.FromArgb(0xB0, 0x30, 0x20);
            Controls.Add(l);
            return l;
        }

        // 선택 단추(라디오)는 같은 부모 안에서 하나만 선택된다. 한 대화상자에 선택 묶음이 둘 이상이면
        // 묶음마다 BeginGroup ~ EndGroup 으로 감싸야 서로의 선택을 풀지 않는다. (좌표는 대화상자 기준 그대로 쓴다)
        Panel currentGroup;

        protected void BeginGroup(int x, int y, int w, int h)
        {
            currentGroup = new Panel();
            currentGroup.Location = new Point(x, y);
            currentGroup.Size = new Size(w, h);
            currentGroup.Margin = new Padding(0);
            Controls.Add(currentGroup);
        }

        protected void EndGroup()
        {
            currentGroup = null;
        }

        void AddToGroupOrForm(Control c, int x, int y)
        {
            if (currentGroup != null)
            {
                c.Location = new Point(x - currentGroup.Left, y - currentGroup.Top);
                currentGroup.Controls.Add(c);
            }
            else
            {
                c.Location = new Point(x, y);
                Controls.Add(c);
            }
        }

        protected RadioButton AddRadio(string text, int x, int y, int w, bool isChecked)
        {
            var r = new RadioButton();
            r.Text = text;
            r.Size = new Size(w, 22);
            r.Checked = isChecked;
            AddToGroupOrForm(r, x, y);
            return r;
        }

        protected CheckBox AddCheck(string text, int x, int y, int w, bool isChecked)
        {
            var c = new CheckBox();
            c.Text = text;
            c.Location = new Point(x, y);
            c.Size = new Size(w, 22);
            c.Checked = isChecked;
            Controls.Add(c);
            return c;
        }

        protected TextBox AddText(int x, int y, int w)
        {
            var t = new TextBox();
            t.Size = new Size(w, 23);
            AddToGroupOrForm(t, x, y);
            return t;
        }

        protected override void OnLoad(EventArgs e)
        {
            DpiUtil.FitForm(this);   // 화면 배율에 맞게 키운 뒤에 가운데로 놓이도록 base보다 먼저
            base.OnLoad(e);
        }

        // 확인을 눌렀을 때 입력 검사. 문제가 있으면 메시지를 돌려주고 닫히지 않는다.
        protected virtual string ValidateInput() { return null; }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (DialogResult == DialogResult.OK)
            {
                string err = ValidateInput();
                if (err != null)
                {
                    MessageBox.Show(this, err, Text, MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    e.Cancel = true;
                    return;
                }
            }
            base.OnFormClosing(e);
        }
    }

    // 대상 페이지(현재/전체/범위) 고르기
    class PageScope
    {
        public readonly RadioButton Current, All, Range;
        public readonly TextBox RangeText;
        readonly int currentPage, pageCount;

        public PageScope(DialogBase dlg, int y, int currentPage, int pageCount, Func<string, int, int, int, bool, RadioButton> addRadio, Func<int, int, int, TextBox> addText)
        {
            this.currentPage = currentPage;
            this.pageCount = pageCount;
            Current = addRadio(string.Format("현재 페이지 ({0}쪽)", currentPage), 24, y, 200, true);
            All = addRadio(string.Format("모든 페이지 (1~{0}쪽)", pageCount), 24, y + 26, 200, false);
            Range = addRadio("범위:", 24, y + 52, 70, false);
            RangeText = addText(96, y + 52, 160);
            RangeText.Text = "";
            RangeText.GotFocus += delegate { Range.Checked = true; };
        }

        public List<int> Pages
        {
            get
            {
                if (Current.Checked) return new List<int> { currentPage };
                if (All.Checked) return Enumerable.Range(1, pageCount).ToList();
                return Tools.ParsePageRange(RangeText.Text, pageCount);
            }
        }

        public string Validate()
        {
            if (!Range.Checked) return null;
            try { Tools.ParsePageRange(RangeText.Text, pageCount); return null; }
            catch (Exception ex) { return ex.Message; }
        }
    }

    class RotateDialog : DialogBase
    {
        readonly PageScope scope;
        readonly RadioButton cw, ccw, half;

        public RotateDialog(int currentPage, int pageCount) : base("페이지 회전 저장", 380, 268)
        {
            AddLabel("회전할 페이지", 16, 12, 200, 20);
            BeginGroup(0, 32, 380, 84);
            scope = new PageScope(this, 34, currentPage, pageCount, AddRadio, AddText);
            EndGroup();
            AddLabel("방향", 16, 122, 200, 20);
            BeginGroup(0, 142, 186, 80);
            cw = AddRadio("시계 방향 90°", 24, 144, 150, true);
            ccw = AddRadio("반시계 방향 90°", 24, 170, 150, false);
            half = AddRadio("180°", 24, 196, 150, false);
            EndGroup();
            AddLabel("회전은 파일에 저장되며(주석·책갈피 유지), 다른 뷰어에서도 돌아간 채로 보입니다.", 190, 144, 180, 60);
        }

        public List<int> Pages { get { return scope.Pages; } }
        public int Delta { get { return cw.Checked ? 90 : (ccw.Checked ? 270 : 180); } }
        public void TestChooseAllPages() { scope.All.Checked = true; }   // 자체 시험용: "모든 페이지"를 누른 것과 같음
        protected override string ValidateInput() { return scope.Validate(); }
    }

    class CompressDialog : DialogBase
    {
        readonly RadioButton ebook, screen, printer;
        readonly CheckBox overwrite;

        public CompressDialog() : base("용량 줄이기", 420, 262)
        {
            AddLabel("품질", 16, 12, 200, 20);
            ebook = AddRadio("전자책용 (150 dpi, 권장)", 24, 34, 300, true);
            screen = AddRadio("화면용 (72 dpi, 가장 작게)", 24, 60, 300, false);
            printer = AddRadio("인쇄용 (300 dpi)", 24, 86, 300, false);
            overwrite = AddCheck("원본 파일을 덮어쓰기 (덮어쓰기 전 원본은 자동 백업)", 24, 120, 380, false);
            AddLabel("주의: Ghostscript가 문서를 다시 쓰는 과정에서 형광펜·메모 등 주석이 사라집니다. " +
                     "주석이 있는 문서는 새 파일로 저장하고 원본을 보관하세요.", 16, 150, 390, 60, true);
        }

        public string Preset { get { return screen.Checked ? "/screen" : (printer.Checked ? "/printer" : "/ebook"); } }
        public bool Overwrite { get { return overwrite.Checked; } }
    }

    class FlattenDialog : DialogBase
    {
        readonly RadioButton sign, draw, all;

        public FlattenDialog(string kind) : base("서명·주석 박아 넣기", 440, 240)
        {
            AddLabel("박아 넣을 것", 16, 12, 200, 20);
            sign = AddRadio("서명과 그림(도장)", 24, 34, 390, kind != "draw" && kind != "all");
            draw = AddRadio("서명·그림과 손으로 그린 것(그리기 도구)", 24, 60, 390, kind == "draw");
            all = AddRadio("형광펜·밑줄·도형·글상자까지 (메모 쪽지는 제외)", 24, 86, 390, kind == "all");
            AddLabel("박아 넣은 것은 쪽의 일부가 됩니다. 다른 프로그램에서 따로 집어" + Environment.NewLine +
                     "옮기거나 복사·삭제할 수 없고, 이 뷰어에서도 다시 고칠 수 없습니다." + Environment.NewLine +
                     "지금 문서에 바로 저장하며, 저장 전의 파일은 자동으로 백업됩니다.", 16, 122, 408, 58);
        }

        public string Kind { get { return all.Checked ? "all" : (draw.Checked ? "draw" : "sign"); } }
        public void TestChoose(string kind)   // 자체 시험용
        {
            if (kind == "all") all.Checked = true; else if (kind == "draw") draw.Checked = true; else sign.Checked = true;
        }
    }

    class PagesToImagesDialog : DialogBase
    {
        readonly PageScope scope;
        readonly RadioButton png, jpg;
        readonly ComboBox dpi;

        public PagesToImagesDialog(int currentPage, int pageCount) : base("PDF → 이미지", 380, 268)
        {
            AddLabel("페이지", 16, 12, 200, 20);
            BeginGroup(0, 32, 380, 84);
            scope = new PageScope(this, 34, currentPage, pageCount, AddRadio, AddText);
            EndGroup();
            AddLabel("형식", 16, 122, 100, 20);
            BeginGroup(0, 142, 186, 28);
            png = AddRadio("PNG", 24, 144, 70, true);
            jpg = AddRadio("JPG", 100, 144, 70, false);
            EndGroup();
            AddLabel("해상도", 190, 122, 100, 20);
            dpi = new ComboBox();
            dpi.DropDownStyle = ComboBoxStyle.DropDownList;
            dpi.Items.AddRange(new object[] { "100 dpi", "150 dpi", "200 dpi", "300 dpi" });
            dpi.SelectedIndex = 1;
            dpi.Location = new Point(196, 144);
            dpi.Size = new Size(120, 23);
            Controls.Add(dpi);
            AddLabel("문서 옆 \"<이름>_페이지이미지\" 폴더에 쪽마다 한 장씩 저장합니다.", 16, 180, 350, 40);
        }

        public string ToJson()
        {
            int d = int.Parse(((string)dpi.SelectedItem).Split(' ')[0]);
            var pages = scope.Pages;
            var sb = new StringBuilder();
            sb.Append("{\"format\":\"").Append(jpg.Checked ? "jpeg" : "png").Append("\",\"dpi\":").Append(d).Append(",\"pages\":[");
            for (int i = 0; i < pages.Count; i++) { if (i > 0) sb.Append(','); sb.Append(pages[i]); }
            sb.Append("]}");
            return sb.ToString();
        }

        protected override string ValidateInput() { return scope.Validate(); }
        public void TestChooseJpgThenAllPages() { jpg.Checked = true; scope.All.Checked = true; }   // 자체 시험용
    }

    // 그림 → PDF: 쪽 크기와, 그림이 여러 개일 때 합칠지 따로 만들지
    class ImagesToPdfDialog : DialogBase
    {
        readonly RadioButton fitImage, fitA4, merge, each;

        public ImagesToPdfDialog(IList<string> files) : base("그림 → PDF", 440, 304)
        {
            string names = string.Join(", ", files.Take(3).Select(f => Path.GetFileName(f))) + (files.Count > 3 ? " …" : "");
            AddLabel(string.Format("그림 {0}개: {1}", files.Count, names), 16, 12, 408, 36);
            AddLabel("쪽 크기 (탐색기 우클릭 변환에도 적용됩니다)", 16, 54, 408, 20);
            BeginGroup(0, 74, 440, 52);
            bool a4 = ImagePdf.FitSetting == PageFit.A4;
            fitImage = AddRadio("그림 크기 그대로 (여백 없이 그림만)", 24, 76, 390, !a4);
            fitA4 = AddRadio("A4 용지에 맞춤 (가로·세로 자동)", 24, 102, 390, a4);
            EndGroup();
            AddLabel("그림이 여러 개일 때", 16, 136, 200, 20);
            BeginGroup(0, 156, 440, 52);
            bool together = ImagePdf.MergeSetting;
            merge = AddRadio("PDF 하나로 합치기 (파일 이름 순서)", 24, 158, 390, together);
            each = AddRadio("그림마다 PDF 하나씩 (그림 옆에 저장)", 24, 184, 390, !together);
            EndGroup();
            if (files.Count < 2) { merge.Enabled = false; each.Enabled = false; }
            AddLabel("JPG는 화질 그대로, PNG 등은 무손실로 들어갑니다." + Environment.NewLine + "쪽 순서는 만든 뒤 왼쪽 썸네일에서 바꿀 수 있습니다.", 16, 216, 408, 40);
        }

        public PageFit Fit { get { return fitA4.Checked ? PageFit.A4 : PageFit.Image; } }
        public bool Merge { get { return !each.Enabled || merge.Checked; } }
        public void TestChoose(bool a4, bool together)   // 자체 시험용
        {
            if (a4) fitA4.Checked = true; else fitImage.Checked = true;
            if (together) merge.Checked = true; else each.Checked = true;
        }
    }

    class PasswordDialog : DialogBase
    {
        readonly TextBox box;

        public PasswordDialog() : base("잠금(암호) 해제", 400, 170)
        {
            AddLabel("문서를 여는 암호 (모르면 비워 두세요)", 16, 14, 360, 20);
            box = AddText(16, 38, 368);
            box.UseSystemPasswordChar = true;
            AddLabel("열람 암호가 없고 인쇄·복사만 막힌 문서는 암호 없이 풀립니다. " +
                     "결과는 새 파일로 저장되며, 주석은 빠질 수 있습니다.", 16, 68, 368, 50, true);
        }

        public string Password { get { return box.Text; } }
    }

    // ===================================================================================
    //  도구: Ghostscript, Office 변환, 페이지 범위
    // ===================================================================================
    static class Tools
    {
        public const string GsHelp = "PDF24 Creator(Ghostscript가 들어 있음) 또는 Ghostscript를 설치하면 쓸 수 있습니다.\n" +
                                     "찾아본 곳: C:\\Program Files\\PDF24\\gs, C:\\Program Files\\gs";

        public static string FindGs()
        {
            string pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            foreach (var p in new[] {
                Path.Combine(pf, "PDF24", "gs", "bin", "gswin64c.exe"),
                @"C:\Program Files\PDF24\gs\bin\gswin64c.exe",
                @"C:\Program Files (x86)\PDF24\gs\bin\gswin64c.exe" })
            {
                if (File.Exists(p)) return p;
            }
            // 따로 설치한 Ghostscript: C:\Program Files\gs\gs10.xx\bin (여러 버전이면 이름이 가장 뒤인 것)
            foreach (var root in new[] { Path.Combine(pf, "gs"), @"C:\Program Files\gs" })
            {
                try
                {
                    if (!Directory.Exists(root)) continue;
                    string found = Directory.GetDirectories(root).OrderByDescending(d => d, StringComparer.OrdinalIgnoreCase)
                        .Select(d => Path.Combine(d, "bin", "gswin64c.exe")).FirstOrDefault(File.Exists);
                    if (found != null) return found;
                }
                catch { }
            }
            return null;
        }

        public static string TempDir
        {
            get
            {
                string d = Path.Combine(Path.GetTempPath(), "PdfViewerTools");
                Directory.CreateDirectory(d);
                return d;
            }
        }

        public static string TempFile(string prefix, string ext)
        {
            return Path.Combine(TempDir, prefix + "_" + Guid.NewGuid().ToString("N").Substring(0, 10) + ext);
        }

        // 외부 프로그램이 한글 경로·네트워크 경로에서 말썽을 부리지 않도록 영문 임시 경로로 복사
        public static string StageInput(string src)
        {
            string tmp = TempFile("in", Path.GetExtension(src));
            File.Copy(src, tmp, true);
            return tmp;
        }

        public static Task<string> GsRunAsync(string gs, string args, CancellationToken ct)
        {
            return Task.Run(new Func<string>(delegate
            {
                var psi = new ProcessStartInfo(gs, args);
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.RedirectStandardOutput = true;
                psi.RedirectStandardError = true;
                using (var p = Process.Start(psi))
                {
                    var so = p.StandardOutput.ReadToEndAsync();
                    var se = p.StandardError.ReadToEndAsync();
                    while (!p.WaitForExit(200))
                    {
                        if (ct.IsCancellationRequested)
                        {
                            try { p.Kill(); } catch { }
                            throw new OperationCanceledException();
                        }
                    }
                    string output = so.Result + se.Result;
                    if (p.ExitCode != 0)
                        throw new Exception("Ghostscript 오류 (코드 " + p.ExitCode + ")\n" + Util.Truncate(output.Trim(), 600));
                    return output;
                }
            }));
        }

        static void CheckPdf(string path, string what)
        {
            if (!File.Exists(path)) throw new Exception(what + " 파일이 만들어지지 않았습니다");
            var fi = new FileInfo(path);
            if (fi.Length < 100) throw new Exception(what + " 파일이 비어 있습니다");
            using (var fs = fi.OpenRead())
            {
                var head = new byte[4];
                fs.Read(head, 0, 4);
                if (head[0] != (byte)'%' || head[1] != (byte)'P' || head[2] != (byte)'D' || head[3] != (byte)'F')
                    throw new Exception(what + " 파일이 PDF가 아닙니다");
            }
        }

        const string GsCommon = "-q -dNOPAUSE -dBATCH -dSAFER -sDEVICE=pdfwrite -dAutoRotatePages=/None -dPreserveAnnots=true";

        public static async Task<string> GsCompressAsync(string gs, string input, string preset, CancellationToken ct)
        {
            string tmpIn = StageInput(input);
            string tmpOut = TempFile("compressed", ".pdf");
            try
            {
                string args = string.Format("{0} -dCompatibilityLevel=1.5 -dPDFSETTINGS={1} -dDetectDuplicateImages=true -sOutputFile=\"{2}\" \"{3}\"",
                    GsCommon, preset, tmpOut, tmpIn);
                await GsRunAsync(gs, args, ct);
                CheckPdf(tmpOut, "압축 결과");
                return tmpOut;
            }
            catch (Exception)
            {
                try { File.Delete(tmpOut); } catch { }
                throw;
            }
            finally { try { File.Delete(tmpIn); } catch { } }
        }

        public static async Task<string> GsUnlockAsync(string gs, string input, string password, CancellationToken ct)
        {
            string tmpIn = StageInput(input);
            string tmpOut = TempFile("unlocked", ".pdf");
            try
            {
                string pw = string.IsNullOrEmpty(password) ? "" : " -sPDFPassword=\"" + password.Replace("\"", "") + "\"";
                string args = string.Format("{0}{1} -sOutputFile=\"{2}\" \"{3}\"", GsCommon, pw, tmpOut, tmpIn);
                string output = await GsRunAsync(gs, args, ct);
                if (output.IndexOf("No pages will be processed", StringComparison.OrdinalIgnoreCase) >= 0 ||
                    output.IndexOf("Password", StringComparison.OrdinalIgnoreCase) >= 0 && output.IndexOf("incorrect", StringComparison.OrdinalIgnoreCase) >= 0)
                {
                    try { File.Delete(tmpOut); } catch { }
                    throw new Exception("암호가 틀렸거나 풀 수 없는 문서입니다.\n" + Util.Truncate(output.Trim(), 300));
                }
                CheckPdf(tmpOut, "잠금 해제 결과");
                return tmpOut;
            }
            catch (Exception)
            {
                try { File.Delete(tmpOut); } catch { }
                throw;
            }
            finally { try { File.Delete(tmpIn); } catch { } }
        }

        // 자체 시험용: 암호 걸린 PDF 만들기
        public static async Task<string> GsEncryptAsync(string gs, string input, string userPw, string ownerPw, CancellationToken ct)
        {
            string tmpIn = StageInput(input);
            string tmpOut = TempFile("encrypted", ".pdf");
            try
            {
                string args = string.Format("{0} -sOwnerPassword={1} -sUserPassword={2} -dEncryptionR=3 -dKeyLength=128 -sOutputFile=\"{3}\" \"{4}\"",
                    GsCommon, ownerPw, userPw, tmpOut, tmpIn);
                await GsRunAsync(gs, args, ct);
                CheckPdf(tmpOut, "암호화 결과");
                return tmpOut;
            }
            finally { try { File.Delete(tmpIn); } catch { } }
        }

        public static Task RunStaAsync(Action work)
        {
            var tcs = new TaskCompletionSource<bool>();
            var t = new Thread(delegate ()
            {
                try { work(); tcs.SetResult(true); }
                catch (Exception ex) { tcs.SetException(ex); }
            });
            t.SetApartmentState(ApartmentState.STA);
            t.IsBackground = true;
            t.Start();
            return tcs.Task;
        }

        public static Task PdfToWordAsync(string pdf, string docx)
        {
            return RunStaAsync(delegate { Office.PdfToWord(pdf, docx); });
        }

        public static Task ConvertToPdfAsync(string src, string pdf)
        {
            return RunStaAsync(delegate { Office.ConvertToPdf(src, pdf); });
        }

        // "1-3, 5, 8-10" → [1,2,3,5,8,9,10]
        public static List<int> ParsePageRange(string text, int count)
        {
            var result = new List<int>();
            if (text == null) text = "";
            foreach (var raw in text.Split(new[] { ',', ' ', ';' }, StringSplitOptions.RemoveEmptyEntries))
            {
                string part = raw.Trim();
                int dash = part.IndexOf('-');
                int a, b;
                if (dash > 0)
                {
                    if (!int.TryParse(part.Substring(0, dash), out a) || !int.TryParse(part.Substring(dash + 1), out b))
                        throw new Exception("범위 형식이 잘못되었습니다: " + part + "\n예) 1-3, 5, 8-10");
                }
                else
                {
                    if (!int.TryParse(part, out a)) throw new Exception("숫자가 아닙니다: " + part + "\n예) 1-3, 5, 8-10");
                    b = a;
                }
                if (a > b) { int t = a; a = b; b = t; }
                if (a < 1 || b > count) throw new Exception(string.Format("페이지는 1~{0} 사이여야 합니다: {1}", count, part));
                for (int i = a; i <= b; i++) if (!result.Contains(i)) result.Add(i);
            }
            if (result.Count == 0) throw new Exception("페이지 범위를 입력해 주세요. 예) 1-3, 5, 8-10");
            return result;
        }

        public static string FmtSize(long bytes)
        {
            if (bytes >= 1L << 20) return (bytes / (1024.0 * 1024.0)).ToString("0.0") + " MB";
            if (bytes >= 1L << 10) return (bytes / 1024.0).ToString("0") + " KB";
            return bytes + " B";
        }
    }

    // ===================================================================================
    //  Office·한컴 COM 자동화 (창 없이 변환). 새 인스턴스를 만들어 쓰고 끝나면 닫는다.
    //  PowerPoint는 한 번에 하나만 뜨는 프로그램이라, 이미 떠 있으면 그 인스턴스를 빌려 쓰고 닫지 않는다.
    // ===================================================================================
    static class Office
    {
        public static bool IsAvailable(string progId)
        {
            if (progId == null) return false;
            try { return Type.GetTypeFromProgID(progId) != null; } catch { return false; }
        }

        public static string ProgIdFor(string src)
        {
            switch (Path.GetExtension(src).ToLowerInvariant())
            {
                case ".doc": case ".docx": case ".docm": case ".dot": case ".dotx": case ".rtf": case ".odt": case ".txt": case ".wps": return "Word.Application";
                case ".xls": case ".xlsx": case ".xlsm": case ".xlsb": case ".csv": case ".ods": return "Excel.Application";
                case ".ppt": case ".pptx": case ".pptm": case ".pps": case ".ppsx": case ".odp": return "PowerPoint.Application";
                case ".hwp": case ".hwpx": case ".hwt": return "HWPFrame.HwpObject";
                default: return null;
            }
        }

        public static string AppFor(string src)
        {
            switch (ProgIdFor(src))
            {
                case "Word.Application": return "Word";
                case "Excel.Application": return "Excel";
                case "PowerPoint.Application": return "PowerPoint";
                case "HWPFrame.HwpObject": return "한글";
                default: return null;
            }
        }

        static object Create(string progId)
        {
            Type t = Type.GetTypeFromProgID(progId);
            if (t == null) throw new Exception(progId + " 이(가) 설치되어 있지 않습니다");
            return Activator.CreateInstance(t);
        }

        static void Release(object o)
        {
            try { if (o != null && Marshal.IsComObject(o)) Marshal.FinalReleaseComObject(o); } catch { }
            GC.Collect();
            GC.WaitForPendingFinalizers();
        }

        static void Quit(dynamic app)
        {
            try { app.Quit(); } catch { }
            Release((object)app);
        }

        public static void ConvertToPdf(string src, string pdf)
        {
            switch (ProgIdFor(src))
            {
                case "Word.Application": WordToPdf(src, pdf); break;
                case "Excel.Application": ExcelToPdf(src, pdf); break;
                case "PowerPoint.Application": PowerPointToPdf(src, pdf); break;
                case "HWPFrame.HwpObject": HwpToPdf(src, pdf); break;
                default: throw new Exception("지원하지 않는 형식입니다: " + Path.GetExtension(src));
            }
            if (!File.Exists(pdf)) throw new Exception("PDF가 만들어지지 않았습니다");
        }

        static void WordToPdf(string src, string pdf)
        {
            dynamic word = Create("Word.Application");
            try
            {
                word.Visible = false;
                word.DisplayAlerts = 0;
                dynamic doc = word.Documents.Open(src, false, true, false); // 파일, 변환확인, 읽기전용, 최근문서추가
                try { doc.ExportAsFixedFormat(pdf, 17); }                 // 17 = wdExportFormatPDF
                finally { doc.Close(0); }
            }
            finally { Quit(word); }
        }

        public static void PdfToWord(string pdf, string docx)
        {
            dynamic word = Create("Word.Application");
            try
            {
                word.Visible = false;
                word.DisplayAlerts = 0;
                dynamic doc = word.Documents.Open(pdf, false, true, false);
                try { doc.SaveAs2(docx, 16); }                            // 16 = wdFormatXMLDocument (docx)
                finally { doc.Close(0); }
            }
            finally { Quit(word); }
        }

        static void ExcelToPdf(string src, string pdf)
        {
            dynamic xl = Create("Excel.Application");
            try
            {
                xl.Visible = false;
                xl.DisplayAlerts = false;
                dynamic wb = xl.Workbooks.Open(src, 0, true);               // 파일, 링크갱신 안 함, 읽기전용
                try { wb.ExportAsFixedFormat(0, pdf); }                     // 0 = xlTypePDF
                finally { wb.Close(false); }
            }
            finally { Quit(xl); }
        }

        static void PowerPointToPdf(string src, string pdf)
        {
            dynamic pp = null;
            bool created = false;
            try { pp = Marshal.GetActiveObject("PowerPoint.Application"); } catch { }
            if (pp == null) { pp = Create("PowerPoint.Application"); created = true; }
            try
            {
                dynamic pres = pp.Presentations.Open(src, -1, 0, 0);        // 읽기전용, 제목없음 아님, 창 없이
                try { pres.SaveAs(pdf, 32); }                               // 32 = ppSaveAsPDF
                finally { pres.Close(); }
            }
            finally
            {
                if (created) Quit(pp);
                else Release((object)pp);
            }
        }

        static void HwpToPdf(string src, string pdf)
        {
            // 한글은 네트워크 경로에서 보안 창을 띄우므로 영문 임시 폴더로 복사해 연다
            string tmpIn = Tools.StageInput(src);
            string tmpOut = Tools.TempFile("hwp", ".pdf");
            dynamic hwp = Create("HWPFrame.HwpObject");
            try
            {
                try { hwp.SetMessageBoxMode(0x11011); } catch { }           // 메시지 상자는 자동으로 '예/확인'
                try { hwp.XHwpWindows.Item(0).Visible = false; } catch { }
                string fmt = Path.GetExtension(src).ToLowerInvariant() == ".hwpx" ? "HWPX" : "HWP";
                bool ok = hwp.Open(tmpIn, fmt, "forceopen:true");
                if (!ok) throw new Exception("한글이 문서를 열지 못했습니다");
                bool ok2 = hwp.SaveAs(tmpOut, "PDF", "");
                if (!ok2) throw new Exception("한글이 PDF로 저장하지 못했습니다");
            }
            finally
            {
                Quit(hwp);
                try { File.Delete(tmpIn); } catch { }
            }
            File.Copy(tmpOut, pdf, true);
            try { File.Delete(tmpOut); } catch { }
        }
    }

    // ===================================================================================
    //  공용 도우미
    // ===================================================================================
    static class Util
    {
        [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
        static extern void SHAddToRecentDocs(uint uFlags, string pv);

        public static bool NoRecent;   // 자체 시험 중에는 시험용 파일을 최근 문서(뷰어 목록, Windows 최근 항목)에 남기지 않는다

        public static void AddToRecent(string path)
        {
            if (NoRecent) return;
            try { SHAddToRecentDocs(3, path); } catch { }
            RecentList.Add(path);
        }

        public static void OpenExternal(string uri)
        {
            if (string.IsNullOrEmpty(uri)) return;
            string u = uri.ToLowerInvariant();
            if (!(u.StartsWith("http://") || u.StartsWith("https://") || u.StartsWith("mailto:"))) return;
            try
            {
                var psi = new ProcessStartInfo(uri);
                psi.UseShellExecute = true;
                Process.Start(psi);
            }
            catch (Exception ex) { Program.Log("external link: " + ex.Message); }
        }

        // 임시 파일에 먼저 쓰고, 원본은 백업 폴더에 복사한 뒤 바꿔치기
        public static void WriteWithBackup(string target, byte[] data, bool requireBackup = false)
        {
            string dir = Path.GetDirectoryName(target);
            if (string.IsNullOrEmpty(dir)) dir = Directory.GetCurrentDirectory();
            string tmp = Path.Combine(dir, Path.GetFileNameWithoutExtension(target) + ".pdf.tmp-" + Guid.NewGuid().ToString("N").Substring(0, 8));
            File.WriteAllBytes(tmp, data);
            try
            {
                if (File.Exists(target))
                {
                    try { Backup(target); }
                    catch (Exception bx)
                    {
                        Program.Log("backup failed: " + bx.Message);
                        if (requireBackup) throw new IOException("저장 전의 파일을 백업하지 못해 저장하지 않았습니다 (" + bx.Message + ")");
                    }
                    try { File.Replace(tmp, target, null, true); }
                    catch
                    {
                        File.Copy(tmp, target, true);
                        File.Delete(tmp);
                    }
                }
                else
                {
                    File.Move(tmp, target);
                }
            }
            finally
            {
                try { if (File.Exists(tmp)) File.Delete(tmp); } catch { }
            }
        }

        static void Backup(string target)
        {
            string bdir = Path.Combine(MainForm.DataDir, "backup");
            Directory.CreateDirectory(bdir);
            string name = DateTime.Now.ToString("yyyyMMdd_HHmmss") + "_" + Path.GetFileName(target);
            File.Copy(target, Path.Combine(bdir, name), true);
            // 최근 40개, 합계 1GB까지만 보관
            var files = new DirectoryInfo(bdir).GetFiles().OrderByDescending(f => f.LastWriteTimeUtc).ToList();
            long total = 0;
            int idx = 0;
            foreach (var f in files)
            {
                idx++;
                total += f.Length;
                if (idx > 40 || total > (1L << 30))
                {
                    try { f.Delete(); } catch { }
                }
            }
        }

        public static string MimeFor(string file)
        {
            switch (Path.GetExtension(file).ToLowerInvariant())
            {
                case ".html": return "text/html; charset=utf-8";
                case ".mjs": case ".js": return "text/javascript; charset=utf-8";
                case ".css": return "text/css; charset=utf-8";
                case ".json": return "application/json; charset=utf-8";
                case ".wasm": return "application/wasm";
                case ".svg": return "image/svg+xml";
                case ".png": return "image/png";
                case ".gif": return "image/gif";
                case ".jpg": case ".jpeg": return "image/jpeg";
                case ".ico": return "image/x-icon";
                case ".ftl": case ".txt": return "text/plain; charset=utf-8";
                case ".ttf": return "font/ttf";
                case ".otf": return "font/otf";
                case ".woff": return "font/woff";
                case ".woff2": return "font/woff2";
                case ".pdf": return "application/pdf";
                default: return "application/octet-stream";
            }
        }

        public static string JsonResult(bool ok, string path, string error, bool cancelled)
        {
            var sb = new StringBuilder();
            sb.Append("{\"ok\":").Append(ok ? "true" : "false");
            sb.Append(",\"cancelled\":").Append(cancelled ? "true" : "false");
            if (path != null)
            {
                sb.Append(",\"path\":").Append(JsonStr(path));
                sb.Append(",\"name\":").Append(JsonStr(Path.GetFileName(path)));
            }
            if (error != null) sb.Append(",\"error\":").Append(JsonStr(error));
            sb.Append("}");
            return sb.ToString();
        }

        public static string JsonStr(string s)
        {
            var sb = new StringBuilder("\"");
            foreach (char c in s ?? "")
            {
                switch (c)
                {
                    case '"': sb.Append("\\\""); break;
                    case '\\': sb.Append("\\\\"); break;
                    case '\n': sb.Append("\\n"); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\t': sb.Append("\\t"); break;
                    default:
                        if (c < 0x20) sb.AppendFormat("\\u{0:x4}", (int)c);
                        else sb.Append(c);
                        break;
                }
            }
            return sb.Append("\"").ToString();
        }

        public static string Truncate(string s, int n)
        {
            if (s == null) return "";
            return s.Length <= n ? s : s.Substring(0, n) + "...";
        }
    }
}
