import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { build as viteBuild } from 'vite'
import { describe, expect, test } from 'vitest'

const execFileAsync = promisify(execFile)
const require = createRequire(import.meta.url)
const desktopRoot = path.resolve(import.meta.dirname, '..')

function buildMinimalAsar(content: string): Buffer {
  const fileContent = Buffer.from(content, 'utf8')
  const header = JSON.stringify({
    files: {
      'index.js': {
        size: fileContent.length,
        offset: '0',
      },
    },
  })
  const headerBuf = Buffer.from(header, 'utf8')
  const alignedHeaderLen = Math.ceil(headerBuf.length / 4) * 4
  const headerPickle = Buffer.alloc(8 + alignedHeaderLen)
  headerPickle.writeUInt32LE(4 + alignedHeaderLen, 0)
  headerPickle.writeUInt32LE(headerBuf.length, 4)
  headerBuf.copy(headerPickle, 8)

  const sizePickle = Buffer.alloc(8)
  sizePickle.writeUInt32LE(4, 0)
  sizePickle.writeUInt32LE(headerPickle.length, 4)

  return Buffer.concat([sizePickle, headerPickle, fileContent])
}

describe('updateRollback inside Electron ASAR runtime', () => {
  test(
    'cleans up, backs up, and restores bundles containing real .asar archives via original-fs',
    { timeout: 45_000 },
    async () => {
      const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-e2e-rollback-asar-'))
      try {
        const bundleDir = path.join(workDir, 'bundle')
        const userDataDir = path.join(workDir, 'electron-userdata')
        await fs.mkdir(bundleDir, { recursive: true })
        await fs.mkdir(userDataDir, { recursive: true })

        await viteBuild({
          configFile: false,
          logLevel: 'silent',
          resolve: {
            alias: {
              '@shared': path.resolve(desktopRoot, 'src/shared'),
            },
          },
          ssr: {
            noExternal: ['@opengit/core'],
            external: ['electron'],
          },
          build: {
            outDir: bundleDir,
            emptyOutDir: false,
            ssr: path.resolve(desktopRoot, 'src/main/updateRollback.ts'),
            rollupOptions: {
              external: ['electron', /^node:/],
              output: {
                format: 'es',
                entryFileNames: 'updateRollback.mjs',
              },
            },
          },
        })

        const bundledModulePath = path.join(bundleDir, 'updateRollback.mjs')
        const asarV1 = buildMinimalAsar('console.log("opengit-v0.1.6");\n')
        const asarV2 = buildMinimalAsar('console.log("opengit-v0.2.0");\n')
        const driverPath = path.join(workDir, 'driver.mjs')

        const driverSource = `
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import * as nodeFs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { app } from 'electron'
import {
  createUpdateRollbackManager,
  readRollbackManifest,
  UPDATE_ROLLBACK_DIR,
  writeRollbackManifest,
} from ${JSON.stringify(bundledModulePath)}

app.setPath('userData', ${JSON.stringify(userDataDir)})
if (app.dock?.hide) app.dock.hide()

const require = createRequire(import.meta.url)
const origFs = require('original-fs')

const workDir = ${JSON.stringify(workDir)}
const asarV1 = Buffer.from(${JSON.stringify(asarV1.toString('base64'))}, 'base64')
const asarV2 = Buffer.from(${JSON.stringify(asarV2.toString('base64'))}, 'base64')

const pidsToKill = new Set()
function spawnSleeper() {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
    stdio: 'ignore',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  })
  if (child.pid) pidsToKill.add(child.pid)
  return child
}
function killQuietly(pid) {
  if (!pid || pid <= 0) return
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // Already exited.
  }
}

async function waitUntil(predicate, label, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for: ' + label)
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

function makeSilentLogger(warnings) {
  return {
    debug: () => undefined,
    info: () => undefined,
    warn: (message, context) => warnings.push({ message, context }),
    error: () => undefined,
  }
}

async function run() {
  const oldProc = spawnSleeper()

  // 1. Setup macOS .app bundle with real app.asar, app.asar.unpacked, and framework symlinks.
  const macBundle = path.join(workDir, 'Applications', 'opengit.app')
  const macBin = path.join(macBundle, 'Contents', 'MacOS', 'opengit')
  const macResources = path.join(macBundle, 'Contents', 'Resources')
  const macUnpacked = path.join(macResources, 'app.asar.unpacked')
  const macFrameworkVer = path.join(macBundle, 'Contents', 'Frameworks', 'Foo.framework', 'Versions', 'A')
  origFs.mkdirSync(path.dirname(macBin), { recursive: true })
  origFs.mkdirSync(macUnpacked, { recursive: true })
  origFs.mkdirSync(macFrameworkVer, { recursive: true })
  origFs.writeFileSync(macBin, '#!/bin/sh\\necho 0.1.6\\n', 'utf8')
  origFs.chmodSync(macBin, 0o755)
  origFs.writeFileSync(path.join(macBundle, 'Contents', 'Info.plist'), '<plist>0.1.6</plist>', 'utf8')
  origFs.writeFileSync(path.join(macResources, 'app.asar'), asarV1)
  origFs.writeFileSync(path.join(macUnpacked, 'native.node'), 'native-v1', 'utf8')
  origFs.writeFileSync(path.join(macFrameworkVer, 'Foo'), 'framework-v1', 'utf8')
  origFs.symlinkSync('A', path.join(macBundle, 'Contents', 'Frameworks', 'Foo.framework', 'Versions', 'Current'))

  // Sanity check: Electron ASAR fs wrapper is active on node:fs, bypassed by original-fs, and process.noAsar is untouched.
  const sourceAsarPath = path.join(macResources, 'app.asar')
  assert.equal(Boolean(process.noAsar), false, 'process.noAsar should start false/undefined')
  assert.equal(nodeFs.lstatSync(sourceAsarPath).isDirectory(), true, 'Electron node:fs must treat .asar as virtual directory')
  assert.equal(origFs.lstatSync(sourceAsarPath).isFile(), true, 'original-fs must treat .asar as regular file')

  // 2. macOS lifecycle: prepareInstall -> confirmHealthyStartup -> consecutive prepareInstall -> handleInstallFailure.
  const macConfig = path.join(workDir, 'mac-config')
  const macWarnings = []
  const macManager = createUpdateRollbackManager({
    configDir: macConfig,
    platform: 'darwin',
    execPath: macBin,
    env: { ...process.env },
    oldPid: oldProc.pid,
    waitExitSec: 5,
    timeoutSec: 5,
    pollIntervalSec: 0.1,
    skipRelaunch: true,
    log: makeSilentLogger(macWarnings),
  })

  const ctx1 = await macManager.prepareInstall({ previousVersion: '0.1.6', targetVersion: '0.2.0' })
  if (ctx1.manifest.watchdogPid) pidsToKill.add(ctx1.manifest.watchdogPid)
  killQuietly(ctx1.manifest.watchdogPid)

  const backupAsar1 = path.join(ctx1.backupPath, 'Contents', 'Resources', 'app.asar')
  assert.equal(origFs.lstatSync(backupAsar1).isFile(), true)
  assert.equal(origFs.readFileSync(backupAsar1).equals(asarV1), true)

  await macManager.confirmHealthyStartup('0.2.0')
  assert.equal(origFs.existsSync(path.join(ctx1.rollbackDir, 'backup')), false, 'confirmHealthyStartup must delete backup/ containing app.asar')
  assert.equal(macWarnings.length, 0, 'confirmHealthyStartup must not log backup cleanup warnings')
  assert.equal(readRollbackManifest(macConfig)?.status, 'confirmed')

  // Consecutive update succeeds cleanly.
  origFs.writeFileSync(sourceAsarPath, asarV2)
  const ctx2 = await macManager.prepareInstall({ previousVersion: '0.2.0', targetVersion: '0.3.0' })
  if (ctx2.manifest.watchdogPid) pidsToKill.add(ctx2.manifest.watchdogPid)
  killQuietly(ctx2.manifest.watchdogPid)
  assert.equal(origFs.readFileSync(path.join(ctx2.backupPath, 'Contents', 'Resources', 'app.asar')).equals(asarV2), true)

  // Delete bundle and verify handleInstallFailure restores app.asar and removes rollbackDir.
  await origFs.promises.rm(macBundle, { recursive: true, force: true })
  assert.equal(origFs.existsSync(macBundle), false)
  const macFailure = await macManager.handleInstallFailure(ctx2, 'Squirrel.Mac error')
  assert.deepEqual(macFailure, { restored: true })
  assert.equal(origFs.lstatSync(sourceAsarPath).isFile(), true)
  assert.equal(origFs.readFileSync(sourceAsarPath).equals(asarV2), true)
  assert.equal(origFs.existsSync(ctx2.rollbackDir), false)

  // 3. macOS fallback copy (without /usr/bin/ditto) preserves app.asar as a file and symlinks verbatim.
  const fallbackConfig = path.join(workDir, 'mac-fallback-config')
  const fallbackManager = createUpdateRollbackManager({
    configDir: fallbackConfig,
    platform: 'darwin',
    execPath: macBin,
    env: { ...process.env },
    oldPid: oldProc.pid,
    waitExitSec: 5,
    timeoutSec: 5,
    pollIntervalSec: 0.1,
    skipRelaunch: true,
    fs: {
      existsSync: (target) => (String(target) === '/usr/bin/ditto' ? false : origFs.existsSync(target)),
      mkdirSync: (...args) => origFs.mkdirSync(...args),
      readFileSync: (...args) => origFs.readFileSync(...args),
      renameSync: (...args) => origFs.renameSync(...args),
      writeFileSync: (...args) => origFs.writeFileSync(...args),
      promises: origFs.promises,
    },
  })
  const ctxFallback = await fallbackManager.prepareInstall({ previousVersion: '0.2.0', targetVersion: '0.3.0' })
  if (ctxFallback.manifest.watchdogPid) pidsToKill.add(ctxFallback.manifest.watchdogPid)
  killQuietly(ctxFallback.manifest.watchdogPid)
  const fallbackAsar = path.join(ctxFallback.backupPath, 'Contents', 'Resources', 'app.asar')
  const fallbackLink = path.join(ctxFallback.backupPath, 'Contents', 'Frameworks', 'Foo.framework', 'Versions', 'Current')
  assert.equal(origFs.lstatSync(fallbackAsar).isFile(), true)
  assert.equal(origFs.readFileSync(fallbackAsar).equals(asarV2), true)
  assert.equal(origFs.lstatSync(fallbackLink).isSymbolicLink(), true)
  assert.equal(origFs.readlinkSync(fallbackLink), 'A')
  await origFs.promises.rm(ctxFallback.rollbackDir, { recursive: true, force: true })

  // 4. Pre-existing stranded backup recovery: reconcileOnStartup + prepareInstall.
  const strandedConfig = path.join(workDir, 'stranded-config')
  const strandedRollbackDir = path.join(strandedConfig, UPDATE_ROLLBACK_DIR)
  const strandedResources = path.join(strandedRollbackDir, 'backup', 'opengit.app', 'Contents', 'Resources')
  origFs.mkdirSync(strandedResources, { recursive: true })
  origFs.writeFileSync(path.join(strandedResources, 'app.asar'), asarV1)
  await writeRollbackManifest(strandedConfig, {
    version: 1,
    status: 'confirmed',
    kind: 'mac-app',
    previousVersion: '0.1.6',
    targetVersion: '0.2.0',
    installPath: macBundle,
    launchPath: macBundle,
    backupPath: path.join(strandedRollbackDir, 'backup', 'opengit.app'),
    startedAt: Date.now(),
    confirmedAt: Date.now(),
  })

  const strandedWarnings = []
  const strandedManager = createUpdateRollbackManager({
    configDir: strandedConfig,
    platform: 'darwin',
    execPath: macBin,
    env: { ...process.env },
    oldPid: oldProc.pid,
    waitExitSec: 5,
    timeoutSec: 5,
    pollIntervalSec: 0.1,
    skipRelaunch: true,
    log: makeSilentLogger(strandedWarnings),
  })
  assert.deepEqual(strandedManager.reconcileOnStartup('0.2.0'), { kind: 'none' })
  await waitUntil(() => !origFs.existsSync(strandedRollbackDir), 'reconcileOnStartup cleanup of stranded app.asar')
  assert.equal(strandedWarnings.length, 0)

  // Re-seed stranded backup and verify prepareInstall clears it directly.
  origFs.mkdirSync(strandedResources, { recursive: true })
  origFs.writeFileSync(path.join(strandedResources, 'app.asar'), asarV1)
  const ctxStranded = await strandedManager.prepareInstall({ previousVersion: '0.2.0', targetVersion: '0.3.0' })
  if (ctxStranded.manifest.watchdogPid) pidsToKill.add(ctxStranded.manifest.watchdogPid)
  killQuietly(ctxStranded.manifest.watchdogPid)
  assert.equal(origFs.existsSync(ctxStranded.backupPath), true)

  // 5. Windows NSIS backup & restore with real resources/app.asar inside Electron runtime.
  const winConfig = path.join(workDir, 'win-config')
  const winInstall = path.join(workDir, 'win-app')
  const winResources = path.join(winInstall, 'resources')
  const winUnpacked = path.join(winResources, 'app.asar.unpacked')
  origFs.mkdirSync(winUnpacked, { recursive: true })
  const winExe = path.join(winInstall, 'opengit.exe')
  const winAsar = path.join(winResources, 'app.asar')
  origFs.writeFileSync(winExe, 'win-exe-0.1.6', 'utf8')
  origFs.writeFileSync(winAsar, asarV1)
  origFs.writeFileSync(path.join(winUnpacked, 'native.node'), 'win-native', 'utf8')

  const winManager = createUpdateRollbackManager({
    configDir: winConfig,
    platform: 'win32',
    execPath: winExe,
    env: { ...process.env },
    oldPid: oldProc.pid,
    waitExitSec: 5,
    timeoutSec: 5,
    pollIntervalSec: 0.1,
    skipRelaunch: true,
  })
  const ctxWin = await winManager.prepareInstall({ previousVersion: '0.1.6', targetVersion: '0.2.0' })
  const winBackupAsar = path.join(ctxWin.backupPath, 'resources', 'app.asar')
  assert.equal(origFs.lstatSync(winBackupAsar).isFile(), true, 'Windows backup app.asar must be a regular file')
  assert.equal(origFs.readFileSync(winBackupAsar).equals(asarV1), true)

  origFs.rmSync(winExe)
  origFs.writeFileSync(winAsar, asarV2)
  const winFailure = await winManager.handleInstallFailure(ctxWin, 'NSIS failure')
  assert.deepEqual(winFailure, { restored: true })
  assert.equal(origFs.lstatSync(winAsar).isFile(), true, 'Restored Windows app.asar must be a regular file')
  assert.equal(origFs.readFileSync(winAsar).equals(asarV1), true)
  assert.equal(origFs.readFileSync(winExe, 'utf8'), 'win-exe-0.1.6')
  assert.equal(origFs.existsSync(ctxWin.rollbackDir), false)

  assert.equal(Boolean(process.noAsar), false, 'process.noAsar must remain untouched after all operations')
}

app.whenReady().then(async () => {
  let exitCode = 0
  try {
    await run()
    process.stdout.write('ELECTRON_ROLLBACK_E2E_OK\\n')
  } catch (error) {
    exitCode = 1
    process.stderr.write((error && error.stack) ? error.stack + '\\n' : String(error) + '\\n')
  } finally {
    for (const pid of pidsToKill) {
      killQuietly(pid)
    }
    app.exit(exitCode)
  }
})
`
        await fs.writeFile(driverPath, driverSource, 'utf8')

        const electronPath = require('electron') as string
        const env: Record<string, string | undefined> = { ...process.env }
        delete env.ELECTRON_RUN_AS_NODE

        const { stdout, stderr } = await execFileAsync(electronPath, [driverPath], {
          cwd: desktopRoot,
          env: env as NodeJS.ProcessEnv,
          encoding: 'utf8',
          timeout: 30_000,
        })
        expect(stdout, `Electron stderr:\n${stderr}`).toContain('ELECTRON_ROLLBACK_E2E_OK')
      } finally {
        await fs.rm(workDir, { recursive: true, force: true })
      }
    },
  )
})
