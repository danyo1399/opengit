/**
 * Shared types and pure helpers for the dedicated Bots desktop window:
 * window roles, cross-window navigation, bounds clamping, responsive layout
 * derivation, menu routing, activation resolution, and bot notification
 * suppression. Must stay free of Node, DOM, and Electron APIs.
 */
import { BOTS_SIDEBAR_DESKTOP_MIN_VIEWPORT } from './botsSidebarWidth'
import { NOTIFICATION_QUIET_WINDOW_MS, shouldSuppressSystemNotification } from './notifications'
import type { MenuAction } from './types'

export type WindowRole = 'primary' | 'bots'

export type BotSubView =
  | 'chat'
  | 'team'
  | 'boards'
  | 'members'
  | 'attachments'
  | 'knowledge'
  | 'routines'
  | 'workflows'
  | 'tasks'
  | 'terminal'

export interface OpenBotsWindowOptions {
  botId?: string
  subView?: BotSubView
  messageId?: string
  notificationId?: string
  boardId?: string
  cardId?: string
}

export interface BotsWindowPresenceUpdate {
  activeBotId: string | null
  subView?: BotSubView | null
  skillLibraryOpen?: boolean
  /** Refresh last-interaction timestamp for `activeBotId` when true. */
  interacted?: boolean
}

export interface BotsWindowPresenceState {
  open: boolean
  focused: boolean
  activeBotId: string | null
  subView: BotSubView | null
  skillLibraryOpen: boolean
}

export type PrimaryWindowNavigationTarget =
  | { kind: 'preferences'; section?: string; repoPath?: string; subTab?: string | null }
  | { kind: 'bots-dashboard' }
  | { kind: 'activity'; repoPath?: string | null }
  | { kind: 'jobs' }
  | { kind: 'workflows' }
  | { kind: 'cli-sessions'; agentId?: string }
  | { kind: 'launchpad' }
  | { kind: 'repo-management' }
  | { kind: 'database' }
  | { kind: 'notifications'; notificationId?: string }

export interface DisplayWorkArea {
  x: number
  y: number
  width: number
  height: number
}

export interface StoredWindowBounds {
  x?: number
  y?: number
  width: number
  height: number
  isMaximized?: boolean
}

export interface PersistedWindowState {
  bots?: StoredWindowBounds
}

export const BOTS_WINDOW_DEFAULT_WIDTH = 960
export const BOTS_WINDOW_DEFAULT_HEIGHT = 820
export const BOTS_WINDOW_MIN_WIDTH = 360
export const BOTS_WINDOW_MIN_HEIGHT = 420
export const BOTS_WIDE_BREAKPOINT = BOTS_SIDEBAR_DESKTOP_MIN_VIEWPORT

/** Validate and normalize raw persisted window bounds from `window-state.json`. */
export function sanitizeStoredBounds(raw: unknown): StoredWindowBounds | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  const width = typeof record.width === 'number' && Number.isFinite(record.width) ? Math.round(record.width) : null
  const height = typeof record.height === 'number' && Number.isFinite(record.height) ? Math.round(record.height) : null
  if (width === null || height === null || width <= 0 || height <= 0) return null
  const x = typeof record.x === 'number' && Number.isFinite(record.x) ? Math.round(record.x) : undefined
  const y = typeof record.y === 'number' && Number.isFinite(record.y) ? Math.round(record.y) : undefined
  const isMaximized = typeof record.isMaximized === 'boolean' ? record.isMaximized : undefined
  return {
    ...(x !== undefined ? { x } : {}),
    ...(y !== undefined ? { y } : {}),
    width,
    height,
    ...(isMaximized !== undefined ? { isMaximized } : {}),
  }
}

function intersectionArea(a: DisplayWorkArea, b: DisplayWorkArea): number {
  const left = Math.max(a.x, b.x)
  const right = Math.min(a.x + a.width, b.x + b.width)
  const top = Math.max(a.y, b.y)
  const bottom = Math.min(a.y + a.height, b.y + b.height)
  if (right <= left || bottom <= top) return 0
  return (right - left) * (bottom - top)
}

