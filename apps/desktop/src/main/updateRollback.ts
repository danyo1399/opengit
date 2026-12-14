/**
 * Auto-update rollback protection: backs up the currently installed version before
 * `quitAndInstall()`, supervises the post-install restart with a detached OS-native
 * watchdog, detects both install-phase and startup-phase failures, restores the
 * previous version on failure, and suppresses automatic retry loops for the failed version.
 */
import { execFile, spawn } from 'node:child_process'
import * as nodeFs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { promisify } from 'node:util'
import { logger, type Logger } from './log'

export interface RollbackFsPromises {
  mkdir: typeof nodeFs.promises.mkdir
  writeFile: typeof nodeFs.promises.writeFile
  rename: typeof nodeFs.promises.rename
  rm: typeof nodeFs.promises.rm
  cp: typeof nodeFs.promises.cp
  copyFile: typeof nodeFs.promises.copyFile
  chmod: typeof nodeFs.promises.chmod
}

export interface RollbackFs {
  existsSync: typeof nodeFs.existsSync
  mkdirSync: typeof nodeFs.mkdirSync
  readFileSync: typeof nodeFs.readFileSync
  renameSync: typeof nodeFs.renameSync
  writeFileSync: typeof nodeFs.writeFileSync
  promises: RollbackFsPromises
}

const RECURSIVE_RM_OPTIONS = {
  recursive: true,
  force: true,
  maxRetries: 5,
  retryDelay: 100,
} as const

let cachedDefaultRawFs: RollbackFs | null = null

function hasRequiredRollbackFsMethods(candidate: unknown): candidate is RollbackFs {
  if (!candidate || typeof candidate !== 'object') return false
  const record = candidate as Partial<RollbackFs>
  if (
    typeof record.existsSync !== 'function' ||
    typeof record.mkdirSync !== 'function' ||
    typeof record.readFileSync !== 'function' ||
    typeof record.renameSync !== 'function' ||
    typeof record.writeFileSync !== 'function'
  ) {
    return false
  }
  const promises = record.promises as Partial<RollbackFsPromises> | undefined
  if (!promises || typeof promises !== 'object') return false
  return (
    typeof promises.mkdir === 'function' &&
    typeof promises.writeFile === 'function' &&
    typeof promises.rename === 'function' &&
    typeof promises.rm === 'function' &&
    typeof promises.cp === 'function' &&
    typeof promises.copyFile === 'function' &&
    typeof promises.chmod === 'function'
  )
}

/**
 * Resolve Electron's unpatched `original-fs` lazily so `.asar` archives are treated
 * as regular files rather than read-only virtual directories, falling back to `node:fs`
 * when running outside Electron (e.g., Vitest unit tests).
 */
function getDefaultRawFs(): RollbackFs {
  if (cachedDefaultRawFs) return cachedDefaultRawFs
  try {
    const req = createRequire(import.meta.url)
    const moduleName = 'original-fs'
    const loaded = req(moduleName) as unknown
    if (hasRequiredRollbackFsMethods(loaded)) {
      cachedDefaultRawFs = loaded
      return loaded
    }
  } catch {
    // Outside Electron (e.g., plain Node / Vitest), fall back to node:fs.
  }
  cachedDefaultRawFs = nodeFs
  return nodeFs
}

const execFileAsync = promisify(execFile)
const log = logger('updater-rollback')

export const UPDATE_ROLLBACK_MANIFEST_FILE = 'update-rollback.json'
export const UPDATE_ROLLBACK_DIR = 'update-rollback'

const BACKUP_SUBDIR = 'backup'
const CANCEL_FILE = 'cancel'
const HEALTH_FILE = 'health.json'
const TRIGGER_FILE = 'trigger.json'
const TRIGGER_PID_FILE = 'trigger.pid'
const UPDATED_PATH_FILE = 'updated-path.txt'
const TIMEOUT_MANIFEST_FILE = 'manifest-rolled-back-timeout.json'
const FAILED_MANIFEST_FILE = 'manifest-rollback-failed.json'
const WATCHDOG_LOG_FILE = 'watchdog.log'

const DEFAULT_WAIT_EXIT_SEC = 120
const DEFAULT_TIMEOUT_SEC = 90
const DEFAULT_POLL_INTERVAL_SEC = 1
const MAX_REASON_LENGTH = 1000

const WATCHDOG_ENV_KEYS = [
  'OPENGIT_RB_KIND',
  'OPENGIT_RB_OLD_PID',
  'OPENGIT_RB_WAIT_EXIT_SEC',
  'OPENGIT_RB_WAIT_EXIT_TICKS',
  'OPENGIT_RB_TIMEOUT_SEC',
  'OPENGIT_RB_TIMEOUT_TICKS',
  'OPENGIT_RB_POLL_INTERVAL',
  'OPENGIT_RB_INSTALL_PATH',
  'OPENGIT_RB_BACKUP_PATH',
  'OPENGIT_RB_LAUNCH_PATH',
  'OPENGIT_RB_LAUNCH_MODE',
  'OPENGIT_RB_MANIFEST',
  'OPENGIT_RB_MANIFEST_TIMEOUT',
  'OPENGIT_RB_MANIFEST_FAILED',
  'OPENGIT_RB_ROLLBACK_DIR',
  'OPENGIT_RB_CANCEL',
  'OPENGIT_RB_HEALTH',
  'OPENGIT_RB_TRIGGER',
  'OPENGIT_RB_TRIGGER_PID_FILE',
  'OPENGIT_RB_UPDATED_PATH_FILE',
  'OPENGIT_RB_LOG',
  'OPENGIT_RB_SKIP_RELAUNCH',
] as const

export type RollbackTargetKind = 'mac-app' | 'appimage' | 'win-nsis'

export interface InstallTarget {
  kind: RollbackTargetKind
  installPath: string
  launchPath: string
}

export type UpdateRollbackStatus = 'pending' | 'confirmed' | 'rolled-back' | 'rollback-failed' | 'cancelled'

export interface UpdateRollbackManifest {
  version: 1
  status: UpdateRollbackStatus
  kind: RollbackTargetKind
  previousVersion: string
  targetVersion: string
  installPath: string
  launchPath: string
  backupPath: string
  startedAt: number
  watchdogPid?: number
  failedVersion?: string
  reason?: string
  rolledBackAt?: number
  confirmedAt?: number
  notified?: boolean
}

export interface PendingInstallContext {
  manifest: UpdateRollbackManifest
  rollbackDir: string
  cancelPath: string
  updatedPathFile: string
  installPath: string
  backupPath: string
  launchPath: string
  kind: RollbackTargetKind
  targetVersion: string
  previousVersion: string
  updatedInstallPath?: string
}

export type StartupReconcileResult =
  | { kind: 'none' }
  | { kind: 'pending-confirmation'; previousVersion: string; targetVersion: string }
  | { kind: 'rolled-back'; previousVersion: string; failedVersion: string; reason?: string; notify: boolean }
  | { kind: 'rollback-failed'; previousVersion: string; failedVersion: string; reason?: string; notify: boolean }
  | { kind: 'suppressed'; failedVersion: string }

