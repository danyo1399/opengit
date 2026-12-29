/**
 * A Markdown file shown rendered, as GitHub renders it: YAML frontmatter,
 * headings, lists, tables, task lists, Mermaid diagrams, and fenced code
 * coloured as the same language is in a file. Links to other files of the
 * repository open them in the app; links to the web open in the browser;
 * images next to the file are shown.
 *
 * Safe HTML <img> tags (such as GitHub screenshots) are rendered; all other HTML
 * a file holds is shown as text.
 */
import { createContext, memo, useContext, useEffect, useMemo, useRef, useState, type ComponentProps } from 'react'
import { Check, Copy } from 'lucide-react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { highlightLines, isHighlightingReady, languageForPath, subscribeHighlighting, type SyntaxToken } from '@renderer/components/diff/highlight'
import { renderTokens } from '@renderer/components/code/CodeView'
import { MarkdownFrontmatter } from '@renderer/components/code/MarkdownFrontmatter'
import { MermaidDiagram } from '@renderer/components/code/MermaidDiagram'
import { api, errorMessage } from '@renderer/api/client'
import { toast } from '@renderer/state/uiStore'
import { cx } from '@renderer/util/cx'
import { extractCodeBlockText, findCodeChild, hastClassName, isFencedCodeBlock, type HastNode } from '@renderer/util/markdownCode'
import { extractFrontmatter } from '@renderer/util/markdownFrontmatter'
import { remarkHtmlImages } from '@renderer/util/markdownImages'
import { createMarkdownLinkActions, openMarkdownLinkContextMenu } from '@renderer/util/markdownLinkActions'
import {
  markdownUrlTransform,
  openMarkdownLink,
  resolveMarkdownImage,
  resolveMarkdownLink,
} from '@renderer/util/markdownLinks'
import { isMermaidLanguage } from '@renderer/util/mermaidRender'
import {
  MEMORY_WIKILINK_HREF_PREFIX,
  parseMemoryWikilinkHref,
  preprocessMemoryWikilinksForMarkdown,
} from '@shared/botMemory'
import './MarkdownView.css'

export interface MarkdownMemoryLinksConfig {
  resolve: (target: string) => { id: number; name: string } | null
  onNavigate: (memoryId: number) => void
}

/** True for the files that are Markdown, which are shown rendered. */
export const isMarkdownPath = (file: string): boolean => /\.(md|markdown|mdown|mkd)$/i.test(file)

const MarkdownBlockContext = createContext<{ source: string; copyCodeBlocks: boolean }>({
  source: '',
  copyCodeBlocks: false,
})

const MarkdownEnvContext = createContext<{
  path: string
  repoPath: string
  baseDir?: string
  fallbackToRepoRoot?: boolean
  onOpenFile: (path: string) => void
  memoryLinks?: MarkdownMemoryLinksConfig
}>({
  path: '',
  repoPath: '',
  onOpenFile: () => undefined,
})

/** Hoisted plugin list so react-markdown keeps stable plugin identity across renders. */
export const MARKDOWN_REMARK_PLUGINS = [remarkGfm, remarkHtmlImages]

const MAX_HIGHLIGHT_CACHE_ENTRIES = 250
const codeHighlightCache = new Map<string, SyntaxToken[][]>()
let highlightCacheEpoch = 0
let highlightCacheSubscribed = false

function ensureHighlightCacheSubscription(): void {
  if (highlightCacheSubscribed) return
  highlightCacheSubscribed = true
  subscribeHighlighting(() => {
    highlightCacheEpoch++
    codeHighlightCache.clear()
  })
}

function getCachedHighlightTokens(
  language: string | null,
  text: string,
): SyntaxToken[][] | null {
  if (!language || !isHighlightingReady()) return null
  ensureHighlightCacheSubscription()
  const key = `${highlightCacheEpoch}:${language}:${text}`
  const existing = codeHighlightCache.get(key)
  if (existing) {
    // Refresh LRU recency.
    codeHighlightCache.delete(key)
    codeHighlightCache.set(key, existing)
    return existing
  }
  return null
}

