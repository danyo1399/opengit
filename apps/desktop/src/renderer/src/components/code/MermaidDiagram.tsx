/**
 * Renders fenced `mermaid` code blocks as themed SVG diagrams with Source/Diagram toggle,
 * copy-to-clipboard button, safe external link handling, and error fallback.
 */
import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import { AlertTriangle, Check, Code2, Copy, Eye } from 'lucide-react'
import { isAllowedExternalUrl } from '@shared/externalLinks'
import { errorMessage } from '@renderer/api/client'
import { useApp } from '@renderer/state/appStore'
import { toast } from '@renderer/state/uiStore'
import { cx } from '@renderer/util/cx'
import { openExternalUrl } from '@renderer/util/externalLinks'
import { getCachedMermaidSvg, renderMermaidDiagram } from '@renderer/util/mermaidRender'

interface MermaidDiagramProps {
  code: string
  renderSource: () => ReactNode
}

type RenderState =
  | { status: 'loading' }
  | { status: 'ready'; svg: string; renderedCode: string }
  | { status: 'error'; message: string }

function MermaidCopyButton({ code }: { code: string }) {
  const [copied, setCopied] = useState(false)
  const timer = useRef<number | null>(null)

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current)
    },
    [],
  )

  const copy = () => {
    void navigator.clipboard.writeText(code).then(
      () => {
        setCopied(true)
        if (timer.current !== null) window.clearTimeout(timer.current)
        timer.current = window.setTimeout(() => setCopied(false), 1500)
      },
      (cause) => toast('error', 'The diagram source could not be copied', errorMessage(cause)),
    )
  }

  return (
    <button
      type="button"
      className={cx('og-markdown__mermaid-btn', copied && 'og-markdown__mermaid-btn--done')}
      aria-label={copied ? 'Copied' : 'Copy diagram source'}
      data-tip={copied ? 'Copied' : 'Copy diagram source'}
      data-testid="markdown-mermaid-copy"
      onClick={(event) => {
        event.stopPropagation()
        copy()
      }}
    >
      {copied ? <Check className="og-btn__icon" aria-hidden /> : <Copy className="og-btn__icon" aria-hidden />}
    </button>
  )
}

/** Renders a Mermaid diagram synchronized with the app theme, with fallback to raw source on parse errors. */
export function MermaidDiagram({ code, renderSource }: MermaidDiagramProps) {
  const theme = useApp((state) => state.settings.theme)
  const [showSource, setShowSource] = useState(false)
  const [renderState, setRenderState] = useState<RenderState>(() => {
    const cached = getCachedMermaidSvg(code, theme)
    return cached !== undefined ? { status: 'ready', svg: cached, renderedCode: code } : { status: 'loading' }
  })

  useEffect(() => {
    let cancelled = false
    const cached = getCachedMermaidSvg(code, theme)
    if (cached !== undefined) {
      setRenderState({ status: 'ready', svg: cached, renderedCode: code })
      return
    }

    setRenderState((prev) => (prev.status === 'ready' && prev.renderedCode === code ? prev : { status: 'loading' }))
    void renderMermaidDiagram(code, theme).then(
      (svg) => {
        if (!cancelled) setRenderState({ status: 'ready', svg, renderedCode: code })
      },
      (cause) => {
        if (!cancelled) setRenderState({ status: 'error', message: errorMessage(cause) })
      },
    )

    return () => {
      cancelled = true
    }
  }, [code, theme])

  const handleSvgClick = (event: MouseEvent<HTMLDivElement>) => {
    const anchor = event.target instanceof Element ? event.target.closest('a') : null
    if (!anchor) return
    event.preventDefault()
    const href =
      anchor.getAttribute('href') ??
      anchor.getAttribute('xlink:href') ??
      anchor.getAttributeNS('http://www.w3.org/1999/xlink', 'href')
    const trimmed = href?.trim()
    if (trimmed && isAllowedExternalUrl(trimmed)) {
      void openExternalUrl(trimmed)
    }
  }

  return (
    <div className="og-markdown__mermaid" data-testid="markdown-mermaid">
      {renderState.status === 'error' ? (
        <>
          <div className="og-markdown__mermaid-error" data-testid="markdown-mermaid-error">
            <AlertTriangle className="og-btn__icon" aria-hidden />
            <span>Could not render Mermaid diagram: {renderState.message}</span>
          </div>
          <div className="og-markdown__mermaid-source">
            <div className="og-markdown__mermaid-actions">
              <MermaidCopyButton code={code} />
            </div>
            {renderSource()}
          </div>
        </>
      ) : (
        <>
          <div className="og-markdown__mermaid-actions">
            <button
              type="button"
              className="og-markdown__mermaid-btn og-markdown__mermaid-btn--text"
              aria-pressed={showSource}
              data-tip={showSource ? 'Show rendered diagram' : 'Show diagram source'}
              data-testid="markdown-mermaid-toggle"
              onClick={() => setShowSource((prev) => !prev)}
            >
              {showSource ? <Eye className="og-btn__icon" aria-hidden /> : <Code2 className="og-btn__icon" aria-hidden />}
              <span>{showSource ? 'Diagram' : 'Source'}</span>
            </button>
            <MermaidCopyButton code={code} />
          </div>
          {showSource ? (
            <div className="og-markdown__mermaid-source">{renderSource()}</div>
          ) : renderState.status === 'ready' ? (
            <div
              className="og-markdown__mermaid-canvas"
              data-testid="markdown-mermaid-svg"
              onClick={handleSvgClick}
              dangerouslySetInnerHTML={{ __html: renderState.svg }}
            />
          ) : (
            <div className="og-markdown__mermaid-loading">Rendering diagram…</div>
          )}
        </>
      )}
    </div>
  )
}