export interface UpdateRollbackManager {
  prepareInstall(input: { previousVersion: string; targetVersion: string }): Promise<PendingInstallContext>
  noteUpdatedInstallPath(context: PendingInstallContext, newPath: string): void
  handleInstallFailure(context: PendingInstallContext, reason: string): Promise<{ restored: boolean; restoreError?: string }>
  reconcileOnStartup(currentVersion: string): StartupReconcileResult
  confirmHealthyStartup(currentVersion: string): Promise<void>
  triggerStartupRollback(currentVersion: string, errorOrReason: unknown): boolean
}

export interface CreateUpdateRollbackManagerOptions {
  configDir: string
  platform: NodeJS.Platform
  execPath: string
  env: NodeJS.ProcessEnv
  waitExitSec?: number
  timeoutSec?: number
  pollIntervalSec?: number
  skipRelaunch?: boolean
  oldPid?: number
  log?: Logger
  fs?: RollbackFs
}

function normalizeVersion(raw: string): string {
  return raw.trim().replace(/^[vV]/, '')
}

function reasonString(errorOrReason: unknown): string {
  const raw = errorOrReason instanceof Error ? errorOrReason.message || errorOrReason.name : String(errorOrReason ?? '')
  const trimmed = raw.trim()
  if (!trimmed) return 'Unknown error'
  return trimmed.length <= MAX_REASON_LENGTH ? trimmed : `${trimmed.slice(0, MAX_REASON_LENGTH - 1)}…`
}

function writeFileAtomicSync(
  targetPath: string,
  content: string,
  mode?: number,
  rawFs: RollbackFs = getDefaultRawFs(),
): void {
  rawFs.mkdirSync(path.dirname(targetPath), { recursive: true })
  const tempPath = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
  rawFs.writeFileSync(tempPath, content, mode !== undefined ? { encoding: 'utf8', mode } : 'utf8')
  rawFs.renameSync(tempPath, targetPath)
}

async function writeFileAtomic(
  targetPath: string,
  content: string,
  mode?: number,
  rawFs: RollbackFs = getDefaultRawFs(),
): Promise<void> {
  await rawFs.promises.mkdir(path.dirname(targetPath), { recursive: true })
  const tempPath = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
  await rawFs.promises.writeFile(tempPath, content, mode !== undefined ? { encoding: 'utf8', mode } : 'utf8')
  await rawFs.promises.rename(tempPath, targetPath)
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function isValidStatus(value: unknown): value is UpdateRollbackStatus {
  return (
    value === 'pending' ||
    value === 'confirmed' ||
    value === 'rolled-back' ||
    value === 'rollback-failed' ||
    value === 'cancelled'
  )
}

function isValidKind(value: unknown): value is RollbackTargetKind {
  return value === 'mac-app' || value === 'appimage' || value === 'win-nsis'
}

/** Resolve the on-disk bundle, AppImage, or installation directory for rollback backup/restore. */
export function resolveInstallTarget(input: {
  platform: NodeJS.Platform
  execPath: string
  env: NodeJS.ProcessEnv
}): InstallTarget | null {
  if (input.platform === 'darwin') {
    if (!input.execPath) return null
    const macosDir = path.posix.dirname(input.execPath)
    const contentsDir = path.posix.dirname(macosDir)
    const bundleDir = path.posix.dirname(contentsDir)
    if (
      path.posix.basename(macosDir) === 'MacOS' &&
      path.posix.basename(contentsDir) === 'Contents' &&
      bundleDir.endsWith('.app')
    ) {
      return { kind: 'mac-app', installPath: bundleDir, launchPath: bundleDir }
    }
    return null
  }

  if (input.platform === 'linux') {
    const appImage = input.env.APPIMAGE
    if (typeof appImage === 'string' && appImage.length > 0 && path.posix.isAbsolute(appImage) && !appImage.includes('\0')) {
      return { kind: 'appimage', installPath: appImage, launchPath: appImage }
    }
    return null
  }

  if (input.platform === 'win32') {
    if (typeof input.execPath === 'string' && input.execPath.length > 0 && path.win32.isAbsolute(input.execPath)) {
      return {
        kind: 'win-nsis',
        installPath: path.win32.dirname(input.execPath),
        launchPath: input.execPath,
      }
    }
    return null
  }

  return null
}

/** Read and validate `configDir/update-rollback.json`, returning `null` if missing or corrupt. */
export function readRollbackManifest(configDir: string, rawFs: RollbackFs = getDefaultRawFs()): UpdateRollbackManifest | null {
  try {
    const raw = rawFs.readFileSync(path.join(configDir, UPDATE_ROLLBACK_MANIFEST_FILE), 'utf8')
    const parsed = JSON.parse(raw) as Partial<UpdateRollbackManifest> | null
    if (!parsed || typeof parsed !== 'object') return null
    if (parsed.version !== 1 || !isValidStatus(parsed.status) || !isValidKind(parsed.kind)) return null
    if (
      typeof parsed.previousVersion !== 'string' ||
      !parsed.previousVersion ||
      typeof parsed.targetVersion !== 'string' ||
      !parsed.targetVersion ||
      typeof parsed.installPath !== 'string' ||
      !parsed.installPath ||
      typeof parsed.launchPath !== 'string' ||
      !parsed.launchPath ||
      typeof parsed.backupPath !== 'string' ||
      !parsed.backupPath ||
      typeof parsed.startedAt !== 'number'
    ) {
      return null
    }
    return parsed as UpdateRollbackManifest
  } catch {
    return null
  }
}

/** Atomically persist `configDir/update-rollback.json` synchronously. */
export function writeRollbackManifestSync(
  configDir: string,
  manifest: UpdateRollbackManifest,
  rawFs: RollbackFs = getDefaultRawFs(),
): void {
  writeFileAtomicSync(path.join(configDir, UPDATE_ROLLBACK_MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`, undefined, rawFs)
}

/** Atomically persist `configDir/update-rollback.json` asynchronously. */
export async function writeRollbackManifest(
  configDir: string,
  manifest: UpdateRollbackManifest,
  rawFs: RollbackFs = getDefaultRawFs(),
): Promise<void> {
  await writeFileAtomic(path.join(configDir, UPDATE_ROLLBACK_MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`, undefined, rawFs)
}

/**
 * True when an update has a pending rollback backup and the current process is
 * running a version different from `previousVersion` (i.e. the newly installed update).
 */
export function hasPendingUpdateRollback(
  configDir: string,
  currentVersion: string,
  rawFs: RollbackFs = getDefaultRawFs(),
): boolean {
  const manifest = readRollbackManifest(configDir, rawFs)
  if (!manifest || manifest.status !== 'pending') return false
  if (normalizeVersion(currentVersion) === normalizeVersion(manifest.previousVersion)) return false
  return rawFs.existsSync(manifest.backupPath)
}

/** Strip FUSE/AppImage and Electron wrapper environment variables before spawning the watchdog. */
export function sanitizeWatchdogEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const clean: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) clean[key] = value
  }
  delete clean.APPDIR
  delete clean.APPIMAGE
  delete clean.ARGV0
  delete clean.OWD
  delete clean.ELECTRON_RUN_AS_NODE
  delete clean.ELECTRON_NO_ATTACH_CONSOLE
  delete clean.ORIGINAL_XDG_CURRENT_DESKTOP
  for (const key of WATCHDOG_ENV_KEYS) {
    delete clean[key]
  }
  return clean
}

