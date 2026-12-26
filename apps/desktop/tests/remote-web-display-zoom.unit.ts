import { describe, expect, it } from 'vitest'
import {
  applyDocumentZoom,
  canZoomIn,
  canZoomOut,
  clampZoomPercent,
  formatZoomPercent,
  isDefaultZoom,
  parseStoredZoomPercent,
  readStoredZoomPercent,
  REMOTE_ZOOM_CSS_VAR,
  REMOTE_ZOOM_DEFAULT_PERCENT,
  REMOTE_ZOOM_MAX_PERCENT,
  REMOTE_ZOOM_MIN_PERCENT,
  REMOTE_ZOOM_STEP_PERCENT,
  REMOTE_ZOOM_STORAGE_KEY,
  stepZoomPercent,
  writeStoredZoomPercent,
  zoomPercentToFactor,
  type StorageLike,
} from '../src/remote-web/src/displayZoom'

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

describe('remote-web display zoom constants, clamping, and stepping', () => {
  it('exports shared range constants matching 80%-150% in 10% steps with 100% default', () => {
    expect(REMOTE_ZOOM_STORAGE_KEY).toBe('opengit.remote-web.zoom')
    expect(REMOTE_ZOOM_CSS_VAR).toBe('--rw-zoom')
    expect(REMOTE_ZOOM_MIN_PERCENT).toBe(80)
    expect(REMOTE_ZOOM_MAX_PERCENT).toBe(150)
    expect(REMOTE_ZOOM_STEP_PERCENT).toBe(10)
    expect(REMOTE_ZOOM_DEFAULT_PERCENT).toBe(100)
  })

  it('clamps to bounds, rounds to 10% steps, and falls back on non-finite values', () => {
    expect(clampZoomPercent(80)).toBe(80)
    expect(clampZoomPercent(100)).toBe(100)
    expect(clampZoomPercent(120)).toBe(120)
    expect(clampZoomPercent(150)).toBe(150)

    // Rounding to nearest 10% step
    expect(clampZoomPercent(84)).toBe(80)
    expect(clampZoomPercent(85)).toBe(90)
    expect(clampZoomPercent(124)).toBe(120)
    expect(clampZoomPercent(125)).toBe(130)
    expect(clampZoomPercent(144.9)).toBe(140)
    expect(clampZoomPercent(145)).toBe(150)

    // Min/max clamping
    expect(clampZoomPercent(70)).toBe(80)
    expect(clampZoomPercent(0)).toBe(80)
    expect(clampZoomPercent(-50)).toBe(80)
    expect(clampZoomPercent(160)).toBe(150)
    expect(clampZoomPercent(999)).toBe(150)

    // Non-finite fallback
    expect(clampZoomPercent(Number.NaN)).toBe(REMOTE_ZOOM_DEFAULT_PERCENT)
    expect(clampZoomPercent(Number.POSITIVE_INFINITY)).toBe(REMOTE_ZOOM_DEFAULT_PERCENT)
    expect(clampZoomPercent(Number.NEGATIVE_INFINITY)).toBe(REMOTE_ZOOM_DEFAULT_PERCENT)
  })

  it('steps within bounds and computes boundary/formatting helpers cleanly', () => {
    expect(stepZoomPercent(100, 1)).toBe(110)
    expect(stepZoomPercent(100, -1)).toBe(90)
    expect(stepZoomPercent(150, 1)).toBe(150)
    expect(stepZoomPercent(80, -1)).toBe(80)
    expect(stepZoomPercent(124, 1)).toBe(130)

    expect(canZoomOut(80)).toBe(false)
    expect(canZoomOut(90)).toBe(true)
    expect(canZoomIn(150)).toBe(false)
    expect(canZoomIn(140)).toBe(true)
    expect(isDefaultZoom(100)).toBe(true)
    expect(isDefaultZoom(110)).toBe(false)

    expect(zoomPercentToFactor(80)).toBe(0.8)
    expect(zoomPercentToFactor(90)).toBe(0.9)
    expect(zoomPercentToFactor(100)).toBe(1)
    expect(zoomPercentToFactor(110)).toBe(1.1)
    expect(zoomPercentToFactor(120)).toBe(1.2)
    expect(zoomPercentToFactor(130)).toBe(1.3)
    expect(zoomPercentToFactor(140)).toBe(1.4)
    expect(zoomPercentToFactor(150)).toBe(1.5)

    expect(formatZoomPercent(80)).toBe('80%')
    expect(formatZoomPercent(100)).toBe('100%')
    expect(formatZoomPercent(150)).toBe('150%')
  })
})

