/**
 * Frame-throttled transcript auto-scroll controller and React hook.
 *
 * Keeps the transcript pinned to the bottom while streaming without forcing
 * synchronous layout on every token:
 * - Coalesces multiple updates in the same animation frame into one rAF callback.
 * - Reads `scrollHeight` and `clientHeight` before writing `scrollTop`, and
 *   tracks `lastScrollTop` without a post-write `scrollTop` read-back.
 * - Skips layout reads entirely while the user has scrolled up during streaming,
 *   only re-checking bottom proximity on explicit layout-changing updates.
 */
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'

export interface ScrollableElementLike {
  scrollTop: number
  readonly scrollHeight: number
  readonly clientHeight: number
}

export interface AutoScrollScheduler {
  requestFrame: (callback: () => void) => number
  cancelFrame: (id: number) => void
}

export interface AutoScrollSnapshot {
  scrollTop: number
  pinned: boolean
}

export interface AutoScrollController {
  isPinned: () => boolean
  setPinned: (next: boolean) => void
  /** Coalesce a bottom-scroll onto the next animation frame. */
  scheduleScroll: (options?: { checkIfUnpinned?: boolean }) => void
  /** Immediately pin and scroll to bottom (e.g. "Scroll to latest" click or send). */
  scrollToBottom: () => void
  /** Restore a saved scroll position and pinned state (e.g. after remounting the scroller). */
  restore: (snapshot: AutoScrollSnapshot) => void
  /** Preserve the current viewport position after older items are prepended above it. */
  adjustForPrepend: (scrollHeightBefore: number, scrollTopBefore: number) => void
  /** Shift scrollTop by an exact pixel delta (e.g. from an anchored top item's viewport shift) while unpinned. */
  adjustScrollByDelta: (delta: number) => void
  handleScroll: () => void
  handleWheel: (deltaY: number) => void
  dispose: () => void
}

const DEFAULT_SCHEDULER: AutoScrollScheduler = {
  requestFrame: (callback) =>
    typeof globalThis.requestAnimationFrame === 'function'
      ? globalThis.requestAnimationFrame(callback)
      : (callback(), 0),
  cancelFrame: (id) => {
    if (typeof globalThis.cancelAnimationFrame === 'function') globalThis.cancelAnimationFrame(id)
  },
}

/**
 * Pure auto-scroll controller usable in both browser hooks and Node unit tests.
 */
