/**
 * Shared types, constants, and pure DTO sanitizers for the built-in Remote Web
 * interface (Bots panel over loopback HTTP + SSE with API-key cookie auth).
 *
 * Pure module free of Node, Electron, and DOM APIs so it can be shared between
 * the main-process HTTP server, Electron desktop Preferences, and the
 * standalone mobile-first web bundle.
 */
import type {
  AgentAttachmentInfo,
  AgentChatEvent,
  AgentModelInfo,
  AgentQueuedMessage,
  AgentTranscript,
  AgentTranscriptItem,
  MessageOrigin,
} from './agentChat'
import type { BotRoutine, BotRoutinesChangedPayload } from './routines'
import {
  formatAttachmentBytes,
  type BotAttachmentKind,
  type BotAttachmentRecord,
  type BotBuiltinGroupCollapseState,
  type BotDetailCounts,
  type BotGroup,
  type BotKnowledgeItem,
  type BotMessagePin,
  type BotSummary,
  type BotTranscriptPageMeta,
  type BotTranscriptPageResult,
  type BotsDatabaseDegradedInfo,
} from './bots'
import type { McpServerRecord } from './mcp'
import type { AiReasoningEffort, ThemeId } from './types'

/** Loopback bind address enforced for the remote web server in v1. */
export const REMOTE_WEB_HOST = '127.0.0.1'

/** Default TCP port for the remote web server when enabled. */
export const REMOTE_WEB_DEFAULT_PORT = 8787

/** Minimum valid TCP port for user configuration. */
export const REMOTE_WEB_MIN_PORT = 1

/** Maximum valid TCP port for user configuration. */
export const REMOTE_WEB_MAX_PORT = 65535

/** Sliding session lifetime in milliseconds (30 days). */
export const REMOTE_WEB_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000

/** Minimum elapsed interval before sliding session activity persists an updated expiry (1 hour). */
export const REMOTE_WEB_SESSION_RENEWAL_INTERVAL_MS = 60 * 60 * 1000

/** Session cookie name used on plain HTTP loopback contexts. */
export const REMOTE_WEB_COOKIE_NAME = 'opengit_remote_session'

/** Session cookie name used over HTTPS / trusted HTTPS reverse proxy (`__Host-` prefix). */
export const REMOTE_WEB_HOST_COOKIE_NAME = '__Host-opengit_remote_session'

/** Custom same-origin header required on non-JSON or empty-body mutating requests. */
export const REMOTE_WEB_CSRF_HEADER = 'x-opengit-remote'

/** Prefix for generated profile remote access API keys (aids recognition and log redaction). */
export const REMOTE_WEB_API_KEY_PREFIX = 'ogk_'

/** Maximum allowed size for JSON API request bodies (1 MiB). */
export const REMOTE_WEB_MAX_JSON_BODY_BYTES = 1 * 1024 * 1024

/** Maximum allowed size for login request bodies (4 KiB). */
export const REMOTE_WEB_MAX_LOGIN_BODY_BYTES = 4 * 1024

/** Maximum allowed size for a single uploaded attachment (50 MiB). */
export const REMOTE_WEB_MAX_UPLOAD_BYTES = 50 * 1024 * 1024

/** Default SSE heartbeat interval in milliseconds. */
export const REMOTE_WEB_SSE_HEARTBEAT_MS = 20_000

/** Profile-level configuration persisted in `settings.json` (never holds secrets or sessions). */
export interface RemoteWebSettings {
  /** Whether the built-in loopback remote web server is enabled (default `false`). */
  enabled: boolean
  /** Loopback TCP port to listen on (default `8787`). */
  port: number
}

/** Default remote web settings (disabled by default on port 8787). */
export const DEFAULT_REMOTE_WEB_SETTINGS: RemoteWebSettings = {
  enabled: false,
  port: REMOTE_WEB_DEFAULT_PORT,
}

/** Live server and auth state reported to desktop Preferences (never includes keys, hashes, or tokens). */
export interface RemoteWebStatus {
  enabled: boolean
  running: boolean
  host: string
  configuredPort: number
  port: number | null
  url: string | null
  error: string | null
  hasApiKey: boolean
  apiKeyCreatedAt: number | null
  activeSessionCount: number
  startedAt: number | null
}

/** One-time result of generating or regenerating the profile's remote API key. */
export interface RemoteWebGenerateKeyResult {
  /** Plaintext 256-bit API key shown once in Preferences and never retrievable again. */
  apiKey: string
  status: RemoteWebStatus
}

