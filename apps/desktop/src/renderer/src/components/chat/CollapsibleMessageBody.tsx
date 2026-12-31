/**
 * Shared CSP-safe collapsible message body wrapper for bot chat transcripts
 * (Desktop `BotTranscriptItem` and Remote Web `TranscriptBubble`).
 *
 * Measures actual rendered height against the configured body line-height threshold
 * (default 30 visual lines; `0` disables collapsing), re-evaluates on threshold,
 * resize, zoom, font, and content changes, hides clipped focusable descendants from
 * keyboard/assistive navigation while collapsed, stays expanded during streaming,
 * and auto-expands on search/quote jump highlight.
 * Zero inline styles and zero Electron/preload dependencies.
 */
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ChevronDown, ChevronUp } from 'lucide-react'
import {
  computeMessageCollapseThresholdPx,
  createInitialMessageCollapseState,
  doesMessageBodyOverflow,
  isElementClippedByViewport,
  MESSAGE_COLLAPSE_MAX_LINES,
  MESSAGE_COLLAPSE_TOLERANCE_PX,
  parseComputedLineHeightPx,
  reconcileMessageCollapseState,
  shouldMessageBodyBeCollapsed,
  shouldShowMessageCollapseToggle,
  toggleMessageCollapseState,
} from '@shared/messageCollapse'
import { cx } from '@renderer/util/cx'
import { useVirtualRowHeightNotifier } from './useTranscriptVirtualizer'

const FOCUSABLE_SELECTOR =
  'a[href], button, input, select, textarea, summary, [tabindex], [contenteditable]:not([contenteditable="false"])'

interface SavedFocusAttrs {
  hadTabIndex: boolean
  prevTabIndex: string | null
  hadAriaHidden: boolean
  prevAriaHidden: string | null
}

// ---------------------------------------------------------------------------
// Shared lightweight global layout invalidation (zoom, UI scale, fonts, resize)
// ---------------------------------------------------------------------------

const layoutListeners = new Set<() => void>()
let teardownGlobalListeners: (() => void) | null = null
let globalNotifyFrame: number | null = null

function scheduleGlobalLayoutNotify(): void {
  if (globalNotifyFrame !== null) return
  const run = () => {
    globalNotifyFrame = null
    for (const listener of layoutListeners) {
      listener()
    }
  }
  if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
    globalNotifyFrame = window.requestAnimationFrame(run)
  } else {
    run()
  }
}

function subscribeGlobalLayoutChanges(listener: () => void): () => void {
  layoutListeners.add(listener)
  if (layoutListeners.size === 1 && typeof window !== 'undefined' && typeof document !== 'undefined') {
    const onResize = () => scheduleGlobalLayoutNotify()
    window.addEventListener('resize', onResize, { passive: true })

    let attrObserver: MutationObserver | null = null
    if (typeof MutationObserver !== 'undefined' && document.documentElement) {
      attrObserver = new MutationObserver(() => scheduleGlobalLayoutNotify())
      attrObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-zoom', 'data-ui-scale'],
      })
    }

    const fonts = document.fonts
    const onFontsDone = () => scheduleGlobalLayoutNotify()
    let fontsCancelled = false
    if (fonts) {
      if (typeof fonts.addEventListener === 'function') {
        fonts.addEventListener('loadingdone', onFontsDone)
      }
      if (fonts.status !== 'loaded' && fonts.ready && typeof fonts.ready.then === 'function') {
        void fonts.ready.then(() => {
          if (!fontsCancelled) scheduleGlobalLayoutNotify()
        })
      }
    }

    teardownGlobalListeners = () => {
      fontsCancelled = true
      window.removeEventListener('resize', onResize)
      attrObserver?.disconnect()
      if (fonts && typeof fonts.removeEventListener === 'function') {
        fonts.removeEventListener('loadingdone', onFontsDone)
      }
      if (globalNotifyFrame !== null && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(globalNotifyFrame)
        globalNotifyFrame = null
      }
    }
  }

  return () => {
    layoutListeners.delete(listener)
    if (layoutListeners.size === 0 && teardownGlobalListeners) {
      teardownGlobalListeners()
      teardownGlobalListeners = null
    }
  }
}

