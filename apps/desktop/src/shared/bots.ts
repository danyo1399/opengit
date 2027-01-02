/**
 * Persistent, profile-scoped AI bots: shared types, `AGENTS.md` generation
 * and parsing helpers, per-turn instruction rendering, and message quoting helpers.
 */
import { parse as parseYaml } from 'yaml'
import type {
  AgentAttachment,
  AgentAttachmentKind,
  AgentChatEvent,
  AgentModelInfo,
  AgentQueuedMessage,
  AgentTranscript,
  AgentTranscriptItem,
  BotNotificationMeta,
  DirectBotMessageKind,
  DirectBotMessageReplyTo,
  MessageChainMeta,
  MessageOrigin,
  MessageQuote,
  OutgoingBotMessageDeliveryStatus,
  OutgoingBotMessageTargetRole,
  OutgoingBotMessageToolName,
} from './agentChat'
import type { AiModelRef, AiReasoningEffort, UserContextSettings } from './types'
import type { AgentVersionStatus } from './antigravityVersion'
import type { BotRoutine } from './routines'
import { normalizeUserContextSettings, sanitizeUserContextNameForPrompt } from './userContext'
import { MESSAGE_COLLAPSE_MAX_LINES } from './messageCollapse'
import { recordTranscriptItemsChange } from './transcriptProjection'
import type { BotTeamSummary } from './botTeams'
import type { BotActiveTasksSummary } from './botTasks'
import type { BotAssignedCliAgentTemplateSummary } from './cliAgentTemplates'
import type {
  BotAssignedBotTemplateSummary,
  BotTemplateLocalSkill,
  BotTemplateProvenance,
  BotTemplateRoutine,
} from './botTemplates'

export * from './botCards'
export {
  activeTasksSummaryEqual,
  BOT_TASK_ACTIVE_STATUSES,
  BOT_TASK_KINDS,
  BOT_TASK_STATUSES,
  BOT_TASK_TERMINAL_STATUSES,
  BOT_WAIT_TASK_KINDS,
  BOT_WAIT_TASK_RETENTION_MAX_AGE_MS,
  BOT_WAIT_TASK_RETENTION_MAX_PER_BOT,
  botTaskKindLabel,
  botTaskStatusLabel,
  buildBotActiveTasksSummary,
  buildCancelTaskConfirmationCopy,
  DEFAULT_BOT_TASKS_LIMIT,
  EMPTY_BOT_ACTIVE_TASKS_SUMMARY,
  formatBotActiveTasksTooltip,
  formatBotTaskId,
  formatTaskDurationMs,
  isActiveBotTaskStatus,
  isBotTaskKind,
  isBotTaskStatus,
  isBotWaitTaskKind,
  isTerminalBotTaskStatus,
  MAX_BOT_TASKS_LIMIT,
  parseBotTaskId,
  sanitizeBotTaskDisplayText,
  sortBotTasks,
  type BotActiveTaskPreview,
  type BotActiveTasksSummary,
  type BotTaskCancelConfirmationCopy,
  type BotTaskCancelEffect,
  type BotTaskCancelErrorCode,
  type BotTaskCancelOutcome,
  type BotTaskCancelResult,
  type BotTaskKind,
  type BotTaskMetadata,
  type BotTaskRefs,
  type BotTasksChangedPayload,
  type BotTasksListOptions,
  type BotTasksListResult,
  type BotTaskSourcePrefix,
  type BotTaskStatus,
  type BotTaskActiveStatus,
  type BotTaskTerminalStatus,
  type BotTaskSummary,
  type BotTaskTarget,
  type BotTaskTargetKind,
  type BotWaitTaskKind,
  type BotWaitTaskRecord,
  type ParsedBotTaskId,
} from './botTasks'

export {
  computeBotHandleMetadata,
  deriveBotNameSlug,
  findTeamNameCollisions,
  formatBotHandle,
  formatBotHandleDisplay,
  formatBotNameHandle,
  isReservedTeamMemberSlug,
  listHandleScopeCandidates,
  listVisibleBotsForCaller,
  matchBotCandidatesByRef,
  normalizeDisplayNameKey,
  parseBotTargetInput,
  RESERVED_TEAM_MEMBER_SLUGS,
  resolveBotTarget,
  TeamNameConflictError,
  validateTeamMemberNameUniqueness,
  type BotHandleAliasKind,
  type BotHandleMetadata,
  type BotHandleMetadataScope,
  type BotHandleNode,
  type BotHandleScopeCandidates,
  type BotTargetCandidate,
  type BotTargetScope,
  type ParsedBotTargetInput,
  type ResolveBotTargetErrorCode,
  type ResolveBotTargetResult,
  type ResolveBotTargetVisibleHintKind,
  type TeamMemberNameValidationErrorCode,
  type TeamMemberNameValidationResult,
  type TeamNameCollisionIssue,
  type TeamNameCollisionKind,
  type TeamNameCollisionReport,
} from './botHandles'
import {
  deriveBotNameSlug,
  formatBotHandle,
  formatBotNameHandle,
  isReservedTeamMemberSlug,
} from './botHandles'

export {
  areBotsInSameTeam,
  BOT_TEAM_EVENT_DEFAULT_MAX_CHARS,
  BOT_TEAM_EVENT_MAX_CHARS,
  BOT_TEAM_EVENT_TYPES,
  BOT_TEAM_LIFECYCLE_EVENT_TYPES,
  BOT_TEAM_MESSAGE_EVENT_TYPES,
  BOT_TEAM_READ_BATCH_MAX_CHARS,
  BOT_TEAM_READ_DEFAULT_LIMIT,
  BOT_TEAM_READ_MAX_LIMIT,
  BOT_TEAM_REPLY_PREVIEW_MAX_CHARS,
  BOT_TEAM_SEARCH_DEFAULT_LIMIT,
  BOT_TEAM_SEARCH_MAX_LIMIT,
  BOT_TEAM_TOOL_NAMES,
  BOT_TEAM_UI_DEFAULT_LIMIT,
  BOT_TEAM_UI_MAX_LIMIT,
  canonicalizeBotToolName,
  clampTeamEventMaxChars,
  clampTeamReadLimit,
  clampTeamSearchLimit,
  clampTeamUiLimit,
  DEFAULT_BOT_TEAM_MAX_FANOUT,
  extractTeamEventSearchText,
  extractTeamMentionTokens,
  formatTeamEventForReadTool,
  formatTeamEventSummary,
  getLegacyAliasesForTeamTool,
  isLegacyChannelToolAlias,
  isTeamBroadcastAllToken,
  isValidBotTeamEventType,
  LEGACY_CHANNEL_TOOL_ALIASES,
  LEGACY_CHANNEL_WORKFLOW_TOOL_IDENTIFIERS,
  listTeamMembers,
  makeTeamReplyPreview,
  matchesTeamEventFilter,
  matchesTeamEventSearch,
  projectTeamMessageText,
  resolveBotTeamId,
  resolveExplicitTeamMention,
  resolveTeamCardCommentMentions,
  resolveTeamDisplayName,
  resolveTeamEventMentionsForDisplay,
  resolveTeamMemberAttribution,
  resolveTeamMemberSlug,
  resolveTeamMentionFromText,
  resolveTeamMessageMentions,
  resolveTeamMessageTarget,
  selectTeamRosterParticipants,
  splitMarkdownCodeSegments,
  TEAM_BROADCAST_ALL_TOKEN,
  validateRespondToTeamArgs,
  validateTeamPostArgs,
  type BotJoinedPayload,
  type BotLeftPayload,
  type BotRenamedPayload,
  type BotTeamAttachmentMeta,
  type BotTeamCursor,
  type BotTeamDetail,
  type BotTeamEvent,
  type BotTeamEventFilter,
  type BotTeamEventPayload,
  type BotTeamEventType,
  type BotTeamLiveEventPayload,
  type BotTeamMemberRef,
  type BotTeamMention,
  type BotTeamParticipant,
  type BotTeamPayloadMap,
  type BotTeamQueryOptions,
  type BotTeamReadBatch,
  type BotTeamSummary,
  type BotTeamToolName,
  type BotTurnSettledPayload,
  type FormattedTeamEventForTool,
  type MarkdownTextSegment,
  type MentionCandidate,
  type ProjectedTeamMemberIdentity,
  type ResolveTeamCardCommentMentionsErrorCode,
  type ResolveTeamCardCommentMentionsResult,
  type ResolveTeamMentionResult,
  type ResolveTeamMentionsErrorCode,
  type ResolveTeamMentionsResult,
  type TeamCreatedPayload,
  type TeamMessagePostedPayload,
  type TeamRosterParticipantsResult,
  type TeamTurnResponseOutcome,
  type ValidatedRespondToTeamArgs,
  type ValidatedTeamPostArgs,
} from './botTeams'

export {
  BOT_INBOX_PAYLOAD_VERSION,
  BOT_INBOX_QUEUE_NAME,
  botInboxPartitionKey,
  formatQueuedOriginLabel,
  inboxPromptKindFromOrigin,
  isBotInboxItem,
  normalizeBotInboxItem,
  parseBotInboxPartitionKey,
  type BotInboxAttachmentRef,
  type BotInboxBackgroundWakeItem,
  type BotInboxItem,
  type BotInboxPromptKind,
  type BotInboxRoutineMeta,
  type BotInboxTeamSettleItem,
} from './botInbox'

export {
  EXTERNAL_FILE_HANDLE_PREFIX,
  EXTERNAL_SKILL_DESCRIPTION_MAX_CHARS,
  EXTERNAL_SKILL_IGNORED_DIR_NAMES,
  EXTERNAL_SKILL_MAX_BUNDLES_PER_SOURCE,
  EXTERNAL_SKILL_MAX_DEPTH,
  EXTERNAL_SKILL_MAX_FILES,
  EXTERNAL_SKILL_MAX_INLINE_TEXT_BYTES,
  EXTERNAL_SKILL_MAX_SCAN_DEPTH,
  EXTERNAL_SKILL_MAX_SKILL_MD_BYTES,
  EXTERNAL_SKILL_MAX_STAGE_TOTAL_BYTES,
  EXTERNAL_SKILL_TRUST_WARNING,
  LIBRARY_ATTACHMENT_HANDLE_PREFIX,
  SKILL_HANDLE_PREFIX_EXTERNAL,
  SKILL_HANDLE_PREFIX_LIBRARY,
  SKILL_HANDLE_PREFIX_LOCAL,
  evaluateEffectiveSkillInclusion,
  formatExternalFileHandle,
  formatLibraryAttachmentHandle,
  BOT_SKILL_AMENDMENT_CONTENT_MAX_CHARS,
  BOT_SKILL_AMENDMENT_SUMMARY_MAX_CHARS,
  formatSkillHandle,
  isValidBotSkillInclusionMode,
  isValidSharedSkillSourceKind,
  isValidSkillSourceKind,
  libraryAttachmentMediaUrl,
  libraryAttachmentThumbnailUrl,
  normalizeExternalRelativePath,
  parseExternalFileHandle,
  parseLibraryAttachmentHandle,
  parseSkillHandle,
  validateBotSkillAmendmentContent,
  validateBotSkillAmendmentSummary,
  validateExternalSkillDescription,
  validateExternalSkillName,
  type BotSkillInclusionAmendment,
  type BotSkillInclusionItem,
  type BotSkillInclusionMode,
  type CopyBotSkillToLibraryResult,
  type DefaultExternalSourceHint,
  type DeleteLibrarySkillResult,
  type DuplicateLibrarySkillToBotResult,
  type ExternalSkillDetail,
  type ExternalSkillFileEntry,
  type ExternalSkillRuntimeKind,
  type ExternalSkillSourceRecord,
  type ExternalSkillSourceRescanResult,
  type ExternalSkillStatus,
  type ExternalSkillSummary,
  type LibrarySkillDeleteImpact,
  type ProfileSkillAmendmentDetail,
  type ProfileSkillAttachmentRecord,
  type ProfileSkillBotRef,
  type ProfileSkillDetail,
  type ProfileSkillSummary,
  type RemoveBotSkillAmendmentResult,
  type SaveLibrarySkillInput,
  type SaveLibrarySkillResult,
  type SetSkillIncludeAllResult,
  type SharedSkillSourceKind,
  type SkillConflictInfo,
  type SkillLibraryChangedEvent,
  type SkillLibraryDetailResult,
  type SkillLibraryListOptions,
  type SkillLibraryListResult,
  type SkillSourceKind,
} from './skillLibrary'

export type {
  AgentAttachmentKind,
  BotNotificationMeta,
  DirectBotMessageKind,
  DirectBotMessageReplyTo,
  MessageChainMeta,
  MessageOrigin,
  MessageQuote,
  OutgoingBotMessageDeliveryStatus,
  OutgoingBotMessageTargetRole,
  OutgoingBotMessageToolName,
}

export type BotAttachmentKind = AgentAttachmentKind

export type BotAttachmentExtractionStatus =
  | 'pending'
  | 'extracting'
  | 'done'
  | 'failed'
  | 'skipped'
  | 'unavailable'

export type BotMessageRole = 'user' | 'assistant' | 'system'
export type BotMessageKind = 'text' | 'thinking' | 'tool' | 'approval' | 'notice' | 'notification'
export type BotMessageSearchKind = Exclude<BotMessageKind, 'thinking'>

/** Supported implementation backends for a bot or sub-bot. */
export const BOT_BACKEND_KINDS = ['pi', 'cli-agent'] as const
export type BotBackendKind = (typeof BOT_BACKEND_KINDS)[number]

/** Supported CLI agent harness IDs for CLI-agent-backed bots in v1. */
export const SUPPORTED_CLI_BOT_HARNESSES = ['antigravity'] as const
export type BotCliHarnessId = (typeof SUPPORTED_CLI_BOT_HARNESSES)[number]

/** Workspace plugin directory name staged inside `<botHome>/.agents/plugins/`. */
export const OPENGIT_CLI_BOT_PLUGIN_NAME = 'opengit-bot'
/** MCP server key inside `<botHome>/.agents/plugins/opengit-bot/mcp_config.json`. */
export const OPENGIT_CLI_BOT_MCP_SERVER_KEY = 'tools'
/** Antigravity's namespaced MCP server name for plugin `opengit-bot` + server `tools`. */
export const OPENGIT_ANTIGRAVITY_MCP_SERVER_NAME =
  `${OPENGIT_CLI_BOT_PLUGIN_NAME}_${OPENGIT_CLI_BOT_MCP_SERVER_KEY}` as const

/** Supported Antigravity CLI `--effort` values. */
export const ANTIGRAVITY_CLI_REASONING_EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export type AntigravityCliReasoningEffort = (typeof ANTIGRAVITY_CLI_REASONING_EFFORTS)[number]

export const ANTIGRAVITY_CLI_REASONING_EFFORT_LABELS: Readonly<Record<AntigravityCliReasoningEffort, string>> = {
  none: 'None',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
}

/** Normalized lifecycle status for a CLI-backed bot session. */
export type CliBotSessionStatus = 'starting' | 'working' | 'idle' | 'compacting' | 'manual' | 'ended' | 'error'

/** Control mode for an attached CLI bot diagnostic terminal view. */
export type CliBotTerminalControlMode = 'readonly' | 'interactive'

/** Snapshot returned when attaching to a CLI-backed bot's hidden interactive terminal. */
export interface CliBotTerminalSnapshot {
  botId: string
  attachmentId: string
  attached: boolean
  live: boolean
  status: CliBotSessionStatus
  manualControlActive: boolean
  logFilePath: string
  conversationId: string | null
  pid: number | null
  scrollback: string
  scrollbackSeq: number
  cols: number
  rows: number
}

/** Live state event pushed to attached CLI bot terminal viewers. */
export interface CliBotTerminalStateEvent {
  botId: string
  live: boolean
  status: CliBotSessionStatus
  manualControlActive: boolean
  conversationId: string | null
  logFilePath: string
  pid: number | null
  exitCode?: number | null
}

/** Result returned when clearing a bot's conversation and model context via **New conversation**. */
export interface BotNewConversationResult {
  botId: string
  clearedAt: number
  deletedMessages: number
  deletedPins: number
  deletedAttachments: number
  purgedQueued: number
  previousPiSessionFile: string | null
  previousCliSessionId: string | null
}

/** Live broadcast event emitted when a bot's conversation has been permanently cleared via **New conversation**. */
export interface BotConversationClearedEvent {
  botId: string
  clearedAt: number
  deletedMessages: number
  deletedPins: number
  deletedAttachments: number
  purgedQueued: number
}

/** Structured confirmation copy for the destructive **New conversation** dialog (Desktop + Remote Web parity). */
export interface BotNewConversationConfirmationCopy {
  title: string
  lead: string
  deletedItems: string[]
  preservedSummary: string
  queuedWarning: string | null
  confirmLabel: string
}

/** Build consistent confirmation dialog copy for **New conversation** across Desktop and Remote Web (FR-1, FR-2). */
export function buildNewConversationConfirmationCopy(bot: {
  name: string
  backend?: BotBackendKind
  cliHarnessId?: BotCliHarnessId | null
  queuedCount?: number
}): BotNewConversationConfirmationCopy {
  const isCli = bot.backend === 'cli-agent'
  const queuedCount = Math.max(0, Math.floor(bot.queuedCount ?? 0))
  const modelContextItem = isCli
    ? `Model conversation context (${cliBotHarnessDisplayName(bot.cliHarnessId)} conversation ID — the next turn starts a fresh conversation)`
    : 'Model conversation context (Pi session file chat-history.jsonl)'

  return {
    title: `Start a new conversation with "${bot.name}"?`,
    lead: 'This permanently clears this bot’s chat history and model context. This action cannot be undone.',
    deletedItems: [
      'All chat messages, transcript history, and search history for this bot',
      'All pinned messages',
      'Message-owned attachments and their stored files and thumbnails',
      'Pending queued inbox prompts',
      modelContextItem,
    ],
    preservedSummary:
      'Preserved: bot identity and configuration, AGENTS.md, rules and skills, skill-owned and unattached attachments, routines, workflows, settings, teams and team activity, and analytics/metrics.',
    queuedWarning:
      queuedCount > 0
        ? `This bot currently has ${queuedCount} pending queued ${queuedCount === 1 ? 'prompt' : 'prompts'} that will be permanently discarded.`
        : null,
    confirmLabel: 'New conversation',
  }
}

/** Legacy notice prefix retained for backward-compatible history checks over pre-existing CLI reset notices. */
export const CLI_BOT_CONVERSATION_RESET_NOTICE_PREFIX = 'Started a new conversation.'

/** Metadata about an available CLI harness for CLI-backed bots. */
export interface BotCliHarnessInfo {
  id: BotCliHarnessId
  name: string
  command: string
  available: boolean
  reason?: string | null
  /** Detected CLI version when probed, or `null` when unavailable/unparseable. */
  version?: string | null
  /** Compatibility status against OpenGit's tested version policy. */
  versionStatus?: AgentVersionStatus
  /** Compatibility warning message when outside the tested range or blocked. */
  versionWarning?: string | null
  modelPlaceholder: string
  reasoningEfforts: readonly string[]
}

/** Bounded, secret-redacted launch configuration snapshot persisted for a CLI-backed bot session. */
export interface CliBotLaunchConfigSnapshot {
  harnessId: BotCliHarnessId
  command: string
  args: string[]
  commandLine: string
  effectiveModel: string | null
  effectiveReasoningEffort: string | null
  resumed: boolean
  conversationId: string | null
  /** Detected CLI version captured at launch time (if known). */
  cliVersion?: string | null
  /** Compatibility status captured at launch time (if known). */
  cliVersionStatus?: AgentVersionStatus
  /** Per-bot diagnostic log file path configured via `--log-file` (omitted in Remote Web). */
  logFilePath?: string | null
  /** Launch mode (`'interactive'` persistent PTY session). */
  mode?: 'interactive' | 'print'
  launchedAt: number
}

const VALID_BOT_BACKEND_SET: ReadonlySet<string> = new Set(BOT_BACKEND_KINDS)
const SUPPORTED_CLI_HARNESS_SET: ReadonlySet<string> = new Set(SUPPORTED_CLI_BOT_HARNESSES)
const ANTIGRAVITY_EFFORT_SET: ReadonlySet<string> = new Set(ANTIGRAVITY_CLI_REASONING_EFFORTS)
// eslint-disable-next-line no-control-regex
const CLI_FIELD_CONTROL_RE = /[\u0000-\u001F\u007F-\u009F]/

export function isValidBotBackend(value: unknown): value is BotBackendKind {
  return typeof value === 'string' && VALID_BOT_BACKEND_SET.has(value)
}

export function isSupportedCliBotHarness(value: unknown): value is BotCliHarnessId {
  return typeof value === 'string' && SUPPORTED_CLI_HARNESS_SET.has(value)
}

export function cliBotHarnessDisplayName(harnessId: string | null | undefined): string {
  if (harnessId === 'antigravity') return 'Antigravity CLI'
  return harnessId?.trim() || 'CLI agent'
}

export function validateCliBotModel(raw: unknown): { ok: true; value: string | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, value: null }
  if (typeof raw !== 'string') {
    return { ok: false, error: 'CLI model must be a string (or omitted for the harness default).' }
  }
  if (CLI_FIELD_CONTROL_RE.test(raw)) {
    return { ok: false, error: 'CLI model cannot contain control characters or line breaks.' }
  }
  const trimmed = raw.trim()
  if (!trimmed) return { ok: true, value: null }
  if (trimmed.length > 200) {
    return { ok: false, error: 'CLI model must be 200 characters or fewer.' }
  }
  return { ok: true, value: trimmed }
}

export function validateCliBotReasoningEffort(
  raw: unknown,
  harnessId: BotCliHarnessId = 'antigravity',
): { ok: true; value: string | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, value: null }
  if (typeof raw !== 'string') {
    return { ok: false, error: 'CLI reasoning effort must be a string (or omitted).' }
  }
  if (CLI_FIELD_CONTROL_RE.test(raw)) {
    return { ok: false, error: 'CLI reasoning effort cannot contain control characters.' }
  }
  const trimmed = raw.trim().toLowerCase()
  if (!trimmed) return { ok: true, value: null }
  if (harnessId === 'antigravity') {
    if (!ANTIGRAVITY_EFFORT_SET.has(trimmed)) {
      return {
        ok: false,
        error: `Unsupported Antigravity reasoning effort "${raw.trim()}". Allowed values: ${ANTIGRAVITY_CLI_REASONING_EFFORTS.join(', ')}.`,
      }
    }
    return { ok: true, value: trimmed }
  }
  return { ok: false, error: `Unsupported CLI agent harness "${harnessId}".` }
}

