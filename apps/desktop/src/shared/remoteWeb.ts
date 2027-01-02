/**
 * Shared types, constants, and pure DTO sanitizers for the built-in Remote Web
 * interface (Bots panel over loopback HTTP + SSE with API-key cookie auth).
 *
 * Pure module free of Node, Electron, and DOM APIs so it can be shared between
 * the main-process HTTP server, Electron desktop Preferences, and the
 * standalone mobile-first web bundle.
 */
import { OPENGIT_GITHUB_URL } from './aboutInfo'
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
import type {
  BotActiveTasksSummary,
  BotTaskCancelResult,
  BotTasksChangedPayload,
  BotTasksListResult,
  BotTaskSummary,
} from './botTasks'
import type {
  WorkflowActionRecord,
  WorkflowAuthorKind,
  WorkflowPlacement,
  WorkflowRecord,
  WorkflowRunRecord,
  WorkflowRunStatus,
  WorkflowStepKind,
  WorkflowStepRecord,
  WorkflowStepStatus,
  WorkflowTrigger,
  WorkflowWaitState,
} from './workflows'
import {
  formatAttachmentBytes,
  parseBotNotificationMeta,
  parseDirectBotMessageReplyTo,
  type BotAttachmentKind,
  type BotAttachmentRecord,
  type BotTeamCardsLiveEventPayload,
  type BotBuiltinGroupCollapseState,
  type BotTeamDetail,
  type BotTeamEvent,
  type BotTeamLiveEventPayload,
  type BotCliHarnessInfo,
  type BotConversationClearedEvent,
  type BotDetailCounts,
  type BotGroup,
  type BotKnowledgeItem,
  type BotMemoryTagItem,
  type BotMessagePin,
  type BotSummary,
  type BotTranscriptPageMeta,
  type BotTranscriptPageResult,
  type BotsDatabaseDegradedInfo,
} from './bots'
import type { McpServerRecord } from './mcp'
import type {
  BotSkillInclusionItem,
  ExternalSkillFileEntry,
  ExternalSkillSourceRecord,
  ExternalSkillSummary,
  ProfileSkillAmendmentDetail,
  ProfileSkillAttachmentRecord,
  ProfileSkillBotRef,
  ProfileSkillSummary,
  SkillLibraryChangedEvent,
} from './skillLibrary'
import type {
  AppNotification,
  NotificationSource,
  NotificationsChangedEvent,
} from './notifications'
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

/** Maximum allowed length for a user-editable push notification device name. */
export const PUSH_DEVICE_NAME_MAX_CHARS = 80

/** Maximum allowed length for a Web Push endpoint URL. */
export const PUSH_ENDPOINT_MAX_CHARS = 2048

/** Maximum allowed length for a Web Push key (`p256dh` or `auth`). */
export const PUSH_KEY_MAX_CHARS = 512

/** Maximum allowed length for a stored User-Agent string. */
export const PUSH_UA_MAX_CHARS = 300

/** Maximum allowed length for a platform label string. */
export const PUSH_PLATFORM_MAX_CHARS = 80

/** Maximum allowed length for a configured RFC 8292 VAPID contact subject URI. */
export const VAPID_SUBJECT_MAX_CHARS = 255

/**
 * Default RFC 8292 VAPID `sub` contact URI used when no override is configured.
 * Must be a valid public `mailto:` or `https:` URI (Apple Web Push rejects `.local`
 * and other non-public placeholder domains with HTTP 403 `BadJwtToken`).
 */
export const DEFAULT_VAPID_SUBJECT = OPENGIT_GITHUB_URL

/** Environment variable name for overriding the VAPID `sub` contact URI at the app level. */
export const VAPID_SUBJECT_ENV_VAR = 'OPENGIT_VAPID_SUBJECT'

/** Public/non-secret metadata for an enlisted Web Push notification device (never contains endpoint or keys). */
export interface RemoteWebPushDeviceSummary {
  id: string
  name: string
  browser: string | null
  os: string | null
  platform: string | null
  standalone: boolean
  enabled: boolean
  createdAt: number
  lastSeenAt: number
  lastPushedAt: number | null
  lastError: string | null
}

/** Desktop IPC response listing profile-scoped Web Push notification devices (metadata only). */
export interface RemoteWebPushDevicesListResult {
  configured: boolean
  devices: RemoteWebPushDeviceSummary[]
}

/** Browser PushSubscription JSON payload sent by Remote Web when enrolling a device. */
export interface RemoteWebPushSubscriptionInput {
  endpoint: string
  keys: {
    p256dh: string
    auth: string
  }
  expirationTime?: number | null
}

/** Authenticated Remote Web response for `GET /api/push/device` (scoped strictly to the current session). */
export interface RemoteWebPushDeviceStateResponse {
  supported: boolean
  vapidPublicKey: string | null
  device: RemoteWebPushDeviceSummary | null
  cardReminders?: boolean
}

/** Authenticated Remote Web response for `GET` / `PATCH /api/push/preferences`. */
export interface RemoteWebPushPreferencesResponse {
  cardReminders: boolean
}

/** Profile-level configuration persisted in `settings.json` (never holds secrets or sessions). */
export interface RemoteWebSettings {
  /** Whether the built-in loopback remote web server is enabled (default `false`). */
  enabled: boolean
  /** Loopback TCP port to listen on (default `8787`). */
  port: number
  /**
   * Optional RFC 8292 VAPID contact URI (`mailto:` or `https:`) override for Web Push JWT `sub` claims.
   * When omitted, falls back to `OPENGIT_VAPID_SUBJECT` (if set) or `DEFAULT_VAPID_SUBJECT`.
   */
  vapidSubject?: string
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
  pushConfigured?: boolean
  pushDeviceCount?: number
}

/** One-time result of generating or regenerating the profile's remote API key. */
export interface RemoteWebGenerateKeyResult {
  /** Plaintext 256-bit API key shown once in Preferences and never retrievable again. */
  apiKey: string
  status: RemoteWebStatus
}

/** Sanitized bot summary returned over the remote HTTP/SSE API (no local filesystem paths). */
export type RemoteWebBotSummary = Omit<
  BotSummary,
  'homeDir' | 'piSessionFile' | 'cliLaunchConfig' | 'cliLogFilePath'
