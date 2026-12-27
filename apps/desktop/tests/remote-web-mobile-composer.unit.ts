import { describe, expect, it } from 'vitest'
import {
  applyKeyboardViewportState,
  createComposerActionPressTracker,
  evaluateKeyboardViewport,
  getComposerEnterKeyHint,
  IME_PROCESS_KEY_CODE,
  isEditableElement,
  isEnabledComposerActionElement,
  isMobileComposerPlatform,
  reconcileKeyboardViewportDecision,
  REMOTE_COMPOSER_ACTION_ATTR,
  REMOTE_KEYBOARD_MIN_SHRINK_PX,
  REMOTE_KEYBOARD_OPEN_ATTR,
  REMOTE_VIEWPORT_HEIGHT_CSS_VAR,
  resolveComposerKeyDown,
  shouldPreserveFocusOnComposerPress,
  shouldSubmitComposerKeyDown,
  type KeyboardViewportTarget,
} from '../src/remote-web/src/mobileComposer'

describe('remote-web mobile composer platform detection', () => {
  it('detects iPhone, iPad, iPadOS desktop-mode (MacIntel + multi-touch), Android, and mobile standalone PWAs', () => {
    // iPhone Safari
    expect(
      isMobileComposerPlatform({
        userAgent:
          'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
        platform: 'iPhone',
        maxTouchPoints: 5,
        standalone: false,
      }),
    ).toBe(true)

    // iPhone standalone Home Screen PWA
    expect(
      isMobileComposerPlatform({
        userAgent:
          'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
        platform: 'iPhone',
        maxTouchPoints: 5,
        standalone: true,
        displayModeStandalone: true,
      }),
    ).toBe(true)

    // Classic iPad UA
    expect(
      isMobileComposerPlatform({
        userAgent:
          'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
        platform: 'iPad',
        maxTouchPoints: 5,
      }),
    ).toBe(true)

    // iPadOS desktop-mode Safari (MacIntel + maxTouchPoints > 1)
    expect(
      isMobileComposerPlatform({
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
        platform: 'MacIntel',
        maxTouchPoints: 5,
        standalone: false,
      }),
    ).toBe(true)

    // Android phone Chrome
    expect(
      isMobileComposerPlatform({
        userAgent:
          'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
        platform: 'Linux armv8l',
        maxTouchPoints: 5,
        userAgentDataMobile: true,
        userAgentDataPlatform: 'Android',
      }),
    ).toBe(true)

    // Android tablet Chrome (no "Mobile" token in UA)
    expect(
      isMobileComposerPlatform({
        userAgent:
          'Mozilla/5.0 (Linux; Android 14; Pixel Tablet) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        platform: 'Linux aarch64',
        maxTouchPoints: 5,
        userAgentDataMobile: false,
        userAgentDataPlatform: 'Android',
      }),
    ).toBe(true)

    // Android standalone PWA
    expect(
      isMobileComposerPlatform({
        userAgent:
          'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
        platform: 'Linux armv8l',
        maxTouchPoints: 5,
        displayModeStandalone: true,
        coarsePointer: true,
      }),
    ).toBe(true)

    // Direct iOS navigator.standalone PWA signal (even with minimal UA)
    expect(isMobileComposerPlatform({ standalone: true })).toBe(true)

    // Masked-UA touch-primary standalone PWA
    expect(
      isMobileComposerPlatform({
        userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
        platform: 'Linux x86_64',
        maxTouchPoints: 5,
        displayModeStandalone: true,
        coarsePointer: true,
      }),
    ).toBe(true)
  })

  it('does not treat macOS, Windows, Linux, narrow desktop windows, desktop PWAs, or Electron as mobile', () => {
    // macOS desktop Safari / Chrome (including narrow desktop responsive windows)
    expect(
      isMobileComposerPlatform({
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
        platform: 'MacIntel',
        maxTouchPoints: 0,
        standalone: false,
        displayModeStandalone: false,
        coarsePointer: false,
      }),
    ).toBe(false)

    // macOS desktop installed PWA ("Add to Dock" / Chrome Install App)
    expect(
      isMobileComposerPlatform({
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        platform: 'MacIntel',
        maxTouchPoints: 0,
        standalone: false,
        displayModeStandalone: true,
        coarsePointer: false,
      }),
    ).toBe(false)

    // Windows desktop (including touchscreen laptop with fine primary pointer)
    expect(
      isMobileComposerPlatform({
        userAgent:
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        platform: 'Win32',
        maxTouchPoints: 10,
        standalone: false,
        displayModeStandalone: true,
        userAgentDataMobile: false,
        userAgentDataPlatform: 'Windows',
        coarsePointer: false,
      }),
    ).toBe(false)

    // Linux desktop Firefox/Chrome
    expect(
      isMobileComposerPlatform({
        userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0',
        platform: 'Linux x86_64',
        maxTouchPoints: 0,
      }),
    ).toBe(false)

    // Electron desktop (macOS/Windows/Linux) is never mobile even with touch points
    expect(
      isMobileComposerPlatform({
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) opengit/0.1.0 Chrome/131.0.0.0 Electron/33.0.0 Safari/537.36',
        platform: 'MacIntel',
        maxTouchPoints: 5,
        standalone: true,
      }),
    ).toBe(false)

    // Empty / SSR environment defaults to desktop
    expect(isMobileComposerPlatform({})).toBe(false)
  })
})