export function validateBotBackendCreateConfig(input: {
  backend?: unknown
  harnessId?: unknown
  cliModel?: unknown
  cliReasoningEffort?: unknown
  model?: unknown
  reasoningEffort?: unknown
}):
  | {
      ok: true
      backend: BotBackendKind
      cliHarnessId: BotCliHarnessId | null
      cliModel: string | null
      cliReasoningEffort: string | null
    }
  | { ok: false; error: string } {
  const rawBackend = input.backend === undefined || input.backend === null || input.backend === '' ? 'pi' : input.backend
  if (!isValidBotBackend(rawBackend)) {
    return {
      ok: false,
      error: `Unsupported bot backend "${String(rawBackend)}". Allowed values: ${BOT_BACKEND_KINDS.join(', ')}.`,
    }
  }
  if (rawBackend === 'pi') {
    if (input.harnessId !== undefined && input.harnessId !== null && input.harnessId !== '') {
      return { ok: false, error: 'harnessId is only supported when backend is "cli-agent".' }
    }
    if (input.cliModel !== undefined && input.cliModel !== null && input.cliModel !== '') {
      return { ok: false, error: 'cliModel is only supported when backend is "cli-agent".' }
    }
    if (input.cliReasoningEffort !== undefined && input.cliReasoningEffort !== null && input.cliReasoningEffort !== '') {
      return { ok: false, error: 'cliReasoningEffort is only supported when backend is "cli-agent".' }
    }
    return {
      ok: true,
      backend: 'pi',
      cliHarnessId: null,
      cliModel: null,
      cliReasoningEffort: null,
    }
  }

  if (input.model !== undefined && input.model !== null) {
    return {
      ok: false,
      error: 'Pi model selection ("model") is not supported for CLI-backed bots; use "cliModel" instead.',
    }
  }
  if (input.reasoningEffort !== undefined && input.reasoningEffort !== null && input.reasoningEffort !== '') {
    return {
      ok: false,
      error:
        'Pi reasoning effort ("reasoningEffort") is not supported for CLI-backed bots; use "cliReasoningEffort" instead.',
    }
  }

  const rawHarness = typeof input.harnessId === 'string' ? input.harnessId.trim().toLowerCase() : ''
  if (!rawHarness) {
    return {
      ok: false,
      error: `CLI-backed bots require a harnessId. Supported harnesses: ${SUPPORTED_CLI_BOT_HARNESSES.join(', ')}.`,
    }
  }
  if (!isSupportedCliBotHarness(rawHarness)) {
    return {
      ok: false,
      error: `Unsupported CLI agent harness "${rawHarness}" for CLI-backed bots. Only "${SUPPORTED_CLI_BOT_HARNESSES.join(', ')}" is supported.`,
    }
  }
  const modelRes = validateCliBotModel(input.cliModel)
  if (!modelRes.ok) return modelRes
  const effortRes = validateCliBotReasoningEffort(input.cliReasoningEffort, rawHarness)
  if (!effortRes.ok) return effortRes
  return {
    ok: true,
    backend: 'cli-agent',
    cliHarnessId: rawHarness,
    cliModel: modelRes.value,
    cliReasoningEffort: effortRes.value,
  }
}

/** Maximum allowed length for a `notify_user` notification title. */
export const BOT_NOTIFICATION_TITLE_MAX_CHARS = 120
/** Maximum allowed length for a `notify_user` notification message body. */
export const BOT_NOTIFICATION_MESSAGE_MAX_CHARS = 4_000

// Disallow C0/C1 control characters (except tab, LF, CR) and Unicode bidi override/isolate controls.
// eslint-disable-next-line no-control-regex
const BOT_NOTIFICATION_CONTROL_PATTERN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/

export type ValidatedBotUserNotificationInput =
  | { ok: true; title?: string; message: string; push: boolean }
  | { ok: false; error: string }

/**
 * Validate and normalize `notify_user({ title?, message, push? })` arguments:
 * - requires a non-empty trimmed string `message` (<= 4,000 chars)
 * - allows an optional short single-line `title` (<= 120 chars; blank treated as omitted)
 * - allows an optional boolean `push` (defaults to `true` when omitted)
 * - rejects disallowed control characters and bidi overrides with actionable errors.
 */
export function validateBotUserNotificationInput(raw: {
  title?: unknown
  message?: unknown
  push?: unknown
}): ValidatedBotUserNotificationInput {
  let normalizedTitle: string | undefined
  if (raw.title !== undefined && raw.title !== null) {
    if (typeof raw.title !== 'string') {
      return { ok: false, error: 'Invalid title: expected a string.' }
    }
    if (BOT_NOTIFICATION_CONTROL_PATTERN.test(raw.title)) {
      return {
        ok: false,
        error: 'Invalid title: control characters and bidirectional overrides are not allowed.',
      }
    }
    const collapsed = raw.title.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim()
    if (collapsed.length > BOT_NOTIFICATION_TITLE_MAX_CHARS) {
      return {
        ok: false,
        error: `Title is too long (${collapsed.length} characters); maximum is ${BOT_NOTIFICATION_TITLE_MAX_CHARS} characters.`,
      }
    }
    if (collapsed.length > 0) {
      normalizedTitle = collapsed
    }
  }

  let push = true
  if (raw.push !== undefined && raw.push !== null) {
    if (typeof raw.push !== 'boolean') {
      return { ok: false, error: 'Invalid push option: expected a boolean.' }
    }
    push = raw.push
  }

  if (typeof raw.message !== 'string') {
    return { ok: false, error: 'Invalid message: provide a non-empty message string.' }
  }
  if (BOT_NOTIFICATION_CONTROL_PATTERN.test(raw.message)) {
    return {
      ok: false,
      error: 'Invalid message: control characters and bidirectional overrides are not allowed.',
    }
  }
  const normalizedMessage = raw.message.replace(/\r\n?/g, '\n').trim()
  if (!normalizedMessage) {
    return { ok: false, error: 'Provide a non-empty message for the notification.' }
  }
  if (normalizedMessage.length > BOT_NOTIFICATION_MESSAGE_MAX_CHARS) {
    return {
      ok: false,
      error: `Message is too long (${normalizedMessage.length} characters); maximum is ${BOT_NOTIFICATION_MESSAGE_MAX_CHARS} characters.`,
    }
  }

  return {
    ok: true,
    ...(normalizedTitle ? { title: normalizedTitle } : {}),
    message: normalizedMessage,
    push,
  }
}

function parseBotNotificationPushSummary(raw: unknown): BotNotificationMeta['pushSummary'] {
  if (!raw || typeof raw !== 'object') return undefined
  const obj = raw as Record<string, unknown>
  const toCount = (v: unknown): number | null =>
    typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 10_000 ? v : null
  const attempted = toCount(obj.attempted)
  const delivered = toCount(obj.delivered)
  const failed = toCount(obj.failed)
  const removed = toCount(obj.removed)
  if (attempted === null || delivered === null || failed === null || removed === null) return undefined
  const skippedReason =
    obj.skippedReason === 'opt_out' ||
    obj.skippedReason === 'no_devices' ||
    obj.skippedReason === 'unconfigured' ||
    obj.skippedReason === 'category_disabled'
      ? obj.skippedReason
      : undefined
  return {
    attempted,
    delivered,
    failed,
    removed,
    ...(skippedReason ? { skippedReason } : {}),
  }
}

/** Validate and normalize persisted `meta` on a durable bot notification transcript item. */
export function parseBotNotificationMeta(raw: unknown): BotNotificationMeta | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const obj = raw as { source?: unknown; pushRequested?: unknown; pushSummary?: unknown }
  if (obj.source !== 'notify_user') return undefined
  const pushSummary = parseBotNotificationPushSummary(obj.pushSummary)
  return {
    source: 'notify_user',
    ...(typeof obj.pushRequested === 'boolean' ? { pushRequested: obj.pushRequested } : {}),
    ...(pushSummary ? { pushSummary } : {}),
  }
}

/** Format a concise single-line preview for bot list rows and audit summaries from a notification's title/body. */
export function formatBotNotificationPreview(
  title: string | undefined,
  message: string | undefined,
  maxChars = 120,
): string {
  const cleanTitle = (title ?? '').replace(/\s+/g, ' ').trim()
  const cleanMessage = (message ?? '').replace(/\s+/g, ' ').trim()
  const combined =
    cleanTitle && cleanMessage
      ? `${cleanTitle}: ${cleanMessage}`
      : cleanTitle || cleanMessage
  return botMessagePreview(combined, maxChars)
}

/** Attribution recorded on a pinned bot chat message. */
export type BotMessagePinAttribution =
  | { kind: 'user' }
  | { kind: 'bot'; botId: string; name: string }

/** Persisted pinned message entry returned over IPC, tools, and UI. */
export interface BotMessagePin {
  messageId: number
  botId: string
  role: 'user' | 'assistant'
  kind: 'text'
  at: number
  pinnedAt: number
  pinnedBy: BotMessagePinAttribution
  excerpt: string
}

/** Format a concise human-readable label for pin attribution ("Pinned by You" / "Pinned by <BotName>"). */
export function formatPinAttributionLabel(pinnedBy: BotMessagePinAttribution): string {
  return pinnedBy.kind === 'user' ? 'Pinned by You' : `Pinned by ${pinnedBy.name || pinnedBy.botId}`
}

/** Search match returned by FTS5/BM25 bot message search. */
export interface BotMessageSearchHit {
  id: number
  role: BotMessageRole
  kind: BotMessageKind
  toolName?: string
  at: number
  excerpt: string
  rank: number
}

/** Options for in-chat UI search over a bot's persisted user/assistant text messages. */
export interface BotMessageSearchQuery {
  query: string
  limit?: number
}

export interface BotAttachmentRecord {
  id: string
  botId: string
  messageId: number | null
  /** All message IDs referencing this attachment via `bot_message_attachments`. */
  messageIds?: number[]
  knowledgeId?: number | null
  storedName: string
  storedPath: string
  originalPath: string | null
  originalName: string
  mimeType: string
  sizeBytes: number
  kind: BotAttachmentKind
  extractionStatus: BotAttachmentExtractionStatus
  extractionError: string | null
  extractedText: string
  imageDescription: string
  /** Nullable SHA-256 hex digest of the stored file content for per-bot deduplication. */
  contentHash?: string | null
  /** Optional persisted thumbnail file path under `<botHome>/attachments/thumbnails/`. */
  thumbnailPath?: string | null
  /** Optional media duration in milliseconds (video/audio). */
  mediaDurationMs?: number | null
  /** Optional natural media width in pixels (image/video). */
  mediaWidth?: number | null
  /** Optional natural media height in pixels (image/video). */
  mediaHeight?: number | null
  /** True when non-empty extracted text exists in SQLite (populated even when list responses omit full text). */
  hasExtractedText?: boolean
  /** True when a non-empty image description exists in SQLite (populated even when list responses omit full text). */
  hasImageDescription?: boolean
  createdAt: number
}

/** Input item accepted by `bot_attach_files`, `post_team_message`, and `message_bot` `attachments[]`. */
export interface BotMessageAttachmentInput {
  attachmentId?: string
  path?: string
  name?: string
  store?: boolean
}

/** Payload for persisting a renderer-captured thumbnail and/or media metadata for a stored attachment. */
export interface SaveBotAttachmentThumbnailInput {
  /** Base64 image data URL (`data:image/webp;base64,...`, `image/jpeg`, or `image/png`). */
  dataUrl?: string
  mediaDurationMs?: number | null
  mediaWidth?: number | null
  mediaHeight?: number | null
}

export interface BotAttachmentSearchHit {
  attachmentId: string
  name: string
  storedName: string
  kind: BotAttachmentKind
  mimeType: string
  messageId: number | null
  knowledgeId?: number | null
  excerpt: string
  rank: number
}

export interface BotAttachmentsListResult {
  attachments: BotAttachmentRecord[]
  totalSizeBytes: number
}

export const BOT_ATTACHMENTS_DIR_NAME = 'attachments'
export const BOT_ATTACHMENT_THUMBNAILS_DIR_NAME = 'thumbnails'
export const BOT_AVATAR_DIR_NAME = 'avatar'
export const BOT_MEDIA_PROTOCOL = 'opengit-media'
export const BOT_ATTACHMENT_MAX_FILENAME_CHARS = 80
export const BOT_ATTACHMENT_MAX_EXTRACTED_CHARS = 512_000
export const BOT_ATTACHMENT_READ_DEFAULT_MAX_CHARS = 24_000
export const BOT_AVATAR_MAX_BYTES = 5 * 1024 * 1024
export const BOT_AVATAR_MAX_DIMENSION = 256
export const BOT_AVATAR_ALLOWED_MIMES = ['image/png', 'image/jpeg', 'image/webp'] as const
export const BOT_AVATAR_ACCEPT_ATTR = 'image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp'
export const BOT_AVATAR_VERSION_PATTERN = /^[a-f0-9]{12,64}$/

export const BOT_AVATAR_KINDS = ['emoji', 'image'] as const
export type BotAvatarKind = (typeof BOT_AVATAR_KINDS)[number]

export interface BotAvatarColorOption {
  readonly id: BotAvatarColorId
  readonly label: string
}

/**
 * Shared accessible bot avatar color palette (10 distinct colors).
 * The first 6 align with the legacy `--branch-0..5` tones so existing bots
 * preserve recognizable colors across the v18 migration.
 */
export const BOT_AVATAR_COLORS = [
  { id: 'green', label: 'Green' },
  { id: 'amber', label: 'Amber' },
  { id: 'purple', label: 'Purple' },
  { id: 'blue', label: 'Blue' },
  { id: 'red', label: 'Red' },
  { id: 'teal', label: 'Teal' },
  { id: 'pink', label: 'Pink' },
  { id: 'orange', label: 'Orange' },
  { id: 'indigo', label: 'Indigo' },
  { id: 'slate', label: 'Slate' },
] as const

export type BotAvatarColorId = (typeof BOT_AVATAR_COLORS)[number]['id']

export const BOT_AVATAR_COLOR_IDS: readonly BotAvatarColorId[] = BOT_AVATAR_COLORS.map((c) => c.id)

const BOT_AVATAR_COLOR_SET: ReadonlySet<string> = new Set(BOT_AVATAR_COLOR_IDS)

/** Legacy 6-color hash mapping matching `--branch-0..5`. */
const LEGACY_AVATAR_COLOR_IDS: readonly BotAvatarColorId[] = [
  'green',
  'amber',
  'purple',
  'blue',
  'red',
  'teal',
] as const

/** Curated shared emoji set (40 distinct single-grapheme emojis) for bot avatars. */
export const BOT_AVATAR_EMOJIS = [
  '🤖', '🧠', '🦊', '🦉', '🐙', '🐝', '🦋', '🐢',
  '🦁', '🐼', '🐧', '🦄', '🐳', '🐉', '🚀', '⚡',
  '🔥', '✨', '🧭', '🔭', '🔬', '🛠️', '⚙️', '📦',
  '📚', '📝', '💡', '🎯', '🛡️', '🔐', '🎨', '🎵',
  '🌱', '🌵', '🌊', '☀️', '🌙', '⭐', '💎', '🧩',
] as const

export interface BotAvatarAppearance {
  avatarKind: BotAvatarKind
  avatarColor: BotAvatarColorId
  avatarEmoji: string
  avatarImageVersion: string | null
}

/** Payload for uploading or replacing a bot's custom avatar image. */
export interface SetBotAvatarImageInput {
  bytes: Uint8Array
  mimeType?: string
  fileName?: string
}

/** Build the opaque local Electron media URL for a bot's versioned custom avatar image. */
export function botAvatarMediaUrl(botId: string, version: string): string {
  return `${BOT_MEDIA_PROTOCOL}://avatar/${encodeURIComponent(botId)}?v=${encodeURIComponent(version)}`
}

export function isValidBotAvatarKind(value: unknown): value is BotAvatarKind {
  return value === 'emoji' || value === 'image'
}

export function isValidBotAvatarColor(value: unknown): value is BotAvatarColorId {
  return typeof value === 'string' && BOT_AVATAR_COLOR_SET.has(value)
}

export function isValidBotAvatarImageVersion(value: unknown): value is string {
  return typeof value === 'string' && BOT_AVATAR_VERSION_PATTERN.test(value)
}

/** Segment a string into Unicode grapheme clusters. */
export function segmentGraphemes(input: string): string[] {
  if (!input) return []
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    const result: string[] = []
    for (const seg of segmenter.segment(input)) {
      result.push(seg.segment)
    }
    return result
  }
  return Array.from(input)
}

// eslint-disable-next-line no-control-regex
const CONTROL_OR_BIDI_PATTERN = /[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/
const INVISIBLE_ONLY_PATTERN = /^[\p{Cf}\p{Cc}\p{Cs}\p{Cn}\p{Mn}\p{Me}\p{Z}]+$/u

/**
 * Validate a custom or curated bot avatar emoji.
 * Accepts exactly one visible grapheme cluster and rejects multi-character text,
 * whitespace-only values, control/bidi characters, and pathological combining runs.
 */
export function validateBotAvatarEmoji(
  value: unknown,
): { ok: true; emoji: string } | { ok: false; error: string } {
  if (typeof value !== 'string') {
    return { ok: false, error: 'Enter a single emoji.' }
  }
  if (CONTROL_OR_BIDI_PATTERN.test(value)) {
    return { ok: false, error: 'Emoji cannot contain control characters.' }
  }
  const trimmed = value.trim()
  if (!trimmed) {
    return { ok: false, error: 'Enter a single emoji.' }
  }
  if (/\s/.test(trimmed)) {
    return { ok: false, error: 'Enter a single emoji without spaces.' }
  }
  if (trimmed.length > 32) {
    return { ok: false, error: 'Enter a single emoji.' }
  }
  const graphemes = segmentGraphemes(trimmed)
  if (graphemes.length !== 1) {
    return { ok: false, error: 'Enter exactly one emoji.' }
  }
  const single = graphemes[0]
  if (INVISIBLE_ONLY_PATTERN.test(single)) {
    return { ok: false, error: 'Enter a visible emoji.' }
  }
  return { ok: true, emoji: single }
}

/** Return an error string if `value` is not a valid single-grapheme bot avatar emoji, or `undefined`. */
export function botAvatarEmojiError(value: string): string | undefined {
  const result = validateBotAvatarEmoji(value)
  return result.ok ? undefined : result.error
}

function hashBotId(id: string): number {
  let hash = 0
  for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) >>> 0
  return hash
}

/**
 * Deterministic palette color approximating the legacy 6-color hash (`--branch-0..5`),
 * used for v18 migration backfill and unknown/deleted origin-bot fallback.
 */
export function legacyBotAvatarColorId(id: string): BotAvatarColorId {
  return LEGACY_AVATAR_COLOR_IDS[hashBotId(id) % LEGACY_AVATAR_COLOR_IDS.length]
}

/** Deterministic fallback color for legacy null rows or deleted/unknown origin bots. */
export function fallbackBotAvatarColor(id: string): BotAvatarColorId {
  return legacyBotAvatarColorId(id)
}

/** Deterministic fallback emoji for legacy null rows or deleted/unknown origin bots. */
export function fallbackBotAvatarEmoji(id: string): string {
  return BOT_AVATAR_EMOJIS[hashBotId(id) % BOT_AVATAR_EMOJIS.length]
}

/**
 * Normalize potentially null/legacy/invalid avatar fields into a guaranteed-valid
 * `BotAvatarAppearance` object. Falls back to `avatarKind: 'emoji'` if `image` has no valid version.
 */
export function normalizeBotAvatarFields(
  raw: {
    avatarKind?: unknown
    avatarColor?: unknown
    avatarEmoji?: unknown
    avatarImageVersion?: unknown
  },
  id: string,
): BotAvatarAppearance {
  const avatarColor = isValidBotAvatarColor(raw.avatarColor)
    ? raw.avatarColor
    : fallbackBotAvatarColor(id)
  const emojiCheck = validateBotAvatarEmoji(raw.avatarEmoji)
  const avatarEmoji = emojiCheck.ok ? emojiCheck.emoji : fallbackBotAvatarEmoji(id)
  const avatarImageVersion = isValidBotAvatarImageVersion(raw.avatarImageVersion)
    ? raw.avatarImageVersion
    : null
  const avatarKind: BotAvatarKind =
    raw.avatarKind === 'image' && avatarImageVersion !== null ? 'image' : 'emoji'
  return {
    avatarKind,
    avatarColor,
    avatarEmoji,
    avatarImageVersion: avatarKind === 'image' ? avatarImageVersion : null,
  }
}

const BOT_AVATAR_COLOR_INDEX: ReadonlyMap<string, number> = new Map(
  BOT_AVATAR_COLOR_IDS.map((id, idx) => [id, idx]),
)

const BOT_AVATAR_EMOJI_INDEX: ReadonlyMap<string, number> = new Map(
  BOT_AVATAR_EMOJIS.map((emoji, idx) => [emoji, idx]),
)

/**
 * Pick the least-used exact color+emoji combination from the shared palette × curated emoji set
 * across all existing bots in the active profile (including sub-bots and custom-image bots'
 * retained color/emoji).
 *
 * Selection minimizes:
 * 1. Exact `(avatarColor, avatarEmoji)` combination usage (always preferring unused combinations),
 * 2. Combined marginal usage (`colorCount + emojiCount`) so sequential creation spreads across
 *    both colors and emojis rather than repeating one dimension,
 * 3. Color marginal usage, then emoji marginal usage,
 * 4. Deterministic palette order, then curated emoji order.
 */
export function pickNextBotAvatarDefaults(
  existingBots: readonly { avatarColor?: string | null; avatarEmoji?: string | null }[],
): { avatarColor: BotAvatarColorId; avatarEmoji: string } {
  const colorLen = BOT_AVATAR_COLOR_IDS.length
  const emojiLen = BOT_AVATAR_EMOJIS.length
  const colorCounts = new Array<number>(colorLen).fill(0)
  const emojiCounts = new Array<number>(emojiLen).fill(0)
  const comboCounts = new Array<number>(colorLen * emojiLen).fill(0)

  for (const bot of existingBots) {
    const colorIdx = typeof bot.avatarColor === 'string' ? BOT_AVATAR_COLOR_INDEX.get(bot.avatarColor) : undefined
    const emojiIdx = typeof bot.avatarEmoji === 'string' ? BOT_AVATAR_EMOJI_INDEX.get(bot.avatarEmoji) : undefined
    if (colorIdx !== undefined) {
      colorCounts[colorIdx] += 1
    }
    if (emojiIdx !== undefined) {
      emojiCounts[emojiIdx] += 1
    }
    if (colorIdx !== undefined && emojiIdx !== undefined) {
      comboCounts[colorIdx * emojiLen + emojiIdx] += 1
    }
  }

  let bestColorIdx = 0
  let bestEmojiIdx = 0
  let bestComboCount = Infinity
  let bestMarginalSum = Infinity
  let bestColorCount = Infinity
  let bestEmojiCount = Infinity

  outer: for (let c = 0; c < colorLen; c++) {
    const colorCount = colorCounts[c]
    const rowOffset = c * emojiLen
    for (let e = 0; e < emojiLen; e++) {
      const comboCount = comboCounts[rowOffset + e]
      if (comboCount > bestComboCount) continue

      const emojiCount = emojiCounts[e]
      const marginalSum = colorCount + emojiCount
      if (
        comboCount < bestComboCount ||
        marginalSum < bestMarginalSum ||
        (marginalSum === bestMarginalSum &&
          (colorCount < bestColorCount || (colorCount === bestColorCount && emojiCount < bestEmojiCount)))
      ) {
        bestComboCount = comboCount
        bestMarginalSum = marginalSum
        bestColorCount = colorCount
        bestEmojiCount = emojiCount
        bestColorIdx = c
        bestEmojiIdx = e
        if (comboCount === 0 && marginalSum === 0) {
          break outer
        }
      }
    }
  }

  return {
    avatarColor: BOT_AVATAR_COLOR_IDS[bestColorIdx],
    avatarEmoji: BOT_AVATAR_EMOJIS[bestEmojiIdx],
  }
}

