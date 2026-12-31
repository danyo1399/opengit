/**
 * Responsive open-bot header, composite activity indicator, and compact
 * reasoning label helpers for Remote Web.
 *
 * Kept free of React, DOM, Electron, and Node APIs so it can be shared cleanly
 * between the Remote Web UI and unit tests.
 */
import { AI_REASONING_EFFORT_LABELS } from '@shared/settings'
import type { AiReasoningEffort } from '@shared/types'

export const REMOTE_CHAT_MOBILE_BREAKPOINT_PX = 768
export const REMOTE_CHAT_NARROW_CONTAINER_MAX_PX = 560

export type RemoteBotSubView =
  | 'chat'
  | 'team'
  | 'boards'
  | 'members'
  | 'attachments'
  | 'knowledge'
  | 'routines'
  | 'workflows'
  | 'tasks'

export type BotHeaderActivityTone = 'amber' | 'blue' | null

export interface BotHeaderActivityState {
  tone: BotHeaderActivityTone
  activeTasksCount: number
  hasTeamActivity: boolean
  ariaLabel: string
}

/** Concise reasoning effort labels for mobile and narrow chat panes. */
export const REMOTE_COMPACT_REASONING_LABELS: Readonly<Record<AiReasoningEffort, string>> = {
  off: 'Effort: Off',
  minimal: 'Effort: Min',
  low: 'Effort: Low',
  medium: 'Effort: Med',
  high: 'Effort: High',
  xhigh: 'Effort: X-High',
  max: 'Effort: Max',
}

/**
 * Determine whether the open-bot header should collapse its inline sub-view
 * icon buttons into the `⋮` overflow sheet.
 */
export function isChatHeaderCollapsed(viewportWidth: number, chatPaneWidth: number | null): boolean {
  if (Number.isFinite(viewportWidth) && viewportWidth > 0 && viewportWidth < REMOTE_CHAT_MOBILE_BREAKPOINT_PX) {
    return true
  }
  if (
    chatPaneWidth !== null &&
    Number.isFinite(chatPaneWidth) &&
    chatPaneWidth > 0 &&
    chatPaneWidth <= REMOTE_CHAT_NARROW_CONTAINER_MAX_PX
  ) {
    return true
  }
  return false
}

/**
 * Resolve the composite activity indicator state on the `⋮` Bot menu button
 * when inline sub-view icons are collapsed and the Chat sub-view is open.
 *
 * Priority: active tasks (amber) take precedence over team activity (blue).
 */
export function resolveBotHeaderActivity({
  activeSubView,
  activeTasksCount,
  hasTeamActivity,
  headerCollapsed,
}: {
  activeSubView: RemoteBotSubView
  activeTasksCount: number
  hasTeamActivity: boolean
  headerCollapsed: boolean
}): BotHeaderActivityState {
  const safeTasks = Number.isFinite(activeTasksCount) && activeTasksCount > 0 ? Math.floor(activeTasksCount) : 0
  if (!headerCollapsed || activeSubView !== 'chat') {
    return {
      tone: null,
      activeTasksCount: safeTasks,
      hasTeamActivity,
      ariaLabel: 'Bot menu',
    }
  }

  if (safeTasks > 0) {
    const tasksPart = `${safeTasks} active ${safeTasks === 1 ? 'task' : 'tasks'}`
    return {
      tone: 'amber',
      activeTasksCount: safeTasks,
      hasTeamActivity,
      ariaLabel: hasTeamActivity
        ? `Bot menu (${tasksPart}, team activity)`
        : `Bot menu (${tasksPart})`,
    }
  }

  if (hasTeamActivity) {
    return {
      tone: 'blue',
      activeTasksCount: 0,
      hasTeamActivity: true,
      ariaLabel: 'Bot menu (team activity)',
    }
  }

  return {
    tone: null,
    activeTasksCount: 0,
    hasTeamActivity: false,
    ariaLabel: 'Bot menu',
  }
}

/** Format a reasoning effort `<option>` label for compact (mobile/narrow) vs wide chat panes. */
export function formatReasoningOptionLabel(level: AiReasoningEffort, compact: boolean): string {
  return compact ? REMOTE_COMPACT_REASONING_LABELS[level] : `Reasoning: ${AI_REASONING_EFFORT_LABELS[level]}`
}
