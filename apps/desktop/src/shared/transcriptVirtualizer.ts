/**
 * Pure dynamic-height flow-based transcript virtualizer engine.
 *
 * Computes visible index ranges and exact top/bottom spacer heights for
 * variable-height chat items without absolute positioning so rendered items
 * stay in normal flex-column flow (zero overlap when streaming or expanding
 * thinking/tool blocks, CSP-safe CSSOM spacer heights, and stable item keys).
 *
 * Zero React, DOM, Electron, or Node-only dependencies.
 */

export const DEFAULT_VIRTUAL_ITEM_HEIGHT = 84
export const DEFAULT_VIRTUAL_OVERSCAN_PX = 400
export const DEFAULT_VIRTUAL_MIN_OVERSCAN_ITEMS = 3
export const DEFAULT_VIRTUALIZE_THRESHOLD = 32
const MAX_HEIGHT_CACHE_SIZE = 5_000
const HEIGHT_CHANGE_EPSILON = 0.5
export const ANCHOR_SCROLL_DELTA_EPSILON = 0.75

export interface VirtualRange {
  /** Inclusive start index (`0` when empty). */
  readonly startIndex: number
  /** Inclusive end index (`-1` when empty). */
  readonly endIndex: number
  /** Height in pixels of unmounted items (and gaps) above `startIndex`. */
  readonly topSpacerHeight: number
  /** Height in pixels of unmounted items (and gaps) below `endIndex`. */
  readonly bottomSpacerHeight: number
  /** Total height in pixels of all items including gaps. */
  readonly totalHeight: number
}

export const EMPTY_VIRTUAL_RANGE: VirtualRange = {
  startIndex: 0,
  endIndex: -1,
  topSpacerHeight: 0,
  bottomSpacerHeight: 0,
  totalHeight: 0,
}

export interface SyncKeysResult {
  readonly prependedCount: number
  readonly prependedHeight: number
  readonly changed: boolean
}

export interface MeasureItemResult {
  readonly changed: boolean
  readonly delta: number
  readonly index: number
  readonly itemTopBefore: number
  readonly itemBottomBefore: number
}

export interface MeasureBatchEntry {
  readonly key: string
  readonly height: number
}

export interface MeasureBatchResult {
  readonly anyChanged: boolean
  readonly aboveViewportDelta: number
  readonly changedCount: number
}

export interface VisibleAnchorCandidate {
  readonly key: string
  readonly index: number
  /** Row top relative to scroller viewport top, in scroller layout coordinates (unzoomed CSS px). */
  readonly viewportTop: number
  /** Row bottom relative to scroller viewport top, in scroller layout coordinates (unzoomed CSS px). */
  readonly viewportBottom: number
}

export interface VisibleScrollAnchor {
  readonly key: string
  readonly index: number
  /**
   * Row top in scroller content coordinates (`viewportTop + scrollTop`),
   * invariant to user scrolling occurring between capture and commit.
   */
  readonly contentTopBefore: number
  /**
   * Scroller `scrollTop` at anchor capture time, used to avoid double-subtracting
   * browser scroll clamping when `scrollHeight` shrinks near the bottom before
   * anchor compensation runs.
   */
  readonly scrollTopBefore?: number
}

export interface AnchorClampContext {
  readonly scrollTopBefore: number
  readonly scrollTopAfter: number
  readonly maxScrollAfter: number
}

export interface ComputeRangeOptions {
  scrollTop: number
  viewportHeight: number
  overscanPx?: number
  minOverscanItems?: number
  virtualizeThreshold?: number
  anchorBottom?: boolean
  forceIncludeIndex?: number | null
}

export interface TranscriptVirtualizerEngineOptions {
  gap?: number
  estimatedItemHeight?: number
}

export class TranscriptVirtualizerEngine {
  private readonly gap: number
  private readonly estimatedItemHeight: number
  private readonly heights = new Map<string, number>()
  private keys: readonly string[] = []
  private indexByKey = new Map<string, number>()
  /**
   * Prefix-sum Y offsets of length `keys.length + 1`.
   * `offsets[i]` is the top of item `i`.
   * `offsets[count]` is the total height of all items including gaps.
   */
  private offsets = new Float64Array(1)