function buildWatchdogEnv(
  baseEnv: NodeJS.ProcessEnv,
  manifest: UpdateRollbackManifest,
  options: {
    configDir: string
    oldPid: number
    waitExitSec: number
    timeoutSec: number
    pollIntervalSec: number
    skipRelaunch: boolean
  },
): Record<string, string> {
  const rollbackDir = path.join(options.configDir, UPDATE_ROLLBACK_DIR)
  const poll = options.pollIntervalSec > 0 ? options.pollIntervalSec : DEFAULT_POLL_INTERVAL_SEC
  const waitExitTicks = options.waitExitSec <= 0 ? 0 : Math.max(1, Math.ceil(options.waitExitSec / poll))
  const timeoutTicks = options.timeoutSec <= 0 ? 0 : Math.max(1, Math.ceil(options.timeoutSec / poll))
  return {
    ...sanitizeWatchdogEnv(baseEnv),
    OPENGIT_RB_KIND: manifest.kind,
    OPENGIT_RB_OLD_PID: String(options.oldPid),
    OPENGIT_RB_WAIT_EXIT_SEC: String(options.waitExitSec),
    OPENGIT_RB_WAIT_EXIT_TICKS: String(waitExitTicks),
    OPENGIT_RB_TIMEOUT_SEC: String(options.timeoutSec),
    OPENGIT_RB_TIMEOUT_TICKS: String(timeoutTicks),
    OPENGIT_RB_POLL_INTERVAL: String(poll),
    OPENGIT_RB_INSTALL_PATH: manifest.installPath,
    OPENGIT_RB_BACKUP_PATH: manifest.backupPath,
    OPENGIT_RB_LAUNCH_PATH: manifest.launchPath,
    OPENGIT_RB_LAUNCH_MODE: manifest.kind === 'mac-app' ? 'open-app' : 'exec',
    OPENGIT_RB_MANIFEST: path.join(options.configDir, UPDATE_ROLLBACK_MANIFEST_FILE),
    OPENGIT_RB_MANIFEST_TIMEOUT: path.join(rollbackDir, TIMEOUT_MANIFEST_FILE),
    OPENGIT_RB_MANIFEST_FAILED: path.join(rollbackDir, FAILED_MANIFEST_FILE),
    OPENGIT_RB_ROLLBACK_DIR: rollbackDir,
    OPENGIT_RB_CANCEL: path.join(rollbackDir, CANCEL_FILE),
    OPENGIT_RB_HEALTH: path.join(rollbackDir, HEALTH_FILE),
    OPENGIT_RB_TRIGGER: path.join(rollbackDir, TRIGGER_FILE),
    OPENGIT_RB_TRIGGER_PID_FILE: path.join(rollbackDir, TRIGGER_PID_FILE),
    OPENGIT_RB_UPDATED_PATH_FILE: path.join(rollbackDir, UPDATED_PATH_FILE),
    OPENGIT_RB_LOG: path.join(rollbackDir, WATCHDOG_LOG_FILE),
    OPENGIT_RB_SKIP_RELAUNCH: options.skipRelaunch ? '1' : '0',
  }
}