function computeAndCacheHighlightTokens(
  lines: readonly string[],
  language: string | null,
  text: string,
): SyntaxToken[][] {
  if (!language || !isHighlightingReady()) return []
  ensureHighlightCacheSubscription()
  const key = `${highlightCacheEpoch}:${language}:${text}`
  const existing = codeHighlightCache.get(key)
  if (existing) {
    codeHighlightCache.delete(key)
    codeHighlightCache.set(key, existing)
    return existing
  }
  const tokens = highlightLines(lines, language)
  if (codeHighlightCache.size >= MAX_HIGHLIGHT_CACHE_ENTRIES) {
    const oldest = codeHighlightCache.keys().next().value
    if (oldest !== undefined) codeHighlightCache.delete(oldest)
  }
  codeHighlightCache.set(key, tokens)
  return tokens
}

/**
 * The code of a fenced or indented block, one line after the other, with the colours of its language.
 * Defers syntax highlighting for off-screen blocks via `IntersectionObserver` and caches tokenized
 * results across virtualized unmount/remount cycles.
 */
function CodeBlock({ className, text }: { className?: string; text: string }) {
  const named = /language-([\w#+.-]+)/.exec(className ?? '')?.[1].toLowerCase()
  // A language named as a file would name it, or as the fence wrote it.
  const language = named ? (languageForPath(`snippet.${named}`) ?? named) : null
  const lines = useMemo(() => text.split('\n'), [text])
  const codeRef = useRef<HTMLElement>(null)
  // The colours follow once the highlighter is ready, which can be after the first render.
  const [ready, setReady] = useState(0)
  useEffect(() => subscribeHighlighting(() => setReady((value) => value + 1)), [])

  const cachedNow = getCachedHighlightTokens(language, text)
  const [inView, setInView] = useState(
    () => cachedNow !== null || !language || typeof IntersectionObserver === 'undefined',
  )

  useEffect(() => {
    if (inView || !language || typeof IntersectionObserver === 'undefined') return
    const el = codeRef.current
    if (!el) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setInView(true)
          observer.disconnect()
        }
      },
      { rootMargin: '250px 0px' },
    )
    observer.observe(el)
    return () => observer.disconnect()
  }, [inView, language])

  const tokens = useMemo(() => {
    if (!language || !inView) return []
    return computeAndCacheHighlightTokens(lines, language, text)
  }, [lines, language, text, inView, ready])

  return (
    <code ref={codeRef} className={cx('og-markdown__code', className)}>
      {lines.map((line, index) => (
        <span key={index} className="og-markdown__code-line">
          {renderTokens(line, tokens[index] ?? [])}
          {'\n'}
        </span>
      ))}
    </code>
  )
}

/** Copies the raw content of a fenced code block to the clipboard, confirming with a check for a moment. */
function CodeCopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  const timer = useRef<number | null>(null)
  useEffect(() => () => {
    if (timer.current !== null) window.clearTimeout(timer.current)
  }, [])
  const copy = () => {
    void navigator.clipboard.writeText(text).then(
      () => {
        setCopied(true)
        if (timer.current !== null) window.clearTimeout(timer.current)
        timer.current = window.setTimeout(() => setCopied(false), 1500)
      },
      (cause) => toast('error', 'The code could not be copied', errorMessage(cause)),
    )
  }
  return (
    <button
      type="button"
      className={cx('og-markdown__code-copy', copied && 'og-markdown__code-copy--done')}
      aria-label={copied ? 'Copied' : 'Copy code'}
      data-tip={copied ? 'Copied' : 'Copy code'}
      data-testid="markdown-code-copy"
      onClick={(event) => {
        event.stopPropagation()
        copy()
      }}
    >
      {copied ? <Check className="og-btn__icon" aria-hidden /> : <Copy className="og-btn__icon" aria-hidden />}
    </button>
  )
}

