/**
 * Zustand store for the dedicated Remote Web Bots client.
 * Manages auth session, live SSE updates via the shared stream event batcher
 * and `applyAgentChatEvents` reducer, reconnect snapshot refresh, URL routing,
 * theme preference, and toast notifications.
 */
import { create } from 'zustand'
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
  defaultBotBuiltinGroupCollapseState,
  initialBotTranscriptPaginationState,
  isBuiltinBotGroupId,
  mergeOlderTranscriptPageState,
  prependOlderTranscriptItems,
  sortBotGroups,
  sortBotSummariesForList,
  transcriptHasMessageId,
  type BotBuiltinGroupCollapseState,
  type BotGroup,
  type BotKnowledgeItem,
  type BotMessagePin,
  type BotTranscriptPaginationState,
  type CreateBotInput,
  type MessageQuote,
  type UpdateBotInput,
} from '@shared/bots'
import type {
  RemoteWebAttachmentRecord,
  RemoteWebBotDetailResponse,
  RemoteWebBotSummary,
  RemoteWebDegradedInfo,
  RemoteWebMcpServerSummary,
} from '@shared/remoteWeb'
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
  knowledgeByBot: Record<string, BotKnowledgeItem[]>
  knowledgeLoadedByBot: Record<string, boolean>
  pinsByBot: Record<string, BotMessagePin[]>
  pinsLoadedByBot: Record<string, boolean>
  routinesByBot: Record<string, BotRoutine[]>
  routinesLoadedByBot: Record<string, boolean>
  profileTimezone: string | null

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
  openBot: (botId: string, options?: { pushHistory?: boolean }) => Promise<RemoteWebBotDetailResponse | null>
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
  setBotModel: (botId: string, model: AiModelRef | null) => Promise<void>
  setBotReasoningEffort: (botId: string, effort: AiReasoningEffort | null) => Promise<void>
  setBotShowThinkingAndTools: (botId: string, show: boolean) => Promise<void>
  answerApproval: (botId: string, requestId: string, answer: AgentApproval) => Promise<void>
  setPendingQuote: (botId: string, quote: MessageQuote | null) => void
  setDraft: (botId: string, text: string) => void

  loadBotAttachments: (botId: string) => Promise<RemoteWebAttachmentRecord[]>
  deleteBotAttachment: (botId: string, attachmentId: string) => Promise<boolean>
  loadBotKnowledge: (botId: string) => Promise<BotKnowledgeItem[]>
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
  loadBotPins: (botId: string) => Promise<BotMessagePin[]>
  setMessagePinned: (botId: string, messageId: number, pinned: boolean) => Promise<BotMessagePin[] | null>
  loadBotRoutines: (botId: string) => Promise<BotRoutine[]>
  setBotRoutineEnabled: (botId: string, routineId: string, enabled: boolean) => Promise<BotRoutine | null>
  deleteBotRoutine: (botId: string, routineId: string) => Promise<boolean>
  runBotRoutineNow: (botId: string, routineId: string) => Promise<boolean>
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
  knowledgeByBot: {} as Record<string, BotKnowledgeItem[]>,
  knowledgeLoadedByBot: {} as Record<string, boolean>,
  pinsByBot: {} as Record<string, BotMessagePin[]>,
  pinsLoadedByBot: {} as Record<string, boolean>,
  routinesByBot: {} as Record<string, BotRoutine[]>,
  routinesLoadedByBot: {} as Record<string, boolean>,
  profileTimezone: null as string | null,
}

let nextToastId = 1

