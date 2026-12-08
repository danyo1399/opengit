import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useUi, type TooltipState } from '@renderer/state/uiStore'

const HIDE_KEYS = new Set(['Escape', 'Enter', ' ', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Tab'])

/**
 * Shows tooltips for any element carrying a `data-tip` attribute.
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
      const target = (event.target as Element | null)?.closest?.('[data-tip]') ?? null
      if (target === current) return
      cancel()
      show(null)
      current = target
      if (!target) return
      const delay = Number(target.getAttribute('data-tip-delay') ?? 350)
      timer = window.setTimeout(() => {
        if (!target.isConnected) return
        const text = target.getAttribute('data-tip') ?? ''
        if (!text) return
        const rect = target.getBoundingClientRect()
        show({ text, x: rect.left + rect.width / 2, top: rect.top, bottom: rect.bottom })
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

function TooltipView({ text, x, top, bottom }: TooltipState) {
  const ref = useRef<HTMLDivElement>(null)
  const [position, setPosition] = useState({ left: x, above: true })

  // Centre above the anchor when it fits, otherwise below it; never leave the window.
  useLayoutEffect(() => {
    const { width, height } = ref.current?.getBoundingClientRect() ?? { width: 0, height: 0 }
    const left = Math.min(Math.max(8 + width / 2, x), window.innerWidth - 8 - width / 2)
    setPosition({ left, above: top - 8 - height >= 8 })
  }, [x, top, bottom, text])

  return (
    <div
      ref={ref}
      className="og-tooltip"
      role="tooltip"
      style={{ left: position.left, top: position.above ? top - 8 : bottom + 8, transform: position.above ? 'translate(-50%, -100%)' : 'translate(-50%, 0)' }}
    >
      {text}
    </div>
  )
}
