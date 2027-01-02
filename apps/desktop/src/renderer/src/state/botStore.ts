/**
 * Zustand store for profile-scoped Bots: list state, unread badges, active
 * pane/bot selection, live transcript streaming, per-bot drafts, and pending
 * message quotes.
 */
import { create } from 'zustand'
import type { BotSubView } from '@shared/botsWindow'
import {
  applyAgentChatEvents,
  EMPTY_TRANSCRIPT,
  type AgentApproval,
  type AgentAttachment,
  type AgentChatEvent,
  type AgentModelInfo,
  type AgentTranscript,
} from '@shared/agentChat'
import {
  applyLiveEventsToPaginationState,
  collectReferencedAttachmentIds,
  defaultBotBuiltinGroupCollapseState,
  initialBotTranscriptPaginationState,
  isBuiltinBotGroupId,
  mergeOlderTranscriptPageState,
  prependOlderTranscriptItems,
  resolveBotRootParentId,
  sortBotGroups,
  sortBotSummariesForList,
  transcriptHasMessageId,
  type BotAttachmentRecord,
  type BotBuiltinGroupCollapseState,
  type BotTeamCardsLiveEventPayload,
  type BotTeamDetail,
  type BotTeamEventFilter,
  type BotTeamLiveEventPayload,
  type BotTeamQueryOptions,
  type BotCliHarnessInfo,
  type BotConversationClearedEvent,
  type BotDetail,
  type BotDetailCounts,
  type BotGroup,
  type BotKnowledgeItem,
  type BotMemoryTagItem,
  type BotMessagePin,
  type BotSkillInclusionItem,
  type BotSkillInclusionMode,
  type BotSummary,
  type BotTaskCancelResult,
  type BotTasksChangedPayload,
  type BotTaskSummary,
  type BotToolOutputDetail,
  type BotTranscriptPaginationState,
  type BotsDatabaseDegradedInfo,
  type CopyBotSkillToLibraryResult,
  type CreateBotInput,
  type DeleteLibrarySkillResult,
  type DuplicateLibrarySkillToBotResult,
  type ExternalSkillSourceRecord,
  type ExternalSkillSourceRescanResult,
  type MessageQuote,
  type RemoveBotSkillAmendmentResult,
  type SaveBotMemoryInput,
  type SaveBotMemoryResult,
  type SaveBotSkillInput,
  type SaveLibrarySkillInput,
  type SaveLibrarySkillResult,
  type SetBotAvatarImageInput,
  type SetSkillIncludeAllResult,
  type SharedSkillSourceKind,
  type SkillLibraryChangedEvent,
  type SkillLibraryListResult,
  type SubBotEntryOrigin,
  type UpdateBotInput,
} from '@shared/bots'
import type {
  BotRoutine,
  BotRoutinesChangedPayload,
} from '@shared/routines'
import { clampReasoningEffort, DEFAULT_AI_REASONING_EFFORT, modelReasoningLevels } from '@shared/settings'
import type { AiModelRef, AiReasoningEffort } from '@shared/types'
import { api, errorMessage } from '@renderer/api/client'
import { createStreamEventBatcher } from '@renderer/components/chat/streamEventBatcher'
import { toast } from '@renderer/state/uiStore'

export interface BotStoreState {
  activeBotId: string | null
  bots: BotSummary[]
  groups: BotGroup[]
  builtinGroupCollapsed: BotBuiltinGroupCollapseState
  loaded: boolean
  loading: boolean
  error: string | null
  degraded: BotsDatabaseDegradedInfo | null
  models: AgentModelInfo[]
  defaultModel: AgentModelInfo | null
  defaultReasoningEffort: AiReasoningEffort
  cliHarnesses: BotCliHarnessInfo[]
  /** Hydrated & live-updated transcripts keyed by `botId`. */
  transcripts: Record<string, AgentTranscript>
  /** Keyset pagination state for each opened bot's loaded transcript window. */
  transcriptPagination: Record<string, BotTranscriptPaginationState>
  /** Resolved effective model per opened bot. */
  botModels: Record<string, AgentModelInfo | null>
  /** Effective reasoning effort per opened bot. */
  botReasoningEfforts: Record<string, AiReasoningEffort>
  loadingBotId: string | null
  /** Pending quote attached to each bot's composer. */
  pendingQuotes: Record<string, MessageQuote | null>
  /** Unsent composer drafts keyed by `botId`. */
  drafts: Record<string, string>
  /** Durable attachment records keyed by `botId`. */
  attachmentsByBot: Record<string, BotAttachmentRecord[]>
  /** Tracks which bots have loaded attachment metadata at least once. */
  attachmentsLoadedByBot: Record<string, boolean>
  attachmentsLoadingByBot: Record<string, boolean>
  attachmentsErrorByBot: Record<string, string | null>
  /** Lightweight metadata for attachment IDs referenced by loaded transcript pages (`null` = known deleted). */
  referencedAttachmentsByBot: Record<string, Record<string, BotAttachmentRecord | null>>
  /** Saved knowledge entries (rules, skills, and memories) keyed by `botId`. */
  knowledgeByBot: Record<string, BotKnowledgeItem[]>
  /** Memory tags keyed by `botId` (synchronized alongside knowledge). */
  memoryTagsByBot: Record<string, BotMemoryTagItem[]>
  /** Tracks which bots have loaded knowledge at least once. */
  knowledgeLoadedByBot: Record<string, boolean>
  knowledgeLoadingByBot: Record<string, boolean>
  knowledgeErrorByBot: Record<string, string | null>
  /** Pinned chat messages keyed by `botId` (ordered newest-pinned first). */
  pinsByBot: Record<string, BotMessagePin[]>
  /** Tracks which bots have loaded pinned messages at least once. */
  pinsLoadedByBot: Record<string, boolean>
  pinsLoadingByBot: Record<string, boolean>
  pinsErrorByBot: Record<string, string | null>
  /** Newest pinned message preview per bot for rendering the compact pinned bar before loading all pins. */
  latestPinByBot: Record<string, BotMessagePin | null>
  /** Pinned entries for messages present in loaded transcript pages (before the full pin list is loaded). */
  referencedPinsByBot: Record<string, Record<number, BotMessagePin>>
  /** Scheduled routines keyed by `botId`. */
  routinesByBot: Record<string, BotRoutine[]>
  /** Tracks which bots have loaded routines at least once. */
  routinesLoadedByBot: Record<string, boolean>
  routinesLoadingByBot: Record<string, boolean>
  routinesErrorByBot: Record<string, string | null>
  /** Unified tasks keyed by `botId`. */
  tasksByBot: Record<string, BotTaskSummary[]>
  tasksLoadedByBot: Record<string, boolean>
  tasksLoadingByBot: Record<string, boolean>
  tasksErrorByBot: Record<string, string | null>
  /** Lightweight sub-view counts hydrated from slim `BotDetail` payloads and kept in sync on mutations/events. */
  countsByBot: Record<string, BotDetailCounts>
  /** On-demand full tool call inputs/outputs keyed by `botId -> messageId`. */
  toolOutputsByBot: Record<string, Record<number, BotToolOutputDetail>>
  /** Loaded flat team details keyed by `teamId` (leader bot ID). */
  teamsById: Record<string, BotTeamDetail>
  teamLoadingById: Record<string, boolean>
  teamErrorById: Record<string, string | null>
  /** Active UI filter/search per team so live events only append when matching. */
  teamQueryById: Record<string, { filter: BotTeamEventFilter; query: string }>
  /** Highest team `seq` seen by the user in Desktop UI (for activity indicator dots). */
  teamLastViewedSeqById: Record<string, number>
  /** Monotonic invalidation revision counter per team for live Team Cards sync. */
  teamCardsRevisionByTeam: Record<string, number>
  /** Last observed Team Cards live event per team. */
  teamCardsLastEventByTeam: Record<string, BotTeamCardsLiveEventPayload>
  /** Timestamp of the most recent destructive New conversation clear per bot (for transient UI reset/empty state). */
  conversationClearedAtByBot: Record<string, number>
  /** Optional sub-view to activate immediately upon opening a bot (e.g. from root row Team/Members buttons or CLI terminal). */
  pendingSubView: BotSubView | null
  /** Optional message/notification deep-link target to scroll/highlight/auto-expand once bot chat opens. */
  pendingJumpTarget: { botId: string; messageId?: string; notificationId?: string } | null
  /** Optional team board/card deep-link target to open once Boards sub-view mounts. */
  pendingBoardTarget: { teamId: string; boardId?: string; cardId?: string } | null
  /** Session-local expanded top-level parent bot IDs for sub-bot groups in the main Bots list (never persisted). */
  expandedParentIds: Record<string, true>
  /** Session-local navigation origin when opening a sub-bot ('list' vs 'members', defaulting to 'members'). */
  subBotEntryOrigin: SubBotEntryOrigin
  /** Profile-level Skill Library view state & cached payload. */
  skillLibraryOpen: boolean
  skillLibrarySelectedRef: { source: SharedSkillSourceKind; id: string } | null
  skillLibrary: SkillLibraryListResult | null
  skillLibraryLoaded: boolean
  skillLibraryLoading: boolean
  skillLibraryError: string | null
  skillLibraryRevision: number
  /** Per-bot shared skill inclusions keyed by `botId`. */
  skillInclusionsByBot: Record<string, BotSkillInclusionItem[]>
  skillInclusionsLoadedByBot: Record<string, boolean>
  skillInclusionsLoadingByBot: Record<string, boolean>
  skillInclusionsErrorByBot: Record<string, string | null>

  hydrate: () => Promise<void>
  openBot: (
    botId: string,
    options?: {
      subView?: BotSubView
      origin?: SubBotEntryOrigin
      messageId?: string
      notificationId?: string
      boardId?: string
      cardId?: string
    },
  ) => Promise<BotDetail | null>
  toggleParentExpanded: (parentId: string) => void
  ensureParentExpandedForBot: (botId: string) => void
  consumePendingSubView: () => BotSubView | null
  consumePendingJumpTarget: (botId: string) => { messageId?: string; notificationId?: string } | null
  consumePendingBoardTarget: (teamId: string) => { boardId?: string; cardId?: string } | null
  loadTeam: (
    teamId: string,
    options?: BotTeamQueryOptions & { appendOlder?: boolean },
  ) => Promise<BotTeamDetail | null>
  markTeamViewed: (teamId: string, seq?: number) => void
  observeTeamEvent: (payload: BotTeamLiveEventPayload) => void
  observeTeamCardsEvent: (payload: BotTeamCardsLiveEventPayload) => void
  loadOlderMessages: (botId: string) => Promise<boolean>
  loadMessagesAround: (botId: string, messageId: number) => Promise<boolean>
  loadLatestMessages: (botId: string, options?: { silent?: boolean }) => Promise<boolean>
  showList: () => void
  syncBots: (payload: {
    bots: BotSummary[]
    groups?: BotGroup[]
    builtinGroupCollapsed?: BotBuiltinGroupCollapseState
    models?: AgentModelInfo[]
    defaultModel?: AgentModelInfo | null
    defaultReasoningEffort?: AiReasoningEffort
    cliHarnesses?: BotCliHarnessInfo[]
    degraded?: BotsDatabaseDegradedInfo | null
  }) => void
  observeEvent: (botId: string, event: AgentChatEvent) => void
  observeConversationCleared: (payload: BotConversationClearedEvent) => void
  createBot: (input: CreateBotInput) => Promise<BotSummary>
  updateBot: (botId: string, patch: UpdateBotInput) => Promise<BotSummary>
  setBotAvatarImage: (botId: string, input: SetBotAvatarImageInput) => Promise<BotSummary>
  removeBotAvatarImage: (botId: string) => Promise<BotSummary>
  setBotPinned: (botId: string, pinned: boolean) => Promise<BotSummary | null>
  setBotAdminAccess: (botId: string, adminAccess: boolean) => Promise<BotSummary | null>
  setBotDisabled: (botId: string, disabled: boolean) => Promise<BotSummary | null>
  createGroup: (name?: string) => Promise<BotGroup | null>
  renameGroup: (groupId: string, name: string) => Promise<BotGroup | null>
  deleteGroup: (groupId: string) => Promise<boolean>
  reorderGroups: (orderedIds: string[]) => Promise<BotGroup[] | null>
  setGroupCollapsed: (groupId: string, collapsed: boolean) => Promise<boolean>
  setBotGroup: (botId: string, groupId: string | null, options?: { unpin?: boolean }) => Promise<BotSummary | null>
  deleteBot: (botId: string) => Promise<void>
  sendPrompt: (botId: string, text: string, attachments?: AgentAttachment[]) => Promise<boolean>
  steerQueuedMessage: (botId: string, queueId: string) => Promise<void>
  removeQueuedMessage: (botId: string, queueId: string) => Promise<void>
  loadBotAttachments: (botId: string, options?: { force?: boolean }) => Promise<BotAttachmentRecord[]>
  syncBotAttachments: (payload: { botId: string; attachments: BotAttachmentRecord[]; totalSizeBytes?: number }) => void
  deleteBotAttachment: (botId: string, attachmentId: string) => Promise<boolean>
  loadBotKnowledge: (botId: string, options?: { force?: boolean }) => Promise<BotKnowledgeItem[]>
  syncBotKnowledge: (payload: { botId: string; items: BotKnowledgeItem[]; memoryTags?: BotMemoryTagItem[] }) => void
  saveBotSkill: (botId: string, input: SaveBotSkillInput) => Promise<BotKnowledgeItem>
  saveBotMemory: (botId: string, input: SaveBotMemoryInput) => Promise<SaveBotMemoryResult>
  loadBotMemoryTags: (botId: string) => Promise<BotMemoryTagItem[]>
  createBotMemoryTag: (botId: string, name: string) => Promise<{ tag: BotMemoryTagItem; created: boolean }>
  renameBotMemoryTag: (
    botId: string,
    tagId: number,
    newName: string,
  ) => Promise<{ tag: BotMemoryTagItem; previousName: string; updated: boolean }>
  deleteBotMemoryTag: (botId: string, tagId: number) => Promise<boolean>
  assignBotMemoryTag: (
    botId: string,
    memoryId: number,
    tagId: number,
  ) => Promise<{ memory: BotKnowledgeItem; tag: BotMemoryTagItem; added: boolean }>
  removeBotMemoryTag: (
    botId: string,
    memoryId: number,
    tagId: number,
  ) => Promise<{ memory: BotKnowledgeItem; tag: BotMemoryTagItem; removed: boolean }>
  deleteBotKnowledge: (botId: string, id: number) => Promise<boolean>
  openSkillLibrary: (ref?: { source: SharedSkillSourceKind; id: string } | null) => void
  closeSkillLibrary: () => void
  loadSkillLibrary: (options?: { force?: boolean }) => Promise<SkillLibraryListResult | null>
  observeSkillLibraryChanged: (payload: SkillLibraryChangedEvent) => void
  loadBotSkillInclusions: (botId: string, options?: { force?: boolean }) => Promise<BotSkillInclusionItem[]>
  setBotSkillInclusion: (
    botId: string,
    ref: { source: SharedSkillSourceKind; id: string },
    mode: BotSkillInclusionMode,
  ) => Promise<BotSkillInclusionItem[]>
  saveLibrarySkill: (input: SaveLibrarySkillInput) => Promise<SaveLibrarySkillResult>
  setLibrarySkillIncludeInAllBots: (
    ref: { source: SharedSkillSourceKind; id: string },
    includeInAllBots: boolean,
  ) => Promise<SetSkillIncludeAllResult>
  deleteLibrarySkill: (id: number) => Promise<DeleteLibrarySkillResult>
  copyBotSkillToLibrary: (
    botId: string,
    knowledgeId: number,
    options?: { name?: string },
  ) => Promise<CopyBotSkillToLibraryResult>
  duplicateLibrarySkillToBot: (
    botId: string,
    librarySkillId: number,
    options?: { name?: string },
  ) => Promise<DuplicateLibrarySkillToBotResult>
  removeBotSkillAmendment: (botId: string, librarySkillId: number) => Promise<RemoveBotSkillAmendmentResult>
  addExternalSkillSource: (input: { rootPath: string; label?: string }) => Promise<ExternalSkillSourceRecord>
  setExternalSkillSourceEnabled: (sourceId: string, enabled: boolean) => Promise<ExternalSkillSourceRecord>
  removeExternalSkillSource: (sourceId: string) => Promise<boolean>
  rescanExternalSkillSources: (sourceId?: string) => Promise<ExternalSkillSourceRescanResult>
  loadBotPins: (botId: string, options?: { force?: boolean }) => Promise<BotMessagePin[]>
  syncBotPins: (payload: { botId: string; pins: BotMessagePin[] }) => void
  setMessagePinned: (botId: string, messageId: number, pinned: boolean) => Promise<BotMessagePin[] | null>
  loadBotRoutines: (botId: string, options?: { force?: boolean }) => Promise<BotRoutine[]>
  syncBotRoutines: (payload: BotRoutinesChangedPayload) => void
  setBotRoutineEnabled: (botId: string, routineId: string, enabled: boolean) => Promise<BotRoutine | null>
  deleteBotRoutine: (botId: string, routineId: string) => Promise<boolean>
  runBotRoutineNow: (botId: string, routineId: string) => Promise<boolean>
  loadToolOutput: (botId: string, messageId: number) => Promise<BotToolOutputDetail | null>
  abortBot: (botId: string) => Promise<void>
  compactBot: (botId: string, customInstructions?: string) => Promise<boolean>
  newConversation: (botId: string) => Promise<boolean>
  setBotModel: (botId: string, model: AiModelRef | null) => Promise<void>
  setBotReasoningEffort: (botId: string, effort: AiReasoningEffort | null) => Promise<void>
  setBotShowThinkingAndTools: (botId: string, show: boolean) => Promise<void>
  answerApproval: (requestId: string, answer: AgentApproval) => Promise<void>
  setPendingQuote: (botId: string, quote: MessageQuote | null) => void
  setDraft: (botId: string, text: string) => void
  loadBotTasks: (botId: string, opts?: { force?: boolean }) => Promise<BotTaskSummary[]>
  syncBotTasks: (payload: BotTasksChangedPayload) => void
  cancelBotTask: (botId: string, taskId: string) => Promise<BotTaskCancelResult>
  reset: () => void
}