  constructor(options?: TranscriptVirtualizerEngineOptions) {
    this.gap = Math.max(0, options?.gap ?? 10)
    this.estimatedItemHeight = Math.max(16, options?.estimatedItemHeight ?? DEFAULT_VIRTUAL_ITEM_HEIGHT)
  }

  get count(): number {
    return this.keys.length
  }

  get totalHeight(): number {
    return this.keys.length > 0 ? this.offsets[this.keys.length] : 0
  }

  getHeightForKey(key: string): number {
    return this.heights.get(key) ?? this.estimatedItemHeight
  }

  hasMeasuredHeight(key: string): boolean {
    return this.heights.has(key)
  }

  getMeasuredCount(): number {
    return this.heights.size
  }

  getIndexForKey(key: string): number {
    return this.indexByKey.get(key) ?? -1
  }

  clearHeights(): void {
    this.heights.clear()
    if (this.keys.length > 0) {
      this.rebuildOffsetsFrom(0)
    }
  }

  /**
   * Synchronize the ordered list of stable item keys.
   * Detects prefix prepends (older pages) and returns the prepended count and
   * pixel height so callers can preserve scroll position and anchor DOM nodes.
   */
  syncKeys(nextKeys: readonly string[]): SyncKeysResult {
    const prevKeys = this.keys
    if (prevKeys === nextKeys) {
      return { prependedCount: 0, prependedHeight: 0, changed: false }
    }

    const prevLen = prevKeys.length
    const nextLen = nextKeys.length

    if (nextLen === 0) {
      this.keys = nextKeys
      this.indexByKey.clear()
      this.offsets = new Float64Array(1)
      return { prependedCount: 0, prependedHeight: 0, changed: prevLen > 0 }
    }

    // Fast path: check if identical keys in a newly allocated array.
    let firstDiff = 0
    const minLen = Math.min(prevLen, nextLen)
    while (firstDiff < minLen && prevKeys[firstDiff] === nextKeys[firstDiff]) {
      firstDiff++
    }
    if (firstDiff === prevLen && prevLen === nextLen) {
      this.keys = nextKeys
      return { prependedCount: 0, prependedHeight: 0, changed: false }
    }

    // Detect pure prefix prepend (older page loaded before existing items).
    let prependedCount = 0
    let prependedHeight = 0
    if (prevLen > 0 && nextLen > prevLen && firstDiff === 0) {
      const candidateShift = nextLen - prevLen
      if (nextKeys[candidateShift] === prevKeys[0]) {
        // Verify suffix matches (spot-check tail as well as head).
        let isPrefixPrepend = nextKeys[nextLen - 1] === prevKeys[prevLen - 1]
        if (isPrefixPrepend && prevLen > 2) {
          isPrefixPrepend = nextKeys[candidateShift + Math.floor(prevLen / 2)] === prevKeys[Math.floor(prevLen / 2)]
        }
        if (isPrefixPrepend) {
          prependedCount = candidateShift
        }
      }
    }

    // Update keys and index lookup.
    this.keys = nextKeys
    if (firstDiff === prevLen && nextLen > prevLen) {
      // Pure append fast path (common during streaming/new messages): O(appended).
      for (let i = prevLen; i < nextLen; i++) {
        this.indexByKey.set(nextKeys[i], i)
      }
      this.ensureOffsetsCapacity(nextLen)
      this.rebuildOffsetsFrom(Math.max(0, prevLen - 1))
    } else if (firstDiff >= prevLen - 1 && nextLen === prevLen) {
      // Last-item key replacement (e.g., streaming assistant assigned persisted DB id): O(1).
      const oldKey = prevKeys[prevLen - 1]
      const newKey = nextKeys[nextLen - 1]
      if (oldKey !== newKey) {
        // Carry over the measured height from the streaming key to the finalized DB key
        // so finalizing an assistant message never causes a height estimate jump.
        const measured = this.heights.get(oldKey)
        if (measured !== undefined && !this.heights.has(newKey)) {
          this.heights.set(newKey, measured)
        }
        if (this.indexByKey.get(oldKey) === prevLen - 1) {
          this.indexByKey.delete(oldKey)
        }
        this.indexByKey.set(newKey, nextLen - 1)
      }
      this.rebuildOffsetsFrom(Math.max(0, prevLen - 1))
    } else {
      this.indexByKey = new Map()
      for (let i = 0; i < nextLen; i++) {
        this.indexByKey.set(nextKeys[i], i)
      }
      this.ensureOffsetsCapacity(nextLen)
      this.rebuildOffsetsFrom(0)
    }

    if (prependedCount > 0) {
      prependedHeight = this.offsets[prependedCount]
    }

    // Prune unbounded height cache entries if we accumulated thousands of old keys.
    if (this.heights.size > MAX_HEIGHT_CACHE_SIZE) {
      for (const cachedKey of this.heights.keys()) {
        if (!this.indexByKey.has(cachedKey)) {
          this.heights.delete(cachedKey)
          if (this.heights.size <= MAX_HEIGHT_CACHE_SIZE * 0.75) break
        }
      }
    }

    return { prependedCount, prependedHeight, changed: true }
  }

