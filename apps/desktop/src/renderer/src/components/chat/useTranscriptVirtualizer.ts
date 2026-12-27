/**
 * React hook and CSP-safe row wrapper for dynamic-height flow-based transcript
 * virtualization. Shared across Desktop Bots, Remote Web, and Agent Chat.
 */
import {
  createElement,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react'
import {
  applyVirtualSpacerHeights,
  DEFAULT_VIRTUAL_ITEM_HEIGHT,
  DEFAULT_VIRTUAL_MIN_OVERSCAN_ITEMS,
  DEFAULT_VIRTUAL_OVERSCAN_PX,
  EMPTY_VIRTUAL_RANGE,
  reconcileVirtualizerRender,
  TranscriptVirtualizerEngine,
  type VirtualizerReconcileState,
  type VirtualRange,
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
  /** CSS custom property prefix written on `document.documentElement` (default `'--og-vlist'`). */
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
  observe: (key: string, el: HTMLDivElement | null) => void
  children: ReactNode
}) {
  const ref = useCallback(
    (el: HTMLDivElement | null) => {
      observe(itemKey, el)
    },
    [itemKey, observe],
  )
  return createElement(
    'div',
    { ref, className: 'og-vlist__item', 'data-vlist-key': itemKey },
    children,
  )
})

const INITIAL_VIEWPORT_HEIGHT = 640