const INITIAL_STATE = {
  activeBotId: null as string | null,
  bots: [] as BotSummary[],
  groups: [] as BotGroup[],
  builtinGroupCollapsed: defaultBotBuiltinGroupCollapseState(),
  loaded: false,
  loading: false,
  error: null as string | null,
  degraded: null as BotsDatabaseDegradedInfo | null,
  models: [] as AgentModelInfo[],
  defaultModel: null as AgentModelInfo | null,
  defaultReasoningEffort: DEFAULT_AI_REASONING_EFFORT as AiReasoningEffort,
  cliHarnesses: [] as BotCliHarnessInfo[],
  transcripts: {} as Record<string, AgentTranscript>,
  transcriptPagination: {} as Record<string, BotTranscriptPaginationState>,
  botModels: {} as Record<string, AgentModelInfo | null>,
  botReasoningEfforts: {} as Record<string, AiReasoningEffort>,
  loadingBotId: null as string | null,
  pendingQuotes: {} as Record<string, MessageQuote | null>,
  drafts: {} as Record<string, string>,
  attachmentsByBot: {} as Record<string, BotAttachmentRecord[]>,
  attachmentsLoadedByBot: {} as Record<string, boolean>,
  attachmentsLoadingByBot: {} as Record<string, boolean>,
  attachmentsErrorByBot: {} as Record<string, string | null>,
  referencedAttachmentsByBot: {} as Record<string, Record<string, BotAttachmentRecord | null>>,
  knowledgeByBot: {} as Record<string, BotKnowledgeItem[]>,
  memoryTagsByBot: {} as Record<string, BotMemoryTagItem[]>,
  knowledgeLoadedByBot: {} as Record<string, boolean>,
  knowledgeLoadingByBot: {} as Record<string, boolean>,
  knowledgeErrorByBot: {} as Record<string, string | null>,
  pinsByBot: {} as Record<string, BotMessagePin[]>,
  pinsLoadedByBot: {} as Record<string, boolean>,
  pinsLoadingByBot: {} as Record<string, boolean>,
  pinsErrorByBot: {} as Record<string, string | null>,
  latestPinByBot: {} as Record<string, BotMessagePin | null>,
  referencedPinsByBot: {} as Record<string, Record<number, BotMessagePin>>,
  routinesByBot: {} as Record<string, BotRoutine[]>,
  routinesLoadedByBot: {} as Record<string, boolean>,
  routinesLoadingByBot: {} as Record<string, boolean>,
  routinesErrorByBot: {} as Record<string, string | null>,
  tasksByBot: {} as Record<string, BotTaskSummary[]>,
  tasksLoadedByBot: {} as Record<string, boolean>,
  tasksLoadingByBot: {} as Record<string, boolean>,
  tasksErrorByBot: {} as Record<string, string | null>,
  countsByBot: {} as Record<string, BotDetailCounts>,
  toolOutputsByBot: {} as Record<string, Record<number, BotToolOutputDetail>>,
  teamsById: {} as Record<string, BotTeamDetail>,
  teamLoadingById: {} as Record<string, boolean>,
  teamErrorById: {} as Record<string, string | null>,
  teamQueryById: {} as Record<string, { filter: BotTeamEventFilter; query: string }>,
  teamLastViewedSeqById: {} as Record<string, number>,
  teamCardsRevisionByTeam: {} as Record<string, number>,
  teamCardsLastEventByTeam: {} as Record<string, BotTeamCardsLiveEventPayload>,
  conversationClearedAtByBot: {} as Record<string, number>,
  pendingSubView: null as BotSubView | null,
  pendingJumpTarget: null as { botId: string; messageId?: string; notificationId?: string } | null,
  pendingBoardTarget: null as { teamId: string; boardId?: string; cardId?: string } | null,
  expandedParentIds: {} as Record<string, true>,
  subBotEntryOrigin: 'members' as SubBotEntryOrigin,
  skillLibraryOpen: false,
  skillLibrarySelectedRef: null as { source: SharedSkillSourceKind; id: string } | null,
  skillLibrary: null as SkillLibraryListResult | null,
  skillLibraryLoaded: false,
  skillLibraryLoading: false,
  skillLibraryError: null as string | null,
  skillLibraryRevision: 0,
  skillInclusionsByBot: {} as Record<string, BotSkillInclusionItem[]>,
  skillInclusionsLoadedByBot: {} as Record<string, boolean>,
  skillInclusionsLoadingByBot: {} as Record<string, boolean>,
  skillInclusionsErrorByBot: {} as Record<string, string | null>,
}

const EMPTY_COUNTS: BotDetailCounts = { attachments: 0, knowledge: 0, pins: 0, routines: 0, workflows: 0, activeTasks: 0 }

function mergeReferencedAttachments(
  existing: Record<string, BotAttachmentRecord | null> | undefined,
  items: AgentTranscript['items'],
  queued: AgentTranscript['queued'],
  referenced: readonly BotAttachmentRecord[] | undefined,
): Record<string, BotAttachmentRecord | null> {
  const next: Record<string, BotAttachmentRecord | null> = { ...(existing ?? {}) }
  const refIds = collectReferencedAttachmentIds(items, queued)
  if (referenced !== undefined) {
    const byId = new Map(referenced.map((rec) => [rec.id, rec]))
    for (const id of refIds) {
      next[id] = byId.get(id) ?? null
    }
    for (const rec of referenced) {
      next[rec.id] = rec
    }
  }
  return next
}

function indexReferencedPins(referenced: readonly BotMessagePin[] | undefined): Record<number, BotMessagePin> {
  const next: Record<number, BotMessagePin> = {}
  if (!referenced?.length) return next
  for (const pin of referenced) {
    next[pin.messageId] = pin
  }
  return next
}

function mergeReferencedPins(
  existing: Record<number, BotMessagePin> | undefined,
  referenced: readonly BotMessagePin[] | undefined,
): Record<number, BotMessagePin> {
  if (!referenced?.length) return existing ?? {}
  const next: Record<number, BotMessagePin> = { ...(existing ?? {}) }
  for (const pin of referenced) {
    next[pin.messageId] = pin
  }
  return next
}