const AVATAR_ALLOWED_EXTS: ReadonlySet<string> = new Set(['.png', '.jpg', '.jpeg', '.webp'])
const AVATAR_ALLOWED_MIME_SET: ReadonlySet<string> = new Set(BOT_AVATAR_ALLOWED_MIMES)

/**
 * Client-side pre-upload validation for bot avatar images.
 * Main process still validates magic bytes, decoding, APNG/animated WebP, and dimensions.
 */
export function validateBotAvatarImageFile(file: {
  name?: string
  type?: string
  size?: number
}): string | undefined {
  const size = typeof file.size === 'number' ? file.size : 0
  if (size <= 0) return 'Selected image file is empty.'
  if (size > BOT_AVATAR_MAX_BYTES) {
    return `Avatar image must be ${formatAttachmentBytes(BOT_AVATAR_MAX_BYTES)} or smaller.`
  }
  const mime = (file.type ?? '').trim().toLowerCase().split(';')[0] ?? ''
  const ext = lowercaseExt(file.name ?? '')
  if (mime === 'image/svg+xml' || ext === '.svg') {
    return 'SVG images are not supported for bot avatars. Choose a PNG, JPEG, or WebP image.'
  }
  if (mime === 'image/gif' || ext === '.gif' || ext === '.apng') {
    return 'Animated GIF and APNG images are not supported for bot avatars. Choose a static PNG, JPEG, or WebP image.'
  }
  const mimeOk = mime ? AVATAR_ALLOWED_MIME_SET.has(mime) : false
  const extOk = ext ? AVATAR_ALLOWED_EXTS.has(ext) : false
  if ((mime && !mimeOk) || (!mime && !extOk)) {
    return 'Unsupported image format. Choose a PNG, JPEG, or WebP image.'
  }
  return undefined
}

/** Build the opaque local Electron media streaming URL for a stored bot attachment. */
export function botAttachmentMediaUrl(botId: string, attachmentId: string): string {
  return `${BOT_MEDIA_PROTOCOL}://attachment/${encodeURIComponent(botId)}/${encodeURIComponent(attachmentId)}`
}

/** Build the opaque local Electron thumbnail URL for a stored bot attachment. */
export function botAttachmentThumbnailUrl(botId: string, attachmentId: string): string {
  return `${BOT_MEDIA_PROTOCOL}://thumbnail/${encodeURIComponent(botId)}/${encodeURIComponent(attachmentId)}`
}

/** Format media duration in milliseconds as `m:ss` or `h:mm:ss`. */
export function formatMediaDuration(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return ''
  const totalSeconds = Math.max(0, Math.round(ms / 1000))
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
  }
  return `${minutes}:${String(seconds).padStart(2, '0')}`
}

/** Build a concise single-line preview for attachment-only messages and notifications. */
export function formatAttachmentSummaryPreview(
  attachments: readonly { name: string; attachmentKind?: BotAttachmentKind }[] | undefined,
  maxChars = 120,
): string {
  if (!attachments || attachments.length === 0) return ''
  const names = attachments.map((att) => att.name.trim()).filter(Boolean)
  if (names.length === 0) {
    return attachments.length === 1 ? 'Attached 1 file' : `Attached ${attachments.length} files`
  }
  const summary =
    names.length === 1
      ? `Attached ${names[0]}`
      : `Attached ${names.length} files (${names.slice(0, 2).join(', ')}${names.length > 2 ? `, +${names.length - 2} more` : ''})`
  return botMessagePreview(summary, maxChars)
}

const ATTACHMENT_MIME_BY_EXT: Readonly<Record<string, string>> = {
  // Images
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  // Videos
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.wmv': 'video/x-ms-wmv',
  '.ogv': 'video/ogg',
  // Audio
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.flac': 'audio/flac',
  // Documents
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.odt': 'application/vnd.oasis.opendocument.text',
  '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
  '.odp': 'application/vnd.oasis.opendocument.presentation',
  '.epub': 'application/epub+zip',
  '.msg': 'application/vnd.ms-outlook',
  '.rtf': 'application/rtf',
  '.zip': 'application/zip',
  // Text & structured formats
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.json': 'application/json',
  '.jsonl': 'application/x-ndjson',
  '.xml': 'application/xml',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.toml': 'application/toml',
  '.ini': 'text/plain',
  '.log': 'text/plain',
  '.sql': 'application/sql',
  '.sh': 'text/x-shellscript',
  '.bash': 'text/x-shellscript',
  '.ps1': 'text/x-powershell',
  '.py': 'text/x-python',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.cjs': 'text/javascript',
  '.ts': 'text/typescript',
  '.tsx': 'text/typescript',
  '.jsx': 'text/javascript',
  '.css': 'text/css',
  '.scss': 'text/x-scss',
  '.rs': 'text/x-rust',
  '.go': 'text/x-go',
  '.java': 'text/x-java-source',
  '.c': 'text/x-c',
  '.cpp': 'text/x-c++',
  '.h': 'text/x-c',
  '.hpp': 'text/x-c++',
  '.diff': 'text/x-diff',
  '.patch': 'text/x-patch',
}

const DOCUMENT_EXTENSIONS: ReadonlySet<string> = new Set([
  '.pdf',
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.ppt',
  '.pptx',
  '.odt',
  '.ods',
  '.odp',
  '.epub',
  '.msg',
  '.rtf',
  '.zip',
  '.html',
  '.htm',
])

const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.bmp',
  '.tif',
  '.tiff',
  '.heic',
  '.heif',
  '.avif',
])

const VIDEO_EXTENSIONS: ReadonlySet<string> = new Set(['.mp4', '.m4v', '.mov', '.webm', '.mkv', '.avi', '.wmv', '.ogv'])
const AUDIO_EXTENSIONS: ReadonlySet<string> = new Set(['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.opus', '.flac'])
const TEXT_EXTENSIONS: ReadonlySet<string> = new Set([
  '.txt',
  '.md',
  '.markdown',
  '.csv',
  '.tsv',
  '.json',
  '.jsonl',
  '.xml',
  '.svg',
  '.yaml',
  '.yml',
  '.toml',
  '.ini',
  '.log',
  '.sql',
  '.sh',
  '.bash',
  '.ps1',
  '.py',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.jsx',
  '.css',
  '.scss',
  '.rs',
  '.go',
  '.java',
  '.c',
  '.cpp',
  '.h',
  '.hpp',
  '.diff',
  '.patch',
])

function lowercaseExt(fileName: string): string {
  const base = fileName.split(/[\\/]/).pop() ?? fileName
  const dot = base.lastIndexOf('.')
  if (dot <= 0) return ''
  return base.slice(dot).toLowerCase()
}

export function inferMimeTypeFromName(fileName: string, fallback = 'application/octet-stream'): string {
  const ext = lowercaseExt(fileName)
  return (ext && ATTACHMENT_MIME_BY_EXT[ext]) || fallback
}

export function classifyAttachmentKind(mimeType: string, fileName: string): BotAttachmentKind {
  const mime = mimeType.trim().toLowerCase().split(';')[0] ?? ''
  const ext = lowercaseExt(fileName)
  if (ext === '.svg' || mime === 'image/svg+xml') return 'text'
  if (mime.startsWith('image/') || IMAGE_EXTENSIONS.has(ext)) return 'image'
  if (mime.startsWith('video/') || VIDEO_EXTENSIONS.has(ext)) return 'video'
  if (mime.startsWith('audio/') || AUDIO_EXTENSIONS.has(ext)) return 'audio'
  if (
    DOCUMENT_EXTENSIONS.has(ext) ||
    mime === 'application/pdf' ||
    mime === 'application/zip' ||
    mime === 'application/msword' ||
    mime === 'application/vnd.ms-excel' ||
    mime === 'application/vnd.ms-powerpoint' ||
    mime === 'application/vnd.ms-outlook' ||
    mime === 'application/epub+zip' ||
    mime === 'application/rtf' ||
    mime === 'text/html' ||
    mime.startsWith('application/vnd.openxmlformats-officedocument.') ||
    mime.startsWith('application/vnd.oasis.opendocument.')
  ) {
    return 'document'
  }
  if (
    TEXT_EXTENSIONS.has(ext) ||
    mime.startsWith('text/') ||
    mime === 'application/json' ||
    mime === 'application/xml' ||
    mime === 'application/yaml' ||
    mime === 'application/toml' ||
    mime === 'application/sql' ||
    mime === 'application/x-ndjson'
  ) {
    return 'text'
  }
  return 'file'
}

/**
 * Sanitize an original attachment filename for safe cross-platform storage under
 * `<botHome>/attachments/<seq>-<shortid>-<sanitized-original>`.
 */