/** Sanitized bot summary returned over the remote HTTP/SSE API (no local filesystem paths). */
export type RemoteWebBotSummary = Omit<BotSummary, 'homeDir' | 'piSessionFile'> & {
  /** True when the bot has an existing persisted chat session that can be compacted. */
  hasSession: boolean
}

/** Sanitized attachment record returned over the remote HTTP/SSE API (no local filesystem paths). */
export type RemoteWebAttachmentRecord = Omit<BotAttachmentRecord, 'storedPath' | 'originalPath' | 'thumbnailPath'>

/** Sanitized degraded database info (strips local quarantine path). */
export type RemoteWebDegradedInfo = Omit<BotsDatabaseDegradedInfo, 'quarantinePath'>

/** Minimal MCP server summary needed for bot create/edit checklists (never exposes commands, env, URLs, or secrets). */
export interface RemoteWebMcpServerSummary {
  name: string
  enabled: boolean
  defaultForNewBots: boolean
  description?: string
}

/** Response for `GET /api/session` and `POST /api/auth/login`. */
export interface RemoteWebSessionResponse {
  authenticated: boolean
  apiKeyConfigured: boolean
  profileName?: string
  theme?: ThemeId
  session?: {
    createdAt: number
    lastUsedAt: number
    expiresAt: number
  }
}

/** Response for `GET /api/bots`. */
export interface RemoteWebBotListResponse {
  bots: RemoteWebBotSummary[]
  groups: BotGroup[]
  builtinGroupCollapsed: BotBuiltinGroupCollapseState
  defaultModel: AgentModelInfo | null
  defaultReasoningEffort: AiReasoningEffort
  models: AgentModelInfo[]
  mcpServers: RemoteWebMcpServerSummary[]
  degraded?: RemoteWebDegradedInfo | null
}

/** Response for `GET /api/bots/:id`, `POST /api/bots/:id/model`, `POST /api/bots/:id/reasoning`. */
export interface RemoteWebBotDetailResponse {
  bot: RemoteWebBotSummary
  transcript: AgentTranscript
  transcriptPage?: BotTranscriptPageMeta
  model: AgentModelInfo | null
  reasoningEffort: AiReasoningEffort
  models: AgentModelInfo[]
  counts?: BotDetailCounts
  latestPin?: BotMessagePin | null
  referencedPins?: BotMessagePin[]
  referencedAttachments?: RemoteWebAttachmentRecord[]
  attachments?: RemoteWebAttachmentRecord[]
  knowledge?: BotKnowledgeItem[]
  pins?: BotMessagePin[]
  routines?: BotRoutine[]
  timezone?: string
}

/** Response for `POST /api/bots/:id/attachments/upload`. */
export interface RemoteWebUploadedAttachment {
  uploadId: string
  name: string
  mimeType: string
  sizeBytes: number
  kind: BotAttachmentKind
}

/** Sanitized SSE payload types emitted by `GET /api/events`. */
export interface RemoteWebSseEventMap {
  'bots:list': {
    bots: RemoteWebBotSummary[]
    groups?: BotGroup[]
    builtinGroupCollapsed?: BotBuiltinGroupCollapseState
    models?: AgentModelInfo[]
    defaultModel?: AgentModelInfo | null
    defaultReasoningEffort?: AiReasoningEffort
    degraded?: RemoteWebDegradedInfo | null
  }
  'bots:event': { botId: string; event: AgentChatEvent }
  'bots:attachments': { botId: string; attachments: RemoteWebAttachmentRecord[]; totalSizeBytes: number }
  'bots:knowledge': { botId: string; items: BotKnowledgeItem[] }
  'bots:pins': { botId: string; pins: BotMessagePin[] }
  'bots:routines': BotRoutinesChangedPayload
  'mcp:changed': { servers: RemoteWebMcpServerSummary[] }
}

/** Normalize a configured port number, falling back to `fallback` (default `8787`) when invalid. */
export function normalizeRemoteWebPort(value: unknown, fallback = REMOTE_WEB_DEFAULT_PORT): number {
  const numeric = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : value
  if (typeof numeric === 'number' && Number.isInteger(numeric) && numeric >= REMOTE_WEB_MIN_PORT && numeric <= REMOTE_WEB_MAX_PORT) {
    return numeric
  }
  return fallback
}