/**
 * Clamp restored window bounds to an active display work area. When saved
 * coordinates no longer intersect any connected display (e.g. an external
 * monitor was disconnected), falls back to the primary display work area.
 */
export function clampWindowBounds(
  saved: StoredWindowBounds | null,
  displays: readonly DisplayWorkArea[],
  primaryWorkArea: DisplayWorkArea,
  defaults: { width: number; height: number } = { width: BOTS_WINDOW_DEFAULT_WIDTH, height: BOTS_WINDOW_DEFAULT_HEIGHT },
  minSize: { minWidth: number; minHeight: number } = { minWidth: BOTS_WINDOW_MIN_WIDTH, minHeight: BOTS_WINDOW_MIN_HEIGHT },
): StoredWindowBounds {
  const safePrimary: DisplayWorkArea = {
    x: Number.isFinite(primaryWorkArea.x) ? Math.round(primaryWorkArea.x) : 0,
    y: Number.isFinite(primaryWorkArea.y) ? Math.round(primaryWorkArea.y) : 0,
    width: Math.max(1, Number.isFinite(primaryWorkArea.width) ? Math.round(primaryWorkArea.width) : defaults.width),
    height: Math.max(1, Number.isFinite(primaryWorkArea.height) ? Math.round(primaryWorkArea.height) : defaults.height),
  }

  const clampDimension = (requested: number, min: number, available: number): number => {
    const rounded = Math.round(requested)
    if (available <= min) return Math.max(1, available)
    return Math.min(available, Math.max(min, rounded))
  }

  if (!saved) {
    return {
      width: clampDimension(defaults.width, minSize.minWidth, safePrimary.width),
      height: clampDimension(defaults.height, minSize.minHeight, safePrimary.height),
    }
  }

  let targetArea = safePrimary
  let matchedDisplay = false
  if (saved.x !== undefined && saved.y !== undefined && displays.length > 0) {
    const candidate: DisplayWorkArea = {
      x: saved.x,
      y: saved.y,
      width: Math.max(1, saved.width),
      height: Math.max(1, saved.height),
    }
    let bestArea = 0
    for (const area of displays) {
      const overlap = intersectionArea(candidate, area)
      if (overlap > bestArea) {
        bestArea = overlap
        targetArea = area
        matchedDisplay = true
      }
    }
  }

  const width = clampDimension(saved.width, minSize.minWidth, targetArea.width)
  const height = clampDimension(saved.height, minSize.minHeight, targetArea.height)

  if (saved.x === undefined || saved.y === undefined || !matchedDisplay) {
    const centeredX = targetArea.x + Math.max(0, Math.floor((targetArea.width - width) / 2))
    const centeredY = targetArea.y + Math.max(0, Math.floor((targetArea.height - height) / 2))
    return {
      x: centeredX,
      y: centeredY,
      width,
      height,
      ...(saved.isMaximized ? { isMaximized: true } : {}),
    }
  }

  const maxX = Math.max(targetArea.x, targetArea.x + targetArea.width - width)
  const maxY = Math.max(targetArea.y, targetArea.y + targetArea.height - height)
  const x = Math.min(maxX, Math.max(targetArea.x, Math.round(saved.x)))
  const y = Math.min(maxY, Math.max(targetArea.y, Math.round(saved.y)))
  return {
    x,
    y,
    width,
    height,
    ...(saved.isMaximized ? { isMaximized: true } : {}),
  }
}

export type BotsWorkspaceLayoutMode = 'wide' | 'narrow'

export interface BotsWorkspaceLayout {
  mode: BotsWorkspaceLayoutMode
  showSidebar: boolean
  showDetail: boolean
  detailKind: 'skill-library' | 'bot' | 'empty'
  /** Whether a root bot / Skill Library header needs a Back-to-list control. */
  showBackToList: boolean
}

/**
 * Pure responsive layout derivation for the Bots window.
 * - At >= 768 px (`wide`), the bot list sidebar stays visible alongside the
 *   detail pane (active bot, Skill Library, or empty placeholder).
 * - Below 768 px (`narrow`), collapses to a single-column list <-> detail flow.
 */
