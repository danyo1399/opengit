/**
 * Zustand store for profile-scoped Bots: list state, unread badges, active
 * pane/bot selection, live transcript streaming, per-bot drafts, and pending
 * message quotes.
 */
import { create } from 'zustand'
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
  defaultBotBuiltinGroupCollapseState,
  initialBotTranscriptPaginationState,
  isBuiltinBotGroupId,
  mergeOlderTranscriptPageState,
  prependOlderTranscriptItems,
  sortBotGroups,
  sortBotSummariesForList,
  transcriptHasMessageId,
  type BotAttachmentRecord,
  type BotBuiltinGroupCollapseState,
  type BotDetail,
  type BotGroup,
  type BotKnowledgeItem,
  type BotMessagePin,
  type BotSummary,
  type BotTranscriptPaginationState,
  type BotsDatabaseDegradedInfo,
  type CreateBotInput,
  type MessageQuote,
  type SaveBotSkillInput,
  type SetBotAvatarImageInput,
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
  paneOpen: boolean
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
  /** Saved knowledge entries (rules and skills) keyed by `botId`. */
  knowledgeByBot: Record<string, BotKnowledgeItem[]>
  /** Tracks which bots have loaded knowledge at least once. */
  knowledgeLoadedByBot: Record<string, boolean>
  /** Pinned chat messages keyed by `botId` (ordered newest-pinned first). */
  pinsByBot: Record<string, BotMessagePin[]>
  /** Tracks which bots have loaded pinned messages at least once. */
  pinsLoadedByBot: Record<string, boolean>
  /** Scheduled routines keyed by `botId`. */
  routinesByBot: Record<string, BotRoutine[]>
  /** Tracks which bots have loaded routines at least once. */
  routinesLoadedByBot: Record<string, boolean>

  hydrate: () => Promise<void>
  togglePane: (open?: boolean) => void
  openBot: (botId: string) => Promise<BotDetail | null>
  loadOlderMessages: (botId: string) => Promise<boolean>
  loadMessagesAround: (botId: string, messageId: number) => Promise<boolean>
  loadLatestMessages: (botId: string) => Promise<boolean>
  showList: () => void
  syncBots: (payload: {
    bots: BotSummary[]
    groups?: BotGroup[]
    builtinGroupCollapsed?: BotBuiltinGroupCollapseState
    models?: AgentModelInfo[]
    defaultModel?: AgentModelInfo | null
    defaultReasoningEffort?: AiReasoningEffort
    degraded?: BotsDatabaseDegradedInfo | null
  }) => void
  observeEvent: (botId: string, event: AgentChatEvent) => void
  createBot: (input: CreateBotInput) => Promise<BotSummary>
  updateBot: (botId: string, patch: UpdateBotInput) => Promise<BotSummary>
  setBotAvatarImage: (botId: string, input: SetBotAvatarImageInput) => Promise<BotSummary>
  removeBotAvatarImage: (botId: string) => Promise<BotSummary>
  setBotPinned: (botId: string, pinned: boolean) => Promise<BotSummary | null>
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
  loadBotAttachments: (botId: string) => Promise<BotAttachmentRecord[]>
  syncBotAttachments: (payload: { botId: string; attachments: BotAttachmentRecord[]; totalSizeBytes?: number }) => void
  deleteBotAttachment: (botId: string, attachmentId: string) => Promise<boolean>
  loadBotKnowledge: (botId: string) => Promise<BotKnowledgeItem[]>
  syncBotKnowledge: (payload: { botId: string; items: BotKnowledgeItem[] }) => void
  saveBotSkill: (botId: string, input: SaveBotSkillInput) => Promise<BotKnowledgeItem>
  deleteBotKnowledge: (botId: string, id: number) => Promise<boolean>
  loadBotPins: (botId: string) => Promise<BotMessagePin[]>
  syncBotPins: (payload: { botId: string; pins: BotMessagePin[] }) => void
  setMessagePinned: (botId: string, messageId: number, pinned: boolean) => Promise<BotMessagePin[] | null>
  loadBotRoutines: (botId: string) => Promise<BotRoutine[]>
  syncBotRoutines: (payload: BotRoutinesChangedPayload) => void
  setBotRoutineEnabled: (botId: string, routineId: string, enabled: boolean) => Promise<BotRoutine | null>
  deleteBotRoutine: (botId: string, routineId: string) => Promise<boolean>
  runBotRoutineNow: (botId: string, routineId: string) => Promise<boolean>
  abortBot: (botId: string) => Promise<void>
  compactBot: (botId: string, customInstructions?: string) => Promise<boolean>
  setBotModel: (botId: string, model: AiModelRef | null) => Promise<void>
  setBotReasoningEffort: (botId: string, effort: AiReasoningEffort | null) => Promise<void>
  setBotShowThinkingAndTools: (botId: string, show: boolean) => Promise<void>
  answerApproval: (requestId: string, answer: AgentApproval) => Promise<void>
  setPendingQuote: (botId: string, quote: MessageQuote | null) => void
  setDraft: (botId: string, text: string) => void
  reset: () => void
}

