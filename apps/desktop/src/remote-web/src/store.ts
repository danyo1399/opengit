/**
 * Zustand store for the dedicated Remote Web Bots client.
 * Manages auth session, live SSE updates via the shared stream event batcher
 * and `applyAgentChatEvents` reducer, reconnect snapshot refresh, URL routing,
 * theme preference, and toast notifications.
 */
import { create } from 'zustand'
import type { RemoteBotSubView } from './chatHeader'
import {
  applyAgentChatEvents,
  EMPTY_TRANSCRIPT,
  type AgentApproval,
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
  type BotBuiltinGroupCollapseState,
  type BotTeamCardsLiveEventPayload,
  type BotTeamDetail,
  type BotTeamEventFilter,
  type BotTeamLiveEventPayload,
  type BotTeamQueryOptions,
  type BotCliHarnessInfo,
  type BotConversationClearedEvent,
  type BotDetailCounts,
  type BotGroup,
  type BotKnowledgeItem,
  type BotMemoryTagItem,
  type BotMessagePin,
  type BotSkillInclusionItem,
  type BotSkillInclusionMode,
  type BotTaskCancelResult,
  type BotTasksChangedPayload,
  type BotTaskSummary,
  type BotToolOutputDetail,
  type BotTranscriptPaginationState,
  type CopyBotSkillToLibraryResult,
  type CreateBotInput,
  type DeleteLibrarySkillResult,
  type DuplicateLibrarySkillToBotResult,
  type ExternalSkillSourceRescanResult,
  type MessageQuote,
  type RemoveBotSkillAmendmentResult,
  type SaveBotMemoryInput,
  type SaveBotMemoryResult,
  type SaveLibrarySkillResult,
  type SetSkillIncludeAllResult,
  type SharedSkillSourceKind,
  type SkillLibraryChangedEvent,
  type SubBotEntryOrigin,
  type UpdateBotInput,
} from '@shared/bots'
import {
  MAX_NOTIFICATIONS,
  compareNotificationsDesc,
  isValidNotificationId,
} from '@shared/notifications'
import type {
  RemoteWebAppNotification,
  RemoteWebAttachmentRecord,
  RemoteWebBotDetailResponse,
  RemoteWebBotSummary,
  RemoteWebDegradedInfo,
  RemoteWebExternalSkillSourceRecord,
  RemoteWebMcpServerSummary,
  RemoteWebNotificationsChangedEvent,
  RemoteWebSkillLibraryListResponse,
  RemoteWebSseEventMap,
  RemoteWebWorkflowDetailResponse,
  RemoteWebWorkflowRunDetailResponse,
  RemoteWebWorkflowSummary,
  RemoteWebWorkflowsChangedEvent,
} from '@shared/remoteWeb'
import {
  applyMessageCollapseMaxHeightCssVar,
  MESSAGE_COLLAPSE_MAX_LINES,
  normalizeMessageCollapseMaxLines,
} from '@shared/messageCollapse'
import type { BotRoutine, BotRoutinesChangedPayload } from '@shared/routines'
import { clampReasoningEffort, DEFAULT_AI_REASONING_EFFORT, modelReasoningLevels } from '@shared/settings'
import type { AiModelRef, AiReasoningEffort, ThemeId } from '@shared/types'
import { createStreamEventBatcher } from '@renderer/components/chat/streamEventBatcher'
import {
  RemoteApiError,
  isRemoteNetworkError,
  openRemoteEventStream,
  remoteApi,
  remoteErrorMessage,
  setUnauthorizedHandler,
} from './api'
import {
  applyDocumentZoom,
  readStoredZoomPercent,
  REMOTE_ZOOM_DEFAULT_PERCENT,
  stepZoomPercent,
  writeStoredZoomPercent,
} from './displayZoom'
import { bestEffortUnsubscribeBrowserPush } from './pushNotifications'

export type AuthStatus = 'checking' | 'offline' | 'unauthenticated' | 'authenticated'
export type ConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'reconnecting'
export type ThemePreference = 'system' | ThemeId

export interface RemoteToast {
  id: number
  tone: 'info' | 'error'
  title: string
  detail?: string
}

const THEME_STORAGE_KEY = 'opengit-remote-theme'

function loadStoredThemePreference(): ThemePreference {
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY)
    if (raw === 'dark' || raw === 'light' || raw === 'system') return raw
  } catch {
    // Ignore storage access errors.
  }
  return 'system'
}

export function resolveEffectiveTheme(pref: ThemePreference, serverTheme?: ThemeId): ThemeId {
  if (pref === 'dark' || pref === 'light') return pref
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'
  }
  return serverTheme ?? 'dark'
}

export function applyDocumentTheme(theme: ThemeId): void {
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.theme = theme
  }
}

function applyDocumentCollapseMaxLines(maxLines: number): void {
  if (typeof document !== 'undefined') {
    applyMessageCollapseMaxHeightCssVar(document.documentElement, maxLines)
  }
}

export function parseBotIdFromPathname(pathname: string): string | null {
  const match = /^\/b\/([^/]+)\/?$/.exec(pathname)
  if (!match) return null
  try {
    return decodeURIComponent(match[1])
  } catch {
    return null
  }
}

export function botUrlPath(botId: string | null): string {
  return botId ? `/b/${encodeURIComponent(botId)}` : '/'
}

export interface ParsedNotificationRoute {
  isNotifications: true
  notificationId: string | null
  invalidId?: string
}

export function parseNotificationRouteFromPathname(pathname: string): ParsedNotificationRoute | null {
  const trimmed = pathname.replace(/\/+$/, '') || '/'
  if (trimmed === '/notifications') {
    return { isNotifications: true, notificationId: null }
  }
  const match = /^\/notifications\/([^/]+)$/.exec(trimmed)
  if (!match) return null
  try {
    const decoded = decodeURIComponent(match[1]!)
    if (isValidNotificationId(decoded)) {
      return { isNotifications: true, notificationId: decoded }
    }
    return { isNotifications: true, notificationId: null, invalidId: decoded || match[1]! }
  } catch {
    return { isNotifications: true, notificationId: null, invalidId: match[1]! }
  }
}

export function notificationsUrlPath(notificationId?: string | null): string {
  return notificationId && isValidNotificationId(notificationId)
    ? `/notifications/${encodeURIComponent(notificationId)}`
    : '/notifications'
}

function upsertRemoteNotification(
  items: readonly RemoteWebAppNotification[],
  next: RemoteWebAppNotification,
): RemoteWebAppNotification[] {
  const filtered = items.filter((item) => item.id !== next.id)
  filtered.push(next)
  filtered.sort(compareNotificationsDesc)
  return filtered.slice(0, MAX_NOTIFICATIONS)
}

export interface RemoteBotsStore {
  authStatus: AuthStatus
  apiKeyConfigured: boolean
  profileName: string
  serverTheme: ThemeId
  themePreference: ThemePreference
  zoomPercent: number
  connectionStatus: ConnectionStatus
  sessionNotice: string | null
  offlineReason: string | null
  retryingBootstrap: boolean

  bots: RemoteWebBotSummary[]
  groups: BotGroup[]
  builtinGroupCollapsed: BotBuiltinGroupCollapseState
  mcpServers: RemoteWebMcpServerSummary[]
  loaded: boolean
  loading: boolean
  error: string | null
  degraded: RemoteWebDegradedInfo | null
  models: AgentModelInfo[]
  defaultModel: AgentModelInfo | null
  defaultReasoningEffort: AiReasoningEffort
  cliHarnesses: BotCliHarnessInfo[]
  messageCollapseMaxLines: number

  activeBotId: string | null
  loadingBotId: string | null
  transcripts: Record<string, AgentTranscript>
  transcriptPagination: Record<string, BotTranscriptPaginationState>
  botModels: Record<string, AgentModelInfo | null>
  botReasoningEfforts: Record<string, AiReasoningEffort>
  pendingQuotes: Record<string, MessageQuote | null>
  drafts: Record<string, string>
  attachmentsByBot: Record<string, RemoteWebAttachmentRecord[]>
  attachmentsLoadedByBot: Record<string, boolean>
  attachmentsLoadingByBot: Record<string, boolean>
  attachmentsErrorByBot: Record<string, string | null>
  referencedAttachmentsByBot: Record<string, Record<string, RemoteWebAttachmentRecord | null>>
  knowledgeByBot: Record<string, BotKnowledgeItem[]>
  memoryTagsByBot: Record<string, BotMemoryTagItem[]>
  knowledgeLoadedByBot: Record<string, boolean>
  knowledgeLoadingByBot: Record<string, boolean>
  knowledgeErrorByBot: Record<string, string | null>
  pinsByBot: Record<string, BotMessagePin[]>
  pinsLoadedByBot: Record<string, boolean>
  pinsLoadingByBot: Record<string, boolean>
  pinsErrorByBot: Record<string, string | null>
  latestPinByBot: Record<string, BotMessagePin | null>
  referencedPinsByBot: Record<string, Record<number, BotMessagePin>>
  routinesByBot: Record<string, BotRoutine[]>
  routinesLoadedByBot: Record<string, boolean>
  routinesLoadingByBot: Record<string, boolean>
  routinesErrorByBot: Record<string, string | null>
  workflowsByBot: Record<string, RemoteWebWorkflowSummary[]>
  workflowsLoadedByBot: Record<string, boolean>
  workflowsLoadingByBot: Record<string, boolean>
  workflowsErrorByBot: Record<string, string | null>
  workflowDetailsByKey: Record<string, RemoteWebWorkflowDetailResponse>
  workflowDetailLoadingByKey: Record<string, boolean>
  workflowDetailErrorByKey: Record<string, string | null>
  workflowRunDetailsByKey: Record<string, RemoteWebWorkflowRunDetailResponse>
  workflowRunDetailLoadingByKey: Record<string, boolean>
  workflowRunDetailErrorByKey: Record<string, string | null>
  countsByBot: Record<string, BotDetailCounts>
  toolOutputsByBot: Record<string, Record<number, BotToolOutputDetail>>
  conversationClearedAtByBot: Record<string, number>
  profileTimezone: string | null
  skillLibraryOpen: boolean
  skillLibrarySelectedRef: { source: SharedSkillSourceKind; id: string } | null
  skillLibrary: RemoteWebSkillLibraryListResponse | null
  skillLibraryLoaded: boolean
  skillLibraryLoading: boolean
  skillLibraryError: string | null
  skillLibraryRevision: number
  reconnectEpoch: number
  skillInclusionsByBot: Record<string, BotSkillInclusionItem[]>
  skillInclusionsLoadedByBot: Record<string, boolean>
  skillInclusionsLoadingByBot: Record<string, boolean>
  skillInclusionsErrorByBot: Record<string, string | null>
  pendingSubView: RemoteBotSubView | null
  pendingJumpTarget: { botId: string; messageId?: string; notificationId?: string } | null
  pendingBoardTarget: { teamId: string; boardId?: string; cardId?: string } | null
  notifications: RemoteWebAppNotification[]
  notificationsLoaded: boolean
  notificationsLoading: boolean
  notificationsOpen: boolean
  selectedNotificationId: string | null
  missingNotificationId: string | null
  expandedParentIds: Record<string, true>
  subBotEntryOrigin: SubBotEntryOrigin
  tasksByBot: Record<string, BotTaskSummary[]>
  tasksLoadedByBot: Record<string, boolean>
  tasksLoadingByBot: Record<string, boolean>
  tasksErrorByBot: Record<string, string | null>
  teamsById: Record<string, BotTeamDetail>
  teamLoadingById: Record<string, boolean>
  teamErrorById: Record<string, string | null>
  teamQueryById: Record<string, { filter: BotTeamEventFilter; query: string }>
  teamLastViewedSeqById: Record<string, number>
  teamCardsRevisionByTeam: Record<string, number>
  teamCardsLastEventByTeam: Record<string, BotTeamCardsLiveEventPayload>

  toasts: RemoteToast[]

  bootstrap: () => Promise<void>
  retryBootstrap: () => Promise<void>
  login: (apiKey: string) => Promise<{ ok: boolean; error?: string; retryAfterSeconds?: number }>
  logout: () => Promise<void>
  handleUnauthorized: (notice?: string) => void
  setThemePreference: (pref: ThemePreference) => void
  setZoomPercent: (percent: number) => void
  zoomIn: () => void
  zoomOut: () => void
  resetZoom: () => void
  pushToast: (tone: 'info' | 'error', title: string, detail?: string) => void
  dismissToast: (id: number) => void

