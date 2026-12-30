/**
 * Shared sizing, clamping, keyboard adjustment, and localStorage persistence
 * helpers for responsive split-pane Bots sidebars (used by both Desktop Bots
 * window and Remote Web).
 *
 * Kept free of React, Electron, and Node APIs so it can be shared cleanly
 * across Desktop, Remote Web, and unit tests.
 */

export const BOTS_SIDEBAR_DESKTOP_MIN_VIEWPORT = 768
export const BOTS_SIDEBAR_DEFAULT_WIDTH = 320
export const BOTS_SIDEBAR_MIN_WIDTH = 220
export const BOTS_SIDEBAR_MAX_WIDTH = 560
export const BOTS_SIDEBAR_MAX_VIEWPORT_RATIO = 0.55
export const BOTS_SIDEBAR_MIN_MAIN_WIDTH = 320
export const BOTS_SIDEBAR_KEYBOARD_STEP = 16
export const BOTS_SIDEBAR_KEYBOARD_STEP_LARGE = 48

export const DESKTOP_BOTS_SIDEBAR_STORAGE_KEY = 'opengit.bots-window.sidebar-width'
export const DESKTOP_BOTS_SIDEBAR_CSS_VAR = '--og-bots-sidebar-width'

export interface SidebarWidthBounds {
  min: number
  max: number
}

export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

/**
 * Compute the effective min/max pixel bounds for the sidebar at a given
 * viewport width. Always reserves at least `BOTS_SIDEBAR_MIN_MAIN_WIDTH`
 * for the detail pane while capping at `min(560px, 55vw)`.
 */
export function getSidebarWidthBounds(viewportWidth?: number | null): SidebarWidthBounds {
  const min = BOTS_SIDEBAR_MIN_WIDTH
  if (typeof viewportWidth !== 'number' || !Number.isFinite(viewportWidth) || viewportWidth <= 0) {
    return { min, max: BOTS_SIDEBAR_MAX_WIDTH }
  }
  const byViewportRatio = Math.floor(viewportWidth * BOTS_SIDEBAR_MAX_VIEWPORT_RATIO)
  const byMainReserve = Math.floor(viewportWidth - BOTS_SIDEBAR_MIN_MAIN_WIDTH)
  const max = Math.max(min, Math.min(BOTS_SIDEBAR_MAX_WIDTH, byViewportRatio, byMainReserve))
  return { min, max }
}

/**
 * Clamp a candidate sidebar width to integer pixels within the effective
 * bounds for the given viewport width. Non-finite inputs fall back to the
 * default width before clamping.
 */
export function clampSidebarWidth(width: number, viewportWidth?: number | null): number {
  const { min, max } = getSidebarWidthBounds(viewportWidth)
  if (!Number.isFinite(width)) {
    return Math.min(max, Math.max(min, BOTS_SIDEBAR_DEFAULT_WIDTH))
  }
  const rounded = Math.round(width)
  return Math.min(max, Math.max(min, rounded))
}

/**
 * Parse a persisted sidebar width string. Absent, malformed, non-finite, or
 * out-of-range values fall back safely to `BOTS_SIDEBAR_DEFAULT_WIDTH`.
 */
export function parseStoredSidebarWidth(raw: string | null | undefined): number {
  if (typeof raw !== 'string') return BOTS_SIDEBAR_DEFAULT_WIDTH
  const trimmed = raw.trim()
  if (!trimmed || !/^-?\d+(?:\.\d+)?$/.test(trimmed)) return BOTS_SIDEBAR_DEFAULT_WIDTH
  const parsed = Number(trimmed)
  if (!Number.isFinite(parsed)) return BOTS_SIDEBAR_DEFAULT_WIDTH
  const rounded = Math.round(parsed)
  if (rounded < BOTS_SIDEBAR_MIN_WIDTH || rounded > BOTS_SIDEBAR_MAX_WIDTH) {
    return BOTS_SIDEBAR_DEFAULT_WIDTH
  }
  return rounded
}

function resolveDefaultStorage(): StorageLike | null {
  try {
    const scope = globalThis as { localStorage?: StorageLike }
    if (scope.localStorage) return scope.localStorage
  } catch {
    // Ignore restricted storage access (e.g. private browsing / security policies).
  }
  return null
}

/** Read a persisted preferred sidebar width synchronously with safe fallback. */
export function readStoredSidebarWidthForKey(storageKey: string, storage?: StorageLike | null): number {
  const target = storage === undefined ? resolveDefaultStorage() : storage
  if (!target) return BOTS_SIDEBAR_DEFAULT_WIDTH
  try {
    return parseStoredSidebarWidth(target.getItem(storageKey))
  } catch {
    return BOTS_SIDEBAR_DEFAULT_WIDTH
  }
}

/** Persist a validated preferred sidebar width in localStorage, guarding errors. */
export function writeStoredSidebarWidthForKey(storageKey: string, width: number, storage?: StorageLike | null): number {
  const normalized = clampSidebarWidth(width)
  const target = storage === undefined ? resolveDefaultStorage() : storage
  if (!target) return normalized
  try {
    target.setItem(storageKey, String(normalized))
  } catch {
    // Remembering width is a convenience; ignore quota/security errors.
  }
  return normalized
}

/**
 * Compute the next sidebar width for a keyboard interaction on the vertical
 * separator (`role="separator"`). Returns `null` when the key is unhandled.
 */
export function computeKeyboardSidebarWidth(
  key: string,
  options: {
    currentWidth: number
    viewportWidth?: number | null
    shiftKey?: boolean
  },
): number | null {
  const { min, max } = getSidebarWidthBounds(options.viewportWidth)
  const step = options.shiftKey ? BOTS_SIDEBAR_KEYBOARD_STEP_LARGE : BOTS_SIDEBAR_KEYBOARD_STEP
  switch (key) {
    case 'ArrowLeft':
      return clampSidebarWidth(options.currentWidth - step, options.viewportWidth)
    case 'ArrowRight':
      return clampSidebarWidth(options.currentWidth + step, options.viewportWidth)
    case 'Home':
      return min
    case 'End':
      return max
    case 'Enter':
      return clampSidebarWidth(BOTS_SIDEBAR_DEFAULT_WIDTH, options.viewportWidth)
    default:
      return null
  }
}

/** Apply the sidebar width via CSP-safe CSSOM custom property (`style.setProperty`). */
export function applySidebarWidthPropertyForVar(
  cssVar: string,
  element: { style: { setProperty(property: string, value: string): void } } | null | undefined,
  width: number,
): void {
  if (!element) return
  element.style.setProperty(cssVar, `${Math.round(width)}px`)
}
