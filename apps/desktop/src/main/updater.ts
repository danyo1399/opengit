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
import { isLocalBuild } from './appIdentity'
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
  receiveReleaseCandidates: boolean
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
  setFeedURL?: (options: Record<string, unknown>) => void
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
  setReceiveReleaseCandidates(enabled: boolean): Promise<UpdateState>
  setOneClickUpdates(enabled: boolean): UpdateState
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

/** Whether `version` carries a SemVer prerelease tag (e.g. `0.2.0-rc.1`). */
export function isPrerelease(version: string): boolean {
  const parsed = parseSemver(version)
  return Boolean(parsed && parsed.prerelease.length > 0)
}

/** Whether `version` is a SemVer release candidate tag (`-rc` / `-rc.*`, case-insensitive). */
export function isReleaseCandidate(version: string): boolean {
  const parsed = parseSemver(version)
  return Boolean(parsed && parsed.prerelease.length > 0 && parsed.prerelease[0]?.toLowerCase() === 'rc')
}

/** Whether `version` is eligible under the RC opt-in preference (stable always; `-rc.*` only when opted in). */
export function isEligibleUpdateVersion(version: string, receiveReleaseCandidates: boolean): boolean {
  const parsed = parseSemver(version)
  if (!parsed) return false
  if (parsed.prerelease.length === 0) return true
  return receiveReleaseCandidates && isReleaseCandidate(version)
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

function releaseUrlForVersion(version: string): string {
  return validateReleaseUrl(`https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases/tag/v${version.replace(/^[vV]/, '')}`)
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

/** Read the app-wide updater preferences from `baseDataDir()/updater.json`. Defaults to `{ autoUpdate: true, receiveReleaseCandidates: false }`. */
export function readUpdaterConfig(dir: string): UpdaterConfig {
  try {
    const raw = readFileSync(path.join(dir, UPDATER_CONFIG_FILE), 'utf8')
    const parsed = JSON.parse(raw) as { autoUpdate?: unknown; receiveReleaseCandidates?: unknown } | null
    return {
      autoUpdate: typeof parsed?.autoUpdate === 'boolean' ? parsed.autoUpdate : true,
      receiveReleaseCandidates: typeof parsed?.receiveReleaseCandidates === 'boolean' ? parsed.receiveReleaseCandidates : false,
    }
  } catch {
    return { autoUpdate: true, receiveReleaseCandidates: false }
  }
}

let configWrites: Promise<unknown> = Promise.resolve()

/** Persist app-wide updater preferences atomically into `dir/updater.json`, preserving omitted fields. */
export function writeUpdaterConfig(dir: string, patch: Partial<UpdaterConfig>): Promise<UpdaterConfig> {
  const nextWrite = configWrites.then(async (): Promise<UpdaterConfig> => {
    const current = readUpdaterConfig(dir)
    const next: UpdaterConfig = {
      autoUpdate: patch.autoUpdate !== undefined ? Boolean(patch.autoUpdate) : current.autoUpdate,
      receiveReleaseCandidates:
        patch.receiveReleaseCandidates !== undefined ? Boolean(patch.receiveReleaseCandidates) : current.receiveReleaseCandidates,
    }
    await fs.mkdir(dir, { recursive: true })
    const target = path.join(dir, UPDATER_CONFIG_FILE)
    const temp = path.join(dir, `${UPDATER_CONFIG_FILE}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`)
    await fs.writeFile(temp, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
    await fs.rename(temp, target)
    return next
  })
  configWrites = nextWrite.catch(() => undefined)
  return nextWrite
}

export interface UpdateCapabilityInput {
  isPackaged: boolean
  isLocalBuild?: boolean
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
  resourcesPath: string
  execPath: string
  fileExists: (filePath: string) => boolean
}

/** Distinguish un-packaged or local development runs from packaged builds disabled by an environment guard. */
export function detectUpdateDisabledReason(input: Pick<UpdateCapabilityInput, 'isPackaged' | 'env' | 'isLocalBuild'>): UpdateDisabledReason | undefined {
  if (!input.isPackaged || input.isLocalBuild || input.env.OPENGIT_LOCAL_BUILD === '1') return 'dev'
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

export interface AtomReleaseEntry {
  tag: string
  title: string
  content: string
}

function unwrapAtomText(raw: string): string {
  const trimmed = raw.trim()
  const cdata = /^<!\[CDATA\[([\s\S]*?)\]\]>$/.exec(trimmed)
  if (cdata) return cdata[1] ?? ''
  return decodeEntities(raw)
}

function decodeTag(rawTag: string): string {
  try {
    return decodeURIComponent(rawTag)
  } catch {
    return rawTag
  }
}

/** Extract release entries from GitHub's `releases.atom` feed. */
export function parseAtomReleases(xml: string): AtomReleaseEntry[] {
  const entries: AtomReleaseEntry[] = []
  const entryRegex = /<entry\b[^>]*>([\s\S]*?)<\/entry>/gi
  for (let match = entryRegex.exec(xml); match !== null; match = entryRegex.exec(xml)) {
    const block = match[1] ?? ''
    let tag: string | null = null
    const linkRegex = /<link\b[^>]*>/gi
    for (let linkMatch = linkRegex.exec(block); linkMatch !== null; linkMatch = linkRegex.exec(block)) {
      const hrefAttr = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(linkMatch[0])
      const hrefRaw = hrefAttr?.[1] ?? hrefAttr?.[2]
      if (!hrefRaw) continue
      const href = decodeEntities(hrefRaw)
      const tagMatch = /\/tag\/([^/?#]+)$/.exec(href)
      if (tagMatch?.[1]) {
        tag = decodeTag(tagMatch[1])
        break
      }
    }
    if (!tag) continue
    const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(block)
    const contentMatch = /<content\b[^>]*>([\s\S]*?)<\/content>/i.exec(block)
    const title = titleMatch ? unwrapAtomText(titleMatch[1] ?? '').trim() : ''
    const rawContent = contentMatch ? unwrapAtomText(contentMatch[1] ?? '') : ''
    const content = rawContent.trim() === 'No content.' ? '' : rawContent
    entries.push({ tag, title, content })
  }
  return entries
}

/** Select the highest valid SemVer entry from `releases.atom` matching the RC opt-in policy. */
export function selectLatestAtomRelease(entries: readonly AtomReleaseEntry[], receiveReleaseCandidates: boolean): AtomReleaseEntry | null {
  let best: AtomReleaseEntry | null = null
  for (const entry of entries) {
    if (!isEligibleUpdateVersion(entry.tag, receiveReleaseCandidates)) continue
    if (!best || compareSemver(entry.tag, best.tag) > 0) best = entry
  }
  return best
}

export interface ProviderRuntimeOptionsLike {
  isUseMultipleRangeRequest: boolean
  platform: 'darwin' | 'linux' | 'win32'
  executor: unknown
}

export interface ProviderUpdateFileInfoLike {
  url: string
  sha2?: string
  sha512?: string
}

export interface ProviderPackageFileInfoLike {
  path: string
  size?: number
  blockMapSize?: number
  sha512: string
  isAdminRightsRequired?: boolean
}

export interface GitHubUpdateInfo {
  tag: string
  version: string
  files?: ProviderUpdateFileInfoLike[]
  path?: string
  sha2?: string
  sha512?: string
  releaseName?: string | null
  releaseNotes?: string | null
  packages?: Record<string, ProviderPackageFileInfoLike>
  [key: string]: unknown
}

export interface ResolvedUpdateFileInfoLike {
  url: URL
  info: ProviderUpdateFileInfoLike
  packageInfo?: ProviderPackageFileInfoLike
}

export interface ProviderBaseLike {
  readonly isUseMultipleRangeRequest: boolean
  getBlockMapFiles(baseUrl: URL, oldVersion: string, newVersion: string, oldBlockMapFileBaseUrl?: string | null): URL[] | Promise<URL[]>
  getDefaultChannelName(): string
  httpRequest(url: URL, headers?: Record<string, string> | null, cancellationToken?: unknown): Promise<string | null>
}

export type ProviderConstructorLike = abstract new (runtimeOptions: ProviderRuntimeOptionsLike) => ProviderBaseLike

export interface GitHubReleaseProviderOptions {
  owner?: string
  repo?: string
  receiveReleaseCandidates?: boolean
}

function newProviderUrl(pathname: string, baseUrl: URL): URL {
  const result = new URL(pathname, baseUrl)
  if (baseUrl.search) result.search = baseUrl.search
  return result
}

/** Resolve update artifact URLs and verify checksums matching `electron-updater`'s `Provider.resolveFiles`. */
export function resolveGitHubUpdateFiles(
  updateInfo: GitHubUpdateInfo,
  baseUrl: URL,
  pathTransformer: (p: string) => string = (p) => p,
): ResolvedUpdateFileInfoLike[] {
  const files: ProviderUpdateFileInfoLike[] =
    updateInfo.files != null && updateInfo.files.length > 0
      ? updateInfo.files
      : updateInfo.path != null
        ? [{ url: updateInfo.path, sha2: updateInfo.sha2, sha512: updateInfo.sha512 }]
        : []
  if (files.length === 0) {
    throw new Error(`No files provided for update ${updateInfo.version}`)
  }

  const result: ResolvedUpdateFileInfoLike[] = files.map((fileInfo) => {
    if (fileInfo.sha2 == null && fileInfo.sha512 == null) {
      throw new Error(`Update info for ${fileInfo.url} does not contain a sha256 or sha512 checksum`)
    }
    return {
      url: newProviderUrl(pathTransformer(fileInfo.url), baseUrl),
      info: fileInfo,
    }
  })

  const packages = updateInfo.packages
  const packageInfo = packages == null ? null : packages[process.arch] || packages.ia32
  if (packageInfo != null) {
    result[0].packageInfo = {
      ...packageInfo,
      path: newProviderUrl(pathTransformer(packageInfo.path), baseUrl).href,
    }
  }
  return result
}

/**
 * Build a custom `electron-updater` `Provider` subclass that fixes stock `GitHubProvider` bugs:
 * - Supports `-rc.*` → stable promotion (stock `GitHubProvider` hardcodes `["alpha", "beta"]`).
 * - Scans all `releases.atom` entries and picks highest SemVer (fixes interleaved stable hotfixes).
 * - Filters strictly to stable + `-rc.*` (never `-alpha.*`/`-beta.*`) and fetches `latest*.yml` directly.
 */
export function createGitHubReleaseProviderClass(
  BaseProvider: ProviderConstructorLike,
  helpers: { parseYaml?: (raw: string) => unknown; createCancellationToken?: () => unknown } = {},
) {
  const parseYaml = helpers.parseYaml ?? ((raw: string) => JSON.parse(raw) as unknown)
  return class GitHubReleaseProvider extends BaseProvider {
    private readonly owner: string
    private readonly repo: string
    private readonly receiveReleaseCandidates: boolean
    private readonly baseUrl = new URL('https://github.com/')

    constructor(options: GitHubReleaseProviderOptions, _updater: unknown, runtimeOptions: ProviderRuntimeOptionsLike) {
      super({
        ...runtimeOptions,
        // GitHub release downloads redirect to S3, which does not support multi-range requests.
        isUseMultipleRangeRequest: false,
      })
      this.owner = options.owner || GITHUB_OWNER
      this.repo = options.repo || GITHUB_REPO
      this.receiveReleaseCandidates = Boolean(options.receiveReleaseCandidates)
    }

    private get basePath(): string {
      return `/${this.owner}/${this.repo}/releases`
    }

    private getBaseDownloadPath(tag: string, fileName: string): string {
      return `${this.basePath}/download/${tag}/${fileName}`
    }

    async getLatestVersion(): Promise<GitHubUpdateInfo> {
      const cancellationToken = helpers.createCancellationToken?.()
      let tag: string | null = null
      let matchedEntry: AtomReleaseEntry | null = null

      if (this.receiveReleaseCandidates) {
        const feedUrl = newProviderUrl(`${this.basePath}.atom`, this.baseUrl)
        const feedXml = await this.httpRequest(
          feedUrl,
          { accept: 'application/xml, application/atom+xml, text/xml, */*' },
          cancellationToken,
        )
        if (!feedXml) {
          throw new Error(`No published versions on GitHub (${feedUrl})`)
        }
        const entries = parseAtomReleases(feedXml)
        matchedEntry = selectLatestAtomRelease(entries, true)
        tag = matchedEntry?.tag ?? null
        if (!tag) {
          throw new Error('No published versions on GitHub')
        }
      } else {
        const latestUrl = newProviderUrl(`${this.basePath}/latest`, this.baseUrl)
        const rawLatest = await this.httpRequest(latestUrl, { Accept: 'application/json' }, cancellationToken)
        if (!rawLatest) {
          throw new Error(`Unable to find latest version on GitHub (${latestUrl})`)
        }
        const releaseInfo = JSON.parse(rawLatest) as { tag_name?: unknown } | null
        const candidateTag = typeof releaseInfo?.tag_name === 'string' ? releaseInfo.tag_name : ''
        if (!candidateTag || !isEligibleUpdateVersion(candidateTag, false)) {
          throw new Error(`Unable to find a valid stable release on GitHub (${latestUrl})`)
        }
        tag = candidateTag
        const normalizedTarget = parseSemver(tag)?.normalized
        try {
          const feedXml = await this.httpRequest(
            newProviderUrl(`${this.basePath}.atom`, this.baseUrl),
            { accept: 'application/xml, application/atom+xml, text/xml, */*' },
            cancellationToken,
          )
          if (feedXml) {
            const entries = parseAtomReleases(feedXml)
            matchedEntry =
              entries.find((entry) => entry.tag === tag || (normalizedTarget && parseSemver(entry.tag)?.normalized === normalizedTarget)) ??
              null
          }
        } catch {
          // Release notes from the Atom feed are optional; do not fail stable updates if the feed request fails.
        }
      }

      const channelFile = `${this.getDefaultChannelName()}.yml`
      const channelFileUrl = newProviderUrl(this.getBaseDownloadPath(tag, channelFile), this.baseUrl)
      const rawManifest = await this.httpRequest(channelFileUrl, null, cancellationToken)
      if (rawManifest == null) {
        throw new Error(`Cannot find ${channelFile} in release ${tag} (${channelFileUrl})`)
      }
      const parsedManifest = parseYaml(rawManifest)
      if (!parsedManifest || typeof parsedManifest !== 'object' || typeof (parsedManifest as { version?: unknown }).version !== 'string') {
        throw new Error(`Cannot parse update info from ${channelFile} (${channelFileUrl})`)
      }

      const manifestVersion = (parsedManifest as { version: string }).version
      const result: Record<string, unknown> = { ...(parsedManifest as Record<string, unknown>) }
      if (result.releaseName == null && matchedEntry?.title) {
        result.releaseName = matchedEntry.title
      }
      if (result.releaseNotes == null && matchedEntry?.content) {
        result.releaseNotes = matchedEntry.content
      }
      return {
        ...result,
        version: manifestVersion,
        tag,
      }
    }

    resolveFiles(updateInfo: GitHubUpdateInfo): ResolvedUpdateFileInfoLike[] {
      return resolveGitHubUpdateFiles(updateInfo, this.baseUrl, (p) =>
        this.getBaseDownloadPath(updateInfo.tag, p.replace(/ /g, '-')),
      )
    }
  }
}

export interface UpdaterControllerDeps {
  mode: UpdateMode
  disabledReason?: UpdateDisabledReason
  oneClickUpdates?: boolean
  currentVersion: string
  configDir: string
  broadcast: (state: UpdateState) => void
  onDownloadedChanged?: (downloaded: boolean) => void
  openExternal: (url: string) => Promise<void>
  recordError?: (input: { label: string; error: unknown; detail?: string }) => void
  rollback?: UpdateRollbackManager
  loadAutoUpdater?: () => AutoUpdaterLike
  loadCustomProviderClass?: () => unknown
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

function loadDefaultElectronUpdater(): {
  autoUpdater: AutoUpdaterLike
  customProviderClass: unknown
} {
  // electron-updater is CommonJS with dynamic require() calls for platform updaters;
  // load it lazily through createRequire so ESM dev/detect-only builds never import it.
  const require = createRequire(import.meta.url)
  const electronUpdaterPath = require.resolve('electron-updater')
  const loaded = require(electronUpdaterPath) as {
    autoUpdater: AutoUpdaterLike
    Provider: ProviderConstructorLike
    CancellationToken: new () => unknown
  }
  const updaterRequire = createRequire(electronUpdaterPath)
  const jsYaml = updaterRequire('js-yaml') as { load: (raw: string) => unknown }
  const customProviderClass = createGitHubReleaseProviderClass(loaded.Provider, {
    parseYaml: (raw) => jsYaml.load(raw),
    createCancellationToken: () => new loaded.CancellationToken(),
  })
  return { autoUpdater: loaded.autoUpdater, customProviderClass }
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

  const readConfig = (): UpdaterConfig => readUpdaterConfig(deps.configDir)
  const disabledReason: UpdateDisabledReason | undefined =
    deps.mode === 'disabled' ? (deps.disabledReason ?? 'dev') : undefined
  const disabledState = (config: UpdaterConfig, userInitiated?: boolean): UpdateState => ({
    status: 'disabled',
    autoUpdate: config.autoUpdate,
    receiveReleaseCandidates: config.receiveReleaseCandidates,
    ...(disabledReason ? { disabledReason } : {}),
    ...(userInitiated ? { userInitiated: true } : {}),
  })
  const idleState = (config: UpdaterConfig): UpdateState => ({
    status: 'idle',
    autoUpdate: config.autoUpdate,
    receiveReleaseCandidates: config.receiveReleaseCandidates,
    ...(deps.mode === 'manual' ? { manualOnly: true } : {}),
    userInitiated: false,
  })

  let oneClickUpdates = Boolean(deps.oneClickUpdates)
  const isFullActive = (): boolean => deps.mode === 'full' && oneClickUpdates

  let suppressedVersion: string | null = null
  let installInProgress = false
  let activeInstallContext: PendingInstallContext | null = null
  let activeInstallVersion: string | undefined = undefined

  const initialConfig = readConfig()
  let state: UpdateState =
    deps.mode === 'disabled'
      ? disabledState(initialConfig)
      : {
          status: 'idle',
          autoUpdate: initialConfig.autoUpdate,
          receiveReleaseCandidates: initialConfig.receiveReleaseCandidates,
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
        autoUpdate: initialConfig.autoUpdate,
        receiveReleaseCandidates: initialConfig.receiveReleaseCandidates,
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
        autoUpdate: initialConfig.autoUpdate,
        receiveReleaseCandidates: initialConfig.receiveReleaseCandidates,
        version: reconciled.failedVersion,
        error: reason,
        userInitiated: true,
      }
    } else if (reconciled.kind === 'suppressed') {
      suppressedVersion = reconciled.failedVersion
    }
  }

  let autoUpdater: AutoUpdaterLike | null = null
  let customProviderClass: unknown = null
  let cachedDefaultUpdater: { autoUpdater: AutoUpdaterLike; customProviderClass: unknown } | null = null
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
    const config = readConfig()
    if (!restored) {
      setState({
        status: 'error',
        autoUpdate: config.autoUpdate,
        receiveReleaseCandidates: config.receiveReleaseCandidates,
        ...(targetVersion ? { version: targetVersion } : {}),
        error: finalMessage,
        userInitiated: true,
      })
      return
    }
    setState({
      status: 'rolled-back',
      autoUpdate: config.autoUpdate,
      receiveReleaseCandidates: config.receiveReleaseCandidates,
      previousVersion: deps.currentVersion,
      ...(targetVersion ? { failedVersion: targetVersion } : {}),
      error: finalMessage,
      userInitiated: true,
    })
  }

  const configureAutoUpdater = (updater: AutoUpdaterLike, receiveReleaseCandidates: boolean): void => {
    // Keep allowDowngrade false and avoid touching autoUpdater.channel (whose setter forces allowDowngrade = true).
    updater.allowPrerelease = receiveReleaseCandidates
    updater.allowDowngrade = false
    updater.setFeedURL?.({
      provider: 'custom',
      updateProvider: customProviderClass,
      owner: GITHUB_OWNER,
      repo: GITHUB_REPO,
      receiveReleaseCandidates,
    })
  }

  const ensureAutoUpdater = (): AutoUpdaterLike => {
    if (autoUpdater && initializedUpdater) return autoUpdater
    if (deps.loadAutoUpdater) {
      autoUpdater = deps.loadAutoUpdater()
      customProviderClass = deps.loadCustomProviderClass ? deps.loadCustomProviderClass() : class MockGitHubReleaseProvider {}
    } else {
      if (!cachedDefaultUpdater) cachedDefaultUpdater = loadDefaultElectronUpdater()
      autoUpdater = cachedDefaultUpdater.autoUpdater
      customProviderClass = deps.loadCustomProviderClass ? deps.loadCustomProviderClass() : cachedDefaultUpdater.customProviderClass
    }
    autoUpdater.logger = createUpdaterLogger(logTarget)
    autoUpdater.autoDownload = false
    autoUpdater.autoInstallOnAppQuit = false
    configureAutoUpdater(autoUpdater, readConfig().receiveReleaseCandidates)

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
      if (!isFullActive() || state.status !== 'downloading') return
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
        receiveReleaseCandidates: state.receiveReleaseCandidates,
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
        const config = readConfig()
        if (version && isPrerelease(version) && !config.receiveReleaseCandidates) {
          setState(idleState(config))
          return
        }
        if (!isFullActive()) {
          if (version && isEligibleUpdateVersion(version, config.receiveReleaseCandidates)) {
            setState({
              status: 'available',
              autoUpdate: config.autoUpdate,
              receiveReleaseCandidates: config.receiveReleaseCandidates,
              ...(deps.mode === 'manual' ? { manualOnly: true } : {}),
              version,
              ...(notes ? { releaseNotes: notes } : {}),
              releaseUrl: releaseUrlForVersion(version),
              userInitiated: false,
            })
            return
          }
          setState(idleState(config))
          return
        }
        setState({
          status: 'downloaded',
          autoUpdate: config.autoUpdate,
          receiveReleaseCandidates: config.receiveReleaseCandidates,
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

  const runManualCheck = async (
    receiveReleaseCandidates: boolean,
  ): Promise<{ version: string; releaseNotes?: string; releaseUrl: string } | null> => {
    const url = receiveReleaseCandidates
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
      if (
        !cached.release ||
        !isEligibleUpdateVersion(cached.release.version, receiveReleaseCandidates) ||
        !isNewerVersion(cached.release.version, deps.currentVersion)
      ) {
        return null
      }
      return cached.release
    }
    if (response.status === 404 && !receiveReleaseCandidates) {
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

    if (receiveReleaseCandidates) {
      if (Array.isArray(body)) {
        for (const item of body) {
          const candidate = parseReleaseCandidate(item)
          if (!candidate || !isEligibleUpdateVersion(candidate.version, true) || !isNewerVersion(candidate.version, deps.currentVersion)) {
            continue
          }
          if (!best || compareSemver(candidate.version, best.version) > 0) best = candidate
        }
      }
    } else {
      const single = parseReleaseCandidate(body)
      if (
        single &&
        (!body || (body as GitHubReleasePayload).prerelease !== true) &&
        isEligibleUpdateVersion(single.version, false) &&
        isNewerVersion(single.version, deps.currentVersion)
      ) {
        best = single
      }
    }

    const etag = response.headers.get('etag')
    if (etag) etagCache.set(url, { etag, release: best })
    else etagCache.delete(url)
    return best
  }

  const downloadUpdateInternal = (userInitiated: boolean): Promise<UpdateState> => {
    const startConfig = readConfig()
    if (inFlightDownload) {
      if (userInitiated && !downloadUserInitiated) {
        downloadUserInitiated = true
        if (state.status === 'downloading') {
          setState({
            ...state,
            autoUpdate: startConfig.autoUpdate,
            receiveReleaseCandidates: startConfig.receiveReleaseCandidates,
            userInitiated: true,
          })
        }
      }
      return inFlightDownload
    }
    if (state.status === 'downloaded') {
      const next = setState({
        ...state,
        autoUpdate: startConfig.autoUpdate,
        receiveReleaseCandidates: startConfig.receiveReleaseCandidates,
        userInitiated,
      })
      return Promise.resolve(next)
    }
    if (!isFullActive() || state.status !== 'available') {
      return Promise.resolve({
        ...state,
        autoUpdate: startConfig.autoUpdate,
        receiveReleaseCandidates: startConfig.receiveReleaseCandidates,
      })
    }

    downloadUserInitiated = userInitiated
    lastProgressPercent = -1
    lastProgressAt = 0

    const version = state.version
    const releaseNotes = state.releaseNotes

    setState({
      status: 'downloading',
      autoUpdate: startConfig.autoUpdate,
      receiveReleaseCandidates: startConfig.receiveReleaseCandidates,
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
        const latestConfig = readConfig()
        if (finalVersion && isPrerelease(finalVersion) && !latestConfig.receiveReleaseCandidates) {
          return setState(idleState(latestConfig))
        }
        if (!isFullActive()) {
          if (finalVersion && isEligibleUpdateVersion(finalVersion, latestConfig.receiveReleaseCandidates)) {
            return setState({
              status: 'available',
              autoUpdate: latestConfig.autoUpdate,
              receiveReleaseCandidates: latestConfig.receiveReleaseCandidates,
              ...(deps.mode === 'manual' ? { manualOnly: true } : {}),
              version: finalVersion,
              ...(finalNotes ? { releaseNotes: finalNotes } : {}),
              releaseUrl: releaseUrlForVersion(finalVersion),
              userInitiated: false,
            })
          }
          return setState(idleState(latestConfig))
        }
        return setState({
          status: 'downloaded',
          autoUpdate: latestConfig.autoUpdate,
          receiveReleaseCandidates: latestConfig.receiveReleaseCandidates,
          ...(finalVersion ? { version: finalVersion } : {}),
          ...(finalNotes ? { releaseNotes: finalNotes } : {}),
          percent: 100,
          userInitiated: downloadUserInitiated,
        })
      } catch (error) {
        const message = errorMessageOf(error)
        logTarget.warn('failed to download update', { error, userInitiated: downloadUserInitiated })
        const latestConfig = readConfig()
        if ((version && isPrerelease(version) && !latestConfig.receiveReleaseCandidates) || !downloadUserInitiated) {
          return setState(idleState(latestConfig))
        }
        recordError({ label: 'Download update', detail: version, error })
        return setState({
          status: 'error',
          autoUpdate: latestConfig.autoUpdate,
          receiveReleaseCandidates: latestConfig.receiveReleaseCandidates,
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
    const startConfig = readConfig()
    if (deps.mode === 'disabled') {
      const current = setState(disabledState(startConfig, userInitiated), userInitiated)
      return Promise.resolve(current)
    }

    if (state.status === 'downloading' || state.status === 'downloaded' || state.status === 'installing') {
      return Promise.resolve({
        ...state,
        autoUpdate: startConfig.autoUpdate,
        receiveReleaseCandidates: startConfig.receiveReleaseCandidates,
      })
    }

    if (inFlightCheck) {
      if (userInitiated && !checkUserInitiated) {
        checkUserInitiated = true
        if (state.status === 'checking') {
          setState({
            ...state,
            autoUpdate: startConfig.autoUpdate,
            receiveReleaseCandidates: startConfig.receiveReleaseCandidates,
            userInitiated: true,
          })
        }
      }
      return inFlightCheck
    }

    checkUserInitiated = userInitiated
    setState({
      status: 'checking',
      autoUpdate: startConfig.autoUpdate,
      receiveReleaseCandidates: startConfig.receiveReleaseCandidates,
      ...(deps.mode === 'manual' ? { manualOnly: true } : {}),
      userInitiated: checkUserInitiated,
    })

    const promise = (async (): Promise<UpdateState> => {
      try {
        if (!isFullActive()) {
          const found = await runManualCheck(startConfig.receiveReleaseCandidates)
          const config = readConfig()
          if (found) {
            if (!isEligibleUpdateVersion(found.version, config.receiveReleaseCandidates)) {
              return setState(idleState(config))
            }
            return setState({
              status: 'available',
              autoUpdate: config.autoUpdate,
              receiveReleaseCandidates: config.receiveReleaseCandidates,
              ...(deps.mode === 'manual' ? { manualOnly: true } : {}),
              version: found.version,
              ...(found.releaseNotes ? { releaseNotes: found.releaseNotes } : {}),
              releaseUrl: found.releaseUrl,
              userInitiated: checkUserInitiated,
            })
          }
          return setState({
            status: 'up-to-date',
            autoUpdate: config.autoUpdate,
            receiveReleaseCandidates: config.receiveReleaseCandidates,
            ...(deps.mode === 'manual' ? { manualOnly: true } : {}),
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

        const config = readConfig()
        if (!outcome.available || !outcome.info?.version) {
          return setState({
            status: 'up-to-date',
            autoUpdate: config.autoUpdate,
            receiveReleaseCandidates: config.receiveReleaseCandidates,
            userInitiated: checkUserInitiated,
          })
        }

        const version = outcome.info.version.replace(/^[vV]/, '')
        if (!isEligibleUpdateVersion(version, config.receiveReleaseCandidates)) {
          return setState(idleState(config))
        }

        const releaseNotes = flattenReleaseNotes(outcome.info.releaseNotes)
        const isSuppressed = Boolean(suppressedVersion && compareSemver(version, suppressedVersion) === 0)
        if (!isFullActive()) {
          if (isSuppressed && !checkUserInitiated) {
            return setState(idleState(config), false)
          }
          return setState({
            status: 'available',
            autoUpdate: config.autoUpdate,
            receiveReleaseCandidates: config.receiveReleaseCandidates,
            version,
            ...(releaseNotes ? { releaseNotes } : {}),
            releaseUrl: releaseUrlForVersion(version),
            userInitiated: checkUserInitiated,
          })
        }
        if (isSuppressed) {
          if (!checkUserInitiated) {
            return setState(idleState(config), false)
          }
          return setState({
            status: 'available',
            autoUpdate: config.autoUpdate,
            receiveReleaseCandidates: config.receiveReleaseCandidates,
            version,
            ...(releaseNotes ? { releaseNotes } : {}),
            userInitiated: true,
          })
        }

        const availableState = setState(
          {
            status: 'available',
            autoUpdate: config.autoUpdate,
            receiveReleaseCandidates: config.receiveReleaseCandidates,
            version,
            ...(releaseNotes ? { releaseNotes } : {}),
            userInitiated: checkUserInitiated,
          },
          !config.autoUpdate,
        )

        if (config.autoUpdate) {
          // Kick off download immediately and resolve with the 'downloading' state so RPC callers don't block for minutes.
          void downloadUpdateInternal(checkUserInitiated)
          return { ...state }
        }
        return availableState
      } catch (error) {
        const message = errorMessageOf(error)
        logTarget.warn('failed to check for updates', { error, userInitiated: checkUserInitiated })
        const config = readConfig()
        if (!checkUserInitiated) {
          return setState(idleState(config))
        }
        recordError({ label: 'Check for updates', error })
        return setState({
          status: 'error',
          autoUpdate: config.autoUpdate,
          receiveReleaseCandidates: config.receiveReleaseCandidates,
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
      const config = readConfig()
      if (deps.mode === 'disabled') return disabledState(config)
      return { ...state, autoUpdate: config.autoUpdate, receiveReleaseCandidates: config.receiveReleaseCandidates }
    },

    async setAutoUpdate(enabled: boolean): Promise<UpdateState> {
      const previous = state.autoUpdate
      const config = await writeUpdaterConfig(deps.configDir, { autoUpdate: enabled })
      if (deps.mode === 'disabled') {
        state = disabledState(config)
        return state
      }
      const isSuppressed = Boolean(
        state.version && suppressedVersion && compareSemver(state.version, suppressedVersion) === 0,
      )
      if (!previous && config.autoUpdate && isFullActive() && state.status === 'available' && !isSuppressed) {
        void downloadUpdateInternal(false)
        return { ...state }
      }
      return setState({
        ...state,
        autoUpdate: config.autoUpdate,
        receiveReleaseCandidates: config.receiveReleaseCandidates,
        userInitiated: false,
      })
    },

    async setReceiveReleaseCandidates(enabled: boolean): Promise<UpdateState> {
      const previous = state.receiveReleaseCandidates
      const config = await writeUpdaterConfig(deps.configDir, { receiveReleaseCandidates: enabled })
      if (deps.mode === 'disabled') {
        state = disabledState(config)
        return state
      }
      if (deps.mode === 'full' && autoUpdater && initializedUpdater) {
        configureAutoUpdater(autoUpdater, config.receiveReleaseCandidates)
      }
      if (!config.receiveReleaseCandidates) {
        const hasPendingPrerelease =
          (state.status === 'available' || state.status === 'downloaded' || state.status === 'downloading') &&
          Boolean(state.version && isPrerelease(state.version))
        if (hasPendingPrerelease) {
          return setState(idleState(config))
        }
        return setState({
          ...state,
          autoUpdate: config.autoUpdate,
          receiveReleaseCandidates: false,
          userInitiated: false,
        })
      }
      if (!previous && state.status !== 'checking' && state.status !== 'downloading' && state.status !== 'downloaded' && state.status !== 'installing') {
        void checkForUpdates(false)
        return { ...state }
      }
      return setState({
        ...state,
        autoUpdate: config.autoUpdate,
        receiveReleaseCandidates: true,
        userInitiated: false,
      })
    },

    setOneClickUpdates(enabled: boolean): UpdateState {
      const nextEnabled = Boolean(enabled)
      if (nextEnabled === oneClickUpdates) return state
      oneClickUpdates = nextEnabled
      if (deps.mode !== 'full') return state
      const config = readConfig()
      if (!oneClickUpdates) {
        if (state.status === 'downloading' || state.status === 'downloaded' || state.status === 'available') {
          if (state.version && isEligibleUpdateVersion(state.version, config.receiveReleaseCandidates)) {
            return setState({
              status: 'available',
              autoUpdate: config.autoUpdate,
              receiveReleaseCandidates: config.receiveReleaseCandidates,
              version: state.version,
              ...(state.releaseNotes ? { releaseNotes: state.releaseNotes } : {}),
              releaseUrl: validateReleaseUrl(state.releaseUrl ?? releaseUrlForVersion(state.version)),
              userInitiated: false,
            })
          }
          return setState(idleState(config))
        }
        return state
      }
      if (inFlightDownload) return state
      if (state.status === 'available') {
        setState(idleState(config), false)
        void checkForUpdates(false)
        return { ...state }
      }
      if (inFlightCheck) {
        void inFlightCheck.finally(() => {
          if (isFullActive() && !inFlightDownload && state.status === 'available') {
            setState(idleState(readConfig()), false)
            void checkForUpdates(false)
          }
        })
      }
      return state
    },

    checkForUpdates(userInitiated = true): Promise<UpdateState> {
      return checkForUpdates(userInitiated)
    },

    downloadUpdate(userInitiated = true): Promise<UpdateState> {
      return downloadUpdateInternal(userInitiated)
    },

    async installUpdate(): Promise<void> {
      if (installInProgress) return
      if (isFullActive() && state.status === 'downloaded') {
        const targetVersion = state.version ?? 'unknown'
        const releaseNotes = state.releaseNotes
        installInProgress = true
        activeInstallVersion = state.version
        const startConfig = readConfig()
        setState({
          status: 'installing',
          autoUpdate: startConfig.autoUpdate,
          receiveReleaseCandidates: startConfig.receiveReleaseCandidates,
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
            const failConfig = readConfig()
            setState({
              status: 'error',
              autoUpdate: failConfig.autoUpdate,
              receiveReleaseCandidates: failConfig.receiveReleaseCandidates,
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
      if (deps.mode === 'manual' || !oneClickUpdates) {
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
  oneClickUpdates?: boolean
}): UpdaterHandle {
  const capabilityInput = {
    isPackaged: app.isPackaged,
    isLocalBuild: isLocalBuild(),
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
    oneClickUpdates: options.oneClickUpdates,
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
