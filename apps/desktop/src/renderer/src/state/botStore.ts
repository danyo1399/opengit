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
  sortBotSummariesForList,
  type BotAttachmentRecord,
  type BotDetail,
  type BotKnowledgeItem,
  type BotMessagePin,
  type BotSummary,
  type BotsDatabaseDegradedInfo,
  type CreateBotInput,
  type MessageQuote,
  type SaveBotSkillInput,
  type UpdateBotInput,
} from '@shared/bots'
import { clampReasoningEffort, DEFAULT_AI_REASONING_EFFORT, modelReasoningLevels } from '@shared/settings'
import type { AiModelRef, AiReasoningEffort } from '@shared/types'
import { api, errorMessage } from '@renderer/api/client'
import { createStreamEventBatcher } from '@renderer/components/chat/streamEventBatcher'
import { toast } from '@renderer/state/uiStore'

export interface BotStoreState {
  paneOpen: boolean
  activeBotId: string | null
  bots: BotSummary[]
  loaded: boolean
  loading: boolean
  error: string | null
  degraded: BotsDatabaseDegradedInfo | null
  models: AgentModelInfo[]
  defaultModel: AgentModelInfo | null
  defaultReasoningEffort: AiReasoningEffort
  /** Hydrated & live-updated transcripts keyed by `botId`. */
  transcripts: Record<string, AgentTranscript>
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

  hydrate: () => Promise<void>
  togglePane: (open?: boolean) => void
  openBot: (botId: string) => Promise<BotDetail | null>
  showList: () => void
  syncBots: (payload: {
    bots: BotSummary[]
    models?: AgentModelInfo[]
    defaultModel?: AgentModelInfo | null
    defaultReasoningEffort?: AiReasoningEffort
    degraded?: BotsDatabaseDegradedInfo | null
  }) => void
  observeEvent: (botId: string, event: AgentChatEvent) => void
  createBot: (input: CreateBotInput) => Promise<BotSummary>
  updateBot: (botId: string, patch: UpdateBotInput) => Promise<BotSummary>
  setBotPinned: (botId: string, pinned: boolean) => Promise<BotSummary | null>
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
  loaded: false,
  loading: false,
  error: null as string | null,
  degraded: null as BotsDatabaseDegradedInfo | null,
  models: [] as AgentModelInfo[],
  defaultModel: null as AgentModelInfo | null,
  defaultReasoningEffort: DEFAULT_AI_REASONING_EFFORT as AiReasoningEffort,
  transcripts: {} as Record<string, AgentTranscript>,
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
}

export const useBots = create<BotStoreState>()((set, get) => {
  const eventBatcher = createStreamEventBatcher<string>((botId, events) => {
    set((current) => {
      const existing = current.transcripts[botId]
      if (!existing) return current
      const nextTranscript = applyAgentChatEvents(existing, events)
      if (nextTranscript === existing) return current
      return { transcripts: { ...current.transcripts, [botId]: nextTranscript } }
    })
  })

  function adoptDetail(detail: BotDetail): void {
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

    showList: () => set({ activeBotId: null, error: null }),

    syncBots: ({ bots, models, defaultModel, defaultReasoningEffort, degraded }) => {
      set((state) => {
        const nextDegraded = degraded === undefined ? state.degraded : degraded
        const activeExists = !nextDegraded && (!state.activeBotId || bots.some((bot) => bot.id === state.activeBotId))
        const nextDefaultModel = defaultModel !== undefined ? defaultModel : state.defaultModel
        const nextDefaultEffort = defaultReasoningEffort !== undefined ? defaultReasoningEffort : state.defaultReasoningEffort
        const botModels = { ...state.botModels }
        const botReasoningEfforts = { ...state.botReasoningEfforts }
        for (const bot of bots) {
          if (bot.id in botModels) botModels[bot.id] = bot.resolvedModel
          if (bot.id in botReasoningEfforts) {
            botReasoningEfforts[bot.id] = clampReasoningEffort(
              bot.reasoningEffort ?? nextDefaultEffort,
              modelReasoningLevels(bot.resolvedModel ?? nextDefaultModel),
            )
          }
        }
        return {
          bots,
          ...(models !== undefined ? { models } : {}),
          ...(defaultModel !== undefined ? { defaultModel } : {}),
          ...(defaultReasoningEffort !== undefined ? { defaultReasoningEffort } : {}),
          ...(degraded !== undefined ? { degraded: nextDegraded } : {}),
          loaded: true,
          botModels,
          botReasoningEfforts,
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

    deleteBot: async (botId) => {
      await api.bots.delete(botId)
      eventBatcher.clear(botId)
      set((state) => {
        const transcripts = { ...state.transcripts }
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
    },

    sendPrompt: async (botId, text, attachments) => {
      const trimmed = text.trim()
      const hasAttachments = Boolean(attachments?.length)
      if (!trimmed && !hasAttachments) return false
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

    abortBot: async (botId) => {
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
      eventBatcher.clearAll()
      set({ ...INITIAL_STATE })
    },
  }
})
