import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { glob, rename } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, relative, sep } from 'node:path'

// NSIS supplies this unsigned helper separately from Electron's distribution.
export const elevateSha256 = '9b1fbf0c11c520ae714af8aa9af12cfd48503eedecd7398d8992ee94d1b4dc37'

async function fileDigest(file) {
  const digest = createHash('sha256')
  for await (const chunk of createReadStream(file)) digest.update(chunk)
  return digest.digest('hex')
}

async function referenceExecutable(require, windows, dist, resources) {
  const { computeData } = require('app-builder-lib/out/asar/integrity')
  const { addWinAsarIntegrity } = require('app-builder-lib/out/electron/electronWin')
  const { Arch } = require('electron-builder')
  const name = windows.appInfo.productFilename
  const executable = join(dist, name + '.exe')
  await rename(join(dist, 'electron.exe'), executable)
  const integrity = await computeData({ resourcesPath: resources, resourcesRelativePath: 'resources', resourcesDestinationPath: resources })
  await addWinAsarIntegrity(executable, integrity)
  await windows.signAndEditResources(executable, Arch.x64, dist, name, windows.platformSpecificBuildOptions.requestedExecutionLevel)
}

export async function runtimeFileDigests(dist) {
  const files = new Map([['resources/elevate.exe', elevateSha256]])
  for await (const file of glob('**/*', { cwd: dist, withFileTypes: true })) {
    if (!file.isFile()) continue
    const path = join(file.parentPath, file.name)
    const name = relative(dist, path).split(sep).join('/')
    // electron-builder removes the sample app and version marker and renames Electron's license.
    if (name === 'version' || name === 'resources/default_app.asar') continue
    files.set(name === 'LICENSE' ? 'LICENSE.electron.txt' : name, await fileDigest(path))
  }
  return files
}

export async function trustedRuntimeFiles(root, output, auditDirectory, packager) {
  const require = createRequire(join(root, 'package.json'))
  const electron = createRequire(require.resolve('electron/package.json'))
  const { version } = electron('./package.json')
  const checksums = electron('./checksums.json')
  const { downloadArtifact } = electron('@electron/get')
  const archive = await downloadArtifact({
    artifactName: 'electron', version, platform: 'win32', arch: 'x64', checksums,
    cacheRoot: process.env.electron_config_cache, tempDirectory: auditDirectory,
  })
  // A mirror can override the requested version. Bind the returned bytes to the project's exact target.
  if (await fileDigest(archive) !== checksums[`electron-v${version}-win32-x64.zip`]) {
    throw Error('请安装锁定版本的 Windows x64 Electron 后重试。')
  }
  const dist = join(auditDirectory, 'electron-reference')
  const { extractArchive } = require('app-builder-lib/out/util/electronGet')
  await extractArchive(archive, dist)

  const { Packager } = require('electron-builder')
  const { WinPackager } = require('app-builder-lib/out/winPackager')
  const info = packager?.info ?? new Packager({ projectDir: root })
  try {
    if (!packager) await info.validateConfig()
    await referenceExecutable(require, packager ?? new WinPackager(info), dist, join(output, 'resources'))
    return await runtimeFileDigests(dist)
  } finally {
    if (!packager) await info.tempDirManager.cleanup()
  }
}
