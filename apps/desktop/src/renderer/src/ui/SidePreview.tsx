import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useUi } from '@renderer/state/uiStore'
import { cx } from '@renderer/util/cx'
import {
  positionTooltip,
  shouldHandleTooltipScroll,
  sideTooltipMaxWidth,
  TOOLTIP_DEFAULT_DELAY,
  TOOLTIP_GAP,
  TOOLTIP_HIDE_KEYS,
  type TooltipAnchor,
  type TooltipPosition,
  type TooltipSide,
  type TooltipSize,
} from './Tooltip'

export type PanelSide = 'left' | 'right'

export interface SidePreviewAnchorRect {
  top: number
  bottom: number
  left: number
  right: number
}

export interface SidePreviewProps {
  /** Which side panel the hovered anchor belongs to; determines which direction the preview opens. */
  side: PanelSide
  /** Currently hovered anchor element, or `null` when nothing is hovered. */
  anchorEl: HTMLElement | null
  children: ReactNode
  /** Hover delay in milliseconds before showing the preview. Defaults to `TOOLTIP_DEFAULT_DELAY`. */
  delay?: number
  /** Horizontal gap in pixels between the anchor and the preview popup. Defaults to `TOOLTIP_GAP`. */
  gap?: number
  className?: string
}

/** Map a panel side to the tooltip placement direction (`left` panel opens to the `right`, and vice versa). */
export function panelSideToTooltipSide(side: PanelSide): TooltipSide {
  return side === 'left' ? 'right' : 'left'
}

function toTooltipAnchor(side: PanelSide, anchorRect: SidePreviewAnchorRect): TooltipAnchor {
  return {
    x: (anchorRect.left + anchorRect.right) / 2,
    top: anchorRect.top,
    bottom: anchorRect.bottom,
    left: anchorRect.left,
    right: anchorRect.right,
    side: panelSideToTooltipSide(side),
    verticalAlign: 'start',
  }
}

/** Maximum width a side preview can wrap to when its natural width exceeds both horizontal sides. */
export function sidePreviewMaxWidth(
  side: PanelSide,
  anchorRect: SidePreviewAnchorRect,
  naturalWidth: number,
  viewportWidth: number,
  gap = TOOLTIP_GAP,
): number | undefined {
  return sideTooltipMaxWidth(toTooltipAnchor(side, anchorRect), naturalWidth, viewportWidth, gap)
}

/** Position a side preview beside its anchor with `right-start` / `left-start` alignment and narrow-window fallbacks. */
export function positionSidePreview(
  side: PanelSide,
  anchorRect: SidePreviewAnchorRect,
  size: TooltipSize,
  viewport: TooltipSize,
  gap = TOOLTIP_GAP,
): TooltipPosition {
  return positionTooltip(toTooltipAnchor(side, anchorRect), size, viewport, gap)
}

/**
 * Shared hover preview portaled to `document.body` beside a left or right panel row.
 * Requiring `side` makes opening away from the panel an API invariant rather than per-call-site logic.
 */
export function SidePreview({
  side,
  anchorEl,
  children,
  delay = TOOLTIP_DEFAULT_DELAY,
  gap = TOOLTIP_GAP,
  className,
}: SidePreviewProps) {
  const suppressed = useUi((state) => state.menu !== null || state.dialog !== null)
  const [visible, setVisible] = useState(false)
  const [layout, setLayout] = useState<{ position: TooltipPosition; maxWidth?: number } | null>(null)
  const popupRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    setVisible(false)
    setLayout(null)
    if (!anchorEl || suppressed) return

    let timer: number | undefined
    const wait = Number.isFinite(delay) && delay >= 0 ? delay : TOOLTIP_DEFAULT_DELAY

    const cancel = () => {
      window.clearTimeout(timer)
      timer = undefined
    }

    const hide = () => {
      cancel()
      setVisible(false)
      setLayout(null)
    }

    const schedule = () => {
      cancel()
      if (wait === 0) {
        if (anchorEl.isConnected) setVisible(true)
        return
      }
      timer = window.setTimeout(() => {
        timer = undefined
        if (anchorEl.isConnected) setVisible(true)
      }, wait)
    }

    const onScroll = (event: Event) => {
      if (!shouldHandleTooltipScroll(event.target, anchorEl)) return
      if (timer !== undefined && anchorEl.isConnected && anchorEl.matches(':hover')) {
        schedule()
        return
      }
      hide()
    }

    const onKey = (event: KeyboardEvent) => {
      if (TOOLTIP_HIDE_KEYS.has(event.key)) hide()
    }

    schedule()
    document.addEventListener('mousedown', hide, true)
    document.addEventListener('keydown', onKey, true)
    document.addEventListener('scroll', onScroll, true)
    window.addEventListener('blur', hide)
    return () => {
      cancel()
      document.removeEventListener('mousedown', hide, true)
      document.removeEventListener('keydown', onKey, true)
      document.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('blur', hide)
    }
  }, [anchorEl, delay, suppressed])

  useLayoutEffect(() => {
    if (!visible || !anchorEl) return

    const update = () => {
      const element = popupRef.current
      if (!element || !anchorEl.isConnected) {
        setVisible(false)
        setLayout(null)
        return
      }

      element.style.maxWidth = ''
      const rect = anchorEl.getBoundingClientRect()
      const viewport: TooltipSize = { width: window.innerWidth, height: window.innerHeight }
      let { width, height } = element.getBoundingClientRect()
      const maxWidth = sidePreviewMaxWidth(side, rect, width, viewport.width, gap)
      if (maxWidth !== undefined) {
        element.style.maxWidth = `${maxWidth}px`
        ;({ width, height } = element.getBoundingClientRect())
      }
      const next = positionSidePreview(side, rect, { width, height }, viewport, gap)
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
    }

    update()
    window.addEventListener('resize', update)
    return () => window.removeEventListener('resize', update)
  }, [visible, anchorEl, side, gap, children])

  if (!visible || !anchorEl || suppressed || children == null || children === false || typeof document === 'undefined') {
    return null
  }

  const position = layout?.position
  const style: CSSProperties & { '--tooltip-arrow-top'?: string } = {
    left: position?.left ?? 0,
    top: position?.top ?? 0,
    maxWidth: layout?.maxWidth,
    visibility: position ? 'visible' : 'hidden',
    ...(position?.arrowTop !== undefined ? { '--tooltip-arrow-top': `${position.arrowTop}px` } : {}),
  }

  return createPortal(
    <div
      ref={popupRef}
      className={cx('og-tooltip', className, position?.side && `og-tooltip--${position.side}`)}
      data-side={position?.side ?? (position ? (position.above ? 'top' : 'bottom') : undefined)}
      role="tooltip"
      style={style}
    >
      {children}
    </div>,
    document.body,
  )
}