  /**
   * Record a newly measured DOM height for `key`.
   * Recomputes prefix sums only from `index` onward.
   */
  measureItem(key: string, rawHeight: number): MeasureItemResult {
    if (!Number.isFinite(rawHeight) || rawHeight <= 0) {
      return { changed: false, delta: 0, index: -1, itemTopBefore: 0, itemBottomBefore: 0 }
    }
    const height = Math.round(rawHeight * 2) / 2
    const prevHeight = this.heights.get(key) ?? this.estimatedItemHeight
    const delta = height - prevHeight
    if (Math.abs(delta) <= HEIGHT_CHANGE_EPSILON) {
      if (!this.heights.has(key)) {
        this.heights.set(key, height)
      }
      return { changed: false, delta: 0, index: this.indexByKey.get(key) ?? -1, itemTopBefore: 0, itemBottomBefore: 0 }
    }

    const index = this.indexByKey.get(key) ?? -1
    const itemTopBefore = index >= 0 ? this.offsets[index] : 0
    const itemBottomBefore = itemTopBefore + prevHeight

    this.heights.set(key, height)
    if (index >= 0) {
      this.rebuildOffsetsFrom(index)
    }

    return { changed: true, delta, index, itemTopBefore, itemBottomBefore }
  }

  /**
   * Record a batch of newly measured DOM heights in a single prefix-sum pass.
   * Evaluates `aboveViewportThreshold` against pre-batch offsets so earlier items
   * growing in the same batch never mask subsequent items that were also above
   * the viewport before the batch.
   */
  measureItemsBatch(
    entries: readonly MeasureBatchEntry[],
    aboveViewportThreshold?: number,
  ): MeasureBatchResult {
    if (entries.length === 0) {
      return { anyChanged: false, aboveViewportDelta: 0, changedCount: 0 }
    }
    const deduped = new Map<string, number>()
    for (const entry of entries) {
      if (!Number.isFinite(entry.height) || entry.height <= 0) continue
      deduped.set(entry.key, entry.height)
    }
    if (deduped.size === 0) {
      return { anyChanged: false, aboveViewportDelta: 0, changedCount: 0 }
    }

    const checkAbove =
      aboveViewportThreshold !== undefined && Number.isFinite(aboveViewportThreshold)
    let anyChanged = false
    let changedCount = 0
    let aboveViewportDelta = 0
    let minChangedIndex = Number.POSITIVE_INFINITY

    for (const [key, rawHeight] of deduped) {
      const height = Math.round(rawHeight * 2) / 2
      const prevHeight = this.heights.get(key) ?? this.estimatedItemHeight
      const delta = height - prevHeight
      if (Math.abs(delta) <= HEIGHT_CHANGE_EPSILON) {
        if (!this.heights.has(key)) {
          this.heights.set(key, height)
        }
        continue
      }
      const index = this.indexByKey.get(key) ?? -1
      const wasAbove =
        checkAbove && index >= 0 && this.offsets[index] + prevHeight <= aboveViewportThreshold
      this.heights.set(key, height)
      anyChanged = true
      changedCount++
      if (wasAbove) {
        aboveViewportDelta += delta
      }
      if (index >= 0 && index < minChangedIndex) {
        minChangedIndex = index
      }
    }

    if (minChangedIndex < this.keys.length) {
      this.rebuildOffsetsFrom(minChangedIndex)
    }

    return { anyChanged, aboveViewportDelta, changedCount }
  }

