import type { CenterView } from '@renderer/state/repoStore'

export const DEFAULT_PANEL_WIDTHS = {
  left: 260,
  right: 320,
  explorer: 280,
  chat: 380,
  bots: 380,
} as const

export type PanelSide = keyof typeof DEFAULT_PANEL_WIDTHS
export type RightPanelSide = Exclude<PanelSide, 'left'>

export const PANEL_WIDTH_BOUNDS: Record<PanelSide, { min: number; max: number }> = {
  left: { min: 180, max: 640 },
  right: { min: 180, max: 640 },
  explorer: { min: 200, max: 640 },
  chat: { min: 260, max: 1050 },
  bots: { min: 260, max: 1050 },
}

export const MIN_CENTER_WIDTH = 160
export const LEFT_RAIL_WIDTH = 40

export function clampPanelWidth(side: PanelSide, width: number, max: number = PANEL_WIDTH_BOUNDS[side].max): number {
  const { min } = PANEL_WIDTH_BOUNDS[side]
  return Math.min(Math.max(min, max), Math.max(min, width))
}

export interface RepoVisibilityInput {
  /** Persisted user preference: whether the commit graph pane should hide when a right panel is open. */
  graphHidden: boolean
  /** Current center view kind, or null when showing the commit graph. */
  centerViewKind: CenterView['kind'] | null
  /** Whether the Commit details / WIP right panel is open. */
  panelOpen: boolean
  /** Whether the File Explorer right panel is open. */
  explorerOpen: boolean
  /** Whether the Agent Chat right panel is open. */
  chatOpen: boolean
  /** Whether the Bots right panel is open. */
  botsOpen: boolean
  /** Whether at least one terminal tab belongs to the current worktree. */
  hasWorktreeTerminals: boolean
  /** Whether the terminal panel is open. */
  terminalOpen: boolean
  /** Whether the terminal panel is maximized. */
  terminalMaximized: boolean
}

export interface RepoVisibility {
  isGraphCenter: boolean
  /** True when at least one of Bots, Chat, Files, or Commit details is open (LeftPanel alone does not count). */
  hasAnyRightPanel: boolean
  /** True when a worktree terminal is mounted and visible in the center container. */
  terminalActive: boolean
  /** True when the active terminal fills the center container in maximized mode. */
  terminalIsMaximized: boolean
  /** True when the graph preference is hidden, center is the graph, and at least one right panel is open. */
  graphSuppressed: boolean
  /** True when the graph is suppressed and no active terminal requires the center container. */
  centerHidden: boolean
  /** True when the commit graph is actually visible (graph center, not suppressed, terminal not maximized). */
  graphExposed: boolean
}

export function deriveRepoVisibility(input: RepoVisibilityInput): RepoVisibility {
  const isGraphCenter = input.centerViewKind === null || input.centerViewKind === 'graph'
  const hasAnyRightPanel = input.panelOpen || input.explorerOpen || input.chatOpen || input.botsOpen
  const terminalActive = input.hasWorktreeTerminals && input.terminalOpen
  const terminalIsMaximized = terminalActive && input.terminalMaximized
  const graphSuppressed = input.graphHidden && isGraphCenter && hasAnyRightPanel
  const centerHidden = graphSuppressed && !terminalActive
  const graphExposed = isGraphCenter && !graphSuppressed && !terminalIsMaximized

  return {
    isGraphCenter,
    hasAnyRightPanel,
    terminalActive,
    terminalIsMaximized,
    graphSuppressed,
    centerHidden,
    graphExposed,
  }
}

export interface RightPaneOpenState {
  centerHidden: boolean
  panelOpen: boolean
  explorerOpen: boolean
  chatOpen: boolean
  botsOpen: boolean
}

/**
 * When the center container is hidden, select the single right-side panel that expands to fill freed width.
 * Priority: Bots -> Chat -> Files -> Commit details.
 */
export function pickFillPane(input: RightPaneOpenState): RightPanelSide | null {
  if (!input.centerHidden) return null
  if (input.botsOpen) return 'bots'
  if (input.chatOpen) return 'chat'
  if (input.explorerOpen) return 'explorer'
  if (input.panelOpen) return 'right'
  return null
}