/** Validate a port string/number from user input; returns an error message or undefined. */
export function remoteWebPortError(value: unknown): string | undefined {
  const raw = typeof value === 'string' ? value.trim() : value
  if (raw === '' || raw === null || raw === undefined) return 'Enter a port number between 1 and 65535.'
  const numeric = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : typeof raw === 'number' ? raw : NaN
  if (!Number.isInteger(numeric) || numeric < REMOTE_WEB_MIN_PORT || numeric > REMOTE_WEB_MAX_PORT) {
    return 'Port must be a whole number between 1 and 65535.'
  }
  return undefined
}

/** Normalize `RemoteWebSettings` from disk or a partial patch. */
export function normalizeRemoteWebSettings(
  raw: unknown,
  base: RemoteWebSettings = DEFAULT_REMOTE_WEB_SETTINGS,
): RemoteWebSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...base }
  }
  const obj = raw as Record<string, unknown>
  return {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : base.enabled,
    port: 'port' in obj ? normalizeRemoteWebPort(obj.port, base.port) : base.port,
  }
}

/** Build the authenticated download/preview URL for a stored bot attachment. */
export function remoteWebAttachmentContentUrl(botId: string, attachmentId: string, download = false): string {
  const base = `/api/bots/${encodeURIComponent(botId)}/attachments/${encodeURIComponent(attachmentId)}/content`
  return download ? `${base}?download=1` : base
}

/** Build the authenticated thumbnail URL for a stored bot attachment (small preview; full image opens on click). */
export function remoteWebAttachmentThumbnailUrl(botId: string, attachmentId: string): string {
  return `/api/bots/${encodeURIComponent(botId)}/attachments/${encodeURIComponent(attachmentId)}/content?thumbnail=1`
}

/** Build the authenticated, cache-busted URL for a bot's custom avatar image. */
export function remoteWebBotAvatarUrl(botId: string, version: string): string {
  return `/api/bots/${encodeURIComponent(botId)}/avatar?v=${encodeURIComponent(version)}`
}

/** Strip local filesystem paths (`homeDir`, `piSessionFile`) from a `BotSummary` for remote web clients. */
export function sanitizeBotSummaryForWeb(bot: BotSummary): RemoteWebBotSummary {
  const { homeDir: _homeDir, piSessionFile, queueBlockedReason, ...rest } = bot
  return {
    ...rest,
    ...(queueBlockedReason !== undefined
      ? { queueBlockedReason: queueBlockedReason ? stripLocalPathsFromText(queueBlockedReason) : queueBlockedReason }
      : {}),
    hasSession: Boolean(piSessionFile),
  }
}

/** Strip local filesystem paths (`storedPath`, `originalPath`, `thumbnailPath`) from a `BotAttachmentRecord`. */
export function sanitizeAttachmentForWeb(record: BotAttachmentRecord): RemoteWebAttachmentRecord {
  const { storedPath: _storedPath, originalPath: _originalPath, thumbnailPath: _thumbnailPath, ...rest } = record
  return rest
}

/** Strip local quarantine path from degraded database metadata. */
export function sanitizeDegradedInfoForWeb(
  info: BotsDatabaseDegradedInfo | null | undefined,
): RemoteWebDegradedInfo | null {
  if (!info) return null
  const { quarantinePath: _quarantinePath, ...rest } = info
  return {
    ...rest,
    message: stripLocalPathsFromText(rest.message),
  }
}

/** Extract only the safe non-secret summary fields of MCP servers for bot assignment checklists. */
export function sanitizeMcpServersForWeb(servers: readonly McpServerRecord[]): RemoteWebMcpServerSummary[] {
  return servers.map((server) => ({
    name: server.name,
    enabled: server.enabled,
    defaultForNewBots: server.defaultForNewBots,
    ...(server.config.description ? { description: server.config.description } : {}),
  }))
}