> & {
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

/** Compact last-run summary embedded on a Remote Web workflow list item. */
export interface RemoteWebWorkflowLastRunSummary {
  id: string
  status: WorkflowRunStatus
  revision: number
  createdAt: number
  startedAt: number | null
  finishedAt: number | null
  error: string | null
}

/** Read-only summary of a bot-owned workflow returned by `GET /api/bots/:id/workflows`. */
export interface RemoteWebWorkflowSummary {
  id: string
  name: string
  description: string
  enabled: boolean
  authorKind: WorkflowAuthorKind
  authorBotId: string | null
  ownerBotId: string
  ownerBotName: string | null
  runAsBotId: string | null
  currentRevision: number
  permissions: string[]
  createdAt: number
  updatedAt: number
  lastRun: RemoteWebWorkflowLastRunSummary | null
  actionsCount: number
}

/** Read-only summary of a linked workflow UI action. */
export interface RemoteWebWorkflowActionSummary {
  id: string
  name: string
  description: string
  icon: string | null
  placement: WorkflowPlacement
  workflowId: string
  enabled: boolean
  order: number
  authorKind: WorkflowAuthorKind
}

/** Read-only summary of a workflow run (sanitized for Remote Web). */
export interface RemoteWebWorkflowRunSummary {
  id: string
  workflowId: string
  workflowName?: string
  revision: number
  status: WorkflowRunStatus
  trigger: WorkflowTrigger
  createdAt: number
  startedAt: number | null
  finishedAt: number | null
  updatedAt: number
  error: string | null
  hasOutput: boolean
  outputPreview: string | null
}

/** Read-only step entry in a Remote Web workflow run timeline (sanitized). */
export interface RemoteWebWorkflowStepSummary {
  runId: string
  seq: number
  name: string
  kind: WorkflowStepKind
  status: WorkflowStepStatus
  toolName: string | null
  argsSummary: string | null
  result: unknown
  error: string | null
  attempts: number
  startedAt: number
  finishedAt: number | null
}

/** Response for `GET /api/bots/:id/workflows/:workflowId`. */
export interface RemoteWebWorkflowDetailResponse {
  workflow: RemoteWebWorkflowSummary & { code: string }
  actions: RemoteWebWorkflowActionSummary[]
  runs: RemoteWebWorkflowRunSummary[]
}

/** Response for `GET /api/bots/:id/workflows/:workflowId/runs/:runId`. */
export interface RemoteWebWorkflowRunDetailResponse {
  run: RemoteWebWorkflowRunSummary & {
    input: unknown
    output: unknown
    waitState: WorkflowWaitState | null
  }
  steps: RemoteWebWorkflowStepSummary[]
}

/** Scoped SSE change notification for a bot's owned workflows. */
export interface RemoteWebWorkflowsChangedEvent {
  botId: string
  kind: 'workflows' | 'actions' | 'run'
  workflowId?: string
  runId?: string
  status?: WorkflowRunStatus
  at: number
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
  cliHarnesses?: BotCliHarnessInfo[]
  mcpServers: RemoteWebMcpServerSummary[]
  messageCollapseMaxLines: number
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

/** Sanitized profile Skill Library attachment DTO exposed over Remote Web (local paths stripped). */
export interface RemoteWebLibraryAttachmentRecord
  extends Omit<ProfileSkillAttachmentRecord, 'storedPath' | 'originalPath' | 'thumbnailPath'> {
  hasThumbnail?: boolean
}

/** Sanitized external skill source DTO exposed over Remote Web (raw local rootPath stripped). */
export interface RemoteWebExternalSkillSourceRecord extends Omit<ExternalSkillSourceRecord, 'rootPath'> {
  /** Safe display location (never an absolute local path). */
  displayLocation: string
}

/** Sanitized external skill summary DTO exposed over Remote Web (raw local folder/SKILL.md paths stripped). */
export interface RemoteWebExternalSkillSummary
  extends Omit<ExternalSkillSummary, 'folderPath' | 'skillMdPath'> {}

export interface RemoteWebSkillLibraryListResponse {
  managed: ProfileSkillSummary[]
  external: RemoteWebExternalSkillSummary[]
  sources: RemoteWebExternalSkillSourceRecord[]
  degraded?: boolean
  degradedMessage?: string | null
}

export type RemoteWebSkillLibraryDetailResponse =
  | {
      source: 'library'
      skill: ProfileSkillSummary
      attachments: RemoteWebLibraryAttachmentRecord[]
      bots: ProfileSkillBotRef[]
      amendments: ProfileSkillAmendmentDetail[]
    }
  | {
      source: 'external'
      skill: RemoteWebExternalSkillSummary
      content: string
      files: ExternalSkillFileEntry[]
      scripts: ExternalSkillFileEntry[]
      sourceInfo: RemoteWebExternalSkillSourceRecord
      bots: ProfileSkillBotRef[]
    }

export type RemoteWebBotSkillInclusionItem = BotSkillInclusionItem

function sanitizeSkillConflictsForRemoteWeb(
  conflicts: readonly ProfileSkillSummary['conflicts'][number][],
): ProfileSkillSummary['conflicts'] {
  return conflicts.map((c) => ({
    ...c,
    message: stripLocalPathsFromText(c.message),
    ...(c.otherLabel ? { otherLabel: stripLocalPathsFromText(c.otherLabel) } : {}),
  }))
}

export function sanitizeManagedSkillForRemoteWeb(skill: ProfileSkillSummary): ProfileSkillSummary {
  return {
    ...skill,
    conflicts: sanitizeSkillConflictsForRemoteWeb(skill.conflicts),
  }
}

export function sanitizeLibraryAttachmentForRemoteWeb(
  att: ProfileSkillAttachmentRecord,
): RemoteWebLibraryAttachmentRecord {
  const { storedPath: _storedPath, originalPath: _originalPath, thumbnailPath, extractionError, ...rest } = att
  return {
    ...rest,
    extractionError: extractionError ? stripLocalPathsFromText(extractionError) : null,
    ...(thumbnailPath ? { hasThumbnail: true } : {}),
  }
}

export function sanitizeExternalSourceForRemoteWeb(
  source: ExternalSkillSourceRecord,
): RemoteWebExternalSkillSourceRecord {
  const { rootPath: _rootPath, label, lastError, ...rest } = source
  const safeLabel = stripLocalPathsFromText(label)
  return {
    ...rest,
    label: safeLabel,
    lastError: lastError ? stripLocalPathsFromText(lastError) : null,
    displayLocation: source.isDefault ? '~/.agents/skills' : safeLabel,
  }
}

export function sanitizeExternalSkillForRemoteWeb(
  skill: ExternalSkillSummary,
): RemoteWebExternalSkillSummary {
  const {
    folderPath: _folderPath,
    skillMdPath: _skillMdPath,
    sourceLabel,
    validationError,
    conflicts,
    ...rest
  } = skill
  return {
    ...rest,
    sourceLabel: stripLocalPathsFromText(sourceLabel),
    validationError: validationError ? stripLocalPathsFromText(validationError) : null,
    conflicts: sanitizeSkillConflictsForRemoteWeb(conflicts),
  }
}

export function sanitizeBotSkillInclusionForRemoteWeb(
  item: BotSkillInclusionItem,
): RemoteWebBotSkillInclusionItem {
  return {
    ...item,
    validationError: item.validationError ? stripLocalPathsFromText(item.validationError) : null,
    conflictReason: item.conflictReason ? stripLocalPathsFromText(item.conflictReason) : null,
    ...(item.sourceLabel !== undefined ? { sourceLabel: stripLocalPathsFromText(item.sourceLabel) } : {}),
  }
}

/** Response for `POST /api/bots/:id/attachments/upload`. */
export interface RemoteWebUploadedAttachment {
  uploadId: string
  name: string
  mimeType: string
  sizeBytes: number
  kind: BotAttachmentKind
}

/** Sanitized notification source exposed over Remote Web (local filesystem paths stripped). */
export type RemoteWebNotificationSource =
  | { kind: 'agent-terminal'; terminalId: string; agentName: string }
  | { kind: 'agent-chat'; sessionId?: string }
  | { kind: 'bot'; botId: string; messageId?: string; notificationId?: string }
  | { kind: 'team-card'; teamId: string; boardId: string; cardId: string }
  | { kind: 'database'; database: string }

/** Sanitized durable notification DTO returned over Remote Web REST & SSE (zero local paths). */
export interface RemoteWebAppNotification extends Omit<AppNotification, 'source'> {
  source: RemoteWebNotificationSource
}

/** Response for `GET /api/notifications`. */
export interface RemoteWebNotificationsListResponse {
  notifications: RemoteWebAppNotification[]
  unreadCount: number
}

/** Sanitized live SSE change event for durable profile notifications. */
export type RemoteWebNotificationsChangedEvent =
  | { action: 'upsert'; notification: RemoteWebAppNotification }
  | { action: 'read'; id: string; read: boolean }
  | { action: 'read-all' }
  | { action: 'remove'; id: string }
  | { action: 'clear' }

export function sanitizeNotificationSourceForRemoteWeb(source: NotificationSource): RemoteWebNotificationSource {
  switch (source.kind) {
    case 'agent-terminal':
      return {
        kind: 'agent-terminal',
        terminalId: source.terminalId,
        agentName: stripLocalPathsFromText(source.agentName),
      }
    case 'agent-chat':
      return {
        kind: 'agent-chat',
        ...(source.sessionId ? { sessionId: source.sessionId } : {}),
      }
    case 'bot':
      return {
        kind: 'bot',
        botId: source.botId,
        ...(source.messageId ? { messageId: source.messageId } : {}),
        ...(source.notificationId ? { notificationId: source.notificationId } : {}),
      }
    case 'team-card':
      return {
        kind: 'team-card',
        teamId: source.teamId,
        boardId: source.boardId,
        cardId: source.cardId,
      }
    case 'database':
      return {
        kind: 'database',
        database: stripLocalPathsFromText(source.database),
      }
  }
}

/** Strip local filesystem paths (`repoPath`, `cwd`, `quarantinePath`, etc.) from a notification for Remote Web. */
export function sanitizeNotificationForRemoteWeb(notification: AppNotification): RemoteWebAppNotification {
  return {
    id: notification.id,
    kind: notification.kind,
    ...(notification.category ? { category: notification.category } : {}),
    title: stripLocalPathsFromText(notification.title),
    body: stripLocalPathsFromText(notification.body),
    ...(notification.context ? { context: stripLocalPathsFromText(notification.context) } : {}),
    source: sanitizeNotificationSourceForRemoteWeb(notification.source),
    createdAt: notification.createdAt,
    read: notification.read,
  }
}

/** Sanitize a `NotificationsChangedEvent` before broadcasting over Remote Web SSE. */
export function sanitizeNotificationsChangedForRemoteWeb(
  event: NotificationsChangedEvent,
): RemoteWebNotificationsChangedEvent {
  if (event.action === 'upsert') {
    return {
      action: 'upsert',
      notification: sanitizeNotificationForRemoteWeb(event.notification),
    }
  }
  return event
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
    cliHarnesses?: BotCliHarnessInfo[]
    degraded?: RemoteWebDegradedInfo | null
  }
  'bots:event': { botId: string; event: AgentChatEvent }
  'bots:conversation-cleared': BotConversationClearedEvent
  'bots:team': BotTeamLiveEventPayload
  'bots:team-cards': BotTeamCardsLiveEventPayload
  'bots:attachments': { botId: string; attachments: RemoteWebAttachmentRecord[]; totalSizeBytes: number }
  'bots:knowledge': { botId: string; items: BotKnowledgeItem[]; memoryTags?: BotMemoryTagItem[] }
  'bots:skill-library': SkillLibraryChangedEvent
  'bots:pins': { botId: string; pins: BotMessagePin[] }
  'bots:routines': BotRoutinesChangedPayload
  'bots:tasks': BotTasksChangedPayload
  'bots:workflows': RemoteWebWorkflowsChangedEvent
  'bots:settings': { messageCollapseMaxLines: number }
  'mcp:changed': { servers: RemoteWebMcpServerSummary[] }
  'notifications:changed': RemoteWebNotificationsChangedEvent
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
  const baseVapid =
    typeof base.vapidSubject === 'string' && validateVapidSubject(base.vapidSubject).ok
      ? validateVapidSubject(base.vapidSubject)
      : null
  let vapidSubject: string | undefined = baseVapid?.ok ? baseVapid.subject : undefined
  if ('vapidSubject' in obj) {
    const candidate = obj.vapidSubject
    if (
      candidate === undefined ||
      candidate === null ||
      (typeof candidate === 'string' && candidate.trim() === '')
    ) {
      vapidSubject = undefined
    } else {
      const checked = validateVapidSubject(candidate)
      if (checked.ok) {
        vapidSubject = checked.subject
      }
    }
  }
  return {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : base.enabled,
    port: 'port' in obj ? normalizeRemoteWebPort(obj.port, base.port) : base.port,
    ...(vapidSubject ? { vapidSubject } : {}),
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

/** Strip local filesystem paths (`homeDir`, `piSessionFile`, `cliLaunchConfig`, `cliLogFilePath`) from a `BotSummary` for remote web clients. */
export function sanitizeBotSummaryForWeb(bot: BotSummary): RemoteWebBotSummary {
  const {
    homeDir: _homeDir,
    piSessionFile,
    cliLaunchConfig: _cliLaunchConfig,
    cliLogFilePath: _cliLogFilePath,
    cliHarnessUnavailableReason,
    queueBlockedReason,
    team,
    activeTasks,
    cliAgentTemplates,
    botTemplates,
    templateProvenance,
    ...rest
  } = bot
  const safeTeam = team
    ? {
        ...team,
        latestEventPreview: team.latestEventPreview ? stripLocalPathsFromText(team.latestEventPreview) : null,
      }
    : team
  const safeActiveTasks = activeTasks ? sanitizeBotActiveTasksSummaryForWeb(activeTasks) : activeTasks
  const safeCliAgentTemplates = Array.isArray(cliAgentTemplates)
    ? cliAgentTemplates.map((t) => ({
        id: t.id,
        name: t.name,
        about: stripLocalPathsFromText(t.about),
        harnessId: t.harnessId,
        harnessName: t.harnessName,
        harnessAvailable: Boolean(t.harnessAvailable),
        model: t.model,
        reasoningEffort: t.reasoningEffort ?? null,
        hasSystemPromptAddition: Boolean(t.hasSystemPromptAddition),
        skillCount: Number(t.skillCount ?? 0),
        mcpServerCount: Number(t.mcpServerCount ?? 0),
      }))
    : undefined
  const safeBotTemplates = Array.isArray(botTemplates)
    ? botTemplates.map((t) => ({
        id: t.id,
        name: t.name,
        about: stripLocalPathsFromText(t.about),
        backend: t.backend,
        cliHarnessId: t.cliHarnessId ?? null,
        model: t.model ? { provider: t.model.provider, id: t.model.id } : null,
        cliModel: t.cliModel ?? null,
        reasoningEffort: t.reasoningEffort ?? null,
        cliReasoningEffort: t.cliReasoningEffort ?? null,
        hasInstructions: Boolean(t.hasInstructions),
        librarySkillCount: Number(t.librarySkillCount ?? 0),
        localSkillCount: Number(t.localSkillCount ?? 0),
        ruleCount: Number(t.ruleCount ?? 0),
        routineCount: Number(t.routineCount ?? 0),
        mcpServerCount: Number(t.mcpServerCount ?? 0),
      }))
    : undefined
  const safeTemplateProvenance = templateProvenance
    ? {
        templateId: templateProvenance.templateId,
        templateName: templateProvenance.templateName,
        templateRevision: templateProvenance.templateRevision,
        templateInstantiatedAt: templateProvenance.templateInstantiatedAt,
        snapshotDigest: templateProvenance.snapshotDigest,
      }
    : templateProvenance
  return {
    ...rest,
    ...(safeTeam !== undefined ? { team: safeTeam } : {}),
    ...(safeActiveTasks !== undefined ? { activeTasks: safeActiveTasks } : {}),
    ...(safeCliAgentTemplates !== undefined ? { cliAgentTemplates: safeCliAgentTemplates } : {}),
    ...(safeBotTemplates !== undefined ? { botTemplates: safeBotTemplates } : {}),
    ...(safeTemplateProvenance !== undefined ? { templateProvenance: safeTemplateProvenance } : {}),
    ...(cliHarnessUnavailableReason !== undefined
      ? {
          cliHarnessUnavailableReason: cliHarnessUnavailableReason
            ? stripLocalPathsFromText(cliHarnessUnavailableReason)
            : cliHarnessUnavailableReason,
        }
      : {}),
    ...(queueBlockedReason !== undefined
      ? { queueBlockedReason: queueBlockedReason ? stripLocalPathsFromText(queueBlockedReason) : queueBlockedReason }
      : {}),
    hasSession:
      bot.backend === 'cli-agent'
        ? Boolean(bot.cliHasCompactableHistory ?? bot.cliHasConversation ?? bot.lastMessageAt !== null)
        : Boolean(piSessionFile),
  }
}

/** Strip local filesystem paths from a single team activity event for Remote Web. */
export function sanitizeBotTeamEventForWeb(event: BotTeamEvent): BotTeamEvent {
  if (event.type === 'message.posted') {
    return {
      ...event,
      payload: {
        ...event.payload,
        text: stripLocalPathsFromText(event.payload.text),
        ...(event.payload.replyToPreview
          ? { replyToPreview: stripLocalPathsFromText(event.payload.replyToPreview) }
          : {}),
      },
    }
  }
  if (event.type === 'bot.turn.settled') {
    return {
      ...event,
      payload: {
        ...event.payload,
        ...(event.payload.summary ? { summary: stripLocalPathsFromText(event.payload.summary) } : {}),
        ...(event.payload.error ? { error: stripLocalPathsFromText(event.payload.error) } : {}),
      },
    }
  }
  return event
}

/** Strip local filesystem paths from a live `bot.team` / `bots:team` SSE payload. */
export function sanitizeBotTeamLiveEventForWeb(
  payload: BotTeamLiveEventPayload,
): BotTeamLiveEventPayload {
  const { event, ...rest } = payload
  return {
    ...rest,
    event: sanitizeBotTeamEventForWeb(event),
  }
}

/** Return minimal sanitized `bot.teamCards` / `bots:team-cards` SSE invalidation payload. */
export function sanitizeBotTeamCardsLiveEventForWeb(
  payload: BotTeamCardsLiveEventPayload,
): BotTeamCardsLiveEventPayload {
  return {
    teamId: payload.teamId,
    seq: payload.seq,
    type: payload.type,
    boardId: payload.boardId ?? null,
    cardId: payload.cardId ?? null,
    at: payload.at,
  }
}

/** Strip local filesystem paths from a `BotTeamDetail` response for Remote Web. */
export function sanitizeBotTeamDetailForWeb(detail: BotTeamDetail): BotTeamDetail {
  return {
    ...detail,
    participants: detail.participants.map((p) => ({
      ...p,
      ...(p.activeTasks !== undefined
        ? { activeTasks: p.activeTasks ? sanitizeBotActiveTasksSummaryForWeb(p.activeTasks) : null }
        : {}),
      ...(p.nameCollisionWarning !== undefined
        ? { nameCollisionWarning: p.nameCollisionWarning ? stripLocalPathsFromText(p.nameCollisionWarning) : null }
        : {}),
    })),
    ...(detail.nameCollisions !== undefined
      ? {
          nameCollisions: detail.nameCollisions.map((issue) => ({
            ...issue,
            message: stripLocalPathsFromText(issue.message),
          })),
        }
      : {}),
    events: detail.events.map(sanitizeBotTeamEventForWeb),
  }
}

/** Strip local filesystem paths from an active-tasks indicator summary for Remote Web. */
export function sanitizeBotActiveTasksSummaryForWeb(
  summary: BotActiveTasksSummary,
): BotActiveTasksSummary {
  return {
    activeCount: summary.activeCount,
    waitingCount: summary.waitingCount,
    runningCount: summary.runningCount,
    topTasks: summary.topTasks.map((t) => ({
      ...t,
      title: stripLocalPathsFromText(t.title),
      targetName: stripLocalPathsFromText(t.targetName),
    })),
  }
}

/** Strip local filesystem paths and ensure safe Remote Web DTO fields for a `BotTaskSummary`. */
export function sanitizeBotTaskSummaryForWeb(task: BotTaskSummary): BotTaskSummary {
  return {
    ...task,
    title: stripLocalPathsFromText(task.title),
    target: {
      ...task.target,
      name: stripLocalPathsFromText(task.target.name),
      ...(task.target.secondaryLabel !== undefined
        ? {
            secondaryLabel: task.target.secondaryLabel
              ? stripLocalPathsFromText(task.target.secondaryLabel)
              : null,
          }
        : {}),
    },
    outcome: task.outcome ? stripLocalPathsFromText(task.outcome) : null,
    error: task.error ? stripLocalPathsFromText(task.error) : null,
    cancelledBy: task.cancelledBy ? stripLocalPathsFromText(task.cancelledBy) : null,
    ...(task.nonCancellableReason
      ? { nonCancellableReason: stripLocalPathsFromText(task.nonCancellableReason) }
      : { nonCancellableReason: null }),
    ...(task.metadata
      ? {
          metadata: {
            ...task.metadata,
            ...(task.metadata.waitReason !== undefined
              ? {
                  waitReason: task.metadata.waitReason
                    ? stripLocalPathsFromText(task.metadata.waitReason)
                    : null,
                }
              : {}),
          },
        }
      : {}),
  }
}

export function sanitizeBotTasksListForWeb(result: BotTasksListResult): BotTasksListResult {
  return {
    ...result,
    tasks: result.tasks.map(sanitizeBotTaskSummaryForWeb),
  }
}

export function sanitizeBotTaskCancelResultForWeb(result: BotTaskCancelResult): BotTaskCancelResult {
  return {
    ...result,
    ...(result.task !== undefined
      ? { task: result.task ? sanitizeBotTaskSummaryForWeb(result.task) : null }
      : {}),
    ...(result.error !== undefined ? { error: stripLocalPathsFromText(result.error) } : {}),
    ...(result.partialErrors !== undefined
      ? { partialErrors: result.partialErrors.map(stripLocalPathsFromText) }
      : {}),
  }
}

export function sanitizeBotTasksChangedForWeb(payload: BotTasksChangedPayload): BotTasksChangedPayload {
  return {
    ...payload,
    activeSummary: sanitizeBotActiveTasksSummaryForWeb(payload.activeSummary),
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

function sanitizeCronExpressionForWeb(value: string): string | undefined {
  const cleaned = stripLocalPathsFromText(value)
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned || undefined
}

export function sanitizeMessageOriginForWeb(origin: MessageOrigin | undefined): MessageOrigin | undefined {
  if (!origin) return undefined
  if (origin.kind === 'bot') {
    const safeReplyTo = !origin.teamId ? parseDirectBotMessageReplyTo(origin.replyTo) : undefined
    const safeDirectKind =
      !origin.teamId && (origin.directKind === 'request' || origin.directKind === 'reply')
        ? origin.directKind
        : undefined
    return {
      kind: 'bot',
      botId: origin.botId,
      ...(origin.botName ? { botName: origin.botName } : {}),
      ...(origin.teamId ? { teamId: origin.teamId } : {}),
      ...(origin.teamSeq !== undefined ? { teamSeq: origin.teamSeq } : {}),
      ...(origin.teamId && origin.replyToSeq !== undefined ? { replyToSeq: origin.replyToSeq } : {}),
      ...(safeDirectKind ? { directKind: safeDirectKind } : {}),
      ...(safeReplyTo ? { replyTo: safeReplyTo } : {}),
    }
  }
  if (origin.kind !== 'system') return origin
  const safeTriggeredAt =
    typeof origin.triggeredAt === 'number' && Number.isFinite(origin.triggeredAt)
      ? Math.floor(origin.triggeredAt)
      : undefined
  const safeNextScheduledFor: number | null | undefined =
    origin.nextScheduledFor === null
      ? null
      : typeof origin.nextScheduledFor === 'number' && Number.isFinite(origin.nextScheduledFor)
        ? Math.floor(origin.nextScheduledFor)
        : undefined
  const safeCronExpression =
    typeof origin.cronExpression === 'string' ? sanitizeCronExpressionForWeb(origin.cronExpression) : undefined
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
    ...(safeTriggeredAt !== undefined ? { triggeredAt: safeTriggeredAt } : {}),
    ...(safeNextScheduledFor !== undefined ? { nextScheduledFor: safeNextScheduledFor } : {}),
    ...(safeCronExpression ? { cronExpression: safeCronExpression } : {}),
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
  if (item.kind === 'notification') {
    const safeMeta = parseBotNotificationMeta(item.meta)
    return {
      kind: 'notification',
      notificationId: item.notificationId,
      botId: item.botId,
      ...(item.botName ? { botName: item.botName } : {}),
      ...(item.title ? { title: item.title } : {}),
      message: item.message,
      ...(item.id ? { id: item.id } : {}),
      ...(item.at !== undefined ? { at: item.at } : {}),
      ...(safeMeta ? { meta: safeMeta } : {}),
    }
  }
  if (item.kind === 'outgoing_bot_message') {
    const nextAttachments = item.attachments?.length
      ? item.attachments.map((att) => sanitizeAttachmentInfoForWeb(att, botId))
      : undefined
    const safeDirectKind =
      item.directKind === 'request' || item.directKind === 'reply' ? item.directKind : undefined
    const safeReplyTo = parseDirectBotMessageReplyTo(item.replyTo)
    return {
      kind: 'outgoing_bot_message',
      ...(item.id ? { id: item.id } : {}),
      text: item.text,
      targetBotId: item.targetBotId,
      ...(item.targetBotName ? { targetBotName: item.targetBotName } : {}),
      ...(item.targetRole ? { targetRole: item.targetRole } : {}),
      deliveryStatus: item.deliveryStatus,
      toolName: item.toolName,
      ...(item.toolCallId ? { toolCallId: item.toolCallId } : {}),
      ...(safeDirectKind ? { directKind: safeDirectKind } : {}),
      ...(safeReplyTo ? { replyTo: safeReplyTo } : {}),
      ...(nextAttachments?.length ? { attachments: nextAttachments } : {}),
      ...(item.quote ? { quote: item.quote } : {}),
      ...(item.chain ? { chain: item.chain } : {}),
      ...(item.at !== undefined ? { at: item.at } : {}),
    }
  }
  if (item.kind === 'outgoing_cli_agent_message') {
    const safeCliAgentName = sanitizeCliAgentContextLabelForWeb(item.cliAgentName)
    const safeHarnessName = sanitizeCliAgentContextLabelForWeb(item.harnessName)
    const safeTemplateName = sanitizeCliAgentContextLabelForWeb(item.templateName)
    const safeBranch = sanitizeCliAgentContextLabelForWeb(item.branch)
    const safeRepoLabel = sanitizeCliAgentContextLabelForWeb(item.repoLabel, { pathBasename: true })
    const safeWorktreeLabel = sanitizeCliAgentContextLabelForWeb(item.worktreeLabel, { pathBasename: true })
    return {
      kind: 'outgoing_cli_agent_message',
      ...(item.id ? { id: item.id } : {}),
      text: item.text,
      cliAgentId: item.cliAgentId,
      ...(safeCliAgentName ? { cliAgentName: safeCliAgentName } : {}),
      ...(item.harnessId ? { harnessId: item.harnessId } : {}),
      ...(safeHarnessName ? { harnessName: safeHarnessName } : {}),
      ...(safeTemplateName ? { templateName: safeTemplateName } : {}),
      ...(safeBranch ? { branch: safeBranch } : {}),
      ...(safeRepoLabel ? { repoLabel: safeRepoLabel } : {}),
      ...(safeWorktreeLabel ? { worktreeLabel: safeWorktreeLabel } : {}),
      deliveryKind: item.deliveryKind,
      toolName: item.toolName,
      ...(item.toolCallId ? { toolCallId: item.toolCallId } : {}),
      ...(item.at !== undefined ? { at: item.at } : {}),
    }
  }
  if (item.kind === 'tool' && item.rawArgs !== undefined) {
    const { rawArgs, ...rest } = item
    return {
      ...rest,
      hasRawArgs: true,
      rawArgsTotalChars: item.rawArgsTotalChars ?? rawArgs.length,
      ...(item.messageId ? { inputTruncated: true, inputTotalChars: item.rawArgsTotalChars ?? rawArgs.length } : {}),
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
  if (event.type === 'notification') {
    const safeMeta = parseBotNotificationMeta(event.meta)
    return {
      type: 'notification',
      notificationId: event.notificationId,
      botId: event.botId,
      ...(event.botName ? { botName: event.botName } : {}),
      ...(event.title ? { title: event.title } : {}),
      message: event.message,
      ...(event.messageId ? { messageId: event.messageId } : {}),
      ...(safeMeta ? { meta: safeMeta } : {}),
      ...(event.at !== undefined ? { at: event.at } : {}),
      ...(event.timestamp !== undefined ? { timestamp: event.timestamp } : {}),
    }
  }
  if (event.type === 'outgoing_bot_message') {
    const nextAttachments = event.attachments?.length
      ? event.attachments.map((att) => sanitizeAttachmentInfoForWeb(att, botId))
      : undefined
    const safeDirectKind =
      event.directKind === 'request' || event.directKind === 'reply' ? event.directKind : undefined
    const safeReplyTo = parseDirectBotMessageReplyTo(event.replyTo)
    return {
      type: 'outgoing_bot_message',
      text: event.text,
      targetBotId: event.targetBotId,
      ...(event.targetBotName ? { targetBotName: event.targetBotName } : {}),
      ...(event.targetRole ? { targetRole: event.targetRole } : {}),
      deliveryStatus: event.deliveryStatus,
      toolName: event.toolName,
      ...(event.toolCallId ? { toolCallId: event.toolCallId } : {}),
      ...(safeDirectKind ? { directKind: safeDirectKind } : {}),
      ...(safeReplyTo ? { replyTo: safeReplyTo } : {}),
      ...(nextAttachments?.length ? { attachments: nextAttachments } : {}),
      ...(event.quote ? { quote: event.quote } : {}),
      ...(event.chain ? { chain: event.chain } : {}),
      ...(event.messageId ? { messageId: event.messageId } : {}),
      ...(event.at !== undefined ? { at: event.at } : {}),
      ...(event.timestamp !== undefined ? { timestamp: event.timestamp } : {}),
    }
  }
  if (event.type === 'outgoing_cli_agent_message') {
    const safeCliAgentName = sanitizeCliAgentContextLabelForWeb(event.cliAgentName)
    const safeHarnessName = sanitizeCliAgentContextLabelForWeb(event.harnessName)
    const safeTemplateName = sanitizeCliAgentContextLabelForWeb(event.templateName)
    const safeBranch = sanitizeCliAgentContextLabelForWeb(event.branch)
    const safeRepoLabel = sanitizeCliAgentContextLabelForWeb(event.repoLabel, { pathBasename: true })
    const safeWorktreeLabel = sanitizeCliAgentContextLabelForWeb(event.worktreeLabel, { pathBasename: true })
    return {
      type: 'outgoing_cli_agent_message',
      text: event.text,
      cliAgentId: event.cliAgentId,
      ...(safeCliAgentName ? { cliAgentName: safeCliAgentName } : {}),
      ...(event.harnessId ? { harnessId: event.harnessId } : {}),
      ...(safeHarnessName ? { harnessName: safeHarnessName } : {}),
      ...(safeTemplateName ? { templateName: safeTemplateName } : {}),
      ...(safeBranch ? { branch: safeBranch } : {}),
      ...(safeRepoLabel ? { repoLabel: safeRepoLabel } : {}),
      ...(safeWorktreeLabel ? { worktreeLabel: safeWorktreeLabel } : {}),
      deliveryKind: event.deliveryKind,
      toolName: event.toolName,
      ...(event.toolCallId ? { toolCallId: event.toolCallId } : {}),
      ...(event.messageId ? { messageId: event.messageId } : {}),
      ...(event.at !== undefined ? { at: event.at } : {}),
      ...(event.timestamp !== undefined ? { timestamp: event.timestamp } : {}),
    }
  }
  if (event.type === 'tool_start' && event.rawArgs !== undefined) {
    const { rawArgs, ...rest } = event
    const totalChars = event.rawArgsTotalChars ?? rawArgs.length
    return {
      ...rest,
      hasRawArgs: true,
      rawArgsTotalChars: totalChars,
      ...(event.messageId ? { inputTruncated: true, inputTotalChars: totalChars } : {}),
    }
  }
  return event
}

// Match common absolute POSIX paths (/Users/..., /home/..., /var/..., /tmp/..., /private/..., /opt/..., /etc/...)
// and Windows drive/UNC paths (C:\..., \\server\share\...).
const LOCAL_PATH_PATTERN =
  /(?:[A-Za-z]:\\[^\s"'<>|]+|\\\\[^\s"'<>|]+\\[^\s"'<>|]+|(?<![A-Za-z0-9_.:])\/(?:Users|home|var|tmp|private|opt|etc|Volumes|Library|Applications|root|srv|mnt)\/[^\s"'<>|),;]+)/g

const ABSOLUTE_LOCAL_PATH_PREFIX_RE = /^(?:\/|~\/|[A-Za-z]:[\\/]|\\\\)/

/** Remove absolute local filesystem paths from a human-readable string. */
export function stripLocalPathsFromText(text: string): string {
  return text.replace(LOCAL_PATH_PATTERN, '[local path]')
}

function sanitizeCliAgentContextLabelForWeb(
  value: string | undefined,
  options?: { pathBasename?: boolean },
): string | undefined {
  if (typeof value !== 'string') return undefined
  let trimmed = value.trim()
  if (!trimmed) return undefined
  if (options?.pathBasename && ABSOLUTE_LOCAL_PATH_PREFIX_RE.test(trimmed)) {
    const segments = trimmed.split(/[\\/]+/).filter(Boolean)
    trimmed = segments.at(-1) ?? ''
    if (!trimmed) return undefined
  }
  const stripped = stripLocalPathsFromText(trimmed).trim()
  return stripped || undefined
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

/** Recursively strip local filesystem paths from strings inside arbitrary JSON-like values. */
export function sanitizeUnknownForWeb(value: unknown, maxDepth = 6): unknown {
  if (value === null || value === undefined) return value
  if (typeof value === 'string') return stripLocalPathsFromText(value)
  if (typeof value !== 'object') return value
  if (maxDepth <= 0) return '[truncated]'
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeUnknownForWeb(item, maxDepth - 1))
  }
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'repoPath' || key === 'homeDir' || key === 'storedPath' || key === 'originalPath' || key === 'cwd') {
      continue
    }
    out[key] = sanitizeUnknownForWeb(entry, maxDepth - 1)
  }
  return out
}

function summarizeOutputPreview(output: unknown): { hasOutput: boolean; outputPreview: string | null } {
  if (output === null || output === undefined) return { hasOutput: false, outputPreview: null }
  try {
    const safe = sanitizeUnknownForWeb(output)
    const serialized = typeof safe === 'string' ? safe : JSON.stringify(safe)
    const stripped = stripLocalPathsFromText(serialized)
    return {
      hasOutput: true,
      outputPreview: stripped.length > 240 ? `${stripped.slice(0, 239)}…` : stripped,
    }
  } catch {
    return { hasOutput: true, outputPreview: null }
  }
}

/** Project a bot-owned `WorkflowRecord` into a read-only Remote Web summary DTO. */
export function sanitizeWorkflowSummaryForWeb(
  wf: WorkflowRecord,
  lastRun: WorkflowRunRecord | null,
  actionsCount: number,
): RemoteWebWorkflowSummary {
  return {
    id: wf.id,
    name: wf.name,
    description: stripLocalPathsFromText(wf.description),
    enabled: wf.enabled,
    authorKind: wf.authorKind,
    authorBotId: wf.authorBotId,
    ownerBotId: wf.ownerBotId ?? '',
    ownerBotName: wf.ownerBotName,
    runAsBotId: wf.runAsBotId,
    currentRevision: wf.currentRevision,
    permissions: [...wf.permissions],
    createdAt: wf.createdAt,
    updatedAt: wf.updatedAt,
    lastRun: lastRun
      ? {
          id: lastRun.id,
          status: lastRun.status,
          revision: lastRun.revision,
          createdAt: lastRun.createdAt,
          startedAt: lastRun.startedAt,
          finishedAt: lastRun.finishedAt,
          error: lastRun.error ? stripLocalPathsFromText(lastRun.error) : null,
        }
      : null,
    actionsCount,
  }
}

/** Project a `WorkflowActionRecord` into a read-only Remote Web action summary DTO. */
export function sanitizeWorkflowActionForWeb(action: WorkflowActionRecord): RemoteWebWorkflowActionSummary {
  return {
    id: action.id,
    name: action.name,
    description: stripLocalPathsFromText(action.description),
    icon: action.icon,
    placement: action.placement,
    workflowId: action.workflowId,
    enabled: action.enabled,
    order: action.order,
    authorKind: action.authorKind,
  }
}

/** Project a `WorkflowRunRecord` into a sanitized Remote Web run summary DTO. */
export function sanitizeWorkflowRunSummaryForWeb(run: WorkflowRunRecord): RemoteWebWorkflowRunSummary {
  const { hasOutput, outputPreview } = summarizeOutputPreview(run.output)
  return {
    id: run.id,
    workflowId: run.workflowId,
    ...(run.workflowName !== undefined ? { workflowName: run.workflowName } : {}),
    revision: run.revision,
    status: run.status,
    trigger: run.trigger,
    createdAt: run.createdAt,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    updatedAt: run.updatedAt,
    error: run.error ? stripLocalPathsFromText(run.error) : null,
    hasOutput,
    outputPreview,
  }
}

/** Project a `WorkflowStepRecord` into a sanitized Remote Web step summary DTO. */
export function sanitizeWorkflowStepForWeb(step: WorkflowStepRecord): RemoteWebWorkflowStepSummary {
  return {
    runId: step.runId,
    seq: step.seq,
    name: step.name,
    kind: step.kind,
    status: step.status,
    toolName: step.toolName,
    argsSummary: step.argsSummary ? stripLocalPathsFromText(step.argsSummary) : null,
    result: sanitizeUnknownForWeb(step.result),
    error: step.error ? stripLocalPathsFromText(step.error) : null,
    attempts: step.attempts,
    startedAt: step.startedAt,
    finishedAt: step.finishedAt,
  }
}

/** Project a bot-owned workflow + linked actions + recent runs into a read-only Remote Web detail DTO. */
export function sanitizeWorkflowDetailForWeb(
  wf: WorkflowRecord,
  actions: readonly WorkflowActionRecord[],
  runs: readonly WorkflowRunRecord[],
): RemoteWebWorkflowDetailResponse {
  const lastRun = runs[0] ?? null
  return {
    workflow: {
      ...sanitizeWorkflowSummaryForWeb(wf, lastRun, actions.length),
      code: wf.code,
    },
    actions: actions.map(sanitizeWorkflowActionForWeb),
    runs: runs.map(sanitizeWorkflowRunSummaryForWeb),
  }
}

/** Project a single run + steps into a sanitized Remote Web run detail DTO. */
export function sanitizeWorkflowRunDetailForWeb(
  run: WorkflowRunRecord,
  steps: readonly WorkflowStepRecord[],
): RemoteWebWorkflowRunDetailResponse {
  return {
    run: {
      ...sanitizeWorkflowRunSummaryForWeb(run),
      input: sanitizeUnknownForWeb(run.input),
      output: sanitizeUnknownForWeb(run.output),
      waitState: run.waitState ? (sanitizeUnknownForWeb(run.waitState) as WorkflowWaitState) : null,
    },
    steps: steps.map(sanitizeWorkflowStepForWeb),
  }
}

// eslint-disable-next-line no-control-regex
const PUSH_CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+={0,2}$/

/** Validate and normalize a user-editable push notification device name. */
export function validatePushDeviceName(
  raw: unknown,
): { ok: true; name: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Device name must be a string.' }
  }
  if (PUSH_CONTROL_CHARS.test(raw)) {
    return { ok: false, error: 'Device name cannot contain control characters.' }
  }
  const normalized = raw.replace(/\s+/g, ' ').trim()
  if (!normalized) {
    return { ok: false, error: 'Enter a name for this device.' }
  }
  if (normalized.length > PUSH_DEVICE_NAME_MAX_CHARS) {
    return {
      ok: false,
      error: `Device name must be at most ${PUSH_DEVICE_NAME_MAX_CHARS} characters.`,
    }
  }
  return { ok: true, name: normalized }
}

/** Extract non-sensitive browser/OS/platform labels from a User-Agent string. */
export function parseUserAgentSummary(
  ua: string | undefined,
  explicitPlatform?: string | null,
): { browser: string | null; os: string | null; platform: string | null } {
  const cleanUa = typeof ua === 'string' ? ua.trim().slice(0, PUSH_UA_MAX_CHARS) : ''
  let browser: string | null = null
  if (/Edg(?:A|iOS)?\//i.test(cleanUa)) browser = 'Edge'
  else if (/Firefox\/|FxiOS\//i.test(cleanUa)) browser = 'Firefox'
  else if (/OPR\/|Opera/i.test(cleanUa)) browser = 'Opera'
  else if (/CriOS\/|Chrome\//i.test(cleanUa)) browser = 'Chrome'
  else if (/Safari\//i.test(cleanUa)) browser = 'Safari'

  let os: string | null = null
  if (/iPhone/i.test(cleanUa)) os = 'iPhone'
  else if (/iPad/i.test(cleanUa)) os = 'iPad'
  else if (/iPod/i.test(cleanUa)) os = 'iPod'
  else if (/Android/i.test(cleanUa)) os = 'Android'
  else if (/Mac OS X|Macintosh/i.test(cleanUa)) os = 'macOS'
  else if (/Windows/i.test(cleanUa)) os = 'Windows'
  else if (/CrOS/i.test(cleanUa)) os = 'ChromeOS'
  else if (/Linux/i.test(cleanUa)) os = 'Linux'

  const cleanPlatform =
    typeof explicitPlatform === 'string' && !PUSH_CONTROL_CHARS.test(explicitPlatform)
      ? explicitPlatform.replace(/\s+/g, ' ').trim().slice(0, PUSH_PLATFORM_MAX_CHARS) || null
      : null

  return {
    browser,
    os,
    platform: cleanPlatform ?? os,
  }
}

/** Generate a readable default device name from browser, OS, and standalone PWA state. */
export function defaultPushDeviceName(info: {
  browser?: string | null
  os?: string | null
  standalone?: boolean
}): string {
  const browser = info.browser?.trim() || ''
  const os = info.os?.trim() || ''
  const base =
    browser && os ? `${browser} on ${os}` : os || browser || 'Browser device'
  const suffix = info.standalone ? ' (App)' : ''
  const combined = `${base}${suffix}`
  return combined.length > PUSH_DEVICE_NAME_MAX_CHARS
    ? combined.slice(0, PUSH_DEVICE_NAME_MAX_CHARS).trim()
    : combined
}

/** Validate a Web Push subscription object received from a browser client. */
export function validatePushSubscriptionInput(
  raw: unknown,
  options?: { allowLoopbackHttp?: boolean },
): { ok: true; subscription: RemoteWebPushSubscriptionInput } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Push subscription object is required.' }
  }
  const obj = raw as Record<string, unknown>
  const endpoint = typeof obj.endpoint === 'string' ? obj.endpoint.trim() : ''
  if (!endpoint || endpoint.length > PUSH_ENDPOINT_MAX_CHARS) {
    return { ok: false, error: 'Invalid push subscription endpoint.' }
  }
  let parsedUrl: URL
  try {
    parsedUrl = new URL(endpoint)
  } catch {
    return { ok: false, error: 'Invalid push subscription endpoint URL.' }
  }
  if (parsedUrl.username || parsedUrl.password) {
    return { ok: false, error: 'Push subscription endpoint must not contain credentials.' }
  }
  const isLoopbackHttp =
    parsedUrl.protocol === 'http:' &&
    (parsedUrl.hostname === '127.0.0.1' || parsedUrl.hostname === 'localhost' || parsedUrl.hostname === '::1')
  if (parsedUrl.protocol !== 'https:' && !(options?.allowLoopbackHttp && isLoopbackHttp)) {
    return { ok: false, error: 'Push subscription endpoint must use HTTPS.' }
  }

  const keys = obj.keys
  if (!keys || typeof keys !== 'object' || Array.isArray(keys)) {
    return { ok: false, error: 'Push subscription keys (p256dh and auth) are required.' }
  }
  const keysObj = keys as Record<string, unknown>
  const p256dh = typeof keysObj.p256dh === 'string' ? keysObj.p256dh.trim() : ''
  const auth = typeof keysObj.auth === 'string' ? keysObj.auth.trim() : ''
  if (
    !p256dh ||
    p256dh.length < 32 ||
    p256dh.length > PUSH_KEY_MAX_CHARS ||
    !BASE64URL_PATTERN.test(p256dh)
  ) {
    return { ok: false, error: 'Invalid push subscription p256dh key.' }
  }
  if (
    !auth ||
    auth.length < 16 ||
    auth.length > PUSH_KEY_MAX_CHARS ||
    !BASE64URL_PATTERN.test(auth)
  ) {
    return { ok: false, error: 'Invalid push subscription auth key.' }
  }

  let expirationTime: number | null | undefined
  if (obj.expirationTime !== undefined && obj.expirationTime !== null) {
    if (typeof obj.expirationTime !== 'number' || !Number.isFinite(obj.expirationTime)) {
      return { ok: false, error: 'Invalid push subscription expirationTime.' }
    }
    expirationTime = obj.expirationTime
  } else if (obj.expirationTime === null) {
    expirationTime = null
  }

  return {
    ok: true,
    subscription: {
      endpoint: parsedUrl.toString(),
      keys: { p256dh, auth },
      ...(expirationTime !== undefined ? { expirationTime } : {}),
    },
  }
}

/** Redact sensitive token/path material from a Web Push endpoint URL for safe logging. */
export function redactPushEndpoint(endpoint: string): string {
  try {
    const parsed = new URL(endpoint)
    return `${parsed.origin}/[redacted-push-endpoint]`
  } catch {
    return '[redacted-push-endpoint]'
  }
}

const RESERVED_VAPID_TLDS = new Set(['local', 'localhost', 'localdomain', 'internal', 'invalid'])
const IPV4_PATTERN = /^\d{1,3}(?:\.\d{1,3}){3}$/
const DNS_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i
const DNS_TLD_PATTERN = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/i
const MAILTO_LOCAL_PART_PATTERN = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+$/

function isPublicVapidDomain(hostname: string): boolean {
  const clean = hostname.toLowerCase().replace(/\.$/, '')
  if (!clean || clean.length > 253) return false
  // Reject IPv6 literals, IPv4 addresses, and bare/single-label hostnames (e.g. localhost).
  if (clean.includes(':') || clean.startsWith('[') || IPV4_PATTERN.test(clean)) return false
  const labels = clean.split('.')
  if (labels.length < 2) return false
  const tld = labels[labels.length - 1]!
  if (RESERVED_VAPID_TLDS.has(tld) || !DNS_TLD_PATTERN.test(tld)) return false
  return labels.every((label) => DNS_LABEL_PATTERN.test(label))
}

/**
 * Validate an RFC 8292 VAPID `sub` contact URI (`mailto:` or `https:`).
 * Rejects non-public/placeholder domains (such as `.local`, `localhost`, and IP literals)
 * that strict push services like Apple Web Push reject with HTTP 403 `BadJwtToken`.
 */
export function validateVapidSubject(
  raw: unknown,
): { ok: true; subject: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'VAPID contact subject must be a mailto: or https: URI.' }
  }
  const trimmed = raw.trim()
  if (!trimmed) {
    return { ok: false, error: 'VAPID contact subject cannot be empty.' }
  }
  if (trimmed.length > VAPID_SUBJECT_MAX_CHARS) {
    return {
      ok: false,
      error: `VAPID contact subject must be at most ${VAPID_SUBJECT_MAX_CHARS} characters.`,
    }
  }
  if (PUSH_CONTROL_CHARS.test(trimmed) || /\s/.test(trimmed)) {
    return { ok: false, error: 'VAPID contact subject must not contain whitespace or control characters.' }
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, error: 'Enter a valid mailto: or https: URI (for example, mailto:you@example.com or https://example.com).' }
  }

  if (parsed.protocol === 'https:') {
    if (parsed.username || parsed.password) {
      return { ok: false, error: 'VAPID https: contact URI must not contain credentials.' }
    }
    if (!isPublicVapidDomain(parsed.hostname)) {
      return {
        ok: false,
        error: 'VAPID contact URI must use a public domain (not .local, localhost, or an IP address).',
      }
    }
    return { ok: true, subject: trimmed.replace(/^https:/i, 'https:') }
  }

  if (parsed.protocol === 'mailto:') {
    if (parsed.search || parsed.hash) {
      return { ok: false, error: 'VAPID mailto: contact URI must be a plain email address without query parameters.' }
    }
    const addr = parsed.pathname
    const atIndex = addr.indexOf('@')
    if (atIndex <= 0 || atIndex !== addr.lastIndexOf('@')) {
      return { ok: false, error: 'Enter a valid mailto: email address (for example, mailto:you@example.com).' }
    }
    const localPart = addr.slice(0, atIndex)
    const domainPart = addr.slice(atIndex + 1)
    if (
      localPart.length > 64 ||
      localPart.startsWith('.') ||
      localPart.endsWith('.') ||
      localPart.includes('..') ||
      !MAILTO_LOCAL_PART_PATTERN.test(localPart)
    ) {
      return { ok: false, error: 'Enter a valid mailto: email address (for example, mailto:you@example.com).' }
    }
    if (!isPublicVapidDomain(domainPart)) {
      return {
        ok: false,
        error: 'VAPID mailto: address must use a public domain (not .local, localhost, or an IP address).',
      }
    }
    return { ok: true, subject: `mailto:${localPart}@${domainPart.toLowerCase()}` }
  }

  return { ok: false, error: 'VAPID contact subject must start with mailto: or https:.' }
}

/** Validate an optional user-configured VAPID subject input; blank/empty is allowed (reverts to default). */
export function vapidSubjectError(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'string' && value.trim() === '') return undefined
  const check = validateVapidSubject(value)
  return check.ok ? undefined : check.error
}
