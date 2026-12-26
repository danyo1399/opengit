import { describe, expect, it } from 'vitest'
import {
  applyKeyboardViewportState,
  evaluateKeyboardViewport,
  IME_PROCESS_KEY_CODE,
  isEditableElement,
  REMOTE_KEYBOARD_MIN_SHRINK_PX,
  REMOTE_KEYBOARD_OPEN_ATTR,
  REMOTE_VIEWPORT_HEIGHT_CSS_VAR,
  shouldSubmitComposerKeyDown,
  type KeyboardViewportTarget,
} from '../src/remote-web/src/mobileComposer'

describe('remote-web mobile composer Enter submission logic', () => {
  it('submits on unmodified Enter when not in an active composition session', () => {
    expect(
      shouldSubmitComposerKeyDown({
        key: 'Enter',
        shiftKey: false,
        ctrlKey: false,
        altKey: false,
        metaKey: false,
        isComposingSession: false,
        keyCode: 13,
        which: 13,
      }),
    ).toBe(true)
  })

  it('does not submit on Shift+Enter, Ctrl+Enter, Alt+Enter, or Meta+Enter', () => {
    for (const modifiers of [
      { shiftKey: true, ctrlKey: false, altKey: false, metaKey: false },
      { shiftKey: false, ctrlKey: true, altKey: false, metaKey: false },
      { shiftKey: false, ctrlKey: false, altKey: true, metaKey: false },
      { shiftKey: false, ctrlKey: false, altKey: false, metaKey: true },
    ]) {
      expect(
        shouldSubmitComposerKeyDown({
          key: 'Enter',
          ...modifiers,
          isComposingSession: false,
          keyCode: 13,
        }),
      ).toBe(false)
    }
  })

  it('blocks Enter during an active compositionstart/compositionend session and for keyCode/which 229 fallback', () => {
    expect(
      shouldSubmitComposerKeyDown({
        key: 'Enter',
        shiftKey: false,
        ctrlKey: false,
        altKey: false,
        metaKey: false,
        isComposingSession: true,
        keyCode: 13,
      }),
    ).toBe(false)

    expect(
      shouldSubmitComposerKeyDown({
        key: 'Enter',
        shiftKey: false,
        ctrlKey: false,
        altKey: false,
        metaKey: false,
        isComposingSession: false,
        keyCode: IME_PROCESS_KEY_CODE,
      }),
    ).toBe(false)

    expect(
      shouldSubmitComposerKeyDown({
        key: 'Enter',
        shiftKey: false,
        ctrlKey: false,
        altKey: false,
        metaKey: false,
        isComposingSession: false,
        which: IME_PROCESS_KEY_CODE,
      }),
    ).toBe(false)
  })

  it('ignores non-Enter keys including Process', () => {
    for (const key of ['a', 'Escape', 'Tab', 'Process', 'ArrowUp', ' ']) {
      expect(
        shouldSubmitComposerKeyDown({
          key,
          shiftKey: false,
          ctrlKey: false,
          altKey: false,
          metaKey: false,
          isComposingSession: false,
          keyCode: 13,
        }),
      ).toBe(false)
    }
  })
})