  getItemMetrics(index: number): { top: number; height: number; bottom: number } {
    const count = this.keys.length
    if (count === 0) return { top: 0, height: 0, bottom: 0 }
    const clamped = Math.max(0, Math.min(index, count - 1))
    const top = this.offsets[clamped]
    const height = this.getHeightForKey(this.keys[clamped])
    return { top, height, bottom: top + height }
  }

  getScrollTopForIndex(
    index: number,
    viewportHeight: number,
    align: 'start' | 'center' | 'end' = 'center',
  ): number {
    const count = this.keys.length
    if (count === 0) return 0
    const clamped = Math.max(0, Math.min(index, count - 1))
    const { top, height } = this.getItemMetrics(clamped)
    const maxScroll = Math.max(0, this.totalHeight - Math.max(0, viewportHeight))
    let target: number
    if (align === 'start') {
      target = top
    } else if (align === 'end') {
      target = top + height - viewportHeight
    } else {
      target = top + height / 2 - viewportHeight / 2
    }
    return Math.max(0, Math.min(target, maxScroll))
  }

  computeRange(options: ComputeRangeOptions): VirtualRange {
    const count = this.keys.length
    if (count === 0) return EMPTY_VIRTUAL_RANGE

    const threshold = Math.max(0, options.virtualizeThreshold ?? DEFAULT_VIRTUALIZE_THRESHOLD)
    if (count <= threshold) {
      return this.buildRange(0, count - 1)
    }

    const viewportHeight = Math.max(100, Number.isFinite(options.viewportHeight) ? options.viewportHeight : 600)
    const overscanPx = Math.max(0, options.overscanPx ?? DEFAULT_VIRTUAL_OVERSCAN_PX)
    const minOverscanItems = Math.max(0, options.minOverscanItems ?? DEFAULT_VIRTUAL_MIN_OVERSCAN_ITEMS)
    const totalHeight = this.offsets[count]

    let startIndex: number
    let endIndex: number

    if (
      options.forceIncludeIndex !== undefined &&
      options.forceIncludeIndex !== null &&
      options.forceIncludeIndex >= 0 &&
      options.forceIncludeIndex < count
    ) {
      const targetScroll = this.getScrollTopForIndex(options.forceIncludeIndex, viewportHeight, 'center')
      const minY = Math.max(0, targetScroll - overscanPx)
      const maxY = targetScroll + viewportHeight + overscanPx
      startIndex = Math.max(0, this.findFirstIndexAtOrAfter(minY) - minOverscanItems)
      endIndex = Math.min(count - 1, this.findLastIndexAtOrBefore(maxY) + minOverscanItems)
      if (options.forceIncludeIndex < startIndex) startIndex = options.forceIncludeIndex
      if (options.forceIncludeIndex > endIndex) endIndex = options.forceIncludeIndex
    } else if (options.anchorBottom) {
      const minY = Math.max(0, totalHeight - viewportHeight - overscanPx)
      startIndex = Math.max(0, this.findFirstIndexAtOrAfter(minY) - minOverscanItems)
      endIndex = count - 1
    } else {
      const safeScrollTop = Math.max(0, Number.isFinite(options.scrollTop) ? options.scrollTop : 0)
      const minY = Math.max(0, safeScrollTop - overscanPx)
      const maxY = safeScrollTop + viewportHeight + overscanPx
      startIndex = Math.max(0, this.findFirstIndexAtOrAfter(minY) - minOverscanItems)
      endIndex = Math.min(count - 1, this.findLastIndexAtOrBefore(maxY) + minOverscanItems)
      if (endIndex < startIndex) endIndex = startIndex
    }

    return this.buildRange(startIndex, endIndex)
  }

  /** Construct a `VirtualRange` with exact spacer heights for an explicit `[startIndex, endIndex]` window. */
  buildRange(rawStart: number, rawEnd: number): VirtualRange {
    const count = this.keys.length
    if (count === 0) return EMPTY_VIRTUAL_RANGE
    const startIndex = Math.max(0, Math.min(rawStart, count - 1))
    const endIndex = Math.max(startIndex, Math.min(rawEnd, count - 1))
    const totalHeight = this.offsets[count]
    const topSpacerHeight = startIndex > 0 ? this.offsets[startIndex] : 0
    const endBottom = this.offsets[endIndex] + this.getHeightForKey(this.keys[endIndex])
    const bottomSpacerHeight = endIndex < count - 1 ? Math.max(0, totalHeight - endBottom) : 0
    return {
      startIndex,
      endIndex,
      topSpacerHeight,
      bottomSpacerHeight,
      totalHeight,
    }
  }

