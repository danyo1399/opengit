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
  TranscriptVirtualizerEngine,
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

  const prevScopeKeyRef = useRef(scopeKey)
  const viewportHeightRef = useRef(INITIAL_VIEWPORT_HEIGHT)
  const scrollTopRef = useRef(0)
  const forceIncludeIndexRef = useRef<number | null>(null)
  const lastPrependedHeightRef = useRef(0)
  const isPinnedRef = useRef(isPinned)
  isPinnedRef.current = isPinned
  const adjustScrollByDeltaRef = useRef(adjustScrollByDelta)
  adjustScrollByDeltaRef.current = adjustScrollByDelta
  const detachedWindowRef = useRef(detachedWindow)
  detachedWindowRef.current = detachedWindow

  const [, setVersion] = useState(0)
  const rangeRef = useRef<VirtualRange>(EMPTY_VIRTUAL_RANGE)

  // Reset cached measurements when switching to a different conversation/session.
  if (prevScopeKeyRef.current !== scopeKey) {
    prevScopeKeyRef.current = scopeKey
    engine.clearHeights()
    scrollTopRef.current = 0
    forceIncludeIndexRef.current = null
    lastPrependedHeightRef.current = 0
    rangeRef.current = EMPTY_VIRTUAL_RANGE
  }

  // Synchronously reconcile keys with the engine during render so prepends shift
  // the rendered window in the exact same commit without unmounting anchor items.
  const syncResult = engine.syncKeys(keys)
  const prevRange = rangeRef.current

  let nextRange: VirtualRange
  if (keys.length === 0) {
    nextRange = EMPTY_VIRTUAL_RANGE
    lastPrependedHeightRef.current = 0
  } else if (syncResult.prependedCount > 0 && prevRange.endIndex >= prevRange.startIndex) {
    // Shift the active window by +prependedCount so mounted anchor DOM nodes stay mounted!
    lastPrependedHeightRef.current = syncResult.prependedHeight
    scrollTopRef.current += syncResult.prependedHeight
    nextRange = engine.buildRange(
      prevRange.startIndex + syncResult.prependedCount,
      prevRange.endIndex + syncResult.prependedCount,
    )
  } else {
    lastPrependedHeightRef.current = 0
    const anchorBottom = isPinnedRef.current() && !detachedWindow && forceIncludeIndexRef.current === null
    nextRange = engine.computeRange({
      scrollTop: scrollTopRef.current,
      viewportHeight: viewportHeightRef.current,
      overscanPx,
      minOverscanItems,
      anchorBottom,
      forceIncludeIndex: forceIncludeIndexRef.current,
    })
  }
  rangeRef.current = nextRange

  // Apply CSP-safe spacer heights synchronously on documentElement before paint
  // (zero `[style]` attributes inside transcript containers).
  useLayoutEffect(() => {
    applyVirtualSpacerHeights(
      getSpacerRoot(),
      rangeRef.current.topSpacerHeight,
      rangeRef.current.bottomSpacerHeight,
      cssVarPrefix,
    )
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
      scrollTopRef.current = relScrollTop

      const anchorBottom =
        isPinnedRef.current() && !detachedWindowRef.current && forceIncludeIndexRef.current === null
      const computed = engine.computeRange({
        scrollTop: relScrollTop,
        viewportHeight: viewportHeightRef.current,
        overscanPx,
        minOverscanItems,
        anchorBottom,
        forceIncludeIndex: forceIncludeIndexRef.current,
      })

      const prev = rangeRef.current
      rangeRef.current = computed
      applyVirtualSpacerHeights(
        getSpacerRoot(),
        computed.topSpacerHeight,
        computed.bottomSpacerHeight,
        cssVarPrefix,
      )

      if (
        forceRenderIfRangeChanged &&
        (computed.startIndex !== prev.startIndex || computed.endIndex !== prev.endIndex)
      ) {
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
      const relScrollTop = scroller ? getRelativeScrollTop(scroller) : scrollTopRef.current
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
        scrollTopRef.current = getRelativeScrollTop(scroller)
      }

      // Refresh spacers immediately without waiting for React, then check if window indices changed.
      const prev = rangeRef.current
      const updatedRange = engine.buildRange(prev.startIndex, prev.endIndex)
      rangeRef.current = updatedRange
      applyVirtualSpacerHeights(
        getSpacerRoot(),
        updatedRange.topSpacerHeight,
        updatedRange.bottomSpacerHeight,
        cssVarPrefix,
      )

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
    forceIncludeIndexRef.current = null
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

      forceIncludeIndexRef.current = index
      scrollTopRef.current = targetRelTop
      const computed = engine.computeRange({
        scrollTop: targetRelTop,
        viewportHeight,
        overscanPx,
        minOverscanItems,
        anchorBottom: false,
        forceIncludeIndex: index,
      })
      const prev = rangeRef.current
      rangeRef.current = computed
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
        setVersion((v) => v + 1)
      }
      return targetScrollTop
    },
    [cssVarPrefix, engine, minOverscanItems, overscanPx, scrollerRef],
  )

  const syncToBottom = useCallback(() => {
    forceIncludeIndexRef.current = null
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
    const prev = rangeRef.current
    rangeRef.current = computed
    scrollTopRef.current = Math.max(0, engine.totalHeight - viewportHeight)
    applyVirtualSpacerHeights(
      getSpacerRoot(),
      computed.topSpacerHeight,
      computed.bottomSpacerHeight,
      cssVarPrefix,
    )
    if (computed.startIndex !== prev.startIndex || computed.endIndex !== prev.endIndex) {
      setVersion((v) => v + 1)
    }
  }, [cssVarPrefix, engine, minOverscanItems, overscanPx, scrollerRef])

  const syncToScrollTop = useCallback(
    (scrollTop: number) => {
      forceIncludeIndexRef.current = null
      const scroller = scrollerRef.current
      const viewportHeight = scroller?.clientHeight || viewportHeightRef.current
      if (viewportHeight > 0) viewportHeightRef.current = viewportHeight
      const listOffsetTop = listRef.current?.offsetTop ?? 0
      const relTop = Math.max(0, scrollTop - listOffsetTop)
      scrollTopRef.current = relTop
      const computed = engine.computeRange({
        scrollTop: relTop,
        viewportHeight,
        overscanPx,
        minOverscanItems,
        anchorBottom: false,
      })
      const prev = rangeRef.current
      rangeRef.current = computed
      applyVirtualSpacerHeights(
        getSpacerRoot(),
        computed.topSpacerHeight,
        computed.bottomSpacerHeight,
        cssVarPrefix,
      )
      if (computed.startIndex !== prev.startIndex || computed.endIndex !== prev.endIndex) {
        setVersion((v) => v + 1)
      }
    },
    [cssVarPrefix, engine, minOverscanItems, overscanPx, scrollerRef],
  )

  const getPrependedHeight = useCallback(() => lastPrependedHeightRef.current, [])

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