/** Renders `<pre>` blocks and attaches a copy button to fenced blocks when enabled. */
function MarkdownPre({ node, children }: ComponentProps<'pre'> & { node?: HastNode }) {
  const { source, copyCodeBlocks } = useContext(MarkdownBlockContext)
  const codeNode = findCodeChild(node)
  if (!codeNode) return <pre>{children}</pre>
  const className = hastClassName(codeNode)
  const text = extractCodeBlockText(codeNode)
  const fenced = isFencedCodeBlock(source, node?.position?.start?.offset ?? codeNode.position?.start?.offset)
  const renderCodePre = () => (
    <pre>
      <CodeBlock className={className} text={text} />
    </pre>
  )
  if (fenced && isMermaidLanguage(className) && text.trim()) {
    return <MermaidDiagram code={text} renderSource={renderCodePre} />
  }
  const pre = renderCodePre()
  if (copyCodeBlocks && fenced && text.trim()) {
    return (
      <div className="og-markdown__code-block" data-testid="markdown-code-block">
        {pre}
        <CodeCopyButton text={text} />
      </div>
    )
  }
  return pre
}

interface MarkdownViewProps {
  /** The Markdown text. */
  source: string
  /** The file's path in the repository: links and images are found from its folder. */
  path: string
  repoPath: string
  /** Optional repository-relative base folder for resolving relative links/images (e.g. folder-scoped Agent Chat). */
  baseDir?: string
  /** When true alongside `baseDir`, relative links check `baseDir` first and fall back to the repository root. */
  fallbackToRepoRoot?: boolean
  /** Opens another file of the repository where this one is shown. */
  onOpenFile: (path: string) => void
  /** Show a copy-to-clipboard button on fenced code blocks. */
  copyCodeBlocks?: boolean
  /** Parse and render leading YAML frontmatter. Defaults to true when viewing a file (`path !== ''`). */
  frontmatter?: boolean
  /**
   * When true (actively streaming assistant reply), render plain preformatted text
   * instead of re-parsing full Markdown/code highlighting on every token frame.
   */
  streaming?: boolean
  /**
   * Optional per-bot memory wikilink resolver/navigator. When provided, `[[Target]]`
   * and `[[Target|Label]]` links outside code spans/fenced blocks are rendered via
   * internal navigation controls (never external-link openers or raw HTML).
   */
  memoryLinks?: MarkdownMemoryLinksConfig
}

/** Inline `<code>` element rendered inside prose paragraphs. */
function MarkdownInlineCode({ children }: ComponentProps<'code'>) {
  return <code className="og-markdown__inline">{children}</code>
}