  private ensureOffsetsCapacity(count: number): void {
    if (this.offsets.length < count + 1) {
      const nextSize = Math.max(count + 1, this.offsets.length * 2)
      const next = new Float64Array(nextSize)
      next.set(this.offsets)
      this.offsets = next
    }
  }

  private rebuildOffsetsFrom(startIndex: number): void {
    const count = this.keys.length
    this.ensureOffsetsCapacity(count)
    const from = Math.max(0, Math.min(startIndex, count))
    let y = from === 0 ? 0 : this.offsets[from]
    for (let i = from; i < count; i++) {
      this.offsets[i] = y
      y += this.getHeightForKey(this.keys[i]) + (i < count - 1 ? this.gap : 0)
    }
    this.offsets[count] = y
  }

  /** Binary search: first index whose bottom edge (`offsets[i] + height[i]`) is `>= y`. */
  private findFirstIndexAtOrAfter(y: number): number {
    const count = this.keys.length
    if (count === 0 || y <= 0) return 0
    let low = 0
    let high = count - 1
    while (low < high) {
      const mid = (low + high) >>> 1
      const bottom = this.offsets[mid] + this.getHeightForKey(this.keys[mid])
      if (bottom < y) {
        low = mid + 1
      } else {
        high = mid
      }
    }
    return low
  }

  /** Binary search: last index whose top edge (`offsets[i]`) is `<= y`. */
  private findLastIndexAtOrBefore(y: number): number {
    const count = this.keys.length
    if (count === 0) return 0
    let low = 0
    let high = count - 1
    while (low < high) {
      const mid = (low + high + 1) >>> 1
      if (this.offsets[mid] <= y) {
        low = mid
      } else {
        high = mid - 1
      }
    }
    return low
  }
}

export interface VirtualizerReconcileCache {
  scopeKey: string
  keys: readonly string[]
  detachedWindow: boolean
  version: number
  overscanPx: number
  minOverscanItems: number
  range: VirtualRange
  prependedHeight: number
}

export interface VirtualizerReconcileState {
  prevScopeKey: string
  scrollTop: number
  forceIncludeIndex: number | null
  lastPrependedHeight: number
  range: VirtualRange
  cache: VirtualizerReconcileCache | null
}

/**
 * Idempotent render-time reconciliation for `useTranscriptVirtualizer`.
 *
 * Repeated invocations with the same `(scopeKey, keys, detachedWindow, version,
 * overscanPx, minOverscanItems)` inputs (such as React `<StrictMode>` double
 * renders) return the first pass's reconciled `range` and `prependedHeight`
 * without clobbering `engine` state, `scrollTop`, or `lastPrependedHeight`.
 */
