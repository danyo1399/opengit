import { describe, expect, it } from 'vitest'
import {
  applySidebarWidthProperty,
  clampSidebarWidth,
  computeKeyboardSidebarWidth,
  getSidebarWidthBounds,
  parseStoredSidebarWidth,
  readStoredSidebarWidth,
  REMOTE_SIDEBAR_CSS_VAR,
  REMOTE_SIDEBAR_DEFAULT_WIDTH,
  REMOTE_SIDEBAR_KEYBOARD_STEP,
  REMOTE_SIDEBAR_KEYBOARD_STEP_LARGE,
  REMOTE_SIDEBAR_MAX_WIDTH,
  REMOTE_SIDEBAR_MIN_MAIN_WIDTH,
  REMOTE_SIDEBAR_MIN_WIDTH,
  REMOTE_SIDEBAR_STORAGE_KEY,
  writeStoredSidebarWidth,
  type StorageLike,
} from '../src/remote-web/src/sidebarWidth'

function createMemoryStorage(initial?: Record<string, string>): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>(Object.entries(initial ?? {}))
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value)
    },
  }
}

describe('remote-web sidebar width bounds and clamping', () => {
  it('uses absolute min/max on wide viewports and scales max down with 55vw and min chat reserve', () => {
    expect(getSidebarWidthBounds(1280)).toEqual({
      min: REMOTE_SIDEBAR_MIN_WIDTH,
      max: REMOTE_SIDEBAR_MAX_WIDTH,
    })
    expect(getSidebarWidthBounds(1920)).toEqual({
      min: REMOTE_SIDEBAR_MIN_WIDTH,
      max: REMOTE_SIDEBAR_MAX_WIDTH,
    })
    // 900 * 0.55 = 495; 900 - 320 = 580 -> capped at 495.
    expect(getSidebarWidthBounds(900)).toEqual({ min: 220, max: 495 })
    // 768 * 0.55 = 422.4 -> 422; 768 - 320 = 448 -> capped at 422, leaving 346 >= 320 for chat.
    const atSplitMin = getSidebarWidthBounds(768)
    expect(atSplitMin).toEqual({ min: 220, max: 422 })
    expect(768 - atSplitMin.max).toBeGreaterThanOrEqual(REMOTE_SIDEBAR_MIN_MAIN_WIDTH)

    // When viewportWidth is missing or invalid, fall back to absolute bounds.
    expect(getSidebarWidthBounds(undefined)).toEqual({ min: 220, max: 560 })
    expect(getSidebarWidthBounds(null)).toEqual({ min: 220, max: 560 })
    expect(getSidebarWidthBounds(0)).toEqual({ min: 220, max: 560 })
    expect(getSidebarWidthBounds(Number.NaN)).toEqual({ min: 220, max: 560 })

    // Never produces an inverted range (max < min) even on tiny viewports.
    expect(getSidebarWidthBounds(400)).toEqual({ min: 220, max: 220 })
  })

  it('clamps widths to integer pixels within effective bounds and falls back on non-finite inputs', () => {
    expect(clampSidebarWidth(100, 1280)).toBe(220)
    expect(clampSidebarWidth(800, 1280)).toBe(560)
    expect(clampSidebarWidth(400.6, 1280)).toBe(401)
    expect(clampSidebarWidth(540, 800)).toBe(440)
    expect(clampSidebarWidth(Number.NaN, 1280)).toBe(REMOTE_SIDEBAR_DEFAULT_WIDTH)
    expect(clampSidebarWidth(Number.POSITIVE_INFINITY, 800)).toBe(REMOTE_SIDEBAR_DEFAULT_WIDTH)
  })
})

