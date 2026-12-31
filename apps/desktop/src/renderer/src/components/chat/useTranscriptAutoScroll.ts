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
 * - Tracks user scroll intent (touch/pointer/wheel/keyboard), clamps scroll
 *   geometry against iOS Safari rubber-band overscroll, suppresses layout- and
 *   virtualizer-induced scroll clamping while pinned, and re-anchors on
 *   scroller viewport (`clientHeight`) resizes.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'

export interface ScrollableElementLike {
  scrollTop: number
  readonly scrollHeight: number
  readonly clientHeight: number
}

export interface AutoScrollScheduler {
  requestFrame: (callback: () => void) => number
  cancelFrame: (id: number) => void
  now?: () => number
}

export interface AutoScrollSnapshot {
  scrollTop: number
  pinned: boolean
}

export interface AutoScrollDiagnostics {
  pinned: boolean
  unpinCount: number
  repinCount: number
  suppressedScrollCount: number
  programmaticScrollCount: number
  layoutClampCount: number
  bounceSuppressedCount: number
  viewportResizeScrollCount: number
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
  /** Record a layout/spacer/height transition while pinned so WebKit clamp scroll events do not falsely unpin. */
  notifyLayoutChange: (options?: { mayHaveClamped?: boolean }) => void
  /**
   * Synchronously preserve the current scroll position after a user-initiated
   * layout toggle (e.g. Show more / Show less): cancel pending bottom-scroll or
   * settle frames, clear active layout-sync grace suppression, record the
   * updated scroll geometry, and reconcile `pinned` strictly from actual bottom
   * proximity without writing `scrollTop`.
   */
  preserveScrollAfterLayout: () => void
  /** Notify that the scroller viewport (`clientHeight`) resized (e.g. keyboard open/close, composer growth). */
  notifyViewportResize: () => void
  handleScroll: () => void
  handleWheel: (deltaY: number) => void
  handleTouchStart: (clientY: number) => void
  handleTouchMove: (clientY: number) => void
  handleTouchEnd: () => void
  handlePointerDown: () => void
  handlePointerUp: () => void
  handleKeyDown: (key: string, shiftKey?: boolean) => void
  getDiagnostics: () => AutoScrollDiagnostics
  dispose: () => void
}

const AT_BOTTOM_EPSILON = 4
const BOTTOM_OVERSCROLL_THRESHOLD_PX = 4
const REPIN_SCROLL_DOWN_THRESHOLD = 24
const ZOOM_ROUNDING_TOLERANCE = 6
const LAYOUT_SYNC_GRACE_MS = 220
const TOUCH_MOMENTUM_WINDOW_MS = 1200
const TOUCH_MOMENTUM_EXTEND_MS = 400
const BOUNCE_GRACE_MS = 650
const KEYBOARD_SCROLL_INTENT_MS = 450
const TOUCH_DIRECTION_THRESHOLD_PX = 4

const DEFAULT_SCHEDULER: AutoScrollScheduler = {
  requestFrame: (callback) =>
    typeof globalThis.requestAnimationFrame === 'function'
      ? globalThis.requestAnimationFrame(callback)
      : (callback(), 0),
  cancelFrame: (id) => {
    if (typeof globalThis.cancelAnimationFrame === 'function') globalThis.cancelAnimationFrame(id)
  },
  now: () => (typeof globalThis.performance?.now === 'function' ? globalThis.performance.now() : Date.now()),
}

function clampScrollTopValue(scrollTop: number, maxScroll: number): number {
  if (!Number.isFinite(scrollTop)) return 0
  return Math.max(0, Math.min(scrollTop, maxScroll))
}

/**
 * Pure auto-scroll controller usable in both browser hooks and Node unit tests.
 */
