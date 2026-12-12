/**
 * Lazy Mermaid loader, theme configuration, serialized render queue, and bounded LRU SVG cache.
 */
import type { Mermaid } from 'mermaid'

export type MermaidTheme = 'dark' | 'light'

interface CachedDiagram {
  idPrefix: string
  svg: string
}

const MAX_CACHE_ENTRIES = 64

let mermaidPromise: Promise<Mermaid> | null = null
let activeTheme: MermaidTheme | null = null
let renderQueue: Promise<void> = Promise.resolve()
let renderSeq = 0
const svgCache = new Map<string, CachedDiagram>()

/** True when a fenced code block's className targets Mermaid. */
export function isMermaidLanguage(className: string | undefined): boolean {
  const named = /language-([\w#+.-]+)/.exec(className ?? '')?.[1].toLowerCase()
  return named === 'mermaid'
}

/** Mermaid configuration synchronized to the app's light/dark theme. */
export function mermaidConfigForTheme(theme: MermaidTheme) {
  return {
    startOnLoad: false,
    securityLevel: 'strict' as const,
    theme: theme === 'dark' ? ('dark' as const) : ('default' as const),
    suppressErrorRendering: true,
    fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif",
    themeVariables: {
      darkMode: theme === 'dark',
      background: 'transparent',
    },
  }
}

function cacheKey(code: string, theme: MermaidTheme): string {
  return `${theme}\0${code}`
}

function setCachedSvg(key: string, entry: CachedDiagram): void {
  if (svgCache.has(key)) {
    svgCache.delete(key)
  } else if (svgCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = svgCache.keys().next().value
    if (oldest !== undefined) svgCache.delete(oldest)
  }
  svgCache.set(key, entry)
}

function loadMermaid(): Promise<Mermaid> {
  if (!mermaidPromise) {
    mermaidPromise = import('mermaid')
      .then((mod) => mod.default)
      .catch((cause) => {
        mermaidPromise = null
        throw cause
      })
  }
  return mermaidPromise
}

/**
 * Returns a cached SVG for `(code, theme)` if available, rewriting its internal
 * ID prefix so duplicate diagrams on the same page never share SVG/marker IDs.
 */
export function getCachedMermaidSvg(code: string, theme: MermaidTheme): string | undefined {
  const key = cacheKey(code, theme)
  const entry = svgCache.get(key)
  if (!entry) return undefined
  svgCache.delete(key)
  svgCache.set(key, entry)
  const nextId = `og-mermaid-${++renderSeq}`
  return entry.svg.replaceAll(entry.idPrefix, nextId)
}

/**
 * Renders a Mermaid diagram definition into sanitized SVG markup using a serialized
 * queue so concurrent renders and theme switches never race on Mermaid's global state.
 */
export function renderMermaidDiagram(code: string, theme: MermaidTheme): Promise<string> {
  const cached = getCachedMermaidSvg(code, theme)
  if (cached !== undefined) return Promise.resolve(cached)

  const task = async (): Promise<string> => {
    const insideCache = getCachedMermaidSvg(code, theme)
    if (insideCache !== undefined) return insideCache

    const mermaid = await loadMermaid()
    if (activeTheme !== theme) {
      mermaid.initialize(mermaidConfigForTheme(theme))
      activeTheme = theme
    }

    const id = `og-mermaid-${++renderSeq}`
    try {
      const { svg } = await mermaid.render(id, code)
      setCachedSvg(cacheKey(code, theme), { idPrefix: id, svg })
      return svg
    } finally {
      if (typeof document !== 'undefined') {
        document.getElementById(id)?.remove()
        document.getElementById(`d${id}`)?.remove()
      }
    }
  }

  const result = renderQueue.then(task, task)
  renderQueue = result.then(
    () => undefined,
    () => undefined,
  )
  return result
}
