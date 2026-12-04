import { createHash } from 'node:crypto'
import { copyFile, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'

export async function promoteInstaller(builderOutput, releaseDir, version) {
  const installer = 'Whomi Setup ' + version + '.exe'
  const output = await mkdtemp(join(releaseDir, '.candidate-'))
  const destination = join(releaseDir, 'Whomi-' + version + '-' + basename(output).slice('.candidate-'.length))
  try {
    // Builder diagnostics may contain local paths. Promote only distribution files.
    for (const name of [installer, installer + '.blockmap']) {
      await copyFile(join(builderOutput, name), join(output, name))
    }
    const digest = createHash('sha256').update(await readFile(join(output, installer))).digest('hex')
    await writeFile(join(output, 'SHA256SUMS.txt'), digest + '  ' + installer + '\n')
    await rename(output, destination)
  } catch (error) {
    await rm(output, { recursive: true, force: true, maxRetries: 3 })
    throw error
  }
  return join(destination, installer)
}