export function createAutoScrollController(options: {
  getElement: () => ScrollableElementLike | null
  onPinnedChange: (pinned: boolean) => void
  scheduler?: AutoScrollScheduler
  /** Optional bounded follow-up settle frames after bottom writes for async WebKit UIScrollView settle. */
  followUpSettleFrames?: number
}): AutoScrollController {
  const scheduler = options.scheduler ?? DEFAULT_SCHEDULER
  const followUpSettleFrames = Math.max(0, Math.min(2, options.followUpSettleFrames ?? 0))
  const getNow = () =>
    scheduler.now
      ? scheduler.now()
      : typeof globalThis.performance?.now === 'function'
        ? globalThis.performance.now()
        : Date.now()

  let pinned = true
  let lastScrollTop = 0
  let lastScrollHeight = 0
  let lastClientHeight = 0
  let lastMaxScroll = 0
  let hasTrackedGeometry = false

  let frameId: number | null = null
  let settleFrameId: number | null = null
  let settleRetriesLeft = 0
  let pendingCheckUnpinned = false

  // Programmatic / layout-change tracking (prevents false unpinning on content collapse,
  // virtualizer range/spacer clamping, viewport resize, and Safari async scroll lag).
  let layoutSyncActive = false
  let layoutSyncExpiresAt = 0
  const recentPinnedCeilings: Array<{ value: number; expiresAt: number }> = []

  // iOS elastic rubber-band bottom overscroll tracking.
  let bottomBounceGraceUntil = 0

  // Genuine user scroll intent tracking.
  let touchActive = false
  let touchStartY = 0
  let lastTouchY = 0
  let touchDirection: 'none' | 'up' | 'down' = 'none'
  let pointerActive = false
  let userUpwardIntentUntil = 0

  const diagnostics: AutoScrollDiagnostics = {
    pinned: true,
    unpinCount: 0,
    repinCount: 0,
    suppressedScrollCount: 0,
    programmaticScrollCount: 0,
    layoutClampCount: 0,
    bounceSuppressedCount: 0,
    viewportResizeScrollCount: 0,
  }

  const cancelSettleFrame = () => {
    if (settleFrameId !== null) {
      scheduler.cancelFrame(settleFrameId)
      settleFrameId = null
    }
    settleRetriesLeft = 0
  }

  const cancelPendingFrame = () => {
    if (frameId !== null) {
      scheduler.cancelFrame(frameId)
      frameId = null
    }
    pendingCheckUnpinned = false
    cancelSettleFrame()
  }

  const clearLayoutSuppression = () => {
    layoutSyncActive = false
    layoutSyncExpiresAt = 0
    recentPinnedCeilings.length = 0
  }

  const recordPinnedCeiling = (value: number, now: number) => {
    if (!Number.isFinite(value) || value <= 0.5) return
    const safeValue = Math.max(0, value)
    const expiresAt = now + LAYOUT_SYNC_GRACE_MS
    // Prune expired entries and deduplicate near-identical ceilings.
    let writeIdx = 0
    for (let i = 0; i < recentPinnedCeilings.length; i++) {
      const entry = recentPinnedCeilings[i]
      if (entry.expiresAt < now) continue
      if (Math.abs(entry.value - safeValue) <= 1) continue
      recentPinnedCeilings[writeIdx++] = entry
    }
    recentPinnedCeilings.length = writeIdx
    recentPinnedCeilings.push({ value: safeValue, expiresAt })
    if (recentPinnedCeilings.length > 16) {
      recentPinnedCeilings.splice(0, recentPinnedCeilings.length - 16)
    }
  }

  const matchesRecentPinnedCeiling = (clampedScrollTop: number, now: number): boolean => {
    let matched = false
    let writeIdx = 0
    for (let i = 0; i < recentPinnedCeilings.length; i++) {
      const entry = recentPinnedCeilings[i]
      if (entry.expiresAt < now) continue
      recentPinnedCeilings[writeIdx++] = entry
      if (Math.abs(clampedScrollTop - entry.value) <= ZOOM_ROUNDING_TOLERANCE) {
        matched = true
      }
    }
    recentPinnedCeilings.length = writeIdx
    return matched
  }

  const clearUserUpwardIntent = () => {
    userUpwardIntentUntil = 0
    if (touchDirection === 'up') {
      touchDirection = 'none'
    }
  }

  const hasActiveUserUpwardIntent = (now: number): boolean => {
    if (touchActive && touchDirection === 'up') return true
    if (pointerActive) return true
    return now <= userUpwardIntentUntil
  }

  const setPinned = (next: boolean) => {
    if (pinned === next) return
    pinned = next
    diagnostics.pinned = next
    if (next) {
      diagnostics.repinCount++
      clearUserUpwardIntent()
    } else {
      diagnostics.unpinCount++
      cancelSettleFrame()
      clearLayoutSuppression()
    }
    options.onPinnedChange(next)
  }

  const recordGeometry = (
    scrollHeight: number,
    clientHeight: number,
    clampedScrollTop: number,
  ) => {
    const maxScroll = Math.max(0, scrollHeight - clientHeight)
    lastScrollHeight = scrollHeight
    lastClientHeight = clientHeight
    lastMaxScroll = maxScroll
    lastScrollTop = clampedScrollTop
    hasTrackedGeometry = true
  }

  const activateLayoutWindow = (now: number) => {
    layoutSyncActive = true
    layoutSyncExpiresAt = Math.max(layoutSyncExpiresAt, now + LAYOUT_SYNC_GRACE_MS)
  }

  const scheduleBottomSyncInternal = () => {
    if (!pinned) return
    activateLayoutWindow(getNow())
    if (frameId !== null) return
    cancelSettleFrame()
    frameId = scheduler.requestFrame(flush)
  }

  /** Read dimensions before writing `scrollTop` so there is no post-write layout read-back. */
  const scrollElementToBottom = (el: ScrollableElementLike) => {
    const now = getNow()
    const scrollHeight = el.scrollHeight
    const clientHeight = el.clientHeight
    const maxScroll = Math.max(0, scrollHeight - clientHeight)
    el.scrollTop = scrollHeight
    recordGeometry(scrollHeight, clientHeight, maxScroll)
    recordPinnedCeiling(maxScroll, now)
    activateLayoutWindow(now)
    diagnostics.programmaticScrollCount++
  }

  const scheduleSettleCheck = (retries: number) => {
    if (retries <= 0 || !pinned) return
    cancelSettleFrame()
    settleRetriesLeft = retries
    settleFrameId = scheduler.requestFrame(settleFlush)
  }

  const settleFlush = () => {
    settleFrameId = null
    const retriesRemaining = settleRetriesLeft
    settleRetriesLeft = 0
    if (!pinned) {
      clearLayoutSuppression()
      return
    }
    const now = getNow()
    if (hasActiveUserUpwardIntent(now)) {
      clearLayoutSuppression()
      return
    }
    const el = options.getElement()
    if (!el) {
      layoutSyncActive = false
      return
    }
    const scrollHeight = el.scrollHeight
    const clientHeight = el.clientHeight
    const rawScrollTop = el.scrollTop
    const maxScroll = Math.max(0, scrollHeight - clientHeight)
    const clampedScrollTop = clampScrollTopValue(rawScrollTop, maxScroll)
    const geometryChanged =
      !hasTrackedGeometry ||
      Math.abs(scrollHeight - lastScrollHeight) > 0.5 ||
      Math.abs(clientHeight - lastClientHeight) > 0.5
    const maxScrollDidNotShrink = !hasTrackedGeometry || maxScroll >= lastMaxScroll - 0.5

    // If maxScroll did not shrink and scrollTop moved significantly upward (not matching any
    // recent pinned ceiling or rubber-band bounce) before WebKit dispatched its async `scroll`
    // event, unpin instead of yanking the viewport back to the bottom.
    if (
      hasTrackedGeometry &&
      maxScrollDidNotShrink &&
      clampedScrollTop < lastScrollTop - ZOOM_ROUNDING_TOLERANCE &&
      !matchesRecentPinnedCeiling(clampedScrollTop, now) &&
      now > bottomBounceGraceUntil &&
      touchDirection !== 'down'
    ) {
      recordGeometry(scrollHeight, clientHeight, clampedScrollTop)
      setPinned(false)
      return
    }

    if (maxScroll - clampedScrollTop > 1 || geometryChanged) {
      el.scrollTop = scrollHeight
      recordGeometry(scrollHeight, clientHeight, maxScroll)
      recordPinnedCeiling(maxScroll, now)
      activateLayoutWindow(now)
      diagnostics.programmaticScrollCount++
      if (retriesRemaining > 1) {
        scheduleSettleCheck(retriesRemaining - 1)
      }
      return
    }

    layoutSyncActive = false
    recentPinnedCeilings.length = 0
  }

  const flush = () => {
    frameId = null
    const checkUnpinned = pendingCheckUnpinned
    pendingCheckUnpinned = false
    const el = options.getElement()
    if (!el) {
      layoutSyncActive = false
      return
    }
    if (pinned) {
      if (followUpSettleFrames > 0 && hasTrackedGeometry) {
        const now = getNow()
        const scrollHeight = el.scrollHeight
        const clientHeight = el.clientHeight
        const maxScroll = Math.max(0, scrollHeight - clientHeight)
        const maxScrollDidNotShrink = maxScroll >= lastMaxScroll - 0.5
        if (maxScrollDidNotShrink) {
          const clampedScrollTop = clampScrollTopValue(el.scrollTop, maxScroll)
          if (
            clampedScrollTop < lastScrollTop - ZOOM_ROUNDING_TOLERANCE &&
            !matchesRecentPinnedCeiling(clampedScrollTop, now) &&
            now > bottomBounceGraceUntil &&
            touchDirection !== 'down'
          ) {
            recordGeometry(scrollHeight, clientHeight, clampedScrollTop)
            setPinned(false)
            return
          }
        }
      }
      scrollElementToBottom(el)
      if (followUpSettleFrames > 0) {
        scheduleSettleCheck(followUpSettleFrames)
      }
      return
    }
    if (checkUnpinned) {
      const scrollHeight = el.scrollHeight
      const clientHeight = el.clientHeight
      const maxScroll = Math.max(0, scrollHeight - clientHeight)
      const clampedScrollTop = clampScrollTopValue(el.scrollTop, maxScroll)
      if (maxScroll - clampedScrollTop <= AT_BOTTOM_EPSILON) {
        recordGeometry(scrollHeight, clientHeight, clampedScrollTop)
        setPinned(true)
      }
    }
  }

  return {
    isPinned: () => pinned,
    setPinned,

    scheduleScroll(scheduleOptions) {
      const checkIfUnpinned = Boolean(scheduleOptions?.checkIfUnpinned)
      if (!pinned && !checkIfUnpinned) return
      if (pinned) {
        activateLayoutWindow(getNow())
      }
      if (checkIfUnpinned) pendingCheckUnpinned = true
      if (frameId !== null) return
      cancelSettleFrame()
      frameId = scheduler.requestFrame(flush)
    },

    scrollToBottom() {
      cancelPendingFrame()
      clearUserUpwardIntent()
      bottomBounceGraceUntil = 0
      setPinned(true)
      const el = options.getElement()
      if (!el) return
      scrollElementToBottom(el)
    },

    restore(snapshot) {
      cancelPendingFrame()
      clearUserUpwardIntent()
      bottomBounceGraceUntil = 0
      const el = options.getElement()
      if (snapshot.pinned) {
        setPinned(true)
        if (!el) return
        scrollElementToBottom(el)
        return
      }
      clearLayoutSuppression()
      if (!el) {
        setPinned(false)
        return
      }
      const scrollHeight = el.scrollHeight
      const clientHeight = el.clientHeight
      const maxScroll = Math.max(0, scrollHeight - clientHeight)
      const rawScrollTop = Number.isNaN(snapshot.scrollTop) ? 0 : snapshot.scrollTop
      const targetScrollTop = clampScrollTopValue(rawScrollTop, maxScroll)
      const atBottom = maxScroll - targetScrollTop <= AT_BOTTOM_EPSILON
      el.scrollTop = targetScrollTop
      recordGeometry(scrollHeight, clientHeight, targetScrollTop)
      if (atBottom) {
        const now = getNow()
        recordPinnedCeiling(maxScroll, now)
        activateLayoutWindow(now)
      }
      setPinned(atBottom)
    },

    adjustForPrepend(scrollHeightBefore, scrollTopBefore) {
      cancelPendingFrame()
      clearLayoutSuppression()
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
      const targetScrollTop = clampScrollTopValue(baseTop + delta, maxScroll)
      el.scrollTop = targetScrollTop
      recordGeometry(scrollHeightAfter, clientHeight, targetScrollTop)
      setPinned(false)
    },

    adjustScrollByDelta(delta) {
      cancelPendingFrame()
      clearLayoutSuppression()
      const el = options.getElement()
      if (!el) {
        setPinned(false)
        return
      }
      const scrollHeight = el.scrollHeight
      const clientHeight = el.clientHeight
      const maxScroll = Math.max(0, scrollHeight - clientHeight)
      const safeDelta = Number.isFinite(delta) ? delta : 0
      const targetScrollTop = clampScrollTopValue(el.scrollTop + safeDelta, maxScroll)
      el.scrollTop = targetScrollTop
      recordGeometry(scrollHeight, clientHeight, targetScrollTop)
      setPinned(false)
    },

    notifyLayoutChange(layoutOptions) {
      if (!pinned) return
      const now = getNow()
      activateLayoutWindow(now)
      const el = options.getElement()
      if (!el) return
      const scrollHeight = el.scrollHeight
      const clientHeight = el.clientHeight
      const maxScroll = Math.max(0, scrollHeight - clientHeight)
      recordPinnedCeiling(maxScroll, now)
      if (hasTrackedGeometry) {
        if (layoutOptions?.mayHaveClamped) {
          const clampedScrollTop = clampScrollTopValue(el.scrollTop, maxScroll)
          if (clampedScrollTop > 0.5 && clampedScrollTop < lastScrollTop - 0.5) {
            // Record the exact position the browser synchronously clamped `scrollTop` down to
            // during a React DOM commit (e.g. CollapsibleMessageBody collapsing or virtualizer
            // unmounting outgoing rows ahead of spacer update) so WebKit's queued async `scroll`
            // event for that position never falsely unpins.
            recordPinnedCeiling(clampedScrollTop, now)
          }
        }
        if (maxScroll < lastMaxScroll - 0.5) {
          lastScrollTop = Math.min(lastScrollTop, maxScroll)
        }
      }
    },

    preserveScrollAfterLayout() {
      cancelPendingFrame()
      clearLayoutSuppression()
      bottomBounceGraceUntil = 0
      const el = options.getElement()
      if (!el) return
      const scrollHeight = el.scrollHeight
      const clientHeight = el.clientHeight
      const maxScroll = Math.max(0, scrollHeight - clientHeight)
      const clampedScrollTop = clampScrollTopValue(el.scrollTop, maxScroll)
      recordGeometry(scrollHeight, clientHeight, clampedScrollTop)
      const atBottom = maxScroll - clampedScrollTop <= AT_BOTTOM_EPSILON
      setPinned(atBottom)
    },

    notifyViewportResize() {
      if (!pinned) return
      diagnostics.viewportResizeScrollCount++
      this.notifyLayoutChange()
      scheduleBottomSyncInternal()
    },

    handleScroll() {
      const el = options.getElement()
      if (!el) return
      const now = getNow()
      const scrollHeight = el.scrollHeight
      const clientHeight = el.clientHeight
      const rawScrollTop = el.scrollTop
      const maxScroll = Math.max(0, scrollHeight - clientHeight)
      const clampedScrollTop = clampScrollTopValue(rawScrollTop, maxScroll)
      const distance = Math.max(0, maxScroll - clampedScrollTop)

      // Detect iOS Safari bottom elastic rubber-band overscroll (`scrollTop > maxScroll`).
      // Use a >4px threshold so normal subpixel DPR/zoom rounding (where integer
      // `scrollHeight - clientHeight` can be ~1px below fractional resting `scrollTop`)
      // never triggers false rubber-band bounce suppression.
      if (rawScrollTop > maxScroll + BOTTOM_OVERSCROLL_THRESHOLD_PX) {
        bottomBounceGraceUntil = Math.max(bottomBounceGraceUntil, now + BOUNCE_GRACE_MS)
      }

      const prevScrollTop = hasTrackedGeometry ? lastScrollTop : clampedScrollTop
      const prevMaxScroll = hasTrackedGeometry ? lastMaxScroll : maxScroll
      const prevScrollHeight = hasTrackedGeometry ? lastScrollHeight : scrollHeight
      const prevClientHeight = hasTrackedGeometry ? lastClientHeight : clientHeight
      const delta = clampedScrollTop - prevScrollTop
      const maxScrollShrank = hasTrackedGeometry && maxScroll < prevMaxScroll - 0.5
      const layoutGeometryChanged =
        hasTrackedGeometry &&
        (Math.abs(scrollHeight - prevScrollHeight) > 0.5 || Math.abs(clientHeight - prevClientHeight) > 0.5)

      recordGeometry(scrollHeight, clientHeight, clampedScrollTop)

      // At bottom within zoom/subpixel tolerance -> stay pinned / re-pin.
      if (distance <= AT_BOTTOM_EPSILON) {
        // Once the browser confirms it reached the current bottom, any earlier lower
        // ceilings are consumed/obsolete and must be pruned so a subsequent upward
        // scroll that happens to land near an old pre-growth scrollTop unpins cleanly.
        let writeIdx = 0
        for (let i = 0; i < recentPinnedCeilings.length; i++) {
          const entry = recentPinnedCeilings[i]
          if (entry.expiresAt < now) continue
          if (entry.value < clampedScrollTop - ZOOM_ROUNDING_TOLERANCE) continue
          recentPinnedCeilings[writeIdx++] = entry
        }
        recentPinnedCeilings.length = writeIdx
        if (!pinned) {
          setPinned(true)
        }
        return
      }

      // Unpinned: re-pin when the user scrolls down near the bottom.
      if (!pinned) {
        if (delta > 0 && distance <= REPIN_SCROLL_DOWN_THRESHOLD) {
          setPinned(true)
        }
        return
      }

      // --- From here: pinned === true and distance > AT_BOTTOM_EPSILON ---

      const userUpwardIntent =
        hasActiveUserUpwardIntent(now) || (touchActive && touchDirection !== 'down' && delta < -1)

      // 1. Genuine user upward scroll intent always unpins immediately.
      if (userUpwardIntent && delta < -1) {
        if (touchDirection === 'up' || now <= userUpwardIntentUntil) {
          userUpwardIntentUntil = Math.max(userUpwardIntentUntil, now + TOUCH_MOMENTUM_EXTEND_MS)
        }
        setPinned(false)
        return
      }

      // 2. Non-negative delta (content grew while scrollTop stayed put or subpixel <= 1px rounding):
      //    keep pinned and sync to the new bottom.
      if (delta >= -1) {
        if (layoutGeometryChanged) {
          scheduleBottomSyncInternal()
        }
        return
      }

      // --- From here: pinned === true, distance > AT_BOTTOM_EPSILON, delta < -1, no explicit user upward gesture ---

      // 3. iOS bottom rubber-band bounce-back (or downward touch drag) must never unpin.
      if (touchDirection === 'down' || now <= bottomBounceGraceUntil) {
        diagnostics.bounceSuppressedCount++
        diagnostics.suppressedScrollCount++
        scheduleBottomSyncInternal()
        return
      }

      // 4. Layout shrink / clamp while pinned (streaming collapse, activity unmount, keyboard close,
      //    virtualizer spacer shrink): browser clamps scrollTop to the new maxScroll (within zoom
      //    rounding tolerance), never hundreds of pixels above it.
      if (maxScrollShrank && distance <= ZOOM_ROUNDING_TOLERANCE) {
        diagnostics.layoutClampCount++
        diagnostics.suppressedScrollCount++
        recordPinnedCeiling(maxScroll, now)
        scheduleBottomSyncInternal()
        return
      }

      // 5. Recent programmatic bottom scroll or observed shrink -> regrow clamp race
      //    (e.g. delayed WebKit scroll event from an earlier programmatic bottom write,
      //    streaming collapse followed by "Show more"/append before queued scroll
      //    dispatches, or CSS zoom rounding drift after programmatic scroll write).
      const inLayoutWindow = layoutSyncActive || now <= layoutSyncExpiresAt
      if (inLayoutWindow && matchesRecentPinnedCeiling(clampedScrollTop, now)) {
        diagnostics.suppressedScrollCount++
        if (clampedScrollTop < prevMaxScroll - ZOOM_ROUNDING_TOLERANCE) {
          diagnostics.layoutClampCount++
        }
        scheduleBottomSyncInternal()
        return
      }

      // 6. Genuine upward scroll movement without any layout shrink/suppression (e.g. direct
      //    scrollTop jump, assistive scroll, or scrollbar click without prior pointer event).
      setPinned(false)
    },

    handleWheel(deltaY) {
      const el = options.getElement()
      if (!el || el.scrollHeight <= el.clientHeight) return
      const now = getNow()
      if (deltaY < 0) {
        userUpwardIntentUntil = Math.max(userUpwardIntentUntil, now + TOUCH_MOMENTUM_EXTEND_MS)
        bottomBounceGraceUntil = 0
        setPinned(false)
      } else if (deltaY > 0) {
        clearUserUpwardIntent()
      }
    },

    handleTouchStart(clientY) {
      touchActive = true
      touchStartY = clientY
      lastTouchY = clientY
      touchDirection = 'none'
    },

    handleTouchMove(clientY) {
      const now = getNow()
      if (!touchActive) {
        touchActive = true
        touchStartY = clientY
        lastTouchY = clientY
        touchDirection = 'none'
        return
      }
      const stepY = clientY - lastTouchY
      const totalY = clientY - touchStartY
      lastTouchY = clientY
      // Finger moving DOWN (positive Y) scrolls content UP toward older messages.
      if (stepY > 1 || totalY >= TOUCH_DIRECTION_THRESHOLD_PX) {
        touchDirection = 'up'
        userUpwardIntentUntil = Math.max(userUpwardIntentUntil, now + TOUCH_MOMENTUM_WINDOW_MS)
        bottomBounceGraceUntil = 0
        clearLayoutSuppression()
      } else if (stepY < -1 || totalY <= -TOUCH_DIRECTION_THRESHOLD_PX) {
        // Finger moving UP (negative Y) scrolls content DOWN toward bottom (or into bottom rubber-band).
        touchDirection = 'down'
        userUpwardIntentUntil = 0
      }
    },

    handleTouchEnd() {
      const now = getNow()
      if (touchDirection === 'up') {
        userUpwardIntentUntil = Math.max(userUpwardIntentUntil, now + TOUCH_MOMENTUM_WINDOW_MS)
      } else if (touchDirection === 'down') {
        bottomBounceGraceUntil = Math.max(bottomBounceGraceUntil, now + BOUNCE_GRACE_MS)
      }
      touchActive = false
      touchDirection = 'none'
    },

    handlePointerDown() {
      pointerActive = true
    },

    handlePointerUp() {
      pointerActive = false
    },

    handleKeyDown(key, shiftKey = false) {
      const now = getNow()
      if (
        key === 'ArrowUp' ||
        key === 'PageUp' ||
        key === 'Home' ||
        (key === ' ' && shiftKey)
      ) {
        userUpwardIntentUntil = Math.max(userUpwardIntentUntil, now + KEYBOARD_SCROLL_INTENT_MS)
        bottomBounceGraceUntil = 0
        clearLayoutSuppression()
      } else if (
        key === 'ArrowDown' ||
        key === 'PageDown' ||
        key === 'End' ||
        (key === ' ' && !shiftKey)
      ) {
        clearUserUpwardIntent()
      }
    },

    getDiagnostics: () => ({ ...diagnostics }),

    dispose() {
      cancelPendingFrame()
      touchActive = false
      pointerActive = false
      touchDirection = 'none'
    },
  }
}

