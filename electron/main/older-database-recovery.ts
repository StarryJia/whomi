import type { MessageBoxOptions, OpenDialogOptions } from 'electron'
import { BoundaryError } from '../../src/shared/boundary-error'
import { olderDatabaseAction } from '../../src/shared/failure-presentation'
import { observedFailure } from '../../src/shared/failure-evidence'

type RecoveryDialogs = {
  showMessageBox(options: MessageBoxOptions): Promise<{ response: number }>
  showOpenDialog(options: OpenDialogOptions): Promise<{ canceled: boolean; filePaths: string[] }>
}

async function chooseFreshDirectory(dialog: RecoveryDialogs, select: (directory: string) => Promise<void>, action: string) {
  let failure: string | undefined
  for (;;) {
    const { response } = await dialog.showMessageBox({ type: failure ? 'error' : 'warning', title: 'Whomi 无法启动',
      message: failure ?? action, buttons: [failure ? '重新选择空目录' : '选择空目录重新开始', '退出'], defaultId: 0, cancelId: 1 })
    if (response !== 0) return false
    const { canceled, filePaths } = await dialog.showOpenDialog({ title: '选择空目录', properties: ['openDirectory', 'createDirectory'] })
    failure = undefined
    if (canceled || !filePaths[0]) continue
    try {
      await select(filePaths[0])
      return true
    } catch (error) {
      failure = error instanceof BoundaryError ? error.action : '无法使用此目录，请重新选择空目录。'
    }
  }
}

export async function finishFailedStartup(error: unknown, options: {
  probeEnabled: boolean
  allowFreshDirectoryRecovery: boolean
  dialog: RecoveryDialogs
  selectDirectory(directory: string): Promise<void>
  showFailure(): void
  stopServices(): Promise<void>
  flushJournal(): void
  relaunch(): void
  exit(code: number): void
}) {
  let restart = false
  try {
    const unsupported = error instanceof BoundaryError && error.code === 'DB_VERSION_UNSUPPORTED'
    const olderDatabase = unsupported && observedFailure(error)?.err.databaseVersionDirection === 'older'
    if (!options.probeEnabled && (olderDatabase || (!unsupported && options.allowFreshDirectoryRecovery))) {
      const action = olderDatabase ? olderDatabaseAction : '无法在所选目录创建资料库，请重新选择可写的空目录。'
      restart = await chooseFreshDirectory(options.dialog, options.selectDirectory, action)
    } else options.showFailure()
  } finally {
    await options.stopServices()
    options.flushJournal()
    if (restart) options.relaunch()
    options.exit(restart ? 0 : 1)
  }
}
