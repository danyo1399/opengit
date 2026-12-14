import { describe, expect, it } from 'vitest'
import { shouldCollapseToolbarActions, TOOLBAR_OVERFLOW_TOLERANCE_PX } from '../src/renderer/src/shell/toolbarOverflow'

describe('shouldCollapseToolbarActions', () => {
  it('keeps actions expanded when available width fits actions within tolerance', () => {
    expect(shouldCollapseToolbarActions({ availableWidth: 320, actionsWidth: 250 })).toBe(false)
    expect(shouldCollapseToolbarActions({ availableWidth: 250, actionsWidth: 250 })).toBe(false)
    expect(
      shouldCollapseToolbarActions({
        availableWidth: 250,
        actionsWidth: 250 + TOOLBAR_OVERFLOW_TOLERANCE_PX,
      }),
    ).toBe(false)
  })

  it('collapses actions when required width exceeds available width beyond tolerance', () => {
    expect(
      shouldCollapseToolbarActions({
        availableWidth: 250,
        actionsWidth: 250 + TOOLBAR_OVERFLOW_TOLERANCE_PX + 0.1,
      }),
    ).toBe(true)
    expect(shouldCollapseToolbarActions({ availableWidth: 180, actionsWidth: 250 })).toBe(true)
  })

  it('accounts for visible progress indicator width and expands when progress clears', () => {
    expect(shouldCollapseToolbarActions({ availableWidth: 300, actionsWidth: 250, progressWidth: 0 })).toBe(false)
    expect(shouldCollapseToolbarActions({ availableWidth: 300, actionsWidth: 250, progressWidth: 40 })).toBe(false)
    expect(shouldCollapseToolbarActions({ availableWidth: 300, actionsWidth: 250, progressWidth: 60 })).toBe(true)
    // Clearing the progress indicator lets the actions expand again at the exact same available width.
    expect(shouldCollapseToolbarActions({ availableWidth: 300, actionsWidth: 250, progressWidth: 0 })).toBe(false)
  })

  it('returns false for non-positive or non-finite dimensions and ignores negative progress width', () => {
    expect(shouldCollapseToolbarActions({ availableWidth: 0, actionsWidth: 250 })).toBe(false)
    expect(shouldCollapseToolbarActions({ availableWidth: -10, actionsWidth: 250 })).toBe(false)
    expect(shouldCollapseToolbarActions({ availableWidth: 200, actionsWidth: 0 })).toBe(false)
    expect(shouldCollapseToolbarActions({ availableWidth: Number.NaN, actionsWidth: 250 })).toBe(false)
    expect(shouldCollapseToolbarActions({ availableWidth: 250, actionsWidth: Number.POSITIVE_INFINITY })).toBe(false)
    expect(shouldCollapseToolbarActions({ availableWidth: 250, actionsWidth: 245, progressWidth: -50 })).toBe(false)
    expect(shouldCollapseToolbarActions({ availableWidth: 250, actionsWidth: 260, progressWidth: -50 })).toBe(true)
  })

  it('respects a custom tolerance threshold', () => {
    expect(shouldCollapseToolbarActions({ availableWidth: 250, actionsWidth: 252, tolerancePx: 3 })).toBe(false)
    expect(shouldCollapseToolbarActions({ availableWidth: 250, actionsWidth: 254, tolerancePx: 3 })).toBe(true)
  })
})
