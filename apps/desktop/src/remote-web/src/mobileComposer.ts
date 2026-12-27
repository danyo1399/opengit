/**
 * Pure helpers for Remote Web composer platform detection, IME-safe Enter
 * behavior (newline on mobile/touch platforms, submit on desktop), and
 * software-keyboard viewport detection / safe-area inset suppression.
 *
 * Kept free of React, Electron, and Node APIs so they can be shared cleanly
 * between the Remote Web UI and unit tests.
 */

export const IME_PROCESS_KEY_CODE = 229
export const REMOTE_KEYBOARD_OPEN_ATTR = 'data-keyboard-open'
export const REMOTE_VIEWPORT_HEIGHT_CSS_VAR = '--rw-viewport-height'
export const REMOTE_KEYBOARD_MIN_SHRINK_PX = 100
export const REMOTE_KEYBOARD_SCALE_TOLERANCE = 0.02

export type ComposerKeyDownAction = 'submit' | 'newline' | 'ignore'
export type ComposerEnterKeyHint = 'enter' | 'send'

export interface MobileComposerPlatformInput {
  userAgent?: string
  platform?: string
  maxTouchPoints?: number
  /**
   * True when running in an iOS/iPadOS Home Screen standalone PWA
   * (`navigator.standalone === true`).
   */
  standalone?: boolean
  /**
   * True when CSS `display-mode` is `standalone`, `minimal-ui`, or `fullscreen`.
   * Combined with `coarsePointer` so desktop installed PWAs keep desktop Enter-to-send.
   */
  displayModeStandalone?: boolean
  /** Optional `navigator.userAgentData?.mobile` hint (Chromium/Android). */
  userAgentDataMobile?: boolean
  /** Optional `navigator.userAgentData?.platform` hint (e.g. `'Android'`, `'iOS'`, `'macOS'`). */
  userAgentDataPlatform?: string
  /** Optional `matchMedia('(pointer: coarse)')` hint. */
  coarsePointer?: boolean
}

/** Read the current browser's platform signals safely (SSR/test tolerant). */
export function readMobileComposerPlatformEnv(): MobileComposerPlatformInput {
  if (typeof navigator === 'undefined') {
    return {}
  }
  const nav = navigator as Navigator & {
    standalone?: boolean
    userAgentData?: { mobile?: boolean; platform?: string }
  }
  const matchMedia = typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia.bind(window) : null
  const displayModeStandalone = matchMedia
    ? matchMedia('(display-mode: standalone)').matches ||
      matchMedia('(display-mode: minimal-ui)').matches ||
      matchMedia('(display-mode: fullscreen)').matches
    : false
  const coarsePointer = matchMedia ? matchMedia('(pointer: coarse)').matches : false

  return {
    userAgent: nav.userAgent ?? '',
    platform: nav.platform ?? '',
    maxTouchPoints: typeof nav.maxTouchPoints === 'number' ? nav.maxTouchPoints : 0,
    standalone: nav.standalone === true,
    displayModeStandalone,
    userAgentDataMobile: typeof nav.userAgentData?.mobile === 'boolean' ? nav.userAgentData.mobile : undefined,
    userAgentDataPlatform: typeof nav.userAgentData?.platform === 'string' ? nav.userAgentData.platform : undefined,
    coarsePointer,
  }
}

/**
 * Return `true` on mobile/touch platforms (iOS/iPadOS including iPadOS desktop-mode
 * `MacIntel` + multi-touch, Android, and mobile standalone PWAs) where the software
 * keyboard Return key should insert a newline instead of submitting.
 *
 * Returns `false` on Electron and desktop macOS/Windows/Linux browsers (including
 * narrow responsive desktop windows and desktop installed PWAs).
 */
