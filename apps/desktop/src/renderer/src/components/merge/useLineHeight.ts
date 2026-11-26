import { type RefObject, useLayoutEffect, useState } from 'react'

export const FALLBACK_LINE_HEIGHT = 20

/** Height of one line as the browser lays it out for `ref`, which carries the panes' line height. */
export function useLineHeight(ref: RefObject<HTMLElement | null>): number {
  const [height, setHeight] = useState(FALLBACK_LINE_HEIGHT)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const measure = () => setHeight(parseFloat(getComputedStyle(el).lineHeight) || FALLBACK_LINE_HEIGHT)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [ref])
  return height
}
