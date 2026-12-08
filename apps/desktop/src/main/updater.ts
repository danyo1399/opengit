/**
 * Application auto-updater: background update checks, quiet downloads (when enabled),
 * detect-only GitHub Releases fallback for non-self-updating install formats, and
 * user-triggered installation via `electron-updater`.
 */
import { app } from 'electron'
import { existsSync, promises as fs, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import type { UpdateDisabledReason, UpdateState } from '../shared/types'
import { recordActivityError } from './activity'
import { logger, type Logger } from './log'
import { baseDataDir } from './profiles'
import { createUpdateRollbackManager, type PendingInstallContext, type UpdateRollbackManager } from './updateRollback'

const log = logger('updater')

export const GITHUB_OWNER = 'danyo1399'
export const GITHUB_REPO = 'opengit'
export const RELEASES_URL = `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`
export const UPDATER_CONFIG_FILE = 'updater.json'
/** Matches electron-builder's NSIS `UNINSTALL_FILENAME` (`Uninstall ${productName}.exe` from `apps/desktop/package.json`). */
export const WINDOWS_UNINSTALLER_FILENAME = 'Uninstall opengit.exe'

const INITIAL_CHECK_DELAY_MS = 30_000
const CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000
const FETCH_TIMEOUT_MS = 15_000
const PROGRESS_THROTTLE_MS = 250
const MAX_RELEASE_NOTES_LENGTH = 8000

export type UpdateMode = 'disabled' | 'full' | 'manual'

export interface UpdaterConfig {
  autoUpdate: boolean
}

export interface UpdaterLogger {
  debug(message: unknown): void
  info(message: unknown): void
  warn(message: unknown): void
  error(message: unknown): void
}

export interface AutoUpdaterInfo {
  version?: string
  releaseNotes?: unknown
}

export interface AutoUpdaterProgress {
  percent?: number
}

export interface AutoUpdaterLike {
  logger: UpdaterLogger | null
  autoDownload: boolean
  autoInstallOnAppQuit: boolean
  allowPrerelease: boolean
  allowDowngrade: boolean
  on(event: 'update-available', listener: (info: AutoUpdaterInfo) => void): unknown
  on(event: 'update-not-available', listener: (info: AutoUpdaterInfo) => void): unknown
  on(event: 'download-progress', listener: (progress: AutoUpdaterProgress) => void): unknown
  on(event: 'update-downloaded', listener: (info: AutoUpdaterInfo) => void): unknown
  on(event: 'appimage-filename-updated', listener: (newPath: string) => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
  checkForUpdates(): Promise<{ updateInfo?: AutoUpdaterInfo } | null | undefined>
  downloadUpdate(): Promise<unknown>
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void
}

export interface UpdaterHandle {
  start(): void
  stop(): void
  getState(): UpdateState
  setAutoUpdate(enabled: boolean): Promise<UpdateState>
  checkForUpdates(userInitiated?: boolean): Promise<UpdateState>
  downloadUpdate(userInitiated?: boolean): Promise<UpdateState>
  installUpdate(): Promise<void>
  confirmStartup(): Promise<void>
  reportStartupFailure(reason: string): Promise<void>
}

interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: string[]
  normalized: string
}

/** Parse a SemVer 2.0.0 string (allowing an optional leading `v`). */
export function parseSemver(raw: string): ParsedSemver | null {
  const cleaned = raw.trim().replace(/^[vV]/, '')
  const withoutBuild = cleaned.split('+')[0] ?? ''
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(withoutBuild)
  if (!match) return null
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return null
  const prereleaseRaw = match[4]
  const prerelease = prereleaseRaw ? prereleaseRaw.split('.') : []
  if (prerelease.some((part) => part.length === 0)) return null
  const normalized = prerelease.length > 0 ? `${major}.${minor}.${patch}-${prerelease.join('.')}` : `${major}.${minor}.${patch}`
  return { major, minor, patch, prerelease, normalized }
}

/** Whether `version` carries a SemVer prerelease tag (e.g. `0.2.0-beta.1`). */
export function isPrerelease(version: string): boolean {
  const parsed = parseSemver(version)
  return Boolean(parsed && parsed.prerelease.length > 0)
}

function compareParsedSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0
  if (a.prerelease.length === 0) return 1
  if (b.prerelease.length === 0) return -1

  const len = Math.max(a.prerelease.length, b.prerelease.length)
  for (let i = 0; i < len; i++) {
    const partA = a.prerelease[i]
    const partB = b.prerelease[i]
    if (partA === undefined) return -1
    if (partB === undefined) return 1
    if (partA === partB) continue
    const numA = /^\d+$/.test(partA)
    const numB = /^\d+$/.test(partB)
    if (numA && numB) {
      const nA = Number(partA)
      const nB = Number(partB)
      if (nA !== nB) return nA < nB ? -1 : 1
      continue
    }
    if (numA !== numB) return numA ? -1 : 1
    return partA < partB ? -1 : 1
  }
  return 0
}