/** Static POSIX `/bin/sh` rollback watchdog script; reads all parameters strictly from `OPENGIT_RB_*` env vars. */
export function buildPosixWatchdogScript(): string {
  return [
    '#!/bin/sh',
    'set -u',
    '',
    'log_msg() {',
    '  if [ -n "${OPENGIT_RB_LOG:-}" ]; then',
    '    printf "%s %s\\n" "$(date -u +"%Y-%m-%dT%H:%M:%SZ" 2>/dev/null || echo now)" "$1" >> "$OPENGIT_RB_LOG" 2>/dev/null || true',
    '  fi',
    '}',
    '',
    'write_manifest_from() {',
    '  src="$1"',
    '  if [ ! -f "$src" ]; then return 1; fi',
    '  tmp="${OPENGIT_RB_MANIFEST}.tmp.$$"',
    '  if cp "$src" "$tmp" && mv -f "$tmp" "$OPENGIT_RB_MANIFEST"; then',
    '    return 0',
    '  fi',
    '  rm -f "$tmp" >/dev/null 2>&1 || true',
    '  return 1',
    '}',
    '',
    'fail_rollback() {',
    '  log_msg "Rollback restore failed: $1"',
    '  write_manifest_from "$OPENGIT_RB_MANIFEST_FAILED" || true',
    '  exit 1',
    '}',
    '',
    'unset_rb_env() {',
    ...WATCHDOG_ENV_KEYS.map((key) => `  unset ${key}`),
    '}',
    '',
    'poll_interval="${OPENGIT_RB_POLL_INTERVAL:-1}"',
    'old_pid="${OPENGIT_RB_OLD_PID:-0}"',
    'wait_ticks="${OPENGIT_RB_WAIT_EXIT_TICKS:-120}"',
    'timeout_ticks="${OPENGIT_RB_TIMEOUT_TICKS:-90}"',
    'launch_mode="${OPENGIT_RB_LAUNCH_MODE:-exec}"',
    'launch_path="${OPENGIT_RB_LAUNCH_PATH:-}"',
    'skip_relaunch="${OPENGIT_RB_SKIP_RELAUNCH:-0}"',
    '',
    'log_msg "Watchdog started (kind=${OPENGIT_RB_KIND:-}, old_pid=${old_pid})"',
    '',
    '# 1. Wait for previous app process to exit if one was specified.',
    'if [ "$old_pid" -gt 0 ] 2>/dev/null; then',
    '  tick=0',
    '  while kill -0 "$old_pid" 2>/dev/null; do',
    '    if [ -f "$OPENGIT_RB_CANCEL" ] || [ -f "$OPENGIT_RB_HEALTH" ]; then',
    '      log_msg "Cancelled or confirmed while waiting for old PID $old_pid"',
    '      exit 0',
    '    fi',
    '    if [ "$tick" -ge "$wait_ticks" ]; then',
    '      log_msg "Old PID $old_pid did not exit within wait limit; aborting watchdog safely"',
    '      exit 0',
    '    fi',
    '    sleep "$poll_interval"',
    '    tick=$((tick + 1))',
    '  done',
    '  log_msg "Old PID $old_pid exited"',
    '',
    '  # 2. Wait for healthy boot confirmation or an explicit startup failure trigger.',
    '  tick=0',
    '  while [ "$tick" -lt "$timeout_ticks" ]; do',
    '    if [ -f "$OPENGIT_RB_CANCEL" ] || [ -f "$OPENGIT_RB_HEALTH" ]; then',
    '      log_msg "Healthy startup or cancellation detected; exiting cleanly"',
    '      exit 0',
    '    fi',
    '    if [ -f "$OPENGIT_RB_TRIGGER" ]; then',
    '      log_msg "Immediate rollback trigger detected"',
    '      break',
    '    fi',
    '    sleep "$poll_interval"',
    '    tick=$((tick + 1))',
    '  done',
    '  if [ -f "$OPENGIT_RB_CANCEL" ] || [ -f "$OPENGIT_RB_HEALTH" ]; then',
    '    log_msg "Healthy startup or cancellation detected at deadline; exiting cleanly"',
    '    exit 0',
    '  fi',
    'fi',
    '',
    '# 3. Wait briefly for a crashing new-version process to exit before replacing files.',
    'if [ -f "$OPENGIT_RB_TRIGGER_PID_FILE" ]; then',
    '  trig_pid=""',
    '  IFS= read -r trig_pid < "$OPENGIT_RB_TRIGGER_PID_FILE" || true',
    '  if [ -n "$trig_pid" ] && [ "$trig_pid" -gt 0 ] 2>/dev/null; then',
    '    t=0',
    '    while kill -0 "$trig_pid" 2>/dev/null && [ "$t" -lt 20 ]; do',
    '      sleep 0.5',
    '      t=$((t + 1))',
    '    done',
    '  fi',
    'fi',
    '',
    'if [ "${OPENGIT_RB_KIND:-}" = "mac-app" ] && command -v pgrep >/dev/null 2>&1; then',
    '  s=0',
    '  while pgrep -x ShipIt >/dev/null 2>&1 && [ "$s" -lt 15 ]; do',
    '    sleep 1',
    '    s=$((s + 1))',
    '  done',
    'fi',
    '',
    'if [ -f "$OPENGIT_RB_CANCEL" ] || [ -f "$OPENGIT_RB_HEALTH" ]; then',
    '  log_msg "Cancelled or confirmed before restore; exiting"',
    '  exit 0',
    'fi',
    '',
    'if [ ! -e "$OPENGIT_RB_BACKUP_PATH" ]; then',
    '  fail_rollback "backup missing at $OPENGIT_RB_BACKUP_PATH"',
    'fi',
    '',
    '# 4. Restore previous installed version.',
    'log_msg "Restoring backup from $OPENGIT_RB_BACKUP_PATH to $OPENGIT_RB_INSTALL_PATH"',
    'if [ "${OPENGIT_RB_KIND:-}" = "mac-app" ]; then',
    '  stage_path="${OPENGIT_RB_INSTALL_PATH}.restoring.$$"',
    '  failed_path="${OPENGIT_RB_INSTALL_PATH}.failed.$$"',
    '  rm -rf "$stage_path" "$failed_path" >/dev/null 2>&1 || true',
    '  mkdir -p "$(dirname "$OPENGIT_RB_INSTALL_PATH")"',
    '  if [ -x /usr/bin/ditto ]; then',
    '    /usr/bin/ditto "$OPENGIT_RB_BACKUP_PATH" "$stage_path" || { rm -rf "$stage_path"; fail_rollback "ditto copy failed"; }',
    '  else',
    '    cp -a "$OPENGIT_RB_BACKUP_PATH" "$stage_path" || { rm -rf "$stage_path"; fail_rollback "cp -a copy failed"; }',
    '  fi',
    '  if [ -e "$OPENGIT_RB_INSTALL_PATH" ]; then',
    '    mv "$OPENGIT_RB_INSTALL_PATH" "$failed_path" || { rm -rf "$stage_path"; fail_rollback "could not move broken bundle aside"; }',
    '  fi',
    '  if ! mv "$stage_path" "$OPENGIT_RB_INSTALL_PATH"; then',
    '    if [ -e "$failed_path" ]; then',
    '      mv "$failed_path" "$OPENGIT_RB_INSTALL_PATH" >/dev/null 2>&1 || true',
    '    fi',
    '    rm -rf "$stage_path" >/dev/null 2>&1 || true',
    '    fail_rollback "could not move restored bundle into place"',
    '  fi',
    '  rm -rf "$failed_path" >/dev/null 2>&1 || true',
    'elif [ "${OPENGIT_RB_KIND:-}" = "appimage" ]; then',
    '  if [ -f "$OPENGIT_RB_UPDATED_PATH_FILE" ]; then',
    '    updated_path=""',
    '    IFS= read -r updated_path < "$OPENGIT_RB_UPDATED_PATH_FILE" || true',
    '    if [ -n "$updated_path" ] && [ "$updated_path" != "$OPENGIT_RB_INSTALL_PATH" ]; then',
    '      rm -f "$updated_path" >/dev/null 2>&1 || true',
    '    fi',
    '  fi',
    '  stage_path="${OPENGIT_RB_INSTALL_PATH}.restoring.$$"',
    '  mkdir -p "$(dirname "$OPENGIT_RB_INSTALL_PATH")"',
    '  cp -p "$OPENGIT_RB_BACKUP_PATH" "$stage_path" || { rm -f "$stage_path"; fail_rollback "AppImage copy failed"; }',
    '  chmod +x "$stage_path" >/dev/null 2>&1 || true',
    '  mv -f "$stage_path" "$OPENGIT_RB_INSTALL_PATH" || { rm -f "$stage_path"; fail_rollback "AppImage move failed"; }',
    'else',
    '  fail_rollback "unsupported POSIX rollback kind: ${OPENGIT_RB_KIND:-}"',
    'fi',
    '',
    '# 5. Atomically write rolled-back manifest.',
    'src_manifest="$OPENGIT_RB_MANIFEST_TIMEOUT"',
    'if [ -f "$OPENGIT_RB_TRIGGER" ]; then',
    '  src_manifest="$OPENGIT_RB_TRIGGER"',
    'fi',
    'write_manifest_from "$src_manifest" || fail_rollback "could not write rolled-back manifest"',
    'log_msg "Rollback manifest updated; relaunching previous version (skip=${skip_relaunch})"',
    '',
    '# 6. Clear rollback env vars and relaunch previous version.',
    'unset_rb_env',
    'if [ "$skip_relaunch" != "1" ] && [ -n "$launch_path" ]; then',
    '  if [ "$launch_mode" = "open-app" ] && command -v open >/dev/null 2>&1; then',
    '    open -n "$launch_path" >/dev/null 2>&1 || true',
    '  else',
    '    nohup "$launch_path" >/dev/null 2>&1 </dev/null &',
    '  fi',
    'fi',
    'exit 0',
    '',
  ].join('\n')
}

