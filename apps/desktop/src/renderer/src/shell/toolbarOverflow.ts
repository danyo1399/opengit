export const TOOLBAR_OVERFLOW_TOLERANCE_PX = 0.5

export interface ToolbarOverflowMetrics {
  availableWidth: number
  actionsWidth: number
  progressWidth?: number
  tolerancePx?: number
}

/**
 * Decide whether the right-hand toolbar action group must collapse into a single
 * overflow menu button given the available width of `.og-toolbar__end`.
 */
export function shouldCollapseToolbarActions({
  availableWidth,
  actionsWidth,
  progressWidth = 0,
  tolerancePx = TOOLBAR_OVERFLOW_TOLERANCE_PX,
}: ToolbarOverflowMetrics): boolean {
  if (!Number.isFinite(availableWidth) || !Number.isFinite(actionsWidth) || availableWidth <= 0 || actionsWidth <= 0) {
    return false
  }
  const reservedProgress = Number.isFinite(progressWidth) && progressWidth > 0 ? progressWidth : 0
  return actionsWidth + reservedProgress > availableWidth + tolerancePx
}