describe('remote-web sidebar width parsing and persistence', () => {
  it('parses valid widths and falls back to 320px for absent, malformed, or out-of-range values', () => {
    expect(parseStoredSidebarWidth('320')).toBe(320)
    expect(parseStoredSidebarWidth('220')).toBe(220)
    expect(parseStoredSidebarWidth('560')).toBe(560)
    expect(parseStoredSidebarWidth(' 412.6 ')).toBe(413)

    expect(parseStoredSidebarWidth(null)).toBe(REMOTE_SIDEBAR_DEFAULT_WIDTH)
    expect(parseStoredSidebarWidth(undefined)).toBe(REMOTE_SIDEBAR_DEFAULT_WIDTH)
    expect(parseStoredSidebarWidth('')).toBe(REMOTE_SIDEBAR_DEFAULT_WIDTH)
    expect(parseStoredSidebarWidth('   ')).toBe(REMOTE_SIDEBAR_DEFAULT_WIDTH)
    expect(parseStoredSidebarWidth('abc')).toBe(REMOTE_SIDEBAR_DEFAULT_WIDTH)
    expect(parseStoredSidebarWidth('320px')).toBe(REMOTE_SIDEBAR_DEFAULT_WIDTH)
    expect(parseStoredSidebarWidth('NaN')).toBe(REMOTE_SIDEBAR_DEFAULT_WIDTH)
    expect(parseStoredSidebarWidth('Infinity')).toBe(REMOTE_SIDEBAR_DEFAULT_WIDTH)
    expect(parseStoredSidebarWidth('-50')).toBe(REMOTE_SIDEBAR_DEFAULT_WIDTH)
    expect(parseStoredSidebarWidth('0')).toBe(REMOTE_SIDEBAR_DEFAULT_WIDTH)
    expect(parseStoredSidebarWidth('219')).toBe(REMOTE_SIDEBAR_DEFAULT_WIDTH)
    expect(parseStoredSidebarWidth('561')).toBe(REMOTE_SIDEBAR_DEFAULT_WIDTH)
    expect(parseStoredSidebarWidth('9999')).toBe(REMOTE_SIDEBAR_DEFAULT_WIDTH)
  })

  it('round-trips widths through storage, clamps writes, and guards storage errors', () => {
    const storage = createMemoryStorage()
    expect(readStoredSidebarWidth(storage)).toBe(REMOTE_SIDEBAR_DEFAULT_WIDTH)

    expect(writeStoredSidebarWidth(445.4, storage)).toBe(445)
    expect(storage.data.get(REMOTE_SIDEBAR_STORAGE_KEY)).toBe('445')
    expect(readStoredSidebarWidth(storage)).toBe(445)

    // Writes clamp to absolute range so out-of-range numbers are never persisted.
    expect(writeStoredSidebarWidth(900, storage)).toBe(REMOTE_SIDEBAR_MAX_WIDTH)
    expect(storage.data.get(REMOTE_SIDEBAR_STORAGE_KEY)).toBe(String(REMOTE_SIDEBAR_MAX_WIDTH))
    expect(writeStoredSidebarWidth(50, storage)).toBe(REMOTE_SIDEBAR_MIN_WIDTH)
    expect(storage.data.get(REMOTE_SIDEBAR_STORAGE_KEY)).toBe(String(REMOTE_SIDEBAR_MIN_WIDTH))

    // Throwing or unavailable storage fails safely.
    const brokenStorage: StorageLike = {
      getItem: () => {
        throw new Error('SecurityError')
      },
      setItem: () => {
        throw new Error('QuotaExceededError')
      },
    }
    expect(readStoredSidebarWidth(brokenStorage)).toBe(REMOTE_SIDEBAR_DEFAULT_WIDTH)
    expect(writeStoredSidebarWidth(380, brokenStorage)).toBe(380)
    expect(readStoredSidebarWidth(null)).toBe(REMOTE_SIDEBAR_DEFAULT_WIDTH)
    expect(writeStoredSidebarWidth(380, null)).toBe(380)
  })
})

describe('remote-web sidebar keyboard adjustments and CSSOM application', () => {
  it('supports ArrowLeft/ArrowRight, Shift large steps, Home/End bounds, and Enter reset', () => {
    expect(computeKeyboardSidebarWidth('ArrowRight', { currentWidth: 320, viewportWidth: 1280 })).toBe(
      320 + REMOTE_SIDEBAR_KEYBOARD_STEP,
    )
    expect(computeKeyboardSidebarWidth('ArrowLeft', { currentWidth: 320, viewportWidth: 1280 })).toBe(
      320 - REMOTE_SIDEBAR_KEYBOARD_STEP,
    )
    expect(computeKeyboardSidebarWidth('ArrowRight', { currentWidth: 320, viewportWidth: 1280, shiftKey: true })).toBe(
      320 + REMOTE_SIDEBAR_KEYBOARD_STEP_LARGE,
    )
    expect(computeKeyboardSidebarWidth('ArrowLeft', { currentWidth: 320, viewportWidth: 1280, shiftKey: true })).toBe(
      320 - REMOTE_SIDEBAR_KEYBOARD_STEP_LARGE,
    )

    // Clamps at min/max and respects viewport constraints.
    expect(computeKeyboardSidebarWidth('ArrowLeft', { currentWidth: 224, viewportWidth: 1280 })).toBe(220)
    expect(computeKeyboardSidebarWidth('ArrowRight', { currentWidth: 435, viewportWidth: 800 })).toBe(440)
    expect(computeKeyboardSidebarWidth('Home', { currentWidth: 400, viewportWidth: 800 })).toBe(220)
    expect(computeKeyboardSidebarWidth('End', { currentWidth: 320, viewportWidth: 800 })).toBe(440)
    expect(computeKeyboardSidebarWidth('End', { currentWidth: 320, viewportWidth: 1280 })).toBe(560)
    expect(computeKeyboardSidebarWidth('Enter', { currentWidth: 480, viewportWidth: 1280 })).toBe(320)

    // Unhandled keys return null.
    expect(computeKeyboardSidebarWidth('Tab', { currentWidth: 320, viewportWidth: 1280 })).toBeNull()
    expect(computeKeyboardSidebarWidth('ArrowUp', { currentWidth: 320, viewportWidth: 1280 })).toBeNull()
  })

  it('applies width via CSP-safe CSS custom property without throwing on null elements', () => {
    const calls: Array<[string, string]> = []
    const el = {
      style: {
        setProperty: (prop: string, value: string) => {
          calls.push([prop, value])
        },
      },
    }
    applySidebarWidthProperty(el, 412.7)
    expect(calls).toEqual([[REMOTE_SIDEBAR_CSS_VAR, '413px']])
    expect(() => applySidebarWidthProperty(null, 320)).not.toThrow()
    expect(() => applySidebarWidthProperty(undefined, 320)).not.toThrow()
  })
})