export function sanitizeAttachmentFilename(originalName: string, maxChars = BOT_ATTACHMENT_MAX_FILENAME_CHARS): string {
  const base = (originalName.split(/[\\/]/).pop() ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[<>:"/\\|?*]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.\s-]+|[.\s-]+$/g, '')

  if (!base) return 'file'

  const dot = base.lastIndexOf('.')
  if (dot > 0 && dot < base.length - 1) {
    const rawExt = base.slice(dot)
    const ext = rawExt.length <= 16 ? rawExt : rawExt.slice(0, 16)
    const stemLimit = Math.max(1, maxChars - ext.length)
    const stem = base.slice(0, dot).slice(0, stemLimit).replace(/[.\s-]+$/g, '') || 'file'
    return `${stem}${ext}`
  }
  return base.slice(0, maxChars).replace(/[.\s-]+$/g, '') || 'file'
}

/** Format a unique durable storage filename: `<seq>-<shortid>-<sanitized-original>`. */
export function formatAttachmentStorageName(seq: number, shortId: string, originalName: string): string {
  const paddedSeq = String(Math.max(1, Math.floor(seq))).padStart(4, '0')
  const cleanId = shortId.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12) || '0000'
  return `${paddedSeq}-${cleanId}-${sanitizeAttachmentFilename(originalName)}`
}

/** Human-readable byte size for manifests, UI headers, and attachment rows. */
export function formatAttachmentBytes(bytes: number): string {
  const size = Number.isFinite(bytes) ? Math.max(0, bytes) : 0
  if (size < 1024) return `${Math.round(size)} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10 * 1024 ? 1 : 0)} KB`
  if (size < 1024 * 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} MB`
  return `${(size / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

export interface BotSettings {
  /**
   * Whether thinking traces and non-interactive tool-call chips are shown in the bot chat
   * transcript (defaults to `false`). Actionable approvals and denied/failed approval results
   * always remain visible regardless of this setting.
   */
  showThinkingAndTools: boolean
}

export interface BotSettingsPatch {
  showThinkingAndTools?: boolean
}

export interface ResumeCompactionCheckInput {
  now: number
  lastActivityAt: number | null
  idleThresholdMs: number
  estimatedTokens: number
  /** When true (no reliable local token estimate available), treat non-empty uncompacted history as eligible. */
  estimatedTokensUnknown?: boolean
  minTokens: number
  alreadyCompacted?: boolean
  hasHistory?: boolean
}

export type ResumeCompactionSkipReason =
  | 'disabled'
  | 'no_activity'
  | 'short_idle'
  | 'no_history'
  | 'already_compacted'
  | 'below_token_floor'

export interface ResumeCompactionDecision {
  shouldCompact: boolean
  reason: 'compact' | ResumeCompactionSkipReason
  idleMs: number | null
}

export interface BotCompactionResult {
  summary: string
  tokensBefore: number
  estimatedTokensAfter?: number
}

export * from './botMemory'
import type { BotMemoryTagRef } from './botMemory'

export type BotKnowledgeKind = 'rule' | 'skill' | 'memory'

export function isValidBotKnowledgeKind(value: unknown): value is BotKnowledgeKind {
  return value === 'rule' || value === 'skill' || value === 'memory'
}

export interface BotKnowledgeItem {
  id: number
  botId: string
  kind: BotKnowledgeKind
  name: string | null
  description: string | null
  content: string
  /** Assigned tags (populated for `kind === 'memory'` items). */
  tags?: BotMemoryTagRef[]
  sourceMessageId: number | null
  createdAt: number
  updatedAt: number
  lastUsedAt: number | null
}

export interface BotKnowledgeListOptions {
  kind?: BotKnowledgeKind
  query?: string
  tags?: string[]
}

export interface SaveBotSkillInput {
  id?: number
  name: string
  description: string
  content: string
  /** New files to copy into `<botHome>/attachments/` and link to this skill. */
  addAttachments?: AgentAttachment[]
  /** Existing bot-owned unattached (or already-linked) stored attachment IDs to link to this skill. */
  attachmentIds?: string[]
  /** Stored attachment IDs linked to this skill to permanently remove. */
  removeAttachmentIds?: string[]
}

export type BotSkillScriptRuntime = 'bash' | 'powershell' | 'python' | 'node'

export interface BotSkillScriptRuntimeInfo {
  runtime: BotSkillScriptRuntime
  label: string
  extensions: readonly string[]
}

export const BOT_SKILL_SCRIPT_RUNTIMES: readonly BotSkillScriptRuntimeInfo[] = [
  { runtime: 'bash', label: 'Bash', extensions: ['.sh', '.bash'] },
  { runtime: 'powershell', label: 'PowerShell', extensions: ['.ps1'] },
  { runtime: 'python', label: 'Python', extensions: ['.py'] },
  { runtime: 'node', label: 'Node', extensions: ['.js', '.mjs', '.cjs'] },
] as const

export const BOT_SKILL_SCRIPT_EXTENSIONS: readonly string[] = BOT_SKILL_SCRIPT_RUNTIMES.flatMap(
  (entry) => entry.extensions,
)

const SKILL_SCRIPT_RUNTIME_BY_EXT: Readonly<Record<string, BotSkillScriptRuntime>> = {
  '.sh': 'bash',
  '.bash': 'bash',
  '.ps1': 'powershell',
  '.py': 'python',
  '.js': 'node',
  '.mjs': 'node',
  '.cjs': 'node',
}

const SKILL_SCRIPT_RUNTIME_LABELS: Readonly<Record<BotSkillScriptRuntime, string>> = {
  bash: 'Bash',
  powershell: 'PowerShell',
  python: 'Python',
  node: 'Node',
}

/** Detect the supported v1 script runtime from a filename's extension, or `null` if unsupported. */
export function detectSkillScriptRuntime(fileName: string): BotSkillScriptRuntime | null {
  const ext = lowercaseExt(fileName)
  return (ext && SKILL_SCRIPT_RUNTIME_BY_EXT[ext]) || null
}

/** Return true when `fileName` has a supported v1 skill script extension. */
export function isSkillScriptFilename(fileName: string): boolean {
  return detectSkillScriptRuntime(fileName) !== null
}

/** Human-readable display label for a skill script runtime. */
export function skillScriptRuntimeLabel(runtime: BotSkillScriptRuntime): string {
  return SKILL_SCRIPT_RUNTIME_LABELS[runtime]
}

export interface BotSkillScriptManifestEntry {
  id: string
  originalName: string
  runtime: BotSkillScriptRuntime
  mimeType: string
  size: number
  storedPath: string
}

/** Build the first-class `scripts` manifest from a skill's linked attachments. */
export function extractSkillScriptManifest(
  attachments: readonly Pick<BotAttachmentRecord, 'id' | 'originalName' | 'mimeType' | 'sizeBytes' | 'storedPath'>[],
): BotSkillScriptManifestEntry[] {
  const scripts: BotSkillScriptManifestEntry[] = []
  for (const att of attachments) {
    const runtime = detectSkillScriptRuntime(att.originalName)
    if (!runtime) continue
    scripts.push({
      id: att.id,
      originalName: att.originalName,
      runtime,
      mimeType: att.mimeType,
      size: att.sizeBytes,
      storedPath: att.storedPath,
    })
  }
  return scripts
}

export const BOT_SKILL_SCRIPT_DEFAULT_TIMEOUT_MS = 30_000
export const BOT_SKILL_SCRIPT_MIN_TIMEOUT_MS = 100
export const BOT_SKILL_SCRIPT_MAX_TIMEOUT_MS = 120_000
export const BOT_SKILL_SCRIPT_MAX_OUTPUT_BYTES = 64 * 1024
export const BOT_SKILL_SCRIPT_MAX_CONCURRENCY = 4

export const BOT_SKILL_NAME_MAX_CHARS = 64
export const BOT_SKILL_DESCRIPTION_MAX_CHARS = 1_000
/** Managed profile Skill Library skills share the same authored description limit as bot-local skills. */
export const LIBRARY_SKILL_DESCRIPTION_MAX_CHARS = BOT_SKILL_DESCRIPTION_MAX_CHARS
/** Agent Skills convention: lowercase ASCII letters, digits, and single internal hyphens (1–64 chars). */
export const BOT_SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

// Disallow C0/C1 control characters (except tab, LF, CR which normalize to single spaces) and Unicode bidi overrides/isolates.
// eslint-disable-next-line no-control-regex
const BOT_SKILL_DESCRIPTION_CONTROL_PATTERN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/

/** Normalize a skill name for case-, whitespace-, and punctuation-insensitive lookup/upsert matching. */
export function normalizeSkillNameKey(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

/**
 * Normalize a skill description to a trimmed single-line summary by collapsing
 * whitespace runs (including line breaks and tabs) to single spaces.
 */
export function normalizeSkillDescription(description: string): string {
  return description
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[ \u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]+/g, ' ')
    .trim()
}

export type ValidatedSkillDescription =
  | { ok: true; description: string }
  | { ok: false; error: string; normalized: string }

/**
 * Validate and normalize a skill's concise single-line routing description:
 * - collapses whitespace runs (including line breaks and tabs) to single spaces and trims
 * - rejects remaining control characters / bidi overrides
 * - requires non-empty text of at most `BOT_SKILL_DESCRIPTION_MAX_CHARS` (1,000) characters.
 */
export function validateSkillDescription(description: unknown): ValidatedSkillDescription {
  if (typeof description !== 'string') {
    return { ok: false, error: 'Skill description is required.', normalized: '' }
  }
  const normalized = normalizeSkillDescription(description)
  if (BOT_SKILL_DESCRIPTION_CONTROL_PATTERN.test(description)) {
    return { ok: false, error: 'Skill description cannot contain control characters.', normalized }
  }
  if (!normalized) {
    return { ok: false, error: 'Skill description is required.', normalized: '' }
  }
  if (normalized.length > BOT_SKILL_DESCRIPTION_MAX_CHARS) {
    return {
      ok: false,
      error: `Skill description must be ${BOT_SKILL_DESCRIPTION_MAX_CHARS} characters or fewer (${normalized.length}/${BOT_SKILL_DESCRIPTION_MAX_CHARS}).`,
      normalized,
    }
  }
  return { ok: true, description: normalized }
}

/** Validate a skill's slug name; returns an error message or undefined. */
export function skillNameError(name: string): string | undefined {
  const trimmed = name.trim()
  if (!trimmed) return 'Skill name is required.'
  if (trimmed.length > BOT_SKILL_NAME_MAX_CHARS) {
    return `Skill name must be ${BOT_SKILL_NAME_MAX_CHARS} characters or fewer.`
  }
  if (!BOT_SKILL_NAME_PATTERN.test(trimmed)) {
    return 'Skill name must use lowercase letters, digits, and single hyphens (no leading, trailing, or consecutive hyphens).'
  }
  return undefined
}

/** Validate a skill's description; returns an error message or undefined. */
export function skillDescriptionError(description: string): string | undefined {
  const result = validateSkillDescription(description)
  return result.ok ? undefined : result.error
}

/** Validate a skill's markdown instructions; returns an error message or undefined. */
export function skillContentError(content: string): string | undefined {
  if (!content.trim()) return 'Skill instructions are required.'
  return undefined
}

export interface BotRuleItem {
  id: number
  botId: string
  content: string
  sourceMessageId: number | null
  createdAt: number
  updatedAt: number
  lastUsedAt: number | null
}

export interface BotPromptRule {
  content: string
}

export interface BotPromptSkill {
  name: string | null
  description: string | null
}

export const BOT_CHAT_HISTORY_FILENAME = 'chat-history.jsonl'

export const DEFAULT_BOT_RESUME_COMPACT_IDLE_MS = 60 * 60 * 1_000
export const DEFAULT_BOT_RESUME_COMPACT_MIN_TOKENS = 100_000
export const DEFAULT_BOT_PROACTIVE_IDLE_COMPACT = true
export const DEFAULT_BOT_RECORD_AI_EXCHANGES = true
export const DEFAULT_BOT_RECORD_AI_METRICS = true
export const DEFAULT_BOT_SHOW_THINKING_AND_TOOLS = false
export const BOT_RESUME_COMPACTION_INSTRUCTIONS =
  'Preserve only stable cross-session context — user preferences, standing instructions, enduring constraints or conventions, recurring entities, and reference facts — in the summary so the resumed conversation retains key context without re-sending older turns. Do not preserve feature/issue specs, acceptance criteria, implementation plans, open questions, deliberation notes, or one-off task details as rules.'
export const BOT_RULE_MAX_PER_BOT = 500
export const BOT_RULE_PROMPT_MAX_ITEMS = 50
export const BOT_RULE_PROMPT_MAX_TOKENS = 4_000
export const BOT_SKILL_PROMPT_MAX_ITEMS = 50
export const BOT_SKILL_PROMPT_MAX_TOKENS = 4_000
export const DEFAULT_BOT_MESSAGE_MAX_HOPS = 5
export const DEFAULT_BOT_MESSAGE_COLLAPSE_MAX_LINES = MESSAGE_COLLAPSE_MAX_LINES
export const DEFAULT_BOT_MAX_SUB_BOT_DEPTH = 1
export const DEFAULT_BOT_HOURLY_CALL_BUDGET = 30
export const DEFAULT_BOT_HOURLY_TOKEN_BUDGET = 100_000
export const DEFAULT_BOT_BUDGET_WINDOW_MS = 60 * 60 * 1_000

export function defaultBotSettings(): BotSettings {
  return {
    showThinkingAndTools: DEFAULT_BOT_SHOW_THINKING_AND_TOOLS,
  }
}

/** Merge a partial or untrusted settings object into normalized `BotSettings`, ignoring legacy compaction/idle keys. */
export function normalizeBotSettings(raw?: unknown, base: BotSettings = defaultBotSettings()): BotSettings {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null
  const showThinkingAndTools =
    typeof obj?.showThinkingAndTools === 'boolean' ? obj.showThinkingAndTools : base.showThinkingAndTools
  return {
    showThinkingAndTools,
  }
}

export function parseBotSettingsJson(raw: unknown): BotSettings {
  if (typeof raw !== 'string' || !raw.trim()) return defaultBotSettings()
  try {
    return normalizeBotSettings(JSON.parse(raw))
  } catch {
    return defaultBotSettings()
  }
}

export function serializeBotSettingsJson(settings: BotSettings): string {
  const normalized = normalizeBotSettings(settings)
  return JSON.stringify({
    showThinkingAndTools: normalized.showThinkingAndTools,
  })
}

/**
 * Whether an inbound message or turn origin represents interactive user or bot activity
 * that should reset a bot's dedicated idle-compaction anchor.
 *
 * Automated system-origin wakes (routines, background-job completions, CLI-agent watch
 * notifications, team-settle wakes, and other `kind: 'system'` origins) must not
 * reset the anchor so they cannot starve idle compaction.
 */
export function resetsIdleCompactionAnchor(origin?: MessageOrigin | null): boolean {
  return origin?.kind !== 'system'
}

/**
 * Evaluate whether an idle bot session should be compacted before resuming (or proactively).
 * Callers should pass the per-bot dedicated idle-compaction anchor in `lastActivityAt`
 * rather than UI message activity timestamps.
 * Purely local and deterministic so short-idle cache hits and small transcripts are preserved.
 */
export function evaluateResumeCompaction(input: ResumeCompactionCheckInput): ResumeCompactionDecision {
  if (!Number.isFinite(input.idleThresholdMs) || input.idleThresholdMs <= 0) {
    return { shouldCompact: false, reason: 'disabled', idleMs: null }
  }
  if (input.lastActivityAt === null || !Number.isFinite(input.lastActivityAt)) {
    return { shouldCompact: false, reason: 'no_activity', idleMs: null }
  }
  const idleMs = Math.max(0, input.now - input.lastActivityAt)
  if (idleMs < input.idleThresholdMs) {
    return { shouldCompact: false, reason: 'short_idle', idleMs }
  }
  if (input.hasHistory === false) {
    return { shouldCompact: false, reason: 'no_history', idleMs }
  }
  if (input.alreadyCompacted) {
    return { shouldCompact: false, reason: 'already_compacted', idleMs }
  }
  const tokens = Number.isFinite(input.estimatedTokens) ? Math.max(0, input.estimatedTokens) : 0
  const floor = Number.isFinite(input.minTokens) ? Math.max(0, input.minTokens) : 0
  if (input.estimatedTokensUnknown) {
    return { shouldCompact: true, reason: 'compact', idleMs }
  }
  if (tokens <= 0 || tokens < floor) {
    return { shouldCompact: false, reason: 'below_token_floor', idleMs }
  }
  return { shouldCompact: true, reason: 'compact', idleMs }
}

export interface BotSummary {
  id: string
  name: string
  parentBotId: string | null
  /** Assigned custom section ID for top-level bots, or `null` when Ungrouped (always `null` for sub-bots). */
  groupId: string | null
  about: string
  /** Optional editable seeded behavior instructions rendered under `## Instructions` in `AGENTS.md`. */
  instructions?: string | null
  /** Read-only provenance recorded when created from a profile Bot Template. */
  templateProvenance?: BotTemplateProvenance | null
  createdAt: number
  updatedAt: number
  /** Implementation backend (`'pi'` default or `'cli-agent'`). */
  backend?: BotBackendKind
  /** CLI harness ID when `backend === 'cli-agent'` (v1: `'antigravity'`), else `null`. */
  cliHarnessId?: BotCliHarnessId | null
  /** Optional CLI model override passed to the harness (`--model`), or `null` for harness default. */
  cliModel?: string | null
  /** Optional CLI reasoning effort override passed to the harness (`--effort`), or `null` when omitted. */
  cliReasoningEffort?: string | null
  /** Current normalized CLI session status for CLI-backed bots. */
  cliSessionStatus?: CliBotSessionStatus | null
  /** True when the user has taken manual interactive control of the CLI bot's terminal. */
  cliManualControl?: boolean
  /** True when at least one UI terminal viewer is currently attached to this CLI bot's PTY. */
  cliTerminalAttached?: boolean
  /** Per-bot Antigravity diagnostic log file path (desktop/main only; stripped in Remote Web). */
  cliLogFilePath?: string | null
  /** True when this CLI-backed bot has an active or persisted conversation/history eligible for reset or compaction. */
  cliHasConversation?: boolean
  /** True when this CLI-backed bot has uncompacted history eligible for manual `/compact`. */
  cliHasCompactableHistory?: boolean
  /** Whether the configured CLI harness executable is currently installed/available. */
  cliHarnessAvailable?: boolean
  /** Clear unavailability reason when `cliHarnessAvailable === false`. */
  cliHarnessUnavailableReason?: string | null
  /** Latest redacted, bounded CLI launch configuration snapshot (desktop/main only; stripped in Remote Web). */
  cliLaunchConfig?: CliBotLaunchConfigSnapshot | null
  /** Optional explicit model override stored on this bot; null means app default. */
  model: AiModelRef | null
  /** Resolved usable model for display, or null when no model is configured. */
  resolvedModel: AgentModelInfo | null
  reasoningEffort: AiReasoningEffort | null
  /** Per-bot settings persisted in SQLite (transcript visibility, etc.). */
  settings: BotSettings
  /** Names of profile-level MCP servers assigned to this bot. */
  mcpServers: string[]
  /** Absolute path to the bot's home folder under the active profile. */
  homeDir: string
  /** Path to the session JSONL file relative to `homeDir` (normally `chat-history.jsonl`), or null before the first message. */
  piSessionFile: string | null
  greeted: boolean
  lastMessage: string | null
  lastMessageAt: number | null
  unread: number
  pinned: boolean
  /** User-granted admin delegate privilege (owner-only toggle, default false, no sub-bot inheritance). */
  adminAccess?: boolean
  /** Owner-controlled disabled state (gates routines and inbox dispatch while durably queueing events). */
  disabled?: boolean
  avatarKind: BotAvatarKind
  avatarColor: BotAvatarColorId
  avatarEmoji: string
  avatarImageVersion: string | null
  busy: boolean
  compacting: boolean
  waitingApproval: boolean
  /** Count of pending durable inbox items (`queued` + active `steering`) for this bot. */
  queuedCount?: number
  /** Visible blocked reason when durable inbox items cannot currently drain (e.g. no AI model configured). */
  queueBlockedReason?: string | null
  /** Team summary for top-level leader bots (`parentBotId === null`), including direct team member count and latest activity. */
  team?: BotTeamSummary | null
  /** Active non-terminal tasks summary for list/header waiting indicators. */
  activeTasks?: BotActiveTasksSummary | null
  /** Read-only summaries of CLI Agent Templates effectively assigned to this bot (sanitized, safe for UI/Remote Web). */
  cliAgentTemplates?: BotAssignedCliAgentTemplateSummary[]
  /** Read-only summaries of Bot Templates effectively assigned to this bot (sanitized, safe for UI/Remote Web). */
  botTemplates?: BotAssignedBotTemplateSummary[]
}

export const BOT_GROUP_NAME_MAX_CHARS = 60
export const BOT_GROUP_DEFAULT_NAME = 'New section'
export const BOT_UNGROUPED_SECTION_NAME = 'Ungrouped' as const
export const BUILTIN_BOT_GROUP_PINNED = 'pinned' as const
export const BUILTIN_BOT_GROUP_UNGROUPED = 'ungrouped' as const

export type BotKind = 'top-level' | 'sub-bot'

export interface ResolvedBotSection {
  section: string
  sectionId: string | null
}

export interface BotSectionResolutionNode {
  id: string
  parentBotId: string | null
  groupId: string | null
}

/**
 * Resolve a bot's effective section membership independent of UI-only `pinned` state:
 * - Top-level bots map `groupId` to the current custom section (`{ section, sectionId }`),
 *   falling back to `{ section: 'Ungrouped', sectionId: null }` when null, built-in, or deleted/unknown.
 * - Sub-bots inherit their root ancestor top-level bot's effective section (with cycle/missing-ancestor safety).
 * - Pinned bots retain their assigned custom section or `Ungrouped`.
 */
export function resolveEffectiveBotSection<T extends BotSectionResolutionNode>(
  bot: T,
  botsById: ReadonlyMap<string, T>,
  groupsById: ReadonlyMap<string, Pick<BotGroup, 'id' | 'name'>>,
): ResolvedBotSection {
  let effective: T = bot
  if (bot.parentBotId !== null) {
    const visited = new Set<string>([bot.id])
    let cursor: T | undefined = bot
    while (cursor && cursor.parentBotId !== null && !visited.has(cursor.parentBotId)) {
      const parent = botsById.get(cursor.parentBotId)
      if (!parent) {
        return { section: BOT_UNGROUPED_SECTION_NAME, sectionId: null }
      }
      visited.add(parent.id)
      cursor = parent
    }
    if (!cursor || cursor.parentBotId !== null) {
      return { section: BOT_UNGROUPED_SECTION_NAME, sectionId: null }
    }
    effective = cursor
  }
  if (!effective.groupId || isBuiltinBotGroupId(effective.groupId)) {
    return { section: BOT_UNGROUPED_SECTION_NAME, sectionId: null }
  }
  const group = groupsById.get(effective.groupId)
  if (!group) {
    return { section: BOT_UNGROUPED_SECTION_NAME, sectionId: null }
  }
  return { section: group.name, sectionId: group.id }
}

export type BuiltinBotGroupId = typeof BUILTIN_BOT_GROUP_PINNED | typeof BUILTIN_BOT_GROUP_UNGROUPED

/** Profile-scoped custom section for organizing top-level bots in the Bots list. */
export interface BotGroup {
  id: string
  name: string
  position: number
  collapsed: boolean
  createdAt: number
  updatedAt: number
}

/** Profile-scoped persisted collapse state for the virtual built-in Pinned and Ungrouped sections. */
export interface BotBuiltinGroupCollapseState {
  pinned: boolean
  ungrouped: boolean
}

export function defaultBotBuiltinGroupCollapseState(): BotBuiltinGroupCollapseState {
  return { pinned: false, ungrouped: false }
}

/** Valid custom section IDs: lowercase ASCII letters, digits, and internal hyphens. */
export const BOT_GROUP_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/

export function isBuiltinBotGroupId(id: string): id is BuiltinBotGroupId {
  return id === BUILTIN_BOT_GROUP_PINNED || id === BUILTIN_BOT_GROUP_UNGROUPED
}

export function isValidCustomBotGroupId(id: string): boolean {
  return id.length > 0 && id.length <= 64 && BOT_GROUP_ID_PATTERN.test(id) && !isBuiltinBotGroupId(id)
}

export function isValidBotGroupId(id: string): boolean {
  return isBuiltinBotGroupId(id) || isValidCustomBotGroupId(id)
}

/** Normalize a section name for case-insensitive uniqueness checks after trimming. */
export function normalizeBotGroupNameKey(name: string): string {
  return name.trim().toLowerCase()
}

/** Validate a custom bot section name; returns an error message or undefined. */
export function botGroupNameError(name: string): string | undefined {
  const trimmed = name.trim()
  if (!trimmed) return 'Enter a name for the section.'
  if (trimmed.length > BOT_GROUP_NAME_MAX_CHARS) {
    return `Section name must be ${BOT_GROUP_NAME_MAX_CHARS} characters or fewer.`
  }
  return undefined
}

/** Generate the next available default section name (`New section`, `New section 2`, ...). */
export function nextDefaultBotGroupName(existingNames: readonly string[]): string {
  const taken = new Set(existingNames.map(normalizeBotGroupNameKey))
  if (!taken.has(normalizeBotGroupNameKey(BOT_GROUP_DEFAULT_NAME))) {
    return BOT_GROUP_DEFAULT_NAME
  }
  let suffix = 2
  while (taken.has(normalizeBotGroupNameKey(`${BOT_GROUP_DEFAULT_NAME} ${suffix}`))) {
    suffix++
  }
  return `${BOT_GROUP_DEFAULT_NAME} ${suffix}`
}

/** Sort custom bot sections deterministically by user-defined `position`, then `createdAt`, then `id`. */
export function sortBotGroups(groups: readonly BotGroup[]): BotGroup[] {
  return [...groups].sort((a, b) => {
    if (a.position !== b.position) return a.position - b.position
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt
    return a.id.localeCompare(b.id)
  })
}

/** Compute the reordered custom section ID list when moving `groupId` one slot up or down, or `null` if unchanged. */
export function moveBotGroupInOrder(
  groups: readonly Pick<BotGroup, 'id' | 'position' | 'createdAt'>[],
  groupId: string,
  direction: 'up' | 'down',
): string[] | null {
  const ordered = [...groups].sort((a, b) => {
    if (a.position !== b.position) return a.position - b.position
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt
    return a.id.localeCompare(b.id)
  })
  const idx = ordered.findIndex((group) => group.id === groupId)
  if (idx < 0) return null
  const nextIdx = direction === 'up' ? idx - 1 : idx + 1
  if (nextIdx < 0 || nextIdx >= ordered.length) return null
  const ids = ordered.map((group) => group.id)
  const [moved] = ids.splice(idx, 1)
  ids.splice(nextIdx, 0, moved)
  return ids
}

/** Compute the reordered custom section ID list when dragging `sourceGroupId` before/after `targetGroupId`, or `null` if unchanged. */
export function reorderBotGroupIds(
  groups: readonly Pick<BotGroup, 'id' | 'position' | 'createdAt'>[],
  sourceGroupId: string,
  targetGroupId: string,
  placement: 'before' | 'after',
): string[] | null {
  if (sourceGroupId === targetGroupId) return null
  const ordered = [...groups].sort((a, b) => {
    if (a.position !== b.position) return a.position - b.position
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt
    return a.id.localeCompare(b.id)
  })
  const ids = ordered.map((group) => group.id)
  const fromIdx = ids.indexOf(sourceGroupId)
  const targetIdx = ids.indexOf(targetGroupId)
  if (fromIdx < 0 || targetIdx < 0) return null
  const [moved] = ids.splice(fromIdx, 1)
  const adjustedTarget = ids.indexOf(targetGroupId)
  const insertAt = placement === 'before' ? adjustedTarget : adjustedTarget + 1
  ids.splice(insertAt, 0, moved)
  if (ids.every((id, index) => id === ordered[index].id)) return null
  return ids
}

/** Whether a bot is effectively pinned for UI list ordering (sub-bots can never be pinned). */
export function isEffectivelyPinnedBot(bot: Pick<BotSummary, 'pinned' | 'parentBotId'>): boolean {
  return bot.pinned === true && bot.parentBotId === null
}

/** Where a sub-bot conversation was opened from (used for origin-aware narrow/mobile Back navigation). */
export type SubBotEntryOrigin = 'list' | 'members'

/** Recency-only comparator (`COALESCE(lastMessageAt, createdAt) DESC, updatedAt DESC, createdAt DESC`), ignoring `pinned`. */
export function compareBotsByRecency<
  T extends Pick<BotSummary, 'lastMessageAt' | 'createdAt' | 'updatedAt'>,
>(a: T, b: T): number {
  const aRecency = a.lastMessageAt ?? a.createdAt
  const bRecency = b.lastMessageAt ?? b.createdAt
  if (aRecency !== bRecency) return bRecency - aRecency
  if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt
  return b.createdAt - a.createdAt
}

/**
 * Sort bot summaries for the Bots sidebar list: pinned top-level bots first,
 * then all other bots, preserving existing recency ordering
 * (`COALESCE(lastMessageAt, createdAt) DESC, updatedAt DESC, createdAt DESC`)
 * within each group.
 */
export function sortBotSummariesForList<
  T extends Pick<BotSummary, 'pinned' | 'parentBotId' | 'lastMessageAt' | 'createdAt' | 'updatedAt'>,
>(bots: readonly T[]): T[] {
  return [...bots].sort((a, b) => {
    const aPinned = isEffectivelyPinnedBot(a) ? 1 : 0
    const bPinned = isEffectivelyPinnedBot(b) ? 1 : 0
    if (aPinned !== bPinned) return bPinned - aPinned
    return compareBotsByRecency(a, b)
  })
}

export type BotRenderSectionKind = 'pinned' | 'custom' | 'ungrouped'

export interface BotRenderDestination {
  kind: BotRenderSectionKind
  id: string
  /** Root ancestor bot ID when the bot is a parent-owned sub-bot, otherwise `null`. */
  ownerBotId: string | null
}

type GroupableBotSummary = Pick<
  BotSummary,
  | 'id'
  | 'name'
  | 'parentBotId'
  | 'groupId'
  | 'pinned'
  | 'lastMessageAt'
  | 'createdAt'
  | 'updatedAt'
  | 'unread'
  | 'busy'
  | 'compacting'
  | 'waitingApproval'
> & {
  activeTasks?: BotActiveTasksSummary | null
}

/**
 * Resolve the root top-level ancestor bot ID (`parentBotId === null`) for a sub-bot.
 * Returns `null` for top-level bots, missing bots, orphaned sub-bots whose ancestor is missing,
 * or malformed cycles that never reach a top-level root.
 */
export function resolveBotRootParentId<T extends Pick<BotSummary, 'id' | 'parentBotId'>>(
  botId: string,
  botsById: ReadonlyMap<string, T>,
): string | null {
  const bot = botsById.get(botId)
  if (!bot || bot.parentBotId === null) return null
  const visited = new Set<string>([bot.id])
  let cursor: T = bot
  while (cursor.parentBotId !== null && !visited.has(cursor.parentBotId)) {
    const parent = botsById.get(cursor.parentBotId)
    if (!parent) return null
    visited.add(parent.id)
    cursor = parent
  }
  if (cursor.id !== bot.id && cursor.parentBotId === null) {
    return cursor.id
  }
  return null
}

/**
 * Derive the rendered section destination (`Pinned`, custom section, or `Ungrouped`)
 * for any bot from `groupId`, `pinned`, and `parentBotId`.
 *
 * - Pinned top-level bots render only in `Pinned` while retaining their `groupId`.
 * - Sub-bots follow their root parent bot's section destination.
 * - Unpinned top-level bots with an unknown/deleted `groupId` fall back to `Ungrouped`.
 */
export function resolveBotRenderDestination<
  T extends Pick<BotSummary, 'id' | 'parentBotId' | 'groupId' | 'pinned'>,
>(
  bot: T,
  botsById: ReadonlyMap<string, T>,
  customGroupIds: ReadonlySet<string>,
): BotRenderDestination {
  let effective: T = bot
  let ownerBotId: string | null = null
  if (bot.parentBotId !== null) {
    const visited = new Set<string>([bot.id])
    let cursor: T | undefined = bot
    while (cursor && cursor.parentBotId !== null && !visited.has(cursor.parentBotId)) {
      const parent = botsById.get(cursor.parentBotId)
      if (!parent) break
      visited.add(parent.id)
      cursor = parent
      ownerBotId = parent.id
    }
    if (cursor && cursor.id !== bot.id) {
      effective = cursor
    } else {
      return { kind: 'ungrouped', id: BUILTIN_BOT_GROUP_UNGROUPED, ownerBotId: null }
    }
  }
  if (isEffectivelyPinnedBot(effective)) {
    return { kind: 'pinned', id: BUILTIN_BOT_GROUP_PINNED, ownerBotId }
  }
  if (effective.parentBotId === null && effective.groupId && customGroupIds.has(effective.groupId)) {
    return { kind: 'custom', id: effective.groupId, ownerBotId }
  }
  return { kind: 'ungrouped', id: BUILTIN_BOT_GROUP_UNGROUPED, ownerBotId }
}

/** Precomputed aggregate activity across a top-level bot's live sub-bots. */
export interface BotChildActivitySummary {
  count: number
  unreadCount: number
  hasBusy: boolean
  hasWaitingApproval: boolean
  activeTaskCount: number
}

export const EMPTY_BOT_CHILD_ACTIVITY: BotChildActivitySummary = {
  count: 0,
  unreadCount: 0,
  hasBusy: false,
  hasWaitingApproval: false,
  activeTaskCount: 0,
}

export interface BotRenderRow<T extends GroupableBotSummary> {
  bot: T
  /** 0 for top-level bots; 1+ for parent-owned sub-bots rendered directly beneath their parent. */
  depth: number
  /** Parent bot display name for sub-bots (for preserving the parent attribution badge). */
  parentName: string | null
  /** Ordered live sub-bot rows attached under this top-level bot (empty for sub-bots and solo top-level bots). */
  children: BotRenderRow<T>[]
  /** Precomputed aggregate activity across `children` (all zeroes when `children` is empty). */
  childActivity: BotChildActivitySummary
}

export interface BotRenderSection<T extends GroupableBotSummary> {
  id: string
  kind: BotRenderSectionKind
  builtin: BuiltinBotGroupId | null
  name: string
  collapsed: boolean
  group: BotGroup | null
  /** Top-level bot rows in this section (each carrying its own `children` and `childActivity`). */
  rows: BotRenderRow<T>[]
  /** Number of top-level bots currently displayed inside this section. */
  topLevelCount: number
  /** Total displayed bot rows inside this section (including parent-owned sub-bots). */
  totalBotCount: number
  /** Number of top-level bots assigned to this custom section (including pinned ones currently displayed in Pinned). */
  assignedCount: number
  /** Aggregated unread count across all bots (including sub-bots) in this section. */
  unreadCount: number
  /** True if any bot (including sub-bots) in this section is busy or compacting. */
  hasBusy: boolean
  /** True if any bot (including sub-bots) in this section is waiting for approval. */
  hasWaitingApproval: boolean
}

export interface BotListViewModel<T extends GroupableBotSummary> {
  /** True when no custom sections exist and no top-level bot is pinned (preserve today's flat headerless list). */
  isFlat: boolean
  /** Flat sorted top-level bots used when `isFlat === true` (retained for compatibility). */
  flatBots: T[]
  /** Flat sorted top-level render rows (with `children` and `childActivity`) used when `isFlat === true`. */
  flatRows: BotRenderRow<T>[]
  /** Ordered sections (`Pinned` -> custom sections -> `Ungrouped`) used when `isFlat === false`. */
  sections: BotRenderSection<T>[]
}

/**
 * Shared single-source view-model derivation for both desktop and remote-web Bots lists.
 *
 * Each top-level bot (`parentBotId === null`) carries its ordered live sub-bots in
 * `row.children` (sorted by recency, ignoring `pinned`) and precomputed `row.childActivity`.
 * Section rows stay top-level only (`section.topLevelCount`) while `section.unreadCount`,
 * `section.hasBusy`, and `section.hasWaitingApproval` aggregate both top-level bots and
 * their sub-bots. Legacy nested sub-bots attach flat under their resolved root ancestor;
 * orphaned sub-bots whose parent is missing are safely omitted.
 */
export function buildBotListViewModel<T extends GroupableBotSummary>(
  bots: readonly T[],
  groups: readonly BotGroup[],
  builtinGroupCollapsed: BotBuiltinGroupCollapseState = defaultBotBuiltinGroupCollapseState(),
): BotListViewModel<T> {
  const topLevelBots = bots.filter((bot) => bot.parentBotId === null)
  const sortedGroups = sortBotGroups(groups)
  const sortedBots = sortBotSummariesForList(topLevelBots)
  const hasPinnedTopLevel = sortedBots.some(isEffectivelyPinnedBot)
  const hasCustomGroups = sortedGroups.length > 0

  const allBotsById = new Map<string, T>()
  for (const bot of bots) {
    allBotsById.set(bot.id, bot)
  }
  const topLevelById = new Map<string, T>()
  for (const bot of sortedBots) {
    topLevelById.set(bot.id, bot)
  }
  const customGroupIds = new Set(sortedGroups.map((group) => group.id))

  const childrenByRootId = new Map<string, T[]>()
  for (const bot of bots) {
    if (bot.parentBotId === null) continue
    const dest = resolveBotRenderDestination(bot, allBotsById, customGroupIds)
    if (!dest.ownerBotId || !topLevelById.has(dest.ownerBotId)) continue
    const existing = childrenByRootId.get(dest.ownerBotId)
    if (existing) existing.push(bot)
    else childrenByRootId.set(dest.ownerBotId, [bot])
  }

  const topLevelRows: BotRenderRow<T>[] = sortedBots.map((root) => {
    const rawChildren = childrenByRootId.get(root.id)
    if (!rawChildren || rawChildren.length === 0) {
      return {
        bot: root,
        depth: 0,
        parentName: null,
        children: [],
        childActivity: EMPTY_BOT_CHILD_ACTIVITY,
      }
    }
    const sortedChildren = [...rawChildren].sort(compareBotsByRecency)
    let unreadCount = 0
    let hasBusy = false
    let hasWaitingApproval = false
    let activeTaskCount = 0
    const childRows: BotRenderRow<T>[] = sortedChildren.map((child) => {
      unreadCount += Math.max(0, child.unread || 0)
      if (child.busy || child.compacting) hasBusy = true
      if (child.waitingApproval) hasWaitingApproval = true
      activeTaskCount += Math.max(0, child.activeTasks?.activeCount ?? 0)
      const directParentName =
        (child.parentBotId ? allBotsById.get(child.parentBotId)?.name : null) ?? root.name
      return {
        bot: child,
        depth: 1,
        parentName: directParentName,
        children: [],
        childActivity: EMPTY_BOT_CHILD_ACTIVITY,
      }
    })
    return {
      bot: root,
      depth: 0,
      parentName: null,
      children: childRows,
      childActivity: {
        count: childRows.length,
        unreadCount,
        hasBusy,
        hasWaitingApproval,
        activeTaskCount,
      },
    }
  })

  if (!hasCustomGroups && !hasPinnedTopLevel) {
    return {
      isFlat: true,
      flatBots: sortedBots,
      flatRows: topLevelRows,
      sections: [],
    }
  }

  const pinnedRows: BotRenderRow<T>[] = []
  const customRowsById = new Map<string, BotRenderRow<T>[]>()
  const assignedCountByGroupId = new Map<string, number>()
  for (const group of sortedGroups) {
    customRowsById.set(group.id, [])
    assignedCountByGroupId.set(group.id, 0)
  }
  const ungroupedRows: BotRenderRow<T>[] = []

  for (const bot of sortedBots) {
    if (bot.groupId && customGroupIds.has(bot.groupId)) {
      assignedCountByGroupId.set(bot.groupId, (assignedCountByGroupId.get(bot.groupId) ?? 0) + 1)
    }
  }

  for (const row of topLevelRows) {
    const dest = resolveBotRenderDestination(row.bot, allBotsById, customGroupIds)
    if (dest.kind === 'pinned') {
      pinnedRows.push(row)
    } else if (dest.kind === 'custom') {
      customRowsById.get(dest.id)?.push(row)
    } else {
      ungroupedRows.push(row)
    }
  }

  const makeSection = (
    params: {
      id: string
      kind: BotRenderSectionKind
      builtin: BuiltinBotGroupId | null
      name: string
      collapsed: boolean
      group: BotGroup | null
      rows: BotRenderRow<T>[]
      assignedCount: number
    },
  ): BotRenderSection<T> => {
    let unreadCount = 0
    let hasBusy = false
    let hasWaitingApproval = false
    let topLevelCount = 0
    let totalBotCount = 0
    for (const row of params.rows) {
      if (row.depth === 0) topLevelCount++
      totalBotCount += 1 + row.children.length
      unreadCount += Math.max(0, row.bot.unread || 0) + row.childActivity.unreadCount
      if (row.bot.busy || row.bot.compacting || row.childActivity.hasBusy) hasBusy = true
      if (row.bot.waitingApproval || row.childActivity.hasWaitingApproval) hasWaitingApproval = true
    }
    return {
      ...params,
      topLevelCount,
      totalBotCount,
      unreadCount,
      hasBusy,
      hasWaitingApproval,
    }
  }

  const sections: BotRenderSection<T>[] = []
  if (hasPinnedTopLevel) {
    sections.push(
      makeSection({
        id: BUILTIN_BOT_GROUP_PINNED,
        kind: 'pinned',
        builtin: BUILTIN_BOT_GROUP_PINNED,
        name: 'Pinned',
        collapsed: builtinGroupCollapsed.pinned,
        group: null,
        rows: pinnedRows,
        assignedCount: pinnedRows.filter((row) => row.depth === 0).length,
      }),
    )
  }
  for (const group of sortedGroups) {
    const rows = customRowsById.get(group.id) ?? []
    sections.push(
      makeSection({
        id: group.id,
        kind: 'custom',
        builtin: null,
        name: group.name,
        collapsed: group.collapsed,
        group,
        rows,
        assignedCount: assignedCountByGroupId.get(group.id) ?? 0,
      }),
    )
  }
  sections.push(
    makeSection({
      id: BUILTIN_BOT_GROUP_UNGROUPED,
      kind: 'ungrouped',
      builtin: BUILTIN_BOT_GROUP_UNGROUPED,
      name: 'Ungrouped',
      collapsed: builtinGroupCollapsed.ungrouped,
      group: null,
      rows: ungroupedRows,
      assignedCount: ungroupedRows.filter((row) => row.depth === 0).length,
    }),
  )

  return {
    isFlat: false,
    flatBots: sortedBots,
    flatRows: topLevelRows,
    sections,
  }
}

export type BotsDatabaseDegradedReason = 'newer-version' | 'migration-failed' | 'corrupt' | 'open-failed'

export interface BotsDatabaseDegradedInfo {
  reason: BotsDatabaseDegradedReason
  message: string
  currentVersion?: number
  maxKnownVersion?: number
  quarantinePath?: string
}

export interface BotListInfo {
  bots: BotSummary[]
  /** Ordered custom bot sections for the active profile. */
  groups: BotGroup[]
  /** Persisted collapsed state for the built-in Pinned and Ungrouped sections. */
  builtinGroupCollapsed: BotBuiltinGroupCollapseState
  defaultModel: AgentModelInfo | null
  defaultReasoningEffort: AiReasoningEffort
  models: AgentModelInfo[]
  /** Available CLI harnesses for CLI-agent-backed bots (v1: Antigravity CLI). */
  cliHarnesses?: BotCliHarnessInfo[]
  /** Present when `bots.sqlite` entered degraded mode and writes are disabled. */
  degraded?: BotsDatabaseDegradedInfo | null
}

export const BOT_TRANSCRIPT_MIN_PAGE_SIZE = 1
export const BOT_TRANSCRIPT_DEFAULT_PAGE_SIZE = 100
export const BOT_TRANSCRIPT_MAX_PAGE_SIZE = 200
/** Default maximum number of transcript items retained in main-process memory per live bot session. */
export const BOT_LIVE_TRANSCRIPT_WINDOW_LIMIT = 200
/** Default idle duration (ms) after which an eligible idle live bot session is safely disposed. */
export const DEFAULT_BOT_IDLE_SESSION_DISPOSE_MS = 15 * 60 * 1_000
/** Default maximum number of concurrent live bot sessions retained in memory (LRU eviction of eligible idle sessions). */
export const DEFAULT_BOT_MAX_LIVE_SESSIONS = 8
/** Preview cap for settled tool outputs serialized in initial detail / transcript page payloads. */
export const BOT_TOOL_OUTPUT_PREVIEW_CHARS = 512
/** Preview cap for settled tool inputs serialized in initial detail / transcript page payloads. */
export const BOT_TOOL_INPUT_PREVIEW_CHARS = 600

/** Lightweight sub-view item counts returned in slim `BotDetail` payloads. */
export interface BotDetailCounts {
  attachments: number
  knowledge: number
  /** Effectively included profile Skill Library + external skills counted in `knowledge`. */
  sharedSkills?: number
  pins: number
  routines: number
  workflows?: number
  activeTasks?: number
}

/** Full persisted tool call arguments and output fetched on demand when expanding or copying a tool card. */
export interface BotToolOutputDetail {
  messageId: number
  toolCallId: string
  /** Original raw provider tool name when it differs from canonical tool name (e.g. `read_file` -> `read`). */
  rawToolName?: string
  /** Legacy or formatted display input when present. */
  input?: string
  /** Canonical raw JSON tool arguments (up to 262,144 characters), omitted for legacy rows. */
  rawArgs?: string
  /** True when canonical raw arguments were persisted for this tool call; false for legacy rows. */
  hasRawArgs?: boolean
  /** Exact total character count of original raw arguments (or display input for legacy rows). */
  inputTotalChars?: number
  /** True when persisted raw arguments exceeded the 262,144-character safety cap. */
  inputStorageTruncated?: boolean
  /** Full persisted tool output (up to 262,144 characters). */
  output: string
  /** Exact total character count of original tool output before any safety-cap truncation. */
  outputTotalChars?: number
  /** True when persisted tool output exceeded the 262,144-character safety cap. */
  outputStorageTruncated?: boolean
}

/** Keyset pagination cursor metadata for a bot's loaded transcript window. */
export interface BotTranscriptPageMeta {
  /** True when older persisted messages exist before `oldestMessageId`. */
  hasMore: boolean
  /** True when newer persisted messages exist after `newestMessageId` (e.g. viewing an older jump window). */
  hasNewer: boolean
  /** Oldest persisted SQLite message row ID in this page/window, or `null` when empty. */
  oldestMessageId: number | null
  /** Newest persisted SQLite message row ID in this page/window, or `null` when empty. */
  newestMessageId: number | null
  /** Number of persisted transcript items in this page/window. */
  loadedCount: number
}

export const EMPTY_BOT_TRANSCRIPT_PAGE_META: BotTranscriptPageMeta = {
  hasMore: false,
  hasNewer: false,
  oldestMessageId: null,
  newestMessageId: null,
  loadedCount: 0,
}

/** Query options for keyset-paginated transcript reads (`latest` or `beforeMessageId`). */
export interface BotTranscriptPageOptions {
  /** Return persisted items strictly older than this message ID (ordered ascending). */
  beforeMessageId?: number
  /** Bounded page size (default 100, clamped to 1..200). */
  limit?: number
}

/** Query options for loading a bounded transcript window centered around a target message ID. */
export interface BotTranscriptAroundOptions {
  /** Bounded window size (default 100, clamped to 1..200). */
  limit?: number
}

/** Paginated transcript slice returned by Desktop IPC and Remote Web APIs. */
export interface BotTranscriptPageResult {
  items: AgentTranscriptItem[]
  page: BotTranscriptPageMeta
  /** Live session busy state when the returned window reaches the live tail (`hasNewer === false`). */
  busy?: boolean
  activityStartedAt?: number
  queued?: AgentQueuedMessage[]
  /** Minimal lightweight attachment metadata for attachment IDs referenced by this page or queued items. */
  referencedAttachments?: BotAttachmentRecord[]
  /** Pinned message entries whose messageId appears in this page. */
  referencedPins?: BotMessagePin[]
}

/** Client-side per-bot transcript pagination state held by Desktop and Remote Web stores. */
export interface BotTranscriptPaginationState extends BotTranscriptPageMeta {
  loadingOlder: boolean
  loadingAround: boolean
  loadingLatest: boolean
  error: string | null
  /** True when live streaming/message events arrived while viewing a detached historical window (`hasNewer === true`). */
  liveUpdatesPending: boolean
  /** Monotonic counter incremented only when older items are actually prepended (`addedCount > 0`). */
  prependSeq: number
}

/** Clamp a requested transcript page size to `[1, BOT_TRANSCRIPT_MAX_PAGE_SIZE]`. */
export function clampTranscriptPageLimit(limit?: number): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) {
    return BOT_TRANSCRIPT_DEFAULT_PAGE_SIZE
  }
  const rounded = Math.floor(limit)
  if (rounded < BOT_TRANSCRIPT_MIN_PAGE_SIZE) return BOT_TRANSCRIPT_MIN_PAGE_SIZE
  if (rounded > BOT_TRANSCRIPT_MAX_PAGE_SIZE) return BOT_TRANSCRIPT_MAX_PAGE_SIZE
  return rounded
}

function parsePositiveIntId(raw: string | undefined): number | null {
  if (!raw || !/^\d+$/.test(raw)) return null
  const num = Number(raw)
  return Number.isSafeInteger(num) && num > 0 ? num : null
}

/** Infer fallback pagination metadata from a transcript when a caller/mock omits `transcriptPage`. */
export function inferTranscriptPageMeta(transcript: AgentTranscript | null | undefined): BotTranscriptPageMeta {
  const items = transcript?.items ?? []
  if (items.length === 0) return { ...EMPTY_BOT_TRANSCRIPT_PAGE_META }
  let oldest: number | null = null
  let newest: number | null = null
  for (const item of items) {
    if (item.kind === 'user' || item.kind === 'assistant' || item.kind === 'notice' || item.kind === 'notification') {
      const id = parsePositiveIntId(item.id)
      if (id !== null) {
        if (oldest === null || id < oldest) oldest = id
        if (newest === null || id > newest) newest = id
      }
    }
  }
  return {
    hasMore: false,
    hasNewer: false,
    oldestMessageId: oldest,
    newestMessageId: newest,
    loadedCount: items.length,
  }
}

/** Build initial client pagination state from `BotDetail.transcriptPage` (or transcript fallback). */
export function initialBotTranscriptPaginationState(
  meta?: BotTranscriptPageMeta | null,
  transcript?: AgentTranscript | null,
): BotTranscriptPaginationState {
  const base = meta ?? inferTranscriptPageMeta(transcript)
  return {
    hasMore: Boolean(base.hasMore),
    hasNewer: Boolean(base.hasNewer),
    oldestMessageId: base.oldestMessageId ?? null,
    newestMessageId: base.newestMessageId ?? null,
    loadedCount: Math.max(0, Math.floor(base.loadedCount ?? 0)),
    loadingOlder: false,
    loadingAround: false,
    loadingLatest: false,
    error: null,
    liveUpdatesPending: false,
    prependSeq: 0,
  }
}

/** Stable deduplication key for a persisted transcript item, or `null` if unpersisted/keyless. */
export function transcriptItemDedupKey(item: AgentTranscriptItem): string | null {
  switch (item.kind) {
    case 'user':
      return item.id ? `user:${item.id}` : null
    case 'assistant':
      return item.id ? `assistant:${item.id}` : null
    case 'notice':
      return item.id ? `notice:${item.id}` : null
    case 'notification':
      return item.id ? `notification:${item.id}` : item.notificationId ? `notification:${item.notificationId}` : null
    case 'outgoing_bot_message':
      return item.id ? `outgoing:${item.id}` : item.toolCallId ? `outgoing:${item.toolCallId}` : null
    case 'outgoing_cli_agent_message':
      return item.id
        ? `outgoing-cli:${item.id}`
        : item.toolCallId
          ? `outgoing-cli:${item.toolCallId}`
          : null
    case 'tool':
      return item.id ? `tool:${item.id}` : null
    case 'approval':
      return item.requestId ? `approval:${item.requestId}` : null
  }
}

/**
 * Prepend older transcript items before `existing` without duplicating already-loaded items,
 * preserving exact object references of all items in `existing`.
 */
export function prependOlderTranscriptItems(
  existing: readonly AgentTranscriptItem[],
  older: readonly AgentTranscriptItem[],
): { items: AgentTranscriptItem[]; addedCount: number } {
  if (older.length === 0) {
    return { items: existing as AgentTranscriptItem[], addedCount: 0 }
  }
  const seen = new Set<string>()
  for (const item of existing) {
    const key = transcriptItemDedupKey(item)
    if (key) seen.add(key)
  }
  const toPrepend: AgentTranscriptItem[] = []
  for (const item of older) {
    const key = transcriptItemDedupKey(item)
    if (key) {
      if (seen.has(key)) continue
      seen.add(key)
    }
    toPrepend.push(item)
  }
  if (toPrepend.length === 0) {
    return { items: existing as AgentTranscriptItem[], addedCount: 0 }
  }
  const merged = [...toPrepend, ...existing]
  recordTranscriptItemsChange(merged, { kind: 'prepend', prev: existing, addedCount: toPrepend.length })
  return {
    items: merged,
    addedCount: toPrepend.length,
  }
}

/** Merge pagination metadata after prepending an older page into the current window. */
export function mergeOlderTranscriptPageState(
  current: BotTranscriptPaginationState,
  olderMeta: BotTranscriptPageMeta,
  addedCount: number,
  receivedCount: number,
): BotTranscriptPaginationState {
  const nextOldest =
    olderMeta.oldestMessageId !== null
      ? current.oldestMessageId === null
        ? olderMeta.oldestMessageId
        : Math.min(current.oldestMessageId, olderMeta.oldestMessageId)
      : current.oldestMessageId
  const nextNewest =
    current.newestMessageId !== null ? current.newestMessageId : olderMeta.newestMessageId
  return {
    ...current,
    hasMore: receivedCount === 0 ? false : Boolean(olderMeta.hasMore),
    oldestMessageId: nextOldest,
    newestMessageId: nextNewest,
    loadedCount: current.loadedCount + addedCount,
    loadingOlder: false,
    error: null,
    prependSeq: addedCount > 0 ? current.prependSeq + 1 : current.prependSeq,
  }
}

/** Advance pagination cursors when live persisted events append to an anchored latest window (`hasNewer === false`). */
export function applyLiveEventsToPaginationState(
  current: BotTranscriptPaginationState,
  events: readonly AgentChatEvent[],
  existingItemCount?: number,
): BotTranscriptPaginationState {
  let oldest = current.oldestMessageId
  let newest = current.newestMessageId
  let changed = false
  for (const event of events) {
    if (
      event.type === 'user' ||
      event.type === 'message_end' ||
      event.type === 'notice' ||
      event.type === 'notification' ||
      event.type === 'outgoing_bot_message' ||
      event.type === 'outgoing_cli_agent_message'
    ) {
      const id = parsePositiveIntId(event.messageId)
      if (id !== null) {
        if (oldest === null || id < oldest) {
          oldest = id
          changed = true
        }
        if (newest === null || id > newest) {
          newest = id
          changed = true
        }
      }
    }
  }
  const nextLoadedCount =
    existingItemCount !== undefined && existingItemCount > current.loadedCount
      ? existingItemCount
      : current.loadedCount
  if (!changed && nextLoadedCount === current.loadedCount) return current
  return {
    ...current,
    oldestMessageId: oldest,
    newestMessageId: newest,
    loadedCount: nextLoadedCount,
  }
}

/** Check whether a target persisted message ID is present in the currently loaded transcript window. */
export function transcriptHasMessageId(
  transcript: AgentTranscript | null | undefined,
  messageId: string | number,
): boolean {
  if (!transcript || transcript.items.length === 0) return false
  const target = String(messageId)
  if (!target) return false
  for (const item of transcript.items) {
    if (
      (item.kind === 'user' ||
        item.kind === 'assistant' ||
        item.kind === 'notice' ||
        item.kind === 'notification' ||
        item.kind === 'outgoing_bot_message' ||
        item.kind === 'outgoing_cli_agent_message') &&
      item.id === target
    ) {
      return true
    }
  }
  return false
}

/** Collect all unique durable `attachmentId` values referenced by transcript items and queued entries. */
export function collectReferencedAttachmentIds(
  items: readonly AgentTranscriptItem[],
  queued?: readonly AgentQueuedMessage[],
): string[] {
  const ids = new Set<string>()
  for (const item of items) {
    if (
      (item.kind === 'user' || item.kind === 'assistant' || item.kind === 'outgoing_bot_message') &&
      item.attachments?.length
    ) {
      for (const att of item.attachments) {
        if (att.attachmentId) ids.add(att.attachmentId)
      }
    }
  }
  if (queued?.length) {
    for (const q of queued) {
      if (!q.attachments?.length) continue
      for (const att of q.attachments) {
        if (att.attachmentId) ids.add(att.attachmentId)
      }
    }
  }
  return [...ids]
}

/** Collect all unique positive integer message IDs present on pinnable text items in a page. */
export function collectPageMessageIds(items: readonly AgentTranscriptItem[]): number[] {
  const ids = new Set<number>()
  for (const item of items) {
    if (
      item.kind === 'user' ||
      item.kind === 'assistant' ||
      item.kind === 'outgoing_bot_message' ||
      item.kind === 'outgoing_cli_agent_message'
    ) {
      const id = parsePositiveIntId(item.id)
      if (id !== null) ids.add(id)
    }
  }
  return [...ids]
}

function stripInlineBase64FromAttachments(
  attachments: readonly NonNullable<Extract<AgentTranscriptItem, { kind: 'user' }>['attachments']>[number][],
): NonNullable<Extract<AgentTranscriptItem, { kind: 'user' }>['attachments']> {
  let changed = false
  const next = attachments.map((att) => {
    const hasBase64Image = typeof att.image === 'string' && att.image.startsWith('data:')
    const hasBase64Thumb = typeof att.thumbnailUrl === 'string' && att.thumbnailUrl.startsWith('data:')
    if (!hasBase64Image && !hasBase64Thumb) return att
    changed = true
    const copy = { ...att }
    if (hasBase64Image) delete copy.image
    if (hasBase64Thumb) delete copy.thumbnailUrl
    return copy
  })
  return changed ? next : [...attachments]
}

/**
 * Compact transcript items for initial detail / paginated transport payloads:
 * - Strips any base64 `data:` blobs from attachment chips (thumbnails/media stream via protocol/HTTP endpoints).
 * - Truncates large settled tool outputs (and inputs) to bounded previews while preserving `messageId` and
 *   total character counts for on-demand full expansion.
 * - Preserves exact references for items that do not require compaction.
 */
export function compactTranscriptItemsForPayload(
  items: readonly AgentTranscriptItem[],
  resolveRowId?: ReadonlyMap<number, number> | ((item: AgentTranscriptItem, index: number) => number | undefined),
  options?: {
    maxToolOutputChars?: number
    maxToolInputChars?: number
  },
): AgentTranscriptItem[] {
  const maxOutput = Math.max(32, Math.floor(options?.maxToolOutputChars ?? BOT_TOOL_OUTPUT_PREVIEW_CHARS))
  const maxInput = Math.max(32, Math.floor(options?.maxToolInputChars ?? BOT_TOOL_INPUT_PREVIEW_CHARS))
  let changed = false

  const compacted = items.map((item, index) => {
    if (
      (item.kind === 'user' || item.kind === 'assistant' || item.kind === 'outgoing_bot_message') &&
      item.attachments?.length
    ) {
      const hasBase64 = item.attachments.some(
        (att) =>
          (typeof att.image === 'string' && att.image.startsWith('data:')) ||
          (typeof att.thumbnailUrl === 'string' && att.thumbnailUrl.startsWith('data:')),
      )
      if (hasBase64) {
        changed = true
        return { ...item, attachments: stripInlineBase64FromAttachments(item.attachments) }
      }
      return item
    }

    if (item.kind === 'tool') {
      const waitingApproval = item.approval?.answer === 'pending'
      const rowId =
        typeof resolveRowId === 'function'
          ? resolveRowId(item, index)
          : resolveRowId instanceof Map
            ? resolveRowId.get(index)
            : parsePositiveIntId(item.messageId) ?? undefined
      const messageIdStr = item.messageId ?? (rowId !== undefined ? String(rowId) : undefined)
      const hasInlineRawArgs = item.rawArgs !== undefined
      const hasRawArgsFlag = hasInlineRawArgs || item.hasRawArgs === true
      const rawArgsTotalChars = item.rawArgsTotalChars ?? (hasInlineRawArgs ? item.rawArgs!.length : undefined)

      // Strip full rawArgs from any persisted tool item in transport payloads; keep bounded preview + metadata.
      const canCompactOutput = item.status !== 'running' && !waitingApproval
      const shouldTruncateOutput =
        canCompactOutput && Boolean(messageIdStr) && !item.outputTruncated && item.output.length > maxOutput
      const shouldTruncateDisplayInput =
        Boolean(messageIdStr) &&
        !item.inputTruncated &&
        typeof item.input === 'string' &&
        item.input.length > maxInput
      const shouldStripRawArgs = Boolean(messageIdStr) && hasInlineRawArgs
      const shouldMarkRawArgsFetchable = Boolean(messageIdStr) && hasRawArgsFlag && !item.inputTruncated

      if (
        !shouldTruncateOutput &&
        !shouldTruncateDisplayInput &&
        !shouldStripRawArgs &&
        !shouldMarkRawArgsFetchable &&
        (item.messageId === messageIdStr || !messageIdStr)
      ) {
        return item
      }

      changed = true
      const { rawArgs: _strippedRawArgs, ...rest } = item
      const nextInputTotalChars =
        rawArgsTotalChars ??
        (shouldTruncateDisplayInput && item.input ? item.input.length : item.inputTotalChars)
      const nextOutputTotalChars = item.outputTotalChars ?? item.output.length
      return {
        ...rest,
        ...(messageIdStr ? { messageId: messageIdStr } : {}),
        ...(hasRawArgsFlag ? { hasRawArgs: true } : {}),
        ...(rawArgsTotalChars !== undefined ? { rawArgsTotalChars } : {}),
        ...(shouldTruncateDisplayInput && item.input
          ? {
              input: `${item.input.slice(0, maxInput).trimEnd()}…`,
            }
          : {}),
        ...(shouldTruncateDisplayInput || shouldStripRawArgs || shouldMarkRawArgsFetchable
          ? {
              inputTruncated: true,
              ...(nextInputTotalChars !== undefined ? { inputTotalChars: nextInputTotalChars } : {}),
            }
          : {}),
        ...(shouldTruncateOutput
          ? {
              output: `${item.output.slice(0, maxOutput).trimEnd()}…`,
              outputTruncated: true,
              outputTotalChars: nextOutputTotalChars,
            }
          : {}),
      }
    }

    return item
  })

  return changed ? compacted : (items as AgentTranscriptItem[])
}

/**
 * Compact a live `tool_start` / `tool_end` event before broadcasting over IPC or Remote Web SSE
 * so bounded previews are sent in real time while full raw arguments / full output remain in SQLite
 * and are fetched on demand via `getToolOutput`.
 */
export function compactToolEventForTransport(
  event: AgentChatEvent,
  messageId?: string,
  options?: {
    maxToolOutputChars?: number
    maxToolInputChars?: number
  },
): AgentChatEvent {
  const maxOutput = Math.max(32, Math.floor(options?.maxToolOutputChars ?? BOT_TOOL_OUTPUT_PREVIEW_CHARS))
  const maxInput = Math.max(32, Math.floor(options?.maxToolInputChars ?? BOT_TOOL_INPUT_PREVIEW_CHARS))

  if (event.type === 'tool_start') {
    const resolvedMessageId = messageId ?? event.messageId
    if (!resolvedMessageId) return event
    const hasInlineRawArgs = event.rawArgs !== undefined
    const hasRawArgsFlag = hasInlineRawArgs || event.hasRawArgs === true
    const rawArgsTotalChars = event.rawArgsTotalChars ?? (hasInlineRawArgs ? event.rawArgs!.length : undefined)
    const shouldTruncateInput = typeof event.input === 'string' && event.input.length > maxInput
    const shouldMarkInputTruncated = hasRawArgsFlag || shouldTruncateInput || Boolean(event.inputTruncated)
    const { rawArgs: _strippedRawArgs, ...rest } = event
    const nextInputTotalChars =
      rawArgsTotalChars ??
      (shouldTruncateInput && event.input ? event.input.length : event.inputTotalChars)
    return {
      ...rest,
      messageId: resolvedMessageId,
      ...(hasRawArgsFlag ? { hasRawArgs: true } : {}),
      ...(rawArgsTotalChars !== undefined ? { rawArgsTotalChars } : {}),
      ...(shouldTruncateInput && event.input
        ? { input: `${event.input.slice(0, maxInput).trimEnd()}…` }
        : {}),
      ...(shouldMarkInputTruncated
        ? {
            inputTruncated: true,
            ...(nextInputTotalChars !== undefined ? { inputTotalChars: nextInputTotalChars } : {}),
          }
        : {}),
    }
  }

  if (event.type === 'tool_end') {
    const resolvedMessageId = messageId ?? event.messageId
    if (!resolvedMessageId) return event
    const shouldTruncateOutput = !event.outputTruncated && event.output.length > maxOutput
    const totalChars = event.outputTotalChars ?? event.output.length
    if (!shouldTruncateOutput && event.messageId === resolvedMessageId) {
      return event
    }
    return {
      ...event,
      messageId: resolvedMessageId,
      ...(shouldTruncateOutput
        ? {
            output: `${event.output.slice(0, maxOutput).trimEnd()}…`,
            outputTruncated: true,
            outputTotalChars: totalChars,
          }
        : {}),
    }
  }

  return event
}

export interface BotDetail {
  bot: BotSummary
  transcript: AgentTranscript
  /** Keyset pagination metadata for the initial latest transcript page in `transcript`. */
  transcriptPage?: BotTranscriptPageMeta
  model: AgentModelInfo | null
  reasoningEffort: AiReasoningEffort
  models: AgentModelInfo[]
  /** Lightweight counts for lazy-loaded sub-views (attachments, knowledge, pins, routines). */
  counts?: BotDetailCounts
  /** Newest pinned message preview for the compact chat pinned bar without loading all pins. */
  latestPin?: BotMessagePin | null
  /** Pinned message entries whose messageId appears in the loaded transcript page. */
  referencedPins?: BotMessagePin[]
  /** Minimal lightweight attachment metadata for attachmentIds referenced in the loaded transcript page / queued items. */
  referencedAttachments?: BotAttachmentRecord[]
  /** Stored attachment metadata for this bot (omitted by default; lazy-loaded when the Attachments sub-view opens). */
  attachments?: BotAttachmentRecord[]
  /** Saved knowledge entries (rules and skills) for this bot (omitted by default; lazy-loaded when Knowledge opens). */
  knowledge?: BotKnowledgeItem[]
  /** Saved rules for this bot (compatibility view; omitted by default). */
  rules?: BotRuleItem[]
  /** Pinned chat messages for this bot (omitted by default; lazy-loaded when the Pinned popover opens). */
  pins?: BotMessagePin[]
  /** Scheduled routines owned by this bot (omitted by default; lazy-loaded when Routines opens). */
  routines?: BotRoutine[]
}

export interface CreateBotInput {
  name: string
  about: string
  /** Optional editable behavior instructions rendered under `## Instructions` in `AGENTS.md`. */
  instructions?: string | null
  parentBotId?: string | null
  /** Implementation backend (`'pi'` default or `'cli-agent'`). */
  backend?: BotBackendKind
  /** CLI harness ID when `backend === 'cli-agent'` (v1: `'antigravity'`). */
  harnessId?: string | null
  /** Optional CLI model string when `backend === 'cli-agent'`. */
  cliModel?: string | null
  /** Optional CLI reasoning effort when `backend === 'cli-agent'`. */
  cliReasoningEffort?: string | null
  model?: AiModelRef | null
  reasoningEffort?: AiReasoningEffort | null
  settings?: BotSettingsPatch
  /** Optional explicit MCP server assignment; when omitted on a top-level bot, defaults from servers with `defaultForNewBots`. */
  mcpServers?: string[]
  /** Optional initial managed Skill Library skill IDs to include on creation (e.g. from owner template prefill). */
  librarySkillIds?: number[]
  /** Optional initial bot-local skills to seed on creation (text-only). */
  localSkills?: BotTemplateLocalSkill[]
  /** Optional initial ordered rules to seed on creation. */
  rules?: string[]
  /** Optional initial recurring cron routines to seed on creation. */
  routines?: BotTemplateRoutine[]
  /** Optional template provenance reference (main process authoritatively resolves templateName, templateRevision, templateInstantiatedAt, and snapshotDigest). */
  templateProvenance?: {
    templateId: string
    templateRevision?: number
    templateName?: string
    templateInstantiatedAt?: number
    snapshotDigest?: string
  } | null
  /** Optional explicit palette color ID; omitted values auto-assign the least-used color in the profile. */
  avatarColor?: BotAvatarColorId
  /** Optional explicit single-grapheme emoji; omitted values auto-assign the least-used curated emoji. */
  avatarEmoji?: string
}

export interface UpdateBotInput {
  name?: string
  about?: string
  /** Optional editable behavior instructions (`null`/empty clears). */
  instructions?: string | null
  /** Fixed at creation in v1; passing a different backend is rejected. */
  backend?: BotBackendKind
  /** Fixed at creation in v1; passing a different harness is rejected. */
  harnessId?: string | null
  /** Editable CLI model override for CLI-backed bots (`null`/empty = harness default). */
  cliModel?: string | null
  /** Editable CLI reasoning effort for CLI-backed bots (`null`/empty = omitted). */
  cliReasoningEffort?: string | null
  model?: AiModelRef | null
  reasoningEffort?: AiReasoningEffort | null
  settings?: BotSettingsPatch
  mcpServers?: string[]
  avatarKind?: BotAvatarKind
  avatarColor?: BotAvatarColorId
  avatarEmoji?: string
}

export interface BotPromptOptions {
  quote?: MessageQuote
  attachments?: AgentAttachment[]
  origin?: MessageOrigin
}

/** Valid bot IDs: lowercase ASCII letters, digits, and internal hyphens, starting and ending with alphanumeric. */
export const BOT_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/

export function isValidBotId(id: string): boolean {
  return id.length > 0 && id.length <= 64 && BOT_ID_PATTERN.test(id)
}

/** Validate basic non-empty and max-length constraints for a bot display name. */
export function botNameLengthError(name: string): string | undefined {
  const trimmed = name.trim()
  if (!trimmed) return 'Enter a name for the bot.'
  if (trimmed.length > 80) return 'Bot name must be 80 characters or fewer.'
  return undefined
}

/** Validate a bot's name before creation or update; returns an error message or undefined. */
export function botNameError(name: string): string | undefined {
  const lengthErr = botNameLengthError(name)
  if (lengthErr) return lengthErr
  const trimmed = name.trim()
  const derivedSlug = deriveBotNameSlug(trimmed)
  if (!derivedSlug) {
    return 'Bot name must include at least one ASCII letter or digit (a-z, 0-9) for team @<slug> mentions.'
  }
  if (isReservedTeamMemberSlug(derivedSlug)) {
    return `The name "@${derivedSlug}" is reserved for team broadcasts. Choose a different name.`
  }
  return undefined
}

/** One or two uppercase initials for a bot's circular avatar. */
export function botInitials(name: string): string {
  const words = name
    .trim()
    .split(/\s+/)
    .filter(Boolean)
  if (words.length === 0) return 'B'
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase()
  return `${words[0][0] ?? ''}${words[1][0] ?? ''}`.toUpperCase()
}

const AVATAR_TONES = ['var(--branch-0)', 'var(--branch-1)', 'var(--branch-2)', 'var(--branch-3)', 'var(--branch-4)', 'var(--branch-5)'] as const

/** Deterministic accent colour for a bot avatar, derived from its ID. */
export function botAvatarColor(id: string): string {
  let hash = 0
  for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) >>> 0
  return AVATAR_TONES[hash % AVATAR_TONES.length]
}

const YAML_SAFE_BARE = /^[A-Za-z0-9][A-Za-z0-9 ._/-]*[A-Za-z0-9]$|^[A-Za-z0-9]$/
const YAML_KEYWORDS = /^(?:true|false|yes|no|on|off|null|~|y|n|inf|nan|[+-]?\.inf|\.nan)$/i
const YAML_NUMBER = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+|0x[0-9a-f]+|0o[0-7]+)$/i
const YAML_ISO_DATE = /^\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}(?::\d{2})?.*)?$/