export const useRemoteBots = create<RemoteBotsStore>()((set, get) => {
  let closeSse: (() => void) | null = null
  let verifyingSessionOnSseError = false
  let inflightBootstrap: Promise<void> | null = null
  const paginationGeneration = new Map<string, number>()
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
      return {
        transcripts: { ...current.transcripts, [botId]: nextTranscript },
        ...(nextPageState && nextPageState !== pageState
          ? { transcriptPagination: { ...current.transcriptPagination, [botId]: nextPageState } }
          : {}),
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
      const exists = state.bots.some((item) => item.id === detail.bot.id)
      const bots = exists
        ? state.bots.map((item) => (item.id === detail.bot.id ? detail.bot : item))
        : sortBotSummariesForList([detail.bot, ...state.bots])
      return {
        bots,
        models: detail.models,
        transcripts: { ...state.transcripts, [detail.bot.id]: detail.transcript },
        transcriptPagination: {
          ...state.transcriptPagination,
          [detail.bot.id]: initialBotTranscriptPaginationState(detail.transcriptPage, detail.transcript),
        },
        botModels: { ...state.botModels, [detail.bot.id]: detail.model },
        botReasoningEfforts: { ...state.botReasoningEfforts, [detail.bot.id]: detail.reasoningEffort },
        loadingBotId: state.loadingBotId === detail.bot.id ? null : state.loadingBotId,
        attachmentsByBot: { ...state.attachmentsByBot, [detail.bot.id]: detail.attachments },
        attachmentsLoadedByBot: { ...state.attachmentsLoadedByBot, [detail.bot.id]: true },
        knowledgeByBot: { ...state.knowledgeByBot, [detail.bot.id]: detail.knowledge },
        knowledgeLoadedByBot: { ...state.knowledgeLoadedByBot, [detail.bot.id]: true },
        pinsByBot: { ...state.pinsByBot, [detail.bot.id]: detail.pins },
        pinsLoadedByBot: { ...state.pinsLoadedByBot, [detail.bot.id]: true },
        ...(detail.routines !== undefined
          ? {
              routinesByBot: { ...state.routinesByBot, [detail.bot.id]: detail.routines },
              routinesLoadedByBot: { ...state.routinesLoadedByBot, [detail.bot.id]: true },
            }
          : {}),
        ...(detail.timezone ? { profileTimezone: detail.timezone } : {}),
        error: null,
      }
    })
  }

  const connectSse = () => {
    disconnectSse()
    set({ connectionStatus: 'connecting' })
    closeSse = openRemoteEventStream({
      onOpen: (isReconnect) => {
        set({ connectionStatus: 'connected' })
        if (isReconnect) {
          void get().hydrate()
          const activeId = get().activeBotId
          if (activeId) {
            void get().openBot(activeId, { pushHistory: false })
          }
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
        if (name === 'bots:list') {
          const data = payload as {
            bots: RemoteWebBotSummary[]
            groups?: BotGroup[]
            builtinGroupCollapsed?: BotBuiltinGroupCollapseState
            models?: AgentModelInfo[]
            defaultModel?: AgentModelInfo | null
            defaultReasoningEffort?: AiReasoningEffort
            degraded?: RemoteWebDegradedInfo | null
          }
          set((state) => {
            const nextDegraded = data.degraded === undefined ? state.degraded : data.degraded
            const activeExists =
              !nextDegraded && (!state.activeBotId || data.bots.some((bot) => bot.id === state.activeBotId))
            const nextDefaultModel = data.defaultModel !== undefined ? data.defaultModel : state.defaultModel
            const nextDefaultEffort =
              data.defaultReasoningEffort !== undefined
                ? data.defaultReasoningEffort
                : state.defaultReasoningEffort
            let botModels = state.botModels
            let botModelsCloned = false
            let botReasoningEfforts = state.botReasoningEfforts
            let botEffortsCloned = false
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
              ...(data.degraded !== undefined ? { degraded: nextDegraded } : {}),
              loaded: true,
              ...(botModelsCloned ? { botModels } : {}),
              ...(botEffortsCloned ? { botReasoningEfforts } : {}),
              activeBotId: activeExists ? state.activeBotId : null,
            }
          })
          return
        }
        if (name === 'bots:event') {
          const data = payload as { botId: string; event: AgentChatEvent }
          const state = get()
          if (state.transcripts[data.botId]) {
            eventBatcher.push(data.botId, data.event)
          }
          if (data.event.type === 'settled' && !data.event.aborted && state.activeBotId === data.botId) {
            void remoteApi.markRead(data.botId).catch(() => undefined)
          }
          return
        }
        if (name === 'bots:attachments') {
          const data = payload as { botId: string; attachments: RemoteWebAttachmentRecord[] }
          set((state) => ({
            attachmentsByBot: { ...state.attachmentsByBot, [data.botId]: data.attachments },
            attachmentsLoadedByBot: { ...state.attachmentsLoadedByBot, [data.botId]: true },
          }))
          return
        }
        if (name === 'bots:knowledge') {
          const data = payload as { botId: string; items: BotKnowledgeItem[] }
          set((state) => ({
            knowledgeByBot: { ...state.knowledgeByBot, [data.botId]: data.items },
            knowledgeLoadedByBot: { ...state.knowledgeLoadedByBot, [data.botId]: true },
          }))
          return
        }
        if (name === 'bots:pins') {
          const data = payload as { botId: string; pins: BotMessagePin[] }
          set((state) => ({
            pinsByBot: { ...state.pinsByBot, [data.botId]: data.pins },
            pinsLoadedByBot: { ...state.pinsLoadedByBot, [data.botId]: true },
          }))
          return
        }
        if (name === 'bots:routines') {
          const data = payload as BotRoutinesChangedPayload
          set((state) => ({
            routinesByBot: { ...state.routinesByBot, [data.botId]: data.routines },
            routinesLoadedByBot: { ...state.routinesLoadedByBot, [data.botId]: true },
            ...(data.timezone ? { profileTimezone: data.timezone } : {}),
          }))
          return
        }
        if (name === 'mcp:changed') {
          const data = payload as { servers: RemoteWebMcpServerSummary[] }
          set({ mcpServers: data.servers })
        }
      },
    })
  }

  const startAuthenticatedSession = async () => {
    connectSse()
    await get().hydrate()
    const routeBotId = parseBotIdFromPathname(window.location.pathname)
    if (routeBotId) {
      const exists = get().bots.some((b) => b.id === routeBotId)
      if (exists) {
        await get().openBot(routeBotId, { pushHistory: false })
      } else {
        window.history.replaceState(null, '', '/')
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
      eventBatcher.clearAll()
      try {
        await remoteApi.logout()
      } catch {
        // Always clear local state even if server already expired the session.
      }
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
      disconnectSse()
      paginationGeneration.clear()
      eventBatcher.clearAll()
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
        set((state) => {
          const activeExists =
            !degraded && (!state.activeBotId || list.bots.some((bot) => bot.id === state.activeBotId))
          return {
            bots: list.bots,
            groups: sortBotGroups(list.groups ?? []),
            builtinGroupCollapsed: list.builtinGroupCollapsed ?? defaultBotBuiltinGroupCollapseState(),
            mcpServers: list.mcpServers,
            models: list.models,
            defaultModel: list.defaultModel,
            defaultReasoningEffort: list.defaultReasoningEffort,
            degraded,
            loaded: true,
            loading: false,
            error: null,
            activeBotId: activeExists ? state.activeBotId : null,
          }
        })
      } catch (cause) {
        set({ loading: false, loaded: true, error: remoteErrorMessage(cause) })
      }
    },

    openBot: async (botId, opts) => {
      const prevActive = get().activeBotId
      if (prevActive && prevActive !== botId) eventBatcher.flush(prevActive)
      set({ activeBotId: botId, loadingBotId: botId, error: null })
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
        set((state) => ({
          loadingBotId: state.loadingBotId === botId ? null : state.loadingBotId,
          error: message,
        }))
        get().pushToast('error', 'Could not open bot', message)
        return null
      }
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
          return {
            transcripts: { ...state.transcripts, [botId]: nextTranscript },
            transcriptPagination: { ...state.transcriptPagination, [botId]: nextPage },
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
          return {
            transcripts: { ...state.transcripts, [botId]: nextTranscript },
            transcriptPagination: {
              ...state.transcriptPagination,
              [botId]: initialBotTranscriptPaginationState(result.page, nextTranscript),
            },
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
          return {
            transcripts: { ...state.transcripts, [botId]: nextTranscript },
            transcriptPagination: {
              ...state.transcriptPagination,
              [botId]: initialBotTranscriptPaginationState(result.page, nextTranscript),
            },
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
      set({ activeBotId: null, error: null })
      if (opts?.pushHistory !== false && window.location.pathname !== '/') {
        window.history.pushState({ botId: null }, '', '/')
      }
    },

    syncRouteFromLocation: () => {
      if (get().authStatus !== 'authenticated') return
      const botId = parseBotIdFromPathname(window.location.pathname)
      if (!botId) {
        const prevActive = get().activeBotId
        if (prevActive) eventBatcher.flush(prevActive)
        set({ activeBotId: null })
        return
      }
      if (get().activeBotId !== botId) {
        void get().openBot(botId, { pushHistory: false })
      }
    },

    createBot: async (input) => {
      const created = await remoteApi.createBot(input)
      set((state) => ({
        bots: sortBotSummariesForList([created, ...state.bots.filter((bot) => bot.id !== created.id)]),
        transcripts: { ...state.transcripts, [created.id]: EMPTY_TRANSCRIPT },
        transcriptPagination: {
          ...state.transcriptPagination,
          [created.id]: initialBotTranscriptPaginationState(null, EMPTY_TRANSCRIPT),
        },
        botModels: { ...state.botModels, [created.id]: created.resolvedModel },
        activeBotId: created.id,
        error: null,
      }))
      void get().openBot(created.id)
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
      await remoteApi.deleteBot(botId)
      paginationGeneration.delete(botId)
      eventBatcher.clear(botId)
      const wasActive = get().activeBotId === botId
      set((state) => {
        const transcripts = { ...state.transcripts }
        const transcriptPagination = { ...state.transcriptPagination }
        const botModels = { ...state.botModels }
        const botReasoningEfforts = { ...state.botReasoningEfforts }
        const pendingQuotes = { ...state.pendingQuotes }
        const drafts = { ...state.drafts }
        const attachmentsByBot = { ...state.attachmentsByBot }
        const attachmentsLoadedByBot = { ...state.attachmentsLoadedByBot }
        const knowledgeByBot = { ...state.knowledgeByBot }
        const knowledgeLoadedByBot = { ...state.knowledgeLoadedByBot }
        const pinsByBot = { ...state.pinsByBot }
        const pinsLoadedByBot = { ...state.pinsLoadedByBot }
        delete transcripts[botId]
        delete transcriptPagination[botId]
        delete botModels[botId]
        delete botReasoningEfforts[botId]
        delete pendingQuotes[botId]
        delete drafts[botId]
        delete attachmentsByBot[botId]
        delete attachmentsLoadedByBot[botId]
        delete knowledgeByBot[botId]
        delete knowledgeLoadedByBot[botId]
        delete pinsByBot[botId]
        delete pinsLoadedByBot[botId]
        return {
          bots: state.bots.filter((bot) => bot.id !== botId),
          transcripts,
          transcriptPagination,
          botModels,
          botReasoningEfforts,
          pendingQuotes,
          drafts,
          attachmentsByBot,
          attachmentsLoadedByBot,
          knowledgeByBot,
          knowledgeLoadedByBot,
          pinsByBot,
          pinsLoadedByBot,
          activeBotId: state.activeBotId === botId ? null : state.activeBotId,
        }
      })
      if (wasActive && window.location.pathname !== '/') {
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

    loadBotAttachments: async (botId) => {
      try {
        const result = await remoteApi.listAttachments(botId)
        set((state) => ({
          attachmentsByBot: { ...state.attachmentsByBot, [botId]: result.attachments },
          attachmentsLoadedByBot: { ...state.attachmentsLoadedByBot, [botId]: true },
        }))
        return result.attachments
      } catch (cause) {
        get().pushToast('error', 'Could not load attachments', remoteErrorMessage(cause))
        return get().attachmentsByBot[botId] ?? []
      }
    },

    deleteBotAttachment: async (botId, attachmentId) => {
      try {
        const res = await remoteApi.deleteAttachment(botId, attachmentId)
        if (res.deleted) {
          set((state) => ({
            attachmentsByBot: {
              ...state.attachmentsByBot,
              [botId]: (state.attachmentsByBot[botId] ?? []).filter((item) => item.id !== attachmentId),
            },
          }))
        }
        return res.deleted
      } catch (cause) {
        get().pushToast('error', 'Could not delete attachment', remoteErrorMessage(cause))
        return false
      }
    },

    loadBotKnowledge: async (botId) => {
      try {
        const items = await remoteApi.listKnowledge(botId)
        set((state) => ({
          knowledgeByBot: { ...state.knowledgeByBot, [botId]: items },
          knowledgeLoadedByBot: { ...state.knowledgeLoadedByBot, [botId]: true },
        }))
        return items
      } catch (cause) {
        get().pushToast('error', 'Could not load knowledge', remoteErrorMessage(cause))
        return get().knowledgeByBot[botId] ?? []
      }
    },

    saveBotSkill: async (botId, input) => {
      const saved = await remoteApi.saveSkill(botId, input)
      set((state) => {
        const existing = state.knowledgeByBot[botId] ?? []
        const rest = existing.filter((item) => item.id !== saved.id)
        return {
          knowledgeByBot: { ...state.knowledgeByBot, [botId]: [saved, ...rest] },
          knowledgeLoadedByBot: { ...state.knowledgeLoadedByBot, [botId]: true },
        }
      })
      return saved
    },

    deleteBotKnowledge: async (botId, id) => {
      try {
        const res = await remoteApi.deleteKnowledge(botId, id)
        if (res.deleted) {
          set((state) => ({
            knowledgeByBot: {
              ...state.knowledgeByBot,
              [botId]: (state.knowledgeByBot[botId] ?? []).filter((item) => item.id !== id),
            },
          }))
        }
        return res.deleted
      } catch (cause) {
        get().pushToast('error', 'Could not remove knowledge item', remoteErrorMessage(cause))
        return false
      }
    },

    loadBotPins: async (botId) => {
      try {
        const pins = await remoteApi.listPinnedMessages(botId)
        set((state) => ({
          pinsByBot: { ...state.pinsByBot, [botId]: pins },
          pinsLoadedByBot: { ...state.pinsLoadedByBot, [botId]: true },
        }))
        return pins
      } catch (cause) {
        get().pushToast('error', 'Could not load pinned messages', remoteErrorMessage(cause))
        return get().pinsByBot[botId] ?? []
      }
    },

    setMessagePinned: async (botId, messageId, pinned) => {
      try {
        const pins = await remoteApi.setMessagePinned(botId, messageId, pinned)
        set((state) => ({
          pinsByBot: { ...state.pinsByBot, [botId]: pins },
          pinsLoadedByBot: { ...state.pinsLoadedByBot, [botId]: true },
        }))
        return pins
      } catch (cause) {
        get().pushToast('error', pinned ? 'Could not pin message' : 'Could not unpin message', remoteErrorMessage(cause))
        return null
      }
    },

    loadBotRoutines: async (botId) => {
      const { routines, timezone } = await remoteApi.listRoutines(botId)
      set((state) => ({
        routinesByBot: { ...state.routinesByBot, [botId]: routines },
        routinesLoadedByBot: { ...state.routinesLoadedByBot, [botId]: true },
        ...(timezone ? { profileTimezone: timezone } : {}),
      }))
      return routines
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
        set((state) => ({
          routinesByBot: {
            ...state.routinesByBot,
            [botId]: (state.routinesByBot[botId] ?? []).filter((item) => item.id !== routineId),
          },
          routinesLoadedByBot: { ...state.routinesLoadedByBot, [botId]: true },
        }))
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
  }

  return store
})
