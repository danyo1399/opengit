/**
 * Per-profile SQLite persistence for Bots (`bots.sqlite`).
 *
 * Uses Node's built-in `node:sqlite` (`DatabaseSync`) with WAL mode and
 * `PRAGMA foreign_keys = ON`, falling back to `better-sqlite3` if `node:sqlite`
 * is unavailable in the host runtime.
 *
 * Maintains external-content FTS5 indexes (`bot_messages_fts`, `bot_knowledge_fts`, and `bot_attachments_fts`)
 * directly in the application write paths without SQLite triggers.
 */
import { randomBytes } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { compareBinaryString, getBotCardLabelColorToken } from '../shared/botCards'
import {
  COMPACTION_INTERRUPTED_NOTICE_TEXT,
  EMPTY_TRANSCRIPT,
  hasMatchingTerminalCompactionNotice,
  isCompactionStartNotice,
  isTerminalCompactionNotice,
  parseTeamResponseMeta,
  sanitizePersistedTranscript,
  type AgentApprovalState,
  type AgentAttachmentInfo,
  type AgentTranscript,
  type AgentTranscriptItem,
  type BotNotificationMeta,
  type DirectBotMessageKind,
  type MessageChainMeta,
  type MessageOrigin,
  type MessageQuote,
  type OutgoingBotMessageDeliveryStatus,
  type OutgoingBotMessageTargetRole,
  type OutgoingBotMessageToolName,
  type OutgoingCliAgentMessageDeliveryKind,
  type OutgoingCliAgentMessageToolName,
} from '../shared/agentChat'
import { projectLegacyAntigravityToolItem } from '../shared/antigravityTools'
import {
  BOT_AI_EXCHANGE_MAX_AGE_MS,
  BOT_AI_EXCHANGE_MAX_PER_BOT,
  parseStoredExchangeTrigger,
  type BotAiExchangeAttempt,
  type BotAiExchangeDetail,
  type BotAiExchangeHttpDiagnostics,
  type BotAiExchangeSource,
  type BotAiExchangeStatus,
  type BotAiExchangeSummary,
} from '../shared/botAiExchanges'
import {
  BOT_AVATAR_EMOJIS,
  BOT_RULE_MAX_PER_BOT,
  CLI_BOT_CONVERSATION_RESET_NOTICE_PREFIX,
  botGroupNameError,
  botMessagePreview,
  clampTeamReadLimit,
  clampTeamSearchLimit,
  clampTeamUiLimit,
  clampTranscriptPageLimit,
  defaultBotBuiltinGroupCollapseState,
  deriveBotNameSlug,
  EMPTY_BOT_TRANSCRIPT_PAGE_META,
  extractTeamEventSearchText,
  formatAttachmentSummaryPreview,
  formatBotNotificationPreview,
  formatTeamEventForReadTool,
  isBuiltinBotGroupId,
  isValidBotAvatarColor,
  isValidBotAvatarImageVersion,
  isValidBotAvatarKind,
  isValidBotBackend,
  isValidBotTeamEventType,
  isValidBotKnowledgeKind,
  isValidCustomBotGroupId,
  isSupportedCliBotHarness,
  legacyBotAvatarColorId,
  listTeamMembers,
  matchesTeamEventFilter,
  matchesTeamEventSearch,
  resolveTeamEventMentionsForDisplay,
  TeamNameConflictError,
  validateTeamMemberNameUniqueness,
  memoryContentError,
  memoryTitleError,
  nextDefaultBotGroupName,
  normalizeBotAvatarFields,
  normalizeMemorySummary,
  normalizeMemoryTagKey,
  normalizeMemoryTitleKey,
  normalizeSkillNameKey,
  parseBotNotificationMeta,
  parseBotSettingsJson,
  parseDirectBotMessageReplyTo,
  parseMessageChain,
  parseMessageOrigin,
  parseMessageQuote,
  resolveMemoryOutgoingLinks,
  rewriteMemoryWikilinks,
  serializeBotSettingsJson,
  skillContentError,
  skillNameError,
  validateBotAvatarEmoji,
  validateMemoryTag,
  validateSkillDescription,
  type BotAttachmentExtractionStatus,
  type BotAttachmentKind,
  type BotAttachmentRecord,
  type BotAttachmentSearchHit,
  type BotAvatarColorId,
  type BotAvatarKind,
  type BotBackendKind,
  type BotTeamCursor,
  type BotTeamEvent,
  type BotTeamEventFilter,
  type BotTeamEventPayload,
  type BotTeamEventType,
  type BotTeamPayloadMap,
  type BotTeamReadBatch,
  type BotCliHarnessId,
  type BotDetailCounts,
  type BotBuiltinGroupCollapseState,
  type BotGroup,
  type BotKnowledgeItem,
  type BotKnowledgeKind,
  type BotMemoryOutgoingLink,
  type BotMemoryTagItem,
  type BotMemoryTagRef,
  type BotMessageKind,
  type BotMessagePin,
  type BotMessagePinAttribution,
  type BotMessageRole,
  type BotMessageSearchHit,
  type BotMessageSearchKind,
  type BotRuleItem,
  type BotSettings,
  type BotTranscriptPageMeta,
  type CliBotLaunchConfigSnapshot,
  type SaveBotMemoryResult,
} from '../shared/bots'
import {
  BOT_WAIT_TASK_RETENTION_MAX_AGE_MS,
  BOT_WAIT_TASK_RETENTION_MAX_PER_BOT,
  isBotTaskStatus,
  isBotWaitTaskKind,
  type BotTaskStatus,
  type BotWaitTaskKind,
  type BotWaitTaskRecord,
} from '../shared/botTasks'
import { normalizeBotMcpServerNames } from '../shared/mcp'
import {
  ROUTINE_MAX_ATTEMPTS,
  ROUTINE_RUN_RETENTION_MAX_AGE_MS,
  ROUTINE_RUN_RETENTION_MAX_PER_ROUTINE,
  type BotRoutineRecord,
  type BotRoutineRun,
  type RoutineRunStatus,
  type RoutineScheduleKind,
  type RoutineTriggerKind,
} from '../shared/routines'
import { parseBotQueuedLineage, type BotQueuedLineage } from '../shared/botMetrics'
import { isValidSkillSourceKind, type SkillSourceKind } from '../shared/skillLibrary'
import { validReasoningEffort } from '../shared/settings'
import type { AiModelRef, AiReasoningEffort } from '../shared/types'
import {
  type BotTemplateLocalSkill,
  type BotTemplateProvenance,
} from '../shared/botTemplates'
import { sanitizeHttpDiagnostics } from './botAiHeaders'
import { redact } from './logFile'
import { containsAffinityToken, sanitizeNonLazyAffinityError } from './promptCacheAffinity'
import { createBotMetricsStore, type BotMetricsStore } from './botMetricsStore'
import { createBotTemplatesDb, type BotTemplatesDb } from './botTemplatesDb'
import { createBotTeamCardsDb, type BotTeamCardsDb } from './botTeamCardsDb'
import { createSkillLibraryDb, type SkillLibraryDb } from './skillLibraryDb'
import { migrateDatabase, type Migration, type MigratorOptions } from './db/migrator'
import {
  configureSqliteConnection,
  hasColumn,
  openSqliteConnection,
  withTransaction,
  type SqliteDatabase,
} from './db/sqlite'

export type { BotMessageKind, BotMessagePin, BotMessagePinAttribution, BotMessageRole, BotMessageSearchHit, BotMessageSearchKind }

export interface BotMessagePinResult {
  pin: BotMessagePin
  alreadyPinned: boolean
}

export interface BotMessageUnpinResult {
  removed: boolean
  reason?: 'not_pinned' | 'user_pin_protected'
  pin?: BotMessagePin
}

export interface BotRecord {
  id: string
  name: string
  parentBotId: string | null
  groupId: string | null
  createdAt: number
  updatedAt: number
  about: string
  instructions: string | null
  templateProvenance: BotTemplateProvenance | null
  backend: BotBackendKind
  cliHarnessId: BotCliHarnessId | null
  cliModel: string | null
  cliReasoningEffort: string | null
  cliSessionId: string | null
  cliLaunchConfig: CliBotLaunchConfigSnapshot | null
  model: AiModelRef | null
  reasoningEffort: AiReasoningEffort | null
  settings: BotSettings
  mcpServers: string[]
  piSessionFile: string | null
  greeted: boolean
  lastMessage: string | null
  lastMessageAt: number | null
  /** Dedicated per-bot idle-compaction anchor (epoch ms), reset only on user/bot activity and successful compaction. */
  idleCompactionAnchorAt: number | null
  unread: number
  pinned: boolean
  adminAccess: boolean
  disabled: boolean
  avatarKind: BotAvatarKind
  avatarColor: BotAvatarColorId
  avatarEmoji: string
  avatarImageVersion: string | null
}

export interface BotMessageRow {
  id: number
  botId: string
  role: BotMessageRole
  kind: BotMessageKind
  toolName: string | null
  payload: string
  searchText: string
  at: number
}

export interface BotMessageSearchOptions {
  query?: string
  limit?: number
  beforeMessageId?: number
  afterMessageId?: number
  role?: BotMessageRole
  /** Optional whitelist of message roles (e.g. `['user', 'assistant']` for visible chat search). */
  roles?: readonly BotMessageRole[]
  kind?: BotMessageSearchKind
  /** Optional whitelist of message kinds (e.g. `['text', 'notification']` for visible chat search). */
  kinds?: readonly BotMessageSearchKind[]
  toolName?: string
  from?: number
  to?: number
  /** Optional FTS5 snippet highlight markers `[start, end]`; defaults to `['[', ']']`. */
  snippetMarkers?: readonly [string, string]
}

export interface BotAttachmentSearchOptions {
  query?: string
  limit?: number
  from?: number
  to?: number
}

export interface BotReadableMessage {
  id: number
  role: BotMessageRole
  kind: BotMessageKind
  at: number
  text: string
  error?: string
  quote?: MessageQuote
  origin?: MessageOrigin
  chain?: MessageChainMeta
  attachments?: string[]
  attachmentDetails?: Array<{
    name: string
    attachmentId?: string
    kind?: BotAttachmentKind
    stored?: boolean
    path?: string
  }>
  tool?: {
    name: string
    summary: string
    status: 'running' | 'done' | 'error'
    output: string
    durationMs?: number
  }
  notification?: {
    notificationId: string
    title?: string
    message: string
    meta?: BotNotificationMeta
  }
  outgoing?: {
    targetBotId: string
    targetBotName?: string
    targetRole?: OutgoingBotMessageTargetRole
    deliveryStatus: OutgoingBotMessageDeliveryStatus
    toolName: OutgoingBotMessageToolName
    toolCallId?: string
    recipientMessageId?: string
  }
  outgoingCliAgent?: {
    cliAgentId: string
    cliAgentName?: string
    harnessId?: string
    harnessName?: string
    templateName?: string
    branch?: string
    repoLabel?: string
    worktreeLabel?: string
    deliveryKind: OutgoingCliAgentMessageDeliveryKind
    toolName: OutgoingCliAgentMessageToolName
    toolCallId?: string
  }
}

export interface UpsertKnowledgeInput {
  kind: BotKnowledgeKind
  id?: number
  name?: string | null
  description?: string | null
  content: string
  tags?: readonly string[]
  sourceMessageId?: number | null
  now?: number
  /** Cap applied only when `kind === 'rule'` (defaults to `BOT_RULE_MAX_PER_BOT`). */
  maxRules?: number
  /** When true and `id` is omitted for a skill or memory, throw instead of updating an existing item with the same normalized name/title. */
  rejectDuplicateName?: boolean
}

export interface SaveMemoryDbInput {
  id?: number
  name?: string | null
  description?: string | null
  content?: string | null
  tags?: readonly string[]
  sourceMessageId?: number | null
  now?: number
  /** When true and `id` is omitted, throw instead of updating an existing memory with the same normalized title. */
  rejectDuplicateName?: boolean
}

export interface MemoryTagRefInput {
  id?: number
  name?: string
}

export interface UpsertKnowledgeResult {
  item: BotKnowledgeItem
  updated: boolean
  pruned: number
}

export interface UpsertSkillWithAttachmentsInput {
  id?: number
  name: string
  description: string
  content: string
  sourceMessageId?: number | null
  now?: number
  /** When true and `id` is omitted, throw instead of updating an existing skill with the same normalized name. */
  rejectDuplicateName?: boolean
  /** Existing bot-owned unattached (or already-linked-to-target) attachment IDs to link to the skill. */
  attachmentIds?: readonly string[]
  /** Attachment IDs currently linked to the target skill to hard-delete from DB + FTS (caller deletes files on disk). */
  removeAttachmentIds?: readonly string[]
}

export interface UpsertSkillWithAttachmentsResult {
  item: BotKnowledgeItem
  updated: boolean
  /** True for new skills or when name, description, or content changed. */
  metadataChanged: boolean
  /** Attachments newly linked to this skill. */
  linkedAttachments: BotAttachmentRecord[]
  /** Attachments from `attachmentIds` that were already linked to this skill. */
  alreadyLinkedAttachments: BotAttachmentRecord[]
  /** Attachments removed from this skill (deleted from DB + FTS; caller removes stored files + thumbnails). */
  removedAttachments: BotAttachmentRecord[]
}

export interface AddRuleInput {
  content: string
  sourceMessageId?: number | null
  now?: number
  maxRules?: number
}

export interface AddRuleResult {
  rule: BotRuleItem
  updated: boolean
  pruned: number
}

export interface UpdateRuleInput {
  id: number
  content: string
  now?: number
}

export interface UpdateRuleResult {
  rule: BotRuleItem
  updated: boolean
  pruned: number
}

export interface BotToolApprovalRecord {
  botId: string
  toolName: string
  policy: 'always'
  updatedAt: number
}

export interface InsertBotAiExchangeInput {
  id: string
  botId: string
  botName: string
  sessionId: string | null
  source: BotAiExchangeSource
  provider: string | null
  model: string | null
  api: string | null
  reasoningLevel: string | null
  status: BotAiExchangeStatus
  createdAt: number
  completedAt: number
  durationMs: number
  httpStatuses: readonly BotAiExchangeAttempt[]
  httpHeadersJson?: string | null
  canonicalContextJson: string | null
  providerPayloadJson: string | null
  responseJson: string | null
  error: string | null
  messageCount: number
  toolCount: number
  requestChars: number
  responseChars: number
  requestEstTokens: number
  responseEstTokens: number
  triggerJson?: string | null
  traceId?: string | null
  turnId?: string | null
}

export const BOTS_SCHEMA_VERSION = 44

export interface BotLoadedSkillRecord {
  botId: string
  source: SkillSourceKind
  skillRef: string
  skillNameAtLoad: string
  loadedHash: string
  loadedAt: number
  notifiedHash: string | null
}

export interface UpsertLoadedSkillInput {
  botId: string
  source: SkillSourceKind
  skillRef: string
  skillNameAtLoad: string
  loadedHash: string
  loadedAt?: number
}

function rowToLoadedSkillRecord(row: Record<string, unknown>): BotLoadedSkillRecord {
  const source: SkillSourceKind = isValidSkillSourceKind(row.source) ? row.source : 'local'
  return {
    botId: String(row.bot_id),
    source,
    skillRef: String(row.skill_ref),
    skillNameAtLoad: String(row.skill_name_at_load ?? ''),
    loadedHash: String(row.loaded_hash ?? ''),
    loadedAt: Number(row.loaded_at ?? 0),
    notifiedHash: row.notified_hash === null || row.notified_hash === undefined ? null : String(row.notified_hash),
  }
}

function rowToWaitTaskRecord(row: Record<string, unknown>): BotWaitTaskRecord {
  const kind: BotWaitTaskKind = isBotWaitTaskKind(row.kind) ? row.kind : 'direct_wait'
  const status: BotTaskStatus = isBotTaskStatus(row.status) ? row.status : 'failed'
  return {
    id: String(row.id),
    ownerBotId: String(row.owner_bot_id),
    kind,
    targetBotId: String(row.target_bot_id),
    targetBotName: typeof row.target_bot_name === 'string' ? row.target_bot_name : String(row.target_bot_id),
    teamId: typeof row.team_id === 'string' ? row.team_id : null,
    teamSeq: row.team_seq === null || row.team_seq === undefined ? null : Number(row.team_seq),
    responseTeamSeq:
      row.response_team_seq === null || row.response_team_seq === undefined
        ? null
        : Number(row.response_team_seq),
    sourceMessageId: typeof row.source_message_id === 'string' ? row.source_message_id : null,
    toolCallId: typeof row.tool_call_id === 'string' ? row.tool_call_id : null,
    targetInboxId: typeof row.target_inbox_id === 'string' ? row.target_inbox_id : null,
    targetMessageId: typeof row.target_message_id === 'string' ? row.target_message_id : null,
    targetTurnId: typeof row.target_turn_id === 'string' ? row.target_turn_id : null,
    chainId: typeof row.chain_id === 'string' ? row.chain_id : null,
    traceId: typeof row.trace_id === 'string' ? row.trace_id : null,
    parentTurnId: typeof row.parent_turn_id === 'string' ? row.parent_turn_id : null,
    summary: typeof row.summary === 'string' ? row.summary : '',
    status,
    outcome: typeof row.outcome === 'string' ? row.outcome : null,
    failureReason: typeof row.failure_reason === 'string' ? row.failure_reason : null,
    cancelledBy: typeof row.cancelled_by === 'string' ? row.cancelled_by : null,
    createdAt: Number(row.created_at ?? 0),
    updatedAt: Number(row.updated_at ?? 0),
    startedAt: row.started_at === null || row.started_at === undefined ? null : Number(row.started_at),
    finishedAt: row.finished_at === null || row.finished_at === undefined ? null : Number(row.finished_at),
  }
}

function rowToRoutineRecord(row: Record<string, unknown>): BotRoutineRecord {
  const scheduleKind: RoutineScheduleKind =
    row.schedule_kind === 'cron'
      ? 'cron'
      : row.schedule_kind === 'manual'
        ? 'manual'
        : 'once'
  const rawLastStatus = typeof row.last_run_status === 'string' ? row.last_run_status : null
  const lastRunStatus: RoutineRunStatus | null =
    rawLastStatus === 'running' ||
    rawLastStatus === 'succeeded' ||
    rawLastStatus === 'failed' ||
    rawLastStatus === 'cancelled' ||
    rawLastStatus === 'skipped'
      ? rawLastStatus
      : null
  return {
    id: String(row.id),
    botId: String(row.bot_id),
    name: String(row.name),
    instructions: String(row.instructions),
    scheduleKind,
    runAt: row.run_at === null || row.run_at === undefined ? null : Number(row.run_at),
    cronExpression: typeof row.cron_expression === 'string' && row.cron_expression.trim() ? row.cron_expression.trim() : null,
    enabled: Number(row.enabled ?? 0) !== 0,
    nextRunAt: row.next_run_at === null || row.next_run_at === undefined ? null : Number(row.next_run_at),
    completedAt: row.completed_at === null || row.completed_at === undefined ? null : Number(row.completed_at),
    failedAt: row.failed_at === null || row.failed_at === undefined ? null : Number(row.failed_at),
    lastRunAt: row.last_run_at === null || row.last_run_at === undefined ? null : Number(row.last_run_at),
    lastRunStatus,
    lastRunError: typeof row.last_run_error === 'string' ? row.last_run_error : null,
    lastRunSummary: typeof row.last_run_summary === 'string' ? row.last_run_summary : null,
    scheduleRevision: Math.max(0, Number(row.schedule_revision ?? 0) || 0),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  }
}

function rowToRoutineRun(row: Record<string, unknown>): BotRoutineRun {
  const rawStatus = String(row.status)
  const status: RoutineRunStatus =
    rawStatus === 'running' ||
    rawStatus === 'succeeded' ||
    rawStatus === 'failed' ||
    rawStatus === 'cancelled' ||
    rawStatus === 'skipped'
      ? rawStatus
      : 'failed'
  const rawTrigger = String(row.trigger_kind)
  const triggerKind: RoutineTriggerKind =
    rawTrigger === 'retry' || rawTrigger === 'catch-up' || rawTrigger === 'manual' ? rawTrigger : 'scheduled'
  return {
    id: String(row.id),
    routineId: String(row.routine_id),
    scheduledFor: Number(row.scheduled_for),
    attempt: Math.max(1, Number(row.attempt ?? 1) || 1),
    maxAttempts: Math.max(1, Number(row.max_attempts ?? ROUTINE_MAX_ATTEMPTS) || ROUTINE_MAX_ATTEMPTS),
    status,
    triggerKind,
    retryable: row.retryable === null || row.retryable === undefined ? null : Number(row.retryable) !== 0,
    summary: typeof row.summary === 'string' ? row.summary : null,
    error: typeof row.error === 'string' ? row.error : null,
    startedAt: Number(row.started_at),
    finishedAt: row.finished_at === null || row.finished_at === undefined ? null : Number(row.finished_at),
    traceId: typeof row.trace_id === 'string' && row.trace_id.trim() ? row.trace_id.trim() : null,
    lineage: parseBotQueuedLineage(row.lineage_json) ?? null,
  }
}

function parseModelJson(raw: unknown): AiModelRef | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  try {
    const parsed = JSON.parse(raw) as { provider?: unknown; id?: unknown }
    const provider = typeof parsed.provider === 'string' ? parsed.provider.trim() : ''
    const id = typeof parsed.id === 'string' ? parsed.id.trim() : ''
    return provider && id ? { provider, id } : null
  } catch {
    return null
  }
}

function serializeModelJson(model: AiModelRef | null): string | null {
  if (!model || !model.provider.trim() || !model.id.trim()) return null
  return JSON.stringify({ provider: model.provider.trim(), id: model.id.trim() })
}

function parseMcpServersJson(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    return normalizeBotMcpServerNames(Array.isArray(parsed) ? parsed : [])
  } catch {
    return []
  }
}

function serializeMcpServersJson(names: readonly string[] | null | undefined): string | null {
  if (names === null || names === undefined) return null
  return JSON.stringify(normalizeBotMcpServerNames(names))
}

function parseCliLaunchConfigJson(raw: unknown): CliBotLaunchConfigSnapshot | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  try {
    const parsed = JSON.parse(raw) as Partial<CliBotLaunchConfigSnapshot> | null
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    if (!isSupportedCliBotHarness(parsed.harnessId)) return null
    if (typeof parsed.command !== 'string' || typeof parsed.commandLine !== 'string') return null
    return {
      harnessId: parsed.harnessId,
      command: parsed.command,
      args: Array.isArray(parsed.args) ? parsed.args.filter((a): a is string => typeof a === 'string') : [],
      commandLine: parsed.commandLine,
      effectiveModel: typeof parsed.effectiveModel === 'string' && parsed.effectiveModel.trim() ? parsed.effectiveModel.trim() : null,
      effectiveReasoningEffort:
        typeof parsed.effectiveReasoningEffort === 'string' && parsed.effectiveReasoningEffort.trim()
          ? parsed.effectiveReasoningEffort.trim()
          : null,
      resumed: Boolean(parsed.resumed),
      conversationId: typeof parsed.conversationId === 'string' && parsed.conversationId.trim() ? parsed.conversationId.trim() : null,
      launchedAt: typeof parsed.launchedAt === 'number' && Number.isFinite(parsed.launchedAt) ? parsed.launchedAt : 0,
    }
  } catch {
    return null
  }
}

function serializeCliLaunchConfigJson(config: CliBotLaunchConfigSnapshot | null | undefined): string | null {
  if (!config) return null
  return JSON.stringify(config)
}

function rowToBotRecord(row: Record<string, unknown>): BotRecord {
  const reasoning = validReasoningEffort(row.reasoning_effort) ?? null
  const parentBotId =
    typeof row.parent_bot_id === 'string' && row.parent_bot_id.trim() ? row.parent_bot_id.trim() : null
  const groupId =
    parentBotId === null && typeof row.group_id === 'string' && row.group_id.trim() ? row.group_id.trim() : null
  const id = String(row.id)
  const backend: BotBackendKind = isValidBotBackend(row.backend) ? row.backend : 'pi'
  const cliHarnessId: BotCliHarnessId | null =
    backend === 'cli-agent' && isSupportedCliBotHarness(row.cli_harness_id) ? row.cli_harness_id : null
  const cliModel =
    backend === 'cli-agent' && typeof row.cli_model === 'string' && row.cli_model.trim() ? row.cli_model.trim() : null
  const cliReasoningEffort =
    backend === 'cli-agent' && typeof row.cli_reasoning_effort === 'string' && row.cli_reasoning_effort.trim()
      ? row.cli_reasoning_effort.trim()
      : null
  const cliSessionId =
    backend === 'cli-agent' && typeof row.cli_session_id === 'string' && row.cli_session_id.trim()
      ? row.cli_session_id.trim()
      : null
  const cliLaunchConfig = backend === 'cli-agent' ? parseCliLaunchConfigJson(row.cli_launch_config) : null
  const avatar = normalizeBotAvatarFields(
    {
      avatarKind: row.avatar_kind,
      avatarColor: row.avatar_color,
      avatarEmoji: row.avatar_emoji,
      avatarImageVersion: row.avatar_image_version,
    },
    id,
  )
  const instructions =
    typeof row.instructions === 'string' && row.instructions.trim() ? row.instructions : null
  const templateId =
    typeof row.template_id === 'string' && row.template_id.trim() ? row.template_id.trim() : null
  const templateProvenance: BotTemplateProvenance | null = templateId
    ? {
        templateId,
        templateName: typeof row.template_name === 'string' ? row.template_name : templateId,
        templateRevision: Math.max(1, Number(row.template_revision ?? 1)),
        templateInstantiatedAt: Number(row.template_instantiated_at ?? row.created_at ?? 0),
        snapshotDigest: typeof row.template_snapshot_digest === 'string' ? row.template_snapshot_digest : '',
      }
    : null
  return {
    id,
    name: String(row.name),
    parentBotId,
    groupId,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    about: String(row.about ?? ''),
    instructions,
    templateProvenance,
    backend,
    cliHarnessId,
    cliModel,
    cliReasoningEffort,
    cliSessionId,
    cliLaunchConfig,
    model: parseModelJson(row.model),
    reasoningEffort: reasoning,
    settings: parseBotSettingsJson(row.settings),
    mcpServers: parseMcpServersJson(row.mcp_servers),
    piSessionFile: typeof row.pi_session_file === 'string' && row.pi_session_file.trim() ? row.pi_session_file.trim() : null,
    greeted: Number(row.greeted ?? 0) !== 0,
    lastMessage: typeof row.last_message === 'string' ? row.last_message : null,
    lastMessageAt: row.last_message_at === null || row.last_message_at === undefined ? null : Number(row.last_message_at),
    idleCompactionAnchorAt:
      row.idle_compaction_anchor_at === null || row.idle_compaction_anchor_at === undefined
        ? null
        : Number(row.idle_compaction_anchor_at),
    unread: Math.max(0, Number(row.unread ?? 0) || 0),
    pinned: Number(row.pinned ?? 0) !== 0,
    adminAccess: Number(row.admin_access ?? 0) !== 0,
    disabled: Number(row.disabled ?? 0) !== 0,
    avatarKind: avatar.avatarKind,
    avatarColor: avatar.avatarColor,
    avatarEmoji: avatar.avatarEmoji,
    avatarImageVersion: avatar.avatarImageVersion,
  }
}

function rowToBotGroup(row: Record<string, unknown>): BotGroup {
  return {
    id: String(row.id),
    name: String(row.name),
    position: Number(row.position ?? 0),
    collapsed: Number(row.collapsed ?? 0) !== 0,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  }
}

const BUILTIN_GROUP_COLLAPSED_KEY_PREFIX = 'builtin_group_collapsed:'

function rowToMessageRow(row: Record<string, unknown>): BotMessageRow {
  return {
    id: Number(row.id),
    botId: String(row.bot_id),
    role: (row.role === 'user' || row.role === 'assistant' || row.role === 'system' ? row.role : 'system') as BotMessageRole,
    kind: (row.kind === 'text' ||
      row.kind === 'thinking' ||
      row.kind === 'tool' ||
      row.kind === 'approval' ||
      row.kind === 'notice' ||
      row.kind === 'notification'
      ? row.kind
      : 'notice') as BotMessageKind,
    toolName: typeof row.tool_name === 'string' && row.tool_name.trim() ? row.tool_name.trim() : null,
    payload: String(row.payload ?? '{}'),
    searchText: typeof row.search_text === 'string' ? row.search_text : '',
    at: Number(row.at),
  }
}

function rowToMessagePin(row: Record<string, unknown>): BotMessagePin {
  const botId = String(row.bot_id)
  const messageId = Number(row.message_id)
  const at = Number(row.at)
  const pinnedAt = Number(row.pinned_at)
  const role: 'user' | 'assistant' = row.role === 'assistant' ? 'assistant' : 'user'
  const pinnedBy: BotMessagePinAttribution =
    row.pinned_by_kind === 'bot'
      ? {
          kind: 'bot',
          botId:
            typeof row.pinned_by_bot_id === 'string' && row.pinned_by_bot_id.trim()
              ? row.pinned_by_bot_id.trim()
              : botId,
          name:
            (typeof row.resolved_pinner_name === 'string' && row.resolved_pinner_name.trim()) ||
            (typeof row.pinned_by_name === 'string' && row.pinned_by_name.trim()) ||
            (typeof row.pinned_by_bot_id === 'string' && row.pinned_by_bot_id.trim()) ||
            botId,
        }
      : { kind: 'user' }

  let rawExcerpt = typeof row.search_text === 'string' ? row.search_text.trim() : ''
  if (!rawExcerpt && typeof row.payload === 'string') {
    const parsed = parsePersistedItem({ id: messageId, payload: row.payload, at })
    if (parsed?.kind === 'user') {
      rawExcerpt = parsed.text.trim() || formatAttachmentSummaryPreview(parsed.attachments)
    } else if (parsed?.kind === 'assistant') {
      rawExcerpt =
        parsed.text.trim() ||
        parsed.error?.trim() ||
        formatAttachmentSummaryPreview(parsed.attachments)
    } else if (parsed?.kind === 'outgoing_bot_message') {
      rawExcerpt =
        parsed.text.trim() || formatAttachmentSummaryPreview(parsed.attachments)
    } else if (parsed?.kind === 'outgoing_cli_agent_message') {
      rawExcerpt = parsed.text.trim()
    }
  }
  const excerpt = botMessagePreview(rawExcerpt, 200)

  return {
    messageId,
    botId,
    role,
    kind: 'text',
    at,
    pinnedAt,
    pinnedBy,
    excerpt,
  }
}

function rowToKnowledgeItem(row: Record<string, unknown>): BotKnowledgeItem {
  const kind: BotKnowledgeKind =
    row.kind === 'skill' ? 'skill' : row.kind === 'memory' ? 'memory' : 'rule'
  return {
    id: Number(row.id),
    botId: String(row.bot_id),
    kind,
    name: typeof row.name === 'string' && row.name.trim() ? row.name : null,
    description: typeof row.description === 'string' && row.description.trim() ? row.description : null,
    content: String(row.content ?? ''),
    sourceMessageId:
      row.source_message_id === null || row.source_message_id === undefined ? null : Number(row.source_message_id),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    lastUsedAt: row.last_used_at === null || row.last_used_at === undefined ? null : Number(row.last_used_at),
  }
}

function rowToMemoryTagItem(row: Record<string, unknown>): BotMemoryTagItem {
  return {
    id: Number(row.id),
    botId: String(row.bot_id),
    name: String(row.name ?? ''),
    normalizedName: String(row.normalized_name ?? ''),
    memoryCount: Number(row.memory_count ?? 0),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  }
}

function knowledgeToRuleItem(item: BotKnowledgeItem): BotRuleItem {
  return {
    id: item.id,
    botId: item.botId,
    content: item.content,
    sourceMessageId: item.sourceMessageId,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    lastUsedAt: item.lastUsedAt,
  }
}

function rowToToolApprovalRecord(row: Record<string, unknown>): BotToolApprovalRecord {
  return {
    botId: String(row.bot_id),
    toolName: String(row.tool_name),
    policy: 'always',
    updatedAt: Number(row.updated_at),
  }
}

function parseHttpStatusesJson(raw: unknown): BotAiExchangeAttempt[] {
  if (typeof raw !== 'string' || !raw.trim()) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object' && !Array.isArray(item)))
      .map((item, idx) => {
        const rawError = typeof item.error === 'string' && item.error.trim() ? redact(item.error.trim()) : undefined
        const error = rawError && !containsAffinityToken(rawError) ? rawError : undefined
        return {
          attempt: typeof item.attempt === 'number' && item.attempt > 0 ? Math.floor(item.attempt) : idx + 1,
          status: typeof item.status === 'number' && Number.isFinite(item.status) ? Math.floor(item.status) : null,
          at: typeof item.at === 'number' && Number.isFinite(item.at) ? Math.floor(item.at) : 0,
          ...(error ? { error } : {}),
        }
      })
  } catch {
    return []
  }
}

function parseHttpHeadersJson(raw: unknown): BotAiExchangeHttpDiagnostics | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  try {
    return sanitizeHttpDiagnostics(JSON.parse(raw))
  } catch {
    return null
  }
}

function parseNullableJson(raw: unknown): unknown | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

function normalizeExchangeStatus(raw: unknown): BotAiExchangeStatus {
  if (raw === 'error' || raw === 'aborted') return raw
  return 'ok'
}

function rowToAiExchangeSummary(row: Record<string, unknown>): BotAiExchangeSummary {
  const botId = String(row.bot_id)
  const resolvedName =
    (typeof row.resolved_bot_name === 'string' && row.resolved_bot_name.trim()) ||
    (typeof row.bot_name === 'string' && row.bot_name.trim()) ||
    botId
  return {
    id: String(row.id),
    botId,
    botName: resolvedName,
    sessionId: typeof row.session_id === 'string' && row.session_id.trim() ? row.session_id : null,
    source: (typeof row.source === 'string' && row.source.trim() ? row.source.trim() : 'chat') as BotAiExchangeSource,
    provider: typeof row.provider === 'string' && row.provider.trim() ? row.provider : null,
    model: typeof row.model === 'string' && row.model.trim() ? row.model : null,
    api: typeof row.api === 'string' && row.api.trim() ? row.api : null,
    reasoningLevel: typeof row.reasoning_level === 'string' && row.reasoning_level.trim() ? row.reasoning_level : null,
    status: normalizeExchangeStatus(row.status),
    createdAt: Number(row.created_at),
    completedAt: Number(row.completed_at),
    durationMs: Math.max(0, Number(row.duration_ms ?? 0) || 0),
    httpStatuses: parseHttpStatusesJson(row.http_statuses_json),
    error: typeof row.error === 'string' && row.error.length > 0 ? sanitizeNonLazyAffinityError(redact(row.error)) : null,
    messageCount: Math.max(0, Number(row.message_count ?? 0) || 0),
    toolCount: Math.max(0, Number(row.tool_count ?? 0) || 0),
    requestChars: Math.max(0, Number(row.request_chars ?? 0) || 0),
    responseChars: Math.max(0, Number(row.response_chars ?? 0) || 0),
    requestEstTokens: Math.max(0, Number(row.request_est_tokens ?? 0) || 0),
    responseEstTokens: Math.max(0, Number(row.response_est_tokens ?? 0) || 0),
  }
}

function rowToAiExchangeDetail(row: Record<string, unknown>): BotAiExchangeDetail {
  return {
    ...rowToAiExchangeSummary(row),
    canonicalContext: parseNullableJson(row.canonical_context_json),
    providerPayload: parseNullableJson(row.provider_payload_json),
    response: parseNullableJson(row.response_json),
    trigger: parseStoredExchangeTrigger(row.trigger_json),
    httpHeaders: parseHttpHeadersJson(row.http_headers_json),
  }
}

function validAttachmentKind(value: unknown): BotAttachmentKind {
  if (
    value === 'image' ||
    value === 'video' ||
    value === 'audio' ||
    value === 'document' ||
    value === 'text' ||
    value === 'file'
  ) {
    return value
  }
  return 'file'
}

function validExtractionStatus(value: unknown): BotAttachmentExtractionStatus {
  if (
    value === 'pending' ||
    value === 'extracting' ||
    value === 'done' ||
    value === 'failed' ||
    value === 'skipped' ||
    value === 'unavailable'
  ) {
    return value
  }
  return 'pending'
}

function optionalIntCol(value: unknown): number | null {
  if (value === null || value === undefined) return null
  const num = Number(value)
  return Number.isFinite(num) ? Math.floor(num) : null
}

function rowToAttachmentRecord(row: Record<string, unknown>, messageIds?: number[]): BotAttachmentRecord {
  const rowMsgId = row.message_id === null || row.message_id === undefined ? null : Number(row.message_id)
  const resolvedMessageIds = messageIds !== undefined ? messageIds : rowMsgId !== null ? [rowMsgId] : []
  const primaryMessageId = rowMsgId ?? (resolvedMessageIds.length > 0 ? resolvedMessageIds[0] : null)
  return {
    id: String(row.id),
    botId: String(row.bot_id),
    messageId: primaryMessageId,
    ...(resolvedMessageIds.length > 0 ? { messageIds: resolvedMessageIds } : {}),
    knowledgeId: row.knowledge_id === null || row.knowledge_id === undefined ? null : Number(row.knowledge_id),
    storedName: String(row.stored_name ?? ''),
    storedPath: String(row.stored_path ?? ''),
    originalPath: typeof row.original_path === 'string' && row.original_path.trim() ? row.original_path : null,
    originalName: String(row.original_name ?? ''),
    mimeType: String(row.mime_type ?? 'application/octet-stream'),
    sizeBytes: Math.max(0, Number(row.size_bytes ?? 0) || 0),
    kind: validAttachmentKind(row.kind),
    extractionStatus: validExtractionStatus(row.extraction_status),
    extractionError: typeof row.extraction_error === 'string' && row.extraction_error.trim() ? row.extraction_error : null,
    extractedText: typeof row.extracted_text === 'string' ? row.extracted_text : '',
    imageDescription: typeof row.image_description === 'string' ? row.image_description : '',
    contentHash: typeof row.content_hash === 'string' && row.content_hash.trim() ? row.content_hash.trim() : null,
    thumbnailPath: typeof row.thumbnail_path === 'string' && row.thumbnail_path.trim() ? row.thumbnail_path.trim() : null,
    mediaDurationMs: optionalIntCol(row.media_duration_ms),
    mediaWidth: optionalIntCol(row.media_width),
    mediaHeight: optionalIntCol(row.media_height),
    createdAt: Number(row.created_at ?? 0),
  }
}

/** Map a transcript item to its SQLite `bot_messages` `(role, kind, toolName)` columns. */
export function classifyTranscriptItem(item: AgentTranscriptItem): {
  role: BotMessageRole
  kind: BotMessageKind
  toolName: string | null
} {
  switch (item.kind) {
    case 'user':
      return { role: item.origin?.kind === 'system' ? 'system' : 'user', kind: 'text', toolName: null }
    case 'assistant':
      return {
        role: 'assistant',
        kind: item.thinking && !item.text && !item.error && !item.attachments?.length ? 'thinking' : 'text',
        toolName: null,
      }
    case 'tool': {
      const name = typeof item.name === 'string' ? item.name.trim() : ''
      return { role: 'assistant', kind: 'tool', toolName: name || null }
    }
    case 'approval':
      return { role: 'system', kind: 'approval', toolName: null }
    case 'notice':
      return { role: 'system', kind: 'notice', toolName: null }
    case 'notification':
      return { role: 'assistant', kind: 'notification', toolName: null }
    case 'outgoing_bot_message':
    case 'outgoing_cli_agent_message':
      return { role: 'assistant', kind: 'text', toolName: null }
  }
}

/**
 * Extract plain searchable text for FTS5 indexing from a transcript item.
 * Indexes user text, assistant text (excluding thinking), attachment names/IDs,
 * and tool summaries — never raw JSON payloads, thinking text, or compaction/system notices.
 */
export function extractMessageSearchText(item: AgentTranscriptItem): string {
  switch (item.kind) {
    case 'user': {
      const parts: string[] = []
      const text = item.text.trim()
      if (text) parts.push(text)
      for (const att of item.attachments ?? []) {
        const name = att.name.trim()
        if (name) parts.push(name)
        const id = att.attachmentId?.trim()
        if (id) parts.push(id)
      }
      return parts.join(' ')
    }
    case 'assistant': {
      const parts: string[] = []
      const text = item.text.trim()
      if (text) parts.push(text)
      else if (item.error?.trim()) parts.push(item.error.trim())
      for (const att of item.attachments ?? []) {
        const name = att.name.trim()
        if (name) parts.push(name)
        const id = att.attachmentId?.trim()
        if (id) parts.push(id)
      }
      return parts.join(' ')
    }
    case 'tool': {
      const name = item.name.trim()
      const summary = item.summary.trim()
      if (name && summary) return `${name}: ${summary}`
      return name || summary
    }
    case 'approval':
    case 'notice':
      return ''
    case 'notification':
      return [item.title?.trim(), item.message.trim()].filter(Boolean).join(' ')
    case 'outgoing_bot_message': {
      const parts: string[] = []
      const recipient = item.targetBotName?.trim() || item.targetBotId.trim()
      if (recipient) parts.push(`To ${recipient}`)
      const text = item.text.trim()
      if (text) parts.push(text)
      for (const att of item.attachments ?? []) {
        const name = att.name.trim()
        if (name) parts.push(name)
        const id = att.attachmentId?.trim()
        if (id) parts.push(id)
      }
      return parts.join(' ')
    }
    case 'outgoing_cli_agent_message': {
      const parts: string[] = []
      const recipient = item.cliAgentName?.trim() || item.cliAgentId.trim()
      if (recipient) parts.push(`To ${recipient}`)
      const cliAgentId = item.cliAgentId.trim()
      if (cliAgentId && cliAgentId !== recipient) parts.push(cliAgentId)
      if (item.templateName?.trim()) parts.push(item.templateName.trim())
      if (item.harnessName?.trim()) parts.push(item.harnessName.trim())
      if (item.branch?.trim()) parts.push(item.branch.trim())
      const text = item.text.trim()
      if (text) parts.push(text)
      return parts.join(' ')
    }
  }
}

/** Normalize rule text for duplicate detection (case-, whitespace-, and trailing-punctuation-insensitive). */
export function normalizeRuleKey(content: string): string {
  return content
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/[.!?]+$/g, '')
    .toLowerCase()
}

/**
 * Build safe FTS5 MATCH query strings from arbitrary user/LLM text.
 * Quotes tokens so punctuation like hyphens (`ORION-9942`) or colons (`err: 42`)
 * never trigger FTS5 syntax errors or unintended column/NOT operators.
 */
export function buildFtsQueries(raw: string): { strict: string; fallback: string | null } | null {
  const terms: string[] = []
  const tokenPattern = /"([^"]+)"|(\S+)/g
  let match: RegExpExecArray | null
  while ((match = tokenPattern.exec(raw)) !== null) {
    const rawTerm = (match[1] ?? match[2] ?? '').trim()
    if (!rawTerm || !/[\p{L}\p{N}]/u.test(rawTerm)) continue
    const escaped = rawTerm.replace(/"/g, '""')
    terms.push(`"${escaped}"`)
  }
  if (terms.length === 0) return null
  return {
    strict: terms.join(' '),
    fallback: terms.length > 1 ? terms.join(' OR ') : null,
  }
}

function parsePersistedItem(row: Pick<BotMessageRow, 'id' | 'payload' | 'at'>): AgentTranscriptItem | null {
  let raw: unknown
  try {
    raw = JSON.parse(row.payload)
  } catch {
    return null
  }
  if (!raw || typeof raw !== 'object') return null
  const obj = raw as Record<string, unknown>
  const kind = obj.kind
  if (kind === 'user') {
    const quote = parseMessageQuote(obj.quote)
    const origin = parseMessageOrigin(obj.origin)
    const chain = parseMessageChain(obj.chain)
    const attachments = Array.isArray(obj.attachments) ? (obj.attachments as AgentAttachmentInfo[]) : undefined
    return {
      kind: 'user',
      text: typeof obj.text === 'string' ? obj.text : '',
      id: String(row.id),
      at: row.at,
      ...(attachments?.length ? { attachments } : {}),
      ...(quote ? { quote } : {}),
      ...(origin ? { origin } : {}),
      ...(chain ? { chain } : {}),
    }
  }
  if (kind === 'assistant') {
    const attachments = Array.isArray(obj.attachments) ? (obj.attachments as AgentAttachmentInfo[]) : undefined
    return {
      kind: 'assistant',
      text: typeof obj.text === 'string' ? obj.text : '',
      thinking: typeof obj.thinking === 'string' ? obj.thinking : '',
      ...(attachments?.length ? { attachments } : {}),
      ...(typeof obj.error === 'string' && obj.error ? { error: obj.error } : {}),
      streaming: false,
      id: String(row.id),
      at: row.at,
      ...(typeof obj.thinkingDurationMs === 'number' && Number.isFinite(obj.thinkingDurationMs)
        ? { thinkingDurationMs: obj.thinkingDurationMs }
        : {}),
    }
  }
  if (kind === 'tool') {
    const status = obj.status === 'running' || obj.status === 'done' || obj.status === 'error' ? obj.status : 'done'
    const approvalRaw = obj.approval as { requestId?: unknown; answer?: unknown; allowAlways?: unknown } | undefined
    const approval =
      approvalRaw &&
      typeof approvalRaw.requestId === 'string' &&
      (approvalRaw.answer === 'pending' || approvalRaw.answer === 'allowed' || approvalRaw.answer === 'denied')
        ? {
            requestId: approvalRaw.requestId,
            answer: approvalRaw.answer as AgentApprovalState,
            ...(approvalRaw.allowAlways === false ? { allowAlways: false } : {}),
          }
        : undefined
    return {
      kind: 'tool',
      id: typeof obj.id === 'string' ? obj.id : String(row.id),
      messageId: String(row.id),
      name: typeof obj.name === 'string' ? obj.name : 'tool',
      ...(typeof obj.rawToolName === 'string' && obj.rawToolName.trim() ? { rawToolName: obj.rawToolName.trim() } : {}),
      summary: typeof obj.summary === 'string' ? obj.summary : '',
      ...(typeof obj.input === 'string' ? { input: obj.input } : {}),
      ...(typeof obj.rawArgs === 'string' ? { rawArgs: obj.rawArgs, hasRawArgs: true } : obj.hasRawArgs === true ? { hasRawArgs: true } : {}),
      ...(obj.rawArgsTruncated === true ? { rawArgsTruncated: true } : {}),
      ...(typeof obj.rawArgsTotalChars === 'number' && Number.isFinite(obj.rawArgsTotalChars) && obj.rawArgsTotalChars >= 0
        ? { rawArgsTotalChars: Math.floor(obj.rawArgsTotalChars) }
        : {}),
      status,
      output: typeof obj.output === 'string' ? obj.output : '',
      ...(typeof obj.outputTotalChars === 'number' && Number.isFinite(obj.outputTotalChars) && obj.outputTotalChars >= 0
        ? { outputTotalChars: Math.floor(obj.outputTotalChars) }
        : {}),
      ...(obj.outputStorageTruncated === true ? { outputStorageTruncated: true } : {}),
      at: row.at,
      ...(typeof obj.durationMs === 'number' && Number.isFinite(obj.durationMs) ? { durationMs: obj.durationMs } : {}),
      ...(typeof obj.linkedOutgoingMessageId === 'string' && obj.linkedOutgoingMessageId.trim()
        ? { linkedOutgoingMessageId: obj.linkedOutgoingMessageId.trim() }
        : {}),
      ...(() => {
        const teamResponse = parseTeamResponseMeta(obj.teamResponse ?? obj.channelResponse)
        return teamResponse ? { teamResponse } : {}
      })(),
      ...(approval ? { approval } : {}),
    }
  }
  if (kind === 'approval') {
    const answer = obj.answer === 'pending' || obj.answer === 'allowed' || obj.answer === 'denied' ? obj.answer : 'denied'
    return {
      kind: 'approval',
      requestId: typeof obj.requestId === 'string' ? obj.requestId : String(row.id),
      tool: typeof obj.tool === 'string' ? obj.tool : 'tool',
      summary: typeof obj.summary === 'string' ? obj.summary : '',
      answer,
      ...(obj.allowAlways === false ? { allowAlways: false } : {}),
      at: row.at,
    }
  }
  if (kind === 'notice') {
    const tone = obj.tone === 'error' ? 'error' : 'info'
    return {
      kind: 'notice',
      text: typeof obj.text === 'string' ? obj.text : '',
      tone,
      id: String(row.id),
      at: row.at,
    }
  }
  if (kind === 'notification') {
    const notificationId =
      typeof obj.notificationId === 'string' && obj.notificationId.trim()
        ? obj.notificationId.trim()
        : `notif-${row.id}`
    const botId = typeof obj.botId === 'string' ? obj.botId.trim() : ''
    const botName = typeof obj.botName === 'string' && obj.botName.trim() ? obj.botName.trim() : undefined
    const title = typeof obj.title === 'string' && obj.title.trim() ? obj.title.trim() : undefined
    const message = typeof obj.message === 'string' ? obj.message : ''
    const meta = parseBotNotificationMeta(obj.meta)
    return {
      kind: 'notification',
      notificationId,
      id: String(row.id),
      botId,
      ...(botName ? { botName } : {}),
      ...(title ? { title } : {}),
      message,
      at: row.at,
      ...(meta ? { meta } : {}),
    }
  }
  if (kind === 'outgoing_bot_message') {
    const targetBotId = typeof obj.targetBotId === 'string' ? obj.targetBotId.trim() : ''
    const targetBotName =
      typeof obj.targetBotName === 'string' && obj.targetBotName.trim() ? obj.targetBotName.trim() : undefined
    const targetRole: OutgoingBotMessageTargetRole | undefined =
      obj.targetRole === 'parent' || obj.targetRole === 'sub-bot' || obj.targetRole === 'peer'
        ? obj.targetRole
        : undefined
    const deliveryStatus: OutgoingBotMessageDeliveryStatus =
      obj.deliveryStatus === 'queued' ? 'queued' : 'delivered'
    const toolName: OutgoingBotMessageToolName =
      obj.toolName === 'respond_to_message' ? 'respond_to_message' : 'message_bot'
    const toolCallId =
      typeof obj.toolCallId === 'string' && obj.toolCallId.trim() ? obj.toolCallId.trim() : undefined
    const directKind: DirectBotMessageKind | undefined =
      obj.directKind === 'request' || obj.directKind === 'reply' ? obj.directKind : undefined
    const replyTo = parseDirectBotMessageReplyTo(obj.replyTo)
    const recipientMessageId =
      typeof obj.recipientMessageId === 'string' && obj.recipientMessageId.trim()
        ? obj.recipientMessageId.trim()
        : undefined
    const quote = parseMessageQuote(obj.quote)
    const chain = parseMessageChain(obj.chain)
    const attachments = Array.isArray(obj.attachments) ? (obj.attachments as AgentAttachmentInfo[]) : undefined
    return {
      kind: 'outgoing_bot_message',
      id: String(row.id),
      text: typeof obj.text === 'string' ? obj.text : '',
      targetBotId,
      ...(targetBotName ? { targetBotName } : {}),
      ...(targetRole ? { targetRole } : {}),
      deliveryStatus,
      toolName,
      ...(toolCallId ? { toolCallId } : {}),
      ...(directKind ? { directKind } : {}),
      ...(replyTo ? { replyTo } : {}),
      ...(attachments?.length ? { attachments } : {}),
      ...(quote ? { quote } : {}),
      ...(chain ? { chain } : {}),
      ...(recipientMessageId ? { recipientMessageId } : {}),
      at: row.at,
    }
  }
  if (kind === 'outgoing_cli_agent_message') {
    const cliAgentId = typeof obj.cliAgentId === 'string' ? obj.cliAgentId.trim() : ''
    const cliAgentName =
      typeof obj.cliAgentName === 'string' && obj.cliAgentName.trim() ? obj.cliAgentName.trim() : undefined
    const harnessId =
      typeof obj.harnessId === 'string' && obj.harnessId.trim() ? obj.harnessId.trim() : undefined
    const harnessName =
      typeof obj.harnessName === 'string' && obj.harnessName.trim() ? obj.harnessName.trim() : undefined
    const templateName =
      typeof obj.templateName === 'string' && obj.templateName.trim() ? obj.templateName.trim() : undefined
    const branch = typeof obj.branch === 'string' && obj.branch.trim() ? obj.branch.trim() : undefined
    const repoLabel =
      typeof obj.repoLabel === 'string' && obj.repoLabel.trim() ? obj.repoLabel.trim() : undefined
    const worktreeLabel =
      typeof obj.worktreeLabel === 'string' && obj.worktreeLabel.trim() ? obj.worktreeLabel.trim() : undefined
    const deliveryKind: OutgoingCliAgentMessageDeliveryKind =
      obj.deliveryKind === 'started' || obj.deliveryKind === 'resumed' ? obj.deliveryKind : 'sent'
    const toolName: OutgoingCliAgentMessageToolName =
      obj.toolName === 'start_cli_agent' || obj.toolName === 'resume_cli_agent'
        ? obj.toolName
        : 'send_cli_agent_message'
    const toolCallId =
      typeof obj.toolCallId === 'string' && obj.toolCallId.trim() ? obj.toolCallId.trim() : undefined
    return {
      kind: 'outgoing_cli_agent_message',
      id: String(row.id),
      text: typeof obj.text === 'string' ? obj.text : '',
      cliAgentId,
      ...(cliAgentName ? { cliAgentName } : {}),
      ...(harnessId ? { harnessId } : {}),
      ...(harnessName ? { harnessName } : {}),
      ...(templateName ? { templateName } : {}),
      ...(branch ? { branch } : {}),
      ...(repoLabel ? { repoLabel } : {}),
      ...(worktreeLabel ? { worktreeLabel } : {}),
      deliveryKind,
      toolName,
      ...(toolCallId ? { toolCallId } : {}),
      at: row.at,
    }
  }
  return null
}

export interface HydratedTranscriptPage {
  transcript: AgentTranscript
  rowIds: Map<number, number>
  page: BotTranscriptPageMeta
}

export interface ClearBotConversationDbResult {
  bot: BotRecord
  deletedMessages: number
  deletedPins: number
  removedAttachments: BotAttachmentRecord[]
  knowledgeSourceIdsCleared: number
  detachedWaitSourceMessageCount: number
  clearedLoadedSkills: number
  previousPiSessionFile: string | null
  previousCliSessionId: string | null
}

export interface InsertBotBootstrapRoutine {
  id: string
  name: string
  instructions: string
  cronExpression: string
  enabled: boolean
  nextRunAt: number | null
}

export interface InsertBotBootstrap {
  rules?: readonly string[]
  localSkills?: readonly BotTemplateLocalSkill[]
  librarySkillIds?: readonly number[]
  routines?: readonly InsertBotBootstrapRoutine[]
}

export interface InsertBotResult {
  joinedEvent: BotTeamEvent | null
  routines: BotRoutineRecord[]
}

export interface BotsDb {
  readonly filePath: string
  readonly metrics: BotMetricsStore
  readonly skillLibrary: SkillLibraryDb
  readonly botTemplates: BotTemplatesDb
  readonly teamCards: BotTeamCardsDb
  getJournalMode(): string
  getSchemaVersion(): number
  listBots(): BotRecord[]
  listChildBots(parentBotId: string): BotRecord[]
  getBot(id: string): BotRecord | null
  insertBot(
    bot: Omit<
      BotRecord,
      | 'parentBotId'
      | 'groupId'
      | 'pinned'
      | 'adminAccess'
      | 'disabled'
      | 'mcpServers'
      | 'avatarKind'
      | 'avatarColor'
      | 'avatarEmoji'
      | 'avatarImageVersion'
      | 'backend'
      | 'cliHarnessId'
      | 'cliModel'
      | 'cliReasoningEffort'
      | 'cliSessionId'
      | 'cliLaunchConfig'
      | 'idleCompactionAnchorAt'
      | 'instructions'
      | 'templateProvenance'
    > & {
      parentBotId?: string | null
      groupId?: string | null
      pinned?: boolean
      mcpServers?: string[]
      avatarKind?: BotAvatarKind
      avatarColor?: BotAvatarColorId
      avatarEmoji?: string
      avatarImageVersion?: string | null
      backend?: BotBackendKind
      cliHarnessId?: BotCliHarnessId | null
      cliModel?: string | null
      cliReasoningEffort?: string | null
      cliSessionId?: string | null
      cliLaunchConfig?: CliBotLaunchConfigSnapshot | null
      idleCompactionAnchorAt?: number | null
      instructions?: string | null
      templateProvenance?: BotTemplateProvenance | null
    },
    bootstrap?: InsertBotBootstrap,
  ): InsertBotResult
  rollbackInsertedBot(
    id: string,
    options?: { teamId?: string | null; joinedEventSeq?: number | null },
  ): void
  updateBot(
    id: string,
    patch: {
      name?: string
      about?: string
      instructions?: string | null
      cliModel?: string | null
      cliReasoningEffort?: string | null
      cliSessionId?: string | null
      cliLaunchConfig?: CliBotLaunchConfigSnapshot | null
      model?: AiModelRef | null
      reasoningEffort?: AiReasoningEffort | null
      settings?: BotSettings
      mcpServers?: string[]
      piSessionFile?: string | null
      greeted?: boolean
      lastMessage?: string | null
      lastMessageAt?: number | null
      idleCompactionAnchorAt?: number | null
      unread?: number
      avatarKind?: BotAvatarKind
      avatarColor?: BotAvatarColorId
      avatarEmoji?: string
      avatarImageVersion?: string | null
      updatedAt: number
    },
  ): BotRecord | null
  /** Persist only `idle_compaction_anchor_at` without touching UI message timestamps or ordering. */
  setIdleCompactionAnchor(id: string, anchorAt: number | null): boolean
  setBotPinned(id: string, pinned: boolean, now?: number): BotRecord | null
  setBotAdminAccess(id: string, adminAccess: boolean, now?: number): BotRecord | null
  setBotDisabled(id: string, disabled: boolean, now?: number): BotRecord | null
  listGroups(): BotGroup[]
  getGroup(id: string): BotGroup | null
  createGroup(input: { id: string; name?: string; now?: number }): BotGroup
  renameGroup(id: string, name: string, now?: number): BotGroup
  deleteGroup(id: string): { deleted: boolean; ungroupedBotIds: string[] }
  reorderGroups(orderedIds: readonly string[], now?: number): BotGroup[]
  getBuiltinGroupCollapsed(): BotBuiltinGroupCollapseState
  setGroupCollapsed(id: string, collapsed: boolean, now?: number): BotGroup | BotBuiltinGroupCollapseState
  setBotGroup(botId: string, groupId: string | null, options?: { unpin?: boolean; now?: number }): BotRecord
  incrementUnread(id: string, updatedAt: number): void
  clearUnread(id: string): boolean
  clearBotConversation(botId: string, options?: { clearedAt?: number }): ClearBotConversationDbResult | null
  deleteBot(id: string): boolean
  reserveMessageId(): number
  insertMessage(botId: string, item: AgentTranscriptItem, at: number, reservedId?: number): number
  updateMessage(messageId: number, item: AgentTranscriptItem, at: number): void
  findMessageByInboxId(botId: string, inboxMessageId: string): number | null
  listMessages(botId: string): BotMessageRow[]
  searchMessages(botId: string, options: BotMessageSearchOptions): BotMessageSearchHit[]
  readMessage(botId: string, messageId: number): BotReadableMessage | null
  pinMessage(botId: string, messageId: number, by: BotMessagePinAttribution, now?: number): BotMessagePinResult
  unpinMessage(botId: string, messageId: number, options?: { unpinUserPin?: boolean }): BotMessageUnpinResult
  listPinnedMessages(botId: string, options?: { limit?: number }): BotMessagePin[]
  listPinnedMessagesByMessageIds(botId: string, messageIds: readonly number[]): BotMessagePin[]
  getMessagePin(botId: string, messageId: number): BotMessagePin | null
  getBotDetailCounts(botId: string): BotDetailCounts
  getLatestMessageId(botId: string): number | null
  /**
   * Compute local compaction eligibility and approximate token size for a CLI-backed bot
   * strictly from persisted `bot_messages` since the latest successful compaction or reset notice.
   * Never makes provider calls.
   */
  getCliCompactionContextStats(botId: string): {
    estimatedTokens: number
    estimatedTokensUnknown: boolean
    alreadyCompacted: boolean
    hasHistory: boolean
  }
  /** Fast O(1) check for whether a CLI-backed bot has any uncompacted conversational history since its latest compaction/reset notice. */
  hasCliCompactableHistory(botId: string): boolean
  getPersistedMessageItem(
    botId: string,
    messageId: number,
  ): { id: number; item: AgentTranscriptItem; at: number } | null
  hasActiveRoutineRunForBot(botId: string): boolean
  listKnowledge(
    botId: string,
    options?: { kind?: BotKnowledgeKind; query?: string; tags?: readonly string[]; limit?: number },
  ): BotKnowledgeItem[]
  listKnowledgeForAgentsMd(botId: string): BotKnowledgeItem[]
  listSkillsForAgentsMd(botId: string): BotKnowledgeItem[]
  saveMemory(botId: string, input: SaveMemoryDbInput): SaveBotMemoryResult
  listMemoryTags(botId: string): BotMemoryTagItem[]
  createMemoryTag(botId: string, name: string, now?: number): { tag: BotMemoryTagItem; created: boolean }
  renameMemoryTag(
    botId: string,
    tagRef: MemoryTagRefInput,
    newName: string,
    now?: number,
  ): { tag: BotMemoryTagItem; previousName: string; updated: boolean }
  deleteMemoryTag(botId: string, tagRef: MemoryTagRefInput): { tag: BotMemoryTagItem; unlinkedCount: number } | null
  addTagToMemory(
    botId: string,
    memoryId: number,
    tagRef: MemoryTagRefInput,
    now?: number,
  ): { memory: BotKnowledgeItem; tag: BotMemoryTagItem; added: boolean }
  removeTagFromMemory(
    botId: string,
    memoryId: number,
    tagRef: MemoryTagRefInput,
  ): { memory: BotKnowledgeItem; tag: BotMemoryTagItem; removed: boolean }
  upsertLoadedSkill(input: UpsertLoadedSkillInput): BotLoadedSkillRecord
  updateLoadedSkillIfPresent(input: UpsertLoadedSkillInput): BotLoadedSkillRecord | null
  getLoadedSkill(botId: string, source: SkillSourceKind, skillRef: string): BotLoadedSkillRecord | null
  listLoadedSkillsForBot(botId: string): BotLoadedSkillRecord[]
  markLoadedSkillNotified(
    botId: string,
    source: SkillSourceKind,
    skillRef: string,
    notifiedHash: string,
    expectedLoadedHash?: string,
  ): boolean
  deleteLoadedSkill(
    botId: string,
    source: SkillSourceKind,
    skillRef: string,
    expectedLoadedHash?: string,
  ): boolean
  clearLoadedSkillsForBot(botId: string): number
  getKnowledge(
    botId: string,
    options: { id?: number; name?: string; kind?: BotKnowledgeKind; touch?: boolean; now?: number },
  ): BotKnowledgeItem | null
  upsertKnowledge(botId: string, input: UpsertKnowledgeInput): UpsertKnowledgeResult
  upsertSkillWithAttachments(
    botId: string,
    input: UpsertSkillWithAttachmentsInput,
  ): UpsertSkillWithAttachmentsResult
  searchKnowledge(
    botId: string,
    options?: {
      kind?: BotKnowledgeKind
      query?: string
      tags?: readonly string[]
      limit?: number
      now?: number
      touch?: boolean
    },
  ): BotKnowledgeItem[]
  deleteKnowledge(botId: string, id: number, kind?: BotKnowledgeKind): BotKnowledgeItem | null
  pruneKnowledge(botId: string, kind: BotKnowledgeKind, maxItems?: number): number
  addRule(botId: string, input: AddRuleInput): AddRuleResult
  updateRule(botId: string, input: UpdateRuleInput): UpdateRuleResult
  searchRules(
    botId: string,
    options?: { query?: string; limit?: number; now?: number },
  ): BotRuleItem[]
  listRulesForAgentsMd(botId: string): BotRuleItem[]
  listRules(botId: string): BotRuleItem[]
  deleteRule(botId: string, ruleId: number): BotRuleItem | null
  pruneRules(botId: string, maxRules?: number): number
  getAlwaysAllowedTools(botId: string): Set<string>
  listToolApprovals(botId: string): BotToolApprovalRecord[]
  setToolApproval(botId: string, toolName: string, policy: 'always', updatedAt?: number): void
  deleteToolApproval(botId: string, toolName: string): boolean
  clearToolApprovals(botId: string): number
  nextAttachmentSeq(botId: string): number
  insertAttachment(input: BotAttachmentRecord): BotAttachmentRecord
  linkAttachmentsToMessage(botId: string, attachmentIds: readonly string[], messageId: number, createdAt?: number): void
  linkAttachmentsToKnowledge(botId: string, attachmentIds: readonly string[], knowledgeId: number): void
  listAttachmentsByKnowledge(botId: string, knowledgeId: number): BotAttachmentRecord[]
  findAttachmentByHash(botId: string, contentHash: string): BotAttachmentRecord | null
  listAttachmentsMissingHash(botId: string, limit?: number): BotAttachmentRecord[]
  updateAttachmentHash(botId: string, attachmentId: string, contentHash: string): BotAttachmentRecord | null
  updateAttachmentThumbnailAndMedia(
    botId: string,
    attachmentId: string,
    patch: {
      thumbnailPath?: string | null
      mediaDurationMs?: number | null
      mediaWidth?: number | null
      mediaHeight?: number | null
    },
  ): BotAttachmentRecord | null
  listAttachmentMessageIds(botId: string, attachmentId: string): number[]
  countAttachmentMessageRefs(botId: string, attachmentId: string): number
  updateAttachmentExtraction(
    botId: string,
    attachmentId: string,
    patch: {
      extractionStatus: BotAttachmentExtractionStatus
      extractionError?: string | null
      extractedText?: string
      imageDescription?: string
    },
  ): BotAttachmentRecord | null
  getAttachment(botId: string, attachmentId: string): BotAttachmentRecord | null
  getAttachmentsByIds(botId: string, attachmentIds: readonly string[]): BotAttachmentRecord[]
  listAttachments(botId: string): BotAttachmentRecord[]
  deleteAttachment(botId: string, attachmentId: string): BotAttachmentRecord | null
  searchAttachments(botId: string, options: BotAttachmentSearchOptions): BotAttachmentSearchHit[]
  verifyFtsIntegrity(): void
  insertAiExchange(
    input: InsertBotAiExchangeInput,
    retention?: { maxPerBot?: number; maxAgeMs?: number; now?: number },
  ): BotAiExchangeSummary
  getAiExchange(exchangeId: string): BotAiExchangeDetail | null
  getLatestChatAiExchangeContext(
    botId: string,
    sessionId?: string | null,
  ): { sessionId: string | null; canonicalContext: unknown | null; providerPayload: unknown | null } | null
  listAiExchangeSummaries(options?: { botId?: string; limit?: number }): BotAiExchangeSummary[]
  pruneAiExchanges(options?: { botId?: string; maxPerBot?: number; maxAgeMs?: number; now?: number }): number
  clearAiExchanges(botId?: string): number
  createRoutine(input: {
    id: string
    botId: string
    name: string
    instructions: string
    scheduleKind: RoutineScheduleKind
    runAt: number | null
    cronExpression: string | null
    enabled?: boolean
    nextRunAt: number | null
    createdAt: number
    updatedAt: number
  }): BotRoutineRecord
  getRoutine(routineId: string): BotRoutineRecord | null
  getRoutineForBot(botId: string, routineId: string): BotRoutineRecord | null
  listRoutinesForBot(botId: string): BotRoutineRecord[]
  listAllRoutines(): BotRoutineRecord[]
  listEnabledRoutines(): BotRoutineRecord[]
  countRoutinesForBot(botId: string): number
  updateRoutine(
    routineId: string,
    patch: {
      name?: string
      instructions?: string
      scheduleKind?: RoutineScheduleKind
      runAt?: number | null
      cronExpression?: string | null
      enabled?: boolean
      nextRunAt?: number | null
      completedAt?: number | null
      failedAt?: number | null
      lastRunAt?: number | null
      lastRunStatus?: RoutineRunStatus | null
      lastRunError?: string | null
      lastRunSummary?: string | null
      scheduleRevision?: number
      updatedAt: number
    },
  ): BotRoutineRecord | null
  deleteRoutine(routineId: string): BotRoutineRecord | null
  createRoutineRun(input: {
    id: string
    routineId: string
    scheduledFor: number
    attempt: number
    maxAttempts: number
    status: RoutineRunStatus
    triggerKind: RoutineTriggerKind
    retryable?: boolean | null
    summary?: string | null
    error?: string | null
    startedAt: number
    finishedAt?: number | null
    traceId?: string | null
    lineage?: BotQueuedLineage | null
  }): BotRoutineRun
  getRoutineRun(runId: string): BotRoutineRun | null
  getRoutineRunByOccurrence(routineId: string, scheduledFor: number, attempt: number): BotRoutineRun | null
  listRunningRoutineRuns(): BotRoutineRun[]
  listRoutineRuns(routineId: string, limit?: number): BotRoutineRun[]
  getActiveRoutineRun(routineId: string): BotRoutineRun | null
  updateRoutineRun(
    runId: string,
    patch: {
      status?: RoutineRunStatus
      retryable?: boolean | null
      summary?: string | null
      error?: string | null
      finishedAt?: number | null
    },
  ): BotRoutineRun | null
  pruneRoutineRuns(
    routineId: string,
    options?: { maxPerRoutine?: number; maxAgeMs?: number; now?: number },
  ): number
  createWaitTask(input: {
    id: string
    ownerBotId: string
    kind: BotWaitTaskKind
    targetBotId: string
    targetBotName: string
    teamId?: string | null
    teamSeq?: number | null
    sourceMessageId?: string | null
    toolCallId?: string | null
    targetInboxId?: string | null
    targetMessageId?: string | null
    targetTurnId?: string | null
    chainId?: string | null
    traceId?: string | null
    parentTurnId?: string | null
    summary?: string
    status?: BotTaskStatus
    createdAt: number
    startedAt?: number | null
  }): { record: BotWaitTaskRecord; created: boolean }
  getWaitTask(id: string): BotWaitTaskRecord | null
  getWaitTaskByTargetInboxId(inboxId: string): BotWaitTaskRecord | null
  getWaitTaskByTeamEvent(
    teamId: string,
    teamSeq: number,
    targetBotId?: string,
  ): BotWaitTaskRecord | null
  listWaitTasksByTeamEvent(teamId: string, teamSeq: number): BotWaitTaskRecord[]
  listWaitTasksForOwner(
    ownerBotId: string,
    options?: { activeOnly?: boolean; limit?: number },
  ): BotWaitTaskRecord[]
  listActiveWaitTasksForTarget(targetBotId: string): BotWaitTaskRecord[]
  listAllActiveWaitTasks(): BotWaitTaskRecord[]
  updateWaitTaskSourceMessageId(id: string, sourceMessageId: string | null, updatedAt?: number): BotWaitTaskRecord | null
  updateWaitTaskTargetDispatch(
    id: string,
    patch: {
      status?: BotTaskStatus
      targetMessageId?: string | null
      targetTurnId?: string | null
      startedAt?: number | null
      updatedAt: number
    },
  ): BotWaitTaskRecord | null
  updateWaitTaskStatus(id: string, patch: { status: BotTaskStatus; updatedAt: number }): BotWaitTaskRecord | null
  completeWaitTask(
    id: string,
    input: {
      outcome: string
      finishedAt: number
      targetMessageId?: string | null
      responseTeamSeq?: number | null
    },
  ): { record: BotWaitTaskRecord | null; transitioned: boolean }
  failWaitTask(
    id: string,
    input: { reason: string; outcome?: string | null; finishedAt: number },
  ): { record: BotWaitTaskRecord | null; transitioned: boolean }
  cancelWaitTask(
    id: string,
    input: { cancelledBy: string; finishedAt: number },
  ): { record: BotWaitTaskRecord | null; transitioned: boolean }
  detachWaitTaskSourceMessages(ownerBotId: string): number
  pruneTerminalWaitTasks(options?: {
    ownerBotId?: string
    maxPerBot?: number
    maxAgeMs?: number
    now?: number
  }): number
  hasOlderMessages(botId: string, beforeMessageId: number): boolean
  hasNewerMessages(botId: string, afterMessageId: number): boolean
  findPathOnlyAttachmentMime(botId: string, resolvedPath: string): string | null
  hydrateTranscriptPage(
    botId: string,
    options?: { beforeMessageId?: number; limit?: number },
  ): HydratedTranscriptPage
  hydrateTranscriptAround(
    botId: string,
    messageId: number,
    options?: { limit?: number },
  ): HydratedTranscriptPage | null
  hydrateTranscript(botId: string, options?: { limit?: number }): HydratedTranscriptPage
  appendTeamEvent<T extends BotTeamEventType>(input: {
    teamId: string
    type: T
    actorBotId: string
    payload: BotTeamPayloadMap[T]
    at?: number
  }): Extract<BotTeamEvent, { type: T }>
  getTeamEvent(teamId: string, seq: number): BotTeamEvent | null
  getTeamLatestSeq(teamId: string): number
  getTeamCursor(teamId: string, botId: string): BotTeamCursor | null
  listTeamCursors(teamId: string): BotTeamCursor[]
  setTeamCursor(teamId: string, botId: string, seq: number, updatedAt?: number): BotTeamCursor
  consumeTeamEvents(
    teamId: string,
    botId: string,
    options?: {
      limit?: number
      maxBatchChars?: number
      currentNameById?: ReadonlyMap<string, string>
      now?: number
    },
  ): BotTeamReadBatch
  searchTeamEvents(
    teamId: string,
    options: {
      query?: string
      types?: readonly BotTeamEventType[]
      actorBotId?: string
      actorRaw?: string
      mentionBotId?: string
      mentionRaw?: string
      mentionAllOnly?: boolean
      replyToSeq?: number
      afterSeq?: number
      beforeSeq?: number
      limit?: number
      currentNameById?: ReadonlyMap<string, string>
    },
  ): Array<{
    event: BotTeamEvent
    rank: number | null
    excerpt: string
  }>
  findTeamResponseEvidenceForTurn(input: {
    targetBotId: string
    teamId: string
    teamSeq: number
    targetTurnId: string
    targetMessageId?: string | null
  }): {
    outcome: 'replied' | 'no_response'
    responseTeamSeq?: number
    at: number
  } | null
  listTeamEventsPage(
    teamId: string,
    options?: {
      beforeSeq?: number
      filter?: BotTeamEventFilter
      query?: string
      limit?: number
      currentNameById?: ReadonlyMap<string, string>
    },
  ): {
    events: BotTeamEvent[]
    hasMore: boolean
    oldestSeq: number | null
    newestSeq: number | null
    latestSeq: number
    totalEvents: number
  }
  listTeamLeftParticipants(teamId: string): Array<{ botId: string; name: string; leftAt: number }>
  getTeamSummaryMap(): Map<
    string,
    {
      latestSeq: number
      latestEventAt: number | null
      latestEventType: BotTeamEventType | null
      latestEventPayload: BotTeamEventPayload | null
    }
  >
  close(): void
}

/**
 * Forward-only schema migrations for `bots.sqlite`.
 *
 * Each entry runs inside its own `BEGIN IMMEDIATE` transaction along with its
 * `PRAGMA user_version` bump via `migrateDatabase()`.
 */
export const BOTS_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    description: 'Create bots and bot_messages tables',
    up({ db }) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS bots (
          id               TEXT PRIMARY KEY,
          name             TEXT NOT NULL,
          created_at       INTEGER NOT NULL,
          updated_at       INTEGER NOT NULL,
          instructions     TEXT NOT NULL,
          model            TEXT,
          reasoning_effort TEXT,
          access_mode      TEXT NOT NULL DEFAULT 'ask',
          pi_session_file  TEXT,
          greeted          INTEGER NOT NULL DEFAULT 0,
          last_message     TEXT,
          last_message_at  INTEGER,
          unread           INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS bot_messages (
          id      INTEGER PRIMARY KEY AUTOINCREMENT,
          bot_id  TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
          role    TEXT NOT NULL,
          kind    TEXT NOT NULL,
          payload TEXT NOT NULL,
          at      INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_bot_messages_bot_id_id ON bot_messages(bot_id, id);
      `)
    },
  },
  {
    version: 2,
    description: 'Add bot settings, message search_text backfill, FTS5 indexes, and bot_memory',
    up({ db }) {
      if (!hasColumn(db, 'bots', 'settings')) {
        db.exec(`ALTER TABLE bots ADD COLUMN settings TEXT NOT NULL DEFAULT '{}';`)
      }
      if (!hasColumn(db, 'bot_messages', 'search_text')) {
        db.exec(`ALTER TABLE bot_messages ADD COLUMN search_text TEXT NOT NULL DEFAULT '';`)
      }

      // Backfill plain-text search column for any existing v1 messages before building the FTS5 index.
      const existingMessages = db.prepare('SELECT id, payload, at FROM bot_messages').all()
      if (existingMessages.length > 0) {
        const updateSearch = db.prepare('UPDATE bot_messages SET search_text = ? WHERE id = ?')
        for (const row of existingMessages) {
          const parsed = parsePersistedItem({
            id: Number(row.id),
            payload: String(row.payload ?? '{}'),
            at: Number(row.at ?? 0),
          })
          const text = parsed ? extractMessageSearchText(parsed) : ''
          updateSearch.run(text, Number(row.id))
        }
      }

      db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS bot_messages_fts USING fts5(
          search_text,
          content='bot_messages',
          content_rowid='id',
          tokenize='unicode61'
        );
        INSERT INTO bot_messages_fts(bot_messages_fts) VALUES('rebuild');

        CREATE TABLE IF NOT EXISTS bot_memory (
          id                INTEGER PRIMARY KEY AUTOINCREMENT,
          bot_id            TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
          kind              TEXT NOT NULL DEFAULT 'fact',
          content           TEXT NOT NULL,
          source_message_id INTEGER,
          created_at        INTEGER NOT NULL,
          updated_at        INTEGER NOT NULL,
          last_used_at      INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_bot_memory_bot ON bot_memory(bot_id, kind);
        CREATE VIRTUAL TABLE IF NOT EXISTS bot_memory_fts USING fts5(
          content,
          kind,
          content='bot_memory',
          content_rowid='id',
          tokenize='unicode61'
        );
        INSERT INTO bot_memory_fts(bot_memory_fts) VALUES('rebuild');
      `)
    },
  },
  {
    version: 3,
    description: 'Add bot_tool_approvals table',
    up({ db }) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS bot_tool_approvals (
          bot_id     TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
          tool_name  TEXT NOT NULL,
          policy     TEXT NOT NULL DEFAULT 'always',
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (bot_id, tool_name)
        );
      `)
    },
  },
  {
    version: 4,
    description: 'Add parent_bot_id column and index for sub-bot parentage',
    up({ db }) {
      if (!hasColumn(db, 'bots', 'parent_bot_id')) {
        db.exec(`ALTER TABLE bots ADD COLUMN parent_bot_id TEXT REFERENCES bots(id) ON DELETE SET NULL;`)
      }
      db.exec(`CREATE INDEX IF NOT EXISTS idx_bots_parent_bot_id ON bots(parent_bot_id);`)
    },
  },
  {
    version: 5,
    description: 'Migrate legacy default bot compaction settings to near-full and 1h/100k idle defaults',
    up({ db }) {
      const rows = db.prepare('SELECT id, settings FROM bots').all()
      if (rows.length === 0) return
      const updateSettings = db.prepare('UPDATE bots SET settings = ? WHERE id = ?')
      for (const row of rows) {
        const raw = typeof row.settings === 'string' ? row.settings.trim() : ''
        if (!raw || raw === '{}') continue
        let parsed: unknown
        try {
          parsed = JSON.parse(raw)
        } catch {
          continue
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
        const obj = parsed as Record<string, unknown>
        let changed = false

        const compactionRaw = obj.compaction
        if (compactionRaw && typeof compactionRaw === 'object' && !Array.isArray(compactionRaw)) {
          const compaction = compactionRaw as Record<string, unknown>
          if (compaction.keepRecentTokens === 8_000) {
            compaction.keepRecentTokens = 20_000
            changed = true
          }
        }
        if (obj.resumeCompactIdleMs === 1_800_000) {
          obj.resumeCompactIdleMs = 3_600_000
          changed = true
        }
        if (obj.resumeCompactMinTokens === 20_000) {
          obj.resumeCompactMinTokens = 100_000
          changed = true
        }

        if (changed) {
          updateSettings.run(JSON.stringify(obj), String(row.id))
        }
      }
    },
  },
  {
    version: 6,
    description: 'Drop per-bot access_mode column from bots',
    destructive: true,
    up({ db }) {
      if (hasColumn(db, 'bots', 'access_mode')) {
        db.exec('ALTER TABLE bots DROP COLUMN access_mode;')
      }
    },
  },
  {
    version: 7,
    description: 'Rename bots.instructions column to profile',
    up({ db }) {
      if (hasColumn(db, 'bots', 'instructions') && !hasColumn(db, 'bots', 'profile')) {
        db.exec('ALTER TABLE bots RENAME COLUMN instructions TO profile;')
      }
    },
  },
  {
    version: 8,
    description: 'Add bot_attachments table and FTS5 index for durable attachment storage and search',
    up({ db }) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS bot_attachments (
          seq               INTEGER PRIMARY KEY AUTOINCREMENT,
          id                TEXT NOT NULL UNIQUE,
          bot_id            TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
          message_id        INTEGER REFERENCES bot_messages(id) ON DELETE SET NULL,
          stored_name       TEXT NOT NULL,
          stored_path       TEXT NOT NULL,
          original_path     TEXT,
          original_name     TEXT NOT NULL,
          mime_type         TEXT NOT NULL,
          size_bytes        INTEGER NOT NULL,
          kind              TEXT NOT NULL,
          extraction_status TEXT NOT NULL DEFAULT 'pending',
          extraction_error  TEXT,
          extracted_text    TEXT NOT NULL DEFAULT '',
          image_description TEXT NOT NULL DEFAULT '',
          created_at        INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_bot_attachments_bot_id_created ON bot_attachments(bot_id, created_at DESC, seq DESC);
        CREATE INDEX IF NOT EXISTS idx_bot_attachments_message_id ON bot_attachments(message_id);
        CREATE VIRTUAL TABLE IF NOT EXISTS bot_attachments_fts USING fts5(
          original_name,
          extracted_text,
          image_description,
          content='bot_attachments',
          content_rowid='seq',
          tokenize='unicode61'
        );
        INSERT INTO bot_attachments_fts(bot_attachments_fts) VALUES('rebuild');
      `)
    },
  },
  {
    version: 9,
    description: 'Rename bot_memory to bot_rules, drop kind column, and rebuild content-only bot_rules_fts',
    destructive: true,
    up({ db }) {
      db.exec('DROP TABLE IF EXISTS bot_memory_fts;')
      db.exec('DROP INDEX IF EXISTS idx_bot_memory_bot;')
      const hasOldTable = Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bot_memory'").get(),
      )
      const hasNewTable = Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bot_rules'").get(),
      )
      if (hasOldTable && !hasNewTable) {
        db.exec('ALTER TABLE bot_memory RENAME TO bot_rules;')
      }
      if (hasColumn(db, 'bot_rules', 'kind')) {
        db.exec('ALTER TABLE bot_rules DROP COLUMN kind;')
      }
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_bot_rules_bot ON bot_rules(bot_id);
        CREATE VIRTUAL TABLE IF NOT EXISTS bot_rules_fts USING fts5(
          content,
          content='bot_rules',
          content_rowid='id',
          tokenize='unicode61'
        );
        INSERT INTO bot_rules_fts(bot_rules_fts) VALUES('rebuild');
      `)
    },
  },
  {
    version: 10,
    description: 'Add pinned column to bots for pinning top-level bots to the top of the list',
    up({ db }) {
      if (!hasColumn(db, 'bots', 'pinned')) {
        db.exec('ALTER TABLE bots ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;')
      }
    },
  },
  {
    version: 11,
    description: 'Add nullable mcp_servers JSON array column to bots for per-bot MCP server selection',
    up({ db }) {
      if (!hasColumn(db, 'bots', 'mcp_servers')) {
        db.exec('ALTER TABLE bots ADD COLUMN mcp_servers TEXT;')
      }
    },
  },
  {
    version: 12,
    description:
      'Generalize bot_rules into bot_knowledge (kind/name/description), rebuild bot_knowledge_fts, and add bot_attachments.knowledge_id',
    up({ db }) {
      db.exec('DROP TABLE IF EXISTS bot_rules_fts;')
      db.exec('DROP INDEX IF EXISTS idx_bot_rules_bot;')
      const hasOldTable = Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bot_rules'").get(),
      )
      const hasNewTable = Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bot_knowledge'").get(),
      )
      if (hasOldTable && !hasNewTable) {
        db.exec('ALTER TABLE bot_rules RENAME TO bot_knowledge;')
      }
      if (!hasColumn(db, 'bot_knowledge', 'kind')) {
        db.exec("ALTER TABLE bot_knowledge ADD COLUMN kind TEXT NOT NULL DEFAULT 'rule';")
      }
      if (!hasColumn(db, 'bot_knowledge', 'name')) {
        db.exec('ALTER TABLE bot_knowledge ADD COLUMN name TEXT;')
      }
      if (!hasColumn(db, 'bot_knowledge', 'description')) {
        db.exec('ALTER TABLE bot_knowledge ADD COLUMN description TEXT;')
      }
      db.exec("UPDATE bot_knowledge SET kind = 'rule' WHERE kind IS NULL OR kind = '';")
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_bot_knowledge_bot_kind ON bot_knowledge(bot_id, kind);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_bot_knowledge_bot_kind_name
          ON bot_knowledge(bot_id, kind, name) WHERE name IS NOT NULL;
        CREATE VIRTUAL TABLE IF NOT EXISTS bot_knowledge_fts USING fts5(
          content,
          name,
          description,
          content='bot_knowledge',
          content_rowid='id',
          tokenize='unicode61'
        );
        INSERT INTO bot_knowledge_fts(bot_knowledge_fts) VALUES('rebuild');
      `)
      if (!hasColumn(db, 'bot_attachments', 'knowledge_id')) {
        db.exec(
          'ALTER TABLE bot_attachments ADD COLUMN knowledge_id INTEGER REFERENCES bot_knowledge(id) ON DELETE CASCADE;',
        )
      }
      db.exec('CREATE INDEX IF NOT EXISTS idx_bot_attachments_knowledge_id ON bot_attachments(knowledge_id);')
    },
  },
  {
    version: 13,
    description: 'Add nullable tool_name column to bot_messages, backfill tool rows, and add structured-filter indexes',
    up({ db }) {
      if (!hasColumn(db, 'bot_messages', 'tool_name')) {
        db.exec('ALTER TABLE bot_messages ADD COLUMN tool_name TEXT;')
      }
      const existingMessages = db.prepare('SELECT id, kind, payload FROM bot_messages').all()
      if (existingMessages.length > 0) {
        const updateToolName = db.prepare('UPDATE bot_messages SET tool_name = ? WHERE id = ?')
        for (const row of existingMessages) {
          if (row.kind !== 'tool') continue
          let raw: unknown
          try {
            raw = JSON.parse(String(row.payload ?? ''))
          } catch {
            continue
          }
          if (raw && typeof raw === 'object' && (raw as Record<string, unknown>).kind === 'tool') {
            const name = (raw as Record<string, unknown>).name
            if (typeof name === 'string' && name.trim()) {
              updateToolName.run(name.trim(), Number(row.id))
            }
          }
        }
      }
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_bot_messages_bot_tool ON bot_messages(bot_id, tool_name COLLATE NOCASE, id);
        CREATE INDEX IF NOT EXISTS idx_bot_messages_bot_at ON bot_messages(bot_id, at, id);
      `)
    },
  },
  {
    version: 14,
    description: 'Add bot_message_pins table and index for pinned bot chat messages with attribution',
    up({ db }) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS bot_message_pins (
          bot_id            TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
          message_id        INTEGER NOT NULL REFERENCES bot_messages(id) ON DELETE CASCADE,
          pinned_at         INTEGER NOT NULL,
          pinned_by_kind    TEXT NOT NULL,
          pinned_by_bot_id  TEXT,
          pinned_by_name    TEXT NOT NULL,
          PRIMARY KEY (bot_id, message_id)
        );
        CREATE INDEX IF NOT EXISTS idx_bot_message_pins_bot ON bot_message_pins(bot_id, pinned_at DESC);
      `)
    },
  },
  {
    version: 15,
    description: 'Add bot_ai_exchanges table and index for recorded bot AI requests and responses',
    up({ db }) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS bot_ai_exchanges (
          id                     TEXT PRIMARY KEY,
          bot_id                 TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
          bot_name               TEXT NOT NULL DEFAULT '',
          session_id             TEXT,
          source                 TEXT NOT NULL,
          provider               TEXT,
          model                  TEXT,
          api                    TEXT,
          reasoning_level        TEXT,
          status                 TEXT NOT NULL,
          created_at             INTEGER NOT NULL,
          completed_at           INTEGER NOT NULL,
          duration_ms            INTEGER NOT NULL DEFAULT 0,
          http_statuses_json     TEXT NOT NULL DEFAULT '[]',
          canonical_context_json TEXT,
          provider_payload_json  TEXT,
          response_json          TEXT,
          error                  TEXT,
          message_count          INTEGER NOT NULL DEFAULT 0,
          tool_count             INTEGER NOT NULL DEFAULT 0,
          request_chars          INTEGER NOT NULL DEFAULT 0,
          response_chars         INTEGER NOT NULL DEFAULT 0,
          request_est_tokens     INTEGER NOT NULL DEFAULT 0,
          response_est_tokens    INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_bot_ai_exchanges_bot_created
          ON bot_ai_exchanges(bot_id, created_at DESC);
      `)
    },
  },
  {
    version: 16,
    description:
      'Add content_hash, thumbnail_path, and media metadata columns to bot_attachments and create bot_message_attachments association table with backfill',
    up({ db }) {
      if (!hasColumn(db, 'bot_attachments', 'content_hash')) {
        db.exec('ALTER TABLE bot_attachments ADD COLUMN content_hash TEXT;')
      }
      if (!hasColumn(db, 'bot_attachments', 'thumbnail_path')) {
        db.exec('ALTER TABLE bot_attachments ADD COLUMN thumbnail_path TEXT;')
      }
      if (!hasColumn(db, 'bot_attachments', 'media_duration_ms')) {
        db.exec('ALTER TABLE bot_attachments ADD COLUMN media_duration_ms INTEGER;')
      }
      if (!hasColumn(db, 'bot_attachments', 'media_width')) {
        db.exec('ALTER TABLE bot_attachments ADD COLUMN media_width INTEGER;')
      }
      if (!hasColumn(db, 'bot_attachments', 'media_height')) {
        db.exec('ALTER TABLE bot_attachments ADD COLUMN media_height INTEGER;')
      }
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_bot_attachments_bot_hash
          ON bot_attachments(bot_id, content_hash) WHERE content_hash IS NOT NULL;
        CREATE TABLE IF NOT EXISTS bot_message_attachments (
          bot_id        TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
          message_id    INTEGER NOT NULL REFERENCES bot_messages(id) ON DELETE CASCADE,
          attachment_id TEXT NOT NULL REFERENCES bot_attachments(id) ON DELETE CASCADE,
          created_at    INTEGER NOT NULL,
          PRIMARY KEY (message_id, attachment_id)
        );
        CREATE INDEX IF NOT EXISTS idx_bot_message_attachments_bot_att
          ON bot_message_attachments(bot_id, attachment_id);
        CREATE INDEX IF NOT EXISTS idx_bot_message_attachments_bot_msg
          ON bot_message_attachments(bot_id, message_id);
        INSERT OR IGNORE INTO bot_message_attachments (bot_id, message_id, attachment_id, created_at)
        SELECT a.bot_id, a.message_id, a.id, a.created_at
        FROM bot_attachments a
        JOIN bot_messages m ON m.id = a.message_id
        WHERE a.message_id IS NOT NULL;
      `)
    },
  },
  {
    version: 17,
    description:
      'Add bot_groups table, bot_ui_state table for built-in section collapse state, and nullable bots.group_id FK',
    up({ db }) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS bot_groups (
          id         TEXT PRIMARY KEY,
          name       TEXT NOT NULL,
          position   INTEGER NOT NULL,
          collapsed  INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_bot_groups_name_nocase
          ON bot_groups(name COLLATE NOCASE);
        CREATE INDEX IF NOT EXISTS idx_bot_groups_position
          ON bot_groups(position, created_at, id);
        CREATE TABLE IF NOT EXISTS bot_ui_state (
          key        TEXT PRIMARY KEY,
          value      TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `)
      if (!hasColumn(db, 'bots', 'group_id')) {
        db.exec('ALTER TABLE bots ADD COLUMN group_id TEXT REFERENCES bot_groups(id) ON DELETE SET NULL;')
      }
      db.exec('CREATE INDEX IF NOT EXISTS idx_bots_group_id ON bots(group_id);')
    },
  },
  {
    version: 18,
    description:
      'Add persisted bot avatar columns (avatar_kind, avatar_color, avatar_emoji, avatar_image_version) and backfill existing bots',
    up({ db }) {
      if (!hasColumn(db, 'bots', 'avatar_kind')) {
        db.exec("ALTER TABLE bots ADD COLUMN avatar_kind TEXT NOT NULL DEFAULT 'emoji';")
      }
      if (!hasColumn(db, 'bots', 'avatar_color')) {
        db.exec('ALTER TABLE bots ADD COLUMN avatar_color TEXT;')
      }
      if (!hasColumn(db, 'bots', 'avatar_emoji')) {
        db.exec('ALTER TABLE bots ADD COLUMN avatar_emoji TEXT;')
      }
      if (!hasColumn(db, 'bots', 'avatar_image_version')) {
        db.exec('ALTER TABLE bots ADD COLUMN avatar_image_version TEXT;')
      }

      const existingRows = db
        .prepare(
          'SELECT id, avatar_kind, avatar_color, avatar_emoji, avatar_image_version FROM bots ORDER BY created_at ASC, id ASC',
        )
        .all()
      if (existingRows.length === 0) return

      const emojiCounts = new Map<string, number>()
      for (const emoji of BOT_AVATAR_EMOJIS) emojiCounts.set(emoji, 0)
      for (const row of existingRows) {
        const check = validateBotAvatarEmoji(row.avatar_emoji)
        if (check.ok && emojiCounts.has(check.emoji)) {
          emojiCounts.set(check.emoji, (emojiCounts.get(check.emoji) ?? 0) + 1)
        }
      }

      const pickBackfillEmoji = (): string => {
        let best: string = BOT_AVATAR_EMOJIS[0]
        let bestCount = Infinity
        for (const emoji of BOT_AVATAR_EMOJIS) {
          const count = emojiCounts.get(emoji) ?? 0
          if (count < bestCount) {
            bestCount = count
            best = emoji
            if (count === 0) break
          }
        }
        emojiCounts.set(best, (emojiCounts.get(best) ?? 0) + 1)
        return best
      }

      const updateAvatar = db.prepare(
        'UPDATE bots SET avatar_kind = ?, avatar_color = ?, avatar_emoji = ?, avatar_image_version = ? WHERE id = ?',
      )
      for (const row of existingRows) {
        const id = String(row.id)
        const hasValidColor = isValidBotAvatarColor(row.avatar_color)
        const emojiCheck = validateBotAvatarEmoji(row.avatar_emoji)
        const hasValidVersion = isValidBotAvatarImageVersion(row.avatar_image_version)
        const hasValidKind =
          isValidBotAvatarKind(row.avatar_kind) && (row.avatar_kind !== 'image' || hasValidVersion)
        if (hasValidColor && emojiCheck.ok && hasValidKind) continue

        const nextColor = hasValidColor ? (row.avatar_color as BotAvatarColorId) : legacyBotAvatarColorId(id)
        const nextEmoji = emojiCheck.ok ? emojiCheck.emoji : pickBackfillEmoji()
        const nextKind: BotAvatarKind =
          row.avatar_kind === 'image' && hasValidVersion ? 'image' : 'emoji'
        const nextVersion = nextKind === 'image' ? (row.avatar_image_version as string) : null
        updateAvatar.run(nextKind, nextColor, nextEmoji, nextVersion, id)
      }
    },
  },
  {
    version: 19,
    description: 'Rename bots.profile column to about',
    up({ db }) {
      if (hasColumn(db, 'bots', 'profile') && !hasColumn(db, 'bots', 'about')) {
        db.exec('ALTER TABLE bots RENAME COLUMN profile TO about;')
      }
    },
  },
  {
    version: 20,
    description: 'Create bot_routines and bot_routine_runs tables for scheduled routines',
    up({ db }) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS bot_routines (
          id                TEXT PRIMARY KEY,
          bot_id            TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
          name              TEXT NOT NULL,
          instructions      TEXT NOT NULL,
          schedule_kind     TEXT NOT NULL CHECK (schedule_kind IN ('once', 'cron')),
          run_at            INTEGER,
          cron_expression   TEXT,
          enabled           INTEGER NOT NULL DEFAULT 1,
          next_run_at       INTEGER,
          completed_at      INTEGER,
          failed_at         INTEGER,
          last_run_at       INTEGER,
          last_run_status   TEXT,
          last_run_error    TEXT,
          last_run_summary  TEXT,
          schedule_revision INTEGER NOT NULL DEFAULT 0,
          created_at        INTEGER NOT NULL,
          updated_at        INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_bot_routines_bot_enabled_next
          ON bot_routines(bot_id, enabled, next_run_at);

        CREATE INDEX IF NOT EXISTS idx_bot_routines_bot_updated
          ON bot_routines(bot_id, updated_at);

        CREATE TABLE IF NOT EXISTS bot_routine_runs (
          id            TEXT PRIMARY KEY,
          routine_id    TEXT NOT NULL REFERENCES bot_routines(id) ON DELETE CASCADE,
          scheduled_for INTEGER NOT NULL,
          attempt       INTEGER NOT NULL DEFAULT 1,
          max_attempts  INTEGER NOT NULL DEFAULT 3,
          status        TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'cancelled', 'skipped')),
          trigger_kind  TEXT NOT NULL,
          retryable     INTEGER,
          summary       TEXT,
          error         TEXT,
          started_at    INTEGER NOT NULL,
          finished_at   INTEGER,
          UNIQUE (routine_id, scheduled_for, attempt)
        );

        CREATE INDEX IF NOT EXISTS idx_bot_routine_runs_routine_started
          ON bot_routine_runs(routine_id, started_at DESC);
      `)
    },
  },
  {
    version: 21,
    description: 'Add nullable trigger_json column to bot_ai_exchanges for persisted trigger and delta metadata',
    up({ db }) {
      if (!hasColumn(db, 'bot_ai_exchanges', 'trigger_json')) {
        db.exec('ALTER TABLE bot_ai_exchanges ADD COLUMN trigger_json TEXT;')
      }
    },
  },
  {
    version: 22,
    description:
      'Add AI usage/cost metrics, turn/trace correlation lineage tables, rollups, and nullable trace linkage columns',
    up({ db }) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS bot_traces (
          trace_id              TEXT PRIMARY KEY,
          root_turn_id          TEXT,
          root_bot_id           TEXT NOT NULL,
          root_bot_name         TEXT NOT NULL DEFAULT '',
          trigger_kind          TEXT NOT NULL,
          root_cause_kind       TEXT NOT NULL,
          root_cause_ref        TEXT,
          started_at            INTEGER NOT NULL,
          finished_at           INTEGER,
          status                TEXT NOT NULL DEFAULT 'running',
          turn_count            INTEGER NOT NULL DEFAULT 0,
          max_depth             INTEGER NOT NULL DEFAULT 0,
          exchange_count        INTEGER NOT NULL DEFAULT 0,
          tool_call_count       INTEGER NOT NULL DEFAULT 0,
          input_tokens          INTEGER NOT NULL DEFAULT 0,
          output_tokens         INTEGER NOT NULL DEFAULT 0,
          cache_read_tokens     INTEGER NOT NULL DEFAULT 0,
          cache_write_tokens    INTEGER NOT NULL DEFAULT 0,
          reasoning_tokens      INTEGER NOT NULL DEFAULT 0,
          total_tokens          INTEGER NOT NULL DEFAULT 0,
          known_cost_usd        REAL NOT NULL DEFAULT 0,
          unknown_cost_count    INTEGER NOT NULL DEFAULT 0,
          estimated_usage_count INTEGER NOT NULL DEFAULT 0,
          created_at            INTEGER NOT NULL,
          updated_at            INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_bot_traces_started
          ON bot_traces(started_at DESC);
        CREATE INDEX IF NOT EXISTS idx_bot_traces_root_bot_started
          ON bot_traces(root_bot_id, started_at DESC);

        CREATE TABLE IF NOT EXISTS bot_turns (
          turn_id               TEXT PRIMARY KEY,
          trace_id              TEXT NOT NULL,
          parent_turn_id        TEXT,
          parent_bot_id         TEXT,
          parent_bot_name       TEXT,
          bot_id                TEXT NOT NULL,
          bot_name              TEXT NOT NULL DEFAULT '',
          cause_kind            TEXT NOT NULL,
          cause_ref             TEXT,
          trigger_kind          TEXT NOT NULL,
          delegation_depth      INTEGER NOT NULL DEFAULT 0,
          started_at            INTEGER NOT NULL,
          finished_at           INTEGER,
          duration_ms           INTEGER NOT NULL DEFAULT 0,
          status                TEXT NOT NULL DEFAULT 'running',
          steer_count           INTEGER NOT NULL DEFAULT 0,
          tool_call_count       INTEGER NOT NULL DEFAULT 0,
          exchange_count        INTEGER NOT NULL DEFAULT 0,
          error_count           INTEGER NOT NULL DEFAULT 0,
          retry_attempt_count   INTEGER NOT NULL DEFAULT 0,
          input_tokens          INTEGER NOT NULL DEFAULT 0,
          output_tokens         INTEGER NOT NULL DEFAULT 0,
          cache_read_tokens     INTEGER NOT NULL DEFAULT 0,
          cache_write_tokens    INTEGER NOT NULL DEFAULT 0,
          reasoning_tokens      INTEGER NOT NULL DEFAULT 0,
          total_tokens          INTEGER NOT NULL DEFAULT 0,
          input_cost_usd        REAL,
          output_cost_usd       REAL,
          cache_read_cost_usd   REAL,
          cache_write_cost_usd  REAL,
          total_cost_usd        REAL,
          known_cost_usd        REAL NOT NULL DEFAULT 0,
          unknown_cost_count    INTEGER NOT NULL DEFAULT 0,
          estimated_usage_count INTEGER NOT NULL DEFAULT 0,
          error_category        TEXT,
          error_message         TEXT,
          created_at            INTEGER NOT NULL,
          updated_at            INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_bot_turns_bot_created
          ON bot_turns(bot_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_bot_turns_trace
          ON bot_turns(trace_id, started_at ASC);
        CREATE INDEX IF NOT EXISTS idx_bot_turns_parent
          ON bot_turns(parent_turn_id);
        CREATE INDEX IF NOT EXISTS idx_bot_turns_created
          ON bot_turns(created_at DESC);

        CREATE TABLE IF NOT EXISTS bot_ai_exchange_metrics (
          exchange_id           TEXT PRIMARY KEY,
          bot_id                TEXT NOT NULL,
          bot_name              TEXT NOT NULL DEFAULT '',
          trace_id              TEXT NOT NULL,
          turn_id               TEXT NOT NULL,
          parent_turn_id        TEXT,
          parent_bot_id         TEXT,
          cause_kind            TEXT NOT NULL DEFAULT 'user_prompt',
          trigger_kind          TEXT NOT NULL DEFAULT 'user',
          delegation_depth      INTEGER NOT NULL DEFAULT 0,
          source                TEXT NOT NULL,
          provider              TEXT,
          model                 TEXT,
          api                   TEXT,
          reasoning_level       TEXT,
          status                TEXT NOT NULL,
          created_at            INTEGER NOT NULL,
          completed_at          INTEGER NOT NULL,
          duration_ms           INTEGER NOT NULL DEFAULT 0,
          http_attempt_count    INTEGER NOT NULL DEFAULT 1,
          message_count         INTEGER NOT NULL DEFAULT 0,
          tool_count            INTEGER NOT NULL DEFAULT 0,
          error_category        TEXT,
          error_message         TEXT,
          input_tokens          INTEGER NOT NULL DEFAULT 0,
          output_tokens         INTEGER NOT NULL DEFAULT 0,
          cache_read_tokens     INTEGER NOT NULL DEFAULT 0,
          cache_write_tokens    INTEGER NOT NULL DEFAULT 0,
          reasoning_tokens      INTEGER NOT NULL DEFAULT 0,
          total_tokens          INTEGER NOT NULL DEFAULT 0,
          usage_source          TEXT NOT NULL CHECK (usage_source IN ('provider', 'estimated', 'partial')),
          input_cost_usd        REAL,
          output_cost_usd       REAL,
          cache_read_cost_usd   REAL,
          cache_write_cost_usd  REAL,
          total_cost_usd        REAL,
          cost_source           TEXT NOT NULL CHECK (cost_source IN ('provider', 'model_price', 'unknown')),
          currency              TEXT NOT NULL DEFAULT 'USD'
        );
        CREATE INDEX IF NOT EXISTS idx_bot_metrics_bot_created
          ON bot_ai_exchange_metrics(bot_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_bot_metrics_trace
          ON bot_ai_exchange_metrics(trace_id);
        CREATE INDEX IF NOT EXISTS idx_bot_metrics_turn
          ON bot_ai_exchange_metrics(turn_id);
        CREATE INDEX IF NOT EXISTS idx_bot_metrics_model
          ON bot_ai_exchange_metrics(model);
        CREATE INDEX IF NOT EXISTS idx_bot_metrics_created
          ON bot_ai_exchange_metrics(created_at DESC);

        CREATE TABLE IF NOT EXISTS bot_metrics_rollups (
          granularity           TEXT NOT NULL CHECK (granularity IN ('hour', 'day')),
          bucket_start          INTEGER NOT NULL,
          bot_id                TEXT NOT NULL,
          bot_name              TEXT NOT NULL DEFAULT '',
          provider              TEXT NOT NULL DEFAULT '',
          model                 TEXT NOT NULL DEFAULT '',
          api                   TEXT NOT NULL DEFAULT '',
          reasoning_level       TEXT NOT NULL DEFAULT '',
          source                TEXT NOT NULL DEFAULT 'chat',
          trigger_kind          TEXT NOT NULL DEFAULT 'user',
          cause_kind            TEXT NOT NULL DEFAULT 'user_prompt',
          delegation_depth      INTEGER NOT NULL DEFAULT 0,
          parent_bot_id         TEXT NOT NULL DEFAULT '',
          exchange_count        INTEGER NOT NULL DEFAULT 0,
          ok_count              INTEGER NOT NULL DEFAULT 0,
          error_count           INTEGER NOT NULL DEFAULT 0,
          aborted_count         INTEGER NOT NULL DEFAULT 0,
          retry_exchange_count  INTEGER NOT NULL DEFAULT 0,
          http_attempt_sum      INTEGER NOT NULL DEFAULT 0,
          duration_ms_sum       INTEGER NOT NULL DEFAULT 0,
          input_tokens          INTEGER NOT NULL DEFAULT 0,
          output_tokens         INTEGER NOT NULL DEFAULT 0,
          cache_read_tokens     INTEGER NOT NULL DEFAULT 0,
          cache_write_tokens    INTEGER NOT NULL DEFAULT 0,
          reasoning_tokens      INTEGER NOT NULL DEFAULT 0,
          total_tokens          INTEGER NOT NULL DEFAULT 0,
          estimated_usage_count INTEGER NOT NULL DEFAULT 0,
          known_cost_usd        REAL NOT NULL DEFAULT 0,
          input_cost_usd        REAL NOT NULL DEFAULT 0,
          output_cost_usd       REAL NOT NULL DEFAULT 0,
          cache_read_cost_usd   REAL NOT NULL DEFAULT 0,
          cache_write_cost_usd  REAL NOT NULL DEFAULT 0,
          unknown_cost_count    INTEGER NOT NULL DEFAULT 0,
          updated_at            INTEGER NOT NULL,
          PRIMARY KEY (
            granularity, bucket_start, bot_id, provider, model, api,
            reasoning_level, source, trigger_kind, cause_kind, delegation_depth, parent_bot_id
          )
        );
        CREATE INDEX IF NOT EXISTS idx_bot_metrics_rollups_gran_bucket
          ON bot_metrics_rollups(granularity, bucket_start DESC);
        CREATE INDEX IF NOT EXISTS idx_bot_metrics_rollups_bot_bucket
          ON bot_metrics_rollups(bot_id, granularity, bucket_start DESC);
        CREATE INDEX IF NOT EXISTS idx_bot_metrics_rollups_model
          ON bot_metrics_rollups(model);
      `)
      if (!hasColumn(db, 'bot_ai_exchanges', 'trace_id')) {
        db.exec('ALTER TABLE bot_ai_exchanges ADD COLUMN trace_id TEXT;')
      }
      if (!hasColumn(db, 'bot_ai_exchanges', 'turn_id')) {
        db.exec('ALTER TABLE bot_ai_exchanges ADD COLUMN turn_id TEXT;')
      }
      db.exec('CREATE INDEX IF NOT EXISTS idx_bot_ai_exchanges_trace ON bot_ai_exchanges(trace_id);')
      db.exec('CREATE INDEX IF NOT EXISTS idx_bot_ai_exchanges_turn ON bot_ai_exchanges(turn_id);')
      if (!hasColumn(db, 'bot_routine_runs', 'trace_id')) {
        db.exec('ALTER TABLE bot_routine_runs ADD COLUMN trace_id TEXT;')
      }
      if (!hasColumn(db, 'bot_routine_runs', 'lineage_json')) {
        db.exec('ALTER TABLE bot_routine_runs ADD COLUMN lineage_json TEXT;')
      }
    },
  },
  {
    version: 23,
    description:
      'Add per-tool-call, per-turn offered-tool, and skill usage metrics tables, indexes, and hourly/daily rollups',
    up({ db }) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS bot_tool_call_metrics (
          call_id               TEXT PRIMARY KEY,
          exchange_id           TEXT,
          turn_id               TEXT NOT NULL,
          trace_id              TEXT NOT NULL,
          bot_id                TEXT NOT NULL,
          bot_name              TEXT NOT NULL DEFAULT '',
          tool_name             TEXT NOT NULL,
          category              TEXT NOT NULL DEFAULT 'unknown',
          source                TEXT NOT NULL DEFAULT 'unknown' CHECK (source IN ('builtin', 'custom', 'mcp', 'unknown')),
          mutating              INTEGER,
          status                TEXT NOT NULL CHECK (status IN ('ok', 'error', 'denied', 'blocked', 'aborted')),
          error_category        TEXT,
          duration_ms           INTEGER NOT NULL DEFAULT 0,
          provider              TEXT,
          model                 TEXT,
          api                   TEXT,
          reasoning_level       TEXT,
          cause_kind            TEXT NOT NULL DEFAULT 'user_prompt',
          trigger_kind          TEXT NOT NULL DEFAULT 'user',
          delegation_depth      INTEGER NOT NULL DEFAULT 0,
          parent_bot_id         TEXT,
          created_at            INTEGER NOT NULL,
          completed_at          INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_bot_tool_calls_bot_created
          ON bot_tool_call_metrics(bot_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_bot_tool_calls_tool_created
          ON bot_tool_call_metrics(tool_name, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_bot_tool_calls_turn
          ON bot_tool_call_metrics(turn_id);
        CREATE INDEX IF NOT EXISTS idx_bot_tool_calls_trace
          ON bot_tool_call_metrics(trace_id);
        CREATE INDEX IF NOT EXISTS idx_bot_tool_calls_created
          ON bot_tool_call_metrics(created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_bot_tool_calls_category_created
          ON bot_tool_call_metrics(category, created_at DESC);

        CREATE TABLE IF NOT EXISTS bot_turn_offered_tools (
          turn_id               TEXT NOT NULL,
          tool_name             TEXT NOT NULL,
          trace_id              TEXT NOT NULL,
          bot_id                TEXT NOT NULL,
          bot_name              TEXT NOT NULL DEFAULT '',
          category              TEXT NOT NULL DEFAULT 'unknown',
          source                TEXT NOT NULL DEFAULT 'unknown' CHECK (source IN ('builtin', 'custom', 'mcp', 'unknown')),
          mutating              INTEGER,
          provider              TEXT,
          model                 TEXT,
          api                   TEXT,
          reasoning_level       TEXT,
          cause_kind            TEXT NOT NULL DEFAULT 'user_prompt',
          trigger_kind          TEXT NOT NULL DEFAULT 'user',
          delegation_depth      INTEGER NOT NULL DEFAULT 0,
          parent_bot_id         TEXT,
          created_at            INTEGER NOT NULL,
          PRIMARY KEY (turn_id, tool_name)
        );
        CREATE INDEX IF NOT EXISTS idx_bot_offered_tools_bot_created
          ON bot_turn_offered_tools(bot_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_bot_offered_tools_tool_created
          ON bot_turn_offered_tools(tool_name, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_bot_offered_tools_turn
          ON bot_turn_offered_tools(turn_id);
        CREATE INDEX IF NOT EXISTS idx_bot_offered_tools_trace
          ON bot_turn_offered_tools(trace_id);
        CREATE INDEX IF NOT EXISTS idx_bot_offered_tools_created
          ON bot_turn_offered_tools(created_at DESC);

        CREATE TABLE IF NOT EXISTS bot_tool_metrics_rollups (
          granularity           TEXT NOT NULL CHECK (granularity IN ('hour', 'day')),
          bucket_start          INTEGER NOT NULL,
          bot_id                TEXT NOT NULL,
          bot_name              TEXT NOT NULL DEFAULT '',
          tool_name             TEXT NOT NULL,
          category              TEXT NOT NULL DEFAULT 'unknown',
          source                TEXT NOT NULL DEFAULT 'unknown',
          mutating              INTEGER NOT NULL DEFAULT -1,
          provider              TEXT NOT NULL DEFAULT '',
          model                 TEXT NOT NULL DEFAULT '',
          api                   TEXT NOT NULL DEFAULT '',
          reasoning_level       TEXT NOT NULL DEFAULT '',
          trigger_kind          TEXT NOT NULL DEFAULT 'user',
          cause_kind            TEXT NOT NULL DEFAULT 'user_prompt',
          delegation_depth      INTEGER NOT NULL DEFAULT 0,
          parent_bot_id         TEXT NOT NULL DEFAULT '',
          call_count            INTEGER NOT NULL DEFAULT 0,
          ok_count              INTEGER NOT NULL DEFAULT 0,
          error_count           INTEGER NOT NULL DEFAULT 0,
          denied_count          INTEGER NOT NULL DEFAULT 0,
          blocked_count         INTEGER NOT NULL DEFAULT 0,
          aborted_count         INTEGER NOT NULL DEFAULT 0,
          duration_ms_sum       INTEGER NOT NULL DEFAULT 0,
          duration_ms_max       INTEGER NOT NULL DEFAULT 0,
          offered_turn_count    INTEGER NOT NULL DEFAULT 0,
          last_called_at        INTEGER,
          last_offered_at       INTEGER,
          updated_at            INTEGER NOT NULL,
          PRIMARY KEY (
            granularity, bucket_start, bot_id, tool_name, category, source,
            provider, model, api, reasoning_level, trigger_kind, cause_kind,
            delegation_depth, parent_bot_id
          )
        );
        CREATE INDEX IF NOT EXISTS idx_bot_tool_rollups_gran_bucket
          ON bot_tool_metrics_rollups(granularity, bucket_start DESC);
        CREATE INDEX IF NOT EXISTS idx_bot_tool_rollups_tool_bucket
          ON bot_tool_metrics_rollups(tool_name, granularity, bucket_start DESC);
        CREATE INDEX IF NOT EXISTS idx_bot_tool_rollups_bot_bucket
          ON bot_tool_metrics_rollups(bot_id, granularity, bucket_start DESC);

        CREATE TABLE IF NOT EXISTS bot_skill_usage_metrics (
          event_id              TEXT PRIMARY KEY,
          call_id               TEXT,
          exchange_id           TEXT,
          turn_id               TEXT NOT NULL,
          trace_id              TEXT NOT NULL,
          bot_id                TEXT NOT NULL,
          bot_name              TEXT NOT NULL DEFAULT '',
          action                TEXT NOT NULL CHECK (action IN ('list_skills', 'get_skill', 'run_skill_script', 'add_skill', 'remove_skill')),
          skill_id              INTEGER,
          skill_name            TEXT,
          target_key            TEXT NOT NULL DEFAULT '',
          resolved              INTEGER NOT NULL DEFAULT 0,
          query_filtered        INTEGER,
          script_name           TEXT,
          script_runtime        TEXT,
          outcome               TEXT NOT NULL CHECK (outcome IN ('found', 'not_found', 'ok', 'error', 'timedOut', 'blocked', 'denied', 'aborted')),
          duration_ms           INTEGER NOT NULL DEFAULT 0,
          provider              TEXT,
          model                 TEXT,
          api                   TEXT,
          reasoning_level       TEXT,
          cause_kind            TEXT NOT NULL DEFAULT 'user_prompt',
          trigger_kind          TEXT NOT NULL DEFAULT 'user',
          delegation_depth      INTEGER NOT NULL DEFAULT 0,
          parent_bot_id         TEXT,
          created_at            INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_bot_skill_usage_bot_created
          ON bot_skill_usage_metrics(bot_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_bot_skill_usage_skill_created
          ON bot_skill_usage_metrics(skill_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_bot_skill_usage_target_created
          ON bot_skill_usage_metrics(target_key, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_bot_skill_usage_action_created
          ON bot_skill_usage_metrics(action, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_bot_skill_usage_turn
          ON bot_skill_usage_metrics(turn_id);
        CREATE INDEX IF NOT EXISTS idx_bot_skill_usage_trace
          ON bot_skill_usage_metrics(trace_id);
        CREATE INDEX IF NOT EXISTS idx_bot_skill_usage_created
          ON bot_skill_usage_metrics(created_at DESC);

        CREATE TABLE IF NOT EXISTS bot_skill_metrics_rollups (
          granularity           TEXT NOT NULL CHECK (granularity IN ('hour', 'day')),
          bucket_start          INTEGER NOT NULL,
          bot_id                TEXT NOT NULL,
          bot_name              TEXT NOT NULL DEFAULT '',
          action                TEXT NOT NULL,
          target_key            TEXT NOT NULL DEFAULT '',
          skill_id              INTEGER NOT NULL DEFAULT 0,
          skill_name            TEXT NOT NULL DEFAULT '',
          resolved              INTEGER NOT NULL DEFAULT 0,
          script_name           TEXT NOT NULL DEFAULT '',
          outcome               TEXT NOT NULL,
          query_filtered        INTEGER NOT NULL DEFAULT -1,
          provider              TEXT NOT NULL DEFAULT '',
          model                 TEXT NOT NULL DEFAULT '',
          api                   TEXT NOT NULL DEFAULT '',
          reasoning_level       TEXT NOT NULL DEFAULT '',
          trigger_kind          TEXT NOT NULL DEFAULT 'user',
          cause_kind            TEXT NOT NULL DEFAULT 'user_prompt',
          delegation_depth      INTEGER NOT NULL DEFAULT 0,
          parent_bot_id         TEXT NOT NULL DEFAULT '',
          event_count           INTEGER NOT NULL DEFAULT 0,
          duration_ms_sum       INTEGER NOT NULL DEFAULT 0,
          last_used_at          INTEGER NOT NULL DEFAULT 0,
          updated_at            INTEGER NOT NULL,
          PRIMARY KEY (
            granularity, bucket_start, bot_id, action, target_key, resolved,
            script_name, outcome, query_filtered, provider, model, api,
            reasoning_level, trigger_kind, cause_kind, delegation_depth, parent_bot_id
          )
        );
        CREATE INDEX IF NOT EXISTS idx_bot_skill_rollups_gran_bucket
          ON bot_skill_metrics_rollups(granularity, bucket_start DESC);
        CREATE INDEX IF NOT EXISTS idx_bot_skill_rollups_bot_bucket
          ON bot_skill_metrics_rollups(bot_id, granularity, bucket_start DESC);
        CREATE INDEX IF NOT EXISTS idx_bot_skill_rollups_target
          ON bot_skill_metrics_rollups(target_key, granularity, bucket_start DESC);
      `)
    },
  },
  {
    version: 24,
    description:
      'Flatten nested sub-bot trees to channel owners, add bot_channel_events and bot_channel_cursors, seed migration events and cursors, and cascade sub-bot deletion on root delete',
    up({ db }) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS bot_channel_events (
          channel_id   TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
          seq          INTEGER NOT NULL,
          type         TEXT NOT NULL,
          actor_bot_id TEXT NOT NULL,
          payload      TEXT NOT NULL,
          at           INTEGER NOT NULL,
          PRIMARY KEY (channel_id, seq)
        );
        CREATE INDEX IF NOT EXISTS idx_bot_channel_events_channel_type_seq
          ON bot_channel_events(channel_id, type, seq);
        CREATE INDEX IF NOT EXISTS idx_bot_channel_events_channel_at
          ON bot_channel_events(channel_id, at);

        CREATE TABLE IF NOT EXISTS bot_channel_cursors (
          channel_id    TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
          bot_id        TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
          last_seen_seq INTEGER NOT NULL DEFAULT 0,
          updated_at    INTEGER NOT NULL,
          PRIMARY KEY (channel_id, bot_id)
        );
        CREATE INDEX IF NOT EXISTS idx_bot_channel_cursors_bot
          ON bot_channel_cursors(bot_id);

        CREATE TRIGGER IF NOT EXISTS trg_bots_cascade_children
        BEFORE DELETE ON bots
        FOR EACH ROW
        WHEN OLD.parent_bot_id IS NULL
        BEGIN
          DELETE FROM bots WHERE parent_bot_id = OLD.id;
        END;
      `)

      const rows = db
        .prepare('SELECT id, name, parent_bot_id, created_at FROM bots ORDER BY created_at ASC, id ASC')
        .all() as Array<{
        id: string
        name: string
        parent_bot_id: string | null
        created_at: number
      }>

      const byId = new Map<string, { id: string; name: string; parentBotId: string | null; createdAt: number }>()
      for (const row of rows) {
        byId.set(String(row.id), {
          id: String(row.id),
          name: String(row.name ?? ''),
          parentBotId: row.parent_bot_id === null || row.parent_bot_id === undefined ? null : String(row.parent_bot_id),
          createdAt: Number(row.created_at ?? Date.now()),
        })
      }

      // Flatten nested sub-bot trees: reparent all descendants directly to their top-level channel owner.
      const resolvedOwnerById = new Map<string, string>()
      const stmtReparentToOwner = db.prepare(
        'UPDATE bots SET parent_bot_id = ?, group_id = NULL, pinned = 0 WHERE id = ?',
      )
      const stmtPromoteOrphan = db.prepare('UPDATE bots SET parent_bot_id = NULL WHERE id = ?')

      for (const bot of byId.values()) {
        if (bot.parentBotId === null) {
          resolvedOwnerById.set(bot.id, bot.id)
          continue
        }
        const visited = new Set<string>([bot.id])
        let cursor = bot
        let rootId = bot.id
        while (cursor.parentBotId !== null) {
          if (visited.has(cursor.parentBotId)) {
            // Break corrupted cycle by treating cursor as a top-level owner.
            rootId = cursor.id
            break
          }
          const parent = byId.get(cursor.parentBotId)
          if (!parent) {
            // Missing parent row: treat cursor as a top-level owner.
            rootId = cursor.id
            break
          }
          visited.add(parent.id)
          cursor = parent
          rootId = parent.id
        }
        resolvedOwnerById.set(bot.id, rootId)
        if (rootId === bot.id) {
          stmtPromoteOrphan.run(bot.id)
          bot.parentBotId = null
        } else if (bot.parentBotId !== rootId) {
          stmtReparentToOwner.run(rootId, bot.id)
          bot.parentBotId = rootId
        }
      }

      // Group flattened members by channel owner.
      const owners: Array<{ id: string; name: string; createdAt: number }> = []
      const childrenByOwner = new Map<string, Array<{ id: string; name: string; createdAt: number }>>()
      for (const bot of byId.values()) {
        if (bot.parentBotId === null) {
          owners.push({ id: bot.id, name: bot.name, createdAt: bot.createdAt })
          if (!childrenByOwner.has(bot.id)) childrenByOwner.set(bot.id, [])
        } else {
          const list = childrenByOwner.get(bot.parentBotId) ?? []
          list.push({ id: bot.id, name: bot.name, createdAt: bot.createdAt })
          childrenByOwner.set(bot.parentBotId, list)
        }
      }

      const stmtCheckChannelHasEvents = db.prepare(
        'SELECT COALESCE(MAX(seq), 0) AS max_seq FROM bot_channel_events WHERE channel_id = ?',
      )
      const stmtSeedEvent = db.prepare(
        'INSERT INTO bot_channel_events (channel_id, seq, type, actor_bot_id, payload, at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      const stmtSeedCursor = db.prepare(
        'INSERT OR IGNORE INTO bot_channel_cursors (channel_id, bot_id, last_seen_seq, updated_at) VALUES (?, ?, ?, ?)',
      )
      const nowMs = Date.now()

      for (const owner of owners) {
        const existingRow = stmtCheckChannelHasEvents.get(owner.id)
        let latestSeq = Number(existingRow?.max_seq ?? 0)
        const directChildren = childrenByOwner.get(owner.id) ?? []

        if (latestSeq === 0) {
          latestSeq = 1
          stmtSeedEvent.run(
            owner.id,
            latestSeq,
            'channel.created',
            owner.id,
            JSON.stringify({ ownerBotId: owner.id, ownerName: owner.name }),
            owner.createdAt,
          )
          latestSeq = 2
          stmtSeedEvent.run(
            owner.id,
            latestSeq,
            'bot.joined',
            owner.id,
            JSON.stringify({ botId: owner.id, botName: owner.name, role: 'owner', migrated: true }),
            owner.createdAt,
          )
          for (const child of directChildren) {
            latestSeq += 1
            stmtSeedEvent.run(
              owner.id,
              latestSeq,
              'bot.joined',
              child.id,
              JSON.stringify({ botId: child.id, botName: child.name, role: 'sub-bot', migrated: true }),
              child.createdAt,
            )
          }
        }

        // Seed cursors at the channel's migrated latest seq so migration events are not replayed as unread work.
        stmtSeedCursor.run(owner.id, owner.id, latestSeq, nowMs)
        for (const child of directChildren) {
          stmtSeedCursor.run(owner.id, child.id, latestSeq, nowMs)
        }
      }
    },
  },
  {
    version: 25,
    description: 'Add per-bot implementation backend and CLI harness columns to bots with backward-compatible pi default',
    up({ db }) {
      if (!hasColumn(db, 'bots', 'backend')) {
        db.exec("ALTER TABLE bots ADD COLUMN backend TEXT NOT NULL DEFAULT 'pi';")
      }
      if (!hasColumn(db, 'bots', 'cli_harness_id')) {
        db.exec('ALTER TABLE bots ADD COLUMN cli_harness_id TEXT;')
      }
      if (!hasColumn(db, 'bots', 'cli_model')) {
        db.exec('ALTER TABLE bots ADD COLUMN cli_model TEXT;')
      }
      if (!hasColumn(db, 'bots', 'cli_reasoning_effort')) {
        db.exec('ALTER TABLE bots ADD COLUMN cli_reasoning_effort TEXT;')
      }
      if (!hasColumn(db, 'bots', 'cli_session_id')) {
        db.exec('ALTER TABLE bots ADD COLUMN cli_session_id TEXT;')
      }
      if (!hasColumn(db, 'bots', 'cli_launch_config')) {
        db.exec('ALTER TABLE bots ADD COLUMN cli_launch_config TEXT;')
      }
      db.exec("UPDATE bots SET backend = 'pi' WHERE backend IS NULL OR backend = '';")
    },
  },
  {
    version: 26,
    description: 'Add persisted idle_compaction_anchor_at column to bots and backfill from last_message_at',
    up({ db }) {
      if (!hasColumn(db, 'bots', 'idle_compaction_anchor_at')) {
        db.exec('ALTER TABLE bots ADD COLUMN idle_compaction_anchor_at INTEGER;')
      }
      db.exec(
        'UPDATE bots SET idle_compaction_anchor_at = last_message_at WHERE idle_compaction_anchor_at IS NULL AND last_message_at IS NOT NULL;',
      )
    },
  },
  {
    version: 27,
    description:
      'Add profile Skill Library, profile skill attachments, external skill sources, per-bot tri-state skill inclusions, and source-aware skill analytics columns',
    up({ db }) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS profile_skills (
          id                  INTEGER PRIMARY KEY AUTOINCREMENT,
          name                TEXT NOT NULL,
          name_key            TEXT NOT NULL UNIQUE,
          description         TEXT NOT NULL,
          content             TEXT NOT NULL,
          include_in_all_bots INTEGER NOT NULL DEFAULT 0,
          created_at          INTEGER NOT NULL,
          updated_at          INTEGER NOT NULL,
          last_used_at        INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_profile_skills_updated
          ON profile_skills(updated_at DESC, id DESC);
        CREATE INDEX IF NOT EXISTS idx_profile_skills_include_all
          ON profile_skills(include_in_all_bots) WHERE include_in_all_bots = 1;

        CREATE VIRTUAL TABLE IF NOT EXISTS profile_skills_fts USING fts5(
          content,
          name,
          description,
          content='profile_skills',
          content_rowid='id',
          tokenize='unicode61'
        );

        CREATE TABLE IF NOT EXISTS profile_skill_attachments (
          seq                INTEGER PRIMARY KEY AUTOINCREMENT,
          id                 TEXT NOT NULL UNIQUE,
          skill_id           INTEGER NOT NULL REFERENCES profile_skills(id) ON DELETE CASCADE,
          stored_name        TEXT NOT NULL,
          stored_path        TEXT NOT NULL,
          original_path      TEXT,
          original_name      TEXT NOT NULL,
          mime_type          TEXT NOT NULL,
          size_bytes         INTEGER NOT NULL,
          kind               TEXT NOT NULL,
          extraction_status  TEXT NOT NULL DEFAULT 'pending',
          extraction_error   TEXT,
          extracted_text     TEXT NOT NULL DEFAULT '',
          image_description  TEXT NOT NULL DEFAULT '',
          content_hash       TEXT,
          thumbnail_path     TEXT,
          media_duration_ms  INTEGER,
          media_width        INTEGER,
          media_height       INTEGER,
          created_at         INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_profile_skill_attachments_skill
          ON profile_skill_attachments(skill_id, created_at ASC);
        CREATE INDEX IF NOT EXISTS idx_profile_skill_attachments_hash
          ON profile_skill_attachments(content_hash) WHERE content_hash IS NOT NULL;

        CREATE VIRTUAL TABLE IF NOT EXISTS profile_skill_attachments_fts USING fts5(
          original_name,
          extracted_text,
          image_description,
          content='profile_skill_attachments',
          content_rowid='seq',
          tokenize='unicode61'
        );

        CREATE TABLE IF NOT EXISTS profile_skill_sources (
          id               TEXT PRIMARY KEY,
          root_path        TEXT NOT NULL UNIQUE,
          label            TEXT NOT NULL,
          is_default       INTEGER NOT NULL DEFAULT 0,
          enabled          INTEGER NOT NULL DEFAULT 1,
          last_scanned_at  INTEGER,
          last_error       TEXT,
          created_at       INTEGER NOT NULL,
          updated_at       INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS profile_external_skills (
          seq                 INTEGER PRIMARY KEY AUTOINCREMENT,
          id                  TEXT NOT NULL UNIQUE,
          source_id           TEXT NOT NULL REFERENCES profile_skill_sources(id) ON DELETE CASCADE,
          relative_path       TEXT NOT NULL,
          folder_path         TEXT NOT NULL,
          skill_md_path       TEXT NOT NULL,
          name                TEXT,
          name_key            TEXT,
          description         TEXT,
          content             TEXT NOT NULL DEFAULT '',
          status              TEXT NOT NULL DEFAULT 'valid' CHECK (status IN ('valid', 'invalid', 'missing')),
          validation_error    TEXT,
          content_hash        TEXT,
          manifest_json       TEXT NOT NULL DEFAULT '[]',
          file_count          INTEGER NOT NULL DEFAULT 0,
          script_count        INTEGER NOT NULL DEFAULT 0,
          manifest_truncated  INTEGER NOT NULL DEFAULT 0,
          include_in_all_bots INTEGER NOT NULL DEFAULT 0,
          discovered_at       INTEGER NOT NULL,
          updated_at          INTEGER NOT NULL,
          last_seen_at        INTEGER,
          UNIQUE(source_id, relative_path)
        );
        CREATE INDEX IF NOT EXISTS idx_profile_external_skills_source
          ON profile_external_skills(source_id);
        CREATE INDEX IF NOT EXISTS idx_profile_external_skills_name_key
          ON profile_external_skills(name_key) WHERE name_key IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_profile_external_skills_include_all
          ON profile_external_skills(include_in_all_bots) WHERE include_in_all_bots = 1;

        CREATE VIRTUAL TABLE IF NOT EXISTS profile_external_skills_fts USING fts5(
          content,
          name,
          description,
          relative_path,
          content='profile_external_skills',
          content_rowid='seq',
          tokenize='unicode61'
        );

        CREATE TABLE IF NOT EXISTS bot_skill_inclusions (
          bot_id        TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
          skill_source  TEXT NOT NULL CHECK (skill_source IN ('library', 'external')),
          skill_ref_id  TEXT NOT NULL,
          mode          TEXT NOT NULL DEFAULT 'inherit' CHECK (mode IN ('inherit', 'include', 'exclude')),
          included_at   INTEGER,
          updated_at    INTEGER NOT NULL,
          last_used_at  INTEGER,
          PRIMARY KEY (bot_id, skill_source, skill_ref_id)
        );
        CREATE INDEX IF NOT EXISTS idx_bot_skill_inclusions_skill
          ON bot_skill_inclusions(skill_source, skill_ref_id);
        CREATE INDEX IF NOT EXISTS idx_bot_skill_inclusions_bot
          ON bot_skill_inclusions(bot_id, mode);
      `)

      // Source-aware skill analytics columns (preserving all existing v23-v26 rows as local)
      if (!hasColumn(db, 'bot_skill_usage_metrics', 'skill_source')) {
        db.exec("ALTER TABLE bot_skill_usage_metrics ADD COLUMN skill_source TEXT NOT NULL DEFAULT 'local';")
      }
      if (!hasColumn(db, 'bot_skill_usage_metrics', 'skill_ref_id')) {
        db.exec('ALTER TABLE bot_skill_usage_metrics ADD COLUMN skill_ref_id TEXT;')
      }
      if (!hasColumn(db, 'bot_skill_usage_metrics', 'source_id')) {
        db.exec('ALTER TABLE bot_skill_usage_metrics ADD COLUMN source_id TEXT;')
      }
      if (!hasColumn(db, 'bot_skill_usage_metrics', 'source_label')) {
        db.exec('ALTER TABLE bot_skill_usage_metrics ADD COLUMN source_label TEXT;')
      }
      if (!hasColumn(db, 'bot_skill_usage_metrics', 'relative_path')) {
        db.exec('ALTER TABLE bot_skill_usage_metrics ADD COLUMN relative_path TEXT;')
      }
      if (!hasColumn(db, 'bot_skill_usage_metrics', 'inclusion_origin')) {
        db.exec('ALTER TABLE bot_skill_usage_metrics ADD COLUMN inclusion_origin TEXT;')
      }
      db.exec(
        'CREATE INDEX IF NOT EXISTS idx_bot_skill_usage_source_created ON bot_skill_usage_metrics(skill_source, created_at DESC);',
      )

      if (!hasColumn(db, 'bot_skill_metrics_rollups', 'skill_source')) {
        db.exec("ALTER TABLE bot_skill_metrics_rollups ADD COLUMN skill_source TEXT NOT NULL DEFAULT 'local';")
      }
      if (!hasColumn(db, 'bot_skill_metrics_rollups', 'skill_ref_id')) {
        db.exec("ALTER TABLE bot_skill_metrics_rollups ADD COLUMN skill_ref_id TEXT NOT NULL DEFAULT '';")
      }
      if (!hasColumn(db, 'bot_skill_metrics_rollups', 'source_label')) {
        db.exec("ALTER TABLE bot_skill_metrics_rollups ADD COLUMN source_label TEXT NOT NULL DEFAULT '';")
      }
      if (!hasColumn(db, 'bot_skill_metrics_rollups', 'relative_path')) {
        db.exec("ALTER TABLE bot_skill_metrics_rollups ADD COLUMN relative_path TEXT NOT NULL DEFAULT '';")
      }
    },
  },
  {
    version: 28,
    description: 'Add durable bot_wait_tasks table for direct bot-to-bot and channel mention waits',
    up({ db }) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS bot_wait_tasks (
          id                TEXT PRIMARY KEY,
          owner_bot_id      TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
          kind              TEXT NOT NULL CHECK (kind IN ('direct_wait', 'channel_wait')),
          target_bot_id     TEXT NOT NULL,
          target_bot_name   TEXT NOT NULL,
          channel_id        TEXT,
          channel_seq       INTEGER,
          source_message_id TEXT,
          tool_call_id      TEXT,
          target_inbox_id   TEXT,
          target_message_id TEXT,
          target_turn_id    TEXT,
          chain_id          TEXT,
          trace_id          TEXT,
          parent_turn_id    TEXT,
          summary           TEXT NOT NULL DEFAULT '',
          status            TEXT NOT NULL CHECK (status IN (
            'queued', 'waiting', 'running', 'waiting_approval', 'paused',
            'completed', 'failed', 'cancelled', 'timed_out'
          )),
          outcome           TEXT,
          failure_reason    TEXT,
          cancelled_by      TEXT,
          created_at        INTEGER NOT NULL,
          updated_at        INTEGER NOT NULL,
          started_at        INTEGER,
          finished_at       INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_bot_wait_tasks_owner_status_time
          ON bot_wait_tasks(owner_bot_id, status, updated_at DESC, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_bot_wait_tasks_target_status
          ON bot_wait_tasks(target_bot_id, status, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_bot_wait_tasks_target_inbox
          ON bot_wait_tasks(target_inbox_id) WHERE target_inbox_id IS NOT NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_bot_wait_tasks_owner_inbox_unique
          ON bot_wait_tasks(owner_bot_id, target_inbox_id) WHERE target_inbox_id IS NOT NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_bot_wait_tasks_channel_event_unique
          ON bot_wait_tasks(owner_bot_id, channel_id, channel_seq)
          WHERE kind = 'channel_wait' AND channel_id IS NOT NULL AND channel_seq IS NOT NULL;
      `)
    },
  },
  {
    version: 29,
    description: 'Add bot_loaded_skills table for passive stale-skill turn notices',
    up({ db }) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS bot_loaded_skills (
          bot_id             TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
          source             TEXT NOT NULL CHECK (source IN ('local', 'library', 'external')),
          skill_ref          TEXT NOT NULL,
          skill_name_at_load TEXT NOT NULL,
          loaded_hash        TEXT NOT NULL,
          loaded_at          INTEGER NOT NULL,
          notified_hash      TEXT,
          PRIMARY KEY (bot_id, source, skill_ref)
        );
        CREATE INDEX IF NOT EXISTS idx_bot_loaded_skills_bot
          ON bot_loaded_skills(bot_id, loaded_at DESC);
      `)
    },
  },
  {
    version: 30,
    description: 'Add normalized bot_knowledge_tags and bot_knowledge_tag_links tables for per-bot memory tags',
    up({ db }) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS bot_knowledge_tags (
          id              INTEGER PRIMARY KEY AUTOINCREMENT,
          bot_id          TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
          name            TEXT NOT NULL,
          normalized_name TEXT NOT NULL,
          created_at      INTEGER NOT NULL,
          updated_at      INTEGER NOT NULL,
          UNIQUE(bot_id, normalized_name)
        );
        CREATE INDEX IF NOT EXISTS idx_bot_knowledge_tags_bot
          ON bot_knowledge_tags(bot_id, normalized_name);

        CREATE TABLE IF NOT EXISTS bot_knowledge_tag_links (
          knowledge_id INTEGER NOT NULL REFERENCES bot_knowledge(id) ON DELETE CASCADE,
          tag_id       INTEGER NOT NULL REFERENCES bot_knowledge_tags(id) ON DELETE CASCADE,
          created_at   INTEGER NOT NULL,
          PRIMARY KEY (knowledge_id, tag_id)
        );
        CREATE INDEX IF NOT EXISTS idx_bot_knowledge_tag_links_tag
          ON bot_knowledge_tag_links(tag_id);

        CREATE TRIGGER IF NOT EXISTS trg_bot_knowledge_tag_links_validate_insert
        BEFORE INSERT ON bot_knowledge_tag_links
        BEGIN
          SELECT RAISE(ABORT, 'Tag links require a memory document and tag belonging to the same bot')
          WHERE NOT EXISTS (
            SELECT 1
            FROM bot_knowledge k
            JOIN bot_knowledge_tags t ON t.id = NEW.tag_id
            WHERE k.id = NEW.knowledge_id
              AND k.kind = 'memory'
              AND k.bot_id = t.bot_id
          );
        END;

        CREATE TRIGGER IF NOT EXISTS trg_bot_knowledge_tag_links_validate_update
        BEFORE UPDATE ON bot_knowledge_tag_links
        BEGIN
          SELECT RAISE(ABORT, 'Tag links require a memory document and tag belonging to the same bot')
          WHERE NOT EXISTS (
            SELECT 1
            FROM bot_knowledge k
            JOIN bot_knowledge_tags t ON t.id = NEW.tag_id
            WHERE k.id = NEW.knowledge_id
              AND k.kind = 'memory'
              AND k.bot_id = t.bot_id
          );
        END;
      `)
    },
  },
  {
    version: 31,
    description:
      'Widen bot_wait_tasks channel unique index per recipient, add response_channel_seq, and add bot_channel_events_fts with backfill and triggers',
    up({ db }) {
      db.exec(`DROP INDEX IF EXISTS idx_bot_wait_tasks_channel_event_unique;`)
      db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_bot_wait_tasks_channel_event_unique
          ON bot_wait_tasks(owner_bot_id, channel_id, channel_seq, target_bot_id)
          WHERE kind = 'channel_wait' AND channel_id IS NOT NULL AND channel_seq IS NOT NULL;
      `)
      if (!hasColumn(db, 'bot_wait_tasks', 'response_channel_seq')) {
        db.exec(`ALTER TABLE bot_wait_tasks ADD COLUMN response_channel_seq INTEGER;`)
      }
      if (!hasColumn(db, 'bot_channel_events', 'search_text')) {
        db.exec(`ALTER TABLE bot_channel_events ADD COLUMN search_text TEXT NOT NULL DEFAULT '';`)
      }

      // Backfill search_text for all existing channel events before building FTS5 index.
      const existingEvents = db
        .prepare('SELECT rowid, channel_id, seq, type, actor_bot_id, payload, at FROM bot_channel_events')
        .all()
      if (existingEvents.length > 0) {
        const updateSearchText = db.prepare('UPDATE bot_channel_events SET search_text = ? WHERE rowid = ?')
        for (const row of existingEvents) {
          const rawType = String(row.type ?? '')
          const actorBotId = String(row.actor_bot_id ?? '')
          let parsed: Record<string, unknown> = {}
          try {
            const rawParsed = JSON.parse(String(row.payload ?? '{}'))
            if (rawParsed && typeof rawParsed === 'object' && !Array.isArray(rawParsed)) {
              parsed = rawParsed as Record<string, unknown>
            }
          } catch {
            parsed = {}
          }
          const normalizedType: BotTeamEventType =
            rawType === 'channel.created'
              ? 'team.created'
              : isValidBotTeamEventType(rawType)
                ? rawType
                : 'team.created'
          const normalizedPayload: Record<string, unknown> = { ...parsed }
          if (normalizedType === 'team.created') {
            normalizedPayload.leaderBotId = normalizedPayload.leaderBotId ?? normalizedPayload.ownerBotId ?? actorBotId
            normalizedPayload.leaderName = normalizedPayload.leaderName ?? normalizedPayload.ownerName ?? ''
          } else if (normalizedType === 'bot.joined') {
            normalizedPayload.role =
              normalizedPayload.role === 'owner' || normalizedPayload.role === 'leader' ? 'leader' : 'member'
          } else if (normalizedType === 'bot.turn.settled' && 'responseChannelSeq' in normalizedPayload) {
            normalizedPayload.responseTeamSeq = normalizedPayload.responseTeamSeq ?? normalizedPayload.responseChannelSeq
          }
          const ev = {
            teamId: String(row.channel_id),
            seq: Number(row.seq),
            type: normalizedType,
            actorBotId,
            payload: normalizedPayload,
            at: Number(row.at),
          } as unknown as BotTeamEvent
          updateSearchText.run(extractTeamEventSearchText(ev), Number(row.rowid))
        }
      }

      db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS bot_channel_events_fts USING fts5(
          search_text,
          content='bot_channel_events',
          content_rowid='rowid',
          tokenize='unicode61'
        );
        INSERT INTO bot_channel_events_fts(bot_channel_events_fts) VALUES('rebuild');

        CREATE TRIGGER IF NOT EXISTS trg_bot_channel_events_fts_insert
        AFTER INSERT ON bot_channel_events
        BEGIN
          INSERT INTO bot_channel_events_fts(rowid, search_text) VALUES (NEW.rowid, NEW.search_text);
        END;

        CREATE TRIGGER IF NOT EXISTS trg_bot_channel_events_fts_delete
        AFTER DELETE ON bot_channel_events
        BEGIN
          INSERT INTO bot_channel_events_fts(bot_channel_events_fts, rowid, search_text)
          VALUES ('delete', OLD.rowid, OLD.search_text);
        END;

        CREATE TRIGGER IF NOT EXISTS trg_bot_channel_events_fts_update
        AFTER UPDATE OF search_text ON bot_channel_events
        BEGIN
          INSERT INTO bot_channel_events_fts(bot_channel_events_fts, rowid, search_text)
          VALUES ('delete', OLD.rowid, OLD.search_text);
          INSERT INTO bot_channel_events_fts(rowid, search_text) VALUES (NEW.rowid, NEW.search_text);
        END;
      `)
    },
  },
  {
    version: 32,
    description:
      'Add editable bot instructions, read-only template provenance columns, and profile-scoped bot_templates / bot_template_revisions / bot_template_assignments tables',
    up({ db }) {
      if (!hasColumn(db, 'bots', 'instructions')) {
        db.exec(`ALTER TABLE bots ADD COLUMN instructions TEXT;`)
      }
      if (!hasColumn(db, 'bots', 'template_id')) {
        db.exec(`ALTER TABLE bots ADD COLUMN template_id TEXT;`)
      }
      if (!hasColumn(db, 'bots', 'template_name')) {
        db.exec(`ALTER TABLE bots ADD COLUMN template_name TEXT;`)
      }
      if (!hasColumn(db, 'bots', 'template_revision')) {
        db.exec(`ALTER TABLE bots ADD COLUMN template_revision INTEGER;`)
      }
      if (!hasColumn(db, 'bots', 'template_instantiated_at')) {
        db.exec(`ALTER TABLE bots ADD COLUMN template_instantiated_at INTEGER;`)
      }
      if (!hasColumn(db, 'bots', 'template_snapshot_digest')) {
        db.exec(`ALTER TABLE bots ADD COLUMN template_snapshot_digest TEXT;`)
      }

      db.exec(`
        CREATE TABLE IF NOT EXISTS bot_templates (
          id                   TEXT PRIMARY KEY,
          name                 TEXT NOT NULL,
          normalized_name      TEXT NOT NULL,
          about                TEXT NOT NULL DEFAULT '',
          backend              TEXT NOT NULL CHECK (backend IN ('pi', 'cli-agent')),
          cli_harness_id       TEXT,
          cli_model            TEXT,
          cli_reasoning_effort TEXT,
          model                TEXT,
          reasoning_effort     TEXT,
          instructions         TEXT,
          mcp_servers          TEXT NOT NULL DEFAULT '[]',
          library_skill_ids    TEXT NOT NULL DEFAULT '[]',
          local_skills_json    TEXT NOT NULL DEFAULT '[]',
          rules_json           TEXT NOT NULL DEFAULT '[]',
          routines_json        TEXT NOT NULL DEFAULT '[]',
          assign_to_all_bots   INTEGER NOT NULL DEFAULT 0 CHECK (assign_to_all_bots IN (0, 1)),
          current_revision     INTEGER NOT NULL DEFAULT 1,
          created_at           INTEGER NOT NULL,
          updated_at           INTEGER NOT NULL,
          deleted_at           INTEGER
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_bot_templates_active_name
          ON bot_templates(normalized_name)
          WHERE deleted_at IS NULL;
        CREATE INDEX IF NOT EXISTS idx_bot_templates_active
          ON bot_templates(deleted_at, updated_at DESC);

        CREATE TABLE IF NOT EXISTS bot_template_revisions (
          id                     TEXT PRIMARY KEY,
          template_id            TEXT NOT NULL,
          revision               INTEGER NOT NULL,
          name                   TEXT NOT NULL,
          about                  TEXT NOT NULL DEFAULT '',
          backend                TEXT NOT NULL CHECK (backend IN ('pi', 'cli-agent')),
          cli_harness_id         TEXT,
          cli_model              TEXT,
          cli_reasoning_effort   TEXT,
          model                  TEXT,
          reasoning_effort       TEXT,
          instructions           TEXT,
          mcp_servers            TEXT NOT NULL DEFAULT '[]',
          library_skill_ids      TEXT NOT NULL DEFAULT '[]',
          local_skills_json      TEXT NOT NULL DEFAULT '[]',
          rules_json             TEXT NOT NULL DEFAULT '[]',
          routines_json          TEXT NOT NULL DEFAULT '[]',
          snapshot_digest        TEXT NOT NULL,
          created_at             INTEGER NOT NULL,
          UNIQUE(template_id, revision)
        );
        CREATE INDEX IF NOT EXISTS idx_bot_template_revisions_template
          ON bot_template_revisions(template_id, revision DESC);

        CREATE TABLE IF NOT EXISTS bot_template_assignments (
          bot_id      TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
          template_id TEXT NOT NULL REFERENCES bot_templates(id) ON DELETE CASCADE,
          mode        TEXT NOT NULL CHECK (mode IN ('include', 'exclude')),
          created_at  INTEGER NOT NULL,
          updated_at  INTEGER NOT NULL,
          PRIMARY KEY (bot_id, template_id)
        );
        CREATE INDEX IF NOT EXISTS idx_bot_template_assignments_template
          ON bot_template_assignments(template_id, mode);
        CREATE INDEX IF NOT EXISTS idx_bot_template_assignments_bot
          ON bot_template_assignments(bot_id, mode);
      `)
    },
  },
  {
    version: 33,
    description:
      'Rename Bot Channel persistence tables, FTS, triggers, cursors, and wait-task schema to Bot Team domain',
    up({ db }) {
      // 1. Drop old FTS triggers and virtual table first (external-content FTS5 references bot_channel_events).
      db.exec(`
        DROP TRIGGER IF EXISTS trg_bot_channel_events_fts_insert;
        DROP TRIGGER IF EXISTS trg_bot_channel_events_fts_delete;
        DROP TRIGGER IF EXISTS trg_bot_channel_events_fts_update;
        DROP TABLE IF EXISTS bot_channel_events_fts;
      `)

      // 2. Migrate bot_channel_events -> bot_team_events, normalizing types, payloads, and search_text.
      db.exec(`
        DROP INDEX IF EXISTS idx_bot_channel_events_channel_type_seq;
        DROP INDEX IF EXISTS idx_bot_channel_events_channel_at;

        CREATE TABLE bot_team_events (
          team_id      TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
          seq          INTEGER NOT NULL,
          type         TEXT NOT NULL,
          actor_bot_id TEXT NOT NULL,
          payload      TEXT NOT NULL,
          at           INTEGER NOT NULL,
          search_text  TEXT NOT NULL DEFAULT '',
          PRIMARY KEY (team_id, seq)
        );
      `)

      const hasLegacyChannelEvents = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bot_channel_events'")
        .get()
      if (hasLegacyChannelEvents) {
        const legacyRows = db
          .prepare('SELECT channel_id, seq, type, actor_bot_id, payload, at FROM bot_channel_events ORDER BY channel_id ASC, seq ASC')
          .all()
        const insertTeamEvent = db.prepare(`
          INSERT INTO bot_team_events (team_id, seq, type, actor_bot_id, payload, at, search_text)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `)
        for (const row of legacyRows) {
          const teamId = String(row.channel_id)
          const seq = Number(row.seq)
          const rawType = String(row.type ?? '')
          const actorBotId = String(row.actor_bot_id ?? '')
          const at = Number(row.at ?? 0)
          const normalizedType: BotTeamEventType =
            rawType === 'channel.created'
              ? 'team.created'
              : isValidBotTeamEventType(rawType)
                ? rawType
                : 'team.created'

          let parsedPayload: Record<string, unknown> = {}
          try {
            const rawParsed = JSON.parse(String(row.payload ?? '{}'))
            if (rawParsed && typeof rawParsed === 'object' && !Array.isArray(rawParsed)) {
              parsedPayload = { ...(rawParsed as Record<string, unknown>) }
            }
          } catch {
            parsedPayload = {}
          }

          if (normalizedType === 'team.created') {
            const leaderBotId =
              typeof parsedPayload.leaderBotId === 'string' && parsedPayload.leaderBotId.trim()
                ? parsedPayload.leaderBotId
                : typeof parsedPayload.ownerBotId === 'string' && parsedPayload.ownerBotId.trim()
                  ? parsedPayload.ownerBotId
                  : actorBotId || teamId
            const leaderName =
              typeof parsedPayload.leaderName === 'string'
                ? parsedPayload.leaderName
                : typeof parsedPayload.ownerName === 'string'
                  ? parsedPayload.ownerName
                  : leaderBotId
            delete parsedPayload.ownerBotId
            delete parsedPayload.ownerName
            parsedPayload.leaderBotId = leaderBotId
            parsedPayload.leaderName = leaderName
          } else if (normalizedType === 'bot.joined') {
            const rawRole = parsedPayload.role
            parsedPayload.role = rawRole === 'owner' || rawRole === 'leader' ? 'leader' : 'member'
          } else if (normalizedType === 'bot.turn.settled') {
            if (Object.prototype.hasOwnProperty.call(parsedPayload, 'responseChannelSeq')) {
              if (parsedPayload.responseTeamSeq === undefined) {
                parsedPayload.responseTeamSeq = parsedPayload.responseChannelSeq
              }
              delete parsedPayload.responseChannelSeq
            }
          }

          const normalizedEvent = {
            teamId,
            seq,
            type: normalizedType,
            actorBotId,
            payload: parsedPayload,
            at,
          } as unknown as BotTeamEvent
          const searchText = extractTeamEventSearchText(normalizedEvent)
          insertTeamEvent.run(teamId, seq, normalizedType, actorBotId, JSON.stringify(parsedPayload), at, searchText)
        }
        db.exec(`DROP TABLE bot_channel_events;`)
      }

      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_bot_team_events_team_type_seq
          ON bot_team_events(team_id, type, seq);
        CREATE INDEX IF NOT EXISTS idx_bot_team_events_team_at
          ON bot_team_events(team_id, at);

        CREATE VIRTUAL TABLE IF NOT EXISTS bot_team_events_fts USING fts5(
          search_text,
          content='bot_team_events',
          content_rowid='rowid',
          tokenize='unicode61'
        );
        INSERT INTO bot_team_events_fts(bot_team_events_fts) VALUES('rebuild');

        CREATE TRIGGER IF NOT EXISTS trg_bot_team_events_fts_insert
        AFTER INSERT ON bot_team_events
        BEGIN
          INSERT INTO bot_team_events_fts(rowid, search_text) VALUES (NEW.rowid, NEW.search_text);
        END;

        CREATE TRIGGER IF NOT EXISTS trg_bot_team_events_fts_delete
        AFTER DELETE ON bot_team_events
        BEGIN
          INSERT INTO bot_team_events_fts(bot_team_events_fts, rowid, search_text)
          VALUES ('delete', OLD.rowid, OLD.search_text);
        END;

        CREATE TRIGGER IF NOT EXISTS trg_bot_team_events_fts_update
        AFTER UPDATE OF search_text ON bot_team_events
        BEGIN
          INSERT INTO bot_team_events_fts(bot_team_events_fts, rowid, search_text)
          VALUES ('delete', OLD.rowid, OLD.search_text);
          INSERT INTO bot_team_events_fts(rowid, search_text) VALUES (NEW.rowid, NEW.search_text);
        END;
      `)

      // 3. Migrate bot_channel_cursors -> bot_team_cursors.
      db.exec(`
        DROP INDEX IF EXISTS idx_bot_channel_cursors_bot;

        CREATE TABLE bot_team_cursors (
          team_id       TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
          bot_id        TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
          last_seen_seq INTEGER NOT NULL DEFAULT 0,
          updated_at    INTEGER NOT NULL,
          PRIMARY KEY (team_id, bot_id)
        );
      `)
      const hasLegacyChannelCursors = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bot_channel_cursors'")
        .get()
      if (hasLegacyChannelCursors) {
        db.exec(`
          INSERT INTO bot_team_cursors (team_id, bot_id, last_seen_seq, updated_at)
          SELECT channel_id, bot_id, last_seen_seq, updated_at
          FROM bot_channel_cursors;
          DROP TABLE bot_channel_cursors;
        `)
      }
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_bot_team_cursors_bot
          ON bot_team_cursors(bot_id);
      `)

      // 4. Rebuild bot_wait_tasks to update CHECK constraint ('channel_wait' -> 'team_wait') and column names.
      db.exec(`
        CREATE TABLE bot_wait_tasks_v33 (
          id                TEXT PRIMARY KEY,
          owner_bot_id      TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
          kind              TEXT NOT NULL CHECK (kind IN ('direct_wait', 'team_wait')),
          target_bot_id     TEXT NOT NULL,
          target_bot_name   TEXT NOT NULL,
          team_id           TEXT,
          team_seq          INTEGER,
          response_team_seq INTEGER,
          source_message_id TEXT,
          tool_call_id      TEXT,
          target_inbox_id   TEXT,
          target_message_id TEXT,
          target_turn_id    TEXT,
          chain_id          TEXT,
          trace_id          TEXT,
          parent_turn_id    TEXT,
          summary           TEXT NOT NULL DEFAULT '',
          status            TEXT NOT NULL CHECK (status IN (
            'queued', 'waiting', 'running', 'waiting_approval', 'paused',
            'completed', 'failed', 'cancelled', 'timed_out'
          )),
          outcome           TEXT,
          failure_reason    TEXT,
          cancelled_by      TEXT,
          created_at        INTEGER NOT NULL,
          updated_at        INTEGER NOT NULL,
          started_at        INTEGER,
          finished_at       INTEGER
        );
      `)

      const hasWaitTasks = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bot_wait_tasks'")
        .get()
      if (hasWaitTasks) {
        const hasRespChannelSeq = hasColumn(db, 'bot_wait_tasks', 'response_channel_seq')
        const respExpr = hasRespChannelSeq ? 'response_channel_seq' : 'NULL'
        db.exec(`
          INSERT INTO bot_wait_tasks_v33 (
            id, owner_bot_id, kind, target_bot_id, target_bot_name,
            team_id, team_seq, response_team_seq,
            source_message_id, tool_call_id, target_inbox_id, target_message_id, target_turn_id,
            chain_id, trace_id, parent_turn_id, summary, status,
            outcome, failure_reason, cancelled_by,
            created_at, updated_at, started_at, finished_at
          )
          SELECT
            id,
            owner_bot_id,
            CASE WHEN kind = 'channel_wait' THEN 'team_wait' ELSE kind END,
            target_bot_id,
            target_bot_name,
            channel_id,
            channel_seq,
            ${respExpr},
            source_message_id,
            tool_call_id,
            target_inbox_id,
            target_message_id,
            target_turn_id,
            chain_id,
            trace_id,
            parent_turn_id,
            summary,
            status,
            outcome,
            failure_reason,
            cancelled_by,
            created_at,
            updated_at,
            started_at,
            finished_at
          FROM bot_wait_tasks;

          DROP TABLE bot_wait_tasks;
        `)
      }

      db.exec(`
        ALTER TABLE bot_wait_tasks_v33 RENAME TO bot_wait_tasks;

        CREATE INDEX IF NOT EXISTS idx_bot_wait_tasks_owner_status_time
          ON bot_wait_tasks(owner_bot_id, status, updated_at DESC, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_bot_wait_tasks_target_status
          ON bot_wait_tasks(target_bot_id, status, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_bot_wait_tasks_target_inbox
          ON bot_wait_tasks(target_inbox_id) WHERE target_inbox_id IS NOT NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_bot_wait_tasks_owner_inbox_unique
          ON bot_wait_tasks(owner_bot_id, target_inbox_id) WHERE target_inbox_id IS NOT NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_bot_wait_tasks_team_event_unique
          ON bot_wait_tasks(owner_bot_id, team_id, team_seq, target_bot_id)
          WHERE kind = 'team_wait' AND team_id IS NOT NULL AND team_seq IS NOT NULL;
      `)

      // 5. Verify foreign-key integrity post-migration.
      const fkViolations = db.prepare('PRAGMA foreign_key_check').all()
      if (fkViolations.length > 0) {
        throw new Error(`Migration v33 foreign_key_check failed with ${fkViolations.length} violation(s).`)
      }
    },
  },
  {
    version: 34,
    description: 'Rebuild bot_routines CHECK constraint to allow manual (on-demand) schedule_kind',
    up({ db }) {
      // Rebuild bot_routines with CHECK (schedule_kind IN ('once', 'cron', 'manual')).
      // bot_routine_runs has REFERENCES bot_routines(id) ON DELETE CASCADE, so under
      // PRAGMA foreign_keys = ON we preserve bot_routine_runs in a staging table and drop
      // the child table before dropping bot_routines, preventing CASCADE deletion and
      // avoiding SQLite ALTER TABLE reference-rewriting quirks.
      db.exec(`
        CREATE TABLE bot_routines_v34 (
          id                TEXT PRIMARY KEY,
          bot_id            TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
          name              TEXT NOT NULL,
          instructions      TEXT NOT NULL,
          schedule_kind     TEXT NOT NULL CHECK (schedule_kind IN ('once', 'cron', 'manual')),
          run_at            INTEGER,
          cron_expression   TEXT,
          enabled           INTEGER NOT NULL DEFAULT 1,
          next_run_at       INTEGER,
          completed_at      INTEGER,
          failed_at         INTEGER,
          last_run_at       INTEGER,
          last_run_status   TEXT,
          last_run_error    TEXT,
          last_run_summary  TEXT,
          schedule_revision INTEGER NOT NULL DEFAULT 0,
          created_at        INTEGER NOT NULL,
          updated_at        INTEGER NOT NULL
        );

        CREATE TABLE bot_routine_runs_v34_backup (
          id            TEXT PRIMARY KEY,
          routine_id    TEXT NOT NULL,
          scheduled_for INTEGER NOT NULL,
          attempt       INTEGER NOT NULL DEFAULT 1,
          max_attempts  INTEGER NOT NULL DEFAULT 3,
          status        TEXT NOT NULL,
          trigger_kind  TEXT NOT NULL,
          retryable     INTEGER,
          summary       TEXT,
          error         TEXT,
          started_at    INTEGER NOT NULL,
          finished_at   INTEGER,
          trace_id      TEXT,
          lineage_json  TEXT
        );
      `)

      const hasRoutines = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bot_routines'")
        .get()
      if (hasRoutines) {
        db.exec(`
          INSERT INTO bot_routines_v34 (
            id, bot_id, name, instructions, schedule_kind, run_at, cron_expression,
            enabled, next_run_at, completed_at, failed_at,
            last_run_at, last_run_status, last_run_error, last_run_summary,
            schedule_revision, created_at, updated_at
          )
          SELECT
            id, bot_id, name, instructions, schedule_kind, run_at, cron_expression,
            enabled, next_run_at, completed_at, failed_at,
            last_run_at, last_run_status, last_run_error, last_run_summary,
            schedule_revision, created_at, updated_at
          FROM bot_routines;
        `)
      }

      const hasRoutineRuns = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bot_routine_runs'")
        .get()
      if (hasRoutineRuns) {
        const traceIdExpr = hasColumn(db, 'bot_routine_runs', 'trace_id') ? 'trace_id' : 'NULL'
        const lineageExpr = hasColumn(db, 'bot_routine_runs', 'lineage_json') ? 'lineage_json' : 'NULL'
        db.exec(`
          INSERT INTO bot_routine_runs_v34_backup (
            id, routine_id, scheduled_for, attempt, max_attempts, status, trigger_kind,
            retryable, summary, error, started_at, finished_at, trace_id, lineage_json
          )
          SELECT
            id, routine_id, scheduled_for, attempt, max_attempts, status, trigger_kind,
            retryable, summary, error, started_at, finished_at, ${traceIdExpr}, ${lineageExpr}
          FROM bot_routine_runs;

          DROP TABLE bot_routine_runs;
        `)
      }

      if (hasRoutines) {
        db.exec('DROP TABLE bot_routines;')
      }

      db.exec(`
        ALTER TABLE bot_routines_v34 RENAME TO bot_routines;

        CREATE INDEX IF NOT EXISTS idx_bot_routines_bot_enabled_next
          ON bot_routines(bot_id, enabled, next_run_at);

        CREATE INDEX IF NOT EXISTS idx_bot_routines_bot_updated
          ON bot_routines(bot_id, updated_at);

        CREATE TABLE bot_routine_runs (
          id            TEXT PRIMARY KEY,
          routine_id    TEXT NOT NULL REFERENCES bot_routines(id) ON DELETE CASCADE,
          scheduled_for INTEGER NOT NULL,
          attempt       INTEGER NOT NULL DEFAULT 1,
          max_attempts  INTEGER NOT NULL DEFAULT 3,
          status        TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'cancelled', 'skipped')),
          trigger_kind  TEXT NOT NULL,
          retryable     INTEGER,
          summary       TEXT,
          error         TEXT,
          started_at    INTEGER NOT NULL,
          finished_at   INTEGER,
          trace_id      TEXT,
          lineage_json  TEXT,
          UNIQUE (routine_id, scheduled_for, attempt)
        );

        INSERT INTO bot_routine_runs (
          id, routine_id, scheduled_for, attempt, max_attempts, status, trigger_kind,
          retryable, summary, error, started_at, finished_at, trace_id, lineage_json
        )
        SELECT
          id, routine_id, scheduled_for, attempt, max_attempts, status, trigger_kind,
          retryable, summary, error, started_at, finished_at, trace_id, lineage_json
        FROM bot_routine_runs_v34_backup;

        DROP TABLE bot_routine_runs_v34_backup;

        CREATE INDEX IF NOT EXISTS idx_bot_routine_runs_routine_started
          ON bot_routine_runs(routine_id, started_at DESC);
      `)

      const fkViolations = db.prepare('PRAGMA foreign_key_check').all()
      if (fkViolations.length > 0) {
        throw new Error(`Migration v34 foreign_key_check failed with ${fkViolations.length} violation(s).`)
      }
    },
  },
  {
    version: 35,
    description: 'Add explicit admin_access column on bots for user-granted admin privilege',
    up({ db }) {
      if (!hasColumn(db, 'bots', 'admin_access')) {
        db.exec('ALTER TABLE bots ADD COLUMN admin_access INTEGER NOT NULL DEFAULT 0;')
      }
    },
  },
  {
    version: 36,
    description:
      'Add normalized input-cache metrics, dual-hash request fingerprints, comparable baseline lineage, cache-miss diagnosis/anomaly columns on bot_ai_exchange_metrics, and cache-reporting counters on bot_metrics_rollups',
    up({ db }) {
      const metricColumns: ReadonlyArray<[string, string]> = [
        ['session_id', 'TEXT'],
        ['prompt_input_tokens', 'INTEGER NOT NULL DEFAULT 0'],
        ['cache_hit_rate', 'REAL'],
        ['cache_usage_status', 'TEXT'],
        ['cache_savings_usd', 'REAL'],
        ['system_prompt_hash', 'TEXT'],
        ['tools_hash', 'TEXT'],
        ['conversation_prefix_hash', 'TEXT'],
        ['conversation_post_response_hash', 'TEXT'],
        ['is_new_session', 'INTEGER NOT NULL DEFAULT 0'],
        ['after_compaction', 'INTEGER NOT NULL DEFAULT 0'],
        ['previous_comparable_exchange_id', 'TEXT'],
        ['elapsed_since_previous_ms', 'INTEGER'],
        ['cache_diagnosis', 'TEXT'],
        ['cache_diagnosis_factors_json', 'TEXT'],
        ['is_cache_anomaly', 'INTEGER NOT NULL DEFAULT 0'],
      ]
      for (const [col, def] of metricColumns) {
        if (!hasColumn(db, 'bot_ai_exchange_metrics', col)) {
          db.exec(`ALTER TABLE bot_ai_exchange_metrics ADD COLUMN ${col} ${def};`)
        }
      }
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_bot_metrics_comparable
          ON bot_ai_exchange_metrics(bot_id, source, status, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_bot_metrics_cache_anomaly
          ON bot_ai_exchange_metrics(is_cache_anomaly, created_at DESC);
      `)

      const rollupColumns: ReadonlyArray<[string, string]> = [
        ['cache_reported_exchange_count', 'INTEGER NOT NULL DEFAULT 0'],
        ['cache_reported_prompt_input_tokens', 'INTEGER NOT NULL DEFAULT 0'],
        ['cache_reported_read_tokens', 'INTEGER NOT NULL DEFAULT 0'],
        ['cache_reported_write_tokens', 'INTEGER NOT NULL DEFAULT 0'],
        ['cache_reported_uncached_input_tokens', 'INTEGER NOT NULL DEFAULT 0'],
        ['cache_unavailable_exchange_count', 'INTEGER NOT NULL DEFAULT 0'],
        ['cache_estimated_exchange_count', 'INTEGER NOT NULL DEFAULT 0'],
        ['cache_savings_usd', 'REAL NOT NULL DEFAULT 0'],
        ['cache_savings_count', 'INTEGER NOT NULL DEFAULT 0'],
        ['cache_anomaly_count', 'INTEGER NOT NULL DEFAULT 0'],
      ]
      for (const [col, def] of rollupColumns) {
        if (!hasColumn(db, 'bot_metrics_rollups', col)) {
          db.exec(`ALTER TABLE bot_metrics_rollups ADD COLUMN ${col} ${def};`)
        }
      }
    },
  },
  {
    version: 37,
    description: 'Add bot_skill_amendments table for removable per-bot text amendments to managed Skill Library skills',
    up({ db }) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS bot_skill_amendments (
          bot_id            TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
          profile_skill_id  INTEGER NOT NULL REFERENCES profile_skills(id) ON DELETE CASCADE,
          summary           TEXT NOT NULL DEFAULT '',
          content           TEXT NOT NULL,
          created_at        INTEGER NOT NULL,
          updated_at        INTEGER NOT NULL,
          PRIMARY KEY (bot_id, profile_skill_id)
        );

        CREATE INDEX IF NOT EXISTS idx_bot_skill_amendments_skill
          ON bot_skill_amendments(profile_skill_id, updated_at DESC);

        CREATE INDEX IF NOT EXISTS idx_bot_skill_amendments_bot
          ON bot_skill_amendments(bot_id, updated_at DESC);
      `)
    },
  },
  {
    version: 38,
    description:
      'Add event-sourced Team Cards tables (bot_team_card_events and rebuildable board/column/card/assignee/comment projections)',
    up({ db }) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS bot_team_card_events (
          team_id             TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
          seq                 INTEGER NOT NULL,
          type                TEXT NOT NULL,
          actor_kind          TEXT NOT NULL CHECK (actor_kind IN ('bot', 'user')),
          actor_bot_id        TEXT,
          actor_name_at_event TEXT NOT NULL,
          board_id            TEXT,
          column_id           TEXT,
          card_id             TEXT,
          payload             TEXT NOT NULL,
          at                  INTEGER NOT NULL,
          PRIMARY KEY (team_id, seq)
        );

        CREATE INDEX IF NOT EXISTS idx_bot_team_card_events_team_board_seq
          ON bot_team_card_events(team_id, board_id, seq);

        CREATE INDEX IF NOT EXISTS idx_bot_team_card_events_team_card_seq
          ON bot_team_card_events(team_id, card_id, seq);

        CREATE TABLE IF NOT EXISTS bot_team_boards (
          id          TEXT PRIMARY KEY,
          team_id     TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
          name        TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          color       TEXT,
          archived    INTEGER NOT NULL DEFAULT 0,
          version     INTEGER NOT NULL DEFAULT 1,
          created_at  INTEGER NOT NULL,
          updated_at  INTEGER NOT NULL,
          archived_at INTEGER
        );

        CREATE INDEX IF NOT EXISTS idx_bot_team_boards_team_archived_updated
          ON bot_team_boards(team_id, archived, updated_at DESC);

        CREATE TABLE IF NOT EXISTS bot_team_board_columns (
          id          TEXT PRIMARY KEY,
          team_id     TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
          board_id    TEXT NOT NULL REFERENCES bot_team_boards(id) ON DELETE CASCADE,
          name        TEXT NOT NULL,
          rank        INTEGER NOT NULL,
          color       TEXT,
          archived    INTEGER NOT NULL DEFAULT 0,
          version     INTEGER NOT NULL DEFAULT 1,
          created_at  INTEGER NOT NULL,
          updated_at  INTEGER NOT NULL,
          archived_at INTEGER
        );

        CREATE INDEX IF NOT EXISTS idx_bot_team_board_columns_board_archived_rank
          ON bot_team_board_columns(board_id, archived, rank ASC);

        CREATE INDEX IF NOT EXISTS idx_bot_team_board_columns_team
          ON bot_team_board_columns(team_id, board_id);

        CREATE TABLE IF NOT EXISTS bot_team_cards (
          id          TEXT PRIMARY KEY,
          team_id     TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
          board_id    TEXT NOT NULL REFERENCES bot_team_boards(id) ON DELETE CASCADE,
          column_id   TEXT NOT NULL REFERENCES bot_team_board_columns(id) ON DELETE CASCADE,
          rank        INTEGER NOT NULL,
          title       TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          labels_json TEXT NOT NULL DEFAULT '[]',
          archived    INTEGER NOT NULL DEFAULT 0,
          version     INTEGER NOT NULL DEFAULT 1,
          created_at  INTEGER NOT NULL,
          updated_at  INTEGER NOT NULL,
          archived_at INTEGER
        );

        CREATE INDEX IF NOT EXISTS idx_bot_team_cards_column_archived_rank
          ON bot_team_cards(column_id, archived, rank ASC);

        CREATE INDEX IF NOT EXISTS idx_bot_team_cards_board_archived_updated
          ON bot_team_cards(board_id, archived, updated_at DESC);

        CREATE INDEX IF NOT EXISTS idx_bot_team_cards_team_archived_updated
          ON bot_team_cards(team_id, archived, updated_at DESC);

        CREATE TABLE IF NOT EXISTS bot_team_card_assignees (
          team_id        TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
          card_id        TEXT NOT NULL REFERENCES bot_team_cards(id) ON DELETE CASCADE,
          bot_id         TEXT NOT NULL,
          name_at_assign TEXT NOT NULL,
          assigned_at    INTEGER NOT NULL,
          PRIMARY KEY (card_id, bot_id)
        );

        CREATE INDEX IF NOT EXISTS idx_bot_team_card_assignees_team_bot
          ON bot_team_card_assignees(team_id, bot_id);

        CREATE TABLE IF NOT EXISTS bot_team_card_comments (
          id                   TEXT PRIMARY KEY,
          team_id              TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
          board_id             TEXT NOT NULL REFERENCES bot_team_boards(id) ON DELETE CASCADE,
          card_id              TEXT NOT NULL REFERENCES bot_team_cards(id) ON DELETE CASCADE,
          author_kind          TEXT NOT NULL CHECK (author_kind IN ('bot', 'user')),
          author_bot_id        TEXT,
          author_name_at_event TEXT NOT NULL,
          body                 TEXT NOT NULL,
          created_at           INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_bot_team_card_comments_card_created
          ON bot_team_card_comments(card_id, created_at ASC, id ASC);

        CREATE INDEX IF NOT EXISTS idx_bot_team_card_comments_team
          ON bot_team_card_comments(team_id, card_id);
      `)
    },
  },
  {
    version: 39,
    description: 'Add nullable redacted HTTP wire diagnostics to bot AI exchanges',
    up({ db }) {
      if (!hasColumn(db, 'bot_ai_exchanges', 'http_headers_json')) {
        db.exec('ALTER TABLE bot_ai_exchanges ADD COLUMN http_headers_json TEXT;')
      }
    },
  },
  {
    version: 40,
    description:
      'Add board-defined Team Cards labels (bot_team_board_labels, bot_team_card_labels), migrate legacy card labels with replay events, and drop bot_team_cards.labels_json',
    destructive: true,
    up({ db }) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS bot_team_board_labels (
          id          TEXT PRIMARY KEY,
          team_id     TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
          board_id    TEXT NOT NULL REFERENCES bot_team_boards(id) ON DELETE CASCADE,
          name        TEXT NOT NULL,
          color       TEXT NOT NULL,
          version     INTEGER NOT NULL DEFAULT 1,
          created_at  INTEGER NOT NULL,
          updated_at  INTEGER NOT NULL
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_bot_team_board_labels_board_name_ci
          ON bot_team_board_labels(board_id, LOWER(name));

        CREATE INDEX IF NOT EXISTS idx_bot_team_board_labels_board_created
          ON bot_team_board_labels(board_id, created_at ASC, id ASC);

        CREATE INDEX IF NOT EXISTS idx_bot_team_board_labels_team_board
          ON bot_team_board_labels(team_id, board_id);

        CREATE TABLE IF NOT EXISTS bot_team_card_labels (
          team_id   TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
          board_id  TEXT NOT NULL REFERENCES bot_team_boards(id) ON DELETE CASCADE,
          card_id   TEXT NOT NULL REFERENCES bot_team_cards(id) ON DELETE CASCADE,
          label_id  TEXT NOT NULL REFERENCES bot_team_board_labels(id) ON DELETE CASCADE,
          PRIMARY KEY (card_id, label_id)
        );

        CREATE INDEX IF NOT EXISTS idx_bot_team_card_labels_label
          ON bot_team_card_labels(label_id, card_id);

        CREATE INDEX IF NOT EXISTS idx_bot_team_card_labels_team_board
          ON bot_team_card_labels(team_id, board_id, card_id);
      `)

      if (hasColumn(db, 'bot_team_cards', 'labels_json')) {
        const migratedAt = Date.now()
        const stmtLatestSeq = db.prepare(
          'SELECT COALESCE(MAX(seq), 0) AS max_seq FROM bot_team_card_events WHERE team_id = ?',
        )
        const stmtInsertEvent = db.prepare(`
          INSERT INTO bot_team_card_events (
            team_id, seq, type, actor_kind, actor_bot_id, actor_name_at_event,
            board_id, column_id, card_id, payload, at
          ) VALUES (?, ?, ?, 'user', NULL, 'System migration', ?, NULL, NULL, ?, ?)
        `)
        const stmtInsertBoardLabel = db.prepare(`
          INSERT INTO bot_team_board_labels (
            id, team_id, board_id, name, color, version, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 1, ?, ?)
        `)
        const stmtInsertCardLabel = db.prepare(`
          INSERT OR IGNORE INTO bot_team_card_labels (team_id, board_id, card_id, label_id)
          VALUES (?, ?, ?, ?)
        `)
        const stmtCardsForBoard = db.prepare(
          'SELECT id, labels_json FROM bot_team_cards WHERE team_id = ? AND board_id = ? ORDER BY created_at ASC, id ASC',
        )

        const boards = db
          .prepare('SELECT id, team_id FROM bot_team_boards ORDER BY created_at ASC, id ASC')
          .all()

        const nextSeqByTeam = new Map<string, number>()
        const allocateSeq = (teamId: string): number => {
          let cur = nextSeqByTeam.get(teamId)
          if (cur === undefined) {
            cur = Number(stmtLatestSeq.get(teamId)?.max_seq ?? 0)
          }
          const next = cur + 1
          nextSeqByTeam.set(teamId, next)
          return next
        }

        for (const boardRow of boards) {
          const boardId = String(boardRow.id)
          const teamId = String(boardRow.team_id)
          const cards = stmtCardsForBoard.all(teamId, boardId)

          const labelByLowerName = new Map<
            string,
            { id: string; name: string; color: string }
          >()
          const cardLabelIds: Record<string, string[]> = {}

          for (const cardRow of cards) {
            const cardId = String(cardRow.id)
            const rawJson = cardRow.labels_json
            let parsed: unknown = []
            if (typeof rawJson === 'string' && rawJson.trim()) {
              try {
                parsed = JSON.parse(rawJson)
              } catch {
                parsed = []
              }
            }
            if (!Array.isArray(parsed) || parsed.length === 0) continue

            const cardIdsSet = new Set<string>()
            for (const item of parsed) {
              if (typeof item !== 'string') continue
              const normalized = item.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim()
              if (!normalized) continue
              const lowerKey = normalized.toLowerCase()
              let labelEntry = labelByLowerName.get(lowerKey)
              if (!labelEntry) {
                const labelId = `lbl-${randomBytes(6).toString('hex')}`
                const color = getBotCardLabelColorToken(normalized)
                labelEntry = { id: labelId, name: normalized, color }
                labelByLowerName.set(lowerKey, labelEntry)

                stmtInsertBoardLabel.run(
                  labelId,
                  teamId,
                  boardId,
                  normalized,
                  color,
                  migratedAt,
                  migratedAt,
                )
                stmtInsertEvent.run(
                  teamId,
                  allocateSeq(teamId),
                  'label.created',
                  boardId,
                  JSON.stringify({
                    labelId,
                    name: normalized,
                    color,
                    migrated: true,
                  }),
                  migratedAt,
                )
              }
              if (!cardIdsSet.has(labelEntry.id)) {
                cardIdsSet.add(labelEntry.id)
                stmtInsertCardLabel.run(teamId, boardId, cardId, labelEntry.id)
              }
            }

            if (cardIdsSet.size > 0) {
              cardLabelIds[cardId] = [...cardIdsSet].sort(compareBinaryString)
            }
          }

          if (Object.keys(cardLabelIds).length > 0) {
            stmtInsertEvent.run(
              teamId,
              allocateSeq(teamId),
              'board.labels_migrated',
              boardId,
              JSON.stringify({ cardLabelIds }),
              migratedAt,
            )
          }
        }

        db.exec('ALTER TABLE bot_team_cards DROP COLUMN labels_json;')
      }
    },
  },
  {
    version: 41,
    description: 'Add team card watchers projection and extensible card notification outbox tables',
    up({ db }) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS bot_team_card_watchers (
          team_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
          card_id TEXT NOT NULL REFERENCES bot_team_cards(id) ON DELETE CASCADE,
          bot_id TEXT NOT NULL,
          name_at_watch TEXT NOT NULL,
          watched_at INTEGER NOT NULL,
          PRIMARY KEY (card_id, bot_id)
        );
        CREATE INDEX IF NOT EXISTS idx_bot_team_card_watchers_team_card
          ON bot_team_card_watchers(team_id, card_id, watched_at ASC, bot_id ASC);
        CREATE INDEX IF NOT EXISTS idx_bot_team_card_watchers_team_bot
          ON bot_team_card_watchers(team_id, bot_id);

        CREATE TABLE IF NOT EXISTS bot_team_card_notifications (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          team_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
          board_id TEXT NOT NULL,
          card_id TEXT NOT NULL,
          recipient_bot_id TEXT NOT NULL,
          source_key TEXT NOT NULL,
          team_event_seq INTEGER,
          event_type TEXT NOT NULL,
          reasons_json TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          chain_json TEXT,
          lineage_json TEXT,
          status TEXT NOT NULL DEFAULT 'pending',
          status_reason TEXT,
          inbox_message_id TEXT,
          created_at INTEGER NOT NULL,
          delivered_at INTEGER,
          UNIQUE (team_id, recipient_bot_id, source_key)
        );
        CREATE INDEX IF NOT EXISTS idx_bot_team_card_notifications_pending
          ON bot_team_card_notifications(status, recipient_bot_id, created_at ASC, id ASC);
        CREATE INDEX IF NOT EXISTS idx_bot_team_card_notifications_team_recipient
          ON bot_team_card_notifications(team_id, recipient_bot_id, status);
      `)
    },
  },
  {
    version: 42,
    description:
      'Add canonical mentions_json and mention_all columns to bot_team_card_comments for shared team @mentions',
    up({ db }) {
      if (!hasColumn(db, 'bot_team_card_comments', 'mentions_json')) {
        db.exec(
          `ALTER TABLE bot_team_card_comments ADD COLUMN mentions_json TEXT NOT NULL DEFAULT '[]';`,
        )
      }
      if (!hasColumn(db, 'bot_team_card_comments', 'mention_all')) {
        db.exec(
          `ALTER TABLE bot_team_card_comments ADD COLUMN mention_all INTEGER NOT NULL DEFAULT 0;`,
        )
      }
    },
  },
  {
    version: 43,
    description:
      'Add card due date, completion, recurrence, and reminder columns plus durable reminder occurrences and delivery dedupe tables',
    up({ db }) {
      if (!hasColumn(db, 'bot_team_cards', 'due_at')) {
        db.exec('ALTER TABLE bot_team_cards ADD COLUMN due_at INTEGER;')
      }
      if (!hasColumn(db, 'bot_team_cards', 'due_complete')) {
        db.exec('ALTER TABLE bot_team_cards ADD COLUMN due_complete INTEGER NOT NULL DEFAULT 0;')
      }
      if (!hasColumn(db, 'bot_team_cards', 'recurrence_json')) {
        db.exec('ALTER TABLE bot_team_cards ADD COLUMN recurrence_json TEXT;')
      }
      if (!hasColumn(db, 'bot_team_cards', 'due_anchor_at')) {
        db.exec('ALTER TABLE bot_team_cards ADD COLUMN due_anchor_at INTEGER;')
      }
      if (!hasColumn(db, 'bot_team_cards', 'reminders_json')) {
        db.exec(`ALTER TABLE bot_team_cards ADD COLUMN reminders_json TEXT NOT NULL DEFAULT '[]';`)
      }
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_bot_team_cards_due
          ON bot_team_cards(team_id, archived, due_complete, due_at) WHERE due_at IS NOT NULL;

        CREATE TABLE IF NOT EXISTS bot_team_card_reminders (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          team_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
          board_id TEXT NOT NULL REFERENCES bot_team_boards(id) ON DELETE CASCADE,
          card_id TEXT NOT NULL REFERENCES bot_team_cards(id) ON DELETE CASCADE,
          occurrence_due_at INTEGER NOT NULL,
          offset_minutes INTEGER NOT NULL,
          fire_at INTEGER NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          missed INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          fired_at INTEGER,
          UNIQUE (card_id, occurrence_due_at, offset_minutes)
        );
        CREATE INDEX IF NOT EXISTS idx_bot_team_card_reminders_pending_fire
          ON bot_team_card_reminders(status, fire_at ASC, id ASC);
        CREATE INDEX IF NOT EXISTS idx_bot_team_card_reminders_card
          ON bot_team_card_reminders(team_id, card_id, status);

        CREATE TABLE IF NOT EXISTS bot_team_card_reminder_deliveries (
          team_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
          card_id TEXT NOT NULL REFERENCES bot_team_cards(id) ON DELETE CASCADE,
          occurrence_due_at INTEGER NOT NULL,
          offset_minutes INTEGER NOT NULL,
          recipient_kind TEXT NOT NULL CHECK (recipient_kind IN ('bot', 'user')),
          recipient_id TEXT NOT NULL,
          missed INTEGER NOT NULL DEFAULT 0,
          delivered_at INTEGER NOT NULL,
          PRIMARY KEY (card_id, occurrence_due_at, offset_minutes, recipient_kind, recipient_id)
        );
        CREATE INDEX IF NOT EXISTS idx_bot_team_card_reminder_deliveries_team_card
          ON bot_team_card_reminder_deliveries(team_id, card_id);
      `)
    },
  },
  {
    version: 44,
    description: 'Add disabled column on bots for owner-controlled enabled/disabled state',
    up({ db }) {
      if (!hasColumn(db, 'bots', 'disabled')) {
        db.exec('ALTER TABLE bots ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0;')
      }
    },
  },
]

/** Verify external-content FTS5 indexes are internally consistent. */
export function verifyBotsFtsIntegrity(db: SqliteDatabase): void {
  db.exec("INSERT INTO bot_messages_fts(bot_messages_fts) VALUES('integrity-check');")
  const hasKnowledgeFts = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bot_knowledge_fts'")
    .get()
  if (hasKnowledgeFts) {
    db.exec("INSERT INTO bot_knowledge_fts(bot_knowledge_fts) VALUES('integrity-check');")
  } else {
    const hasRulesFts = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bot_rules_fts'")
      .get()
    if (hasRulesFts) {
      db.exec("INSERT INTO bot_rules_fts(bot_rules_fts) VALUES('integrity-check');")
    } else {
      const hasMemoryFts = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bot_memory_fts'")
        .get()
      if (hasMemoryFts) {
        db.exec("INSERT INTO bot_memory_fts(bot_memory_fts) VALUES('integrity-check');")
      }
    }
  }
  const hasAttachmentsFts = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bot_attachments_fts'")
    .get()
  if (hasAttachmentsFts) {
    db.exec("INSERT INTO bot_attachments_fts(bot_attachments_fts) VALUES('integrity-check');")
  }
  const hasProfileSkillsFts = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'profile_skills_fts'")
    .get()
  if (hasProfileSkillsFts) {
    db.exec("INSERT INTO profile_skills_fts(profile_skills_fts) VALUES('integrity-check');")
  }
  const hasProfileAttsFts = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'profile_skill_attachments_fts'")
    .get()
  if (hasProfileAttsFts) {
    db.exec("INSERT INTO profile_skill_attachments_fts(profile_skill_attachments_fts) VALUES('integrity-check');")
  }
  const hasExternalSkillsFts = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'profile_external_skills_fts'")
    .get()
  if (hasExternalSkillsFts) {
    db.exec("INSERT INTO profile_external_skills_fts(profile_external_skills_fts) VALUES('integrity-check');")
  }
  const hasTeamEventsFts = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bot_team_events_fts'")
    .get()
  if (hasTeamEventsFts) {
    db.exec("INSERT INTO bot_team_events_fts(bot_team_events_fts) VALUES('integrity-check');")
  }
}

export interface OpenBotsDbOptions {
  /** Optional hook invoked after each applied migration commits. */
  afterMigrate?: MigratorOptions['afterMigrate']
  /** Optional pre-migration backup options (defaults to `'destructive-only'`). */
  backup?: MigratorOptions['backup']
  /** Optional log sink for migration and snapshot messages. */
  log?: MigratorOptions['log']
  /** Optional injectable clock (epoch ms) for deterministic tests. */
  now?: MigratorOptions['now']
}

/** Wrap an already configured and migrated `SqliteDatabase` into a `BotsDb` handle. */
export function createBotsDbHandle(db: SqliteDatabase, filePath: string): BotsDb {
  const metrics = createBotMetricsStore(db)
  const skillLibrary = createSkillLibraryDb(db)
  const botTemplates = createBotTemplatesDb(db)
  const teamCards = createBotTeamCardsDb(db)

  const stmtListBots = db.prepare(
    'SELECT * FROM bots ORDER BY COALESCE(last_message_at, created_at) DESC, updated_at DESC, created_at DESC',
  )
  const stmtListChildBots = db.prepare(
    'SELECT * FROM bots WHERE parent_bot_id = ? ORDER BY COALESCE(last_message_at, created_at) DESC, updated_at DESC, created_at DESC',
  )
  const stmtTeamLatestSeq = db.prepare(
    'SELECT COALESCE(MAX(seq), 0) AS max_seq FROM bot_team_events WHERE team_id = ?',
  )
  const stmtInsertTeamEvent = db.prepare(`
    INSERT INTO bot_team_events (team_id, seq, type, actor_bot_id, payload, at, search_text)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `)
  const stmtGetTeamEvent = db.prepare(`
    SELECT team_id, seq, type, actor_bot_id, payload, at
    FROM bot_team_events
    WHERE team_id = ? AND seq = ?
  `)
  const stmtDeleteTeamEventsForTeam = db.prepare('DELETE FROM bot_team_events WHERE team_id = ?')
  const stmtDeleteTeamEventBySeq = db.prepare('DELETE FROM bot_team_events WHERE team_id = ? AND seq = ?')
  const stmtListTeamMessagesAfterByActor = db.prepare(`
    SELECT team_id, seq, type, actor_bot_id, payload, at
    FROM bot_team_events
    WHERE team_id = ? AND seq > ? AND type = 'message.posted' AND actor_bot_id = ?
    ORDER BY seq ASC
  `)
  const stmtListRespondTeamToolMessages = db.prepare(`
    SELECT id, payload, at
    FROM bot_messages
    WHERE bot_id = ? AND tool_name IN ('respond_to_team_message', 'respond_to_channel_message') AND id > ?
    ORDER BY id ASC
  `)
  const stmtNextUserMessageIdAfter = db.prepare(`
    SELECT id
    FROM bot_messages
    WHERE bot_id = ? AND kind = 'user' AND id > ?
    ORDER BY id ASC
    LIMIT 1
  `)
  const stmtListTeamEventsAfter = db.prepare(`
    SELECT team_id, seq, type, actor_bot_id, payload, at
    FROM bot_team_events
    WHERE team_id = ? AND seq > ?
    ORDER BY seq ASC
    LIMIT ?
  `)
  const stmtListTeamEventsLatest = db.prepare(`
    SELECT team_id, seq, type, actor_bot_id, payload, at
    FROM bot_team_events
    WHERE team_id = ?
    ORDER BY seq DESC
    LIMIT ?
  `)
  const stmtListTeamEventsBefore = db.prepare(`
    SELECT team_id, seq, type, actor_bot_id, payload, at
    FROM bot_team_events
    WHERE team_id = ? AND seq < ?
    ORDER BY seq DESC
    LIMIT ?
  `)
  const stmtListTeamEventsAllDesc = db.prepare(`
    SELECT team_id, seq, type, actor_bot_id, payload, at
    FROM bot_team_events
    WHERE team_id = ?
    ORDER BY seq DESC
  `)
  const stmtListTeamEventsBeforeAllDesc = db.prepare(`
    SELECT team_id, seq, type, actor_bot_id, payload, at
    FROM bot_team_events
    WHERE team_id = ? AND seq < ?
    ORDER BY seq DESC
  `)
  const stmtCountTeamEvents = db.prepare('SELECT COUNT(*) AS count FROM bot_team_events WHERE team_id = ?')
  const stmtListTeamLeftEvents = db.prepare(`
    SELECT team_id, seq, type, actor_bot_id, payload, at
    FROM bot_team_events
    WHERE team_id = ? AND type = 'bot.left'
    ORDER BY seq DESC
  `)
  const stmtGetTeamCursor = db.prepare(
    'SELECT team_id, bot_id, last_seen_seq, updated_at FROM bot_team_cursors WHERE team_id = ? AND bot_id = ?',
  )
  const stmtListTeamCursors = db.prepare(
    'SELECT team_id, bot_id, last_seen_seq, updated_at FROM bot_team_cursors WHERE team_id = ?',
  )
  const stmtUpsertTeamCursorMonotonic = db.prepare(`
    INSERT INTO bot_team_cursors (team_id, bot_id, last_seen_seq, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(team_id, bot_id) DO UPDATE SET
      last_seen_seq = MAX(bot_team_cursors.last_seen_seq, excluded.last_seen_seq),
      updated_at = excluded.updated_at
  `)
  const stmtListTeamLatestEvents = db.prepare(`
    SELECT e.team_id, e.seq, e.type, e.payload, e.at
    FROM bot_team_events e
    JOIN (
      SELECT team_id, MAX(seq) AS max_seq
      FROM bot_team_events
      GROUP BY team_id
    ) latest ON latest.team_id = e.team_id AND latest.max_seq = e.seq
  `)

  function rowToTeamEvent(row: Record<string, unknown>): BotTeamEvent {
    const rawType = String(row.type ?? '')
    const type: BotTeamEventType = isValidBotTeamEventType(rawType) ? rawType : 'team.created'
    let payload: unknown = {}
    try {
      payload = JSON.parse(String(row.payload ?? '{}'))
    } catch {
      payload = {}
    }
    return {
      teamId: String(row.team_id),
      seq: Number(row.seq),
      type,
      actorBotId: String(row.actor_bot_id),
      payload,
      at: Number(row.at),
    } as BotTeamEvent
  }

  function rowToTeamCursor(row: Record<string, unknown>): BotTeamCursor {
    return {
      teamId: String(row.team_id),
      botId: String(row.bot_id),
      lastSeenSeq: Number(row.last_seen_seq ?? 0),
      updatedAt: Number(row.updated_at ?? 0),
    }
  }

  function appendTeamEventInTx<T extends BotTeamEventType>(input: {
    teamId: string
    type: T
    actorBotId: string
    payload: BotTeamPayloadMap[T]
    at: number
  }): Extract<BotTeamEvent, { type: T }> {
    const row = stmtTeamLatestSeq.get(input.teamId)
    const nextSeq = Number(row?.max_seq ?? 0) + 1
    const event = {
      teamId: input.teamId,
      seq: nextSeq,
      type: input.type,
      actorBotId: input.actorBotId,
      payload: input.payload,
      at: input.at,
    } as Extract<BotTeamEvent, { type: T }>
    const searchText = extractTeamEventSearchText(event)
    stmtInsertTeamEvent.run(
      input.teamId,
      nextSeq,
      input.type,
      input.actorBotId,
      JSON.stringify(input.payload),
      input.at,
      searchText,
    )
    return event
  }
  const stmtGetBot = db.prepare('SELECT * FROM bots WHERE id = ?')
  const stmtInsertBot = db.prepare(`
    INSERT INTO bots (
      id, name, parent_bot_id, group_id, created_at, updated_at, about, instructions,
      template_id, template_name, template_revision, template_instantiated_at, template_snapshot_digest,
      backend, cli_harness_id, cli_model, cli_reasoning_effort, cli_session_id, cli_launch_config,
      model, reasoning_effort,
      settings, mcp_servers, pi_session_file, greeted, last_message, last_message_at, idle_compaction_anchor_at, unread, pinned,
      avatar_kind, avatar_color, avatar_emoji, avatar_image_version
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const stmtUpdateBot = db.prepare(`
    UPDATE bots SET
      name = ?,
      updated_at = ?,
      about = ?,
      instructions = ?,
      cli_model = ?,
      cli_reasoning_effort = ?,
      cli_session_id = ?,
      cli_launch_config = ?,
      model = ?,
      reasoning_effort = ?,
      settings = ?,
      mcp_servers = ?,
      pi_session_file = ?,
      greeted = ?,
      last_message = ?,
      last_message_at = ?,
      idle_compaction_anchor_at = ?,
      unread = ?,
      avatar_kind = ?,
      avatar_color = ?,
      avatar_emoji = ?,
      avatar_image_version = ?
    WHERE id = ?
  `)
  const stmtInsertBootstrapLibraryInclusion = db.prepare(`
    INSERT INTO bot_skill_inclusions (bot_id, skill_source, skill_ref_id, mode, included_at, updated_at, last_used_at)
    VALUES (?, 'library', ?, 'include', ?, ?, NULL)
    ON CONFLICT(bot_id, skill_source, skill_ref_id) DO UPDATE SET
      mode = 'include',
      included_at = excluded.included_at,
      updated_at = excluded.updated_at
  `)
  const stmtInsertBootstrapRoutine = db.prepare(`
    INSERT INTO bot_routines (
      id, bot_id, name, instructions, schedule_kind, run_at, cron_expression,
      enabled, next_run_at, completed_at, failed_at,
      last_run_at, last_run_status, last_run_error, last_run_summary,
      schedule_revision, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 'cron', NULL, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, 1, ?, ?)
  `)
  const stmtSetIdleCompactionAnchor = db.prepare('UPDATE bots SET idle_compaction_anchor_at = ? WHERE id = ?')
  const stmtSetBotPinned = db.prepare('UPDATE bots SET pinned = ? WHERE id = ?')
  const stmtSetBotAdminAccess = db.prepare('UPDATE bots SET admin_access = ? WHERE id = ?')
  const stmtSetBotDisabled = db.prepare('UPDATE bots SET disabled = ? WHERE id = ?')
  const stmtSetBotGroup = db.prepare('UPDATE bots SET group_id = ? WHERE id = ?')
  const stmtSetBotGroupAndUnpin = db.prepare('UPDATE bots SET group_id = ?, pinned = 0 WHERE id = ?')
  const stmtListBotIdsInGroup = db.prepare('SELECT id FROM bots WHERE group_id = ?')
  const stmtListGroups = db.prepare(
    'SELECT id, name, position, collapsed, created_at, updated_at FROM bot_groups ORDER BY position ASC, created_at ASC, id ASC',
  )
  const stmtGetGroup = db.prepare(
    'SELECT id, name, position, collapsed, created_at, updated_at FROM bot_groups WHERE id = ?',
  )
  const stmtFindGroupByNameNocase = db.prepare(
    'SELECT id, name FROM bot_groups WHERE name = ? COLLATE NOCASE LIMIT 1',
  )
  const stmtNextGroupPosition = db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS next_pos FROM bot_groups')
  const stmtInsertGroup = db.prepare(`
    INSERT INTO bot_groups (id, name, position, collapsed, created_at, updated_at)
    VALUES (?, ?, ?, 0, ?, ?)
  `)

  const stmtInsertRoutine = db.prepare(`
    INSERT INTO bot_routines (
      id, bot_id, name, instructions, schedule_kind, run_at, cron_expression,
      enabled, next_run_at, completed_at, failed_at,
      last_run_at, last_run_status, last_run_error, last_run_summary,
      schedule_revision, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, 0, ?, ?)
  `)
  const stmtGetRoutine = db.prepare('SELECT * FROM bot_routines WHERE id = ?')
  const stmtGetRoutineForBot = db.prepare('SELECT * FROM bot_routines WHERE bot_id = ? AND id = ?')
  const stmtListRoutinesForBot = db.prepare(
    'SELECT * FROM bot_routines WHERE bot_id = ? ORDER BY enabled DESC, COALESCE(next_run_at, 9223372036854775807) ASC, updated_at DESC',
  )
  const stmtListAllRoutines = db.prepare('SELECT * FROM bot_routines ORDER BY updated_at DESC')
  const stmtListEnabledRoutines = db.prepare(
    "SELECT * FROM bot_routines WHERE enabled = 1 AND completed_at IS NULL AND failed_at IS NULL AND schedule_kind != 'manual' ORDER BY COALESCE(next_run_at, 9223372036854775807) ASC",
  )
  const stmtCountRoutinesForBot = db.prepare('SELECT COUNT(*) AS count FROM bot_routines WHERE bot_id = ?')
  const stmtUpdateRoutine = db.prepare(`
    UPDATE bot_routines SET
      name = ?,
      instructions = ?,
      schedule_kind = ?,
      run_at = ?,
      cron_expression = ?,
      enabled = ?,
      next_run_at = ?,
      completed_at = ?,
      failed_at = ?,
      last_run_at = ?,
      last_run_status = ?,
      last_run_error = ?,
      last_run_summary = ?,
      schedule_revision = ?,
      updated_at = ?
    WHERE id = ?
  `)
  const stmtDeleteRoutine = db.prepare('DELETE FROM bot_routines WHERE id = ?')

  const stmtInsertRoutineRun = db.prepare(`
    INSERT INTO bot_routine_runs (
      id, routine_id, scheduled_for, attempt, max_attempts, status, trigger_kind,
      retryable, summary, error, started_at, finished_at, trace_id, lineage_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const stmtGetRoutineRun = db.prepare('SELECT * FROM bot_routine_runs WHERE id = ?')
  const stmtGetRoutineRunByOccurrence = db.prepare(
    'SELECT * FROM bot_routine_runs WHERE routine_id = ? AND scheduled_for = ? AND attempt = ? LIMIT 1',
  )
  const stmtListRunningRoutineRuns = db.prepare(
    "SELECT * FROM bot_routine_runs WHERE status = 'running' ORDER BY started_at ASC",
  )
  const stmtListRoutineRuns = db.prepare(
    'SELECT * FROM bot_routine_runs WHERE routine_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?',
  )
  const stmtGetActiveRoutineRun = db.prepare(
    "SELECT * FROM bot_routine_runs WHERE routine_id = ? AND status = 'running' ORDER BY started_at DESC LIMIT 1",
  )
  const stmtUpdateRoutineRun = db.prepare(`
    UPDATE bot_routine_runs SET
      status = ?,
      retryable = ?,
      summary = ?,
      error = ?,
      finished_at = ?
    WHERE id = ?
  `)
  const stmtPruneRoutineRunsByAge = db.prepare(
    "DELETE FROM bot_routine_runs WHERE routine_id = ? AND status != 'running' AND COALESCE(finished_at, started_at) < ?",
  )
  const stmtPruneRoutineRunsByCount = db.prepare(`
    DELETE FROM bot_routine_runs
    WHERE routine_id = ?
      AND status != 'running'
      AND id NOT IN (
        SELECT id FROM bot_routine_runs
        WHERE routine_id = ? AND status != 'running'
        ORDER BY started_at DESC, rowid DESC
        LIMIT ?
      )
  `)
  const stmtRenameGroup = db.prepare('UPDATE bot_groups SET name = ?, updated_at = ? WHERE id = ?')
  const stmtSetGroupCollapsed = db.prepare('UPDATE bot_groups SET collapsed = ?, updated_at = ? WHERE id = ?')
  const stmtUpdateGroupPosition = db.prepare('UPDATE bot_groups SET position = ?, updated_at = ? WHERE id = ?')
  const stmtDeleteGroup = db.prepare('DELETE FROM bot_groups WHERE id = ?')
  const stmtGetUiState = db.prepare('SELECT value FROM bot_ui_state WHERE key = ?')
  const stmtSetUiState = db.prepare(`
    INSERT INTO bot_ui_state (key, value, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `)
  const stmtDeleteBot = db.prepare('DELETE FROM bots WHERE id = ?')
  const stmtIncrementUnread = db.prepare('UPDATE bots SET unread = unread + 1, updated_at = ? WHERE id = ?')
  const stmtClearUnread = db.prepare('UPDATE bots SET unread = 0 WHERE id = ? AND unread > 0')

  const stmtInsertMessage = db.prepare(
    'INSERT INTO bot_messages (bot_id, role, kind, tool_name, payload, search_text, at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )
  const stmtInsertMessageWithId = db.prepare(
    'INSERT INTO bot_messages (id, bot_id, role, kind, tool_name, payload, search_text, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  )
  const stmtGetMessageSeq = db.prepare(`SELECT seq FROM sqlite_sequence WHERE name = 'bot_messages'`)
  const stmtMaxMessageId = db.prepare('SELECT COALESCE(MAX(id), 0) AS max_id FROM bot_messages')
  const stmtUpdateMessageSeq = db.prepare(`UPDATE sqlite_sequence SET seq = ? WHERE name = 'bot_messages'`)
  const stmtInsertMessageSeq = db.prepare(`INSERT INTO sqlite_sequence (name, seq) VALUES ('bot_messages', ?)`)
  const stmtGetMessageSearchText = db.prepare('SELECT search_text FROM bot_messages WHERE id = ?')
  const stmtUpdateMessage = db.prepare(
    'UPDATE bot_messages SET role = ?, kind = ?, tool_name = ?, payload = ?, search_text = ?, at = ? WHERE id = ?',
  )
  const stmtListMessages = db.prepare(
    'SELECT id, bot_id, role, kind, tool_name, payload, search_text, at FROM bot_messages WHERE bot_id = ? ORDER BY id ASC',
  )
  const stmtListLatestMessages = db.prepare(
    'SELECT id, bot_id, role, kind, tool_name, payload, search_text, at FROM bot_messages WHERE bot_id = ? ORDER BY id DESC LIMIT ?',
  )
  const stmtListOlderMessages = db.prepare(
    'SELECT id, bot_id, role, kind, tool_name, payload, search_text, at FROM bot_messages WHERE bot_id = ? AND id < ? ORDER BY id DESC LIMIT ?',
  )
  const stmtListMessagesAtOrBefore = db.prepare(
    'SELECT id, bot_id, role, kind, tool_name, payload, search_text, at FROM bot_messages WHERE bot_id = ? AND id <= ? ORDER BY id DESC LIMIT ?',
  )
  const stmtListMessagesAfter = db.prepare(
    'SELECT id, bot_id, role, kind, tool_name, payload, search_text, at FROM bot_messages WHERE bot_id = ? AND id > ? ORDER BY id ASC LIMIT ?',
  )
  const stmtHasOlderMessage = db.prepare('SELECT 1 FROM bot_messages WHERE bot_id = ? AND id < ? LIMIT 1')
  const stmtHasNewerMessage = db.prepare('SELECT 1 FROM bot_messages WHERE bot_id = ? AND id > ? LIMIT 1')
  const stmtLatestMessageId = db.prepare('SELECT id FROM bot_messages WHERE bot_id = ? ORDER BY id DESC LIMIT 1')
  const stmtListNoticeMessagesDesc = db.prepare(
    `SELECT id, payload FROM bot_messages WHERE bot_id = ? AND kind = 'notice' ORDER BY id DESC`,
  )
  const stmtHasConversationalMessageAfter = db.prepare(
    `SELECT 1 FROM bot_messages WHERE bot_id = ? AND id > ? AND kind IN ('text', 'tool', 'thinking') AND (kind != 'text' OR COALESCE(json_extract(payload, '$.kind'), '') NOT IN ('outgoing_bot_message', 'outgoing_cli_agent_message')) LIMIT 1`,
  )
  const stmtHasAnyConversationalMessage = db.prepare(
    `SELECT 1 FROM bot_messages WHERE bot_id = ? AND kind IN ('text', 'tool', 'thinking') AND (kind != 'text' OR COALESCE(json_extract(payload, '$.kind'), '') NOT IN ('outgoing_bot_message', 'outgoing_cli_agent_message')) LIMIT 1`,
  )
  const stmtListConversationalMessagesAfter = db.prepare(
    `SELECT id, bot_id, role, kind, tool_name, payload, search_text, at FROM bot_messages WHERE bot_id = ? AND id > ? AND kind IN ('text', 'tool', 'thinking') ORDER BY id ASC`,
  )
  const stmtCountAttachmentsForBot = db.prepare('SELECT COUNT(*) AS count FROM bot_attachments WHERE bot_id = ?')
  const stmtCountKnowledgeForBot = db.prepare('SELECT COUNT(*) AS count FROM bot_knowledge WHERE bot_id = ?')
  const stmtCountPinsForBot = db.prepare('SELECT COUNT(*) AS count FROM bot_message_pins WHERE bot_id = ?')
  const stmtHasActiveRoutineRunForBot = db.prepare(`
    SELECT 1
    FROM bot_routine_runs rr
    JOIN bot_routines r ON r.id = rr.routine_id
    WHERE r.bot_id = ? AND rr.status = 'running'
    LIMIT 1
  `)
  const stmtListPathAttachmentCandidates = db.prepare(
    `SELECT id, payload, at FROM bot_messages WHERE bot_id = ? AND kind = 'text' AND payload LIKE '%"attachments"%' ORDER BY id DESC`,
  )
  const stmtFindMessageByInboxId = db.prepare(
    "SELECT id FROM bot_messages WHERE bot_id = ? AND json_extract(payload, '$.inboxMessageId') = ? LIMIT 1",
  )
  const stmtListMessagesForDelete = db.prepare('SELECT id, search_text FROM bot_messages WHERE bot_id = ?')
  const stmtDeleteMessagesForBot = db.prepare('DELETE FROM bot_messages WHERE bot_id = ?')
  const stmtDeletePinsForBot = db.prepare('DELETE FROM bot_message_pins WHERE bot_id = ?')
  const stmtDeleteMessageAttachmentsForBot = db.prepare('DELETE FROM bot_message_attachments WHERE bot_id = ?')
  const stmtClearKnowledgeSourceMessagesForBot = db.prepare(
    'UPDATE bot_knowledge SET source_message_id = NULL WHERE bot_id = ? AND source_message_id IS NOT NULL',
  )
  const stmtListMessageOwnedAttachmentsForClear = db.prepare(`
    SELECT *
    FROM bot_attachments a
    WHERE a.bot_id = ?
      AND a.knowledge_id IS NULL
      AND (
        a.message_id IS NOT NULL
        OR EXISTS (
          SELECT 1
          FROM bot_message_attachments ma
          WHERE ma.bot_id = a.bot_id AND ma.attachment_id = a.id
        )
      )
  `)
  const stmtResetBotConversationState = db.prepare(`
    UPDATE bots SET
      last_message = NULL,
      last_message_at = NULL,
      unread = 0,
      idle_compaction_anchor_at = NULL,
      pi_session_file = NULL,
      cli_session_id = NULL,
      cli_launch_config = NULL,
      greeted = 0,
      updated_at = ?
    WHERE id = ?
  `)
  const stmtGetMessageForBot = db.prepare(
    'SELECT id, bot_id, role, kind, tool_name, payload, search_text, at FROM bot_messages WHERE id = ? AND bot_id = ?',
  )
  const stmtListFollowingMessages = db.prepare(
    'SELECT id, kind, payload, at FROM bot_messages WHERE bot_id = ? AND id > ? ORDER BY id ASC LIMIT 32',
  )

  function normalizeLegacyNoticeItem(botId: string, rowId: number, item: AgentTranscriptItem): AgentTranscriptItem {
    if (item.kind !== 'notice' || !isCompactionStartNotice(item)) return item
    const followingRows = stmtListFollowingMessages.all(botId, rowId)
    const sequence: AgentTranscriptItem[] = [item]
    for (const nextRow of followingRows) {
      if (nextRow.kind !== 'notice') break
      const parsed = parsePersistedItem({
        id: Number(nextRow.id),
        payload: String(nextRow.payload ?? ''),
        at: Number(nextRow.at),
      })
      if (!parsed) break
      sequence.push(parsed)
      if (parsed.kind !== 'notice' || isCompactionStartNotice(parsed) || isTerminalCompactionNotice(parsed)) break
    }
    if (hasMatchingTerminalCompactionNotice(sequence, 0)) return item
    return { ...item, tone: 'info', text: COMPACTION_INTERRUPTED_NOTICE_TEXT }
  }
  const stmtInsertMessagePin = db.prepare(`
    INSERT INTO bot_message_pins (bot_id, message_id, pinned_at, pinned_by_kind, pinned_by_bot_id, pinned_by_name)
    VALUES (?, ?, ?, ?, ?, ?)
  `)
  const stmtDeleteMessagePin = db.prepare('DELETE FROM bot_message_pins WHERE bot_id = ? AND message_id = ?')
  const stmtGetMessagePin = db.prepare(`
    SELECT
      p.bot_id,
      p.message_id,
      p.pinned_at,
      p.pinned_by_kind,
      p.pinned_by_bot_id,
      p.pinned_by_name,
      pb.name AS resolved_pinner_name,
      m.role,
      m.kind,
      m.at,
      m.search_text,
      m.payload
    FROM bot_message_pins p
    JOIN bot_messages m ON m.id = p.message_id AND m.bot_id = p.bot_id
    LEFT JOIN bots pb ON pb.id = p.pinned_by_bot_id
    WHERE p.bot_id = ? AND p.message_id = ?
  `)
  const stmtListMessagePins = db.prepare(`
    SELECT
      p.bot_id,
      p.message_id,
      p.pinned_at,
      p.pinned_by_kind,
      p.pinned_by_bot_id,
      p.pinned_by_name,
      pb.name AS resolved_pinner_name,
      m.role,
      m.kind,
      m.at,
      m.search_text,
      m.payload
    FROM bot_message_pins p
    JOIN bot_messages m ON m.id = p.message_id AND m.bot_id = p.bot_id
    LEFT JOIN bots pb ON pb.id = p.pinned_by_bot_id
    WHERE p.bot_id = ?
    ORDER BY p.pinned_at DESC, p.message_id DESC
  `)
  const stmtListMessagePinsLimit = db.prepare(`
    SELECT
      p.bot_id,
      p.message_id,
      p.pinned_at,
      p.pinned_by_kind,
      p.pinned_by_bot_id,
      p.pinned_by_name,
      pb.name AS resolved_pinner_name,
      m.role,
      m.kind,
      m.at,
      m.search_text,
      m.payload
    FROM bot_message_pins p
    JOIN bot_messages m ON m.id = p.message_id AND m.bot_id = p.bot_id
    LEFT JOIN bots pb ON pb.id = p.pinned_by_bot_id
    WHERE p.bot_id = ?
    ORDER BY p.pinned_at DESC, p.message_id DESC
    LIMIT ?
  `)
  const stmtFtsInsertMessage = db.prepare('INSERT INTO bot_messages_fts(rowid, search_text) VALUES (?, ?)')
  const stmtFtsDeleteMessage = db.prepare(
    "INSERT INTO bot_messages_fts(bot_messages_fts, rowid, search_text) VALUES ('delete', ?, ?)",
  )

  const stmtListKnowledgeAll = db.prepare(
    'SELECT id, bot_id, kind, name, description, content, source_message_id, created_at, updated_at, last_used_at FROM bot_knowledge WHERE bot_id = ? ORDER BY COALESCE(last_used_at, updated_at) DESC, updated_at DESC, id DESC',
  )
  const stmtListKnowledgeByKind = db.prepare(
    'SELECT id, bot_id, kind, name, description, content, source_message_id, created_at, updated_at, last_used_at FROM bot_knowledge WHERE bot_id = ? AND kind = ? ORDER BY COALESCE(last_used_at, updated_at) DESC, updated_at DESC, id DESC',
  )
  const stmtListRecentKnowledgeAll = db.prepare(
    'SELECT id, bot_id, kind, name, description, content, source_message_id, created_at, updated_at, last_used_at FROM bot_knowledge WHERE bot_id = ? ORDER BY COALESCE(last_used_at, updated_at) DESC, updated_at DESC, id DESC LIMIT ?',
  )
  const stmtListRecentKnowledgeByKind = db.prepare(
    'SELECT id, bot_id, kind, name, description, content, source_message_id, created_at, updated_at, last_used_at FROM bot_knowledge WHERE bot_id = ? AND kind = ? ORDER BY COALESCE(last_used_at, updated_at) DESC, updated_at DESC, id DESC LIMIT ?',
  )
  const stmtListKnowledgeForAgentsMd = db.prepare(
    "SELECT id, bot_id, kind, name, description, content, source_message_id, created_at, updated_at, last_used_at FROM bot_knowledge WHERE bot_id = ? AND kind = 'rule' ORDER BY updated_at DESC, id DESC",
  )
  const stmtListSkillsForAgentsMd = db.prepare(
    "SELECT id, bot_id, kind, name, description, content, source_message_id, created_at, updated_at, last_used_at FROM bot_knowledge WHERE bot_id = ? AND kind = 'skill' ORDER BY updated_at DESC, id DESC",
  )
  const stmtUpsertLoadedSkill = db.prepare(`
    INSERT INTO bot_loaded_skills (
      bot_id, source, skill_ref, skill_name_at_load, loaded_hash, loaded_at, notified_hash
    ) VALUES (?, ?, ?, ?, ?, ?, NULL)
    ON CONFLICT(bot_id, source, skill_ref) DO UPDATE SET
      skill_name_at_load = excluded.skill_name_at_load,
      loaded_hash = excluded.loaded_hash,
      loaded_at = excluded.loaded_at,
      notified_hash = NULL
  `)
  const stmtUpdateLoadedSkillIfPresent = db.prepare(`
    UPDATE bot_loaded_skills
    SET skill_name_at_load = ?, loaded_hash = ?, loaded_at = ?, notified_hash = NULL
    WHERE bot_id = ? AND source = ? AND skill_ref = ?
  `)
  const stmtGetLoadedSkill = db.prepare(`
    SELECT bot_id, source, skill_ref, skill_name_at_load, loaded_hash, loaded_at, notified_hash
    FROM bot_loaded_skills
    WHERE bot_id = ? AND source = ? AND skill_ref = ?
  `)
  const stmtListLoadedSkillsForBot = db.prepare(`
    SELECT bot_id, source, skill_ref, skill_name_at_load, loaded_hash, loaded_at, notified_hash
    FROM bot_loaded_skills
    WHERE bot_id = ?
    ORDER BY loaded_at DESC, source ASC, skill_ref ASC
  `)
  const stmtMarkLoadedSkillNotified = db.prepare(`
    UPDATE bot_loaded_skills
    SET notified_hash = ?
    WHERE bot_id = ? AND source = ? AND skill_ref = ?
  `)
  const stmtMarkLoadedSkillNotifiedIfLoadedHash = db.prepare(`
    UPDATE bot_loaded_skills
    SET notified_hash = ?
    WHERE bot_id = ? AND source = ? AND skill_ref = ? AND loaded_hash = ?
  `)
  const stmtDeleteLoadedSkill = db.prepare(`
    DELETE FROM bot_loaded_skills
    WHERE bot_id = ? AND source = ? AND skill_ref = ?
  `)
  const stmtDeleteLoadedSkillIfLoadedHash = db.prepare(`
    DELETE FROM bot_loaded_skills
    WHERE bot_id = ? AND source = ? AND skill_ref = ? AND loaded_hash = ?
  `)
  const stmtClearLoadedSkillsForBot = db.prepare(`
    DELETE FROM bot_loaded_skills
    WHERE bot_id = ?
  `)
  const stmtGetKnowledgeForBot = db.prepare(
    'SELECT id, bot_id, kind, name, description, content, source_message_id, created_at, updated_at, last_used_at FROM bot_knowledge WHERE id = ? AND bot_id = ?',
  )
  const stmtGetKnowledgeForBotAndKind = db.prepare(
    'SELECT id, bot_id, kind, name, description, content, source_message_id, created_at, updated_at, last_used_at FROM bot_knowledge WHERE id = ? AND bot_id = ? AND kind = ?',
  )
  const stmtInsertKnowledge = db.prepare(`
    INSERT INTO bot_knowledge (bot_id, kind, name, description, content, source_message_id, created_at, updated_at, last_used_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const stmtUpdateKnowledge = db.prepare(`
    UPDATE bot_knowledge
    SET name = ?, description = ?, content = ?, source_message_id = ?, updated_at = ?, last_used_at = ?
    WHERE id = ?
  `)
  const stmtTouchKnowledge = db.prepare('UPDATE bot_knowledge SET last_used_at = ? WHERE id = ?')
  const stmtCountKnowledgeByKind = db.prepare(
    'SELECT COUNT(*) AS count FROM bot_knowledge WHERE bot_id = ? AND kind = ?',
  )
  const stmtOldestKnowledgeByKind = db.prepare(
    'SELECT id, content, name, description FROM bot_knowledge WHERE bot_id = ? AND kind = ? ORDER BY COALESCE(last_used_at, created_at) ASC, updated_at ASC, id ASC LIMIT ?',
  )
  const stmtDeleteKnowledgeById = db.prepare('DELETE FROM bot_knowledge WHERE id = ?')
  const stmtListKnowledgeForDelete = db.prepare(
    'SELECT id, content, name, description FROM bot_knowledge WHERE bot_id = ?',
  )
  const stmtFtsInsertKnowledge = db.prepare(
    'INSERT INTO bot_knowledge_fts(rowid, content, name, description) VALUES (?, ?, ?, ?)',
  )
  const stmtFtsDeleteKnowledge = db.prepare(
    "INSERT INTO bot_knowledge_fts(bot_knowledge_fts, rowid, content, name, description) VALUES ('delete', ?, ?, ?, ?)",
  )
  const stmtGetKnowledgeByIdAny = db.prepare(
    'SELECT id, bot_id, kind, name, description, content, source_message_id, created_at, updated_at, last_used_at FROM bot_knowledge WHERE id = ?',
  )
  const stmtUpdateKnowledgeContentOnly = db.prepare(
    'UPDATE bot_knowledge SET content = ?, updated_at = ? WHERE id = ?',
  )
  const stmtListMemoryTags = db.prepare(`
    SELECT
      t.id, t.bot_id, t.name, t.normalized_name, t.created_at, t.updated_at,
      COUNT(l.knowledge_id) AS memory_count
    FROM bot_knowledge_tags t
    LEFT JOIN bot_knowledge_tag_links l ON l.tag_id = t.id
    WHERE t.bot_id = ?
    GROUP BY t.id
    ORDER BY t.normalized_name ASC, t.id ASC
  `)
  const stmtGetMemoryTagById = db.prepare(`
    SELECT
      t.id, t.bot_id, t.name, t.normalized_name, t.created_at, t.updated_at,
      COUNT(l.knowledge_id) AS memory_count
    FROM bot_knowledge_tags t
    LEFT JOIN bot_knowledge_tag_links l ON l.tag_id = t.id
    WHERE t.id = ?
    GROUP BY t.id
  `)
  const stmtGetMemoryTagByNormalized = db.prepare(`
    SELECT
      t.id, t.bot_id, t.name, t.normalized_name, t.created_at, t.updated_at,
      COUNT(l.knowledge_id) AS memory_count
    FROM bot_knowledge_tags t
    LEFT JOIN bot_knowledge_tag_links l ON l.tag_id = t.id
    WHERE t.bot_id = ? AND t.normalized_name = ?
    GROUP BY t.id
  `)
  const stmtInsertMemoryTag = db.prepare(`
    INSERT INTO bot_knowledge_tags (bot_id, name, normalized_name, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?)
  `)
  const stmtRenameMemoryTag = db.prepare(`
    UPDATE bot_knowledge_tags
    SET name = ?, normalized_name = ?, updated_at = ?
    WHERE id = ? AND bot_id = ?
  `)
  const stmtDeleteMemoryTag = db.prepare('DELETE FROM bot_knowledge_tags WHERE id = ? AND bot_id = ?')
  const stmtListTagLinksForKnowledge = db.prepare(`
    SELECT t.id, t.name
    FROM bot_knowledge_tag_links l
    JOIN bot_knowledge_tags t ON t.id = l.tag_id
    WHERE l.knowledge_id = ? AND t.bot_id = ?
    ORDER BY t.normalized_name ASC, t.id ASC
  `)
  const stmtInsertTagLink = db.prepare(`
    INSERT OR IGNORE INTO bot_knowledge_tag_links (knowledge_id, tag_id, created_at)
    VALUES (?, ?, ?)
  `)
  const stmtDeleteTagLink = db.prepare(
    'DELETE FROM bot_knowledge_tag_links WHERE knowledge_id = ? AND tag_id = ?',
  )
  const stmtClearTagLinksForKnowledge = db.prepare(
    'DELETE FROM bot_knowledge_tag_links WHERE knowledge_id = ?',
  )

  const stmtListToolApprovals = db.prepare(
    'SELECT bot_id, tool_name, policy, updated_at FROM bot_tool_approvals WHERE bot_id = ? ORDER BY tool_name ASC',
  )
  const stmtUpsertToolApproval = db.prepare(`
    INSERT INTO bot_tool_approvals (bot_id, tool_name, policy, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(bot_id, tool_name) DO UPDATE SET
      policy = excluded.policy,
      updated_at = excluded.updated_at
  `)
  const stmtDeleteToolApproval = db.prepare('DELETE FROM bot_tool_approvals WHERE bot_id = ? AND tool_name = ?')
  const stmtClearToolApprovals = db.prepare('DELETE FROM bot_tool_approvals WHERE bot_id = ?')

  const stmtNextAttachmentSeq = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'bot_attachments'")
  const stmtMaxAttachmentSeq = db.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM bot_attachments')
  const stmtInsertAttachment = db.prepare(`
    INSERT INTO bot_attachments (
      id, bot_id, message_id, knowledge_id, stored_name, stored_path, original_path, original_name,
      mime_type, size_bytes, kind, extraction_status, extraction_error, extracted_text,
      image_description, content_hash, thumbnail_path, media_duration_ms, media_width, media_height,
      created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const stmtGetAttachment = db.prepare('SELECT * FROM bot_attachments WHERE bot_id = ? AND id = ?')
  const stmtFindAttachmentByHash = db.prepare(
    'SELECT * FROM bot_attachments WHERE bot_id = ? AND content_hash = ? AND knowledge_id IS NULL ORDER BY created_at ASC, seq ASC LIMIT 1',
  )
  const stmtListAttachmentsMissingHash = db.prepare(
    'SELECT * FROM bot_attachments WHERE bot_id = ? AND content_hash IS NULL AND knowledge_id IS NULL ORDER BY created_at DESC, seq DESC LIMIT ?',
  )
  const stmtListAttachments = db.prepare(
    'SELECT * FROM bot_attachments WHERE bot_id = ? ORDER BY created_at DESC, seq DESC',
  )
  const stmtListAttachmentsByKnowledge = db.prepare(
    'SELECT * FROM bot_attachments WHERE bot_id = ? AND knowledge_id = ? ORDER BY created_at DESC, seq DESC',
  )
  const stmtListAttachmentsForDelete = db.prepare(
    'SELECT seq, original_name, extracted_text, image_description FROM bot_attachments WHERE bot_id = ?',
  )
  const stmtListAttachmentsForKnowledgeDelete = db.prepare(
    'SELECT seq, original_name, extracted_text, image_description FROM bot_attachments WHERE bot_id = ? AND knowledge_id = ?',
  )
  const stmtInsertMessageAttachment = db.prepare(
    'INSERT OR IGNORE INTO bot_message_attachments (bot_id, message_id, attachment_id, created_at) VALUES (?, ?, ?, ?)',
  )
  const stmtListMessageIdsForAttachment = db.prepare(
    'SELECT message_id FROM bot_message_attachments WHERE bot_id = ? AND attachment_id = ? ORDER BY created_at ASC, message_id ASC',
  )
  const stmtListAllMessageRefsForBot = db.prepare(
    'SELECT attachment_id, message_id FROM bot_message_attachments WHERE bot_id = ? ORDER BY created_at ASC, message_id ASC',
  )
  const stmtCountMessageRefsForAttachment = db.prepare(
    'SELECT COUNT(*) AS count FROM bot_message_attachments WHERE bot_id = ? AND attachment_id = ?',
  )
  const stmtLinkAttachmentMessage = db.prepare(
    'UPDATE bot_attachments SET message_id = COALESCE(message_id, ?) WHERE bot_id = ? AND id = ?',
  )
  const stmtLinkAttachmentKnowledge = db.prepare(
    'UPDATE bot_attachments SET knowledge_id = ? WHERE bot_id = ? AND id = ?',
  )
  const stmtUpdateAttachmentHash = db.prepare(
    'UPDATE bot_attachments SET content_hash = ? WHERE bot_id = ? AND id = ?',
  )
  const stmtUpdateAttachmentMedia = db.prepare(`
    UPDATE bot_attachments SET
      thumbnail_path = ?,
      media_duration_ms = ?,
      media_width = ?,
      media_height = ?
    WHERE bot_id = ? AND id = ?
  `)
  const stmtUpdateAttachmentExtraction = db.prepare(`
    UPDATE bot_attachments SET
      extraction_status = ?,
      extraction_error = ?,
      extracted_text = ?,
      image_description = ?
    WHERE bot_id = ? AND id = ?
  `)
  const stmtDeleteAttachment = db.prepare('DELETE FROM bot_attachments WHERE bot_id = ? AND id = ?')
  const stmtFtsInsertAttachment = db.prepare(
    'INSERT INTO bot_attachments_fts(rowid, original_name, extracted_text, image_description) VALUES (?, ?, ?, ?)',
  )
  const stmtFtsDeleteAttachment = db.prepare(
    "INSERT INTO bot_attachments_fts(bot_attachments_fts, rowid, original_name, extracted_text, image_description) VALUES ('delete', ?, ?, ?, ?)",
  )

  const stmtInsertWaitTask = db.prepare(`
    INSERT INTO bot_wait_tasks (
      id, owner_bot_id, kind, target_bot_id, target_bot_name,
      team_id, team_seq, source_message_id, tool_call_id,
      target_inbox_id, target_message_id, target_turn_id,
      chain_id, trace_id, parent_turn_id, summary, status,
      outcome, failure_reason, cancelled_by,
      created_at, updated_at, started_at, finished_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, NULL)
  `)
  const stmtGetWaitTask = db.prepare('SELECT * FROM bot_wait_tasks WHERE id = ?')
  const stmtGetWaitTaskByOwnerAndInbox = db.prepare(
    'SELECT * FROM bot_wait_tasks WHERE owner_bot_id = ? AND target_inbox_id = ? LIMIT 1',
  )
  const stmtGetWaitTaskByTargetInbox = db.prepare(
    'SELECT * FROM bot_wait_tasks WHERE target_inbox_id = ? ORDER BY created_at DESC LIMIT 1',
  )
  const stmtGetWaitTaskByTeamEvent = db.prepare(
    "SELECT * FROM bot_wait_tasks WHERE kind = 'team_wait' AND team_id = ? AND team_seq = ? ORDER BY created_at DESC LIMIT 1",
  )
  const stmtGetWaitTaskByTeamEventAndTarget = db.prepare(
    "SELECT * FROM bot_wait_tasks WHERE kind = 'team_wait' AND team_id = ? AND team_seq = ? AND target_bot_id = ? ORDER BY created_at DESC LIMIT 1",
  )
  const stmtListWaitTasksByTeamEvent = db.prepare(
    "SELECT * FROM bot_wait_tasks WHERE kind = 'team_wait' AND team_id = ? AND team_seq = ? ORDER BY created_at ASC, id ASC",
  )
  const stmtGetWaitTaskByOwnerTeamEventTarget = db.prepare(
    "SELECT * FROM bot_wait_tasks WHERE owner_bot_id = ? AND kind = 'team_wait' AND team_id = ? AND team_seq = ? AND target_bot_id = ? LIMIT 1",
  )
  const stmtListWaitTasksForOwnerActive = db.prepare(`
    SELECT * FROM bot_wait_tasks
    WHERE owner_bot_id = ?
      AND status NOT IN ('completed', 'failed', 'cancelled', 'timed_out')
    ORDER BY updated_at DESC, created_at DESC, id DESC
    LIMIT ?
  `)
  const stmtListWaitTasksForOwnerAll = db.prepare(`
    SELECT * FROM bot_wait_tasks
    WHERE owner_bot_id = ?
    ORDER BY
      CASE WHEN status NOT IN ('completed', 'failed', 'cancelled', 'timed_out') THEN 0 ELSE 1 END ASC,
      COALESCE(finished_at, updated_at) DESC,
      created_at DESC,
      id DESC
    LIMIT ?
  `)
  const stmtListActiveWaitTasksForTarget = db.prepare(`
    SELECT * FROM bot_wait_tasks
    WHERE target_bot_id = ?
      AND status NOT IN ('completed', 'failed', 'cancelled', 'timed_out')
    ORDER BY created_at ASC, id ASC
  `)
  const stmtListAllActiveWaitTasks = db.prepare(`
    SELECT * FROM bot_wait_tasks
    WHERE status NOT IN ('completed', 'failed', 'cancelled', 'timed_out')
    ORDER BY created_at ASC, id ASC
  `)
  const stmtCountActiveWaitTasksForOwner = db.prepare(`
    SELECT COUNT(*) AS count FROM bot_wait_tasks
    WHERE owner_bot_id = ?
      AND status NOT IN ('completed', 'failed', 'cancelled', 'timed_out')
  `)
  const stmtUpdateWaitTaskSourceMessage = db.prepare(`
    UPDATE bot_wait_tasks
    SET source_message_id = ?, updated_at = CASE WHEN ? > updated_at THEN ? ELSE updated_at END
    WHERE id = ?
  `)
  const stmtUpdateWaitTaskTargetDispatch = db.prepare(`
    UPDATE bot_wait_tasks
    SET
      status = COALESCE(?, status),
      target_message_id = COALESCE(?, target_message_id),
      target_turn_id = COALESCE(?, target_turn_id),
      started_at = COALESCE(started_at, ?),
      updated_at = ?
    WHERE id = ?
      AND status NOT IN ('completed', 'failed', 'cancelled', 'timed_out')
  `)
  const stmtUpdateWaitTaskStatus = db.prepare(`
    UPDATE bot_wait_tasks
    SET status = ?, updated_at = ?
    WHERE id = ?
      AND status NOT IN ('completed', 'failed', 'cancelled', 'timed_out')
  `)
  const stmtCompleteWaitTask = db.prepare(`
    UPDATE bot_wait_tasks
    SET
      status = 'completed',
      outcome = ?,
      target_message_id = COALESCE(?, target_message_id),
      response_team_seq = COALESCE(?, response_team_seq),
      finished_at = ?,
      updated_at = ?
    WHERE id = ?
      AND status NOT IN ('completed', 'failed', 'cancelled', 'timed_out')
  `)
  const stmtFailWaitTask = db.prepare(`
    UPDATE bot_wait_tasks
    SET
      status = 'failed',
      outcome = COALESCE(?, outcome),
      failure_reason = ?,
      finished_at = ?,
      updated_at = ?
    WHERE id = ?
      AND status NOT IN ('completed', 'failed', 'cancelled', 'timed_out')
  `)
  const stmtCancelWaitTask = db.prepare(`
    UPDATE bot_wait_tasks
    SET
      status = 'cancelled',
      outcome = 'cancelled',
      cancelled_by = ?,
      finished_at = ?,
      updated_at = ?
    WHERE id = ?
      AND status NOT IN ('completed', 'failed', 'cancelled', 'timed_out')
  `)
  const stmtDetachWaitTaskSourceMessages = db.prepare(`
    UPDATE bot_wait_tasks
    SET source_message_id = NULL
    WHERE owner_bot_id = ? AND source_message_id IS NOT NULL
  `)
  const stmtPruneTerminalWaitTasksByAgeAll = db.prepare(`
    DELETE FROM bot_wait_tasks
    WHERE status IN ('completed', 'failed', 'cancelled', 'timed_out')
      AND COALESCE(finished_at, updated_at) < ?
  `)
  const stmtPruneTerminalWaitTasksByAgeForOwner = db.prepare(`
    DELETE FROM bot_wait_tasks
    WHERE owner_bot_id = ?
      AND status IN ('completed', 'failed', 'cancelled', 'timed_out')
      AND COALESCE(finished_at, updated_at) < ?
  `)
  const stmtListWaitTaskOwnerIdsWithTerminal = db.prepare(`
    SELECT DISTINCT owner_bot_id FROM bot_wait_tasks
    WHERE status IN ('completed', 'failed', 'cancelled', 'timed_out')
  `)
  const stmtPruneExcessTerminalWaitTasksForOwner = db.prepare(`
    DELETE FROM bot_wait_tasks
    WHERE id IN (
      SELECT id FROM bot_wait_tasks
      WHERE owner_bot_id = ?
        AND status IN ('completed', 'failed', 'cancelled', 'timed_out')
      ORDER BY COALESCE(finished_at, updated_at) DESC, created_at DESC, id DESC
      LIMIT -1 OFFSET ?
    )
  `)

  const stmtInsertAiExchange = db.prepare(`
    INSERT INTO bot_ai_exchanges (
      id, bot_id, bot_name, session_id, source, provider, model, api, reasoning_level,
      status, created_at, completed_at, duration_ms, http_statuses_json, http_headers_json,
      canonical_context_json, provider_payload_json, response_json, error,
      message_count, tool_count, request_chars, response_chars,
      request_est_tokens, response_est_tokens, trigger_json, trace_id, turn_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const stmtGetAiExchange = db.prepare(`
    SELECT
      e.*,
      b.name AS resolved_bot_name
    FROM bot_ai_exchanges e
    LEFT JOIN bots b ON b.id = e.bot_id
    WHERE e.id = ?
  `)
  const stmtGetLatestChatAiExchangeContext = db.prepare(`
    SELECT session_id, canonical_context_json, provider_payload_json
    FROM bot_ai_exchanges
    WHERE bot_id = ? AND source = 'chat'
    ORDER BY created_at DESC, rowid DESC
    LIMIT 1
  `)
  const stmtListAiExchangeSummariesAll = db.prepare(`
    SELECT
      e.id, e.bot_id, e.bot_name, e.session_id, e.source, e.provider, e.model, e.api, e.reasoning_level,
      e.status, e.created_at, e.completed_at, e.duration_ms, e.http_statuses_json, e.error,
      e.message_count, e.tool_count, e.request_chars, e.response_chars,
      e.request_est_tokens, e.response_est_tokens,
      b.name AS resolved_bot_name
    FROM bot_ai_exchanges e
    LEFT JOIN bots b ON b.id = e.bot_id
    ORDER BY e.created_at DESC, e.rowid DESC
    LIMIT ?
  `)
  const stmtListAiExchangeSummariesByBot = db.prepare(`
    SELECT
      e.id, e.bot_id, e.bot_name, e.session_id, e.source, e.provider, e.model, e.api, e.reasoning_level,
      e.status, e.created_at, e.completed_at, e.duration_ms, e.http_statuses_json, e.error,
      e.message_count, e.tool_count, e.request_chars, e.response_chars,
      e.request_est_tokens, e.response_est_tokens,
      b.name AS resolved_bot_name
    FROM bot_ai_exchanges e
    LEFT JOIN bots b ON b.id = e.bot_id
    WHERE e.bot_id = ?
    ORDER BY e.created_at DESC, e.rowid DESC
    LIMIT ?
  `)
  const stmtPruneAiExchangesByAgeAll = db.prepare('DELETE FROM bot_ai_exchanges WHERE created_at < ?')
  const stmtPruneAiExchangesByAgeForBot = db.prepare('DELETE FROM bot_ai_exchanges WHERE bot_id = ? AND created_at < ?')
  const stmtPruneAiExchangesOverflowForBot = db.prepare(`
    DELETE FROM bot_ai_exchanges
    WHERE bot_id = ?
      AND rowid NOT IN (
        SELECT rowid
        FROM bot_ai_exchanges
        WHERE bot_id = ?
        ORDER BY created_at DESC, rowid DESC
        LIMIT ?
      )
  `)
  const stmtDistinctAiExchangeBots = db.prepare('SELECT DISTINCT bot_id FROM bot_ai_exchanges')
  const stmtClearAiExchangesAll = db.prepare('DELETE FROM bot_ai_exchanges')
  const stmtClearAiExchangesByBot = db.prepare('DELETE FROM bot_ai_exchanges WHERE bot_id = ?')

  const pruneAiExchangesInTx = (options: {
    botId?: string
    maxPerBot?: number
    maxAgeMs?: number
    now?: number
  } = {}): number => {
    const maxPerBot = Math.max(0, Math.floor(options.maxPerBot ?? BOT_AI_EXCHANGE_MAX_PER_BOT))
    const maxAgeMs = Math.max(0, Math.floor(options.maxAgeMs ?? BOT_AI_EXCHANGE_MAX_AGE_MS))
    const currentNow = Math.floor(options.now ?? Date.now())
    const cutoff = currentNow - maxAgeMs
    let deleted = 0

    if (options.botId) {
      deleted += Number(stmtPruneAiExchangesByAgeForBot.run(options.botId, cutoff).changes)
      deleted += Number(stmtPruneAiExchangesOverflowForBot.run(options.botId, options.botId, maxPerBot).changes)
      return deleted
    }

    deleted += Number(stmtPruneAiExchangesByAgeAll.run(cutoff).changes)
    const botRows = stmtDistinctAiExchangeBots.all()
    for (const row of botRows) {
      const botId = String(row.bot_id)
      deleted += Number(stmtPruneAiExchangesOverflowForBot.run(botId, botId, maxPerBot).changes)
    }
    return deleted
  }

  function cleanAttachmentFtsForKnowledge(botId: string, knowledgeId: number): void {
    const linked = stmtListAttachmentsForKnowledgeDelete.all(botId, knowledgeId)
    for (const att of linked) {
      stmtFtsDeleteAttachment.run(
        Number(att.seq),
        String(att.original_name ?? ''),
        String(att.extracted_text ?? ''),
        String(att.image_description ?? ''),
      )
    }
  }

  function pruneKnowledgeInTx(botId: string, kind: BotKnowledgeKind, maxItems: number): number {
    // Only rules have a bounded LRU cap (500); skills are never pruned.
    if (kind !== 'rule') return 0
    const cap = Math.max(0, Math.floor(maxItems))
    const countRow = stmtCountKnowledgeByKind.get(botId, 'rule')
    const total = Number(countRow?.count ?? 0)
    const excess = total - cap
    if (excess <= 0) return 0
    const victims = stmtOldestKnowledgeByKind.all(botId, 'rule', excess)
    for (const victim of victims) {
      const id = Number(victim.id)
      cleanAttachmentFtsForKnowledge(botId, id)
      stmtFtsDeleteKnowledge.run(
        id,
        String(victim.content ?? ''),
        victim.name === null || victim.name === undefined ? null : String(victim.name),
        victim.description === null || victim.description === undefined ? null : String(victim.description),
      )
      stmtDeleteKnowledgeById.run(id)
    }
    return victims.length
  }

  function normalizeTagFilterKeys(tags: readonly string[] | undefined): string[] {
    if (!tags || tags.length === 0) return []
    const seen = new Set<string>()
    const out: string[] = []
    for (const raw of tags) {
      const key = normalizeMemoryTagKey(raw)
      if (key && !seen.has(key)) {
        seen.add(key)
        out.push(key)
      }
    }
    return out
  }

  function attachMemoryTags(botId: string, items: BotKnowledgeItem[]): BotKnowledgeItem[] {
    const memoryIds = items.filter((item) => item.kind === 'memory').map((item) => item.id)
    if (memoryIds.length === 0) return items
    const placeholders = memoryIds.map(() => '?').join(', ')
    const rows = db
      .prepare(
        `
        SELECT l.knowledge_id, t.id AS tag_id, t.name AS tag_name
        FROM bot_knowledge_tag_links l
        JOIN bot_knowledge_tags t ON t.id = l.tag_id
        WHERE l.knowledge_id IN (${placeholders}) AND t.bot_id = ?
        ORDER BY t.normalized_name ASC, t.id ASC
      `,
      )
      .all(...memoryIds, botId) as Record<string, unknown>[]
    const byKnowledge = new Map<number, BotMemoryTagRef[]>()
    for (const row of rows) {
      const knowledgeId = Number(row.knowledge_id)
      const list = byKnowledge.get(knowledgeId) ?? []
      list.push({ id: Number(row.tag_id), name: String(row.tag_name ?? '') })
      byKnowledge.set(knowledgeId, list)
    }
    return items.map((item) =>
      item.kind === 'memory' ? { ...item, tags: byKnowledge.get(item.id) ?? [] } : item,
    )
  }

  function resolveOwnedTagInTx(botId: string, tagRef: MemoryTagRefInput): BotMemoryTagItem {
    if (typeof tagRef.id === 'number' && Number.isFinite(tagRef.id)) {
      const id = Math.floor(tagRef.id)
      if (id <= 0) throw new Error('Provide a valid positive tag id.')
      const row = stmtGetMemoryTagById.get(id)
      if (!row) throw new Error(`Tag #${id} was not found.`)
      const tag = rowToMemoryTagItem(row)
      if (tag.botId !== botId) {
        throw new Error(`Tag #${id} belongs to another bot and cannot be used here.`)
      }
      return tag
    }
    if (typeof tagRef.name === 'string' && tagRef.name.trim()) {
      const parsed = validateMemoryTag(tagRef.name)
      if (!parsed.ok) throw new Error(parsed.error)
      const row = stmtGetMemoryTagByNormalized.get(botId, parsed.normalizedName)
      if (!row) {
        throw new Error(
          `Unknown tag "${parsed.name}". Create it first before assigning or modifying it.`,
        )
      }
      return rowToMemoryTagItem(row)
    }
    throw new Error('Provide a tag id or name.')
  }

  function assertOwnedMemoryRowInTx(botId: string, memoryId: number): BotKnowledgeItem {
    if (!Number.isFinite(memoryId) || Math.floor(memoryId) <= 0) {
      throw new Error('Provide a valid positive memory id.')
    }
    const id = Math.floor(memoryId)
    const row = stmtGetKnowledgeByIdAny.get(id)
    if (!row) {
      throw new Error(`Memory #${id} was not found for this bot.`)
    }
    const item = rowToKnowledgeItem(row)
    if (item.botId !== botId) {
      throw new Error(`Memory #${id} belongs to another bot and cannot be linked to this bot's tags.`)
    }
    if (item.kind !== 'memory') {
      throw new Error(
        `Knowledge item #${id} is a ${item.kind}, not a memory document; tags can only be linked to memory documents.`,
      )
    }
    return item
  }

  function saveMemoryInTx(botId: string, input: SaveMemoryDbInput): SaveBotMemoryResult {
    const now = input.now ?? Date.now()
    const sourceMessageId =
      typeof input.sourceMessageId === 'number' && Number.isFinite(input.sourceMessageId)
        ? Math.floor(input.sourceMessageId)
        : null

    const existingMemories = stmtListKnowledgeByKind.all(botId, 'memory').map(rowToKnowledgeItem)
    let existing: BotKnowledgeItem | null = null

    if (typeof input.id === 'number' && Number.isFinite(input.id)) {
      const targetId = Math.floor(input.id)
      if (targetId <= 0) {
        throw new Error('Provide a valid positive memory id.')
      }
      existing = existingMemories.find((row) => row.id === targetId) ?? null
      if (!existing) {
        throw new Error(`Memory #${targetId} was not found for this bot.`)
      }
    }

    const rawTitle =
      input.name !== undefined && input.name !== null ? input.name : (existing?.name ?? '')
    const titleErr = memoryTitleError(rawTitle)
    if (titleErr) throw new Error(titleErr)
    const nextTitle = rawTitle.trim()
    const nextTitleKey = normalizeMemoryTitleKey(nextTitle)

    if (!existing) {
      const duplicate = existingMemories.find(
        (row) => row.name !== null && normalizeMemoryTitleKey(row.name) === nextTitleKey,
      )
      if (duplicate) {
        if (input.rejectDuplicateName) {
          throw new Error(`A memory titled "${duplicate.name}" (#${duplicate.id}) already exists.`)
        }
        existing = duplicate
      }
    } else {
      const collision = existingMemories.find(
        (row) =>
          row.id !== existing!.id &&
          row.name !== null &&
          normalizeMemoryTitleKey(row.name) === nextTitleKey,
      )
      if (collision) {
        throw new Error(`A memory titled "${collision.name}" (#${collision.id}) already exists.`)
      }
    }

    const rawContent =
      input.content !== undefined && input.content !== null
        ? input.content
        : existing
          ? existing.content
          : ''
    const contentErr = memoryContentError(rawContent)
    if (contentErr) throw new Error(contentErr)
    const nextContent = rawContent.trim()

    const nextDescription =
      input.description === undefined
        ? (existing?.description ?? null)
        : normalizeMemorySummary(input.description)

    // Atomically validate all requested tags BEFORE mutating anything.
    let resolvedTags: BotMemoryTagItem[] | null = null
    if (input.tags !== undefined) {
      const seenTagKeys = new Set<string>()
      const resolved: BotMemoryTagItem[] = []
      for (const rawTag of input.tags) {
        const parsed = validateMemoryTag(rawTag)
        if (!parsed.ok) throw new Error(parsed.error)
        if (seenTagKeys.has(parsed.normalizedName)) continue
        seenTagKeys.add(parsed.normalizedName)
        const tagRow = stmtGetMemoryTagByNormalized.get(botId, parsed.normalizedName)
        if (!tagRow) {
          throw new Error(
            `Unknown tag "${parsed.name}". Create it first before assigning it to a memory document.`,
          )
        }
        const tag = rowToMemoryTagItem(tagRow)
        if (tag.botId !== botId) {
          throw new Error(`Tag "${parsed.name}" belongs to another bot and cannot be linked here.`)
        }
        resolved.push(tag)
      }
      resolvedTags = resolved
    }

    let savedItem: BotKnowledgeItem
    let updated: boolean
    let renamedFrom: string | null = null
    const rewrittenDocumentIds: number[] = []

    if (existing) {
      updated = true
      if (existing.name && existing.name !== nextTitle) {
        renamedFrom = existing.name
      }
      const nextSourceId = sourceMessageId ?? existing.sourceMessageId
      stmtFtsDeleteKnowledge.run(existing.id, existing.content, existing.name, existing.description)
      stmtUpdateKnowledge.run(nextTitle, nextDescription, nextContent, nextSourceId, now, now, existing.id)
      stmtFtsInsertKnowledge.run(existing.id, nextContent, nextTitle, nextDescription)
      savedItem = {
        ...existing,
        name: nextTitle,
        description: nextDescription,
        content: nextContent,
        sourceMessageId: nextSourceId,
        updatedAt: now,
        lastUsedAt: now,
      }
    } else {
      updated = false
      const res = stmtInsertKnowledge.run(
        botId,
        'memory',
        nextTitle,
        nextDescription,
        nextContent,
        sourceMessageId,
        now,
        now,
        now,
      )
      const id = Number(res.lastInsertRowid)
      stmtFtsInsertKnowledge.run(id, nextContent, nextTitle, nextDescription)
      savedItem = {
        id,
        botId,
        kind: 'memory',
        name: nextTitle,
        description: nextDescription,
        content: nextContent,
        sourceMessageId,
        createdAt: now,
        updatedAt: now,
        lastUsedAt: now,
      }
    }

    if (resolvedTags !== null) {
      stmtClearTagLinksForKnowledge.run(savedItem.id)
      for (const tag of resolvedTags) {
        stmtInsertTagLink.run(savedItem.id, tag.id, now)
      }
    }

    // FR-7: On rename, atomically update matching wikilinks across all of this bot's memory documents.
    if (renamedFrom) {
      const currentMemories = stmtListKnowledgeByKind.all(botId, 'memory').map(rowToKnowledgeItem)
      for (const doc of currentMemories) {
        const rewritten = rewriteMemoryWikilinks(doc.content, renamedFrom, nextTitle)
        if (!rewritten.changed) continue
        stmtFtsDeleteKnowledge.run(doc.id, doc.content, doc.name, doc.description)
        stmtUpdateKnowledgeContentOnly.run(rewritten.content, now, doc.id)
        stmtFtsInsertKnowledge.run(doc.id, rewritten.content, doc.name, doc.description)
        rewrittenDocumentIds.push(doc.id)
        if (doc.id === savedItem.id) {
          savedItem = { ...savedItem, content: rewritten.content, updatedAt: now }
        }
      }
    }

    const finalTags: BotMemoryTagRef[] = stmtListTagLinksForKnowledge
      .all(savedItem.id, botId)
      .map((row) => ({ id: Number(row.id), name: String(row.name ?? '') }))
    savedItem = { ...savedItem, tags: finalTags }

    const allMemoriesAfter = stmtListKnowledgeByKind.all(botId, 'memory').map(rowToKnowledgeItem)
    const outgoingLinks: BotMemoryOutgoingLink[] = resolveMemoryOutgoingLinks(
      savedItem.content,
      allMemoriesAfter,
    )

    return {
      item: savedItem,
      updated,
      renamedFrom,
      rewrittenDocumentIds,
      outgoingLinks,
    }
  }

  function queryKnowledgeByTags(
    botId: string,
    tagKeys: readonly string[],
    limit: number | undefined,
  ): BotKnowledgeItem[] {
    const placeholders = tagKeys.map(() => '?').join(', ')
    const limitClause = limit !== undefined ? 'LIMIT ?' : ''
    const sql = `
      SELECT
        k.id, k.bot_id, k.kind, k.name, k.description, k.content,
        k.source_message_id, k.created_at, k.updated_at, k.last_used_at
      FROM bot_knowledge k
      JOIN bot_knowledge_tag_links l ON l.knowledge_id = k.id
      JOIN bot_knowledge_tags t ON t.id = l.tag_id
      WHERE k.bot_id = ?
        AND k.kind = 'memory'
        AND t.bot_id = ?
        AND t.normalized_name IN (${placeholders})
      GROUP BY k.id
      HAVING COUNT(DISTINCT t.normalized_name) = ?
      ORDER BY COALESCE(k.last_used_at, k.updated_at) DESC, k.updated_at DESC, k.id DESC
      ${limitClause}
    `
    const params: unknown[] = [botId, botId, ...tagKeys, tagKeys.length]
    if (limit !== undefined) params.push(limit)
    const rows = db.prepare(sql).all(...params) as Record<string, unknown>[]
    return attachMemoryTags(botId, rows.map(rowToKnowledgeItem))
  }

  function queryKnowledgeFts(
    botId: string,
    query: string,
    kind: BotKnowledgeKind | undefined,
    limit: number | undefined,
    tagKeys: readonly string[] = [],
  ): BotKnowledgeItem[] {
    if (tagKeys.length > 0 && kind !== undefined && kind !== 'memory') {
      return []
    }
    const queries = buildFtsQueries(query)
    if (!queries) return []
    const clauses = ['bot_knowledge_fts MATCH ?', 'k.bot_id = ?']
    const baseParams: unknown[] = [botId]
    const effectiveKind = tagKeys.length > 0 ? 'memory' : kind
    if (effectiveKind) {
      clauses.push('k.kind = ?')
      baseParams.push(effectiveKind)
    }
    if (tagKeys.length > 0) {
      const placeholders = tagKeys.map(() => '?').join(', ')
      clauses.push(`
        k.id IN (
          SELECT l.knowledge_id
          FROM bot_knowledge_tag_links l
          JOIN bot_knowledge_tags t ON t.id = l.tag_id
          WHERE t.bot_id = ? AND t.normalized_name IN (${placeholders})
          GROUP BY l.knowledge_id
          HAVING COUNT(DISTINCT t.normalized_name) = ?
        )
      `)
      baseParams.push(botId, ...tagKeys, tagKeys.length)
    }
    const limitClause = limit !== undefined ? 'LIMIT ?' : ''
    const sql = `
      SELECT
        k.id, k.bot_id, k.kind, k.name, k.description, k.content,
        k.source_message_id, k.created_at, k.updated_at, k.last_used_at,
        bm25(bot_knowledge_fts) AS rank
      FROM bot_knowledge_fts
      JOIN bot_knowledge k ON k.id = bot_knowledge_fts.rowid
      WHERE ${clauses.join(' AND ')}
      ORDER BY rank ASC, COALESCE(k.last_used_at, k.updated_at) DESC, k.id DESC
      ${limitClause}
    `
    const stmt = db.prepare(sql)
    const runQuery = (ftsQuery: string) =>
      limit !== undefined ? stmt.all(ftsQuery, ...baseParams, limit) : stmt.all(ftsQuery, ...baseParams)
    let rows = runQuery(queries.strict)
    if (rows.length === 0 && queries.fallback) {
      rows = runQuery(queries.fallback)
    }
    return attachMemoryTags(botId, rows.map(rowToKnowledgeItem))
  }

  return {
    filePath,
    metrics,
    skillLibrary,
    botTemplates,
    teamCards,
    getJournalMode() {
      const row = db.prepare('PRAGMA journal_mode').get()
      return String(row?.journal_mode ?? '').toLowerCase()
    },
    getSchemaVersion() {
      const row = db.prepare('PRAGMA user_version').get()
      return Number(row?.user_version ?? 0)
    },
    listBots() {
      return stmtListBots.all().map(rowToBotRecord)
    },
    listChildBots(parentBotId) {
      return stmtListChildBots.all(parentBotId).map(rowToBotRecord)
    },
    getBot(id) {
      const row = stmtGetBot.get(id)
      return row ? rowToBotRecord(row) : null
    },
    insertBot(bot, bootstrap) {
      const parentBotId = bot.parentBotId ?? null
      const groupId = parentBotId === null ? (bot.groupId ?? null) : null
      const backend: BotBackendKind = bot.backend === 'cli-agent' ? 'cli-agent' : 'pi'
      const cliHarnessId: BotCliHarnessId | null =
        backend === 'cli-agent' && isSupportedCliBotHarness(bot.cliHarnessId) ? bot.cliHarnessId : null
      const cliModel = backend === 'cli-agent' ? (bot.cliModel?.trim() || null) : null
      const cliReasoningEffort = backend === 'cli-agent' ? (bot.cliReasoningEffort?.trim() || null) : null
      const cliSessionId = backend === 'cli-agent' ? (bot.cliSessionId?.trim() || null) : null
      const cliLaunchConfig = backend === 'cli-agent' ? (bot.cliLaunchConfig ?? null) : null
      const instructions =
        typeof bot.instructions === 'string' && bot.instructions.trim() ? bot.instructions : null
      const provenance = bot.templateProvenance ?? null
      const avatar = normalizeBotAvatarFields(
        {
          avatarKind: bot.avatarKind,
          avatarColor: bot.avatarColor,
          avatarEmoji: bot.avatarEmoji,
          avatarImageVersion: bot.avatarImageVersion,
        },
        bot.id,
      )
      return withTransaction(
        db,
        () => {
          let teamMembers: Array<{ id: string; name: string }> = []
          if (parentBotId !== null) {
            const parentRow = stmtGetBot.get(parentBotId)
            if (!parentRow) {
              throw new Error(`Parent bot "${parentBotId}" does not exist.`)
            }
            if (parentRow.parent_bot_id !== null && parentRow.parent_bot_id !== undefined) {
              throw new Error(
                'Team members cannot create child sub-bots. Teams are flat: only top-level team leaders may create team members.',
              )
            }
            const allRows = stmtListBots.all().map(rowToBotRecord)
            teamMembers = listTeamMembers(parentBotId, allRows)
          }
          const uniqueness = validateTeamMemberNameUniqueness({
            name: bot.name,
            teamMembers,
          })
          if (!uniqueness.ok) {
            throw new TeamNameConflictError(uniqueness)
          }
          stmtInsertBot.run(
            bot.id,
            bot.name,
            parentBotId,
            groupId,
            bot.createdAt,
            bot.updatedAt,
            bot.about,
            instructions,
            provenance ? provenance.templateId : null,
            provenance ? provenance.templateName : null,
            provenance ? provenance.templateRevision : null,
            provenance ? provenance.templateInstantiatedAt : null,
            provenance ? provenance.snapshotDigest : null,
            backend,
            cliHarnessId,
            cliModel,
            cliReasoningEffort,
            cliSessionId,
            serializeCliLaunchConfigJson(cliLaunchConfig),
            serializeModelJson(bot.model),
            bot.reasoningEffort,
            serializeBotSettingsJson(bot.settings),
            serializeMcpServersJson(bot.mcpServers ?? []),
            bot.piSessionFile,
            bot.greeted ? 1 : 0,
            bot.lastMessage,
            bot.lastMessageAt,
            bot.idleCompactionAnchorAt !== undefined ? bot.idleCompactionAnchorAt : bot.lastMessageAt,
            bot.unread,
            bot.pinned ? 1 : 0,
            avatar.avatarKind,
            avatar.avatarColor,
            avatar.avatarEmoji,
            avatar.avatarImageVersion,
          )
          let joinedEvent: BotTeamEvent | null = null
          if (parentBotId === null) {
            appendTeamEventInTx({
              teamId: bot.id,
              type: 'team.created',
              actorBotId: bot.id,
              payload: { leaderBotId: bot.id, leaderName: bot.name },
              at: bot.createdAt,
            })
            const joined = appendTeamEventInTx({
              teamId: bot.id,
              type: 'bot.joined',
              actorBotId: bot.id,
              payload: { botId: bot.id, botName: bot.name, role: 'leader' },
              at: bot.createdAt,
            })
            stmtUpsertTeamCursorMonotonic.run(bot.id, bot.id, joined.seq, bot.createdAt)
            joinedEvent = joined
          } else {
            const joined = appendTeamEventInTx({
              teamId: parentBotId,
              type: 'bot.joined',
              actorBotId: bot.id,
              payload: { botId: bot.id, botName: bot.name, role: 'member' },
              at: bot.createdAt,
            })
            stmtUpsertTeamCursorMonotonic.run(parentBotId, bot.id, joined.seq, bot.createdAt)
            joinedEvent = joined
          }

          // Atomically copy template-bootstrapped rules, local skills, Skill Library inclusions, and cron routines.
          if (bootstrap?.rules && bootstrap.rules.length > 0) {
            // Descending timestamps so `ORDER BY updated_at DESC, id DESC` preserves template rule order [0..n-1].
            for (let i = 0; i < bootstrap.rules.length; i++) {
              const content = bootstrap.rules[i]!.trim()
              if (!content) continue
              const ts = bot.createdAt - i
              const res = stmtInsertKnowledge.run(bot.id, 'rule', null, null, content, null, ts, ts, ts)
              const rowId = Number(res.lastInsertRowid)
              stmtFtsInsertKnowledge.run(rowId, content, null, null)
            }
          }

          if (bootstrap?.localSkills && bootstrap.localSkills.length > 0) {
            for (let i = 0; i < bootstrap.localSkills.length; i++) {
              const skill = bootstrap.localSkills[i]!
              const ts = bot.createdAt - i
              const res = stmtInsertKnowledge.run(
                bot.id,
                'skill',
                skill.name.trim(),
                skill.description.trim(),
                skill.content.trim(),
                null,
                ts,
                ts,
                ts,
              )
              const rowId = Number(res.lastInsertRowid)
              stmtFtsInsertKnowledge.run(rowId, skill.content.trim(), skill.name.trim(), skill.description.trim())
            }
          }

          if (bootstrap?.librarySkillIds && bootstrap.librarySkillIds.length > 0) {
            for (const skillId of bootstrap.librarySkillIds) {
              stmtInsertBootstrapLibraryInclusion.run(bot.id, String(skillId), bot.createdAt, bot.createdAt)
            }
          }

          const insertedRoutines: BotRoutineRecord[] = []
          if (bootstrap?.routines && bootstrap.routines.length > 0) {
            for (const routine of bootstrap.routines) {
              const nextRunAt = routine.enabled ? routine.nextRunAt : null
              stmtInsertBootstrapRoutine.run(
                routine.id,
                bot.id,
                routine.name,
                routine.instructions,
                routine.cronExpression,
                routine.enabled ? 1 : 0,
                nextRunAt,
                bot.createdAt,
                bot.createdAt,
              )
              const row = stmtGetRoutine.get(routine.id)
              if (row) insertedRoutines.push(rowToRoutineRecord(row))
            }
          }

          return { joinedEvent, routines: insertedRoutines }
        },
        'IMMEDIATE',
      )
    },
    rollbackInsertedBot(id, options) {
      withTransaction(
        db,
        () => {
          const msgRows = stmtListMessagesForDelete.all(id)
          for (const row of msgRows) {
            stmtFtsDeleteMessage.run(Number(row.id), String(row.search_text ?? ''))
          }
          const knowledgeRows = stmtListKnowledgeForDelete.all(id)
          for (const row of knowledgeRows) {
            stmtFtsDeleteKnowledge.run(
              Number(row.id),
              String(row.content ?? ''),
              row.name === null || row.name === undefined ? null : String(row.name),
              row.description === null || row.description === undefined ? null : String(row.description),
            )
          }
          const attRows = stmtListAttachmentsForDelete.all(id)
          for (const row of attRows) {
            stmtFtsDeleteAttachment.run(
              Number(row.seq),
              String(row.original_name ?? ''),
              String(row.extracted_text ?? ''),
              String(row.image_description ?? ''),
            )
          }
          if (options?.teamId && typeof options.joinedEventSeq === 'number') {
            stmtDeleteTeamEventBySeq.run(options.teamId, options.joinedEventSeq)
          }
          stmtDeleteTeamEventsForTeam.run(id)
          stmtDeleteBot.run(id)
        },
        'IMMEDIATE',
      )
    },
    updateBot(id, patch) {
      const executeUpdate = (): BotRecord | null => {
        const existing = stmtGetBot.get(id)
        if (!existing) return null
        const current = rowToBotRecord(existing)
        const nextName = patch.name !== undefined ? patch.name.trim() : current.name
        if (patch.name !== undefined && nextName !== current.name.trim()) {
          const teamId = current.parentBotId ?? current.id
          const teamMembers = listTeamMembers(teamId, stmtListBots.all().map(rowToBotRecord))
          const uniqueness = validateTeamMemberNameUniqueness({
            name: nextName,
            teamMembers,
            excludeBotId: id,
          })
          if (!uniqueness.ok) {
            throw new TeamNameConflictError(uniqueness)
          }
        }
        const normalizedAvatar = normalizeBotAvatarFields(
          {
            avatarKind: patch.avatarKind !== undefined ? patch.avatarKind : current.avatarKind,
            avatarColor: patch.avatarColor !== undefined ? patch.avatarColor : current.avatarColor,
            avatarEmoji: patch.avatarEmoji !== undefined ? patch.avatarEmoji : current.avatarEmoji,
            avatarImageVersion:
              patch.avatarImageVersion !== undefined ? patch.avatarImageVersion : current.avatarImageVersion,
          },
          id,
        )
        const nextInstructions =
          patch.instructions !== undefined
            ? typeof patch.instructions === 'string' && patch.instructions.trim()
              ? patch.instructions
              : null
            : current.instructions
        const next: BotRecord = {
          ...current,
          ...(patch.name !== undefined ? { name: nextName } : {}),
          ...(patch.about !== undefined ? { about: patch.about } : {}),
          instructions: nextInstructions,
          ...(patch.cliModel !== undefined ? { cliModel: current.backend === 'cli-agent' ? (patch.cliModel?.trim() || null) : null } : {}),
          ...(patch.cliReasoningEffort !== undefined
            ? { cliReasoningEffort: current.backend === 'cli-agent' ? (patch.cliReasoningEffort?.trim() || null) : null }
            : {}),
          ...(patch.cliSessionId !== undefined
            ? { cliSessionId: current.backend === 'cli-agent' ? (patch.cliSessionId?.trim() || null) : null }
            : {}),
          ...(patch.cliLaunchConfig !== undefined
            ? { cliLaunchConfig: current.backend === 'cli-agent' ? (patch.cliLaunchConfig ?? null) : null }
            : {}),
          ...(patch.model !== undefined ? { model: patch.model } : {}),
          ...(patch.reasoningEffort !== undefined ? { reasoningEffort: patch.reasoningEffort } : {}),
          ...(patch.settings !== undefined ? { settings: patch.settings } : {}),
          ...(patch.mcpServers !== undefined ? { mcpServers: normalizeBotMcpServerNames(patch.mcpServers) } : {}),
          ...(patch.piSessionFile !== undefined ? { piSessionFile: patch.piSessionFile } : {}),
          ...(patch.greeted !== undefined ? { greeted: patch.greeted } : {}),
          ...(patch.lastMessage !== undefined ? { lastMessage: patch.lastMessage } : {}),
          ...(patch.lastMessageAt !== undefined ? { lastMessageAt: patch.lastMessageAt } : {}),
          ...(patch.idleCompactionAnchorAt !== undefined
            ? { idleCompactionAnchorAt: patch.idleCompactionAnchorAt }
            : {}),
          ...(patch.unread !== undefined ? { unread: patch.unread } : {}),
          avatarKind: normalizedAvatar.avatarKind,
          avatarColor: normalizedAvatar.avatarColor,
          avatarEmoji: normalizedAvatar.avatarEmoji,
          avatarImageVersion: normalizedAvatar.avatarImageVersion,
          updatedAt: patch.updatedAt,
        }
        const nextMcpServersJson =
          patch.mcpServers !== undefined
            ? serializeMcpServersJson(next.mcpServers)
            : (existing.mcp_servers as string | null)
        stmtUpdateBot.run(
          next.name,
          next.updatedAt,
          next.about,
          next.instructions,
          next.cliModel,
          next.cliReasoningEffort,
          next.cliSessionId,
          serializeCliLaunchConfigJson(next.cliLaunchConfig),
          serializeModelJson(next.model),
          next.reasoningEffort,
          serializeBotSettingsJson(next.settings),
          nextMcpServersJson,
          next.piSessionFile,
          next.greeted ? 1 : 0,
          next.lastMessage,
          next.lastMessageAt,
          next.idleCompactionAnchorAt,
          next.unread,
          next.avatarKind,
          next.avatarColor,
          next.avatarEmoji,
          next.avatarImageVersion,
          id,
        )
        return next
      }

      if (patch.name !== undefined) {
        return withTransaction(db, executeUpdate, 'IMMEDIATE')
      }
      return executeUpdate()
    },
    setIdleCompactionAnchor(id, anchorAt) {
      const normalized = anchorAt !== null && Number.isFinite(anchorAt) ? Math.floor(anchorAt) : null
      const res = stmtSetIdleCompactionAnchor.run(normalized, id)
      return Number(res.changes ?? 0) > 0
    },
    setBotPinned(id, pinned, _now) {
      const existing = stmtGetBot.get(id)
      if (!existing) return null
      stmtSetBotPinned.run(pinned ? 1 : 0, id)
      const updated = stmtGetBot.get(id)
      return updated ? rowToBotRecord(updated) : null
    },
    setBotAdminAccess(id, adminAccess, _now) {
      const existing = stmtGetBot.get(id)
      if (!existing) return null
      stmtSetBotAdminAccess.run(adminAccess ? 1 : 0, id)
      const updated = stmtGetBot.get(id)
      return updated ? rowToBotRecord(updated) : null
    },
    setBotDisabled(id, disabled, _now) {
      const existing = stmtGetBot.get(id)
      if (!existing) return null
      stmtSetBotDisabled.run(disabled ? 1 : 0, id)
      const updated = stmtGetBot.get(id)
      return updated ? rowToBotRecord(updated) : null
    },
    listGroups() {
      return stmtListGroups.all().map(rowToBotGroup)
    },
    getGroup(id) {
      const row = stmtGetGroup.get(id)
      return row ? rowToBotGroup(row) : null
    },
    createGroup(input) {
      const id = input.id.trim()
      if (!isValidCustomBotGroupId(id)) {
        throw new Error('Invalid section identifier.')
      }
      const ts = Math.floor(input.now ?? Date.now())
      return withTransaction(db, () => {
        const existing = stmtListGroups.all().map(rowToBotGroup)
        let resolvedName: string
        if (input.name === undefined) {
          resolvedName = nextDefaultBotGroupName(existing.map((group) => group.name))
        } else {
          resolvedName = input.name.trim()
          const err = botGroupNameError(resolvedName)
          if (err) throw new Error(err)
          const conflict = stmtFindGroupByNameNocase.get(resolvedName)
          if (conflict) {
            throw new Error(`A section named "${String(conflict.name)}" already exists.`)
          }
        }
        const nextPosRow = stmtNextGroupPosition.get()
        const position = Number(nextPosRow?.next_pos ?? 0)
        stmtInsertGroup.run(id, resolvedName, position, ts, ts)
        const created = stmtGetGroup.get(id)
        if (!created) throw new Error('Failed to create section.')
        return rowToBotGroup(created)
      })
    },
    renameGroup(id, name, nowTs) {
      if (isBuiltinBotGroupId(id)) {
        throw new Error('Built-in sections cannot be renamed.')
      }
      const trimmed = name.trim()
      const err = botGroupNameError(trimmed)
      if (err) throw new Error(err)
      const ts = Math.floor(nowTs ?? Date.now())
      return withTransaction(db, () => {
        const existing = stmtGetGroup.get(id)
        if (!existing) throw new Error('That section no longer exists.')
        const conflict = stmtFindGroupByNameNocase.get(trimmed)
        if (conflict && String(conflict.id) !== id) {
          throw new Error(`A section named "${String(conflict.name)}" already exists.`)
        }
        stmtRenameGroup.run(trimmed, ts, id)
        const updated = stmtGetGroup.get(id)
        if (!updated) throw new Error('That section no longer exists.')
        return rowToBotGroup(updated)
      })
    },
    deleteGroup(id) {
      if (isBuiltinBotGroupId(id)) {
        throw new Error('Built-in sections cannot be deleted.')
      }
      return withTransaction(db, () => {
        const existing = stmtGetGroup.get(id)
        if (!existing) return { deleted: false, ungroupedBotIds: [] }
        const ungroupedBotIds = stmtListBotIdsInGroup.all(id).map((row) => String(row.id))
        stmtDeleteGroup.run(id)
        // Re-densify remaining custom group positions deterministically.
        const remaining = stmtListGroups.all().map(rowToBotGroup)
        for (let idx = 0; idx < remaining.length; idx++) {
          if (remaining[idx].position !== idx) {
            stmtUpdateGroupPosition.run(idx, remaining[idx].updatedAt, remaining[idx].id)
          }
        }
        return { deleted: true, ungroupedBotIds }
      })
    },
    reorderGroups(orderedIds, nowTs) {
      const ts = Math.floor(nowTs ?? Date.now())
      return withTransaction(db, () => {
        const existing = stmtListGroups.all().map(rowToBotGroup)
        const existingIds = new Set(existing.map((group) => group.id))
        if (orderedIds.length !== existing.length) {
          throw new Error('Reorder requires a complete permutation of all custom sections.')
        }
        const seen = new Set<string>()
        for (const rawId of orderedIds) {
          const id = typeof rawId === 'string' ? rawId.trim() : ''
          if (!id || isBuiltinBotGroupId(id)) {
            throw new Error('Built-in sections cannot be reordered.')
          }
          if (seen.has(id)) {
            throw new Error('Reorder list contains duplicate section IDs.')
          }
          if (!existingIds.has(id)) {
            throw new Error('Reorder list contains an unknown section ID.')
          }
          seen.add(id)
        }
        for (let idx = 0; idx < orderedIds.length; idx++) {
          const id = orderedIds[idx].trim()
          stmtUpdateGroupPosition.run(idx, ts, id)
        }
        return stmtListGroups.all().map(rowToBotGroup)
      })
    },
    getBuiltinGroupCollapsed() {
      const defaults = defaultBotBuiltinGroupCollapseState()
      const pinnedRow = stmtGetUiState.get(`${BUILTIN_GROUP_COLLAPSED_KEY_PREFIX}pinned`)
      const ungroupedRow = stmtGetUiState.get(`${BUILTIN_GROUP_COLLAPSED_KEY_PREFIX}ungrouped`)
      return {
        pinned: pinnedRow ? String(pinnedRow.value) === '1' : defaults.pinned,
        ungrouped: ungroupedRow ? String(ungroupedRow.value) === '1' : defaults.ungrouped,
      }
    },
    setGroupCollapsed(id, collapsed, nowTs) {
      const ts = Math.floor(nowTs ?? Date.now())
      if (isBuiltinBotGroupId(id)) {
        stmtSetUiState.run(`${BUILTIN_GROUP_COLLAPSED_KEY_PREFIX}${id}`, collapsed ? '1' : '0', ts)
        const defaults = defaultBotBuiltinGroupCollapseState()
        const pinnedRow = stmtGetUiState.get(`${BUILTIN_GROUP_COLLAPSED_KEY_PREFIX}pinned`)
        const ungroupedRow = stmtGetUiState.get(`${BUILTIN_GROUP_COLLAPSED_KEY_PREFIX}ungrouped`)
        return {
          pinned: pinnedRow ? String(pinnedRow.value) === '1' : defaults.pinned,
          ungrouped: ungroupedRow ? String(ungroupedRow.value) === '1' : defaults.ungrouped,
        }
      }
      const existing = stmtGetGroup.get(id)
      if (!existing) throw new Error('That section no longer exists.')
      stmtSetGroupCollapsed.run(collapsed ? 1 : 0, ts, id)
      const updated = stmtGetGroup.get(id)
      if (!updated) throw new Error('That section no longer exists.')
      return rowToBotGroup(updated)
    },
    setBotGroup(botId, groupId, options = {}) {
      return withTransaction(db, () => {
        const existingRow = stmtGetBot.get(botId)
        if (!existingRow) throw new Error('That bot no longer exists.')
        const existing = rowToBotRecord(existingRow)
        if (existing.parentBotId !== null) {
          throw new Error('Sub-bots cannot be assigned to sections.')
        }
        let targetGroupId: string | null = null
        if (groupId !== null) {
          const trimmed = groupId.trim()
          if (!trimmed || isBuiltinBotGroupId(trimmed)) {
            throw new Error('Cannot assign a bot directly to a built-in section.')
          }
          if (!stmtGetGroup.get(trimmed)) {
            throw new Error('That section no longer exists.')
          }
          targetGroupId = trimmed
        }
        if (options.unpin) {
          stmtSetBotGroupAndUnpin.run(targetGroupId, botId)
        } else {
          stmtSetBotGroup.run(targetGroupId, botId)
        }
        const updatedRow = stmtGetBot.get(botId)
        if (!updatedRow) throw new Error('That bot no longer exists.')
        return rowToBotRecord(updatedRow)
      })
    },
    incrementUnread(id, updatedAt) {
      stmtIncrementUnread.run(updatedAt, id)
    },
    clearUnread(id) {
      const res = stmtClearUnread.run(id)
      return Number(res.changes) > 0
    },
    clearBotConversation(botId, clearOptions) {
      const clearedAt = clearOptions?.clearedAt ?? Date.now()
      return withTransaction(
        db,
        () => {
          const existingRow = stmtGetBot.get(botId)
          if (!existingRow) return null
          const existing = rowToBotRecord(existingRow)

          // Identify message-owned attachments BEFORE deleting `bot_messages` so
          // `ON DELETE SET NULL` / `ON DELETE CASCADE` do not erase ownership links.
          // Preserves skill-owned (`knowledge_id IS NOT NULL`) and unattached
          // (`knowledge_id IS NULL AND message_id IS NULL AND no bot_message_attachments`) rows.
          const msgOwnedAttRows = stmtListMessageOwnedAttachmentsForClear.all(botId)
          const removedAttachments: BotAttachmentRecord[] = []
          for (const row of msgOwnedAttRows) {
            const attId = String(row.id)
            const msgIds = stmtListMessageIdsForAttachment
              .all(botId, attId)
              .map((r) => Number(r.message_id))
            removedAttachments.push(rowToAttachmentRecord(row, msgIds))
            stmtFtsDeleteAttachment.run(
              Number(row.seq),
              String(row.original_name ?? ''),
              String(row.extracted_text ?? ''),
              String(row.image_description ?? ''),
            )
            stmtDeleteAttachment.run(botId, attId)
          }

          const deletedPins = Number(stmtDeletePinsForBot.run(botId).changes ?? 0)
          stmtDeleteMessageAttachmentsForBot.run(botId)

          const msgRows = stmtListMessagesForDelete.all(botId)
          for (const row of msgRows) {
            stmtFtsDeleteMessage.run(Number(row.id), String(row.search_text ?? ''))
          }
          const deletedMessages = Number(stmtDeleteMessagesForBot.run(botId).changes ?? 0)

          const knowledgeSourceIdsCleared = Number(
            stmtClearKnowledgeSourceMessagesForBot.run(botId).changes ?? 0,
          )

          const detachedWaitSourceMessageCount = Number(
            stmtDetachWaitTaskSourceMessages.run(botId).changes ?? 0,
          )

          const clearedLoadedSkills = Number(stmtClearLoadedSkillsForBot.run(botId).changes ?? 0)

          stmtResetBotConversationState.run(clearedAt, botId)

          const updatedRow = stmtGetBot.get(botId)
          if (!updatedRow) return null
          return {
            bot: rowToBotRecord(updatedRow),
            deletedMessages,
            deletedPins,
            removedAttachments,
            knowledgeSourceIdsCleared,
            detachedWaitSourceMessageCount,
            clearedLoadedSkills,
            previousPiSessionFile: existing.piSessionFile,
            previousCliSessionId: existing.cliSessionId,
          }
        },
        'IMMEDIATE',
      )
    },
    deleteBot(id) {
      return withTransaction(
        db,
        () => {
          const targetRow = stmtGetBot.get(id)
          if (!targetRow) return false

          // When deleting a root bot, cascade-delete all direct sub-bots (and clean their FTS rows first).
          const idsToDelete: string[] = []
          if (targetRow.parent_bot_id === null || targetRow.parent_bot_id === undefined) {
            const childRows = stmtListChildBots.all(id)
            for (const child of childRows) {
              idsToDelete.push(String(child.id))
            }
          }
          idsToDelete.push(id)

          for (const targetId of idsToDelete) {
            const msgRows = stmtListMessagesForDelete.all(targetId)
            for (const row of msgRows) {
              stmtFtsDeleteMessage.run(Number(row.id), String(row.search_text ?? ''))
            }
            const knowledgeRows = stmtListKnowledgeForDelete.all(targetId)
            for (const row of knowledgeRows) {
              stmtFtsDeleteKnowledge.run(
                Number(row.id),
                String(row.content ?? ''),
                row.name === null || row.name === undefined ? null : String(row.name),
                row.description === null || row.description === undefined ? null : String(row.description),
              )
            }
            const attRows = stmtListAttachmentsForDelete.all(targetId)
            for (const row of attRows) {
              stmtFtsDeleteAttachment.run(
                Number(row.seq),
                String(row.original_name ?? ''),
                String(row.extracted_text ?? ''),
                String(row.image_description ?? ''),
              )
            }
          }

          let deletedTarget = false
          const isIndividualSubBotDelete =
            targetRow.parent_bot_id !== null && targetRow.parent_bot_id !== undefined
          if (isIndividualSubBotDelete) {
            const parentTeamId = String(targetRow.parent_bot_id)
            const subBotName = String(targetRow.name ?? id)
            const watchedRows = db
              .prepare(
                `SELECT w.team_id, w.card_id, w.bot_id, w.name_at_watch, c.board_id, c.column_id
                 FROM bot_team_card_watchers w
                 JOIN bot_team_cards c ON c.id = w.card_id AND c.team_id = w.team_id
                 WHERE w.team_id = ? AND w.bot_id = ?
                 ORDER BY w.card_id ASC`,
              )
              .all(parentTeamId, id) as Array<{
              team_id: string
              card_id: string
              bot_id: string
              name_at_watch: string
              board_id: string
              column_id: string
            }>
            if (watchedRows.length > 0) {
              const deletedAt = Date.now()
              const seqRow = db
                .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM bot_team_card_events WHERE team_id = ?')
                .get(parentTeamId) as { max_seq?: number } | undefined
              let nextSeq = Number(seqRow?.max_seq ?? 0)
              const stmtDeleteWatcherRow = db.prepare(
                'DELETE FROM bot_team_card_watchers WHERE team_id = ? AND card_id = ? AND bot_id = ?',
              )
              const stmtInsertWatchRemovedEvent = db.prepare(`
                INSERT INTO bot_team_card_events (
                  team_id, seq, type, actor_kind, actor_bot_id, actor_name_at_event,
                  board_id, column_id, card_id, payload, at
                ) VALUES (?, ?, 'card.watch_removed', 'bot', ?, ?, ?, ?, ?, ?, ?)
              `)
              for (const w of watchedRows) {
                stmtDeleteWatcherRow.run(parentTeamId, w.card_id, id)
                nextSeq += 1
                stmtInsertWatchRemovedEvent.run(
                  parentTeamId,
                  nextSeq,
                  id,
                  subBotName,
                  w.board_id,
                  w.column_id,
                  w.card_id,
                  JSON.stringify({
                    botId: id,
                    nameAtWatch: w.name_at_watch || subBotName,
                    reason: 'bot_deleted',
                  }),
                  deletedAt,
                )
              }
            }
            // Drop any undelivered card notification outbox rows targeting the deleted sub-bot.
            db.prepare(
              `DELETE FROM bot_team_card_notifications
               WHERE recipient_bot_id = ? AND status = 'pending'`,
            ).run(id)
          }

          for (const targetId of idsToDelete) {
            // Delete team events explicitly before bot delete so AFTER DELETE FTS5 trigger always runs.
            stmtDeleteTeamEventsForTeam.run(targetId)
            const res = stmtDeleteBot.run(targetId)
            if (targetId === id && Number(res.changes) > 0) {
              deletedTarget = true
            }
          }
          return deletedTarget
        },
        'IMMEDIATE',
      )
    },
    reserveMessageId() {
      return withTransaction(db, () => {
        const seqRow = stmtGetMessageSeq.get() as { seq?: number } | undefined
        const maxRow = stmtMaxMessageId.get() as { max_id?: number } | undefined
        const currentSeq = typeof seqRow?.seq === 'number' && Number.isFinite(seqRow.seq) ? seqRow.seq : 0
        const currentMax = typeof maxRow?.max_id === 'number' && Number.isFinite(maxRow.max_id) ? maxRow.max_id : 0
        const nextId = Math.max(currentSeq, currentMax) + 1
        if (seqRow) {
          stmtUpdateMessageSeq.run(nextId)
        } else {
          stmtInsertMessageSeq.run(nextId)
        }
        return nextId
      })
    },
    insertMessage(botId, item, at, reservedId) {
      const { role, kind, toolName } = classifyTranscriptItem(item)
      const searchText = extractMessageSearchText(item)
      return withTransaction(db, () => {
        const useReservedId =
          typeof reservedId === 'number' && Number.isSafeInteger(reservedId) && reservedId > 0
        const rowId = useReservedId
          ? (stmtInsertMessageWithId.run(
              reservedId,
              botId,
              role,
              kind,
              toolName,
              JSON.stringify(item),
              searchText,
              at,
            ),
            reservedId)
          : Number(
              stmtInsertMessage.run(botId, role, kind, toolName, JSON.stringify(item), searchText, at)
                .lastInsertRowid,
            )
        stmtFtsInsertMessage.run(rowId, searchText)
        return rowId
      })
    },
    updateMessage(messageId, item, at) {
      const { role, kind, toolName } = classifyTranscriptItem(item)
      const nextSearchText = extractMessageSearchText(item)
      withTransaction(db, () => {
        const existing = stmtGetMessageSearchText.get(messageId)
        if (!existing) return
        const prevSearchText = String(existing.search_text ?? '')
        if (prevSearchText !== nextSearchText) {
          stmtFtsDeleteMessage.run(messageId, prevSearchText)
        }
        stmtUpdateMessage.run(role, kind, toolName, JSON.stringify(item), nextSearchText, at, messageId)
        if (prevSearchText !== nextSearchText) {
          stmtFtsInsertMessage.run(messageId, nextSearchText)
        }
      })
    },
    listMessages(botId) {
      return stmtListMessages.all(botId).map(rowToMessageRow)
    },
    findMessageByInboxId(botId, inboxMessageId) {
      const trimmed = inboxMessageId.trim()
      if (!trimmed) return null
      const row = stmtFindMessageByInboxId.get(botId, trimmed)
      return row && typeof row.id === 'number' ? row.id : row?.id !== undefined ? Number(row.id) : null
    },
    searchMessages(botId, options) {
      const limit = Math.max(1, Math.min(50, Math.floor(options.limit ?? 10)))
      const trimmedQuery = typeof options.query === 'string' ? options.query.trim() : ''

      // Build shared SQL filter predicates. Thinking rows are always excluded.
      const filterClauses: string[] = ["m.kind != 'thinking'"]
      const filterParams: unknown[] = []
      let hasFilterOrBound = false

      if (typeof options.beforeMessageId === 'number' && Number.isFinite(options.beforeMessageId)) {
        filterClauses.push('m.id < ?')
        filterParams.push(Math.floor(options.beforeMessageId))
        hasFilterOrBound = true
      }
      if (typeof options.afterMessageId === 'number' && Number.isFinite(options.afterMessageId)) {
        filterClauses.push('m.id > ?')
        filterParams.push(Math.floor(options.afterMessageId))
        hasFilterOrBound = true
      }
      if (options.role !== undefined) {
        if (options.role !== 'user' && options.role !== 'assistant' && options.role !== 'system') return []
        filterClauses.push('m.role = ?')
        filterParams.push(options.role)
        hasFilterOrBound = true
      }
      if (options.roles !== undefined) {
        const validRoles = options.roles.filter(
          (r): r is BotMessageRole => r === 'user' || r === 'assistant' || r === 'system',
        )
        if (validRoles.length === 0) return []
        filterClauses.push(`m.role IN (${validRoles.map(() => '?').join(', ')})`)
        filterParams.push(...validRoles)
        hasFilterOrBound = true
      }
      if (options.kind !== undefined) {
        if (
          options.kind !== 'text' &&
          options.kind !== 'tool' &&
          options.kind !== 'approval' &&
          options.kind !== 'notice' &&
          options.kind !== 'notification'
        ) {
          return []
        }
        filterClauses.push('m.kind = ?')
        filterParams.push(options.kind)
        hasFilterOrBound = true
      }
      if (options.kinds !== undefined) {
        const validKinds = options.kinds.filter(
          (k): k is BotMessageSearchKind =>
            k === 'text' || k === 'tool' || k === 'approval' || k === 'notice' || k === 'notification',
        )
        if (validKinds.length === 0) return []
        filterClauses.push(`m.kind IN (${validKinds.map(() => '?').join(', ')})`)
        filterParams.push(...validKinds)
        hasFilterOrBound = true
      }
      const trimmedToolName = typeof options.toolName === 'string' ? options.toolName.trim() : ''
      if (trimmedToolName) {
        filterClauses.push('m.tool_name = ? COLLATE NOCASE')
        filterParams.push(trimmedToolName)
        hasFilterOrBound = true
      }
      if (typeof options.from === 'number' && Number.isFinite(options.from)) {
        filterClauses.push('m.at >= ?')
        filterParams.push(options.from)
        hasFilterOrBound = true
      }
      if (typeof options.to === 'number' && Number.isFinite(options.to)) {
        filterClauses.push('m.at <= ?')
        filterParams.push(options.to)
        hasFilterOrBound = true
      }

      const mapHitRow = (row: Record<string, unknown>, fallbackFromPayload: boolean): BotMessageSearchHit => {
        const role = (
          row.role === 'user' || row.role === 'assistant' || row.role === 'system' ? row.role : 'system'
        ) as BotMessageRole
        const kind = (
          row.kind === 'text' ||
          row.kind === 'thinking' ||
          row.kind === 'tool' ||
          row.kind === 'approval' ||
          row.kind === 'notice' ||
          row.kind === 'notification'
            ? row.kind
            : 'notice'
        ) as BotMessageKind
        const toolName =
          kind === 'tool' && typeof row.tool_name === 'string' && row.tool_name.trim()
            ? row.tool_name.trim()
            : undefined

        let excerptRaw =
          typeof row.excerpt === 'string' && row.excerpt.trim()
            ? row.excerpt
            : typeof row.search_text === 'string' && row.search_text.trim()
              ? row.search_text
              : ''
        if (!excerptRaw && fallbackFromPayload && typeof row.payload === 'string') {
          const parsed = parsePersistedItem({
            id: Number(row.id),
            payload: row.payload,
            at: Number(row.at),
          })
          if (parsed) {
            switch (parsed.kind) {
              case 'approval':
                excerptRaw = parsed.summary
                  ? `${parsed.tool}: ${parsed.summary} (${parsed.answer})`
                  : `${parsed.tool} (${parsed.answer})`
                break
              case 'notice': {
                const normalized = normalizeLegacyNoticeItem(botId, Number(row.id), parsed)
                excerptRaw = normalized.kind === 'notice' ? normalized.text : parsed.text
                break
              }
              case 'tool':
                excerptRaw = parsed.summary ? `${parsed.name}: ${parsed.summary}` : parsed.name
                break
              case 'user':
                excerptRaw = parsed.text || formatAttachmentSummaryPreview(parsed.attachments)
                break
              case 'assistant':
                excerptRaw = parsed.text || parsed.error || formatAttachmentSummaryPreview(parsed.attachments)
                break
              case 'notification':
                excerptRaw = formatBotNotificationPreview(parsed.title, parsed.message, 400)
                break
              case 'outgoing_bot_message': {
                const target = parsed.targetBotName?.trim() || parsed.targetBotId
                const body = parsed.text.trim() || formatAttachmentSummaryPreview(parsed.attachments)
                excerptRaw = target && body ? `To ${target}: ${body}` : body || (target ? `To ${target}` : '')
                break
              }
              case 'outgoing_cli_agent_message': {
                const target = parsed.cliAgentName?.trim() || parsed.cliAgentId
                const body = parsed.text.trim()
                excerptRaw = target && body ? `To ${target}: ${body}` : body || (target ? `To ${target}` : '')
                break
              }
            }
          }
        }
        const excerpt = excerptRaw.length > 400 ? `${excerptRaw.slice(0, 399).trimEnd()}…` : excerptRaw
        return {
          id: Number(row.id),
          role,
          kind,
          ...(toolName !== undefined ? { toolName } : {}),
          at: Number(row.at),
          excerpt,
          rank: Number(row.rank ?? 0),
        }
      }

      if (trimmedQuery) {
        const queries = buildFtsQueries(trimmedQuery)
        if (!queries) return []

        const markerStart = options.snippetMarkers?.[0] ?? '['
        const markerEnd = options.snippetMarkers?.[1] ?? ']'
        const clauses = ['bot_messages_fts MATCH ?', 'm.bot_id = ?', ...filterClauses]
        const sql = `
          SELECT
            m.id,
            m.role,
            m.kind,
            m.tool_name,
            m.at,
            m.search_text,
            bm25(bot_messages_fts) AS rank,
            snippet(bot_messages_fts, 0, ?, ?, '…', 24) AS excerpt
          FROM bot_messages_fts
          JOIN bot_messages m ON m.id = bot_messages_fts.rowid
          WHERE ${clauses.join(' AND ')}
          ORDER BY rank ASC, m.id DESC
          LIMIT ?
        `
        const stmt = db.prepare(sql)
        let rows = stmt.all(markerStart, markerEnd, queries.strict, botId, ...filterParams, limit)
        if (rows.length === 0 && queries.fallback) {
          rows = stmt.all(markerStart, markerEnd, queries.fallback, botId, ...filterParams, limit)
        }
        return rows.map((row) => mapHitRow(row, false))
      }

      if (!hasFilterOrBound) return []

      // Filters/bounds-only path: direct scan on bot_messages ordered newest-first without FTS5.
      const clauses = ['m.bot_id = ?', ...filterClauses]
      const sql = `
        SELECT
          m.id,
          m.role,
          m.kind,
          m.tool_name,
          m.at,
          m.search_text,
          m.payload
        FROM bot_messages m
        WHERE ${clauses.join(' AND ')}
        ORDER BY m.id DESC
        LIMIT ?
      `
      const rows = db.prepare(sql).all(botId, ...filterParams, limit)
      return rows.map((row) => mapHitRow(row, true))
    },
    readMessage(botId, messageId) {
      if (!Number.isFinite(messageId)) return null
      const raw = stmtGetMessageForBot.get(Math.floor(messageId), botId)
      if (!raw) return null
      const row = rowToMessageRow(raw)
      const item = parsePersistedItem(row)
      if (!item) return null

      const formatAttachmentDetails = (items: readonly AgentAttachmentInfo[] | undefined) => {
        if (!items?.length) return {}
        const attachments = items.map((att) =>
          att.attachmentId ? `${att.name} (${att.attachmentId})` : att.name,
        )
        const attachmentDetails = items.map((att) => ({
          name: att.name,
          ...(att.attachmentId ? { attachmentId: att.attachmentId } : {}),
          ...(att.attachmentKind ? { kind: att.attachmentKind } : {}),
          ...(att.stored !== undefined ? { stored: att.stored } : {}),
          ...(att.path ? { path: att.path } : {}),
        }))
        return { attachments, attachmentDetails }
      }

      switch (item.kind) {
        case 'user':
          return {
            id: row.id,
            role: row.role,
            kind: row.kind,
            at: row.at,
            text: item.text,
            ...(item.quote ? { quote: item.quote } : {}),
            ...(item.origin ? { origin: item.origin } : {}),
            ...(item.chain ? { chain: item.chain } : {}),
            ...formatAttachmentDetails(item.attachments),
          }
        case 'assistant':
          // Explicitly excludes model thinking text.
          return {
            id: row.id,
            role: row.role,
            kind: row.kind,
            at: row.at,
            text: item.text,
            ...(item.error ? { error: item.error } : {}),
            ...formatAttachmentDetails(item.attachments),
          }
        case 'tool':
          return {
            id: row.id,
            role: row.role,
            kind: row.kind,
            at: row.at,
            text: item.summary,
            tool: {
              name: item.name,
              summary: item.summary,
              status: item.status,
              output: item.output,
              ...(item.durationMs !== undefined ? { durationMs: item.durationMs } : {}),
            },
          }
        case 'approval':
          return {
            id: row.id,
            role: row.role,
            kind: row.kind,
            at: row.at,
            text: `${item.tool}: ${item.summary} (${item.answer})`,
          }
        case 'notice': {
          const normalized = normalizeLegacyNoticeItem(botId, row.id, item)
          return {
            id: row.id,
            role: row.role,
            kind: row.kind,
            at: row.at,
            text: normalized.kind === 'notice' ? normalized.text : item.text,
          }
        }
        case 'notification':
          return {
            id: row.id,
            role: row.role,
            kind: row.kind,
            at: row.at,
            text: item.title ? `${item.title}\n\n${item.message}` : item.message,
            notification: {
              notificationId: item.notificationId,
              ...(item.title ? { title: item.title } : {}),
              message: item.message,
              ...(item.meta ? { meta: item.meta } : {}),
            },
          }
        case 'outgoing_bot_message':
          return {
            id: row.id,
            role: row.role,
            kind: row.kind,
            at: row.at,
            text: item.text,
            ...(item.quote ? { quote: item.quote } : {}),
            ...(item.chain ? { chain: item.chain } : {}),
            ...formatAttachmentDetails(item.attachments),
            outgoing: {
              targetBotId: item.targetBotId,
              ...(item.targetBotName ? { targetBotName: item.targetBotName } : {}),
              ...(item.targetRole ? { targetRole: item.targetRole } : {}),
              deliveryStatus: item.deliveryStatus,
              toolName: item.toolName,
              ...(item.toolCallId ? { toolCallId: item.toolCallId } : {}),
              ...(item.recipientMessageId ? { recipientMessageId: item.recipientMessageId } : {}),
            },
          }
        case 'outgoing_cli_agent_message':
          return {
            id: row.id,
            role: row.role,
            kind: row.kind,
            at: row.at,
            text: item.text,
            outgoingCliAgent: {
              cliAgentId: item.cliAgentId,
              ...(item.cliAgentName ? { cliAgentName: item.cliAgentName } : {}),
              ...(item.harnessId ? { harnessId: item.harnessId } : {}),
              ...(item.harnessName ? { harnessName: item.harnessName } : {}),
              ...(item.templateName ? { templateName: item.templateName } : {}),
              ...(item.branch ? { branch: item.branch } : {}),
              ...(item.repoLabel ? { repoLabel: item.repoLabel } : {}),
              ...(item.worktreeLabel ? { worktreeLabel: item.worktreeLabel } : {}),
              deliveryKind: item.deliveryKind,
              toolName: item.toolName,
              ...(item.toolCallId ? { toolCallId: item.toolCallId } : {}),
            },
          }
      }
    },
    pinMessage(botId, messageId, by, now = Date.now()) {
      const id = Number.isFinite(messageId) ? Math.floor(messageId) : 0
      if (id <= 0) {
        throw new Error('Provide a valid positive numeric messageId.')
      }
      return withTransaction(db, () => {
        const rawMsg = stmtGetMessageForBot.get(id, botId)
        if (!rawMsg) {
          throw new Error(`Message #${id} was not found in this bot’s history.`)
        }
        const msg = rowToMessageRow(rawMsg)
        if ((msg.role !== 'user' && msg.role !== 'assistant') || msg.kind !== 'text') {
          if (msg.role === 'system') {
            throw new Error(`Message #${id} cannot be pinned because system messages are not pinnable.`)
          }
          if (msg.kind === 'thinking') {
            throw new Error(`Message #${id} cannot be pinned because thinking-only messages are not pinnable.`)
          }
          throw new Error(
            `Message #${id} cannot be pinned because only user and assistant text messages can be pinned (got ${msg.role}/${msg.kind}).`,
          )
        }

        const existing = stmtGetMessagePin.get(botId, id)
        if (existing) {
          return { pin: rowToMessagePin(existing), alreadyPinned: true }
        }

        if (by.kind === 'bot') {
          const pinnerBotId = by.botId.trim() || botId
          const resolvedBot = stmtGetBot.get(pinnerBotId)
          const snapshotName =
            by.name.trim() ||
            (resolvedBot && typeof resolvedBot.name === 'string' ? resolvedBot.name.trim() : '') ||
            pinnerBotId
          stmtInsertMessagePin.run(botId, id, now, 'bot', pinnerBotId, snapshotName)
        } else {
          stmtInsertMessagePin.run(botId, id, now, 'user', null, '')
        }

        const created = stmtGetMessagePin.get(botId, id)
        if (!created) {
          throw new Error(`Failed to persist pin for message #${id}.`)
        }
        return { pin: rowToMessagePin(created), alreadyPinned: false }
      })
    },
    unpinMessage(botId, messageId, options = {}) {
      const id = Number.isFinite(messageId) ? Math.floor(messageId) : 0
      if (id <= 0) return { removed: false, reason: 'not_pinned' }
      return withTransaction(db, () => {
        const existing = stmtGetMessagePin.get(botId, id)
        if (!existing) return { removed: false, reason: 'not_pinned' }
        const pin = rowToMessagePin(existing)
        if (pin.pinnedBy.kind === 'user' && options.unpinUserPin !== true) {
          return { removed: false, reason: 'user_pin_protected', pin }
        }
        stmtDeleteMessagePin.run(botId, id)
        return { removed: true, pin }
      })
    },
    listPinnedMessages(botId, options = {}) {
      if (options.limit !== undefined && Number.isFinite(options.limit)) {
        const limit = Math.max(1, Math.min(100, Math.floor(options.limit)))
        return stmtListMessagePinsLimit.all(botId, limit).map(rowToMessagePin)
      }
      return stmtListMessagePins.all(botId).map(rowToMessagePin)
    },
    listPinnedMessagesByMessageIds(botId, messageIds) {
      const uniqueIds = [...new Set(messageIds.filter((id) => Number.isInteger(id) && id > 0))]
      if (uniqueIds.length === 0) return []
      const placeholders = uniqueIds.map(() => '?').join(', ')
      const rows = db
        .prepare(
          `
          SELECT
            p.bot_id,
            p.message_id,
            p.pinned_at,
            p.pinned_by_kind,
            p.pinned_by_bot_id,
            p.pinned_by_name,
            pb.name AS resolved_pinner_name,
            m.role,
            m.kind,
            m.at,
            m.search_text,
            m.payload
          FROM bot_message_pins p
          JOIN bot_messages m ON m.id = p.message_id AND m.bot_id = p.bot_id
          LEFT JOIN bots pb ON pb.id = p.pinned_by_bot_id
          WHERE p.bot_id = ? AND p.message_id IN (${placeholders})
          ORDER BY p.pinned_at DESC, p.message_id DESC
        `,
        )
        .all(botId, ...uniqueIds)
      return rows.map(rowToMessagePin)
    },
    getMessagePin(botId, messageId) {
      const id = Number.isFinite(messageId) ? Math.floor(messageId) : 0
      if (id <= 0) return null
      const row = stmtGetMessagePin.get(botId, id)
      return row ? rowToMessagePin(row) : null
    },
    getBotDetailCounts(botId) {
      const attRow = stmtCountAttachmentsForBot.get(botId) as { count?: unknown } | undefined
      const knowRow = stmtCountKnowledgeForBot.get(botId) as { count?: unknown } | undefined
      const pinRow = stmtCountPinsForBot.get(botId) as { count?: unknown } | undefined
      const routRow = stmtCountRoutinesForBot.get(botId) as { count?: unknown } | undefined
      const activeWaitRow = stmtCountActiveWaitTasksForOwner.get(botId) as { count?: unknown } | undefined
      return {
        attachments: Number(attRow?.count ?? 0) || 0,
        knowledge: Number(knowRow?.count ?? 0) || 0,
        pins: Number(pinRow?.count ?? 0) || 0,
        routines: Number(routRow?.count ?? 0) || 0,
        activeTasks: Number(activeWaitRow?.count ?? 0) || 0,
      }
    },
    getLatestMessageId(botId) {
      const row = stmtLatestMessageId.get(botId) as { id?: unknown } | undefined
      if (!row || row.id === null || row.id === undefined) return null
      const id = Number(row.id)
      return Number.isInteger(id) && id > 0 ? id : null
    },
    hasCliCompactableHistory(botId) {
      let boundaryId = 0
      const noticeRows = stmtListNoticeMessagesDesc.all(botId) as Array<{ id?: unknown; payload?: unknown }>
      for (const row of noticeRows) {
        if (typeof row.payload !== 'string') continue
        try {
          const parsed = JSON.parse(row.payload) as { kind?: unknown; tone?: unknown; text?: unknown }
          if (parsed?.kind !== 'notice' || typeof parsed.text !== 'string') continue
          const trimmed = parsed.text.trim()
          const isResetNotice = trimmed.startsWith(CLI_BOT_CONVERSATION_RESET_NOTICE_PREFIX)
          const tone = parsed.tone === 'error' ? 'error' : 'info'
          const isSuccessfulCompaction =
            isTerminalCompactionNotice({ tone, text: parsed.text }) &&
            tone !== 'error' &&
            !trimmed.startsWith('Compaction failed') &&
            trimmed !== 'Compaction cancelled.' &&
            trimmed !== COMPACTION_INTERRUPTED_NOTICE_TEXT
          if (isResetNotice || isSuccessfulCompaction) {
            boundaryId = Number(row.id) || 0
            break
          }
        } catch {
          // Ignore malformed notice rows.
        }
      }
      return Boolean(stmtHasConversationalMessageAfter.get(botId, boundaryId))
    },
    getCliCompactionContextStats(botId) {
      let boundaryId = 0
      const noticeRows = stmtListNoticeMessagesDesc.all(botId) as Array<{ id?: unknown; payload?: unknown }>
      for (const row of noticeRows) {
        if (typeof row.payload !== 'string') continue
        try {
          const parsed = JSON.parse(row.payload) as { kind?: unknown; tone?: unknown; text?: unknown }
          if (parsed?.kind !== 'notice' || typeof parsed.text !== 'string') continue
          const trimmed = parsed.text.trim()
          const isResetNotice = trimmed.startsWith(CLI_BOT_CONVERSATION_RESET_NOTICE_PREFIX)
          const tone = parsed.tone === 'error' ? 'error' : 'info'
          const isSuccessfulCompaction =
            isTerminalCompactionNotice({ tone, text: parsed.text }) &&
            tone !== 'error' &&
            !trimmed.startsWith('Compaction failed') &&
            trimmed !== 'Compaction cancelled.' &&
            trimmed !== COMPACTION_INTERRUPTED_NOTICE_TEXT
          if (isResetNotice || isSuccessfulCompaction) {
            boundaryId = Number(row.id) || 0
            break
          }
        } catch {
          // Ignore malformed notice rows.
        }
      }

      const rows = stmtListConversationalMessagesAfter.all(botId, boundaryId)
      let uncompactedCount = 0
      let totalChars = 0
      for (const rawRow of rows) {
        const msgRow = rowToMessageRow(rawRow)
        const parsed = parsePersistedItem(msgRow)
        // Outgoing direct bot / CLI-agent prompt messages are UI/search mirror records and must not alter model/compaction context stats.
        if (parsed?.kind === 'outgoing_bot_message' || parsed?.kind === 'outgoing_cli_agent_message') continue
        uncompactedCount++
        if (!parsed) continue
        if (parsed.kind === 'user') {
          totalChars += parsed.text.length
        } else if (parsed.kind === 'assistant') {
          totalChars += parsed.text.length + (parsed.thinking?.length ?? 0)
        } else if (parsed.kind === 'tool') {
          totalChars +=
            parsed.name.length +
            parsed.summary.length +
            (parsed.input?.length ?? 0) +
            parsed.output.length
        }
      }

      const estimatedTokens = totalChars > 0 ? Math.ceil(totalChars / 4) : 0
      const hasAnyConversational =
        uncompactedCount > 0 ? true : Boolean(stmtHasAnyConversationalMessage.get(botId))
      return {
        estimatedTokens,
        estimatedTokensUnknown: uncompactedCount > 0 && totalChars === 0,
        alreadyCompacted: uncompactedCount === 0 && hasAnyConversational,
        hasHistory: uncompactedCount > 0,
      }
    },
    getPersistedMessageItem(botId, messageId) {
      const id = Number.isFinite(messageId) ? Math.floor(messageId) : 0
      if (id <= 0) return null
      const row = stmtGetMessageForBot.get(id, botId)
      if (!row) return null
      const msgRow = rowToMessageRow(row)
      const parsed = parsePersistedItem(msgRow)
      if (!parsed) return null
      return { id: msgRow.id, item: parsed, at: msgRow.at }
    },
    hasActiveRoutineRunForBot(botId) {
      return Boolean(stmtHasActiveRoutineRunForBot.get(botId))
    },
    listKnowledge(botId, options = {}) {
      const kind = options.kind
      if (kind !== undefined && !isValidBotKnowledgeKind(kind)) {
        throw new Error(`Invalid knowledge kind: ${String(kind)}`)
      }
      const query = options.query?.trim() ?? ''
      const tagKeys = normalizeTagFilterKeys(options.tags)
      const limit =
        options.limit !== undefined && Number.isFinite(options.limit)
          ? Math.max(1, Math.min(500, Math.floor(options.limit)))
          : undefined

      if (tagKeys.length > 0 && kind !== undefined && kind !== 'memory') {
        return []
      }
      if (query) {
        return queryKnowledgeFts(botId, query, kind, limit, tagKeys)
      }
      if (tagKeys.length > 0) {
        return queryKnowledgeByTags(botId, tagKeys, limit)
      }
      const rows =
        limit !== undefined
          ? kind
            ? stmtListRecentKnowledgeByKind.all(botId, kind, limit)
            : stmtListRecentKnowledgeAll.all(botId, limit)
          : kind
            ? stmtListKnowledgeByKind.all(botId, kind)
            : stmtListKnowledgeAll.all(botId)
      return attachMemoryTags(botId, rows.map(rowToKnowledgeItem))
    },
    listKnowledgeForAgentsMd(botId) {
      return stmtListKnowledgeForAgentsMd.all(botId).map(rowToKnowledgeItem)
    },
    listSkillsForAgentsMd(botId) {
      return stmtListSkillsForAgentsMd.all(botId).map(rowToKnowledgeItem)
    },
    saveMemory(botId, input) {
      return withTransaction(db, () => saveMemoryInTx(botId, input))
    },
    listMemoryTags(botId) {
      return stmtListMemoryTags.all(botId).map(rowToMemoryTagItem)
    },
    createMemoryTag(botId, name, now = Date.now()) {
      const parsed = validateMemoryTag(name)
      if (!parsed.ok) throw new Error(parsed.error)
      return withTransaction(db, () => {
        const existingRow = stmtGetMemoryTagByNormalized.get(botId, parsed.normalizedName)
        if (existingRow) {
          return { tag: rowToMemoryTagItem(existingRow), created: false }
        }
        const res = stmtInsertMemoryTag.run(botId, parsed.name, parsed.normalizedName, now, now)
        const id = Number(res.lastInsertRowid)
        const createdRow = stmtGetMemoryTagById.get(id)
        return {
          tag: createdRow
            ? rowToMemoryTagItem(createdRow)
            : {
                id,
                botId,
                name: parsed.name,
                normalizedName: parsed.normalizedName,
                memoryCount: 0,
                createdAt: now,
                updatedAt: now,
              },
          created: true,
        }
      })
    },
    renameMemoryTag(botId, tagRef, newName, now = Date.now()) {
      const parsed = validateMemoryTag(newName)
      if (!parsed.ok) throw new Error(parsed.error)
      return withTransaction(db, () => {
        const existing = resolveOwnedTagInTx(botId, tagRef)
        const conflictRow = stmtGetMemoryTagByNormalized.get(botId, parsed.normalizedName)
        if (conflictRow && Number(conflictRow.id) !== existing.id) {
          const conflict = rowToMemoryTagItem(conflictRow)
          throw new Error(`A tag named "${conflict.name}" already exists for this bot.`)
        }
        if (existing.name === parsed.name && existing.normalizedName === parsed.normalizedName) {
          return { tag: existing, previousName: existing.name, updated: false }
        }
        stmtRenameMemoryTag.run(parsed.name, parsed.normalizedName, now, existing.id, botId)
        const updatedRow = stmtGetMemoryTagById.get(existing.id)
        return {
          tag: updatedRow
            ? rowToMemoryTagItem(updatedRow)
            : {
                ...existing,
                name: parsed.name,
                normalizedName: parsed.normalizedName,
                updatedAt: now,
              },
          previousName: existing.name,
          updated: true,
        }
      })
    },
    deleteMemoryTag(botId, tagRef) {
      return withTransaction(db, () => {
        let existing: BotMemoryTagItem
        try {
          existing = resolveOwnedTagInTx(botId, tagRef)
        } catch (cause) {
          // Missing tag by id/name returns null (while cross-bot / invalid input still throws).
          const msg = cause instanceof Error ? cause.message : String(cause)
          if (msg.includes('was not found') || msg.startsWith('Unknown tag')) {
            return null
          }
          throw cause
        }
        stmtDeleteMemoryTag.run(existing.id, botId)
        return { tag: existing, unlinkedCount: existing.memoryCount }
      })
    },
    addTagToMemory(botId, memoryId, tagRef, now = Date.now()) {
      return withTransaction(db, () => {
        const memory = assertOwnedMemoryRowInTx(botId, memoryId)
        const tag = resolveOwnedTagInTx(botId, tagRef)
        const res = stmtInsertTagLink.run(memory.id, tag.id, now)
        const added = Number(res.changes ?? 0) > 0
        const refreshedTagRow = stmtGetMemoryTagById.get(tag.id)
        const hydrated = attachMemoryTags(botId, [memory])[0]
        return {
          memory: hydrated,
          tag: refreshedTagRow ? rowToMemoryTagItem(refreshedTagRow) : tag,
          added,
        }
      })
    },
    removeTagFromMemory(botId, memoryId, tagRef) {
      return withTransaction(db, () => {
        const memory = assertOwnedMemoryRowInTx(botId, memoryId)
        const tag = resolveOwnedTagInTx(botId, tagRef)
        const res = stmtDeleteTagLink.run(memory.id, tag.id)
        const removed = Number(res.changes ?? 0) > 0
        const refreshedTagRow = stmtGetMemoryTagById.get(tag.id)
        const hydrated = attachMemoryTags(botId, [memory])[0]
        return {
          memory: hydrated,
          tag: refreshedTagRow ? rowToMemoryTagItem(refreshedTagRow) : tag,
          removed,
        }
      })
    },
    getKnowledge(botId, options) {
      const kind = options.kind
      if (kind !== undefined && !isValidBotKnowledgeKind(kind)) {
        throw new Error(`Invalid knowledge kind: ${String(kind)}`)
      }
      let found: BotKnowledgeItem | null = null
      if (typeof options.id === 'number' && Number.isFinite(options.id)) {
        const id = Math.floor(options.id)
        if (id > 0) {
          const row = kind
            ? stmtGetKnowledgeForBotAndKind.get(id, botId, kind)
            : stmtGetKnowledgeForBot.get(id, botId)
          found = row ? rowToKnowledgeItem(row) : null
        }
      } else if (typeof options.name === 'string' && options.name.trim()) {
        const lookupKind: BotKnowledgeKind = kind ?? 'skill'
        const trimmedName = options.name.trim()
        const rows = stmtListKnowledgeByKind.all(botId, lookupKind).map(rowToKnowledgeItem)
        if (lookupKind === 'memory') {
          const targetKey = normalizeMemoryTitleKey(trimmedName)
          found =
            (targetKey
              ? rows.find((row) => row.name !== null && normalizeMemoryTitleKey(row.name) === targetKey)
              : undefined) ?? null
        } else {
          const targetKey = normalizeSkillNameKey(trimmedName)
          found =
            rows.find((row) => row.name === trimmedName) ??
            (targetKey
              ? rows.find((row) => row.name !== null && normalizeSkillNameKey(row.name) === targetKey)
              : undefined) ??
            null
        }
      }

      if (found) {
        if (options.touch) {
          const now = options.now ?? Date.now()
          stmtTouchKnowledge.run(now, found.id)
          found = { ...found, lastUsedAt: now }
        }
        return attachMemoryTags(botId, [found])[0]
      }
      return null
    },
    upsertKnowledge(botId, input) {
      if (!isValidBotKnowledgeKind(input.kind)) {
        throw new Error(`Invalid knowledge kind: ${String(input.kind)}`)
      }
      if (input.kind === 'memory') {
        const saved = withTransaction(db, () =>
          saveMemoryInTx(botId, {
            id: input.id,
            name: input.name,
            description: input.description,
            content: input.content,
            tags: input.tags,
            sourceMessageId: input.sourceMessageId,
            now: input.now,
            rejectDuplicateName: input.rejectDuplicateName,
          }),
        )
        return {
          item: saved.item,
          updated: saved.updated,
          pruned: 0,
        }
      }
      const now = input.now ?? Date.now()
      const sourceMessageId =
        typeof input.sourceMessageId === 'number' && Number.isFinite(input.sourceMessageId)
          ? Math.floor(input.sourceMessageId)
          : null

      if (input.kind === 'rule') {
        const content = input.content.trim()
        if (!content) {
          throw new Error('Rule content must not be empty.')
        }
        const maxRules = input.maxRules ?? BOT_RULE_MAX_PER_BOT
        const normalizedKey = normalizeRuleKey(content)

        return withTransaction(db, () => {
          const existingRows = stmtListKnowledgeByKind.all(botId, 'rule').map(rowToKnowledgeItem)
          const duplicate = existingRows.find((row) => normalizeRuleKey(row.content) === normalizedKey)

          if (duplicate) {
            const nextSourceId = sourceMessageId ?? duplicate.sourceMessageId
            stmtFtsDeleteKnowledge.run(duplicate.id, duplicate.content, duplicate.name, duplicate.description)
            stmtUpdateKnowledge.run(null, null, content, nextSourceId, now, now, duplicate.id)
            stmtFtsInsertKnowledge.run(duplicate.id, content, null, null)
            const pruned = pruneKnowledgeInTx(botId, 'rule', maxRules)
            return {
              item: {
                ...duplicate,
                name: null,
                description: null,
                content,
                sourceMessageId: nextSourceId,
                updatedAt: now,
                lastUsedAt: now,
              },
              updated: true,
              pruned,
            }
          }

          const res = stmtInsertKnowledge.run(botId, 'rule', null, null, content, sourceMessageId, now, now, now)
          const id = Number(res.lastInsertRowid)
          stmtFtsInsertKnowledge.run(id, content, null, null)
          const pruned = pruneKnowledgeInTx(botId, 'rule', maxRules)
          return {
            item: {
              id,
              botId,
              kind: 'rule',
              name: null,
              description: null,
              content,
              sourceMessageId,
              createdAt: now,
              updatedAt: now,
              lastUsedAt: now,
            },
            updated: false,
            pruned,
          }
        })
      }

      // Skill upsert
      const nameErr = skillNameError(input.name ?? '')
      if (nameErr) throw new Error(nameErr)
      const descResult = validateSkillDescription(input.description ?? '')
      if (!descResult.ok) throw new Error(descResult.error)
      const contentErr = skillContentError(input.content)
      if (contentErr) throw new Error(contentErr)

      const name = (input.name ?? '').trim()
      const description = descResult.description
      const content = input.content.trim()
      const normalizedKey = normalizeSkillNameKey(name)

      return withTransaction(db, () => {
        const existingSkills = stmtListKnowledgeByKind.all(botId, 'skill').map(rowToKnowledgeItem)

        if (typeof input.id === 'number' && Number.isFinite(input.id)) {
          const targetId = Math.floor(input.id)
          const existing = existingSkills.find((row) => row.id === targetId)
          if (!existing) {
            throw new Error(`Skill #${targetId} was not found for this bot.`)
          }
          const collision = existingSkills.find(
            (row) => row.id !== targetId && row.name !== null && normalizeSkillNameKey(row.name) === normalizedKey,
          )
          if (collision) {
            throw new Error(`A skill named "${name}" already exists.`)
          }
          const nextSourceId = sourceMessageId ?? existing.sourceMessageId
          stmtFtsDeleteKnowledge.run(existing.id, existing.content, existing.name, existing.description)
          stmtUpdateKnowledge.run(name, description, content, nextSourceId, now, now, existing.id)
          stmtFtsInsertKnowledge.run(existing.id, content, name, description)
          return {
            item: {
              ...existing,
              name,
              description,
              content,
              sourceMessageId: nextSourceId,
              updatedAt: now,
              lastUsedAt: now,
            },
            updated: true,
            pruned: 0,
          }
        }

        const duplicate = existingSkills.find(
          (row) => row.name !== null && normalizeSkillNameKey(row.name) === normalizedKey,
        )
        if (duplicate) {
          if (input.rejectDuplicateName) {
            throw new Error(`A skill named "${name}" already exists.`)
          }
          const nextSourceId = sourceMessageId ?? duplicate.sourceMessageId
          stmtFtsDeleteKnowledge.run(duplicate.id, duplicate.content, duplicate.name, duplicate.description)
          stmtUpdateKnowledge.run(name, description, content, nextSourceId, now, now, duplicate.id)
          stmtFtsInsertKnowledge.run(duplicate.id, content, name, description)
          return {
            item: {
              ...duplicate,
              name,
              description,
              content,
              sourceMessageId: nextSourceId,
              updatedAt: now,
              lastUsedAt: now,
            },
            updated: true,
            pruned: 0,
          }
        }

        const res = stmtInsertKnowledge.run(
          botId,
          'skill',
          name,
          description,
          content,
          sourceMessageId,
          now,
          now,
          now,
        )
        const id = Number(res.lastInsertRowid)
        stmtFtsInsertKnowledge.run(id, content, name, description)
        return {
          item: {
            id,
            botId,
            kind: 'skill',
            name,
            description,
            content,
            sourceMessageId,
            createdAt: now,
            updatedAt: now,
            lastUsedAt: now,
          },
          updated: false,
          pruned: 0,
        }
      })
    },
    upsertSkillWithAttachments(botId, input) {
      const nameErr = skillNameError(input.name ?? '')
      if (nameErr) throw new Error(nameErr)
      const descResult = validateSkillDescription(input.description ?? '')
      if (!descResult.ok) throw new Error(descResult.error)
      const contentErr = skillContentError(input.content)
      if (contentErr) throw new Error(contentErr)

      const normalizeIdList = (raw: readonly string[] | undefined, fieldName: string): string[] => {
        if (raw === undefined) return []
        const seen = new Set<string>()
        const out: string[] = []
        for (const entry of raw) {
          if (typeof entry !== 'string' || !entry.trim()) {
            throw new Error(`Invalid ${fieldName}: every attachment ID must be a non-empty string.`)
          }
          const trimmed = entry.trim()
          if (!seen.has(trimmed)) {
            seen.add(trimmed)
            out.push(trimmed)
          }
        }
        return out
      }

      const linkIds = normalizeIdList(input.attachmentIds, 'attachmentIds')
      const removeIds = normalizeIdList(input.removeAttachmentIds, 'removeAttachmentIds')
      const removeIdSet = new Set(removeIds)
      for (const id of linkIds) {
        if (removeIdSet.has(id)) {
          throw new Error(`Attachment "${id}" cannot appear in both attachmentIds and removeAttachmentIds.`)
        }
      }

      const now = input.now ?? Date.now()
      const sourceMessageId =
        typeof input.sourceMessageId === 'number' && Number.isFinite(input.sourceMessageId)
          ? Math.floor(input.sourceMessageId)
          : null
      const name = (input.name ?? '').trim()
      const description = descResult.description
      const content = input.content.trim()
      const normalizedKey = normalizeSkillNameKey(name)

      const loadAttachmentInTx = (attachmentId: string): { row: Record<string, unknown>; record: BotAttachmentRecord } | null => {
        const row = stmtGetAttachment.get(botId, attachmentId)
        if (!row) return null
        const msgIds = stmtListMessageIdsForAttachment
          .all(botId, attachmentId)
          .map((r) => Number(r.message_id))
        return { row, record: rowToAttachmentRecord(row, msgIds) }
      }

      return withTransaction(db, () => {
        const existingSkills = stmtListKnowledgeByKind.all(botId, 'skill').map(rowToKnowledgeItem)
        let existing: BotKnowledgeItem | null = null

        if (typeof input.id === 'number' && Number.isFinite(input.id)) {
          const targetId = Math.floor(input.id)
          existing = existingSkills.find((row) => row.id === targetId) ?? null
          if (!existing) {
            throw new Error(`Skill #${targetId} was not found for this bot.`)
          }
          const collision = existingSkills.find(
            (row) => row.id !== targetId && row.name !== null && normalizeSkillNameKey(row.name) === normalizedKey,
          )
          if (collision) {
            throw new Error(`A skill named "${name}" already exists.`)
          }
        } else {
          const duplicate = existingSkills.find(
            (row) => row.name !== null && normalizeSkillNameKey(row.name) === normalizedKey,
          )
          if (duplicate) {
            if (input.rejectDuplicateName) {
              throw new Error(`A skill named "${name}" already exists.`)
            }
            existing = duplicate
          }
        }

        const targetSkillId = existing?.id ?? null

        // Atomically validate all attachmentIds before mutating anything.
        const toLink: BotAttachmentRecord[] = []
        const alreadyLinked: BotAttachmentRecord[] = []
        for (const attachmentId of linkIds) {
          const found = loadAttachmentInTx(attachmentId)
          if (!found) {
            throw new Error(`Attachment "${attachmentId}" was not found for this bot.`)
          }
          const att = found.record
          if (att.knowledgeId !== null && att.knowledgeId !== undefined) {
            if (targetSkillId !== null && att.knowledgeId === targetSkillId) {
              alreadyLinked.push(att)
              continue
            }
            throw new Error(
              `Attachment "${attachmentId}" (${att.originalName}) is already linked to another skill (#${att.knowledgeId}).`,
            )
          }
          if (att.messageId !== null || (att.messageIds && att.messageIds.length > 0)) {
            throw new Error(
              `Attachment "${attachmentId}" (${att.originalName}) is owned by a chat message and cannot be moved to a skill. Create an unattached copy with bot_attachment_add(..., dedupe: false) first.`,
            )
          }
          toLink.push(att)
        }

        // Atomically validate all removeAttachmentIds before mutating anything.
        const toRemove: Array<{ row: Record<string, unknown>; record: BotAttachmentRecord }> = []
        for (const attachmentId of removeIds) {
          const found = loadAttachmentInTx(attachmentId)
          if (!found) {
            throw new Error(`Attachment "${attachmentId}" was not found for this bot.`)
          }
          const att = found.record
          if (targetSkillId === null || att.knowledgeId !== targetSkillId) {
            const label = existing?.name ? `"${existing.name}" (#${existing.id})` : `"${name}"`
            throw new Error(
              `Attachment "${attachmentId}" (${att.originalName}) is not linked to skill ${label}.`,
            )
          }
          toRemove.push(found)
        }

        // All validations succeeded — apply skill upsert and attachment mutations atomically.
        let item: BotKnowledgeItem
        let updated: boolean
        let metadataChanged: boolean

        if (existing) {
          updated = true
          metadataChanged =
            existing.name !== name || existing.description !== description || existing.content !== content
          const nextSourceId = sourceMessageId ?? existing.sourceMessageId
          const nextUpdatedAt = metadataChanged ? now : existing.updatedAt
          if (metadataChanged || nextSourceId !== existing.sourceMessageId) {
            stmtFtsDeleteKnowledge.run(existing.id, existing.content, existing.name, existing.description)
            stmtUpdateKnowledge.run(name, description, content, nextSourceId, nextUpdatedAt, now, existing.id)
            stmtFtsInsertKnowledge.run(existing.id, content, name, description)
          } else {
            stmtTouchKnowledge.run(now, existing.id)
          }
          item = {
            ...existing,
            name,
            description,
            content,
            sourceMessageId: nextSourceId,
            updatedAt: nextUpdatedAt,
            lastUsedAt: now,
          }
        } else {
          updated = false
          metadataChanged = true
          const res = stmtInsertKnowledge.run(
            botId,
            'skill',
            name,
            description,
            content,
            sourceMessageId,
            now,
            now,
            now,
          )
          const id = Number(res.lastInsertRowid)
          stmtFtsInsertKnowledge.run(id, content, name, description)
          item = {
            id,
            botId,
            kind: 'skill',
            name,
            description,
            content,
            sourceMessageId,
            createdAt: now,
            updatedAt: now,
            lastUsedAt: now,
          }
        }

        const linkedAttachments: BotAttachmentRecord[] = []
        for (const att of toLink) {
          stmtLinkAttachmentKnowledge.run(item.id, botId, att.id)
          linkedAttachments.push({ ...att, knowledgeId: item.id })
        }

        const removedAttachments: BotAttachmentRecord[] = []
        for (const entry of toRemove) {
          const seq = Number(entry.row.seq)
          stmtFtsDeleteAttachment.run(
            seq,
            String(entry.row.original_name ?? ''),
            String(entry.row.extracted_text ?? ''),
            String(entry.row.image_description ?? ''),
          )
          stmtDeleteAttachment.run(botId, entry.record.id)
          removedAttachments.push(entry.record)
        }

        return {
          item,
          updated,
          metadataChanged,
          linkedAttachments,
          alreadyLinkedAttachments: alreadyLinked,
          removedAttachments,
        }
      })
    },
    searchKnowledge(botId, options = {}) {
      const kind = options.kind
      if (kind !== undefined && !isValidBotKnowledgeKind(kind)) {
        throw new Error(`Invalid knowledge kind: ${String(kind)}`)
      }
      const limit = Math.max(1, Math.min(50, Math.floor(options.limit ?? 20)))
      const now = options.now ?? Date.now()
      const query = options.query?.trim() ?? ''
      const tagKeys = normalizeTagFilterKeys(options.tags)
      const shouldTouch = options.touch !== false

      let results: BotKnowledgeItem[]
      if (tagKeys.length > 0 && kind !== undefined && kind !== 'memory') {
        results = []
      } else if (query) {
        results = queryKnowledgeFts(botId, query, kind, limit, tagKeys)
      } else if (tagKeys.length > 0) {
        results = queryKnowledgeByTags(botId, tagKeys, limit)
      } else {
        results = attachMemoryTags(
          botId,
          (
            kind
              ? stmtListRecentKnowledgeByKind.all(botId, kind, limit)
              : stmtListRecentKnowledgeAll.all(botId, limit)
          ).map(rowToKnowledgeItem),
        )
      }

      if (shouldTouch && results.length > 0) {
        withTransaction(db, () => {
          for (const item of results) {
            stmtTouchKnowledge.run(now, item.id)
          }
        })
        results = results.map((item) => ({ ...item, lastUsedAt: now }))
      }
      return results
    },
    deleteKnowledge(botId, knowledgeId, kind) {
      if (!Number.isFinite(knowledgeId)) return null
      const id = Math.floor(knowledgeId)
      if (id <= 0) return null
      if (kind !== undefined && !isValidBotKnowledgeKind(kind)) {
        throw new Error(`Invalid knowledge kind: ${String(kind)}`)
      }
      return withTransaction(db, () => {
        const existing = kind
          ? stmtGetKnowledgeForBotAndKind.get(id, botId, kind)
          : stmtGetKnowledgeForBot.get(id, botId)
        if (!existing) return null
        cleanAttachmentFtsForKnowledge(botId, id)
        stmtFtsDeleteKnowledge.run(
          id,
          String(existing.content ?? ''),
          existing.name === null || existing.name === undefined ? null : String(existing.name),
          existing.description === null || existing.description === undefined ? null : String(existing.description),
        )
        stmtDeleteKnowledgeById.run(id)
        return rowToKnowledgeItem(existing)
      })
    },
    pruneKnowledge(botId, kind, maxItems = BOT_RULE_MAX_PER_BOT) {
      if (!isValidBotKnowledgeKind(kind)) {
        throw new Error(`Invalid knowledge kind: ${String(kind)}`)
      }
      return withTransaction(db, () => pruneKnowledgeInTx(botId, kind, maxItems))
    },
    addRule(botId, input) {
      const result = this.upsertKnowledge(botId, {
        kind: 'rule',
        content: input.content,
        sourceMessageId: input.sourceMessageId,
        now: input.now,
        maxRules: input.maxRules,
      })
      return {
        rule: knowledgeToRuleItem(result.item),
        updated: result.updated,
        pruned: result.pruned,
      }
    },
    updateRule(botId, input) {
      if (typeof input.id !== 'number' || !Number.isInteger(input.id) || input.id < 1) {
        throw new Error('Provide a valid positive integer rule id.')
      }
      const id = input.id
      const content = typeof input.content === 'string' ? input.content.trim() : ''
      if (!content) {
        throw new Error('Rule content must not be empty.')
      }
      const now = input.now ?? Date.now()
      const normalizedKey = normalizeRuleKey(content)

      return withTransaction(db, () => {
        const existingRow = stmtGetKnowledgeForBotAndKind.get(id, botId, 'rule')
        if (!existingRow) {
          throw new Error(`Rule #${id} was not found for this bot.`)
        }
        const existing = rowToKnowledgeItem(existingRow)

        if (normalizeRuleKey(existing.content) === normalizedKey) {
          return {
            rule: knowledgeToRuleItem(existing),
            updated: false,
            pruned: 0,
          }
        }

        const existingRows = stmtListKnowledgeByKind.all(botId, 'rule').map(rowToKnowledgeItem)
        const conflict = existingRows.find(
          (row) => row.id !== existing.id && normalizeRuleKey(row.content) === normalizedKey,
        )
        if (conflict) {
          const conflictErr = new Error(
            `Cannot update rule #${id}: another rule with matching content already exists as #${conflict.id}.`,
          ) as Error & { conflictRuleId?: number }
          conflictErr.conflictRuleId = conflict.id
          throw conflictErr
        }

        stmtFtsDeleteKnowledge.run(existing.id, existing.content, existing.name, existing.description)
        stmtUpdateKnowledge.run(null, null, content, existing.sourceMessageId, now, now, existing.id)
        stmtFtsInsertKnowledge.run(existing.id, content, null, null)

        return {
          rule: knowledgeToRuleItem({
            ...existing,
            name: null,
            description: null,
            content,
            updatedAt: now,
            lastUsedAt: now,
          }),
          updated: true,
          pruned: 0,
        }
      })
    },
    searchRules(botId, options = {}) {
      return this.searchKnowledge(botId, {
        kind: 'rule',
        query: options.query,
        limit: options.limit,
        now: options.now,
        touch: true,
      }).map(knowledgeToRuleItem)
    },
    listRulesForAgentsMd(botId) {
      return this.listKnowledgeForAgentsMd(botId).map(knowledgeToRuleItem)
    },
    listRules(botId) {
      return this.listKnowledge(botId, { kind: 'rule' }).map(knowledgeToRuleItem)
    },
    deleteRule(botId, ruleId) {
      const deleted = this.deleteKnowledge(botId, ruleId, 'rule')
      return deleted ? knowledgeToRuleItem(deleted) : null
    },
    pruneRules(botId, maxRules = BOT_RULE_MAX_PER_BOT) {
      return this.pruneKnowledge(botId, 'rule', maxRules)
    },
    getAlwaysAllowedTools(botId) {
      const rows = stmtListToolApprovals.all(botId)
      const allowed = new Set<string>()
      for (const row of rows) {
        if (String(row.policy ?? '') === 'always') {
          const toolName = String(row.tool_name ?? '').trim()
          if (toolName) allowed.add(toolName)
        }
      }
      return allowed
    },
    listToolApprovals(botId) {
      return stmtListToolApprovals.all(botId).map(rowToToolApprovalRecord)
    },
    setToolApproval(botId, toolName, policy, updatedAt = Date.now()) {
      const normalized = toolName.trim()
      if (!normalized) throw new Error('Tool name must not be empty.')
      stmtUpsertToolApproval.run(botId, normalized, policy, updatedAt)
    },
    deleteToolApproval(botId, toolName) {
      const res = stmtDeleteToolApproval.run(botId, toolName.trim())
      return Number(res.changes) > 0
    },
    clearToolApprovals(botId) {
      const res = stmtClearToolApprovals.run(botId)
      return Number(res.changes)
    },
    nextAttachmentSeq(_botId) {
      const seqRow = stmtNextAttachmentSeq.get()
      if (seqRow && seqRow.seq !== undefined && seqRow.seq !== null) {
        return Number(seqRow.seq) + 1
      }
      const maxRow = stmtMaxAttachmentSeq.get()
      return Number(maxRow?.max_seq ?? 0) + 1
    },
    insertAttachment(input) {
      return withTransaction(db, () => {
        const res = stmtInsertAttachment.run(
          input.id,
          input.botId,
          input.messageId ?? null,
          input.knowledgeId ?? null,
          input.storedName,
          input.storedPath,
          input.originalPath ?? null,
          input.originalName,
          input.mimeType,
          Math.max(0, Math.floor(input.sizeBytes)),
          validAttachmentKind(input.kind),
          validExtractionStatus(input.extractionStatus),
          input.extractionError ?? null,
          input.extractedText ?? '',
          input.imageDescription ?? '',
          input.contentHash ?? null,
          input.thumbnailPath ?? null,
          input.mediaDurationMs ?? null,
          input.mediaWidth ?? null,
          input.mediaHeight ?? null,
          input.createdAt,
        )
        const seq = Number(res.lastInsertRowid)
        stmtFtsInsertAttachment.run(
          seq,
          input.originalName,
          input.extractedText ?? '',
          input.imageDescription ?? '',
        )
        if (input.messageId !== null && input.messageId !== undefined) {
          stmtInsertMessageAttachment.run(input.botId, input.messageId, input.id, input.createdAt)
        }
        return {
          ...input,
          messageId: input.messageId ?? null,
          ...(input.messageId !== null && input.messageId !== undefined ? { messageIds: [input.messageId] } : {}),
          knowledgeId: input.knowledgeId ?? null,
          originalPath: input.originalPath ?? null,
          extractionError: input.extractionError ?? null,
          extractedText: input.extractedText ?? '',
          imageDescription: input.imageDescription ?? '',
          contentHash: input.contentHash ?? null,
          thumbnailPath: input.thumbnailPath ?? null,
          mediaDurationMs: input.mediaDurationMs ?? null,
          mediaWidth: input.mediaWidth ?? null,
          mediaHeight: input.mediaHeight ?? null,
        }
      })
    },
    linkAttachmentsToMessage(botId, attachmentIds, messageId, createdAt = Date.now()) {
      if (attachmentIds.length === 0) return
      withTransaction(db, () => {
        for (const attachmentId of attachmentIds) {
          const existing = stmtGetAttachment.get(botId, attachmentId)
          if (!existing) continue
          stmtInsertMessageAttachment.run(botId, messageId, attachmentId, createdAt)
          stmtLinkAttachmentMessage.run(messageId, botId, attachmentId)
        }
      })
    },
    linkAttachmentsToKnowledge(botId, attachmentIds, knowledgeId) {
      if (attachmentIds.length === 0) return
      withTransaction(db, () => {
        for (const attachmentId of attachmentIds) {
          stmtLinkAttachmentKnowledge.run(knowledgeId, botId, attachmentId)
        }
      })
    },
    listAttachmentsByKnowledge(botId, knowledgeId) {
      return stmtListAttachmentsByKnowledge.all(botId, knowledgeId).map((row) => rowToAttachmentRecord(row))
    },
    findAttachmentByHash(botId, contentHash) {
      const normalized = contentHash.trim().toLowerCase()
      if (!normalized) return null
      const row = stmtFindAttachmentByHash.get(botId, normalized)
      if (!row) return null
      const msgIds = stmtListMessageIdsForAttachment
        .all(botId, String(row.id))
        .map((r) => Number(r.message_id))
      return rowToAttachmentRecord(row, msgIds)
    },
    listAttachmentsMissingHash(botId, limit = 50) {
      const cap = Math.max(1, Math.min(500, Math.floor(limit)))
      return stmtListAttachmentsMissingHash.all(botId, cap).map((row) => rowToAttachmentRecord(row))
    },
    updateAttachmentHash(botId, attachmentId, contentHash) {
      const normalized = contentHash.trim().toLowerCase()
      if (!normalized) return null
      return withTransaction(db, () => {
        const existing = stmtGetAttachment.get(botId, attachmentId)
        if (!existing) return null
        stmtUpdateAttachmentHash.run(normalized, botId, attachmentId)
        const updated = stmtGetAttachment.get(botId, attachmentId)
        if (!updated) return null
        const msgIds = stmtListMessageIdsForAttachment
          .all(botId, attachmentId)
          .map((r) => Number(r.message_id))
        return rowToAttachmentRecord(updated, msgIds)
      })
    },
    updateAttachmentThumbnailAndMedia(botId, attachmentId, patch) {
      return withTransaction(db, () => {
        const existing = stmtGetAttachment.get(botId, attachmentId)
        if (!existing) return null
        const nextThumb =
          patch.thumbnailPath !== undefined
            ? patch.thumbnailPath
            : (existing.thumbnail_path as string | null) ?? null
        const nextDuration =
          patch.mediaDurationMs !== undefined
            ? patch.mediaDurationMs
            : optionalIntCol(existing.media_duration_ms)
        const nextWidth =
          patch.mediaWidth !== undefined
            ? patch.mediaWidth
            : optionalIntCol(existing.media_width)
        const nextHeight =
          patch.mediaHeight !== undefined
            ? patch.mediaHeight
            : optionalIntCol(existing.media_height)
        stmtUpdateAttachmentMedia.run(
          nextThumb,
          nextDuration,
          nextWidth,
          nextHeight,
          botId,
          attachmentId,
        )
        const updated = stmtGetAttachment.get(botId, attachmentId)
        if (!updated) return null
        const msgIds = stmtListMessageIdsForAttachment
          .all(botId, attachmentId)
          .map((r) => Number(r.message_id))
        return rowToAttachmentRecord(updated, msgIds)
      })
    },
    listAttachmentMessageIds(botId, attachmentId) {
      return stmtListMessageIdsForAttachment
        .all(botId, attachmentId)
        .map((r) => Number(r.message_id))
    },
    countAttachmentMessageRefs(botId, attachmentId) {
      const row = stmtCountMessageRefsForAttachment.get(botId, attachmentId)
      return Number(row?.count ?? 0)
    },
    updateAttachmentExtraction(botId, attachmentId, patch) {
      return withTransaction(db, () => {
        const existing = stmtGetAttachment.get(botId, attachmentId)
        if (!existing) return null
        const seq = Number(existing.seq)
        const prevOriginalName = String(existing.original_name ?? '')
        const prevExtracted = String(existing.extracted_text ?? '')
        const prevDescription = String(existing.image_description ?? '')
        const nextStatus = validExtractionStatus(patch.extractionStatus)
        const nextError = patch.extractionError !== undefined ? patch.extractionError : (existing.extraction_error as string | null)
        const nextExtracted = patch.extractedText !== undefined ? patch.extractedText : prevExtracted
        const nextDescription = patch.imageDescription !== undefined ? patch.imageDescription : prevDescription
        const ftsChanged = nextExtracted !== prevExtracted || nextDescription !== prevDescription
        if (ftsChanged) {
          stmtFtsDeleteAttachment.run(seq, prevOriginalName, prevExtracted, prevDescription)
        }
        stmtUpdateAttachmentExtraction.run(
          nextStatus,
          nextError ?? null,
          nextExtracted,
          nextDescription,
          botId,
          attachmentId,
        )
        if (ftsChanged) {
          stmtFtsInsertAttachment.run(seq, prevOriginalName, nextExtracted, nextDescription)
        }
        const updated = stmtGetAttachment.get(botId, attachmentId)
        if (!updated) return null
        const msgIds = stmtListMessageIdsForAttachment
          .all(botId, attachmentId)
          .map((r) => Number(r.message_id))
        return rowToAttachmentRecord(updated, msgIds)
      })
    },
    getAttachment(botId, attachmentId) {
      const row = stmtGetAttachment.get(botId, attachmentId)
      if (!row) return null
      const msgIds = stmtListMessageIdsForAttachment
        .all(botId, attachmentId)
        .map((r) => Number(r.message_id))
      return rowToAttachmentRecord(row, msgIds)
    },
    getAttachmentsByIds(botId, attachmentIds) {
      const uniqueIds = [...new Set(attachmentIds.filter((id) => typeof id === 'string' && id.trim().length > 0))]
      if (uniqueIds.length === 0) return []
      const placeholders = uniqueIds.map(() => '?').join(', ')
      const rows = db
        .prepare(`SELECT * FROM bot_attachments WHERE bot_id = ? AND id IN (${placeholders})`)
        .all(botId, ...uniqueIds)
      if (rows.length === 0) return []
      const refRows = db
        .prepare(
          `SELECT attachment_id, message_id FROM bot_message_attachments WHERE bot_id = ? AND attachment_id IN (${placeholders}) ORDER BY created_at ASC, message_id ASC`,
        )
        .all(botId, ...uniqueIds)
      const refsByAttId = new Map<string, number[]>()
      for (const ref of refRows) {
        const attId = String(ref.attachment_id)
        const list = refsByAttId.get(attId) ?? []
        list.push(Number(ref.message_id))
        refsByAttId.set(attId, list)
      }
      return rows.map((row) => rowToAttachmentRecord(row, refsByAttId.get(String(row.id)) ?? []))
    },
    listAttachments(botId) {
      const refRows = stmtListAllMessageRefsForBot.all(botId)
      const refsByAttId = new Map<string, number[]>()
      for (const ref of refRows) {
        const attId = String(ref.attachment_id)
        const list = refsByAttId.get(attId) ?? []
        list.push(Number(ref.message_id))
        refsByAttId.set(attId, list)
      }
      return stmtListAttachments
        .all(botId)
        .map((row) => rowToAttachmentRecord(row, refsByAttId.get(String(row.id)) ?? []))
    },
    deleteAttachment(botId, attachmentId) {
      return withTransaction(db, () => {
        const existing = stmtGetAttachment.get(botId, attachmentId)
        if (!existing) return null
        const seq = Number(existing.seq)
        const msgIds = stmtListMessageIdsForAttachment
          .all(botId, attachmentId)
          .map((r) => Number(r.message_id))
        stmtFtsDeleteAttachment.run(
          seq,
          String(existing.original_name ?? ''),
          String(existing.extracted_text ?? ''),
          String(existing.image_description ?? ''),
        )
        stmtDeleteAttachment.run(botId, attachmentId)
        return rowToAttachmentRecord(existing, msgIds)
      })
    },
    searchAttachments(botId, options) {
      const limit = Math.max(1, Math.min(50, Math.floor(options.limit ?? 10)))
      const trimmedQuery = typeof options.query === 'string' ? options.query.trim() : ''

      const timeClauses: string[] = []
      const timeParams: unknown[] = []
      if (typeof options.from === 'number' && Number.isFinite(options.from)) {
        timeClauses.push('a.created_at >= ?')
        timeParams.push(options.from)
      }
      if (typeof options.to === 'number' && Number.isFinite(options.to)) {
        timeClauses.push('a.created_at <= ?')
        timeParams.push(options.to)
      }

      const mapAttachmentHit = (row: Record<string, unknown>): BotAttachmentSearchHit => {
        const snippetRaw = typeof row.excerpt === 'string' && row.excerpt.trim() ? row.excerpt : ''
        const fallback =
          String(row.image_description ?? '').trim() ||
          String(row.extracted_text ?? '').trim() ||
          String(row.original_name ?? '')
        const excerptRaw = snippetRaw || fallback
        const excerpt = excerptRaw.length > 400 ? `${excerptRaw.slice(0, 399).trimEnd()}…` : excerptRaw
        return {
          attachmentId: String(row.id),
          name: String(row.original_name ?? ''),
          storedName: String(row.stored_name ?? ''),
          kind: validAttachmentKind(row.kind),
          mimeType: String(row.mime_type ?? 'application/octet-stream'),
          messageId: row.message_id === null || row.message_id === undefined ? null : Number(row.message_id),
          knowledgeId: row.knowledge_id === null || row.knowledge_id === undefined ? null : Number(row.knowledge_id),
          excerpt,
          rank: Number(row.rank ?? 0),
        }
      }

      if (trimmedQuery) {
        const queries = buildFtsQueries(trimmedQuery)
        if (!queries) return []
        const clauses = ['bot_attachments_fts MATCH ?', 'a.bot_id = ?', ...timeClauses]
        const sql = `
          SELECT
            a.id,
            a.original_name,
            a.stored_name,
            a.kind,
            a.mime_type,
            a.message_id,
            a.knowledge_id,
            a.extracted_text,
            a.image_description,
            bm25(bot_attachments_fts) AS rank,
            snippet(bot_attachments_fts, -1, '[', ']', '…', 24) AS excerpt
          FROM bot_attachments_fts
          JOIN bot_attachments a ON a.seq = bot_attachments_fts.rowid
          WHERE ${clauses.join(' AND ')}
          ORDER BY rank ASC, a.seq DESC
          LIMIT ?
        `
        const stmt = db.prepare(sql)
        let rows = stmt.all(queries.strict, botId, ...timeParams, limit)
        if (rows.length === 0 && queries.fallback) {
          rows = stmt.all(queries.fallback, botId, ...timeParams, limit)
        }
        return rows.map(mapAttachmentHit)
      }

      if (timeClauses.length === 0) return []

      const clauses = ['a.bot_id = ?', ...timeClauses]
      const sql = `
        SELECT
          a.id,
          a.original_name,
          a.stored_name,
          a.kind,
          a.mime_type,
          a.message_id,
          a.knowledge_id,
          a.extracted_text,
          a.image_description
        FROM bot_attachments a
        WHERE ${clauses.join(' AND ')}
        ORDER BY a.created_at DESC, a.seq DESC
        LIMIT ?
      `
      const rows = db.prepare(sql).all(botId, ...timeParams, limit)
      return rows.map(mapAttachmentHit)
    },
    verifyFtsIntegrity() {
      verifyBotsFtsIntegrity(db)
    },
    insertAiExchange(input, retention = {}) {
      return withTransaction(db, () => {
        const sanitizedHttpStatuses = parseHttpStatusesJson(JSON.stringify(input.httpStatuses))
        const sanitizedError =
          typeof input.error === 'string' && input.error.length > 0
            ? sanitizeNonLazyAffinityError(redact(input.error))
            : null
        stmtInsertAiExchange.run(
          input.id,
          input.botId,
          input.botName,
          input.sessionId,
          input.source,
          input.provider,
          input.model,
          input.api,
          input.reasoningLevel,
          input.status,
          Math.floor(input.createdAt),
          Math.floor(input.completedAt),
          Math.max(0, Math.round(input.durationMs)),
          JSON.stringify(sanitizedHttpStatuses),
          input.httpHeadersJson ?? null,
          input.canonicalContextJson,
          input.providerPayloadJson,
          input.responseJson,
          sanitizedError,
          Math.max(0, Math.floor(input.messageCount)),
          Math.max(0, Math.floor(input.toolCount)),
          Math.max(0, Math.floor(input.requestChars)),
          Math.max(0, Math.floor(input.responseChars)),
          Math.max(0, Math.floor(input.requestEstTokens)),
          Math.max(0, Math.floor(input.responseEstTokens)),
          input.triggerJson ?? null,
          input.traceId?.trim() || null,
          input.turnId?.trim() || null,
        )
        pruneAiExchangesInTx({
          botId: input.botId,
          maxPerBot: retention.maxPerBot,
          maxAgeMs: retention.maxAgeMs,
          now: retention.now ?? input.completedAt,
        })
        const row = stmtGetAiExchange.get(input.id)
        if (row) return rowToAiExchangeSummary(row)
        return {
          id: input.id,
          botId: input.botId,
          botName: input.botName || input.botId,
          sessionId: input.sessionId,
          source: input.source,
          provider: input.provider,
          model: input.model,
          api: input.api,
          reasoningLevel: input.reasoningLevel,
          status: input.status,
          createdAt: Math.floor(input.createdAt),
          completedAt: Math.floor(input.completedAt),
          durationMs: Math.max(0, Math.round(input.durationMs)),
          httpStatuses: sanitizedHttpStatuses,
          error: sanitizedError,
          messageCount: Math.max(0, Math.floor(input.messageCount)),
          toolCount: Math.max(0, Math.floor(input.toolCount)),
          requestChars: Math.max(0, Math.floor(input.requestChars)),
          responseChars: Math.max(0, Math.floor(input.responseChars)),
          requestEstTokens: Math.max(0, Math.floor(input.requestEstTokens)),
          responseEstTokens: Math.max(0, Math.floor(input.responseEstTokens)),
        }
      })
    },
    getAiExchange(exchangeId) {
      const id = exchangeId.trim()
      if (!id) return null
      const row = stmtGetAiExchange.get(id)
      return row ? rowToAiExchangeDetail(row) : null
    },
    getLatestChatAiExchangeContext(botId, sessionId = null) {
      const id = botId.trim()
      if (!id) return null
      const row = stmtGetLatestChatAiExchangeContext.get(id)
      if (!row) return null
      const rowSessionId =
        typeof row.session_id === 'string' && row.session_id.trim() ? row.session_id.trim() : null
      const expectedSessionId = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : null
      if (expectedSessionId && rowSessionId && rowSessionId !== expectedSessionId) {
        return null
      }
      return {
        sessionId: rowSessionId,
        canonicalContext: parseNullableJson(row.canonical_context_json),
        providerPayload: parseNullableJson(row.provider_payload_json),
      }
    },
    listAiExchangeSummaries(options = {}) {
      const limit = Math.max(1, Math.min(1000, Math.floor(options.limit ?? 1000)))
      const filterBotId = typeof options.botId === 'string' && options.botId.trim() ? options.botId.trim() : null
      const rows = filterBotId
        ? stmtListAiExchangeSummariesByBot.all(filterBotId, limit)
        : stmtListAiExchangeSummariesAll.all(limit)
      return rows.map(rowToAiExchangeSummary)
    },
    pruneAiExchanges(options = {}) {
      return withTransaction(db, () => pruneAiExchangesInTx(options))
    },
    clearAiExchanges(botId) {
      const filterBotId = typeof botId === 'string' && botId.trim() ? botId.trim() : null
      const res = filterBotId ? stmtClearAiExchangesByBot.run(filterBotId) : stmtClearAiExchangesAll.run()
      return Number(res.changes)
    },
    createRoutine(input) {
      stmtInsertRoutine.run(
        input.id,
        input.botId,
        input.name,
        input.instructions,
        input.scheduleKind,
        input.runAt,
        input.cronExpression,
        input.enabled === false ? 0 : 1,
        input.nextRunAt,
        Math.floor(input.createdAt),
        Math.floor(input.updatedAt),
      )
      const row = stmtGetRoutine.get(input.id)
      if (!row) throw new Error(`Failed to load created routine ${input.id}`)
      return rowToRoutineRecord(row)
    },
    getRoutine(routineId) {
      const id = routineId.trim()
      if (!id) return null
      const row = stmtGetRoutine.get(id)
      return row ? rowToRoutineRecord(row) : null
    },
    getRoutineForBot(botId, routineId) {
      const id = routineId.trim()
      if (!id || !botId.trim()) return null
      const row = stmtGetRoutineForBot.get(botId, id)
      return row ? rowToRoutineRecord(row) : null
    },
    listRoutinesForBot(botId) {
      return stmtListRoutinesForBot.all(botId).map(rowToRoutineRecord)
    },
    listAllRoutines() {
      return stmtListAllRoutines.all().map(rowToRoutineRecord)
    },
    listEnabledRoutines() {
      return stmtListEnabledRoutines.all().map(rowToRoutineRecord)
    },
    countRoutinesForBot(botId) {
      const row = stmtCountRoutinesForBot.get(botId) as { count?: unknown } | undefined
      return Number(row?.count ?? 0) || 0
    },
    updateRoutine(routineId, patch) {
      const existingRow = stmtGetRoutine.get(routineId)
      if (!existingRow) return null
      const existing = rowToRoutineRecord(existingRow)
      stmtUpdateRoutine.run(
        patch.name ?? existing.name,
        patch.instructions ?? existing.instructions,
        patch.scheduleKind ?? existing.scheduleKind,
        patch.runAt !== undefined ? patch.runAt : existing.runAt,
        patch.cronExpression !== undefined ? patch.cronExpression : existing.cronExpression,
        patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled ? 1 : 0,
        patch.nextRunAt !== undefined ? patch.nextRunAt : existing.nextRunAt,
        patch.completedAt !== undefined ? patch.completedAt : existing.completedAt,
        patch.failedAt !== undefined ? patch.failedAt : existing.failedAt,
        patch.lastRunAt !== undefined ? patch.lastRunAt : existing.lastRunAt,
        patch.lastRunStatus !== undefined ? patch.lastRunStatus : existing.lastRunStatus,
        patch.lastRunError !== undefined ? patch.lastRunError : existing.lastRunError,
        patch.lastRunSummary !== undefined ? patch.lastRunSummary : existing.lastRunSummary,
        patch.scheduleRevision !== undefined ? patch.scheduleRevision : existing.scheduleRevision,
        Math.floor(patch.updatedAt),
        routineId,
      )
      const updated = stmtGetRoutine.get(routineId)
      return updated ? rowToRoutineRecord(updated) : null
    },
    deleteRoutine(routineId) {
      const existingRow = stmtGetRoutine.get(routineId)
      if (!existingRow) return null
      const existing = rowToRoutineRecord(existingRow)
      stmtDeleteRoutine.run(routineId)
      return existing
    },
    createRoutineRun(input) {
      stmtInsertRoutineRun.run(
        input.id,
        input.routineId,
        Math.floor(input.scheduledFor),
        Math.max(1, Math.floor(input.attempt)),
        Math.max(1, Math.floor(input.maxAttempts)),
        input.status,
        input.triggerKind,
        input.retryable === undefined || input.retryable === null ? null : input.retryable ? 1 : 0,
        input.summary ?? null,
        input.error ?? null,
        Math.floor(input.startedAt),
        input.finishedAt === undefined || input.finishedAt === null ? null : Math.floor(input.finishedAt),
        input.traceId?.trim() || input.lineage?.traceId?.trim() || null,
        input.lineage ? JSON.stringify(input.lineage) : null,
      )
      const row = stmtGetRoutineRun.get(input.id)
      if (!row) throw new Error(`Failed to load created routine run ${input.id}`)
      return rowToRoutineRun(row)
    },
    getRoutineRun(runId) {
      const id = runId.trim()
      if (!id) return null
      const row = stmtGetRoutineRun.get(id)
      return row ? rowToRoutineRun(row) : null
    },
    getRoutineRunByOccurrence(routineId, scheduledFor, attempt) {
      const row = stmtGetRoutineRunByOccurrence.get(routineId, Math.floor(scheduledFor), Math.floor(attempt))
      return row ? rowToRoutineRun(row) : null
    },
    listRunningRoutineRuns() {
      return stmtListRunningRoutineRuns.all().map(rowToRoutineRun)
    },
    listRoutineRuns(routineId, limit = 100) {
      const cap = Math.max(1, Math.min(500, Math.floor(limit)))
      return stmtListRoutineRuns.all(routineId, cap).map(rowToRoutineRun)
    },
    getActiveRoutineRun(routineId) {
      const row = stmtGetActiveRoutineRun.get(routineId)
      return row ? rowToRoutineRun(row) : null
    },
    updateRoutineRun(runId, patch) {
      const existingRow = stmtGetRoutineRun.get(runId)
      if (!existingRow) return null
      const existing = rowToRoutineRun(existingRow)
      const nextRetryable = patch.retryable !== undefined ? patch.retryable : existing.retryable
      stmtUpdateRoutineRun.run(
        patch.status ?? existing.status,
        nextRetryable === null ? null : nextRetryable ? 1 : 0,
        patch.summary !== undefined ? patch.summary : existing.summary,
        patch.error !== undefined ? patch.error : existing.error,
        patch.finishedAt !== undefined ? patch.finishedAt : existing.finishedAt,
        runId,
      )
      const updated = stmtGetRoutineRun.get(runId)
      return updated ? rowToRoutineRun(updated) : null
    },
    pruneRoutineRuns(routineId, options = {}) {
      const now = Math.floor(options.now ?? Date.now())
      const maxPerRoutine = Math.max(1, Math.floor(options.maxPerRoutine ?? ROUTINE_RUN_RETENTION_MAX_PER_ROUTINE))
      const maxAgeMs = Math.max(0, Math.floor(options.maxAgeMs ?? ROUTINE_RUN_RETENTION_MAX_AGE_MS))
      return withTransaction(db, () => {
        let removed = 0
        if (maxAgeMs > 0) {
          removed += Number(stmtPruneRoutineRunsByAge.run(routineId, now - maxAgeMs).changes)
        }
        removed += Number(stmtPruneRoutineRunsByCount.run(routineId, routineId, maxPerRoutine).changes)
        return removed
      })
    },
    hasOlderMessages(botId, beforeMessageId) {
      if (!Number.isInteger(beforeMessageId) || beforeMessageId <= 0) return false
      return Boolean(stmtHasOlderMessage.get(botId, beforeMessageId))
    },
    hasNewerMessages(botId, afterMessageId) {
      if (!Number.isInteger(afterMessageId) || afterMessageId <= 0) return false
      return Boolean(stmtHasNewerMessage.get(botId, afterMessageId))
    },
    findPathOnlyAttachmentMime(botId, resolvedPath) {
      const rows = stmtListPathAttachmentCandidates.all(botId)
      for (const row of rows) {
        const parsed = parsePersistedItem({
          id: Number(row.id),
          payload: String(row.payload ?? ''),
          at: Number(row.at ?? 0),
        })
        if (
          !parsed ||
          (parsed.kind !== 'user' && parsed.kind !== 'assistant' && parsed.kind !== 'outgoing_bot_message') ||
          !parsed.attachments?.length
        ) {
          continue
        }
        for (const att of parsed.attachments) {
          if (!att.attachmentId && att.path && path.resolve(att.path) === resolvedPath) {
            return att.mimeType ?? ''
          }
        }
      }
      return null
    },
    hydrateTranscriptPage(botId, options = {}) {
      const limit = clampTranscriptPageLimit(options.limit)
      const hydrateAscendingRows = (
        ascendingRows: BotMessageRow[],
        hasMore: boolean,
        hasNewer: boolean,
      ): HydratedTranscriptPage => {
        if (ascendingRows.length === 0) {
          return {
            transcript: EMPTY_TRANSCRIPT,
            rowIds: new Map(),
            page: { ...EMPTY_BOT_TRANSCRIPT_PAGE_META, hasMore, hasNewer },
          }
        }
        const items: AgentTranscriptItem[] = []
        const rowIds = new Map<number, number>()
        for (const row of ascendingRows) {
          const parsed = parsePersistedItem(row)
          if (!parsed) continue
          rowIds.set(items.length, row.id)
          items.push(parsed.kind === 'tool' ? projectLegacyAntigravityToolItem(parsed) : parsed)
        }
        const sanitized = sanitizePersistedTranscript({ items, busy: false })
        let finalItems: AgentTranscriptItem[] | null = null
        for (let i = 0; i < items.length; i++) {
          const rawItem = items[i]
          const cleanItem = sanitized.items[i]
          if (
            rawItem?.kind === 'notice' &&
            cleanItem?.kind === 'notice' &&
            rawItem.text !== cleanItem.text
          ) {
            const rowId = rowIds.get(i)
            if (rowId !== undefined) {
              // When newer pages exist outside this slice, verify against SQLite whether
              // a matching terminal notice follows right after this page boundary.
              if (hasNewer && isCompactionStartNotice(rawItem)) {
                const checked = normalizeLegacyNoticeItem(botId, rowId, rawItem)
                if (checked === rawItem) {
                  if (!finalItems) finalItems = [...sanitized.items]
                  finalItems[i] = rawItem
                  continue
                }
              }
              try {
                const { role, kind, toolName } = classifyTranscriptItem(cleanItem)
                const at = cleanItem.at ?? rawItem.at ?? Date.now()
                stmtUpdateMessage.run(role, kind, toolName, JSON.stringify(cleanItem), '', at, rowId)
              } catch {
                // Best-effort legacy row normalization; keep the sanitized transcript in memory.
              }
            }
          }
        }
        const transcript: AgentTranscript = finalItems ? { ...sanitized, items: finalItems } : sanitized
        return {
          transcript,
          rowIds,
          page: {
            hasMore,
            hasNewer,
            oldestMessageId: ascendingRows[0].id,
            newestMessageId: ascendingRows[ascendingRows.length - 1].id,
            loadedCount: transcript.items.length,
          },
        }
      }

      if (options.beforeMessageId !== undefined) {
        const beforeId = Math.floor(options.beforeMessageId)
        if (!Number.isSafeInteger(beforeId) || beforeId <= 0) {
          return {
            transcript: EMPTY_TRANSCRIPT,
            rowIds: new Map(),
            page: { ...EMPTY_BOT_TRANSCRIPT_PAGE_META },
          }
        }
        const rowsDesc = stmtListOlderMessages.all(botId, beforeId, limit + 1).map(rowToMessageRow)
        const hasMore = rowsDesc.length > limit
        const sliceDesc = hasMore ? rowsDesc.slice(0, limit) : rowsDesc
        const ascending = sliceDesc.reverse()
        const hasNewer =
          ascending.length > 0 ? Boolean(stmtHasNewerMessage.get(botId, ascending[ascending.length - 1].id)) : false
        return hydrateAscendingRows(ascending, hasMore, hasNewer)
      }

      const rowsDesc = stmtListLatestMessages.all(botId, limit + 1).map(rowToMessageRow)
      const hasMore = rowsDesc.length > limit
      const sliceDesc = hasMore ? rowsDesc.slice(0, limit) : rowsDesc
      const ascending = sliceDesc.reverse()
      return hydrateAscendingRows(ascending, hasMore, false)
    },
    hydrateTranscriptAround(botId, messageId, options = {}) {
      const targetId = Math.floor(messageId)
      if (!Number.isSafeInteger(targetId) || targetId <= 0) return null
      if (!stmtGetMessageForBot.get(targetId, botId)) return null

      const limit = clampTranscriptPageLimit(options.limit)
      const initialAfterBudget = Math.floor(limit / 2)

      const newerProbe = stmtListMessagesAfter.all(botId, targetId, Math.max(1, initialAfterBudget + 1)).map(rowToMessageRow)
      let hasNewer = newerProbe.length > initialAfterBudget
      let newerRows = initialAfterBudget > 0 ? newerProbe.slice(0, initialAfterBudget) : []

      const beforeBudget = Math.max(1, limit - newerRows.length)
      const olderDescAll = stmtListMessagesAtOrBefore.all(botId, targetId, beforeBudget + 1).map(rowToMessageRow)
      const hasMore = olderDescAll.length > beforeBudget
      const olderRows = (hasMore ? olderDescAll.slice(0, beforeBudget) : olderDescAll).reverse()

      const remainingForNewer = limit - olderRows.length - newerRows.length
      if (remainingForNewer > 0 && hasNewer) {
        const expandedNewerBudget = newerRows.length + remainingForNewer
        const expandedNewer = stmtListMessagesAfter.all(botId, targetId, expandedNewerBudget + 1).map(rowToMessageRow)
        hasNewer = expandedNewer.length > expandedNewerBudget
        newerRows = expandedNewer.slice(0, expandedNewerBudget)
      }

      const combined = [...olderRows, ...newerRows]
      if (combined.length === 0) return null

      const items: AgentTranscriptItem[] = []
      const rowIds = new Map<number, number>()
      for (const row of combined) {
        const parsed = parsePersistedItem(row)
        if (!parsed) continue
        rowIds.set(items.length, row.id)
        items.push(parsed.kind === 'tool' ? projectLegacyAntigravityToolItem(parsed) : parsed)
      }
      const sanitized = sanitizePersistedTranscript({ items, busy: false })
      let finalItems: AgentTranscriptItem[] | null = null
      for (let i = 0; i < items.length; i++) {
        const rawItem = items[i]
        const cleanItem = sanitized.items[i]
        if (
          rawItem?.kind === 'notice' &&
          cleanItem?.kind === 'notice' &&
          rawItem.text !== cleanItem.text
        ) {
          const rowId = rowIds.get(i)
          if (rowId !== undefined) {
            if (hasNewer && isCompactionStartNotice(rawItem)) {
              const checked = normalizeLegacyNoticeItem(botId, rowId, rawItem)
              if (checked === rawItem) {
                if (!finalItems) finalItems = [...sanitized.items]
                finalItems[i] = rawItem
                continue
              }
            }
            try {
              const { role, kind, toolName } = classifyTranscriptItem(cleanItem)
              const at = cleanItem.at ?? rawItem.at ?? Date.now()
              stmtUpdateMessage.run(role, kind, toolName, JSON.stringify(cleanItem), '', at, rowId)
            } catch {
              // Best-effort legacy row normalization.
            }
          }
        }
      }
      const transcript: AgentTranscript = finalItems ? { ...sanitized, items: finalItems } : sanitized
      return {
        transcript,
        rowIds,
        page: {
          hasMore,
          hasNewer,
          oldestMessageId: combined[0].id,
          newestMessageId: combined[combined.length - 1].id,
          loadedCount: transcript.items.length,
        },
      }
    },
    hydrateTranscript(botId, options = {}) {
      return this.hydrateTranscriptPage(botId, options)
    },
    appendTeamEvent<T extends BotTeamEventType>(input: {
      teamId: string
      type: T
      actorBotId: string
      payload: BotTeamPayloadMap[T]
      at?: number
    }): Extract<BotTeamEvent, { type: T }> {
      const at = typeof input.at === 'number' && Number.isFinite(input.at) ? Math.floor(input.at) : Date.now()
      return withTransaction(
        db,
        () =>
          appendTeamEventInTx({
            teamId: input.teamId,
            type: input.type,
            actorBotId: input.actorBotId,
            payload: input.payload,
            at,
          }),
        'IMMEDIATE',
      )
    },
    getTeamEvent(teamId, seq) {
      if (!Number.isSafeInteger(seq) || seq <= 0) return null
      const row = stmtGetTeamEvent.get(teamId, seq)
      return row ? rowToTeamEvent(row) : null
    },
    getTeamLatestSeq(teamId) {
      const row = stmtTeamLatestSeq.get(teamId)
      return Number(row?.max_seq ?? 0)
    },
    getTeamCursor(teamId, botId) {
      const row = stmtGetTeamCursor.get(teamId, botId)
      return row ? rowToTeamCursor(row) : null
    },
    listTeamCursors(teamId) {
      return stmtListTeamCursors.all(teamId).map(rowToTeamCursor)
    },
    setTeamCursor(teamId, botId, seq, updatedAt = Date.now()) {
      const safeSeq = Math.max(0, Math.floor(seq))
      const safeAt = Number.isFinite(updatedAt) ? Math.floor(updatedAt) : Date.now()
      return withTransaction(
        db,
        () => {
          stmtUpsertTeamCursorMonotonic.run(teamId, botId, safeSeq, safeAt)
          const row = stmtGetTeamCursor.get(teamId, botId)
          return row
            ? rowToTeamCursor(row)
            : { teamId, botId, lastSeenSeq: safeSeq, updatedAt: safeAt }
        },
        'IMMEDIATE',
      )
    },
    consumeTeamEvents(teamId, botId, options = {}) {
      const limit = clampTeamReadLimit(options.limit)
      const nowMs = typeof options.now === 'number' && Number.isFinite(options.now) ? Math.floor(options.now) : Date.now()
      const maxBatchChars =
        typeof options.maxBatchChars === 'number' && Number.isFinite(options.maxBatchChars) && options.maxBatchChars > 0
          ? Math.floor(options.maxBatchChars)
          : undefined
      const currentNameById = options.currentNameById ?? new Map<string, string>()
      return withTransaction(
        db,
        () => {
          const cursorRow = stmtGetTeamCursor.get(teamId, botId)
          const previousHighWaterMark = cursorRow ? Number(cursorRow.last_seen_seq ?? 0) : 0
          const latestRow = stmtTeamLatestSeq.get(teamId)
          const latestSeq = Number(latestRow?.max_seq ?? 0)
          const fetched = stmtListTeamEventsAfter
            .all(teamId, previousHighWaterMark, limit + 1)
            .map(rowToTeamEvent)
          const candidates = fetched.length > limit ? fetched.slice(0, limit) : fetched
          let events: BotTeamEvent[]
          if (maxBatchChars !== undefined && candidates.length > 0) {
            events = []
            let usedChars = 0
            for (const ev of candidates) {
              const formatted = formatTeamEventForReadTool(ev, currentNameById, {
                maxChars: maxBatchChars,
              })
              const evChars = formatted.rendered.length
              if (events.length > 0 && usedChars + evChars > maxBatchChars) {
                break
              }
              events.push(ev)
              usedChars += evChars
            }
          } else {
            events = candidates
          }
          const hasMore = fetched.length > events.length
          const highWaterMark = events.length > 0 ? events[events.length - 1].seq : previousHighWaterMark
          // Monotonically advance cursor to highest returned event seq (never backward, never beyond batch).
          stmtUpsertTeamCursorMonotonic.run(teamId, botId, highWaterMark, nowMs)
          return {
            teamId,
            botId,
            events,
            previousHighWaterMark,
            highWaterMark,
            latestSeq,
            hasMore,
          }
        },
        'IMMEDIATE',
      )
    },
    searchTeamEvents(teamId, options) {
      const limit = clampTeamSearchLimit(options.limit)
      const query = typeof options.query === 'string' ? options.query.trim() : ''
      const types = options.types?.filter((t): t is BotTeamEventType => isValidBotTeamEventType(t)) ?? []
      const afterSeq =
        typeof options.afterSeq === 'number' && Number.isSafeInteger(options.afterSeq) && options.afterSeq >= 0
          ? options.afterSeq
          : undefined
      const beforeSeq =
        typeof options.beforeSeq === 'number' && Number.isSafeInteger(options.beforeSeq) && options.beforeSeq > 0
          ? options.beforeSeq
          : undefined
      const replyToSeq =
        typeof options.replyToSeq === 'number' && Number.isSafeInteger(options.replyToSeq) && options.replyToSeq > 0
          ? options.replyToSeq
          : undefined
      const currentNameById = options.currentNameById ?? new Map<string, string>()

      const matchesIdentityFilter = (
        targetBotId: string | undefined,
        rawFilter: string | undefined,
        evBotId: string | null | undefined,
        evNameSnapshot: string | null | undefined,
      ): boolean => {
        if (targetBotId) {
          return Boolean(evBotId && evBotId === targetBotId)
        }
        if (!rawFilter) return true
        const needle = rawFilter.trim().replace(/^@/, '').replace(/^"(.*)"$/, '$1').trim().toLowerCase()
        if (!needle) return true
        const slugNeedle = deriveBotNameSlug(needle) ?? needle
        if (evBotId && evBotId.toLowerCase() === needle) return true
        if (evNameSnapshot) {
          if (evNameSnapshot.trim().toLowerCase() === needle) return true
          const snapSlug = deriveBotNameSlug(evNameSnapshot)
          if (snapSlug && snapSlug === slugNeedle) return true
        }
        if (evBotId) {
          const liveName = currentNameById.get(evBotId)
          if (liveName) {
            if (liveName.trim().toLowerCase() === needle) return true
            const liveSlug = deriveBotNameSlug(liveName)
            if (liveSlug && liveSlug === slugNeedle) return true
          }
        }
        return false
      }

      const matchesPostFilters = (ev: BotTeamEvent): boolean => {
        if (replyToSeq !== undefined) {
          if (ev.type !== 'message.posted' || ev.payload.replyToSeq !== replyToSeq) return false
        }
        if (options.actorBotId || options.actorRaw) {
          let actorSnap: string | undefined
          if (ev.type === 'message.posted') actorSnap = ev.payload.senderNameAtSend
          else if (ev.type === 'bot.turn.settled') actorSnap = ev.payload.botNameAtSend
          else if (ev.type === 'bot.joined' || ev.type === 'bot.left') actorSnap = ev.payload.botName
          else if (ev.type === 'bot.renamed') actorSnap = ev.payload.newName
          else if (ev.type === 'team.created') actorSnap = ev.payload.leaderName
          const actorMatched =
            matchesIdentityFilter(options.actorBotId, options.actorRaw, ev.actorBotId, actorSnap) ||
            (ev.type === 'bot.renamed' &&
              matchesIdentityFilter(options.actorBotId, options.actorRaw, ev.payload.botId, ev.payload.previousName))
          if (!actorMatched) return false
        }
        if (options.mentionAllOnly) {
          if (ev.type !== 'message.posted' || ev.payload.mentionAll !== true) return false
        } else if (options.mentionBotId || options.mentionRaw) {
          if (ev.type !== 'message.posted') return false
          const mentions = resolveTeamEventMentionsForDisplay(ev.payload)
          const anyMentionMatched = mentions.some((m) =>
            matchesIdentityFilter(options.mentionBotId, options.mentionRaw, m.botId, m.nameAtSend),
          )
          if (!anyMentionMatched) return false
        }
        return true
      }

      const baseClauses: string[] = ['e.team_id = ?']
      const baseParams: unknown[] = [teamId]
      if (types.length > 0) {
        baseClauses.push(`e.type IN (${types.map(() => '?').join(', ')})`)
        baseParams.push(...types)
      }
      if (afterSeq !== undefined) {
        baseClauses.push('e.seq > ?')
        baseParams.push(afterSeq)
      }
      if (beforeSeq !== undefined) {
        baseClauses.push('e.seq < ?')
        baseParams.push(beforeSeq)
      }

      if (query) {
        const ftsQueries = buildFtsQueries(query)
        if (!ftsQueries) return []
        const clauses = ['bot_team_events_fts MATCH ?', ...baseClauses]
        const sql = `
          SELECT
            e.team_id,
            e.seq,
            e.type,
            e.actor_bot_id,
            e.payload,
            e.at,
            bm25(bot_team_events_fts) AS rank,
            snippet(bot_team_events_fts, 0, '[', ']', '…', 24) AS excerpt
          FROM bot_team_events_fts
          JOIN bot_team_events e ON e.rowid = bot_team_events_fts.rowid
          WHERE ${clauses.join(' AND ')}
          ORDER BY rank ASC, e.seq DESC
        `
        const stmt = db.prepare(sql)
        const hits: Array<{ event: BotTeamEvent; rank: number | null; excerpt: string }> = []
        const seenSeqs = new Set<number>()
        const queryCandidates = ftsQueries.fallback
          ? [ftsQueries.strict, ftsQueries.fallback]
          : [ftsQueries.strict]
        for (const ftsQuery of queryCandidates) {
          let rows: Array<Record<string, unknown>>
          try {
            rows = stmt.all(ftsQuery, ...baseParams)
          } catch {
            continue
          }
          for (const row of rows) {
            const ev = rowToTeamEvent(row)
            if (seenSeqs.has(ev.seq)) continue
            if (!matchesPostFilters(ev)) continue
            seenSeqs.add(ev.seq)
            hits.push({
              event: ev,
              rank: typeof row.rank === 'number' ? row.rank : Number(row.rank ?? 0),
              excerpt: String(row.excerpt ?? ''),
            })
            if (hits.length >= limit) return hits
          }
          if (hits.length > 0) break
        }
        return hits
      }

      const sql = `
        SELECT e.team_id, e.seq, e.type, e.actor_bot_id, e.payload, e.at
        FROM bot_team_events e
        WHERE ${baseClauses.join(' AND ')}
        ORDER BY e.seq DESC
      `
      const rows = db.prepare(sql).all(...baseParams)
      const hits: Array<{ event: BotTeamEvent; rank: number | null; excerpt: string }> = []
      for (const row of rows) {
        const ev = rowToTeamEvent(row)
        if (!matchesPostFilters(ev)) continue
        const preview = formatTeamEventForReadTool(ev, currentNameById, { maxChars: 240 })
        hits.push({
          event: ev,
          rank: null,
          excerpt: preview.returnedContent || preview.rendered,
        })
        if (hits.length >= limit) break
      }
      return hits
    },
    findTeamResponseEvidenceForTurn(input) {
      if (!input.targetTurnId) return null
      // 1. Check persisted `message.posted` reply in the same team tied to exact `targetTurnId`.
      const teamRows = stmtListTeamMessagesAfterByActor.all(
        input.teamId,
        input.teamSeq,
        input.targetBotId,
      )
      for (const row of teamRows) {
        const ev = rowToTeamEvent(row)
        if (
          ev.type === 'message.posted' &&
          ev.payload.replyToSeq === input.teamSeq &&
          ev.payload.sourceTurnId === input.targetTurnId
        ) {
          return {
            outcome: 'replied',
            responseTeamSeq: ev.seq,
            at: ev.at,
          }
        }
      }

      // 2. Check persisted `respond_to_team_message` / legacy `respond_to_channel_message` tool call result in `bot_messages`.
      const startMsgId =
        input.targetMessageId && /^\d+$/.test(input.targetMessageId) ? Number(input.targetMessageId) : 0
      const nextUserRow =
        startMsgId > 0 ? stmtNextUserMessageIdAfter.get(input.targetBotId, startMsgId) : undefined
      const endExclusiveId =
        nextUserRow && typeof nextUserRow.id === 'number' ? nextUserRow.id : Number.MAX_SAFE_INTEGER

      const toolRows = stmtListRespondTeamToolMessages.all(input.targetBotId, startMsgId)
      for (const row of toolRows) {
        const msgId = Number(row.id)
        let parsed: Record<string, unknown> | null = null
        try {
          parsed = JSON.parse(String(row.payload ?? '{}')) as Record<string, unknown>
        } catch {
          continue
        }
        if (!parsed || parsed.status !== 'done') continue

        // Prefer exact structured `teamResponse` (or pre-v33 `channelResponse`) metadata carrying `turnId`.
        const meta = parseTeamResponseMeta(
          parsed.teamResponse ?? parsed.channelResponse ?? parsed.resultDetails ?? parsed.details,
        )
        if (meta) {
          if (meta.turnId) {
            if (meta.turnId !== input.targetTurnId) continue
            if (meta.teamId !== input.teamId) continue
            if (meta.teamSeq !== input.teamSeq) continue
            return {
              outcome: meta.mode,
              ...(meta.responseTeamSeq !== undefined ? { responseTeamSeq: meta.responseTeamSeq } : {}),
              at: Number(row.at ?? 0),
            }
          }
          // Fallback when a row has `responded: true` without `turnId`: must lie strictly within this turn's message window.
          if (startMsgId > 0 && msgId > startMsgId && msgId < endExclusiveId) {
            if (meta.teamId !== input.teamId) continue
            if (meta.teamSeq !== input.teamSeq) continue
            return {
              outcome: meta.mode,
              ...(meta.responseTeamSeq !== undefined ? { responseTeamSeq: meta.responseTeamSeq } : {}),
              at: Number(row.at ?? 0),
            }
          }
        }
      }
      return null
    },
    listTeamEventsPage(teamId, options = {}) {
      const limit = clampTeamUiLimit(options.limit)
      const filter: BotTeamEventFilter =
        options.filter === 'messages' || options.filter === 'lifecycle' ? options.filter : 'all'
      const query = typeof options.query === 'string' ? options.query.trim() : ''
      const beforeSeq =
        typeof options.beforeSeq === 'number' && Number.isSafeInteger(options.beforeSeq) && options.beforeSeq > 0
          ? options.beforeSeq
          : undefined
      const latestSeq = Number(stmtTeamLatestSeq.get(teamId)?.max_seq ?? 0)
      const totalEvents = Number(stmtCountTeamEvents.get(teamId)?.count ?? 0)

      let descEvents: BotTeamEvent[]
      let hasMore: boolean
      if (filter === 'all' && !query) {
        const rawRows =
          beforeSeq !== undefined
            ? stmtListTeamEventsBefore.all(teamId, beforeSeq, limit + 1)
            : stmtListTeamEventsLatest.all(teamId, limit + 1)
        hasMore = rawRows.length > limit
        descEvents = (hasMore ? rawRows.slice(0, limit) : rawRows).map(rowToTeamEvent)
      } else {
        const rawRows =
          beforeSeq !== undefined
            ? stmtListTeamEventsBeforeAllDesc.all(teamId, beforeSeq)
            : stmtListTeamEventsAllDesc.all(teamId)
        const currentNameById = options.currentNameById ?? new Map<string, string>()
        const matched: BotTeamEvent[] = []
        hasMore = false
        for (const row of rawRows) {
          const ev = rowToTeamEvent(row)
          if (!matchesTeamEventFilter(ev, filter)) continue
          if (query && !matchesTeamEventSearch(ev, query, currentNameById)) continue
          if (matched.length >= limit) {
            hasMore = true
            break
          }
          matched.push(ev)
        }
        descEvents = matched
      }

      const events = descEvents.reverse()
      return {
        events,
        hasMore,
        oldestSeq: events.length > 0 ? events[0].seq : null,
        newestSeq: events.length > 0 ? events[events.length - 1].seq : null,
        latestSeq,
        totalEvents,
      }
    },
    listTeamLeftParticipants(teamId) {
      const rows = stmtListTeamLeftEvents.all(teamId).map(rowToTeamEvent)
      const seen = new Set<string>()
      const out: Array<{ botId: string; name: string; leftAt: number }> = []
      for (const ev of rows) {
        if (ev.type !== 'bot.left') continue
        const leftBotId = ev.payload.botId
        if (!leftBotId || seen.has(leftBotId)) continue
        seen.add(leftBotId)
        out.push({ botId: leftBotId, name: ev.payload.botName || leftBotId, leftAt: ev.at })
      }
      return out
    },
    getTeamSummaryMap() {
      const rows = stmtListTeamLatestEvents.all()
      const map = new Map<
        string,
        {
          latestSeq: number
          latestEventAt: number | null
          latestEventType: BotTeamEventType | null
          latestEventPayload: BotTeamEventPayload | null
        }
      >()
      for (const row of rows) {
        const ev = rowToTeamEvent(row)
        map.set(ev.teamId, {
          latestSeq: ev.seq,
          latestEventAt: ev.at,
          latestEventType: ev.type,
          latestEventPayload: ev.payload,
        })
      }
      return map
    },
    createWaitTask(input) {
      return withTransaction(
        db,
        () => {
          const existingById = stmtGetWaitTask.get(input.id)
          if (existingById) {
            return { record: rowToWaitTaskRecord(existingById), created: false }
          }
          if (input.targetInboxId) {
            const existingByInbox = stmtGetWaitTaskByOwnerAndInbox.get(input.ownerBotId, input.targetInboxId)
            if (existingByInbox) {
              return { record: rowToWaitTaskRecord(existingByInbox), created: false }
            }
          }
          if (input.kind === 'team_wait' && input.teamId && input.teamSeq !== null && input.teamSeq !== undefined) {
            const existingByTeam = stmtGetWaitTaskByOwnerTeamEventTarget.get(
              input.ownerBotId,
              input.teamId,
              input.teamSeq,
              input.targetBotId,
            )
            if (existingByTeam) {
              return { record: rowToWaitTaskRecord(existingByTeam), created: false }
            }
          }
          const initialStatus: BotTaskStatus = input.status ?? 'queued'
          stmtInsertWaitTask.run(
            input.id,
            input.ownerBotId,
            input.kind,
            input.targetBotId,
            input.targetBotName,
            input.teamId ?? null,
            input.teamSeq ?? null,
            input.sourceMessageId ?? null,
            input.toolCallId ?? null,
            input.targetInboxId ?? null,
            input.targetMessageId ?? null,
            input.targetTurnId ?? null,
            input.chainId ?? null,
            input.traceId ?? null,
            input.parentTurnId ?? null,
            input.summary ?? '',
            initialStatus,
            input.createdAt,
            input.createdAt,
            input.startedAt ?? null,
          )
          const inserted = stmtGetWaitTask.get(input.id)
          if (!inserted) {
            throw new Error(`Failed to persist bot wait task "${input.id}".`)
          }
          return { record: rowToWaitTaskRecord(inserted), created: true }
        },
        'IMMEDIATE',
      )
    },
    getWaitTask(id) {
      const row = stmtGetWaitTask.get(id)
      return row ? rowToWaitTaskRecord(row) : null
    },
    getWaitTaskByTargetInboxId(inboxId) {
      const row = stmtGetWaitTaskByTargetInbox.get(inboxId)
      return row ? rowToWaitTaskRecord(row) : null
    },
    getWaitTaskByTeamEvent(teamId, teamSeq, targetBotId) {
      const row = targetBotId
        ? stmtGetWaitTaskByTeamEventAndTarget.get(teamId, teamSeq, targetBotId)
        : stmtGetWaitTaskByTeamEvent.get(teamId, teamSeq)
      return row ? rowToWaitTaskRecord(row) : null
    },
    listWaitTasksByTeamEvent(teamId, teamSeq) {
      return stmtListWaitTasksByTeamEvent.all(teamId, teamSeq).map(rowToWaitTaskRecord)
    },
    listWaitTasksForOwner(ownerBotId, listOptions) {
      const limit =
        listOptions?.limit !== undefined && Number.isFinite(listOptions.limit) && listOptions.limit >= 1
          ? Math.floor(listOptions.limit)
          : 200
      const rows = listOptions?.activeOnly
        ? stmtListWaitTasksForOwnerActive.all(ownerBotId, limit)
        : stmtListWaitTasksForOwnerAll.all(ownerBotId, limit)
      return rows.map(rowToWaitTaskRecord)
    },
    listActiveWaitTasksForTarget(targetBotId) {
      return stmtListActiveWaitTasksForTarget.all(targetBotId).map(rowToWaitTaskRecord)
    },
    listAllActiveWaitTasks() {
      return stmtListAllActiveWaitTasks.all().map(rowToWaitTaskRecord)
    },
    updateWaitTaskSourceMessageId(id, sourceMessageId, updatedAt) {
      const ts = updatedAt ?? Date.now()
      return withTransaction(
        db,
        () => {
          stmtUpdateWaitTaskSourceMessage.run(sourceMessageId, ts, ts, id)
          const row = stmtGetWaitTask.get(id)
          return row ? rowToWaitTaskRecord(row) : null
        },
        'IMMEDIATE',
      )
    },
    updateWaitTaskTargetDispatch(id, patch) {
      return withTransaction(
        db,
        () => {
          stmtUpdateWaitTaskTargetDispatch.run(
            patch.status ?? null,
            patch.targetMessageId ?? null,
            patch.targetTurnId ?? null,
            patch.startedAt ?? null,
            patch.updatedAt,
            id,
          )
          const row = stmtGetWaitTask.get(id)
          return row ? rowToWaitTaskRecord(row) : null
        },
        'IMMEDIATE',
      )
    },
    updateWaitTaskStatus(id, patch) {
      return withTransaction(
        db,
        () => {
          stmtUpdateWaitTaskStatus.run(patch.status, patch.updatedAt, id)
          const row = stmtGetWaitTask.get(id)
          return row ? rowToWaitTaskRecord(row) : null
        },
        'IMMEDIATE',
      )
    },
    completeWaitTask(id, input) {
      return withTransaction(
        db,
        () => {
          const res = stmtCompleteWaitTask.run(
            input.outcome,
            input.targetMessageId ?? null,
            input.responseTeamSeq ?? null,
            input.finishedAt,
            input.finishedAt,
            id,
          )
          const row = stmtGetWaitTask.get(id)
          return {
            record: row ? rowToWaitTaskRecord(row) : null,
            transitioned: Number(res.changes ?? 0) > 0,
          }
        },
        'IMMEDIATE',
      )
    },
    failWaitTask(id, input) {
      return withTransaction(
        db,
        () => {
          const res = stmtFailWaitTask.run(
            input.outcome ?? null,
            input.reason,
            input.finishedAt,
            input.finishedAt,
            id,
          )
          const row = stmtGetWaitTask.get(id)
          return {
            record: row ? rowToWaitTaskRecord(row) : null,
            transitioned: Number(res.changes ?? 0) > 0,
          }
        },
        'IMMEDIATE',
      )
    },
    cancelWaitTask(id, input) {
      return withTransaction(
        db,
        () => {
          const res = stmtCancelWaitTask.run(
            input.cancelledBy,
            input.finishedAt,
            input.finishedAt,
            id,
          )
          const row = stmtGetWaitTask.get(id)
          return {
            record: row ? rowToWaitTaskRecord(row) : null,
            transitioned: Number(res.changes ?? 0) > 0,
          }
        },
        'IMMEDIATE',
      )
    },
    detachWaitTaskSourceMessages(ownerBotId) {
      const res = stmtDetachWaitTaskSourceMessages.run(ownerBotId)
      return Number(res.changes ?? 0)
    },
    pruneTerminalWaitTasks(pruneOptions) {
      const nowMs = pruneOptions?.now ?? Date.now()
      const maxAgeMs = pruneOptions?.maxAgeMs ?? BOT_WAIT_TASK_RETENTION_MAX_AGE_MS
      const maxPerBot = pruneOptions?.maxPerBot ?? BOT_WAIT_TASK_RETENTION_MAX_PER_BOT
      const cutoff = nowMs - Math.max(0, maxAgeMs)
      return withTransaction(
        db,
        () => {
          let deleted = 0
          if (pruneOptions?.ownerBotId) {
            deleted += Number(stmtPruneTerminalWaitTasksByAgeForOwner.run(pruneOptions.ownerBotId, cutoff).changes ?? 0)
            deleted += Number(
              stmtPruneExcessTerminalWaitTasksForOwner.run(pruneOptions.ownerBotId, Math.max(0, maxPerBot)).changes ?? 0,
            )
          } else {
            deleted += Number(stmtPruneTerminalWaitTasksByAgeAll.run(cutoff).changes ?? 0)
            const owners = stmtListWaitTaskOwnerIdsWithTerminal.all()
            for (const row of owners) {
              const ownerId = String(row.owner_bot_id)
              deleted += Number(
                stmtPruneExcessTerminalWaitTasksForOwner.run(ownerId, Math.max(0, maxPerBot)).changes ?? 0,
              )
            }
          }
          return deleted
        },
        'IMMEDIATE',
      )
    },
    upsertLoadedSkill(input) {
      const loadedAt = input.loadedAt ?? Date.now()
      return withTransaction(
        db,
        () => {
          stmtUpsertLoadedSkill.run(
            input.botId,
            input.source,
            input.skillRef,
            input.skillNameAtLoad,
            input.loadedHash,
            loadedAt,
          )
          const row = stmtGetLoadedSkill.get(input.botId, input.source, input.skillRef)
          if (!row) {
            throw new Error(`Failed to persist loaded skill record for ${input.botId} (${input.source}:${input.skillRef}).`)
          }
          return rowToLoadedSkillRecord(row)
        },
        'IMMEDIATE',
      )
    },
    updateLoadedSkillIfPresent(input) {
      const loadedAt = input.loadedAt ?? Date.now()
      return withTransaction(
        db,
        () => {
          const res = stmtUpdateLoadedSkillIfPresent.run(
            input.skillNameAtLoad,
            input.loadedHash,
            loadedAt,
            input.botId,
            input.source,
            input.skillRef,
          )
          if (Number(res.changes ?? 0) === 0) return null
          const row = stmtGetLoadedSkill.get(input.botId, input.source, input.skillRef)
          return row ? rowToLoadedSkillRecord(row) : null
        },
        'IMMEDIATE',
      )
    },
    getLoadedSkill(botId, source, skillRef) {
      const row = stmtGetLoadedSkill.get(botId, source, skillRef)
      return row ? rowToLoadedSkillRecord(row) : null
    },
    listLoadedSkillsForBot(botId) {
      return stmtListLoadedSkillsForBot.all(botId).map(rowToLoadedSkillRecord)
    },
    markLoadedSkillNotified(botId, source, skillRef, notifiedHash, expectedLoadedHash) {
      const res =
        expectedLoadedHash !== undefined
          ? stmtMarkLoadedSkillNotifiedIfLoadedHash.run(notifiedHash, botId, source, skillRef, expectedLoadedHash)
          : stmtMarkLoadedSkillNotified.run(notifiedHash, botId, source, skillRef)
      return Number(res.changes ?? 0) > 0
    },
    deleteLoadedSkill(botId, source, skillRef, expectedLoadedHash) {
      const res =
        expectedLoadedHash !== undefined
          ? stmtDeleteLoadedSkillIfLoadedHash.run(botId, source, skillRef, expectedLoadedHash)
          : stmtDeleteLoadedSkill.run(botId, source, skillRef)
      return Number(res.changes ?? 0) > 0
    },
    clearLoadedSkillsForBot(botId) {
      const res = stmtClearLoadedSkillsForBot.run(botId)
      return Number(res.changes ?? 0)
    },
    close() {
      db.close()
    },
  }
}

/**
 * Open, configure, migrate, and return a `BotsDb` handle.
 * Closes the underlying SQLite connection if migration fails.
 */
export function openBotsDb(filePath: string, options: OpenBotsDbOptions = {}): BotsDb {
  if (filePath !== ':memory:') {
    mkdirSync(path.dirname(filePath), { recursive: true })
  }
  const db = openSqliteConnection(filePath)
  try {
    configureSqliteConnection(db)
    migrateDatabase(db, {
      name: 'bots',
      filePath,
      migrations: BOTS_MIGRATIONS,
      maxKnownVersion: BOTS_SCHEMA_VERSION,
      backup: options.backup,
      log: options.log,
      now: options.now,
      afterMigrate: (from, to, ctx) => {
        if (to >= 2) verifyBotsFtsIntegrity(ctx.db)
        options.afterMigrate?.(from, to, ctx)
      },
    })
    return createBotsDbHandle(db, filePath)
  } catch (error) {
    try {
      db.close()
    } catch {
      // Ignore close failures after a migration error.
    }
    throw error
  }
}