function formatYamlScalar(value: string): string {
  if (
    YAML_SAFE_BARE.test(value) &&
    !YAML_KEYWORDS.test(value) &&
    !YAML_NUMBER.test(value) &&
    !YAML_ISO_DATE.test(value) &&
    !value.includes(': ') &&
    !value.includes(' #')
  ) {
    return value
  }
  return JSON.stringify(value)
}

// eslint-disable-next-line no-control-regex
const SECTION_CONTROL_CHAR_STRIP = /[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g

function normalizeSectionNameForAgentsMd(section: string | null | undefined): string {
  if (typeof section !== 'string') return ''
  return section
    .replace(/[\r\n\u2028\u2029\t]+/g, ' ')
    .replace(SECTION_CONTROL_CHAR_STRIP, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function formatSectionNameForIntro(section: string): string {
  return section.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

export interface BotAgentsMdData {
  id: string
  name: string
  createdAt: number
  about: string
  instructions?: string | null
  homeDir?: string
  parentBotId?: string | null
  parentBotName?: string | null
  section?: string | null
  maxSubBotDepth?: number
  backend?: BotBackendKind
  cliHarnessId?: BotCliHarnessId | (string & {}) | null
  cliModel?: string | null
  cliReasoningEffort?: string | null
  model?: AiModelRef | null
  rules?: readonly BotPromptRule[]
  skills?: readonly BotPromptSkill[]
  userContext?: Partial<UserContextSettings>
  /** When true, includes a concise Admin access section describing admin_* profile tools. */
  adminAccess?: boolean
}

/**
 * Render a bot's generated `AGENTS.md` file from its SQLite record.
 * SQLite is the authoritative persistence store; this generated file is the bot's complete static instruction source.
 */
export function renderBotAgentsMd(bot: BotAgentsMdData): string {
  const created = new Date(bot.createdAt).toISOString().slice(0, 10)
  const parentId = bot.parentBotId?.trim() || ''
  const section = normalizeSectionNameForAgentsMd(bot.section)
  const isCliBot = bot.backend === 'cli-agent'
  const cliHarnessId = bot.cliHarnessId?.trim() || null
  const lines = ['---', `id: ${formatYamlScalar(bot.id)}`, `name: ${formatYamlScalar(bot.name.trim())}`, `created: ${created}`]
  if (parentId) {
    lines.push(`parent: ${formatYamlScalar(parentId)}`)
  }
  if (section) {
    lines.push(`section: ${formatYamlScalar(section)}`)
  }
  if (isCliBot) {
    lines.push(`backend: ${formatYamlScalar('cli-agent')}`)
    if (cliHarnessId) {
      lines.push(`harness: ${formatYamlScalar(cliHarnessId)}`)
    }
    if (bot.cliModel?.trim()) {
      lines.push(`cliModel: ${formatYamlScalar(bot.cliModel.trim())}`)
    }
    if (bot.cliReasoningEffort?.trim()) {
      lines.push(`cliReasoningEffort: ${formatYamlScalar(bot.cliReasoningEffort.trim())}`)
    }
  } else if (bot.model && bot.model.provider.trim() && bot.model.id.trim()) {
    lines.push(`model: { provider: ${formatYamlScalar(bot.model.provider.trim())}, id: ${formatYamlScalar(bot.model.id.trim())} }`)
  }
  lines.push('---')
  const intro = section
    ? `You are "${bot.name.trim()}", a persistent AI assistant inside opengit. You belong to the "${formatSectionNameForIntro(section)}" section.`
    : `You are "${bot.name.trim()}", a persistent AI assistant inside opengit.`
  const ownIdHandle = formatBotHandle(bot.id)
  const ownNameHandle = formatBotNameHandle(bot.name)
  const ownHandleLine =
    ownNameHandle && ownNameHandle !== ownIdHandle
      ? `Your handles are \`${ownNameHandle}\` (dynamic, follows your current name) and \`${ownIdHandle}\` (stable ID).`
      : `Your handle is \`${ownIdHandle}\` (stable ID).`
  const sections: string[] = [intro, ownHandleLine]
  if (bot.homeDir?.trim()) {
    sections.push(`Your dedicated home folder is ${bot.homeDir.trim()}.`)
  }
  const aboutBody = bot.about.replace(/\r\n/g, '\n')
  if (aboutBody) {
    const normalizedAbout = aboutBody.endsWith('\n') ? aboutBody.slice(0, -1) : aboutBody
    sections.push(`## About\n\n${normalizedAbout}`)
  }
  const instructionsRaw = typeof bot.instructions === 'string' ? bot.instructions.replace(/\r\n/g, '\n') : ''
  if (instructionsRaw.trim()) {
    const normalizedInstructions = instructionsRaw.endsWith('\n') ? instructionsRaw.slice(0, -1) : instructionsRaw
    sections.push(`## Instructions\n\n${normalizedInstructions}`)
  }
  const userContext = normalizeUserContextSettings(bot.userContext)
  const aboutUserLines = ['## About the user', '']
  if (userContext.name) {
    aboutUserLines.push(`- Name: ${userContext.name}`)
  }
  aboutUserLines.push(
    `- Timezone: ${userContext.timezone}`,
    '- Interpret dates and times in this timezone unless the user specifies another.',
  )
  if (userContext.aboutMe) {
    aboutUserLines.push('', userContext.aboutMe)
  }
  sections.push(aboutUserLines.join('\n'))
  sections.push(
    isCliBot
      ? `## Chat history\n\nYour mirrored conversation history is searchable via the \`bot_search_history\` and \`bot_read_message\` MCP tools.`
      : `## Chat history\n\nYour conversation history is stored in the \`${BOT_CHAT_HISTORY_FILENAME}\` file in your home folder.`,
  )
  sections.push(
    [
      '## Conversation history and rules',
      '',
      '- Older turns may be summarized to keep context compact; use `bot_search_history`/`bot_read_message` for earlier details.',
      '- Rules store stable cross-session context only (preferences, standing instructions, enduring constraints/conventions, recurring entities, reference facts). Use `add_rule` for concise, standalone statements for future unrelated sessions absent from issues/docs/attachments; never specs, plans, acceptance criteria, open questions, deliberation, or task details (skip if unsure). Listed under `## Rules`; revise in place (`list_rules`/`update_rule`) or delete (`remove_rule`).',
      '- Memory holds on-demand Markdown notes (never injected): `list_memories`/`get_memory`, `save_memory`/`remove_memory`/`list_memory_tags`/`manage_memory_tags`.',
      '- Skills listed under `## Skills`: `list_skills`, `get_skill`, `run_skill_script` (never shell), `add_skill`, `remove_skill`.',
    ].join('\n'),
  )
  sections.push(
    isCliBot
      ? [
          '## Attachments',
          '',
          '- Files under `attachments/` in your home folder appear in `<attachments-manifest>` (`id`, kind, MIME, size, `storedPath`).',
          '- Inspect `storedPath` natively or call `bot_read_attachment` for metadata/extracted text.',
        ].join('\n')
      : [
          '## Attachments',
          '',
          '- Files under `attachments/` in your home folder appear in `<attachments-manifest>` (`id`, path, MIME, size).',
          '- Document text is never auto-inlined unless it is a small plain-text file; read on demand.',
        ].join('\n'),
  )
  sections.push(
    parentId
      ? [
          '## Bot-to-bot messaging',
          '',
          '- Direct requests (`message_bot`, team leader or top-level peers, no team events): reply via `respond_to_message` or `{ noResponse: true }`; replies need no acknowledgement.',
          '- Teams: `post_team_message` (`@<slug>`/`@all` broadcast, `replyToSeq`), `respond_to_team_message` (`{ noResponse: true }`), `read_team`/`get_team_event`/`search_team`.',
        ].join('\n')
      : [
          '## Bot-to-bot messaging',
          '',
          '- Direct requests (`message_bot`, team members or top-level peers, no team events): reply via `respond_to_message` or `{ noResponse: true }`; replies need no acknowledgement.',
          '- Teams: `post_team_message` (`@<slug>`/`@all` broadcast, `replyToSeq`), `respond_to_team_message` (`{ noResponse: true }`), `read_team`/`get_team_event`/`search_team`.',
        ].join('\n'),
  )
  const subBotLines = [
    '## Team & sub-bots',
    '',
    parentId
      ? '- Flat teams (no nested sub-bots); discover members/top-level peers by search/section, inspect via `get_bot` (`@<id>` if ambiguous); `update_bot` is self-only. Boards: `list_team_boards`. Team turns record `bot.turn.settled` without auto-publishing.'
      : '- Flat teams (team leader; no nested sub-bots); discover by search/section, inspect via `get_bot` (`@<id>` if ambiguous), manage via `update_bot`/`botId`. Create members via `list_bot_templates` + `create_bot` with assigned `template` (no overrides). Boards: `list_team_boards`. Team turns record `bot.turn.settled` without auto-publishing.',
  ]
  if (parentId) {
    const parentName = bot.parentBotName?.trim()
    const parentIdHandle = formatBotHandle(parentId)
    const parentNameHandle = parentName ? formatBotNameHandle(parentName) : null
    const parentHandleSuffix =
      parentNameHandle && parentNameHandle !== parentIdHandle
        ? ` Leader handles: \`${parentNameHandle}\` / \`${parentIdHandle}\`.`
        : ` Leader handle: \`${parentIdHandle}\`.`
    subBotLines.push(
      '',
      parentName
        ? `You are a team member (sub-bot) of team leader "${parentName}" (id: ${parentId}). Direct-message your team leader or top-level peers (\`message_bot\`/\`respond_to_message\`); use \`post_team_message\`/\`read_team\` for team communication.${parentHandleSuffix}`
        : `You are a team member (sub-bot, leader id: ${parentId}). Direct-message your team leader or top-level peers (\`message_bot\`/\`respond_to_message\`); use \`post_team_message\`/\`read_team\` for team communication.${parentHandleSuffix}`,
    )
  }
  sections.push(subBotLines.join('\n'))
  const openGitToolsLines = [
    '## OpenGit tools',
    '',
    ...(isCliBot
      ? [
          cliHarnessId === 'antigravity'
            ? `- All OpenGit bot tools are exposed via the local \`${OPENGIT_ANTIGRAVITY_MCP_SERVER_NAME}\` MCP server (invoke via \`call_mcp_tool\` when lazy-loaded).`
            : '- All OpenGit bot tools are exposed via your local OpenGit MCP server (invoke via MCP when lazy-loaded).',
        ]
      : []),
    '- Tools: repos (`list_repositories`), PRs, issues, actions, workflows (`list_workflows`/`get_workflow`/`run_workflow`), jobs (`list_jobs`/`get_job`/`cancel_job`/`retry_job`), tasks (`list_tasks`/`get_task`/`cancel_task`), CLI agents (`watch_cli_agent` over polling).',
    '- CLI agents: call `list_cli_agent_templates`, then `start_cli_agent` with an assigned `template` ID (preferred) or unique name; raw harness/custom-command and per-call overrides are prohibited.',
  ]
  sections.push(openGitToolsLines.join('\n'))
  sections.push(
    [
      '## Scheduled routines',
      '',
      '- Schedule one-off/cron routines in user’s timezone; always finish with `complete_routine`.',
    ].join('\n'),
  )
  if (bot.adminAccess === true) {
    sections.push(
      [
        '## Admin access',
        '',
        '- The user has granted you profile **Admin access** (`admin_*` tools) to manage Bot templates, CLI Agent templates, text-only managed Skill Library skills (plus read-only external catalog/rescan), and profile MCP servers (including Pi per-bot MCP assignments and managed secret name listing).',
        '- Always reference secrets via `${secret:NAME}` placeholders (never raw secret literals or `!command` values in MCP `env`/`headers`/`oauth.clientSecret`); confirm destructive deletes explicitly; general bot CRUD/adminAccess changes, external/script-bearing skill mutations/inclusions, and OAuth browser sign-in remain owner-only.',
      ].join('\n'),
    )
  }
  const rulesSection = bot.rules?.length ? renderBotRulesSection(bot.rules) : ''
  if (rulesSection) {
    sections.push(rulesSection)
  }
  const skillsSection = bot.skills?.length ? renderBotSkillsSection(bot.skills) : ''
  if (skillsSection) {
    sections.push(skillsSection)
  }
  return `${lines.join('\n')}\n\n${sections.join('\n\n')}\n`
}

export interface ParsedBotAgentsMd {
  id: string
  name: string
  created: string
  parentBotId?: string
  section?: string
  model: AiModelRef | null
  about: string
}

/** Parse a generated `AGENTS.md` file back into its frontmatter and About section (accepts legacy `## Profile` files). */
export function parseBotAgentsMd(content: string): ParsedBotAgentsMd {
  const normalized = content.replace(/\r\n/g, '\n')
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(normalized)
  if (!match) {
    throw new Error('AGENTS.md is missing valid YAML frontmatter.')
  }
  const raw = parseYaml(match[1]) as Record<string, unknown> | null
  if (!raw || typeof raw !== 'object') {
    throw new Error('AGENTS.md frontmatter is not a YAML mapping.')
  }
  const id = typeof raw.id === 'string' ? raw.id : String(raw.id ?? '')
  const name = typeof raw.name === 'string' ? raw.name : String(raw.name ?? '')
  const created =
    raw.created instanceof Date
      ? raw.created.toISOString().slice(0, 10)
      : typeof raw.created === 'string'
        ? raw.created
        : String(raw.created ?? '')
  const parentBotId = typeof raw.parent === 'string' && raw.parent.trim() ? raw.parent.trim() : undefined
  const rawSection =
    raw.section instanceof Date
      ? raw.section.toISOString().slice(0, 10)
      : typeof raw.section === 'string'
        ? raw.section
        : typeof raw.section === 'number' || typeof raw.section === 'boolean'
          ? String(raw.section)
          : ''
  const section = normalizeSectionNameForAgentsMd(rawSection) || undefined
  let model: AiModelRef | null = null
  if (raw.model && typeof raw.model === 'object') {
    const m = raw.model as { provider?: unknown; id?: unknown }
    if (typeof m.provider === 'string' && typeof m.id === 'string' && m.provider.trim() && m.id.trim()) {
      model = { provider: m.provider.trim(), id: m.id.trim() }
    }
  }
  const rawBody = match[2]
  let about = ''
  const aboutUserHeading = /(?:^|\n)## About the user[ \t]*(?:\n|$)/.exec(rawBody)
  const aboutSearchScope = aboutUserHeading ? rawBody.slice(0, aboutUserHeading.index) : rawBody
  const aboutHeading =
    /(?:^|\n)## About[ \t]*(?:\n|$)/.exec(aboutSearchScope) ??
    /(?:^|\n)## Profile[ \t]*(?:\n|$)/.exec(aboutSearchScope)
  if (aboutHeading) {
    let after = rawBody.slice(aboutHeading.index + aboutHeading[0].length)
    if (after.startsWith('\n')) after = after.slice(1)
    const nextSibling = /\n## [^\n]+/.exec(after)
    if (nextSibling) {
      after = after.slice(0, nextSibling.index)
      if (after.endsWith('\n')) after = after.slice(0, -1)
    } else if (after.endsWith('\n')) {
      after = after.slice(0, -1)
    }
    about = after
  } else if (/(?:^|\n)## [^\n]+/.test(rawBody) || rawBody.trimStart().startsWith('You are "')) {
    about = ''
  } else {
    about = rawBody.endsWith('\n') ? rawBody.slice(0, -1) : rawBody
  }
  return {
    id,
    name,
    created,
    ...(parentBotId ? { parentBotId } : {}),
    ...(section ? { section } : {}),
    model,
    about,
  }
}

/** Estimate token count for plain prompt text using the conservative chars/4 heuristic. */
export function estimatePromptTokens(text: string): number {
  return Math.ceil(text.length / 4)
}

/**
 * Render the `## Rules` section for `AGENTS.md` from pre-ordered rules,
 * capped by both item count (default 50) and token budget (default 4,000 tokens).
 * Appends a truncation note when any rules are omitted by either cap.
 */
export function renderBotRulesSection(
  rules: readonly BotPromptRule[],
  options: { maxItems?: number; maxTokens?: number; totalCount?: number } = {},
): string {
  const maxItems = Math.max(0, options.maxItems ?? BOT_RULE_PROMPT_MAX_ITEMS)
  const maxTokens = Math.max(0, options.maxTokens ?? BOT_RULE_PROMPT_MAX_TOKENS)
  const normalized = rules
    .map((rule) => rule.content.replace(/\s+/g, ' ').trim())
    .filter((text) => text.length > 0)
  if (normalized.length === 0 || maxItems === 0 || maxTokens === 0) return ''

  const totalCount = Math.max(normalized.length, Math.floor(options.totalCount ?? 0))
  const header = '## Rules\n\n'
  const formatNote = (omitted: number): string =>
    `…and ${omitted} more ${omitted === 1 ? 'rule' : 'rules'}; use \`list_rules\``

  let usedTokens = estimatePromptTokens(header)
  const lines: string[] = []
  const lineTokenCosts: number[] = []

  for (const text of normalized) {
    if (lines.length >= maxItems) break
    const line = `- ${text}`
    const lineTokens = estimatePromptTokens(`${line}\n`)
    if (usedTokens + lineTokens > maxTokens) {
      if (lines.length === 0) {
        const noteReserve = totalCount > 1 ? estimatePromptTokens(`\n\n${formatNote(totalCount - 1)}`) : 0
        const remainingChars = Math.max(0, (maxTokens - usedTokens - noteReserve) * 4)
        const budgetChars = remainingChars > 16 ? remainingChars : Math.max(0, (maxTokens - usedTokens) * 4)
        if (budgetChars > 16) {
          const truncatedLine = `${line.slice(0, budgetChars - 1).trimEnd()}…`
          lines.push(truncatedLine)
          lineTokenCosts.push(estimatePromptTokens(`${truncatedLine}\n`))
          usedTokens += lineTokenCosts[0]
        }
      }
      break
    }
    lines.push(line)
    lineTokenCosts.push(lineTokens)
    usedTokens += lineTokens
  }

  if (lines.length === 0) return ''

  let omitted = Math.max(0, totalCount - lines.length)
  while (omitted > 0 && lines.length > 1) {
    const note = formatNote(omitted)
    if (usedTokens + estimatePromptTokens(`\n\n${note}`) <= maxTokens) break
    lines.pop()
    usedTokens -= lineTokenCosts.pop() ?? 0
    omitted = Math.max(0, totalCount - lines.length)
  }

  const body = lines.join('\n')
  if (omitted > 0) {
    return `${header}${body}\n\n${formatNote(omitted)}`
  }
  return `${header}${body}`
}

/**
 * Render the `## Skills` catalog section for `AGENTS.md` from pre-ordered skills,
 * capped by both item count (default 50) and token budget (default 4,000 tokens).
 * Included skill descriptions are rendered verbatim and never truncated; stops before
 * any line that would exceed the budget and appends an overflow note counting that skill
 * plus all remaining skills.
 */
export function renderBotSkillsSection(
  skills: readonly BotPromptSkill[],
  options: { maxItems?: number; maxTokens?: number; totalCount?: number } = {},
): string {
  const maxItems = Math.max(0, options.maxItems ?? BOT_SKILL_PROMPT_MAX_ITEMS)
  const maxTokens = Math.max(0, options.maxTokens ?? BOT_SKILL_PROMPT_MAX_TOKENS)
  const formattedLines = skills
    .map((skill) => {
      const name = (skill.name ?? '').trim()
      if (!name) return ''
      const description = normalizeSkillDescription(skill.description ?? '')
      return description ? `- ${name}: ${description}` : `- ${name}`
    })
    .filter((line) => line.length > 0)
  if (formattedLines.length === 0 || maxItems === 0 || maxTokens === 0) return ''

  const totalCount = Math.max(formattedLines.length, Math.floor(options.totalCount ?? 0))
  const header = '## Skills\n\n'
  const formatNote = (omitted: number): string =>
    `…and ${omitted} more ${omitted === 1 ? 'skill' : 'skills'}; use \`list_skills\` and \`get_skill\`.`
  const renderCandidate = (included: readonly string[], omittedCount: number): string => {
    const body = included.join('\n')
    if (omittedCount > 0) {
      const note = formatNote(omittedCount)
      return body ? `${header}${body}\n\n${note}` : `${header}${note}`
    }
    return body ? `${header}${body}` : ''
  }

  // Fast path: if all skills fit within both item count and token budget, render all verbatim with no overflow note.
  if (totalCount <= maxItems && formattedLines.length === totalCount) {
    const full = renderCandidate(formattedLines, 0)
    if (estimatePromptTokens(full) <= maxTokens) {
      return full
    }
  }

  const included: string[] = []
  for (const line of formattedLines) {
    if (included.length >= maxItems) break
    const nextIncluded = [...included, line]
    const nextOmitted = Math.max(0, totalCount - nextIncluded.length)
    const candidate = renderCandidate(nextIncluded, nextOmitted)
    if (estimatePromptTokens(candidate) > maxTokens) {
      break
    }
    included.push(line)
  }

  const omitted = Math.max(0, totalCount - included.length)
  if (included.length === 0 && omitted === 0) return ''
  return renderCandidate(included, omitted)
}

/** Default maximum reminder retries before a direct-message turn fails safe and settles. */
export const DEFAULT_DIRECT_RESPONSE_MAX_REMINDERS = 2

/** Format a bounded internal continuation reminder when a direct-message turn tries to settle without calling `respond_to_message`. */
export function formatDirectResponseObligationReminder(input: {
  senderBotId: string
  senderBotName?: string
  inboundMessageId?: string
  attempt: number
  maxAttempts: number
}): string {
  const senderLabel = input.senderBotName?.trim()
    ? `"${input.senderBotName.trim()}" (${input.senderBotId})`
    : input.senderBotId
  const quoteHint = input.inboundMessageId ? ` (optional quotedMessageId: ${input.inboundMessageId})` : ''
  return [
    `Reminder (${input.attempt}/${input.maxAttempts}): You have not yet satisfied the required response obligation for the direct bot message from ${senderLabel}.`,
    'Plain assistant text in your transcript is NOT delivered back to the sender.',
    `Before this turn can settle, call \`respond_to_message\` with either a reply payload (\`text\`, optional \`attachments\`, optional \`quotedMessageId\`${quoteHint}) or \`{ noResponse: true }\` to close explicitly without replying.`,
  ].join(' ')
}

/** Format a bounded internal continuation reminder when a team-triggered turn tries to settle without calling `respond_to_team_message`. */
export function formatTeamResponseObligationReminder(input: {
  teamId: string
  teamSeq: number
  senderBotId: string
  senderBotName?: string
  attempt: number
  maxAttempts: number
}): string {
  const senderSlug = deriveBotNameSlug(input.senderBotName)
  const senderMention = senderSlug && !isReservedTeamMemberSlug(senderSlug) ? `@${senderSlug}` : null
  const senderLabel = senderMention
    ? `${senderMention}${input.senderBotName?.trim() ? ` ("${input.senderBotName.trim()}")` : ''}`
    : input.senderBotName?.trim()
      ? `"${input.senderBotName.trim()}" (${input.senderBotId})`
      : input.senderBotId
  return [
    `Reminder (${input.attempt}/${input.maxAttempts}): You have not yet satisfied the required team response obligation for team message #${input.teamSeq} from ${senderLabel}.`,
    'Plain assistant text in your transcript is NEVER auto-published to the team and does NOT satisfy the obligation.',
    'Before this turn can settle, call `respond_to_team_message` with either `{ text, attachments? }` (automatically replying to the triggering team event; address teammates inline with `@<slug>` — check `list_bots(scope: "team")` — or reserved `@all` only when waking every other teammate, since every woken recipient must respond or call `{ noResponse: true }` and the team fan-out cap applies; prefer targeted `@<slug>` mentions and remember zero-mention `post_team_message` posts stay silent) or `{ noResponse: true }` to close silently without posting.',
  ].join(' ')
}

export type StaleSkillUnavailableReason = 'deleted' | 'excluded' | 'invalid' | 'missing' | 'conflicted'

export interface BotStaleSkillNotice {
  kind: 'updated' | 'unavailable'
  source: 'local' | 'library' | 'external'
  skillRef: string
  handle: string
  skillNameAtLoad: string
  currentName?: string | null
  reason?: StaleSkillUnavailableReason
}

/** Maximum individual stale-skill notice lines rendered per turn before appending an overflow hint. */
export const BOT_STALE_SKILL_NOTICE_MAX_ITEMS = 10

// eslint-disable-next-line no-control-regex
const STALE_SKILL_CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/g

function sanitizeStaleSkillInlineText(value: string): string {
  return value.replace(STALE_SKILL_CONTROL_CHARS_RE, ' ').replace(/\s+/g, ' ').trim()
}

function staleSkillUnavailableReasonLabel(reason: StaleSkillUnavailableReason | undefined): string {
  switch (reason) {
    case 'deleted':
      return 'removed'
    case 'excluded':
      return 'no longer included'
    case 'invalid':
      return 'invalid'
    case 'missing':
      return 'missing'
    case 'conflicted':
      return 'name conflict'
    default:
      return 'unavailable'
  }
}

/** Render the compact, informational stale-skill notice block for per-turn user-message instructions. */
export function renderStaleSkillNoticesSection(
  notices: readonly BotStaleSkillNotice[],
  maxItems = BOT_STALE_SKILL_NOTICE_MAX_ITEMS,
): string {
  if (!notices || notices.length === 0) return ''
  const cap = Math.max(1, Math.floor(maxItems))
  const shown = notices.slice(0, cap)
  const overflow = notices.length - shown.length
  const lines: string[] = [
    '## Stale loaded skills (informational)',
    'Informational only — do not reply to or acknowledge this notice separately; continue handling the current turn normally (including any required tool calls such as `respond_to_message` or `complete_routine`).',
  ]
  for (const notice of shown) {
    const oldName = sanitizeStaleSkillInlineText(notice.skillNameAtLoad) || sanitizeStaleSkillInlineText(notice.handle)
    const handle = sanitizeStaleSkillInlineText(notice.handle)
    if (notice.kind === 'updated') {
      const currentName = notice.currentName ? sanitizeStaleSkillInlineText(notice.currentName) : ''
      if (currentName && currentName !== oldName) {
        lines.push(
          `- Skill "${oldName}" (now "${currentName}", ${handle}) changed since you loaded it; call \`get_skill("${handle}")\` before relying on its instructions.`,
        )
      } else {
        lines.push(
          `- Skill "${oldName}" (${handle}) changed since you loaded it; call \`get_skill("${handle}")\` before relying on its instructions.`,
        )
      }
    } else {
      const reasonLabel = staleSkillUnavailableReasonLabel(notice.reason)
      lines.push(
        `- Skill "${oldName}" (${handle}) is no longer available to you (${reasonLabel}); do not rely on previously loaded instructions.`,
      )
    }
  }
  if (overflow > 0) {
    lines.push(`- ...and ${overflow} more — call \`list_skills\`.`)
  }
  return lines.join('\n')
}

/**
 * Render dynamic per-turn instructions (active-turn origin guidance and passive stale-skill notices)
 * attached to the triggering user message as `<turn-instructions>...</turn-instructions>` so the
 * system prompt stays stable across turns for prompt caching.
 * Attribution metadata (sender, message ID, hop count, team/seq, system label) is emitted by
 * `formatOriginPrompt` immediately below, while static identity, home folder, about, chat-history
 * location, tool/messaging/team guidance, and capped `## Rules` / `## Skills` live in `AGENTS.md`.
 */
export function renderBotTurnInstructions(
  bot: {
    activeBotOrigin?: {
      botId: string
      botName?: string
      hops: number
      maxHops: number
      messageId?: string
      teamId?: string
      teamSeq?: number
      replyToSeq?: number
      directKind?: DirectBotMessageKind
      replyTo?: DirectBotMessageReplyTo
    }
    activeSystemOrigin?: {
      source?: string
      label?: string
      hops?: number
      maxHops?: number
      teamId?: string
      teamSeq?: number
    }
    staleSkillNotices?: readonly BotStaleSkillNotice[]
  } = {},
): string {
  const sections: string[] = []
  if (bot.activeBotOrigin) {
    const senderLabel = bot.activeBotOrigin.botName?.trim() || bot.activeBotOrigin.botId
    if (bot.activeBotOrigin.teamId) {
      const seqLabel =
        typeof bot.activeBotOrigin.teamSeq === 'number' ? `team message #${bot.activeBotOrigin.teamSeq}` : 'this team message'
      const lines = [
        '## Active turn: team message (response required)',
        'Call `read_team` first to catch up on unseen team activity from your high-water mark before acting (use `get_team_event` or `search_team` — including `search_team({ mention: "@all" })` for broadcasts — for full historical lookup without moving your cursor).',
        'Plain assistant text in your transcript is NEVER auto-published to the team and does NOT satisfy your obligation.',
        `Before this turn can settle, you MUST call \`respond_to_team_message\` with either \`{ text, attachments? }\` (automatically replying to ${seqLabel} and waking its author plus any inline \`@<slug>\` mentions; call \`list_bots(scope: "team")\` to see teammate slugs) or \`{ noResponse: true }\` to close silently without posting.`,
        'Reserved `@all` wakes every other current team member (excluding you), giving each a mandatory `respond_to_team_message` obligation (reply or `{ noResponse: true }`), and is subject to the team fan-out cap; prefer targeted `@<slug>` mentions unless everyone needs to be woken, and use zero-mention `post_team_message` posts for silent updates. You may still use `post_team_message` during the turn to coordinate with other team members, but `post_team_message` does not satisfy this turn’s `respond_to_team_message` obligation.',
      ]
      sections.push(lines.join('\n'))
    } else if (bot.activeBotOrigin.directKind === 'reply') {
      const quoteHint = bot.activeBotOrigin.messageId
        ? ` (pass \`quotedMessageId: ${bot.activeBotOrigin.messageId}\` only if quoting a specific excerpt is needed)`
        : ''
      const lines = [
        '## Active turn: direct reply from a bot',
        'No acknowledgement or `respond_to_message` call is required. If this reply answers your request and no further bot action is needed, finish normally with plain assistant text (do not send courtesy acknowledgements such as "thanks" or "got it").',
        `Only call \`respond_to_message\`${quoteHint} if you need to answer, clarify, or optionally continue this exchange; that sends another optional reply without creating a wait task.`,
        'If you need a guaranteed reply to a new request or follow-up task, use `message_bot` to a permitted bot instead.',
      ]
      sections.push(lines.join('\n'))
    } else {
      const quoteHint = bot.activeBotOrigin.messageId
        ? ` (pass \`quotedMessageId: ${bot.activeBotOrigin.messageId}\` only if quoting a specific excerpt adds needed context)`
        : ''
      const lines = [
        '## Active turn: replying to a bot-origin message',
        'This is a direct bot-to-bot request. Plain assistant text in your own transcript is NOT delivered back to the sender.',
        `Before this turn can settle, you MUST call \`respond_to_message\` with either a reply payload (\`text\`, optional \`attachments\`, optional \`quotedMessageId\`)${quoteHint} to reply directly to "${senderLabel}", or \`{ noResponse: true }\` to close explicitly without sending a message.`,
        'Use `message_bot` only if you need to initiate a separate new direct request to another permitted bot.',
      ]
      sections.push(lines.join('\n'))
    }
  } else if (bot.activeSystemOrigin) {
    if (bot.activeSystemOrigin.source === 'background-job') {
      sections.push(
        [
          '## Active turn: background command completion',
          'Report the result to the user or follow up as needed. Do not start unbounded background polling loops.',
        ].join('\n'),
      )
    } else if (bot.activeSystemOrigin.source === 'cli-agent-watch') {
      sections.push(
        [
          '## Active turn: CLI agent watch notification',
          'Follow the outcome-specific next steps in the wake message: act directly on the final assistant response when completed, inform the user (or stop) when waiting on interactive approval (do not use `send_cli_agent_message` to answer approval prompts), surface failures without silently retrying, inspect/resume ended sessions if appropriate, or inspect / re-register `watch_cli_agent` on timeout instead of polling `wait_cli_agent`. Only call `read_cli_agent_messages` when you need full transcript or debugging details.',
        ].join('\n'),
      )
    } else if (bot.activeSystemOrigin.source === 'team-card-mention') {
      sections.push(
        [
          '## Active turn: team card comment mention (informational)',
          'This is an informational team card comment mention notification with NO `respond_to_team_message` obligation.',
          'Review the mentioned comment, card snapshot, and any coalesced card updates in the wake message. Call `get_team_card` or `get_team_card_history` only if you need full description, prior comments, or truncated details.',
          'Reply on the card with `add_team_card_comment` or act on the request if appropriate, or finish normally without unnecessary follow-up edits or team chat messages.',
        ].join('\n'),
      )
    } else if (bot.activeSystemOrigin.source === 'team-card-reminder') {
      sections.push(
        [
          '## Active turn: team card due reminder (informational)',
          'This is an informational scheduled team card reminder with NO `respond_to_team_message` obligation.',
          'Review the card due date, reminder details (including any late/missed indicator), labels, and any coalesced updates in the wake message. Call `get_team_card` or `get_team_card_history` only if you need full description, comments, or history.',
          'Take action on the card (such as updating progress, marking due complete, or commenting) if needed, or finish normally without unnecessary edits or team chat messages.',
        ].join('\n'),
      )
    } else if (bot.activeSystemOrigin.source === 'team-card-watch') {
      sections.push(
        [
          '## Active turn: team card watcher notification (informational)',
          'This is an informational card watcher notification with NO `respond_to_team_message` obligation.',
          'Review the card snapshot and change details in the wake message. Call `get_team_card` or `get_team_card_history` only if you need full description, comments, or truncated details.',
          'Act on the change cleanly or finish normally without unnecessary follow-up edits or team messages.',
        ].join('\n'),
      )
    } else if (bot.activeSystemOrigin.source === 'routine') {
      sections.push(
        [
          '## Active turn: scheduled routine execution',
          'Follow the routine instructions carefully. If this is a retry attempt, inspect prior work and conversation history before repeating non-idempotent side effects.',
          'Before finishing your turn, you MUST call `complete_routine` with the exact `routineId`, `runId`, and `outcome` (`"success"` or `"failed"`). Schedule any follow-up or reschedule via `update_routine` / `create_routine` BEFORE calling `complete_routine`.',
        ].join('\n'),
      )
    } else if (
      bot.activeSystemOrigin.source === 'team-settle' ||
      bot.activeSystemOrigin.source === 'channel-settle'
    ) {
      sections.push(
        [
          '## Active turn: team settle wake (informational)',
          'This is an informational system notification with NO `respond_to_team_message` obligation.',
          'Call `read_team` to read the canonical `bot.turn.settled` lifecycle event and catch up on unseen team activity from your high-water mark before acting.',
          'Summarize or act on it cleanly for the user. Do not bounce unnecessary follow-up messages back to team members.',
        ].join('\n'),
      )
    } else {
      const lines = ['## Active turn: system notification']
      if (bot.activeSystemOrigin.teamId) {
        lines.push('Call `read_team` if you need to catch up on full team activity from your high-water mark.')
      }
      lines.push('Summarize or act on it cleanly for the user. Do not bounce unnecessary follow-up messages back to team members.')
      sections.push(lines.join('\n'))
    }
  }
  if (bot.staleSkillNotices && bot.staleSkillNotices.length > 0) {
    const staleSection = renderStaleSkillNoticesSection(bot.staleSkillNotices)
    if (staleSection) sections.push(staleSection)
  }
  return sections.join('\n\n')
}

/** Wrap non-empty per-turn instructions in `<turn-instructions>...</turn-instructions>` for user-message delivery. */
export function formatTurnInstructionsBlock(instructions: string): string {
  const trimmed = instructions.trim()
  if (!trimmed) return ''
  const safe = trimmed.replace(/<\/turn-instructions>/gi, '&lt;/turn-instructions&gt;')
  return `<turn-instructions>\n${safe}\n</turn-instructions>`
}

const QUOTE_CONTROL_CHARS_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g

/** Trim, sanitize control characters, and bound a message's text into a concise quote excerpt. */
export function makeQuoteExcerpt(text: string, maxChars = 240): string {
  const normalized = text
    .replace(/\r\n?/g, '\n')
    .replace(QUOTE_CONTROL_CHARS_RE, '')
    .trim()
    .replace(/\n{3,}/g, '\n\n')
  if (normalized.length <= maxChars) return normalized
  return `${normalized.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
}

function sanitizeQuoteDisplayName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const cleaned = value
    .replace(QUOTE_CONTROL_CHARS_RE, '')
    .replace(/[\r\n]+/g, ' ')
    .trim()
  return cleaned || undefined
}

/** Validate and normalize a persisted `quote` object from `bot_messages.payload`. */
export function parseMessageQuote(raw: unknown): MessageQuote | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const item = raw as {
    messageId?: unknown
    author?: unknown
    excerpt?: unknown
    sourceBotId?: unknown
    sourceBotName?: unknown
    authorBotId?: unknown
    authorBotName?: unknown
  }
  const messageId =
    typeof item.messageId === 'string'
      ? item.messageId.trim()
      : typeof item.messageId === 'number' && Number.isSafeInteger(item.messageId) && item.messageId > 0
        ? String(item.messageId)
        : ''
  const author = item.author === 'user' || item.author === 'bot' ? item.author : null
  const excerpt = typeof item.excerpt === 'string' ? makeQuoteExcerpt(item.excerpt) : ''
  if (!messageId || !author || !excerpt) return undefined

  const sourceBotId =
    typeof item.sourceBotId === 'string' && item.sourceBotId.trim() ? item.sourceBotId.trim() : undefined
  const sourceBotName = sourceBotId ? sanitizeQuoteDisplayName(item.sourceBotName) : undefined
  const authorBotId =
    author === 'bot' && typeof item.authorBotId === 'string' && item.authorBotId.trim()
      ? item.authorBotId.trim()
      : undefined
  const authorBotName = author === 'bot' ? sanitizeQuoteDisplayName(item.authorBotName) : undefined

  return {
    messageId,
    author,
    excerpt,
    ...(sourceBotId ? { sourceBotId } : {}),
    ...(sourceBotName ? { sourceBotName } : {}),
    ...(authorBotId ? { authorBotId } : {}),
    ...(authorBotName ? { authorBotName } : {}),
  }
}

/**
 * Whether a quote's `messageId` belongs to the currently displayed bot's own transcript
 * and can safely jump to that message in-place.
 * Cross-bot quotes carry a sender-local `sourceBotId` different from `currentBotId` and
 * must not offer a broken jump action against the target bot's transcript.
 */
export function isQuoteJumpableInBot(quote: MessageQuote, currentBotId: string): boolean {
  if (!quote.messageId) return false
  if (!quote.sourceBotId) return true
  return quote.sourceBotId === currentBotId
}

/**
 * Resolve the human-readable author label for a quote rendered inside a bot's transcript.
 * - `author === 'user'` -> `"You"`
 * - `author === 'bot'` with `authorBotId` -> live name via `resolveBotName`, fallback to `authorBotName` snapshot, fallback to `authorBotId`
 * - legacy `author === 'bot'` without `authorBotId` -> `currentBotName`
 */
export function resolveQuoteAuthorLabel(
  quote: MessageQuote,
  options: {
    currentBotName: string
    resolveBotName?: (botId: string) => string | undefined
  },
): string {
  if (quote.author === 'user') return 'You'
  if (quote.authorBotId) {
    const liveName = sanitizeQuoteDisplayName(options.resolveBotName?.(quote.authorBotId))
    if (liveName) return liveName
    const snapshot = sanitizeQuoteDisplayName(quote.authorBotName)
    if (snapshot) return snapshot
    return quote.authorBotId
  }
  return options.currentBotName
}

/** Validate and normalize a safe identifier token (no control characters or path separators). */
export function parseSafeReplyMessageId(raw: unknown): string | undefined {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw > 0 ? String(raw) : undefined
  }
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.replace(QUOTE_CONTROL_CHARS_RE, '').replace(/[\r\n]+/g, '').trim()
  if (!trimmed || trimmed.length > 64 || /[\\/]/.test(trimmed)) return undefined
  return trimmed
}

/** Validate and normalize structured reply correlation metadata (`replyTo`). */
export function parseDirectBotMessageReplyTo(raw: unknown): DirectBotMessageReplyTo | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const item = raw as { messageId?: unknown; chainId?: unknown }
  const messageId = parseSafeReplyMessageId(item.messageId)
  const rawChainId = typeof item.chainId === 'string'
    ? item.chainId.replace(QUOTE_CONTROL_CHARS_RE, '').replace(/[\r\n]+/g, '').trim()
    : ''
  const chainId = rawChainId && rawChainId.length <= 128 && !/[\\/]/.test(rawChainId) ? rawChainId : undefined
  if (!messageId && !chainId) return undefined
  return {
    ...(messageId ? { messageId } : {}),
    ...(chainId ? { chainId } : {}),
  }
}

/** True when `origin` represents a direct `respond_to_message` reply (optional response context). */
export function isDirectBotReplyOrigin(origin?: MessageOrigin): boolean {
  return Boolean(origin && origin.kind === 'bot' && !origin.teamId && origin.directKind === 'reply')
}

/** Validate and normalize a persisted `origin` object from `bot_messages.payload` (dual-reads legacy `channelId`/`channelSeq`/`channel-settle`). */
export function parseMessageOrigin(raw: unknown): MessageOrigin | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const item = raw as {
    kind?: unknown
    botId?: unknown
    botName?: unknown
    source?: unknown
    label?: unknown
    teamId?: unknown
    teamSeq?: unknown
    channelId?: unknown
    channelSeq?: unknown
    replyToSeq?: unknown
    directKind?: unknown
    replyTo?: unknown
  }
  const teamId =
    typeof item.teamId === 'string' && item.teamId.trim()
      ? item.teamId.trim()
      : typeof item.channelId === 'string' && item.channelId.trim()
        ? item.channelId.trim()
        : undefined
  const rawTeamSeq = typeof item.teamSeq === 'number' ? item.teamSeq : item.channelSeq
  const teamSeq =
    typeof rawTeamSeq === 'number' && Number.isSafeInteger(rawTeamSeq) && rawTeamSeq > 0
      ? rawTeamSeq
      : undefined
  const replyToSeq =
    typeof item.replyToSeq === 'number' && Number.isSafeInteger(item.replyToSeq) && item.replyToSeq > 0
      ? item.replyToSeq
      : undefined
  if (item.kind === 'user') return { kind: 'user' }
  if (item.kind === 'bot') {
    const botId = typeof item.botId === 'string' ? item.botId.trim() : ''
    if (!botId) return undefined
    const botName = typeof item.botName === 'string' && item.botName.trim() ? item.botName.trim() : undefined
    const directKind: DirectBotMessageKind | undefined =
      !teamId && (item.directKind === 'request' || item.directKind === 'reply') ? item.directKind : undefined
    const replyTo = !teamId ? parseDirectBotMessageReplyTo(item.replyTo) : undefined
    return {
      kind: 'bot',
      botId,
      ...(botName ? { botName } : {}),
      ...(teamId ? { teamId } : {}),
      ...(teamSeq !== undefined ? { teamSeq } : {}),
      ...(teamId && replyToSeq !== undefined ? { replyToSeq } : {}),
      ...(directKind ? { directKind } : {}),
      ...(replyTo ? { replyTo } : {}),
    }
  }
  if (item.kind === 'system') {
    const rawSys = item as Record<string, unknown>
    const rawSource = typeof rawSys.source === 'string' && rawSys.source.trim() ? rawSys.source.trim() : undefined
    const source = rawSource === 'channel-settle' ? 'team-settle' : rawSource
    const label = typeof rawSys.label === 'string' && rawSys.label.trim() ? rawSys.label.trim() : undefined
    const routineId = typeof rawSys.routineId === 'string' && rawSys.routineId.trim() ? rawSys.routineId.trim() : undefined
    const routineName =
      typeof rawSys.routineName === 'string' && rawSys.routineName.trim() ? rawSys.routineName.trim() : undefined
    const runId = typeof rawSys.runId === 'string' && rawSys.runId.trim() ? rawSys.runId.trim() : undefined
    const attempt =
      typeof rawSys.attempt === 'number' && Number.isFinite(rawSys.attempt) && rawSys.attempt >= 1
        ? Math.floor(rawSys.attempt)
        : undefined
    const maxAttempts =
      typeof rawSys.maxAttempts === 'number' && Number.isFinite(rawSys.maxAttempts) && rawSys.maxAttempts >= 1
        ? Math.floor(rawSys.maxAttempts)
        : undefined
    const scheduleLabel =
      typeof rawSys.scheduleLabel === 'string' && rawSys.scheduleLabel.trim() ? rawSys.scheduleLabel.trim() : undefined
    const scheduledFor =
      typeof rawSys.scheduledFor === 'number' && Number.isFinite(rawSys.scheduledFor)
        ? Math.floor(rawSys.scheduledFor)
        : undefined
    const triggeredAt =
      typeof rawSys.triggeredAt === 'number' && Number.isFinite(rawSys.triggeredAt)
        ? Math.floor(rawSys.triggeredAt)
        : undefined
    const nextScheduledFor: number | null | undefined =
      rawSys.nextScheduledFor === null
        ? null
        : typeof rawSys.nextScheduledFor === 'number' && Number.isFinite(rawSys.nextScheduledFor)
          ? Math.floor(rawSys.nextScheduledFor)
          : undefined
    const rawCronExpression =
      typeof rawSys.cronExpression === 'string'
        ? rawSys.cronExpression.replace(QUOTE_CONTROL_CHARS_RE, '').replace(/[\r\n]+/g, ' ').trim()
        : ''
    const cronExpression = rawCronExpression ? rawCronExpression : undefined
    const timezone = typeof rawSys.timezone === 'string' && rawSys.timezone.trim() ? rawSys.timezone.trim() : undefined
    const rawTrigger = typeof rawSys.triggerKind === 'string' ? rawSys.triggerKind : undefined
    const triggerKind =
      rawTrigger === 'scheduled' || rawTrigger === 'retry' || rawTrigger === 'catch-up' || rawTrigger === 'manual'
        ? rawTrigger
        : undefined
    return {
      kind: 'system',
      ...(source ? { source } : {}),
      ...(label ? { label } : {}),
      ...(teamId ? { teamId } : {}),
      ...(teamSeq !== undefined ? { teamSeq } : {}),
      ...(routineId ? { routineId } : {}),
      ...(routineName ? { routineName } : {}),
      ...(runId ? { runId } : {}),
      ...(attempt !== undefined ? { attempt } : {}),
      ...(maxAttempts !== undefined ? { maxAttempts } : {}),
      ...(scheduleLabel ? { scheduleLabel } : {}),
      ...(scheduledFor !== undefined ? { scheduledFor } : {}),
      ...(triggeredAt !== undefined ? { triggeredAt } : {}),
      ...(nextScheduledFor !== undefined ? { nextScheduledFor } : {}),
      ...(cronExpression ? { cronExpression } : {}),
      ...(timezone ? { timezone } : {}),
      ...(triggerKind ? { triggerKind } : {}),
    }
  }
  return undefined
}

/** Validate and normalize persisted chain metadata from `bot_messages.payload`. */
export function parseMessageChain(raw: unknown): MessageChainMeta | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const item = raw as { chainId?: unknown; hops?: unknown; path?: unknown }
  const chainId = typeof item.chainId === 'string' ? item.chainId.trim() : ''
  const hops = typeof item.hops === 'number' && Number.isFinite(item.hops) && item.hops >= 0 ? Math.floor(item.hops) : -1
  const path = Array.isArray(item.path)
    ? item.path.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0).map((entry) => entry.trim())
    : []
  if (!chainId || hops < 0 || path.length === 0) return undefined
  return { chainId, hops, path }
}

/** Prefix an inbound user-, bot-, or system-origin prompt with explicit attribution for the model. */
export function formatOriginPrompt(
  text: string,
  origin?: MessageOrigin,
  chain?: MessageChainMeta,
  maxHops = DEFAULT_BOT_MESSAGE_MAX_HOPS,
  options?: { messageId?: string | number; userName?: string },
): string {
  if (origin?.kind === 'bot') {
    const sender = origin.botName?.trim() || origin.botId
    const rawMsgId =
      typeof options?.messageId === 'number'
        ? Number.isSafeInteger(options.messageId) && options.messageId > 0
          ? String(options.messageId)
          : ''
        : typeof options?.messageId === 'string'
          ? options.messageId.trim()
          : ''
    const messageInfo = rawMsgId ? `, message #${rawMsgId}` : ''
    const effectiveMaxHops =
      typeof maxHops === 'number' && Number.isSafeInteger(maxHops) && maxHops >= 0
        ? maxHops
        : DEFAULT_BOT_MESSAGE_MAX_HOPS
    const hopInfo = chain
      ? effectiveMaxHops > 0
        ? `, hop ${chain.hops}/${effectiveMaxHops}`
        : `, hop ${chain.hops}`
      : ''
    const replySeqInfo =
      origin.teamId && typeof origin.replyToSeq === 'number'
        ? `, replyToSeq: ${origin.replyToSeq}`
        : ''
    const teamInfo =
      origin.teamId && typeof origin.teamSeq === 'number'
        ? `, team: ${origin.teamId}, seq: ${origin.teamSeq}${replySeqInfo}`
        : origin.teamId
          ? `, team: ${origin.teamId}${replySeqInfo}`
          : ''
    const catchUpHint = origin.teamId
      ? ' Call read_team to catch up on team activity before acting, then call respond_to_team_message.'
      : ''
    if (!origin.teamId && origin.directKind === 'reply') {
      const replyMessageId = parseSafeReplyMessageId(origin.replyTo?.messageId)
      if (replyMessageId) {
        return `[Direct reply from bot "${sender}" (id: ${origin.botId}${messageInfo}, in reply to your message #${replyMessageId}${hopInfo}): No acknowledgement required.]\n\n${text}`
      }
      const fallbackChainId = origin.replyTo?.chainId || chain?.chainId
      const chainInfo = fallbackChainId ? `, chain ${fallbackChainId}` : ''
      return `[Direct reply from bot "${sender}" (id: ${origin.botId}${messageInfo}${chainInfo}${hopInfo}) to your earlier message: No acknowledgement required.]\n\n${text}`
    }
    return `[Message from bot "${sender}" (id: ${origin.botId}${messageInfo}${hopInfo}${teamInfo}):${catchUpHint}]\n\n${text}`
  }
  if (origin?.kind === 'system') {
    if (origin.source === 'routine') return text
    const label = origin.label?.trim()
    const teamInfo =
      origin.teamId && typeof origin.teamSeq === 'number'
        ? ` — team ${origin.teamId} seq ${origin.teamSeq}`
        : ''
    return `[System message${label ? ` (${label})` : ''}${teamInfo}:]\n\n${text}`
  }
  const sanitizedUserName = sanitizeUserContextNameForPrompt(options?.userName)
  const header = sanitizedUserName
    ? `[Message from user "${sanitizedUserName}":]`
    : '[Message from the user:]'
  return text.trim() ? `${header}\n\n${text}` : header
}

export interface FormatQuotedPromptOptions {
  /** ID of the bot receiving this prompt (resolves cross-bot attribution relative to the recipient). */
  recipientBotId?: string
  /** Optional lookup for a bot's current display name by bot ID (falls back to snapshot then ID). */
  resolveBotName?: (botId: string) => string | undefined
  /** Optional profile user display name for attributing quoted user-authored messages. */
  userName?: string
}

/** Format a user or bot-origin prompt with an attached quoted message as explicit context for the model. */
export function formatQuotedPrompt(
  text: string,
  quote?: MessageQuote,
  options?: FormatQuotedPromptOptions,
): string {
  const trimmed = text.trim()
  if (!quote) return trimmed

  let who: string
  if (quote.author === 'user') {
    const sanitizedUserName = sanitizeUserContextNameForPrompt(options?.userName)
    who = sanitizedUserName ? `user "${sanitizedUserName}"` : 'the user'
  } else if (!quote.authorBotId || (options?.recipientBotId && quote.authorBotId === options.recipientBotId)) {
    who = 'you (the assistant)'
  } else {
    const resolvedName = sanitizeQuoteDisplayName(options?.resolveBotName?.(quote.authorBotId))
    const displayName = resolvedName || sanitizeQuoteDisplayName(quote.authorBotName)
    who =
      displayName && displayName !== quote.authorBotId
        ? `bot "${displayName}" (id: ${quote.authorBotId})`
        : `bot "${quote.authorBotId}"`
  }

  const boundedExcerpt = makeQuoteExcerpt(quote.excerpt)
  const quotedLines = boundedExcerpt
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n')

  const isCrossBotSource = Boolean(
    quote.sourceBotId && options?.recipientBotId && quote.sourceBotId !== options.recipientBotId,
  )
  const idLabel = isCrossBotSource ? `sender message #${quote.messageId}` : `id: ${quote.messageId}`
  const header = `[Replying to earlier message from ${who} (${idLabel}):]`
  return trimmed ? `${header}\n${quotedLines}\n\n${trimmed}` : `${header}\n${quotedLines}`
}

/** Collapse text into a single-line preview for the bots list. */
export function botMessagePreview(text: string, maxChars = 120): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (!collapsed) return ''
  if (collapsed.length <= maxChars) return collapsed
  return `${collapsed.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
}

/** Concise timestamp displayed beside chat bubbles. */
export function formatBotMessageTime(timestamp: number, now: number = Date.now()): string {
  const date = new Date(timestamp)
  const current = new Date(now)
  const sameDay =
    date.getFullYear() === current.getFullYear() &&
    date.getMonth() === current.getMonth() &&
    date.getDate() === current.getDate()
  const time = date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
  if (sameDay) return time
  const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const days = Math.round((startOfDay(current) - startOfDay(date)) / 86_400_000)
  if (days === 1) return `Yesterday ${time}`
  return `${date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} ${time}`
}
