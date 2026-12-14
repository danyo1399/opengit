import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { useUi, type TooltipSide, type TooltipState } from '@renderer/state/uiStore'
import { cx } from '@renderer/util/cx'

export type { TooltipSide }

export const TOOLTIP_HIDE_KEYS = new Set(['Escape', 'Enter', ' ', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Tab'])
const TOOLTIP_EDGE_MARGIN = 8
export const TOOLTIP_GAP = 8
export const TOOLTIP_DEFAULT_DELAY = 350
const TOOLTIP_ARROW_INSET = 8
const MIN_SIDE_TOOLTIP_WIDTH = 160

export interface TooltipAnchor {
  x: number
  top: number
  bottom: number
  left?: number
  right?: number
  side?: TooltipSide
  /** Vertical alignment when placed beside its anchor: `'center'` (default) centers vertically; `'start'` aligns the tooltip's top edge with `top` (`right-start` / `left-start`). */
  verticalAlign?: 'center' | 'start'
}

export interface TooltipSize {
  width: number
  height: number
}

export interface TooltipPosition {
  left: number
  top: number
  above: boolean
  side?: TooltipSide
  arrowTop?: number
}

/**
 * Maximum width a side-placed tooltip can wrap to when its natural width exceeds
 * both horizontal sides, returning `undefined` when it fits or neither side has enough room.
 */
export function sideTooltipMaxWidth(
  anchor: TooltipAnchor,
  naturalWidth: number,
  viewportWidth: number,
  gap = TOOLTIP_GAP,
): number | undefined {
  if (!anchor.side) return undefined
  const availableLeft = Math.floor((anchor.left ?? anchor.x) - gap - TOOLTIP_EDGE_MARGIN)
  const availableRight = Math.floor(viewportWidth - TOOLTIP_EDGE_MARGIN - ((anchor.right ?? anchor.x) + gap))
  if (naturalWidth <= availableLeft || naturalWidth <= availableRight) return undefined
  const bestAvailable = Math.max(availableLeft, availableRight)
  return bestAvailable >= MIN_SIDE_TOOLTIP_WIDTH ? bestAvailable : undefined
}

/** Position a tooltip beside its anchor (when `side` is set and fits) or centered above/below it, clamped within the viewport. */
export function positionTooltip(
  anchor: TooltipAnchor,
  size: TooltipSize,
  viewport: TooltipSize,
  gap = TOOLTIP_GAP,
): TooltipPosition {
  if (anchor.side) {
    const anchorLeft = anchor.left ?? anchor.x
    const anchorRight = anchor.right ?? anchor.x
    const availableLeft = anchorLeft - gap - TOOLTIP_EDGE_MARGIN
    const availableRight = viewport.width - TOOLTIP_EDGE_MARGIN - (anchorRight + gap)
    const placedSide: TooltipSide | null =
      anchor.side === 'left'
        ? size.width <= availableLeft
          ? 'left'
          : size.width <= availableRight
            ? 'right'
            : null
        : size.width <= availableRight
          ? 'right'
          : size.width <= availableLeft
            ? 'left'
            : null

    if (placedSide) {
      const left =
        placedSide === 'left'
          ? Math.max(TOOLTIP_EDGE_MARGIN, anchorLeft - gap - size.width)
          : Math.min(anchorRight + gap, Math.max(TOOLTIP_EDGE_MARGIN, viewport.width - TOOLTIP_EDGE_MARGIN - size.width))
      const anchorCenterY = (anchor.top + anchor.bottom) / 2
      const maxTop = Math.max(TOOLTIP_EDGE_MARGIN, viewport.height - TOOLTIP_EDGE_MARGIN - size.height)
      const desiredTop = anchor.verticalAlign === 'start' ? anchor.top : anchorCenterY - size.height / 2
      const top = Math.min(Math.max(TOOLTIP_EDGE_MARGIN, desiredTop), maxTop)
      const maxArrowTop = Math.max(TOOLTIP_ARROW_INSET, size.height - TOOLTIP_ARROW_INSET)
      const arrowTop = Math.min(Math.max(TOOLTIP_ARROW_INSET, anchorCenterY - top), maxArrowTop)
      return { left, top, above: false, side: placedSide, arrowTop }
    }
  }

  const maxLeft = Math.max(TOOLTIP_EDGE_MARGIN, viewport.width - TOOLTIP_EDGE_MARGIN - size.width)
  const left = Math.min(Math.max(TOOLTIP_EDGE_MARGIN, anchor.x - size.width / 2), maxLeft)
  const above = anchor.top - gap - size.height >= TOOLTIP_EDGE_MARGIN
  const top = above
    ? anchor.top - gap - size.height
    : Math.min(anchor.bottom + gap, Math.max(TOOLTIP_EDGE_MARGIN, viewport.height - TOOLTIP_EDGE_MARGIN - size.height))
  return { left, top, above }
}

/** Serialize a list of pill labels into a `data-tip-pills` attribute value. */
export function serializeTooltipPills(pills: readonly string[]): string | undefined {
  const cleaned = pills.map((pill) => pill.trim()).filter(Boolean)
  return cleaned.length > 0 ? JSON.stringify(cleaned) : undefined
}

/** Parse a `data-tip-pills` attribute value into a list of non-empty pill labels. */
export function parseTooltipPills(raw: string | null): string[] {
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter(Boolean)
  } catch {
    return []
  }
}

/** Presentational body of a tooltip: optional text and optional label pills. */
export function TooltipContent({ text, pills }: Pick<TooltipState, 'text' | 'pills'>) {
  return (
    <>
      {text && <div className="og-tooltip__text">{text}</div>}
      {pills && pills.length > 0 && (
        <div className="og-tooltip__pills" data-testid="tooltip-pills">
          {pills.map((pill, index) => (
            <span key={`${pill}-${index}`} className="og-badge og-tooltip__pill">
              {pill}
            </span>
          ))}
        </div>
      )}
    </>
  )
}

/**
 * True when a captured `scroll` event on `target` can affect `current` (i.e. `target`
 * encloses it, or `current` is absent/disconnected so we fall back to hiding).
 */
export function shouldHandleTooltipScroll(target: unknown, current: { isConnected?: unknown } | null): boolean {
  if (!current || current.isConnected === false) return true
  if (target && typeof target === 'object' && typeof (target as { contains?: unknown }).contains === 'function') {
    try {
      return Boolean((target as { contains: (node: unknown) => boolean }).contains(current))
    } catch {
      return true
    }
  }
  return true
}

/**
 * Shows tooltips for any element carrying a `data-tip` or `data-tip-pills` attribute.
 * `data-tip-delay` overrides the hover delay in milliseconds.
 * `data-tip-side` (`"left"` or `"right"`) places the tooltip beside its anchor when it fits.
 */
export function TooltipHost() {
  const tooltip = useUi((state) => state.tooltip)
  const show = useUi((state) => state.showTooltip)

  useEffect(() => {
    let timer: number | undefined
    let current: Element | null = null

    const cancel = () => {
      window.clearTimeout(timer)
      timer = undefined
      current = null
    }
    const hide = () => {
      cancel()
      show(null)
    }

    const schedule = (target: Element) => {
      window.clearTimeout(timer)
      const delay = Number(target.getAttribute('data-tip-delay') ?? TOOLTIP_DEFAULT_DELAY)
      timer = window.setTimeout(() => {
        timer = undefined
        if (!target.isConnected) return
        const text = target.getAttribute('data-tip') ?? ''
        const pills = parseTooltipPills(target.getAttribute('data-tip-pills'))
        if (!text && pills.length === 0) return
        const rect = target.getBoundingClientRect()
        const rawSide = target.getAttribute('data-tip-side')
        const side: TooltipSide | undefined = rawSide === 'left' || rawSide === 'right' ? rawSide : undefined
        show({
          text,
          ...(pills.length > 0 ? { pills } : {}),
          x: rect.left + rect.width / 2,
          top: rect.top,
          bottom: rect.bottom,
          left: rect.left,
          right: rect.right,
          ...(side ? { side } : {}),
        })
      }, Number.isFinite(delay) ? delay : TOOLTIP_DEFAULT_DELAY)
    }

    const onOver = (event: MouseEvent) => {
      const target = (event.target as Element | null)?.closest?.('[data-tip], [data-tip-pills]') ?? null
      if (target === current) return
      cancel()
      show(null)
      current = target
      if (!target) return
      schedule(target)
    }

    const onScroll = (event: Event) => {
      if (!shouldHandleTooltipScroll(event.target, current)) return
      if (timer !== undefined && current?.isConnected && current.matches(':hover')) {
        schedule(current)
        return
      }
      hide()
    }

    const onKey = (event: KeyboardEvent) => {
      if (TOOLTIP_HIDE_KEYS.has(event.key)) hide()
    }

    document.addEventListener('mouseover', onOver)
    document.addEventListener('mousedown', hide, true)
    document.addEventListener('keydown', onKey, true)
    document.addEventListener('scroll', onScroll, true)
    window.addEventListener('blur', hide)
    return () => {
      cancel()
      document.removeEventListener('mouseover', onOver)
      document.removeEventListener('mousedown', hide, true)
      document.removeEventListener('keydown', onKey, true)
      document.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('blur', hide)
    }
  }, [show])

  if (!tooltip) return null
  return <TooltipView {...tooltip} />
}

function TooltipView({ text, pills, x, top, bottom, left, right, side }: TooltipState) {
  const ref = useRef<HTMLDivElement>(null)
  const [layout, setLayout] = useState<{ position: TooltipPosition; maxWidth?: number } | null>(null)
  const pillsKey = pills?.join('\0') ?? ''

  // Place beside the anchor when `side` is set and fits, otherwise centre above/below; never leave the window.
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    element.style.maxWidth = ''
    const anchor: TooltipAnchor = { x, top, bottom, left, right, side }
    const viewport: TooltipSize = { width: window.innerWidth, height: window.innerHeight }
    let { width, height } = element.getBoundingClientRect()
    const maxWidth = sideTooltipMaxWidth(anchor, width, viewport.width)
    if (maxWidth !== undefined) {
      element.style.maxWidth = `${maxWidth}px`
      ;({ width, height } = element.getBoundingClientRect())
    }
    const next = positionTooltip(anchor, { width, height }, viewport)
    setLayout((current) =>
      current &&
      current.maxWidth === maxWidth &&
      current.position.left === next.left &&
      current.position.top === next.top &&
      current.position.above === next.above &&
      current.position.side === next.side &&
      current.position.arrowTop === next.arrowTop
        ? current
        : { position: next, maxWidth },
    )
  }, [x, top, bottom, left, right, side, text, pillsKey])

  const position = layout?.position
  const style: CSSProperties & { '--tooltip-arrow-top'?: string } = {
    left: position?.left ?? 0,
    top: position?.top ?? 0,
    maxWidth: layout?.maxWidth,
    visibility: position ? 'visible' : 'hidden',
    ...(position?.arrowTop !== undefined ? { '--tooltip-arrow-top': `${position.arrowTop}px` } : {}),
  }

  return (
    <div
      ref={ref}
      className={cx('og-tooltip', pills && pills.length > 0 && 'og-tooltip--pills', position?.side && `og-tooltip--${position.side}`)}
      data-side={position?.side ?? (position ? (position.above ? 'top' : 'bottom') : undefined)}
      role="tooltip"
      style={style}
    >
      <TooltipContent text={text} pills={pills} />
    </div>
  )
}