/** Strip local filesystem paths and inline base64 blobs from an `AgentAttachmentInfo` chip and rewrite image URLs to authenticated thumbnail endpoints. */
export function sanitizeAttachmentInfoForWeb(info: AgentAttachmentInfo, botId: string): AgentAttachmentInfo {
  const { path: _localPath, detail: _localDetail, image: _image, thumbnailUrl: _thumbnailUrl, ...rest } = info
  const safeDetail =
    typeof info.sizeBytes === 'number'
      ? `${info.name} (${formatAttachmentBytes(info.sizeBytes)})`
      : info.name
  const isStoredImage = Boolean(
    info.attachmentId && (info.attachmentKind === 'image' || Boolean(info.image)),
  )
  const safeThumbnailUrl = isStoredImage
    ? remoteWebAttachmentThumbnailUrl(botId, info.attachmentId!)
    : undefined
  return {
    ...rest,
    ...(isStoredImage ? { attachmentKind: 'image' as const } : {}),
    ...(safeThumbnailUrl ? { thumbnailUrl: safeThumbnailUrl } : {}),
    detail: safeDetail,
  }
}

function sanitizeMessageOriginForWeb(origin: MessageOrigin | undefined): MessageOrigin | undefined {
  if (!origin) return undefined
  if (origin.kind !== 'system') return origin
  return {
    kind: 'system',
    ...(origin.source ? { source: origin.source } : {}),
    ...(origin.label ? { label: stripLocalPathsFromText(origin.label) } : {}),
    ...(origin.routineId ? { routineId: origin.routineId } : {}),
    ...(origin.routineName ? { routineName: stripLocalPathsFromText(origin.routineName) } : {}),
    ...(origin.runId ? { runId: origin.runId } : {}),
    ...(origin.attempt !== undefined ? { attempt: origin.attempt } : {}),
    ...(origin.maxAttempts !== undefined ? { maxAttempts: origin.maxAttempts } : {}),
    ...(origin.scheduleLabel ? { scheduleLabel: stripLocalPathsFromText(origin.scheduleLabel) } : {}),
    ...(origin.scheduledFor !== undefined ? { scheduledFor: origin.scheduledFor } : {}),
    ...(origin.timezone ? { timezone: origin.timezone } : {}),
    ...(origin.triggerKind ? { triggerKind: origin.triggerKind } : {}),
  }
}

function sanitizeTranscriptItemForWeb(item: AgentTranscriptItem, botId: string): AgentTranscriptItem {
  if (item.kind === 'user') {
    const nextOrigin = sanitizeMessageOriginForWeb(item.origin)
    const nextAttachments = item.attachments?.length
      ? item.attachments.map((att) => sanitizeAttachmentInfoForWeb(att, botId))
      : item.attachments
    if (nextOrigin !== item.origin || nextAttachments !== item.attachments) {
      return {
        ...item,
        ...(nextOrigin ? { origin: nextOrigin } : {}),
        ...(nextAttachments ? { attachments: nextAttachments } : {}),
      }
    }
    return item
  }
  if (item.kind === 'assistant' && item.attachments?.length) {
    return {
      ...item,
      attachments: item.attachments.map((att) => sanitizeAttachmentInfoForWeb(att, botId)),
    }
  }
  return item
}

function sanitizeQueuedMessageForWeb(item: AgentQueuedMessage, botId: string): AgentQueuedMessage {
  const nextOrigin = sanitizeMessageOriginForWeb(item.origin)
  const nextAttachments = item.attachments?.length
    ? item.attachments.map((att) => sanitizeAttachmentInfoForWeb(att, botId))
    : item.attachments
  const nextBlockedReason =
    typeof item.blockedReason === 'string' ? stripLocalPathsFromText(item.blockedReason) : item.blockedReason
  const nextLastError =
    typeof item.lastError === 'string' ? stripLocalPathsFromText(item.lastError) : item.lastError
  if (
    nextOrigin === item.origin &&
    nextAttachments === item.attachments &&
    nextBlockedReason === item.blockedReason &&
    nextLastError === item.lastError
  ) {
    return item
  }
  return {
    ...item,
    ...(nextOrigin ? { origin: nextOrigin } : {}),
    ...(nextAttachments ? { attachments: nextAttachments } : {}),
    ...(nextBlockedReason !== undefined ? { blockedReason: nextBlockedReason } : {}),
    ...(nextLastError !== undefined ? { lastError: nextLastError } : {}),
  }
}

/** Sanitize an `AgentTranscript` so no attachment chips carry local filesystem paths while preserving routine origin metadata. */
export function sanitizeTranscriptForWeb(transcript: AgentTranscript, botId: string): AgentTranscript {
  return {
    ...transcript,
    items: transcript.items.map((item) => sanitizeTranscriptItemForWeb(item, botId)),
    ...(transcript.queued?.length
      ? { queued: transcript.queued.map((item) => sanitizeQueuedMessageForWeb(item, botId)) }
      : {}),
  }
}

