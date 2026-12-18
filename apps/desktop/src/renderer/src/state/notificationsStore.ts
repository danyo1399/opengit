/**
 * In-app notifications for AI agent and AI chat completions, plus navigation
 * back to the notification's source without automatically marking it read.
 */
import { create } from 'zustand'
import type { StoreApi } from 'zustand'
import type { AgentChatEvent } from '@shared/agentChat'
import {
  ChatCompletionTracker,
  formatSystemNotificationBody,
  markAllNotificationsRead,
  markNotificationRead,
  prependNotification,
  shouldSuppressSystemNotification,
  type AppNotification,
  type NotificationSource,
} from '@shared/notifications'
import { api } from '@renderer/api/client'
import { focusAgentTerminal } from '@renderer/state/actions/terminal'
import { useApp } from '@renderer/state/appStore'
import { activeWorktreeTerminal, type RepoState } from '@renderer/state/repoStore'
import { toast } from '@renderer/state/uiStore'
import { baseName } from '@renderer/util/format'
import { pathKey, samePath } from '@renderer/util/paths'

export interface AddNotificationOptions {
  /** True when the notification represents a failure (OS notification is never suppressed). */
  failed?: boolean
}

export interface NotificationsState {
  items: AppNotification[]
  /** When false (default), read notifications are hidden in the popover. */
  showAll: boolean
  setShowAll: (showAll: boolean) => void
  toggleShowAll: () => void
  add: (input: Omit<AppNotification, 'id' | 'createdAt' | 'read'>, options?: AddNotificationOptions) => AppNotification
  markRead: (id: string) => void
  markAllRead: () => void
  clear: () => void
}

const lastInteractionAt = new Map<string, number>()

const chatInteractionKey = (repoPath: string, sessionId: string): string => `chat:${pathKey(repoPath)}\0${sessionId}`
const terminalInteractionKey = (terminalId: string): string => `terminal:${terminalId}`

/** Record that the user just interacted with an agent chat session. */
export function recordChatInteraction(repoPath: string, sessionId: string, now: number = Date.now()): void {
  lastInteractionAt.set(chatInteractionKey(repoPath, sessionId), now)
}

/** Record that the user just interacted with (viewed) a terminal tab. */
export function recordTerminalInteraction(terminalId: string, now: number = Date.now()): void {
  lastInteractionAt.set(terminalInteractionKey(terminalId), now)
}

/** Drop stored interaction state for a closed terminal. */
export function clearTerminalInteraction(terminalId: string): void {
  lastInteractionAt.delete(terminalInteractionKey(terminalId))
}

function lastInteractionForSource(source: NotificationSource): number | undefined {
  if (source.kind === 'agent-terminal') return lastInteractionAt.get(terminalInteractionKey(source.terminalId))
  if (!source.sessionId) return undefined
  return lastInteractionAt.get(chatInteractionKey(source.repoPath, source.sessionId))
}

export const useNotifications = create<NotificationsState>()((set) => ({
  items: [],
  showAll: false,

  setShowAll: (showAll) => set({ showAll }),

  toggleShowAll: () => set((state) => ({ showAll: !state.showAll })),

  add: (input, options) => {
    const now = Date.now()
    const notification: AppNotification = {
      ...input,
      id: crypto.randomUUID(),
      createdAt: now,
      read: false,
    }
    set((state) => ({ items: prependNotification(state.items, notification) }))
    const suppressSystem = shouldSuppressSystemNotification({
      lastInteractionAt: lastInteractionForSource(notification.source),
      now,
      visible: isNotificationSourceVisible(notification.source),
      failed: options?.failed ?? false,
    })
    if (useApp.getState().settings.systemNotifications && !suppressSystem) {
      void api.app
        .showNotification({
          id: notification.id,
          title: notification.title,
          body: formatSystemNotificationBody(notification),
        })
        .catch(() => undefined)
    }
    return notification
  },

  markRead: (id) => set((state) => ({ items: markNotificationRead(state.items, id) })),

  markAllRead: () => set((state) => ({ items: markAllNotificationsRead(state.items) })),

  clear: () => set({ items: [] }),
}))

function findRepoStore(repoPath: string): StoreApi<RepoState> | undefined {
  for (const [storePath, store] of Object.entries(useApp.getState().repoStores)) {
    if (samePath(storePath, repoPath)) return store
  }
  return undefined
}

function activeRepoState(): { repoPath: string; store: StoreApi<RepoState>; state: RepoState } | null {
  const app = useApp.getState()
  const activeTab = app.tabs.find((tab) => tab.id === app.activeTabId)
  if (!activeTab || activeTab.kind !== 'repo') return null
  const store = findRepoStore(activeTab.repoPath)
  if (!store) return null
  return { repoPath: activeTab.repoPath, store, state: store.getState() }
}

/** Whether `source` is currently visible in the active repository tab's open chat or terminal panel. */
export function isNotificationSourceVisible(source: NotificationSource): boolean {
  const active = activeRepoState()
  if (!active) return false
  const { repoPath, state } = active
  if (!state.loaded || state.loadError) return false
  if (source.kind === 'agent-chat') {
    if (!samePath(repoPath, source.repoPath) || !state.chatOpen) return false
    return source.sessionId ? state.activeChatSessionId === source.sessionId : true
  }
  return state.terminalOpen && activeWorktreeTerminal(state) === source.terminalId
}

