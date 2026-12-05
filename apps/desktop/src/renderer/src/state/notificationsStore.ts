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
  type AppNotification,
} from '@shared/notifications'
import { api } from '@renderer/api/client'
import { focusAgentTerminal } from '@renderer/state/actions/terminal'
import { useApp } from '@renderer/state/appStore'
import type { RepoState } from '@renderer/state/repoStore'
import { toast } from '@renderer/state/uiStore'
import { baseName } from '@renderer/util/format'
import { samePath } from '@renderer/util/paths'

export interface NotificationsState {
  items: AppNotification[]
  /** When false (default), read notifications are hidden in the popover. */
  showAll: boolean
  setShowAll: (showAll: boolean) => void
  toggleShowAll: () => void
  add: (input: Omit<AppNotification, 'id' | 'createdAt' | 'read'>) => AppNotification
  markRead: (id: string) => void
  markAllRead: () => void
  clear: () => void
}

export const useNotifications = create<NotificationsState>()((set) => ({
  items: [],
  showAll: false,

  setShowAll: (showAll) => set({ showAll }),

  toggleShowAll: () => set((state) => ({ showAll: !state.showAll })),

  add: (input) => {
    const notification: AppNotification = {
      ...input,
      id: crypto.randomUUID(),
      createdAt: Date.now(),
      read: false,
    }
    set((state) => ({ items: prependNotification(state.items, notification) }))
    if (useApp.getState().settings.systemNotifications) {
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
  const completion = chatTracker.observe(`${cwd}\0${sessionId}`, event)
  if (!completion) return
  useNotifications.getState().add({
    kind: 'agent-chat-complete',
    title: completion.title,
    body: completion.body,
    context: repoContextLabel(cwd),
    source: { kind: 'agent-chat', repoPath: cwd, sessionId },
  })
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
