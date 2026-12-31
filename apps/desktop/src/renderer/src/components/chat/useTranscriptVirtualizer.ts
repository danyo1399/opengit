/**
 * React hook and CSP-safe row wrapper for dynamic-height flow-based transcript
 * virtualization. Shared across Desktop Bots, Remote Web, and Agent Chat.
 */
import {
  createContext,
  createElement,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react'
import {
  clearScopedVirtualSpacers,
  computeAnchorScrollDelta,
  createScopedSpacerState,
  DEFAULT_VIRTUAL_ITEM_HEIGHT,
  DEFAULT_VIRTUAL_MIN_OVERSCAN_ITEMS,
  DEFAULT_VIRTUAL_OVERSCAN_PX,
  EMPTY_VIRTUAL_RANGE,
  reconcileVirtualizerRender,
  selectVisibleScrollAnchor,
  syncScopedVirtualSpacers,
  TranscriptVirtualizerEngine,
  type ScopedSpacerState,
  type VirtualizerReconcileState,
  type VirtualRange,
  type VisibleAnchorCandidate,
  type VisibleScrollAnchor,
} from '@shared/transcriptVirtualizer'

export interface UseTranscriptVirtualizerOptions {
  /** Conversation/session scope key; changing it clears cached item heights. */
  scopeKey: string
  /** Ordered stable keys for all currently visible transcript entries. */
  keys: readonly string[]
  /** Scrollable container ref. */
  scrollerRef: RefObject<HTMLDivElement | null>
  /** Returns whether the transcript auto-scroll controller is currently pinned to bottom. */
  isPinned: () => boolean
  /** Schedules a frame-coalesced scroll to bottom when pinned (e.g. after tall items measure). */
  scheduleScroll?: (options?: { checkIfUnpinned?: boolean }) => void
  /** Notifies the auto-scroll controller of spacer/layout/viewport changes while pinned. */
  notifyLayoutChange?: (options?: { mayHaveClamped?: boolean }) => void
  /**
   * Synchronously reconciles auto-scroll pinned state and cancels pending
   * bottom-follow work after a user-initiated row height toggle (e.g. Show more / Show less).
   */
  preserveScrollAfterLayout?: () => void
  /** Adjusts scrollTop by a pixel delta while updating auto-scroll tracking. */
  adjustScrollByDelta: (delta: number) => void
  /** Flex gap between items in pixels (default 10). */
  gap?: number
  /** Initial height estimate for unmeasured items in pixels (default 84). */
  estimatedItemHeight?: number
  /** Pixel overscan above and below the visible viewport (default 400). */
  overscanPx?: number
  /** Minimum extra items rendered above and below the viewport (default 3). */
  minOverscanItems?: number
  /** True when viewing a detached older around-window (`hasNewer === true`). */
  detachedWindow?: boolean
  /** Incremented or toggled when the scroller remounts (e.g. sub-view return). */
  mountKey?: string | number
  /** CSS custom property prefix written on the virtualized list root `listRef.current` (default `'--og-vlist'`). */
  cssVarPrefix?: string
}

export interface UseTranscriptVirtualizerResult {
  range: VirtualRange
  listRef: RefObject<HTMLDivElement | null>
  observeItem: (key: string, el: HTMLDivElement | null) => void
  handleVirtualScroll: () => void
  scrollToIndex: (index: number, options?: { align?: 'start' | 'center' | 'end' }) => number
  syncToBottom: () => void
  syncToScrollTop: (scrollTop: number) => void
  getPrependedHeight: () => number
}

export interface VirtualRowHeightNotifyOptions {
  /**
   * When true (e.g. user-initiated Show more / Show less toggle), re-measure
   * and refresh virtualizer spacers while preserving the current viewport
   * scroll position and suppressing bottom-follow auto-scroll.
   */
  preserveScroll?: boolean
}

export type VirtualRowHeightNotifier = (options?: VirtualRowHeightNotifyOptions) => void

type ObserveItemFn = (key: string, el: HTMLDivElement | null) => void

const observeFnToRemeasure = new WeakMap<
  ObserveItemFn,
  (key: string, options?: VirtualRowHeightNotifyOptions) => void
>()
const VirtualRowHeightNotifyContext = createContext<VirtualRowHeightNotifier | null>(null)

/**
 * Allows nested dynamic-height components (such as `CollapsibleMessageBody`) to
 * synchronously notify their enclosing `VirtualTranscriptRow` when a post-mount
 * commit changes the row's height, keeping visible scroll anchors stable.
 */
export function useVirtualRowHeightNotifier(): VirtualRowHeightNotifier | null {
  return useContext(VirtualRowHeightNotifyContext)
}

/**
 * Lightweight memoized wrapper that registers an item element with the shared
 * `ResizeObserver` without adding inline styles.
 */
export const VirtualTranscriptRow = memo(function VirtualTranscriptRow({
  itemKey,
  observe,
  children,
}: {
  itemKey: string
  observe: ObserveItemFn
  children: ReactNode
}) {
  const ref = useCallback(
    (el: HTMLDivElement | null) => {
      observe(itemKey, el)
    },
    [itemKey, observe],
  )
  const notifyHeightChange = useCallback(
    (notifyOptions?: VirtualRowHeightNotifyOptions) => {
      observeFnToRemeasure.get(observe)?.(itemKey, notifyOptions)
    },
    [observe, itemKey],
  )
  return createElement(
    VirtualRowHeightNotifyContext.Provider,
    { value: notifyHeightChange },
    createElement('div', { ref, className: 'og-vlist__item', 'data-vlist-key': itemKey }, children),
  )
})

const INITIAL_VIEWPORT_HEIGHT = 640
const FALLBACK_DELTA_EPSILON = 0.75

function getScrollerZoomScale(scroller: HTMLElement): number {
  const layoutHeight = scroller.offsetHeight
  if (layoutHeight <= 0) return 1
  const rectHeight = scroller.getBoundingClientRect().height
  if (!Number.isFinite(rectHeight) || rectHeight <= 0) return 1
  const scale = rectHeight / layoutHeight
  return scale > 0.25 && scale < 4 ? scale : 1
}

function measureRowHeight(el: HTMLElement, scale: number): number {
  const rectHeight = el.getBoundingClientRect().height
  if (Number.isFinite(rectHeight) && rectHeight > 0) {
    return rectHeight / scale
  }
  return el.offsetHeight
}

function getElementContentTop(el: HTMLElement, scroller: HTMLElement, scale: number): number | null {
  const elRect = el.getBoundingClientRect()
  const scrollerRect = scroller.getBoundingClientRect()
  if (!Number.isFinite(elRect.top) || !Number.isFinite(scrollerRect.top)) return null
  return (elRect.top - scrollerRect.top) / scale + scroller.scrollTop
}

export function useTranscriptVirtualizer(
  options: UseTranscriptVirtualizerOptions,
): UseTranscriptVirtualizerResult {
  const {
    scopeKey,
    keys,
    scrollerRef,
    isPinned,
    scheduleScroll,
    notifyLayoutChange,
    preserveScrollAfterLayout,
    adjustScrollByDelta,
    gap = 10,
    estimatedItemHeight = DEFAULT_VIRTUAL_ITEM_HEIGHT,
    overscanPx = DEFAULT_VIRTUAL_OVERSCAN_PX,
    minOverscanItems = DEFAULT_VIRTUAL_MIN_OVERSCAN_ITEMS,
    detachedWindow = false,
    mountKey = 'chat',
    cssVarPrefix = '--og-vlist',
  } = options

  const engineRef = useRef<TranscriptVirtualizerEngine | null>(null)
  if (engineRef.current === null) {
    engineRef.current = new TranscriptVirtualizerEngine({ gap, estimatedItemHeight })
  }
  const engine = engineRef.current

  const listRef = useRef<HTMLDivElement | null>(null)

  const viewportHeightRef = useRef(INITIAL_VIEWPORT_HEIGHT)
  const keysRef = useRef(keys)
  keysRef.current = keys
  const isPinnedRef = useRef(isPinned)
  isPinnedRef.current = isPinned
  const scheduleScrollRef = useRef(scheduleScroll)
  scheduleScrollRef.current = scheduleScroll
  const notifyLayoutChangeRef = useRef(notifyLayoutChange)
  notifyLayoutChangeRef.current = notifyLayoutChange
  const preserveScrollAfterLayoutRef = useRef(preserveScrollAfterLayout)
  preserveScrollAfterLayoutRef.current = preserveScrollAfterLayout
  const adjustScrollByDeltaRef = useRef(adjustScrollByDelta)
  adjustScrollByDeltaRef.current = adjustScrollByDelta
  const detachedWindowRef = useRef(detachedWindow)
  detachedWindowRef.current = detachedWindow
  const pendingScrollToBottomRef = useRef(false)
  const committedRangeRef = useRef<VirtualRange>(EMPTY_VIRTUAL_RANGE)
  const committedScopeKeyRef = useRef(scopeKey)
  const committedMountKeyRef = useRef(mountKey)
  const appliedSpacersRef = useRef<ScopedSpacerState<HTMLDivElement>>(
    createScopedSpacerState<HTMLDivElement>(cssVarPrefix),
  )
  const pendingAnchorRef = useRef<VisibleScrollAnchor | null>(null)
  const newlyMountedKeysRef = useRef<Set<string>>(new Set())

  // Single shared ResizeObserver state for all currently mounted item wrappers.
  const elementToKeyRef = useRef<WeakMap<Element, string>>(new WeakMap())
  const mountedElementsRef = useRef<Map<string, HTMLDivElement>>(new Map())
  const itemObserverRef = useRef<ResizeObserver | null>(null)
  const resizeFrameRef = useRef<number | null>(null)

  const [version, setVersion] = useState(0)
  const stateRef = useRef<VirtualizerReconcileState>({
    prevScopeKey: scopeKey,
    scrollTop: 0,
    forceIncludeIndex: null,
    lastPrependedHeight: 0,
    range: EMPTY_VIRTUAL_RANGE,
    cache: null,
  })

  // Idempotent render-time reconciliation (StrictMode-safe).
  const nextRange = reconcileVirtualizerRender(engine, stateRef.current, {
    scopeKey,
    keys,
    detachedWindow,
    version,
    viewportHeight: viewportHeightRef.current,
    overscanPx,
    minOverscanItems,
    isPinned: isPinnedRef.current(),
  })

  const applySpacers = useCallback(
    (topHeight: number, bottomHeight: number) => {
      syncScopedVirtualSpacers(
        appliedSpacersRef.current,
        listRef.current,
        topHeight,
        bottomHeight,
        cssVarPrefix,
      )
    },
    [cssVarPrefix],
  )

  const getRelativeScrollTop = useCallback((scroller: HTMLElement): number => {
    const listOffsetTop = listRef.current?.offsetTop ?? 0
    return Math.max(0, scroller.scrollTop - listOffsetTop)
  }, [])

  const captureVisibleAnchor = useCallback(
    (
      scroller: HTMLElement,
      nextStartIndex: number,
      nextEndIndex: number,
    ): VisibleScrollAnchor | null => {
      const committed = committedRangeRef.current
      if (committed.endIndex < committed.startIndex) return null
      const overlapStart = Math.max(committed.startIndex, nextStartIndex)
      const overlapEnd = Math.min(committed.endIndex, nextEndIndex)
      if (overlapEnd < overlapStart) return null
      const scrollTop = scroller.scrollTop
      const viewportHeight = scroller.clientHeight || viewportHeightRef.current
      if (scrollTop <= 1 || viewportHeight <= 0) return null

      const scale = getScrollerZoomScale(scroller)
      const scrollerRect = scroller.getBoundingClientRect()
      const currentKeys = keysRef.current
      const candidates: VisibleAnchorCandidate[] = []
      for (let idx = overlapStart; idx <= overlapEnd; idx++) {
        const key = currentKeys[idx]
        if (!key) continue
        const el = mountedElementsRef.current.get(key)
        if (!el || !el.isConnected) continue
        const rect = el.getBoundingClientRect()
        candidates.push({
          key,
          index: idx,
          viewportTop: (rect.top - scrollerRect.top) / scale,
          viewportBottom: (rect.bottom - scrollerRect.top) / scale,
        })
      }
      return selectVisibleScrollAnchor({
        candidates,
        nextStartIndex,
        nextEndIndex,
        viewportHeight,
        scrollTop,
      })
    },
    [],
  )

  // Synchronously measure newly mounted rows, apply CSP-safe CSSOM spacer heights,
  // and restore the visible anchor row before paint so unmeasured tall rows entering
  // top overscan never shift visible content or fight mobile touch momentum scrolling.
  useLayoutEffect(() => {
    const scroller = scrollerRef.current
    const currentRange = stateRef.current.range
    const scopeOrMountChanged =
      committedScopeKeyRef.current !== scopeKey || committedMountKeyRef.current !== mountKey
    committedScopeKeyRef.current = scopeKey
    committedMountKeyRef.current = mountKey

    const anchor = scopeOrMountChanged ? null : pendingAnchorRef.current
    pendingAnchorRef.current = null

    const prevCommitted = committedRangeRef.current
    const rangeChanged =
      scopeOrMountChanged ||
      currentRange.startIndex !== prevCommitted.startIndex ||
      currentRange.endIndex !== prevCommitted.endIndex
    const hasNewMounts = newlyMountedKeysRef.current.size > 0
    const isPrependCommit = stateRef.current.lastPrependedHeight > 0

    if (currentRange.endIndex < currentRange.startIndex) {
      newlyMountedKeysRef.current.clear()
      committedRangeRef.current = EMPTY_VIRTUAL_RANGE
      applySpacers(0, 0)
      if (pendingScrollToBottomRef.current) {
        pendingScrollToBottomRef.current = false
        scheduleScrollRef.current?.()
      }
      return
    }

    // Apply scoped spacer heights atomically BEFORE any layout reads
    // (offsetHeight, scrollTop, getBoundingClientRect) so React's DOM commit
    // and updated spacers settle together without temporary scrollHeight
    // shrinkage clamping or pre-commit top-spacer double-counting.
    applySpacers(currentRange.topSpacerHeight, currentRange.bottomSpacerHeight)

    // Fast path: unchanged mounted window (e.g. streaming token updates) -> zero layout reads.
    if (!hasNewMounts && !rangeChanged && !anchor) {
      if (pendingScrollToBottomRef.current) {
        pendingScrollToBottomRef.current = false
        scheduleScrollRef.current?.()
      }
      return
    }

    const pinned = isPinnedRef.current()
    const scale = scroller ? getScrollerZoomScale(scroller) : 1
    const relScrollTopBefore = scroller ? getRelativeScrollTop(scroller) : stateRef.current.scrollTop

    let anyHeightChanged = false
    let unanchoredAboveDelta = 0

    if (hasNewMounts) {
      const batchEntries: Array<{ key: string; height: number }> = []
      for (const key of newlyMountedKeysRef.current) {
        const el = mountedElementsRef.current.get(key)
        if (!el || !el.isConnected) continue
        const measured = measureRowHeight(el, scale)
        if (measured > 0) {
          batchEntries.push({ key, height: measured })
        }
      }
      newlyMountedKeysRef.current.clear()

      if (batchEntries.length > 0) {
        const fallbackThreshold =
          !anchor && !pinned && !isPrependCommit && scroller && scroller.scrollTop > 1
            ? relScrollTopBefore + 2
            : undefined
        const batchResult = engine.measureItemsBatch(batchEntries, fallbackThreshold)
        anyHeightChanged = batchResult.anyChanged
        unanchoredAboveDelta = batchResult.aboveViewportDelta
      }
    }

    const effectiveRange = anyHeightChanged
      ? engine.buildRange(currentRange.startIndex, currentRange.endIndex)
      : currentRange
    stateRef.current.range = effectiveRange
    if (stateRef.current.cache) {
      stateRef.current.cache.range = effectiveRange
    }
    committedRangeRef.current = effectiveRange
    applySpacers(effectiveRange.topSpacerHeight, effectiveRange.bottomSpacerHeight)

    const shouldRestoreAnchor =
      !pinned &&
      !isPrependCommit &&
      !scopeOrMountChanged &&
      stateRef.current.forceIncludeIndex === null &&
      scroller !== null

    if (shouldRestoreAnchor) {
      let compensated = false
      if (anchor) {
        const anchorEl = mountedElementsRef.current.get(anchor.key)
        if (anchorEl && anchorEl.isConnected) {
          const contentTopAfter = getElementContentTop(anchorEl, scroller, scale)
          if (contentTopAfter !== null) {
            const layoutDelta = computeAnchorScrollDelta(
              anchor.contentTopBefore,
              contentTopAfter,
              undefined,
              anchor.scrollTopBefore !== undefined
                ? {
                    scrollTopBefore: anchor.scrollTopBefore,
                    scrollTopAfter: scroller.scrollTop,
                    maxScrollAfter: Math.max(0, scroller.scrollHeight - scroller.clientHeight),
                  }
                : undefined,
            )
            if (layoutDelta !== 0) {
              adjustScrollByDeltaRef.current(layoutDelta)
              stateRef.current.scrollTop = getRelativeScrollTop(scroller)
            }
            compensated = true
          }
        }
      }
      if (!compensated && Math.abs(unanchoredAboveDelta) > FALLBACK_DELTA_EPSILON) {
        adjustScrollByDeltaRef.current(unanchoredAboveDelta)
        stateRef.current.scrollTop = getRelativeScrollTop(scroller)
      }
    }

    if (
      pendingScrollToBottomRef.current ||
      (pinned && !detachedWindowRef.current && (anyHeightChanged || rangeChanged))
    ) {
      pendingScrollToBottomRef.current = false
      notifyLayoutChangeRef.current?.({ mayHaveClamped: rangeChanged || anyHeightChanged })
      scheduleScrollRef.current?.()
    }
  })

  useEffect(
    () => () => {
      clearScopedVirtualSpacers(appliedSpacersRef.current, listRef.current, cssVarPrefix)
    },
    [cssVarPrefix],
  )

  const recomputeFromDom = useCallback(
    (forceRenderIfRangeChanged = true) => {
      const scroller = scrollerRef.current
      if (!scroller) return
      const clientHeight = scroller.clientHeight
      if (clientHeight > 0) viewportHeightRef.current = clientHeight
      const relScrollTop = getRelativeScrollTop(scroller)
      stateRef.current.scrollTop = relScrollTop

      const anchorBottom =
        isPinnedRef.current() && !detachedWindowRef.current && stateRef.current.forceIncludeIndex === null
      const computed = engine.computeRange({
        scrollTop: relScrollTop,
        viewportHeight: viewportHeightRef.current,
        overscanPx,
        minOverscanItems,
        anchorBottom,
        forceIncludeIndex: stateRef.current.forceIncludeIndex,
      })

      const prev = stateRef.current.range
      const committed = committedRangeRef.current
      const rangeChanged =
        computed.startIndex !== prev.startIndex || computed.endIndex !== prev.endIndex
      const differsFromCommitted =
        computed.startIndex !== committed.startIndex || computed.endIndex !== committed.endIndex

      if (forceRenderIfRangeChanged && differsFromCommitted) {
        // Capture the visible anchor while the committed DOM and spacers are still
        // intact, and defer spacer mutations to the start of useLayoutEffect (before
        // any layout reads) so top spacers never grow ahead of outgoing row unmounts
        // while still preventing temporary scrollHeight shrinkage clamping on commit.
        if (!anchorBottom && stateRef.current.forceIncludeIndex === null) {
          pendingAnchorRef.current = captureVisibleAnchor(
            scroller,
            computed.startIndex,
            computed.endIndex,
          )
        } else {
          pendingAnchorRef.current = null
        }
        stateRef.current.range = computed
        stateRef.current.cache = null
        if (anchorBottom) {
          pendingScrollToBottomRef.current = true
        }
        if (rangeChanged) {
          setVersion((v) => v + 1)
        }
        return
      }

      pendingAnchorRef.current = null
      stateRef.current.range = computed
      if (stateRef.current.cache) {
        stateRef.current.cache.range = computed
      }
      applySpacers(computed.topSpacerHeight, computed.bottomSpacerHeight)

      if (anchorBottom && (rangeChanged || computed.topSpacerHeight !== prev.topSpacerHeight)) {
        scheduleScrollRef.current?.()
      }
    },
    [
      applySpacers,
      captureVisibleAnchor,
      engine,
      getRelativeScrollTop,
      minOverscanItems,
      overscanPx,
      scrollerRef,
    ],
  )

  // Track scroller viewport size changes and measure initial viewport height on mount/remount.
  useLayoutEffect(() => {
    const scroller = scrollerRef.current
    if (!scroller) return
    const clientHeight = scroller.clientHeight
    if (clientHeight > 0) {
      viewportHeightRef.current = clientHeight
    }
    recomputeFromDom(true)
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => {
      const el = scrollerRef.current
      if (!el) return
      const nextHeight = el.clientHeight
      if (nextHeight > 0 && Math.abs(nextHeight - viewportHeightRef.current) > 1) {
        viewportHeightRef.current = nextHeight
        const pinnedNow =
          isPinnedRef.current() && !detachedWindowRef.current && stateRef.current.forceIncludeIndex === null
        if (pinnedNow) {
          notifyLayoutChangeRef.current?.()
        }
        recomputeFromDom(true)
        if (pinnedNow) {
          scheduleScrollRef.current?.()
        }
      }
    })
    ro.observe(scroller)
    return () => ro.disconnect()
  }, [mountKey, scopeKey, recomputeFromDom, scrollerRef])

  const handleMeasuredChanges = useCallback(
    (
      entries: Array<{ key: string; height: number }>,
      notifyOptions?: VirtualRowHeightNotifyOptions,
    ) => {
      const preserveScroll = Boolean(notifyOptions?.preserveScroll)
      const scroller = scrollerRef.current
      const pinned = isPinnedRef.current()
      const relScrollTop = scroller ? getRelativeScrollTop(scroller) : stateRef.current.scrollTop
      const threshold =
        !pinned && !preserveScroll && scroller && scroller.scrollTop > 1
          ? relScrollTop + 2
          : undefined
      const batch = engine.measureItemsBatch(entries, threshold)

      if (!batch.anyChanged) {
        if (preserveScroll) {
          pendingScrollToBottomRef.current = false
          preserveScrollAfterLayoutRef.current?.()
        }
        return
      }

      if (Math.abs(batch.aboveViewportDelta) > FALLBACK_DELTA_EPSILON && scroller) {
        adjustScrollByDeltaRef.current(batch.aboveViewportDelta)
        stateRef.current.scrollTop = getRelativeScrollTop(scroller)
      }

      // Refresh spacers immediately when the committed DOM matches the current range,
      // then check if window indices changed on the next frame.
      const prev = stateRef.current.range
      const updatedRange = engine.buildRange(prev.startIndex, prev.endIndex)
      stateRef.current.range = updatedRange
      if (stateRef.current.cache) {
        stateRef.current.cache.range = updatedRange
      }
      if (
        committedRangeRef.current.startIndex === updatedRange.startIndex &&
        committedRangeRef.current.endIndex === updatedRange.endIndex
      ) {
        committedRangeRef.current = updatedRange
        applySpacers(updatedRange.topSpacerHeight, updatedRange.bottomSpacerHeight)
      }

      if (preserveScroll) {
        // User-initiated row toggle (e.g. Show more / Show less): preserve the current
        // viewport scroll position, cancel pending bottom-follow/settle frames, clear
        // layout-sync grace windows, and reconcile `pinned` strictly from bottom proximity
        // before the next-frame `recomputeFromDom` or `ResizeObserver` fires.
        pendingScrollToBottomRef.current = false
        preserveScrollAfterLayoutRef.current?.()
      } else if (pinned && !detachedWindowRef.current) {
        // When pinned to bottom and mounted bottom items measure taller/shorter than estimated,
        // re-scroll to the true bottom so the viewport never strands above newly grown items.
        notifyLayoutChangeRef.current?.()
        scheduleScrollRef.current?.()
      }

      if (resizeFrameRef.current === null) {
        const schedule =
          typeof globalThis.requestAnimationFrame === 'function'
            ? globalThis.requestAnimationFrame.bind(globalThis)
            : (cb: () => void) => {
                cb()
                return 0
              }
        resizeFrameRef.current = schedule(() => {
          resizeFrameRef.current = null
          recomputeFromDom(true)
        })
      }
    },
    [applySpacers, engine, getRelativeScrollTop, recomputeFromDom, scrollerRef],
  )

  const handleMeasuredChangesRef = useRef(handleMeasuredChanges)
  handleMeasuredChangesRef.current = handleMeasuredChanges

  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver((roEntries) => {
      const updates: Array<{ key: string; height: number }> = []
      const scroller = scrollerRef.current
      const scale = scroller ? getScrollerZoomScale(scroller) : 1
      for (const entry of roEntries) {
        const key = elementToKeyRef.current.get(entry.target)
        if (!key) continue
        const targetEl = entry.target as HTMLElement
        if (!targetEl.isConnected) continue
        let height = measureRowHeight(targetEl, scale)
        if (height <= 0) {
          const borderSize = entry.borderBoxSize?.[0]?.blockSize
          height =
            typeof borderSize === 'number' && borderSize > 0
              ? borderSize / scale
              : entry.contentRect.height / scale
        }
        if (height > 0) updates.push({ key, height })
      }
      if (updates.length > 0) {
        handleMeasuredChangesRef.current(updates)
      }
    })
    itemObserverRef.current = observer
    for (const el of mountedElementsRef.current.values()) {
      observer.observe(el)
    }
    return () => {
      observer.disconnect()
      itemObserverRef.current = null
      if (resizeFrameRef.current !== null && typeof globalThis.cancelAnimationFrame === 'function') {
        globalThis.cancelAnimationFrame(resizeFrameRef.current)
        resizeFrameRef.current = null
      }
    }
  }, [mountKey])

  const observeItem = useCallback((key: string, el: HTMLDivElement | null) => {
    const prevEl = mountedElementsRef.current.get(key)
    if (prevEl && prevEl !== el) {
      itemObserverRef.current?.unobserve(prevEl)
      mountedElementsRef.current.delete(key)
      newlyMountedKeysRef.current.delete(key)
    }
    if (!el) return
    elementToKeyRef.current.set(el, key)
    mountedElementsRef.current.set(key, el)
    if (prevEl !== el) {
      newlyMountedKeysRef.current.add(key)
    }
    itemObserverRef.current?.observe(el)
  }, [])

  const remeasureItemSync = useCallback(
    (key: string, notifyOptions?: VirtualRowHeightNotifyOptions) => {
      const el = mountedElementsRef.current.get(key)
      if (!el || !el.isConnected) {
        if (notifyOptions?.preserveScroll) {
          pendingScrollToBottomRef.current = false
          preserveScrollAfterLayoutRef.current?.()
        }
        return
      }
      if (newlyMountedKeysRef.current.has(key)) {
        if (notifyOptions?.preserveScroll) {
          pendingScrollToBottomRef.current = false
          preserveScrollAfterLayoutRef.current?.()
        }
        return
      }
      const scroller = scrollerRef.current
      const scale = scroller ? getScrollerZoomScale(scroller) : 1
      const height = measureRowHeight(el, scale)
      if (height > 0) {
        handleMeasuredChangesRef.current([{ key, height }], notifyOptions)
      } else if (notifyOptions?.preserveScroll) {
        pendingScrollToBottomRef.current = false
        preserveScrollAfterLayoutRef.current?.()
      }
    },
    [scrollerRef],
  )
  observeFnToRemeasure.set(observeItem, remeasureItemSync)

  const handleVirtualScroll = useCallback(() => {
    stateRef.current.forceIncludeIndex = null
    recomputeFromDom(true)
  }, [recomputeFromDom])

  const scrollToIndex = useCallback(
    (index: number, opts?: { align?: 'start' | 'center' | 'end' }): number => {
      pendingAnchorRef.current = null
      const scroller = scrollerRef.current
      const viewportHeight = scroller?.clientHeight || viewportHeightRef.current
      if (viewportHeight > 0) viewportHeightRef.current = viewportHeight
      const listOffsetTop = listRef.current?.offsetTop ?? 0
      const targetRelTop = engine.getScrollTopForIndex(index, viewportHeight, opts?.align ?? 'center')
      const targetScrollTop = targetRelTop + listOffsetTop

      stateRef.current.forceIncludeIndex = index
      stateRef.current.scrollTop = targetRelTop
      const computed = engine.computeRange({
        scrollTop: targetRelTop,
        viewportHeight,
        overscanPx,
        minOverscanItems,
        anchorBottom: false,
        forceIncludeIndex: index,
      })
      const prev = stateRef.current.range
      stateRef.current.range = computed
      if (stateRef.current.cache) {
        stateRef.current.cache.range = computed
      }
      applySpacers(computed.topSpacerHeight, computed.bottomSpacerHeight)
      if (scroller) {
        scroller.scrollTop = targetScrollTop
      }
      if (computed.startIndex !== prev.startIndex || computed.endIndex !== prev.endIndex) {
        stateRef.current.cache = null
        setVersion((v) => v + 1)
      }
      return targetScrollTop
    },
    [applySpacers, engine, minOverscanItems, overscanPx, scrollerRef],
  )

  const syncToBottom = useCallback(() => {
    pendingAnchorRef.current = null
    stateRef.current.forceIncludeIndex = null
    const scroller = scrollerRef.current
    const viewportHeight = scroller?.clientHeight || viewportHeightRef.current
    if (viewportHeight > 0) viewportHeightRef.current = viewportHeight
    const computed = engine.computeRange({
      scrollTop: engine.totalHeight,
      viewportHeight,
      overscanPx,
      minOverscanItems,
      anchorBottom: true,
    })
    const prev = stateRef.current.range
    const committed = committedRangeRef.current
    const rangeChanged =
      computed.startIndex !== prev.startIndex || computed.endIndex !== prev.endIndex
    const differsFromCommitted =
      computed.startIndex !== committed.startIndex || computed.endIndex !== committed.endIndex
    stateRef.current.range = computed
    stateRef.current.scrollTop = Math.max(0, engine.totalHeight - viewportHeight)
    notifyLayoutChangeRef.current?.()
    if (differsFromCommitted) {
      pendingScrollToBottomRef.current = true
      stateRef.current.cache = null
      if (rangeChanged) {
        setVersion((v) => v + 1)
      }
    } else {
      if (stateRef.current.cache) {
        stateRef.current.cache.range = computed
      }
      applySpacers(computed.topSpacerHeight, computed.bottomSpacerHeight)
      scheduleScrollRef.current?.()
    }
  }, [applySpacers, engine, minOverscanItems, overscanPx, scrollerRef])

  const syncToScrollTop = useCallback(
    (scrollTop: number) => {
      pendingAnchorRef.current = null
      stateRef.current.forceIncludeIndex = null
      const scroller = scrollerRef.current
      const viewportHeight = scroller?.clientHeight || viewportHeightRef.current
      if (viewportHeight > 0) viewportHeightRef.current = viewportHeight
      const listOffsetTop = listRef.current?.offsetTop ?? 0
      const relTop = Math.max(0, scrollTop - listOffsetTop)
      stateRef.current.scrollTop = relTop
      const computed = engine.computeRange({
        scrollTop: relTop,
        viewportHeight,
        overscanPx,
        minOverscanItems,
        anchorBottom: false,
      })
      const prev = stateRef.current.range
      stateRef.current.range = computed
      if (stateRef.current.cache) {
        stateRef.current.cache.range = computed
      }
      applySpacers(computed.topSpacerHeight, computed.bottomSpacerHeight)
      if (computed.startIndex !== prev.startIndex || computed.endIndex !== prev.endIndex) {
        stateRef.current.cache = null
        setVersion((v) => v + 1)
      }
    },
    [applySpacers, engine, minOverscanItems, overscanPx, scrollerRef],
  )

  const getPrependedHeight = useCallback(() => stateRef.current.lastPrependedHeight, [])

  return {
    range: nextRange,
    listRef,
    observeItem,
    handleVirtualScroll,
    scrollToIndex,
    syncToBottom,
    syncToScrollTop,
    getPrependedHeight,
  }
}