export interface AutoScrollEventTargetLike {
  addEventListener: (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ) => void
  removeEventListener: (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions,
  ) => void
}

/**
 * Attach passive user-scroll-intent listeners (directional touch, primary-button
 * non-touch pointer with blur/contextmenu reset, and keyboard) to a transcript
 * scroller element and its window. Returns a cleanup function that removes all
 * registered listeners.
 */
export function bindAutoScrollElementListeners(
  el: AutoScrollEventTargetLike,
  win: AutoScrollEventTargetLike | null,
  controller: Pick<
    AutoScrollController,
    | 'handleTouchStart'
    | 'handleTouchMove'
    | 'handleTouchEnd'
    | 'handlePointerDown'
    | 'handlePointerUp'
    | 'handleKeyDown'
  >,
): () => void {
  const onTouchStart = (event: Event) => {
    const touch = (event as TouchEvent).touches?.[0]
    if (touch) controller.handleTouchStart(touch.clientY)
  }
  const onTouchMove = (event: Event) => {
    const touch = (event as TouchEvent).touches?.[0]
    if (touch) controller.handleTouchMove(touch.clientY)
  }
  const onTouchEnd = () => {
    controller.handleTouchEnd()
  }
  const onPointerDown = (event: Event) => {
    const pointerEvent = event as PointerEvent
    // Touch input is tracked with explicit direction via touchstart/touchmove/touchend
    // so downward bottom rubber-band drags are never misclassified as upward scroll intent.
    // Ignore non-primary mouse buttons (e.g. right-click context menu) so they cannot
    // latch `pointerActive` without a matching `pointerup`.
    if (pointerEvent.pointerType === 'touch') return
    if (typeof pointerEvent.button === 'number' && pointerEvent.button !== 0) return
    controller.handlePointerDown()
  }
  const onPointerUp = (event: Event) => {
    const pointerEvent = event as PointerEvent
    if (pointerEvent.pointerType === 'touch') return
    controller.handlePointerUp()
  }
  const onPointerReset = () => {
    controller.handlePointerUp()
  }
  const onKeyDown = (event: Event) => {
    const keyEvent = event as KeyboardEvent
    controller.handleKeyDown(keyEvent.key, keyEvent.shiftKey)
  }

  el.addEventListener('touchstart', onTouchStart, { passive: true })
  el.addEventListener('touchmove', onTouchMove, { passive: true })
  el.addEventListener('touchend', onTouchEnd, { passive: true })
  el.addEventListener('touchcancel', onTouchEnd, { passive: true })
  el.addEventListener('pointerdown', onPointerDown, { passive: true })
  el.addEventListener('contextmenu', onPointerReset, { passive: true })
  el.addEventListener('keydown', onKeyDown, { passive: true })
  if (win) {
    win.addEventListener('pointerup', onPointerUp, { passive: true })
    win.addEventListener('pointercancel', onPointerUp, { passive: true })
    win.addEventListener('blur', onPointerReset, { passive: true })
    win.addEventListener('contextmenu', onPointerReset, { passive: true })
  }

  return () => {
    el.removeEventListener('touchstart', onTouchStart)
    el.removeEventListener('touchmove', onTouchMove)
    el.removeEventListener('touchend', onTouchEnd)
    el.removeEventListener('touchcancel', onTouchEnd)
    el.removeEventListener('pointerdown', onPointerDown)
    el.removeEventListener('contextmenu', onPointerReset)
    el.removeEventListener('keydown', onKeyDown)
    if (win) {
      win.removeEventListener('pointerup', onPointerUp)
      win.removeEventListener('pointercancel', onPointerUp)
      win.removeEventListener('blur', onPointerReset)
      win.removeEventListener('contextmenu', onPointerReset)
    }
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
      followUpSettleFrames: 1,
    })
  }
  const controller = controllerRef.current

  const attachedElRef = useRef<HTMLDivElement | null>(null)
  const detachListenersRef = useRef<(() => void) | null>(null)

  const syncElementAttachment = useCallback(() => {
    const el = scrollerRef.current
    if (el === attachedElRef.current) return
    detachListenersRef.current?.()
    detachListenersRef.current = null
    attachedElRef.current = el
    if (!el) return

    let lastObservedClientHeight = el.clientHeight
    const unbindDomListeners = bindAutoScrollElementListeners(
      el,
      typeof window !== 'undefined' ? window : null,
      controller,
    )

    let ro: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => {
        const nextHeight = el.clientHeight
        if (nextHeight > 0 && Math.abs(nextHeight - lastObservedClientHeight) > 1) {
          lastObservedClientHeight = nextHeight
          controller.notifyViewportResize()
        }
      })
      ro.observe(el)
    }

    detachListenersRef.current = () => {
      unbindDomListeners()
      ro?.disconnect()
    }
  }, [scrollerRef, controller])

  useLayoutEffect(() => {
    syncElementAttachment()
  })

  useEffect(
    () => () => {
      detachListenersRef.current?.()
      detachListenersRef.current = null
      attachedElRef.current = null
      controller.dispose()
    },
    [controller],
  )

  const isPinned = useCallback(() => controller.isPinned(), [controller])
  const setPinned = useCallback((next: boolean) => controller.setPinned(next), [controller])
  const scheduleScroll = useCallback(
    (options?: { checkIfUnpinned?: boolean }) => {
      syncElementAttachment()
      controller.scheduleScroll(options)
    },
    [controller, syncElementAttachment],
  )
  const scrollToBottom = useCallback(() => {
    syncElementAttachment()
    controller.scrollToBottom()
  }, [controller, syncElementAttachment])
  const restore = useCallback(
    (snapshot: AutoScrollSnapshot) => {
      syncElementAttachment()
      controller.restore(snapshot)
    },
    [controller, syncElementAttachment],
  )
  const adjustForPrepend = useCallback(
    (scrollHeightBefore: number, scrollTopBefore: number) =>
      controller.adjustForPrepend(scrollHeightBefore, scrollTopBefore),
    [controller],
  )
  const adjustScrollByDelta = useCallback(
    (delta: number) => controller.adjustScrollByDelta(delta),
    [controller],
  )
  const notifyLayoutChange = useCallback(
    (layoutOptions?: { mayHaveClamped?: boolean }) => {
      syncElementAttachment()
      controller.notifyLayoutChange(layoutOptions)
    },
    [controller, syncElementAttachment],
  )
  const preserveScrollAfterLayout = useCallback(() => {
    syncElementAttachment()
    controller.preserveScrollAfterLayout()
  }, [controller, syncElementAttachment])
  const notifyViewportResize = useCallback(() => {
    syncElementAttachment()
    controller.notifyViewportResize()
  }, [controller, syncElementAttachment])
  const handleScroll = useCallback(() => {
    syncElementAttachment()
    controller.handleScroll()
  }, [controller, syncElementAttachment])
  const handleWheel = useCallback((deltaY: number) => controller.handleWheel(deltaY), [controller])
  const getDiagnostics = useCallback(() => controller.getDiagnostics(), [controller])

  return {
    pinned,
    isPinned,
    setPinned,
    scheduleScroll,
    scrollToBottom,
    restore,
    adjustForPrepend,
    adjustScrollByDelta,
    notifyLayoutChange,
    preserveScrollAfterLayout,
    notifyViewportResize,
    handleScroll,
    handleWheel,
    getDiagnostics,
  }
}