describe('remote-web display zoom parsing, persistence, and CSSOM application', () => {
  it('parses valid persisted values and falls back to 100% on absent, malformed, or out-of-range values', () => {
    expect(parseStoredZoomPercent('80')).toBe(80)
    expect(parseStoredZoomPercent('100')).toBe(100)
    expect(parseStoredZoomPercent('120')).toBe(120)
    expect(parseStoredZoomPercent('150')).toBe(150)
    expect(parseStoredZoomPercent(' 110 ')).toBe(110)
    expect(parseStoredZoomPercent('125')).toBe(130)

    expect(parseStoredZoomPercent(null)).toBe(REMOTE_ZOOM_DEFAULT_PERCENT)
    expect(parseStoredZoomPercent(undefined)).toBe(REMOTE_ZOOM_DEFAULT_PERCENT)
    expect(parseStoredZoomPercent('')).toBe(REMOTE_ZOOM_DEFAULT_PERCENT)
    expect(parseStoredZoomPercent('   ')).toBe(REMOTE_ZOOM_DEFAULT_PERCENT)
    expect(parseStoredZoomPercent('abc')).toBe(REMOTE_ZOOM_DEFAULT_PERCENT)
    expect(parseStoredZoomPercent('120%')).toBe(REMOTE_ZOOM_DEFAULT_PERCENT)
    expect(parseStoredZoomPercent('1.2')).toBe(REMOTE_ZOOM_DEFAULT_PERCENT)
    expect(parseStoredZoomPercent('NaN')).toBe(REMOTE_ZOOM_DEFAULT_PERCENT)
    expect(parseStoredZoomPercent('Infinity')).toBe(REMOTE_ZOOM_DEFAULT_PERCENT)
    expect(parseStoredZoomPercent('-10')).toBe(REMOTE_ZOOM_DEFAULT_PERCENT)
    expect(parseStoredZoomPercent('0')).toBe(REMOTE_ZOOM_DEFAULT_PERCENT)
    expect(parseStoredZoomPercent('79')).toBe(REMOTE_ZOOM_DEFAULT_PERCENT)
    expect(parseStoredZoomPercent('151')).toBe(REMOTE_ZOOM_DEFAULT_PERCENT)
    expect(parseStoredZoomPercent('9999')).toBe(REMOTE_ZOOM_DEFAULT_PERCENT)
  })

  it('round-trips zoom through storage, normalizes writes, and guards storage errors', () => {
    const storage = createMemoryStorage()
    expect(readStoredZoomPercent(storage)).toBe(REMOTE_ZOOM_DEFAULT_PERCENT)

    expect(writeStoredZoomPercent(130, storage)).toBe(130)
    expect(storage.data.get(REMOTE_ZOOM_STORAGE_KEY)).toBe('130')
    expect(readStoredZoomPercent(storage)).toBe(130)

    // Writes clamp and step-snap before persisting
    expect(writeStoredZoomPercent(200, storage)).toBe(REMOTE_ZOOM_MAX_PERCENT)
    expect(storage.data.get(REMOTE_ZOOM_STORAGE_KEY)).toBe('150')
    expect(writeStoredZoomPercent(40, storage)).toBe(REMOTE_ZOOM_MIN_PERCENT)
    expect(storage.data.get(REMOTE_ZOOM_STORAGE_KEY)).toBe('80')
    expect(writeStoredZoomPercent(125, storage)).toBe(130)
    expect(storage.data.get(REMOTE_ZOOM_STORAGE_KEY)).toBe('130')

    // Throwing or unavailable storage fails safely
    const brokenStorage: StorageLike = {
      getItem: () => {
        throw new Error('SecurityError')
      },
      setItem: () => {
        throw new Error('QuotaExceededError')
      },
    }
    expect(readStoredZoomPercent(brokenStorage)).toBe(REMOTE_ZOOM_DEFAULT_PERCENT)
    expect(writeStoredZoomPercent(120, brokenStorage)).toBe(120)
    expect(readStoredZoomPercent(null)).toBe(REMOTE_ZOOM_DEFAULT_PERCENT)
    expect(writeStoredZoomPercent(120, null)).toBe(120)
  })

  it('applies zoom via CSP-safe CSSOM custom property and data attribute without throwing on null targets', () => {
    const calls: Array<[string, string]> = []
    const dataset: Record<string, string | undefined> = {}
    const el = {
      style: {
        setProperty: (prop: string, value: string) => {
          calls.push([prop, value])
        },
      },
      dataset: dataset as DOMStringMap,
    }

    expect(applyDocumentZoom(120, el)).toBe(120)
    expect(calls).toEqual([[REMOTE_ZOOM_CSS_VAR, '1.2']])
    expect(dataset.zoom).toBe('120')

    expect(applyDocumentZoom(250, el)).toBe(150)
    expect(calls.at(-1)).toEqual([REMOTE_ZOOM_CSS_VAR, '1.5'])
    expect(dataset.zoom).toBe('150')

    expect(() => applyDocumentZoom(100, null)).not.toThrow()
  })
})