/** Sanitize a paginated `BotTranscriptPageResult` so no local filesystem paths leak over Remote Web HTTP APIs. */
export function sanitizeTranscriptPageForWeb(
  result: BotTranscriptPageResult,
  botId: string,
): BotTranscriptPageResult {
  return {
    ...result,
    items: result.items.map((item) => sanitizeTranscriptItemForWeb(item, botId)),
    ...(result.queued?.length
      ? { queued: result.queued.map((item) => sanitizeQueuedMessageForWeb(item, botId)) }
      : {}),
    ...(result.referencedAttachments !== undefined
      ? { referencedAttachments: result.referencedAttachments.map(sanitizeAttachmentForWeb) as BotAttachmentRecord[] }
      : {}),
  }
}

/** Sanitize a streaming `AgentChatEvent` before relaying over SSE while preserving routine origin metadata. */
export function sanitizeChatEventForWeb(event: AgentChatEvent, botId: string): AgentChatEvent {
  if (event.type === 'user') {
    const nextOrigin = sanitizeMessageOriginForWeb(event.origin)
    const nextAttachments = event.attachments?.length
      ? event.attachments.map((att) => sanitizeAttachmentInfoForWeb(att, botId))
      : event.attachments
    if (nextOrigin !== event.origin || nextAttachments !== event.attachments) {
      return {
        ...event,
        ...(nextOrigin ? { origin: nextOrigin } : {}),
        ...(nextAttachments ? { attachments: nextAttachments } : {}),
      }
    }
    return event
  }
  if (event.type === 'queued') {
    const nextOrigin = sanitizeMessageOriginForWeb(event.origin)
    const nextAttachments = event.attachments?.length
      ? event.attachments.map((att) => sanitizeAttachmentInfoForWeb(att, botId))
      : event.attachments
    const nextBlockedReason =
      typeof event.blockedReason === 'string' ? stripLocalPathsFromText(event.blockedReason) : event.blockedReason
    const nextLastError =
      typeof event.lastError === 'string' ? stripLocalPathsFromText(event.lastError) : event.lastError
    if (
      nextOrigin !== event.origin ||
      nextAttachments !== event.attachments ||
      nextBlockedReason !== event.blockedReason ||
      nextLastError !== event.lastError
    ) {
      return {
        ...event,
        ...(nextOrigin ? { origin: nextOrigin } : {}),
        ...(nextAttachments ? { attachments: nextAttachments } : {}),
        ...(nextBlockedReason !== undefined ? { blockedReason: nextBlockedReason } : {}),
        ...(nextLastError !== undefined ? { lastError: nextLastError } : {}),
      }
    }
    return event
  }
  if (event.type === 'message_end' && event.attachments?.length) {
    return {
      ...event,
      attachments: event.attachments.map((att) => sanitizeAttachmentInfoForWeb(att, botId)),
    }
  }
  return event
}

// Match common absolute POSIX paths (/Users/..., /home/..., /var/..., /tmp/..., /private/..., /opt/..., /etc/...)
// and Windows drive/UNC paths (C:\..., \\server\share\...).
const LOCAL_PATH_PATTERN =
  /(?:[A-Za-z]:\\[^\s"'<>|]+|\\\\[^\s"'<>|]+\\[^\s"'<>|]+|(?<![A-Za-z0-9_.:])\/(?:Users|home|var|tmp|private|opt|etc|Volumes|Library|Applications|root|srv|mnt)\/[^\s"'<>|),;]+)/g

/** Remove absolute local filesystem paths from a human-readable string. */
export function stripLocalPathsFromText(text: string): string {
  return text.replace(LOCAL_PATH_PATTERN, '[local path]')
}

/** Convert an unknown server error into a safe client-facing message free of stack traces and local paths. */
export function sanitizeErrorForWeb(error: unknown, fallback = 'Request failed.'): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : fallback
  const firstLine = raw
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !line.startsWith('at '))
  if (!firstLine) return fallback
  const stripped = stripLocalPathsFromText(firstLine).trim()
  if (!stripped) return fallback
  return stripped.length > 300 ? `${stripped.slice(0, 297)}…` : stripped
}

/** Deterministic avatar tone index (0..5) matching `botAvatarColor` without requiring inline styles. */
export function botAvatarToneIndex(id: string): number {
  let hash = 0
  for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) >>> 0
  return hash % 6
}
