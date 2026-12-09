// Custom modern WPF Installer & Uninstaller for Meri Code (C# 5 / .NET Framework 4.x)
// Compiled with zero external dependencies using Windows' built-in csc.exe.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Media.Effects;
using System.Windows.Media.Imaging;
using System.Windows.Shapes;
using System.Windows.Threading;
using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;
using System.ComponentModel;

namespace MeriCodeSetup {
	internal sealed class BoundedReadStream : Stream {
		private readonly Stream _inner;
		private readonly long _endOffset;

		public BoundedReadStream(Stream inner, long startOffset, long length) {
			_inner = inner;
			_inner.Position = startOffset;
			_endOffset = startOffset + length;
		}

		public override bool CanRead { get { return true; } }
		public override bool CanSeek { get { return false; } }
		public override bool CanWrite { get { return false; } }
		public override long Length { get { return _endOffset; } }
		public override long Position {
			get { return _inner.Position; }
			set { throw new NotSupportedException(); }
		}
		public override void Flush() { }
		public override int Read(byte[] buffer, int offset, int count) {
			long remaining = _endOffset - _inner.Position;
			if (remaining <= 0) {
				return 0;
			}
			int toRead = (int)Math.Min(count, remaining);
			return _inner.Read(buffer, offset, toRead);
		}
		public override long Seek(long offset, SeekOrigin origin) { throw new NotSupportedException(); }
		public override void SetLength(long value) { throw new NotSupportedException(); }
		public override void Write(byte[] buffer, int offset, int count) { throw new NotSupportedException(); }
	}

	internal sealed class PayloadMeta {
		public long Offset;
		public long Length;
	}

