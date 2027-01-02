/**
 * Persistent, profile-scoped AI bots manager.
 *
 * Each profile stores bot metadata and messages in `<profileDataDir>/bots.sqlite`
 * and per-bot home folders under `<profileDataDir>/bots/<botId>/{AGENTS.md, chat-history.jsonl}`.
 * At most one live agent session runs per bot, created lazily on its first message
 * with the bot ID linked as the pi SDK session ID.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, promises as fs } from 'node:fs'
import path from 'node:path'
import { generateSlug as generateCoolnameSlug } from './coolname'
import {
  applyAgentChatEvent,
  COMPACTION_INTERRUPTED_NOTICE_TEXT,
  hasPendingApproval,
  isAdminToolName,
  isCompactionStartNotice,
  isRoutineTriggerItem,
  isTerminalCompactionNotice,
  isTransientNotice,
  toolInput,
  type AgentApproval,
  type AgentAttachmentInfo,
  type AgentChatEvent,
  type AgentModelInfo,
  type AgentQueuedMessage,
  type AgentTranscript,
  type AgentTranscriptItem,
  type BotNotificationPushSummary,
  type MessageChainMeta,
  type MessageOrigin,
  type MessageQuote,
} from '../shared/agentChat'
import type { BotsApi } from '../shared/api'
import { createTimedDeltaCoalescer } from '../shared/transcriptProjection'
import {
  computeExchangeMetrics,
  formatAiExchangeActivityDetail,
  formatAiExchangeActivityLabel,
  type BotAiExchangeDetail,
  type BotAiExchangeSummary,
} from '../shared/botAiExchanges'
import {
  classifyCacheDiagnosis,
  classifyMetricErrorCategory,
  classifyToolErrorCategory,
  createChildQueuedLineage,
  createRootLineage,
  extractSkillUsageMetrics,
  isBotSkillUsageAction,
  materializeTurnLineage,
  normalizeExchangeUsageAndCost,
  normalizeOfferedToolNames,
  parseBotQueuedLineage,
  parseSkillToolCallInput,
  resolveAutoTimeBucket,
  sanitizeCauseRef,
  type BotExchangeCacheDiagnosisDetail,
  type BotMetricsDashboardData,
  type BotMetricsQuery,
  type BotMetricsTraceDetail,
  type BotMetricsTraceListQuery,
  type BotMetricsTraceListResult,
  type BotQueuedLineage,
  type BotRootTriggerKind,
  type BotSkillsMetricsDashboardData,
  type BotSkillsMetricsQuery,
  type BotToolCallStatus,
  type BotToolMetricSource,
  type BotToolsMetricsDashboardData,
  type BotToolsMetricsQuery,
  type BotTurnCauseKind,
  type BotTurnLineage,
  type ParsedSkillToolCallInput,
} from '../shared/botMetrics'
import {
  BOT_AVATAR_MAX_BYTES,
  BOT_TEAM_READ_BATCH_MAX_CHARS,
  BOT_CHAT_HISTORY_FILENAME,
  BOT_INBOX_PAYLOAD_VERSION,
  BOT_INBOX_QUEUE_NAME,
  BOT_LIVE_TRANSCRIPT_WINDOW_LIMIT,
  BOT_RESUME_COMPACTION_INSTRUCTIONS,
  BOT_TRANSCRIPT_DEFAULT_PAGE_SIZE,
  botAttachmentMediaUrl,
  botInboxPartitionKey,
  botMessagePreview,
  botNameLengthError,
  canonicalizeBotToolName,
  clampTeamEventMaxChars,
  clampTranscriptPageLimit,
  cliBotHarnessDisplayName,
  collectPageMessageIds,
  collectReferencedAttachmentIds,
  compactToolEventForTransport,
  compactTranscriptItemsForPayload,
  computeBotHandleMetadata,
  defaultBotBuiltinGroupCollapseState,
  DEFAULT_BOT_IDLE_SESSION_DISPOSE_MS,
  DEFAULT_BOT_MAX_LIVE_SESSIONS,
  DEFAULT_BOT_MAX_SUB_BOT_DEPTH,
  DEFAULT_DIRECT_RESPONSE_MAX_REMINDERS,
  deriveBotNameSlug,
  EMPTY_BOT_TRANSCRIPT_PAGE_META,
  estimatePromptTokens,
  evaluateResumeCompaction,
  fallbackBotAvatarColor,
  fallbackBotAvatarEmoji,
  findTeamNameCollisions,
  formatAttachmentBytes,
  formatAttachmentSummaryPreview,
  formatBotNotificationPreview,
  formatDirectResponseObligationReminder,
  formatOriginPrompt,
  formatQuotedPrompt,
  formatTeamEventForReadTool,
  formatTeamEventSummary,
  formatTeamResponseObligationReminder,
  inboxPromptKindFromOrigin,
  inferMimeTypeFromName,
  isBotInboxItem,
  isBuiltinBotGroupId,
  isDirectBotReplyOrigin,
  isReservedTeamMemberSlug,
  isSkillScriptFilename,
  isTeamBroadcastAllToken,
  isValidBotAvatarColor,
  isValidBotAvatarKind,
  isValidBotGroupId,
  isValidBotId,
  listHandleScopeCandidates,
  listTeamMembers,
  makeQuoteExcerpt,
  makeTeamReplyPreview,
  matchBotCandidatesByRef,
  normalizeBotInboxItem,
  normalizeBotSettings,
  parseBotInboxPartitionKey,
  parseBotTargetInput,
  parseDirectBotMessageReplyTo,
  parseMessageOrigin,
  parseMessageQuote,
  parseSafeReplyMessageId,
  pickNextBotAvatarDefaults,
  projectTeamMessageText,
  RESERVED_TEAM_MEMBER_SLUGS,
  resetsIdleCompactionAnchor,
  formatTurnInstructionsBlock,
  prependOlderTranscriptItems,
  renderBotAgentsMd,
  renderBotTurnInstructions,
  resolveBotTarget,
  resolveBotTeamId,
  resolveTeamDisplayName,
  resolveTeamEventMentionsForDisplay,
  resolveTeamMemberAttribution,
  resolveTeamMessageMentions,
  sortBotSummariesForList,
  TeamNameConflictError,
  validateBotAvatarEmoji,
  validateBotBackendCreateConfig,
  validateCliBotModel,
  validateCliBotReasoningEffort,
  validateRespondToTeamArgs,
  validateTeamMemberNameUniqueness,
  validateTeamPostArgs,
  type BotActiveTasksSummary,
  type BotAttachmentRecord,
  type BotAvatarColorId,
  type BotAvatarKind,
  type BotCliHarnessInfo,
  type BotDetail,
  type BotGroup,
  type BotHandleMetadata,
  type BotInboxAttachmentRef,
  type BotInboxItem,
  type BotInboxTeamSettleItem,
  type BotTeamAttachmentMeta,
  type BotTeamDetail,
  type BotTeamEvent,
  type BotTeamEventType,
  type BotTeamMention,
  type BotTeamParticipant,
  type BotTeamQueryOptions,
  type BotTeamSummary,
  type TeamTurnResponseOutcome,
  type BotKnowledgeItem,
  type BotKnowledgeListOptions,
  type BotListInfo,
  type BotMessageSearchQuery,
  type BotNewConversationResult,
  type BotPromptOptions,
  type BotStaleSkillNotice,
  type BotsDatabaseDegradedInfo,
  type BotSummary,
  type BotTaskCancelResult,
  type DirectBotMessageKind,
  type DirectBotMessageReplyTo,
  type BotTasksListOptions,
  type BotTasksListResult,
  type BotTaskSummary,
  type BotToolOutputDetail,
  type BotTranscriptAroundOptions,
  type BotTranscriptPageMeta,
  type BotTranscriptPageOptions,
  type BotTranscriptPageResult,
  type CliBotSessionStatus,
  type CreateBotInput,
  type OutgoingBotMessageTargetRole,
  type OutgoingBotMessageToolName,
  type SaveBotAttachmentThumbnailInput,
  type SaveBotMemoryInput,
  type SaveBotMemoryResult,
  type SaveBotSkillInput,
  type BotMemoryTagItem,
  type SetBotAvatarImageInput,
  type UpdateBotInput,
  buildBotActiveTasksSummary,
  EMPTY_BOT_ACTIVE_TASKS_SUMMARY,
  formatBotTaskId,
  isTerminalBotTaskStatus,
  sanitizeBotTaskDisplayText,
} from '../shared/bots'
import { generateUuidV7 } from '../shared/uuid'
import { formatMcpToolLabel, isMcpToolName, mcpServerNamespace, normalizeBotMcpServerNames } from '../shared/mcp'
import { formatCardReminderOffsetLabel } from '../shared/botCards'
import {
  normalizeNotificationCategorySettings,
  type DatabaseAlert,
  type NotificationCategorySettings,
  type RecordAppNotificationInput,
} from '../shared/notifications'
import {
  clampReasoningEffort,
  DEFAULT_AI_REASONING_EFFORT,
  effectiveAiReasoningEffort,
  effectivePiShellTool,
  modelReasoningLevels,
  normalizeBotsSettings,
  normalizeUserContextSettings,
  validReasoningEffort,
} from '../shared/settings'
import type { AiModelRef, AiReasoningEffort, AiSettings, AiWindowsShellTool, AppEvents, BotsSettings, UserContextSettings } from '../shared/types'
import { recordActivity, recordActivityError } from './activity'
import type {
  AgentChatSessionEvent,
  AgentChatSessionHandle,
  AiBackend,
  AiExchangeTraceSink,
  AiToolCallCaptureRecord,
  PreparedAttachments,
} from './aiBackend'
import type { KnownBotToolDescriptor, OfferedToolSnapshotItem } from './botMetricsStore'
import { computeExchangeCacheFingerprints } from './botCacheFingerprints'
import { prepareBotAiExchangeInsert } from './botAiTrace'
import {
  BOTS_MIGRATIONS,
  BOTS_SCHEMA_VERSION,
  createBotsDbHandle,
  verifyBotsFtsIntegrity,
  type BotRecord,
  type BotsDb,
  type InsertBotBootstrap,
  type InsertBotBootstrapRoutine,
} from './botsDb'
import {
  createBotTemplatesService,
  toBotAssignedSummary,
  type BotTemplatesService,
} from './botTemplates'
import {
  BOT_RULE_MAX_PER_BOT,
  isSupportedCliBotHarness,
  skillContentError,
  skillNameError,
  validateSkillDescription,
} from '../shared/bots'
import {
  resolveBotCreationTemplateSelector,
  validateBotInstructions,
  type BotTemplateLocalSkill,
  type BotTemplateProvenance,
  type BotTemplateRoutine,
} from '../shared/botTemplates'
import {
  MAX_ROUTINES_PER_BOT,
  normalizeRoutineInstructions,
  normalizeRoutineName,
  safeRoutineTimezone,
} from '../shared/routines'
import { computeNextCronOccurrence, validateCronExpression } from './routineSchedule'
import { recordDatabaseAlert } from './db/alerts'
import {
  openManagedDatabase,
  type ManagedDatabaseDegradedState,
  type OpenManagedDatabaseOptions,
} from './db/recovery'
import {
  CLI_AGENT_WATCH_ORIGIN_SOURCE,
  formatCliAgentWatchOriginLabel,
  formatCliAgentWatchWakeMessage,
  type CliAgentWatchWakeItem,
} from '../shared/cliAgentWatches'
import {
  TEAM_CARD_MENTION_ORIGIN_SOURCE,
  TEAM_CARD_REMINDER_ORIGIN_SOURCE,
  TEAM_CARD_WATCH_ORIGIN_SOURCE,
  compareBinaryString,
  formatTeamCardWakeOriginLabel,
  formatTeamCardWatchWakeMessage,
  mergeCardNotificationReasons,
  resolveTeamCardWakeMeta,
  selectStrictestChainMeta,
  type BotTeamCardWakeItem,
  type TeamCardOwnerReminderNotification,
} from '../shared/botCards'
import {
  formatBackgroundJobWakeMessage,
  type BotBackgroundWakeItem,
  type DeliverBackgroundWakeOutcome,
} from './botBackgroundJobs'
import type {
  CancelQueuedRoutinePromptsOptions,
  RoutineService,
  RoutineTriggerDispatchInput,
  RoutineTriggerDispatchResult,
} from './botRoutines'
import {
  BotCommunicationGuard,
  registerCommunicationBotTools,
  type BotCommunicationGuardConfig,
  type DeliverUserNotificationResult,
  type DispatchBotMessageResult,
  type GetTeamEventToolResult,
  type PostTeamMessageResult,
  type ReadTeamToolEvent,
  type ReadTeamToolResult,
  type RespondToMessageResult,
  type RespondToTeamMessageResult,
  type SearchTeamToolHit,
  type SearchTeamToolResult,
  type TeamDeliveryRecord,
} from './botCommunication'
import { createBotTeamCardsService } from './botTeamCards'
import { createBotTeamCardRemindersService } from './botTeamCardReminders'
import type { FireDueTeamCardRemindersResult } from './botTeamCardsDb'
import { registerTeamCardBotTools } from './botTeamCardTools'
import {
  canBotRespondToDirectSender,
  canCreateSubBot,
  formatBotAboutPreview,
  formatTeamSettleWakeText,
  getBotDepth,
  queryBotForGet,
  queryBotsForList,
  registerSubBotTools,
  resolveBotParentMetadata,
  resolveEffectiveBotSection,
  resolveOwnedTargetBot,
  type BotKind,
  type BotProfileRelationship,
  type CreateSubBotResult,
  type GetBotResult,
  type GetSubBotStatusResult,
  type ListBotTemplatesForToolResult,
  type ListBotsScope,
  type ListSubBotsResult,
  type StopSubBotResult,
  type SubBotStatusSnapshot,
  type UpdateBotFromToolInput,
  type UpdateBotFromToolResult,
} from './botSubBots'
import {
  BotToolRegistry,
  classifyMcpToolMutating,
  defaultBotProfileIdentity,
  recordBotToolActivity,
  SANDBOX_BUILTIN_TOOL_NAMES,
  SANDBOX_MUTATING_TOOLS,
  type BotProfileIdentity,
  type BotToolCategory,
  type BotToolPolicyBlock,
} from './botToolRegistry'
import { registerRetrievalBotTools } from './botTools'
import {
  checkBotLocalSkillNameCollision,
  checkTemplateEffectiveSkillCollisions,
  detectStaleLoadedSkillsForBot,
  listEffectiveSkillsForAgentsMd,
  resolveEffectiveSkillsForBot,
  type PendingStaleSkillNotice,
} from './effectiveSkills'
import type { SkillSourceKind } from '../shared/skillLibrary'
import type { CliAgentTemplatesService } from './cliAgentTemplates'
import type { ManagedSkillAttachmentSource } from './cliAgentTemplateArtifacts'
import { createSkillLibraryService, type SkillLibraryService } from './skillLibraryService'
import { registerSkillScriptBotTools } from './botSkillScripts'
import { describeImageAttachment, extractAttachmentContent } from './botAttachmentExtractor'
import {
  addAttachmentsToKnowledge,
  buildAttachmentInfoForRecord,
  buildPathOnlyAttachmentInfo,
  copyAttachmentsToBotStore,
  estimateValidatedAttachmentsPromptText,
  hardDeleteBotAttachment,
  hardDeleteBotKnowledge,
  hydrateInboxAttachmentChips,
  materializeInboxAttachmentsForModel,
  prepareAttachmentsForRecipient,
  removeAttachmentFilesFromDisk,
  validateAndResolveBotAttachmentInputs,
  type PathOnlyAttachmentDescriptor,
} from './botAttachmentStore'
import { registerAttachmentBotTools, type StagedBotAttachment } from './botAttachmentTools'
import {
  cleanupBotAvatarFiles,
  processBotAvatarImage,
  resolveBotAvatarImageFile,
  saveBotAvatarImageFile,
  type BotAvatarImageProcessor,
} from './botAvatar'
import {
  backfillAttachmentHashes,
  BotMediaRegistry,
  ensureImageThumbnail,
  handleBotMediaRequest,
  readThumbnailAsDataUrl,
  saveBotAttachmentThumbnail,
  type ImageThumbnailGenerator,
} from './botMedia'
import type { QueueMessage } from '../shared/queues'
import { createSharedOpengitDb, type SharedOpengitDb } from './db/opengitDb'
import { logger } from './log'
import { redact } from './logFile'
import type { McpService } from './mcp'
import type { SecretsStore } from './secrets'
import { ADMIN_BOT_TOOL_NAMES, registerAdminBotTools, type AdminBotToolsDeps } from './botAdminTools'
import type { EventPublisher } from './events'
import { createLockService, LockAbortedError, lockKey, type LockService } from './lockService'
import { createLeaseHeartbeat, type LeaseHeartbeat } from './queueCore'
import { createQueuesService, type QueueConsumeContext, type QueueConsumerHandle, type QueuesService } from './queues'
import { broadcast } from './rpc'
import type { DispatchPushNotificationInput } from './webPush'
import { createBotMcpBridgeServer, type BotMcpBridgeServer } from './botMcpBridge'
import {
  cliBotLogFilePath,
  createCliBotBackendRegistry,
  createCliBotSessionHandle,
  type CliBotBackendRegistry,
  type CliBotLifecycleDiagnosticEvent,
  type CliBotSessionHandle,
  type CliBotTimingOptions,
} from './cliBotBackend'
import type { CreateHiddenPtyOptions, HiddenPtySession } from './terminal'

const log = logger('bots')
const ABORT_TIMEOUT_MS = 5_000
const MAX_TIMER_DELAY_MS = 2_147_483_647
const BOT_INBOX_LEASE_MS = 60_000
const BOT_INBOX_NO_MODEL_REASON =
  'No AI model is configured. Select a model for this bot or configure one in Preferences › AI.'

interface PreparedDispatchPrompt {
  inboxId: string
  item: BotInboxItem
  attachments?: AgentAttachmentInfo[]
  attachmentIds?: string[]
  newlyCreatedAttachmentIds?: string[]
  imageAttachmentIds?: string[]
  attachmentPrefix: string
  modelMessage: string
  images?: PreparedAttachments['images']
}

interface ActiveSteerEntry extends PreparedDispatchPrompt {
  claimedBy: string
  originalAvailableAt: number
  heartbeat: LeaseHeartbeat | null
  /** Pre-reserved `bot_messages.id` for bot-origin steered messages so the prompt wrapper matches the persisted row. */
  reservedMessageId?: number
}

interface PendingToolMetricMeta {
  toolName: string
  startedAt: number
  preOutcome?: 'denied' | 'blocked'
  blockReason?: string
  skillInput?: ParsedSkillToolCallInput | null
  recorded?: boolean
}

interface PendingBuiltinAudit {
  toolName: string
  toolLabel: string
  category: BotToolCategory
  detail: string
  startedAt: number
}

interface PendingResponseObligation {
  kind: 'direct' | 'team'
  senderBotId: string
  senderBotName?: string
  inboundMessageId?: string
  /**
   * Sender-local persisted `bot_messages.id` of the sender's outgoing message that
   * triggered this turn, when known (used to populate `replyTo.messageId` on a direct reply).
   */
  senderMessageId?: string
  /** Flat team ID when `kind === 'team'`. */
  teamId?: string
  /** Triggering team event `seq` when `kind === 'team'`. */
  teamSeq?: number
  /** Triggering team event's own `replyToSeq`, when present. */
  triggerReplyToSeq?: number
  chain?: MessageChainMeta
  lineage?: BotTurnLineage
  /** Internal durable wait-task ID owned by `senderBotId` for this exchange. */
  waitTaskId?: string
  /**
   * True for direct requests (`message_bot`) and all team-triggered message turns:
   * enforces `beforeSettle` reminder retries until the response tool is called.
   * False for direct replies (`respond_to_message`): optional response context with no reminders.
   */
  required: boolean
  satisfied: boolean
  outcome?: 'replied' | 'no_response'
  /** Team seq posted by `respond_to_team_message`, when satisfied with a reply. */
  responseTeamSeq?: number
  reminderCount: number
}

interface LiveBotSession {
  botId: string
  botName: string
  homeDir: string
  registry: BotToolRegistry
  handle: AgentChatSessionHandle
  transcript: AgentTranscript
  /** Maps stable transcript item key (`tool:<id>`, `approval:<reqId>`, `user:<rowId>`, etc.) to its persisted `bot_messages.id` row id. */
  rowIdByKey: Map<string, number>
  /** Weak fallback map from transcript item object reference to persisted `bot_messages.id` before an item gets its string id. */
  rowIdByItem: WeakMap<AgentTranscriptItem, number>
  /** Tools permanently allowed for this bot (hydrated from `bot_tool_approvals` and updated on "always"). */
  alwaysAllowed: Set<string>
  /** Last activity timestamp (epoch ms) for UI/diagnostics and disposal fallback. */
  lastActivityAt: number | null
  /** Dedicated per-bot idle-compaction anchor (epoch ms), reset only on user/bot activity and successful compaction. */
  idleCompactionAnchorAt: number | null
  /** Last access timestamp (epoch ms) for LRU live-session eviction. */
  lastAccessedAt: number
  /** Timestamp (epoch ms) when this live session entered idle state, or `null` while busy/compacting. */
  idleSinceAt: number | null
  /** Origin of the currently running turn (if any). */
  activeOrigin?: MessageOrigin
  /** Chain metadata of the currently running bot-to-bot turn (if any). */
  activeChain?: MessageChainMeta
  /** Correlation and causation lineage of the currently running turn (if any). */
  activeLineage?: BotTurnLineage
  /** Pending explicit response obligation for the active direct or team bot-origin turn. */
  pendingResponseObligation: PendingResponseObligation | null
  /** True when a team member's active team turn has already posted a `message.posted` event waking its team leader. */
  activeTurnWokeOwner: boolean
  /** Structured team-response evidence queued to stamp onto the next `respond_to_team_message` `tool_end` row. */
  pendingTeamResponseMeta: {
    responded: true
    mode: 'replied' | 'no_response'
    teamId: string
    teamSeq: number
    responseTeamSeq?: number
    turnId?: string
  } | null
  /** Internal durable wait-task ID(s) associated with the currently executing turn on this session. */
  activeWaitTaskIds: Set<string>
  /** True when the active turn is being aborted specifically for a precision-scoped wait-task cancellation. */
  taskCancelAbortPending: boolean
  /** Plain prompt text of the currently running turn (for token budget accounting). */
  activeTurnPromptText: string
  /** Accumulated assistant reply text for the currently running turn (for token budget accounting). */
  activeTurnReplyText: string
  /** Error reported during the active turn (from assistant error or error notice), for routine settlement. */
  activeTurnError: string | null
  /** True when the user explicitly invoked `api.abort(botId)` for the active turn. */
  manualAbortPending: boolean
  /** Active durable `bot.inbox` claims promoted via Steer and awaiting backend `steer_delivered`. */
  pendingSteers: ActiveSteerEntry[]
  /** Optional pre-reserved `bot_messages.id` for an in-flight streaming assistant message when steering ahead of `message_end`. */
  pendingAssistantReservedId: number | null
  /** Image attachment IDs from the active turn awaiting async description after settle. */
  pendingImageDescriptions: string[]
  /** Attachments staged by `bot_attach_files` during the active turn, committed on final assistant reply or rolled back on abort/error. */
  stagedAttachments: StagedBotAttachment[]
  /** Stable SQLite row id of the active turn's initiating user message (or latest persisted row id at turn start); invariant across window trims. */
  activeTurnStartRowId: number | null
  /** Stable message id of the active turn's initiating user message (kept protected from trimming while the turn runs). */
  activeTurnUserMessageId: string | null
  /** Monotonically incremented on abort/dispose/error to cancel queued dispatches. */
  runToken: number
  /** Active mutating built-in sandbox tool executions awaiting `tool_end` for activity logging. */
  pendingBuiltinAudit: Map<string, PendingBuiltinAudit>
  /** Pending stale-skill notices injected for the active turn, committed only after successful model delivery + finish. */
  pendingSkillNotices: PendingStaleSkillNotice[]
  /** True once the active turn receives a non-error model output/tool event confirming model delivery. */
  activeTurnModelDelivered: boolean
  /** Most recent chat exchange ID captured in the active turn (linked to tool call metrics). */
  lastChatExchangeId: string | null
  /** In-flight tool call metric metadata keyed by `toolCallId` (handles parallel calls, denials, blocks, and skill inputs). */
  pendingToolMetrics: Map<string, PendingToolMetricMeta>
  /** Unlinked outgoing direct bot or CLI-agent messages awaiting CLI transcript-sync tool reconciliation (keyed by toolName). */
  pendingUnlinkedOutgoingByToolName: Map<
    string,
    Array<{ outgoingMessageId: string; mcpToolCallId?: string; cliAgentId?: string }>
  >
  /** True while manual, resume, or proactive idle compaction is running on this session. */
  compacting: boolean
  /** True while an unmatched live compaction-start notice is awaiting a terminal compaction notice. */
  hasPendingCompactionStart: boolean
  /** True once a terminal compaction notice has been emitted for the current compaction run. */
  compactionTerminalEmitted: boolean
  /** Terminal outcome observed via compaction notices for the current compaction run. */
  compactionTerminalOutcome: 'none' | 'succeeded' | 'failed' | 'cancelled'
  /** Deferred shell tool update queued while a turn or compaction is active. */
  pendingShellTool: AiWindowsShellTool | null
  /** Deferred MCP extension reload queued while a turn or compaction is active. */
  pendingMcpReload: boolean
  /** Deferred Pi tool-schema refresh queued while a turn or compaction is active (e.g. adminAccess toggled). */
  pendingAdminToolsReload: boolean
  /** Deferred Pi model sync queued while a turn or compaction is active. */
  pendingModelSync: boolean
  /** Deferred Pi reasoning effort sync queued while a turn or compaction is active. */
  pendingReasoningSync: boolean
  /** Currently enabled MCP server names assigned to this live session. */
  assignedEnabledMcpServers: Set<string>
  unsubscribe: () => void
  disposed: boolean
}

export interface LiveBotSessionDiagnostic {
  botId: string
  transcriptItemCount: number
  rowIdMapSize: number
  busy: boolean
  compacting: boolean
  lastActivityAt: number | null
  idleCompactionAnchorAt: number | null
  lastAccessedAt: number
  idleSinceAt: number | null
}

export interface BotsLiveSessionStats {
  activeCount: number
  pendingCount: number
  maxLiveSessions: number
  liveTranscriptWindowLimit: number
  idleSessionDisposeMs: number
  sessions: LiveBotSessionDiagnostic[]
}

interface PendingBotApproval {
  botId: string
  tool: string
  resolve: (answer: AgentApproval) => void
}

export interface CreateBotsApiOptions {
  backend: AiBackend
  /** Active profile data directory holding `bots.sqlite` and `bots/<botId>/`. */
  dataDir: () => string
  initialSettings?: AiSettings
  /** Profile-level Bots settings (defaults to `DEFAULT_BOTS_SETTINGS`). */
  initialBotsSettings?: BotsSettings
  /** Profile-level notification category settings (controls `notify_user` Web Push eligibility). */
  initialNotificationCategories?: Partial<NotificationCategorySettings>
  /** Profile-level user context (optional display name, required IANA timezone, optional free-form aboutMe). */
  initialUserContext?: Partial<UserContextSettings>
  /** Optional clock override for deterministic idle-threshold testing. */
  now?: () => number
  /** Resolve the active profile's git identity for `BotToolContext`. */
  getProfileIdentity?: () => BotProfileIdentity
  /** Optional workspace-level shared tool catalog. When provided, bot-scoped tools register once into it and bot sessions compile from it. */
  toolCatalog?: BotToolRegistry
  /** Optional hook to register additional `BotTool`s into each bot session's `BotToolRegistry`. */
  registerTools?: (registry: BotToolRegistry, scope: { botId: string; homeDir: string }) => void
  /** Optional communication depth/budget policy hook for `communication`-category tools. */
  checkCommunicationPolicy?: (call: {
    botId: string
    toolName: string
    input: unknown
  }) => BotToolPolicyBlock | null
  /** Optional policy hook for `agent-management` tools (chained after built-in parentage/depth guards). */
  checkAgentManagementPolicy?: (call: {
    botId: string
    toolName: string
    input: unknown
  }) => BotToolPolicyBlock | null
  /** Optional sub-bot creation depth cap override (defaults to `DEFAULT_BOT_MAX_SUB_BOT_DEPTH`, 2 levels). */
  maxSubBotDepth?: number
  /** Optional bot-to-bot communication loop-guard configuration (hop cap, hourly budgets, fan-out cap). */
  communicationGuard?: BotCommunicationGuardConfig
  /** Maximum internal reminder continuations before settling an unsatisfied direct/team response obligation (default 2). */
  maxDirectResponseReminders?: number
  /** Optional soft character budget per `read_team` batch (defaults to 32,768 chars). */
  readTeamMaxChars?: number
  /** @deprecated Alias for `readTeamMaxChars`. */
  readChannelMaxChars?: number
  /** Optional main-process event bus receiving bot domain facts (`bot.*`, `attachment.added`, `rule.changed`). */
  eventBus?: EventPublisher
  /** Optional profile-scoped in-memory keyed lock service (falls back to an isolated instance when omitted). */
  locks?: LockService
  /** Shared durable queues service (`opengit.sqlite`) backing the per-bot `bot.inbox` queue. */
  queues?: QueuesService
  /** Optional routine service accessor for routine API delegation, turn settlement, timezone sync, and cleanup. */
  getRoutineService?: () => RoutineService | null
  /** Optional workflows service accessor for owned-workflow counts and bot-deletion preservation/disabling. */
  getWorkflowsService?: () => { onBotDeleted(botId: string): number; countByOwner(botId: string): number } | null
  /** Optional unified Bot Tasks service accessor for list/get/cancel delegation, active indicators, and live updates. */
  getTasksService?: () => {
    listTasks(botId: string, options?: BotTasksListOptions): Promise<BotTasksListResult>
    getTask(botId: string, taskId: string): Promise<BotTaskSummary | null>
    cancelTask(input: {
      botId: string
      taskId: string
      actor: { kind: 'user' | 'bot' | 'system'; botId?: string }
    }): Promise<BotTaskCancelResult>
    getActiveTasksSummary(botId: string): BotActiveTasksSummary
    notifyBotTasksChanged(botId: string, reason: string): void
  } | null
  /** Optional CLI Agent Templates service accessor for read-only bot summary projection, Skill Library delete impact, and admin tools. */
  getCliAgentTemplatesService?: () => CliAgentTemplatesService | null
  /** Optional broadcaster override for unit tests outside Electron. */
  emitEvent?: <
    K extends
      | 'bots:event'
      | 'bots:conversation-cleared'
      | 'bots:team'
      | 'bots:list'
      | 'bots:attachments'
      | 'bots:knowledge'
      | 'bots:pins'
      | 'bots:metrics',
  >(
    event: K,
    payload: AppEvents[K],
  ) => void
  /** Optional broadcaster override for `bots:tasks` events in unit tests outside Electron. */
  emitTasksEvent?: (payload: AppEvents['bots:tasks']) => void
  /** Optional broadcaster override for `bots:skill-library` events in unit tests outside Electron. */
  emitSkillLibraryEvent?: (payload: AppEvents['bots:skill-library']) => void
  /** Optional broadcaster override for `bots:team-cards` events in unit tests outside Electron. */
  emitTeamCardsEvent?: (payload: AppEvents['bots:team-cards']) => void
  /** Optional durable notification recorder invoked synchronously before push dispatch. */
  onRecordNotification?: (input: RecordAppNotificationInput) => void
  /** Optional override for the default `~/.agents/skills` external skill source folder (used in tests). */
  defaultExternalSkillsDir?: string | null
  /** Optional toggle for external skill source filesystem watching (defaults to true). */
  enableExternalSkillWatching?: boolean
  /** Optional debounce delay in ms for external skill source filesystem watching. */
  externalSkillWatcherDebounceMs?: number
  /** Optional broadcaster override for hidden CLI bot terminal events in unit tests. */
  emitCliTerminalEvent?: <K extends 'bots:cli-terminal-data' | 'bots:cli-terminal-state'>(
    event: K,
    payload: AppEvents[K],
  ) => void
  /** Optional `opengit-extract` sidecar binary override (`null` forces unavailable mode). */
  extractorBinary?: string | null
  /** Optional timeout in ms for document extraction sidecar invocations. */
  extractorTimeoutMs?: number
  /** Optional image thumbnail generator override (used in unit tests). */
  thumbnailGenerator?: ImageThumbnailGenerator
  /** Optional avatar image processor/normalizer override (used in unit tests). */
  avatarImageProcessor?: BotAvatarImageProcessor
  /** Optional atomic `AGENTS.md` writer override (used in unit tests to simulate write failures). */
  writeAgentsMd?: (target: string, content: string) => Promise<void>
  /** Optional session file move override (used in unit tests to simulate migration failures). */
  moveSessionFile?: (from: string, to: string) => Promise<void>
  /** Optional file removal override (used in unit tests to simulate partial cleanup failures). */
  removeFile?: (target: string) => Promise<void>
  /** Optional database backup configuration override for `bots.sqlite`. */
  dbBackup?: OpenManagedDatabaseOptions<BotsDb>['backup']
  /** Optional hook notified when `bots.sqlite` emits a migration/recovery/degraded alert. */
  onDatabaseAlert?: (alert: DatabaseAlert) => void
  /** Optional platform override (defaults to `process.platform`), used by tests. */
  platform?: NodeJS.Platform
  /** Optional profile-scoped MCP service wiring bots to configured MCP servers. */
  mcp?: McpService
  /** Optional profile-scoped managed secrets store (metadata listing & redaction for admin tools). */
  secrets?: SecretsStore
  /** Optional lifecycle callback fired when a bot is permanently deleted (for watch cleanup, etc.). */
  onBotDeleted?: (botId: string) => void
  /** Optional lifecycle callback fired when a bot session ends (e.g. bot deleted or live session disposed). */
  onBotSessionEnded?: (botId: string) => void
  /** Optional predicate returning true when `botId` has pending background/routine work that should block idle live-session disposal. */
  hasPendingWork?: (botId: string) => boolean
  /** Maximum number of recent transcript items retained in memory per live session (default `BOT_LIVE_TRANSCRIPT_WINDOW_LIMIT` = 200). */
  liveTranscriptWindowLimit?: number
  /** Idle duration (ms) after which an eligible idle live session is safely disposed (`0` disables timer-based disposal; default 15 min). */
  idleSessionDisposeMs?: number
  /** Maximum number of concurrent live sessions before LRU eviction of eligible idle sessions (`0` disables cap; default 8). */
  maxLiveSessions?: number
  /** Optional Web Push dispatcher invoked after durable `notify_user` persistence (failure must never fail chat notification). */
  dispatchPushNotification?: (input: DispatchPushNotificationInput) => Promise<BotNotificationPushSummary>
  /** Optional Web Push dispatcher invoked when a Team Card reminder fires for the profile owner. */
  dispatchTeamCardReminderPush?: (notification: TeamCardOwnerReminderNotification) => Promise<BotNotificationPushSummary>
  /** Optional observer invoked when a Team Card reminder fires for the profile owner (in addition to eventBus). */
  onTeamCardReminderOwnerNotification?: (notification: TeamCardOwnerReminderNotification) => void
  /** Optional CLI-agent bot backend registry override (defaults to Antigravity CLI adapter). */
  cliBotBackendRegistry?: CliBotBackendRegistry
  /** Optional Antigravity CLI executable override for deterministic unit/E2E testing (`null` simulates unavailable). */
  antigravityCliBin?: string | null | (() => Promise<string | null> | string | null)
  /** Optional timing overrides for persistent interactive CLI bot sessions (used in tests). */
  cliBotTimings?: CliBotTimingOptions
  /** Optional hidden PTY factory override for CLI bot tests. */
  createCliPty?: (options: CreateHiddenPtyOptions) => HiddenPtySession
  /** Optional lifecycle diagnostics observer for CLI-backed bots (in addition to persistent logs). */
  onCliLifecycleDiagnostic?: (event: CliBotLifecycleDiagnosticEvent) => void
  /** Optional bot ID slug generator override (defaults to coolname pattern 2; used for collision/fallback tests). */
  generateBotIdSlug?: () => string
}

/** Default coolname pattern used to mint new human-readable unprefixed bot IDs (e.g. `mottled-crab`). */
export const DEFAULT_BOT_ID_COOLNAME_PATTERN = 2
/** Maximum bounded collision retry attempts per allocator phase in `mintBotId()`. */
export const BOT_ID_MINT_MAX_ATTEMPTS = 100

async function abortHandle(handle: AgentChatSessionHandle): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      handle.abort().catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ABORT_TIMEOUT_MS)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

let tempSeq = 0

async function defaultWriteAtomic(target: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(target), { recursive: true })
  const tmp = `${target}.${process.pid}.${Date.now()}.${++tempSeq}.tmp`
  try {
    await fs.writeFile(tmp, content, 'utf8')
    await fs.rename(tmp, target)
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => undefined)
    throw error
  }
}

function normalizeModelRef(model: AiModelRef | null | undefined): AiModelRef | null {
  if (!model) return null
  const provider = model.provider.trim()
  const id = model.id.trim()
  return provider && id ? { provider, id } : null
}

function toPosixRelative(root: string, file: string): string | null {
  const rel = path.relative(root, file)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null
  return rel.replace(/\\/g, '/')
}

function resolveInside(root: string, relativePath: string): string | null {
  const resolvedRoot = path.resolve(root)
  const resolved = path.resolve(resolvedRoot, relativePath)
  if (resolved === resolvedRoot) return null
  const prefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`
  return resolved.startsWith(prefix) ? resolved : null
}

function isCompactionAbortError(error: unknown): boolean {
  if (!error) return false
  if (error instanceof Error) {
    if (error.name === 'AbortError') return true
    return /\b(abort(ed)?|cancel(l?ed)?)\b/i.test(error.message)
  }
  if (typeof error === 'string') {
    return /\b(abort(ed)?|cancel(l?ed)?)\b/i.test(error)
  }
  return false
}

function formatCompactionFailureNotice(error: unknown): string {
  const detail = (error instanceof Error ? error.message : String(error ?? '')).trim()
  if (!detail) return 'Compaction failed.'
  if (/^compaction failed\b/i.test(detail)) return detail
  return `Compaction failed: ${detail}`
}

function parseJsonObjectSafe(raw: string | undefined): Record<string, unknown> | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function isToolEligibleForOutgoingReconciliation(
  tool: Extract<AgentTranscriptItem, { kind: 'tool' }>,
  output: string,
): boolean {
  if (tool.name === 'message_bot' || tool.name === 'respond_to_message') {
    return tool.summary !== 'no response'
  }
  if (tool.name === 'send_cli_agent_message') {
    return true
  }
  if (tool.name === 'start_cli_agent') {
    const parsedArgs = parseJsonObjectSafe(tool.rawArgs)
    if (parsedArgs) {
      const task = typeof parsedArgs.task === 'string' ? parsedArgs.task.trim() : ''
      const prompt = typeof parsedArgs.prompt === 'string' ? parsedArgs.prompt.trim() : ''
      if (!task && !prompt) return false
    }
    return true
  }
  if (tool.name === 'resume_cli_agent') {
    // Explicit unwritten initial message (e.g. readiness timeout or failed writePrompt) must never link or steal.
    if (/^Initial message sent:\s*no\b/im.test(output)) return false
    const parsedArgs = parseJsonObjectSafe(tool.rawArgs)
    if (parsedArgs) {
      if (typeof parsedArgs.message !== 'string' || !parsedArgs.message.trim()) return false
    } else if (!/^Initial message sent:\s*yes\b/im.test(output)) {
      const hasPromptInSummary = tool.summary.includes(': ')
      const hasPromptInInput = Boolean(tool.input && tool.input.trim())
      if (!hasPromptInSummary && !hasPromptInInput) return false
    }
    // If output has full structured resume_cli_agent text without `Initial message sent: yes`, it was bare or unwritten.
    if (
      /^Resumed\s+/m.test(output) &&
      /^cliAgentId:/m.test(output) &&
      !/^Initial message sent:\s*yes\b/im.test(output)
    ) {
      return false
    }
    return true
  }
  return false
}

function extractToolCliAgentIdForReconciliation(
  tool: Extract<AgentTranscriptItem, { kind: 'tool' }>,
  output: string,
): string | undefined {
  const parsedArgs = parseJsonObjectSafe(tool.rawArgs)
  if (parsedArgs && typeof parsedArgs.cliAgentId === 'string' && parsedArgs.cliAgentId.trim()) {
    return parsedArgs.cliAgentId.trim()
  }
  const outputMatch = /^cliAgentId:\s*(\S+)/m.exec(output)
  if (outputMatch?.[1]) return outputMatch[1].trim()
  if (tool.name === 'send_cli_agent_message' || tool.name === 'resume_cli_agent') {
    const colonIdx = tool.summary.indexOf(': ')
    const candidate = (colonIdx >= 0 ? tool.summary.slice(0, colonIdx) : tool.summary).trim()
    if (candidate && !/\s/.test(candidate)) return candidate
  }
  return undefined
}

function takePendingOutgoingForTool(
  pendingList: Array<{ outgoingMessageId: string; mcpToolCallId?: string; cliAgentId?: string }>,
  tool: Extract<AgentTranscriptItem, { kind: 'tool' }>,
  output: string,
  allItems: readonly AgentTranscriptItem[],
): { outgoingMessageId: string; mcpToolCallId?: string; cliAgentId?: string } | undefined {
  if (pendingList.length === 0) return undefined

  // 1. Exact mcpToolCallId match always wins.
  const exactIdx = pendingList.findIndex((entry) => entry.mcpToolCallId && entry.mcpToolCallId === tool.id)
  if (exactIdx >= 0) {
    return pendingList.splice(exactIdx, 1)[0]
  }

  // 2. For CLI-agent prompt tools, match by target cliAgentId when known so one session's tool call
  // cannot steal a pending outgoing row emitted for a different session.
  if (
    tool.name === 'send_cli_agent_message' ||
    tool.name === 'start_cli_agent' ||
    tool.name === 'resume_cli_agent'
  ) {
    const toolCliAgentId = extractToolCliAgentIdForReconciliation(tool, output)
    if (toolCliAgentId) {
      const cliIdx = pendingList.findIndex((entry) => entry.cliAgentId === toolCliAgentId)
      if (cliIdx >= 0) {
        return pendingList.splice(cliIdx, 1)[0]
      }
      if (pendingList.every((entry) => Boolean(entry.cliAgentId))) {
        return undefined
      }
    }
  }

  // 3. Fallback FIFO, avoiding entries whose mcpToolCallId already corresponds to another tool row in the transcript.
  const otherToolIds = new Set<string>()
  for (const item of allItems) {
    if (item.kind === 'tool' && item.id !== tool.id) {
      otherToolIds.add(item.id)
    }
  }
  const fallbackIdx = pendingList.findIndex(
    (entry) => !entry.mcpToolCallId || !otherToolIds.has(entry.mcpToolCallId),
  )
  if (fallbackIdx >= 0) {
    return pendingList.splice(fallbackIdx, 1)[0]
  }
  return undefined
}

function latestMessagePreview(items: readonly AgentTranscriptItem[], fallbackAt: number): { text: string; at: number } | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]
    if (item.kind === 'notification') {
      const text = formatBotNotificationPreview(item.title, item.message)
      if (text) return { text, at: item.at ?? fallbackAt }
    }
    if (item.kind === 'outgoing_bot_message') {
      const body = item.text.trim() || formatAttachmentSummaryPreview(item.attachments)
      const recipient = item.targetBotName?.trim() || item.targetBotId
      const combined = recipient && body ? `To ${recipient}: ${body}` : body || (recipient ? `To ${recipient}` : '')
      if (combined) return { text: botMessagePreview(combined), at: item.at ?? fallbackAt }
    }
    if (item.kind === 'outgoing_cli_agent_message') {
      const body = item.text.trim()
      const recipient = item.cliAgentName?.trim() || item.cliAgentId
      const combined = recipient && body ? `To ${recipient}: ${body}` : body || (recipient ? `To ${recipient}` : '')
      if (combined) return { text: botMessagePreview(combined), at: item.at ?? fallbackAt }
    }
    if (item.kind === 'assistant') {
      if (item.text.trim()) return { text: botMessagePreview(item.text), at: item.at ?? fallbackAt }
      if (item.attachments?.length) return { text: formatAttachmentSummaryPreview(item.attachments), at: item.at ?? fallbackAt }
    }
    if (item.kind === 'user') {
      if (isRoutineTriggerItem(item)) continue
      if (item.text.trim()) return { text: botMessagePreview(item.text), at: item.at ?? fallbackAt }
      if (item.attachments?.length) return { text: formatAttachmentSummaryPreview(item.attachments), at: item.at ?? fallbackAt }
    }
  }
  return null
}

export function createBotsApi(options: CreateBotsApiOptions): {
  api: BotsApi
  /** Owner-managed, profile-scoped Bot Templates service backed by `bots.sqlite`. */
  botTemplates: BotTemplatesService
  /** Resolves once the initial startup `AGENTS.md` refresh sweep completes. */
  ready: Promise<void>
  /** Re-render and content-diff `AGENTS.md` for all stored bots on demand. */
  refreshAgentsMd: () => Promise<void>
  /** Reload MCP extensions on affected live bot sessions (immediately if idle, deferred if busy). */
  reloadMcpForBots: (filter?: { serverNames?: readonly string[]; botIds?: readonly string[] }) => Promise<void>
  /** Resolve bot metadata and home folder for workflow `runAsBotId` execution. */
  getBotContext: (botId: string) => { botId: string; botName: string; homeDir: string } | null
  /** Read the active turn's correlation/causation lineage for `botId`, or `null` when idle. */
  getActiveTurnLineage: (botId: string) => BotTurnLineage | null
  /** Deliver one or more coalesced background-job completion wakes to `botId` using the headless bot-wake path. */
  deliverBackgroundJobWake: (botId: string, items: readonly BotBackgroundWakeItem[]) => Promise<DeliverBackgroundWakeOutcome>
  /** Deliver one or more coalesced CLI agent watch wakes to `botId` using the durable inbox headless wake path. */
  deliverCliAgentWatchWake: (botId: string, items: readonly CliAgentWatchWakeItem[]) => Promise<DeliverBackgroundWakeOutcome>
  /** Deliver a scheduled/manual routine trigger to `botId` bypassing bot-to-bot communication budgets. */
  deliverRoutineTrigger: (input: RoutineTriggerDispatchInput) => Promise<RoutineTriggerDispatchResult>
  /** Check whether `routineId` already has a queued trigger waiting in the durable `bot.inbox` for `botId`. */
  hasQueuedRoutinePrompt: (botId: string, routineId: string) => boolean
  /** Check whether `runId` still has an undispatched trigger queued in the durable `bot.inbox`. */
  hasPendingRoutineRun: (runId: string) => boolean
  /** Cancel any still-queued durable `bot.inbox` triggers belonging to a deleted routine. */
  cancelQueuedRoutinePrompts: (
    botId: string,
    routineId: string,
    options?: CancelQueuedRoutinePromptsOptions,
  ) => string[]
  /** Access the underlying `BotsDb` handle (initializing it lazily if needed, returning `null` in degraded mode). */
  getDb: () => BotsDb | null
  /** Whether `bots.sqlite` is currently in degraded mode. */
  isDegraded: () => boolean
  /** Load one managed Skill Library skill and its profile attachments for CLI Agent Template preflight/materialization. */
  loadManagedLibrarySkillForTemplate: (skillId: number) => {
    id: number
    name: string
    description: string
    content: string
    attachments: ManagedSkillAttachmentSource[]
  } | null
  /** Trigger a fresh `bots:list` broadcast (e.g. when unified active-task indicators change). */
  broadcastList: () => void
  /** Read live session target execution state for wait-task status projection. */
  getLiveTargetState: (botId: string) => {
    busy: boolean
    waitingApproval: boolean
    activeWaitTaskIds: ReadonlySet<string>
    activeTurnId: string | null
  } | null
  /** Check whether a durable `bot.inbox` item is still queued/claimed. */
  isInboxItemQueued: (inboxId: string) => boolean
  /** Precision-scoped cancellation of a wait task's target inbox item and matching active turn. */
  cancelWaitTarget: (input: {
    targetBotId: string
    waitTaskId: string
    targetInboxId: string | null
    targetTurnId: string | null
  }) => Promise<{
    inboxRemoved: boolean
    targetTurnAborted: boolean
    targetTurnSkippedReason: string | null
    error?: string
  }>
  /** Reconcile persisted active wait tasks on startup after durable queues recover. */
  reconcileWaitTasksOnStartup: () => {
    reconciled: number
    completed: number
    failed: number
    keptQueued: number
    pruned: number
  }
  /** Drain and reconcile pending durable Team Card notification outbox rows into `bot.inbox`. */
  reconcileTeamCardNotifications: () => Promise<{
    recipients: number
    delivered: number
    dropped: number
  }>
  /** Reconcile and fire any due Team Card reminders immediately (used on startup and deterministic tests). */
  reconcileTeamCardReminders: (options?: { startup?: boolean }) => FireDueTeamCardRemindersResult
  /** Read the current profile-level user context (`{ name, timezone, aboutMe }`). */
  getUserContext: () => UserContextSettings
  /** Read the current profile-level bot message collapse line threshold (`0` = unlimited). */
  getMessageCollapseMaxLines: () => number
  /** Return the currently resolved shell tool (`'bash'` or `'powershell'`) for bot command parity. */
  getActiveShellTool: () => AiWindowsShellTool
  /** Handle an `opengit-media://` protocol request for stored attachments, thumbnails, and scoped path-only media. */
  handleMediaRequest: (request: Request) => Promise<Response>
  /** Read persisted AI exchange summaries for Bots activity-log hydration (degrades safely to `[]`). */
  listPersistedAiExchangeSummaries: (botId?: string) => BotAiExchangeSummary[]
  /** Delete persisted AI exchanges when clearing the Bots activity log (scoped to `botId` or all bots). */
  clearPersistedAiExchanges: (botId?: string) => number
  /** Read-only live-session memory & lifecycle diagnostics (for tests and benchmarks). */
  getLiveSessionStats: () => BotsLiveSessionStats
  /** Profile-scoped (or fallback) keyed lock service wired into this bots instance. */
  locks: LockService
  syncSettings: (ai: AiSettings) => Promise<void>
  syncBotsSettings: (next: BotsSettings) => void
  syncNotificationCategories: (next: Partial<NotificationCategorySettings>) => void
  syncUserContext: (next: Partial<UserContextSettings>) => Promise<void>
  /** Synchronously stop timers, sessions, and databases, and return a promise that resolves once in-flight background work settles. */
  shutdown: () => Promise<void>
} {
  let aiSettings: AiSettings | undefined = options.initialSettings
  let botsSettings: BotsSettings = normalizeBotsSettings(options.initialBotsSettings)
  let notificationCategories: NotificationCategorySettings = normalizeNotificationCategorySettings(
    options.initialNotificationCategories,
  )
  let userContext: UserContextSettings = normalizeUserContextSettings(options.initialUserContext)
  const runtimePlatform = options.platform ?? process.platform
  const activeShellTool = (): AiWindowsShellTool => effectivePiShellTool(aiSettings, runtimePlatform)
  const now = options.now ?? (() => Date.now())
  const dispatchAppEvent: <
    K extends
      | 'bots:event'
      | 'bots:conversation-cleared'
      | 'bots:cli-terminal-data'
      | 'bots:cli-terminal-state'
      | 'bots:team'
      | 'bots:team-cards'
      | 'bots:list'
      | 'bots:attachments'
      | 'bots:knowledge'
      | 'bots:skill-library'
      | 'bots:pins'
      | 'bots:tasks'
      | 'bots:metrics',
  >(
    event: K,
    payload: AppEvents[K],
  ) => void = (event, payload) => {
    if (options.eventBus) {
      if (event === 'bots:event') {
        options.eventBus.publish('bot.event', payload as AppEvents['bots:event'])
      } else if (event === 'bots:conversation-cleared') {
        options.eventBus.publish('bot.conversationCleared', payload as AppEvents['bots:conversation-cleared'])
      } else if (event === 'bots:cli-terminal-data') {
        options.eventBus.publish('bot.cliTerminalData', payload as AppEvents['bots:cli-terminal-data'])
      } else if (event === 'bots:cli-terminal-state') {
        options.eventBus.publish('bot.cliTerminalState', payload as AppEvents['bots:cli-terminal-state'])
      } else if (event === 'bots:team') {
        options.eventBus.publish('bot.team', payload as AppEvents['bots:team'])
      } else if (event === 'bots:team-cards') {
        options.eventBus.publish('bot.teamCards', payload as AppEvents['bots:team-cards'])
      } else if (event === 'bots:list') {
        options.eventBus.publish('bot.list', payload as AppEvents['bots:list'])
      } else if (event === 'bots:attachments') {
        options.eventBus.publish('bot.attachments', payload as AppEvents['bots:attachments'])
      } else if (event === 'bots:knowledge') {
        options.eventBus.publish('bot.knowledge', payload as AppEvents['bots:knowledge'])
      } else if (event === 'bots:skill-library') {
        options.eventBus.publish('bot.skillLibrary', payload as AppEvents['bots:skill-library'])
      } else if (event === 'bots:pins') {
        options.eventBus.publish('bot.pins', payload as AppEvents['bots:pins'])
      } else if (event === 'bots:tasks') {
        options.eventBus.publish('bot.tasks', payload as AppEvents['bots:tasks'])
      } else if (event === 'bots:metrics') {
        options.eventBus.publish('bot.metrics', payload as AppEvents['bots:metrics'])
      }
    }
    if (event === 'bots:skill-library') {
      if (options.emitSkillLibraryEvent) {
        options.emitSkillLibraryEvent(payload as AppEvents['bots:skill-library'])
      } else if (options.emitEvent) {
        options.emitEvent(event as never, payload as never)
      } else if (!options.eventBus) {
        broadcast(event, payload)
      }
      return
    }
    if (event === 'bots:team-cards') {
      if (options.emitTeamCardsEvent) {
        options.emitTeamCardsEvent(payload as AppEvents['bots:team-cards'])
      } else if (!options.eventBus && !options.emitEvent) {
        broadcast(event, payload)
      }
      return
    }
    if (event === 'bots:tasks') {
      if (options.emitTasksEvent) {
        options.emitTasksEvent(payload as AppEvents['bots:tasks'])
      } else if (!options.eventBus && !options.emitEvent) {
        broadcast(event, payload)
      }
      return
    }
    if (event === 'bots:cli-terminal-data' || event === 'bots:cli-terminal-state') {
      if (options.emitCliTerminalEvent) {
        options.emitCliTerminalEvent(event, payload as never)
      } else if (!options.eventBus && !options.emitEvent) {
        broadcast(event, payload)
      }
      return
    }
    if (options.emitEvent) {
      options.emitEvent(event, payload as never)
    } else if (!options.eventBus) {
      broadcast(event, payload)
    }
  }
  const botEventCoalescer = createTimedDeltaCoalescer<string>((botId, event) => {
    dispatchAppEvent('bots:event', { botId, event })
  })
  const emitAppEvent: <
    K extends
      | 'bots:event'
      | 'bots:conversation-cleared'
      | 'bots:cli-terminal-data'
      | 'bots:cli-terminal-state'
      | 'bots:team'
      | 'bots:team-cards'
      | 'bots:list'
      | 'bots:attachments'
      | 'bots:knowledge'
      | 'bots:skill-library'
      | 'bots:pins'
      | 'bots:tasks'
      | 'bots:metrics',
  >(
    event: K,
    payload: AppEvents[K],
  ) => void = (event, payload) => {
    if (event === 'bots:event') {
      const botPayload = payload as AppEvents['bots:event']
      botEventCoalescer.push(botPayload.botId, botPayload.event)
      return
    }
    dispatchAppEvent(event, payload)
  }
  const writeAgentsFile = options.writeAgentsMd ?? defaultWriteAtomic
  const moveSession = options.moveSessionFile ?? ((from: string, to: string) => fs.rename(from, to))
  const removeFile = options.removeFile ?? ((target: string) => fs.rm(target, { force: true }))
  const generateBotIdSlug = options.generateBotIdSlug ?? (() => generateCoolnameSlug(DEFAULT_BOT_ID_COOLNAME_PATTERN))
  async function removeFileSafe(target: string | null | undefined, context: { botId: string; kind: string }): Promise<void> {
    if (!target) return
    try {
      await removeFile(target)
    } catch (error) {
      log.warn('best-effort file cleanup failed during conversation clear', {
        botId: context.botId,
        kind: context.kind,
        target,
        error,
      })
    }
  }
  const maxSubBotDepth =
    typeof options.maxSubBotDepth === 'number' && Number.isFinite(options.maxSubBotDepth) && options.maxSubBotDepth >= 0
      ? Math.floor(options.maxSubBotDepth)
      : DEFAULT_BOT_MAX_SUB_BOT_DEPTH
  const maxDirectResponseReminders =
    typeof options.maxDirectResponseReminders === 'number' &&
    Number.isFinite(options.maxDirectResponseReminders) &&
    options.maxDirectResponseReminders >= 0
      ? Math.floor(options.maxDirectResponseReminders)
      : DEFAULT_DIRECT_RESPONSE_MAX_REMINDERS
  const rawReadTeamMaxChars = options.readTeamMaxChars ?? options.readChannelMaxChars
  const readTeamMaxChars =
    typeof rawReadTeamMaxChars === 'number' &&
    Number.isFinite(rawReadTeamMaxChars) &&
    rawReadTeamMaxChars >= 1
      ? Math.floor(rawReadTeamMaxChars)
      : BOT_TEAM_READ_BATCH_MAX_CHARS
  const liveTranscriptWindowLimit =
    typeof options.liveTranscriptWindowLimit === 'number' &&
    Number.isFinite(options.liveTranscriptWindowLimit) &&
    options.liveTranscriptWindowLimit >= 1
      ? Math.floor(options.liveTranscriptWindowLimit)
      : BOT_LIVE_TRANSCRIPT_WINDOW_LIMIT
  const idleSessionDisposeMs =
    typeof options.idleSessionDisposeMs === 'number' &&
    Number.isFinite(options.idleSessionDisposeMs) &&
    options.idleSessionDisposeMs >= 0
      ? Math.floor(options.idleSessionDisposeMs)
      : DEFAULT_BOT_IDLE_SESSION_DISPOSE_MS
  const maxLiveSessions =
    typeof options.maxLiveSessions === 'number' &&
    Number.isFinite(options.maxLiveSessions) &&
    options.maxLiveSessions >= 0
      ? Math.floor(options.maxLiveSessions)
      : DEFAULT_BOT_MAX_LIVE_SESSIONS
  const communicationGuard = new BotCommunicationGuard({
    ...options.communicationGuard,
    maxHops: options.communicationGuard?.maxHops ?? botsSettings.messageMaxHops,
    now,
  })
  const cliBackendRegistry =
    options.cliBotBackendRegistry ??
    createCliBotBackendRegistry({
      antigravityBin: options.antigravityCliBin,
      platform: runtimePlatform,
    })
  const mcpBridge: BotMcpBridgeServer = createBotMcpBridgeServer()
  const cliSessionStatuses = new Map<string, CliBotSessionStatus>()
  const cancelledCliAttachments = new Map<string, Set<string>>()
  let nextCliAttachSeq = 0

  function isCliSessionHandle(handle: AgentChatSessionHandle): handle is CliBotSessionHandle {
    return (handle as Partial<CliBotSessionHandle>).isCliBackend === true
  }

  function isSessionBusyOrManual(session: LiveBotSession): boolean {
    return Boolean(
      session.transcript.busy ||
        session.compacting ||
        session.handle.isStreaming ||
        session.handle.isCompacting ||
        (isCliSessionHandle(session.handle) && session.handle.manualControlActive),
    )
  }

  function isSessionBusyForManualCompact(session: LiveBotSession): boolean {
    return Boolean(
      session.transcript.busy ||
        session.compacting ||
        session.handle.isCompacting ||
        (isCliSessionHandle(session.handle) &&
          (session.handle.isStreaming || session.handle.manualControlActive)),
    )
  }

  let db: BotsDb | null = null
  let degradedState: ManagedDatabaseDegradedState | null = null
  let closed = false

  const liveSessions = new Map<string, Promise<LiveBotSession>>()
  const resolvedLive = new Map<string, LiveBotSession>()
  const deletingBots = new Map<string, Promise<void>>()
  const clearingBots = new Set<string>()
  const backgroundTasks = new Set<Promise<void>>()
  const botBackgroundTasks = new Map<string, Set<Promise<void>>>()
  const approvals = new Map<string, PendingBotApproval>()
  const idleTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const idleDisposeTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /** Anchor timestamp (epoch ms) for which automatic idle/resume compaction was already attempted per bot. */
  const compactionAttemptedAnchorByBot = new Map<string, number>()
  /** One-shot session reset / post-compaction markers consumed on the bot's next recorded chat exchange. */
  const pendingCacheMarkersByBot = new Map<string, { isNewSession?: boolean; afterCompaction?: boolean }>()
  const activeExtractions = new Map<string, AbortController>()
  const agentsMdLocks = new Map<string, Promise<void>>()
  const mediaRegistry = new BotMediaRegistry()
  const activeHashBackfills = new Set<string>()
  const dispatchingBots = new Set<string>()
  const currentlyDispatchingInboxIds = new Set<string>()
  const blockedBots = new Map<string, string>()
  const dispatchedInboxIds = new Set<string>()
  let inboxConsumer: QueueConsumerHandle | null = null
  let shutdownPromise: Promise<void> | null = null

  function trackBackgroundTask<T>(promise: Promise<T>, botId?: string): Promise<T> {
    let tracked!: Promise<void>
    tracked = promise
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        backgroundTasks.delete(tracked)
        if (botId) {
          const set = botBackgroundTasks.get(botId)
          if (set) {
            set.delete(tracked)
            if (set.size === 0) botBackgroundTasks.delete(botId)
          }
        }
      })
    backgroundTasks.add(tracked)
    if (botId) {
      let set = botBackgroundTasks.get(botId)
      if (!set) {
        set = new Set()
        botBackgroundTasks.set(botId, set)
      }
      set.add(tracked)
    }
    return promise
  }

  async function waitForBotBackgroundTasks(botId: string): Promise<void> {
    for (let pass = 0; pass < 8; pass++) {
      const set = botBackgroundTasks.get(botId)
      if (!set || set.size === 0) return
      await Promise.allSettled([...set])
    }
  }

  function isBotUnavailable(botId: string): boolean {
    if (closed || deletingBots.has(botId) || !db) return true
    try {
      return !db.getBot(botId)
    } catch {
      return true
    }
  }

  function assertBotStartable(botId: string): BotRecord {
    if (closed || !db) throw new Error('Bots service has shut down.')
    if (deletingBots.has(botId)) throw new Error('That bot no longer exists.')
    const current = db.getBot(botId)
    if (!current) throw new Error('That bot no longer exists.')
    if (current.disabled) throw new Error(`Bot "${current.name}" is disabled.`)
    return current
  }

  function isBotDisabled(botId: string): boolean {
    if (closed || !db) return false
    try {
      return Boolean(db.getBot(botId)?.disabled)
    } catch {
      return false
    }
  }

  let internalOpengitDb: SharedOpengitDb | null = null
  let internalQueues: QueuesService | null = null
  const ownsInboxQueues = !options.queues
  const ownsLocks = !options.locks
  const locks: LockService = options.locks ?? createLockService({ now })

  function getInboxQueues(): QueuesService {
    if (options.queues) return options.queues
    if (internalQueues) return internalQueues
    internalOpengitDb = createSharedOpengitDb({
      filePath: () => path.join(options.dataDir(), 'opengit.sqlite'),
      onAlert: () => undefined,
      now,
    })
    internalOpengitDb.open()
    internalQueues = createQueuesService({
      sharedDb: internalOpengitDb,
      now,
      recordDeadLetterErrors: false,
    })
    return internalQueues
  }

  const inboxQueues = getInboxQueues()

  function rememberDispatchedInboxId(id: string): void {
    dispatchedInboxIds.add(id)
    if (dispatchedInboxIds.size > 4_000) {
      const first = dispatchedInboxIds.values().next().value
      if (first !== undefined) dispatchedInboxIds.delete(first)
    }
  }

  function newlyCreatedAttachmentIdsOfItem(item: BotInboxItem): string[] {
    if (!item.attachments?.length) return []
    const ids: string[] = []
    for (const ref of item.attachments) {
      if (ref.mode === 'stored' && ref.newlyCreated) ids.push(ref.attachmentId)
    }
    return ids
  }

  function isInboxItemAlreadyDispatched(botId: string, inboxId: string, store: BotsDb | null): boolean {
    if (dispatchedInboxIds.has(inboxId)) return true
    if (store && store.findMessageByInboxId(botId, inboxId) !== null) {
      rememberDispatchedInboxId(inboxId)
      return true
    }
    return false
  }

  function listDurableInboxMessagesForBot(botId: string): QueueMessage<BotInboxItem>[] {
    if (closed) return []
    let raw: QueueMessage<BotInboxItem>[]
    try {
      raw = inboxQueues.peek<BotInboxItem>(BOT_INBOX_QUEUE_NAME, {
        state: ['claimed', 'queued'],
        partitionKey: botInboxPartitionKey(botId),
        limit: 200,
      })
    } catch {
      return []
    }
    const store = tryEnsureDb()
    return raw
      .filter(
        (msg) =>
          isBotInboxItem(msg.payload) &&
          !currentlyDispatchingInboxIds.has(msg.id) &&
          !isInboxItemAlreadyDispatched(botId, msg.id, store),
      )
      .sort((a, b) => a.availableAt - b.availableAt || a.id.localeCompare(b.id))
  }

  function getDurableQueuedCountsByBot(): Map<string, number> {
    const out = new Map<string, number>()
    if (closed) return out
    let rawCounts: Map<string, number>
    try {
      rawCounts = inboxQueues.countByPartition(BOT_INBOX_QUEUE_NAME, ['queued', 'claimed'])
    } catch {
      return out
    }
    for (const [partitionKey, count] of rawCounts) {
      const botId = parseBotInboxPartitionKey(partitionKey)
      if (!botId || count <= 0) continue
      out.set(botId, count)
    }
    if (currentlyDispatchingInboxIds.size > 0) {
      const core = inboxQueues.getCore()
      if (core) {
        for (const id of currentlyDispatchingInboxIds) {
          const msg = core.getMessage(id)
          const botId = parseBotInboxPartitionKey(msg?.partitionKey)
          if (botId) {
            const next = Math.max(0, (out.get(botId) ?? 0) - 1)
            if (next === 0) out.delete(botId)
            else out.set(botId, next)
          }
        }
      }
    }
    return out
  }

  function getDurableQueuedCount(botId: string): number {
    return listDurableInboxMessagesForBot(botId).length
  }

  function projectInboxMessageToQueued(
    botId: string,
    msg: QueueMessage<BotInboxItem>,
    store: BotsDb | null,
    options?: { steering?: boolean; fallbackBlockedReason?: string | null },
  ): AgentQueuedMessage {
    const item = normalizeBotInboxItem(msg.payload) ?? msg.payload
    const isSteering = Boolean(options?.steering)
    const attachments = hydrateInboxAttachmentChips({
      botId,
      store,
      refs: item.attachments,
      mediaRegistry,
    })
    const blockedReason = isSteering
      ? null
      : (item.blockedReason ?? blockedBots.get(botId) ?? options?.fallbackBlockedReason ?? null)
    const nowMs = now()
    const waitingRetry =
      !isSteering &&
      !blockedReason &&
      msg.state === 'queued' &&
      (msg.attempts > 0 || msg.availableAt > nowMs) &&
      Boolean(msg.lastError)
    return {
      id: msg.id,
      text: item.text,
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(isSteering ? { steering: true } : {}),
      ...(item.origin ? { origin: item.origin } : {}),
      createdAt: item.createdAt,
      ...(blockedReason ? { blockedReason } : {}),
      ...(waitingRetry ? { waitingRetry: true, availableAt: msg.availableAt } : {}),
      ...(waitingRetry && msg.lastError ? { lastError: msg.lastError } : {}),
    }
  }

  function projectDurableQueuedForBot(
    botId: string,
    store: BotsDb | null,
    activeLive: LiveBotSession | null,
    resolvedModel?: AgentModelInfo | null,
  ): AgentQueuedMessage[] {
    const messages = listDurableInboxMessagesForBot(botId)
    if (messages.length === 0) return []
    const steeringIds = new Set(activeLive?.pendingSteers.map((entry) => entry.inboxId) ?? [])
    const fallbackBlockedReason = resolvedModel === null ? BOT_INBOX_NO_MODEL_REASON : null
    return messages.map((msg) =>
      projectInboxMessageToQueued(botId, msg, store, {
        steering: steeringIds.has(msg.id),
        fallbackBlockedReason,
      }),
    )
  }

  function queuedEventFromProjected(item: AgentQueuedMessage, at?: number): Extract<AgentChatEvent, { type: 'queued' }> {
    return {
      type: 'queued',
      id: item.id,
      text: item.text,
      ...(item.attachments?.length ? { attachments: item.attachments } : {}),
      ...(item.origin ? { origin: item.origin } : {}),
      ...(item.createdAt !== undefined ? { createdAt: item.createdAt } : {}),
      ...(item.steering ? { steering: true } : {}),
      ...(item.blockedReason ? { blockedReason: item.blockedReason } : {}),
      ...(item.waitingRetry ? { waitingRetry: true } : {}),
      ...(item.availableAt !== undefined ? { availableAt: item.availableAt } : {}),
      ...(item.lastError ? { lastError: item.lastError } : {}),
      ...(at !== undefined ? { at } : {}),
    }
  }

  function emitQueuedEventForBot(botId: string, event: AgentChatEvent): void {
    if (closed) return
    const live = resolvedLive.get(botId)
    if (live && !live.disposed) {
      emit(live, event)
      return
    }
    const stamped: AgentChatEvent = event.at === undefined ? { ...event, at: now() } : event
    emitAppEvent('bots:event', { botId, event: stamped })
  }

  function stopSteerHeartbeat(entry: ActiveSteerEntry): void {
    if (entry.heartbeat) {
      entry.heartbeat.stop()
      entry.heartbeat = null
    }
  }

  function frontAvailableAtForBot(botId: string): number {
    const existing = listDurableInboxMessagesForBot(botId)
    const nowMs = now()
    if (existing.length === 0) return nowMs
    const minAvail = existing.reduce((min, msg) => Math.min(min, msg.availableAt), nowMs)
    return Math.min(nowMs, minAvail - 1)
  }

  function getExcludedInboxPartitions(): Set<string> {
    const excluded = new Set<string>()
    if (closed || degradedState !== null) {
      // Skip claiming any partition while closed or bots.sqlite is degraded.
      for (const partitionKey of inboxQueues.countByPartition(BOT_INBOX_QUEUE_NAME, ['queued']).keys()) {
        excluded.add(partitionKey)
      }
      return excluded
    }
    for (const botId of deletingBots.keys()) {
      excluded.add(botInboxPartitionKey(botId))
    }
    for (const botId of dispatchingBots) {
      excluded.add(botInboxPartitionKey(botId))
    }
    for (const botId of blockedBots.keys()) {
      excluded.add(botInboxPartitionKey(botId))
    }
    const store = tryEnsureDb()
    if (store) {
      for (const bot of store.listBots()) {
        if (bot.disabled) {
          excluded.add(botInboxPartitionKey(bot.id))
        }
      }
    }
    for (const live of resolvedLive.values()) {
      if (live.disposed) continue
      if (isSessionBusyOrManual(live)) {
        excluded.add(botInboxPartitionKey(live.botId))
      }
    }
    return excluded
  }

  function scheduleHashBackfill(botId: string): void {
    if (closed || !db || deletingBots.has(botId) || activeHashBackfills.has(botId)) return
    const store = db
    activeHashBackfills.add(botId)
    const task = Promise.resolve()
      .then(async () => {
        if (closed || !db || deletingBots.has(botId)) return
        await backfillAttachmentHashes(store, botId, { isAborted: () => closed || !db || deletingBots.has(botId) })
      })
      .catch(() => undefined)
      .finally(() => {
        activeHashBackfills.delete(botId)
      })
    trackBackgroundTask(task, botId)
  }

  async function withAgentsMdLock<T>(botId: string, fn: () => Promise<T>): Promise<T> {
    const prev = agentsMdLocks.get(botId) ?? Promise.resolve()
    let release!: () => void
    const next = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = prev.then(() => next)
    agentsMdLocks.set(botId, tail)
    await prev
    try {
      return await fn()
    } finally {
      release()
      if (agentsMdLocks.get(botId) === tail) {
        agentsMdLocks.delete(botId)
      }
    }
  }

  /** Strip potentially large full extracted text / description payloads for IPC lists & broadcasts. */
  function toAttachmentSummary(record: BotAttachmentRecord): BotAttachmentRecord {
    const hasExtractedText = record.hasExtractedText ?? Boolean(record.extractedText.trim())
    const hasImageDescription = record.hasImageDescription ?? Boolean(record.imageDescription.trim())
    return {
      ...record,
      extractedText: '',
      imageDescription: '',
      hasExtractedText,
      hasImageDescription,
    }
  }

  function abortExtraction(attachmentId: string): void {
    const controller = activeExtractions.get(attachmentId)
    if (controller) {
      activeExtractions.delete(attachmentId)
      controller.abort()
    }
  }

  function abortAllExtractionsForBot(botId: string): void {
    if (!db) return
    try {
      for (const att of db.listAttachments(botId)) {
        abortExtraction(att.id)
      }
    } catch {
      // Best-effort abort during teardown.
    }
  }

  function degradedInfoOf(state: ManagedDatabaseDegradedState): BotsDatabaseDegradedInfo {
    return {
      reason: state.reason,
      message: state.message,
      ...(state.currentVersion !== undefined ? { currentVersion: state.currentVersion } : {}),
      ...(state.maxKnownVersion !== undefined ? { maxKnownVersion: state.maxKnownVersion } : {}),
      ...(state.quarantinePath !== undefined ? { quarantinePath: state.quarantinePath } : {}),
    }
  }

  function degradedErrorMessage(state: ManagedDatabaseDegradedState): string {
    return `Bots database is unavailable (degraded mode, writes disabled): ${state.message}`
  }

  function tryEnsureDb(): BotsDb | null {
    if (closed) return null
    if (db) return db
    if (degradedState) return null

    const dbPath = path.join(options.dataDir(), 'bots.sqlite')
    const managed = openManagedDatabase<BotsDb>(dbPath, {
      name: 'bots',
      migrations: BOTS_MIGRATIONS,
      maxKnownVersion: BOTS_SCHEMA_VERSION,
      createHandle: createBotsDbHandle,
      backup: options.dbBackup ?? { mode: 'destructive-only' },
      now,
      log: (message) => log.info(message),
      afterMigrate: (from, to, ctx) => {
        if (to >= 2) verifyBotsFtsIntegrity(ctx.db)
        recordActivity({
          scope: 'application',
          repoPath: null,
          at: now(),
          label: 'Database migration',
          detail: `bots v${from} → v${to}`,
          durationMs: 0,
          ok: true,
          error: '',
        })
      },
      onAlert: (alert) => {
        recordDatabaseAlert(alert)
        options.onDatabaseAlert?.(alert)
      },
    })

    if (!managed.ok) {
      degradedState = managed.degraded
      log.error('bots database entered degraded mode', {
        reason: managed.degraded.reason,
        message: managed.degraded.message,
        quarantinePath: managed.degraded.quarantinePath,
      })
      return null
    }

    db = managed.value
    try {
      db.pruneAiExchanges({ now: now() })
    } catch (error) {
      log.warn('startup pruning of bot_ai_exchanges failed', { error })
    }
    try {
      db.metrics.markInterruptedTurns(now())
      db.metrics.pruneMetrics({ now: now() })
    } catch (error) {
      log.warn('startup maintenance of bot metrics failed', { error })
    }
    return db
  }

  let metricsPruneTimer: ReturnType<typeof setInterval> | null = setInterval(() => {
    if (closed || !db) return
    try {
      db.metrics.pruneMetrics({ now: now() })
    } catch (error) {
      log.debug('periodic pruning of bot metrics failed', { error })
    }
  }, 6 * 60 * 60 * 1_000)
  metricsPruneTimer.unref?.()

  function classifyToolForMetrics(
    session: LiveBotSession | null,
    toolName: string,
  ): { category: string; source: BotToolMetricSource; mutating: boolean | null } {
    const entry = session?.registry.get(toolName) ?? options.toolCatalog?.get(toolName)
    if (entry) {
      return {
        category: entry.category,
        source: entry.kind === 'builtin' ? 'builtin' : 'custom',
        mutating: entry.mutating,
      }
    }
    if (isMcpToolName(toolName)) {
      const mcpMeta = session?.handle.getToolInfo?.(toolName)
      return {
        category: 'mcp',
        source: 'mcp',
        mutating: classifyMcpToolMutating(toolName, mcpMeta),
      }
    }
    if ((SANDBOX_BUILTIN_TOOL_NAMES as readonly string[]).includes(toolName)) {
      return {
        category: 'sandbox',
        source: 'builtin',
        mutating: (SANDBOX_MUTATING_TOOLS as readonly string[]).includes(toolName),
      }
    }
    return { category: 'unknown', source: 'unknown', mutating: null }
  }

  function recordToolCallMetricForSession(
    botId: string,
    getBotName: () => string,
    session: LiveBotSession | null,
    capture: AiToolCallCaptureRecord,
  ): void {
    const pending = session?.pendingToolMetrics.get(capture.toolCallId)
    if (pending?.recorded) return
    if (pending) pending.recorded = true
    session?.pendingToolMetrics.delete(capture.toolCallId)

    if (closed || !botsSettings.recordAiMetrics) return
    try {
      const store = tryEnsureDb()
      if (!store) return

      const botName = getBotName().trim() || store.getBot(botId)?.name || botId
      const lineage =
        capture.activeLineage ??
        session?.activeLineage ??
        createRootLineage({
          botId,
          botName,
          causeKind: 'user_prompt',
          triggerKind: 'user',
          now: capture.startedAt,
        })
      const callId = `${lineage.turnId}:${capture.toolCallId}`
      const meta = classifyToolForMetrics(session, capture.toolName)

      let status: BotToolCallStatus
      if (pending?.preOutcome === 'denied') {
        status = 'denied'
      } else if (pending?.preOutcome === 'blocked') {
        status = 'blocked'
      } else if (capture.aborted) {
        status = 'aborted'
      } else if (capture.isError) {
        status = 'error'
      } else {
        status = 'ok'
      }

      const errorCategory = classifyToolErrorCategory(
        status,
        pending?.blockReason ?? capture.errorText ?? null,
        capture.resultDetails,
      )
      const activeModel = session?.handle.model
      const provider = capture.provider?.trim() || activeModel?.provider || null
      const model = capture.model?.trim() || activeModel?.id || null
      const api = capture.api?.trim() || null
      const reasoningLevel = capture.reasoningLevel?.trim() || session?.handle.reasoningEffort || null
      const exchangeId = session?.lastChatExchangeId ?? null

      const recResult = store.metrics.recordToolCallMetric({
        callId,
        exchangeId,
        turnId: lineage.turnId,
        traceId: lineage.traceId,
        botId,
        botName,
        toolName: capture.toolName,
        category: meta.category,
        source: meta.source,
        mutating: meta.mutating,
        status,
        errorCategory,
        durationMs: capture.durationMs,
        provider,
        model,
        api,
        reasoningLevel,
        causeKind: lineage.causeKind,
        triggerKind: lineage.triggerKind,
        delegationDepth: lineage.delegationDepth,
        parentBotId: lineage.parentBotId ?? null,
        createdAt: capture.startedAt,
        completedAt: capture.completedAt,
      })

      let skillInserted = false
      if (isBotSkillUsageAction(capture.toolName)) {
        const extracted = extractSkillUsageMetrics({
          toolName: capture.toolName,
          toolStatus: status,
          parsedInput: pending?.skillInput ?? null,
          resultDetails: capture.resultDetails,
          durationMs: capture.durationMs,
        })
        if (extracted) {
          const skillRes = store.metrics.recordSkillUsageMetric({
            eventId: callId,
            callId,
            exchangeId,
            turnId: lineage.turnId,
            traceId: lineage.traceId,
            botId,
            botName,
            action: extracted.action,
            skillSource: extracted.skillSource,
            skillRefId: extracted.skillRefId,
            sourceId: extracted.sourceId,
            sourceLabel: extracted.sourceLabel,
            relativePath: extracted.relativePath,
            inclusionOrigin: extracted.inclusionOrigin,
            skillId: extracted.skillId,
            skillName: extracted.skillName,
            targetKey: extracted.targetKey,
            resolved: extracted.resolved,
            queryFiltered: extracted.queryFiltered,
            scriptName: extracted.scriptName,
            scriptRuntime: extracted.scriptRuntime,
            outcome: extracted.outcome,
            durationMs: extracted.durationMs,
            provider,
            model,
            api,
            reasoningLevel,
            causeKind: lineage.causeKind,
            triggerKind: lineage.triggerKind,
            delegationDepth: lineage.delegationDepth,
            parentBotId: lineage.parentBotId ?? null,
            createdAt: capture.startedAt,
          })
          skillInserted = skillRes.inserted
        }
      }

      if (recResult.inserted || skillInserted) {
        emitAppEvent('bots:metrics', {
          botId,
          traceId: lineage.traceId,
          turnId: lineage.turnId,
          at: capture.completedAt,
        })
      }
    } catch (error) {
      log.debug('failed to record bot tool/skill usage metric', { botId, toolName: capture.toolName, error })
    }
  }

  function createBotTraceSink(
    botId: string,
    getBotName: () => string,
    sessionId?: string | null,
    getActiveOrigin?: () => MessageOrigin | undefined,
    getActiveLineage?: () => BotTurnLineage | null | undefined,
    getSession?: () => LiveBotSession | null,
  ): AiExchangeTraceSink {
    return {
      isEnabled: () => !closed && (botsSettings.recordAiExchanges || botsSettings.recordAiMetrics),
      isFullCaptureEnabled: () => !closed && botsSettings.recordAiExchanges,
      getActiveOrigin: () => getActiveOrigin?.(),
      getActiveLineage: () => getActiveLineage?.() ?? null,
      recordToolCall(capture) {
        recordToolCallMetricForSession(botId, getBotName, getSession?.() ?? resolvedLive.get(botId) ?? null, capture)
      },
      recordExchange(capture) {
        if (closed || (!botsSettings.recordAiExchanges && !botsSettings.recordAiMetrics)) return
        try {
          const store = tryEnsureDb()
          if (!store) return
          const botName = getBotName().trim() || store.getBot(botId)?.name || botId
          const effectiveSessionId = capture.sessionId ?? sessionId ?? null
          const exchangeId = randomUUID()
          const liveSession = getSession?.() ?? resolvedLive.get(botId) ?? null
          if (capture.source === 'chat' && liveSession && !liveSession.disposed) {
            liveSession.lastChatExchangeId = exchangeId
          }
          const capturedLineage = capture.activeLineage ?? getActiveLineage?.() ?? null
          const effectiveLineage: BotTurnLineage =
            capturedLineage ??
            createRootLineage({
              botId,
              botName,
              causeKind: capture.source === 'chat' ? 'user_prompt' : 'system',
              triggerKind: capture.source === 'chat' ? 'user' : 'system',
              causeRef: `source:${capture.source}`,
              now: capture.createdAt,
            })

          let prepared: ReturnType<typeof prepareBotAiExchangeInsert> | null = null
          if (botsSettings.recordAiExchanges) {
            const previousChatContext =
              capture.source === 'chat'
                ? store.getLatestChatAiExchangeContext(botId, effectiveSessionId)
                : null
            prepared = prepareBotAiExchangeInsert({
              id: exchangeId,
              botId,
              botName,
              sessionId: effectiveSessionId,
              source: capture.source,
              provider: capture.provider,
              model: capture.model,
              api: capture.api,
              reasoningLevel: capture.reasoningLevel,
              status: capture.status,
              createdAt: capture.createdAt,
              completedAt: capture.completedAt,
              durationMs: capture.durationMs,
              httpStatuses: capture.httpStatuses,
              httpHeaders: capture.httpHeaders ?? null,
              canonicalContext: capture.canonicalContext,
              providerPayload: capture.providerPayload,
              response: capture.response,
              error: capture.error,
              imageLabels: capture.imageLabels,
              ...(previousChatContext
                ? {
                    previousCanonicalContext: previousChatContext.canonicalContext,
                    previousProviderPayload: previousChatContext.providerPayload,
                  }
                : {}),
              activeOrigin: capture.activeOrigin ?? getActiveOrigin?.() ?? null,
            })
            const summary = store.insertAiExchange(
              {
                ...prepared,
                traceId: effectiveLineage.traceId,
                turnId: effectiveLineage.turnId,
              },
              { now: now() },
            )
            recordActivity({
              scope: 'bot',
              botId,
              aiExchangeId: summary.id,
              repoPath: null,
              at: summary.createdAt,
              label: formatAiExchangeActivityLabel(summary.status),
              detail: formatAiExchangeActivityDetail(summary),
              durationMs: summary.durationMs,
              ok: summary.status === 'ok',
              error: summary.error ?? '',
            })
          }

          if (botsSettings.recordAiMetrics) {
            try {
              const sized = prepared
                ? {
                    messageCount: prepared.messageCount,
                    toolCount: prepared.toolCount,
                    requestEstTokens: prepared.requestEstTokens,
                    responseEstTokens: prepared.responseEstTokens,
                  }
                : computeExchangeMetrics({
                    canonicalContext: capture.canonicalContext,
                    providerPayload: capture.providerPayload,
                    response: capture.response,
                  })
              const rawUsage =
                capture.response && typeof capture.response === 'object' && !Array.isArray(capture.response)
                  ? (capture.response as Record<string, unknown>).usage
                  : null
              const effectiveSource = capture.source || 'chat'
              const effectiveProvider = capture.provider?.trim() || null
              const effectiveModel = capture.model?.trim() || null
              const effectiveApi = capture.api?.trim() || null
              const comparableCtx = store.metrics.getComparableCacheContext({
                botId,
                source: effectiveSource,
                provider: effectiveProvider,
                model: effectiveModel,
                api: effectiveApi,
              })
              const normalized = normalizeExchangeUsageAndCost({
                rawUsage,
                requestEstTokens: sized.requestEstTokens,
                responseEstTokens: sized.responseEstTokens,
                modelPricing: capture.modelPricing ?? null,
                provider: effectiveProvider,
                api: effectiveApi,
                previousSameModelReportedCache: comparableCtx.previousSameModelReportedCache,
              })
              // Compute content-free SHA-256 fingerprints strictly best-effort (even when recordAiExchanges is disabled).
              let fingerprints = {
                systemPromptHash: null as string | null,
                toolsHash: null as string | null,
                conversationPrefixHash: null as string | null,
                conversationPostResponseHash: null as string | null,
                hasLeadingCompactionSummary: false,
                prefixMessageCount: 0,
                requestMessageCount: 0,
              }
              try {
                fingerprints = computeExchangeCacheFingerprints({
                  providerPayload: capture.providerPayload,
                  canonicalContext: capture.canonicalContext,
                  response: capture.response,
                })
              } catch {
                // Best-effort only.
              }
              const pendingMarkers = effectiveSource === 'chat' ? pendingCacheMarkersByBot.get(botId) : undefined
              if (pendingMarkers && effectiveSource === 'chat' && capture.status === 'ok') {
                pendingCacheMarkersByBot.delete(botId)
              }
              const isNewSession = Boolean(pendingMarkers?.isNewSession)
              const afterCompaction = Boolean(
                pendingMarkers?.afterCompaction ||
                  (fingerprints.hasLeadingCompactionSummary &&
                    comparableCtx.previous !== null &&
                    !comparableCtx.previous.afterCompaction &&
                    fingerprints.prefixMessageCount <= 1),
              )
              const diag = classifyCacheDiagnosis({
                current: {
                  exchangeId,
                  sessionId: effectiveSessionId,
                  provider: effectiveProvider,
                  model: effectiveModel,
                  api: effectiveApi,
                  status: capture.status,
                  createdAt: capture.createdAt,
                  completedAt: capture.completedAt,
                  promptInputTokens: normalized.promptInputTokens,
                  inputTokens: normalized.inputTokens,
                  cacheReadTokens: normalized.cacheReadTokens,
                  cacheWriteTokens: normalized.cacheWriteTokens,
                  cacheUsageStatus: normalized.cacheUsageStatus,
                  cacheHitRate: normalized.cacheHitRate,
                  systemPromptHash: fingerprints.systemPromptHash,
                  toolsHash: fingerprints.toolsHash,
                  conversationPrefixHash: fingerprints.conversationPrefixHash,
                  conversationPostResponseHash: fingerprints.conversationPostResponseHash,
                  isNewSession,
                  afterCompaction,
                  messageCount: sized.messageCount,
                },
                previous: comparableCtx.previous,
                recentBaseline: comparableCtx.recentBaseline,
              })
              const lastHttpStatus = capture.httpStatuses.at(-1)?.status ?? null
              const errorCategory = classifyMetricErrorCategory(capture.status, lastHttpStatus, capture.error)
              const recResult = store.metrics.recordExchangeMetric({
                exchangeId,
                botId,
                botName,
                sessionId: effectiveSessionId,
                traceId: effectiveLineage.traceId,
                turnId: effectiveLineage.turnId,
                parentTurnId: effectiveLineage.parentTurnId,
                parentBotId: effectiveLineage.parentBotId ?? null,
                parentBotName: effectiveLineage.parentBotName ?? null,
                causeKind: effectiveLineage.causeKind,
                causeRef: effectiveLineage.causeRef,
                triggerKind: effectiveLineage.triggerKind,
                delegationDepth: effectiveLineage.delegationDepth,
                rootBotId: effectiveLineage.rootBotId ?? botId,
                rootBotName: effectiveLineage.rootBotName ?? botName,
                source: effectiveSource,
                provider: effectiveProvider,
                model: effectiveModel,
                api: effectiveApi,
                reasoningLevel: capture.reasoningLevel?.trim() || null,
                status: capture.status,
                createdAt: capture.createdAt,
                completedAt: capture.completedAt,
                durationMs: capture.durationMs,
                httpAttemptCount: Math.max(1, capture.httpStatuses.length),
                messageCount: sized.messageCount,
                toolCount: sized.toolCount,
                errorCategory,
                errorMessage: capture.error ?? null,
                inputTokens: normalized.inputTokens,
                outputTokens: normalized.outputTokens,
                cacheReadTokens: normalized.cacheReadTokens,
                cacheWriteTokens: normalized.cacheWriteTokens,
                promptInputTokens: normalized.promptInputTokens,
                reasoningTokens: normalized.reasoningTokens,
                totalTokens: normalized.totalTokens,
                usageSource: normalized.usageSource,
                cacheUsageStatus: normalized.cacheUsageStatus,
                cacheHitRate: normalized.cacheHitRate,
                cacheSavingsUsd: normalized.cacheSavingsUsd,
                systemPromptHash: fingerprints.systemPromptHash,
                toolsHash: fingerprints.toolsHash,
                conversationPrefixHash: fingerprints.conversationPrefixHash,
                conversationPostResponseHash: fingerprints.conversationPostResponseHash,
                isNewSession,
                afterCompaction,
                previousComparableExchangeId: comparableCtx.previous?.exchangeId ?? null,
                elapsedSincePreviousMs: diag.elapsedSincePreviousMs,
                cacheDiagnosis: diag.cacheDiagnosis,
                cacheDiagnosisFactors: diag.cacheDiagnosisFactors,
                isCacheAnomaly: diag.isCacheAnomaly,
                inputCostUsd: normalized.inputCostUsd,
                outputCostUsd: normalized.outputCostUsd,
                cacheReadCostUsd: normalized.cacheReadCostUsd,
                cacheWriteCostUsd: normalized.cacheWriteCostUsd,
                totalCostUsd: normalized.totalCostUsd,
                costSource: normalized.costSource,
                currency: normalized.currency,
              })
              // Record per-turn offered tools snapshot for chat exchanges (bounded, sorted, deduplicated; no schemas/descriptions).
              if ((capture.source || 'chat') === 'chat') {
                const rawOffered =
                  capture.offeredTools && capture.offeredTools.length > 0
                    ? capture.offeredTools
                    : normalizeOfferedToolNames(liveSession?.handle.getActiveToolNames?.() ?? [])
                if (rawOffered.length > 0) {
                  const snapshotItems: OfferedToolSnapshotItem[] = rawOffered.map((toolName) => {
                    const meta = classifyToolForMetrics(liveSession, toolName)
                    return {
                      toolName,
                      category: meta.category,
                      source: meta.source,
                      mutating: meta.mutating,
                    }
                  })
                  store.metrics.recordTurnOfferedTools({
                    turnId: effectiveLineage.turnId,
                    traceId: effectiveLineage.traceId,
                    botId,
                    botName,
                    tools: snapshotItems,
                    provider: capture.provider?.trim() || null,
                    model: capture.model?.trim() || null,
                    api: capture.api?.trim() || null,
                    reasoningLevel: capture.reasoningLevel?.trim() || null,
                    causeKind: effectiveLineage.causeKind,
                    triggerKind: effectiveLineage.triggerKind,
                    delegationDepth: effectiveLineage.delegationDepth,
                    parentBotId: effectiveLineage.parentBotId ?? null,
                    createdAt: capture.createdAt,
                  })
                }
              }
              // Standalone helper exchanges (not belonging to an actively tracked turn) finish immediately.
              if (!capturedLineage && recResult.inserted) {
                store.metrics.finishTurn({
                  turnId: effectiveLineage.turnId,
                  finishedAt: capture.completedAt,
                  status: capture.status === 'ok' ? 'succeeded' : capture.status === 'aborted' ? 'aborted' : 'failed',
                  errorCategory,
                  errorMessage: capture.error ?? null,
                })
              }
              if (recResult.inserted) {
                emitAppEvent('bots:metrics', {
                  botId,
                  traceId: effectiveLineage.traceId,
                  turnId: effectiveLineage.turnId,
                  at: capture.completedAt,
                })
              }
            } catch (metricErr) {
              log.debug('failed to record lightweight bot AI metric', { botId, source: capture.source, error: metricErr })
            }
          }
        } catch (error) {
          log.warn('failed to persist bot AI exchange trace', { botId, source: capture.source, error })
        }
      },
    }
  }

  function ensureDb(): BotsDb {
    if (closed) throw new Error('Bots service has shut down.')
    const store = tryEnsureDb()
    if (!store) {
      throw new Error(degradedErrorMessage(degradedState!))
    }
    return store
  }

  const teamCardRemindersService = createBotTeamCardRemindersService({
    getDb: () => (closed ? null : tryEnsureDb()),
    getTimezone: () => safeRoutineTimezone(userContext.timezone),
    now,
    onBotNotificationsEnqueued: (recipientBotIds) => {
      scheduleTeamCardOutboxDrain(recipientBotIds)
    },
    onOwnerReminderNotification: (notification) => {
      if (notificationCategories.cardReminders) {
        const offsetLabel = formatCardReminderOffsetLabel(notification.offsetMinutes)
        const missedPrefix = notification.missed ? 'Missed reminder · ' : ''
        options.onRecordNotification?.({
          id: notification.notificationId,
          kind: 'team-card-reminder',
          category: 'team-card-reminder',
          title: `${missedPrefix}${notification.cardTitle}`,
          body: notification.missed
            ? `Late reminder (${offsetLabel}) — was due ${notification.dueFormatted}`
            : `Reminder (${offsetLabel}) — due ${notification.dueFormatted}`,
          context: `${notification.teamName} · ${notification.boardName} › ${notification.columnName}`,
          source: {
            kind: 'team-card',
            teamId: notification.teamId,
            boardId: notification.boardId,
            cardId: notification.cardId,
          },
          createdAt: notification.firedAt,
          read: false,
        })
      }
      options.onTeamCardReminderOwnerNotification?.(notification)
      options.eventBus?.publish('bot.teamCardReminder', notification)
      if (notificationCategories.cardReminders && options.dispatchTeamCardReminderPush) {
        void trackBackgroundTask(
          options.dispatchTeamCardReminderPush(notification).catch((error: unknown) => {
            log.warn('team card reminder web push dispatch failed', {
              cardId: notification.cardId,
              error,
            })
          }),
          notification.teamId,
        )
      }
    },
    onLog: (message, meta) => log.warn(message, meta),
  })

  const teamCardsService = createBotTeamCardsService({
    getDb: () => (closed ? null : tryEnsureDb()),
    getTimezone: () => safeRoutineTimezone(userContext.timezone),
    now,
    onEvent: (payload) => {
      try {
        emitAppEvent('bots:team-cards', payload)
      } catch (error) {
        log.debug('failed to emit bots:team-cards event', {
          teamId: payload.teamId,
          seq: payload.seq,
          error,
        })
      }
    },
    onScheduleChanged: () => {
      teamCardRemindersService.refreshSchedule()
    },
    getBotTurnContext: (botId) => {
      const live = resolvedLive.get(botId.trim())
      if (!live || live.disposed) return null
      return {
        activeChain: live.activeChain ?? null,
        activeLineage: live.activeLineage ?? null,
      }
    },
    evaluateWatcherChain: ({ actorBotId, recipientBotId, activeChain }) =>
      communicationGuard.evaluateChainOnly({
        senderBotId: actorBotId,
        targetBotId: recipientBotId,
        activeChain,
        allowDirectContinuation: false,
      }),
    onNotificationsSuppressed: (suppressed) => {
      const ts = now()
      for (const item of suppressed) {
        log.warn('team card watcher wake suppressed by loop guard', {
          teamId: item.teamId,
          boardId: item.boardId,
          cardId: item.cardId,
          eventSeq: item.eventSeq,
          eventType: item.eventType,
          actorBotId: item.actorBotId,
          recipientBotId: item.recipientBotId,
          code: item.code,
          reason: item.reason,
        })
        recordActivity({
          scope: 'bot',
          botId: item.actorBotId,
          repoPath: null,
          at: ts,
          label: `Card watcher wake suppressed (${item.code})`,
          detail: `card ${item.cardId} #${item.eventSeq} -> ${item.recipientBotId}: ${item.reason}`,
          durationMs: 0,
          ok: false,
          error: item.reason,
        })
      }
    },
    onNotificationsEnqueued: (recipientBotIds) => {
      scheduleTeamCardOutboxDrain(recipientBotIds)
    },
  })

  function userCardsCaller(teamId: string) {
    return { kind: 'user' as const, teamId, userName: userContext.name || 'You' }
  }

  function botsRootDir(): string {
    return path.join(options.dataDir(), 'bots')
  }

  function botHomeDir(botId: string): string {
    if (!isValidBotId(botId)) {
      throw new Error(`Invalid bot id: ${botId}`)
    }
    return path.join(botsRootDir(), botId)
  }

  function botAgentsMdPath(botId: string): string {
    return path.join(botHomeDir(botId), 'AGENTS.md')
  }

  function botLegacyAgentsMdPath(botId: string): string {
    return path.join(botHomeDir(botId), 'agents.md')
  }

  function botChatHistoryPath(botId: string): string {
    return path.join(botHomeDir(botId), BOT_CHAT_HISTORY_FILENAME)
  }

  /**
   * Resolve the effective custom section name for a bot's `AGENTS.md`:
   * - Top-level bot: resolves `record.groupId` via `store.getGroup(groupId)` (null when Ungrouped or deleted).
   * - Sub-bot: inherits its root ancestor's custom section (walking `parentBotId` with cycle protection;
   *   null when the ancestor is missing or Ungrouped).
   * - Pinned state is UI-only and never rendered as a section.
   */
  function resolveBotSectionName(record: BotRecord, store: BotsDb): string | null {
    let effective: BotRecord = record
    if (record.parentBotId !== null) {
      const visited = new Set<string>([record.id])
      let cursor: BotRecord | null = record
      while (cursor && cursor.parentBotId !== null && !visited.has(cursor.parentBotId)) {
        const parent = store.getBot(cursor.parentBotId)
        if (!parent) return null
        visited.add(parent.id)
        cursor = parent
      }
      if (!cursor || cursor.parentBotId !== null) return null
      effective = cursor
    }
    if (!effective.groupId || isBuiltinBotGroupId(effective.groupId)) return null
    const group = store.getGroup(effective.groupId)
    return group?.name ?? null
  }

  function renderAgentsMdForRecord(
    record: BotRecord,
    store: BotsDb,
    overrides?: {
      name?: string
      about?: string
      instructions?: string | null
      model?: AiModelRef | null
      cliModel?: string | null
      cliReasoningEffort?: string | null
    },
  ): string {
    const parentRecord = record.parentBotId ? store.getBot(record.parentBotId) ?? null : null
    const section = resolveBotSectionName(record, store)
    const rules = store.listKnowledgeForAgentsMd(record.id)
    const skills = listEffectiveSkillsForAgentsMd(store, record.id)
    return renderBotAgentsMd({
      id: record.id,
      name: overrides?.name ?? record.name,
      createdAt: record.createdAt,
      about: overrides?.about ?? record.about,
      instructions: overrides && 'instructions' in overrides ? overrides.instructions : record.instructions,
      homeDir: botHomeDir(record.id),
      parentBotId: record.parentBotId,
      ...(parentRecord ? { parentBotName: parentRecord.name } : {}),
      ...(section ? { section } : {}),
      maxSubBotDepth,
      backend: record.backend,
      cliHarnessId: record.cliHarnessId,
      cliModel: overrides && 'cliModel' in overrides ? overrides.cliModel : record.cliModel,
      cliReasoningEffort:
        overrides && 'cliReasoningEffort' in overrides ? overrides.cliReasoningEffort : record.cliReasoningEffort,
      model: overrides && 'model' in overrides ? overrides.model : record.model,
      rules,
      skills,
      userContext,
      adminAccess: record.adminAccess,
    })
  }

  async function writeCanonicalAgentsMd(botId: string, content: string): Promise<string> {
    const homeDir = botHomeDir(botId)
    const canonicalPath = botAgentsMdPath(botId)
    const legacyPath = botLegacyAgentsMdPath(botId)
    await writeAgentsFile(canonicalPath, content)
    const entries = await fs.readdir(homeDir).catch(() => [] as string[])
    if (entries.includes('AGENTS.md') && entries.includes('agents.md')) {
      // Case-sensitive filesystem: remove leftover lowercase file after canonical write succeeds.
      await fs.rm(legacyPath, { force: true }).catch(() => undefined)
    } else if (!entries.includes('AGENTS.md') && entries.includes('agents.md')) {
      // Case-insensitive filesystem: rename existing lowercase entry to canonical casing.
      await fs.rename(legacyPath, canonicalPath).catch(() => undefined)
    }
    return canonicalPath
  }

  /**
   * Re-render a bot's `AGENTS.md` and atomically rewrite it only when the file is missing,
   * uses legacy casing, or differs from the rendered content. On write failure, leaves the
   * SQLite record and any existing file intact and falls back to the existing file path.
   */
  async function syncBotAgentsMd(record: BotRecord, store: BotsDb): Promise<{ agentsMdPath: string; written: boolean }> {
    return withAgentsMdLock(record.id, async () => {
      const homeDir = botHomeDir(record.id)
      const canonicalAgentsPath = botAgentsMdPath(record.id)
      const legacyAgentsPath = botLegacyAgentsMdPath(record.id)
      if (closed || !db || deletingBots.has(record.id)) return { agentsMdPath: canonicalAgentsPath, written: false }

      const freshRecord = store.getBot(record.id)
      if (!freshRecord) return { agentsMdPath: canonicalAgentsPath, written: false }

      // Render synchronously while the DB handle is verified open (before any async fs work).
      const rendered = renderAgentsMdForRecord(freshRecord, store)

      const entries = await fs.readdir(homeDir).catch(() => [] as string[])
      const hasCanonicalAgents = entries.includes('AGENTS.md')
      const hasLegacyAgents = entries.includes('agents.md')

      if (hasCanonicalAgents && !hasLegacyAgents) {
        const existing = await fs.readFile(canonicalAgentsPath, 'utf8').catch(() => null)
        if (existing === rendered) {
          return { agentsMdPath: canonicalAgentsPath, written: false }
        }
      }

      if (closed || !db || deletingBots.has(record.id)) return { agentsMdPath: canonicalAgentsPath, written: false }

      try {
        await fs.mkdir(homeDir, { recursive: true })
        await writeCanonicalAgentsMd(freshRecord.id, rendered)
        const live = resolvedLive.get(freshRecord.id)
        if (live && !live.disposed) {
          live.handle.setContextFiles?.([canonicalAgentsPath])
        }
        return { agentsMdPath: canonicalAgentsPath, written: true }
      } catch (error) {
        log.warn('failed to refresh bot AGENTS.md; keeping existing file if present', {
          botId: freshRecord.id,
          error,
        })
        const fallbackPath = hasCanonicalAgents
          ? canonicalAgentsPath
          : hasLegacyAgents
            ? legacyAgentsPath
            : existsSync(canonicalAgentsPath)
              ? canonicalAgentsPath
              : existsSync(legacyAgentsPath)
                ? legacyAgentsPath
                : canonicalAgentsPath
        return { agentsMdPath: fallbackPath, written: false }
      }
    })
  }

  function collectBotAndDescendantIds(rootBotIds: readonly string[], store: BotsDb): string[] {
    if (rootBotIds.length === 0) return []
    const allBots = store.listBots()
    const childrenByParent = new Map<string, string[]>()
    for (const bot of allBots) {
      if (bot.parentBotId) {
        let list = childrenByParent.get(bot.parentBotId)
        if (!list) {
          list = []
          childrenByParent.set(bot.parentBotId, list)
        }
        list.push(bot.id)
      }
    }
    const result: string[] = []
    const seen = new Set<string>()
    const queue = [...rootBotIds]
    while (queue.length > 0) {
      const id = queue.shift()!
      if (seen.has(id)) continue
      seen.add(id)
      result.push(id)
      const children = childrenByParent.get(id)
      if (children) {
        for (const childId of children) {
          if (!seen.has(childId)) queue.push(childId)
        }
      }
    }
    return result
  }

  async function refreshAgentsMdForBotsAndDescendants(rootBotIds: readonly string[], store: BotsDb): Promise<void> {
    if (closed || !db || rootBotIds.length === 0) return
    const targetIds = collectBotAndDescendantIds(rootBotIds, store)
    for (const targetId of targetIds) {
      if (closed || !db) return
      const record = store.getBot(targetId)
      if (!record) continue
      await syncBotAgentsMd(record, store)
    }
  }

  async function refreshAllAgentsMd(): Promise<void> {
    if (closed) return
    if (!db && !existsSync(path.join(options.dataDir(), 'bots.sqlite'))) return
    const store = tryEnsureDb()
    if (!store || closed) return
    let botRecords: BotRecord[]
    try {
      botRecords = store.listBots()
    } catch (error) {
      log.warn('failed to list bots for AGENTS.md refresh', { error })
      return
    }
    for (const record of botRecords) {
      if (closed || !db) return
      await syncBotAgentsMd(record, store)
    }
  }

  async function ensureBotHomeLayout(record: BotRecord): Promise<{ agentsMdPath: string; sessionFile: string }> {
    const canonicalSessionPath = botChatHistoryPath(record.id)
    if (closed || !db || deletingBots.has(record.id)) {
      return { agentsMdPath: botAgentsMdPath(record.id), sessionFile: canonicalSessionPath }
    }
    const store = ensureDb()
    const homeDir = botHomeDir(record.id)
    const { agentsMdPath } = await syncBotAgentsMd(record, store)
    if (closed || !db || deletingBots.has(record.id)) return { agentsMdPath, sessionFile: canonicalSessionPath }

    const freshRecord = store.getBot(record.id)
    if (!freshRecord) return { agentsMdPath, sessionFile: canonicalSessionPath }

    // CLI-backed bots own their native harness conversation; never create or migrate Pi chat-history.jsonl files (FR-11).
    if (freshRecord.backend === 'cli-agent') {
      return { agentsMdPath, sessionFile: '' }
    }

    let sessionFile = canonicalSessionPath
    if (existsSync(canonicalSessionPath)) {
      if (freshRecord.piSessionFile !== BOT_CHAT_HISTORY_FILENAME) {
        store.updateBot(freshRecord.id, { piSessionFile: BOT_CHAT_HISTORY_FILENAME, updatedAt: now() })
      }
    } else if (freshRecord.piSessionFile && freshRecord.piSessionFile !== BOT_CHAT_HISTORY_FILENAME) {
      const recordedPath = resolveInside(homeDir, freshRecord.piSessionFile)
      if (recordedPath && existsSync(recordedPath)) {
        try {
          await moveSession(recordedPath, canonicalSessionPath)
          if (!closed && db && !deletingBots.has(freshRecord.id)) {
            store.updateBot(freshRecord.id, { piSessionFile: BOT_CHAT_HISTORY_FILENAME, updatedAt: now() })
          }
          const legacyPiDir = path.join(homeDir, 'pi')
          if (path.dirname(recordedPath) === legacyPiDir) {
            await fs.rmdir(legacyPiDir).catch(() => undefined)
          }
        } catch (error) {
          log.warn('failed to migrate bot session file; falling back to legacy path', {
            botId: freshRecord.id,
            from: recordedPath,
            to: canonicalSessionPath,
            error,
          })
          sessionFile = recordedPath
        }
      }
    }

    return { agentsMdPath, sessionFile }
  }

  function collectTeamForbiddenIdSlugs(store: BotsDb, teamId?: string | null): Set<string> {
    const forbidden = new Set<string>(RESERVED_TEAM_MEMBER_SLUGS)
    if (teamId) {
      for (const member of listTeamMembers(teamId, store.listBots())) {
        const memberSlug = deriveBotNameSlug(member.name)
        if (memberSlug) forbidden.add(memberSlug)
      }
    }
    return forbidden
  }

  function isBotIdAvailable(
    store: BotsDb,
    candidate: string,
    forbiddenSlugs?: ReadonlySet<string>,
  ): boolean {
    if (!isValidBotId(candidate)) return false
    if (forbiddenSlugs?.has(candidate.toLowerCase())) return false
    return !store.getBot(candidate) && !existsSync(path.join(botsRootDir(), candidate))
  }

  function mintBotId(storeArg?: BotsDb, mintOptions?: { teamId?: string | null }): string {
    const store = storeArg ?? ensureDb()
    const forbiddenSlugs = collectTeamForbiddenIdSlugs(store, mintOptions?.teamId)
    for (let attempt = 0; attempt < BOT_ID_MINT_MAX_ATTEMPTS; attempt++) {
      let candidate: string
      try {
        candidate = generateBotIdSlug()
      } catch (error) {
        log.warn('coolname bot ID generation failed; falling back to legacy hex allocator', {
          attempt,
          error,
        })
        break
      }
      if (isBotIdAvailable(store, candidate, forbiddenSlugs)) {
        return candidate
      }
    }
    for (let attempt = 0; attempt < BOT_ID_MINT_MAX_ATTEMPTS; attempt++) {
      const candidate = `bot-${randomBytes(5).toString('hex')}`
      if (isBotIdAvailable(store, candidate, forbiddenSlugs)) {
        return candidate
      }
    }
    throw new Error('Could not allocate a unique bot identifier.')
  }

  function mintGroupId(): string {
    const store = ensureDb()
    for (let attempt = 0; attempt < 100; attempt++) {
      const candidate = `grp-${randomBytes(5).toString('hex')}`
      if (!store.getGroup(candidate)) {
        return candidate
      }
    }
    throw new Error('Could not allocate a unique section identifier.')
  }

  function defaultReasoningEffort(): AiReasoningEffort {
    return aiSettings ? effectiveAiReasoningEffort(aiSettings) : DEFAULT_AI_REASONING_EFFORT
  }

  function resolveCliHarnessInfoForRecord(
    record: BotRecord,
    cliHarnesses?: readonly BotCliHarnessInfo[],
  ): { available: boolean; reason: string | null } {
    if (record.backend !== 'cli-agent') {
      return { available: true, reason: null }
    }
    if (!record.cliHarnessId) {
      return { available: false, reason: 'No supported CLI agent harness is configured for this bot.' }
    }
    const found = cliHarnesses?.find((h) => h.id === record.cliHarnessId)
    if (found) {
      if (!found.available) {
        return {
          available: false,
          reason: found.reason ?? `${found.name} is not installed or unavailable.`,
        }
      }
      if (found.versionStatus === 'blocked') {
        return {
          available: false,
          reason:
            found.versionWarning ??
            found.reason ??
            `${found.name}${found.version ? ` v${found.version}` : ''} is blocked due to a known incompatibility.`,
        }
      }
      return { available: true, reason: null }
    }
    const adapter = cliBackendRegistry.getAdapter(record.cliHarnessId)
    if (!adapter) {
      return {
        available: false,
        reason: `Unsupported CLI agent harness "${record.cliHarnessId}" for CLI-backed bots.`,
      }
    }
    return { available: true, reason: null }
  }

  function resolveModelForRecord(
    record: BotRecord,
    models: readonly AgentModelInfo[],
    defaultModel: AgentModelInfo | null,
    cliHarnesses?: readonly BotCliHarnessInfo[],
  ): AgentModelInfo | null {
    const live = resolvedLive.get(record.id)
    if (live && !live.disposed && live.handle.model) return live.handle.model
    if (record.backend === 'cli-agent') {
      const avail = resolveCliHarnessInfoForRecord(record, cliHarnesses)
      if (!avail.available || !record.cliHarnessId) return null
      const label = record.cliModel?.trim() || 'Default'
      return {
        provider: `cli:${record.cliHarnessId}`,
        id: record.cliModel?.trim() || 'default',
        name: `${cliBotHarnessDisplayName(record.cliHarnessId)} (${label})`,
        providerName: cliBotHarnessDisplayName(record.cliHarnessId),
        images: true,
        reasoning: false,
      }
    }
    if (record.model) {
      const found = models.find((m) => m.provider === record.model!.provider && m.id === record.model!.id)
      if (found) return found
    }
    return defaultModel ?? models[0] ?? null
  }

  function buildTeamSummaryForLeader(
    leaderId: string,
    allRecords?: readonly BotRecord[],
    teamMetaMap?: ReturnType<BotsDb['getTeamSummaryMap']>,
  ): BotTeamSummary | null {
    const store = tryEnsureDb()
    if (!store) return null
    const records = allRecords ?? store.listBots()
    const members = records.filter((b) => b.parentBotId === leaderId)
    let activeMemberCount = 0
    for (const member of members) {
      const live = resolvedLive.get(member.id)
      if (live && !live.disposed && (live.transcript.busy || live.compacting || hasPendingApproval(live.transcript))) {
        activeMemberCount++
      }
    }
    const meta = teamMetaMap ? teamMetaMap.get(leaderId) : store.getTeamSummaryMap().get(leaderId)
    const nameById = new Map(records.map((b) => [b.id, b.name]))
    let latestEventPreview: string | null = null
    if (meta?.latestEventType && meta.latestEventPayload) {
      const synthetic = {
        teamId: leaderId,
        seq: meta.latestSeq,
        type: meta.latestEventType,
        actorBotId: leaderId,
        payload: meta.latestEventPayload,
        at: meta.latestEventAt ?? 0,
      } as BotTeamEvent
      latestEventPreview = formatTeamEventSummary(synthetic, nameById)
    }
    return {
      teamId: leaderId,
      memberCount: members.length,
      activeMemberCount,
      latestSeq: meta?.latestSeq ?? 0,
      latestEventAt: meta?.latestEventAt ?? null,
      latestEventType: meta?.latestEventType ?? null,
      latestEventPreview,
    }
  }

  function summaryOfRecord(
    record: BotRecord,
    models: readonly AgentModelInfo[],
    defaultModel: AgentModelInfo | null,
    queuedCounts?: ReadonlyMap<string, number>,
    teamContext?: {
      allRecords: readonly BotRecord[]
      teamMetaMap: ReturnType<BotsDb['getTeamSummaryMap']>
    },
    cliHarnesses?: readonly BotCliHarnessInfo[],
  ): BotSummary {
    const live = resolvedLive.get(record.id)
    const activeLive = live && !live.disposed ? live : null
    const homeDir = botHomeDir(record.id)
    const hasValidAvatarImage =
      record.avatarKind === 'image' &&
      record.avatarImageVersion !== null &&
      resolveBotAvatarImageFile(homeDir, record.avatarImageVersion) !== null
    const resolvedModel = resolveModelForRecord(record, models, defaultModel, cliHarnesses)
    const isCliBot = record.backend === 'cli-agent'
    const cliAvail = isCliBot ? resolveCliHarnessInfoForRecord(record, cliHarnesses) : null
    const activeCliHandle = activeLive && isCliSessionHandle(activeLive.handle) ? activeLive.handle : null
    const cliSessionStatus: CliBotSessionStatus | null = isCliBot
      ? activeCliHandle
        ? activeCliHandle.cliSessionStatus
        : (cliSessionStatuses.get(record.id) ?? (cliAvail?.available ? 'idle' : 'error'))
      : null
    const cliManualControl = Boolean(activeCliHandle?.manualControlActive)
    const cliTerminalAttached = Boolean(activeCliHandle?.terminalAttached)
    const cliLogFilePath = isCliBot
      ? (activeCliHandle?.logFilePath ?? cliBotLogFilePath(homeDir, record.cliHarnessId ?? 'antigravity'))
      : null
    const cliHasCompactableHistory = isCliBot
      ? Boolean(tryEnsureDb()?.hasCliCompactableHistory(record.id))
      : false
    const cliHasConversation = isCliBot
      ? Boolean(record.cliSessionId || activeCliHandle?.conversationId || cliHasCompactableHistory || record.lastMessageAt !== null)
      : false
    const queuedCount = queuedCounts ? (queuedCounts.get(record.id) ?? 0) : getDurableQueuedCount(record.id)
    const unavailableFallbackReason = isCliBot
      ? (cliAvail?.reason ?? 'Antigravity CLI is unavailable.')
      : BOT_INBOX_NO_MODEL_REASON
    const queueBlockedReason =
      !record.disabled && queuedCount > 0
        ? (blockedBots.get(record.id) ?? (!resolvedModel ? unavailableFallbackReason : null))
        : null
    const team =
      record.parentBotId === null
        ? buildTeamSummaryForLeader(record.id, teamContext?.allRecords, teamContext?.teamMetaMap)
        : null
    const activeTasks = activeTasksSummaryForBot(record.id)
    const templatesSvc = options.getCliAgentTemplatesService?.()
    const cliAgentTemplates = templatesSvc ? templatesSvc.listEffectiveTemplatesForBotSync(record.id) : undefined
    let botTemplates: ReturnType<BotTemplatesService['listEffectiveTemplatesForBotSync']> | undefined
    try {
      botTemplates = botTemplatesService.listEffectiveTemplatesForBotSync(record.id)
    } catch {
      botTemplates = undefined
    }
    return {
      id: record.id,
      name: record.name,
      parentBotId: record.parentBotId,
      groupId: record.parentBotId === null ? record.groupId : null,
      about: record.about,
      instructions: record.instructions,
      templateProvenance: record.templateProvenance,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      backend: record.backend,
      cliHarnessId: record.cliHarnessId,
      cliModel: record.cliModel,
      cliReasoningEffort: record.cliReasoningEffort,
      ...(isCliBot
        ? {
            cliSessionStatus,
            cliManualControl,
            cliTerminalAttached,
            cliLogFilePath,
            cliHasConversation,
            cliHasCompactableHistory,
            cliHarnessAvailable: Boolean(cliAvail?.available),
            cliHarnessUnavailableReason: cliAvail?.reason ?? null,
            cliLaunchConfig: record.cliLaunchConfig ?? null,
          }
        : {}),
      model: record.model,
      resolvedModel,
      reasoningEffort: record.reasoningEffort,
      settings: record.settings,
      mcpServers: [...record.mcpServers],
      homeDir,
      piSessionFile: record.piSessionFile,
      greeted: record.greeted,
      lastMessage: record.lastMessage,
      lastMessageAt: record.lastMessageAt,
      unread: record.unread,
      pinned: record.pinned && record.parentBotId === null,
      adminAccess: record.adminAccess,
      disabled: record.disabled,
      avatarKind: hasValidAvatarImage ? 'image' : 'emoji',
      avatarColor: record.avatarColor,
      avatarEmoji: record.avatarEmoji,
      avatarImageVersion: hasValidAvatarImage ? record.avatarImageVersion : null,
      busy: activeLive
        ? (activeLive.transcript.busy ||
            activeLive.compacting ||
            Boolean(activeLive.handle.isCompacting) ||
            Boolean(activeLive.handle.isStreaming))
        : false,
      compacting: activeLive ? (activeLive.compacting || Boolean(activeLive.handle.isCompacting)) : false,
      waitingApproval: activeLive ? hasPendingApproval(activeLive.transcript) : false,
      queuedCount,
      ...(queueBlockedReason ? { queueBlockedReason } : {}),
      ...(team ? { team } : {}),
      ...(activeTasks.activeCount > 0 ? { activeTasks } : {}),
      ...(cliAgentTemplates !== undefined ? { cliAgentTemplates } : {}),
      ...(botTemplates !== undefined ? { botTemplates } : {}),
    }
  }

  function activeTasksSummaryForBot(botId: string): BotActiveTasksSummary {
    const tasksSvc = options.getTasksService?.()
    if (tasksSvc) {
      try {
        return tasksSvc.getActiveTasksSummary(botId)
      } catch {
        // Fall through to local wait-task fallback.
      }
    }
    const store = tryEnsureDb()
    if (!store) return EMPTY_BOT_ACTIVE_TASKS_SUMMARY
    try {
      const waits = store.listWaitTasksForOwner(botId, { activeOnly: true, limit: 50 })
      if (waits.length === 0) return EMPTY_BOT_ACTIVE_TASKS_SUMMARY
      const allBots = store.listBots()
      const byId = new Map(allBots.map((b) => [b.id, b]))
      const projected: BotTaskSummary[] = waits.map((w) => {
        const targetBot = byId.get(w.targetBotId)
        return {
          taskId: formatBotTaskId('wait', w.id),
          kind: w.kind,
          status: w.status,
          ownerBotId: w.ownerBotId,
          title: w.summary || (w.kind === 'team_wait' ? `Team mention to ${targetBot?.name ?? w.targetBotName}` : `Direct message to ${targetBot?.name ?? w.targetBotName}`),
          target: {
            kind: 'bot',
            id: w.targetBotId,
            name: targetBot?.name ?? w.targetBotName,
            deleted: !targetBot,
          },
          createdAt: w.createdAt,
          updatedAt: w.updatedAt,
          startedAt: w.startedAt,
          finishedAt: w.finishedAt,
          cancellable: true,
          nonCancellableReason: null,
          outcome: w.outcome,
          error: w.failureReason,
          cancelledBy: w.cancelledBy,
          refs: {
            sourceId: w.id,
            targetBotId: w.targetBotId,
            teamId: w.teamId,
            teamSeq: w.teamSeq,
            responseTeamSeq: w.responseTeamSeq,
            outgoingMessageId: w.sourceMessageId,
            traceId: w.traceId,
            parentTurnId: w.parentTurnId,
            targetTurnId: w.targetTurnId,
            chainId: w.chainId,
          },
        }
      })
      return buildBotActiveTasksSummary(projected)
    } catch {
      return EMPTY_BOT_ACTIVE_TASKS_SUMMARY
    }
  }

  function notifyWaitTasksChanged(ownerBotId: string, reason: string): void {
    const trimmed = ownerBotId.trim()
    if (!trimmed || closed) return
    const tasksSvc = options.getTasksService?.()
    if (tasksSvc) {
      try {
        tasksSvc.notifyBotTasksChanged(trimmed, reason)
      } catch {
        // Isolate task notification errors.
      }
    } else {
      emitAppEvent('bots:tasks', {
        botId: trimmed,
        activeSummary: activeTasksSummaryForBot(trimmed),
        reason,
        at: now(),
      })
    }
    broadcastList()
  }

  function reconcileSettledWaitTasks(input: {
    waitTaskIds: readonly string[]
    aborted: boolean
    manualAbort: boolean
    turnError: string | null
    finishedAt: number
  }): void {
    if (input.waitTaskIds.length === 0) return
    const store = tryEnsureDb()
    if (!store) return
    const affectedOwners = new Set<string>()
    for (const wtId of input.waitTaskIds) {
      const existing = store.getWaitTask(wtId)
      if (!existing || isTerminalBotTaskStatus(existing.status)) continue
      if (existing.kind === 'direct_wait' || existing.kind === 'team_wait') {
        const reason =
          input.aborted || input.manualAbort
            ? 'Target bot turn was stopped before responding.'
            : input.turnError
              ? sanitizeBotTaskDisplayText(redact(input.turnError), 240) || 'Target bot turn failed.'
              : existing.kind === 'team_wait'
                ? 'Target bot ended its team turn without calling respond_to_team_message.'
                : 'Target bot ended its turn without replying.'
        const outcome =
          input.aborted || input.manualAbort
            ? 'target_aborted'
            : input.turnError
              ? 'target_error'
              : 'no_reply'
        const res = store.failWaitTask(wtId, { reason, outcome, finishedAt: input.finishedAt })
        if (res.transitioned && res.record) affectedOwners.add(res.record.ownerBotId)
      }
    }
    for (const ownerId of affectedOwners) {
      notifyWaitTasksChanged(ownerId, 'wait_settled')
    }
  }

  function isInboxItemQueued(inboxId: string): boolean {
    if (!inboxId || closed) return false
    try {
      const msg = inboxQueues.getCore()?.getMessage<BotInboxItem>(inboxId)
      return Boolean(msg && msg.queue === BOT_INBOX_QUEUE_NAME && (msg.state === 'queued' || msg.state === 'claimed'))
    } catch {
      return false
    }
  }

  async function cancelWaitTarget(input: {
    targetBotId: string
    waitTaskId: string
    targetInboxId: string | null
    targetTurnId: string | null
  }): Promise<{
    inboxRemoved: boolean
    targetTurnAborted: boolean
    targetTurnSkippedReason: string | null
    error?: string
  }> {
    let inboxRemoved = false
    let targetTurnAborted = false
    let targetTurnSkippedReason: string | null = null
    const errors: string[] = []

    // Step 1: Remove ONLY the matching unstarted queued inbox item (never unrelated target prompts).
    if (input.targetInboxId) {
      try {
        const core = inboxQueues.getCore()
        const existing = core?.getMessage<BotInboxItem>(input.targetInboxId) ?? null
        if (
          existing &&
          existing.queue === BOT_INBOX_QUEUE_NAME &&
          existing.partitionKey === botInboxPartitionKey(input.targetBotId) &&
          existing.state === 'queued'
        ) {
          const removed = inboxQueues.cancel(BOT_INBOX_QUEUE_NAME, input.targetInboxId)
          if (removed) {
            inboxRemoved = true
            emitQueuedEventForBot(input.targetBotId, { type: 'queued_removed', id: input.targetInboxId })
            if (isBotInboxItem(existing.payload)) {
              cleanupUnlinkedAttachments(input.targetBotId, newlyCreatedAttachmentIdsOfItem(existing.payload))
            }
            if (getDurableQueuedCount(input.targetBotId) === 0) {
              blockedBots.delete(input.targetBotId)
            }
            broadcastList()
          }
        }
      } catch (err) {
        errors.push(
          sanitizeBotTaskDisplayText(redact(err instanceof Error ? err.message : String(err)), 200) ||
            'Failed to remove queued target inbox item.',
        )
      }
    }

    // Step 2: Abort target bot ONLY if its currently active turn matches this exact wait task.
    const live = resolvedLive.get(input.targetBotId)
    if (!live || live.disposed) {
      targetTurnSkippedReason = inboxRemoved ? null : 'target_not_running'
    } else {
      const matchesActiveTurn =
        live.activeWaitTaskIds.has(input.waitTaskId) ||
        (input.targetTurnId !== null && live.activeLineage?.turnId === input.targetTurnId) ||
        live.pendingResponseObligation?.waitTaskId === input.waitTaskId
      if (!matchesActiveTurn) {
        targetTurnSkippedReason = live.transcript.busy ? 'target_running_unrelated_turn' : 'target_not_running'
      } else {
        try {
          if (live.pendingResponseObligation?.waitTaskId === input.waitTaskId) {
            live.pendingResponseObligation = null
          }
          live.taskCancelAbortPending = true
          // Deny only pending approvals on this target bot's aborted turn; DO NOT clear unrelated queued prompts!
          denyPendingForBot(input.targetBotId)
          if (
            live.handle.isStreaming ||
            (isCliSessionHandle(live.handle) && live.handle.manualControlActive)
          ) {
            await abortHandle(live.handle)
            targetTurnAborted = true
          } else if (live.transcript.busy) {
            const activeOrigin = live.activeOrigin
            const activeLineage = live.activeLineage
            clearActiveTurn(live)
            if (botsSettings.recordAiMetrics && activeLineage) {
              try {
                const finAt = now()
                tryEnsureDb()?.metrics.finishTurn({
                  turnId: activeLineage.turnId,
                  finishedAt: finAt,
                  status: 'aborted',
                  errorCategory: 'aborted',
                  errorMessage: null,
                })
                emitAppEvent('bots:metrics', {
                  botId: input.targetBotId,
                  traceId: activeLineage.traceId,
                  turnId: activeLineage.turnId,
                  at: finAt,
                })
              } catch {
                // Best-effort metric persistence.
              }
            }
            emit(live, { type: 'settled', aborted: true }, { settledOrigin: activeOrigin })
            targetTurnAborted = true
          } else {
            live.taskCancelAbortPending = false
            targetTurnSkippedReason = 'target_already_settled'
          }
        } catch (err) {
          errors.push(
            sanitizeBotTaskDisplayText(redact(err instanceof Error ? err.message : String(err)), 200) ||
              'Failed to abort matching target turn.',
          )
        }
      }
    }

    return {
      inboxRemoved,
      targetTurnAborted,
      targetTurnSkippedReason,
      ...(errors.length > 0 ? { error: errors.join('; ') } : {}),
    }
  }

  function reconcileWaitTasksOnStartup(): {
    reconciled: number
    completed: number
    failed: number
    keptQueued: number
    pruned: number
  } {
    const store = tryEnsureDb()
    if (!store) return { reconciled: 0, completed: 0, failed: 0, keptQueued: 0, pruned: 0 }
    const activeWaits = store.listAllActiveWaitTasks()
    const ts = now()
    let reconciled = 0
    let completed = 0
    let failed = 0
    let keptQueued = 0
    const affectedOwners = new Set<string>()

    for (const wt of activeWaits) {
      const targetBot = store.getBot(wt.targetBotId)
      if (!targetBot) {
        const res = store.failWaitTask(wt.id, {
          reason: 'Target bot was deleted.',
          outcome: 'target_deleted',
          finishedAt: ts,
        })
        if (res.transitioned) {
          reconciled++
          failed++
          affectedOwners.add(wt.ownerBotId)
        }
        continue
      }

      if (wt.targetInboxId && isInboxItemQueued(wt.targetInboxId)) {
        if (wt.status !== 'queued') {
          store.updateWaitTaskStatus(wt.id, { status: 'queued', updatedAt: ts })
          reconciled++
          affectedOwners.add(wt.ownerBotId)
        }
        keptQueued++
        continue
      }

      // Inbox item is no longer queued/claimed. Check if a live session is currently running it (rare on startup).
      const liveTarget = resolvedLive.get(wt.targetBotId)
      if (liveTarget && !liveTarget.disposed && liveTarget.activeWaitTaskIds.has(wt.id)) {
        continue
      }

      // For team waits, reconcile ONLY from exact persisted response evidence tied to `wt.targetTurnId`:
      // either a persisted `message.posted` reply (`replyToSeq === wt.teamSeq`, `sourceTurnId === wt.targetTurnId`)
      // or a persisted `respond_to_team_message` (or legacy `respond_to_channel_message`) tool result (`responded: true`) from that turn.
      // Never complete from `bot.turn.settled` alone or from an unrelated turn.
      if (wt.kind === 'team_wait' && wt.teamId && wt.teamSeq !== null && wt.targetTurnId) {
        const evidence = store.findTeamResponseEvidenceForTurn({
          targetBotId: wt.targetBotId,
          teamId: wt.teamId,
          teamSeq: wt.teamSeq,
          targetTurnId: wt.targetTurnId,
          targetMessageId: wt.targetMessageId,
        })
        if (evidence) {
          const res = store.completeWaitTask(wt.id, {
            outcome: evidence.outcome,
            ...(evidence.responseTeamSeq !== undefined
              ? { responseTeamSeq: evidence.responseTeamSeq }
              : {}),
            finishedAt: evidence.at || ts,
          })
          if (res.transitioned) {
            reconciled++
            completed++
            affectedOwners.add(wt.ownerBotId)
          }
          continue
        }
      }

      // Active turn was interrupted when the app closed without settling/replying.
      const res = store.failWaitTask(wt.id, {
        reason: 'Interrupted before completion (app restarted).',
        outcome: 'interrupted',
        finishedAt: ts,
      })
      if (res.transitioned) {
        reconciled++
        failed++
        affectedOwners.add(wt.ownerBotId)
      }
    }

    const pruned = store.pruneTerminalWaitTasks({ now: ts })
    for (const ownerId of affectedOwners) {
      notifyWaitTasksChanged(ownerId, 'startup_reconcile')
    }
    return { reconciled, completed, failed, keptQueued, pruned }
  }

  async function currentModels(): Promise<{
    models: AgentModelInfo[]
    defaultModel: AgentModelInfo | null
    cliHarnesses: BotCliHarnessInfo[]
  }> {
    const cachedHarnesses = cliBackendRegistry.listHarnessesCached?.() ?? null
    const models = await options.backend.listChatModels()
    const cliHarnesses = cachedHarnesses ?? (await cliBackendRegistry.listHarnesses())
    const preferred = aiSettings?.defaultModel ?? null
    const defaultModel =
      (preferred ? models.find((m) => m.provider === preferred.provider && m.id === preferred.id) : undefined) ??
      models[0] ??
      null
    return { models, defaultModel, cliHarnesses }
  }

  async function buildListInfo(): Promise<BotListInfo> {
    if (closed) throw new Error('Bots service has shut down.')
    const store = tryEnsureDb()
    const { models, defaultModel, cliHarnesses } = await currentModels()
    if (!store) {
      return {
        bots: [],
        groups: [],
        builtinGroupCollapsed: defaultBotBuiltinGroupCollapseState(),
        defaultModel,
        defaultReasoningEffort: defaultReasoningEffort(),
        models,
        cliHarnesses,
        degraded: degradedInfoOf(degradedState!),
      }
    }
    const records = store.listBots()
    const groups = store.listGroups()
    const builtinGroupCollapsed = store.getBuiltinGroupCollapsed()
    const queuedCounts = getDurableQueuedCountsByBot()
    const teamContext = {
      allRecords: records,
      teamMetaMap: store.getTeamSummaryMap(),
    }
    return {
      bots: sortBotSummariesForList(
        records.map((record) => summaryOfRecord(record, models, defaultModel, queuedCounts, teamContext, cliHarnesses)),
      ),
      groups,
      builtinGroupCollapsed,
      defaultModel,
      defaultReasoningEffort: defaultReasoningEffort(),
      models,
      cliHarnesses,
    }
  }

  function emitTeamEvent(event: BotTeamEvent): void {
    if (closed) return
    try {
      emitAppEvent('bots:team', {
        teamId: event.teamId,
        event,
        latestSeq: event.seq,
      })
    } catch (error) {
      log.debug('failed to emit bots:team event', { teamId: event.teamId, seq: event.seq, error })
    }
  }

  function broadcastList(): void {
    if (closed) return
    trackBackgroundTask(
      buildListInfo()
        .then((info) => {
          if (!closed) {
            emitAppEvent('bots:list', {
              bots: info.bots,
              groups: info.groups,
              builtinGroupCollapsed: info.builtinGroupCollapsed,
              models: info.models,
              defaultModel: info.defaultModel,
              defaultReasoningEffort: info.defaultReasoningEffort,
              ...(info.cliHarnesses !== undefined ? { cliHarnesses: info.cliHarnesses } : {}),
              ...(info.degraded !== undefined ? { degraded: info.degraded } : {}),
            })
          }
        })
        .catch((error: unknown) => {
          if (!closed) log.warn('failed to broadcast bots list', { error })
        }),
    )
  }

  function syncPiSessionFile(botId: string, homeDir: string, handle: AgentChatSessionHandle): void {
    if (closed || !handle.sessionFile || !existsSync(handle.sessionFile)) return
    const rel = toPosixRelative(homeDir, handle.sessionFile)
    if (!rel) return
    const store = ensureDb()
    const record = store.getBot(botId)
    if (!record || record.piSessionFile === rel) return
    store.updateBot(botId, { piSessionFile: rel, updatedAt: now() })
  }

  function clearIdleTimer(botId: string): void {
    const existing = idleTimers.get(botId)
    if (existing !== undefined) {
      clearTimeout(existing)
      idleTimers.delete(botId)
    }
  }

  function clearIdleDisposeTimer(botId: string): void {
    const existing = idleDisposeTimers.get(botId)
    if (existing !== undefined) {
      clearTimeout(existing)
      idleDisposeTimers.delete(botId)
    }
  }

  function clearAllIdleTimers(botId: string): void {
    clearIdleTimer(botId)
    clearIdleDisposeTimer(botId)
  }

  function isIdleCompactionAttemptedForAnchor(botId: string, anchorAt: number | null): boolean {
    if (anchorAt === null || !Number.isFinite(anchorAt)) return false
    return compactionAttemptedAnchorByBot.get(botId) === anchorAt
  }

  function markIdleCompactionAttempted(botId: string, anchorAt: number | null): void {
    if (anchorAt === null || !Number.isFinite(anchorAt)) return
    compactionAttemptedAnchorByBot.set(botId, anchorAt)
  }

  function recordIdleCompactionAnchor(session: LiveBotSession, anchorAt: number): void {
    const normalized = Math.floor(anchorAt)
    session.idleCompactionAnchorAt = normalized
    compactionAttemptedAnchorByBot.delete(session.botId)
    tryEnsureDb()?.setIdleCompactionAnchor(session.botId, normalized)
  }

  function clearLoadedSkillsAfterCompaction(session: LiveBotSession): void {
    session.pendingSkillNotices = []
    pendingCacheMarkersByBot.set(session.botId, {
      ...pendingCacheMarkersByBot.get(session.botId),
      afterCompaction: true,
    })
    try {
      tryEnsureDb()?.clearLoadedSkillsForBot(session.botId)
    } catch (error) {
      log.warn('failed to clear bot_loaded_skills after compaction', { botId: session.botId, error })
    }
  }

  function suppressPendingSkillNotice(
    botId: string,
    source: SkillSourceKind,
    skillRef: string,
    fallbackSession?: LiveBotSession | null,
  ): void {
    const target = resolvedLive.get(botId) ?? (fallbackSession?.botId === botId ? fallbackSession : null)
    if (target && !target.disposed && target.pendingSkillNotices.length > 0) {
      target.pendingSkillNotices = target.pendingSkillNotices.filter(
        (notice) => !(notice.source === source && notice.skillRef === skillRef),
      )
    }
  }

  function commitPendingSkillNotices(botId: string, notices: readonly PendingStaleSkillNotice[]): void {
    if (notices.length === 0) return
    const store = tryEnsureDb()
    if (!store) return
    for (const notice of notices) {
      try {
        if (notice.kind === 'updated' && notice.currentHash) {
          store.markLoadedSkillNotified(botId, notice.source, notice.skillRef, notice.currentHash, notice.loadedHash)
        } else if (notice.kind === 'unavailable') {
          store.deleteLoadedSkill(botId, notice.source, notice.skillRef, notice.loadedHash)
        }
      } catch (error) {
        log.warn('failed to commit stale-skill notice acknowledgment', {
          botId,
          source: notice.source,
          skillRef: notice.skillRef,
          error,
        })
      }
    }
  }

  function compactionOutcomeFailedOrCancelled(session: LiveBotSession): boolean {
    return session.compactionTerminalOutcome === 'failed' || session.compactionTerminalOutcome === 'cancelled'
  }

  function stableItemKey(item: AgentTranscriptItem): string | null {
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

  function parseNumericId(raw: string | undefined): number | undefined {
    if (!raw || !/^\d+$/.test(raw)) return undefined
    const num = Number(raw)
    return Number.isSafeInteger(num) && num > 0 ? num : undefined
  }

  function getItemRowId(session: LiveBotSession, item: AgentTranscriptItem): number | undefined {
    const key = stableItemKey(item)
    if (key) {
      const mapped = session.rowIdByKey.get(key)
      if (mapped !== undefined) return mapped
    }
    if (
      item.kind === 'user' ||
      item.kind === 'assistant' ||
      item.kind === 'notice' ||
      item.kind === 'notification' ||
      item.kind === 'outgoing_bot_message' ||
      item.kind === 'outgoing_cli_agent_message'
    ) {
      const numeric = parseNumericId(item.id)
      if (numeric !== undefined) return numeric
    }
    return session.rowIdByItem.get(item)
  }

  function setItemRowId(session: LiveBotSession, item: AgentTranscriptItem, rowId: number): void {
    const key = stableItemKey(item)
    if (key) session.rowIdByKey.set(key, rowId)
    session.rowIdByItem.set(item, rowId)
  }

  function latestPersistedRowIdInSession(session: LiveBotSession): number | null {
    const items = session.transcript.items
    for (let i = items.length - 1; i >= 0; i--) {
      const rowId = getItemRowId(session, items[i])
      if (rowId !== undefined) return rowId
    }
    return null
  }

  function isProtectedLiveItem(session: LiveBotSession, item: AgentTranscriptItem): boolean {
    if (item.kind === 'assistant' && item.streaming) return true
    if (item.kind === 'tool' && (item.status === 'running' || item.approval?.answer === 'pending')) return true
    if (item.kind === 'approval' && item.answer === 'pending') return true
    if (item.kind === 'notice' && isTransientNotice(item)) return session.compacting
    if (getItemRowId(session, item) === undefined) return true
    return false
  }

  /**
   * Trim settled historical items from the front of `session.transcript.items` so live in-memory
   * transcript state stays strictly bounded to `liveTranscriptWindowLimit`, while leaving `bots.sqlite`
   * untouched and never dropping active-turn, streaming, pending-approval, or unpersisted items.
   */
  function trimLiveTranscriptWindow(
    session: LiveBotSession,
    opts?: { allowDuringTurn?: boolean },
  ): number {
    const items = session.transcript.items
    if (items.length <= liveTranscriptWindowLimit) return 0
    const turnActive = session.transcript.busy || session.compacting
    if (turnActive && !opts?.allowDuringTurn) return 0

    let firstProtectedIdx = items.length
    if (turnActive) {
      if (session.activeTurnUserMessageId) {
        const idx = items.findIndex(
          (item) => item.kind === 'user' && item.id === session.activeTurnUserMessageId,
        )
        if (idx >= 0) firstProtectedIdx = Math.min(firstProtectedIdx, idx)
      }
      if (session.activeTurnStartRowId !== null) {
        for (let i = 0; i < firstProtectedIdx; i++) {
          const rowId = getItemRowId(session, items[i])
          if (rowId === undefined || rowId >= session.activeTurnStartRowId) {
            firstProtectedIdx = i
            break
          }
        }
      }
    }

    for (let i = 0; i < firstProtectedIdx; i++) {
      if (isProtectedLiveItem(session, items[i])) {
        firstProtectedIdx = i
        break
      }
    }

    const desiredDrop = items.length - liveTranscriptWindowLimit
    const dropCount = Math.min(desiredDrop, firstProtectedIdx)
    if (dropCount <= 0) return 0

    for (let i = 0; i < dropCount; i++) {
      const key = stableItemKey(items[i])
      if (key) session.rowIdByKey.delete(key)
    }
    session.transcript = {
      ...session.transcript,
      items: items.slice(dropCount),
    }
    return dropCount
  }

  function hasPendingApprovalEntryForBot(botId: string): boolean {
    for (const pending of approvals.values()) {
      if (pending.botId === botId) return true
    }
    return false
  }

  function canDisposeIdleLiveSession(session: LiveBotSession): boolean {
    if (closed || session.disposed) return false
    if (
      session.transcript.busy ||
      session.handle.isStreaming ||
      session.compacting ||
      session.handle.isCompacting ||
      session.hasPendingCompactionStart
    ) {
      return false
    }
    if (hasPendingApproval(session.transcript) || hasPendingApprovalEntryForBot(session.botId)) {
      return false
    }
    if (
      session.pendingSteers.length > 0 ||
      session.stagedAttachments.length > 0 ||
      session.pendingImageDescriptions.length > 0 ||
      session.pendingBuiltinAudit.size > 0
    ) {
      return false
    }
    if (dispatchingBots.has(session.botId)) return false
    if (
      isCliSessionHandle(session.handle) &&
      (!session.handle.canResumeOnIdle || session.handle.terminalAttached || session.handle.manualControlActive)
    ) {
      return false
    }
    if (getDurableQueuedCount(session.botId) > 0) return false
    if (options.hasPendingWork?.(session.botId)) return false
    const store = tryEnsureDb()
    if (store?.hasActiveRoutineRunForBot(session.botId)) return false
    return true
  }

  function needsProactiveCompactionBeforeDispose(
    record: BotRecord | null,
    session: LiveBotSession,
  ): boolean {
    if (!botsSettings.proactiveIdleCompact || botsSettings.resumeCompactIdleMs <= 0) return false
    if (!session.handle.compact || !session.handle.model) return false
    if (isCliSessionHandle(session.handle) && session.handle.manualControlActive) return false
    const anchorAt = session.idleCompactionAnchorAt ?? record?.idleCompactionAnchorAt ?? null
    if (anchorAt === null) return false
    if (isIdleCompactionAttemptedForAnchor(session.botId, anchorAt)) {
      return false
    }
    const stats = session.handle.getContextStats?.()
    const decision = evaluateResumeCompaction({
      now: Math.max(now(), anchorAt + botsSettings.resumeCompactIdleMs),
      lastActivityAt: anchorAt,
      idleThresholdMs: botsSettings.resumeCompactIdleMs,
      estimatedTokens: stats?.estimatedTokens ?? 0,
      estimatedTokensUnknown: stats?.estimatedTokensUnknown,
      minTokens: botsSettings.resumeCompactMinTokens,
      alreadyCompacted: stats?.alreadyCompacted ?? false,
      hasHistory: stats?.hasHistory ?? false,
    })
    return decision.shouldCompact
  }

  /**
   * Safely dispose an idle live session handle and in-memory transcript while keeping
   * SQLite, `chat-history.jsonl`, durable inbox, and background jobs intact.
   * Synchronous and race-free: re-validates eligibility after flushing coalesced deltas.
   */
  function disposeIdleLiveSession(botId: string): boolean {
    const session = resolvedLive.get(botId)
    if (!session || !canDisposeIdleLiveSession(session)) return false
    botEventCoalescer.flush(botId)
    if (!canDisposeIdleLiveSession(session)) return false
    clearAllIdleTimers(botId)
    liveSessions.delete(botId)
    resolvedLive.delete(botId)
    session.runToken++
    session.disposed = true
    session.unsubscribe()
    session.handle.dispose()
    return true
  }

  function armIdleDisposeTimer(botId: string, session: LiveBotSession): void {
    clearIdleDisposeTimer(botId)
    if (closed || session.disposed || idleSessionDisposeMs <= 0) return
    if (!canDisposeIdleLiveSession(session)) return
    const record = tryEnsureDb()?.getBot(botId) ?? null
    if (needsProactiveCompactionBeforeDispose(record, session)) return

    const anchor = session.idleSinceAt ?? session.lastAccessedAt ?? session.lastActivityAt ?? now()
    const remainingMs = Math.max(0, anchor + idleSessionDisposeMs - now())
    const delayMs = Math.min(remainingMs, MAX_TIMER_DELAY_MS)
    const timer = setTimeout(() => {
      idleDisposeTimers.delete(botId)
      if (closed || session.disposed) return
      const live = resolvedLive.get(botId)
      if (!live || live !== session || live.disposed) return
      if (!canDisposeIdleLiveSession(live)) return
      const currentRecord = tryEnsureDb()?.getBot(botId) ?? null
      if (needsProactiveCompactionBeforeDispose(currentRecord, live)) return
      const latestAnchor = live.idleSinceAt ?? live.lastAccessedAt ?? live.lastActivityAt ?? now()
      const stillRemaining = latestAnchor + idleSessionDisposeMs - now()
      if (stillRemaining > 5) {
        armIdleDisposeTimer(botId, live)
        return
      }
      disposeIdleLiveSession(botId)
    }, delayMs)
    timer.unref?.()
    idleDisposeTimers.set(botId, timer)
  }

  function finishBotDispatch(botId: string): void {
    dispatchingBots.delete(botId)
    const live = resolvedLive.get(botId)
    if (live && !live.disposed && canDisposeIdleLiveSession(live)) {
      if (live.idleSinceAt === null) live.idleSinceAt = now()
      armIdleDisposeTimer(botId, live)
      evictLruIdleLiveSessions()
    }
  }

  function evictLruIdleLiveSessions(options?: { excludeBotId?: string; targetCount?: number }): number {
    if (closed || maxLiveSessions <= 0) return 0
    const target = options?.targetCount ?? maxLiveSessions
    if (liveSessions.size <= target) return 0

    const candidates = [...resolvedLive.values()]
      .filter((s) => s.botId !== options?.excludeBotId && canDisposeIdleLiveSession(s))
      .sort((a, b) => a.lastAccessedAt - b.lastAccessedAt || (a.idleSinceAt ?? 0) - (b.idleSinceAt ?? 0))

    let evicted = 0
    for (const candidate of candidates) {
      if (liveSessions.size <= target) break
      if (disposeIdleLiveSession(candidate.botId)) {
        evicted++
      }
    }
    return evicted
  }

  function broadcastAttachments(botId: string): void {
    if (closed || !db) return
    try {
      const attachments = db.listAttachments(botId).map(toAttachmentSummary)
      const totalSizeBytes = attachments.reduce((sum, item) => sum + item.sizeBytes, 0)
      emitAppEvent('bots:attachments', { botId, attachments, totalSizeBytes })
    } catch (error) {
      log.warn('failed to broadcast bot attachments', { botId, error })
    }
  }

  function broadcastKnowledge(botId: string): void {
    if (closed || !db) return
    try {
      const items = db.listKnowledge(botId)
      const memoryTags = db.listMemoryTags(botId)
      emitAppEvent('bots:knowledge', { botId, items, memoryTags })
      options.eventBus?.publish('rule.changed', { botId, items })
    } catch (error) {
      log.warn('failed to broadcast bot knowledge', { botId, error })
    }
  }

  function broadcastSkillLibrary(event: AppEvents['bots:skill-library']): void {
    if (closed) return
    try {
      emitAppEvent('bots:skill-library', event)
    } catch (error) {
      log.warn('failed to broadcast skill library event', { reason: event.reason, error })
    }
  }

  function broadcastPins(botId: string): void {
    if (closed || !db) return
    try {
      const pins = db.listPinnedMessages(botId)
      emitAppEvent('bots:pins', { botId, pins })
    } catch (error) {
      log.warn('failed to broadcast bot message pins', { botId, error })
    }
  }

  function findActiveInboxAttachmentRefs(
    botId: string,
    excludeInboxId?: string,
  ): Map<string, QueueMessage<BotInboxItem>[]> {
    const refs = new Map<string, QueueMessage<BotInboxItem>[]>()
    let messages: QueueMessage<BotInboxItem>[]
    try {
      messages = inboxQueues.peek<BotInboxItem>(BOT_INBOX_QUEUE_NAME, {
        state: ['queued', 'claimed'],
        partitionKey: botInboxPartitionKey(botId),
        limit: 500,
      })
    } catch {
      return refs
    }
    for (const msg of messages) {
      if (excludeInboxId && msg.id === excludeInboxId) continue
      if (!isBotInboxItem(msg.payload) || !msg.payload.attachments?.length) continue
      for (const att of msg.payload.attachments) {
        if (att.mode !== 'stored') continue
        let list = refs.get(att.attachmentId)
        if (!list) {
          list = []
          refs.set(att.attachmentId, list)
        }
        list.push(msg)
      }
    }
    return refs
  }

  function cleanupUnlinkedAttachments(
    botId: string,
    attachmentIds: readonly string[] | undefined,
    excludeInboxId?: string,
  ): Promise<void> {
    if (!attachmentIds?.length) return Promise.resolve()
    const store = tryEnsureDb()
    if (!store) return Promise.resolve()
    const inboxRefs = findActiveInboxAttachmentRefs(botId, excludeInboxId)
    const pendingDeletes: Array<Promise<void>> = []
    let deletedAny = false
    for (const attachmentId of attachmentIds) {
      const remainingRefs = inboxRefs.get(attachmentId)
      if (remainingRefs && remainingRefs.length > 0) {
        // Still referenced by another queued/claimed inbox item for this bot.
        // Transfer `newlyCreated` ownership to a remaining queued item if none already owns it,
        // so removing that item later also cleans up the unlinked attachment.
        const anyOwns = remainingRefs.some((msg) =>
          msg.payload.attachments?.some(
            (a) => a.mode === 'stored' && a.attachmentId === attachmentId && a.newlyCreated,
          ),
        )
        if (!anyOwns) {
          const queuedOwner = remainingRefs.find((msg) => msg.state === 'queued')
          if (queuedOwner) {
            try {
              inboxQueues.updateQueuedMessage<BotInboxItem>(BOT_INBOX_QUEUE_NAME, queuedOwner.id, (current) => {
                if (!isBotInboxItem(current.payload) || !current.payload.attachments?.length) return null
                return {
                  payload: {
                    ...current.payload,
                    attachments: current.payload.attachments.map((a) =>
                      a.mode === 'stored' && a.attachmentId === attachmentId ? { ...a, newlyCreated: true } : a,
                    ),
                  },
                }
              })
            } catch {
              // Best-effort ownership transfer.
            }
          }
        }
        continue
      }
      abortExtraction(attachmentId)
      const existing = store.getAttachment(botId, attachmentId)
      if (
        existing &&
        existing.messageId === null &&
        (existing.knowledgeId ?? null) === null &&
        store.countAttachmentMessageRefs(botId, attachmentId) === 0
      ) {
        deletedAny = true
        const deleteTask = hardDeleteBotAttachment(store, botId, attachmentId)
          .then(() => {
            broadcastAttachments(botId)
          })
          .catch(() => undefined)
        trackBackgroundTask(deleteTask, botId)
        pendingDeletes.push(deleteTask)
      }
    }
    if (deletedAny) broadcastAttachments(botId)
    return pendingDeletes.length > 0 ? Promise.all(pendingDeletes).then(() => undefined) : Promise.resolve()
  }

  function rollbackStagedAttachments(session: LiveBotSession): void {
    if (session.stagedAttachments.length === 0) return
    const staged = session.stagedAttachments.splice(0)
    const newlyCreatedIds = staged
      .filter((entry) => entry.newlyCreated && entry.attachmentId)
      .map((entry) => entry.attachmentId!)
    if (newlyCreatedIds.length > 0) {
      cleanupUnlinkedAttachments(session.botId, newlyCreatedIds)
    }
  }

  function commitStagedAttachments(
    session: LiveBotSession,
    settledImageIds: string[],
    at: number,
    turnStartRowId: number | null,
  ): void {
    if (session.stagedAttachments.length === 0) return
    const staged = session.stagedAttachments.splice(0)
    if (closed || session.disposed || !db) return

    const items = session.transcript.items
    const candidateLast = items.length > 0 ? items[items.length - 1] : undefined
    const candidateRowId = candidateLast ? getItemRowId(session, candidateLast) : undefined
    const belongsToActiveTurn =
      candidateLast !== undefined &&
      (turnStartRowId === null || candidateRowId === undefined || candidateRowId > turnStartRowId)
    // If the turn ended in an error with no text reply, treat as failure and roll back newly created records.
    const lastTurnItem = belongsToActiveTurn ? candidateLast : undefined
    if (lastTurnItem?.kind === 'assistant' && Boolean(lastTurnItem.error) && !lastTurnItem.text.trim()) {
      const newlyCreatedIds = staged
        .filter((entry) => entry.newlyCreated && entry.attachmentId)
        .map((entry) => entry.attachmentId!)
      if (newlyCreatedIds.length > 0) {
        cleanupUnlinkedAttachments(session.botId, newlyCreatedIds)
      }
      return
    }

    const shownAttachments = staged.map((entry) => entry.info)
    const storedIds = [...new Set(staged.map((entry) => entry.attachmentId).filter((id): id is string => Boolean(id)))]
    const store = ensureDb()

    let finalMessageRowId: number | null = null
    if (lastTurnItem?.kind === 'assistant' && !lastTurnItem.error) {
      const idx = items.length - 1
      const mergedAttachments = [...(lastTurnItem.attachments ?? []), ...shownAttachments]
      const updatedItem: AgentTranscriptItem = { ...lastTurnItem, attachments: mergedAttachments }
      const nextItems = items.slice()
      nextItems[idx] = updatedItem
      session.transcript = {
        ...session.transcript,
        items: nextItems,
      }
      const rowId = persistItemAt(session, idx, updatedItem.at ?? at)
      if (rowId !== null) {
        finalMessageRowId = rowId
        const messageId = String(rowId)
        if (!updatedItem.id) {
          const withId: AgentTranscriptItem = { ...updatedItem, id: messageId, at: updatedItem.at ?? at }
          const stampedItems = session.transcript.items.slice()
          stampedItems[idx] = withId
          session.transcript = {
            ...session.transcript,
            items: stampedItems,
          }
          setItemRowId(session, withId, rowId)
          store.updateMessage(rowId, withId, updatedItem.at ?? at)
        }
        emitAppEvent('bots:event', {
          botId: session.botId,
          event: {
            type: 'message_end',
            messageId,
            timestamp: updatedItem.at ?? at,
            attachments: mergedAttachments,
            at,
          },
        })
      }
    } else {
      // Attachment-only final assistant reply (empty text + staged attachments).
      const messageId = emit(session, {
        type: 'message_end',
        attachments: shownAttachments,
        at,
      })
      if (messageId) {
        const numericId = Number(messageId)
        if (Number.isFinite(numericId) && numericId > 0) {
          finalMessageRowId = numericId
        }
      }
    }

    if (finalMessageRowId !== null && storedIds.length > 0) {
      store.linkAttachmentsToMessage(session.botId, storedIds, finalMessageRowId, at)
    }

    for (const entry of staged) {
      if (!entry.newlyCreated || !entry.record) continue
      options.eventBus?.publish('attachment.added', {
        botId: session.botId,
        attachment: toAttachmentSummary(entry.record),
      })
      if (entry.record.kind === 'image') {
        settledImageIds.push(entry.record.id)
      } else if (entry.record.kind === 'document' || entry.record.kind === 'text' || entry.record.kind === 'file') {
        runBackgroundExtraction(session.botId, entry.record)
      }
    }

    if (storedIds.length > 0) {
      broadcastAttachments(session.botId)
    }
  }

  function runBackgroundExtraction(botId: string, record: BotAttachmentRecord): void {
    if (closed || deletingBots.has(botId) || record.kind === 'video' || record.kind === 'audio' || record.kind === 'image') return
    abortExtraction(record.id)
    const controller = new AbortController()
    activeExtractions.set(record.id, controller)
    if (db) {
      try {
        db.updateAttachmentExtraction(botId, record.id, {
          extractionStatus: 'extracting',
          extractionError: null,
        })
        broadcastAttachments(botId)
      } catch {
        activeExtractions.delete(record.id)
        return
      }
    }
    trackBackgroundTask(
      extractAttachmentContent(record, {
        binaryPath: options.extractorBinary,
        timeoutMs: options.extractorTimeoutMs,
        signal: controller.signal,
      })
        .then((result) => {
          if (activeExtractions.get(record.id) === controller) activeExtractions.delete(record.id)
          if (closed || deletingBots.has(botId) || controller.signal.aborted || !db) return
          if (!db.getAttachment(botId, record.id)) return
          db.updateAttachmentExtraction(botId, record.id, {
            extractionStatus: result.status,
            extractionError: result.error ?? null,
            ...(result.text !== undefined ? { extractedText: result.text } : {}),
          })
          broadcastAttachments(botId)
        })
        .catch((error: unknown) => {
          if (activeExtractions.get(record.id) === controller) activeExtractions.delete(record.id)
          if (closed || deletingBots.has(botId) || controller.signal.aborted || !db) return
          if (!db.getAttachment(botId, record.id)) return
          try {
            db.updateAttachmentExtraction(botId, record.id, {
              extractionStatus: 'failed',
              extractionError: error instanceof Error ? error.message : String(error),
            })
            broadcastAttachments(botId)
          } catch {
            // Ignore teardown errors.
          }
        }),
      botId,
    )
  }

  function runBackgroundImageDescriptions(
    botId: string,
    attachmentIds: readonly string[],
    preferredModel: AgentModelInfo | null,
    prepareImageForModel?: (filePath: string) => Promise<{ data: string; mimeType: string } | null>,
    turnLineage?: BotTurnLineage | null,
  ): void {
    if (closed || attachmentIds.length === 0) return
    // Synthetic CLI models (`cli:<harness>`) are not executable via the Pi SDK completion backend;
    // pass `null` so `describeImageAttachment` falls back to a configured Pi vision model or `'skipped'`.
    const effectivePreferredModel = preferredModel?.provider.startsWith('cli:') ? null : preferredModel
    const uniqueIds = [...new Set(attachmentIds)]
    for (const attachmentId of uniqueIds) {
      if (closed || !db) return
      const record = db.getAttachment(botId, attachmentId)
      if (!record || record.kind !== 'image') continue
      db.updateAttachmentExtraction(botId, attachmentId, {
        extractionStatus: 'extracting',
        extractionError: null,
      })
      broadcastAttachments(botId)
      void describeImageAttachment(record, {
        backend: options.backend,
        preferredModel: effectivePreferredModel,
        prepareImageForModel,
        traceSink: createBotTraceSink(
          botId,
          () => resolvedLive.get(botId)?.botName ?? db?.getBot(botId)?.name ?? botId,
          botId,
          undefined,
          () => turnLineage ?? null,
        ),
      })
        .then((result) => {
          if (closed || !db) return
          if (!db.getAttachment(botId, attachmentId)) return
          db.updateAttachmentExtraction(botId, attachmentId, {
            extractionStatus: result.status,
            extractionError: result.error ?? null,
            ...(result.description !== undefined ? { imageDescription: result.description } : {}),
          })
          broadcastAttachments(botId)
        })
        .catch((error: unknown) => {
          if (closed || !db) return
          if (!db.getAttachment(botId, attachmentId)) return
          try {
            db.updateAttachmentExtraction(botId, attachmentId, {
              extractionStatus: 'failed',
              extractionError: error instanceof Error ? error.message : String(error),
            })
            broadcastAttachments(botId)
          } catch {
            // Ignore teardown errors.
          }
        })
    }
  }

  function clearQueuedPrompts(
    botId: string,
    opts?: { manualAbort?: boolean; session?: LiveBotSession | null; purgeAllStates?: boolean },
  ): void {
    const session = opts?.session ?? resolvedLive.get(botId) ?? null
    const activeSteers = session ? session.pendingSteers.splice(0) : []
    for (const steer of activeSteers) {
      stopSteerHeartbeat(steer)
    }
    session?.handle.clearQueue?.()
    blockedBots.delete(botId)

    let purged: QueueMessage<BotInboxItem>[] = []
    try {
      purged = inboxQueues.purgePartition<BotInboxItem>(
        BOT_INBOX_QUEUE_NAME,
        botInboxPartitionKey(botId),
        opts?.purgeAllStates ? undefined : ['queued', 'claimed'],
      )
    } catch {
      purged = []
    }

    const handledIds = new Set<string>()
    for (const msg of purged) {
      if (msg.state !== 'queued' && msg.state !== 'claimed') continue
      handledIds.add(msg.id)
      emitQueuedEventForBot(botId, { type: 'queued_removed', id: msg.id })
      if (!isBotInboxItem(msg.payload)) continue
      const item = msg.payload
      cleanupUnlinkedAttachments(botId, newlyCreatedAttachmentIdsOfItem(item))
      if (item.kind === 'routine' && item.routine?.runId) {
        options.getRoutineService?.()?.onRoutineTurnSettled(item.routine.runId, {
          aborted: true,
          manualAbort: Boolean(opts?.manualAbort),
          turnError: null,
        })
      }
      if (item.waitTaskId) {
        const res = tryEnsureDb()?.failWaitTask(item.waitTaskId, {
          reason: opts?.manualAbort
            ? 'Target bot queue was stopped before running.'
            : 'Queued prompt was removed before running.',
          outcome: 'inbox_removed',
          finishedAt: now(),
        })
        if (res?.transitioned && res.record) {
          notifyWaitTasksChanged(res.record.ownerBotId, 'wait_inbox_removed')
        }
      }
    }

    // Fallback cleanup for any in-memory steer handles whose durable row was already removed.
    for (const steer of activeSteers) {
      if (handledIds.has(steer.inboxId)) continue
      emitQueuedEventForBot(botId, { type: 'queued_removed', id: steer.inboxId })
      cleanupUnlinkedAttachments(botId, steer.newlyCreatedAttachmentIds ?? steer.attachmentIds)
      if (steer.item.kind === 'routine' && steer.item.routine?.runId) {
        options.getRoutineService?.()?.onRoutineTurnSettled(steer.item.routine.runId, {
          aborted: true,
          manualAbort: Boolean(opts?.manualAbort),
          turnError: null,
        })
      }
      if (steer.item.waitTaskId) {
        const res = tryEnsureDb()?.failWaitTask(steer.item.waitTaskId, {
          reason: opts?.manualAbort
            ? 'Target bot queue was stopped before running.'
            : 'Queued prompt was removed before running.',
          outcome: 'inbox_removed',
          finishedAt: now(),
        })
        if (res?.transitioned && res.record) {
          notifyWaitTasksChanged(res.record.ownerBotId, 'wait_inbox_removed')
        }
      }
    }

    if (purged.length > 0 || activeSteers.length > 0) {
      broadcastList()
    }
  }

  function activePromptContextFor(
    origin?: MessageOrigin,
    chain?: MessageChainMeta,
    messageId?: string,
  ): {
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
  } {
    if (origin?.kind === 'bot') {
      return {
        activeBotOrigin: {
          botId: origin.botId,
          botName: origin.botName,
          hops: chain?.hops ?? 1,
          maxHops: communicationGuard.maxHops,
          ...(messageId ? { messageId } : {}),
          ...(origin.teamId ? { teamId: origin.teamId } : {}),
          ...(origin.teamSeq !== undefined ? { teamSeq: origin.teamSeq } : {}),
          ...(origin.teamId && origin.replyToSeq !== undefined ? { replyToSeq: origin.replyToSeq } : {}),
          ...(!origin.teamId && origin.directKind ? { directKind: origin.directKind } : {}),
          ...(!origin.teamId && origin.replyTo ? { replyTo: origin.replyTo } : {}),
        },
      }
    }
    if (origin?.kind === 'system') {
      return {
        activeSystemOrigin: {
          source: origin.source,
          label: origin.label,
          ...(chain ? { hops: chain.hops, maxHops: communicationGuard.maxHops } : {}),
          ...(origin.teamId ? { teamId: origin.teamId } : {}),
          ...(origin.teamSeq !== undefined ? { teamSeq: origin.teamSeq } : {}),
        },
      }
    }
    return {}
  }

  function statusSnapshotOfRecord(
    record: BotRecord,
    depth: number,
    metadata: {
      botKind: BotKind
      parentBotName: string | null
      relationship?: BotProfileRelationship
      section: string
      sectionId: string | null
      about: string
      aboutTruncated: boolean
      handles?: BotHandleMetadata
      slug?: string | null
      mention?: string | null
      teamNameWarning?: string | null
    },
  ): SubBotStatusSnapshot {
    const live = resolvedLive.get(record.id)
    const activeLive = live && !live.disposed ? live : null
    const busy = activeLive ? (activeLive.transcript.busy || activeLive.compacting) : false
    return {
      id: record.id,
      name: record.name,
      ...(metadata.slug !== undefined ? { slug: metadata.slug } : {}),
      ...(metadata.mention !== undefined ? { mention: metadata.mention } : {}),
      ...(metadata.handles
        ? {
            handle: metadata.handles.handle,
            nameHandle: metadata.handles.nameHandle,
            handles: metadata.handles.handles,
            nameHandleShadowed: metadata.handles.nameHandleShadowed,
            nameHandleAmbiguous: metadata.handles.nameHandleAmbiguous,
          }
        : {}),
      ...(metadata.teamNameWarning ? { teamNameWarning: metadata.teamNameWarning } : {}),
      botKind: metadata.botKind,
      parentBotId: record.parentBotId,
      parentBotName: metadata.parentBotName,
      ...(metadata.relationship ? { relationship: metadata.relationship } : {}),
      depth,
      section: metadata.section,
      sectionId: metadata.sectionId,
      about: metadata.about,
      aboutTruncated: metadata.aboutTruncated,
      backend: record.backend,
      cliHarnessId: record.cliHarnessId,
      cliModel: record.cliModel,
      cliReasoningEffort: record.cliReasoningEffort,
      state: busy ? 'running' : 'idle',
      disabled: record.disabled,
      busy,
      compacting: activeLive ? activeLive.compacting : false,
      waitingApproval: activeLive ? hasPendingApproval(activeLive.transcript) : false,
      lastMessage: record.lastMessage,
      lastMessageAt: record.lastMessageAt,
      unread: record.unread,
      queuedCount: getDurableQueuedCount(record.id),
      model: activeLive?.handle.model
        ? { provider: activeLive.handle.model.provider, id: activeLive.handle.model.id }
        : record.model,
    }
  }

  function clearActiveTurn(session: LiveBotSession): void {
    session.activeOrigin = undefined
    session.activeChain = undefined
    session.activeLineage = undefined
    session.pendingResponseObligation = null
    session.activeTurnWokeOwner = false
    session.pendingTeamResponseMeta = null
    session.activeWaitTaskIds.clear()
    session.taskCancelAbortPending = false
    session.activeTurnPromptText = ''
    session.activeTurnReplyText = ''
    session.activeTurnError = null
    session.manualAbortPending = false
    session.lastChatExchangeId = null
    session.pendingAssistantReservedId = null
    session.pendingToolMetrics.clear()
    session.pendingSkillNotices = []
    session.activeTurnModelDelivered = false
  }

  function applyPendingShellTool(session: LiveBotSession): void {
    if (session.disposed || !session.pendingShellTool) return
    const next = session.pendingShellTool
    session.pendingShellTool = null
    session.registry.setActiveShellTool(next)
    session.handle.syncShellTool?.(next)
  }

  async function reloadLiveBotMcp(session: LiveBotSession): Promise<void> {
    if (closed || session.disposed || !options.mcp) return
    if (session.transcript.busy || session.compacting || session.handle.isStreaming) {
      session.pendingMcpReload = true
      return
    }
    session.pendingMcpReload = false
    const store = tryEnsureDb()
    const record = store?.getBot(session.botId)
    if (!record || closed || session.disposed) return
    const resolved = await options.mcp.resolveBotMcpConfig(record.mcpServers)
    if (closed || session.disposed) return
    if (session.transcript.busy || session.compacting || session.handle.isStreaming) {
      session.pendingMcpReload = true
      return
    }
    session.assignedEnabledMcpServers = new Set(resolved.assignedEnabledNames)
    try {
      await session.handle.reloadExtensions?.({
        servers: resolved.servers,
        errors: resolved.errors,
      })
    } catch (error) {
      log.warn('failed to reload MCP extensions for live bot session', { botId: session.botId, error })
    }
  }

  function applyPendingMcpReload(session: LiveBotSession): void {
    if (closed || session.disposed || deletingBots.has(session.botId)) return
    if (!session.pendingMcpReload) return
    trackBackgroundTask(reloadLiveBotMcp(session), session.botId)
  }

  function applyPendingAdminToolsReload(session: LiveBotSession): boolean {
    if (closed || session.disposed || deletingBots.has(session.botId)) return false
    if (!session.pendingAdminToolsReload || isCliSessionHandle(session.handle)) return false
    if (session.transcript.busy || session.compacting || session.handle.isStreaming) return false
    session.pendingAdminToolsReload = false
    return disposeIdlePiSessionForToolRefresh(session)
  }

  function disposeIdlePiSessionForToolRefresh(session: LiveBotSession): boolean {
    if (closed || session.disposed || isCliSessionHandle(session.handle)) return false
    if (session.transcript.busy || session.compacting || session.handle.isStreaming) {
      session.pendingAdminToolsReload = true
      return false
    }
    const botId = session.botId
    botEventCoalescer.flush(botId)
    if (session.disposed || session.transcript.busy || session.compacting || session.handle.isStreaming) {
      session.pendingAdminToolsReload = true
      return false
    }
    clearAllIdleTimers(botId)
    if (liveSessions.get(botId)) liveSessions.delete(botId)
    if (resolvedLive.get(botId) === session) resolvedLive.delete(botId)
    session.runToken++
    session.disposed = true
    session.unsubscribe()
    session.handle.dispose()
    return true
  }

  async function syncLiveBotModelAndReasoning(session: LiveBotSession): Promise<void> {
    if (closed || session.disposed || isCliSessionHandle(session.handle)) return
    if (session.transcript.busy || session.compacting || session.handle.isStreaming) return
    const needModel = session.pendingModelSync
    const needReasoning = session.pendingReasoningSync
    if (!needModel && !needReasoning) return
    session.pendingModelSync = false
    session.pendingReasoningSync = false
    const record = tryEnsureDb()?.getBot(session.botId)
    if (!record || closed || session.disposed) return
    if (needModel) {
      if (record.model) {
        await session.handle.setModel(record.model.provider, record.model.id).catch(() => undefined)
      } else {
        await session.handle.syncModel(aiSettings?.defaultModel ?? null).catch(() => undefined)
      }
    }
    if (needReasoning) {
      session.handle.setReasoningEffort?.(record.reasoningEffort ?? defaultReasoningEffort())
    }
  }

  function applyPendingModelAndReasoningSync(session: LiveBotSession): void {
    if (closed || session.disposed || deletingBots.has(session.botId)) return
    if (!session.pendingModelSync && !session.pendingReasoningSync) return
    trackBackgroundTask(syncLiveBotModelAndReasoning(session), session.botId)
  }

  async function reloadMcpForBots(filter?: {
    serverNames?: readonly string[]
    botIds?: readonly string[]
  }): Promise<void> {
    if (closed || !options.mcp) return
    const store = tryEnsureDb()
    const targetBotIds = filter?.botIds ? new Set(filter.botIds) : null
    const affectedServers = filter?.serverNames ? new Set(filter.serverNames) : null

    const reloads: Promise<void>[] = []
    for (const live of resolvedLive.values()) {
      if (live.disposed) continue
      if (targetBotIds && !targetBotIds.has(live.botId)) continue
      if (affectedServers) {
        const record = store?.getBot(live.botId)
        const assignedInDb = record?.mcpServers ?? []
        const touchesBot =
          assignedInDb.some((name) => affectedServers.has(name)) ||
          [...live.assignedEnabledMcpServers].some((name) => affectedServers.has(name))
        if (!touchesBot) continue
      }
      if (live.transcript.busy || live.compacting || live.handle.isStreaming) {
        live.pendingMcpReload = true
        continue
      }
      reloads.push(reloadLiveBotMcp(live))
    }
    await Promise.all(reloads)
  }

  function emitUserPromptEntry(
    session: LiveBotSession,
    entry: PreparedDispatchPrompt,
    reservedMessageId?: number,
  ): string | undefined {
    const userMessageId = emit(
      session,
      {
        type: 'user',
        text: entry.item.text,
        inboxMessageId: entry.inboxId,
        ...(entry.attachments?.length ? { attachments: entry.attachments } : {}),
        ...(entry.item.quote ? { quote: entry.item.quote } : {}),
        ...(entry.item.origin ? { origin: entry.item.origin } : {}),
        ...(entry.item.chain ? { chain: entry.item.chain } : {}),
      },
      reservedMessageId !== undefined ? { reservedMessageId } : undefined,
    )
    if (userMessageId && entry.attachmentIds?.length) {
      const numericId = Number(userMessageId)
      if (Number.isFinite(numericId) && numericId > 0) {
        ensureDb().linkAttachmentsToMessage(session.botId, entry.attachmentIds, numericId)
        broadcastAttachments(session.botId)
      }
    }
    if (entry.imageAttachmentIds?.length) {
      session.pendingImageDescriptions.push(...entry.imageAttachmentIds)
    }
    return userMessageId
  }

  function buildModelMessageForDispatch(
    botId: string,
    item: BotInboxItem,
    attachmentPrefix: string,
    options?: {
      recipientMessageId?: string
      staleSkillNotices?: readonly BotStaleSkillNotice[]
    },
  ): string {
    const store = tryEnsureDb()
    const resolveBotName = store ? (id: string) => store.getBot(id)?.name : undefined
    const quotedText = formatQuotedPrompt(item.text, item.quote, {
      recipientBotId: botId,
      resolveBotName,
      userName: userContext.name,
    })
    const withOrigin = formatOriginPrompt(quotedText, item.origin, item.chain, communicationGuard.maxHops, {
      messageId: options?.recipientMessageId,
      userName: userContext.name,
    })
    const body = attachmentPrefix
      ? withOrigin
        ? `${attachmentPrefix}\n${withOrigin}`
        : attachmentPrefix
      : withOrigin
    const turnInstructions = formatTurnInstructionsBlock(
      renderBotTurnInstructions({
        ...activePromptContextFor(item.origin, item.chain, options?.recipientMessageId),
        ...(options?.staleSkillNotices && options.staleSkillNotices.length > 0
          ? { staleSkillNotices: options.staleSkillNotices }
          : {}),
      }),
    )
    if (!turnInstructions) return body
    return body ? `${turnInstructions}\n\n${body}` : turnInstructions
  }

  function refreshRoutineItemForDispatch(item: BotInboxItem): BotInboxItem {
    if (item.kind !== 'routine' || !item.routine?.routineId || !item.routine?.runId) {
      return item
    }
    const routineService = options.getRoutineService?.() ?? null
    if (typeof routineService?.refreshRoutineTriggerForDispatch !== 'function') {
      return item
    }
    const refreshed = routineService.refreshRoutineTriggerForDispatch({
      routineId: item.routine.routineId,
      runId: item.routine.runId,
      previousError: item.routine.previousError,
      previousSummary: item.routine.previousSummary,
    })
    if (!refreshed) {
      return item
    }
    return {
      ...item,
      text: refreshed.text,
      origin: refreshed.origin,
    }
  }

  async function prepareInboxItemForDispatch(
    session: LiveBotSession,
    inboxId: string,
    rawItem: BotInboxItem,
    prepareOptions?: { messageId?: string },
  ): Promise<PreparedDispatchPrompt> {
    const store = ensureDb()
    const item = refreshRoutineItemForDispatch(rawItem)
    const isCliBot = isCliSessionHandle(session.handle)
    const materialized = await materializeInboxAttachmentsForModel({
      botId: session.botId,
      store,
      refs: item.attachments,
      modelSupportsImages: isCliBot ? false : Boolean(session.handle.model?.images),
      cliBackend: isCliBot,
      prepareImageForModel: isCliBot
        ? undefined
        : session.handle.prepareImageForModel
          ? (filePath) => session.handle.prepareImageForModel!(filePath)
          : undefined,
      prepareAttachments: isCliBot ? undefined : (atts) => session.handle.prepareAttachments(atts),
      mediaRegistry,
    })

    const attachmentPrefix = [materialized.manifestText, materialized.inlineText].filter(Boolean).join('\n')
    const modelMessage = buildModelMessageForDispatch(
      session.botId,
      item,
      attachmentPrefix,
      prepareOptions?.messageId ? { recipientMessageId: prepareOptions.messageId } : undefined,
    )

    return {
      inboxId,
      item,
      ...(materialized.shown.length > 0 ? { attachments: materialized.shown } : {}),
      ...(materialized.storedIds.length > 0 ? { attachmentIds: materialized.storedIds } : {}),
      ...(materialized.newlyCreatedIds.length > 0
        ? { newlyCreatedAttachmentIds: materialized.newlyCreatedIds }
        : {}),
      ...(materialized.imageAttachmentIds.length > 0
        ? { imageAttachmentIds: materialized.imageAttachmentIds }
        : {}),
      attachmentPrefix,
      modelMessage,
      ...(materialized.images.length > 0 ? { images: materialized.images } : {}),
    }
  }

  function resolveTurnLineageForDispatch(
    session: LiveBotSession,
    botName: string,
    entry: PreparedDispatchPrompt,
    startedAt: number,
  ): BotTurnLineage {
    const item = entry.item
    const origin = item.origin
    if (item.kind === 'user' || !origin || origin.kind === 'user') {
      return createRootLineage({
        botId: session.botId,
        botName,
        causeKind: 'user_prompt',
        triggerKind: 'user',
        causeRef: `inbox:${entry.inboxId}`,
        now: startedAt,
      })
    }
    let fallbackCause: BotTurnCauseKind = 'system'
    let fallbackTrigger: BotRootTriggerKind = 'system'
    let fallbackRef: string | null = `inbox:${entry.inboxId}`
    if (item.kind === 'bot' || origin.kind === 'bot') {
      fallbackCause = 'bot_message'
      fallbackRef = origin.kind === 'bot' ? `bot:${origin.botId}` : fallbackRef
    } else if (item.kind === 'routine' || origin.source === 'routine') {
      fallbackCause = 'routine'
      fallbackTrigger = 'routine'
      const rId = item.routine?.routineId ?? origin.routineId
      const runId = item.routine?.runId ?? origin.runId
      if (rId && runId) fallbackRef = `routine:${rId}/run:${runId}`
    } else if (item.kind === 'background-job' || origin.source === 'background-job') {
      fallbackCause = 'background_job'
      fallbackTrigger = 'background_job'
      const firstJob = item.backgroundJobCompletions?.[0]?.jobId
      if (firstJob) fallbackRef = `job:${firstJob}`
    } else if (item.kind === 'cli-agent-watch' || origin.source === CLI_AGENT_WATCH_ORIGIN_SOURCE) {
      fallbackCause = 'cli_agent_watch'
      fallbackTrigger = 'cli_agent_watch'
      const firstWatch = item.cliAgentWatchEvents?.[0]
      if (firstWatch) fallbackRef = `watch:${firstWatch.watchId}/agent:${firstWatch.cliAgentId}`
    } else if (item.kind === 'team-card-mention' || origin.source === TEAM_CARD_MENTION_ORIGIN_SOURCE) {
      fallbackCause = 'team_card_mention'
      fallbackTrigger = 'team_card_mention'
      const firstCardEvent = item.teamCardWatchEvents?.[0]
      if (firstCardEvent) {
        fallbackRef = `card:${firstCardEvent.cardId}/evt:${firstCardEvent.teamEventSeq ?? firstCardEvent.sourceKey}`
      }
    } else if (item.kind === 'team-card-reminder' || origin.source === TEAM_CARD_REMINDER_ORIGIN_SOURCE) {
      fallbackCause = 'team_card_reminder'
      fallbackTrigger = 'team_card_reminder'
      const firstCardReminder = item.teamCardWatchEvents?.[0]
      if (firstCardReminder) {
        fallbackRef = `card:${firstCardReminder.cardId}/${firstCardReminder.sourceKey}`
      }
    } else if (item.kind === 'team-card-watch' || origin.source === TEAM_CARD_WATCH_ORIGIN_SOURCE) {
      fallbackCause = 'team_card_watch'
      fallbackTrigger = 'team_card_watch'
      const firstCardWatch = item.teamCardWatchEvents?.[0]
      if (firstCardWatch) {
        fallbackRef = `card:${firstCardWatch.cardId}/evt:${firstCardWatch.teamEventSeq ?? firstCardWatch.sourceKey}`
      }
    } else if (origin.source === 'team-settle' || origin.source === 'channel-settle' || origin.source === 'sub-bot-settle') {
      fallbackCause = 'sub_bot_settle'
    }
    const parsedQueued = parseBotQueuedLineage(item.lineage)
    return materializeTurnLineage(parsedQueued, {
      botId: session.botId,
      botName,
      causeKind: fallbackCause,
      triggerKind: fallbackTrigger,
      causeRef: fallbackRef,
      now: startedAt,
    })
  }

  function buildPendingResponseContext(input: {
    origin?: MessageOrigin
    chain?: MessageChainMeta
    inboundMessageId?: string
    senderMessageId?: string
    lineage?: BotTurnLineage
    waitTaskId?: string
  }): PendingResponseObligation | null {
    if (input.origin?.kind !== 'bot') return null
    if (input.origin.teamId) {
      if (typeof input.origin.teamSeq !== 'number') return null
      return {
        kind: 'team',
        teamId: input.origin.teamId,
        teamSeq: input.origin.teamSeq,
        ...(input.origin.replyToSeq !== undefined ? { triggerReplyToSeq: input.origin.replyToSeq } : {}),
        senderBotId: input.origin.botId,
        ...(input.origin.botName ? { senderBotName: input.origin.botName } : {}),
        ...(input.inboundMessageId ? { inboundMessageId: input.inboundMessageId } : {}),
        ...(input.chain ? { chain: input.chain } : {}),
        ...(input.lineage ? { lineage: input.lineage } : {}),
        ...(input.waitTaskId ? { waitTaskId: input.waitTaskId } : {}),
        required: true,
        satisfied: false,
        reminderCount: 0,
      }
    }
    const required = !isDirectBotReplyOrigin(input.origin)
    let senderMessageId = parseSafeReplyMessageId(input.senderMessageId)
    if (!senderMessageId && input.waitTaskId) {
      const waitRecord = tryEnsureDb()?.getWaitTask(input.waitTaskId)
      senderMessageId = parseSafeReplyMessageId(waitRecord?.sourceMessageId ?? undefined)
    }
    return {
      kind: 'direct',
      senderBotId: input.origin.botId,
      ...(input.origin.botName ? { senderBotName: input.origin.botName } : {}),
      ...(input.inboundMessageId ? { inboundMessageId: input.inboundMessageId } : {}),
      ...(senderMessageId ? { senderMessageId } : {}),
      ...(input.chain ? { chain: input.chain } : {}),
      ...(input.lineage ? { lineage: input.lineage } : {}),
      ...(input.waitTaskId ? { waitTaskId: input.waitTaskId } : {}),
      required,
      satisfied: false,
      reminderCount: 0,
    }
  }

  function dispatchBotPrompt(session: LiveBotSession, botName: string, entry: PreparedDispatchPrompt): string | undefined {
    clearAllIdleTimers(session.botId)
    applyPendingShellTool(session)
    const startedAt = now()
    session.lastAccessedAt = startedAt
    session.idleSinceAt = null
    session.activeOrigin = entry.item.origin
    session.activeChain = entry.item.chain
    const turnLineage = resolveTurnLineageForDispatch(session, botName, entry, startedAt)
    session.activeLineage = turnLineage
    session.activeTurnPromptText = entry.item.text
    session.activeTurnReplyText = ''
    session.activeTurnError = null
    session.manualAbortPending = false
    session.taskCancelAbortPending = false
    session.activeTurnWokeOwner = false
    session.pendingTeamResponseMeta = null
    session.activeWaitTaskIds.clear()
    session.lastChatExchangeId = null
    session.pendingAssistantReservedId = null
    session.pendingToolMetrics.clear()
    session.pendingSkillNotices = []
    session.activeTurnModelDelivered = false
    rollbackStagedAttachments(session)

    if (botsSettings.recordAiMetrics) {
      try {
        tryEnsureDb()?.metrics.startTurn({
          turnId: turnLineage.turnId,
          traceId: turnLineage.traceId,
          parentTurnId: turnLineage.parentTurnId,
          parentBotId: turnLineage.parentBotId ?? null,
          parentBotName: turnLineage.parentBotName ?? null,
          botId: session.botId,
          botName,
          causeKind: turnLineage.causeKind,
          causeRef: turnLineage.causeRef,
          triggerKind: turnLineage.triggerKind,
          delegationDepth: turnLineage.delegationDepth,
          rootBotId: turnLineage.rootBotId ?? session.botId,
          rootBotName: turnLineage.rootBotName ?? botName,
          startedAt,
        })
      } catch (err) {
        log.debug('failed to record turn start metric', { botId: session.botId, error: err })
      }
    }

    emit(session, { type: 'queued_removed', id: entry.inboxId })
    const userMessageId = emitUserPromptEntry(session, entry)
    rememberDispatchedInboxId(entry.inboxId)
    session.activeTurnUserMessageId = userMessageId ?? null
    session.activeTurnStartRowId =
      (userMessageId ? parseNumericId(userMessageId) : undefined) ?? latestPersistedRowIdInSession(session) ?? 0
    session.pendingResponseObligation = buildPendingResponseContext({
      origin: entry.item.origin,
      chain: entry.item.chain,
      inboundMessageId: userMessageId,
      senderMessageId: entry.item.senderMessageId,
      lineage: turnLineage,
      waitTaskId: entry.item.waitTaskId,
    })
    if (entry.item.waitTaskId) {
      session.activeWaitTaskIds.add(entry.item.waitTaskId)
      const updatedWait = tryEnsureDb()?.updateWaitTaskTargetDispatch(entry.item.waitTaskId, {
        status: 'running',
        targetMessageId: userMessageId ?? null,
        targetTurnId: turnLineage.turnId,
        startedAt,
        updatedAt: startedAt,
      })
      if (updatedWait) {
        notifyWaitTasksChanged(updatedWait.ownerBotId, 'wait_running')
      }
    }
    const storeForNotices = tryEnsureDb()
    const pendingSkillNotices = storeForNotices ? detectStaleLoadedSkillsForBot(storeForNotices, session.botId) : []
    session.pendingSkillNotices = pendingSkillNotices
    const modelMessage = buildModelMessageForDispatch(
      session.botId,
      entry.item,
      entry.attachmentPrefix,
      {
        ...(userMessageId ? { recipientMessageId: userMessageId } : {}),
        ...(pendingSkillNotices.length > 0 ? { staleSkillNotices: pendingSkillNotices } : {}),
      },
    )
    session.handle.prompt(modelMessage, entry.images).catch((error: unknown) => {
      if (session.disposed || closed) return
      log.error('bot prompt failed', { botId: session.botId, model: session.handle.model, error })
      recordActivityError({ scope: 'application', repoPath: null, label: 'Bots', detail: botName, error })
      const failedOrigin = session.activeOrigin ?? entry.item.origin
      const failedLineage = session.activeLineage
      const failedWaitTaskIds = [...session.activeWaitTaskIds]
      const errorText = error instanceof Error ? error.message : String(error)
      if (botsSettings.recordAiMetrics && failedLineage) {
        try {
          const finAt = now()
          tryEnsureDb()?.metrics.finishTurn({
            turnId: failedLineage.turnId,
            finishedAt: finAt,
            status: 'failed',
            errorCategory: classifyMetricErrorCategory('error', null, errorText),
            errorMessage: errorText,
          })
          emitAppEvent('bots:metrics', {
            botId: session.botId,
            traceId: failedLineage.traceId,
            turnId: failedLineage.turnId,
            at: finAt,
          })
        } catch {
          // Best-effort metric persistence.
        }
      }
      session.runToken++
      session.pendingImageDescriptions.length = 0
      rollbackStagedAttachments(session)
      clearActiveTurn(session)
      session.activeTurnStartRowId = null
      session.activeTurnUserMessageId = null
      session.idleSinceAt = now()
      // Release any pending steers back to durable inbox rather than silently losing queued work.
      if (session.pendingSteers.length > 0) {
        const steers = session.pendingSteers.splice(0)
        session.handle.clearQueue?.()
        for (const steer of steers) {
          stopSteerHeartbeat(steer)
          try {
            const released = inboxQueues.releaseClaim<BotInboxItem>(steer.inboxId, {
              claimedBy: steer.claimedBy,
              decrementAttempt: true,
              availableAt: steer.originalAvailableAt,
              payload: { ...steer.item, steering: false },
            })
            if (released) {
              const projected = projectInboxMessageToQueued(session.botId, released, tryEnsureDb())
              emit(session, queuedEventFromProjected(projected))
            }
          } catch {
            // Ignore release errors during failure cleanup.
          }
        }
      }
      emit(session, { type: 'notice', tone: 'error', text: errorText })
      emit(session, { type: 'settled', aborted: false }, { settledOrigin: failedOrigin })
      reconcileSettledWaitTasks({
        waitTaskIds: failedWaitTaskIds,
        aborted: false,
        manualAbort: false,
        turnError: errorText,
        finishedAt: now(),
      })
      if (failedOrigin?.kind === 'system' && failedOrigin.source === 'routine' && failedOrigin.runId) {
        options.getRoutineService?.()?.onRoutineTurnSettled(failedOrigin.runId, {
          aborted: false,
          manualAbort: false,
          turnError: errorText,
        })
      }
      applyPendingShellTool(session)
      const disposedForAdminReload = applyPendingAdminToolsReload(session)
      if (!disposedForAdminReload) {
        applyPendingMcpReload(session)
        applyPendingModelAndReasoningSync(session)
      }
      if (!closed && !deletingBots.has(session.botId) && getDurableQueuedCount(session.botId) > 0) {
        inboxQueues.notify(BOT_INBOX_QUEUE_NAME)
      } else if (!disposedForAdminReload && !closed && !session.disposed) {
        const current = tryEnsureDb()?.getBot(session.botId)
        if (current) armIdleTimer(session.botId, current, session)
        armIdleDisposeTimer(session.botId, session)
        evictLruIdleLiveSessions()
      }
    }).finally(() => {
      if (!closed && !session.disposed && !session.transcript.busy && !session.compacting && getDurableQueuedCount(session.botId) > 0) {
        inboxQueues.notify(BOT_INBOX_QUEUE_NAME)
      }
    })
    return userMessageId
  }

  async function dispatchClaimedInboxMessage(
    msg: QueueMessage<BotInboxItem>,
    ackClaim: () => void,
    releaseClaimWithoutPenalty: (opts?: { payload?: BotInboxItem }) => void,
    dispatchOptions?: { skipResumeCompaction?: boolean },
  ): Promise<{ dispatched: boolean; messageId?: string; blocked?: boolean; compacting?: boolean }> {
    const item = normalizeBotInboxItem(msg.payload) ?? msg.payload
    const botId = item.botId
    if (closed) {
      releaseClaimWithoutPenalty()
      return { dispatched: false }
    }
    if (deletingBots.has(botId)) {
      ackClaim()
      cleanupUnlinkedAttachments(botId, newlyCreatedAttachmentIdsOfItem(item), msg.id)
      return { dispatched: false }
    }
    if (clearingBots.has(botId)) {
      releaseClaimWithoutPenalty()
      return { dispatched: false }
    }
    const store = tryEnsureDb()
    if (!store) {
      const reason = 'Bots database is unavailable (degraded mode).'
      blockedBots.set(botId, reason)
      releaseClaimWithoutPenalty({ payload: { ...item, steering: false, blockedReason: reason } })
      broadcastList()
      return { dispatched: false, blocked: true }
    }

    const record = store.getBot(botId)
    if (!record) {
      ackClaim()
      cleanupUnlinkedAttachments(botId, newlyCreatedAttachmentIdsOfItem(item), msg.id)
      return { dispatched: false }
    }
    if (record.disabled) {
      releaseClaimWithoutPenalty({ payload: { ...item, steering: false } })
      return { dispatched: false }
    }

    // Idempotency: if this inbox message was already dispatched to `bot_messages` before a crash,
    // never replay the already-started model turn.
    if (isInboxItemAlreadyDispatched(botId, msg.id, store)) {
      ackClaim()
      return { dispatched: false }
    }

    // Routine guard: skip if the routine or run was deleted, finalized, or converted to manual
    // (defense-in-depth for stale queued scheduled/catch-up/retry triggers).
    const initialRoutineCheck = checkRoutineInboxItemForDispatch(item, store)
    if (initialRoutineCheck.skip) {
      if (initialRoutineCheck.finalizeRunId) {
        finalizeSkippedRoutineRun(initialRoutineCheck.finalizeRunId, initialRoutineCheck.reason)
      }
      ackClaim()
      cleanupUnlinkedAttachments(botId, newlyCreatedAttachmentIdsOfItem(item), msg.id)
      broadcastList()
      return { dispatched: false }
    }

    const existingLive = resolvedLive.get(botId)
    if (existingLive && !existingLive.disposed && isSessionBusyOrManual(existingLive)) {
      releaseClaimWithoutPenalty()
      return { dispatched: false }
    }
    if (
      existingLive &&
      !existingLive.disposed &&
      existingLive.pendingAdminToolsReload &&
      !isCliSessionHandle(existingLive.handle)
    ) {
      applyPendingAdminToolsReload(existingLive)
    }

    const { models, defaultModel, cliHarnesses } = await currentModels()
    if (closed) {
      releaseClaimWithoutPenalty()
      return { dispatched: false }
    }
    const recordAfterModels = tryEnsureDb()?.getBot(botId)
    if (deletingBots.has(botId) || !recordAfterModels) {
      ackClaim()
      cleanupUnlinkedAttachments(botId, newlyCreatedAttachmentIdsOfItem(item), msg.id)
      return { dispatched: false }
    }
    if (recordAfterModels.disabled) {
      releaseClaimWithoutPenalty({ payload: { ...item, steering: false } })
      return { dispatched: false }
    }
    const resolvedModel = resolveModelForRecord(record, models, defaultModel, cliHarnesses)
    const unavailableReason =
      record.backend === 'cli-agent'
        ? (resolveCliHarnessInfoForRecord(record, cliHarnesses).reason ?? 'Antigravity CLI is unavailable.')
        : BOT_INBOX_NO_MODEL_REASON
    if (!resolvedModel) {
      blockedBots.set(botId, unavailableReason)
      const blockedItem: BotInboxItem = { ...item, steering: false, blockedReason: unavailableReason }
      releaseClaimWithoutPenalty({ payload: blockedItem })
      const projected = projectInboxMessageToQueued(
        botId,
        { ...msg, state: 'queued', payload: blockedItem },
        store,
        { fallbackBlockedReason: unavailableReason },
      )
      emitQueuedEventForBot(botId, queuedEventFromProjected(projected))
      broadcastList()
      return { dispatched: false, blocked: true }
    }

    blockedBots.delete(botId)
    clearAllIdleTimers(botId)
    const dbIdleCompactionAnchorAt = record.idleCompactionAnchorAt
    let live: LiveBotSession
    try {
      live = await ensureLiveSession(botId)
    } catch (error) {
      if (closed) {
        releaseClaimWithoutPenalty()
        return { dispatched: false }
      }
      const recordOnErr = tryEnsureDb()?.getBot(botId)
      if (deletingBots.has(botId) || !recordOnErr) {
        ackClaim()
        cleanupUnlinkedAttachments(botId, newlyCreatedAttachmentIdsOfItem(item), msg.id)
        return { dispatched: false }
      }
      if (recordOnErr.disabled) {
        releaseClaimWithoutPenalty({ payload: { ...item, steering: false } })
        return { dispatched: false }
      }
      throw error
    }
    if (closed) {
      releaseClaimWithoutPenalty()
      return { dispatched: false }
    }
    const recordAfterLive = tryEnsureDb()?.getBot(botId)
    if (deletingBots.has(botId) || !recordAfterLive) {
      ackClaim()
      cleanupUnlinkedAttachments(botId, newlyCreatedAttachmentIdsOfItem(item), msg.id)
      return { dispatched: false }
    }
    if (recordAfterLive.disabled) {
      releaseClaimWithoutPenalty({ payload: { ...item, steering: false } })
      return { dispatched: false }
    }
    if (live.disposed) {
      releaseClaimWithoutPenalty({ payload: { ...item, steering: false } })
      return { dispatched: false }
    }
    if (!live.handle.model) {
      blockedBots.set(botId, unavailableReason)
      const blockedItem: BotInboxItem = { ...item, steering: false, blockedReason: unavailableReason }
      releaseClaimWithoutPenalty({ payload: blockedItem })
      const projected = projectInboxMessageToQueued(
        botId,
        { ...msg, state: 'queued', payload: blockedItem },
        store,
        { fallbackBlockedReason: unavailableReason },
      )
      emitQueuedEventForBot(botId, queuedEventFromProjected(projected))
      broadcastList()
      return { dispatched: false, blocked: true }
    }
    if (isSessionBusyOrManual(live)) {
      releaseClaimWithoutPenalty()
      return { dispatched: false }
    }

    const latestRecord = store.getBot(botId) ?? record
    const anchorAt = live.idleCompactionAnchorAt ?? latestRecord.idleCompactionAnchorAt ?? dbIdleCompactionAnchorAt
    const alreadyAttemptedResumeCompact = isIdleCompactionAttemptedForAnchor(botId, anchorAt)
    const stats = live.handle.getContextStats?.()
    const resumeDecision = evaluateResumeCompaction({
      now: now(),
      lastActivityAt: anchorAt,
      idleThresholdMs: botsSettings.resumeCompactIdleMs,
      estimatedTokens: stats?.estimatedTokens ?? 0,
      estimatedTokensUnknown: stats?.estimatedTokensUnknown,
      minTokens: botsSettings.resumeCompactMinTokens,
      alreadyCompacted: stats?.alreadyCompacted ?? false,
      hasHistory: stats?.hasHistory ?? false,
    })

    if (
      !dispatchOptions?.skipResumeCompaction &&
      !alreadyAttemptedResumeCompact &&
      resumeDecision.shouldCompact &&
      live.handle.compact
    ) {
      live.compacting = true
      markIdleCompactionAttempted(botId, anchorAt)
      const scheduledRunToken = live.runToken
      const cleanItem: BotInboxItem = { ...item, steering: false, blockedReason: null }
      releaseClaimWithoutPenalty({ payload: cleanItem })
      const projected = projectInboxMessageToQueued(botId, { ...msg, state: 'queued', payload: cleanItem }, store)
      emitQueuedEventForBot(botId, queuedEventFromProjected(projected))
      broadcastList()
      // Defer starting compaction until after the caller releases `dispatchingBots` so
      // synchronous compaction throws still drain cleanly in `runIdleCompaction`'s `finally`.
      queueMicrotask(() => {
        if (closed || live.disposed || live.transcript.busy || live.runToken !== scheduledRunToken || isBotDisabled(botId)) {
          live.compacting = false
          if (!closed) broadcastList()
          return
        }
        void runIdleCompaction(live, 'resume')
      })
      return { dispatched: false, compacting: true }
    }

    const cleanItem: BotInboxItem = item.blockedReason || item.steering
      ? { ...item, steering: false, blockedReason: null }
      : item

    if (cleanItem.waitTaskId) {
      const waitTask = tryEnsureDb()?.getWaitTask(cleanItem.waitTaskId)
      if (waitTask && isTerminalBotTaskStatus(waitTask.status)) {
        ackClaim()
        cleanupUnlinkedAttachments(botId, newlyCreatedAttachmentIdsOfItem(cleanItem), msg.id)
        broadcastList()
        return { dispatched: false }
      }
    }

    const prepared = await prepareInboxItemForDispatch(live, msg.id, cleanItem)
    if (closed) {
      releaseClaimWithoutPenalty()
      return { dispatched: false }
    }
    const recordAfterPrepare = tryEnsureDb()?.getBot(botId)
    if (deletingBots.has(botId) || !recordAfterPrepare) {
      ackClaim()
      cleanupUnlinkedAttachments(botId, prepared.newlyCreatedAttachmentIds, msg.id)
      return { dispatched: false }
    }
    if (recordAfterPrepare.disabled || live.disposed) {
      releaseClaimWithoutPenalty({ payload: { ...cleanItem, steering: false } })
      return { dispatched: false }
    }
    if (prepared.item.waitTaskId) {
      const waitTask = tryEnsureDb()?.getWaitTask(prepared.item.waitTaskId)
      if (waitTask && isTerminalBotTaskStatus(waitTask.status)) {
        ackClaim()
        cleanupUnlinkedAttachments(botId, prepared.newlyCreatedAttachmentIds, msg.id)
        broadcastList()
        return { dispatched: false }
      }
    }
    const postPrepareStore = tryEnsureDb()
    if (postPrepareStore) {
      const postPrepareRoutineCheck = checkRoutineInboxItemForDispatch(prepared.item, postPrepareStore)
      if (postPrepareRoutineCheck.skip) {
        if (postPrepareRoutineCheck.finalizeRunId) {
          finalizeSkippedRoutineRun(postPrepareRoutineCheck.finalizeRunId, postPrepareRoutineCheck.reason)
        }
        ackClaim()
        cleanupUnlinkedAttachments(botId, prepared.newlyCreatedAttachmentIds, msg.id)
        broadcastList()
        return { dispatched: false }
      }
    }
    if (isSessionBusyOrManual(live)) {
      releaseClaimWithoutPenalty()
      return { dispatched: false }
    }

    const messageId = dispatchBotPrompt(live, latestRecord.name, prepared)
    ackClaim()
    broadcastList()
    return { dispatched: true, ...(messageId ? { messageId } : {}) }
  }

  async function handleInboxConsumerMessage(
    message: QueueMessage<BotInboxItem>,
    ctx: QueueConsumeContext,
  ): Promise<void> {
    if (closed || ctx.signal.aborted) return
    if (!isBotInboxItem(message.payload)) {
      log.warn('dropping malformed bot.inbox message', { id: message.id })
      ctx.ack()
      return
    }
    const botId = message.payload.botId
    if (deletingBots.has(botId)) {
      ctx.ack()
      cleanupUnlinkedAttachments(botId, newlyCreatedAttachmentIdsOfItem(message.payload), message.id)
      return
    }
    if (dispatchingBots.has(botId) || isBotDisabled(botId)) {
      ctx.release({ decrementAttempt: true })
      return
    }

    dispatchingBots.add(botId)
    currentlyDispatchingInboxIds.add(message.id)
    const task = (async () => {
      try {
        await dispatchClaimedInboxMessage(
          message,
          () => {
            ctx.ack()
          },
          (releaseOpts) => {
            ctx.release({
              decrementAttempt: true,
              ...(releaseOpts?.payload ? { payload: releaseOpts.payload } : {}),
            })
          },
        )
      } finally {
        currentlyDispatchingInboxIds.delete(message.id)
        finishBotDispatch(botId)
      }
    })()
    await trackBackgroundTask(task, botId)
  }

  async function enqueueInboxItemAndMaybeDispatch(
    botId: string,
    item: BotInboxItem,
    enqueueOptions?: {
      dedupeKey?: string
      allowQueueWhenBusy?: boolean
      /** Optional callback invoked immediately after durable enqueue succeeds and before dispatch/claim. */
      onEnqueued?: (inboxId: string) => BotInboxItem | void
    },
  ): Promise<{ queued: boolean; inboxId: string; messageId?: string }> {
    if (closed) {
      cleanupUnlinkedAttachments(botId, newlyCreatedAttachmentIdsOfItem(item))
      throw new Error('Bots service has shut down.')
    }
    if (deletingBots.has(botId)) {
      cleanupUnlinkedAttachments(botId, newlyCreatedAttachmentIdsOfItem(item))
      throw new Error('That bot no longer exists.')
    }
    const store = ensureDb()
    const existingLive = resolvedLive.get(botId)
    const activeLive = existingLive && !existingLive.disposed ? existingLive : null
    const allowQueueWhenBusy = enqueueOptions?.allowQueueWhenBusy ?? true

    if (activeLive?.transcript.busy && !allowQueueWhenBusy) {
      cleanupUnlinkedAttachments(botId, newlyCreatedAttachmentIdsOfItem(item))
      throw new Error('This bot is already working on a reply. Wait for it to finish or stop it first.')
    }

    const botRecord = store.getBot(botId)
    const botDisabled = Boolean(botRecord?.disabled)
    const canAttemptImmediate =
      !botDisabled &&
      !dispatchingBots.has(botId) &&
      !clearingBots.has(botId) &&
      !blockedBots.has(botId) &&
      (!activeLive || !isSessionBusyOrManual(activeLive))

    if (canAttemptImmediate) {
      dispatchingBots.add(botId)
    }

    let inboxId: string
    try {
      inboxId = inboxQueues.push(BOT_INBOX_QUEUE_NAME, item, {
        partitionKey: botInboxPartitionKey(botId),
        ...(enqueueOptions?.dedupeKey ? { dedupeKey: enqueueOptions.dedupeKey } : {}),
        maxAttempts: 5,
      })
    } catch (error) {
      if (canAttemptImmediate) finishBotDispatch(botId)
      cleanupUnlinkedAttachments(botId, newlyCreatedAttachmentIdsOfItem(item))
      throw error
    }

    let effectiveItem = item
    if (enqueueOptions?.onEnqueued) {
      const updatedPayload = enqueueOptions.onEnqueued(inboxId)
      if (updatedPayload) {
        effectiveItem = updatedPayload
        try {
          inboxQueues.updateQueuedMessage<BotInboxItem>(BOT_INBOX_QUEUE_NAME, inboxId, () => ({
            payload: updatedPayload,
          }))
        } catch {
          // Best-effort update before claim.
        }
      }
    }

    const core = inboxQueues.getCore()
    const insertedMsg = core?.getMessage<BotInboxItem>(inboxId) ?? null

    if (canAttemptImmediate) {
      try {
        // Strict per-bot FIFO: only dispatch immediately if this message is the earliest ready head in its partition.
        const partitionMsgs = listDurableInboxMessagesForBot(botId)
        const isHead = partitionMsgs.length > 0 && partitionMsgs[0].id === inboxId
        if (isHead && !closed) {
          const claimed = inboxQueues.claimById<BotInboxItem>(BOT_INBOX_QUEUE_NAME, inboxId, {
            leaseMs: BOT_INBOX_LEASE_MS,
            workerId: 'bot-dispatch',
          })
          if (claimed && isBotInboxItem(claimed.payload)) {
            currentlyDispatchingInboxIds.add(claimed.id)
            try {
              const res = await dispatchClaimedInboxMessage(
                claimed,
                () => {
                  try {
                    inboxQueues.ack(claimed.id, { claimedBy: claimed.claimedBy ?? undefined })
                  } catch {
                    // Best-effort ack if service is shutting down.
                  }
                },
                (releaseOpts) => {
                  try {
                    inboxQueues.releaseClaim(claimed.id, {
                      claimedBy: claimed.claimedBy ?? undefined,
                      decrementAttempt: true,
                      ...(releaseOpts?.payload ? { payload: releaseOpts.payload } : {}),
                    })
                  } catch {
                    // Ignore release errors during shutdown.
                  }
                },
              )
              if (res.dispatched) {
                return { queued: false, inboxId, ...(res.messageId ? { messageId: res.messageId } : {}) }
              }
              if (res.blocked || res.compacting || closed) {
                return { queued: true, inboxId }
              }
              const currentMsg = inboxQueues.getCore()?.getMessage<BotInboxItem>(inboxId) ?? null
              if (!currentMsg || currentMsg.state !== 'queued') {
                return { queued: true, inboxId }
              }
              // Claim was released back to `queued` (e.g. concurrent turn or compaction began during async setup);
              // fall through after releasing `dispatchingBots` so `queued` event, list broadcast, and notify run.
            } finally {
              currentlyDispatchingInboxIds.delete(claimed.id)
            }
          }
        }
      } finally {
        finishBotDispatch(botId)
      }
    }

    // Message stays durably queued in `bot.inbox` behind an active turn, compaction, or earlier item.
    const latestMsg = inboxQueues.getCore()?.getMessage<BotInboxItem>(inboxId) ?? insertedMsg
    const msgForProjection: QueueMessage<BotInboxItem> = latestMsg ?? {
      id: inboxId,
      queue: BOT_INBOX_QUEUE_NAME,
      partitionKey: botInboxPartitionKey(botId),
      payload: effectiveItem,
      dedupeKey: enqueueOptions?.dedupeKey ?? null,
      mutexKey: null,
      priority: 0,
      availableAt: item.createdAt,
      state: 'queued',
      attempts: 0,
      maxAttempts: 5,
      leaseUntil: null,
      claimedBy: null,
      lastError: null,
      createdAt: item.createdAt,
      updatedAt: item.createdAt,
      ackedAt: null,
    }
    const projected = projectInboxMessageToQueued(botId, msgForProjection, store)
    emitQueuedEventForBot(botId, queuedEventFromProjected(projected))
    broadcastList()
    // Ensure background consumer wakes if the bot became idle concurrently (never wake for disabled bots).
    if (!isBotDisabled(botId)) {
      inboxQueues.notify(BOT_INBOX_QUEUE_NAME)
    }
    return { queued: true, inboxId }
  }

  async function enqueueOrDispatchPrompt(
    botId: string,
    params: {
      text: string
      promptOptions?: BotPromptOptions
      origin?: MessageOrigin
      chain?: MessageChainMeta
      lineage?: BotQueuedLineage
      allowQueueWhenBusy?: boolean
    },
  ): Promise<{ queued: boolean; messageId?: string }> {
    if (closed) throw new Error('Bots service has shut down.')
    if (deletingBots.has(botId)) throw new Error('That bot no longer exists.')
    const store = ensureDb()
    const record = store.getBot(botId)
    if (!record) throw new Error('That bot no longer exists.')

    const trimmed = params.text.trim()
    const attachments = params.promptOptions?.attachments ?? []
    if (!trimmed && attachments.length === 0) return { queued: false }

    const origin = params.origin ?? parseMessageOrigin(params.promptOptions?.origin)
    const chain = params.chain
    // Queue user, bot, and system prompts while the bot is busy instead of rejecting.
    const allowQueueWhenBusy = params.allowQueueWhenBusy ?? true

    // Fail fast before copying attachments if durable queue storage (`opengit.sqlite`) is degraded.
    if (!inboxQueues.getCore()) {
      throw new Error('opengit database is unavailable (degraded mode, writes disabled).')
    }

    clearAllIdleTimers(botId)
    let targetHomeDir: string
    let modelSupportsImages: boolean
    let live: LiveBotSession | null = null
    if (record.disabled) {
      // Zero-spawn queueing for disabled bots: validate model/harness via lightweight
      // `resolveModelForRecord` without hydrating or spawning a live Pi/CLI session.
      const { models, defaultModel, cliHarnesses } = await currentModels()
      if (closed) return { queued: false }
      if (deletingBots.has(botId) || !tryEnsureDb()?.getBot(botId)) {
        throw new Error('That bot no longer exists.')
      }
      const resolvedModel = resolveModelForRecord(record, models, defaultModel, cliHarnesses)
      if (!resolvedModel) {
        if (record.backend === 'cli-agent') {
          const avail = resolveCliHarnessInfoForRecord(record, cliHarnesses)
          throw new Error(avail.reason ?? `${cliBotHarnessDisplayName(record.cliHarnessId)} is not available.`)
        }
        throw new Error('No AI model is configured. Add a provider and model in Preferences › AI.')
      }
      targetHomeDir = botHomeDir(botId)
      modelSupportsImages = Boolean(resolvedModel.images)
    } else {
      live = await ensureLiveSession(botId)
      if (!live.handle.model) {
        if (record.backend === 'cli-agent') {
          const harnesses = await cliBackendRegistry.listHarnesses()
          const avail = resolveCliHarnessInfoForRecord(record, harnesses)
          throw new Error(avail.reason ?? `${cliBotHarnessDisplayName(record.cliHarnessId)} is not available.`)
        }
        throw new Error('No AI model is configured. Add a provider and model in Preferences › AI.')
      }
      if (live.transcript.busy && !allowQueueWhenBusy) {
        throw new Error('This bot is already working on a reply. Wait for it to finish or stop it first.')
      }
      targetHomeDir = live.homeDir
      modelSupportsImages = Boolean(live.handle.model?.images)
    }

    const copied =
      attachments.length > 0
        ? await copyAttachmentsToBotStore({
            botId,
            homeDir: targetHomeDir,
            attachments,
            store,
            prepareAttachments: live ? (atts) => live!.handle.prepareAttachments(atts) : undefined,
            modelSupportsImages,
            skipModelMaterialization: true,
            thumbnailGenerator: options.thumbnailGenerator,
            now,
          })
        : null
    if (closed || deletingBots.has(botId) || (live !== null && live.disposed) || !tryEnsureDb()?.getBot(botId)) {
      if (copied?.newlyCreatedIds.length) {
        cleanupUnlinkedAttachments(botId, copied.newlyCreatedIds)
      }
      if (!closed && (deletingBots.has(botId) || !tryEnsureDb()?.getBot(botId))) {
        throw new Error('That bot no longer exists.')
      }
      return { queued: false }
    }
    const newlyCreatedIdSet = new Set(copied?.newlyCreatedIds ?? [])
    if (copied && copied.records.length > 0) {
      broadcastAttachments(botId)
      for (const attRecord of copied.records) {
        if (!newlyCreatedIdSet.has(attRecord.id)) continue
        options.eventBus?.publish('attachment.added', { botId, attachment: toAttachmentSummary(attRecord) })
        if (attRecord.kind === 'document' || attRecord.kind === 'text' || attRecord.kind === 'file') {
          runBackgroundExtraction(botId, attRecord)
        }
      }
    }

    const attachmentRefs: BotInboxAttachmentRef[] = copied
      ? copied.records.map((attRecord, idx) => {
          const displayName = copied.shown[idx]?.name
          const newlyCreated = newlyCreatedIdSet.has(attRecord.id)
          return {
            mode: 'stored' as const,
            attachmentId: attRecord.id,
            ...(displayName && displayName !== attRecord.originalName ? { displayName } : {}),
            ...(newlyCreated ? { newlyCreated: true } : {}),
            ...(attRecord.kind === 'image' && newlyCreated ? { needsImageDescription: true } : {}),
          }
        })
      : []

    const quote = parseMessageQuote(params.promptOptions?.quote)
    const inboxItem: BotInboxItem = {
      version: BOT_INBOX_PAYLOAD_VERSION,
      botId,
      kind: inboxPromptKindFromOrigin(origin),
      text: trimmed,
      ...(quote ? { quote } : {}),
      ...(origin ? { origin } : {}),
      ...(chain ? { chain } : {}),
      ...(params.lineage ? { lineage: params.lineage } : {}),
      ...(attachmentRefs.length > 0 ? { attachments: attachmentRefs } : {}),
      createdAt: now(),
    }

    const result = await enqueueInboxItemAndMaybeDispatch(botId, inboxItem, { allowQueueWhenBusy })
    return { queued: result.queued, ...(result.messageId ? { messageId: result.messageId } : {}) }
  }

  async function deliverUserNotification(input: {
    botId: string
    title?: string
    message: string
    push?: boolean
  }): Promise<DeliverUserNotificationResult> {
    if (closed) {
      return { ok: false, code: 'failed', reason: 'Bots service is closed.' }
    }
    const store = tryEnsureDb()
    if (!store) {
      return { ok: false, code: 'degraded', reason: 'Bots database is unavailable in degraded mode.' }
    }
    const record = store.getBot(input.botId)
    if (!record) {
      return { ok: false, code: 'not_found', reason: `Bot "${input.botId}" does not exist.` }
    }
    const at = now()
    const notificationId = `notif_${randomUUID().replace(/-/g, '').slice(0, 16)}`
    const title = input.title?.trim() || undefined
    const message = input.message.trim()
    const pushRequested = input.push !== false
    const meta = { source: 'notify_user' as const, pushRequested }
    const event: Extract<AgentChatEvent, { type: 'notification' }> = {
      type: 'notification',
      notificationId,
      botId: record.id,
      botName: record.name,
      ...(title ? { title } : {}),
      message,
      meta,
      at,
    }

    let messageId: string | undefined
    const live = resolvedLive.get(record.id)
    if (live && !live.disposed) {
      messageId = emit(live, event)
    } else {
      const item: Extract<AgentTranscriptItem, { kind: 'notification' }> = {
        kind: 'notification',
        notificationId,
        botId: record.id,
        botName: record.name,
        ...(title ? { title } : {}),
        message,
        at,
        meta,
      }
      const rowId = store.insertMessage(record.id, item, at)
      messageId = String(rowId)
      store.updateMessage(rowId, { ...item, id: messageId }, at)
      const preview = formatBotNotificationPreview(title, message)
      store.updateBot(record.id, {
        ...(preview ? { lastMessage: preview } : {}),
        lastMessageAt: at,
        unread: record.unread + 1,
        updatedAt: at,
      })
      emitAppEvent('bots:event', {
        botId: record.id,
        event: { ...event, messageId, timestamp: at },
      })
      broadcastList()
    }

    if (notificationCategories.botNotifications) {
      options.onRecordNotification?.({
        id: notificationId,
        kind: 'bot-notification',
        category: 'bot-notification',
        title: title || record.name,
        body: message,
        context: title ? record.name : 'Bot notification',
        source: {
          kind: 'bot',
          botId: record.id,
          ...(messageId ? { messageId } : {}),
          notificationId,
        },
        createdAt: at,
        read: false,
      })
    }

    let pushSummary: BotNotificationPushSummary
    if (!pushRequested) {
      pushSummary = { attempted: 0, delivered: 0, failed: 0, removed: 0, skippedReason: 'opt_out' }
    } else if (!notificationCategories.botNotifications) {
      pushSummary = { attempted: 0, delivered: 0, failed: 0, removed: 0, skippedReason: 'category_disabled' }
    } else if (!options.dispatchPushNotification) {
      pushSummary = { attempted: 0, delivered: 0, failed: 0, removed: 0, skippedReason: 'no_devices' }
    } else {
      try {
        pushSummary = await options.dispatchPushNotification({
          notificationId,
          botId: record.id,
          botName: record.name,
          ...(title ? { title } : {}),
          message,
          ...(messageId ? { messageId } : {}),
          at,
        })
      } catch (error) {
        log.warn('Web Push delivery failed after durable notify_user persistence', {
          botId: record.id,
          notificationId,
          error,
        })
        pushSummary = { attempted: 0, delivered: 0, failed: 1, removed: 0 }
      }
    }

    return {
      ok: true,
      notificationId,
      botId: record.id,
      botName: record.name,
      ...(messageId ? { messageId } : {}),
      at,
      pushRequested,
      pushSummary,
    }
  }

  function actorNameForTeamEvent(
    ev: BotTeamEvent,
    currentNameById: ReadonlyMap<string, string>,
  ): string {
    let fallbackActorName = ev.actorBotId
    if (ev.type === 'team.created') fallbackActorName = ev.payload.leaderName
    else if (ev.type === 'bot.joined' || ev.type === 'bot.left') fallbackActorName = ev.payload.botName
    else if (ev.type === 'bot.renamed') fallbackActorName = ev.payload.newName
    else if (ev.type === 'message.posted') fallbackActorName = ev.payload.senderNameAtSend
    else if (ev.type === 'bot.turn.settled') fallbackActorName = ev.payload.botNameAtSend
    return resolveTeamDisplayName(ev.actorBotId, fallbackActorName, currentNameById)
  }

  function metadataOnlyTeamAttachments(
    attachments?: readonly BotTeamAttachmentMeta[],
  ): BotTeamAttachmentMeta[] | undefined {
    if (!attachments || attachments.length === 0) return undefined
    return attachments.map((att) => ({
      name: att.name,
      ...(att.kind ? { kind: att.kind } : {}),
    }))
  }

  async function readTeamForTool(input: {
    botId: string
    limit?: number
  }): Promise<ReadTeamToolResult> {
    if (closed) {
      return { ok: false, code: 'degraded', reason: 'Bots service has shut down.' }
    }
    const store = tryEnsureDb()
    if (!store) {
      return { ok: false, code: 'degraded', reason: 'Bots database is unavailable (degraded mode).' }
    }
    const allBots = store.listBots()
    const teamId = resolveBotTeamId(input.botId, allBots)
    if (!teamId) {
      return { ok: false, code: 'not_found', reason: `Bot "${input.botId}" does not exist.` }
    }
    const currentNameById = new Map(allBots.map((b) => [b.id, b.name]))
    const batch = store.consumeTeamEvents(teamId, input.botId, {
      limit: input.limit,
      maxBatchChars: readTeamMaxChars,
      currentNameById,
      now: now(),
    })
    const projectedEvents: ReadTeamToolEvent[] = batch.events.map((ev) => {
      const actorName = actorNameForTeamEvent(ev, currentNameById)
      const actorAttr = resolveTeamMemberAttribution(ev.actorBotId, actorName, currentNameById)
      const formatted = formatTeamEventForReadTool(ev, currentNameById, {
        maxChars: readTeamMaxChars,
      })
      const replyAuthorAttr =
        ev.type === 'message.posted' && ev.payload.replyToAuthorBotId
          ? resolveTeamMemberAttribution(
              ev.payload.replyToAuthorBotId,
              ev.payload.replyToAuthorNameAtSend ?? ev.payload.replyToAuthorBotId,
              currentNameById,
            )
          : undefined
      const projectedMentions =
        ev.type === 'message.posted'
          ? resolveTeamEventMentionsForDisplay(ev.payload).map((m) => {
              const attr = resolveTeamMemberAttribution(m.botId, m.nameAtSend, currentNameById)
              return {
                ...m,
                slug: attr.slug,
                mention: attr.mention,
                displayName: attr.displayName,
              }
            })
          : undefined
      const sanitizedEvent: BotTeamEvent =
        ev.type === 'message.posted' && ev.payload.attachments?.length
          ? {
              ...ev,
              payload: {
                ...ev.payload,
                attachments: metadataOnlyTeamAttachments(ev.payload.attachments),
              },
            }
          : ev
      return {
        ...sanitizedEvent,
        actorName,
        actorSlug: actorAttr.slug,
        actorMention: actorAttr.mention,
        summary: formatTeamEventSummary(ev, currentNameById),
        rendered: formatted.rendered,
        ...(ev.type === 'message.posted' ? { projectedText: formatted.returnedContent } : {}),
        ...(ev.type === 'message.posted' && ev.payload.mentionAll ? { mentionAll: true } : {}),
        ...(projectedMentions ? { mentions: projectedMentions } : {}),
        ...(replyAuthorAttr
          ? {
              replyToAuthorName: replyAuthorAttr.displayName,
              replyToAuthorSlug: replyAuthorAttr.slug,
              replyToAuthorMention: replyAuthorAttr.mention,
            }
          : {}),
        ...(formatted.truncated
          ? {
              truncated: true,
              totalChars: formatted.totalChars,
              nextOffset: formatted.nextOffset,
            }
          : {}),
      }
    })
    return {
      ok: true,
      teamId: batch.teamId,
      events: projectedEvents,
      previousHighWaterMark: batch.previousHighWaterMark,
      highWaterMark: batch.highWaterMark,
      latestSeq: batch.latestSeq,
      hasMore: batch.hasMore,
    }
  }

  async function getTeamEventForTool(input: {
    botId: string
    seq: number
    offset?: number
    maxChars?: number
  }): Promise<GetTeamEventToolResult> {
    if (closed) {
      return { ok: false, code: 'degraded', reason: 'Bots service has shut down.' }
    }
    const store = tryEnsureDb()
    if (!store) {
      return { ok: false, code: 'degraded', reason: 'Bots database is unavailable (degraded mode).' }
    }
    const allBots = store.listBots()
    const teamId = resolveBotTeamId(input.botId, allBots)
    if (!teamId) {
      return { ok: false, code: 'not_found', reason: `Bot "${input.botId}" does not exist.` }
    }
    const ev = store.getTeamEvent(teamId, input.seq)
    if (!ev) {
      return {
        ok: false,
        code: 'not_found',
        reason: `Team event #${input.seq} was not found in team ${teamId}.`,
      }
    }
    const currentNameById = new Map(allBots.map((b) => [b.id, b.name]))
    const maxChars = clampTeamEventMaxChars(input.maxChars)
    const offset =
      typeof input.offset === 'number' && Number.isSafeInteger(input.offset) && input.offset >= 0
        ? input.offset
        : 0
    const formatted = formatTeamEventForReadTool(ev, currentNameById, { offset, maxChars })
    const actorName = actorNameForTeamEvent(ev, currentNameById)
    const actorAttr = resolveTeamMemberAttribution(ev.actorBotId, actorName, currentNameById)

    const sanitizedEvent: BotTeamEvent =
      ev.type === 'message.posted' && ev.payload.attachments?.length
        ? {
            ...ev,
            payload: {
              ...ev.payload,
              attachments: metadataOnlyTeamAttachments(ev.payload.attachments),
            },
          }
        : ev

    const replyAuthorAttr =
      ev.type === 'message.posted' && ev.payload.replyToAuthorBotId
        ? resolveTeamMemberAttribution(
            ev.payload.replyToAuthorBotId,
            ev.payload.replyToAuthorNameAtSend ?? ev.payload.replyToAuthorBotId,
            currentNameById,
          )
        : undefined
    const extra =
      ev.type === 'message.posted'
        ? {
            ...(ev.payload.mentionAll ? { mentionAll: true } : {}),
            mentions: resolveTeamEventMentionsForDisplay(ev.payload).map((m) => {
              const attr = resolveTeamMemberAttribution(m.botId, m.nameAtSend, currentNameById)
              return {
                ...m,
                slug: attr.slug,
                mention: attr.mention,
                displayName: attr.displayName,
              }
            }),
            ...(ev.payload.replyToSeq !== undefined ? { replyToSeq: ev.payload.replyToSeq } : {}),
            ...(ev.payload.replyToAuthorBotId ? { replyToAuthorBotId: ev.payload.replyToAuthorBotId } : {}),
            ...(replyAuthorAttr
              ? {
                  replyToAuthorName: replyAuthorAttr.displayName,
                  replyToAuthorSlug: replyAuthorAttr.slug,
                  replyToAuthorMention: replyAuthorAttr.mention,
                }
              : {}),
            ...(ev.payload.replyToPreview ? { replyToPreview: ev.payload.replyToPreview } : {}),
            ...(ev.payload.attachments?.length
              ? { attachments: metadataOnlyTeamAttachments(ev.payload.attachments) }
              : {}),
          }
        : {}

    return {
      ok: true,
      teamId,
      seq: ev.seq,
      type: ev.type,
      at: ev.at,
      actorBotId: ev.actorBotId,
      actorName,
      actorSlug: actorAttr.slug,
      actorMention: actorAttr.mention,
      event: sanitizedEvent,
      rendered: formatted.rendered,
      content: formatted.returnedContent,
      offset: formatted.offset,
      maxChars,
      totalChars: formatted.totalChars,
      returnedChars: formatted.returnedChars,
      truncated: formatted.truncated,
      hasMore: formatted.hasMore,
      nextOffset: formatted.nextOffset,
      ...extra,
    }
  }

  async function searchTeamForTool(input: {
    botId: string
    query?: string
    types?: readonly BotTeamEventType[]
    actor?: string
    mention?: string
    replyToSeq?: number
    afterSeq?: number
    beforeSeq?: number
    limit?: number
  }): Promise<SearchTeamToolResult> {
    if (closed) {
      return { ok: false, code: 'degraded', reason: 'Bots service has shut down.' }
    }
    const store = tryEnsureDb()
    if (!store) {
      return { ok: false, code: 'degraded', reason: 'Bots database is unavailable (degraded mode).' }
    }
    const allBots = store.listBots()
    const teamId = resolveBotTeamId(input.botId, allBots)
    if (!teamId) {
      return { ok: false, code: 'not_found', reason: `Bot "${input.botId}" does not exist.` }
    }
    const teamMembers = listTeamMembers(teamId, allBots)
    const currentNameById = new Map(allBots.map((b) => [b.id, b.name]))

    const resolveFilterMember = (raw: string | undefined): { botId?: string; raw?: string } => {
      const trimmed = raw?.trim() ?? ''
      if (!trimmed) return {}
      const parsed = parseBotTargetInput(trimmed)
      if (parsed.ok) {
        const matched = matchBotCandidatesByRef(parsed.value, teamMembers, { allowDisplayName: true })
        if (matched.status === 'matched') {
          return { botId: matched.bot.id, raw: trimmed }
        }
      }
      return { raw: trimmed }
    }

    const actorFilter = resolveFilterMember(input.actor)
    const mentionAllOnly = isTeamBroadcastAllToken(input.mention)
    const mentionFilter = mentionAllOnly ? {} : resolveFilterMember(input.mention)

    const rawHits = store.searchTeamEvents(teamId, {
      query: input.query,
      types: input.types,
      actorBotId: actorFilter.botId,
      actorRaw: actorFilter.raw,
      mentionBotId: mentionFilter.botId,
      mentionRaw: mentionFilter.raw,
      ...(mentionAllOnly ? { mentionAllOnly: true } : {}),
      replyToSeq: input.replyToSeq,
      afterSeq: input.afterSeq,
      beforeSeq: input.beforeSeq,
      limit: input.limit,
      currentNameById,
    })

    const hits: SearchTeamToolHit[] = rawHits.map(({ event: ev, rank, excerpt }) => {
      const actorName = actorNameForTeamEvent(ev, currentNameById)
      const actorAttr = resolveTeamMemberAttribution(ev.actorBotId, actorName, currentNameById)
      const replyAuthorAttr =
        ev.type === 'message.posted' && ev.payload.replyToAuthorBotId
          ? resolveTeamMemberAttribution(
              ev.payload.replyToAuthorBotId,
              ev.payload.replyToAuthorNameAtSend ?? ev.payload.replyToAuthorBotId,
              currentNameById,
            )
          : undefined
      const sanitizedEvent: BotTeamEvent =
        ev.type === 'message.posted' && ev.payload.attachments?.length
          ? {
              ...ev,
              payload: {
                ...ev.payload,
                attachments: metadataOnlyTeamAttachments(ev.payload.attachments),
              },
            }
          : ev
      return {
        seq: ev.seq,
        type: ev.type,
        at: ev.at,
        actorBotId: ev.actorBotId,
        actorName,
        actorSlug: actorAttr.slug,
        actorMention: actorAttr.mention,
        rank,
        excerpt,
        summary: formatTeamEventSummary(ev, currentNameById),
        ...(ev.type === 'message.posted'
          ? {
              ...(ev.payload.mentionAll ? { mentionAll: true } : {}),
              ...(ev.payload.replyToSeq !== undefined ? { replyToSeq: ev.payload.replyToSeq } : {}),
              ...(ev.payload.replyToAuthorBotId ? { replyToAuthorBotId: ev.payload.replyToAuthorBotId } : {}),
              ...(replyAuthorAttr
                ? {
                    replyToAuthorName: replyAuthorAttr.displayName,
                    replyToAuthorSlug: replyAuthorAttr.slug,
                    replyToAuthorMention: replyAuthorAttr.mention,
                  }
                : {}),
              mentions: resolveTeamEventMentionsForDisplay(ev.payload).map((m) => {
                const attr = resolveTeamMemberAttribution(m.botId, m.nameAtSend, currentNameById)
                return {
                  ...m,
                  slug: attr.slug,
                  mention: attr.mention,
                  displayName: attr.displayName,
                }
              }),
              ...(ev.payload.attachments?.length
                ? { attachments: metadataOnlyTeamAttachments(ev.payload.attachments) }
                : {}),
            }
          : {}),
        event: sanitizedEvent,
      }
    })

    return {
      ok: true,
      teamId,
      hits,
      totalReturned: hits.length,
    }
  }

  function buildCrossBotQuoteFromSenderMessage(input: {
    store: BotsDb
    allBots: readonly BotRecord[]
    senderRecord: BotRecord
    quotedMessageId: unknown
  }): { ok: true; quote: MessageQuote; quotedMessageId: number } | { ok: false; code: 'invalid_args'; reason: string } {
    const rawId = input.quotedMessageId
    if (typeof rawId !== 'number' || !Number.isSafeInteger(rawId) || rawId <= 0) {
      return {
        ok: false,
        code: 'invalid_args',
        reason: 'Invalid quotedMessageId: provide a positive integer message ID from your own transcript.',
      }
    }

    const latestId = input.store.getLatestMessageId(input.senderRecord.id)
    if (latestId === null || rawId > latestId) {
      return {
        ok: false,
        code: 'invalid_args',
        reason: `Quoted message #${rawId} does not exist in your transcript (quotedMessageId must reference an existing earlier message in your own transcript).`,
      }
    }

    const persisted = input.store.getPersistedMessageItem(input.senderRecord.id, rawId)
    if (!persisted) {
      return {
        ok: false,
        code: 'invalid_args',
        reason: `Quoted message #${rawId} was not found in your transcript (quotedMessageId must reference an earlier message in your own transcript).`,
      }
    }

    const item = persisted.item
    if (item.kind === 'tool' || item.kind === 'approval' || item.kind === 'notice' || item.kind === 'notification') {
      return {
        ok: false,
        code: 'invalid_args',
        reason: `Message #${rawId} (${item.kind}) cannot be quoted. Only user and bot chat messages with text or attachments can be quoted.`,
      }
    }
    if (item.kind === 'user' && item.origin?.kind === 'system') {
      return {
        ok: false,
        code: 'invalid_args',
        reason: `Message #${rawId} is a system message and cannot be quoted.`,
      }
    }

    const rawText = item.text.trim()
    const rawAttachments = 'attachments' in item ? item.attachments : undefined
    const rawContent = rawText || formatAttachmentSummaryPreview(rawAttachments, 240)
    const excerpt = makeQuoteExcerpt(rawContent, 240)
    if (!excerpt) {
      return {
        ok: false,
        code: 'invalid_args',
        reason: `Message #${rawId} has no quotable text or attachment content.`,
      }
    }

    let author: 'user' | 'bot'
    let authorBotId: string | undefined
    let authorBotName: string | undefined

    if (item.kind === 'user') {
      if (item.origin?.kind === 'bot') {
        author = 'bot'
        const originBotId = item.origin.botId
        authorBotId = originBotId
        const liveAuthor = input.allBots.find((b) => b.id === originBotId)
        authorBotName = liveAuthor?.name?.trim() || item.origin.botName?.trim() || originBotId
      } else {
        author = 'user'
      }
    } else {
      author = 'bot'
      authorBotId = input.senderRecord.id
      authorBotName = input.senderRecord.name.trim() || input.senderRecord.id
    }

    const senderName = input.senderRecord.name.trim() || input.senderRecord.id
    const quote: MessageQuote = {
      messageId: String(persisted.id),
      author,
      excerpt,
      sourceBotId: input.senderRecord.id,
      sourceBotName: senderName,
      ...(author === 'bot' && authorBotId ? { authorBotId } : {}),
      ...(author === 'bot' && authorBotName ? { authorBotName } : {}),
    }

    return { ok: true, quote, quotedMessageId: persisted.id }
  }

  async function deliverResolvedBotMessage(input: {
    store: BotsDb
    senderRecord: BotRecord
    target: BotRecord
    text: string
    attachments?: readonly unknown[]
    quote?: MessageQuote
    quotedMessageId?: number
    teamId: string | null
    resolvedMention: BotTeamMention | null
    attachmentAuditLabel: string
    allowDirectContinuation?: boolean
    activeChainOverride?: MessageChainMeta | null
    senderLineageOverride?: BotTurnLineage | null
    outgoingToolName?: OutgoingBotMessageToolName
    directKind?: DirectBotMessageKind
    inboundReplyTo?: DirectBotMessageReplyTo
    outgoingReplyTo?: DirectBotMessageReplyTo
    toolCallId?: string
  }): Promise<DispatchBotMessageResult> {
    const { store, senderRecord, target, teamId, resolvedMention } = input
    const senderBotId = senderRecord.id
    const resolvedTargetBotId = target.id
    const senderName = senderRecord.name
    const senderLive = resolvedLive.get(senderBotId)
    const activeChain = input.activeChainOverride !== undefined ? input.activeChainOverride : (senderLive?.activeChain ?? null)
    const senderHomeDir = senderLive?.homeDir ?? botHomeDir(senderBotId)
    const allowDirectContinuation = input.allowDirectContinuation ?? teamId === null

    let validatedAttachments: Awaited<ReturnType<typeof validateAndResolveBotAttachmentInputs>> | null = null
    let estimatedAttachmentText = ''
    if (input.attachments && input.attachments.length > 0) {
      validatedAttachments = await validateAndResolveBotAttachmentInputs({
        callerBotId: senderBotId,
        callerHomeDir: senderHomeDir,
        store,
        items: input.attachments,
        requireFileOnDiskForId: true,
      })
      if (!validatedAttachments.ok) {
        return {
          ok: false,
          code: 'invalid_args',
          reason: validatedAttachments.error,
        }
      }
      estimatedAttachmentText = await estimateValidatedAttachmentsPromptText(validatedAttachments.items)
    }

    const quoteExcerptEstimate = input.quote?.excerpt ?? ''
    const dryRunTokens = estimatePromptTokens(
      [estimatedAttachmentText, quoteExcerptEstimate, input.text].filter(Boolean).join('\n'),
    )

    // Dry-run guard checks before hydrating target so refused messages never wake it or consume budget.
    const dryRun = communicationGuard.evaluate({
      senderBotId,
      targetBotId: resolvedTargetBotId,
      activeChain,
      estimatedTokens: dryRunTokens,
      originKind: 'bot',
      allowDirectContinuation,
    })
    if (!dryRun.allowed) {
      return {
        ok: false,
        code: dryRun.code,
        reason: dryRun.reason,
      }
    }

    const targetIsCliBot = target.backend === 'cli-agent'
    let targetHomeDir: string
    let targetModelSupportsImages: boolean
    let targetLive: LiveBotSession | null = null
    if (target.disabled) {
      // Zero-spawn queueing for disabled DM recipients: validate model/harness via lightweight
      // `resolveModelForRecord` without hydrating or spawning a live Pi/CLI session.
      const { models, defaultModel, cliHarnesses } = await currentModels()
      const resolvedModel = resolveModelForRecord(target, models, defaultModel, cliHarnesses)
      if (!resolvedModel) {
        if (targetIsCliBot) {
          const avail = resolveCliHarnessInfoForRecord(target, cliHarnesses)
          return {
            ok: false,
            code: 'no_model',
            reason:
              avail.reason ??
              `Target CLI-backed bot "${target.name}" cannot run because ${cliBotHarnessDisplayName(target.cliHarnessId)} is unavailable.`,
          }
        }
        return {
          ok: false,
          code: 'no_model',
          reason: `Target bot "${target.name}" has no AI model configured.`,
        }
      }
      targetHomeDir = botHomeDir(resolvedTargetBotId)
      targetModelSupportsImages = targetIsCliBot ? false : Boolean(resolvedModel.images)
    } else {
      targetLive = await ensureLiveSession(resolvedTargetBotId)
      if (!targetLive.handle.model) {
        if (targetIsCliBot) {
          const harnesses = await cliBackendRegistry.listHarnesses()
          const avail = resolveCliHarnessInfoForRecord(target, harnesses)
          return {
            ok: false,
            code: 'no_model',
            reason:
              avail.reason ??
              `Target CLI-backed bot "${target.name}" cannot run because ${cliBotHarnessDisplayName(target.cliHarnessId)} is unavailable.`,
          }
        }
        return {
          ok: false,
          code: 'no_model',
          reason: `Target bot "${target.name}" has no AI model configured.`,
        }
      }
      targetHomeDir = targetLive.homeDir
      targetModelSupportsImages = targetIsCliBot ? false : Boolean(targetLive.handle.model.images)
    }

    // Fail fast if durable inbox storage (`opengit.sqlite`) is degraded before modifying recipient attachments.
    if (!inboxQueues.getCore()) {
      return {
        ok: false,
        code: 'invalid_args',
        reason: 'opengit database is unavailable (degraded mode, writes disabled).',
      }
    }

    const startedAt = now()
    let prepared: Awaited<ReturnType<typeof prepareAttachmentsForRecipient>> | null = null
    if (validatedAttachments?.ok && validatedAttachments.items.length > 0) {
      try {
        prepared = await prepareAttachmentsForRecipient({
          recipientBotId: resolvedTargetBotId,
          recipientHomeDir: targetHomeDir,
          store,
          items: validatedAttachments.items,
          modelSupportsImages: targetModelSupportsImages,
          forceStoreExternalPaths: targetIsCliBot,
          cliBackend: targetIsCliBot,
          skipModelMaterialization: true,
          prepareImageForModel:
            targetIsCliBot || !targetLive
              ? undefined
              : targetLive.handle.prepareImageForModel
                ? (filePath) => targetLive!.handle.prepareImageForModel!(filePath)
                : undefined,
          prepareAttachments:
            targetIsCliBot || !targetLive ? undefined : (atts) => targetLive!.handle.prepareAttachments(atts),
          mediaRegistry,
          thumbnailGenerator: options.thumbnailGenerator,
          now,
        })
      } catch (error) {
        return {
          ok: false,
          code: 'invalid_args',
          reason: error instanceof Error ? error.message : String(error),
        }
      }
    }

    const attachmentEstimate = [prepared?.manifestText ?? '', estimatedAttachmentText, quoteExcerptEstimate]
      .filter(Boolean)
      .join('\n')
    const finalEstimatedTokens = estimatePromptTokens(
      attachmentEstimate ? `${attachmentEstimate}\n${input.text}` : input.text,
    )

    const committed = communicationGuard.checkAndRecordCall({
      senderBotId,
      targetBotId: resolvedTargetBotId,
      activeChain,
      estimatedTokens: finalEstimatedTokens,
      originKind: 'bot',
      allowDirectContinuation,
    })
    if (!committed.allowed) {
      if (prepared?.newlyCreatedRecords.length) {
        cleanupUnlinkedAttachments(
          resolvedTargetBotId,
          prepared.newlyCreatedRecords.map((r) => r.id),
        )
      }
      return {
        ok: false,
        code: committed.code,
        reason: committed.reason,
      }
    }

    const effectiveDirectKind: DirectBotMessageKind | undefined =
      teamId === null
        ? (input.directKind ??
            (input.outgoingToolName === 'respond_to_message'
              ? 'reply'
              : input.outgoingToolName === 'message_bot'
                ? 'request'
                : undefined))
        : undefined
    const isDirectReply = teamId === null && effectiveDirectKind === 'reply'
    const inboundReplyTo = isDirectReply
      ? parseDirectBotMessageReplyTo({
          ...(input.inboundReplyTo?.messageId ? { messageId: input.inboundReplyTo.messageId } : {}),
          chainId: input.inboundReplyTo?.chainId ?? committed.nextChain.chainId,
        })
      : undefined
    const outgoingReplyTo = isDirectReply
      ? parseDirectBotMessageReplyTo({
          ...(input.outgoingReplyTo?.messageId ? { messageId: input.outgoingReplyTo.messageId } : {}),
          chainId: input.outgoingReplyTo?.chainId ?? committed.nextChain.chainId,
        })
      : undefined
    const origin: MessageOrigin = {
      kind: 'bot',
      botId: senderBotId,
      botName: senderName,
      ...(effectiveDirectKind ? { directKind: effectiveDirectKind } : {}),
      ...(inboundReplyTo ? { replyTo: inboundReplyTo } : {}),
    }
    const trimmed = input.text.trim()

    const newlyCreatedIdSet = new Set(prepared ? prepared.newlyCreatedRecords.map((r) => r.id) : [])

    if (prepared && prepared.newlyCreatedRecords.length > 0) {
      broadcastAttachments(resolvedTargetBotId)
      for (const attRecord of prepared.newlyCreatedRecords) {
        options.eventBus?.publish('attachment.added', {
          botId: resolvedTargetBotId,
          attachment: toAttachmentSummary(attRecord),
        })
        if (attRecord.kind === 'document' || attRecord.kind === 'text' || attRecord.kind === 'file') {
          runBackgroundExtraction(resolvedTargetBotId, attRecord)
        }
      }
    }

    // Build structured durable attachment refs (no base64 or inline document text).
    const inboxAttachmentRefs: BotInboxAttachmentRef[] = []
    const teamAttachments: BotTeamAttachmentMeta[] = []
    if (validatedAttachments?.ok && prepared) {
      let storedIdx = 0
      for (let idx = 0; idx < validatedAttachments.items.length; idx++) {
        const item = validatedAttachments.items[idx]
        const wasStored = prepared.effectiveStoredFlags[idx] ?? item.store
        if (wasStored) {
          const rec = prepared.storedRecords[storedIdx++]
          if (!rec) continue
          const newlyCreated = newlyCreatedIdSet.has(rec.id)
          const fallbackDesc =
            !rec.imageDescription.trim() && item.sourceRecord?.imageDescription.trim()
              ? item.sourceRecord.imageDescription.trim()
              : undefined
          inboxAttachmentRefs.push({
            mode: 'stored',
            attachmentId: rec.id,
            ...(item.displayName !== rec.originalName ? { displayName: item.displayName } : {}),
            ...(newlyCreated ? { newlyCreated: true } : {}),
            ...(rec.kind === 'image' && newlyCreated ? { needsImageDescription: true } : {}),
            ...(fallbackDesc ? { fallbackImageDescription: fallbackDesc } : {}),
          })
          teamAttachments.push({
            name: item.displayName,
            kind: rec.kind,
            attachmentId: rec.id,
          })
        } else {
          inboxAttachmentRefs.push({
            mode: 'path-only',
            name: item.displayName,
            path: item.sourcePath,
            mimeType: item.mimeType,
            sizeBytes: item.sizeBytes,
            kind: item.kind,
            ...(item.sourceRecord?.imageDescription.trim()
              ? { imageDescription: item.sourceRecord.imageDescription.trim() }
              : {}),
          })
          teamAttachments.push({
            name: item.displayName,
            kind: item.kind,
          })
        }
      }
    }

    const senderLineage =
      input.senderLineageOverride !== undefined
        ? input.senderLineageOverride
        : (resolvedLive.get(senderBotId)?.activeLineage ?? null)
    const messageLineage = createChildQueuedLineage({
      parent: senderLineage,
      parentBotId: senderBotId,
      parentBotName: senderName,
      causeKind: 'bot_message',
      causeRef: sanitizeCauseRef(`chain:${committed.nextChain.chainId}/from:${senderBotId}`),
      fallbackTriggerKind: 'system',
      now: now(),
    })

    // Only `message_bot` direct requests and team mentions create durable wait tasks.
    // `respond_to_message` replies complete the original wait task without creating a reciprocal wait task.
    const shouldCreateDirectWait =
      teamId === null && input.outgoingToolName === 'message_bot' && !isDirectReply
    const waitTaskId =
      (teamId && resolvedMention) || shouldCreateDirectWait
        ? generateUuidV7()
        : undefined
    const rawWaitSummary =
      trimmed ||
      (prepared && prepared.shown.length > 0
        ? `${prepared.shown.length} ${prepared.shown.length === 1 ? 'attachment' : 'attachments'}`
        : '')
    const safeWaitSummary =
      sanitizeBotTaskDisplayText(redact(rawWaitSummary), 120) ||
      (teamId
        ? `Mentioned ${target.name || target.id} in team`
        : `Messaged ${target.name || target.id}`)

    const inboxItem: BotInboxItem = {
      version: BOT_INBOX_PAYLOAD_VERSION,
      botId: resolvedTargetBotId,
      kind: 'bot',
      text: trimmed,
      ...(input.quote ? { quote: input.quote } : {}),
      origin,
      chain: committed.nextChain,
      lineage: messageLineage,
      ...(waitTaskId ? { waitTaskId } : {}),
      ...(inboxAttachmentRefs.length > 0 ? { attachments: inboxAttachmentRefs } : {}),
      createdAt: now(),
    }

    let appendedTeamEvent: Extract<BotTeamEvent, { type: 'message.posted' }> | null = null
    let reservedOutgoingId: number | undefined
    clearAllIdleTimers(resolvedTargetBotId)
    let delivery: { queued: boolean; inboxId: string; messageId?: string }
    try {
      delivery = await enqueueInboxItemAndMaybeDispatch(resolvedTargetBotId, inboxItem, {
        allowQueueWhenBusy: true,
        onEnqueued:
          teamId && resolvedMention
            ? (inboxId) => {
                // Delivery accepted: append immutable `message.posted` event to team stream.
                // Note: posting does NOT advance the sender's high-water mark cursor.
                const eventAt = now()
                const sourceTurnId = senderLineage?.turnId ?? null
                const posted = store.appendTeamEvent({
                  teamId,
                  type: 'message.posted',
                  actorBotId: senderBotId,
                  payload: {
                    senderBotId,
                    senderNameAtSend: senderName,
                    recipientBotId: target.id,
                    mentions: [resolvedMention],
                    text: trimmed,
                    ...(teamAttachments.length > 0 ? { attachments: teamAttachments } : {}),
                    ...(sourceTurnId ? { sourceTurnId } : {}),
                    chainId: committed.nextChain.chainId,
                    hops: committed.nextChain.hops,
                  },
                  at: eventAt,
                })
                appendedTeamEvent = posted
                if (waitTaskId) {
                  store.createWaitTask({
                    id: waitTaskId,
                    ownerBotId: senderBotId,
                    kind: 'team_wait',
                    targetBotId: target.id,
                    targetBotName: target.name || target.id,
                    teamId,
                    teamSeq: posted.seq,
                    targetInboxId: inboxId,
                    chainId: committed.nextChain.chainId,
                    traceId: messageLineage.traceId,
                    parentTurnId: sourceTurnId,
                    summary: safeWaitSummary,
                    status: 'queued',
                    createdAt: eventAt,
                  })
                  notifyWaitTasksChanged(senderBotId, 'wait_created')
                }
                emitTeamEvent(posted)
                broadcastList()
                return {
                  ...inboxItem,
                  origin: {
                    kind: 'bot',
                    botId: senderBotId,
                    botName: senderName,
                    teamId,
                    teamSeq: posted.seq,
                  },
                }
              }
            : teamId === null && input.outgoingToolName
              ? (inboxId) => {
                  reservedOutgoingId = store.reserveMessageId()
                  const senderMessageId = String(reservedOutgoingId)
                  if (waitTaskId) {
                    const createdAt = now()
                    store.createWaitTask({
                      id: waitTaskId,
                      ownerBotId: senderBotId,
                      kind: 'direct_wait',
                      targetBotId: target.id,
                      targetBotName: target.name || target.id,
                      sourceMessageId: senderMessageId,
                      toolCallId: input.toolCallId ?? null,
                      targetInboxId: inboxId,
                      chainId: committed.nextChain.chainId,
                      traceId: messageLineage.traceId,
                      parentTurnId: senderLineage?.turnId ?? null,
                      summary: safeWaitSummary,
                      status: 'queued',
                      createdAt,
                    })
                    notifyWaitTasksChanged(senderBotId, 'wait_created')
                  }
                  return {
                    ...inboxItem,
                    senderMessageId,
                  }
                }
              : undefined,
      })
    } catch (error) {
      if (prepared?.newlyCreatedRecords.length) {
        cleanupUnlinkedAttachments(
          resolvedTargetBotId,
          prepared.newlyCreatedRecords.map((r) => r.id),
        )
      }
      return {
        ok: false,
        code: 'invalid_args',
        reason: error instanceof Error ? error.message : String(error),
      }
    }

    const attachmentNames = prepared?.shown.map((a) => a.name) ?? []
    if (attachmentNames.length > 0) {
      recordActivity({
        scope: 'bot',
        botId: senderBotId,
        repoPath: null,
        at: startedAt,
        label: `Bot (${senderName}): ${input.attachmentAuditLabel}`,
        detail: `to ${target.name} (${target.id}): ${attachmentNames.length} ${attachmentNames.length === 1 ? 'attachment' : 'attachments'} (${attachmentNames.join(', ')})`,
        durationMs: Math.max(0, now() - startedAt),
        ok: true,
        error: '',
      })
    }

    // Persist and broadcast a first-class outgoing direct bot message in the sender's transcript
    // strictly AFTER delivery/queueing has succeeded (never for team posts or failed/refused sends).
    let outgoingMessageId: string | undefined
    if (teamId === null && input.outgoingToolName) {
      const outgoingAt = now()
      const targetRole: OutgoingBotMessageTargetRole =
        target.parentBotId === senderRecord.id
          ? 'sub-bot'
          : senderRecord.parentBotId === target.id
            ? 'parent'
            : 'peer'
      const senderAttachments: AgentAttachmentInfo[] = []
      const senderStoredAttachmentIds: string[] = []
      if (validatedAttachments?.ok && validatedAttachments.items.length > 0) {
        for (const att of validatedAttachments.items) {
          if (att.mode === 'attachmentId' && att.sourceRecord) {
            senderAttachments.push(
              buildAttachmentInfoForRecord(att.sourceRecord, {
                displayName: att.displayName,
                botId: senderBotId,
              }),
            )
            senderStoredAttachmentIds.push(att.sourceRecord.id)
          } else {
            const descriptor: PathOnlyAttachmentDescriptor = {
              name: att.displayName,
              path: att.sourcePath,
              mimeType: att.mimeType,
              sizeBytes: att.sizeBytes,
              kind: att.kind,
            }
            const mediaUrl =
              descriptor.kind === 'image' || descriptor.kind === 'video' || descriptor.kind === 'audio'
                ? mediaRegistry.registerPath(senderBotId, descriptor.path, descriptor.mimeType)
                : undefined
            senderAttachments.push(buildPathOnlyAttachmentInfo(descriptor, { mediaUrl }))
          }
        }
      }
      const deliveryStatus = delivery.queued ? 'queued' : 'delivered'
      const outgoingEvent: Extract<AgentChatEvent, { type: 'outgoing_bot_message' }> = {
        type: 'outgoing_bot_message',
        text: trimmed,
        targetBotId: target.id,
        targetBotName: target.name,
        targetRole,
        deliveryStatus,
        toolName: input.outgoingToolName,
        ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
        ...(effectiveDirectKind ? { directKind: effectiveDirectKind } : {}),
        ...(outgoingReplyTo ? { replyTo: outgoingReplyTo } : {}),
        ...(senderAttachments.length > 0 ? { attachments: senderAttachments } : {}),
        ...(input.quote ? { quote: input.quote } : {}),
        chain: committed.nextChain,
        ...(delivery.messageId ? { recipientMessageId: delivery.messageId } : {}),
        at: outgoingAt,
      }
      const outgoingRowId = reservedOutgoingId ?? store.reserveMessageId()
      const currentSenderLive = resolvedLive.get(senderBotId)
      if (currentSenderLive && !currentSenderLive.disposed) {
        outgoingMessageId = emit(currentSenderLive, outgoingEvent, { reservedMessageId: outgoingRowId })
      } else {
        const outgoingItem: Extract<AgentTranscriptItem, { kind: 'outgoing_bot_message' }> = {
          kind: 'outgoing_bot_message',
          id: String(outgoingRowId),
          text: trimmed,
          targetBotId: target.id,
          targetBotName: target.name,
          targetRole,
          deliveryStatus,
          toolName: input.outgoingToolName,
          ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
          ...(effectiveDirectKind ? { directKind: effectiveDirectKind } : {}),
          ...(outgoingReplyTo ? { replyTo: outgoingReplyTo } : {}),
          ...(senderAttachments.length > 0 ? { attachments: senderAttachments } : {}),
          ...(input.quote ? { quote: input.quote } : {}),
          chain: committed.nextChain,
          ...(delivery.messageId ? { recipientMessageId: delivery.messageId } : {}),
          at: outgoingAt,
        }
        const insertedId = store.insertMessage(senderBotId, outgoingItem, outgoingAt, outgoingRowId)
        outgoingMessageId = String(insertedId)
        if (insertedId !== outgoingRowId) {
          store.updateMessage(insertedId, { ...outgoingItem, id: outgoingMessageId }, outgoingAt)
        }
        const bodyPreview = trimmed || formatAttachmentSummaryPreview(senderAttachments)
        const listPreview = botMessagePreview(
          bodyPreview ? `To ${target.name || target.id}: ${bodyPreview}` : `To ${target.name || target.id}`,
        )
        store.updateBot(senderBotId, {
          ...(listPreview ? { lastMessage: listPreview } : {}),
          lastMessageAt: outgoingAt,
          updatedAt: outgoingAt,
        })
        emitAppEvent('bots:event', {
          botId: senderBotId,
          event: { ...outgoingEvent, messageId: outgoingMessageId, timestamp: outgoingAt },
        })
        broadcastList()
      }
      if (outgoingMessageId && senderStoredAttachmentIds.length > 0) {
        const numericOutId = Number(outgoingMessageId)
        if (Number.isInteger(numericOutId) && numericOutId > 0) {
          store.linkAttachmentsToMessage(senderBotId, senderStoredAttachmentIds, numericOutId)
          broadcastAttachments(senderBotId)
        }
      }
      if (waitTaskId && outgoingMessageId) {
        store.updateWaitTaskSourceMessageId(waitTaskId, outgoingMessageId, outgoingAt)
      }
    }

    return {
      ok: true,
      targetBotId: target.id,
      targetBotName: target.name,
      chain: committed.nextChain,
      queued: delivery.queued,
      ...(delivery.messageId ? { messageId: delivery.messageId } : {}),
      ...(outgoingMessageId ? { outgoingMessageId } : {}),
      ...(input.quotedMessageId !== undefined ? { quotedMessageId: input.quotedMessageId } : {}),
      ...(appendedTeamEvent
        ? {
            teamId: (appendedTeamEvent as Extract<BotTeamEvent, { type: 'message.posted' }>).teamId,
            teamSeq: (appendedTeamEvent as Extract<BotTeamEvent, { type: 'message.posted' }>).seq,
            mentions: (appendedTeamEvent as Extract<BotTeamEvent, { type: 'message.posted' }>).payload.mentions,
          }
        : {}),
      ...(attachmentNames.length > 0 ? { attachmentCount: attachmentNames.length, attachmentNames } : {}),
    }
  }

  /**
   * Direct bot-to-bot messaging (`message_bot`):
   * - Top-level bots (team leaders) may message their direct team members or other top-level peer bots.
   * - Team members (sub-bots) may message their team leader or any external top-level peer bot
   *   (rejects sibling team members with a team hint and foreign sub-bots as not_found).
   * - Never emits team `message.posted` events.
   */
  async function dispatchBotMessage(input: {
    senderBotId: string
    targetBotId: string
    text: string
    attachments?: readonly unknown[]
    quotedMessageId?: number
    toolCallId?: string
  }): Promise<DispatchBotMessageResult> {
    const store = ensureDb()
    const allBots = store.listBots()
    const senderRecord = allBots.find((b) => b.id === input.senderBotId)
    if (!senderRecord) {
      return {
        ok: false,
        code: 'not_found',
        reason: `Sender bot "${input.senderBotId}" does not exist.`,
      }
    }

    const resolvedTarget = resolveBotTarget({
      callerBotId: input.senderBotId,
      ref: input.targetBotId,
      bots: allBots,
      scope: 'direct_message',
    })
    if (!resolvedTarget.ok) {
      return {
        ok: false,
        code:
          resolvedTarget.code === 'self_target'
            ? 'self_message'
            : resolvedTarget.code === 'ambiguous_target'
              ? 'ambiguous_mention'
              : resolvedTarget.code,
        reason: resolvedTarget.reason,
        ...(resolvedTarget.candidates ? { candidates: resolvedTarget.candidates } : {}),
      }
    }
    const target = resolvedTarget.bot

    let resolvedQuote: MessageQuote | undefined
    let resolvedQuotedMessageId: number | undefined
    if (input.quotedMessageId !== undefined) {
      const quoteResult = buildCrossBotQuoteFromSenderMessage({
        store,
        allBots,
        senderRecord,
        quotedMessageId: input.quotedMessageId,
      })
      if (!quoteResult.ok) {
        return {
          ok: false,
          code: quoteResult.code,
          reason: quoteResult.reason,
        }
      }
      resolvedQuote = quoteResult.quote
      resolvedQuotedMessageId = quoteResult.quotedMessageId
    }

    return deliverResolvedBotMessage({
      store,
      senderRecord,
      target,
      text: input.text,
      attachments: input.attachments,
      ...(resolvedQuote ? { quote: resolvedQuote, quotedMessageId: resolvedQuotedMessageId } : {}),
      teamId: null,
      resolvedMention: null,
      attachmentAuditLabel: 'Message bot attachments',
      allowDirectContinuation: true,
      outgoingToolName: 'message_bot',
      directKind: 'request',
      ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
    })
  }

  /**
   * Explicit response tool (`respond_to_message`) for an active direct bot-origin message:
   * - Requires an active, unresponded direct-message context (required for `message_bot` requests, optional for `respond_to_message` replies).
   * - Targets the original direct-message sender automatically (no arbitrary `botId`, no team append).
   * - Either closes silently (`noResponse: true`) or delivers a direct **reply** (`directKind: 'reply'`, structured `replyTo` correlation)
   *   back to the sender with optional response context and no reciprocal `direct_wait` task.
   */
  async function dispatchDirectResponse(input: {
    responderBotId: string
    noResponse?: boolean
    text?: string
    attachments?: readonly unknown[]
    quotedMessageId?: number
    toolCallId?: string
  }): Promise<RespondToMessageResult> {
    const store = ensureDb()
    const live = resolvedLive.get(input.responderBotId)
    const obligation = live && !live.disposed ? live.pendingResponseObligation : null
    if (!obligation) {
      return {
        ok: false,
        code: 'no_obligation',
        reason:
          'No pending direct bot message to respond to on this turn. Use message_bot to start a new direct message.',
      }
    }
    if (obligation.kind === 'team') {
      return {
        ok: false,
        code: 'no_obligation',
        reason: `This turn was triggered by a team message (#${obligation.teamSeq}), not a direct message. Use respond_to_team_message (with text/attachments or { noResponse: true }) instead.`,
      }
    }
    if (obligation.satisfied) {
      return {
        ok: false,
        code: 'already_responded',
        reason:
          'The pending direct bot message on this turn has already been responded to. Use message_bot if you need to send a separate new direct message.',
      }
    }

    if (input.noResponse) {
      obligation.satisfied = true
      obligation.outcome = 'no_response'
      if (obligation.waitTaskId) {
        const closedWait = store.completeWaitTask(obligation.waitTaskId, {
          outcome: 'no_response',
          finishedAt: now(),
        })
        if (closedWait.transitioned && closedWait.record) {
          notifyWaitTasksChanged(closedWait.record.ownerBotId, 'wait_completed')
        }
      }
      return {
        ok: true,
        mode: 'no_response',
        senderBotId: obligation.senderBotId,
        ...(obligation.senderBotName ? { senderBotName: obligation.senderBotName } : {}),
      }
    }

    const allBots = store.listBots()
    const senderRecord = allBots.find((b) => b.id === input.responderBotId)
    if (!senderRecord) {
      return {
        ok: false,
        code: 'not_found',
        reason: `Responder bot "${input.responderBotId}" does not exist.`,
      }
    }
    const target = allBots.find((b) => b.id === obligation.senderBotId)
    if (!target) {
      return {
        ok: false,
        code: 'not_found',
        reason: obligation.required
          ? `Original sender bot "${obligation.senderBotId}" no longer exists. Call respond_to_message with { noResponse: true } to close this turn.`
          : `Original sender bot "${obligation.senderBotId}" no longer exists. Finish this turn normally without replying.`,
      }
    }

    const access = canBotRespondToDirectSender(input.responderBotId, target.id, allBots, {
      activeInboundDirect: true,
    })
    if (!access.allowed) {
      return {
        ok: false,
        code: access.code,
        reason: access.reason,
      }
    }

    let resolvedQuote: MessageQuote | undefined
    let resolvedQuotedMessageId: number | undefined
    if (input.quotedMessageId !== undefined) {
      const quoteResult = buildCrossBotQuoteFromSenderMessage({
        store,
        allBots,
        senderRecord,
        quotedMessageId: input.quotedMessageId,
      })
      if (!quoteResult.ok) {
        return {
          ok: false,
          code: quoteResult.code,
          reason: quoteResult.reason,
        }
      }
      resolvedQuote = quoteResult.quote
      resolvedQuotedMessageId = quoteResult.quotedMessageId
    }

    let replyTargetMessageId = parseSafeReplyMessageId(obligation.senderMessageId)
    if (!replyTargetMessageId && obligation.waitTaskId) {
      replyTargetMessageId = parseSafeReplyMessageId(
        store.getWaitTask(obligation.waitTaskId)?.sourceMessageId ?? undefined,
      )
    }
    const exchangeChainId = obligation.chain?.chainId ?? live?.activeChain?.chainId

    const delivered = await deliverResolvedBotMessage({
      store,
      senderRecord,
      target,
      text: input.text ?? '',
      attachments: input.attachments,
      ...(resolvedQuote ? { quote: resolvedQuote, quotedMessageId: resolvedQuotedMessageId } : {}),
      teamId: null,
      resolvedMention: null,
      attachmentAuditLabel: 'Respond to message attachments',
      allowDirectContinuation: true,
      activeChainOverride: obligation.chain ?? live?.activeChain ?? null,
      senderLineageOverride: obligation.lineage ?? live?.activeLineage ?? null,
      outgoingToolName: 'respond_to_message',
      directKind: 'reply',
      inboundReplyTo: {
        ...(replyTargetMessageId ? { messageId: replyTargetMessageId } : {}),
        ...(exchangeChainId ? { chainId: exchangeChainId } : {}),
      },
      outgoingReplyTo: {
        ...(obligation.inboundMessageId ? { messageId: obligation.inboundMessageId } : {}),
        ...(exchangeChainId ? { chainId: exchangeChainId } : {}),
      },
      ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
    })

    if (!delivered.ok) {
      return {
        ok: false,
        code:
          delivered.code === 'unknown_mention' ||
          delivered.code === 'ambiguous_mention' ||
          delivered.code === 'multiple_recipients'
            ? 'invalid_args'
            : delivered.code,
        reason: delivered.reason,
      }
    }

    obligation.satisfied = true
    obligation.outcome = 'replied'
    if (obligation.waitTaskId) {
      const closedWait = store.completeWaitTask(obligation.waitTaskId, {
        outcome: 'replied',
        finishedAt: now(),
        ...(delivered.messageId ? { targetMessageId: delivered.messageId } : {}),
      })
      if (closedWait.transitioned && closedWait.record) {
        notifyWaitTasksChanged(closedWait.record.ownerBotId, 'wait_completed')
      }
    }
    return {
      ok: true,
      mode: 'replied',
      targetBotId: delivered.targetBotId,
      targetBotName: delivered.targetBotName,
      chain: delivered.chain,
      queued: delivered.queued,
      ...(delivered.messageId ? { messageId: delivered.messageId } : {}),
      ...(delivered.outgoingMessageId ? { outgoingMessageId: delivered.outgoingMessageId } : {}),
      ...(delivered.quotedMessageId !== undefined ? { quotedMessageId: delivered.quotedMessageId } : {}),
      ...(delivered.attachmentCount !== undefined ? { attachmentCount: delivered.attachmentCount } : {}),
      ...(delivered.attachmentNames ? { attachmentNames: delivered.attachmentNames } : {}),
    }
  }

  interface ResolvedTeamPostPlan {
    teamId: string
    senderRecord: BotRecord
    mentions: BotTeamMention[]
    mentionAll: boolean
    wokenRecipients: BotRecord[]
    replySnapshot?: {
      replyToSeq: number
      replyToAuthorBotId: string
      replyToAuthorNameAtSend: string
      replyToPreview: string
    }
  }

  /**
   * Shared multi-target pre-post planner/validator used identically by BOTH `beforeToolCall`
   * policy pre-checks (Pi and CLI MCP bridge) and `dispatchTeamPost`.
   * Zero side effects on failure.
   */
  function validateAndResolveTeamPostPlan(input: {
    store: BotsDb
    senderBotId: string
    text: string
    replyToSeq?: number
  }):
    | { ok: true; plan: ResolvedTeamPostPlan }
    | {
        ok: false
        code:
          | 'not_found'
          | 'invalid_args'
          | 'self_message'
          | 'access_denied'
          | 'unknown_mention'
          | 'ambiguous_mention'
        reason: string
        candidates?: Array<{ botId: string; name: string; handle?: string }>
      } {
    const allBots = input.store.listBots()
    const senderRecord = allBots.find((b) => b.id === input.senderBotId)
    if (!senderRecord) {
      return {
        ok: false,
        code: 'not_found',
        reason: `Sender bot "${input.senderBotId}" does not exist.`,
      }
    }
    const teamId = resolveBotTeamId(input.senderBotId, allBots)
    if (!teamId) {
      return {
        ok: false,
        code: 'not_found',
        reason: `Team for bot "${input.senderBotId}" does not exist.`,
      }
    }
    const teamMembers = listTeamMembers(teamId, allBots)
    const membersById = new Map(teamMembers.map((m) => [m.id, m]))
    const currentNameById = new Map(allBots.map((b) => [b.id, b.name]))

    let replySnapshot: ResolvedTeamPostPlan['replySnapshot']
    let replyRecipient: BotRecord | null = null
    if (input.replyToSeq !== undefined) {
      if (!Number.isSafeInteger(input.replyToSeq) || input.replyToSeq <= 0) {
        return {
          ok: false,
          code: 'invalid_args',
          reason: 'Invalid replyToSeq: provide a positive integer team event seq.',
        }
      }
      const targetEvent = input.store.getTeamEvent(teamId, input.replyToSeq)
      if (!targetEvent) {
        return {
          ok: false,
          code: 'not_found',
          reason: `Team event #${input.replyToSeq} was not found in this team.`,
        }
      }
      if (targetEvent.type !== 'message.posted') {
        return {
          ok: false,
          code: 'invalid_args',
          reason: `Team event #${input.replyToSeq} is a ${targetEvent.type} event; replyToSeq must reference an existing message.posted event.`,
        }
      }
      const projectedReplyText = projectTeamMessageText(
        targetEvent.payload.text,
        targetEvent.payload.mentions,
        currentNameById,
      )
      const authorBotId = targetEvent.payload.senderBotId
      const authorNameAtSend = resolveTeamDisplayName(
        authorBotId,
        targetEvent.payload.senderNameAtSend,
        currentNameById,
      )
      replySnapshot = {
        replyToSeq: targetEvent.seq,
        replyToAuthorBotId: authorBotId,
        replyToAuthorNameAtSend: authorNameAtSend,
        replyToPreview: makeTeamReplyPreview(projectedReplyText, targetEvent.payload.attachments),
      }
      // Wake replied-to author when active in this team and not self; skip silently if self or deleted/left.
      if (authorBotId !== input.senderBotId) {
        const activeAuthor = membersById.get(authorBotId)
        if (activeAuthor) {
          replyRecipient = activeAuthor
        }
      }
    }

    const mentionResult = resolveTeamMessageMentions({
      senderBotId: input.senderBotId,
      text: input.text,
      allBots,
    })
    if (!mentionResult.ok) {
      return {
        ok: false,
        code: mentionResult.code,
        reason: mentionResult.reason,
        ...(mentionResult.candidates ? { candidates: mentionResult.candidates } : {}),
      }
    }

    const wokenRecipients: BotRecord[] = []
    const seenRecipientIds = new Set<string>()
    if (replyRecipient) {
      seenRecipientIds.add(replyRecipient.id)
      wokenRecipients.push(replyRecipient)
    }
    for (const target of mentionResult.targets) {
      if (!seenRecipientIds.has(target.id)) {
        seenRecipientIds.add(target.id)
        wokenRecipients.push(target)
      }
    }

    return {
      ok: true,
      plan: {
        teamId,
        senderRecord,
        mentions: mentionResult.mentions,
        mentionAll: mentionResult.mentionAll,
        wokenRecipients,
        ...(replySnapshot ? { replySnapshot } : {}),
      },
    }
  }

  /**
   * Shared atomic multi-recipient team posting pipeline used by BOTH `post_team_message`
   * and textual/attachment `respond_to_team_message`.
   *
   * - Atomic pre-post validation: zero DB events, inbox items, recipient attachment copies,
   *   wait tasks, guard debits, or wakes on any failure.
   * - Rollback-safe recipient attachment preparation across fan-out recipients.
   * - Zero-recipient posts succeed without waking/obligating any bot or creating wait tasks.
   */
  async function dispatchTeamPost(input: {
    senderBotId: string
    text: string
    attachments?: readonly unknown[]
    replyToSeq?: number
    isResponseTool: boolean
    activeChainOverride?: MessageChainMeta | null
    senderLineageOverride?: BotTurnLineage | null
  }): Promise<PostTeamMessageResult> {
    if (closed) {
      return { ok: false, code: 'degraded', reason: 'Bots service has shut down.' }
    }
    const store = tryEnsureDb()
    if (!store) {
      return { ok: false, code: 'degraded', reason: 'Bots database is unavailable (degraded mode, writes disabled).' }
    }
    if (!inboxQueues.getCore()) {
      return { ok: false, code: 'degraded', reason: 'opengit database is unavailable (degraded mode, writes disabled).' }
    }

    const planned = validateAndResolveTeamPostPlan({
      store,
      senderBotId: input.senderBotId,
      text: input.text,
      replyToSeq: input.replyToSeq,
    })
    if (!planned.ok) {
      return planned
    }

    const { teamId, senderRecord, mentions, mentionAll, wokenRecipients, replySnapshot } = planned.plan
    const senderBotId = senderRecord.id
    const senderName = senderRecord.name
    const senderLive = resolvedLive.get(senderBotId)
    const activeChain =
      input.activeChainOverride !== undefined ? input.activeChainOverride : (senderLive?.activeChain ?? null)
    const senderHomeDir = senderLive?.homeDir ?? botHomeDir(senderBotId)
    const trimmed = input.text.trim()

    // 1. Validate sender attachments without creating recipient copies.
    let validatedAttachments: Awaited<ReturnType<typeof validateAndResolveBotAttachmentInputs>> | null = null
    let estimatedAttachmentText = ''
    if (input.attachments && input.attachments.length > 0) {
      validatedAttachments = await validateAndResolveBotAttachmentInputs({
        callerBotId: senderBotId,
        callerHomeDir: senderHomeDir,
        store,
        items: input.attachments,
        requireFileOnDiskForId: true,
      })
      if (!validatedAttachments.ok) {
        return {
          ok: false,
          code: 'invalid_args',
          reason: validatedAttachments.error,
        }
      }
      estimatedAttachmentText = await estimateValidatedAttachmentsPromptText(validatedAttachments.items)
    }

    // Metadata-only team attachments (never carrying a single recipient's attachmentId).
    const teamAttachments: BotTeamAttachmentMeta[] =
      validatedAttachments?.ok && validatedAttachments.items.length > 0
        ? validatedAttachments.items.map((att) => ({
            name: att.displayName,
            kind: att.kind,
          }))
        : []

    // 2. Dry-run aggregate communication guard across all woken recipients (including fan-out cap).
    const wokenIds = wokenRecipients.map((r) => r.id)
    const dryRunTokensPerTarget = estimatePromptTokens([estimatedAttachmentText, trimmed].filter(Boolean).join('\n'))
    const dryRun = communicationGuard.evaluateBatch({
      senderBotId,
      targetBotIds: wokenIds,
      activeChain,
      estimatedTokensPerTarget: dryRunTokensPerTarget,
      originKind: 'bot',
      allowDirectContinuation: true,
    })
    if (!dryRun.allowed) {
      const noRespHint =
        input.isResponseTool &&
        (dryRun.code === 'depth_cap' || dryRun.code === 'call_budget_exceeded' || dryRun.code === 'token_budget_exceeded')
          ? ' Call respond_to_team_message with { noResponse: true } to close this turn without posting.'
          : ''
      return {
        ok: false,
        code: dryRun.code,
        reason: `${dryRun.reason}${noRespHint}`,
      }
    }

    // 3. Verify EVERY woken recipient has an available AI model / CLI harness BEFORE preparing any recipient copies.
    // Disabled recipients are validated via lightweight `resolveModelForRecord` without spawning a live session.
    const recipientInfoById = new Map<
      string,
      { homeDir: string; modelSupportsImages: boolean; live: LiveBotSession | null }
    >()
    const hasDisabledRecipient = wokenRecipients.some((target) => target.disabled)
    const cachedModelsForDisabled = hasDisabledRecipient ? await currentModels() : null
    for (const target of wokenRecipients) {
      const targetIsCliBot = target.backend === 'cli-agent'
      if (target.disabled) {
        const { models, defaultModel, cliHarnesses } = cachedModelsForDisabled!
        const resolvedModel = resolveModelForRecord(target, models, defaultModel, cliHarnesses)
        if (!resolvedModel) {
          if (targetIsCliBot) {
            const avail = resolveCliHarnessInfoForRecord(target, cliHarnesses)
            return {
              ok: false,
              code: 'no_model',
              reason:
                avail.reason ??
                `Target CLI-backed bot "${target.name}" cannot run because ${cliBotHarnessDisplayName(target.cliHarnessId)} is unavailable.`,
            }
          }
          return {
            ok: false,
            code: 'no_model',
            reason: `Target bot "${target.name}" has no AI model configured.`,
          }
        }
        recipientInfoById.set(target.id, {
          homeDir: botHomeDir(target.id),
          modelSupportsImages: targetIsCliBot ? false : Boolean(resolvedModel.images),
          live: null,
        })
        continue
      }
      let targetLive: LiveBotSession
      try {
        targetLive = await ensureLiveSession(target.id)
      } catch (error) {
        return {
          ok: false,
          code: 'no_model',
          reason: error instanceof Error ? error.message : String(error),
        }
      }
      if (!targetLive.handle.model) {
        if (targetIsCliBot) {
          const harnesses = await cliBackendRegistry.listHarnesses()
          const avail = resolveCliHarnessInfoForRecord(target, harnesses)
          return {
            ok: false,
            code: 'no_model',
            reason:
              avail.reason ??
              `Target CLI-backed bot "${target.name}" cannot run because ${cliBotHarnessDisplayName(target.cliHarnessId)} is unavailable.`,
          }
        }
        return {
          ok: false,
          code: 'no_model',
          reason: `Target bot "${target.name}" has no AI model configured.`,
        }
      }
      recipientInfoById.set(target.id, {
        homeDir: targetLive.homeDir,
        modelSupportsImages: targetIsCliBot ? false : Boolean(targetLive.handle.model?.images),
        live: targetLive,
      })
    }

    // Re-check DB/inbox availability after async awaits before entering commit phase.
    if (closed || !tryEnsureDb() || !inboxQueues.getCore()) {
      return { ok: false, code: 'degraded', reason: 'Database became unavailable before commit.' }
    }

    // 4. Prepare recipient attachments with full cross-recipient rollback on any error.
    const startedAt = now()
    const preparedByRecipientId = new Map<string, Awaited<ReturnType<typeof prepareAttachmentsForRecipient>>>()
    const rollbackAllPrepared = async (): Promise<void> => {
      const cleanups: Array<Promise<void>> = []
      for (const [recipientId, prep] of preparedByRecipientId.entries()) {
        if (prep.newlyCreatedRecords.length > 0) {
          cleanups.push(
            cleanupUnlinkedAttachments(
              recipientId,
              prep.newlyCreatedRecords.map((r) => r.id),
            ),
          )
        }
      }
      if (cleanups.length > 0) {
        await Promise.all(cleanups)
      }
    }

    if (validatedAttachments?.ok && validatedAttachments.items.length > 0 && wokenRecipients.length > 0) {
      for (const target of wokenRecipients) {
        const recipientInfo = recipientInfoById.get(target.id)!
        const targetLive = recipientInfo.live
        const targetIsCliBot = target.backend === 'cli-agent'
        try {
          const prepared = await prepareAttachmentsForRecipient({
            recipientBotId: target.id,
            recipientHomeDir: recipientInfo.homeDir,
            store,
            items: validatedAttachments.items,
            modelSupportsImages: recipientInfo.modelSupportsImages,
            forceStoreExternalPaths: targetIsCliBot,
            cliBackend: targetIsCliBot,
            skipModelMaterialization: true,
            prepareImageForModel:
              targetIsCliBot || !targetLive
                ? undefined
                : targetLive.handle.prepareImageForModel
                  ? (filePath) => targetLive.handle.prepareImageForModel!(filePath)
                  : undefined,
            prepareAttachments:
              targetIsCliBot || !targetLive ? undefined : (atts) => targetLive.handle.prepareAttachments(atts),
            mediaRegistry,
            thumbnailGenerator: options.thumbnailGenerator,
            now,
          })
          preparedByRecipientId.set(target.id, prepared)
        } catch (error) {
          await rollbackAllPrepared()
          return {
            ok: false,
            code: 'invalid_args',
            reason: error instanceof Error ? error.message : String(error),
          }
        }
      }
    }

    // 5. Commit aggregate communication guard debit atomically.
    let maxManifestChars = 0
    let sampleManifest = ''
    for (const prep of preparedByRecipientId.values()) {
      if (prep.manifestText.length > maxManifestChars) {
        maxManifestChars = prep.manifestText.length
        sampleManifest = prep.manifestText
      }
    }
    const finalPerTargetTokens = estimatePromptTokens(
      [sampleManifest, estimatedAttachmentText, trimmed].filter(Boolean).join('\n'),
    )
    const committed = communicationGuard.checkAndRecordBatchCall({
      senderBotId,
      targetBotIds: wokenIds,
      activeChain,
      estimatedTokensPerTarget: finalPerTargetTokens,
      originKind: 'bot',
      allowDirectContinuation: true,
    })
    if (!committed.allowed) {
      await rollbackAllPrepared()
      const noRespHint =
        input.isResponseTool &&
        (committed.code === 'depth_cap' ||
          committed.code === 'call_budget_exceeded' ||
          committed.code === 'token_budget_exceeded')
          ? ' Call respond_to_team_message with { noResponse: true } to close this turn without posting.'
          : ''
      return {
        ok: false,
        code: committed.code,
        reason: `${committed.reason}${noRespHint}`,
      }
    }

    // 6. Append ONE canonical `message.posted` event to the team stream (no `recipientBotId` on v2 events).
    const senderLineage =
      input.senderLineageOverride !== undefined
        ? input.senderLineageOverride
        : (resolvedLive.get(senderBotId)?.activeLineage ?? null)
    const sourceTurnId = senderLineage?.turnId ?? null
    const eventAt = now()
    const posted = store.appendTeamEvent({
      teamId,
      type: 'message.posted',
      actorBotId: senderBotId,
      payload: {
        senderBotId,
        senderNameAtSend: senderName,
        mentions,
        ...(mentionAll ? { mentionAll: true } : {}),
        ...(replySnapshot ? replySnapshot : {}),
        text: trimmed,
        ...(teamAttachments.length > 0 ? { attachments: teamAttachments } : {}),
        ...(sourceTurnId ? { sourceTurnId } : {}),
        ...(committed.chainId ? { chainId: committed.chainId, hops: committed.hops } : {}),
      },
      at: eventAt,
    })
    emitTeamEvent(posted)
    broadcastList()

    // 7. Fan out one durable `bot.inbox` item and one independent `team_wait` per woken recipient.
    const deliveries: TeamDeliveryRecord[] = []
    const partialErrors: Array<{ targetBotId: string; targetBotName: string; reason: string }> = []
    const rawWaitSummary =
      trimmed ||
      (teamAttachments.length > 0
        ? `${teamAttachments.length} ${teamAttachments.length === 1 ? 'attachment' : 'attachments'}`
        : '')
    const attachmentNames = teamAttachments.map((a) => a.name)

    for (const target of wokenRecipients) {
      const recipientChain = committed.nextChainsByTarget.get(target.id)!
      const prepared = preparedByRecipientId.get(target.id)
      const newlyCreatedIdSet = new Set(prepared ? prepared.newlyCreatedRecords.map((r) => r.id) : [])

      const inboxAttachmentRefs: BotInboxAttachmentRef[] = []
      if (validatedAttachments?.ok && prepared) {
        let storedIdx = 0
        for (let idx = 0; idx < validatedAttachments.items.length; idx++) {
          const item = validatedAttachments.items[idx]
          const wasStored = prepared.effectiveStoredFlags[idx] ?? item.store
          if (wasStored) {
            const rec = prepared.storedRecords[storedIdx++]
            if (!rec) continue
            const newlyCreated = newlyCreatedIdSet.has(rec.id)
            const fallbackDesc =
              !rec.imageDescription.trim() && item.sourceRecord?.imageDescription.trim()
                ? item.sourceRecord.imageDescription.trim()
                : undefined
            inboxAttachmentRefs.push({
              mode: 'stored',
              attachmentId: rec.id,
              ...(item.displayName !== rec.originalName ? { displayName: item.displayName } : {}),
              ...(newlyCreated ? { newlyCreated: true } : {}),
              ...(rec.kind === 'image' && newlyCreated ? { needsImageDescription: true } : {}),
              ...(fallbackDesc ? { fallbackImageDescription: fallbackDesc } : {}),
            })
          } else {
            inboxAttachmentRefs.push({
              mode: 'path-only',
              name: item.displayName,
              path: item.sourcePath,
              mimeType: item.mimeType,
              sizeBytes: item.sizeBytes,
              kind: item.kind,
              ...(item.sourceRecord?.imageDescription.trim()
                ? { imageDescription: item.sourceRecord.imageDescription.trim() }
                : {}),
            })
          }
        }
      }

      const messageLineage = createChildQueuedLineage({
        parent: senderLineage,
        parentBotId: senderBotId,
        parentBotName: senderName,
        causeKind: 'bot_message',
        causeRef: sanitizeCauseRef(`team:${teamId}/seq:${posted.seq}/from:${senderBotId}`),
        fallbackTriggerKind: 'system',
        now: now(),
      })
      const waitTaskId = generateUuidV7()
      const safeWaitSummary =
        sanitizeBotTaskDisplayText(redact(rawWaitSummary), 120) ||
        (replySnapshot
          ? `Team reply #${posted.seq} to ${target.name || target.id}`
          : `Mentioned ${target.name || target.id} in team`)

      const inboxItem: BotInboxItem = {
        version: BOT_INBOX_PAYLOAD_VERSION,
        botId: target.id,
        kind: 'bot',
        text: trimmed,
        origin: {
          kind: 'bot',
          botId: senderBotId,
          botName: senderName,
          teamId,
          teamSeq: posted.seq,
          ...(replySnapshot ? { replyToSeq: replySnapshot.replyToSeq } : {}),
        },
        chain: recipientChain,
        lineage: messageLineage,
        waitTaskId,
        ...(inboxAttachmentRefs.length > 0 ? { attachments: inboxAttachmentRefs } : {}),
        createdAt: now(),
      }

      let waitCreated = false
      clearAllIdleTimers(target.id)
      try {
        const delivery = await enqueueInboxItemAndMaybeDispatch(target.id, inboxItem, {
          allowQueueWhenBusy: true,
          onEnqueued: (inboxId) => {
            store.createWaitTask({
              id: waitTaskId,
              ownerBotId: senderBotId,
              kind: 'team_wait',
              targetBotId: target.id,
              targetBotName: target.name || target.id,
              teamId,
              teamSeq: posted.seq,
              targetInboxId: inboxId,
              chainId: recipientChain.chainId,
              traceId: messageLineage.traceId,
              parentTurnId: sourceTurnId,
              summary: safeWaitSummary,
              status: 'queued',
              createdAt: eventAt,
            })
            waitCreated = true
            notifyWaitTasksChanged(senderBotId, 'wait_created')
            return inboxItem
          },
        })

        if (prepared && prepared.newlyCreatedRecords.length > 0) {
          broadcastAttachments(target.id)
          for (const attRecord of prepared.newlyCreatedRecords) {
            options.eventBus?.publish('attachment.added', {
              botId: target.id,
              attachment: toAttachmentSummary(attRecord),
            })
            if (attRecord.kind === 'document' || attRecord.kind === 'text' || attRecord.kind === 'file') {
              runBackgroundExtraction(target.id, attRecord)
            }
          }
        }

        // Track when a team member's team turn woke its team leader so we skip duplicate `team-settle` wakes.
        const currentSenderLive = resolvedLive.get(senderBotId)
        if (currentSenderLive && !currentSenderLive.disposed && senderRecord.parentBotId === target.id) {
          currentSenderLive.activeTurnWokeOwner = true
        }

        deliveries.push({
          targetBotId: target.id,
          targetBotName: target.name || target.id,
          queued: delivery.queued,
          chain: recipientChain,
          ...(delivery.messageId ? { messageId: delivery.messageId } : {}),
          waitTaskId,
        })
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        if (prepared?.newlyCreatedRecords.length) {
          await cleanupUnlinkedAttachments(
            target.id,
            prepared.newlyCreatedRecords.map((r) => r.id),
          )
        }
        if (waitCreated) {
          const failedRes = store.failWaitTask(waitTaskId, {
            reason: sanitizeBotTaskDisplayText(redact(reason), 240) || 'Failed to deliver team message.',
            outcome: 'delivery_failed',
            finishedAt: now(),
          })
          if (failedRes.transitioned && failedRes.record) {
            notifyWaitTasksChanged(failedRes.record.ownerBotId, 'wait_settled')
          }
        }
        partialErrors.push({
          targetBotId: target.id,
          targetBotName: target.name || target.id,
          reason,
        })
      }
    }

    if (attachmentNames.length > 0) {
      const targetDesc =
        deliveries.length > 0
          ? deliveries.map((d) => `${d.targetBotName} (${d.targetBotId})`).join(', ')
          : 'team (no recipients woken)'
      recordActivity({
        scope: 'bot',
        botId: senderBotId,
        repoPath: null,
        at: startedAt,
        label: `Bot (${senderName}): ${input.isResponseTool ? 'Respond to team message attachments' : 'Post team message attachments'}`,
        detail: `to ${targetDesc}: ${attachmentNames.length} ${attachmentNames.length === 1 ? 'attachment' : 'attachments'} (${attachmentNames.join(', ')})`,
        durationMs: Math.max(0, now() - startedAt),
        ok: true,
        error: '',
      })
    }

    return {
      ok: true,
      teamId,
      teamSeq: posted.seq,
      mentions,
      ...(mentionAll ? { mentionAll: true } : {}),
      ...(replySnapshot
        ? {
            replyToSeq: replySnapshot.replyToSeq,
            replyToAuthorBotId: replySnapshot.replyToAuthorBotId,
            replyToAuthorName: replySnapshot.replyToAuthorNameAtSend,
          }
        : {}),
      deliveries,
      ...(attachmentNames.length > 0 ? { attachmentCount: attachmentNames.length, attachmentNames } : {}),
      ...(partialErrors.length > 0 ? { partialErrors } : {}),
    }
  }

  /**
   * Team-only family messaging (`post_team_message`):
   * - Accepts only `text`, optional `attachments`, and optional `replyToSeq`.
   * - Derives recipients exclusively from inline body `@handle` mentions and `replyToSeq` author (deduplicated).
   * - Supports zero-recipient posts as well as multi-mention fan-out with atomic validation.
   */
  async function dispatchTeamMessage(input: {
    senderBotId: string
    text: string
    attachments?: readonly unknown[]
    replyToSeq?: number
  }): Promise<PostTeamMessageResult> {
    return dispatchTeamPost({
      senderBotId: input.senderBotId,
      text: input.text,
      attachments: input.attachments,
      replyToSeq: input.replyToSeq,
      isResponseTool: false,
    })
  }

  /**
   * Mandatory response tool (`respond_to_team_message`) for an active team-triggered turn:
   * - Requires an active, unresponded team-message obligation (`obligation.kind === 'team'`).
   * - Automatically binds `replyToSeq` to the triggering team event `seq` (does not accept `replyToSeq`).
   * - Either closes silently (`noResponse: true`) with zero team events, zero wakes, and zero guard debits,
   *   OR posts a threaded reply through `dispatchTeamPost` waking the triggering author + any inline `@handle`s.
   */
  async function dispatchTeamResponse(input: {
    responderBotId: string
    noResponse?: boolean
    text?: string
    attachments?: readonly unknown[]
    toolCallId?: string
  }): Promise<RespondToTeamMessageResult> {
    if (closed) {
      return { ok: false, code: 'degraded', reason: 'Bots service has shut down.' }
    }
    const store = tryEnsureDb()
    if (!store) {
      return { ok: false, code: 'degraded', reason: 'Bots database is unavailable (degraded mode).' }
    }
    const live = resolvedLive.get(input.responderBotId)
    const obligation = live && !live.disposed ? live.pendingResponseObligation : null
    if (!obligation) {
      return {
        ok: false,
        code: 'no_obligation',
        reason:
          'No pending team message to respond to on this turn. Use post_team_message to post a new message to the team.',
      }
    }
    if (obligation.kind === 'direct') {
      return {
        ok: false,
        code: 'no_obligation',
        reason:
          'This turn was triggered by a direct bot message, not a team message. Use respond_to_message instead.',
      }
    }
    if (obligation.satisfied) {
      return {
        ok: false,
        code: 'already_responded',
        reason: `The pending team message (#${obligation.teamSeq}) on this turn has already been responded to. Use post_team_message to post a separate team message.`,
      }
    }

    const triggerTeamId = obligation.teamId!
    const triggerTeamSeq = obligation.teamSeq!
    const turnId = obligation.lineage?.turnId ?? live?.activeLineage?.turnId

    if (input.noResponse) {
      obligation.satisfied = true
      obligation.outcome = 'no_response'
      if (live && !live.disposed) {
        live.pendingTeamResponseMeta = {
          responded: true,
          mode: 'no_response',
          teamId: triggerTeamId,
          teamSeq: triggerTeamSeq,
          ...(turnId ? { turnId } : {}),
        }
      }
      if (obligation.waitTaskId) {
        const closedWait = store.completeWaitTask(obligation.waitTaskId, {
          outcome: 'no_response',
          finishedAt: now(),
        })
        if (closedWait.transitioned && closedWait.record) {
          notifyWaitTasksChanged(closedWait.record.ownerBotId, 'wait_completed')
        }
      }
      return {
        ok: true,
        mode: 'no_response',
        teamId: triggerTeamId,
        triggerTeamSeq,
        senderBotId: obligation.senderBotId,
        ...(obligation.senderBotName ? { senderBotName: obligation.senderBotName } : {}),
        ...(turnId ? { turnId } : {}),
      }
    }

    const posted = await dispatchTeamPost({
      senderBotId: input.responderBotId,
      text: input.text ?? '',
      attachments: input.attachments,
      replyToSeq: triggerTeamSeq,
      isResponseTool: true,
      activeChainOverride: obligation.chain ?? live?.activeChain ?? null,
      senderLineageOverride: obligation.lineage ?? live?.activeLineage ?? null,
    })

    if (!posted.ok) {
      return posted
    }

    obligation.satisfied = true
    obligation.outcome = 'replied'
    obligation.responseTeamSeq = posted.teamSeq
    if (live && !live.disposed) {
      live.pendingTeamResponseMeta = {
        responded: true,
        mode: 'replied',
        teamId: triggerTeamId,
        teamSeq: triggerTeamSeq,
        responseTeamSeq: posted.teamSeq,
        ...(turnId ? { turnId } : {}),
      }
    }
    if (obligation.waitTaskId) {
      const closedWait = store.completeWaitTask(obligation.waitTaskId, {
        outcome: 'replied',
        responseTeamSeq: posted.teamSeq,
        finishedAt: now(),
      })
      if (closedWait.transitioned && closedWait.record) {
        notifyWaitTasksChanged(closedWait.record.ownerBotId, 'wait_completed')
      }
    }

    return {
      ok: true,
      mode: 'replied',
      teamId: posted.teamId,
      triggerTeamSeq,
      responseTeamSeq: posted.teamSeq,
      mentions: posted.mentions,
      ...(posted.mentionAll ? { mentionAll: true } : {}),
      deliveries: posted.deliveries,
      ...(posted.attachmentCount !== undefined ? { attachmentCount: posted.attachmentCount } : {}),
      ...(posted.attachmentNames ? { attachmentNames: posted.attachmentNames } : {}),
      ...(posted.partialErrors?.length ? { partialErrors: posted.partialErrors } : {}),
      ...(turnId ? { turnId } : {}),
    }
  }

  function tryCoalesceTeamSettleWakeInDurableInbox(
    parentId: string,
    entry: BotInboxTeamSettleItem,
  ): boolean {
    if (closed) return false
    const queuedForParent = inboxQueues
      .peek<BotInboxItem>(BOT_INBOX_QUEUE_NAME, {
        state: 'queued',
        partitionKey: botInboxPartitionKey(parentId),
        limit: 200,
      })
      .filter((msg) => {
        if (!isBotInboxItem(msg.payload)) return false
        const normalized = normalizeBotInboxItem(msg.payload) ?? msg.payload
        return (
          normalized.kind === 'system' &&
          normalized.origin?.kind === 'system' &&
          normalized.origin.source === 'team-settle' &&
          normalized.origin.teamId === parentId
        )
      })

    const existing = queuedForParent[0]
    if (!existing) return false

    const updated = inboxQueues.updateQueuedMessage<BotInboxItem>(BOT_INBOX_QUEUE_NAME, existing.id, (current) => {
      if (!isBotInboxItem(current.payload)) return null
      const normalized = normalizeBotInboxItem(current.payload) ?? current.payload
      if (
        normalized.origin?.kind !== 'system' ||
        normalized.origin.source !== 'team-settle'
      ) {
        return null
      }
      const existingEvents: BotInboxTeamSettleItem[] = Array.isArray(normalized.teamSettleEvents)
        ? [...normalized.teamSettleEvents]
        : typeof normalized.origin.teamSeq === 'number'
          ? [
              {
                teamId: parentId,
                teamSeq: normalized.origin.teamSeq,
                childId: '',
                childName: normalized.origin.label?.replace(/^(?:Team|Channel)\s*·\s*/, '') || 'Team member',
                status: 'completed',
              },
            ]
          : []
      const seenSeqs = new Set(existingEvents.map((e) => e.teamSeq))
      if (!seenSeqs.has(entry.teamSeq)) {
        existingEvents.push(entry)
      }
      const latestSeq = existingEvents.reduce((max, item) => Math.max(max, item.teamSeq), entry.teamSeq)
      const label =
        existingEvents.length === 1
          ? `Team · ${existingEvents[0].childName}`
          : `Team · ${existingEvents.length} updates`
      const text = formatTeamSettleWakeText({
        teamId: parentId,
        teamSeq: latestSeq,
        childId: entry.childId,
        childName: entry.childName,
        status: entry.status,
        responseOutcome: entry.responseOutcome,
        responseTeamSeq: entry.responseTeamSeq,
        coalesced: existingEvents,
      })
      return {
        payload: {
          ...normalized,
          text,
          origin: {
            ...normalized.origin,
            source: 'team-settle',
            label,
            teamId: parentId,
            teamSeq: latestSeq,
          },
          teamSettleEvents: existingEvents,
        },
      }
    })
    if (!updated) return false

    const projected = projectInboxMessageToQueued(parentId, updated, tryEnsureDb())
    emitQueuedEventForBot(parentId, queuedEventFromProjected(projected))
    return true
  }

  /**
   * Wake the team leader via its durable inbox when a team member settles a team turn
   * without already having woken the leader via `message.posted`.
   * Informational only — carries zero `respond_to_team_message` obligation and coalesces
   * duplicate queued `team-settle` wakes in `bot.inbox` while preserving every canonical
   * `bot.turn.settled` event in `bot_team_events`.
   */
  async function dispatchTeamSettleWake(input: {
    childId: string
    childName: string
    parentId: string
    status: 'completed' | 'error'
    teamSeq: number
    responseOutcome?: TeamTurnResponseOutcome | null
    responseTeamSeq?: number | null
    activeChain: MessageChainMeta | null
    childLineage?: BotTurnLineage | null
  }): Promise<void> {
    if (closed || deletingBots.has(input.parentId)) return
    const store = tryEnsureDb()
    if (!store) return
    const parent = store.getBot(input.parentId)
    if (!parent) return

    const settleEntry: BotInboxTeamSettleItem = {
      teamId: input.parentId,
      teamSeq: input.teamSeq,
      childId: input.childId,
      childName: input.childName,
      status: input.status,
      ...(input.responseOutcome !== undefined ? { responseOutcome: input.responseOutcome } : {}),
      ...(input.responseTeamSeq !== undefined ? { responseTeamSeq: input.responseTeamSeq } : {}),
    }

    // Coalesce into an already-queued `team-settle` wake for the leader without adding a duplicate wake turn.
    if (tryCoalesceTeamSettleWakeInDurableInbox(input.parentId, settleEntry)) {
      return
    }

    const wakeText = formatTeamSettleWakeText({
      teamId: input.parentId,
      teamSeq: input.teamSeq,
      childId: input.childId,
      childName: input.childName,
      status: input.status,
      responseOutcome: input.responseOutcome,
      responseTeamSeq: input.responseTeamSeq,
    })

    const estimatedTokens = estimatePromptTokens(wakeText)
    const dryRun = communicationGuard.evaluate({
      senderBotId: input.childId,
      targetBotId: input.parentId,
      activeChain: input.activeChain,
      estimatedTokens,
      originKind: 'system',
      checkTargetBudget: true,
      allowDirectContinuation: false,
    })
    if (!dryRun.allowed) {
      log.warn('team settle wake refused by communication guard', {
        childId: input.childId,
        parentId: input.parentId,
        code: dryRun.code,
        reason: dryRun.reason,
      })
      return
    }

    const parentRecord = tryEnsureDb()?.getBot(input.parentId) ?? null
    if (!parentRecord || isBotUnavailable(input.parentId)) return
    if (parentRecord.disabled) {
      // Zero-spawn queueing for disabled team leaders: validate model/harness via lightweight
      // `resolveModelForRecord` without hydrating or spawning a live Pi/CLI session.
      const { models, defaultModel, cliHarnesses } = await currentModels()
      if (isBotUnavailable(input.parentId)) return
      const resolvedModel = resolveModelForRecord(parentRecord, models, defaultModel, cliHarnesses)
      if (!resolvedModel) return
    } else {
      let parentLive: LiveBotSession
      try {
        parentLive = await ensureLiveSession(input.parentId)
      } catch (error) {
        if (isBotUnavailable(input.parentId) || isBotDisabled(input.parentId)) return
        throw error
      }
      if (!parentLive.handle.model || parentLive.disposed || isBotUnavailable(input.parentId)) return
    }

    // Re-check coalescing after async hydration in case another settle queued while hydrating.
    if (tryCoalesceTeamSettleWakeInDurableInbox(input.parentId, settleEntry)) {
      return
    }

    const committed = communicationGuard.checkAndRecordCall({
      senderBotId: input.childId,
      targetBotId: input.parentId,
      activeChain: input.activeChain,
      estimatedTokens,
      originKind: 'system',
      checkTargetBudget: true,
      allowDirectContinuation: false,
    })
    if (!committed.allowed) {
      log.warn('team settle wake refused on commit', {
        childId: input.childId,
        parentId: input.parentId,
        code: committed.code,
        reason: committed.reason,
      })
      return
    }

    const settleLineage = createChildQueuedLineage({
      parent: input.childLineage ?? null,
      parentBotId: input.childId,
      parentBotName: input.childName,
      causeKind: 'sub_bot_settle',
      causeRef: sanitizeCauseRef(`team:${input.parentId}/seq:${input.teamSeq}/subbot:${input.childId}`),
      fallbackTriggerKind: 'system',
      now: now(),
    })

    if (isBotUnavailable(input.parentId)) return
    const inboxItem: BotInboxItem = {
      version: BOT_INBOX_PAYLOAD_VERSION,
      botId: input.parentId,
      kind: 'system',
      text: wakeText,
      origin: {
        kind: 'system',
        source: 'team-settle',
        label: `Team · ${input.childName}`,
        teamId: input.parentId,
        teamSeq: input.teamSeq,
      },
      chain: committed.nextChain,
      lineage: settleLineage,
      teamSettleEvents: [settleEntry],
      createdAt: now(),
    }
    try {
      await enqueueInboxItemAndMaybeDispatch(input.parentId, inboxItem, {
        allowQueueWhenBusy: true,
      })
    } catch (error) {
      if (isBotUnavailable(input.parentId)) return
      throw error
    }
  }

  function tryCoalesceBackgroundWakeInDurableInbox(
    botId: string,
    items: readonly BotBackgroundWakeItem[],
  ): boolean {
    if (closed || items.length === 0) return false
    const queuedForBot = inboxQueues
      .peek<BotInboxItem>(BOT_INBOX_QUEUE_NAME, {
        state: 'queued',
        partitionKey: botInboxPartitionKey(botId),
        limit: 200,
      })
      .filter(
        (msg) =>
          isBotInboxItem(msg.payload) &&
          msg.payload.kind === 'background-job' &&
          Array.isArray(msg.payload.backgroundJobCompletions),
      )

    const existing = queuedForBot[0]
    if (!existing) return false

    const updated = inboxQueues.updateQueuedMessage<BotInboxItem>(BOT_INBOX_QUEUE_NAME, existing.id, (current) => {
      if (!isBotInboxItem(current.payload) || !Array.isArray(current.payload.backgroundJobCompletions)) {
        return null
      }
      const merged = [...current.payload.backgroundJobCompletions]
      const seen = new Set(merged.map((item) => `${item.jobId}:${item.finishedAt}:${item.state}`))
      for (const item of items) {
        const key = `${item.jobId}:${item.finishedAt}:${item.state}`
        if (!seen.has(key)) {
          seen.add(key)
          merged.push(item)
        }
      }
      const origin: MessageOrigin = {
        kind: 'system',
        source: 'background-job',
        label: merged.length === 1 ? 'Background job' : 'Background jobs',
      }
      const text = formatBackgroundJobWakeMessage(merged)
      const mergedLineage =
        current.payload.lineage ??
        merged.find((item) => item.lineage)?.lineage
      return {
        payload: {
          ...current.payload,
          origin,
          text,
          backgroundJobCompletions: merged,
          ...(mergedLineage
            ? {
                lineage: {
                  ...mergedLineage,
                  causeKind: 'background_job',
                  causeRef: sanitizeCauseRef(
                    merged.length === 1 ? `job:${merged[0].jobId}` : `jobs:${merged.map((m) => m.jobId).join(',')}`,
                  ),
                },
              }
            : {}),
        },
      }
    })
    if (!updated) return false

    const projected = projectInboxMessageToQueued(botId, updated, tryEnsureDb())
    emitQueuedEventForBot(botId, queuedEventFromProjected(projected))
    return true
  }

  /**
   * Deliver one or more coalesced background-command completion wakes to `botId`.
   * Reuses the durable `bot.inbox` queue: starts a run when idle, persists/coalesces
   * durably when mid-run or compacting so restarts never lose completions, and drops
   * cleanly when the target bot no longer exists or has no model configured.
   */
  async function deliverBackgroundJobWake(
    botId: string,
    items: readonly BotBackgroundWakeItem[],
  ): Promise<DeliverBackgroundWakeOutcome> {
    if (closed) {
      return { status: 'dropped_unavailable', reason: 'Bots service has shut down.' }
    }
    const store = tryEnsureDb()
    if (!store) {
      return { status: 'dropped_unavailable', reason: 'Bots database is unavailable (degraded mode).' }
    }
    if (!inboxQueues.getCore()) {
      return { status: 'dropped_unavailable', reason: 'opengit database is unavailable (degraded mode).' }
    }
    const record = store.getBot(botId)
    if (!record) {
      return { status: 'dropped_unknown_bot', reason: `Bot "${botId}" does not exist.` }
    }
    if (items.length === 0) {
      return { status: 'delivered' }
    }

    const { models, defaultModel, cliHarnesses } = await currentModels()
    const resolvedModel = resolveModelForRecord(record, models, defaultModel, cliHarnesses)
    if (!resolvedModel) {
      return {
        status: 'dropped_no_model',
        reason:
          record.backend === 'cli-agent'
            ? (resolveCliHarnessInfoForRecord(record, cliHarnesses).reason ??
              `Bot "${record.name}" CLI harness is unavailable.`)
            : `Bot "${record.name}" has no AI model configured.`,
      }
    }

    if (tryCoalesceBackgroundWakeInDurableInbox(botId, items)) {
      return { status: 'coalesced' }
    }

    const origin: MessageOrigin = {
      kind: 'system',
      source: 'background-job',
      label: items.length === 1 ? 'Background job' : 'Background jobs',
    }
    const text = formatBackgroundJobWakeMessage(items)
    const dedupeSuffix = [...items]
      .map((item) => `${item.jobId}:${item.finishedAt}:${item.state}`)
      .sort()
      .join('|')
    const primaryBgLineage = items.find((item) => item.lineage)?.lineage
    const bgWakeLineage: BotQueuedLineage | undefined = primaryBgLineage
      ? {
          ...primaryBgLineage,
          causeKind: 'background_job',
          causeRef: sanitizeCauseRef(
            items.length === 1 ? `job:${items[0].jobId}` : `jobs:${items.map((i) => i.jobId).join(',')}`,
          ),
        }
      : undefined
    const inboxItem: BotInboxItem = {
      version: BOT_INBOX_PAYLOAD_VERSION,
      botId,
      kind: 'background-job',
      text,
      origin,
      backgroundJobCompletions: [...items],
      ...(bgWakeLineage ? { lineage: bgWakeLineage } : {}),
      createdAt: now(),
    }

    try {
      const delivery = await enqueueInboxItemAndMaybeDispatch(botId, inboxItem, {
        dedupeKey: `bot-inbox-bg:${botId}:${dedupeSuffix}`,
        allowQueueWhenBusy: true,
      })
      return { status: delivery.queued ? 'queued' : 'delivered' }
    } catch (error) {
      return {
        status: 'dropped_unavailable',
        reason: error instanceof Error ? error.message : String(error),
      }
    }
  }

  function tryCoalesceCliAgentWatchWakeInDurableInbox(
    botId: string,
    items: readonly CliAgentWatchWakeItem[],
  ): boolean {
    if (closed || items.length === 0) return false
    const queuedForBot = inboxQueues
      .peek<BotInboxItem>(BOT_INBOX_QUEUE_NAME, {
        state: 'queued',
        partitionKey: botInboxPartitionKey(botId),
        limit: 200,
      })
      .filter(
        (msg) =>
          isBotInboxItem(msg.payload) &&
          msg.payload.kind === 'cli-agent-watch' &&
          Array.isArray(msg.payload.cliAgentWatchEvents),
      )

    const existing = queuedForBot[0]
    if (!existing) return false

    const updated = inboxQueues.updateQueuedMessage<BotInboxItem>(BOT_INBOX_QUEUE_NAME, existing.id, (current) => {
      if (!isBotInboxItem(current.payload) || !Array.isArray(current.payload.cliAgentWatchEvents)) {
        return null
      }
      const merged = [...current.payload.cliAgentWatchEvents]
      const seen = new Set(merged.map((item) => item.watchId))
      for (const item of items) {
        if (!seen.has(item.watchId)) {
          seen.add(item.watchId)
          merged.push(item)
        }
      }
      const origin: MessageOrigin = {
        kind: 'system',
        source: CLI_AGENT_WATCH_ORIGIN_SOURCE,
        label: formatCliAgentWatchOriginLabel(merged),
      }
      const text = formatCliAgentWatchWakeMessage(merged)
      const mergedLineage =
        current.payload.lineage ??
        merged.find((item) => item.lineage)?.lineage
      return {
        payload: {
          ...current.payload,
          origin,
          text,
          cliAgentWatchEvents: merged,
          ...(mergedLineage
            ? {
                lineage: {
                  ...mergedLineage,
                  causeKind: 'cli_agent_watch',
                  causeRef: sanitizeCauseRef(
                    merged.length === 1
                      ? `watch:${merged[0].watchId}/agent:${merged[0].cliAgentId}`
                      : `watches:${merged.map((m) => m.watchId).join(',')}`,
                  ),
                },
              }
            : {}),
        },
      }
    })
    if (!updated) return false

    const projected = projectInboxMessageToQueued(botId, updated, tryEnsureDb())
    emitQueuedEventForBot(botId, queuedEventFromProjected(projected))
    return true
  }

  /**
   * Deliver one or more coalesced CLI agent watch wakes to `botId`.
   * Reuses the durable `bot.inbox` queue: starts a headless run when idle,
   * queues/coalesces durably behind an active turn or compaction so restarts
   * never lose wakes, consumes zero bot-to-bot budget, and drops cleanly when
   * the owning bot was deleted or has no AI model configured.
   */
  async function deliverCliAgentWatchWake(
    botId: string,
    items: readonly CliAgentWatchWakeItem[],
  ): Promise<DeliverBackgroundWakeOutcome> {
    if (closed) {
      return { status: 'dropped_unavailable', reason: 'Bots service has shut down.' }
    }
    const store = tryEnsureDb()
    if (!store) {
      return { status: 'dropped_unavailable', reason: 'Bots database is unavailable (degraded mode).' }
    }
    if (!inboxQueues.getCore()) {
      return { status: 'dropped_unavailable', reason: 'opengit database is unavailable (degraded mode).' }
    }
    const record = store.getBot(botId)
    if (!record) {
      return { status: 'dropped_unknown_bot', reason: `Bot "${botId}" does not exist.` }
    }
    if (items.length === 0) {
      return { status: 'delivered' }
    }

    const { models, defaultModel, cliHarnesses } = await currentModels()
    const resolvedModel = resolveModelForRecord(record, models, defaultModel, cliHarnesses)
    if (!resolvedModel) {
      return {
        status: 'dropped_no_model',
        reason:
          record.backend === 'cli-agent'
            ? (resolveCliHarnessInfoForRecord(record, cliHarnesses).reason ??
              `Bot "${record.name}" CLI harness is unavailable.`)
            : `Bot "${record.name}" has no AI model configured.`,
      }
    }

    if (tryCoalesceCliAgentWatchWakeInDurableInbox(botId, items)) {
      return { status: 'coalesced' }
    }

    const origin: MessageOrigin = {
      kind: 'system',
      source: CLI_AGENT_WATCH_ORIGIN_SOURCE,
      label: formatCliAgentWatchOriginLabel(items),
    }
    const text = formatCliAgentWatchWakeMessage(items)
    const dedupeSuffix = [...items]
      .map((item) => item.watchId)
      .sort()
      .join('|')
    const primaryWatchLineage = items.find((item) => item.lineage)?.lineage
    const watchWakeLineage: BotQueuedLineage | undefined = primaryWatchLineage
      ? {
          ...primaryWatchLineage,
          causeKind: 'cli_agent_watch',
          causeRef: sanitizeCauseRef(
            items.length === 1
              ? `watch:${items[0].watchId}/agent:${items[0].cliAgentId}`
              : `watches:${items.map((i) => i.watchId).join(',')}`,
          ),
        }
      : undefined
    const inboxItem: BotInboxItem = {
      version: BOT_INBOX_PAYLOAD_VERSION,
      botId,
      kind: 'cli-agent-watch',
      text,
      origin,
      cliAgentWatchEvents: [...items],
      ...(watchWakeLineage ? { lineage: watchWakeLineage } : {}),
      createdAt: now(),
    }

    try {
      const delivery = await enqueueInboxItemAndMaybeDispatch(botId, inboxItem, {
        dedupeKey: `bot-inbox-cli-watch:${botId}:${dedupeSuffix}`,
        allowQueueWhenBusy: true,
      })
      return { status: delivery.queued ? 'queued' : 'delivered' }
    } catch (error) {
      return {
        status: 'dropped_unavailable',
        reason: error instanceof Error ? error.message : String(error),
      }
    }
  }

  function mergeTeamCardWakeItems(
    existing: readonly BotTeamCardWakeItem[],
    incoming: readonly BotTeamCardWakeItem[],
  ): BotTeamCardWakeItem[] {
    const byKey = new Map<string, BotTeamCardWakeItem>()
    for (const item of [...existing, ...incoming]) {
      const key = `${item.teamId}:${item.sourceKey}`
      const prev = byKey.get(key)
      if (!prev) {
        byKey.set(key, {
          ...item,
          reasons: mergeCardNotificationReasons(item.reasons),
        })
      } else {
        const mergedReasons = mergeCardNotificationReasons(prev.reasons, item.reasons)
        const strictestChain = selectStrictestChainMeta([prev.chain, item.chain])
        byKey.set(key, {
          ...prev,
          ...item,
          reasons: mergedReasons,
          ...(strictestChain ? { chain: strictestChain } : {}),
          ...(prev.lineage || item.lineage ? { lineage: prev.lineage ?? item.lineage } : {}),
        })
      }
    }
    return [...byKey.values()].sort((a, b) => {
      const seqA = a.teamEventSeq ?? Number.MAX_SAFE_INTEGER
      const seqB = b.teamEventSeq ?? Number.MAX_SAFE_INTEGER
      return seqA - seqB || a.at - b.at || compareBinaryString(a.sourceKey, b.sourceKey)
    })
  }

  function buildTeamCardWakeCauseRef(items: readonly BotTeamCardWakeItem[]): string {
    if (items.length === 1) {
      const first = items[0]
      return `card:${first.cardId}/evt:${first.teamEventSeq ?? first.sourceKey}`
    }
    return `cards:${items.map((i) => `${i.cardId}:${i.teamEventSeq ?? i.sourceKey}`).join(',')}`
  }

  function buildTeamCardWakeDedupeKey(botId: string, items: readonly BotTeamCardWakeItem[]): string {
    const raw = items.map((i) => `${i.teamId}:${i.sourceKey}`).join('|')
    if (raw.length <= 120) {
      return `bot-inbox-team-card-watch:${botId}:${raw}`
    }
    const digest = createHash('sha256').update(raw).digest('hex').slice(0, 32)
    return `bot-inbox-team-card-watch:${botId}:sha256:${digest}`
  }

  function tryCoalesceTeamCardWatchWakeInDurableInbox(
    botId: string,
    items: readonly BotTeamCardWakeItem[],
  ): { coalesced: true; inboxId: string } | { coalesced: false } {
    if (closed || items.length === 0) return { coalesced: false }
    const queuedForBot = inboxQueues
      .peek<BotInboxItem>(BOT_INBOX_QUEUE_NAME, {
        state: 'queued',
        partitionKey: botInboxPartitionKey(botId),
        limit: 200,
      })
      .filter(
        (msg) =>
          isBotInboxItem(msg.payload) &&
          (msg.payload.kind === 'team-card-watch' ||
            msg.payload.kind === 'team-card-mention' ||
            msg.payload.kind === 'team-card-reminder') &&
          Array.isArray(msg.payload.teamCardWatchEvents),
      )

    const existing = queuedForBot[0]
    if (!existing) return { coalesced: false }

    const updated = inboxQueues.updateQueuedMessage<BotInboxItem>(
      BOT_INBOX_QUEUE_NAME,
      existing.id,
      (current) => {
        if (!isBotInboxItem(current.payload) || !Array.isArray(current.payload.teamCardWatchEvents)) {
          return null
        }
        const merged = mergeTeamCardWakeItems(current.payload.teamCardWatchEvents, items)
        if (merged.length === 0) return null
        const wakeMeta = resolveTeamCardWakeMeta(merged)
        const origin: MessageOrigin = {
          kind: 'system',
          source: wakeMeta.originSource,
          label: formatTeamCardWakeOriginLabel(merged),
          teamId: merged[0].teamId,
        }
        const text = formatTeamCardWatchWakeMessage(merged)
        const strictestChain = selectStrictestChainMeta([
          current.payload.chain,
          ...merged.map((m) => m.chain),
        ])
        const mergedLineage =
          merged.find((item) => item.reasons.includes('mention') && item.lineage)?.lineage ??
          merged.find((item) => item.reasons.includes('reminder') && item.lineage)?.lineage ??
          current.payload.lineage ??
          merged.find((item) => item.lineage)?.lineage
        return {
          payload: {
            ...current.payload,
            kind: wakeMeta.inboxKind,
            origin,
            text,
            teamCardWatchEvents: merged,
            ...(strictestChain ? { chain: strictestChain } : {}),
            ...(mergedLineage
              ? {
                  lineage: {
                    ...mergedLineage,
                    causeKind: wakeMeta.causeKind,
                    causeRef: sanitizeCauseRef(buildTeamCardWakeCauseRef(merged)),
                  },
                }
              : {}),
          },
        }
      },
    )
    if (!updated) return { coalesced: false }

    const projected = projectInboxMessageToQueued(botId, updated, tryEnsureDb())
    emitQueuedEventForBot(botId, queuedEventFromProjected(projected))
    return { coalesced: true, inboxId: updated.id }
  }

  const teamCardOutboxInFlight = new Set<string>()
  const teamCardOutboxDirty = new Set<string>()

  async function reconcileTeamCardOutboxForBot(
    botId: string,
  ): Promise<{ delivered: number; dropped: number }> {
    const trimmedBotId = botId.trim()
    if (!trimmedBotId || closed) return { delivered: 0, dropped: 0 }
    if (teamCardOutboxInFlight.has(trimmedBotId)) {
      teamCardOutboxDirty.add(trimmedBotId)
      return { delivered: 0, dropped: 0 }
    }
    teamCardOutboxInFlight.add(trimmedBotId)
    let delivered = 0
    let dropped = 0
    try {
      while (!closed) {
        teamCardOutboxDirty.delete(trimmedBotId)
        const store = tryEnsureDb()
        if (!store || !inboxQueues.getCore()) {
          // Leave rows pending in `bots.sqlite` for startup/later reconciliation.
          break
        }
        const pending = store.teamCards.listPendingNotificationsForRecipient(trimmedBotId, 100)
        if (pending.length === 0) break

        const pendingIds = pending.map((row) => row.id)
        const record = store.getBot(trimmedBotId)
        if (!record || deletingBots.has(trimmedBotId)) {
          dropped += store.teamCards.markNotificationsDropped(
            pendingIds,
            `Bot "${trimmedBotId}" no longer exists.`,
            now(),
          )
          continue
        }

        const { models, defaultModel, cliHarnesses } = await currentModels()
        if (closed) break
        const freshStore = tryEnsureDb()
        if (!freshStore || !inboxQueues.getCore()) break
        const freshRecord = freshStore.getBot(trimmedBotId)
        if (!freshRecord || deletingBots.has(trimmedBotId)) {
          dropped += freshStore.teamCards.markNotificationsDropped(
            pendingIds,
            `Bot "${trimmedBotId}" no longer exists.`,
            now(),
          )
          continue
        }

        const resolvedModel = resolveModelForRecord(freshRecord, models, defaultModel, cliHarnesses)
        if (!resolvedModel) {
          const reason =
            freshRecord.backend === 'cli-agent'
              ? (resolveCliHarnessInfoForRecord(freshRecord, cliHarnesses).reason ??
                `Bot "${freshRecord.name}" CLI harness is unavailable.`)
              : `Bot "${freshRecord.name}" has no AI model configured.`
          dropped += freshStore.teamCards.markNotificationsDropped(pendingIds, reason, now())
          continue
        }

        const items = mergeTeamCardWakeItems([], pending.map((row) => row.payload))
        if (items.length === 0) {
          dropped += freshStore.teamCards.markNotificationsDropped(
            pendingIds,
            'Empty card notification batch.',
            now(),
          )
          continue
        }

        // Coalesce into an already-queued `team-card-watch` inbox item if one is waiting
        // behind an active turn, compaction, or future disabled-bot gate.
        const coalesced = tryCoalesceTeamCardWatchWakeInDurableInbox(trimmedBotId, items)
        if (coalesced.coalesced) {
          delivered += freshStore.teamCards.markNotificationsDelivered(
            pendingIds,
            coalesced.inboxId,
            now(),
          )
          if (pending.length < 100 && !teamCardOutboxDirty.has(trimmedBotId)) break
          continue
        }

        const wakeMeta = resolveTeamCardWakeMeta(items)
        const origin: MessageOrigin = {
          kind: 'system',
          source: wakeMeta.originSource,
          label: formatTeamCardWakeOriginLabel(items),
          teamId: items[0].teamId,
        }
        const text = formatTeamCardWatchWakeMessage(items)
        const strictestChain = selectStrictestChainMeta(items.map((item) => item.chain))
        const primaryLineage =
          items.find((item) => item.reasons.includes('mention') && item.lineage)?.lineage ??
          items.find((item) => item.reasons.includes('reminder') && item.lineage)?.lineage ??
          items.find((item) => item.lineage)?.lineage
        const wakeLineage: BotQueuedLineage | undefined = primaryLineage
          ? {
              ...primaryLineage,
              causeKind: wakeMeta.causeKind,
              causeRef: sanitizeCauseRef(buildTeamCardWakeCauseRef(items)),
            }
          : undefined

        const inboxItem: BotInboxItem = {
          version: BOT_INBOX_PAYLOAD_VERSION,
          botId: trimmedBotId,
          kind: wakeMeta.inboxKind,
          text,
          origin,
          teamCardWatchEvents: items,
          ...(strictestChain ? { chain: strictestChain } : {}),
          ...(wakeLineage ? { lineage: wakeLineage } : {}),
          createdAt: now(),
        }
        const dedupeKey = buildTeamCardWakeDedupeKey(trimmedBotId, items)

        let markedCount = 0
        try {
          const delivery = await enqueueInboxItemAndMaybeDispatch(trimmedBotId, inboxItem, {
            dedupeKey,
            allowQueueWhenBusy: true,
            onEnqueued: (inboxId) => {
              markedCount +=
                tryEnsureDb()?.teamCards.markNotificationsDelivered(pendingIds, inboxId, now()) ?? 0
            },
          })
          // Idempotent fallback if `onEnqueued` did not mark all rows.
          markedCount +=
            tryEnsureDb()?.teamCards.markNotificationsDelivered(
              pendingIds,
              delivery.inboxId,
              now(),
            ) ?? 0
          delivered += markedCount
        } catch (error) {
          // Leave outbox rows `pending` for retry on transient `opengit.sqlite` / shutdown errors.
          log.warn('failed to bridge team card watcher outbox rows to bot.inbox', {
            botId: trimmedBotId,
            count: pendingIds.length,
            error,
          })
          break
        }

        if (pending.length < 100 && !teamCardOutboxDirty.has(trimmedBotId)) break
      }
    } finally {
      teamCardOutboxInFlight.delete(trimmedBotId)
      if (!closed && teamCardOutboxDirty.has(trimmedBotId)) {
        teamCardOutboxDirty.delete(trimmedBotId)
        scheduleTeamCardOutboxDrain([trimmedBotId])
      }
    }
    return { delivered, dropped }
  }

  function scheduleTeamCardOutboxDrain(recipientBotIds: readonly string[]): void {
    if (closed || recipientBotIds.length === 0) return
    const unique = [...new Set(recipientBotIds.map((id) => id.trim()).filter(Boolean))]
    for (const recipientId of unique) {
      void trackBackgroundTask(
        reconcileTeamCardOutboxForBot(recipientId).catch((error: unknown) => {
          log.warn('team card outbox drain failed', { botId: recipientId, error })
        }),
        recipientId,
      )
    }
  }

  async function reconcileTeamCardNotifications(): Promise<{
    recipients: number
    delivered: number
    dropped: number
  }> {
    if (closed) return { recipients: 0, delivered: 0, dropped: 0 }
    const store = tryEnsureDb()
    if (!store || !inboxQueues.getCore()) {
      return { recipients: 0, delivered: 0, dropped: 0 }
    }
    const recipients = store.teamCards.listPendingNotificationRecipients()
    let delivered = 0
    let dropped = 0
    for (const recipientId of recipients) {
      if (closed) break
      const res = await reconcileTeamCardOutboxForBot(recipientId)
      delivered += res.delivered
      dropped += res.dropped
    }
    return { recipients: recipients.length, delivered, dropped }
  }

  function hasQueuedRoutinePrompt(botId: string, routineId: string): boolean {
    const messages = listDurableInboxMessagesForBot(botId)
    return messages.some((msg) => {
      const item = msg.payload
      if (item.kind === 'routine' && item.routine?.routineId === routineId) return true
      return (
        item.origin?.kind === 'system' &&
        item.origin.source === 'routine' &&
        item.origin.routineId === routineId
      )
    })
  }

  function hasPendingRoutineRun(runId: string): boolean {
    if (closed || !runId.trim()) return false
    const trimmed = runId.trim()
    let activeMessages: QueueMessage<BotInboxItem>[]
    try {
      activeMessages = inboxQueues.peek<BotInboxItem>(BOT_INBOX_QUEUE_NAME, {
        state: ['queued', 'claimed'],
        limit: 500,
      })
    } catch {
      return false
    }
    const store = tryEnsureDb()
    for (const msg of activeMessages) {
      if (!isBotInboxItem(msg.payload)) continue
      const item = msg.payload
      const itemRunId =
        item.routine?.runId ??
        (item.origin?.kind === 'system' && item.origin.source === 'routine' ? item.origin.runId : undefined)
      if (itemRunId !== trimmed) continue
      if (isInboxItemAlreadyDispatched(item.botId, msg.id, store)) continue
      return true
    }
    return false
  }

  function checkRoutineInboxItemForDispatch(
    item: BotInboxItem,
    store: BotsDb,
  ): { skip: false } | { skip: true; reason: string; finalizeRunId?: string } {
    if (item.kind !== 'routine' || !item.routine?.runId) {
      return { skip: false }
    }
    const run = store.getRoutineRun(item.routine.runId)
    const routine = store.getRoutine(item.routine.routineId)
    if (!run || !routine || run.status !== 'running') {
      return { skip: true, reason: 'missing-or-finalized' }
    }
    const triggerKind = item.routine.triggerKind ?? run.triggerKind
    if (triggerKind !== 'manual' && routine.scheduleKind === 'manual') {
      const revisionChanged =
        item.routine.scheduleRevisionAtStart !== undefined &&
        routine.scheduleRevision !== item.routine.scheduleRevisionAtStart
      return {
        skip: true,
        finalizeRunId: run.id,
        reason: revisionChanged ? 'Skipped: routine converted to manual' : 'Skipped: manual routine',
      }
    }
    return { skip: false }
  }

  function finalizeSkippedRoutineRun(runId: string, reason: string): void {
    const routineService = options.getRoutineService?.()
    if (routineService && typeof routineService.cancelQueuedRoutineRun === 'function') {
      routineService.cancelQueuedRoutineRun(runId, reason)
      return
    }
    const store = tryEnsureDb()
    if (!store) return
    store.updateRoutineRun(runId, {
      status: 'cancelled',
      retryable: false,
      error: reason,
      finishedAt: now(),
    })
  }

  function cancelQueuedRoutinePrompts(
    botId: string,
    routineId: string,
    cancelOptions?: CancelQueuedRoutinePromptsOptions,
  ): string[] {
    if (closed) return []
    let queued: QueueMessage<BotInboxItem>[]
    try {
      queued = inboxQueues.peek<BotInboxItem>(BOT_INBOX_QUEUE_NAME, {
        state: 'queued',
        partitionKey: botInboxPartitionKey(botId),
        limit: 200,
      })
    } catch {
      return []
    }
    const excludeManual = Boolean(cancelOptions?.excludeManual)
    const cancelledRunIds: string[] = []
    let removedAny = false
    for (const msg of queued) {
      if (!isBotInboxItem(msg.payload)) continue
      const matches =
        (msg.payload.kind === 'routine' && msg.payload.routine?.routineId === routineId) ||
        (msg.payload.origin?.kind === 'system' &&
          msg.payload.origin.source === 'routine' &&
          msg.payload.origin.routineId === routineId)
      if (!matches) continue
      const triggerKind =
        msg.payload.routine?.triggerKind ??
        (msg.payload.origin?.kind === 'system' && msg.payload.origin.source === 'routine'
          ? msg.payload.origin.triggerKind
          : undefined)
      if (excludeManual && triggerKind === 'manual') continue
      const runId =
        msg.payload.routine?.runId ??
        (msg.payload.origin?.kind === 'system' && msg.payload.origin.source === 'routine'
          ? msg.payload.origin.runId
          : undefined)
      try {
        if (inboxQueues.cancel(BOT_INBOX_QUEUE_NAME, msg.id)) {
          removedAny = true
          if (runId) cancelledRunIds.push(runId)
          cleanupUnlinkedAttachments(botId, newlyCreatedAttachmentIdsOfItem(msg.payload))
          emitQueuedEventForBot(botId, { type: 'queued_removed', id: msg.id })
        }
      } catch {
        // Ignore cancellation races.
      }
    }
    if (removedAny) {
      if (getDurableQueuedCount(botId) === 0) blockedBots.delete(botId)
      broadcastList()
    }
    return cancelledRunIds
  }

  async function deliverRoutineTrigger(input: RoutineTriggerDispatchInput): Promise<RoutineTriggerDispatchResult> {
    if (closed) {
      return { status: 'dropped_unavailable', reason: 'Bots service has shut down.' }
    }
    const store = tryEnsureDb()
    if (!store) {
      return { status: 'dropped_unavailable', reason: 'Bots database is unavailable (degraded mode).' }
    }
    if (!inboxQueues.getCore()) {
      return { status: 'dropped_unavailable', reason: 'opengit database is unavailable (degraded mode).' }
    }
    const record = store.getBot(input.botId)
    if (!record) {
      return { status: 'dropped_unknown_bot', reason: `Bot "${input.botId}" does not exist.` }
    }
    if (record.disabled) {
      return { status: 'dropped_disabled', reason: `Bot "${record.name}" is disabled.` }
    }

    const { models, defaultModel, cliHarnesses } = await currentModels()
    const resolvedModel = resolveModelForRecord(record, models, defaultModel, cliHarnesses)
    if (!resolvedModel) {
      return {
        status: 'dropped_no_model',
        reason:
          record.backend === 'cli-agent'
            ? (resolveCliHarnessInfoForRecord(record, cliHarnesses).reason ??
              `Bot "${record.name}" CLI harness is unavailable.`)
            : `Bot "${record.name}" has no AI model configured.`,
      }
    }

    const attempt = input.attempt ?? input.origin.attempt ?? 1
    const maxAttempts = input.maxAttempts ?? input.origin.maxAttempts ?? 3
    const scheduledFor = input.scheduledFor ?? input.origin.scheduledFor ?? now()
    const triggerKind = input.triggerKind ?? input.origin.triggerKind ?? 'scheduled'

    const inboxItem: BotInboxItem = {
      version: BOT_INBOX_PAYLOAD_VERSION,
      botId: input.botId,
      kind: 'routine',
      text: input.text,
      origin: input.origin,
      routine: {
        routineId: input.routineId,
        runId: input.runId,
        attempt,
        maxAttempts,
        scheduledFor,
        triggerKind,
        ...(input.scheduleRevisionAtStart !== undefined
          ? { scheduleRevisionAtStart: input.scheduleRevisionAtStart }
          : {}),
        ...(input.previousError !== undefined ? { previousError: input.previousError } : {}),
        ...(input.previousSummary !== undefined ? { previousSummary: input.previousSummary } : {}),
      },
      ...(input.lineage ? { lineage: input.lineage } : {}),
      createdAt: now(),
    }

    try {
      const delivery = await enqueueInboxItemAndMaybeDispatch(input.botId, inboxItem, {
        dedupeKey: `bot-inbox-routine:${input.routineId}:${scheduledFor}:${attempt}:${input.runId}`,
        allowQueueWhenBusy: true,
      })
      return { status: delivery.queued ? 'queued' : 'dispatched' }
    } catch (error) {
      return {
        status: 'dropped_unavailable',
        reason: error instanceof Error ? error.message : String(error),
      }
    }
  }

  async function resolveOptionalSubBotModel(model: AiModelRef | null | undefined): Promise<
    { ok: true; model: AiModelRef | null } | { ok: false; reason: string }
  > {
    if (!model) return { ok: true, model: null }
    const models = await options.backend.listChatModels()
    if (model.provider.trim()) {
      const found = models.find((m) => m.provider === model.provider.trim() && m.id === model.id.trim())
      if (!found) {
        return {
          ok: false,
          reason: `The model ${model.provider.trim()}/${model.id.trim()} is not available.`,
        }
      }
      return { ok: true, model: { provider: found.provider, id: found.id } }
    }
    const foundById = models.find((m) => m.id === model.id.trim())
    if (!foundById) {
      return {
        ok: false,
        reason: `The model "${model.id.trim()}" is not available.`,
      }
    }
    return { ok: true, model: { provider: foundById.provider, id: foundById.id } }
  }

  const BOTS_CREATE_LOCK_KEY = lockKey('bots.create')
  const teamNameLockKey = (teamId: string): string => lockKey('bots.team-name', teamId)

  async function createBotRecord(
    input: CreateBotInput,
    internalOptions?: {
      signal?: AbortSignal
      lockLabel?: string
      fromTemplate?: boolean
      verifyTemplateAssignment?: { callerBotId: string; templateId: string }
    },
  ): Promise<BotSummary> {
    const preflightStore = ensureDb()
    const signal = internalOptions?.signal
    if (signal?.aborted) {
      throw new LockAbortedError(BOTS_CREATE_LOCK_KEY, signal.reason)
    }

    const lengthError = botNameLengthError(input.name)
    if (lengthError) throw new Error(lengthError)
    const basicSlugCheck = validateTeamMemberNameUniqueness({
      name: input.name,
      teamMembers: [],
    })
    if (!basicSlugCheck.ok) {
      throw new TeamNameConflictError(basicSlugCheck)
    }

    const instrCheck = validateBotInstructions(input.instructions)
    if (!instrCheck.ok) throw new Error(instrCheck.error)
    const validatedInstructions = instrCheck.value

    const backendCheck = validateBotBackendCreateConfig({
      backend: input.backend,
      harnessId: input.harnessId,
      cliModel: input.cliModel,
      cliReasoningEffort: input.cliReasoningEffort,
    })
    if (!backendCheck.ok) {
      throw new Error(backendCheck.error)
    }
    if (backendCheck.backend === 'cli-agent' && input.model) {
      throw new Error('Pi model override is not valid for CLI-backed bots; use cliModel instead.')
    }
    if (backendCheck.backend === 'cli-agent' && input.reasoningEffort) {
      throw new Error('Pi reasoningEffort is not valid for CLI-backed bots; use cliReasoningEffort instead.')
    }

    let explicitAvatarColor: BotAvatarColorId | undefined
    if (input.avatarColor !== undefined) {
      if (!isValidBotAvatarColor(input.avatarColor)) {
        throw new Error('Invalid avatar color.')
      }
      explicitAvatarColor = input.avatarColor
    }
    let explicitAvatarEmoji: string | undefined
    if (input.avatarEmoji !== undefined) {
      const emojiCheck = validateBotAvatarEmoji(input.avatarEmoji)
      if (!emojiCheck.ok) {
        throw new Error(emojiCheck.error)
      }
      explicitAvatarEmoji = emojiCheck.emoji
    }

    // Validate optional template/prefill bootstrap artifacts before acquiring the lock.
    const bootstrapRules: string[] = []
    if (input.rules && input.rules.length > 0) {
      if (input.rules.length > BOT_RULE_MAX_PER_BOT) {
        throw new Error(`A bot can have at most ${BOT_RULE_MAX_PER_BOT} rules.`)
      }
      for (const rawRule of input.rules) {
        if (typeof rawRule !== 'string' || rawRule.includes('\0') || !rawRule.trim()) {
          throw new Error('All template rules must be non-empty strings without NUL bytes.')
        }
        bootstrapRules.push(rawRule.replace(/\r\n/g, '\n').trim())
      }
    }

    const bootstrapLocalSkills: BotTemplateLocalSkill[] = []
    if (input.localSkills && input.localSkills.length > 0) {
      for (const rawSkill of input.localSkills) {
        const sNameErr = skillNameError(rawSkill.name ?? '')
        if (sNameErr) throw new Error(`Local skill "${rawSkill.name ?? ''}": ${sNameErr}`)
        const sDescCheck = validateSkillDescription(rawSkill.description ?? '')
        if (!sDescCheck.ok) throw new Error(`Local skill "${rawSkill.name}": ${sDescCheck.error}`)
        const sContentErr = skillContentError(rawSkill.content ?? '')
        if (sContentErr) throw new Error(`Local skill "${rawSkill.name}": ${sContentErr}`)
        if ((rawSkill.content ?? '').includes('\0')) {
          throw new Error(`Local skill "${rawSkill.name}": instructions must not contain NUL bytes.`)
        }
        bootstrapLocalSkills.push({
          name: rawSkill.name.trim(),
          description: sDescCheck.description,
          content: rawSkill.content.replace(/\r\n/g, '\n').trim(),
        })
      }
    }

    const bootstrapLibrarySkillIds: number[] = []
    if (input.librarySkillIds && input.librarySkillIds.length > 0) {
      const seenLib = new Set<number>()
      for (const rawId of input.librarySkillIds) {
        if (!Number.isInteger(rawId) || rawId <= 0) {
          throw new Error('Every selected Skill Library skill ID must be a positive integer.')
        }
        if (!seenLib.has(rawId)) {
          seenLib.add(rawId)
          bootstrapLibrarySkillIds.push(rawId)
        }
      }
    }

    const timezone = safeRoutineTimezone(userContext.timezone)
    const preflightNow = now()
    const bootstrapRoutinesSpec: BotTemplateRoutine[] = []
    if (input.routines && input.routines.length > 0) {
      if (input.routines.length > MAX_ROUTINES_PER_BOT) {
        throw new Error(`A bot can have at most ${MAX_ROUTINES_PER_BOT} routines.`)
      }
      for (const rawRoutine of input.routines) {
        const nRes = normalizeRoutineName(rawRoutine.name)
        if (!nRes.ok) throw new Error(nRes.error)
        const iRes = normalizeRoutineInstructions(rawRoutine.instructions)
        if (!iRes.ok) throw new Error(iRes.error)
        if (!rawRoutine.schedule || rawRoutine.schedule.kind !== 'cron') {
          throw new Error(`Routine "${nRes.value}": only recurring "cron" schedules are supported when bootstrapping a bot.`)
        }
        const cRes = validateCronExpression(rawRoutine.schedule.expression, timezone, preflightNow)
        if (!cRes.ok) throw new Error(`Routine "${nRes.value}": ${cRes.error}`)
        bootstrapRoutinesSpec.push({
          name: nRes.value,
          instructions: iRes.value,
          schedule: { kind: 'cron', expression: cRes.normalized },
          enabled: rawRoutine.enabled !== false,
        })
      }
    }

    const routineSvc = options.getRoutineService?.() ?? null
    const hasEnabledBootstrapRoutines = bootstrapRoutinesSpec.some((r) => r.enabled)
    if (hasEnabledBootstrapRoutines && routineSvc?.isJobsDegraded()) {
      throw new Error('Background jobs database (opengit.sqlite) is unavailable in degraded mode; cannot instantiate a template with enabled routines.')
    }

    if (bootstrapLocalSkills.length > 0 || bootstrapLibrarySkillIds.length > 0) {
      const collisionCheck = checkTemplateEffectiveSkillCollisions(
        preflightStore,
        bootstrapLocalSkills,
        bootstrapLibrarySkillIds,
      )
      if (!collisionCheck.ok) {
        throw new Error(collisionCheck.reason)
      }
    }

    const parentBotId =
      typeof input.parentBotId === 'string' && input.parentBotId.trim() ? input.parentBotId.trim() : null

    // Resolve optional global MCP defaults before acquiring the creation lock so
    // the critical section stays bounded to local DB/file operations.
    // Template creations NEVER inherit parent MCP servers or defaultForNewBots (FR-4).
    const defaultMcpServers =
      internalOptions?.fromTemplate ||
      backendCheck.backend === 'cli-agent' ||
      input.mcpServers !== undefined ||
      parentBotId !== null
        ? null
        : ((await options.mcp?.defaultServerNamesForNewBots()) ?? [])

    const { record, joinedEvent, insertedRoutines } = await locks.withLock(
      BOTS_CREATE_LOCK_KEY,
      async () => {
        const executeCreate = async () => {
        const lockedStore = ensureDb()
        if (signal?.aborted) {
          throw new LockAbortedError(BOTS_CREATE_LOCK_KEY, signal.reason)
        }

        if (internalOptions?.verifyTemplateAssignment) {
          const { callerBotId, templateId } = internalOptions.verifyTemplateAssignment
          const liveAssigned = botTemplatesService.listEffectiveTemplateRecordsForBot(callerBotId)
          if (!liveAssigned.some((t) => t.id === templateId)) {
            throw new Error(
              `Bot template "${templateId}" is no longer assigned to this bot. Call list_bot_templates to inspect your assigned templates.`,
            )
          }
        }

        if (bootstrapLocalSkills.length > 0 || bootstrapLibrarySkillIds.length > 0) {
          const collisionCheck = checkTemplateEffectiveSkillCollisions(
            lockedStore,
            bootstrapLocalSkills,
            bootstrapLibrarySkillIds,
          )
          if (!collisionCheck.ok) {
            throw new Error(collisionCheck.reason)
          }
        }

        if (hasEnabledBootstrapRoutines && routineSvc?.isJobsDegraded()) {
          throw new Error(
            'Background jobs database (opengit.sqlite) is unavailable in degraded mode; cannot instantiate a template with enabled routines.',
          )
        }

        const existingBots = lockedStore.listBots()
        let parentRecord: BotRecord | null = null
        let teamMembers: BotRecord[] = []
        if (parentBotId) {
          const check = canCreateSubBot(parentBotId, existingBots, maxSubBotDepth)
          if (!check.allowed) {
            throw new Error(check.reason)
          }
          parentRecord = lockedStore.getBot(parentBotId)
          teamMembers = listTeamMembers(parentBotId, existingBots)
        }

        const uniqueness = validateTeamMemberNameUniqueness({
          name: input.name,
          teamMembers,
        })
        if (!uniqueness.ok) {
          throw new TeamNameConflictError(uniqueness)
        }

        const autoAvatar =
          explicitAvatarColor !== undefined && explicitAvatarEmoji !== undefined
            ? null
            : pickNextBotAvatarDefaults(existingBots)
        const avatarColor: BotAvatarColorId = explicitAvatarColor ?? autoAvatar!.avatarColor
        const avatarEmoji: string = explicitAvatarEmoji ?? autoAvatar!.avatarEmoji

        const mcpServers =
          backendCheck.backend === 'cli-agent'
            ? []
            : internalOptions?.fromTemplate
              ? normalizeBotMcpServerNames(input.mcpServers ?? [])
              : input.mcpServers !== undefined
                ? normalizeBotMcpServerNames(input.mcpServers)
                : parentRecord
                  ? [...parentRecord.mcpServers]
                  : (defaultMcpServers ?? [])

        const timestamp = now()
        const id = mintBotId(lockedStore, { teamId: parentBotId })
        const homeDir = botHomeDir(id)
        let templateProvenance: BotTemplateProvenance | null = null
        if (input.templateProvenance) {
          const reqTplId =
            typeof input.templateProvenance.templateId === 'string' ? input.templateProvenance.templateId.trim() : ''
          if (!reqTplId) {
            throw new Error('Template provenance requires a non-empty templateId.')
          }
          const tplRecord = lockedStore.botTemplates.getTemplate(reqTplId, { includeDeleted: true })
          if (!tplRecord) {
            throw new Error(`Referenced bot template "${reqTplId}" does not exist.`)
          }
          const requestedRev =
            typeof input.templateProvenance.templateRevision === 'number' &&
            Number.isInteger(input.templateProvenance.templateRevision) &&
            input.templateProvenance.templateRevision >= 1
              ? input.templateProvenance.templateRevision
              : tplRecord.currentRevision
          const revisionRecord =
            lockedStore.botTemplates.getTemplateRevision(tplRecord.id, requestedRev) ??
            lockedStore.botTemplates.getLatestRevision(tplRecord.id)
          if (!revisionRecord || !revisionRecord.snapshotDigest) {
            throw new Error(
              `Referenced bot template "${tplRecord.name}" (${tplRecord.id}) revision ${requestedRev} could not be resolved.`,
            )
          }
          templateProvenance = {
            templateId: tplRecord.id,
            templateName: revisionRecord.name,
            templateRevision: revisionRecord.revision,
            templateInstantiatedAt: timestamp,
            snapshotDigest: revisionRecord.snapshotDigest,
          }
        }

        const nextRecord: BotRecord = {
          id,
          name: input.name.trim(),
          parentBotId,
          groupId: null,
          createdAt: timestamp,
          updatedAt: timestamp,
          about: input.about ?? '',
          instructions: validatedInstructions,
          templateProvenance,
          backend: backendCheck.backend,
          cliHarnessId: backendCheck.cliHarnessId,
          cliModel: backendCheck.cliModel,
          cliReasoningEffort: backendCheck.cliReasoningEffort,
          cliSessionId: null,
          cliLaunchConfig: null,
          model: backendCheck.backend === 'cli-agent' ? null : normalizeModelRef(input.model),
          reasoningEffort:
            backendCheck.backend === 'cli-agent' ? null : (validReasoningEffort(input.reasoningEffort) ?? null),
          settings: normalizeBotSettings(input.settings),
          mcpServers,
          piSessionFile: null,
          greeted: false,
          lastMessage: null,
          lastMessageAt: null,
          idleCompactionAnchorAt: null,
          unread: 0,
          pinned: false,
          adminAccess: false,
          disabled: false,
          avatarKind: 'emoji',
          avatarColor,
          avatarEmoji,
          avatarImageVersion: null,
        }

        const bootstrapRoutines: InsertBotBootstrapRoutine[] = bootstrapRoutinesSpec.map((r) => ({
          id: `rtn-${randomUUID()}`,
          name: r.name,
          instructions: r.instructions,
          cronExpression: r.schedule.expression,
          enabled: r.enabled,
          nextRunAt: r.enabled ? computeNextCronOccurrence(r.schedule.expression, timezone, timestamp) : null,
        }))

        const bootstrap: InsertBotBootstrap | undefined =
          bootstrapRules.length > 0 ||
          bootstrapLocalSkills.length > 0 ||
          bootstrapLibrarySkillIds.length > 0 ||
          bootstrapRoutines.length > 0
            ? {
                rules: bootstrapRules,
                localSkills: bootstrapLocalSkills,
                librarySkillIds: bootstrapLibrarySkillIds,
                routines: bootstrapRoutines,
              }
            : undefined

        let insertedJoinedEvent: ReturnType<BotsDb['insertBot']>['joinedEvent'] = null
        let committedRoutines: ReturnType<BotsDb['insertBot']>['routines'] = []

        await withAgentsMdLock(nextRecord.id, async () => {
          if (signal?.aborted) {
            throw new LockAbortedError(BOTS_CREATE_LOCK_KEY, signal.reason)
          }
          // Single BEGIN IMMEDIATE transaction inserting bot, team join, rules, local skills, library inclusions, and routines.
          const inserted = lockedStore.insertBot(nextRecord, bootstrap)
          insertedJoinedEvent = inserted.joinedEvent
          committedRoutines = inserted.routines

          try {
            if (signal?.aborted) {
              throw new LockAbortedError(BOTS_CREATE_LOCK_KEY, signal.reason)
            }
            // Render AGENTS.md from the complete committed post-template effective state (## About, ## Instructions, ## Rules, ## Skills).
            const agentsMd = renderAgentsMdForRecord(nextRecord, lockedStore)
            await fs.mkdir(homeDir, { recursive: true })
            await writeCanonicalAgentsMd(nextRecord.id, agentsMd)
            if (signal?.aborted) {
              throw new LockAbortedError(BOTS_CREATE_LOCK_KEY, signal.reason)
            }
            if (committedRoutines.length > 0 && routineSvc) {
              routineSvc.scheduleBootstrappedRoutines(nextRecord.id, committedRoutines)
            }
          } catch (error) {
            // Full rollback: cancel scheduled jobs, delete DB rows + team event, remove homeDir.
            if (committedRoutines.length > 0 && routineSvc) {
              try {
                routineSvc.cancelBootstrappedRoutines(committedRoutines)
              } catch {
                // Best-effort job cancellation during rollback.
              }
            }
            try {
              lockedStore.rollbackInsertedBot(nextRecord.id, {
                teamId: parentBotId,
                joinedEventSeq: insertedJoinedEvent?.seq ?? null,
              })
            } catch (rbError) {
              log.warn('failed to roll back created bot DB state', { botId: nextRecord.id, error: rbError })
            }
            await fs.rm(homeDir, { recursive: true, force: true }).catch(() => undefined)
            throw error
          }
        })

        return {
          record: nextRecord,
          joinedEvent: parentBotId ? insertedJoinedEvent : null,
          insertedRoutines: committedRoutines,
        }
        }
        return parentBotId
          ? locks.withLock(teamNameLockKey(parentBotId), executeCreate, {
              label: 'bots.team-name.create',
              ...(signal ? { signal } : {}),
            })
          : executeCreate()
      },
      {
        label: internalOptions?.lockLabel ?? 'bots.create',
        ...(signal ? { signal } : {}),
      },
    )

    if (joinedEvent) {
      emitTeamEvent(joinedEvent)
    }

    const { models, defaultModel, cliHarnesses } = await currentModels()
    const summary = summaryOfRecord(record, models, defaultModel, undefined, undefined, cliHarnesses)
    broadcastList()
    botTemplatesService.onBotCreated(record.id)
    broadcastSkillLibrary({ reason: 'bot-created', at: now(), affectedBotIds: [record.id] })
    if (bootstrapRules.length > 0 || bootstrapLocalSkills.length > 0 || bootstrapLibrarySkillIds.length > 0) {
      broadcastKnowledge(record.id)
    }
    if (insertedRoutines.length > 0) {
      routineSvc?.broadcastRoutinesForBot(record.id)
    }
    return summary
  }

  async function listBotTemplatesFromTool(input: {
    callerBotId: string
  }): Promise<ListBotTemplatesForToolResult> {
    if (degradedState) {
      return {
        ok: false,
        code: 'degraded',
        reason: 'Bots database is unavailable (degraded mode).',
      }
    }
    let store: BotsDb
    try {
      store = ensureDb()
    } catch (error) {
      return {
        ok: false,
        code: 'degraded',
        reason: error instanceof Error ? error.message : 'Bots database is unavailable.',
      }
    }
    const caller = store.getBot(input.callerBotId)
    if (!caller) {
      return {
        ok: false,
        code: 'not_found',
        reason: `Caller bot "${input.callerBotId}" does not exist.`,
      }
    }
    try {
      const templates = botTemplatesService.listEffectiveTemplatesForBotSync(input.callerBotId)
      return { ok: true, templates }
    } catch (error) {
      return {
        ok: false,
        code: 'degraded',
        reason: error instanceof Error ? error.message : 'Failed to load assigned Bot Templates.',
      }
    }
  }

  async function createSubBotFromTool(input: {
    callerBotId: string
    template: string
    name: string
    about: string
    signal?: AbortSignal
  }): Promise<CreateSubBotResult> {
    if (input.signal?.aborted) {
      return { ok: false, code: 'aborted', reason: 'Aborted.' }
    }
    if (degradedState) {
      return {
        ok: false,
        code: 'degraded',
        reason: 'Bots database is unavailable (degraded mode, writes disabled).',
      }
    }
    let store: BotsDb
    try {
      store = ensureDb()
    } catch (error) {
      return {
        ok: false,
        code: 'degraded',
        reason: error instanceof Error ? error.message : 'Bots database is unavailable.',
      }
    }

    const existingBots = store.listBots()
    const check = canCreateSubBot(input.callerBotId, existingBots, maxSubBotDepth)
    if (!check.allowed) {
      return { ok: false, code: check.code, reason: check.reason }
    }

    const uniqueness = validateTeamMemberNameUniqueness({
      name: input.name,
      teamMembers: listTeamMembers(input.callerBotId, existingBots),
    })
    if (!uniqueness.ok) {
      return {
        ok: false,
        code: 'invalid_input',
        reason: uniqueness.reason,
        conflict: {
          code: uniqueness.code,
          slug: uniqueness.slug,
          ...(uniqueness.conflictingBotId ? { conflictingBotId: uniqueness.conflictingBotId } : {}),
          ...(uniqueness.conflictingBotName ? { conflictingBotName: uniqueness.conflictingBotName } : {}),
          ...(uniqueness.conflictingBotSlug !== undefined ? { conflictingBotSlug: uniqueness.conflictingBotSlug } : {}),
        },
      }
    }

    let assignedRecords: ReturnType<BotTemplatesService['listEffectiveTemplateRecordsForBot']>
    try {
      assignedRecords = botTemplatesService.listEffectiveTemplateRecordsForBot(input.callerBotId)
    } catch (error) {
      return {
        ok: false,
        code: 'degraded',
        reason: error instanceof Error ? error.message : 'Bots database is unavailable.',
      }
    }

    const assignedSummaries = assignedRecords.map(toBotAssignedSummary)
    const selected = resolveBotCreationTemplateSelector(input.template, assignedSummaries)
    if (!selected.ok) {
      return {
        ok: false,
        code: selected.code,
        reason: selected.message,
        ...(selected.candidates ? { candidates: selected.candidates } : {}),
      }
    }

    const tpl = assignedRecords.find((r) => r.id === selected.template.id)
    if (!tpl) {
      return {
        ok: false,
        code: 'template_not_found',
        reason: `Template "${input.template}" is no longer available.`,
      }
    }

    const revision =
      store.botTemplates.getTemplateRevision(tpl.id, tpl.currentRevision) ??
      store.botTemplates.getLatestRevision(tpl.id)

    // Preflight backend, model/harness availability, MCP servers, skills, rules, routines, and jobs DB health.
    const routineSvc = options.getRoutineService?.() ?? null
    if (tpl.routines.some((r) => r.enabled) && routineSvc?.isJobsDegraded()) {
      return {
        ok: false,
        code: 'degraded',
        reason: 'Background jobs database (opengit.sqlite) is unavailable in degraded mode; cannot create sub-bot with enabled routines.',
      }
    }

    let resolvedPiModel: AiModelRef | null = null
    if (tpl.backend === 'pi') {
      if (!tpl.model || !tpl.model.provider.trim() || !tpl.model.id.trim()) {
        return {
          ok: false,
          code: 'preflight_failed',
          reason: `Bot template "${tpl.name}" is missing a valid Pi model configuration.`,
        }
      }
      const modelCheck = await resolveOptionalSubBotModel(tpl.model)
      if (!modelCheck.ok) {
        return {
          ok: false,
          code: 'preflight_failed',
          reason: `Bot template "${tpl.name}" cannot be instantiated: ${modelCheck.reason}`,
        }
      }
      resolvedPiModel = modelCheck.model

      if (tpl.mcpServers.length > 0) {
        if (!options.mcp) {
          return {
            ok: false,
            code: 'preflight_failed',
            reason: `Bot template "${tpl.name}" requires MCP server(s) (${tpl.mcpServers.join(', ')}), but profile MCP service is unavailable.`,
          }
        }
        const mcpList = await options.mcp.list({ probe: false })
        const byName = new Map(mcpList.servers.map((s) => [s.name, s]))
        for (const serverName of tpl.mcpServers) {
          const srv = byName.get(serverName)
          if (!srv) {
            return {
              ok: false,
              code: 'preflight_failed',
              reason: `Bot template "${tpl.name}" references missing MCP server "${serverName}". Ask the owner to update Preferences › Bot Templates or Preferences › MCP.`,
            }
          }
          if (srv.enabled === false) {
            return {
              ok: false,
              code: 'preflight_failed',
              reason: `Bot template "${tpl.name}" references disabled MCP server "${serverName}". Ask the owner to enable it or update the template.`,
            }
          }
        }
      }
    } else {
      if (!tpl.cliHarnessId || !isSupportedCliBotHarness(tpl.cliHarnessId)) {
        return {
          ok: false,
          code: 'preflight_failed',
          reason: `Bot template "${tpl.name}" has an unsupported CLI harness "${String(tpl.cliHarnessId)}".`,
        }
      }
      if (tpl.mcpServers.length > 0) {
        return {
          ok: false,
          code: 'preflight_failed',
          reason: `Bot template "${tpl.name}" has unsupported MCP servers for a CLI-backed bot.`,
        }
      }
      const cliModelCheck = validateCliBotModel(tpl.cliModel)
      if (!cliModelCheck.ok || !cliModelCheck.value) {
        return {
          ok: false,
          code: 'preflight_failed',
          reason: `Bot template "${tpl.name}" is missing a valid CLI model.`,
        }
      }
      const cliEffortCheck = validateCliBotReasoningEffort(tpl.cliReasoningEffort, tpl.cliHarnessId)
      if (!cliEffortCheck.ok) {
        return {
          ok: false,
          code: 'preflight_failed',
          reason: `Bot template "${tpl.name}" has an invalid CLI reasoning effort: ${cliEffortCheck.error}`,
        }
      }
      const { cliHarnesses } = await currentModels()
      const harnessInfo = cliHarnesses.find((h) => h.id === tpl.cliHarnessId)
      if (!harnessInfo || !harnessInfo.available) {
        return {
          ok: false,
          code: 'preflight_failed',
          reason: `Bot template "${tpl.name}" cannot be instantiated because ${cliBotHarnessDisplayName(tpl.cliHarnessId)} is not installed or unavailable${harnessInfo?.reason ? `: ${harnessInfo.reason}` : '.'}`,
        }
      }
      if (harnessInfo.versionStatus === 'blocked') {
        const blockedDetail =
          harnessInfo.versionWarning ??
          harnessInfo.reason ??
          `${cliBotHarnessDisplayName(tpl.cliHarnessId)}${harnessInfo.version ? ` v${harnessInfo.version}` : ''} is blocked due to a known incompatibility.`
        return {
          ok: false,
          code: 'preflight_failed',
          reason: `Bot template "${tpl.name}" cannot be instantiated: ${blockedDetail}`,
        }
      }
    }

    if (tpl.localSkills.length > 0 || tpl.librarySkillIds.length > 0) {
      const collisionCheck = checkTemplateEffectiveSkillCollisions(store, tpl.localSkills, tpl.librarySkillIds)
      if (!collisionCheck.ok) {
        return {
          ok: false,
          code: 'preflight_failed',
          reason: `Bot template "${tpl.name}" preflight failed: ${collisionCheck.reason}`,
        }
      }
    }

    if (input.signal?.aborted) {
      return { ok: false, code: 'aborted', reason: 'Aborted.' }
    }

    const instantiatedAt = now()
    const provenance: BotTemplateProvenance = {
      templateId: tpl.id,
      templateName: tpl.name,
      templateRevision: tpl.currentRevision,
      templateInstantiatedAt: instantiatedAt,
      snapshotDigest: revision?.snapshotDigest ?? '',
    }

    try {
      const created = await createBotRecord(
        {
          name: input.name,
          about: input.about,
          instructions: tpl.instructions,
          parentBotId: input.callerBotId,
          backend: tpl.backend,
          ...(tpl.backend === 'cli-agent'
            ? {
                harnessId: tpl.cliHarnessId,
                cliModel: tpl.cliModel,
                cliReasoningEffort: tpl.cliReasoningEffort,
              }
            : {
                model: resolvedPiModel,
                reasoningEffort: tpl.reasoningEffort,
                mcpServers: [...tpl.mcpServers],
              }),
          librarySkillIds: [...tpl.librarySkillIds],
          localSkills: tpl.localSkills.map((s) => ({ ...s })),
          rules: [...tpl.rules],
          routines: tpl.routines.map((r) => ({
            name: r.name,
            instructions: r.instructions,
            schedule: { kind: 'cron', expression: r.schedule.expression },
            enabled: r.enabled,
          })),
          templateProvenance: provenance,
        },
        {
          lockLabel: 'tool.create_bot',
          fromTemplate: true,
          verifyTemplateAssignment: { callerBotId: input.callerBotId, templateId: tpl.id },
          ...(input.signal ? { signal: input.signal } : {}),
        },
      )
      return {
        ok: true,
        bot: {
          id: created.id,
          name: created.name,
          parentBotId: input.callerBotId,
          depth: check.nextDepth,
          homeDir: created.homeDir,
          backend: created.backend,
          cliHarnessId: created.cliHarnessId,
          cliModel: created.cliModel,
          cliReasoningEffort: created.cliReasoningEffort,
          model: created.model,
          templateProvenance: created.templateProvenance ?? provenance,
        },
      }
    } catch (error) {
      if (error instanceof LockAbortedError || input.signal?.aborted) {
        return { ok: false, code: 'aborted', reason: 'Aborted.' }
      }
      if (error instanceof TeamNameConflictError) {
        return {
          ok: false,
          code: 'invalid_input',
          reason: error.message,
          conflict: {
            code: error.code,
            slug: error.slug,
            ...(error.conflictingBotId ? { conflictingBotId: error.conflictingBotId } : {}),
            ...(error.conflictingBotName ? { conflictingBotName: error.conflictingBotName } : {}),
            ...(error.conflictingBotSlug !== undefined ? { conflictingBotSlug: error.conflictingBotSlug } : {}),
          },
        }
      }
      return {
        ok: false,
        code: 'error',
        reason: error instanceof Error ? error.message : String(error),
      }
    }
  }

  async function getSubBotStatusFromTool(input: {
    callerBotId: string
    targetBotId: string
  }): Promise<GetSubBotStatusResult> {
    const store = ensureDb()
    const allBots = store.listBots()
    const resolved = resolveBotTarget({
      callerBotId: input.callerBotId,
      ref: input.targetBotId,
      bots: allBots,
      scope: 'inspect_team',
    })
    if (!resolved.ok) {
      return {
        ok: false,
        code: resolved.code === 'self_target' ? 'access_denied' : resolved.code,
        reason: resolved.reason,
        ...(resolved.candidates ? { candidates: resolved.candidates } : {}),
      }
    }
    const target = resolved.bot
    const botsById = new Map(allBots.map((bot) => [bot.id, bot]))
    const groupsById = new Map(store.listGroups().map((group) => [group.id, group]))
    const resolvedSection = resolveEffectiveBotSection(target, botsById, groupsById)
    const parentMeta = resolveBotParentMetadata(target, botsById)
    const aboutPreview = formatBotAboutPreview(target.about)
    const handleScope = listHandleScopeCandidates(input.callerBotId, allBots, 'inspect_team')
    const baseHandleMeta = computeBotHandleMetadata(target, handleScope.candidates, {
      extraShadowIds: handleScope.extraShadowIds,
    })
    const teamId = resolveBotTeamId(target.id, allBots)
    const teamCollisions = teamId ? findTeamNameCollisions(listTeamMembers(teamId, allBots)) : null
    const memberIssues = teamCollisions?.issuesByBotId[target.id] ?? []
    const hasTeamIssue = memberIssues.length > 0
    const handleMeta: BotHandleMetadata = hasTeamIssue
      ? {
          handle: baseHandleMeta.handle,
          nameHandle: null,
          handles: [baseHandleMeta.handle],
          nameHandleShadowed:
            baseHandleMeta.nameHandleShadowed || memberIssues.some((i) => i.kind === 'collides_with_bot_id'),
          nameHandleAmbiguous:
            baseHandleMeta.nameHandleAmbiguous ||
            memberIssues.some((i) => i.kind === 'duplicate_name' || i.kind === 'duplicate_slug'),
        }
      : baseHandleMeta
    const derivedSlug = deriveBotNameSlug(target.name)
    const slug = !hasTeamIssue && derivedSlug && !isReservedTeamMemberSlug(derivedSlug) ? derivedSlug : null
    const mention = slug ? `@${slug}` : null
    const teamNameWarning = hasTeamIssue ? memberIssues.map((i) => i.message).join(' ') : null
    return {
      ok: true,
      status: statusSnapshotOfRecord(target, getBotDepth(target.id, allBots), {
        botKind: parentMeta.botKind,
        parentBotName: parentMeta.parentBotName,
        section: resolvedSection.section,
        sectionId: resolvedSection.sectionId,
        about: aboutPreview.about,
        aboutTruncated: aboutPreview.aboutTruncated,
        handles: handleMeta,
        slug,
        mention,
        teamNameWarning,
      }),
    }
  }

  async function getBotFromTool(input: {
    callerBotId: string
    targetBotId: string
  }): Promise<GetBotResult> {
    const store = ensureDb()
    const allBots = store.listBots()
    const groups = store.listGroups()
    const queried = queryBotForGet({
      callerBotId: input.callerBotId,
      targetBotId: input.targetBotId,
      bots: allBots,
      groups,
    })
    if (!queried.ok) {
      return {
        ok: false,
        code: queried.code,
        reason: queried.reason,
        ...(queried.candidates ? { candidates: queried.candidates } : {}),
      }
    }
    const match = queried.bot
    const snapshot = statusSnapshotOfRecord(match, match.depth, {
      botKind: match.botKind,
      parentBotName: match.parentBotName,
      section: match.section,
      sectionId: match.sectionId,
      about: match.about,
      aboutTruncated: false,
      handles: {
        handle: match.handle,
        nameHandle: match.nameHandle,
        handles: match.handles,
        nameHandleShadowed: match.nameHandleShadowed,
        nameHandleAmbiguous: match.nameHandleAmbiguous,
      },
      slug: match.slug,
      mention: match.mention,
      teamNameWarning: match.teamNameWarning ?? null,
    })
    return {
      ok: true,
      bot: {
        id: snapshot.id,
        name: snapshot.name,
        slug: match.slug,
        mention: match.mention,
        handle: match.handle,
        nameHandle: match.nameHandle,
        handles: match.handles,
        nameHandleShadowed: match.nameHandleShadowed,
        nameHandleAmbiguous: match.nameHandleAmbiguous,
        ...(match.teamNameWarning ? { teamNameWarning: match.teamNameWarning } : {}),
        about: match.about,
        botKind: snapshot.botKind,
        parentBotId: snapshot.parentBotId,
        parentBotName: snapshot.parentBotName,
        depth: snapshot.depth,
        relationship: match.relationship,
        section: snapshot.section,
        sectionId: snapshot.sectionId,
        backend: snapshot.backend,
        cliHarnessId: snapshot.cliHarnessId,
        cliModel: snapshot.cliModel,
        cliReasoningEffort: snapshot.cliReasoningEffort,
        state: snapshot.state,
        disabled: snapshot.disabled,
        busy: snapshot.busy,
        compacting: snapshot.compacting,
        waitingApproval: snapshot.waitingApproval,
        lastMessage: snapshot.lastMessage,
        lastMessageAt: snapshot.lastMessageAt,
        unread: snapshot.unread,
        queuedCount: snapshot.queuedCount,
        model: snapshot.model,
      },
    }
  }

  async function listBotsFromTool(input: {
    callerBotId: string
    scope: ListBotsScope
    search?: string
    section?: string
  }): Promise<ListSubBotsResult> {
    const store = ensureDb()
    const allBots = store.listBots()
    const groups = store.listGroups()
    const queried = queryBotsForList({
      callerBotId: input.callerBotId,
      bots: allBots,
      groups,
      scope: input.scope,
      search: input.search,
      section: input.section,
    })
    if (!queried.ok) {
      return { ok: false, code: queried.code, reason: queried.reason }
    }
    return {
      ok: true,
      scope: queried.scope,
      ...(queried.search ? { search: queried.search } : {}),
      ...(queried.section ? { section: queried.section } : {}),
      ...(queried.teamNameCollisions?.length ? { teamNameCollisions: queried.teamNameCollisions } : {}),
      callerIsSubBot: queried.callerIsSubBot,
      callerParentBotId: queried.callerParentBotId,
      bots: queried.bots.map((match) =>
        statusSnapshotOfRecord(match, match.depth, {
          botKind: match.botKind,
          parentBotName: match.parentBotName,
          relationship: match.relationship,
          section: match.section,
          sectionId: match.sectionId,
          about: match.aboutPreview,
          aboutTruncated: match.aboutTruncated,
          handles: {
            handle: match.handle,
            nameHandle: match.nameHandle,
            handles: match.handles,
            nameHandleShadowed: match.nameHandleShadowed,
            nameHandleAmbiguous: match.nameHandleAmbiguous,
          },
          slug: match.slug,
          mention: match.mention,
          teamNameWarning: match.teamNameWarning ?? null,
        }),
      ),
    }
  }

  async function updateBotFromTool(input: UpdateBotFromToolInput): Promise<UpdateBotFromToolResult> {
    if (input.signal?.aborted) {
      return { ok: false, code: 'aborted', reason: 'Aborted.' }
    }
    let store: BotsDb
    try {
      store = ensureDb()
    } catch (error) {
      return {
        ok: false,
        code: 'error',
        reason: error instanceof Error ? error.message : String(error),
      }
    }
    const allBots = store.listBots()
    const access = resolveOwnedTargetBot(input.callerBotId, input.targetBotId, allBots)
    if (!access.allowed) {
      return {
        ok: false,
        code: access.code,
        reason: access.reason,
        ...(access.candidates ? { candidates: access.candidates } : {}),
      }
    }
    const target = store.getBot(access.targetBotId)
    if (!target) {
      return { ok: false, code: 'not_found', reason: `Target bot "${access.targetBotId}" does not exist.` }
    }

    const patch = input.patch
    if (patch.name !== undefined && patch.name.trim() !== target.name.trim()) {
      const targetTeamId = target.parentBotId ?? target.id
      const uniqueness = validateTeamMemberNameUniqueness({
        name: patch.name,
        teamMembers: listTeamMembers(targetTeamId, allBots),
        excludeBotId: target.id,
      })
      if (!uniqueness.ok) {
        return {
          ok: false,
          code: 'invalid_args',
          reason: uniqueness.reason,
          conflict: {
            code: uniqueness.code,
            slug: uniqueness.slug,
            ...(uniqueness.conflictingBotId ? { conflictingBotId: uniqueness.conflictingBotId } : {}),
            ...(uniqueness.conflictingBotName ? { conflictingBotName: uniqueness.conflictingBotName } : {}),
            ...(uniqueness.conflictingBotSlug !== undefined
              ? { conflictingBotSlug: uniqueness.conflictingBotSlug }
              : {}),
          },
        }
      }
    }
    if (target.backend === 'cli-agent') {
      if (patch.model !== undefined) {
        return {
          ok: false,
          code: 'invalid_args',
          reason: 'Pi model override is not valid for CLI-backed bots; update cliModel instead.',
        }
      }
      if (patch.reasoningEffort !== undefined) {
        return {
          ok: false,
          code: 'invalid_args',
          reason: 'Pi reasoningEffort is not valid for CLI-backed bots; update cliReasoningEffort instead.',
        }
      }
      if (patch.mcpServers !== undefined) {
        return {
          ok: false,
          code: 'invalid_args',
          reason: 'MCP server assignments are not supported on CLI-backed bots.',
        }
      }
      if (patch.cliReasoningEffort !== undefined) {
        const check = validateCliBotReasoningEffort(
          patch.cliReasoningEffort,
          target.cliHarnessId ?? 'antigravity',
        )
        if (!check.ok) {
          return { ok: false, code: 'invalid_args', reason: check.error }
        }
      }
    } else {
      if (patch.cliModel !== undefined) {
        return {
          ok: false,
          code: 'invalid_args',
          reason: 'cliModel is only supported on CLI-backed bots.',
        }
      }
      if (patch.cliReasoningEffort !== undefined) {
        return {
          ok: false,
          code: 'invalid_args',
          reason: 'cliReasoningEffort is only supported on CLI-backed bots.',
        }
      }
    }

    let resolvedPiModel: AiModelRef | null | undefined = undefined
    if (target.backend === 'pi' && patch.model !== undefined) {
      if (patch.model === null) {
        resolvedPiModel = null
      } else {
        const modelCheck = await resolveOptionalSubBotModel(patch.model)
        if (!modelCheck.ok) {
          return { ok: false, code: 'invalid_args', reason: modelCheck.reason }
        }
        resolvedPiModel = modelCheck.model
      }
    }

    if (target.backend === 'pi' && patch.mcpServers !== undefined && options.mcp) {
      const mcpList = await options.mcp.list({ probe: false })
      const knownNames = new Set(mcpList.servers.map((s) => s.name))
      const unknown = patch.mcpServers.filter((name) => !knownNames.has(name))
      if (unknown.length > 0) {
        const available = [...knownNames]
        const availableHint =
          available.length > 0
            ? ` Available MCP servers: ${available.join(', ')}.`
            : ' No MCP servers are configured in this profile.'
        return {
          ok: false,
          code: 'invalid_args',
          reason: `Unknown MCP server(s): ${unknown.join(', ')}.${availableHint}`,
        }
      }
    }

    if (input.signal?.aborted) {
      return { ok: false, code: 'aborted', reason: 'Aborted.' }
    }

    const targetHomeDir = botHomeDir(target.id)
    let savedAvatarFile: { version: string; filePath: string } | undefined
    if (patch.avatarImagePath !== undefined) {
      const callerHome = input.callerHomeDir ?? botHomeDir(input.callerBotId)
      let resolvedPath = path.isAbsolute(patch.avatarImagePath)
        ? path.resolve(patch.avatarImagePath)
        : path.resolve(callerHome, patch.avatarImagePath)
      let stat = await fs.stat(resolvedPath).catch(() => null)
      if (!stat && !path.isAbsolute(patch.avatarImagePath) && target.id !== input.callerBotId) {
        const fallbackPath = path.resolve(targetHomeDir, patch.avatarImagePath)
        const fallbackStat = await fs.stat(fallbackPath).catch(() => null)
        if (fallbackStat) {
          resolvedPath = fallbackPath
          stat = fallbackStat
        }
      }
      if (!stat) {
        return {
          ok: false,
          code: 'invalid_args',
          reason: 'Avatar image file could not be found or read.',
        }
      }
      if (!stat.isFile()) {
        return {
          ok: false,
          code: 'invalid_args',
          reason: 'Avatar image path must point to a regular image file.',
        }
      }
      if (stat.size <= 0) {
        return {
          ok: false,
          code: 'invalid_args',
          reason: 'Avatar image file is empty.',
        }
      }
      if (stat.size > BOT_AVATAR_MAX_BYTES) {
        return {
          ok: false,
          code: 'invalid_args',
          reason: 'Avatar image exceeds the 5 MB size limit.',
        }
      }
      let rawBytes: Buffer
      try {
        rawBytes = await fs.readFile(resolvedPath)
      } catch {
        return {
          ok: false,
          code: 'invalid_args',
          reason: 'Avatar image file could not be read.',
        }
      }
      if (input.signal?.aborted) {
        return { ok: false, code: 'aborted', reason: 'Aborted.' }
      }
      const processor = options.avatarImageProcessor ?? processBotAvatarImage
      let normalized: Awaited<ReturnType<typeof processBotAvatarImage>>
      try {
        normalized = await processor(rawBytes)
      } catch (error) {
        return {
          ok: false,
          code: 'invalid_args',
          reason: error instanceof Error ? error.message : String(error),
        }
      }
      if (input.signal?.aborted) {
        return { ok: false, code: 'aborted', reason: 'Aborted.' }
      }
      try {
        const saved = await saveBotAvatarImageFile(targetHomeDir, normalized)
        savedAvatarFile = { version: saved.version, filePath: saved.filePath }
      } catch (error) {
        return {
          ok: false,
          code: 'error',
          reason: error instanceof Error ? error.message : String(error),
        }
      }
    }

    const updateInput: UpdateBotInput = {
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.about !== undefined ? { about: patch.about } : {}),
      ...(patch.instructions !== undefined ? { instructions: patch.instructions } : {}),
      ...(patch.avatarEmoji !== undefined ? { avatarEmoji: patch.avatarEmoji } : {}),
      ...(patch.avatarColor !== undefined ? { avatarColor: patch.avatarColor } : {}),
      ...(patch.avatarKind !== undefined ? { avatarKind: patch.avatarKind } : {}),
      ...(resolvedPiModel !== undefined ? { model: resolvedPiModel } : {}),
      ...(patch.reasoningEffort !== undefined ? { reasoningEffort: patch.reasoningEffort } : {}),
      ...(patch.cliModel !== undefined ? { cliModel: patch.cliModel } : {}),
      ...(patch.cliReasoningEffort !== undefined ? { cliReasoningEffort: patch.cliReasoningEffort } : {}),
      ...(patch.mcpServers !== undefined ? { mcpServers: patch.mcpServers } : {}),
    }

    try {
      const { updated, previous, changedFields } = await updateBotInternal(target.id, updateInput, {
        savedAvatarFile,
        removeAvatarImage: patch.removeAvatarImage === true,
        signal: input.signal,
        rejectMcpOnCli: true,
      })
      return {
        ok: true,
        isSelf: access.isSelf,
        changedFields,
        ...(updated.name !== previous.name ? { renamedFrom: previous.name } : {}),
        bot: {
          id: updated.id,
          name: updated.name,
          about: updated.about,
          instructions: updated.instructions,
          parentBotId: updated.parentBotId,
          backend: updated.backend,
          cliHarnessId: updated.cliHarnessId,
          cliModel: updated.cliModel,
          cliReasoningEffort: updated.cliReasoningEffort,
          model: updated.model,
          reasoningEffort: updated.reasoningEffort,
          mcpServers: [...updated.mcpServers],
          avatarKind: updated.avatarKind,
          avatarColor: updated.avatarColor,
          avatarEmoji: updated.avatarEmoji,
          avatarImageVersion: updated.avatarImageVersion,
        },
      }
    } catch (error) {
      if (savedAvatarFile) {
        await fs.rm(savedAvatarFile.filePath, { force: true }).catch(() => undefined)
      }
      if (error instanceof TeamNameConflictError) {
        return {
          ok: false,
          code: 'invalid_args',
          reason: error.message,
          conflict: {
            code: error.code,
            slug: error.slug,
            ...(error.conflictingBotId ? { conflictingBotId: error.conflictingBotId } : {}),
            ...(error.conflictingBotName ? { conflictingBotName: error.conflictingBotName } : {}),
            ...(error.conflictingBotSlug !== undefined ? { conflictingBotSlug: error.conflictingBotSlug } : {}),
          },
        }
      }
      const message = error instanceof Error ? error.message : String(error)
      return {
        ok: false,
        code: input.signal?.aborted ? 'aborted' : 'error',
        reason: message,
      }
    }
  }

  async function stopSubBotFromTool(input: {
    callerBotId: string
    targetBotId: string
  }): Promise<StopSubBotResult> {
    const store = ensureDb()
    const allBots = store.listBots()
    const resolved = resolveBotTarget({
      callerBotId: input.callerBotId,
      ref: input.targetBotId,
      bots: allBots,
      scope: 'stop_sub_bot',
    })
    if (!resolved.ok) {
      return {
        ok: false,
        code: resolved.code === 'self_target' ? 'access_denied' : resolved.code,
        reason: resolved.reason,
        ...(resolved.candidates ? { candidates: resolved.candidates } : {}),
      }
    }
    const target = resolved.bot
    if (target.disabled) {
      // Never clear a disabled bot's durable queue; a disabled bot has no active live run.
      return {
        ok: true,
        botId: target.id,
        botName: target.name,
        wasRunning: false,
      }
    }
    const live = resolvedLive.get(target.id)
    const wasRunning = Boolean(live && !live.disposed && (live.transcript.busy || live.compacting))
    if (live && !live.disposed) {
      clearAllIdleTimers(target.id)
      live.runToken++
      clearQueuedPrompts(target.id, { session: live })
      denyPendingForBot(target.id)
      if (wasRunning) {
        await abortHandle(live.handle)
      }
    } else if (getDurableQueuedCount(target.id) > 0) {
      clearQueuedPrompts(target.id)
    }
    return {
      ok: true,
      botId: target.id,
      botName: target.name,
      wasRunning,
    }
  }

  function claimReadyHeadForBot(botId: string, workerId = 'bot-drain'): QueueMessage<BotInboxItem> | null {
    if (closed || isBotDisabled(botId)) return null
    const nowMs = now()
    let queued: QueueMessage<BotInboxItem>[]
    try {
      queued = inboxQueues.peek<BotInboxItem>(BOT_INBOX_QUEUE_NAME, {
        state: 'queued',
        partitionKey: botInboxPartitionKey(botId),
        limit: 10,
      })
    } catch {
      return null
    }
    const ready = queued
      .filter((msg) => msg.availableAt <= nowMs && isBotInboxItem(msg.payload))
      .sort((a, b) => a.availableAt - b.availableAt || a.id.localeCompare(b.id))
    const head = ready[0]
    if (!head) return null
    return inboxQueues.claimById<BotInboxItem>(BOT_INBOX_QUEUE_NAME, head.id, {
      leaseMs: BOT_INBOX_LEASE_MS,
      workerId,
    })
  }

  function drainQueuedPrompt(session: LiveBotSession, expectedRunToken: number): boolean {
    if (closed || session.disposed || session.runToken !== expectedRunToken) return false
    if (isBotDisabled(session.botId)) return false
    if (session.pendingAdminToolsReload && !isCliSessionHandle(session.handle)) return false
    if (isSessionBusyOrManual(session)) return false
    if (dispatchingBots.has(session.botId) || blockedBots.has(session.botId)) return false
    const claimed = claimReadyHeadForBot(session.botId, 'bot-post-compact')
    if (!claimed || !isBotInboxItem(claimed.payload)) return false

    dispatchingBots.add(session.botId)
    currentlyDispatchingInboxIds.add(claimed.id)
    void (async () => {
      try {
        if (closed || session.disposed || session.runToken !== expectedRunToken || isBotDisabled(session.botId)) {
          inboxQueues.releaseClaim(claimed.id, {
            claimedBy: claimed.claimedBy ?? undefined,
            decrementAttempt: true,
          })
          return
        }
        await dispatchClaimedInboxMessage(
          claimed,
          () => {
            try {
              inboxQueues.ack(claimed.id, { claimedBy: claimed.claimedBy ?? undefined })
            } catch {
              // Ignore ack error during shutdown.
            }
          },
          (releaseOpts) => {
            try {
              inboxQueues.releaseClaim(claimed.id, {
                claimedBy: claimed.claimedBy ?? undefined,
                decrementAttempt: true,
                ...(releaseOpts?.payload ? { payload: releaseOpts.payload } : {}),
              })
            } catch {
              // Ignore release error during shutdown.
            }
          },
          { skipResumeCompaction: true },
        )
      } catch (error) {
        log.warn('failed to drain durable bot inbox after compaction', { botId: session.botId, error })
        try {
          inboxQueues.releaseClaim(claimed.id, {
            claimedBy: claimed.claimedBy ?? undefined,
            decrementAttempt: true,
          })
        } catch {
          // Ignore release error.
        }
      } finally {
        currentlyDispatchingInboxIds.delete(claimed.id)
        finishBotDispatch(session.botId)
      }
    })()
    return true
  }

  async function runIdleCompaction(session: LiveBotSession, reason: 'resume' | 'proactive'): Promise<void> {
    clearAllIdleTimers(session.botId)
    if (closed || session.disposed || !session.handle.compact) return
    if (isCliSessionHandle(session.handle) && session.handle.manualControlActive) return
    const record = tryEnsureDb()?.getBot(session.botId) ?? null
    if (record?.disabled) return
    const isCliBot = record?.backend === 'cli-agent' || isCliSessionHandle(session.handle)
    const startToken = session.runToken
    const anchorAt = session.idleCompactionAnchorAt ?? record?.idleCompactionAnchorAt ?? null
    session.compacting = true
    session.idleSinceAt = null
    session.lastAccessedAt = now()
    session.hasPendingCompactionStart = false
    session.compactionTerminalEmitted = false
    session.compactionTerminalOutcome = 'none'
    markIdleCompactionAttempted(session.botId, anchorAt)
    broadcastList()
    try {
      if (isCliBot) {
        await session.handle.compact()
      } else {
        await session.handle.compact(BOT_RESUME_COMPACTION_INSTRUCTIONS)
        syncPiSessionFile(session.botId, session.homeDir, session.handle)
      }
      if (
        !closed &&
        !session.disposed &&
        session.runToken === startToken &&
        !compactionOutcomeFailedOrCancelled(session)
      ) {
        recordIdleCompactionAnchor(session, now())
        clearLoadedSkillsAfterCompaction(session)
      }
    } catch (error: unknown) {
      if (!closed && !session.disposed) {
        if (session.runToken === startToken) {
          log.warn(
            reason === 'resume'
              ? 'resume compaction failed; proceeding with normal prompt'
              : 'proactive idle compaction failed',
            { botId: session.botId, error },
          )
        }
        if (!session.compactionTerminalEmitted) {
          if (session.runToken !== startToken || isCompactionAbortError(error)) {
            if (session.hasPendingCompactionStart) {
              emit(session, { type: 'notice', tone: 'info', text: 'Compaction cancelled.' })
            }
          } else {
            emit(session, { type: 'notice', tone: 'error', text: formatCompactionFailureNotice(error) })
          }
        }
      }
    } finally {
      if (!closed && !session.disposed && session.hasPendingCompactionStart && !session.compactionTerminalEmitted) {
        emit(session, {
          type: 'notice',
          tone: 'info',
          text: session.runToken !== startToken ? 'Compaction cancelled.' : COMPACTION_INTERRUPTED_NOTICE_TEXT,
        })
      }
      session.hasPendingCompactionStart = false
      session.compacting = false
      trimLiveTranscriptWindow(session)
      applyPendingShellTool(session)
      if (!closed) broadcastList()
      if (!drainQueuedPrompt(session, startToken)) {
        const disposedForAdminReload = applyPendingAdminToolsReload(session)
        if (!disposedForAdminReload) {
          applyPendingMcpReload(session)
          applyPendingModelAndReasoningSync(session)
        }
        if (!closed && !deletingBots.has(session.botId) && !isBotDisabled(session.botId) && getDurableQueuedCount(session.botId) > 0) {
          inboxQueues.notify(BOT_INBOX_QUEUE_NAME)
        } else if (!disposedForAdminReload && !closed && !session.disposed && !isBotDisabled(session.botId)) {
          session.idleSinceAt = now()
          armIdleDisposeTimer(session.botId, session)
          evictLruIdleLiveSessions()
        }
      }
    }
  }

  function armIdleTimer(botId: string, record: BotRecord, session: LiveBotSession): void {
    clearIdleTimer(botId)
    if (closed || session.disposed || record.disabled) return
    if (!session.handle.compact) return
    if (!botsSettings.proactiveIdleCompact || botsSettings.resumeCompactIdleMs <= 0) return
    const isBusyForIdleTimer = (s: LiveBotSession): boolean =>
      Boolean(
        s.transcript.busy ||
          s.compacting ||
          s.handle.isCompacting ||
          (isCliSessionHandle(s.handle) && s.handle.manualControlActive),
      )
    if (isBusyForIdleTimer(session) || session.pendingSteers.length > 0 || getDurableQueuedCount(botId) > 0) return
    const anchorAt = session.idleCompactionAnchorAt ?? record.idleCompactionAnchorAt
    if (anchorAt === null) return
    if (isIdleCompactionAttemptedForAnchor(botId, anchorAt)) return

    const remainingMs = Math.max(0, anchorAt + botsSettings.resumeCompactIdleMs - now())
    const delayMs = Math.min(remainingMs, MAX_TIMER_DELAY_MS)
    const timer = setTimeout(() => {
      idleTimers.delete(botId)
      if (closed || session.disposed) return
      const live = resolvedLive.get(botId)
      if (!live || live !== session || live.disposed) return
      if (isBusyForIdleTimer(live) || live.pendingSteers.length > 0 || getDurableQueuedCount(botId) > 0) return
      const current = ensureDb().getBot(botId)
      if (
        !current ||
        current.disabled ||
        !botsSettings.proactiveIdleCompact ||
        botsSettings.resumeCompactIdleMs <= 0
      ) {
        return
      }

      const latestAnchor = live.idleCompactionAnchorAt ?? current.idleCompactionAnchorAt
      if (latestAnchor === null) return
      if (isIdleCompactionAttemptedForAnchor(botId, latestAnchor)) {
        armIdleDisposeTimer(botId, live)
        return
      }
      const stillRemaining = latestAnchor + botsSettings.resumeCompactIdleMs - now()
      if (stillRemaining > 5) {
        armIdleTimer(botId, current, live)
        return
      }
      if (!live.handle.compact || !live.handle.model) return
      const stats = live.handle.getContextStats?.()
      const decision = evaluateResumeCompaction({
        now: Math.max(now(), latestAnchor + botsSettings.resumeCompactIdleMs),
        lastActivityAt: latestAnchor,
        idleThresholdMs: botsSettings.resumeCompactIdleMs,
        estimatedTokens: stats?.estimatedTokens ?? 0,
        estimatedTokensUnknown: stats?.estimatedTokensUnknown,
        minTokens: botsSettings.resumeCompactMinTokens,
        alreadyCompacted: stats?.alreadyCompacted ?? false,
        hasHistory: stats?.hasHistory ?? false,
      })
      if (!decision.shouldCompact) {
        armIdleDisposeTimer(botId, live)
        return
      }
      void runIdleCompaction(live, 'proactive')
    }, delayMs)
    timer.unref?.()
    idleTimers.set(botId, timer)
  }

  function denyPendingForBot(botId: string): void {
    for (const pending of [...approvals.values()]) {
      if (pending.botId !== botId) continue
      pending.resolve('deny')
    }
  }

  function persistItemAt(
    session: LiveBotSession,
    index: number,
    at: number,
    reservedId?: number,
  ): number | null {
    const item = session.transcript.items[index]
    if (!item || closed) return null
    if (item.kind === 'notice' && isTransientNotice(item)) return null
    const store = ensureDb()
    const existingRowId = getItemRowId(session, item)
    if (existingRowId !== undefined) {
      store.updateMessage(existingRowId, item, at)
      setItemRowId(session, item, existingRowId)
      return existingRowId
    }
    const rowId = store.insertMessage(session.botId, item, at, reservedId)
    setItemRowId(session, item, rowId)
    return rowId
  }

  /** Fold an event into the live session, persist finalized/stateful items to SQLite, and broadcast. */
  function emit(
    session: LiveBotSession,
    event: AgentChatEvent,
    emitOptions?: { reservedMessageId?: number; settledOrigin?: MessageOrigin },
  ): string | undefined {
    if (session.disposed || closed) return undefined
    const at = event.at ?? now()
    let stamped: AgentChatEvent = event.at === undefined ? { ...event, at } : event

    // Deny any still-waiting tool approvals before settling so `approval_done` precedes `settled`.
    if (stamped.type === 'settled') {
      denyPendingForBot(session.botId)
    }

    const prevItems = session.transcript.items
    const prevLength = prevItems.length
    session.transcript = applyAgentChatEvent(session.transcript, stamped)
    const items = session.transcript.items
    const store = ensureDb()

    if (stamped.type === 'user') {
      const idx = items.length - 1
      let messageId: string | undefined
      const rowId = persistItemAt(session, idx, at, emitOptions?.reservedMessageId)
      if (rowId !== null) {
        messageId = String(rowId)
        const updatedItem = items[idx]
        if (updatedItem?.kind === 'user') {
          const nextItem: AgentTranscriptItem = { ...updatedItem, id: messageId, at }
          const nextItems = items.slice()
          nextItems[idx] = nextItem
          session.transcript = {
            ...session.transcript,
            items: nextItems,
          }
          setItemRowId(session, nextItem, rowId)
          store.updateMessage(rowId, nextItem, at)
        }
        stamped = { ...stamped, messageId, timestamp: at }
      }
      session.lastActivityAt = at
      session.lastAccessedAt = at
      session.idleSinceAt = null
      const shouldResetAnchor = resetsIdleCompactionAnchor(stamped.origin)
      const shouldSeedAnchor = !shouldResetAnchor && session.idleCompactionAnchorAt === null
      let nextAnchorAt: number | undefined
      if (shouldResetAnchor) {
        session.idleCompactionAnchorAt = at
        compactionAttemptedAnchorByBot.delete(session.botId)
        nextAnchorAt = at
      } else if (shouldSeedAnchor) {
        session.idleCompactionAnchorAt = at
        nextAnchorAt = at
      }
      const isExternalOrigin = stamped.origin?.kind === 'bot' || stamped.origin?.kind === 'system'
      const isRoutineTrigger = stamped.origin?.kind === 'system' && stamped.origin.source === 'routine'
      const userTextPreview = stamped.text.trim() || formatAttachmentSummaryPreview(stamped.attachments)
      const preview = isRoutineTrigger
        ? ''
        : stamped.origin?.kind === 'bot'
          ? botMessagePreview(`from ${stamped.origin.botName || stamped.origin.botId}: ${userTextPreview}`)
          : stamped.origin?.kind === 'system'
            ? botMessagePreview(`${stamped.origin.label || 'System'}: ${userTextPreview}`)
            : botMessagePreview(userTextPreview)
      store.updateBot(session.botId, {
        ...(preview ? { lastMessage: preview } : {}),
        ...(isRoutineTrigger ? {} : { lastMessageAt: at }),
        ...(nextAnchorAt !== undefined ? { idleCompactionAnchorAt: nextAnchorAt } : {}),
        ...(!isExternalOrigin ? { unread: 0 } : {}),
        updatedAt: at,
      })
      emitAppEvent('bots:event', { botId: session.botId, event: stamped })
      options.eventBus?.publish('bot.message', {
        botId: session.botId,
        role: 'user',
        text: stamped.text,
        at,
      })
      broadcastList()
      return messageId
    }

    if (stamped.type === 'thinking') {
      session.activeTurnModelDelivered = true
    }

    if (stamped.type === 'text') {
      session.activeTurnModelDelivered = true
      session.activeTurnReplyText += stamped.delta
      emitAppEvent('bots:event', { botId: session.botId, event: stamped })
      return undefined
    }

    if (stamped.type === 'message_end') {
      const idx = items.length - 1
      const item = items[idx]
      let messageId: string | undefined
      if (item?.kind === 'assistant') {
        const reservedAssistantId = session.pendingAssistantReservedId ?? undefined
        session.pendingAssistantReservedId = null
        const rowId = persistItemAt(session, idx, at, reservedAssistantId)
        if (rowId !== null) {
          messageId = String(rowId)
          const nextItem: AgentTranscriptItem = { ...item, id: messageId, at }
          const nextItems = items.slice()
          nextItems[idx] = nextItem
          session.transcript = {
            ...session.transcript,
            items: nextItems,
          }
          setItemRowId(session, nextItem, rowId)
          store.updateMessage(rowId, nextItem, at)
          stamped = { ...stamped, messageId, timestamp: at }
        }
        const preview = botMessagePreview(item.text) || formatAttachmentSummaryPreview(item.attachments)
        if (item.error?.trim()) {
          session.activeTurnError = item.error.trim()
        } else if (!stamped.error) {
          session.activeTurnModelDelivered = true
        }
        const shouldResetAnchor = resetsIdleCompactionAnchor(session.activeOrigin)
        if (preview) {
          store.updateBot(session.botId, {
            lastMessage: preview,
            lastMessageAt: at,
            ...(shouldResetAnchor ? { idleCompactionAnchorAt: at } : {}),
            updatedAt: at,
          })
        } else if (shouldResetAnchor) {
          store.setIdleCompactionAnchor(session.botId, at)
        }
        if (shouldResetAnchor) {
          session.idleCompactionAnchorAt = at
          compactionAttemptedAnchorByBot.delete(session.botId)
        }
      } else if (resetsIdleCompactionAnchor(session.activeOrigin)) {
        session.idleCompactionAnchorAt = at
        compactionAttemptedAnchorByBot.delete(session.botId)
        store.setIdleCompactionAnchor(session.botId, at)
      }
      session.lastActivityAt = at
      session.lastAccessedAt = at
      syncPiSessionFile(session.botId, session.homeDir, session.handle)
      if (session.transcript.items.length > liveTranscriptWindowLimit * 2) {
        trimLiveTranscriptWindow(session, { allowDuringTurn: true })
      }
      emitAppEvent('bots:event', { botId: session.botId, event: stamped })
      if (item?.kind === 'assistant') {
        options.eventBus?.publish('bot.message', {
          botId: session.botId,
          role: 'assistant',
          text: item.text || formatAttachmentSummaryPreview(item.attachments),
          at,
        })
      }
      return messageId
    }

    if (stamped.type === 'tool_start') {
      session.activeTurnModelDelivered = true
      const idx = items.length - 1
      const rowId = persistItemAt(session, idx, at)
      let messageId: string | undefined
      if (rowId !== null) {
        messageId = String(rowId)
        const currentItem = items[idx]
        if (currentItem?.kind === 'tool' && currentItem.messageId !== messageId) {
          const nextItem: AgentTranscriptItem = { ...currentItem, messageId, at }
          const nextItems = items.slice()
          nextItems[idx] = nextItem
          session.transcript = { ...session.transcript, items: nextItems }
          setItemRowId(session, nextItem, rowId)
        }
      }
      const mcpBridgeManaged =
        isCliSessionHandle(session.handle) && session.handle.isMcpBridgeManagedToolCall(stamped.id)
      if (!mcpBridgeManaged) {
        if (!session.pendingToolMetrics.has(stamped.id)) {
          session.pendingToolMetrics.set(stamped.id, {
            toolName: canonicalizeBotToolName(stamped.name),
            startedAt: at,
          })
        }
        if (botsSettings.recordAiMetrics && session.activeLineage) {
          try {
            tryEnsureDb()?.metrics.incrementTurnToolCalls(session.activeLineage.turnId, 1, at)
          } catch {
            // Best-effort metric persistence.
          }
        }
      }
      emitAppEvent('bots:event', {
        botId: session.botId,
        event: compactToolEventForTransport({ ...stamped, timestamp: at }, messageId),
      })
      return
    }

    if (stamped.type === 'tool_end') {
      const idx = items.findIndex((item) => item.kind === 'tool' && item.id === stamped.id)
      let reconciledOutgoingId: string | undefined
      let toolRowId: number | null = null
      if (idx >= 0) {
        const currentTool = items[idx]
        if (
          currentTool?.kind === 'tool' &&
          !stamped.isError &&
          !currentTool.linkedOutgoingMessageId &&
          isToolEligibleForOutgoingReconciliation(currentTool, stamped.output)
        ) {
          const pendingList = session.pendingUnlinkedOutgoingByToolName.get(currentTool.name)
          const pending = pendingList
            ? takePendingOutgoingForTool(pendingList, currentTool, stamped.output, items)
            : undefined
          if (pendingList && pendingList.length === 0) {
            session.pendingUnlinkedOutgoingByToolName.delete(currentTool.name)
          }
          if (pending) {
            reconciledOutgoingId = pending.outgoingMessageId
            const updatedTool: AgentTranscriptItem = {
              ...currentTool,
              linkedOutgoingMessageId: reconciledOutgoingId,
            }
            const nextItems = items.slice()
            nextItems[idx] = updatedTool
            const outgoingIdx = nextItems.findIndex(
              (entry) =>
                (entry.kind === 'outgoing_bot_message' || entry.kind === 'outgoing_cli_agent_message') &&
                entry.id === reconciledOutgoingId,
            )
            if (outgoingIdx >= 0) {
              const outItem = nextItems[outgoingIdx] as Extract<
                AgentTranscriptItem,
                { kind: 'outgoing_bot_message' | 'outgoing_cli_agent_message' }
              >
              const updatedOut: AgentTranscriptItem = { ...outItem, toolCallId: currentTool.id }
              nextItems[outgoingIdx] = updatedOut
              const outRowId = getItemRowId(session, outItem)
              if (outRowId !== undefined) {
                setItemRowId(session, updatedOut, outRowId)
                store.updateMessage(outRowId, updatedOut, outItem.at ?? at)
              }
            }
            session.transcript = { ...session.transcript, items: nextItems }
            const existingRowId = getItemRowId(session, currentTool)
            if (existingRowId !== undefined) {
              setItemRowId(session, updatedTool, existingRowId)
            }
          }
        }
        if (
          currentTool?.kind === 'tool' &&
          !stamped.isError &&
          (currentTool.name === 'respond_to_team_message' || currentTool.name === 'respond_to_channel_message') &&
          session.pendingTeamResponseMeta
        ) {
          const teamResponseMeta = session.pendingTeamResponseMeta
          session.pendingTeamResponseMeta = null
          const updatedTool: AgentTranscriptItem = {
            ...currentTool,
            teamResponse: teamResponseMeta,
          }
          const nextItems = session.transcript.items.slice()
          nextItems[idx] = updatedTool
          session.transcript = { ...session.transcript, items: nextItems }
          const existingRowId = getItemRowId(session, currentTool)
          if (existingRowId !== undefined) {
            setItemRowId(session, updatedTool, existingRowId)
          }
        }
        toolRowId = persistItemAt(session, idx, at)
      }
      const mcpBridgeManaged =
        isCliSessionHandle(session.handle) && session.handle.isMcpBridgeManagedToolCall(stamped.id)
      const pendingMetric = mcpBridgeManaged ? undefined : session.pendingToolMetrics.get(stamped.id)
      if (pendingMetric && !pendingMetric.recorded) {
        const toolItem = idx >= 0 ? session.transcript.items[idx] : undefined
        const resolvedToolName =
          pendingMetric.toolName || (toolItem?.kind === 'tool' ? toolItem.name : '')
        if (resolvedToolName) {
          recordToolCallMetricForSession(session.botId, () => session.botName, session, {
            toolCallId: stamped.id,
            toolName: resolvedToolName,
            startedAt: pendingMetric.startedAt,
            completedAt: at,
            durationMs: stamped.durationMs ?? Math.max(0, at - pendingMetric.startedAt),
            isError: Boolean(stamped.isError),
            aborted: Boolean(
              stamped.isError &&
                typeof stamped.output === 'string' &&
                /^operation aborted\b/i.test(stamped.output.trim()),
            ),
            errorText: stamped.isError ? stamped.output : null,
            activeLineage: session.activeLineage ?? null,
          })
        }
      }
      const builtinAudit = session.pendingBuiltinAudit.get(stamped.id)
      if (builtinAudit) {
        session.pendingBuiltinAudit.delete(stamped.id)
        recordBotToolActivity({
          botId: session.botId,
          botName: session.botName,
          toolName: builtinAudit.toolName,
          toolLabel: builtinAudit.toolLabel,
          category: builtinAudit.category,
          detail: builtinAudit.detail,
          at: builtinAudit.startedAt,
          durationMs: stamped.durationMs ?? Math.max(0, at - builtinAudit.startedAt),
          ok: !stamped.isError,
          error: stamped.isError ? stamped.output : '',
        })
      }
      if (session.transcript.items.length > liveTranscriptWindowLimit * 2) {
        trimLiveTranscriptWindow(session, { allowDuringTurn: true })
      }
      const toolEndEvent: AgentChatEvent = reconciledOutgoingId
        ? { ...stamped, linkedOutgoingMessageId: reconciledOutgoingId }
        : stamped
      emitAppEvent('bots:event', {
        botId: session.botId,
        event: compactToolEventForTransport(toolEndEvent, toolRowId !== null ? String(toolRowId) : undefined),
      })
      return
    }

    if (stamped.type === 'approval') {
      const toolIdx = items.findIndex((item) => item.kind === 'tool' && item.id === stamped.toolCallId)
      const targetIdx = toolIdx >= 0 ? toolIdx : items.length - 1
      if (targetIdx >= 0) persistItemAt(session, targetIdx, at)
      emitAppEvent('bots:event', { botId: session.botId, event: stamped })
      broadcastList()
      return
    }

    if (stamped.type === 'approval_done') {
      const targetIdx = items.findIndex(
        (item) =>
          (item.kind === 'approval' && item.requestId === stamped.requestId) ||
          (item.kind === 'tool' && item.approval?.requestId === stamped.requestId),
      )
      if (targetIdx >= 0) persistItemAt(session, targetIdx, at)
      emitAppEvent('bots:event', { botId: session.botId, event: stamped })
      broadcastList()
      return
    }

    if (stamped.type === 'notice') {
      if (isCompactionStartNotice(stamped)) {
        session.hasPendingCompactionStart = true
        session.compactionTerminalOutcome = 'none'
      } else if (isTerminalCompactionNotice(stamped)) {
        session.hasPendingCompactionStart = false
        session.compactionTerminalEmitted = true
        const trimmed = stamped.text.trim()
        if (stamped.tone === 'error' || trimmed.startsWith('Compaction failed')) {
          session.compactionTerminalOutcome = 'failed'
        } else if (trimmed === 'Compaction cancelled.') {
          session.compactionTerminalOutcome = 'cancelled'
        } else {
          session.compactionTerminalOutcome = 'succeeded'
          if (!session.compacting) {
            recordIdleCompactionAnchor(session, at)
            clearLoadedSkillsAfterCompaction(session)
          }
        }
      }
      if (stamped.tone === 'error' && stamped.text.trim() && !session.activeTurnError) {
        session.activeTurnError = stamped.text.trim()
      }
      let messageId: string | undefined
      if (items.length > prevLength && !isTransientNotice(stamped)) {
        const idx = items.length - 1
        const rowId = persistItemAt(session, idx, at)
        if (rowId !== null) {
          messageId = String(rowId)
          const currentItem = items[idx]
          if (currentItem?.kind === 'notice') {
            const nextItem: AgentTranscriptItem = { ...currentItem, id: messageId, at }
            const nextItems = items.slice()
            nextItems[idx] = nextItem
            session.transcript = {
              ...session.transcript,
              items: nextItems,
            }
            setItemRowId(session, nextItem, rowId)
            store.updateMessage(rowId, nextItem, at)
          }
        }
      }
      emitAppEvent('bots:event', {
        botId: session.botId,
        event: { ...stamped, ...(messageId ? { messageId } : {}), timestamp: at },
      })
      return
    }

    if (stamped.type === 'notification') {
      const idx = items.length - 1
      let messageId: string | undefined
      const rowId = persistItemAt(session, idx, at)
      if (rowId !== null) {
        messageId = String(rowId)
        const currentItem = items[idx]
        if (currentItem?.kind === 'notification') {
          const nextItem: AgentTranscriptItem = { ...currentItem, id: messageId, at }
          const nextItems = items.slice()
          nextItems[idx] = nextItem
          session.transcript = {
            ...session.transcript,
            items: nextItems,
          }
          setItemRowId(session, nextItem, rowId)
          store.updateMessage(rowId, nextItem, at)
        }
      }
      const preview = formatBotNotificationPreview(stamped.title, stamped.message)
      const record = store.getBot(session.botId)
      if (record) {
        store.updateBot(session.botId, {
          ...(preview ? { lastMessage: preview } : {}),
          lastMessageAt: at,
          unread: record.unread + 1,
          updatedAt: at,
        })
      }
      if (session.transcript.items.length > liveTranscriptWindowLimit * 2) {
        trimLiveTranscriptWindow(session, { allowDuringTurn: true })
      }
      emitAppEvent('bots:event', {
        botId: session.botId,
        event: { ...stamped, ...(messageId ? { messageId } : {}), timestamp: at },
      })
      broadcastList()
      return messageId
    }

    if (stamped.type === 'outgoing_bot_message') {
      const idx = items.length - 1
      let messageId: string | undefined
      const rowId = persistItemAt(session, idx, at, emitOptions?.reservedMessageId)
      if (rowId !== null) {
        messageId = String(rowId)
        const currentItem = items[idx]
        if (currentItem?.kind === 'outgoing_bot_message') {
          const nextItem: AgentTranscriptItem = { ...currentItem, id: messageId, at }
          const nextItems = items.slice()
          nextItems[idx] = nextItem
          let matchedToolIdx = -1
          if (stamped.toolCallId) {
            matchedToolIdx = nextItems.findIndex((entry, entryIdx) => {
              if (entry.kind !== 'tool' || entry.id !== stamped.toolCallId || entry.status === 'error') {
                return false
              }
              const prevEntry = prevItems[entryIdx]
              return !(prevEntry?.kind === 'tool' && prevEntry.linkedOutgoingMessageId)
            })
            if (matchedToolIdx >= 0) {
              const matchedTool = nextItems[matchedToolIdx] as Extract<AgentTranscriptItem, { kind: 'tool' }>
              const updatedTool: AgentTranscriptItem = {
                ...matchedTool,
                linkedOutgoingMessageId: messageId,
              }
              nextItems[matchedToolIdx] = updatedTool
              const toolRowId = getItemRowId(session, matchedTool)
              if (toolRowId !== undefined) {
                setItemRowId(session, updatedTool, toolRowId)
                store.updateMessage(toolRowId, updatedTool, matchedTool.at ?? at)
              }
            }
          }
          if (matchedToolIdx < 0) {
            const list = session.pendingUnlinkedOutgoingByToolName.get(stamped.toolName) ?? []
            list.push({
              outgoingMessageId: messageId,
              ...(stamped.toolCallId ? { mcpToolCallId: stamped.toolCallId } : {}),
            })
            session.pendingUnlinkedOutgoingByToolName.set(stamped.toolName, list)
          }
          session.transcript = {
            ...session.transcript,
            items: nextItems,
          }
          setItemRowId(session, nextItem, rowId)
          store.updateMessage(rowId, nextItem, at)
        }
      }
      const bodyPreview = stamped.text.trim() || formatAttachmentSummaryPreview(stamped.attachments)
      const recipient = stamped.targetBotName?.trim() || stamped.targetBotId
      const listPreview = botMessagePreview(
        recipient && bodyPreview ? `To ${recipient}: ${bodyPreview}` : bodyPreview || (recipient ? `To ${recipient}` : ''),
      )
      const record = store.getBot(session.botId)
      if (record) {
        store.updateBot(session.botId, {
          ...(listPreview ? { lastMessage: listPreview } : {}),
          lastMessageAt: at,
          updatedAt: at,
        })
      }
      if (session.transcript.items.length > liveTranscriptWindowLimit * 2) {
        trimLiveTranscriptWindow(session, { allowDuringTurn: true })
      }
      emitAppEvent('bots:event', {
        botId: session.botId,
        event: { ...stamped, ...(messageId ? { messageId } : {}), timestamp: at },
      })
      broadcastList()
      return messageId
    }

    if (stamped.type === 'outgoing_cli_agent_message') {
      const existingIdx = prevItems.findIndex(
        (entry) =>
          entry.kind === 'outgoing_cli_agent_message' &&
          ((stamped.messageId !== undefined && entry.id === stamped.messageId) ||
            (stamped.toolCallId !== undefined && entry.toolCallId === stamped.toolCallId)),
      )
      if (existingIdx >= 0) {
        const existingItem = prevItems[existingIdx] as Extract<
          AgentTranscriptItem,
          { kind: 'outgoing_cli_agent_message' }
        >
        const existingRowId = getItemRowId(session, existingItem)
        const updatedEntry = items[existingIdx]
        if (existingRowId !== undefined && updatedEntry && updatedEntry !== existingItem) {
          setItemRowId(session, updatedEntry, existingRowId)
          store.updateMessage(existingRowId, updatedEntry, updatedEntry.at ?? at)
        }
        return existingRowId !== undefined ? String(existingRowId) : existingItem.id
      }

      const idx = items.length - 1
      let messageId: string | undefined
      const rowId = persistItemAt(session, idx, at, emitOptions?.reservedMessageId)
      if (rowId !== null) {
        messageId = String(rowId)
        const currentItem = items[idx]
        if (currentItem?.kind === 'outgoing_cli_agent_message') {
          const nextItem: AgentTranscriptItem = { ...currentItem, id: messageId, at }
          const nextItems = items.slice()
          nextItems[idx] = nextItem
          let matchedToolIdx = -1
          if (stamped.toolCallId) {
            matchedToolIdx = nextItems.findIndex((entry, entryIdx) => {
              if (entry.kind !== 'tool' || entry.id !== stamped.toolCallId || entry.status === 'error') {
                return false
              }
              const prevEntry = prevItems[entryIdx]
              return !(prevEntry?.kind === 'tool' && prevEntry.linkedOutgoingMessageId)
            })
            if (matchedToolIdx >= 0) {
              const matchedTool = nextItems[matchedToolIdx] as Extract<AgentTranscriptItem, { kind: 'tool' }>
              const updatedTool: AgentTranscriptItem = {
                ...matchedTool,
                linkedOutgoingMessageId: messageId,
              }
              nextItems[matchedToolIdx] = updatedTool
              const toolRowId = getItemRowId(session, matchedTool)
              if (toolRowId !== undefined) {
                setItemRowId(session, updatedTool, toolRowId)
                store.updateMessage(toolRowId, updatedTool, matchedTool.at ?? at)
              }
            }
          }
          if (matchedToolIdx < 0) {
            const list = session.pendingUnlinkedOutgoingByToolName.get(stamped.toolName) ?? []
            list.push({
              outgoingMessageId: messageId,
              ...(stamped.toolCallId ? { mcpToolCallId: stamped.toolCallId } : {}),
              cliAgentId: stamped.cliAgentId,
            })
            session.pendingUnlinkedOutgoingByToolName.set(stamped.toolName, list)
          }
          session.transcript = {
            ...session.transcript,
            items: nextItems,
          }
          setItemRowId(session, nextItem, rowId)
          store.updateMessage(rowId, nextItem, at)
        }
      }
      const bodyPreview = stamped.text.trim()
      const recipient = stamped.cliAgentName?.trim() || stamped.cliAgentId
      const listPreview = botMessagePreview(
        recipient && bodyPreview ? `To ${recipient}: ${bodyPreview}` : bodyPreview || (recipient ? `To ${recipient}` : ''),
      )
      const record = store.getBot(session.botId)
      if (record) {
        store.updateBot(session.botId, {
          ...(listPreview ? { lastMessage: listPreview } : {}),
          lastMessageAt: at,
          updatedAt: at,
        })
      }
      if (session.transcript.items.length > liveTranscriptWindowLimit * 2) {
        trimLiveTranscriptWindow(session, { allowDuringTurn: true })
      }
      emitAppEvent('bots:event', {
        botId: session.botId,
        event: { ...stamped, ...(messageId ? { messageId } : {}), timestamp: at },
      })
      broadcastList()
      return messageId
    }

    if (stamped.type === 'settled') {
      if (!session.compacting) {
        session.hasPendingCompactionStart = false
      }
      // Flush any unfinished mutating built-in tool audits if the run settled early (e.g. aborted).
      for (const pendingAudit of session.pendingBuiltinAudit.values()) {
        recordBotToolActivity({
          botId: session.botId,
          botName: session.botName,
          toolName: pendingAudit.toolName,
          toolLabel: pendingAudit.toolLabel,
          category: pendingAudit.category,
          detail: pendingAudit.detail,
          at: pendingAudit.startedAt,
          durationMs: Math.max(0, at - pendingAudit.startedAt),
          ok: false,
          error: stamped.aborted ? 'Stopped.' : 'Interrupted.',
        })
      }
      session.pendingBuiltinAudit.clear()
      session.pendingUnlinkedOutgoingByToolName.clear()

      // Persist only unpersisted or settled-modified items (e.g. aborted assistant stream, stopped notice, running tools closed on abort).
      let updatedItems: AgentTranscriptItem[] | null = null
      for (let i = 0; i < items.length; i++) {
        const item = items[i]
        if (item.kind === 'notice' && isTransientNotice(item)) continue
        const alreadyPersisted = getItemRowId(session, item) !== undefined
        const changedOnSettle = i >= prevItems.length || items[i] !== prevItems[i]
        if (!alreadyPersisted || changedOnSettle) {
          const rowId = persistItemAt(session, i, item.at ?? at)
          if (
            rowId !== null &&
            (item.kind === 'assistant' ||
              item.kind === 'user' ||
              item.kind === 'notice' ||
              item.kind === 'notification' ||
              item.kind === 'outgoing_bot_message' ||
              item.kind === 'outgoing_cli_agent_message') &&
            !item.id
          ) {
            const nextItem: AgentTranscriptItem = { ...item, id: String(rowId), at: item.at ?? at }
            if (!updatedItems) updatedItems = items.slice()
            updatedItems[i] = nextItem
            setItemRowId(session, nextItem, rowId)
            store.updateMessage(rowId, nextItem, item.at ?? at)
          }
        }
      }
      if (updatedItems) {
        session.transcript = { ...session.transcript, items: updatedItems }
      }
      session.lastActivityAt = at
      session.lastAccessedAt = at
      session.idleSinceAt = at
      session.activeTurnStartRowId = null
      session.activeTurnUserMessageId = null
      const settledOrigin =
        emitOptions && 'settledOrigin' in emitOptions ? emitOptions.settledOrigin : session.activeOrigin
      const shouldResetAnchor = resetsIdleCompactionAnchor(settledOrigin)
      const shouldSeedAnchor = !shouldResetAnchor && session.idleCompactionAnchorAt === null
      let nextAnchorAt: number | undefined
      if (shouldResetAnchor) {
        session.idleCompactionAnchorAt = at
        compactionAttemptedAnchorByBot.delete(session.botId)
        nextAnchorAt = at
      } else if (shouldSeedAnchor) {
        session.idleCompactionAnchorAt = at
        nextAnchorAt = at
      }
      syncPiSessionFile(session.botId, session.homeDir, session.handle)
      const preview = latestMessagePreview(session.transcript.items, at)
      const record = store.getBot(session.botId)
      if (record) {
        store.updateBot(session.botId, {
          ...(preview ? { lastMessage: preview.text, lastMessageAt: preview.at } : { lastMessageAt: at }),
          ...(nextAnchorAt !== undefined ? { idleCompactionAnchorAt: nextAnchorAt } : {}),
          ...(!stamped.aborted ? { unread: record.unread + 1 } : {}),
          updatedAt: at,
        })
      }
      trimLiveTranscriptWindow(session)
      emitAppEvent('bots:event', { botId: session.botId, event: stamped })
      options.eventBus?.publish('bot.settled', {
        botId: session.botId,
        aborted: Boolean(stamped.aborted),
        ...(record?.parentBotId ? { parentBotId: record.parentBotId } : {}),
        at,
      })
      broadcastList()
      return
    }

    emitAppEvent('bots:event', { botId: session.botId, event: stamped })
  }

  function askUser(
    session: LiveBotSession,
    toolCallId: string,
    tool: string,
    summary: string,
    approvalOptions: { allowAlways: boolean; input?: string },
  ): Promise<AgentApproval> {
    const requestId = randomUUID()
    return new Promise<AgentApproval>((resolve) => {
      approvals.set(requestId, {
        botId: session.botId,
        tool,
        resolve: (answer) => {
          approvals.delete(requestId)
          emit(session, { type: 'approval_done', requestId, allowed: answer !== 'deny' })
          if (session.activeWaitTaskIds.size > 0 && !hasPendingApproval(session.transcript)) {
            const ts = now()
            const store = tryEnsureDb()
            for (const wtId of session.activeWaitTaskIds) {
              const updated = store?.updateWaitTaskStatus(wtId, { status: 'running', updatedAt: ts })
              if (updated && updated.status === 'running') {
                notifyWaitTasksChanged(updated.ownerBotId, 'wait_running')
              }
            }
          }
          resolve(answer)
        },
      })
      emit(session, {
        type: 'approval',
        requestId,
        toolCallId,
        tool,
        summary,
        ...(approvalOptions.input !== undefined ? { input: approvalOptions.input } : {}),
        ...(approvalOptions.allowAlways ? {} : { allowAlways: false }),
      })
      if (session.activeWaitTaskIds.size > 0) {
        const ts = now()
        const store = tryEnsureDb()
        for (const wtId of session.activeWaitTaskIds) {
          const updated = store?.updateWaitTaskStatus(wtId, { status: 'waiting_approval', updatedAt: ts })
          if (updated && updated.status === 'waiting_approval') {
            notifyWaitTasksChanged(updated.ownerBotId, 'wait_approval')
          }
        }
      }
    })
  }

  function handleBackendEvent(session: LiveBotSession, event: AgentChatSessionEvent): void {
    if (session.disposed || closed) return
    if (event.type === 'steer_delivered') {
      const delivered = session.pendingSteers.shift()
      if (!delivered) return
      stopSteerHeartbeat(delivered)
      emit(session, { type: 'queued_removed', id: delivered.inboxId })
      const currentIsBudgetExemptSystem =
        session.activeOrigin?.kind === 'system' &&
        (session.activeOrigin.source === 'routine' ||
          session.activeOrigin.source === CLI_AGENT_WATCH_ORIGIN_SOURCE ||
          session.activeOrigin.source === TEAM_CARD_WATCH_ORIGIN_SOURCE ||
          session.activeOrigin.source === TEAM_CARD_MENTION_ORIGIN_SOURCE ||
          session.activeOrigin.source === TEAM_CARD_REMINDER_ORIGIN_SOURCE)
      const currentExternal = session.activeOrigin?.kind === 'bot' || session.activeOrigin?.kind === 'system'
      const deliveredExternal = delivered.item.origin?.kind === 'bot' || delivered.item.origin?.kind === 'system'
      if (currentExternal && !deliveredExternal) {
        if (!currentIsBudgetExemptSystem) {
          const turnTokens =
            estimatePromptTokens(session.activeTurnPromptText) + estimatePromptTokens(session.activeTurnReplyText)
          communicationGuard.recordTurnTokens(session.botId, turnTokens)
        }
        session.activeOrigin = undefined
        session.activeChain = undefined
        session.activeTurnPromptText = delivered.item.text
        session.activeTurnReplyText = ''
      } else if (deliveredExternal) {
        session.activeOrigin = delivered.item.origin
        session.activeChain = delivered.item.chain
        session.activeTurnPromptText = session.activeTurnPromptText
          ? `${session.activeTurnPromptText}\n${delivered.item.text}`
          : delivered.item.text
      } else {
        session.activeTurnPromptText = session.activeTurnPromptText
          ? `${session.activeTurnPromptText}\n${delivered.item.text}`
          : delivered.item.text
      }
      const deliveredMsgId = emitUserPromptEntry(session, delivered, delivered.reservedMessageId)
      if (delivered.item.origin?.kind === 'bot') {
        session.pendingResponseObligation = buildPendingResponseContext({
          origin: delivered.item.origin,
          chain: delivered.item.chain,
          inboundMessageId: deliveredMsgId,
          senderMessageId: delivered.item.senderMessageId,
          lineage: session.activeLineage,
          waitTaskId: delivered.item.waitTaskId,
        })
      } else if (deliveredExternal) {
        session.pendingResponseObligation = null
      } else if (currentExternal && !deliveredExternal) {
        session.pendingResponseObligation = null
      }
      if (delivered.item.waitTaskId) {
        session.activeWaitTaskIds.add(delivered.item.waitTaskId)
        const ts = now()
        const updatedWait = tryEnsureDb()?.updateWaitTaskTargetDispatch(delivered.item.waitTaskId, {
          status: 'running',
          targetMessageId: deliveredMsgId ?? null,
          targetTurnId: session.activeLineage?.turnId ?? null,
          startedAt: ts,
          updatedAt: ts,
        })
        if (updatedWait) {
          notifyWaitTasksChanged(updatedWait.ownerBotId, 'wait_running')
        }
      }
      rememberDispatchedInboxId(delivered.inboxId)
      if (botsSettings.recordAiMetrics && session.activeLineage) {
        try {
          tryEnsureDb()?.metrics.recordTurnSteer(session.activeLineage.turnId, now())
        } catch {
          // Best-effort metric persistence.
        }
      }
      try {
        inboxQueues.ack(delivered.inboxId, { claimedBy: delivered.claimedBy })
      } catch (error) {
        log.warn('failed to ack delivered steer in durable bot.inbox', {
          botId: session.botId,
          inboxId: delivered.inboxId,
          error,
        })
      }
      broadcastList()
      return
    }
    if (event.type === 'settled') {
      const settledOrigin = session.activeOrigin
      const settledChain = session.activeChain ?? null
      const settledLineage = session.activeLineage ?? null
      const settledObligation = session.pendingResponseObligation
      const settledWokeOwner = session.activeTurnWokeOwner
      const settledPromptText = session.activeTurnPromptText
      const settledReplyText = session.activeTurnReplyText
      const settledTurnError = session.activeTurnError
      const settledPendingSkillNotices = session.pendingSkillNotices.slice()
      const settledModelDelivered = session.activeTurnModelDelivered
      const wasManualAbort = session.manualAbortPending
      const wasTaskCancelAbort = session.taskCancelAbortPending
      const settledWaitTaskIds = [...session.activeWaitTaskIds]
      if (session.pendingToolMetrics.size > 0) {
        const settledAt = event.at ?? now()
        for (const [toolCallId, pending] of [...session.pendingToolMetrics.entries()]) {
          if (pending.recorded) continue
          recordToolCallMetricForSession(session.botId, () => session.botName, session, {
            toolCallId,
            toolName: pending.toolName,
            startedAt: pending.startedAt,
            completedAt: settledAt,
            durationMs: Math.max(0, settledAt - pending.startedAt),
            isError: true,
            aborted: Boolean(event.aborted) && !pending.preOutcome,
            errorText: pending.blockReason ?? (event.aborted ? 'Operation aborted' : 'Tool did not complete'),
            activeLineage: settledLineage,
          })
        }
      }
      if (botsSettings.recordAiMetrics && settledLineage) {
        try {
          const finAt = event.at ?? now()
          const turnStatus = event.aborted ? 'aborted' : settledTurnError ? 'failed' : 'succeeded'
          tryEnsureDb()?.metrics.finishTurn({
            turnId: settledLineage.turnId,
            finishedAt: finAt,
            status: turnStatus,
            errorCategory:
              turnStatus === 'succeeded'
                ? null
                : classifyMetricErrorCategory(turnStatus === 'aborted' ? 'aborted' : 'error', null, settledTurnError),
            errorMessage: settledTurnError,
          })
          emitAppEvent('bots:metrics', {
            botId: session.botId,
            traceId: settledLineage.traceId,
            turnId: settledLineage.turnId,
            at: finAt,
          })
        } catch {
          // Best-effort metric persistence.
        }
      }
      const isRoutineOrigin = settledOrigin?.kind === 'system' && settledOrigin.source === 'routine'
      const isWatchOrigin =
        settledOrigin?.kind === 'system' && settledOrigin.source === CLI_AGENT_WATCH_ORIGIN_SOURCE
      const isTeamCardWatchOrigin =
        settledOrigin?.kind === 'system' &&
        (settledOrigin.source === TEAM_CARD_WATCH_ORIGIN_SOURCE ||
          settledOrigin.source === TEAM_CARD_MENTION_ORIGIN_SOURCE ||
          settledOrigin.source === TEAM_CARD_REMINDER_ORIGIN_SOURCE)
      if (
        (settledOrigin?.kind === 'bot' ||
          (settledOrigin?.kind === 'system' && !isRoutineOrigin && !isWatchOrigin && !isTeamCardWatchOrigin)) &&
        !event.aborted
      ) {
        const turnTokens =
          estimatePromptTokens(settledPromptText) + estimatePromptTokens(settledReplyText)
        communicationGuard.recordTurnTokens(session.botId, turnTokens)
      }
      clearActiveTurn(session)
      applyPendingShellTool(session)

      const notifyRoutineSettled = (): void => {
        if (isRoutineOrigin && settledOrigin.runId) {
          options.getRoutineService?.()?.onRoutineTurnSettled(settledOrigin.runId, {
            aborted: Boolean(event.aborted),
            manualAbort: wasManualAbort,
            turnError: settledTurnError,
          })
        }
      }

      let waitTasksReconciled = false
      const notifyWaitTasksSettled = (): void => {
        if (waitTasksReconciled) return
        waitTasksReconciled = true
        reconcileSettledWaitTasks({
          waitTaskIds: settledWaitTaskIds,
          aborted: Boolean(event.aborted),
          manualAbort: wasManualAbort,
          turnError: settledTurnError,
          finishedAt: event.at ?? now(),
        })
      }

      if (event.aborted) {
        session.runToken++
        session.pendingImageDescriptions.length = 0
        rollbackStagedAttachments(session)
        const isCliManualTerminalCancel =
          !wasManualAbort &&
          isCliSessionHandle(session.handle) &&
          session.handle.lastAbortWasManualTerminalCancel
        if (!isCliManualTerminalCancel && !wasTaskCancelAbort) {
          clearQueuedPrompts(session.botId, { manualAbort: wasManualAbort, session })
        }
        emit(session, event, { settledOrigin })
        notifyRoutineSettled()
        notifyWaitTasksSettled()
        const disposedForAdminReload = applyPendingAdminToolsReload(session)
        if (!disposedForAdminReload) {
          applyPendingMcpReload(session)
          applyPendingModelAndReasoningSync(session)
          const record = ensureDb().getBot(session.botId)
          if (record) armIdleTimer(session.botId, record, session)
          armIdleDisposeTimer(session.botId, session)
          evictLruIdleLiveSessions()
        }
        if (
          !closed &&
          !deletingBots.has(session.botId) &&
          (wasTaskCancelAbort ||
            (isCliManualTerminalCancel &&
              isCliSessionHandle(session.handle) &&
              !session.handle.manualControlActive)) &&
          getDurableQueuedCount(session.botId) > 0
        ) {
          inboxQueues.notify(BOT_INBOX_QUEUE_NAME)
        }
        return
      }
      const turnStartRowId = session.activeTurnStartRowId
      const settledImageIds = session.pendingImageDescriptions.splice(0)
      if (!settledTurnError && settledModelDelivered && settledPendingSkillNotices.length > 0) {
        commitPendingSkillNotices(session.botId, settledPendingSkillNotices)
      }
      commitStagedAttachments(session, settledImageIds, event.at ?? now(), turnStartRowId)
      if (settledImageIds.length > 0) {
        runBackgroundImageDescriptions(
          session.botId,
          settledImageIds,
          session.handle.model,
          session.handle.prepareImageForModel ? (filePath) => session.handle.prepareImageForModel!(filePath) : undefined,
          settledLineage,
        )
      }
      // If pending steers did not fire `steer_delivered` before the active turn settled,
      // promote them to front-of-queue dispatch ahead of remaining durable inbox items.
      // When a Pi admin-tools reload is pending, release all unsettled steers back to the front
      // of the durable inbox instead so the refreshed session picks them up with updated tools.
      if (session.pendingSteers.length > 0) {
        const unsettledSteers = session.pendingSteers.splice(0)
        session.handle.clearQueue?.()
        for (const steer of unsettledSteers) {
          stopSteerHeartbeat(steer)
        }
        if ((session.pendingAdminToolsReload && !isCliSessionHandle(session.handle)) || isBotDisabled(session.botId)) {
          let frontAt = frontAvailableAtForBot(session.botId) - unsettledSteers.length
          for (const steer of unsettledSteers) {
            try {
              inboxQueues.releaseClaim<BotInboxItem>(steer.inboxId, {
                claimedBy: steer.claimedBy,
                decrementAttempt: true,
                availableAt: frontAt++,
                payload: { ...steer.item, steering: false },
              })
            } catch {
              // Best-effort release.
            }
          }
        } else {
        const [firstSteer, ...restSteers] = unsettledSteers
        // Release any additional unsettled steers to the front of the durable partition in order.
        if (restSteers.length > 0) {
          let frontAt = frontAvailableAtForBot(session.botId) - restSteers.length
          for (const extra of restSteers) {
            try {
              inboxQueues.releaseClaim<BotInboxItem>(extra.inboxId, {
                claimedBy: extra.claimedBy,
                decrementAttempt: true,
                availableAt: frontAt++,
                payload: { ...extra.item, steering: false },
              })
            } catch {
              // Best-effort release.
            }
          }
        }
        if (firstSteer) {
          notifyRoutineSettled()
          notifyWaitTasksSettled()
          const token = session.runToken
          const store = ensureDb()
          const isExternalOrigin = settledOrigin?.kind === 'bot' || settledOrigin?.kind === 'system'
          if (isExternalOrigin) {
            store.incrementUnread(session.botId, now())
            broadcastList()
          }
          const record = store.getBot(session.botId)
          if (record) {
            dispatchingBots.add(session.botId)
            currentlyDispatchingInboxIds.add(firstSteer.inboxId)
            queueMicrotask(() => {
              try {
                if (
                  session.disposed ||
                  closed ||
                  deletingBots.has(session.botId) ||
                  session.runToken !== token ||
                  isBotDisabled(session.botId)
                ) {
                  try {
                    inboxQueues.releaseClaim<BotInboxItem>(firstSteer.inboxId, {
                      claimedBy: firstSteer.claimedBy,
                      decrementAttempt: true,
                      availableAt: frontAvailableAtForBot(session.botId),
                      payload: { ...firstSteer.item, steering: false },
                    })
                  } catch {
                    // Ignore during shutdown.
                  }
                  return
                }
                if (firstSteer.item.waitTaskId) {
                  const waitTask = tryEnsureDb()?.getWaitTask(firstSteer.item.waitTaskId)
                  if (waitTask && isTerminalBotTaskStatus(waitTask.status)) {
                    try {
                      inboxQueues.ack(firstSteer.inboxId, { claimedBy: firstSteer.claimedBy })
                    } catch {
                      // Ignore during shutdown.
                    }
                    cleanupUnlinkedAttachments(
                      session.botId,
                      firstSteer.newlyCreatedAttachmentIds ?? firstSteer.attachmentIds,
                      firstSteer.inboxId,
                    )
                    emit(session, event, { settledOrigin })
                    broadcastList()
                    return
                  }
                }
                dispatchBotPrompt(session, record.name, firstSteer)
                try {
                  inboxQueues.ack(firstSteer.inboxId, { claimedBy: firstSteer.claimedBy })
                } catch {
                  // Ignore during shutdown.
                }
                broadcastList()
              } finally {
                currentlyDispatchingInboxIds.delete(firstSteer.inboxId)
                finishBotDispatch(session.botId)
              }
            })
            return
          }
          try {
            inboxQueues.ack(firstSteer.inboxId, { claimedBy: firstSteer.claimedBy })
          } catch {
            // Ignore.
          }
          cleanupUnlinkedAttachments(
            session.botId,
            firstSteer.newlyCreatedAttachmentIds ?? firstSteer.attachmentIds,
            firstSteer.inboxId,
          )
        }
        }
      }

      // Check durable `bot.inbox` for the next ready FIFO item for this bot so consecutive turns
      // drain seamlessly without emitting a premature `settled` event in between.
      // When an automated system turn finishes and lazy resume compaction is now due for the
      // preserved anchor, skip the fast-path shortcut so `settled` emits cleanly and the durable
      // inbox consumer compacts before dispatching the next queued prompt.
      const preNextRecord = tryEnsureDb()?.getBot(session.botId) ?? null
      const preNextAnchorAt = session.idleCompactionAnchorAt ?? preNextRecord?.idleCompactionAnchorAt ?? null
      const preNextStats = !resetsIdleCompactionAnchor(settledOrigin) ? session.handle.getContextStats?.() : undefined
      const manualPausedNow = isCliSessionHandle(session.handle) && session.handle.manualControlActive
      const resumeDueBeforeNextTurn =
        !resetsIdleCompactionAnchor(settledOrigin) &&
        preNextRecord !== null &&
        !manualPausedNow &&
        Boolean(session.handle.compact) &&
        !isIdleCompactionAttemptedForAnchor(session.botId, preNextAnchorAt) &&
        evaluateResumeCompaction({
          now: now(),
          lastActivityAt: preNextAnchorAt,
          idleThresholdMs: botsSettings.resumeCompactIdleMs,
          estimatedTokens: preNextStats?.estimatedTokens ?? 0,
          estimatedTokensUnknown: preNextStats?.estimatedTokensUnknown,
          minTokens: botsSettings.resumeCompactMinTokens,
          alreadyCompacted: preNextStats?.alreadyCompacted ?? false,
          hasHistory: preNextStats?.hasHistory ?? false,
        }).shouldCompact

      if (
        !resumeDueBeforeNextTurn &&
        !manualPausedNow &&
        !preNextRecord?.disabled &&
        !(session.pendingAdminToolsReload && !isCliSessionHandle(session.handle)) &&
        !dispatchingBots.has(session.botId) &&
        !blockedBots.has(session.botId)
      ) {
        const nextClaimed = claimReadyHeadForBot(session.botId, 'bot-next-turn')
        if (nextClaimed && isBotInboxItem(nextClaimed.payload)) {
          notifyRoutineSettled()
          notifyWaitTasksSettled()
          const token = session.runToken
          const store = ensureDb()
          const isExternalOrigin = settledOrigin?.kind === 'bot' || settledOrigin?.kind === 'system'
          if (isExternalOrigin) {
            store.incrementUnread(session.botId, now())
            broadcastList()
          }
          const record = store.getBot(session.botId)
          if (record) {
            dispatchingBots.add(session.botId)
            currentlyDispatchingInboxIds.add(nextClaimed.id)
            const nextTurnTask = Promise.resolve().then(async () => {
                try {
                  if (
                    session.disposed ||
                    closed ||
                    deletingBots.has(session.botId) ||
                    session.runToken !== token ||
                    isBotDisabled(session.botId) ||
                    (session.pendingAdminToolsReload && !isCliSessionHandle(session.handle))
                  ) {
                    try {
                      inboxQueues.releaseClaim(nextClaimed.id, {
                        claimedBy: nextClaimed.claimedBy ?? undefined,
                        decrementAttempt: true,
                      })
                    } catch {
                      // Ignore during shutdown.
                    }
                    if (
                      !session.disposed &&
                      !closed &&
                      !deletingBots.has(session.botId) &&
                      !isBotDisabled(session.botId) &&
                      session.pendingAdminToolsReload &&
                      !isCliSessionHandle(session.handle)
                    ) {
                      emit(session, event, { settledOrigin })
                      applyPendingAdminToolsReload(session)
                      if (getDurableQueuedCount(session.botId) > 0) {
                        inboxQueues.notify(BOT_INBOX_QUEUE_NAME)
                      }
                    }
                    return
                  }
                  if (isInboxItemAlreadyDispatched(session.botId, nextClaimed.id, store)) {
                    inboxQueues.ack(nextClaimed.id, { claimedBy: nextClaimed.claimedBy ?? undefined })
                    emit(session, event, { settledOrigin })
                    return
                  }
                  const nextRoutineCheck = checkRoutineInboxItemForDispatch(nextClaimed.payload, store)
                  if (nextRoutineCheck.skip) {
                    if (nextRoutineCheck.finalizeRunId) {
                      finalizeSkippedRoutineRun(nextRoutineCheck.finalizeRunId, nextRoutineCheck.reason)
                    }
                    inboxQueues.ack(nextClaimed.id, { claimedBy: nextClaimed.claimedBy ?? undefined })
                    cleanupUnlinkedAttachments(
                      session.botId,
                      newlyCreatedAttachmentIdsOfItem(nextClaimed.payload),
                      nextClaimed.id,
                    )
                    emit(session, event, { settledOrigin })
                    broadcastList()
                    return
                  }
                  if (nextClaimed.payload.waitTaskId) {
                    const waitTask = tryEnsureDb()?.getWaitTask(nextClaimed.payload.waitTaskId)
                    if (waitTask && isTerminalBotTaskStatus(waitTask.status)) {
                      try {
                        inboxQueues.ack(nextClaimed.id, { claimedBy: nextClaimed.claimedBy ?? undefined })
                      } catch {
                        // Ignore during shutdown.
                      }
                      cleanupUnlinkedAttachments(
                        session.botId,
                        newlyCreatedAttachmentIdsOfItem(nextClaimed.payload),
                        nextClaimed.id,
                      )
                      emit(session, event, { settledOrigin })
                      broadcastList()
                      return
                    }
                  }
                  const cleanItem: BotInboxItem =
                    nextClaimed.payload.blockedReason || nextClaimed.payload.steering
                      ? { ...nextClaimed.payload, steering: false, blockedReason: null }
                      : nextClaimed.payload
                  const prepared = await prepareInboxItemForDispatch(session, nextClaimed.id, cleanItem)
                  if (
                    session.disposed ||
                    closed ||
                    deletingBots.has(session.botId) ||
                    session.runToken !== token ||
                    isBotDisabled(session.botId) ||
                    (session.pendingAdminToolsReload && !isCliSessionHandle(session.handle))
                  ) {
                    try {
                      inboxQueues.releaseClaim(nextClaimed.id, {
                        claimedBy: nextClaimed.claimedBy ?? undefined,
                        decrementAttempt: true,
                      })
                    } catch {
                      // Ignore during shutdown.
                    }
                    if (
                      !session.disposed &&
                      !closed &&
                      !deletingBots.has(session.botId) &&
                      !isBotDisabled(session.botId) &&
                      session.pendingAdminToolsReload &&
                      !isCliSessionHandle(session.handle)
                    ) {
                      emit(session, event, { settledOrigin })
                      applyPendingAdminToolsReload(session)
                      if (getDurableQueuedCount(session.botId) > 0) {
                        inboxQueues.notify(BOT_INBOX_QUEUE_NAME)
                      }
                    }
                    return
                  }
                  if (prepared.item.waitTaskId) {
                    const waitTask = tryEnsureDb()?.getWaitTask(prepared.item.waitTaskId)
                    if (waitTask && isTerminalBotTaskStatus(waitTask.status)) {
                      try {
                        inboxQueues.ack(nextClaimed.id, { claimedBy: nextClaimed.claimedBy ?? undefined })
                      } catch {
                        // Ignore during shutdown.
                      }
                      cleanupUnlinkedAttachments(
                        session.botId,
                        prepared.newlyCreatedAttachmentIds,
                        nextClaimed.id,
                      )
                      emit(session, event, { settledOrigin })
                      broadcastList()
                      return
                    }
                  }
                  const postPrepareStore = tryEnsureDb()
                  if (postPrepareStore) {
                    const postPrepareRoutineCheck = checkRoutineInboxItemForDispatch(prepared.item, postPrepareStore)
                    if (postPrepareRoutineCheck.skip) {
                      if (postPrepareRoutineCheck.finalizeRunId) {
                        finalizeSkippedRoutineRun(postPrepareRoutineCheck.finalizeRunId, postPrepareRoutineCheck.reason)
                      }
                      try {
                        inboxQueues.ack(nextClaimed.id, { claimedBy: nextClaimed.claimedBy ?? undefined })
                      } catch {
                        // Ignore during shutdown.
                      }
                      cleanupUnlinkedAttachments(
                        session.botId,
                        prepared.newlyCreatedAttachmentIds,
                        nextClaimed.id,
                      )
                      emit(session, event, { settledOrigin })
                      broadcastList()
                      return
                    }
                  }
                  dispatchBotPrompt(session, record.name, prepared)
                  try {
                    inboxQueues.ack(nextClaimed.id, { claimedBy: nextClaimed.claimedBy ?? undefined })
                  } catch {
                    // Ignore during shutdown.
                  }
                  broadcastList()
                } catch (error) {
                  log.warn('failed to dispatch next durable bot.inbox item after settle', {
                    botId: session.botId,
                    inboxId: nextClaimed.id,
                    error,
                  })
                  try {
                    inboxQueues.releaseClaim(nextClaimed.id, {
                      claimedBy: nextClaimed.claimedBy ?? undefined,
                      decrementAttempt: true,
                    })
                  } catch {
                    // Ignore.
                  }
                  if (!session.disposed && !closed && !deletingBots.has(session.botId)) {
                    emit(session, event, { settledOrigin })
                  }
                } finally {
                  currentlyDispatchingInboxIds.delete(nextClaimed.id)
                  finishBotDispatch(session.botId)
                }
            })
            trackBackgroundTask(nextTurnTask, session.botId)
            return
          }
          try {
            inboxQueues.ack(nextClaimed.id, { claimedBy: nextClaimed.claimedBy ?? undefined })
          } catch {
            // Ignore.
          }
          cleanupUnlinkedAttachments(
            session.botId,
            newlyCreatedAttachmentIdsOfItem(nextClaimed.payload),
            nextClaimed.id,
          )
        }
      }
      emit(session, event, { settledOrigin })
      notifyRoutineSettled()
      notifyWaitTasksSettled()
      const record =
        !closed && !session.disposed && !deletingBots.has(session.botId)
          ? (tryEnsureDb()?.getBot(session.botId) ?? null)
          : null
      const isTeamTurn = settledOrigin?.kind === 'bot' && Boolean(settledOrigin.teamId)
      if (record?.parentBotId && isTeamTurn && !deletingBots.has(record.parentBotId)) {
        const parentId = record.parentBotId
        let errorText = settledTurnError?.trim() ?? ''
        if (!errorText) {
          for (let i = session.transcript.items.length - 1; i >= 0; i--) {
            const item = session.transcript.items[i]
            if (item.kind === 'assistant') {
              if (item.error?.trim()) errorText = item.error.trim()
              break
            }
          }
        }
        const boundedError = errorText
          ? errorText.length > 500
            ? `${errorText.slice(0, 499).trimEnd()}…`
            : errorText
          : null
        const settleStatus: 'completed' | 'error' = boundedError ? 'error' : 'completed'

        // Never copy private final assistant text into `bot.turn.settled.payload.summary`.
        // Record concise lifecycle/status/error metadata only.
        const teamObligation = settledObligation?.kind === 'team' ? settledObligation : null
        const obligationUnsatisfied = Boolean(
          teamObligation && teamObligation.required && !teamObligation.satisfied,
        )
        const responseTeamSeq =
          teamObligation?.satisfied && teamObligation.outcome === 'replied'
            ? (teamObligation.responseTeamSeq ?? null)
            : null
        const responseOutcome: TeamTurnResponseOutcome = boundedError
          ? 'error'
          : teamObligation?.satisfied
            ? teamObligation.outcome === 'no_response'
              ? 'no_response'
              : 'replied'
            : obligationUnsatisfied
              ? 'no_reply'
              : 'replied'
        const lifecycleSummary = (() => {
          if (boundedError) return `Run ended with error: ${boundedError}`
          if (responseOutcome === 'replied' && responseTeamSeq !== null) {
            return `Responded via team message #${responseTeamSeq}.`
          }
          if (responseOutcome === 'no_response') {
            return 'Closed team turn with noResponse.'
          }
          if (responseOutcome === 'no_reply') {
            return 'Ended without required team response.'
          }
          return 'Team turn settled.'
        })()

        let settledTeamSeq: number | undefined
        const storeForSettle = tryEnsureDb()
        if (storeForSettle && storeForSettle.getBot(parentId)) {
          try {
            const settleEv = storeForSettle.appendTeamEvent({
              teamId: parentId,
              type: 'bot.turn.settled',
              actorBotId: record.id,
              payload: {
                botId: record.id,
                botNameAtSend: record.name,
                parentBotId: parentId,
                status: settleStatus,
                summary: lifecycleSummary,
                ...(boundedError ? { error: boundedError } : {}),
                responseOutcome,
                ...(responseTeamSeq !== null ? { responseTeamSeq } : {}),
                ...(settledLineage?.turnId ? { sourceTurnId: settledLineage.turnId } : {}),
              },
              at: now(),
            })
            settledTeamSeq = settleEv.seq
            emitTeamEvent(settleEv)
            broadcastList()
          } catch (error) {
            log.warn('failed to append bot.turn.settled team event', {
              botId: record.id,
              parentBotId: parentId,
              error,
            })
          }
        }
        // Skip duplicate informational leader wake when this team member turn already posted a
        // `message.posted` event that woke the team leader (unless error or unsatisfied obligation).
        const skipOwnerWake = settleStatus === 'completed' && !obligationUnsatisfied && settledWokeOwner
        if (settledTeamSeq !== undefined && !skipOwnerWake) {
          trackBackgroundTask(
            dispatchTeamSettleWake({
              childId: record.id,
              childName: record.name,
              parentId,
              status: settleStatus,
              teamSeq: settledTeamSeq,
              responseOutcome,
              responseTeamSeq,
              activeChain: settledChain,
              childLineage: settledLineage,
            }).catch((error: unknown) => {
              if (closed || deletingBots.has(parentId)) return
              log.warn('team settle wake failed', {
                botId: record.id,
                parentBotId: parentId,
                error,
              })
            }),
            parentId,
          )
        }
      }
      const disposedForAdminReload = applyPendingAdminToolsReload(session)
      if (!disposedForAdminReload) {
        applyPendingMcpReload(session)
        applyPendingModelAndReasoningSync(session)
        if (record && !closed && !session.disposed && !deletingBots.has(session.botId)) {
          armIdleTimer(session.botId, record, session)
        }
        if (!closed && !session.disposed && !deletingBots.has(session.botId)) {
          armIdleDisposeTimer(session.botId, session)
          evictLruIdleLiveSessions()
        }
      }
      if (!closed && !deletingBots.has(session.botId) && getDurableQueuedCount(session.botId) > 0) {
        inboxQueues.notify(BOT_INBOX_QUEUE_NAME)
      }
      return
    }
    emit(session, event)
  }

  async function startLiveSession(record: BotRecord): Promise<LiveBotSession> {
    assertBotStartable(record.id)
    const homeDir = botHomeDir(record.id)
    const layout = await ensureBotHomeLayout(record)
    const latestRecord = assertBotStartable(record.id)
    const store = ensureDb()

    const initialHydrateLimit = Math.min(BOT_TRANSCRIPT_DEFAULT_PAGE_SIZE, liveTranscriptWindowLimit)
    const { transcript, rowIds } = store.hydrateTranscriptPage(record.id, {
      limit: initialHydrateLimit,
    })
    const rowIdByKey = new Map<string, number>()
    const rowIdByItem = new WeakMap<AgentTranscriptItem, number>()
    for (let i = 0; i < transcript.items.length; i++) {
      const rowId = rowIds.get(i)
      if (rowId === undefined) continue
      const item = transcript.items[i]
      const key = stableItemKey(item)
      if (key) rowIdByKey.set(key, rowId)
      rowIdByItem.set(item, rowId)
    }
    const alwaysAllowed = store.getAlwaysAllowedTools(record.id)
    let session: LiveBotSession | null = null

    const latestMessageIdFor = (targetBotId?: string): number | null => {
      const id = targetBotId ?? record.id
      const target = resolvedLive.get(id) ?? (id === record.id ? session : null)
      if (target) {
        const fromLive = latestPersistedRowIdInSession(target)
        if (fromLive !== null) return fromLive
      }
      return tryEnsureDb()?.getLatestMessageId(id) ?? null
    }

    const initialShellTool = activeShellTool()
    const registry = new BotToolRegistry(options.toolCatalog ?? null)
    registry.registerBuiltinSandboxTools(undefined, { shellTool: initialShellTool })
    if (!options.toolCatalog) {
      registerRetrievalBotTools(registry, {
        getDb: ensureDb,
        getLatestMessageId: latestMessageIdFor,
        onKnowledgeChanged: async (id, kind, meta) => {
          broadcastKnowledge(id)
          if (kind === 'memory' || meta?.metadataChanged === false) return
          if (closed || !db || deletingBots.has(id)) return
          const current = db.getBot(id)
          if (current) {
            await syncBotAgentsMd(current, db)
          }
        },
        onAttachmentsLinked: (id, linked) => {
          if (linked.length === 0) return
          broadcastAttachments(id)
        },
        onAttachmentsRemoved: (id, removed) => {
          if (removed.length === 0) return
          for (const att of removed) abortExtraction(att.id)
          broadcastAttachments(id)
        },
        onPinsChanged: (id) => {
          broadcastPins(id)
        },
        onSkillLoaded: ({ botId, source, skillRef }) => {
          suppressPendingSkillNotice(botId, source, skillRef, session)
        },
        onSkillAmendmentChanged: ({ botId, action }) => {
          broadcastKnowledge(botId)
          broadcastSkillLibrary({
            reason: action === 'saved' ? 'skill-amendment-saved' : 'skill-amendment-removed',
            at: now(),
            affectedBotIds: [botId],
          })
        },
      })
      registerSkillScriptBotTools(registry, {
        getDb: ensureDb,
        now,
      })
      const liveHandlePrepareImage = (targetBotId?: string) => {
        const id = targetBotId ?? record.id
        const target = resolvedLive.get(id) ?? (id === record.id ? session : null)
        return target?.handle.prepareImageForModel
          ? (filePath: string) => target.handle.prepareImageForModel!(filePath)
          : undefined
      }
      registerAttachmentBotTools(registry, {
        getDb: ensureDb,
        getHomeDir: (targetBotId) => (targetBotId ? botHomeDir(targetBotId) : homeDir),
        activeModelSupportsImages: (targetBotId) => {
          const id = targetBotId ?? record.id
          const target = resolvedLive.get(id) ?? (id === record.id ? session : null)
          return Boolean(target?.handle.model?.images)
        },
        getPrepareImageForModel: liveHandlePrepareImage,
        getStagedAttachmentCount: (targetBotId) => {
          const target = resolvedLive.get(targetBotId) ?? (targetBotId === record.id ? session : null)
          return target?.stagedAttachments.length ?? 0
        },
        stageAttachments: (targetBotId, staged) => {
          const target = resolvedLive.get(targetBotId) ?? (targetBotId === record.id ? session : null)
          if (target && !target.disposed && (targetBotId === record.id || target.transcript.busy)) {
            target.stagedAttachments.push(...staged)
            return
          }
          for (const entry of staged) {
            if (entry.newlyCreated && entry.record) {
              broadcastAttachments(entry.record.botId)
              if (entry.record.kind === 'image') {
                runBackgroundImageDescriptions(
                  entry.record.botId,
                  [entry.record.id],
                  target?.handle.model ?? null,
                  liveHandlePrepareImage(entry.record.botId),
                )
              } else {
                runBackgroundExtraction(entry.record.botId, entry.record)
              }
            }
          }
        },
        registerPathMedia: (targetBotId, filePath, mimeType) =>
          mediaRegistry.registerPath(targetBotId, filePath, mimeType),
        thumbnailGenerator: options.thumbnailGenerator,
        onAttachmentAdded: (attRecord) => {
          broadcastAttachments(attRecord.botId)
          const target = resolvedLive.get(attRecord.botId) ?? (attRecord.botId === record.id ? session : null)
          if (attRecord.kind === 'image') {
            if (target && (target.transcript.busy || target.compacting)) {
              target.pendingImageDescriptions.push(attRecord.id)
            } else {
              runBackgroundImageDescriptions(
                attRecord.botId,
                [attRecord.id],
                target?.handle.model ?? null,
                liveHandlePrepareImage(attRecord.botId),
              )
            }
          } else {
            runBackgroundExtraction(attRecord.botId, attRecord)
          }
        },
        onAttachmentDeleted: (deleted) => {
          abortExtraction(deleted.id)
          broadcastAttachments(deleted.botId)
        },
        now,
      })
      registerCommunicationBotTools(registry, {
        dispatchMessage: dispatchBotMessage,
        respondToMessage: dispatchDirectResponse,
        postTeamMessage: dispatchTeamMessage,
        respondToTeamMessage: dispatchTeamResponse,
        readTeam: readTeamForTool,
        getTeamEvent: getTeamEventForTool,
        searchTeam: searchTeamForTool,
        notifyUser: deliverUserNotification,
      })
      registerTeamCardBotTools(registry, { teamCards: teamCardsService })
      registerSubBotTools(registry, {
        maxDepth: maxSubBotDepth,
        listBotTemplates: listBotTemplatesFromTool,
        createSubBot: createSubBotFromTool,
        updateBot: updateBotFromTool,
        getBot: getBotFromTool,
        getBotStatus: getSubBotStatusFromTool,
        listBots: listBotsFromTool,
        stopSubBot: stopSubBotFromTool,
      })
      registerAdminBotTools(registry, adminBotToolsDeps, { replace: true })
      options.registerTools?.(registry, { botId: record.id, homeDir })
    }

    const getProfileIdentity = options.getProfileIdentity ?? defaultBotProfileIdentity
    const adminExcludeTools = latestRecord.adminAccess ? undefined : new Set<string>(ADMIN_BOT_TOOL_NAMES)
    const toolSet = registry.buildSessionToolSet({
      botId: record.id,
      botName: () => session?.botName ?? record.name,
      homeDir,
      getProfileIdentity,
      emit: (event) => {
        if (session && !session.disposed) emit(session, event)
      },
      ...(adminExcludeTools ? { excludeTools: adminExcludeTools } : {}),
    })

    const resolvedMcp =
      latestRecord.backend === 'cli-agent'
        ? null
        : options.mcp
          ? await options.mcp.resolveBotMcpConfig(latestRecord.mcpServers)
          : null
    assertBotStartable(record.id)

    const beforeSettleHook: NonNullable<Parameters<AiBackend['createChatSession']>[0]['beforeSettle']> = ({ outcome }) => {
      if (
        !session ||
        session.disposed ||
        closed ||
        deletingBots.has(session.botId) ||
        session.manualAbortPending ||
        session.taskCancelAbortPending
      ) {
        if (session) session.pendingResponseObligation = null
        return undefined
      }
      const obligation = session.pendingResponseObligation
      if (!obligation) return undefined
      if (!obligation.required) {
        // Direct reply turns carry optional response context; allow silent settlement with zero reminders.
        return undefined
      }
      if (outcome !== 'completed') {
        session.pendingResponseObligation = null
        return undefined
      }
      if (obligation.satisfied) return undefined
      if (obligation.reminderCount >= maxDirectResponseReminders) {
        log.warn(
          obligation.kind === 'team'
            ? 'team bot message turn settled without satisfying response obligation after max reminders'
            : 'direct bot message turn settled without satisfying response obligation after max reminders',
          {
            botId: session.botId,
            senderBotId: obligation.senderBotId,
            ...(obligation.teamSeq !== undefined ? { teamSeq: obligation.teamSeq } : {}),
            reminderCount: obligation.reminderCount,
          },
        )
        // Leave `session.pendingResponseObligation` intact so the immediate `settled` handler
        // can inspect `obligation.satisfied === false` before `clearActiveTurn(session)` clears it.
        return undefined
      }
      obligation.reminderCount++
      if (obligation.kind === 'team') {
        return {
          continueMessage: formatTeamResponseObligationReminder({
            teamId: obligation.teamId!,
            teamSeq: obligation.teamSeq!,
            senderBotId: obligation.senderBotId,
            senderBotName: obligation.senderBotName,
            attempt: obligation.reminderCount,
            maxAttempts: maxDirectResponseReminders,
          }),
          customType: 'team-bot-response-reminder',
        }
      }
      return {
        continueMessage: formatDirectResponseObligationReminder({
          senderBotId: obligation.senderBotId,
          senderBotName: obligation.senderBotName,
          inboundMessageId: obligation.inboundMessageId,
          attempt: obligation.reminderCount,
          maxAttempts: maxDirectResponseReminders,
        }),
        customType: 'direct-bot-response-reminder',
      }
    }

    const beforeToolCallHook: Parameters<AiBackend['createChatSession']>[0]['beforeToolCall'] = async (call) => {
      if (!session || session.disposed) return undefined
      const callStartedAt = now()
      const canonicalToolName = canonicalizeBotToolName(call.toolName)
      const skillInput = parseSkillToolCallInput(canonicalToolName, call.input)
      const pendingMeta: PendingToolMetricMeta = {
        toolName: canonicalToolName,
        startedAt: callStartedAt,
        ...(skillInput ? { skillInput } : {}),
      }
      session.pendingToolMetrics.set(call.toolCallId, pendingMeta)
      const usage = communicationGuard.getUsage(session.botId)
      const mcpMetadata = session.handle.getToolInfo?.(canonicalToolName)
      const policy = registry.evaluatePolicy(canonicalToolName, call.input, {
        botId: session.botId,
        alwaysAllowedTools: session.alwaysAllowed,
        assignedMcpServers: session.assignedEnabledMcpServers,
        getMcpToolMetadata: (name) => session!.handle.getToolInfo?.(name),
        adminAccess: Boolean(tryEnsureDb()?.getBot(session.botId)?.adminAccess),
        communicationLimits: {
          depth: session.activeChain?.hops ?? 0,
          maxDepth: communicationGuard.maxHops,
          budgetRemaining: Math.min(usage.remainingCalls, usage.remainingTokens),
        },
        checkCommunicationPolicy: (commCall) => {
          if (commCall.toolName === 'message_bot') {
            const allBots = ensureDb().listBots()
            const args = commCall.input && typeof commCall.input === 'object' ? (commCall.input as Record<string, unknown>) : {}
            const rawTargetId = typeof args.botId === 'string' ? args.botId.trim() : ''
            const rawMention = typeof args.mention === 'string' ? args.mention.trim() : ''
            const text = typeof args.text === 'string' ? args.text : ''
            if (rawMention) {
              return {
                reason:
                  'message_bot does not accept a "mention" parameter; pass "botId" with @<id>, @<name-slug>, or a bare ID/slug (or use post_team_message for team mentions).',
              }
            }
            if (rawTargetId) {
              const resolved = resolveBotTarget({
                callerBotId: session!.botId,
                ref: rawTargetId,
                bots: allBots,
                scope: 'direct_message',
              })
              if (!resolved.ok) {
                return { reason: resolved.reason }
              }
              const check = communicationGuard.evaluate({
                senderBotId: session!.botId,
                targetBotId: resolved.botId,
                activeChain: session!.activeChain ?? null,
                estimatedTokens: estimatePromptTokens(text),
                originKind: 'bot',
                allowDirectContinuation: true,
              })
              if (!check.allowed) {
                return { reason: check.reason }
              }
            }
          } else if (commCall.toolName === 'respond_to_message') {
            const args = commCall.input && typeof commCall.input === 'object' ? (commCall.input as Record<string, unknown>) : {}
            const isNoResponse = args.noResponse === true
            const obligation = session!.pendingResponseObligation
            if (obligation?.kind === 'team') {
              return {
                reason: `This turn was triggered by a team message (#${obligation.teamSeq}), not a direct message. Use respond_to_team_message (with text/attachments or { noResponse: true }) instead.`,
              }
            }
            if (!isNoResponse && obligation && !obligation.satisfied) {
              const store = tryEnsureDb()
              if (store) {
                const allBots = store.listBots()
                if (allBots.some((b) => b.id === obligation.senderBotId)) {
                  const access = canBotRespondToDirectSender(session!.botId, obligation.senderBotId, allBots, {
                    activeInboundDirect: true,
                  })
                  if (!access.allowed) {
                    return { reason: access.reason }
                  }
                }
              }
              const text = typeof args.text === 'string' ? args.text : ''
              const check = communicationGuard.evaluate({
                senderBotId: session!.botId,
                targetBotId: obligation.senderBotId,
                activeChain: obligation.chain ?? session!.activeChain ?? null,
                estimatedTokens: estimatePromptTokens(text),
                originKind: 'bot',
                allowDirectContinuation: true,
              })
              if (!check.allowed) {
                return {
                  reason: obligation.required
                    ? `${check.reason} Call respond_to_message with { noResponse: true } to close this turn without replying.`
                    : `${check.reason} Finish this turn normally without replying, or call respond_to_message with { noResponse: true }.`,
                }
              }
            }
          } else if (commCall.toolName === 'post_team_message') {
            const validated = validateTeamPostArgs(commCall.input)
            if (!validated.ok) {
              return { reason: validated.reason }
            }
            const store = tryEnsureDb()
            if (store) {
              const planned = validateAndResolveTeamPostPlan({
                store,
                senderBotId: session!.botId,
                text: validated.value.text,
                replyToSeq: validated.value.replyToSeq,
              })
              if (!planned.ok) {
                return { reason: planned.reason }
              }
              const check = communicationGuard.evaluateBatch({
                senderBotId: session!.botId,
                targetBotIds: planned.plan.wokenRecipients.map((r) => r.id),
                activeChain: session!.activeChain ?? null,
                estimatedTokensPerTarget: estimatePromptTokens(validated.value.text),
                originKind: 'bot',
                allowDirectContinuation: true,
              })
              if (!check.allowed) {
                return { reason: check.reason }
              }
            }
          } else if (commCall.toolName === 'respond_to_team_message') {
            const validated = validateRespondToTeamArgs(commCall.input)
            if (!validated.ok) {
              return { reason: validated.reason }
            }
            const obligation = session!.pendingResponseObligation
            if (obligation?.kind === 'direct') {
              return {
                reason:
                  'This turn was triggered by a direct bot message, not a team message. Use respond_to_message instead.',
              }
            }
            if (!validated.value.noResponse && obligation?.kind === 'team' && !obligation.satisfied) {
              const store = tryEnsureDb()
              if (store) {
                const planned = validateAndResolveTeamPostPlan({
                  store,
                  senderBotId: session!.botId,
                  text: validated.value.text ?? '',
                  replyToSeq: obligation.teamSeq,
                })
                if (!planned.ok) {
                  return { reason: planned.reason }
                }
                const check = communicationGuard.evaluateBatch({
                  senderBotId: session!.botId,
                  targetBotIds: planned.plan.wokenRecipients.map((r) => r.id),
                  activeChain: obligation.chain ?? session!.activeChain ?? null,
                  estimatedTokensPerTarget: estimatePromptTokens(validated.value.text ?? ''),
                  originKind: 'bot',
                  allowDirectContinuation: true,
                })
                if (!check.allowed) {
                  const noRespHint =
                    check.code === 'depth_cap' ||
                    check.code === 'call_budget_exceeded' ||
                    check.code === 'token_budget_exceeded'
                      ? ' Call respond_to_team_message with { noResponse: true } to close this turn without posting.'
                      : ''
                  return { reason: `${check.reason}${noRespHint}` }
                }
              }
            }
          }
          return options.checkCommunicationPolicy?.(commCall) ?? null
        },
        checkAgentManagementPolicy: (mgmtCall) => {
          let allBots: BotRecord[]
          try {
            allBots = ensureDb().listBots()
          } catch (error) {
            return { reason: error instanceof Error ? error.message : String(error) }
          }
          if (mgmtCall.toolName === 'create_bot') {
            const check = canCreateSubBot(session!.botId, allBots, maxSubBotDepth)
            if (!check.allowed) return { reason: check.reason }
          } else if (mgmtCall.toolName === 'update_bot') {
            const args =
              mgmtCall.input && typeof mgmtCall.input === 'object'
                ? (mgmtCall.input as Record<string, unknown>)
                : {}
            const access = resolveOwnedTargetBot(session!.botId, args.botId, allBots)
            if (!access.allowed) return { reason: access.reason }
          } else if (mgmtCall.toolName === 'stop_bot' || mgmtCall.toolName === 'bot_status') {
            const args = mgmtCall.input && typeof mgmtCall.input === 'object' ? (mgmtCall.input as Record<string, unknown>) : {}
            const targetBotId = typeof args.botId === 'string' ? args.botId.trim() : ''
            if (targetBotId) {
              const resolved = resolveBotTarget({
                callerBotId: session!.botId,
                ref: targetBotId,
                bots: allBots,
                scope: mgmtCall.toolName === 'stop_bot' ? 'stop_sub_bot' : 'inspect_team',
              })
              if (!resolved.ok) return { reason: resolved.reason }
            }
          }
          return options.checkAgentManagementPolicy?.(mgmtCall) ?? null
        },
      })
      if (policy.decision === 'block') {
        pendingMeta.preOutcome = 'blocked'
        pendingMeta.blockReason = policy.reason
        return { block: true, reason: policy.reason }
      }
      const entry = registry.get(call.toolName)
      const summary = registry.summarizeTool(call.toolName, call.input, mcpMetadata)
      const input = toolInput(call.toolName, call.input, summary)
      if (policy.decision === 'ask') {
        const answer = await askUser(session, call.toolCallId, call.toolName, summary, {
          allowAlways: policy.persistAlways,
          input,
        })
        if (answer === 'always' && policy.persistAlways) {
          session.alwaysAllowed.add(call.toolName)
          ensureDb().setToolApproval(session.botId, call.toolName, 'always', Date.now())
        }
        if (answer === 'deny') {
          pendingMeta.preOutcome = 'denied'
          pendingMeta.blockReason = 'The user did not allow this.'
          return { block: true, reason: 'The user did not allow this.' }
        }
      }
      if (entry?.kind === 'builtin' && entry.mutating) {
        session.pendingBuiltinAudit.set(call.toolCallId, {
          toolName: entry.name,
          toolLabel: entry.label,
          category: entry.category,
          detail: summary,
          startedAt: Date.now(),
        })
      } else if (policy.category === 'mcp' && policy.mutating) {
        session.pendingBuiltinAudit.set(call.toolCallId, {
          toolName: call.toolName,
          toolLabel: formatMcpToolLabel(call.toolName, mcpMetadata),
          category: 'mcp',
          detail: summary,
          startedAt: Date.now(),
        })
      }
      return undefined
    }

    let handle: AgentChatSessionHandle
    if (latestRecord.backend === 'cli-agent') {
      const harnessId = latestRecord.cliHarnessId
      const adapter = harnessId ? cliBackendRegistry.getAdapter(harnessId) : null
      if (!harnessId || !adapter) {
        throw new Error(
          `Unsupported CLI agent harness "${harnessId ?? 'unknown'}" for bot "${latestRecord.name}".`,
        )
      }
      handle = await createCliBotSessionHandle({
        botId: record.id,
        getBotName: () => session?.botName ?? latestRecord.name,
        homeDir,
        harnessId,
        adapter,
        mcpBridge,
        registry,
        getProfileIdentity,
        initialModel: latestRecord.cliModel,
        initialReasoningEffort: latestRecord.cliReasoningEffort,
        initialConversationId: latestRecord.cliSessionId,
        getLocalContextStats: () =>
          tryEnsureDb()?.getCliCompactionContextStats(record.id) ?? {
            estimatedTokens: 0,
            estimatedTokensUnknown: false,
            alreadyCompacted: false,
            hasHistory: false,
          },
        getActiveTurnCorrelation: () => {
          const currentSession = session
          if (!currentSession) return null
          return {
            turnId: currentSession.activeLineage?.turnId ?? null,
            requestId: currentSession.activeTurnUserMessageId ?? null,
          }
        },
        onLifecycleDiagnostic: options.onCliLifecycleDiagnostic,
        createPty: options.createCliPty,
        timings: options.cliBotTimings,
        beforeToolCall: beforeToolCallHook,
        beforeSettle: beforeSettleHook,
        isAdminAccess: () => Boolean(tryEnsureDb()?.getBot(record.id)?.adminAccess),
        onToolExecuted: (exec) => {
          const currentSession = session
          if (!currentSession || currentSession.disposed || closed) return
          const pending = currentSession.pendingToolMetrics.get(exec.toolCallId)
          if (botsSettings.recordAiMetrics && currentSession.activeLineage) {
            try {
              tryEnsureDb()?.metrics.incrementTurnToolCalls(currentSession.activeLineage.turnId, 1, exec.completedAt)
            } catch {
              // Best-effort metric persistence.
            }
          }
          recordToolCallMetricForSession(currentSession.botId, () => currentSession.botName, currentSession, {
            toolCallId: exec.toolCallId,
            toolName: exec.toolName,
            startedAt: pending?.startedAt ?? exec.startedAt,
            completedAt: exec.completedAt,
            durationMs: exec.durationMs,
            isError: exec.isError,
            aborted: Boolean(
              exec.isError &&
                typeof exec.output === 'string' &&
                /^operation aborted\b/i.test(exec.output.trim()),
            ),
            errorText: exec.isError ? (exec.blockedReason ?? exec.output) : null,
            resultDetails: exec.resultDetails,
            activeLineage: currentSession.activeLineage ?? null,
          })
        },
        emitToolEvent: (event) => {
          if (session && !session.disposed) emit(session, event)
        },
        onConversationId: (convId) => {
          if (closed || !db || deletingBots.has(record.id)) return
          try {
            db.updateBot(record.id, { cliSessionId: convId, updatedAt: now() })
            broadcastList()
          } catch (error) {
            log.warn('failed to persist CLI bot conversation ID', { botId: record.id, error })
          }
        },
        onLaunchConfig: (snapshot) => {
          if (closed || !db || deletingBots.has(record.id)) return
          try {
            db.updateBot(record.id, { cliLaunchConfig: snapshot, updatedAt: now() })
          } catch (error) {
            log.warn('failed to persist CLI bot launch config snapshot', { botId: record.id, error })
          }
        },
        onStatusChange: (status) => {
          if (closed) return
          cliSessionStatuses.set(record.id, status)
          broadcastList()
        },
        onTerminalData: (data, seq) => {
          if (closed) return
          emitAppEvent('bots:cli-terminal-data', { botId: record.id, data, seq })
        },
        onTerminalState: (state) => {
          if (closed) return
          emitAppEvent('bots:cli-terminal-state', state)
        },
        onManualControlChange: (active) => {
          if (closed) return
          if (active) {
            clearAllIdleTimers(record.id)
            broadcastList()
            return
          }
          broadcastList()
          if (getDurableQueuedCount(record.id) > 0) {
            inboxQueues.notify(BOT_INBOX_QUEUE_NAME)
          } else if (session && !session.disposed) {
            const current = tryEnsureDb()?.getBot(record.id)
            if (current) armIdleTimer(record.id, current, session)
            armIdleDisposeTimer(record.id, session)
          }
        },
        onManualUserMessage: (text, at) => {
          if (closed || !session || session.disposed) return
          // Manual user-origin prompts must not create bot-to-bot response obligations (FR-7).
          session.pendingResponseObligation = null
          session.activeOrigin = undefined
          session.activeChain = undefined
          session.activeTurnPromptText = text
          session.activeTurnReplyText = ''
          session.activeTurnError = null
          session.pendingSkillNotices = []
          session.activeTurnModelDelivered = false
          clearAllIdleTimers(record.id)
          emit(session, { type: 'user', text, at })
          broadcastList()
        },
        onManualCompactionFinished: (outcome, at) => {
          if (closed || !session || session.disposed) return
          if (outcome === 'succeeded') {
            recordIdleCompactionAnchor(session, at)
            clearLoadedSkillsAfterCompaction(session)
          }
          broadcastList()
          if (getDurableQueuedCount(record.id) > 0) {
            inboxQueues.notify(BOT_INBOX_QUEUE_NAME)
          }
        },
        now,
        platform: runtimePlatform,
      })
      cliSessionStatuses.set(record.id, (handle as CliBotSessionHandle).cliSessionStatus)
    } else {
      handle = await options.backend.createChatSession({
        cwd: homeDir,
        preferredModel: latestRecord.model ?? aiSettings?.defaultModel ?? null,
        ...(latestRecord.reasoningEffort ? { reasoningEffort: latestRecord.reasoningEffort } : {}),
        includeGitTool: false,
        contextFiles: [layout.agentsMdPath],
        toolSet,
        customTools: toolSet.customTools,
        sessionId: record.id,
        sessionFile: layout.sessionFile,
        readOnly: false,
        traceSink: createBotTraceSink(
          record.id,
          () => session?.botName ?? record.name,
          record.id,
          () => session?.activeOrigin,
          () => session?.activeLineage,
          () => session ?? resolvedLive.get(record.id) ?? null,
        ),
        ...(resolvedMcp
          ? {
              mcp: {
                config: {
                  servers: resolvedMcp.servers,
                  errors: resolvedMcp.errors,
                },
                onNotice: (message, level) => options.mcp?.recordSessionNotice(message, level),
              },
            }
          : {}),
        beforeSettle: beforeSettleHook,
        beforeToolCall: beforeToolCallHook,
        captureFullToolDetails: true,
      })
    }

    if (isBotUnavailable(record.id)) {
      await abortHandle(handle)
      handle.dispose()
      throw new Error(closed || !db ? 'Bots service has shut down.' : 'That bot no longer exists.')
    }

    const hydratedQueued = projectDurableQueuedForBot(record.id, store, null, handle.model)
    const initialTranscript: AgentTranscript =
      hydratedQueued.length > 0 ? { ...transcript, queued: hydratedQueued } : transcript

    const createdAtNow = now()
    const created: LiveBotSession = {
      botId: record.id,
      botName: latestRecord.name,
      homeDir,
      registry,
      handle,
      transcript: initialTranscript,
      rowIdByKey,
      rowIdByItem,
      alwaysAllowed,
      lastActivityAt: latestRecord.lastMessageAt,
      idleCompactionAnchorAt: latestRecord.idleCompactionAnchorAt,
      lastAccessedAt: createdAtNow,
      idleSinceAt: createdAtNow,
      activeOrigin: undefined,
      activeChain: undefined,
      activeLineage: undefined,
      pendingResponseObligation: null,
      activeTurnWokeOwner: false,
      pendingTeamResponseMeta: null,
      activeWaitTaskIds: new Set(),
      taskCancelAbortPending: false,
      activeTurnPromptText: '',
      activeTurnReplyText: '',
      activeTurnError: null,
      manualAbortPending: false,
      pendingSteers: [],
      pendingAssistantReservedId: null,
      pendingImageDescriptions: [],
      stagedAttachments: [],
      activeTurnStartRowId: null,
      activeTurnUserMessageId: null,
      runToken: 0,
      pendingBuiltinAudit: new Map(),
      pendingSkillNotices: [],
      activeTurnModelDelivered: false,
      lastChatExchangeId: null,
      pendingToolMetrics: new Map(),
      pendingUnlinkedOutgoingByToolName: new Map(),
      compacting: false,
      hasPendingCompactionStart: false,
      compactionTerminalEmitted: false,
      compactionTerminalOutcome: 'none',
      pendingShellTool: null,
      pendingMcpReload: false,
      pendingAdminToolsReload: false,
      pendingModelSync: false,
      pendingReasoningSync: false,
      assignedEnabledMcpServers: new Set(resolvedMcp?.assignedEnabledNames ?? []),
      unsubscribe: () => undefined,
      disposed: false,
    }
    const currentShellTool = activeShellTool()
    if (currentShellTool !== initialShellTool) {
      registry.setActiveShellTool(currentShellTool)
      handle.syncShellTool?.(currentShellTool)
    }
    session = created
    created.unsubscribe = handle.subscribe((event) => handleBackendEvent(created, event))
    resolvedLive.set(record.id, created)
    syncPiSessionFile(record.id, homeDir, handle)
    scheduleHashBackfill(record.id)
    armIdleDisposeTimer(record.id, created)
    return created
  }

  /** Obtain or lazily create the single live session for `botId`. */
  async function ensureLiveSession(botId: string): Promise<LiveBotSession> {
    if (closed) throw new Error('Bots service has shut down.')
    if (deletingBots.has(botId)) throw new Error('That bot no longer exists.')
    const currentRecord = tryEnsureDb()?.getBot(botId) ?? null
    if (currentRecord?.disabled) {
      throw new Error(`Bot "${currentRecord.name}" is disabled.`)
    }
    const existing = liveSessions.get(botId)
    if (existing) {
      const resolved = resolvedLive.get(botId)
      if (resolved && !resolved.disposed) {
        resolved.lastAccessedAt = now()
      }
      return existing
    }

    const record = assertBotStartable(botId)

    // Enforce bounded live-session LRU cap before starting a new live handle.
    if (maxLiveSessions > 0 && liveSessions.size >= maxLiveSessions) {
      evictLruIdleLiveSessions({ excludeBotId: botId, targetCount: Math.max(0, maxLiveSessions - 1) })
    }

    let pending!: Promise<LiveBotSession>
    pending = startLiveSession(record).catch((error) => {
      if (liveSessions.get(botId) === pending) {
        liveSessions.delete(botId)
      }
      throw error
    })
    liveSessions.set(botId, pending)
    return pending
  }

  async function disposeLiveSession(botId: string): Promise<void> {
    clearAllIdleTimers(botId)
    denyPendingForBot(botId)
    const livePromise = liveSessions.get(botId)
    liveSessions.delete(botId)
    const resolved = resolvedLive.get(botId)
    resolvedLive.delete(botId)
    if (resolved) {
      resolved.runToken++
      resolved.pendingResponseObligation = null
      resolved.pendingImageDescriptions.length = 0
      rollbackStagedAttachments(resolved)
      clearQueuedPrompts(botId, { session: resolved, purgeAllStates: true })
      resolved.disposed = true
      resolved.unsubscribe()
      await abortHandle(resolved.handle)
      resolved.handle.dispose()
      try {
        options.onBotSessionEnded?.(botId)
      } catch {
        // Best-effort cleanup when a bot session ends.
      }
      return
    }
    clearQueuedPrompts(botId, { purgeAllStates: true })
    if (livePromise) {
      const started = await livePromise.catch(() => null)
      if (started && !started.disposed) {
        started.runToken++
        started.pendingResponseObligation = null
        started.pendingImageDescriptions.length = 0
        rollbackStagedAttachments(started)
        clearQueuedPrompts(botId, { session: started, purgeAllStates: true })
        started.disposed = true
        started.unsubscribe()
        await abortHandle(started.handle)
        started.handle.dispose()
      }
    }
    try {
      options.onBotSessionEnded?.(botId)
    } catch {
      // Best-effort cleanup when a bot session ends.
    }
  }

  /**
   * Abort any active turn/compaction and dispose the live Pi/CLI session for a bot
   * being disabled WITHOUT deleting unstarted queued `bot.inbox` items. Releases
   * any active `pendingSteers` back to `queued` (mirroring graceful `shutdown()`).
   */
  async function disposeLiveSessionForDisable(botId: string): Promise<void> {
    clearAllIdleTimers(botId)
    botEventCoalescer.flush(botId)
    denyPendingForBot(botId)
    cancelledCliAttachments.delete(botId)
    cliSessionStatuses.delete(botId)

    const livePromise = liveSessions.get(botId)
    liveSessions.delete(botId)
    const resolved = resolvedLive.get(botId)
    resolvedLive.delete(botId)

    const teardownSession = async (live: LiveBotSession): Promise<void> => {
      const wasBusyOrCompacting = Boolean(
        live.transcript.busy ||
          live.compacting ||
          live.handle.isStreaming ||
          live.handle.isCompacting ||
          (isCliSessionHandle(live.handle) && live.handle.manualControlActive),
      )
      const activeOrigin = live.activeOrigin
      const activeLineage = live.activeLineage
      const abortedWaitTaskIds = [...live.activeWaitTaskIds]
      const hadPendingCompactionStart = live.hasPendingCompactionStart
      const compactionTerminalEmitted = live.compactionTerminalEmitted

      live.runToken++
      live.pendingResponseObligation = null
      live.pendingImageDescriptions.length = 0
      rollbackStagedAttachments(live)

      // Release any active steer claims back to `queued` without deleting queued items.
      const activeSteers = live.pendingSteers.splice(0)
      for (const steer of activeSteers) {
        stopSteerHeartbeat(steer)
        try {
          const released = inboxQueues.releaseClaim<BotInboxItem>(steer.inboxId, {
            claimedBy: steer.claimedBy,
            decrementAttempt: true,
            availableAt: steer.originalAvailableAt,
            payload: { ...steer.item, steering: false },
          })
          emitQueuedEventForBot(botId, { type: 'queued_removed', id: steer.inboxId })
          if (released) {
            const projected = projectInboxMessageToQueued(botId, released, tryEnsureDb())
            emitQueuedEventForBot(botId, queuedEventFromProjected(projected))
          }
        } catch {
          // Best-effort steer release.
        }
      }

      live.handle.clearQueue?.()
      live.disposed = true
      live.unsubscribe()
      await abortHandle(live.handle)
      live.handle.dispose()

      if (wasBusyOrCompacting) {
        clearActiveTurn(live)
        live.transcript.busy = false
        live.compacting = false
        const finAt = now()
        if (hadPendingCompactionStart && !compactionTerminalEmitted) {
          emitAppEvent('bots:event', { botId, event: { type: 'notice', tone: 'info', text: 'Compaction cancelled.', at: finAt } })
        }
        if (botsSettings.recordAiMetrics && activeLineage) {
          try {
            tryEnsureDb()?.metrics.finishTurn({
              turnId: activeLineage.turnId,
              finishedAt: finAt,
              status: 'aborted',
              errorCategory: 'aborted',
              errorMessage: null,
            })
            emitAppEvent('bots:metrics', {
              botId,
              traceId: activeLineage.traceId,
              turnId: activeLineage.turnId,
              at: finAt,
            })
          } catch {
            // Best-effort metric persistence.
          }
        }
        emitAppEvent('bots:event', { botId, event: { type: 'settled', aborted: true, at: finAt } })
        const rec = tryEnsureDb()?.getBot(botId) ?? null
        options.eventBus?.publish('bot.settled', {
          botId,
          aborted: true,
          ...(rec?.parentBotId ? { parentBotId: rec.parentBotId } : {}),
          at: finAt,
        })
        reconcileSettledWaitTasks({
          waitTaskIds: abortedWaitTaskIds,
          aborted: true,
          manualAbort: true,
          turnError: null,
          finishedAt: finAt,
        })
        if (activeOrigin?.kind === 'system' && activeOrigin.source === 'routine' && activeOrigin.runId) {
          options.getRoutineService?.()?.onRoutineTurnSettled(activeOrigin.runId, {
            aborted: true,
            manualAbort: true,
            disableAbort: true,
            turnError: null,
          })
        }
      }
    }

    if (resolved) {
      await teardownSession(resolved)
    } else if (livePromise) {
      const started = await livePromise.catch(() => null)
      if (started && !started.disposed) {
        await teardownSession(started)
      }
    }

    try {
      options.onBotSessionEnded?.(botId)
    } catch {
      // Best-effort cleanup when a bot session ends.
    }
  }

  function resolvePageReferences(
    botId: string,
    store: BotsDb,
    items: readonly AgentTranscriptItem[],
    queued?: readonly AgentQueuedMessage[],
  ): {
    referencedAttachments: BotAttachmentRecord[]
    referencedPins: ReturnType<BotsDb['listPinnedMessagesByMessageIds']>
  } {
    const refAttIds = collectReferencedAttachmentIds(items, queued)
    const referencedAttachments =
      refAttIds.length > 0 ? store.getAttachmentsByIds(botId, refAttIds).map(toAttachmentSummary) : []
    const pageMsgIds = collectPageMessageIds(items)
    const referencedPins = pageMsgIds.length > 0 ? store.listPinnedMessagesByMessageIds(botId, pageMsgIds) : []
    return { referencedAttachments, referencedPins }
  }

  function projectLatestTranscriptPage(
    botId: string,
    store: BotsDb,
    activeLive: LiveBotSession | null,
    limit: number,
  ): { transcript: AgentTranscript; page: BotTranscriptPageMeta } {
    const clamped = clampTranscriptPageLimit(limit)
    if (!activeLive) {
      const hydrated = store.hydrateTranscriptPage(botId, { limit: clamped })
      const compactedItems = compactTranscriptItemsForPayload(hydrated.transcript.items, hydrated.rowIds)
      const transcript: AgentTranscript =
        compactedItems === hydrated.transcript.items
          ? hydrated.transcript
          : { ...hydrated.transcript, items: compactedItems }
      return { transcript, page: hydrated.page }
    }

    activeLive.lastAccessedAt = now()
    const items = activeLive.transcript.items
    let persistedCount = 0
    let startIdx = 0
    for (let i = items.length - 1; i >= 0; i--) {
      if (getItemRowId(activeLive, items[i]) !== undefined) {
        persistedCount++
        if (persistedCount === clamped) {
          startIdx = i
          break
        }
      }
    }

    const sliceItems = startIdx > 0 ? items.slice(startIdx) : items
    let compactedItems = compactTranscriptItemsForPayload(sliceItems, (item) => getItemRowId(activeLive, item))
    let oldestMessageId: number | null = null
    let newestMessageId: number | null = null
    let loadedPersistedCount = 0
    for (let i = startIdx; i < items.length; i++) {
      const rowId = getItemRowId(activeLive, items[i])
      if (rowId !== undefined) {
        if (oldestMessageId === null || rowId < oldestMessageId) oldestMessageId = rowId
        if (newestMessageId === null || rowId > newestMessageId) newestMessageId = rowId
        loadedPersistedCount++
      }
    }

    let hasMore = oldestMessageId !== null ? store.hasOlderMessages(botId, oldestMessageId) : false

    // If caller requested a larger limit than currently kept in the live session tail, backfill from SQLite.
    if (loadedPersistedCount < clamped && hasMore && oldestMessageId !== null) {
      const older = store.hydrateTranscriptPage(botId, {
        beforeMessageId: oldestMessageId,
        limit: clamped - loadedPersistedCount,
      })
      if (older.transcript.items.length > 0) {
        const compactedOlder = compactTranscriptItemsForPayload(older.transcript.items, older.rowIds)
        const merged = prependOlderTranscriptItems(compactedItems, compactedOlder)
        compactedItems = merged.items
        loadedPersistedCount += merged.addedCount
        if (older.page.oldestMessageId !== null) {
          oldestMessageId = older.page.oldestMessageId
        }
        hasMore = older.page.hasMore
      } else {
        hasMore = false
      }
    }

    const transcript: AgentTranscript =
      compactedItems === items ? activeLive.transcript : { ...activeLive.transcript, items: compactedItems }
    const page: BotTranscriptPageMeta =
      oldestMessageId === null && newestMessageId === null
        ? { ...EMPTY_BOT_TRANSCRIPT_PAGE_META }
        : {
            hasMore,
            hasNewer: false,
            oldestMessageId,
            newestMessageId,
            loadedCount: loadedPersistedCount,
          }
    return { transcript, page }
  }

  async function buildBotDetail(botId: string): Promise<BotDetail> {
    const store = ensureDb()
    const record = store.getBot(botId)
    if (!record) throw new Error('That bot no longer exists.')
    const { models, defaultModel, cliHarnesses } = await currentModels()
    botEventCoalescer.flush(botId)
    const live = resolvedLive.get(botId)
    const activeLive = live && !live.disposed ? live : null
    const { transcript: baseTranscript, page: transcriptPage } = projectLatestTranscriptPage(
      botId,
      store,
      activeLive,
      BOT_TRANSCRIPT_DEFAULT_PAGE_SIZE,
    )
    const model = resolveModelForRecord(record, models, defaultModel, cliHarnesses)
    const durableQueued = projectDurableQueuedForBot(botId, store, activeLive, model)
    const transcript: AgentTranscript =
      durableQueued.length > 0
        ? { ...baseTranscript, queued: durableQueued }
        : (() => {
            if (!baseTranscript.queued) return baseTranscript
            const { queued: _q, ...rest } = baseTranscript
            return rest
          })()
    const rawEffort = activeLive?.handle.reasoningEffort ?? record.reasoningEffort ?? defaultReasoningEffort()
    const reasoningEffort = clampReasoningEffort(rawEffort, modelReasoningLevels(model))
    const rawCounts = store.getBotDetailCounts(botId)
    const includedSharedSkillCount = resolveEffectiveSkillsForBot(store, botId).effective.filter(
      (s) => s.source !== 'local',
    ).length
    const workflowsSvc = options.getWorkflowsService?.()
    const activeTasksSummary = activeTasksSummaryForBot(botId)
    const counts = {
      ...rawCounts,
      knowledge: rawCounts.knowledge + includedSharedSkillCount,
      ...(includedSharedSkillCount > 0 ? { sharedSkills: includedSharedSkillCount } : {}),
      ...(workflowsSvc ? { workflows: workflowsSvc.countByOwner(botId) } : {}),
      activeTasks: activeTasksSummary.activeCount,
    }
    const latestPin = counts.pins > 0 ? (store.listPinnedMessages(botId, { limit: 1 })[0] ?? null) : null
    const { referencedAttachments, referencedPins } = resolvePageReferences(
      botId,
      store,
      transcript.items,
      durableQueued,
    )
    return {
      bot: summaryOfRecord(record, models, defaultModel, undefined, undefined, cliHarnesses),
      transcript,
      transcriptPage,
      model,
      reasoningEffort,
      models,
      counts,
      latestPin,
      referencedPins,
      referencedAttachments,
    }
  }

  async function unblockAndDrainInbox(botIds?: readonly string[]): Promise<void> {
    if (closed) return
    const store = tryEnsureDb()
    if (!store) return
    const candidateIds = new Set<string>(botIds ?? [...blockedBots.keys()])
    if (!botIds) {
      for (const botId of getDurableQueuedCountsByBot().keys()) {
        candidateIds.add(botId)
      }
    }
    if (candidateIds.size === 0) return

    const { models, defaultModel, cliHarnesses } = await currentModels()
    if (closed) return
    let unblockedAny = false
    let enabledCandidateCount = 0
    for (const botId of candidateIds) {
      const record = store.getBot(botId)
      if (!record) {
        blockedBots.delete(botId)
        continue
      }
      if (record.disabled) continue
      enabledCandidateCount++
      const resolvedModel = resolveModelForRecord(record, models, defaultModel, cliHarnesses)
      if (!resolvedModel) continue
      if (blockedBots.delete(botId)) {
        unblockedAny = true
      }
      const queued = listDurableInboxMessagesForBot(botId)
      for (const msg of queued) {
        if (msg.state === 'queued' && msg.payload.blockedReason) {
          const updated = inboxQueues.updateQueuedMessage<BotInboxItem>(BOT_INBOX_QUEUE_NAME, msg.id, (current) => ({
            payload: { ...current.payload, blockedReason: null },
          }))
          if (updated) {
            unblockedAny = true
            const projected = projectInboxMessageToQueued(botId, updated, store)
            emitQueuedEventForBot(botId, queuedEventFromProjected(projected))
          }
        }
      }
    }
    if (unblockedAny || enabledCandidateCount > 0) {
      inboxQueues.notify(BOT_INBOX_QUEUE_NAME)
      if (unblockedAny) broadcastList()
    }
  }

  async function updateBotInternal(
    botId: string,
    patch: UpdateBotInput,
    internalOptions?: {
      savedAvatarFile?: { version: string; filePath: string }
      removeAvatarImage?: boolean
      signal?: AbortSignal
      rejectMcpOnCli?: boolean
    },
  ): Promise<{
    updated: BotRecord
    summary: BotSummary
    previous: BotRecord
    changedFields: string[]
  }> {
    if (internalOptions?.signal?.aborted) {
      throw new Error('Aborted.')
    }
    const store = ensureDb()
    const initial = store.getBot(botId)
    if (!initial) throw new Error('That bot no longer exists.')

    if (patch.name !== undefined && patch.name.trim() !== initial.name.trim()) {
      const lengthError = botNameLengthError(patch.name.trim())
      if (lengthError) throw new Error(lengthError)
      const basicSlugCheck = validateTeamMemberNameUniqueness({
        name: patch.name.trim(),
        teamMembers: [],
      })
      if (!basicSlugCheck.ok) {
        throw new TeamNameConflictError(basicSlugCheck)
      }
    }

    if (patch.backend !== undefined && patch.backend !== initial.backend) {
      throw new Error('Changing a bot’s implementation backend after creation is not supported.')
    }
    if (
      patch.harnessId !== undefined &&
      (patch.harnessId?.trim() || null) !== (initial.cliHarnessId ?? null)
    ) {
      throw new Error('Changing a bot’s CLI harness after creation is not supported.')
    }

    let nextCliModelPatch: string | null | undefined
    let nextCliEffortPatch: string | null | undefined
    if (initial.backend === 'cli-agent') {
      if (patch.model !== undefined && patch.model !== null) {
        throw new Error('Pi model override is not valid for CLI-backed bots; update cliModel instead.')
      }
      if (patch.reasoningEffort !== undefined && patch.reasoningEffort !== null) {
        throw new Error(
          'Pi reasoningEffort is not valid for CLI-backed bots; update cliReasoningEffort instead.',
        )
      }
      if (internalOptions?.rejectMcpOnCli && patch.mcpServers !== undefined) {
        throw new Error('MCP server assignments are not supported on CLI-backed bots.')
      }
      if (patch.cliModel !== undefined) {
        const check = validateCliBotModel(patch.cliModel)
        if (!check.ok) throw new Error(check.error)
        nextCliModelPatch = check.value
      }
      if (patch.cliReasoningEffort !== undefined) {
        const check = validateCliBotReasoningEffort(
          patch.cliReasoningEffort,
          initial.cliHarnessId ?? 'antigravity',
        )
        if (!check.ok) throw new Error(check.error)
        nextCliEffortPatch = check.value
      }
    } else {
      if (patch.cliModel !== undefined && patch.cliModel !== null && patch.cliModel !== '') {
        throw new Error('cliModel is only supported on CLI-backed bots.')
      }
      if (
        patch.cliReasoningEffort !== undefined &&
        patch.cliReasoningEffort !== null &&
        patch.cliReasoningEffort !== ''
      ) {
        throw new Error('cliReasoningEffort is only supported on CLI-backed bots.')
      }
    }

    let nextAvatarColor: BotAvatarColorId | undefined
    if (patch.avatarColor !== undefined) {
      if (!isValidBotAvatarColor(patch.avatarColor)) {
        throw new Error('Invalid avatar color.')
      }
      nextAvatarColor = patch.avatarColor
    }

    let nextAvatarEmoji: string | undefined
    if (patch.avatarEmoji !== undefined) {
      const emojiCheck = validateBotAvatarEmoji(patch.avatarEmoji)
      if (!emojiCheck.ok) {
        throw new Error(emojiCheck.error)
      }
      nextAvatarEmoji = emojiCheck.emoji
    }

    let nextAvatarKind: BotAvatarKind | undefined
    let nextAvatarImageVersion: string | null | undefined
    let shouldClearAvatarFiles = false
    if (internalOptions?.savedAvatarFile) {
      nextAvatarKind = 'image'
      nextAvatarImageVersion = internalOptions.savedAvatarFile.version
    } else if (internalOptions?.removeAvatarImage) {
      nextAvatarKind = 'emoji'
      nextAvatarImageVersion = null
      shouldClearAvatarFiles = true
    } else if (patch.avatarKind !== undefined) {
      if (!isValidBotAvatarKind(patch.avatarKind)) {
        throw new Error('Invalid avatar kind.')
      }
      if (patch.avatarKind === 'image') {
        const hasImage =
          initial.avatarImageVersion !== null &&
          resolveBotAvatarImageFile(botHomeDir(botId), initial.avatarImageVersion) !== null
        if (!hasImage) {
          throw new Error('Upload an avatar image before switching to image mode.')
        }
        nextAvatarKind = 'image'
      } else {
        nextAvatarKind = 'emoji'
        if (initial.avatarImageVersion !== null) {
          nextAvatarImageVersion = null
          shouldClearAvatarFiles = true
        }
      }
    }

    let nextInstructionsPatch: string | null | undefined = undefined
    if (patch.instructions !== undefined) {
      const instrCheck = validateBotInstructions(patch.instructions)
      if (!instrCheck.ok) {
        throw new Error(instrCheck.error)
      }
      nextInstructionsPatch = instrCheck.value
    }

    const needsAgentsMdRewrite =
      patch.name !== undefined ||
      patch.about !== undefined ||
      patch.instructions !== undefined ||
      patch.model !== undefined ||
      nextCliModelPatch !== undefined ||
      nextCliEffortPatch !== undefined
    const nextMcpServersPatch =
      initial.backend === 'cli-agent'
        ? undefined
        : patch.mcpServers !== undefined
          ? normalizeBotMcpServerNames(patch.mcpServers)
          : undefined
    const runRewriteUpdate = () =>
      withAgentsMdLock(botId, async () => {
        if (internalOptions?.signal?.aborted) throw new Error('Aborted.')
        if (closed || !db) throw new Error('Bots service has shut down.')
        if (deletingBots.has(botId)) throw new Error('That bot no longer exists.')
        const fresh = store.getBot(botId)
        if (!fresh) throw new Error('That bot no longer exists.')

        const nextName = patch.name !== undefined ? patch.name.trim() : fresh.name
        if (patch.name !== undefined && nextName !== fresh.name.trim()) {
          const lengthError = botNameLengthError(nextName)
          if (lengthError) throw new Error(lengthError)
          const teamId = fresh.parentBotId ?? fresh.id
          const uniqueness = validateTeamMemberNameUniqueness({
            name: nextName,
            teamMembers: listTeamMembers(teamId, store.listBots()),
            excludeBotId: fresh.id,
          })
          if (!uniqueness.ok) {
            throw new TeamNameConflictError(uniqueness)
          }
        }

        const nextAbout = patch.about !== undefined ? patch.about : fresh.about
        const nextInstructions = nextInstructionsPatch !== undefined ? nextInstructionsPatch : fresh.instructions
        const nextModel =
          fresh.backend === 'cli-agent'
            ? null
            : patch.model !== undefined
              ? normalizeModelRef(patch.model)
              : fresh.model
        const nextCliModel = nextCliModelPatch !== undefined ? nextCliModelPatch : fresh.cliModel
        const nextCliEffort = nextCliEffortPatch !== undefined ? nextCliEffortPatch : fresh.cliReasoningEffort
        const nextReasoning =
          fresh.backend === 'cli-agent'
            ? null
            : patch.reasoningEffort !== undefined
              ? patch.reasoningEffort === null
                ? null
                : (validReasoningEffort(patch.reasoningEffort) ?? fresh.reasoningEffort)
              : fresh.reasoningEffort
        const nextSettings =
          patch.settings !== undefined ? normalizeBotSettings(patch.settings, fresh.settings) : fresh.settings

        // Write AGENTS.md atomically BEFORE mutating SQLite; a failed write aborts the update.
        const agentsMd = renderAgentsMdForRecord(fresh, store, {
          name: nextName,
          about: nextAbout,
          instructions: nextInstructions,
          model: nextModel,
          cliModel: nextCliModel,
          cliReasoningEffort: nextCliEffort,
        })
        await writeCanonicalAgentsMd(fresh.id, agentsMd)
        if (internalOptions?.signal?.aborted) throw new Error('Aborted.')
        if (closed || !db) throw new Error('Bots service has shut down.')
        const saved = store.updateBot(botId, {
          name: nextName,
          about: nextAbout,
          ...(nextInstructionsPatch !== undefined ? { instructions: nextInstructions } : {}),
          ...(nextCliModelPatch !== undefined ? { cliModel: nextCliModel } : {}),
          ...(nextCliEffortPatch !== undefined ? { cliReasoningEffort: nextCliEffort } : {}),
          model: nextModel,
          reasoningEffort: nextReasoning,
          settings: nextSettings,
          ...(nextMcpServersPatch !== undefined ? { mcpServers: nextMcpServersPatch } : {}),
          ...(nextAvatarKind !== undefined ? { avatarKind: nextAvatarKind } : {}),
          ...(nextAvatarColor !== undefined ? { avatarColor: nextAvatarColor } : {}),
          ...(nextAvatarEmoji !== undefined ? { avatarEmoji: nextAvatarEmoji } : {}),
          ...(nextAvatarImageVersion !== undefined ? { avatarImageVersion: nextAvatarImageVersion } : {}),
          updatedAt: now(),
        })
        return { updated: saved, previous: fresh }
      })

    const initialTeamId = initial.parentBotId ?? initial.id
    const { updated, previous } = needsAgentsMdRewrite
      ? patch.name !== undefined
        ? await locks.withLock(teamNameLockKey(initialTeamId), runRewriteUpdate, {
            label: 'bots.team-name.update',
            ...(internalOptions?.signal ? { signal: internalOptions.signal } : {}),
          })
        : await runRewriteUpdate()
      : (() => {
          if (internalOptions?.signal?.aborted) throw new Error('Aborted.')
          const nextReasoning =
            initial.backend === 'cli-agent'
              ? null
              : patch.reasoningEffort !== undefined
                ? patch.reasoningEffort === null
                  ? null
                  : (validReasoningEffort(patch.reasoningEffort) ?? initial.reasoningEffort)
                : initial.reasoningEffort
          const nextSettings =
            patch.settings !== undefined ? normalizeBotSettings(patch.settings, initial.settings) : initial.settings
          const saved = store.updateBot(botId, {
            reasoningEffort: nextReasoning,
            settings: nextSettings,
            ...(nextMcpServersPatch !== undefined ? { mcpServers: nextMcpServersPatch } : {}),
            ...(nextAvatarKind !== undefined ? { avatarKind: nextAvatarKind } : {}),
            ...(nextAvatarColor !== undefined ? { avatarColor: nextAvatarColor } : {}),
            ...(nextAvatarEmoji !== undefined ? { avatarEmoji: nextAvatarEmoji } : {}),
            ...(nextAvatarImageVersion !== undefined ? { avatarImageVersion: nextAvatarImageVersion } : {}),
            updatedAt: now(),
          })
          return { updated: saved, previous: initial }
        })()
    if (!updated) throw new Error('That bot no longer exists.')

    if (internalOptions?.savedAvatarFile) {
      await cleanupBotAvatarFiles(botHomeDir(botId), internalOptions.savedAvatarFile.version)
    } else if (shouldClearAvatarFiles) {
      await cleanupBotAvatarFiles(botHomeDir(botId), null)
    }

    const previousName = previous.name
    const previousMcpServers = previous.mcpServers
    const mcpServersChanged =
      nextMcpServersPatch !== undefined &&
      (updated.mcpServers.length !== previousMcpServers.length ||
        updated.mcpServers.some((name, idx) => name !== previousMcpServers[idx]))

    const changedFields: string[] = []
    if (updated.name !== previous.name) changedFields.push('name')
    if (updated.about !== previous.about) changedFields.push('about')
    if (updated.instructions !== previous.instructions) changedFields.push('instructions')
    if (updated.avatarEmoji !== previous.avatarEmoji) changedFields.push('avatarEmoji')
    if (updated.avatarColor !== previous.avatarColor) changedFields.push('avatarColor')
    if (updated.avatarKind !== previous.avatarKind) changedFields.push('avatarKind')
    if (updated.avatarImageVersion !== previous.avatarImageVersion) {
      changedFields.push(updated.avatarImageVersion ? 'avatarImage' : 'removeAvatarImage')
    }
    const prevModelKey = previous.model ? `${previous.model.provider}/${previous.model.id}` : ''
    const nextModelKey = updated.model ? `${updated.model.provider}/${updated.model.id}` : ''
    if (prevModelKey !== nextModelKey) changedFields.push('model')
    if (updated.reasoningEffort !== previous.reasoningEffort) changedFields.push('reasoningEffort')
    if (updated.cliModel !== previous.cliModel) changedFields.push('cliModel')
    if (updated.cliReasoningEffort !== previous.cliReasoningEffort) changedFields.push('cliReasoningEffort')
    if (mcpServersChanged) changedFields.push('mcpServers')

    if (updated.name !== previousName && !closed && db) {
      const teamId = updated.parentBotId ?? updated.id
      try {
        const renamedEvent = store.appendTeamEvent({
          teamId,
          type: 'bot.renamed',
          actorBotId: updated.id,
          payload: {
            botId: updated.id,
            previousName,
            newName: updated.name,
          },
          at: now(),
        })
        emitTeamEvent(renamedEvent)
      } catch (error) {
        log.warn('failed to append bot.renamed team event', { botId: updated.id, teamId, error })
      }
      for (const child of store.listChildBots(updated.id)) {
        if (closed || !db) break
        await syncBotAgentsMd(child, store)
      }
      broadcastPins(updated.id)
    }

    const live = resolvedLive.get(botId)
    if (live && !live.disposed) {
      live.botName = updated.name
      if (needsAgentsMdRewrite) {
        live.handle.setContextFiles?.([botAgentsMdPath(updated.id)])
      }
      if (isCliSessionHandle(live.handle)) {
        if (nextCliModelPatch !== undefined || nextCliEffortPatch !== undefined) {
          live.handle.updateCliConfig({
            ...(nextCliModelPatch !== undefined ? { model: updated.cliModel } : {}),
            ...(nextCliEffortPatch !== undefined ? { reasoningEffort: updated.cliReasoningEffort } : {}),
          })
        }
      } else if (!live.transcript.busy && !live.compacting) {
        if (patch.model !== undefined) {
          if (updated.model) {
            await live.handle.setModel(updated.model.provider, updated.model.id).catch(() => undefined)
          } else {
            await live.handle.syncModel(aiSettings?.defaultModel ?? null).catch(() => undefined)
          }
        }
        if (patch.reasoningEffort !== undefined) {
          live.handle.setReasoningEffort?.(updated.reasoningEffort ?? defaultReasoningEffort())
        }
      } else {
        if (patch.model !== undefined) live.pendingModelSync = true
        if (patch.reasoningEffort !== undefined) live.pendingReasoningSync = true
      }
    }

    if (mcpServersChanged) {
      await reloadMcpForBots({ botIds: [botId] })
    }
    if (patch.model !== undefined || nextCliModelPatch !== undefined || nextCliEffortPatch !== undefined) {
      trackBackgroundTask(unblockAndDrainInbox([botId]), botId)
    }

    const { models, defaultModel, cliHarnesses } = await currentModels()
    const summary = summaryOfRecord(updated, models, defaultModel, undefined, undefined, cliHarnesses)
    broadcastList()
    if (patch.name !== undefined) {
      broadcastSkillLibrary({ reason: 'bot-updated', at: now(), affectedBotIds: [botId] })
    }
    return { updated, summary, previous, changedFields }
  }

  const api: BotsApi = {
    async list() {
      return buildListInfo()
    },

    async create(input: CreateBotInput) {
      return createBotRecord(input, { lockLabel: 'api.create' })
    },

    async update(botId: string, patch: UpdateBotInput) {
      const { summary } = await updateBotInternal(botId, patch)
      return summary
    },

    async setAvatarImage(botId: string, input: SetBotAvatarImageInput) {
      const store = ensureDb()
      const existing = store.getBot(botId)
      if (!existing) throw new Error('That bot no longer exists.')
      if (!input || !(input.bytes instanceof Uint8Array)) {
        throw new Error('Avatar image data is required.')
      }

      const startedAt = now()
      const processor = options.avatarImageProcessor ?? processBotAvatarImage
      const normalized = await processor(Buffer.from(input.bytes))
      const homeDir = botHomeDir(botId)
      const savedFile = await saveBotAvatarImageFile(homeDir, normalized)

      let updated: BotRecord | null = null
      try {
        if (closed || !db) throw new Error('Bots service has shut down.')
        updated = store.updateBot(botId, {
          avatarKind: 'image',
          avatarImageVersion: savedFile.version,
          updatedAt: now(),
        })
        if (!updated) throw new Error('That bot no longer exists.')
      } catch (error) {
        await fs.rm(savedFile.filePath, { force: true }).catch(() => undefined)
        throw error
      }

      await cleanupBotAvatarFiles(homeDir, savedFile.version)
      recordActivity({
        scope: 'bot',
        botId,
        repoPath: null,
        at: startedAt,
        label: 'User: Update bot avatar',
        detail: `Updated avatar image for ${updated.name}`,
        durationMs: Math.max(0, now() - startedAt),
        ok: true,
        error: '',
      })
      const { models, defaultModel, cliHarnesses } = await currentModels()
      const summary = summaryOfRecord(updated, models, defaultModel, undefined, undefined, cliHarnesses)
      broadcastList()
      return summary
    },

    async removeAvatarImage(botId: string) {
      const store = ensureDb()
      const existing = store.getBot(botId)
      if (!existing) throw new Error('That bot no longer exists.')
      const startedAt = now()
      const updated = store.updateBot(botId, {
        avatarKind: 'emoji',
        avatarImageVersion: null,
        updatedAt: now(),
      })
      if (!updated) throw new Error('That bot no longer exists.')
      await cleanupBotAvatarFiles(botHomeDir(botId), null)
      recordActivity({
        scope: 'bot',
        botId,
        repoPath: null,
        at: startedAt,
        label: 'User: Remove bot avatar',
        detail: `Removed avatar image for ${updated.name}`,
        durationMs: Math.max(0, now() - startedAt),
        ok: true,
        error: '',
      })
      const { models, defaultModel, cliHarnesses } = await currentModels()
      const summary = summaryOfRecord(updated, models, defaultModel, undefined, undefined, cliHarnesses)
      broadcastList()
      return summary
    },

    async setPinned(botId: string, pinned: boolean) {
      const store = ensureDb()
      const existing = store.getBot(botId)
      if (!existing) throw new Error('That bot no longer exists.')
      if (existing.parentBotId !== null) {
        throw new Error('Sub-bots cannot be pinned.')
      }
      const nextPinned = Boolean(pinned)
      const startedAt = now()
      const updated = store.setBotPinned(botId, nextPinned, startedAt)
      if (!updated) throw new Error('That bot no longer exists.')
      recordActivity({
        scope: 'bot',
        botId,
        repoPath: null,
        at: startedAt,
        label: nextPinned ? 'User: Pin bot' : 'User: Unpin bot',
        detail: nextPinned ? `Pinned ${updated.name} to top` : `Unpinned ${updated.name} from top`,
        durationMs: Math.max(0, now() - startedAt),
        ok: true,
        error: '',
      })
      const { models, defaultModel, cliHarnesses } = await currentModels()
      const summary = summaryOfRecord(updated, models, defaultModel, undefined, undefined, cliHarnesses)
      broadcastList()
      return summary
    },

    async setAdminAccess(botId: string, adminAccess: boolean) {
      const store = ensureDb()
      const existing = store.getBot(botId)
      if (!existing) throw new Error('That bot no longer exists.')
      if (typeof adminAccess !== 'boolean') {
        throw new Error('adminAccess must be a boolean.')
      }
      const startedAt = now()
      const changed = existing.adminAccess !== adminAccess
      const updated = store.setBotAdminAccess(botId, adminAccess, startedAt)
      if (!updated) throw new Error('That bot no longer exists.')

      if (!adminAccess) {
        abortInFlightAdminCalls(botId)
      }

      if (changed) {
        await syncBotAgentsMd(updated, store)
        recordActivity({
          scope: 'bot',
          botId,
          repoPath: null,
          at: startedAt,
          label: adminAccess ? 'User: Grant admin access' : 'User: Revoke admin access',
          detail: adminAccess
            ? `Granted Admin access to ${updated.name} (${updated.id})`
            : `Revoked Admin access from ${updated.name} (${updated.id})`,
          durationMs: Math.max(0, now() - startedAt),
          ok: true,
          error: '',
        })

        const live = resolvedLive.get(botId)
        if (live && !live.disposed) {
          if (isCliSessionHandle(live.handle)) {
            live.handle.requestConfigRestart()
          } else {
            live.handle.setContextFiles?.([botAgentsMdPath(updated.id)])
            if (!live.transcript.busy && !live.compacting && !live.handle.isStreaming && !dispatchingBots.has(botId)) {
              disposeIdlePiSessionForToolRefresh(live)
            } else {
              live.pendingAdminToolsReload = true
            }
          }
        }
      }

      const { models, defaultModel, cliHarnesses } = await currentModels()
      const summary = summaryOfRecord(updated, models, defaultModel, undefined, undefined, cliHarnesses)
      broadcastList()
      return summary
    },

    async setDisabled(botId: string, disabled: boolean) {
      const store = ensureDb()
      const existing = store.getBot(botId)
      if (!existing) throw new Error('That bot no longer exists.')
      if (typeof disabled !== 'boolean') {
        throw new Error('disabled must be a boolean.')
      }
      const startedAt = now()
      const changed = existing.disabled !== disabled
      const updated = store.setBotDisabled(botId, disabled, startedAt)
      if (!updated) throw new Error('That bot no longer exists.')

      if (disabled) {
        // Persist gate first (above), then abort active turn/compaction & dispose live session
        // WITHOUT deleting unstarted queued `bot.inbox` items, and suspend scheduled routines.
        await disposeLiveSessionForDisable(botId)
        options.getRoutineService?.()?.onBotDisabledChanged(botId, true)
      } else {
        // Clear disabled gate, reschedule routines (skipping missed one-offs / strictly future recurring),
        // reconcile pending Team Card outbox rows, and wake the durable inbox consumer for FIFO drain.
        options.getRoutineService?.()?.onBotDisabledChanged(botId, false)
        await unblockAndDrainInbox([botId])
        inboxQueues.notify(BOT_INBOX_QUEUE_NAME)
        trackBackgroundTask(
          reconcileTeamCardOutboxForBot(botId).catch((error) => {
            log.warn('team card outbox reconciliation failed on bot enable', { botId, error })
          }),
          botId,
        )
      }

      if (changed) {
        recordActivity({
          scope: 'bot',
          botId,
          repoPath: null,
          at: startedAt,
          label: disabled ? 'User: Disable bot' : 'User: Enable bot',
          detail: disabled
            ? `Disabled ${updated.name} (${updated.id})`
            : `Enabled ${updated.name} (${updated.id})`,
          durationMs: Math.max(0, now() - startedAt),
          ok: true,
          error: '',
        })
      }

      const { models, defaultModel, cliHarnesses } = await currentModels()
      const summary = summaryOfRecord(updated, models, defaultModel, undefined, undefined, cliHarnesses)
      broadcastList()
      return summary
    },

    async createGroup(name?: string): Promise<BotGroup> {
      const store = ensureDb()
      if (name !== undefined && typeof name !== 'string') {
        throw new Error('Section name must be a string.')
      }
      const startedAt = now()
      const created = store.createGroup({ id: mintGroupId(), name, now: startedAt })
      recordActivity({
        scope: 'application',
        repoPath: null,
        at: startedAt,
        label: 'Bots: Create section',
        detail: `Created section "${created.name}"`,
        durationMs: Math.max(0, now() - startedAt),
        ok: true,
        error: '',
      })
      broadcastList()
      return created
    },

    async renameGroup(groupId: string, name: string): Promise<BotGroup> {
      const store = ensureDb()
      const id = typeof groupId === 'string' ? groupId.trim() : ''
      if (!id || !isValidBotGroupId(id)) {
        throw new Error('Invalid section identifier.')
      }
      if (typeof name !== 'string') {
        throw new Error('Section name must be a string.')
      }
      const startedAt = now()
      const previous = isBuiltinBotGroupId(id) ? null : store.getGroup(id)
      const updated = store.renameGroup(id, name, startedAt)
      recordActivity({
        scope: 'application',
        repoPath: null,
        at: startedAt,
        label: 'Bots: Rename section',
        detail: previous ? `Renamed section "${previous.name}" to "${updated.name}"` : `Renamed section to "${updated.name}"`,
        durationMs: Math.max(0, now() - startedAt),
        ok: true,
        error: '',
      })
      if (!previous || previous.name !== updated.name) {
        const affectedBotIds = store
          .listBots()
          .filter((bot) => bot.parentBotId === null && bot.groupId === updated.id)
          .map((bot) => bot.id)
        await refreshAgentsMdForBotsAndDescendants(affectedBotIds, store)
      }
      broadcastList()
      return updated
    },

    async deleteGroup(groupId: string): Promise<void> {
      const store = ensureDb()
      const id = typeof groupId === 'string' ? groupId.trim() : ''
      if (!id || !isValidBotGroupId(id)) {
        throw new Error('Invalid section identifier.')
      }
      const startedAt = now()
      const existing = isBuiltinBotGroupId(id) ? null : store.getGroup(id)
      const result = store.deleteGroup(id)
      if (!result.deleted) return
      recordActivity({
        scope: 'application',
        repoPath: null,
        at: startedAt,
        label: 'Bots: Delete section',
        detail: existing
          ? `Deleted section "${existing.name}" (${result.ungroupedBotIds.length} ${result.ungroupedBotIds.length === 1 ? 'bot' : 'bots'} moved to Ungrouped)`
          : 'Deleted section',
        durationMs: Math.max(0, now() - startedAt),
        ok: true,
        error: '',
      })
      if (result.ungroupedBotIds.length > 0) {
        await refreshAgentsMdForBotsAndDescendants(result.ungroupedBotIds, store)
      }
      broadcastList()
    },

    async reorderGroups(orderedIds: string[]): Promise<BotGroup[]> {
      const store = ensureDb()
      if (!Array.isArray(orderedIds) || !orderedIds.every((id) => typeof id === 'string')) {
        throw new Error('orderedIds must be an array of section IDs.')
      }
      const startedAt = now()
      const reordered = store.reorderGroups(orderedIds, startedAt)
      broadcastList()
      return reordered
    },

    async setGroupCollapsed(groupId: string, collapsed: boolean): Promise<void> {
      const store = ensureDb()
      const id = typeof groupId === 'string' ? groupId.trim() : ''
      if (!id || !isValidBotGroupId(id)) {
        throw new Error('Invalid section identifier.')
      }
      store.setGroupCollapsed(id, Boolean(collapsed), now())
      broadcastList()
    },

    async setBotGroup(botId: string, groupId: string | null, groupOptions?: { unpin?: boolean }): Promise<BotSummary> {
      const store = ensureDb()
      const id = typeof botId === 'string' ? botId.trim() : ''
      if (!id) throw new Error('That bot no longer exists.')
      if (groupId !== null && typeof groupId !== 'string') {
        throw new Error('Invalid section identifier.')
      }
      const unpin = Boolean(groupOptions?.unpin)
      const startedAt = now()
      const existing = store.getBot(id)
      const previousGroupId = existing?.groupId ?? null
      const targetGroup = groupId ? store.getGroup(groupId.trim()) : null
      const updated = store.setBotGroup(id, groupId, { unpin, now: startedAt })
      recordActivity({
        scope: 'bot',
        botId: id,
        repoPath: null,
        at: startedAt,
        label: 'User: Move bot to section',
        detail: targetGroup
          ? `Moved ${updated.name} to "${targetGroup.name}"${unpin ? ' (unpinned)' : ''}`
          : `Moved ${updated.name} to Ungrouped${unpin ? ' (unpinned)' : ''}`,
        durationMs: Math.max(0, now() - startedAt),
        ok: true,
        error: '',
      })
      if (previousGroupId !== updated.groupId) {
        await refreshAgentsMdForBotsAndDescendants([updated.id], store)
      }
      const { models, defaultModel, cliHarnesses } = await currentModels()
      const summary = summaryOfRecord(updated, models, defaultModel, undefined, undefined, cliHarnesses)
      broadcastList()
      return summary
    },

    async delete(botId: string) {
      const inFlightDelete = deletingBots.get(botId)
      if (inFlightDelete) return inFlightDelete
      const store = ensureDb()
      const existing = store.getBot(botId)
      if (!existing) return

      const isRootBot = existing.parentBotId === null
      const childIds = isRootBot
        ? collectBotAndDescendantIds([botId], store).filter((id) => id !== botId)
        : []
      const allDeletingIds = [botId, ...childIds]

      let releaseDelete!: () => void
      const deleteGate = new Promise<void>((resolve) => {
        releaseDelete = resolve
      })
      for (const targetId of allDeletingIds) {
        if (!deletingBots.has(targetId)) {
          deletingBots.set(targetId, deleteGate)
        }
      }

      try {
        // Fail active wait tasks owned by surviving bots that target any bot being deleted (FR-19),
        // and remove any unstarted queued inbox items created by the deleting bot(s) on surviving targets.
        const allDeletingSet = new Set(allDeletingIds)
        const affectedSurvivingWaitOwners = new Set<string>()
        const deleteAt = now()
        for (const targetId of allDeletingIds) {
          for (const incomingWait of store.listActiveWaitTasksForTarget(targetId)) {
            if (allDeletingSet.has(incomingWait.ownerBotId)) continue
            const failed = store.failWaitTask(incomingWait.id, {
              reason: 'Target bot was deleted.',
              outcome: 'target_deleted',
              finishedAt: deleteAt,
            })
            if (failed.transitioned) {
              affectedSurvivingWaitOwners.add(incomingWait.ownerBotId)
            }
          }
          for (const outgoingWait of store.listWaitTasksForOwner(targetId, { activeOnly: true })) {
            if (allDeletingSet.has(outgoingWait.targetBotId)) continue
            if (outgoingWait.targetInboxId) {
              try {
                const msg = inboxQueues.getCore()?.getMessage<BotInboxItem>(outgoingWait.targetInboxId)
                if (
                  msg &&
                  msg.queue === BOT_INBOX_QUEUE_NAME &&
                  msg.partitionKey === botInboxPartitionKey(outgoingWait.targetBotId) &&
                  msg.state === 'queued'
                ) {
                  if (inboxQueues.cancel(BOT_INBOX_QUEUE_NAME, outgoingWait.targetInboxId)) {
                    emitQueuedEventForBot(outgoingWait.targetBotId, {
                      type: 'queued_removed',
                      id: outgoingWait.targetInboxId,
                    })
                  }
                }
              } catch {
                // Best-effort cleanup.
              }
            }
          }
        }

        // Clean up sub-bots first (when deleting a root bot) and then the target bot itself.
        const cleanupOrder = [...childIds, botId]
        for (const targetId of cleanupOrder) {
          abortAllExtractionsForBot(targetId)
          mediaRegistry.clearBot(targetId)
          options.getRoutineService?.()?.onBotDeleted(targetId)
          options.getWorkflowsService?.()?.onBotDeleted(targetId)
          options.onBotDeleted?.(targetId)
          botEventCoalescer.clear(targetId)
          await disposeLiveSession(targetId)
          cliSessionStatuses.delete(targetId)
          await waitForBotBackgroundTasks(targetId)
          communicationGuard.reset(targetId)
        }

        // Remove home folders for any cascaded sub-bots first, then delete the target home + DB rows.
        for (const childId of childIds) {
          const childHome = botHomeDir(childId)
          await withAgentsMdLock(childId, async () => {
            if (closed || !db) return
            await fs.rm(childHome, { recursive: true, force: true })
          })
        }

        const prevTeamCardSeq =
          !isRootBot && existing.parentBotId && !closed && db
            ? store.teamCards.getLatestSeq(existing.parentBotId)
            : 0

        const homeDir = botHomeDir(botId)
        await withAgentsMdLock(botId, async () => {
          if (closed || !db) return
          await fs.rm(homeDir, { recursive: true, force: true })
          if (!closed && db) store.deleteBot(botId)
          compactionAttemptedAnchorByBot.delete(botId)
          pendingCacheMarkersByBot.delete(botId)
        })

        // Emit live Team Cards events for any `card.watch_removed` cleanup events appended during sub-bot deletion.
        if (!isRootBot && existing.parentBotId && !closed && db && !deletingBots.has(existing.parentBotId)) {
          try {
            const watchRemovedEvents = store.teamCards.listEventsAfterSeq(
              existing.parentBotId,
              prevTeamCardSeq,
            )
            for (const ev of watchRemovedEvents) {
              if (ev.type !== 'card.watch_removed') continue
              emitAppEvent('bots:team-cards', {
                teamId: ev.teamId,
                seq: ev.seq,
                type: ev.type,
                boardId: ev.boardId,
                cardId: ev.cardId,
                at: ev.at,
              })
            }
          } catch (error) {
            log.debug('failed to emit bots:team-cards watch cleanup events after sub-bot deletion', {
              botId: existing.id,
              teamId: existing.parentBotId,
              error,
            })
          }
        }

        // Deleting an individual team member appends `bot.left` to its leader's team while retaining team history.
        if (!isRootBot && existing.parentBotId && !closed && db && !deletingBots.has(existing.parentBotId)) {
          if (store.getBot(existing.parentBotId)) {
            try {
              const leftEvent = store.appendTeamEvent({
                teamId: existing.parentBotId,
                type: 'bot.left',
                actorBotId: existing.id,
                payload: {
                  botId: existing.id,
                  botName: existing.name,
                  reason: 'deleted',
                },
                at: now(),
              })
              emitTeamEvent(leftEvent)
            } catch (error) {
              log.warn('failed to append bot.left team event', {
                botId: existing.id,
                teamId: existing.parentBotId,
                error,
              })
            }
          }
        }

        broadcastList()
        for (const targetId of cleanupOrder) {
          botTemplatesService.onBotDeleted(targetId)
        }
        for (const ownerId of affectedSurvivingWaitOwners) {
          notifyWaitTasksChanged(ownerId, 'target_deleted')
        }
        broadcastSkillLibrary({ reason: 'bot-deleted', at: now(), affectedBotIds: allDeletingIds })
      } finally {
        for (const targetId of allDeletingIds) {
          if (deletingBots.get(targetId) === deleteGate) {
            deletingBots.delete(targetId)
          }
        }
        releaseDelete()
      }
    },

    async open(botId: string) {
      const store = ensureDb()
      const record = store.getBot(botId)
      if (!record) throw new Error('That bot no longer exists.')
      await ensureBotHomeLayout(record)
      scheduleHashBackfill(botId)
      if (store.clearUnread(botId)) broadcastList()
      return buildBotDetail(botId)
    },

    async listMessagesPage(botId: string, pageOptions?: BotTranscriptPageOptions): Promise<BotTranscriptPageResult> {
      const store = ensureDb()
      const record = store.getBot(botId)
      if (!record) throw new Error('That bot no longer exists.')
      const limit = clampTranscriptPageLimit(pageOptions?.limit)
      if (pageOptions?.beforeMessageId !== undefined) {
        const beforeId = pageOptions.beforeMessageId
        if (!Number.isInteger(beforeId) || beforeId <= 0) {
          throw new Error('Invalid beforeMessageId cursor.')
        }
        const hydrated = store.hydrateTranscriptPage(botId, { beforeMessageId: beforeId, limit })
        const items = compactTranscriptItemsForPayload(hydrated.transcript.items, hydrated.rowIds)
        const { referencedAttachments, referencedPins } = resolvePageReferences(botId, store, items)
        return {
          items,
          page: hydrated.page,
          referencedAttachments,
          referencedPins,
        }
      }

      const { models, defaultModel } = await currentModels()
      botEventCoalescer.flush(botId)
      const live = resolvedLive.get(botId)
      const activeLive = live && !live.disposed ? live : null
      const { transcript: baseTranscript, page } = projectLatestTranscriptPage(botId, store, activeLive, limit)
      const model = resolveModelForRecord(record, models, defaultModel)
      const durableQueued = projectDurableQueuedForBot(botId, store, activeLive, model)
      const { referencedAttachments, referencedPins } = resolvePageReferences(
        botId,
        store,
        baseTranscript.items,
        durableQueued,
      )
      return {
        items: baseTranscript.items,
        page,
        busy: baseTranscript.busy,
        ...(baseTranscript.activityStartedAt !== undefined
          ? { activityStartedAt: baseTranscript.activityStartedAt }
          : {}),
        ...(durableQueued.length > 0 ? { queued: durableQueued } : {}),
        referencedAttachments,
        referencedPins,
      }
    },

    async getMessagesAround(
      botId: string,
      messageId: number,
      aroundOptions?: BotTranscriptAroundOptions,
    ): Promise<BotTranscriptPageResult | null> {
      const store = ensureDb()
      const record = store.getBot(botId)
      if (!record) throw new Error('That bot no longer exists.')
      if (!Number.isInteger(messageId) || messageId <= 0) {
        throw new Error('Invalid message ID.')
      }
      const limit = clampTranscriptPageLimit(aroundOptions?.limit)
      const around = store.hydrateTranscriptAround(botId, messageId, { limit })
      if (!around) return null

      let items = compactTranscriptItemsForPayload(around.transcript.items, around.rowIds)

      if (!around.page.hasNewer) {
        const { models, defaultModel } = await currentModels()
        botEventCoalescer.flush(botId)
        const live = resolvedLive.get(botId)
        const activeLive = live && !live.disposed ? live : null
        const model = resolveModelForRecord(record, models, defaultModel)
        const durableQueued = projectDurableQueuedForBot(botId, store, activeLive, model)

        const page = { ...around.page }
        if (activeLive) {
          activeLive.lastAccessedAt = now()
          const tailItems: AgentTranscriptItem[] = []
          const newestRowId = page.newestMessageId ?? 0
          for (let i = 0; i < activeLive.transcript.items.length; i++) {
            const candidate = activeLive.transcript.items[i]
            const rowId = getItemRowId(activeLive, candidate)
            if (rowId === undefined) {
              // Include trailing unpersisted live items (streaming assistant reply / transient notices)
              // that appear after the newest persisted row.
              const hasLaterPersisted = (() => {
                for (let j = i + 1; j < activeLive.transcript.items.length; j++) {
                  const laterId = getItemRowId(activeLive, activeLive.transcript.items[j])
                  if (laterId !== undefined && laterId <= newestRowId) return true
                }
                return false
              })()
              if (!hasLaterPersisted) {
                tailItems.push(candidate)
              }
            } else if (rowId > newestRowId) {
              tailItems.push(candidate)
              page.newestMessageId = Math.max(page.newestMessageId ?? rowId, rowId)
              page.loadedCount++
            }
          }
          if (tailItems.length > 0) {
            const compactedTail = compactTranscriptItemsForPayload(tailItems, (item) =>
              getItemRowId(activeLive, item),
            )
            items = [...items, ...compactedTail]
          }
        }
        const { referencedAttachments, referencedPins } = resolvePageReferences(botId, store, items, durableQueued)
        return {
          items,
          page,
          busy: activeLive ? activeLive.transcript.busy : false,
          ...(activeLive?.transcript.activityStartedAt !== undefined
            ? { activityStartedAt: activeLive.transcript.activityStartedAt }
            : {}),
          ...(durableQueued.length > 0 ? { queued: durableQueued } : {}),
          referencedAttachments,
          referencedPins,
        }
      }

      const { referencedAttachments, referencedPins } = resolvePageReferences(botId, store, items)
      return {
        items,
        page: around.page,
        referencedAttachments,
        referencedPins,
      }
    },

    async getToolOutput(botId: string, messageId: number): Promise<BotToolOutputDetail | null> {
      const store = ensureDb()
      if (!store.getBot(botId)) throw new Error('That bot no longer exists.')
      if (!Number.isInteger(messageId) || messageId <= 0) {
        throw new Error('Invalid message ID.')
      }
      const found = store.getPersistedMessageItem(botId, messageId)
      if (!found || found.item.kind !== 'tool') return null
      const toolItem = found.item
      const hasRawArgs = toolItem.rawArgs !== undefined
      const inputTotalChars = hasRawArgs
        ? (toolItem.rawArgsTotalChars ?? toolItem.rawArgs!.length)
        : (toolItem.inputTotalChars ?? toolItem.input?.length)
      const outputTotalChars = toolItem.outputTotalChars ?? toolItem.output.length
      return {
        messageId: found.id,
        toolCallId: toolItem.id,
        ...(toolItem.rawToolName ? { rawToolName: toolItem.rawToolName } : {}),
        ...(toolItem.input !== undefined ? { input: toolItem.input } : {}),
        ...(hasRawArgs ? { rawArgs: toolItem.rawArgs } : {}),
        hasRawArgs,
        ...(inputTotalChars !== undefined ? { inputTotalChars } : {}),
        inputStorageTruncated: Boolean(toolItem.rawArgsTruncated),
        output: toolItem.output,
        outputTotalChars,
        outputStorageTruncated: Boolean(toolItem.outputStorageTruncated),
      }
    },

    async prompt(botId: string, text: string, promptOptions?: BotPromptOptions) {
      const origin = parseMessageOrigin(promptOptions?.origin)
      if (origin?.kind === 'system') {
        if (!ensureDb().getBot(botId)) throw new Error('That bot no longer exists.')
        const check = communicationGuard.checkAndRecordSystemInbound({
          targetBotId: botId,
          estimatedTokens: estimatePromptTokens(text),
        })
        if (!check.allowed) {
          throw new Error(check.reason)
        }
        await enqueueOrDispatchPrompt(botId, {
          text,
          promptOptions,
          origin,
          chain: check.nextChain,
          allowQueueWhenBusy: true,
        })
        return
      }
      await enqueueOrDispatchPrompt(botId, {
        text,
        promptOptions,
      })
    },

    async steerQueued(botId: string, queueId: string) {
      if (isBotDisabled(botId)) return
      const live = resolvedLive.get(botId)
      if (!live || live.disposed || live.compacting || !live.handle.isStreaming) return
      if (isCliSessionHandle(live.handle)) {
        throw new Error(
          'Mid-turn steering is not supported for CLI-backed bots; inbound messages remain queued for the next turn.',
        )
      }
      const core = inboxQueues.getCore()
      if (!core) {
        throw new Error('opengit database is unavailable (degraded mode, writes disabled).')
      }
      const existing = core.getMessage<BotInboxItem>(queueId)
      if (
        !existing ||
        existing.queue !== BOT_INBOX_QUEUE_NAME ||
        existing.partitionKey !== botInboxPartitionKey(botId) ||
        existing.state !== 'queued' ||
        !isBotInboxItem(existing.payload)
      ) {
        return
      }
      const originalAvailableAt = existing.availableAt
      const claimed = inboxQueues.claimById<BotInboxItem>(BOT_INBOX_QUEUE_NAME, queueId, {
        leaseMs: BOT_INBOX_LEASE_MS,
        workerId: 'bot-steer',
      })
      if (!claimed || !claimed.claimedBy || !isBotInboxItem(claimed.payload)) return

      const claimedBy = claimed.claimedBy
      let reservedMessageId: number | undefined
      const payload = normalizeBotInboxItem(claimed.payload) ?? claimed.payload

      const steerStore = tryEnsureDb()
      if (steerStore) {
        const steerRoutineCheck = checkRoutineInboxItemForDispatch(payload, steerStore)
        if (steerRoutineCheck.skip) {
          if (steerRoutineCheck.finalizeRunId) {
            finalizeSkippedRoutineRun(steerRoutineCheck.finalizeRunId, steerRoutineCheck.reason)
          }
          try {
            inboxQueues.ack(claimed.id, { claimedBy })
          } catch {
            // Ignore during shutdown.
          }
          cleanupUnlinkedAttachments(botId, newlyCreatedAttachmentIdsOfItem(payload), claimed.id)
          emitQueuedEventForBot(botId, { type: 'queued_removed', id: claimed.id })
          broadcastList()
          return
        }
      }

      if (payload.origin?.kind === 'bot') {
        const store = ensureDb()
        const lastItem = live.transcript.items[live.transcript.items.length - 1]
        if (lastItem?.kind === 'assistant' && lastItem.streaming && live.pendingAssistantReservedId === null) {
          live.pendingAssistantReservedId = store.reserveMessageId()
        }
        reservedMessageId = store.reserveMessageId()
      }

      let prepared: PreparedDispatchPrompt
      try {
        prepared = await prepareInboxItemForDispatch(
          live,
          claimed.id,
          {
            ...payload,
            steering: true,
            blockedReason: null,
          },
          reservedMessageId !== undefined ? { messageId: String(reservedMessageId) } : undefined,
        )
      } catch (error) {
        try {
          inboxQueues.releaseClaim<BotInboxItem>(claimed.id, {
            claimedBy,
            decrementAttempt: true,
            availableAt: originalAvailableAt,
            payload: { ...payload, steering: false },
          })
        } catch {
          // Ignore rollback error.
        }
        throw error
      }

      if (closed || live.disposed || live.compacting || !live.handle.isStreaming || isBotDisabled(botId)) {
        try {
          inboxQueues.releaseClaim<BotInboxItem>(claimed.id, {
            claimedBy,
            decrementAttempt: true,
            availableAt: originalAvailableAt,
            payload: { ...claimed.payload, steering: false },
          })
        } catch {
          // Ignore rollback error.
        }
        return
      }

      const heartbeat = createLeaseHeartbeat({
        leaseMs: BOT_INBOX_LEASE_MS,
        extend: () => {
          const activeCore = inboxQueues.getCore()
          if (!activeCore || closed || live.disposed) return false
          return activeCore.extendLease(claimed.id, BOT_INBOX_LEASE_MS, { claimedBy })
        },
        onError: (err) => {
          log.warn('bot.inbox steer lease heartbeat failed', { botId, inboxId: claimed.id, error: err })
        },
      })

      const steerEntry: ActiveSteerEntry = {
        ...prepared,
        claimedBy,
        originalAvailableAt,
        heartbeat,
        ...(reservedMessageId !== undefined ? { reservedMessageId } : {}),
      }
      live.pendingSteers.push(steerEntry)
      emit(live, { type: 'queued_steering', id: claimed.id })
      try {
        await live.handle.steer(prepared.modelMessage, prepared.images)
      } catch (error) {
        const pendingIdx = live.pendingSteers.indexOf(steerEntry)
        if (pendingIdx >= 0) {
          live.pendingSteers.splice(pendingIdx, 1)
          stopSteerHeartbeat(steerEntry)
          const released = inboxQueues.releaseClaim<BotInboxItem>(claimed.id, {
            claimedBy,
            decrementAttempt: true,
            availableAt: originalAvailableAt,
            payload: { ...claimed.payload, steering: false },
          })
          emit(live, { type: 'queued_removed', id: claimed.id })
          if (released) {
            const projected = projectInboxMessageToQueued(botId, released, tryEnsureDb())
            emit(live, queuedEventFromProjected(projected))
          }
        }
        throw error
      }

      // Race guard: if the run settled while `steer()` was awaiting, `steer_delivered` may never fire.
      if (!live.handle.isStreaming && live.pendingSteers.includes(steerEntry) && !live.disposed && !closed) {
        const pendingIdx = live.pendingSteers.indexOf(steerEntry)
        if (pendingIdx >= 0) live.pendingSteers.splice(pendingIdx, 1)
        stopSteerHeartbeat(steerEntry)
        live.handle.clearQueue?.()
        if (live.compacting || isBotDisabled(botId)) {
          const released = inboxQueues.releaseClaim<BotInboxItem>(claimed.id, {
            claimedBy,
            decrementAttempt: true,
            availableAt: frontAvailableAtForBot(botId),
            payload: { ...claimed.payload, steering: false },
          })
          emit(live, { type: 'queued_removed', id: claimed.id })
          if (released) {
            const projected = projectInboxMessageToQueued(botId, released, tryEnsureDb())
            emit(live, queuedEventFromProjected(projected))
          }
          return
        }
        const record = ensureDb().getBot(botId)
        if (record && !record.disabled) {
          if (steerEntry.item.waitTaskId) {
            const waitTask = tryEnsureDb()?.getWaitTask(steerEntry.item.waitTaskId)
            if (waitTask && isTerminalBotTaskStatus(waitTask.status)) {
              try {
                inboxQueues.ack(claimed.id, { claimedBy })
              } catch {
                // Ignore during shutdown.
              }
              cleanupUnlinkedAttachments(
                botId,
                steerEntry.newlyCreatedAttachmentIds ?? steerEntry.attachmentIds,
                claimed.id,
              )
              broadcastList()
              return
            }
          }
          dispatchBotPrompt(live, record.name, steerEntry)
          try {
            inboxQueues.ack(claimed.id, { claimedBy })
          } catch {
            // Ignore during shutdown.
          }
          broadcastList()
        } else {
          try {
            inboxQueues.ack(claimed.id, { claimedBy })
          } catch {
            // Ignore.
          }
          cleanupUnlinkedAttachments(
            botId,
            steerEntry.newlyCreatedAttachmentIds ?? steerEntry.attachmentIds,
            claimed.id,
          )
        }
      }
    },

    async removeQueued(botId: string, queueId: string) {
      const core = inboxQueues.getCore()
      if (!core) {
        throw new Error('opengit database is unavailable (degraded mode, writes disabled).')
      }
      const existing = core.getMessage<BotInboxItem>(queueId)
      if (
        !existing ||
        existing.queue !== BOT_INBOX_QUEUE_NAME ||
        existing.partitionKey !== botInboxPartitionKey(botId) ||
        existing.state !== 'queued'
      ) {
        return
      }
      const cancelled = inboxQueues.cancel(BOT_INBOX_QUEUE_NAME, queueId)
      if (!cancelled) return

      emitQueuedEventForBot(botId, { type: 'queued_removed', id: queueId })
      if (isBotInboxItem(existing.payload)) {
        cleanupUnlinkedAttachments(botId, newlyCreatedAttachmentIdsOfItem(existing.payload))
        if (existing.payload.kind === 'routine' && existing.payload.routine?.runId) {
          options.getRoutineService?.()?.onRoutineTurnSettled(existing.payload.routine.runId, {
            aborted: true,
            manualAbort: true,
            turnError: null,
          })
        }
        if (existing.payload.waitTaskId) {
          const failed = tryEnsureDb()?.failWaitTask(existing.payload.waitTaskId, {
            reason: 'Queued prompt was removed before running.',
            outcome: 'inbox_removed',
            finishedAt: now(),
          })
          if (failed?.transitioned && failed.record) {
            notifyWaitTasksChanged(failed.record.ownerBotId, 'wait_inbox_removed')
          }
        }
      }

      if (getDurableQueuedCount(botId) === 0) {
        blockedBots.delete(botId)
        const live = resolvedLive.get(botId)
        const store = tryEnsureDb()
        const record = store?.getBot(botId)
        if (live && !live.disposed) {
          if (record) armIdleTimer(botId, record, live)
          armIdleDisposeTimer(botId, live)
        }
      }
      broadcastList()
    },

    async abort(botId: string) {
      clearAllIdleTimers(botId)
      botEventCoalescer.flush(botId)
      const live = resolvedLive.get(botId)
      if (!live || live.disposed) {
        if (getDurableQueuedCount(botId) > 0) {
          clearQueuedPrompts(botId, { manualAbort: true })
        }
        return
      }
      live.runToken++
      live.manualAbortPending = true
      const hadQueued = live.pendingSteers.length > 0 || getDurableQueuedCount(botId) > 0
      clearQueuedPrompts(botId, { manualAbort: true, session: live })
      denyPendingForBot(botId)
      if (
        live.handle.isStreaming ||
        live.compacting ||
        live.handle.isCompacting ||
        (isCliSessionHandle(live.handle) && live.handle.manualControlActive)
      ) {
        await abortHandle(live.handle)
      } else if (live.transcript.busy || hadQueued) {
        const activeOrigin = live.activeOrigin
        const activeLineage = live.activeLineage
        const abortedWaitTaskIds = [...live.activeWaitTaskIds]
        clearActiveTurn(live)
        if (botsSettings.recordAiMetrics && activeLineage) {
          try {
            const finAt = now()
            tryEnsureDb()?.metrics.finishTurn({
              turnId: activeLineage.turnId,
              finishedAt: finAt,
              status: 'aborted',
              errorCategory: 'aborted',
              errorMessage: null,
            })
            emitAppEvent('bots:metrics', {
              botId,
              traceId: activeLineage.traceId,
              turnId: activeLineage.turnId,
              at: finAt,
            })
          } catch {
            // Best-effort metric persistence.
          }
        }
        emit(live, { type: 'settled', aborted: true }, { settledOrigin: activeOrigin })
        reconcileSettledWaitTasks({
          waitTaskIds: abortedWaitTaskIds,
          aborted: true,
          manualAbort: true,
          turnError: null,
          finishedAt: now(),
        })
        if (activeOrigin?.kind === 'system' && activeOrigin.source === 'routine' && activeOrigin.runId) {
          options.getRoutineService?.()?.onRoutineTurnSettled(activeOrigin.runId, {
            aborted: true,
            manualAbort: true,
            turnError: null,
          })
        }
      }
    },

    async compact(botId: string, customInstructions?: string) {
      const store = ensureDb()
      const record = store.getBot(botId)
      if (!record) throw new Error('That bot no longer exists.')
      if (record.disabled) {
        throw new Error(`Bot "${record.name}" is disabled. Enable it before compacting its conversation.`)
      }

      const existingLive = resolvedLive.get(botId)
      if (
        getDurableQueuedCount(botId) > 0 ||
        (existingLive &&
          !existingLive.disposed &&
          (isSessionBusyForManualCompact(existingLive) || existingLive.pendingSteers.length > 0))
      ) {
        throw new Error('Wait for the bot to finish its current task before compacting.')
      }

      const homeDir = botHomeDir(botId)
      const layout = await ensureBotHomeLayout(record)
      if (record.backend === 'cli-agent') {
        const stats = store.getCliCompactionContextStats(botId)
        if (!stats.hasHistory) {
          throw new Error('Nothing to compact yet. Send a message first.')
        }
      } else {
        const hasSessionOnDisk = existsSync(layout.sessionFile)
        if ((!existingLive || existingLive.disposed) && !hasSessionOnDisk) {
          throw new Error('Nothing to compact yet. Send a message first.')
        }
      }

      clearAllIdleTimers(botId)
      const live = await ensureLiveSession(botId)
      if (
        isSessionBusyForManualCompact(live) ||
        live.pendingSteers.length > 0 ||
        getDurableQueuedCount(botId) > 0
      ) {
        throw new Error('Wait for the bot to finish its current task before compacting.')
      }
      if (!live.handle.compact) {
        throw new Error('Compaction is not supported by the active AI backend.')
      }
      if (!live.handle.model) {
        throw new Error(
          record.backend === 'cli-agent'
            ? `${cliBotHarnessDisplayName(record.cliHarnessId)} is not installed or unavailable.`
            : 'No AI model is configured. Add a provider and model in Preferences › AI.',
        )
      }

      const isCliBot = record.backend === 'cli-agent' || isCliSessionHandle(live.handle)
      const startToken = live.runToken
      live.compacting = true
      live.idleSinceAt = null
      live.lastAccessedAt = now()
      live.hasPendingCompactionStart = false
      live.compactionTerminalEmitted = false
      live.compactionTerminalOutcome = 'none'
      broadcastList()
      try {
        const result = isCliBot ? await live.handle.compact() : await live.handle.compact(customInstructions)
        if (!isCliBot) {
          syncPiSessionFile(botId, homeDir, live.handle)
        }
        if (
          !closed &&
          !live.disposed &&
          live.runToken === startToken &&
          !compactionOutcomeFailedOrCancelled(live)
        ) {
          recordIdleCompactionAnchor(live, now())
          clearLoadedSkillsAfterCompaction(live)
        }
        return result
      } catch (error: unknown) {
        if (!closed && !live.disposed && !live.compactionTerminalEmitted) {
          if (live.runToken !== startToken || isCompactionAbortError(error)) {
            if (live.hasPendingCompactionStart) {
              emit(live, { type: 'notice', tone: 'info', text: 'Compaction cancelled.' })
            }
          } else {
            emit(live, { type: 'notice', tone: 'error', text: formatCompactionFailureNotice(error) })
          }
        }
        throw error
      } finally {
        if (!closed && !live.disposed && live.hasPendingCompactionStart && !live.compactionTerminalEmitted) {
          emit(live, {
            type: 'notice',
            tone: 'info',
            text: live.runToken !== startToken ? 'Compaction cancelled.' : COMPACTION_INTERRUPTED_NOTICE_TEXT,
          })
        }
        live.hasPendingCompactionStart = false
        live.compacting = false
        trimLiveTranscriptWindow(live)
        applyPendingShellTool(live)
        if (!closed) broadcastList()
        if (!drainQueuedPrompt(live, startToken)) {
          const disposedForAdminReload = applyPendingAdminToolsReload(live)
          if (!disposedForAdminReload) {
            applyPendingMcpReload(live)
            applyPendingModelAndReasoningSync(live)
          }
          if (!closed && !deletingBots.has(botId) && getDurableQueuedCount(botId) > 0) {
            inboxQueues.notify(BOT_INBOX_QUEUE_NAME)
          } else if (!disposedForAdminReload && !closed && !live.disposed) {
            live.idleSinceAt = now()
            const current = tryEnsureDb()?.getBot(botId)
            if (current) armIdleTimer(botId, current, live)
            armIdleDisposeTimer(botId, live)
            evictLruIdleLiveSessions()
          }
        }
      }
    },

    async attachCliTerminal(botId: string, attachOpts?: { cols?: number; rows?: number; attachmentId?: string }) {
      const store = ensureDb()
      const record = store.getBot(botId)
      if (!record) throw new Error('That bot no longer exists.')
      if (record.disabled) {
        throw new Error(`Bot "${record.name}" is disabled. Enable it before opening its CLI terminal.`)
      }
      if (record.backend !== 'cli-agent') {
        throw new Error('Interactive CLI terminal is only available for CLI-backed bots.')
      }
      const attachmentId = attachOpts?.attachmentId?.trim() || `bots-attach-${++nextCliAttachSeq}`
      clearIdleDisposeTimer(botId)
      let live: LiveBotSession | null = null
      try {
        live = await ensureLiveSession(botId)
        if (!isCliSessionHandle(live.handle)) {
          throw new Error('Interactive CLI terminal is only available for CLI-backed bots.')
        }
        if (cancelledCliAttachments.get(botId)?.delete(attachmentId)) {
          if (cancelledCliAttachments.get(botId)?.size === 0) cancelledCliAttachments.delete(botId)
          if (!live.handle.terminalAttached && !isSessionBusyOrManual(live)) {
            armIdleDisposeTimer(botId, live)
          }
          broadcastList()
          return {
            botId,
            attachmentId,
            attached: false,
            live: live.handle.isLiveProcess,
            status: live.handle.cliSessionStatus,
            manualControlActive: live.handle.manualControlActive,
            logFilePath: live.handle.logFilePath,
            conversationId: live.handle.conversationId,
            pid: live.handle.pid,
            scrollback: '',
            scrollbackSeq: 0,
            cols: attachOpts?.cols ?? 120,
            rows: attachOpts?.rows ?? 36,
          }
        }
        const snapshot = await live.handle.attachTerminal({ ...attachOpts, attachmentId })
        if (cancelledCliAttachments.get(botId)?.delete(attachmentId)) {
          if (cancelledCliAttachments.get(botId)?.size === 0) cancelledCliAttachments.delete(botId)
          live.handle.detachTerminal(attachmentId)
          if (!live.handle.terminalAttached && !isSessionBusyOrManual(live)) {
            const current = tryEnsureDb()?.getBot(botId)
            if (current) armIdleTimer(botId, current, live)
            armIdleDisposeTimer(botId, live)
          }
          broadcastList()
          return { ...snapshot, attached: false }
        }
        broadcastList()
        return snapshot
      } catch (err) {
        cancelledCliAttachments.get(botId)?.delete(attachmentId)
        if (cancelledCliAttachments.get(botId)?.size === 0) cancelledCliAttachments.delete(botId)
        const currentLive = live ?? resolvedLive.get(botId) ?? null
        if (
          currentLive &&
          !currentLive.disposed &&
          isCliSessionHandle(currentLive.handle) &&
          !currentLive.handle.terminalAttached &&
          !isSessionBusyOrManual(currentLive)
        ) {
          armIdleDisposeTimer(botId, currentLive)
        }
        broadcastList()
        throw err
      }
    },

    async detachCliTerminal(botId: string, attachmentId?: string) {
      const id = attachmentId?.trim() || undefined
      const live = resolvedLive.get(botId)
      if (!live || live.disposed || !isCliSessionHandle(live.handle)) {
        if (id) {
          let set = cancelledCliAttachments.get(botId)
          if (!set) {
            set = new Set()
            cancelledCliAttachments.set(botId, set)
          }
          set.add(id)
          if (set.size > 128) {
            const oldest = set.values().next().value
            if (oldest) set.delete(oldest)
          }
        }
        return
      }
      live.handle.detachTerminal(id)
      const record = tryEnsureDb()?.getBot(botId)
      if (record && !live.handle.terminalAttached && !isSessionBusyOrManual(live)) {
        armIdleTimer(botId, record, live)
        armIdleDisposeTimer(botId, live)
      }
      broadcastList()
    },

    async writeCliTerminal(botId: string, data: string) {
      if (typeof data !== 'string' || !data) return
      const live = resolvedLive.get(botId)
      if (!live || live.disposed || !isCliSessionHandle(live.handle)) {
        throw new Error('CLI bot terminal session is not active.')
      }
      clearAllIdleTimers(botId)
      live.handle.writeTerminal(data)
    },

    async resizeCliTerminal(botId: string, cols: number, rows: number) {
      const live = resolvedLive.get(botId)
      if (!live || live.disposed || !isCliSessionHandle(live.handle)) return
      live.handle.resizeTerminal(cols, rows)
    },

    async newConversation(botId: string): Promise<BotNewConversationResult> {
      const store = ensureDb()
      if (deletingBots.has(botId)) throw new Error('That bot no longer exists.')
      if (clearingBots.has(botId)) {
        throw new Error('A new conversation is already starting for this bot.')
      }
      const record = store.getBot(botId)
      if (!record) throw new Error('That bot no longer exists.')

      const existingLive = resolvedLive.get(botId)
      const pendingLiveStart = liveSessions.get(botId)
      if (
        dispatchingBots.has(botId) ||
        (!existingLive && Boolean(pendingLiveStart)) ||
        (existingLive &&
          !existingLive.disposed &&
          (isSessionBusyOrManual(existingLive) ||
            existingLive.pendingSteers.length > 0 ||
            hasPendingApproval(existingLive.transcript) ||
            hasPendingApprovalEntryForBot(botId)))
      ) {
        throw new Error('Wait for the bot to become idle or stop it before starting a new conversation.')
      }

      clearingBots.add(botId)
      const clearedAt = now()
      try {
        clearAllIdleTimers(botId)
        compactionAttemptedAnchorByBot.delete(botId)
        botEventCoalescer.clear(botId)

        // Transactional DB clear first so a DB failure leaves live sessions, inbox, and disk files untouched.
        const dbResult = store.clearBotConversation(botId, { clearedAt })
        if (!dbResult) {
          throw new Error('That bot no longer exists.')
        }
        pendingCacheMarkersByBot.set(botId, { isNewSession: true })

        // Dispose or reset the live model session (Pi or CLI) after DB commit succeeds.
        let previousCliSessionId = dbResult.previousCliSessionId
        const liveNow = resolvedLive.get(botId)
        const keepAttachedCliLive = Boolean(
          record.backend === 'cli-agent' &&
            liveNow &&
            !liveNow.disposed &&
            isCliSessionHandle(liveNow.handle) &&
            liveNow.handle.terminalAttached,
        )

        if (keepAttachedCliLive && liveNow && isCliSessionHandle(liveNow.handle)) {
          liveNow.runToken++
          liveNow.transcript = { items: [], busy: false }
          liveNow.rowIdByKey.clear()
          liveNow.rowIdByItem = new WeakMap()
          liveNow.lastActivityAt = null
          liveNow.idleCompactionAnchorAt = null
          liveNow.idleSinceAt = clearedAt
          liveNow.lastAccessedAt = clearedAt
          liveNow.activeOrigin = undefined
          liveNow.activeChain = undefined
          liveNow.activeLineage = undefined
          liveNow.pendingResponseObligation = null
          liveNow.activeTurnWokeOwner = false
          liveNow.pendingTeamResponseMeta = null
          liveNow.activeTurnPromptText = ''
          liveNow.activeTurnReplyText = ''
          liveNow.activeTurnError = null
          liveNow.pendingAssistantReservedId = null
          liveNow.pendingImageDescriptions.length = 0
          liveNow.stagedAttachments.length = 0
          liveNow.activeTurnStartRowId = null
          liveNow.activeTurnUserMessageId = null
          liveNow.pendingBuiltinAudit.clear()
          liveNow.pendingSkillNotices = []
          liveNow.activeTurnModelDelivered = false
          liveNow.lastChatExchangeId = null
          liveNow.pendingToolMetrics.clear()
          liveNow.pendingUnlinkedOutgoingByToolName.clear()
          liveNow.activeWaitTaskIds.clear()
          liveNow.taskCancelAbortPending = false
          liveNow.compacting = false
          liveNow.hasPendingCompactionStart = false
          liveNow.compactionTerminalEmitted = false
          liveNow.compactionTerminalOutcome = 'none'
          const resetRes = await liveNow.handle.resetConversation()
          previousCliSessionId = resetRes.previousConversationId ?? previousCliSessionId
          armIdleDisposeTimer(botId, liveNow)
        } else {
          const pendingPromise = liveSessions.get(botId)
          liveSessions.delete(botId)
          resolvedLive.delete(botId)
          if (liveNow && !liveNow.disposed) {
            liveNow.runToken++
            liveNow.pendingResponseObligation = null
            liveNow.pendingImageDescriptions.length = 0
            liveNow.stagedAttachments.length = 0
            liveNow.disposed = true
            liveNow.unsubscribe()
            await abortHandle(liveNow.handle)
            liveNow.handle.dispose()
            try {
              options.onBotSessionEnded?.(botId)
            } catch {
              // Best-effort cleanup when a bot session ends.
            }
          } else if (pendingPromise) {
            const started = await pendingPromise.catch(() => null)
            if (started && !started.disposed) {
              started.runToken++
              started.pendingResponseObligation = null
              started.pendingImageDescriptions.length = 0
              started.stagedAttachments.length = 0
              started.disposed = true
              started.unsubscribe()
              await abortHandle(started.handle)
              started.handle.dispose()
              try {
                options.onBotSessionEnded?.(botId)
              } catch {
                // Best-effort cleanup when a bot session ends.
              }
            }
          }
          cliSessionStatuses.delete(botId)
        }

        // Purge durable per-bot inbox partition and reconcile pending routine runs.
        blockedBots.delete(botId)
        let purgedMessages: QueueMessage<BotInboxItem>[] = []
        try {
          purgedMessages = inboxQueues.purgePartition<BotInboxItem>(
            BOT_INBOX_QUEUE_NAME,
            botInboxPartitionKey(botId),
          )
        } catch (error) {
          log.warn('failed to purge durable bot.inbox partition during conversation clear', { botId, error })
          purgedMessages = []
        }

        let purgedQueued = 0
        const removedAttachments: BotAttachmentRecord[] = [...dbResult.removedAttachments]
        const reconciledRoutineRunIds = new Set<string>()
        for (const msg of purgedMessages) {
          if (msg.state !== 'queued' && msg.state !== 'claimed') continue
          purgedQueued++
          if (!isBotInboxItem(msg.payload)) continue
          const item = msg.payload
          for (const attId of newlyCreatedAttachmentIdsOfItem(item)) {
            abortExtraction(attId)
            const existingAtt = store.getAttachment(botId, attId)
            if (
              existingAtt &&
              existingAtt.messageId === null &&
              (existingAtt.knowledgeId ?? null) === null &&
              store.countAttachmentMessageRefs(botId, attId) === 0
            ) {
              const deletedAtt = store.deleteAttachment(botId, attId)
              if (deletedAtt) {
                removedAttachments.push(deletedAtt)
              }
            }
          }
          if (item.kind === 'routine' && item.routine?.runId) {
            reconciledRoutineRunIds.add(item.routine.runId)
            const routineService = options.getRoutineService?.()
            if (routineService) {
              routineService.onRoutineTurnSettled(item.routine.runId, {
                aborted: true,
                manualAbort: true,
                turnError: null,
              })
            } else {
              store.updateRoutineRun(item.routine.runId, {
                status: 'cancelled',
                retryable: false,
                error: 'Cancelled: conversation cleared',
                finishedAt: clearedAt,
              })
            }
          }
        }

        // Reconcile any remaining stale 'running' routine runs for this idle bot so none remain stuck.
        for (const run of store.listRunningRoutineRuns()) {
          if (reconciledRoutineRunIds.has(run.id)) continue
          const routine = store.getRoutine(run.routineId)
          if (!routine || routine.botId !== botId) continue
          reconciledRoutineRunIds.add(run.id)
          const routineService = options.getRoutineService?.()
          if (routineService) {
            routineService.onRoutineTurnSettled(run.id, {
              aborted: true,
              manualAbort: true,
              turnError: null,
            })
          } else {
            store.updateRoutineRun(run.id, {
              status: 'cancelled',
              retryable: false,
              error: 'Cancelled: conversation cleared',
              finishedAt: clearedAt,
            })
          }
        }

        // Reconcile durable wait tasks on New conversation (#178, FR-18):
        // 1. Cancel active wait tasks owned by the reset bot using precision-scoped target cleanup
        //    (never silently aborting unrelated turns on other bots).
        const ownedActiveWaits = store.listWaitTasksForOwner(botId, { activeOnly: true })
        for (const wt of ownedActiveWaits) {
          const cancelled = store.cancelWaitTask(wt.id, {
            cancelledBy: 'user:new_conversation',
            finishedAt: clearedAt,
          })
          if (cancelled.transitioned) {
            await cancelWaitTarget({
              targetBotId: wt.targetBotId,
              waitTaskId: wt.id,
              targetInboxId: wt.targetInboxId,
              targetTurnId: wt.targetTurnId,
            }).catch(() => undefined)
          }
        }
        // 2. Fail active wait tasks owned by OTHER bots targeting this reset bot because its inbox/context cleared.
        const affectedWaitOwners = new Set<string>()
        for (const incomingWait of store.listActiveWaitTasksForTarget(botId)) {
          if (incomingWait.ownerBotId === botId) continue
          const failed = store.failWaitTask(incomingWait.id, {
            reason: 'Target bot started a new conversation.',
            outcome: 'target_reset',
            finishedAt: clearedAt,
          })
          if (failed.transitioned) {
            affectedWaitOwners.add(incomingWait.ownerBotId)
          }
        }
        if (ownedActiveWaits.length > 0 || dbResult.detachedWaitSourceMessageCount > 0) {
          notifyWaitTasksChanged(botId, 'conversation_cleared')
        }
        for (const ownerId of affectedWaitOwners) {
          notifyWaitTasksChanged(ownerId, 'target_reset')
        }

        // Post-DB filesystem cleanup (safe per-file best-effort; DB rows are already consistently cleared).
        mediaRegistry.clearBot(botId)
        for (const att of removedAttachments) {
          abortExtraction(att.id)
          await removeFileSafe(att.storedPath, { botId, kind: 'attachment' })
          await removeFileSafe(att.thumbnailPath, { botId, kind: 'attachment-thumbnail' })
        }

        const homeDir = botHomeDir(botId)
        if (record.backend === 'cli-agent') {
          if (!keepAttachedCliLive) {
            await removeFileSafe(path.join(homeDir, '.agents', 'cli-sync-state.json'), {
              botId,
              kind: 'cli-sync-state',
            })
          }
        } else {
          const canonicalHistory = botChatHistoryPath(botId)
          await removeFileSafe(canonicalHistory, { botId, kind: 'pi-session' })
          if (dbResult.previousPiSessionFile && dbResult.previousPiSessionFile !== BOT_CHAT_HISTORY_FILENAME) {
            const legacyPath = resolveInside(homeDir, dbResult.previousPiSessionFile)
            if (legacyPath && legacyPath !== canonicalHistory) {
              await removeFileSafe(legacyPath, { botId, kind: 'pi-session-legacy' })
            }
          }
        }

        recordActivity({
          scope: 'bot',
          botId,
          repoPath: null,
          at: clearedAt,
          label: 'User: New conversation',
          detail: `Cleared conversation for ${record.name} (${dbResult.deletedMessages} messages, ${dbResult.deletedPins} pins, ${removedAttachments.length} attachments, ${purgedQueued} queued)`,
          durationMs: Math.max(0, now() - clearedAt),
          ok: true,
          error: '',
        })

        // Broadcast cleared state to all Desktop and Remote Web clients (no persisted notice row).
        broadcastAttachments(botId)
        broadcastPins(botId)
        if (dbResult.knowledgeSourceIdsCleared > 0) {
          broadcastKnowledge(botId)
        }
        emitAppEvent('bots:conversation-cleared', {
          botId,
          clearedAt,
          deletedMessages: dbResult.deletedMessages,
          deletedPins: dbResult.deletedPins,
          deletedAttachments: removedAttachments.length,
          purgedQueued,
        })
        broadcastList()

        return {
          botId,
          clearedAt,
          deletedMessages: dbResult.deletedMessages,
          deletedPins: dbResult.deletedPins,
          deletedAttachments: removedAttachments.length,
          purgedQueued,
          previousPiSessionFile: dbResult.previousPiSessionFile,
          previousCliSessionId,
        }
      } finally {
        clearingBots.delete(botId)
        if (!closed && getDurableQueuedCount(botId) > 0) {
          inboxQueues.notify(BOT_INBOX_QUEUE_NAME)
        }
      }
    },

    async setModel(botId: string, model: AiModelRef | null) {
      const store = ensureDb()
      const current = store.getBot(botId)
      if (!current) throw new Error('That bot no longer exists.')
      if (current.backend === 'cli-agent') {
        throw new Error('Pi model switching is not supported for CLI-backed bots. Update cliModel instead.')
      }

      const normalized = normalizeModelRef(model)
      if (normalized) {
        const models = await options.backend.listChatModels()
        if (!models.some((m) => m.provider === normalized.provider && m.id === normalized.id)) {
          throw new Error(`The model ${normalized.provider}/${normalized.id} is not available.`)
        }
      }

      await withAgentsMdLock(botId, async () => {
        if (closed || !db) throw new Error('Bots service has shut down.')
        if (deletingBots.has(botId)) throw new Error('That bot no longer exists.')
        const fresh = store.getBot(botId)
        if (!fresh) throw new Error('That bot no longer exists.')

        const agentsMd = renderAgentsMdForRecord(fresh, store, { model: normalized })
        await writeCanonicalAgentsMd(fresh.id, agentsMd)
        if (closed || !db) throw new Error('Bots service has shut down.')
        store.updateBot(botId, { model: normalized, updatedAt: now() })
      })

      const live = resolvedLive.get(botId)
      if (live && !live.disposed) {
        live.handle.setContextFiles?.([botAgentsMdPath(botId)])
        if (!live.transcript.busy && !live.compacting) {
          if (normalized) await live.handle.setModel(normalized.provider, normalized.id)
          else await live.handle.syncModel(aiSettings?.defaultModel ?? null)
        }
      }
      await unblockAndDrainInbox([botId])
      broadcastList()
      return buildBotDetail(botId)
    },

    async setReasoningEffort(botId: string, effort: AiReasoningEffort | null) {
      const store = ensureDb()
      const current = store.getBot(botId)
      if (!current) throw new Error('That bot no longer exists.')
      if (current.backend === 'cli-agent') {
        throw new Error('Pi reasoning effort switching is not supported for CLI-backed bots. Update cliReasoningEffort instead.')
      }

      const normalized = effort === null ? null : (validReasoningEffort(effort) ?? null)
      const live = resolvedLive.get(botId)
      if (live && !live.disposed) {
        live.handle.setReasoningEffort?.(normalized ?? defaultReasoningEffort())
      }

      store.updateBot(botId, { reasoningEffort: normalized, updatedAt: now() })
      broadcastList()
      return buildBotDetail(botId)
    },

    async answer(requestId: string, answer: AgentApproval) {
      const pending = approvals.get(requestId)
      if (!pending) return
      pending.resolve(answer)
    },

    async markRead(botId: string) {
      const store = ensureDb()
      if (store.clearUnread(botId)) broadcastList()
    },

    async listAttachments(botId: string) {
      const store = ensureDb()
      if (!store.getBot(botId)) throw new Error('That bot no longer exists.')
      const attachments = store.listAttachments(botId).map(toAttachmentSummary)
      const totalSizeBytes = attachments.reduce((sum, item) => sum + item.sizeBytes, 0)
      return { attachments, totalSizeBytes }
    },

    async getAttachment(botId: string, attachmentId: string) {
      const store = ensureDb()
      if (!store.getBot(botId)) throw new Error('That bot no longer exists.')
      return store.getAttachment(botId, attachmentId)
    },

    async deleteAttachment(botId: string, attachmentId: string) {
      const store = ensureDb()
      const botRecord = store.getBot(botId)
      if (!botRecord) throw new Error('That bot no longer exists.')
      const startedAt = now()
      abortExtraction(attachmentId)
      const deleted = await hardDeleteBotAttachment(store, botId, attachmentId)
      if (!deleted) return false
      recordActivity({
        scope: 'bot',
        botId,
        repoPath: null,
        at: startedAt,
        label: 'User: Delete bot attachment',
        detail: `Deleted ${deleted.originalName} (${deleted.id}, ${formatAttachmentBytes(deleted.sizeBytes)}) for ${botRecord.name}`,
        durationMs: Math.max(0, now() - startedAt),
        ok: true,
        error: '',
      })
      broadcastAttachments(botId)
      return true
    },

    async getAttachmentThumbnail(botId: string, attachmentId: string) {
      const store = ensureDb()
      if (!store.getBot(botId)) throw new Error('That bot no longer exists.')
      const existing = store.getAttachment(botId, attachmentId)
      if (!existing) return null
      let record = existing
      if ((!record.thumbnailPath || !existsSync(record.thumbnailPath)) && record.kind === 'image') {
        const ensured = await ensureImageThumbnail({
          store,
          botId,
          homeDir: botHomeDir(botId),
          attachmentId,
          generator: options.thumbnailGenerator,
        })
        if (ensured) {
          record = ensured
        }
      }
      if (record.thumbnailPath && existsSync(record.thumbnailPath)) {
        return readThumbnailAsDataUrl(record.thumbnailPath)
      }
      return null
    },

    async saveAttachmentThumbnail(
      botId: string,
      attachmentId: string,
      input: SaveBotAttachmentThumbnailInput,
    ) {
      const store = ensureDb()
      if (!store.getBot(botId)) throw new Error('That bot no longer exists.')
      const updated = await saveBotAttachmentThumbnail({
        store,
        botId,
        homeDir: botHomeDir(botId),
        attachmentId,
        input,
      })
      if (!updated) return null
      broadcastAttachments(botId)
      return toAttachmentSummary(updated)
    },

    async getAttachmentMediaUrl(botId: string, ref: { attachmentId?: string; path?: string }) {
      const store = ensureDb()
      if (!store.getBot(botId)) throw new Error('That bot no longer exists.')
      const attachmentId = typeof ref?.attachmentId === 'string' ? ref.attachmentId.trim() : ''
      if (attachmentId) {
        const record = store.getAttachment(botId, attachmentId)
        if (!record) return null
        return botAttachmentMediaUrl(botId, record.id)
      }
      const rawPath = typeof ref?.path === 'string' ? ref.path.trim() : ''
      if (!rawPath) return null
      const resolved = path.resolve(rawPath)
      // Security: only mint an opaque path token if this exact path is attached to a message in this bot's transcript.
      const live = resolvedLive.get(botId)
      let matchedMime: string | undefined
      let found = false
      if (live && !live.disposed) {
        for (const item of live.transcript.items) {
          if (
            (item.kind === 'user' || item.kind === 'assistant' || item.kind === 'outgoing_bot_message') &&
            item.attachments?.length
          ) {
            for (const att of item.attachments) {
              if (!att.attachmentId && att.path && path.resolve(att.path) === resolved) {
                found = true
                matchedMime = att.mimeType
                break
              }
            }
          }
          if (found) break
        }
      }
      if (!found) {
        const dbMime = store.findPathOnlyAttachmentMime(botId, resolved)
        if (dbMime !== null) {
          found = true
          matchedMime = dbMime || undefined
        }
      }
      if (!found) return null
      return mediaRegistry.registerPath(botId, resolved, matchedMime || inferMimeTypeFromName(resolved))
    },

    async listKnowledge(botId: string, options?: BotKnowledgeListOptions) {
      const store = ensureDb()
      if (!store.getBot(botId)) throw new Error('That bot no longer exists.')
      return store.listKnowledge(botId, {
        ...(options?.kind ? { kind: options.kind } : {}),
        ...(options?.query?.trim() ? { query: options.query } : {}),
        ...(options?.tags?.length ? { tags: options.tags } : {}),
      })
    },

    async saveMemory(botId: string, input: SaveBotMemoryInput): Promise<SaveBotMemoryResult> {
      const store = ensureDb()
      const botRecord = store.getBot(botId)
      if (!botRecord) throw new Error('That bot no longer exists.')
      const startedAt = now()
      const isEdit = input.id !== undefined
      const result = store.saveMemory(botId, {
        id: input.id,
        name: input.name,
        description: input.description,
        content: input.content,
        tags: input.tags,
        sourceMessageId: input.sourceMessageId,
        now: startedAt,
        rejectDuplicateName: !isEdit,
      })
      const detailParts = [
        `${isEdit ? 'Updated' : 'Added'} memory "${result.item.name}" (#${result.item.id}) for ${botRecord.name}`,
      ]
      if (result.renamedFrom) {
        detailParts.push(`renamed from "${result.renamedFrom}"`)
      }
      if (result.rewrittenDocumentIds.length > 0) {
        detailParts.push(`rewrote wikilinks in ${result.rewrittenDocumentIds.length} doc(s)`)
      }
      recordActivity({
        scope: 'bot',
        botId,
        repoPath: null,
        at: startedAt,
        label: isEdit ? 'User: Edit bot memory' : 'User: Add bot memory',
        detail: detailParts.join('; '),
        durationMs: Math.max(0, now() - startedAt),
        ok: true,
        error: '',
      })
      broadcastKnowledge(botId)
      // Never rewrite AGENTS.md for memory mutations.
      return result
    },

    async listMemoryTags(botId: string): Promise<BotMemoryTagItem[]> {
      const store = ensureDb()
      if (!store.getBot(botId)) throw new Error('That bot no longer exists.')
      return store.listMemoryTags(botId)
    },

    async createMemoryTag(botId: string, name: string): Promise<{ tag: BotMemoryTagItem; created: boolean }> {
      const store = ensureDb()
      const botRecord = store.getBot(botId)
      if (!botRecord) throw new Error('That bot no longer exists.')
      const startedAt = now()
      const res = store.createMemoryTag(botId, name, startedAt)
      if (res.created) {
        recordActivity({
          scope: 'bot',
          botId,
          repoPath: null,
          at: startedAt,
          label: 'User: Create bot memory tag',
          detail: `Created tag #${res.tag.name} (#${res.tag.id}) for ${botRecord.name}`,
          durationMs: Math.max(0, now() - startedAt),
          ok: true,
          error: '',
        })
        broadcastKnowledge(botId)
      }
      return res
    },

    async renameMemoryTag(
      botId: string,
      tagId: number,
      newName: string,
    ): Promise<{ tag: BotMemoryTagItem; previousName: string; updated: boolean }> {
      const store = ensureDb()
      const botRecord = store.getBot(botId)
      if (!botRecord) throw new Error('That bot no longer exists.')
      const startedAt = now()
      const res = store.renameMemoryTag(botId, { id: tagId }, newName, startedAt)
      if (res.updated) {
        recordActivity({
          scope: 'bot',
          botId,
          repoPath: null,
          at: startedAt,
          label: 'User: Rename bot memory tag',
          detail: `Renamed tag #${res.previousName} to #${res.tag.name} (#${res.tag.id}) for ${botRecord.name}`,
          durationMs: Math.max(0, now() - startedAt),
          ok: true,
          error: '',
        })
        broadcastKnowledge(botId)
      }
      return res
    },

    async deleteMemoryTag(botId: string, tagId: number): Promise<boolean> {
      const store = ensureDb()
      const botRecord = store.getBot(botId)
      if (!botRecord) throw new Error('That bot no longer exists.')
      const startedAt = now()
      const removed = store.deleteMemoryTag(botId, { id: tagId })
      if (!removed) return false
      recordActivity({
        scope: 'bot',
        botId,
        repoPath: null,
        at: startedAt,
        label: 'User: Delete bot memory tag',
        detail: `Deleted tag #${removed.tag.name} (#${removed.tag.id}, unlinked ${removed.unlinkedCount}) for ${botRecord.name}`,
        durationMs: Math.max(0, now() - startedAt),
        ok: true,
        error: '',
      })
      broadcastKnowledge(botId)
      return true
    },

    async assignMemoryTag(
      botId: string,
      memoryId: number,
      tagId: number,
    ): Promise<{ memory: BotKnowledgeItem; tag: BotMemoryTagItem; added: boolean }> {
      const store = ensureDb()
      const botRecord = store.getBot(botId)
      if (!botRecord) throw new Error('That bot no longer exists.')
      const startedAt = now()
      const res = store.addTagToMemory(botId, memoryId, { id: tagId }, startedAt)
      if (res.added) {
        recordActivity({
          scope: 'bot',
          botId,
          repoPath: null,
          at: startedAt,
          label: 'User: Assign bot memory tag',
          detail: `Assigned tag #${res.tag.name} to memory "${res.memory.name}" (#${res.memory.id}) for ${botRecord.name}`,
          durationMs: Math.max(0, now() - startedAt),
          ok: true,
          error: '',
        })
        broadcastKnowledge(botId)
      }
      return res
    },

    async removeMemoryTag(
      botId: string,
      memoryId: number,
      tagId: number,
    ): Promise<{ memory: BotKnowledgeItem; tag: BotMemoryTagItem; removed: boolean }> {
      const store = ensureDb()
      const botRecord = store.getBot(botId)
      if (!botRecord) throw new Error('That bot no longer exists.')
      const startedAt = now()
      const res = store.removeTagFromMemory(botId, memoryId, { id: tagId })
      if (res.removed) {
        recordActivity({
          scope: 'bot',
          botId,
          repoPath: null,
          at: startedAt,
          label: 'User: Remove bot memory tag',
          detail: `Removed tag #${res.tag.name} from memory "${res.memory.name}" (#${res.memory.id}) for ${botRecord.name}`,
          durationMs: Math.max(0, now() - startedAt),
          ok: true,
          error: '',
        })
        broadcastKnowledge(botId)
      }
      return res
    },

    async saveSkill(botId: string, input: SaveBotSkillInput) {
      const store = ensureDb()
      const botRecord = store.getBot(botId)
      if (!botRecord) throw new Error('That bot no longer exists.')
      const collision = checkBotLocalSkillNameCollision(store, botId, input.name)
      if (!collision.ok) {
        throw new Error(collision.error)
      }
      const startedAt = now()
      const isEdit = input.id !== undefined
      const result = store.upsertSkillWithAttachments(botId, {
        id: input.id,
        name: input.name,
        description: input.description,
        content: input.content,
        now: startedAt,
        rejectDuplicateName: !isEdit,
        attachmentIds: input.attachmentIds,
        removeAttachmentIds: input.removeAttachmentIds,
      })

      let attachmentsChanged = result.linkedAttachments.length > 0 || result.removedAttachments.length > 0
      if (result.removedAttachments.length > 0) {
        for (const att of result.removedAttachments) {
          abortExtraction(att.id)
        }
        await removeAttachmentFilesFromDisk(result.removedAttachments)
      }

      let addedRecords: BotAttachmentRecord[] = []
      if (input.addAttachments?.length) {
        addedRecords = await addAttachmentsToKnowledge({
          botId,
          homeDir: botHomeDir(botId),
          knowledgeId: result.item.id,
          attachments: input.addAttachments,
          store,
          now,
        })
        if (addedRecords.length > 0) {
          attachmentsChanged = true
          const live = resolvedLive.get(botId)
          const activeLive = live && !live.disposed ? live : null
          const { models, defaultModel } = await currentModels()
          const model = activeLive?.handle.model ?? resolveModelForRecord(botRecord, models, defaultModel)
          const prepareImage = activeLive?.handle.prepareImageForModel
            ? (filePath: string) => activeLive.handle.prepareImageForModel!(filePath)
            : undefined
          const imageIds: string[] = []
          for (const rec of addedRecords) {
            options.eventBus?.publish('attachment.added', { botId, attachment: toAttachmentSummary(rec) })
            if (rec.kind === 'image') {
              imageIds.push(rec.id)
            } else {
              runBackgroundExtraction(botId, rec)
            }
          }
          if (imageIds.length > 0) {
            runBackgroundImageDescriptions(botId, imageIds, model, prepareImage)
          }
        }
      }

      const formatAttList = (list: readonly BotAttachmentRecord[]) =>
        list.map((att) => `${att.originalName} (${att.id})`).join(', ')
      const detailParts = [
        `${isEdit ? 'Updated' : 'Added'} skill "${result.item.name}" (#${result.item.id}) for ${botRecord.name}`,
      ]
      const attachedAll = [...result.linkedAttachments, ...addedRecords]
      if (attachedAll.length > 0) detailParts.push(`added attachments: ${formatAttList(attachedAll)}`)
      if (result.removedAttachments.length > 0) {
        detailParts.push(`removed attachments: ${formatAttList(result.removedAttachments)}`)
      }

      recordActivity({
        scope: 'bot',
        botId,
        repoPath: null,
        at: startedAt,
        label: isEdit ? 'User: Edit bot skill' : 'User: Add bot skill',
        detail: detailParts.join('; '),
        durationMs: Math.max(0, now() - startedAt),
        ok: true,
        error: '',
      })
      broadcastKnowledge(botId)
      if (attachmentsChanged) broadcastAttachments(botId)
      if (result.metadataChanged) {
        await syncBotAgentsMd(botRecord, store)
      }
      return result.item
    },

    async deleteKnowledge(botId: string, id: number) {
      const store = ensureDb()
      const botRecord = store.getBot(botId)
      if (!botRecord) throw new Error('That bot no longer exists.')
      const startedAt = now()
      const removed = await hardDeleteBotKnowledge(store, botId, id)
      if (!removed) return false
      for (const att of removed.removedAttachments) {
        abortExtraction(att.id)
      }
      const kind = removed.item.kind
      const deletedAttSuffix =
        removed.removedAttachments.length > 0
          ? `; deleted attachments: ${removed.removedAttachments.map((a) => `${a.originalName} (${a.id})`).join(', ')}`
          : ''
      recordActivity({
        scope: 'bot',
        botId,
        repoPath: null,
        at: startedAt,
        label:
          kind === 'skill'
            ? 'User: Remove bot skill'
            : kind === 'memory'
              ? 'User: Remove bot memory'
              : 'User: Remove bot rule',
        detail:
          kind === 'skill'
            ? `Removed skill "${removed.item.name}" (#${removed.item.id}) for ${botRecord.name}${deletedAttSuffix}`
            : kind === 'memory'
              ? `Removed memory "${removed.item.name}" (#${removed.item.id}) for ${botRecord.name}${deletedAttSuffix}`
              : `Removed rule #${removed.item.id} for ${botRecord.name}: ${removed.item.content}`,
        durationMs: Math.max(0, now() - startedAt),
        ok: true,
        error: '',
      })
      broadcastKnowledge(botId)
      if (removed.removedAttachments.length > 0) broadcastAttachments(botId)
      // Do not rewrite AGENTS.md for memory deletions.
      if (kind !== 'memory') {
        await syncBotAgentsMd(botRecord, store)
      }
      return true
    },

    async listRules(botId: string) {
      const store = ensureDb()
      if (!store.getBot(botId)) throw new Error('That bot no longer exists.')
      return store.listRules(botId)
    },

    async deleteRule(botId: string, ruleId: number) {
      const store = ensureDb()
      const botRecord = store.getBot(botId)
      if (!botRecord) throw new Error('That bot no longer exists.')
      const startedAt = now()
      const removed = await hardDeleteBotKnowledge(store, botId, ruleId, 'rule')
      if (!removed) return false
      for (const att of removed.removedAttachments) {
        abortExtraction(att.id)
      }
      recordActivity({
        scope: 'bot',
        botId,
        repoPath: null,
        at: startedAt,
        label: 'User: Remove bot rule',
        detail: `Removed rule #${removed.item.id} for ${botRecord.name}: ${removed.item.content}`,
        durationMs: Math.max(0, now() - startedAt),
        ok: true,
        error: '',
      })
      broadcastKnowledge(botId)
      if (removed.removedAttachments.length > 0) broadcastAttachments(botId)
      await syncBotAgentsMd(botRecord, store)
      return true
    },

    listSkillLibrary: (opts) => skillLibraryService.listSkillLibrary(opts),
    getLibrarySkillDetail: (ref) => skillLibraryService.getLibrarySkillDetail(ref),
    getLibraryAttachment: async (attachmentId) => skillLibraryService.getLibraryAttachment(attachmentId),
    saveLibrarySkill: (input) => skillLibraryService.saveLibrarySkill(input),
    setLibrarySkillIncludeInAllBots: (ref, includeInAllBots) =>
      skillLibraryService.setLibrarySkillIncludeInAllBots(ref, includeInAllBots),
    getLibrarySkillDeleteImpact: (skillId) => skillLibraryService.getLibrarySkillDeleteImpact(skillId),
    deleteLibrarySkill: (skillId) => skillLibraryService.deleteLibrarySkill(skillId),
    listBotSkillInclusions: (botId) => skillLibraryService.listBotSkillInclusions(botId),
    setBotSkillInclusion: (botId, ref, mode) => skillLibraryService.setBotSkillInclusion(botId, ref, mode),
    copyBotSkillToLibrary: (botId, knowledgeId, opts) =>
      skillLibraryService.copyBotSkillToLibrary(botId, knowledgeId, opts),
    duplicateLibrarySkillToBot: (botId, librarySkillId, opts) =>
      skillLibraryService.duplicateLibrarySkillToBot(botId, librarySkillId, opts),
    removeBotSkillAmendment: (botId, librarySkillId) =>
      skillLibraryService.removeBotSkillAmendment(botId, librarySkillId),
    listExternalSkillSources: () => skillLibraryService.listExternalSkillSources(),
    addExternalSkillSource: (input) => skillLibraryService.addExternalSkillSource(input),
    setExternalSkillSourceEnabled: (sourceId, enabled) =>
      skillLibraryService.setExternalSkillSourceEnabled(sourceId, enabled),
    removeExternalSkillSource: (sourceId) => skillLibraryService.removeExternalSkillSource(sourceId),
    rescanExternalSkillSources: (sourceId) => skillLibraryService.rescanExternalSkillSources(sourceId),
    pickExternalSkillSourceFolder: () => skillLibraryService.pickExternalSkillSourceFolder(),

    async listPinnedMessages(botId: string) {
      const store = ensureDb()
      if (!store.getBot(botId)) throw new Error('That bot no longer exists.')
      return store.listPinnedMessages(botId)
    },

    async setMessagePinned(botId: string, messageId: number, pinned: boolean) {
      const store = ensureDb()
      const botRecord = store.getBot(botId)
      if (!botRecord) throw new Error('That bot no longer exists.')
      const startedAt = now()
      if (pinned) {
        const result = store.pinMessage(botId, messageId, { kind: 'user' }, startedAt)
        if (!result.alreadyPinned) {
          recordActivity({
            scope: 'bot',
            botId,
            repoPath: null,
            at: startedAt,
            label: 'User: Pin message',
            detail: `Pinned message #${result.pin.messageId} in ${botRecord.name}`,
            durationMs: Math.max(0, now() - startedAt),
            ok: true,
            error: '',
          })
          broadcastPins(botId)
        }
      } else {
        const result = store.unpinMessage(botId, messageId, { unpinUserPin: true })
        if (result.removed) {
          recordActivity({
            scope: 'bot',
            botId,
            repoPath: null,
            at: startedAt,
            label: 'User: Unpin message',
            detail: `Unpinned message #${messageId} in ${botRecord.name}`,
            durationMs: Math.max(0, now() - startedAt),
            ok: true,
            error: '',
          })
          broadcastPins(botId)
        }
      }
      return store.listPinnedMessages(botId)
    },

    async searchMessages(botId: string, queryOptions: BotMessageSearchQuery) {
      const store = ensureDb()
      if (!store.getBot(botId)) throw new Error('That bot no longer exists.')
      const query = typeof queryOptions?.query === 'string' ? queryOptions.query.trim() : ''
      if (!query) return []
      const rawLimit = queryOptions?.limit
      const limit =
        typeof rawLimit === 'number' && Number.isFinite(rawLimit)
          ? Math.max(1, Math.min(50, Math.floor(rawLimit)))
          : 50
      return store.searchMessages(botId, {
        query,
        limit,
        roles: ['user', 'assistant'],
        kinds: ['text', 'notification'],
        snippetMarkers: ['', ''],
      })
    },

    async getTeam(teamId: string, queryOptions?: BotTeamQueryOptions): Promise<BotTeamDetail> {
      const store = ensureDb()
      const leader = store.getBot(teamId)
      if (!leader) throw new Error('That bot team no longer exists.')
      if (leader.parentBotId !== null) {
        throw new Error('Only top-level bots lead a team.')
      }
      const allBots = store.listBots()
      const currentNameById = new Map(allBots.map((b) => [b.id, b.name]))
      const queuedCounts = getDurableQueuedCountsByBot()
      const cursorsByBotId = new Map(store.listTeamCursors(teamId).map((c) => [c.botId, c.lastSeenSeq]))

      const directMembers = allBots
        .filter((b) => b.parentBotId === teamId)
        .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
      const liveTeamMembers = [leader, ...directMembers]
      const teamCollisionReport = findTeamNameCollisions(liveTeamMembers)

      const toParticipant = (record: BotRecord, role: 'leader' | 'member'): BotTeamParticipant => {
        const live = resolvedLive.get(record.id)
        const activeLive = live && !live.disposed ? live : null
        const compacting = activeLive ? (activeLive.compacting || Boolean(activeLive.handle.isCompacting)) : false
        const busy = activeLive
          ? (activeLive.transcript.busy ||
              compacting ||
              Boolean(activeLive.handle.isStreaming))
          : false
        const waitingApproval = activeLive ? hasPendingApproval(activeLive.transcript) : false
        const homeDir = botHomeDir(record.id)
        const hasValidAvatarImage =
          record.avatarKind === 'image' &&
          record.avatarImageVersion !== null &&
          resolveBotAvatarImageFile(homeDir, record.avatarImageVersion) !== null
        const status: BotTeamParticipant['status'] = waitingApproval
          ? 'waiting'
          : busy
            ? 'active'
            : 'idle'
        const participantActiveTasks = activeTasksSummaryForBot(record.id)
        const memberIssues = teamCollisionReport.issuesByBotId[record.id] ?? []
        const derivedSlug = deriveBotNameSlug(record.name)
        const slug =
          memberIssues.length === 0 && derivedSlug && !isReservedTeamMemberSlug(derivedSlug)
            ? derivedSlug
            : null
        const mention = slug ? `@${slug}` : null
        const nameCollisionWarning =
          memberIssues.length > 0 ? memberIssues.map((i) => i.message).join(' ') : null
        return {
          botId: record.id,
          name: record.name,
          role,
          status,
          disabled: record.disabled,
          busy,
          compacting,
          waitingApproval,
          queuedCount: queuedCounts.get(record.id) ?? 0,
          ...(participantActiveTasks.activeCount > 0 ? { activeTasks: participantActiveTasks } : {}),
          avatarKind: hasValidAvatarImage ? 'image' : 'emoji',
          avatarColor: record.avatarColor,
          avatarEmoji: record.avatarEmoji,
          avatarImageVersion: hasValidAvatarImage ? record.avatarImageVersion : null,
          slug,
          mention,
          ...(nameCollisionWarning ? { nameCollisionWarning } : {}),
          highWaterMark: cursorsByBotId.get(record.id) ?? 0,
          leftAt: null,
        }
      }

      const liveIds = new Set<string>([leader.id, ...directMembers.map((b) => b.id)])
      const participants: BotTeamParticipant[] = [
        toParticipant(leader, 'leader'),
        ...directMembers.map((member) => toParticipant(member, 'member')),
      ]

      for (const left of store.listTeamLeftParticipants(teamId)) {
        if (liveIds.has(left.botId)) continue
        const leftSlug = deriveBotNameSlug(left.name)
        const validLeftSlug = leftSlug && !isReservedTeamMemberSlug(leftSlug) ? leftSlug : null
        participants.push({
          botId: left.botId,
          name: left.name,
          role: 'member',
          status: 'left',
          disabled: false,
          busy: false,
          compacting: false,
          waitingApproval: false,
          queuedCount: 0,
          avatarKind: 'emoji',
          avatarColor: fallbackBotAvatarColor(left.botId),
          avatarEmoji: fallbackBotAvatarEmoji(left.botId),
          avatarImageVersion: null,
          slug: validLeftSlug,
          mention: validLeftSlug ? `@${validLeftSlug}` : null,
          highWaterMark: null,
          leftAt: left.leftAt,
        })
      }

      const page = store.listTeamEventsPage(teamId, {
        beforeSeq: queryOptions?.beforeSeq,
        filter: queryOptions?.filter,
        query: queryOptions?.query,
        limit: queryOptions?.limit,
        currentNameById,
      })

      return {
        teamId,
        leaderBotId: leader.id,
        participants,
        ...(teamCollisionReport.hasCollisions ? { nameCollisions: teamCollisionReport.issues } : {}),
        events: page.events,
        hasMore: page.hasMore,
        oldestSeq: page.oldestSeq,
        newestSeq: page.newestSeq,
        latestSeq: page.latestSeq,
        totalEvents: page.totalEvents,
      }
    },

    async listTeamBoards(teamId, queryOptions) {
      return teamCardsService.listBoards(userCardsCaller(teamId), queryOptions)
    },
    async getTeamBoard(teamId, boardId, queryOptions) {
      return teamCardsService.getBoard(userCardsCaller(teamId), boardId, queryOptions)
    },
    async listTeamCards(teamId, queryOptions) {
      return teamCardsService.listCards(userCardsCaller(teamId), queryOptions)
    },
    async getTeamCard(teamId, cardId) {
      return teamCardsService.getCard(userCardsCaller(teamId), cardId)
    },
    async getTeamCardHistory(teamId, cardId, queryOptions) {
      return teamCardsService.getCardHistory(userCardsCaller(teamId), cardId, queryOptions)
    },
    async createTeamBoard(teamId, input) {
      return teamCardsService.createBoard(userCardsCaller(teamId), input)
    },
    async updateTeamBoard(teamId, boardId, input) {
      return teamCardsService.updateBoard(userCardsCaller(teamId), boardId, input)
    },
    async setTeamBoardArchived(teamId, boardId, input) {
      return teamCardsService.setBoardArchived(userCardsCaller(teamId), boardId, input)
    },
    async createTeamColumn(teamId, boardId, input) {
      return teamCardsService.createColumn(userCardsCaller(teamId), boardId, input)
    },
    async updateTeamColumn(teamId, columnId, input) {
      return teamCardsService.updateColumn(userCardsCaller(teamId), columnId, input)
    },
    async moveTeamColumn(teamId, columnId, input) {
      return teamCardsService.moveColumn(userCardsCaller(teamId), columnId, input)
    },
    async setTeamColumnArchived(teamId, columnId, input) {
      return teamCardsService.setColumnArchived(userCardsCaller(teamId), columnId, input)
    },
    async createTeamLabel(teamId, boardId, input) {
      return teamCardsService.createLabel(userCardsCaller(teamId), boardId, input)
    },
    async updateTeamLabel(teamId, labelId, input) {
      return teamCardsService.updateLabel(userCardsCaller(teamId), labelId, input)
    },
    async deleteTeamLabel(teamId, labelId, input) {
      return teamCardsService.deleteLabel(userCardsCaller(teamId), labelId, input)
    },
    async createTeamCard(teamId, input) {
      return teamCardsService.createCard(userCardsCaller(teamId), input)
    },
    async updateTeamCard(teamId, cardId, input) {
      return teamCardsService.updateCard(userCardsCaller(teamId), cardId, input)
    },
    async moveTeamCard(teamId, cardId, input) {
      return teamCardsService.moveCard(userCardsCaller(teamId), cardId, input)
    },
    async setTeamCardArchived(teamId, cardId, input) {
      return teamCardsService.setCardArchived(userCardsCaller(teamId), cardId, input)
    },
    async addTeamCardComment(teamId, cardId, input) {
      return teamCardsService.addComment(userCardsCaller(teamId), cardId, input)
    },

    async getAiExchange(exchangeId: string): Promise<BotAiExchangeDetail | null> {
      const store = tryEnsureDb()
      if (!store) return null
      try {
        return store.getAiExchange(exchangeId)
      } catch (error) {
        log.warn('failed to read bot AI exchange', { exchangeId, error })
        return null
      }
    },

    async listAiExchanges(botId?: string): Promise<BotAiExchangeSummary[]> {
      const store = tryEnsureDb()
      if (!store) return []
      try {
        return store.listAiExchangeSummaries({ botId })
      } catch (error) {
        log.warn('failed to list bot AI exchanges', { botId, error })
        return []
      }
    },

    async listRoutines(botId: string) {
      const service = options.getRoutineService?.()
      if (!service) return []
      return service.listRoutines(botId)
    },

    async createRoutine(botId: string, input) {
      const service = options.getRoutineService?.()
      if (!service) throw new Error('Routines service is unavailable.')
      return service.createRoutine(botId, input, 'user').routine
    },

    async updateRoutine(botId: string, routineId: string, patch) {
      const service = options.getRoutineService?.()
      if (!service) throw new Error('Routines service is unavailable.')
      return service.updateRoutine(botId, routineId, patch, 'user').routine
    },

    async setRoutineEnabled(botId: string, routineId: string, enabled: boolean) {
      const service = options.getRoutineService?.()
      if (!service) throw new Error('Routines service is unavailable.')
      return service.setRoutineEnabled(botId, routineId, enabled, 'user')
    },

    async deleteRoutine(botId: string, routineId: string) {
      const service = options.getRoutineService?.()
      if (!service) throw new Error('Routines service is unavailable.')
      return service.deleteRoutine(botId, routineId, 'user')
    },

    async runRoutineNow(botId: string, routineId: string) {
      const service = options.getRoutineService?.()
      if (!service) throw new Error('Routines service is unavailable.')
      return service.runRoutineNow(botId, routineId, 'user')
    },

    async listTasks(botId: string, listOptions?: BotTasksListOptions): Promise<BotTasksListResult> {
      const trimmed = typeof botId === 'string' ? botId.trim() : ''
      if (!trimmed) throw new Error('Bot ID is required.')
      const service = options.getTasksService?.()
      if (service) {
        return service.listTasks(trimmed, listOptions)
      }
      const store = tryEnsureDb()
      if (!store || !store.getBot(trimmed)) {
        throw new Error('That bot no longer exists.')
      }
      const waits = store.listWaitTasksForOwner(trimmed, {
        activeOnly: Boolean(listOptions?.activeOnly),
        limit: listOptions?.limit ?? 100,
      })
      const allBots = store.listBots()
      const byId = new Map(allBots.map((b) => [b.id, b]))
      const tasks: BotTaskSummary[] = waits.map((w) => {
        const target = byId.get(w.targetBotId)
        const terminal = isTerminalBotTaskStatus(w.status)
        return {
          taskId: formatBotTaskId('wait', w.id),
          kind: w.kind,
          status: w.status,
          ownerBotId: w.ownerBotId,
          title: w.summary || (w.kind === 'team_wait' ? `Team mention to ${target?.name ?? w.targetBotName}` : `Direct message to ${target?.name ?? w.targetBotName}`),
          target: {
            kind: 'bot',
            id: w.targetBotId,
            name: target?.name ?? w.targetBotName,
            ...(target ? { avatarKind: target.avatarKind, avatarColor: target.avatarColor, avatarEmoji: target.avatarEmoji, avatarImageVersion: target.avatarImageVersion } : { deleted: true }),
          },
          createdAt: w.createdAt,
          updatedAt: w.updatedAt,
          startedAt: w.startedAt,
          finishedAt: w.finishedAt,
          cancellable: !terminal,
          nonCancellableReason: terminal ? 'Task has already finished.' : null,
          outcome: w.outcome,
          error: w.failureReason,
          cancelledBy: w.cancelledBy,
          refs: {
            sourceId: w.id,
            targetBotId: w.targetBotId,
            teamId: w.teamId,
            teamSeq: w.teamSeq,
            responseTeamSeq: w.responseTeamSeq,
            outgoingMessageId: w.sourceMessageId,
            traceId: w.traceId,
            parentTurnId: w.parentTurnId,
            targetTurnId: w.targetTurnId,
            chainId: w.chainId,
          },
        }
      })
      const activeCount = tasks.filter((t) => !isTerminalBotTaskStatus(t.status)).length
      return {
        botId: trimmed,
        tasks,
        activeCount,
        totalCount: tasks.length,
        hasMore: false,
        updatedAt: now(),
      }
    },

    async getTask(botId: string, taskId: string): Promise<BotTaskSummary | null> {
      const trimmed = typeof botId === 'string' ? botId.trim() : ''
      if (!trimmed) throw new Error('Bot ID is required.')
      const service = options.getTasksService?.()
      if (service) {
        return service.getTask(trimmed, taskId)
      }
      const res = await api.listTasks(trimmed, { includeTerminal: true, limit: 200 })
      return res.tasks.find((t) => t.taskId === taskId) ?? null
    },

    async cancelTask(botId: string, taskId: string): Promise<BotTaskCancelResult> {
      const trimmed = typeof botId === 'string' ? botId.trim() : ''
      if (!trimmed) {
        return {
          ok: false,
          taskId,
          outcome: 'failed',
          code: 'invalid_input',
          error: 'Bot ID is required.',
        }
      }
      const service = options.getTasksService?.()
      if (!service) {
        return {
          ok: false,
          taskId,
          outcome: 'failed',
          code: 'degraded',
          error: 'Bot tasks service is unavailable.',
        }
      }
      const startedAt = now()
      const result = await service.cancelTask({
        botId: trimmed,
        taskId,
        actor: { kind: 'user' },
      })
      if (result.outcome !== 'already_terminal') {
        const botName = tryEnsureDb()?.getBot(trimmed)?.name ?? trimmed
        recordActivity({
          scope: 'bot',
          botId: trimmed,
          repoPath: null,
          at: startedAt,
          label: `User: Cancel task (${botName})`,
          detail: redact(`${taskId}${result.kind ? ` (${result.kind})` : ''} -> ${result.outcome}`),
          durationMs: Math.max(0, now() - startedAt),
          ok: result.ok,
          error: result.error ?? (result.partialErrors?.join('; ') || ''),
        })
      }
      return result
    },

    async getMetricsDashboard(query: BotMetricsQuery): Promise<BotMetricsDashboardData> {
      const store = tryEnsureDb()
      const nowMs = now()
      const fromMs = Math.floor(Math.min(query.from, query.to))
      const toMs = Math.floor(Math.max(query.from, query.to))
      const resolvedBucket = resolveAutoTimeBucket(fromMs, toMs, query.bucket ?? 'auto')
      if (!store) {
        return {
          degraded: true,
          degradedMessage: degradedState ? degradedErrorMessage(degradedState) : 'Bots database is unavailable.',
          recordingEnabled: botsSettings.recordAiMetrics,
          resolvedBucket,
          groupBy: query.groupBy ?? 'bot',
          kpis: {
            knownCostUsd: 0,
            unknownCostCount: 0,
            providerCostCount: 0,
            modelPriceCostCount: 0,
            hasUnknownCost: false,
            estimatedUsageCount: 0,
            hasEstimatedUsage: false,
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
            totalTokens: 0,
            requestCount: 0,
            turnCount: 0,
            rootTraceCount: 0,
            cacheHitRate: null,
            cacheSavingsUsd: null,
            cacheReportedRequestCount: 0,
            cacheUnavailableRequestCount: 0,
            cacheEstimatedRequestCount: 0,
            cacheAnomalyCount: 0,
            cacheReportedPromptInputTokens: 0,
            cacheReportedReadTokens: 0,
            cacheReportedWriteTokens: 0,
            cacheReportedUncachedInputTokens: 0,
            costPerRequestUsd: null,
            costPerTurnUsd: null,
            costPerRootTraceUsd: null,
            tokensPerRequest: null,
            tokensPerTurn: null,
            toolCallsPerTurn: null,
            toolCallCount: 0,
            latencyP50Ms: null,
            latencyP95Ms: null,
            avgDurationMs: null,
            errorCount: 0,
            abortCount: 0,
            retryExchangeCount: 0,
            errorRate: null,
            abortRate: null,
            retryRate: null,
            directRootCostUsd: 0,
            directRootRequestCount: 0,
            directRootUnknownCostCount: 0,
            delegatedCostUsd: 0,
            delegatedRequestCount: 0,
            delegatedUnknownCostCount: 0,
            delegatedCostShare: null,
            directRootTokens: 0,
            delegatedTokens: 0,
            delegatedTokenShare: null,
            avgFanOut: null,
            avgDelegationDepth: null,
            maxDelegationDepth: 0,
            usedRollups: false,
          },
          comparison: null,
          timeSeries: [],
          botLeaderboard: [],
          modelLeaderboard: [],
          causeBreakdown: [],
          edges: [],
          cacheAnomalies: [],
          filterOptions: {
            bots: [],
            providers: [],
            models: [],
            apis: [],
            reasoningLevels: [],
            sources: [],
            triggerKinds: [],
            causeKinds: [],
            maxDelegationDepth: 0,
          },
          generatedAt: nowMs,
        }
      }
      return store.metrics.queryDashboard(query, {
        recordingEnabled: botsSettings.recordAiMetrics,
        now: nowMs,
      })
    },

    async listMetricsTraces(query: BotMetricsTraceListQuery): Promise<BotMetricsTraceListResult> {
      const store = tryEnsureDb()
      if (!store) {
        return {
          degraded: true,
          traces: [],
          total: 0,
          limit: query.limit ?? 50,
          offset: query.offset ?? 0,
          hasMore: false,
        }
      }
      return store.metrics.listTraces(query)
    },

    async getMetricsTraceDetail(
      traceId: string,
      opts?: { includeHelpers?: boolean },
    ): Promise<BotMetricsTraceDetail | null> {
      const store = tryEnsureDb()
      if (!store) return null
      return store.metrics.getTraceDetail(traceId, opts)
    },

    async getExchangeCacheDiagnosis(exchangeId: string): Promise<BotExchangeCacheDiagnosisDetail | null> {
      const store = tryEnsureDb()
      if (!store) return null
      return store.metrics.getExchangeCacheDiagnosis(exchangeId)
    },

    async getToolsMetricsDashboard(query: BotToolsMetricsQuery): Promise<BotToolsMetricsDashboardData> {
      const store = tryEnsureDb()
      const nowMs = now()
      const fromMs = Math.floor(Math.min(query.from, query.to))
      const toMs = Math.floor(Math.max(query.from, query.to))
      const resolvedBucket = resolveAutoTimeBucket(fromMs, toMs, query.bucket ?? 'auto')
      if (!store) {
        return {
          degraded: true,
          degradedMessage: degradedState ? degradedErrorMessage(degradedState) : 'Bots database is unavailable.',
          recordingEnabled: botsSettings.recordAiMetrics,
          resolvedBucket,
          groupBy: query.groupBy ?? 'tool',
          kpis: {
            totalCalls: 0,
            distinctToolsUsed: 0,
            distinctToolsOffered: 0,
            turnCount: 0,
            callsPerTurn: null,
            okCount: 0,
            errorCount: 0,
            deniedCount: 0,
            blockedCount: 0,
            abortedCount: 0,
            errorRate: null,
            deniedRate: null,
            errorDeniedRate: null,
            avgDurationMs: null,
            p95DurationMs: null,
            offeredNeverCalledCount: 0,
            offeredNotCalledInRangeCount: 0,
            notOfferedCount: 0,
            allTimeNeverCalledCount: 0,
            usedRollups: false,
          },
          comparison: null,
          timeSeries: [],
          tools: [],
          unused: {
            offeredNotCalledInRange: [],
            offeredNeverCalledAllTime: [],
            notOfferedInRange: [],
            neverCalledAllTime: [],
          },
          categories: [],
          filterOptions: {
            bots: [],
            providers: [],
            models: [],
            apis: [],
            reasoningLevels: [],
            sources: [],
            triggerKinds: [],
            causeKinds: [],
            maxDelegationDepth: 0,
          },
          generatedAt: nowMs,
        }
      }

      const allBots = store.listBots()
      const scopedBots =
        query.botIds && query.botIds.length > 0
          ? allBots.filter((b) => query.botIds!.includes(b.id))
          : allBots
      const includeAdminKnownTools = scopedBots.some((b) => b.adminAccess)

      const knownMap = new Map<string, KnownBotToolDescriptor>()
      for (const name of SANDBOX_BUILTIN_TOOL_NAMES) {
        knownMap.set(name, {
          toolName: name,
          category: 'sandbox',
          source: 'builtin',
          mutating: (SANDBOX_MUTATING_TOOLS as readonly string[]).includes(name),
        })
      }
      if (options.toolCatalog) {
        for (const entry of options.toolCatalog.list({ botEligible: true })) {
          if (!includeAdminKnownTools && (entry.category === 'admin' || isAdminToolName(entry.name))) {
            continue
          }
          knownMap.set(entry.name, {
            toolName: entry.name,
            category: entry.category,
            source: entry.kind === 'builtin' ? 'builtin' : 'custom',
            mutating: entry.mutating,
          })
        }
      }
      for (const live of resolvedLive.values()) {
        for (const entry of live.registry.list({ botEligible: true })) {
          if (!includeAdminKnownTools && (entry.category === 'admin' || isAdminToolName(entry.name))) {
            continue
          }
          if (!knownMap.has(entry.name)) {
            knownMap.set(entry.name, {
              toolName: entry.name,
              category: entry.category,
              source: entry.kind === 'builtin' ? 'builtin' : 'custom',
              mutating: entry.mutating,
            })
          }
        }
      }
      if (options.mcp) {
        try {
          const mcpList = await options.mcp.list({ probe: false })
          for (const srv of mcpList.servers) {
            const ns = mcpServerNamespace(srv.name)
            for (const rawTool of srv.status.tools ?? []) {
              const fullName = rawTool.startsWith('mcp__') ? rawTool : `${ns}__${rawTool}`
              if (!knownMap.has(fullName)) {
                knownMap.set(fullName, {
                  toolName: fullName,
                  category: 'mcp',
                  source: 'mcp',
                  mutating: null,
                })
              }
            }
          }
        } catch {
          // Best-effort MCP catalog enrichment.
        }
      }

      return store.metrics.queryToolsDashboard(query, {
        recordingEnabled: botsSettings.recordAiMetrics,
        now: nowMs,
        knownTools: [...knownMap.values()],
      })
    },

    async getSkillsMetricsDashboard(query: BotSkillsMetricsQuery): Promise<BotSkillsMetricsDashboardData> {
      const store = tryEnsureDb()
      const nowMs = now()
      const fromMs = Math.floor(Math.min(query.from, query.to))
      const toMs = Math.floor(Math.max(query.from, query.to))
      const resolvedBucket = resolveAutoTimeBucket(fromMs, toMs, query.bucket ?? 'auto')
      if (!store) {
        return {
          degraded: true,
          degradedMessage: degradedState ? degradedErrorMessage(degradedState) : 'Bots database is unavailable.',
          recordingEnabled: botsSettings.recordAiMetrics,
          resolvedBucket,
          groupBy: query.groupBy ?? 'skill',
          kpis: {
            totalLookups: 0,
            lookupHitCount: 0,
            lookupMissCount: 0,
            lookupErrorCount: 0,
            lookupHitRate: null,
            listSkillsCalls: 0,
            listSkillsFilteredCalls: 0,
            listSkillsRecentCalls: 0,
            uniqueSkillsLookedUp: 0,
            scriptRuns: 0,
            scriptOkCount: 0,
            scriptErrorCount: 0,
            scriptTimedOutCount: 0,
            scriptBlockedCount: 0,
            scriptAbortedCount: 0,
            skillManagementCalls: 0,
            addSkillCalls: 0,
            removeSkillCalls: 0,
            savedSkillCount: 0,
            savedSkillsNeverLookedUpCount: 0,
            savedSkillsNotLookedUpInRangeCount: 0,
            unresolvedTargetCount: 0,
            usedRollups: false,
          },
          comparison: null,
          timeSeries: [],
          skills: [],
          unresolvedTargets: [],
          filterOptions: {
            bots: [],
            providers: [],
            models: [],
            apis: [],
            reasoningLevels: [],
            sources: [],
            triggerKinds: [],
            causeKinds: [],
            maxDelegationDepth: 0,
          },
          generatedAt: nowMs,
        }
      }
      return store.metrics.querySkillsDashboard(query, {
        recordingEnabled: botsSettings.recordAiMetrics,
        now: nowMs,
      })
    },
  }

  if (options.toolCatalog) {
    const sharedCatalog = options.toolCatalog
    const latestMessageIdForBot = (botId?: string): number | null => {
      if (!botId) return null
      const target = resolvedLive.get(botId)
      if (target) {
        const fromLive = latestPersistedRowIdInSession(target)
        if (fromLive !== null) return fromLive
      }
      return tryEnsureDb()?.getLatestMessageId(botId) ?? null
    }
    const prepareImageForBot = (botId?: string) => {
      if (!botId) return undefined
      const target = resolvedLive.get(botId)
      return target?.handle.prepareImageForModel
        ? (filePath: string) => target.handle.prepareImageForModel!(filePath)
        : undefined
    }
    registerRetrievalBotTools(sharedCatalog, {
      getDb: ensureDb,
      getLatestMessageId: latestMessageIdForBot,
      onKnowledgeChanged: async (id, kind, meta) => {
        broadcastKnowledge(id)
        if (kind === 'memory' || meta?.metadataChanged === false) return
        if (closed || !db || deletingBots.has(id)) return
        const current = db.getBot(id)
        if (current) {
          await syncBotAgentsMd(current, db)
        }
      },
      onAttachmentsLinked: (id, linked) => {
        if (linked.length === 0) return
        broadcastAttachments(id)
      },
      onAttachmentsRemoved: (id, removed) => {
        if (removed.length === 0) return
        for (const att of removed) abortExtraction(att.id)
        broadcastAttachments(id)
      },
      onPinsChanged: (id) => {
        broadcastPins(id)
      },
      onSkillLoaded: ({ botId, source, skillRef }) => {
        suppressPendingSkillNotice(botId, source, skillRef)
      },
      onSkillAmendmentChanged: ({ botId, action }) => {
        broadcastKnowledge(botId)
        broadcastSkillLibrary({
          reason: action === 'saved' ? 'skill-amendment-saved' : 'skill-amendment-removed',
          at: now(),
          affectedBotIds: [botId],
        })
      },
    })
    registerSkillScriptBotTools(sharedCatalog, {
      getDb: ensureDb,
      now,
    })
    registerAttachmentBotTools(sharedCatalog, {
      getDb: ensureDb,
      getHomeDir: (botId) => (botId ? botHomeDir(botId) : options.dataDir()),
      activeModelSupportsImages: (botId) => {
        if (!botId) return false
        return Boolean(resolvedLive.get(botId)?.handle.model?.images)
      },
      getPrepareImageForModel: prepareImageForBot,
      getStagedAttachmentCount: (botId) => resolvedLive.get(botId)?.stagedAttachments.length ?? 0,
      stageAttachments: (botId, staged, meta) => {
        const target = resolvedLive.get(botId)
        if (target && !target.disposed && (meta?.isSelf !== false || target.transcript.busy)) {
          target.stagedAttachments.push(...staged)
          return
        }
        for (const entry of staged) {
          if (entry.newlyCreated && entry.record) {
            broadcastAttachments(entry.record.botId)
            if (entry.record.kind === 'image') {
              runBackgroundImageDescriptions(
                entry.record.botId,
                [entry.record.id],
                target?.handle.model ?? null,
                prepareImageForBot(entry.record.botId),
              )
            } else {
              runBackgroundExtraction(entry.record.botId, entry.record)
            }
          }
        }
      },
      registerPathMedia: (botId, filePath, mimeType) =>
        mediaRegistry.registerPath(botId, filePath, mimeType),
      thumbnailGenerator: options.thumbnailGenerator,
      onAttachmentAdded: (attRecord) => {
        broadcastAttachments(attRecord.botId)
        const target = resolvedLive.get(attRecord.botId)
        if (attRecord.kind === 'image') {
          if (target && (target.transcript.busy || target.compacting)) {
            target.pendingImageDescriptions.push(attRecord.id)
          } else {
            runBackgroundImageDescriptions(
              attRecord.botId,
              [attRecord.id],
              target?.handle.model ?? null,
              prepareImageForBot(attRecord.botId),
            )
          }
        } else {
          runBackgroundExtraction(attRecord.botId, attRecord)
        }
      },
      onAttachmentDeleted: (deleted) => {
        abortExtraction(deleted.id)
        broadcastAttachments(deleted.botId)
      },
      now,
    })
    registerCommunicationBotTools(sharedCatalog, {
      dispatchMessage: dispatchBotMessage,
      respondToMessage: dispatchDirectResponse,
      postTeamMessage: dispatchTeamMessage,
      respondToTeamMessage: dispatchTeamResponse,
      readTeam: readTeamForTool,
      getTeamEvent: getTeamEventForTool,
      searchTeam: searchTeamForTool,
      notifyUser: deliverUserNotification,
    })
    registerTeamCardBotTools(sharedCatalog, { teamCards: teamCardsService })
    registerSubBotTools(sharedCatalog, {
      maxDepth: maxSubBotDepth,
      listBotTemplates: listBotTemplatesFromTool,
      createSubBot: createSubBotFromTool,
      updateBot: updateBotFromTool,
      getBot: getBotFromTool,
      getBotStatus: getSubBotStatusFromTool,
      listBots: listBotsFromTool,
      stopSubBot: stopSubBotFromTool,
    })
  }

  const activeAdminToolCalls = new Map<string, Set<AbortController>>()

  function trackInFlightAdminCall(botId: string, controller: AbortController): () => void {
    let bucket = activeAdminToolCalls.get(botId)
    if (!bucket) {
      bucket = new Set()
      activeAdminToolCalls.set(botId, bucket)
    }
    bucket.add(controller)
    return () => {
      const current = activeAdminToolCalls.get(botId)
      if (!current) return
      current.delete(controller)
      if (current.size === 0) activeAdminToolCalls.delete(botId)
    }
  }

  function abortInFlightAdminCalls(botId: string): void {
    const bucket = activeAdminToolCalls.get(botId)
    if (!bucket) return
    for (const controller of [...bucket]) {
      try {
        controller.abort(new Error('Admin access revoked.'))
      } catch {
        // Best-effort abort.
      }
    }
    activeAdminToolCalls.delete(botId)
  }

  async function setBotMcpServersAdminSafe(botId: string, mcpServers: string[]): Promise<BotSummary> {
    const store = ensureDb()
    const existing = store.getBot(botId)
    if (!existing) throw new Error(`Bot "${botId}" was not found.`)
    if (existing.backend !== 'pi') {
      throw new Error(
        `Bot "${existing.name}" (${existing.id}) uses backend "${existing.backend}". Per-bot MCP server assignments are only supported for Pi-backed bots.`,
      )
    }
    const normalized = normalizeBotMcpServerNames(mcpServers)
    const updated = store.updateBot(botId, {
      mcpServers: normalized,
      updatedAt: now(),
    })
    if (!updated) throw new Error(`Bot "${botId}" was not found.`)
    await reloadMcpForBots({ botIds: [botId] })
    const { models, defaultModel, cliHarnesses } = await currentModels()
    const summary = summaryOfRecord(updated, models, defaultModel, undefined, undefined, cliHarnesses)
    broadcastList()
    return summary
  }

  const adminBotToolsDeps: AdminBotToolsDeps = {
    isAdminBot: (botId) => Boolean(tryEnsureDb()?.getBot(botId)?.adminAccess),
    trackInFlightAdminCall,
    getBotTemplatesService: () => botTemplatesService,
    getCliAgentTemplatesService: () => options.getCliAgentTemplatesService?.() ?? null,
    getSkillLibraryService: () => skillLibraryService,
    getMcpService: () => options.mcp ?? null,
    getSecretsStore: () => options.secrets ?? null,
    getBotInfo: (botId) => {
      const rec = tryEnsureDb()?.getBot(botId)
      if (!rec) return null
      return {
        id: rec.id,
        name: rec.name,
        backend: rec.backend,
        parentBotId: rec.parentBotId,
        mcpServers: [...rec.mcpServers],
      }
    },
    listBotsInfo: () =>
      (tryEnsureDb()?.listBots() ?? []).map((rec) => ({
        id: rec.id,
        name: rec.name,
        backend: rec.backend,
        parentBotId: rec.parentBotId,
        mcpServers: [...rec.mcpServers],
      })),
    setBotMcpServers: setBotMcpServersAdminSafe,
  }

  if (options.toolCatalog) {
    registerAdminBotTools(options.toolCatalog, adminBotToolsDeps, { replace: true })
  }

  const botTemplatesService = createBotTemplatesService({
    getDb: () => tryEnsureDb(),
    isDegraded: () => Boolean(degradedState),
    listMcpServers: options.mcp ? () => options.mcp!.list({ probe: false }) : undefined,
    getTimezone: () => safeRoutineTimezone(userContext.timezone),
    eventBus: options.eventBus,
    onBotAssignmentsChanged: () => broadcastList(),
    now,
  })

  inboxConsumer = inboxQueues.consume<BotInboxItem>(
    BOT_INBOX_QUEUE_NAME,
    handleInboxConsumerMessage,
    {
      concurrency: 8,
      leaseMs: BOT_INBOX_LEASE_MS,
      maxAttempts: 5,
      autoExtendLease: true,
      getExcludedPartitions: () => getExcludedInboxPartitions(),
    },
  )
  if (ownsInboxQueues && !inboxQueues.isStarted()) {
    inboxQueues.start()
  }

  const skillLibraryService: SkillLibraryService = createSkillLibraryService({
    dataDir: options.dataDir,
    botHomeDir,
    ensureDb,
    tryEnsureDb,
    getDegradedInfo: () => (degradedState ? degradedInfoOf(degradedState) : null),
    now,
    platform: runtimePlatform,
    defaultExternalSkillsDir: options.defaultExternalSkillsDir,
    enableWatching: options.enableExternalSkillWatching,
    watcherDebounceMs: options.externalSkillWatcherDebounceMs,
    extractorBinary: options.extractorBinary,
    extractorTimeoutMs: options.extractorTimeoutMs,
    thumbnailGenerator: options.thumbnailGenerator,
    refreshBotsAgentsMd: async (botIds) => {
      if (closed || !db || botIds.length === 0) return
      const store = db
      for (const botId of botIds) {
        if (closed || !db || deletingBots.has(botId)) continue
        const rec = store.getBot(botId)
        if (rec) await syncBotAgentsMd(rec, store)
      }
    },
    broadcastKnowledge,
    broadcastAttachments,
    broadcastSkillLibrary,
    recordActivity,
    trackBackgroundTask: (promise, scopeKey) => {
      trackBackgroundTask(promise, scopeKey)
    },
    onBotAttachmentAdded: (botId, attRecord) => {
      if (attRecord.kind === 'image') {
        const target = resolvedLive.get(botId)
        const prepareImage = target?.handle.prepareImageForModel
          ? (filePath: string) => target.handle.prepareImageForModel!(filePath)
          : undefined
        runBackgroundImageDescriptions(botId, [attRecord.id], target?.handle.model ?? null, prepareImage)
      } else {
        runBackgroundExtraction(botId, attRecord)
      }
    },
    getCliAgentTemplateSkillImpact: (skillId) =>
      options.getCliAgentTemplatesService?.()?.findTemplatesUsingLibrarySkill(skillId) ?? [],
    getBotTemplateSkillImpact: (skillId) => botTemplatesService.findTemplatesUsingLibrarySkill(skillId),
  })

  const startupRefresh = skillLibraryService
    .startupInit()
    .catch((error: unknown) => {
      log.warn('startup skill library init failed', { error })
    })
    .then(() => refreshAllAgentsMd())
    .catch((error: unknown) => {
      log.warn('startup AGENTS.md refresh failed', { error })
    })
    .then(async () => {
      teamCardRemindersService.reconcileOnStartup()
      await reconcileTeamCardNotifications()
    })
    .catch((error: unknown) => {
      log.warn('startup team card notification reconciliation failed', { error })
    })

  return {
    api,
    botTemplates: botTemplatesService,
    ready: startupRefresh,
    refreshAgentsMd: () => startupRefresh.then(() => refreshAllAgentsMd()),
    reloadMcpForBots,
    getBotContext(botId: string): { botId: string; botName: string; homeDir: string } | null {
      const trimmed = botId.trim()
      if (!trimmed) return null
      try {
        const record = ensureDb().getBot(trimmed)
        if (!record) return null
        return { botId: record.id, botName: record.name, homeDir: botHomeDir(record.id) }
      } catch {
        return null
      }
    },
    getActiveTurnLineage(botId: string): BotTurnLineage | null {
      const trimmed = botId.trim()
      if (!trimmed) return null
      const live = resolvedLive.get(trimmed)
      if (!live || live.disposed || !live.activeLineage) return null
      return { ...live.activeLineage }
    },
    deliverBackgroundJobWake,
    deliverCliAgentWatchWake,
    deliverRoutineTrigger,
    hasQueuedRoutinePrompt,
    hasPendingRoutineRun,
    cancelQueuedRoutinePrompts,
    getDb: () => tryEnsureDb(),
    isDegraded: () => Boolean(degradedState),
    loadManagedLibrarySkillForTemplate: (skillId: number) => {
      if (degradedState) return null
      const store = tryEnsureDb()
      if (!store) return null
      const row = store.skillLibrary.getProfileSkill(skillId)
      if (!row) return null
      const attachments = store.skillLibrary.listProfileAttachments(row.id).map((att) => ({
        id: att.id,
        originalName: att.originalName,
        storedPath: att.storedPath,
        sizeBytes: att.sizeBytes,
        contentHash: att.contentHash,
        isScript: isSkillScriptFilename(att.originalName),
      }))
      return {
        id: row.id,
        name: row.name,
        description: row.description,
        content: row.content,
        attachments,
      }
    },
    broadcastList,
    getLiveTargetState(botId: string): {
      busy: boolean
      waitingApproval: boolean
      activeWaitTaskIds: ReadonlySet<string>
      activeTurnId: string | null
    } | null {
      const live = resolvedLive.get(botId.trim())
      if (!live || live.disposed) return null
      return {
        busy: Boolean(live.transcript.busy || live.compacting || live.handle.isStreaming),
        waitingApproval: hasPendingApproval(live.transcript),
        activeWaitTaskIds: new Set(live.activeWaitTaskIds),
        activeTurnId: live.activeLineage?.turnId ?? null,
      }
    },
    isInboxItemQueued,
    cancelWaitTarget,
    reconcileWaitTasksOnStartup,
    reconcileTeamCardNotifications,
    reconcileTeamCardReminders: (opts?: { startup?: boolean }) =>
      teamCardRemindersService.reconcileNow(opts),
    getUserContext: () => ({ ...userContext }),
    getMessageCollapseMaxLines: () => botsSettings.messageCollapseMaxLines,
    getActiveShellTool: activeShellTool,
    handleMediaRequest(request: Request): Promise<Response> {
      return handleBotMediaRequest(request, {
        getDb: () => tryEnsureDb(),
        getHomeDir: (botId) => botHomeDir(botId),
        getDataDir: () => options.dataDir(),
        mediaRegistry,
        thumbnailGenerator: options.thumbnailGenerator,
        onThumbnailGenerated: (botId) => broadcastAttachments(botId),
      })
    },
    listPersistedAiExchangeSummaries(botId?: string): BotAiExchangeSummary[] {
      const store = tryEnsureDb()
      if (!store) return []
      try {
        return store.listAiExchangeSummaries({ botId })
      } catch (error) {
        log.warn('failed to list persisted bot AI exchange summaries', { botId, error })
        return []
      }
    },
    clearPersistedAiExchanges(botId?: string): number {
      const store = tryEnsureDb()
      if (!store) return 0
      try {
        return store.clearAiExchanges(botId)
      } catch (error) {
        log.warn('failed to clear persisted bot AI exchanges', { botId, error })
        return 0
      }
    },
    getLiveSessionStats(): BotsLiveSessionStats {
      return {
        activeCount: resolvedLive.size,
        pendingCount: liveSessions.size,
        maxLiveSessions,
        liveTranscriptWindowLimit,
        idleSessionDisposeMs,
        sessions: [...resolvedLive.values()].map((s) => ({
          botId: s.botId,
          transcriptItemCount: s.transcript.items.length,
          rowIdMapSize: s.rowIdByKey.size,
          busy: s.transcript.busy,
          compacting: s.compacting,
          lastActivityAt: s.lastActivityAt,
          idleCompactionAnchorAt: s.idleCompactionAnchorAt,
          lastAccessedAt: s.lastAccessedAt,
          idleSinceAt: s.idleSinceAt,
        })),
      }
    },
    locks,
    async syncSettings(ai: AiSettings) {
      aiSettings = ai
      if (closed) return
      const nextShellTool = activeShellTool()
      const store = db
      for (const live of resolvedLive.values()) {
        if (live.disposed) continue
        if (live.transcript.busy || live.compacting || live.handle.isStreaming) {
          live.pendingShellTool = nextShellTool
          continue
        }
        const record = store?.getBot(live.botId)
        await live.handle.syncModel(record?.model ?? aiSettings?.defaultModel ?? null).catch(() => undefined)
        if (live.disposed) continue
        if (!record?.reasoningEffort) {
          live.handle.syncReasoningEffort?.(defaultReasoningEffort())
        }
        live.pendingShellTool = null
        live.registry.setActiveShellTool(nextShellTool)
        live.handle.syncShellTool?.(nextShellTool)
      }
      await unblockAndDrainInbox()
      broadcastList()
    },
    syncBotsSettings(next: BotsSettings) {
      const prevCollapseMaxLines = botsSettings.messageCollapseMaxLines
      botsSettings = normalizeBotsSettings(next)
      communicationGuard.setMaxHops(botsSettings.messageMaxHops)
      if (closed) return
      if (botsSettings.messageCollapseMaxLines !== prevCollapseMaxLines) {
        options.eventBus?.publish('bot.settings', {
          messageCollapseMaxLines: botsSettings.messageCollapseMaxLines,
        })
      }
      const store = db
      for (const live of resolvedLive.values()) {
        if (live.disposed) continue
        if (
          isSessionBusyOrManual(live) ||
          live.pendingSteers.length > 0 ||
          getDurableQueuedCount(live.botId) > 0
        ) {
          continue
        }
        if (botsSettings.proactiveIdleCompact && botsSettings.resumeCompactIdleMs > 0) {
          const record = store?.getBot(live.botId)
          if (record) armIdleTimer(live.botId, record, live)
        } else {
          clearIdleTimer(live.botId)
        }
        armIdleDisposeTimer(live.botId, live)
      }
    },
    syncNotificationCategories(next: Partial<NotificationCategorySettings>) {
      notificationCategories = normalizeNotificationCategorySettings(next, notificationCategories)
    },
    async syncUserContext(next: Partial<UserContextSettings>) {
      const normalized = normalizeUserContextSettings(next, userContext)
      if (
        normalized.name === userContext.name &&
        normalized.timezone === userContext.timezone &&
        normalized.aboutMe === userContext.aboutMe
      ) {
        return
      }
      const timezoneChanged = normalized.timezone !== userContext.timezone
      userContext = normalized
      if (closed) return
      if (timezoneChanged) {
        options.getRoutineService?.()?.onTimezoneChanged(normalized.timezone)
        teamCardRemindersService.onTimezoneChanged(normalized.timezone)
      }
      await startupRefresh
      if (closed) return
      await refreshAllAgentsMd()
    },
    shutdown(): Promise<void> {
      if (shutdownPromise) return shutdownPromise
      botEventCoalescer.flush()
      botEventCoalescer.clearAll()
      closed = true
      teamCardRemindersService.stop()
      skillLibraryService.close()
      if (metricsPruneTimer !== null) {
        clearInterval(metricsPruneTimer)
        metricsPruneTimer = null
      }
      const stopConsumerPromise = inboxConsumer
        ? (() => {
            const consumer = inboxConsumer
            inboxConsumer = null
            return consumer.stop({ waitForInFlight: false, releaseInFlight: true }).catch(() => undefined)
          })()
        : Promise.resolve()
      for (const timer of idleTimers.values()) clearTimeout(timer)
      idleTimers.clear()
      for (const timer of idleDisposeTimers.values()) clearTimeout(timer)
      idleDisposeTimers.clear()
      compactionAttemptedAnchorByBot.clear()
      pendingCacheMarkersByBot.clear()
      for (const controller of activeExtractions.values()) controller.abort()
      activeExtractions.clear()
      for (const pending of [...approvals.values()]) pending.resolve('deny')
      approvals.clear()

      const pendingSessionPromises = [...liveSessions.values()]
      const pendingAgentsMdPromises = [...agentsMdLocks.values()]
      const pendingDeletePromises = [...deletingBots.values()]
      const abortPromises: Array<Promise<void>> = []

      for (const live of resolvedLive.values()) {
        live.runToken++
        // Graceful shutdown preserves pending durable `bot.inbox` items and releases any
        // active steer claims back to `queued` so they survive and resume on next startup.
        const activeSteers = live.pendingSteers.splice(0)
        for (const steer of activeSteers) {
          stopSteerHeartbeat(steer)
          try {
            inboxQueues.releaseClaim<BotInboxItem>(steer.inboxId, {
              claimedBy: steer.claimedBy,
              decrementAttempt: true,
              availableAt: steer.originalAvailableAt,
              payload: { ...steer.item, steering: false },
            })
          } catch {
            // If `queues.shutdown()` already ran, it released all service-owned claims.
          }
        }
        live.stagedAttachments.length = 0
        live.handle.clearQueue?.()
        live.disposed = true
        live.unsubscribe()
        abortPromises.push(abortHandle(live.handle))
        live.handle.dispose()
      }
      resolvedLive.clear()
      liveSessions.clear()
      dispatchingBots.clear()
      currentlyDispatchingInboxIds.clear()
      blockedBots.clear()
      mediaRegistry.clearAll()
      activeHashBackfills.clear()
      communicationGuard.reset()
      if (ownsInboxQueues) {
        try {
          internalQueues?.shutdown()
        } catch {
          // Ignore shutdown errors.
        }
        internalQueues = null
        try {
          internalOpengitDb?.close()
        } catch {
          // Ignore close errors.
        }
        internalOpengitDb = null
      }
      if (ownsLocks) {
        try {
          locks.dispose()
        } catch {
          // Ignore lock service disposal errors.
        }
      }
      try {
        db?.close()
      } catch {
        // Ignore close errors during shutdown.
      }
      db = null

      shutdownPromise = (async () => {
        await Promise.allSettled([
          startupRefresh,
          stopConsumerPromise,
          mcpBridge.close().catch(() => undefined),
          ...abortPromises,
          ...pendingDeletePromises,
          ...pendingAgentsMdPromises,
          ...pendingSessionPromises.map((p) =>
            p
              .then(async (started) => {
                if (started && !started.disposed) {
                  started.runToken++
                  started.disposed = true
                  started.unsubscribe()
                  await abortHandle(started.handle)
                  started.handle.dispose()
                }
              })
              .catch(() => undefined),
          ),
        ])
        for (let pass = 0; pass < 8; pass++) {
          const remaining: Array<Promise<unknown>> = [
            ...backgroundTasks,
            ...agentsMdLocks.values(),
            ...liveSessions.values(),
          ]
          if (remaining.length === 0) break
          await Promise.allSettled(remaining)
        }
      })()
      return shutdownPromise
    },
  }
}
