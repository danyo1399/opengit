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
import { highlightLines, languageForPath, subscribeHighlighting } from '@renderer/components/diff/highlight'
import { renderTokens } from '@renderer/components/code/CodeView'
import { MarkdownFrontmatter } from '@renderer/components/code/MarkdownFrontmatter'
import { MermaidDiagram } from '@renderer/components/code/MermaidDiagram'
import { api, errorMessage } from '@renderer/api/client'
import { toast } from '@renderer/state/uiStore'
import { cx } from '@renderer/util/cx'
import { dirName } from '@renderer/util/format'
import { extractCodeBlockText, findCodeChild, hastClassName, isFencedCodeBlock, type HastNode } from '@renderer/util/markdownCode'
import { extractFrontmatter } from '@renderer/util/markdownFrontmatter'
import { remarkHtmlImages } from '@renderer/util/markdownImages'
import { isMermaidLanguage } from '@renderer/util/mermaidRender'
import { joinPath, normalisePath } from '@renderer/util/paths'
import './MarkdownView.css'

/** True for the files that are Markdown, which are shown rendered. */
export const isMarkdownPath = (file: string): boolean => /\.(md|markdown|mdown|mkd)$/i.test(file)

const MarkdownBlockContext = createContext<{ source: string; copyCodeBlocks: boolean }>({
  source: '',
  copyCodeBlocks: false,
})

const MarkdownEnvContext = createContext<{
  path: string
  repoPath: string
  onOpenFile: (path: string) => void
}>({
  path: '',
  repoPath: '',
  onOpenFile: () => undefined,
})

/** Hoisted plugin list so react-markdown keeps stable plugin identity across renders. */
export const MARKDOWN_REMARK_PLUGINS = [remarkGfm, remarkHtmlImages]

/** The code of a fenced or indented block, one line after the other, with the colours of its language. */
function CodeBlock({ className, text }: { className?: string; text: string }) {
  const named = /language-([\w#+.-]+)/.exec(className ?? '')?.[1].toLowerCase()
  // A language named as a file would name it, or as the fence wrote it.
  const language = named ? (languageForPath(`snippet.${named}`) ?? named) : null
  const lines = useMemo(() => text.split('\n'), [text])
  // The colours follow once the highlighter is ready, which can be after the first render.
  const [ready, setReady] = useState(0)
  useEffect(() => subscribeHighlighting(() => setReady((value) => value + 1)), [])
  const tokens = useMemo(() => highlightLines(lines, language), [lines, language, ready])
  return (
    <code className={cx('og-markdown__code', className)}>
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
  /** Opens another file of the repository where this one is shown. */
  onOpenFile: (path: string) => void
  /** Show a copy-to-clipboard button on fenced code blocks. */
  copyCodeBlocks?: boolean
  /** Parse and render leading YAML frontmatter. Defaults to true when viewing a file (`path !== ''`). */
  frontmatter?: boolean
}

/** Where a link or an image of the file points: the web, or a file of the repository by its path in it. */
function targetOf(address: string | undefined, file: string, repoPath: string): { url: string; file: string } | null {
  if (!address) return null
  // Without a scheme it is a file: from the folder of the file, or from the root of the repository with a leading slash.
  if (/^[a-z][a-z0-9+.-]*:/i.test(address) && !/^[a-z]:[\\/]/i.test(address)) return { url: address, file: '' }
  const clean = address.split(/[?#]/)[0]
  if (clean === '') return null
  const folder = dirName(file)
  const inside = normalisePath(clean.startsWith('/') || clean.startsWith('\\') ? clean.slice(1) : folder === '' ? clean : joinPath(folder, clean))
  return { url: joinPath(repoPath, inside), file: inside }
}

/** Inline `<code>` element rendered inside prose paragraphs. */
function MarkdownInlineCode({ children }: ComponentProps<'code'>) {
  return <code className="og-markdown__inline">{children}</code>
}

/** Link element opening repository files in-app and web URLs externally. */
function MarkdownLink({ href, children }: ComponentProps<'a'>) {
  const { path, repoPath, onOpenFile } = useContext(MarkdownEnvContext)
  const target = targetOf(href, path, repoPath)
  if (!target) return <a>{children}</a>
  // A file of the repository is shown where this one is; the rest goes to the browser.
  return target.file === '' ? (
    <a
      href={target.url}
      title={target.url}
      onClick={(event) => {
        event.preventDefault()
        void api.app.openExternal(target.url)
      }}
    >
      {children}
    </a>
  ) : (
    <a
      href={`#${target.file}`}
      title={target.file}
      onClick={(event) => {
        event.preventDefault()
        onOpenFile(target.file)
      }}
    >
      {children}
    </a>
  )
}

/** An image of the file: fetched through the app when it is a file of the repository. */
function MarkdownImage({ src, alt, title, width }: ComponentProps<'img'>) {
  const { path: file, repoPath } = useContext(MarkdownEnvContext)
  const target = useMemo(() => targetOf(src, file, repoPath), [src, file, repoPath])
  const local = target !== null && target.file !== ''
  const [state, setState] = useState<{ status: 'loading' } | { status: 'missing' } | { status: 'ready'; url: string }>({ status: 'loading' })

  useEffect(() => {
    let cancelled = false
    if (!target) {
      setState({ status: 'missing' })
      return
    }
    if (!local) {
      if (!/^https?:/i.test(target.url)) {
        setState({ status: 'missing' })
        return
      }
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
  }, [target, local])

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

/** Memoized markdown parse boundary keyed strictly on the Markdown body string. */
const MarkdownBody = memo(function MarkdownBody({ body }: { body: string }) {
  return (
    <ReactMarkdown remarkPlugins={MARKDOWN_REMARK_PLUGINS} components={MARKDOWN_COMPONENTS}>
      {body}
    </ReactMarkdown>
  )
})

export const MarkdownView = memo(function MarkdownView({
  source,
  path,
  repoPath,
  onOpenFile,
  copyCodeBlocks = false,
  frontmatter = path !== '',
}: MarkdownViewProps) {
  const extracted = useMemo(
    () => (frontmatter ? extractFrontmatter(source) : { frontmatter: null, body: source }),
    [frontmatter, source],
  )
  const blockContext = useMemo(
    () => ({ source: extracted.body, copyCodeBlocks }),
    [extracted.body, copyCodeBlocks],
  )
  const envContext = useMemo(
    () => ({ path, repoPath, onOpenFile }),
    [path, repoPath, onOpenFile],
  )
  return (
    <MarkdownEnvContext.Provider value={envContext}>
      <MarkdownBlockContext.Provider value={blockContext}>
        <div className="og-markdown" data-testid="markdown-view">
          {extracted.frontmatter && <MarkdownFrontmatter frontmatter={extracted.frontmatter} resetKey={path} />}
          <MarkdownBody body={extracted.body} />
        </div>
      </MarkdownBlockContext.Provider>
    </MarkdownEnvContext.Provider>
  )
})