describe('remote-web composer enterKeyHint contract', () => {
  it('never advertises "send" on mobile platforms and keeps "send" on desktop', () => {
    const mobileHint = getComposerEnterKeyHint(true)
    expect(mobileHint).toBe('enter')
    expect(mobileHint).not.toBe('send')

    expect(getComposerEnterKeyHint(false)).toBe('send')
  })
})

describe('remote-web mobile and desktop composer Enter key resolution', () => {
  it('inserts a newline (never submits) on unmodified Enter on mobile platforms', () => {
    const input = {
      key: 'Enter',
      shiftKey: false,
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      isComposingSession: false,
      keyCode: 13,
      which: 13,
      isMobilePlatform: true,
    }
    expect(resolveComposerKeyDown(input)).toBe('newline')
    expect(shouldSubmitComposerKeyDown(input)).toBe(false)
  })

  it('inserts a newline on Shift+Enter on both mobile and desktop platforms', () => {
    for (const isMobilePlatform of [true, false]) {
      const input = {
        key: 'Enter',
        shiftKey: true,
        ctrlKey: false,
        altKey: false,
        metaKey: false,
        isComposingSession: false,
        keyCode: 13,
        isMobilePlatform,
      }
      expect(resolveComposerKeyDown(input)).toBe('newline')
      expect(shouldSubmitComposerKeyDown(input)).toBe(false)
    }
  })

  it('submits on unmodified Enter on desktop/non-mobile platforms (explicit false or omitted)', () => {
    for (const isMobilePlatform of [false, undefined]) {
      const input = {
        key: 'Enter',
        shiftKey: false,
        ctrlKey: false,
        altKey: false,
        metaKey: false,
        isComposingSession: false,
        keyCode: 13,
        which: 13,
        ...(isMobilePlatform !== undefined ? { isMobilePlatform } : {}),
      }
      expect(resolveComposerKeyDown(input)).toBe('submit')
      expect(shouldSubmitComposerKeyDown(input)).toBe(true)
    }
  })

  it('does not submit on Ctrl+Enter, Alt+Enter, or Meta+Enter on any platform', () => {
    for (const isMobilePlatform of [true, false]) {
      for (const modifiers of [
        { shiftKey: false, ctrlKey: true, altKey: false, metaKey: false },
        { shiftKey: false, ctrlKey: false, altKey: true, metaKey: false },
        { shiftKey: false, ctrlKey: false, altKey: false, metaKey: true },
      ]) {
        const input = {
          key: 'Enter',
          ...modifiers,
          isComposingSession: false,
          keyCode: 13,
          isMobilePlatform,
        }
        expect(resolveComposerKeyDown(input)).toBe('ignore')
        expect(shouldSubmitComposerKeyDown(input)).toBe(false)
      }
    }
  })

  it('blocks Enter submission during active compositionstart/compositionend and keyCode/which 229 on all platforms', () => {
    for (const isMobilePlatform of [true, false]) {
      expect(
        resolveComposerKeyDown({
          key: 'Enter',
          shiftKey: false,
          ctrlKey: false,
          altKey: false,
          metaKey: false,
          isComposingSession: true,
          keyCode: 13,
          isMobilePlatform,
        }),
      ).toBe('ignore')
      expect(
        shouldSubmitComposerKeyDown({
          key: 'Enter',
          shiftKey: false,
          ctrlKey: false,
          altKey: false,
          metaKey: false,
          isComposingSession: true,
          keyCode: 13,
          isMobilePlatform,
        }),
      ).toBe(false)

      expect(
        resolveComposerKeyDown({
          key: 'Enter',
          shiftKey: false,
          ctrlKey: false,
          altKey: false,
          metaKey: false,
          isComposingSession: false,
          keyCode: IME_PROCESS_KEY_CODE,
          isMobilePlatform,
        }),
      ).toBe('ignore')

      expect(
        resolveComposerKeyDown({
          key: 'Enter',
          shiftKey: false,
          ctrlKey: false,
          altKey: false,
          metaKey: false,
          isComposingSession: false,
          which: IME_PROCESS_KEY_CODE,
          isMobilePlatform,
        }),
      ).toBe('ignore')
    }
  })

  it('ignores non-Enter keys including Process on all platforms', () => {
    for (const isMobilePlatform of [true, false]) {
      for (const key of ['a', 'Escape', 'Tab', 'Process', 'ArrowUp', ' ']) {
        const input = {
          key,
          shiftKey: false,
          ctrlKey: false,
          altKey: false,
          metaKey: false,
          isComposingSession: false,
          keyCode: 13,
          isMobilePlatform,
        }
        expect(resolveComposerKeyDown(input)).toBe('ignore')
        expect(shouldSubmitComposerKeyDown(input)).toBe(false)
      }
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

describe('remote-web mobile composer first-tap focus preservation and layout deferral', () => {
  it('preserves focus only for primary pointer/mouse presses on enabled composer controls', () => {
    // Primary touch/mouse press on enabled control
    expect(shouldPreserveFocusOnComposerPress({ disabled: false, button: 0, isPrimary: true })).toBe(true)
    expect(shouldPreserveFocusOnComposerPress({})).toBe(true)

    // Disabled control must not preventDefault
    expect(shouldPreserveFocusOnComposerPress({ disabled: true, button: 0, isPrimary: true })).toBe(false)

    // Secondary mouse buttons (middle/right click) must not be intercepted
    expect(shouldPreserveFocusOnComposerPress({ disabled: false, button: 1, isPrimary: true })).toBe(false)
    expect(shouldPreserveFocusOnComposerPress({ disabled: false, button: 2, isPrimary: true })).toBe(false)

    // Non-primary multi-touch pointer must not be intercepted
    expect(shouldPreserveFocusOnComposerPress({ disabled: false, button: 0, isPrimary: false })).toBe(false)
  })

  it('detects enabled composer action controls from elements, nested children, and text nodes', () => {
    const enabledButton = {
      disabled: false,
      getAttribute: (name: string) => (name === REMOTE_COMPOSER_ACTION_ATTR ? 'true' : null),
    }
    const disabledButton = {
      disabled: true,
      getAttribute: (name: string) => (name === REMOTE_COMPOSER_ACTION_ATTR ? 'true' : null),
    }
    const ariaDisabledButton = {
      disabled: false,
      getAttribute: (name: string) =>
        name === REMOTE_COMPOSER_ACTION_ATTR ? 'true' : name === 'aria-disabled' ? 'true' : null,
    }

    const expectedSelector = `[${REMOTE_COMPOSER_ACTION_ATTR}="true"]`

    // Direct or nested element inside enabled composer action button
    expect(
      isEnabledComposerActionElement({
        closest: (selector: string) => (selector === expectedSelector ? enabledButton : null),
      }),
    ).toBe(true)

    // Text node target whose parentElement resolves to enabled composer action button
    expect(
      isEnabledComposerActionElement({
        parentElement: {
          closest: (selector: string) => (selector === expectedSelector ? enabledButton : null),
        },
      }),
    ).toBe(true)

    // Disabled and aria-disabled controls are ignored
    expect(
      isEnabledComposerActionElement({
        closest: (selector: string) => (selector === expectedSelector ? disabledButton : null),
      }),
    ).toBe(false)
    expect(
      isEnabledComposerActionElement({
        closest: (selector: string) => (selector === expectedSelector ? ariaDisabledButton : null),
      }),
    ).toBe(false)

    // Non-composer elements and invalid targets
    expect(isEnabledComposerActionElement({ closest: () => null })).toBe(false)
    expect(isEnabledComposerActionElement(null)).toBe(false)
    expect(isEnabledComposerActionElement(undefined)).toBe(false)
  })

  it('defers keyboard-close and viewport-expansion layout shifts while a composer action press is in progress', () => {
    const prevOpen = { keyboardOpen: true, viewportHeightPx: 500, viewportWidth: 390 }
    const closingNext = { keyboardOpen: false, viewportHeightPx: null, nextBaselineHeight: 844 }
    const expandingNext = { keyboardOpen: true, viewportHeightPx: 640, nextBaselineHeight: 844 }

    // Keyboard close (e.g. focusout or vv expansion to full height) is held steady during press
    expect(
      reconcileKeyboardViewportDecision(prevOpen, closingNext, {
        deferKeyboardClose: true,
        viewportWidth: 390,
      }),
    ).toEqual({
      keyboardOpen: true,
      viewportHeightPx: 500,
      nextBaselineHeight: 844,
    })

    // Intermediate keyboard-dismiss resize animation frames are also held steady during press
    expect(
      reconcileKeyboardViewportDecision(prevOpen, expandingNext, {
        deferKeyboardClose: true,
        viewportWidth: 390,
      }),
    ).toEqual({
      keyboardOpen: true,
      viewportHeightPx: 500,
      nextBaselineHeight: 844,
    })

    // Once press finishes, keyboard close applies immediately
    expect(
      reconcileKeyboardViewportDecision(prevOpen, closingNext, {
        deferKeyboardClose: false,
        viewportWidth: 390,
      }),
    ).toEqual(closingNext)

    // Orientation / width change is never deferred
    expect(
      reconcileKeyboardViewportDecision(prevOpen, closingNext, {
        deferKeyboardClose: true,
        viewportWidth: 844,
      }),
    ).toEqual(closingNext)

    // If keyboard was already closed, never fabricates keyboard-open
    expect(
      reconcileKeyboardViewportDecision(
        { keyboardOpen: false, viewportHeightPx: null, viewportWidth: 390 },
        closingNext,
        { deferKeyboardClose: true, viewportWidth: 390 },
      ),
    ).toEqual(closingNext)
  })

  it('tracks composer action press lifecycle across click completion, release grace, cancellation, safety timeout, and dispose', () => {
    let nextTimerId = 1
    const timers = new Map<number, { fn: () => void; ms: number }>()
    let nextFrameId = 1
    const frames = new Map<number, () => void>()
    let releaseCount = 0

    const tracker = createComposerActionPressTracker({
      onRelease: () => {
        releaseCount++
      },
      releaseGraceMs: 120,
      safetyTimeoutMs: 1500,
      scheduleTimeout: (fn, ms) => {
        const id = nextTimerId++
        timers.set(id, { fn, ms })
        return id as unknown as ReturnType<typeof setTimeout>
      },
      cancelTimeout: (id) => {
        timers.delete(id as unknown as number)
      },
      scheduleFrame: (fn) => {
        const id = nextFrameId++
        frames.set(id, fn)
        return id
      },
      cancelFrame: (id) => {
        frames.delete(id)
      },
    })

    // 1. Normal tap: startPress -> releasePress -> completeClick -> frame fires release once
    expect(tracker.isActive()).toBe(false)
    tracker.startPress()
    expect(tracker.isActive()).toBe(true)
    tracker.releasePress()
    expect(tracker.isActive()).toBe(true)
    tracker.completeClick()
    expect(tracker.isActive()).toBe(true)
    expect(timers.size).toBe(0)
    expect(frames.size).toBe(1)
    for (const fn of frames.values()) fn()
    frames.clear()
    expect(tracker.isActive()).toBe(false)
    expect(releaseCount).toBe(1)

    // 2. Press lifted off-button (no click): release grace timer fires and releases
    tracker.startPress()
    tracker.releasePress()
    expect(tracker.isActive()).toBe(true)
    const graceEntry = Array.from(timers.values()).find((t) => t.ms === 120)
    expect(graceEntry).toBeDefined()
    graceEntry?.fn()
    expect(tracker.isActive()).toBe(false)
    expect(releaseCount).toBe(2)

    // 3. Cancelled gesture releases immediately
    tracker.startPress()
    expect(tracker.isActive()).toBe(true)
    tracker.cancelPress()
    expect(tracker.isActive()).toBe(false)
    expect(releaseCount).toBe(3)

    // 4. Safety timeout releases if neither release nor cancel arrives
    tracker.startPress()
    const safetyEntry = Array.from(timers.values()).find((t) => t.ms === 1500)
    expect(safetyEntry).toBeDefined()
    safetyEntry?.fn()
    expect(tracker.isActive()).toBe(false)
    expect(releaseCount).toBe(4)

    // 5. Rapid re-press cancels pending click frame without prematurely releasing
    tracker.startPress()
    tracker.completeClick()
    expect(frames.size).toBe(1)
    tracker.startPress()
    expect(frames.size).toBe(0)
    expect(tracker.isActive()).toBe(true)
    expect(releaseCount).toBe(4)

    // 6. Dispose cleans up silently without firing onRelease
    tracker.dispose()
    expect(tracker.isActive()).toBe(false)
    expect(timers.size).toBe(0)
    expect(frames.size).toBe(0)
    expect(releaseCount).toBe(4)
  })
})