export const useBots = create<BotStoreState>()((set, get) => {
  const paginationGeneration = new Map<string, number>()
  let lastAutoExpandedActiveBotId: string | null = null
  const computeNextExpandedForActive = (
    current: Record<string, true>,
    activeBotId: string | null,
    botsList: readonly Pick<BotSummary, 'id' | 'parentBotId'>[],
    pruneMissing: boolean,
  ): Record<string, true> => {
    let next = current
    if (pruneMissing) {
      const liveIds = new Set(botsList.map((b) => b.id))
      for (const parentId of Object.keys(current)) {
        if (!liveIds.has(parentId)) {
          if (next === current) next = { ...current }
          delete next[parentId]
        }
      }
    }
    if (!activeBotId) {
      lastAutoExpandedActiveBotId = null
      return next
    }
    if (lastAutoExpandedActiveBotId !== activeBotId) {
      const byId = new Map(botsList.map((b) => [b.id, b]))
      const activeBot = byId.get(activeBotId)
      if (activeBot) {
        const rootParentId = resolveBotRootParentId(activeBotId, byId)
        if (activeBot.parentBotId === null || rootParentId !== null) {
          lastAutoExpandedActiveBotId = activeBotId
          if (rootParentId && !next[rootParentId]) {
            next = next === current ? { ...current, [rootParentId]: true } : { ...next, [rootParentId]: true }
          }
        }
      }
    }
    return next
  }
  const inflightAttachments = new Map<string, Promise<BotAttachmentRecord[]>>()
  const inflightKnowledge = new Map<string, Promise<BotKnowledgeItem[]>>()
  const inflightSkillInclusions = new Map<string, Promise<BotSkillInclusionItem[]>>()
  let inflightSkillLibrary: Promise<SkillLibraryListResult | null> | null = null
  const inflightPins = new Map<string, Promise<BotMessagePin[]>>()
  const inflightRoutines = new Map<string, Promise<BotRoutine[]>>()
  const inflightTasks = new Map<string, Promise<BotTaskSummary[]>>()
  const pendingTasksReload = new Set<string>()
  const tasksGeneration = new Map<string, number>()
  const inflightToolOutputs = new Map<string, Promise<BotToolOutputDetail | null>>()
  const toolOutputEpoch = new Map<string, number>()
  const invalidateToolOutputKey = (botId: string, messageId: number): void => {
    const key = `${botId}:${messageId}`
    toolOutputEpoch.set(key, (toolOutputEpoch.get(key) ?? 0) + 1)
    inflightToolOutputs.delete(key)
  }
  const invalidateToolOutputsForBot = (botId: string): void => {
    const prefix = `${botId}:`
    const keys = new Set<string>()
    for (const key of inflightToolOutputs.keys()) {
      if (key.startsWith(prefix)) keys.add(key)
    }
    for (const key of toolOutputEpoch.keys()) {
      if (key.startsWith(prefix)) keys.add(key)
    }
    for (const key of keys) {
      toolOutputEpoch.set(key, (toolOutputEpoch.get(key) ?? 0) + 1)
      inflightToolOutputs.delete(key)
    }
  }
  const invalidateAllToolOutputs = (): void => {
    const keys = new Set<string>([...inflightToolOutputs.keys(), ...toolOutputEpoch.keys()])
    for (const key of keys) {
      toolOutputEpoch.set(key, (toolOutputEpoch.get(key) ?? 0) + 1)
    }
    inflightToolOutputs.clear()
  }
  const getGen = (botId: string): number => paginationGeneration.get(botId) ?? 0
  const bumpGen = (botId: string): number => {
    const next = getGen(botId) + 1
    paginationGeneration.set(botId, next)
    return next
  }

  const eventBatcher = createStreamEventBatcher<string>((botId, events) => {
    set((current) => {
      const existing = current.transcripts[botId]
      if (!existing) return current
      const pageState = current.transcriptPagination[botId]
      if (pageState?.hasNewer) {
        // Detached historical window: keep queued dock and busy state in sync without creating gaps in items.
        let nextQueued = existing.queued
        let nextBusy = existing.busy
        let livePending = pageState.liveUpdatesPending
        for (const event of events) {
          if (event.type === 'queued' || event.type === 'queued_steering' || event.type === 'queued_removed') {
            const folded = applyAgentChatEvents({ items: [], busy: nextBusy, ...(nextQueued ? { queued: nextQueued } : {}) }, [event])
            nextQueued = folded.queued
          } else if (event.type === 'settled') {
            nextBusy = false
            if (!event.aborted) livePending = true
          } else {
            if (event.type === 'user') nextBusy = true
            livePending = true
          }
        }
        const transcriptChanged = nextQueued !== existing.queued || nextBusy !== existing.busy
        const pageChanged = livePending !== pageState.liveUpdatesPending
        if (!transcriptChanged && !pageChanged) return current
        const nextTranscript: AgentTranscript = transcriptChanged
          ? (() => {
              const base: AgentTranscript = { ...existing, busy: nextBusy }
              if (nextQueued?.length) return { ...base, queued: nextQueued }
              const { queued: _q, ...rest } = base
              return rest
            })()
          : existing
        return {
          ...(transcriptChanged ? { transcripts: { ...current.transcripts, [botId]: nextTranscript } } : {}),
          ...(pageChanged
            ? {
                transcriptPagination: {
                  ...current.transcriptPagination,
                  [botId]: { ...pageState, liveUpdatesPending: livePending },
                },
              }
            : {}),
        }
      }
      const nextTranscript = applyAgentChatEvents(existing, events)
      if (nextTranscript === existing) return current
      const nextPageState = pageState
        ? applyLiveEventsToPaginationState(pageState, events, nextTranscript.items.length)
        : undefined
      let nextToolOutputsByBot: typeof current.toolOutputsByBot | undefined
      const finishedToolIds = new Set<string>()
      const finishedMessageIds = new Set<number>()
      for (const ev of events) {
        if (ev.type === 'tool_end') {
          finishedToolIds.add(ev.id)
          if (ev.messageId) {
            const num = Number(ev.messageId)
            if (Number.isInteger(num) && num > 0) finishedMessageIds.add(num)
          }
        }
      }
      if (finishedToolIds.size > 0 || finishedMessageIds.size > 0) {
        for (const item of nextTranscript.items) {
          if (item.kind === 'tool' && finishedToolIds.has(item.id) && item.messageId) {
            const num = Number(item.messageId)
            if (Number.isInteger(num) && num > 0) finishedMessageIds.add(num)
          }
        }
        for (const msgId of finishedMessageIds) {
          invalidateToolOutputKey(botId, msgId)
        }
        const existingCache = current.toolOutputsByBot[botId]
        if (existingCache) {
          let cacheChanged = false
          const updatedBotCache = { ...existingCache }
          for (const [key, detail] of Object.entries(existingCache)) {
            const msgId = Number(key)
            if (finishedMessageIds.has(msgId) || finishedToolIds.has(detail.toolCallId)) {
              delete updatedBotCache[msgId]
              invalidateToolOutputKey(botId, msgId)
              cacheChanged = true
            }
          }
          if (cacheChanged) {
            nextToolOutputsByBot = { ...current.toolOutputsByBot, [botId]: updatedBotCache }
          }
        }
      }
      return {
        transcripts: { ...current.transcripts, [botId]: nextTranscript },
        ...(nextPageState && nextPageState !== pageState
          ? { transcriptPagination: { ...current.transcriptPagination, [botId]: nextPageState } }
          : {}),
        ...(nextToolOutputsByBot ? { toolOutputsByBot: nextToolOutputsByBot } : {}),
      }
    })
  })

  function adoptDetail(detail: BotDetail): void {
    bumpGen(detail.bot.id)
    eventBatcher.clear(detail.bot.id)
    set((state) => {
      const botId = detail.bot.id
      const exists = state.bots.some((item) => item.id === botId)
      const bots = exists
        ? state.bots.map((item) => (item.id === botId ? detail.bot : item))
        : sortBotSummariesForList([detail.bot, ...state.bots])
      const prevCounts = state.countsByBot[botId] ?? EMPTY_COUNTS
      const nextCounts: BotDetailCounts = detail.counts
        ? { ...detail.counts }
        : {
            attachments: detail.attachments !== undefined ? detail.attachments.length : prevCounts.attachments,
            knowledge:
              detail.knowledge !== undefined
                ? detail.knowledge.length
                : detail.rules !== undefined
                  ? detail.rules.length
                  : prevCounts.knowledge,
            pins: detail.pins !== undefined ? detail.pins.length : prevCounts.pins,
            routines: detail.routines !== undefined ? detail.routines.length : prevCounts.routines,
            workflows: prevCounts.workflows ?? 0,
          }
      const nextReferencedAtts =
        detail.referencedAttachments !== undefined
          ? mergeReferencedAttachments(
              undefined,
              detail.transcript.items,
              detail.transcript.queued,
              detail.referencedAttachments,
            )
          : state.referencedAttachmentsByBot[botId]
      const nextReferencedPins =
        detail.referencedPins !== undefined
          ? indexReferencedPins(detail.referencedPins)
          : state.referencedPinsByBot[botId]
      const nextLatestPin =
        detail.latestPin !== undefined
          ? detail.latestPin
          : detail.pins !== undefined
            ? (detail.pins[0] ?? null)
            : state.latestPinByBot[botId]
      const nextExpandedParentIds =
        state.activeBotId === botId
          ? computeNextExpandedForActive(state.expandedParentIds, state.activeBotId, bots, false)
          : state.expandedParentIds

      return {
        bots,
        ...(nextExpandedParentIds !== state.expandedParentIds
          ? { expandedParentIds: nextExpandedParentIds }
          : {}),
        models: detail.models,
        transcripts: { ...state.transcripts, [botId]: detail.transcript },
        transcriptPagination: {
          ...state.transcriptPagination,
          [botId]: initialBotTranscriptPaginationState(detail.transcriptPage, detail.transcript),
        },
        botModels: { ...state.botModels, [botId]: detail.model },
        botReasoningEfforts: { ...state.botReasoningEfforts, [botId]: detail.reasoningEffort },
        loadingBotId: state.loadingBotId === botId ? null : state.loadingBotId,
        countsByBot: { ...state.countsByBot, [botId]: nextCounts },
        ...(nextLatestPin !== undefined
          ? { latestPinByBot: { ...state.latestPinByBot, [botId]: nextLatestPin } }
          : {}),
        ...(nextReferencedAtts !== undefined
          ? { referencedAttachmentsByBot: { ...state.referencedAttachmentsByBot, [botId]: nextReferencedAtts } }
          : {}),
        ...(nextReferencedPins !== undefined
          ? { referencedPinsByBot: { ...state.referencedPinsByBot, [botId]: nextReferencedPins } }
          : {}),
        ...(detail.attachments !== undefined
          ? {
              attachmentsByBot: { ...state.attachmentsByBot, [botId]: detail.attachments },
              attachmentsLoadedByBot: { ...state.attachmentsLoadedByBot, [botId]: true },
              attachmentsLoadingByBot: { ...state.attachmentsLoadingByBot, [botId]: false },
              attachmentsErrorByBot: { ...state.attachmentsErrorByBot, [botId]: null },
            }
          : {}),
        ...(detail.knowledge !== undefined
          ? {
              knowledgeByBot: { ...state.knowledgeByBot, [botId]: detail.knowledge },
              knowledgeLoadedByBot: { ...state.knowledgeLoadedByBot, [botId]: true },
              knowledgeLoadingByBot: { ...state.knowledgeLoadingByBot, [botId]: false },
              knowledgeErrorByBot: { ...state.knowledgeErrorByBot, [botId]: null },
            }
          : detail.rules !== undefined
            ? {
                knowledgeByBot: {
                  ...state.knowledgeByBot,
                  [botId]: detail.rules.map((rule) => ({
                    ...rule,
                    kind: 'rule' as const,
                    name: null,
                    description: null,
                  })),
                },
                knowledgeLoadedByBot: { ...state.knowledgeLoadedByBot, [botId]: true },
                knowledgeLoadingByBot: { ...state.knowledgeLoadingByBot, [botId]: false },
                knowledgeErrorByBot: { ...state.knowledgeErrorByBot, [botId]: null },
              }
            : {}),
        ...(detail.pins !== undefined
          ? {
              pinsByBot: { ...state.pinsByBot, [botId]: detail.pins },
              pinsLoadedByBot: { ...state.pinsLoadedByBot, [botId]: true },
              pinsLoadingByBot: { ...state.pinsLoadingByBot, [botId]: false },
              pinsErrorByBot: { ...state.pinsErrorByBot, [botId]: null },
            }
          : {}),
        ...(detail.routines !== undefined
          ? {
              routinesByBot: { ...state.routinesByBot, [botId]: detail.routines },
              routinesLoadedByBot: { ...state.routinesLoadedByBot, [botId]: true },
              routinesLoadingByBot: { ...state.routinesLoadingByBot, [botId]: false },
              routinesErrorByBot: { ...state.routinesErrorByBot, [botId]: null },
            }
          : {}),
        error: null,
      }
    })
  }

  return {
    ...INITIAL_STATE,

    hydrate: async () => {
      set({ loading: true })
      try {
        const list = await api.bots.list()
        const degraded = list.degraded ?? null
        set((state) => {
          const activeExists = !degraded && (!state.activeBotId || list.bots.some((bot) => bot.id === state.activeBotId))
          const nextActiveBotId = activeExists ? state.activeBotId : null
          const nextExpandedParentIds = computeNextExpandedForActive(
            state.expandedParentIds,
            nextActiveBotId,
            list.bots,
            true,
          )
          return {
            bots: list.bots,
            groups: sortBotGroups(list.groups ?? []),
            builtinGroupCollapsed: list.builtinGroupCollapsed ?? defaultBotBuiltinGroupCollapseState(),
            models: list.models,
            defaultModel: list.defaultModel,
            defaultReasoningEffort: list.defaultReasoningEffort,
            ...(list.cliHarnesses !== undefined ? { cliHarnesses: list.cliHarnesses } : {}),
            degraded,
            loaded: true,
            loading: false,
            error: null,
            activeBotId: nextActiveBotId,
            ...(nextExpandedParentIds !== state.expandedParentIds
              ? { expandedParentIds: nextExpandedParentIds }
              : {}),
          }
        })
      } catch (cause) {
        set({ loading: false, loaded: true, error: errorMessage(cause) })
      }
    },

    openBot: async (botId, openOptions) => {
      const prevActive = get().activeBotId
      if (prevActive && prevActive !== botId) eventBatcher.flush(prevActive)
      const knownTarget = get().bots.find((bot) => bot.id === botId) ?? null
      const nextOrigin: SubBotEntryOrigin =
        openOptions?.origin !== undefined
          ? openOptions.origin
          : prevActive === botId
            ? get().subBotEntryOrigin
            : 'members'
      if (prevActive !== botId) {
        lastAutoExpandedActiveBotId = null
      }
      set((state) => {
        const nextExpandedParentIds = computeNextExpandedForActive(
          state.expandedParentIds,
          botId,
          state.bots,
          false,
        )
        return {
          activeBotId: botId,
          skillLibraryOpen: false,
          skillLibrarySelectedRef: null,
          loadingBotId: botId,
          error: null,
          pendingSubView: openOptions?.subView ?? null,
          pendingJumpTarget:
            openOptions?.messageId || openOptions?.notificationId
              ? {
                  botId,
                  ...(openOptions.messageId ? { messageId: openOptions.messageId } : {}),
                  ...(openOptions.notificationId ? { notificationId: openOptions.notificationId } : {}),
                }
              : null,
          pendingBoardTarget:
            openOptions?.boardId || openOptions?.cardId
              ? {
                  teamId: botId,
                  ...(openOptions.boardId ? { boardId: openOptions.boardId } : {}),
                  ...(openOptions.cardId ? { cardId: openOptions.cardId } : {}),
                }
              : null,
          subBotEntryOrigin: nextOrigin,
          ...(nextExpandedParentIds !== state.expandedParentIds
            ? { expandedParentIds: nextExpandedParentIds }
            : {}),
        }
      })
      try {
        const detail = await api.bots.open(botId)
        adoptDetail(detail)
        return detail
      } catch (cause) {
        const message = errorMessage(cause)
        const stateAfter = get()
        const survivingParent =
          knownTarget?.parentBotId
            ? (stateAfter.bots.find((b) => b.id === knownTarget.parentBotId) ?? null)
            : null
        if (survivingParent && stateAfter.activeBotId === botId) {
          toast(
            'info',
            'Team member unavailable',
            `"${knownTarget!.name}" is no longer available. Returned to ${survivingParent.name}’s members.`,
          )
          void get().openBot(survivingParent.id, { subView: 'members' })
          return null
        }
        set((state) => ({
          activeBotId: state.activeBotId === botId ? null : state.activeBotId,
          loadingBotId: state.loadingBotId === botId ? null : state.loadingBotId,
          error: message,
        }))
        toast('error', 'Could not open bot', message)
        return null
      }
    },

    toggleParentExpanded: (parentId) => {
      set((state) => {
        const next = { ...state.expandedParentIds }
        if (next[parentId]) {
          delete next[parentId]
        } else {
          next[parentId] = true
        }
        return { expandedParentIds: next }
      })
    },

    ensureParentExpandedForBot: (botId) => {
      set((state) => {
        const byId = new Map(state.bots.map((b) => [b.id, b]))
        const rootParentId = resolveBotRootParentId(botId, byId)
        if (!rootParentId || state.expandedParentIds[rootParentId]) return state
        return { expandedParentIds: { ...state.expandedParentIds, [rootParentId]: true } }
      })
    },

    consumePendingSubView: () => {
      const next = get().pendingSubView
      if (next !== null) {
        set({ pendingSubView: null })
      }
      return next
    },

    consumePendingJumpTarget: (botId) => {
      const current = get().pendingJumpTarget
      if (!current || current.botId !== botId) return null
      set({ pendingJumpTarget: null })
      return {
        ...(current.messageId ? { messageId: current.messageId } : {}),
        ...(current.notificationId ? { notificationId: current.notificationId } : {}),
      }
    },

    consumePendingBoardTarget: (teamId) => {
      const current = get().pendingBoardTarget
      if (!current || current.teamId !== teamId) return null
      set({ pendingBoardTarget: null })
      return {
        ...(current.boardId ? { boardId: current.boardId } : {}),
        ...(current.cardId ? { cardId: current.cardId } : {}),
      }
    },

    loadTeam: async (teamId, queryOptions) => {
      const filter: BotTeamEventFilter = queryOptions?.filter ?? 'all'
      const query = (queryOptions?.query ?? '').trim()
      const appendOlder = Boolean(queryOptions?.appendOlder)
      set((state) => ({
        teamLoadingById: { ...state.teamLoadingById, [teamId]: true },
        teamErrorById: { ...state.teamErrorById, [teamId]: null },
        teamQueryById: { ...state.teamQueryById, [teamId]: { filter, query } },
      }))
      try {
        const detail = await api.bots.getTeam(teamId, {
          beforeSeq: queryOptions?.beforeSeq,
          filter,
          query: query || undefined,
          limit: queryOptions?.limit,
        })
        set((state) => {
          const existing = state.teamsById[teamId]
          let mergedDetail = detail
          if (appendOlder && existing) {
            const seenSeq = new Set(existing.events.map((e) => e.seq))
            const olderUnique = detail.events.filter((e) => !seenSeq.has(e.seq))
            const combined = [...olderUnique, ...existing.events].sort((a, b) => a.seq - b.seq)
            mergedDetail = {
              ...detail,
              events: combined,
              oldestSeq: combined.length > 0 ? combined[0].seq : detail.oldestSeq,
              newestSeq: combined.length > 0 ? combined[combined.length - 1].seq : detail.newestSeq,
            }
          }
          return {
            teamsById: { ...state.teamsById, [teamId]: mergedDetail },
            teamLoadingById: { ...state.teamLoadingById, [teamId]: false },
            teamErrorById: { ...state.teamErrorById, [teamId]: null },
          }
        })
        return detail
      } catch (cause) {
        const message = errorMessage(cause)
        set((state) => ({
          teamLoadingById: { ...state.teamLoadingById, [teamId]: false },
          teamErrorById: { ...state.teamErrorById, [teamId]: message },
        }))
        return null
      }
    },

    markTeamViewed: (teamId, seq) => {
      set((state) => {
        const knownLatest =
          seq ??
          state.teamsById[teamId]?.latestSeq ??
          state.bots.find((b) => b.id === teamId)?.team?.latestSeq ??
          0
        const prev = state.teamLastViewedSeqById[teamId] ?? 0
        if (knownLatest <= prev) return state
        return {
          teamLastViewedSeqById: {
            ...state.teamLastViewedSeqById,
            [teamId]: knownLatest,
          },
        }
      })
    },

    observeTeamEvent: (payload) => {
      const { teamId, event, latestSeq } = payload
      let shouldReloadTeam = false
      set((state) => {
        const existing = state.teamsById[teamId]
        const bots = state.bots.map((bot) => {
          if (bot.id !== teamId || !bot.team) return bot
          return {
            ...bot,
            team: {
              ...bot.team,
              latestSeq: Math.max(bot.team.latestSeq, latestSeq),
              latestEventAt: event.at,
              latestEventType: event.type,
            },
          }
        })
        if (!existing) {
          return { bots }
        }
        const activeQuery = state.teamQueryById[teamId] ?? { filter: 'all' as const, query: '' }
        const matchesFilter =
          activeQuery.filter === 'all' ||
          (activeQuery.filter === 'messages' ? event.type === 'message.posted' : event.type !== 'message.posted')
        const hasSearch = activeQuery.query.length > 0
        if (event.type === 'bot.joined' || event.type === 'bot.left' || event.type === 'bot.renamed') {
          shouldReloadTeam = true
        }
        const alreadyHas = existing.events.some((e) => e.seq === event.seq)
        const nextEvents =
          !alreadyHas && matchesFilter && !hasSearch
            ? [...existing.events, event].sort((a, b) => a.seq - b.seq)
            : existing.events
        return {
          bots,
          teamsById: {
            ...state.teamsById,
            [teamId]: {
              ...existing,
              events: nextEvents,
              latestSeq: Math.max(existing.latestSeq, latestSeq),
              newestSeq: nextEvents.length > 0 ? nextEvents[nextEvents.length - 1].seq : existing.newestSeq,
              oldestSeq: nextEvents.length > 0 ? nextEvents[0].seq : existing.oldestSeq,
              totalEvents: alreadyHas ? existing.totalEvents : existing.totalEvents + 1,
            },
          },
        }
      })
      if (shouldReloadTeam) {
        const activeQuery = get().teamQueryById[teamId]
        void get().loadTeam(teamId, activeQuery)
      }
    },

    observeTeamCardsEvent: (payload) => {
      set((state) => ({
        teamCardsRevisionByTeam: {
          ...state.teamCardsRevisionByTeam,
          [payload.teamId]: (state.teamCardsRevisionByTeam[payload.teamId] ?? 0) + 1,
        },
        teamCardsLastEventByTeam: {
          ...state.teamCardsLastEventByTeam,
          [payload.teamId]: payload,
        },
      }))
    },

    loadOlderMessages: async (botId) => {
      const pageState = get().transcriptPagination[botId]
      if (
        !pageState ||
        !pageState.hasMore ||
        pageState.oldestMessageId === null ||
        pageState.loadingOlder ||
        pageState.loadingAround ||
        pageState.loadingLatest
      ) {
        return false
      }
      const beforeMessageId = pageState.oldestMessageId
      const gen = getGen(botId)
      set((state) => {
        const cur = state.transcriptPagination[botId]
        if (!cur) return state
        return {
          transcriptPagination: {
            ...state.transcriptPagination,
            [botId]: { ...cur, loadingOlder: true, error: null },
          },
        }
      })
      try {
        const result = await api.bots.listMessagesPage(botId, { beforeMessageId })
        if (getGen(botId) !== gen) return false
        set((state) => {
          const existing = state.transcripts[botId]
          const curPage = state.transcriptPagination[botId]
          if (!existing || !curPage) return state
          const merged = prependOlderTranscriptItems(existing.items, result.items)
          const nextTranscript: AgentTranscript =
            merged.addedCount > 0 ? { ...existing, items: merged.items } : existing
          const nextPage = mergeOlderTranscriptPageState(
            curPage,
            result.page,
            merged.addedCount,
            result.items.length,
          )
          const nextRefAtts =
            result.referencedAttachments !== undefined
              ? mergeReferencedAttachments(
                  state.referencedAttachmentsByBot[botId],
                  result.items,
                  result.queued,
                  result.referencedAttachments,
                )
              : undefined
          const nextRefPins =
            result.referencedPins !== undefined
              ? mergeReferencedPins(state.referencedPinsByBot[botId], result.referencedPins)
              : undefined
          return {
            transcripts: { ...state.transcripts, [botId]: nextTranscript },
            transcriptPagination: { ...state.transcriptPagination, [botId]: nextPage },
            ...(nextRefAtts !== undefined
              ? { referencedAttachmentsByBot: { ...state.referencedAttachmentsByBot, [botId]: nextRefAtts } }
              : {}),
            ...(nextRefPins !== undefined
              ? { referencedPinsByBot: { ...state.referencedPinsByBot, [botId]: nextRefPins } }
              : {}),
          }
        })
        return true
      } catch (cause) {
        if (getGen(botId) !== gen) return false
        const message = errorMessage(cause)
        set((state) => {
          const cur = state.transcriptPagination[botId]
          if (!cur) return state
          return {
            transcriptPagination: {
              ...state.transcriptPagination,
              [botId]: { ...cur, loadingOlder: false, error: message },
            },
          }
        })
        return false
      }
    },

    loadMessagesAround: async (botId, messageId) => {
      if (transcriptHasMessageId(get().transcripts[botId], messageId)) {
        return true
      }
      const gen = bumpGen(botId)
      eventBatcher.clear(botId)
      set((state) => {
        const cur = state.transcriptPagination[botId] ?? initialBotTranscriptPaginationState(null, state.transcripts[botId])
        return {
          transcriptPagination: {
            ...state.transcriptPagination,
            [botId]: { ...cur, loadingAround: true, loadingOlder: false, error: null },
          },
        }
      })
      try {
        const result = await api.bots.getMessagesAround(botId, messageId)
        if (getGen(botId) !== gen) return false
        if (!result) {
          set((state) => {
            const cur = state.transcriptPagination[botId]
            if (!cur) return state
            return {
              transcriptPagination: {
                ...state.transcriptPagination,
                [botId]: { ...cur, loadingAround: false },
              },
            }
          })
          toast('error', 'Message not found', 'That message is no longer in this conversation.')
          return false
        }
        eventBatcher.clear(botId)
        set((state) => {
          const existing = state.transcripts[botId]
          const nextTranscript: AgentTranscript = result.page.hasNewer
            ? {
                items: result.items,
                busy: existing?.busy ?? false,
                ...(existing?.activityStartedAt !== undefined ? { activityStartedAt: existing.activityStartedAt } : {}),
                ...(existing?.queued?.length ? { queued: existing.queued } : {}),
              }
            : {
                items: result.items,
                busy: result.busy ?? existing?.busy ?? false,
                ...(result.activityStartedAt !== undefined ? { activityStartedAt: result.activityStartedAt } : {}),
                ...(result.queued?.length ? { queued: result.queued } : {}),
              }
          const nextRefAtts =
            result.referencedAttachments !== undefined
              ? mergeReferencedAttachments(
                  undefined,
                  result.items,
                  result.queued,
                  result.referencedAttachments,
                )
              : undefined
          const nextRefPins =
            result.referencedPins !== undefined
              ? indexReferencedPins(result.referencedPins)
              : undefined
          return {
            transcripts: { ...state.transcripts, [botId]: nextTranscript },
            transcriptPagination: {
              ...state.transcriptPagination,
              [botId]: initialBotTranscriptPaginationState(result.page, nextTranscript),
            },
            ...(nextRefAtts !== undefined
              ? { referencedAttachmentsByBot: { ...state.referencedAttachmentsByBot, [botId]: nextRefAtts } }
              : {}),
            ...(nextRefPins !== undefined
              ? { referencedPinsByBot: { ...state.referencedPinsByBot, [botId]: nextRefPins } }
              : {}),
          }
        })
        return true
      } catch (cause) {
        if (getGen(botId) !== gen) return false
        const message = errorMessage(cause)
        set((state) => {
          const cur = state.transcriptPagination[botId]
          if (!cur) return state
          return {
            transcriptPagination: {
              ...state.transcriptPagination,
              [botId]: { ...cur, loadingAround: false, error: message },
            },
          }
        })
        toast('error', 'Could not jump to message', message)
        return false
      }
    },

    loadLatestMessages: async (botId, options) => {
      const gen = bumpGen(botId)
      eventBatcher.clear(botId)
      set((state) => {
        const cur = state.transcriptPagination[botId] ?? initialBotTranscriptPaginationState(null, state.transcripts[botId])
        return {
          transcriptPagination: {
            ...state.transcriptPagination,
            [botId]: { ...cur, loadingLatest: true, loadingOlder: false, error: null },
          },
        }
      })
      try {
        const result = await api.bots.listMessagesPage(botId)
        if (getGen(botId) !== gen) return false
        eventBatcher.clear(botId)
        set((state) => {
          const nextTranscript: AgentTranscript = {
            items: result.items,
            busy: result.busy ?? false,
            ...(result.activityStartedAt !== undefined ? { activityStartedAt: result.activityStartedAt } : {}),
            ...(result.queued?.length ? { queued: result.queued } : {}),
          }
          const nextRefAtts =
            result.referencedAttachments !== undefined
              ? mergeReferencedAttachments(
                  undefined,
                  result.items,
                  result.queued,
                  result.referencedAttachments,
                )
              : undefined
          const nextRefPins =
            result.referencedPins !== undefined
              ? indexReferencedPins(result.referencedPins)
              : undefined
          return {
            transcripts: { ...state.transcripts, [botId]: nextTranscript },
            transcriptPagination: {
              ...state.transcriptPagination,
              [botId]: initialBotTranscriptPaginationState(result.page, nextTranscript),
            },
            ...(nextRefAtts !== undefined
              ? { referencedAttachmentsByBot: { ...state.referencedAttachmentsByBot, [botId]: nextRefAtts } }
              : {}),
            ...(nextRefPins !== undefined
              ? { referencedPinsByBot: { ...state.referencedPinsByBot, [botId]: nextRefPins } }
              : {}),
          }
        })
        return true
      } catch (cause) {
        if (getGen(botId) !== gen) return false
        const message = errorMessage(cause)
        set((state) => {
          const cur = state.transcriptPagination[botId]
          if (!cur) return state
          return {
            transcriptPagination: {
              ...state.transcriptPagination,
              [botId]: { ...cur, loadingLatest: false, error: message },
            },
          }
        })
        if (!options?.silent) {
          toast('error', 'Could not load latest messages', message)
        }
        return false
      }
    },

    showList: () => {
      const prevActive = get().activeBotId
      if (prevActive) eventBatcher.flush(prevActive)
      lastAutoExpandedActiveBotId = null
      set({ activeBotId: null, skillLibraryOpen: false, skillLibrarySelectedRef: null, error: null })
    },

    syncBots: ({ bots, groups, builtinGroupCollapsed, models, defaultModel, defaultReasoningEffort, cliHarnesses, degraded }) => {
      const prevState = get()
      const prevBots = prevState.bots
      const prevActiveId = prevState.activeBotId
      const prevActiveBot = prevActiveId ? (prevBots.find((bot) => bot.id === prevActiveId) ?? null) : null
      const nextBotIds = new Set(bots.map((bot) => bot.id))
      const removedIds: string[] = []
      for (const prev of prevBots) {
        if (!nextBotIds.has(prev.id)) removedIds.push(prev.id)
      }
      for (const removedId of removedIds) {
        paginationGeneration.delete(removedId)
        inflightAttachments.delete(removedId)
        inflightKnowledge.delete(removedId)
        inflightSkillInclusions.delete(removedId)
        inflightPins.delete(removedId)
        inflightRoutines.delete(removedId)
        inflightTasks.delete(removedId)
        pendingTasksReload.delete(removedId)
        tasksGeneration.delete(removedId)
        eventBatcher.clear(removedId)
      }
      let recoveredParentId: string | null = null
      let recoveryToast: { title: string; body: string } | null = null
      set((state) => {
        const nextDegraded = degraded === undefined ? state.degraded : degraded
        const activeStillExists = !nextDegraded && (!state.activeBotId || bots.some((bot) => bot.id === state.activeBotId))
        let nextActiveBotId: string | null = activeStillExists ? state.activeBotId : null
        let nextPendingSubView = state.pendingSubView
        if (!nextDegraded && state.activeBotId && !activeStillExists && prevActiveBot?.parentBotId) {
          const survivingParent = bots.find((bot) => bot.id === prevActiveBot.parentBotId) ?? null
          if (survivingParent) {
            nextActiveBotId = survivingParent.id
            nextPendingSubView = 'members'
            recoveredParentId = survivingParent.id
            recoveryToast = {
              title: 'Team member removed',
              body: `"${prevActiveBot.name}" was deleted or left the team. Returned to ${survivingParent.name}’s members.`,
            }
          } else {
            nextActiveBotId = null
            recoveryToast = {
              title: 'Team member removed',
              body: `"${prevActiveBot.name}" and its team leader were deleted.`,
            }
          }
        }
        const nextDefaultModel = defaultModel !== undefined ? defaultModel : state.defaultModel
        const nextDefaultEffort = defaultReasoningEffort !== undefined ? defaultReasoningEffort : state.defaultReasoningEffort
        let botModels = state.botModels
        let botModelsCloned = false
        let botReasoningEfforts = state.botReasoningEfforts
        let botEffortsCloned = false
        let transcripts = state.transcripts
        let transcriptPagination = state.transcriptPagination
        let referencedAttachmentsByBot = state.referencedAttachmentsByBot
        let referencedPinsByBot = state.referencedPinsByBot
        let toolOutputsByBot = state.toolOutputsByBot
        let conversationClearedAtByBot = state.conversationClearedAtByBot
        let skillInclusionsByBot = state.skillInclusionsByBot
        let skillInclusionsLoadedByBot = state.skillInclusionsLoadedByBot
        let skillInclusionsLoadingByBot = state.skillInclusionsLoadingByBot
        let skillInclusionsErrorByBot = state.skillInclusionsErrorByBot
        let tasksByBot = state.tasksByBot
        let tasksLoadedByBot = state.tasksLoadedByBot
        let tasksLoadingByBot = state.tasksLoadingByBot
        let tasksErrorByBot = state.tasksErrorByBot
        let teamCardsRevisionByTeam = state.teamCardsRevisionByTeam
        let teamCardsLastEventByTeam = state.teamCardsLastEventByTeam
        let prunedRemoved = false
        if (removedIds.length > 0) {
          for (const removedId of removedIds) {
            if (
              removedId in transcripts ||
              removedId in transcriptPagination ||
              removedId in referencedAttachmentsByBot ||
              removedId in referencedPinsByBot ||
              removedId in toolOutputsByBot ||
              removedId in conversationClearedAtByBot ||
              removedId in skillInclusionsByBot ||
              removedId in skillInclusionsLoadedByBot ||
              removedId in skillInclusionsLoadingByBot ||
              removedId in skillInclusionsErrorByBot ||
              removedId in tasksByBot ||
              removedId in tasksLoadedByBot ||
              removedId in tasksLoadingByBot ||
              removedId in tasksErrorByBot ||
              removedId in teamCardsRevisionByTeam ||
              removedId in teamCardsLastEventByTeam
            ) {
              if (!prunedRemoved) {
                transcripts = { ...state.transcripts }
                transcriptPagination = { ...state.transcriptPagination }
                referencedAttachmentsByBot = { ...state.referencedAttachmentsByBot }
                referencedPinsByBot = { ...state.referencedPinsByBot }
                toolOutputsByBot = { ...state.toolOutputsByBot }
                conversationClearedAtByBot = { ...state.conversationClearedAtByBot }
                skillInclusionsByBot = { ...state.skillInclusionsByBot }
                skillInclusionsLoadedByBot = { ...state.skillInclusionsLoadedByBot }
                skillInclusionsLoadingByBot = { ...state.skillInclusionsLoadingByBot }
                skillInclusionsErrorByBot = { ...state.skillInclusionsErrorByBot }
                tasksByBot = { ...state.tasksByBot }
                tasksLoadedByBot = { ...state.tasksLoadedByBot }
                tasksLoadingByBot = { ...state.tasksLoadingByBot }
                tasksErrorByBot = { ...state.tasksErrorByBot }
                teamCardsRevisionByTeam = { ...state.teamCardsRevisionByTeam }
                teamCardsLastEventByTeam = { ...state.teamCardsLastEventByTeam }
                prunedRemoved = true
              }
              delete transcripts[removedId]
              delete transcriptPagination[removedId]
              delete referencedAttachmentsByBot[removedId]
              delete referencedPinsByBot[removedId]
              delete toolOutputsByBot[removedId]
              invalidateToolOutputsForBot(removedId)
              delete conversationClearedAtByBot[removedId]
              delete skillInclusionsByBot[removedId]
              delete skillInclusionsLoadedByBot[removedId]
              delete skillInclusionsLoadingByBot[removedId]
              delete skillInclusionsErrorByBot[removedId]
              delete tasksByBot[removedId]
              delete tasksLoadedByBot[removedId]
              delete tasksLoadingByBot[removedId]
              delete tasksErrorByBot[removedId]
              delete teamCardsRevisionByTeam[removedId]
              delete teamCardsLastEventByTeam[removedId]
              inflightSkillInclusions.delete(removedId)
            }
          }
        }
        for (const bot of bots) {
          if (bot.id in botModels) {
            const prevModel = botModels[bot.id]
            const nextModel = bot.resolvedModel
            if (
              prevModel !== nextModel &&
              !(
                prevModel &&
                nextModel &&
                prevModel.provider === nextModel.provider &&
                prevModel.id === nextModel.id &&
                prevModel.name === nextModel.name &&
                prevModel.images === nextModel.images &&
                prevModel.reasoning === nextModel.reasoning
              )
            ) {
              if (!botModelsCloned) {
                botModels = { ...state.botModels }
                botModelsCloned = true
              }
              botModels[bot.id] = nextModel
            }
          }
          if (bot.id in botReasoningEfforts) {
            const nextEffort = clampReasoningEffort(
              bot.reasoningEffort ?? nextDefaultEffort,
              modelReasoningLevels(bot.resolvedModel ?? nextDefaultModel),
            )
            if (botReasoningEfforts[bot.id] !== nextEffort) {
              if (!botEffortsCloned) {
                botReasoningEfforts = { ...state.botReasoningEfforts }
                botEffortsCloned = true
              }
              botReasoningEfforts[bot.id] = nextEffort
            }
          }
        }
        const nextExpandedParentIds = computeNextExpandedForActive(
          state.expandedParentIds,
          nextActiveBotId,
          bots,
          true,
        )
        return {
          bots,
          ...(groups !== undefined ? { groups: sortBotGroups(groups) } : {}),
          ...(builtinGroupCollapsed !== undefined ? { builtinGroupCollapsed } : {}),
          ...(models !== undefined ? { models } : {}),
          ...(defaultModel !== undefined ? { defaultModel } : {}),
          ...(defaultReasoningEffort !== undefined ? { defaultReasoningEffort } : {}),
          ...(cliHarnesses !== undefined ? { cliHarnesses } : {}),
          ...(degraded !== undefined ? { degraded: nextDegraded } : {}),
          loaded: true,
          ...(botModelsCloned ? { botModels } : {}),
          ...(botEffortsCloned ? { botReasoningEfforts } : {}),
          ...(nextExpandedParentIds !== state.expandedParentIds
            ? { expandedParentIds: nextExpandedParentIds }
            : {}),
          ...(prunedRemoved
            ? {
                transcripts,
                transcriptPagination,
                referencedAttachmentsByBot,
                referencedPinsByBot,
                toolOutputsByBot,
                conversationClearedAtByBot,
                skillInclusionsByBot,
                skillInclusionsLoadedByBot,
                skillInclusionsLoadingByBot,
                skillInclusionsErrorByBot,
                tasksByBot,
                tasksLoadedByBot,
                tasksLoadingByBot,
                tasksErrorByBot,
                teamCardsRevisionByTeam,
                teamCardsLastEventByTeam,
              }
            : {}),
          activeBotId: nextActiveBotId,
          pendingSubView: nextPendingSubView,
        }
      })
      if (recoveryToast) {
        const notice = recoveryToast as { title: string; body: string }
        toast('info', notice.title, notice.body)
      }
      if (recoveredParentId) {
        void get().openBot(recoveredParentId, { subView: 'members' })
      }
    },

    observeEvent: (botId, event) => {
      const state = get()
      if (
        state.conversationClearedAtByBot[botId] !== undefined &&
        (event.type === 'user' ||
          event.type === 'text' ||
          event.type === 'message_end' ||
          event.type === 'notification' ||
          event.type === 'outgoing_bot_message' ||
          event.type === 'outgoing_cli_agent_message')
      ) {
        set((current) => {
          if (current.conversationClearedAtByBot[botId] === undefined) return current
          const nextCleared = { ...current.conversationClearedAtByBot }
          delete nextCleared[botId]
          return { conversationClearedAtByBot: nextCleared }
        })
      }
      if (state.transcripts[botId]) {
        eventBatcher.push(botId, event)
      }
      if (
        ((event.type === 'settled' && !event.aborted) || event.type === 'notification') &&
        !state.skillLibraryOpen &&
        state.activeBotId === botId
      ) {
        void api.bots.markRead(botId).catch(() => undefined)
      }
    },

    observeConversationCleared: (payload) => {
      const { botId, clearedAt } = payload
      bumpGen(botId)
      eventBatcher.clear(botId)
      invalidateToolOutputsForBot(botId)
      set((state) => {
        const prevCounts = state.countsByBot[botId] ?? EMPTY_COUNTS
        const toolOutputsByBot = { ...state.toolOutputsByBot }
        delete toolOutputsByBot[botId]
        const bots = state.bots.map((bot) =>
          bot.id === botId
            ? {
                ...bot,
                lastMessage: null,
                lastMessageAt: null,
                unread: 0,
                queuedCount: 0,
                queueBlockedReason: null,
                piSessionFile: null,
                cliSessionId: null,
                cliLaunchConfig: null,
                cliHasCompactableHistory: false,
              }
            : bot,
        )
        return {
          bots,
          transcripts: { ...state.transcripts, [botId]: EMPTY_TRANSCRIPT },
          transcriptPagination: {
            ...state.transcriptPagination,
            [botId]: initialBotTranscriptPaginationState(null, EMPTY_TRANSCRIPT),
          },
          pendingQuotes: { ...state.pendingQuotes, [botId]: null },
          pinsByBot: { ...state.pinsByBot, [botId]: [] },
          pinsLoadedByBot: { ...state.pinsLoadedByBot, [botId]: true },
          pinsLoadingByBot: { ...state.pinsLoadingByBot, [botId]: false },
          pinsErrorByBot: { ...state.pinsErrorByBot, [botId]: null },
          latestPinByBot: { ...state.latestPinByBot, [botId]: null },
          referencedPinsByBot: { ...state.referencedPinsByBot, [botId]: {} },
          referencedAttachmentsByBot: { ...state.referencedAttachmentsByBot, [botId]: {} },
          countsByBot: {
            ...state.countsByBot,
            [botId]: { ...prevCounts, pins: 0 },
          },
          toolOutputsByBot,
          conversationClearedAtByBot: {
            ...state.conversationClearedAtByBot,
            [botId]: clearedAt,
          },
        }
      })
    },

    createBot: async (input) => {
      const created = await api.bots.create(input)
      lastAutoExpandedActiveBotId = null
      set((state) => {
        const nextBots = sortBotSummariesForList([created, ...state.bots.filter((bot) => bot.id !== created.id)])
        const nextExpandedParentIds = computeNextExpandedForActive(
          state.expandedParentIds,
          created.id,
          nextBots,
          false,
        )
        return {
          bots: nextBots,
          transcripts: { ...state.transcripts, [created.id]: EMPTY_TRANSCRIPT },
          transcriptPagination: {
            ...state.transcriptPagination,
            [created.id]: initialBotTranscriptPaginationState(null, EMPTY_TRANSCRIPT),
          },
          botModels: { ...state.botModels, [created.id]: created.resolvedModel },
          activeBotId: created.id,
          subBotEntryOrigin: 'members' as const,
          ...(nextExpandedParentIds !== state.expandedParentIds
            ? { expandedParentIds: nextExpandedParentIds }
            : {}),
          error: null,
        }
      })
      void get().openBot(created.id, { origin: 'members' })
      return created
    },

    updateBot: async (botId, patch) => {
      const updated = await api.bots.update(botId, patch)
      set((state) => ({
        bots: state.bots.map((bot) => (bot.id === botId ? updated : bot)),
        botModels: { ...state.botModels, [botId]: updated.resolvedModel },
      }))
      return updated
    },

    setBotAvatarImage: async (botId, input) => {
      const updated = await api.bots.setAvatarImage(botId, input)
      set((state) => ({
        bots: state.bots.map((bot) => (bot.id === botId ? updated : bot)),
      }))
      return updated
    },

    removeBotAvatarImage: async (botId) => {
      const updated = await api.bots.removeAvatarImage(botId)
      set((state) => ({
        bots: state.bots.map((bot) => (bot.id === botId ? updated : bot)),
      }))
      return updated
    },

    setBotPinned: async (botId, pinned) => {
      try {
        const updated = await api.bots.setPinned(botId, pinned)
        set((state) => ({
          bots: sortBotSummariesForList(state.bots.map((bot) => (bot.id === botId ? updated : bot))),
        }))
        return updated
      } catch (cause) {
        toast('error', pinned ? 'Could not pin bot' : 'Could not unpin bot', errorMessage(cause))
        return null
      }
    },

    setBotAdminAccess: async (botId, adminAccess) => {
      try {
        const updated = await api.bots.setAdminAccess(botId, adminAccess)
        set((state) => ({
          bots: state.bots.map((bot) => (bot.id === botId ? updated : bot)),
        }))
        return updated
      } catch (cause) {
        toast(
          'error',
          adminAccess ? 'Could not grant Admin access' : 'Could not revoke Admin access',
          errorMessage(cause),
        )
        return null
      }
    },

    setBotDisabled: async (botId, disabled) => {
      try {
        const updated = await api.bots.setDisabled(botId, disabled)
        set((state) => ({
          bots: state.bots.map((bot) => (bot.id === botId ? updated : bot)),
        }))
        return updated
      } catch (cause) {
        toast(
          'error',
          disabled ? 'Could not disable bot' : 'Could not enable bot',
          errorMessage(cause),
        )
        return null
      }
    },

    createGroup: async (name) => {
      try {
        const created = await api.bots.createGroup(name)
        set((state) => ({
          groups: sortBotGroups([...state.groups.filter((g) => g.id !== created.id), created]),
        }))
        return created
      } catch (cause) {
        toast('error', 'Could not create section', errorMessage(cause))
        return null
      }
    },

    renameGroup: async (groupId, name) => {
      const prevGroups = get().groups
      try {
        const updated = await api.bots.renameGroup(groupId, name)
        set((state) => ({
          groups: sortBotGroups(state.groups.map((g) => (g.id === groupId ? updated : g))),
        }))
        return updated
      } catch (cause) {
        set({ groups: prevGroups })
        toast('error', 'Could not rename section', errorMessage(cause))
        return null
      }
    },

    deleteGroup: async (groupId) => {
      const prevGroups = get().groups
      const prevBots = get().bots
      set((state) => ({
        groups: state.groups
          .filter((g) => g.id !== groupId)
          .map((g, idx) => ({ ...g, position: idx })),
        bots: state.bots.map((bot) => (bot.groupId === groupId ? { ...bot, groupId: null } : bot)),
      }))
      try {
        await api.bots.deleteGroup(groupId)
        return true
      } catch (cause) {
        set({ groups: prevGroups, bots: prevBots })
        toast('error', 'Could not delete section', errorMessage(cause))
        return false
      }
    },

    reorderGroups: async (orderedIds) => {
      const prevGroups = get().groups
      const byId = new Map(prevGroups.map((g) => [g.id, g]))
      const optimistic: BotGroup[] = []
      for (let i = 0; i < orderedIds.length; i++) {
        const found = byId.get(orderedIds[i])
        if (found) optimistic.push({ ...found, position: i })
      }
      if (optimistic.length === prevGroups.length) {
        set({ groups: optimistic })
      }
      try {
        const updated = await api.bots.reorderGroups(orderedIds)
        set({ groups: sortBotGroups(updated) })
        return updated
      } catch (cause) {
        set({ groups: prevGroups })
        toast('error', 'Could not reorder sections', errorMessage(cause))
        return null
      }
    },

    setGroupCollapsed: async (groupId, collapsed) => {
      const prevGroups = get().groups
      const prevBuiltin = get().builtinGroupCollapsed
      if (isBuiltinBotGroupId(groupId)) {
        set((state) => ({
          builtinGroupCollapsed: {
            ...state.builtinGroupCollapsed,
            [groupId]: collapsed,
          },
        }))
      } else {
        set((state) => ({
          groups: state.groups.map((g) => (g.id === groupId ? { ...g, collapsed } : g)),
        }))
      }
      try {
        await api.bots.setGroupCollapsed(groupId, collapsed)
        return true
      } catch (cause) {
        set({ groups: prevGroups, builtinGroupCollapsed: prevBuiltin })
        toast('error', 'Could not update section', errorMessage(cause))
        return false
      }
    },

    setBotGroup: async (botId, groupId, options) => {
      const prevBots = get().bots
      set((state) => ({
        bots: sortBotSummariesForList(
          state.bots.map((bot) =>
            bot.id === botId
              ? {
                  ...bot,
                  groupId,
                  ...(options?.unpin ? { pinned: false } : {}),
                }
              : bot,
          ),
        ),
      }))
      try {
        const updated = await api.bots.setBotGroup(botId, groupId, options)
        set((state) => ({
          bots: sortBotSummariesForList(state.bots.map((bot) => (bot.id === botId ? updated : bot))),
        }))
        return updated
      } catch (cause) {
        set({ bots: prevBots })
        toast('error', 'Could not move bot', errorMessage(cause))
        return null
      }
    },

    deleteBot: async (botId) => {
      const targetBot = get().bots.find((bot) => bot.id === botId) ?? null
      const wasActive = get().activeBotId === botId
      await api.bots.delete(botId)
      const deletedIds = [
        botId,
        ...get()
          .bots.filter((bot) => bot.parentBotId === botId)
          .map((bot) => bot.id),
      ]
      const deletedSet = new Set(deletedIds)
      for (const id of deletedIds) {
        paginationGeneration.delete(id)
        inflightAttachments.delete(id)
        inflightKnowledge.delete(id)
        inflightSkillInclusions.delete(id)
        inflightPins.delete(id)
        inflightRoutines.delete(id)
        inflightTasks.delete(id)
        pendingTasksReload.delete(id)
        tasksGeneration.delete(id)
        eventBatcher.clear(id)
      }
      const returnParentId =
        wasActive && targetBot?.parentBotId && !deletedSet.has(targetBot.parentBotId)
          ? (get().bots.find((b) => b.id === targetBot.parentBotId)?.id ?? null)
          : null
      set((state) => {
        const transcripts = { ...state.transcripts }
        const transcriptPagination = { ...state.transcriptPagination }
        const botModels = { ...state.botModels }
        const botReasoningEfforts = { ...state.botReasoningEfforts }
        const pendingQuotes = { ...state.pendingQuotes }
        const drafts = { ...state.drafts }
        const attachmentsByBot = { ...state.attachmentsByBot }
        const attachmentsLoadedByBot = { ...state.attachmentsLoadedByBot }
        const attachmentsLoadingByBot = { ...state.attachmentsLoadingByBot }
        const attachmentsErrorByBot = { ...state.attachmentsErrorByBot }
        const referencedAttachmentsByBot = { ...state.referencedAttachmentsByBot }
        const knowledgeByBot = { ...state.knowledgeByBot }
        const memoryTagsByBot = { ...state.memoryTagsByBot }
        const knowledgeLoadedByBot = { ...state.knowledgeLoadedByBot }
        const knowledgeLoadingByBot = { ...state.knowledgeLoadingByBot }
        const knowledgeErrorByBot = { ...state.knowledgeErrorByBot }
        const skillInclusionsByBot = { ...state.skillInclusionsByBot }
        const skillInclusionsLoadedByBot = { ...state.skillInclusionsLoadedByBot }
        const skillInclusionsLoadingByBot = { ...state.skillInclusionsLoadingByBot }
        const skillInclusionsErrorByBot = { ...state.skillInclusionsErrorByBot }
        const pinsByBot = { ...state.pinsByBot }
        const pinsLoadedByBot = { ...state.pinsLoadedByBot }
        const pinsLoadingByBot = { ...state.pinsLoadingByBot }
        const pinsErrorByBot = { ...state.pinsErrorByBot }
        const latestPinByBot = { ...state.latestPinByBot }
        const referencedPinsByBot = { ...state.referencedPinsByBot }
        const routinesByBot = { ...state.routinesByBot }
        const routinesLoadedByBot = { ...state.routinesLoadedByBot }
        const routinesLoadingByBot = { ...state.routinesLoadingByBot }
        const routinesErrorByBot = { ...state.routinesErrorByBot }
        const tasksByBot = { ...state.tasksByBot }
        const tasksLoadedByBot = { ...state.tasksLoadedByBot }
        const tasksLoadingByBot = { ...state.tasksLoadingByBot }
        const tasksErrorByBot = { ...state.tasksErrorByBot }
        const countsByBot = { ...state.countsByBot }
        const toolOutputsByBot = { ...state.toolOutputsByBot }
        const teamsById = { ...state.teamsById }
        const teamLoadingById = { ...state.teamLoadingById }
        const teamErrorById = { ...state.teamErrorById }
        const teamQueryById = { ...state.teamQueryById }
        const teamLastViewedSeqById = { ...state.teamLastViewedSeqById }
        const teamCardsRevisionByTeam = { ...state.teamCardsRevisionByTeam }
        const teamCardsLastEventByTeam = { ...state.teamCardsLastEventByTeam }
        const conversationClearedAtByBot = { ...state.conversationClearedAtByBot }
        let expandedParentIds = state.expandedParentIds
        let expandedCloned = false
        for (const id of deletedIds) {
          if (id in expandedParentIds) {
            if (!expandedCloned) {
              expandedParentIds = { ...state.expandedParentIds }
              expandedCloned = true
            }
            delete expandedParentIds[id]
          }
        }
        for (const id of deletedIds) {
          delete teamsById[id]
          delete teamLoadingById[id]
          delete teamErrorById[id]
          delete teamQueryById[id]
          delete teamLastViewedSeqById[id]
          delete teamCardsRevisionByTeam[id]
          delete teamCardsLastEventByTeam[id]
          delete conversationClearedAtByBot[id]
          delete transcripts[id]
          delete transcriptPagination[id]
          delete botModels[id]
          delete botReasoningEfforts[id]
          delete pendingQuotes[id]
          delete drafts[id]
          delete attachmentsByBot[id]
          delete attachmentsLoadedByBot[id]
          delete attachmentsLoadingByBot[id]
          delete attachmentsErrorByBot[id]
          delete referencedAttachmentsByBot[id]
          delete knowledgeByBot[id]
          delete memoryTagsByBot[id]
          delete knowledgeLoadedByBot[id]
          delete knowledgeLoadingByBot[id]
          delete knowledgeErrorByBot[id]
          delete skillInclusionsByBot[id]
          delete skillInclusionsLoadedByBot[id]
          delete skillInclusionsLoadingByBot[id]
          delete skillInclusionsErrorByBot[id]
          delete pinsByBot[id]
          delete pinsLoadedByBot[id]
          delete pinsLoadingByBot[id]
          delete pinsErrorByBot[id]
          delete latestPinByBot[id]
          delete referencedPinsByBot[id]
          delete routinesByBot[id]
          delete routinesLoadedByBot[id]
          delete routinesLoadingByBot[id]
          delete routinesErrorByBot[id]
          delete tasksByBot[id]
          delete tasksLoadedByBot[id]
          delete tasksLoadingByBot[id]
          delete tasksErrorByBot[id]
          delete countsByBot[id]
          delete toolOutputsByBot[id]
          invalidateToolOutputsForBot(id)
        }
        return {
          bots: state.bots.filter((bot) => bot.id !== botId && bot.parentBotId !== botId),
          transcripts,
          transcriptPagination,
          botModels,
          botReasoningEfforts,
          pendingQuotes,
          drafts,
          attachmentsByBot,
          attachmentsLoadedByBot,
          attachmentsLoadingByBot,
          attachmentsErrorByBot,
          referencedAttachmentsByBot,
          knowledgeByBot,
          memoryTagsByBot,
          knowledgeLoadedByBot,
          knowledgeLoadingByBot,
          knowledgeErrorByBot,
          skillInclusionsByBot,
          skillInclusionsLoadedByBot,
          skillInclusionsLoadingByBot,
          skillInclusionsErrorByBot,
          pinsByBot,
          pinsLoadedByBot,
          pinsLoadingByBot,
          pinsErrorByBot,
          latestPinByBot,
          referencedPinsByBot,
          routinesByBot,
          routinesLoadedByBot,
          routinesLoadingByBot,
          routinesErrorByBot,
          tasksByBot,
          tasksLoadedByBot,
          tasksLoadingByBot,
          tasksErrorByBot,
          countsByBot,
          toolOutputsByBot,
          teamsById,
          teamLoadingById,
          teamErrorById,
          teamQueryById,
          teamLastViewedSeqById,
          teamCardsRevisionByTeam,
          teamCardsLastEventByTeam,
          conversationClearedAtByBot,
          ...(expandedCloned ? { expandedParentIds } : {}),
          activeBotId:
            state.activeBotId && deletedSet.has(state.activeBotId)
              ? returnParentId
              : state.activeBotId,
          ...(returnParentId ? { pendingSubView: 'members' as const } : {}),
        }
      })
      if (returnParentId) {
        void get().openBot(returnParentId, { subView: 'members' })
        void get().loadTeam(returnParentId)
      }
    },

    sendPrompt: async (botId, text, attachments) => {
      const trimmed = text.trim()
      const hasAttachments = Boolean(attachments?.length)
      if (!trimmed && !hasAttachments) return false
      if (get().transcriptPagination[botId]?.hasNewer) {
        await get().loadLatestMessages(botId)
      }
      const quote = get().pendingQuotes[botId] ?? undefined
      const prevDraft = get().drafts[botId] ?? ''
      set((state) => ({
        drafts: { ...state.drafts, [botId]: '' },
        pendingQuotes: { ...state.pendingQuotes, [botId]: null },
      }))
      try {
        const options =
          quote || hasAttachments
            ? {
                ...(quote ? { quote } : {}),
                ...(hasAttachments ? { attachments } : {}),
              }
            : undefined
        await api.bots.prompt(botId, trimmed, options)
        return true
      } catch (cause) {
        set((state) => ({
          drafts: { ...state.drafts, [botId]: prevDraft || text },
          pendingQuotes: { ...state.pendingQuotes, [botId]: quote ?? null },
        }))
        toast('error', 'Could not send message', errorMessage(cause))
        return false
      }
    },

    steerQueuedMessage: async (botId, queueId) => {
      try {
        await api.bots.steerQueued(botId, queueId)
      } catch (cause) {
        toast('error', 'Could not steer the bot', errorMessage(cause))
      }
    },

    removeQueuedMessage: async (botId, queueId) => {
      try {
        await api.bots.removeQueued(botId, queueId)
      } catch (cause) {
        toast('error', 'Could not remove queued message', errorMessage(cause))
      }
    },

    loadBotAttachments: async (botId, opts) => {
      if (!opts?.force && get().attachmentsLoadedByBot[botId]) {
        return get().attachmentsByBot[botId] ?? []
      }
      const existing = inflightAttachments.get(botId)
      if (existing) return existing
      set((state) => ({
        attachmentsLoadingByBot: { ...state.attachmentsLoadingByBot, [botId]: true },
        attachmentsErrorByBot: { ...state.attachmentsErrorByBot, [botId]: null },
      }))
      const promise = api.bots
        .listAttachments(botId)
        .then((result) => {
          set((state) => {
            const prevCounts = state.countsByBot[botId] ?? EMPTY_COUNTS
            const nextRef: Record<string, BotAttachmentRecord | null> = {
              ...(state.referencedAttachmentsByBot[botId] ?? {}),
            }
            const liveSet = new Set(result.attachments.map((a) => a.id))
            for (const key of Object.keys(nextRef)) {
              if (!liveSet.has(key)) nextRef[key] = null
            }
            for (const att of result.attachments) {
              nextRef[att.id] = att
            }
            return {
              attachmentsByBot: { ...state.attachmentsByBot, [botId]: result.attachments },
              attachmentsLoadedByBot: { ...state.attachmentsLoadedByBot, [botId]: true },
              attachmentsLoadingByBot: { ...state.attachmentsLoadingByBot, [botId]: false },
              attachmentsErrorByBot: { ...state.attachmentsErrorByBot, [botId]: null },
              referencedAttachmentsByBot: { ...state.referencedAttachmentsByBot, [botId]: nextRef },
              countsByBot: {
                ...state.countsByBot,
                [botId]: { ...prevCounts, attachments: result.attachments.length },
              },
            }
          })
          return result.attachments
        })
        .catch((cause) => {
          const message = errorMessage(cause)
          set((state) => ({
            attachmentsLoadingByBot: { ...state.attachmentsLoadingByBot, [botId]: false },
            attachmentsErrorByBot: { ...state.attachmentsErrorByBot, [botId]: message },
          }))
          toast('error', 'Could not load attachments', message)
          return get().attachmentsByBot[botId] ?? []
        })
        .finally(() => {
          inflightAttachments.delete(botId)
        })
      inflightAttachments.set(botId, promise)
      return promise
    },

    syncBotAttachments: ({ botId, attachments }) => {
      set((state) => {
        const prevCounts = state.countsByBot[botId] ?? EMPTY_COUNTS
        const nextRef: Record<string, BotAttachmentRecord | null> = {
          ...(state.referencedAttachmentsByBot[botId] ?? {}),
        }
        const liveSet = new Set(attachments.map((a) => a.id))
        for (const key of Object.keys(nextRef)) {
          if (!liveSet.has(key)) nextRef[key] = null
        }
        for (const att of attachments) {
          nextRef[att.id] = att
        }
        return {
          attachmentsByBot: { ...state.attachmentsByBot, [botId]: attachments },
          attachmentsLoadedByBot: { ...state.attachmentsLoadedByBot, [botId]: true },
          attachmentsLoadingByBot: { ...state.attachmentsLoadingByBot, [botId]: false },
          attachmentsErrorByBot: { ...state.attachmentsErrorByBot, [botId]: null },
          referencedAttachmentsByBot: { ...state.referencedAttachmentsByBot, [botId]: nextRef },
          countsByBot: {
            ...state.countsByBot,
            [botId]: { ...prevCounts, attachments: attachments.length },
          },
        }
      })
    },

    deleteBotAttachment: async (botId, attachmentId) => {
      try {
        const deleted = await api.bots.deleteAttachment(botId, attachmentId)
        if (deleted) {
          set((state) => {
            const nextList = (state.attachmentsByBot[botId] ?? []).filter((item) => item.id !== attachmentId)
            const prevCounts = state.countsByBot[botId] ?? EMPTY_COUNTS
            const nextCount = state.attachmentsLoadedByBot[botId]
              ? nextList.length
              : Math.max(0, prevCounts.attachments - 1)
            return {
              attachmentsByBot: { ...state.attachmentsByBot, [botId]: nextList },
              referencedAttachmentsByBot: {
                ...state.referencedAttachmentsByBot,
                [botId]: { ...(state.referencedAttachmentsByBot[botId] ?? {}), [attachmentId]: null },
              },
              countsByBot: {
                ...state.countsByBot,
                [botId]: { ...prevCounts, attachments: nextCount },
              },
            }
          })
        }
        return deleted
      } catch (cause) {
        toast('error', 'Could not delete attachment', errorMessage(cause))
        return false
      }
    },

    loadBotKnowledge: async (botId, opts) => {
      if (!opts?.force && get().knowledgeLoadedByBot[botId]) {
        return get().knowledgeByBot[botId] ?? []
      }
      const existing = inflightKnowledge.get(botId)
      if (existing) return existing
      set((state) => ({
        knowledgeLoadingByBot: { ...state.knowledgeLoadingByBot, [botId]: true },
        knowledgeErrorByBot: { ...state.knowledgeErrorByBot, [botId]: null },
      }))
      const promise = Promise.all([
        api.bots.listKnowledge(botId),
        typeof api.bots.listMemoryTags === 'function'
          ? api.bots.listMemoryTags(botId).catch(() => get().memoryTagsByBot[botId] ?? [])
          : Promise.resolve(get().memoryTagsByBot[botId] ?? []),
      ])
        .then(([items, memoryTags]) => {
          set((state) => {
            const prevCounts = state.countsByBot[botId] ?? EMPTY_COUNTS
            const includedSharedCount = state.skillInclusionsLoadedByBot[botId]
              ? (state.skillInclusionsByBot[botId] ?? []).filter((entry) => entry.effective).length
              : (prevCounts.sharedSkills ?? 0)
            return {
              knowledgeByBot: { ...state.knowledgeByBot, [botId]: items },
              memoryTagsByBot: { ...state.memoryTagsByBot, [botId]: memoryTags },
              knowledgeLoadedByBot: { ...state.knowledgeLoadedByBot, [botId]: true },
              knowledgeLoadingByBot: { ...state.knowledgeLoadingByBot, [botId]: false },
              knowledgeErrorByBot: { ...state.knowledgeErrorByBot, [botId]: null },
              countsByBot: {
                ...state.countsByBot,
                [botId]: {
                  ...prevCounts,
                  knowledge: items.length + includedSharedCount,
                  sharedSkills: includedSharedCount,
                },
              },
            }
          })
          return items
        })
        .catch((cause) => {
          const message = errorMessage(cause)
          set((state) => ({
            knowledgeLoadingByBot: { ...state.knowledgeLoadingByBot, [botId]: false },
            knowledgeErrorByBot: { ...state.knowledgeErrorByBot, [botId]: message },
          }))
          toast('error', 'Could not load knowledge', message)
          return get().knowledgeByBot[botId] ?? []
        })
        .finally(() => {
          inflightKnowledge.delete(botId)
        })
      inflightKnowledge.set(botId, promise)
      return promise
    },

    syncBotKnowledge: ({ botId, items, memoryTags }) => {
      set((state) => {
        const prevCounts = state.countsByBot[botId] ?? EMPTY_COUNTS
        const includedSharedCount = state.skillInclusionsLoadedByBot[botId]
          ? (state.skillInclusionsByBot[botId] ?? []).filter((entry) => entry.effective).length
          : (prevCounts.sharedSkills ?? 0)
        return {
          knowledgeByBot: { ...state.knowledgeByBot, [botId]: items },
          ...(memoryTags !== undefined
            ? { memoryTagsByBot: { ...state.memoryTagsByBot, [botId]: memoryTags } }
            : {}),
          knowledgeLoadedByBot: { ...state.knowledgeLoadedByBot, [botId]: true },
          knowledgeLoadingByBot: { ...state.knowledgeLoadingByBot, [botId]: false },
          knowledgeErrorByBot: { ...state.knowledgeErrorByBot, [botId]: null },
          countsByBot: {
            ...state.countsByBot,
            [botId]: {
              ...prevCounts,
              knowledge: items.length + includedSharedCount,
              sharedSkills: includedSharedCount,
            },
          },
        }
      })
    },

    saveBotMemory: async (botId, input) => {
      const result = await api.bots.saveMemory(botId, input)
      await get().loadBotKnowledge(botId, { force: true })
      return result
    },

    loadBotMemoryTags: async (botId) => {
      const tags = await api.bots.listMemoryTags(botId)
      set((state) => ({
        memoryTagsByBot: { ...state.memoryTagsByBot, [botId]: tags },
      }))
      return tags
    },

    createBotMemoryTag: async (botId, name) => {
      const res = await api.bots.createMemoryTag(botId, name)
      const tags = await api.bots.listMemoryTags(botId)
      set((state) => ({
        memoryTagsByBot: { ...state.memoryTagsByBot, [botId]: tags },
      }))
      return res
    },

    renameBotMemoryTag: async (botId, tagId, newName) => {
      const res = await api.bots.renameMemoryTag(botId, tagId, newName)
      await get().loadBotKnowledge(botId, { force: true })
      return res
    },

    deleteBotMemoryTag: async (botId, tagId) => {
      const deleted = await api.bots.deleteMemoryTag(botId, tagId)
      if (deleted) {
        await get().loadBotKnowledge(botId, { force: true })
      }
      return deleted
    },

    assignBotMemoryTag: async (botId, memoryId, tagId) => {
      const res = await api.bots.assignMemoryTag(botId, memoryId, tagId)
      await get().loadBotKnowledge(botId, { force: true })
      return res
    },

    removeBotMemoryTag: async (botId, memoryId, tagId) => {
      const res = await api.bots.removeMemoryTag(botId, memoryId, tagId)
      await get().loadBotKnowledge(botId, { force: true })
      return res
    },

    saveBotSkill: async (botId, input) => {
      const saved = await api.bots.saveSkill(botId, input)
      set((state) => {
        const existing = state.knowledgeByBot[botId] ?? []
        const rest = existing.filter((item) => item.id !== saved.id)
        const nextList = [saved, ...rest]
        const prevCounts = state.countsByBot[botId] ?? EMPTY_COUNTS
        const includedSharedCount = state.skillInclusionsLoadedByBot[botId]
          ? (state.skillInclusionsByBot[botId] ?? []).filter((entry) => entry.effective).length
          : (prevCounts.sharedSkills ?? 0)
        return {
          knowledgeByBot: { ...state.knowledgeByBot, [botId]: nextList },
          knowledgeLoadedByBot: { ...state.knowledgeLoadedByBot, [botId]: true },
          countsByBot: {
            ...state.countsByBot,
            [botId]: {
              ...prevCounts,
              knowledge: nextList.length + includedSharedCount,
              sharedSkills: includedSharedCount,
            },
          },
        }
      })
      return saved
    },

    deleteBotKnowledge: async (botId, id) => {
      try {
        const deleted = await api.bots.deleteKnowledge(botId, id)
        if (deleted) {
          set((state) => {
            const existing = state.knowledgeByBot[botId] ?? []
            const nextList = existing.filter((item) => item.id !== id)
            const prevCounts = state.countsByBot[botId] ?? EMPTY_COUNTS
            const includedSharedCount = state.skillInclusionsLoadedByBot[botId]
              ? (state.skillInclusionsByBot[botId] ?? []).filter((entry) => entry.effective).length
              : (prevCounts.sharedSkills ?? 0)
            return {
              knowledgeByBot: { ...state.knowledgeByBot, [botId]: nextList },
              countsByBot: {
                ...state.countsByBot,
                [botId]: {
                  ...prevCounts,
                  knowledge: nextList.length + includedSharedCount,
                  sharedSkills: includedSharedCount,
                },
              },
            }
          })
        }
        return deleted
      } catch (cause) {
        toast('error', 'Could not remove knowledge item', errorMessage(cause))
        return false
      }
    },

    openSkillLibrary: (ref = null) => {
      const prevActive = get().activeBotId
      if (prevActive) eventBatcher.flush(prevActive)
      set({
        activeBotId: null,
        skillLibraryOpen: true,
        skillLibrarySelectedRef: ref,
        error: null,
      })
      void get().loadSkillLibrary({ force: true })
    },

    closeSkillLibrary: () => {
      set({ skillLibraryOpen: false, skillLibrarySelectedRef: null })
    },

    loadSkillLibrary: async (opts) => {
      if (!opts?.force && get().skillLibraryLoaded && get().skillLibrary) {
        return get().skillLibrary
      }
      if (!opts?.force && inflightSkillLibrary) return inflightSkillLibrary
      set({ skillLibraryLoading: true, skillLibraryError: null })
      const promise = api.bots
        .listSkillLibrary()
        .then((result) => {
          set({
            skillLibrary: result,
            skillLibraryLoaded: true,
            skillLibraryLoading: false,
            skillLibraryError: null,
          })
          return result
        })
        .catch((cause) => {
          const message = errorMessage(cause)
          set({ skillLibraryLoading: false, skillLibraryError: message })
          return get().skillLibrary
        })
        .finally(() => {
          if (inflightSkillLibrary === promise) inflightSkillLibrary = null
        })
      inflightSkillLibrary = promise
      return promise
    },

    observeSkillLibraryChanged: (payload) => {
      set((state) => ({ skillLibraryRevision: state.skillLibraryRevision + 1 }))
      const state = get()
      if (state.skillLibraryOpen || state.skillLibraryLoaded) {
        void state.loadSkillLibrary({ force: true })
      }
      const affected = new Set(payload.affectedBotIds ?? [])
      const loadedBots = Object.keys(state.skillInclusionsLoadedByBot).filter(
        (id) => state.skillInclusionsLoadedByBot[id],
      )
      const botsToRefresh =
        affected.size > 0
          ? loadedBots.filter((id) => affected.has(id))
          : loadedBots
      if (
        state.activeBotId &&
        !botsToRefresh.includes(state.activeBotId) &&
        (affected.size === 0 || affected.has(state.activeBotId))
      ) {
        botsToRefresh.push(state.activeBotId)
      }
      for (const botId of botsToRefresh) {
        void state.loadBotSkillInclusions(botId, { force: true })
      }
    },

    loadBotSkillInclusions: async (botId, opts) => {
      if (!opts?.force && get().skillInclusionsLoadedByBot[botId]) {
        return get().skillInclusionsByBot[botId] ?? []
      }
      const existing = inflightSkillInclusions.get(botId)
      if (!opts?.force && existing) return existing
      set((state) => ({
        skillInclusionsLoadingByBot: { ...state.skillInclusionsLoadingByBot, [botId]: true },
        skillInclusionsErrorByBot: { ...state.skillInclusionsErrorByBot, [botId]: null },
      }))
      const promise = api.bots
        .listBotSkillInclusions(botId)
        .then((entries) => {
          set((state) => {
            const prevCounts = state.countsByBot[botId] ?? EMPTY_COUNTS
            const localCount = state.knowledgeLoadedByBot[botId]
              ? (state.knowledgeByBot[botId] ?? []).length
              : Math.max(0, prevCounts.knowledge - (prevCounts.sharedSkills ?? 0))
            const sharedCount = entries.filter((e) => e.effective).length
            return {
              skillInclusionsByBot: { ...state.skillInclusionsByBot, [botId]: entries },
              skillInclusionsLoadedByBot: { ...state.skillInclusionsLoadedByBot, [botId]: true },
              skillInclusionsLoadingByBot: { ...state.skillInclusionsLoadingByBot, [botId]: false },
              skillInclusionsErrorByBot: { ...state.skillInclusionsErrorByBot, [botId]: null },
              countsByBot: {
                ...state.countsByBot,
                [botId]: { ...prevCounts, knowledge: localCount + sharedCount, sharedSkills: sharedCount },
              },
            }
          })
          return entries
        })
        .catch((cause) => {
          const message = errorMessage(cause)
          set((state) => ({
            skillInclusionsLoadingByBot: { ...state.skillInclusionsLoadingByBot, [botId]: false },
            skillInclusionsErrorByBot: { ...state.skillInclusionsErrorByBot, [botId]: message },
          }))
          return get().skillInclusionsByBot[botId] ?? []
        })
        .finally(() => {
          if (inflightSkillInclusions.get(botId) === promise) {
            inflightSkillInclusions.delete(botId)
          }
        })
      inflightSkillInclusions.set(botId, promise)
      return promise
    },

    setBotSkillInclusion: async (botId, ref, mode) => {
      const entries = await api.bots.setBotSkillInclusion(botId, ref, mode)
      set((state) => {
        const prevCounts = state.countsByBot[botId] ?? EMPTY_COUNTS
        const localCount = state.knowledgeLoadedByBot[botId]
          ? (state.knowledgeByBot[botId] ?? []).length
          : Math.max(0, prevCounts.knowledge - (prevCounts.sharedSkills ?? 0))
        const sharedCount = entries.filter((e) => e.effective).length
        return {
          skillInclusionsByBot: { ...state.skillInclusionsByBot, [botId]: entries },
          skillInclusionsLoadedByBot: { ...state.skillInclusionsLoadedByBot, [botId]: true },
          skillInclusionsErrorByBot: { ...state.skillInclusionsErrorByBot, [botId]: null },
          countsByBot: {
            ...state.countsByBot,
            [botId]: { ...prevCounts, knowledge: localCount + sharedCount, sharedSkills: sharedCount },
          },
        }
      })
      if (get().skillLibraryLoaded) {
        void get().loadSkillLibrary({ force: true })
      }
      return entries
    },

    saveLibrarySkill: async (input) => {
      const result = await api.bots.saveLibrarySkill(input)
      void get().loadSkillLibrary({ force: true })
      return result
    },

    setLibrarySkillIncludeInAllBots: async (ref, includeInAllBots) => {
      const result = await api.bots.setLibrarySkillIncludeInAllBots(ref, includeInAllBots)
      void get().loadSkillLibrary({ force: true })
      return result
    },

    deleteLibrarySkill: async (id) => {
      const result = await api.bots.deleteLibrarySkill(id)
      void get().loadSkillLibrary({ force: true })
      return result
    },

    copyBotSkillToLibrary: async (botId, knowledgeId, options) => {
      const created = await api.bots.copyBotSkillToLibrary(botId, knowledgeId, options)
      void get().loadSkillLibrary({ force: true })
      void get().loadBotSkillInclusions(botId, { force: true })
      return created
    },

    duplicateLibrarySkillToBot: async (botId, librarySkillId, options) => {
      const created = await api.bots.duplicateLibrarySkillToBot(botId, librarySkillId, options)
      set((state) => {
        const existing = state.knowledgeByBot[botId] ?? []
        const nextList = [created.skill, ...existing.filter((item) => item.id !== created.skill.id)]
        const prevCounts = state.countsByBot[botId] ?? EMPTY_COUNTS
        const nextInclusions = state.skillInclusionsLoadedByBot[botId]
          ? (state.skillInclusionsByBot[botId] ?? []).map((entry) =>
              created.unlinkedLibrary &&
              entry.source === 'library' &&
              entry.id === String(librarySkillId)
                ? { ...entry, effective: false, includedViaAllBots: false }
                : entry,
            )
          : undefined
        const includedSharedCount = nextInclusions
          ? nextInclusions.filter((entry) => entry.effective).length
          : Math.max(0, (prevCounts.sharedSkills ?? 0) - (created.unlinkedLibrary ? 1 : 0))
        return {
          knowledgeByBot: { ...state.knowledgeByBot, [botId]: nextList },
          knowledgeLoadedByBot: { ...state.knowledgeLoadedByBot, [botId]: true },
          ...(nextInclusions
            ? { skillInclusionsByBot: { ...state.skillInclusionsByBot, [botId]: nextInclusions } }
            : {}),
          countsByBot: {
            ...state.countsByBot,
            [botId]: {
              ...prevCounts,
              knowledge: nextList.length + includedSharedCount,
              sharedSkills: includedSharedCount,
            },
          },
        }
      })
      void get().loadBotKnowledge(botId, { force: true })
      void get().loadBotAttachments(botId, { force: true })
      void get().loadBotSkillInclusions(botId, { force: true })
      return created
    },

    removeBotSkillAmendment: async (botId, librarySkillId) => {
      const result = await api.bots.removeBotSkillAmendment(botId, librarySkillId)
      set((state) => ({
        skillLibraryRevision: state.skillLibraryRevision + 1,
      }))
      void get().loadBotSkillInclusions(botId, { force: true })
      if (get().skillLibraryLoaded) {
        void get().loadSkillLibrary({ force: true })
      }
      return result
    },

    addExternalSkillSource: async (input) => {
      const source = await api.bots.addExternalSkillSource(input)
      void get().loadSkillLibrary({ force: true })
      return source
    },

    setExternalSkillSourceEnabled: async (sourceId, enabled) => {
      const source = await api.bots.setExternalSkillSourceEnabled(sourceId, enabled)
      void get().loadSkillLibrary({ force: true })
      return source
    },

    removeExternalSkillSource: async (sourceId) => {
      const removed = await api.bots.removeExternalSkillSource(sourceId)
      void get().loadSkillLibrary({ force: true })
      return removed
    },

    rescanExternalSkillSources: async (sourceId) => {
      const result = await api.bots.rescanExternalSkillSources(sourceId)
      void get().loadSkillLibrary({ force: true })
      return result
    },

    loadBotPins: async (botId, opts) => {
      if (!opts?.force && get().pinsLoadedByBot[botId]) {
        return get().pinsByBot[botId] ?? []
      }
      const existing = inflightPins.get(botId)
      if (existing) return existing
      set((state) => ({
        pinsLoadingByBot: { ...state.pinsLoadingByBot, [botId]: true },
        pinsErrorByBot: { ...state.pinsErrorByBot, [botId]: null },
      }))
      const promise = api.bots
        .listPinnedMessages(botId)
        .then((pins) => {
          set((state) => {
            const prevCounts = state.countsByBot[botId] ?? EMPTY_COUNTS
            const refPins: Record<number, BotMessagePin> = {}
            for (const pin of pins) refPins[pin.messageId] = pin
            return {
              pinsByBot: { ...state.pinsByBot, [botId]: pins },
              pinsLoadedByBot: { ...state.pinsLoadedByBot, [botId]: true },
              pinsLoadingByBot: { ...state.pinsLoadingByBot, [botId]: false },
              pinsErrorByBot: { ...state.pinsErrorByBot, [botId]: null },
              latestPinByBot: { ...state.latestPinByBot, [botId]: pins[0] ?? null },
              referencedPinsByBot: { ...state.referencedPinsByBot, [botId]: refPins },
              countsByBot: {
                ...state.countsByBot,
                [botId]: { ...prevCounts, pins: pins.length },
              },
            }
          })
          return pins
        })
        .catch((cause) => {
          const message = errorMessage(cause)
          set((state) => ({
            pinsLoadingByBot: { ...state.pinsLoadingByBot, [botId]: false },
            pinsErrorByBot: { ...state.pinsErrorByBot, [botId]: message },
          }))
          toast('error', 'Could not load pinned messages', message)
          return get().pinsByBot[botId] ?? []
        })
        .finally(() => {
          inflightPins.delete(botId)
        })
      inflightPins.set(botId, promise)
      return promise
    },

    syncBotPins: ({ botId, pins }) => {
      set((state) => {
        const prevCounts = state.countsByBot[botId] ?? EMPTY_COUNTS
        const refPins: Record<number, BotMessagePin> = {}
        for (const pin of pins) refPins[pin.messageId] = pin
        return {
          pinsByBot: { ...state.pinsByBot, [botId]: pins },
          pinsLoadedByBot: { ...state.pinsLoadedByBot, [botId]: true },
          pinsLoadingByBot: { ...state.pinsLoadingByBot, [botId]: false },
          pinsErrorByBot: { ...state.pinsErrorByBot, [botId]: null },
          latestPinByBot: { ...state.latestPinByBot, [botId]: pins[0] ?? null },
          referencedPinsByBot: { ...state.referencedPinsByBot, [botId]: refPins },
          countsByBot: {
            ...state.countsByBot,
            [botId]: { ...prevCounts, pins: pins.length },
          },
        }
      })
    },

    setMessagePinned: async (botId, messageId, pinned) => {
      try {
        const pins = await api.bots.setMessagePinned(botId, messageId, pinned)
        set((state) => {
          const prevCounts = state.countsByBot[botId] ?? EMPTY_COUNTS
          const refPins: Record<number, BotMessagePin> = {}
          for (const pin of pins) refPins[pin.messageId] = pin
          return {
            pinsByBot: { ...state.pinsByBot, [botId]: pins },
            pinsLoadedByBot: { ...state.pinsLoadedByBot, [botId]: true },
            latestPinByBot: { ...state.latestPinByBot, [botId]: pins[0] ?? null },
            referencedPinsByBot: { ...state.referencedPinsByBot, [botId]: refPins },
            countsByBot: {
              ...state.countsByBot,
              [botId]: { ...prevCounts, pins: pins.length },
            },
          }
        })
        return pins
      } catch (cause) {
        toast('error', pinned ? 'Could not pin message' : 'Could not unpin message', errorMessage(cause))
        return null
      }
    },

    loadBotRoutines: async (botId, opts) => {
      if (!opts?.force && get().routinesLoadedByBot[botId]) {
        return get().routinesByBot[botId] ?? []
      }
      const existing = inflightRoutines.get(botId)
      if (existing) return existing
      set((state) => ({
        routinesLoadingByBot: { ...state.routinesLoadingByBot, [botId]: true },
        routinesErrorByBot: { ...state.routinesErrorByBot, [botId]: null },
      }))
      const promise = api.bots
        .listRoutines(botId)
        .then((routines) => {
          set((state) => {
            const prevCounts = state.countsByBot[botId] ?? EMPTY_COUNTS
            return {
              routinesByBot: { ...state.routinesByBot, [botId]: routines },
              routinesLoadedByBot: { ...state.routinesLoadedByBot, [botId]: true },
              routinesLoadingByBot: { ...state.routinesLoadingByBot, [botId]: false },
              routinesErrorByBot: { ...state.routinesErrorByBot, [botId]: null },
              countsByBot: {
                ...state.countsByBot,
                [botId]: { ...prevCounts, routines: routines.length },
              },
            }
          })
          return routines
        })
        .catch((cause) => {
          const message = errorMessage(cause)
          set((state) => ({
            routinesLoadingByBot: { ...state.routinesLoadingByBot, [botId]: false },
            routinesErrorByBot: { ...state.routinesErrorByBot, [botId]: message },
          }))
          throw cause
        })
        .finally(() => {
          inflightRoutines.delete(botId)
        })
      inflightRoutines.set(botId, promise)
      return promise
    },

    syncBotRoutines: ({ botId, routines }) =>
      set((state) => {
        const prevCounts = state.countsByBot[botId] ?? EMPTY_COUNTS
        return {
          routinesByBot: { ...state.routinesByBot, [botId]: routines },
          routinesLoadedByBot: { ...state.routinesLoadedByBot, [botId]: true },
          routinesLoadingByBot: { ...state.routinesLoadingByBot, [botId]: false },
          routinesErrorByBot: { ...state.routinesErrorByBot, [botId]: null },
          countsByBot: {
            ...state.countsByBot,
            [botId]: { ...prevCounts, routines: routines.length },
          },
        }
      }),

    setBotRoutineEnabled: async (botId, routineId, enabled) => {
      const prev = get().routinesByBot[botId]
      try {
        const updated = await api.bots.setRoutineEnabled(botId, routineId, enabled)
        set((state) => ({
          routinesByBot: {
            ...state.routinesByBot,
            [botId]: (state.routinesByBot[botId] ?? []).map((item) => (item.id === routineId ? updated : item)),
          },
          routinesLoadedByBot: { ...state.routinesLoadedByBot, [botId]: true },
        }))
        return updated
      } catch (cause) {
        if (prev) {
          set((state) => ({
            routinesByBot: { ...state.routinesByBot, [botId]: prev },
          }))
        }
        toast('error', enabled ? 'Could not enable routine' : 'Could not pause routine', errorMessage(cause))
        return null
      }
    },

    deleteBotRoutine: async (botId, routineId) => {
      try {
        const deleted = await api.bots.deleteRoutine(botId, routineId)
        set((state) => {
          const nextList = (state.routinesByBot[botId] ?? []).filter((item) => item.id !== routineId)
          const prevCounts = state.countsByBot[botId] ?? EMPTY_COUNTS
          return {
            routinesByBot: { ...state.routinesByBot, [botId]: nextList },
            routinesLoadedByBot: { ...state.routinesLoadedByBot, [botId]: true },
            countsByBot: {
              ...state.countsByBot,
              [botId]: { ...prevCounts, routines: nextList.length },
            },
          }
        })
        return deleted
      } catch (cause) {
        toast('error', 'Could not delete routine', errorMessage(cause))
        return false
      }
    },

    runBotRoutineNow: async (botId, routineId) => {
      try {
        const { routine } = await api.bots.runRoutineNow(botId, routineId)
        set((state) => ({
          routinesByBot: {
            ...state.routinesByBot,
            [botId]: (state.routinesByBot[botId] ?? []).map((item) => (item.id === routineId ? routine : item)),
          },
          routinesLoadedByBot: { ...state.routinesLoadedByBot, [botId]: true },
        }))
        return true
      } catch (cause) {
        toast('error', 'Could not run routine', errorMessage(cause))
        return false
      }
    },

    loadToolOutput: async (botId, messageId) => {
      const cached = get().toolOutputsByBot[botId]?.[messageId]
      if (cached) return cached
      const key = `${botId}:${messageId}`
      const existing = inflightToolOutputs.get(key)
      if (existing) return existing
      const epoch = toolOutputEpoch.get(key) ?? 0
      const promise = api.bots
        .getToolOutput(botId, messageId)
        .then((detail) => {
          if ((toolOutputEpoch.get(key) ?? 0) !== epoch) {
            return null
          }
          if (detail) {
            set((state) => ({
              toolOutputsByBot: {
                ...state.toolOutputsByBot,
                [botId]: { ...(state.toolOutputsByBot[botId] ?? {}), [messageId]: detail },
              },
            }))
          }
          return detail
        })
        .finally(() => {
          if (inflightToolOutputs.get(key) === promise) {
            inflightToolOutputs.delete(key)
          }
        })
      inflightToolOutputs.set(key, promise)
      return promise
    },

    abortBot: async (botId) => {
      eventBatcher.flush(botId)
      try {
        await api.bots.abort(botId)
      } catch (cause) {
        toast('error', 'Could not stop the bot', errorMessage(cause))
      }
    },

    compactBot: async (botId, customInstructions) => {
      try {
        await api.bots.compact(botId, customInstructions)
        return true
      } catch (cause) {
        toast('error', 'Could not compact conversation', errorMessage(cause))
        return false
      }
    },

    newConversation: async (botId) => {
      try {
        const result = await api.bots.newConversation(botId)
        get().observeConversationCleared({
          botId: result.botId,
          clearedAt: result.clearedAt,
          deletedMessages: result.deletedMessages,
          deletedPins: result.deletedPins,
          deletedAttachments: result.deletedAttachments,
          purgedQueued: result.purgedQueued,
        })
        toast('info', 'New conversation started')
        return true
      } catch (cause) {
        toast('error', 'Could not start a new conversation', errorMessage(cause))
        return false
      }
    },

    setBotModel: async (botId, model) => {
      try {
        const detail = await api.bots.setModel(botId, model)
        adoptDetail(detail)
      } catch (cause) {
        toast('error', 'Could not change bot model', errorMessage(cause))
      }
    },

    setBotReasoningEffort: async (botId, effort) => {
      try {
        const detail = await api.bots.setReasoningEffort(botId, effort)
        adoptDetail(detail)
      } catch (cause) {
        toast('error', 'Could not change reasoning effort', errorMessage(cause))
      }
    },

    setBotShowThinkingAndTools: async (botId, show) => {
      try {
        await get().updateBot(botId, { settings: { showThinkingAndTools: show } })
      } catch (cause) {
        toast('error', 'Could not update bot view setting', errorMessage(cause))
      }
    },

    answerApproval: async (requestId, answer) => {
      await api.bots.answer(requestId, answer)
    },

    setPendingQuote: (botId, quote) =>
      set((state) => ({
        pendingQuotes: { ...state.pendingQuotes, [botId]: quote },
      })),

    setDraft: (botId, text) =>
      set((state) => ({
        drafts: { ...state.drafts, [botId]: text },
      })),

    loadBotTasks: async (botId, opts) => {
      if (!opts?.force && get().tasksLoadedByBot[botId]) {
        return get().tasksByBot[botId] ?? []
      }
      const existing = inflightTasks.get(botId)
      if (existing) {
        if (opts?.force) {
          pendingTasksReload.add(botId)
          tasksGeneration.set(botId, (tasksGeneration.get(botId) ?? 0) + 1)
        }
        return existing
      }
      const gen = (tasksGeneration.get(botId) ?? 0) + 1
      tasksGeneration.set(botId, gen)
      pendingTasksReload.delete(botId)
      set((state) => ({
        tasksLoadingByBot: { ...state.tasksLoadingByBot, [botId]: true },
        tasksErrorByBot: { ...state.tasksErrorByBot, [botId]: null },
      }))
      const promise = api.bots
        .listTasks(botId, { includeTerminal: true, limit: 100 })
        .then((res) => {
          const stale = tasksGeneration.get(botId) !== gen || pendingTasksReload.has(botId)
          if (!stale) {
            set((state) => {
              const prevCounts = state.countsByBot[botId] ?? EMPTY_COUNTS
              return {
                tasksByBot: { ...state.tasksByBot, [botId]: res.tasks },
                tasksLoadedByBot: { ...state.tasksLoadedByBot, [botId]: true },
                tasksLoadingByBot: { ...state.tasksLoadingByBot, [botId]: false },
                tasksErrorByBot: { ...state.tasksErrorByBot, [botId]: null },
                countsByBot: {
                  ...state.countsByBot,
                  [botId]: { ...prevCounts, activeTasks: res.activeCount },
                },
              }
            })
          }
          return res.tasks
        })
        .catch((cause) => {
          const stale = tasksGeneration.get(botId) !== gen || pendingTasksReload.has(botId)
          if (!stale) {
            const message = errorMessage(cause)
            set((state) => ({
              tasksLoadingByBot: { ...state.tasksLoadingByBot, [botId]: false },
              tasksErrorByBot: { ...state.tasksErrorByBot, [botId]: message },
            }))
          }
          throw cause
        })
        .finally(() => {
          if (inflightTasks.get(botId) === promise) {
            inflightTasks.delete(botId)
          }
          if (pendingTasksReload.delete(botId)) {
            const state = get()
            const stillPresent =
              state.bots.some((b) => b.id === botId) ||
              state.activeBotId === botId ||
              Boolean(state.tasksLoadedByBot[botId]) ||
              Object.values(state.teamsById).some((team) => team.participants.some((p) => p.botId === botId))
            if (stillPresent) {
              void get().loadBotTasks(botId, { force: true }).catch(() => undefined)
            }
          }
        })
      inflightTasks.set(botId, promise)
      return promise
    },

    syncBotTasks: ({ botId, activeSummary }) => {
      tasksGeneration.set(botId, (tasksGeneration.get(botId) ?? 0) + 1)
      set((state) => {
        const prevCounts = state.countsByBot[botId] ?? EMPTY_COUNTS
        const nextBots = state.bots.map((b) =>
          b.id === botId
            ? { ...b, activeTasks: activeSummary.activeCount > 0 ? activeSummary : null }
            : b,
        )
        const nextTeams = { ...state.teamsById }
        for (const [teamId, detail] of Object.entries(nextTeams)) {
          if (detail.participants.some((p) => p.botId === botId)) {
            nextTeams[teamId] = {
              ...detail,
              participants: detail.participants.map((p) =>
                p.botId === botId
                  ? { ...p, activeTasks: activeSummary.activeCount > 0 ? activeSummary : null }
                  : p,
              ),
            }
          }
        }
        return {
          bots: nextBots,
          teamsById: nextTeams,
          countsByBot: {
            ...state.countsByBot,
            [botId]: { ...prevCounts, activeTasks: activeSummary.activeCount },
          },
        }
      })
      if (get().tasksLoadedByBot[botId] || inflightTasks.has(botId)) {
        void get().loadBotTasks(botId, { force: true }).catch(() => undefined)
      }
    },

    cancelBotTask: async (botId, taskId) => {
      try {
        const res = await api.bots.cancelTask(botId, taskId)
        if (get().tasksLoadedByBot[botId] || inflightTasks.has(botId)) {
          void get().loadBotTasks(botId, { force: true }).catch(() => undefined)
        }
        return res
      } catch (cause) {
        return {
          ok: false,
          taskId,
          outcome: 'failed',
          code: 'cancel_failed',
          error: errorMessage(cause),
        }
      }
    },

    reset: () => {
      lastAutoExpandedActiveBotId = null
      paginationGeneration.clear()
      inflightAttachments.clear()
      inflightKnowledge.clear()
      inflightSkillInclusions.clear()
      inflightSkillLibrary = null
      inflightPins.clear()
      inflightRoutines.clear()
      inflightTasks.clear()
      pendingTasksReload.clear()
      tasksGeneration.clear()
      invalidateAllToolOutputs()
      eventBatcher.clearAll()
      set({ ...INITIAL_STATE })
    },
  }
})
