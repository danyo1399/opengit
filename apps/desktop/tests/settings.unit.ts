import { describe, expect, it } from 'vitest'
import { AUTO_FETCH_INTERVALS, DEFAULT_SETTINGS, LIVE_SERVER_PREFERRED_PORT, mergeSettings, validAutoFetchInterval } from '@shared/settings'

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

describe('Live Server preferred-port setting', () => {
  it('defaults to ephemeral ports (false) and shares port 5500 as the preferred starting port', () => {
    expect(DEFAULT_SETTINGS.liveServerUsePreferredPort).toBe(false)
    expect(LIVE_SERVER_PREFERRED_PORT).toBe(5500)
  })

  it('mergeSettings toggles the flag and preserves the current value when omitted or invalid', () => {
    const enabled = mergeSettings(DEFAULT_SETTINGS, { liveServerUsePreferredPort: true })
    expect(enabled.liveServerUsePreferredPort).toBe(true)

    const preserved = mergeSettings(enabled, { wordDiff: false })
    expect(preserved.liveServerUsePreferredPort).toBe(true)

    const invalid = mergeSettings(enabled, { liveServerUsePreferredPort: 'yes' as unknown as boolean })
    expect(invalid.liveServerUsePreferredPort).toBe(true)

    const disabled = mergeSettings(enabled, { liveServerUsePreferredPort: false })
    expect(disabled.liveServerUsePreferredPort).toBe(false)
  })
})