const INITIAL_STATE = {
  paneOpen: false,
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
  transcripts: {} as Record<string, AgentTranscript>,
  transcriptPagination: {} as Record<string, BotTranscriptPaginationState>,
  botModels: {} as Record<string, AgentModelInfo | null>,
  botReasoningEfforts: {} as Record<string, AiReasoningEffort>,
  loadingBotId: null as string | null,
  pendingQuotes: {} as Record<string, MessageQuote | null>,
  drafts: {} as Record<string, string>,
  attachmentsByBot: {} as Record<string, BotAttachmentRecord[]>,
  attachmentsLoadedByBot: {} as Record<string, boolean>,
  knowledgeByBot: {} as Record<string, BotKnowledgeItem[]>,
  knowledgeLoadedByBot: {} as Record<string, boolean>,
  pinsByBot: {} as Record<string, BotMessagePin[]>,
  pinsLoadedByBot: {} as Record<string, boolean>,
  routinesByBot: {} as Record<string, BotRoutine[]>,
  routinesLoadedByBot: {} as Record<string, boolean>,
}

export const useBots = create<BotStoreState>()((set, get) => {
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
      return {
        transcripts: { ...current.transcripts, [botId]: nextTranscript },
        ...(nextPageState && nextPageState !== pageState
          ? { transcriptPagination: { ...current.transcriptPagination, [botId]: nextPageState } }
          : {}),
      }
    })
  })

  function adoptDetail(detail: BotDetail): void {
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
        ...(detail.attachments !== undefined
          ? {
              attachmentsByBot: { ...state.attachmentsByBot, [detail.bot.id]: detail.attachments },
              attachmentsLoadedByBot: { ...state.attachmentsLoadedByBot, [detail.bot.id]: true },
            }
          : {}),
        ...(detail.knowledge !== undefined
          ? {
              knowledgeByBot: { ...state.knowledgeByBot, [detail.bot.id]: detail.knowledge },
              knowledgeLoadedByBot: { ...state.knowledgeLoadedByBot, [detail.bot.id]: true },
            }
          : detail.rules !== undefined
            ? {
                knowledgeByBot: {
                  ...state.knowledgeByBot,
                  [detail.bot.id]: detail.rules.map((rule) => ({
                    ...rule,
                    kind: 'rule' as const,
                    name: null,
                    description: null,
                  })),
                },
                knowledgeLoadedByBot: { ...state.knowledgeLoadedByBot, [detail.bot.id]: true },
              }
            : {}),
        ...(detail.pins !== undefined
          ? {
              pinsByBot: { ...state.pinsByBot, [detail.bot.id]: detail.pins },
              pinsLoadedByBot: { ...state.pinsLoadedByBot, [detail.bot.id]: true },
            }
          : {}),
        ...(detail.routines !== undefined
          ? {
              routinesByBot: { ...state.routinesByBot, [detail.bot.id]: detail.routines },
              routinesLoadedByBot: { ...state.routinesLoadedByBot, [detail.bot.id]: true },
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
          return {
            bots: list.bots,
            groups: sortBotGroups(list.groups ?? []),
            builtinGroupCollapsed: list.builtinGroupCollapsed ?? defaultBotBuiltinGroupCollapseState(),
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
        set({ loading: false, loaded: true, error: errorMessage(cause) })
      }
    },

    togglePane: (open) => {
      const next = open ?? !get().paneOpen
      set({ paneOpen: next })
      if (next && !get().loaded) {
        void get().hydrate()
      } else if (next && get().activeBotId) {
        const activeId = get().activeBotId!
        const active = get().bots.find((bot) => bot.id === activeId)
        if (active?.unread) void api.bots.markRead(activeId).catch(() => undefined)
      }
    },

    openBot: async (botId) => {
      const prevActive = get().activeBotId
      if (prevActive && prevActive !== botId) eventBatcher.flush(prevActive)
      set({ paneOpen: true, activeBotId: botId, loadingBotId: botId, error: null })
      try {
        const detail = await api.bots.open(botId)
        adoptDetail(detail)
        return detail
      } catch (cause) {
        const message = errorMessage(cause)
        set((state) => ({
          loadingBotId: state.loadingBotId === botId ? null : state.loadingBotId,
          error: message,
        }))
        toast('error', 'Could not open bot', message)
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
          return {
            transcripts: { ...state.transcripts, [botId]: nextTranscript },
            transcriptPagination: { ...state.transcriptPagination, [botId]: nextPage },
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

    loadLatestMessages: async (botId) => {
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
        toast('error', 'Could not load latest messages', message)
        return false
      }
    },

    showList: () => {
      const prevActive = get().activeBotId
      if (prevActive) eventBatcher.flush(prevActive)
      set({ activeBotId: null, error: null })
    },

    syncBots: ({ bots, groups, builtinGroupCollapsed, models, defaultModel, defaultReasoningEffort, degraded }) => {
      set((state) => {
        const nextDegraded = degraded === undefined ? state.degraded : degraded
        const activeExists = !nextDegraded && (!state.activeBotId || bots.some((bot) => bot.id === state.activeBotId))
        const nextDefaultModel = defaultModel !== undefined ? defaultModel : state.defaultModel
        const nextDefaultEffort = defaultReasoningEffort !== undefined ? defaultReasoningEffort : state.defaultReasoningEffort
        let botModels = state.botModels
        let botModelsCloned = false
        let botReasoningEfforts = state.botReasoningEfforts
        let botEffortsCloned = false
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
        return {
          bots,
          ...(groups !== undefined ? { groups: sortBotGroups(groups) } : {}),
          ...(builtinGroupCollapsed !== undefined ? { builtinGroupCollapsed } : {}),
          ...(models !== undefined ? { models } : {}),
          ...(defaultModel !== undefined ? { defaultModel } : {}),
          ...(defaultReasoningEffort !== undefined ? { defaultReasoningEffort } : {}),
          ...(degraded !== undefined ? { degraded: nextDegraded } : {}),
          loaded: true,
          ...(botModelsCloned ? { botModels } : {}),
          ...(botEffortsCloned ? { botReasoningEfforts } : {}),
          activeBotId: activeExists ? state.activeBotId : null,
        }
      })
    },

    observeEvent: (botId, event) => {
      const state = get()
      if (state.transcripts[botId]) {
        eventBatcher.push(botId, event)
      }
      if (event.type === 'settled' && !event.aborted && state.paneOpen && state.activeBotId === botId) {
        void api.bots.markRead(botId).catch(() => undefined)
      }
    },

    createBot: async (input) => {
      const created = await api.bots.create(input)
      set((state) => ({
        bots: sortBotSummariesForList([created, ...state.bots.filter((bot) => bot.id !== created.id)]),
        transcripts: { ...state.transcripts, [created.id]: EMPTY_TRANSCRIPT },
        transcriptPagination: {
          ...state.transcriptPagination,
          [created.id]: initialBotTranscriptPaginationState(null, EMPTY_TRANSCRIPT),
        },
        botModels: { ...state.botModels, [created.id]: created.resolvedModel },
        paneOpen: true,
        activeBotId: created.id,
        error: null,
      }))
      void get().openBot(created.id)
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
      await api.bots.delete(botId)
      paginationGeneration.delete(botId)
      eventBatcher.clear(botId)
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
        const routinesByBot = { ...state.routinesByBot }
        const routinesLoadedByBot = { ...state.routinesLoadedByBot }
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
        delete routinesByBot[botId]
        delete routinesLoadedByBot[botId]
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
          routinesByBot,
          routinesLoadedByBot,
          activeBotId: state.activeBotId === botId ? null : state.activeBotId,
        }
      })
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

    loadBotAttachments: async (botId) => {
      try {
        const result = await api.bots.listAttachments(botId)
        set((state) => ({
          attachmentsByBot: { ...state.attachmentsByBot, [botId]: result.attachments },
          attachmentsLoadedByBot: { ...state.attachmentsLoadedByBot, [botId]: true },
        }))
        return result.attachments
      } catch (cause) {
        toast('error', 'Could not load attachments', errorMessage(cause))
        return get().attachmentsByBot[botId] ?? []
      }
    },

    syncBotAttachments: ({ botId, attachments }) => {
      set((state) => ({
        attachmentsByBot: { ...state.attachmentsByBot, [botId]: attachments },
        attachmentsLoadedByBot: { ...state.attachmentsLoadedByBot, [botId]: true },
      }))
    },

    deleteBotAttachment: async (botId, attachmentId) => {
      try {
        const deleted = await api.bots.deleteAttachment(botId, attachmentId)
        if (deleted) {
          set((state) => ({
            attachmentsByBot: {
              ...state.attachmentsByBot,
              [botId]: (state.attachmentsByBot[botId] ?? []).filter((item) => item.id !== attachmentId),
            },
          }))
        }
        return deleted
      } catch (cause) {
        toast('error', 'Could not delete attachment', errorMessage(cause))
        return false
      }
    },

    loadBotKnowledge: async (botId) => {
      try {
        const items = await api.bots.listKnowledge(botId)
        set((state) => ({
          knowledgeByBot: { ...state.knowledgeByBot, [botId]: items },
          knowledgeLoadedByBot: { ...state.knowledgeLoadedByBot, [botId]: true },
        }))
        return items
      } catch (cause) {
        toast('error', 'Could not load knowledge', errorMessage(cause))
        return get().knowledgeByBot[botId] ?? []
      }
    },

    syncBotKnowledge: ({ botId, items }) => {
      set((state) => ({
        knowledgeByBot: { ...state.knowledgeByBot, [botId]: items },
        knowledgeLoadedByBot: { ...state.knowledgeLoadedByBot, [botId]: true },
      }))
    },

    saveBotSkill: async (botId, input) => {
      const saved = await api.bots.saveSkill(botId, input)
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
        const deleted = await api.bots.deleteKnowledge(botId, id)
        if (deleted) {
          set((state) => ({
            knowledgeByBot: {
              ...state.knowledgeByBot,
              [botId]: (state.knowledgeByBot[botId] ?? []).filter((item) => item.id !== id),
            },
          }))
        }
        return deleted
      } catch (cause) {
        toast('error', 'Could not remove knowledge item', errorMessage(cause))
        return false
      }
    },

    loadBotPins: async (botId) => {
      try {
        const pins = await api.bots.listPinnedMessages(botId)
        set((state) => ({
          pinsByBot: { ...state.pinsByBot, [botId]: pins },
          pinsLoadedByBot: { ...state.pinsLoadedByBot, [botId]: true },
        }))
        return pins
      } catch (cause) {
        toast('error', 'Could not load pinned messages', errorMessage(cause))
        return get().pinsByBot[botId] ?? []
      }
    },

    syncBotPins: ({ botId, pins }) => {
      set((state) => ({
        pinsByBot: { ...state.pinsByBot, [botId]: pins },
        pinsLoadedByBot: { ...state.pinsLoadedByBot, [botId]: true },
      }))
    },

    setMessagePinned: async (botId, messageId, pinned) => {
      try {
        const pins = await api.bots.setMessagePinned(botId, messageId, pinned)
        set((state) => ({
          pinsByBot: { ...state.pinsByBot, [botId]: pins },
          pinsLoadedByBot: { ...state.pinsLoadedByBot, [botId]: true },
        }))
        return pins
      } catch (cause) {
        toast('error', pinned ? 'Could not pin message' : 'Could not unpin message', errorMessage(cause))
        return null
      }
    },

    loadBotRoutines: async (botId) => {
      const routines = await api.bots.listRoutines(botId)
      set((state) => ({
        routinesByBot: { ...state.routinesByBot, [botId]: routines },
        routinesLoadedByBot: { ...state.routinesLoadedByBot, [botId]: true },
      }))
      return routines
    },

    syncBotRoutines: ({ botId, routines }) =>
      set((state) => ({
        routinesByBot: { ...state.routinesByBot, [botId]: routines },
        routinesLoadedByBot: { ...state.routinesLoadedByBot, [botId]: true },
      })),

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
        set((state) => ({
          routinesByBot: {
            ...state.routinesByBot,
            [botId]: (state.routinesByBot[botId] ?? []).filter((item) => item.id !== routineId),
          },
          routinesLoadedByBot: { ...state.routinesLoadedByBot, [botId]: true },
        }))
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

    reset: () => {
      paginationGeneration.clear()
      eventBatcher.clearAll()
      set({ ...INITIAL_STATE })
    },
  }
})