export function deriveBotsWorkspaceLayout(input: {
  viewportWidth: number
  activeBotId: string | null
  skillLibraryOpen: boolean
}): BotsWorkspaceLayout {
  const mode: BotsWorkspaceLayoutMode = input.viewportWidth >= BOTS_WIDE_BREAKPOINT ? 'wide' : 'narrow'
  const detailKind: BotsWorkspaceLayout['detailKind'] = input.skillLibraryOpen
    ? 'skill-library'
    : input.activeBotId
      ? 'bot'
      : 'empty'
  if (mode === 'wide') {
    return {
      mode,
      showSidebar: true,
      showDetail: true,
      detailKind,
      showBackToList: false,
    }
  }
  const hasDetail = detailKind !== 'empty'
  return {
    mode,
    showSidebar: !hasDetail,
    showDetail: hasDetail,
    detailKind,
    showBackToList: hasDetail,
  }
}

export type MenuActionRoute = 'bots' | 'primary' | 'focused'

const PRIMARY_ROUTED_MENU_ACTIONS: ReadonlySet<MenuAction> = new Set<MenuAction>([
  'new-tab',
  'open-repo',
  'clone-repo',
  'init-repo',
  'preferences',
  'activity',
  'jobs',
  'bots-dashboard',
  'cli-sessions',
  'workflows',
  'launchpad',
  'repo-management',
  'database',
  'about',
  'shortcuts',
  'check-updates',
])

/** Classify how a main-process Electron menu action should be routed across windows. */
export function classifyMenuActionRoute(action: MenuAction): MenuActionRoute {
  if (action === 'bots') return 'bots'
  if (PRIMARY_ROUTED_MENU_ACTIONS.has(action)) return 'primary'
  return 'focused'
}

export type ActivationDecision = 'focus-primary' | 'focus-bots' | 'create-primary'

/**
 * Decide which window to focus or create on macOS `activate` or `second-instance`.
 * - If primary is closed while Bots remains open -> focus Bots (do not recreate primary).
 * - If neither window exists -> create primary (preserve startup behavior).
 * - If primary exists (alone or alongside Bots) -> focus the last-focused open window,
 *   defaulting to primary.
 */
export function resolveActivationTarget(input: {
  hasPrimary: boolean
  hasBots: boolean
  lastFocusedRole?: WindowRole | null
}): ActivationDecision {
  if (!input.hasPrimary && !input.hasBots) return 'create-primary'
  if (!input.hasPrimary && input.hasBots) return 'focus-bots'
  if (input.hasPrimary && !input.hasBots) return 'focus-primary'
  return input.lastFocusedRole === 'bots' ? 'focus-bots' : 'focus-primary'
}

/** True only when `botId` is actively displayed in the open, focused Bots window. */
export function isBotActivelyVisible(presence: BotsWindowPresenceState, botId: string): boolean {
  return presence.open && presence.focused && !presence.skillLibraryOpen && presence.activeBotId === botId
}

export interface BotSystemNotificationSuppressionInput {
  presence: BotsWindowPresenceState
  botId: string
  failed: boolean
  lastInteractionAt?: number
  now: number
  quietWindowMs?: number
}

/**
 * True when an OS notification for `botId` should be suppressed.
 * Never suppresses failures, and never suppresses when the Bots window is
 * closed or unfocused (even if `activeBotId === botId` in the background).
 */
export function shouldSuppressBotSystemNotification(input: BotSystemNotificationSuppressionInput): boolean {
  if (input.failed) return false
  if (!input.presence.open || !input.presence.focused) return false
  const visible = isBotActivelyVisible(input.presence, input.botId)
  return shouldSuppressSystemNotification({
    visible,
    lastInteractionAt: input.lastInteractionAt,
    now: input.now,
    failed: false,
    quietWindowMs: input.quietWindowMs ?? NOTIFICATION_QUIET_WINDOW_MS,
  })
}
