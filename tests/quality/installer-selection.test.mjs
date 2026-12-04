import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

test('安装向导仅自动选择唯一候选，按实际安装包和验收轮次保存校验值', { skip: process.platform !== 'win32' }, t => {
  const root = mkdtempSync(join(tmpdir(), 'whomi-installer-selection-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'scripts'))
  const script = join(root, 'scripts', 'verify-installer-gui.ps1')
  copyFileSync(new URL('../../scripts/verify-installer-gui.ps1', import.meta.url), script)
  const release = join(root, 'release')
  const name = 'Whomi Setup 1.0.0.exe'
  const flat = join(release, name)
  const candidate = join(release, 'Whomi-1.0.0-second', name)
  const run = (installer = '') => spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-Command', `
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    $env:PSModulePath = (Join-Path $PSHOME 'Modules') + ';' + $env:PSModulePath
    function Add-Type {}
    function Start-Process {
      param($FilePath, [switch]$PassThru, $WindowStyle)
      if ($WindowStyle -ne 'Normal') { throw 'Expected a visible installer window.' }
      Write-Host $FilePath
      throw 'TEST_LAUNCH'
    }
    try { & $env:WHOMI_TEST_GUI_SCRIPT -Version 1.0.0 -InstallerPath $env:WHOMI_TEST_INSTALLER }
    catch { if ($_.Exception.Message -eq 'TEST_LAUNCH') { exit 0 }; Write-Output $_.Exception.Message; exit 1 }
    exit 2
  `], { env: { ...process.env, WHOMI_TEST_GUI_SCRIPT: script, WHOMI_TEST_INSTALLER: installer }, encoding: 'utf8' })
  const empty = run()
  assert.equal(empty.status, 1, empty.stderr)
  assert.match(empty.stdout, /未找到安装包/)

  mkdirSync(join(release, 'Whomi-1.0.0-second'), { recursive: true })
  writeFileSync(flat, 'first installer')
  const sole = run()
  assert.equal(sole.status, 0, sole.stdout + sole.stderr)
  assert.ok(sole.stdout.includes(flat))

  writeFileSync(candidate, 'second installer')
  const ambiguous = run()
  assert.equal(ambiguous.status, 1, ambiguous.stderr)
  assert.match(ambiguous.stdout, /多个同版本安装包.*-InstallerPath/)

  for (let retry = 0; retry < 2; retry++) {
    const selected = run(candidate)
    assert.equal(selected.status, 0, selected.stdout + selected.stderr)
    assert.ok(selected.stdout.includes(candidate))
  }
  for (const [path, count] of [[flat, 1], [candidate, 2]]) {
    const digest = createHash('sha256').update(readFileSync(path)).digest('hex')
    const directory = join(release, 'validation', digest)
    const attempts = readdirSync(directory)
    assert.equal(attempts.length, count)
    for (const attempt of attempts) {
      assert.equal(readFileSync(join(directory, attempt, 'SHA256SUMS.txt'), 'utf8'), digest + '  ' + name + '\n')
    }
  }
})

test('按可见控件验收到达目录页，截图失败或遇到其他页面时关闭本次向导', { skip: process.platform !== 'win32' }, t => {
  const root = mkdtempSync(join(tmpdir(), 'whomi-installer-pages-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'scripts'))
  const script = join(root, 'scripts', 'verify-installer-gui.ps1')
  copyFileSync(new URL('../../scripts/verify-installer-gui.ps1', import.meta.url), script)
  const installer = join(root, 'fixture.exe')
  writeFileSync(installer, 'fixture installer')
  const probe = join(root, 'probe.ps1')
  writeFileSync(probe, `\ufeff
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$env:PSModulePath = (Join-Path $PSHOME 'Modules') + ';' + $env:PSModulePath
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
using System.Text;
public class WinUtils {
  public delegate bool EnumWindowsProc(IntPtr h, IntPtr extra);
  public struct RECT { public int Left, Top, Right, Bottom; }
  public static string Scenario, Page, Caption;
  public static int Clicks;
  public static bool EnumWindows(EnumWindowsProc visit, IntPtr extra) { return visit((IntPtr)10, extra); }
  public static bool EnumChildWindows(IntPtr parent, EnumWindowsProc visit, IntPtr extra) {
    int[] handles = Page == "scope" ? new int[]{1, 20, 21, 22}
      : Page == "unknown" ? new int[]{1, 20, 30} : new int[]{1, 20, 31, 32};
    foreach (int h in handles) if (!visit((IntPtr)h, extra)) break;
    return true;
  }
  public static uint GetWindowThreadProcessId(IntPtr h, out uint pid) { pid = 73; return 1; }
  public static bool IsWindowVisible(IntPtr h) { return !(Scenario == "hidden-browse" && (int)h == 32); }
  public static bool IsWindowEnabled(IntPtr h) { return true; }
  public static IntPtr GetParent(IntPtr h) { return (IntPtr)((int)h <= 20 ? 10 : 20); }
  public static int GetDlgCtrlID(IntPtr h) { return (int)h == 31 ? 1019 : (int)h == 32 ? 1001 : (int)h; }
  public static int GetWindowLong(IntPtr h, int index) { return (int)h == 21 || (int)h == 22 ? 9 : 0; }
  public static int GetClassName(IntPtr h, StringBuilder text, int length) {
    text.Append((int)h == 10 || (int)h == 20 ? "#32770" : (int)h == 30 || (int)h == 31 ? "Edit" : "Button");
    return text.Length;
  }
  public static int GetWindowText(IntPtr h, StringBuilder text, int length) {
    text.Append((int)h == 1 ? Caption : (int)h == 10 ? "Whomi" : ""); return text.Length;
  }
  public static bool GetWindowRect(IntPtr h, out RECT rect) { rect = new RECT{ Right=480, Bottom=320 }; return true; }
  public static bool PrintWindow(IntPtr h, IntPtr dc, uint flags) {
    if (Scenario == "print-failed") return false;
    if (Scenario != "blank") using (var g = Graphics.FromHdc(dc)) { g.FillRectangle(Brushes.Blue, 0, 0, 180, 100); }
    return true;
  }
  public static IntPtr SendMessage(IntPtr h, uint msg, IntPtr w, IntPtr l) {
    if ((int)h == 1 && msg == 0xF5) { Clicks++; if (Scenario != "stuck") Page="directory"; }
    return IntPtr.Zero;
  }
  public static bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l) { SendMessage(h, msg, w, l); return true; }
}
'@
function Add-Type {}
function Start-Process {
  $p = [pscustomobject]@{ Id = 73; HasExited = $false }
  $p | Add-Member ScriptMethod Kill { $this.HasExited = $true }
  $p | Add-Member ScriptMethod WaitForExit { return $this.HasExited }
  $global:launched = $p
  return $p
}
function Stop-Process { $global:launched.HasExited = $true }
function Start-Sleep {}
foreach ($case in 'german','french','direct','unknown','hidden-browse','stuck','print-failed','blank') {
  [WinUtils]::Scenario = $case
  [WinUtils]::Page = if ($case -in 'german','french','stuck') { 'scope' } elseif ($case -eq 'unknown') { 'unknown' } else { 'directory' }
  [WinUtils]::Caption = if ($case -eq 'french') { '&Suivant >' } else { '&Weiter >' }
  [WinUtils]::Clicks = 0
  $errorText = ''
  try { & $env:WHOMI_TEST_GUI_SCRIPT -Version 1.0.0 -InstallerPath $env:WHOMI_TEST_INSTALLER }
  catch { $errorText = $_.Exception.Message }
  $screenshot = Get-ChildItem -LiteralPath (Join-Path $PSScriptRoot 'release') -Recurse -Filter '*.png'
  Write-Output ('RESULT ' + (@{ name=$case; page=[WinUtils]::Page; clicks=[WinUtils]::Clicks; closed=$global:launched.HasExited; images=@($screenshot).Count; error=$errorText } | ConvertTo-Json -Compress))
  $screenshot | Remove-Item
}
`, 'utf8')
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File', probe], {
    env: { ...process.env, WHOMI_TEST_GUI_SCRIPT: script, WHOMI_TEST_INSTALLER: installer }, encoding: 'utf8', timeout: 45000,
  })
  assert.equal(result.status, 0, result.stderr || result.error?.message)
  const results = result.stdout.split(/\r?\n/).filter(line => line.startsWith('RESULT ')).map(line => JSON.parse(line.slice(7)))
  assert.equal(results.length, 8)
  for (const row of results) {
    const passed = ['german', 'french', 'direct'].includes(row.name)
    assert.equal(row.clicks, ['german', 'french', 'stuck'].includes(row.name) ? 1 : 0, JSON.stringify(row))
    assert.equal(row.closed, true, row.name)
    assert.equal(row.images, passed ? 1 : 0, row.name)
    if (passed) {
      assert.equal(row.error, '', row.name)
      assert.equal(row.page, 'directory', row.name)
    } else assert.match(row.error, /目录|截图/, row.name)
  }
})