/** Static PowerShell rollback watchdog script for Windows NSIS; reads all parameters strictly from `OPENGIT_RB_*` env vars. */
export function buildWindowsWatchdogScript(): string {
  return [
    '$ErrorActionPreference = "Stop"',
    '',
    '$kind = $env:OPENGIT_RB_KIND',
    '$oldPid = if ([string]::IsNullOrWhiteSpace($env:OPENGIT_RB_OLD_PID)) { 0 } else { [int]$env:OPENGIT_RB_OLD_PID }',
    '$waitExitSec = if ([string]::IsNullOrWhiteSpace($env:OPENGIT_RB_WAIT_EXIT_SEC)) { 120.0 } else { [double]$env:OPENGIT_RB_WAIT_EXIT_SEC }',
    '$timeoutSec = if ([string]::IsNullOrWhiteSpace($env:OPENGIT_RB_TIMEOUT_SEC)) { 90.0 } else { [double]$env:OPENGIT_RB_TIMEOUT_SEC }',
    '$pollInterval = if ([string]::IsNullOrWhiteSpace($env:OPENGIT_RB_POLL_INTERVAL)) { 1.0 } else { [double]$env:OPENGIT_RB_POLL_INTERVAL }',
    '$pollMs = [int]($pollInterval * 1000)',
    'if ($pollMs -lt 50) { $pollMs = 50 }',
    '$installPath = $env:OPENGIT_RB_INSTALL_PATH',
    '$backupPath = $env:OPENGIT_RB_BACKUP_PATH',
    '$launchPath = $env:OPENGIT_RB_LAUNCH_PATH',
    '$manifestPath = $env:OPENGIT_RB_MANIFEST',
    '$manifestTimeout = $env:OPENGIT_RB_MANIFEST_TIMEOUT',
    '$manifestFailed = $env:OPENGIT_RB_MANIFEST_FAILED',
    '$cancelFile = $env:OPENGIT_RB_CANCEL',
    '$healthFile = $env:OPENGIT_RB_HEALTH',
    '$triggerFile = $env:OPENGIT_RB_TRIGGER',
    '$triggerPidFile = $env:OPENGIT_RB_TRIGGER_PID_FILE',
    '$logFile = $env:OPENGIT_RB_LOG',
    '$skipRelaunch = $env:OPENGIT_RB_SKIP_RELAUNCH',
    '',
    'function Test-ExistingPath([string]$targetPath) {',
    '  if ([string]::IsNullOrWhiteSpace($targetPath)) { return $false }',
    '  return (Test-Path -LiteralPath $targetPath)',
    '}',
    '',
    'function Write-Log([string]$msg) {',
    '  if (-not [string]::IsNullOrWhiteSpace($logFile)) {',
    '    try { Add-Content -LiteralPath $logFile -Value ("{0} {1}" -f (Get-Date -Format "o"), $msg) } catch {}',
    '  }',
    '}',
    '',
    'function Write-ManifestAtomic([string]$src) {',
    '  if (-not (Test-ExistingPath $src) -or [string]::IsNullOrWhiteSpace($manifestPath)) { return $false }',
    '  $tmp = "$manifestPath.tmp.$PID"',
    '  try {',
    '    Copy-Item -LiteralPath $src -Destination $tmp -Force',
    '    Move-Item -LiteralPath $tmp -Destination $manifestPath -Force',
    '    return $true',
    '  } catch {',
    '    if (Test-ExistingPath $tmp) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }',
    '    return $false',
    '  }',
    '}',
    '',
    'function Fail-Rollback([string]$msg) {',
    '  Write-Log "Rollback restore failed: $msg"',
    '  Write-ManifestAtomic $manifestFailed | Out-Null',
    '  exit 1',
    '}',
    '',
    'Write-Log "Watchdog started (kind=$kind, oldPid=$oldPid)"',
    '',
    'if ($oldPid -gt 0) {',
    '  $waitDeadline = (Get-Date).AddSeconds($waitExitSec)',
    '  while ($true) {',
    '    if ((Test-ExistingPath $cancelFile) -or (Test-ExistingPath $healthFile)) {',
    '      Write-Log "Cancelled or confirmed while waiting for old PID $oldPid"',
    '      exit 0',
    '    }',
    '    $proc = Get-Process -Id $oldPid -ErrorAction SilentlyContinue',
    '    if (-not $proc) { break }',
    '    if ((Get-Date) -ge $waitDeadline) {',
    '      Write-Log "Old PID $oldPid did not exit within wait limit; aborting watchdog safely"',
    '      exit 0',
    '    }',
    '    Start-Sleep -Milliseconds $pollMs',
    '  }',
    '  Write-Log "Old PID $oldPid exited"',
    '',
    '  $timeoutDeadline = (Get-Date).AddSeconds($timeoutSec)',
    '  while ((Get-Date) -lt $timeoutDeadline) {',
    '    if ((Test-ExistingPath $cancelFile) -or (Test-ExistingPath $healthFile)) {',
    '      Write-Log "Healthy startup or cancellation detected; exiting cleanly"',
    '      exit 0',
    '    }',
    '    if (Test-ExistingPath $triggerFile) {',
    '      Write-Log "Immediate rollback trigger detected"',
    '      break',
    '    }',
    '    Start-Sleep -Milliseconds $pollMs',
    '  }',
    '  if ((Test-ExistingPath $cancelFile) -or (Test-ExistingPath $healthFile)) {',
    '    Write-Log "Healthy startup or cancellation detected at deadline; exiting cleanly"',
    '    exit 0',
    '  }',
    '}',
    '',
    'if (Test-ExistingPath $triggerPidFile) {',
    '  try {',
    '    $trigPid = [int](Get-Content -LiteralPath $triggerPidFile -TotalCount 1).Trim()',
    '    $trigDeadline = (Get-Date).AddSeconds(10)',
    '    while ($trigPid -gt 0 -and (Get-Date) -lt $trigDeadline) {',
    '      if (-not (Get-Process -Id $trigPid -ErrorAction SilentlyContinue)) { break }',
    '      Start-Sleep -Milliseconds 250',
    '    }',
    '  } catch {}',
    '}',
    '',
    '$procDeadline = (Get-Date).AddSeconds(10)',
    'while ((Get-Date) -lt $procDeadline) {',
    '  $running = Get-Process -Name "opengit" -ErrorAction SilentlyContinue | Where-Object {',
    '    $installPath -and $_.Path -and $_.Path.StartsWith($installPath, [System.StringComparison]::OrdinalIgnoreCase)',
    '  }',
    '  if (-not $running) { break }',
    '  Start-Sleep -Milliseconds 500',
    '}',
    '',
    'if ((Test-ExistingPath $cancelFile) -or (Test-ExistingPath $healthFile)) {',
    '  Write-Log "Cancelled or confirmed before restore; exiting"',
    '  exit 0',
    '}',
    '',
    'if (-not (Test-ExistingPath $backupPath)) {',
    '  Fail-Rollback "backup missing at $backupPath"',
    '}',
    '',
    'if ([string]::IsNullOrWhiteSpace($installPath)) {',
    '  Fail-Rollback "install path is empty"',
    '}',
    '',
    'Write-Log "Restoring backup from $backupPath to $installPath"',
    '[System.IO.Directory]::CreateDirectory($installPath) | Out-Null',
    '$restored = $false',
    'for ($attempt = 1; $attempt -le 5; $attempt++) {',
    '  try {',
    '    & robocopy $backupPath $installPath /MIR /R:3 /W:1 | Out-Null',
    '    if ($LASTEXITCODE -lt 8) {',
    '      $restored = $true',
    '      break',
    '    }',
    '  } catch {}',
    '  try {',
    '    Copy-Item -Path (Join-Path ([System.Management.Automation.WildcardPattern]::Escape($backupPath)) "*") -Destination $installPath -Recurse -Force',
    '    $restored = $true',
    '    break',
    '  } catch {}',
    '  Start-Sleep -Seconds 1',
    '}',
    '',
    'if (-not $restored) {',
    '  Fail-Rollback "robocopy and Copy-Item failed after retries"',
    '}',
    '',
    '$srcManifest = if (Test-ExistingPath $triggerFile) { $triggerFile } else { $manifestTimeout }',
    'if (-not (Write-ManifestAtomic $srcManifest)) {',
    '  Fail-Rollback "could not write rolled-back manifest"',
    '}',
    'Write-Log "Rollback manifest updated; relaunching previous version (skip=$skipRelaunch)"',
    '',
    'Get-ChildItem -Path Env:OPENGIT_RB_* -ErrorAction SilentlyContinue | Remove-Item -ErrorAction SilentlyContinue',
    'if ($skipRelaunch -ne "1" -and $launchPath) {',
    '  Start-Process -FilePath $launchPath',
    '}',
    'exit 0',
    '',
  ].join('\r\n')
}

