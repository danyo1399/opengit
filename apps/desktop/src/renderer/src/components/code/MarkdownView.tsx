/**
 * A Markdown file shown rendered, as GitHub renders it: headings, lists,
 * tables, task lists, fenced code coloured as the same language is in a file.
 * Links to other files of the repository open them in the app; links to the
 * web open in the browser; images next to the file are shown.
 *
 * Safe HTML <img> tags (such as GitHub screenshots) are rendered; all other HTML
 * a file holds is shown as text.
 */
import { useEffect, useMemo, useState, type ComponentProps } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { highlightLines, languageForPath, subscribeHighlighting } from '@renderer/components/diff/highlight'
import { renderTokens } from '@renderer/components/code/CodeView'
import { api } from '@renderer/api/client'
import { cx } from '@renderer/util/cx'
import { dirName } from '@renderer/util/format'
import { remarkHtmlImages } from '@renderer/util/markdownImages'
import { joinPath, normalisePath } from '@renderer/util/paths'
import './MarkdownView.css'

/** True for the files that are Markdown, which are shown rendered. */
export const isMarkdownPath = (file: string): boolean => /\.(md|markdown|mdown|mkd)$/i.test(file)

/** The code of a fenced block, one line after the other, with the colours of its language. */
function CodeBlock({ className, children }: ComponentProps<'code'>) {
  const named = /language-([\w#+.-]+)/.exec(className ?? '')?.[1].toLowerCase()
  // A language named as a file would name it, or as the fence wrote it.
  const language = named ? (languageForPath(`snippet.${named}`) ?? named) : null
  const lines = useMemo(() => String(children ?? '').replace(/\n$/, '').split('\n'), [children])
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

interface MarkdownViewProps {
  /** The Markdown text. */
  source: string
  /** The file's path in the repository: links and images are found from its folder. */
  path: string
  repoPath: string
  /** Opens another file of the repository where this one is shown. */
  onOpenFile: (path: string) => void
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

/** An image of the file: fetched through the app when it is a file of the repository. */
function MarkdownImage({ src, alt, title, width, file, repoPath }: ComponentProps<'img'> & { file: string; repoPath: string }) {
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

export function MarkdownView({ source, path, repoPath, onOpenFile }: MarkdownViewProps) {
  const components = useMemo(
    () => ({
      code: (props: ComponentProps<'code'>) => (/language-/.test(props.className ?? '') ? <CodeBlock {...props} /> : <code className="og-markdown__inline">{props.children}</code>),
      img: (props: ComponentProps<'img'>) => <MarkdownImage {...props} file={path} repoPath={repoPath} />,
      a: ({ href, children }: ComponentProps<'a'>) => {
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
      },
    }),
    [path, repoPath, onOpenFile],
  )
  return (
    <div className="og-markdown" data-testid="markdown-view">
      <ReactMarkdown remarkPlugins={[remarkGfm, remarkHtmlImages]} components={components}>
        {source}
      </ReactMarkdown>
    </div>
  )
}