function restoreSavedFocusAttrs(el: HTMLElement, saved: SavedFocusAttrs): void {
  if (saved.hadTabIndex && saved.prevTabIndex !== null) {
    el.setAttribute('tabindex', saved.prevTabIndex)
  } else {
    el.removeAttribute('tabindex')
  }
  if (saved.hadAriaHidden && saved.prevAriaHidden !== null) {
    el.setAttribute('aria-hidden', saved.prevAriaHidden)
  } else {
    el.removeAttribute('aria-hidden')
  }
}

function syncClippedFocusables(
  viewportEl: HTMLElement | null,
  contentEl: HTMLElement | null,
  isCollapsed: boolean,
  maxHeightPx: number,
  savedMap: Map<HTMLElement, SavedFocusAttrs>,
): void {
  if (!isCollapsed || !viewportEl || !contentEl) {
    for (const [el, saved] of savedMap) {
      restoreSavedFocusAttrs(el, saved)
    }
    savedMap.clear()
    return
  }

  const vpRect = viewportEl.getBoundingClientRect()
  const hasViewportRect = Number.isFinite(vpRect.height) && vpRect.height > 0
  const currentlyClipped = new Set<HTMLElement>()
  const candidates = contentEl.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)

  for (const el of candidates) {
    let clipped: boolean
    if (hasViewportRect) {
      clipped = isElementClippedByViewport(el.getBoundingClientRect(), vpRect)
    } else if (el.offsetHeight > 0 || el.offsetTop > 0) {
      clipped = el.offsetTop + el.offsetHeight > maxHeightPx + MESSAGE_COLLAPSE_TOLERANCE_PX
    } else {
      clipped = true
    }
    if (!clipped) continue

    currentlyClipped.add(el)
    if (!savedMap.has(el)) {
      savedMap.set(el, {
        hadTabIndex: el.hasAttribute('tabindex'),
        prevTabIndex: el.getAttribute('tabindex'),
        hadAriaHidden: el.hasAttribute('aria-hidden'),
        prevAriaHidden: el.getAttribute('aria-hidden'),
      })
    }
    if (el.getAttribute('tabindex') !== '-1') {
      el.setAttribute('tabindex', '-1')
    }
    if (el.getAttribute('aria-hidden') !== 'true') {
      el.setAttribute('aria-hidden', 'true')
    }
    if (typeof document !== 'undefined' && document.activeElement === el) {
      el.blur()
    }
  }

  for (const [el, saved] of savedMap) {
    if (!currentlyClipped.has(el)) {
      restoreSavedFocusAttrs(el, saved)
      savedMap.delete(el)
    }
  }
}

export interface CollapsibleMessageBodyProps {
  /** Stable ephemeral reset key (botId + messageId + session epoch). */
  resetKey: string
  /** Typography variant matching the rendered body ('markdown' | 'plain'). */
  variant: 'markdown' | 'plain'
  /** Active streaming assistant messages remain expanded with no clamp or toggle. */
  streaming?: boolean
  /** When true (search or quote jump highlight), auto-expands the body. */
  autoExpand?: boolean
  /** Optional monotonic jump counter so repeat jumps during an active highlight still re-expand. */
  autoExpandSeq?: number
  /** Content signature triggering re-measurement when body text changes. */
  contentSignature?: string
  /** Profile visual line threshold (`0` disables collapsing; defaults to 30). */
  maxLines?: number
  /** Optional className added to the outer wrapper. */
  className?: string
  /** Optional data-testid for the outer wrapper (defaults to 'bot-message-body'). */
  testId?: string
  children: ReactNode
}