function spawnWatchdogScript(
  platform: NodeJS.Platform,
  scriptPath: string,
  env: Record<string, string>,
): number | undefined {
  const command = platform === 'win32' ? 'powershell.exe' : '/bin/sh'
  const args =
    platform === 'win32'
      ? ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', scriptPath]
      : [scriptPath]
  const child = spawn(command, args, {
    detached: true,
    stdio: 'ignore',
    env,
    windowsHide: true,
  })
  child.on('error', (error) => {
    log.warn('rollback watchdog process error', { command, error })
  })
  child.unref()
  return child.pid
}

/**
 * Trigger an immediate rollback during startup of a newly updated build when a
 * fatal JS/renderer error prevents the app from reaching healthy confirmation.
 */
export function triggerStartupRollback(
  configDir: string,
  currentVersion: string,
  errorOrReason: unknown,
  options: {
    spawnImmediate?: boolean
    platform?: NodeJS.Platform
    env?: NodeJS.ProcessEnv
    skipRelaunch?: boolean
    triggerPid?: number
    fs?: RollbackFs
  } = {},
): boolean {
  const rawFs = options.fs ?? getDefaultRawFs()
  const manifest = readRollbackManifest(configDir, rawFs)
  if (!manifest || manifest.status !== 'pending') return false
  if (normalizeVersion(currentVersion) === normalizeVersion(manifest.previousVersion)) return false

  const rollbackDir = path.join(configDir, UPDATE_ROLLBACK_DIR)
  const reason = reasonString(errorOrReason)
  const rolledBackManifest: UpdateRollbackManifest = {
    ...manifest,
    status: 'rolled-back',
    failedVersion: manifest.targetVersion,
    reason,
    rolledBackAt: Date.now(),
    notified: false,
  }

  writeFileAtomicSync(path.join(rollbackDir, TRIGGER_FILE), `${JSON.stringify(rolledBackManifest, null, 2)}\n`, undefined, rawFs)
  const trigPid = options.triggerPid ?? process.pid
  writeFileAtomicSync(path.join(rollbackDir, TRIGGER_PID_FILE), `${trigPid}\n`, undefined, rawFs)

  if (options.spawnImmediate !== false && (!manifest.watchdogPid || !isPidAlive(manifest.watchdogPid))) {
    const platform = options.platform ?? process.platform
    const scriptName = platform === 'win32' ? 'watchdog.ps1' : 'watchdog.sh'
    const scriptPath = path.join(rollbackDir, scriptName)
    if (!rawFs.existsSync(scriptPath)) {
      const content = platform === 'win32' ? buildWindowsWatchdogScript() : buildPosixWatchdogScript()
      writeFileAtomicSync(scriptPath, content, platform === 'win32' ? undefined : 0o755, rawFs)
    }
    const env = buildWatchdogEnv(options.env ?? process.env, manifest, {
      configDir,
      oldPid: 0,
      waitExitSec: 0,
      timeoutSec: 0,
      pollIntervalSec: DEFAULT_POLL_INTERVAL_SEC,
      skipRelaunch: Boolean(options.skipRelaunch),
    })
    try {
      spawnWatchdogScript(platform, scriptPath, env)
    } catch (error) {
      log.error('failed to spawn immediate rollback watchdog', { error })
    }
  }

  return true
}

async function copyMacBundle(src: string, dest: string, rawFs: RollbackFs): Promise<void> {
  await rawFs.promises.mkdir(path.dirname(dest), { recursive: true })
  await rawFs.promises.rm(dest, RECURSIVE_RM_OPTIONS)
  if (rawFs.existsSync('/usr/bin/ditto')) {
    await execFileAsync('/usr/bin/ditto', [src, dest])
    return
  }
  await rawFs.promises.cp(src, dest, { recursive: true, verbatimSymlinks: true })
}

async function createInstallBackup(target: InstallTarget, backupPath: string, rawFs: RollbackFs): Promise<void> {
  if (!rawFs.existsSync(target.installPath)) {
    throw new Error(`Installed application path does not exist: ${target.installPath}`)
  }
  if (target.kind === 'mac-app') {
    await copyMacBundle(target.installPath, backupPath, rawFs)
    if (!rawFs.existsSync(backupPath)) throw new Error('macOS bundle backup missing after copy')
    return
  }
  if (target.kind === 'appimage') {
    await rawFs.promises.mkdir(path.dirname(backupPath), { recursive: true })
    await rawFs.promises.copyFile(target.installPath, backupPath)
    await rawFs.promises.chmod(backupPath, 0o755).catch(() => undefined)
    if (!rawFs.existsSync(backupPath)) throw new Error('AppImage backup missing after copy')
    return
  }
  await rawFs.promises.mkdir(backupPath, { recursive: true })
  await rawFs.promises.cp(target.installPath, backupPath, { recursive: true, force: true })
  if (!rawFs.existsSync(backupPath)) throw new Error('Windows install directory backup missing after copy')
}

