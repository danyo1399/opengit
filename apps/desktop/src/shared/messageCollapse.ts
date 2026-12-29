/**
 * Shared pure logic for collapsing long bot chat message bodies to 15 visual lines.
 * Zero React, DOM, Electron, or Node-only dependencies so it can be shared across
 * Desktop, Remote Web, and unit tests.
 */

export const MESSAGE_COLLAPSE_MAX_LINES = 15
export const MESSAGE_COLLAPSE_FALLBACK_LINE_HEIGHT_RATIO = 1.45
export const MESSAGE_COLLAPSE_FALLBACK_FONT_SIZE_PX = 13
/** Sub-pixel rounding cushion so an exact 15-line message never false-positives as overflowing. */
export const MESSAGE_COLLAPSE_TOLERANCE_PX = 2

export interface RectBoundsLike {
  readonly top: number
  readonly bottom: number
  readonly height: number
}

/**
 * Resolve the effective line-height in CSS pixels from computed style values.
 * Falls back to `fontSize * fallbackRatio` when `line-height` is `normal` or non-numeric.
 */
export function parseComputedLineHeightPx(
  lineHeight: string | null | undefined,
  fontSize: string | null | undefined,
  fallbackRatio = MESSAGE_COLLAPSE_FALLBACK_LINE_HEIGHT_RATIO,
): number {
  const parsedLineHeight = lineHeight ? Number.parseFloat(lineHeight) : Number.NaN
  if (Number.isFinite(parsedLineHeight) && parsedLineHeight > 0) {
    return parsedLineHeight
  }
  const parsedFontSize = fontSize ? Number.parseFloat(fontSize) : Number.NaN
  const effectiveFontSize =
    Number.isFinite(parsedFontSize) && parsedFontSize > 0
      ? parsedFontSize
      : MESSAGE_COLLAPSE_FALLBACK_FONT_SIZE_PX
  return effectiveFontSize * fallbackRatio
}

/** Compute the maximum uncollapsed height in CSS pixels for `maxLines` rendered lines. */
export function computeMessageCollapseThresholdPx(
  lineHeightPx: number,
  maxLines = MESSAGE_COLLAPSE_MAX_LINES,
): number {
  if (!Number.isFinite(lineHeightPx) || lineHeightPx <= 0) return 0
  if (!Number.isFinite(maxLines) || maxLines <= 0) return 0
  return lineHeightPx * maxLines
}

/**
 * Determine whether a rendered message body exceeds `maxLines` visual lines at the
 * current width, font, and zoom level.
 */
export function doesMessageBodyOverflow(
  contentHeightPx: number,
  lineHeightPx: number,
  maxLines = MESSAGE_COLLAPSE_MAX_LINES,
  tolerancePx = MESSAGE_COLLAPSE_TOLERANCE_PX,
): boolean {
  if (!Number.isFinite(contentHeightPx) || contentHeightPx <= 0) return false
  const threshold = computeMessageCollapseThresholdPx(lineHeightPx, maxLines)
  if (threshold <= 0) return false
  const tolerance = Number.isFinite(tolerancePx) && tolerancePx >= 0 ? tolerancePx : 0
  return contentHeightPx > threshold + tolerance
}

/**
 * Determine whether a focusable descendant inside a collapsed message body is
 * clipped below (or outside) the visible viewport bounds.
 */
export function isElementClippedByViewport(
  elementRect: RectBoundsLike,
  viewportRect: RectBoundsLike,
  tolerancePx = MESSAGE_COLLAPSE_TOLERANCE_PX,
): boolean {
  if (!Number.isFinite(viewportRect.height) || viewportRect.height <= 0) return true
  if (!Number.isFinite(elementRect.top) || !Number.isFinite(elementRect.bottom)) return true
  if (elementRect.height <= 0) return true
  if (elementRect.bottom <= viewportRect.top + 1) return true
  if (elementRect.top >= viewportRect.bottom - 1) return true
  return elementRect.bottom > viewportRect.bottom + tolerancePx
}

/** True when the message body should be visually clamped to 15 lines. */
export function shouldMessageBodyBeCollapsed(input: {
  overflows: boolean
  expanded: boolean
  streaming?: boolean
}): boolean {
  return !input.streaming && input.overflows && !input.expanded
}

/** True when the `Show more` / `Show less` toggle should be rendered. */
export function shouldShowMessageCollapseToggle(input: {
  overflows: boolean
  streaming?: boolean
}): boolean {
  return !input.streaming && input.overflows
}

/**
 * Build a stable ephemeral reset key for a mounted message body.
 * Changes on bot switch, message identity replacement, New conversation, or Remote Web reconnect,
 * while staying identical across in-place background refreshes of the same mounted message.
 */
export function buildMessageCollapseResetKey(
  botId: string,
  messageId: string | undefined,
  sessionEpoch?: string | number | null,
): string {
  return `${botId}:${messageId ?? ''}:${sessionEpoch ?? ''}`
}

export interface MessageCollapseState {
  readonly resetKey: string
  readonly expanded: boolean
  readonly lastAutoExpand: boolean
  readonly lastAutoExpandSeq: number | undefined
}

export function createInitialMessageCollapseState(
  resetKey: string,
  autoExpand: boolean,
  autoExpandSeq?: number,
): MessageCollapseState {
  return {
    resetKey,
    expanded: Boolean(autoExpand),
    lastAutoExpand: Boolean(autoExpand),
    lastAutoExpandSeq: autoExpandSeq,
  }
}

/**
 * Pure StrictMode-safe state transition helper for `CollapsibleMessageBody`.
 * Resets expansion when `resetKey` changes (bot switch, message replacement,
 * New conversation, Remote Web reconnect), auto-expands on jump/highlight
 * transitions (retaining expansion after highlight clears), and preserves user
 * expansion across in-place background refreshes.
 */
export function reconcileMessageCollapseState(
  prev: MessageCollapseState,
  next: {
    resetKey: string
    autoExpand: boolean
    autoExpandSeq?: number
  },
): MessageCollapseState {
  if (prev.resetKey !== next.resetKey) {
    return createInitialMessageCollapseState(next.resetKey, next.autoExpand, next.autoExpandSeq)
  }
  const autoExpand = Boolean(next.autoExpand)
  if (autoExpand === prev.lastAutoExpand && next.autoExpandSeq === prev.lastAutoExpandSeq) {
    return prev
  }
  const shouldAutoExpandNow =
    autoExpand &&
    (!prev.lastAutoExpand ||
      (next.autoExpandSeq !== undefined && next.autoExpandSeq !== prev.lastAutoExpandSeq))
  return {
    ...prev,
    expanded: shouldAutoExpandNow ? true : prev.expanded,
    lastAutoExpand: autoExpand,
    lastAutoExpandSeq: next.autoExpandSeq,
  }
}

export function toggleMessageCollapseState(prev: MessageCollapseState): MessageCollapseState {
  return {
    ...prev,
    expanded: !prev.expanded,
  }
}