/** Compare two SemVer strings (`-1`, `0`, `1`). Invalid versions sort below valid ones. */
export function compareSemver(a: string, b: string): number {
  const parsedA = parseSemver(a)
  const parsedB = parseSemver(b)
  if (!parsedA && !parsedB) return 0
  if (!parsedA) return -1
  if (!parsedB) return 1
  return compareParsedSemver(parsedA, parsedB)
}

/** True when both `candidate` and `current` are valid SemVer and `candidate > current`. */
export function isNewerVersion(candidate: string, current: string): boolean {
  const parsedCandidate = parseSemver(candidate)
  const parsedCurrent = parseSemver(current)
  if (!parsedCandidate || !parsedCurrent) return false
  return compareParsedSemver(parsedCandidate, parsedCurrent) > 0
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
}

function decodeEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (full, body: string) => {
    const lower = body.toLowerCase()
    if (lower in NAMED_ENTITIES) return NAMED_ENTITIES[lower]
    if (lower.startsWith('#x')) {
      const code = Number.parseInt(lower.slice(2), 16)
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : full
    }
    if (lower.startsWith('#')) {
      const code = Number.parseInt(lower.slice(1), 10)
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : full
    }
    return full
  })
}

function flattenNoteString(raw: string): string {
  let text = raw.replace(/\r\n?/g, '\n')
  // Convert block/line tags into readable line breaks before stripping markup.
  text = text
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:ul|ol)>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '\n• ')
    .replace(/<\/(?:p|div|h[1-6]|tr|blockquote|pre)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
  text = decodeEntities(text)
  // Simplify common Markdown formatting for plain-text presentation in the restart dialog.
  text = text
    .replace(/\[([^\]]+)\]\((?:https?:\/\/|mailto:)[^)]+\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*]\s+/gm, '• ')
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/__(.*?)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
  const lines = text.split('\n').map((line) => line.replace(/[ \t]+$/g, ''))
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

/**
 * Normalize `electron-updater` release notes (`string`, `Array<{ version, note }>`,
 * HTML from GitHub's Atom feed, or Markdown from the REST API) into clean plain text.
 */
export function flattenReleaseNotes(notes: unknown, maxLength = MAX_RELEASE_NOTES_LENGTH): string | undefined {
  if (notes === null || notes === undefined) return undefined
  let combined = ''
  if (typeof notes === 'string') {
    combined = flattenNoteString(notes)
  } else if (Array.isArray(notes)) {
    const sections: string[] = []
    for (const entry of notes) {
      if (!entry || typeof entry !== 'object') continue
      const record = entry as { version?: unknown; note?: unknown }
      const noteText = typeof record.note === 'string' ? flattenNoteString(record.note) : ''
      if (!noteText) continue
      const version = typeof record.version === 'string' && record.version.trim() ? `v${record.version.trim().replace(/^[vV]/, '')}` : ''
      sections.push(version ? `${version}\n${noteText}` : noteText)
    }
    combined = sections.join('\n\n')
  } else {
    return undefined
  }

  if (!combined) return undefined
  if (combined.length <= maxLength) return combined
  return `${combined.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`
}

/** Ensure manual release URLs point only to this repository on github.com. */
export function validateReleaseUrl(url: string | undefined): string {
  if (!url) return RELEASES_URL
  try {
    const parsed = new URL(url)
    if (
      parsed.protocol === 'https:' &&
      parsed.hostname.toLowerCase() === 'github.com' &&
      parsed.pathname.startsWith(`/${GITHUB_OWNER}/${GITHUB_REPO}/`)
    ) {
      return parsed.toString()
    }
  } catch {
    // Fall back below.
  }
  return RELEASES_URL
}

/**
 * Adapt `electron-updater` logger calls to opengit's `Logger`: `formatLine()` expects a
 * string message and runs `redact(message)`, so non-string inputs (`Error`, objects,
 * `undefined`) must be formatted safely rather than passed straight through.
 */
export function createUpdaterLogger(target: Logger): UpdaterLogger {
  const emit = (level: keyof Logger, message: unknown): void => {
    if (message instanceof Error) {
      target[level](message.message || message.name, { error: message })
      return
    }
    if (typeof message === 'string') {
      target[level](message)
      return
    }
    if (message === null || message === undefined) {
      target[level]('')
      return
    }
    if (typeof message === 'object') {
      let text = ''
      try {
        text = JSON.stringify(message)
      } catch {
        text = String(message)
      }
      target[level](text, { detail: message })
      return
    }
    target[level](String(message))
  }
  return {
    debug: (message) => emit('debug', message),
    info: (message) => emit('info', message),
    warn: (message) => emit('warn', message),
    error: (message) => emit('error', message),
  }
}