	public static class Program {
		[STAThread]
		public static int Main(string[] args) {
			bool uninstallMode = false;
			bool previewMode = false;
			string snapshotDir = null;
			string silentExtractDir = null;
			string previewPage = "welcome";

			for (int i = 0; i < args.Length; i++) {
				string a = args[i];
				if (string.Equals(a, "--uninstall", StringComparison.OrdinalIgnoreCase)) {
					uninstallMode = true;
				} else if (string.Equals(a, "--preview", StringComparison.OrdinalIgnoreCase)) {
					previewMode = true;
					if (i + 1 < args.Length && !args[i + 1].StartsWith("--", StringComparison.Ordinal)) {
						previewPage = args[++i];
					}
				} else if (string.Equals(a, "--snapshot-dir", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length) {
					snapshotDir = args[++i];
				} else if (string.Equals(a, "--silent-extract-test", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length) {
					silentExtractDir = args[++i];
				}
			}

			if (!string.IsNullOrEmpty(silentExtractDir)) {
				var meta = SetupWindow.TryReadPayloadMeta();
				if (meta == null) {
					return 2;
				}
				SetupWindow.ExtractPayloadStatic(silentExtractDir, meta, null);
				SetupWindow.InstallUninstallerStub(silentExtractDir, meta.Offset);
				return 0;
			}

			var app = new Application();
			app.ShutdownMode = ShutdownMode.OnMainWindowClose;
			var win = new SetupWindow(uninstallMode, previewMode, previewPage, snapshotDir);
			app.MainWindow = win;

			if (!string.IsNullOrEmpty(snapshotDir)) {
				win.RenderSnapshotsAndExit(snapshotDir);
				return 0;
			}

			win.Show();
			return app.Run();
		}
	}

	internal sealed class SetupWindow : Window {
		private const string Magic = "MERIPKG1";
		private const string UninstallRegPath = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\MeriCode";

		private readonly string _appVersion;
		private readonly bool _uninstallMode;
		private readonly bool _previewMode;
		private readonly PayloadMeta _payload;

		private Grid _rootGrid;
		private Grid _pageHost;
		private Grid _welcomePage;
		private Grid _progressPage;
		private Grid _donePage;
		private Grid _uninstallPage;
		private Grid _noticesOverlay;

		private TextBox _dirTextBox;
		private TextBlock _spaceHintText;
		private CheckBox _desktopCheck;
		private CheckBox _pathCheck;
		private CheckBox _launchCheck;
		private Button _installBtn;

		private TextBlock _progressTitle;
		private TextBlock _progressStatus;
		private TextBlock _progressPercent;
		private TextBlock _progressBytes;
		private Border _progressTrack;
		private Border _progressFill;

		private TextBlock _doneTitle;
		private TextBlock _doneSubtitle;
		private StackPanel _donePills;
		private Button _donePrimaryBtn;

		private TextBlock _uninstallTitle;
		private TextBlock _uninstallBody;
		private Button _uninstallActionBtn;
		private Button _uninstallCancelBtn;
		private bool _uninstallDone;

		private string _activeInstallDir;
		private bool _createdDesktopShortcut;
		private bool _addedToPath;
		private bool _isBusy;

		[DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Auto)]
		private static extern IntPtr SendMessageTimeout(
			IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam,
			uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);

		[DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
		private static extern bool CreateDirectoryW(string lpPathName, IntPtr lpSecurityAttributes);

		[DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
		private static extern SafeFileHandle CreateFileW(
			string lpFileName, uint dwDesiredAccess, uint dwShareMode,
			IntPtr lpSecurityAttributes, uint dwCreationDisposition,
			uint dwFlagsAndAttributes, IntPtr hTemplateFile);

		[DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
		private static extern bool DeleteFileW(string lpFileName);

		[DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
		private static extern bool RemoveDirectoryW(string lpPathName);

		[StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
		private struct WIN32_FIND_DATAW {
			public uint dwFileAttributes;
			public System.Runtime.InteropServices.ComTypes.FILETIME ftCreationTime;
			public System.Runtime.InteropServices.ComTypes.FILETIME ftLastAccessTime;
			public System.Runtime.InteropServices.ComTypes.FILETIME ftLastWriteTime;
			public uint nFileSizeHigh;
			public uint nFileSizeLow;
			public uint dwReserved0;
			public uint dwReserved1;
			[MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
			public string cFileName;
			[MarshalAs(UnmanagedType.ByValTStr, SizeConst = 14)]
			public string cAlternateFileName;
		}

		[DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
		private static extern IntPtr FindFirstFileW(string lpFileName, out WIN32_FIND_DATAW lpFindFileData);

		[DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
		private static extern bool FindNextFileW(IntPtr hFindFile, out WIN32_FIND_DATAW lpFindFileData);

		[DllImport("kernel32.dll", SetLastError = true)]
		private static extern bool FindClose(IntPtr hFindFile);

		private static string ToExtendedPath(string path) {
			if (path.StartsWith(@"\\?\", StringComparison.Ordinal)) {
				return path;
			}
			if (path.StartsWith(@"\\", StringComparison.Ordinal)) {
				return @"\\?\UNC\" + path.Substring(2);
			}
			return @"\\?\" + path;
		}

		private static void EnsureLongDirectory(string fullDir, HashSet<string> createdCache) {
			if (string.IsNullOrEmpty(fullDir)) {
				return;
			}
			fullDir = fullDir.TrimEnd('\\', '/');
			if (createdCache != null && createdCache.Contains(fullDir)) {
				return;
			}
			if (fullDir.Length < 245 && Directory.Exists(fullDir)) {
				if (createdCache != null) { createdCache.Add(fullDir); }
				return;
			}
			int lastSep = fullDir.LastIndexOf('\\');
			if (lastSep > 2) {
				string parent = fullDir.Substring(0, lastSep);
				if (!(parent.Length == 2 && parent[1] == ':')) {
					EnsureLongDirectory(parent, createdCache);
				}
			}
			string ext = ToExtendedPath(fullDir);
			if (!CreateDirectoryW(ext, IntPtr.Zero)) {
				int err = Marshal.GetLastWin32Error();
				// 183 = ERROR_ALREADY_EXISTS, 5 can occur on existing drive root
				if (err != 183 && err != 5) {
					throw new Win32Exception(err, "Unable to create directory: " + fullDir);
				}
			}
			if (createdCache != null) {
				createdCache.Add(fullDir);
			}
		}

		private static FileStream OpenLongWriteStream(string fullPath) {
			if (fullPath.Length < 245) {
				return new FileStream(fullPath, FileMode.Create, FileAccess.Write, FileShare.None, 262144);
			}
			SafeFileHandle handle = CreateFileW(
				ToExtendedPath(fullPath),
				0x40000000u,
				0u,
				IntPtr.Zero,
				2u,
				0x80u,
				IntPtr.Zero);
			if (handle.IsInvalid) {
				int err = Marshal.GetLastWin32Error();
				handle.Dispose();
				throw new Win32Exception(err, "Unable to write file: " + fullPath);
			}
			return new FileStream(handle, FileAccess.Write, 262144);
		}

		private static void DeleteLongDirectoryTree(string dirPath, string skipFilePath) {
			WIN32_FIND_DATAW findData;
			string search = ToExtendedPath(dirPath.TrimEnd('\\')) + @"\*";
			IntPtr handle = FindFirstFileW(search, out findData);
			if (handle == new IntPtr(-1)) {
				return;
			}
			try {
				do {
					string name = findData.cFileName;
					if (name == "." || name == "..") {
						continue;
					}
					string child = dirPath.TrimEnd('\\') + @"\" + name;
					bool isDir = (findData.dwFileAttributes & 0x10u) != 0;
					if (isDir) {
						DeleteLongDirectoryTree(child, skipFilePath);
						RemoveDirectoryW(ToExtendedPath(child));
					} else if (skipFilePath == null || !string.Equals(child, skipFilePath, StringComparison.OrdinalIgnoreCase)) {
						DeleteFileW(ToExtendedPath(child));
					}
				} while (FindNextFileW(handle, out findData));
			} finally {
				FindClose(handle);
			}
		}

		private static bool ShouldAutoLaunchUninstall() {
			try {
				string exePath = Assembly.GetExecutingAssembly().Location;
				string exeName = System.IO.Path.GetFileName(exePath) ?? string.Empty;
				if (exeName.IndexOf("uninstall", StringComparison.OrdinalIgnoreCase) >= 0) {
					return true;
				}
				string exeDir = System.IO.Path.GetDirectoryName(exePath) ?? string.Empty;
				if (!string.IsNullOrEmpty(exeDir) && File.Exists(System.IO.Path.Combine(exeDir, "Meri Code.exe"))) {
					return true;
				}
			} catch {
			}
			return false;
		}

		public SetupWindow(bool uninstallMode, bool previewMode, string previewPage, string snapshotDir) {
			_appVersion = ReadAppVersion();
			_payload = TryReadPayloadMeta();
			if (!uninstallMode && !previewMode && string.IsNullOrEmpty(snapshotDir) && _payload == null && ShouldAutoLaunchUninstall()) {
				uninstallMode = true;
			}
			_uninstallMode = uninstallMode;
			_previewMode = previewMode;

			Title = uninstallMode ? "Uninstall Meri Code" : "Install Meri Code";
			Width = 760;
			Height = 510;
			WindowStartupLocation = WindowStartupLocation.CenterScreen;
			WindowStyle = WindowStyle.None;
			AllowsTransparency = true;
			Background = Brushes.Transparent;
			ResizeMode = ResizeMode.NoResize;
			FontFamily = new FontFamily("Segoe UI Variable Text, Segoe UI, Tahoma");

			TryLoadWindowIcon();
			BuildShell(!string.IsNullOrEmpty(snapshotDir));

			if (!string.IsNullOrEmpty(snapshotDir)) {
				return;
			}

			if (_uninstallMode) {
				ShowPage(_uninstallPage);
			} else if (_previewMode) {
				if (string.Equals(previewPage, "progress", StringComparison.OrdinalIgnoreCase)) {
					UpdateProgressUi(0.64, "resources\\app\\node_modules.asar", 640L * 1024 * 1024, 1000L * 1024 * 1024);
					ShowPage(_progressPage);
				} else if (string.Equals(previewPage, "done", StringComparison.OrdinalIgnoreCase)) {
					_activeInstallDir = GetDefaultInstallDir();
					_createdDesktopShortcut = true;
					_addedToPath = true;
					PopulateDonePage();
					ShowPage(_donePage);
				} else if (string.Equals(previewPage, "uninstall", StringComparison.OrdinalIgnoreCase)) {
					ShowPage(_uninstallPage);
				} else {
					ShowPage(_welcomePage);
				}
			} else {
				ShowPage(_welcomePage);
				if (_payload == null) {
					_installBtn.IsEnabled = false;
					_spaceHintText.Text = "Installer payload is missing. Please re-download MeriCodeSetup-x64.exe.";
					_spaceHintText.Foreground = BrushFrom("#FCA5A5");
				}
			}
		}

		public void RenderSnapshotsAndExit(string dir) {
			Directory.CreateDirectory(dir);
			double[] scales = new[] { 1.0 };
			var pages = new Dictionary<string, Action>();
			pages["01-welcome.png"] = delegate { ShowPage(_welcomePage); };
			pages["02-progress.png"] = delegate {
				UpdateProgressUi(0.64, "resources\\app\\node_modules.asar", 640L * 1024 * 1024, 1000L * 1024 * 1024);
				ShowPage(_progressPage);
			};
			pages["03-done.png"] = delegate {
				_activeInstallDir = GetDefaultInstallDir();
				_createdDesktopShortcut = true;
				_addedToPath = true;
				PopulateDonePage();
				ShowPage(_donePage);
			};
			pages["04-notices.png"] = delegate {
				ShowPage(_welcomePage);
				_noticesOverlay.Visibility = Visibility.Visible;
			};
			pages["05-uninstall.png"] = delegate {
				_noticesOverlay.Visibility = Visibility.Collapsed;
				ShowPage(_uninstallPage);
			};

			foreach (var kv in pages) {
				kv.Value();
				_rootGrid.Measure(new Size(Width, Height));
				_rootGrid.Arrange(new Rect(0, 0, Width, Height));
				_rootGrid.UpdateLayout();

				double dpi = 96.0 * scales[0];
				var rtb = new RenderTargetBitmap((int)Width, (int)Height, dpi, dpi, PixelFormats.Pbgra32);
				rtb.Render(_rootGrid);
				var enc = new PngBitmapEncoder();
				enc.Frames.Add(BitmapFrame.Create(rtb));
				using (var fs = File.Create(System.IO.Path.Combine(dir, kv.Key))) {
					enc.Save(fs);
				}
			}
			Close();
		}

		private string ReadAppVersion() {
			try {
				var fvi = FileVersionInfo.GetVersionInfo(Assembly.GetExecutingAssembly().Location);
				string v = !string.IsNullOrEmpty(fvi.ProductVersion) ? fvi.ProductVersion : fvi.FileVersion;
				if (!string.IsNullOrEmpty(v)) {
					int plus = v.IndexOf('+');
					if (plus > 0) { v = v.Substring(0, plus); }
					return v;
				}
			} catch { }
			return "1.149.0";
		}

		private void TryLoadWindowIcon() {
			try {
				IntPtr hIcon = System.Drawing.Icon.ExtractAssociatedIcon(Assembly.GetExecutingAssembly().Location).Handle;
				Icon = System.Windows.Interop.Imaging.CreateBitmapSourceFromHIcon(hIcon, Int32Rect.Empty, BitmapSizeOptions.FromEmptyOptions());
			} catch { }
		}

		private static string GetDefaultInstallDir() {
			string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
			return System.IO.Path.Combine(localAppData, "MeriCode");
		}

		private static string GetDesktopShortcutPath() {
			return System.IO.Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), "Meri Code.lnk");
		}

		private static string GetStartMenuShortcutPath() {
			string programs = Environment.GetFolderPath(Environment.SpecialFolder.Programs);
			return System.IO.Path.Combine(programs, "Meri Code.lnk");
		}

		private void BuildShell(bool isSnapshot) {
			_rootGrid = new Grid { Width = Width, Height = Height };

			var outerGlow = new Border {
				Margin = new Thickness(18),
				CornerRadius = new CornerRadius(18),
				BorderThickness = new Thickness(1.2),
				BorderBrush = new LinearGradientBrush(
					Color.FromArgb(145, 167, 139, 250),
					Color.FromArgb(70, 88, 63, 158),
					new Point(0, 0), new Point(1, 1)),
				Background = new LinearGradientBrush(
					ColorFrom("#0F0C1B"),
					ColorFrom("#151126"),
					new Point(0, 0), new Point(0, 1)),
				Effect = new DropShadowEffect {
					BlurRadius = 28,
					ShadowDepth = 8,
					Opacity = 0.65,
					Color = Colors.Black
				}
			};

			var innerLayout = new Grid();
			innerLayout.RowDefinitions.Add(new RowDefinition { Height = new GridLength(52) });
			innerLayout.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });

			// Subtle ambient radial glow at top-left
			var ambient = new Border {
				IsHitTestVisible = false,
				CornerRadius = new CornerRadius(17),
				Background = new RadialGradientBrush {
					Center = new Point(0.16, 0.22),
					GradientOrigin = new Point(0.16, 0.22),
					RadiusX = 0.52,
					RadiusY = 0.55,
					GradientStops = new GradientStopCollection {
						new GradientStop(Color.FromArgb(32, 139, 92, 246), 0.0),
						new GradientStop(Color.FromArgb(0, 139, 92, 246), 1.0)
					}
				}
			};
			Grid.SetRowSpan(ambient, 2);
			innerLayout.Children.Add(ambient);

			// Custom draggable header bar (clean minimal chrome, no duplicate mascot)
			var header = BuildHeaderBar();
			Grid.SetRow(header, 0);
			innerLayout.Children.Add(header);

			// Main page host
			_pageHost = new Grid { Margin = new Thickness(0) };
			Grid.SetRow(_pageHost, 1);
			innerLayout.Children.Add(_pageHost);

			_welcomePage = BuildWelcomePage(isSnapshot);
			_progressPage = BuildProgressPage();
			_donePage = BuildDonePage();
			_uninstallPage = BuildUninstallPage();
			_noticesOverlay = BuildNoticesOverlay();

			_pageHost.Children.Add(_welcomePage);
			_pageHost.Children.Add(_progressPage);
			_pageHost.Children.Add(_donePage);
			_pageHost.Children.Add(_uninstallPage);

			Grid.SetRowSpan(_noticesOverlay, 2);
			innerLayout.Children.Add(_noticesOverlay);

			outerGlow.Child = innerLayout;
			_rootGrid.Children.Add(outerGlow);
			Content = _rootGrid;
		}

		private Grid BuildHeaderBar() {
			var bar = new Grid { Background = Brushes.Transparent };
			bar.MouseLeftButtonDown += delegate(object sender, MouseButtonEventArgs e) {
				if (e.ButtonState == MouseButtonState.Pressed) {
					DragMove();
				}
			};

			var left = new StackPanel {
				Orientation = Orientation.Horizontal,
				VerticalAlignment = VerticalAlignment.Center,
				Margin = new Thickness(24, 4, 0, 0)
			};

			left.Children.Add(new TextBlock {
				Text = "Meri Code",
				Foreground = BrushFrom("#C7BFE3"),
				FontSize = 12.5,
				FontWeight = FontWeights.SemiBold,
				VerticalAlignment = VerticalAlignment.Center
			});

			left.Children.Add(new TextBlock {
				Text = _uninstallMode
					? string.Format("  •  Uninstall  •  v{0}", _appVersion)
					: string.Format("  •  Setup  •  v{0} (x64)", _appVersion),
				Foreground = BrushFrom("#6F6693"),
				FontSize = 11.5,
				VerticalAlignment = VerticalAlignment.Center
			});

			var right = new StackPanel {
				Orientation = Orientation.Horizontal,
				HorizontalAlignment = HorizontalAlignment.Right,
				VerticalAlignment = VerticalAlignment.Center,
				Margin = new Thickness(0, 4, 14, 0)
			};

			var minBtn = CreateChromeButton("─");
			minBtn.Click += delegate { WindowState = WindowState.Minimized; };
			var closeBtn = CreateChromeButton("✕");
			closeBtn.Click += delegate { TryCancelAndClose(); };

			right.Children.Add(minBtn);
			right.Children.Add(closeBtn);

			bar.Children.Add(left);
			bar.Children.Add(right);
			return bar;
		}

		private Grid BuildWelcomePage(bool isSnapshot) {
			var grid = new Grid { Visibility = Visibility.Collapsed };
			grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(240) });
			grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });

			// Left showcase card (single crisp brand anchor)
			var brandCard = new Border {
				Margin = new Thickness(22, 6, 0, 22),
				CornerRadius = new CornerRadius(14),
				BorderThickness = new Thickness(1),
				BorderBrush = BrushFrom("#241D40"),
				Background = new LinearGradientBrush(
					ColorFrom("#141026"),
					ColorFrom("#0F0C1C"),
					new Point(0.5, 0), new Point(0.5, 1))
			};

			var brandDock = new DockPanel { LastChildFill = true };

			var noticeLink = new Button {
				Content = "MIT Open-Source Notices",
				Height = 28,
				Margin = new Thickness(16, 0, 16, 14),
				Padding = new Thickness(10, 2, 10, 2),
				Cursor = Cursors.Hand,
				Background = Brushes.Transparent,
				BorderThickness = new Thickness(0),
				Foreground = BrushFrom("#7A719E"),
				FontSize = 11,
				HorizontalAlignment = HorizontalAlignment.Center
			};
			noticeLink.Template = BuildRoundedButtonTemplate(new CornerRadius(7), Brushes.Transparent, BrushFrom("#1F1938"));
			noticeLink.Click += delegate { _noticesOverlay.Visibility = Visibility.Visible; };
			DockPanel.SetDock(noticeLink, Dock.Bottom);
			brandDock.Children.Add(noticeLink);

			var brandStack = new StackPanel {
				VerticalAlignment = VerticalAlignment.Center,
				HorizontalAlignment = HorizontalAlignment.Center,
				Margin = new Thickness(18, 18, 18, 8)
			};

			var heroIcon = CreateMeriAppIcon(86, false, true);
			heroIcon.HorizontalAlignment = HorizontalAlignment.Center;
			heroIcon.Margin = new Thickness(0, 0, 0, 16);
			brandStack.Children.Add(heroIcon);

			brandStack.Children.Add(new TextBlock {
				Text = "Meri Code",
				Foreground = BrushFrom("#FFFFFF"),
				FontSize = 21,
				FontWeight = FontWeights.Bold,
				HorizontalAlignment = HorizontalAlignment.Center
			});

			brandStack.Children.Add(new TextBlock {
				Text = "Agent-first code editor\nwith Meri AI Team",
				Foreground = BrushFrom("#9A91BA"),
				FontSize = 12,
				LineHeight = 18,
				TextAlignment = TextAlignment.Center,
				Margin = new Thickness(0, 5, 0, 14)
			});

			var chip = new Border {
				HorizontalAlignment = HorizontalAlignment.Center,
				CornerRadius = new CornerRadius(11),
				Padding = new Thickness(12, 4, 12, 4),
				Background = BrushFrom("#1D1736"),
				BorderBrush = BrushFrom("#2F2656"),
				BorderThickness = new Thickness(1),
				Child = new TextBlock {
					Text = "Zero Account Lock-In",
					Foreground = BrushFrom("#C4B5FD"),
					FontSize = 10.5,
					FontWeight = FontWeights.SemiBold
				}
			};
			brandStack.Children.Add(chip);

			brandDock.Children.Add(brandStack);
			brandCard.Child = brandDock;
			Grid.SetColumn(brandCard, 0);
			grid.Children.Add(brandCard);

			// Right open configuration pane (clean editorial layout without nested clutter boxes)
			var rightPane = new Grid { Margin = new Thickness(26, 8, 26, 22) };
			rightPane.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto }); // Title
			rightPane.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto }); // Path
			rightPane.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto }); // Divider
			rightPane.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto }); // Toggles
			rightPane.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) }); // Spacer
			rightPane.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto }); // Actions

			var titleStack = new StackPanel { Margin = new Thickness(0, 2, 0, 20) };
			titleStack.Children.Add(new TextBlock {
				Text = "Install to your PC",
				Foreground = BrushFrom("#F8F6FF"),
				FontSize = 20,
				FontWeight = FontWeights.Bold
			});
			_spaceHintText = new TextBlock {
				Text = "Clean per-user installation — no Microsoft login required",
				Foreground = BrushFrom("#8C84AC"),
				FontSize = 12,
				TextWrapping = TextWrapping.Wrap,
				Margin = new Thickness(0, 4, 0, 0)
			};
			titleStack.Children.Add(_spaceHintText);
			Grid.SetRow(titleStack, 0);
			rightPane.Children.Add(titleStack);

			var dirStack = new StackPanel();
			dirStack.Children.Add(new TextBlock {
				Text = "Destination folder",
				Foreground = BrushFrom("#D8D0F2"),
				FontSize = 12,
				FontWeight = FontWeights.SemiBold,
				Margin = new Thickness(0, 0, 0, 7)
			});

			var dirInputRow = new Grid();
			dirInputRow.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
			dirInputRow.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(8) });
			dirInputRow.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

			_dirTextBox = new TextBox {
				Text = GetDefaultInstallDir(),
				Height = 38,
				Background = BrushFrom("#141024"),
				Foreground = BrushFrom("#F4F1FF"),
				CaretBrush = BrushFrom("#C084FC"),
				BorderBrush = BrushFrom("#2E2552"),
				BorderThickness = new Thickness(1),
				Padding = new Thickness(11, 0, 11, 0),
				FontSize = 12,
				VerticalContentAlignment = VerticalAlignment.Center
			};
			var tbTpl = new ControlTemplate(typeof(TextBox));
			var tbBorder = new FrameworkElementFactory(typeof(Border));
			tbBorder.SetValue(Border.CornerRadiusProperty, new CornerRadius(9));
			tbBorder.SetValue(Border.BackgroundProperty, new TemplateBindingExtension(Control.BackgroundProperty));
			tbBorder.SetValue(Border.BorderBrushProperty, new TemplateBindingExtension(Control.BorderBrushProperty));
			tbBorder.SetValue(Border.BorderThicknessProperty, new TemplateBindingExtension(Control.BorderThicknessProperty));
			var tbScroll = new FrameworkElementFactory(typeof(ScrollViewer));
			tbScroll.Name = "PART_ContentHost";
			tbScroll.SetValue(FrameworkElement.VerticalAlignmentProperty, VerticalAlignment.Center);
			tbBorder.AppendChild(tbScroll);
			tbTpl.VisualTree = tbBorder;
			_dirTextBox.Template = tbTpl;
			Grid.SetColumn(_dirTextBox, 0);
			dirInputRow.Children.Add(_dirTextBox);

			var browseBtn = CreateSecondaryButton("Change", 84, 38);
			browseBtn.Click += delegate {
				var dlg = new System.Windows.Forms.FolderBrowserDialog();
				dlg.Description = "Choose a folder to install Meri Code";
				dlg.SelectedPath = Directory.Exists(_dirTextBox.Text) ? _dirTextBox.Text : Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
				if (dlg.ShowDialog() == System.Windows.Forms.DialogResult.OK) {
					string chosen = dlg.SelectedPath;
					if (!chosen.EndsWith("MeriCode", StringComparison.OrdinalIgnoreCase) && !chosen.EndsWith("Meri Code", StringComparison.OrdinalIgnoreCase)) {
						chosen = System.IO.Path.Combine(chosen, "MeriCode");
					}
					_dirTextBox.Text = chosen;
				}
			};
			Grid.SetColumn(browseBtn, 2);
			dirInputRow.Children.Add(browseBtn);
			dirStack.Children.Add(dirInputRow);
			Grid.SetRow(dirStack, 1);
			rightPane.Children.Add(dirStack);

			var divider = new Border {
				Height = 1,
				Background = BrushFrom("#1F1938"),
				Margin = new Thickness(0, 22, 0, 18)
			};
			Grid.SetRow(divider, 2);
			rightPane.Children.Add(divider);

			var optsStack = new StackPanel();
			optsStack.Children.Add(new TextBlock {
				Text = "SETUP OPTIONS",
				Foreground = BrushFrom("#766D99"),
				FontSize = 10.5,
				FontWeight = FontWeights.SemiBold,
				Margin = new Thickness(0, 0, 0, 12)
			});

			_desktopCheck = CreateToggleSwitch("Create Desktop shortcut", true);
			_desktopCheck.Margin = new Thickness(0, 0, 0, 13);
			_pathCheck = CreateToggleSwitch("Add 'meri-code' command to Windows PATH", true);
			_pathCheck.Margin = new Thickness(0, 0, 0, 13);
			_launchCheck = CreateToggleSwitch("Launch Meri Code after setup finishes", true);
			optsStack.Children.Add(_desktopCheck);
			optsStack.Children.Add(_pathCheck);
			optsStack.Children.Add(_launchCheck);
			Grid.SetRow(optsStack, 3);
			rightPane.Children.Add(optsStack);

			var actionsRow = new StackPanel {
				Orientation = Orientation.Horizontal,
				HorizontalAlignment = HorizontalAlignment.Right,
				Margin = new Thickness(0, 12, 0, 0)
			};
			var cancelBtn = CreateSecondaryButton("Cancel", 92, 39);
			cancelBtn.Margin = new Thickness(0, 0, 10, 0);
			cancelBtn.Click += delegate { TryCancelAndClose(); };

			_installBtn = CreatePrimaryButton("Install Meri Code", 162, 39);
			_installBtn.Click += delegate { StartInstallFlow(); };

			actionsRow.Children.Add(cancelBtn);
			actionsRow.Children.Add(_installBtn);
			Grid.SetRow(actionsRow, 5);
			rightPane.Children.Add(actionsRow);

			Grid.SetColumn(rightPane, 1);
			grid.Children.Add(rightPane);

			if (_payload == null && !_previewMode && !isSnapshot) {
				_spaceHintText.Text = "Installer package is incomplete. Please re-download MeriCodeSetup-x64.exe.";
				_spaceHintText.Foreground = BrushFrom("#FCA5A5");
				_installBtn.IsEnabled = false;
			}

			return grid;
		}

		private Grid BuildProgressPage() {
			var grid = new Grid { Visibility = Visibility.Collapsed, Margin = new Thickness(32, 0, 32, 16) };
			var center = new StackPanel {
				VerticalAlignment = VerticalAlignment.Center,
				HorizontalAlignment = HorizontalAlignment.Center,
				Width = 480
			};

			var mascot = CreateMeriAppIcon(84, false, true);
			mascot.Margin = new Thickness(0, 0, 0, 20);
			center.Children.Add(mascot);

			_progressTitle = new TextBlock {
				Text = "Installing Meri Code",
				Foreground = BrushFrom("#FFFFFF"),
				FontSize = 22,
				FontWeight = FontWeights.Bold,
				HorizontalAlignment = HorizontalAlignment.Center
			};
			center.Children.Add(_progressTitle);

			_progressStatus = new TextBlock {
				Text = "Preparing installation package...",
				Foreground = BrushFrom("#9C94BC"),
				FontSize = 12,
				TextTrimming = TextTrimming.CharacterEllipsis,
				HorizontalAlignment = HorizontalAlignment.Center,
				Margin = new Thickness(0, 6, 0, 22)
			};
			center.Children.Add(_progressStatus);

			_progressTrack = new Border {
				Height = 8,
				Width = 480,
				CornerRadius = new CornerRadius(4),
				Background = BrushFrom("#1A1530"),
				BorderBrush = BrushFrom("#2F2654"),
				BorderThickness = new Thickness(1),
				ClipToBounds = true
			};
			_progressFill = new Border {
				HorizontalAlignment = HorizontalAlignment.Left,
				Width = 0,
				CornerRadius = new CornerRadius(3),
				Background = new LinearGradientBrush(
					ColorFrom("#7C3AED"),
					ColorFrom("#C084FC"),
					new Point(0, 0.5), new Point(1, 0.5))
			};
			_progressTrack.Child = _progressFill;
			center.Children.Add(_progressTrack);

			var statsRow = new DockPanel { Margin = new Thickness(0, 10, 0, 0), Width = 480 };
			_progressBytes = new TextBlock {
				Text = "0 MB / 0 MB",
				Foreground = BrushFrom("#8A82AC"),
				FontSize = 12
			};
			_progressPercent = new TextBlock {
				Text = "0%",
				Foreground = BrushFrom("#DDD6FE"),
				FontSize = 12.5,
				FontWeight = FontWeights.SemiBold,
				HorizontalAlignment = HorizontalAlignment.Right
			};
			DockPanel.SetDock(_progressBytes, Dock.Left);
			DockPanel.SetDock(_progressPercent, Dock.Right);
			statsRow.Children.Add(_progressBytes);
			statsRow.Children.Add(_progressPercent);
			center.Children.Add(statsRow);

			grid.Children.Add(center);
			return grid;
		}

		private Grid BuildDonePage() {
			var grid = new Grid { Visibility = Visibility.Collapsed, Margin = new Thickness(32, 0, 32, 16) };
			var center = new StackPanel {
				VerticalAlignment = VerticalAlignment.Center,
				HorizontalAlignment = HorizontalAlignment.Center,
				Width = 520
			};

			var mascot = CreateMeriAppIcon(84, true, true);
			mascot.Margin = new Thickness(0, 0, 0, 18);
			center.Children.Add(mascot);

			_doneTitle = new TextBlock {
				Text = "Meri Code is Ready",
				Foreground = BrushFrom("#FFFFFF"),
				FontSize = 23,
				FontWeight = FontWeights.Bold,
				HorizontalAlignment = HorizontalAlignment.Center
			};
			center.Children.Add(_doneTitle);

			_doneSubtitle = new TextBlock {
				Text = "Installed cleanly with zero Microsoft account prompts.",
				Foreground = BrushFrom("#9C94BC"),
				FontSize = 12.5,
				HorizontalAlignment = HorizontalAlignment.Center,
				Margin = new Thickness(0, 6, 0, 18)
			};
			center.Children.Add(_doneSubtitle);

			_donePills = new StackPanel {
				Orientation = Orientation.Vertical,
				HorizontalAlignment = HorizontalAlignment.Center,
				Margin = new Thickness(0, 0, 0, 24)
			};
			center.Children.Add(_donePills);

			var btnRow = new StackPanel {
				Orientation = Orientation.Horizontal,
				HorizontalAlignment = HorizontalAlignment.Center
			};
			var closeOnlyBtn = CreateSecondaryButton("Close", 104, 40);
			closeOnlyBtn.Margin = new Thickness(0, 0, 12, 0);
			closeOnlyBtn.Click += delegate { Close(); };

			_donePrimaryBtn = CreatePrimaryButton("Launch Meri Code", 180, 40);
			_donePrimaryBtn.Click += delegate {
				LaunchInstalledApp();
				Close();
			};
			btnRow.Children.Add(closeOnlyBtn);
			btnRow.Children.Add(_donePrimaryBtn);
			center.Children.Add(btnRow);

			grid.Children.Add(center);
			return grid;
		}

		private Grid BuildUninstallPage() {
			var grid = new Grid { Visibility = Visibility.Collapsed, Margin = new Thickness(32, 0, 32, 16) };
			var center = new StackPanel {
				VerticalAlignment = VerticalAlignment.Center,
				HorizontalAlignment = HorizontalAlignment.Center,
				Width = 480
			};

			var mascot = CreateMeriAppIcon(82, false, true);
			mascot.Margin = new Thickness(0, 0, 0, 18);
			center.Children.Add(mascot);

			_uninstallTitle = new TextBlock {
				Text = "Uninstall Meri Code?",
				Foreground = BrushFrom("#FFFFFF"),
				FontSize = 22.5,
				FontWeight = FontWeights.Bold,
				HorizontalAlignment = HorizontalAlignment.Center
			};
			center.Children.Add(_uninstallTitle);

			_uninstallBody = new TextBlock {
				Text = "Removes Meri Code application files, shortcuts, and CLI PATH registration. Your workspaces and personal configuration remain untouched.",
				Foreground = BrushFrom("#9C94BC"),
				FontSize = 12.5,
				LineHeight = 19,
				TextAlignment = TextAlignment.Center,
				TextWrapping = TextWrapping.Wrap,
				Margin = new Thickness(0, 8, 0, 26)
			};
			center.Children.Add(_uninstallBody);

			var row = new StackPanel { Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Center };
			_uninstallCancelBtn = CreateSecondaryButton("Cancel", 108, 40);
			_uninstallCancelBtn.Margin = new Thickness(0, 0, 12, 0);
			_uninstallCancelBtn.Click += delegate { Close(); };

			_uninstallActionBtn = CreateDangerButton("Uninstall", 152, 40);
			_uninstallActionBtn.Click += delegate {
				if (_uninstallDone) {
					Close();
				} else {
					RunUninstall();
				}
			};
			row.Children.Add(_uninstallCancelBtn);
			row.Children.Add(_uninstallActionBtn);
			center.Children.Add(row);

			grid.Children.Add(center);
			return grid;
		}

		private Grid BuildNoticesOverlay() {
			var overlay = new Grid {
				Visibility = Visibility.Collapsed
			};
			overlay.Children.Add(new Border {
				CornerRadius = new CornerRadius(17),
				Background = new SolidColorBrush(Color.FromArgb(232, 10, 8, 18))
			});
			var card = CreateSurfaceCard(new Thickness(24), new Thickness(72, 48, 72, 48));
			card.VerticalAlignment = VerticalAlignment.Center;

			var stack = new StackPanel();
			stack.Children.Add(new TextBlock {
				Text = "Meri Code — MIT Open-Source Notices",
				Foreground = BrushFrom("#FFFFFF"),
				FontSize = 16,
				FontWeight = FontWeights.Bold,
				Margin = new Thickness(0, 0, 0, 10)
			});
			var text = new TextBox {
				IsReadOnly = true,
				Height = 200,
				TextWrapping = TextWrapping.Wrap,
				VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
				Background = BrushFrom("#0D0A17"),
				Foreground = BrushFrom("#C7BFE3"),
				BorderBrush = BrushFrom("#2C244A"),
				BorderThickness = new Thickness(1),
				Padding = new Thickness(12),
				FontSize = 11.5,
				Text = "Meri Code is customized open-source software built on the Code-OSS architecture and distributed under the MIT License.\n\nComplete license and third-party notices (LICENSE.txt and ThirdPartyNotices.txt) are included directly inside the application installation folder."
			};
			stack.Children.Add(text);

			var ok = CreatePrimaryButton("Done", 116, 36);
			ok.HorizontalAlignment = HorizontalAlignment.Right;
			ok.Margin = new Thickness(0, 14, 0, 0);
			ok.Click += delegate { overlay.Visibility = Visibility.Collapsed; };
			stack.Children.Add(ok);

			card.Child = stack;
			overlay.Children.Add(card);
			return overlay;
		}

		private void ShowPage(UIElement target) {
			_welcomePage.Visibility = target == _welcomePage ? Visibility.Visible : Visibility.Collapsed;
			_progressPage.Visibility = target == _progressPage ? Visibility.Visible : Visibility.Collapsed;
			_donePage.Visibility = target == _donePage ? Visibility.Visible : Visibility.Collapsed;
			_uninstallPage.Visibility = target == _uninstallPage ? Visibility.Visible : Visibility.Collapsed;
		}

		private void TryCancelAndClose() {
			if (_isBusy) {
				return;
			}
			Close();
		}

		private void PopulateDonePage() {
			_donePills.Children.Clear();
			var row1 = new StackPanel { Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Center, Margin = new Thickness(0, 0, 0, 6) };
			row1.Children.Add(CreateFeatureBadge("Folder: " + _activeInstallDir, "#1A1530", "#DDD6FE"));
			_donePills.Children.Add(row1);

			var row2 = new StackPanel { Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Center };
			if (_createdDesktopShortcut) {
				row2.Children.Add(CreateFeatureBadge("Desktop Shortcut Created", "#142923", "#6EE7B7"));
			}
			if (_addedToPath) {
				row2.Children.Add(CreateFeatureBadge("CLI Ready: meri-code", "#1B2338", "#93C5FD"));
			}
			row2.Children.Add(CreateFeatureBadge("Start Menu Added", "#231B3D", "#D8B4FE"));
			_donePills.Children.Add(row2);
		}

		private async void StartInstallFlow() {
			if (_previewMode) {
				_activeInstallDir = _dirTextBox.Text.Trim();
				_createdDesktopShortcut = _desktopCheck.IsChecked == true;
				_addedToPath = _pathCheck.IsChecked == true;
				ShowPage(_progressPage);
				for (int step = 1; step <= 20; step++) {
					UpdateProgressUi(step / 20.0, "resources\\app\\node_modules.asar", step * 50L * 1024 * 1024, 1000L * 1024 * 1024);
					await Task.Delay(35);
				}
				PopulateDonePage();
				ShowPage(_donePage);
				return;
			}

			if (_payload == null || _isBusy) {
				return;
			}

			string targetDir = (_dirTextBox.Text ?? string.Empty).Trim();
			if (string.IsNullOrEmpty(targetDir)) {
				targetDir = GetDefaultInstallDir();
			}
			targetDir = System.IO.Path.GetFullPath(targetDir);

			bool makeDesktop = _desktopCheck.IsChecked == true;
			bool addToPath = _pathCheck.IsChecked == true;
			bool autoLaunch = _launchCheck.IsChecked == true;

			_activeInstallDir = targetDir;
			_isBusy = true;
			ShowPage(_progressPage);
			UpdateProgressUi(0, "Checking running processes...", 0, 1);

			long extractedBytes = 0;
			try {
				await Task.Run(delegate {
					CloseRunningInstances(targetDir);
					extractedBytes = ExtractPayload(targetDir, _payload);
					InstallUninstallerStub(targetDir, _payload.Offset);
					CreateShortcutsAndRegistry(targetDir, makeDesktop, addToPath, extractedBytes);
				});

				_createdDesktopShortcut = makeDesktop;
				_addedToPath = addToPath;
				_isBusy = false;

				if (autoLaunch) {
					LaunchInstalledApp();
				}

				PopulateDonePage();
				ShowPage(_donePage);
			} catch (Exception ex) {
				_isBusy = false;
				ShowPage(_welcomePage);
				_spaceHintText.Text = "Install failed: " + ex.Message;
				_spaceHintText.Foreground = BrushFrom("#FCA5A5");
			}
		}

		private void CloseRunningInstances(string targetDir) {
			try {
				string exeTarget = System.IO.Path.Combine(targetDir, "Meri Code.exe");
				foreach (var proc in Process.GetProcessesByName("Meri Code")) {
					try {
						string pPath = null;
						try { pPath = proc.MainModule.FileName; } catch { }
						if (string.IsNullOrEmpty(pPath) || string.Equals(pPath, exeTarget, StringComparison.OrdinalIgnoreCase)) {
							if (!proc.HasExited) {
								proc.CloseMainWindow();
								if (!proc.WaitForExit(1500)) {
									proc.Kill();
									proc.WaitForExit(3000);
								}
							}
						}
					} catch { }
				}
			} catch { }
		}

		private long ExtractPayload(string targetDir, PayloadMeta payload) {
			long bytes = ExtractPayloadStatic(targetDir, payload, delegate(double pct, string currentLabel, long doneBytes, long totalBytes) {
				Dispatcher.BeginInvoke((Action)delegate {
					UpdateProgressUi(pct, currentLabel, doneBytes, totalBytes);
				});
			});
			Dispatcher.Invoke(delegate {
				UpdateProgressUi(1.0, "Creating shortcuts and finalizing...", 1, 1);
			});
			return bytes;
		}

		internal static long ExtractPayloadStatic(string targetDir, PayloadMeta payload, Action<double, string, long, long> onProgress) {
			string rootFull = System.IO.Path.GetFullPath(targetDir).TrimEnd('\\', '/');
			var dirCache = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
			EnsureLongDirectory(rootFull, dirCache);

			string selfPath = Assembly.GetExecutingAssembly().Location;
			long lastUiTick = 0;
			long totalBytesResult = 0;

			using (var fs = new FileStream(selfPath, FileMode.Open, FileAccess.Read, FileShare.Read, 262144))
			using (var bounded = new BoundedReadStream(fs, payload.Offset, payload.Length))
			using (var gz = new GZipStream(bounded, CompressionMode.Decompress, true))
			using (var bs = new BufferedStream(gz, 262144))
			using (var br = new BinaryReader(bs, Encoding.UTF8, true)) {
				byte[] hdr = br.ReadBytes(4);
				if (hdr.Length < 4 || Encoding.ASCII.GetString(hdr) != "MPAK") {
					throw new InvalidDataException("Invalid package header.");
				}
				int version = br.ReadInt32();
				if (version != 1) {
					throw new InvalidDataException("Unsupported package version.");
				}
				int entryCount = br.ReadInt32();
				long totalBytes = Math.Max(1L, br.ReadInt64());
				totalBytesResult = totalBytes;
				long writtenBytes = 0;
				byte[] copyBuf = new byte[262144];

				for (int i = 0; i < entryCount; i++) {
					byte kind = br.ReadByte();
					int pathLen = br.ReadInt32();
					string rawRel = Encoding.UTF8.GetString(br.ReadBytes(pathLen));
					if (System.IO.Path.IsPathRooted(rawRel)) {
						throw new InvalidDataException("Unsafe rooted entry path: " + rawRel);
					}
					var safeSegs = new List<string>();
					foreach (string seg in rawRel.Split(new[] { '/', '\\' }, StringSplitOptions.RemoveEmptyEntries)) {
						if (seg == "." || seg == ".." || seg.IndexOf(':') >= 0) {
							throw new InvalidDataException("Unsafe entry path segment: " + rawRel);
						}
						safeSegs.Add(seg);
					}
					if (safeSegs.Count == 0) {
						continue;
					}
					string safeRel = string.Join(@"\", safeSegs.ToArray());
					string destPath = rootFull + @"\" + safeRel;

					if (kind == 1) {
						EnsureLongDirectory(destPath, dirCache);
						continue;
					}

					long fileLen = br.ReadInt64();
					int lastSlash = destPath.LastIndexOf('\\');
					if (lastSlash > rootFull.Length) {
						EnsureLongDirectory(destPath.Substring(0, lastSlash), dirCache);
					}
					using (var outFile = OpenLongWriteStream(destPath)) {
						long rem = fileLen;
						while (rem > 0) {
							int n = br.Read(copyBuf, 0, (int)Math.Min(copyBuf.Length, rem));
							if (n <= 0) {
								throw new EndOfStreamException("Unexpected end of installer stream.");
							}
							outFile.Write(copyBuf, 0, n);
							rem -= n;
							writtenBytes += n;

							if (onProgress != null) {
								long now = Environment.TickCount;
								if (now - lastUiTick > 45 || writtenBytes == totalBytes) {
									lastUiTick = now;
									onProgress(Math.Min(1.0, (double)writtenBytes / (double)totalBytes), safeRel, writtenBytes, totalBytes);
								}
							}
						}
					}
				}
			}

			return totalBytesResult;
		}

		private void UpdateProgressUi(double fraction, string currentFile, long doneBytes, long totalBytes) {
			double clamped = Math.Max(0.0, Math.Min(1.0, fraction));
			double trackW = _progressTrack.Width > 0 ? _progressTrack.Width : 540;
			_progressFill.Width = trackW * clamped;
			_progressPercent.Text = string.Format("{0}%", (int)Math.Round(clamped * 100.0));
			if (totalBytes > 1) {
				_progressBytes.Text = string.Format("{0} MB / {1} MB", doneBytes / (1024L * 1024L), totalBytes / (1024L * 1024L));
			}
			_progressStatus.Text = currentFile;
		}

		internal static void InstallUninstallerStub(string targetDir, long stubLength) {
			string selfPath = Assembly.GetExecutingAssembly().Location;
			string uninstPath = System.IO.Path.Combine(targetDir, "Uninstall Meri Code.exe");
			byte[] buf = new byte[65536];
			using (var src = new FileStream(selfPath, FileMode.Open, FileAccess.Read, FileShare.Read))
			using (var dst = new FileStream(uninstPath, FileMode.Create, FileAccess.Write, FileShare.None)) {
				long remaining = stubLength;
				while (remaining > 0) {
					int n = src.Read(buf, 0, (int)Math.Min(buf.Length, remaining));
					if (n <= 0) { break; }
					dst.Write(buf, 0, n);
					remaining -= n;
				}
			}
		}

		private void CreateShortcutsAndRegistry(string targetDir, bool desktopShortcut, bool addToPath, long extractedBytes) {
			string exePath = System.IO.Path.Combine(targetDir, "Meri Code.exe");
			string uninstPath = System.IO.Path.Combine(targetDir, "Uninstall Meri Code.exe");

			CreateLnk(GetStartMenuShortcutPath(), exePath, targetDir, "Meri Code");
			if (desktopShortcut) {
				CreateLnk(GetDesktopShortcutPath(), exePath, targetDir, "Meri Code");
			}

			if (addToPath) {
				string binDir = System.IO.Path.Combine(targetDir, "bin");
				AddDirToUserPath(binDir);
			}

			long kbSize = Math.Max(1024L, extractedBytes / 1024L);

			using (var key = Registry.CurrentUser.CreateSubKey(UninstallRegPath)) {
				if (key != null) {
					key.SetValue("DisplayName", "Meri Code", RegistryValueKind.String);
					key.SetValue("DisplayVersion", _appVersion, RegistryValueKind.String);
					key.SetValue("Publisher", "Meri Code", RegistryValueKind.String);
					key.SetValue("DisplayIcon", exePath + ",0", RegistryValueKind.String);
					key.SetValue("InstallLocation", targetDir, RegistryValueKind.String);
					key.SetValue("UninstallString", string.Format("\"{0}\" --uninstall", uninstPath), RegistryValueKind.String);
					key.SetValue("QuietUninstallString", string.Format("\"{0}\" --uninstall", uninstPath), RegistryValueKind.String);
					key.SetValue("NoModify", 1, RegistryValueKind.DWord);
					key.SetValue("NoRepair", 1, RegistryValueKind.DWord);
					key.SetValue("EstimatedSize", (int)Math.Min(int.MaxValue, kbSize), RegistryValueKind.DWord);
				}
			}
		}

		private static void CreateLnk(string shortcutPath, string targetPath, string workDir, string description) {
			try {
				Directory.CreateDirectory(System.IO.Path.GetDirectoryName(shortcutPath));
				Type shellType = Type.GetTypeFromProgID("WScript.Shell");
				if (shellType == null) { return; }
				dynamic shell = Activator.CreateInstance(shellType);
				dynamic lnk = shell.CreateShortcut(shortcutPath);
				lnk.TargetPath = targetPath;
				lnk.WorkingDirectory = workDir;
				lnk.IconLocation = targetPath + ",0";
				lnk.Description = description;
				lnk.Save();
			} catch { }
		}

		private static void AddDirToUserPath(string binDir) {
			try {
				using (var env = Registry.CurrentUser.OpenSubKey("Environment", true)) {
					if (env == null) { return; }
					string current = env.GetValue("Path", "", RegistryValueOptions.DoNotExpandEnvironmentNames) as string ?? "";
					var parts = new List<string>();
					bool exists = false;
					foreach (string raw in current.Split(';')) {
						string p = raw.Trim();
						if (string.IsNullOrEmpty(p)) { continue; }
						parts.Add(p);
						if (string.Equals(p.TrimEnd('\\'), binDir.TrimEnd('\\'), StringComparison.OrdinalIgnoreCase)) {
							exists = true;
						}
					}
					if (!exists) {
						parts.Add(binDir);
						env.SetValue("Path", string.Join(";", parts.ToArray()), RegistryValueKind.ExpandString);
						BroadcastEnvChange();
					}
				}
			} catch { }
		}

		private static void RemoveDirFromUserPath(string binDir) {
			try {
				using (var env = Registry.CurrentUser.OpenSubKey("Environment", true)) {
					if (env == null) { return; }
					string current = env.GetValue("Path", "", RegistryValueOptions.DoNotExpandEnvironmentNames) as string ?? "";
					var kept = new List<string>();
					foreach (string raw in current.Split(';')) {
						string p = raw.Trim();
						if (string.IsNullOrEmpty(p)) { continue; }
						if (!string.Equals(p.TrimEnd('\\'), binDir.TrimEnd('\\'), StringComparison.OrdinalIgnoreCase)) {
							kept.Add(p);
						}
					}
					env.SetValue("Path", string.Join(";", kept.ToArray()), RegistryValueKind.ExpandString);
					BroadcastEnvChange();
				}
			} catch { }
		}

		private static void BroadcastEnvChange() {
			try {
				UIntPtr res;
				SendMessageTimeout(new IntPtr(0xffff), 0x001A, UIntPtr.Zero, "Environment", 2, 1000, out res);
			} catch { }
		}

		private async void RunUninstall() {
			if (_isBusy) { return; }
			_isBusy = true;
			_uninstallActionBtn.IsEnabled = false;
			_uninstallCancelBtn.IsEnabled = false;
			_uninstallBody.Text = "Removing Meri Code application files and shortcuts...";

			string installDir = System.IO.Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location);
			try {
				using (var key = Registry.CurrentUser.OpenSubKey(UninstallRegPath, false)) {
					string loc = key != null ? key.GetValue("InstallLocation") as string : null;
					if (!string.IsNullOrEmpty(loc)) { installDir = loc; }
				}
			} catch { }

			await Task.Run(delegate {
				CloseRunningInstances(installDir);
				try { if (File.Exists(GetDesktopShortcutPath())) { File.Delete(GetDesktopShortcutPath()); } } catch { }
				try { if (File.Exists(GetStartMenuShortcutPath())) { File.Delete(GetStartMenuShortcutPath()); } } catch { }
				RemoveDirFromUserPath(System.IO.Path.Combine(installDir, "bin"));
				try { Registry.CurrentUser.DeleteSubKeyTree(UninstallRegPath, false); } catch { }

				// Delete everything except the running uninstaller itself (supports long paths > 260 chars)
				string self = Assembly.GetExecutingAssembly().Location;
				try {
					DeleteLongDirectoryTree(installDir, self);
				} catch { }
			});

			try {
				string cmdArgs = string.Format("/c ping -n 2 127.0.0.1 >nul & rmdir /s /q \"{0}\"", installDir);
				Process.Start(new ProcessStartInfo("cmd.exe", cmdArgs) {
					CreateNoWindow = true,
					WindowStyle = ProcessWindowStyle.Hidden,
					UseShellExecute = false
				});
			} catch { }

			_isBusy = false;
			_uninstallDone = true;
			_uninstallTitle.Text = "Meri Code Removed";
			_uninstallBody.Text = "Meri Code has been cleanly uninstalled from this computer.";
			_uninstallActionBtn.IsEnabled = true;
			_uninstallActionBtn.Content = "Close";
		}

		private void LaunchInstalledApp() {
			try {
				string exePath = System.IO.Path.Combine(_activeInstallDir, "Meri Code.exe");
				if (File.Exists(exePath)) {
					Process.Start(new ProcessStartInfo(exePath) {
						WorkingDirectory = _activeInstallDir,
						UseShellExecute = true
					});
				}
			} catch { }
		}

		internal static PayloadMeta TryReadPayloadMeta() {
			try {
				string selfPath = Assembly.GetExecutingAssembly().Location;
				using (var fs = new FileStream(selfPath, FileMode.Open, FileAccess.Read, FileShare.Read)) {
					if (fs.Length < 24) { return null; }
					fs.Seek(-24, SeekOrigin.End);
					using (var br = new BinaryReader(fs, Encoding.ASCII, true)) {
						long offset = br.ReadInt64();
						long length = br.ReadInt64();
						byte[] sig = br.ReadBytes(8);
						if (Encoding.ASCII.GetString(sig) == Magic && offset > 0 && length > 0 && offset + length <= fs.Length - 24) {
							return new PayloadMeta { Offset = offset, Length = length };
						}
					}
				}
			} catch { }
			return null;
		}

		private static void AddCloudCircles(GeometryGroup group, double cx, double cy, double coreR, int lobes, double puffR, double twist) {
			group.Children.Add(new EllipseGeometry(new Point(cx, cy), coreR, coreR));
			double ringR = coreR * 0.86;
			for (int i = 0; i < lobes; i++) {
				double a = ((double)i / lobes) * Math.PI * 2.0 + twist;
				double px = Math.Round(cx + Math.Cos(a) * ringR, 2);
				double py = Math.Round(cy + Math.Sin(a) * ringR, 2);
				group.Children.Add(new EllipseGeometry(new Point(px, py), puffR, puffR));
			}
		}

		private static FrameworkElement CreateMeriAppIcon(double size, bool showSuccessBadge, bool withGlow) {
			var dg = new DrawingGroup();
			using (var dc = dg.Open()) {
				dc.DrawRectangle(Brushes.Transparent, null, new Rect(0, 0, 120, 120));

				var squircleGeo = new RectangleGeometry(new Rect(4, 4, 112, 112), 27, 27);
				var bg = new LinearGradientBrush(
					ColorFrom("#2B2B31"),
					ColorFrom("#131317"),
					new Point(0.15, 0), new Point(0.85, 1));
				dc.DrawGeometry(bg, null, squircleGeo);

				dc.PushClip(squircleGeo);

				var shadowGeo = new GeometryGroup { FillRule = FillRule.Nonzero };
				AddCloudCircles(shadowGeo, 39.6, 87.2, 61.1, 14, 16.2, -0.10);
				dc.DrawGeometry(new SolidColorBrush(Color.FromArgb(115, 0, 0, 0)), null, shadowGeo);

				var rimGeo = new GeometryGroup { FillRule = FillRule.Nonzero };
				AddCloudCircles(rimGeo, 39.3, 88.4, 61.1, 14, 16.2, -0.10);
				var rimBrush = new LinearGradientBrush(
					ColorFrom("#F6EFFF"),
					ColorFrom("#B48DFC"),
					new Point(0.15, 0.05), new Point(0.92, 0.88));
				dc.DrawGeometry(rimBrush, null, rimGeo);

				var bodyGeo = new GeometryGroup { FillRule = FillRule.Nonzero };
				AddCloudCircles(bodyGeo, 39.0, 90.0, 60.5, 14, 16.0, -0.10);
				var clayGrad = new LinearGradientBrush();
				clayGrad.StartPoint = new Point(0.25, 0.08);
				clayGrad.EndPoint = new Point(0.85, 0.94);
				clayGrad.GradientStops.Add(new GradientStop(ColorFrom("#DFCAFF"), 0.0));
				clayGrad.GradientStops.Add(new GradientStop(ColorFrom("#A070F2"), 0.36));
				clayGrad.GradientStops.Add(new GradientStop(ColorFrom("#7140C8"), 0.72));
				clayGrad.GradientStops.Add(new GradientStop(ColorFrom("#451E87"), 1.0));
				dc.DrawGeometry(clayGrad, null, bodyGeo);

				var cheekShade = new RadialGradientBrush {
					Center = new Point(0.85, 0.85),
					GradientOrigin = new Point(0.85, 0.85),
					RadiusX = 0.65,
					RadiusY = 0.65,
					GradientStops = new GradientStopCollection {
						new GradientStop(Color.FromArgb(65, 20, 6, 46), 0.0),
						new GradientStop(Color.FromArgb(0, 20, 6, 46), 1.0)
					}
				};
				dc.DrawGeometry(cheekShade, null, bodyGeo);

				dc.PushTransform(new TranslateTransform(59, 66.5));
				dc.PushTransform(new RotateTransform(-15));

				var ink = BrushFrom("#151822");
				var frameBrush = BrushFrom("#1D212E");
				var lensGrad = new LinearGradientBrush(
					Color.FromArgb(65, 255, 255, 255),
					Color.FromArgb(20, 255, 255, 255),
					new Point(0, 0), new Point(1, 1));

				dc.DrawEllipse(lensGrad, null, new Point(-15.5, -1.5), 12.6, 12.6);
				dc.DrawEllipse(lensGrad, null, new Point(15.5, -1.5), 12.6, 12.6);

				dc.DrawRoundedRectangle(ink, null, new Rect(-19.8, -8.8, 8.6, 15.8), 4.3, 4.3);
				dc.DrawRoundedRectangle(ink, null, new Rect(11.2, -8.8, 8.6, 15.8), 4.3, 4.3);

				var shine = new SolidColorBrush(Color.FromArgb(140, 255, 255, 255));
				dc.DrawEllipse(shine, null, new Point(-14.0, -4.4), 1.35, 2.3);
				dc.DrawEllipse(shine, null, new Point(17.0, -4.4), 1.35, 2.3);

				var smilePen = new Pen(ink, 3.6) { StartLineCap = PenLineCap.Round, EndLineCap = PenLineCap.Round };
				dc.DrawGeometry(null, smilePen, Geometry.Parse("M -7.5 14.2 Q 0 20.6 7.5 14.2"));

				var glassPen = new Pen(frameBrush, 3.1);
				dc.DrawEllipse(null, glassPen, new Point(-15.5, -1.5), 12.6, 12.6);
				dc.DrawEllipse(null, glassPen, new Point(15.5, -1.5), 12.6, 12.6);

				var innerGlassPen = new Pen(new SolidColorBrush(Color.FromArgb(75, 255, 255, 255)), 0.75);
				dc.DrawEllipse(null, innerGlassPen, new Point(-15.5, -1.5), 10.9, 10.9);
				dc.DrawEllipse(null, innerGlassPen, new Point(15.5, -1.5), 10.9, 10.9);

				var bridgePen = new Pen(frameBrush, 3.0) { StartLineCap = PenLineCap.Round, EndLineCap = PenLineCap.Round };
				dc.DrawGeometry(null, bridgePen, Geometry.Parse("M -2.9 -2.2 Q 0 -5.6 2.9 -2.2"));

				dc.Pop();
				dc.Pop();
				dc.Pop();

				var borderPen = new Pen(new LinearGradientBrush(
					Color.FromArgb(145, 255, 255, 255),
					Color.FromArgb(70, 167, 139, 250),
					new Point(0, 0), new Point(1, 1)), 1.4);
				dc.DrawGeometry(null, borderPen, squircleGeo);
			}

			var wrapper = new Grid {
				Width = size,
				Height = size,
				HorizontalAlignment = HorizontalAlignment.Center
			};

			if (withGlow) {
				var shadowCard = new Border {
					Width = size * 0.88,
					Height = size * 0.88,
					CornerRadius = new CornerRadius(size * 0.22),
					Background = BrushFrom("#141022"),
					Effect = new DropShadowEffect {
						BlurRadius = 24,
						ShadowDepth = 4,
						Opacity = 0.55,
						Color = ColorFrom("#6D28D9")
					}
				};
				wrapper.Children.Add(shadowCard);
			}

			var img = new Image {
				Source = new DrawingImage(dg),
				Width = size,
				Height = size,
				Stretch = Stretch.Uniform
			};
			RenderOptions.SetBitmapScalingMode(img, BitmapScalingMode.HighQuality);
			wrapper.Children.Add(img);

			if (showSuccessBadge) {
				var badge = new Border {
					Width = 26,
					Height = 26,
					CornerRadius = new CornerRadius(13),
					Background = BrushFrom("#10B981"),
					BorderBrush = BrushFrom("#0D0B16"),
					BorderThickness = new Thickness(2.5),
					HorizontalAlignment = HorizontalAlignment.Right,
					VerticalAlignment = VerticalAlignment.Bottom,
					Margin = new Thickness(0, 0, -4, -4),
					Child = new System.Windows.Shapes.Path {
						Data = Geometry.Parse("M 6.2 10.8 L 9.2 13.8 L 15.2 7.5"),
						Stroke = Brushes.White,
						StrokeThickness = 2.2,
						StrokeStartLineCap = PenLineCap.Round,
						StrokeEndLineCap = PenLineCap.Round,
						Stretch = Stretch.None
					}
				};
				wrapper.Children.Add(badge);
			}

			return wrapper;
		}

		private static Border CreateSurfaceCard(Thickness padding, Thickness margin) {
			return new Border {
				CornerRadius = new CornerRadius(12),
				Padding = padding,
				Margin = margin,
				Background = BrushFrom("#131022"),
				BorderBrush = BrushFrom("#282046"),
				BorderThickness = new Thickness(1)
			};
		}

		private static Border CreateFeatureBadge(string text, string bgHex, string fgHex) {
			return new Border {
				Margin = new Thickness(0, 0, 8, 0),
				Padding = new Thickness(10, 4, 10, 4),
				MaxWidth = 520,
				CornerRadius = new CornerRadius(11),
				Background = BrushFrom(bgHex),
				BorderBrush = new SolidColorBrush(Color.FromArgb(45, 255, 255, 255)),
				BorderThickness = new Thickness(0.8),
				Child = new TextBlock {
					Text = text,
					Foreground = BrushFrom(fgHex),
					FontSize = 11,
					FontWeight = FontWeights.SemiBold,
					TextTrimming = TextTrimming.CharacterEllipsis
				}
			};
		}

		private static CheckBox CreateToggleSwitch(string label, bool isChecked) {
			var box = new CheckBox {
				Content = label,
				IsChecked = isChecked,
				Foreground = BrushFrom("#DED8F6"),
				FontSize = 12.5,
				Cursor = Cursors.Hand,
				HorizontalAlignment = HorizontalAlignment.Stretch
			};

			var tpl = new ControlTemplate(typeof(CheckBox));
			var root = new FrameworkElementFactory(typeof(DockPanel));
			root.SetValue(DockPanel.LastChildFillProperty, true);
			root.SetValue(Panel.BackgroundProperty, Brushes.Transparent);

			var track = new FrameworkElementFactory(typeof(Border));
			track.Name = "Track";
			track.SetValue(DockPanel.DockProperty, Dock.Right);
			track.SetValue(Border.WidthProperty, 38.0);
			track.SetValue(Border.HeightProperty, 21.0);
			track.SetValue(Border.CornerRadiusProperty, new CornerRadius(10.5));
			track.SetValue(Border.MarginProperty, new Thickness(12, 0, 0, 0));
			track.SetValue(Border.BorderThicknessProperty, new Thickness(1));
			track.SetValue(Border.BorderBrushProperty, BrushFrom("#3B3063"));
			track.SetValue(Border.BackgroundProperty, BrushFrom("#18132B"));
			track.SetValue(FrameworkElement.VerticalAlignmentProperty, VerticalAlignment.Center);

			var thumb = new FrameworkElementFactory(typeof(Border));
			thumb.Name = "Thumb";
			thumb.SetValue(Border.WidthProperty, 15.0);
			thumb.SetValue(Border.HeightProperty, 15.0);
			thumb.SetValue(Border.CornerRadiusProperty, new CornerRadius(7.5));
			thumb.SetValue(Border.BackgroundProperty, BrushFrom("#C7BFE3"));
			thumb.SetValue(FrameworkElement.HorizontalAlignmentProperty, HorizontalAlignment.Left);
			thumb.SetValue(FrameworkElement.VerticalAlignmentProperty, VerticalAlignment.Center);
			thumb.SetValue(FrameworkElement.MarginProperty, new Thickness(2.5, 0, 2.5, 0));
			track.AppendChild(thumb);

			var cp = new FrameworkElementFactory(typeof(ContentPresenter));
			cp.SetValue(FrameworkElement.VerticalAlignmentProperty, VerticalAlignment.Center);

			root.AppendChild(track);
			root.AppendChild(cp);
			tpl.VisualTree = root;

			var checkedTrig = new Trigger { Property = CheckBox.IsCheckedProperty, Value = true };
			checkedTrig.Setters.Add(new Setter(Border.BackgroundProperty, BrushFrom("#7C3AED"), "Track"));
			checkedTrig.Setters.Add(new Setter(Border.BorderBrushProperty, BrushFrom("#A78BFA"), "Track"));
			checkedTrig.Setters.Add(new Setter(FrameworkElement.HorizontalAlignmentProperty, HorizontalAlignment.Right, "Thumb"));
			checkedTrig.Setters.Add(new Setter(Border.BackgroundProperty, Brushes.White, "Thumb"));
			tpl.Triggers.Add(checkedTrig);

			box.Template = tpl;
			return box;
		}

		private static Button CreateChromeButton(string glyph) {
			var btn = new Button {
				Content = glyph,
				Width = 28,
				Height = 28,
				Margin = new Thickness(4, 0, 0, 0),
				Cursor = Cursors.Hand,
				Foreground = BrushFrom("#9D94C0"),
				FontSize = 11.5,
				Background = Brushes.Transparent,
				BorderThickness = new Thickness(0)
			};
			btn.Template = BuildRoundedButtonTemplate(new CornerRadius(7), Brushes.Transparent, BrushFrom("#221B3D"));
			return btn;
		}

		private static Button CreatePrimaryButton(string text, double width, double height) {
			return CreateGradientButton(text, width, height, "#8B5CF6", "#6D28D9", "#9F7AEA", "#7C3AED");
		}

		private static Button CreateDangerButton(string text, double width, double height) {
			return CreateGradientButton(text, width, height, "#E11D48", "#BE123C", "#F43F5E", "#E11D48");
		}

		private static Button CreateGradientButton(string text, double width, double height, string bgStart, string bgEnd, string hoverStart, string hoverEnd) {
			var bg = new LinearGradientBrush(ColorFrom(bgStart), ColorFrom(bgEnd), new Point(0, 0), new Point(1, 1));
			var hover = new LinearGradientBrush(ColorFrom(hoverStart), ColorFrom(hoverEnd), new Point(0, 0), new Point(1, 1));
			var btn = new Button {
				Content = text,
				Width = width,
				Height = height,
				Cursor = Cursors.Hand,
				Foreground = Brushes.White,
				FontSize = 13,
				FontWeight = FontWeights.SemiBold,
				Background = bg,
				BorderThickness = new Thickness(0)
			};
			btn.Template = BuildRoundedButtonTemplate(new CornerRadius(9), bg, hover);
			return btn;
		}

		private static Button CreateSecondaryButton(string text, double width, double height) {
			var bg = BrushFrom("#1B1630");
			var hover = BrushFrom("#261F42");
			var btn = new Button {
				Content = text,
				Width = width,
				Height = height,
				Cursor = Cursors.Hand,
				Foreground = BrushFrom("#DED8F6"),
				FontSize = 12.5,
				FontWeight = FontWeights.Medium,
				Background = bg,
				BorderBrush = BrushFrom("#302752"),
				BorderThickness = new Thickness(1)
			};
			btn.Template = BuildRoundedButtonTemplate(new CornerRadius(9), bg, hover);
			return btn;
		}

		private static ControlTemplate BuildRoundedButtonTemplate(CornerRadius radius, Brush normalBg, Brush hoverBg) {
			var tpl = new ControlTemplate(typeof(Button));
			var border = new FrameworkElementFactory(typeof(Border));
			border.Name = "Bd";
			border.SetValue(Border.CornerRadiusProperty, radius);
			border.SetValue(Border.BackgroundProperty, new TemplateBindingExtension(Control.BackgroundProperty));
			border.SetValue(Border.BorderBrushProperty, new TemplateBindingExtension(Control.BorderBrushProperty));
			border.SetValue(Border.BorderThicknessProperty, new TemplateBindingExtension(Control.BorderThicknessProperty));

			var cp = new FrameworkElementFactory(typeof(ContentPresenter));
			cp.SetValue(FrameworkElement.HorizontalAlignmentProperty, HorizontalAlignment.Center);
			cp.SetValue(FrameworkElement.VerticalAlignmentProperty, VerticalAlignment.Center);
			border.AppendChild(cp);

			tpl.VisualTree = border;

			var hoverTrig = new Trigger { Property = UIElement.IsMouseOverProperty, Value = true };
			hoverTrig.Setters.Add(new Setter(Border.BackgroundProperty, hoverBg, "Bd"));
			tpl.Triggers.Add(hoverTrig);

			var disabledTrig = new Trigger { Property = UIElement.IsEnabledProperty, Value = false };
			disabledTrig.Setters.Add(new Setter(UIElement.OpacityProperty, 0.45, "Bd"));
			tpl.Triggers.Add(disabledTrig);

			return tpl;
		}

		private static Color ColorFrom(string hex) {
			return (Color)ColorConverter.ConvertFromString(hex);
		}

		private static SolidColorBrush BrushFrom(string hex) {
			return new SolidColorBrush(ColorFrom(hex));
		}
	}
}
