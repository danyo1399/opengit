/**
 * Lightweight, CSP-safe Markdown renderer for the Remote Web client.
 * Renders GFM headings, lists, tables, blockquotes, links, internal memory
 * wikilinks (when enabled), and fenced code blocks with copy-to-clipboard
 * buttons. Zero Electron dependencies.
 */
import { createContext, memo, useContext, useEffect, useMemo, useRef, useState, type ComponentProps, type CSSProperties } from 'react'
import { Check, Copy } from 'lucide-react'
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { cx } from '@renderer/util/cx'
import { extractCodeBlockText, findCodeChild, hastClassName, isFencedCodeBlock, type HastNode } from '@renderer/util/markdownCode'
import {
  MEMORY_WIKILINK_HREF_PREFIX,
  parseMemoryWikilinkHref,
  preprocessMemoryWikilinksForMarkdown,
} from '@shared/botMemory'

export const REMOTE_MARKDOWN_REMARK_PLUGINS = [remarkGfm]

export interface RemoteMarkdownMemoryLinksConfig {
  resolve: (target: string) => { id: number; name: string } | null
  onNavigate: (memoryId: number) => void
}

const SourceContext = createContext('')
const MemoryLinksContext = createContext<RemoteMarkdownMemoryLinksConfig | undefined>(undefined)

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

type TableAlign = 'left' | 'center' | 'right'

function extractTableAlign(
  style: CSSProperties | undefined,
  alignAttr: string | undefined,
): TableAlign | undefined {
  const align = style?.textAlign ?? alignAttr
  if (align === 'left' || align === 'center' || align === 'right') return align
  return undefined
}

function MarkdownTable({ children }: ComponentProps<'table'>) {
  return (
    <div className="rw-md__table-wrap" data-testid="markdown-table-wrap">
      <table>{children}</table>
    </div>
  )
}

function MarkdownTh({ children, style, align }: ComponentProps<'th'>) {
  return <th data-align={extractTableAlign(style, align)}>{children}</th>
}

function MarkdownTd({ children, style, align }: ComponentProps<'td'>) {
  return <td data-align={extractTableAlign(style, align)}>{children}</td>
}

function isSafeExternalHref(href: string | undefined): boolean {
  if (!href) return false
  return /^https?:\/\//i.test(href) || /^mailto:/i.test(href)
}

function RemoteMarkdownLink({ href, children }: ComponentProps<'a'>) {
  const memoryLinks = useContext(MemoryLinksContext)
  if (memoryLinks) {
    const wikilinkTarget = parseMemoryWikilinkHref(href)
    if (wikilinkTarget !== null) {
      const resolved = memoryLinks.resolve(wikilinkTarget)
      if (resolved) {
        return (
          <button
            type="button"
            className="rw-wikilink rw-wikilink--resolved"
            data-testid="memory-wikilink"
            data-wikilink-status="resolved"
            data-wikilink-target={wikilinkTarget}
            data-memory-id={resolved.id}
            title={`Open memory "${resolved.name}"`}
            onClick={(event) => {
              event.preventDefault()
              memoryLinks.onNavigate(resolved.id)
            }}
          >
            {children}
          </button>
        )
      }
      return (
        <span
          className="rw-wikilink rw-wikilink--unresolved"
          data-testid="memory-wikilink"
          data-wikilink-status="unresolved"
          data-wikilink-target={wikilinkTarget}
          title={`Unresolved memory link: ${wikilinkTarget}`}
        >
          {children}
        </span>
      )
    }
  }
  return isSafeExternalHref(href) ? (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  ) : (
    <span className="rw-md__plain-link">{children}</span>
  )
}

export const REMOTE_MARKDOWN_COMPONENTS: Components = {
  pre: MarkdownPre as Components['pre'],
  table: MarkdownTable as Components['table'],
  th: MarkdownTh as Components['th'],
  td: MarkdownTd as Components['td'],
  a: RemoteMarkdownLink as Components['a'],
}

function remoteUrlTransformWithMemoryLinks(url: string): string {
  if (url.startsWith(MEMORY_WIKILINK_HREF_PREFIX)) return url
  return defaultUrlTransform(url)
}

const RemoteMarkdownBody = memo(function RemoteMarkdownBody({
  source,
  enableMemoryLinks,
}: {
  source: string
  enableMemoryLinks: boolean
}) {
  return (
    <ReactMarkdown
      remarkPlugins={REMOTE_MARKDOWN_REMARK_PLUGINS}
      components={REMOTE_MARKDOWN_COMPONENTS}
      urlTransform={enableMemoryLinks ? remoteUrlTransformWithMemoryLinks : defaultUrlTransform}
    >
      {source}
    </ReactMarkdown>
  )
})

export const MarkdownContent = memo(function MarkdownContent({
  source,
  streaming = false,
  memoryLinks,
}: {
  source: string
  streaming?: boolean
  memoryLinks?: RemoteMarkdownMemoryLinksConfig
}) {
  const enableMemoryLinks = Boolean(memoryLinks)
  const renderedSource = useMemo(
    () => (enableMemoryLinks ? preprocessMemoryWikilinksForMarkdown(source) : source),
    [enableMemoryLinks, source],
  )
  if (streaming) {
    const blocks = source.split(/\n{2,}/)
    return (
      <div className="rw-md rw-md--streaming selectable" data-testid="markdown-streaming">
        {blocks.map((block, index) => (
          <p key={index} className="rw-md__stream-block">
            {block}
          </p>
        ))}
      </div>
    )
  }
  return (
    <div className="rw-md selectable" data-testid="markdown-view">
      <MemoryLinksContext.Provider value={memoryLinks}>
        <SourceContext.Provider value={renderedSource}>
          <RemoteMarkdownBody source={renderedSource} enableMemoryLinks={enableMemoryLinks} />
        </SourceContext.Provider>
      </MemoryLinksContext.Provider>
    </div>
  )
})
