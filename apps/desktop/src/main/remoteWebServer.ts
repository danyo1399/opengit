/**
 * Built-in loopback-only HTTP + SSE server for the Remote Web Bots interface.
 *
 * Security invariants:
 * - Binds strictly to `127.0.0.1` (no LAN / `0.0.0.0` binding in v1).
 * - Disabled by default; lifecycle owned by `startApi()` / `ApiHandle.shutdown()`.
 * - Single revocable 256-bit API key per profile stored as scrypt hash + salt
 *   in `<profileDataDir>/remote-access.json` (`0600`), verified in constant time.
 * - Opaque 256-bit session tokens stored only as SHA-256 hashes with 30-day
 *   sliding expiry; cookie is `HttpOnly; SameSite=Lax; Path=/` (and `Secure` +
 *   `__Host-` prefix over HTTPS / trusted forwarded HTTPS proto).
 * - Same-origin CSRF validation, zero CORS headers, strict CSP + security
 *   headers, `Cache-Control: no-store` on `/api/*`, bounded request bodies,
 *   sanitized errors, and no local filesystem paths in web DTOs.
 */
import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { promises as fs } from 'node:fs'
import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import path from 'node:path'
import type { TLSSocket } from 'node:tls'
import type { AgentApproval, AgentAttachment, MessageQuote } from '../shared/agentChat'
import type { BotsApi, McpApi, RemoteWebApi } from '../shared/api'
import { validateBotInstructions } from '../shared/botTemplates'
import {
  BOT_ATTACHMENTS_DIR_NAME,
  BOT_AVATAR_MAX_BYTES,
  BotTeamCardError,
  classifyAttachmentKind,
  inferMimeTypeFromName,
  isBuiltinBotGroupId,
  isValidBotAvatarColor,
  isValidBotAvatarImageVersion,
  isValidBotAvatarKind,
  isValidBotGroupId,
  isValidBotId,
  isValidBotKnowledgeKind,
  memoryContentError,
  memoryTitleError,
  parseMessageQuote,
  sanitizeAttachmentFilename,
  skillContentError,
  skillNameError,
  TeamNameConflictError,
  validateBotAvatarEmoji,
  validateMemoryTag,
  validateSkillDescription,
  type BotAttachmentKind,
  type BotTeamEventFilter,
  type BotKnowledgeListOptions,
  type CreateBotInput,
  type UpdateBotInput,
} from '../shared/bots'
import { resolveBotAvatarImageFile } from './botAvatar'
import {
  DEFAULT_REMOTE_WEB_SETTINGS,
  REMOTE_WEB_API_KEY_PREFIX,
  REMOTE_WEB_COOKIE_NAME,
  REMOTE_WEB_CSRF_HEADER,
  REMOTE_WEB_HOST,
  REMOTE_WEB_HOST_COOKIE_NAME,
  REMOTE_WEB_MAX_JSON_BODY_BYTES,
  REMOTE_WEB_MAX_LOGIN_BODY_BYTES,
  REMOTE_WEB_MAX_UPLOAD_BYTES,
  REMOTE_WEB_SESSION_RENEWAL_INTERVAL_MS,
  REMOTE_WEB_SESSION_TTL_MS,
  REMOTE_WEB_SSE_HEARTBEAT_MS,
  normalizeRemoteWebPort,
  sanitizeAttachmentForWeb,
  sanitizeBotTeamDetailForWeb,
  sanitizeBotTeamCardsLiveEventForWeb,
  sanitizeBotTeamLiveEventForWeb,
  sanitizeBotSkillInclusionForRemoteWeb,
  sanitizeBotSummaryForWeb,
  sanitizeBotTaskCancelResultForWeb,
  sanitizeBotTasksChangedForWeb,
  sanitizeBotTasksListForWeb,
  sanitizeBotTaskSummaryForWeb,
  sanitizeChatEventForWeb,
  sanitizeDegradedInfoForWeb,
  sanitizeErrorForWeb,
  sanitizeExternalSkillForRemoteWeb,
  sanitizeExternalSourceForRemoteWeb,
  sanitizeLibraryAttachmentForRemoteWeb,
  sanitizeManagedSkillForRemoteWeb,
  sanitizeMcpServersForWeb,
  sanitizeNotificationForRemoteWeb,
  sanitizeNotificationsChangedForRemoteWeb,
  sanitizeTranscriptForWeb,
  sanitizeTranscriptPageForWeb,
  sanitizeWorkflowDetailForWeb,
  sanitizeWorkflowRunDetailForWeb,
  sanitizeWorkflowSummaryForWeb,
  stripLocalPathsFromText,
  type RemoteWebBotDetailResponse,
  type RemoteWebBotListResponse,
  type RemoteWebGenerateKeyResult,
  type RemoteWebNotificationsListResponse,
  type RemoteWebPushDeviceStateResponse,
  type RemoteWebPushDeviceSummary,
  type RemoteWebPushDevicesListResult,
  type RemoteWebPushPreferencesResponse,
  type RemoteWebSessionResponse,
  type RemoteWebSettings,
  type RemoteWebSkillLibraryDetailResponse,
  type RemoteWebSkillLibraryListResponse,
  type RemoteWebSseEventMap,
  type RemoteWebStatus,
  type RemoteWebUploadedAttachment,
} from '../shared/remoteWeb'
import {
  isValidBotSkillInclusionMode,
  isValidSharedSkillSourceKind,
  type SharedSkillSourceKind,
} from '../shared/skillLibrary'
import { profileSkillAttachmentsDir } from './profileSkillAttachmentStore'
import { validReasoningEffort } from '../shared/settings'
import { isBotTaskKind, isBotTaskStatus, type BotTaskKind, type BotTaskStatus } from '../shared/botTasks'
import { safeRoutineTimezone } from '../shared/routines'
import { MESSAGE_COLLAPSE_MAX_LINES, normalizeMessageCollapseMaxLines } from '../shared/messageCollapse'
import { DEFAULT_USER_CONTEXT_TIMEZONE } from '../shared/userContext'
import type { BotCardRecurrence } from '../shared/botCards'
import {
  isValidNotificationId,
  unreadNotificationCount,
  type NotificationCategorySettings,
} from '../shared/notifications'
import type { AiModelRef, ThemeId } from '../shared/types'
import type { WorkflowRunRecord, WorkflowsApi } from '../shared/workflows'
import { recordActivity, recordActivityError } from './activity'
import { MAX_ATTACHMENTS } from './agentAttachments'
import type { AppNotificationsService } from './appNotifications'
import type { EventBus, Unsubscribe } from './events'
import { mimeTypeForPath } from './liveServer'
import { logger } from './log'
import type { WebPushService } from './webPush'

const log = logger('remoteWeb')

const STORE_FILENAME = 'remote-access.json'
const STAGING_DIR_NAME = '.remote-web-staging'
const STORE_VERSION = 1

const SCRYPT_N = 16384
const SCRYPT_R = 8
const SCRYPT_P = 1
const SCRYPT_KEYLEN = 64

const MAX_SESSIONS = 50
const MAX_STAGED_UPLOADS_PER_SESSION = MAX_ATTACHMENTS * 2
const UPLOAD_TTL_MS = 30 * 60 * 1000
const UPLOAD_PRUNE_INTERVAL_MS = 5 * 60 * 1000

const DEFAULT_RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000
const DEFAULT_RATE_LIMIT_MAX_IP_FAILURES = 5
const DEFAULT_RATE_LIMIT_BASE_LOCKOUT_MS = 30 * 1000
const DEFAULT_RATE_LIMIT_MAX_LOCKOUT_MS = 15 * 60 * 1000
const DEFAULT_RATE_LIMIT_MAX_GLOBAL_FAILURES = 30

const SAFE_INLINE_IMAGE_MIMES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
])

const DANGEROUS_DOWNLOAD_MIMES: ReadonlySet<string> = new Set([
  'text/html',
  'application/xhtml+xml',
  'image/svg+xml',
  'text/javascript',
  'application/javascript',
  'application/ecmascript',
  'text/xml',
  'application/xml',
])

const BASE_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "object-src 'none'",
  "form-action 'self'",
].join('; ')

interface StoredApiKey {
  salt: string
  hash: string
  params: {
    N: number
    r: number
    p: number
    keylen: number
  }
  createdAt: number
}

interface StoredSession {
  id: string
  tokenHash: string
  createdAt: number
  lastUsedAt: number
  expiresAt: number
  userAgent?: string
}

interface StoredRemoteAccessFile {
  version: number
  apiKey: StoredApiKey | null
  sessions: StoredSession[]
}

interface SseClient {
  sessionId: string
  tokenHash: string
  res: ServerResponse
  heartbeat: ReturnType<typeof setInterval>
}

interface StagedUpload {
  uploadId: string
  sessionId: string
  botId: string
  name: string
  mimeType: string
  sizeBytes: number
  kind: BotAttachmentKind
  dirPath: string
  filePath: string
  createdAt: number
}

interface IpRateLimitState {
  failures: number[]
  lockoutCount: number
  lockedUntil: number
}

export interface RemoteWebRateLimitOptions {
  windowMs?: number
  maxIpFailures?: number
  baseLockoutMs?: number
  maxLockoutMs?: number
  maxGlobalFailures?: number
}

type OptionalRemoteBotsApiMethods =
  | 'attachCliTerminal'
  | 'detachCliTerminal'
  | 'writeCliTerminal'
  | 'resizeCliTerminal'
  | 'newConversation'
  | 'listSkillLibrary'
  | 'getLibrarySkillDetail'
  | 'getLibraryAttachment'
  | 'saveLibrarySkill'
  | 'setLibrarySkillIncludeInAllBots'
  | 'getLibrarySkillDeleteImpact'
  | 'deleteLibrarySkill'
  | 'listBotSkillInclusions'
  | 'setBotSkillInclusion'
  | 'copyBotSkillToLibrary'
  | 'duplicateLibrarySkillToBot'
  | 'removeBotSkillAmendment'
  | 'listExternalSkillSources'
  | 'addExternalSkillSource'
  | 'setExternalSkillSourceEnabled'
  | 'removeExternalSkillSource'
  | 'rescanExternalSkillSources'
  | 'pickExternalSkillSourceFolder'
  | 'listTasks'
  | 'getTask'
  | 'cancelTask'
  | 'saveMemory'
  | 'listMemoryTags'
  | 'createMemoryTag'
  | 'renameMemoryTag'
  | 'deleteMemoryTag'
  | 'assignMemoryTag'
  | 'removeMemoryTag'
  | 'setAdminAccess'
  | 'setDisabled'
  | 'listTeamBoards'
  | 'getTeamBoard'
  | 'listTeamCards'
  | 'getTeamCard'
  | 'getTeamCardHistory'
  | 'createTeamBoard'
  | 'updateTeamBoard'
  | 'setTeamBoardArchived'
  | 'createTeamColumn'
  | 'updateTeamColumn'
  | 'moveTeamColumn'
  | 'setTeamColumnArchived'
  | 'createTeamLabel'
  | 'updateTeamLabel'
  | 'deleteTeamLabel'
  | 'createTeamCard'
  | 'updateTeamCard'
  | 'moveTeamCard'
  | 'setTeamCardArchived'
  | 'addTeamCardComment'

export interface CreateRemoteWebServerOptions {
  dataDir: () => string
  bots: Omit<BotsApi, OptionalRemoteBotsApiMethods> & Partial<Pick<BotsApi, OptionalRemoteBotsApiMethods>>
  getBotHomeDir?: (botId: string) => string | null
  getTimezone?: () => string
  getMessageCollapseMaxLines?: () => number
  mcp?: Pick<McpApi, 'list'>
  workflows?: Pick<WorkflowsApi, 'list' | 'get' | 'listActions' | 'listRuns' | 'getRun'>
  getWorkflows?: () => Pick<WorkflowsApi, 'list' | 'get' | 'listActions' | 'listRuns' | 'getRun'> | null
  eventBus?: Pick<EventBus, 'subscribe'>
  getProfileName?: () => string
  getTheme?: () => ThemeId
  initialSettings?: RemoteWebSettings
  webDistDir?: string
  onStatusChanged?: (status: RemoteWebStatus) => void
  now?: () => number
  sseHeartbeatMs?: number
  sessionTtlMs?: number
  sessionRenewalIntervalMs?: number
  rateLimit?: RemoteWebRateLimitOptions
  /** Allow port 0 (ephemeral OS-assigned port) for isolated unit tests. */
  allowEphemeralPort?: boolean
  /** Optional profile-scoped Web Push service for device subscriptions and delivery. */
  webPush?: WebPushService
  /** Optional durable profile notifications store for REST + SSE synchronization. */
  notifications?: Pick<AppNotificationsService, 'list' | 'markRead' | 'markAllRead' | 'remove' | 'clear'>
  /** Read current profile notification category settings (for `/api/push/preferences`). */
  getNotificationCategories?: () => NotificationCategorySettings
  /** Persist updated profile notification category settings synced live with `settings.json`. */
  updateNotificationCategories?: (
    patch: Partial<NotificationCategorySettings>,
  ) => Promise<NotificationCategorySettings> | NotificationCategorySettings
}

export interface RemoteWebServerHandle {
  api: RemoteWebApi
  /** Apply updated `RemoteWebSettings` (starts, stops, or restarts on port change). */
  applySettings: (settings: RemoteWebSettings) => Promise<RemoteWebStatus>
  /** Start the server if enabled in initial settings. */
  start: () => Promise<RemoteWebStatus>
  /** Return current status synchronously. */
  getStatus: () => RemoteWebStatus
  /** Close HTTP server, SSE streams, timers, and clean up staged uploads. */
  shutdown: () => void
  /** Async shutdown helper for tests waiting on port release. */
  close: () => Promise<void>
}

class HttpError extends Error {
  readonly status: number
  readonly headers?: Record<string, string>

  constructor(status: number, message: string, headers?: Record<string, string>) {
    super(message)
    this.status = status
    this.headers = headers
  }
}

const DUMMY_SALT = Buffer.from('opengit-remote-dummy-salt-000001')
const DUMMY_HASH = Buffer.alloc(SCRYPT_KEYLEN, 0x5a)

function scryptAsync(
  password: string,
  salt: Buffer,
  keylen: number,
  params: { N: number; r: number; p: number },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keylen, { N: params.N, r: params.r, p: params.p }, (err, derived) => {
      if (err) reject(err)
      else resolve(derived)
    })
  })
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

function firstHeaderValue(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value
  if (!raw) return ''
  return raw.split(',')[0]?.trim() ?? ''
}

function isSecureRequest(req: IncomingMessage): boolean {
  if ((req.socket as TLSSocket)?.encrypted === true) return true
  if (!isLoopbackAddress(req.socket.remoteAddress)) return false
  const forwardedProto = firstHeaderValue(req.headers['x-forwarded-proto']).toLowerCase()
  if (forwardedProto === 'https') return true
  const cfVisitor = firstHeaderValue(req.headers['cf-visitor'])
  if (cfVisitor) {
    try {
      const parsed = JSON.parse(cfVisitor) as { scheme?: unknown }
      if (typeof parsed.scheme === 'string' && parsed.scheme.toLowerCase() === 'https') return true
    } catch {
      // Ignore malformed CF-Visitor header.
    }
  }
  return false
}

function resolveClientIp(req: IncomingMessage): string {
  const remote = req.socket.remoteAddress ?? '127.0.0.1'
  if (isLoopbackAddress(remote)) {
    const cfIp = firstHeaderValue(req.headers['cf-connecting-ip'])
    if (cfIp) return cfIp.slice(0, 128)
    const xff = firstHeaderValue(req.headers['x-forwarded-for'])
    if (xff) return xff.slice(0, 128)
  }
  return remote.slice(0, 128)
}

function expectedOriginForRequest(req: IncomingMessage, secure: boolean): string | null {
  const scheme = secure ? 'https' : 'http'
  const peerLoopback = isLoopbackAddress(req.socket.remoteAddress)
  const rawHost = (peerLoopback ? firstHeaderValue(req.headers['x-forwarded-host']) : '') || firstHeaderValue(req.headers.host)
  if (!rawHost) return null
  try {
    return new URL(`${scheme}://${rawHost}`).origin.toLowerCase()
  } catch {
    return null
  }
}

function parseCookies(header: string | undefined): Record<string, string> {
  const result: Record<string, string> = {}
  if (!header) return result
  for (const part of header.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const name = part.slice(0, idx).trim()
    const value = part.slice(idx + 1).trim()
    if (name && !(name in result)) {
      result[name] = value
    }
  }
  return result
}

function formatSessionCookie(token: string, secure: boolean, maxAgeSeconds: number): string {
  const name = secure ? REMOTE_WEB_HOST_COOKIE_NAME : REMOTE_WEB_COOKIE_NAME
  const attrs = [
    `${name}=${token}`,
    'HttpOnly',
    ...(secure ? ['Secure'] : []),
    'SameSite=Lax',
    'Path=/',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
  ]
  return attrs.join('; ')
}

function formatClearSessionCookies(secure: boolean): string[] {
  const cookies: string[] = [
    `${REMOTE_WEB_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`,
  ]
  if (secure) {
    cookies.push(
      `${REMOTE_WEB_HOST_COOKIE_NAME}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`,
    )
  }
  return cookies
}

function securityHeaders(overrides: Record<string, string | string[]> = {}): Record<string, string | string[]> {
  return {
    'Content-Security-Policy': BASE_CSP,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
    'X-Frame-Options': 'DENY',
    ...overrides,
  }
}

function isInsideRealDir(realRoot: string, realTarget: string): boolean {
  const root = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot
  const target = process.platform === 'win32' ? realTarget.toLowerCase() : realTarget
  const rel = path.relative(root, target)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function formatContentDisposition(disposition: 'inline' | 'attachment', filename: string): string {
  const clean = sanitizeAttachmentFilename(filename)
  const asciiFallback = clean.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'file'
  const encoded = encodeURIComponent(clean).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
  return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function parseModelRefInput(raw: unknown): AiModelRef | null {
  if (raw === null || raw === undefined) return null
  if (!isPlainObject(raw)) throw new HttpError(400, 'Invalid model reference.')
  const provider = typeof raw.provider === 'string' ? raw.provider.trim() : ''
  const id = typeof raw.id === 'string' ? raw.id.trim() : ''
  if (!provider || !id) throw new HttpError(400, 'Model reference requires provider and id.')
  return { provider, id }
}

function parseQuoteInput(raw: unknown): MessageQuote | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!isPlainObject(raw)) throw new HttpError(400, 'Invalid quote payload.')
  const parsed = parseMessageQuote(raw)
  if (!parsed) {
    const messageId = typeof raw.messageId === 'string' ? raw.messageId.trim() : ''
    const author = raw.author === 'user' || raw.author === 'bot' ? raw.author : null
    const excerpt = typeof raw.excerpt === 'string' ? raw.excerpt : ''
    if (!messageId || !author) throw new HttpError(400, 'Invalid quote payload.')
    return { messageId, author, excerpt: excerpt.slice(0, 1000) }
  }
  return parsed
}

function parseApprovalInput(raw: unknown): AgentApproval {
  if (raw === 'once' || raw === 'always' || raw === 'deny') return raw
  throw new HttpError(400, 'Approval answer must be once, always, or deny.')
}

function formatBindError(port: number, error: unknown): string {
  const code = (error as NodeJS.ErrnoException)?.code
  if (code === 'EADDRINUSE') return `Port ${port} is already in use on ${REMOTE_WEB_HOST}.`
  if (code === 'EACCES') return `Permission denied binding to ${REMOTE_WEB_HOST}:${port}.`
  return sanitizeErrorForWeb(error, `Could not bind to ${REMOTE_WEB_HOST}:${port}.`)
}

function statusCodeForBotError(error: unknown): number {
  if (error instanceof BotTeamCardError) {
    switch (error.code) {
      case 'degraded':
        return 503
      case 'not_found':
        return 404
      case 'forbidden':
        return 403
      case 'version_conflict':
      case 'label_name_conflict':
      case 'column_not_empty':
      case 'last_active_column':
      case 'column_archived':
      case 'board_archived':
      case 'limit_exceeded':
        return 409
      case 'invalid_input':
        return 400
    }
  }
  if (error instanceof TeamNameConflictError) {
    return error.code === 'empty_slug' || error.code === 'reserved_slug' ? 400 : 409
  }
  const msg = error instanceof Error ? error.message : String(error)
  if (/no longer exists|not found/i.test(msg)) return 404
  if (/exceeds the 5 MB|size limit/i.test(msg)) return 413
  if (/already has a member named|conflicts with team member|collides with another team member/i.test(msg)) {
    return 409
  }
  if (
    /required|must be|must include|reserved for team broadcasts|invalid|sub-bots cannot|only top-level|at most|maximum of|too large|cannot|already exists|duplicate|enter a name|permutation|unknown section|not supported|unsupported|corrupt|truncated|empty|single emoji|upload an avatar|could not decode/i.test(
      msg,
    )
  ) {
    return 400
  }
  if (/degraded|read-only|disabled/i.test(msg)) return 503
  return 500
}