/** Read the app-wide updater preference from `baseDataDir()/updater.json`. Defaults to `true`. */
export function readUpdaterConfig(dir: string): UpdaterConfig {
  try {
    const raw = readFileSync(path.join(dir, UPDATER_CONFIG_FILE), 'utf8')
    const parsed = JSON.parse(raw) as { autoUpdate?: unknown } | null
    return { autoUpdate: typeof parsed?.autoUpdate === 'boolean' ? parsed.autoUpdate : true }
  } catch {
    return { autoUpdate: true }
  }
}

let configWrites: Promise<void> = Promise.resolve()

/** Persist the app-wide updater preference atomically into `dir/updater.json`. */
export function writeUpdaterConfig(dir: string, config: UpdaterConfig): Promise<void> {
  const nextWrite = configWrites.then(async () => {
    await fs.mkdir(dir, { recursive: true })
    const target = path.join(dir, UPDATER_CONFIG_FILE)
    const temp = path.join(dir, `${UPDATER_CONFIG_FILE}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`)
    await fs.writeFile(temp, `${JSON.stringify({ autoUpdate: Boolean(config.autoUpdate) }, null, 2)}\n`, 'utf8')
    await fs.rename(temp, target)
  })
  configWrites = nextWrite.catch(() => undefined)
  return nextWrite
}

export interface UpdateCapabilityInput {
  isPackaged: boolean
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
  resourcesPath: string
  execPath: string
  fileExists: (filePath: string) => boolean
}

/** Distinguish un-packaged dev runs from packaged builds disabled by an environment guard. */
export function detectUpdateDisabledReason(input: Pick<UpdateCapabilityInput, 'isPackaged' | 'env'>): UpdateDisabledReason | undefined {
  if (!input.isPackaged) return 'dev'
  if (
    input.env.OPENGIT_DISABLE_UPDATES === '1' ||
    input.env.OPENGIT_HIDDEN_WINDOW === '1' ||
    input.env.OPENGIT_MOCK_KEYCHAIN === '1' ||
    Boolean(input.env.OPENGIT_GALLERY)
  ) {
    return 'env'
  }
  return undefined
}

/** Determine whether the current build supports full auto-update, detect-only checks, or is disabled. */
export function detectUpdateCapability(input: UpdateCapabilityInput): UpdateMode {
  if (detectUpdateDisabledReason(input)) return 'disabled'

  const p = input.platform === 'win32' ? path.win32 : path.posix
  const hasAppUpdateYml = input.fileExists(p.join(input.resourcesPath, 'app-update.yml'))

  if (input.platform === 'darwin') {
    return hasAppUpdateYml ? 'full' : 'manual'
  }
  if (input.platform === 'win32') {
    const hasUninstaller = input.fileExists(p.join(p.dirname(input.execPath), WINDOWS_UNINSTALLER_FILENAME))
    return hasAppUpdateYml && hasUninstaller ? 'full' : 'manual'
  }
  if (Boolean(input.env.FLATPAK_ID) || input.fileExists('/.flatpak-info')) {
    return 'manual'
  }
  if (Boolean(input.env.APPIMAGE) && hasAppUpdateYml) {
    return 'full'
  }
  return 'manual'
}

interface GitHubReleasePayload {
  tag_name?: unknown
  draft?: unknown
  prerelease?: unknown
  body?: unknown
  html_url?: unknown
}

interface CachedReleaseEntry {
  etag: string
  release: { version: string; releaseNotes?: string; releaseUrl: string } | null
}

function parseReleaseCandidate(payload: unknown): { version: string; releaseNotes?: string; releaseUrl: string } | null {
  if (!payload || typeof payload !== 'object') return null
  const record = payload as GitHubReleasePayload
  if (record.draft === true || typeof record.tag_name !== 'string') return null
  const parsed = parseSemver(record.tag_name)
  if (!parsed) return null
  const htmlUrl = typeof record.html_url === 'string' ? record.html_url : undefined
  return {
    version: parsed.normalized,
    releaseNotes: flattenReleaseNotes(record.body),
    releaseUrl: validateReleaseUrl(htmlUrl),
  }
}

export interface UpdaterControllerDeps {
  mode: UpdateMode
  disabledReason?: UpdateDisabledReason
  currentVersion: string
  configDir: string
  broadcast: (state: UpdateState) => void
  onDownloadedChanged?: (downloaded: boolean) => void
  openExternal: (url: string) => Promise<void>
  recordError?: (input: { label: string; error: unknown; detail?: string }) => void
  rollback?: UpdateRollbackManager
  loadAutoUpdater?: () => AutoUpdaterLike
  fetchFn?: typeof fetch
  log?: Logger
  now?: () => number
  initialDelayMs?: number
  intervalMs?: number
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message || error.name
  return String(error)
}

