import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  MESSAGE_POPOVER_CLOSE_DELAY,
  MESSAGE_POPOVER_DELAY,
  POPOVER_EDGE,
  POPOVER_GAP,
  POPOVER_MAX_HEIGHT,
  createMessageHoverController,
  positionCommitMessagePopover,
} from '@renderer/components/graph/graphMessagePopover'

describe('positionCommitMessagePopover', () => {
  it('places the popover below the row aligned to the message column by default', () => {
    const result = positionCommitMessagePopover(
      { left: 260, top: 100, bottom: 130 },
      320,
      { width: 420, height: 140 },
      { width: 1200, height: 800 },
    )
    expect(result).toEqual({
      left: 260,
      top: 130 + POPOVER_GAP,
      maxHeight: POPOVER_MAX_HEIGHT - 2,
      placement: 'below',
    })
  })

  it('shifts horizontally toward a far-right pointer so moving vertically reaches the popover', () => {
    const result = positionCommitMessagePopover(
      { left: 260, top: 100, bottom: 130 },
      780,
      { width: 320, height: 120 },
      { width: 1200, height: 800 },
    )
    expect(result.left).toBe(780 - 160)
    expect(780).toBeGreaterThanOrEqual(result.left)
    expect(780).toBeLessThanOrEqual(result.left + 320)
  })

  it('clamps left and right edges inside the viewport', () => {
    const rightClamped = positionCommitMessagePopover(
      { left: 900, top: 100, bottom: 130 },
      1180,
      { width: 400, height: 100 },
      { width: 1200, height: 800 },
    )
    expect(rightClamped.left).toBe(1200 - POPOVER_EDGE - 400)

    const leftClamped = positionCommitMessagePopover(
      { left: 20, top: 100, bottom: 130 },
      10,
      { width: 400, height: 100 },
      { width: 1200, height: 800 },
    )
    expect(leftClamped.left).toBe(POPOVER_EDGE)
  })

  it('flips above the row when there is not enough room below', () => {
    const result = positionCommitMessagePopover(
      { left: 260, top: 680, bottom: 710 },
      320,
      { width: 400, height: 160 },
      { width: 1200, height: 760 },
    )
    expect(result.placement).toBe('above')
    expect(result.top).toBe(680 - POPOVER_GAP - 160)
  })

  it('caps maxHeight to the available space on short viewports', () => {
    const result = positionCommitMessagePopover(
      { left: 260, top: 200, bottom: 230 },
      320,
      { width: 400, height: 500 },
      { width: 1200, height: 420 },
    )
    expect(result.placement).toBe('above')
    const spaceAbove = 200 - POPOVER_GAP - POPOVER_EDGE
    expect(result.maxHeight).toBe(spaceAbove - 2)
    expect(result.top).toBe(POPOVER_EDGE)
  })
})

