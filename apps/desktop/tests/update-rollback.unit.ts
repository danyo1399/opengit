import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import * as nodeFs from 'node:fs'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getVersion: () => '0.1.6',
    getPath: () => '',
  },
}))

import {
  buildPosixWatchdogScript,
  buildWindowsWatchdogScript,
  createUpdateRollbackManager,
  hasPendingUpdateRollback,
  readRollbackManifest,
  resolveInstallTarget,
  sanitizeWatchdogEnv,
  triggerStartupRollback,
  UPDATE_ROLLBACK_DIR,
  UPDATE_ROLLBACK_MANIFEST_FILE,
  writeRollbackManifest,
  type RollbackFs,
  type UpdateRollbackManifest,
} from '../src/main/updateRollback'

const tempDirs: string[] = []
const spawnedChildren: ChildProcess[] = []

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

function createDeferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'opengit-rollback-test-'))
  tempDirs.push(dir)
  return dir
}

function spawnSleeper(seconds = 30): ChildProcess {
  const child = spawn(process.execPath, ['-e', `setTimeout(() => {}, ${seconds * 1000})`], {
    stdio: 'ignore',
  })
  spawnedChildren.push(child)
  return child
}

function killQuietly(pid: number | undefined): void {
  if (!pid || pid <= 0) return
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // Already exited.
  }
}