describe('remote-web mobile keyboard viewport detection and CSP-safe DOM application', () => {
  it('stays closed when visualViewport matches layout height and records baseline', () => {
    const decision = evaluateKeyboardViewport({
      innerWidth: 390,
      innerHeight: 844,
      visualViewportHeight: 844,
      visualViewportScale: 1,
      hasEditableFocus: false,
      isMobileOrTouch: true,
      baselineHeight: null,
    })

    expect(decision).toEqual({
      keyboardOpen: false,
      viewportHeightPx: null,
      nextBaselineHeight: 844,
    })
  })

  it('detects keyboard open when visualViewport shrinks inside a taller layout viewport (iOS Safari / PWA)', () => {
    const decision = evaluateKeyboardViewport({
      innerWidth: 390,
      innerHeight: 844,
      visualViewportHeight: 508,
      visualViewportScale: 1,
      hasEditableFocus: true,
      isMobileOrTouch: true,
      baselineHeight: 844,
    })

    expect(decision).toEqual({
      keyboardOpen: true,
      viewportHeightPx: 508,
      nextBaselineHeight: 844,
    })

    // Remains open even if focus briefly leaves the textarea (e.g. tapping Send) while visualViewport is still shrunk
    const whileSending = evaluateKeyboardViewport({
      innerWidth: 390,
      innerHeight: 844,
      visualViewportHeight: 508,
      visualViewportScale: 1,
      hasEditableFocus: false,
      isMobileOrTouch: true,
      baselineHeight: 844,
    })
    expect(whileSending.keyboardOpen).toBe(true)
    expect(whileSending.viewportHeightPx).toBe(508)
  })

  it('detects keyboard open when both layout and visual viewport shrink with focused input on mobile (Android resizes-content)', () => {
    const decision = evaluateKeyboardViewport({
      innerWidth: 390,
      innerHeight: 508,
      visualViewportHeight: 508,
      visualViewportScale: 1,
      hasEditableFocus: true,
      isMobileOrTouch: true,
      baselineHeight: 844,
    })

    expect(decision).toEqual({
      keyboardOpen: true,
      viewportHeightPx: null,
      nextBaselineHeight: 844,
    })
  })

  it('ignores small browser toolbar shifts below the keyboard threshold', () => {
    const decision = evaluateKeyboardViewport({
      innerWidth: 390,
      innerHeight: 844,
      visualViewportHeight: 844 - (REMOTE_KEYBOARD_MIN_SHRINK_PX - 1),
      visualViewportScale: 1,
      hasEditableFocus: true,
      isMobileOrTouch: true,
      baselineHeight: 844,
    })

    expect(decision.keyboardOpen).toBe(false)
    expect(decision.viewportHeightPx).toBeNull()
  })

  it('ignores pinch-zoom scale changes and does not misclassify them as keyboard open', () => {
    const decision = evaluateKeyboardViewport({
      innerWidth: 390,
      innerHeight: 844,
      visualViewportHeight: 422,
      visualViewportScale: 2,
      hasEditableFocus: true,
      isMobileOrTouch: true,
      baselineHeight: 844,
    })

    expect(decision).toEqual({
      keyboardOpen: false,
      viewportHeightPx: null,
      nextBaselineHeight: 844,
    })
  })

  it('ignores desktop vertical window resizes even while composer has focus', () => {
    const decision = evaluateKeyboardViewport({
      innerWidth: 1280,
      innerHeight: 600,
      visualViewportHeight: 600,
      visualViewportScale: 1,
      hasEditableFocus: true,
      isMobileOrTouch: false,
      baselineHeight: 800,
    })

    expect(decision.keyboardOpen).toBe(false)
    expect(decision.viewportHeightPx).toBeNull()
  })

  it('handles mobile landscape keyboard open cleanly', () => {
    const closed = evaluateKeyboardViewport({
      innerWidth: 844,
      innerHeight: 390,
      visualViewportHeight: 390,
      visualViewportScale: 1,
      hasEditableFocus: true,
      isMobileOrTouch: true,
      baselineHeight: null,
    })
    expect(closed.keyboardOpen).toBe(false)

    const open = evaluateKeyboardViewport({
      innerWidth: 844,
      innerHeight: 390,
      visualViewportHeight: 190,
      visualViewportScale: 1,
      hasEditableFocus: true,
      isMobileOrTouch: true,
      baselineHeight: 390,
    })
    expect(open).toEqual({
      keyboardOpen: true,
      viewportHeightPx: 190,
      nextBaselineHeight: 390,
    })
  })

  it('identifies editable text-entry elements vs non-text controls', () => {
    expect(isEditableElement({ tagName: 'TEXTAREA' })).toBe(true)
    expect(isEditableElement({ tagName: 'INPUT', type: 'text' })).toBe(true)
    expect(isEditableElement({ tagName: 'INPUT', type: 'password' })).toBe(true)
    expect(isEditableElement({ tagName: 'INPUT', type: 'search' })).toBe(true)
    expect(isEditableElement({ tagName: 'DIV', isContentEditable: true })).toBe(true)

    expect(isEditableElement({ tagName: 'INPUT', type: 'checkbox' })).toBe(false)
    expect(isEditableElement({ tagName: 'INPUT', type: 'file' })).toBe(false)
    expect(isEditableElement({ tagName: 'BUTTON' })).toBe(false)
    expect(isEditableElement({ tagName: 'SELECT' })).toBe(false)
    expect(isEditableElement(null)).toBe(false)
  })

  it('applies and removes data-keyboard-open and --rw-viewport-height via CSP-safe DOM APIs', () => {
    const attrs = new Map<string, string>()
    const styles = new Map<string, string>()
    const target: KeyboardViewportTarget = {
      setAttribute: (name, value) => attrs.set(name, value),
      removeAttribute: (name) => attrs.delete(name),
      style: {
        setProperty: (name, value) => styles.set(name, value ?? ''),
        removeProperty: (name) => {
          const prev = styles.get(name) ?? ''
          styles.delete(name)
          return prev
        },
      },
    }

    applyKeyboardViewportState({ keyboardOpen: true, viewportHeightPx: 508.4 }, target)
    expect(attrs.get(REMOTE_KEYBOARD_OPEN_ATTR)).toBe('true')
    expect(styles.get(REMOTE_VIEWPORT_HEIGHT_CSS_VAR)).toBe('508px')

    // Keyboard open with native layout resize (no explicit viewport height needed)
    applyKeyboardViewportState({ keyboardOpen: true, viewportHeightPx: null }, target)
    expect(attrs.get(REMOTE_KEYBOARD_OPEN_ATTR)).toBe('true')
    expect(styles.has(REMOTE_VIEWPORT_HEIGHT_CSS_VAR)).toBe(false)

    // Keyboard closed cleans up both attribute and custom property
    applyKeyboardViewportState({ keyboardOpen: false, viewportHeightPx: null }, target)
    expect(attrs.has(REMOTE_KEYBOARD_OPEN_ATTR)).toBe(false)
    expect(styles.has(REMOTE_VIEWPORT_HEIGHT_CSS_VAR)).toBe(false)
  })
})
