/**
 * Shared range constants, clamping, stepping, CSSOM application, and
 * localStorage persistence helpers for the Remote Web global display zoom.
 *
 * Kept free of React, Electron, and Node APIs so it can be shared cleanly
 * between the Remote Web UI, startup initialization, and unit tests.
 */

export const REMOTE_ZOOM_STORAGE_KEY = 'opengit.remote-web.zoom'
export const REMOTE_ZOOM_CSS_VAR = '--rw-zoom'
export const REMOTE_ZOOM_MIN_PERCENT = 80
export const REMOTE_ZOOM_MAX_PERCENT = 150
export const REMOTE_ZOOM_STEP_PERCENT = 10
export const REMOTE_ZOOM_DEFAULT_PERCENT = 100

export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

export interface ZoomTargetElement {
  style: Pick<CSSStyleDeclaration, 'setProperty'>
  dataset?: DOMStringMap
}

/**
 * Normalize a candidate zoom percentage to the nearest valid step within
 * `[REMOTE_ZOOM_MIN_PERCENT, REMOTE_ZOOM_MAX_PERCENT]`. Non-finite inputs fall
 * back safely to `REMOTE_ZOOM_DEFAULT_PERCENT`.
 */
export function clampZoomPercent(percent: number): number {
  if (typeof percent !== 'number' || !Number.isFinite(percent)) {
    return REMOTE_ZOOM_DEFAULT_PERCENT
  }
  const stepped = Math.round(percent / REMOTE_ZOOM_STEP_PERCENT) * REMOTE_ZOOM_STEP_PERCENT
  return Math.min(REMOTE_ZOOM_MAX_PERCENT, Math.max(REMOTE_ZOOM_MIN_PERCENT, stepped))
}

/** Step the current zoom percentage up (+1) or down (-1) within valid bounds. */
export function stepZoomPercent(current: number, direction: -1 | 1): number {
  const base = clampZoomPercent(current)
  return clampZoomPercent(base + direction * REMOTE_ZOOM_STEP_PERCENT)
}

export function canZoomOut(percent: number): boolean {
  return clampZoomPercent(percent) > REMOTE_ZOOM_MIN_PERCENT
}

export function canZoomIn(percent: number): boolean {
  return clampZoomPercent(percent) < REMOTE_ZOOM_MAX_PERCENT
}

export function isDefaultZoom(percent: number): boolean {
  return clampZoomPercent(percent) === REMOTE_ZOOM_DEFAULT_PERCENT
}

/** Convert a zoom percentage (e.g. `120`) into a clean CSS zoom factor (`1.2`). */
export function zoomPercentToFactor(percent: number): number {
  const clamped = clampZoomPercent(percent)
  return Number((clamped / 100).toFixed(2))
}

export function formatZoomPercent(percent: number): string {
  return `${clampZoomPercent(percent)}%`
}

/**
 * Parse a persisted zoom percentage string. Absent, malformed, non-finite, or
 * out-of-range values fall back safely to `REMOTE_ZOOM_DEFAULT_PERCENT`.
 * Valid in-range numbers are snapped to the nearest `REMOTE_ZOOM_STEP_PERCENT`.
 */
export function parseStoredZoomPercent(raw: string | null | undefined): number {
  if (typeof raw !== 'string') return REMOTE_ZOOM_DEFAULT_PERCENT
  const trimmed = raw.trim()
  if (!trimmed || !/^-?\d+(?:\.\d+)?$/.test(trimmed)) return REMOTE_ZOOM_DEFAULT_PERCENT
  const parsed = Number(trimmed)
  if (!Number.isFinite(parsed)) return REMOTE_ZOOM_DEFAULT_PERCENT
  if (parsed < REMOTE_ZOOM_MIN_PERCENT || parsed > REMOTE_ZOOM_MAX_PERCENT) {
    return REMOTE_ZOOM_DEFAULT_PERCENT
  }
  return clampZoomPercent(parsed)
}

function resolveDefaultStorage(): StorageLike | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) return window.localStorage
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
      return globalThis.localStorage
    }
  } catch {
    // Ignore restricted storage access (e.g. private browsing / security policies).
  }
  return null
}

/** Read the persisted display zoom percentage synchronously with safe fallback. */
export function readStoredZoomPercent(storage?: StorageLike | null): number {
  const target = storage === undefined ? resolveDefaultStorage() : storage
  if (!target) return REMOTE_ZOOM_DEFAULT_PERCENT
  try {
    return parseStoredZoomPercent(target.getItem(REMOTE_ZOOM_STORAGE_KEY))
  } catch {
    return REMOTE_ZOOM_DEFAULT_PERCENT
  }
}

/** Persist a validated display zoom percentage in localStorage, guarding errors. */
export function writeStoredZoomPercent(percent: number, storage?: StorageLike | null): number {
  const normalized = clampZoomPercent(percent)
  const target = storage === undefined ? resolveDefaultStorage() : storage
  if (!target) return normalized
  try {
    target.setItem(REMOTE_ZOOM_STORAGE_KEY, String(normalized))
  } catch {
    // Remembering display zoom is a convenience; ignore quota/security errors.
  }
  return normalized
}

/**
 * Apply display zoom via CSP-safe CSSOM custom property (`style.setProperty`)
 * on `document.documentElement` (or a supplied target element).
 */
export function applyDocumentZoom(percent: number, target?: ZoomTargetElement | null): number {
  const normalized = clampZoomPercent(percent)
  const el = target === undefined ? (typeof document !== 'undefined' ? document.documentElement : null) : target
  if (el) {
    el.style.setProperty(REMOTE_ZOOM_CSS_VAR, String(zoomPercentToFactor(normalized)))
    if (el.dataset) {
      el.dataset.zoom = String(normalized)
    }
  }
  return normalized
}