export function reconcileVirtualizerRender(
  engine: TranscriptVirtualizerEngine,
  state: VirtualizerReconcileState,
  inputs: {
    scopeKey: string
    keys: readonly string[]
    detachedWindow: boolean
    version: number
    viewportHeight: number
    overscanPx: number
    minOverscanItems: number
    isPinned: boolean
  },
): VirtualRange {
  const { scopeKey, keys, detachedWindow, version, viewportHeight, overscanPx, minOverscanItems, isPinned } = inputs
  const cached = state.cache
  if (
    cached &&
    cached.scopeKey === scopeKey &&
    cached.keys === keys &&
    cached.detachedWindow === detachedWindow &&
    cached.version === version &&
    cached.overscanPx === overscanPx &&
    cached.minOverscanItems === minOverscanItems
  ) {
    state.lastPrependedHeight = cached.prependedHeight
    state.range = cached.range
    return cached.range
  }

  const scopeChanged = state.prevScopeKey !== scopeKey
  if (scopeChanged) {
    state.prevScopeKey = scopeKey
    engine.clearHeights()
    state.scrollTop = 0
    state.forceIncludeIndex = null
    state.lastPrependedHeight = 0
    state.range = EMPTY_VIRTUAL_RANGE
  }

  const syncResult = engine.syncKeys(keys)
  const prevRange = state.range
  let nextRange: VirtualRange

  if (keys.length === 0) {
    nextRange = EMPTY_VIRTUAL_RANGE
    state.lastPrependedHeight = 0
  } else if (syncResult.prependedCount > 0 && prevRange.endIndex >= prevRange.startIndex) {
    state.lastPrependedHeight = syncResult.prependedHeight
    state.scrollTop += syncResult.prependedHeight
    nextRange = engine.buildRange(
      prevRange.startIndex + syncResult.prependedCount,
      prevRange.endIndex + syncResult.prependedCount,
    )
  } else {
    state.lastPrependedHeight = 0
    const anchorBottom = (scopeChanged || isPinned) && !detachedWindow && state.forceIncludeIndex === null
    nextRange = engine.computeRange({
      scrollTop: state.scrollTop,
      viewportHeight,
      overscanPx,
      minOverscanItems,
      anchorBottom,
      forceIncludeIndex: state.forceIncludeIndex,
    })
  }

  state.range = nextRange
  state.cache = {
    scopeKey,
    keys,
    detachedWindow,
    version,
    overscanPx,
    minOverscanItems,
    range: nextRange,
    prependedHeight: state.lastPrependedHeight,
  }
  return nextRange
}

/**
 * Choose a currently visible mounted row that will remain mounted across a
 * range transition (`[nextStartIndex, nextEndIndex]`) so its content-space top
 * coordinate can be preserved before paint.
 */
export function selectVisibleScrollAnchor(options: {
  candidates: readonly VisibleAnchorCandidate[]
  nextStartIndex: number
  nextEndIndex: number
  viewportHeight: number
  scrollTop: number
}): VisibleScrollAnchor | null {
  const { candidates, nextStartIndex, nextEndIndex, viewportHeight, scrollTop } = options
  if (
    !Number.isFinite(scrollTop) ||
    scrollTop <= 1 ||
    !Number.isFinite(viewportHeight) ||
    viewportHeight <= 0 ||
    nextEndIndex < nextStartIndex
  ) {
    return null
  }
  for (const candidate of candidates) {
    if (candidate.index < nextStartIndex || candidate.index > nextEndIndex) continue
    if (!Number.isFinite(candidate.viewportTop) || !Number.isFinite(candidate.viewportBottom)) {
      continue
    }
    if (candidate.viewportBottom > 1 && candidate.viewportTop < viewportHeight - 1) {
      return {
        key: candidate.key,
        index: candidate.index,
        contentTopBefore: candidate.viewportTop + scrollTop,
        scrollTopBefore: scrollTop,
      }
    }
  }
  return null
}

/**
 * Compute the scrollTop compensation needed to keep an anchored row stationary
 * in the viewport, ignoring subpixel/spacer-rounding noise so touch momentum
 * scrolling is not perturbed unnecessarily.
 *
 * When `clampContext` is provided and `scrollHeight` shrank below
 * `scrollTopBefore + clientHeight` (clamping `scrollTopAfter` down to
 * `maxScrollAfter`), the desired target is computed from `scrollTopBefore` and
 * clamped to `maxScrollAfter` so the browser's clamp is not double-subtracted.
 */
export function computeAnchorScrollDelta(
  contentTopBefore: number,
  contentTopAfter: number,
  epsilon = ANCHOR_SCROLL_DELTA_EPSILON,
  clampContext?: AnchorClampContext,
): number {
  if (!Number.isFinite(contentTopBefore) || !Number.isFinite(contentTopAfter)) return 0
  const rawDelta = contentTopAfter - contentTopBefore
  let delta = rawDelta
  if (
    clampContext &&
    Number.isFinite(clampContext.scrollTopBefore) &&
    Number.isFinite(clampContext.scrollTopAfter) &&
    Number.isFinite(clampContext.maxScrollAfter) &&
    clampContext.scrollTopBefore > clampContext.maxScrollAfter &&
    Math.abs(clampContext.scrollTopAfter - clampContext.maxScrollAfter) <= 1.5
  ) {
    const desiredTarget = Math.max(0, Math.min(clampContext.scrollTopBefore + rawDelta, clampContext.maxScrollAfter))
    delta = desiredTarget - clampContext.scrollTopAfter
  }
  return Math.abs(delta) <= epsilon ? 0 : delta
}

