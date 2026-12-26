/**
 * Pure helpers for Remote Web mobile composer Enter submission (IME-safe) and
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
}

/**
 * Decide whether a keydown event in the Remote Web composer textarea should
 * submit the draft (and prevent default newline insertion).
 *
 * Intentionally tracks actual `compositionstart`/`compositionend` sessions plus
 * the `keyCode === 229` IME fallback instead of relying on
 * `nativeEvent.isComposing`, which can remain stuck `true` on iOS Safari /
 * standalone PWAs and block Enter submission.
 */
export function shouldSubmitComposerKeyDown(input: ComposerKeyDownInput): boolean {
  if (input.key !== 'Enter') return false
  if (input.shiftKey || input.ctrlKey || input.altKey || input.metaKey) return false
  if (input.isComposingSession) return false
  if (input.keyCode === IME_PROCESS_KEY_CODE || input.which === IME_PROCESS_KEY_CODE) return false
  return true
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