/** Link element opening repository files in-app, `file://` URLs via the OS, and web URLs in the browser. */
function MarkdownLink({ href, children }: ComponentProps<'a'>) {
  const { path, repoPath, baseDir, fallbackToRepoRoot, onOpenFile, memoryLinks } = useContext(MarkdownEnvContext)
  if (memoryLinks) {
    const wikilinkTarget = parseMemoryWikilinkHref(href)
    if (wikilinkTarget !== null) {
      const resolved = memoryLinks.resolve(wikilinkTarget)
      if (resolved) {
        return (
          <button
            type="button"
            className="og-markdown__wikilink og-markdown__wikilink--resolved"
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
          className="og-markdown__wikilink og-markdown__wikilink--unresolved"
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
  const target = resolveMarkdownLink(
    href,
    path,
    repoPath,
    baseDir ? { baseDir, fallbackToRepoRoot } : undefined,
  )
  if (!target) return <a>{children}</a>
  const actions = createMarkdownLinkActions(onOpenFile)
  const renderedHref = target.kind === 'repo-file' ? `#${target.file}` : target.url
  const title = target.kind === 'external' ? target.url : target.kind === 'file-url' ? target.localPath : target.file
  return (
    <a
      href={renderedHref}
      title={title}
      onClick={(event) => {
        event.preventDefault()
        void openMarkdownLink(target, actions)
      }}
      onContextMenu={(event) => {
        openMarkdownLinkContextMenu(event, target, actions)
      }}
    >
      {children}
    </a>
  )
}

/** An image of the file: fetched through the app when it is a file of the repository. */
function MarkdownImage({ src, alt, title, width }: ComponentProps<'img'>) {
  const { path: file, repoPath, baseDir } = useContext(MarkdownEnvContext)
  const target = useMemo(
    () => resolveMarkdownImage(src, file, repoPath, baseDir ? { baseDir } : undefined),
    [src, file, repoPath, baseDir],
  )
  const [state, setState] = useState<{ status: 'loading' } | { status: 'missing' } | { status: 'ready'; url: string }>({ status: 'loading' })

  useEffect(() => {
    let cancelled = false
    if (!target) {
      setState({ status: 'missing' })
      return
    }
    if (!target.local) {
      setState({ status: 'ready', url: target.url })
      return
    }
    setState({ status: 'loading' })
    void api.app.readImage(target.url).then((image) => {
      if (!cancelled) setState(image ? { status: 'ready', url: image } : { status: 'missing' })
    })
    return () => {
      cancelled = true
    }
  }, [target])

  const name = alt || 'image'
  if (state.status === 'missing') {
    return (
      <span className="og-markdown__image og-markdown__image--missing" role="img" aria-label={`${name} (not found)`}>
        {name} <span className="og-faint">(image not found)</span>
      </span>
    )
  }
  if (state.status === 'loading') return <span className="og-markdown__image og-markdown__image--loading" role="img" aria-label={name} />
  return (
    <img
      className="og-markdown__image"
      src={state.url}
      alt={alt ?? ''}
      title={title}
      width={width}
      loading="lazy"
      onError={() => setState({ status: 'missing' })}
    />
  )
}

/** Hoisted component map so react-markdown never recreates element renderers per render. */
export const MARKDOWN_COMPONENTS: Components = {
  pre: MarkdownPre,
  code: MarkdownInlineCode,
  img: MarkdownImage,
  a: MarkdownLink,
}

function markdownUrlTransformWithMemoryLinks(url: string): string {
  if (url.startsWith(MEMORY_WIKILINK_HREF_PREFIX)) return url
  return markdownUrlTransform(url)
}

/** Memoized markdown parse boundary keyed strictly on the Markdown body string. */
const MarkdownBody = memo(function MarkdownBody({
  body,
  enableMemoryLinks,
}: {
  body: string
  enableMemoryLinks: boolean
}) {
  return (
    <ReactMarkdown
      remarkPlugins={MARKDOWN_REMARK_PLUGINS}
      components={MARKDOWN_COMPONENTS}
      urlTransform={enableMemoryLinks ? markdownUrlTransformWithMemoryLinks : markdownUrlTransform}
    >
      {body}
    </ReactMarkdown>
  )
})

export const MarkdownView = memo(function MarkdownView({
  source,
  path,
  repoPath,
  baseDir,
  fallbackToRepoRoot,
  onOpenFile,
  copyCodeBlocks = false,
  frontmatter = path !== '',
  streaming = false,
  memoryLinks,
}: MarkdownViewProps) {
  const extracted = useMemo(
    () => (streaming || !frontmatter ? { frontmatter: null, body: source } : extractFrontmatter(source)),
    [frontmatter, source, streaming],
  )
  const enableMemoryLinks = Boolean(memoryLinks)
  const renderedBody = useMemo(
    () => (enableMemoryLinks ? preprocessMemoryWikilinksForMarkdown(extracted.body) : extracted.body),
    [enableMemoryLinks, extracted.body],
  )
  const blockContext = useMemo(
    () => ({ source: renderedBody, copyCodeBlocks }),
    [renderedBody, copyCodeBlocks],
  )
  const envContext = useMemo(
    () => ({ path, repoPath, baseDir, fallbackToRepoRoot, onOpenFile, memoryLinks }),
    [path, repoPath, baseDir, fallbackToRepoRoot, onOpenFile, memoryLinks],
  )
  if (streaming) {
    const blocks = source.split(/\n{2,}/)
    return (
      <div className="og-markdown og-markdown--streaming selectable" data-testid="markdown-streaming">
        {blocks.map((block, index) => (
          <p key={index} className="og-markdown__stream-block">
            {block}
          </p>
        ))}
      </div>
    )
  }
  return (
    <MarkdownEnvContext.Provider value={envContext}>
      <MarkdownBlockContext.Provider value={blockContext}>
        <div className="og-markdown" data-testid="markdown-view">
          {extracted.frontmatter && <MarkdownFrontmatter frontmatter={extracted.frontmatter} resetKey={path} />}
          <MarkdownBody body={renderedBody} enableMemoryLinks={enableMemoryLinks} />
        </div>
      </MarkdownBlockContext.Provider>
    </MarkdownEnvContext.Provider>
  )
})
