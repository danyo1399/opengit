/**
 * Collapsible card for YAML frontmatter metadata at the top of MarkdownView.
 */
import { useEffect, useState } from 'react'
import { AlertTriangle, ChevronDown, ChevronRight } from 'lucide-react'
import { cx } from '@renderer/util/cx'
import { isHttpUrl, isPlainRecord, isScalarArray, type ParsedFrontmatter } from '@renderer/util/markdownFrontmatter'
import { createMarkdownLinkActions, openMarkdownLinkContextMenu } from '@renderer/util/markdownLinkActions'
import { openMarkdownLink, type MarkdownLinkTarget } from '@renderer/util/markdownLinks'

interface MarkdownFrontmatterProps {
  frontmatter: ParsedFrontmatter
  resetKey?: string
}

const MAX_NESTED_DEPTH = 4

function ExternalUrl({ url }: { url: string }) {
  const trimmed = url.trim()
  const target: MarkdownLinkTarget = { kind: 'external', url: trimmed }
  const actions = createMarkdownLinkActions()
  return (
    <a
      href={trimmed}
      title={trimmed}
      onClick={(event) => {
        event.preventDefault()
        void openMarkdownLink(target, actions)
      }}
      onContextMenu={(event) => {
        openMarkdownLinkContextMenu(event, target, actions)
      }}
    >
      {trimmed}
    </a>
  )
}

function FrontmatterValue({ value, depth }: { value: unknown; depth: number }) {
  if (value === null || value === undefined || value === '') {
    return <span className="og-markdown__fm-null">—</span>
  }
  if (typeof value === 'boolean') {
    return <code className="og-markdown__fm-bool">{String(value)}</code>
  }
  if (typeof value === 'number') {
    return <code className="og-markdown__fm-num">{String(value)}</code>
  }
  if (value instanceof Date) {
    return <span className="og-markdown__fm-text">{value.toISOString()}</span>
  }
  if (typeof value === 'string') {
    return isHttpUrl(value) ? <ExternalUrl url={value} /> : <span className="og-markdown__fm-text">{value}</span>
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return <span className="og-markdown__fm-null">[]</span>
    if (isScalarArray(value)) {
      return (
        <span className="og-markdown__fm-tags">
          {value.map((item, index) => (
            <span key={index} className="og-markdown__fm-tag">
              {typeof item === 'string' && isHttpUrl(item) ? <ExternalUrl url={item} /> : String(item)}
            </span>
          ))}
        </span>
      )
    }
    if (depth >= MAX_NESTED_DEPTH) {
      return <code className="og-markdown__inline">{JSON.stringify(value)}</code>
    }
    return (
      <ul className="og-markdown__fm-list">
        {value.map((item, index) => (
          <li key={index}>
            <FrontmatterValue value={item} depth={depth + 1} />
          </li>
        ))}
      </ul>
    )
  }
  if (isPlainRecord(value)) {
    const entries = Object.entries(value)
    if (entries.length === 0) return <span className="og-markdown__fm-null">{'{}'}</span>
    if (depth >= MAX_NESTED_DEPTH) {
      return <code className="og-markdown__inline">{JSON.stringify(value)}</code>
    }
    return (
      <dl className="og-markdown__fm-nested">
        {entries.map(([key, item]) => (
          <div key={key} className="og-markdown__fm-nested-row">
            <dt className="og-markdown__fm-nested-key">{key}</dt>
            <dd className="og-markdown__fm-nested-value">
              <FrontmatterValue value={item} depth={depth + 1} />
            </dd>
          </div>
        ))}
      </dl>
    )
  }
  return <span className="og-markdown__fm-text">{String(value)}</span>
}

/** Renders parsed YAML frontmatter as a collapsible key-value card, or an error banner with raw YAML. */
export function MarkdownFrontmatter({ frontmatter, resetKey }: MarkdownFrontmatterProps) {
  const [collapsed, setCollapsed] = useState(false)

  useEffect(() => {
    setCollapsed(false)
  }, [resetKey])

  const fieldCount = frontmatter.entries?.length ?? 0

  return (
    <section className="og-markdown__frontmatter" data-testid="markdown-frontmatter" aria-label="Frontmatter">
      <div className={cx('og-markdown__fm-header', !collapsed && 'og-markdown__fm-header--open')}>
        <button
          type="button"
          className="og-markdown__fm-toggle"
          aria-expanded={!collapsed}
          data-testid="markdown-frontmatter-toggle"
          onClick={() => setCollapsed((prev) => !prev)}
        >
          {collapsed ? <ChevronRight className="og-btn__icon" aria-hidden /> : <ChevronDown className="og-btn__icon" aria-hidden />}
          <span>Frontmatter</span>
          {frontmatter.error ? (
            <span className="og-markdown__fm-badge og-markdown__fm-badge--error">Invalid YAML</span>
          ) : (
            <span className="og-markdown__fm-badge">
              {fieldCount} {fieldCount === 1 ? 'field' : 'fields'}
            </span>
          )}
        </button>
      </div>
      {!collapsed &&
        (frontmatter.entries ? (
          <dl className="og-markdown__fm-grid">
            {frontmatter.entries.map((entry) => (
              <div key={entry.key} className="og-markdown__fm-row">
                <dt className="og-markdown__fm-key">{entry.key}</dt>
                <dd className="og-markdown__fm-value">
                  <FrontmatterValue value={entry.value} depth={0} />
                </dd>
              </div>
            ))}
          </dl>
        ) : (
          <div className="og-markdown__fm-error-wrap">
            <div className="og-markdown__fm-error" data-testid="markdown-frontmatter-error">
              <AlertTriangle className="og-btn__icon" aria-hidden />
              <span>Invalid YAML frontmatter: {frontmatter.error}</span>
            </div>
            <pre className="og-markdown__fm-raw">
              <code className="og-markdown__code">{frontmatter.raw}</code>
            </pre>
          </div>
        ))}
    </section>
  )
}