export function createAutoScrollController(options: {
  getElement: () => ScrollableElementLike | null
  onPinnedChange: (pinned: boolean) => void
  scheduler?: AutoScrollScheduler
}): AutoScrollController {
  const scheduler = options.scheduler ?? DEFAULT_SCHEDULER
  let pinned = true
  let lastScrollTop = 0
  let frameId: number | null = null
  let pendingCheckUnpinned = false

  const setPinned = (next: boolean) => {
    if (pinned === next) return
    pinned = next
    options.onPinnedChange(next)
  }

  const cancelPendingFrame = () => {
    if (frameId !== null) {
      scheduler.cancelFrame(frameId)
      frameId = null
    }
    pendingCheckUnpinned = false
  }

  /** Read dimensions before writing `scrollTop` so there is no post-write layout read-back. */
  const scrollElementToBottom = (el: ScrollableElementLike) => {
    const scrollHeight = el.scrollHeight
    const clientHeight = el.clientHeight
    el.scrollTop = scrollHeight
    // Subtract 2px tolerance so subpixel DPR rounding between integer scrollHeight/clientHeight
    // and floating-point scrollTop never produces a spurious negative delta in handleScroll.
    lastScrollTop = Math.max(0, scrollHeight - clientHeight - 2)
  }

  const flush = () => {
    frameId = null
    const checkUnpinned = pendingCheckUnpinned
    pendingCheckUnpinned = false
    const el = options.getElement()
    if (!el) return
    if (pinned) {
      scrollElementToBottom(el)
      return
    }
    if (checkUnpinned) {
      const scrollHeight = el.scrollHeight
      const scrollTop = el.scrollTop
      const clientHeight = el.clientHeight
      if (scrollHeight - scrollTop - clientHeight <= 4) {
        setPinned(true)
        lastScrollTop = scrollTop
      }
    }
  }

  return {
    isPinned: () => pinned,
    setPinned,

    scheduleScroll(scheduleOptions) {
      const checkIfUnpinned = Boolean(scheduleOptions?.checkIfUnpinned)
      if (!pinned && !checkIfUnpinned) return
      if (checkIfUnpinned) pendingCheckUnpinned = true
      if (frameId !== null) return
      frameId = scheduler.requestFrame(flush)
    },

    scrollToBottom() {
      cancelPendingFrame()
      setPinned(true)
      const el = options.getElement()
      if (!el) return
      scrollElementToBottom(el)
    },

    restore(snapshot) {
      cancelPendingFrame()
      const el = options.getElement()
      if (snapshot.pinned) {
        setPinned(true)
        if (!el) return
        scrollElementToBottom(el)
        return
      }
      if (!el) {
        setPinned(false)
        return
      }
      const scrollHeight = el.scrollHeight
      const clientHeight = el.clientHeight
      const maxScroll = Math.max(0, scrollHeight - clientHeight)
      const rawScrollTop = Number.isNaN(snapshot.scrollTop) ? 0 : snapshot.scrollTop
      const targetScrollTop = Math.max(0, Math.min(rawScrollTop, maxScroll))
      const atBottom = maxScroll - targetScrollTop <= 4
      el.scrollTop = targetScrollTop
      lastScrollTop = atBottom ? Math.max(0, targetScrollTop - 2) : targetScrollTop
      setPinned(atBottom)
    },

    adjustForPrepend(scrollHeightBefore, scrollTopBefore) {
      cancelPendingFrame()
      const el = options.getElement()
      if (!el) {
        setPinned(false)
        return
      }
      const scrollHeightAfter = el.scrollHeight
      const clientHeight = el.clientHeight
      const delta = Math.max(0, scrollHeightAfter - scrollHeightBefore)
      const maxScroll = Math.max(0, scrollHeightAfter - clientHeight)
      const baseTop = Number.isFinite(scrollTopBefore) ? Math.max(0, scrollTopBefore) : 0
      const targetScrollTop = Math.max(0, Math.min(baseTop + delta, maxScroll))
      el.scrollTop = targetScrollTop
      lastScrollTop = targetScrollTop
      setPinned(false)
    },

    adjustScrollByDelta(delta) {
      cancelPendingFrame()
      const el = options.getElement()
      if (!el) {
        setPinned(false)
        return
      }
      const scrollHeight = el.scrollHeight
      const clientHeight = el.clientHeight
      const maxScroll = Math.max(0, scrollHeight - clientHeight)
      const safeDelta = Number.isFinite(delta) ? delta : 0
      const targetScrollTop = Math.max(0, Math.min(el.scrollTop + safeDelta, maxScroll))
      el.scrollTop = targetScrollTop
      lastScrollTop = targetScrollTop
      setPinned(false)
    },

    handleScroll() {
      const el = options.getElement()
      if (!el) return
      const scrollHeight = el.scrollHeight
      const scrollTop = el.scrollTop
      const clientHeight = el.clientHeight
      const distance = scrollHeight - scrollTop - clientHeight
      const delta = scrollTop - lastScrollTop
      lastScrollTop = scrollTop
      if (delta < -1 && distance > 4) setPinned(false)
      else if (delta > 0 && distance <= 24) setPinned(true)
      else if (distance <= 4) setPinned(true)
    },

    handleWheel(deltaY) {
      const el = options.getElement()
      if (!el || el.scrollHeight <= el.clientHeight) return
      if (deltaY < 0) setPinned(false)
    },

    dispose() {
      cancelPendingFrame()
    },
  }
}

/** React hook wrapping `createAutoScrollController` for a transcript scroller ref. */
export function useTranscriptAutoScroll(scrollerRef: RefObject<HTMLDivElement | null>) {
  const [pinned, setPinnedState] = useState(true)
  const controllerRef = useRef<AutoScrollController | null>(null)
  if (controllerRef.current === null) {
    controllerRef.current = createAutoScrollController({
      getElement: () => scrollerRef.current,
      onPinnedChange: setPinnedState,
    })
  }
  const controller = controllerRef.current

  useEffect(() => () => controller.dispose(), [controller])

  const isPinned = useCallback(() => controller.isPinned(), [controller])
  const setPinned = useCallback((next: boolean) => controller.setPinned(next), [controller])
  const scheduleScroll = useCallback(
    (options?: { checkIfUnpinned?: boolean }) => controller.scheduleScroll(options),
    [controller],
  )
  const scrollToBottom = useCallback(() => controller.scrollToBottom(), [controller])
  const restore = useCallback((snapshot: AutoScrollSnapshot) => controller.restore(snapshot), [controller])
  const adjustForPrepend = useCallback(
    (scrollHeightBefore: number, scrollTopBefore: number) =>
      controller.adjustForPrepend(scrollHeightBefore, scrollTopBefore),
    [controller],
  )
  const adjustScrollByDelta = useCallback(
    (delta: number) => controller.adjustScrollByDelta(delta),
    [controller],
  )
  const handleScroll = useCallback(() => controller.handleScroll(), [controller])
  const handleWheel = useCallback((deltaY: number) => controller.handleWheel(deltaY), [controller])

  return {
    pinned,
    isPinned,
    setPinned,
    scheduleScroll,
    scrollToBottom,
    restore,
    adjustForPrepend,
    adjustScrollByDelta,
    handleScroll,
    handleWheel,
  }
}