export function CollapsibleMessageBody({
  resetKey,
  variant,
  streaming = false,
  autoExpand = false,
  autoExpandSeq,
  contentSignature,
  maxLines,
  className,
  testId = 'bot-message-body',
  children,
}: CollapsibleMessageBodyProps) {
  const bodyId = useId()
  const viewportRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const savedFocusMapRef = useRef<Map<HTMLElement, SavedFocusAttrs>>(new Map())
  const lastMaxHeightPxRef = useRef(0)
  const pendingUserToggleRef = useRef(false)
  const notifyVirtualRowHeight = useVirtualRowHeightNotifier()
  const notifyVirtualRowHeightRef = useRef(notifyVirtualRowHeight)
  notifyVirtualRowHeightRef.current = notifyVirtualRowHeight

  const [collapseState, setCollapseState] = useState(() =>
    createInitialMessageCollapseState(resetKey, autoExpand, autoExpandSeq),
  )
  const [measureState, setMeasureState] = useState<{ measured: boolean; overflows: boolean }>({
    measured: false,
    overflows: false,
  })
  const overflows = measureState.overflows
  const measured = measureState.measured

  // StrictMode-safe synchronous reconciliation for resetKey changes and auto-expand
  // triggers so bot switches / New conversation / reconnects reset cleanly and
  // search/quote jumps expand immediately without a collapsed flash.
  const state = reconcileMessageCollapseState(collapseState, {
    resetKey,
    autoExpand,
    autoExpandSeq,
  })
  if (state !== collapseState) {
    setCollapseState(state)
  }

  const effectiveMaxLines =
    maxLines === undefined || !Number.isFinite(maxLines)
      ? MESSAGE_COLLAPSE_MAX_LINES
      : maxLines <= 0
        ? 0
        : Math.floor(maxLines)
  const collapseDisabled = effectiveMaxLines <= 0

  const effectiveExpanded = state.expanded

  const isCollapsed = shouldMessageBodyBeCollapsed({
    overflows,
    expanded: effectiveExpanded,
    streaming,
    maxLines: effectiveMaxLines,
  })
  // Proactively cap viewport max-height on initial unmeasured mount when collapsing is
  // enabled and not streaming/expanded so tall messages entering virtualized overscan
  // never flash or measure at full multi-screen height before useEffect confirms overflow.
  // Short messages (<= maxLines) are unaffected by the CSS variable max-height and drop
  // the clamp immediately once measured; when maxLines <= 0, clamping is skipped completely.
  const isClamped = !collapseDisabled && !streaming && !effectiveExpanded && (!measured || overflows)
  const showToggle = shouldShowMessageCollapseToggle({
    overflows,
    streaming,
    maxLines: effectiveMaxLines,
  })

  const isCollapsedRef = useRef(isCollapsed)
  isCollapsedRef.current = isCollapsed

  const measure = useRef<() => void>(() => {})
  measure.current = () => {
    if (collapseDisabled) {
      lastMaxHeightPxRef.current = 0
      setMeasureState((prev) =>
        prev.overflows || !prev.measured ? { measured: true, overflows: false } : prev,
      )
      syncClippedFocusables(null, null, false, 0, savedFocusMapRef.current)
      return
    }
    const viewportEl = viewportRef.current
    const contentEl = contentRef.current
    if (!viewportEl || !contentEl || streaming) {
      if (streaming) {
        setMeasureState((prev) =>
          prev.overflows || prev.measured ? { measured: false, overflows: false } : prev,
        )
      }
      return
    }
    const style =
      typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
        ? window.getComputedStyle(viewportEl)
        : null
    const lineHeightPx = parseComputedLineHeightPx(style?.lineHeight, style?.fontSize)
    const thresholdPx = computeMessageCollapseThresholdPx(lineHeightPx, effectiveMaxLines)
    lastMaxHeightPxRef.current = thresholdPx
    const contentHeight = Math.max(contentEl.scrollHeight, contentEl.offsetHeight)
    const nextOverflows = doesMessageBodyOverflow(contentHeight, lineHeightPx, effectiveMaxLines)
    setMeasureState((prev) =>
      prev.measured && prev.overflows === nextOverflows
        ? prev
        : { measured: true, overflows: nextOverflows },
    )
    if (isCollapsedRef.current) {
      syncClippedFocusables(viewportEl, contentEl, true, thresholdPx, savedFocusMapRef.current)
    }
  }

  // Post-commit measurement (useEffect, NOT useLayoutEffect) so parent
  // useTranscriptVirtualizer's useLayoutEffect always applies virtualized spacers
  // BEFORE any layout reads happen — preventing temporary scrollHeight shrinkage
  // clamping while `--clamped` already caps overflowing bodies on initial render.
  useEffect(() => {
    measure.current()
  }, [resetKey, variant, streaming, contentSignature, effectiveMaxLines])

  // Synchronously notify the enclosing virtualizer row ONLY when a post-mount
  // state commit changes toggle visibility, collapsed/expanded state, or the
  // active clamped line threshold (never on initial mount, so parent applySpacers
  // always runs first). User-initiated Show more / Show less toggles pass
  // `{ preserveScroll: true }` so the transcript viewport stays anchored instead
  // of jumping to bottom; automatic maxLines changes pass `undefined`.
  const prevRowLayoutRef = useRef<{
    resetKey: string
    showToggle: boolean
    isCollapsed: boolean
    maxLines: number
  } | null>(null)
  useLayoutEffect(() => {
    const prev = prevRowLayoutRef.current
    prevRowLayoutRef.current = { resetKey, showToggle, isCollapsed, maxLines: effectiveMaxLines }
    const isUserToggle = pendingUserToggleRef.current
    pendingUserToggleRef.current = false
    if (!prev) return
    const collapseStateChanged = prev.showToggle !== showToggle || prev.isCollapsed !== isCollapsed
    const clampedThresholdChanged =
      prev.maxLines !== effectiveMaxLines && (isCollapsed || prev.isCollapsed)
    if (collapseStateChanged || clampedThresholdChanged) {
      const preserveScroll = isUserToggle && prev.resetKey === resetKey
      notifyVirtualRowHeightRef.current?.(preserveScroll ? { preserveScroll: true } : undefined)
    }
  }, [resetKey, showToggle, isCollapsed, effectiveMaxLines, collapseState])

  // Update clipped focusable elements whenever collapse state, threshold, or content changes.
  useEffect(() => {
    syncClippedFocusables(
      viewportRef.current,
      contentRef.current,
      isCollapsed,
      lastMaxHeightPxRef.current,
      savedFocusMapRef.current,
    )
  }, [isCollapsed, overflows, measured, contentSignature, resetKey, effectiveMaxLines])

  // Clean up any modified focusable attributes on unmount.
  useEffect(
    () => () => {
      syncClippedFocusables(null, null, false, 0, savedFocusMapRef.current)
    },
    [],
  )

  // Re-evaluate overflow on container/content resize, Display Zoom, UI scale, and font loading.
  useEffect(() => {
    if (streaming || collapseDisabled) return
    const contentEl = contentRef.current
    const viewportEl = viewportRef.current
    if (!contentEl || !viewportEl) return

    let ro: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => {
        measure.current()
      })
      ro.observe(contentEl)
      ro.observe(viewportEl)
    }

    const unsubGlobal = subscribeGlobalLayoutChanges(() => {
      measure.current()
    })

    return () => {
      ro?.disconnect()
      unsubGlobal()
    }
  }, [streaming, collapseDisabled, resetKey])

  return (
    <div
      className={cx(
        'og-msg-collapse',
        isCollapsed && 'og-msg-collapse--collapsed',
        showToggle && !isCollapsed && 'og-msg-collapse--expanded',
        className,
      )}
      data-testid={testId}
      data-collapsible="true"
      data-overflow={overflows && !streaming && !collapseDisabled ? 'true' : 'false'}
      data-collapsed={isCollapsed ? 'true' : 'false'}
    >
      <div
        ref={viewportRef}
        id={bodyId}
        className={cx(
          'og-msg-collapse__viewport',
          variant === 'markdown' ? 'og-msg-collapse__viewport--markdown' : 'og-msg-collapse__viewport--plain',
          isClamped && 'og-msg-collapse__viewport--clamped',
          isCollapsed && 'og-msg-collapse__viewport--collapsed',
        )}
      >
        <div ref={contentRef} className="og-msg-collapse__content">
          {children}
        </div>
      </div>
      {showToggle && (
        <button
          type="button"
          className="og-msg-collapse__toggle"
          aria-expanded={effectiveExpanded}
          aria-controls={bodyId}
          data-testid="bot-message-collapse-toggle"
          data-expanded={effectiveExpanded ? 'true' : 'false'}
          onClick={() => {
            pendingUserToggleRef.current = true
            setCollapseState(toggleMessageCollapseState)
          }}
        >
          <span>{effectiveExpanded ? 'Show less' : 'Show more'}</span>
          {effectiveExpanded ? (
            <ChevronUp className="og-msg-collapse__toggle-icon" aria-hidden />
          ) : (
            <ChevronDown className="og-msg-collapse__toggle-icon" aria-hidden />
          )}
        </button>
      )}
    </div>
  )
}