  hydrate: () => Promise<void>
  openBot: (
    botId: string,
    options?: {
      pushHistory?: boolean
      subView?: RemoteBotSubView
      origin?: SubBotEntryOrigin
      messageId?: string
      notificationId?: string
      boardId?: string
      cardId?: string
    },
  ) => Promise<RemoteWebBotDetailResponse | null>
  consumePendingJumpTarget: (botId: string) => { messageId?: string; notificationId?: string } | null
  consumePendingBoardTarget: (teamId: string) => { boardId?: string; cardId?: string } | null
  loadNotifications: (options?: { force?: boolean }) => Promise<RemoteWebAppNotification[]>
  openNotifications: (notificationId?: string | null, options?: { pushHistory?: boolean; invalidId?: string }) => Promise<void>
  closeNotifications: (options?: { pushHistory?: boolean }) => void
  selectNotification: (id: string) => void
  dismissMissingNotification: () => void
  markNotificationRead: (id: string) => Promise<void>
  markAllNotificationsRead: () => Promise<void>
  removeNotification: (id: string) => Promise<void>
  clearNotifications: () => Promise<void>
  toggleParentExpanded: (parentId: string) => void
  ensureParentExpandedForBot: (botId: string) => void
  consumePendingSubView: () => RemoteBotSubView | null
  loadTeam: (
    teamId: string,
    options?: BotTeamQueryOptions & { appendOlder?: boolean },
  ) => Promise<BotTeamDetail | null>
  markTeamViewed: (teamId: string, seq?: number) => void
  loadOlderMessages: (botId: string) => Promise<boolean>
  loadMessagesAround: (botId: string, messageId: number) => Promise<boolean>
  loadLatestMessages: (botId: string) => Promise<boolean>
  showList: (options?: { pushHistory?: boolean }) => void
  syncRouteFromLocation: () => void

  createBot: (input: CreateBotInput) => Promise<RemoteWebBotSummary>
  updateBot: (botId: string, patch: UpdateBotInput) => Promise<RemoteWebBotSummary>
  setBotAvatarImage: (botId: string, file: File) => Promise<RemoteWebBotSummary>
  removeBotAvatarImage: (botId: string) => Promise<RemoteWebBotSummary>
  setBotPinned: (botId: string, pinned: boolean) => Promise<RemoteWebBotSummary | null>
  setBotAdminAccess: (botId: string, adminAccess: boolean) => Promise<RemoteWebBotSummary | null>
  setBotDisabled: (botId: string, disabled: boolean) => Promise<RemoteWebBotSummary | null>
  createGroup: (name?: string) => Promise<BotGroup | null>
  renameGroup: (groupId: string, name: string) => Promise<BotGroup | null>
  deleteGroup: (groupId: string) => Promise<boolean>
  reorderGroups: (orderedIds: string[]) => Promise<BotGroup[] | null>
  setGroupCollapsed: (groupId: string, collapsed: boolean) => Promise<boolean>
  setBotGroup: (
    botId: string,
    groupId: string | null,
    options?: { unpin?: boolean },
  ) => Promise<RemoteWebBotSummary | null>
  deleteBot: (botId: string) => Promise<void>
  markRead: (botId: string) => Promise<void>

  sendPrompt: (botId: string, text: string, uploadIds?: string[]) => Promise<boolean>
  steerQueuedMessage: (botId: string, queueId: string) => Promise<void>
  removeQueuedMessage: (botId: string, queueId: string) => Promise<void>
  abortBot: (botId: string) => Promise<void>
  compactBot: (botId: string, customInstructions?: string) => Promise<boolean>
  newConversation: (botId: string) => Promise<boolean>
  setBotModel: (botId: string, model: AiModelRef | null) => Promise<void>
  setBotReasoningEffort: (botId: string, effort: AiReasoningEffort | null) => Promise<void>
  setBotShowThinkingAndTools: (botId: string, show: boolean) => Promise<void>
  answerApproval: (botId: string, requestId: string, answer: AgentApproval) => Promise<void>
  setPendingQuote: (botId: string, quote: MessageQuote | null) => void
  setDraft: (botId: string, text: string) => void
  loadBotTasks: (botId: string, options?: { force?: boolean }) => Promise<BotTaskSummary[]>
  cancelBotTask: (botId: string, taskId: string) => Promise<BotTaskCancelResult>

  loadBotAttachments: (botId: string, options?: { force?: boolean }) => Promise<RemoteWebAttachmentRecord[]>
  deleteBotAttachment: (botId: string, attachmentId: string) => Promise<boolean>
  loadBotKnowledge: (botId: string, options?: { force?: boolean }) => Promise<BotKnowledgeItem[]>
  saveBotMemory: (botId: string, input: SaveBotMemoryInput) => Promise<SaveBotMemoryResult>
  createBotMemoryTag: (botId: string, name: string) => Promise<{ tag: BotMemoryTagItem; created: boolean }>
  renameBotMemoryTag: (
    botId: string,
    tagId: number,
    name: string,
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
  saveBotSkill: (
    botId: string,
    input: {
      id?: number
      name: string
      description: string
      content: string
      addUploadIds?: string[]
      removeAttachmentIds?: string[]
    },
  ) => Promise<BotKnowledgeItem>
  deleteBotKnowledge: (botId: string, id: number) => Promise<boolean>
  openSkillLibrary: (ref?: { source: SharedSkillSourceKind; id: string } | null) => void
  closeSkillLibrary: () => void
  loadSkillLibrary: (options?: { force?: boolean }) => Promise<RemoteWebSkillLibraryListResponse | null>
  loadBotSkillInclusions: (botId: string, options?: { force?: boolean }) => Promise<BotSkillInclusionItem[]>
  setBotSkillInclusion: (
    botId: string,
    ref: { source: SharedSkillSourceKind; id: string },
    mode: BotSkillInclusionMode,
  ) => Promise<BotSkillInclusionItem[]>
  saveLibrarySkill: (input: {
    id?: number
    name: string
    description: string
    content: string
    includeInAllBots?: boolean
    addUploadIds?: string[]
    removeAttachmentIds?: string[]
  }) => Promise<SaveLibrarySkillResult>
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
    options?: { name?: string; unlinkLibrary?: boolean },
  ) => Promise<DuplicateLibrarySkillToBotResult>
  removeBotSkillAmendment: (botId: string, librarySkillId: number) => Promise<RemoveBotSkillAmendmentResult>
  setExternalSkillSourceEnabled: (sourceId: string, enabled: boolean) => Promise<RemoteWebExternalSkillSourceRecord>
  removeExternalSkillSource: (sourceId: string) => Promise<boolean>
  rescanExternalSkillSources: (sourceId?: string) => Promise<ExternalSkillSourceRescanResult>
  loadBotPins: (botId: string, options?: { force?: boolean }) => Promise<BotMessagePin[]>
  setMessagePinned: (botId: string, messageId: number, pinned: boolean) => Promise<BotMessagePin[] | null>
  loadBotRoutines: (botId: string, options?: { force?: boolean }) => Promise<BotRoutine[]>
  setBotRoutineEnabled: (botId: string, routineId: string, enabled: boolean) => Promise<BotRoutine | null>
  deleteBotRoutine: (botId: string, routineId: string) => Promise<boolean>
  runBotRoutineNow: (botId: string, routineId: string) => Promise<boolean>
  loadBotWorkflows: (botId: string, options?: { force?: boolean }) => Promise<RemoteWebWorkflowSummary[]>
  loadBotWorkflowDetail: (
    botId: string,
    workflowId: string,
    options?: { force?: boolean },
  ) => Promise<RemoteWebWorkflowDetailResponse>
  loadBotWorkflowRunDetail: (
    botId: string,
    workflowId: string,
    runId: string,
    options?: { force?: boolean },
  ) => Promise<RemoteWebWorkflowRunDetailResponse>
  loadToolOutput: (botId: string, messageId: number) => Promise<BotToolOutputDetail | null>
}

const INITIAL_DATA_STATE = {
  bots: [] as RemoteWebBotSummary[],
  groups: [] as BotGroup[],
  builtinGroupCollapsed: defaultBotBuiltinGroupCollapseState(),
  mcpServers: [] as RemoteWebMcpServerSummary[],
  loaded: false,
  loading: false,
  error: null as string | null,
  degraded: null as RemoteWebDegradedInfo | null,
  models: [] as AgentModelInfo[],
  defaultModel: null as AgentModelInfo | null,
  defaultReasoningEffort: DEFAULT_AI_REASONING_EFFORT as AiReasoningEffort,
  cliHarnesses: [] as BotCliHarnessInfo[],
  messageCollapseMaxLines: MESSAGE_COLLAPSE_MAX_LINES,
  activeBotId: null as string | null,
  loadingBotId: null as string | null,
  transcripts: {} as Record<string, AgentTranscript>,
  transcriptPagination: {} as Record<string, BotTranscriptPaginationState>,
  botModels: {} as Record<string, AgentModelInfo | null>,
  botReasoningEfforts: {} as Record<string, AiReasoningEffort>,
  pendingQuotes: {} as Record<string, MessageQuote | null>,
  drafts: {} as Record<string, string>,
  attachmentsByBot: {} as Record<string, RemoteWebAttachmentRecord[]>,
  attachmentsLoadedByBot: {} as Record<string, boolean>,
  attachmentsLoadingByBot: {} as Record<string, boolean>,
  attachmentsErrorByBot: {} as Record<string, string | null>,
  referencedAttachmentsByBot: {} as Record<string, Record<string, RemoteWebAttachmentRecord | null>>,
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
  workflowsByBot: {} as Record<string, RemoteWebWorkflowSummary[]>,
  workflowsLoadedByBot: {} as Record<string, boolean>,
  workflowsLoadingByBot: {} as Record<string, boolean>,
  workflowsErrorByBot: {} as Record<string, string | null>,
  workflowDetailsByKey: {} as Record<string, RemoteWebWorkflowDetailResponse>,
  workflowDetailLoadingByKey: {} as Record<string, boolean>,
  workflowDetailErrorByKey: {} as Record<string, string | null>,
  workflowRunDetailsByKey: {} as Record<string, RemoteWebWorkflowRunDetailResponse>,
  workflowRunDetailLoadingByKey: {} as Record<string, boolean>,
  workflowRunDetailErrorByKey: {} as Record<string, string | null>,
  countsByBot: {} as Record<string, BotDetailCounts>,
  toolOutputsByBot: {} as Record<string, Record<number, BotToolOutputDetail>>,
  conversationClearedAtByBot: {} as Record<string, number>,
  profileTimezone: null as string | null,
  skillLibraryOpen: false,
  skillLibrarySelectedRef: null as { source: SharedSkillSourceKind; id: string } | null,
  skillLibrary: null as RemoteWebSkillLibraryListResponse | null,
  skillLibraryLoaded: false,
  skillLibraryLoading: false,
  skillLibraryError: null as string | null,
  skillLibraryRevision: 0,
  reconnectEpoch: 0,
  skillInclusionsByBot: {} as Record<string, BotSkillInclusionItem[]>,
  skillInclusionsLoadedByBot: {} as Record<string, boolean>,
  skillInclusionsLoadingByBot: {} as Record<string, boolean>,
  skillInclusionsErrorByBot: {} as Record<string, string | null>,
  pendingSubView: null as RemoteBotSubView | null,
  pendingJumpTarget: null as { botId: string; messageId?: string; notificationId?: string } | null,
  pendingBoardTarget: null as { teamId: string; boardId?: string; cardId?: string } | null,
  notifications: [] as RemoteWebAppNotification[],
  notificationsLoaded: false,
  notificationsLoading: false,
  notificationsOpen: false,
  selectedNotificationId: null as string | null,
  missingNotificationId: null as string | null,
  expandedParentIds: {} as Record<string, true>,
  subBotEntryOrigin: 'members' as SubBotEntryOrigin,
  tasksByBot: {} as Record<string, BotTaskSummary[]>,
  tasksLoadedByBot: {} as Record<string, boolean>,
  tasksLoadingByBot: {} as Record<string, boolean>,
  tasksErrorByBot: {} as Record<string, string | null>,
  teamsById: {} as Record<string, BotTeamDetail>,
  teamLoadingById: {} as Record<string, boolean>,
  teamErrorById: {} as Record<string, string | null>,
  teamQueryById: {} as Record<string, { filter: BotTeamEventFilter; query: string }>,
  teamLastViewedSeqById: {} as Record<string, number>,
  teamCardsRevisionByTeam: {} as Record<string, number>,
  teamCardsLastEventByTeam: {} as Record<string, BotTeamCardsLiveEventPayload>,
}

const EMPTY_COUNTS: BotDetailCounts = { attachments: 0, knowledge: 0, pins: 0, routines: 0, workflows: 0, activeTasks: 0 }

