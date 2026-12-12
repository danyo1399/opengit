import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useUi, type TooltipState } from '@renderer/state/uiStore'
import { cx } from '@renderer/util/cx'

const HIDE_KEYS = new Set(['Escape', 'Enter', ' ', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Tab'])
const TOOLTIP_EDGE_MARGIN = 8
const TOOLTIP_GAP = 8

export interface TooltipAnchor {
  x: number
  top: number
  bottom: number
}

export interface TooltipSize {
  width: number
  height: number
}

export interface TooltipPosition {
  left: number
  top: number
  above: boolean
}

/** Position a tooltip centered over its anchor when possible, clamped within the viewport. */
export function positionTooltip(
  anchor: TooltipAnchor,
  size: TooltipSize,
  viewport: TooltipSize,
): TooltipPosition {
  const maxLeft = Math.max(TOOLTIP_EDGE_MARGIN, viewport.width - TOOLTIP_EDGE_MARGIN - size.width)
  const left = Math.min(Math.max(TOOLTIP_EDGE_MARGIN, anchor.x - size.width / 2), maxLeft)
  const above = anchor.top - TOOLTIP_GAP - size.height >= TOOLTIP_EDGE_MARGIN
  const top = above
    ? anchor.top - TOOLTIP_GAP - size.height
    : Math.min(anchor.bottom + TOOLTIP_GAP, Math.max(TOOLTIP_EDGE_MARGIN, viewport.height - TOOLTIP_EDGE_MARGIN - size.height))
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
 * Shows tooltips for any element carrying a `data-tip` or `data-tip-pills` attribute.
 * `data-tip-delay` overrides the hover delay in milliseconds.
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

    const onOver = (event: MouseEvent) => {
      const target = (event.target as Element | null)?.closest?.('[data-tip], [data-tip-pills]') ?? null
      if (target === current) return
      cancel()
      show(null)
      current = target
      if (!target) return
      const delay = Number(target.getAttribute('data-tip-delay') ?? 350)
      timer = window.setTimeout(() => {
        if (!target.isConnected) return
        const text = target.getAttribute('data-tip') ?? ''
        const pills = parseTooltipPills(target.getAttribute('data-tip-pills'))
        if (!text && pills.length === 0) return
        const rect = target.getBoundingClientRect()
        show({
          text,
          ...(pills.length > 0 ? { pills } : {}),
          x: rect.left + rect.width / 2,
          top: rect.top,
          bottom: rect.bottom,
        })
      }, Number.isFinite(delay) ? delay : 350)
    }

    const onKey = (event: KeyboardEvent) => {
      if (HIDE_KEYS.has(event.key)) hide()
    }

    document.addEventListener('mouseover', onOver)
    document.addEventListener('mousedown', hide, true)
    document.addEventListener('keydown', onKey, true)
    document.addEventListener('scroll', hide, true)
    window.addEventListener('blur', hide)
    return () => {
      cancel()
      document.removeEventListener('mouseover', onOver)
      document.removeEventListener('mousedown', hide, true)
      document.removeEventListener('keydown', onKey, true)
      document.removeEventListener('scroll', hide, true)
      window.removeEventListener('blur', hide)
    }
  }, [show])

  if (!tooltip) return null
  return <TooltipView {...tooltip} />
}

function TooltipView({ text, pills, x, top, bottom }: TooltipState) {
  const ref = useRef<HTMLDivElement>(null)
  const [position, setPosition] = useState<TooltipPosition | null>(null)
  const pillsKey = pills?.join('\0') ?? ''

  // Centre above the anchor when it fits, otherwise below it; never leave the window.
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    const { width, height } = element.getBoundingClientRect()
    const next = positionTooltip(
      { x, top, bottom },
      { width, height },
      { width: window.innerWidth, height: window.innerHeight },
    )
    setPosition((current) =>
      current && current.left === next.left && current.top === next.top && current.above === next.above
        ? current
        : next,
    )
  }, [x, top, bottom, text, pillsKey])

  return (
    <div
      ref={ref}
      className={cx('og-tooltip', pills && pills.length > 0 && 'og-tooltip--pills')}
      role="tooltip"
      style={{
        left: position?.left ?? 0,
        top: position?.top ?? 0,
        visibility: position ? 'visible' : 'hidden',
      }}
    >
      <TooltipContent text={text} pills={pills} />
    </div>
  )
}
