/**
 * Shared pure logic for collapsing long bot chat message bodies after a configurable
 * visual line threshold (default 30 visual lines; 0 = unlimited / collapsing disabled).
 * Zero React, DOM, Electron, or Node-only dependencies so it can be shared across
 * Desktop, Remote Web, and unit tests.
 */

export const MESSAGE_COLLAPSE_MAX_LINES = 30
export const MESSAGE_COLLAPSE_MAX_HEIGHT_CSS_VAR = '--og-msg-collapse-max-height'
export const MESSAGE_COLLAPSE_FALLBACK_LINE_HEIGHT_RATIO = 1.45
export const MESSAGE_COLLAPSE_FALLBACK_FONT_SIZE_PX = 13
/** Sub-pixel rounding cushion so an exact N-line message never false-positives as overflowing. */
export const MESSAGE_COLLAPSE_TOLERANCE_PX = 2

export interface CollapseMaxHeightStyleTarget {
  style: {
    setProperty: (property: string, value: string | null) => void
    removeProperty?: (property: string) => void
    cssText?: string
  }
  removeAttribute?: (qualifiedName: string) => void
}

/**
 * Normalize a persisted or remote `messageCollapseMaxLines` value.
 * Valid values are non-negative safe integers (`0` = unlimited / disabled; `>= 1` = visual line threshold).
 * Missing or invalid values fall back to `fallback` (default `30`).
 */
export function normalizeMessageCollapseMaxLines(
  value: unknown,
  fallback = MESSAGE_COLLAPSE_MAX_LINES,
): number {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return value
  }
  return fallback
}

/**
 * Validate raw text input from Preferences › Bots › Chat for `messageCollapseMaxLines`.
 * Accepts non-negative safe whole numbers (`0` = unlimited); rejects blanks, negatives,
 * fractions, non-numeric text, and unsafe integers.
 */
export function parseMessageCollapseMaxLinesInput(
  value: string,
): { value: number } | { error: string } {
  const trimmed = value.trim()
  if (!trimmed || !/^\d+$/.test(trimmed)) {
    return { error: 'Enter a non-negative whole number of lines (0 for unlimited).' }
  }
  const parsed = Number(trimmed)
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return {
      error: `Enter a whole number up to ${Number.MAX_SAFE_INTEGER.toLocaleString('en-US')} (0 for unlimited).`,
    }
  }
  return { value: parsed }
}

/**
 * Apply or remove `--og-msg-collapse-max-height` via CSP-safe CSSOM (`style.setProperty` /
 * `style.removeProperty`) on the document/transcript root.
 * Sets `<N>lh` when `maxLines > 0`, and removes the custom property when `maxLines <= 0`
 * (collapsing disabled).
 */
export function applyMessageCollapseMaxHeightCssVar(
  target: CollapseMaxHeightStyleTarget | null | undefined,
  maxLines: number,
): void {
  if (!target) return
  if (Number.isSafeInteger(maxLines) && maxLines > 0) {
    target.style.setProperty(MESSAGE_COLLAPSE_MAX_HEIGHT_CSS_VAR, `${maxLines}lh`)
    return
  }
  if (target.style.removeProperty) {
    target.style.removeProperty(MESSAGE_COLLAPSE_MAX_HEIGHT_CSS_VAR)
  } else {
    target.style.setProperty(MESSAGE_COLLAPSE_MAX_HEIGHT_CSS_VAR, '')
  }
  if (target.removeAttribute && target.style.cssText === '') {
    target.removeAttribute('style')
  }
}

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

/** True when the message body should be visually clamped to `maxLines` lines. */
export function shouldMessageBodyBeCollapsed(input: {
  overflows: boolean
  expanded: boolean
  streaming?: boolean
  maxLines?: number
}): boolean {
  if (input.maxLines !== undefined && (!Number.isFinite(input.maxLines) || input.maxLines <= 0)) {
    return false
  }
  return !input.streaming && input.overflows && !input.expanded
}

/** True when the `Show more` / `Show less` toggle should be rendered. */
export function shouldShowMessageCollapseToggle(input: {
  overflows: boolean
  streaming?: boolean
  maxLines?: number
}): boolean {
  if (input.maxLines !== undefined && (!Number.isFinite(input.maxLines) || input.maxLines <= 0)) {
    return false
  }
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