describe('createMessageHoverController', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('opens only after dwelling still for 1000ms', () => {
    vi.useFakeTimers()
    const onOpen = vi.fn()
    const onClose = vi.fn()
    const controller = createMessageHoverController({ onOpen, onClose })

    controller.pointerMove('s05', 300, 120, { sha: 's05' })
    vi.advanceTimersByTime(MESSAGE_POPOVER_DELAY - 1)
    expect(onOpen).not.toHaveBeenCalled()

    vi.advanceTimersByTime(1)
    expect(onOpen).toHaveBeenCalledTimes(1)
    expect(onOpen).toHaveBeenCalledWith({ sha: 's05' })
  })

  it('resets the 1000ms timer when the pointer moves to new coordinates', () => {
    vi.useFakeTimers()
    const onOpen = vi.fn()
    const controller = createMessageHoverController({ onOpen, onClose: vi.fn() })

    controller.pointerMove('s05', 300, 120, { sha: 's05', step: 1 })
    vi.advanceTimersByTime(700)
    controller.pointerMove('s05', 305, 120, { sha: 's05', step: 2 })
    vi.advanceTimersByTime(700)
    expect(onOpen).not.toHaveBeenCalled()

    vi.advanceTimersByTime(300)
    expect(onOpen).toHaveBeenCalledTimes(1)
    expect(onOpen).toHaveBeenCalledWith({ sha: 's05', step: 2 })
  })

  it('ignores duplicate pointerMove events with identical coordinates', () => {
    vi.useFakeTimers()
    const onOpen = vi.fn()
    const controller = createMessageHoverController({ onOpen, onClose: vi.fn() })

    controller.pointerMove('s05', 300, 120, { sha: 's05' })
    vi.advanceTimersByTime(600)
    controller.pointerMove('s05', 300, 120, { sha: 's05' })
    vi.advanceTimersByTime(400)
    expect(onOpen).toHaveBeenCalledTimes(1)
  })

  it('cancels a pending open when moving off commit messages or leaving the trigger', () => {
    vi.useFakeTimers()
    const onOpen = vi.fn()
    const controller = createMessageHoverController({ onOpen, onClose: vi.fn() })

    controller.pointerMove('s05', 300, 120, { sha: 's05' })
    vi.advanceTimersByTime(600)
    controller.pointerMove(null, 100, 120, null)
    vi.advanceTimersByTime(MESSAGE_POPOVER_DELAY)
    expect(onOpen).not.toHaveBeenCalled()

    controller.pointerMove('s05', 300, 120, { sha: 's05' })
    vi.advanceTimersByTime(600)
    controller.pointerLeaveTrigger(false)
    vi.advanceTimersByTime(MESSAGE_POPOVER_DELAY)
    expect(onOpen).not.toHaveBeenCalled()
  })

  it('stays open while moving within the open message and while hovering inside the popover', () => {
    vi.useFakeTimers()
    const onOpen = vi.fn()
    const onClose = vi.fn()
    const controller = createMessageHoverController({ onOpen, onClose })

    controller.pointerMove('s05', 300, 120, { sha: 's05' })
    vi.advanceTimersByTime(MESSAGE_POPOVER_DELAY)
    expect(onOpen).toHaveBeenCalledTimes(1)

    // Moving within the same open message keeps it open without re-triggering onOpen.
    controller.pointerMove('s05', 340, 122, { sha: 's05' })
    vi.advanceTimersByTime(MESSAGE_POPOVER_DELAY)
    expect(onOpen).toHaveBeenCalledTimes(1)
    expect(onClose).not.toHaveBeenCalled()

    // Moving across the gap into the popover keeps it open.
    controller.pointerLeaveTrigger(false)
    vi.advanceTimersByTime(MESSAGE_POPOVER_CLOSE_DELAY - 50)
    controller.pointerEnterPopover()
    vi.advanceTimersByTime(500)
    expect(onClose).not.toHaveBeenCalled()

    // Leaving the popover closes it after the grace delay.
    controller.pointerLeavePopover(false)
    vi.advanceTimersByTime(MESSAGE_POPOVER_CLOSE_DELAY - 1)
    expect(onClose).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('closes immediately when moving to another commit message and starts a fresh 1000ms timer', () => {
    vi.useFakeTimers()
    const onOpen = vi.fn()
    const onClose = vi.fn()
    const controller = createMessageHoverController({ onOpen, onClose })

    controller.pointerMove('s05', 300, 120, { sha: 's05' })
    vi.advanceTimersByTime(MESSAGE_POPOVER_DELAY)
    expect(onOpen).toHaveBeenCalledTimes(1)

    controller.pointerMove('s04', 300, 150, { sha: 's04' })
    expect(onClose).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(MESSAGE_POPOVER_DELAY - 1)
    expect(onOpen).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(1)
    expect(onOpen).toHaveBeenCalledTimes(2)
    expect(onOpen).toHaveBeenLastCalledWith({ sha: 's04' })
  })

  it('dismisses immediately and cancels any pending timer', () => {
    vi.useFakeTimers()
    const onOpen = vi.fn()
    const onClose = vi.fn()
    const controller = createMessageHoverController({ onOpen, onClose })

    controller.pointerMove('s05', 300, 120, { sha: 's05' })
    vi.advanceTimersByTime(500)
    controller.dismiss()
    vi.advanceTimersByTime(MESSAGE_POPOVER_DELAY)
    expect(onOpen).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()

    controller.pointerMove('s05', 300, 120, { sha: 's05' })
    vi.advanceTimersByTime(MESSAGE_POPOVER_DELAY)
    expect(onOpen).toHaveBeenCalledTimes(1)
    controller.dismiss()
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('stays closed if onOpen returns false', () => {
    vi.useFakeTimers()
    const onOpen = vi.fn(() => false)
    const onClose = vi.fn()
    const controller = createMessageHoverController({ onOpen, onClose })

    controller.pointerMove('s05', 300, 120, { sha: 's05' })
    vi.advanceTimersByTime(MESSAGE_POPOVER_DELAY)
    expect(onOpen).toHaveBeenCalledTimes(1)

    controller.pointerLeaveTrigger(false)
    vi.advanceTimersByTime(MESSAGE_POPOVER_CLOSE_DELAY)
    expect(onClose).not.toHaveBeenCalled()
  })
})