export interface SpacerStyleTarget {
  style: {
    setProperty: (property: string, value: string | null) => void
    removeProperty?: (property: string) => void
    cssText?: string
  }
  removeAttribute?: (qualifiedName: string) => void
}

/**
 * Apply top and bottom virtualizer spacer heights via CSP-safe CSSOM custom
 * properties (`style.setProperty`), keeping strict `style-src 'self'` compliance
 * while scoping style invalidation strictly to the virtualized list target.
 */
export function applyVirtualSpacerHeights(
  target: SpacerStyleTarget | null | undefined,
  topHeight: number,
  bottomHeight: number,
  cssVarPrefix = '--og-vlist',
): void {
  if (!target) return
  const roundedTop = Math.max(0, Math.round(topHeight))
  const roundedBottom = Math.max(0, Math.round(bottomHeight))
  if (roundedTop === 0 && target.style.removeProperty) {
    target.style.removeProperty(`${cssVarPrefix}-top`)
  } else {
    target.style.setProperty(`${cssVarPrefix}-top`, `${roundedTop}px`)
  }
  if (roundedBottom === 0 && target.style.removeProperty) {
    target.style.removeProperty(`${cssVarPrefix}-bottom`)
  } else {
    target.style.setProperty(`${cssVarPrefix}-bottom`, `${roundedBottom}px`)
  }
  if (roundedTop === 0 && roundedBottom === 0 && target.removeAttribute && target.style.cssText === '') {
    target.removeAttribute('style')
  }
}

export interface ScopedSpacerState<TTarget extends SpacerStyleTarget = SpacerStyleTarget> {
  target: TTarget | null
  prefix: string
  top: number
  bottom: number
}

export function createScopedSpacerState<TTarget extends SpacerStyleTarget = SpacerStyleTarget>(
  prefix = '--og-vlist',
): ScopedSpacerState<TTarget> {
  return { target: null, prefix, top: -1, bottom: -1 }
}

/**
 * Apply virtual spacer heights to a scoped list target (e.g. `.og-vlist`),
 * skipping redundant CSSOM writes when `(target, prefix, top, bottom)` are
 * unchanged, clearing any previous target on remount, and resetting cache when
 * the list is unmounted.
 */
export function syncScopedVirtualSpacers<TTarget extends SpacerStyleTarget>(
  state: ScopedSpacerState<TTarget>,
  target: TTarget | null | undefined,
  topHeight: number,
  bottomHeight: number,
  cssVarPrefix = '--og-vlist',
): boolean {
  if (!target) {
    if (state.target) {
      applyVirtualSpacerHeights(state.target, 0, 0, state.prefix)
    }
    state.target = null
    state.prefix = cssVarPrefix
    state.top = -1
    state.bottom = -1
    return false
  }
  const roundedTop = Math.max(0, Math.round(topHeight))
  const roundedBottom = Math.max(0, Math.round(bottomHeight))
  if (
    state.target === target &&
    state.prefix === cssVarPrefix &&
    state.top === roundedTop &&
    state.bottom === roundedBottom
  ) {
    return false
  }
  if (state.target && (state.target !== target || state.prefix !== cssVarPrefix)) {
    applyVirtualSpacerHeights(state.target, 0, 0, state.prefix)
  }
  state.target = target
  state.prefix = cssVarPrefix
  state.top = roundedTop
  state.bottom = roundedBottom
  applyVirtualSpacerHeights(target, roundedTop, roundedBottom, cssVarPrefix)
  return true
}

/**
 * Clear scoped virtual spacer heights for a given prefix on unmount or prefix
 * change without touching `document.documentElement`.
 */
export function clearScopedVirtualSpacers<TTarget extends SpacerStyleTarget>(
  state: ScopedSpacerState<TTarget>,
  fallbackTarget: TTarget | null | undefined,
  cssVarPrefix = '--og-vlist',
): void {
  const target = state.target ?? fallbackTarget ?? null
  if (target) {
    applyVirtualSpacerHeights(target, 0, 0, cssVarPrefix)
  }
  if (state.prefix === cssVarPrefix) {
    state.target = null
    state.top = -1
    state.bottom = -1
  }
}