/**
 * Watch active tab, chat panel, and terminal panel state so viewing or leaving
 * a chat session or terminal refreshes its last-interaction timestamp.
 */
export function startNotificationEngagementTracking(): () => void {
  let subscribedStore: StoreApi<RepoState> | null = null
  let unsubscribeStore: (() => void) | null = null
  let visibleChatKey: string | null = null
  let visibleTerminalKey: string | null = null

  const sync = () => {
    const now = Date.now()
    const active = activeRepoState()
    const ready = active && active.state.loaded && !active.state.loadError ? active : null
    const nextChatKey =
      ready && ready.state.chatOpen && ready.state.activeChatSessionId
        ? chatInteractionKey(ready.repoPath, ready.state.activeChatSessionId)
        : null
    const nextTerminalId = ready && ready.state.terminalOpen ? activeWorktreeTerminal(ready.state) : null
    const nextTerminalKey = nextTerminalId ? terminalInteractionKey(nextTerminalId) : null

    if (nextChatKey !== visibleChatKey) {
      if (visibleChatKey) lastInteractionAt.set(visibleChatKey, now)
      if (nextChatKey) lastInteractionAt.set(nextChatKey, now)
      visibleChatKey = nextChatKey
    }
    if (nextTerminalKey !== visibleTerminalKey) {
      if (visibleTerminalKey) lastInteractionAt.set(visibleTerminalKey, now)
      if (nextTerminalKey) lastInteractionAt.set(nextTerminalKey, now)
      visibleTerminalKey = nextTerminalKey
    }

    const nextStore = active?.store ?? null
    if (nextStore !== subscribedStore) {
      unsubscribeStore?.()
      subscribedStore = nextStore
      unsubscribeStore = subscribedStore ? subscribedStore.subscribe(sync) : null
    }
  }

  sync()
  const unsubscribeApp = useApp.subscribe(sync)
  return () => {
    unsubscribeApp()
    unsubscribeStore?.()
  }
}

/** Human-friendly repository (and optional worktree) context label for a notification. */
export function repoContextLabel(repoPath: string, cwd?: string): string {
  const store = findRepoStore(repoPath)
  const info = store?.getState().info
  const base = info
    ? info.isLinkedWorktree
      ? `${info.name} · ${baseName(repoPath)}`
      : info.name || baseName(repoPath)
    : baseName(repoPath)
  if (cwd && !samePath(cwd, repoPath)) {
    return `${base} · ${baseName(cwd)}`
  }
  return base
}

const chatTracker = new ChatCompletionTracker()

/** Feed a global `chat:event` into the completion tracker and notify when settled. */
export function notifyAgentChatEvent(cwd: string, sessionId: string, event: AgentChatEvent): void {
  if (event.type === 'user' || event.type === 'queued' || event.type === 'queued_steering') {
    recordChatInteraction(cwd, sessionId)
  }
  const completion = chatTracker.observe(`${cwd}\0${sessionId}`, event)
  if (!completion) return
  useNotifications.getState().add(
    {
      kind: 'agent-chat-complete',
      title: completion.title,
      body: completion.body,
      context: repoContextLabel(cwd),
      source: { kind: 'agent-chat', repoPath: cwd, sessionId },
    },
    { failed: completion.failed },
  )
}

/**
 * Open the repository tab and panel/terminal that originated `notification`.
 * Intentionally does NOT mark the notification as read.
 */
export async function navigateToNotification(notification: AppNotification): Promise<void> {
  const app = useApp.getState()
  if (notification.source.kind === 'agent-terminal') {
    const shown = await focusAgentTerminal(notification.source.terminalId, {
      preferredCwd: notification.source.cwd,
    })
    if (!shown) {
      const fallbackPath = notification.source.cwd ?? notification.source.repoPath
      const existing = app.tabs.find((tab) => tab.kind === 'repo' && samePath(tab.repoPath, fallbackPath))
      if (existing && existing.kind === 'repo') app.activateTab(existing.id)
      else await app.openRepo(fallbackPath)
      toast('info', 'Agent terminal was closed')
    }
    return
  }

  let targetRepoPath = notification.source.repoPath
  const existing = app.tabs.find((tab) => tab.kind === 'repo' && samePath(tab.repoPath, targetRepoPath))
  if (existing && existing.kind === 'repo') {
    targetRepoPath = existing.repoPath
    app.activateTab(existing.id)
  } else {
    const opened = await app.openRepo(targetRepoPath)
    if (!opened) return
    if (opened.kind === 'repo') targetRepoPath = opened.repoPath
  }

  const store = findRepoStore(targetRepoPath)
  if (!store) return

  if (notification.source.sessionId) store.getState().openChatSession(notification.source.sessionId)
  else store.getState().toggleChat(true)
}

/** Navigate to a notification by its id (e.g. when clicked from an OS notification). */
export async function navigateToNotificationById(id: string): Promise<void> {
  const notification = useNotifications.getState().items.find((item) => item.id === id)
  if (!notification) return
  await navigateToNotification(notification)
}