/**
 * When the center container is hidden, identify the leftmost open right-side panel (DOM order:
 * Commit details -> Files -> Chat -> Bots) so its duplicate left border seam against LeftPanel/LeftRail
 * can be suppressed.
 */
export function pickFirstRightPane(input: RightPaneOpenState): RightPanelSide | null {
  if (!input.centerHidden) return null
  if (input.panelOpen) return 'right'
  if (input.explorerOpen) return 'explorer'
  if (input.chatOpen) return 'chat'
  if (input.botsOpen) return 'bots'
  return null
}

export interface PaneResizerConfig {
  /** Whether the resizer sits before (left edge) or after (right edge) the pane. */
  placement: 'before' | 'after'
  /** Drag direction passed to `<Resizer side={...} />`: 'left' widens on rightward drag, 'right' on leftward drag. */
  side: 'left' | 'right'
  /** Panel whose saved width this resizer updates. */
  target: RightPanelSide
}

/**
 * Determine resizer placement and drag direction for an open right-side pane.
 *
 * When the center is visible, every right pane has a left-edge resizer (`side: 'right'`).
 * When the center is hidden, the fill pane is always the rightmost open pane and omits its resizer
 * so its saved width is never mutated; every non-fill right pane moves its resizer to its right edge
 * (`side: 'left'`) so dragging right widens it at the expense of the flex-filling pane.
 */
export function getRightPaneResizer(
  pane: RightPanelSide,
  options: { centerHidden: boolean; fillPane: RightPanelSide | null },
): PaneResizerConfig | null {
  if (!options.centerHidden) {
    return { placement: 'before', side: 'right', target: pane }
  }
  if (pane === options.fillPane) {
    return null
  }
  return { placement: 'after', side: 'left', target: pane }
}

export interface ResizePanelWidthsInput {
  side: PanelSide
  delta: number
  current: Record<PanelSide, number>
  containerWidth?: number
  leftCollapsed: boolean
  panelOpen: boolean
  explorerOpen: boolean
  chatOpen: boolean
  botsOpen: boolean
  centerHidden: boolean
  fillPane: RightPanelSide | null
}

/**
 * Compute updated saved panel widths after a resizer drag delta, clamping to panel min/max bounds
 * and reserving either `MIN_CENTER_WIDTH` (when the center is visible) or the fill pane's minimum
 * width (when the center is hidden). Never mutates the fill pane's saved width while filling.
 */
export function computeResizedPanelWidths(input: ResizePanelWidthsInput): Record<PanelSide, number> {
  const {
    side,
    delta,
    current,
    containerWidth,
    leftCollapsed,
    panelOpen,
    explorerOpen,
    chatOpen,
    botsOpen,
    centerHidden,
    fillPane,
  } = input

  if (centerHidden && fillPane === side) {
    return current
  }

  let max = PANEL_WIDTH_BOUNDS[side].max
  if (containerWidth !== undefined && Number.isFinite(containerWidth) && containerWidth > 0) {
    const reservedLeft = side === 'left' ? 0 : leftCollapsed ? LEFT_RAIL_WIDTH : current.left
    const reserveRightPane = (pane: RightPanelSide, open: boolean): number => {
      if (side === pane || !open) return 0
      if (centerHidden && fillPane === pane) return PANEL_WIDTH_BOUNDS[pane].min
      return current[pane]
    }
    const reservedRight = reserveRightPane('right', panelOpen)
    const reservedExplorer = reserveRightPane('explorer', explorerOpen)
    const reservedChat = reserveRightPane('chat', chatOpen)
    const reservedBots = reserveRightPane('bots', botsOpen)
    const reservedCenter = centerHidden ? 0 : MIN_CENTER_WIDTH
    const available = containerWidth - reservedLeft - reservedRight - reservedExplorer - reservedChat - reservedBots - reservedCenter
    max = Math.min(PANEL_WIDTH_BOUNDS[side].max, available)
  }

  const nextWidth = clampPanelWidth(side, current[side] + delta, max)
  if (nextWidth === current[side]) return current
  return { ...current, [side]: nextWidth }
}