async function restoreInstallBackup(context: PendingInstallContext, rawFs: RollbackFs): Promise<void> {
  if (!rawFs.existsSync(context.backupPath)) {
    throw new Error(`Backup does not exist at ${context.backupPath}`)
  }

  if (context.kind === 'mac-app') {
    const execMarker = path.posix.join(context.installPath, 'Contents', 'MacOS')
    if (rawFs.existsSync(context.installPath) && rawFs.existsSync(execMarker) && rawFs.existsSync(context.launchPath)) {
      return
    }
    const stage = `${context.installPath}.restoring.${process.pid}`
    const broken = `${context.installPath}.failed.${process.pid}`
    await rawFs.promises.rm(stage, RECURSIVE_RM_OPTIONS)
    await rawFs.promises.rm(broken, RECURSIVE_RM_OPTIONS)
    await copyMacBundle(context.backupPath, stage, rawFs)
    if (rawFs.existsSync(context.installPath)) {
      await rawFs.promises.rename(context.installPath, broken)
    }
    try {
      await rawFs.promises.rename(stage, context.installPath)
    } catch (error) {
      if (rawFs.existsSync(broken) && !rawFs.existsSync(context.installPath)) {
        await rawFs.promises.rename(broken, context.installPath).catch(() => undefined)
      }
      await rawFs.promises.rm(stage, RECURSIVE_RM_OPTIONS).catch(() => undefined)
      throw error
    }
    await rawFs.promises.rm(broken, RECURSIVE_RM_OPTIONS).catch(() => undefined)
    return
  }

  if (context.kind === 'appimage') {
    let updatedPath = context.updatedInstallPath
    if (!updatedPath && rawFs.existsSync(context.updatedPathFile)) {
      updatedPath = rawFs.readFileSync(context.updatedPathFile, 'utf8').trim() || undefined
    }
    if (updatedPath && updatedPath !== context.installPath) {
      await rawFs.promises.rm(updatedPath, { force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined)
    }
    if (rawFs.existsSync(context.installPath) && !updatedPath) {
      return
    }
    const stage = `${context.installPath}.restoring.${process.pid}`
    await rawFs.promises.mkdir(path.dirname(context.installPath), { recursive: true })
    await rawFs.promises.copyFile(context.backupPath, stage)
    await rawFs.promises.chmod(stage, 0o755).catch(() => undefined)
    await rawFs.promises.rename(stage, context.installPath)
    return
  }

  // Windows NSIS: restore only when install dir or executable was removed/damaged.
  if (rawFs.existsSync(context.installPath) && rawFs.existsSync(context.launchPath)) {
    return
  }
  await rawFs.promises.mkdir(context.installPath, { recursive: true })
  await rawFs.promises.cp(context.backupPath, context.installPath, { recursive: true, force: true })
}

/** Build a rollback manager bound to `configDir` and the current platform install target. */
export function createUpdateRollbackManager(options: CreateUpdateRollbackManagerOptions): UpdateRollbackManager {
  const logTarget = options.log ?? log
  const rawFs = options.fs ?? getDefaultRawFs()
  const waitExitSec = options.waitExitSec ?? DEFAULT_WAIT_EXIT_SEC
  const timeoutSec = options.timeoutSec ?? DEFAULT_TIMEOUT_SEC
  const pollIntervalSec = options.pollIntervalSec ?? DEFAULT_POLL_INTERVAL_SEC
  const skipRelaunch = Boolean(options.skipRelaunch)
  const oldPid = options.oldPid ?? process.pid
  const rollbackDir = path.join(options.configDir, UPDATE_ROLLBACK_DIR)
  let activeCleanup: Promise<void> | null = null

  const cleanupRollbackDirAsync = (): Promise<void> => {
    if (activeCleanup) return activeCleanup
    const cleanup = rawFs.promises
      .rm(rollbackDir, RECURSIVE_RM_OPTIONS)
      .catch((error: unknown) => {
        logTarget.warn('failed to clean up rollback directory', { rollbackDir, error })
      })
      .finally(() => {
        if (activeCleanup === cleanup) {
          activeCleanup = null
        }
      })
    activeCleanup = cleanup
    return cleanup
  }

  return {
    async prepareInstall(input: { previousVersion: string; targetVersion: string }): Promise<PendingInstallContext> {
      const target = resolveInstallTarget({
        platform: options.platform,
        execPath: options.execPath,
        env: options.env,
      })
      if (!target) {
        throw new Error(`Cannot determine install location for rollback (${options.platform})`)
      }

      const previousVersion = normalizeVersion(input.previousVersion)
      const targetVersion = normalizeVersion(input.targetVersion)
      const backupName = target.kind === 'mac-app' ? path.posix.basename(target.installPath) : target.kind === 'appimage' ? path.posix.basename(target.installPath) : 'app'
      const backupPath = path.join(rollbackDir, BACKUP_SUBDIR, backupName)

      if (activeCleanup) {
        await activeCleanup.catch(() => undefined)
      }
      await rawFs.promises.rm(rollbackDir, RECURSIVE_RM_OPTIONS)
      await rawFs.promises.mkdir(path.join(rollbackDir, BACKUP_SUBDIR), { recursive: true })

      await createInstallBackup(target, backupPath, rawFs)

      const startedAt = Date.now()
      const baseManifest: UpdateRollbackManifest = {
        version: 1,
        status: 'pending',
        kind: target.kind,
        previousVersion,
        targetVersion,
        installPath: target.installPath,
        launchPath: target.launchPath,
        backupPath,
        startedAt,
      }

      const timeoutManifest: UpdateRollbackManifest = {
        ...baseManifest,
        status: 'rolled-back',
        failedVersion: targetVersion,
        reason: `Update to ${targetVersion} failed to start cleanly within ${timeoutSec}s and was rolled back to ${previousVersion}.`,
        rolledBackAt: startedAt,
        notified: false,
      }
      const failedManifest: UpdateRollbackManifest = {
        ...baseManifest,
        status: 'rollback-failed',
        failedVersion: targetVersion,
        reason: `Update to ${targetVersion} failed and automatic rollback to ${previousVersion} could not restore the application files.`,
        rolledBackAt: startedAt,
        notified: false,
      }

      await writeFileAtomic(path.join(rollbackDir, TIMEOUT_MANIFEST_FILE), `${JSON.stringify(timeoutManifest, null, 2)}\n`, undefined, rawFs)
      await writeFileAtomic(path.join(rollbackDir, FAILED_MANIFEST_FILE), `${JSON.stringify(failedManifest, null, 2)}\n`, undefined, rawFs)

      const scriptName = options.platform === 'win32' ? 'watchdog.ps1' : 'watchdog.sh'
      const scriptPath = path.join(rollbackDir, scriptName)
      const scriptContent = options.platform === 'win32' ? buildWindowsWatchdogScript() : buildPosixWatchdogScript()
      await writeFileAtomic(scriptPath, scriptContent, options.platform === 'win32' ? undefined : 0o755, rawFs)

      const watchdogEnv = buildWatchdogEnv(options.env, baseManifest, {
        configDir: options.configDir,
        oldPid,
        waitExitSec,
        timeoutSec,
        pollIntervalSec,
        skipRelaunch,
      })

      const watchdogPid = spawnWatchdogScript(options.platform, scriptPath, watchdogEnv)
      const manifest: UpdateRollbackManifest = {
        ...baseManifest,
        ...(watchdogPid !== undefined ? { watchdogPid } : {}),
      }
      await writeRollbackManifest(options.configDir, manifest, rawFs)

      return {
        manifest,
        rollbackDir,
        cancelPath: path.join(rollbackDir, CANCEL_FILE),
        updatedPathFile: path.join(rollbackDir, UPDATED_PATH_FILE),
        installPath: target.installPath,
        backupPath,
        launchPath: target.launchPath,
        kind: target.kind,
        targetVersion,
        previousVersion,
      }
    },

    noteUpdatedInstallPath(context: PendingInstallContext, newPath: string): void {
      context.updatedInstallPath = newPath
      try {
        writeFileAtomicSync(context.updatedPathFile, `${newPath}\n`, undefined, rawFs)
      } catch (error) {
        logTarget.warn('failed to record updated AppImage path', { newPath, error })
      }
    },

    async handleInstallFailure(
      context: PendingInstallContext,
      reason: string,
    ): Promise<{ restored: boolean; restoreError?: string }> {
      try {
        writeFileAtomicSync(context.cancelPath, '1\n', undefined, rawFs)
      } catch (error) {
        logTarget.warn('failed to write rollback cancel marker', { error })
      }

      let restored = true
      let restoreError: string | undefined
      try {
        await restoreInstallBackup(context, rawFs)
      } catch (error) {
        restored = false
        restoreError = reasonString(error)
        logTarget.error('failed to restore backup after install failure', { error })
      }

      const finalReason = restoreError ? `${reasonString(reason)} (restore also failed: ${restoreError})` : reasonString(reason)
      const nextManifest: UpdateRollbackManifest = {
        ...context.manifest,
        status: restored ? 'rolled-back' : 'rollback-failed',
        failedVersion: context.targetVersion,
        reason: finalReason,
        rolledBackAt: Date.now(),
        notified: true,
      }
      try {
        await writeRollbackManifest(options.configDir, nextManifest, rawFs)
      } catch (error) {
        logTarget.warn('failed to update rollback manifest after install failure', { error })
      }

      await rawFs.promises.rm(context.rollbackDir, RECURSIVE_RM_OPTIONS).catch((error: unknown) => {
        logTarget.warn('failed to clean up rollback directory after install failure', {
          rollbackDir: context.rollbackDir,
          error,
        })
      })
      return { restored, ...(restoreError ? { restoreError } : {}) }
    },

    reconcileOnStartup(currentVersion: string): StartupReconcileResult {
      const normalizedCurrent = normalizeVersion(currentVersion)
      const manifest = readRollbackManifest(options.configDir, rawFs)
      if (!manifest) {
        if (rawFs.existsSync(rollbackDir)) void cleanupRollbackDirAsync()
        return { kind: 'none' }
      }

      if (manifest.status === 'rolled-back') {
        if (rawFs.existsSync(rollbackDir)) void cleanupRollbackDirAsync()
        const failedVersion = manifest.failedVersion ?? manifest.targetVersion
        if (!manifest.notified) {
          try {
            writeRollbackManifestSync(options.configDir, { ...manifest, notified: true }, rawFs)
          } catch (error) {
            logTarget.warn('failed to mark rollback manifest as notified', { error })
          }
          return {
            kind: 'rolled-back',
            previousVersion: manifest.previousVersion,
            failedVersion,
            reason: manifest.reason,
            notify: true,
          }
        }
        return { kind: 'suppressed', failedVersion }
      }

      if (manifest.status === 'rollback-failed') {
        const failedVersion = manifest.failedVersion ?? manifest.targetVersion
        if (!manifest.notified) {
          try {
            writeRollbackManifestSync(options.configDir, { ...manifest, notified: true }, rawFs)
          } catch (error) {
            logTarget.warn('failed to mark rollback-failed manifest as notified', { error })
          }
          return {
            kind: 'rollback-failed',
            previousVersion: manifest.previousVersion,
            failedVersion,
            reason: manifest.reason,
            notify: true,
          }
        }
        return { kind: 'suppressed', failedVersion }
      }

      if (manifest.status === 'pending') {
        if (normalizedCurrent === normalizeVersion(manifest.previousVersion)) {
          try {
            writeFileAtomicSync(path.join(rollbackDir, CANCEL_FILE), '1\n', undefined, rawFs)
          } catch {
            // Best-effort cancellation before cleanup.
          }
          if (rawFs.existsSync(rollbackDir)) void cleanupRollbackDirAsync()
          const reason = `Update to ${manifest.targetVersion} did not complete — kept ${manifest.previousVersion}.`
          try {
            writeRollbackManifestSync(
              options.configDir,
              {
                ...manifest,
                status: 'rolled-back',
                failedVersion: manifest.targetVersion,
                reason,
                rolledBackAt: Date.now(),
                notified: true,
              },
              rawFs,
            )
          } catch (error) {
            logTarget.warn('failed to update stalled pending rollback manifest', { error })
          }
          return {
            kind: 'rolled-back',
            previousVersion: manifest.previousVersion,
            failedVersion: manifest.targetVersion,
            reason,
            notify: true,
          }
        }

        return {
          kind: 'pending-confirmation',
          previousVersion: manifest.previousVersion,
          targetVersion: manifest.targetVersion,
        }
      }

      // 'confirmed' or 'cancelled'
      if (rawFs.existsSync(rollbackDir)) void cleanupRollbackDirAsync()
      return { kind: 'none' }
    },

    async confirmHealthyStartup(currentVersion: string): Promise<void> {
      const manifest = readRollbackManifest(options.configDir, rawFs)
      if (!manifest || manifest.status !== 'pending') return
      if (normalizeVersion(currentVersion) === normalizeVersion(manifest.previousVersion)) return

      await writeFileAtomic(
        path.join(rollbackDir, HEALTH_FILE),
        `${JSON.stringify({ version: normalizeVersion(currentVersion), pid: process.pid, confirmedAt: Date.now() }, null, 2)}\n`,
        undefined,
        rawFs,
      )
      await writeRollbackManifest(
        options.configDir,
        {
          ...manifest,
          status: 'confirmed',
          confirmedAt: Date.now(),
        },
        rawFs,
      )
      // Remove only the large backup now; keep health.json until the next startup so the watchdog sees it.
      const backupDir = path.join(rollbackDir, BACKUP_SUBDIR)
      await rawFs.promises.rm(backupDir, RECURSIVE_RM_OPTIONS).catch((error: unknown) => {
        logTarget.warn('failed to clean up rollback backup', { backupDir, error })
      })
    },

    triggerStartupRollback(currentVersion: string, errorOrReason: unknown): boolean {
      return triggerStartupRollback(options.configDir, currentVersion, errorOrReason, {
        platform: options.platform,
        env: options.env,
        skipRelaunch,
        fs: rawFs,
      })
    },
  }
}