function mergeReferencedAttachments(
  existing: Record<string, RemoteWebAttachmentRecord | null> | undefined,
  items: AgentTranscript['items'],
  queued: AgentTranscript['queued'],
  referenced: readonly RemoteWebAttachmentRecord[] | undefined,
): Record<string, RemoteWebAttachmentRecord | null> {
  const next: Record<string, RemoteWebAttachmentRecord | null> = { ...(existing ?? {}) }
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

let nextToastId = 1

export const useRemoteBots = create<RemoteBotsStore>()((set, get) => {
  let closeSse: (() => void) | null = null
  let verifyingSessionOnSseError = false
  let inflightBootstrap: Promise<void> | null = null
  let lastAutoExpandedActiveBotId: string | null = null
  const computeNextExpandedForActive = (
    current: Record<string, true>,
    activeBotId: string | null,
    botsList: readonly Pick<RemoteWebBotSummary, 'id' | 'parentBotId'>[],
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
  const paginationGeneration = new Map<string, number>()
  const inflightAttachments = new Map<string, Promise<RemoteWebAttachmentRecord[]>>()
  const inflightKnowledge = new Map<string, Promise<BotKnowledgeItem[]>>()
  const inflightSkillInclusions = new Map<string, Promise<BotSkillInclusionItem[]>>()
  let inflightSkillLibrary: Promise<RemoteWebSkillLibraryListResponse | null> | null = null
  const inflightPins = new Map<string, Promise<BotMessagePin[]>>()
  const inflightRoutines = new Map<string, Promise<BotRoutine[]>>()
  const inflightTasks = new Map<string, Promise<BotTaskSummary[]>>()
  const pendingTasksReload = new Set<string>()
  const tasksGeneration = new Map<string, number>()
  const inflightWorkflows = new Map<string, Promise<RemoteWebWorkflowSummary[]>>()
  const inflightWorkflowDetails = new Map<string, Promise<RemoteWebWorkflowDetailResponse>>()
  const inflightWorkflowRunDetails = new Map<string, Promise<RemoteWebWorkflowRunDetailResponse>>()
  const pendingWorkflowRefetch = new Set<string>()
  const pendingWorkflowDetailRefetch = new Set<string>()
  const pendingWorkflowRunDetailRefetch = new Set<string>()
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
        let nextQueued = existing.queued
        let nextBusy = existing.busy
        let livePending = pageState.liveUpdatesPending
        for (const event of events) {
          if (event.type === 'queued' || event.type === 'queued_steering' || event.type === 'queued_removed') {
            const folded = applyAgentChatEvents(
              { items: [], busy: nextBusy, ...(nextQueued ? { queued: nextQueued } : {}) },
              [event],
            )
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

  const disconnectSse = () => {
    if (closeSse) {
      closeSse()
      closeSse = null
    }
    set({ connectionStatus: 'disconnected' })
  }

  const adoptDetail = (detail: RemoteWebBotDetailResponse) => {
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
            knowledge: detail.knowledge !== undefined ? detail.knowledge.length : prevCounts.knowledge,
            pins: detail.pins !== undefined ? detail.pins.length : prevCounts.pins,
            routines: detail.routines !== undefined ? detail.routines.length : prevCounts.routines,
          }
      const nextRefAtts =
        detail.referencedAttachments !== undefined
          ? mergeReferencedAttachments(
              undefined,
              detail.transcript.items,
              detail.transcript.queued,
              detail.referencedAttachments,
            )
          : state.referencedAttachmentsByBot[botId]
      const nextRefPins =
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
        ...(nextRefAtts !== undefined
          ? { referencedAttachmentsByBot: { ...state.referencedAttachmentsByBot, [botId]: nextRefAtts } }
          : {}),
        ...(nextRefPins !== undefined
          ? { referencedPinsByBot: { ...state.referencedPinsByBot, [botId]: nextRefPins } }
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
        ...(detail.timezone ? { profileTimezone: detail.timezone } : {}),
        error: null,
      }
    })
  }

  const applyConversationCleared = (payload: BotConversationClearedEvent): void => {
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
              hasSession: false,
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
  }

  const resolveActiveBotRemoval = (
    prevActiveId: string | null,
    prevBots: readonly RemoteWebBotSummary[],
    nextBots: readonly RemoteWebBotSummary[],
    nextDegraded: RemoteWebDegradedInfo | null,
    prevPendingSubView: RemoteBotsStore['pendingSubView'],
  ): {
    nextActiveBotId: string | null
    nextPendingSubView: RemoteBotsStore['pendingSubView']
    recoveredParentId: string | null
    replaceUrlTarget: string | null
    recoveryToast: { title: string; detail: string } | null
  } => {
    const activeExists = !nextDegraded && (!prevActiveId || nextBots.some((bot) => bot.id === prevActiveId))
    if (activeExists) {
      return {
        nextActiveBotId: prevActiveId,
        nextPendingSubView: prevPendingSubView,
        recoveredParentId: null,
        replaceUrlTarget: null,
        recoveryToast: null,
      }
    }
    if (nextDegraded || !prevActiveId) {
      return {
        nextActiveBotId: null,
        nextPendingSubView: prevPendingSubView,
        recoveredParentId: null,
        replaceUrlTarget: null,
        recoveryToast: null,
      }
    }
    const prevActiveBot = prevBots.find((bot) => bot.id === prevActiveId) ?? null
    if (prevActiveBot?.parentBotId) {
      const survivingParent = nextBots.find((bot) => bot.id === prevActiveBot.parentBotId) ?? null
      if (survivingParent) {
        return {
          nextActiveBotId: survivingParent.id,
          nextPendingSubView: 'members',
          recoveredParentId: survivingParent.id,
          replaceUrlTarget: botUrlPath(survivingParent.id),
          recoveryToast: {
            title: 'Team member removed',
            detail: `"${prevActiveBot.name}" was deleted or left the team. Returned to ${survivingParent.name}’s members.`,
          },
        }
      }
      return {
        nextActiveBotId: null,
        nextPendingSubView: null,
        recoveredParentId: null,
        replaceUrlTarget: '/',
        recoveryToast: {
          title: 'Team member removed',
          detail: `"${prevActiveBot.name}" and its team leader were deleted.`,
        },
      }
    }
    return {
      nextActiveBotId: null,
      nextPendingSubView: null,
      recoveredParentId: null,
      replaceUrlTarget: '/',
      recoveryToast: null,
    }
  }

  const applyActiveBotRemovalSideEffects = (removal: {
    recoveredParentId: string | null
    replaceUrlTarget: string | null
    recoveryToast: { title: string; detail: string } | null
  }) => {
    if (removal.replaceUrlTarget && window.location.pathname !== removal.replaceUrlTarget) {
      window.history.replaceState({ botId: removal.recoveredParentId }, '', removal.replaceUrlTarget)
    }
    if (removal.recoveryToast) {
      get().pushToast('info', removal.recoveryToast.title, removal.recoveryToast.detail)
    }
    if (removal.recoveredParentId) {
      void get().openBot(removal.recoveredParentId, { pushHistory: false, subView: 'members' })
    }
  }

  const connectSse = () => {
    disconnectSse()
    set({ connectionStatus: 'connecting' })
    closeSse = openRemoteEventStream({
      onOpen: (isReconnect) => {
        set({ connectionStatus: 'connected' })
        if (isReconnect) {
          const activeId = get().activeBotId
          const hadActiveTeam = Boolean(activeId && get().teamsById[activeId])
          const activeTeamQuery = activeId ? get().teamQueryById[activeId] : undefined
          // Mark cached lazy sub-views and inactive teams stale after a disconnect so reopening fetches fresh state.
          set((state) => ({
            attachmentsLoadedByBot: {},
            knowledgeLoadedByBot: {},
            skillInclusionsLoadedByBot: {},
            skillLibraryLoaded: false,
            skillLibraryRevision: state.skillLibraryRevision + 1,
            reconnectEpoch: state.reconnectEpoch + 1,
            pinsLoadedByBot: {},
            routinesLoadedByBot: {},
            tasksLoadedByBot: {},
            workflowsLoadedByBot: {},
            workflowDetailsByKey: {},
            workflowRunDetailsByKey: {},
            teamsById:
              activeId && state.teamsById[activeId]
                ? { [activeId]: state.teamsById[activeId] }
                : {},
            teamLoadingById: {},
            teamErrorById: {},
          }))
          void get()
            .hydrate()
            .then(() => {
              void get().loadNotifications({ force: true })
              if (get().skillLibraryOpen) {
                void get().loadSkillLibrary({ force: true })
              }
              const currentActiveId = get().activeBotId
              if (activeId && currentActiveId === activeId) {
                void get().openBot(activeId, { pushHistory: false })
                void get().loadBotSkillInclusions(activeId, { force: true })
                if (hadActiveTeam) {
                  void get().loadTeam(activeId, activeTeamQuery)
                }
              }
            })
        }
      },
      onError: () => {
        if (get().authStatus !== 'authenticated') return
        set({ connectionStatus: 'reconnecting' })
        if (verifyingSessionOnSseError) return
        verifyingSessionOnSseError = true
        void remoteApi
          .getSession()
          .then((session) => {
            if (!session.authenticated) {
              get().handleUnauthorized('Your session ended. Sign in again with your API key.')
            }
          })
          .catch(() => {
            // Network blip: EventSource will retry automatically.
          })
          .finally(() => {
            verifyingSessionOnSseError = false
          })
      },
      onEvent: (name, payload) => {
        if (name === 'bots:settings') {
          const data = payload as RemoteWebSseEventMap['bots:settings']
          const messageCollapseMaxLines = normalizeMessageCollapseMaxLines(data.messageCollapseMaxLines)
          applyDocumentCollapseMaxLines(messageCollapseMaxLines)
          set({ messageCollapseMaxLines })
          return
        }
        if (name === 'bots:list') {
          const data = payload as {
            bots: RemoteWebBotSummary[]
            groups?: BotGroup[]
            builtinGroupCollapsed?: BotBuiltinGroupCollapseState
            models?: AgentModelInfo[]
            defaultModel?: AgentModelInfo | null
            defaultReasoningEffort?: AiReasoningEffort
            cliHarnesses?: BotCliHarnessInfo[]
            degraded?: RemoteWebDegradedInfo | null
          }
          let removal: ReturnType<typeof resolveActiveBotRemoval> | null = null
          set((state) => {
            const nextDegraded = data.degraded === undefined ? state.degraded : data.degraded
            removal = resolveActiveBotRemoval(
              state.activeBotId,
              state.bots,
              data.bots,
              nextDegraded,
              state.pendingSubView,
            )
            const nextDefaultModel = data.defaultModel !== undefined ? data.defaultModel : state.defaultModel
            const nextDefaultEffort =
              data.defaultReasoningEffort !== undefined
                ? data.defaultReasoningEffort
                : state.defaultReasoningEffort
            let botModels = state.botModels
            let botModelsCloned = false
            let botReasoningEfforts = state.botReasoningEfforts
            let botEffortsCloned = false
            const liveBotIds = new Set(data.bots.map((bot) => bot.id))
            const removedBotIds = state.bots.filter((bot) => !liveBotIds.has(bot.id)).map((bot) => bot.id)
            let skillInclusionsByBot = state.skillInclusionsByBot
            let skillInclusionsLoadedByBot = state.skillInclusionsLoadedByBot
            let skillInclusionsLoadingByBot = state.skillInclusionsLoadingByBot
            let skillInclusionsErrorByBot = state.skillInclusionsErrorByBot
            let teamCardsRevisionByTeam = state.teamCardsRevisionByTeam
            let teamCardsLastEventByTeam = state.teamCardsLastEventByTeam
            let prunedRemovedInclusions = false
            for (const removedId of removedBotIds) {
              if (
                removedId in skillInclusionsByBot ||
                removedId in skillInclusionsLoadedByBot ||
                removedId in skillInclusionsLoadingByBot ||
                removedId in skillInclusionsErrorByBot ||
                removedId in teamCardsRevisionByTeam ||
                removedId in teamCardsLastEventByTeam
              ) {
                if (!prunedRemovedInclusions) {
                  skillInclusionsByBot = { ...state.skillInclusionsByBot }
                  skillInclusionsLoadedByBot = { ...state.skillInclusionsLoadedByBot }
                  skillInclusionsLoadingByBot = { ...state.skillInclusionsLoadingByBot }
                  skillInclusionsErrorByBot = { ...state.skillInclusionsErrorByBot }
                  teamCardsRevisionByTeam = { ...state.teamCardsRevisionByTeam }
                  teamCardsLastEventByTeam = { ...state.teamCardsLastEventByTeam }
                  prunedRemovedInclusions = true
                }
                delete skillInclusionsByBot[removedId]
                delete skillInclusionsLoadedByBot[removedId]
                delete skillInclusionsLoadingByBot[removedId]
                delete skillInclusionsErrorByBot[removedId]
                delete teamCardsRevisionByTeam[removedId]
                delete teamCardsLastEventByTeam[removedId]
                inflightSkillInclusions.delete(removedId)
              }
            }
            for (const bot of data.bots) {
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
              removal!.nextActiveBotId,
              data.bots,
              true,
            )
            return {
              bots: data.bots,
              ...(data.groups !== undefined ? { groups: sortBotGroups(data.groups) } : {}),
              ...(data.builtinGroupCollapsed !== undefined
                ? { builtinGroupCollapsed: data.builtinGroupCollapsed }
                : {}),
              ...(data.models !== undefined ? { models: data.models } : {}),
              ...(data.defaultModel !== undefined ? { defaultModel: data.defaultModel } : {}),
              ...(data.defaultReasoningEffort !== undefined
                ? { defaultReasoningEffort: data.defaultReasoningEffort }
                : {}),
              ...(data.cliHarnesses !== undefined ? { cliHarnesses: data.cliHarnesses } : {}),
              ...(data.degraded !== undefined ? { degraded: nextDegraded } : {}),
              loaded: true,
              ...(botModelsCloned ? { botModels } : {}),
              ...(botEffortsCloned ? { botReasoningEfforts } : {}),
              ...(nextExpandedParentIds !== state.expandedParentIds
                ? { expandedParentIds: nextExpandedParentIds }
                : {}),
              ...(prunedRemovedInclusions
                ? {
                    skillInclusionsByBot,
                    skillInclusionsLoadedByBot,
                    skillInclusionsLoadingByBot,
                    skillInclusionsErrorByBot,
                    teamCardsRevisionByTeam,
                    teamCardsLastEventByTeam,
                  }
                : {}),
              activeBotId: removal!.nextActiveBotId,
              pendingSubView: removal!.nextPendingSubView,
            }
          })
          if (removal) {
            applyActiveBotRemovalSideEffects(removal)
          }
          return
        }
        if (name === 'bots:team') {
          const { teamId, event, latestSeq } = payload as BotTeamLiveEventPayload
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
          return
        }
        if (name === 'bots:team-cards') {
          const ev = payload as BotTeamCardsLiveEventPayload
          set((state) => ({
            teamCardsRevisionByTeam: {
              ...state.teamCardsRevisionByTeam,
              [ev.teamId]: (state.teamCardsRevisionByTeam[ev.teamId] ?? 0) + 1,
            },
            teamCardsLastEventByTeam: {
              ...state.teamCardsLastEventByTeam,
              [ev.teamId]: ev,
            },
          }))
          return
        }
        if (name === 'bots:event') {
          const data = payload as { botId: string; event: AgentChatEvent }
          const state = get()
          if (
            state.conversationClearedAtByBot[data.botId] !== undefined &&
            (data.event.type === 'user' ||
              data.event.type === 'text' ||
              data.event.type === 'message_end' ||
              data.event.type === 'notification' ||
              data.event.type === 'outgoing_bot_message' ||
              data.event.type === 'outgoing_cli_agent_message')
          ) {
            set((current) => {
              if (current.conversationClearedAtByBot[data.botId] === undefined) return current
              const nextCleared = { ...current.conversationClearedAtByBot }
              delete nextCleared[data.botId]
              return { conversationClearedAtByBot: nextCleared }
            })
          }
          if (state.transcripts[data.botId]) {
            eventBatcher.push(data.botId, data.event)
          }
          if (
            ((data.event.type === 'settled' && !data.event.aborted) || data.event.type === 'notification') &&
            state.activeBotId === data.botId
          ) {
            void remoteApi.markRead(data.botId).catch(() => undefined)
          }
          return
        }
        if (name === 'bots:conversation-cleared') {
          const data = payload as BotConversationClearedEvent
          applyConversationCleared(data)
          return
        }
        if (name === 'bots:attachments') {
          const data = payload as { botId: string; attachments: RemoteWebAttachmentRecord[] }
          set((state) => {
            const prevCounts = state.countsByBot[data.botId] ?? EMPTY_COUNTS
            const nextRef: Record<string, RemoteWebAttachmentRecord | null> = {
              ...(state.referencedAttachmentsByBot[data.botId] ?? {}),
            }
            const liveSet = new Set(data.attachments.map((a) => a.id))
            for (const key of Object.keys(nextRef)) {
              if (!liveSet.has(key)) nextRef[key] = null
            }
            for (const att of data.attachments) {
              nextRef[att.id] = att
            }
            return {
              attachmentsByBot: { ...state.attachmentsByBot, [data.botId]: data.attachments },
              attachmentsLoadedByBot: { ...state.attachmentsLoadedByBot, [data.botId]: true },
              attachmentsLoadingByBot: { ...state.attachmentsLoadingByBot, [data.botId]: false },
              attachmentsErrorByBot: { ...state.attachmentsErrorByBot, [data.botId]: null },
              referencedAttachmentsByBot: { ...state.referencedAttachmentsByBot, [data.botId]: nextRef },
              countsByBot: {
                ...state.countsByBot,
                [data.botId]: { ...prevCounts, attachments: data.attachments.length },
              },
            }
          })
          return
        }
        if (name === 'bots:knowledge') {
          const data = payload as { botId: string; items: BotKnowledgeItem[]; memoryTags?: BotMemoryTagItem[] }
          set((state) => {
            const prevCounts = state.countsByBot[data.botId] ?? EMPTY_COUNTS
            const sharedCount = state.skillInclusionsLoadedByBot[data.botId]
              ? (state.skillInclusionsByBot[data.botId] ?? []).filter((e) => e.effective).length
              : (prevCounts.sharedSkills ?? 0)
            return {
              knowledgeByBot: { ...state.knowledgeByBot, [data.botId]: data.items },
              ...(data.memoryTags !== undefined
                ? { memoryTagsByBot: { ...state.memoryTagsByBot, [data.botId]: data.memoryTags } }
                : {}),
              knowledgeLoadedByBot: { ...state.knowledgeLoadedByBot, [data.botId]: true },
              knowledgeLoadingByBot: { ...state.knowledgeLoadingByBot, [data.botId]: false },
              knowledgeErrorByBot: { ...state.knowledgeErrorByBot, [data.botId]: null },
              countsByBot: {
                ...state.countsByBot,
                [data.botId]: {
                  ...prevCounts,
                  knowledge: data.items.length + sharedCount,
                  sharedSkills: sharedCount,
                },
              },
            }
          })
          return
        }
        if (name === 'bots:skill-library') {
          const data = payload as SkillLibraryChangedEvent
          set((state) => ({ skillLibraryRevision: state.skillLibraryRevision + 1 }))
          const state = get()
          if (state.skillLibraryOpen || state.skillLibraryLoaded) {
            void state.loadSkillLibrary({ force: true })
          }
          const affected = new Set(data.affectedBotIds ?? [])
          const loadedBots = Object.keys(state.skillInclusionsLoadedByBot).filter(
            (id) => state.skillInclusionsLoadedByBot[id],
          )
          const botsToRefresh = affected.size > 0 ? loadedBots.filter((id) => affected.has(id)) : loadedBots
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
          return
        }
        if (name === 'bots:pins') {
          const data = payload as { botId: string; pins: BotMessagePin[] }
          set((state) => {
            const prevCounts = state.countsByBot[data.botId] ?? EMPTY_COUNTS
            const refPins: Record<number, BotMessagePin> = {}
            for (const pin of data.pins) refPins[pin.messageId] = pin
            return {
              pinsByBot: { ...state.pinsByBot, [data.botId]: data.pins },
              pinsLoadedByBot: { ...state.pinsLoadedByBot, [data.botId]: true },
              pinsLoadingByBot: { ...state.pinsLoadingByBot, [data.botId]: false },
              pinsErrorByBot: { ...state.pinsErrorByBot, [data.botId]: null },
              latestPinByBot: { ...state.latestPinByBot, [data.botId]: data.pins[0] ?? null },
              referencedPinsByBot: { ...state.referencedPinsByBot, [data.botId]: refPins },
              countsByBot: {
                ...state.countsByBot,
                [data.botId]: { ...prevCounts, pins: data.pins.length },
              },
            }
          })
          return
        }
        if (name === 'bots:routines') {
          const data = payload as BotRoutinesChangedPayload
          set((state) => {
            const prevCounts = state.countsByBot[data.botId] ?? EMPTY_COUNTS
            return {
              routinesByBot: { ...state.routinesByBot, [data.botId]: data.routines },
              routinesLoadedByBot: { ...state.routinesLoadedByBot, [data.botId]: true },
              routinesLoadingByBot: { ...state.routinesLoadingByBot, [data.botId]: false },
              routinesErrorByBot: { ...state.routinesErrorByBot, [data.botId]: null },
              countsByBot: {
                ...state.countsByBot,
                [data.botId]: { ...prevCounts, routines: data.routines.length },
              },
              ...(data.timezone ? { profileTimezone: data.timezone } : {}),
            }
          })
          return
        }
        if (name === 'bots:tasks') {
          const data = payload as BotTasksChangedPayload
          tasksGeneration.set(data.botId, (tasksGeneration.get(data.botId) ?? 0) + 1)
          set((state) => {
            const prevCounts = state.countsByBot[data.botId] ?? EMPTY_COUNTS
            const nextBots = state.bots.map((b) =>
              b.id === data.botId
                ? { ...b, activeTasks: data.activeSummary.activeCount > 0 ? data.activeSummary : null }
                : b,
            )
            const nextTeams = { ...state.teamsById }
            for (const [teamId, detail] of Object.entries(nextTeams)) {
              if (detail.participants.some((p) => p.botId === data.botId)) {
                nextTeams[teamId] = {
                  ...detail,
                  participants: detail.participants.map((p) =>
                    p.botId === data.botId
                      ? { ...p, activeTasks: data.activeSummary.activeCount > 0 ? data.activeSummary : null }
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
                [data.botId]: { ...prevCounts, activeTasks: data.activeSummary.activeCount },
              },
            }
          })
          if (get().tasksLoadedByBot[data.botId] || inflightTasks.has(data.botId)) {
            void get().loadBotTasks(data.botId, { force: true }).catch(() => undefined)
          }
          return
        }
        if (name === 'bots:workflows') {
          const data = payload as RemoteWebWorkflowsChangedEvent
          const state = get()
          if (state.workflowsLoadedByBot[data.botId] || state.activeBotId === data.botId) {
            void state.loadBotWorkflows(data.botId, { force: true }).catch(() => undefined)
          }
          if (data.workflowId) {
            const detailKey = `${data.botId}:${data.workflowId}`
            if (state.workflowDetailsByKey[detailKey]) {
              void state.loadBotWorkflowDetail(data.botId, data.workflowId, { force: true }).catch(() => undefined)
            }
            if (data.runId) {
              const runKey = `${data.botId}:${data.workflowId}:${data.runId}`
              if (state.workflowRunDetailsByKey[runKey]) {
                void state
                  .loadBotWorkflowRunDetail(data.botId, data.workflowId, data.runId, { force: true })
                  .catch(() => undefined)
              }
            }
          }
          return
        }
        if (name === 'mcp:changed') {
          const data = payload as { servers: RemoteWebMcpServerSummary[] }
          set({ mcpServers: data.servers })
          return
        }
        if (name === 'notifications:changed') {
          const ev = payload as RemoteWebNotificationsChangedEvent
          switch (ev.action) {
            case 'upsert':
              set((state) => ({
                notifications: upsertRemoteNotification(state.notifications, ev.notification),
                ...(state.missingNotificationId === ev.notification.id ? { missingNotificationId: null } : {}),
              }))
              break
            case 'read':
              set((state) => ({
                notifications: state.notifications.map((item) =>
                  item.id === ev.id && !item.read ? { ...item, read: true } : item,
                ),
              }))
              break
            case 'read-all':
              set((state) => ({
                notifications: state.notifications.map((item) => (item.read ? item : { ...item, read: true })),
              }))
              break
            case 'remove':
              set((state) => ({
                notifications: state.notifications.filter((item) => item.id !== ev.id),
                ...(state.selectedNotificationId === ev.id ? { selectedNotificationId: null } : {}),
              }))
              break
            case 'clear':
              set({ notifications: [], selectedNotificationId: null })
              break
          }
        }
      },
    })
  }

  const startAuthenticatedSession = async () => {
    connectSse()
    await Promise.all([get().hydrate(), get().loadNotifications({ force: true })])
    const notifRoute = parseNotificationRouteFromPathname(window.location.pathname)
    if (notifRoute) {
      await get().openNotifications(notifRoute.notificationId, {
        pushHistory: false,
        ...(notifRoute.invalidId ? { invalidId: notifRoute.invalidId } : {}),
      })
      return
    }
    const routeBotId = parseBotIdFromPathname(window.location.pathname)
    if (routeBotId) {
      const exists = get().bots.some((b) => b.id === routeBotId)
      if (exists) {
        await get().openBot(routeBotId, { pushHistory: false })
      } else {
        window.history.replaceState(null, '', '/')
        get().pushToast('info', 'Bot unavailable', 'That bot or team member is no longer available.')
      }
    }
  }

  const store: RemoteBotsStore = {
    authStatus: 'checking',
    apiKeyConfigured: false,
    profileName: 'Default',
    serverTheme: 'dark',
    themePreference: loadStoredThemePreference(),
    zoomPercent: readStoredZoomPercent(),
    connectionStatus: 'disconnected',
    sessionNotice: null,
    offlineReason: null,
    retryingBootstrap: false,
    ...INITIAL_DATA_STATE,
    toasts: [],

    bootstrap: async () => {
      if (inflightBootstrap) return inflightBootstrap

      const run = async () => {
        setUnauthorizedHandler(() => {
          get().handleUnauthorized('Your session expired. Sign in again with your API key.')
        })
        const initialPref = loadStoredThemePreference()
        applyDocumentTheme(resolveEffectiveTheme(initialPref))
        const initialZoom = applyDocumentZoom(readStoredZoomPercent())
        if (get().zoomPercent !== initialZoom) {
          set({ zoomPercent: initialZoom })
        }

        if (get().authStatus === 'offline') {
          set({ retryingBootstrap: true })
        } else {
          set({ authStatus: 'checking', retryingBootstrap: false })
        }

        try {
          const session = await remoteApi.getSession()
          const serverTheme = session.theme ?? 'dark'
          applyDocumentTheme(resolveEffectiveTheme(initialPref, serverTheme))
          set({
            apiKeyConfigured: session.apiKeyConfigured,
            profileName: session.profileName ?? 'Default',
            serverTheme,
            themePreference: initialPref,
            authStatus: session.authenticated ? 'authenticated' : 'unauthenticated',
            offlineReason: null,
            retryingBootstrap: false,
          })
          if (session.authenticated) {
            await startAuthenticatedSession()
          }
        } catch (cause) {
          if (cause instanceof RemoteApiError && cause.status === 401) {
            set({
              authStatus: 'unauthenticated',
              sessionNotice: 'Your session expired. Sign in again with your API key.',
              offlineReason: null,
              retryingBootstrap: false,
            })
            return
          }
          if (isRemoteNetworkError(cause) || !(cause instanceof RemoteApiError) || cause.status >= 500) {
            set({
              authStatus: 'offline',
              offlineReason: remoteErrorMessage(cause),
              retryingBootstrap: false,
            })
            return
          }
          set({
            authStatus: 'unauthenticated',
            offlineReason: null,
            retryingBootstrap: false,
          })
        }
      }

      inflightBootstrap = run().finally(() => {
        inflightBootstrap = null
      })
      return inflightBootstrap
    },

    retryBootstrap: async () => {
      await get().bootstrap()
    },

    login: async (apiKey) => {
      try {
        const res = await remoteApi.login(apiKey)
        const serverTheme = res.theme ?? get().serverTheme
        applyDocumentTheme(resolveEffectiveTheme(get().themePreference, serverTheme))
        set({
          authStatus: 'authenticated',
          apiKeyConfigured: res.apiKeyConfigured,
          profileName: res.profileName ?? 'Default',
          serverTheme,
          sessionNotice: null,
        })
        await startAuthenticatedSession()
        return { ok: true }
      } catch (cause) {
        const err = cause as { message?: string; retryAfterSeconds?: number }
        return {
          ok: false,
          error: remoteErrorMessage(cause),
          retryAfterSeconds: err?.retryAfterSeconds,
        }
      }
    },

    logout: async () => {
      disconnectSse()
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
      inflightWorkflows.clear()
      inflightWorkflowDetails.clear()
      inflightWorkflowRunDetails.clear()
      pendingWorkflowRefetch.clear()
      pendingWorkflowDetailRefetch.clear()
      pendingWorkflowRunDetailRefetch.clear()
      invalidateAllToolOutputs()
      eventBatcher.clearAll()
      try {
        await remoteApi.logout()
      } catch {
        // Always clear local state even if server already expired the session.
      }
      await bestEffortUnsubscribeBrowserPush()
      lastAutoExpandedActiveBotId = null
      applyDocumentCollapseMaxLines(MESSAGE_COLLAPSE_MAX_LINES)
      set({
        authStatus: 'unauthenticated',
        sessionNotice: null,
        ...INITIAL_DATA_STATE,
      })
      if (window.location.pathname !== '/') {
        window.history.replaceState(null, '', '/')
      }
    },

    handleUnauthorized: (notice) => {
      lastAutoExpandedActiveBotId = null
      disconnectSse()
      void bestEffortUnsubscribeBrowserPush()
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
      inflightWorkflows.clear()
      inflightWorkflowDetails.clear()
      inflightWorkflowRunDetails.clear()
      pendingWorkflowRefetch.clear()
      pendingWorkflowDetailRefetch.clear()
      pendingWorkflowRunDetailRefetch.clear()
      invalidateAllToolOutputs()
      eventBatcher.clearAll()
      applyDocumentCollapseMaxLines(MESSAGE_COLLAPSE_MAX_LINES)
      set({
        authStatus: 'unauthenticated',
        sessionNotice: notice ?? 'Your session expired. Sign in again.',
        ...INITIAL_DATA_STATE,
      })
    },

    setThemePreference: (pref) => {
      try {
        window.localStorage.setItem(THEME_STORAGE_KEY, pref)
      } catch {
        // Ignore storage errors.
      }
      applyDocumentTheme(resolveEffectiveTheme(pref, get().serverTheme))
      set({ themePreference: pref })
    },

    setZoomPercent: (percent) => {
      const persisted = writeStoredZoomPercent(percent)
      applyDocumentZoom(persisted)
      set({ zoomPercent: persisted })
    },

    zoomIn: () => {
      get().setZoomPercent(stepZoomPercent(get().zoomPercent, 1))
    },

    zoomOut: () => {
      get().setZoomPercent(stepZoomPercent(get().zoomPercent, -1))
    },

    resetZoom: () => {
      get().setZoomPercent(REMOTE_ZOOM_DEFAULT_PERCENT)
    },

    pushToast: (tone, title, detail) => {
      const id = nextToastId++
      set((state) => ({ toasts: [...state.toasts.slice(-3), { id, tone, title, detail }] }))
      window.setTimeout(() => {
        set((state) => ({ toasts: state.toasts.filter((item) => item.id !== id) }))
      }, 4500)
    },

    dismissToast: (id) => {
      set((state) => ({ toasts: state.toasts.filter((item) => item.id !== id) }))
    },

    hydrate: async () => {
      set({ loading: true })
      try {
        const list = await remoteApi.listBots()
        const degraded = list.degraded ?? null
        const messageCollapseMaxLines = normalizeMessageCollapseMaxLines(list.messageCollapseMaxLines)
        applyDocumentCollapseMaxLines(messageCollapseMaxLines)
        let removal: ReturnType<typeof resolveActiveBotRemoval> | null = null
        set((state) => {
          removal = resolveActiveBotRemoval(
            state.activeBotId,
            state.bots,
            list.bots,
            degraded,
            state.pendingSubView,
          )
          const nextExpandedParentIds = computeNextExpandedForActive(
            state.expandedParentIds,
            removal.nextActiveBotId,
            list.bots,
            true,
          )
          return {
            bots: list.bots,
            groups: sortBotGroups(list.groups ?? []),
            builtinGroupCollapsed: list.builtinGroupCollapsed ?? defaultBotBuiltinGroupCollapseState(),
            mcpServers: list.mcpServers,
            models: list.models,
            defaultModel: list.defaultModel,
            defaultReasoningEffort: list.defaultReasoningEffort,
            ...(list.cliHarnesses !== undefined ? { cliHarnesses: list.cliHarnesses } : {}),
            messageCollapseMaxLines,
            degraded,
            loaded: true,
            loading: false,
            error: null,
            activeBotId: removal.nextActiveBotId,
            pendingSubView: removal.nextPendingSubView,
            ...(nextExpandedParentIds !== state.expandedParentIds
              ? { expandedParentIds: nextExpandedParentIds }
              : {}),
          }
        })
        if (removal) {
          applyActiveBotRemovalSideEffects(removal)
        }
      } catch (cause) {
        set({ loading: false, loaded: true, error: remoteErrorMessage(cause) })
      }
    },

    openBot: async (botId, opts) => {
      const prevActive = get().activeBotId
      if (prevActive && prevActive !== botId) eventBatcher.flush(prevActive)
      const knownTarget = get().bots.find((bot) => bot.id === botId) ?? null
      const nextOrigin: SubBotEntryOrigin =
        opts?.origin !== undefined
          ? opts.origin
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
          notificationsOpen: false,
          loadingBotId: botId,
          error: null,
          pendingSubView: opts?.subView ?? null,
          pendingJumpTarget:
            opts?.messageId || opts?.notificationId
              ? {
                  botId,
                  ...(opts.messageId ? { messageId: opts.messageId } : {}),
                  ...(opts.notificationId ? { notificationId: opts.notificationId } : {}),
                }
              : null,
          pendingBoardTarget:
            opts?.boardId || opts?.cardId
              ? {
                  teamId: botId,
                  ...(opts.boardId ? { boardId: opts.boardId } : {}),
                  ...(opts.cardId ? { cardId: opts.cardId } : {}),
                }
              : null,
          subBotEntryOrigin: nextOrigin,
          ...(nextExpandedParentIds !== state.expandedParentIds
            ? { expandedParentIds: nextExpandedParentIds }
            : {}),
        }
      })
      const targetUrl = botUrlPath(botId)
      if (opts?.pushHistory !== false && window.location.pathname !== targetUrl) {
        window.history.pushState({ botId }, '', targetUrl)
      }
      try {
        const detail = await remoteApi.openBot(botId)
        adoptDetail(detail)
        return detail
      } catch (cause) {
        const message = remoteErrorMessage(cause)
        const stateAfter = get()
        const survivingParent =
          knownTarget?.parentBotId
            ? (stateAfter.bots.find((b) => b.id === knownTarget.parentBotId) ?? null)
            : null
        if (cause instanceof RemoteApiError && cause.status === 404 && stateAfter.activeBotId === botId) {
          if (survivingParent) {
            get().pushToast(
              'info',
              'Team member unavailable',
              `"${knownTarget!.name}" is no longer available. Returned to ${survivingParent.name}’s members.`,
            )
            const parentUrl = botUrlPath(survivingParent.id)
            if (window.location.pathname !== parentUrl) {
              window.history.replaceState({ botId: survivingParent.id }, '', parentUrl)
            }
            void get().openBot(survivingParent.id, { pushHistory: false, subView: 'members' })
            return null
          }
          set({ activeBotId: null, loadingBotId: null, error: null })
          if (window.location.pathname !== '/') {
            window.history.replaceState(null, '', '/')
          }
          get().pushToast('info', 'Bot unavailable', 'That bot or team member is no longer available.')
          return null
        }
        set((state) => ({
          loadingBotId: state.loadingBotId === botId ? null : state.loadingBotId,
          error: message,
        }))
        get().pushToast('error', 'Could not open bot', message)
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
        const detail = await remoteApi.getTeam(teamId, {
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
        const message = remoteErrorMessage(cause)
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
        const result = await remoteApi.listMessagesPage(botId, { beforeMessageId })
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
        const message = remoteErrorMessage(cause)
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
        const cur =
          state.transcriptPagination[botId] ?? initialBotTranscriptPaginationState(null, state.transcripts[botId])
        return {
          transcriptPagination: {
            ...state.transcriptPagination,
            [botId]: { ...cur, loadingAround: true, loadingOlder: false, error: null },
          },
        }
      })
      try {
        const result = await remoteApi.getMessagesAround(botId, messageId)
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
          get().pushToast('error', 'Message not found', 'That message is no longer in this conversation.')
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
        const message = remoteErrorMessage(cause)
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
        get().pushToast('error', 'Could not jump to message', message)
        return false
      }
    },

    loadLatestMessages: async (botId) => {
      const gen = bumpGen(botId)
      eventBatcher.clear(botId)
      set((state) => {
        const cur =
          state.transcriptPagination[botId] ?? initialBotTranscriptPaginationState(null, state.transcripts[botId])
        return {
          transcriptPagination: {
            ...state.transcriptPagination,
            [botId]: { ...cur, loadingLatest: true, loadingOlder: false, error: null },
          },
        }
      })
      try {
        const result = await remoteApi.listMessagesPage(botId)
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
        const message = remoteErrorMessage(cause)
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
        get().pushToast('error', 'Could not load latest messages', message)
        return false
      }
    },

    showList: (opts) => {
      const prevActive = get().activeBotId
      if (prevActive) eventBatcher.flush(prevActive)
      lastAutoExpandedActiveBotId = null
      set({ activeBotId: null, notificationsOpen: false, error: null })
      if (opts?.pushHistory !== false && window.location.pathname !== '/') {
        window.history.pushState({ botId: null }, '', '/')
      }
    },

    syncRouteFromLocation: () => {
      if (get().authStatus !== 'authenticated') return
      const notifRoute = parseNotificationRouteFromPathname(window.location.pathname)
      if (notifRoute) {
        void get().openNotifications(notifRoute.notificationId, {
          pushHistory: false,
          ...(notifRoute.invalidId ? { invalidId: notifRoute.invalidId } : {}),
        })
        return
      }
      const botId = parseBotIdFromPathname(window.location.pathname)
      if (!botId) {
        const prevActive = get().activeBotId
        if (prevActive) eventBatcher.flush(prevActive)
        lastAutoExpandedActiveBotId = null
        set({ activeBotId: null, notificationsOpen: false })
        return
      }
      if (get().activeBotId !== botId || get().notificationsOpen) {
        void get().openBot(botId, { pushHistory: false })
      }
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

    loadNotifications: async (opts) => {
      if (!opts?.force && get().notificationsLoaded) {
        return get().notifications
      }
      set({ notificationsLoading: true })
      try {
        const res = await remoteApi.listNotifications()
        const sorted = [...res.notifications].sort(compareNotificationsDesc).slice(0, MAX_NOTIFICATIONS)
        set({ notifications: sorted, notificationsLoaded: true, notificationsLoading: false })
        return sorted
      } catch {
        set({ notificationsLoaded: true, notificationsLoading: false })
        return get().notifications
      }
    },

    openNotifications: async (notificationId = null, opts) => {
      const prevActive = get().activeBotId
      if (prevActive) eventBatcher.flush(prevActive)
      set({
        activeBotId: null,
        skillLibraryOpen: false,
        skillLibrarySelectedRef: null,
        notificationsOpen: true,
        error: null,
      })

      if (opts?.invalidId) {
        set({ selectedNotificationId: null, missingNotificationId: opts.invalidId })
        if (window.location.pathname !== '/notifications') {
          window.history.replaceState({ notifications: true }, '', '/notifications')
        }
        if (!get().notificationsLoaded) {
          await get().loadNotifications({ force: true })
        }
        return
      }

      if (notificationId && !isValidNotificationId(notificationId)) {
        set({ selectedNotificationId: null, missingNotificationId: notificationId })
        if (window.location.pathname !== '/notifications') {
          window.history.replaceState({ notifications: true }, '', '/notifications')
        }
        if (!get().notificationsLoaded) {
          await get().loadNotifications({ force: true })
        }
        return
      }

      const targetUrl = notificationsUrlPath(notificationId)
      if (opts?.pushHistory !== false && window.location.pathname !== targetUrl) {
        window.history.pushState({ notifications: true, notificationId: notificationId ?? null }, '', targetUrl)
      }

      let list = get().notifications
      if (!get().notificationsLoaded || (notificationId && !list.some((item) => item.id === notificationId))) {
        list = await get().loadNotifications({ force: true })
      }

      if (!notificationId) {
        set({ missingNotificationId: null })
        return
      }

      const found = list.find((item) => item.id === notificationId) ?? null
      if (!found) {
        set({ selectedNotificationId: null, missingNotificationId: notificationId })
        return
      }

      set({ selectedNotificationId: found.id, missingNotificationId: null })
      if (!found.read) {
        await get().markNotificationRead(found.id)
      }
    },

    closeNotifications: (opts) => {
      set({ notificationsOpen: false, missingNotificationId: null })
      if (opts?.pushHistory !== false && window.location.pathname !== '/') {
        window.history.pushState({ botId: null }, '', '/')
      }
    },

    selectNotification: (id) => {
      const found = get().notifications.find((item) => item.id === id)
      if (!found) {
        set({ selectedNotificationId: null, missingNotificationId: id })
        return
      }
      set({ selectedNotificationId: id, missingNotificationId: null })
      const targetUrl = notificationsUrlPath(id)
      if (window.location.pathname !== targetUrl) {
        window.history.pushState({ notifications: true, notificationId: id }, '', targetUrl)
      }
      if (!found.read) {
        void get().markNotificationRead(id)
      }
    },

    dismissMissingNotification: () => {
      set({ missingNotificationId: null })
    },

    markNotificationRead: async (id) => {
      set((state) => ({
        notifications: state.notifications.map((item) => (item.id === id && !item.read ? { ...item, read: true } : item)),
      }))
      try {
        await remoteApi.markNotificationRead(id)
      } catch {
        // SSE / next refresh reconciles state.
      }
    },

    markAllNotificationsRead: async () => {
      set((state) => ({
        notifications: state.notifications.map((item) => (item.read ? item : { ...item, read: true })),
      }))
      try {
        await remoteApi.markAllNotificationsRead()
      } catch {
        // SSE / next refresh reconciles state.
      }
    },

    removeNotification: async (id) => {
      set((state) => ({
        notifications: state.notifications.filter((item) => item.id !== id),
        ...(state.selectedNotificationId === id ? { selectedNotificationId: null } : {}),
      }))
      try {
        await remoteApi.removeNotification(id)
      } catch {
        // SSE / next refresh reconciles state.
      }
    },

    clearNotifications: async () => {
      set({ notifications: [], selectedNotificationId: null, missingNotificationId: null })
      try {
        await remoteApi.clearNotifications()
      } catch {
        // SSE / next refresh reconciles state.
      }
    },

    createBot: async (input) => {
      const created = await remoteApi.createBot(input)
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
      const updated = await remoteApi.updateBot(botId, patch)
      set((state) => ({
        bots: state.bots.map((bot) => (bot.id === botId ? updated : bot)),
        botModels: { ...state.botModels, [botId]: updated.resolvedModel },
      }))
      return updated
    },

    setBotAvatarImage: async (botId, file) => {
      const updated = await remoteApi.setBotAvatarImage(botId, file)
      set((state) => ({
        bots: state.bots.map((bot) => (bot.id === botId ? updated : bot)),
      }))
      return updated
    },

    removeBotAvatarImage: async (botId) => {
      const updated = await remoteApi.removeBotAvatarImage(botId)
      set((state) => ({
        bots: state.bots.map((bot) => (bot.id === botId ? updated : bot)),
      }))
      return updated
    },

    setBotPinned: async (botId, pinned) => {
      try {
        const updated = await remoteApi.setBotPinned(botId, pinned)
        set((state) => ({
          bots: sortBotSummariesForList(state.bots.map((bot) => (bot.id === botId ? updated : bot))),
        }))
        return updated
      } catch (cause) {
        get().pushToast('error', pinned ? 'Could not pin bot' : 'Could not unpin bot', remoteErrorMessage(cause))
        return null
      }
    },

    setBotAdminAccess: async (botId, adminAccess) => {
      try {
        const updated = await remoteApi.setBotAdminAccess(botId, adminAccess)
        set((state) => ({
          bots: state.bots.map((bot) => (bot.id === botId ? updated : bot)),
        }))
        return updated
      } catch (cause) {
        get().pushToast(
          'error',
          adminAccess ? 'Could not grant Admin access' : 'Could not revoke Admin access',
          remoteErrorMessage(cause),
        )
        return null
      }
    },

    setBotDisabled: async (botId, disabled) => {
      try {
        const updated = await remoteApi.setBotDisabled(botId, disabled)
        set((state) => ({
          bots: state.bots.map((bot) => (bot.id === botId ? updated : bot)),
        }))
        return updated
      } catch (cause) {
        get().pushToast(
          'error',
          disabled ? 'Could not disable bot' : 'Could not enable bot',
          remoteErrorMessage(cause),
        )
        return null
      }
    },

    createGroup: async (name) => {
      try {
        const created = await remoteApi.createGroup(name)
        set((state) => ({
          groups: sortBotGroups([...state.groups.filter((g) => g.id !== created.id), created]),
        }))
        return created
      } catch (cause) {
        get().pushToast('error', 'Could not create section', remoteErrorMessage(cause))
        return null
      }
    },

    renameGroup: async (groupId, name) => {
      const prevGroups = get().groups
      try {
        const updated = await remoteApi.renameGroup(groupId, name)
        set((state) => ({
          groups: sortBotGroups(state.groups.map((g) => (g.id === groupId ? updated : g))),
        }))
        return updated
      } catch (cause) {
        set({ groups: prevGroups })
        get().pushToast('error', 'Could not rename section', remoteErrorMessage(cause))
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
        await remoteApi.deleteGroup(groupId)
        return true
      } catch (cause) {
        set({ groups: prevGroups, bots: prevBots })
        get().pushToast('error', 'Could not delete section', remoteErrorMessage(cause))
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
        const updated = await remoteApi.reorderGroups(orderedIds)
        set({ groups: sortBotGroups(updated) })
        return updated
      } catch (cause) {
        set({ groups: prevGroups })
        get().pushToast('error', 'Could not reorder sections', remoteErrorMessage(cause))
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
        await remoteApi.setGroupCollapsed(groupId, collapsed)
        return true
      } catch (cause) {
        set({ groups: prevGroups, builtinGroupCollapsed: prevBuiltin })
        get().pushToast('error', 'Could not update section', remoteErrorMessage(cause))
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
        const updated = await remoteApi.setBotGroup(botId, groupId, options)
        set((state) => ({
          bots: sortBotSummariesForList(state.bots.map((bot) => (bot.id === botId ? updated : bot))),
        }))
        return updated
      } catch (cause) {
        set({ bots: prevBots })
        get().pushToast('error', 'Could not move bot', remoteErrorMessage(cause))
        return null
      }
    },

    deleteBot: async (botId) => {
      const targetBot = get().bots.find((bot) => bot.id === botId) ?? null
      const wasActive = get().activeBotId === botId
      const deletedIds = [
        botId,
        ...get()
          .bots.filter((bot) => bot.parentBotId === botId)
          .map((bot) => bot.id),
      ]
      const deletedSet = new Set(deletedIds)
      await remoteApi.deleteBot(botId)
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
        inflightWorkflows.delete(id)
        pendingWorkflowRefetch.delete(id)
        for (const key of [...pendingWorkflowDetailRefetch]) {
          if (key.startsWith(`${id}:`)) pendingWorkflowDetailRefetch.delete(key)
        }
        for (const key of [...pendingWorkflowRunDetailRefetch]) {
          if (key.startsWith(`${id}:`)) pendingWorkflowRunDetailRefetch.delete(key)
        }
        eventBatcher.clear(id)
      }
      const returnParentId =
        wasActive && targetBot?.parentBotId && !deletedSet.has(targetBot.parentBotId)
          ? (get().bots.find((b) => b.id === targetBot.parentBotId)?.id ?? null)
          : null
      const activeWasDeleted = Boolean(get().activeBotId && deletedSet.has(get().activeBotId!))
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
        const workflowsByBot = { ...state.workflowsByBot }
        const workflowsLoadedByBot = { ...state.workflowsLoadedByBot }
        const workflowsLoadingByBot = { ...state.workflowsLoadingByBot }
        const workflowsErrorByBot = { ...state.workflowsErrorByBot }
        const countsByBot = { ...state.countsByBot }
        const toolOutputsByBot = { ...state.toolOutputsByBot }
        const conversationClearedAtByBot = { ...state.conversationClearedAtByBot }
        const teamsById = { ...state.teamsById }
        const teamLoadingById = { ...state.teamLoadingById }
        const teamErrorById = { ...state.teamErrorById }
        const teamQueryById = { ...state.teamQueryById }
        const teamLastViewedSeqById = { ...state.teamLastViewedSeqById }
        const teamCardsRevisionByTeam = { ...state.teamCardsRevisionByTeam }
        const teamCardsLastEventByTeam = { ...state.teamCardsLastEventByTeam }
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
          delete workflowsByBot[id]
          delete workflowsLoadedByBot[id]
          delete workflowsLoadingByBot[id]
          delete workflowsErrorByBot[id]
          delete countsByBot[id]
          delete toolOutputsByBot[id]
          invalidateToolOutputsForBot(id)
          delete conversationClearedAtByBot[id]
          delete teamsById[id]
          delete teamLoadingById[id]
          delete teamErrorById[id]
          delete teamQueryById[id]
          delete teamLastViewedSeqById[id]
          delete teamCardsRevisionByTeam[id]
          delete teamCardsLastEventByTeam[id]
        }
        return {
          bots: state.bots.filter((bot) => !deletedSet.has(bot.id)),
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
          workflowsByBot,
          workflowsLoadedByBot,
          workflowsLoadingByBot,
          workflowsErrorByBot,
          countsByBot,
          toolOutputsByBot,
          conversationClearedAtByBot,
          teamsById,
          teamLoadingById,
          teamErrorById,
          teamQueryById,
          teamLastViewedSeqById,
          teamCardsRevisionByTeam,
          teamCardsLastEventByTeam,
          ...(expandedCloned ? { expandedParentIds } : {}),
          activeBotId:
            state.activeBotId && deletedSet.has(state.activeBotId)
              ? returnParentId
              : state.activeBotId,
          ...(returnParentId ? { pendingSubView: 'members' as const } : {}),
        }
      })
      if (returnParentId) {
        const parentUrl = botUrlPath(returnParentId)
        if (window.location.pathname !== parentUrl) {
          window.history.replaceState({ botId: returnParentId }, '', parentUrl)
        }
        void get().openBot(returnParentId, { pushHistory: false, subView: 'members' })
        void get().loadTeam(returnParentId)
      } else if (activeWasDeleted && window.location.pathname !== '/') {
        window.history.replaceState(null, '', '/')
      }
    },

    markRead: async (botId) => {
      try {
        await remoteApi.markRead(botId)
        set((state) => ({
          bots: state.bots.map((bot) => (bot.id === botId ? { ...bot, unread: 0 } : bot)),
        }))
      } catch (cause) {
        get().pushToast('error', 'Could not mark bot read', remoteErrorMessage(cause))
      }
    },

    sendPrompt: async (botId, text, uploadIds) => {
      const trimmed = text.trim()
      const hasUploads = Boolean(uploadIds?.length)
      if (!trimmed && !hasUploads) return false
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
        await remoteApi.prompt(botId, {
          text: trimmed,
          ...(quote ? { quote } : {}),
          ...(hasUploads ? { uploadIds } : {}),
        })
        return true
      } catch (cause) {
        set((state) => ({
          drafts: { ...state.drafts, [botId]: prevDraft || text },
          pendingQuotes: { ...state.pendingQuotes, [botId]: quote ?? null },
        }))
        get().pushToast('error', 'Could not send message', remoteErrorMessage(cause))
        return false
      }
    },

    steerQueuedMessage: async (botId, queueId) => {
      try {
        await remoteApi.steerQueued(botId, queueId)
      } catch (cause) {
        get().pushToast('error', 'Could not steer bot', remoteErrorMessage(cause))
      }
    },

    removeQueuedMessage: async (botId, queueId) => {
      try {
        await remoteApi.removeQueued(botId, queueId)
      } catch (cause) {
        get().pushToast('error', 'Could not remove queued message', remoteErrorMessage(cause))
      }
    },

    abortBot: async (botId) => {
      eventBatcher.flush(botId)
      try {
        await remoteApi.abort(botId)
      } catch (cause) {
        get().pushToast('error', 'Could not stop bot', remoteErrorMessage(cause))
      }
    },

    compactBot: async (botId, customInstructions) => {
      try {
        await remoteApi.compact(botId, customInstructions)
        get().pushToast('info', 'Conversation compacted')
        return true
      } catch (cause) {
        get().pushToast('error', 'Could not compact conversation', remoteErrorMessage(cause))
        return false
      }
    },

    newConversation: async (botId) => {
      try {
        const result = await remoteApi.newConversation(botId)
        applyConversationCleared({
          botId: result.botId,
          clearedAt: result.clearedAt,
          deletedMessages: result.deletedMessages,
          deletedPins: result.deletedPins,
          deletedAttachments: result.deletedAttachments,
          purgedQueued: result.purgedQueued,
        })
        get().pushToast('info', 'New conversation started')
        return true
      } catch (cause) {
        get().pushToast('error', 'Could not start a new conversation', remoteErrorMessage(cause))
        return false
      }
    },

    setBotModel: async (botId, model) => {
      try {
        const detail = await remoteApi.setModel(botId, model)
        adoptDetail(detail)
      } catch (cause) {
        get().pushToast('error', 'Could not change model', remoteErrorMessage(cause))
      }
    },

    setBotReasoningEffort: async (botId, effort) => {
      try {
        const detail = await remoteApi.setReasoning(botId, effort)
        adoptDetail(detail)
      } catch (cause) {
        get().pushToast('error', 'Could not change reasoning effort', remoteErrorMessage(cause))
      }
    },

    setBotShowThinkingAndTools: async (botId, show) => {
      try {
        const updated = await remoteApi.updateSettings(botId, { showThinkingAndTools: show })
        set((state) => ({
          bots: state.bots.map((bot) => (bot.id === botId ? updated : bot)),
        }))
      } catch (cause) {
        get().pushToast('error', 'Could not update bot settings', remoteErrorMessage(cause))
      }
    },

    answerApproval: async (botId, requestId, answer) => {
      try {
        await remoteApi.answerApproval(botId, requestId, answer)
      } catch (cause) {
        get().pushToast('error', 'Could not send approval response', remoteErrorMessage(cause))
      }
    },

    setPendingQuote: (botId, quote) =>
      set((state) => ({ pendingQuotes: { ...state.pendingQuotes, [botId]: quote } })),

    setDraft: (botId, text) =>
      set((state) => ({ drafts: { ...state.drafts, [botId]: text } })),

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
      const promise = remoteApi
        .listAttachments(botId)
        .then((result) => {
          set((state) => {
            const prevCounts = state.countsByBot[botId] ?? EMPTY_COUNTS
            const nextRef: Record<string, RemoteWebAttachmentRecord | null> = {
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
          const message = remoteErrorMessage(cause)
          set((state) => ({
            attachmentsLoadingByBot: { ...state.attachmentsLoadingByBot, [botId]: false },
            attachmentsErrorByBot: { ...state.attachmentsErrorByBot, [botId]: message },
          }))
          get().pushToast('error', 'Could not load attachments', message)
          return get().attachmentsByBot[botId] ?? []
        })
        .finally(() => {
          inflightAttachments.delete(botId)
        })
      inflightAttachments.set(botId, promise)
      return promise
    },

    deleteBotAttachment: async (botId, attachmentId) => {
      try {
        const res = await remoteApi.deleteAttachment(botId, attachmentId)
        if (res.deleted) {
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
        return res.deleted
      } catch (cause) {
        get().pushToast('error', 'Could not delete attachment', remoteErrorMessage(cause))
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
      const promise = (
        typeof remoteApi.listKnowledgeSnapshot === 'function'
          ? remoteApi.listKnowledgeSnapshot(botId)
          : remoteApi.listKnowledge(botId).then((items) => ({
              items,
              memoryTags: get().memoryTagsByBot[botId] ?? [],
            }))
      )
        .then(({ items, memoryTags }) => {
          set((state) => {
            const prevCounts = state.countsByBot[botId] ?? EMPTY_COUNTS
            const sharedCount = state.skillInclusionsLoadedByBot[botId]
              ? (state.skillInclusionsByBot[botId] ?? []).filter((e) => e.effective).length
              : (prevCounts.sharedSkills ?? 0)
            return {
              knowledgeByBot: { ...state.knowledgeByBot, [botId]: items },
              memoryTagsByBot: { ...state.memoryTagsByBot, [botId]: memoryTags },
              knowledgeLoadedByBot: { ...state.knowledgeLoadedByBot, [botId]: true },
              knowledgeLoadingByBot: { ...state.knowledgeLoadingByBot, [botId]: false },
              knowledgeErrorByBot: { ...state.knowledgeErrorByBot, [botId]: null },
              countsByBot: {
                ...state.countsByBot,
                [botId]: { ...prevCounts, knowledge: items.length + sharedCount, sharedSkills: sharedCount },
              },
            }
          })
          return items
        })
        .catch((cause) => {
          const message = remoteErrorMessage(cause)
          set((state) => ({
            knowledgeLoadingByBot: { ...state.knowledgeLoadingByBot, [botId]: false },
            knowledgeErrorByBot: { ...state.knowledgeErrorByBot, [botId]: message },
          }))
          get().pushToast('error', 'Could not load knowledge', message)
          return get().knowledgeByBot[botId] ?? []
        })
        .finally(() => {
          inflightKnowledge.delete(botId)
        })
      inflightKnowledge.set(botId, promise)
      return promise
    },

    saveBotMemory: async (botId, input) => {
      const result = await remoteApi.saveMemory(botId, input)
      await get().loadBotKnowledge(botId, { force: true })
      return result
    },

    createBotMemoryTag: async (botId, name) => {
      const res = await remoteApi.createMemoryTag(botId, name)
      const tags = await remoteApi.listMemoryTags(botId)
      set((state) => ({
        memoryTagsByBot: { ...state.memoryTagsByBot, [botId]: tags },
      }))
      return res
    },

    renameBotMemoryTag: async (botId, tagId, name) => {
      const res = await remoteApi.renameMemoryTag(botId, tagId, name)
      await get().loadBotKnowledge(botId, { force: true })
      return res
    },

    deleteBotMemoryTag: async (botId, tagId) => {
      const res = await remoteApi.deleteMemoryTag(botId, tagId)
      if (res.deleted) {
        await get().loadBotKnowledge(botId, { force: true })
      }
      return res.deleted
    },

    assignBotMemoryTag: async (botId, memoryId, tagId) => {
      const res = await remoteApi.assignMemoryTag(botId, memoryId, tagId)
      await get().loadBotKnowledge(botId, { force: true })
      return res
    },

    removeBotMemoryTag: async (botId, memoryId, tagId) => {
      const res = await remoteApi.removeMemoryTag(botId, memoryId, tagId)
      await get().loadBotKnowledge(botId, { force: true })
      return res
    },

    saveBotSkill: async (botId, input) => {
      const saved = await remoteApi.saveSkill(botId, input)
      set((state) => {
        const existing = state.knowledgeByBot[botId] ?? []
        const rest = existing.filter((item) => item.id !== saved.id)
        const nextList = [saved, ...rest]
        const prevCounts = state.countsByBot[botId] ?? EMPTY_COUNTS
        const sharedCount = state.skillInclusionsLoadedByBot[botId]
          ? (state.skillInclusionsByBot[botId] ?? []).filter((e) => e.effective).length
          : (prevCounts.sharedSkills ?? 0)
        return {
          knowledgeByBot: { ...state.knowledgeByBot, [botId]: nextList },
          knowledgeLoadedByBot: { ...state.knowledgeLoadedByBot, [botId]: true },
          countsByBot: {
            ...state.countsByBot,
            [botId]: { ...prevCounts, knowledge: nextList.length + sharedCount, sharedSkills: sharedCount },
          },
        }
      })
      return saved
    },

    deleteBotKnowledge: async (botId, id) => {
      try {
        const res = await remoteApi.deleteKnowledge(botId, id)
        if (res.deleted) {
          set((state) => {
            const existing = state.knowledgeByBot[botId] ?? []
            const nextList = existing.filter((item) => item.id !== id)
            const prevCounts = state.countsByBot[botId] ?? EMPTY_COUNTS
            const sharedCount = state.skillInclusionsLoadedByBot[botId]
              ? (state.skillInclusionsByBot[botId] ?? []).filter((e) => e.effective).length
              : (prevCounts.sharedSkills ?? 0)
            return {
              knowledgeByBot: { ...state.knowledgeByBot, [botId]: nextList },
              countsByBot: {
                ...state.countsByBot,
                [botId]: { ...prevCounts, knowledge: nextList.length + sharedCount, sharedSkills: sharedCount },
              },
            }
          })
        }
        return res.deleted
      } catch (cause) {
        get().pushToast('error', 'Could not remove knowledge item', remoteErrorMessage(cause))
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
        notificationsOpen: false,
        error: null,
      })
      if (window.location.pathname !== '/') {
        window.history.pushState(null, '', '/')
      }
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
      const promise = remoteApi
        .listSkillLibrary()
        .then((res) => {
          set({
            skillLibrary: res,
            skillLibraryLoaded: true,
            skillLibraryLoading: false,
            skillLibraryError: null,
          })
          return res
        })
        .catch((cause) => {
          const message = remoteErrorMessage(cause)
          set({ skillLibraryLoading: false, skillLibraryError: message })
          return get().skillLibrary
        })
        .finally(() => {
          if (inflightSkillLibrary === promise) inflightSkillLibrary = null
        })
      inflightSkillLibrary = promise
      return promise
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
      const promise = remoteApi
        .listBotSkillInclusions(botId)
        .then((items) => {
          set((state) => {
            const prevCounts = state.countsByBot[botId] ?? EMPTY_COUNTS
            const localCount = state.knowledgeLoadedByBot[botId]
              ? (state.knowledgeByBot[botId] ?? []).length
              : Math.max(0, prevCounts.knowledge - (prevCounts.sharedSkills ?? 0))
            const sharedCount = items.filter((e) => e.effective).length
            return {
              skillInclusionsByBot: { ...state.skillInclusionsByBot, [botId]: items },
              skillInclusionsLoadedByBot: { ...state.skillInclusionsLoadedByBot, [botId]: true },
              skillInclusionsLoadingByBot: { ...state.skillInclusionsLoadingByBot, [botId]: false },
              skillInclusionsErrorByBot: { ...state.skillInclusionsErrorByBot, [botId]: null },
              countsByBot: {
                ...state.countsByBot,
                [botId]: { ...prevCounts, knowledge: localCount + sharedCount, sharedSkills: sharedCount },
              },
            }
          })
          return items
        })
        .catch((cause) => {
          const message = remoteErrorMessage(cause)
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
      const items = await remoteApi.setBotSkillInclusion(botId, ref, mode)
      set((state) => {
        const prevCounts = state.countsByBot[botId] ?? EMPTY_COUNTS
        const localCount = state.knowledgeLoadedByBot[botId]
          ? (state.knowledgeByBot[botId] ?? []).length
          : Math.max(0, prevCounts.knowledge - (prevCounts.sharedSkills ?? 0))
        const sharedCount = items.filter((e) => e.effective).length
        return {
          skillInclusionsByBot: { ...state.skillInclusionsByBot, [botId]: items },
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
      return items
    },

    saveLibrarySkill: async (input) => {
      const result = await remoteApi.saveLibrarySkill(input)
      void get().loadSkillLibrary({ force: true })
      return result
    },

    setLibrarySkillIncludeInAllBots: async (ref, includeInAllBots) => {
      const result = await remoteApi.setLibrarySkillIncludeInAllBots(ref, includeInAllBots)
      void get().loadSkillLibrary({ force: true })
      return result
    },

    deleteLibrarySkill: async (id) => {
      const result = await remoteApi.deleteLibrarySkill(id)
      void get().loadSkillLibrary({ force: true })
      return result
    },

    copyBotSkillToLibrary: async (botId, knowledgeId, options) => {
      const result = await remoteApi.copyBotSkillToLibrary(botId, knowledgeId, options)
      void get().loadSkillLibrary({ force: true })
      void get().loadBotSkillInclusions(botId, { force: true })
      return result
    },

    duplicateLibrarySkillToBot: async (botId, librarySkillId, options) => {
      const result = await remoteApi.duplicateLibrarySkillToBot(botId, librarySkillId, options)
      set((state) => {
        const existing = state.knowledgeByBot[botId] ?? []
        const nextList = [result.skill, ...existing.filter((item) => item.id !== result.skill.id)]
        const prevCounts = state.countsByBot[botId] ?? EMPTY_COUNTS
        const nextInclusions = state.skillInclusionsLoadedByBot[botId]
          ? (state.skillInclusionsByBot[botId] ?? []).map((entry) =>
              result.unlinkedLibrary &&
              entry.source === 'library' &&
              entry.id === String(librarySkillId)
                ? { ...entry, effective: false, includedViaAllBots: false }
                : entry,
            )
          : undefined
        const sharedCount = nextInclusions
          ? nextInclusions.filter((e) => e.effective).length
          : Math.max(0, (prevCounts.sharedSkills ?? 0) - (result.unlinkedLibrary ? 1 : 0))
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
              knowledge: nextList.length + sharedCount,
              sharedSkills: sharedCount,
            },
          },
        }
      })
      void get().loadBotKnowledge(botId, { force: true })
      void get().loadBotAttachments(botId, { force: true })
      void get().loadBotSkillInclusions(botId, { force: true })
      return result
    },

    removeBotSkillAmendment: async (botId, librarySkillId) => {
      const result = await remoteApi.removeBotSkillAmendment(botId, librarySkillId)
      set((state) => ({
        skillLibraryRevision: state.skillLibraryRevision + 1,
      }))
      void get().loadBotSkillInclusions(botId, { force: true })
      if (get().skillLibraryLoaded) {
        void get().loadSkillLibrary({ force: true })
      }
      return result
    },

    setExternalSkillSourceEnabled: async (sourceId, enabled) => {
      const source = await remoteApi.setExternalSkillSourceEnabled(sourceId, enabled)
      void get().loadSkillLibrary({ force: true })
      return source
    },

    removeExternalSkillSource: async (sourceId) => {
      const removed = await remoteApi.removeExternalSkillSource(sourceId)
      void get().loadSkillLibrary({ force: true })
      return removed
    },

    rescanExternalSkillSources: async (sourceId) => {
      const res = await remoteApi.rescanExternalSkillSources(sourceId)
      void get().loadSkillLibrary({ force: true })
      return res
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
      const promise = remoteApi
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
          const message = remoteErrorMessage(cause)
          set((state) => ({
            pinsLoadingByBot: { ...state.pinsLoadingByBot, [botId]: false },
            pinsErrorByBot: { ...state.pinsErrorByBot, [botId]: message },
          }))
          get().pushToast('error', 'Could not load pinned messages', message)
          return get().pinsByBot[botId] ?? []
        })
        .finally(() => {
          inflightPins.delete(botId)
        })
      inflightPins.set(botId, promise)
      return promise
    },

    setMessagePinned: async (botId, messageId, pinned) => {
      try {
        const pins = await remoteApi.setMessagePinned(botId, messageId, pinned)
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
        get().pushToast('error', pinned ? 'Could not pin message' : 'Could not unpin message', remoteErrorMessage(cause))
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
      const promise = remoteApi
        .listRoutines(botId)
        .then(({ routines, timezone }) => {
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
              ...(timezone ? { profileTimezone: timezone } : {}),
            }
          })
          return routines
        })
        .catch((cause) => {
          const message = remoteErrorMessage(cause)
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

    setBotRoutineEnabled: async (botId, routineId, enabled) => {
      const prev = get().routinesByBot[botId]
      try {
        const updated = await remoteApi.setRoutineEnabled(botId, routineId, enabled)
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
        get().pushToast('error', enabled ? 'Could not enable routine' : 'Could not pause routine', remoteErrorMessage(cause))
        return null
      }
    },

    deleteBotRoutine: async (botId, routineId) => {
      try {
        const ok = await remoteApi.deleteRoutine(botId, routineId)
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
        return ok
      } catch (cause) {
        get().pushToast('error', 'Could not delete routine', remoteErrorMessage(cause))
        return false
      }
    },

    runBotRoutineNow: async (botId, routineId) => {
      try {
        const { routine } = await remoteApi.runRoutineNow(botId, routineId)
        set((state) => ({
          routinesByBot: {
            ...state.routinesByBot,
            [botId]: (state.routinesByBot[botId] ?? []).map((item) => (item.id === routineId ? routine : item)),
          },
          routinesLoadedByBot: { ...state.routinesLoadedByBot, [botId]: true },
        }))
        return true
      } catch (cause) {
        get().pushToast('error', 'Could not run routine', remoteErrorMessage(cause))
        return false
      }
    },

    loadBotWorkflows: async (botId, opts) => {
      if (!opts?.force && get().workflowsLoadedByBot[botId]) {
        return get().workflowsByBot[botId] ?? []
      }
      const existing = inflightWorkflows.get(botId)
      if (existing) {
        if (opts?.force) pendingWorkflowRefetch.add(botId)
        return existing
      }
      pendingWorkflowRefetch.delete(botId)
      set((state) => ({
        workflowsLoadingByBot: { ...state.workflowsLoadingByBot, [botId]: true },
        workflowsErrorByBot: { ...state.workflowsErrorByBot, [botId]: null },
      }))
      const promise = remoteApi
        .listWorkflows(botId)
        .then(({ workflows }) => {
          set((state) => {
            const prevCounts = state.countsByBot[botId] ?? EMPTY_COUNTS
            return {
              workflowsByBot: { ...state.workflowsByBot, [botId]: workflows },
              workflowsLoadedByBot: { ...state.workflowsLoadedByBot, [botId]: true },
              workflowsLoadingByBot: { ...state.workflowsLoadingByBot, [botId]: false },
              workflowsErrorByBot: { ...state.workflowsErrorByBot, [botId]: null },
              countsByBot: {
                ...state.countsByBot,
                [botId]: { ...prevCounts, workflows: workflows.length },
              },
            }
          })
          return workflows
        })
        .catch((cause) => {
          const message = remoteErrorMessage(cause)
          set((state) => ({
            workflowsLoadingByBot: { ...state.workflowsLoadingByBot, [botId]: false },
            workflowsErrorByBot: { ...state.workflowsErrorByBot, [botId]: message },
          }))
          throw cause
        })
        .finally(() => {
          inflightWorkflows.delete(botId)
          if (pendingWorkflowRefetch.delete(botId) && get().authStatus === 'authenticated') {
            void get().loadBotWorkflows(botId, { force: true }).catch(() => undefined)
          }
        })
      inflightWorkflows.set(botId, promise)
      return promise
    },

    loadBotWorkflowDetail: async (botId, workflowId, opts) => {
      const key = `${botId}:${workflowId}`
      if (!opts?.force && get().workflowDetailsByKey[key]) {
        return get().workflowDetailsByKey[key]
      }
      const existing = inflightWorkflowDetails.get(key)
      if (existing) {
        if (opts?.force) pendingWorkflowDetailRefetch.add(key)
        return existing
      }
      pendingWorkflowDetailRefetch.delete(key)
      set((state) => ({
        workflowDetailLoadingByKey: { ...state.workflowDetailLoadingByKey, [key]: true },
        workflowDetailErrorByKey: { ...state.workflowDetailErrorByKey, [key]: null },
      }))
      const promise = remoteApi
        .getWorkflow(botId, workflowId)
        .then((detail) => {
          set((state) => ({
            workflowDetailsByKey: { ...state.workflowDetailsByKey, [key]: detail },
            workflowDetailLoadingByKey: { ...state.workflowDetailLoadingByKey, [key]: false },
            workflowDetailErrorByKey: { ...state.workflowDetailErrorByKey, [key]: null },
          }))
          return detail
        })
        .catch((cause) => {
          const message = remoteErrorMessage(cause)
          set((state) => ({
            workflowDetailLoadingByKey: { ...state.workflowDetailLoadingByKey, [key]: false },
            workflowDetailErrorByKey: { ...state.workflowDetailErrorByKey, [key]: message },
          }))
          throw cause
        })
        .finally(() => {
          inflightWorkflowDetails.delete(key)
          if (pendingWorkflowDetailRefetch.delete(key) && get().authStatus === 'authenticated') {
            void get().loadBotWorkflowDetail(botId, workflowId, { force: true }).catch(() => undefined)
          }
        })
      inflightWorkflowDetails.set(key, promise)
      return promise
    },

    loadBotWorkflowRunDetail: async (botId, workflowId, runId, opts) => {
      const key = `${botId}:${workflowId}:${runId}`
      if (!opts?.force && get().workflowRunDetailsByKey[key]) {
        return get().workflowRunDetailsByKey[key]
      }
      const existing = inflightWorkflowRunDetails.get(key)
      if (existing) {
        if (opts?.force) pendingWorkflowRunDetailRefetch.add(key)
        return existing
      }
      pendingWorkflowRunDetailRefetch.delete(key)
      set((state) => ({
        workflowRunDetailLoadingByKey: { ...state.workflowRunDetailLoadingByKey, [key]: true },
        workflowRunDetailErrorByKey: { ...state.workflowRunDetailErrorByKey, [key]: null },
      }))
      const promise = remoteApi
        .getWorkflowRun(botId, workflowId, runId)
        .then((detail) => {
          set((state) => ({
            workflowRunDetailsByKey: { ...state.workflowRunDetailsByKey, [key]: detail },
            workflowRunDetailLoadingByKey: { ...state.workflowRunDetailLoadingByKey, [key]: false },
            workflowRunDetailErrorByKey: { ...state.workflowRunDetailErrorByKey, [key]: null },
          }))
          return detail
        })
        .catch((cause) => {
          const message = remoteErrorMessage(cause)
          set((state) => ({
            workflowRunDetailLoadingByKey: { ...state.workflowRunDetailLoadingByKey, [key]: false },
            workflowRunDetailErrorByKey: { ...state.workflowRunDetailErrorByKey, [key]: message },
          }))
          throw cause
        })
        .finally(() => {
          inflightWorkflowRunDetails.delete(key)
          if (pendingWorkflowRunDetailRefetch.delete(key) && get().authStatus === 'authenticated') {
            void get().loadBotWorkflowRunDetail(botId, workflowId, runId, { force: true }).catch(() => undefined)
          }
        })
      inflightWorkflowRunDetails.set(key, promise)
      return promise
    },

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
      const promise = remoteApi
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
            const message = remoteErrorMessage(cause)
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
          if (pendingTasksReload.delete(botId) && get().authStatus === 'authenticated') {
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

    cancelBotTask: async (botId, taskId) => {
      try {
        const res = await remoteApi.cancelTask(botId, taskId)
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
          error: remoteErrorMessage(cause),
        }
      }
    },

    loadToolOutput: async (botId, messageId) => {
      const cached = get().toolOutputsByBot[botId]?.[messageId]
      if (cached) return cached
      const key = `${botId}:${messageId}`
      const existing = inflightToolOutputs.get(key)
      if (existing) return existing
      const epoch = toolOutputEpoch.get(key) ?? 0
      const promise = remoteApi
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
  }

  return store
})
