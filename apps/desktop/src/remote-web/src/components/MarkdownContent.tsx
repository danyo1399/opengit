/**
 * Lightweight, CSP-safe Markdown renderer for the Remote Web client.
 * Renders GFM headings, lists, tables, blockquotes, links, and fenced code
 * blocks with copy-to-clipboard buttons. Zero Electron dependencies.
 */
import { createContext, memo, useContext, useEffect, useRef, useState, type ComponentProps } from 'react'
import { Check, Copy } from 'lucide-react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { cx } from '@renderer/util/cx'
import { extractCodeBlockText, findCodeChild, hastClassName, isFencedCodeBlock, type HastNode } from '@renderer/util/markdownCode'

const REMARK_PLUGINS = [remarkGfm]

const SourceContext = createContext('')

function CodeCopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  const timer = useRef<number | null>(null)

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current)
    },
    [],
  )

  const handleCopy = () => {
    void navigator.clipboard.writeText(text).then(
      () => {
        setCopied(true)
        if (timer.current !== null) window.clearTimeout(timer.current)
        timer.current = window.setTimeout(() => setCopied(false), 1500)
      },
      () => undefined,
    )
  }

  return (
    <button
      type="button"
      className={cx('rw-md__code-copy', copied && 'rw-md__code-copy--done')}
      aria-label={copied ? 'Copied' : 'Copy code'}
      data-testid="markdown-code-copy"
      onClick={(event) => {
        event.stopPropagation()
        handleCopy()
      }}
    >
      {copied ? <Check className="rw-icon" aria-hidden /> : <Copy className="rw-icon" aria-hidden />}
    </button>
  )
}

function MarkdownPre({ node, children }: ComponentProps<'pre'> & { node?: HastNode }) {
  const source = useContext(SourceContext)
  const codeNode = findCodeChild(node)
  if (!codeNode) return <pre>{children}</pre>
  const className = hastClassName(codeNode)
  const text = extractCodeBlockText(codeNode)
  const fenced = isFencedCodeBlock(source, node?.position?.start?.offset ?? codeNode.position?.start?.offset)

  return (
    <div className="rw-md__code-wrap">
      {fenced && <CodeCopyButton text={text} />}
      <pre>
        <code className={cx('rw-md__code', className)}>{text}</code>
      </pre>
    </div>
  )
}

function isSafeExternalHref(href: string | undefined): boolean {
  if (!href) return false
  return /^https?:\/\//i.test(href) || /^mailto:/i.test(href)
}

const COMPONENTS: Components = {
  pre: MarkdownPre as Components['pre'],
  a: ({ href, children }) =>
    isSafeExternalHref(href) ? (
      <a href={href} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    ) : (
      <span className="rw-md__plain-link">{children}</span>
    ),
}

export const MarkdownContent = memo(function MarkdownContent({ source }: { source: string }) {
  return (
    <div className="rw-md selectable">
      <SourceContext.Provider value={source}>
        <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={COMPONENTS}>
          {source}
        </ReactMarkdown>
      </SourceContext.Provider>
    </div>
  )
})
