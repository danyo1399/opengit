/**
 * Remote Web desktop split-pane Bots sidebar sizing, clamping, keyboard
 * adjustment, and localStorage persistence helpers.
 *
 * Delegates core calculations to `@shared/botsSidebarWidth` while preserving
 * Remote Web's storage key, CSS custom property, and exported symbol names.
 */
import {
  applySidebarWidthPropertyForVar,
  BOTS_SIDEBAR_DEFAULT_WIDTH,
  BOTS_SIDEBAR_DESKTOP_MIN_VIEWPORT,
  BOTS_SIDEBAR_KEYBOARD_STEP,
  BOTS_SIDEBAR_KEYBOARD_STEP_LARGE,
  BOTS_SIDEBAR_MAX_VIEWPORT_RATIO,
  BOTS_SIDEBAR_MAX_WIDTH,
  BOTS_SIDEBAR_MIN_MAIN_WIDTH,
  BOTS_SIDEBAR_MIN_WIDTH,
  clampSidebarWidth,
  computeKeyboardSidebarWidth,
  getSidebarWidthBounds,
  parseStoredSidebarWidth,
  readStoredSidebarWidthForKey,
  writeStoredSidebarWidthForKey,
  type SidebarWidthBounds,
  type StorageLike,
} from '@shared/botsSidebarWidth'

export type { SidebarWidthBounds, StorageLike }

export const REMOTE_SIDEBAR_STORAGE_KEY = 'opengit.remote-web.sidebar-width'
export const REMOTE_SIDEBAR_CSS_VAR = '--rw-sidebar-width'
export const REMOTE_SIDEBAR_DESKTOP_MIN_VIEWPORT = BOTS_SIDEBAR_DESKTOP_MIN_VIEWPORT
export const REMOTE_SIDEBAR_DEFAULT_WIDTH = BOTS_SIDEBAR_DEFAULT_WIDTH
export const REMOTE_SIDEBAR_MIN_WIDTH = BOTS_SIDEBAR_MIN_WIDTH
export const REMOTE_SIDEBAR_MAX_WIDTH = BOTS_SIDEBAR_MAX_WIDTH
export const REMOTE_SIDEBAR_MAX_VIEWPORT_RATIO = BOTS_SIDEBAR_MAX_VIEWPORT_RATIO
export const REMOTE_SIDEBAR_MIN_MAIN_WIDTH = BOTS_SIDEBAR_MIN_MAIN_WIDTH
export const REMOTE_SIDEBAR_KEYBOARD_STEP = BOTS_SIDEBAR_KEYBOARD_STEP
export const REMOTE_SIDEBAR_KEYBOARD_STEP_LARGE = BOTS_SIDEBAR_KEYBOARD_STEP_LARGE

export { clampSidebarWidth, computeKeyboardSidebarWidth, getSidebarWidthBounds, parseStoredSidebarWidth }

/** Read the persisted preferred sidebar width synchronously with safe fallback. */
export function readStoredSidebarWidth(storage?: StorageLike | null): number {
  return readStoredSidebarWidthForKey(REMOTE_SIDEBAR_STORAGE_KEY, storage)
}

/** Persist a validated preferred sidebar width in localStorage, guarding errors. */
export function writeStoredSidebarWidth(width: number, storage?: StorageLike | null): number {
  return writeStoredSidebarWidthForKey(REMOTE_SIDEBAR_STORAGE_KEY, width, storage)
}

/** Apply the sidebar width via CSP-safe CSSOM custom property (`style.setProperty`). */
export function applySidebarWidthProperty(
  element: { style: Pick<CSSStyleDeclaration, 'setProperty'> } | null | undefined,
  width: number,
): void {
  applySidebarWidthPropertyForVar(REMOTE_SIDEBAR_CSS_VAR, element, width)
}
