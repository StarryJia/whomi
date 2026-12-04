param(
  [string]$Version = (Get-Content (Join-Path $PSScriptRoot '..\package.json') -Raw | ConvertFrom-Json).version,
  [string]$InstallerPath
)
$ErrorActionPreference = 'Stop'
$releaseDir = Join-Path $PSScriptRoot '..\release'
if (-not $InstallerPath) {
  $installerName = "Whomi Setup $Version.exe"
  $candidates = @(
    if (Test-Path -LiteralPath $releaseDir -PathType Container) {
      $directories = @(Get-Item -LiteralPath $releaseDir) + @(Get-ChildItem -LiteralPath $releaseDir -Directory -Filter "Whomi-$Version-*")
      foreach ($directory in $directories) {
        $path = Join-Path $directory.FullName $installerName
        if (Test-Path -LiteralPath $path -PathType Leaf) { $path }
      }
    }
  )
  if ($candidates.Count -eq 0) { throw '未找到安装包，请通过 -InstallerPath 指定文件。' }
  if ($candidates.Count -gt 1) { throw '找到多个同版本安装包，请通过 -InstallerPath 指定要验收的文件。' }
  $InstallerPath = $candidates[0]
}
if (-not (Test-Path -LiteralPath $InstallerPath -PathType Leaf)) { throw '请通过 -InstallerPath 指定安装包文件。' }
$installer = Get-Item -LiteralPath $InstallerPath
$installerPath = $installer.FullName

Add-Type -AssemblyName System.Drawing

Add-Type @"
  using System;
  using System.Text;
  using System.Runtime.InteropServices;

  public class WinUtils {
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool EnumChildWindows(IntPtr hWndParent, EnumWindowsProc lpEnumFunc, IntPtr lParam);

    [DllImport("user32.dll")]
    public static extern IntPtr GetParent(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern int GetDlgCtrlID(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern int GetWindowLong(IntPtr hWnd, int index);

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Auto)]
    public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern bool IsWindowEnabled(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

    [DllImport("user32.dll")]
    public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBmp, uint nFlags);

    [DllImport("user32.dll")]
    public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT {
      public int Left;
      public int Top;
      public int Right;
      public int Bottom;
    }
  }
"@

function Get-InstallerWindow($processId) {
  $result = @{ Handle = [IntPtr]::Zero }
  $visit = [WinUtils+EnumWindowsProc]{
    param($hwnd, $extra)
    $owner = [uint32]0
    [WinUtils]::GetWindowThreadProcessId($hwnd, [ref]$owner) | Out-Null
    if ($owner -eq $processId -and [WinUtils]::IsWindowVisible($hwnd)) {
      $class = New-Object System.Text.StringBuilder 64
      [WinUtils]::GetClassName($hwnd, $class, $class.Capacity) | Out-Null
      if ($class.ToString() -eq '#32770') {
        $result.Handle = $hwnd
        return $false
      }
    }
    return $true
  }
  [WinUtils]::EnumWindows($visit, [IntPtr]::Zero) | Out-Null
  return $result.Handle
}

function Get-InstallerPage($window) {
  $controls = @{ EditParent = $null; BrowseParent = $null; Next = [IntPtr]::Zero }
  $radioParents = New-Object 'System.Collections.Generic.List[IntPtr]'
  $visit = [WinUtils+EnumWindowsProc]{
    param($hwnd, $extra)
    if (-not [WinUtils]::IsWindowVisible($hwnd)) { return $true }
    $class = New-Object System.Text.StringBuilder 64
    [WinUtils]::GetClassName($hwnd, $class, $class.Capacity) | Out-Null
    $parent = [WinUtils]::GetParent($hwnd)
    $id = [WinUtils]::GetDlgCtrlID($hwnd)
    # NSIS Directory.nsh assigns 1019 and 1001 to controls on the same page.
    if ($class.ToString() -eq 'Edit' -and $id -eq 1019 -and [WinUtils]::IsWindowEnabled($hwnd)) {
      $controls.EditParent = $parent
    }
    if ($class.ToString() -eq 'Button') {
      if ($id -eq 1001 -and [WinUtils]::IsWindowEnabled($hwnd)) { $controls.BrowseParent = $parent }
      if ($id -eq 1 -and $parent -eq $window -and [WinUtils]::IsWindowEnabled($hwnd)) { $controls.Next = $hwnd }
      # The install-mode page contains two radio buttons, including the disabled all-users option.
      $buttonStyle = [WinUtils]::GetWindowLong($hwnd, -16) -band 15
      if ($buttonStyle -in 4, 9) { $radioParents.Add($parent) }
    }
    return $true
  }
  [WinUtils]::EnumChildWindows($window, $visit, [IntPtr]::Zero) | Out-Null
  $directory = $null -ne $controls.EditParent -and $controls.EditParent -eq $controls.BrowseParent
  $scope = $radioParents.Count -eq 2 -and $radioParents[0] -eq $radioParents[1] -and $radioParents[0] -ne $window
  return @{ Directory = $directory; Scope = $scope; Next = $controls.Next }
}