afterEach(() => {
  while (spawnedChildren.length > 0) {
    const child = spawnedChildren.pop()!
    killQuietly(child.pid)
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('resolveInstallTarget', () => {
  it('resolves macOS .app bundles and rejects non-bundle executables', () => {
    expect(
      resolveInstallTarget({
        platform: 'darwin',
        execPath: '/Applications/opengit.app/Contents/MacOS/opengit',
        env: {},
      }),
    ).toEqual({
      kind: 'mac-app',
      installPath: '/Applications/opengit.app',
      launchPath: '/Applications/opengit.app',
    })

    expect(
      resolveInstallTarget({
        platform: 'darwin',
        execPath: '/usr/local/bin/opengit',
        env: {},
      }),
    ).toBeNull()
  })

  it('resolves Linux APPIMAGE paths and rejects invalid values', () => {
    expect(
      resolveInstallTarget({
        platform: 'linux',
        execPath: '/tmp/.mount_opengit/opengit',
        env: { APPIMAGE: '/home/user/Applications/opengit-0.1.6.AppImage' },
      }),
    ).toEqual({
      kind: 'appimage',
      installPath: '/home/user/Applications/opengit-0.1.6.AppImage',
      launchPath: '/home/user/Applications/opengit-0.1.6.AppImage',
    })

    expect(resolveInstallTarget({ platform: 'linux', execPath: '/opt/opengit/opengit', env: {} })).toBeNull()
    expect(
      resolveInstallTarget({ platform: 'linux', execPath: '/opt/opengit/opengit', env: { APPIMAGE: 'relative.AppImage' } }),
    ).toBeNull()
    expect(
      resolveInstallTarget({ platform: 'linux', execPath: '/opt/opengit/opengit', env: { APPIMAGE: '/tmp/bad\0.AppImage' } }),
    ).toBeNull()
  })

  it('resolves Windows NSIS installation directory from execPath', () => {
    expect(
      resolveInstallTarget({
        platform: 'win32',
        execPath: 'C:\\Users\\ada\\AppData\\Local\\Programs\\opengit\\opengit.exe',
        env: {},
      }),
    ).toEqual({
      kind: 'win-nsis',
      installPath: 'C:\\Users\\ada\\AppData\\Local\\Programs\\opengit',
      launchPath: 'C:\\Users\\ada\\AppData\\Local\\Programs\\opengit\\opengit.exe',
    })
  })
})

describe('rollback manifest persistence', () => {
  it('handles missing/corrupt files, atomic writes, and pending rollback detection', async () => {
    const dir = makeTempDir()
    expect(readRollbackManifest(dir)).toBeNull()

    writeFileSync(join(dir, UPDATE_ROLLBACK_MANIFEST_FILE), '{not-valid-json', 'utf8')
    expect(readRollbackManifest(dir)).toBeNull()

    writeFileSync(join(dir, UPDATE_ROLLBACK_MANIFEST_FILE), JSON.stringify({ version: 1, status: 'bogus' }), 'utf8')
    expect(readRollbackManifest(dir)).toBeNull()

    const backupPath = join(dir, 'backup-app')
    writeFileSync(backupPath, 'backup', 'utf8')

    const manifest: UpdateRollbackManifest = {
      version: 1,
      status: 'pending',
      kind: 'appimage',
      previousVersion: '0.1.6',
      targetVersion: '0.2.0',
      installPath: join(dir, 'opengit.AppImage'),
      launchPath: join(dir, 'opengit.AppImage'),
      backupPath,
      startedAt: 123456,
    }
    await writeRollbackManifest(dir, manifest)
    expect(readRollbackManifest(dir)).toEqual(manifest)

    expect(hasPendingUpdateRollback(dir, '0.1.6')).toBe(false)
    expect(hasPendingUpdateRollback(dir, '0.2.0')).toBe(true)

    rmSync(backupPath)
    expect(hasPendingUpdateRollback(dir, '0.2.0')).toBe(false)
  })
})

describe('createUpdateRollbackManager in-process install backup and restore', () => {
  it('backs up Linux AppImage, deletes renamed new AppImage, and restores original on install failure', async () => {
    const dir = makeTempDir()
    const configDir = join(dir, 'config')
    const installDir = join(dir, 'apps')
    mkdirSync(installDir, { recursive: true })
    const oldAppImage = join(installDir, 'opengit-0.1.6.AppImage')
    const newAppImage = join(installDir, 'opengit-0.2.0.AppImage')
    writeFileSync(oldAppImage, '#!/bin/sh\necho 0.1.6\n', 'utf8')
    chmodSync(oldAppImage, 0o755)

    const sleeper = spawnSleeper(30)
    const manager = createUpdateRollbackManager({
      configDir,
      platform: 'linux',
      execPath: '/tmp/.mount_opengit/opengit',
      env: { ...process.env, APPIMAGE: oldAppImage },
      oldPid: sleeper.pid,
      waitExitSec: 5,
      timeoutSec: 5,
      pollIntervalSec: 0.1,
      skipRelaunch: true,
    })

    const ctx = await manager.prepareInstall({ previousVersion: '0.1.6', targetVersion: '0.2.0' })
    killQuietly(ctx.manifest.watchdogPid)

    // Simulate AppImageUpdater unlinking old file, moving new version, and failing afterward.
    rmSync(oldAppImage)
    writeFileSync(newAppImage, 'broken 0.2.0 binary', 'utf8')
    manager.noteUpdatedInstallPath(ctx, newAppImage)

    const outcome = await manager.handleInstallFailure(ctx, 'spawn EACCES')
    expect(outcome).toEqual({ restored: true })
    expect(existsSync(newAppImage)).toBe(false)
    expect(readFileSync(oldAppImage, 'utf8')).toBe('#!/bin/sh\necho 0.1.6\n')
    expect(statSync(oldAppImage).mode & 0o111).not.toBe(0)
    expect(existsSync(ctx.rollbackDir)).toBe(false)

    const saved = readRollbackManifest(configDir)
    expect(saved).toMatchObject({
      status: 'rolled-back',
      previousVersion: '0.1.6',
      failedVersion: '0.2.0',
      reason: 'spawn EACCES',
      notified: true,
    })
  })

  it('backs up and restores macOS .app bundle when deleted or damaged before quit', async () => {
    const dir = makeTempDir()
    const configDir = join(dir, 'config')
    const bundlePath = join(dir, 'Applications', 'opengit.app')
    const macosDir = join(bundlePath, 'Contents', 'MacOS')
    mkdirSync(macosDir, { recursive: true })
    const binPath = join(macosDir, 'opengit')
    const plistPath = join(bundlePath, 'Contents', 'Info.plist')
    writeFileSync(binPath, '#!/bin/sh\necho mac-0.1.6\n', 'utf8')
    chmodSync(binPath, 0o755)
    writeFileSync(plistPath, '<plist>0.1.6</plist>', 'utf8')

    const sleeper = spawnSleeper(30)
    const manager = createUpdateRollbackManager({
      configDir,
      platform: 'darwin',
      execPath: binPath,
      env: { ...process.env },
      oldPid: sleeper.pid,
      waitExitSec: 5,
      timeoutSec: 5,
      pollIntervalSec: 0.1,
      skipRelaunch: true,
    })

    const ctx = await manager.prepareInstall({ previousVersion: '0.1.6', targetVersion: '0.2.0' })
    killQuietly(ctx.manifest.watchdogPid)

    rmSync(bundlePath, { recursive: true, force: true })
    expect(existsSync(bundlePath)).toBe(false)

    const outcome = await manager.handleInstallFailure(ctx, 'Squirrel.Mac signature error')
    expect(outcome).toEqual({ restored: true })
    expect(readFileSync(plistPath, 'utf8')).toBe('<plist>0.1.6</plist>')
    expect(readFileSync(binPath, 'utf8')).toBe('#!/bin/sh\necho mac-0.1.6\n')
  })

  it('reconciles a stalled pending update as rolled-back when currentVersion still equals previousVersion', async () => {
    const dir = makeTempDir()
    const configDir = join(dir, 'config')
    const appFile = join(dir, 'opengit.AppImage')
    writeFileSync(appFile, 'v0.1.6', 'utf8')
    chmodSync(appFile, 0o755)

    const sleeper = spawnSleeper(30)
    const manager = createUpdateRollbackManager({
      configDir,
      platform: 'linux',
      execPath: '/tmp/.mount_opengit/opengit',
      env: { ...process.env, APPIMAGE: appFile },
      oldPid: sleeper.pid,
      waitExitSec: 5,
      timeoutSec: 5,
      pollIntervalSec: 0.1,
      skipRelaunch: true,
    })

    const ctx = await manager.prepareInstall({ previousVersion: '0.1.6', targetVersion: '0.2.0' })
    killQuietly(ctx.manifest.watchdogPid)

    const reconciled = manager.reconcileOnStartup('0.1.6')
    expect(reconciled).toMatchObject({
      kind: 'rolled-back',
      previousVersion: '0.1.6',
      failedVersion: '0.2.0',
      notify: true,
    })
    expect(readRollbackManifest(configDir)).toMatchObject({
      status: 'rolled-back',
      failedVersion: '0.2.0',
      notified: true,
    })
  })
})

describe.skipIf(process.platform === 'win32')('POSIX watchdog end-to-end execution', () => {
  it('exits cleanly when health.json confirms healthy startup of the new version', async () => {
    const dir = makeTempDir()
    const configDir = join(dir, 'config')
    const appFile = join(dir, 'opengit.AppImage')
    writeFileSync(appFile, 'v0.1.6', 'utf8')
    chmodSync(appFile, 0o755)

    const oldProc = spawnSleeper(30)
    const manager = createUpdateRollbackManager({
      configDir,
      platform: 'linux',
      execPath: '/tmp/.mount_opengit/opengit',
      env: { ...process.env, APPIMAGE: appFile },
      oldPid: oldProc.pid,
      waitExitSec: 5,
      timeoutSec: 2,
      pollIntervalSec: 0.1,
      skipRelaunch: true,
    })

    const ctx = await manager.prepareInstall({ previousVersion: '0.1.6', targetVersion: '0.2.0' })
    const watchdogPid = ctx.manifest.watchdogPid!

    // Old version quits and new version overwrites installPath, then confirms startup.
    killQuietly(oldProc.pid)
    writeFileSync(appFile, 'v0.2.0-healthy', 'utf8')
    await manager.confirmHealthyStartup('0.2.0')

    await vi.waitFor(() => {
      let alive = true
      try {
        process.kill(watchdogPid, 0)
      } catch {
        alive = false
      }
      expect(alive).toBe(false)
    }, { timeout: 5000 })

    expect(readFileSync(appFile, 'utf8')).toBe('v0.2.0-healthy')
    expect(readRollbackManifest(configDir)?.status).toBe('confirmed')
    expect(existsSync(ctx.backupPath)).toBe(false)
  })

  it('exits cleanly when cancel marker is written before old process exits', async () => {
    const dir = makeTempDir()
    const configDir = join(dir, 'config')
    const appFile = join(dir, 'opengit.AppImage')
    writeFileSync(appFile, 'v0.1.6', 'utf8')
    chmodSync(appFile, 0o755)

    const oldProc = spawnSleeper(30)
    const manager = createUpdateRollbackManager({
      configDir,
      platform: 'linux',
      execPath: '/tmp/.mount_opengit/opengit',
      env: { ...process.env, APPIMAGE: appFile },
      oldPid: oldProc.pid,
      waitExitSec: 5,
      timeoutSec: 2,
      pollIntervalSec: 0.1,
      skipRelaunch: true,
    })

    const ctx = await manager.prepareInstall({ previousVersion: '0.1.6', targetVersion: '0.2.0' })
    const watchdogPid = ctx.manifest.watchdogPid!
    writeFileSync(ctx.cancelPath, '1\n', 'utf8')

    await vi.waitFor(() => {
      let alive = true
      try {
        process.kill(watchdogPid, 0)
      } catch {
        alive = false
      }
      expect(alive).toBe(false)
    }, { timeout: 5000 })

    expect(readFileSync(appFile, 'utf8')).toBe('v0.1.6')
  })

  it('restores v0.1.6, writes rolled-back manifest, and relaunches without leaking OPENGIT_RB_* on startup timeout', async () => {
    const dir = makeTempDir()
    const configDir = join(dir, 'config')
    const markerFile = join(dir, 'relaunch-marker.txt')
    const appFile = join(dir, 'opengit.AppImage')
    writeFileSync(
      appFile,
      [
        '#!/bin/sh',
        `printf "version=0.1.6;rb=%s;appimage=%s\\n" "\${OPENGIT_RB_KIND:-clean}" "\${APPIMAGE:-clean}" > "${markerFile}"`,
        '',
      ].join('\n'),
      'utf8',
    )
    chmodSync(appFile, 0o755)

    const oldProc = spawnSleeper(30)
    const manager = createUpdateRollbackManager({
      configDir,
      platform: 'linux',
      execPath: '/tmp/.mount_opengit/opengit',
      env: { ...process.env, APPIMAGE: appFile, APPDIR: '/tmp/.mount_stale' },
      oldPid: oldProc.pid,
      waitExitSec: 5,
      timeoutSec: 0.5,
      pollIntervalSec: 0.1,
      skipRelaunch: false,
    })

    await manager.prepareInstall({ previousVersion: '0.1.6', targetVersion: '0.2.0' })

    // Simulate old process exiting and broken v0.2.0 replacing appFile without confirming health.
    killQuietly(oldProc.pid)
    writeFileSync(appFile, '#!/bin/sh\nexit 1\n', 'utf8')

    await vi.waitFor(() => expect(existsSync(markerFile)).toBe(true), { timeout: 8000 })
    await vi.waitFor(() => expect(readRollbackManifest(configDir)?.status).toBe('rolled-back'), { timeout: 5000 })

    expect(readFileSync(markerFile, 'utf8').trim()).toBe('version=0.1.6;rb=clean;appimage=clean')
    expect(readFileSync(appFile, 'utf8')).toContain('version=0.1.6')
    const manifest = readRollbackManifest(configDir)
    expect(manifest).toMatchObject({
      status: 'rolled-back',
      previousVersion: '0.1.6',
      failedVersion: '0.2.0',
      notified: false,
    })

    // Reconciliation on the restored v0.1.6 startup notifies once and cleans up rollback directory.
    const firstBoot = manager.reconcileOnStartup('0.1.6')
    expect(firstBoot).toMatchObject({
      kind: 'rolled-back',
      previousVersion: '0.1.6',
      failedVersion: '0.2.0',
      notify: true,
    })

    const secondBoot = manager.reconcileOnStartup('0.1.6')
    expect(secondBoot).toEqual({ kind: 'suppressed', failedVersion: '0.2.0' })
  })

  it('executes immediate rollback when triggerStartupRollback fires during broken v0.2.0 boot', async () => {
    const dir = makeTempDir()
    const configDir = join(dir, 'config')
    const markerFile = join(dir, 'relaunch-immediate.txt')
    const oldAppImage = join(dir, 'opengit-0.1.6.AppImage')
    const newAppImage = join(dir, 'opengit-0.2.0.AppImage')
    writeFileSync(oldAppImage, `#!/bin/sh\ntouch "${markerFile}"\n`, 'utf8')
    chmodSync(oldAppImage, 0o755)

    const oldProc = spawnSleeper(30)
    const manager = createUpdateRollbackManager({
      configDir,
      platform: 'linux',
      execPath: '/tmp/.mount_opengit/opengit',
      env: { ...process.env, APPIMAGE: oldAppImage },
      oldPid: oldProc.pid,
      waitExitSec: 5,
      timeoutSec: 30,
      pollIntervalSec: 0.1,
      skipRelaunch: false,
    })

    const ctx = await manager.prepareInstall({ previousVersion: '0.1.6', targetVersion: '0.2.0' })
    rmSync(oldAppImage)
    writeFileSync(newAppImage, '#!/bin/sh\nexit 1\n', 'utf8')
    manager.noteUpdatedInstallPath(ctx, newAppImage)
    killQuietly(oldProc.pid)

    // New version boots and hits fatal JS startup crash (pass spawnImmediate: false because watchdog is alive).
    const crashingNewProc = spawnSleeper(30)
    const triggered = triggerStartupRollback(configDir, '0.2.0', new Error('Cannot find module broken-chunk'), {
      spawnImmediate: false,
      triggerPid: crashingNewProc.pid,
    })
    expect(triggered).toBe(true)
    killQuietly(crashingNewProc.pid)

    await vi.waitFor(() => expect(existsSync(markerFile)).toBe(true), { timeout: 8000 })
    await vi.waitFor(() => expect(readRollbackManifest(configDir)?.status).toBe('rolled-back'), { timeout: 5000 })

    expect(existsSync(newAppImage)).toBe(false)
    expect(existsSync(oldAppImage)).toBe(true)
    expect(readRollbackManifest(configDir)).toMatchObject({
      status: 'rolled-back',
      previousVersion: '0.1.6',
      failedVersion: '0.2.0',
      reason: 'Cannot find module broken-chunk',
      notified: false,
    })
  })

  it('spawns immediate-rollback watchdog from triggerStartupRollback when original watchdog is no longer running', async () => {
    const dir = makeTempDir()
    const configDir = join(dir, 'config')
    const markerFile = join(dir, 'relaunch-respawn.txt')
    const appFile = join(dir, 'opengit.AppImage')
    writeFileSync(appFile, `#!/bin/sh\ntouch "${markerFile}"\n`, 'utf8')
    chmodSync(appFile, 0o755)

    const oldProc = spawnSleeper(30)
    const manager = createUpdateRollbackManager({
      configDir,
      platform: 'linux',
      execPath: '/tmp/.mount_opengit/opengit',
      env: { ...process.env, APPIMAGE: appFile },
      oldPid: oldProc.pid,
      waitExitSec: 5,
      timeoutSec: 30,
      pollIntervalSec: 0.1,
      skipRelaunch: false,
    })

    const ctx = await manager.prepareInstall({ previousVersion: '0.1.6', targetVersion: '0.2.0' })
    const watchdogPid = ctx.manifest.watchdogPid!
    killQuietly(watchdogPid)
    await vi.waitFor(() => {
      let alive = true
      try {
        process.kill(watchdogPid, 0)
      } catch {
        alive = false
      }
      expect(alive).toBe(false)
    })
    killQuietly(oldProc.pid)
    writeFileSync(appFile, 'corrupted-0.2.0', 'utf8')

    const crashingNewProc = spawnSleeper(30)
    const crashingPid = crashingNewProc.pid
    killQuietly(crashingPid)
    await new Promise<void>((resolve) => crashingNewProc.once('exit', () => resolve()))
    const triggered = triggerStartupRollback(configDir, '0.2.0', 'Fatal boot crash after reboot', {
      platform: 'linux',
      env: process.env,
      triggerPid: crashingPid,
    })
    expect(triggered).toBe(true)

    await vi.waitFor(() => expect(existsSync(markerFile)).toBe(true), { timeout: 8000 })
    await vi.waitFor(() => expect(readRollbackManifest(configDir)?.status).toBe('rolled-back'), { timeout: 5000 })
    expect(readFileSync(appFile, 'utf8')).toContain(markerFile)
    expect(readRollbackManifest(configDir)?.reason).toBe('Fatal boot crash after reboot')
  })

  it('aborts watchdog safely without overwriting installPath if oldPid never exits', async () => {
    const dir = makeTempDir()
    const configDir = join(dir, 'config')
    const appFile = join(dir, 'opengit.AppImage')
    writeFileSync(appFile, 'v0.1.6-original', 'utf8')
    chmodSync(appFile, 0o755)

    const stillRunning = spawnSleeper(30)
    const manager = createUpdateRollbackManager({
      configDir,
      platform: 'linux',
      execPath: '/tmp/.mount_opengit/opengit',
      env: { ...process.env, APPIMAGE: appFile },
      oldPid: stillRunning.pid,
      waitExitSec: 0.3,
      timeoutSec: 0.3,
      pollIntervalSec: 0.1,
      skipRelaunch: true,
    })

    const ctx = await manager.prepareInstall({ previousVersion: '0.1.6', targetVersion: '0.2.0' })
    const watchdogPid = ctx.manifest.watchdogPid!

    // Overwrite appFile while oldPid stays alive — watchdog must NOT clobber a still-running app.
    writeFileSync(appFile, 'sentinel-content', 'utf8')

    await vi.waitFor(() => {
      let alive = true
      try {
        process.kill(watchdogPid, 0)
      } catch {
        alive = false
      }
      expect(alive).toBe(false)
    }, { timeout: 5000 })

    expect(readFileSync(appFile, 'utf8')).toBe('sentinel-content')
    expect(readRollbackManifest(configDir)?.status).toBe('pending')
    expect(existsSync(join(configDir, UPDATE_ROLLBACK_DIR))).toBe(true)
  })
})

describe('watchdog script generation and env sanitization', () => {
  it('sanitizes FUSE/Electron/rollback env vars', () => {
    const clean = sanitizeWatchdogEnv({
      PATH: '/usr/bin',
      APPIMAGE: '/tmp/app.AppImage',
      APPDIR: '/tmp/.mount',
      ARGV0: 'opengit',
      OWD: '/home/user',
      ELECTRON_RUN_AS_NODE: '1',
      OPENGIT_RB_KIND: 'appimage',
    })
    expect(clean.PATH).toBe('/usr/bin')
    expect(clean.APPIMAGE).toBeUndefined()
    expect(clean.APPDIR).toBeUndefined()
    expect(clean.ARGV0).toBeUndefined()
    expect(clean.OWD).toBeUndefined()
    expect(clean.ELECTRON_RUN_AS_NODE).toBeUndefined()
    expect(clean.OPENGIT_RB_KIND).toBeUndefined()
  })

  it('generates Windows PowerShell watchdog script with required restore, manifest, and env cleanup steps', () => {
    const script = buildWindowsWatchdogScript()
    expect(script).toContain('OPENGIT_RB_CANCEL')
    expect(script).toContain('OPENGIT_RB_HEALTH')
    expect(script).toContain('OPENGIT_RB_TRIGGER')
    expect(script).toContain('OPENGIT_RB_TRIGGER_PID_FILE')
    expect(script).toContain('robocopy')
    expect(script).toContain('Copy-Item')
    expect(script).toContain('Write-ManifestAtomic')
    expect(script).toContain('Env:OPENGIT_RB_*')
    expect(script).toContain('Start-Process -FilePath $launchPath')

    // Must remain compatible with Windows PowerShell 5.1 (no PS 7-only operators).
    expect(script).not.toContain('??')
    expect(script).not.toContain('??=')
    expect(script).not.toContain('&&')
    expect(script).not.toContain('||')
    expect(script).not.toMatch(/\?\./)
    expect(script).not.toMatch(/\?\[/)
    expect(script).not.toMatch(/\s\?\s[^\r\n]*\s:\s/)

    expect(script).toContain('[string]::IsNullOrWhiteSpace($env:OPENGIT_RB_OLD_PID)')
    expect(script).toContain('[string]::IsNullOrWhiteSpace($env:OPENGIT_RB_WAIT_EXIT_SEC)')
    expect(script).toContain('[string]::IsNullOrWhiteSpace($env:OPENGIT_RB_TIMEOUT_SEC)')
    expect(script).toContain('[string]::IsNullOrWhiteSpace($env:OPENGIT_RB_POLL_INTERVAL)')
    expect(script).toContain('Add-Content -LiteralPath $logFile')
    expect(script).toContain('Test-Path -LiteralPath')
    expect(script).toContain('WildcardPattern]::Escape($backupPath)')
    expect(/^[\x00-\x7F]*$/.test(script)).toBe(true)

    const posix = buildPosixWatchdogScript()
    expect(posix).toContain('OPENGIT_RB_CANCEL')
    expect(posix).toContain('OPENGIT_RB_HEALTH')
    expect(posix).toContain('OPENGIT_RB_TRIGGER')
    expect(posix).toContain('/usr/bin/ditto')
    expect(posix).toContain('unset_rb_env')
  })
})

describe.runIf(process.platform === 'win32')('Windows PowerShell 5.1 watchdog script parsing and execution', () => {
  function runPowerShell(args: string[], env: NodeJS.ProcessEnv) {
    return spawnSync('powershell.exe', args, {
      env,
      encoding: 'utf8',
      timeout: 20_000,
    })
  }

  async function spawnExitedPid(): Promise<number> {
    const child = spawnSleeper(30)
    const pid = child.pid!
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
    killQuietly(pid)
    await exited
    return pid
  }

  it('parses watchdog.ps1 with zero errors via Windows PowerShell Parser::ParseFile', () => {
    const dir = makeTempDir()
    const scriptPath = join(dir, 'watchdog.ps1')
    writeFileSync(scriptPath, buildWindowsWatchdogScript(), 'utf8')

    const parseCommand = [
      '$tokens = $null; $errors = $null;',
      '[void][System.Management.Automation.Language.Parser]::ParseFile($env:WATCHDOG_SCRIPT_PATH, [ref]$tokens, [ref]$errors);',
      'if ($errors.Count -gt 0) { $errors | ForEach-Object { [Console]::Error.WriteLine($_.Message) }; exit 1 };',
      'Write-Output "PARSE_OK"',
    ].join(' ')

    const result = runPowerShell(
      ['-NoProfile', '-NonInteractive', '-Command', parseCommand],
      { ...sanitizeWatchdogEnv(process.env), WATCHDOG_SCRIPT_PATH: scriptPath },
    )
    expect(result.error).toBeUndefined()
    expect(result.status).toBe(0)
    expect(result.stderr.trim()).toBe('')
    expect(result.stdout.trim()).toBe('PARSE_OK')
  })

  it('exits cleanly when health.json exists, honoring defaults for missing/empty/whitespace env vars and paths with spaces and brackets', () => {
    const dir = makeTempDir()
    const specialDir = join(dir, 'My App [1]')
    const installDir = join(specialDir, 'install')
    const backupDir = join(specialDir, 'backup', 'app')
    mkdirSync(installDir, { recursive: true })
    mkdirSync(backupDir, { recursive: true })

    writeFileSync(join(installDir, 'opengit.exe'), 'v0.2.0-healthy', 'utf8')
    writeFileSync(join(backupDir, 'opengit.exe'), 'v0.1.6', 'utf8')

    const scriptPath = join(specialDir, 'watchdog.ps1')
    const healthFile = join(specialDir, 'health.json')
    const logFile = join(specialDir, 'watchdog.log')
    writeFileSync(scriptPath, buildWindowsWatchdogScript(), 'utf8')
    writeFileSync(healthFile, JSON.stringify({ version: '0.2.0' }), 'utf8')

    const result = runPowerShell(
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', scriptPath],
      {
        ...sanitizeWatchdogEnv(process.env),
        OPENGIT_RB_KIND: 'win-nsis',
        OPENGIT_RB_OLD_PID: '   ',
        OPENGIT_RB_WAIT_EXIT_SEC: '',
        OPENGIT_RB_INSTALL_PATH: installDir,
        OPENGIT_RB_BACKUP_PATH: backupDir,
        OPENGIT_RB_HEALTH: healthFile,
        OPENGIT_RB_LOG: logFile,
        OPENGIT_RB_SKIP_RELAUNCH: '1',
      },
    )

    expect(result.error).toBeUndefined()
    expect(result.status).toBe(0)
    expect(readFileSync(join(installDir, 'opengit.exe'), 'utf8')).toBe('v0.2.0-healthy')
    expect(existsSync(logFile)).toBe(true)
    expect(readFileSync(logFile, 'utf8')).toContain('Watchdog started')
  })

  it('restores backup and updates manifest on startup timeout with fractional poll interval', async () => {
    const dir = makeTempDir()
    const configDir = join(dir, 'config')
    const rollbackDir = join(configDir, UPDATE_ROLLBACK_DIR)
    const installDir = join(dir, 'install')
    const backupDir = join(rollbackDir, 'backup', 'app')
    mkdirSync(installDir, { recursive: true })
    mkdirSync(backupDir, { recursive: true })

    writeFileSync(join(installDir, 'opengit.exe'), 'v0.2.0-broken', 'utf8')
    writeFileSync(join(backupDir, 'opengit.exe'), 'v0.1.6-good', 'utf8')

    const baseManifest: UpdateRollbackManifest = {
      version: 1,
      status: 'pending',
      kind: 'win-nsis',
      previousVersion: '0.1.6',
      targetVersion: '0.2.0',
      installPath: installDir,
      launchPath: join(installDir, 'opengit.exe'),
      backupPath: backupDir,
      startedAt: Date.now(),
    }
    await writeRollbackManifest(configDir, baseManifest)

    const timeoutManifestPath = join(rollbackDir, 'manifest-rolled-back-timeout.json')
    const failedManifestPath = join(rollbackDir, 'manifest-rollback-failed.json')
    writeFileSync(
      timeoutManifestPath,
      JSON.stringify({ ...baseManifest, status: 'rolled-back', failedVersion: '0.2.0', notified: false }, null, 2),
      'utf8',
    )
    writeFileSync(
      failedManifestPath,
      JSON.stringify({ ...baseManifest, status: 'rollback-failed', failedVersion: '0.2.0', notified: false }, null, 2),
      'utf8',
    )

    const scriptPath = join(rollbackDir, 'watchdog.ps1')
    writeFileSync(scriptPath, buildWindowsWatchdogScript(), 'utf8')
    const exitedPid = await spawnExitedPid()

    const result = runPowerShell(
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', scriptPath],
      {
        ...sanitizeWatchdogEnv(process.env),
        OPENGIT_RB_KIND: 'win-nsis',
        OPENGIT_RB_OLD_PID: String(exitedPid),
        OPENGIT_RB_WAIT_EXIT_SEC: '5',
        OPENGIT_RB_TIMEOUT_SEC: '0.3',
        OPENGIT_RB_POLL_INTERVAL: '0.1',
        OPENGIT_RB_INSTALL_PATH: installDir,
        OPENGIT_RB_BACKUP_PATH: backupDir,
        OPENGIT_RB_LAUNCH_PATH: join(installDir, 'opengit.exe'),
        OPENGIT_RB_MANIFEST: join(configDir, UPDATE_ROLLBACK_MANIFEST_FILE),
        OPENGIT_RB_MANIFEST_TIMEOUT: timeoutManifestPath,
        OPENGIT_RB_MANIFEST_FAILED: failedManifestPath,
        OPENGIT_RB_CANCEL: join(rollbackDir, 'cancel'),
        OPENGIT_RB_HEALTH: join(rollbackDir, 'health.json'),
        OPENGIT_RB_TRIGGER: join(rollbackDir, 'trigger.json'),
        OPENGIT_RB_TRIGGER_PID_FILE: join(rollbackDir, 'trigger.pid'),
        OPENGIT_RB_LOG: join(rollbackDir, 'watchdog.log'),
        OPENGIT_RB_SKIP_RELAUNCH: '1',
      },
    )

    expect(result.error).toBeUndefined()
    expect(result.status).toBe(0)
    expect(readFileSync(join(installDir, 'opengit.exe'), 'utf8')).toBe('v0.1.6-good')
    expect(readRollbackManifest(configDir)).toMatchObject({
      status: 'rolled-back',
      failedVersion: '0.2.0',
    })
  })

  it('restores backup immediately when trigger.json is present', async () => {
    const dir = makeTempDir()
    const configDir = join(dir, 'config')
    const rollbackDir = join(configDir, UPDATE_ROLLBACK_DIR)
    const installDir = join(dir, 'install')
    const backupDir = join(rollbackDir, 'backup', 'app')
    mkdirSync(installDir, { recursive: true })
    mkdirSync(backupDir, { recursive: true })

    writeFileSync(join(installDir, 'opengit.exe'), 'v0.2.0-broken', 'utf8')
    writeFileSync(join(backupDir, 'opengit.exe'), 'v0.1.6-good', 'utf8')

    const baseManifest: UpdateRollbackManifest = {
      version: 1,
      status: 'pending',
      kind: 'win-nsis',
      previousVersion: '0.1.6',
      targetVersion: '0.2.0',
      installPath: installDir,
      launchPath: join(installDir, 'opengit.exe'),
      backupPath: backupDir,
      startedAt: Date.now(),
    }
    await writeRollbackManifest(configDir, baseManifest)

    const timeoutManifestPath = join(rollbackDir, 'manifest-rolled-back-timeout.json')
    const failedManifestPath = join(rollbackDir, 'manifest-rollback-failed.json')
    const triggerPath = join(rollbackDir, 'trigger.json')
    writeFileSync(
      timeoutManifestPath,
      JSON.stringify({ ...baseManifest, status: 'rolled-back', failedVersion: '0.2.0', notified: false }, null, 2),
      'utf8',
    )
    writeFileSync(
      failedManifestPath,
      JSON.stringify({ ...baseManifest, status: 'rollback-failed', failedVersion: '0.2.0', notified: false }, null, 2),
      'utf8',
    )
    writeFileSync(
      triggerPath,
      JSON.stringify(
        {
          ...baseManifest,
          status: 'rolled-back',
          failedVersion: '0.2.0',
          reason: 'Fatal startup crash',
          notified: false,
        },
        null,
        2,
      ),
      'utf8',
    )

    const scriptPath = join(rollbackDir, 'watchdog.ps1')
    writeFileSync(scriptPath, buildWindowsWatchdogScript(), 'utf8')
    const exitedPid = await spawnExitedPid()

    const result = runPowerShell(
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', scriptPath],
      {
        ...sanitizeWatchdogEnv(process.env),
        OPENGIT_RB_KIND: 'win-nsis',
        OPENGIT_RB_OLD_PID: String(exitedPid),
        OPENGIT_RB_WAIT_EXIT_SEC: '5',
        OPENGIT_RB_TIMEOUT_SEC: '30',
        OPENGIT_RB_POLL_INTERVAL: '0.1',
        OPENGIT_RB_INSTALL_PATH: installDir,
        OPENGIT_RB_BACKUP_PATH: backupDir,
        OPENGIT_RB_LAUNCH_PATH: join(installDir, 'opengit.exe'),
        OPENGIT_RB_MANIFEST: join(configDir, UPDATE_ROLLBACK_MANIFEST_FILE),
        OPENGIT_RB_MANIFEST_TIMEOUT: timeoutManifestPath,
        OPENGIT_RB_MANIFEST_FAILED: failedManifestPath,
        OPENGIT_RB_CANCEL: join(rollbackDir, 'cancel'),
        OPENGIT_RB_HEALTH: join(rollbackDir, 'health.json'),
        OPENGIT_RB_TRIGGER: triggerPath,
        OPENGIT_RB_TRIGGER_PID_FILE: join(rollbackDir, 'trigger.pid'),
        OPENGIT_RB_LOG: join(rollbackDir, 'watchdog.log'),
        OPENGIT_RB_SKIP_RELAUNCH: '1',
      },
    )

    expect(result.error).toBeUndefined()
    expect(result.status).toBe(0)
    expect(readFileSync(join(installDir, 'opengit.exe'), 'utf8')).toBe('v0.1.6-good')
    expect(readRollbackManifest(configDir)).toMatchObject({
      status: 'rolled-back',
      reason: 'Fatal startup crash',
    })
  })
})

describe('ASAR-aware filesystem adapter, cleanup serialization, and logging', () => {
  it('backs up, confirms, reconciles, and repeats updates for macOS .app bundles with app.asar, unpacked modules, and symlinks', async () => {
    const dir = makeTempDir()
    const configDir = join(dir, 'config')
    const bundlePath = join(dir, 'Applications', 'opengit.app')
    const macosDir = join(bundlePath, 'Contents', 'MacOS')
    const resourcesDir = join(bundlePath, 'Contents', 'Resources')
    const unpackedDir = join(resourcesDir, 'app.asar.unpacked')
    const frameworkVersionDir = join(bundlePath, 'Contents', 'Frameworks', 'Foo.framework', 'Versions', 'A')
    mkdirSync(macosDir, { recursive: true })
    mkdirSync(unpackedDir, { recursive: true })
    mkdirSync(frameworkVersionDir, { recursive: true })

    const binPath = join(macosDir, 'opengit')
    writeFileSync(binPath, '#!/bin/sh\necho mac-0.1.6\n', 'utf8')
    chmodSync(binPath, 0o755)
    writeFileSync(join(bundlePath, 'Contents', 'Info.plist'), '<plist>0.1.6</plist>', 'utf8')
    const asarV1 = buildMinimalAsar('console.log("0.1.6");\n')
    writeFileSync(join(resourcesDir, 'app.asar'), asarV1)
    writeFileSync(join(unpackedDir, 'native.node'), 'native-binary-0.1.6', 'utf8')
    writeFileSync(join(frameworkVersionDir, 'Foo'), 'framework-bin', 'utf8')
    symlinkSync('A', join(bundlePath, 'Contents', 'Frameworks', 'Foo.framework', 'Versions', 'Current'))

    const rmCalls: Array<{ target: string; options: unknown }> = []
    const trackedFs: RollbackFs = {
      ...nodeFs,
      promises: {
        ...nodeFs.promises,
        rm: async (target, options) => {
          rmCalls.push({ target: String(target), options })
          return nodeFs.promises.rm(target, options)
        },
      },
    }

    const oldProc = spawnSleeper(30)
    const manager = createUpdateRollbackManager({
      configDir,
      platform: 'darwin',
      execPath: binPath,
      env: { ...process.env },
      oldPid: oldProc.pid,
      waitExitSec: 5,
      timeoutSec: 5,
      pollIntervalSec: 0.1,
      skipRelaunch: true,
      fs: trackedFs,
    })

    const ctx1 = await manager.prepareInstall({ previousVersion: '0.1.6', targetVersion: '0.2.0' })
    killQuietly(ctx1.manifest.watchdogPid)
    expect(lstatSync(join(ctx1.backupPath, 'Contents', 'Resources', 'app.asar')).isFile()).toBe(true)
    expect(readFileSync(join(ctx1.backupPath, 'Contents', 'Resources', 'app.asar')).equals(asarV1)).toBe(true)

    await manager.confirmHealthyStartup('0.2.0')
    expect(existsSync(ctx1.backupPath)).toBe(false)
    expect(rmCalls).toContainEqual({
      target: join(ctx1.rollbackDir, 'backup'),
      options: { recursive: true, force: true, maxRetries: 5, retryDelay: 100 },
    })

    expect(manager.reconcileOnStartup('0.2.0')).toEqual({ kind: 'none' })
    await vi.waitFor(() => expect(existsSync(ctx1.rollbackDir)).toBe(false))

    // Consecutive update on the same manager succeeds cleanly.
    const asarV2 = buildMinimalAsar('console.log("0.2.0");\n')
    writeFileSync(join(resourcesDir, 'app.asar'), asarV2)
    const ctx2 = await manager.prepareInstall({ previousVersion: '0.2.0', targetVersion: '0.3.0' })
    killQuietly(ctx2.manifest.watchdogPid)
    expect(readFileSync(join(ctx2.backupPath, 'Contents', 'Resources', 'app.asar')).equals(asarV2)).toBe(true)

    // Fallback copyMacBundle path (without /usr/bin/ditto) preserves app.asar as a regular file and symlinks verbatim.
    const fallbackConfigDir = join(dir, 'config-fallback')
    const fallbackFs: RollbackFs = {
      ...nodeFs,
      existsSync: (target) => (String(target) === '/usr/bin/ditto' ? false : nodeFs.existsSync(target)),
    }
    const fallbackManager = createUpdateRollbackManager({
      configDir: fallbackConfigDir,
      platform: 'darwin',
      execPath: binPath,
      env: { ...process.env },
      oldPid: oldProc.pid,
      waitExitSec: 5,
      timeoutSec: 5,
      pollIntervalSec: 0.1,
      skipRelaunch: true,
      fs: fallbackFs,
    })
    const ctxFallback = await fallbackManager.prepareInstall({ previousVersion: '0.2.0', targetVersion: '0.3.0' })
    killQuietly(ctxFallback.manifest.watchdogPid)
    const fallbackAsar = join(ctxFallback.backupPath, 'Contents', 'Resources', 'app.asar')
    const fallbackSymlink = join(ctxFallback.backupPath, 'Contents', 'Frameworks', 'Foo.framework', 'Versions', 'Current')
    expect(lstatSync(fallbackAsar).isFile()).toBe(true)
    expect(readFileSync(fallbackAsar).equals(asarV2)).toBe(true)
    expect(lstatSync(fallbackSymlink).isSymbolicLink()).toBe(true)
    expect(readlinkSync(fallbackSymlink)).toBe('A')
  })

  it('backs up and restores Windows NSIS install directories preserving resources/app.asar as a regular file', async () => {
    const dir = makeTempDir()
    const configDir = join(dir, 'config')
    const installDir = join(dir, 'win-app')
    const resourcesDir = join(installDir, 'resources')
    const unpackedDir = join(resourcesDir, 'app.asar.unpacked')
    mkdirSync(unpackedDir, { recursive: true })

    const exePath = join(installDir, 'opengit.exe')
    const asarPath = join(resourcesDir, 'app.asar')
    const unpackedFile = join(unpackedDir, 'native.node')
    const asarV1 = buildMinimalAsar('console.log("win-0.1.6");\n')
    writeFileSync(exePath, 'win-exe-0.1.6', 'utf8')
    writeFileSync(asarPath, asarV1)
    writeFileSync(unpackedFile, 'win-native-0.1.6', 'utf8')

    const oldProc = spawnSleeper(30)
    const manager = createUpdateRollbackManager({
      configDir,
      platform: 'win32',
      execPath: exePath,
      env: { ...process.env },
      oldPid: oldProc.pid,
      waitExitSec: 5,
      timeoutSec: 5,
      pollIntervalSec: 0.1,
      skipRelaunch: true,
    })

    const ctx = await manager.prepareInstall({ previousVersion: '0.1.6', targetVersion: '0.2.0' })
    const backupAsar = join(ctx.backupPath, 'resources', 'app.asar')
    expect(lstatSync(backupAsar).isFile()).toBe(true)
    expect(readFileSync(backupAsar).equals(asarV1)).toBe(true)
    expect(readFileSync(join(ctx.backupPath, 'resources', 'app.asar.unpacked', 'native.node'), 'utf8')).toBe('win-native-0.1.6')

    // Simulate damaged install where opengit.exe was removed and app.asar was corrupted.
    rmSync(exePath)
    writeFileSync(asarPath, Buffer.from('corrupted-0.2.0', 'utf8'))

    const outcome = await manager.handleInstallFailure(ctx, 'NSIS installer error')
    expect(outcome).toEqual({ restored: true })
    expect(readFileSync(exePath, 'utf8')).toBe('win-exe-0.1.6')
    expect(lstatSync(asarPath).isFile()).toBe(true)
    expect(readFileSync(asarPath).equals(asarV1)).toBe(true)
    expect(existsSync(ctx.rollbackDir)).toBe(false)
  })

  it('deduplicates cleanupRollbackDirAsync and awaits in-flight cleanup in prepareInstall (both resolve and reject)', async () => {
    for (const mode of ['resolve', 'reject'] as const) {
      const dir = makeTempDir()
      const configDir = join(dir, 'config')
      const appFile = join(dir, 'opengit.AppImage')
      writeFileSync(appFile, 'v0.2.0', 'utf8')
      chmodSync(appFile, 0o755)

      const rollbackDir = join(configDir, UPDATE_ROLLBACK_DIR)
      mkdirSync(join(rollbackDir, 'backup'), { recursive: true })
      writeFileSync(join(rollbackDir, 'backup', 'stale'), 'stale', 'utf8')
      await writeRollbackManifest(configDir, {
        version: 1,
        status: 'confirmed',
        kind: 'appimage',
        previousVersion: '0.1.6',
        targetVersion: '0.2.0',
        installPath: appFile,
        launchPath: appFile,
        backupPath: join(rollbackDir, 'backup', 'opengit.AppImage'),
        startedAt: Date.now(),
        confirmedAt: Date.now(),
      })

      const cleanupDeferred = createDeferred<void>()
      const events: string[] = []
      let cleanupRmCount = 0

      const customFs: RollbackFs = {
        ...nodeFs,
        promises: {
          ...nodeFs.promises,
          rm: async (target, opts) => {
            const targetStr = String(target)
            if (targetStr === rollbackDir) {
              cleanupRmCount += 1
              events.push(`rm:${cleanupRmCount}:start`)
              if (cleanupRmCount === 1) {
                try {
                  await cleanupDeferred.promise
                  events.push('rm:1:end')
                } catch (error) {
                  events.push('rm:1:reject')
                  throw error
                }
                return
              }
              events.push(`rm:${cleanupRmCount}:end`)
            }
            return nodeFs.promises.rm(target, opts)
          },
          mkdir: (async (target: nodeFs.PathLike, opts?: nodeFs.MakeDirectoryOptions | nodeFs.Mode | null) => {
            events.push(`mkdir:${String(target)}`)
            return nodeFs.promises.mkdir(target, opts)
          }) as typeof nodeFs.promises.mkdir,
        },
      }

      const warnings: Array<{ message: string; context?: unknown }> = []
      const oldProc = spawnSleeper(30)
      const manager = createUpdateRollbackManager({
        configDir,
        platform: 'linux',
        execPath: '/tmp/.mount_opengit/opengit',
        env: { ...process.env, APPIMAGE: appFile },
        oldPid: oldProc.pid,
        waitExitSec: 5,
        timeoutSec: 5,
        pollIntervalSec: 0.1,
        skipRelaunch: true,
        fs: customFs,
        log: {
          debug: () => undefined,
          info: () => undefined,
          warn: (message, context) => warnings.push({ message, context }),
          error: () => undefined,
        },
      })

      // Two consecutive startup reconciliations only trigger one in-flight rm.
      expect(manager.reconcileOnStartup('0.2.0')).toEqual({ kind: 'none' })
      expect(manager.reconcileOnStartup('0.2.0')).toEqual({ kind: 'none' })
      expect(cleanupRmCount).toBe(1)

      // Starting prepareInstall while cleanup is in flight must wait before touching rollbackDir.
      let prepareFinished = false
      const preparePromise = manager.prepareInstall({ previousVersion: '0.2.0', targetVersion: '0.3.0' }).then((ctx) => {
        prepareFinished = true
        return ctx
      })
      await new Promise((resolve) => setTimeout(resolve, 25))
      expect(prepareFinished).toBe(false)
      expect(cleanupRmCount).toBe(1)
      expect(events).toEqual(['rm:1:start'])

      if (mode === 'resolve') {
        cleanupDeferred.resolve()
      } else {
        cleanupDeferred.reject(new Error('transient EBUSY'))
      }

      const ctx = await preparePromise
      killQuietly(ctx.manifest.watchdogPid)
      expect(prepareFinished).toBe(true)
      expect(cleanupRmCount).toBe(2)
      expect(events.slice(0, 3)).toEqual(['rm:1:start', mode === 'resolve' ? 'rm:1:end' : 'rm:1:reject', 'rm:2:start'])
      expect(existsSync(ctx.backupPath)).toBe(true)
      if (mode === 'reject') {
        expect(warnings.some((w) => w.message === 'failed to clean up rollback directory')).toBe(true)
      }
    }
  })

  it('logs a warning via logTarget.warn if backup cleanup fails in confirmHealthyStartup', async () => {
    const dir = makeTempDir()
    const configDir = join(dir, 'config')
    const appFile = join(dir, 'opengit.AppImage')
    writeFileSync(appFile, 'v0.1.6', 'utf8')
    chmodSync(appFile, 0o755)

    const rollbackDir = join(configDir, UPDATE_ROLLBACK_DIR)
    const backupDir = join(rollbackDir, 'backup')
    const rmError = Object.assign(new Error('ENOTEMPTY: directory not empty'), { code: 'ENOTEMPTY' })

    const customFs: RollbackFs = {
      ...nodeFs,
      promises: {
        ...nodeFs.promises,
        rm: async (target, opts) => {
          if (String(target) === backupDir) {
            throw rmError
          }
          return nodeFs.promises.rm(target, opts)
        },
      },
    }

    const warnings: Array<{ message: string; context?: unknown }> = []
    const oldProc = spawnSleeper(30)
    const manager = createUpdateRollbackManager({
      configDir,
      platform: 'linux',
      execPath: '/tmp/.mount_opengit/opengit',
      env: { ...process.env, APPIMAGE: appFile },
      oldPid: oldProc.pid,
      waitExitSec: 5,
      timeoutSec: 5,
      pollIntervalSec: 0.1,
      skipRelaunch: true,
      fs: customFs,
      log: {
        debug: () => undefined,
        info: () => undefined,
        warn: (message, context) => warnings.push({ message, context }),
        error: () => undefined,
      },
    })

    const ctx = await manager.prepareInstall({ previousVersion: '0.1.6', targetVersion: '0.2.0' })
    killQuietly(ctx.manifest.watchdogPid)

    await manager.confirmHealthyStartup('0.2.0')
    expect(readRollbackManifest(configDir)?.status).toBe('confirmed')
    expect(warnings).toContainEqual({
      message: 'failed to clean up rollback backup',
      context: { backupDir, error: rmError },
    })
  })
})
