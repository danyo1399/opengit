import { describe, expect, it } from 'vitest'
import { AUTO_FETCH_INTERVALS, DEFAULT_SETTINGS, mergeSettings, validAutoFetchInterval } from '@shared/settings'

describe('auto-fetch interval validation', () => {
  it('keeps intervals that are offered in Preferences', () => {
    for (const interval of AUTO_FETCH_INTERVALS) {
      expect(validAutoFetchInterval(interval)).toBe(interval)
    }
  })

  it('resets anything else to the default', () => {
    // The retired 5-minute choice, plus out-of-band values.
    expect(validAutoFetchInterval(5)).toBe(DEFAULT_SETTINGS.autoFetchInterval)
    expect(validAutoFetchInterval(0)).toBe(DEFAULT_SETTINGS.autoFetchInterval)
    expect(validAutoFetchInterval(-1)).toBe(DEFAULT_SETTINGS.autoFetchInterval)
    expect(validAutoFetchInterval('3')).toBe(DEFAULT_SETTINGS.autoFetchInterval)
    expect(validAutoFetchInterval(undefined)).toBe(DEFAULT_SETTINGS.autoFetchInterval)
    expect(validAutoFetchInterval(null)).toBe(DEFAULT_SETTINGS.autoFetchInterval)
  })

  it('defaults to 3 minutes', () => {
    expect(DEFAULT_SETTINGS.autoFetchInterval).toBe(3)
  })

  it('mergeSettings resets an invalid patched interval to the default', () => {
    const merged = mergeSettings(DEFAULT_SETTINGS, { autoFetchInterval: 5 })
    expect(merged.autoFetchInterval).toBe(DEFAULT_SETTINGS.autoFetchInterval)
  })

  it('mergeSettings keeps a valid patched interval', () => {
    const merged = mergeSettings(DEFAULT_SETTINGS, { autoFetchInterval: 30 })
    expect(merged.autoFetchInterval).toBe(30)
  })
})