function Capture-Window($hwnd, $outputPath) {
  $rect = New-Object WinUtils+RECT
  if (-not [WinUtils]::GetWindowRect($hwnd, [ref]$rect)) { throw '无法读取向导窗口尺寸，请重新截图。' }
  $w = $rect.Right - $rect.Left
  $h = $rect.Bottom - $rect.Top
  if ($w -le 0 -or $h -le 0) { throw '向导窗口尺寸无效，请重新截图。' }
  $bmp = [System.Drawing.Bitmap]::new($w, $h, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
  $pending = "$outputPath.tmp"
  try {
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    try {
      $hdc = $g.GetHdc()
      try { $ok = [WinUtils]::PrintWindow($hwnd, $hdc, 0) }
      finally { $g.ReleaseHdc($hdc) }
    } finally { $g.Dispose() }
    if (-not $ok) { throw '向导截图失败，请重新验收。' }
    $thumbnail = [System.Drawing.Bitmap]::new($bmp, 16, 16)
    try {
      $first = $thumbnail.GetPixel(0, 0).ToArgb()
      $hasContent = $false
      for ($y = 0; $y -lt 16 -and -not $hasContent; $y++) {
        for ($x = 0; $x -lt 16; $x++) {
          if ($thumbnail.GetPixel($x, $y).ToArgb() -ne $first) { $hasContent = $true; break }
        }
      }
      if (-not $hasContent) { throw '向导截图为空白，请重新验收。' }
    } finally { $thumbnail.Dispose() }
    $bmp.Save($pending, [System.Drawing.Imaging.ImageFormat]::Png)
    [System.IO.File]::Move($pending, $outputPath)
  } finally {
    $bmp.Dispose()
    [System.IO.File]::Delete($pending)
  }
}

# 保持文件只读共享，直到启动已计算校验值的安装包。
$installerStream = [System.IO.File]::OpenRead($installerPath)
try {
  $digest = (Get-FileHash -InputStream $installerStream -Algorithm SHA256).Hash.ToLowerInvariant()
  $evidenceRoot = Join-Path $releaseDir "validation\$digest"
  $attempt = Join-Path $evidenceRoot ([guid]::NewGuid().ToString('N'))
  $evidenceDir = [System.IO.Directory]::CreateDirectory($attempt).FullName
  [System.IO.File]::WriteAllText((Join-Path $evidenceDir 'SHA256SUMS.txt'), "$digest  $($installer.Name)`n")
  Write-Host "验收记录目录 $evidenceDir"
  Write-Host "Launching installer: $installerPath"
  $proc = Start-Process -FilePath $installerPath -PassThru -WindowStyle Normal
} finally {
  $installerStream.Dispose()
}
$window = [IntPtr]::Zero
$advanced = $false
$directoryFound = $false
try {
  for ($poll = 0; $poll -lt 100; $poll++) {
    if ($proc.HasExited) { throw '安装向导已退出，请重新验收目录选择页。' }
    $window = Get-InstallerWindow $proc.Id
    if ($window -ne [IntPtr]::Zero) {
      $page = Get-InstallerPage $window
      if ($page.Directory) {
        $screenshot = Join-Path $evidenceDir '09-installer-directory-selection.png'
        Capture-Window $window $screenshot
        $directoryFound = $true
        break
      }
      if ($page.Scope -and -not $advanced -and $page.Next -ne [IntPtr]::Zero) {
        # The same button starts installation on the directory page.
        if (-not [WinUtils]::PostMessage($page.Next, 0x00F5, [IntPtr]::Zero, [IntPtr]::Zero)) {
          throw '无法进入目录选择页，请手动验收。'
        }
        $advanced = $true
      }
    }
    Start-Sleep -Milliseconds 200
  }
  if (-not $directoryFound) { throw '未找到可编辑目录和浏览按钮，请手动验收。' }
} finally {
  if (-not $proc.HasExited) {
    if ($window -ne [IntPtr]::Zero) {
      [WinUtils]::PostMessage($window, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null
      $proc.WaitForExit(800) | Out-Null
    }
    if (-not $proc.HasExited) { $proc.Kill(); $proc.WaitForExit() }
  }
}
Write-Host "目录选择页截图已保存 $screenshot"
