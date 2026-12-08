import { spawn, type ChildProcess } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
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
  type UpdateRollbackManifest,
} from '../src/main/updateRollback'

const tempDirs: string[] = []
const spawnedChildren: ChildProcess[] = []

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

    const posix = buildPosixWatchdogScript()
    expect(posix).toContain('OPENGIT_RB_CANCEL')
    expect(posix).toContain('OPENGIT_RB_HEALTH')
    expect(posix).toContain('OPENGIT_RB_TRIGGER')
    expect(posix).toContain('/usr/bin/ditto')
    expect(posix).toContain('unset_rb_env')
  })
})