function loadDefaultAutoUpdater(): AutoUpdaterLike {
  // electron-updater is CommonJS with dynamic require() calls for platform updaters;
  // load it lazily through createRequire so ESM dev/detect-only builds never import it.
  const require = createRequire(import.meta.url)
  const loaded = require('electron-updater') as { autoUpdater: AutoUpdaterLike }
  return loaded.autoUpdater
}

/** Build the main-process updater state machine with injectable side effects for unit testing. */
export function createUpdaterController(deps: UpdaterControllerDeps): UpdaterHandle {
  const logTarget = deps.log ?? log
  const now = deps.now ?? (() => Date.now())
  const fetchImpl = deps.fetchFn ?? globalThis.fetch
  const initialDelayMs = deps.initialDelayMs ?? INITIAL_CHECK_DELAY_MS
  const intervalMs = deps.intervalMs ?? CHECK_INTERVAL_MS
  const recordError =
    deps.recordError ??
    ((input: { label: string; error: unknown; detail?: string }) => {
      recordActivityError({ scope: 'application', label: input.label, detail: input.detail, error: input.error })
    })

  const readAutoUpdate = (): boolean => readUpdaterConfig(deps.configDir).autoUpdate
  const disabledReason: UpdateDisabledReason | undefined =
    deps.mode === 'disabled' ? (deps.disabledReason ?? 'dev') : undefined
  const disabledState = (autoUpdate: boolean, userInitiated?: boolean): UpdateState => ({
    status: 'disabled',
    autoUpdate,
    ...(disabledReason ? { disabledReason } : {}),
    ...(userInitiated ? { userInitiated: true } : {}),
  })

  let suppressedVersion: string | null = null
  let installInProgress = false
  let activeInstallContext: PendingInstallContext | null = null
  let activeInstallVersion: string | undefined = undefined

  let state: UpdateState =
    deps.mode === 'disabled'
      ? disabledState(readAutoUpdate())
      : {
          status: 'idle',
          autoUpdate: readAutoUpdate(),
          ...(deps.mode === 'manual' ? { manualOnly: true } : {}),
        }

  if (deps.mode !== 'disabled' && deps.rollback) {
    const reconciled = deps.rollback.reconcileOnStartup(deps.currentVersion)
    if (reconciled.kind === 'rolled-back') {
      suppressedVersion = reconciled.failedVersion
      const reason =
        reconciled.reason ??
        `Update to ${reconciled.failedVersion} failed — rolled back to ${reconciled.previousVersion}.`
      recordError({
        label: 'Auto-update rolled back',
        detail: `${reconciled.failedVersion} → ${reconciled.previousVersion}`,
        error: new Error(reason),
      })
      state = {
        status: 'rolled-back',
        autoUpdate: readAutoUpdate(),
        previousVersion: reconciled.previousVersion,
        failedVersion: reconciled.failedVersion,
        error: reason,
        userInitiated: true,
      }
    } else if (reconciled.kind === 'rollback-failed') {
      suppressedVersion = reconciled.failedVersion
      const reason =
        reconciled.reason ??
        `Update to ${reconciled.failedVersion} failed and automatic rollback could not restore ${reconciled.previousVersion}.`
      recordError({
        label: 'Auto-update rollback failed',
        detail: `${reconciled.failedVersion} → ${reconciled.previousVersion}`,
        error: new Error(reason),
      })
      state = {
        status: 'error',
        autoUpdate: readAutoUpdate(),
        version: reconciled.failedVersion,
        error: reason,
        userInitiated: true,
      }
    } else if (reconciled.kind === 'suppressed') {
      suppressedVersion = reconciled.failedVersion
    }
  }

  let autoUpdater: AutoUpdaterLike | null = null
  let initializedUpdater = false
  let started = false
  let initialTimer: NodeJS.Timeout | null = null
  let periodicTimer: NodeJS.Timeout | null = null

  let inFlightCheck: Promise<UpdateState> | null = null
  let checkUserInitiated = false
  let inFlightDownload: Promise<UpdateState> | null = null
  let downloadUserInitiated = false

  let lastProgressPercent = -1
  let lastProgressAt = 0

  let activeCheckResolveAvailable: ((info: AutoUpdaterInfo) => void) | null = null
  let activeCheckResolveNotAvailable: (() => void) | null = null
  let activeCheckReject: ((error: Error) => void) | null = null
  let activeDownloadResolve: ((info: AutoUpdaterInfo) => void) | null = null
  let activeDownloadReject: ((error: Error) => void) | null = null

  const etagCache = new Map<string, CachedReleaseEntry>()

  const setState = (next: UpdateState, emit = true): UpdateState => {
    const wasDownloaded = state.status === 'downloaded'
    const isDownloaded = next.status === 'downloaded'
    state = next
    if (wasDownloaded !== isDownloaded) {
      deps.onDownloadedChanged?.(isDownloaded)
    }
    if (emit) deps.broadcast(state)
    return state
  }

  const handleInstallFailure = async (error: unknown): Promise<void> => {
    if (!installInProgress) return
    installInProgress = false
    const pending = activeInstallContext
    const targetVersion = activeInstallVersion
    activeInstallContext = null
    activeInstallVersion = undefined

    const message = errorMessageOf(error)
    logTarget.warn('failed to install update', { error, targetVersion })

    let restored = true
    let finalMessage = message
    if (pending && deps.rollback) {
      const outcome = await deps.rollback.handleInstallFailure(pending, message)
      restored = outcome.restored
      if (!outcome.restored && outcome.restoreError) {
        finalMessage = `${message} (rollback restore also failed: ${outcome.restoreError})`
      }
      suppressedVersion = targetVersion ?? pending.targetVersion
    } else if (targetVersion) {
      suppressedVersion = targetVersion
    }

    recordError({ label: 'Install update', detail: targetVersion, error })
    if (!restored) {
      setState({
        status: 'error',
        autoUpdate: readAutoUpdate(),
        ...(targetVersion ? { version: targetVersion } : {}),
        error: finalMessage,
        userInitiated: true,
      })
      return
    }
    setState({
      status: 'rolled-back',
      autoUpdate: readAutoUpdate(),
      previousVersion: deps.currentVersion,
      ...(targetVersion ? { failedVersion: targetVersion } : {}),
      error: finalMessage,
      userInitiated: true,
    })
  }

  const ensureAutoUpdater = (): AutoUpdaterLike => {
    if (autoUpdater && initializedUpdater) return autoUpdater
    autoUpdater = (deps.loadAutoUpdater ?? loadDefaultAutoUpdater)()
    autoUpdater.logger = createUpdaterLogger(logTarget)
    autoUpdater.autoDownload = false
    autoUpdater.autoInstallOnAppQuit = false
    autoUpdater.allowPrerelease = isPrerelease(deps.currentVersion)
    autoUpdater.allowDowngrade = false

    autoUpdater.on('update-available', (info) => {
      activeCheckResolveAvailable?.(info)
    })
    autoUpdater.on('update-not-available', () => {
      activeCheckResolveNotAvailable?.()
    })
    autoUpdater.on('appimage-filename-updated', (newPath) => {
      if (installInProgress && activeInstallContext && deps.rollback) {
        deps.rollback.noteUpdatedInstallPath(activeInstallContext, newPath)
      }
    })
    autoUpdater.on('download-progress', (progress) => {
      if (state.status !== 'downloading') return
      const rawPercent = typeof progress.percent === 'number' && Number.isFinite(progress.percent) ? progress.percent : 0
      const percent = Math.min(100, Math.max(0, Math.round(rawPercent)))
      const currentNow = now()
      const shouldEmit =
        percent !== lastProgressPercent &&
        (lastProgressAt === 0 || percent === 100 || currentNow - lastProgressAt >= PROGRESS_THROTTLE_MS)
      if (!shouldEmit) return
      lastProgressPercent = percent
      lastProgressAt = currentNow
      setState({
        ...state,
        status: 'downloading',
        autoUpdate: state.autoUpdate,
        percent,
        userInitiated: downloadUserInitiated,
      })
    })
    autoUpdater.on('update-downloaded', (info) => {
      lastProgressPercent = -1
      lastProgressAt = 0
      const version = typeof info?.version === 'string' && info.version ? info.version : state.version
      const notes = flattenReleaseNotes(info?.releaseNotes) ?? state.releaseNotes
      if (activeDownloadResolve) {
        activeDownloadResolve(info)
      } else {
        setState({
          status: 'downloaded',
          autoUpdate: readAutoUpdate(),
          ...(version ? { version } : {}),
          ...(notes ? { releaseNotes: notes } : {}),
          percent: 100,
          userInitiated: downloadUserInitiated,
        })
      }
    })
    autoUpdater.on('error', (error) => {
      const err = error instanceof Error ? error : new Error(String(error))
      if (activeDownloadReject) {
        activeDownloadReject(err)
      } else if (activeCheckReject) {
        activeCheckReject(err)
      } else if (installInProgress) {
        void handleInstallFailure(err)
      } else {
        logTarget.error('autoUpdater error', { error: err })
      }
    })

    initializedUpdater = true
    return autoUpdater
  }

  const runManualCheck = async (): Promise<{ version: string; releaseNotes?: string; releaseUrl: string } | null> => {
    const prerelease = isPrerelease(deps.currentVersion)
    const url = prerelease
      ? `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases?per_page=20`
      : `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`

    const cached = etagCache.get(url)
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': `opengit/${deps.currentVersion}`,
    }
    if (cached?.etag) headers['If-None-Match'] = cached.etag

    const response = await fetchImpl(url, {
      headers,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })

    if (response.status === 304 && cached) {
      if (!cached.release || !isNewerVersion(cached.release.version, deps.currentVersion)) return null
      return cached.release
    }
    if (response.status === 404 && !prerelease) {
      etagCache.delete(url)
      return null
    }
    if (response.status === 403 || response.status === 429) {
      throw new Error('GitHub API rate limit exceeded. Please try again later.')
    }
    if (!response.ok) {
      throw new Error(`GitHub release check failed (HTTP ${response.status})`)
    }

    const body: unknown = await response.json()
    let best: { version: string; releaseNotes?: string; releaseUrl: string } | null = null

    if (prerelease) {
      if (Array.isArray(body)) {
        for (const item of body) {
          const candidate = parseReleaseCandidate(item)
          if (!candidate || !isNewerVersion(candidate.version, deps.currentVersion)) continue
          if (!best || compareSemver(candidate.version, best.version) > 0) best = candidate
        }
      }
    } else {
      const single = parseReleaseCandidate(body)
      if (single && (!body || (body as GitHubReleasePayload).prerelease !== true) && isNewerVersion(single.version, deps.currentVersion)) {
        best = single
      }
    }

    const etag = response.headers.get('etag')
    if (etag) etagCache.set(url, { etag, release: best })
    else etagCache.delete(url)
    return best
  }

  const downloadUpdateInternal = (userInitiated: boolean): Promise<UpdateState> => {
    if (inFlightDownload) {
      if (userInitiated && !downloadUserInitiated) {
        downloadUserInitiated = true
        if (state.status === 'downloading') {
          setState({ ...state, autoUpdate: readAutoUpdate(), userInitiated: true })
        }
      }
      return inFlightDownload
    }
    if (state.status === 'downloaded') {
      const next = setState({ ...state, autoUpdate: readAutoUpdate(), userInitiated })
      return Promise.resolve(next)
    }
    if (deps.mode !== 'full' || state.status !== 'available') {
      return Promise.resolve({ ...state, autoUpdate: readAutoUpdate() })
    }

    downloadUserInitiated = userInitiated
    lastProgressPercent = -1
    lastProgressAt = 0

    const version = state.version
    const releaseNotes = state.releaseNotes

    setState({
      status: 'downloading',
      autoUpdate: readAutoUpdate(),
      ...(version ? { version } : {}),
      ...(releaseNotes ? { releaseNotes } : {}),
      percent: 0,
      userInitiated: downloadUserInitiated,
    })

    const promise = (async (): Promise<UpdateState> => {
      try {
        const updater = ensureAutoUpdater()
        const info = await new Promise<AutoUpdaterInfo>((resolve, reject) => {
          let settled = false
          const cleanup = () => {
            activeDownloadResolve = null
            activeDownloadReject = null
          }
          activeDownloadResolve = (downloadedInfo) => {
            if (settled) return
            settled = true
            cleanup()
            resolve(downloadedInfo)
          }
          activeDownloadReject = (error) => {
            if (settled) return
            settled = true
            cleanup()
            reject(error)
          }
          updater.downloadUpdate().then(
            () => {
              if (settled) return
              settled = true
              cleanup()
              resolve({ version, releaseNotes })
            },
            (error: unknown) => {
              if (settled) return
              settled = true
              cleanup()
              reject(error instanceof Error ? error : new Error(String(error)))
            },
          )
        })

        const finalVersion = typeof info?.version === 'string' && info.version ? info.version : version
        const finalNotes = flattenReleaseNotes(info?.releaseNotes) ?? releaseNotes
        return setState({
          status: 'downloaded',
          autoUpdate: readAutoUpdate(),
          ...(finalVersion ? { version: finalVersion } : {}),
          ...(finalNotes ? { releaseNotes: finalNotes } : {}),
          percent: 100,
          userInitiated: downloadUserInitiated,
        })
      } catch (error) {
        const message = errorMessageOf(error)
        logTarget.warn('failed to download update', { error, userInitiated: downloadUserInitiated })
        if (!downloadUserInitiated) {
          return setState({
            status: 'idle',
            autoUpdate: readAutoUpdate(),
            userInitiated: false,
          })
        }
        recordError({ label: 'Download update', detail: version, error })
        return setState({
          status: 'error',
          autoUpdate: readAutoUpdate(),
          ...(version ? { version } : {}),
          ...(releaseNotes ? { releaseNotes } : {}),
          error: message,
          userInitiated: true,
        })
      } finally {
        inFlightDownload = null
      }
    })()

    inFlightDownload = promise
    return promise
  }

  const checkForUpdates = (userInitiated = true): Promise<UpdateState> => {
    if (deps.mode === 'disabled') {
      const current = setState(disabledState(readAutoUpdate(), userInitiated), userInitiated)
      return Promise.resolve(current)
    }

    if (state.status === 'downloading' || state.status === 'downloaded' || state.status === 'installing') {
      return Promise.resolve({ ...state, autoUpdate: readAutoUpdate() })
    }

    if (inFlightCheck) {
      if (userInitiated && !checkUserInitiated) {
        checkUserInitiated = true
        if (state.status === 'checking') {
          setState({ ...state, autoUpdate: readAutoUpdate(), userInitiated: true })
        }
      }
      return inFlightCheck
    }

    checkUserInitiated = userInitiated
    setState({
      status: 'checking',
      autoUpdate: readAutoUpdate(),
      ...(deps.mode === 'manual' ? { manualOnly: true } : {}),
      userInitiated: checkUserInitiated,
    })

    const promise = (async (): Promise<UpdateState> => {
      try {
        if (deps.mode === 'manual') {
          const found = await runManualCheck()
          const autoUpdate = readAutoUpdate()
          if (found) {
            return setState({
              status: 'available',
              autoUpdate,
              manualOnly: true,
              version: found.version,
              ...(found.releaseNotes ? { releaseNotes: found.releaseNotes } : {}),
              releaseUrl: found.releaseUrl,
              userInitiated: checkUserInitiated,
            })
          }
          return setState({
            status: 'up-to-date',
            autoUpdate,
            manualOnly: true,
            userInitiated: checkUserInitiated,
          })
        }

        const updater = ensureAutoUpdater()
        const outcome = await new Promise<{ available: boolean; info?: AutoUpdaterInfo }>((resolve, reject) => {
          let settled = false
          const cleanup = () => {
            activeCheckResolveAvailable = null
            activeCheckResolveNotAvailable = null
            activeCheckReject = null
          }
          activeCheckResolveAvailable = (info) => {
            if (settled) return
            settled = true
            cleanup()
            resolve({ available: true, info })
          }
          activeCheckResolveNotAvailable = () => {
            if (settled) return
            settled = true
            cleanup()
            resolve({ available: false })
          }
          activeCheckReject = (error) => {
            if (settled) return
            settled = true
            cleanup()
            reject(error)
          }
          updater.checkForUpdates().then(
            (result) => {
              if (settled) return
              settled = true
              cleanup()
              const info = result?.updateInfo
              if (info?.version && isNewerVersion(info.version, deps.currentVersion)) {
                resolve({ available: true, info })
              } else {
                resolve({ available: false })
              }
            },
            (error: unknown) => {
              if (settled) return
              settled = true
              cleanup()
              reject(error instanceof Error ? error : new Error(String(error)))
            },
          )
        })

        const autoUpdate = readAutoUpdate()
        if (!outcome.available || !outcome.info?.version) {
          return setState({
            status: 'up-to-date',
            autoUpdate,
            userInitiated: checkUserInitiated,
          })
        }

        const version = outcome.info.version.replace(/^[vV]/, '')
        const releaseNotes = flattenReleaseNotes(outcome.info.releaseNotes)
        const isSuppressed = Boolean(suppressedVersion && compareSemver(version, suppressedVersion) === 0)
        if (isSuppressed) {
          if (!checkUserInitiated) {
            return setState(
              {
                status: 'idle',
                autoUpdate,
                userInitiated: false,
              },
              false,
            )
          }
          return setState({
            status: 'available',
            autoUpdate,
            version,
            ...(releaseNotes ? { releaseNotes } : {}),
            userInitiated: true,
          })
        }

        const availableState = setState(
          {
            status: 'available',
            autoUpdate,
            version,
            ...(releaseNotes ? { releaseNotes } : {}),
            userInitiated: checkUserInitiated,
          },
          !autoUpdate,
        )

        if (autoUpdate) {
          // Kick off download immediately and resolve with the 'downloading' state so RPC callers don't block for minutes.
          void downloadUpdateInternal(checkUserInitiated)
          return { ...state }
        }
        return availableState
      } catch (error) {
        const message = errorMessageOf(error)
        logTarget.warn('failed to check for updates', { error, userInitiated: checkUserInitiated })
        if (!checkUserInitiated) {
          return setState({
            status: 'idle',
            autoUpdate: readAutoUpdate(),
            ...(deps.mode === 'manual' ? { manualOnly: true } : {}),
            userInitiated: false,
          })
        }
        recordError({ label: 'Check for updates', error })
        return setState({
          status: 'error',
          autoUpdate: readAutoUpdate(),
          ...(deps.mode === 'manual' ? { manualOnly: true } : {}),
          error: message,
          userInitiated: true,
        })
      } finally {
        inFlightCheck = null
      }
    })()

    inFlightCheck = promise
    return promise
  }

  return {
    start() {
      if (started || deps.mode === 'disabled') return
      started = true
      initialTimer = setTimeout(() => {
        initialTimer = null
        void checkForUpdates(false)
      }, initialDelayMs)
      initialTimer.unref?.()

      periodicTimer = setInterval(() => {
        void checkForUpdates(false)
      }, intervalMs)
      periodicTimer.unref?.()
    },

    stop() {
      started = false
      if (initialTimer) {
        clearTimeout(initialTimer)
        initialTimer = null
      }
      if (periodicTimer) {
        clearInterval(periodicTimer)
        periodicTimer = null
      }
    },

    getState(): UpdateState {
      const autoUpdate = readAutoUpdate()
      if (deps.mode === 'disabled') return disabledState(autoUpdate)
      return { ...state, autoUpdate }
    },

    async setAutoUpdate(enabled: boolean): Promise<UpdateState> {
      const previous = state.autoUpdate
      await writeUpdaterConfig(deps.configDir, { autoUpdate: enabled })
      if (deps.mode === 'disabled') {
        state = disabledState(enabled)
        return state
      }
      const isSuppressed = Boolean(
        state.version && suppressedVersion && compareSemver(state.version, suppressedVersion) === 0,
      )
      if (!previous && enabled && state.status === 'available' && !state.manualOnly && !isSuppressed) {
        void downloadUpdateInternal(false)
        return { ...state }
      }
      return setState({ ...state, autoUpdate: enabled, userInitiated: false })
    },

    checkForUpdates(userInitiated = true): Promise<UpdateState> {
      return checkForUpdates(userInitiated)
    },

    downloadUpdate(userInitiated = true): Promise<UpdateState> {
      return downloadUpdateInternal(userInitiated)
    },

    async installUpdate(): Promise<void> {
      if (installInProgress) return
      if (deps.mode === 'full' && state.status === 'downloaded') {
        const targetVersion = state.version ?? 'unknown'
        const releaseNotes = state.releaseNotes
        installInProgress = true
        activeInstallVersion = state.version
        setState({
          status: 'installing',
          autoUpdate: readAutoUpdate(),
          ...(state.version ? { version: state.version } : {}),
          ...(releaseNotes ? { releaseNotes } : {}),
          userInitiated: true,
        })

        if (deps.rollback) {
          try {
            activeInstallContext = await deps.rollback.prepareInstall({
              previousVersion: deps.currentVersion,
              targetVersion,
            })
          } catch (error) {
            installInProgress = false
            activeInstallVersion = undefined
            activeInstallContext = null
            const message = errorMessageOf(error)
            logTarget.warn('failed to prepare rollback backup before installing update', { error, targetVersion })
            recordError({ label: 'Install update', detail: state.version, error })
            setState({
              status: 'error',
              autoUpdate: readAutoUpdate(),
              ...(state.version ? { version: state.version } : {}),
              ...(releaseNotes ? { releaseNotes } : {}),
              error: `Could not back up current version before updating: ${message}`,
              userInitiated: true,
            })
            return
          }
        }

        try {
          ensureAutoUpdater().quitAndInstall(true, true)
        } catch (error) {
          await handleInstallFailure(error)
        }
        return
      }
      if (deps.mode === 'manual') {
        // Falls back to the repository's latest releases page if releaseUrl was not populated (e.g. direct trigger).
        await deps.openExternal(validateReleaseUrl(state.releaseUrl))
      }
    },

    async confirmStartup(): Promise<void> {
      if (deps.rollback) {
        await deps.rollback.confirmHealthyStartup(deps.currentVersion)
      }
    },

    async reportStartupFailure(reason: string): Promise<void> {
      if (deps.rollback) {
        deps.rollback.triggerStartupRollback(deps.currentVersion, reason)
      }
    },
  }
}

/** Create and start the default Electron updater controller wired to `baseDataDir()` and IPC broadcast. */
export function createDefaultUpdater(options: {
  broadcast: (state: UpdateState) => void
  onDownloadedChanged: (downloaded: boolean) => void
  openExternal: (url: string) => Promise<void>
}): UpdaterHandle {
  const capabilityInput = {
    isPackaged: app.isPackaged,
    platform: process.platform,
    env: process.env,
    resourcesPath: process.resourcesPath,
    execPath: process.execPath,
    fileExists: (filePath: string) => existsSync(filePath),
  }
  const mode = detectUpdateCapability(capabilityInput)
  const disabledReason = detectUpdateDisabledReason(capabilityInput)
  const configDir = baseDataDir()
  return createUpdaterController({
    mode,
    disabledReason,
    currentVersion: app.getVersion(),
    configDir,
    broadcast: options.broadcast,
    onDownloadedChanged: options.onDownloadedChanged,
    openExternal: options.openExternal,
    rollback:
      mode === 'full'
        ? createUpdateRollbackManager({
            configDir,
            platform: process.platform,
            execPath: process.execPath,
            env: process.env,
          })
        : undefined,
  })
}