/** Create the built-in Remote Web HTTP + SSE server and its main-process `RemoteWebApi`. */
export function createRemoteWebServer(options: CreateRemoteWebServerOptions): RemoteWebServerHandle {
  const now = options.now ?? Date.now
  const sseHeartbeatMs = Math.max(500, options.sseHeartbeatMs ?? REMOTE_WEB_SSE_HEARTBEAT_MS)
  const sessionTtlMs = Math.max(1_000, options.sessionTtlMs ?? REMOTE_WEB_SESSION_TTL_MS)
  const sessionRenewalIntervalMs = Math.max(0, options.sessionRenewalIntervalMs ?? REMOTE_WEB_SESSION_RENEWAL_INTERVAL_MS)
  const webDistDir = options.webDistDir ?? path.join(import.meta.dirname, '../remote-web')

  const rlWindowMs = Math.max(1_000, options.rateLimit?.windowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS)
  const rlMaxIpFailures = Math.max(1, options.rateLimit?.maxIpFailures ?? DEFAULT_RATE_LIMIT_MAX_IP_FAILURES)
  const rlBaseLockoutMs = Math.max(1_000, options.rateLimit?.baseLockoutMs ?? DEFAULT_RATE_LIMIT_BASE_LOCKOUT_MS)
  const rlMaxLockoutMs = Math.max(rlBaseLockoutMs, options.rateLimit?.maxLockoutMs ?? DEFAULT_RATE_LIMIT_MAX_LOCKOUT_MS)
  const rlMaxGlobalFailures = Math.max(rlMaxIpFailures, options.rateLimit?.maxGlobalFailures ?? DEFAULT_RATE_LIMIT_MAX_GLOBAL_FAILURES)

  const normalizePort = (port: unknown, fallback: number): number => {
    if (options.allowEphemeralPort && port === 0) return 0
    return normalizeRemoteWebPort(port, fallback)
  }

  let latestCollapseMaxLinesOverride: number | null = null
  const resolveMessageCollapseMaxLines = (): number => {
    if (options.getMessageCollapseMaxLines) {
      return normalizeMessageCollapseMaxLines(options.getMessageCollapseMaxLines())
    }
    return latestCollapseMaxLinesOverride ?? MESSAGE_COLLAPSE_MAX_LINES
  }
  let lastBroadcastCollapseMaxLines = resolveMessageCollapseMaxLines()

  let currentSettings: RemoteWebSettings = {
    enabled: options.initialSettings?.enabled ?? DEFAULT_REMOTE_WEB_SETTINGS.enabled,
    port: normalizePort(options.initialSettings?.port, DEFAULT_REMOTE_WEB_SETTINGS.port),
  }

  let storeState: StoredRemoteAccessFile = { version: STORE_VERSION, apiKey: null, sessions: [] }
  let storeLoaded = false
  let storeWriteQueue: Promise<void> = Promise.resolve()
  let lifecycleQueue: Promise<unknown> = Promise.resolve()

  let server: Server | null = null
  let boundPort: number | null = null
  let startedAt: number | null = null
  let lastError: string | null = null
  let disposed = false

  const sockets = new Set<Socket>()
  const sseClients = new Set<SseClient>()
  const eventUnsubscribes: Unsubscribe[] = []
  const stagedUploads = new Map<string, StagedUpload>()
  const ipRateLimits = new Map<string, IpRateLimitState>()
  let globalLoginFailures: number[] = []
  let uploadPruneTimer: ReturnType<typeof setInterval> | null = null

  const storeFilePath = (): string => path.join(options.dataDir(), STORE_FILENAME)
  const stagingRootDir = (): string => path.join(options.dataDir(), STAGING_DIR_NAME)

  const pruneExpiredSessionsInMemory = (): boolean => {
    const t = now()
    const expired = storeState.sessions.filter((session) => session.expiresAt <= t)
    if (expired.length === 0) return false
    storeState.sessions = storeState.sessions.filter((session) => session.expiresAt > t)
    for (const session of expired) {
      options.webPush?.removeDevicesForSession(session.id)
    }
    return true
  }

  const buildStatus = (): RemoteWebStatus => {
    pruneExpiredSessionsInMemory()
    return {
      enabled: currentSettings.enabled,
      running: server !== null && boundPort !== null,
      host: REMOTE_WEB_HOST,
      configuredPort: currentSettings.port,
      port: boundPort,
      url: server !== null && boundPort !== null ? `http://${REMOTE_WEB_HOST}:${boundPort}` : null,
      error: lastError,
      hasApiKey: storeState.apiKey !== null,
      apiKeyCreatedAt: storeState.apiKey?.createdAt ?? null,
      activeSessionCount: storeState.sessions.length,
      startedAt,
      pushConfigured: Boolean(options.webPush),
      pushDeviceCount: options.webPush ? options.webPush.countActiveDevices() : 0,
    }
  }

  const emitStatus = (): RemoteWebStatus => {
    const status = buildStatus()
    options.onStatusChanged?.(status)
    return status
  }

  const persistStore = async (): Promise<void> => {
    const snapshot: StoredRemoteAccessFile = {
      version: STORE_VERSION,
      apiKey: storeState.apiKey ? { ...storeState.apiKey, params: { ...storeState.apiKey.params } } : null,
      sessions: storeState.sessions.map((s) => ({ ...s })),
    }
    const writeTask = storeWriteQueue.then(async () => {
      const target = storeFilePath()
      const dir = path.dirname(target)
      await fs.mkdir(dir, { recursive: true })
      const tmp = `${target}.${randomBytes(6).toString('hex')}.tmp`
      const payload = `${JSON.stringify(snapshot, null, 2)}\n`
      await fs.writeFile(tmp, payload, { encoding: 'utf8', mode: 0o600 })
      if (process.platform !== 'win32') {
        await fs.chmod(tmp, 0o600).catch(() => undefined)
      }
      await fs.rename(tmp, target)
      if (process.platform !== 'win32') {
        await fs.chmod(target, 0o600).catch(() => undefined)
      }
    })
    storeWriteQueue = writeTask.catch((error) => {
      log.error('failed to persist remote-access store', { error })
    })
    await writeTask
  }

  const loadStore = async (): Promise<void> => {
    if (storeLoaded) return
    storeLoaded = true
    const target = storeFilePath()
    try {
      const raw = await fs.readFile(target, 'utf8')
      const parsed = JSON.parse(raw) as Partial<StoredRemoteAccessFile>
      let apiKey: StoredApiKey | null = null
      if (
        parsed.apiKey &&
        typeof parsed.apiKey.salt === 'string' &&
        typeof parsed.apiKey.hash === 'string' &&
        parsed.apiKey.params &&
        typeof parsed.apiKey.params.N === 'number' &&
        typeof parsed.apiKey.params.r === 'number' &&
        typeof parsed.apiKey.params.p === 'number' &&
        typeof parsed.apiKey.params.keylen === 'number'
      ) {
        apiKey = {
          salt: parsed.apiKey.salt,
          hash: parsed.apiKey.hash,
          params: {
            N: parsed.apiKey.params.N,
            r: parsed.apiKey.params.r,
            p: parsed.apiKey.params.p,
            keylen: parsed.apiKey.params.keylen,
          },
          createdAt: typeof parsed.apiKey.createdAt === 'number' ? parsed.apiKey.createdAt : now(),
        }
      }
      const sessions: StoredSession[] = Array.isArray(parsed.sessions)
        ? parsed.sessions
            .filter(
              (item): item is StoredSession =>
                Boolean(item) &&
                typeof item.id === 'string' &&
                typeof item.tokenHash === 'string' &&
                typeof item.createdAt === 'number' &&
                typeof item.lastUsedAt === 'number' &&
                typeof item.expiresAt === 'number',
            )
            .map((item) => ({
              id: item.id,
              tokenHash: item.tokenHash,
              createdAt: item.createdAt,
              lastUsedAt: item.lastUsedAt,
              expiresAt: item.expiresAt,
              ...(typeof item.userAgent === 'string' ? { userAgent: item.userAgent.slice(0, 200) } : {}),
            }))
        : []
      storeState = { version: STORE_VERSION, apiKey, sessions }
      if (pruneExpiredSessionsInMemory()) {
        await persistStore().catch(() => undefined)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        log.warn('remote-access store unreadable; starting with empty state', { error })
      }
      storeState = { version: STORE_VERSION, apiKey: null, sessions: [] }
    }
  }

  const closeSseClient = (client: SseClient): void => {
    clearInterval(client.heartbeat)
    sseClients.delete(client)
    try {
      if (!client.res.writableEnded && !client.res.destroyed) {
        client.res.end()
      }
    } catch {
      // Ignore stream close errors.
    }
  }

  const closeSseClientsForSession = (sessionId: string): void => {
    for (const client of [...sseClients]) {
      if (client.sessionId === sessionId) {
        closeSseClient(client)
      }
    }
  }

  const closeAllSseClients = (): void => {
    for (const client of [...sseClients]) {
      closeSseClient(client)
    }
  }

  const removeStagedUpload = async (uploadId: string): Promise<void> => {
    const entry = stagedUploads.get(uploadId)
    if (!entry) return
    stagedUploads.delete(uploadId)
    await fs.rm(entry.dirPath, { recursive: true, force: true }).catch(() => undefined)
  }

  const removeStagedUploadsForSession = (sessionId: string): void => {
    for (const [uploadId, entry] of [...stagedUploads.entries()]) {
      if (entry.sessionId === sessionId) {
        void removeStagedUpload(uploadId)
      }
    }
  }

  const clearAllStagedUploads = (): void => {
    for (const uploadId of [...stagedUploads.keys()]) {
      void removeStagedUpload(uploadId)
    }
    void fs.rm(stagingRootDir(), { recursive: true, force: true }).catch(() => undefined)
  }

  const pruneExpiredUploads = (): void => {
    const cutoff = now() - UPLOAD_TTL_MS
    for (const [uploadId, entry] of [...stagedUploads.entries()]) {
      if (entry.createdAt < cutoff) {
        void removeStagedUpload(uploadId)
      }
    }
  }

  const broadcastSse = <K extends keyof RemoteWebSseEventMap>(
    eventName: K,
    payload: RemoteWebSseEventMap[K],
  ): void => {
    if (sseClients.size === 0) return
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`
    for (const client of [...sseClients]) {
      if (client.res.writableEnded || client.res.destroyed) {
        closeSseClient(client)
        continue
      }
      try {
        client.res.write(frame)
      } catch {
        closeSseClient(client)
      }
    }
  }

  const attachEventBusListeners = (): void => {
    if (!options.eventBus || eventUnsubscribes.length > 0) return
    lastBroadcastCollapseMaxLines = resolveMessageCollapseMaxLines()
    const emitCollapseMaxLinesIfChanged = (rawValue: unknown): void => {
      const next = normalizeMessageCollapseMaxLines(rawValue)
      latestCollapseMaxLinesOverride = next
      if (next === lastBroadcastCollapseMaxLines) return
      lastBroadcastCollapseMaxLines = next
      broadcastSse('bots:settings', { messageCollapseMaxLines: next })
    }
    eventUnsubscribes.push(
      options.eventBus.subscribe('bot.settings', (payload) => {
        emitCollapseMaxLinesIfChanged(payload.messageCollapseMaxLines)
      }),
      options.eventBus.subscribe('settings.changed', (payload) => {
        emitCollapseMaxLinesIfChanged(payload.bots?.messageCollapseMaxLines)
      }),
      options.eventBus.subscribe('bot.list', (payload) => {
        broadcastSse('bots:list', {
          bots: payload.bots.map(sanitizeBotSummaryForWeb),
          ...(payload.groups !== undefined ? { groups: payload.groups } : {}),
          ...(payload.builtinGroupCollapsed !== undefined
            ? { builtinGroupCollapsed: payload.builtinGroupCollapsed }
            : {}),
          ...(payload.models !== undefined ? { models: payload.models } : {}),
          ...(payload.defaultModel !== undefined ? { defaultModel: payload.defaultModel } : {}),
          ...(payload.defaultReasoningEffort !== undefined
            ? { defaultReasoningEffort: payload.defaultReasoningEffort }
            : {}),
          ...(payload.cliHarnesses !== undefined ? { cliHarnesses: payload.cliHarnesses } : {}),
          ...(payload.degraded !== undefined ? { degraded: sanitizeDegradedInfoForWeb(payload.degraded) } : {}),
        })
      }),
      options.eventBus.subscribe('bot.event', (payload) => {
        broadcastSse('bots:event', {
          botId: payload.botId,
          event: sanitizeChatEventForWeb(payload.event, payload.botId),
        })
      }),
      options.eventBus.subscribe('bot.conversationCleared', (payload) => {
        broadcastSse('bots:conversation-cleared', {
          botId: payload.botId,
          clearedAt: payload.clearedAt,
          deletedMessages: payload.deletedMessages,
          deletedPins: payload.deletedPins,
          deletedAttachments: payload.deletedAttachments,
          purgedQueued: payload.purgedQueued,
        })
      }),
      options.eventBus.subscribe('bot.team', (payload) => {
        broadcastSse('bots:team', sanitizeBotTeamLiveEventForWeb(payload))
      }),
      options.eventBus.subscribe('bot.teamCards', (payload) => {
        broadcastSse('bots:team-cards', sanitizeBotTeamCardsLiveEventForWeb(payload))
      }),
      options.eventBus.subscribe('bot.attachments', (payload) => {
        broadcastSse('bots:attachments', {
          botId: payload.botId,
          attachments: payload.attachments.map(sanitizeAttachmentForWeb),
          totalSizeBytes: payload.totalSizeBytes,
        })
      }),
      options.eventBus.subscribe('bot.knowledge', (payload) => {
        broadcastSse('bots:knowledge', {
          botId: payload.botId,
          items: payload.items,
          ...(payload.memoryTags !== undefined ? { memoryTags: payload.memoryTags } : {}),
        })
      }),
      options.eventBus.subscribe('bot.skillLibrary', (payload) => {
        broadcastSse('bots:skill-library', payload)
      }),
      options.eventBus.subscribe('bot.pins', (payload) => {
        broadcastSse('bots:pins', {
          botId: payload.botId,
          pins: payload.pins,
        })
      }),
      options.eventBus.subscribe('bot.routines', (payload) => {
        broadcastSse('bots:routines', {
          botId: payload.botId,
          routines: payload.routines,
          timezone: payload.timezone,
        })
      }),
      options.eventBus.subscribe('bot.tasks', (payload) => {
        broadcastSse('bots:tasks', sanitizeBotTasksChangedForWeb(payload))
      }),
      options.eventBus.subscribe('workflows.changed', (payload) => {
        // Strictly scope Remote Web SSE workflow notifications to bot-owned workflows;
        // never leak system or unowned workspace workflow IDs over Remote Web.
        const targetBotIds = new Set<string>()
        if (typeof payload.ownerBotId === 'string' && payload.ownerBotId.trim()) {
          targetBotIds.add(payload.ownerBotId.trim())
        }
        if (typeof payload.previousOwnerBotId === 'string' && payload.previousOwnerBotId.trim()) {
          targetBotIds.add(payload.previousOwnerBotId.trim())
        }
        for (const ownerBotId of targetBotIds) {
          broadcastSse('bots:workflows', {
            botId: ownerBotId,
            kind: payload.kind,
            ...(payload.workflowId ? { workflowId: payload.workflowId } : {}),
            ...(payload.runId ? { runId: payload.runId } : {}),
            ...(payload.status ? { status: payload.status } : {}),
            at: payload.at,
          })
        }
      }),
      options.eventBus.subscribe('mcp.changed', (payload) => {
        broadcastSse('mcp:changed', {
          servers: sanitizeMcpServersForWeb(payload.servers),
        })
      }),
      options.eventBus.subscribe('notifications.changed', (payload) => {
        broadcastSse('notifications:changed', sanitizeNotificationsChangedForRemoteWeb(payload))
      }),
    )
  }

  const detachEventBusListeners = (): void => {
    while (eventUnsubscribes.length > 0) {
      eventUnsubscribes.pop()?.()
    }
  }

  // ---------------------------------------------------------------------------
  // Auth & rate limiting
  // ---------------------------------------------------------------------------

  const verifyApiKeyConstantTime = async (candidate: string): Promise<boolean> => {
    const stored = storeState.apiKey
    if (!stored || !candidate || candidate.length > 256) {
      const derived = await scryptAsync(candidate || 'invalid', DUMMY_SALT, SCRYPT_KEYLEN, {
        N: SCRYPT_N,
        r: SCRYPT_R,
        p: SCRYPT_P,
      })
      timingSafeEqual(derived, DUMMY_HASH)
      return false
    }
    const saltBuf = Buffer.from(stored.salt, 'base64url')
    const expectedBuf = Buffer.from(stored.hash, 'base64url')
    const derived = await scryptAsync(candidate, saltBuf, stored.params.keylen, stored.params)
    if (derived.length !== expectedBuf.length) {
      timingSafeEqual(derived, Buffer.alloc(derived.length))
      return false
    }
    return timingSafeEqual(derived, expectedBuf)
  }

  const checkRateLimit = (ip: string): { allowed: boolean; retryAfterSec: number } => {
    const t = now()
    const cutoff = t - rlWindowMs
    globalLoginFailures = globalLoginFailures.filter((ts) => ts > cutoff)
    if (globalLoginFailures.length >= rlMaxGlobalFailures) {
      const oldest = globalLoginFailures[0] ?? t
      const retryAfterSec = Math.max(1, Math.ceil((oldest + rlWindowMs - t) / 1000))
      return { allowed: false, retryAfterSec }
    }
    const state = ipRateLimits.get(ip)
    if (!state) return { allowed: true, retryAfterSec: 0 }
    if (state.lockedUntil > t) {
      return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((state.lockedUntil - t) / 1000)) }
    }
    state.failures = state.failures.filter((ts) => ts > cutoff)
    if (state.failures.length === 0 && state.lockedUntil <= t) {
      ipRateLimits.delete(ip)
    }
    return { allowed: true, retryAfterSec: 0 }
  }

  const recordLoginFailure = (ip: string): { locked: boolean; retryAfterSec: number } => {
    const t = now()
    const cutoff = t - rlWindowMs
    globalLoginFailures = globalLoginFailures.filter((ts) => ts > cutoff)
    globalLoginFailures.push(t)

    let state = ipRateLimits.get(ip)
    if (!state) {
      state = { failures: [], lockoutCount: 0, lockedUntil: 0 }
      ipRateLimits.set(ip, state)
    }
    state.failures = state.failures.filter((ts) => ts > cutoff)
    state.failures.push(t)

    if (state.failures.length >= rlMaxIpFailures) {
      const backoff = Math.min(rlMaxLockoutMs, rlBaseLockoutMs * Math.pow(2, state.lockoutCount))
      state.lockoutCount += 1
      state.lockedUntil = t + backoff
      state.failures = []
      return { locked: true, retryAfterSec: Math.max(1, Math.ceil(backoff / 1000)) }
    }
    return { locked: false, retryAfterSec: 0 }
  }

  const clearLoginFailures = (ip: string): void => {
    ipRateLimits.delete(ip)
  }

  const authenticateRequest = (
    req: IncomingMessage,
    secure: boolean,
  ): { session: StoredSession; renewedToken?: string; renewedCookie?: string } | null => {
    const cookies = parseCookies(req.headers.cookie)
    // Over HTTPS / forwarded HTTPS, only accept the __Host- prefixed cookie to prevent cookie tossing.
    const rawToken = secure
      ? cookies[REMOTE_WEB_HOST_COOKIE_NAME]
      : cookies[REMOTE_WEB_COOKIE_NAME] ?? cookies[REMOTE_WEB_HOST_COOKIE_NAME]
    if (!rawToken || rawToken.length < 16 || rawToken.length > 256) return null

    const tokenHash = sha256Hex(rawToken)
    const t = now()
    const index = storeState.sessions.findIndex((item) => item.tokenHash === tokenHash)
    if (index < 0) return null
    const session = storeState.sessions[index]
    if (session.expiresAt <= t) {
      storeState.sessions.splice(index, 1)
      closeSseClientsForSession(session.id)
      removeStagedUploadsForSession(session.id)
      options.webPush?.removeDevicesForSession(session.id)
      void persistStore().catch(() => undefined)
      emitStatus()
      return null
    }

    let renewedCookie: string | undefined
    if (t - session.lastUsedAt >= sessionRenewalIntervalMs) {
      session.lastUsedAt = t
      session.expiresAt = t + sessionTtlMs
      void persistStore().catch(() => undefined)
      renewedCookie = formatSessionCookie(rawToken, secure, Math.floor(sessionTtlMs / 1000))
    }

    return { session, renewedCookie }
  }

  const isSessionStillValid = (sessionId: string, tokenHash: string): boolean => {
    const t = now()
    const session = storeState.sessions.find((item) => item.id === sessionId && item.tokenHash === tokenHash)
    if (!session) return false
    if (session.expiresAt <= t) {
      storeState.sessions = storeState.sessions.filter((item) => item.id !== sessionId)
      options.webPush?.removeDevicesForSession(sessionId)
      void persistStore().catch(() => undefined)
      emitStatus()
      return false
    }
    return true
  }

  // ---------------------------------------------------------------------------
  // HTTP helpers
  // ---------------------------------------------------------------------------

  const sendJson = (
    res: ServerResponse,
    status: number,
    payload: unknown,
    extraHeaders: Record<string, string | string[]> = {},
  ): void => {
    const body = Buffer.from(JSON.stringify(payload), 'utf8')
    res.writeHead(
      status,
      securityHeaders({
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': String(body.byteLength),
        'Cache-Control': 'no-store',
        ...extraHeaders,
      }),
    )
    res.end(body)
  }

  const sendText = (
    res: ServerResponse,
    status: number,
    message: string,
    extraHeaders: Record<string, string | string[]> = {},
  ): void => {
    const body = Buffer.from(message, 'utf8')
    res.writeHead(
      status,
      securityHeaders({
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Length': String(body.byteLength),
        'Cache-Control': 'no-store',
        ...extraHeaders,
      }),
    )
    res.end(body)
  }

  const readJsonBody = async (req: IncomingMessage, maxBytes: number): Promise<unknown> => {
    const contentLengthHeader = firstHeaderValue(req.headers['content-length'])
    if (contentLengthHeader) {
      const declared = Number(contentLengthHeader)
      if (Number.isFinite(declared) && declared > maxBytes) {
        throw new HttpError(413, 'Request body is too large.')
      }
    }
    const chunks: Buffer[] = []
    let total = 0
    for await (const chunk of req) {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer)
      total += buf.byteLength
      if (total > maxBytes) {
        throw new HttpError(413, 'Request body is too large.')
      }
      chunks.push(buf)
    }
    if (total === 0) return {}
    const raw = Buffer.concat(chunks).toString('utf8')
    try {
      return JSON.parse(raw) as unknown
    } catch {
      throw new HttpError(400, 'Invalid JSON body.')
    }
  }

  const verifyCsrf = (req: IncomingMessage, secure: boolean, options?: { requireJson?: boolean }): void => {
    const secFetchSite = firstHeaderValue(req.headers['sec-fetch-site']).toLowerCase()
    if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
      throw new HttpError(403, 'Cross-origin requests are not allowed.')
    }

    const expectedOrigin = expectedOriginForRequest(req, secure)
    const originHeader = firstHeaderValue(req.headers.origin)
    if (originHeader) {
      let parsedOrigin = ''
      try {
        parsedOrigin = new URL(originHeader).origin.toLowerCase()
      } catch {
        throw new HttpError(403, 'Invalid Origin header.')
      }
      if (!expectedOrigin || parsedOrigin !== expectedOrigin) {
        throw new HttpError(403, 'Cross-origin requests are not allowed.')
      }
    } else {
      const refererHeader = firstHeaderValue(req.headers.referer)
      if (refererHeader) {
        let parsedRefererOrigin = ''
        try {
          parsedRefererOrigin = new URL(refererHeader).origin.toLowerCase()
        } catch {
          throw new HttpError(403, 'Invalid Referer header.')
        }
        if (!expectedOrigin || parsedRefererOrigin !== expectedOrigin) {
          throw new HttpError(403, 'Cross-origin requests are not allowed.')
        }
      }
    }

    const contentType = firstHeaderValue(req.headers['content-type']).toLowerCase().split(';')[0]?.trim() ?? ''
    const isJsonContent = contentType === 'application/json'
    const hasCustomHeader = firstHeaderValue(req.headers[REMOTE_WEB_CSRF_HEADER]) === '1'

    if (options?.requireJson) {
      if (!isJsonContent) {
        throw new HttpError(415, 'Content-Type must be application/json.')
      }
      return
    }
    if (!isJsonContent && !hasCustomHeader) {
      throw new HttpError(403, 'Missing required same-origin header or JSON content type.')
    }
  }

  // ---------------------------------------------------------------------------
  // Upload resolution
  // ---------------------------------------------------------------------------

  const consumeStagedUploads = (
    sessionId: string,
    botId: string,
    uploadIds: readonly string[],
  ): { attachments: AgentAttachment[]; cleanup: () => Promise<void> } => {
    if (uploadIds.length > MAX_ATTACHMENTS) {
      throw new HttpError(400, `A message can take at most ${MAX_ATTACHMENTS} files.`)
    }
    const entries: StagedUpload[] = []
    const seen = new Set<string>()
    for (const rawId of uploadIds) {
      const uploadId = typeof rawId === 'string' ? rawId.trim() : ''
      if (!uploadId || seen.has(uploadId)) {
        throw new HttpError(400, 'Invalid attachment upload reference.')
      }
      seen.add(uploadId)
      const entry = stagedUploads.get(uploadId)
      if (!entry || entry.sessionId !== sessionId || entry.botId !== botId) {
        throw new HttpError(400, 'Referenced upload was not found or has expired.')
      }
      entries.push(entry)
    }
    const attachments: AgentAttachment[] = entries.map((entry) => ({ path: entry.filePath }))
    const cleanup = async () => {
      for (const entry of entries) {
        await removeStagedUpload(entry.uploadId)
      }
    }
    return { attachments, cleanup }
  }

  // ---------------------------------------------------------------------------
  // API request router
  // ---------------------------------------------------------------------------

  const handleApiRequest = async (
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    pathname: string,
    searchParams: URLSearchParams,
  ): Promise<void> => {
    const secure = isSecureRequest(req)

    if (method === 'OPTIONS') {
      sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET, POST, PATCH, DELETE' })
      return
    }

    const isMutating = method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE'

    // 1. Session bootstrap (unauthenticated allowed)
    if (pathname === '/api/session') {
      if (method !== 'GET') {
        sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET' })
        return
      }
      const auth = authenticateRequest(req, secure)
      const extraHeaders: Record<string, string | string[]> = {}
      if (auth?.renewedCookie) extraHeaders['Set-Cookie'] = auth.renewedCookie
      const body: RemoteWebSessionResponse = auth
        ? {
            authenticated: true,
            apiKeyConfigured: storeState.apiKey !== null,
            profileName: options.getProfileName?.() ?? 'Default',
            theme: options.getTheme?.() ?? 'dark',
            session: {
              createdAt: auth.session.createdAt,
              lastUsedAt: auth.session.lastUsedAt,
              expiresAt: auth.session.expiresAt,
            },
          }
        : {
            authenticated: false,
            apiKeyConfigured: storeState.apiKey !== null,
            theme: options.getTheme?.() ?? 'dark',
          }
      sendJson(res, 200, body, extraHeaders)
      return
    }

    // 2. Login (unauthenticated allowed; strict JSON + CSRF + rate limiting)
    if (pathname === '/api/auth/login') {
      if (method !== 'POST') {
        sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' })
        return
      }
      verifyCsrf(req, secure, { requireJson: true })
      const clientIp = resolveClientIp(req)
      const rlCheck = checkRateLimit(clientIp)
      if (!rlCheck.allowed) {
        recordActivity({
          scope: 'application',
          repoPath: null,
          at: now(),
          label: 'Remote Access: Login rate limited',
          detail: `Client ${clientIp} locked out (${rlCheck.retryAfterSec}s remaining)`,
          durationMs: 0,
          ok: false,
          error: 'Too many failed login attempts.',
        })
        sendJson(
          res,
          429,
          { error: 'Too many failed login attempts. Please try again later.', retryAfterSeconds: rlCheck.retryAfterSec },
          { 'Retry-After': String(rlCheck.retryAfterSec) },
        )
        return
      }

      const rawBody = await readJsonBody(req, REMOTE_WEB_MAX_LOGIN_BODY_BYTES)
      const apiKey = isPlainObject(rawBody) && typeof rawBody.apiKey === 'string' ? rawBody.apiKey.trim() : ''
      const valid = await verifyApiKeyConstantTime(apiKey)
      if (!valid) {
        const failure = recordLoginFailure(clientIp)
        recordActivity({
          scope: 'application',
          repoPath: null,
          at: now(),
          label: 'Remote Access: Login failed',
          detail: `Rejected login from ${clientIp}`,
          durationMs: 0,
          ok: false,
          error: 'Invalid API key.',
        })
        if (failure.locked) {
          sendJson(
            res,
            429,
            { error: 'Too many failed login attempts. Please try again later.', retryAfterSeconds: failure.retryAfterSec },
            { 'Retry-After': String(failure.retryAfterSec) },
          )
          return
        }
        sendJson(res, 401, { error: 'Invalid API key.' })
        return
      }

      clearLoginFailures(clientIp)
      pruneExpiredSessionsInMemory()

      const t = now()
      const rawToken = randomBytes(32).toString('base64url')
      const tokenHash = sha256Hex(rawToken)
      const userAgent = firstHeaderValue(req.headers['user-agent']).slice(0, 200)
      const session: StoredSession = {
        id: randomUUID(),
        tokenHash,
        createdAt: t,
        lastUsedAt: t,
        expiresAt: t + sessionTtlMs,
        ...(userAgent ? { userAgent } : {}),
      }
      storeState.sessions.push(session)
      if (storeState.sessions.length > MAX_SESSIONS) {
        storeState.sessions.sort((a, b) => a.lastUsedAt - b.lastUsedAt)
        const evicted = storeState.sessions.splice(0, storeState.sessions.length - MAX_SESSIONS)
        for (const old of evicted) {
          closeSseClientsForSession(old.id)
          removeStagedUploadsForSession(old.id)
          options.webPush?.removeDevicesForSession(old.id)
        }
      }
      await persistStore()
      emitStatus()

      recordActivity({
        scope: 'application',
        repoPath: null,
        at: t,
        label: 'Remote Access: Sign in',
        detail: `Session started from ${clientIp}`,
        durationMs: 0,
        ok: true,
        error: '',
      })

      const cookie = formatSessionCookie(rawToken, secure, Math.floor(sessionTtlMs / 1000))
      const responseBody: RemoteWebSessionResponse = {
        authenticated: true,
        apiKeyConfigured: true,
        profileName: options.getProfileName?.() ?? 'Default',
        theme: options.getTheme?.() ?? 'dark',
        session: {
          createdAt: session.createdAt,
          lastUsedAt: session.lastUsedAt,
          expiresAt: session.expiresAt,
        },
      }
      sendJson(res, 200, responseBody, { 'Set-Cookie': cookie })
      return
    }

    // All remaining /api/* routes require authentication (and CSRF checks on mutations)
    if (isMutating) {
      verifyCsrf(req, secure)
    }

    const auth = authenticateRequest(req, secure)
    if (!auth) {
      sendJson(res, 401, { error: 'Authentication required.' })
      return
    }
    const session = auth.session
    const responseHeaders: Record<string, string | string[]> = {}
    if (auth.renewedCookie) {
      responseHeaders['Set-Cookie'] = auth.renewedCookie
    }

    // 3. Logout
    if (pathname === '/api/auth/logout') {
      if (method !== 'POST') {
        sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' })
        return
      }
      storeState.sessions = storeState.sessions.filter((item) => item.id !== session.id)
      closeSseClientsForSession(session.id)
      removeStagedUploadsForSession(session.id)
      options.webPush?.removeDevicesForSession(session.id)
      await persistStore()
      emitStatus()
      recordActivity({
        scope: 'application',
        repoPath: null,
        at: now(),
        label: 'Remote Access: Sign out',
        detail: `Session ended from ${resolveClientIp(req)}`,
        durationMs: 0,
        ok: true,
        error: '',
      })
      sendJson(res, 200, { ok: true }, { 'Set-Cookie': formatClearSessionCookies(secure) })
      return
    }

    // 3b. Current-device Web Push subscription management (strictly scoped to this session)
    if (pathname === '/api/push/device') {
      if (!options.webPush) {
        if (method === 'GET') {
          const empty: RemoteWebPushDeviceStateResponse = {
            supported: false,
            vapidPublicKey: null,
            device: null,
            cardReminders: options.getNotificationCategories?.().cardReminders ?? true,
          }
          sendJson(res, 200, empty, responseHeaders)
          return
        }
        sendJson(res, 503, { error: 'Web Push notifications are not available on this desktop instance.' }, responseHeaders)
        return
      }

      if (method === 'GET') {
        const vapidPublicKey = await options.webPush.getVapidPublicKey()
        options.webPush.touchSessionDevice(session.id)
        const device = options.webPush.getDeviceForSession(session.id)
        const payload: RemoteWebPushDeviceStateResponse = {
          supported: Boolean(vapidPublicKey),
          vapidPublicKey,
          device,
          cardReminders: options.getNotificationCategories?.().cardReminders ?? true,
        }
        sendJson(res, 200, payload, responseHeaders)
        return
      }

      if (method === 'POST') {
        const body = await readJsonBody(req, REMOTE_WEB_MAX_JSON_BODY_BYTES)
        if (!isPlainObject(body)) throw new HttpError(400, 'Expected a JSON object.')
        const vapidPublicKey = await options.webPush.getVapidPublicKey()
        if (!vapidPublicKey) {
          throw new HttpError(503, 'Web Push is currently unavailable.')
        }
        const device = options.webPush.enrollDevice({
          sessionId: session.id,
          subscription: body.subscription,
          name: body.name,
          userAgent: firstHeaderValue(req.headers['user-agent']),
          platform: body.platform,
          standalone: body.standalone,
        })
        emitStatus()
        sendJson(res, 201, { device }, responseHeaders)
        return
      }

      if (method === 'PATCH') {
        const body = await readJsonBody(req, REMOTE_WEB_MAX_JSON_BODY_BYTES)
        if (!isPlainObject(body)) throw new HttpError(400, 'Expected a JSON object.')
        const updated = options.webPush.renameSessionDevice(session.id, body.name)
        if (!updated) {
          throw new HttpError(404, 'This device is not currently subscribed to push notifications.')
        }
        sendJson(res, 200, { device: updated }, responseHeaders)
        return
      }

      if (method === 'DELETE') {
        const removedCount = options.webPush.removeDevicesForSession(session.id)
        emitStatus()
        sendJson(res, 200, { ok: true, removed: removedCount > 0 }, responseHeaders)
        return
      }

      sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET, POST, PATCH, DELETE' })
      return
    }

    // 3c. Profile notification category preferences synced live with settings.json (CSRF-protected on PATCH)
    if (pathname === '/api/push/preferences') {
      if (method === 'GET') {
        const categories = options.getNotificationCategories?.()
        const payload: RemoteWebPushPreferencesResponse = {
          cardReminders: categories ? categories.cardReminders : true,
        }
        sendJson(res, 200, payload, responseHeaders)
        return
      }
      if (method === 'PATCH') {
        if (!options.updateNotificationCategories) {
          throw new HttpError(501, 'Notification preferences are not configurable on this server.')
        }
        const body = await readJsonBody(req, REMOTE_WEB_MAX_JSON_BODY_BYTES)
        if (!isPlainObject(body) || typeof body.cardReminders !== 'boolean') {
          throw new HttpError(400, 'Expected JSON object with boolean "cardReminders".')
        }
        const updated = await options.updateNotificationCategories({
          cardReminders: body.cardReminders,
        })
        const payload: RemoteWebPushPreferencesResponse = {
          cardReminders: updated.cardReminders,
        }
        sendJson(res, 200, payload, responseHeaders)
        return
      }
      sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET, PATCH' })
      return
    }

    // 3d. Profile-wide durable notifications (REST + live SSE sync; local paths strictly stripped)
    if (pathname === '/api/notifications') {
      if (method === 'GET') {
        const list = options.notifications ? options.notifications.list() : []
        const sanitized = list.map(sanitizeNotificationForRemoteWeb)
        const payload: RemoteWebNotificationsListResponse = {
          notifications: sanitized,
          unreadCount: unreadNotificationCount(list),
        }
        sendJson(res, 200, payload, responseHeaders)
        return
      }
      if (method === 'DELETE') {
        const count = options.notifications ? options.notifications.clear() : 0
        sendJson(res, 200, { ok: true, count }, responseHeaders)
        return
      }
      sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET, DELETE' })
      return
    }

    if (pathname === '/api/notifications/read-all') {
      if (method !== 'POST') {
        sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' })
        return
      }
      const count = options.notifications ? options.notifications.markAllRead() : 0
      sendJson(res, 200, { ok: true, count }, responseHeaders)
      return
    }

    const notifReadMatch = /^\/api\/notifications\/([^/]+)\/read$/.exec(pathname)
    if (notifReadMatch) {
      if (method !== 'POST') {
        sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' })
        return
      }
      let notifId = ''
      try {
        notifId = decodeURIComponent(notifReadMatch[1]!)
      } catch {
        throw new HttpError(400, 'Invalid notification ID.')
      }
      if (!isValidNotificationId(notifId)) {
        throw new HttpError(400, 'Invalid notification ID.')
      }
      const changed = options.notifications ? options.notifications.markRead(notifId) : false
      sendJson(res, 200, { ok: true, id: notifId, changed }, responseHeaders)
      return
    }

    const notifItemMatch = /^\/api\/notifications\/([^/]+)$/.exec(pathname)
    if (notifItemMatch) {
      if (method !== 'DELETE') {
        sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'DELETE' })
        return
      }
      let notifId = ''
      try {
        notifId = decodeURIComponent(notifItemMatch[1]!)
      } catch {
        throw new HttpError(400, 'Invalid notification ID.')
      }
      if (!isValidNotificationId(notifId)) {
        throw new HttpError(400, 'Invalid notification ID.')
      }
      const removed = options.notifications ? options.notifications.remove(notifId) : false
      sendJson(res, 200, { ok: true, id: notifId, removed }, responseHeaders)
      return
    }

    // 4. SSE live events stream
    if (pathname === '/api/events') {
      if (method !== 'GET') {
        sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET' })
        return
      }
      res.writeHead(
        200,
        securityHeaders({
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-store',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
          ...responseHeaders,
        }),
      )
      res.flushHeaders?.()
      res.write(': connected\n\n')
      const client: SseClient = {
        sessionId: session.id,
        tokenHash: session.tokenHash,
        res,
        heartbeat: setInterval(() => {
          if (!isSessionStillValid(session.id, session.tokenHash)) {
            closeSseClient(client)
            return
          }
          if (res.writableEnded || res.destroyed) {
            closeSseClient(client)
            return
          }
          try {
            res.write(': keepalive\n\n')
          } catch {
            closeSseClient(client)
          }
        }, sseHeartbeatMs),
      }
      client.heartbeat.unref?.()
      sseClients.add(client)
      const cleanup = () => closeSseClient(client)
      req.on('close', cleanup)
      res.on('close', cleanup)
      return
    }

    // 5. Bots collection: /api/bots
    if (pathname === '/api/bots') {
      if (method === 'GET') {
        const [list, mcpList] = await Promise.all([
          options.bots.list(),
          options.mcp ? options.mcp.list().catch(() => ({ servers: [] })) : Promise.resolve({ servers: [] }),
        ])
        const body: RemoteWebBotListResponse = {
          bots: list.bots.map(sanitizeBotSummaryForWeb),
          groups: list.groups,
          builtinGroupCollapsed: list.builtinGroupCollapsed,
          defaultModel: list.defaultModel,
          defaultReasoningEffort: list.defaultReasoningEffort,
          models: list.models,
          ...(list.cliHarnesses !== undefined ? { cliHarnesses: list.cliHarnesses } : {}),
          mcpServers: sanitizeMcpServersForWeb(mcpList.servers),
          messageCollapseMaxLines: resolveMessageCollapseMaxLines(),
          degraded: sanitizeDegradedInfoForWeb(list.degraded),
        }
        sendJson(res, 200, body, responseHeaders)
        return
      }
      if (method === 'POST') {
        const body = await readJsonBody(req, REMOTE_WEB_MAX_JSON_BODY_BYTES)
        if (!isPlainObject(body)) throw new HttpError(400, 'Expected a JSON object.')
        const input: CreateBotInput = {
          name: typeof body.name === 'string' ? body.name : '',
          about: typeof body.about === 'string' ? body.about : '',
          ...(body.backend !== undefined ? { backend: body.backend as CreateBotInput['backend'] } : {}),
          ...(body.harnessId !== undefined
            ? { harnessId: body.harnessId === null ? null : String(body.harnessId) }
            : {}),
          ...(body.cliModel !== undefined
            ? { cliModel: body.cliModel === null ? null : String(body.cliModel) }
            : {}),
          ...(body.cliReasoningEffort !== undefined
            ? { cliReasoningEffort: body.cliReasoningEffort === null ? null : String(body.cliReasoningEffort) }
            : {}),
          ...(body.instructions !== undefined
            ? {
                instructions: (() => {
                  const check = validateBotInstructions(body.instructions)
                  if (!check.ok) throw new HttpError(400, check.error)
                  return check.value
                })(),
              }
            : {}),
          ...(body.model !== undefined ? { model: parseModelRefInput(body.model) } : {}),
          ...(body.reasoningEffort !== undefined
            ? {
                reasoningEffort:
                  body.reasoningEffort === null
                    ? null
                    : (validReasoningEffort(body.reasoningEffort) ??
                      (() => {
                        throw new HttpError(400, 'Invalid reasoning effort.')
                      })()),
              }
            : {}),
          ...(Array.isArray(body.mcpServers)
            ? { mcpServers: body.mcpServers.filter((item): item is string => typeof item === 'string') }
            : {}),
          ...(body.avatarColor !== undefined
            ? {
                avatarColor: isValidBotAvatarColor(body.avatarColor)
                  ? body.avatarColor
                  : (() => {
                      throw new HttpError(400, 'Invalid avatar color.')
                    })(),
              }
            : {}),
          ...(body.avatarEmoji !== undefined
            ? {
                avatarEmoji: (() => {
                  const check = validateBotAvatarEmoji(body.avatarEmoji)
                  if (!check.ok) throw new HttpError(400, check.error)
                  return check.emoji
                })(),
              }
            : {}),
        }
        const created = await options.bots.create(input)
        sendJson(res, 201, sanitizeBotSummaryForWeb(created), responseHeaders)
        return
      }
      sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET, POST' })
      return
    }

    // 5b. Bot sections (groups): /api/bot-groups[/...]
    if (pathname === '/api/bot-groups') {
      if (method === 'POST') {
        const body = await readJsonBody(req, REMOTE_WEB_MAX_JSON_BODY_BYTES)
        if (!isPlainObject(body)) throw new HttpError(400, 'Expected a JSON object.')
        if (body.name !== undefined && typeof body.name !== 'string') {
          throw new HttpError(400, 'Section name must be a string.')
        }
        const created = await options.bots.createGroup(body.name)
        sendJson(res, 201, created, responseHeaders)
        return
      }
      sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' })
      return
    }

    if (pathname === '/api/bot-groups/reorder') {
      if (method === 'POST') {
        const body = await readJsonBody(req, REMOTE_WEB_MAX_JSON_BODY_BYTES)
        if (!isPlainObject(body) || !Array.isArray(body.orderedIds) || !body.orderedIds.every((id) => typeof id === 'string')) {
          throw new HttpError(400, 'orderedIds must be an array of section IDs.')
        }
        const groups = await options.bots.reorderGroups(body.orderedIds)
        sendJson(res, 200, { groups }, responseHeaders)
        return
      }
      sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' })
      return
    }

    const groupSegments = pathname.split('/').filter(Boolean)
    if (groupSegments[0] === 'api' && groupSegments[1] === 'bot-groups' && groupSegments.length === 3) {
      let groupId: string
      try {
        groupId = decodeURIComponent(groupSegments[2])
      } catch {
        throw new HttpError(400, 'Invalid section ID.')
      }
      if (!isValidBotGroupId(groupId)) {
        throw new HttpError(400, 'Invalid section ID.')
      }
      if (method === 'PATCH') {
        const body = await readJsonBody(req, REMOTE_WEB_MAX_JSON_BODY_BYTES)
        if (!isPlainObject(body)) throw new HttpError(400, 'Expected a JSON object.')
        const hasName = body.name !== undefined
        const hasCollapsed = body.collapsed !== undefined
        if (!hasName && !hasCollapsed) {
          throw new HttpError(400, 'Expected name or collapsed in request body.')
        }
        if (hasName) {
          if (typeof body.name !== 'string') throw new HttpError(400, 'Section name must be a string.')
          if (isBuiltinBotGroupId(groupId)) throw new HttpError(400, 'Built-in sections cannot be renamed.')
        }
        if (hasCollapsed && typeof body.collapsed !== 'boolean') {
          throw new HttpError(400, 'collapsed must be a boolean.')
        }
        let updatedGroup: Awaited<ReturnType<BotsApi['renameGroup']>> | undefined
        if (hasName) {
          updatedGroup = await options.bots.renameGroup(groupId, body.name as string)
        }
        if (hasCollapsed) {
          await options.bots.setGroupCollapsed(groupId, body.collapsed as boolean)
          if (updatedGroup) updatedGroup = { ...updatedGroup, collapsed: body.collapsed as boolean }
        }
        sendJson(res, 200, updatedGroup ? { ok: true, group: updatedGroup } : { ok: true }, responseHeaders)
        return
      }
      if (method === 'DELETE') {
        if (isBuiltinBotGroupId(groupId)) {
          throw new HttpError(400, 'Built-in sections cannot be deleted.')
        }
        await options.bots.deleteGroup(groupId)
        sendJson(res, 200, { ok: true }, responseHeaders)
        return
      }
      sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'PATCH, DELETE' })
      return
    }

    const decodePathSegment = (rawSegment: string, label: string): string => {
      try {
        return decodeURIComponent(rawSegment)
      } catch {
        throw new HttpError(400, `Invalid ${label}.`)
      }
    }

    // 5b. Profile Skill Library & External Sources: /api/skill-library[/...]
    const allSegments = pathname.split('/').filter(Boolean)
    if (allSegments[0] === 'api' && allSegments[1] === 'skill-library') {
      const SKILL_LIB_UPLOAD_SCOPE = '__skill_library__'

      // GET /api/skill-library
      if (allSegments.length === 2) {
        if (method !== 'GET') {
          sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET' })
          return
        }
        if (!options.bots.listSkillLibrary) {
          throw new HttpError(501, 'Skill Library is unavailable.')
        }
        const rawKind = searchParams.get('kind')
        const kind =
          rawKind === 'managed' || rawKind === 'external' || rawKind === 'all' ? rawKind : undefined
        const query = searchParams.get('query') ?? undefined
        const sourceId = searchParams.get('sourceId') ?? undefined
        const raw = await options.bots.listSkillLibrary({
          ...(kind ? { kind } : {}),
          ...(query?.trim() ? { query } : {}),
          ...(sourceId?.trim() ? { sourceId } : {}),
        })
        const sanitized: RemoteWebSkillLibraryListResponse = {
          managed: raw.managed.map(sanitizeManagedSkillForRemoteWeb),
          external: raw.external.map(sanitizeExternalSkillForRemoteWeb),
          sources: raw.sources.map(sanitizeExternalSourceForRemoteWeb),
          ...(raw.degraded
            ? {
                degraded: true,
                degradedMessage: raw.degradedMessage ? stripLocalPathsFromText(raw.degradedMessage) : null,
              }
            : {}),
        }
        sendJson(res, 200, sanitized, responseHeaders)
        return
      }

      // POST /api/skill-library/uploads
      if (allSegments.length === 3 && allSegments[2] === 'uploads') {
        if (method !== 'POST') {
          sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' })
          return
        }
        pruneExpiredUploads()
        let sessionUploadCount = 0
        for (const entry of stagedUploads.values()) {
          if (entry.sessionId === session.id) sessionUploadCount++
        }
        if (sessionUploadCount >= MAX_STAGED_UPLOADS_PER_SESSION) {
          throw new HttpError(429, 'Too many pending uploaded files. Save or remove pending files first.')
        }
        const rawFilenameHeader = firstHeaderValue(req.headers['x-filename']) || searchParams.get('filename') || 'file'
        let decodedFilename = rawFilenameHeader
        try {
          decodedFilename = decodeURIComponent(rawFilenameHeader)
        } catch {
          decodedFilename = rawFilenameHeader
        }
        const safeFilename = sanitizeAttachmentFilename(decodedFilename)
        const declaredContentType = firstHeaderValue(req.headers['content-type']).split(';')[0]?.trim() ?? ''
        const mimeType =
          declaredContentType && declaredContentType !== 'application/octet-stream'
            ? declaredContentType
            : inferMimeTypeFromName(safeFilename)
        const kind = classifyAttachmentKind(mimeType, safeFilename)
        const contentLengthHeader = firstHeaderValue(req.headers['content-length'])
        if (contentLengthHeader) {
          const declared = Number(contentLengthHeader)
          if (Number.isFinite(declared) && declared > REMOTE_WEB_MAX_UPLOAD_BYTES) {
            throw new HttpError(413, 'Uploaded file exceeds the 50 MB size limit.')
          }
        }
        const uploadId = randomUUID()
        const dirPath = path.join(stagingRootDir(), uploadId)
        const filePath = path.join(dirPath, safeFilename)
        await fs.mkdir(dirPath, { recursive: true, mode: 0o700 })
        let sizeBytes = 0
        const writeStream = createWriteStream(filePath, { mode: 0o600 })
        try {
          await new Promise<void>((resolve, reject) => {
            let settled = false
            const fail = (err: Error) => {
              if (settled) return
              settled = true
              writeStream.destroy()
              reject(err)
            }
            writeStream.on('error', fail)
            writeStream.on('finish', () => {
              if (!settled) {
                settled = true
                resolve()
              }
            })
            req.on('aborted', () => fail(new HttpError(400, 'Upload aborted.')))
            req.on('error', fail)
            req.on('data', (chunk: Buffer | string) => {
              const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
              sizeBytes += buf.byteLength
              if (sizeBytes > REMOTE_WEB_MAX_UPLOAD_BYTES) {
                fail(new HttpError(413, 'Uploaded file exceeds the 50 MB size limit.'))
                return
              }
              if (!writeStream.write(buf)) {
                req.pause()
                writeStream.once('drain', () => req.resume())
              }
            })
            req.on('end', () => {
              if (!settled) writeStream.end()
            })
          })
        } catch (error) {
          await fs.rm(dirPath, { recursive: true, force: true }).catch(() => undefined)
          throw error
        }
        stagedUploads.set(uploadId, {
          uploadId,
          sessionId: session.id,
          botId: SKILL_LIB_UPLOAD_SCOPE,
          name: safeFilename,
          mimeType,
          sizeBytes,
          kind,
          dirPath,
          filePath,
          createdAt: now(),
        })
        const payload: RemoteWebUploadedAttachment = {
          uploadId,
          name: safeFilename,
          mimeType,
          sizeBytes,
          kind,
        }
        sendJson(res, 201, payload, responseHeaders)
        return
      }

      // DELETE /api/skill-library/uploads/:uploadId
      if (allSegments.length === 4 && allSegments[2] === 'uploads') {
        if (method !== 'DELETE') {
          sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'DELETE' })
          return
        }
        const uploadId = decodePathSegment(allSegments[3], 'upload ID')
        const entry = stagedUploads.get(uploadId)
        if (entry && entry.sessionId === session.id && entry.botId === SKILL_LIB_UPLOAD_SCOPE) {
          await removeStagedUpload(uploadId)
        }
        sendJson(res, 200, { ok: true }, responseHeaders)
        return
      }

      // POST /api/skill-library/skills
      if (allSegments.length === 3 && allSegments[2] === 'skills') {
        if (method !== 'POST') {
          sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' })
          return
        }
        if (!options.bots.saveLibrarySkill) throw new HttpError(501, 'Skill Library is unavailable.')
        const body = await readJsonBody(req, REMOTE_WEB_MAX_JSON_BODY_BYTES)
        if (!isPlainObject(body)) throw new HttpError(400, 'Expected a JSON object.')
        const id =
          body.id !== undefined && body.id !== null
            ? Number.isInteger(body.id) && (body.id as number) > 0
              ? (body.id as number)
              : (() => {
                  throw new HttpError(400, 'Invalid skill ID.')
                })()
            : undefined
        const name = typeof body.name === 'string' ? body.name : ''
        const rawDescription = typeof body.description === 'string' ? body.description : ''
        const content = typeof body.content === 'string' ? body.content : ''
        const descResult = validateSkillDescription(rawDescription)
        const validationErr =
          skillNameError(name) ?? (descResult.ok ? undefined : descResult.error) ?? skillContentError(content)
        if (validationErr || !descResult.ok) {
          throw new HttpError(400, validationErr ?? 'Skill description is required.')
        }
        const includeInAllBots =
          typeof body.includeInAllBots === 'boolean' ? body.includeInAllBots : undefined
        const addUploadIds = Array.isArray(body.addUploadIds)
          ? body.addUploadIds.filter((item): item is string => typeof item === 'string')
          : []
        const removeAttachmentIds = Array.isArray(body.removeAttachmentIds)
          ? body.removeAttachmentIds.filter((item): item is string => typeof item === 'string')
          : []
        const staged =
          addUploadIds.length > 0 ? consumeStagedUploads(session.id, SKILL_LIB_UPLOAD_SCOPE, addUploadIds) : null
        // Only remove staged uploads after saveLibrarySkill succeeds so users can fix validation/collision errors and retry.
        const result = await options.bots.saveLibrarySkill({
          ...(id !== undefined ? { id } : {}),
          name: name.trim(),
          description: descResult.description,
          content: content.trim(),
          ...(includeInAllBots !== undefined ? { includeInAllBots } : {}),
          ...(staged ? { addAttachments: staged.attachments } : {}),
          ...(removeAttachmentIds.length > 0 ? { removeAttachmentIds } : {}),
        })
        await staged?.cleanup()
        sendJson(
          res,
          200,
          { ...result, skill: sanitizeManagedSkillForRemoteWeb(result.skill) },
          responseHeaders,
        )
        return
      }

      // GET /api/skill-library/skills/:id/delete-impact
      if (allSegments.length === 5 && allSegments[2] === 'skills' && allSegments[4] === 'delete-impact') {
        if (method !== 'GET') {
          sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET' })
          return
        }
        if (!options.bots.getLibrarySkillDeleteImpact) throw new HttpError(501, 'Skill Library is unavailable.')
        const skillId = Number(allSegments[3])
        if (!Number.isInteger(skillId) || skillId <= 0) throw new HttpError(400, 'Invalid library skill ID.')
        const impact = await options.bots.getLibrarySkillDeleteImpact(skillId)
        if (!impact) throw new HttpError(404, 'Library skill not found.')
        sendJson(res, 200, impact, responseHeaders)
        return
      }

      // DELETE /api/skill-library/skills/:id
      if (allSegments.length === 4 && allSegments[2] === 'skills') {
        if (method !== 'DELETE') {
          sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'DELETE' })
          return
        }
        if (!options.bots.deleteLibrarySkill) throw new HttpError(501, 'Skill Library is unavailable.')
        const skillId = Number(allSegments[3])
        if (!Number.isInteger(skillId) || skillId <= 0) throw new HttpError(400, 'Invalid library skill ID.')
        const deleted = await options.bots.deleteLibrarySkill(skillId)
        sendJson(res, 200, deleted, responseHeaders)
        return
      }

      // GET /api/skill-library/skills/:source/:id
      if (allSegments.length === 5 && allSegments[2] === 'skills') {
        if (method !== 'GET') {
          sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET' })
          return
        }
        if (!options.bots.getLibrarySkillDetail) throw new HttpError(501, 'Skill Library is unavailable.')
        const src = allSegments[3]
        if (!isValidSharedSkillSourceKind(src)) throw new HttpError(400, 'Invalid skill source.')
        const skillId = decodePathSegment(allSegments[4], 'skill ID')
        const detail = await options.bots.getLibrarySkillDetail({ source: src, id: skillId })
        if (!detail) throw new HttpError(404, 'Skill not found.')
        const sanitized: RemoteWebSkillLibraryDetailResponse =
          detail.source === 'library'
            ? {
                source: 'library',
                skill: sanitizeManagedSkillForRemoteWeb(detail.skill),
                attachments: detail.attachments.map(sanitizeLibraryAttachmentForRemoteWeb),
                bots: detail.bots,
                amendments: detail.amendments,
              }
            : {
                source: 'external',
                skill: sanitizeExternalSkillForRemoteWeb(detail.skill),
                content: detail.content,
                files: detail.files,
                scripts: detail.scripts,
                sourceInfo: sanitizeExternalSourceForRemoteWeb(detail.sourceInfo),
                bots: detail.bots,
              }
        sendJson(res, 200, sanitized, responseHeaders)
        return
      }

      // POST /api/skill-library/skills/:source/:id/include-all
      if (allSegments.length === 6 && allSegments[2] === 'skills' && allSegments[5] === 'include-all') {
        if (method !== 'POST') {
          sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' })
          return
        }
        if (!options.bots.setLibrarySkillIncludeInAllBots) throw new HttpError(501, 'Skill Library is unavailable.')
        const src = allSegments[3]
        if (!isValidSharedSkillSourceKind(src)) throw new HttpError(400, 'Invalid skill source.')
        const skillId = decodePathSegment(allSegments[4], 'skill ID')
        const body = await readJsonBody(req, REMOTE_WEB_MAX_JSON_BODY_BYTES)
        if (!isPlainObject(body) || typeof body.includeInAllBots !== 'boolean') {
          throw new HttpError(400, 'includeInAllBots (boolean) is required.')
        }
        const resInclude = await options.bots.setLibrarySkillIncludeInAllBots(
          { source: src, id: skillId },
          body.includeInAllBots,
        )
        sendJson(res, 200, resInclude, responseHeaders)
        return
      }

      // GET /api/skill-library/attachments/:attachmentId/content
      if (allSegments.length === 5 && allSegments[2] === 'attachments' && allSegments[4] === 'content') {
        if (method !== 'GET' && method !== 'HEAD') {
          sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET, HEAD' })
          return
        }
        if (!options.bots.getLibraryAttachment && (!options.bots.listSkillLibrary || !options.bots.getLibrarySkillDetail)) {
          throw new HttpError(501, 'Skill Library is unavailable.')
        }
        const attachmentId = decodePathSegment(allSegments[3], 'attachment ID')
        if (!attachmentId || attachmentId.includes('/') || attachmentId.includes('\\') || attachmentId.includes('..')) {
          throw new HttpError(400, 'Invalid attachment ID.')
        }
        let foundAtt:
          | {
              id: string
              storedPath: string
              thumbnailPath?: string | null
              originalName: string
              mimeType: string
              kind: string
            }
          | null = null
        if (options.bots.getLibraryAttachment) {
          foundAtt = await options.bots.getLibraryAttachment(attachmentId)
        } else if (options.bots.listSkillLibrary && options.bots.getLibrarySkillDetail) {
          const libList = await options.bots.listSkillLibrary({ kind: 'managed' })
          for (const m of libList.managed) {
            const det = await options.bots.getLibrarySkillDetail({ source: 'library', id: String(m.id) })
            if (det && det.source === 'library') {
              const hit = det.attachments.find((a) => a.id === attachmentId)
              if (hit) {
                foundAtt = hit
                break
              }
            }
          }
        }
        if (!foundAtt) throw new HttpError(404, 'Library attachment not found.')
        const expectedDir = await fs.realpath(profileSkillAttachmentsDir(options.dataDir())).catch(() => null)
        if (!expectedDir) throw new HttpError(403, 'Attachment path is not permitted.')
        const wantThumb = searchParams.get('thumbnail') === '1' || searchParams.get('thumbnail') === 'true'
        let servingThumbnail = false
        let realTarget: string | null = null
        if (wantThumb && foundAtt.thumbnailPath) {
          const thumbReal = await fs.realpath(foundAtt.thumbnailPath).catch(() => null)
          if (thumbReal && isInsideRealDir(expectedDir, thumbReal)) {
            const thumbStat = await fs.stat(thumbReal).catch(() => null)
            if (thumbStat?.isFile()) {
              realTarget = thumbReal
              servingThumbnail = true
            }
          }
        }
        if (!realTarget) {
          const storedReal = await fs.realpath(foundAtt.storedPath).catch(() => null)
          if (!storedReal || !isInsideRealDir(expectedDir, storedReal)) {
            throw new HttpError(403, 'Attachment path is not permitted.')
          }
          realTarget = storedReal
        }
        const stat = await fs.stat(realTarget).catch(() => null)
        if (!stat || !stat.isFile()) throw new HttpError(404, 'Attachment file not found.')
        const forceDownload = searchParams.get('download') === '1' || searchParams.get('download') === 'true'
        const normalizedMime = servingThumbnail
          ? inferMimeTypeFromName(realTarget, 'image/jpeg').trim().toLowerCase().split(';')[0] ?? 'image/jpeg'
          : (foundAtt.mimeType || inferMimeTypeFromName(foundAtt.originalName))
              .trim()
              .toLowerCase()
              .split(';')[0] ?? 'application/octet-stream'
        const canInline = !forceDownload && SAFE_INLINE_IMAGE_MIMES.has(normalizedMime)
        const safeContentType = canInline
          ? normalizedMime
          : DANGEROUS_DOWNLOAD_MIMES.has(normalizedMime)
            ? 'application/octet-stream'
            : normalizedMime || 'application/octet-stream'
        const downloadHeaders: Record<string, string | string[]> = {
          ...responseHeaders,
          'Content-Type': safeContentType,
          'Content-Length': String(stat.size),
          'Content-Disposition': formatContentDisposition(canInline ? 'inline' : 'attachment', foundAtt.originalName),
          'Cache-Control': 'private, no-store',
          'Content-Security-Policy': 'sandbox',
        }
        res.writeHead(200, securityHeaders(downloadHeaders))
        if (method === 'HEAD') {
          res.end()
          return
        }
        const stream = createReadStream(realTarget)
        stream.on('error', () => {
          if (!res.headersSent) sendText(res, 500, 'Failed to read attachment.')
          else res.destroy()
        })
        stream.pipe(res)
        return
      }

      // External skill sources: /api/skill-library/sources[/rescan | /:sourceId | /:sourceId/enabled]
      if (allSegments[2] === 'sources') {
        if (allSegments.length === 3) {
          if (method !== 'GET') {
            sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET' })
            return
          }
          if (!options.bots.listExternalSkillSources) throw new HttpError(501, 'Skill Library is unavailable.')
          const sources = await options.bots.listExternalSkillSources()
          sendJson(res, 200, { sources: sources.map(sanitizeExternalSourceForRemoteWeb) }, responseHeaders)
          return
        }
        if (allSegments.length === 4 && allSegments[3] === 'rescan') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' })
            return
          }
          if (!options.bots.rescanExternalSkillSources) throw new HttpError(501, 'Skill Library is unavailable.')
          const body = await readJsonBody(req, REMOTE_WEB_MAX_JSON_BODY_BYTES).catch(() => ({}))
          const sourceId =
            isPlainObject(body) && typeof body.sourceId === 'string' && body.sourceId.trim()
              ? body.sourceId.trim()
              : undefined
          const resScan = await options.bots.rescanExternalSkillSources(sourceId)
          sendJson(res, 200, resScan, responseHeaders)
          return
        }
        if (allSegments.length === 5 && allSegments[4] === 'enabled') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' })
            return
          }
          if (!options.bots.setExternalSkillSourceEnabled) throw new HttpError(501, 'Skill Library is unavailable.')
          const sourceId = decodePathSegment(allSegments[3], 'source ID')
          const body = await readJsonBody(req, REMOTE_WEB_MAX_JSON_BODY_BYTES)
          if (!isPlainObject(body) || typeof body.enabled !== 'boolean') {
            throw new HttpError(400, 'enabled (boolean) is required.')
          }
          const updated = await options.bots.setExternalSkillSourceEnabled(sourceId, body.enabled)
          sendJson(res, 200, { source: sanitizeExternalSourceForRemoteWeb(updated) }, responseHeaders)
          return
        }
        if (allSegments.length === 4) {
          if (method !== 'DELETE') {
            sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'DELETE' })
            return
          }
          if (!options.bots.removeExternalSkillSource) throw new HttpError(501, 'Skill Library is unavailable.')
          const sourceId = decodePathSegment(allSegments[3], 'source ID')
          const removed = await options.bots.removeExternalSkillSource(sourceId)
          sendJson(res, 200, { removed }, responseHeaders)
          return
        }
      }
    }

    // 6. Per-bot routes: /api/bots/:botId[/...]
    const segments = pathname.split('/').filter(Boolean)
    if (segments[0] === 'api' && segments[1] === 'bots' && segments.length >= 3) {
      let botId: string
      try {
        botId = decodeURIComponent(segments[2])
      } catch {
        throw new HttpError(400, 'Invalid bot ID.')
      }
      if (!isValidBotId(botId)) {
        throw new HttpError(400, 'Invalid bot ID.')
      }

      const toRemoteBotDetailResponse = (
        detail: Awaited<ReturnType<BotsApi['open']>>,
      ): RemoteWebBotDetailResponse => ({
        bot: sanitizeBotSummaryForWeb(detail.bot),
        transcript: sanitizeTranscriptForWeb(detail.transcript, botId),
        ...(detail.transcriptPage ? { transcriptPage: detail.transcriptPage } : {}),
        model: detail.model,
        reasoningEffort: detail.reasoningEffort,
        models: detail.models,
        ...(detail.counts ? { counts: detail.counts } : {}),
        ...(detail.latestPin !== undefined ? { latestPin: detail.latestPin } : {}),
        ...(detail.referencedPins ? { referencedPins: detail.referencedPins } : {}),
        ...(detail.referencedAttachments
          ? { referencedAttachments: detail.referencedAttachments.map(sanitizeAttachmentForWeb) }
          : {}),
        timezone: safeRoutineTimezone(options.getTimezone?.() ?? DEFAULT_USER_CONTEXT_TIMEZONE),
      })

      // /api/bots/:botId
      if (segments.length === 3) {
        if (method === 'GET') {
          const detail = await options.bots.open(botId)
          sendJson(res, 200, toRemoteBotDetailResponse(detail), responseHeaders)
          return
        }
        if (method === 'PATCH') {
          const body = await readJsonBody(req, REMOTE_WEB_MAX_JSON_BODY_BYTES)
          if (!isPlainObject(body)) throw new HttpError(400, 'Expected a JSON object.')
          if (body.parentBotId !== undefined) {
            throw new HttpError(400, 'Bot parentage cannot be changed after creation.')
          }
          if (body.groupId !== undefined) {
            throw new HttpError(400, 'Use POST /api/bots/:botId/group to change a top-level bot section.')
          }
          if (body.pinned !== undefined) {
            throw new HttpError(400, 'Use POST /api/bots/:botId/pin to change a top-level bot pin state.')
          }
          const patch: UpdateBotInput = {}
          if (body.name !== undefined) {
            if (typeof body.name !== 'string') throw new HttpError(400, 'Invalid bot name.')
            patch.name = body.name
          }
          if (body.about !== undefined) {
            if (typeof body.about !== 'string') throw new HttpError(400, 'Invalid bot about.')
            patch.about = body.about
          }
          if (body.backend !== undefined) {
            patch.backend = body.backend as UpdateBotInput['backend']
          }
          if (body.harnessId !== undefined) {
            patch.harnessId = body.harnessId === null ? null : String(body.harnessId)
          }
          if (body.cliModel !== undefined) {
            if (body.cliModel !== null && typeof body.cliModel !== 'string') {
              throw new HttpError(400, 'Invalid CLI model.')
            }
            patch.cliModel = body.cliModel
          }
          if (body.cliReasoningEffort !== undefined) {
            if (body.cliReasoningEffort !== null && typeof body.cliReasoningEffort !== 'string') {
              throw new HttpError(400, 'Invalid CLI reasoning effort.')
            }
            patch.cliReasoningEffort = body.cliReasoningEffort
          }
          if (body.instructions !== undefined) {
            const check = validateBotInstructions(body.instructions)
            if (!check.ok) throw new HttpError(400, check.error)
            patch.instructions = check.value
          }
          if (body.model !== undefined) {
            patch.model = parseModelRefInput(body.model)
          }
          if (body.reasoningEffort !== undefined) {
            if (body.reasoningEffort === null) {
              patch.reasoningEffort = null
            } else {
              const effort = validReasoningEffort(body.reasoningEffort)
              if (!effort) throw new HttpError(400, 'Invalid reasoning effort.')
              patch.reasoningEffort = effort
            }
          }
          if (body.settings !== undefined) {
            if (!isPlainObject(body.settings)) throw new HttpError(400, 'Invalid bot settings.')
            patch.settings = {
              ...(typeof body.settings.showThinkingAndTools === 'boolean'
                ? { showThinkingAndTools: body.settings.showThinkingAndTools }
                : {}),
            }
          }
          if (body.mcpServers !== undefined) {
            if (!Array.isArray(body.mcpServers)) throw new HttpError(400, 'Invalid MCP servers list.')
            patch.mcpServers = body.mcpServers.filter((item): item is string => typeof item === 'string')
          }
          if (body.avatarKind !== undefined) {
            if (!isValidBotAvatarKind(body.avatarKind)) throw new HttpError(400, 'Invalid avatar kind.')
            patch.avatarKind = body.avatarKind
          }
          if (body.avatarColor !== undefined) {
            if (!isValidBotAvatarColor(body.avatarColor)) throw new HttpError(400, 'Invalid avatar color.')
            patch.avatarColor = body.avatarColor
          }
          if (body.avatarEmoji !== undefined) {
            const check = validateBotAvatarEmoji(body.avatarEmoji)
            if (!check.ok) throw new HttpError(400, check.error)
            patch.avatarEmoji = check.emoji
          }
          const updated = await options.bots.update(botId, patch)
          sendJson(res, 200, sanitizeBotSummaryForWeb(updated), responseHeaders)
          return
        }
        if (method === 'DELETE') {
          await options.bots.delete(botId)
          sendJson(res, 200, { ok: true }, responseHeaders)
          return
        }
        sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET, PATCH, DELETE' })
        return
      }

      const sub = segments[3]

      // Team & participants: GET /api/bots/:botId/team
      if (segments.length === 4 && sub === 'team') {
        if (method !== 'GET') {
          sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET' })
          return
        }
        const rawBeforeSeq = searchParams.get('beforeSeq')
        let beforeSeq: number | undefined
        if (rawBeforeSeq !== null && rawBeforeSeq !== '') {
          if (!/^\d+$/.test(rawBeforeSeq)) {
            throw new HttpError(400, 'beforeSeq must be a positive integer.')
          }
          beforeSeq = Number(rawBeforeSeq)
          if (!Number.isSafeInteger(beforeSeq) || beforeSeq <= 0) {
            throw new HttpError(400, 'beforeSeq must be a positive integer.')
          }
        }
        const rawFilter = searchParams.get('filter')
        let filter: BotTeamEventFilter | undefined
        if (rawFilter !== null && rawFilter !== '') {
          if (rawFilter !== 'all' && rawFilter !== 'messages' && rawFilter !== 'lifecycle') {
            throw new HttpError(400, 'filter must be all, messages, or lifecycle.')
          }
          filter = rawFilter
        }
        const rawLimit = searchParams.get('limit')
        let limit: number | undefined
        if (rawLimit !== null && rawLimit !== '') {
          if (!/^\d+$/.test(rawLimit)) {
            throw new HttpError(400, 'limit must be a positive integer.')
          }
          limit = Number(rawLimit)
          if (!Number.isSafeInteger(limit) || limit <= 0) {
            throw new HttpError(400, 'limit must be a positive integer.')
          }
        }
        const rawQuery = searchParams.get('query')?.trim()
        const detail = await options.bots.getTeam(botId, {
          ...(beforeSeq !== undefined ? { beforeSeq } : {}),
          ...(filter !== undefined ? { filter } : {}),
          ...(rawQuery ? { query: rawQuery } : {}),
          ...(limit !== undefined ? { limit } : {}),
        })
        sendJson(res, 200, sanitizeBotTeamDetailForWeb(detail), responseHeaders)
        return
      }

      // Team Cards — Boards: /api/bots/:botId/boards...
      if (sub === 'boards') {
        if (segments.length === 4) {
          if (method === 'GET') {
            if (!options.bots.listTeamBoards) throw new HttpError(501, 'Team boards are not available.')
            const includeArchived = searchParams.get('includeArchived') === '1' || searchParams.get('includeArchived') === 'true'
            const result = await options.bots.listTeamBoards(botId, { includeArchived })
            sendJson(res, 200, result, responseHeaders)
            return
          }
          if (method === 'POST') {
            if (!options.bots.createTeamBoard) throw new HttpError(501, 'Team boards are not available.')
            const body = (await readJsonBody(req, REMOTE_WEB_MAX_JSON_BODY_BYTES)) as Record<string, unknown>
            const created = await options.bots.createTeamBoard(botId, {
              name: typeof body?.name === 'string' ? body.name : '',
              ...(typeof body?.description === 'string' ? { description: body.description } : {}),
              ...(body?.color !== undefined ? { color: body.color as never } : {}),
            })
            sendJson(res, 201, created, responseHeaders)
            return
          }
          sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET, POST' })
          return
        }

        const boardId = segments[4]
        if (!boardId) throw new HttpError(400, 'boardId is required.')

        if (segments.length === 5) {
          if (method === 'GET') {
            if (!options.bots.getTeamBoard) throw new HttpError(501, 'Team boards are not available.')
            const includeArchived = searchParams.get('includeArchived') === '1' || searchParams.get('includeArchived') === 'true'
            const detail = await options.bots.getTeamBoard(botId, boardId, { includeArchived })
            sendJson(res, 200, detail, responseHeaders)
            return
          }
          if (method === 'PATCH') {
            if (!options.bots.updateTeamBoard) throw new HttpError(501, 'Team boards are not available.')
            const body = (await readJsonBody(req, REMOTE_WEB_MAX_JSON_BODY_BYTES)) as Record<string, unknown>
            const updated = await options.bots.updateTeamBoard(botId, boardId, {
              ...(body?.name !== undefined ? { name: body.name as string } : {}),
              ...(body?.description !== undefined ? { description: body.description as string } : {}),
              ...(body?.color !== undefined ? { color: body.color as never } : {}),
              ...(body?.expectedVersion !== undefined ? { expectedVersion: body.expectedVersion as number } : {}),
            })
            sendJson(res, 200, updated, responseHeaders)
            return
          }
          sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET, PATCH' })
          return
        }

        if (segments.length === 6 && segments[5] === 'archive') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' })
            return
          }
          if (!options.bots.setTeamBoardArchived) throw new HttpError(501, 'Team boards are not available.')
          const body = (await readJsonBody(req, REMOTE_WEB_MAX_JSON_BODY_BYTES)) as Record<string, unknown>
          const updated = await options.bots.setTeamBoardArchived(botId, boardId, {
            archived: body?.archived as boolean,
            ...(body?.expectedVersion !== undefined ? { expectedVersion: body.expectedVersion as number } : {}),
          })
          sendJson(res, 200, updated, responseHeaders)
          return
        }

        if (segments.length === 6 && segments[5] === 'columns') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' })
            return
          }
          if (!options.bots.createTeamColumn) throw new HttpError(501, 'Team boards are not available.')
          const body = (await readJsonBody(req, REMOTE_WEB_MAX_JSON_BODY_BYTES)) as Record<string, unknown>
          const created = await options.bots.createTeamColumn(botId, boardId, {
            name: typeof body?.name === 'string' ? body.name : '',
            ...(body?.color !== undefined ? { color: body.color as never } : {}),
            ...(body?.beforeId !== undefined ? { beforeId: body.beforeId as string | null } : {}),
            ...(body?.afterId !== undefined ? { afterId: body.afterId as string | null } : {}),
            ...(body?.position !== undefined ? { position: body.position as 'start' | 'end' | null } : {}),
            ...(body?.expectedVersion !== undefined ? { expectedVersion: body.expectedVersion as number } : {}),
          })
          sendJson(res, 201, created, responseHeaders)
          return
        }

        if (segments.length === 6 && segments[5] === 'labels') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' })
            return
          }
          if (!options.bots.createTeamLabel) throw new HttpError(501, 'Team boards are not available.')
          const body = (await readJsonBody(req, REMOTE_WEB_MAX_JSON_BODY_BYTES)) as Record<string, unknown>
          const created = await options.bots.createTeamLabel(botId, boardId, {
            name: typeof body?.name === 'string' ? body.name : '',
            ...(body?.color !== undefined ? { color: body.color as never } : {}),
          })
          sendJson(res, 201, created, responseHeaders)
          return
        }

        throw new HttpError(404, 'Not found.')
      }

      // Team Cards — Board Labels: /api/bots/:botId/labels/:labelId
      if (sub === 'labels') {
        const labelId = segments[4]
        if (!labelId) throw new HttpError(400, 'labelId is required.')

        if (segments.length === 5) {
          if (method === 'PATCH') {
            if (!options.bots.updateTeamLabel) throw new HttpError(501, 'Team boards are not available.')
            const body = (await readJsonBody(req, REMOTE_WEB_MAX_JSON_BODY_BYTES)) as Record<string, unknown>
            const updated = await options.bots.updateTeamLabel(botId, labelId, {
              ...(body?.name !== undefined ? { name: body.name as string } : {}),
              ...(body?.color !== undefined ? { color: body.color as never } : {}),
              ...(body?.expectedVersion !== undefined ? { expectedVersion: body.expectedVersion as number } : {}),
            })
            sendJson(res, 200, updated, responseHeaders)
            return
          }
          if (method === 'DELETE') {
            if (!options.bots.deleteTeamLabel) throw new HttpError(501, 'Team boards are not available.')
            const body = (await readJsonBody(req, REMOTE_WEB_MAX_JSON_BODY_BYTES)) as Record<string, unknown>
            const rawQueryExpected = searchParams.get('expectedVersion')
            let expectedVersion: number | undefined
            if (body?.expectedVersion !== undefined && rawQueryExpected !== null) {
              const parsedQuery = /^\d+$/.test(rawQueryExpected) ? Number(rawQueryExpected) : rawQueryExpected
              if (body.expectedVersion !== parsedQuery) {
                throw new BotTeamCardError(
                  'invalid_input',
                  'Conflicting expectedVersion in request body and query parameter.',
                )
              }
              expectedVersion = body.expectedVersion as number
            } else if (body?.expectedVersion !== undefined) {
              expectedVersion = body.expectedVersion as number
            } else if (rawQueryExpected !== null) {
              expectedVersion = (/^\d+$/.test(rawQueryExpected)
                ? Number(rawQueryExpected)
                : rawQueryExpected) as number
            }
            const deleted = await options.bots.deleteTeamLabel(
              botId,
              labelId,
              expectedVersion !== undefined ? { expectedVersion } : undefined,
            )
            sendJson(res, 200, deleted, responseHeaders)
            return
          }
          sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'PATCH, DELETE' })
          return
        }

        throw new HttpError(404, 'Not found.')
      }

      // Team Cards — Columns: /api/bots/:botId/columns/:columnId...
      if (sub === 'columns') {
        const columnId = segments[4]
        if (!columnId) throw new HttpError(400, 'columnId is required.')

        if (segments.length === 5) {
          if (method !== 'PATCH') {
            sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'PATCH' })
            return
          }
          if (!options.bots.updateTeamColumn) throw new HttpError(501, 'Team boards are not available.')
          const body = (await readJsonBody(req, REMOTE_WEB_MAX_JSON_BODY_BYTES)) as Record<string, unknown>
          const updated = await options.bots.updateTeamColumn(botId, columnId, {
            ...(body?.name !== undefined ? { name: body.name as string } : {}),
            ...(body?.color !== undefined ? { color: body.color as never } : {}),
            ...(body?.expectedVersion !== undefined ? { expectedVersion: body.expectedVersion as number } : {}),
          })
          sendJson(res, 200, updated, responseHeaders)
          return
        }

        if (segments.length === 6 && segments[5] === 'move') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' })
            return
          }
          if (!options.bots.moveTeamColumn) throw new HttpError(501, 'Team boards are not available.')
          const body = (await readJsonBody(req, REMOTE_WEB_MAX_JSON_BODY_BYTES)) as Record<string, unknown>
          const updated = await options.bots.moveTeamColumn(botId, columnId, {
            ...(body?.beforeId !== undefined ? { beforeId: body.beforeId as string | null } : {}),
            ...(body?.afterId !== undefined ? { afterId: body.afterId as string | null } : {}),
            ...(body?.position !== undefined ? { position: body.position as 'start' | 'end' | null } : {}),
            ...(body?.expectedVersion !== undefined ? { expectedVersion: body.expectedVersion as number } : {}),
            ...(body?.expectedColumnVersion !== undefined ? { expectedColumnVersion: body.expectedColumnVersion as number } : {}),
            ...(body?.includeArchived !== undefined ? { includeArchived: body.includeArchived as boolean } : {}),
          })
          sendJson(res, 200, updated, responseHeaders)
          return
        }

        if (segments.length === 6 && segments[5] === 'archive') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' })
            return
          }
          if (!options.bots.setTeamColumnArchived) throw new HttpError(501, 'Team boards are not available.')
          const body = (await readJsonBody(req, REMOTE_WEB_MAX_JSON_BODY_BYTES)) as Record<string, unknown>
          const updated = await options.bots.setTeamColumnArchived(botId, columnId, {
            archived: body?.archived as boolean,
            ...(body?.expectedVersion !== undefined ? { expectedVersion: body.expectedVersion as number } : {}),
          })
          sendJson(res, 200, updated, responseHeaders)
          return
        }

        throw new HttpError(404, 'Not found.')
      }

      // Team Cards — Cards & Comments & History: /api/bots/:botId/cards...
      if (sub === 'cards') {
        if (segments.length === 4) {
          if (method === 'GET') {
            if (!options.bots.listTeamCards) throw new HttpError(501, 'Team boards are not available.')
            const rawArchived = searchParams.get('archived')
            const archived =
              rawArchived === 'archived' || rawArchived === 'all' ? rawArchived : 'active'
            const rawLimit = searchParams.get('limit')
            const rawOffset = searchParams.get('offset')
            const page = await options.bots.listTeamCards(botId, {
              ...(searchParams.get('boardId') ? { boardId: searchParams.get('boardId')! } : {}),
              ...(searchParams.get('columnId') ? { columnId: searchParams.get('columnId')! } : {}),
              ...(searchParams.get('assigneeBotId') ? { assigneeBotId: searchParams.get('assigneeBotId')! } : {}),
              ...(searchParams.get('labelId') ? { labelId: searchParams.get('labelId')! } : {}),
              ...(searchParams.get('label') ? { label: searchParams.get('label')! } : {}),
              archived,
              ...(searchParams.get('query') ? { query: searchParams.get('query')! } : {}),
              ...(rawLimit && /^\d+$/.test(rawLimit) ? { limit: Number(rawLimit) } : {}),
              ...(rawOffset && /^\d+$/.test(rawOffset) ? { offset: Number(rawOffset) } : {}),
            })
            sendJson(res, 200, page, responseHeaders)
            return
          }
          if (method === 'POST') {
            if (!options.bots.createTeamCard) throw new HttpError(501, 'Team boards are not available.')
            const body = (await readJsonBody(req, REMOTE_WEB_MAX_JSON_BODY_BYTES)) as Record<string, unknown>
            const created = await options.bots.createTeamCard(botId, {
              boardId: typeof body?.boardId === 'string' ? body.boardId : '',
              columnId: typeof body?.columnId === 'string' ? body.columnId : '',
              title: typeof body?.title === 'string' ? body.title : '',
              ...(body?.description !== undefined ? { description: body.description as string } : {}),
              ...(body?.labelIds !== undefined ? { labelIds: body.labelIds as string[] } : {}),
              ...(body?.labels !== undefined ? { labels: body.labels as string[] } : {}),
              ...(body?.assigneeBotIds !== undefined ? { assigneeBotIds: body.assigneeBotIds as string[] } : {}),
              ...(body?.dueAt !== undefined ? { dueAt: body.dueAt as string | number | null } : {}),
              ...(body?.dueComplete !== undefined ? { dueComplete: body.dueComplete as boolean } : {}),
              ...(body?.recurrence !== undefined ? { recurrence: body.recurrence as BotCardRecurrence | null } : {}),
              ...(body?.reminders !== undefined ? { reminders: body.reminders as number[] } : {}),
              ...(body?.beforeId !== undefined ? { beforeId: body.beforeId as string | null } : {}),
              ...(body?.afterId !== undefined ? { afterId: body.afterId as string | null } : {}),
              ...(body?.position !== undefined ? { position: body.position as 'start' | 'end' | null } : {}),
              ...(body?.expectedVersion !== undefined ? { expectedVersion: body.expectedVersion as number } : {}),
            })
            sendJson(res, 201, created, responseHeaders)
            return
          }
          sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET, POST' })
          return
        }

        const cardId = segments[4]
        if (!cardId) throw new HttpError(400, 'cardId is required.')

        if (segments.length === 5) {
          if (method === 'GET') {
            if (!options.bots.getTeamCard) throw new HttpError(501, 'Team boards are not available.')
            const detail = await options.bots.getTeamCard(botId, cardId)
            sendJson(res, 200, detail, responseHeaders)
            return
          }
          if (method === 'PATCH') {
            if (!options.bots.updateTeamCard) throw new HttpError(501, 'Team boards are not available.')
            const body = (await readJsonBody(req, REMOTE_WEB_MAX_JSON_BODY_BYTES)) as Record<string, unknown>
            const updated = await options.bots.updateTeamCard(botId, cardId, {
              ...(body?.title !== undefined ? { title: body.title as string } : {}),
              ...(body?.description !== undefined ? { description: body.description as string } : {}),
              ...(body?.labelIds !== undefined ? { labelIds: body.labelIds as string[] } : {}),
              ...(body?.labels !== undefined ? { labels: body.labels as string[] } : {}),
              ...(body?.assigneeBotIds !== undefined ? { assigneeBotIds: body.assigneeBotIds as string[] } : {}),
              ...(body?.addAssigneeBotIds !== undefined ? { addAssigneeBotIds: body.addAssigneeBotIds as string[] } : {}),
              ...(body?.removeAssigneeBotIds !== undefined ? { removeAssigneeBotIds: body.removeAssigneeBotIds as string[] } : {}),
              ...(body?.dueAt !== undefined ? { dueAt: body.dueAt as string | number | null } : {}),
              ...(body?.dueComplete !== undefined ? { dueComplete: body.dueComplete as boolean } : {}),
              ...(body?.recurrence !== undefined ? { recurrence: body.recurrence as BotCardRecurrence | null } : {}),
              ...(body?.reminders !== undefined ? { reminders: body.reminders as number[] } : {}),
              ...(body?.expectedVersion !== undefined ? { expectedVersion: body.expectedVersion as number } : {}),
            })
            sendJson(res, 200, updated, responseHeaders)
            return
          }
          sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET, PATCH' })
          return
        }

        if (segments.length === 6 && segments[5] === 'move') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' })
            return
          }
          if (!options.bots.moveTeamCard) throw new HttpError(501, 'Team boards are not available.')
          const body = (await readJsonBody(req, REMOTE_WEB_MAX_JSON_BODY_BYTES)) as Record<string, unknown>
          const moved = await options.bots.moveTeamCard(botId, cardId, {
            columnId: typeof body?.columnId === 'string' ? body.columnId : '',
            ...(body?.beforeId !== undefined ? { beforeId: body.beforeId as string | null } : {}),
            ...(body?.afterId !== undefined ? { afterId: body.afterId as string | null } : {}),
            ...(body?.position !== undefined ? { position: body.position as 'start' | 'end' | null } : {}),
            ...(body?.expectedVersion !== undefined ? { expectedVersion: body.expectedVersion as number } : {}),
            ...(body?.expectedColumnVersion !== undefined ? { expectedColumnVersion: body.expectedColumnVersion as number } : {}),
          })
          sendJson(res, 200, moved, responseHeaders)
          return
        }

        if (segments.length === 6 && segments[5] === 'archive') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' })
            return
          }
          if (!options.bots.setTeamCardArchived) throw new HttpError(501, 'Team boards are not available.')
          const body = (await readJsonBody(req, REMOTE_WEB_MAX_JSON_BODY_BYTES)) as Record<string, unknown>
          const updated = await options.bots.setTeamCardArchived(botId, cardId, {
            archived: body?.archived as boolean,
            ...(body?.columnId !== undefined ? { columnId: body.columnId as string } : {}),
            ...(body?.expectedVersion !== undefined ? { expectedVersion: body.expectedVersion as number } : {}),
          })
          sendJson(res, 200, updated, responseHeaders)
          return
        }

        if (segments.length === 6 && segments[5] === 'comments') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' })
            return
          }
          if (!options.bots.addTeamCardComment) throw new HttpError(501, 'Team boards are not available.')
          const body = (await readJsonBody(req, REMOTE_WEB_MAX_JSON_BODY_BYTES)) as Record<string, unknown>
          const added = await options.bots.addTeamCardComment(botId, cardId, {
            body: typeof body?.body === 'string' ? body.body : '',
            ...(body?.expectedVersion !== undefined ? { expectedVersion: body.expectedVersion as number } : {}),
          })
          sendJson(res, 201, added, responseHeaders)
          return
        }

        if (segments.length === 6 && segments[5] === 'history') {
          if (method !== 'GET') {
            sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET' })
            return
          }
          if (!options.bots.getTeamCardHistory) throw new HttpError(501, 'Team boards are not available.')
          const rawBeforeSeq = searchParams.get('beforeSeq')
          const rawLimit = searchParams.get('limit')
          const page = await options.bots.getTeamCardHistory(botId, cardId, {
            ...(rawBeforeSeq && /^\d+$/.test(rawBeforeSeq) ? { beforeSeq: Number(rawBeforeSeq) } : {}),
            ...(rawLimit && /^\d+$/.test(rawLimit) ? { limit: Number(rawLimit) } : {}),
          })
          sendJson(res, 200, page, responseHeaders)
          return
        }

        throw new HttpError(404, 'Not found.')
      }

      // Avatar image: GET/HEAD/POST/DELETE /api/bots/:botId/avatar
      if (segments.length === 4 && sub === 'avatar') {
        if (method === 'GET' || method === 'HEAD') {
          const list = await options.bots.list()
          const target = list.bots.find((b) => b.id === botId)
          if (!target || target.avatarKind !== 'image' || !target.avatarImageVersion) {
            throw new HttpError(404, 'Avatar image not found.')
          }
          const requestedVersion = searchParams.get('v')
          if (requestedVersion !== null) {
            if (!isValidBotAvatarImageVersion(requestedVersion) || requestedVersion !== target.avatarImageVersion) {
              throw new HttpError(404, 'Avatar image not found.')
            }
          }
          const homeDir = options.getBotHomeDir?.(botId) ?? target.homeDir
          if (!homeDir) {
            throw new HttpError(404, 'Avatar image not found.')
          }
          const resolved = resolveBotAvatarImageFile(homeDir, target.avatarImageVersion)
          if (!resolved) {
            throw new HttpError(404, 'Avatar image not found.')
          }
          const stat = await fs.stat(resolved.filePath).catch(() => null)
          if (!stat || !stat.isFile()) {
            throw new HttpError(404, 'Avatar image not found.')
          }
          const avatarHeaders: Record<string, string | string[]> = {
            ...responseHeaders,
            'Content-Type': resolved.mimeType,
            'Content-Length': String(stat.size),
            'Cache-Control':
              requestedVersion !== null ? 'private, max-age=31536000, immutable' : 'private, no-cache',
            'Content-Security-Policy': 'sandbox',
          }
          res.writeHead(200, securityHeaders(avatarHeaders))
          if (method === 'HEAD') {
            res.end()
            return
          }
          const stream = createReadStream(resolved.filePath)
          stream.on('error', () => {
            if (!res.headersSent) sendText(res, 500, 'Failed to read avatar image.')
            else res.destroy()
          })
          stream.pipe(res)
          return
        }

        if (method === 'POST') {
          const contentLengthHeader = firstHeaderValue(req.headers['content-length'])
          if (contentLengthHeader) {
            const declared = Number(contentLengthHeader)
            if (Number.isFinite(declared) && declared > BOT_AVATAR_MAX_BYTES) {
              throw new HttpError(413, 'Avatar image exceeds the 5 MB size limit.')
            }
          }
          const chunks: Buffer[] = []
          let totalBytes = 0
          await new Promise<void>((resolve, reject) => {
            let settled = false
            const fail = (err: Error) => {
              if (settled) return
              settled = true
              reject(err)
            }
            req.on('aborted', () => fail(new HttpError(400, 'Upload aborted.')))
            req.on('error', (err) => fail(err))
            req.on('data', (chunk: Buffer | string) => {
              const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
              totalBytes += buf.byteLength
              if (totalBytes > BOT_AVATAR_MAX_BYTES) {
                fail(new HttpError(413, 'Avatar image exceeds the 5 MB size limit.'))
                return
              }
              chunks.push(buf)
            })
            req.on('end', () => {
              if (!settled) {
                settled = true
                resolve()
              }
            })
          })
          const bytes = Buffer.concat(chunks)
          const rawFilenameHeader = firstHeaderValue(req.headers['x-filename']) || searchParams.get('filename') || ''
          let decodedFilename = rawFilenameHeader
          try {
            decodedFilename = decodeURIComponent(rawFilenameHeader)
          } catch {
            decodedFilename = rawFilenameHeader
          }
          const declaredContentType = firstHeaderValue(req.headers['content-type']).split(';')[0]?.trim() ?? ''
          const updated = await options.bots.setAvatarImage(botId, {
            bytes,
            ...(declaredContentType ? { mimeType: declaredContentType } : {}),
            ...(decodedFilename ? { fileName: decodedFilename } : {}),
          })
          sendJson(res, 200, sanitizeBotSummaryForWeb(updated), responseHeaders)
          return
        }

        if (method === 'DELETE') {
          const updated = await options.bots.removeAvatarImage(botId)
          sendJson(res, 200, sanitizeBotSummaryForWeb(updated), responseHeaders)
          return
        }

        sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET, HEAD, POST, DELETE' })
        return
      }

      // POST /api/bots/:botId/pin
      if (segments.length === 4 && sub === 'pin') {
        if (method !== 'POST') {
          sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' })
          return
        }
        const body = await readJsonBody(req, REMOTE_WEB_MAX_JSON_BODY_BYTES)
        if (!isPlainObject(body) || typeof body.pinned !== 'boolean') {
          throw new HttpError(400, 'pinned must be a boolean.')
        }
        const updated = await options.bots.setPinned(botId, body.pinned)
        sendJson(res, 200, sanitizeBotSummaryForWeb(updated), responseHeaders)
        return
      }

      // POST /api/bots/:botId/admin-access
      if (segments.length === 4 && sub === 'admin-access') {
        if (method !== 'POST') {
          sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' })
          return
        }
        const body = await readJsonBody(req, REMOTE_WEB_MAX_JSON_BODY_BYTES)
        if (!isPlainObject(body) || typeof body.adminAccess !== 'boolean') {
          throw new HttpError(400, 'adminAccess must be a boolean.')
        }
        if (!options.bots.setAdminAccess) {
          throw new HttpError(501, 'Admin access management is unavailable.')
        }
        const updated = await options.bots.setAdminAccess(botId, body.adminAccess)
        sendJson(res, 200, sanitizeBotSummaryForWeb(updated), responseHeaders)
        return
      }

      // POST /api/bots/:botId/disabled
      if (segments.length === 4 && sub === 'disabled') {
        if (method !== 'POST') {
          sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' })
          return
        }
        const body = await readJsonBody(req, REMOTE_WEB_MAX_JSON_BODY_BYTES)
        if (!isPlainObject(body) || typeof body.disabled !== 'boolean') {
          throw new HttpError(400, 'disabled must be a boolean.')
        }
        if (!options.bots.setDisabled) {
          throw new HttpError(501, 'Bot disable management is unavailable.')
        }
        const updated = await options.bots.setDisabled(botId, body.disabled)
        sendJson(res, 200, sanitizeBotSummaryForWeb(updated), responseHeaders)
        return
      }

      // POST /api/bots/:botId/group
      if (segments.length === 4 && sub === 'group') {
        if (method !== 'POST') {
          sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' })
          return
        }
        const body = await readJsonBody(req, REMOTE_WEB_MAX_JSON_BODY_BYTES)
        if (!isPlainObject(body) || (body.groupId !== null && typeof body.groupId !== 'string')) {
          throw new HttpError(400, 'groupId must be a string or null.')
        }
        if (body.unpin !== undefined && typeof body.unpin !== 'boolean') {
          throw new HttpError(400, 'unpin must be a boolean.')
        }
        const updated = await options.bots.setBotGroup(
          botId,
          body.groupId,
          body.unpin !== undefined ? { unpin: body.unpin } : undefined,
        )
        sendJson(res, 200, sanitizeBotSummaryForWeb(updated), responseHeaders)
        return
      }

      // POST /api/bots/:botId/read
      if (segments.length === 4 && sub === 'read') {
        if (method !== 'POST') {
          sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' })
          return
        }
        await options.bots.markRead(botId)
        sendJson(res, 200, { ok: true }, responseHeaders)
        return
      }

      // POST /api/bots/:botId/prompt
      if (segments.length === 4 && sub === 'prompt') {
        if (method !== 'POST') {
          sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' })
          return
        }
        const body = await readJsonBody(req, REMOTE_WEB_MAX_JSON_BODY_BYTES)
        if (!isPlainObject(body)) throw new HttpError(400, 'Expected a JSON object.')
        const text = typeof body.text === 'string' ? body.text : ''
        const quote = parseQuoteInput(body.quote)
        const uploadIds = Array.isArray(body.uploadIds)
          ? body.uploadIds.filter((item): item is string => typeof item === 'string')
          : []
        if (!text.trim() && uploadIds.length === 0) {
          throw new HttpError(400, 'Message text or attachments are required.')
        }
        const staged = uploadIds.length > 0 ? consumeStagedUploads(session.id, botId, uploadIds) : null
        try {
          await options.bots.prompt(botId, text, {
            ...(quote ? { quote } : {}),
            ...(staged ? { attachments: staged.attachments } : {}),
          })
        } finally {
          await staged?.cleanup()
        }
        sendJson(res, 200, { ok: true }, responseHeaders)
        return
      }

      // POST /api/bots/:botId/abort
      if (segments.length === 4 && sub === 'abort') {
        if (method !== 'POST') {
          sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' })
          return
        }
        await options.bots.abort(botId)
        sendJson(res, 200, { ok: true }, responseHeaders)
        return
      }

      // POST /api/bots/:botId/compact
      if (segments.length === 4 && sub === 'compact') {
        if (method !== 'POST') {
          sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' })
          return
        }
        const body = await readJsonBody(req, REMOTE_WEB_MAX_JSON_BODY_BYTES)
        if (!isPlainObject(body)) throw new HttpError(400, 'Expected a JSON object.')
        const customInstructions =
          typeof body.customInstructions === 'string' && body.customInstructions.trim()
            ? body.customInstructions.trim()
            : undefined
        const result = await options.bots.compact(botId, customInstructions)
        sendJson(res, 200, result, responseHeaders)
        return
      }

      // POST /api/bots/:botId/new-conversation
      if (segments.length === 4 && sub === 'new-conversation') {
        if (method !== 'POST') {
          sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' })
          return
        }
        if (!options.bots.newConversation) {
          throw new HttpError(501, 'New conversation is not available.')
        }
        const result = await options.bots.newConversation(botId)
        sendJson(
          res,
          200,
          {
            botId: result.botId,
            clearedAt: result.clearedAt,
            deletedMessages: result.deletedMessages,
            deletedPins: result.deletedPins,
            deletedAttachments: result.deletedAttachments,
            purgedQueued: result.purgedQueued,
            previousPiSessionFile: result.previousPiSessionFile ? path.basename(result.previousPiSessionFile) : null,
            previousCliSessionId: result.previousCliSessionId,
          },
          responseHeaders,
        )
        return
      }

      // POST /api/bots/:botId/model
      if (segments.length === 4 && sub === 'model') {
        if (method !== 'POST') {
          sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' })
          return
        }
        const body = await readJsonBody(req, REMOTE_WEB_MAX_JSON_BODY_BYTES)
        if (!isPlainObject(body)) throw new HttpError(400, 'Expected a JSON object.')
        const model = parseModelRefInput(body.model)
        const detail = await options.bots.setModel(botId, model)
        sendJson(res, 200, toRemoteBotDetailResponse(detail), responseHeaders)
        return
      }

      // POST /api/bots/:botId/reasoning
      if (segments.length === 4 && sub === 'reasoning') {
        if (method !== 'POST') {
          sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' })
          return
        }
        const body = await readJsonBody(req, REMOTE_WEB_MAX_JSON_BODY_BYTES)
        if (!isPlainObject(body)) throw new HttpError(400, 'Expected a JSON object.')
        let effort: ReturnType<typeof validReasoningEffort> | null = null
        if (body.effort !== null && body.effort !== undefined) {
          effort = validReasoningEffort(body.effort)
          if (!effort) throw new HttpError(400, 'Invalid reasoning effort.')
        }
        const detail = await options.bots.setReasoningEffort(botId, effort)
        sendJson(res, 200, toRemoteBotDetailResponse(detail), responseHeaders)
        return
      }

      // PATCH /api/bots/:botId/settings
      if (segments.length === 4 && sub === 'settings') {
        if (method !== 'PATCH') {
          sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'PATCH' })
          return
        }
        const body = await readJsonBody(req, REMOTE_WEB_MAX_JSON_BODY_BYTES)
        if (!isPlainObject(body)) throw new HttpError(400, 'Expected a JSON object.')
        const updated = await options.bots.update(botId, {
          settings: {
            ...(typeof body.showThinkingAndTools === 'boolean'
              ? { showThinkingAndTools: body.showThinkingAndTools }
              : {}),
          },
        })
        sendJson(res, 200, sanitizeBotSummaryForWeb(updated), responseHeaders)
        return
      }

      // POST /api/bots/:botId/answer
      if (segments.length === 4 && sub === 'answer') {
        if (method !== 'POST') {
          sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' })
          return
        }
        const body = await readJsonBody(req, REMOTE_WEB_MAX_JSON_BODY_BYTES)
        if (!isPlainObject(body) || typeof body.requestId !== 'string' || !body.requestId.trim()) {
          throw new HttpError(400, 'requestId is required.')
        }
        const answer = parseApprovalInput(body.answer)
        await options.bots.answer(body.requestId.trim(), answer)
        sendJson(res, 200, { ok: true }, responseHeaders)
        return
      }

      // Queued messages: /api/bots/:botId/queued/:queueId[/steer]
      if (sub === 'queued' && (segments.length === 5 || segments.length === 6)) {
        let queueId: string
        try {
          queueId = decodeURIComponent(segments[4])
        } catch {
          throw new HttpError(400, 'Invalid queueId.')
        }
        if (!queueId) throw new HttpError(400, 'Invalid queueId.')
        if (segments.length === 6 && segments[5] === 'steer') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' })
            return
          }
          await options.bots.steerQueued(botId, queueId)
          sendJson(res, 200, { ok: true }, responseHeaders)
          return
        }
        if (segments.length === 5) {
          if (method !== 'DELETE') {
            sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'DELETE' })
            return
          }
          await options.bots.removeQueued(botId, queueId)
          sendJson(res, 200, { ok: true }, responseHeaders)
          return
        }
      }

      // Attachments: /api/bots/:botId/attachments[/...]
      if (sub === 'attachments') {
        // GET /api/bots/:botId/attachments
        if (segments.length === 4) {
          if (method !== 'GET') {
            sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET' })
            return
          }
          const result = await options.bots.listAttachments(botId)
          sendJson(
            res,
            200,
            {
              attachments: result.attachments.map(sanitizeAttachmentForWeb),
              totalSizeBytes: result.totalSizeBytes,
            },
            responseHeaders,
          )
          return
        }

        // POST /api/bots/:botId/attachments/upload
        if (segments.length === 5 && segments[4] === 'upload') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' })
            return
          }
          // Verify bot exists before accepting bytes without hydrating the full attachment list.
          if (options.getBotHomeDir) {
            if (!options.getBotHomeDir(botId)) {
              throw new HttpError(404, 'That bot no longer exists.')
            }
          } else {
            await options.bots.listAttachments(botId)
          }

          pruneExpiredUploads()
          let sessionUploadCount = 0
          for (const entry of stagedUploads.values()) {
            if (entry.sessionId === session.id) sessionUploadCount++
          }
          if (sessionUploadCount >= MAX_STAGED_UPLOADS_PER_SESSION) {
            throw new HttpError(429, 'Too many pending uploaded files. Send or remove pending files first.')
          }

          const rawFilenameHeader = firstHeaderValue(req.headers['x-filename']) || searchParams.get('filename') || 'file'
          let decodedFilename = rawFilenameHeader
          try {
            decodedFilename = decodeURIComponent(rawFilenameHeader)
          } catch {
            decodedFilename = rawFilenameHeader
          }
          const safeFilename = sanitizeAttachmentFilename(decodedFilename)
          const declaredContentType = firstHeaderValue(req.headers['content-type']).split(';')[0]?.trim() ?? ''
          const mimeType =
            declaredContentType && declaredContentType !== 'application/octet-stream'
              ? declaredContentType
              : inferMimeTypeFromName(safeFilename)
          const kind = classifyAttachmentKind(mimeType, safeFilename)

          const contentLengthHeader = firstHeaderValue(req.headers['content-length'])
          if (contentLengthHeader) {
            const declared = Number(contentLengthHeader)
            if (Number.isFinite(declared) && declared > REMOTE_WEB_MAX_UPLOAD_BYTES) {
              throw new HttpError(413, 'Uploaded file exceeds the 50 MB size limit.')
            }
          }

          const uploadId = randomUUID()
          const dirPath = path.join(stagingRootDir(), uploadId)
          const filePath = path.join(dirPath, safeFilename)
          await fs.mkdir(dirPath, { recursive: true, mode: 0o700 })

          let sizeBytes = 0
          const writeStream = createWriteStream(filePath, { mode: 0o600 })
          try {
            await new Promise<void>((resolve, reject) => {
              let settled = false
              const fail = (err: Error) => {
                if (settled) return
                settled = true
                writeStream.destroy()
                reject(err)
              }
              writeStream.on('error', (err) => fail(err))
              writeStream.on('finish', () => {
                if (!settled) {
                  settled = true
                  resolve()
                }
              })
              req.on('aborted', () => fail(new HttpError(400, 'Upload aborted.')))
              req.on('error', (err) => fail(err))
              req.on('data', (chunk: Buffer | string) => {
                const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
                sizeBytes += buf.byteLength
                if (sizeBytes > REMOTE_WEB_MAX_UPLOAD_BYTES) {
                  fail(new HttpError(413, 'Uploaded file exceeds the 50 MB size limit.'))
                  return
                }
                if (!writeStream.write(buf)) {
                  req.pause()
                  writeStream.once('drain', () => req.resume())
                }
              })
              req.on('end', () => {
                if (!settled) writeStream.end()
              })
            })
          } catch (error) {
            await fs.rm(dirPath, { recursive: true, force: true }).catch(() => undefined)
            throw error
          }

          const stagedEntry: StagedUpload = {
            uploadId,
            sessionId: session.id,
            botId,
            name: safeFilename,
            mimeType,
            sizeBytes,
            kind,
            dirPath,
            filePath,
            createdAt: now(),
          }
          stagedUploads.set(uploadId, stagedEntry)

          const payload: RemoteWebUploadedAttachment = {
            uploadId,
            name: safeFilename,
            mimeType,
            sizeBytes,
            kind,
          }
          sendJson(res, 201, payload, responseHeaders)
          return
        }

        // DELETE /api/bots/:botId/attachments/upload/:uploadId
        if (segments.length === 6 && segments[4] === 'upload') {
          if (method !== 'DELETE') {
            sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'DELETE' })
            return
          }
          const uploadId = segments[5]
          const entry = stagedUploads.get(uploadId)
          if (entry && entry.sessionId === session.id && entry.botId === botId) {
            await removeStagedUpload(uploadId)
          }
          sendJson(res, 200, { ok: true }, responseHeaders)
          return
        }

        // /api/bots/:botId/attachments/:attachmentId[/content]
        if (segments.length === 5 || (segments.length === 6 && segments[5] === 'content')) {
          let attachmentId: string
          try {
            attachmentId = decodeURIComponent(segments[4])
          } catch {
            throw new HttpError(400, 'Invalid attachment ID.')
          }
          if (!attachmentId || attachmentId.includes('/') || attachmentId.includes('\\') || attachmentId.includes('..')) {
            throw new HttpError(400, 'Invalid attachment ID.')
          }

          if (segments.length === 5) {
            if (method === 'GET') {
              const record = await options.bots.getAttachment(botId, attachmentId)
              if (!record) throw new HttpError(404, 'Attachment not found.')
              sendJson(res, 200, sanitizeAttachmentForWeb(record), responseHeaders)
              return
            }
            if (method === 'DELETE') {
              const deleted = await options.bots.deleteAttachment(botId, attachmentId)
              sendJson(res, 200, { deleted }, responseHeaders)
              return
            }
            sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET, DELETE' })
            return
          }

          // GET /api/bots/:botId/attachments/:attachmentId/content[?download=1|?thumbnail=1]
          if (method !== 'GET' && method !== 'HEAD') {
            sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET, HEAD' })
            return
          }
          let record = await options.bots.getAttachment(botId, attachmentId)
          if (!record || !record.storedPath) {
            throw new HttpError(404, 'Attachment not found.')
          }
          const wantThumbnail =
            searchParams.get('thumbnail') === '1' || searchParams.get('thumbnail') === 'true'
          const homeDir = options.getBotHomeDir?.(botId) ?? null
          const expectedAttachmentsDir = homeDir
            ? await fs.realpath(path.join(homeDir, BOT_ATTACHMENTS_DIR_NAME)).catch(() => null)
            : null

          if (wantThumbnail) {
            if (!record.thumbnailPath && record.kind === 'image' && options.bots.getAttachmentThumbnail) {
              await options.bots.getAttachmentThumbnail(botId, attachmentId).catch(() => null)
              record = (await options.bots.getAttachment(botId, attachmentId)) ?? record
            }
            if (record.thumbnailPath) {
              const realThumb = await fs.realpath(record.thumbnailPath).catch(() => null)
              if (realThumb) {
                const thumbPermitted = expectedAttachmentsDir
                  ? isInsideRealDir(expectedAttachmentsDir, realThumb)
                  : path.basename(path.dirname(path.dirname(realThumb))) === BOT_ATTACHMENTS_DIR_NAME
                if (thumbPermitted) {
                  const thumbStat = await fs.stat(realThumb).catch(() => null)
                  if (thumbStat && thumbStat.isFile()) {
                    const thumbMime = inferMimeTypeFromName(realThumb, 'image/jpeg')
                    res.writeHead(
                      200,
                      securityHeaders({
                        ...responseHeaders,
                        'Content-Type': thumbMime,
                        'Content-Length': String(thumbStat.size),
                        'Content-Disposition': formatContentDisposition('inline', record.originalName),
                        'Cache-Control': 'private, max-age=300',
                        'Content-Security-Policy': 'sandbox',
                      }),
                    )
                    if (method === 'HEAD') {
                      res.end()
                      return
                    }
                    const stream = createReadStream(realThumb)
                    stream.on('error', () => {
                      if (!res.headersSent) sendText(res, 500, 'Failed to read thumbnail.')
                      else res.destroy()
                    })
                    stream.pipe(res)
                    return
                  }
                }
              }
            }
          }

          const realStored = await fs.realpath(record.storedPath).catch(() => null)
          if (!realStored) {
            throw new HttpError(404, 'Attachment file not found.')
          }

          if (homeDir) {
            if (!expectedAttachmentsDir || !isInsideRealDir(expectedAttachmentsDir, realStored)) {
              throw new HttpError(403, 'Attachment path is not permitted.')
            }
          } else {
            const parentBase = path.basename(path.dirname(realStored))
            if (parentBase !== BOT_ATTACHMENTS_DIR_NAME) {
              throw new HttpError(403, 'Attachment path is not permitted.')
            }
          }

          const stat = await fs.stat(realStored).catch(() => null)
          if (!stat || !stat.isFile()) {
            throw new HttpError(404, 'Attachment file not found.')
          }

          const forceDownload = searchParams.get('download') === '1' || searchParams.get('download') === 'true'
          const normalizedMime = (record.mimeType || inferMimeTypeFromName(record.originalName))
            .trim()
            .toLowerCase()
            .split(';')[0] ?? 'application/octet-stream'
          const canInline = !forceDownload && SAFE_INLINE_IMAGE_MIMES.has(normalizedMime)
          const safeContentType = canInline
            ? normalizedMime
            : DANGEROUS_DOWNLOAD_MIMES.has(normalizedMime)
              ? 'application/octet-stream'
              : normalizedMime || 'application/octet-stream'

          const downloadHeaders: Record<string, string | string[]> = {
            ...responseHeaders,
            'Content-Type': safeContentType,
            'Content-Length': String(stat.size),
            'Content-Disposition': formatContentDisposition(canInline ? 'inline' : 'attachment', record.originalName),
            'Cache-Control': 'private, no-store',
            'Content-Security-Policy': 'sandbox',
          }

          res.writeHead(200, securityHeaders(downloadHeaders))
          if (method === 'HEAD') {
            res.end()
            return
          }
          const stream = createReadStream(realStored)
          stream.on('error', () => {
            if (!res.headersSent) sendText(res, 500, 'Failed to read attachment.')
            else res.destroy()
          })
          stream.pipe(res)
          return
        }
      }

      // Knowledge: /api/bots/:botId/knowledge[/skills | /memories | /tags | /:knowledgeId]
      if (sub === 'knowledge') {
        if (segments.length === 4) {
          if (method !== 'GET') {
            sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET' })
            return
          }
          const rawKind = searchParams.get('kind')
          const rawQuery = searchParams.get('query') ?? undefined
          const rawTags = searchParams.getAll('tag').filter((t) => t.trim().length > 0)
          const listOpts: BotKnowledgeListOptions = {}
          if (rawKind) {
            if (!isValidBotKnowledgeKind(rawKind)) {
              throw new HttpError(400, 'Invalid knowledge kind.')
            }
            listOpts.kind = rawKind
          }
          if (rawQuery?.trim()) {
            listOpts.query = rawQuery
          }
          if (rawTags.length > 0) {
            listOpts.tags = rawTags
          }
          const items = await options.bots.listKnowledge(botId, listOpts)
          const memoryTags =
            typeof options.bots.listMemoryTags === 'function'
              ? await options.bots.listMemoryTags(botId)
              : []
          sendJson(res, 200, { items, memoryTags }, responseHeaders)
          return
        }

        if (segments.length === 5 && segments[4] === 'memories') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' })
            return
          }
          const body = await readJsonBody(req, REMOTE_WEB_MAX_JSON_BODY_BYTES)
          if (!isPlainObject(body)) throw new HttpError(400, 'Expected a JSON object.')
          const id =
            body.id !== undefined && body.id !== null
              ? Number.isInteger(body.id) && (body.id as number) > 0
                ? (body.id as number)
                : (() => {
                    throw new HttpError(400, 'Invalid memory ID.')
                  })()
              : undefined
          const name = typeof body.name === 'string' ? body.name : ''
          const content = typeof body.content === 'string' ? body.content : ''
          const description =
            body.description === undefined
              ? undefined
              : body.description === null
                ? null
                : typeof body.description === 'string'
                  ? body.description
                  : (() => {
                      throw new HttpError(400, 'Invalid memory summary.')
                    })()
          const validationErr = memoryTitleError(name) ?? memoryContentError(content)
          if (validationErr) {
            throw new HttpError(400, validationErr)
          }
          let tags: string[] | undefined
          if (body.tags !== undefined) {
            if (!Array.isArray(body.tags) || body.tags.some((t) => typeof t !== 'string')) {
              throw new HttpError(400, 'Invalid tags: expected an array of strings.')
            }
            for (const rawTag of body.tags as string[]) {
              const parsed = validateMemoryTag(rawTag)
              if (!parsed.ok) throw new HttpError(400, parsed.error)
            }
            tags = body.tags as string[]
          }
          if (!options.bots.saveMemory) throw new HttpError(501, 'Bot memories are unavailable.')
          try {
            const saved = await options.bots.saveMemory(botId, {
              ...(id !== undefined ? { id } : {}),
              name: name.trim(),
              ...(description !== undefined ? { description } : {}),
              content: content.trim(),
              ...(tags !== undefined ? { tags } : {}),
            })
            sendJson(res, 200, saved, responseHeaders)
          } catch (cause) {
            const message = cause instanceof Error ? cause.message : String(cause)
            throw new HttpError(400, message)
          }
          return
        }

        if (segments.length === 5 && segments[4] === 'tags') {
          if (method === 'GET') {
            if (!options.bots.listMemoryTags) throw new HttpError(501, 'Bot memory tags are unavailable.')
            const tags = await options.bots.listMemoryTags(botId)
            sendJson(res, 200, { tags }, responseHeaders)
            return
          }
          if (method === 'POST') {
            if (!options.bots.createMemoryTag) throw new HttpError(501, 'Bot memory tags are unavailable.')
            const body = await readJsonBody(req, REMOTE_WEB_MAX_JSON_BODY_BYTES)
            if (!isPlainObject(body)) throw new HttpError(400, 'Expected a JSON object.')
            const name = typeof body.name === 'string' ? body.name : ''
            const parsed = validateMemoryTag(name)
            if (!parsed.ok) throw new HttpError(400, parsed.error)
            try {
              const created = await options.bots.createMemoryTag(botId, parsed.name)
              sendJson(res, 200, created, responseHeaders)
            } catch (cause) {
              throw new HttpError(400, cause instanceof Error ? cause.message : String(cause))
            }
            return
          }
          sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET, POST' })
          return
        }

        if (segments.length === 6 && segments[4] === 'tags') {
          const tagId = Number(segments[5])
          if (!Number.isInteger(tagId) || tagId <= 0) {
            throw new HttpError(400, 'Invalid tag ID.')
          }
          if (method === 'PATCH') {
            if (!options.bots.renameMemoryTag) throw new HttpError(501, 'Bot memory tags are unavailable.')
            const body = await readJsonBody(req, REMOTE_WEB_MAX_JSON_BODY_BYTES)
            if (!isPlainObject(body)) throw new HttpError(400, 'Expected a JSON object.')
            const name = typeof body.name === 'string' ? body.name : ''
            const parsed = validateMemoryTag(name)
            if (!parsed.ok) throw new HttpError(400, parsed.error)
            try {
              const renamed = await options.bots.renameMemoryTag(botId, tagId, parsed.name)
              sendJson(res, 200, renamed, responseHeaders)
            } catch (cause) {
              throw new HttpError(400, cause instanceof Error ? cause.message : String(cause))
            }
            return
          }
          if (method === 'DELETE') {
            if (!options.bots.deleteMemoryTag) throw new HttpError(501, 'Bot memory tags are unavailable.')
            const deleted = await options.bots.deleteMemoryTag(botId, tagId)
            sendJson(res, 200, { deleted }, responseHeaders)
            return
          }
          sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'PATCH, DELETE' })
          return
        }

        // POST /api/bots/:botId/knowledge/memories/:memoryId/tags
        if (segments.length === 7 && segments[4] === 'memories' && segments[6] === 'tags') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' })
            return
          }
          if (!options.bots.assignMemoryTag) throw new HttpError(501, 'Bot memory tags are unavailable.')
          const memoryId = Number(segments[5])
          if (!Number.isInteger(memoryId) || memoryId <= 0) {
            throw new HttpError(400, 'Invalid memory ID.')
          }
          const body = await readJsonBody(req, REMOTE_WEB_MAX_JSON_BODY_BYTES)
          if (!isPlainObject(body)) throw new HttpError(400, 'Expected a JSON object.')
          const tagId = Number(body.tagId)
          if (!Number.isInteger(tagId) || tagId <= 0) {
            throw new HttpError(400, 'Invalid tag ID.')
          }
          try {
            const assigned = await options.bots.assignMemoryTag(botId, memoryId, tagId)
            sendJson(res, 200, assigned, responseHeaders)
          } catch (cause) {
            throw new HttpError(400, cause instanceof Error ? cause.message : String(cause))
          }
          return
        }

        // DELETE /api/bots/:botId/knowledge/memories/:memoryId/tags/:tagId
        if (segments.length === 8 && segments[4] === 'memories' && segments[6] === 'tags') {
          if (method !== 'DELETE') {
            sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'DELETE' })
            return
          }
          if (!options.bots.removeMemoryTag) throw new HttpError(501, 'Bot memory tags are unavailable.')
          const memoryId = Number(segments[5])
          const tagId = Number(segments[7])
          if (!Number.isInteger(memoryId) || memoryId <= 0) {
            throw new HttpError(400, 'Invalid memory ID.')
          }
          if (!Number.isInteger(tagId) || tagId <= 0) {
            throw new HttpError(400, 'Invalid tag ID.')
          }
          try {
            const removed = await options.bots.removeMemoryTag(botId, memoryId, tagId)
            sendJson(res, 200, removed, responseHeaders)
          } catch (cause) {
            throw new HttpError(400, cause instanceof Error ? cause.message : String(cause))
          }
          return
        }

        if (segments.length === 5 && segments[4] === 'skills') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' })
            return
          }
          const body = await readJsonBody(req, REMOTE_WEB_MAX_JSON_BODY_BYTES)
          if (!isPlainObject(body)) throw new HttpError(400, 'Expected a JSON object.')
          const id =
            body.id !== undefined && body.id !== null
              ? Number.isInteger(body.id) && (body.id as number) > 0
                ? (body.id as number)
                : (() => {
                    throw new HttpError(400, 'Invalid skill ID.')
                  })()
              : undefined
          const name = typeof body.name === 'string' ? body.name : ''
          const rawDescription = typeof body.description === 'string' ? body.description : ''
          const content = typeof body.content === 'string' ? body.content : ''
          const descResult = validateSkillDescription(rawDescription)
          const validationErr =
            skillNameError(name) ?? (descResult.ok ? undefined : descResult.error) ?? skillContentError(content)
          if (validationErr || !descResult.ok) {
            throw new HttpError(400, validationErr ?? 'Skill description is required.')
          }
          const addUploadIds = Array.isArray(body.addUploadIds)
            ? body.addUploadIds.filter((item): item is string => typeof item === 'string')
            : []
          const attachmentIds = Array.isArray(body.attachmentIds)
            ? body.attachmentIds.filter((item): item is string => typeof item === 'string')
            : []
          const removeAttachmentIds = Array.isArray(body.removeAttachmentIds)
            ? body.removeAttachmentIds.filter((item): item is string => typeof item === 'string')
            : []
          const staged = addUploadIds.length > 0 ? consumeStagedUploads(session.id, botId, addUploadIds) : null
          try {
            const saved = await options.bots.saveSkill(botId, {
              ...(id !== undefined ? { id } : {}),
              name: name.trim(),
              description: descResult.description,
              content: content.trim(),
              ...(staged ? { addAttachments: staged.attachments } : {}),
              ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
              ...(removeAttachmentIds.length > 0 ? { removeAttachmentIds } : {}),
            })
            sendJson(res, 200, saved, responseHeaders)
          } finally {
            await staged?.cleanup()
          }
          return
        }

        if (segments.length === 5) {
          if (method !== 'DELETE') {
            sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'DELETE' })
            return
          }
          const knowledgeId = Number(segments[4])
          if (!Number.isInteger(knowledgeId) || knowledgeId <= 0) {
            throw new HttpError(400, 'Invalid knowledge ID.')
          }
          const deleted = await options.bots.deleteKnowledge(botId, knowledgeId)
          sendJson(res, 200, { deleted }, responseHeaders)
          return
        }

        // POST /api/bots/:botId/knowledge/:knowledgeId/copy-to-library
        if (segments.length === 6 && segments[5] === 'copy-to-library') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' })
            return
          }
          if (!options.bots.copyBotSkillToLibrary) throw new HttpError(501, 'Skill Library is unavailable.')
          const knowledgeId = Number(segments[4])
          if (!Number.isInteger(knowledgeId) || knowledgeId <= 0) {
            throw new HttpError(400, 'Invalid knowledge ID.')
          }
          const body = await readJsonBody(req, REMOTE_WEB_MAX_JSON_BODY_BYTES).catch(() => ({}))
          const customName =
            isPlainObject(body) && typeof body.name === 'string' && body.name.trim()
              ? body.name.trim()
              : undefined
          const copied = await options.bots.copyBotSkillToLibrary(
            botId,
            knowledgeId,
            customName ? { name: customName } : undefined,
          )
          sendJson(res, 200, copied, responseHeaders)
          return
        }
      }

      // Per-bot Skill Library inclusions: /api/bots/:botId/skill-inclusions[/:source/:id]
      if (sub === 'skill-inclusions') {
        if (segments.length === 4) {
          if (method !== 'GET') {
            sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET' })
            return
          }
          if (!options.bots.listBotSkillInclusions) throw new HttpError(501, 'Skill Library is unavailable.')
          const items = await options.bots.listBotSkillInclusions(botId)
          sendJson(res, 200, { items: items.map(sanitizeBotSkillInclusionForRemoteWeb) }, responseHeaders)
          return
        }
        if (segments.length === 6) {
          if (method !== 'PUT') {
            sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'PUT' })
            return
          }
          if (!options.bots.setBotSkillInclusion) throw new HttpError(501, 'Skill Library is unavailable.')
          const src = segments[4]
          if (!isValidSharedSkillSourceKind(src)) throw new HttpError(400, 'Invalid skill source.')
          const refId = decodePathSegment(segments[5], 'skill ID')
          const body = await readJsonBody(req, REMOTE_WEB_MAX_JSON_BODY_BYTES)
          if (!isPlainObject(body) || !isValidBotSkillInclusionMode(body.mode)) {
            throw new HttpError(400, 'mode must be "inherit", "include", or "exclude".')
          }
          const items = await options.bots.setBotSkillInclusion(
            botId,
            { source: src as SharedSkillSourceKind, id: refId },
            body.mode,
          )
          sendJson(res, 200, { items: items.map(sanitizeBotSkillInclusionForRemoteWeb) }, responseHeaders)
          return
        }
      }

      // POST /api/bots/:botId/skill-library/:librarySkillId/duplicate
      if (sub === 'skill-library' && segments.length === 6 && segments[5] === 'duplicate') {
        if (method !== 'POST') {
          sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' })
          return
        }
        if (!options.bots.duplicateLibrarySkillToBot) throw new HttpError(501, 'Skill Library is unavailable.')
        const librarySkillId = Number(segments[4])
        if (!Number.isInteger(librarySkillId) || librarySkillId <= 0) {
          throw new HttpError(400, 'Invalid library skill ID.')
        }
        const body = await readJsonBody(req, REMOTE_WEB_MAX_JSON_BODY_BYTES).catch(() => ({}))
        const name =
          isPlainObject(body) && typeof body.name === 'string' && body.name.trim() ? body.name.trim() : undefined
        const unlinkLibrary =
          isPlainObject(body) && typeof body.unlinkLibrary === 'boolean' ? body.unlinkLibrary : undefined
        const duplicated = await options.bots.duplicateLibrarySkillToBot(botId, librarySkillId, {
          ...(name ? { name } : {}),
          ...(unlinkLibrary !== undefined ? { unlinkLibrary } : {}),
        })
        sendJson(res, 200, duplicated, responseHeaders)
        return
      }

      // DELETE /api/bots/:botId/skill-library/:librarySkillId/amendment
      if (sub === 'skill-library' && segments.length === 6 && segments[5] === 'amendment') {
        if (method !== 'DELETE') {
          sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'DELETE' })
          return
        }
        if (!options.bots.removeBotSkillAmendment) throw new HttpError(501, 'Skill Library is unavailable.')
        const librarySkillId = Number(segments[4])
        if (!Number.isInteger(librarySkillId) || librarySkillId <= 0) {
          throw new HttpError(400, 'Invalid library skill ID.')
        }
        const removed = await options.bots.removeBotSkillAmendment(botId, librarySkillId)
        sendJson(res, 200, removed, responseHeaders)
        return
      }

      // Pins: /api/bots/:botId/pins
      if (segments.length === 4 && sub === 'pins') {
        if (method === 'GET') {
          const pins = await options.bots.listPinnedMessages(botId)
          sendJson(res, 200, { pins }, responseHeaders)
          return
        }
        if (method === 'POST') {
          const body = await readJsonBody(req, REMOTE_WEB_MAX_JSON_BODY_BYTES)
          if (
            !isPlainObject(body) ||
            typeof body.messageId !== 'number' ||
            !Number.isInteger(body.messageId) ||
            body.messageId <= 0 ||
            typeof body.pinned !== 'boolean'
          ) {
            throw new HttpError(400, 'messageId (positive integer) and pinned (boolean) are required.')
          }
          const pins = await options.bots.setMessagePinned(botId, body.messageId, body.pinned)
          sendJson(res, 200, { pins }, responseHeaders)
          return
        }
        sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET, POST' })
        return
      }

      // Read-only bot-owned workflows:
      // - GET /api/bots/:botId/workflows
      // - GET /api/bots/:botId/workflows/:workflowId
      // - GET /api/bots/:botId/workflows/:workflowId/runs/:runId
      if (sub === 'workflows') {
        if (method !== 'GET') {
          sendJson(
            res,
            405,
            { error: 'Workflows are read-only on Remote Web. Ask the bot in chat to make changes.' },
            { Allow: 'GET' },
          )
          return
        }
        const botExists = options.getBotHomeDir
          ? Boolean(options.getBotHomeDir(botId))
          : (await options.bots.list()).bots.some((b) => b.id === botId)
        if (!botExists) {
          sendJson(res, 404, { error: 'Bot not found.' }, responseHeaders)
          return
        }
        const workflowsApi = options.getWorkflows?.() ?? options.workflows ?? null
        if (!workflowsApi) {
          if (segments.length === 4) {
            sendJson(res, 200, { workflows: [] }, responseHeaders)
            return
          }
          sendJson(res, 404, { error: 'Workflow not found.' }, responseHeaders)
          return
        }

        if (segments.length === 4) {
          const [ownedRaw, allActions, botRuns] = await Promise.all([
            workflowsApi.list({ ownerBotId: botId }),
            workflowsApi.listActions(),
            workflowsApi.listRuns({ ownerBotId: botId, limit: 200 }),
          ])
          // Double-check strict owner scoping so system/workspace/other-bot workflows never leak.
          const owned = ownedRaw.filter((wf) => wf.ownerBotId === botId && wf.authorKind !== 'system')
          const lastRunByWf = new Map<string, WorkflowRunRecord>()
          for (const run of botRuns) {
            if (!lastRunByWf.has(run.workflowId)) {
              lastRunByWf.set(run.workflowId, run)
            }
          }
          const actionCountByWf = new Map<string, number>()
          for (const action of allActions) {
            actionCountByWf.set(action.workflowId, (actionCountByWf.get(action.workflowId) ?? 0) + 1)
          }
          const summaries = owned.map((wf) =>
            sanitizeWorkflowSummaryForWeb(wf, lastRunByWf.get(wf.id) ?? null, actionCountByWf.get(wf.id) ?? 0),
          )
          sendJson(res, 200, { workflows: summaries }, responseHeaders)
          return
        }

        let workflowId: string
        try {
          workflowId = decodeURIComponent(segments[4] ?? '')
        } catch {
          throw new HttpError(400, 'Invalid workflow ID.')
        }
        if (!workflowId || workflowId.length > 128) {
          throw new HttpError(400, 'Invalid workflow ID.')
        }

        if (segments.length === 5) {
          const wf = await workflowsApi.get(workflowId)
          if (!wf || wf.ownerBotId !== botId || wf.authorKind === 'system') {
            sendJson(res, 404, { error: 'Workflow not found.' }, responseHeaders)
            return
          }
          const [allActions, runs] = await Promise.all([
            workflowsApi.listActions(),
            workflowsApi.listRuns({ workflowId, limit: 25 }),
          ])
          const actions = allActions.filter((a) => a.workflowId === workflowId)
          sendJson(res, 200, sanitizeWorkflowDetailForWeb(wf, actions, runs), responseHeaders)
          return
        }

        if (segments.length === 7 && segments[5] === 'runs') {
          let runId: string
          try {
            runId = decodeURIComponent(segments[6] ?? '')
          } catch {
            throw new HttpError(400, 'Invalid run ID.')
          }
          if (!runId || runId.length > 128) {
            throw new HttpError(400, 'Invalid run ID.')
          }
          const detail = await workflowsApi.getRun(runId)
          if (
            !detail ||
            detail.run.workflowId !== workflowId ||
            !detail.workflow ||
            detail.workflow.ownerBotId !== botId ||
            detail.workflow.authorKind === 'system'
          ) {
            sendJson(res, 404, { error: 'Workflow run not found.' }, responseHeaders)
            return
          }
          sendJson(res, 200, sanitizeWorkflowRunDetailForWeb(detail.run, detail.steps), responseHeaders)
          return
        }

        sendJson(res, 404, { error: 'Not found.' }, responseHeaders)
        return
      }

      // Routines: /api/bots/:botId/routines[/:routineId[/enabled|/run]]
      if (sub === 'routines') {
        if (segments.length === 4) {
          if (method === 'GET') {
            const routines = await options.bots.listRoutines(botId)
            sendJson(
              res,
              200,
              {
                routines,
                timezone: safeRoutineTimezone(options.getTimezone?.() ?? DEFAULT_USER_CONTEXT_TIMEZONE),
              },
              responseHeaders,
            )
            return
          }
          sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET' })
          return
        }
        let routineId: string
        try {
          routineId = decodeURIComponent(segments[4] ?? '')
        } catch {
          throw new HttpError(400, 'Invalid routine ID.')
        }
        if (!routineId || routineId.length > 128) {
          throw new HttpError(400, 'Invalid routine ID.')
        }
        if (segments.length === 5) {
          if (method === 'DELETE') {
            await options.bots.deleteRoutine(botId, routineId)
            sendJson(res, 200, { ok: true }, responseHeaders)
            return
          }
          sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'DELETE' })
          return
        }
        if (segments.length === 6 && segments[5] === 'enabled') {
          if (method !== 'PATCH') {
            sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'PATCH' })
            return
          }
          const body = await readJsonBody(req, REMOTE_WEB_MAX_JSON_BODY_BYTES)
          if (!isPlainObject(body) || typeof body.enabled !== 'boolean') {
            throw new HttpError(400, 'enabled (boolean) is required.')
          }
          const routine = await options.bots.setRoutineEnabled(botId, routineId, body.enabled)
          sendJson(res, 200, { routine }, responseHeaders)
          return
        }
        if (segments.length === 6 && segments[5] === 'run') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' })
            return
          }
          const result = await options.bots.runRoutineNow(botId, routineId)
          sendJson(res, 200, result, responseHeaders)
          return
        }
      }

      // Tasks: /api/bots/:botId/tasks[/:taskId[/cancel]]
      if (sub === 'tasks') {
        if (segments.length === 4) {
          if (method === 'GET') {
            if (!options.bots.listTasks) {
              throw new HttpError(503, 'Bot tasks are unavailable.')
            }
            const activeOnlyParam = searchParams.get('activeOnly')
            const includeTerminalParam = searchParams.get('includeTerminal')
            const kindsParam = searchParams.get('kinds')
            const statusesParam = searchParams.get('statuses')
            const limitParam = searchParams.get('limit')
            const offsetParam = searchParams.get('offset')

            const activeOnly = activeOnlyParam === 'true' || activeOnlyParam === '1'
            const includeTerminal =
              includeTerminalParam === 'false' || includeTerminalParam === '0' ? false : undefined
            const kinds = kindsParam
              ? (kindsParam
                  .split(',')
                  .map((s: string) => s.trim())
                  .filter(isBotTaskKind) as BotTaskKind[])
              : undefined
            const statuses = statusesParam
              ? (statusesParam
                  .split(',')
                  .map((s: string) => s.trim())
                  .filter(isBotTaskStatus) as BotTaskStatus[])
              : undefined
            let limit: number | undefined
            if (limitParam !== null && limitParam !== '') {
              if (!/^\d+$/.test(limitParam)) throw new HttpError(400, 'limit must be a positive integer.')
              limit = Number(limitParam)
            }
            let offset: number | undefined
            if (offsetParam !== null && offsetParam !== '') {
              if (!/^\d+$/.test(offsetParam)) throw new HttpError(400, 'offset must be a non-negative integer.')
              offset = Number(offsetParam)
            }

            const result = await options.bots.listTasks(botId, {
              activeOnly,
              includeTerminal,
              ...(kinds && kinds.length > 0 ? { kinds } : {}),
              ...(statuses && statuses.length > 0 ? { statuses } : {}),
              ...(limit !== undefined ? { limit } : {}),
              ...(offset !== undefined ? { offset } : {}),
            })
            sendJson(res, 200, sanitizeBotTasksListForWeb(result), responseHeaders)
            return
          }
          sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET' })
          return
        }
        let taskId: string
        try {
          taskId = decodeURIComponent(segments[4] ?? '')
        } catch {
          throw new HttpError(400, 'Invalid task ID.')
        }
        if (!taskId || taskId.length > 200) {
          throw new HttpError(400, 'Invalid task ID.')
        }
        if (segments.length === 5) {
          if (method === 'GET') {
            if (!options.bots.getTask) {
              throw new HttpError(503, 'Bot tasks are unavailable.')
            }
            const task = await options.bots.getTask(botId, taskId)
            if (!task) {
              throw new HttpError(404, 'Task not found.')
            }
            sendJson(res, 200, { task: sanitizeBotTaskSummaryForWeb(task) }, responseHeaders)
            return
          }
          sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET' })
          return
        }
        if (segments.length === 6 && segments[5] === 'cancel') {
          if (method !== 'POST') {
            sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' })
            return
          }
          if (!options.bots.cancelTask) {
            throw new HttpError(503, 'Bot tasks are unavailable.')
          }
          const result = await options.bots.cancelTask(botId, taskId)
          const sanitized = sanitizeBotTaskCancelResultForWeb(result)
          if (!sanitized.ok) {
            const status =
              sanitized.code === 'not_found'
                ? 404
                : sanitized.code === 'access_denied'
                  ? 403
                  : sanitized.code === 'not_cancellable'
                    ? 409
                    : sanitized.code === 'degraded'
                      ? 503
                      : 400
            sendJson(res, status, sanitized, responseHeaders)
            return
          }
          sendJson(res, 200, sanitized, responseHeaders)
          return
        }
      }

      // Paginated transcript messages:
      // - GET /api/bots/:botId/messages?beforeMessageId=...&limit=...
      // - GET /api/bots/:botId/messages/around/:messageId?limit=...
      // - GET /api/bots/:botId/messages/search?q=...&limit=...
      if (sub === 'messages') {
        const parsePositiveIntParam = (raw: string | null, name: string): number | undefined => {
          if (raw === null || raw === '') return undefined
          if (!/^\d+$/.test(raw)) {
            throw new HttpError(400, `${name} must be a positive integer.`)
          }
          const num = Number(raw)
          if (!Number.isSafeInteger(num) || num <= 0) {
            throw new HttpError(400, `${name} must be a positive integer.`)
          }
          return num
        }

        if (segments.length === 4) {
          if (method !== 'GET') {
            sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET' })
            return
          }
          const beforeMessageId = parsePositiveIntParam(searchParams.get('beforeMessageId'), 'beforeMessageId')
          const limit = parsePositiveIntParam(searchParams.get('limit'), 'limit')
          const pageResult = await options.bots.listMessagesPage(botId, {
            ...(beforeMessageId !== undefined ? { beforeMessageId } : {}),
            ...(limit !== undefined ? { limit } : {}),
          })
          sendJson(res, 200, sanitizeTranscriptPageForWeb(pageResult, botId), responseHeaders)
          return
        }

        if (segments.length === 6 && segments[4] === 'around') {
          if (method !== 'GET') {
            sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET' })
            return
          }
          let rawTarget: string
          try {
            rawTarget = decodeURIComponent(segments[5])
          } catch {
            throw new HttpError(400, 'Invalid message ID.')
          }
          const targetMessageId = parsePositiveIntParam(rawTarget, 'messageId')
          if (targetMessageId === undefined) {
            throw new HttpError(400, 'messageId must be a positive integer.')
          }
          const limit = parsePositiveIntParam(searchParams.get('limit'), 'limit')
          const pageResult = await options.bots.getMessagesAround(
            botId,
            targetMessageId,
            limit !== undefined ? { limit } : undefined,
          )
          if (!pageResult) {
            throw new HttpError(404, 'Message not found.')
          }
          sendJson(res, 200, sanitizeTranscriptPageForWeb(pageResult, botId), responseHeaders)
          return
        }

        if (segments.length === 6 && segments[5] === 'output') {
          if (method !== 'GET') {
            sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET' })
            return
          }
          let rawTarget: string
          try {
            rawTarget = decodeURIComponent(segments[4])
          } catch {
            throw new HttpError(400, 'Invalid message ID.')
          }
          const targetMessageId = parsePositiveIntParam(rawTarget, 'messageId')
          if (targetMessageId === undefined) {
            throw new HttpError(400, 'messageId must be a positive integer.')
          }
          const toolDetail = await options.bots.getToolOutput(botId, targetMessageId)
          if (!toolDetail) {
            throw new HttpError(404, 'Tool output not found.')
          }
          sendJson(res, 200, toolDetail, responseHeaders)
          return
        }

        if (segments.length === 5 && segments[4] === 'search') {
          if (method !== 'GET') {
            sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET' })
            return
          }
          const query = searchParams.get('q') ?? searchParams.get('query') ?? ''
          const rawLimit = searchParams.get('limit')
          const parsedLimit = rawLimit ? Number(rawLimit) : undefined
          const hits = await options.bots.searchMessages(botId, {
            query,
            ...(parsedLimit !== undefined && Number.isFinite(parsedLimit) ? { limit: parsedLimit } : {}),
          })
          sendJson(res, 200, { hits }, responseHeaders)
          return
        }
      }
    }

    sendJson(res, 404, { error: 'Not found.' }, responseHeaders)
  }

  // ---------------------------------------------------------------------------
  // Static web client serving with SPA fallback
  // ---------------------------------------------------------------------------

  const serveStaticFile = async (
    method: string,
    filePath: string,
    res: ServerResponse,
    cacheControl: string,
  ): Promise<void> => {
    const stat = await fs.stat(filePath).catch(() => null)
    if (!stat || !stat.isFile()) {
      sendText(res, 404, 'Not Found')
      return
    }
    const contentType = mimeTypeForPath(filePath)
    res.writeHead(
      200,
      securityHeaders({
        'Content-Type': contentType,
        'Content-Length': String(stat.size),
        'Cache-Control': cacheControl,
      }),
    )
    if (method === 'HEAD') {
      res.end()
      return
    }
    const stream = createReadStream(filePath)
    stream.on('error', () => {
      if (!res.headersSent) sendText(res, 500, 'Failed to read static asset.')
      else res.destroy()
    })
    stream.pipe(res)
  }

  const handleStaticRequest = async (method: string, pathname: string, res: ServerResponse): Promise<void> => {
    if (method !== 'GET' && method !== 'HEAD') {
      sendText(res, 405, 'Method Not Allowed', { Allow: 'GET, HEAD' })
      return
    }

    const realRoot = await fs.realpath(webDistDir).catch(() => null)
    if (!realRoot) {
      sendText(res, 503, 'Remote web bundle is not built.')
      return
    }

    const relative = pathname.replace(/^\/+/, '')
    if (relative) {
      const candidate = path.resolve(realRoot, relative)
      const realCandidate = await fs.realpath(candidate).catch(() => null)
      if (realCandidate && isInsideRealDir(realRoot, realCandidate)) {
        const stat = await fs.stat(realCandidate).catch(() => null)
        if (stat?.isFile()) {
          const isHashedAsset = relative.startsWith('assets/')
          const cacheControl = isHashedAsset
            ? 'public, max-age=31536000, immutable'
            : 'no-cache, no-store, must-revalidate'
          await serveStaticFile(method, realCandidate, res, cacheControl)
          return
        }
      }
      // If the URL requested an explicit missing asset file under /assets/, return 404 rather than HTML.
      if (relative.startsWith('assets/') || /\.[a-z0-9]{1,8}$/i.test(relative)) {
        sendText(res, 404, 'Not Found')
        return
      }
    }

    const indexPath = path.join(realRoot, 'index.html')
    const realIndex = await fs.realpath(indexPath).catch(() => null)
    if (!realIndex || !isInsideRealDir(realRoot, realIndex)) {
      sendText(res, 503, 'Remote web bundle is unavailable.')
      return
    }
    await serveStaticFile(method, realIndex, res, 'no-cache, no-store, must-revalidate')
  }

  // ---------------------------------------------------------------------------
  // Top-level HTTP handler
  // ---------------------------------------------------------------------------

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method ?? 'GET').toUpperCase()
    const rawUrl = req.url ?? '/'

    if (/%00/i.test(rawUrl) || rawUrl.includes('\0')) {
      sendText(res, 400, 'Bad Request')
      return
    }

    const hashIdx = rawUrl.indexOf('#')
    const noHash = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl
    const queryIdx = noHash.indexOf('?')
    const rawPath = queryIdx >= 0 ? noHash.slice(0, queryIdx) : noHash

    if (rawPath.includes('\\') || rawPath.split('/').some((seg) => seg === '..')) {
      sendText(res, 403, 'Forbidden')
      return
    }

    let decodedPath: string
    try {
      decodedPath = decodeURIComponent(rawPath)
    } catch {
      sendText(res, 400, 'Bad Request')
      return
    }
    if (decodedPath.includes('\0') || decodedPath.includes('\\') || decodedPath.split('/').some((seg) => seg === '..')) {
      sendText(res, 403, 'Forbidden')
      return
    }

    let parsedUrl: URL
    try {
      parsedUrl = new URL(rawUrl, `http://${REMOTE_WEB_HOST}`)
    } catch {
      sendText(res, 400, 'Bad Request')
      return
    }

    if (decodedPath === '/api' || decodedPath.startsWith('/api/')) {
      await handleApiRequest(req, res, method, decodedPath, parsedUrl.searchParams)
      return
    }

    await handleStaticRequest(method, decodedPath, res)
  }

  // ---------------------------------------------------------------------------
  // Server start / stop lifecycle
  // ---------------------------------------------------------------------------

  const stopServerInternal = async (): Promise<void> => {
    if (uploadPruneTimer) {
      clearInterval(uploadPruneTimer)
      uploadPruneTimer = null
    }
    detachEventBusListeners()
    closeAllSseClients()
    clearAllStagedUploads()

    const active = server
    server = null
    boundPort = null
    startedAt = null

    if (!active) return

    for (const socket of sockets) {
      try {
        socket.destroy()
      } catch {
        // Ignore socket destroy errors.
      }
    }
    sockets.clear()

    await new Promise<void>((resolve) => {
      active.closeAllConnections?.()
      active.close(() => resolve())
    })
  }

  const startServerInternal = async (port: number): Promise<void> => {
    await fs.rm(stagingRootDir(), { recursive: true, force: true }).catch(() => undefined)

    const nextServer = http.createServer((req, res) => {
      void handleRequest(req, res).catch((error) => {
        if (res.headersSent) {
          res.destroy()
          return
        }
        const isApi = (req.url ?? '').startsWith('/api')
        if (error instanceof HttpError) {
          if (isApi) sendJson(res, error.status, { error: error.message }, error.headers)
          else sendText(res, error.status, error.message, error.headers)
          return
        }
        const status = statusCodeForBotError(error)
        const message = sanitizeErrorForWeb(error, 'Internal server error.')
        log.warn('remote web request failed', { method: req.method, status })
        if (isApi) sendJson(res, status, { error: message })
        else sendText(res, status, message)
      })
    })

    nextServer.on('connection', (socket) => {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
    })

    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => {
          nextServer.removeListener('listening', onListening)
          reject(err)
        }
        const onListening = () => {
          nextServer.removeListener('error', onError)
          resolve()
        }
        nextServer.once('error', onError)
        nextServer.once('listening', onListening)
        nextServer.listen(port, REMOTE_WEB_HOST)
      })
    } catch (error) {
      try {
        nextServer.close()
      } catch {
        // Ignore close error on failed bind.
      }
      throw error
    }

    const address = nextServer.address() as AddressInfo | null
    server = nextServer
    boundPort = address?.port ?? port
    startedAt = now()
    lastError = null

    attachEventBusListeners()
    uploadPruneTimer = setInterval(pruneExpiredUploads, UPLOAD_PRUNE_INTERVAL_MS)
    uploadPruneTimer.unref?.()
  }

  const enqueueLifecycle = <T>(task: () => Promise<T>): Promise<T> => {
    const next = lifecycleQueue.then(task, task)
    lifecycleQueue = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  const reconcileServer = async (nextSettings: RemoteWebSettings): Promise<RemoteWebStatus> => {
    if (disposed) return buildStatus()
    await loadStore()

    const normalized: RemoteWebSettings = {
      enabled: nextSettings.enabled,
      port: normalizePort(nextSettings.port, DEFAULT_REMOTE_WEB_SETTINGS.port),
    }
    const portChanged = normalized.port !== currentSettings.port
    currentSettings = normalized

    if (!normalized.enabled) {
      const wasRunning = server !== null
      await stopServerInternal()
      lastError = null
      if (wasRunning) {
        recordActivity({
          scope: 'application',
          repoPath: null,
          at: now(),
          label: 'Remote Access: Server stopped',
          detail: 'Loopback remote web server disabled',
          durationMs: 0,
          ok: true,
          error: '',
        })
      }
      return emitStatus()
    }

    if (server !== null && !portChanged && lastError === null) {
      return emitStatus()
    }

    await stopServerInternal()
    try {
      await startServerInternal(normalized.port)
      log.info('remote web server listening', { host: REMOTE_WEB_HOST, port: boundPort })
      recordActivity({
        scope: 'application',
        repoPath: null,
        at: now(),
        label: 'Remote Access: Server started',
        detail: `Listening on http://${REMOTE_WEB_HOST}:${boundPort}`,
        durationMs: 0,
        ok: true,
        error: '',
      })
    } catch (error) {
      lastError = formatBindError(normalized.port, error)
      log.warn('remote web server failed to bind', { host: REMOTE_WEB_HOST, port: normalized.port, error })
      recordActivityError({
        scope: 'application',
        repoPath: null,
        label: 'Remote Access: Failed to start server',
        detail: `${REMOTE_WEB_HOST}:${normalized.port}`,
        error: new Error(lastError),
      })
    }
    return emitStatus()
  }

  // ---------------------------------------------------------------------------
  // IPC RemoteWebApi
  // ---------------------------------------------------------------------------

  const api: RemoteWebApi = {
    async status(): Promise<RemoteWebStatus> {
      await loadStore()
      return buildStatus()
    },

    async generateApiKey(): Promise<RemoteWebGenerateKeyResult> {
      return enqueueLifecycle(async () => {
        await loadStore()
        const hadKey = storeState.apiKey !== null
        const rawKey = `${REMOTE_WEB_API_KEY_PREFIX}${randomBytes(32).toString('base64url')}`
        const saltBuf = randomBytes(16)
        const derived = await scryptAsync(rawKey, saltBuf, SCRYPT_KEYLEN, {
          N: SCRYPT_N,
          r: SCRYPT_R,
          p: SCRYPT_P,
        })
        const t = now()
        storeState.apiKey = {
          salt: saltBuf.toString('base64url'),
          hash: derived.toString('base64url'),
          params: { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, keylen: SCRYPT_KEYLEN },
          createdAt: t,
        }
        const invalidatedSessions = storeState.sessions.length
        storeState.sessions = []
        ipRateLimits.clear()
        globalLoginFailures = []
        closeAllSseClients()
        clearAllStagedUploads()
        options.webPush?.removeAllDevices()
        await persistStore()

        recordActivity({
          scope: 'application',
          repoPath: null,
          at: t,
          label: hadKey ? 'Remote Access: Regenerated API key' : 'Remote Access: Generated API key',
          detail:
            invalidatedSessions > 0
              ? `Signed out ${invalidatedSessions} active ${invalidatedSessions === 1 ? 'session' : 'sessions'}`
              : 'New API key created',
          durationMs: 0,
          ok: true,
          error: '',
        })

        return {
          apiKey: rawKey,
          status: emitStatus(),
        }
      })
    },

    async revokeApiKey(): Promise<RemoteWebStatus> {
      return enqueueLifecycle(async () => {
        await loadStore()
        const invalidatedSessions = storeState.sessions.length
        storeState.apiKey = null
        storeState.sessions = []
        closeAllSseClients()
        clearAllStagedUploads()
        options.webPush?.removeAllDevices()
        await persistStore()

        recordActivity({
          scope: 'application',
          repoPath: null,
          at: now(),
          label: 'Remote Access: Revoked API key',
          detail:
            invalidatedSessions > 0
              ? `Signed out ${invalidatedSessions} active ${invalidatedSessions === 1 ? 'session' : 'sessions'}`
              : 'API key revoked',
          durationMs: 0,
          ok: true,
          error: '',
        })

        return emitStatus()
      })
    },

    async signOutAll(): Promise<RemoteWebStatus> {
      return enqueueLifecycle(async () => {
        await loadStore()
        const count = storeState.sessions.length
        storeState.sessions = []
        closeAllSseClients()
        clearAllStagedUploads()
        options.webPush?.removeAllDevices()
        await persistStore()

        recordActivity({
          scope: 'application',
          repoPath: null,
          at: now(),
          label: 'Remote Access: Signed out all devices',
          detail: `Ended ${count} active ${count === 1 ? 'session' : 'sessions'}`,
          durationMs: 0,
          ok: true,
          error: '',
        })

        return emitStatus()
      })
    },

    async listPushDevices(): Promise<RemoteWebPushDevicesListResult> {
      if (!options.webPush) {
        return { configured: false, devices: [] }
      }
      return options.webPush.listDevices()
    },

    async renamePushDevice(deviceId: string, name: string): Promise<RemoteWebPushDeviceSummary> {
      if (!options.webPush) {
        throw new Error('Web Push notifications are not available.')
      }
      return options.webPush.renameDeviceById(deviceId, name)
    },

    async removePushDevice(deviceId: string): Promise<RemoteWebPushDevicesListResult> {
      if (!options.webPush) {
        return { configured: false, devices: [] }
      }
      const result = await options.webPush.removeDeviceById(deviceId)
      emitStatus()
      return result
    },
  }

  return {
    api,
    applySettings: (settings) => enqueueLifecycle(() => reconcileServer(settings)),
    start: () => enqueueLifecycle(() => reconcileServer(currentSettings)),
    getStatus: buildStatus,
    shutdown: () => {
      disposed = true
      if (uploadPruneTimer) {
        clearInterval(uploadPruneTimer)
        uploadPruneTimer = null
      }
      detachEventBusListeners()
      closeAllSseClients()
      clearAllStagedUploads()
      const active = server
      server = null
      boundPort = null
      startedAt = null
      for (const socket of sockets) {
        try {
          socket.destroy()
        } catch {
          // Ignore socket destroy errors.
        }
      }
      sockets.clear()
      if (active) {
        active.closeAllConnections?.()
        active.close()
      }
    },
    close: async () => {
      disposed = true
      await enqueueLifecycle(() => stopServerInternal())
    },
  }
}
