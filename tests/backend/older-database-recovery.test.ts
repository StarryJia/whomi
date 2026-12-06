import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { MessageBoxOptions, OpenDialogOptions } from 'electron'
import { finishFailedStartup } from '../../electron/main/older-database-recovery'
import { resolveStorageSelection, selectFreshStorageDirectory } from '../../electron/main/storage-location'
import { UnsupportedDatabaseVersion } from '../../electron/data/db/migrate'
import { BoundaryError } from '../../src/shared/boundary-error'

function fixture(fromVersion = 18, probeEnabled = false) {
  const calls: string[] = []
  const dialog = {
    showMessageBox: vi.fn(async (_options: MessageBoxOptions) => ({ response: 0 })),
    showOpenDialog: vi.fn(async (_options: OpenDialogOptions) => ({ canceled: false, filePaths: ['chosen'] })),
  }
  const selectDirectory = vi.fn(async (_directory: string) => {})
  const run = (error: Error = new UnsupportedDatabaseVersion({ fromVersion, toVersion: 19 }), allowFreshDirectoryRecovery = false) => finishFailedStartup(error, {
    probeEnabled, allowFreshDirectoryRecovery, dialog, selectDirectory, showFailure() { calls.push('existing failure') },
    async stopServices() { calls.push('stop') }, flushJournal() { calls.push('flush') },
    relaunch() { calls.push('relaunch') }, exit(code) { calls.push('exit ' + code) },
  })
  return { calls, dialog, selectDirectory, run }
}

describe('older database startup recovery', () => {
  it.each([
    { pending: true, probe: false, recover: true }, { pending: false, probe: false, recover: false },
    { pending: true, probe: true, recover: false },
  ])('handles a first database open failure with pending=$pending and probe=$probe', async ({ pending, probe, recover }) => {
    const { calls, dialog, run } = fixture(18, probe)
    await run(new BoundaryError('SERVICE_UNAVAILABLE'), pending)
    if (recover) {
      expect(dialog.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({
        message: '无法在所选目录创建资料库，请重新选择可写的空目录。', buttons: ['选择空目录重新开始', '退出'],
      }))
      expect(calls).toEqual(['stop', 'flush', 'relaunch', 'exit 0'])
    } else {
      expect(dialog.showMessageBox).not.toHaveBeenCalled()
      expect(calls).toEqual(['existing failure', 'stop', 'flush', 'exit 1'])
    }
  })

  it('returns to the initial prompt after cancelling the picker and exits on closing the prompt', async () => {
    const { calls, dialog, selectDirectory, run } = fixture()
    dialog.showMessageBox.mockResolvedValueOnce({ response: 0 }).mockResolvedValueOnce({ response: 1 })
    dialog.showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] })
    await run()
    const prompts = dialog.showMessageBox.mock.calls.map(([options]) => options)
    expect(prompts).toHaveLength(2)
    expect(prompts[0]).toMatchObject({ cancelId: 1, buttons: ['选择空目录重新开始', '退出'] })
    expect(prompts[1]).toEqual(prompts[0])
    expect(selectDirectory).not.toHaveBeenCalled()
    expect(calls).toEqual(['stop', 'flush', 'exit 1'])
  })

  it('retries a rejected directory and drains services and logs before relaunch', async () => {
    const { calls, dialog, selectDirectory, run } = fixture()
    dialog.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: ['invalid'] })
    selectDirectory.mockRejectedValueOnce(new BoundaryError('INVALID_STORAGE_PATH', '请选择空目录。'))
    await run()
    expect(dialog.showMessageBox.mock.calls[1][0]).toMatchObject({ type: 'error', message: '请选择空目录。', buttons: ['重新选择空目录', '退出'], cancelId: 1 })
    expect(dialog.showOpenDialog.mock.calls[0][0].properties).toEqual(['openDirectory', 'createDirectory'])
    expect(selectDirectory.mock.calls).toEqual([['invalid'], ['chosen']])
    expect(calls).toEqual(['stop', 'flush', 'relaunch', 'exit 0'])
  })

  it.each([[20, false, false], [20, false, true], [18, true, false], [18, true, true]] as const)(
    'retains ordinary failure handling for schema %i with probe %s and pending %s', async (version, probe, pending) => {
    const { calls, dialog, run } = fixture(version, probe)
    await run(undefined, pending)
    expect(dialog.showMessageBox).not.toHaveBeenCalled()
    expect(dialog.showOpenDialog).not.toHaveBeenCalled()
    expect(calls).toEqual(['existing failure', 'stop', 'flush', 'exit 1'])
  })

  it.each(['missing-directory', 'zero-byte-database'] as const)(
    'keeps fresh-directory recovery when a pending target fails during pointer resolution (%s)', async mode => {
    const root = await mkdtemp(join(tmpdir(), 'whomi-pending-fresh-recovery-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const userDataPath = join(root, 'user-data')
    const first = join(root, 'first-empty')
    const replacement = join(root, 'replacement-empty')
    await mkdir(userDataPath)
    await mkdir(first)
    await mkdir(replacement)
    await selectFreshStorageDirectory({ userDataPath, currentDirectory: userDataPath, targetDirectory: first })
    if (mode === 'missing-directory') await rm(first, { recursive: true, force: true })
    else await writeFile(join(first, 'whomi.db'), '')

    let startupDirectory = userDataPath
    let pendingFreshDirectory = false
    const failure = await resolveStorageSelection(userDataPath, undefined, undefined, path => {
      startupDirectory = path
      pendingFreshDirectory = true
    }).then(() => null, error => error as Error)
    expect(failure).toMatchObject({ code: 'STORAGE_UNAVAILABLE' })
    expect(pendingFreshDirectory).toBe(true)

    const calls: string[] = []
    await finishFailedStartup(failure, {
      probeEnabled: false, allowFreshDirectoryRecovery: pendingFreshDirectory,
      dialog: {
        showMessageBox: vi.fn(async () => ({ response: 0 })),
        showOpenDialog: vi.fn(async () => ({ canceled: false, filePaths: [replacement] })),
      },
      selectDirectory: targetDirectory => selectFreshStorageDirectory({ userDataPath, currentDirectory: startupDirectory, targetDirectory }),
      showFailure() { calls.push('existing failure') },
      async stopServices() { calls.push('stop') }, flushJournal() { calls.push('flush') },
      relaunch() { calls.push('relaunch') }, exit(code) { calls.push('exit ' + code) },
    })
    expect(calls).toEqual(['stop', 'flush', 'relaunch', 'exit 0'])
    await expect(resolveStorageSelection(userDataPath)).resolves.toEqual({ path: replacement, needsDatabaseConfirmation: true })
  })
})
