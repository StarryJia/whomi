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