export function useTranscriptVirtualizer(
  options: UseTranscriptVirtualizerOptions,
): UseTranscriptVirtualizerResult {
  const {
    scopeKey,
    keys,
    scrollerRef,
    isPinned,
    scheduleScroll,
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
  const getSpacerRoot = () => (typeof document !== 'undefined' ? document.documentElement : null)

  const viewportHeightRef = useRef(INITIAL_VIEWPORT_HEIGHT)
  const isPinnedRef = useRef(isPinned)
  isPinnedRef.current = isPinned
  const scheduleScrollRef = useRef(scheduleScroll)
  scheduleScrollRef.current = scheduleScroll
  const adjustScrollByDeltaRef = useRef(adjustScrollByDelta)
  adjustScrollByDeltaRef.current = adjustScrollByDelta
  const detachedWindowRef = useRef(detachedWindow)
  detachedWindowRef.current = detachedWindow
  const pendingScrollToBottomRef = useRef(false)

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

  // Apply CSP-safe spacer heights synchronously on documentElement before paint
  // (zero `[style]` attributes inside transcript containers).
  useLayoutEffect(() => {
    applyVirtualSpacerHeights(
      getSpacerRoot(),
      stateRef.current.range.topSpacerHeight,
      stateRef.current.range.bottomSpacerHeight,
      cssVarPrefix,
    )
    if (pendingScrollToBottomRef.current) {
      pendingScrollToBottomRef.current = false
      scheduleScrollRef.current?.()
    }
  })

  useEffect(
    () => () => {
      applyVirtualSpacerHeights(getSpacerRoot(), 0, 0, cssVarPrefix)
    },
    [cssVarPrefix],
  )

  const getRelativeScrollTop = useCallback((scroller: HTMLElement): number => {
    const listOffsetTop = listRef.current?.offsetTop ?? 0
    return Math.max(0, scroller.scrollTop - listOffsetTop)
  }, [])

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
      stateRef.current.range = computed
      if (stateRef.current.cache) {
        stateRef.current.cache.range = computed
      }
      applyVirtualSpacerHeights(
        getSpacerRoot(),
        computed.topSpacerHeight,
        computed.bottomSpacerHeight,
        cssVarPrefix,
      )

      const rangeChanged =
        computed.startIndex !== prev.startIndex || computed.endIndex !== prev.endIndex
      if (anchorBottom && (rangeChanged || computed.topSpacerHeight !== prev.topSpacerHeight)) {
        scheduleScrollRef.current?.()
      }

      if (forceRenderIfRangeChanged && rangeChanged) {
        stateRef.current.cache = null
        setVersion((v) => v + 1)
      }
    },
    [cssVarPrefix, engine, getRelativeScrollTop, minOverscanItems, overscanPx, scrollerRef],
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
        recomputeFromDom(true)
      }
    })
    ro.observe(scroller)
    return () => ro.disconnect()
  }, [mountKey, scopeKey, recomputeFromDom, scrollerRef])

  // Single shared ResizeObserver for all currently mounted item wrappers.
  const elementToKeyRef = useRef<WeakMap<Element, string>>(new WeakMap())
  const mountedElementsRef = useRef<Map<string, HTMLDivElement>>(new Map())
  const itemObserverRef = useRef<ResizeObserver | null>(null)
  const resizeFrameRef = useRef<number | null>(null)

  const handleMeasuredChanges = useCallback(
    (entries: Array<{ key: string; height: number }>) => {
      const scroller = scrollerRef.current
      const pinned = isPinnedRef.current()
      const relScrollTop = scroller ? getRelativeScrollTop(scroller) : stateRef.current.scrollTop
      let anyChanged = false
      let aboveViewportDelta = 0

      for (const { key, height } of entries) {
        const res = engine.measureItem(key, height)
        if (!res.changed) continue
        anyChanged = true
        // When unpinned and scrolled down, compensate scrollTop if an item strictly above
        // the viewport changed height so visible content does not jump while scrolling upward.
        if (!pinned && scroller && scroller.scrollTop > 0 && res.index >= 0 && res.itemBottomBefore <= relScrollTop + 2) {
          aboveViewportDelta += res.delta
        }
      }

      if (!anyChanged) return

      if (aboveViewportDelta !== 0 && scroller) {
        adjustScrollByDeltaRef.current(aboveViewportDelta)
        stateRef.current.scrollTop = getRelativeScrollTop(scroller)
      }

      // Refresh spacers immediately without waiting for React, then check if window indices changed.
      const prev = stateRef.current.range
      const updatedRange = engine.buildRange(prev.startIndex, prev.endIndex)
      stateRef.current.range = updatedRange
      if (stateRef.current.cache) {
        stateRef.current.cache.range = updatedRange
      }
      applyVirtualSpacerHeights(
        getSpacerRoot(),
        updatedRange.topSpacerHeight,
        updatedRange.bottomSpacerHeight,
        cssVarPrefix,
      )

      // When pinned to bottom and mounted bottom items measure taller/shorter than estimated,
      // re-scroll to the true bottom so the viewport never strands above newly grown items.
      if (pinned) {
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
    [cssVarPrefix, engine, getRelativeScrollTop, recomputeFromDom, scrollerRef],
  )

  const handleMeasuredChangesRef = useRef(handleMeasuredChanges)
  handleMeasuredChangesRef.current = handleMeasuredChanges

  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver((roEntries) => {
      const updates: Array<{ key: string; height: number }> = []
      for (const entry of roEntries) {
        const key = elementToKeyRef.current.get(entry.target)
        if (!key) continue
        const borderSize = entry.borderBoxSize?.[0]?.blockSize
        const height =
          typeof borderSize === 'number' && borderSize > 0
            ? borderSize
            : (entry.target as HTMLElement).offsetHeight || entry.contentRect.height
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

  const observeItem = useCallback(
    (key: string, el: HTMLDivElement | null) => {
      const prevEl = mountedElementsRef.current.get(key)
      if (prevEl && prevEl !== el) {
        itemObserverRef.current?.unobserve(prevEl)
        mountedElementsRef.current.delete(key)
      }
      if (!el) return
      elementToKeyRef.current.set(el, key)
      mountedElementsRef.current.set(key, el)
      itemObserverRef.current?.observe(el)
    },
    [],
  )

  const handleVirtualScroll = useCallback(() => {
    stateRef.current.forceIncludeIndex = null
    recomputeFromDom(true)
  }, [recomputeFromDom])

  const scrollToIndex = useCallback(
    (index: number, opts?: { align?: 'start' | 'center' | 'end' }): number => {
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
      applyVirtualSpacerHeights(
        getSpacerRoot(),
        computed.topSpacerHeight,
        computed.bottomSpacerHeight,
        cssVarPrefix,
      )
      if (scroller) {
        scroller.scrollTop = targetScrollTop
      }
      if (computed.startIndex !== prev.startIndex || computed.endIndex !== prev.endIndex) {
        stateRef.current.cache = null
        setVersion((v) => v + 1)
      }
      return targetScrollTop
    },
    [cssVarPrefix, engine, minOverscanItems, overscanPx, scrollerRef],
  )

  const syncToBottom = useCallback(() => {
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
    stateRef.current.range = computed
    if (stateRef.current.cache) {
      stateRef.current.cache.range = computed
    }
    stateRef.current.scrollTop = Math.max(0, engine.totalHeight - viewportHeight)
    applyVirtualSpacerHeights(
      getSpacerRoot(),
      computed.topSpacerHeight,
      computed.bottomSpacerHeight,
      cssVarPrefix,
    )
    if (computed.startIndex !== prev.startIndex || computed.endIndex !== prev.endIndex) {
      pendingScrollToBottomRef.current = true
      stateRef.current.cache = null
      setVersion((v) => v + 1)
    } else {
      scheduleScrollRef.current?.()
    }
  }, [cssVarPrefix, engine, minOverscanItems, overscanPx, scrollerRef])

  const syncToScrollTop = useCallback(
    (scrollTop: number) => {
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
      applyVirtualSpacerHeights(
        getSpacerRoot(),
        computed.topSpacerHeight,
        computed.bottomSpacerHeight,
        cssVarPrefix,
      )
      if (computed.startIndex !== prev.startIndex || computed.endIndex !== prev.endIndex) {
        stateRef.current.cache = null
        setVersion((v) => v + 1)
      }
    },
    [cssVarPrefix, engine, minOverscanItems, overscanPx, scrollerRef],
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