export function isMobileComposerPlatform(
  env: MobileComposerPlatformInput = readMobileComposerPlatformEnv(),
): boolean {
  const ua = env.userAgent ?? ''
  const platform = env.platform ?? ''
  const maxTouchPoints = typeof env.maxTouchPoints === 'number' && Number.isFinite(env.maxTouchPoints) ? env.maxTouchPoints : 0
  const uaDataPlatform = (env.userAgentDataPlatform ?? '').trim().toLowerCase()

  // Desktop Electron is never treated as a mobile composer platform.
  if (/\bElectron\//i.test(ua)) return false

  // iOS/iPadOS Home Screen standalone PWA flag (Safari on iOS/iPadOS only).
  if (env.standalone === true) return true

  // Explicit iOS / iPadOS user agent, platform, or UA-CH platform.
  if (/iPhone|iPad|iPod/i.test(ua) || /iPhone|iPad|iPod/i.test(platform) || uaDataPlatform === 'ios') {
    return true
  }

  // iPadOS 13+ desktop-mode Safari reports MacIntel/Macintosh with multi-touch points.
  if ((platform === 'MacIntel' || /Macintosh/i.test(ua)) && maxTouchPoints > 1) {
    return true
  }

  // Android and mobile UA/UA-CH signals.
  if (/Android/i.test(ua) || uaDataPlatform === 'android' || env.userAgentDataMobile === true) {
    return true
  }
  if (/\b(?:Mobile|iEMobile|Opera Mini|Windows Phone)\b/i.test(ua)) {
    return true
  }

  // Touch-primary standalone PWA with a generic/masked UA (excludes desktop PWAs).
  if (env.displayModeStandalone === true && env.coarsePointer === true) {
    return true
  }

  return false
}

/**
 * Return the HTML `enterKeyHint` attribute for the Remote Web composer textarea.
 * Mobile platforms use `"enter"` so iOS/Android software keyboards display a
 * Return/newline key rather than advertising a Send key; desktop keeps `"send"`.
 */
export function getComposerEnterKeyHint(isMobilePlatform: boolean): ComposerEnterKeyHint {
  return isMobilePlatform ? 'enter' : 'send'
}

export interface ComposerKeyDownInput {
  key: string
  shiftKey: boolean
  ctrlKey: boolean
  altKey: boolean
  metaKey: boolean
  /** True between DOM `compositionstart` and `compositionend`. */
  isComposingSession: boolean
  /** Legacy numeric keyCode (229 indicates an active IME process key). */
  keyCode?: number
  /** Legacy numeric which (229 indicates an active IME process key). */
  which?: number
  /**
   * True on mobile/touch platforms (iOS/iPadOS, Android, mobile standalone PWA)
   * where unmodified Enter inserts a newline instead of submitting.
   * Defaults to `false` (desktop Enter-to-send) when omitted.
   */
  isMobilePlatform?: boolean
}

/**
 * Decide how a keydown event in the Remote Web composer textarea should behave:
 * - `'submit'`: desktop unmodified Enter outside IME composition — prevent default
 *   and submit (or suppress stray newline when sending is unavailable).
 * - `'newline'`: mobile unmodified Enter or Shift+Enter on any platform — let the
 *   textarea insert a newline natively without calling `preventDefault()` or sending.
 * - `'ignore'`: active IME composition (`compositionstart`/`compositionend` or
 *   `keyCode`/`which === 229`), non-Enter keys, or Ctrl/Alt/Meta+Enter — leave untouched.
 *
 * Intentionally tracks actual `compositionstart`/`compositionend` sessions plus
 * the `keyCode === 229` IME fallback instead of relying on `nativeEvent.isComposing`,
 * which can remain stuck `true` on Safari / WebKit and block desktop/IME handling.
 */
export function resolveComposerKeyDown(input: ComposerKeyDownInput): ComposerKeyDownAction {
  if (input.key !== 'Enter') return 'ignore'
  if (input.isComposingSession) return 'ignore'
  if (input.keyCode === IME_PROCESS_KEY_CODE || input.which === IME_PROCESS_KEY_CODE) return 'ignore'
  if (input.shiftKey) return 'newline'
  if (input.ctrlKey || input.altKey || input.metaKey) return 'ignore'
  if (input.isMobilePlatform) return 'newline'
  return 'submit'
}

/**
 * Convenience predicate returning `true` only when `resolveComposerKeyDown`
 * resolves to `'submit'`.
 */
export function shouldSubmitComposerKeyDown(input: ComposerKeyDownInput): boolean {
  return resolveComposerKeyDown(input) === 'submit'
}

export interface KeyboardViewportMetrics {
  /** Layout viewport width (`window.innerWidth`). */
  innerWidth: number
  /** Layout viewport height (`window.innerHeight`). */
  innerHeight: number
  /** Visual viewport height (`window.visualViewport?.height ?? innerHeight`). */
  visualViewportHeight: number
  /** Visual viewport scale (`window.visualViewport?.scale ?? 1`). */
  visualViewportScale: number
  /** Whether a text-entry control currently has focus. */
  hasEditableFocus: boolean
  /** Whether the current viewport is mobile/touch (narrow or coarse pointer). */
  isMobileOrTouch: boolean
  /** Closed-keyboard baseline height recorded for the current viewport width. */
  baselineHeight: number | null
}

export interface KeyboardViewportDecision {
  /** Whether an on-screen software keyboard is currently considered open. */
  keyboardOpen: boolean
  /**
   * Explicit pixel height for `--rw-viewport-height` when the visual viewport
   * has shrunk inside a taller layout viewport (e.g. iOS Safari / standalone
   * PWA); `null` lets CSS `100dvh` govern layout height.
   */
  viewportHeightPx: number | null
  /** Updated closed-keyboard baseline height for the current viewport width. */
  nextBaselineHeight: number | null
}

/**
 * Evaluate viewport and focus metrics to determine whether the mobile software
 * keyboard is open and whether `--rw-viewport-height` should match
 * `visualViewport.height`.
 *
 * Pinch-zoom (`scale !== 1`), small browser toolbar height changes (< 100px),
 * and desktop window resizing are ignored so they never trigger false positives.
 */
export function evaluateKeyboardViewport(metrics: KeyboardViewportMetrics): KeyboardViewportDecision {
  const { innerHeight, hasEditableFocus, isMobileOrTouch, baselineHeight } = metrics
  if (typeof innerHeight !== 'number' || !Number.isFinite(innerHeight) || innerHeight <= 0) {
    return {
      keyboardOpen: false,
      viewportHeightPx: null,
      nextBaselineHeight: baselineHeight,
    }
  }

  const vvHeight =
    typeof metrics.visualViewportHeight === 'number' &&
    Number.isFinite(metrics.visualViewportHeight) &&
    metrics.visualViewportHeight > 0
      ? metrics.visualViewportHeight
      : innerHeight

  const scale =
    typeof metrics.visualViewportScale === 'number' &&
    Number.isFinite(metrics.visualViewportScale) &&
    metrics.visualViewportScale > 0
      ? metrics.visualViewportScale
      : 1

  if (Math.abs(scale - 1) > REMOTE_KEYBOARD_SCALE_TOLERANCE) {
    return {
      keyboardOpen: false,
      viewportHeightPx: null,
      nextBaselineHeight: baselineHeight,
    }
  }

  const layoutShrink = innerHeight - vvHeight
  const visualViewportShrank = layoutShrink >= REMOTE_KEYBOARD_MIN_SHRINK_PX

  const nextBaselineHeight =
    !hasEditableFocus && !visualViewportShrank
      ? innerHeight
      : baselineHeight !== null
        ? Math.max(baselineHeight, innerHeight)
        : innerHeight

  const baselineShrink = nextBaselineHeight - vvHeight
  const baselineShrank = isMobileOrTouch && hasEditableFocus && baselineShrink >= REMOTE_KEYBOARD_MIN_SHRINK_PX

  const keyboardOpen = visualViewportShrank || baselineShrank
  const viewportHeightPx = keyboardOpen && layoutShrink > 1 ? Math.round(vvHeight) : null

  return {
    keyboardOpen,
    viewportHeightPx,
    nextBaselineHeight,
  }
}

const NON_TEXT_INPUT_TYPES = new Set([
  'checkbox',
  'radio',
  'button',
  'submit',
  'reset',
  'file',
  'range',
  'color',
  'hidden',
  'image',
])

/** True when the given element is a text-entry control that opens a software keyboard on mobile. */
export function isEditableElement(
  el: { tagName?: string; type?: string; isContentEditable?: boolean } | null | undefined,
): boolean {
  if (!el) return false
  const tag = el.tagName?.toUpperCase()
  if (tag === 'TEXTAREA') return true
  if (tag === 'INPUT') {
    const type = (el.type || 'text').toLowerCase()
    return !NON_TEXT_INPUT_TYPES.has(type)
  }
  return el.isContentEditable === true
}

export interface KeyboardViewportTarget {
  dataset?: DOMStringMap
  style?: Pick<CSSStyleDeclaration, 'setProperty' | 'removeProperty'>
  setAttribute?: (name: string, value: string) => void
  removeAttribute?: (name: string) => void
}

/**
 * Apply keyboard-open state CSP-safely via a root data attribute and CSSOM
 * custom property (`style.setProperty` / `style.removeProperty`).
 */
export function applyKeyboardViewportState(
  decision: Pick<KeyboardViewportDecision, 'keyboardOpen' | 'viewportHeightPx'>,
  target?: KeyboardViewportTarget | null,
): void {
  const el = target === undefined ? (typeof document !== 'undefined' ? document.documentElement : null) : target
  if (!el) return

  if (decision.keyboardOpen) {
    if (el.setAttribute) {
      el.setAttribute(REMOTE_KEYBOARD_OPEN_ATTR, 'true')
    } else if (el.dataset) {
      el.dataset.keyboardOpen = 'true'
    }
  } else if (el.removeAttribute) {
    el.removeAttribute(REMOTE_KEYBOARD_OPEN_ATTR)
  } else if (el.dataset) {
    delete el.dataset.keyboardOpen
  }

  if (el.style) {
    if (decision.keyboardOpen && decision.viewportHeightPx !== null && decision.viewportHeightPx > 0) {
      el.style.setProperty(REMOTE_VIEWPORT_HEIGHT_CSS_VAR, `${Math.round(decision.viewportHeightPx)}px`)
    } else {
      el.style.removeProperty(REMOTE_VIEWPORT_HEIGHT_CSS_VAR)
    }
  }
}
